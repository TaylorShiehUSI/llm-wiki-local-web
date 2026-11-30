import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createTwoFilesPatch, diffLines } from "diff";
import { InboxStoreError } from "./store.js";
import type {
  ApiErrorCode,
  AppliedFileRecord,
  BackupFileEntry,
  BackupManifest,
  DiffLineEntry,
  InboxProposal,
  ProposalAction,
  ProposalDiffStats,
} from "./types.js";
import {
  buildObsidianUrl,
  decodeTextBuffer,
  resolveVaultDirectory,
  resolveVaultFile,
} from "./wikiFs.js";

const FORBIDDEN_WRITE_SEGMENTS = new Set([
  ".obsidian",
  ".git",
  ".vendor",
  "node_modules",
  ".trash",
  "tmp",
]);

const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const INVALID_SEGMENT_CHARS_RE = /[<>:"|?*\x00-\x1f]/;
const BACKUP_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/;

export class WikiWriteError extends Error {
  readonly code: ApiErrorCode;
  readonly status: number;
  readonly details?: string;
  readonly conflicts?: Array<{ path: string; reason: string }>;

  constructor(
    code: ApiErrorCode,
    status: number,
    message: string,
    options?: {
      details?: string;
      conflicts?: Array<{ path: string; reason: string }>;
    }
  ) {
    super(message);
    this.code = code;
    this.status = status;
    this.details = options?.details;
    this.conflicts = options?.conflicts;
  }
}

export function sha256Buffer(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function isSamePath(a: string, b: string): boolean {
  const normA = path.resolve(a);
  const normB = path.resolve(b);
  return process.platform === "win32"
    ? normA.toLowerCase() === normB.toLowerCase()
    : normA === normB;
}

function isStrictlyInside(rootPath: string, candidatePath: string): boolean {
  const normRoot = path.resolve(rootPath);
  const normCand = path.resolve(candidatePath);
  const rootCmp = process.platform === "win32" ? normRoot.toLowerCase() : normRoot;
  const candCmp = process.platform === "win32" ? normCand.toLowerCase() : normCand;
  const prefix = rootCmp.endsWith(path.sep) ? rootCmp : rootCmp + path.sep;
  return candCmp.startsWith(prefix);
}

export function detectTextFormatting(buf: Buffer): {
  content: string;
  eol: "\r\n" | "\n";
  hadBom: boolean;
} {
  const hadBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  const decoded = decodeTextBuffer(buf, { truncated: false });
  const crlfCount = (decoded.match(/\r\n/g) ?? []).length;
  const lfOnlyCount = (decoded.replace(/\r\n/g, "").match(/\n/g) ?? []).length;
  const eol: "\r\n" | "\n" = crlfCount > lfOnlyCount ? "\r\n" : "\n";
  const content = decoded.replace(/\r\n/g, "\n");
  return { content, eol, hadBom };
}

export function encodeTextWithFormatting(
  normalizedLfContent: string,
  eol: "\r\n" | "\n",
  hadBom: boolean
): Buffer {
  const canonicalLf = normalizedLfContent.replace(/\r\n/g, "\n");
  const serialized = eol === "\r\n" ? canonicalLf.replace(/\n/g, "\r\n") : canonicalLf;
  const bodyBuf = Buffer.from(serialized, "utf8");
  return hadBom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), bodyBuf]) : bodyBuf;
}

export interface SnapshotFileEntry {
  relativePath: string;
  sha256: string;
  content: string;
  eol: "\r\n" | "\n";
  hadBom: boolean;
}

export interface ReadOnlyAnalysisSnapshot {
  /** Canonical realpath of the source Vault captured when the snapshot was built */
  vaultRealRoot: string;
  snapshotDir: string;
  files: Map<string, SnapshotFileEntry>;
  findFile: (relativePath: string) => SnapshotFileEntry | undefined;
  cleanup: () => void;
}

const SNAPSHOT_EXTS = new Set([".md"]);

export class SnapshotCancelledError extends Error {
  constructor(message = "建立唯讀快照已取消。") {
    super(message);
    this.name = "SnapshotCancelledError";
  }
}

export class SnapshotCleanupError extends Error {
  readonly stage: "during_scan" | "post_snapshot";
  readonly snapshotDir: string;
  readonly details?: string;

  constructor(
    stage: "during_scan" | "post_snapshot",
    snapshotDir: string,
    message: string,
    details?: string
  ) {
    super(message);
    this.name = "SnapshotCleanupError";
    this.stage = stage;
    this.snapshotDir = snapshotDir;
    this.details = details;
  }
}

export interface SnapshotOptions {
  signal?: AbortSignal;
  onFileCopied?: (relPath: string, snapshotDir: string) => void | Promise<void>;
  rmSyncFn?: (targetPath: string, opts: { recursive: boolean; force: boolean }) => void;
}

/**
 * Creates a frozen, isolated read-only snapshot in os.tmpdir() containing AGENTS.md
 * and all valid in-vault Markdown files under wiki/ and raw/.
 * Codex runs strictly against this snapshot so every baseSha256 and Diff reflects the
 * exact bytes the model read, completely immune to mid-analysis external edits.
 * Honors AbortSignal at every directory/file step and removes the temp directory on abort.
 */
export async function createReadOnlyAnalysisSnapshot(
  vaultRoot: string,
  options?: SnapshotOptions
): Promise<ReadOnlyAnalysisSnapshot> {
  const checkAborted = () => {
    if (options?.signal?.aborted) {
      throw new SnapshotCancelledError();
    }
  };

  checkAborted();
  const realRoot = fs.realpathSync(vaultRoot);
  const snapId = crypto.randomBytes(8).toString("hex");
  const snapshotDir = path.join(os.tmpdir(), `llm-wiki-snapshot-${snapId}`);
  fs.mkdirSync(snapshotDir, { recursive: true });

  const files = new Map<string, SnapshotFileEntry>();
  const lowerLookup = new Map<string, SnapshotFileEntry>();

  const recordAndCopy = async (relPath: string, realFilePath: string) => {
    checkAborted();
    const rawBuf = await fsp.readFile(realFilePath);
    checkAborted();
    const sha256 = sha256Buffer(rawBuf);
    const { content, eol, hadBom } = detectTextFormatting(rawBuf);
    const entry: SnapshotFileEntry = {
      relativePath: relPath,
      sha256,
      content,
      eol,
      hadBom,
    };
    files.set(relPath, entry);
    lowerLookup.set(relPath.toLowerCase(), entry);

    const destPath = path.join(snapshotDir, ...relPath.split("/"));
    await fsp.mkdir(path.dirname(destPath), { recursive: true });
    await fsp.writeFile(destPath, rawBuf);
    if (options?.onFileCopied) {
      await options.onFileCopied(relPath, snapshotDir);
    }
    checkAborted();
  };

  try {
    // Copy AGENTS.md if present and valid inside vault
    checkAborted();
    try {
      const agents = resolveVaultFile(realRoot, "AGENTS.md", {
        allowedExtensions: SNAPSHOT_EXTS,
      });
      await recordAndCopy(agents.relativePath, agents.realPath);
    } catch (err) {
      if (err instanceof SnapshotCancelledError) throw err;
      // AGENTS.md is optional
    }

    const visitedDirs = new Set<string>();
    for (const folder of ["wiki", "raw"] as const) {
      checkAborted();
      let startDir;
      try {
        startDir = resolveVaultDirectory(realRoot, folder);
      } catch {
        continue;
      }

      const walk = async (dirRel: string, dirReal: string): Promise<void> => {
        checkAborted();
        const key = process.platform === "win32" ? dirReal.toLowerCase() : dirReal;
        if (visitedDirs.has(key)) return;
        visitedDirs.add(key);

        let entries: fs.Dirent[];
        try {
          entries = await fsp.readdir(dirReal, { withFileTypes: true });
        } catch {
          return;
        }

        for (const entry of entries) {
          checkAborted();
          if (FORBIDDEN_WRITE_SEGMENTS.has(entry.name)) continue;
          const childRel = `${dirRel}/${entry.name}`;
          if (entry.isDirectory() || entry.isSymbolicLink()) {
            try {
              const subDir = resolveVaultDirectory(realRoot, childRel);
              await walk(subDir.relativePath, subDir.realPath);
              continue;
            } catch (err) {
              if (err instanceof SnapshotCancelledError) throw err;
              if (entry.isDirectory()) continue;
            }
          }
          if (entry.isFile() || entry.isSymbolicLink()) {
            try {
              const resolved = resolveVaultFile(realRoot, childRel, {
                allowedExtensions: SNAPSHOT_EXTS,
              });
              await recordAndCopy(resolved.relativePath, resolved.realPath);
            } catch (err) {
              if (err instanceof SnapshotCancelledError) throw err;
              // Ignore non-md or escaped symlinks
            }
          }
        }
      };

      await walk(startDir.relativePath, startDir.realPath);
    }
    checkAborted();
  } catch (err) {
    const rmFn = options?.rmSyncFn ?? ((p: string, o: { recursive: boolean; force: boolean }) => fs.rmSync(p, o));
    try {
      rmFn(snapshotDir, { recursive: true, force: true });
    } catch (rmErr) {
      const detail = rmErr instanceof Error ? rmErr.message : String(rmErr);
      throw new SnapshotCleanupError(
        "during_scan",
        snapshotDir,
        `快照掃描取消後無法刪除暫存快照目錄（${snapshotDir}）：${detail}`,
        detail
      );
    }
    throw err;
  }

  const rmFn = options?.rmSyncFn ?? ((p: string, o: { recursive: boolean; force: boolean }) => fs.rmSync(p, o));

  return {
    vaultRealRoot: realRoot,
    snapshotDir,
    files,
    findFile(relativePath: string) {
      const norm = relativePath.trim().replace(/\\/g, "/").replace(/^\.\//, "");
      return files.get(norm) ?? lowerLookup.get(norm.toLowerCase());
    },
    cleanup() {
      try {
        rmFn(snapshotDir, { recursive: true, force: true });
      } catch (rmErr) {
        const detail = rmErr instanceof Error ? rmErr.message : String(rmErr);
        throw new SnapshotCleanupError(
          "post_snapshot",
          snapshotDir,
          `無法刪除暫存快照目錄（${snapshotDir}）：${detail}`,
          detail
        );
      }
    },
  };
}

export interface ValidatedWikiWriteTarget {
  canonicalRelativePath: string;
  targetAbsolutePath: string;
  wikiRealRoot: string;
  exists: boolean;
  currentSha256: string | null;
  currentRawBuffer: Buffer | null;
  missingParentDirs: string[];
}

/**
 * Strictly validates that a write target is a Markdown (.md) file inside `wiki/`.
 * Checks every existing ancestor directory and the target itself with `lstatSync` + `realpathSync`
 * so symlinks, junctions, path traversal, raw/ writes, and AGENTS.md writes are rejected.
 */
export function validateWikiWritePath(
  vaultRoot: string,
  inputRelativePath: string
): ValidatedWikiWriteTarget {
  if (!vaultRoot) {
    throw new WikiWriteError("CONFIG_ERROR", 400, "尚未設定 Vault 路徑。");
  }

  const trimmed = (inputRelativePath ?? "").trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new WikiWriteError("INVALID_PATH", 400, "寫入目標路徑無效。");
  }
  if (
    path.isAbsolute(trimmed) ||
    /^[a-zA-Z]:/.test(trimmed) ||
    trimmed.startsWith("\\\\") ||
    trimmed.startsWith("//")
  ) {
    throw new WikiWriteError("INVALID_PATH", 400, "禁止使用 Vault 外的絕對路徑寫入。");
  }

  const normalized = trimmed.replace(/\\/g, "/").replace(/^\.\//, "");
  if (normalized.endsWith("/")) {
    throw new WikiWriteError("INVALID_PATH", 400, "目標路徑不可為資料夾。");
  }

  const segments = normalized.split("/");
  if (segments.length < 2) {
    throw new WikiWriteError("INVALID_PATH", 400, "僅允許寫入 wiki/ 目錄內的 Markdown 檔案。");
  }
  if (segments[0].toLowerCase() !== "wiki") {
    throw new WikiWriteError(
      "INVALID_PATH",
      400,
      `禁止寫入非 wiki/ 路徑（${normalized}）；僅允許寫入 wiki/ 內的 .md 檔案。`
    );
  }

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg || seg === "." || seg === "..") {
      throw new WikiWriteError("INVALID_PATH", 400, `路徑包含無效區段（${normalized}）。`);
    }
    if (FORBIDDEN_WRITE_SEGMENTS.has(seg.toLowerCase())) {
      throw new WikiWriteError("INVALID_PATH", 400, `禁止寫入受保護目錄（${seg}）。`);
    }
    if (INVALID_SEGMENT_CHARS_RE.test(seg) || WINDOWS_RESERVED_NAME_RE.test(seg)) {
      throw new WikiWriteError("INVALID_PATH", 400, `檔名或目錄名包含不合法字元（${seg}）。`);
    }
    if (seg.endsWith(" ") || seg.endsWith(".")) {
      throw new WikiWriteError("INVALID_PATH", 400, `路徑區段結尾不可為空白或句點（${seg}）。`);
    }
  }

  const fileName = segments[segments.length - 1];
  if (path.extname(fileName).toLowerCase() !== ".md") {
    throw new WikiWriteError(
      "INVALID_PATH",
      400,
      `僅允許寫入 Markdown（.md）檔案，已拒絕：${normalized}`
    );
  }

  let realVaultRoot: string;
  try {
    realVaultRoot = fs.realpathSync(vaultRoot);
  } catch {
    throw new WikiWriteError("CONFIG_ERROR", 400, "Vault 根目錄不存在。");
  }

  // Verify wiki/ root itself is a real in-vault directory (not an escaped junction/symlink)
  const wikiRawPath = path.join(realVaultRoot, "wiki");
  let wikiLstat: fs.Stats;
  try {
    wikiLstat = fs.lstatSync(wikiRawPath);
  } catch {
    throw new WikiWriteError("INVALID_PATH", 400, "Vault 中找不到 wiki/ 目錄。");
  }
  if (wikiLstat.isSymbolicLink() || !wikiLstat.isDirectory()) {
    throw new WikiWriteError("INVALID_PATH", 400, "wiki/ 必須為真實資料夾（不可為連結）。");
  }
  const wikiRealRoot = fs.realpathSync(wikiRawPath);
  if (!isStrictlyInside(realVaultRoot, wikiRealRoot)) {
    throw new WikiWriteError("INVALID_PATH", 400, "wiki/ 實際路徑超出 Vault 範圍。");
  }

  // Validate every parent directory segment under wiki/
  const parentSegments = segments.slice(1, -1);
  let currentDir = wikiRealRoot;
  const missingParentDirs: string[] = [];
  let alreadyMissing = false;

  for (let i = 0; i < parentSegments.length; i++) {
    const seg = parentSegments[i];
    const nextPath = path.join(currentDir, seg);
    if (alreadyMissing) {
      missingParentDirs.push(nextPath);
      currentDir = nextPath;
      continue;
    }

    let st: fs.Stats | null = null;
    try {
      st = fs.lstatSync(nextPath);
    } catch (err) {
      if (err && typeof err === "object" && (err as NodeJS.ErrnoException).code === "ENOENT") {
        st = null;
      } else {
        throw new WikiWriteError("INVALID_PATH", 400, `無法驗證父目錄：${nextPath}`);
      }
    }

    if (!st) {
      alreadyMissing = true;
      missingParentDirs.push(nextPath);
      currentDir = nextPath;
      continue;
    }

    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new WikiWriteError(
        "INVALID_PATH",
        400,
        `父目錄為連結或非資料夾，已拒絕寫入：wiki/${parentSegments.slice(0, i + 1).join("/")}`
      );
    }

    const realSub = fs.realpathSync(nextPath);
    if (!isStrictlyInside(wikiRealRoot, realSub) || !isSamePath(realSub, nextPath)) {
      throw new WikiWriteError(
        "INVALID_PATH",
        400,
        `父目錄實際路徑超出 wiki/ 邊界，已拒絕寫入。`
      );
    }
    currentDir = realSub;
  }

  const targetAbsolutePath = path.join(currentDir, fileName);
  if (!isStrictlyInside(wikiRealRoot, targetAbsolutePath)) {
    throw new WikiWriteError("INVALID_PATH", 400, "目標路徑超出 wiki/ 邊界。");
  }

  let exists = false;
  let currentSha256: string | null = null;
  let currentRawBuffer: Buffer | null = null;

  if (!alreadyMissing) {
    let targetLstat: fs.Stats | null = null;
    try {
      targetLstat = fs.lstatSync(targetAbsolutePath);
    } catch (err) {
      if (err && typeof err === "object" && (err as NodeJS.ErrnoException).code === "ENOENT") {
        targetLstat = null;
      } else {
        throw new WikiWriteError("INVALID_PATH", 400, `無法讀取目標檔案狀態：${normalized}`);
      }
    }

    if (targetLstat) {
      if (targetLstat.isSymbolicLink() || !targetLstat.isFile()) {
        throw new WikiWriteError(
          "INVALID_PATH",
          400,
          `目標為符號連結或非一般檔案，已拒絕寫入：${normalized}`
        );
      }
      const realTarget = fs.realpathSync(targetAbsolutePath);
      if (!isStrictlyInside(wikiRealRoot, realTarget) || !isSamePath(realTarget, targetAbsolutePath)) {
        throw new WikiWriteError("INVALID_PATH", 400, "目標實際路徑超出 wiki/ 邊界。");
      }
      exists = true;
      currentRawBuffer = fs.readFileSync(realTarget);
      currentSha256 = sha256Buffer(currentRawBuffer);
    }
  }

  const canonicalRelativePath = `wiki/${[...parentSegments, fileName].join("/")}`;

  return {
    canonicalRelativePath,
    targetAbsolutePath,
    wikiRealRoot,
    exists,
    currentSha256,
    currentRawBuffer,
    missingParentDirs,
  };
}

export function computeProposalDiff(
  targetPath: string,
  baseContent: string,
  proposedContent: string
): ProposalDiffStats {
  const normBase = baseContent.replace(/\r\n/g, "\n");
  const normProposed = proposedContent.replace(/\r\n/g, "\n");

  const changes = diffLines(normBase, normProposed);
  const lines: DiffLineEntry[] = [];
  let addedLines = 0;
  let removedLines = 0;
  let oldLine = 1;
  let newLine = 1;

  for (const part of changes) {
    const rawLines = part.value.split("\n");
    // Drop trailing empty string produced by ending newline
    if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
      rawLines.pop();
    }
    for (const text of rawLines) {
      if (part.added) {
        addedLines++;
        lines.push({ type: "add", text, oldLine: null, newLine: newLine++ });
      } else if (part.removed) {
        removedLines++;
        lines.push({ type: "remove", text, oldLine: oldLine++, newLine: null });
      } else {
        lines.push({ type: "context", text, oldLine: oldLine++, newLine: newLine++ });
      }
    }
  }

  const baseParts = normBase.split("\n");
  if (baseParts.length > 0 && baseParts[baseParts.length - 1] === "") {
    baseParts.pop();
  }
  const baseLineCount = baseParts.length;
  const deletionWarning = baseLineCount > 0 && removedLines / baseLineCount > 0.2;
  const unifiedPatch = createTwoFilesPatch(
    `a/${targetPath}`,
    `b/${targetPath}`,
    normBase,
    normProposed,
    "原文快照",
    "建議草稿",
    { context: 3 }
  );

  return {
    addedLines,
    removedLines,
    baseLineCount,
    deletionWarning,
    unifiedPatch,
    lines,
  };
}

function getBackupsRoot(dataDir: string): string {
  const dir = path.join(dataDir, "backups");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export type WriteFileFn = (targetPath: string, data: Buffer) => void;
export type MkdirFn = (dirPath: string) => void;
export type UnlinkFn = (targetPath: string) => void;
export type WriteTempTextFn = (tmpPath: string, content: string) => void;
export type RenameFileFn = (srcPath: string, destPath: string) => void;

function writeTextFileAtomic(
  targetPath: string,
  content: string,
  options?: {
    writeTempFileFn?: WriteTempTextFn;
    renameFileFn?: RenameFileFn;
  }
): void {
  const dir = path.dirname(targetPath);
  const tmpPath = path.join(
    dir,
    `${path.basename(targetPath)}.${crypto.randomBytes(4).toString("hex")}.tmp`
  );
  const writeTemp =
    options?.writeTempFileFn ?? ((p: string, c: string) => fs.writeFileSync(p, c, "utf8"));
  const rename = options?.renameFileFn ?? ((src: string, dest: string) => fs.renameSync(src, dest));

  try {
    writeTemp(tmpPath, content);
    rename(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore temp cleanup errors
    }
    throw err;
  }
}

export function assertVaultBindingMatches(
  currentVaultRoot: string,
  expectedVaultRoot: string | undefined | null,
  context: "draft" | "backup",
  backupId?: string
): string {
  let currentRealVault: string;
  try {
    currentRealVault = fs.realpathSync(currentVaultRoot);
  } catch {
    throw new WikiWriteError("CONFIG_ERROR", 400, "目前設定的 Vault 根目錄不存在。");
  }

  const trimmedExpected = typeof expectedVaultRoot === "string" ? expectedVaultRoot.trim() : "";
  if (!trimmedExpected) {
    if (context === "draft") {
      throw new WikiWriteError(
        "CONFLICT",
        409,
        "此草稿缺少原 Vault 身分紀錄（舊版草稿），已停止寫回（零變更）。請點擊「重新分析提案」產生綁定目前 Vault 的新草稿。",
        {
          conflicts: [
            { path: "(Vault)", reason: "草稿缺少原 Vault 身分紀錄，請重新分析。" },
          ],
        }
      );
    }
    throw new WikiWriteError(
      "CONFLICT",
      409,
      `此備份清單缺少原 Vault 身分紀錄，無法自動還原（零變更）。請檢視 .data/backups/${backupId ?? "<backupId>"}/ 內的備份檔進行手動恢復。`,
      {
        conflicts: [
          { path: "(Vault)", reason: "備份清單缺少原 Vault 身分紀錄，需手動檢查恢復。" },
        ],
      }
    );
  }

  // Only resolve realpath on the CURRENT Vault; compare against the SAVED canonical Vault path
  // using lexical path normalization (+ case-insensitive compare on Windows) so repointing
  // the original path/junction to another Vault cannot fool the binding check.
  const expectedNormalized = path.resolve(trimmedExpected);
  if (!isSamePath(currentRealVault, expectedNormalized)) {
    const actionLabel = context === "draft" ? "寫回" : "還原";
    const hint =
      context === "draft"
        ? "請切回原 Vault，或於目前 Vault 點擊「重新分析提案」。"
        : "請先將設定切回原 Vault 後再執行還原。";
    throw new WikiWriteError(
      "CONFLICT",
      409,
      `目前設定的 Vault 與原${context === "draft" ? "草稿" : "備份"}所屬 Vault 不一致，整批${actionLabel}已停止（零變更）。${hint}`,
      {
        conflicts: [
          {
            path: "(Vault)",
            reason: `原 Vault：${expectedNormalized}；目前 Vault：${currentRealVault}`,
          },
        ],
      }
    );
  }

  return currentRealVault;
}

export interface ApplyProposalsInput {
  vaultRoot: string;
  /** Canonical Vault root persisted on the draft when the snapshot was created */
  draftVaultRoot?: string | null;
  dataDir: string;
  inboxId: string;
  proposals: InboxProposal[];
  selectedProposalIds: string[];
  editedContents?: Record<string, string>;
  /** Injectable fs writers for deterministic mid-write / mid-mkdir rollback testing */
  writeFileFn?: WriteFileFn;
  mkdirFn?: MkdirFn;
}

export interface ApplyProposalsResult {
  backupId: string;
  appliedAt: string;
  appliedFiles: AppliedFileRecord[];
}

export function applyInboxProposals(input: ApplyProposalsInput): ApplyProposalsResult {
  const {
    vaultRoot,
    draftVaultRoot,
    dataDir,
    inboxId,
    proposals,
    selectedProposalIds,
    editedContents = {},
    writeFileFn = (p, d) => fs.writeFileSync(p, d),
    mkdirFn = (dir) => fs.mkdirSync(dir),
  } = input;

  // Blocker guard: verify current Vault matches the draft's original Vault BEFORE any check/write
  const realVaultRoot = assertVaultBindingMatches(vaultRoot, draftVaultRoot, "draft");

  if (!Array.isArray(selectedProposalIds) || selectedProposalIds.length === 0) {
    throw new WikiWriteError("BAD_REQUEST", 400, "請至少勾選一份要寫回的提案。");
  }

  const proposalById = new Map(proposals.map((p) => [p.id, p]));
  const selectedProposals: InboxProposal[] = [];
  const seenIds = new Set<string>();
  for (const id of selectedProposalIds) {
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    const found = proposalById.get(id);
    if (!found) {
      throw new WikiWriteError("BAD_REQUEST", 400, `找不到指定的提案 ID：${id}`);
    }
    selectedProposals.push(found);
  }

  // Phase 1: Validate ALL targets (path boundary, parent dirs, duplicates, optimistic lock SHA-256)
  const prepared: Array<{
    proposal: InboxProposal;
    target: ValidatedWikiWriteTarget;
    finalBuffer: Buffer;
  }> = [];
  const seenTargets = new Set<string>();
  const conflicts: Array<{ path: string; reason: string }> = [];

  for (const proposal of selectedProposals) {
    const target = validateWikiWritePath(realVaultRoot, proposal.targetPath);
    const dedupeKey =
      process.platform === "win32"
        ? target.canonicalRelativePath.toLowerCase()
        : target.canonicalRelativePath;
    if (seenTargets.has(dedupeKey)) {
      throw new WikiWriteError(
        "BAD_REQUEST",
        400,
        `同一批次包含重複的目標路徑：${target.canonicalRelativePath}`
      );
    }
    seenTargets.add(dedupeKey);

    if (proposal.action === "update") {
      if (!proposal.baseSha256) {
        conflicts.push({
          path: target.canonicalRelativePath,
          reason: "修改提案缺少基準版本雜湊（baseSha256）。",
        });
      } else if (!target.exists) {
        conflicts.push({
          path: target.canonicalRelativePath,
          reason: "目標檔案在審核期間已被外部刪除或移動。",
        });
      } else if (target.currentSha256 !== proposal.baseSha256) {
        conflicts.push({
          path: target.canonicalRelativePath,
          reason: "目標檔案在分析或審核期間已被外部修改（版本不符）。",
        });
      }
    } else if (proposal.action === "create") {
      if (proposal.baseSha256 !== null) {
        conflicts.push({
          path: target.canonicalRelativePath,
          reason: "新增提案的基準版本應為空。",
        });
      } else if (target.exists) {
        conflicts.push({
          path: target.canonicalRelativePath,
          reason: "目標檔案在分析或審核期間已由外部建立，拒絕覆蓋。",
        });
      }
    }

    const editedText =
      typeof editedContents[proposal.id] === "string"
        ? editedContents[proposal.id]
        : proposal.proposedContent;
    const finalBuffer = encodeTextWithFormatting(editedText, proposal.eol, proposal.hadBom);
    prepared.push({ proposal, target, finalBuffer });
  }

  if (conflicts.length > 0) {
    const summary = conflicts.map((c) => `${c.path}（${c.reason}）`).join("；");
    throw new WikiWriteError(
      "CONFLICT",
      409,
      `偵測到版本衝突，整批寫回已停止（未更動任何檔案）：${summary}`,
      { conflicts }
    );
  }

  // Phase 2: Pre-backup ALL existing files BEFORE modifying disk
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupId = `${timestamp}_${crypto.randomBytes(4).toString("hex")}`;
  const backupDir = path.join(getBackupsRoot(dataDir), backupId);
  const backupFilesDir = path.join(backupDir, "files");
  fs.mkdirSync(backupFilesDir, { recursive: true });

  const manifestFiles: BackupFileEntry[] = [];
  for (let i = 0; i < prepared.length; i++) {
    const { proposal, target } = prepared[i];
    let backupFileName: string | null = null;
    if (target.exists && target.currentRawBuffer) {
      backupFileName = `${String(i).padStart(2, "0")}.md.bak`;
      fs.writeFileSync(path.join(backupFilesDir, backupFileName), target.currentRawBuffer);
    }
    manifestFiles.push({
      proposalId: proposal.id,
      relativePath: target.canonicalRelativePath,
      action: proposal.action,
      existedBefore: target.exists,
      beforeSha256: target.currentSha256,
      afterSha256: null,
      backupFileName,
      createdDirs: [],
    });
  }

  const appliedAt = new Date().toISOString();
  const manifest: BackupManifest = {
    backupId,
    inboxId,
    vaultRoot: realVaultRoot,
    createdAt: appliedAt,
    restoredAt: null,
    files: manifestFiles,
  };
  const manifestPath = path.join(backupDir, "manifest.json");
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");

  // Phase 3: Create dirs and write files; track created dirs independently so partial mkdir failures also clean up
  const writtenIndices: number[] = [];
  const createdDirsInBatch: Array<{ dirPath: string; wikiRealRoot: string }> = [];
  const createdDirKeys = new Set<string>();
  const appliedFiles: AppliedFileRecord[] = [];

  try {
    for (let i = 0; i < prepared.length; i++) {
      const { proposal, target, finalBuffer } = prepared[i];
      const entry = manifestFiles[i];

      for (const dirToCreate of target.missingParentDirs) {
        if (!fs.existsSync(dirToCreate)) {
          mkdirFn(dirToCreate);
          // Immediately record every newly created directory independently of writtenIndices
          entry.createdDirs.push(dirToCreate);
          const dirKey =
            process.platform === "win32" ? dirToCreate.toLowerCase() : dirToCreate;
          if (!createdDirKeys.has(dirKey)) {
            createdDirKeys.add(dirKey);
            createdDirsInBatch.push({ dirPath: dirToCreate, wikiRealRoot: target.wikiRealRoot });
          }
        }
      }

      writtenIndices.push(i);
      writeFileFn(target.targetAbsolutePath, finalBuffer);

      const afterSha256 = sha256Buffer(finalBuffer);
      entry.afterSha256 = afterSha256;
      appliedFiles.push({
        proposalId: proposal.id,
        path: target.canonicalRelativePath,
        action: proposal.action,
        beforeSha256: target.currentSha256,
        afterSha256,
        obsidianUrl: buildObsidianUrl(target.targetAbsolutePath),
      });
    }

    // Finalize manifest with afterSha256 and createdDirs
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
    return { backupId, appliedAt, appliedFiles };
  } catch (writeErr) {
    // Mid-mkdir or mid-write failure -> roll back ALL written files AND ALL newly created empty dirs
    const rollbackErrors: string[] = [];

    for (let idx = writtenIndices.length - 1; idx >= 0; idx--) {
      const i = writtenIndices[idx];
      const { target } = prepared[i];
      const entry = manifestFiles[i];
      try {
        if (entry.existedBefore && target.currentRawBuffer) {
          fs.writeFileSync(target.targetAbsolutePath, target.currentRawBuffer);
        } else if (!entry.existedBefore) {
          if (fs.existsSync(target.targetAbsolutePath)) {
            fs.unlinkSync(target.targetAbsolutePath);
          }
        }
      } catch (rbErr) {
        rollbackErrors.push(
          `${target.canonicalRelativePath}: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`
        );
      }
    }

    // Remove every empty directory created in this batch from deepest to shallowest
    const sortedDirs = [...createdDirsInBatch].sort(
      (a, b) => b.dirPath.length - a.dirPath.length
    );
    for (const { dirPath, wikiRealRoot } of sortedDirs) {
      try {
        if (isStrictlyInside(wikiRealRoot, dirPath) && fs.existsSync(dirPath)) {
          const remaining = fs.readdirSync(dirPath);
          if (remaining.length === 0) {
            fs.rmdirSync(dirPath);
          }
        }
      } catch (dirErr) {
        rollbackErrors.push(
          `${dirPath}: ${dirErr instanceof Error ? dirErr.message : String(dirErr)}`
        );
      }
    }

    // Clean up unused backup directory only if rollback succeeded completely
    if (rollbackErrors.length === 0) {
      try {
        fs.rmSync(backupDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup failure
      }
    }

    const causeMsg = writeErr instanceof Error ? writeErr.message : String(writeErr);
    throw new WikiWriteError(
      "WRITE_FAILED",
      500,
      rollbackErrors.length === 0
        ? `寫回中途發生錯誤，已自動還原所有已寫入檔案並清除新建空目錄（磁碟與 Inbox 狀態一致）：${causeMsg}`
        : `寫回失敗且自動還原出現部分錯誤（備份 ID：${backupId} 已保留供人工恢復）：${rollbackErrors.join("; ")}`,
      { details: causeMsg }
    );
  }
}

export interface RestoreBackupInput {
  vaultRoot: string;
  dataDir: string;
  backupId: string;
  /** Optional Inbox consistency check (enforce backup is still the item's active applied backup) */
  validateInboxOwnership?: (manifest: BackupManifest) => void;
  /** Optional persistence callback executed as part of the reversible restore transaction */
  onPersistInboxRestored?: (info: {
    backupId: string;
    inboxId: string;
    restoredAt: string;
  }) => void;
  /** Injectable fs hooks for deterministic fault-injection testing */
  writeFileFn?: WriteFileFn;
  unlinkFn?: UnlinkFn;
  writeManifestTempFn?: WriteTempTextFn;
  renameManifestFn?: RenameFileFn;
}

export interface RestoreBackupResult {
  backupId: string;
  inboxId: string;
  restoredAt: string;
  restoredFiles: Array<{ path: string; action: "restored" | "deleted_created" }>;
}

export function restoreBackup(input: RestoreBackupInput): RestoreBackupResult {
  const {
    vaultRoot,
    dataDir,
    backupId,
    validateInboxOwnership,
    onPersistInboxRestored,
    writeFileFn = (p, d) => fs.writeFileSync(p, d),
    unlinkFn = (p) => fs.unlinkSync(p),
    writeManifestTempFn,
    renameManifestFn,
  } = input;

  if (!BACKUP_ID_RE.test(backupId)) {
    throw new WikiWriteError("INVALID_PATH", 400, "備份 ID 格式無效。");
  }

  const backupDir = path.join(getBackupsRoot(dataDir), backupId);
  const manifestPath = path.join(backupDir, "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    throw new WikiWriteError("NOT_FOUND", 404, `找不到指定備份：${backupId}`);
  }

  let originalManifestRaw: string;
  let manifest: BackupManifest;
  try {
    originalManifestRaw = fs.readFileSync(manifestPath, "utf8");
    manifest = JSON.parse(originalManifestRaw) as BackupManifest;
  } catch {
    throw new WikiWriteError("INTERNAL_ERROR", 500, "備份清單損毀，無法還原。");
  }

  if (manifest.restoredAt) {
    throw new WikiWriteError("CONFLICT", 409, "此備份已完成還原，請勿重複執行。");
  }

  // Blocker guard: verify current Vault matches the backup's original Vault BEFORE any touch
  const realVaultRoot = assertVaultBindingMatches(
    vaultRoot,
    manifest.vaultRoot,
    "backup",
    backupId
  );

  // Major guard: verify this backup is still the Inbox item's current applied version
  if (validateInboxOwnership) {
    validateInboxOwnership(manifest);
  }

  // Phase 1: Pre-validate all targets & ensure files were not modified externally after apply
  const prepared: Array<{
    entry: BackupFileEntry;
    target: ValidatedWikiWriteTarget;
    backupBuffer: Buffer | null;
    appliedRawBuffer: Buffer;
  }> = [];
  const conflicts: Array<{ path: string; reason: string }> = [];

  for (const entry of manifest.files) {
    const target = validateWikiWritePath(realVaultRoot, entry.relativePath);
    if (!target.exists || !target.currentRawBuffer) {
      conflicts.push({
        path: target.canonicalRelativePath,
        reason: "套用後的目標檔案已不存在，無法安全還原。",
      });
    } else if (entry.afterSha256 && target.currentSha256 !== entry.afterSha256) {
      conflicts.push({
        path: target.canonicalRelativePath,
        reason: "檔案在寫回後已被外部修改，拒絕直接覆蓋還原。",
      });
    }

    let backupBuffer: Buffer | null = null;
    if (entry.existedBefore) {
      if (!entry.backupFileName) {
        throw new WikiWriteError("INTERNAL_ERROR", 500, `備份缺少原始檔案：${entry.relativePath}`);
      }
      const bakPath = path.join(backupDir, "files", path.basename(entry.backupFileName));
      if (!fs.existsSync(bakPath)) {
        throw new WikiWriteError("INTERNAL_ERROR", 500, `備份檔案遺失：${entry.backupFileName}`);
      }
      backupBuffer = fs.readFileSync(bakPath);
    }

    if (target.currentRawBuffer) {
      prepared.push({
        entry,
        target,
        backupBuffer,
        appliedRawBuffer: target.currentRawBuffer,
      });
    }
  }

  if (conflicts.length > 0) {
    const summary = conflicts.map((c) => `${c.path}（${c.reason}）`).join("；");
    throw new WikiWriteError(
      "CONFLICT",
      409,
      `偵測到寫回後的外部變更，已中止還原（零變更）：${summary}`,
      { conflicts }
    );
  }

  // Phase 2: Reversible restore (disk -> manifest -> Inbox state) with full rollback on failure
  const restoredSteps: Array<{
    preparedIdx: number;
    removedDirs: string[];
  }> = [];
  const restoredFiles: Array<{ path: string; action: "restored" | "deleted_created" }> = [];
  let manifestUpdated = false;
  const restoredAt = new Date().toISOString();

  try {
    for (let i = prepared.length - 1; i >= 0; i--) {
      const { entry, target, backupBuffer } = prepared[i];
      const removedDirs: string[] = [];

      if (entry.existedBefore && backupBuffer) {
        restoredSteps.push({ preparedIdx: i, removedDirs });
        writeFileFn(target.targetAbsolutePath, backupBuffer);
        restoredFiles.push({ path: target.canonicalRelativePath, action: "restored" });
      } else {
        restoredSteps.push({ preparedIdx: i, removedDirs });
        if (fs.existsSync(target.targetAbsolutePath)) {
          unlinkFn(target.targetAbsolutePath);
        }
        for (let d = entry.createdDirs.length - 1; d >= 0; d--) {
          const dir = entry.createdDirs[d];
          if (isStrictlyInside(target.wikiRealRoot, dir) && fs.existsSync(dir)) {
            try {
              if (fs.readdirSync(dir).length === 0) {
                fs.rmdirSync(dir);
                removedDirs.push(dir);
              }
            } catch {
              // Ignore non-empty dir
            }
          }
        }
        restoredFiles.push({ path: target.canonicalRelativePath, action: "deleted_created" });
      }
    }

    // Atomically update manifest.json via same-directory temp file + rename
    // so partial temp writes or rename failures leave the original manifest untouched.
    const updatedManifest: BackupManifest = { ...manifest, restoredAt };
    writeTextFileAtomic(manifestPath, JSON.stringify(updatedManifest, null, 2), {
      writeTempFileFn: writeManifestTempFn,
      renameFileFn: renameManifestFn,
    });
    manifestUpdated = true;

    // Commit Inbox state while still inside rollback boundary
    if (onPersistInboxRestored) {
      onPersistInboxRestored({
        backupId,
        inboxId: manifest.inboxId,
        restoredAt,
      });
    }

    return {
      backupId,
      inboxId: manifest.inboxId,
      restoredAt,
      restoredFiles: restoredFiles.reverse(),
    };
  } catch (err) {
    // Roll back disk AND (if already replaced) atomically restore original manifest.json
    // so disk, backup manifest, and Inbox state remain consistent and retryable.
    const rollbackErrors: string[] = [];

    if (manifestUpdated) {
      try {
        writeTextFileAtomic(manifestPath, originalManifestRaw);
      } catch (mErr) {
        rollbackErrors.push(
          `manifest.json: ${mErr instanceof Error ? mErr.message : String(mErr)}`
        );
      }
    }

    for (let s = restoredSteps.length - 1; s >= 0; s--) {
      const { preparedIdx, removedDirs } = restoredSteps[s];
      const { target, appliedRawBuffer } = prepared[preparedIdx];
      try {
        // Recreate any removed empty dirs from shallowest to deepest
        for (let d = removedDirs.length - 1; d >= 0; d--) {
          const dir = removedDirs[d];
          if (isStrictlyInside(target.wikiRealRoot, dir) && !fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
          }
        }
        fs.writeFileSync(target.targetAbsolutePath, appliedRawBuffer);
      } catch (rbErr) {
        rollbackErrors.push(
          `${target.canonicalRelativePath}: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`
        );
      }
    }

    if (rollbackErrors.length === 0 && err instanceof InboxStoreError) {
      throw err;
    }

    const causeMsg = err instanceof Error ? err.message : String(err);
    throw new WikiWriteError(
      "WRITE_FAILED",
      500,
      rollbackErrors.length === 0
        ? `還原中途發生錯誤，已自動回滾回套用後狀態（磁碟、備份與 Inbox 狀態維持一致，可重試還原）：${causeMsg}`
        : `還原失敗且回滾時發生錯誤，請檢視 .data/backups/${backupId}/ 內的備份檔與 manifest.json 手動核對狀態：${rollbackErrors.join("; ")}`,
      { details: causeMsg }
    );
  }
}

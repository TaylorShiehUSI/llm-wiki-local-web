import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type {
  CsvPreviewData,
  InstantSearchMatch,
  InstantSearchResponse,
  NotePreview,
  SourceType,
} from "./types.js";

const IGNORED_DIRS = new Set([
  ".obsidian",
  ".git",
  ".vendor",
  "node_modules",
  "tmp",
  ".trash",
]);

export const SEARCHABLE_EXTENSIONS: Record<"wiki" | "raw", ReadonlySet<string>> = {
  wiki: new Set([".md"]),
  raw: new Set([".csv", ".md"]),
};

export const PREVIEWABLE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".md",
  ".csv",
  ".txt",
  ".json",
  ".yaml",
  ".yml",
]);

const MAX_SEARCH_FILE_BYTES = 10 * 1024 * 1024; // 10 MB per file safety cap
export const MAX_CSV_STREAM_BYTES = 2 * 1024 * 1024; // 2 MB bounded stream read for CSV preview
export const MAX_TEXT_STREAM_BYTES = 256 * 1024; // 256 KB bounded stream read for text preview
const MAX_PREVIEW_TEXT_BYTES = 200 * 1024; // 200 KB raw text display cap
const MAX_PREVIEW_LINES = 1200;
const MAX_CSV_PREVIEW_ROWS = 200;
const MAX_CSV_PARSED_RECORDS = 50_000;

const STOCK_CODE_TOKEN_RE = /^\d{4,6}[a-z]?$/i;
const CODE_HEADER_RE =
  /^(symbol|ticker|code|stock_?id|stock_?code|sec_?code|代號|股號|股票代號|證券代號)$/i;

export class VaultPathError extends Error {
  readonly code: "INVALID_PATH" | "NOT_FOUND";
  constructor(code: "INVALID_PATH" | "NOT_FOUND", message: string) {
    super(message);
    this.code = code;
  }
}

export function classifySourceType(relativePath: string): SourceType {
  const lower = relativePath.replace(/\\/g, "/").toLowerCase();
  if (lower.startsWith("wiki/")) return "wiki";
  if (lower.startsWith("raw/")) return "raw";
  return "other";
}

function isPathInsideOrEqualRoot(
  rootPath: string,
  candidatePath: string,
  allowEqual: boolean
): boolean {
  const normRoot = path.resolve(rootPath);
  const normCandidate = path.resolve(candidatePath);
  const rootCmp = process.platform === "win32" ? normRoot.toLowerCase() : normRoot;
  const candCmp = process.platform === "win32" ? normCandidate.toLowerCase() : normCandidate;
  if (allowEqual && candCmp === rootCmp) return true;
  const prefix = rootCmp.endsWith(path.sep) ? rootCmp : rootCmp + path.sep;
  return candCmp.startsWith(prefix);
}

function sanitizeRelativeInput(inputRelativePath: string): string {
  const trimmed = (inputRelativePath ?? "").trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new VaultPathError("INVALID_PATH", "檔案路徑無效。");
  }

  // Reject absolute paths, Windows drive letters, UNC paths, and protocol prefixes
  if (
    path.isAbsolute(trimmed) ||
    /^[a-zA-Z]:/.test(trimmed) ||
    trimmed.startsWith("\\\\") ||
    trimmed.startsWith("//")
  ) {
    throw new VaultPathError("INVALID_PATH", "不允許存取 Vault 外的絕對路徑。");
  }

  const normalizedInput = trimmed.replace(/\\/g, "/").replace(/^\.\//, "");
  const segments = normalizedInput.split("/");
  if (segments.some((s) => s === "..")) {
    throw new VaultPathError("INVALID_PATH", "不允許包含上層目錄跳脫（..）的路徑。");
  }
  return normalizedInput;
}

export interface ResolvedVaultDirectory {
  relativePath: string;
  realPath: string;
}

export function resolveVaultDirectory(
  vaultRoot: string,
  inputRelativeDir: string
): ResolvedVaultDirectory {
  if (!vaultRoot) {
    throw new VaultPathError("INVALID_PATH", "尚未設定 Vault 路徑。");
  }
  const normalizedInput = sanitizeRelativeInput(inputRelativeDir);

  let realRoot: string;
  try {
    realRoot = fs.realpathSync(vaultRoot);
  } catch {
    throw new VaultPathError("INVALID_PATH", "Vault 根目錄不存在。");
  }

  const candidate = path.resolve(realRoot, normalizedInput);
  if (!isPathInsideOrEqualRoot(realRoot, candidate, false)) {
    throw new VaultPathError("INVALID_PATH", "目錄路徑超出 Vault 範圍，已拒絕存取。");
  }

  let realTarget: string;
  try {
    realTarget = fs.realpathSync(candidate);
  } catch {
    throw new VaultPathError("NOT_FOUND", `Vault 內找不到目錄：${normalizedInput}`);
  }

  if (!isPathInsideOrEqualRoot(realRoot, realTarget, false)) {
    throw new VaultPathError("INVALID_PATH", "目錄符號連結指向 Vault 外，已拒絕存取。");
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(realTarget);
  } catch {
    throw new VaultPathError("NOT_FOUND", `Vault 內找不到目錄：${normalizedInput}`);
  }
  if (!stat.isDirectory()) {
    throw new VaultPathError("INVALID_PATH", "目標不是資料夾。");
  }

  const relativePath = path.relative(realRoot, realTarget).replace(/\\/g, "/");
  return { relativePath, realPath: realTarget };
}

export interface ResolvedVaultFile {
  relativePath: string;
  realPath: string;
  sourceType: SourceType;
  extension: string;
  stat: fs.Stats;
}

export interface ResolveVaultFileOptions {
  allowedExtensions?: ReadonlySet<string>;
}

export function resolveVaultFile(
  vaultRoot: string,
  inputRelativePath: string,
  options?: ResolveVaultFileOptions
): ResolvedVaultFile {
  if (!vaultRoot) {
    throw new VaultPathError("INVALID_PATH", "尚未設定 Vault 路徑。");
  }
  const normalizedInput = sanitizeRelativeInput(inputRelativePath);

  let realRoot: string;
  try {
    realRoot = fs.realpathSync(vaultRoot);
  } catch {
    throw new VaultPathError("INVALID_PATH", "Vault 根目錄不存在。");
  }

  const candidate = path.resolve(realRoot, normalizedInput);
  if (!isPathInsideOrEqualRoot(realRoot, candidate, false)) {
    throw new VaultPathError("INVALID_PATH", "路徑超出 Vault 範圍，已拒絕存取。");
  }

  let realTarget: string;
  try {
    realTarget = fs.realpathSync(candidate);
  } catch {
    throw new VaultPathError("NOT_FOUND", `Vault 內找不到檔案：${normalizedInput}`);
  }

  if (!isPathInsideOrEqualRoot(realRoot, realTarget, false)) {
    throw new VaultPathError("INVALID_PATH", "檔案符號連結指向 Vault 外，已拒絕存取。");
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(realTarget);
  } catch {
    throw new VaultPathError("NOT_FOUND", `Vault 內找不到檔案：${normalizedInput}`);
  }
  if (!stat.isFile()) {
    throw new VaultPathError("INVALID_PATH", "目標不是可存取的檔案。");
  }

  const extension = path.extname(realTarget).toLowerCase();
  if (options?.allowedExtensions && !options.allowedExtensions.has(extension)) {
    throw new VaultPathError(
      "INVALID_PATH",
      `此檔案格式（${extension || "未知"}）不在允許的純文字存取清單中。`
    );
  }

  const relativePath = path.relative(realRoot, realTarget).replace(/\\/g, "/");
  return {
    relativePath,
    realPath: realTarget,
    sourceType: classifySourceType(relativePath),
    extension,
    stat,
  };
}

export function buildObsidianUrl(realPath: string): string {
  return `obsidian://open?path=${encodeURIComponent(realPath)}`;
}

/**
 * When a stream read is capped at a fixed byte limit, the final 1–3 bytes may slice
 * through the middle of a multi-byte UTF-8 character. Trim ONLY that trailing incomplete
 * UTF-8 sequence so the valid UTF-8 prefix decodes cleanly without falling back to Big5.
 */
function trimIncompleteTrailingUtf8(slice: Uint8Array): Uint8Array {
  const len = slice.length;
  if (len === 0) return slice;

  // Walk backward over at most 3 trailing continuation bytes (10xxxxxx)
  let start = len - 1;
  let contCount = 0;
  while (start >= 0 && contCount < 3 && (slice[start] & 0xc0) === 0x80) {
    start--;
    contCount++;
  }
  if (start < 0) return slice;

  const lead = slice[start];
  let expectedLen = 0;
  if ((lead & 0x80) === 0) {
    expectedLen = 1;
  } else if ((lead & 0xe0) === 0xc0) {
    expectedLen = 2;
  } else if ((lead & 0xf0) === 0xe0) {
    expectedLen = 3;
  } else if ((lead & 0xf8) === 0xf0) {
    expectedLen = 4;
  } else {
    // Not a valid UTF-8 lead byte (e.g. Big5 bytes) — leave untouched
    return slice;
  }

  const actualLen = len - start;
  if (expectedLen > 1 && actualLen < expectedLen) {
    return slice.subarray(0, start);
  }
  return slice;
}

export function decodeTextBuffer(
  buf: Buffer,
  options?: { truncated?: boolean }
): string {
  // Strip UTF-8 BOM if present
  const slice =
    buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf
      ? buf.subarray(3)
      : buf;

  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(slice);
  } catch {
    if (options?.truncated) {
      const trimmed = trimIncompleteTrailingUtf8(slice);
      if (trimmed.length < slice.length) {
        try {
          return new TextDecoder("utf-8", { fatal: true }).decode(trimmed);
        } catch {
          // Prefix itself is not valid UTF-8 (e.g. Big5 file); fall through to Big5
        }
      }
    }
    try {
      return new TextDecoder("big5").decode(slice);
    } catch {
      return new TextDecoder("utf-8", { fatal: false }).decode(slice);
    }
  }
}

export interface BoundedReadResult {
  buffer: Buffer;
  bytesRead: number;
  fileSize: number;
  readTruncated: boolean;
}

export async function readFileBounded(
  realPath: string,
  maxBytes: number,
  knownFileSize?: number
): Promise<BoundedReadResult> {
  const fileSize = knownFileSize ?? (await fsp.stat(realPath)).size;
  if (fileSize === 0 || maxBytes <= 0) {
    return {
      buffer: Buffer.alloc(0),
      bytesRead: 0,
      fileSize,
      readTruncated: fileSize > 0,
    };
  }

  const limit = Math.min(fileSize, maxBytes);
  const chunks: Buffer[] = [];
  let totalRead = 0;

  await new Promise<void>((resolve, reject) => {
    const stream = fs.createReadStream(realPath, {
      start: 0,
      end: limit - 1,
      highWaterMark: 64 * 1024,
    });
    stream.on("data", (chunk: string | Buffer) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      chunks.push(buf);
      totalRead += buf.length;
    });
    stream.on("error", reject);
    stream.on("end", resolve);
  });

  const buffer = Buffer.concat(chunks, totalRead);
  return {
    buffer,
    bytesRead: totalRead,
    fileSize,
    readTruncated: fileSize > maxBytes,
  };
}

export interface ParsedCsvRecord {
  lineNumber: number;
  cells: string[];
}

export interface ParseCsvResult {
  records: ParsedCsvRecord[];
  droppedPartialTrailingRecord: boolean;
  hitRecordLimit: boolean;
}

/**
 * RFC 4180 compliant stateful CSV parser supporting quoted commas, escaped quotes (""),
 * and embedded newlines inside quoted fields.
 */
export function parseCsvRecords(
  text: string,
  options?: { dropTrailingPartialRecord?: boolean; maxRecords?: number }
): ParseCsvResult {
  const maxRecords = options?.maxRecords ?? MAX_CSV_PARSED_RECORDS;
  const records: ParsedCsvRecord[] = [];
  let currentCells: string[] = [];
  let currentField = "";
  let inQuotes = false;
  let fieldStarted = false;
  let recordStartLine = 1;
  let currentLine = 1;
  let hasRecordContent = false;
  let hitRecordLimit = false;

  const pushRecord = () => {
    currentCells.push(currentField);
    const isBlankSingleCell =
      currentCells.length === 1 && currentCells[0].trim() === "" && !fieldStarted;
    if (!isBlankSingleCell) {
      records.push({ lineNumber: recordStartLine, cells: currentCells });
    }
    currentCells = [];
    currentField = "";
    fieldStarted = false;
    hasRecordContent = false;
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < text.length && text[i + 1] === '"') {
          currentField += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === "\r") {
          if (i + 1 < text.length && text[i + 1] === "\n") {
            currentField += "\n";
            i++;
          } else {
            currentField += "\n";
          }
          currentLine++;
        } else if (ch === "\n") {
          currentField += "\n";
          currentLine++;
        } else {
          currentField += ch;
        }
      }
      continue;
    }

    if (!hasRecordContent && ch !== "\r" && ch !== "\n") {
      recordStartLine = currentLine;
      hasRecordContent = true;
    }

    if (ch === '"' && !fieldStarted && currentField.length === 0) {
      inQuotes = true;
      fieldStarted = true;
      continue;
    }

    if (ch === ",") {
      currentCells.push(currentField);
      currentField = "";
      fieldStarted = false;
      continue;
    }

    if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && i + 1 < text.length && text[i + 1] === "\n") {
        i++;
      }
      if (hasRecordContent) {
        pushRecord();
        if (records.length >= maxRecords) {
          hitRecordLimit = i + 1 < text.length;
          break;
        }
      }
      currentLine++;
      continue;
    }

    currentField += ch;
    fieldStarted = true;
  }

  let droppedPartialTrailingRecord = false;
  if (!hitRecordLimit && (hasRecordContent || currentCells.length > 0 || currentField.length > 0)) {
    if (options?.dropTrailingPartialRecord || inQuotes) {
      // Stream was truncated mid-file or final record has an unclosed quote; drop incomplete tail
      droppedPartialTrailingRecord = true;
    } else {
      pushRecord();
    }
  } else if (options?.dropTrailingPartialRecord && records.length > 0) {
    // Even if truncated cleanly on a newline boundary, signal caller via streamTruncated separately
    droppedPartialTrailingRecord = false;
  }

  return { records, droppedPartialTrailingRecord, hitRecordLimit };
}

function tokenizeQuery(query: string): string[] {
  const cleaned = query.trim();
  if (!cleaned) return [];
  const rawTokens = cleaned
    .split(/[\s/／,，、]+/)
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length > 0);
  return Array.from(new Set(rawTokens));
}

function isStockCodeToken(token: string): boolean {
  return STOCK_CODE_TOKEN_RE.test(token);
}

function findCodeColumnIndices(headers: string[]): number[] {
  const indices: number[] = [];
  for (let i = 0; i < headers.length; i++) {
    const h = headers[i].trim();
    if (CODE_HEADER_RE.test(h)) {
      indices.push(i);
    }
  }
  return indices;
}

function normalizeStockCodeCell(cell: string): string {
  return cell
    .trim()
    .replace(/\.(tw|two)$/i, "")
    .toLowerCase();
}

function doesCsvRecordMatchTerm(
  cells: string[],
  term: string,
  codeColIndices: number[]
): boolean {
  if (codeColIndices.length > 0 && isStockCodeToken(term)) {
    for (const colIdx of codeColIndices) {
      if (colIdx < cells.length && normalizeStockCodeCell(cells[colIdx]) === term) {
        return true;
      }
    }
    return false;
  }
  for (const cell of cells) {
    if (cell.toLowerCase().includes(term)) return true;
  }
  return false;
}

async function collectSearchableFiles(vaultRoot: string): Promise<ResolvedVaultFile[]> {
  const realRoot = fs.realpathSync(vaultRoot);
  const results: ResolvedVaultFile[] = [];
  const visitedRealDirs = new Set<string>();
  const seenRealFiles = new Set<string>();

  for (const folder of ["wiki", "raw"] as const) {
    let rootDir: ResolvedVaultDirectory;
    try {
      rootDir = resolveVaultDirectory(realRoot, folder);
    } catch {
      // Missing folder or symlink escaping Vault — safely skip
      continue;
    }

    const allowedExts = SEARCHABLE_EXTENSIONS[folder];

    async function walk(currentDir: ResolvedVaultDirectory): Promise<void> {
      const dirKey =
        process.platform === "win32"
          ? currentDir.realPath.toLowerCase()
          : currentDir.realPath;
      if (visitedRealDirs.has(dirKey)) return;
      visitedRealDirs.add(dirKey);

      let entries: fs.Dirent[];
      try {
        entries = await fsp.readdir(currentDir.realPath, { withFileTypes: true });
      } catch {
        return;
      }

      for (const entry of entries) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        const childRel = currentDir.relativePath
          ? `${currentDir.relativePath}/${entry.name}`
          : entry.name;

        if (entry.isDirectory()) {
          try {
            const subDir = resolveVaultDirectory(realRoot, childRel);
            await walk(subDir);
          } catch {
            // Directory junction / symlink escaping Vault — reject & skip
          }
          continue;
        }

        if (entry.isSymbolicLink()) {
          // Could be a symlink to either a directory or a file; validate via shared helpers
          try {
            const subDir = resolveVaultDirectory(realRoot, childRel);
            await walk(subDir);
            continue;
          } catch {
            // Not a valid in-vault directory; try resolving as in-vault file below
          }
        }

        if (entry.isFile() || entry.isSymbolicLink()) {
          try {
            const resolved = resolveVaultFile(realRoot, childRel, {
              allowedExtensions: allowedExts,
            });
            const fileKey =
              process.platform === "win32"
                ? resolved.realPath.toLowerCase()
                : resolved.realPath;
            if (!seenRealFiles.has(fileKey)) {
              seenRealFiles.add(fileKey);
              results.push(resolved);
            }
          } catch {
            // Disallowed extension or symlink escaping Vault — safely skip
          }
        }
      }
    }

    await walk(rootDir);
  }

  return results;
}

function extractSnippet(line: string, terms: string[]): string {
  const compact = line.replace(/\s+/g, " ").trim();
  if (compact.length <= 200) return compact;
  const lower = compact.toLowerCase();
  let firstIdx = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx !== -1 && (firstIdx === -1 || idx < firstIdx)) {
      firstIdx = idx;
    }
  }
  if (firstIdx === -1) return compact.slice(0, 200) + "…";
  const start = Math.max(0, firstIdx - 60);
  const end = Math.min(compact.length, start + 200);
  return (start > 0 ? "…" : "") + compact.slice(start, end) + (end < compact.length ? "…" : "");
}

function searchCsvText(
  relLower: string,
  text: string,
  terms: string[],
  hasSlashOrDelimiter: boolean
): {
  isMatch: boolean;
  matchedTerms: number;
  lineNumber: number | null;
  snippet: string;
  matchCount: number;
  filenameHit: boolean;
} {
  const { records } = parseCsvRecords(text, { maxRecords: MAX_CSV_PARSED_RECORDS });
  if (records.length === 0) {
    return {
      isMatch: false,
      matchedTerms: 0,
      lineNumber: null,
      snippet: "",
      matchCount: 0,
      filenameHit: false,
    };
  }

  const headers = records[0].cells;
  const codeColIndices = findCodeColumnIndices(headers);
  const dataRecords = records.slice(1);

  const matchedTermSet = new Set<string>();
  const filenameTerms = new Set<string>();
  for (const t of terms) {
    if (relLower.includes(t)) {
      matchedTermSet.add(t);
      filenameTerms.add(t);
    }
  }

  let lineNumber: number | null = null;
  let snippet = "";
  let matchCount = 0;

  for (const rec of dataRecords) {
    let rowHitAny = false;
    for (const t of terms) {
      if (doesCsvRecordMatchTerm(rec.cells, t, codeColIndices)) {
        matchedTermSet.add(t);
        rowHitAny = true;
      }
    }
    if (rowHitAny) {
      matchCount++;
      if (lineNumber === null) {
        lineNumber = rec.lineNumber;
        snippet = extractSnippet(rec.cells.join(","), terms);
      }
    }
  }

  const matchedTerms = matchedTermSet.size;
  const isMatch = hasSlashOrDelimiter ? matchedTerms > 0 : matchedTerms === terms.length;
  const filenameHit = hasSlashOrDelimiter
    ? filenameTerms.size > 0
    : filenameTerms.size === terms.length;

  return { isMatch, matchedTerms, lineNumber, snippet, matchCount, filenameHit };
}

export async function instantSearch(
  vaultRoot: string,
  query: string,
  limit = 60
): Promise<InstantSearchResponse> {
  const started = Date.now();
  const trimmed = query.trim();
  if (!trimmed) {
    return {
      query: trimmed,
      totalMatches: 0,
      wikiCount: 0,
      rawCount: 0,
      scannedFiles: 0,
      elapsedMs: 0,
      results: [],
    };
  }

  const realRoot = fs.realpathSync(vaultRoot);
  const terms = tokenizeQuery(trimmed);
  const hasSlashOrDelimiter = /[/／,，、]/.test(trimmed);
  const files = await collectSearchableFiles(realRoot);

  const matches: Array<InstantSearchMatch & { matchedTerms: number }> = [];
  const CONCURRENCY = 24;
  let index = 0;

  async function worker(): Promise<void> {
    while (index < files.length) {
      const candidate = files[index++];

      // Re-verify through shared Vault boundary + extension validator right before reading
      const allowedExts =
        candidate.sourceType === "wiki" || candidate.sourceType === "raw"
          ? SEARCHABLE_EXTENSIONS[candidate.sourceType]
          : PREVIEWABLE_EXTENSIONS;
      let verified: ResolvedVaultFile;
      try {
        verified = resolveVaultFile(realRoot, candidate.relativePath, {
          allowedExtensions: allowedExts,
        });
      } catch {
        continue;
      }

      if (verified.stat.size > MAX_SEARCH_FILE_BYTES) continue;

      let readRes: BoundedReadResult;
      try {
        readRes = await readFileBounded(
          verified.realPath,
          MAX_SEARCH_FILE_BYTES,
          verified.stat.size
        );
      } catch {
        continue;
      }

      const text = decodeTextBuffer(readRes.buffer, {
        truncated: readRes.readTruncated,
      });
      const relLower = verified.relativePath.toLowerCase();

      if (verified.extension === ".csv") {
        const csvRes = searchCsvText(relLower, text, terms, hasSlashOrDelimiter);
        if (!csvRes.isMatch) continue;
        const matchedIn: InstantSearchMatch["matchedIn"] =
          csvRes.filenameHit && csvRes.matchCount > 0
            ? "both"
            : csvRes.filenameHit
              ? "filename"
              : "content";
        const snippet =
          csvRes.snippet ||
          extractSnippet(
            text.split(/\r?\n/).find((l) => l.trim().length > 0) ?? "",
            terms
          );
        matches.push({
          path: verified.relativePath,
          name: path.basename(verified.relativePath),
          sourceType: verified.sourceType,
          extension: verified.extension,
          matchedIn,
          lineNumber: csvRes.lineNumber,
          snippet,
          matchCount: csvRes.matchCount,
          sizeBytes: verified.stat.size,
          modifiedAt: verified.stat.mtime.toISOString(),
          matchedTerms: csvRes.matchedTerms,
        });
        continue;
      }

      // Markdown / text search
      const textLower = text.toLowerCase();
      const combinedLower = relLower + "\n" + textLower;
      const matchedTerms = terms.filter((t) => combinedLower.includes(t)).length;
      const isMatch = hasSlashOrDelimiter
        ? matchedTerms > 0
        : matchedTerms === terms.length;
      if (!isMatch) continue;

      const filenameMatchesAll = terms.every((t) => relLower.includes(t));
      const filenameMatchesAny = hasSlashOrDelimiter && terms.some((t) => relLower.includes(t));
      const contentMatched = terms.some((t) => textLower.includes(t));

      let lineNumber: number | null = null;
      let snippet = "";
      let matchCount = 0;

      if (contentMatched) {
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          const lineLower = lines[i].toLowerCase();
          if (terms.some((t) => lineLower.includes(t))) {
            matchCount++;
            if (lineNumber === null) {
              lineNumber = i + 1;
              snippet = extractSnippet(lines[i], terms);
            }
          }
        }
      }

      const matchedIn: InstantSearchMatch["matchedIn"] =
        (filenameMatchesAll || filenameMatchesAny) && matchCount > 0
          ? "both"
          : filenameMatchesAll || filenameMatchesAny
            ? "filename"
            : "content";

      if (!snippet) {
        const firstNonEmpty = text.split(/\r?\n/).find((l) => l.trim().length > 0) ?? "";
        snippet = extractSnippet(firstNonEmpty, terms);
      }

      matches.push({
        path: verified.relativePath,
        name: path.basename(verified.relativePath),
        sourceType: verified.sourceType,
        extension: verified.extension,
        matchedIn,
        lineNumber,
        snippet,
        matchCount,
        sizeBytes: verified.stat.size,
        modifiedAt: verified.stat.mtime.toISOString(),
        matchedTerms,
      });
    }
  }

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, files.length) }, () => worker()));

  matches.sort((a, b) => {
    const termDiff = b.matchedTerms - a.matchedTerms;
    if (termDiff !== 0) return termDiff;
    const rank = (m: InstantSearchMatch) =>
      m.matchedIn === "both" ? 3 : m.matchedIn === "filename" ? 2 : 1;
    const rankDiff = rank(b) - rank(a);
    if (rankDiff !== 0) return rankDiff;
    if (a.sourceType !== b.sourceType) {
      return a.sourceType === "wiki" ? -1 : 1;
    }
    const timeDiff = b.modifiedAt.localeCompare(a.modifiedAt);
    if (timeDiff !== 0) return timeDiff;
    return b.matchCount - a.matchCount;
  });

  const stripInternal = (
    list: Array<InstantSearchMatch & { matchedTerms: number }>
  ): InstantSearchMatch[] => list.map(({ matchedTerms: _m, ...rest }) => rest);

  const wikiAll = stripInternal(matches.filter((m) => m.sourceType === "wiki"));
  const rawAll = stripInternal(matches.filter((m) => m.sourceType === "raw"));

  const half = Math.floor(limit / 2);
  let selected: InstantSearchMatch[];
  if (wikiAll.length <= half) {
    selected = [...wikiAll, ...rawAll.slice(0, limit - wikiAll.length)];
  } else if (rawAll.length <= half) {
    selected = [...wikiAll.slice(0, limit - rawAll.length), ...rawAll];
  } else {
    selected = [...wikiAll.slice(0, half), ...rawAll.slice(0, limit - half)];
  }

  return {
    query: trimmed,
    totalMatches: matches.length,
    wikiCount: wikiAll.length,
    rawCount: rawAll.length,
    scannedFiles: files.length,
    elapsedMs: Date.now() - started,
    results: selected,
  };
}

function formatSizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function buildCsvPreview(
  text: string,
  readResult: BoundedReadResult,
  highlightQuery?: string
): CsvPreviewData {
  const parsed = parseCsvRecords(text, {
    dropTrailingPartialRecord: readResult.readTruncated,
    maxRecords: MAX_CSV_PARSED_RECORDS,
  });

  if (parsed.records.length === 0) {
    return {
      headers: [],
      rows: [],
      totalRows: 0,
      parsedRows: 0,
      truncated: readResult.readTruncated,
      streamTruncated: readResult.readTruncated,
      truncationReason: readResult.readTruncated
        ? `檔案大小 ${formatSizeLabel(readResult.fileSize)}，已達 ${formatSizeLabel(MAX_CSV_STREAM_BYTES)} 串流讀取上限。`
        : undefined,
    };
  }

  const headers = parsed.records[0].cells;
  const codeColIndices = findCodeColumnIndices(headers);
  const dataRecords = parsed.records.slice(1);
  const parsedRows = dataRecords.length;
  const terms = highlightQuery ? tokenizeQuery(highlightQuery) : [];

  const matchedRows: Array<{ lineNumber: number; cells: string[]; matched: boolean }> = [];
  const otherRows: Array<{ lineNumber: number; cells: string[]; matched: boolean }> = [];

  for (const rec of dataRecords) {
    const matched =
      terms.length > 0 &&
      terms.some((t) => doesCsvRecordMatchTerm(rec.cells, t, codeColIndices));
    if (matched) {
      if (matchedRows.length < MAX_CSV_PREVIEW_ROWS) {
        matchedRows.push({ lineNumber: rec.lineNumber, cells: rec.cells, matched: true });
      }
    } else if (otherRows.length < MAX_CSV_PREVIEW_ROWS) {
      otherRows.push({ lineNumber: rec.lineNumber, cells: rec.cells, matched: false });
    }
  }

  let rows: Array<{ lineNumber: number; cells: string[]; matched: boolean }>;
  if (matchedRows.length > 0) {
    const remaining = Math.max(0, MAX_CSV_PREVIEW_ROWS - matchedRows.length);
    rows = [...matchedRows, ...otherRows.slice(0, Math.min(remaining, 30))];
  } else {
    rows = otherRows.slice(0, MAX_CSV_PREVIEW_ROWS);
  }

  const streamTruncated =
    readResult.readTruncated || parsed.hitRecordLimit || parsed.droppedPartialTrailingRecord;
  const rowTruncated = parsedRows > rows.length;
  const truncated = streamTruncated || rowTruncated;

  const reasons: string[] = [];
  if (readResult.readTruncated) {
    reasons.push(
      `檔案大小 ${formatSizeLabel(readResult.fileSize)}，已達 ${formatSizeLabel(MAX_CSV_STREAM_BYTES)} 串流讀取上限（僅解析前段完整紀錄）`
    );
  } else if (parsed.hitRecordLimit) {
    reasons.push(`已達單次解析上限（${MAX_CSV_PARSED_RECORDS} 筆紀錄）`);
  }
  if (rowTruncated) {
    reasons.push(`表格僅顯示 ${rows.length}／${parsedRows} 筆已解析紀錄`);
  }

  return {
    headers,
    rows,
    totalRows: parsedRows,
    parsedRows,
    truncated,
    streamTruncated,
    truncationReason: reasons.length > 0 ? reasons.join("；") : undefined,
  };
}

export async function readNotePreview(
  vaultRoot: string,
  inputRelativePath: string,
  highlightQuery?: string
): Promise<NotePreview> {
  const resolved = resolveVaultFile(vaultRoot, inputRelativePath, {
    allowedExtensions: PREVIEWABLE_EXTENSIONS,
  });

  const isCsv = resolved.extension === ".csv";
  const maxStreamBytes = isCsv ? MAX_CSV_STREAM_BYTES : MAX_TEXT_STREAM_BYTES;
  const readResult = await readFileBounded(
    resolved.realPath,
    maxStreamBytes,
    resolved.stat.size
  );
  const decodedText = decodeTextBuffer(readResult.buffer, {
    truncated: readResult.readTruncated,
  });
  const allLines = decodedText.split(/\r?\n/);
  const totalLines = allLines.length;

  let content = decodedText;
  let textTruncated = readResult.readTruncated;
  let shownLines = totalLines;

  if (
    Buffer.byteLength(decodedText, "utf8") > MAX_PREVIEW_TEXT_BYTES ||
    totalLines > MAX_PREVIEW_LINES
  ) {
    const slicedLines = allLines.slice(0, MAX_PREVIEW_LINES);
    let joined = slicedLines.join("\n");
    if (Buffer.byteLength(joined, "utf8") > MAX_PREVIEW_TEXT_BYTES) {
      joined = joined.slice(0, MAX_PREVIEW_TEXT_BYTES);
    }
    content = joined;
    shownLines = content.split("\n").length;
    textTruncated = true;
  }

  const csv = isCsv ? buildCsvPreview(decodedText, readResult, highlightQuery) : undefined;
  const truncated = textTruncated || Boolean(csv?.truncated);

  let truncationReason: string | undefined;
  if (isCsv && csv?.truncationReason) {
    truncationReason = csv.truncationReason;
  } else if (readResult.readTruncated) {
    truncationReason = `檔案大小 ${formatSizeLabel(readResult.fileSize)}，已達 ${formatSizeLabel(maxStreamBytes)} 串流讀取上限，僅顯示前 ${shownLines} 行。`;
  } else if (textTruncated) {
    truncationReason = `純文字預覽僅顯示前 ${shownLines} 行（共 ${totalLines} 行）。`;
  }

  return {
    path: resolved.relativePath,
    name: path.basename(resolved.relativePath),
    sourceType: resolved.sourceType,
    extension: resolved.extension,
    obsidianUrl: buildObsidianUrl(resolved.realPath),
    content,
    truncated,
    truncationReason,
    totalLines,
    shownLines,
    sizeBytes: resolved.stat.size,
    readBytes: readResult.bytesRead,
    modifiedAt: resolved.stat.mtime.toISOString(),
    csv,
  };
}

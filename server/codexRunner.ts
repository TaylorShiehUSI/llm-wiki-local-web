import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { getDataDir, getProjectRoot } from "./config.js";
import type {
  ApiErrorCode,
  CoverageStatus,
  InboxDraft,
  InboxItem,
  InboxProposal,
  ProposalAction,
  QueryResult,
  RawCodexInboxOutput,
  RawCodexQueryOutput,
  SourceType,
  VerifiedQuerySource,
  VerifiedRelatedNote,
} from "./types.js";
import {
  buildObsidianUrl,
  PREVIEWABLE_EXTENSIONS,
  resolveVaultFile,
} from "./wikiFs.js";
import {
  computeProposalDiff,
  createReadOnlyAnalysisSnapshot,
  type ReadOnlyAnalysisSnapshot,
  SnapshotCancelledError,
  SnapshotCleanupError,
  validateWikiWritePath,
  WikiWriteError,
} from "./wikiWrite.js";

const CLEANUP_GRACE_MS = 3_000;

const ROOT_ALLOWED_KEYS = new Set([
  "coverage",
  "coverageSummary",
  "answerMarkdown",
  "sources",
  "suggestedNextStep",
]);

const SOURCE_ALLOWED_KEYS = new Set(["path", "sourceType", "reason", "excerpt"]);
const INBOX_ROOT_ALLOWED_KEYS = new Set(["summary", "relatedNotes", "proposals"]);
const RELATED_NOTE_ALLOWED_KEYS = new Set(["path", "sourceType", "relevance"]);
const PROPOSAL_ALLOWED_KEYS = new Set([
  "action",
  "targetPath",
  "rationale",
  "placementHint",
  "proposedContent",
]);
const VALID_PROPOSAL_ACTIONS: ReadonlySet<ProposalAction> = new Set(["update", "create"]);
const VALID_COVERAGES: ReadonlySet<CoverageStatus> = new Set([
  "wiki_only",
  "raw_only",
  "both",
  "not_found",
]);
const VALID_SOURCE_TYPES: ReadonlySet<SourceType> = new Set(["wiki", "raw", "other"]);

const STOCK_QUESTION_RE = /(\b\d{4,6}\b|個股|股票|股價|行情|選股|財報|營收)/;

export const NOT_FOUND_CANONICAL_MESSAGE = "本次查詢未找到相關的正式筆記或原始資料。";

export class CodexRunnerError extends Error {
  readonly code: ApiErrorCode;
  readonly details?: string;
  constructor(code: ApiErrorCode, message: string, details?: string) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

export interface CodexInvocation {
  command: string;
  prefixArgs: string[];
  display: string;
}

export function resolveCodexInvocation(): CodexInvocation | null {
  if (process.platform === "win32") {
    const appData = process.env.APPDATA ?? "";
    const defaultCodexJs = path.join(
      appData,
      "npm",
      "node_modules",
      "@openai",
      "codex",
      "bin",
      "codex.js"
    );
    if (appData && fs.existsSync(defaultCodexJs)) {
      return {
        command: process.execPath,
        prefixArgs: [defaultCodexJs],
        display: defaultCodexJs,
      };
    }

    const pathDirs = (process.env.PATH ?? "").split(";").filter(Boolean);
    for (const dir of pathDirs) {
      const candidateJs = path.join(dir, "node_modules", "@openai", "codex", "bin", "codex.js");
      if (fs.existsSync(candidateJs)) {
        return {
          command: process.execPath,
          prefixArgs: [candidateJs],
          display: candidateJs,
        };
      }
      const candidateExe = path.join(dir, "codex.exe");
      if (fs.existsSync(candidateExe)) {
        return {
          command: candidateExe,
          prefixArgs: [],
          display: candidateExe,
        };
      }
    }
    return null;
  }

  const pathDirs = (process.env.PATH ?? "").split(":").filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = path.join(dir, "codex");
    if (fs.existsSync(candidate)) {
      return { command: candidate, prefixArgs: [], display: candidate };
    }
  }
  return null;
}

function destroyChildStreams(child: ChildProcess): void {
  try {
    child.stdin?.destroy();
  } catch {
    // ignore
  }
  try {
    child.stdout?.destroy();
  } catch {
    // ignore
  }
  try {
    child.stderr?.destroy();
  } catch {
    // ignore
  }
}

export interface ProcessTreeCleanupResult {
  ok: boolean;
  timedOut: boolean;
  exitCode: number | null;
  message?: string;
}

export type TerminateProcessTreeFn = (
  child: ChildProcess,
  graceMs?: number
) => Promise<ProcessTreeCleanupResult>;

export function terminateChildProcess(
  child: ChildProcess,
  graceMs = CLEANUP_GRACE_MS
): Promise<ProcessTreeCleanupResult> {
  return new Promise((resolve) => {
    let done = false;
    let killerProc: ChildProcess | null = null;
    const finish = (result: ProcessTreeCleanupResult) => {
      if (done) return;
      done = true;
      clearTimeout(hardTimer);
      destroyChildStreams(child);
      resolve(result);
    };

    const pid = child.pid;
    const hardTimer = setTimeout(() => {
      try {
        killerProc?.kill("SIGKILL");
      } catch {
        // ignore
      }
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      finish({
        ok: false,
        timedOut: true,
        exitCode: null,
        message: `終止行程樹逾時（超過 ${graceMs} ms），無法確認 PID ${pid ?? "未知"} 及其所有後代行程均已結束。`,
      });
    }, graceMs);

    if (!pid) {
      finish({
        ok: false,
        timedOut: false,
        exitCode: null,
        message: "無法取得子行程 PID，無法確認行程樹是否已終止。",
      });
      return;
    }

    if (process.platform === "win32") {
      try {
        let killOut = "";
        let killErr = "";
        killerProc = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
        killerProc.stdout?.on("data", (chunk: Buffer) => {
          if (killOut.length < 4_000) killOut += chunk.toString("utf8");
        });
        killerProc.stderr?.on("data", (chunk: Buffer) => {
          if (killErr.length < 4_000) killErr += chunk.toString("utf8");
        });
        killerProc.on("error", (err) => {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          finish({
            ok: false,
            timedOut: false,
            exitCode: null,
            message: `無法執行 taskkill 終止行程樹（PID ${pid}）：${err.message}`,
          });
        });
        killerProc.on("close", (code) => {
          if (code === 0) {
            try {
              if (child.exitCode === null && !child.killed) {
                child.kill("SIGKILL");
              }
            } catch {
              // ignore
            }
            finish({ ok: true, timedOut: false, exitCode: 0 });
            return;
          }
          try {
            if (child.exitCode === null && !child.killed) {
              child.kill("SIGKILL");
            }
          } catch {
            // ignore
          }
          const detail = [killErr.trim(), killOut.trim()].filter(Boolean).join(" ").slice(0, 300);
          finish({
            ok: false,
            timedOut: false,
            exitCode: code,
            message: `taskkill 終止行程樹回傳非零結束碼（${code ?? "未知"}），無法確認 PID ${pid} 之所有後代行程已結束${detail ? `：${detail}` : "。"}`,
          });
        });
      } catch (err) {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        finish({
          ok: false,
          timedOut: false,
          exitCode: null,
          message: `啟動 taskkill 失敗（PID ${pid}）：${err instanceof Error ? err.message : String(err)}`,
        });
      }
      return;
    }

    try {
      process.kill(pid, "SIGKILL");
      finish({ ok: true, timedOut: false, exitCode: 0 });
    } catch (err) {
      const code = err && typeof err === "object" ? (err as NodeJS.ErrnoException).code : undefined;
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      if (code === "ESRCH") {
        finish({ ok: true, timedOut: false, exitCode: 0 });
      } else {
        finish({
          ok: false,
          timedOut: false,
          exitCode: null,
          message: `無法終止子行程（PID ${pid}）：${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
  });
}

function waitForChildCloseBounded(
  isClosed: () => boolean,
  subscribeClose: (cb: () => void) => () => void,
  waitMs = 500
): Promise<void> {
  if (isClosed()) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      unsub();
      resolve();
    };
    const unsub = subscribeClose(finish);
    const timer = setTimeout(finish, waitMs);
  });
}

function runShortCommand(
  inv: CodexInvocation,
  args: string[],
  timeoutMs = 10_000,
  options?: {
    signal?: AbortSignal;
    terminateFn?: TerminateProcessTreeFn;
    cleanupGraceMs?: number;
  }
): Promise<{
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  cancelled: boolean;
  cleanupFailed: boolean;
  cleanupError?: string;
}> {
  const signal = options?.signal;
  const terminateFn = options?.terminateFn ?? terminateChildProcess;
  const cleanupGraceMs = options?.cleanupGraceMs ?? CLEANUP_GRACE_MS;

  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({
        code: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        cancelled: true,
        cleanupFailed: false,
      });
      return;
    }

    let settled = false;
    let stopping = false;
    let childClosed = false;
    let stopPromise: Promise<ProcessTreeCleanupResult> | null = null;
    const closeListeners = new Set<() => void>();
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let cancelled = false;
    let child: ChildProcess;

    const cleanupSignal = () => {
      if (signal) {
        signal.removeEventListener("abort", handleAbort);
      }
    };

    const finish = (code: number | null, cleanup?: ProcessTreeCleanupResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupSignal();
      resolve({
        code,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
        timedOut,
        cancelled,
        cleanupFailed: cleanup ? !cleanup.ok : false,
        cleanupError: cleanup && !cleanup.ok ? cleanup.message : undefined,
      });
    };

    const triggerStop = (reason: "timeout" | "cancel") => {
      if (settled) return;
      if (reason === "cancel") cancelled = true;
      if (reason === "timeout") timedOut = true;
      stopping = true;
      clearTimeout(timer);
      if (!stopPromise) {
        stopPromise = Promise.resolve()
          .then(() => terminateFn(child, cleanupGraceMs))
          .catch((err) => ({
            ok: false,
            timedOut: false,
            exitCode: null,
            message: err instanceof Error ? err.message : String(err),
          }));

        void stopPromise.then(async (cleanupResult) => {
          if (cleanupResult.ok) {
            await waitForChildCloseBounded(
              () => childClosed,
              (cb) => {
                closeListeners.add(cb);
                return () => closeListeners.delete(cb);
              },
              500
            );
          }
          destroyChildStreams(child);
          finish(null, cleanupResult);
        });
      }
    };

    const handleAbort = () => {
      triggerStop("cancel");
    };

    try {
      child = spawn(inv.command, [...inv.prefixArgs, ...args], {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      resolve({
        code: -1,
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
        timedOut: false,
        cancelled: false,
        cleanupFailed: false,
      });
      return;
    }

    if (signal) {
      signal.addEventListener("abort", handleAbort, { once: true });
    }

    const timer = setTimeout(() => {
      triggerStop("timeout");
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < 32_000) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 32_000) stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      stderr += (stderr ? "\n" : "") + err.message;
      if (stopping) return;
      finish(-1);
    });
    child.on("close", (code) => {
      childClosed = true;
      for (const cb of closeListeners) cb();
      if (stopping) return;
      finish(code);
    });
  });
}

export async function checkCodexHealth(options?: {
  signal?: AbortSignal;
  invocationOverride?: CodexInvocation;
  terminateFn?: TerminateProcessTreeFn;
  commandTimeoutMs?: number;
  cleanupGraceMs?: number;
}): Promise<{
  installed: boolean;
  version: string | null;
  loggedIn: boolean;
  statusText: string;
  resolvedCommand: string | null;
  cancelled?: boolean;
  cleanupFailed?: boolean;
  cleanupError?: string;
}> {
  if (options?.signal?.aborted) {
    return {
      installed: false,
      version: null,
      loggedIn: false,
      statusText: "登入預檢已取消。",
      resolvedCommand: null,
      cancelled: true,
    };
  }

  const inv = options?.invocationOverride ?? resolveCodexInvocation();
  if (!inv) {
    return {
      installed: false,
      version: null,
      loggedIn: false,
      statusText: "找不到本機 Codex CLI，請確認已安裝並加入 PATH。",
      resolvedCommand: null,
    };
  }

  const cmdTimeout = options?.commandTimeoutMs ?? 10_000;
  const [verRes, loginRes] = await Promise.all([
    runShortCommand(inv, ["--version"], cmdTimeout, {
      signal: options?.signal,
      terminateFn: options?.terminateFn,
      cleanupGraceMs: options?.cleanupGraceMs,
    }),
    runShortCommand(inv, ["login", "status"], cmdTimeout, {
      signal: options?.signal,
      terminateFn: options?.terminateFn,
      cleanupGraceMs: options?.cleanupGraceMs,
    }),
  ]);

  const cleanupErrors = [verRes.cleanupError, loginRes.cleanupError].filter(Boolean) as string[];
  const cleanupFailed = verRes.cleanupFailed || loginRes.cleanupFailed;
  const cancelled = verRes.cancelled || loginRes.cancelled || Boolean(options?.signal?.aborted);

  if (cleanupFailed) {
    return {
      installed: false,
      version: null,
      loggedIn: false,
      statusText: cleanupErrors.join("；") || "登入預檢行程樹清理未確認完成。",
      resolvedCommand: inv.display,
      cancelled,
      cleanupFailed: true,
      cleanupError: cleanupErrors.join("；") || "登入預檢行程樹清理未確認完成。",
    };
  }

  if (cancelled) {
    return {
      installed: false,
      version: null,
      loggedIn: false,
      statusText: "登入預檢已取消。",
      resolvedCommand: inv.display,
      cancelled: true,
    };
  }

  const version =
    !verRes.timedOut && verRes.code === 0 && verRes.stdout
      ? verRes.stdout.split(/\r?\n/)[0].trim()
      : null;
  const loginOutput = (loginRes.stdout || loginRes.stderr || "").trim();
  const loggedIn =
    !loginRes.timedOut &&
    loginRes.code === 0 &&
    /logged in/i.test(loginOutput) &&
    !/not logged in/i.test(loginOutput);

  return {
    installed: Boolean(version),
    version,
    loggedIn,
    statusText: loggedIn
      ? loginOutput
      : loginRes.timedOut
        ? "檢查 Codex CLI 登入狀態逾時。"
        : loginOutput || "Codex CLI 尚未登入，請先在終端機執行 codex login。",
    resolvedCommand: inv.display,
  };
}

function getQuerySchemaPath(): string {
  return path.join(getProjectRoot(), "server", "schemas", "queryResult.schema.json");
}

function getInboxSchemaPath(): string {
  return path.join(getProjectRoot(), "server", "schemas", "inboxProposal.schema.json");
}

export function getCoverageLabel(coverage: CoverageStatus): string {
  switch (coverage) {
    case "wiki_only":
      return "本次查詢命中正式筆記";
    case "raw_only":
      return "本次查詢僅命中原始資料（未找到個股／主題專文）";
    case "both":
      return "本次查詢同時命中正式筆記與原始資料";
    case "not_found":
      return "本次查詢未找到";
  }
}

function buildVerifiedCoverageSummary(
  coverage: CoverageStatus,
  verifiedSources: VerifiedQuerySource[],
  question: string
): string {
  const wikiCount = verifiedSources.filter((s) => s.sourceType === "wiki").length;
  const rawCount = verifiedSources.filter((s) => s.sourceType === "raw").length;
  const otherCount = verifiedSources.filter((s) => s.sourceType === "other").length;

  switch (coverage) {
    case "not_found":
      return NOT_FOUND_CANONICAL_MESSAGE;
    case "raw_only": {
      const noArticleNote = STOCK_QUESTION_RE.test(question)
        ? "本次查詢未找到個股專文。"
        : "本次查詢未找到正式專文。";
      return `本次查詢僅命中原始資料（已核驗 ${rawCount} 份 raw 來源）；${noArticleNote}`;
    }
    case "wiki_only":
      return otherCount > 0
        ? `本次查詢命中正式筆記（已核驗 ${wikiCount} 份 wiki 來源，另附 ${otherCount} 份參考檔案）。`
        : `本次查詢命中正式筆記（已核驗 ${wikiCount} 份 wiki 來源）。`;
    case "both":
      return `本次查詢同時命中正式筆記（已核驗 ${wikiCount} 份 wiki 來源）與原始資料（已核驗 ${rawCount} 份 raw 來源）。`;
  }
}

export function validateAndNormalizeQueryOutput(
  vaultRoot: string,
  question: string,
  rawJsonText: string,
  elapsedMs: number
): QueryResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJsonText);
  } catch (err) {
    throw new CodexRunnerError(
      "INVALID_OUTPUT",
      "Codex 回傳的結果不是合法的 JSON 格式，請重試。",
      err instanceof Error ? err.message : String(err)
    );
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CodexRunnerError("INVALID_OUTPUT", "Codex 回傳結果格式異常（非物件），請重試。");
  }

  // Enforce additionalProperties: false at root
  const rootRecord = parsed as Record<string, unknown>;
  for (const key of Object.keys(rootRecord)) {
    if (!ROOT_ALLOWED_KEYS.has(key)) {
      throw new CodexRunnerError(
        "INVALID_OUTPUT",
        `Codex 回傳結果包含未定義欄位（${key}），不符合輸出 Schema，請重試。`
      );
    }
  }

  const obj = parsed as Partial<RawCodexQueryOutput>;
  if (
    !obj.coverage ||
    typeof obj.coverage !== "string" ||
    !VALID_COVERAGES.has(obj.coverage) ||
    typeof obj.coverageSummary !== "string" ||
    typeof obj.answerMarkdown !== "string" ||
    typeof obj.suggestedNextStep !== "string" ||
    !Array.isArray(obj.sources)
  ) {
    throw new CodexRunnerError(
      "INVALID_OUTPUT",
      "Codex 回傳結果缺少必要欄位或型別不符 Schema，請重試。"
    );
  }

  const answerMarkdown = obj.answerMarkdown.trim();
  if (!answerMarkdown) {
    throw new CodexRunnerError("INVALID_OUTPUT", "Codex 回傳的回答內容為空，請重試。");
  }

  // Validate every source item strictly against schema AND shared Vault previewable boundary
  const verifiedSources: VerifiedQuerySource[] = [];
  const seenPaths = new Set<string>();
  let droppedSourceCount = 0;

  for (const item of obj.sources) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new CodexRunnerError(
        "INVALID_OUTPUT",
        "Codex 回傳的來源清單項目格式不符 Schema，請重試。"
      );
    }
    const srcRecord = item as Record<string, unknown>;
    for (const key of Object.keys(srcRecord)) {
      if (!SOURCE_ALLOWED_KEYS.has(key)) {
        throw new CodexRunnerError(
          "INVALID_OUTPUT",
          `Codex 回傳的來源項目包含未定義欄位（${key}），請重試。`
        );
      }
    }
    if (
      typeof item.path !== "string" ||
      !item.path.trim() ||
      typeof item.sourceType !== "string" ||
      !VALID_SOURCE_TYPES.has(item.sourceType) ||
      typeof item.reason !== "string" ||
      typeof item.excerpt !== "string"
    ) {
      throw new CodexRunnerError(
        "INVALID_OUTPUT",
        "Codex 回傳的來源項目缺少必要欄位或 sourceType 無效，請重試。"
      );
    }

    try {
      const resolved = resolveVaultFile(vaultRoot, item.path, {
        allowedExtensions: PREVIEWABLE_EXTENSIONS,
      });
      if (seenPaths.has(resolved.relativePath)) continue;
      seenPaths.add(resolved.relativePath);
      verifiedSources.push({
        path: resolved.relativePath,
        sourceType: resolved.sourceType,
        reason: item.reason.trim(),
        excerpt: item.excerpt.trim(),
        obsidianUrl: buildObsidianUrl(resolved.realPath),
      });
    } catch {
      droppedSourceCount++;
    }
  }

  // Consistency validation between claimed coverage, verified sources, and answer text
  let finalAnswerMarkdown = answerMarkdown;

  if (obj.coverage === "not_found") {
    if (obj.sources.length > 0) {
      throw new CodexRunnerError(
        "INVALID_OUTPUT",
        "Codex 標示本次查詢未找到，卻同時回傳了來源清單（結果自相矛盾），已攔截，請重試。"
      );
    }
    // Deterministically replace answer body so contradictory model prose is never shown for not_found
    finalAnswerMarkdown = NOT_FOUND_CANONICAL_MESSAGE;
  } else {
    // Model claimed wiki_only / raw_only / both -> must have verified previewable evidence
    if (verifiedSources.length === 0) {
      throw new CodexRunnerError(
        "INVALID_OUTPUT",
        "Codex 宣稱找到相關資料，但缺乏可於 Vault 驗證且可預覽的來源檔案，已攔截，請重試。"
      );
    }

    const hasWiki = verifiedSources.some((s) => s.sourceType === "wiki");
    const hasRaw = verifiedSources.some((s) => s.sourceType === "raw");

    let actualCoverage: CoverageStatus | null = null;
    if (hasWiki && hasRaw) {
      actualCoverage = "both";
    } else if (hasWiki) {
      actualCoverage = "wiki_only";
    } else if (hasRaw) {
      actualCoverage = "raw_only";
    }

    if (actualCoverage === null || obj.coverage !== actualCoverage) {
      throw new CodexRunnerError(
        "INVALID_OUTPUT",
        `Codex 宣稱的涵蓋狀態（${obj.coverage}）與核驗後的來源分布（${actualCoverage ?? "other_only"}）不一致，已攔截，請重試。`
      );
    }
  }

  const coverageSummary = buildVerifiedCoverageSummary(
    obj.coverage,
    verifiedSources,
    question
  );

  return {
    question,
    coverage: obj.coverage,
    coverageLabel: getCoverageLabel(obj.coverage),
    coverageSummary,
    answerMarkdown: finalAnswerMarkdown,
    sources: verifiedSources,
    droppedSourceCount,
    suggestedNextStep: obj.suggestedNextStep.trim(),
    elapsedMs,
  };
}

function buildQueryPrompt(question: string): string {
  return [
    "你正在以唯讀模式查詢使用者的本機 Obsidian LLM Wiki。",
    "請嚴格遵守以下規則：",
    "1. 絕對不可建立、修改或刪除任何檔案。",
    "2. 請遵循 Vault 根目錄的 AGENTS.md 查詢規範：先檢視 wiki/index.md 與相關 wiki/ 筆記；必要時也檢索 raw/ 內的檔案（包含 CSV 與 Markdown）。",
    "3. 僅根據你實際讀到的檔案作答，不可臆測或編造不存在的檔案路徑或數據。",
    "4. 所有 sources[].path 必須是相對於 Vault 根目錄、真實存在且可純文字預覽的檔案路徑（.md / .csv / .txt / .json / .yaml），統一使用正斜線 `/`（例如 `wiki/concepts/...` 或 `raw/sample-data/...`），禁止輸出絕對路徑。若某檔案（例如 `wiki/index.md`）僅用來確認「沒有該主題」，請勿放入 sources。",
    "5. 請以繁體中文填寫所有文字欄位，嚴格遵守輸出 JSON Schema，不可新增多餘欄位。",
    "6. coverage 必須與 sources 實際目錄完全一致：",
    "   - sources 同時包含 `wiki/` 與 `raw/` 時填 `both`。",
    "   - sources 僅包含 `wiki/` 正式筆記時填 `wiki_only`。",
    "   - sources 僅包含 `raw/` 原始資料且未找到對應正式筆記時填 `raw_only`，並在 coverageSummary 清楚說明「本次查詢僅命中原始資料」（若查詢個股，請明確寫出「本次查詢未找到個股專文」）。",
    "   - 本次檢索在 `wiki/` 與 `raw/` 都沒有找到相關資料時填 `not_found`，sources 必須為空陣列 `[]`，並在 coverageSummary 與 answerMarkdown 開頭明確寫出「本次查詢未找到」。",
    "",
    `使用者問題：${question}`,
  ].join("\n");
}

function isAuthErrorText(text: string): boolean {
  return /(not logged in|please log in|codex login|unauthorized|authentication failed|401\b|missing.*auth|no active session)/i.test(
    text
  );
}

export interface CodexProgressInfo {
  step: string;
  detail: string;
  timestamp: string;
}

export type CodexProgressCallback = (progress: CodexProgressInfo) => void;

export function parseCodexJsonlProgress(line: string): CodexProgressInfo | null {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith("{")) return null;
  let ev: Record<string, unknown>;
  try {
    ev = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }
  const type = typeof ev.type === "string" ? ev.type : "";
  const now = new Date().toISOString();

  if (type === "thread.started") {
    return { step: "started", detail: "已建立 Codex 唯讀工作階段", timestamp: now };
  }
  if (type === "turn.started") {
    return { step: "thinking", detail: "開始讀取 Wiki 索引與相關筆記…", timestamp: now };
  }
  if (type === "item.started" || type === "item.completed") {
    const item = ev.item as Record<string, unknown> | undefined;
    const itemType = typeof item?.type === "string" ? item.type : "";
    if (itemType === "command_execution") {
      const cmdRaw = typeof item?.command === "string" ? item.command.trim() : "";
      const shortCmd = cmdRaw.length > 72 ? `${cmdRaw.slice(0, 72)}…` : cmdRaw;
      return {
        step: type === "item.started" ? "reading" : "read_done",
        detail:
          type === "item.started"
            ? shortCmd
              ? `正在唯讀檢索：${shortCmd}`
              : "正在唯讀檢索 Wiki 檔案…"
            : "完成一輪檔案檢索，持續比對來源…",
        timestamp: now,
      };
    }
    if (itemType === "reasoning") {
      return {
        step: "reasoning",
        detail: "正在整理檢索線索與跨筆記關聯…",
        timestamp: now,
      };
    }
    if (itemType === "agent_message") {
      return {
        step: "drafting",
        detail: "正在產出結構化結果與來源核驗清單…",
        timestamp: now,
      };
    }
  }
  if (type === "turn.completed") {
    return { step: "validating", detail: "Codex 回應完成，後端正在核驗來源與格式…", timestamp: now };
  }
  return null;
}

interface CodexExecOutcome {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  cancelled: boolean;
  cleanupFailed: boolean;
  cleanupError?: string;
  spawnError?: string;
  stdinError?: string;
}

export function runCodexExecProcess(params: {
  inv: CodexInvocation;
  args: string[];
  prompt: string;
  timeoutMs: number;
  signal?: AbortSignal;
  onProgress?: CodexProgressCallback;
  terminateFn?: TerminateProcessTreeFn;
  cleanupGraceMs?: number;
}): Promise<CodexExecOutcome> {
  const {
    inv,
    args,
    prompt,
    timeoutMs,
    signal,
    onProgress,
    terminateFn = terminateChildProcess,
    cleanupGraceMs = CLEANUP_GRACE_MS,
  } = params;

  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({
        code: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        cancelled: true,
        cleanupFailed: false,
      });
      return;
    }

    let settled = false;
    let stopping = false;
    let childClosed = false;
    let stopPromise: Promise<ProcessTreeCleanupResult> | null = null;
    const closeListeners = new Set<() => void>();
    let stdout = "";
    let stderr = "";
    let lineBuffer = "";
    let timedOut = false;
    let cancelled = false;
    let spawnError: string | undefined;
    let stdinError: string | undefined;
    let child: ChildProcess;

    const cleanupSignal = () => {
      if (signal) {
        signal.removeEventListener("abort", handleAbort);
      }
    };

    const finish = (code: number | null, cleanup?: ProcessTreeCleanupResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupSignal();
      resolve({
        code,
        stdout,
        stderr,
        timedOut,
        cancelled,
        cleanupFailed: cleanup ? !cleanup.ok : false,
        cleanupError: cleanup && !cleanup.ok ? cleanup.message : undefined,
        spawnError,
        stdinError,
      });
    };

    const triggerStop = (reason: "timeout" | "cancel") => {
      if (settled) return;
      if (reason === "cancel") cancelled = true;
      if (reason === "timeout") timedOut = true;
      stopping = true;
      clearTimeout(timer);
      if (!stopPromise) {
        stopPromise = Promise.resolve()
          .then(() => terminateFn(child, cleanupGraceMs))
          .catch((err) => ({
            ok: false,
            timedOut: false,
            exitCode: null,
            message: err instanceof Error ? err.message : String(err),
          }));

        void stopPromise.then(async (cleanupResult) => {
          if (cleanupResult.ok) {
            await waitForChildCloseBounded(
              () => childClosed,
              (cb) => {
                closeListeners.add(cb);
                return () => closeListeners.delete(cb);
              },
              500
            );
          }
          destroyChildStreams(child);
          finish(null, cleanupResult);
        });
      }
    };

    const handleAbort = () => {
      triggerStop("cancel");
    };

    try {
      child = spawn(inv.command, args, {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      resolve({
        code: -1,
        stdout: "",
        stderr: "",
        timedOut: false,
        cancelled: false,
        cleanupFailed: false,
        spawnError: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    if (signal) {
      signal.addEventListener("abort", handleAbort, { once: true });
    }

    const timer = setTimeout(() => {
      triggerStop("timeout");
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      if (stdout.length < 64_000) stdout += text;
      if (onProgress) {
        lineBuffer += text;
        let nl = lineBuffer.indexOf("\n");
        while (nl !== -1) {
          const line = lineBuffer.slice(0, nl);
          lineBuffer = lineBuffer.slice(nl + 1);
          const parsed = parseCodexJsonlProgress(line);
          if (parsed) {
            try {
              onProgress(parsed);
            } catch {
              // ignore callback errors
            }
          }
          nl = lineBuffer.indexOf("\n");
        }
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 64_000) stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      spawnError = err.message;
      if (stopping) return;
      finish(-1);
    });

    child.on("close", (code) => {
      childClosed = true;
      for (const cb of closeListeners) cb();
      // NEVER resolve before the shared process-tree cleanup completes
      if (stopping) return;
      finish(code);
    });

    if (child.stdin) {
      child.stdin.on("error", (err: NodeJS.ErrnoException) => {
        stdinError = `${err.code ?? "STDIN_ERROR"}: ${err.message}`;
      });
      try {
        child.stdin.write(prompt, "utf8");
        child.stdin.end();
      } catch (err) {
        stdinError = err instanceof Error ? err.message : String(err);
      }
    }
  });
}

export async function runCodexQuery(
  vaultRoot: string,
  question: string,
  timeoutMs: number,
  options?: {
    signal?: AbortSignal;
    onProgress?: CodexProgressCallback;
    invocationOverride?: CodexInvocation;
    terminateFn?: TerminateProcessTreeFn;
    cleanupGraceMs?: number;
  }
): Promise<QueryResult> {
  const started = Date.now();
  const trimmedQ = question.trim();
  if (!trimmedQ) {
    throw new CodexRunnerError("BAD_REQUEST", "請輸入查詢問題。");
  }

  if (options?.signal?.aborted) {
    throw new CodexRunnerError("CANCELLED", "查詢已取消。");
  }

  options?.onProgress?.({
    step: "preflight",
    detail: "正在確認 Codex CLI 登入狀態…",
    timestamp: new Date().toISOString(),
  });

  const health = await checkCodexHealth({
    signal: options?.signal,
    invocationOverride: options?.invocationOverride,
    terminateFn: options?.terminateFn,
    cleanupGraceMs: options?.cleanupGraceMs,
  });
  if (health.cleanupFailed) {
    throw new CodexRunnerError(
      "CLEANUP_FAILED",
      health.cleanupError ?? "取消查詢時未能確認所有登入預檢子行程皆已結束。"
    );
  }
  if (health.cancelled || options?.signal?.aborted) {
    throw new CodexRunnerError("CANCELLED", "查詢已取消。");
  }
  if (!health.installed || !health.resolvedCommand) {
    throw new CodexRunnerError(
      "CODEX_ERROR",
      "找不到本機 Codex CLI，請確認已安裝且位於 PATH 中。"
    );
  }
  if (!health.loggedIn) {
    throw new CodexRunnerError(
      "NOT_LOGGED_IN",
      "Codex CLI 尚未登入，請先於終端機執行 `codex login` 後再重試。",
      health.statusText
    );
  }

  const inv = options?.invocationOverride ?? resolveCodexInvocation();
  if (!inv) {
    throw new CodexRunnerError("CODEX_ERROR", "無法解析 Codex CLI 執行路徑。");
  }

  const schemaPath = getQuerySchemaPath();
  if (!fs.existsSync(schemaPath)) {
    throw new CodexRunnerError("INTERNAL_ERROR", `找不到查詢 Schema 檔案：${schemaPath}`);
  }

  const runId = crypto.randomBytes(6).toString("hex");
  const outFile = path.join(getDataDir(), `codex-query-${runId}.json`);
  const prompt = buildQueryPrompt(trimmedQ);

  const args = [
    ...inv.prefixArgs,
    "exec",
    "-C",
    vaultRoot,
    "-s",
    "read-only",
    "--skip-git-repo-check",
    "--ephemeral",
    "--color",
    "never",
    ...(options?.onProgress ? ["--json"] : []),
    "--output-schema",
    schemaPath,
    "-o",
    outFile,
    "-",
  ];

  options?.onProgress?.({
    step: "launching",
    detail: "已啟動 Codex CLI（唯讀模式），正在檢索本機 Wiki…",
    timestamp: new Date().toISOString(),
  });

  try {
    const execResult = await runCodexExecProcess({
      inv,
      args,
      prompt,
      timeoutMs,
      signal: options?.signal,
      onProgress: options?.onProgress,
      terminateFn: options?.terminateFn,
      cleanupGraceMs: options?.cleanupGraceMs,
    });

    if (execResult.cleanupFailed) {
      throw new CodexRunnerError(
        "CLEANUP_FAILED",
        execResult.cleanupError ?? "無法確認 Codex 行程樹已完全終止，請檢查本機行程狀態。"
      );
    }

    if (execResult.cancelled || options?.signal?.aborted) {
      throw new CodexRunnerError("CANCELLED", "查詢已取消。");
    }

    if (execResult.timedOut) {
      throw new CodexRunnerError(
        "TIMEOUT",
        `Codex 查詢逾時（超過 ${Math.round(timeoutMs / 1000)} 秒），請縮短問題或重試。`
      );
    }

    if (execResult.spawnError) {
      throw new CodexRunnerError(
        "CODEX_ERROR",
        `無法啟動 Codex CLI：${execResult.spawnError}`
      );
    }

    const combinedLog = [execResult.stderr, execResult.stdout, execResult.stdinError]
      .filter(Boolean)
      .join("\n")
      .trim();

    if (execResult.code !== 0) {
      if (isAuthErrorText(combinedLog)) {
        throw new CodexRunnerError(
          "NOT_LOGGED_IN",
          "Codex CLI 登入狀態失效或未登入，請先執行 `codex login` 後重試。",
          combinedLog.slice(-600)
        );
      }
      throw new CodexRunnerError(
        "CODEX_ERROR",
        `Codex 執行失敗（結束碼 ${execResult.code ?? "未知"}），請重試。`,
        combinedLog.slice(-600)
      );
    }

    if (!fs.existsSync(outFile)) {
      throw new CodexRunnerError(
        "INVALID_OUTPUT",
        "Codex 執行完成但未產生結果檔，請重試。",
        combinedLog.slice(-600)
      );
    }

    const rawOutput = fs.readFileSync(outFile, "utf8").trim();
    if (!rawOutput) {
      throw new CodexRunnerError("INVALID_OUTPUT", "Codex 結果檔為空，請重試。");
    }

    return validateAndNormalizeQueryOutput(vaultRoot, trimmedQ, rawOutput, Date.now() - started);
  } finally {
    try {
      if (fs.existsSync(outFile)) fs.unlinkSync(outFile);
    } catch {
      // Ignore cleanup errors
    }
  }
}

// === Commit 02: Read-Only Inbox Analysis & Snapshot-Bound Proposal Validation ===

export function validateAndBuildInboxDraft(
  vaultRoot: string,
  snapshot: ReadOnlyAnalysisSnapshot,
  rawJsonText: string,
  elapsedMs: number,
  extraInstruction?: string
): InboxDraft {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJsonText);
  } catch (err) {
    throw new CodexRunnerError(
      "INVALID_OUTPUT",
      "Codex 回傳的 Inbox 提案不是合法 JSON，請重試。",
      err instanceof Error ? err.message : String(err)
    );
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CodexRunnerError("INVALID_OUTPUT", "Codex 回傳的 Inbox 提案格式異常（非物件）。");
  }

  const rootRecord = parsed as Record<string, unknown>;
  for (const key of Object.keys(rootRecord)) {
    if (!INBOX_ROOT_ALLOWED_KEYS.has(key)) {
      throw new CodexRunnerError(
        "INVALID_OUTPUT",
        `Inbox 提案包含未定義欄位（${key}），不符合輸出 Schema，請重試。`
      );
    }
  }

  const obj = parsed as Partial<RawCodexInboxOutput>;
  if (
    typeof obj.summary !== "string" ||
    !obj.summary.trim() ||
    !Array.isArray(obj.relatedNotes) ||
    !Array.isArray(obj.proposals)
  ) {
    throw new CodexRunnerError(
      "INVALID_OUTPUT",
      "Inbox 提案缺少必要欄位或型別不符 Schema，請重試。"
    );
  }

  if (obj.proposals.length === 0) {
    throw new CodexRunnerError(
      "INVALID_OUTPUT",
      "Codex 未產生任何具體檔案提案，請補充說明後重試。"
    );
  }

  const verifiedRelated: VerifiedRelatedNote[] = [];
  const seenRelated = new Set<string>();
  for (const item of obj.relatedNotes) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new CodexRunnerError("INVALID_OUTPUT", "relatedNotes 項目格式不符 Schema。");
    }
    for (const key of Object.keys(item as Record<string, unknown>)) {
      if (!RELATED_NOTE_ALLOWED_KEYS.has(key)) {
        throw new CodexRunnerError(
          "INVALID_OUTPUT",
          `relatedNotes 包含未定義欄位（${key}）。`
        );
      }
    }
    if (
      typeof item.path !== "string" ||
      !item.path.trim() ||
      typeof item.sourceType !== "string" ||
      !VALID_SOURCE_TYPES.has(item.sourceType) ||
      typeof item.relevance !== "string"
    ) {
      throw new CodexRunnerError("INVALID_OUTPUT", "relatedNotes 項目欄位無效。");
    }

    try {
      const resolved = resolveVaultFile(vaultRoot, item.path, {
        allowedExtensions: PREVIEWABLE_EXTENSIONS,
      });
      const key =
        process.platform === "win32"
          ? resolved.relativePath.toLowerCase()
          : resolved.relativePath;
      if (seenRelated.has(key)) continue;
      seenRelated.add(key);
      verifiedRelated.push({
        path: resolved.relativePath,
        sourceType: resolved.sourceType,
        relevance: item.relevance.trim(),
        obsidianUrl: buildObsidianUrl(resolved.realPath),
      });
    } catch {
      // Safely drop hallucinated or non-previewable related note paths
    }
  }

  const proposals: InboxProposal[] = [];
  const seenTargets = new Set<string>();

  for (let i = 0; i < obj.proposals.length; i++) {
    const rawProp = obj.proposals[i];
    if (!rawProp || typeof rawProp !== "object" || Array.isArray(rawProp)) {
      throw new CodexRunnerError("INVALID_OUTPUT", "proposals 項目格式不符 Schema。");
    }
    for (const key of Object.keys(rawProp as Record<string, unknown>)) {
      if (!PROPOSAL_ALLOWED_KEYS.has(key)) {
        throw new CodexRunnerError(
          "INVALID_OUTPUT",
          `proposals 項目包含未定義欄位（${key}）。`
        );
      }
    }
    if (
      typeof rawProp.action !== "string" ||
      !VALID_PROPOSAL_ACTIONS.has(rawProp.action) ||
      typeof rawProp.targetPath !== "string" ||
      !rawProp.targetPath.trim() ||
      typeof rawProp.rationale !== "string" ||
      typeof rawProp.placementHint !== "string" ||
      typeof rawProp.proposedContent !== "string" ||
      !rawProp.proposedContent.trim()
    ) {
      throw new CodexRunnerError("INVALID_OUTPUT", "proposals 項目缺少必要欄位或內容為空。");
    }

    // Strictly validate write path boundary (wiki/**/*.md only)
    let canonicalTargetPath: string;
    try {
      const checked = validateWikiWritePath(vaultRoot, rawProp.targetPath);
      canonicalTargetPath = checked.canonicalRelativePath;
    } catch (err) {
      const msg =
        err instanceof WikiWriteError
          ? err.message
          : `不合法的寫入目標路徑：${rawProp.targetPath}`;
      throw new CodexRunnerError("INVALID_OUTPUT", `Codex 提出了不允許寫入的路徑：${msg}`);
    }

    const dedupeKey =
      process.platform === "win32"
        ? canonicalTargetPath.toLowerCase()
        : canonicalTargetPath;
    if (seenTargets.has(dedupeKey)) {
      throw new CodexRunnerError(
        "INVALID_OUTPUT",
        `Codex 對同一目標檔案產生重複提案（${canonicalTargetPath}），請重試。`
      );
    }
    seenTargets.add(dedupeKey);

    // Bind baseSha256 & baseContent strictly to the FROZEN SNAPSHOT that Codex actually read
    const snapEntry = snapshot.findFile(canonicalTargetPath);
    let baseSha256: string | null = null;
    let baseContent = "";
    let eol: "\r\n" | "\n" = "\n";
    let hadBom = false;

    if (rawProp.action === "update") {
      if (!snapEntry) {
        throw new CodexRunnerError(
          "INVALID_OUTPUT",
          `Codex 提議修改不存在於分析快照的檔案（${canonicalTargetPath}），已攔截，請重試。`
        );
      }
      baseSha256 = snapEntry.sha256;
      baseContent = snapEntry.content;
      eol = snapEntry.eol;
      hadBom = snapEntry.hadBom;
    } else {
      if (snapEntry) {
        throw new CodexRunnerError(
          "INVALID_OUTPUT",
          `Codex 提議新增（create）已存在於分析快照的檔案（${canonicalTargetPath}），請重試。`
        );
      }
    }

    const proposedContent = rawProp.proposedContent.replace(/\r\n/g, "\n");
    const diff = computeProposalDiff(canonicalTargetPath, baseContent, proposedContent);

    proposals.push({
      id: `prop_${i + 1}_${crypto.randomBytes(3).toString("hex")}`,
      action: rawProp.action,
      targetPath: canonicalTargetPath,
      rationale: rawProp.rationale.trim(),
      placementHint: rawProp.placementHint.trim(),
      baseSha256,
      baseContent,
      eol,
      hadBom,
      proposedContent,
      diff,
    });
  }

  return {
    vaultRoot: snapshot.vaultRealRoot,
    summary: obj.summary.trim(),
    relatedNotes: verifiedRelated,
    proposals,
    analyzedAt: new Date().toISOString(),
    elapsedMs,
    ...(extraInstruction?.trim() ? { extraInstruction: extraInstruction.trim() } : {}),
  };
}

function buildInboxAnalysisPrompt(item: InboxItem, extraInstruction?: string): string {
  const lines = [
    "你正在以唯讀模式分析使用者的 Inbox 新素材，協助規劃如何整合進本機 Obsidian LLM Wiki。",
    "請嚴格遵守以下規則：",
    "1. 絕對不可修改、建立或刪除任何檔案；你只需要閱讀既有 Wiki 並產出結構化 JSON 提案。",
    "2. 請先閱讀 AGENTS.md、wiki/index.md 以及與素材最相關的 wiki/ 筆記，了解現有的概念分層、連結慣例與命名風格。",
    "3. relatedNotes 必須列出你實際讀過且真實存在的相關筆記路徑（相對路徑，使用 `/`），並說明關聯理由。",
    "4. proposals 中的每個 targetPath 必須嚴格位於 `wiki/` 目錄內且為 `.md` 檔（例如 `wiki/concepts/...md`、`wiki/index.md`），禁止修改 `raw/` 或 `AGENTS.md`。",
    "5. 若 action 為 `update`，targetPath 必須是既有檔案，且 proposedContent 必須完整保留原檔的所有其他章節與內容，只做精準的新增或整合（不可用 `...` 省略原檔段落）。",
    "6. 若 action 為 `create`，targetPath 必須是目前不存在的 `wiki/**/*.md` 路徑；若同時更新 `wiki/index.md` 或 `wiki/log.md`，請一併列為獨立的 proposal 項目。",
    "7. 請全部以繁體中文撰寫，並嚴格遵守輸出 JSON Schema，不可新增多餘欄位。",
    "",
    `【Inbox 標題】${item.title}`,
    item.sourceUrl ? `【來源連結】${item.sourceUrl}` : "",
    "【Inbox 素材內容】",
    item.content,
  ].filter((l) => l !== "");

  if (extraInstruction?.trim()) {
    lines.push("", `【使用者補充指示】${extraInstruction.trim()}`);
  }

  return lines.join("\n");
}

export async function runCodexInboxAnalysis(
  vaultRoot: string,
  item: InboxItem,
  timeoutMs: number,
  options?: {
    extraInstruction?: string;
    signal?: AbortSignal;
    onProgress?: CodexProgressCallback;
    onSnapshotReady?: (snapshot: ReadOnlyAnalysisSnapshot) => void | Promise<void>;
    onSnapshotFileCopied?: (relPath: string, snapshotDir: string) => void | Promise<void>;
    snapshotRmSyncFn?: (targetPath: string, opts: { recursive: boolean; force: boolean }) => void;
    invocationOverride?: CodexInvocation;
    terminateFn?: TerminateProcessTreeFn;
    cleanupGraceMs?: number;
  }
): Promise<InboxDraft> {
  const started = Date.now();
  if (options?.signal?.aborted) {
    throw new CodexRunnerError("CANCELLED", "Inbox 分析已取消。");
  }

  options?.onProgress?.({
    step: "preflight",
    detail: "正在確認 Codex CLI 登入狀態…",
    timestamp: new Date().toISOString(),
  });

  const health = await checkCodexHealth({
    signal: options?.signal,
    invocationOverride: options?.invocationOverride,
    terminateFn: options?.terminateFn,
    cleanupGraceMs: options?.cleanupGraceMs,
  });
  if (health.cleanupFailed) {
    throw new CodexRunnerError(
      "CLEANUP_FAILED",
      health.cleanupError ?? "取消 Inbox 分析時未能確認所有登入預檢子行程皆已結束。"
    );
  }
  if (health.cancelled || options?.signal?.aborted) {
    throw new CodexRunnerError("CANCELLED", "Inbox 分析已取消。");
  }
  if (!health.installed || !health.resolvedCommand) {
    throw new CodexRunnerError(
      "CODEX_ERROR",
      "找不到本機 Codex CLI，請確認已安裝且位於 PATH 中。"
    );
  }
  if (!health.loggedIn) {
    throw new CodexRunnerError(
      "NOT_LOGGED_IN",
      "Codex CLI 尚未登入，請先於終端機執行 `codex login` 後再重試。",
      health.statusText
    );
  }

  const inv = options?.invocationOverride ?? resolveCodexInvocation();
  if (!inv) {
    throw new CodexRunnerError("CODEX_ERROR", "無法解析 Codex CLI 執行路徑。");
  }

  const schemaPath = getInboxSchemaPath();
  if (!fs.existsSync(schemaPath)) {
    throw new CodexRunnerError("INTERNAL_ERROR", `找不到 Inbox Schema 檔案：${schemaPath}`);
  }

  options?.onProgress?.({
    step: "snapshot",
    detail: "正在建立冷凍唯讀 Vault 快照…",
    timestamp: new Date().toISOString(),
  });

  let snapshot: ReadOnlyAnalysisSnapshot;
  try {
    snapshot = await createReadOnlyAnalysisSnapshot(vaultRoot, {
      signal: options?.signal,
      onFileCopied: options?.onSnapshotFileCopied,
      rmSyncFn: options?.snapshotRmSyncFn,
    });
  } catch (err) {
    // Cleanup failure MUST NEVER be reclassified as CANCELLED even when signal is aborted
    if (err instanceof SnapshotCleanupError) {
      throw new CodexRunnerError("CLEANUP_FAILED", err.message, err.details);
    }
    if (err instanceof SnapshotCancelledError || options?.signal?.aborted) {
      throw new CodexRunnerError("CANCELLED", "Inbox 分析已取消（已清理暫存快照）。");
    }
    throw err;
  }

  const runId = crypto.randomBytes(6).toString("hex");
  const outFile = path.join(getDataDir(), `codex-inbox-${runId}.json`);
  const prompt = buildInboxAnalysisPrompt(item, options?.extraInstruction);

  const args = [
    ...inv.prefixArgs,
    "exec",
    "-C",
    snapshot.snapshotDir,
    "-s",
    "read-only",
    "--skip-git-repo-check",
    "--ephemeral",
    "--color",
    "never",
    ...(options?.onProgress ? ["--json"] : []),
    "--output-schema",
    schemaPath,
    "-o",
    outFile,
    "-",
  ];

  let primaryError: unknown = null;
  let builtDraft: InboxDraft | null = null;

  try {
    if (options?.signal?.aborted) {
      throw new CodexRunnerError("CANCELLED", "Inbox 分析已取消。");
    }

    if (options?.onSnapshotReady) {
      await options.onSnapshotReady(snapshot);
    }

    if (options?.signal?.aborted) {
      throw new CodexRunnerError("CANCELLED", "Inbox 分析已取消。");
    }

    options?.onProgress?.({
      step: "launching",
      detail: "已啟動 Codex CLI（唯讀快照模式），正在比對相關筆記與規劃草稿…",
      timestamp: new Date().toISOString(),
    });

    const execResult = await runCodexExecProcess({
      inv,
      args,
      prompt,
      timeoutMs,
      signal: options?.signal,
      onProgress: options?.onProgress,
      terminateFn: options?.terminateFn,
      cleanupGraceMs: options?.cleanupGraceMs,
    });

    if (execResult.cleanupFailed) {
      throw new CodexRunnerError(
        "CLEANUP_FAILED",
        execResult.cleanupError ?? "無法確認 Codex 分析行程樹已完全終止，請檢查本機行程狀態。"
      );
    }

    if (execResult.cancelled || options?.signal?.aborted) {
      throw new CodexRunnerError("CANCELLED", "Inbox 分析已取消。");
    }

    if (execResult.timedOut) {
      throw new CodexRunnerError(
        "TIMEOUT",
        `Codex Inbox 分析逾時（超過 ${Math.round(timeoutMs / 1000)} 秒），請重試。`
      );
    }

    if (execResult.spawnError) {
      throw new CodexRunnerError(
        "CODEX_ERROR",
        `無法啟動 Codex CLI：${execResult.spawnError}`
      );
    }

    const combinedLog = [execResult.stderr, execResult.stdout, execResult.stdinError]
      .filter(Boolean)
      .join("\n")
      .trim();

    if (execResult.code !== 0) {
      if (isAuthErrorText(combinedLog)) {
        throw new CodexRunnerError(
          "NOT_LOGGED_IN",
          "Codex CLI 登入狀態失效或未登入，請先執行 `codex login` 後重試。",
          combinedLog.slice(-600)
        );
      }
      throw new CodexRunnerError(
        "CODEX_ERROR",
        `Codex 分析失敗（結束碼 ${execResult.code ?? "未知"}），請重試。`,
        combinedLog.slice(-600)
      );
    }

    if (!fs.existsSync(outFile)) {
      throw new CodexRunnerError(
        "INVALID_OUTPUT",
        "Codex 分析完成但未產生提案結果檔，請重試。",
        combinedLog.slice(-600)
      );
    }

    const rawOutput = fs.readFileSync(outFile, "utf8").trim();
    if (!rawOutput) {
      throw new CodexRunnerError("INVALID_OUTPUT", "Codex 提案結果檔為空，請重試。");
    }

    builtDraft = validateAndBuildInboxDraft(
      vaultRoot,
      snapshot,
      rawOutput,
      Date.now() - started,
      options?.extraInstruction
    );
  } catch (err) {
    primaryError = err;
  } finally {
    let snapshotCleanupErr: SnapshotCleanupError | null = null;
    try {
      snapshot.cleanup();
    } catch (cleanupErr) {
      const detail = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
      snapshotCleanupErr =
        cleanupErr instanceof SnapshotCleanupError
          ? cleanupErr
          : new SnapshotCleanupError(
              "post_snapshot",
              snapshot.snapshotDir,
              `無法刪除暫存快照目錄（${snapshot.snapshotDir}）：${detail}`,
              detail
            );
    }
    try {
      if (fs.existsSync(outFile)) fs.unlinkSync(outFile);
    } catch {
      // Best-effort cleanup of temp output file
    }

    if (snapshotCleanupErr) {
      if (primaryError instanceof CodexRunnerError && primaryError.code === "CLEANUP_FAILED") {
        primaryError = new CodexRunnerError(
          "CLEANUP_FAILED",
          `${primaryError.message}；且暫存快照清理失敗：${snapshotCleanupErr.message}`,
          [primaryError.details, snapshotCleanupErr.details].filter(Boolean).join("\n")
        );
      } else if (
        options?.signal?.aborted ||
        (primaryError instanceof CodexRunnerError && primaryError.code === "CANCELLED")
      ) {
        primaryError = new CodexRunnerError(
          "CLEANUP_FAILED",
          `已中止執行，但暫存快照清理失敗（${snapshotCleanupErr.message}）`,
          snapshotCleanupErr.details
        );
      } else if (!primaryError) {
        primaryError = new CodexRunnerError(
          "CLEANUP_FAILED",
          snapshotCleanupErr.message,
          snapshotCleanupErr.details
        );
      }
    }
  }

  if (primaryError) {
    throw primaryError;
  }
  return builtDraft!;
}

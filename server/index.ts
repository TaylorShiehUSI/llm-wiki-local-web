import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { getDataDir, getProjectRoot, loadConfig, saveConfig } from "./config.js";
import {
  checkCodexHealth,
  CodexRunnerError,
  runCodexInboxAnalysis,
  runCodexQuery,
  type CodexProgressCallback,
} from "./codexRunner.js";
import {
  executeAnalyzeInboxFlow,
  executeApplyInboxFlow,
  executeRestoreInboxFlow,
} from "./inboxService.js";
import {
  appendQueryHistory,
  deleteQueryHistoryItem,
  listQueryHistory,
  QueryStoreError,
} from "./queryStore.js";
import { RunManager } from "./runManager.js";
import {
  createInboxItem,
  deleteInboxItem,
  getInboxItem,
  InboxStoreError,
  listInboxItems,
  markInboxSkipped,
  type RenameInboxFileFn,
} from "./store.js";
import type {
  ApiErrorCode,
  HealthStatus,
  InboxDraft,
  InboxItem,
  QueryResult,
} from "./types.js";
import { instantSearch, readNotePreview, VaultPathError } from "./wikiFs.js";
import { WikiWriteError, type WriteFileFn } from "./wikiWrite.js";

const HOST = "127.0.0.1";
const PORT = Number(process.env.PORT) || 4310;

export type RunQueryFn = (
  vaultRoot: string,
  question: string,
  timeoutMs: number,
  options?: { signal?: AbortSignal; onProgress?: CodexProgressCallback }
) => Promise<QueryResult>;

export type RunInboxAnalyzeFn = (
  vaultRoot: string,
  item: InboxItem,
  timeoutMs: number,
  options?: {
    extraInstruction?: string;
    signal?: AbortSignal;
    onProgress?: CodexProgressCallback;
  }
) => Promise<InboxDraft>;

export interface AppRuntimeDeps {
  loadConfigFn?: typeof loadConfig;
  getDataDirFn?: typeof getDataDir;
  applyWriteFileFn?: WriteFileFn;
  restoreWriteFileFn?: WriteFileFn;
  runQueryFn?: RunQueryFn;
  runInboxAnalyzeFn?: RunInboxAnalyzeFn;
  cleanupWatchdogMs?: number;
  cancelRestoreRenameFn?: RenameInboxFileFn;
}

const APP_IDENTITY = "llm-wiki-local-web";
const DEFAULT_CLEANUP_WATCHDOG_MS = 12_000;

const CODEX_STATUS_MAP: Record<ApiErrorCode, number> = {
  BAD_REQUEST: 400,
  CONFIG_ERROR: 400,
  INVALID_PATH: 400,
  NOT_FOUND: 404,
  CONFLICT: 409,
  ALREADY_FINISHED: 409,
  CANCELLED: 499,
  CLEANUP_FAILED: 500,
  NOT_LOGGED_IN: 401,
  TIMEOUT: 504,
  INVALID_OUTPUT: 502,
  CODEX_ERROR: 502,
  WRITE_FAILED: 500,
  STORE_ERROR: 500,
  INTERNAL_ERROR: 500,
};

function sendError(
  res: express.Response,
  status: number,
  code: ApiErrorCode,
  message: string,
  extra?: { details?: string; conflicts?: Array<{ path: string; reason: string }> }
): void {
  res.status(status).json({
    error: {
      code,
      message,
      ...(extra?.details ? { details: extra.details } : {}),
      ...(extra?.conflicts ? { conflicts: extra.conflicts } : {}),
    },
  });
}

function wantsSse(req: express.Request): boolean {
  const accept = req.headers.accept ?? "";
  return accept.includes("text/event-stream") || req.query.stream === "1";
}

function initSseHeaders(res: express.Response): void {
  res.status(200);
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();
}

function writeSseEvent(res: express.Response, eventName: string, data: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  try {
    res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
  } catch {
    // Client socket already closed
  }
}

function inspectVault(vaultPath: string): HealthStatus["vault"] {
  const configured = Boolean(vaultPath);
  if (!configured) {
    return {
      configured: false,
      path: "",
      exists: false,
      hasAgentsMd: false,
      hasWikiDir: false,
      hasRawDir: false,
    };
  }
  const exists = fs.existsSync(vaultPath) && fs.statSync(vaultPath).isDirectory();
  return {
    configured: true,
    path: vaultPath,
    exists,
    hasAgentsMd: exists && fs.existsSync(path.join(vaultPath, "AGENTS.md")),
    hasWikiDir: exists && fs.existsSync(path.join(vaultPath, "wiki")),
    hasRawDir: exists && fs.existsSync(path.join(vaultPath, "raw")),
  };
}

export function createApp(deps?: AppRuntimeDeps): express.Express {
  const resolveConfig = deps?.loadConfigFn ?? loadConfig;
  const resolveDataDir = deps?.getDataDirFn ?? getDataDir;
  const queryRunner = deps?.runQueryFn ?? runCodexQuery;
  const inboxAnalyzeRunner = deps?.runInboxAnalyzeFn ?? runCodexInboxAnalysis;
  const cleanupWatchdogMs = deps?.cleanupWatchdogMs ?? DEFAULT_CLEANUP_WATCHDOG_MS;

  const activeAnalyzeIds = new Set<string>();
  const runManager = new RunManager();

  const app = express();
  app.use(express.json({ limit: "4mb" }));

  // Explicit service identity endpoint for launcher re-entry & port ownership checks
  app.get("/api/meta", (_req, res) => {
    res.setHeader("X-LLM-Wiki-App", APP_IDENTITY);
    let canonicalProjectRoot = getProjectRoot();
    try {
      canonicalProjectRoot = fs.realpathSync(canonicalProjectRoot);
    } catch {
      // fall back to resolved path
    }
    res.json({
      app: APP_IDENTITY,
      pid: process.pid,
      projectRoot: canonicalProjectRoot,
    });
  });

  // === Commit 01: Health, Config, Instant Search, Preview & Read-Only Q&A ===

  app.get("/api/health", async (_req, res) => {
    res.setHeader("X-LLM-Wiki-App", APP_IDENTITY);
    try {
      const config = resolveConfig();
      const vault = inspectVault(config.vaultPath);
      const codex = await checkCodexHealth();
      const status: HealthStatus = {
        ok: vault.exists && codex.installed && codex.loggedIn,
        vault,
        codex,
      };
      res.json(status);
    } catch (err) {
      sendError(
        res,
        500,
        "INTERNAL_ERROR",
        err instanceof Error ? err.message : "健康檢查失敗。"
      );
    }
  });

  app.get("/api/config", (_req, res) => {
    res.setHeader("X-LLM-Wiki-App", APP_IDENTITY);
    res.json(resolveConfig());
  });

  app.put("/api/config", (req, res) => {
    try {
      const { vaultPath, codexTimeoutMs } = req.body ?? {};
      const updated = saveConfig({ vaultPath, codexTimeoutMs });
      res.json(updated);
    } catch (err) {
      sendError(
        res,
        400,
        "CONFIG_ERROR",
        err instanceof Error ? err.message : "設定更新失敗。"
      );
    }
  });

  app.get("/api/search/instant", async (req, res) => {
    const config = resolveConfig();
    if (!config.vaultPath || !fs.existsSync(config.vaultPath)) {
      sendError(res, 400, "CONFIG_ERROR", "請先設定有效的 Obsidian Vault 路徑。");
      return;
    }

    const q = typeof req.query.q === "string" ? req.query.q : "";
    const limitRaw = Number(req.query.limit);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 && limitRaw <= 200 ? limitRaw : 60;

    try {
      const data = await instantSearch(config.vaultPath, q, limit);
      res.json(data);
    } catch (err) {
      sendError(
        res,
        500,
        "INTERNAL_ERROR",
        err instanceof Error ? err.message : "關鍵字檢索發生錯誤。"
      );
    }
  });

  app.get("/api/note", async (req, res) => {
    const config = resolveConfig();
    if (!config.vaultPath || !fs.existsSync(config.vaultPath)) {
      sendError(res, 400, "CONFIG_ERROR", "請先設定有效的 Obsidian Vault 路徑。");
      return;
    }

    const relPath = typeof req.query.path === "string" ? req.query.path : "";
    const highlight = typeof req.query.q === "string" ? req.query.q : undefined;

    try {
      const preview = await readNotePreview(config.vaultPath, relPath, highlight);
      res.json(preview);
    } catch (err) {
      if (err instanceof VaultPathError) {
        const httpStatus = err.code === "NOT_FOUND" ? 404 : 400;
        sendError(res, httpStatus, err.code, err.message);
        return;
      }
      sendError(
        res,
        500,
        "INTERNAL_ERROR",
        err instanceof Error ? err.message : "讀取原文失敗。"
      );
    }
  });

  // === Commit 01 + Commit 03: Read-Only Q&A (JSON or SSE with Progress, Cancel & History) ===

  app.post("/api/query", async (req, res) => {
    const config = resolveConfig();
    if (!config.vaultPath || !fs.existsSync(config.vaultPath)) {
      sendError(res, 400, "CONFIG_ERROR", "請先設定有效的 Obsidian Vault 路徑。");
      return;
    }

    const question = typeof req.body?.question === "string" ? req.body.question.trim() : "";
    if (!question) {
      sendError(res, 400, "BAD_REQUEST", "請輸入查詢問題。");
      return;
    }

    const reqTimeout = Number(req.body?.timeoutMs);
    const timeoutMs =
      Number.isFinite(reqTimeout) && reqTimeout >= 1_000 && reqTimeout <= 600_000
        ? reqTimeout
        : config.codexTimeoutMs;

    const useSse = wantsSse(req);
    const run = runManager.createRun("query");

    // Detect client disconnect (must use res.on('close') with !res.writableEnded for POST in Express 5)
    res.on("close", () => {
      if (!res.writableEnded && !run.isTerminal()) {
        run.tryCommitTerminal("cancelled", "連線已中斷，已自動中止查詢。");
      }
    });

    const persistHistorySafely = (result: QueryResult): QueryResult => {
      let historyWarning: string | undefined;
      try {
        const canonicalVault = fs.realpathSync(config.vaultPath);
        appendQueryHistory(
          { id: run.runId, vaultRoot: canonicalVault, result },
          resolveDataDir()
        );
      } catch (histErr) {
        historyWarning =
          histErr instanceof Error
            ? histErr.message
            : "查詢歷史寫入失敗（原檔已保留）。";
      }
      return {
        ...result,
        runId: run.runId,
        ...(historyWarning ? { historyWarning } : {}),
      };
    };

    if (useSse) {
      initSseHeaders(res);
      writeSseEvent(res, "started", {
        runId: run.runId,
        kind: "query",
        startedAt: new Date().toISOString(),
      });

      let sseTerminalSent = false;
      let cleanupWatchdogTimer: ReturnType<typeof setTimeout> | null = null;

      const clearCleanupWatchdog = () => {
        if (cleanupWatchdogTimer) {
          clearTimeout(cleanupWatchdogTimer);
          cleanupWatchdogTimer = null;
        }
      };

      const emitTerminalOnce = (eventName: "result" | "cancelled" | "error", payload: unknown) => {
        if (sseTerminalSent) return;
        sseTerminalSent = true;
        clearCleanupWatchdog();
        writeSseEvent(res, eventName, payload);
        if (!res.writableEnded) res.end();
      };

      run.onCancel(() => {
        // Never emit "cancelled" early before runner cleanup finishes.
        // Bounded watchdog ONLY reports CLEANUP_FAILED if cleanup hangs past the limit.
        if (!sseTerminalSent && !cleanupWatchdogTimer) {
          cleanupWatchdogTimer = setTimeout(() => {
            emitTerminalOnce("error", {
              runId: run.runId,
              code: "CLEANUP_FAILED",
              message:
                "已送出取消要求，但背景行程清理逾時，無法確認所有子行程皆已終止，請稍候再檢查。",
            });
          }, cleanupWatchdogMs);
          cleanupWatchdogTimer.unref();
        }
      });

      try {
        const result = await queryRunner(config.vaultPath, question, timeoutMs, {
          signal: run.abortController.signal,
          onProgress: (progress) => {
            if (!run.isTerminal()) {
              writeSseEvent(res, "progress", { runId: run.runId, ...progress });
            }
          },
        });

        // Strict single-terminal-state lock BEFORE persisting history or emitting result
        if (!run.tryCommitTerminal("result")) {
          if (run.terminalState === "cancelled") {
            emitTerminalOnce("cancelled", {
              runId: run.runId,
              code: "CANCELLED",
              message: run.cancelReason ?? "查詢已取消。",
            });
          }
          return;
        }

        const finalResult = persistHistorySafely(result);
        emitTerminalOnce("result", finalResult);
      } catch (err) {
        if (err instanceof CodexRunnerError && err.code === "CLEANUP_FAILED") {
          run.tryCommitTerminal("error");
          emitTerminalOnce("error", {
            runId: run.runId,
            code: "CLEANUP_FAILED",
            message: err.message,
            ...(err.details ? { details: err.details } : {}),
          });
          return;
        }

        if (
          run.terminalState === "cancelled" ||
          run.abortController.signal.aborted ||
          (err instanceof CodexRunnerError && err.code === "CANCELLED")
        ) {
          const msg =
            err instanceof CodexRunnerError && err.code === "CANCELLED"
              ? err.message
              : run.cancelReason ?? "查詢已取消。";
          run.tryCommitTerminal("cancelled", msg);
          emitTerminalOnce("cancelled", {
            runId: run.runId,
            code: "CANCELLED",
            message: msg,
          });
          return;
        }

        if (!run.tryCommitTerminal("error")) {
          return;
        }

        if (err instanceof CodexRunnerError) {
          emitTerminalOnce("error", {
            runId: run.runId,
            code: err.code,
            message: err.message,
            ...(err.details ? { details: err.details } : {}),
          });
        } else {
          emitTerminalOnce("error", {
            runId: run.runId,
            code: "INTERNAL_ERROR",
            message: err instanceof Error ? err.message : "AI 查詢失敗。",
          });
        }
      } finally {
        clearCleanupWatchdog();
        runManager.finishRun(run);
      }
      return;
    }

    // Standard JSON mode (Commit 01 backward compatibility)
    try {
      const result = await queryRunner(config.vaultPath, question, timeoutMs, {
        signal: run.abortController.signal,
      });
      if (!run.tryCommitTerminal("result")) {
        if (run.terminalState === "cancelled" && !res.writableEnded) {
          sendError(res, 499, "CANCELLED", run.cancelReason ?? "查詢已取消。");
        }
        return;
      }
      const finalResult = persistHistorySafely(result);
      res.json(finalResult);
    } catch (err) {
      if (err instanceof CodexRunnerError && err.code === "CLEANUP_FAILED") {
        run.tryCommitTerminal("error");
        if (!res.writableEnded) {
          sendError(res, 500, "CLEANUP_FAILED", err.message, { details: err.details });
        }
        return;
      }
      if (
        run.terminalState === "cancelled" ||
        run.abortController.signal.aborted ||
        (err instanceof CodexRunnerError && err.code === "CANCELLED")
      ) {
        const msg =
          err instanceof CodexRunnerError && err.code === "CANCELLED"
            ? err.message
            : run.cancelReason ?? "查詢已取消。";
        run.tryCommitTerminal("cancelled", msg);
        if (!res.writableEnded) {
          sendError(res, 499, "CANCELLED", msg);
        }
        return;
      }
      if (!run.tryCommitTerminal("error")) return;
      if (err instanceof CodexRunnerError) {
        sendError(res, CODEX_STATUS_MAP[err.code] ?? 500, err.code, err.message, {
          details: err.details,
        });
        return;
      }
      sendError(
        res,
        500,
        "INTERNAL_ERROR",
        err instanceof Error ? err.message : "AI 查詢失敗。"
      );
    } finally {
      runManager.finishRun(run);
    }
  });

  // === Commit 03: Run Cancellation & Query History ===

  app.post("/api/runs/:runId/cancel", (req, res) => {
    const runId = req.params.runId;
    const outcome = runManager.cancelRun(runId, "使用者已手動取消執行。");
    if (outcome.status === "cancelled") {
      res.json({ cancelled: true, runId });
      return;
    }
    if (outcome.status === "already_finished") {
      sendError(res, 409, "ALREADY_FINISHED", "該次執行已結束，無法取消。");
      return;
    }
    sendError(res, 404, "NOT_FOUND", `找不到執行中的工作：${runId}`);
  });

  app.get("/api/queries", (_req, res) => {
    try {
      res.json({ items: listQueryHistory(resolveDataDir()) });
    } catch (err) {
      if (err instanceof QueryStoreError) {
        sendError(res, err.status, err.code, err.message, { details: err.details });
        return;
      }
      sendError(
        res,
        500,
        "STORE_ERROR",
        err instanceof Error ? err.message : "無法讀取查詢歷史。"
      );
    }
  });

  app.delete("/api/queries/:id", (req, res) => {
    try {
      const removed = deleteQueryHistoryItem(req.params.id, resolveDataDir());
      if (!removed) {
        sendError(res, 404, "NOT_FOUND", `找不到查詢紀錄：${req.params.id}`);
        return;
      }
      res.json({ deleted: true, id: req.params.id });
    } catch (err) {
      if (err instanceof QueryStoreError) {
        sendError(res, err.status, err.code, err.message, { details: err.details });
        return;
      }
      sendError(
        res,
        500,
        "STORE_ERROR",
        err instanceof Error ? err.message : "刪除查詢紀錄失敗。"
      );
    }
  });

  // === Commit 02 + Commit 03: Inbox Triage, SSE Analysis, Safe Write-Back & Backup Restore ===

  app.get("/api/inbox", (_req, res) => {
    try {
      res.json({ items: listInboxItems(resolveDataDir()) });
    } catch (err) {
      if (err instanceof InboxStoreError) {
        sendError(res, err.status, err.code, err.message, { details: err.details });
        return;
      }
      sendError(
        res,
        500,
        "STORE_ERROR",
        err instanceof Error ? err.message : "無法讀取 Inbox 清單。"
      );
    }
  });

  app.post("/api/inbox", (req, res) => {
    try {
      const title = typeof req.body?.title === "string" ? req.body.title : "";
      const content = typeof req.body?.content === "string" ? req.body.content : "";
      const sourceUrl = typeof req.body?.sourceUrl === "string" ? req.body.sourceUrl : "";
      const item = createInboxItem({ title, content, sourceUrl }, resolveDataDir());
      res.status(201).json(item);
    } catch (err) {
      if (err instanceof InboxStoreError) {
        sendError(res, err.status, err.code, err.message, { details: err.details });
        return;
      }
      sendError(
        res,
        400,
        "BAD_REQUEST",
        err instanceof Error ? err.message : "建立 Inbox 素材失敗。"
      );
    }
  });

  app.delete("/api/inbox/:id", (req, res) => {
    const id = req.params.id;
    if (activeAnalyzeIds.has(id)) {
      sendError(res, 409, "CONFLICT", "此項目正在分析中，請稍候再刪除。");
      return;
    }
    try {
      const removed = deleteInboxItem(id, resolveDataDir());
      if (!removed) {
        sendError(res, 404, "NOT_FOUND", `找不到 Inbox 項目：${id}`);
        return;
      }
      res.json({ deleted: true, id });
    } catch (err) {
      if (err instanceof InboxStoreError) {
        sendError(res, err.status, err.code, err.message, { details: err.details });
        return;
      }
      sendError(
        res,
        500,
        "STORE_ERROR",
        err instanceof Error ? err.message : "刪除 Inbox 項目失敗。"
      );
    }
  });

  app.post("/api/inbox/:id/analyze", async (req, res) => {
    const config = resolveConfig();
    if (!config.vaultPath || !fs.existsSync(config.vaultPath)) {
      sendError(res, 400, "CONFIG_ERROR", "請先設定有效的 Obsidian Vault 路徑。");
      return;
    }

    const id = req.params.id;
    const extraInstruction =
      typeof req.body?.extraInstruction === "string" ? req.body.extraInstruction : undefined;
    const reqTimeout = Number(req.body?.timeoutMs);
    const timeoutMs =
      Number.isFinite(reqTimeout) && reqTimeout >= 1_000 && reqTimeout <= 600_000
        ? reqTimeout
        : config.codexTimeoutMs;

    const useSse = wantsSse(req);

    // Pre-check item existence & active lock BEFORE opening SSE stream so errors return proper 404/409/500 JSON
    if (useSse) {
      try {
        const existing = getInboxItem(id, resolveDataDir());
        if (!existing) {
          sendError(res, 404, "NOT_FOUND", `找不到 Inbox 項目：${id}`);
          return;
        }
        if (activeAnalyzeIds.has(id)) {
          sendError(res, 409, "CONFLICT", "此項目正在分析中，請勿重複送出。");
          return;
        }
      } catch (err) {
        if (err instanceof InboxStoreError) {
          sendError(res, err.status, err.code, err.message, { details: err.details });
          return;
        }
        sendError(
          res,
          500,
          "STORE_ERROR",
          err instanceof Error ? err.message : "無法讀取 Inbox 項目。"
        );
        return;
      }
    }

    const run = runManager.createRun("inbox_analyze");

    res.on("close", () => {
      if (!res.writableEnded && !run.isTerminal()) {
        run.tryCommitTerminal("cancelled", "連線已中斷，已自動中止分析。");
      }
    });

    if (useSse) {
      initSseHeaders(res);
      writeSseEvent(res, "started", {
        runId: run.runId,
        kind: "inbox_analyze",
        inboxId: id,
        startedAt: new Date().toISOString(),
      });

      let sseTerminalSent = false;
      let cleanupWatchdogTimer: ReturnType<typeof setTimeout> | null = null;

      const clearCleanupWatchdog = () => {
        if (cleanupWatchdogTimer) {
          clearTimeout(cleanupWatchdogTimer);
          cleanupWatchdogTimer = null;
        }
      };

      const emitTerminalOnce = (eventName: "result" | "cancelled" | "error", payload: unknown) => {
        if (sseTerminalSent) return;
        sseTerminalSent = true;
        clearCleanupWatchdog();
        writeSseEvent(res, eventName, payload);
        if (!res.writableEnded) res.end();
      };

      run.onCancel(() => {
        // Never emit "cancelled" early before runner, snapshot & Inbox lock cleanup finishes.
        if (!sseTerminalSent && !cleanupWatchdogTimer) {
          cleanupWatchdogTimer = setTimeout(() => {
            emitTerminalOnce("error", {
              runId: run.runId,
              code: "CLEANUP_FAILED",
              message:
                "已送出取消要求，但 Inbox 分析清理逾時，無法確認所有子行程與分析鎖定皆已完成釋放。",
            });
          }, cleanupWatchdogMs);
          cleanupWatchdogTimer.unref();
        }
      });

      try {
        const updated = await executeAnalyzeInboxFlow({
          activeAnalyzeIds,
          vaultRoot: config.vaultPath,
          dataDir: resolveDataDir(),
          id,
          timeoutMs,
          extraInstruction,
          signal: run.abortController.signal,
          onProgress: (progress) => {
            if (!run.isTerminal()) {
              writeSseEvent(res, "progress", { runId: run.runId, ...progress });
            }
          },
          runAnalyzeFn: inboxAnalyzeRunner,
          cancelRestoreRenameFn: deps?.cancelRestoreRenameFn,
        });

        if (!run.tryCommitTerminal("result")) {
          if (run.terminalState === "cancelled") {
            emitTerminalOnce("cancelled", {
              runId: run.runId,
              code: "CANCELLED",
              message: run.cancelReason ?? "Inbox 分析已取消。",
            });
          }
          return;
        }
        emitTerminalOnce("result", updated);
      } catch (err) {
        if (err instanceof CodexRunnerError && err.code === "CLEANUP_FAILED") {
          run.tryCommitTerminal("error");
          emitTerminalOnce("error", {
            runId: run.runId,
            code: "CLEANUP_FAILED",
            message: err.message,
            ...(err.details ? { details: err.details } : {}),
          });
          return;
        }

        if (
          run.terminalState === "cancelled" ||
          run.abortController.signal.aborted ||
          (err instanceof CodexRunnerError && err.code === "CANCELLED")
        ) {
          const msg =
            err instanceof CodexRunnerError && err.code === "CANCELLED"
              ? err.message
              : run.cancelReason ?? "Inbox 分析已取消。";
          run.tryCommitTerminal("cancelled", msg);
          emitTerminalOnce("cancelled", {
            runId: run.runId,
            code: "CANCELLED",
            message: msg,
          });
          return;
        }

        if (!run.tryCommitTerminal("error")) return;

        if (err instanceof CodexRunnerError) {
          emitTerminalOnce("error", {
            runId: run.runId,
            code: err.code,
            message: err.message,
            ...(err.details ? { details: err.details } : {}),
          });
        } else if (err instanceof WikiWriteError || err instanceof InboxStoreError) {
          emitTerminalOnce("error", {
            runId: run.runId,
            code: err.code,
            message: err.message,
            ...(err.details ? { details: err.details } : {}),
          });
        } else {
          emitTerminalOnce("error", {
            runId: run.runId,
            code: "INTERNAL_ERROR",
            message: err instanceof Error ? err.message : "Inbox 分析失敗。",
          });
        }
      } finally {
        clearCleanupWatchdog();
        runManager.finishRun(run);
      }
      return;
    }

    // Standard JSON mode
    try {
      const updated = await executeAnalyzeInboxFlow({
        activeAnalyzeIds,
        vaultRoot: config.vaultPath,
        dataDir: resolveDataDir(),
        id,
        timeoutMs,
        extraInstruction,
        signal: run.abortController.signal,
        runAnalyzeFn: inboxAnalyzeRunner,
        cancelRestoreRenameFn: deps?.cancelRestoreRenameFn,
      });
      if (!run.tryCommitTerminal("result")) {
        if (run.terminalState === "cancelled" && !res.writableEnded) {
          sendError(res, 499, "CANCELLED", run.cancelReason ?? "Inbox 分析已取消。");
        }
        return;
      }
      res.json(updated);
    } catch (err) {
      if (err instanceof CodexRunnerError && err.code === "CLEANUP_FAILED") {
        run.tryCommitTerminal("error");
        if (!res.writableEnded) {
          sendError(res, 500, "CLEANUP_FAILED", err.message, { details: err.details });
        }
        return;
      }
      if (
        run.terminalState === "cancelled" ||
        run.abortController.signal.aborted ||
        (err instanceof CodexRunnerError && err.code === "CANCELLED")
      ) {
        const msg =
          err instanceof CodexRunnerError && err.code === "CANCELLED"
            ? err.message
            : run.cancelReason ?? "Inbox 分析已取消。";
        run.tryCommitTerminal("cancelled", msg);
        if (!res.writableEnded) {
          sendError(res, 499, "CANCELLED", msg);
        }
        return;
      }
      if (!run.tryCommitTerminal("error")) return;
      if (err instanceof CodexRunnerError) {
        sendError(res, CODEX_STATUS_MAP[err.code] ?? 500, err.code, err.message, {
          details: err.details,
        });
        return;
      }
      if (err instanceof WikiWriteError) {
        sendError(res, err.status, err.code, err.message, {
          details: err.details,
          conflicts: err.conflicts,
        });
        return;
      }
      if (err instanceof InboxStoreError) {
        sendError(res, err.status, err.code, err.message, { details: err.details });
        return;
      }
      sendError(
        res,
        500,
        "INTERNAL_ERROR",
        err instanceof Error ? err.message : "Inbox 分析失敗。"
      );
    } finally {
      runManager.finishRun(run);
    }
  });

  app.post("/api/inbox/:id/apply", (req, res) => {
    const config = resolveConfig();
    if (!config.vaultPath || !fs.existsSync(config.vaultPath)) {
      sendError(res, 400, "CONFIG_ERROR", "請先設定有效的 Obsidian Vault 路徑。");
      return;
    }

    const id = req.params.id;
    const selectedProposalIds = Array.isArray(req.body?.selectedProposalIds)
      ? req.body.selectedProposalIds.filter((v: unknown): v is string => typeof v === "string")
      : [];
    const editedContents =
      req.body?.editedContents && typeof req.body.editedContents === "object"
        ? (req.body.editedContents as Record<string, string>)
        : {};

    try {
      const result = executeApplyInboxFlow({
        activeAnalyzeIds,
        vaultRoot: config.vaultPath,
        dataDir: resolveDataDir(),
        id,
        selectedProposalIds,
        editedContents,
        writeFileFn: deps?.applyWriteFileFn,
      });
      res.json(result);
    } catch (err) {
      if (err instanceof WikiWriteError) {
        sendError(res, err.status, err.code, err.message, {
          details: err.details,
          conflicts: err.conflicts,
        });
        return;
      }
      if (err instanceof InboxStoreError) {
        sendError(res, err.status, err.code, err.message, { details: err.details });
        return;
      }
      sendError(
        res,
        500,
        "WRITE_FAILED",
        err instanceof Error ? err.message : "寫回 Wiki 失敗。"
      );
    }
  });

  app.post("/api/inbox/:id/skip", (req, res) => {
    const id = req.params.id;
    if (activeAnalyzeIds.has(id)) {
      sendError(res, 409, "CONFLICT", "此項目正在分析中，請稍候。");
      return;
    }
    try {
      const updated = markInboxSkipped(id, resolveDataDir());
      if (!updated) {
        sendError(res, 404, "NOT_FOUND", `找不到 Inbox 項目：${id}`);
        return;
      }
      res.json(updated);
    } catch (err) {
      if (err instanceof InboxStoreError) {
        sendError(res, err.status, err.code, err.message, { details: err.details });
        return;
      }
      sendError(
        res,
        500,
        "STORE_ERROR",
        err instanceof Error ? err.message : "更新 Inbox 狀態失敗。"
      );
    }
  });

  app.post("/api/backups/:backupId/restore", (req, res) => {
    const config = resolveConfig();
    if (!config.vaultPath || !fs.existsSync(config.vaultPath)) {
      sendError(res, 400, "CONFIG_ERROR", "請先設定有效的 Obsidian Vault 路徑。");
      return;
    }

    const backupId = req.params.backupId;
    try {
      const result = executeRestoreInboxFlow({
        activeAnalyzeIds,
        vaultRoot: config.vaultPath,
        dataDir: resolveDataDir(),
        backupId,
        writeFileFn: deps?.restoreWriteFileFn,
      });
      res.json(result);
    } catch (err) {
      if (err instanceof WikiWriteError) {
        sendError(res, err.status, err.code, err.message, {
          details: err.details,
          conflicts: err.conflicts,
        });
        return;
      }
      if (err instanceof InboxStoreError) {
        sendError(res, err.status, err.code, err.message, { details: err.details });
        return;
      }
      sendError(
        res,
        500,
        "INTERNAL_ERROR",
        err instanceof Error ? err.message : "備份還原失敗。"
      );
    }
  });

  // Serve production frontend if built
  const webDist = path.join(getProjectRoot(), "web", "dist");
  if (fs.existsSync(webDist)) {
    app.use(express.static(webDist));
    app.get("/{*splat}", (_req, res) => {
      res.sendFile(path.join(webDist, "index.html"));
    });
  }

  return app;
}

const isMainEntry =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainEntry) {
  createApp().listen(PORT, HOST, () => {
    console.log(`[llm-wiki-local-web] server listening on http://${HOST}:${PORT}`);
  });
}

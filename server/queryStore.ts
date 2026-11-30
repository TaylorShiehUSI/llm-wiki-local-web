import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getDataDir } from "./config.js";
import type { ApiErrorCode, QueryHistoryEntry, QueryResult } from "./types.js";

const MAX_HISTORY_ENTRIES = 100;

export class QueryStoreError extends Error {
  readonly code: ApiErrorCode;
  readonly status: number;
  readonly details?: string;

  constructor(code: ApiErrorCode, status: number, message: string, details?: string) {
    super(message);
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export type ReadQueryFileFn = (filePath: string) => string;

function getQueriesFilePath(dataDir = getDataDir()): string {
  return path.join(dataDir, "queries.json");
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `${path.basename(filePath)}.${crypto.randomBytes(4).toString("hex")}.tmp`
  );
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore temp cleanup failure
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new QueryStoreError(
      "STORE_ERROR",
      500,
      `無法儲存查詢歷史檔（queries.json）：${msg}`,
      msg
    );
  }
}

/**
 * Reads queries.json fail-closed:
 * ONLY treats ENOENT as an empty list. Any I/O error, JSON syntax error, or non-array
 * top-level value throws QueryStoreError and preserves the original file byte-for-byte.
 */
export function listQueryHistory(
  dataDir = getDataDir(),
  options?: { readFileFn?: ReadQueryFileFn }
): QueryHistoryEntry[] {
  const filePath = getQueriesFilePath(dataDir);
  const readFn = options?.readFileFn ?? ((p: string) => fs.readFileSync(p, "utf8"));

  let raw: string;
  try {
    raw = readFn(filePath);
  } catch (err) {
    if (err && typeof err === "object" && (err as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new QueryStoreError(
      "STORE_ERROR",
      500,
      `讀取查詢歷史檔（queries.json）失敗，已中止變更並保留原檔：${msg}`,
      msg
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new QueryStoreError(
      "STORE_ERROR",
      500,
      "查詢歷史檔（queries.json）JSON 格式損毀，已中止變更並保留原檔供恢復。",
      msg
    );
  }

  if (!Array.isArray(parsed)) {
    throw new QueryStoreError(
      "STORE_ERROR",
      500,
      "查詢歷史檔（queries.json）頂層格式必須為陣列，已中止變更並保留原檔供恢復。"
    );
  }

  return parsed as QueryHistoryEntry[];
}

export function appendQueryHistory(
  input: {
    id: string;
    vaultRoot: string;
    result: QueryResult;
  },
  dataDir = getDataDir(),
  options?: { readFileFn?: ReadQueryFileFn }
): QueryHistoryEntry {
  const existing = listQueryHistory(dataDir, options);

  // Deduplicate by run id so a single query is NEVER persisted twice
  const already = existing.find((e) => e.id === input.id);
  if (already) {
    return already;
  }

  const entry: QueryHistoryEntry = {
    id: input.id,
    createdAt: new Date().toISOString(),
    vaultRoot: input.vaultRoot,
    question: input.result.question,
    coverage: input.result.coverage,
    coverageLabel: input.result.coverageLabel,
    coverageSummary: input.result.coverageSummary,
    answerMarkdown: input.result.answerMarkdown,
    sources: input.result.sources,
    droppedSourceCount: input.result.droppedSourceCount,
    suggestedNextStep: input.result.suggestedNextStep,
    elapsedMs: input.result.elapsedMs,
  };

  const next = [entry, ...existing].slice(0, MAX_HISTORY_ENTRIES);
  writeJsonAtomic(getQueriesFilePath(dataDir), next);
  return entry;
}

export function deleteQueryHistoryItem(
  id: string,
  dataDir = getDataDir(),
  options?: { readFileFn?: ReadQueryFileFn }
): boolean {
  const existing = listQueryHistory(dataDir, options);
  const next = existing.filter((e) => e.id !== id);
  if (next.length === existing.length) return false;
  writeJsonAtomic(getQueriesFilePath(dataDir), next);
  return true;
}

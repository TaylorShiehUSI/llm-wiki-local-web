import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getDataDir } from "./config.js";
import type {
  ApiErrorCode,
  AppliedFileRecord,
  InboxDraft,
  InboxItem,
  InboxStatus,
} from "./types.js";

export class InboxStoreError extends Error {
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

export type ReadInboxFileFn = (filePath: string) => string;
export type RenameInboxFileFn = (oldPath: string, newPath: string) => void;

function getInboxFilePath(dataDir = getDataDir()): string {
  return path.join(dataDir, "inbox.json");
}

function writeJsonAtomic(
  filePath: string,
  data: unknown,
  options?: { renameFileFn?: RenameInboxFileFn }
): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `${path.basename(filePath)}.${crypto.randomBytes(4).toString("hex")}.tmp`
  );
  const renameFn = options?.renameFileFn ?? ((a: string, b: string) => fs.renameSync(a, b));
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf8");
    renameFn(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore temp cleanup failure
    }
    throw new InboxStoreError(
      "STORE_ERROR",
      500,
      `無法儲存 Inbox 資料檔（inbox.json）：${err instanceof Error ? err.message : String(err)}`,
      err instanceof Error ? err.message : String(err)
    );
  }
}

/**
 * Reads inbox.json safely.
 * ONLY treats ENOENT (file genuinely does not exist yet) as an empty list.
 * Any other I/O error, JSON syntax error, or non-array top-level value throws InboxStoreError
 * so callers abort any mutation and preserve the original file byte-for-byte.
 */
export function listInboxItems(
  dataDir = getDataDir(),
  options?: { readFileFn?: ReadInboxFileFn }
): InboxItem[] {
  const filePath = getInboxFilePath(dataDir);
  const readFn = options?.readFileFn ?? ((p: string) => fs.readFileSync(p, "utf8"));

  let raw: string;
  try {
    raw = readFn(filePath);
  } catch (err) {
    if (err && typeof err === "object" && (err as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new InboxStoreError(
      "STORE_ERROR",
      500,
      `讀取 Inbox 資料檔（inbox.json）失敗，已中止變更並保留原檔：${msg}`,
      msg
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new InboxStoreError(
      "STORE_ERROR",
      500,
      "Inbox 資料檔（inbox.json）JSON 格式損毀，已中止變更並保留原檔供恢復。",
      msg
    );
  }

  if (!Array.isArray(parsed)) {
    throw new InboxStoreError(
      "STORE_ERROR",
      500,
      "Inbox 資料檔（inbox.json）頂層格式必須為陣列，已中止變更並保留原檔供恢復。"
    );
  }

  return parsed as InboxItem[];
}

function saveInboxItems(
  items: InboxItem[],
  dataDir = getDataDir(),
  options?: { renameFileFn?: RenameInboxFileFn }
): void {
  writeJsonAtomic(getInboxFilePath(dataDir), items, options);
}

export function getInboxItem(
  id: string,
  dataDir = getDataDir(),
  options?: { readFileFn?: ReadInboxFileFn }
): InboxItem | null {
  return listInboxItems(dataDir, options).find((item) => item.id === id) ?? null;
}

export function createInboxItem(
  input: { title?: string; content: string; sourceUrl?: string },
  dataDir = getDataDir(),
  options?: { readFileFn?: ReadInboxFileFn }
): InboxItem {
  const content = (input.content ?? "").trim();
  if (!content) {
    throw new InboxStoreError("BAD_REQUEST", 400, "Inbox 素材內容不可為空。");
  }

  // Read & validate existing inbox.json BEFORE creating/saving (preserves original file on error)
  const items = listInboxItems(dataDir, options);

  const rawTitle = (input.title ?? "").trim();
  const autoTitle =
    rawTitle ||
    content
      .split(/\r?\n/)[0]
      .replace(/^#+\s*/, "")
      .trim()
      .slice(0, 60) ||
    "未命名素材";

  const now = new Date().toISOString();
  const item: InboxItem = {
    id: `inb_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`,
    title: autoTitle,
    content,
    sourceUrl: (input.sourceUrl ?? "").trim(),
    status: "pending",
    createdAt: now,
    updatedAt: now,
    draft: null,
    lastError: null,
    appliedAt: null,
    appliedBackupId: null,
    appliedFiles: [],
    restoredAt: null,
  };

  items.unshift(item);
  saveInboxItems(items, dataDir);
  return item;
}

export function deleteInboxItem(
  id: string,
  dataDir = getDataDir(),
  options?: { readFileFn?: ReadInboxFileFn }
): boolean {
  const items = listInboxItems(dataDir, options);
  const next = items.filter((item) => item.id !== id);
  if (next.length === items.length) return false;
  saveInboxItems(next, dataDir);
  return true;
}

export function updateInboxItem(
  id: string,
  updater: (item: InboxItem) => InboxItem,
  dataDir = getDataDir(),
  options?: { readFileFn?: ReadInboxFileFn; renameFileFn?: RenameInboxFileFn }
): InboxItem | null {
  const items = listInboxItems(dataDir, options);
  const idx = items.findIndex((item) => item.id === id);
  if (idx === -1) return null;
  const updated: InboxItem = {
    ...updater(items[idx]),
    updatedAt: new Date().toISOString(),
  };
  items[idx] = updated;
  saveInboxItems(items, dataDir, options);
  return updated;
}

export function markInboxAnalyzing(
  id: string,
  dataDir = getDataDir(),
  options?: { readFileFn?: ReadInboxFileFn }
): InboxItem | null {
  return updateInboxItem(
    id,
    (item) => ({
      ...item,
      status: "analyzing",
      lastError: null,
    }),
    dataDir,
    options
  );
}

export function saveInboxDraft(
  id: string,
  draft: InboxDraft,
  dataDir = getDataDir(),
  options?: { readFileFn?: ReadInboxFileFn }
): InboxItem | null {
  return updateInboxItem(
    id,
    (item) => ({
      ...item,
      status: "draft_ready",
      draft,
      lastError: null,
      appliedAt: null,
      appliedBackupId: null,
      appliedFiles: [],
      restoredAt: null,
    }),
    dataDir,
    options
  );
}

export function markInboxAnalyzeError(
  id: string,
  error: { code: string; message: string; details?: string },
  dataDir = getDataDir(),
  options?: { readFileFn?: ReadInboxFileFn }
): InboxItem | null {
  return updateInboxItem(
    id,
    (item) => {
      const fallbackStatus: InboxStatus = item.draft ? "draft_ready" : "pending";
      return {
        ...item,
        status: fallbackStatus,
        lastError: error,
      };
    },
    dataDir,
    options
  );
}

export function markInboxApplied(
  id: string,
  payload: {
    appliedAt: string;
    backupId: string;
    appliedFiles: AppliedFileRecord[];
  },
  dataDir = getDataDir(),
  options?: { readFileFn?: ReadInboxFileFn }
): InboxItem | null {
  return updateInboxItem(
    id,
    (item) => ({
      ...item,
      status: "applied",
      lastError: null,
      appliedAt: payload.appliedAt,
      appliedBackupId: payload.backupId,
      appliedFiles: payload.appliedFiles,
      restoredAt: null,
    }),
    dataDir,
    options
  );
}

export function markInboxSkipped(
  id: string,
  dataDir = getDataDir(),
  options?: { readFileFn?: ReadInboxFileFn }
): InboxItem | null {
  return updateInboxItem(
    id,
    (item) => ({
      ...item,
      status: "skipped",
      lastError: null,
    }),
    dataDir,
    options
  );
}

export function markInboxRestored(
  id: string,
  restoredAt: string,
  dataDir = getDataDir(),
  options?: { readFileFn?: ReadInboxFileFn }
): InboxItem | null {
  return updateInboxItem(
    id,
    (item) => ({
      ...item,
      status: item.draft ? "draft_ready" : "pending",
      lastError: null,
      appliedAt: null,
      appliedBackupId: null,
      appliedFiles: [],
      restoredAt,
    }),
    dataDir,
    options
  );
}

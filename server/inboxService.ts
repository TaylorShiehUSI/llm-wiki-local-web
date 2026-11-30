import {
  CodexRunnerError,
  runCodexInboxAnalysis,
  type CodexProgressCallback,
} from "./codexRunner.js";
import {
  getInboxItem,
  InboxStoreError,
  markInboxAnalyzeError,
  markInboxAnalyzing,
  markInboxApplied,
  markInboxRestored,
  type RenameInboxFileFn,
  saveInboxDraft,
  updateInboxItem,
} from "./store.js";
import type {
  AppliedFileRecord,
  BackupManifest,
  InboxDraft,
  InboxItem,
} from "./types.js";
import {
  applyInboxProposals,
  restoreBackup,
  WikiWriteError,
  type MkdirFn,
  type RenameFileFn,
  type UnlinkFn,
  type WriteFileFn,
  type WriteTempTextFn,
} from "./wikiWrite.js";

export interface AnalyzeFlowDeps {
  activeAnalyzeIds: Set<string>;
  vaultRoot: string;
  dataDir: string;
  id: string;
  timeoutMs: number;
  extraInstruction?: string;
  signal?: AbortSignal;
  onProgress?: CodexProgressCallback;
  markAnalyzingFn?: (id: string, dataDir: string) => InboxItem | null;
  runAnalyzeFn?: (
    vaultRoot: string,
    item: InboxItem,
    timeoutMs: number,
    options?: {
      extraInstruction?: string;
      signal?: AbortSignal;
      onProgress?: CodexProgressCallback;
    }
  ) => Promise<InboxDraft>;
  saveDraftFn?: (id: string, draft: InboxDraft, dataDir: string) => InboxItem | null;
  markErrorFn?: (
    id: string,
    error: { code: string; message: string; details?: string },
    dataDir: string
  ) => InboxItem | null;
  cancelRestoreRenameFn?: RenameInboxFileFn;
}

/**
 * Orchestrates Inbox analysis with guaranteed lock cleanup even if `markInboxAnalyzing`
 * or subsequent persistence throws, and clean status restoration on cancellation.
 */
export async function executeAnalyzeInboxFlow(deps: AnalyzeFlowDeps): Promise<InboxItem> {
  const {
    activeAnalyzeIds,
    vaultRoot,
    dataDir,
    id,
    timeoutMs,
    extraInstruction,
    signal,
    onProgress,
    markAnalyzingFn = markInboxAnalyzing,
    runAnalyzeFn = runCodexInboxAnalysis,
    saveDraftFn = saveInboxDraft,
    markErrorFn = markInboxAnalyzeError,
    cancelRestoreRenameFn,
  } = deps;

  const item = getInboxItem(id, dataDir);
  if (!item) {
    throw new WikiWriteError("NOT_FOUND", 404, `找不到 Inbox 項目：${id}`);
  }
  if (activeAnalyzeIds.has(id)) {
    throw new WikiWriteError("CONFLICT", 409, "此項目正在分析中，請勿重複送出。");
  }

  const previousStatus =
    item.status === "analyzing"
      ? item.appliedBackupId
        ? "applied"
        : item.draft
          ? "draft_ready"
          : "pending"
      : item.status;

  activeAnalyzeIds.add(id);
  try {
    markAnalyzingFn(id, dataDir);
    const draft = await runAnalyzeFn(vaultRoot, item, timeoutMs, {
      extraInstruction,
      signal,
      onProgress,
    });
    if (signal?.aborted) {
      throw new CodexRunnerError("CANCELLED", "Inbox 分析已取消。");
    }
    const updated = saveDraftFn(id, draft, dataDir);
    if (!updated) {
      throw new WikiWriteError("NOT_FOUND", 404, `找不到 Inbox 項目：${id}`);
    }
    return updated;
  } catch (err) {
    if (err instanceof CodexRunnerError && err.code === "CLEANUP_FAILED") {
      try {
        updateInboxItem(
          id,
          (cur) => ({
            ...cur,
            status: previousStatus,
            lastError: {
              code: err.code,
              message: err.message,
              ...(err.details ? { details: err.details } : {}),
            },
          }),
          dataDir,
          cancelRestoreRenameFn ? { renameFileFn: cancelRestoreRenameFn } : undefined
        );
      } catch (restoreErr) {
        const restoreDetail =
          restoreErr instanceof Error ? restoreErr.message : String(restoreErr);
        throw new CodexRunnerError(
          "CLEANUP_FAILED",
          `${err.message}；此外 Inbox 狀態回復失敗（目前仍為 analyzing，狀態未恢復）：${restoreDetail}`,
          [err.details, restoreDetail].filter(Boolean).join("\n")
        );
      }
      throw err;
    }

    if (signal?.aborted || (err instanceof CodexRunnerError && err.code === "CANCELLED")) {
      try {
        const restored = updateInboxItem(
          id,
          (cur) => ({
            ...cur,
            status: previousStatus,
            lastError: null,
          }),
          dataDir,
          cancelRestoreRenameFn ? { renameFileFn: cancelRestoreRenameFn } : undefined
        );
        if (!restored) {
          throw new Error(`找不到 Inbox 項目（${id}），無法回復狀態。`);
        }
      } catch (restoreErr) {
        const detail = restoreErr instanceof Error ? restoreErr.message : String(restoreErr);
        throw new CodexRunnerError(
          "CLEANUP_FAILED",
          `已中止分析並釋放執行鎖，但回寫 Inbox 狀態失敗（目前狀態未恢復，仍停留在 analyzing，既有草稿未變更）：${detail}`,
          detail
        );
      }
      if (err instanceof CodexRunnerError && err.code === "CANCELLED") {
        throw err;
      }
      throw new CodexRunnerError("CANCELLED", "Inbox 分析已取消。");
    }

    const errPayload =
      err instanceof CodexRunnerError
        ? { code: err.code, message: err.message, details: err.details }
        : err instanceof WikiWriteError
          ? { code: err.code, message: err.message, details: err.details }
          : {
              code: "INTERNAL_ERROR",
              message: err instanceof Error ? err.message : "Inbox 分析失敗。",
            };
    try {
      markErrorFn(id, errPayload, dataDir);
    } catch {
      // Never let a secondary store error swallow the primary failure or block lock release
    }
    if (
      err instanceof CodexRunnerError ||
      err instanceof WikiWriteError ||
      err instanceof InboxStoreError
    ) {
      throw err;
    }
    throw new WikiWriteError(
      "INTERNAL_ERROR",
      500,
      `分析狀態更新或執行失敗，已釋放鎖定可供重試：${errPayload.message}`,
      { details: errPayload.details }
    );
  } finally {
    activeAnalyzeIds.delete(id);
  }
}

export interface ApplyFlowDeps {
  activeAnalyzeIds: Set<string>;
  vaultRoot: string;
  dataDir: string;
  id: string;
  selectedProposalIds: string[];
  editedContents?: Record<string, string>;
  writeFileFn?: WriteFileFn;
  mkdirFn?: MkdirFn;
  persistAppliedFn?: (
    id: string,
    payload: {
      appliedAt: string;
      backupId: string;
      appliedFiles: AppliedFileRecord[];
    },
    dataDir: string
  ) => InboxItem | null;
  compensateRestoreFn?: (args: {
    vaultRoot: string;
    dataDir: string;
    backupId: string;
  }) => void;
}

export function executeApplyInboxFlow(deps: ApplyFlowDeps): {
  item: InboxItem;
  backupId: string;
  appliedFiles: AppliedFileRecord[];
} {
  const {
    activeAnalyzeIds,
    vaultRoot,
    dataDir,
    id,
    selectedProposalIds,
    editedContents = {},
    writeFileFn,
    mkdirFn,
    persistAppliedFn = markInboxApplied,
    compensateRestoreFn = (args) => restoreBackup(args),
  } = deps;

  if (activeAnalyzeIds.has(id)) {
    throw new WikiWriteError("CONFLICT", 409, "此項目正在分析中，尚不可寫回。");
  }

  const item = getInboxItem(id, dataDir);
  if (!item) {
    throw new WikiWriteError("NOT_FOUND", 404, `找不到 Inbox 項目：${id}`);
  }
  if (item.status !== "draft_ready" || !item.draft) {
    throw new WikiWriteError("CONFLICT", 409, "此項目目前非待審核草稿狀態，無法寫回。");
  }

  const applyRes = applyInboxProposals({
    vaultRoot,
    draftVaultRoot: item.draft.vaultRoot,
    dataDir,
    inboxId: id,
    proposals: item.draft.proposals,
    selectedProposalIds,
    editedContents,
    writeFileFn,
    mkdirFn,
  });

  try {
    const updated = persistAppliedFn(
      id,
      {
        appliedAt: applyRes.appliedAt,
        backupId: applyRes.backupId,
        appliedFiles: applyRes.appliedFiles,
      },
      dataDir
    );
    if (!updated) {
      throw new Error(`儲存 Inbox 狀態失敗：找不到項目 ${id}`);
    }
    return {
      item: updated,
      backupId: applyRes.backupId,
      appliedFiles: applyRes.appliedFiles,
    };
  } catch (storeErr) {
    const storeMsg = storeErr instanceof Error ? storeErr.message : String(storeErr);
    // Attempt compensating rollback of disk files so disk & Inbox remain consistent
    try {
      compensateRestoreFn({
        vaultRoot,
        dataDir,
        backupId: applyRes.backupId,
      });
    } catch (compErr) {
      const compMsg = compErr instanceof Error ? compErr.message : String(compErr);
      // Do NOT swallow compensation failure: keep backup intact and report clear recovery path
      throw new WikiWriteError(
        "WRITE_FAILED",
        500,
        `寫回後儲存 Inbox 狀態失敗，且自動補償還原亦失敗。磁碟檔案可能已更新而 Inbox 仍停留在待審核；原始備份已保留（備份 ID：${applyRes.backupId}），請檢視 .data/backups/${applyRes.backupId}/ 內的備份檔與 manifest.json 手動恢復或對齊狀態。`,
        {
          details: `storeError=${storeMsg}; compensationError=${compMsg}; backupId=${applyRes.backupId}`,
        }
      );
    }

    if (storeErr instanceof InboxStoreError) {
      throw storeErr;
    }

    throw new WikiWriteError(
      "WRITE_FAILED",
      500,
      `寫回後儲存 Inbox 狀態失敗，已自動還原所有磁碟變更（磁碟與 Inbox 狀態維持一致，可重新寫回）：${storeMsg}`,
      { details: storeMsg }
    );
  }
}

export interface RestoreFlowDeps {
  activeAnalyzeIds: Set<string>;
  vaultRoot: string;
  dataDir: string;
  backupId: string;
  writeFileFn?: WriteFileFn;
  unlinkFn?: UnlinkFn;
  writeManifestTempFn?: WriteTempTextFn;
  renameManifestFn?: RenameFileFn;
  persistRestoredFn?: (
    id: string,
    restoredAt: string,
    dataDir: string
  ) => InboxItem | null;
}

export function executeRestoreInboxFlow(deps: RestoreFlowDeps): {
  backupId: string;
  inboxId: string;
  restoredAt: string;
  restoredFiles: Array<{ path: string; action: "restored" | "deleted_created" }>;
  item: InboxItem;
} {
  const {
    activeAnalyzeIds,
    vaultRoot,
    dataDir,
    backupId,
    writeFileFn,
    unlinkFn,
    writeManifestTempFn,
    renameManifestFn,
    persistRestoredFn = markInboxRestored,
  } = deps;

  let persistedItem: InboxItem | null = null;

  const restoreRes = restoreBackup({
    vaultRoot,
    dataDir,
    backupId,
    validateInboxOwnership: (manifest: BackupManifest) => {
      if (activeAnalyzeIds.has(manifest.inboxId)) {
        throw new WikiWriteError("CONFLICT", 409, "對應的 Inbox 項目正在分析中，無法還原。");
      }
      const item = getInboxItem(manifest.inboxId, dataDir);
      if (!item) {
        throw new WikiWriteError(
          "CONFLICT",
          409,
          `找不到備份對應的 Inbox 項目（${manifest.inboxId}），已中止還原。`
        );
      }
      if (item.status !== "applied" || item.appliedBackupId !== backupId) {
        throw new WikiWriteError(
          "CONFLICT",
          409,
          `此備份（${backupId}）已非 Inbox 項目目前的套用版本（目前狀態：${item.status}），已中止還原（零變更）。`
        );
      }
    },
    onPersistInboxRestored: ({ inboxId, restoredAt }) => {
      const updated = persistRestoredFn(inboxId, restoredAt, dataDir);
      if (!updated) {
        throw new Error(`無法更新 Inbox 項目狀態（${inboxId}）。`);
      }
      persistedItem = updated;
    },
    writeFileFn,
    unlinkFn,
    writeManifestTempFn,
    renameManifestFn,
  });

  if (!persistedItem) {
    throw new WikiWriteError("INTERNAL_ERROR", 500, "還原完成但無法取得更新後的 Inbox 項目。");
  }

  return {
    ...restoreRes,
    item: persistedItem,
  };
}

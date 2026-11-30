import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  Inbox,
  Loader2,
  Plus,
  RotateCcw,
  SkipForward,
  Sparkles,
  Trash2,
  Undo2,
} from "lucide-react";
import {
  ApiClientError,
  applyInboxItem,
  cancelRun,
  createInboxItem,
  deleteInboxItem,
  fetchInboxItems,
  restoreBackup,
  skipInboxItem,
  streamAnalyzeInboxItem,
} from "../api";
import { DiffViewer } from "../components/DiffViewer";
import { SourceTypeBadge } from "../components/SourceBadge";
import { StreamStatus } from "../components/StreamStatus";
import type { InboxItem, InboxStatus, StreamProgressEvent } from "../types";

interface InboxPageProps {
  vaultReady: boolean;
  currentVaultPath: string;
  initialSelectId?: string | null;
  onOpenPreview: (relPath: string) => void;
  onCountChange?: (pendingCount: number) => void;
}

function statusLabel(status: InboxStatus): string {
  switch (status) {
    case "pending":
      return "待分析";
    case "analyzing":
      return "分析中";
    case "draft_ready":
      return "待審核";
    case "applied":
      return "已寫回";
    case "skipped":
      return "已略過";
  }
}

export function InboxPage({
  vaultReady,
  currentVaultPath,
  initialSelectId,
  onOpenPreview,
  onCountChange,
}: InboxPageProps) {
  const [items, setItems] = useState<InboxItem[]>([]);
  const [loadingList, setLoadingList] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(initialSelectId ?? null);

  // Create form state
  const [titleInput, setTitleInput] = useState("");
  const [urlInput, setUrlInput] = useState("");
  const [contentInput, setContentInput] = useState("");
  const [creating, setCreating] = useState(false);

  // Analysis SSE / Apply / Restore state
  const [extraInstruction, setExtraInstruction] = useState("");
  const [analyzingId, setAnalyzingId] = useState<string | null>(null);
  const [analyzeElapsed, setAnalyzeElapsed] = useState(0);
  const [analyzeProgress, setAnalyzeProgress] = useState<StreamProgressEvent[]>([]);
  const [analyzeCancelling, setAnalyzeCancelling] = useState(false);
  const analyzeAbortRef = useRef<AbortController | null>(null);
  const analyzeRunIdRef = useRef<string | null>(null);
  const analyzeRequestSeqRef = useRef(0);
  const [actionError, setActionError] = useState<{
    code: string;
    message: string;
    details?: string;
    conflicts?: Array<{ path: string; reason: string }>;
  } | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);
  const [restoring, setRestoring] = useState(false);

  // Per-proposal checkbox and edited draft state for the active item
  const [checkedIds, setCheckedIds] = useState<Set<string>>(new Set());
  const [editedMap, setEditedMap] = useState<Record<string, string>>({});

  const syncList = useCallback(
    async (preferSelectId?: string | null) => {
      setLoadingList(true);
      setListError(null);
      try {
        const { items: loaded } = await fetchInboxItems();
        setItems(loaded);
        const pending = loaded.filter(
          (i) => i.status === "pending" || i.status === "draft_ready"
        ).length;
        onCountChange?.(pending);
        setSelectedId((prev) => {
          if (preferSelectId && loaded.some((i) => i.id === preferSelectId)) {
            return preferSelectId;
          }
          if (prev && loaded.some((i) => i.id === prev)) return prev;
          return loaded[0]?.id ?? null;
        });
      } catch (err) {
        setListError(err instanceof Error ? err.message : "無法載入 Inbox 清單。");
      } finally {
        setLoadingList(false);
      }
    },
    [onCountChange]
  );

  useEffect(() => {
    void syncList(initialSelectId);
  }, [syncList, initialSelectId]);

  const activeItem = items.find((i) => i.id === selectedId) ?? null;

  // Reset proposal selections & editor map whenever active item or its draft timestamp changes
  useEffect(() => {
    if (!activeItem?.draft) {
      setCheckedIds(new Set());
      setEditedMap({});
      return;
    }
    const nextChecked = new Set(activeItem.draft.proposals.map((p) => p.id));
    const nextEdited: Record<string, string> = {};
    for (const p of activeItem.draft.proposals) {
      nextEdited[p.id] = p.proposedContent;
    }
    setCheckedIds(nextChecked);
    setEditedMap(nextEdited);
  }, [activeItem?.id, activeItem?.draft?.analyzedAt]);

  useEffect(() => {
    if (!analyzingId) return;
    setAnalyzeElapsed(0);
    const id = window.setInterval(() => setAnalyzeElapsed((s) => s + 1), 1000);
    return () => window.clearInterval(id);
  }, [analyzingId]);

  function replaceItemInState(updated: InboxItem) {
    setItems((prev) => {
      const next = prev.map((it) => (it.id === updated.id ? updated : it));
      const pending = next.filter(
        (i) => i.status === "pending" || i.status === "draft_ready"
      ).length;
      onCountChange?.(pending);
      return next;
    });
  }

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    if (!contentInput.trim()) return;
    setCreating(true);
    setActionError(null);
    setActionNotice(null);
    try {
      const created = await createInboxItem({
        title: titleInput,
        content: contentInput,
        sourceUrl: urlInput,
      });
      setTitleInput("");
      setUrlInput("");
      setContentInput("");
      await syncList(created.id);
      setActionNotice("已收入 Inbox，可點「AI 分析與產生提案」開始整理。");
    } catch (err) {
      setActionError({
        code: err instanceof ApiClientError ? err.code : "CREATE_ERROR",
        message: err instanceof Error ? err.message : "新增素材失敗。",
      });
    } finally {
      setCreating(false);
    }
  }

  async function handleAnalyze(item: InboxItem) {
    const reqId = ++analyzeRequestSeqRef.current;
    const prevAbort = analyzeAbortRef.current;
    const prevRunId = analyzeRunIdRef.current;

    const controller = new AbortController();
    analyzeAbortRef.current = controller;
    analyzeRunIdRef.current = null;

    // Abort previous request AFTER advancing reqId so stale A callbacks cannot clobber B
    prevAbort?.abort();
    if (prevRunId) {
      void cancelRun(prevRunId).catch(() => {});
    }

    setAnalyzingId(item.id);
    setAnalyzeProgress([]);
    setAnalyzeCancelling(false);
    setActionError(null);
    setActionNotice(null);

    await streamAnalyzeInboxItem(item.id, extraInstruction, {
      signal: controller.signal,
      onStarted: (runId) => {
        if (analyzeRequestSeqRef.current !== reqId) return;
        analyzeRunIdRef.current = runId;
      },
      onProgress: (ev) => {
        if (analyzeRequestSeqRef.current !== reqId) return;
        setAnalyzeProgress((prev) => [...prev, ev]);
      },
      onResult: (updated) => {
        if (analyzeRequestSeqRef.current !== reqId) return;
        analyzeRunIdRef.current = null;
        analyzeAbortRef.current = null;
        setAnalyzingId(null);
        setAnalyzeCancelling(false);
        replaceItemInState(updated);
        setActionNotice("分析完成，請檢視下方關聯筆記與逐檔 Diff，確認後再寫回。");
      },
      onError: (err) => {
        if (analyzeRequestSeqRef.current !== reqId) return;
        analyzeRunIdRef.current = null;
        analyzeAbortRef.current = null;
        setAnalyzingId(null);
        setAnalyzeCancelling(false);
        setActionError(err);
        void syncList(item.id);
      },
      onCancelled: (message) => {
        if (analyzeRequestSeqRef.current !== reqId) return;
        analyzeRunIdRef.current = null;
        analyzeAbortRef.current = null;
        setAnalyzingId(null);
        setAnalyzeCancelling(false);
        setActionNotice(message || "已取消分析，可隨時重新執行。");
        void syncList(item.id);
      },
    });
  }

  async function handleCancelAnalyze() {
    const targetReqId = analyzeRequestSeqRef.current;
    const activeRunId = analyzeRunIdRef.current;
    const targetController = analyzeAbortRef.current;

    setAnalyzeCancelling(true);
    if (activeRunId) {
      try {
        await cancelRun(activeRunId);
        // Server accepted cancel (200); keep SSE open to receive authoritative terminal event
        // AFTER child PID, temp snapshot, and Inbox lock cleanup complete.
        return;
      } catch (err) {
        if (analyzeRequestSeqRef.current !== targetReqId) return;
        if (
          err instanceof ApiClientError &&
          err.status === 409 &&
          err.code === "ALREADY_FINISHED"
        ) {
          // Server already finished saving draft; keep SSE open to receive the result!
          setAnalyzeCancelling(false);
          return;
        }
        // Network error / 404: abort only this request's controller
        targetController?.abort();
        return;
      }
    }
    targetController?.abort();
  }

  async function handleApply(item: InboxItem) {
    if (!item.draft) return;
    const selectedProposalIds = Array.from(checkedIds);
    if (selectedProposalIds.length === 0) return;

    setApplying(true);
    setActionError(null);
    setActionNotice(null);
    try {
      const res = await applyInboxItem(item.id, {
        selectedProposalIds,
        editedContents: editedMap,
      });
      replaceItemInState(res.item);
      setActionNotice(
        `已成功寫回 ${res.appliedFiles.length} 份 Markdown 檔案（備份 ID：${res.backupId}）。`
      );
    } catch (err) {
      if (err instanceof ApiClientError) {
        setActionError({
          code: err.code,
          message: err.message,
          details: err.details,
          conflicts: err.conflicts,
        });
      } else {
        setActionError({
          code: "APPLY_ERROR",
          message: err instanceof Error ? err.message : "寫回失敗。",
        });
      }
    } finally {
      setApplying(false);
    }
  }

  async function handleSkip(item: InboxItem) {
    setActionError(null);
    setActionNotice(null);
    try {
      const updated = await skipInboxItem(item.id);
      replaceItemInState(updated);
      setActionNotice("已略過此素材，未更動任何 Wiki 檔案。");
    } catch (err) {
      setActionError({
        code: err instanceof ApiClientError ? err.code : "SKIP_ERROR",
        message: err instanceof Error ? err.message : "無法略過項目。",
      });
    }
  }

  async function handleRestore(backupId: string) {
    setRestoring(true);
    setActionError(null);
    setActionNotice(null);
    try {
      const res = await restoreBackup(backupId);
      if (res.item) {
        replaceItemInState(res.item);
      } else {
        await syncList(selectedId);
      }
      setActionNotice(
        `已從備份（${backupId}）還原 ${res.restoredFiles.length} 份檔案，Inbox 狀態已退回待審核。`
      );
    } catch (err) {
      if (err instanceof ApiClientError) {
        setActionError({
          code: err.code,
          message: err.message,
          details: err.details,
          conflicts: err.conflicts,
        });
      } else {
        setActionError({
          code: "RESTORE_ERROR",
          message: err instanceof Error ? err.message : "還原備份失敗。",
        });
      }
    } finally {
      setRestoring(false);
    }
  }

  async function handleDelete(item: InboxItem) {
    setActionError(null);
    setActionNotice(null);
    try {
      await deleteInboxItem(item.id);
      await syncList();
    } catch (err) {
      setActionError({
        code: err instanceof ApiClientError ? err.code : "DELETE_ERROR",
        message: err instanceof Error ? err.message : "刪除失敗。",
      });
    }
  }

  const isAnalyzingActive = Boolean(activeItem && analyzingId === activeItem.id);
  const draftVaultRoot = activeItem?.draft?.vaultRoot?.trim() ?? "";
  const normalizePathForCompare = (p: string) =>
    p.trim().replace(/[\\/]+$/, "").toLowerCase();
  const draftVaultMissing = Boolean(activeItem?.draft && !draftVaultRoot);
  const draftVaultMismatch = Boolean(
    activeItem?.draft &&
      draftVaultRoot &&
      currentVaultPath &&
      normalizePathForCompare(draftVaultRoot) !==
        normalizePathForCompare(currentVaultPath)
  );

  return (
    <div className="inbox-layout">
      {/* Left column: Capture form + Inbox queue */}
      <div className="inbox-sidebar">
        <section className="card capture-card">
          <div className="section-header">
            <div className="section-title">
              <Plus size={17} />
              <h2>收入新素材</h2>
            </div>
          </div>
          <form className="capture-form" onSubmit={(e) => void handleCreate(e)}>
            <input
              type="text"
              value={titleInput}
              onChange={(e) => setTitleInput(e.target.value)}
              placeholder="標題（選填，留空將自動截取第一行）"
            />
            <input
              type="url"
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
              placeholder="來源網址（選填）"
            />
            <textarea
              value={contentInput}
              onChange={(e) => setContentInput(e.target.value)}
              placeholder="貼入靈感、筆記片段、文章重點或對話內容…"
              rows={5}
              required
            />
            <button
              type="submit"
              className="btn btn-primary"
              disabled={creating || !contentInput.trim()}
            >
              <Inbox size={15} />
              <span>{creating ? "儲存中…" : "收入 Inbox"}</span>
            </button>
          </form>
        </section>

        <section className="card queue-card">
          <div className="section-header">
            <div className="section-title">
              <Inbox size={17} />
              <h2>待處理清單（{items.length}）</h2>
            </div>
          </div>

          {loadingList && <div className="empty-state">載入清單中…</div>}
          {!loadingList && listError && (
            <div className="alert alert-error">{listError}</div>
          )}
          {!loadingList && !listError && items.length === 0 && (
            <div className="empty-state">尚無素材，可先在上方貼入靈感或連結。</div>
          )}
          {!loadingList && items.length > 0 && (
            <ul className="inbox-list">
              {items.map((item) => (
                <li key={item.id}>
                  <button
                    type="button"
                    className={`inbox-list-item ${
                      item.id === selectedId ? "active" : ""
                    }`}
                    onClick={() => {
                      setSelectedId(item.id);
                      setActionError(null);
                      setActionNotice(null);
                    }}
                  >
                    <div className="inbox-list-top">
                      <span className={`badge badge-inbox-${item.status}`}>
                        {statusLabel(item.status)}
                      </span>
                      <span className="inbox-date">
                        {new Date(item.createdAt).toLocaleDateString("zh-TW")}
                      </span>
                    </div>
                    <strong className="inbox-item-title">{item.title}</strong>
                    <p className="inbox-item-preview">{item.content}</p>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      {/* Right column: Selected Item Review & Diff Workspace */}
      <div className="inbox-detail">
        {!activeItem ? (
          <section className="card empty-state">
            請從左側選擇一筆 Inbox 素材，或新增一筆素材開始整理。
          </section>
        ) : (
          <section className="card detail-card">
            <div className="section-header">
              <div className="section-title">
                <span className={`badge badge-inbox-${activeItem.status}`}>
                  {statusLabel(activeItem.status)}
                </span>
                <h2>{activeItem.title}</h2>
              </div>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={isAnalyzingActive || applying}
                onClick={() => void handleDelete(activeItem)}
                title="刪除此 Inbox 項目"
              >
                <Trash2 size={14} />
                <span>刪除</span>
              </button>
            </div>

            {activeItem.sourceUrl && (
              <p className="detail-url">
                來源：
                <a href={activeItem.sourceUrl} target="_blank" rel="noreferrer">
                  {activeItem.sourceUrl}
                </a>
              </p>
            )}

            <div className="detail-content-box">{activeItem.content}</div>

            {/* Analyze Controls */}
            <div className="analyze-bar">
              <input
                type="text"
                value={extraInstruction}
                onChange={(e) => setExtraInstruction(e.target.value)}
                placeholder="補充指示（選填，例如：請改成新增獨立概念筆記、同時更新 wiki/index.md）"
                disabled={isAnalyzingActive}
              />
              <button
                type="button"
                className="btn btn-primary"
                disabled={!vaultReady || isAnalyzingActive || applying}
                onClick={() => void handleAnalyze(activeItem)}
              >
                {isAnalyzingActive ? (
                  <Loader2 size={15} className="spin" />
                ) : (
                  <Sparkles size={15} />
                )}
                <span>
                  {isAnalyzingActive
                    ? `唯讀分析中（${analyzeElapsed}s）…`
                    : activeItem.draft
                      ? "重新分析提案"
                      : "AI 分析與產生提案"}
                </span>
              </button>
            </div>

            {isAnalyzingActive && (
              <StreamStatus
                title="Codex CLI 正在唯讀檢索冷凍快照並規劃提案…"
                subtitle="分析階段絕不修改 Vault；baseSha256 與 Diff 嚴格綁定本次快照"
                elapsedSec={analyzeElapsed}
                events={analyzeProgress}
                cancelling={analyzeCancelling}
                onCancel={() => void handleCancelAnalyze()}
              />
            )}

            {actionNotice && <div className="alert alert-ok">{actionNotice}</div>}

            {actionError && (
              <div className="alert alert-error">
                <div className="qa-error-head">
                  <div>
                    <span className="error-code">{actionError.code}</span>
                    <strong>操作未能完成</strong>
                  </div>
                  {actionError.code === "CONFLICT" && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => void handleAnalyze(activeItem)}
                    >
                      <RotateCcw size={13} />
                      <span>依最新檔案重新分析</span>
                    </button>
                  )}
                </div>
                <p>{actionError.message}</p>
                {actionError.conflicts && actionError.conflicts.length > 0 && (
                  <ul className="conflict-list">
                    {actionError.conflicts.map((c, idx) => (
                      <li key={idx}>
                        <code>{c.path}</code>：{c.reason}
                      </li>
                    ))}
                  </ul>
                )}
                {actionError.details && (
                  <details className="error-details">
                    <summary>檢視詳細訊息</summary>
                    <pre>{actionError.details}</pre>
                  </details>
                )}
              </div>
            )}

            {/* Applied Banner with Obsidian links & Backup Restore */}
            {activeItem.status === "applied" && (
              <div className="applied-box">
                <div className="applied-header">
                  <div className="section-title">
                    <CheckCircle2 size={18} />
                    <strong>已確認寫回本機 Wiki</strong>
                  </div>
                  {activeItem.appliedBackupId && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={restoring}
                      onClick={() =>
                        void handleRestore(activeItem.appliedBackupId!)
                      }
                    >
                      <Undo2 size={14} />
                      <span>{restoring ? "還原中…" : "還原本次寫回（Undo）"}</span>
                    </button>
                  )}
                </div>
                {activeItem.appliedBackupId && (
                  <p className="muted-text">
                    備份點：<code>{activeItem.appliedBackupId}</code>
                  </p>
                )}
                <ul className="applied-files-list">
                  {activeItem.appliedFiles.map((f) => (
                    <li key={f.path}>
                      <span
                        className={`badge ${
                          f.action === "create"
                            ? "badge-coverage-both"
                            : "badge-source-wiki"
                        }`}
                      >
                        {f.action === "create" ? "已新增" : "已更新"}
                      </span>
                      <button
                        type="button"
                        className="source-path-btn"
                        onClick={() => onOpenPreview(f.path)}
                      >
                        {f.path}
                      </button>
                      <a className="obsidian-link" href={f.obsidianUrl}>
                        <ExternalLink size={13} />
                        <span>Obsidian</span>
                      </a>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {/* Draft Review Section */}
            {activeItem.draft && (
              <div className="draft-section">
                <div className="draft-summary-box">
                  <div className="section-header">
                    <h3>AI 歸檔建議摘要</h3>
                    <span className="elapsed-tag">
                      分析耗時 {(activeItem.draft.elapsedMs / 1000).toFixed(1)} 秒
                    </span>
                  </div>
                  <p>{activeItem.draft.summary}</p>
                  <p className="draft-vault-line">
                    <strong>草稿所屬 Vault：</strong>
                    {draftVaultRoot ? (
                      <code>{draftVaultRoot}</code>
                    ) : (
                      <span className="warn-inline">
                        未記錄（舊版草稿，寫回前請先重新分析）
                      </span>
                    )}
                  </p>
                </div>

                {draftVaultMissing && (
                  <div className="alert alert-warn proposal-warn">
                    <AlertTriangle size={15} />
                    <span>
                      此草稿缺少原 Vault 身分紀錄，寫回時將被阻擋（409）。請點擊上方「重新分析提案」產生新草稿。
                    </span>
                  </div>
                )}

                {draftVaultMismatch && (
                  <div className="alert alert-warn proposal-warn">
                    <AlertTriangle size={15} />
                    <span>
                      目前設定的 Vault（<code>{currentVaultPath}</code>）與此草稿所屬 Vault（
                      <code>{draftVaultRoot}</code>
                      ）不一致；寫回與還原將會回傳 409 並拒絕變更。請切回原 Vault，或重新分析提案。
                    </span>
                  </div>
                )}

                <div className="related-block">
                  <h3>
                    關聯既有筆記（{activeItem.draft.relatedNotes.length}）
                  </h3>
                  {activeItem.draft.relatedNotes.length === 0 ? (
                    <p className="muted-text">未找到直接關聯的既有筆記。</p>
                  ) : (
                    <div className="source-grid">
                      {activeItem.draft.relatedNotes.map((note) => (
                        <div key={note.path} className="source-card">
                          <div className="source-card-top">
                            <SourceTypeBadge type={note.sourceType} />
                            <a className="obsidian-link" href={note.obsidianUrl}>
                              <ExternalLink size={13} />
                              <span>Obsidian</span>
                            </a>
                          </div>
                          <button
                            type="button"
                            className="source-path-btn"
                            onClick={() => onOpenPreview(note.path)}
                          >
                            {note.path}
                          </button>
                          <p className="source-reason">{note.relevance}</p>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="proposals-block">
                  <div className="section-header">
                    <h3>
                      建議修改／新增檔案（{activeItem.draft.proposals.length}）
                    </h3>
                    <span className="muted-text">
                      僅會寫回已勾選的 <code>wiki/</code> Markdown 檔案
                    </span>
                  </div>

                  <div className="proposals-list">
                    {activeItem.draft.proposals.map((prop) => (
                      <DiffViewer
                        key={prop.id}
                        proposal={prop}
                        checked={checkedIds.has(prop.id)}
                        disabled={
                          activeItem.status === "applied" ||
                          isAnalyzingActive ||
                          applying
                        }
                        editedContent={editedMap[prop.id] ?? prop.proposedContent}
                        onToggleChecked={(next) => {
                          setCheckedIds((prev) => {
                            const copy = new Set(prev);
                            if (next) copy.add(prop.id);
                            else copy.delete(prop.id);
                            return copy;
                          });
                        }}
                        onChangeContent={(val) =>
                          setEditedMap((prev) => ({ ...prev, [prop.id]: val }))
                        }
                        onResetContent={() =>
                          setEditedMap((prev) => ({
                            ...prev,
                            [prop.id]: prop.proposedContent,
                          }))
                        }
                      />
                    ))}
                  </div>
                </div>

                {activeItem.status === "draft_ready" && (
                  <div className="review-action-bar">
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={applying || checkedIds.size === 0 || isAnalyzingActive}
                      onClick={() => void handleApply(activeItem)}
                    >
                      {applying ? (
                        <Loader2 size={15} className="spin" />
                      ) : (
                        <CheckCircle2 size={15} />
                      )}
                      <span>
                        {applying
                          ? "安全寫回中…"
                          : `確認寫回已勾選檔案（${checkedIds.size}）`}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      disabled={applying || isAnalyzingActive}
                      onClick={() => void handleSkip(activeItem)}
                    >
                      <SkipForward size={15} />
                      <span>略過不寫回</span>
                    </button>
                  </div>
                )}
              </div>
            )}
          </section>
        )}
      </div>
    </div>
  );
}

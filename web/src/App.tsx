import { useCallback, useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  Clock,
  ExternalLink,
  FileSearch,
  FolderCog,
  Inbox,
  Loader2,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Sparkles,
  Trash2,
  XCircle,
} from "lucide-react";
import {
  ApiClientError,
  cancelRun,
  createInboxItem,
  deleteQueryHistoryItem,
  fetchConfig,
  fetchHealth,
  fetchInboxItems,
  fetchNotePreview,
  fetchQueryHistory,
  runInstantSearch,
  streamWikiQuery,
  updateConfig,
} from "./api";
import { NotePreviewDrawer } from "./components/NotePreviewDrawer";
import { CoverageBadge, SourceTypeBadge } from "./components/SourceBadge";
import { StreamStatus } from "./components/StreamStatus";
import { InboxPage } from "./pages/InboxPage";
import type {
  HealthStatus,
  InstantSearchResponse,
  NotePreview,
  QueryHistoryEntry,
  QueryResult,
  StreamProgressEvent,
} from "./types";

type QueryPhase = "idle" | "loading" | "success" | "error" | "cancelled";

function normalizeVaultCompare(p: string): string {
  return p.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

export function App() {
  const [activeTab, setActiveTab] = useState<"search" | "inbox">("search");
  const [inboxPendingCount, setInboxPendingCount] = useState(0);
  const [preferredInboxId, setPreferredInboxId] = useState<string | null>(null);

  const [health, setHealth] = useState<HealthStatus | null>(null);
  const [healthLoading, setHealthLoading] = useState(true);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [vaultInput, setVaultInput] = useState("");
  const [savingConfig, setSavingConfig] = useState(false);
  const [configMsg, setConfigMsg] = useState<{ type: "ok" | "err"; text: string } | null>(null);

  const [inputText, setInputText] = useState("");

  // Instant keyword search state
  const [instantLoading, setInstantLoading] = useState(false);
  const [instantError, setInstantError] = useState<string | null>(null);
  const [instantData, setInstantData] = useState<InstantSearchResponse | null>(null);
  const [sourceFilter, setSourceFilter] = useState<"all" | "wiki" | "raw">("all");

  // Codex Q&A SSE state
  const [qaPhase, setQaPhase] = useState<QueryPhase>("idle");
  const [qaElapsedSec, setQaElapsedSec] = useState(0);
  const [qaProgress, setQaProgress] = useState<StreamProgressEvent[]>([]);
  const [qaCancelling, setQaCancelling] = useState(false);
  const [qaCancelMessage, setQaCancelMessage] = useState<string | null>(null);
  const [qaResult, setQaResult] = useState<QueryResult | null>(null);
  const [qaResultVaultRoot, setQaResultVaultRoot] = useState<string | null>(null);
  const [qaError, setQaError] = useState<{
    code: string;
    message: string;
    details?: string;
  } | null>(null);
  const [lastQuestion, setLastQuestion] = useState("");

  const qaAbortRef = useRef<AbortController | null>(null);
  const qaRunIdRef = useRef<string | null>(null);
  const qaRequestSeqRef = useRef(0);

  // Query history state
  const [historyItems, setHistoryItems] = useState<QueryHistoryEntry[]>([]);
  const [historyError, setHistoryError] = useState<string | null>(null);

  // Send-to-Inbox state
  const [sendingToInbox, setSendingToInbox] = useState(false);
  const [inboxTransferError, setInboxTransferError] = useState<string | null>(null);
  const [sentInboxNotice, setSentInboxNotice] = useState<{
    id: string;
    message: string;
  } | null>(null);

  // Note preview drawer state
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerLoading, setDrawerLoading] = useState(false);
  const [drawerError, setDrawerError] = useState<string | null>(null);
  const [drawerNote, setDrawerNote] = useState<NotePreview | null>(null);

  const refreshHistory = useCallback(async () => {
    try {
      const res = await fetchQueryHistory();
      setHistoryItems(res.items);
      setHistoryError(null);
    } catch (err) {
      setHistoryError(err instanceof Error ? err.message : "無法載入查詢歷史。");
    }
  }, []);

  const refreshHealthAndConfig = useCallback(async () => {
    setHealthLoading(true);
    try {
      const [h, cfg, inboxRes] = await Promise.all([
        fetchHealth(),
        fetchConfig(),
        fetchInboxItems().catch(() => ({ items: [] })),
      ]);
      setHealth(h);
      setVaultInput(cfg.vaultPath);
      setInboxPendingCount(
        inboxRes.items.filter(
          (i) => i.status === "pending" || i.status === "draft_ready"
        ).length
      );
      if (!h.vault.exists) {
        setSettingsOpen(true);
      }
    } catch {
      setHealth(null);
    } finally {
      setHealthLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshHealthAndConfig();
    void refreshHistory();
  }, [refreshHealthAndConfig, refreshHistory]);

  useEffect(() => {
    if (qaPhase !== "loading") return;
    setQaElapsedSec(0);
    const id = window.setInterval(() => {
      setQaElapsedSec((prev) => prev + 1);
    }, 1000);
    return () => window.clearInterval(id);
  }, [qaPhase]);

  async function handleSaveVault(e: React.FormEvent) {
    e.preventDefault();
    setSavingConfig(true);
    setConfigMsg(null);
    try {
      const updated = await updateConfig({ vaultPath: vaultInput });
      setVaultInput(updated.vaultPath);
      setConfigMsg({ type: "ok", text: "已更新 Vault 路徑並完成檢查。" });
      const h = await fetchHealth();
      setHealth(h);
      if (h.vault.exists) {
        setSettingsOpen(false);
      }
    } catch (err) {
      setConfigMsg({
        type: "err",
        text: err instanceof Error ? err.message : "無法儲存設定。",
      });
    } finally {
      setSavingConfig(false);
    }
  }

  async function handleInstantSearch(queryOverride?: string) {
    const q = (queryOverride ?? inputText).trim();
    if (!q) return;
    setInstantLoading(true);
    setInstantError(null);
    setSourceFilter("all");
    try {
      const res = await runInstantSearch(q);
      setInstantData(res);
    } catch (err) {
      setInstantData(null);
      setInstantError(err instanceof Error ? err.message : "關鍵字檢索失敗。");
    } finally {
      setInstantLoading(false);
    }
  }

  async function handleAskWiki(questionOverride?: string) {
    const q = (questionOverride ?? inputText).trim();
    if (!q) return;

    const reqId = ++qaRequestSeqRef.current;
    const prevAbort = qaAbortRef.current;
    const prevRunId = qaRunIdRef.current;

    const controller = new AbortController();
    qaAbortRef.current = controller;
    qaRunIdRef.current = null;

    // Abort previous request AFTER advancing reqId so its stale callbacks are ignored
    prevAbort?.abort();
    if (prevRunId) {
      void cancelRun(prevRunId).catch(() => {});
    }

    setLastQuestion(q);
    setQaPhase("loading");
    setQaError(null);
    setQaCancelMessage(null);
    setQaCancelling(false);
    setQaProgress([]);
    setQaResultVaultRoot(null);
    setSentInboxNotice(null);
    setInboxTransferError(null);

    // Run fast keyword search in parallel for immediate raw hits
    void handleInstantSearch(q);

    await streamWikiQuery(q, {
      signal: controller.signal,
      onStarted: (runId) => {
        if (qaRequestSeqRef.current !== reqId) return;
        qaRunIdRef.current = runId;
      },
      onProgress: (ev) => {
        if (qaRequestSeqRef.current !== reqId) return;
        setQaProgress((prev) => [...prev, ev]);
      },
      onResult: (result) => {
        if (qaRequestSeqRef.current !== reqId) return;
        qaRunIdRef.current = null;
        qaAbortRef.current = null;
        setQaResult(result);
        setQaResultVaultRoot(null);
        setQaPhase("success");
        setQaCancelling(false);
        void refreshHistory();
      },
      onError: (err) => {
        if (qaRequestSeqRef.current !== reqId) return;
        qaRunIdRef.current = null;
        qaAbortRef.current = null;
        setQaError(err);
        setQaPhase("error");
        setQaCancelling(false);
      },
      onCancelled: (message) => {
        if (qaRequestSeqRef.current !== reqId) return;
        qaRunIdRef.current = null;
        qaAbortRef.current = null;
        setQaCancelMessage(message);
        setQaPhase("cancelled");
        setQaCancelling(false);
      },
    });
  }

  async function handleCancelQuery() {
    const targetReqId = qaRequestSeqRef.current;
    const activeRunId = qaRunIdRef.current;
    const targetController = qaAbortRef.current;

    setQaCancelling(true);
    if (activeRunId) {
      try {
        await cancelRun(activeRunId);
        // Server accepted cancel (200); keep SSE open so UI waits for the authoritative
        // terminal event emitted AFTER server child-process cleanup completes.
        return;
      } catch (err) {
        if (qaRequestSeqRef.current !== targetReqId) return;
        if (
          err instanceof ApiClientError &&
          err.status === 409 &&
          err.code === "ALREADY_FINISHED"
        ) {
          // Server already committed result/error; keep SSE stream open to receive it.
          setQaCancelling(false);
          return;
        }
        // Unreachable server or unknown run (404/network): abort only this request's controller
        targetController?.abort();
        return;
      }
    }
    targetController?.abort();
  }

  async function handleSendQueryToInbox(result: QueryResult) {
    setSendingToInbox(true);
    setSentInboxNotice(null);
    setInboxTransferError(null);
    try {
      const sourceLines =
        result.sources.length > 0
          ? `\n\n相關來源：\n${result.sources.map((s) => `- ${s.path}（${s.reason}）`).join("\n")}`
          : "";
      const content = [
        `查詢問題：${result.question}`,
        `涵蓋狀態：${result.coverageLabel}`,
        `摘要：${result.coverageSummary}`,
        result.suggestedNextStep ? `建議：${result.suggestedNextStep}` : "",
        sourceLines,
      ]
        .filter(Boolean)
        .join("\n");

      const created = await createInboxItem({
        title: `整理主題：${result.question.slice(0, 48)}`,
        content,
      });
      setInboxPendingCount((c) => c + 1);
      setPreferredInboxId(created.id);
      setSentInboxNotice({
        id: created.id,
        message: "已建立 Inbox 整理待辦，可點右側按鈕前往 Inbox 產生提案。",
      });
    } catch (err) {
      setInboxTransferError(err instanceof Error ? err.message : "轉入 Inbox 失敗，請重試。");
    } finally {
      setSendingToInbox(false);
    }
  }

  function handleSelectHistory(entry: QueryHistoryEntry) {
    // Invalidate & cancel any in-flight query so late SSE callbacks cannot clobber history view
    const prevAbort = qaAbortRef.current;
    const prevRunId = qaRunIdRef.current;
    qaRequestSeqRef.current += 1;
    qaAbortRef.current = null;
    qaRunIdRef.current = null;
    prevAbort?.abort();
    if (prevRunId) {
      void cancelRun(prevRunId).catch(() => {});
    }

    setQaCancelling(false);
    setInputText(entry.question);
    setLastQuestion(entry.question);
    setQaResult({
      runId: entry.id,
      question: entry.question,
      coverage: entry.coverage,
      coverageLabel: entry.coverageLabel,
      coverageSummary: entry.coverageSummary,
      answerMarkdown: entry.answerMarkdown,
      sources: entry.sources,
      droppedSourceCount: entry.droppedSourceCount,
      suggestedNextStep: entry.suggestedNextStep,
      elapsedMs: entry.elapsedMs,
    });
    setQaResultVaultRoot(entry.vaultRoot || null);
    setQaError(null);
    setQaCancelMessage(null);
    setSentInboxNotice(null);
    setInboxTransferError(null);
    setQaPhase("success");
  }

  async function handleDeleteHistory(id: string) {
    try {
      await deleteQueryHistoryItem(id);
      setHistoryItems((prev) => prev.filter((item) => item.id !== id));
    } catch (err) {
      setHistoryError(err instanceof Error ? err.message : "刪除查詢紀錄失敗。");
    }
  }

  async function handleOpenPreview(relPath: string) {
    setDrawerOpen(true);
    setDrawerLoading(true);
    setDrawerError(null);
    setDrawerNote(null);
    try {
      const note = await fetchNotePreview(relPath, inputText || lastQuestion);
      setDrawerNote(note);
    } catch (err) {
      setDrawerError(err instanceof Error ? err.message : "無法載入原文。");
    } finally {
      setDrawerLoading(false);
    }
  }

  const filteredInstantResults = (instantData?.results ?? []).filter((item) => {
    if (sourceFilter === "all") return true;
    return item.sourceType === sourceFilter;
  });

  const vaultReady = Boolean(health?.vault.exists);
  const codexReady = Boolean(health?.codex.installed && health?.codex.loggedIn);
  const historyVaultMismatch = Boolean(
    qaResultVaultRoot &&
      health?.vault.path &&
      normalizeVaultCompare(qaResultVaultRoot) !== normalizeVaultCompare(health.vault.path)
  );

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-inner">
          <div className="brand-and-nav">
            <div className="brand">
              <BookOpen size={20} />
              <div>
                <h1>LLM Wiki 本機工作台</h1>
                <span className="subtitle">查找、查詢歷史、Inbox 提案與審核寫回</span>
              </div>
            </div>

            <nav className="main-nav" aria-label="主要入口">
              <button
                type="button"
                className={`nav-tab ${activeTab === "search" ? "active" : ""}`}
                onClick={() => setActiveTab("search")}
              >
                <Search size={15} />
                <span>查找</span>
              </button>
              <button
                type="button"
                className={`nav-tab ${activeTab === "inbox" ? "active" : ""}`}
                onClick={() => setActiveTab("inbox")}
              >
                <Inbox size={15} />
                <span>Inbox</span>
                {inboxPendingCount > 0 && (
                  <span className="nav-count">{inboxPendingCount}</span>
                )}
              </button>
            </nav>
          </div>

          <div className="health-strip">
            {healthLoading ? (
              <span className="status-pill neutral">
                <Loader2 size={13} className="spin" />
                檢查環境中…
              </span>
            ) : (
              <>
                <span className={`status-pill ${vaultReady ? "ok" : "err"}`}>
                  {vaultReady ? <CheckCircle2 size={13} /> : <XCircle size={13} />}
                  Vault：{vaultReady ? "已連線" : "未設定或無效"}
                </span>
                <span
                  className={`status-pill ${health?.vault.hasAgentsMd ? "ok" : "warn"}`}
                >
                  {health?.vault.hasAgentsMd ? (
                    <CheckCircle2 size={13} />
                  ) : (
                    <AlertTriangle size={13} />
                  )}
                  AGENTS.md：{health?.vault.hasAgentsMd ? "已偵測" : "未找到"}
                </span>
                <span className={`status-pill ${codexReady ? "ok" : "err"}`}>
                  {codexReady ? <CheckCircle2 size={13} /> : <XCircle size={13} />}
                  Codex：
                  {codexReady
                    ? `已登入 (${health?.codex.version ?? "CLI"})`
                    : health?.codex.installed
                      ? "未登入"
                      : "未安裝"}
                </span>
              </>
            )}

            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => void refreshHealthAndConfig()}
              title="重新檢查 Vault 與 Codex 狀態"
            >
              <RefreshCw size={14} />
            </button>
            <button
              type="button"
              className={`btn btn-sm ${settingsOpen ? "btn-primary" : "btn-secondary"}`}
              onClick={() => setSettingsOpen((v) => !v)}
            >
              <FolderCog size={14} />
              <span>Vault 設定</span>
            </button>
          </div>
        </div>

        {settingsOpen && (
          <div className="settings-drawer">
            <form className="settings-form" onSubmit={(e) => void handleSaveVault(e)}>
              <label htmlFor="vault-path-input">Obsidian Wiki Vault 本機路徑</label>
              <div className="settings-row">
                <input
                  id="vault-path-input"
                  type="text"
                  value={vaultInput}
                  onChange={(e) => setVaultInput(e.target.value)}
                  placeholder="例如：C:\Users\YourName\OneDrive\文件\LLM Wiki"
                />
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={savingConfig || !vaultInput.trim()}
                >
                  {savingConfig ? "儲存中…" : "儲存並驗證"}
                </button>
              </div>
              <div className="settings-hints">
                <span>
                  本設定僅存於本機 <code>.data/config.json</code>（不納入 Git）。
                </span>
                {health && !health.codex.loggedIn && (
                  <span className="warn-inline">
                    Codex 狀態：{health.codex.statusText}
                  </span>
                )}
              </div>
              {configMsg && (
                <div
                  className={`alert ${
                    configMsg.type === "ok" ? "alert-ok" : "alert-error"
                  }`}
                >
                  {configMsg.text}
                </div>
              )}
            </form>
          </div>
        )}
      </header>

      <main className="main-content">
        {activeTab === "inbox" ? (
          <InboxPage
            vaultReady={vaultReady}
            currentVaultPath={health?.vault.path ?? ""}
            initialSelectId={preferredInboxId}
            onOpenPreview={(relPath) => void handleOpenPreview(relPath)}
            onCountChange={setInboxPendingCount}
          />
        ) : (
          <>
            <section className="search-hero card">
              <form
                className="search-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleInstantSearch();
                }}
              >
                <div className="search-input-wrap">
                  <Search size={18} className="search-icon" />
                  <input
                    type="text"
                    value={inputText}
                    onChange={(e) => setInputText(e.target.value)}
                    placeholder="輸入關鍵字（如公司名、代號、主題）查找原文，或用自然語言向 Wiki 提問…"
                    aria-label="搜尋關鍵字或提問"
                  />
                </div>
                <div className="search-actions">
                  <button
                    type="submit"
                    className="btn btn-secondary"
                    disabled={!vaultReady || instantLoading || !inputText.trim()}
                  >
                    <FileSearch size={16} />
                    <span>{instantLoading ? "搜尋中…" : "關鍵字查找"}</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={
                      !vaultReady || qaPhase === "loading" || !inputText.trim()
                    }
                    onClick={() => void handleAskWiki()}
                  >
                    {qaPhase === "loading" ? (
                      <Loader2 size={16} className="spin" />
                    ) : (
                      <Sparkles size={16} />
                    )}
                    <span>{qaPhase === "loading" ? "詢問中…" : "詢問 Wiki"}</span>
                  </button>
                </div>
              </form>
              <p className="search-caption">
                關鍵字查找即時掃描 <code>wiki/</code>（Markdown）與{" "}
                <code>raw/</code>（CSV／Markdown）；「詢問 Wiki」以唯讀模式串流 Codex CLI
                進度並自動記錄成功查詢歷史。
              </p>
            </section>

            {/* GPT Q&A Result Section */}
            {qaPhase !== "idle" && (
              <section className="card qa-card" aria-live="polite">
                <div className="section-header">
                  <div className="section-title">
                    <Sparkles size={17} />
                    <h2>GPT 綜合問答</h2>
                    {lastQuestion && (
                      <span className="query-echo">「{lastQuestion}」</span>
                    )}
                  </div>
                  {qaPhase === "success" && qaResult && (
                    <span className="elapsed-tag">
                      耗時 {(qaResult.elapsedMs / 1000).toFixed(1)} 秒
                    </span>
                  )}
                </div>

                {qaPhase === "loading" && (
                  <StreamStatus
                    title="Codex CLI 正在以唯讀模式檢索本機 Wiki…"
                    subtitle="即時接收 Codex 檢索步驟，下方可先瀏覽關鍵字即時命中"
                    elapsedSec={qaElapsedSec}
                    events={qaProgress}
                    cancelling={qaCancelling}
                    onCancel={() => void handleCancelQuery()}
                  />
                )}

                {qaPhase === "cancelled" && (
                  <div className="alert alert-warn qa-error">
                    <div className="qa-error-head">
                      <div>
                        <span className="error-code">CANCELLED</span>
                        <strong>{qaCancelMessage || "已取消本次查詢"}</strong>
                      </div>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => void handleAskWiki(lastQuestion)}
                      >
                        <RotateCcw size={14} />
                        <span>重新查詢</span>
                      </button>
                    </div>
                    <p>子行程已中止且本次未寫入查詢歷史，可直接輸入新問題或重試。</p>
                  </div>
                )}

                {qaPhase === "error" && qaError && (
                  <div className="alert alert-error qa-error">
                    <div className="qa-error-head">
                      <div>
                        <span className="error-code">{qaError.code}</span>
                        <strong>查詢未能完成</strong>
                      </div>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => void handleAskWiki(lastQuestion)}
                      >
                        <RotateCcw size={14} />
                        <span>重試查詢</span>
                      </button>
                    </div>
                    <p>{qaError.message}</p>
                    {qaError.details && (
                      <details className="error-details">
                        <summary>檢視詳細錯誤訊息</summary>
                        <pre>{qaError.details}</pre>
                      </details>
                    )}
                  </div>
                )}

                {qaPhase === "success" && qaResult && (
                  <div className="qa-result">
                    {qaResult.historyWarning && (
                      <div className="alert alert-warn" style={{ marginBottom: 12 }}>
                        <strong>查詢歷史提醒：</strong>
                        {qaResult.historyWarning}
                      </div>
                    )}

                    <div className="coverage-banner">
                      <CoverageBadge
                        coverage={qaResult.coverage}
                        label={qaResult.coverageLabel}
                      />
                      <p className="coverage-summary">{qaResult.coverageSummary}</p>
                      {(qaResult.coverage === "raw_only" ||
                        qaResult.coverage === "not_found") && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          style={{ marginLeft: "auto" }}
                          disabled={sendingToInbox}
                          onClick={() => void handleSendQueryToInbox(qaResult)}
                        >
                          <Send size={13} />
                          <span>
                            {sendingToInbox ? "轉入中…" : "一鍵轉入 Inbox 整理"}
                          </span>
                        </button>
                      )}
                    </div>

                    {sentInboxNotice && (
                      <div className="alert alert-ok inbox-transfer-banner">
                        <span>{sentInboxNotice.message}</span>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => {
                            setPreferredInboxId(sentInboxNotice.id);
                            setActiveTab("inbox");
                          }}
                        >
                          <Inbox size={13} />
                          <span>前往 Inbox</span>
                        </button>
                      </div>
                    )}

                    {inboxTransferError && (
                      <div className="alert alert-error inbox-transfer-banner">
                        <span>轉入 Inbox 失敗：{inboxTransferError}</span>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={sendingToInbox}
                          onClick={() => void handleSendQueryToInbox(qaResult)}
                        >
                          <RotateCcw size={13} />
                          <span>重試轉入</span>
                        </button>
                      </div>
                    )}

                    {qaResultVaultRoot && (
                      <div
                        className={`alert ${historyVaultMismatch ? "alert-warn" : "alert-ok"}`}
                        style={{ marginBottom: 12 }}
                      >
                        <strong>歷史紀錄所屬 Vault：</strong>
                        <code>{qaResultVaultRoot}</code>
                        {historyVaultMismatch && (
                          <span>
                            {" "}
                            （與目前設定的 Vault 不同，已停用來源預覽以避免誤開同名筆記；請先切換回原 Vault 後再預覽。）
                          </span>
                        )}
                      </div>
                    )}

                    <article className="markdown-body qa-answer">
                      <ReactMarkdown remarkPlugins={[remarkGfm]}>
                        {qaResult.answerMarkdown}
                      </ReactMarkdown>
                    </article>

                    {qaResult.suggestedNextStep && (
                      <div className="next-step-box">
                        <strong>後續建議：</strong>
                        <span>{qaResult.suggestedNextStep}</span>
                      </div>
                    )}

                    <div className="sources-block">
                      <div className="sources-header">
                        <h3>核驗後的來源檔案（{qaResult.sources.length}）</h3>
                        {qaResult.droppedSourceCount > 0 && (
                          <span className="warn-inline">
                            已過濾 {qaResult.droppedSourceCount} 筆無法於 Vault 驗證的路徑
                          </span>
                        )}
                      </div>

                      {qaResult.sources.length === 0 ? (
                        <p className="muted-text">本次查詢未找到對應的 Vault 檔案。</p>
                      ) : (
                        <div className="source-grid">
                          {qaResult.sources.map((src) => (
                            <div key={src.path} className="source-card">
                              <div className="source-card-top">
                                <SourceTypeBadge type={src.sourceType} />
                                <a
                                  className="obsidian-link"
                                  href={src.obsidianUrl}
                                  title="在 Obsidian 開啟"
                                >
                                  <ExternalLink size={13} />
                                  <span>Obsidian</span>
                                </a>
                              </div>
                              <button
                                type="button"
                                className="source-path-btn"
                                disabled={historyVaultMismatch}
                                title={
                                  historyVaultMismatch
                                    ? "請切換回原 Vault 後再預覽此來源"
                                    : "預覽原文"
                                }
                                onClick={() => void handleOpenPreview(src.path)}
                              >
                                {src.path}
                              </button>
                              <p className="source-reason">{src.reason}</p>
                              {src.excerpt && (
                                <blockquote className="source-excerpt">
                                  {src.excerpt}
                                </blockquote>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </section>
            )}

            {/* Instant Keyword Search Section */}
            {(instantLoading || instantError || instantData) && (
              <section className="card instant-card">
                <div className="section-header">
                  <div className="section-title">
                    <FileSearch size={17} />
                    <h2>本機關鍵字查找</h2>
                    {instantData && (
                      <span className="query-echo">「{instantData.query}」</span>
                    )}
                  </div>
                  {instantData && (
                    <span className="elapsed-tag">
                      掃描 {instantData.scannedFiles} 檔 · {instantData.elapsedMs} ms
                    </span>
                  )}
                </div>

                {instantLoading && (
                  <div className="empty-state">
                    <Loader2 size={18} className="spin" />
                    <span>正在掃描 wiki/ Markdown 與 raw/ CSV…</span>
                  </div>
                )}

                {!instantLoading && instantError && (
                  <div className="alert alert-error">{instantError}</div>
                )}

                {!instantLoading && instantData && (
                  <>
                    <div className="filter-bar">
                      <div className="segmented">
                        <button
                          type="button"
                          className={sourceFilter === "all" ? "active" : ""}
                          onClick={() => setSourceFilter("all")}
                        >
                          全部（{instantData.totalMatches}）
                        </button>
                        <button
                          type="button"
                          className={sourceFilter === "wiki" ? "active" : ""}
                          onClick={() => setSourceFilter("wiki")}
                        >
                          wiki 正式筆記（{instantData.wikiCount}）
                        </button>
                        <button
                          type="button"
                          className={sourceFilter === "raw" ? "active" : ""}
                          onClick={() => setSourceFilter("raw")}
                        >
                          raw 原始資料（{instantData.rawCount}）
                        </button>
                      </div>

                      {instantData.totalMatches > 0 &&
                        instantData.wikiCount === 0 &&
                        instantData.rawCount > 0 && (
                          <span className="badge badge-coverage-raw_only">
                            僅命中 raw 原始資料（本次查詢未找到正式筆記）
                          </span>
                        )}
                    </div>

                    {filteredInstantResults.length === 0 ? (
                      <div className="empty-state">本次查詢未找到符合的檔案。</div>
                    ) : (
                      <ul className="hit-list">
                        {filteredInstantResults.map((hit) => (
                          <li key={hit.path} className="hit-item">
                            <button
                              type="button"
                              className="hit-btn"
                              onClick={() => void handleOpenPreview(hit.path)}
                            >
                              <div className="hit-top">
                                <SourceTypeBadge type={hit.sourceType} />
                                <span className="hit-path">{hit.path}</span>
                                <span className="hit-meta">
                                  {hit.lineNumber ? `第 ${hit.lineNumber} 行` : "檔名命中"} ·{" "}
                                  {hit.matchCount} 處命中
                                </span>
                              </div>
                              {hit.snippet && <p className="hit-snippet">{hit.snippet}</p>}
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </>
                )}
              </section>
            )}

            {/* Query History Section */}
            <section className="card history-card">
              <div className="section-header">
                <div className="section-title">
                  <Clock size={17} />
                  <h2>查詢歷史（{historyItems.length}）</h2>
                </div>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => void refreshHistory()}
                >
                  <RefreshCw size={13} />
                  <span>重新整理</span>
                </button>
              </div>

              {historyError && <div className="alert alert-error">{historyError}</div>}

              {!historyError && historyItems.length === 0 ? (
                <div className="empty-state">
                  尚無已完成的 GPT 查詢紀錄；查詢成功後會自動保存於本機{" "}
                  <code>.data/queries.json</code>。
                </div>
              ) : (
                <ul className="history-list">
                  {historyItems.map((entry) => (
                    <li key={entry.id} className="history-row">
                      <button
                        type="button"
                        className="history-open-btn"
                        onClick={() => handleSelectHistory(entry)}
                      >
                        <div className="history-row-top">
                          <CoverageBadge
                            coverage={entry.coverage}
                            label={entry.coverageLabel}
                          />
                          <strong className="history-question">{entry.question}</strong>
                          <span className="history-meta">
                            {entry.sources.length} 份來源 ·{" "}
                            {new Date(entry.createdAt).toLocaleString("zh-TW")}
                          </span>
                        </div>
                        <p className="history-summary">{entry.coverageSummary}</p>
                      </button>
                      <button
                        type="button"
                        className="btn-icon"
                        onClick={() => void handleDeleteHistory(entry.id)}
                        title="刪除此筆查詢歷史"
                        aria-label="刪除此筆查詢歷史"
                      >
                        <Trash2 size={14} />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </>
        )}
      </main>

      <NotePreviewDrawer
        open={drawerOpen}
        loading={drawerLoading}
        error={drawerError}
        note={drawerNote}
        onClose={() => setDrawerOpen(false)}
      />
    </div>
  );
}

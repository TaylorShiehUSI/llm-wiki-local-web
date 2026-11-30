import { useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { ExternalLink, FileCode2, FileText, Table2, X } from "lucide-react";
import type { NotePreview } from "../types";
import { SourceTypeBadge } from "./SourceBadge";

interface NotePreviewDrawerProps {
  open: boolean;
  loading: boolean;
  error: string | null;
  note: NotePreview | null;
  onClose: () => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function NotePreviewDrawer({
  open,
  loading,
  error,
  note,
  onClose,
}: NotePreviewDrawerProps) {
  const [viewMode, setViewMode] = useState<"formatted" | "raw">("formatted");

  if (!open) return null;

  const isCsv = note?.extension === ".csv" && Boolean(note?.csv);
  const isMd = note?.extension === ".md";

  return (
    <div className="drawer-backdrop" onClick={onClose} role="presentation">
      <aside
        className="drawer-panel"
        onClick={(e) => e.stopPropagation()}
        aria-label="原文預覽"
      >
        <div className="drawer-header">
          <div className="drawer-title-wrap">
            {note && (
              <div className="drawer-meta-row">
                <SourceTypeBadge type={note.sourceType} />
                <span className="meta-pill">{note.extension || "text"}</span>
                <span className="meta-pill">{formatBytes(note.sizeBytes)}</span>
                <span className="meta-pill">共 {note.totalLines} 行</span>
              </div>
            )}
            <h2 className="drawer-title">{note ? note.path : "原文預覽"}</h2>
          </div>
          <div className="drawer-actions">
            {note && (
              <a
                className="btn btn-secondary btn-sm"
                href={note.obsidianUrl}
                title="在 Obsidian 中開啟此檔案"
              >
                <ExternalLink size={14} />
                <span>在 Obsidian 開啟</span>
              </a>
            )}
            <button
              type="button"
              className="btn-icon"
              onClick={onClose}
              aria-label="關閉預覽"
            >
              <X size={18} />
            </button>
          </div>
        </div>

        {note && (isMd || isCsv) && (
          <div className="drawer-toolbar">
            <div className="segmented">
              <button
                type="button"
                className={viewMode === "formatted" ? "active" : ""}
                onClick={() => setViewMode("formatted")}
              >
                {isCsv ? <Table2 size={14} /> : <FileText size={14} />}
                <span>{isCsv ? "表格檢視" : "Markdown 預覽"}</span>
              </button>
              <button
                type="button"
                className={viewMode === "raw" ? "active" : ""}
                onClick={() => setViewMode("raw")}
              >
                <FileCode2 size={14} />
                <span>原始純文字</span>
              </button>
            </div>
            {note.truncated && (
              <span className="warn-inline">
                {note.truncationReason ||
                  `檔案較大，純文字僅顯示前 ${note.shownLines} 行`}
              </span>
            )}
          </div>
        )}

        <div className="drawer-body">
          {loading && <div className="empty-state">正在載入原文…</div>}
          {!loading && error && (
            <div className="alert alert-error">
              <strong>無法載入原文</strong>
              <p>{error}</p>
            </div>
          )}
          {!loading && !error && note && (
            <>
              {isCsv && viewMode === "formatted" && note.csv ? (
                <div className="csv-wrap">
                  <div className="csv-meta">
                    已解析 {note.csv.parsedRows} 筆資料列
                    {note.csv.rows.some((r) => r.matched)
                      ? "（已優先置頂命中列）"
                      : ""}
                    {note.csv.truncated
                      ? `，目前顯示 ${note.csv.rows.length} 列`
                      : ""}
                  </div>
                  {note.csv.truncationReason && (
                    <div className="alert alert-warn csv-truncation-banner">
                      {note.csv.truncationReason}
                    </div>
                  )}
                  <div className="table-scroll">
                    <table className="csv-table">
                      <thead>
                        <tr>
                          <th>#</th>
                          {note.csv.headers.map((h, idx) => (
                            <th key={idx}>{h}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {note.csv.rows.map((row) => (
                          <tr
                            key={row.lineNumber}
                            className={row.matched ? "csv-row-matched" : ""}
                          >
                            <td className="line-num">{row.lineNumber}</td>
                            {row.cells.map((cell, cIdx) => (
                              <td key={cIdx}>{cell}</td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              ) : isMd && viewMode === "formatted" ? (
                <article className="markdown-body">
                  <ReactMarkdown remarkPlugins={[remarkGfm]}>
                    {note.content}
                  </ReactMarkdown>
                </article>
              ) : (
                <pre className="raw-pre">{note.content}</pre>
              )}
            </>
          )}
        </div>
      </aside>
    </div>
  );
}

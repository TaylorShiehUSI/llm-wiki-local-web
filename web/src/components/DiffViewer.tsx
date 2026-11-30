import { useMemo, useState } from "react";
import { diffLines } from "diff";
import { AlertTriangle, FileCode2, FileDiff, RotateCcw } from "lucide-react";
import type { DiffLineEntry, InboxProposal } from "../types";

interface DiffViewerProps {
  proposal: InboxProposal;
  checked: boolean;
  disabled?: boolean;
  editedContent: string;
  onToggleChecked: (checked: boolean) => void;
  onChangeContent: (nextContent: string) => void;
  onResetContent: () => void;
}

function buildClientDiff(baseContent: string, currentContent: string): {
  lines: DiffLineEntry[];
  addedLines: number;
  removedLines: number;
  deletionWarning: boolean;
} {
  const normBase = baseContent.replace(/\r\n/g, "\n");
  const normCurr = currentContent.replace(/\r\n/g, "\n");
  const parts = diffLines(normBase, normCurr);

  const lines: DiffLineEntry[] = [];
  let addedLines = 0;
  let removedLines = 0;
  let oldLine = 1;
  let newLine = 1;

  for (const part of parts) {
    const chunkLines = part.value.split("\n");
    if (chunkLines.length > 0 && chunkLines[chunkLines.length - 1] === "") {
      chunkLines.pop();
    }
    for (const text of chunkLines) {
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
  return { lines, addedLines, removedLines, deletionWarning };
}

export function DiffViewer({
  proposal,
  checked,
  disabled,
  editedContent,
  onToggleChecked,
  onChangeContent,
  onResetContent,
}: DiffViewerProps) {
  const [mode, setMode] = useState<"diff" | "edit">("diff");
  const isEdited = editedContent !== proposal.proposedContent;

  const liveDiff = useMemo(
    () => buildClientDiff(proposal.baseContent, editedContent),
    [proposal.baseContent, editedContent]
  );

  return (
    <div className={`proposal-card ${checked ? "proposal-selected" : "proposal-unselected"}`}>
      <div className="proposal-header">
        <label className="proposal-check-label">
          <input
            type="checkbox"
            checked={checked}
            disabled={disabled}
            onChange={(e) => onToggleChecked(e.target.checked)}
          />
          <span
            className={`badge ${
              proposal.action === "create" ? "badge-coverage-both" : "badge-source-wiki"
            }`}
          >
            {proposal.action === "create" ? "新增筆記" : "修改既有筆記"}
          </span>
          <span className="proposal-path">{proposal.targetPath}</span>
        </label>

        <div className="proposal-stats">
          <span className="diff-stat-add">+{liveDiff.addedLines}</span>
          <span className="diff-stat-remove">-{liveDiff.removedLines}</span>
          {proposal.baseSha256 && (
            <span className="meta-pill" title={`快照 SHA-256: ${proposal.baseSha256}`}>
              快照 {proposal.baseSha256.slice(0, 8)}
            </span>
          )}
          <div className="segmented">
            <button
              type="button"
              className={mode === "diff" ? "active" : ""}
              onClick={() => setMode("diff")}
            >
              <FileDiff size={13} />
              <span>Diff 差異</span>
            </button>
            <button
              type="button"
              className={mode === "edit" ? "active" : ""}
              onClick={() => setMode("edit")}
              disabled={disabled}
            >
              <FileCode2 size={13} />
              <span>微調草稿{isEdited ? " *" : ""}</span>
            </button>
          </div>
        </div>
      </div>

      <div className="proposal-meta">
        <p>
          <strong>修改理由：</strong>
          {proposal.rationale}
        </p>
        {proposal.placementHint && (
          <p>
            <strong>建議位置：</strong>
            {proposal.placementHint}
          </p>
        )}
      </div>

      {liveDiff.deletionWarning && (
        <div className="alert alert-warn proposal-warn">
          <AlertTriangle size={15} />
          <span>
            注意：此提案刪除了原檔超過 20% 的行數（-{liveDiff.removedLines} 行），請逐行確認沒有誤刪原有段落再寫回。
          </span>
        </div>
      )}

      {mode === "diff" ? (
        <div className="diff-table-wrap">
          {liveDiff.lines.length === 0 ? (
            <div className="empty-state">與原檔快照無差異。</div>
          ) : (
            <table className="diff-table">
              <tbody>
                {liveDiff.lines.map((line, idx) => (
                  <tr key={idx} className={`diff-row diff-${line.type}`}>
                    <td className="diff-ln">{line.oldLine ?? ""}</td>
                    <td className="diff-ln">{line.newLine ?? ""}</td>
                    <td className="diff-sign">
                      {line.type === "add" ? "+" : line.type === "remove" ? "-" : " "}
                    </td>
                    <td className="diff-code">{line.text}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      ) : (
        <div className="proposal-editor-wrap">
          <div className="proposal-editor-bar">
            <span className="muted-text">
              修改後的內容會即時更新 Diff，確認寫回時將套用這裡的內容。
            </span>
            {isEdited && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={onResetContent}
              >
                <RotateCcw size={13} />
                <span>復原 AI 原始草稿</span>
              </button>
            )}
          </div>
          <textarea
            className="proposal-textarea"
            value={editedContent}
            onChange={(e) => onChangeContent(e.target.value)}
            rows={16}
            spellCheck={false}
          />
        </div>
      )}
    </div>
  );
}

import { Loader2, Square } from "lucide-react";
import type { StreamProgressEvent } from "../types";

interface StreamStatusProps {
  title: string;
  subtitle: string;
  elapsedSec: number;
  events: StreamProgressEvent[];
  cancelling?: boolean;
  onCancel: () => void;
}

export function StreamStatus({
  title,
  subtitle,
  elapsedSec,
  events,
  cancelling,
  onCancel,
}: StreamStatusProps) {
  const recent = events.slice(-6);

  return (
    <div className="stream-status-box">
      <div className="stream-status-head">
        <div className="stream-status-title">
          <Loader2 size={19} className="spin" />
          <div>
            <strong>{title}</strong>
            <p>{subtitle}（已經過 {elapsedSec} 秒）</p>
          </div>
        </div>
        <button
          type="button"
          className="btn btn-secondary btn-sm btn-cancel"
          disabled={cancelling}
          onClick={onCancel}
        >
          <Square size={12} />
          <span>{cancelling ? "正在取消…" : "取消執行"}</span>
        </button>
      </div>

      {recent.length > 0 && (
        <ul className="stream-steps" aria-label="即時執行進度">
          {recent.map((ev, idx) => (
            <li
              key={`${ev.timestamp}-${idx}`}
              className={idx === recent.length - 1 ? "stream-step-current" : ""}
            >
              <span className="stream-step-tag">{ev.step}</span>
              <span className="stream-step-detail">{ev.detail}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

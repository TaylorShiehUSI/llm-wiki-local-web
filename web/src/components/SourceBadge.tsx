import type { CoverageStatus, SourceType } from "../types";

export function SourceTypeBadge({ type }: { type: SourceType }) {
  const label =
    type === "wiki" ? "wiki 正式筆記" : type === "raw" ? "raw 原始資料" : "其他檔案";
  return <span className={`badge badge-source-${type}`}>{label}</span>;
}

export function CoverageBadge({
  coverage,
  label,
}: {
  coverage: CoverageStatus;
  label?: string;
}) {
  const defaultLabel =
    coverage === "wiki_only"
      ? "本次查詢命中正式筆記"
      : coverage === "raw_only"
        ? "本次查詢僅命中原始資料（未找到個股／主題專文）"
        : coverage === "both"
          ? "本次查詢同時命中正式筆記與原始資料"
          : "本次查詢未找到";
  return (
    <span className={`badge badge-coverage-${coverage}`}>{label || defaultLabel}</span>
  );
}

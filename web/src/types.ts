export type SourceType = "wiki" | "raw" | "other";

export type CoverageStatus = "wiki_only" | "raw_only" | "both" | "not_found";

export interface AppConfig {
  vaultPath: string;
  codexTimeoutMs: number;
}

export interface HealthStatus {
  ok: boolean;
  vault: {
    configured: boolean;
    path: string;
    exists: boolean;
    hasAgentsMd: boolean;
    hasWikiDir: boolean;
    hasRawDir: boolean;
  };
  codex: {
    installed: boolean;
    version: string | null;
    loggedIn: boolean;
    statusText: string;
    resolvedCommand: string | null;
  };
}

export interface InstantSearchMatch {
  path: string;
  name: string;
  sourceType: SourceType;
  extension: string;
  matchedIn: "filename" | "content" | "both";
  lineNumber: number | null;
  snippet: string;
  matchCount: number;
  sizeBytes: number;
  modifiedAt: string;
}

export interface InstantSearchResponse {
  query: string;
  totalMatches: number;
  wikiCount: number;
  rawCount: number;
  scannedFiles: number;
  elapsedMs: number;
  results: InstantSearchMatch[];
}

export interface CsvPreviewData {
  headers: string[];
  rows: Array<{ lineNumber: number; cells: string[]; matched: boolean }>;
  totalRows: number;
  parsedRows: number;
  truncated: boolean;
  streamTruncated: boolean;
  truncationReason?: string;
}

export interface NotePreview {
  path: string;
  name: string;
  sourceType: SourceType;
  extension: string;
  obsidianUrl: string;
  content: string;
  truncated: boolean;
  truncationReason?: string;
  totalLines: number;
  shownLines: number;
  sizeBytes: number;
  readBytes: number;
  modifiedAt: string;
  csv?: CsvPreviewData;
}

export interface VerifiedQuerySource {
  path: string;
  sourceType: SourceType;
  reason: string;
  excerpt: string;
  obsidianUrl: string;
}

export interface QueryResult {
  runId?: string;
  question: string;
  coverage: CoverageStatus;
  coverageLabel: string;
  coverageSummary: string;
  answerMarkdown: string;
  sources: VerifiedQuerySource[];
  droppedSourceCount: number;
  suggestedNextStep: string;
  elapsedMs: number;
  historyWarning?: string;
}

export interface QueryHistoryEntry {
  id: string;
  createdAt: string;
  vaultRoot: string;
  question: string;
  coverage: CoverageStatus;
  coverageLabel: string;
  coverageSummary: string;
  answerMarkdown: string;
  sources: VerifiedQuerySource[];
  droppedSourceCount: number;
  suggestedNextStep: string;
  elapsedMs: number;
}

export interface StreamProgressEvent {
  runId: string;
  step: string;
  detail: string;
  timestamp: string;
}

export interface ApiErrorPayload {
  error: {
    code: string;
    message: string;
    details?: string;
    conflicts?: Array<{ path: string; reason: string }>;
  };
}

// === Commit 02: Inbox, Proposals, Diff & Backup ===

export type InboxStatus =
  | "pending"
  | "analyzing"
  | "draft_ready"
  | "applied"
  | "skipped";

export type ProposalAction = "update" | "create";

export interface VerifiedRelatedNote {
  path: string;
  sourceType: SourceType;
  relevance: string;
  obsidianUrl: string;
}

export interface DiffLineEntry {
  type: "context" | "add" | "remove";
  text: string;
  oldLine: number | null;
  newLine: number | null;
}

export interface ProposalDiffStats {
  addedLines: number;
  removedLines: number;
  baseLineCount: number;
  deletionWarning: boolean;
  unifiedPatch: string;
  lines: DiffLineEntry[];
}

export interface InboxProposal {
  id: string;
  action: ProposalAction;
  targetPath: string;
  rationale: string;
  placementHint: string;
  baseSha256: string | null;
  baseContent: string;
  eol: "\r\n" | "\n";
  hadBom: boolean;
  proposedContent: string;
  diff: ProposalDiffStats;
}

export interface InboxDraft {
  vaultRoot?: string;
  summary: string;
  relatedNotes: VerifiedRelatedNote[];
  proposals: InboxProposal[];
  analyzedAt: string;
  elapsedMs: number;
  extraInstruction?: string;
}

export interface AppliedFileRecord {
  proposalId: string;
  path: string;
  action: ProposalAction;
  beforeSha256: string | null;
  afterSha256: string;
  obsidianUrl: string;
}

export interface InboxItem {
  id: string;
  title: string;
  content: string;
  sourceUrl: string;
  status: InboxStatus;
  createdAt: string;
  updatedAt: string;
  draft: InboxDraft | null;
  lastError: { code: string; message: string; details?: string } | null;
  appliedAt: string | null;
  appliedBackupId: string | null;
  appliedFiles: AppliedFileRecord[];
  restoredAt: string | null;
}

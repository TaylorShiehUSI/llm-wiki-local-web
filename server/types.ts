export type SourceType = "wiki" | "raw" | "other";

export type CoverageStatus = "wiki_only" | "raw_only" | "both" | "not_found";

export type ApiErrorCode =
  | "CONFIG_ERROR"
  | "NOT_LOGGED_IN"
  | "TIMEOUT"
  | "INVALID_OUTPUT"
  | "CODEX_ERROR"
  | "INVALID_PATH"
  | "NOT_FOUND"
  | "BAD_REQUEST"
  | "CONFLICT"
  | "WRITE_FAILED"
  | "STORE_ERROR"
  | "CANCELLED"
  | "ALREADY_FINISHED"
  | "CLEANUP_FAILED"
  | "INTERNAL_ERROR";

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

export interface RawCodexQueryOutput {
  coverage: CoverageStatus;
  coverageSummary: string;
  answerMarkdown: string;
  sources: Array<{
    path: string;
    sourceType: SourceType;
    reason: string;
    excerpt: string;
  }>;
  suggestedNextStep: string;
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

// === Commit 02: Inbox, Proposal Diff, Safe Write-Back & Backup Restore ===

export type InboxStatus =
  | "pending"
  | "analyzing"
  | "draft_ready"
  | "applied"
  | "skipped";

export type ProposalAction = "update" | "create";

export interface RawCodexInboxOutput {
  summary: string;
  relatedNotes: Array<{
    path: string;
    sourceType: SourceType;
    relevance: string;
  }>;
  proposals: Array<{
    action: ProposalAction;
    targetPath: string;
    rationale: string;
    placementHint: string;
    proposedContent: string;
  }>;
}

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
  /** SHA-256 of the exact raw bytes read by the model during analysis (null for create) */
  baseSha256: string | null;
  /** Normalized UTF-8 text of the exact snapshot read by the model ("" for create) */
  baseContent: string;
  /** Preserved line-ending style of original snapshot */
  eol: "\r\n" | "\n";
  /** Whether original snapshot had UTF-8 BOM */
  hadBom: boolean;
  proposedContent: string;
  diff: ProposalDiffStats;
}

export interface InboxDraft {
  /** Canonical realpath of the Vault from which the analysis snapshot was taken */
  vaultRoot: string;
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

export interface BackupFileEntry {
  proposalId: string;
  relativePath: string;
  action: ProposalAction;
  existedBefore: boolean;
  beforeSha256: string | null;
  afterSha256: string | null;
  backupFileName: string | null;
  createdDirs: string[];
}

export interface BackupManifest {
  backupId: string;
  inboxId: string;
  vaultRoot: string;
  createdAt: string;
  restoredAt: string | null;
  files: BackupFileEntry[];
}


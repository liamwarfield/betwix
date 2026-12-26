export type FileCategory =
  | "home"
  | "post"
  | "section"
  | "template"
  | "style"
  | "script";

export interface DocumentMeta {
  title: string | null;
  description: string | null;
  date: string | null; // YYYY-MM-DD
  kind: string | null;
  draft: boolean;
  output: string | null;
}

export interface BlogFileSummary {
  path: string; // repo-relative, e.g. "content/layer-scope.typ"
  slug: string; // e.g. "layer-scope" or "home"
  name: string;
  category: FileCategory;
  meta: DocumentMeta;
  previewUrl: string | null; // e.g. "/layer-scope/"
  wordCount: number;
  mtimeMs: number;
}

export interface BlogDocument {
  path: string;
  slug: string;
  category: FileCategory;
  content: string;
  meta: DocumentMeta;
  previewUrl: string | null;
  wordCount: number;
  mtimeMs: number;
}

export interface GrammarSuggestion {
  kind: "replace" | "remove" | "insert_after";
  text: string;
}

export interface GrammarLint {
  id: string;
  from: number;
  to: number;
  line: number;
  col: number;
  kind: string;
  kindPretty: string;
  severity: "error" | "warning" | "info";
  message: string;
  problemText: string;
  contextBefore: string;
  contextAfter: string;
  suggestions: GrammarSuggestion[];
  source: "harper" | "languagetool";
}

export interface GrammarCheckResponse {
  lints: GrammarLint[];
  durationMs: number;
  engines: string[];
  warning?: string;
}

export type MediaStatus =
  | "in_r2_and_local"
  | "in_r2_only"
  | "local_only"
  | "expected_missing_in_r2"
  | "orphaned_in_r2";

export type MediaKind = "image" | "audio" | "video" | "code" | "data" | "other";

export interface MediaItem {
  id: string;
  postSlug: string;
  groupKey: string; // e.g. "what-music-does-decision-gemini-like/clips" or "layer-scope"
  name: string;
  localPath: string | null; // repo-relative, e.g. "assets/layer-scope/layer-scope.png"
  localSize: number | null;
  r2Key: string | null;
  r2Url: string | null;
  r2Size: number | null;
  r2LastModified: string | null;
  r2Etag: string | null;
  contentType: string;
  mediaKind: MediaKind;
  status: MediaStatus;
  referencedBy: string[]; // repo-relative .typ paths
  referenceKind?: "typst-image" | "typst-asset" | "r2-url" | "r2-clips-json" | "unreferenced";
  verifiedVia: "s3" | "head" | "unverified";
  gitignored: boolean;
}

export interface MediaGroupSummary {
  groupKey: string;
  postSlug: string;
  label: string;
  r2Prefix: string | null;
  total: number;
  inR2: number;
  localOnly: number;
  missingInR2: number;
  orphanedInR2: number;
  totalBytes: number;
}

export interface MediaInventory {
  items: MediaItem[];
  groups: MediaGroupSummary[];
  r2Mode: "s3" | "head_fallback";
  bucket: string;
  publicBaseUrl: string;
  stats: {
    total: number;
    inR2AndLocal: number;
    inR2Only: number;
    localOnly: number;
    expectedMissingInR2: number;
    orphanedInR2: number;
    totalR2Bytes: number;
    totalLocalBytes: number;
  };
  r2Error?: string;
  lastScannedAt: string;
}

export interface TwylaStatus {
  running: boolean;
  port: number;
  state: "starting" | "ready" | "error" | "stopped";
  pagesCount: number | null;
  assetsCount: number | null;
  lastBuildText: string | null;
  errorText: string | null;
  logs: string[];
}

export interface GitFileChange {
  status: string;
  path: string;
}

export interface GitStatusResponse {
  branch: string;
  ahead: number;
  behind: number;
  clean: boolean;
  changes: GitFileChange[];
  diff: string;
  recentCommits: { hash: string; message: string; date: string }[];
}

export interface PublicConfig {
  blogRoot: string;
  twylaBin: string;
  wranglerCmd: string;
  r2AccountId: string;
  r2Bucket: string;
  r2PublicBaseUrl: string;
  hasR2S3Credentials: boolean;
  r2AccessKeyIdPreview: string | null;
  languageToolUrl: string;
}

export interface ConfigUpdatePayload {
  blogRoot?: string;
  twylaBin?: string;
  wranglerCmd?: string;
  r2AccountId?: string;
  r2Bucket?: string;
  r2PublicBaseUrl?: string;
  r2AccessKeyId?: string;
  r2SecretAccessKey?: string;
  clearR2Credentials?: boolean;
  languageToolUrl?: string;
}

export interface CommandResult {
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
}

export interface ThreeWayMergeResult {
  hasConflicts: boolean;
  conflictCount: number;
  cleanIncomingCount: number;
  inlineContent: string;
  autoMergedContent: string;
}

export interface FileWatchEvent {
  type: "file_changed" | "files_list_changed" | "reviews_changed";
  path?: string;
  mtimeMs?: number;
}

export type ReviewItemKind = "comment" | "suggestion";

export type ReviewItemStatus = "open" | "accepted" | "rejected" | "resolved";

export type ReviewSeverity = "high" | "normal" | "low";

export type ReviewCategory =
  | "overall"
  | "structure"
  | "clarity"
  | "factual"
  | "grammar"
  | "spelling"
  | "punctuation"
  | "word-choice"
  | "style"
  | "consistency"
  | "pre-publish"
  | "general"
  | (string & {});

export interface ReviewAnchor {
  /** Exact text in the document to highlight / replace. */
  quote: string;
  /** Optional short text immediately before `quote` to disambiguate duplicate occurrences. */
  before?: string;
  /** Optional short text immediately after `quote` to disambiguate duplicate occurrences. */
  after?: string;
  /** Optional 1-based line number hint to prefer the closest match when `quote` repeats. */
  lineHint?: number;
}

export interface ReviewReply {
  id: string;
  author: string;
  text: string;
  createdAt: string;
}

export interface ReviewItem {
  id: string;
  kind: ReviewItemKind;
  status: ReviewItemStatus;
  author: string;
  title?: string;
  comment: string;
  category?: ReviewCategory;
  severity?: ReviewSeverity;
  /** Text span anchor, or null for document-level ("overall") comments. */
  anchor: ReviewAnchor | null;
  /** For `kind === "suggestion"`: primary replacement text ("" means delete `anchor.quote`). */
  replacement?: string;
  /** For `kind === "suggestion"`: optional alternative replacement choices. */
  alternatives?: string[];
  createdAt: string;
  updatedAt?: string;
  resolvedAt?: string;
  appliedReplacement?: string;
  replies: ReviewReply[];
}

export interface DocumentReviewFile {
  version: 1;
  documentPath: string;
  items: ReviewItem[];
}

export interface ResolvedReviewAnchor {
  from: number;
  to: number;
  line: number;
  endLine: number;
  matchedText: string;
  matchType: "exact" | "whitespace";
  ambiguous: boolean;
  contextBefore: string;
  contextAfter: string;
}

export interface ResolvedReviewItem extends ReviewItem {
  resolvedAnchor: ResolvedReviewAnchor | null;
  outdated: boolean;
}

export interface DocumentReviewsResponse {
  documentPath: string;
  reviewFilePath: string;
  items: ResolvedReviewItem[];
  parseError?: string;
}

export interface DocumentReviewsSummary {
  documentPath: string;
  open: number;
  suggestions: number;
  comments: number;
  high: number;
  resolved: number;
}

export interface CreateReviewItemInput {
  id?: string;
  kind: ReviewItemKind;
  author?: string;
  title?: string;
  comment: string;
  category?: ReviewCategory;
  severity?: ReviewSeverity;
  anchor?: ReviewAnchor | null;
  replacement?: string;
  alternatives?: string[];
}

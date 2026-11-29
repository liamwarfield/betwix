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

export type MergeHunk =
  | { kind: "common"; text: string }
  | {
      kind: "conflict";
      id: number;
      ours: string;
      base: string;
      theirs: string;
    };

export interface ThreeWayMergeResult {
  hasConflicts: boolean;
  conflictCount: number;
  mergedContent: string;
  hunks: MergeHunk[];
  diskDiff: string;
}

export interface FileWatchEvent {
  type: "file_changed" | "files_list_changed";
  path?: string;
  mtimeMs?: number;
}

import type {
  BlogDocument,
  BlogFileSummary,
  CommandResult,
  ConfigUpdatePayload,
  CreateReviewItemInput,
  DocumentReviewsResponse,
  DocumentReviewsSummary,
  GitStatusResponse,
  GrammarCheckResponse,
  MediaInventory,
  PublicConfig,
  ResolvedReviewItem,
  ReviewAnchor,
  ReviewItemStatus,
  ReviewSeverity,
  ThreeWayMergeResult,
  TwylaStatus,
} from "../shared/types";

export class SaveConflictError extends Error {
  disk: BlogDocument;
  constructor(message: string, disk: BlogDocument) {
    super(message);
    this.name = "SaveConflictError";
    this.disk = disk;
  }
}

async function req<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      ...(init?.body ? { "content-type": "application/json" } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error((data as { error?: string }).error || `Request failed (${res.status})`);
  }
  return data as T;
}

export const api = {
  getConfig: () => req<PublicConfig>("/api/config"),
  updateConfig: (patch: ConfigUpdatePayload) =>
    req<PublicConfig>("/api/config", { method: "PUT", body: JSON.stringify(patch) }),

  listFiles: () => req<{ files: BlogFileSummary[] }>("/api/files"),
  readFile: (path: string) =>
    req<BlogDocument>(`/api/file?path=${encodeURIComponent(path)}`),
  saveFile: async (
    path: string,
    content: string,
    opts?: { expectedBaseContent?: string; force?: boolean }
  ): Promise<BlogDocument> => {
    const res = await fetch("/api/file", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        path,
        content,
        expectedBaseContent: opts?.expectedBaseContent,
        force: opts?.force,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 409 && (data as { conflict?: boolean; disk?: BlogDocument }).conflict) {
      const payload = data as { error?: string; disk: BlogDocument };
      throw new SaveConflictError(payload.error || "File modified on disk", payload.disk);
    }
    if (!res.ok) {
      throw new Error((data as { error?: string }).error || `Save failed (${res.status})`);
    }
    return data as BlogDocument;
  },
  mergeFile: (payload: { base: string; ours: string; theirs: string }) =>
    req<ThreeWayMergeResult>("/api/file/merge", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  createPage: (payload: {
    slug: string;
    title: string;
    kind: "post" | "section";
    description?: string;
    draft?: boolean;
    createAssetDir?: boolean;
  }) =>
    req<BlogDocument>("/api/files/create", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  wrapLines: (content: string) =>
    req<{ content: string }>("/api/wrap-lines", {
      method: "POST",
      body: JSON.stringify({ content }),
    }),
  saveImageAsset: async (file: File, postSlug: string) => {
    const form = new FormData();
    form.append("file", file, file.name || "image.png");
    form.append("postSlug", postSlug);
    const res = await fetch("/api/assets/save", {
      method: "POST",
      body: form,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error((data as { error?: string }).error || `Image save failed (${res.status})`);
    }
    return data as {
      ok: boolean;
      localPath: string;
      typstPath: string;
      typstSnippet: string;
      filename: string;
      size: number;
      contentType: string;
    };
  },
  deleteLocalImageAsset: (localPath: string) =>
    req<{ ok: boolean; deleted: boolean; localPath: string }>("/api/assets/local", {
      method: "DELETE",
      body: JSON.stringify({ localPath }),
    }),
  restoreImageAsset: async (file: File, localPath: string) => {
    const form = new FormData();
    form.append("file", file, file.name || "image.png");
    form.append("localPath", localPath);
    const res = await fetch("/api/assets/restore", {
      method: "POST",
      body: form,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error((data as { error?: string }).error || `Image restore failed (${res.status})`);
    }
    return data as { ok: boolean; restored: boolean; localPath: string };
  },

  checkGrammar: (content: string, path?: string) =>
    req<GrammarCheckResponse>("/api/grammar/check", {
      method: "POST",
      body: JSON.stringify({ content, path }),
    }),
  getDictionary: () => req<{ words: string[] }>("/api/grammar/dictionary"),
  addDictionaryWord: (word: string) =>
    req<{ words: string[] }>("/api/grammar/dictionary", {
      method: "POST",
      body: JSON.stringify({ word }),
    }),
  removeDictionaryWord: (word: string) =>
    req<{ words: string[] }>("/api/grammar/dictionary", {
      method: "DELETE",
      body: JSON.stringify({ word }),
    }),
  ignoreLint: (problemText: string, message: string) =>
    req<{ ok: boolean }>("/api/grammar/ignore", {
      method: "POST",
      body: JSON.stringify({ problemText, message }),
    }),

  getReviewSummaries: () =>
    req<{ summaries: DocumentReviewsSummary[] }>("/api/reviews/summary"),
  getDocumentReviews: (path: string) =>
    req<DocumentReviewsResponse>(`/api/reviews?path=${encodeURIComponent(path)}`),
  addReviewItems: (path: string, items: CreateReviewItemInput[]) =>
    req<{
      documentPath: string;
      reviewFilePath: string;
      created: ResolvedReviewItem[];
      outdatedIds: string[];
      ambiguousIds: string[];
      items: ResolvedReviewItem[];
    }>("/api/reviews", {
      method: "POST",
      body: JSON.stringify({ path, items }),
    }),
  updateReviewItem: (
    path: string,
    id: string,
    patch: {
      status?: ReviewItemStatus;
      comment?: string;
      title?: string;
      category?: string;
      severity?: ReviewSeverity;
      replacement?: string;
      alternatives?: string[];
      anchor?: ReviewAnchor | null;
      appliedReplacement?: string;
    }
  ) =>
    req<DocumentReviewsResponse>("/api/reviews/item", {
      method: "PATCH",
      body: JSON.stringify({ path, id, ...patch }),
    }),
  addReviewReply: (path: string, id: string, text: string, author = "Liam") =>
    req<DocumentReviewsResponse>("/api/reviews/reply", {
      method: "POST",
      body: JSON.stringify({ path, id, text, author }),
    }),
  deleteReviewItem: (path: string, id: string) =>
    req<DocumentReviewsResponse>("/api/reviews/item", {
      method: "DELETE",
      body: JSON.stringify({ path, id }),
    }),
  clearResolvedReviews: (path: string) =>
    req<DocumentReviewsResponse>("/api/reviews/clear-resolved", {
      method: "POST",
      body: JSON.stringify({ path }),
    }),

  getMedia: (verifySample = false) =>
    req<MediaInventory>(`/api/media${verifySample ? "?verifySample=1" : ""}`),
  verifyMediaHead: (keys: string[]) =>
    req<{ results: Record<string, { exists: boolean; status: number; size: number | null }> }>(
      "/api/media/verify-head",
      {
        method: "POST",
        body: JSON.stringify({ keys }),
      }
    ),
  uploadMediaToR2: (payload: {
    localPath: string;
    r2Key: string;
    contentType?: string;
    recordInManifest?: boolean;
  }) =>
    req<{ ok: boolean; method: string; r2Url: string; key: string }>("/api/media/upload", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  uploadDirToR2: (payload: { localDir: string; keyPrefix: string; contentType?: string }) =>
    req<{ ok: boolean; stdout: string; stderr: string }>("/api/media/upload-dir", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  deleteMediaFromR2: (keys: string[]) =>
    req<{ ok: boolean; deleted: string[]; method: string }>("/api/media/delete", {
      method: "POST",
      body: JSON.stringify({ keys }),
    }),

  getTwylaStatus: () => req<TwylaStatus>("/api/twyla/status"),
  restartTwyla: () => req<TwylaStatus>("/api/twyla/restart", { method: "POST" }),

  getGitStatus: () => req<GitStatusResponse>("/api/workflow/git"),
  commitAndPush: (message: string, push: boolean) =>
    req<CommandResult>("/api/workflow/commit", {
      method: "POST",
      body: JSON.stringify({ message, push }),
    }),
  pushBlog: () => req<CommandResult>("/api/workflow/push", { method: "POST" }),
  buildBlog: (baseUrl?: string) =>
    req<CommandResult>("/api/workflow/build", {
      method: "POST",
      body: JSON.stringify({ baseUrl }),
    }),
  deployBlog: (target: "staging" | "production" = "production") =>
    req<CommandResult>("/api/workflow/deploy", {
      method: "POST",
      body: JSON.stringify({ target }),
    }),
};

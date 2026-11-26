import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ConfigUpdatePayload, PublicConfig } from "../shared/types";

export interface InternalConfig {
  blogRoot: string;
  twylaBin: string;
  wranglerCmd: string;
  r2AccountId: string;
  r2Bucket: string;
  r2PublicBaseUrl: string;
  r2AccessKeyId: string;
  r2SecretAccessKey: string;
  languageToolUrl: string;
}

const CONFIG_DIR = path.join(os.homedir(), ".config", "betwix");
const CONFIG_PATH = path.join(CONFIG_DIR, "config.json");
const DICT_PATH = path.join(CONFIG_DIR, "dictionary.json");
const IGNORED_PATH = path.join(CONFIG_DIR, "ignored-lints.json");

export const DEFAULT_DICTIONARY_WORDS: string[] = [
  "twyla",
  "typst",
  "lwarfield",
  "incompetech",
  "astrophage",
  "backprop",
  "backprops",
  "backpropagating",
  "unembedding",
  "unembed",
  "jacobian",
  "jacobians",
  "fulgora",
  "siggraph",
  "sidenote",
  "sidenotes",
  "wrangler",
  "cloudflare",
  "vram",
  "llms",
  "llm",
  "swes",
  "swe",
  "slop",
  "mp3s",
  "bibtex",
  "webp",
  "webgl",
  "gpus",
  "qwen",
  "gemma",
  "sonnet",
  "claude",
  "gemini",
  "jev",
  "neuroanatomy",
  "rotoscoping",
  "chiptune",
  "t3code",
  "figcaption",
  "blockquote",
  "submodules",
  "worktrees",
  "worktree",
  "gitignored",
  "jsonl",
  "embeddings",
  "finetuning",
  "mlps",
  "mlp",
  "kv",
  "h100",
  "r2",
  "dnhkng",
  "macleod",
  "willison",
  "factorio",
  "kerbal",
  "raimi",
  "photoshopped",
  "swiftie",
  "noul",
  "gcp",
  "api",
  "cli",
  "url",
  "urls",
  "css",
  "html",
  "json",
  "scss",
  "svg",
  "png",
  "mp3",
  "mp4",
  "gpu",
  "nlp",
  "cdn",
  "http",
  "https",
  "cors",
  "sse",
  "utf",
  "wasm",
  "prs",
  "pr",
  "ml",
  "ai",
];

function detectDefaultWranglerCmd(): string {
  if (process.env.WRANGLER) return process.env.WRANGLER;
  const cachedWrangler = path.join(
    os.homedir(),
    ".npm/_npx/32026684e21afda6/node_modules/wrangler/bin/wrangler.js"
  );
  if (fs.existsSync(cachedWrangler)) {
    return `node ${cachedWrangler}`;
  }
  return "bunx wrangler";
}

function defaultConfig(): InternalConfig {
  return {
    blogRoot: process.env.BETWIX_BLOG_ROOT ?? "/home/liamwarfield/repos/blog",
    twylaBin: process.env.BETWIX_TWYLA_BIN ?? path.join(os.homedir(), ".cargo/bin/twyla"),
    wranglerCmd: detectDefaultWranglerCmd(),
    r2AccountId: process.env.R2_ACCOUNT_ID ?? "a88ef7c4e5c5931b0dc75866d18cd647",
    r2Bucket: process.env.R2_BUCKET ?? "blog-media",
    r2PublicBaseUrl: process.env.R2_PUBLIC_BASE_URL ?? "https://blog.lwarfield.dev/media/",
    r2AccessKeyId: process.env.R2_ACCESS_KEY_ID ?? "",
    r2SecretAccessKey: process.env.R2_SECRET_ACCESS_KEY ?? "",
    languageToolUrl: process.env.LANGUAGETOOL_URL ?? "",
  };
}

function ensureConfigDir(): void {
  if (!fs.existsSync(CONFIG_DIR)) {
    fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  }
}

export function loadConfig(): InternalConfig {
  const base = defaultConfig();
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")) as Partial<InternalConfig>;
      return {
        ...base,
        ...parsed,
        r2PublicBaseUrl: (parsed.r2PublicBaseUrl ?? base.r2PublicBaseUrl).replace(/\/?$/, "/"),
      };
    }
  } catch {
    // Fall back to defaults on corrupted config
  }
  return base;
}

export function saveConfig(patch: ConfigUpdatePayload): InternalConfig {
  ensureConfigDir();
  const current = loadConfig();
  const next: InternalConfig = { ...current };

  if (patch.blogRoot !== undefined) next.blogRoot = patch.blogRoot.trim();
  if (patch.twylaBin !== undefined) next.twylaBin = patch.twylaBin.trim();
  if (patch.wranglerCmd !== undefined) next.wranglerCmd = patch.wranglerCmd.trim();
  if (patch.r2AccountId !== undefined) next.r2AccountId = patch.r2AccountId.trim();
  if (patch.r2Bucket !== undefined) next.r2Bucket = patch.r2Bucket.trim();
  if (patch.r2PublicBaseUrl !== undefined) {
    next.r2PublicBaseUrl = patch.r2PublicBaseUrl.trim().replace(/\/?$/, "/");
  }
  if (patch.languageToolUrl !== undefined) {
    next.languageToolUrl = patch.languageToolUrl.trim();
  }
  if (patch.clearR2Credentials) {
    next.r2AccessKeyId = "";
    next.r2SecretAccessKey = "";
  } else {
    if (patch.r2AccessKeyId !== undefined && patch.r2AccessKeyId.trim() !== "") {
      next.r2AccessKeyId = patch.r2AccessKeyId.trim();
    }
    if (patch.r2SecretAccessKey !== undefined && patch.r2SecretAccessKey.trim() !== "") {
      next.r2SecretAccessKey = patch.r2SecretAccessKey.trim();
    }
  }

  fs.writeFileSync(CONFIG_PATH, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
  return next;
}

export function toPublicConfig(cfg: InternalConfig): PublicConfig {
  const hasCreds = Boolean(cfg.r2AccessKeyId && cfg.r2SecretAccessKey);
  const preview =
    cfg.r2AccessKeyId.length > 8
      ? `${cfg.r2AccessKeyId.slice(0, 4)}…${cfg.r2AccessKeyId.slice(-4)}`
      : cfg.r2AccessKeyId
        ? "••••"
        : null;
  return {
    blogRoot: cfg.blogRoot,
    twylaBin: cfg.twylaBin,
    wranglerCmd: cfg.wranglerCmd,
    r2AccountId: cfg.r2AccountId,
    r2Bucket: cfg.r2Bucket,
    r2PublicBaseUrl: cfg.r2PublicBaseUrl,
    hasR2S3Credentials: hasCreds,
    r2AccessKeyIdPreview: preview,
    languageToolUrl: cfg.languageToolUrl,
  };
}

export function loadPersonalDictionary(): string[] {
  try {
    if (fs.existsSync(DICT_PATH)) {
      const data = JSON.parse(fs.readFileSync(DICT_PATH, "utf8"));
      if (Array.isArray(data)) {
        return Array.from(new Set(data.map((w) => String(w).trim()).filter(Boolean))).sort();
      }
    }
  } catch {
    // ignore
  }
  return [...DEFAULT_DICTIONARY_WORDS].sort();
}

export function savePersonalDictionary(words: string[]): string[] {
  ensureConfigDir();
  const clean = Array.from(new Set(words.map((w) => w.trim()).filter(Boolean))).sort();
  fs.writeFileSync(DICT_PATH, JSON.stringify(clean, null, 2) + "\n", "utf8");
  return clean;
}

export function loadIgnoredLintKeys(): string[] {
  try {
    if (fs.existsSync(IGNORED_PATH)) {
      const data = JSON.parse(fs.readFileSync(IGNORED_PATH, "utf8"));
      if (Array.isArray(data)) return data.map(String);
    }
  } catch {
    // ignore
  }
  return [];
}

export function saveIgnoredLintKeys(keys: string[]): string[] {
  ensureConfigDir();
  const unique = Array.from(new Set(keys));
  fs.writeFileSync(IGNORED_PATH, JSON.stringify(unique, null, 2) + "\n", "utf8");
  return unique;
}

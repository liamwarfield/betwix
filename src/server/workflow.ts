import fs from "node:fs";
import path from "node:path";
import type { CommandResult, GitFileChange, GitStatusResponse } from "../shared/types";
import type { InternalConfig } from "./config";
import { splitShellCommand } from "./r2";
import { removeStaleRssFeed, writeRssFeed } from "./rss";

interface ExecOptions {
  extraEnv?: Record<string, string>;
  timeoutMs?: number;
}

const NON_INTERACTIVE_GIT_ENV: Record<string, string> = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes -o ConnectTimeout=15",
  SSH_ASKPASS_REQUIRE: "never",
};

async function execCmd(
  cmd: string[],
  cwd: string,
  opts?: ExecOptions
): Promise<CommandResult> {
  const start = performance.now();
  const timeoutMs = opts?.timeoutMs ?? 60_000;
  const proc = Bun.spawn(cmd, {
    cwd,
    env: { ...process.env, ...opts?.extraEnv },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {
      // ignore
    }
  }, timeoutMs);

  try {
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    const exitCode = await proc.exited;
    const timeoutNote = timedOut
      ? `\nCommand timed out after ${Math.round(timeoutMs / 1000)}s.`
      : "";
    return {
      ok: !timedOut && exitCode === 0,
      exitCode: timedOut ? 124 : exitCode,
      stdout,
      stderr: `${stderr}${timeoutNote}`.trim(),
      durationMs: Math.round(performance.now() - start),
    };
  } finally {
    clearTimeout(timer);
  }
}

function addSshFailureHint(stderr: string): string {
  if (/permission denied \(publickey\)|could not read from remote repository|passphrase|agent refused|host key verification failed/i.test(stderr)) {
    return `${stderr}\n\nHint: Git SSH authentication failed. If your SSH key is passphrase-protected, unlock it in ssh-agent first (e.g. run \`ssh-add\` in a terminal) and retry Push.`;
  }
  return stderr;
}

export async function getGitStatus(cfg: InternalConfig): Promise<GitStatusResponse> {
  const [branchRes, statusRes, diffRes, logRes] = await Promise.all([
    execCmd(["git", "rev-parse", "--abbrev-ref", "HEAD"], cfg.blogRoot, {
      extraEnv: NON_INTERACTIVE_GIT_ENV,
    }),
    execCmd(["git", "status", "--porcelain=v1", "-b"], cfg.blogRoot, {
      extraEnv: NON_INTERACTIVE_GIT_ENV,
    }),
    execCmd(["git", "diff", "--stat", "-p", "--no-color"], cfg.blogRoot, {
      extraEnv: NON_INTERACTIVE_GIT_ENV,
    }),
    execCmd(["git", "log", "-n", "8", "--pretty=format:%h\t%s\t%cr"], cfg.blogRoot, {
      extraEnv: NON_INTERACTIVE_GIT_ENV,
    }),
  ]);

  if (!statusRes.ok) {
    throw new Error(statusRes.stderr || `git status failed (exit ${statusRes.exitCode})`);
  }

  const branch = branchRes.stdout.trim() || "main";
  let ahead = 0;
  let behind = 0;
  const changes: GitFileChange[] = [];

  const statusLines = statusRes.stdout.split("\n").filter(Boolean);
  for (const line of statusLines) {
    if (line.startsWith("##")) {
      const aheadMatch = /ahead (\d+)/.exec(line);
      const behindMatch = /behind (\d+)/.exec(line);
      if (aheadMatch) ahead = Number(aheadMatch[1]);
      if (behindMatch) behind = Number(behindMatch[1]);
      continue;
    }
    const status = line.slice(0, 2).trim() || "?";
    const filePath = line.slice(3).trim();
    const isBetwixMeta =
      filePath === ".betwix" ||
      filePath.startsWith(".betwix/") ||
      filePath.includes("/.betwix/") ||
      filePath.endsWith("/.betwix");
    if (filePath && !isBetwixMeta) {
      changes.push({ status, path: filePath });
    }
  }

  const recentCommits = logRes.stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [hash, message, date] = line.split("\t");
      return { hash: hash ?? "", message: message ?? "", date: date ?? "" };
    });

  return {
    branch,
    ahead,
    behind,
    clean: changes.length === 0,
    changes,
    diff: diffRes.stdout.slice(0, 60_000),
    recentCommits,
  };
}

export async function pushBlog(cfg: InternalConfig): Promise<CommandResult> {
  const push = await execCmd(["git", "push"], cfg.blogRoot, {
    extraEnv: NON_INTERACTIVE_GIT_ENV,
    timeoutMs: 45_000,
  });
  if (!push.ok) {
    return {
      ...push,
      stderr: addSshFailureHint(push.stderr || push.stdout || "git push failed"),
    };
  }
  return push;
}

export async function commitAndPushBlog(
  cfg: InternalConfig,
  opts: { message: string; push?: boolean }
): Promise<CommandResult> {
  const msg = opts.message.trim();
  if (!msg) {
    return {
      ok: false,
      exitCode: 1,
      stdout: "",
      stderr: "Commit message cannot be empty",
      durationMs: 0,
    };
  }
  const add = await execCmd(["git", "add", "-A"], cfg.blogRoot, {
    extraEnv: NON_INTERACTIVE_GIT_ENV,
  });
  if (!add.ok) return add;

  // Never stage local Betwix review sidecars (works whether .betwix/ is gitignored or not,
  // and on repos with or without an initial commit).
  const hasHead = await execCmd(["git", "rev-parse", "--verify", "HEAD"], cfg.blogRoot, {
    extraEnv: NON_INTERACTIVE_GIT_ENV,
  });
  const unstageBetwix = hasHead.ok
    ? await execCmd(["git", "reset", "-q", "--", ".betwix"], cfg.blogRoot, {
        extraEnv: NON_INTERACTIVE_GIT_ENV,
      })
    : await execCmd(
        ["git", "rm", "-r", "--cached", "--quiet", "--ignore-unmatch", "--", ".betwix"],
        cfg.blogRoot,
        { extraEnv: NON_INTERACTIVE_GIT_ENV }
      );
  if (!unstageBetwix.ok) return unstageBetwix;

  const commit = await execCmd(["git", "commit", "-m", msg], cfg.blogRoot, {
    extraEnv: NON_INTERACTIVE_GIT_ENV,
  });
  if (!commit.ok) return commit;

  if (opts.push) {
    const push = await pushBlog(cfg);
    return {
      ok: push.ok,
      exitCode: push.exitCode,
      stdout: [commit.stdout, push.stdout].filter(Boolean).join("\n"),
      stderr: [
        commit.stderr,
        push.ok
          ? push.stderr
          : `Commit succeeded locally, but git push failed:\n${push.stderr}`,
      ]
        .filter(Boolean)
        .join("\n"),
      durationMs: add.durationMs + commit.durationMs + push.durationMs,
    };
  }

  return commit;
}

export async function runTwylaBuild(
  cfg: InternalConfig,
  baseUrl?: string
): Promise<CommandResult> {
  const args = [cfg.twylaBin, "build", "--root", cfg.blogRoot];
  if (baseUrl) {
    args.push("--base-url", baseUrl);
  }
  return execCmd(args, cfg.blogRoot, { timeoutMs: 60_000 });
}

export type DeployTarget = "staging" | "production";

/**
 * Guard against accidentally deploying the staging worker with the production
 * custom domain attached (which both disables workers.dev and hijacks prod).
 */
function checkStagingWranglerSafety(blogRoot: string): string | null {
  const wranglerPath = path.join(blogRoot, "wrangler.jsonc");
  if (!fs.existsSync(wranglerPath)) return null;
  try {
    const raw = fs.readFileSync(wranglerPath, "utf8");
    const envIdx = raw.indexOf('"env"');
    const topLevel = envIdx === -1 ? raw : raw.slice(0, envIdx);
    if (/"routes"\s*:\s*\[[\s\S]*?blog\.lwarfield\.dev/.test(topLevel)) {
      return (
        'Refusing staging deploy: top-level wrangler.jsonc still binds "blog.lwarfield.dev" in "routes", ' +
        'which disables workers.dev ("There is nothing here yet") and overrides production. ' +
        'Remove top-level "routes" and set "workers_dev": true in wrangler.jsonc.'
      );
    }
  } catch {
    // ignore parse failure
  }
  return null;
}

export async function runBlogDeploy(
  cfg: InternalConfig,
  target: DeployTarget = "production"
): Promise<CommandResult> {
  const isProd = target === "production";
  if (!isProd) {
    const safetyErr = checkStagingWranglerSafety(cfg.blogRoot);
    if (safetyErr) {
      return {
        ok: false,
        exitCode: 1,
        stdout: "",
        stderr: safetyErr,
        durationMs: 0,
      };
    }
  }

  const baseUrl = isProd
    ? "https://blog.lwarfield.dev"
    : "https://round-rice-d424.liam-warfield.workers.dev";
  removeStaleRssFeed(cfg);
  const build = await runTwylaBuild(cfg, baseUrl);
  if (!build.ok) {
    return {
      ...build,
      stderr: `twyla build failed before ${target} deploy:\n${build.stderr}`,
    };
  }
  const rssLog = isProd ? `\n=== rss feed ===\n${writeRssFeed(cfg, baseUrl)}` : "";
  const wranglerParts = splitShellCommand(cfg.wranglerCmd);
  const deployArgs = isProd
    ? [...wranglerParts, "deploy", "--env", "production"]
    : [...wranglerParts, "deploy", "--env="];
  const deploy = await execCmd(deployArgs, cfg.blogRoot, { timeoutMs: 120_000 });
  const label = isProd
    ? "wrangler deploy --env production"
    : 'wrangler deploy --env="" (staging: round-rice-d424)';
  return {
    ok: deploy.ok,
    exitCode: deploy.exitCode,
    stdout: `=== twyla build --base-url ${baseUrl} ===\n${build.stdout}${rssLog}\n=== ${label} ===\n${deploy.stdout}`,
    stderr: [build.stderr, deploy.stderr].filter(Boolean).join("\n"),
    durationMs: build.durationMs + deploy.durationMs,
  };
}

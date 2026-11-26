import type { CommandResult, GitFileChange, GitStatusResponse } from "../shared/types";
import type { InternalConfig } from "./config";
import { splitShellCommand } from "./r2";

async function execCmd(
  cmd: string[],
  cwd: string,
  extraEnv?: Record<string, string>
): Promise<CommandResult> {
  const start = performance.now();
  const proc = Bun.spawn(cmd, {
    cwd,
    env: { ...process.env, ...extraEnv },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const exitCode = await proc.exited;
  return {
    ok: exitCode === 0,
    exitCode,
    stdout,
    stderr,
    durationMs: Math.round(performance.now() - start),
  };
}

export async function getGitStatus(cfg: InternalConfig): Promise<GitStatusResponse> {
  const [branchRes, statusRes, diffRes, logRes] = await Promise.all([
    execCmd(["git", "rev-parse", "--abbrev-ref", "HEAD"], cfg.blogRoot),
    execCmd(["git", "status", "--porcelain=v1", "-b"], cfg.blogRoot),
    execCmd(["git", "diff", "--stat", "-p", "--no-color"], cfg.blogRoot),
    execCmd(["git", "log", "-n", "8", "--pretty=format:%h\t%s\t%cr"], cfg.blogRoot),
  ]);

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
    if (filePath) changes.push({ status, path: filePath });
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
  const add = await execCmd(["git", "add", "-A"], cfg.blogRoot);
  if (!add.ok) return add;

  const commit = await execCmd(["git", "commit", "-m", msg], cfg.blogRoot);
  if (!commit.ok) return commit;

  if (opts.push) {
    const push = await execCmd(["git", "push"], cfg.blogRoot);
    return {
      ok: push.ok,
      exitCode: push.exitCode,
      stdout: [commit.stdout, push.stdout].filter(Boolean).join("\n"),
      stderr: [commit.stderr, push.stderr].filter(Boolean).join("\n"),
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
  return execCmd(args, cfg.blogRoot);
}

export type DeployTarget = "staging" | "production";

export async function runBlogDeploy(
  cfg: InternalConfig,
  target: DeployTarget = "production"
): Promise<CommandResult> {
  const isProd = target === "production";
  const baseUrl = isProd
    ? "https://blog.lwarfield.dev"
    : "https://round-rice-d424.liam-warfield.workers.dev";
  const build = await runTwylaBuild(cfg, baseUrl);
  if (!build.ok) {
    return {
      ...build,
      stderr: `twyla build failed before ${target} deploy:\n${build.stderr}`,
    };
  }
  const wranglerParts = splitShellCommand(cfg.wranglerCmd);
  const deployArgs = isProd
    ? [...wranglerParts, "deploy", "--env", "production"]
    : [...wranglerParts, "deploy"];
  const deploy = await execCmd(deployArgs, cfg.blogRoot);
  const label = isProd ? "wrangler deploy --env production" : "wrangler deploy (staging: round-rice-d424)";
  return {
    ok: deploy.ok,
    exitCode: deploy.exitCode,
    stdout: `=== twyla build --base-url ${baseUrl} ===\n${build.stdout}\n=== ${label} ===\n${deploy.stdout}`,
    stderr: [build.stderr, deploy.stderr].filter(Boolean).join("\n"),
    durationMs: build.durationMs + deploy.durationMs,
  };
}

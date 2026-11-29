import React, { useEffect, useState } from "react";
import {
  AlertTriangle,
  ExternalLink,
  FlaskConical,
  GitBranch,
  Hammer,
  RefreshCw,
  Rocket,
  UploadCloud,
  X,
} from "lucide-react";
import type { CommandResult, GitStatusResponse } from "../../shared/types";
import { api } from "../api";

interface WorkflowModalProps {
  onClose: () => void;
  onToast: (msg: string) => void;
}

export const WorkflowModal: React.FC<WorkflowModalProps> = ({ onClose, onToast }) => {
  const [git, setGit] = useState<GitStatusResponse | null>(null);
  const [loadingGit, setLoadingGit] = useState(false);
  const [gitError, setGitError] = useState<string | null>(null);
  const [commitMsg, setCommitMsg] = useState("");
  const [pushAfter, setPushAfter] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [cmdResult, setCmdResult] = useState<CommandResult | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const loadGit = async () => {
    setLoadingGit(true);
    setGitError(null);
    try {
      setGit(await api.getGitStatus());
    } catch (err) {
      setGitError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingGit(false);
    }
  };

  useEffect(() => {
    void loadGit();
  }, []);

  const handleCommit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy("commit");
    setCmdResult(null);
    setActionError(null);
    try {
      const res = await api.commitAndPush(commitMsg, pushAfter);
      setCmdResult(res);
      if (res.ok) {
        setCommitMsg("");
        onToast(pushAfter ? "Committed and pushed to main" : "Committed to main");
      } else {
        onToast(pushAfter ? "Commit/push failed — see error output" : "Commit failed — see error output");
      }
      // Refresh git status even if push failed (commit may have succeeded locally)
      void loadGit();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setActionError(`Commit failed: ${msg}`);
      onToast(`Commit failed: ${msg}`);
    } finally {
      setBusy(null);
    }
  };

  const handlePush = async () => {
    setBusy("push");
    setCmdResult(null);
    setActionError(null);
    try {
      const res = await api.pushBlog();
      setCmdResult(res);
      if (res.ok) {
        onToast("Pushed to origin");
        void loadGit();
      } else {
        onToast("git push failed — see error output");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setActionError(`git push failed: ${msg}`);
      onToast(`git push failed: ${msg}`);
    } finally {
      setBusy(null);
    }
  };

  const handleBuild = async () => {
    setBusy("build");
    setCmdResult(null);
    setActionError(null);
    try {
      const res = await api.buildBlog();
      setCmdResult(res);
      if (res.ok) {
        onToast(`twyla build succeeded in ${res.durationMs}ms`);
      } else {
        onToast("twyla build failed — see error output");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setActionError(`Build failed: ${msg}`);
      onToast(`Build failed: ${msg}`);
    } finally {
      setBusy(null);
    }
  };

  const handleDeploy = async (target: "staging" | "production") => {
    const promptMsg =
      target === "staging"
        ? "Build with --base-url https://round-rice-d424.liam-warfield.workers.dev and deploy to your staging worker (round-rice-d424)?"
        : "Build with --base-url https://blog.lwarfield.dev and deploy to production (wrangler deploy --env production)?";
    if (!confirm(promptMsg)) {
      return;
    }
    setBusy(`deploy:${target}`);
    setCmdResult(null);
    setActionError(null);
    try {
      const res = await api.deployBlog(target);
      setCmdResult(res);
      if (res.ok) {
        onToast(
          target === "staging"
            ? "Deployed to staging (round-rice-d424.liam-warfield.workers.dev)!"
            : "Deployed to production (blog.lwarfield.dev)!"
        );
      } else {
        onToast(`${target} deploy failed — see error output`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setActionError(`${target} deploy failed: ${msg}`);
      onToast(`${target} deploy failed: ${msg}`);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" style={{ width: 700 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <GitBranch size={16} />
            <h3>Git, Build &amp; Deploy Workflow</h3>
            {git && <span className="status-pill info">{git.branch}</span>}
            {git && git.ahead > 0 && (
              <span className="status-pill warn">{git.ahead} ahead</span>
            )}
          </div>
          <div style={{ display: "flex", gap: 6 }}>
            <button className="btn btn-sm btn-ghost" onClick={loadGit} disabled={loadingGit}>
              <RefreshCw size={12} />
            </button>
            <button className="btn btn-ghost btn-icon" onClick={onClose}>
              <X size={15} />
            </button>
          </div>
        </div>

        <div className="modal-body">
          {/* Quick Build & Deploy Actions */}
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <button className="btn" onClick={handleBuild} disabled={busy !== null}>
              <Hammer size={13} />
              {busy === "build" ? "Building…" : "Run twyla build"}
            </button>
            <button
              className="btn"
              onClick={() => handleDeploy("staging")}
              disabled={busy !== null}
              title='twyla build + wrangler deploy --env="" (round-rice-d424)'
            >
              <FlaskConical size={13} />
              {busy === "deploy:staging" ? "Deploying Staging…" : "Deploy Staging (round-rice-d424)"}
            </button>
            <button
              className="btn btn-primary"
              onClick={() => handleDeploy("production")}
              disabled={busy !== null}
              title="twyla build + wrangler deploy --env production (lwarfield-blog)"
            >
              <Rocket size={13} />
              {busy === "deploy:production" ? "Deploying Prod…" : "Deploy Prod (blog.lwarfield.dev)"}
            </button>
            {git && git.ahead > 0 && (
              <button
                className="btn"
                onClick={handlePush}
                disabled={busy !== null}
                title="Push unpushed local commits to origin"
              >
                <UploadCloud size={13} />
                {busy === "push" ? "Pushing…" : `Push (${git.ahead})`}
              </button>
            )}
          </div>

          <div style={{ display: "flex", gap: 14, fontSize: 11.5, color: "var(--muted)" }}>
            <a
              href="https://round-rice-d424.liam-warfield.workers.dev/"
              target="_blank"
              rel="noreferrer"
              style={{
                color: "var(--accent)",
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                textDecoration: "none",
              }}
            >
              Staging worker <ExternalLink size={11} />
            </a>
            <a
              href="https://blog.lwarfield.dev/"
              target="_blank"
              rel="noreferrer"
              style={{
                color: "var(--accent)",
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                textDecoration: "none",
              }}
            >
              Production site <ExternalLink size={11} />
            </a>
          </div>

          {/* Errors & Command Output — pinned right at the top so they are never missed */}
          {gitError && (
            <div className="callout err" style={{ display: "flex", gap: 8 }}>
              <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
              <div>
                <strong>Git status error:</strong> {gitError}
              </div>
            </div>
          )}

          {actionError && (
            <div className="callout err" style={{ display: "flex", gap: 8 }}>
              <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
              <div style={{ whiteSpace: "pre-wrap" }}>{actionError}</div>
            </div>
          )}

          {cmdResult && (
            <div className={`callout ${cmdResult.ok ? "ok" : "err"}`}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <strong>
                  {cmdResult.ok
                    ? "Command succeeded"
                    : `Command failed (exit ${cmdResult.exitCode})`}{" "}
                  · {cmdResult.durationMs}ms
                </strong>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={() => setCmdResult(null)}
                >
                  Dismiss
                </button>
              </div>
              <pre className="code-block" style={{ marginTop: 8 }}>
                {[cmdResult.stderr, cmdResult.stdout].filter(Boolean).join("\n\n") || "(no output)"}
              </pre>
            </div>
          )}

          {/* Git Status */}
          <div className="field">
            <label>
              Working Tree ({git ? (git.clean ? "clean" : `${git.changes.length} changed`) : "…"})
            </label>
            {git && git.changes.length > 0 ? (
              <pre className="code-block" style={{ maxHeight: 130 }}>
                {git.changes.map((c) => `${c.status.padEnd(2)} ${c.path}`).join("\n")}
              </pre>
            ) : (
              <div className="callout ok">
                Working tree is clean on {git?.branch ?? "main"}
                {git && git.ahead > 0 ? ` (${git.ahead} unpushed commit${git.ahead === 1 ? "" : "s"}).` : "."}
              </div>
            )}
          </div>

          {git && !git.clean && (
            <form onSubmit={handleCommit} style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <div className="field">
                <label>Commit to {git.branch} (per AGENTS.md)</label>
                <input
                  className="input"
                  required
                  placeholder="Describe your edit…"
                  value={commitMsg}
                  onChange={(e) => setCommitMsg(e.target.value)}
                />
              </div>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                <label style={{ display: "flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={pushAfter}
                    onChange={(e) => setPushAfter(e.target.checked)}
                  />
                  <span>Push to origin after commit</span>
                </label>
                <button className="btn btn-primary" type="submit" disabled={busy !== null}>
                  <UploadCloud size={13} />
                  {busy === "commit" ? "Committing…" : pushAfter ? "Commit & Push" : "Commit"}
                </button>
              </div>
            </form>
          )}

          {git?.diff && (
            <details>
              <summary style={{ cursor: "pointer", fontSize: 12, color: "var(--ink-2)" }}>
                View unstaged diff
              </summary>
              <pre className="code-block" style={{ marginTop: 6 }}>
                {git.diff}
              </pre>
            </details>
          )}

          {git && git.recentCommits.length > 0 && (
            <div className="field">
              <label>Recent Commits</label>
              <div
                style={{
                  fontSize: 11.5,
                  color: "var(--ink-2)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 4,
                }}
              >
                {git.recentCommits.map((c) => (
                  <div key={c.hash} style={{ display: "flex", gap: 8 }}>
                    <code style={{ color: "var(--accent)" }}>{c.hash}</code>
                    <span
                      style={{
                        flex: 1,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {c.message}
                    </span>
                    <span style={{ color: "var(--muted)", flexShrink: 0 }}>{c.date}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

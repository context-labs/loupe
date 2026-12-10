import { spawn, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildChatSystemPrompt,
  buildChatUserPrompt,
  buildFixFindingsUserPrompt,
  buildFixSystemPrompt,
  buildFixUserPrompt,
  checkPrOpen,
  fetchPullContext,
  formatDismissalMarker,
  formatModelDisplay,
  formatModelList,
  getSelfLogin,
  isBotLogin,
  isSameActor,
  listLoupeThreads,
  listOpenLoupeFindings,
  makeOctokit,
  parseTrustedDismissalReply,
  postIssueComment,
  removeDiffFile,
  replyToReviewComment,
  resolveReviewThread,
  updateIssueComment,
  updateReviewComment,
  writeDiffFile,
  type LoupeThread,
  type OpenLoupeFinding,
  type PullRef,
  type ReviewResult,
  type ThreadPromptContext,
} from "@loupe/core";
import { resolveCredentials } from "@loupe/credentials";
import {
  getHarness,
  HarnessError,
  whipApiKeyEnvs,
  type HarnessTraceEvent,
} from "@loupe/harness";
import type { Logger } from "@loupe/logger";
import type { Octokit } from "@octokit/rest";
import { z } from "zod";

import type { Config } from "./config";
import {
  CombinedSummaryPublicationError,
  runReviews,
  skipReasonText,
  type ReviewerOutcome,
} from "./orchestrate";
import { loadReviewers } from "./reviewers";
import { summarizeTrace } from "./trace";

const MENTION = /@loupe\b/i;

type ReplySink = {
  readonly post: (body: string) => Promise<number>;
  readonly update: (commentId: number, body: string) => Promise<void>;
};

function makeReplySink(
  octokit: Octokit,
  ref: PullRef,
  replyRootCommentId?: number,
): ReplySink {
  if (
    replyRootCommentId !== undefined &&
    typeof octokit.pulls?.createReplyForReviewComment === "function"
  ) {
    return {
      post: (body) =>
        replyToReviewComment(octokit, ref, replyRootCommentId, body),
      update: async (commentId, body) => {
        if (typeof octokit.pulls?.updateReviewComment === "function") {
          await updateReviewComment(octokit, ref, commentId, body);
        } else {
          await replyToReviewComment(octokit, ref, replyRootCommentId, body);
        }
      },
    };
  }
  return {
    post: (body) => postIssueComment(octokit, ref, body),
    update: (commentId, body) =>
      updateIssueComment(octokit, ref, commentId, body),
  };
}

/**
 * Post a visible failure comment so a command that throws after its ack never
 * reads as silence. The full stack lives in the Actions run logs; the comment
 * carries the short reason so a maintainer knows it errored (and where to look).
 */
async function postFailure(
  reply: ReplySink,
  what: string,
  err: unknown,
  logger: Logger,
): Promise<void> {
  const reason = err instanceof Error ? err.message : String(err);
  logger.error(`Chat command failed: ${what}`, { error: reason });
  await reply.post(
    `⚠️ I couldn't complete the ${what}: ${reason.slice(0, 500)}\n\nSee the Actions run logs for details.`,
  );
}

function formatOutcomeModelChip(
  diagnostics: ReviewResult["diagnostics"] | undefined,
): string {
  if (!diagnostics) return "";
  if (diagnostics.panelModels && diagnostics.panelModels.length > 0) {
    const models = formatModelList(diagnostics.panelModels);
    if (models.length > 0) {
      return ` (${models.map((m) => `\`${m}\``).join(" + ")})`;
    }
  }
  if (diagnostics.model) {
    const m = formatModelDisplay(diagnostics.model);
    if (m) return ` (\`${m}\`)`;
  }
  return "";
}

function createUsageTracker(): {
  readonly trace: (event: HarnessTraceEvent) => void;
  readonly log: (
    logger: Logger,
    message: string,
    extra?: Record<string, unknown>,
  ) => void;
} {
  const usageEvents: HarnessTraceEvent[] = [];
  return {
    trace: (event) => {
      if (event.type === "usage") usageEvents.push(event);
    },
    log: (logger, message, extra) => {
      if (usageEvents.length === 0) return;
      const summary = summarizeTrace(usageEvents);
      logger.info(message, {
        ...extra,
        inputTokens: summary.inputTokens,
        outputTokens: summary.outputTokens,
        cacheReadTokens: summary.cacheReadTokens,
        cacheWriteTokens: summary.cacheWriteTokens,
        totalTokens: summary.totalTokens,
        turns: summary.turns,
        ...(summary.cacheHitRate !== undefined
          ? { cacheHitRatePct: Math.round(summary.cacheHitRate) }
          : {}),
        ...(summary.costUsd !== undefined ? { costUsd: summary.costUsd } : {}),
        ...(summary.durationMs !== undefined
          ? { durationMs: summary.durationMs }
          : {}),
      });
    },
  };
}

/** One reviewer's line in the re-review completion comment. */
function outcomeLine(o: ReviewerOutcome): string {
  if (!o.ok) return `**${o.name}**: ⚠️ failed (see the failure comment)`;
  const r: ReviewResult = o.result;
  const modelChip = formatOutcomeModelChip(r.diagnostics);
  if (r.skipped) {
    return `**${o.name}**${modelChip}: ⏸️ skipped (PR ${skipReasonText(r.skipped.reason)})`;
  }
  if (
    r.inlineCount === 0 &&
    r.summary.startsWith("No changed files in scope")
  ) {
    return `**${o.name}**: no changed files in scope`;
  }
  const n = (s: "blocker" | "warning" | "nit"): number =>
    [...r.inline, ...r.overflow].filter((f) => f.severity === s).length;
  const bits = [
    n("blocker") ? `🔴 ${n("blocker")}` : "",
    n("warning") ? `🟡 ${n("warning")}` : "",
    n("nit") ? `🔵 ${n("nit")}` : "",
  ].filter(Boolean);
  const verdict = bits.length ? bits.join(" · ") : "✅ No issues";
  return `**${o.name}**${modelChip}: ${verdict}${r.requestedChanges ? " (changes requested)" : ""}`;
}

function isOutOfScopeOutcome(o: ReviewerOutcome): boolean {
  return (
    o.ok &&
    !o.result.skipped &&
    o.result.inlineCount === 0 &&
    o.result.summary.startsWith("No changed files in scope")
  );
}

/**
 * When the PR merged or closed while an `@loupe review` re-review was running,
 * the ack is still resolved — but with a short closure message instead of the
 * verdict summary, so findings never land on a dead PR (issue #39). Returns the
 * closure message, or `undefined` when the PR is still open (post the verdict).
 * Pure so the gate is unit-testable without a network mock.
 */
export function closureMessageIfPrNotOpen(pr: {
  merged: boolean;
  state: string;
}): string | undefined {
  if (pr.merged) {
    return "⏸️ Re-review ran, but the PR merged before loupe could publish — nothing was posted.";
  }
  if (pr.state === "closed") {
    return "⏸️ Re-review ran, but the PR closed before loupe could publish — nothing was posted.";
  }
  return undefined;
}

/**
 * The comment that replaces the "On it" ack once a forced re-review finishes.
 * Summaries are updated in place higher up the thread, so without this the
 * only evidence a re-review ran is an "edited" label the reader never sees.
 */
export function renderReviewCompletion(
  outcomes: readonly ReviewerOutcome[],
  headSha: string,
  dirs: readonly string[] | undefined,
): string {
  const active = outcomes.filter((o) => !isOutOfScopeOutcome(o));
  const outOfScope = outcomes.filter((o) => isOutOfScopeOutcome(o));
  const noneInScope = outcomes.length > 0 && active.length === 0;
  const allSkipped =
    outcomes.length > 0 &&
    outcomes.every((o) => o.ok && o.result.skipped !== undefined);

  const parts: string[] = [`✅ Re-review of \`${headSha.slice(0, 7)}\` done.`];
  if (active.length > 0) {
    parts.push(active.map((o) => `- ${outcomeLine(o)}`).join("\n"));
  }
  if (outOfScope.length > 0 && !noneInScope) {
    parts.push(
      `<sub>Not run (no files in scope): ${outOfScope.map((o) => `\`${o.name}\``).join(", ")}</sub>`,
    );
  }
  if (noneInScope) {
    parts.push(
      `Nothing to review: this loupe config covers ${dirs?.length ? dirs.map((d) => `\`${d}/\``).join(", ") : "the whole repo"} and no changed file is under it (${outOfScope.map((o) => `\`${o.name}\``).join(", ")}).`,
    );
  } else if (allSkipped) {
    parts.push(
      "The PR changed before loupe could publish, so nothing was posted.",
    );
  } else {
    parts.push("The combined Loupe summary above was updated in place.");
  }
  return parts.join("\n\n");
}

const HELP = `**loupe commands** (mention \`@loupe\`):
- \`@loupe review\` - re-review the whole PR now.
- \`@loupe fix\` - fix all open Loupe findings (or only this thread when invoked inside a review thread) and push one commit.
- \`@loupe fix <what to change>\` - make a specific change and push a commit.
- \`@loupe dismiss [reason]\` - dismiss and resolve a Loupe review thread so it is not re-raised on this PR.
- \`@loupe <question>\` - ask about this PR or this review thread.
- \`@loupe help\` - this message.`;

/** Run a git command in the checkout; returns trimmed stdout ("" on failure). */
function git(cwd: string, args: readonly string[]): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  return res.status === 0 ? res.stdout.trim() : "";
}

/** Run a git command in the checkout and throw a redacted error if exit status !== 0. */
export function gitOrThrow(
  cwd: string,
  args: readonly string[],
  token?: string,
): string {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  if (res.status !== 0) {
    const stderr = redactGitAuth(
      res.stderr || res.error?.message || "git command failed",
      token,
    )
      .trim()
      .slice(0, 300);
    const subcommand = args[0] ?? "command";
    throw new Error(`git ${subcommand} failed: ${stderr || "unknown error"}`);
  }
  return res.stdout.trim();
}

/** List current untracked, non-ignored repo-relative file paths. */
function listUntrackedFiles(cwd: string): Set<string> {
  const res = spawnSync(
    "git",
    ["ls-files", "--others", "--exclude-standard", "-z"],
    { cwd, encoding: "utf8" },
  );
  if (res.status !== 0 || !res.stdout) return new Set();
  return new Set(res.stdout.split("\0").filter((p) => p.length > 0));
}

/** Snapshot current untracked, non-ignored repo-relative files with content digests. */
function snapshotUntrackedFiles(cwd: string): Map<string, string> {
  const snapshot = new Map<string, string>();
  for (const relPath of listUntrackedFiles(cwd)) {
    const absPath = join(cwd, relPath);
    try {
      const digest = createHash("sha256")
        .update(readFileSync(absPath))
        .digest("hex");
      snapshot.set(relPath, digest);
    } catch {
      try {
        const st = lstatSync(absPath);
        snapshot.set(relPath, `stat:${st.size}:${st.mtimeMs}`);
      } catch {
        snapshot.set(relPath, "unreadable");
      }
    }
  }
  return snapshot;
}

/** Remove paths from an exclusion snapshot if deleted or rewritten by the agent. */
function pruneTouchedExclusions(
  exclusions: Map<string, string>,
  current: ReadonlyMap<string, string>,
): void {
  for (const [path, recordedDigest] of [...exclusions.entries()]) {
    const currentDigest = current.get(path);
    if (currentDigest === undefined || currentDigest !== recordedDigest) {
      exclusions.delete(path);
    }
  }
}

/** True when tracked files changed or new non-ignored files were created beyond `excludedUntracked`. */
function hasFixWorktreeChanges(
  cwd: string,
  excludedUntracked: ReadonlySet<string>,
): boolean {
  const trackedDiff = spawnSync("git", ["diff", "--quiet"], { cwd });
  if (trackedDiff.status === 1) return true;
  const cachedDiff = spawnSync("git", ["diff", "--cached", "--quiet"], { cwd });
  if (cachedDiff.status === 1) return true;
  for (const path of listUntrackedFiles(cwd)) {
    if (!excludedUntracked.has(path)) return true;
  }
  return false;
}

/**
 * Build an HTTP Basic auth header for a GitHub token, using the `x-access-token`
 * username GitHub Actions expects. Passed via `-c http.https://github.com/.extraheader=...`
 * so credentials are never written to `.git/config` or embedded in remote URLs.
 */
export function gitAuthHeader(token: string): string {
  return `Authorization: Basic ${Buffer.from(
    `x-access-token:${token}`,
  ).toString("base64")}`;
}

/** Redact raw token, base64 payload, and full Authorization header from output. */
export function redactGitAuth(text: string, token?: string): string {
  if (!token) return text;
  const encoded = Buffer.from(`x-access-token:${token}`).toString("base64");
  const header = `Authorization: Basic ${encoded}`;
  return text
    .replaceAll(header, "[REDACTED]")
    .replaceAll(encoded, "[REDACTED]")
    .replaceAll(token, "[REDACTED]");
}

/**
 * Run `git fetch` with an ephemeral GitHub extraheader when `token` is set, so
 * checkouts created with `persist-credentials: false` can still fetch PR refs
 * on private repos. Redacts any echoed token/header from stdout and stderr.
 */
export function gitFetch(
  cwd: string,
  fetchArgs: readonly string[],
  token?: string,
): {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
} {
  // Reset any persisted extraheader from `.git/config` first (an empty value
  // clears Git's multi-valued header list) so workflows using either
  // `persist-credentials: false` OR the default `persist-credentials: true`
  // send exactly one Authorization header.
  const args = token
    ? [
        "-c",
        "http.https://github.com/.extraheader=",
        "-c",
        `http.https://github.com/.extraheader=${gitAuthHeader(token)}`,
        "fetch",
        ...fetchArgs,
      ]
    : ["fetch", ...fetchArgs];
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return {
    status: res.status,
    stdout: redactGitAuth(res.stdout ?? "", token),
    stderr: redactGitAuth(res.stderr || res.error?.message || "", token),
  };
}

const FIX_VERIFY_TIMEOUT_MS = 180_000;
const FIX_VERIFY_MAX_CHARS = 6_000;

/**
 * Non-secret environment variables forwarded to `verifyCommand`. Kept in sync
 * with `VERIFY_ENV_SAFELIST` in `@loupe/core`. In GitHub Actions, `GITHUB_TOKEN`
 * (with `contents: write`), OIDC request tokens, and provider API keys live in
 * `process.env`; running repo test/typecheck scripts with a safelisted env
 * prevents PR-branch code from reading workflow secrets.
 */
export const VERIFY_ENV_SAFELIST = [
  "PATH",
  "HOME",
  "USER",
  "SHELL",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "TMP",
  "TEMP",
  "TERM",
  "CI",
  "NODE_ENV",
  "NO_COLOR",
  "FORCE_COLOR",
  "GOMEMLIMIT",
  "NODE_OPTIONS",
  "BUN_INSTALL",
  "GOPATH",
  "GOROOT",
  "CARGO_HOME",
  "RUSTUP_HOME",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
] as const;

function verifyEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of VERIFY_ENV_SAFELIST) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/** Run the trusted base-workflow verifyCommand after `@loupe fix` edits files. */
export function runFixVerify(
  cwd: string,
  cmd: string,
  token: string,
  timeoutMs = FIX_VERIFY_TIMEOUT_MS,
): Promise<{ readonly ok: boolean; readonly output: string }> {
  return new Promise((resolve) => {
    const detached = process.platform !== "win32";
    const child = spawn(cmd, {
      cwd,
      env: verifyEnv(),
      shell: true,
      detached,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let settled = false;
    const finish = (result: {
      readonly ok: boolean;
      readonly output: string;
    }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const killTree = (signal: NodeJS.Signals): void => {
      if (detached && child.pid) {
        try {
          process.kill(-child.pid, signal);
          return;
        } catch {
          // Process group already exited; fall through to direct kill.
        }
      }
      try {
        child.kill(signal);
      } catch {
        // Already exited.
      }
    };
    const append = (chunk: Buffer): void => {
      if (out.length < 2 * 1024 * 1024) out += chunk.toString("utf8");
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    const timer = setTimeout(() => {
      killTree("SIGTERM");
      setTimeout(() => killTree("SIGKILL"), 2_000).unref();
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      finish({
        ok: false,
        output: `verifyCommand timed out after ${timeoutMs}ms`,
      });
    }, timeoutMs);
    timer.unref();
    child.on("error", (err) => {
      finish({
        ok: false,
        output:
          token.length > 0 ? redactGitAuth(err.message, token) : err.message,
      });
    });
    child.on("close", (code) => {
      const trimmed = out.trim().slice(-FIX_VERIFY_MAX_CHARS);
      finish({
        ok: code === 0,
        output: token.length > 0 ? redactGitAuth(trimmed, token) : trimmed,
      });
    });
  });
}

const GIT_SHA_RE = /^[0-9a-f]{40}$/i;
const GIT_CHECKOUT_TIMEOUT_MS = 60_000;

/**
 * Ensure `cwd` is checked out at `headSha` before running agentic `@loupe`
 * commands (`@loupe review` and `@loupe <question>`). On `issue_comment` and
 * `pull_request_review_comment` events, `actions/checkout` defaults to the base
 * branch; fetching `pull/<n>/head` (with a direct SHA fallback if a newer push
 * moved the ref mid-race) ensures agents read the PR's actual code instead of
 * stale base-branch files.
 */
export function checkoutPrHeadForRead(
  cwd: string,
  pullNumber: number,
  headSha: string,
  logger: Logger,
  token?: string,
): boolean {
  if (!existsSync(cwd) || !GIT_SHA_RE.test(headSha)) return false;
  const current = git(cwd, ["rev-parse", "HEAD"]);
  if (current === headSha) return true;
  if (!current) return false;
  const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  const runGit = (args: readonly string[]) =>
    spawnSync("git", args, {
      cwd,
      env: gitEnv,
      encoding: "utf8",
      timeout: GIT_CHECKOUT_TIMEOUT_MS,
    });
  let checkedOut: SpawnSyncReturns<string> | undefined;
  if (runGit(["cat-file", "-e", `${headSha}^{commit}`]).status === 0) {
    checkedOut = runGit(["checkout", "--detach", headSha]);
  }
  let fetchStderr = "";
  if (!checkedOut || checkedOut.status !== 0) {
    const fetchHead = gitFetch(
      cwd,
      ["--depth=1", "--no-tags", "origin", `pull/${pullNumber}/head`],
      token,
    );
    fetchStderr = fetchHead.stderr;
    if (fetchHead.status === 0) {
      checkedOut = runGit(["checkout", "--detach", headSha]);
    }
  }
  if (!checkedOut || checkedOut.status !== 0) {
    // If the PR moved after pulls.get, try fetching the exact commit SHA.
    const fetchSha = gitFetch(
      cwd,
      ["--depth=1", "--no-tags", "origin", headSha],
      token,
    );
    if (fetchSha.stderr) fetchStderr = fetchSha.stderr;
    if (fetchSha.status === 0) {
      checkedOut = runGit(["checkout", "--detach", headSha]);
    }
  }
  if (!checkedOut || checkedOut.status !== 0) {
    const stderr = redactGitAuth(checkedOut?.stderr || fetchStderr, token)
      .trim()
      .slice(0, 300);
    logger.warn(
      "Could not checkout PR head for agentic chat; falling back to inline diff",
      { pullNumber, headSha: headSha.slice(0, 9), stderr },
    );
    return false;
  }
  return true;
}

/**
 * True only when a PR's head repository matches its base repository (and, when
 * provided, the expected `owner/repo`), failing closed on forks, deleted forks
 * (`head.repo === null`), or missing repository metadata. Prevents credentialed
 * chat/fix workflows from checking out or running an agent on untrusted fork
 * code even when a consuming workflow omits a workflow-level fork guard.
 */
export function isSameRepoPull(
  pr: {
    readonly head?: {
      readonly repo?: { readonly full_name?: string | null } | null;
    };
    readonly base?: {
      readonly repo?: { readonly full_name?: string | null } | null;
    };
  },
  expectedRepo?: string,
): boolean {
  const headRepo = pr.head?.repo?.full_name?.trim().toLowerCase();
  const baseRepo = pr.base?.repo?.full_name?.trim().toLowerCase();
  if (!headRepo || !baseRepo || headRepo !== baseRepo) return false;
  if (expectedRepo && headRepo !== expectedRepo.trim().toLowerCase()) {
    return false;
  }
  return true;
}

const FORK_CHAT_REFUSAL =
  "I can't run `@loupe` commands on a fork PR from this workflow. Push the branch to this repository or run Loupe locally instead.";

/**
 * `@loupe fix`: check out the PR branch, let the agentic harness make the
 * requested change, then commit and push it back to the PR. Refuses on forks
 * (no push access) and reports when nothing changed.
 */
async function runFix(
  config: Config,
  octokit: Octokit,
  ref: PullRef,
  instruction: string,
  logger: Logger,
  findings?: readonly OpenLoupeFinding[],
  expectedHead?: string,
  opts?: {
    readonly reply?: ReplySink;
    readonly threadContext?: ThreadPromptContext;
    readonly extraInstruction?: string;
  },
): Promise<void> {
  const reply = opts?.reply ?? makeReplySink(octokit, ref);
  const { data: pr } = await octokit.pulls.get(ref);
  if (pr.merged || pr.state === "closed") {
    await reply.post(
      "⏸️ This PR is no longer open, so I did not apply or push a fix.",
    );
    return;
  }
  if (expectedHead && pr.head.sha !== expectedHead) {
    throw new Error(
      "The PR changed while findings were being collected. Please run `@loupe fix` again.",
    );
  }
  if (!isSameRepoPull(pr, `${ref.owner}/${ref.repo}`)) {
    await reply.post(
      "I can't push fixes to a fork's branch. Please pull the change in yourself.",
    );
    return;
  }
  const headRef = pr.head.ref;
  // headRef comes from PR metadata and is passed to git below. A ref name
  // beginning with "-" (or carrying shell/path metacharacters) would be read as
  // a flag or otherwise mangle the fetch/checkout/push. Git's own refname rules
  // forbid this, so a rejection here only ever fires on a malformed/hostile ref.
  if (!/^[A-Za-z0-9._/-]+$/.test(headRef) || headRef.startsWith("-")) {
    throw new Error(
      `Refusing to operate on an unexpected branch ref: ${headRef}`,
    );
  }
  const originalHead = pr.head.sha;
  const cwd = config.workdir;

  const preFetch = gitFetch(cwd, ["origin", headRef], config.token);
  if (preFetch.status !== 0) {
    const stderr = preFetch.stderr.trim().slice(0, 300);
    logger.warn("Fix pre-fetch failed", { headRef, stderr });
    throw new Error(
      `Could not fetch PR branch \`${headRef}\`: ${stderr || "git fetch failed"}`,
    );
  }
  const fetchedHead = git(cwd, ["rev-parse", "FETCH_HEAD"]);
  if (fetchedHead !== originalHead) {
    throw new Error(
      "The PR changed before the fix started. Please run `@loupe fix` again.",
    );
  }
  gitOrThrow(cwd, ["checkout", "-B", headRef, originalHead], config.token);
  const preExistingUntracked = snapshotUntrackedFiles(cwd);
  const verifyArtifacts = new Map<string, string>();

  const harness = getHarness(config.harnessName);
  const customApiKeyEnvs =
    harness.name === "pi" ? whipApiKeyEnvs(config.whipConfig) : [];
  const credentialKeys =
    customApiKeyEnvs.length > 0
      ? [...new Set([...harness.credentialKeys, ...customApiKeyEnvs])]
      : harness.credentialKeys;
  const env = await resolveCredentials(credentialKeys, config.providers);
  const pull = await fetchPullContext(octokit, ref);
  const diffPath = writeDiffFile(pull.files, logger);
  let verifyNote = "";
  let resolvedModel: string | undefined;
  const usage = createUsageTracker();
  try {
    logger.info("Fix: running agentic harness", { chars: instruction.length });
    await harness.review({
      systemPrompt: buildFixSystemPrompt(),
      userPrompt: findings
        ? buildFixFindingsUserPrompt(findings, pull.files, {
            diffPath,
            ...(opts?.threadContext
              ? { threadContext: opts.threadContext }
              : {}),
            ...(opts?.extraInstruction
              ? { instruction: opts.extraInstruction }
              : {}),
          })
        : buildFixUserPrompt(instruction, pull.files, {
            diffPath,
            ...(opts?.threadContext
              ? { threadContext: opts.threadContext }
              : {}),
          }),
      model: config.model,
      agentic: true,
      readOnly: false,
      allowedReadPaths: [diffPath],
      workdir: cwd,
      env,
      whipConfig: config.whipConfig,
      maxTurns: config.maxTurns,
      reasoning: config.reasoning,
      cacheKey:
        config.promptCache !== false
          ? `loupe/${config.owner}/${config.repo}/fix`
          : undefined,
      trace: usage.trace,
      onResolvedModel: (m) => {
        resolvedModel = m;
      },
      logger,
    });

    pruneTouchedExclusions(preExistingUntracked, snapshotUntrackedFiles(cwd));
    if (!hasFixWorktreeChanges(cwd, new Set(preExistingUntracked.keys()))) {
      await reply.post(
        "I looked at it but didn't make any changes: nothing to fix, or I wasn't sure how.",
      );
      return;
    }

    // If the repo workflow supplies a trusted verifyCommand, run it after the
    // edit; on failure give the agent one repair pass with the diagnostics.
    if (config.verifyCommand) {
      const verifyCommand = config.verifyCommand;
      const runTrackedVerify = async (): Promise<{
        readonly ok: boolean;
        readonly output: string;
      }> => {
        const beforeVerify = snapshotUntrackedFiles(cwd);
        const res = await runFixVerify(cwd, verifyCommand, config.token);
        const afterVerify = snapshotUntrackedFiles(cwd);
        for (const [p, digest] of afterVerify) {
          if (!beforeVerify.has(p)) verifyArtifacts.set(p, digest);
        }
        return res;
      };
      let check = await runTrackedVerify();
      if (!check.ok) {
        logger.info("Fix verifyCommand failed; running one repair pass", {
          cmd: config.verifyCommand,
        });
        const originalFixSummary =
          findings && findings.length > 0
            ? [
                `Original fix request: ${instruction}`,
                ...(opts?.extraInstruction
                  ? [`Additional guidance: ${opts.extraInstruction}`]
                  : []),
                "Findings being fixed:",
                ...findings.map(
                  (f, i) =>
                    `${i + 1}. \`${f.path}${f.line !== undefined ? `:${f.line}` : ""}\` (${f.reviewer}): ${f.body.split("\n")[0]?.slice(0, 200) ?? ""}`,
                ),
              ].join("\n")
            : `Original fix request: ${instruction}`;
        await harness.review({
          systemPrompt: buildFixSystemPrompt(),
          userPrompt: [
            `The verification command (\`${config.verifyCommand}\`) failed after your edit. Fix the errors below without undoing the requested fix:`,
            originalFixSummary,
            "```",
            check.output || "(no output)",
            "```",
          ].join("\n\n"),
          model: config.model,
          agentic: true,
          readOnly: false,
          allowedReadPaths: [diffPath],
          workdir: cwd,
          env,
          whipConfig: config.whipConfig,
          maxTurns: Math.min(config.maxTurns ?? 10, 8),
          reasoning: config.reasoning,
          cacheKey:
            config.promptCache !== false
              ? `loupe/${config.owner}/${config.repo}/fix`
              : undefined,
          trace: usage.trace,
          onResolvedModel: (m) => {
            resolvedModel = m;
          },
          logger,
        });
        // If the repair pass modified or rewrote a path previously observed
        // during verification, treat it as an intentional fix file rather than
        // a disposable verify artifact.
        const afterRepair = snapshotUntrackedFiles(cwd);
        pruneTouchedExclusions(verifyArtifacts, afterRepair);
        pruneTouchedExclusions(preExistingUntracked, afterRepair);
        check = await runTrackedVerify();
      }
      if (!check.ok) {
        process.exitCode = 1;
      }
      verifyNote = check.ok
        ? " (`verify-command` passed)"
        : " (⚠️ `verify-command` still reported errors - check CI)";
    }
  } finally {
    const modelUsed = resolvedModel ?? config.model;
    const displayModel = modelUsed ? formatModelDisplay(modelUsed) : "";
    usage.log(
      logger,
      "Fix usage",
      displayModel ? { model: displayModel } : undefined,
    );
    removeDiffFile(diffPath);
  }

  const excludedUntracked = new Set<string>([
    ...preExistingUntracked.keys(),
    ...verifyArtifacts.keys(),
  ]);
  if (!hasFixWorktreeChanges(cwd, excludedUntracked)) {
    await reply.post(
      "I looked at it but didn't make any changes: nothing to fix, or I wasn't sure how.",
    );
    return;
  }

  let open: Awaited<ReturnType<typeof checkPrOpen>>;
  try {
    open = await checkPrOpen(octokit, ref);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Could not verify that the PR is still open before pushing: ${reason}`,
    );
  }
  if (!open.open) {
    await reply.post(
      `⏸️ The PR ${open.reason} while I was working, so I did not push the fix.`,
    );
    return;
  }

  gitOrThrow(cwd, ["config", "user.name", "loupe"], config.token);
  gitOrThrow(
    cwd,
    ["config", "user.email", "loupe@users.noreply.github.com"],
    config.token,
  );
  gitOrThrow(cwd, ["add", "-u"], config.token);
  const newFixFiles = [...listUntrackedFiles(cwd)].filter(
    (p) => !excludedUntracked.has(p),
  );
  if (newFixFiles.length > 0) {
    gitOrThrow(cwd, ["add", "--", ...newFixFiles], config.token);
  }
  if (!git(cwd, ["diff", "--cached", "--name-only"])) {
    await reply.post(
      "I looked at it but didn't make any changes: nothing to fix, or I wasn't sure how.",
    );
    return;
  }
  gitOrThrow(
    cwd,
    ["commit", "-m", `loupe: ${instruction.slice(0, 60)}`],
    config.token,
  );
  const newHead = gitOrThrow(cwd, ["rev-parse", "HEAD"], config.token);
  if (!newHead || newHead === originalHead) {
    throw new Error("Fix commit did not advance HEAD; refusing to push.");
  }
  const postFetch = gitFetch(cwd, ["origin", headRef], config.token);
  if (postFetch.status !== 0) {
    const stderr = postFetch.stderr.trim().slice(0, 300);
    logger.warn("Fix post-fetch failed", { headRef, stderr });
    throw new Error(
      `Could not verify PR branch \`${headRef}\` before pushing: ${stderr || "git fetch failed"}`,
    );
  }
  if (git(cwd, ["rev-parse", "FETCH_HEAD"]) !== originalHead) {
    await reply.post(
      "I made the change, but the PR branch changed while I was working. I did not push over the newer commit; run `@loupe fix` again.",
    );
    return;
  }
  const token = config.token;
  // Pass the token as an auth header scoped to github.com, not in the remote
  // URL: a URL-embedded token is visible in git's own error text and persists
  // if written to `.git/config`. We still redact both the token and the encoded
  // header from any logged stderr before truncating.
  const authHeader = gitAuthHeader(token);
  const push = spawnSync(
    "git",
    [
      "-c",
      "http.https://github.com/.extraheader=",
      "-c",
      `http.https://github.com/.extraheader=${authHeader}`,
      "push",
      `https://github.com/${ref.owner}/${ref.repo}.git`,
      `HEAD:${headRef}`,
    ],
    {
      cwd,
      encoding: "utf8",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    },
  );
  if (push.status !== 0) {
    const stderr = redactGitAuth(push.stderr, token).slice(0, 500);
    logger.warn("Fix push failed", { stderr });
    process.exitCode = 1;
    await reply.post(
      "I made the change but couldn't push it (branch protection or permissions). The job needs `contents: write`.",
    );
    return;
  }
  const sha = git(cwd, ["rev-parse", "--short", "HEAD"]);
  const modelUsed = resolvedModel ?? config.model;
  const displayModel = modelUsed ? formatModelDisplay(modelUsed) : "";
  const modelFooter = displayModel
    ? `\n\n<sub>Model: \`${displayModel}\`</sub>`
    : "";
  await reply.post(
    `✅ Pushed a fix to \`${headRef}\` (\`${sha}\`)${verifyNote}. Re-review with \`@loupe review\`.${modelFooter}`,
  );
}

/** The triggering comment plus the actor and optional inline review thread fields. */
interface CommentEvent {
  id?: number;
  inReplyToId?: number;
  path?: string;
  line?: number | null;
  originalLine?: number | null;
  diffHunk?: string;
  htmlUrl?: string;
  body: string;
  authorAssociation: string;
  login: string;
}

type InlineThreadResolution = {
  readonly replyRootCommentId?: number;
  readonly loupeThread?: LoupeThread;
  readonly promptContext?: ThreadPromptContext;
};

/**
 * Cheap pre-filter before the authoritative permission check: these author
 * tiers *may* have push access, so they are worth an API round-trip. Everyone
 * else is denied without one. `author_association` is not itself an authz
 * signal (MEMBER is any org member and COLLABORATOR includes read/triage-only
 * users), so it never stands in for the real repository permission level.
 */
const MAYBE_TRUSTED_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

/** Repository permission levels that grant push access (GitHub's `permission`). */
const PUSH_PERMISSIONS = new Set(["admin", "write"]);

/**
 * Authoritative authz for chat: the command reaches agent execution, the full
 * job secret set, and a branch push, so the actor must hold real push access
 * (`admin`/`write`) on the repo (not merely org membership or read-only
 * collaborator access). Fails closed: any API error denies.
 */
async function hasPushAccess(
  octokit: Octokit,
  owner: string,
  repo: string,
  username: string,
  logger: Logger,
): Promise<boolean> {
  try {
    const { data } = await octokit.repos.getCollaboratorPermissionLevel({
      owner,
      repo,
      username,
    });
    return PUSH_PERMISSIONS.has(data.permission);
  } catch (err) {
    logger.warn("Could not resolve repository permission; denying", {
      login: username,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/** Extract the triggering comment, actor, and inline thread metadata from the GitHub event payload. */
function readCommentEvent(eventPath: string): CommentEvent | undefined {
  const event: unknown = JSON.parse(readFileSync(eventPath, "utf8"));
  const parsed = z
    .object({
      comment: z
        .object({
          id: z.number().int().positive().optional(),
          in_reply_to_id: z.number().int().positive().nullish(),
          path: z.string().optional(),
          line: z.number().int().positive().nullish(),
          original_line: z.number().int().positive().nullish(),
          diff_hunk: z.string().optional(),
          html_url: z.string().optional(),
          body: z.string(),
          author_association: z.string(),
          user: z.object({ login: z.string() }),
        })
        .optional(),
    })
    .safeParse(event);
  if (!parsed.success || !parsed.data.comment) return undefined;
  const c = parsed.data.comment;
  return {
    ...(c.id !== undefined ? { id: c.id } : {}),
    ...(typeof c.in_reply_to_id === "number"
      ? { inReplyToId: c.in_reply_to_id }
      : {}),
    ...(c.path ? { path: c.path } : {}),
    ...(c.line !== undefined ? { line: c.line } : {}),
    ...(c.original_line !== undefined ? { originalLine: c.original_line } : {}),
    ...(c.diff_hunk ? { diffHunk: c.diff_hunk } : {}),
    ...(c.html_url ? { htmlUrl: c.html_url } : {}),
    body: c.body,
    authorAssociation: c.author_association,
    login: c.user.login,
  };
}

const MAX_REST_COMMENT_PAGES = 20;
const MAX_THREAD_REPLIES = 10;
const MAX_THREAD_REPLY_CHARS = 1_500;

function capPages<T>(): (response: { data: T[] }, done: () => void) => T[] {
  let pages = 0;
  return (response, done) => {
    pages++;
    if (pages >= MAX_REST_COMMENT_PAGES) done();
    return response.data;
  };
}

function truncateThreadReply(body: string): string {
  const trimmed = body.trim();
  if (trimmed.length <= MAX_THREAD_REPLY_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_THREAD_REPLY_CHARS)}...`;
}

/**
 * Resolve full inline review thread context for a `pull_request_review_comment`
 * trigger: locates the matching Loupe thread (if Loupe-authored) and collects
 * bounded, trust-filtered thread comment history + root comment ID for in-thread
 * replies.
 */
async function resolveInlineThreadContext(
  octokit: Octokit,
  ref: PullRef,
  comment: CommentEvent,
  logger: Logger,
  opts?: { readonly isFix?: boolean },
): Promise<InlineThreadResolution> {
  const isFix = opts?.isFix ?? false;
  let replyRootCommentId = comment.inReplyToId ?? comment.id;
  let loupeThread: LoupeThread | undefined;

  const pushAccessCache = new Map<string, boolean>([[comment.login, true]]);
  const hasCachedPushAccess = async (login: string): Promise<boolean> => {
    const cached = pushAccessCache.get(login);
    if (cached !== undefined) return cached;
    const allowed = await hasPushAccess(
      octokit,
      ref.owner,
      ref.repo,
      login,
      logger,
    );
    pushAccessCache.set(login, allowed);
    return allowed;
  };

  const isTrustedThreadAuthor = async (
    login: string | null | undefined,
    authorAssociation: string | null | undefined,
  ): Promise<boolean> => {
    if (login && login === comment.login) return true;
    if (
      authorAssociation &&
      !MAYBE_TRUSTED_ASSOCIATIONS.has(authorAssociation)
    ) {
      return false;
    }
    if (isFix) {
      return login ? hasCachedPushAccess(login) : false;
    }
    if (
      authorAssociation &&
      MAYBE_TRUSTED_ASSOCIATIONS.has(authorAssociation)
    ) {
      return true;
    }
    return login ? hasCachedPushAccess(login) : false;
  };

  if (typeof octokit.graphql === "function") {
    try {
      const threads = await listLoupeThreads(octokit, ref);
      loupeThread = threads.find(
        (t) =>
          (replyRootCommentId !== undefined &&
            t.rootCommentId === replyRootCommentId) ||
          (comment.id !== undefined &&
            (t.rootCommentId === comment.id ||
              t.replies.some((r) => r.id === comment.id))) ||
          (comment.htmlUrl !== undefined &&
            (t.url === comment.htmlUrl ||
              t.replies.some((r) => r.url === comment.htmlUrl))),
      );
      if (loupeThread?.rootCommentId !== undefined) {
        replyRootCommentId = loupeThread.rootCommentId;
      }
    } catch (err) {
      logger.warn("Could not list Loupe threads for inline review reply", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  let restRootBody: string | undefined;
  let restReplies: { readonly author: string; readonly body: string }[] = [];
  if (
    !loupeThread &&
    replyRootCommentId !== undefined &&
    typeof octokit.paginate === "function" &&
    typeof octokit.pulls?.listReviewComments === "function"
  ) {
    try {
      const all = (await octokit.paginate(
        octokit.pulls.listReviewComments,
        {
          owner: ref.owner,
          repo: ref.repo,
          pull_number: ref.pull_number,
          per_page: 100,
        },
        capPages(),
      )) as ReadonlyArray<{
        readonly id: number;
        readonly in_reply_to_id?: number | null;
        readonly body?: string | null;
        readonly html_url?: string | null;
        readonly author_association?: string | null;
        readonly user?: { readonly login?: string | null } | null;
      }>;
      const byId = new Map(all.map((c) => [c.id, c]));
      // Walk up `in_reply_to_id` in case the webhook pointed to a nested reply.
      let rootId = replyRootCommentId;
      const visited = new Set<number>([rootId]);
      while (true) {
        const parent = byId.get(rootId)?.in_reply_to_id;
        if (typeof parent !== "number" || visited.has(parent)) break;
        visited.add(parent);
        rootId = parent;
      }
      replyRootCommentId = rootId;
      const rootComment = byId.get(rootId);
      if (
        rootComment?.body &&
        (await isTrustedThreadAuthor(
          rootComment.user?.login,
          rootComment.author_association,
        ))
      ) {
        restRootBody = truncateThreadReply(rootComment.body);
      }
      const candidates = all.filter(
        (c) =>
          c.in_reply_to_id === rootId &&
          Boolean(c.body?.trim()) &&
          (comment.id === undefined || c.id !== comment.id) &&
          (comment.htmlUrl === undefined || c.html_url !== comment.htmlUrl),
      );
      const trustedRestReplies: {
        readonly author: string;
        readonly body: string;
      }[] = [];
      for (const c of candidates) {
        if (
          !(await isTrustedThreadAuthor(c.user?.login, c.author_association))
        ) {
          continue;
        }
        trustedRestReplies.push({
          author: c.user?.login ?? "unknown",
          body: truncateThreadReply(c.body ?? ""),
        });
      }
      restReplies = trustedRestReplies;
    } catch (err) {
      logger.debug("Could not fetch REST review comments for thread context", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const path = loupeThread?.path ?? comment.path;
  const line =
    loupeThread?.line ?? comment.line ?? comment.originalLine ?? null;
  let replies: { readonly author: string; readonly body: string }[];
  if (loupeThread) {
    const filteredGraphql = loupeThread.replies.filter(
      (r) =>
        (comment.id === undefined || r.id !== comment.id) &&
        (comment.htmlUrl === undefined || r.url !== comment.htmlUrl),
    );
    const trustedGraphql: {
      readonly author: string;
      readonly body: string;
    }[] = [];
    for (const r of filteredGraphql) {
      if (await isTrustedThreadAuthor(r.author, r.authorAssociation)) {
        trustedGraphql.push({
          author: r.author,
          body: truncateThreadReply(r.body),
        });
      }
    }
    replies = trustedGraphql;
  } else {
    replies = restReplies;
  }
  const boundedReplies = replies.slice(-MAX_THREAD_REPLIES);
  const findingBody = loupeThread
    ? [loupeThread.title, loupeThread.body].filter(Boolean).join("\n\n")
    : restRootBody;

  const promptContext: ThreadPromptContext | undefined = path
    ? {
        path,
        ...(line !== null ? { line } : {}),
        ...(comment.originalLine !== undefined
          ? { originalLine: comment.originalLine }
          : {}),
        ...(comment.diffHunk ? { diffHunk: comment.diffHunk } : {}),
        ...(findingBody ? { findingBody } : {}),
        ...(loupeThread?.reviewer ? { reviewer: loupeThread.reviewer } : {}),
        ...(boundedReplies.length > 0 ? { replies: boundedReplies } : {}),
      }
    : undefined;

  return {
    ...(replyRootCommentId !== undefined ? { replyRootCommentId } : {}),
    ...(loupeThread ? { loupeThread } : {}),
    ...(promptContext ? { promptContext } : {}),
  };
}

/**
 * Strip hidden Loupe control markers (`<!-- loupe:... -->` / `<!-- loupe-review... -->`)
 * and reserved lifecycle confirmation prefixes (`✅ Dismissed by @...`,
 * `✅ Verified fixed in ...`) from model-generated chat output so prompt
 * injection in PR comments cannot forge dismissal or verification records.
 */
export function sanitizeChatOutput(text: string): string {
  let out = text;
  let prev: string;
  do {
    prev = out;
    out = out.replace(/<!--\s*loupe\b[\s\S]*?-->/gi, "");
  } while (out !== prev);
  return out
    .replace(
      /^[ \t>*-]*(?:[#*_`]+[ \t]*)*✅[ \t]*(?:Dismissed by @|Verified fixed in\b).*$/gim,
      "",
    )
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Handle an `@loupe` mention on a PR comment or inline review thread reply:
 * dispatch a command (`review` / `fix` / `dismiss` / `help`) or answer a
 * free-form question grounded in the diff (and thread context when invoked
 * inside an inline review thread). A comment without the mention is ignored.
 */
export async function handleComment(
  config: Config,
  logger: Logger,
): Promise<readonly ReviewerOutcome[] | undefined> {
  if (!config.eventPath) return;
  const comment = readCommentEvent(config.eventPath);
  if (!comment) return;

  // Default-deny before any dispatch, ack, or harness spawn: the author must
  // hold real push access on the repo, since the command reaches agent
  // execution, the job secrets, and a branch push. `author_association` is only
  // a cheap pre-filter; the repository permission level is the authoritative
  // gate. Ignore silently so unauthorized actors cannot trigger writes.
  const octokit = makeOctokit(config.token, logger);
  if (
    !MAYBE_TRUSTED_ASSOCIATIONS.has(comment.authorAssociation) ||
    !(await hasPushAccess(
      octokit,
      config.owner,
      config.repo,
      comment.login,
      logger,
    ))
  ) {
    logger.warn("Ignoring @loupe comment from unauthorized author", {
      login: comment.login,
      authorAssociation: comment.authorAssociation,
    });
    return;
  }

  const body = comment.body;
  if (!MENTION.test(body)) {
    logger.info("Comment does not mention @loupe; ignoring");
    return;
  }

  const instruction = body.replace(MENTION, "").trim();
  const ref = {
    owner: config.owner,
    repo: config.repo,
    pull_number: config.pullNumber,
  };

  const isHelpCommand =
    /^help\b/i.test(instruction) || instruction.length === 0;
  const isReviewCommand =
    !isHelpCommand && /^(full\s+)?review\b/i.test(instruction);
  const dismissMatch =
    isHelpCommand || isReviewCommand
      ? null
      : /^dismiss(?:\b[:\s]*(.*))?$/is.exec(instruction);
  const fixMatch =
    isHelpCommand || isReviewCommand || dismissMatch
      ? null
      : /^fix\b[:\s]*(.*)/is.exec(instruction);

  const isReviewThread =
    config.eventName === "pull_request_review_comment" ||
    comment.inReplyToId !== undefined ||
    Boolean(comment.path);
  const threadCtx = isReviewThread
    ? await resolveInlineThreadContext(octokit, ref, comment, logger, {
        isFix: Boolean(fixMatch),
      })
    : undefined;
  const reply = makeReplySink(octokit, ref, threadCtx?.replyRootCommentId);

  if (isHelpCommand) {
    await reply.post(HELP);
    return;
  }

  const expectedRepo = `${config.owner}/${config.repo}`;

  // Fail closed before any ack, reviewer preload, credential resolution, or
  // PR-head checkout: chat commands run with base-repo credentials and
  // potentially tool-capable agents, so fork PRs (including deleted forks with
  // head.repo === null) must be refused regardless of whether the calling
  // workflow gated forks (INF-9039).
  let initialPr: Awaited<ReturnType<Octokit["pulls"]["get"]>>["data"];
  try {
    ({ data: initialPr } = await octokit.pulls.get(ref));
  } catch (err) {
    const what = isReviewCommand
      ? "re-review"
      : dismissMatch
        ? "dismissal"
        : fixMatch
          ? "fix"
          : "answer";
    if (isReviewCommand) process.exitCode = 1;
    try {
      await postFailure(reply, what, err, logger);
    } catch (postErr) {
      logger.warn("Could not post chat failure comment", {
        what,
        error: postErr instanceof Error ? postErr.message : String(postErr),
      });
    }
    if (isReviewCommand) throw err;
    return;
  }

  if (!isSameRepoPull(initialPr, expectedRepo)) {
    logger.warn("Refusing @loupe command on fork PR", {
      command: isReviewCommand
        ? "review"
        : dismissMatch
          ? "dismiss"
          : fixMatch
            ? "fix"
            : "question",
      headRepo: initialPr.head?.repo?.full_name ?? null,
      baseRepo: initialPr.base?.repo?.full_name ?? null,
      expectedRepo,
    });
    await reply.post(
      fixMatch
        ? "I can't push fixes to a fork's branch. Please pull the change in yourself."
        : FORK_CHAT_REFUSAL,
    );
    return;
  }

  if (dismissMatch) {
    logger.info("Chat command: dismiss", {
      inThread: isReviewThread,
      actor: comment.login,
    });
    if (!isReviewThread) {
      await reply.post(
        "`@loupe dismiss` can only be used inside a Loupe review thread. Reply directly on the finding thread you want to dismiss.",
      );
      return;
    }
    if (!threadCtx?.loupeThread) {
      await reply.post("I can only dismiss Loupe-authored review threads.");
      return;
    }
    const priorReplies = threadCtx.loupeThread.replies.filter(
      (r) =>
        (comment.id === undefined || r.id !== comment.id) &&
        (comment.htmlUrl === undefined || r.url !== comment.htmlUrl),
    );
    let selfLogin: string | undefined;
    if (
      threadCtx.loupeThread.isResolved &&
      priorReplies.length > 0 &&
      typeof getSelfLogin === "function"
    ) {
      try {
        selfLogin = await getSelfLogin(octokit);
      } catch {
        selfLogin = undefined;
      }
    }
    const alreadyHasDismissalMarker = priorReplies.some(
      (r) =>
        Boolean(parseTrustedDismissalReply(r.body)) &&
        (selfLogin ? isSameActor(r.author, selfLogin) : isBotLogin(r.author)),
    );
    if (threadCtx.loupeThread.isResolved && alreadyHasDismissalMarker) {
      await reply.post("This Loupe review thread is already dismissed.");
      return;
    }
    const rawReason = dismissMatch[1]?.trim() || undefined;
    const cleanReason = rawReason
      ?.replace(/<!--|-->/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 200);
    const marker = formatDismissalMarker(comment.login, cleanReason);
    const confirmation = cleanReason
      ? `✅ Dismissed by @${comment.login} (${cleanReason}). Loupe will not re-raise this finding on this PR.\n\n${marker}`
      : `✅ Dismissed by @${comment.login}. Loupe will not re-raise this finding on this PR.\n\n${marker}`;
    try {
      if (!threadCtx.loupeThread.isResolved) {
        await resolveReviewThread(octokit, threadCtx.loupeThread.threadId);
      }
      await reply.post(confirmation);
    } catch (err) {
      await postFailure(reply, "dismissal", err, logger);
    }
    return;
  }

  if (isReviewCommand) {
    logger.info("Chat command: review");
    const ackId = await reply.post("🔍 On it: re-reviewing this PR.");
    let outcomes: readonly ReviewerOutcome[] | undefined;
    try {
      const initialClosure = closureMessageIfPrNotOpen({
        merged: Boolean(initialPr.merged),
        state: initialPr.state,
      });
      if (initialClosure) {
        logger.warn("Skipping re-review: PR no longer open", {
          merged: Boolean(initialPr.merged),
          state: initialPr.state,
        });
        await reply.update(ackId, initialClosure);
        return [];
      }
      // Load reviewers from the trusted base checkout BEFORE switching workdir
      // to the PR head, so a PR branch cannot tamper with reviewer definitions
      // or break older branches that predate `.loupe/config.json`.
      const prefetchedReviewers = config.configPath
        ? loadReviewers(config.configPath)
        : undefined;
      const hasPrHead = checkoutPrHeadForRead(
        config.workdir,
        ref.pull_number,
        initialPr.head.sha,
        logger,
        config.token,
      );
      const fallbackWorkdir = hasPrHead
        ? undefined
        : mkdtempSync(join(tmpdir(), "loupe-review-"));
      try {
        // Reviewer failures are already reported per reviewer by runReviews;
        // only a setup error reaches the catch below. Outcomes are returned so
        // main() can surface the run's status even when summary posting throws.
        outcomes = await runReviews(
          fallbackWorkdir ? { ...config, workdir: fallbackWorkdir } : config,
          logger,
          {
            full: true,
            agentic: hasPrHead ? undefined : false,
            checkoutValid: hasPrHead,
            checkedOutSha: hasPrHead ? initialPr.head.sha : undefined,
            prefetchedReviewers,
          },
        );
      } finally {
        if (fallbackWorkdir) {
          rmSync(fallbackWorkdir, { recursive: true, force: true });
        }
      }
      if (outcomes.some((o) => !o.ok)) process.exitCode = 1;
      const { data: pr } = await octokit.pulls.get(ref);
      // Apply the same freshness rule as the combined-summary gate (issue #39):
      // the re-review was an explicit request, so the ack should still resolve,
      // but if the PR merged or closed while the reviewers ran, do not post the
      // verdict summary onto a dead PR.
      const closure = closureMessageIfPrNotOpen({
        merged: Boolean(pr.merged),
        state: pr.state,
      });
      if (closure) {
        logger.warn(
          "Skipping re-review completion verdict: PR no longer open",
          {
            merged: Boolean(pr.merged),
            state: pr.state,
          },
        );
        await reply.update(ackId, closure);
      } else {
        const reviewedHeadSha =
          outcomes.find(
            (o): o is Extract<ReviewerOutcome, { ok: true }> =>
              o.ok && Boolean(o.result.reviewedHeadSha),
          )?.result.reviewedHeadSha ?? initialPr.head.sha;
        await reply.update(
          ackId,
          renderReviewCompletion(outcomes, reviewedHeadSha, config.dirs),
        );
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      logger.error("Chat command failed: review", { error: reason });
      process.exitCode = 1;
      await reply.update(
        ackId,
        err instanceof CombinedSummaryPublicationError
          ? `⚠️ Re-review finished, but Loupe could not publish the combined summary: ${reason.slice(0, 500)}\n\nSee the Actions run logs for details.`
          : `⚠️ Loupe could not complete the re-review: ${reason.slice(0, 500)}\n\nSee the Actions run logs for details.`,
      );
      throw err;
    }
    return outcomes;
  }

  if (fixMatch) {
    logger.info("Chat command: fix", { inThread: isReviewThread });
    const ackId = await reply.post(
      isReviewThread
        ? "🔧 Got it: preparing the fix for this review thread."
        : "🔧 Got it: preparing the fix and collecting the current findings.",
    );
    try {
      if (initialPr.merged || initialPr.state === "closed") {
        await reply.update(
          ackId,
          "⏸️ This PR is no longer open, so I did not apply or push a fix.",
        );
        return;
      }
      const requested = fixMatch[1]?.trim() ?? "";
      let findings: readonly OpenLoupeFinding[] | undefined;
      let findingsHead: string | undefined;
      let extraInstruction: string | undefined;

      if (isReviewThread && threadCtx?.promptContext) {
        // Thread-scoped fix: target ONLY this single review thread's finding.
        findingsHead = initialPr.head.sha;
        if (threadCtx.loupeThread) {
          const t = threadCtx.loupeThread;
          findings = [
            {
              reviewer: t.reviewer,
              path: t.path,
              ...(t.line !== null ? { line: t.line } : {}),
              body: [t.title, t.body].filter(Boolean).join("\n\n"),
              sha: t.sha,
              url: t.url,
              ...(t.fingerprint ? { fingerprint: t.fingerprint } : {}),
            },
          ];
          if (requested && !/^all$/i.test(requested)) {
            extraInstruction = requested;
          }
          const loc = t.line !== null ? `${t.path}:${t.line}` : t.path;
          await reply.update(
            ackId,
            `🔧 Fixing this thread finding on \`${loc}\`. I'll reply here when the commit is pushed.`,
          );
        } else {
          await reply.update(
            ackId,
            `🔧 Working on the fix for this review thread on \`${threadCtx.promptContext.path}\`. I'll reply here when the commit is pushed.`,
          );
        }
        await runFix(
          config,
          octokit,
          ref,
          findings
            ? `fix finding on ${threadCtx.promptContext.path}`
            : requested ||
                `fix review thread on ${threadCtx.promptContext.path}`,
          logger,
          findings,
          findingsHead,
          {
            reply,
            threadContext: threadCtx.promptContext,
            ...(extraInstruction ? { extraInstruction } : {}),
          },
        );
        return;
      }

      if (!requested || /^all$/i.test(requested)) {
        findingsHead = initialPr.head.sha;
        const configured = config.configPath
          ? loadReviewers(config.configPath)
              .filter(
                (reviewer) =>
                  !config.reviewerFilter ||
                  reviewer.name === config.reviewerFilter,
              )
              .map((reviewer) => reviewer.name)
          : ["default"];
        findings = await listOpenLoupeFindings(
          octokit,
          ref,
          initialPr.head.sha,
          new Set(configured),
        );
        if (findings.length === 0) {
          await reply.update(
            ackId,
            "✅ There are no open Loupe findings for the current PR head.",
          );
          return;
        }
      }
      await reply.update(
        ackId,
        findings
          ? `🔧 Fixing ${findings.length} open finding${findings.length === 1 ? "" : "s"} from ${new Set(findings.map((finding) => finding.reviewer)).size} reviewer${new Set(findings.map((finding) => finding.reviewer)).size === 1 ? "" : "s"}. I'll update this PR when the commit is pushed.`
          : "🔧 Working on the requested change now. I'll update this PR when the commit is pushed.",
      );
      await runFix(
        config,
        octokit,
        ref,
        findings ? "fix all open Loupe findings" : requested,
        logger,
        findings,
        findingsHead,
        { reply },
      );
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      logger.error("Chat command failed: fix", { error: reason });
      try {
        await reply.update(
          ackId,
          `⚠️ I couldn't complete the fix: ${reason.slice(0, 500)}\n\nSee the Actions run logs for details.`,
        );
      } catch (postErr) {
        logger.warn("Could not post fix failure comment", {
          error: postErr instanceof Error ? postErr.message : String(postErr),
        });
      }
      process.exitCode = 1;
      throw err;
    }
    return;
  }

  // Free-form question -> answer agentically with checkout access when
  // available, falling back to a bounded inline diff in an isolated temp dir
  // otherwise (so a failed PR-head checkout can never expose stale base files).
  logger.info("Chat question", {
    chars: instruction.length,
    inThread: isReviewThread,
  });
  let chatDiffPath: string | undefined;
  let headlessWorkdir: string | undefined;
  try {
    const harness = getHarness(config.harnessName);
    const customApiKeyEnvs =
      harness.name === "pi" ? whipApiKeyEnvs(config.whipConfig) : [];
    const credentialKeys =
      customApiKeyEnvs.length > 0
        ? [...new Set([...harness.credentialKeys, ...customApiKeyEnvs])]
        : harness.credentialKeys;
    const env = await resolveCredentials(credentialKeys, config.providers);
    const pull = await fetchPullContext(octokit, ref);
    const agenticChat = checkoutPrHeadForRead(
      config.workdir,
      ref.pull_number,
      pull.headSha,
      logger,
      config.token,
    );
    chatDiffPath = agenticChat ? writeDiffFile(pull.files, logger) : undefined;
    const chatWorkdir = agenticChat
      ? config.workdir
      : (headlessWorkdir = mkdtempSync(join(tmpdir(), "loupe-chat-")));
    let resolvedModel: string | undefined;
    const usage = createUsageTracker();
    const stdout = await harness.review({
      systemPrompt: buildChatSystemPrompt({ agentic: agenticChat }),
      userPrompt: buildChatUserPrompt(instruction, pull.files, {
        diffPath: chatDiffPath,
        ...(threadCtx?.promptContext
          ? { threadContext: threadCtx.promptContext }
          : {}),
      }),
      model: config.model,
      agentic: agenticChat,
      allowedReadPaths: chatDiffPath ? [chatDiffPath] : undefined,
      workdir: chatWorkdir,
      env,
      whipConfig: config.whipConfig,
      maxTurns: config.maxTurns ? Math.min(config.maxTurns, 10) : 10,
      reasoning: config.reasoning,
      cacheKey:
        config.promptCache !== false
          ? `loupe/${config.owner}/${config.repo}/chat`
          : undefined,
      trace: usage.trace,
      onResolvedModel: (m) => {
        resolvedModel = m;
      },
      logger,
    });
    const modelUsed = resolvedModel ?? config.model;
    const displayModel = modelUsed ? formatModelDisplay(modelUsed) : "";
    usage.log(
      logger,
      "Chat usage",
      displayModel ? { model: displayModel } : undefined,
    );
    const sanitized = sanitizeChatOutput(stdout);
    const answer = sanitized
      ? displayModel
        ? `${sanitized}\n\n<sub>Model: \`${displayModel}\`</sub>`
        : sanitized
      : "I couldn't produce an answer for that.";
    await reply.post(answer);
  } catch (err) {
    try {
      await postFailure(reply, "answer", err, logger);
    } catch (postErr) {
      logger.warn("Could not post chat failure comment", {
        error: postErr instanceof Error ? postErr.message : String(postErr),
      });
    }
    if (err instanceof HarnessError) {
      process.exitCode = 1;
      throw err;
    }
  } finally {
    removeDiffFile(chatDiffPath);
    if (headlessWorkdir) {
      try {
        rmSync(headlessWorkdir, { recursive: true, force: true });
      } catch {
        // Best-effort temp cleanup.
      }
    }
  }
}

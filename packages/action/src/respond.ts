import { spawn, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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
  listOpenLoupeFindings,
  makeOctokit,
  postIssueComment,
  removeDiffFile,
  updateIssueComment,
  writeDiffFile,
  type OpenLoupeFinding,
  type PullRef,
  type ReviewResult,
} from "@loupe/core";
import { resolveCredentials } from "@loupe/credentials";
import { getHarness } from "@loupe/harness";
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

const MENTION = /@loupe\b/i;

/**
 * Post a visible failure comment so a command that throws after its ack never
 * reads as silence. The full stack lives in the Actions run logs; the comment
 * carries the short reason so a maintainer knows it errored (and where to look).
 */
async function postFailure(
  octokit: Octokit,
  ref: PullRef,
  what: string,
  err: unknown,
  logger: Logger,
): Promise<void> {
  const reason = err instanceof Error ? err.message : String(err);
  logger.error(`Chat command failed: ${what}`, { error: reason });
  await postIssueComment(
    octokit,
    ref,
    `⚠️ I couldn't complete the ${what} — ${reason.slice(0, 500)}\n\nSee the Actions run logs for details.`,
  );
}

/** One reviewer's line in the re-review completion comment. */
function outcomeLine(o: ReviewerOutcome): string {
  if (!o.ok) return `**${o.name}**: ⚠️ failed (see the failure comment)`;
  const r: ReviewResult = o.result;
  if (r.skipped) {
    return `**${o.name}**: ⏸️ skipped (PR ${skipReasonText(r.skipped.reason)})`;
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
  return `**${o.name}**: ${verdict}${r.requestedChanges ? " (changes requested)" : ""}`;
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
- \`@loupe review\` — re-review the whole PR now.
- \`@loupe fix\` — fix all open Loupe findings and push one commit.
- \`@loupe fix <what to change>\` — make a specific change and push a commit.
- \`@loupe <question>\` — ask about this PR (e.g. "is the retry loop safe?").
- \`@loupe help\` — this message.`;

/** Run a git command in the checkout; returns trimmed stdout ("" on failure). */
function git(cwd: string, args: readonly string[]): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  return res.status === 0 ? res.stdout.trim() : "";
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
        output: err.message.replaceAll(token, "[REDACTED]"),
      });
    });
    child.on("close", (code) => {
      finish({
        ok: code === 0,
        output: out
          .trim()
          .slice(-FIX_VERIFY_MAX_CHARS)
          .replaceAll(token, "[REDACTED]"),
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
): Promise<void> {
  const { data: pr } = await octokit.pulls.get(ref);
  if (pr.merged || pr.state === "closed") {
    await postIssueComment(
      octokit,
      ref,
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
    await postIssueComment(
      octokit,
      ref,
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
  git(cwd, ["checkout", "-B", headRef, originalHead]);

  const harness = getHarness(config.harnessName);
  const customApiKeyEnv =
    harness.name === "pi" ? config.whipConfig?.provider.apiKeyEnv : undefined;
  const credentialKeys =
    customApiKeyEnv && !harness.credentialKeys.includes(customApiKeyEnv)
      ? [...harness.credentialKeys, customApiKeyEnv]
      : harness.credentialKeys;
  const env = await resolveCredentials(credentialKeys, config.providers);
  const pull = await fetchPullContext(octokit, ref);
  const diffPath = writeDiffFile(pull.files, logger);
  let verifyNote = "";
  try {
    logger.info("Fix: running agentic harness", { chars: instruction.length });
    await harness.review({
      systemPrompt: buildFixSystemPrompt(),
      userPrompt: findings
        ? buildFixFindingsUserPrompt(findings, pull.files, { diffPath })
        : buildFixUserPrompt(instruction, pull.files, { diffPath }),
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
      logger,
    });

    if (!git(cwd, ["status", "--porcelain"])) {
      await postIssueComment(
        octokit,
        ref,
        "I looked at it but didn't make any changes — nothing to fix, or I wasn't sure how.",
      );
      return;
    }

    // If the repo workflow supplies a trusted verifyCommand, run it after the
    // edit; on failure give the agent one repair pass with the diagnostics.
    if (config.verifyCommand) {
      let check = await runFixVerify(cwd, config.verifyCommand, config.token);
      if (!check.ok) {
        logger.info("Fix verifyCommand failed; running one repair pass", {
          cmd: config.verifyCommand,
        });
        await harness.review({
          systemPrompt: buildFixSystemPrompt(),
          userPrompt: [
            `The verification command (\`${config.verifyCommand}\`) failed after your edit. Fix the errors below without undoing the requested fix:`,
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
          logger,
        });
        check = await runFixVerify(cwd, config.verifyCommand, config.token);
      }
      verifyNote = check.ok
        ? " (`verify-command` passed)"
        : " (⚠️ `verify-command` still reported errors — check CI)";
    }
  } finally {
    removeDiffFile(diffPath);
  }

  if (!git(cwd, ["status", "--porcelain"])) {
    await postIssueComment(
      octokit,
      ref,
      "I looked at it but didn't make any changes — nothing to fix, or I wasn't sure how.",
    );
    return;
  }

  const open = await checkPrOpen(octokit, ref).catch(
    () => ({ open: true }) as const,
  );
  if (!open.open) {
    await postIssueComment(
      octokit,
      ref,
      `⏸️ The PR ${open.reason} while I was working, so I did not push the fix.`,
    );
    return;
  }

  git(cwd, ["config", "user.name", "loupe"]);
  git(cwd, ["config", "user.email", "loupe@users.noreply.github.com"]);
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-m", `loupe: ${instruction.slice(0, 60)}`]);
  const postFetch = gitFetch(cwd, ["origin", headRef], config.token);
  if (postFetch.status !== 0) {
    const stderr = postFetch.stderr.trim().slice(0, 300);
    logger.warn("Fix post-fetch failed", { headRef, stderr });
    throw new Error(
      `Could not verify PR branch \`${headRef}\` before pushing: ${stderr || "git fetch failed"}`,
    );
  }
  if (git(cwd, ["rev-parse", "FETCH_HEAD"]) !== originalHead) {
    await postIssueComment(
      octokit,
      ref,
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
    await postIssueComment(
      octokit,
      ref,
      "I made the change but couldn't push it (branch protection or permissions). The job needs `contents: write`.",
    );
    return;
  }
  const sha = git(cwd, ["rev-parse", "--short", "HEAD"]);
  await postIssueComment(
    octokit,
    ref,
    `✅ Pushed a fix to \`${headRef}\` (\`${sha}\`)${verifyNote}. Re-review with \`@loupe review\`.`,
  );
}

/** The triggering comment plus the actor, read from the GitHub event payload. */
interface CommentEvent {
  body: string;
  authorAssociation: string;
  login: string;
}

/**
 * Cheap pre-filter before the authoritative permission check: these author
 * tiers *may* have push access, so they are worth an API round-trip. Everyone
 * else is denied without one. `author_association` is not itself an authz
 * signal — MEMBER is any org member and COLLABORATOR includes read/triage-only
 * users — so it never stands in for the real repository permission level.
 */
const MAYBE_TRUSTED_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

/** Repository permission levels that grant push access (GitHub's `permission`). */
const PUSH_PERMISSIONS = new Set(["admin", "write"]);

/**
 * Authoritative authz for chat: the command reaches agent execution, the full
 * job secret set, and a branch push, so the actor must hold real push access
 * (`admin`/`write`) on the repo — not merely an org membership or a read-only
 * collaborator slot. Fails closed: any API error denies.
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

/** Extract the triggering comment and its actor from the GitHub event payload. */
function readCommentEvent(eventPath: string): CommentEvent | undefined {
  const event: unknown = JSON.parse(readFileSync(eventPath, "utf8"));
  const parsed = z
    .object({
      comment: z
        .object({
          body: z.string(),
          author_association: z.string(),
          user: z.object({ login: z.string() }),
        })
        .optional(),
    })
    .safeParse(event);
  if (!parsed.success || !parsed.data.comment) return undefined;
  const { body, author_association, user } = parsed.data.comment;
  return { body, authorAssociation: author_association, login: user.login };
}

/**
 * Handle an `@loupe` mention on a PR comment: dispatch a command
 * (`review` / `help`) or answer a free-form question grounded in the diff.
 * A comment without the mention is ignored.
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
  // gate. Ignore silently — a comment reply here is an unauth-triggerable write.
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

  if (/^help\b/i.test(instruction) || instruction.length === 0) {
    await postIssueComment(octokit, ref, HELP);
    return;
  }

  const isReviewCommand = /^(full\s+)?review\b/i.test(instruction);
  const fixMatch = isReviewCommand
    ? null
    : /^fix\b[:\s]*(.*)/is.exec(instruction);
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
    const what = isReviewCommand ? "re-review" : fixMatch ? "fix" : "answer";
    if (isReviewCommand) process.exitCode = 1;
    try {
      await postFailure(octokit, ref, what, err, logger);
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
      command: isReviewCommand ? "review" : fixMatch ? "fix" : "question",
      headRepo: initialPr.head?.repo?.full_name ?? null,
      baseRepo: initialPr.base?.repo?.full_name ?? null,
      expectedRepo,
    });
    await postIssueComment(
      octokit,
      ref,
      fixMatch
        ? "I can't push fixes to a fork's branch. Please pull the change in yourself."
        : FORK_CHAT_REFUSAL,
    );
    return;
  }

  if (isReviewCommand) {
    logger.info("Chat command: review");
    const ackId = await postIssueComment(
      octokit,
      ref,
      "🔍 On it — re-reviewing this PR.",
    );
    let outcomes: readonly ReviewerOutcome[] | undefined;
    try {
      const initialClosure = closureMessageIfPrNotOpen({
        merged: Boolean(initialPr.merged),
        state: initialPr.state,
      });
      if (initialClosure) {
        logger.warn("Skipping re-review — PR no longer open", {
          merged: Boolean(initialPr.merged),
          state: initialPr.state,
        });
        await updateIssueComment(octokit, ref, ackId, initialClosure);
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
      // the re-review was an explicit request, so the ack should still resolve —
      // but if the PR merged or closed while the reviewers ran, do not post the
      // verdict summary onto a dead PR. A short closure message resolves the ack
      // without carrying findings. This reuses the fetch already needed for the
      // header SHA, so it adds no API call.
      const closure = closureMessageIfPrNotOpen({
        merged: Boolean(pr.merged),
        state: pr.state,
      });
      if (closure) {
        logger.warn(
          "Skipping re-review completion verdict — PR no longer open",
          {
            merged: Boolean(pr.merged),
            state: pr.state,
          },
        );
        await updateIssueComment(octokit, ref, ackId, closure);
      } else {
        await updateIssueComment(
          octokit,
          ref,
          ackId,
          renderReviewCompletion(outcomes, pr.head.sha, config.dirs),
        );
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      logger.error("Chat command failed: review", { error: reason });
      process.exitCode = 1;
      await updateIssueComment(
        octokit,
        ref,
        ackId,
        err instanceof CombinedSummaryPublicationError
          ? `⚠️ Re-review finished, but Loupe could not publish the combined summary — ${reason.slice(0, 500)}\n\nSee the Actions run logs for details.`
          : `⚠️ Loupe could not complete the re-review — ${reason.slice(0, 500)}\n\nSee the Actions run logs for details.`,
      );
      // Re-throw so main()'s .catch writes status (failed, or the recovered
      // reviewer kind for a quota/rate-limit failure whose summary post threw).
      // Without this, a chat review that fails to start leaves status empty —
      // the same silent-green gap this PR targets, since exitCode=1 is masked
      // by the default continue-on-error: true.
      throw err;
    }
    return outcomes;
  }

  if (fixMatch) {
    logger.info("Chat command: fix");
    const ackId = await postIssueComment(
      octokit,
      ref,
      "🔧 Got it — preparing the fix and collecting the current findings.",
    );
    try {
      if (initialPr.merged || initialPr.state === "closed") {
        await updateIssueComment(
          octokit,
          ref,
          ackId,
          "⏸️ This PR is no longer open, so I did not apply or push a fix.",
        );
        return;
      }
      const requested = fixMatch[1]?.trim() ?? "";
      let findings: readonly OpenLoupeFinding[] | undefined;
      let findingsHead: string | undefined;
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
          await updateIssueComment(
            octokit,
            ref,
            ackId,
            "✅ There are no open Loupe findings for the current PR head.",
          );
          return;
        }
      }
      await updateIssueComment(
        octokit,
        ref,
        ackId,
        findings
          ? `🔧 Fixing ${findings.length} open finding${findings.length === 1 ? "" : "s"} from ${new Set(findings.map((finding) => finding.reviewer)).size} reviewer${new Set(findings.map((finding) => finding.reviewer)).size === 1 ? "" : "s"}. I’ll update this PR when the commit is pushed.`
          : "🔧 Working on the requested change now. I’ll update this PR when the commit is pushed.",
      );
      await runFix(
        config,
        octokit,
        ref,
        findings ? "fix all open Loupe findings" : requested,
        logger,
        findings,
        findingsHead,
      );
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      logger.error("Chat command failed: fix", { error: reason });
      await updateIssueComment(
        octokit,
        ref,
        ackId,
        `⚠️ I couldn't complete the fix — ${reason.slice(0, 500)}\n\nSee the Actions run logs for details.`,
      );
    }
    return;
  }

  // Free-form question → answer agentically with checkout access when
  // available, falling back to a bounded inline diff in an isolated temp dir
  // otherwise (so a failed PR-head checkout can never expose stale base files).
  logger.info("Chat question", { chars: instruction.length });
  let chatDiffPath: string | undefined;
  let headlessWorkdir: string | undefined;
  try {
    const harness = getHarness(config.harnessName);
    const customApiKeyEnv =
      harness.name === "pi" ? config.whipConfig?.provider.apiKeyEnv : undefined;
    const credentialKeys =
      customApiKeyEnv && !harness.credentialKeys.includes(customApiKeyEnv)
        ? [...harness.credentialKeys, customApiKeyEnv]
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
    const stdout = await harness.review({
      systemPrompt: buildChatSystemPrompt({ agentic: agenticChat }),
      userPrompt: buildChatUserPrompt(instruction, pull.files, {
        diffPath: chatDiffPath,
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
      logger,
    });
    const answer = stdout.trim() || "I couldn't produce an answer for that.";
    await postIssueComment(octokit, ref, answer);
  } catch (err) {
    await postFailure(octokit, ref, "answer", err, logger);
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

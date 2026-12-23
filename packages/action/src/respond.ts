import { spawn, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";

import {
  buildChatSystemPrompt,
  buildChatUserPrompt,
  buildFixFindingsUserPrompt,
  buildFixRepairUserPrompt,
  buildFixSystemPrompt,
  buildFixUserPrompt,
  checkPrOpen,
  dismissStaleLoupeRequestChanges,
  fetchPullContext,
  formatDismissalMarker,
  formatModelDisplay,
  formatModelList,
  getSelfLogin,
  isAuthorizedDismissalActor,
  isBotLogin,
  isResolveForbiddenError,
  isSameActor,
  listLoupeThreads,
  listOpenLoupeFindings,
  makeOctokit,
  parseFindingMarker,
  parseLoupeThreadComment,
  parseTrustedDismissalReply,
  postIssueComment,
  removeDiffFile,
  replyToReviewComment,
  resolveEffectiveCacheRetention,
  resolveReviewThread,
  shouldRunVerifyCommand,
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
  resolveWhipTargetForCli,
  whipApiKeyEnvs,
  type HarnessTraceEvent,
  type WhipConfig,
} from "@loupe/harness";
import type { Logger } from "@loupe/logger";
import type { Octokit } from "@octokit/rest";
import { z } from "zod";

import type { Config } from "./config";
import {
  CombinedSummaryPublicationError,
  ReviewSignalAbortError,
  ReviewSupersededError,
  runReviews,
  skipReasonText,
  type ReviewerOutcome,
} from "./orchestrate";
import { loadReviewers, type Reviewer } from "./reviewers";
import { summarizeTrace } from "./trace";

const MENTION = /@loupe\b/i;

type ReplySink = {
  readonly post: (body: string) => Promise<number>;
  readonly update: (
    commentId: number,
    body: string,
    signal?: AbortSignal,
    opts?: { readonly noRetry?: boolean },
  ) => Promise<void>;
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
      update: async (commentId, body, signal, opts) => {
        if (typeof octokit.pulls?.updateReviewComment === "function") {
          if (signal || opts) {
            await updateReviewComment(
              octokit,
              ref,
              commentId,
              body,
              signal,
              opts,
            );
          } else {
            await updateReviewComment(octokit, ref, commentId, body);
          }
        } else if (signal || opts) {
          await replyToReviewComment(
            octokit,
            ref,
            replyRootCommentId,
            body,
            signal,
            opts,
          );
        } else {
          await replyToReviewComment(octokit, ref, replyRootCommentId, body);
        }
      },
    };
  }
  return {
    post: (body) => postIssueComment(octokit, ref, body),
    update: (commentId, body, signal, opts) =>
      signal || opts
        ? updateIssueComment(octokit, ref, commentId, body, signal, opts)
        : updateIssueComment(octokit, ref, commentId, body),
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

/**
 * Why a reviewer produced no review this run (title rule or empty incremental
 * delta), so the completion reply never reports it as a clean verdict. The
 * summary strings mirror the orchestrator's not-run results.
 */
function notRunReason(r: ReviewResult): string | undefined {
  if (r.skipped) return undefined;
  if (
    r.titleSkipped ||
    r.summary === "Skipped by title rule." ||
    r.summary.startsWith("Skipped: PR title matches skipTitlePatterns")
  ) {
    return "skipped by PR title rule";
  }
  if (
    r.inlineCount === 0 &&
    r.summary.startsWith("No in-scope changes since")
  ) {
    return "no new in-scope changes since the last review";
  }
  return undefined;
}

/** One reviewer's line in the re-review completion comment. */
function outcomeLine(o: ReviewerOutcome): string {
  if (!o.ok) return `**${o.name}**: ⚠️ failed (see the failure comment)`;
  const r: ReviewResult = o.result;
  const modelChip = formatOutcomeModelChip(r.diagnostics);
  if (r.skipped) {
    return `**${o.name}**${modelChip}: ⏸️ skipped (PR ${skipReasonText(r.skipped.reason)})`;
  }
  const notRun = notRunReason(r);
  if (notRun) return `**${o.name}**: ➖ not run (${notRun})`;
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
 * the ack is still resolved - but with a short closure message instead of the
 * verdict summary, so findings never land on a dead PR (issue #39). Returns the
 * closure message, or `undefined` when the PR is still open (post the verdict).
 * Pure so the gate is unit-testable without a network mock.
 */
export function closureMessageIfPrNotOpen(pr: {
  merged: boolean;
  state: string;
}): string | undefined {
  if (pr.merged) {
    return "⏸️ Re-review ran, but the PR merged before loupe could publish - nothing was posted.";
  }
  if (pr.state === "closed") {
    return "⏸️ Re-review ran, but the PR closed before loupe could publish - nothing was posted.";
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
  options?: { readonly summarySkippedReason?: string },
): string {
  const active = outcomes.filter((o) => !isOutOfScopeOutcome(o));
  const outOfScope = outcomes.filter((o) => isOutOfScopeOutcome(o));
  const noneInScope = outcomes.length > 0 && active.length === 0;
  const allSkipped =
    outcomes.length > 0 &&
    outcomes.every((o) => o.ok && o.result.skipped !== undefined);
  // No in-scope reviewer actually reviewed (title rule or empty delta).
  const noneRan =
    active.length > 0 &&
    active.every((o) => o.ok && notRunReason(o.result) !== undefined);

  const parts: string[] = [
    noneRan
      ? `⏭️ Re-review of \`${headSha.slice(0, 7)}\` skipped: no reviewer ran.`
      : `✅ Re-review of \`${headSha.slice(0, 7)}\` done.`,
  ];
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
  } else if (options?.summarySkippedReason) {
    parts.push(
      "The PR changed before loupe could update the combined summary, so the summary above was left unchanged.",
    );
  } else if (noneRan) {
    parts.push("No reviewer ran, so there is no new verdict.");
  } else {
    parts.push("The combined Loupe summary above was updated in place.");
  }
  return parts.join("\n\n");
}

const HELP = `**loupe commands** (mention \`@loupe\`):
- \`@loupe review\` - re-review the whole PR now (same as \`@loupe review full\`).
- \`@loupe review delta\` - incremental re-review of only what changed since Loupe's last review.
- \`@loupe fix\` - fix all open Loupe findings (or only this thread when invoked inside a review thread) and push one commit.
- \`@loupe fix blockers\` - fix only open Loupe blocker findings and push one commit.
- \`@loupe fix <what to change>\` - make a specific change and push a commit.
- \`@loupe dismiss [reason]\` - dismiss and resolve a Loupe review thread so it is not re-raised on this PR.
- \`@loupe <question>\` - ask about this PR or this review thread.
- \`@loupe help\` - this message.`;

const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";

const SAFE_GIT_CONFIG_ARGS = [
  "-c",
  `core.hooksPath=${NULL_DEVICE}`,
  "-c",
  "core.fsmonitor=false",
  "-c",
  "safe.directory=*",
] as const;

function safeGitEnv(): Record<string, string> {
  return {
    ...verifyEnv(),
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: NULL_DEVICE,
  };
}

function gitSubcommand(args: readonly string[]): string {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "-c" || arg === "-C") {
      i += 1;
      continue;
    }
    if (arg && !arg.startsWith("-")) return arg;
  }
  return args[0] ?? "command";
}

function runSafeGit(
  cwd: string,
  args: readonly string[],
  opts?: { readonly maxBuffer?: number; readonly timeout?: number },
): SpawnSyncReturns<string> {
  return spawnSync("git", [...SAFE_GIT_CONFIG_ARGS, ...args], {
    cwd,
    encoding: "utf8",
    env: safeGitEnv(),
    ...(opts?.maxBuffer !== undefined ? { maxBuffer: opts.maxBuffer } : {}),
    ...(opts?.timeout !== undefined ? { timeout: opts.timeout } : {}),
  });
}

/** Run a git command in the checkout; returns trimmed stdout ("" on failure). */
function git(cwd: string, args: readonly string[]): string {
  const res = runSafeGit(cwd, args);
  return res.status === 0 ? res.stdout.trim() : "";
}

/** Run a git command in the checkout and throw a redacted error if exit status !== 0. */
export function gitOrThrow(
  cwd: string,
  args: readonly string[],
  token?: string,
): string {
  const res = runSafeGit(cwd, args);
  if (res.status !== 0) {
    const stderr = redactGitAuth(
      res.stderr || res.error?.message || "git command failed",
      token,
    )
      .trim()
      .slice(0, 300);
    const subcommand = gitSubcommand(args);
    throw new Error(`git ${subcommand} failed: ${stderr || "unknown error"}`);
  }
  return res.stdout.trim();
}

const GIT_LIST_MAX_BUFFER = 16 * 1024 * 1024;
const GIT_CLEAN_CHUNK_SIZE = 200;

/** List current untracked, non-ignored repo-relative file paths (fails closed on git error). */
function listUntrackedFilesOrThrow(cwd: string): Set<string> {
  const res = runSafeGit(
    cwd,
    ["ls-files", "--others", "--exclude-standard", "-z"],
    { maxBuffer: GIT_LIST_MAX_BUFFER },
  );
  if (res.status !== 0) {
    const stderr = (res.stderr || res.error?.message || "git ls-files failed")
      .trim()
      .slice(0, 300);
    throw new Error(`git ls-files failed: ${stderr}`);
  }
  if (!res.stdout) return new Set();
  return new Set(res.stdout.split("\0").filter((p) => p.length > 0));
}

type InitialUntrackedEntry =
  | {
      readonly kind: "file";
      readonly content: Buffer;
      readonly mode: number;
      readonly digest: string;
    }
  | {
      readonly kind: "symlink";
      readonly target: string;
      readonly digest: string;
    };

function hashEntry(prefix: string, data: Buffer | string): string {
  return createHash("sha256").update(prefix).update(data).digest("hex");
}

/**
 * Snapshot pre-existing untracked, non-ignored files with their original bytes
 * (or symlink targets) and digests. Immutable and fail-closed so rollback can
 * delete only newly created untracked files and restore pre-existing ones.
 */
function snapshotInitialUntrackedOrThrow(
  cwd: string,
): ReadonlyMap<string, InitialUntrackedEntry> {
  const snapshot = new Map<string, InitialUntrackedEntry>();
  for (const relPath of listUntrackedFilesOrThrow(cwd)) {
    const absPath = join(cwd, relPath);
    const st = lstatSync(absPath);
    if (st.isSymbolicLink()) {
      const target = readlinkSync(absPath);
      snapshot.set(relPath, {
        kind: "symlink",
        target,
        digest: hashEntry("symlink:", target),
      });
    } else if (st.isFile()) {
      const content = readFileSync(absPath);
      snapshot.set(relPath, {
        kind: "file",
        content,
        mode: st.mode & 0o777,
        digest: hashEntry("file:", content),
      });
    } else {
      throw new Error(
        `Unsupported pre-existing untracked entry at ${relPath}; refusing to snapshot for rollback.`,
      );
    }
  }
  return snapshot;
}

/** Snapshot current untracked, non-ignored repo-relative files with content digests (fail-closed). */
function snapshotUntrackedDigestsOrThrow(cwd: string): Map<string, string> {
  const snapshot = new Map<string, string>();
  for (const relPath of listUntrackedFilesOrThrow(cwd)) {
    const absPath = join(cwd, relPath);
    try {
      const st = lstatSync(absPath);
      if (st.isSymbolicLink()) {
        snapshot.set(relPath, hashEntry("symlink:", readlinkSync(absPath)));
      } else if (st.isFile()) {
        snapshot.set(relPath, hashEntry("file:", readFileSync(absPath)));
      } else {
        snapshot.set(relPath, `stat:${st.size}:${st.mtimeMs}`);
      }
    } catch {
      snapshot.set(relPath, "unreadable");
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

/** Verify tracked working tree and index have no uncommitted changes (fail-closed). */
function assertCleanTrackedTree(repoRoot: string): void {
  const res = runSafeGit(
    repoRoot,
    ["status", "--porcelain", "--untracked-files=no"],
    { maxBuffer: GIT_LIST_MAX_BUFFER },
  );
  if (res.status !== 0) {
    const stderr = (res.stderr || res.error?.message || "git status failed")
      .trim()
      .slice(0, 300);
    throw new Error(
      `Could not verify clean git working tree before fix: ${stderr}`,
    );
  }
  if (res.stdout.trim().length > 0) {
    throw new Error(
      "Refusing to run `@loupe fix` on a repository with uncommitted tracked changes.",
    );
  }
}

/** Verify canonical `fixCwd` is an existing directory contained inside canonical `repoRoot`. */
function assertCanonicalFixCwd(repoRoot: string, fixCwd: string): void {
  let realRoot: string;
  try {
    realRoot = realpathSync(repoRoot);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`Could not resolve canonical repository root: ${reason}`);
  }
  if (!existsSync(fixCwd)) {
    throw new Error(
      `Fix working directory does not exist after checkout or edits: ${fixCwd}`,
    );
  }
  let realFixCwd: string;
  try {
    realFixCwd = realpathSync(fixCwd);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Could not resolve canonical fix working directory: ${reason}`,
    );
  }
  if (realFixCwd !== realRoot && !realFixCwd.startsWith(realRoot + sep)) {
    throw new Error(
      `Refusing to operate outside repository root: fix working directory resolves outside ${realRoot}`,
    );
  }
  if (!statSync(realFixCwd).isDirectory()) {
    throw new Error(`Fix working directory is not a directory: ${realFixCwd}`);
  }
}

type GitConfigSnapshot = ReadonlyMap<string, Buffer | null>;

function resolveGitConfigPaths(
  repoRoot: string,
  token?: string,
): {
  readonly required: readonly string[];
  readonly optional: readonly string[];
} {
  const required = new Set<string>();
  const localConfig = resolve(
    repoRoot,
    gitOrThrow(repoRoot, ["rev-parse", "--git-path", "config"], token),
  );
  required.add(localConfig);
  const commonDir = resolve(
    repoRoot,
    gitOrThrow(repoRoot, ["rev-parse", "--git-common-dir"], token),
  );
  required.add(join(commonDir, "config"));

  const optional = new Set<string>();
  const worktreeConfig = resolve(
    repoRoot,
    gitOrThrow(repoRoot, ["rev-parse", "--git-path", "config.worktree"], token),
  );
  if (!required.has(worktreeConfig)) {
    optional.add(worktreeConfig);
  }
  return { required: [...required], optional: [...optional] };
}

function snapshotGitConfigFiles(
  repoRoot: string,
  token?: string,
): GitConfigSnapshot {
  const { required, optional } = resolveGitConfigPaths(repoRoot, token);
  const snapshot = new Map<string, Buffer | null>();
  for (const cfgPath of required) {
    const st = lstatSync(cfgPath);
    if (!st.isFile()) {
      throw new Error(`Unexpected non-regular git config file: ${cfgPath}`);
    }
    snapshot.set(cfgPath, readFileSync(cfgPath));
  }
  for (const cfgPath of optional) {
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(cfgPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        snapshot.set(cfgPath, null);
        continue;
      }
      throw err;
    }
    if (!st.isFile()) {
      throw new Error(`Unexpected non-regular git config file: ${cfgPath}`);
    }
    snapshot.set(cfgPath, readFileSync(cfgPath));
  }
  return snapshot;
}

function findTamperedGitConfigPaths(snapshot: GitConfigSnapshot): string[] {
  const tampered: string[] = [];
  for (const [cfgPath, expectedBytes] of snapshot) {
    if (expectedBytes === null) {
      try {
        lstatSync(cfgPath);
        tampered.push(cfgPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          tampered.push(cfgPath);
        }
      }
      continue;
    }
    try {
      const st = lstatSync(cfgPath);
      if (!st.isFile()) {
        tampered.push(cfgPath);
        continue;
      }
      if (!readFileSync(cfgPath).equals(expectedBytes)) {
        tampered.push(cfgPath);
      }
    } catch {
      tampered.push(cfgPath);
    }
  }
  return tampered;
}

function restoreGitConfigFiles(
  snapshot: GitConfigSnapshot,
  logger: Logger,
): void {
  for (const [cfgPath, expectedBytes] of snapshot) {
    try {
      if (expectedBytes === null) {
        try {
          lstatSync(cfgPath);
          rmSync(cfgPath, { recursive: true, force: true });
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
            throw err;
          }
        }
        continue;
      }
      let needsRestore = false;
      let removeExisting = false;
      let currentIsDir = false;
      try {
        const st = lstatSync(cfgPath);
        if (!st.isFile()) {
          needsRestore = true;
          removeExisting = true;
          currentIsDir = st.isDirectory();
        } else if (!readFileSync(cfgPath).equals(expectedBytes)) {
          needsRestore = true;
        }
      } catch {
        needsRestore = true;
      }
      if (!needsRestore) continue;
      if (removeExisting) {
        rmSync(cfgPath, { recursive: currentIsDir, force: true });
      }
      writeFileSync(cfgPath, expectedBytes);
    } catch (err) {
      logger.warn("Fix rollback could not restore git config file", {
        path: cfgPath,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

const FIX_FAILED_DIFF_MAX_CHARS = 12_000;
const SYMLINK_MAX_HOPS = 32;
const REL_TARGET_END = Symbol("rel-target-end");
const ABS_TARGET_END = Symbol("abs-target-end");

type PathQueueItem = string | typeof REL_TARGET_END | typeof ABS_TARGET_END;

function normalizeExactRepoPath(p: string): string {
  let norm = p;
  while (norm.startsWith("./")) norm = norm.slice(2);
  while (norm.endsWith("/") && norm.length > 1) norm = norm.slice(0, -1);
  return norm;
}

/**
 * True when a repo-relative path points to a protected CI workflow, GitHub
 * Action definition, CODEOWNERS file, or Loupe config path. Case-folding and
 * slash normalization are applied strictly for sensitivity classification,
 * never for allowlist matching.
 */
export function isSensitiveFixPath(relPath: string): boolean {
  let norm = relPath.replace(/\\/g, "/");
  while (norm.startsWith("./")) norm = norm.slice(2);
  while (norm.endsWith("/") && norm.length > 1) norm = norm.slice(0, -1);
  norm = norm.toLowerCase();
  return (
    norm === ".github/workflows" ||
    norm.startsWith(".github/workflows/") ||
    norm === ".github/actions" ||
    norm.startsWith(".github/actions/") ||
    norm === "action.yml" ||
    norm === "action.yaml" ||
    norm === ".github/codeowners" ||
    norm === "codeowners" ||
    norm === "docs/codeowners" ||
    norm === ".loupe" ||
    norm.startsWith(".loupe/") ||
    norm === ".loupe.json"
  );
}

export type BlockedFixPath = {
  readonly path: string;
  readonly reason: "sensitive-path" | "symlink-escape";
  readonly resolvedTarget?: string;
};

/**
 * Inspect repo-relative paths modified or created by `@loupe fix` inside
 * `worktreeRoot`. Blocks edits to protected CI/action/CODEOWNERS/Loupe paths
 * unless exact-matched in `allowedSensitivePaths` (a finding's `path` or a
 * file already in the PR diff), and unconditionally blocks symlink escapes
 * outside `worktreeRoot` (including dangling leaves under symlinked parents)
 * or symlinks aliasing protected paths.
 */
export function findBlockedFixPaths(
  worktreeRoot: string,
  changedPaths: readonly string[],
  allowedSensitivePaths: ReadonlySet<string>,
): BlockedFixPath[] {
  const allowed = new Set<string>();
  for (const p of allowedSensitivePaths) {
    const exact = normalizeExactRepoPath(p);
    if (exact) allowed.add(exact);
  }
  const absRoot = resolve(worktreeRoot);
  const realRoot = existsSync(absRoot) ? realpathSync(absRoot) : absRoot;
  const contains = (parent: string, child: string): boolean =>
    child === parent || child.startsWith(parent + sep);

  const toExactRepoRel = (base: string, targetAbs: string): string =>
    normalizeExactRepoPath(relative(base, targetAbs).split(sep).join("/"));

  // Resolve path components strictly in POSIX filesystem order so intermediate
  // symlinks are expanded before any following `..` is applied (never collapse
  // `..` lexically via `resolve()` before checking symlinks). Fails closed on
  // any escape outside `realRoot`, hop limit, or unresolved symlink ancestor.
  const resolvePosixPath = (
    exactRepoPath: string,
  ):
    | { readonly escaped: true }
    | { readonly escaped: false; readonly resolvedAbs: string } => {
    if (exactRepoPath.startsWith("/")) {
      return { escaped: true };
    }
    const queue: PathQueueItem[] = exactRepoPath.split("/");
    let cur = realRoot;
    const missingTail: string[] = [];
    let hops = 0;
    let absTargetDepth = 0;

    const hasRemainingPathComponent = (): boolean =>
      queue.some(
        (item) => typeof item === "string" && item.length > 0 && item !== ".",
      );

    const currentEffectiveAbs = (): string =>
      missingTail.length > 0 ? join(cur, ...missingTail) : cur;

    while (queue.length > 0) {
      const item = queue.shift();
      if (item === undefined) break;

      if (item === ABS_TARGET_END || item === REL_TARGET_END) {
        if (item === ABS_TARGET_END) {
          absTargetDepth = Math.max(0, absTargetDepth - 1);
        }
        if (absTargetDepth === 0) {
          const eff = currentEffectiveAbs();
          if (!contains(realRoot, eff)) {
            return { escaped: true };
          }
          if (missingTail.length > 0 && hasRemainingPathComponent()) {
            return { escaped: true };
          }
        }
        continue;
      }

      if (item === "" || item === ".") continue;

      if (item === "..") {
        if (missingTail.length > 0) {
          return { escaped: true };
        }
        if (!contains(realRoot, cur)) {
          return { escaped: true };
        }
        const parent = dirname(cur);
        if (!contains(realRoot, parent)) {
          return { escaped: true };
        }
        cur = parent;
        continue;
      }

      if (missingTail.length > 0) {
        missingTail.push(item);
        continue;
      }

      const next = join(cur, item);
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(next);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          missingTail.push(item);
          continue;
        }
        return { escaped: true };
      }

      if (!st.isSymbolicLink()) {
        cur = next;
        continue;
      }

      hops += 1;
      if (hops > SYMLINK_MAX_HOPS) {
        return { escaped: true };
      }
      let linkTarget: string;
      try {
        linkTarget = readlinkSync(next);
      } catch {
        return { escaped: true };
      }
      const targetParts = linkTarget.split("/");
      if (linkTarget.startsWith("/")) {
        cur = sep;
        absTargetDepth += 1;
        queue.unshift(...targetParts, ABS_TARGET_END);
      } else {
        queue.unshift(...targetParts, REL_TARGET_END);
      }
    }

    const finalAbs = currentEffectiveAbs();
    if (!contains(realRoot, finalAbs)) {
      return { escaped: true };
    }
    return { escaped: false, resolvedAbs: finalAbs };
  };

  const blocked: BlockedFixPath[] = [];
  const seen = new Set<string>();

  for (const rawPath of changedPaths) {
    const exact = normalizeExactRepoPath(rawPath);
    if (!exact || seen.has(exact)) continue;
    seen.add(exact);

    const resolved = resolvePosixPath(exact);
    if (resolved.escaped) {
      blocked.push({ path: exact, reason: "symlink-escape" });
      continue;
    }

    const realRel = toExactRepoRel(realRoot, resolved.resolvedAbs);
    if (isSensitiveFixPath(realRel) && !allowed.has(realRel)) {
      blocked.push({
        path: exact,
        reason: "sensitive-path",
        ...(realRel !== exact ? { resolvedTarget: realRel } : {}),
      });
      continue;
    }

    if (isSensitiveFixPath(exact) && !allowed.has(exact)) {
      blocked.push({ path: exact, reason: "sensitive-path" });
    }
  }

  return blocked;
}

/**
 * List all repo-relative paths changed relative to `baselineSha`, including
 * working-tree edits, staged changes, direct commits made by shell-capable
 * harnesses (`HEAD !== baselineSha`), and newly created non-excluded untracked
 * files. Uses `--no-renames` so moved protected paths expose their original
 * deleted path, and fails closed on git errors.
 */
function listFixChangedPaths(
  repoRoot: string,
  baselineSha: string,
  excludedUntracked: ReadonlySet<string>,
): string[] {
  const paths = new Set<string>();
  const diffRes = runSafeGit(
    repoRoot,
    ["diff", "--no-renames", "--name-only", "-z", baselineSha],
    { maxBuffer: GIT_LIST_MAX_BUFFER },
  );
  if (diffRes.status !== 0) {
    const stderr = (
      diffRes.stderr ||
      diffRes.error?.message ||
      "git diff failed"
    )
      .trim()
      .slice(0, 300);
    throw new Error(`git diff failed while inspecting fix changes: ${stderr}`);
  }
  if (diffRes.stdout) {
    for (const p of diffRes.stdout.split("\0")) {
      if (p.length > 0) paths.add(p);
    }
  }
  const cachedRes = runSafeGit(
    repoRoot,
    ["diff", "--no-renames", "--cached", "--name-only", "-z", baselineSha],
    { maxBuffer: GIT_LIST_MAX_BUFFER },
  );
  if (cachedRes.status !== 0) {
    const stderr = (
      cachedRes.stderr ||
      cachedRes.error?.message ||
      "git diff --cached failed"
    )
      .trim()
      .slice(0, 300);
    throw new Error(
      `git diff --cached failed while inspecting fix changes: ${stderr}`,
    );
  }
  if (cachedRes.stdout) {
    for (const p of cachedRes.stdout.split("\0")) {
      if (p.length > 0) paths.add(p);
    }
  }
  for (const p of listUntrackedFilesOrThrow(repoRoot)) {
    if (!excludedUntracked.has(p)) paths.add(p);
  }
  return [...paths].sort();
}

function markdownFenceFor(text: string): string {
  const matches = text.match(/`{3,}/g);
  const longest = matches ? Math.max(...matches.map((m) => m.length)) : 2;
  return "`".repeat(Math.max(3, longest + 1));
}

function formatFixBlockedPathsMessage(
  blocked: readonly BlockedFixPath[],
  headRef: string,
  modelFooter: string,
): string {
  const bullets = blocked.map((entry) => {
    if (entry.reason === "symlink-escape") {
      return `- \`${entry.path}\` (symlink escape outside repository root)`;
    }
    if (entry.resolvedTarget) {
      return `- \`${entry.path}\` -> \`${entry.resolvedTarget}\` (protected path)`;
    }
    return `- \`${entry.path}\` (protected path)`;
  });
  return [
    `⚠️ Refused to commit or push to \`${headRef}\` because the fix modified protected path(s) not targeted by a finding or the PR diff:`,
    bullets.join("\n"),
    `Protected paths (\`.github/workflows/**\`, \`.github/actions/**\`, \`action.yml\`, \`action.yaml\`, \`CODEOWNERS\`, \`.loupe/**\`, \`.loupe.json\`) require an exact finding or PR-diff match, and symlink escapes are always blocked.${modelFooter}`,
  ].join("\n\n");
}

function formatFixVerifyFailedMessage(opts: {
  readonly headRef: string;
  readonly verifyOutput: string;
  readonly patch: string;
  readonly fileCount: number;
  readonly token: string;
  readonly modelFooter: string;
}): string {
  const rawOutput = opts.verifyOutput.trim() || "(no output)";
  const redactedOutput =
    opts.token.length > 0 ? redactGitAuth(rawOutput, opts.token) : rawOutput;
  const outputFence = markdownFenceFor(redactedOutput);

  const parts: string[] = [
    `⚠️ \`verify-command\` still failed after the repair pass, so I did not commit or push changes to \`${opts.headRef}\`.`,
    `Verification output:\n${outputFence}\n${redactedOutput}\n${outputFence}`,
  ];

  const trimmedPatch = opts.patch.trimEnd();
  if (trimmedPatch.length > 0) {
    const redactedPatch =
      opts.token.length > 0
        ? redactGitAuth(trimmedPatch, opts.token)
        : trimmedPatch;
    const boundedPatch =
      redactedPatch.length > FIX_FAILED_DIFF_MAX_CHARS
        ? `${redactedPatch.slice(0, FIX_FAILED_DIFF_MAX_CHARS).trimEnd()}\n... (diff truncated)`
        : redactedPatch;
    const patchFence = markdownFenceFor(boundedPatch);
    const countLabel =
      opts.fileCount === 1 ? "1 file" : `${opts.fileCount} files`;
    parts.push(
      [
        "<details>",
        `<summary>Unapplied fix diff (${countLabel})</summary>`,
        "",
        `${patchFence}diff`,
        boundedPatch,
        patchFence,
        "",
        "</details>",
      ].join("\n"),
    );
  } else {
    parts.push("No diff remained after the repair pass.");
  }

  return `${parts.join("\n\n")}${opts.modelFooter}`;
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
        ...SAFE_GIT_CONFIG_ARGS,
        "-c",
        "http.https://github.com/.extraheader=",
        "-c",
        `http.https://github.com/.extraheader=${gitAuthHeader(token)}`,
        "fetch",
        ...fetchArgs,
      ]
    : [...SAFE_GIT_CONFIG_ARGS, "fetch", ...fetchArgs];
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: safeGitEnv(),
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
  const runGit = (args: readonly string[]) =>
    runSafeGit(cwd, args, { timeout: GIT_CHECKOUT_TIMEOUT_MS });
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
 * External CLI harnesses that expose unrestricted shell/bash tools with the
 * provider API key present in the child process environment. Untrusted PR
 * comment prompts (`@loupe <question>` and `@loupe fix`) must never execute
 * on these harnesses; route them to the shell-free in-process `pi` harness
 * instead.
 */
export const SHELL_CAPABLE_CHAT_HARNESSES: ReadonlySet<string> = new Set([
  "whip",
  "claude",
  "codex",
]);

const CLAUDE_CHAT_MODEL_ALIASES: Readonly<Record<string, string>> = {
  sonnet: "anthropic/claude-sonnet-4-6",
  opus: "anthropic/claude-opus-4-6",
  opusplan: "anthropic/claude-opus-4-6",
  haiku: "anthropic/claude-haiku-4-5",
};

const CLAUDE_CHAT_CREDENTIAL_KEYS: readonly string[] = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_OAUTH_TOKEN",
];

const CODEX_CHAT_CREDENTIAL_KEYS: readonly string[] = [
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
];

const DEFAULT_WHIP_PROVIDER_NAME = "inference-net";
const DEFAULT_WHIP_BASE_URL = "https://api.inference.net/v1";
const DEFAULT_WHIP_API_KEY_ENV = "INFERENCE_API_KEY";
const DEFAULT_WHIP_MODEL = "moonshotai/kimi-k3.1-pro";

/**
 * Map a configured harness name to a shell-free harness for PR-comment-driven
 * chat and fix commands. Shell-capable CLI harnesses (`whip`, `claude`,
 * `codex`) are transparently downgraded to the in-process `pi` harness, which
 * keeps provider credentials out of all tools and subprocesses.
 */
export function resolveSafeChatHarnessName(harnessName: string): string {
  return SHELL_CAPABLE_CHAT_HARNESSES.has(harnessName.trim().toLowerCase())
    ? "pi"
    : harnessName;
}

export type SafeChatExecutionPlan = {
  readonly configuredHarnessName: string;
  readonly harnessName: string;
  readonly model: string | undefined;
  readonly whipConfig: WhipConfig | undefined;
  readonly credentialKeys: readonly string[];
  readonly mirrorCodexApiKey: boolean;
};

/**
 * Build the shell-free execution plan (effective harness, normalized model ID,
 * scoped credential keys, and `whipConfig`) for PR-comment-driven chat and fix
 * commands. Preserves provider routing and credential scoping when rerouting
 * `whip`, `claude`, or `codex` onto `pi`.
 */
export function resolveSafeChatExecutionPlan(
  config: Pick<Config, "harnessName" | "model" | "whipConfig">,
  defaultHarnessCredentialKeys: readonly string[],
): SafeChatExecutionPlan {
  const configured = config.harnessName.trim().toLowerCase();
  const harnessName = resolveSafeChatHarnessName(config.harnessName);

  if (configured === "whip") {
    if (config.whipConfig) {
      const requestedModel =
        config.model?.trim() ||
        config.whipConfig.defaultModel?.trim() ||
        config.whipConfig.models[0]?.trim();
      const target = resolveWhipTargetForCli(requestedModel, config.whipConfig);
      const providerName = target.provider ?? config.whipConfig.provider.name;
      const qualifiedModel = target.model
        ? `${providerName}:${target.model}`
        : config.model;
      return {
        configuredHarnessName: config.harnessName,
        harnessName,
        model: qualifiedModel,
        whipConfig: config.whipConfig,
        credentialKeys: whipApiKeyEnvs(config.whipConfig),
        mirrorCodexApiKey: false,
      };
    }
    const trimmed = config.model?.trim();
    const stripped =
      trimmed &&
      trimmed.toLowerCase().startsWith(`${DEFAULT_WHIP_PROVIDER_NAME}:`)
        ? trimmed.slice(DEFAULT_WHIP_PROVIDER_NAME.length + 1).trim()
        : trimmed;
    const effectiveModel = stripped || DEFAULT_WHIP_MODEL;
    const defaultWhipConfig: WhipConfig = {
      provider: {
        name: DEFAULT_WHIP_PROVIDER_NAME,
        label: "Inference.net",
        baseUrl: DEFAULT_WHIP_BASE_URL,
        apiKeyEnv: DEFAULT_WHIP_API_KEY_ENV,
      },
      models: [effectiveModel],
      defaultModel: effectiveModel,
    };
    return {
      configuredHarnessName: config.harnessName,
      harnessName,
      model: `${DEFAULT_WHIP_PROVIDER_NAME}:${effectiveModel}`,
      whipConfig: defaultWhipConfig,
      credentialKeys: [DEFAULT_WHIP_API_KEY_ENV],
      mirrorCodexApiKey: false,
    };
  }

  if (configured === "claude") {
    const trimmed = config.model?.trim();
    const mapped = trimmed
      ? (CLAUDE_CHAT_MODEL_ALIASES[trimmed.toLowerCase()] ?? trimmed)
      : undefined;
    return {
      configuredHarnessName: config.harnessName,
      harnessName,
      model: mapped,
      whipConfig: undefined,
      credentialKeys: CLAUDE_CHAT_CREDENTIAL_KEYS,
      mirrorCodexApiKey: false,
    };
  }

  if (configured === "codex") {
    const trimmed = config.model?.trim();
    const mapped = !trimmed
      ? "openai/gpt-5.4"
      : trimmed.includes(":") || trimmed.includes("/")
        ? trimmed
        : `openai/${trimmed}`;
    return {
      configuredHarnessName: config.harnessName,
      harnessName,
      model: mapped,
      whipConfig: undefined,
      credentialKeys: CODEX_CHAT_CREDENTIAL_KEYS,
      mirrorCodexApiKey: true,
    };
  }

  const customApiKeyEnvs =
    harnessName === "pi" ? whipApiKeyEnvs(config.whipConfig) : [];
  const credentialKeys =
    customApiKeyEnvs.length > 0
      ? [...new Set([...defaultHarnessCredentialKeys, ...customApiKeyEnvs])]
      : defaultHarnessCredentialKeys;
  return {
    configuredHarnessName: config.harnessName,
    harnessName,
    model: config.model,
    whipConfig: config.whipConfig,
    credentialKeys,
    mirrorCodexApiKey: false,
  };
}

/**
 * Normalize resolved credentials for a {@link SafeChatExecutionPlan} (for
 * example mirroring `CODEX_API_KEY` into `OPENAI_API_KEY` when `codex` is
 * rerouted to `pi` and only `CODEX_API_KEY` is configured).
 */
export function normalizeSafeChatEnv(
  env: Record<string, string>,
  plan: Pick<SafeChatExecutionPlan, "mirrorCodexApiKey">,
): Record<string, string> {
  if (
    plan.mirrorCodexApiKey &&
    !env["OPENAI_API_KEY"]?.trim() &&
    env["CODEX_API_KEY"]?.trim()
  ) {
    return { ...env, OPENAI_API_KEY: env["CODEX_API_KEY"] };
  }
  return env;
}

/**
 * `@loupe fix`: check out the PR branch, let the agentic harness make the
 * requested change, then commit and push it back to the PR. Refuses on forks
 * (no push access) and reports when nothing changed.
 */
type FixRunResult =
  | {
      readonly pushed: true;
      readonly headSha: string;
      readonly shortSha: string;
      readonly headRef: string;
      readonly verifyNote: string;
      readonly modelFooter: string;
    }
  | {
      readonly pushed: false;
    };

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
    /** Every target finding's reviewer sets `verifyCommand: false` in trusted config. */
    readonly verifyOptedOut?: boolean;
  },
): Promise<FixRunResult> {
  const reply = opts?.reply ?? makeReplySink(octokit, ref);
  const { data: pr } = await octokit.pulls.get(ref);
  if (pr.merged || pr.state === "closed") {
    await reply.post(
      "⏸️ This PR is no longer open, so I did not apply or push a fix.",
    );
    return { pushed: false };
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
    return { pushed: false };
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
  const repoRoot = gitOrThrow(
    cwd,
    ["rev-parse", "--show-toplevel"],
    config.token,
  );
  // Derive subdir via git itself so symlinked workdirs preserve the exact
  // subdirectory rather than silently dropping it via lexical `relative()`.
  const rawPrefix = gitOrThrow(
    cwd,
    ["rev-parse", "--show-prefix"],
    config.token,
  );
  const subdir = rawPrefix.replace(/\/+$/, "");
  const fixCwd = subdir ? join(repoRoot, subdir) : repoRoot;

  assertCleanTrackedTree(repoRoot);
  const trustedRemoteUrl = gitOrThrow(
    repoRoot,
    ["remote", "get-url", "origin"],
    config.token,
  );
  if (!trustedRemoteUrl) {
    throw new Error("Could not resolve origin remote URL before fix.");
  }

  const preFetch = gitFetch(
    repoRoot,
    [trustedRemoteUrl, headRef],
    config.token,
  );
  if (preFetch.status !== 0) {
    const stderr = preFetch.stderr.trim().slice(0, 300);
    logger.warn("Fix pre-fetch failed", { headRef, stderr });
    throw new Error(
      `Could not fetch PR branch \`${headRef}\`: ${stderr || "git fetch failed"}`,
    );
  }
  const fetchedHead = git(repoRoot, ["rev-parse", "FETCH_HEAD"]);
  if (fetchedHead !== originalHead) {
    throw new Error(
      "The PR changed before the fix started. Please run `@loupe fix` again.",
    );
  }

  gitOrThrow(repoRoot, ["checkout", "-B", headRef, originalHead], config.token);
  assertCanonicalFixCwd(repoRoot, fixCwd);
  const gitConfigSnapshot = snapshotGitConfigFiles(repoRoot, config.token);
  const baselineSha = originalHead;
  const initialUntracked = snapshotInitialUntrackedOrThrow(repoRoot);
  const preExistingUntrackedExclusions = new Map<string, string>(
    [...initialUntracked.entries()].map(([p, entry]) => [p, entry.digest]),
  );
  const verifyArtifacts = new Map<string, string>();
  let diffPath: string | undefined;
  let resolvedModel: string | undefined;
  let pushed = false;
  const usage = createUsageTracker();

  const formatModelFooter = (): string => {
    const modelUsed = resolvedModel ?? config.model;
    const displayModel = modelUsed ? formatModelDisplay(modelUsed) : "";
    return displayModel ? `\n\n<sub>Model: \`${displayModel}\`</sub>` : "";
  };

  const currentExcludedUntracked = (): Set<string> =>
    new Set<string>([
      ...preExistingUntrackedExclusions.keys(),
      ...verifyArtifacts.keys(),
    ]);

  const rollbackFixCheckout = (): void => {
    // Restore any tampered git config before invoking rollback git commands.
    restoreGitConfigFiles(gitConfigSnapshot, logger);
    runSafeGit(repoRoot, ["reset", "--hard", baselineSha]);

    // Delete only newly created non-ignored untracked files not present in
    // immutable `initialUntracked`. Never pass `-x` (preserve gitignored deps
    // like `node_modules`) and never fall back to unrestricted `git clean -fd`.
    let currentUntracked: Set<string> | undefined;
    try {
      currentUntracked = listUntrackedFilesOrThrow(repoRoot);
    } catch (err) {
      logger.warn(
        "Fix rollback could not list untracked files; skipping bulk clean",
        { error: err instanceof Error ? err.message : String(err) },
      );
    }
    if (currentUntracked) {
      const newlyCreated = [...currentUntracked].filter(
        (p) => !initialUntracked.has(p),
      );
      for (let i = 0; i < newlyCreated.length; i += GIT_CLEAN_CHUNK_SIZE) {
        const chunk = newlyCreated.slice(i, i + GIT_CLEAN_CHUNK_SIZE);
        runSafeGit(repoRoot, ["clean", "-fd", "--", ...chunk]);
      }
      const realRoot = realpathSync(repoRoot);
      for (const relPath of newlyCreated) {
        let dir = dirname(join(realRoot, relPath));
        while (dir !== realRoot && dir.startsWith(realRoot + sep)) {
          try {
            rmdirSync(dir);
            dir = dirname(dir);
          } catch {
            break;
          }
        }
      }
    }

    // Restore pre-existing untracked files if modified, replaced, or deleted.
    for (const [relPath, orig] of initialUntracked) {
      const absPath = join(repoRoot, relPath);
      try {
        let needsRestore = false;
        let exists = false;
        let currentIsDir = false;
        try {
          const st = lstatSync(absPath);
          exists = true;
          currentIsDir = st.isDirectory();
          if (orig.kind === "file") {
            needsRestore =
              !st.isFile() || !readFileSync(absPath).equals(orig.content);
          } else {
            needsRestore =
              !st.isSymbolicLink() || readlinkSync(absPath) !== orig.target;
          }
        } catch {
          needsRestore = true;
        }
        if (!needsRestore) continue;
        if (exists) {
          rmSync(absPath, { recursive: currentIsDir, force: true });
        }
        mkdirSync(dirname(absPath), { recursive: true });
        if (orig.kind === "file") {
          writeFileSync(absPath, orig.content, { mode: orig.mode });
        } else {
          symlinkSync(orig.target, absPath);
        }
      } catch (err) {
        logger.warn(
          "Fix rollback could not restore pre-existing untracked file",
          {
            path: relPath,
            error: err instanceof Error ? err.message : String(err),
          },
        );
      }
    }
  };

  try {
    const safeHarnessName = resolveSafeChatHarnessName(config.harnessName);
    if (safeHarnessName !== config.harnessName) {
      logger.info(
        "Routing @loupe fix through shell-free in-process pi harness instead of shell-capable harness",
        {
          configuredHarness: config.harnessName,
          effectiveHarness: safeHarnessName,
        },
      );
    }
    const harness = getHarness(safeHarnessName);
    const execution = resolveSafeChatExecutionPlan(
      config,
      harness.credentialKeys,
    );
    const env = normalizeSafeChatEnv(
      await resolveCredentials(execution.credentialKeys, config.providers),
      execution,
    );
    const pull = await fetchPullContext(octokit, ref);
    diffPath = writeDiffFile(pull.files, logger);

    const allowedSensitivePaths = new Set<string>();
    for (const f of findings ?? []) {
      allowedSensitivePaths.add(f.path);
    }
    for (const f of pull.files) {
      allowedSensitivePaths.add(f.path);
      if (f.previousPath) allowedSensitivePaths.add(f.previousPath);
    }

    const stageFixChanges = (
      excludedUntracked: ReadonlySet<string>,
    ): string[] => {
      // Collapse any direct commits created by a shell-capable harness back
      // onto `baselineSha` so Loupe produces one clean fast-forward commit
      // (or captures one exact diff relative to `baselineSha`).
      const currentHead = git(repoRoot, ["rev-parse", "HEAD"]);
      if (currentHead && currentHead !== baselineSha) {
        gitOrThrow(repoRoot, ["reset", "--soft", baselineSha], config.token);
      }
      gitOrThrow(repoRoot, ["add", "-u"], config.token);
      const newFixFiles = [...listUntrackedFilesOrThrow(repoRoot)].filter(
        (p) => !excludedUntracked.has(p),
      );
      if (newFixFiles.length > 0) {
        gitOrThrow(repoRoot, ["add", "--", ...newFixFiles], config.token);
      }
      const stagedRes = runSafeGit(
        repoRoot,
        ["diff", "--no-renames", "--cached", "--name-only", "-z"],
        { maxBuffer: GIT_LIST_MAX_BUFFER },
      );
      if (stagedRes.status !== 0) {
        const stderr = (
          stagedRes.stderr ||
          stagedRes.error?.message ||
          "git diff --cached failed"
        )
          .trim()
          .slice(0, 300);
        throw new Error(
          `git diff --cached failed while staging fix changes: ${stderr}`,
        );
      }
      return stagedRes.stdout
        ? stagedRes.stdout.split("\0").filter((p) => p.length > 0)
        : [];
    };

    const runTrackedVerify = async (
      verifyCommand: string,
    ): Promise<{
      readonly ok: boolean;
      readonly output: string;
    }> => {
      assertCanonicalFixCwd(repoRoot, fixCwd);
      const beforeVerify = snapshotUntrackedDigestsOrThrow(repoRoot);
      const res = await runFixVerify(fixCwd, verifyCommand, config.token);
      const afterVerify = snapshotUntrackedDigestsOrThrow(repoRoot);
      for (const [p, digest] of afterVerify) {
        if (!beforeVerify.has(p)) verifyArtifacts.set(p, digest);
      }
      return res;
    };

    let verifyNote = "";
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
      model: execution.model,
      agentic: true,
      readOnly: false,
      allowedReadPaths: [diffPath],
      workdir: fixCwd,
      env,
      whipConfig: execution.whipConfig,
      maxTurns: config.maxTurns,
      reasoning: config.reasoning,
      cacheKey:
        config.promptCache !== false
          ? `loupe/${config.owner}/${config.repo}/fix`
          : undefined,
      cacheRetention: resolveEffectiveCacheRetention(
        config.promptCache,
        config.cacheRetention,
      ),
      trace: usage.trace,
      onResolvedModel: (m) => {
        resolvedModel = m;
      },
      logger,
    });

    const afterPass1 = snapshotUntrackedDigestsOrThrow(repoRoot);
    pruneTouchedExclusions(preExistingUntrackedExclusions, afterPass1);

    const changedAfterPass1 = listFixChangedPaths(
      repoRoot,
      baselineSha,
      currentExcludedUntracked(),
    );
    if (changedAfterPass1.length === 0) {
      await reply.post(
        "I looked at it but didn't make any changes: nothing to fix, or I wasn't sure how.",
      );
      return { pushed: false };
    }

    const blockedAfterPass1 = findBlockedFixPaths(
      repoRoot,
      changedAfterPass1,
      allowedSensitivePaths,
    );
    if (blockedAfterPass1.length > 0) {
      logger.warn("Fix blocked by sensitive-path guard", {
        blocked: blockedAfterPass1,
      });
      process.exitCode = 1;
      await reply.post(
        formatFixBlockedPathsMessage(
          blockedAfterPass1,
          headRef,
          formatModelFooter(),
        ),
      );
      return { pushed: false };
    }

    // If the repo workflow supplies a trusted verifyCommand, run it after the
    // edit; on failure give the agent one repair pass with the diagnostics.
    // Gate commit and push on check.ok so broken code is never pushed. Skip it
    // when every target finding's reviewer opts out (`verifyCommand: false`) or
    // no edited file matches verifyCommandGlobs (e.g. docs-only fixes).
    const verifySkipReason = !config.verifyCommand
      ? undefined
      : opts?.verifyOptedOut
        ? "every target finding's reviewer sets verifyCommand: false"
        : shouldRunVerifyCommand(changedAfterPass1, config.verifyCommandGlobs)
          ? undefined
          : "no modified files match verifyCommandGlobs";
    if (verifySkipReason) {
      logger.info(`Skipping fix verifyCommand; ${verifySkipReason}`, {
        cmd: config.verifyCommand,
        changedFiles: changedAfterPass1.length,
      });
    }
    if (config.verifyCommand && !verifySkipReason) {
      const verifyCommand = config.verifyCommand;
      let check = await runTrackedVerify(verifyCommand);
      if (!check.ok) {
        logger.info("Fix verifyCommand failed; running one repair pass", {
          cmd: verifyCommand,
        });
        await harness.review({
          systemPrompt: buildFixSystemPrompt(),
          userPrompt: buildFixRepairUserPrompt({
            verifyCommand,
            verifyOutput: check.output,
            instruction,
            ...(opts?.extraInstruction
              ? { extraInstruction: opts.extraInstruction }
              : {}),
            ...(findings && findings.length > 0 ? { findings } : {}),
          }),
          model: execution.model,
          agentic: true,
          readOnly: false,
          allowedReadPaths: [diffPath],
          workdir: fixCwd,
          env,
          whipConfig: execution.whipConfig,
          maxTurns: Math.min(config.maxTurns ?? 10, 8),
          reasoning: config.reasoning,
          cacheKey:
            config.promptCache !== false
              ? `loupe/${config.owner}/${config.repo}/fix`
              : undefined,
          cacheRetention: resolveEffectiveCacheRetention(
            config.promptCache,
            config.cacheRetention,
          ),
          trace: usage.trace,
          onResolvedModel: (m) => {
            resolvedModel = m;
          },
          logger,
        });
        // If the repair pass modified or rewrote a path previously observed
        // during verification or pre-existing untracked files, treat it as an
        // intentional fix file rather than a disposable artifact.
        const afterRepair = snapshotUntrackedDigestsOrThrow(repoRoot);
        pruneTouchedExclusions(preExistingUntrackedExclusions, afterRepair);
        pruneTouchedExclusions(verifyArtifacts, afterRepair);

        const changedAfterRepair = listFixChangedPaths(
          repoRoot,
          baselineSha,
          currentExcludedUntracked(),
        );
        const blockedAfterRepair = findBlockedFixPaths(
          repoRoot,
          changedAfterRepair,
          allowedSensitivePaths,
        );
        if (blockedAfterRepair.length > 0) {
          logger.warn("Fix repair blocked by sensitive-path guard", {
            blocked: blockedAfterRepair,
          });
          process.exitCode = 1;
          await reply.post(
            formatFixBlockedPathsMessage(
              blockedAfterRepair,
              headRef,
              formatModelFooter(),
            ),
          );
          return { pushed: false };
        }
        check = await runTrackedVerify(verifyCommand);
      }
      if (!check.ok) {
        const stagedPaths = stageFixChanges(currentExcludedUntracked());
        const diffPatchRes =
          stagedPaths.length > 0
            ? runSafeGit(
                repoRoot,
                ["diff", "--no-renames", "--cached", baselineSha],
                { maxBuffer: 16 * 1024 * 1024 },
              )
            : undefined;
        const rawPatch =
          diffPatchRes && diffPatchRes.status === 0 ? diffPatchRes.stdout : "";
        logger.warn(
          "Fix verifyCommand still failed after repair; refusing to commit or push",
          {
            cmd: verifyCommand,
            files: stagedPaths.length,
          },
        );
        process.exitCode = 1;
        await reply.post(
          formatFixVerifyFailedMessage({
            headRef,
            verifyOutput: check.output,
            patch: rawPatch,
            fileCount: stagedPaths.length,
            token: config.token,
            modelFooter: formatModelFooter(),
          }),
        );
        return { pushed: false };
      }
      verifyNote = " (`verify-command` passed)";
    }

    const excludedUntracked = currentExcludedUntracked();
    const finalChangedPaths = listFixChangedPaths(
      repoRoot,
      baselineSha,
      excludedUntracked,
    );
    if (finalChangedPaths.length === 0) {
      await reply.post(
        "I looked at it but didn't make any changes: nothing to fix, or I wasn't sure how.",
      );
      return { pushed: false };
    }

    const blockedBeforeCommit = findBlockedFixPaths(
      repoRoot,
      finalChangedPaths,
      allowedSensitivePaths,
    );
    if (blockedBeforeCommit.length > 0) {
      logger.warn("Fix blocked by pre-commit sensitive-path guard", {
        blocked: blockedBeforeCommit,
      });
      process.exitCode = 1;
      await reply.post(
        formatFixBlockedPathsMessage(
          blockedBeforeCommit,
          headRef,
          formatModelFooter(),
        ),
      );
      return { pushed: false };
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
      return { pushed: false };
    }

    const stagedPaths = stageFixChanges(excludedUntracked);
    if (stagedPaths.length === 0) {
      await reply.post(
        "I looked at it but didn't make any changes: nothing to fix, or I wasn't sure how.",
      );
      return { pushed: false };
    }
    const blockedStaged = findBlockedFixPaths(
      repoRoot,
      stagedPaths,
      allowedSensitivePaths,
    );
    if (blockedStaged.length > 0) {
      logger.warn("Fix staged paths blocked by sensitive-path guard", {
        blocked: blockedStaged,
      });
      process.exitCode = 1;
      await reply.post(
        formatFixBlockedPathsMessage(
          blockedStaged,
          headRef,
          formatModelFooter(),
        ),
      );
      return { pushed: false };
    }

    gitOrThrow(
      repoRoot,
      [
        "-c",
        "user.name=loupe",
        "-c",
        "user.email=loupe@users.noreply.github.com",
        "commit",
        "-m",
        `loupe: ${instruction.slice(0, 60)}`,
      ],
      config.token,
    );
    const newHead = gitOrThrow(repoRoot, ["rev-parse", "HEAD"], config.token);
    if (!newHead || newHead === originalHead) {
      throw new Error("Fix commit did not advance HEAD; refusing to push.");
    }
    const tamperedBeforeFetch = findTamperedGitConfigPaths(gitConfigSnapshot);
    if (tamperedBeforeFetch.length > 0) {
      logger.warn(
        "Fix blocked: git config was modified during fix or verification",
        { tamperedConfigs: tamperedBeforeFetch },
      );
      process.exitCode = 1;
      await reply.post(
        `⚠️ Refused to push to \`${headRef}\` because git repository configuration was modified while running the fix or verification.${formatModelFooter()}`,
      );
      return { pushed: false };
    }

    const postFetch = gitFetch(
      repoRoot,
      [trustedRemoteUrl, headRef],
      config.token,
    );
    if (postFetch.status !== 0) {
      const stderr = postFetch.stderr.trim().slice(0, 300);
      logger.warn("Fix post-fetch failed", { headRef, stderr });
      throw new Error(
        `Could not verify PR branch \`${headRef}\` before pushing: ${stderr || "git fetch failed"}`,
      );
    }
    if (git(repoRoot, ["rev-parse", "FETCH_HEAD"]) !== originalHead) {
      await reply.post(
        "I made the change, but the PR branch changed while I was working. I did not push over the newer commit; run `@loupe fix` again.",
      );
      return { pushed: false };
    }

    const tamperedBeforePush = findTamperedGitConfigPaths(gitConfigSnapshot);
    if (tamperedBeforePush.length > 0) {
      logger.warn(
        "Fix blocked: git config was modified before authenticated push",
        { tamperedConfigs: tamperedBeforePush },
      );
      process.exitCode = 1;
      await reply.post(
        `⚠️ Refused to push to \`${headRef}\` because git repository configuration was modified while running the fix or verification.${formatModelFooter()}`,
      );
      return { pushed: false };
    }

    const token = config.token;
    // Pass the token as an auth header scoped to github.com, not in the remote
    // URL: a URL-embedded token is visible in git's own error text and persists
    // if written to `.git/config`. We still redact both the token and the encoded
    // header from any logged stderr before truncating.
    const authHeader = gitAuthHeader(token);
    const push = runSafeGit(repoRoot, [
      "-c",
      "credential.helper=",
      "-c",
      "http.https://github.com/.extraheader=",
      "-c",
      `http.https://github.com/.extraheader=${authHeader}`,
      "push",
      trustedRemoteUrl,
      `HEAD:${headRef}`,
    ]);
    if (push.status !== 0) {
      const stderr = redactGitAuth(push.stderr, token).slice(0, 500);
      logger.warn("Fix push failed", { stderr });
      process.exitCode = 1;
      await reply.post(
        "I made the change but couldn't push it (branch protection or permissions). The job needs `contents: write`.",
      );
      return { pushed: false };
    }
    pushed = true;
    const shortSha =
      git(repoRoot, ["rev-parse", "--short", "HEAD"]) || newHead.slice(0, 7);
    return {
      pushed: true,
      headSha: newHead,
      shortSha,
      headRef,
      verifyNote,
      modelFooter: formatModelFooter(),
    };
  } finally {
    const modelUsed = resolvedModel ?? config.model;
    const displayModel = modelUsed ? formatModelDisplay(modelUsed) : "";
    usage.log(
      logger,
      "Fix usage",
      displayModel ? { model: displayModel } : undefined,
    );
    if (diffPath) removeDiffFile(diffPath);
    if (!pushed) {
      rollbackFixCheckout();
    }
  }
}

/** The triggering comment plus the actor and optional inline review thread fields. */
export interface CommentEvent {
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
  authorIsBot?: boolean;
}

export type InlineThreadResolution = {
  readonly replyRootCommentId?: number;
  readonly loupeThread?: LoupeThread;
  readonly promptContext?: ThreadPromptContext;
};

/** Repository permission levels that grant push access (GitHub's `permission`). */
const PUSH_PERMISSIONS = new Set(["admin", "maintain", "write"]);

/**
 * Maximum uncached `getCollaboratorPermissionLevel` lookups allowed while
 * filtering thread context replies in a single chat invocation. Prevents an
 * attacker from forcing unbounded permission API calls by spamming a review
 * thread with many distinct accounts; already-cached logins remain free.
 */
const MAX_THREAD_PERMISSION_LOOKUPS = 25;

const pushAccessCache = new WeakMap<Octokit, Map<string, Promise<boolean>>>();

type PermissionLookupBudget = {
  remaining: number;
  exhausted: boolean;
};

/**
 * Authoritative authz for chat and thread context: checks that `username`
 * holds real push access (`admin`/`maintain`/`write`) on `owner/repo` via
 * GitHub's collaborator permission API, caching results per `(octokit, owner,
 * repo, username)`. Fails closed: any missing API or error denies.
 */
async function hasPushAccess(
  octokit: Octokit,
  owner: string,
  repo: string,
  username: string,
  logger: Logger,
): Promise<boolean> {
  if (typeof octokit.repos?.getCollaboratorPermissionLevel !== "function") {
    logger.warn("Repository permission API unavailable; denying", {
      login: username,
    });
    return false;
  }
  let perOctokit = pushAccessCache.get(octokit);
  if (!perOctokit) {
    perOctokit = new Map<string, Promise<boolean>>();
    pushAccessCache.set(octokit, perOctokit);
  }
  const cacheKey = `${owner.toLowerCase()}/${repo.toLowerCase()}/${username.toLowerCase()}`;
  let pending = perOctokit.get(cacheKey);
  if (!pending) {
    pending = Promise.resolve()
      .then(() =>
        octokit.repos.getCollaboratorPermissionLevel({
          owner,
          repo,
          username,
        }),
      )
      .then(({ data }) =>
        typeof data?.permission === "string"
          ? PUSH_PERMISSIONS.has(data.permission.toLowerCase())
          : false,
      )
      .catch((err: unknown) => {
        logger.warn("Could not resolve repository permission; denying", {
          login: username,
          error: err instanceof Error ? err.message : String(err),
        });
        return false;
      });
    perOctokit.set(cacheKey, pending);
  }
  return pending;
}

type ThreadAuthorCandidate = {
  readonly login?: string | null;
  readonly authorAssociation?: string | null;
  readonly isBot?: boolean;
};

/**
 * Server-side authorization gate for triggering commenters and inline review
 * thread participants. Fails closed on missing login, bot accounts, or
 * missing/failing push-access lookup.
 *
 * Does NOT pre-reject on `authorAssociation`: under a repo-scoped
 * `GITHUB_TOKEN`, GitHub hides private organization membership in REST/GraphQL
 * `author_association` fields and reports legitimate org admins/writers as
 * `"CONTRIBUTOR"` or `"NONE"`. Repository collaborator permission
 * (`admin`/`maintain`/`write`) is the sole authoritative signal.
 */
async function isAuthorizedThreadAuthor(
  octokit: Octokit,
  ref: Pick<PullRef, "owner" | "repo">,
  author: ThreadAuthorCandidate,
  logger: Logger,
  pushAccessCache?: Map<string, boolean>,
  lookupBudget?: PermissionLookupBudget,
): Promise<boolean> {
  const login = author.login?.trim();
  if (!login) return false;
  if (author.isBot || isBotLogin(login)) return false;
  const cacheKey = login.toLowerCase();
  const cached = pushAccessCache?.get(cacheKey);
  if (cached !== undefined) return cached;
  if (lookupBudget !== undefined) {
    if (lookupBudget.remaining <= 0) {
      lookupBudget.exhausted = true;
      return false;
    }
    lookupBudget.remaining -= 1;
  }
  const allowed = await hasPushAccess(
    octokit,
    ref.owner,
    ref.repo,
    login,
    logger,
  );
  pushAccessCache?.set(cacheKey, allowed);
  return allowed;
}

const MAX_REST_REVIEW_COMMENT_PAGES = 20;
const MAX_THREAD_REPLIES = 10;
const MAX_THREAD_REPLY_CHARS = 1_500;

function capRestPages<T>(): (response: { data: T[] }, done: () => void) => T[] {
  let pages = 0;
  return (response, done) => {
    if (++pages >= MAX_REST_REVIEW_COMMENT_PAGES) done();
    return response.data;
  };
}

function truncateThreadReply(body: string): string {
  const trimmed = body.trim();
  if (trimmed.length <= MAX_THREAD_REPLY_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_THREAD_REPLY_CHARS)}...`;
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
          author_association: z.string().nullish(),
          user: z.object({
            login: z.string(),
            type: z.string().optional(),
          }),
        })
        .optional(),
    })
    .safeParse(event);
  if (!parsed.success || !parsed.data.comment) return undefined;
  const c = parsed.data.comment;
  const authorIsBot = c.user.type?.toLowerCase() === "bot";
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
    authorAssociation: c.author_association ?? "NONE",
    login: c.user.login,
    ...(authorIsBot ? { authorIsBot: true } : {}),
  };
}

/**
 * Resolve full inline review thread context for a `pull_request_review_comment`
 * trigger: locates the matching Loupe thread (if Loupe-authored) and collects
 * bounded, authorized thread comment history + root comment ID for in-thread
 * replies. Unauthorized or bot replies and non-Loupe root comments are excluded
 * (fail closed via repository push permission) before prompt construction.
 */
export async function resolveInlineThreadContext(
  octokit: Octokit,
  ref: PullRef,
  comment: CommentEvent,
  logger: Logger,
  opts?: { readonly isDismiss?: boolean },
): Promise<InlineThreadResolution> {
  let replyRootCommentId = comment.inReplyToId ?? comment.id;
  let loupeThread: LoupeThread | undefined;
  const pushAccessCache = new Map<string, boolean>();
  const lookupBudget: PermissionLookupBudget = {
    remaining: MAX_THREAD_PERMISSION_LOOKUPS,
    exhausted: false,
  };

  if (typeof octokit.graphql === "function") {
    try {
      const threads = await listLoupeThreads(octokit, ref, {
        // Never pre-filter by `authorAssociation`: under a repo-scoped
        // GITHUB_TOKEN, private org members report CONTRIBUTOR/NONE. Every
        // prompt reply below passes through `isAuthorizedThreadAuthor` with
        // authoritative push-access checks; disable the 50-reply cap for
        // chat/fix so all fetched replies are evaluated newest-first.
        trustedAssociationsOnly: false,
        ...(opts?.isDismiss ? {} : { maxRepliesPerThread: null }),
      });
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
  let restLoupeReviewer: string | undefined;
  const restReplies: { readonly author: string; readonly body: string }[] = [];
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
        capRestPages(),
      )) as ReadonlyArray<{
        readonly id: number;
        readonly in_reply_to_id?: number | null;
        readonly body?: string | null;
        readonly html_url?: string | null;
        readonly author_association?: string | null;
        readonly user?: {
          readonly login?: string | null;
          readonly type?: string | null;
        } | null;
      }>;
      const byId = new Map(all.map((c) => [c.id, c]));
      const findRootId = (startId: number): number => {
        let current = startId;
        const visited = new Set<number>([current]);
        while (true) {
          const parent = byId.get(current)?.in_reply_to_id;
          if (typeof parent !== "number" || visited.has(parent)) break;
          visited.add(parent);
          current = parent;
        }
        return current;
      };
      // Walk up `in_reply_to_id` in case the webhook pointed to a nested reply.
      const rootId = findRootId(replyRootCommentId);
      replyRootCommentId = rootId;
      const rootComment = byId.get(rootId);
      const trimmedRoot = rootComment?.body?.trim();
      if (rootComment && trimmedRoot) {
        const rootMarker = parseFindingMarker(trimmedRoot);
        let isVerifiedLoupeRoot = false;
        if (rootMarker && rootComment.user?.login) {
          if (typeof octokit.users?.getAuthenticated === "function") {
            try {
              const selfLogin = await getSelfLogin(octokit);
              isVerifiedLoupeRoot = isSameActor(
                rootComment.user.login,
                selfLogin,
              );
            } catch (err) {
              logger.debug(
                "Failed to verify authenticated login for REST thread root; falling back to maintainer authorization",
                {
                  commentId: rootComment.id,
                  error: err instanceof Error ? err.message : String(err),
                },
              );
            }
          } else {
            isVerifiedLoupeRoot = isSameActor(
              rootComment.user.login,
              "github-actions[bot]",
            );
          }
        }
        if (isVerifiedLoupeRoot && rootMarker) {
          const parsed = parseLoupeThreadComment(trimmedRoot);
          const parsedBody = [parsed.title, parsed.body]
            .filter(Boolean)
            .join("\n\n")
            .trim();
          if (parsedBody) {
            restRootBody = parsedBody;
          }
          restLoupeReviewer = rootMarker.reviewer;
        } else {
          const rootAuthorized = await isAuthorizedThreadAuthor(
            octokit,
            ref,
            {
              login: rootComment.user?.login,
              authorAssociation: rootComment.author_association,
              isBot: rootComment.user?.type?.toLowerCase() === "bot",
            },
            logger,
            pushAccessCache,
          );
          if (rootAuthorized) {
            restRootBody = truncateThreadReply(trimmedRoot);
          } else {
            logger.debug("Omitting unauthorized non-Loupe root comment", {
              commentId: rootComment.id,
              login: rootComment.user?.login ?? null,
              authorAssociation: rootComment.author_association ?? null,
            });
          }
        }
      }
      for (let i = all.length - 1; i >= 0; i -= 1) {
        if (restReplies.length >= MAX_THREAD_REPLIES) break;
        const c = all[i];
        if (!c || c.id === rootId) continue;
        if (
          (comment.id !== undefined && c.id === comment.id) ||
          (comment.htmlUrl !== undefined && c.html_url === comment.htmlUrl)
        ) {
          continue;
        }
        if (c.in_reply_to_id !== rootId && findRootId(c.id) !== rootId) {
          continue;
        }
        const trimmed = c.body?.trim();
        if (!trimmed) continue;
        const authorized = await isAuthorizedThreadAuthor(
          octokit,
          ref,
          {
            login: c.user?.login,
            authorAssociation: c.author_association,
            isBot: c.user?.type?.toLowerCase() === "bot",
          },
          logger,
          pushAccessCache,
          lookupBudget,
        );
        if (!authorized) {
          logger.debug("Omitting unauthorized REST reply from thread context", {
            commentId: c.id,
            login: c.user?.login ?? null,
            authorAssociation: c.author_association ?? null,
          });
          continue;
        }
        restReplies.push({
          author: c.user?.login?.trim() ?? "unknown",
          body: truncateThreadReply(trimmed),
        });
      }
      restReplies.reverse();
    } catch (err) {
      logger.debug("Could not fetch REST review comments for thread context", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const authorizedGraphqlReplies: {
    readonly author: string;
    readonly body: string;
  }[] = [];
  if (loupeThread) {
    for (let i = loupeThread.replies.length - 1; i >= 0; i -= 1) {
      if (authorizedGraphqlReplies.length >= MAX_THREAD_REPLIES) break;
      const r = loupeThread.replies[i];
      if (!r) continue;
      if (
        (comment.id !== undefined && r.id === comment.id) ||
        (comment.htmlUrl !== undefined && r.url === comment.htmlUrl)
      ) {
        continue;
      }
      const trimmed = r.body.trim();
      if (!trimmed) continue;
      const authorized = await isAuthorizedThreadAuthor(
        octokit,
        ref,
        {
          login: r.authorMissing ? undefined : r.author,
          authorAssociation: r.authorAssociation,
          isBot: r.isBot,
        },
        logger,
        pushAccessCache,
        lookupBudget,
      );
      if (!authorized) {
        logger.debug(
          "Omitting unauthorized GraphQL reply from thread context",
          {
            author: r.author,
            authorAssociation: r.authorAssociation ?? null,
          },
        );
        continue;
      }
      authorizedGraphqlReplies.push({
        author: r.author,
        body: truncateThreadReply(trimmed),
      });
    }
    authorizedGraphqlReplies.reverse();
  }

  if (lookupBudget.exhausted) {
    logger.warn(
      "Reached per-thread permission lookup cap; skipped remaining uncached thread reply authors",
      { maxLookups: MAX_THREAD_PERMISSION_LOOKUPS },
    );
  }

  const path = loupeThread?.path ?? comment.path;
  const line =
    loupeThread?.line ?? comment.line ?? comment.originalLine ?? null;
  const boundedReplies = (
    loupeThread ? authorizedGraphqlReplies : restReplies
  ).slice(-MAX_THREAD_REPLIES);
  const findingBody = loupeThread
    ? [loupeThread.title, loupeThread.body].filter(Boolean).join("\n\n")
    : restRootBody;

  const reviewer = loupeThread?.reviewer ?? restLoupeReviewer;
  const promptContext: ThreadPromptContext | undefined = path
    ? {
        path,
        ...(line !== null ? { line } : {}),
        ...(comment.originalLine !== undefined
          ? { originalLine: comment.originalLine }
          : {}),
        ...(comment.diffHunk ? { diffHunk: comment.diffHunk } : {}),
        ...(findingBody ? { findingBody } : {}),
        ...(reviewer ? { reviewer } : {}),
        ...(boundedReplies.length > 0 ? { replies: boundedReplies } : {}),
      }
    : undefined;

  return {
    ...(replyRootCommentId !== undefined ? { replyRootCommentId } : {}),
    ...(loupeThread ? { loupeThread } : {}),
    ...(promptContext ? { promptContext } : {}),
  };
}

// Reserved lifecycle phrases, compared after `normalizeReservedScan`. A chat
// line containing any of them is dropped so model output cannot forge a
// `Verified fixed`, stranded-cleared, superseded, or dismissal record.
const RESERVED_CHAT_PHRASES = [
  "✅verifiedfixed",
  "verifiedfixedin",
  "✅cleared",
  "dismissedby@",
  "loupe:strandedcleared",
  "loupe:dismissalsuperseded",
  "loupe:dismissedby",
  "loupe:reopened",
] as const;

/** Fold a line for reserved-phrase scanning: NFKC, drop all whitespace, format chars, variation selectors, and Markdown/punctuation decoration. */
function normalizeReservedScan(line: string): string {
  return line
    .normalize("NFKC")
    .replace(/[\s\p{Cf}\uFE0E\uFE0F*_`~>#|\\[\]()-]/gu, "")
    .toLowerCase();
}

/**
 * Strip hidden Loupe control markers (`<!-- loupe:... -->` / `<!-- loupe-review... -->`)
 * and any line carrying a reserved lifecycle phrase (`✅ Verified fixed`,
 * `✅ Cleared`, `Dismissed by @`, stranded-cleared / superseded / dismissed-by
 * markers) regardless of leading Unicode whitespace (NBSP, zero-width) or
 * Markdown decoration, so prompt injection in PR comments cannot forge
 * dismissal, verification, or clearance records.
 */
export function sanitizeChatOutput(text: string): string {
  let out = text;
  let prev: string;
  do {
    prev = out;
    out = out.replace(/<!--\s*loupe\b[\s\S]*?-->/gi, "");
  } while (out !== prev);
  return out
    .split(/\r?\n/)
    .filter((line) => {
      const folded = normalizeReservedScan(line);
      return !RESERVED_CHAT_PHRASES.some((p) => folded.includes(p));
    })
    .join("\n")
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
  // be a non-bot human with real push access (`admin`/`maintain`/`write`) on
  // the repo, since the command reaches agent execution, job secrets, and a
  // branch push. Never pre-reject on `author_association`: under a repo-scoped
  // `GITHUB_TOKEN`, GitHub hides private org membership and reports org
  // admins/writers as `CONTRIBUTOR` or `NONE`. Ignore silently so unauthorized
  // actors cannot trigger writes.
  const octokit = makeOctokit(config.token, logger);
  if (
    !(await isAuthorizedThreadAuthor(
      octokit,
      { owner: config.owner, repo: config.repo },
      {
        login: comment.login,
        authorAssociation: comment.authorAssociation,
        isBot: comment.authorIsBot,
      },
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
  const isDeltaReview =
    isReviewCommand && /^review\s+delta[\s.!]*$/i.test(instruction);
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
        isDismiss: Boolean(dismissMatch),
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
  // workflow gated forks.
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
    process.exitCode = 1;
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
    const priorDismissal = priorReplies
      .filter(
        (r) =>
          !r.hasLeadingWhitespace &&
          (selfLogin ? isSameActor(r.author, selfLogin) : isBotLogin(r.author)),
      )
      .map((r) => parseTrustedDismissalReply(r.body))
      .findLast((parsed) => parsed !== undefined);
    // Only the final reply counts. Repeat the original confirmation on retry
    // only if the recorded actor is still authorized.
    let alreadyHasDismissalMarker = false;
    if (priorDismissal && typeof isAuthorizedDismissalActor === "function") {
      try {
        alreadyHasDismissalMarker = await isAuthorizedDismissalActor(
          octokit,
          ref,
          priorDismissal.actor,
        );
      } catch {
        alreadyHasDismissalMarker = false;
      }
    }
    const loupeThread = threadCtx.loupeThread;
    const maybeDismissStaleRequestChanges = async (): Promise<void> => {
      if (
        !initialPr.merged &&
        initialPr.state === "open" &&
        typeof initialPr.head?.sha === "string" &&
        initialPr.head.sha.length > 0 &&
        loupeThread.severity !== "warning" &&
        loupeThread.severity !== "nit" &&
        typeof dismissStaleLoupeRequestChanges === "function"
      ) {
        await dismissStaleLoupeRequestChanges(octokit, ref, logger, {
          runHeadSha: initialPr.head.sha,
          allowAnchoredInlineBlockers: true,
          requireSummary: true,
          ...(config.commentScope ? { scope: config.commentScope } : {}),
        });
      }
    };
    const retry =
      loupeThread.isResolved && alreadyHasDismissalMarker
        ? priorDismissal
        : undefined;
    const actor = retry?.actor ?? comment.login;
    const rawReason = retry ? retry.reason : dismissMatch[1]?.trim();
    const cleanReason = rawReason
      ?.replace(/<!--|-->/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 200);
    const marker = formatDismissalMarker(actor, cleanReason);
    const confirmation = cleanReason
      ? `✅ Dismissed by @${actor} (${cleanReason}). Loupe will not re-raise this finding on this PR.\n\n${marker}`
      : `✅ Dismissed by @${actor}. Loupe will not re-raise this finding on this PR.\n\n${marker}`;
    let dismissedThread = false;
    try {
      // An unresolved thread always gets a FRESH confirmation (never a reused
      // older clearance). When GitHub forbids resolving (`viewerCanResolve:
      // false`), the confirmation alone is the authorized clearance record.
      if (!threadCtx.loupeThread.isResolved) {
        try {
          await resolveReviewThread(octokit, threadCtx.loupeThread.threadId);
        } catch (err) {
          if (
            typeof isResolveForbiddenError !== "function" ||
            !isResolveForbiddenError(err)
          ) {
            throw err;
          }
          logger.warn(
            "Cannot resolve Loupe thread; posting dismissal confirmation on the open thread",
            {
              thread: threadCtx.loupeThread.threadId,
              error: err instanceof Error ? err.message : String(err),
            },
          );
        }
      }
      await reply.post(confirmation);
      dismissedThread = true;
    } catch (err) {
      process.exitCode = 1;
      try {
        await postFailure(reply, "dismissal", err, logger);
      } catch (postErr) {
        logger.warn("Could not post dismissal failure comment", {
          error: postErr instanceof Error ? postErr.message : String(postErr),
        });
      }
    }
    if (dismissedThread) {
      await maybeDismissStaleRequestChanges();
    }
    return;
  }

  // Verify whether the initial chat checkout in `config.workdir` is actually
  // a clean trusted base-branch revision (never inferring provenance from the
  // GitHub event name, since even `issue_comment` / `workflow_dispatch`
  // workflows can explicitly check out the PR head/merge ref).
  const verifyTrustedBaseCheckout = async (): Promise<boolean> => {
    if (!config.configPath) return false;
    const baseDir = resolve(config.workdir);
    if (!existsSync(join(baseDir, ".git"))) return false;
    const absConfig = resolve(config.configPath);
    const relConfig = relative(baseDir, absConfig).replace(/\\/g, "/");
    if (!relConfig || relConfig.startsWith("..")) return false;
    // Reject any symlink segment along configPath.
    let cur = baseDir;
    for (const part of relConfig.split("/").filter(Boolean)) {
      cur = join(cur, part);
      try {
        if (lstatSync(cur).isSymbolicLink()) return false;
      } catch {
        return false;
      }
    }
    // Require the config file to be a regular tracked blob in HEAD and match
    // the committed blob bytes verbatim (so ignored untracked files, symlinks,
    // or uncommitted local edits can never pass as trusted base config).
    const lsTree = spawnSync(
      "git",
      ["-C", baseDir, "ls-tree", "HEAD", "--", relConfig],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    if (lsTree.status !== 0) return false;
    const treeMatch = /^(100644|100755) blob ([0-9a-f]{40,64})\t/.exec(
      lsTree.stdout.trim(),
    );
    if (!treeMatch?.[2]) return false;
    const committedBlob = spawnSync(
      "git",
      ["-C", baseDir, "cat-file", "blob", treeMatch[2]],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    if (committedBlob.status !== 0 || !Buffer.isBuffer(committedBlob.stdout)) {
      return false;
    }
    try {
      const diskBytes = readFileSync(absConfig);
      if (!diskBytes.equals(committedBlob.stdout)) return false;
    } catch {
      return false;
    }
    const headRes = spawnSync(
      "git",
      ["-C", baseDir, "rev-parse", "--verify", "HEAD"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    const localHead = headRes.status === 0 ? headRes.stdout.trim() : "";
    if (!localHead) return false;
    const baseSha = initialPr.base?.sha;
    if (baseSha && localHead === baseSha) return true;
    const defaultBranch = initialPr.base?.repo?.default_branch;
    const compareApi = octokit.repos?.compareCommitsWithBasehead;
    if (!defaultBranch || typeof compareApi !== "function") return false;
    try {
      const { data: cmp } = await compareApi({
        owner: ref.owner,
        repo: ref.repo,
        basehead: `${localHead}...${defaultBranch}`,
      });
      return cmp.status === "ahead" || cmp.status === "identical";
    } catch {
      return false;
    }
  };

  if (isReviewCommand) {
    logger.info("Chat command: review", { delta: isDeltaReview });
    const ackId = await reply.post(
      isDeltaReview
        ? "🔍 On it: re-reviewing changes since the last Loupe review."
        : "🔍 On it: re-reviewing this PR.",
    );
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
      // Verify base-checkout provenance and load reviewers BEFORE switching
      // workdir to the PR head, so a PR branch cannot tamper with reviewer
      // definitions or bypass the harness guard.
      const trustedConfig = await verifyTrustedBaseCheckout();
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
      let summarySkippedReason: string | undefined;
      try {
        // Reviewer failures are already reported per reviewer by runReviews;
        // only a setup error reaches the catch below. Outcomes are returned so
        // main() can surface the run's status even when summary posting throws.
        outcomes = await runReviews(
          fallbackWorkdir ? { ...config, workdir: fallbackWorkdir } : config,
          logger,
          {
            full: !isDeltaReview,
            agentic: hasPrHead ? undefined : false,
            checkoutValid: hasPrHead,
            checkedOutSha: hasPrHead ? initialPr.head.sha : undefined,
            prefetchedReviewers,
            trustedConfig,
            onSummarySkipped: (reason) => {
              summarySkippedReason = reason;
            },
          },
        );
      } finally {
        if (fallbackWorkdir) {
          rmSync(fallbackWorkdir, { recursive: true, force: true });
        }
      }
      if (outcomes.some((o) => !o.ok)) process.exitCode = 1;
      // Housekeeping only: the review already completed, so a failed PR
      // re-read or ack edit must never discard the outcomes main() reports.
      try {
        const { data: pr } = await octokit.pulls.get(ref);
        // Apply the same freshness rule as the combined-summary gate (issue
        // #39): the re-review was an explicit request, so the ack should still
        // resolve, but if the PR merged or closed while the reviewers ran, do
        // not post the verdict summary onto a dead PR.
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
            renderReviewCompletion(
              outcomes,
              reviewedHeadSha,
              config.dirs,
              summarySkippedReason ? { summarySkippedReason } : undefined,
            ),
          );
        }
      } catch (ackErr: unknown) {
        logger.warn("Could not update the re-review acknowledgement", {
          error: ackErr instanceof Error ? ackErr.message : String(ackErr),
        });
      }
    } catch (err) {
      if (err instanceof ReviewSupersededError) {
        logger.info(
          "Chat command stopped early after PR state change: review",
          {
            reason: err.reason,
          },
        );
        if (err.reason === "head-moved" || err.reason === "pr-closed") {
          const message =
            err.reason === "head-moved"
              ? "⏸️ Re-review superseded: a newer commit was pushed while this review was running."
              : "⏹️ Re-review cancelled: this pull request was closed or merged.";
          try {
            // Bound the cancellation acknowledgement write strictly with no
            // transport or throttle retries so a slow/rate-limited edit cannot
            // hold a serialized PR lock open past 3s.
            await reply.update(ackId, message, AbortSignal.timeout(3_000), {
              noRetry: true,
            });
          } catch (ackErr: unknown) {
            logger.warn(
              "Could not update superseded re-review acknowledgement",
              {
                error:
                  ackErr instanceof Error ? ackErr.message : String(ackErr),
              },
            );
          }
        }
        throw err;
      }
      if (err instanceof ReviewSignalAbortError) {
        logger.warn("Chat command cancelled by termination signal: review", {
          signal: err.signal,
          exitCode: err.exitCode,
        });
        process.exitCode = err.exitCode;
        throw err;
      }
      const reason = err instanceof Error ? err.message : String(err);
      logger.error("Chat command failed: review", { error: reason });
      process.exitCode = 1;
      try {
        await reply.update(
          ackId,
          err instanceof CombinedSummaryPublicationError
            ? `⚠️ Re-review finished, but Loupe could not publish the combined summary: ${reason.slice(0, 500)}\n\nSee the Actions run logs for details.`
            : `⚠️ Loupe could not complete the re-review: ${reason.slice(0, 500)}\n\nSee the Actions run logs for details.`,
        );
      } catch (ackErr: unknown) {
        // Never mask the original error (main() recovers outcomes from a
        // CombinedSummaryPublicationError).
        logger.warn("Could not update the re-review acknowledgement", {
          error: ackErr instanceof Error ? ackErr.message : String(ackErr),
        });
      }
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
      // Exact `@loupe fix blockers` (or `--blockers`) scopes to open blocker
      // findings; any other text stays a freeform fix instruction.
      const blockersOnly = /^(?:--)?blockers[\s.!]*$/i.test(requested);
      // Bare, `all`, and `blockers` target existing findings; any other text is
      // an explicit instruction.
      const targetsFindings =
        !requested || /^all$/i.test(requested) || blockersOnly;
      let findings: readonly OpenLoupeFinding[] | undefined;
      let findingsHead: string | undefined;
      let extraInstruction: string | undefined;
      // Reviewer definitions and checkout trust are captured BEFORE runFix
      // switches the working tree to the PR head.
      let trustedReviewers: readonly Reviewer[] | undefined;
      let trustedReviewersFailed = false;
      let initialCheckoutVerifiedBasePromise: Promise<boolean> | undefined;
      const preloadTrustedReviewers = (): void => {
        if (!initialCheckoutVerifiedBasePromise) {
          initialCheckoutVerifiedBasePromise = verifyTrustedBaseCheckout();
        }
        if (!config.configPath || trustedReviewers || trustedReviewersFailed) {
          return;
        }
        try {
          trustedReviewers = loadReviewers(config.configPath);
        } catch (err: unknown) {
          trustedReviewersFailed = true;
          logger.warn(
            "Could not preload reviewers from trusted checkout before fix; skipping automatic post-fix re-review",
            {
              configPath: config.configPath,
              error: err instanceof Error ? err.message : String(err),
            },
          );
        }
      };
      // Pushes made with GITHUB_TOKEN suppress GitHub's `synchronize` webhook,
      // so run an incremental delta re-review in-process immediately after a
      // successful push to verify fixed threads and dismiss stale reviews.
      const runPostFixIncrementalReview = async (
        fixResult: FixRunResult,
      ): Promise<void> => {
        if (!fixResult.pushed) return;
        const { headRef, shortSha, verifyNote, modelFooter } = fixResult;
        const pushed = `✅ Pushed a fix to \`${headRef}\` (\`${shortSha}\`)${verifyNote}.`;
        const confirmation = `${pushed} Re-review with \`@loupe review delta\`.${modelFooter}`;
        let replyCommentId = ackId;
        try {
          replyCommentId = await reply.post(confirmation);
        } catch (err) {
          logger.warn("Could not post fix confirmation after successful push", {
            shortSha,
            error: err instanceof Error ? err.message : String(err),
          });
          try {
            await reply.update(ackId, confirmation);
          } catch (updateErr) {
            logger.warn("Could not update fix acknowledgement after push", {
              error:
                updateErr instanceof Error
                  ? updateErr.message
                  : String(updateErr),
            });
          }
        }
        if (config.configPath && !trustedReviewers) {
          logger.warn(
            "Skipping automatic post-fix incremental re-review: trusted reviewer config unavailable",
            { headSha: fixResult.headSha.slice(0, 9) },
          );
          return;
        }
        let summarySkippedReason: string | undefined;
        try {
          logger.info(
            "Running automatic incremental re-review after fix push",
            {
              headSha: fixResult.headSha.slice(0, 9),
            },
          );
          const trustedConfig = initialCheckoutVerifiedBasePromise
            ? await initialCheckoutVerifiedBasePromise
            : false;
          const outcomes = await runReviews(config, logger, {
            full: false,
            checkoutValid: true,
            checkedOutSha: fixResult.headSha,
            prefetchedReviewers: trustedReviewers,
            trustedConfig,
            onSummarySkipped: (reason) => {
              summarySkippedReason = reason;
            },
          });
          const reviewedHeadSha =
            outcomes.find(
              (o): o is Extract<ReviewerOutcome, { ok: true }> =>
                o.ok && Boolean(o.result.reviewedHeadSha),
            )?.result.reviewedHeadSha ?? fixResult.headSha;
          const completion = renderReviewCompletion(
            outcomes,
            reviewedHeadSha,
            config.dirs,
            summarySkippedReason ? { summarySkippedReason } : undefined,
          );
          try {
            await reply.update(
              replyCommentId,
              `${pushed}\n\n${completion}${modelFooter}`,
            );
          } catch (updateErr: unknown) {
            logger.warn(
              "Could not update fix reply with post-fix re-review completion",
              {
                error:
                  updateErr instanceof Error
                    ? updateErr.message
                    : String(updateErr),
              },
            );
          }
        } catch (err: unknown) {
          if (err instanceof ReviewSupersededError) {
            logger.info(
              "Automatic post-fix incremental re-review superseded; keeping fix reply intact",
              {
                headSha: fixResult.headSha.slice(0, 9),
                reason: err.reason,
              },
            );
            return;
          }
          if (err instanceof ReviewSignalAbortError) {
            process.exitCode = err.exitCode;
            throw err;
          }
          const errMessage = err instanceof Error ? err.message : String(err);
          logger.warn(
            "Automatic post-fix incremental re-review failed; keeping fix reply intact",
            {
              headSha: fixResult.headSha.slice(0, 9),
              error: errMessage,
            },
          );
          if (/Refusing untrusted PR config/i.test(errMessage)) {
            try {
              await reply.update(
                replyCommentId,
                `${pushed}\n\n⚠️ Automatic incremental re-review was refused because the initial checkout could not be verified for an unpinned non-\`pi\` harness. Pin \`harness: pi\` (and \`verify-harness: pi\`) or check out the default branch, then rerun with \`@loupe review delta\`.${modelFooter}`,
              );
            } catch (updateErr: unknown) {
              logger.warn(
                "Could not update fix reply with post-fix re-review refusal notice",
                {
                  error:
                    updateErr instanceof Error
                      ? updateErr.message
                      : String(updateErr),
                },
              );
            }
          }
        }
      };
      // True when every target finding's reviewer sets `verifyCommand: false`.
      // Explicit instructions (no findings) always keep the workflow command.
      const isVerifyOptedOut = (): boolean => {
        if (!config.verifyCommand || !config.configPath || !findings?.length) {
          return false;
        }
        trustedReviewers ??= loadReviewers(config.configPath);
        const optedOut = new Set(
          trustedReviewers
            .filter((reviewer) => reviewer.verifyCommand === false)
            .map((reviewer) => reviewer.name),
        );
        return findings.every((finding) => optedOut.has(finding.reviewer));
      };

      if (isReviewThread && !threadCtx?.promptContext && targetsFindings) {
        // Fail closed: never widen an inline command to PR-wide findings.
        await reply.update(
          ackId,
          "I couldn't load this review thread's context, so I did not edit anything. Retry here, or comment `@loupe fix` at the PR level.",
        );
        return;
      }

      if (isReviewThread && threadCtx?.promptContext) {
        // Thread-scoped fix: target ONLY this single review thread's finding.
        findingsHead = initialPr.head.sha;
        const explicitInstruction = targetsFindings ? "" : requested;
        if (!explicitInstruction && threadCtx.loupeThread?.isResolved) {
          await reply.update(
            ackId,
            "This Loupe finding is already resolved, so I did not edit anything. Use `@loupe fix <what to change>` to request a specific edit.",
          );
          return;
        }
        if (
          !explicitInstruction &&
          !threadCtx.loupeThread &&
          threadCtx.promptContext.reviewer
        ) {
          await reply.update(
            ackId,
            "I couldn't verify that this Loupe finding is still open, so I did not edit anything. Retry, or use `@loupe fix <what to change>` to request a specific edit.",
          );
          return;
        }
        if (blockersOnly && threadCtx.loupeThread?.severity !== "blocker") {
          await reply.update(
            ackId,
            "This review thread is not an open Loupe blocker. Use `@loupe fix` to fix it anyway.",
          );
          return;
        }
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
          if (explicitInstruction) {
            extraInstruction = explicitInstruction;
          }
          const loc = t.line !== null ? `${t.path}:${t.line}` : t.path;
          await reply.update(
            ackId,
            `🔧 Fixing this thread finding on \`${loc}\`. I'll reply here when the commit is pushed.`,
          );
        } else {
          if (!explicitInstruction && !threadCtx.promptContext.findingBody) {
            await reply.update(
              ackId,
              "I didn't find an authorized finding or fix instruction in this review thread. Specify what to change with `@loupe fix <what to change>`.",
            );
            return;
          }
          await reply.update(
            ackId,
            `🔧 Working on the fix for this review thread on \`${threadCtx.promptContext.path}\`. I'll reply here when the commit is pushed.`,
          );
        }
        const verifyOptedOut = isVerifyOptedOut();
        preloadTrustedReviewers();
        const fixResult = await runFix(
          config,
          octokit,
          ref,
          findings
            ? `fix finding on ${threadCtx.promptContext.path}`
            : explicitInstruction ||
                `fix review thread on ${threadCtx.promptContext.path}`,
          logger,
          findings,
          findingsHead,
          {
            reply,
            threadContext: threadCtx.promptContext,
            ...(extraInstruction ? { extraInstruction } : {}),
            verifyOptedOut,
          },
        );
        await runPostFixIncrementalReview(fixResult);
        return;
      }

      if (targetsFindings) {
        findingsHead = initialPr.head.sha;
        if (config.configPath) {
          trustedReviewers = loadReviewers(config.configPath);
        }
        const configured = trustedReviewers
          ? trustedReviewers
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
          {
            ...(config.commentScope ? { scope: config.commentScope } : {}),
            matchScopeExactly: true,
          },
        );
        if (blockersOnly) {
          findings = findings.filter((f) => f.severity === "blocker");
          if (findings.length === 0) {
            await reply.update(ackId, "✅ No open Loupe blockers to fix.");
            return;
          }
        }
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
          ? `🔧 Fixing ${findings.length} open ${blockersOnly ? "blocker" : "finding"}${findings.length === 1 ? "" : "s"} from ${new Set(findings.map((finding) => finding.reviewer)).size} reviewer${new Set(findings.map((finding) => finding.reviewer)).size === 1 ? "" : "s"}. I'll update this PR when the commit is pushed.`
          : "🔧 Working on the requested change now. I'll update this PR when the commit is pushed.",
      );
      const verifyOptedOut = isVerifyOptedOut();
      preloadTrustedReviewers();
      const fixResult = await runFix(
        config,
        octokit,
        ref,
        findings
          ? blockersOnly
            ? "fix all open Loupe blockers"
            : "fix all open Loupe findings"
          : requested,
        logger,
        findings,
        findingsHead,
        { reply, verifyOptedOut },
      );
      await runPostFixIncrementalReview(fixResult);
    } catch (err) {
      if (err instanceof ReviewSignalAbortError) {
        logger.warn("Chat command cancelled by termination signal: fix", {
          signal: err.signal,
          exitCode: err.exitCode,
        });
        process.exitCode = err.exitCode;
        throw err;
      }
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
    const safeHarnessName = resolveSafeChatHarnessName(config.harnessName);
    if (safeHarnessName !== config.harnessName) {
      logger.info(
        "Routing @loupe chat question through shell-free in-process pi harness instead of shell-capable harness",
        {
          configuredHarness: config.harnessName,
          effectiveHarness: safeHarnessName,
        },
      );
    }
    const harness = getHarness(safeHarnessName);
    const execution = resolveSafeChatExecutionPlan(
      config,
      harness.credentialKeys,
    );
    const env = normalizeSafeChatEnv(
      await resolveCredentials(execution.credentialKeys, config.providers),
      execution,
    );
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
      model: execution.model,
      agentic: agenticChat,
      readOnly: true,
      allowedReadPaths: chatDiffPath ? [chatDiffPath] : undefined,
      workdir: chatWorkdir,
      env,
      whipConfig: execution.whipConfig,
      maxTurns: config.maxTurns ? Math.min(config.maxTurns, 10) : 10,
      reasoning: config.reasoning,
      cacheKey:
        config.promptCache !== false
          ? `loupe/${config.owner}/${config.repo}/chat`
          : undefined,
      cacheRetention: resolveEffectiveCacheRetention(
        config.promptCache,
        config.cacheRetention,
      ),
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
    process.exitCode = 1;
    try {
      await postFailure(reply, "answer", err, logger);
    } catch (postErr) {
      logger.warn("Could not post chat failure comment", {
        error: postErr instanceof Error ? postErr.message : String(postErr),
      });
    }
    if (err instanceof HarnessError) {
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

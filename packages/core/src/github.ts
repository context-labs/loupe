import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";

import { retry } from "@octokit/plugin-retry";
import { throttling } from "@octokit/plugin-throttling";
import { Octokit } from "@octokit/rest";
import { z } from "zod";

import type { Logger } from "@loupe/logger";

import { renderBlastRadiusDrawer, type BlastRadiusDiagram } from "./diagram";
import type { DiffFile } from "./diff";
import {
  bodySimilarity,
  formatModelDisplay,
  formatModelList,
  normalizeModelId,
  splitModelVoterSuffix,
} from "./ensemble";
export { formatModelDisplay, formatModelList } from "./ensemble";
import { safelistEnv } from "./env";
import {
  computeFindingFingerprint,
  findingFingerprintMarker,
  parseFindingFingerprint,
} from "./fingerprint";
import {
  getSelfLogin,
  getStrictSelfLogin,
  isBotLogin,
  isExactActor,
  isSameActor,
  type PullRef,
} from "./github-actor";
export {
  getSelfLogin,
  getStrictSelfLogin,
  isBotLogin,
  isExactActor,
  isSameActor,
  type PullRef,
} from "./github-actor";
import { stripDiffPrefix } from "./local";
import {
  encodePartialPatchesMarker,
  encodePatchesMarker,
  parseLastPartialPatchesMarker,
  parseLastPatchesMarker,
  type PersistedPatchState,
} from "./patch-id";
import { isShardExcludedDiffPath } from "./shard";
import {
  enrichMarkdownCitations,
  formatAggregateAiAgentPromptDrawer,
  formatAiAgentPromptDrawer,
  formatReferencedCodeDrawers,
  stripLoupeDrawers,
  type AggregatePromptFinding,
} from "./markdown-enrich";
import { neutralizeMarkers } from "./parse";
import { resolveWithin } from "./paths";
import {
  RESERVED_COMMENT_SCOPES,
  listLoupeThreadsWithMeta,
  normalizeCommentScope,
  parseFindingMarker,
  parseSummaryMarkerToken,
  type LoupeThread,
} from "./threads";
export {
  COMMENT_SCOPE_RE,
  normalizeCommentScope,
  parseSummaryMarkerToken,
} from "./threads";
import {
  anchorLabel,
  severityRank,
  type Concern,
  type Finding,
  type FindingConsensus,
  type FindingProof,
  type Note,
  type ReviewOutput,
  type Severity,
} from "./types";

// Cap every paginated fetch. A fork PR can inflate files/comments/reviews
// without limit, turning each run into a self-DoS (GitHub API + inference-token
// cost scale with attacker input). 20 pages × 100 per page = 2000 items is well
// past any real PR; beyond it we stop walking.
// The cap is fixed because tuning for a 2000+ item PR adds little value.
const MAX_PAGES = 20;

/** octokit.paginate map callback that stops after MAX_PAGES. One counter per call. */
function capPages<T>(): (response: { data: T[] }, done: () => void) => T[] {
  let pages = 0;
  return (response, done) => {
    if (++pages >= MAX_PAGES) done();
    return response.data;
  };
}

/**
 * Paginate a REST list endpoint capped at MAX_PAGES while reporting whether
 * pagination hit its cap (truncated). Used by fail-closed security gates.
 */
async function paginateWithTruncation<T>(
  octokit: Octokit,
  method: unknown,
  params: Record<string, unknown>,
): Promise<{ readonly items: readonly T[]; readonly truncated: boolean }> {
  let pages = 0;
  let truncated = false;
  const perPage =
    typeof params["per_page"] === "number" && params["per_page"] > 0
      ? params["per_page"]
      : 100;
  const items = (await octokit.paginate(
    method as never,
    params as never,
    (
      response: { data: T[]; headers?: { link?: string } },
      done: () => void,
    ) => {
      pages += 1;
      if (pages >= MAX_PAGES) {
        const link = response.headers?.link;
        const hasNext =
          typeof link === "string"
            ? link.includes('rel="next"')
            : response.data.length >= perPage;
        if (hasNext) truncated = true;
        done();
      }
      return response.data;
    },
  )) as readonly T[];
  if (!truncated && items.length >= MAX_PAGES * perPage) {
    truncated = true;
  }
  return { items, truncated };
}

export type PullContext = {
  readonly title: string;
  readonly description: string;
  readonly files: readonly DiffFile[];
  /** The PR base branch name (e.g. `main`) when fetched. */
  readonly baseRef?: string;
  /** The PR base commit SHA (target branch tip when fetched). */
  readonly baseSha?: string;
  /** The PR head commit SHA (what this review is of). */
  readonly headSha: string;
  /** Every file path that exists at `head` (the full PR file list). */
  readonly headPaths: ReadonlySet<string>;
  /**
   * True when the changed-file list is incomplete (pagination cap hit, or
   * fewer files listed than `changed_files`). `files`/`headPaths` then omit
   * real PR files, so an empty scope or a missing path proves nothing.
   */
  readonly filesTruncated?: boolean;
};

const SUPERSEDED_MUTATION_ERROR_MESSAGE =
  "Review superseded: mutation rejected";

function createSupersededMutationError(): Error {
  const err = new Error(SUPERSEDED_MUTATION_ERROR_MESSAGE);
  err.name = "AbortError";
  return err;
}

function isSupersededMutationError(err: unknown): boolean {
  return (
    err instanceof Error && err.message === SUPERSEDED_MUTATION_ERROR_MESSAGE
  );
}

const ResilientOctokit = Octokit.plugin(
  (octokit) => {
    // Register inside both retry loops so even an already scheduled attempt
    // (including a plugin-throttling replay after a retry-after wait) checks
    // cancellation and mutation admission right before reaching the transport.
    octokit.hook.before("request", async (options) => {
      const reqOpts = options.request as
        | {
            signal?: AbortSignal;
            admitMutation?: () => boolean;
            admitRetry?: () => boolean | Promise<boolean>;
          }
        | undefined;
      reqOpts?.signal?.throwIfAborted();
      if (reqOpts?.admitMutation && !reqOpts.admitMutation()) {
        throw createSupersededMutationError();
      }
      if (reqOpts?.admitRetry && !(await reqOpts.admitRetry())) {
        throw createSupersededMutationError();
      }
    });
    octokit.hook.error("request", (error, options) => {
      // A cancelled fetch can surface as a retryable HTTP 500.
      options.request?.signal?.throwIfAborted();
      throw error;
    });
  },
  retry,
  throttling,
);

function requestSignal(
  signal?: AbortSignal,
  opts?: {
    readonly noRetry?: boolean;
    readonly admitMutation?: () => boolean;
    readonly admitRetry?: () => boolean | Promise<boolean>;
  },
) {
  if (!signal && !opts?.noRetry && !opts?.admitMutation && !opts?.admitRetry) {
    return {};
  }
  return {
    request: {
      ...(signal ? { signal } : {}),
      ...(opts?.noRetry ? { retries: 0, noThrottleRetry: true } : {}),
      ...(opts?.admitMutation ? { admitMutation: opts.admitMutation } : {}),
      ...(opts?.admitRetry ? { admitRetry: opts.admitRetry } : {}),
    },
  };
}

const MAX_THROTTLE_RETRIES = 3;
const MAX_THROTTLE_WAIT_SECONDS = 60;

/**
 * Octokit's default logger prints request warnings (like the expected 404s from
 * probing for optional convention docs) straight to the console. Route them all
 * through our logger at debug so they don't clutter info-level output.
 *
 * Includes `@octokit/plugin-retry` (transient 5xx/network errors) and
 * `@octokit/plugin-throttling` (primary + secondary rate limits with bounded
 * wait) so multi-reviewer bursts stay resilient under GitHub API limits.
 */
export function makeOctokit(token: string, logger: Logger): Octokit {
  return new ResilientOctokit({
    auth: token,
    log: {
      debug: (m) => logger.debug(m),
      info: (m) => logger.debug(m),
      warn: (m) => logger.debug(m),
      error: (m) => logger.debug(m),
    },
    retry: {
      // Let plugin-throttling exclusively handle 429 rate-limit responses so a
      // declined rate limit (retryAfter > 60s or exhausted budget) is never
      // re-issued by plugin-retry.
      doNotRetry: [400, 401, 403, 404, 422, 429],
    },
    throttle: {
      onRateLimit: (retryAfter, options, _octokit, retryCount) => {
        const reqOpts = options.request as
          | {
              signal?: AbortSignal;
              noThrottleRetry?: boolean;
              admitMutation?: () => boolean;
            }
          | undefined;
        const shouldRetry =
          !reqOpts?.signal?.aborted &&
          !reqOpts?.noThrottleRetry &&
          (!reqOpts?.admitMutation || reqOpts.admitMutation()) &&
          retryCount < MAX_THROTTLE_RETRIES &&
          retryAfter <= MAX_THROTTLE_WAIT_SECONDS;
        logger.warn("GitHub primary rate limit hit", {
          method: options.method,
          url: options.url,
          retryAfter,
          retryCount,
          retrying: shouldRetry,
        });
        return shouldRetry;
      },
      onSecondaryRateLimit: (retryAfter, options, _octokit, retryCount) => {
        const reqOpts = options.request as
          | {
              signal?: AbortSignal;
              noThrottleRetry?: boolean;
              admitMutation?: () => boolean;
            }
          | undefined;
        const shouldRetry =
          !reqOpts?.signal?.aborted &&
          !reqOpts?.noThrottleRetry &&
          (!reqOpts?.admitMutation || reqOpts.admitMutation()) &&
          retryCount < MAX_THROTTLE_RETRIES &&
          retryAfter <= MAX_THROTTLE_WAIT_SECONDS;
        logger.warn("GitHub secondary rate limit hit", {
          method: options.method,
          url: options.url,
          retryAfter,
          retryCount,
          retrying: shouldRetry,
        });
        return shouldRetry;
      },
    },
  });
}

/** Fetch PR metadata and the changed files (with patches) in one place. */
export async function fetchPullContext(
  octokit: Octokit,
  ref: PullRef,
): Promise<PullContext> {
  const { data: pr } = await octokit.pulls.get(ref);
  const { items: files, truncated: pageCapped } = await paginateWithTruncation<{
    readonly filename: string;
    readonly patch?: string;
    readonly previous_filename?: string;
  }>(octokit, octokit.pulls.listFiles, { ...ref, per_page: 100 });
  const filesTruncated =
    pageCapped ||
    (typeof pr.changed_files === "number" && pr.changed_files > files.length);
  return {
    title: pr.title,
    description: pr.body ?? "",
    files: files.map((f) => ({
      path: f.filename,
      patch: f.patch,
      ...(f.previous_filename ? { previousPath: f.previous_filename } : {}),
    })),
    ...(pr.base?.ref ? { baseRef: pr.base.ref } : {}),
    ...(pr.base?.sha ? { baseSha: pr.base.sha } : {}),
    headSha: pr.head.sha,
    headPaths: new Set(files.map((f) => f.filename)),
    ...(filesTruncated ? { filesTruncated: true } : {}),
  };
}

/**
 * Why a pre-publish review was skipped. The PR can change state between the
 * start of a run and the moment loupe is ready to post; re-reading it right
 * before publishing catches a merge, close, or head move that happened while
 * inference was running. See issue #39.
 */
export type SkipReason = "merged" | "closed" | "head-moved";

/** A pre-publish freshness check result: either publishable, or why not. */
export type PublishCheck =
  | { readonly publishable: true }
  | { readonly publishable: false; readonly reason: SkipReason };

/**
 * Re-read the pull request right before publishing and decide whether it is
 * still safe to post findings onto it. The review runs for minutes and the PR
 * can merge, close, or receive a new push in that window; posting onto a dead
 * diff reads as the author ignoring the tool when they never had a chance.
 *
 * `reviewedHeadSha` is the head SHA the review was computed against (captured
 * at the start of the run). A different current head means the findings are
 * anchored to a commit the branch has moved past, so they are not published.
 */
export async function checkPublishable(
  octokit: Octokit,
  ref: PullRef,
  reviewedHeadSha: string,
): Promise<PublishCheck> {
  const { data: pr } = await octokit.pulls.get(ref);
  if (pr.merged) return { publishable: false, reason: "merged" };
  if (pr.state === "closed") return { publishable: false, reason: "closed" };
  if (pr.head.sha !== reviewedHeadSha) {
    return { publishable: false, reason: "head-moved" };
  }
  return { publishable: true };
}

/**
 * Re-read the pull request and report whether it is still open (not merged, not
 * closed). Used to gate writes that carry findings but are not anchored to a
 * specific head for the combined summary, where a head move is already handled
 * per reviewer (`checkPublishable`) and the only fatal state is the PR being
 * gone. Comparing heads here would need a run-start anchor that can race the
 * reviewers' own fetches and falsely skip a summary whose inline comments are
 * valid on the current head, so this check deliberately ignores the head.
 */
export async function checkPrOpen(
  octokit: Octokit,
  ref: PullRef,
): Promise<
  | { readonly open: true }
  | { readonly open: false; readonly reason: "merged" | "closed" }
> {
  const { data: pr } = await octokit.pulls.get(ref);
  if (pr.merged) return { open: false, reason: "merged" };
  if (pr.state === "closed") return { open: false, reason: "closed" };
  return { open: true };
}

/**
 * Shared PR comment/review history fetched once per orchestrator run so
 * concurrent reviewers avoid N redundant paginated `listComments` /
 * `listReviews` walks during incremental `getLastReviewed` lookups.
 */
export type PullHistory = {
  readonly self: string;
  readonly issueComments: readonly {
    readonly user?: { readonly login?: string } | null;
    readonly body?: string | null;
    readonly created_at?: string;
    readonly updated_at?: string;
  }[];
  /** Lazily loaded only when a reviewer has no marker in issue comments. */
  reviews?: Promise<
    readonly {
      readonly user?: { readonly login?: string } | null;
      readonly body?: string | null;
    }[]
  >;
};

export async function fetchPullHistory(
  octokit: Octokit,
  ref: PullRef,
): Promise<PullHistory> {
  const [self, issueComments] = await Promise.all([
    getSelfLogin(octokit),
    listIssueComments(octokit, ref),
  ]);
  return { self, issueComments };
}

/**
 * Order `self`-authored issue comments for summary-marker lookup, most
 * authoritative first:
 * 1. Active (non-stale) summaries before stale-tagged legacy summaries: a
 *    combined summary carries forward the newest marker of every reviewer, so
 *    a stale standalone comment is only a last-resort fallback.
 * 2. Within each group, most recently UPDATED first (`updated_at`, falling
 *    back to `created_at`). The combined summary is edited in place, so its
 *    creation position says nothing about how fresh its sections are: a newer
 *    combined section (e.g. scope-cleared at the current head) must beat an
 *    older standalone summary created after the combined comment.
 * 3. Comments without timestamps keep newest-created-first order.
 */
function orderSummaryCommentsByRecency<
  T extends {
    readonly user?: { readonly login?: string | null } | null;
    readonly body?: string | null;
    readonly created_at?: string;
    readonly updated_at?: string;
  },
>(comments: readonly T[], self: string): T[] {
  const stamp = (c: T): number | undefined => {
    const t = Date.parse(c.updated_at ?? c.created_at ?? "");
    return Number.isFinite(t) ? t : undefined;
  };
  return comments
    .map((comment, index) => ({ comment, index }))
    .filter(({ comment }) => isExactActor(comment.user?.login, self))
    .sort((a, b) => {
      const staleA = a.comment.body?.includes("<!-- loupe:summary:stale -->")
        ? 1
        : 0;
      const staleB = b.comment.body?.includes("<!-- loupe:summary:stale -->")
        ? 1
        : 0;
      if (staleA !== staleB) return staleA - staleB;
      const ta = stamp(a.comment);
      const tb = stamp(b.comment);
      if (ta !== undefined && tb !== undefined && ta !== tb) return tb - ta;
      return b.index - a.index;
    })
    .map(({ comment }) => comment);
}

/**
 * What we know about this reviewer's previous review of the PR. `unknown`
 * means the lookup itself failed, which is different from "no prior review":
 * the caller must then do a full review without touching prior comments.
 */
export type LastReviewed =
  | {
      readonly unknown: false;
      readonly sha?: string;
      readonly patches?: PersistedPatchState;
    }
  | { readonly unknown: true; readonly reason: string };

/**
 * Extended checkpoint state read by `produceReview` for incremental baseline
 * and turn-capped (`truncatedLegs`) stuck-replay handling.
 */
export type LastReviewedCheckpoint =
  | {
      readonly unknown: false;
      readonly sha?: string;
      readonly patches?: PersistedPatchState;
      /** Non-truncated completed file patches from a prior turn-capped run. */
      readonly partialPatches?: PersistedPatchState;
      /** Head SHA attempted by the latest degraded summary marker, when present. */
      readonly degradedAttemptSha?: string;
      /** Consecutive `truncatedLegs`-only degraded runs stuck on the same baseline. */
      readonly truncatedStreak?: number;
    }
  | { readonly unknown: true; readonly reason: string };

function inferLegacyTruncatedOnlyStreak(sectionBody: string): number {
  // Only infer legacy streak=1 for Turn-capped summaries that have no other
  // degradation. Legacy fallback summaries did not serialize `failedShards`, so
  // they cannot rule out partial shard or fallback-batch failures and must
  // start at 0 until a new run writes a structured `truncatedStreak` row.
  if (!/\*\*Turn-capped:\*\*/.test(sectionBody)) return 0;
  // Bail out if the degraded summary also reports any non-truncation failure.
  if (
    /\*\*Ensemble:\*\*\s*⚠️ degraded/i.test(sectionBody) ||
    /\*\*Coverage:\*\*\s*⚠️/i.test(sectionBody) ||
    /uncovered file\(s\)/i.test(sectionBody) ||
    /\*\*Mode:\*\*[^\n]*fallback/i.test(sectionBody) ||
    /\*\*Verification:\*\*[^\n]*(?:failed|invalid)/i.test(sectionBody) ||
    /\*\*Filtered:\*\*[^\n]*malformed/i.test(sectionBody) ||
    /salvaged/i.test(sectionBody) ||
    /\*\*Scope:\*\*[^\n]*unknown/i.test(sectionBody)
  ) {
    return 0;
  }
  return 1;
}

function readDegradedTruncatedMetadata(
  commentBody: string | null | undefined,
  reviewerName: string | undefined,
  normalizedScope: string | undefined,
  attemptedSha: string | undefined,
): {
  readonly truncatedStreak: number;
  readonly partialPatches?: PersistedPatchState;
} {
  if (!commentBody) return { truncatedStreak: 0 };
  const reviewerKey = reviewerName ?? "default";
  const isCombined = isAnyCombinedSummaryMarker(commentBody);
  const sectionBody = isCombined
    ? priorReviewerSection(commentBody, reviewerKey, normalizedScope)
    : commentBody;
  if (!sectionBody) return { truncatedStreak: 0 };
  const row = parseSummaryRow(sectionBody);
  let truncatedStreak = 0;
  if (row?.truncatedCheckpointAdvanced) {
    truncatedStreak = 0;
  } else if (row?.truncatedStreak !== undefined) {
    truncatedStreak =
      Number.isInteger(row.truncatedStreak) && row.truncatedStreak > 0
        ? row.truncatedStreak
        : 0;
  } else if (attemptedSha) {
    truncatedStreak = inferLegacyTruncatedOnlyStreak(sectionBody);
  }
  const partialPatches =
    truncatedStreak > 0
      ? parseLastPartialPatchesMarker(
          sectionBody,
          reviewerName,
          normalizedScope,
        )
      : undefined;
  return {
    truncatedStreak,
    ...(partialPatches ? { partialPatches } : {}),
  };
}

/**
 * Extended variant of {@link getLastReviewed} that also surfaces consecutive
 * turn-capped (`truncatedLegs`) streak metadata and partial non-truncated file
 * patches so repeated pushes cannot loop indefinitely on a stuck baseline.
 */
export async function getLastReviewedCheckpoint(
  octokit: Octokit,
  ref: PullRef,
  reviewerName: string | undefined,
  prefetchedHistory?: PullHistory,
  scope?: string,
): Promise<LastReviewedCheckpoint> {
  try {
    const normalizedScope = normalizeCommentScope(scope);
    const self = prefetchedHistory?.self ?? (await getSelfLogin(octokit));
    const comments = prefetchedHistory
      ? [...prefetchedHistory.issueComments]
      : await listIssueComments(octokit, ref);
    const reset = makeBaselineResetMarker(reviewerName, normalizedScope);
    const summaryPrefix = summaryMarkerPrefix(reviewerName, normalizedScope);
    for (const comment of orderSummaryCommentsByRecency(comments, self)) {
      // A baseline reset (unmatched `whenChanged` trigger) means "no reviewed
      // baseline": stop here rather than fall back to an older marker.
      if (hasMarkerLine(comment.body, reset)) return { unknown: false };
      const parsed = parseLastMarker(comment.body, summaryPrefix);
      if (parsed.found) {
        if (parsed.degraded) {
          const meta = readDegradedTruncatedMetadata(
            comment.body,
            reviewerName,
            normalizedScope,
            parsed.attemptedSha,
          );
          return {
            unknown: false,
            ...(parsed.sha ? { sha: parsed.sha } : {}),
            ...(parsed.attemptedSha
              ? { degradedAttemptSha: parsed.attemptedSha }
              : {}),
            ...(meta.truncatedStreak > 0
              ? { truncatedStreak: meta.truncatedStreak }
              : {}),
            ...(meta.partialPatches
              ? { partialPatches: meta.partialPatches }
              : {}),
          };
        }
        if (parsed.sha) {
          const patches = parseLastPatchesMarker(
            comment.body,
            reviewerName,
            normalizedScope,
          );
          return {
            unknown: false,
            sha: parsed.sha,
            ...(patches ? { patches } : {}),
          };
        }
      }
    }

    // Legacy review-body markers are unscoped; skip them when a comment scope
    // is configured so sibling scopes with matching reviewer names never cross-read.
    if (normalizedScope) {
      return { unknown: false };
    }

    let reviews: readonly {
      readonly user?: { readonly login?: string } | null;
      readonly body?: string | null;
    }[];
    if (prefetchedHistory) {
      prefetchedHistory.reviews ??= octokit.paginate(
        octokit.pulls.listReviews,
        { ...ref, per_page: 100 },
        capPages(),
      );
      reviews = [...(await prefetchedHistory.reviews)];
    } else {
      reviews = await octokit.paginate(
        octokit.pulls.listReviews,
        { ...ref, per_page: 100 },
        capPages(),
      );
    }
    for (const review of [...reviews].reverse()) {
      if (review.user?.login !== self) continue;
      const parsed = parseLastMarker(review.body, markerPrefix(reviewerName));
      if (parsed.found) {
        if (parsed.sha) return { unknown: false, sha: parsed.sha };
        if (parsed.degraded) return { unknown: false };
      }
    }
  } catch (err) {
    return {
      unknown: true,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
  return { unknown: false };
}

/**
 * The head SHA this reviewer last reviewed, read from its persistent summary
 * comment. Legacy review-body markers remain a fallback for existing PRs.
 */
export async function getLastReviewed(
  octokit: Octokit,
  ref: PullRef,
  reviewerName: string | undefined,
  prefetchedHistory?: PullHistory,
  scope?: string,
): Promise<LastReviewed> {
  const checkpoint = await getLastReviewedCheckpoint(
    octokit,
    ref,
    reviewerName,
    prefetchedHistory,
    scope,
  );
  if (checkpoint.unknown) return checkpoint;
  return {
    unknown: false,
    ...(checkpoint.sha ? { sha: checkpoint.sha } : {}),
    ...(checkpoint.patches ? { patches: checkpoint.patches } : {}),
  };
}

/** Post a top-level PR comment (used for chat replies). Returns the comment id. */
export async function postIssueComment(
  octokit: Octokit,
  ref: PullRef,
  body: string,
  signal?: AbortSignal,
): Promise<number> {
  const { data } = await octokit.issues.createComment({
    ...requestSignal(signal),
    owner: ref.owner,
    repo: ref.repo,
    issue_number: ref.pull_number,
    body,
  });
  return data.id;
}

/** Replace the body of a top-level PR comment (e.g. turn an "On it" ack into its result). */
export async function updateIssueComment(
  octokit: Octokit,
  ref: PullRef,
  commentId: number,
  body: string,
  signal?: AbortSignal,
  opts?: { readonly noRetry?: boolean },
): Promise<void> {
  await octokit.issues.updateComment({
    ...requestSignal(signal, opts),
    owner: ref.owner,
    repo: ref.repo,
    comment_id: commentId,
    body,
  });
}

/** GitHub's compare endpoint lists at most this many files; at the cap the list may be incomplete. */
const COMPARE_FILE_CAP = 300;
const GIT_SHA_RE = /^[0-9a-f]{7,40}$/i;
const GIT_FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const GIT_COMPARE_TIMEOUT_MS = 30_000;

const GIT_ENV_SAFELIST = [
  "PATH",
  "HOME",
  "USER",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "TMP",
  "TEMP",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "GIT_SSL_CAINFO",
] as const;

export function minimalGitEnv(token?: string): Record<string, string> {
  const base: Record<string, string> = {
    ...safelistEnv(GIT_ENV_SAFELIST),
    GIT_TERMINAL_PROMPT: "0",
  };
  if (!token) return base;
  // Pass ephemeral per-host HTTP Basic auth via GIT_CONFIG_* env vars (never
  // argv) so tokens stay out of process listings while overriding any persisted
  // extraheader from actions/checkout.
  return {
    ...base,
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_1: `Authorization: Basic ${Buffer.from(
      `x-access-token:${token}`,
    ).toString("base64")}`,
  };
}

export type EnsureGitCommitOptions = {
  readonly token?: string;
  readonly fallbackRef?: string;
};

const execFileAsync = promisify(execFile);

type GitExecResult = {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: Error;
};

async function runGitAsync(
  args: readonly string[],
  opts: {
    readonly cwd: string;
    readonly env: Record<string, string>;
    readonly timeout: number;
    readonly maxBuffer: number;
  },
): Promise<GitExecResult> {
  try {
    const { stdout, stderr } = await execFileAsync("git", [...args], {
      cwd: opts.cwd,
      env: opts.env,
      encoding: "utf8",
      timeout: opts.timeout,
      maxBuffer: opts.maxBuffer,
    });
    return { status: 0, stdout, stderr };
  } catch (err: unknown) {
    const e = err as {
      code?: unknown;
      stdout?: unknown;
      stderr?: unknown;
    } | null;
    return {
      status: typeof e?.code === "number" ? e.code : 1,
      stdout: typeof e?.stdout === "string" ? e.stdout : "",
      stderr: typeof e?.stderr === "string" ? e.stderr : "",
      error: err instanceof Error ? err : new Error(String(err)),
    };
  }
}

/**
 * Zero-subprocess check for whether `cwd` is a shallow git checkout
 * (`.git/shallow` exists, supporting both normal `.git` directories and
 * linked worktree/submodule `.git` pointer files). Fails closed (`false`).
 */
export function isShallowGitRepo(cwd: string): boolean {
  if (!cwd) return false;
  try {
    const dotGit = join(cwd, ".git");
    if (!existsSync(dotGit)) return false;
    const st = statSync(dotGit);
    if (st.isDirectory()) {
      return existsSync(join(dotGit, "shallow"));
    }
    if (!st.isFile()) return false;
    const raw = readFileSync(dotGit, "utf8");
    const match = /^gitdir:\s*(.+)$/m.exec(raw);
    const rawDir = match?.[1]?.trim();
    if (!rawDir) return false;
    const gitDir = isAbsolute(rawDir) ? rawDir : resolve(cwd, rawDir);
    if (existsSync(join(gitDir, "shallow"))) return true;
    const commonDirFile = join(gitDir, "commondir");
    if (!existsSync(commonDirFile)) return false;
    const rawCommon = readFileSync(commonDirFile, "utf8").trim();
    if (!rawCommon) return false;
    const commonDir = isAbsolute(rawCommon)
      ? rawCommon
      : resolve(gitDir, rawCommon);
    return existsSync(join(commonDir, "shallow"));
  } catch {
    return false;
  }
}

const gitFetchQueues = new Map<string, Promise<void>>();

async function withSerializedGitFetch<T>(
  gitCommonDir: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = gitFetchQueues.get(gitCommonDir) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolveNext) => {
    release = resolveNext;
  });
  const tail = prev.then(() => next);
  gitFetchQueues.set(gitCommonDir, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (gitFetchQueues.get(gitCommonDir) === tail) {
      gitFetchQueues.delete(gitCommonDir);
    }
  }
}

/**
 * Async counterpart of {@link ensureGitCommit} backed by `execFile` so git
 * fetches never block the Node event loop. Local existence probes run
 * concurrently, while shallow fetches serialize per git common directory so
 * concurrent commits never collide on `.git/shallow.lock`.
 */
export async function ensureGitCommitAsync(
  cwd: string,
  sha: string,
  opts?: EnsureGitCommitOptions,
): Promise<boolean> {
  if (!existsSync(cwd) || !GIT_SHA_RE.test(sha)) return false;
  const gitEnv = minimalGitEnv();
  const fetchEnv = minimalGitEnv(opts?.token);
  const runGit = (
    args: readonly string[],
    env: Record<string, string> = gitEnv,
  ) =>
    runGitAsync(args, {
      cwd,
      env,
      timeout: GIT_COMPARE_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
    });
  const commonDirRes = await runGit(["rev-parse", "--git-common-dir"]);
  if (commonDirRes.status !== 0) return false;
  if ((await runGit(["cat-file", "-e", `${sha}^{commit}`])).status === 0) {
    return true;
  }
  const commonDirRaw = commonDirRes.stdout.trim();
  const gitCommonDir = commonDirRaw ? resolve(cwd, commonDirRaw) : resolve(cwd);
  return withSerializedGitFetch(gitCommonDir, async () => {
    if ((await runGit(["cat-file", "-e", `${sha}^{commit}`])).status === 0) {
      return true;
    }
    const fetchArgs = (refSpec: string): readonly string[] => [
      "fetch",
      "--no-tags",
      "--depth=1",
      "origin",
      refSpec,
    ];
    if (GIT_FULL_SHA_RE.test(sha)) {
      await runGit(fetchArgs(sha), fetchEnv);
      if ((await runGit(["cat-file", "-e", `${sha}^{commit}`])).status === 0) {
        return true;
      }
    }
    if (opts?.fallbackRef) {
      await runGit(fetchArgs(opts.fallbackRef), fetchEnv);
      if ((await runGit(["cat-file", "-e", `${sha}^{commit}`])).status === 0) {
        return true;
      }
    }
    return false;
  });
}

/**
 * Ensure `sha` exists in the local git object store at `cwd`, attempting a
 * shallow fetch (`git fetch --no-tags --depth=1 origin <sha>`) using ephemeral
 * `GIT_CONFIG_*` env-var auth (never argv) when missing. Returns true iff the
 * commit is locally available.
 */
export function ensureGitCommit(
  cwd: string,
  sha: string,
  opts?: EnsureGitCommitOptions,
): boolean {
  if (!existsSync(cwd) || !GIT_SHA_RE.test(sha)) return false;
  const gitEnv = minimalGitEnv();
  const fetchEnv = minimalGitEnv(opts?.token);
  const runGit = (
    args: readonly string[],
    env: Record<string, string> = gitEnv,
  ) =>
    spawnSync("git", args, {
      cwd,
      env,
      encoding: "utf8",
      timeout: GIT_COMPARE_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
    });
  if (runGit(["rev-parse", "--git-dir"]).status !== 0) return false;
  if (runGit(["cat-file", "-e", `${sha}^{commit}`]).status === 0) return true;
  const fetchArgs = (refSpec: string): readonly string[] => [
    "fetch",
    "--no-tags",
    "--depth=1",
    "origin",
    refSpec,
  ];
  if (GIT_FULL_SHA_RE.test(sha)) {
    runGit(fetchArgs(sha), fetchEnv);
    if (runGit(["cat-file", "-e", `${sha}^{commit}`]).status === 0) {
      return true;
    }
  }
  if (opts?.fallbackRef) {
    runGit(fetchArgs(opts.fallbackRef), fetchEnv);
    if (runGit(["cat-file", "-e", `${sha}^{commit}`]).status === 0) {
      return true;
    }
  }
  return false;
}

/**
 * Compute the exact set of paths whose content differs between `base` and
 * `head` using local git, bypassing GitHub's 300-file REST compare cap.
 * Fetches missing commits shallowly (`--depth=1`) when `base`/`head` are full
 * 40-char SHAs; returns `undefined` if `cwd` is not a git repo or either commit
 * cannot be resolved locally.
 */
export function changedFilesBetweenViaGit(
  cwd: string,
  base: string,
  head: string,
  pullNumber?: number,
  token?: string,
): Set<string> | undefined {
  if (!existsSync(cwd) || !GIT_SHA_RE.test(base) || !GIT_SHA_RE.test(head)) {
    return undefined;
  }
  if (
    !ensureGitCommit(cwd, base, { token }) ||
    !ensureGitCommit(cwd, head, {
      token,
      ...(pullNumber ? { fallbackRef: `refs/pull/${pullNumber}/head` } : {}),
    })
  ) {
    return undefined;
  }
  const diff = spawnSync(
    "git",
    [
      "diff",
      "--no-relative",
      "--no-ext-diff",
      "--name-only",
      "--no-renames",
      "-z",
      base,
      head,
    ],
    {
      cwd,
      env: minimalGitEnv(token),
      encoding: "utf8",
      timeout: GIT_COMPARE_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  if (diff.status !== 0 || diff.error) return undefined;
  return new Set(diff.stdout.split("\0").filter(Boolean));
}

/**
 * Async counterpart of {@link changedFilesBetweenViaGit} backed by `execFile`.
 */
export async function changedFilesBetweenViaGitAsync(
  cwd: string,
  base: string,
  head: string,
  pullNumber?: number,
  token?: string,
): Promise<Set<string> | undefined> {
  if (!existsSync(cwd) || !GIT_SHA_RE.test(base) || !GIT_SHA_RE.test(head)) {
    return undefined;
  }
  if (
    !(await ensureGitCommitAsync(cwd, base, { token })) ||
    !(await ensureGitCommitAsync(cwd, head, {
      token,
      ...(pullNumber ? { fallbackRef: `refs/pull/${pullNumber}/head` } : {}),
    }))
  ) {
    return undefined;
  }
  const diff = await runGitAsync(
    [
      "diff",
      "--no-relative",
      "--no-ext-diff",
      "--name-only",
      "--no-renames",
      "-z",
      base,
      head,
    ],
    {
      cwd,
      env: minimalGitEnv(token),
      timeout: GIT_COMPARE_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  if (diff.status !== 0 || diff.error) return undefined;
  return new Set(diff.stdout.split("\0").filter(Boolean));
}

/**
 * Parse `git diff -U0 --no-renames <base> <head>` output into a map of
 * file path -> touched RIGHT-side line numbers. For pure deletions
 * (`newCount === 0`), records `newStart` as the anchor line so deleting a
 * buggy line still counts as touching that location. Unquotes git C-quoted
 * paths (`+++ "b/..."`).
 */
export function parseChangedLinesFromDiff(
  diffOutput: string,
): Map<string, Set<number>> {
  const result = new Map<string, Set<number>>();
  let currentPath: string | undefined;
  for (const raw of diffOutput.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.startsWith("+++ /dev/null")) {
      currentPath = undefined;
      continue;
    }
    if (line.startsWith("+++ b/") || line.startsWith('+++ "b/')) {
      currentPath = stripDiffPrefix(line.slice("+++ ".length), "b/");
      if (!result.has(currentPath)) result.set(currentPath, new Set());
      continue;
    }
    if (!currentPath) continue;
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!hunk) continue;
    const start = Number(hunk[1]);
    const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
    const set = result.get(currentPath);
    if (!set) continue;
    if (count === 0) {
      if (start > 0) set.add(start);
    } else {
      for (let ln = start; ln < start + count; ln++) {
        set.add(ln);
      }
    }
  }
  return result;
}

/**
 * Parse a single file's unified diff patch (such as GitHub's `-U3` compare
 * patch) into touched RIGHT-side line numbers. Walks `+`, `-`, and context
 * lines inside each `@@` hunk so unchanged context lines are never marked
 * touched, while pure deletions anchor at the current RIGHT-side line.
 */
export function parseChangedLinesFromPatch(patch: string): Set<number> {
  const touched = new Set<number>();
  let rightLine = 0;
  let inHunk = false;
  for (const raw of patch.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      rightLine = Number(hunk[1]);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("+")) {
      if (rightLine > 0) touched.add(rightLine);
      rightLine += 1;
    } else if (line.startsWith("-")) {
      if (rightLine > 0) touched.add(rightLine);
    } else if (line.startsWith(" ")) {
      rightLine += 1;
    }
  }
  return touched;
}

const GIT_DIFF_PATH_CHUNK_MAX_PATHS = 200;
const GIT_DIFF_PATH_CHUNK_MAX_BYTES = 32 * 1024;

function chunkGitPathspecs(paths: ReadonlySet<string>): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let currentBytes = 0;
  for (const p of paths) {
    if (!p) continue;
    const bytes = Buffer.byteLength(p, "utf8") + 1;
    if (
      current.length > 0 &&
      (current.length >= GIT_DIFF_PATH_CHUNK_MAX_PATHS ||
        currentBytes + bytes > GIT_DIFF_PATH_CHUNK_MAX_BYTES)
    ) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(p);
    currentBytes += bytes;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/**
 * Compute per-file touched RIGHT-side line numbers between `base` and `head`
 * via local git (`git diff --no-ext-diff -U0 --no-renames`). Attempts a shallow
 * fetch for missing commits when full SHAs are given and passes ephemeral token
 * auth to `git diff` so partial clones (`--filter=blob:none`) with
 * `persist-credentials: false` can lazily fetch promisor blobs. When `opts.paths`
 * is provided, scopes `git --literal-pathspecs diff` to those exact paths in
 * bounded chunks (returning `new Map()` when `paths` is empty, and `undefined`
 * fail-closed if any chunk fails). Returns `undefined` when `cwd` is not a git
 * repo or either commit is unavailable.
 */
export function changedLinesBetweenViaGit(
  cwd: string,
  base: string,
  head: string,
  opts?: {
    readonly token?: string;
    readonly pullNumber?: number;
    readonly paths?: ReadonlySet<string>;
  },
): Map<string, Set<number>> | undefined {
  const pathChunks =
    opts?.paths !== undefined ? chunkGitPathspecs(opts.paths) : undefined;
  if (pathChunks !== undefined && pathChunks.length === 0) {
    return new Map();
  }
  if (!existsSync(cwd) || !GIT_SHA_RE.test(base) || !GIT_SHA_RE.test(head)) {
    return undefined;
  }
  if (
    !ensureGitCommit(cwd, base, { token: opts?.token }) ||
    !ensureGitCommit(cwd, head, {
      token: opts?.token,
      ...(opts?.pullNumber
        ? { fallbackRef: `refs/pull/${opts.pullNumber}/head` }
        : {}),
    })
  ) {
    return undefined;
  }
  const env = minimalGitEnv(opts?.token);
  if (pathChunks === undefined) {
    const diff = spawnSync(
      "git",
      ["diff", "--no-ext-diff", "-U0", "--no-renames", base, head],
      {
        cwd,
        env,
        encoding: "utf8",
        timeout: GIT_COMPARE_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
      },
    );
    if (diff.status !== 0 || diff.error) return undefined;
    return parseChangedLinesFromDiff(diff.stdout);
  }
  const merged = new Map<string, Set<number>>();
  for (const chunk of pathChunks) {
    const diff = spawnSync(
      "git",
      [
        "--literal-pathspecs",
        "diff",
        "--no-ext-diff",
        "-U0",
        "--no-renames",
        base,
        head,
        "--",
        ...chunk,
      ],
      {
        cwd,
        env,
        encoding: "utf8",
        timeout: GIT_COMPARE_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
      },
    );
    if (diff.status !== 0 || diff.error) return undefined;
    for (const [filePath, lines] of parseChangedLinesFromDiff(diff.stdout)) {
      const existing = merged.get(filePath);
      if (existing) {
        for (const ln of lines) existing.add(ln);
      } else {
        merged.set(filePath, lines);
      }
    }
  }
  return merged;
}

/**
 * Async counterpart of {@link changedLinesBetweenViaGit} backed by `execFile`.
 */
export async function changedLinesBetweenViaGitAsync(
  cwd: string,
  base: string,
  head: string,
  opts?: {
    readonly token?: string;
    readonly pullNumber?: number;
    readonly paths?: ReadonlySet<string>;
  },
): Promise<Map<string, Set<number>> | undefined> {
  const pathChunks =
    opts?.paths !== undefined ? chunkGitPathspecs(opts.paths) : undefined;
  if (pathChunks !== undefined && pathChunks.length === 0) {
    return new Map();
  }
  if (!existsSync(cwd) || !GIT_SHA_RE.test(base) || !GIT_SHA_RE.test(head)) {
    return undefined;
  }
  if (
    !(await ensureGitCommitAsync(cwd, base, { token: opts?.token })) ||
    !(await ensureGitCommitAsync(cwd, head, {
      token: opts?.token,
      ...(opts?.pullNumber
        ? { fallbackRef: `refs/pull/${opts.pullNumber}/head` }
        : {}),
    }))
  ) {
    return undefined;
  }
  const env = minimalGitEnv(opts?.token);
  if (pathChunks === undefined) {
    const diff = await runGitAsync(
      ["diff", "--no-ext-diff", "-U0", "--no-renames", base, head],
      {
        cwd,
        env,
        timeout: GIT_COMPARE_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
      },
    );
    if (diff.status !== 0 || diff.error) return undefined;
    return parseChangedLinesFromDiff(diff.stdout);
  }
  const merged = new Map<string, Set<number>>();
  for (const chunk of pathChunks) {
    const diff = await runGitAsync(
      [
        "--literal-pathspecs",
        "diff",
        "--no-ext-diff",
        "-U0",
        "--no-renames",
        base,
        head,
        "--",
        ...chunk,
      ],
      {
        cwd,
        env,
        timeout: GIT_COMPARE_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
      },
    );
    if (diff.status !== 0 || diff.error) return undefined;
    for (const [filePath, lines] of parseChangedLinesFromDiff(diff.stdout)) {
      const existing = merged.get(filePath);
      if (existing) {
        for (const ln of lines) existing.add(ln);
      } else {
        merged.set(filePath, lines);
      }
    }
  }
  return merged;
}

/**
 * Fallback for `changedLinesBetweenViaGit` when local git diff is unavailable
 * (for example, headless reviews without a checkout or a local promisor fetch
 * error): fetches per-file unified patches from GitHub's `repos.compareCommits`
 * endpoint and extracts touched RIGHT-side line numbers. Fails open (`undefined`)
 * on missing compare support or API errors so it never fails a review run.
 */
export async function changedLinesBetweenViaApi(
  octokit: Octokit,
  ref: PullRef,
  base: string,
  head: string,
  logger?: Logger,
  targetPaths?: ReadonlySet<string>,
): Promise<Map<string, Set<number>> | undefined> {
  if (!GIT_SHA_RE.test(base) || !GIT_SHA_RE.test(head)) return undefined;
  if (typeof octokit.repos?.compareCommits !== "function") return undefined;
  try {
    const { data } = await octokit.repos.compareCommits({
      owner: ref.owner,
      repo: ref.repo,
      base,
      head,
    });
    const files = data.files ?? [];
    if (files.length >= COMPARE_FILE_CAP) {
      logger?.warn(
        "GitHub compare hit 300-file cap; skipping compare fallback for incremental touched lines",
        {
          base: base.slice(0, 7),
          head: head.slice(0, 7),
          files: files.length,
        },
      );
      return undefined;
    }
    const missingPatch = files.some(
      (file) =>
        file.status !== "removed" &&
        !file.patch &&
        (!targetPaths || targetPaths.has(file.filename)),
    );
    if (missingPatch) {
      logger?.warn(
        "GitHub compare omitted patch for changed file; skipping compare fallback for incremental touched lines",
        {
          base: base.slice(0, 7),
          head: head.slice(0, 7),
        },
      );
      return undefined;
    }
    const result = new Map<string, Set<number>>();
    for (const file of files) {
      if (file.status === "removed" || !file.patch) continue;
      const lines = parseChangedLinesFromPatch(file.patch);
      if (lines.size > 0) result.set(file.filename, lines);
    }
    logger?.info("Computed incremental touched lines via GitHub compare API", {
      base: base.slice(0, 7),
      head: head.slice(0, 7),
      files: result.size,
    });
    return result;
  } catch (err) {
    logger?.warn(
      "Failed to compute incremental touched lines via GitHub compare API",
      {
        base: base.slice(0, 7),
        head: head.slice(0, 7),
        error: err instanceof Error ? err.message : String(err),
      },
    );
    return undefined;
  }
}

/** True when `line` is within `radius` lines of any line in `touchedLines`. */
export function isLineNearTouched(
  touchedLines: ReadonlySet<number> | undefined,
  line: number | null | undefined,
  radius = 3,
): boolean {
  if (!touchedLines || touchedLines.size === 0 || line == null) return false;
  for (let delta = -radius; delta <= radius; delta++) {
    if (touchedLines.has(line + delta)) return true;
  }
  return false;
}

/**
 * Files changed between two commits (the incremental-review delta). When
 * GitHub's REST compare hits its 300-file cap (common after merging a busy
 * base branch into a PR), falls back to local `git diff --name-only` when a
 * checkout is available. Throws if neither source can produce a complete list,
 * because a silently truncated delta would drop files from the review and
 * advance the reviewed SHA past them.
 *
 * Renamed files need no special handling here: threads stranded at a vanished
 * old path are swept by `snapshotPriorComments` (via `headPaths`), which covers
 * renames, delete+add rewrites, deletions, and full reviews alike.
 */
function quoteGitDiffHeaderPath(prefix: "a/" | "b/", path: string): string {
  const full = `${prefix}${path}`;
  const bytes = Buffer.from(full, "utf8");
  let needsQuote = false;
  for (const byte of bytes) {
    if (byte <= 0x20 || byte >= 0x7f || byte === 0x22 || byte === 0x5c) {
      needsQuote = true;
      break;
    }
  }
  if (!needsQuote) return full;
  let escaped = "";
  for (const byte of bytes) {
    if (byte === 0x22) escaped += '\\"';
    else if (byte === 0x5c) escaped += "\\\\";
    else if (byte === 0x0a) escaped += "\\n";
    else if (byte === 0x0d) escaped += "\\r";
    else if (byte === 0x09) escaped += "\\t";
    else if (byte < 0x20 || byte >= 0x7f) {
      escaped += `\\${byte.toString(8).padStart(3, "0")}`;
    } else {
      escaped += String.fromCharCode(byte);
    }
  }
  return `"${escaped}"`;
}

function buildCompareDeltaDiff(
  files: readonly {
    readonly filename: string;
    readonly patch?: string;
    readonly status?: string;
    readonly changes?: number;
  }[],
): string | undefined {
  if (files.length === 0) return undefined;
  const sections: string[] = [];
  for (const f of files) {
    if (f.patch) {
      const aPath = quoteGitDiffHeaderPath("a/", f.filename);
      const bPath = quoteGitDiffHeaderPath("b/", f.filename);
      const patchBody = f.patch.endsWith("\n") ? f.patch : `${f.patch}\n`;
      sections.push(
        `diff --git ${aPath} ${bPath}\n--- ${aPath}\n+++ ${bPath}\n${patchBody}`,
      );
      continue;
    }
    // If GitHub omitted the patch on a non-excluded file, bail out unless it is
    // an exact zero-change rename (`status === "renamed" && changes === 0`).
    // GitHub can report binary-to-text modifications with `changes: 0` and no
    // patch even when the cumulative PR diff is large text.
    if (
      !isShardExcludedDiffPath(f.filename) &&
      (f.changes !== 0 || f.status !== "renamed")
    ) {
      return undefined;
    }
  }
  if (sections.length === 0) {
    return files.every((f) => isShardExcludedDiffPath(f.filename))
      ? ""
      : undefined;
  }
  return sections.join("");
}

export type ChangedFilesBetweenResult = {
  readonly paths: Set<string>;
  /**
   * Optional unified `base..head` delta diff reconstructed from GitHub's
   * `repos.compareCommits` file patches (used as a fallback for incremental
   * sharding/prompting when `base` is absent from a shallow local checkout).
   */
  readonly compareDeltaDiff?: string;
};

export async function changedFilesBetweenDetailed(
  octokit: Octokit,
  ref: PullRef,
  base: string,
  head: string,
  opts?: {
    readonly workdir?: string;
    readonly token?: string;
    readonly logger?: Logger;
  },
): Promise<ChangedFilesBetweenResult> {
  let files:
    | readonly {
        readonly filename: string;
        readonly patch?: string;
        readonly status?: string;
        readonly changes?: number;
      }[]
    | undefined;
  let compareStatus: string | undefined;
  let compareMergeBaseSha: string | undefined;
  let compareErr: unknown;
  try {
    const { data } = await octokit.repos.compareCommits({
      owner: ref.owner,
      repo: ref.repo,
      base,
      head,
    });
    files = data.files ?? [];
    compareStatus = data.status;
    compareMergeBaseSha = data.merge_base_commit?.sha;
  } catch (err) {
    compareErr = err;
  }
  const normBase = base.trim().toLowerCase();
  const normMergeBase = compareMergeBaseSha?.trim().toLowerCase();
  const mergeBaseDiffersFromBase =
    normMergeBase !== undefined &&
    normMergeBase.length > 0 &&
    normBase.length > 0 &&
    normMergeBase !== normBase &&
    !(normBase.length >= 7 && normMergeBase.startsWith(normBase));
  // GitHub's three-dot compare diffs from `merge_base(base, head)..head`. On
  // force-push rollbacks (`behind`) or rewrites (`diverged`), three-dot omits
  // reverted/dropped files (often returning `files: []`). Never trust its file
  // list as `base..head`; compute an exact two-tree diff via local git or fail
  // open to full review.
  const nonLinearCompare =
    compareStatus === "behind" ||
    compareStatus === "diverged" ||
    mergeBaseDiffersFromBase;
  if (
    compareErr !== undefined ||
    nonLinearCompare ||
    (files && files.length >= COMPARE_FILE_CAP)
  ) {
    const gitDelta = opts?.workdir
      ? await changedFilesBetweenViaGitAsync(
          opts.workdir,
          base,
          head,
          ref.pull_number,
          opts.token,
        )
      : undefined;
    if (gitDelta) {
      opts?.logger?.info(
        compareErr !== undefined
          ? "GitHub compare failed; computed incremental delta via local git"
          : nonLinearCompare
            ? "GitHub compare was non-linear; computed exact incremental delta via local git"
            : "GitHub compare hit 300-file cap; computed incremental delta via local git",
        {
          base: base.slice(0, 7),
          head: head.slice(0, 7),
          ...(compareStatus ? { status: compareStatus } : {}),
          changedFiles: gitDelta.size,
        },
      );
      return { paths: gitDelta };
    }
    if (compareErr !== undefined) {
      throw compareErr;
    }
    if (nonLinearCompare) {
      throw new Error(
        `compare ${base.slice(0, 7)}..${head.slice(0, 7)} is non-linear (${compareStatus ?? "merge_base mismatch"}); three-dot file list may omit rolled-back changes`,
      );
    }
    throw new Error(
      `compare ${base.slice(0, 7)}..${head.slice(0, 7)} returned ${files?.length ?? COMPARE_FILE_CAP} files (GitHub cap); delta may be incomplete`,
    );
  }
  const safeFiles = files ?? [];
  // GitHub's three-dot compare diffs from mergeBase(base, head)..head. Only
  // reuse its patches as `base..head` when ancestry is linear (`ahead` or
  // `identical`), never on `diverged`/`behind` force-pushes or rebases.
  const compareDeltaDiff =
    compareStatus === "ahead" || compareStatus === "identical"
      ? buildCompareDeltaDiff(safeFiles)
      : undefined;
  return {
    paths: new Set(safeFiles.map((f) => f.filename)),
    ...(compareDeltaDiff !== undefined ? { compareDeltaDiff } : {}),
  };
}

export async function changedFilesBetween(
  octokit: Octokit,
  ref: PullRef,
  base: string,
  head: string,
  opts?: {
    readonly workdir?: string;
    readonly token?: string;
    readonly logger?: Logger;
  },
): Promise<Set<string>> {
  const result = await changedFilesBetweenDetailed(
    octokit,
    ref,
    base,
    head,
    opts,
  );
  return result.paths;
}

/**
 * Exact two-tree changed file set between `oldSha` and `newSha` (used by the
 * patch-id semantic-conflict guard across merge-base moves).
 *
 * Prefers local `git diff --name-only --no-renames` because it computes an
 * exact two-tree diff (capturing rollbacks and diverged retargets as well as
 * both old and new paths on renames, with no 300-file cap). Falls back to
 * GitHub's three-dot `repos.compareCommits` only when the response proves
 * `oldSha` is an ancestor of `newSha` (`status === "ahead"` or `"identical"`
 * with matching `merge_base_commit.sha`) so three-dot compare equals the exact
 * two-tree diff; rollbacks (`"behind"`), diverged bases (`"diverged"`),
 * unproven ancestry, or >=300 files throw so callers fail open.
 */
export async function changedFilesBetweenTrees(
  octokit: Octokit,
  ref: PullRef,
  oldSha: string,
  newSha: string,
  opts?: {
    readonly workdir?: string;
    readonly token?: string;
    readonly logger?: Logger;
  },
): Promise<Set<string>> {
  const normOld = oldSha.toLowerCase();
  const normNew = newSha.toLowerCase();
  if (normOld === normNew) return new Set();

  if (opts?.workdir) {
    const gitDelta = await changedFilesBetweenViaGitAsync(
      opts.workdir,
      oldSha,
      newSha,
      ref.pull_number,
      opts.token,
    );
    if (gitDelta) {
      return gitDelta;
    }
  }

  const { data } = await octokit.repos.compareCommits({
    owner: ref.owner,
    repo: ref.repo,
    base: oldSha,
    head: newSha,
  });
  const status = typeof data.status === "string" ? data.status : undefined;
  const mergeBaseSha =
    typeof data.merge_base_commit?.sha === "string"
      ? data.merge_base_commit.sha.toLowerCase()
      : undefined;
  if (status === "behind" || status === "diverged") {
    throw new Error(
      `compare ${oldSha.slice(0, 7)}..${newSha.slice(0, 7)} has status "${status}"; three-dot REST compare cannot prove exact two-tree delta`,
    );
  }
  const ancestryProven =
    ((status === "identical" || status === "ahead") &&
      (!mergeBaseSha || mergeBaseSha === normOld)) ||
    (!status && mergeBaseSha === normOld);
  if (!ancestryProven) {
    throw new Error(
      `compare ${oldSha.slice(0, 7)}..${newSha.slice(0, 7)} did not prove ${oldSha.slice(0, 7)} is an ancestor of ${newSha.slice(0, 7)}`,
    );
  }
  if (!Array.isArray(data.files)) {
    throw new Error(
      `compare ${oldSha.slice(0, 7)}..${newSha.slice(0, 7)} omitted files list; merge-base delta may be incomplete`,
    );
  }
  const files = data.files;
  if (files.length >= COMPARE_FILE_CAP) {
    throw new Error(
      `compare ${oldSha.slice(0, 7)}..${newSha.slice(0, 7)} returned ${files.length} files (GitHub cap); merge-base delta may be incomplete`,
    );
  }
  const paths = new Set<string>();
  for (const file of files) {
    paths.add(file.filename);
    if (
      typeof file.previous_filename === "string" &&
      file.previous_filename.length > 0
    ) {
      paths.add(file.previous_filename);
    }
  }
  return paths;
}

/**
 * Resolve exact Git tree modes (e.g. `"100644"`, `"100755"`, `"120000"`) at
 * `rev` for a set of repo-relative paths via `git ls-tree -z`. Returns an
 * empty map (or omits unresolved paths) when git or the revision is
 * unavailable so callers fail open.
 */
export function resolveGitFileModes(
  cwd: string,
  rev: string,
  paths: readonly string[],
  token?: string,
): Map<string, string> {
  const modes = new Map<string, string>();
  if (!cwd || !existsSync(cwd) || !GIT_SHA_RE.test(rev) || paths.length === 0) {
    return modes;
  }
  const CHUNK_SIZE = 200;
  for (let i = 0; i < paths.length; i += CHUNK_SIZE) {
    const chunk = paths.slice(i, i + CHUNK_SIZE);
    const res = spawnSync(
      "git",
      [
        "--literal-pathspecs",
        "ls-tree",
        "--full-tree",
        "-z",
        rev,
        "--",
        ...chunk,
      ],
      {
        cwd,
        env: minimalGitEnv(token),
        encoding: "utf8",
        timeout: GIT_COMPARE_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
      },
    );
    if (res.status !== 0 || res.error) {
      return new Map();
    }
    for (const entry of res.stdout.split("\0")) {
      if (!entry) continue;
      const tab = entry.indexOf("\t");
      if (tab <= 0) continue;
      const meta = entry.slice(0, tab);
      const filePath = entry.slice(tab + 1);
      const mode = meta.split(" ", 1)[0];
      if (mode && filePath) {
        modes.set(filePath, mode);
      }
    }
  }
  return modes;
}

/**
 * Async counterpart of {@link resolveGitFileModes} backed by `execFile` so
 * `git ls-tree` never blocks the Node event loop.
 */
export async function resolveGitFileModesAsync(
  cwd: string,
  rev: string,
  paths: readonly string[],
  token?: string,
): Promise<Map<string, string>> {
  const modes = new Map<string, string>();
  if (!cwd || !existsSync(cwd) || !GIT_SHA_RE.test(rev) || paths.length === 0) {
    return modes;
  }
  const CHUNK_SIZE = 200;
  for (let i = 0; i < paths.length; i += CHUNK_SIZE) {
    const chunk = paths.slice(i, i + CHUNK_SIZE);
    const res = await runGitAsync(
      [
        "--literal-pathspecs",
        "ls-tree",
        "--full-tree",
        "-z",
        rev,
        "--",
        ...chunk,
      ],
      {
        cwd,
        env: minimalGitEnv(token),
        timeout: GIT_COMPARE_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
      },
    );
    if (res.status !== 0 || res.error) {
      return new Map();
    }
    for (const entry of res.stdout.split("\0")) {
      if (!entry) continue;
      const tab = entry.indexOf("\t");
      if (tab <= 0) continue;
      const meta = entry.slice(0, tab);
      const filePath = entry.slice(tab + 1);
      const mode = meta.split(" ", 1)[0];
      if (mode && filePath) {
        modes.set(filePath, mode);
      }
    }
  }
  return modes;
}

/**
 * Resolve the actual merge-base commit SHA between a PR's base branch tip and
 * its head commit. On shallow checkouts (`.git/shallow` present), prefers
 * GitHub's `repos.compareCommits` (~200ms) first to avoid multi-second partial
 * clone promisor fetches, falling back to async local `git merge-base`. On full
 * checkouts, prefers async local `git merge-base` first and falls back to REST
 * `compareCommits`. Returns `undefined` when the merge base cannot be
 * established (fail open).
 */
export async function resolvePullMergeBaseSha(
  octokit: Octokit,
  ref: PullRef,
  baseSha: string | undefined,
  headSha: string | undefined,
  opts?: {
    readonly workdir?: string;
    readonly token?: string;
    readonly logger?: Logger;
  },
): Promise<string | undefined> {
  if (
    !baseSha ||
    !headSha ||
    !GIT_SHA_RE.test(baseSha) ||
    !GIT_SHA_RE.test(headSha)
  ) {
    return undefined;
  }
  const hasWorkdir = Boolean(opts?.workdir && existsSync(opts.workdir));
  const hasCompare = typeof octokit.repos?.compareCommits === "function";

  const tryLocal = async (): Promise<string | undefined> => {
    if (!hasWorkdir || !opts?.workdir) return undefined;
    const local = await runGitAsync(["merge-base", baseSha, headSha], {
      cwd: opts.workdir,
      env: minimalGitEnv(opts.token),
      timeout: GIT_COMPARE_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
    });
    const localSha = local.stdout.trim().toLowerCase();
    if (
      local.status === 0 &&
      !local.error &&
      localSha &&
      GIT_SHA_RE.test(localSha)
    ) {
      return localSha;
    }
    return undefined;
  };

  const tryRemote = async (
    warnOnFailure: boolean,
  ): Promise<string | undefined> => {
    if (!hasCompare) return undefined;
    try {
      const { data } = await octokit.repos.compareCommits({
        owner: ref.owner,
        repo: ref.repo,
        base: baseSha,
        head: headSha,
      });
      const sha = data.merge_base_commit?.sha?.trim().toLowerCase();
      return sha && GIT_SHA_RE.test(sha) ? sha : undefined;
    } catch (err) {
      if (warnOnFailure) {
        opts?.logger?.warn(
          "Merge-base SHA lookup failed for patch-id skip; failing open",
          {
            baseSha: baseSha.slice(0, 9),
            headSha: headSha.slice(0, 9),
            error: err instanceof Error ? err.message : String(err),
          },
        );
      }
      return undefined;
    }
  };

  if (
    hasWorkdir &&
    opts?.workdir &&
    isShallowGitRepo(opts.workdir) &&
    hasCompare
  ) {
    const remoteSha = await tryRemote(false);
    if (remoteSha) return remoteSha;
    const localSha = await tryLocal();
    if (localSha) return localSha;
    opts?.logger?.warn(
      "Merge-base SHA lookup failed for patch-id skip; failing open",
      {
        baseSha: baseSha.slice(0, 9),
        headSha: headSha.slice(0, 9),
      },
    );
    return undefined;
  }

  const localSha = await tryLocal();
  if (localSha) return localSha;
  return tryRemote(true);
}

/**
 * Fetch the target repo's own convention docs at the PR head, in priority
 * order. Concatenated so the reviewer enforces the repo's actual rules rather
 * than a vendored copy. Missing files are skipped silently.
 */
export type Conventions = {
  /** Concatenated doc bodies for the prompt. */
  readonly text: string;
  /** Which requested paths actually resolved to a file at the PR head. */
  readonly found: readonly string[];
};

/** Default character budget for combined convention docs fetched from PR head. */
export const DEFAULT_MAX_CONVENTIONS_CHARS = 48_000;
const CONVENTIONS_TRUNCATION_NOTICE = "\n... (truncated to convention budget)";

/**
 * Fetch convention documents (e.g. CLAUDE.md, AGENTS.md) at the PR head commit.
 * Paths are fetched in parallel while preserving input order, duplicate
 * documents (such as `CLAUDE.md -> AGENTS.md` symlinks, which GitHub's content
 * API resolves to identical file content under distinct blob SHAs) are
 * deduplicated by trimmed content hash, and combined output is strictly capped
 * at `maxChars`.
 */
export async function fetchConventions(
  octokit: Octokit,
  ref: PullRef,
  paths: readonly string[],
  headSha?: string,
  maxChars: number = DEFAULT_MAX_CONVENTIONS_CHARS,
): Promise<Conventions> {
  const sha = headSha ?? (await octokit.pulls.get(ref)).data.head.sha;
  const fetched = await Promise.all(
    paths.map(async (path) => {
      try {
        const { data } = await octokit.repos.getContent({
          owner: ref.owner,
          repo: ref.repo,
          path,
          ref: sha,
        });
        if ("content" in data && data.type === "file") {
          const text = Buffer.from(data.content, "base64").toString("utf8");
          return { path, text };
        }
      } catch {
        // file not present at head: skip
      }
      return undefined;
    }),
  );
  const parts: string[] = [];
  const found: string[] = [];
  const seenContent = new Set<string>();
  let usedChars = 0;
  for (const item of fetched) {
    if (!item) continue;
    const normalized = item.text.trim();
    if (!normalized) continue;
    const digest = createHash("sha256").update(normalized).digest("hex");
    if (seenContent.has(digest)) continue;
    seenContent.add(digest);
    const section = `# ${item.path}\n\n${item.text}`;
    const sepLen = parts.length > 0 ? "\n\n---\n\n".length : 0;
    if (maxChars > 0 && usedChars + sepLen + section.length > maxChars) {
      const remaining = maxChars - usedChars - sepLen;
      if (remaining > CONVENTIONS_TRUNCATION_NOTICE.length + 20) {
        const sliceLen = remaining - CONVENTIONS_TRUNCATION_NOTICE.length;
        parts.push(
          `${section.slice(0, sliceLen)}${CONVENTIONS_TRUNCATION_NOTICE}`,
        );
        found.push(item.path);
      }
      break;
    }
    parts.push(section);
    found.push(item.path);
    usedChars += sepLen + section.length;
  }
  return { text: parts.join("\n\n---\n\n"), found };
}

/** Per-reviewer marker prefixes for inline findings and the persistent summary. */
function markerPrefix(
  reviewerName: string | undefined,
  scope?: string,
): string {
  return `<!-- loupe:${scopedReviewerKey(reviewerName, scope)} `;
}

/** Distinct review-body provenance marker that never matches `markerPrefix` / `getLastReviewed`. */
export function makeReviewMarker(
  reviewerName: string | undefined,
  sha: string,
  scope?: string,
): string {
  return `<!-- loupe:review:${scopedReviewerKey(reviewerName, scope)} sha=${sha} -->`;
}

/** Parse a review body that consists strictly of a single Loupe HTML marker (new `loupe:review:` or legacy `loupe:<reviewer>`). */
export function parseLoupeReviewMarker(body: string | null | undefined):
  | {
      readonly reviewer: string;
      readonly sha: string;
      readonly scope?: string;
    }
  | undefined {
  if (!body) return undefined;
  const trimmed = body.trim();
  if (!trimmed) return undefined;
  const reviewMatch =
    /^<!-- loupe:review:([^\s]+) sha=([0-9a-f]{7,40}) -->$/.exec(trimmed);
  if (reviewMatch?.[1] && reviewMatch[2]) {
    const rawToken = reviewMatch[1];
    const sha = reviewMatch[2];
    if (!rawToken.includes(":")) return { reviewer: rawToken, sha };
    const parsed = parseSummaryMarkerToken(rawToken);
    if (!parsed) return undefined;
    return {
      reviewer: parsed.reviewer,
      sha,
      ...(parsed.scope ? { scope: parsed.scope } : {}),
    };
  }
  const legacyMatch =
    /^<!-- loupe:(?!summary:|review:|blocker-upgrade:)([^\s]+) sha=([0-9a-f]{7,40}) -->$/.exec(
      trimmed,
    );
  const rawToken = legacyMatch?.[1];
  const sha = legacyMatch?.[2];
  if (!rawToken || !sha) return undefined;
  if (!rawToken.includes(":")) return { reviewer: rawToken, sha };
  const parsed = parseSummaryMarkerToken(rawToken);
  if (!parsed) return undefined;
  return {
    reviewer: parsed.reviewer,
    sha,
    ...(parsed.scope ? { scope: parsed.scope } : {}),
  };
}

const BLOCKER_UPGRADE_REVIEW_MARKER = "<!-- loupe:blocker-upgrade -->";
const BLOCKER_UPGRADE_REVIEW_MARKER_RE =
  /^<!-- loupe:blocker-upgrade(?::([^\s]+?)(?: sha=([0-9a-f]{7,40}))?)? -->$/;

/**
 * Build the non-checkpoint blocker-upgrade review marker, optionally isolated
 * to `scope` (and when scoped, optionally stamped with `reviewer` and `headSha`
 * so an unrecorded upgrade review can still be verified against fresh clearance).
 */
export function makeBlockerUpgradeMarker(
  scope?: string,
  reviewer?: string,
  headSha?: string,
): string {
  const normalized = normalizeCommentScope(scope);
  if (!normalized) return BLOCKER_UPGRADE_REVIEW_MARKER;
  const cleanReviewer = reviewer?.trim();
  if (cleanReviewer && !/\s/.test(cleanReviewer)) {
    const shaSuffix =
      headSha && /^[0-9a-f]{7,40}$/i.test(headSha) ? ` sha=${headSha}` : "";
    return `<!-- loupe:blocker-upgrade:${normalized}:${cleanReviewer}${shaSuffix} -->`;
  }
  return `<!-- loupe:blocker-upgrade:${normalized} -->`;
}

/** Parse a standalone blocker-upgrade review marker line, returning its optional scope, reviewer, and sha. */
export function parseBlockerUpgradeMarker(body: string | null | undefined):
  | {
      readonly scope?: string;
      readonly reviewer?: string;
      readonly sha?: string;
    }
  | undefined {
  if (!body) return undefined;
  const match = BLOCKER_UPGRADE_REVIEW_MARKER_RE.exec(body.trim());
  if (!match) return undefined;
  const rawToken = match[1];
  const sha = match[2];
  if (rawToken === undefined) return {};
  if (!rawToken.includes(":")) {
    if (
      !/^[A-Za-z0-9._-]+$/.test(rawToken) ||
      RESERVED_COMMENT_SCOPES.has(rawToken.toLowerCase())
    ) {
      return undefined;
    }
    return { scope: rawToken, ...(sha ? { sha } : {}) };
  }
  const parsed = parseSummaryMarkerToken(rawToken);
  if (!parsed?.scope) return undefined;
  return {
    scope: parsed.scope,
    reviewer: parsed.reviewer,
    ...(sha ? { sha } : {}),
  };
}

/** Extract the scope encoded in a Loupe review body marker (or trailing marker line), if any. */
function parseReviewBodyScope(
  body: string | null | undefined,
): string | undefined {
  if (!body) return undefined;
  const trimmed = body.trim();
  if (!trimmed) return undefined;
  const direct =
    parseBlockerUpgradeMarker(trimmed)?.scope ??
    parseLoupeReviewMarker(trimmed)?.scope;
  if (direct !== undefined) return direct;
  const lines = trimmed.split(/\r?\n/);
  const lastLine = lines[lines.length - 1]?.trim();
  if (!lastLine || lastLine === trimmed) return undefined;
  return (
    parseBlockerUpgradeMarker(lastLine)?.scope ??
    parseLoupeReviewMarker(lastLine)?.scope
  );
}

function isLoupeReviewMarkerBody(trimmed: string): boolean {
  return (
    Boolean(parseBlockerUpgradeMarker(trimmed)) ||
    Boolean(parseLoupeReviewMarker(trimmed))
  );
}

function scopedReviewerKey(
  reviewerName: string | undefined,
  scope?: string,
): string {
  const reviewer = reviewerName ?? "default";
  const normalizedScope = normalizeCommentScope(scope);
  return normalizedScope ? `${normalizedScope}:${reviewer}` : reviewer;
}

function summaryMarkerPrefix(
  reviewerName: string | undefined,
  scope?: string,
): string {
  return `<!-- loupe:summary:${scopedReviewerKey(reviewerName, scope)} `;
}
const COMBINED_SUMMARY_MARKER = "<!-- loupe:summary:combined -->";
const ANY_COMBINED_SUMMARY_MARKER_LINE_RE =
  /^<!-- loupe:summary:combined(?::([A-Za-z0-9._-]+))? -->$/;
const ANY_COMBINED_SUMMARY_MARKER_INLINE_RE =
  /<!-- loupe:summary:combined(?::[A-Za-z0-9._-]+)? -->/;

/** Build the combined summary trailer marker, optionally isolated to `scope`. */
export function makeCombinedSummaryMarker(scope?: string): string {
  const normalized = normalizeCommentScope(scope);
  return normalized
    ? `<!-- loupe:summary:combined:${normalized} -->`
    : COMBINED_SUMMARY_MARKER;
}

/**
 * True when `line` is a combined summary trailer line. When `scope` is
 * provided, matches that exact scope; when omitted, matches only the unscoped
 * combined summary marker.
 */
export function isCombinedSummaryMarkerLine(
  line: string,
  scope?: string,
): boolean {
  return line.trim() === makeCombinedSummaryMarker(scope);
}

/** True when `body` contains any unscoped or scoped combined summary marker. */
export function isAnyCombinedSummaryMarker(
  body: string | null | undefined,
): boolean {
  if (!body) return false;
  return ANY_COMBINED_SUMMARY_MARKER_INLINE_RE.test(body);
}

export function makeMarker(
  reviewerName: string | undefined,
  sha: string,
  scope?: string,
): string {
  return `${markerPrefix(reviewerName, scope)}sha=${sha} -->`;
}
/**
 * Per-reviewer marker telling `getLastReviewed` this reviewer has no reviewed
 * baseline, so its next run reviews every in-scope file. Written when a
 * `whenChanged` trigger stops matching: unreviewed in-scope files may remain
 * on the PR, so advancing the baseline to that head would hide them.
 */
export function makeBaselineResetMarker(
  reviewerName: string | undefined,
  scope?: string,
): string {
  return `<!-- loupe:baseline-reset:${scopedReviewerKey(reviewerName, scope)} -->`;
}
function hasMarkerLine(
  body: string | null | undefined,
  marker: string,
): boolean {
  return Boolean(
    body
      ?.replace(/\r\n/g, "\n")
      .split("\n")
      .some((l) => l.trim() === marker),
  );
}
/** Build the per-reviewer summary marker read by `getLastReviewed`. */
export function makeSummaryMarker(
  reviewerName: string | undefined,
  sha: string,
  scope?: string,
): string {
  return `${summaryMarkerPrefix(reviewerName, scope)}sha=${sha} -->`;
}
/**
 * Build the per-reviewer summary marker for a degraded run. Keeps the prior
 * complete baseline `sha=` when known, or omits `sha=` on a degraded first
 * run, while recording `degraded=1 attemptedSha=<headSha>` so `getLastReviewed`
 * never advances the incremental baseline past a degraded review.
 */
export function makeDegradedSummaryMarker(
  reviewerName: string | undefined,
  attemptedSha: string,
  priorBaselineSha?: string,
  scope?: string,
): string {
  const baseline =
    priorBaselineSha && GIT_FULL_SHA_RE.test(priorBaselineSha)
      ? `sha=${priorBaselineSha} `
      : "";
  return `${summaryMarkerPrefix(reviewerName, scope)}${baseline}degraded=1 attemptedSha=${attemptedSha} -->`;
}
/**
 * Per-reviewer summary marker WITHOUT a `sha=` baseline: identifies a
 * standalone summary as this reviewer's while its delta baseline is reset
 * (always paired with {@link makeBaselineResetMarker}).
 */
function makeShalessSummaryMarker(
  reviewerName: string | undefined,
  scope?: string,
): string {
  return `${summaryMarkerPrefix(reviewerName, scope)}-->`;
}
type ParsedMarker =
  | { readonly found: false }
  | {
      readonly found: true;
      readonly sha?: string;
      readonly attemptedSha?: string;
      readonly degraded: boolean;
    };

function parseLastMarker(
  body: string | null | undefined,
  prefix: string,
): ParsedMarker {
  if (!body) return { found: false };
  // A comment body can carry attacker text that quotes our marker prefix (e.g.
  // laundered into a finding), so take the LAST occurrence and require a full
  // 40-char SHA. Loupe appends its authentic marker last. An abbreviation
  // would let a forged early marker win a positional parse and suppress reviews.
  const start = body.lastIndexOf(prefix);
  if (start < 0) return { found: false };
  const contentStart = start + prefix.length;
  const end = body.indexOf("-->", contentStart);
  if (end < 0) return { found: false };
  const attrs = body.slice(contentStart, end).trim();
  const isDegradedMarker = /(?:^|\s)degraded=1(?:\s|$)/.test(attrs);
  const attemptedSha = /(?:^|\s)attemptedSha=([0-9a-f]{7,40})(?:\s|$)/.exec(
    attrs,
  )?.[1];
  const hasAttemptedSha = attemptedSha !== undefined;
  // Require a standalone marker line before treating a sha-less degraded marker
  // as authoritative, so an inline quote in prose cannot suppress fallback.
  const lineStart = start === 0 ? 0 : body.lastIndexOf("\n", start - 1) + 1;
  const nextNewline = body.indexOf("\n", end + 3);
  const lineEnd = nextNewline < 0 ? body.length : nextNewline;
  const isStandaloneLine =
    body.slice(lineStart, start).trim() === "" &&
    body.slice(end + 3, lineEnd).trim() === "";
  // A degraded marker without an explicit attemptedSha does not distinguish a
  // preserved complete baseline from the degraded head, so never trust its sha.
  const sha =
    isDegradedMarker && !hasAttemptedSha
      ? undefined
      : /(?:^|\s)sha=([0-9a-f]{40})(?:\s|$)/.exec(attrs)?.[1];
  return {
    found: true,
    ...(sha ? { sha } : {}),
    ...(attemptedSha ? { attemptedSha } : {}),
    degraded: isDegradedMarker && isStandaloneLine,
  };
}

function shaFromMarker(
  body: string | null | undefined,
  prefix: string,
): string | undefined {
  const parsed = parseLastMarker(body, prefix);
  return parsed.found ? parsed.sha : undefined;
}

/** First line of every combined summary Loupe has ever written. */
const COMBINED_SUMMARY_HEADING_RE = /^#{1,2} 🔍 Loupe review(?:\s|$)/;
/** First line of every standalone summary Loupe writes (`Loupe review` or `Loupe · <name>`). */
const STANDALONE_SUMMARY_HEADING_RE = /^#{1,3} 🔍 Loupe(?: review(?:\s|$)| · )/;

/** Split a summary body into lines (CRLF-normalized, trailing whitespace dropped). */
function summaryLines(body: string): string[] {
  return body.replace(/\r\n/g, "\n").trimEnd().split("\n");
}

/**
 * Persisted state from the nearest non-blank line above `index`, only when
 * that whole line is a `<!-- loupe:state:... -->` marker.
 */
function protectedStateAbove(
  lines: readonly string[],
  index: number,
): PersistedSummaryState | undefined {
  let i = index - 1;
  while (i >= 0 && (lines[i] ?? "").trim() === "") i--;
  const prev = lines[i] ?? "";
  if (!prev.startsWith("<!-- loupe:state:") || !prev.endsWith(" -->")) {
    return undefined;
  }
  const parsed = parseSummaryState(prev);
  return parsed.found && parsed.valid ? parsed.state : undefined;
}

/**
 * Strictly parse one of Loupe's OWN combined summaries: the body must START
 * with Loupe's combined heading (no quoting, indentation, or leading prose)
 * and END with the exact combined summary marker line (`<!-- loupe:summary:combined -->`
 * or `<!-- loupe:summary:combined:<scope> -->`). Pass a concrete `scope` to
 * match only that scope, `undefined` to match only unscoped combined summaries,
 * or `"*"` to match any unscoped or scoped combined summary. Persisted state
 * is read only from the protected footer line above that marker. Any other
 * comment that merely contains the marker (quoted under a shared PAT, or
 * wrapped in prose) is never trusted as a summary or as a source of recorded
 * `reviewIds`.
 */
export function parseTrustedCombinedSummary(
  body: string | null | undefined,
  scope?: string,
):
  | { readonly state?: PersistedSummaryState; readonly scope?: string }
  | undefined {
  if (!body) return undefined;
  const lines = summaryLines(body);
  if (!COMBINED_SUMMARY_HEADING_RE.test(lines[0] ?? "")) return undefined;
  const lastLine = lines[lines.length - 1] ?? "";
  let matchedScope: string | undefined;
  if (scope === "*") {
    const match = ANY_COMBINED_SUMMARY_MARKER_LINE_RE.exec(lastLine);
    if (!match) return undefined;
    const rawScope = match[1];
    if (rawScope !== undefined) {
      if (RESERVED_COMMENT_SCOPES.has(rawScope.toLowerCase())) return undefined;
      matchedScope = rawScope;
    }
  } else {
    const normalizedScope = normalizeCommentScope(scope);
    if (!isCombinedSummaryMarkerLine(lastLine, normalizedScope)) {
      return undefined;
    }
    matchedScope = normalizedScope;
  }
  const state = protectedStateAbove(lines, lines.length - 1);
  return {
    ...(state ? { state } : {}),
    ...(matchedScope ? { scope: matchedScope } : {}),
  };
}

/**
 * Parse one of Loupe's OWN standalone summaries. The body must START with
 * Loupe's standalone heading, and its LAST line must be exactly
 * `<!-- loupe:summary:<reviewer> sha=<40-hex> -->` (or the sha-less
 * `<!-- loupe:summary:<reviewer> -->` when the body also carries that
 * reviewer's `loupe:baseline-reset` marker line). Persisted state is read
 * only from the nearest non-blank line above it when that whole line is a
 * `<!-- loupe:state:... -->` marker. Quoted, indented, prose-wrapped, or
 * mid-body copies of either marker are never trusted, so a comment echoing a
 * summary cannot import arbitrary `reviewIds` as dismissal provenance.
 */
function parseTrustedStandaloneFooter(
  body: string | null | undefined,
  reviewerName: string | undefined,
  scope?: string,
):
  | { readonly sha?: string; readonly state?: PersistedSummaryState }
  | undefined {
  if (!body) return undefined;
  const lines = summaryLines(body);
  if (!STANDALONE_SUMMARY_HEADING_RE.test(lines[0] ?? "")) return undefined;
  const last = lines[lines.length - 1] ?? "";
  const normalizedScope = normalizeCommentScope(scope);
  const prefix = summaryMarkerPrefix(reviewerName, normalizedScope);
  if (!last.startsWith(prefix)) return undefined;
  const rest = last.slice(prefix.length);
  const markerMatch =
    /^(?:sha=([0-9a-f]{40})(?: degraded=1 attemptedSha=[0-9a-f]{7,40})?|degraded=1 attemptedSha=[0-9a-f]{7,40}) -->$/.exec(
      rest,
    );
  const sha = markerMatch?.[1];
  if (!markerMatch) {
    const shalessReset =
      rest === "-->" &&
      lines.some(
        (l) =>
          l.trim() === makeBaselineResetMarker(reviewerName, normalizedScope),
      );
    if (!shalessReset) return undefined;
  }
  const state = protectedStateAbove(lines, lines.length - 1);
  return {
    ...(sha ? { sha } : {}),
    ...(state ? { state } : {}),
  };
}

/**
 * Checkpoint-neutral footer marker for ad-hoc scope-filtered (`--dir`) runs.
 * Intentionally does NOT match `<!-- loupe:summary:... -->` or legacy
 * `<!-- loupe:<reviewer> sha=... -->` so incremental baseline lookup ignores
 * it, while `dismissStaleReviews`, `postReview`, and `upsertCombinedSummary`
 * still read its trusted `loupe:state` footer for blockers and `reviewIds`.
 */
export function makeScopedSummaryMarker(
  reviewerName?: string,
  headSha?: string,
  scope?: string,
): string {
  const token = scopedReviewerKey(reviewerName, scope);
  return headSha
    ? `<!-- loupe:scoped-summary:${token} sha=${headSha} -->`
    : `<!-- loupe:scoped-summary:${token} -->`;
}

/**
 * Strictly parse one of Loupe's OWN scoped (`--dir`) summary comments.
 * Requires Loupe's standalone heading on line 1 and the exact
 * `<!-- loupe:scoped-summary:<token> ... -->` marker on the last line,
 * reading persisted state only from the protected footer line above it.
 */
export function parseAnyTrustedScopedSummary(body: string | null | undefined):
  | {
      readonly sha?: string;
      readonly state?: PersistedSummaryState;
      readonly scope?: string;
      readonly reviewer: string;
    }
  | undefined {
  if (!body) return undefined;
  const lines = summaryLines(body);
  if (!STANDALONE_SUMMARY_HEADING_RE.test(lines[0] ?? "")) return undefined;
  const match =
    /^<!-- loupe:scoped-summary:([^\s]+)(?: sha=([0-9a-f]{40}))? -->$/.exec(
      lines[lines.length - 1] ?? "",
    );
  if (!match?.[1]) return undefined;
  const parsed = parseSummaryMarkerToken(match[1]);
  if (!parsed) return undefined;
  const state = protectedStateAbove(lines, lines.length - 1);
  return {
    ...(match[2] ? { sha: match[2] } : {}),
    ...(state ? { state } : {}),
    ...(parsed.scope ? { scope: parsed.scope } : {}),
    reviewer: parsed.reviewer,
  };
}

/** {@link parseTrustedStandaloneFooter} for any reviewer, read from the footer marker itself. */
function parseAnyTrustedStandaloneSummary(body: string | null | undefined):
  | {
      readonly sha?: string;
      readonly state?: PersistedSummaryState;
      readonly scope?: string;
      readonly reviewer?: string;
    }
  | undefined {
  if (!body) return undefined;
  const lines = summaryLines(body);
  const token =
    /^<!-- loupe:summary:([^\s]+)(?: sha=[0-9a-f]{40})?(?: degraded=1 attemptedSha=[0-9a-f]{7,40})? -->$/.exec(
      lines[lines.length - 1] ?? "",
    )?.[1];
  if (!token) return undefined;
  const parsed = parseSummaryMarkerToken(token);
  if (!parsed) return undefined;
  const footer = parseTrustedStandaloneFooter(
    body,
    parsed.reviewer === "default" ? undefined : parsed.reviewer,
    parsed.scope,
  );
  if (!footer) return undefined;
  return {
    ...footer,
    ...(parsed.scope ? { scope: parsed.scope } : {}),
    reviewer: parsed.reviewer,
  };
}

async function listIssueComments(octokit: Octokit, ref: PullRef) {
  return octokit.paginate(
    octokit.issues.listComments,
    {
      owner: ref.owner,
      repo: ref.repo,
      issue_number: ref.pull_number,
      per_page: 100,
    },
    capPages(),
  );
}

/** What to do with this reviewer's inline comments from a previous run. */
export type PriorComments = "resolve" | "delete" | "keep";

/** Snapshot of an open prior Loupe review thread for stateful reconciliation. */
export type PriorThreadSnapshot = {
  readonly threadId: string;
  readonly rootCommentId?: number;
  readonly path: string;
  readonly line: number | null;
  readonly url?: string;
  readonly body: string;
  readonly severity?: Severity;
  readonly title?: string;
  readonly fingerprint?: string;
  readonly sha?: string;
  readonly isOutdated: boolean;
  readonly viewerCanResolve: boolean;
  /** True when this open thread still carries a prior `@loupe dismiss` reply (human reopened it). */
  readonly hasPriorDismissalMarker: boolean;
  readonly verifiedFixedShas: readonly string[];
  /** True when the LATEST Loupe-authored reply is a `✅ Verified fixed in ...` reply. */
  readonly lastSelfReplyVerifiedFixed?: boolean;
  /** True when the LATEST Loupe-authored reply is an exact stranded-cleared reply. */
  readonly lastSelfReplyStrandedCleared?: boolean;
  /**
   * True when the LATEST Loupe-authored reply is a bot clearance reply
   * (`Verified fixed`, stranded-cleared, or dismissal-superseded).
   */
  readonly lastSelfReplyBotClearance?: boolean;
  /**
   * True when the LATEST Loupe-authored reply is any exact Loupe clearance
   * reply or a trusted `@loupe dismiss` confirmation.
   */
  readonly lastSelfReplyClearance?: boolean;
};

/** Prior loupe comments selected for cleanup or reconciliation, captured before the new review posts. */
type PriorSnapshot = {
  readonly commentIds: readonly number[];
  readonly threads: readonly PriorThreadSnapshot[];
};

const EMPTY_SNAPSHOT: PriorSnapshot = {
  commentIds: [],
  threads: [],
};

export type ThreadReply = {
  readonly author: string;
  readonly body: string;
};

export type OpenLoupeFinding = {
  readonly reviewer: string;
  readonly path: string;
  readonly line?: number;
  readonly title?: string;
  /** Severity parsed from the root comment header, when recognizable. */
  readonly severity?: Severity;
  readonly body: string;
  readonly sha: string;
  /** Optional `commentScope` parsed from the Loupe comment marker, if scoped. */
  readonly scope?: string;
  readonly url?: string;
  /** Stable code-context fingerprint parsed from `<!-- loupe:fp:... -->`, if present. */
  readonly fingerprint?: string;
  /** Follow-up replies from other participants on this thread (captured on resolved threads). */
  readonly replies?: readonly ThreadReply[];
  /** Login of the actor who resolved the thread (present on human-resolved threads). */
  readonly resolvedBy?: string;
};

type ReviewThreadCommentNode = {
  databaseId?: number | null;
  body: string;
  url: string;
  author: { __typename?: string | null; login: string } | null;
  authorAssociation?: string | null;
  replyTo: { id: string } | null;
};

type ReviewThreadNode = {
  id: string;
  path: string;
  line: number | null;
  originalLine?: number | null;
  isResolved: boolean;
  isOutdated?: boolean;
  resolvedBy?: { login: string } | null;
  viewerCanResolve: boolean;
  comments: {
    pageInfo?: { hasNextPage: boolean; endCursor: string | null };
    nodes: ReadonlyArray<ReviewThreadCommentNode | null>;
  };
};

type ReviewThreadsPage = {
  repository: {
    pullRequest: {
      reviewThreads: {
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
        nodes: ReadonlyArray<ReviewThreadNode | null>;
      };
    };
  };
};

type ReviewThreadCommentsPage = {
  node: {
    comments?: {
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
      nodes: ReadonlyArray<ReviewThreadCommentNode | null>;
    } | null;
  } | null;
};

const REVIEW_THREADS_QUERY = `
query LoupeReviewThreads($owner: String!, $repo: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          path
          line
          originalLine
          isResolved
          isOutdated
          resolvedBy { login }
          viewerCanResolve
          comments(first: 50) {
            pageInfo { hasNextPage endCursor }
            nodes { databaseId body url author { __typename login } authorAssociation replyTo { id } }
          }
        }
      }
    }
  }
}`;

const REVIEW_THREAD_COMMENTS_QUERY = `
query LoupeReviewThreadComments($threadId: ID!, $after: String) {
  node(id: $threadId) {
    ... on PullRequestReviewThread {
      comments(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { databaseId body url author { __typename login } authorAssociation replyTo { id } }
      }
    }
  }
}`;

/**
 * Return all comments on a review thread, paginating past the initial 50-comment
 * window only when `pageInfo.hasNextPage` is true.
 */
async function loadAllThreadComments(
  octokit: Octokit,
  thread: ReviewThreadNode,
): Promise<{
  readonly comments: ReadonlyArray<ReviewThreadCommentNode | null>;
  readonly truncated: boolean;
}> {
  if (!thread.comments.pageInfo?.hasNextPage) {
    return { comments: thread.comments.nodes, truncated: false };
  }
  const all: Array<ReviewThreadCommentNode | null> = [...thread.comments.nodes];
  let after: string | null = thread.comments.pageInfo.endCursor;
  let pages = 0;
  while (after && pages < MAX_PAGES) {
    const page: ReviewThreadCommentsPage = await octokit.graphql(
      REVIEW_THREAD_COMMENTS_QUERY,
      { threadId: thread.id, after },
    );
    const conn = page.node?.comments;
    if (!conn) return { comments: all, truncated: true };
    all.push(...conn.nodes);
    after = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
    pages++;
  }
  return { comments: all, truncated: after !== null };
}

/**
 * True when a review thread's `resolvedBy.login` represents an attributable
 * human reviewer (not null/missing, not loupe's own token `self`, and not
 * any GitHub App / Actions bot).
 */
export function isHumanResolver(
  resolvedByLogin: string | null | undefined,
  self: string,
): boolean {
  if (!resolvedByLogin) return false;
  if (isSameActor(resolvedByLogin, self)) return false;
  if (isBotLogin(resolvedByLogin)) return false;
  return true;
}

/**
 * Strip top-level GitHub committable `suggestion` fenced blocks (3+ backticks)
 * without touching nested example fences inside wider Markdown code blocks.
 */
function stripSuggestionBlocks(body: string): string {
  const lines = body.split(/\r?\n/);
  const out: string[] = [];
  let openFenceChar: "`" | "~" | null = null;
  let openFenceLen = 0;
  let skippingSuggestion = false;

  for (const line of lines) {
    if (openFenceChar === null) {
      const open = /^[ \t]{0,3}(`{3,}|~{3,})([^\r\n]*)$/.exec(line);
      if (open && open[1]) {
        const fenceChar = open[1][0] as "`" | "~";
        const fenceLen = open[1].length;
        const info = (open[2] ?? "").trim().toLowerCase();
        // CommonMark: backtick info strings cannot contain backticks.
        if (fenceChar === "`" && info.includes("`")) {
          out.push(line);
          continue;
        }
        openFenceChar = fenceChar;
        openFenceLen = fenceLen;
        if (fenceChar === "`" && info === "suggestion") {
          skippingSuggestion = true;
          continue;
        }
        out.push(line);
        continue;
      }
      out.push(line);
      continue;
    }

    const closeRe =
      openFenceChar === "`"
        ? /^[ \t]{0,3}(`{3,})[ \t]*$/
        : /^[ \t]{0,3}(~{3,})[ \t]*$/;
    const close = closeRe.exec(line);
    if (close && close[1] && close[1].length >= openFenceLen) {
      const wasSkipping = skippingSuggestion;
      openFenceChar = null;
      openFenceLen = 0;
      skippingSuggestion = false;
      if (!wasSkipping) out.push(line);
      continue;
    }

    if (!skippingSuggestion) {
      out.push(line);
    }
  }

  return out.join("\n");
}

/**
 * Unwrap Loupe-generated citation blob links (`` [`path:line`](https://github.com/.../blob/...#L...) ``)
 * and normalize citation backticks so auto-linking never drifts dismissal keys,
 * while preserving arbitrary Markdown link destinations for distinct findings.
 */
function unwrapLoupeCitationLinks(text: string): string {
  return text
    .replace(
      /\[`([A-Za-z0-9_.\-/@[\]()]+(?::\d+(?:-\d+)?|#L\d+(?:-L?\d+)?))`\]\(https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/blob\/[^\s)]+#L\d+(?:-L?\d+)?(?:\s+"[^"]*")?\)/g,
      "$1",
    )
    .replace(
      /`([A-Za-z0-9_.\-/@[\]()]+(?::\d+(?:-\d+)?|#L\d+(?:-L?\d+)?))`/g,
      "$1",
    );
}

/** Normalize a finding body by stripping suggestion/drawer blocks, markers, alert wrappers, auto-links, severity/title header, and excess whitespace. */
export function normalizeFindingBody(body: string): string {
  return unwrapLoupeCitationLinks(
    stripSuggestionBlocks(stripLoupeDrawers(body))
      .replace(/<!--[^]*?-->/g, " ")
      .replace(
        /^\s*####\s+\S+\s+[^\n]+\r?\n<sub>\*\*[a-z]+\*\*[^\r\n]*<\/sub>\s*/i,
        "",
      )
      .replace(
        /^\s*\S*\s*\*\*[a-z]+\*\*(?:[ \t]*·[ \t]*`[^`]+`){0,2}(?:[ \t]*·[ \t]*(?:🤝[ \t]*\d+\/\d+(?:[ \t]*\([^\r\n)]+\))?|🔎(?:[ \t]*\d+\/\d+)?(?:[ \t]*\([^\r\n)]+\))?(?:[ \t]*·)?[ \t]*verified(?:[ \t]+by[ \t]+`[^`]+`)?))?(?:[ \t]*·[ \t]*verified[ \t]+by[ \t]+`[^`]+`)?\s*/i,
        "",
      )
      .replace(/^\s*>\s*\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*$/gim, "")
      .replace(/^\s*>\s?/gm, ""),
  )
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * Normalized identity of a finding, for matching the same finding across runs:
 * its path plus its body with the `emoji **severity**` prefix, loupe markers,
 * and whitespace/case stripped. A new finding (`f.body`, no prefix) and the
 * posted form of the same finding (`🔴 **blocker** …`) collapse to one key.
 */
export function dismissalKey(path: string, body: string): string {
  return `${path}\0${normalizeFindingBody(body)}`;
}

export type DismissalMarker = {
  readonly actor: string;
  readonly reason?: string;
};

const DISMISSAL_MARKER_RE =
  /<!--\s*loupe:dismissed-by:([A-Za-z0-9_.-]+)(?:\s+reason:([^\r\n]*?))?\s*-->/i;

// Anchored at the very first character (leading whitespace including NBSP or
// quoting means the body is not Loupe's own confirmation); dots are only
// allowed inside the login so a trailing sentence period in the reasonless form
// (`✅ Dismissed by @alice. Loupe will ...`) is never captured.
const TRUSTED_DISMISSAL_PREFIX_RE =
  /^✅ Dismissed by @([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)(?=[\s.:(]|$)/;

const VERIFIED_FIXED_RE = /^✅ Verified fixed in `([0-9a-f]{7,40})`/gm;
/** Exact body of Loupe's `Verified fixed` reply (no leading whitespace, no extra text). */
const VERIFIED_FIXED_REPLY_RE = /^✅ Verified fixed in `([0-9a-f]{7,40})`\.?$/;
/** Legacy (pre-`sha=`) dismissal-superseded marker; still recognized for detection. */
export const DISMISSAL_SUPERSEDED_MARKER =
  "<!-- loupe:dismissal-superseded -->";
/** Matches the dismissal-superseded marker with or without a `sha=<hex>` stamp. */
export const DISMISSAL_SUPERSEDED_MARKER_RE =
  /<!-- loupe:dismissal-superseded(?: sha=([0-9a-f]{7,40}))? -->/;
const DISMISSAL_SUPERSEDED_TEXT =
  "ℹ️ Resolved after reopen (prior dismissal superseded).";
/** Build Loupe's dismissal-superseded reply, stamped with the head SHA it cleared at. */
export function formatDismissalSupersededReply(headSha?: string): string {
  const marker = headSha
    ? `<!-- loupe:dismissal-superseded sha=${headSha.toLowerCase()} -->`
    : DISMISSAL_SUPERSEDED_MARKER;
  return `${DISMISSAL_SUPERSEDED_TEXT}\n\n${marker}`;
}
/** Legacy (pre-`sha=`) stranded-cleared marker; still recognized for detection. */
export const STRANDED_CLEARED_MARKER = "<!-- loupe:stranded-cleared -->";
/** Matches the stranded-cleared marker with or without a `sha=<hex>` stamp. */
export const STRANDED_CLEARED_MARKER_RE =
  /<!-- loupe:stranded-cleared(?: sha=([0-9a-f]{7,40}))? -->/;
/** The only reasons Loupe emits in a stranded-cleared reply; anything else is not Loupe's format. */
export const STRANDED_CLEARED_REASONS = [
  "file no longer changed in this PR",
  "reviewer no longer triggered by this PR's changes",
] as const;
/** Marker on Loupe's re-flag reply that invalidates an earlier clearance reply on a kept thread. */
export const REFLAG_MARKER = "<!-- loupe:reopened -->";

/** Build Loupe's re-flag reply for a still-active thread that carried a clearance reply. */
export function formatReflagReply(shortSha: string): string {
  return `${REFLAG_MARKER}\nStill present in \`${shortSha}\`.`;
}

/** Normalize a reply body for exact clearance matching: CRLF and trailing whitespace only. */
function clearanceBody(body: string): string {
  return body.replace(/\r\n/g, "\n").trimEnd();
}

/** True only for Loupe's exact `✅ Verified fixed in \`<sha>\`.` reply body. */
function isVerifiedFixedReply(body: string): boolean {
  return VERIFIED_FIXED_REPLY_RE.test(clearanceBody(body));
}

const STRANDED_CLEARED_REPLY_RE =
  /^✅ Cleared \(([^)\n]+)\)\. <!-- loupe:stranded-cleared(?: sha=([0-9a-f]{7,40}))? -->$/;
const DISMISSAL_SUPERSEDED_REPLY_RE =
  /^ℹ️ Resolved after reopen \(prior dismissal superseded\)\.\n\n<!-- loupe:dismissal-superseded(?: sha=([0-9a-f]{7,40}))? -->$/;

/** True only for Loupe's exact stranded-cleared reply body with a known reason (legacy or `sha=`-stamped). */
function isStrandedClearedReply(body: string): boolean {
  const m = STRANDED_CLEARED_REPLY_RE.exec(clearanceBody(body));
  return (
    m !== null &&
    (STRANDED_CLEARED_REASONS as readonly string[]).includes(m[1] ?? "")
  );
}

/** True only for Loupe's exact dismissal-superseded reply body (legacy or `sha=`-stamped). */
function isDismissalSupersededReply(body: string): boolean {
  return DISMISSAL_SUPERSEDED_REPLY_RE.test(clearanceBody(body));
}

/**
 * True when `body` is exactly one of Loupe's clearance replies (`Verified
 * fixed`, stranded-cleared, dismissal-superseded). Exact-body matching rejects
 * leading Unicode whitespace, quoting, and chat answers that embed the text.
 */
export function isLoupeClearanceReply(body: string): boolean {
  return (
    isVerifiedFixedReply(body) ||
    isStrandedClearedReply(body) ||
    isDismissalSupersededReply(body)
  );
}

/**
 * SHA a Loupe clearance reply was issued at: the `Verified fixed` short SHA or
 * the `sha=` stamp on stranded-cleared / dismissal-superseded markers.
 * `undefined` for non-clearance bodies and legacy markers without `sha=`.
 */
export function clearanceReplySha(body: string): string | undefined {
  const b = clearanceBody(body);
  const verified = VERIFIED_FIXED_REPLY_RE.exec(b);
  if (verified) return verified[1]?.toLowerCase();
  if (!isStrandedClearedReply(b) && !isDismissalSupersededReply(b)) {
    return undefined;
  }
  const m =
    STRANDED_CLEARED_REPLY_RE.exec(b) ?? DISMISSAL_SUPERSEDED_REPLY_RE.exec(b);
  const sha = m?.[m.length - 1];
  return sha ? sha.toLowerCase() : undefined;
}

/** True when `a` and `b` name the same commit (exact, or >=7-char hex prefix). */
export function shaMatches(
  a: string | undefined,
  b: string | undefined,
): boolean {
  if (!a || !b) return false;
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  if (!/^[0-9a-f]{7,40}$/.test(x) || !/^[0-9a-f]{7,40}$/.test(y)) return false;
  return x.startsWith(y) || y.startsWith(x);
}
/**
 * Combined-summary stub for a reviewer whose scope no longer matches ANY
 * changed file on the PR. Unlike `loupe:stub:not-run` (no delta since the last
 * review, prior findings still valid), a scope-cleared section replaces the
 * prior section and never carries forward prior unanchored blockers.
 */
export const SCOPE_CLEARED_STUB_MARKER = "<!-- loupe:stub:scope-cleared -->";

/** Build Loupe's idempotent clearance reply for a stranded thread it cannot resolve. */
export type StrandedClearedReason = (typeof STRANDED_CLEARED_REASONS)[number];

export function formatStrandedClearedReply(
  reason: StrandedClearedReason = "file no longer changed in this PR",
  headSha?: string,
): string {
  const marker = headSha
    ? `<!-- loupe:stranded-cleared sha=${headSha.toLowerCase()} -->`
    : STRANDED_CLEARED_MARKER;
  return `✅ Cleared (${reason}). ${marker}`;
}

/** Format a structured dismissal marker embedded in Loupe's `@loupe dismiss` confirmation reply. */
export function formatDismissalMarker(actor: string, reason?: string): string {
  const cleanActor = actor.replace(/[^A-Za-z0-9_.-]/g, "") || "unknown";
  const cleanReason = reason
    ?.replace(/<!--|-->/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
  return cleanReason
    ? `<!-- loupe:dismissed-by:${cleanActor} reason:${cleanReason} -->`
    : `<!-- loupe:dismissed-by:${cleanActor} -->`;
}

/** Parse a `<!-- loupe:dismissed-by:<actor> [reason:...] -->` marker from a comment body. */
export function parseDismissalMarker(
  body: string,
): DismissalMarker | undefined {
  const match = DISMISSAL_MARKER_RE.exec(body);
  const actor = match?.[1]?.trim();
  if (!actor) return undefined;
  const reason = match?.[2]?.trim() || undefined;
  return { actor, ...(reason ? { reason } : {}) };
}

/**
 * Strict parser for Loupe's own `@loupe dismiss` confirmation reply: requires
 * BOTH the exact leading `✅ Dismissed by @<actor>` prefix AND a matching
 * `<!-- loupe:dismissed-by:<actor> ... -->` marker with the same actor.
 */
export function parseTrustedDismissalReply(
  body: string,
): DismissalMarker | undefined {
  const prefix = TRUSTED_DISMISSAL_PREFIX_RE.exec(body);
  const prefixActor = prefix?.[1]?.trim();
  if (!prefixActor) return undefined;
  const marker = parseDismissalMarker(body);
  if (!marker) return undefined;
  if (marker.actor.toLowerCase() !== prefixActor.toLowerCase()) {
    return undefined;
  }
  return marker;
}

/** Parse severity and title from a Loupe root comment body for reconciliation upgrades. */
function parseRootSeverityAndTitle(body: string): {
  readonly severity?: Severity;
  readonly title?: string;
} {
  const cleaned = body
    .replace(
      /\n*\s*<!-- loupe:(?!summary:)[^\s]+ sha=[0-9a-f]{7,40} -->\s*$/,
      "",
    )
    .replace(
      /\n*\s*<!-- loupe:(?:fid:[0-9a-f]+|fp:[0-9a-f]+|model:[^\n]*?) -->\s*/gi,
      "\n",
    )
    .trim();
  const sevMap = new Map<string, Severity>([
    ["blocker", "blocker"],
    ["warning", "warning"],
    ["nit", "nit"],
  ]);
  const emojiMap = new Map<string, Severity>([
    ["🔴", "blocker"],
    ["🟡", "warning"],
    ["🔵", "nit"],
  ]);
  const titled =
    /^\s*####\s+(?:(🔴|🟡|🔵)\s+)?([^\r\n]+)\r?\n<sub>\*\*([a-z]+)\*\*/i.exec(
      cleaned,
    );
  if (titled) {
    const severity =
      sevMap.get(titled[3]?.toLowerCase() ?? "") ??
      (titled[1] ? emojiMap.get(titled[1]) : undefined);
    const title = titled[2]?.trim() || undefined;
    return {
      ...(severity ? { severity } : {}),
      ...(title ? { title } : {}),
    };
  }
  const untitled = /^\s*(?:(🔴|🟡|🔵)\s*)?\*\*([a-z]+)\*\*/i.exec(cleaned);
  if (untitled) {
    const severity =
      sevMap.get(untitled[2]?.toLowerCase() ?? "") ??
      (untitled[1] ? emojiMap.get(untitled[1]) : undefined);
    return severity ? { severity } : {};
  }
  return {};
}

const TRUSTED_AUTHOR_ASSOCIATIONS = new Set([
  "OWNER",
  "MEMBER",
  "COLLABORATOR",
]);
const TRUSTED_COLLABORATOR_PERMISSIONS = new Set([
  "admin",
  "maintain",
  "write",
]);
const collaboratorPermissionCache = new WeakMap<
  Octokit,
  Map<string, Promise<boolean>>
>();
const resolveForbiddenPrs = new WeakMap<Octokit, Set<string>>();

function resolveForbiddenPrKey(ref: PullRef): string {
  return `${ref.owner.toLowerCase()}/${ref.repo.toLowerCase()}#${ref.pull_number}`;
}

function isResolveForbiddenLatched(octokit: Octokit, ref: PullRef): boolean {
  return (
    resolveForbiddenPrs.get(octokit)?.has(resolveForbiddenPrKey(ref)) ?? false
  );
}

function markResolveForbiddenLatched(octokit: Octokit, ref: PullRef): void {
  let prs = resolveForbiddenPrs.get(octokit);
  if (!prs) {
    prs = new Set<string>();
    resolveForbiddenPrs.set(octokit, prs);
  }
  prs.add(resolveForbiddenPrKey(ref));
}

const THREAD_MUTATION_CONCURRENCY = 3;

async function runWithBoundedConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let cursor = 0;
  let hasError = false;
  let firstError: unknown;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (!hasError && cursor < items.length) {
        const idx = cursor;
        cursor += 1;
        const item = items[idx];
        if (item === undefined) continue;
        try {
          await worker(item, idx);
        } catch (err) {
          if (!hasError) {
            hasError = true;
            firstError = err;
          }
          break;
        }
      }
    }),
  );
  if (hasError) {
    throw firstError;
  }
}

export type ReviewThreadsSnapshot = {
  readonly threads: ReadonlyArray<ReviewThreadNode | null>;
  readonly truncated: boolean;
};

/**
 * Fetch all review thread pages for a pull request once via
 * `REVIEW_THREADS_QUERY` so serialized publish steps can share a single GraphQL
 * read across resolved-thread filtering and prior-comment reconciliation.
 */
export async function fetchReviewThreadsSnapshot(
  octokit: Octokit,
  ref: PullRef,
): Promise<ReviewThreadsSnapshot> {
  const threads: Array<ReviewThreadNode | null> = [];
  let after: string | null = null;
  let pages = 0;
  do {
    const page: ReviewThreadsPage = await octokit.graphql(
      REVIEW_THREADS_QUERY,
      {
        owner: ref.owner,
        repo: ref.repo,
        number: ref.pull_number,
        after,
      },
    );
    const conn = page.repository.pullRequest.reviewThreads;
    for (const node of conn.nodes) {
      threads.push(node);
    }
    after = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
  } while (after && ++pages < MAX_PAGES);
  return { threads, truncated: Boolean(after) };
}

function collaboratorPermissionCacheKey(ref: PullRef, login: string): string {
  return `${ref.owner.toLowerCase()}/${ref.repo.toLowerCase()}/${login.toLowerCase()}`;
}

function getCachedCollaboratorWriteAccess(
  octokit: Octokit,
  ref: PullRef,
  login: string,
): Promise<boolean> | undefined {
  return collaboratorPermissionCache
    .get(octokit)
    ?.get(collaboratorPermissionCacheKey(ref, login));
}

/**
 * Check whether `login` holds write/maintain/admin permission on `ref`'s repo,
 * caching lookups per `(octokit, owner, repo, login)`. Returns `undefined` when
 * the Octokit instance does not expose `repos.getCollaboratorPermissionLevel`
 * (e.g. partial test mocks); fails closed (`false`) on API errors (404/403).
 */
async function checkCollaboratorWriteAccess(
  octokit: Octokit,
  ref: PullRef,
  login: string,
): Promise<boolean | undefined> {
  if (typeof octokit.repos?.getCollaboratorPermissionLevel !== "function") {
    return undefined;
  }
  let perOctokit = collaboratorPermissionCache.get(octokit);
  if (!perOctokit) {
    perOctokit = new Map<string, Promise<boolean>>();
    collaboratorPermissionCache.set(octokit, perOctokit);
  }
  const cacheKey = collaboratorPermissionCacheKey(ref, login);
  let pending = perOctokit.get(cacheKey);
  if (!pending) {
    pending = octokit.repos
      .getCollaboratorPermissionLevel({
        owner: ref.owner,
        repo: ref.repo,
        username: login,
      })
      .then(({ data }) =>
        typeof data?.permission === "string"
          ? TRUSTED_COLLABORATOR_PERMISSIONS.has(data.permission.toLowerCase())
          : false,
      )
      .catch(() => false);
    perOctokit.set(cacheKey, pending);
  }
  return pending;
}

/**
 * Positive authorization for the actor named in a Loupe dismissal
 * confirmation: true only when the permission API confirms write, maintain,
 * or admin access. Missing API or lookup errors return false (fail closed), so
 * a confirmation recorded for an unauthorized actor is never trusted.
 */
export async function isAuthorizedDismissalActor(
  octokit: Octokit,
  ref: PullRef,
  login: string,
): Promise<boolean> {
  return (await checkCollaboratorWriteAccess(octokit, ref, login)) === true;
}

function isTrustedAssociation(association: string | null | undefined): boolean {
  return (
    typeof association === "string" &&
    TRUSTED_AUTHOR_ASSOCIATIONS.has(association.toUpperCase())
  );
}

/**
 * Verify that `resolverLogin` is authorized to dismiss a Loupe thread.
 * When `repos.getCollaboratorPermissionLevel` is available, requires real
 * `admin`/`maintain`/`write` repo permission. Otherwise, falls back to any
 * `authorAssociation` observed on comments by `resolverLogin` in the thread
 * (allowing legacy unit-test mocks that supply neither).
 */
async function isAuthorizedResolver(
  octokit: Octokit,
  ref: PullRef,
  resolverLogin: string,
  threadComments: ReadonlyArray<ReviewThreadCommentNode | null>,
  opts?: {
    /**
     * Require positive evidence (write permission or a trusted association).
     * Set for `@loupe dismiss` confirmations, which must never be honored on
     * the absence of a permission API alone.
     */
    readonly requirePositive?: boolean;
  },
): Promise<boolean> {
  const permTrusted = await checkCollaboratorWriteAccess(
    octokit,
    ref,
    resolverLogin,
  );
  if (permTrusted !== undefined) return permTrusted;

  const associations: string[] = [];
  for (const c of threadComments) {
    if (!c?.author?.login) continue;
    if (!isSameActor(c.author.login, resolverLogin)) continue;
    if (typeof c.authorAssociation === "string" && c.authorAssociation) {
      associations.push(c.authorAssociation);
    }
  }
  if (associations.length > 0) {
    return associations.some((assoc) => isTrustedAssociation(assoc));
  }
  return !opts?.requirePositive;
}

const MAX_FINDINGS_REPLY_PERMISSION_LOOKUPS = 50;

/** Scheduling priority for collaborator permission lookups across PR threads.
 * Association is NEVER used to grant or deny access when the permission API is
 * available; it only orders which uncached authors are checked first within the
 * lookup cap so noisy read-only threads cannot starve maintainers. */
function replyLookupPriority(authorAssociation?: string | null): 0 | 1 | 2 {
  if (isTrustedAssociation(authorAssociation)) return 0;
  if (authorAssociation?.toUpperCase() === "CONTRIBUTOR") return 1;
  return 2;
}

interface CandidateFindingReply {
  readonly author: string;
  readonly authorKey: string;
  readonly authorAssociation?: string | null;
  readonly text: string;
  readonly matchesAuthorizedResolver: boolean;
}

interface PendingLoupeFinding {
  readonly base: Omit<OpenLoupeFinding, "replies">;
  readonly commandDismissReason?: string;
  readonly effectiveResolvedBy?: string;
  readonly candidateReplies: readonly CandidateFindingReply[];
}

/** Shared walker over this PR's loupe-authored review threads, selecting either
 * the resolved or the unresolved ones, along with whether pagination hit MAX_PAGES. */
async function listLoupeFindingsByResolution(
  octokit: Octokit,
  ref: PullRef,
  resolved: boolean,
  reviewers?: ReadonlySet<string>,
  opts?: {
    readonly scope?: string;
    readonly matchScopeExactly?: boolean;
    readonly prefetchedThreads?: ReviewThreadsSnapshot;
  },
): Promise<{
  readonly findings: OpenLoupeFinding[];
  readonly truncated: boolean;
}> {
  const normalizedScope =
    opts?.scope !== undefined ? normalizeCommentScope(opts.scope) : undefined;
  const filterByScope =
    opts?.matchScopeExactly === true || normalizedScope !== undefined;
  const self = await getSelfLogin(octokit);
  const pendingFindings: PendingLoupeFinding[] = [];
  const threadSnapshot =
    opts?.prefetchedThreads ?? (await fetchReviewThreadsSnapshot(octokit, ref));
  for (const thread of threadSnapshot.threads) {
    if (!thread || thread.isResolved !== resolved) continue;
    const root = thread.comments.nodes[0];
    const authoredBySelf = isSameActor(root?.author?.login, self);
    if (!root || root.replyTo || !authoredBySelf) continue;

    const marker = parseFindingMarker(root.body);
    if (!marker) continue;
    if (filterByScope && marker.scope !== normalizedScope) continue;
    if (reviewers && !reviewers.has(marker.reviewer)) continue;

    const { comments: allComments, truncated: commentsTruncated } =
      await loadAllThreadComments(octokit, thread);

    // Only human-resolved threads OR threads resolved via an authorized
    // `@loupe dismiss` command count as dismissals. For bot-resolved threads,
    // require the FINAL reply in the thread to be authored by Loupe itself
    // and to pass strict `parseTrustedDismissalReply` (exact `✅ Dismissed by @`
    // prefix matching the marker actor). Any subsequent reply (e.g., human
    // discussion after reopen, `Verified fixed`, or `dismissal-superseded`)
    // invalidates an older dismissal marker so reopened threads never
    // silently re-dismiss.
    const directResolver = thread.resolvedBy?.login;
    let effectiveResolvedBy: string | undefined;
    let commandDismissReason: string | undefined;
    let viaDismissalConfirmation = false;
    if (resolved) {
      if (isHumanResolver(directResolver, self)) {
        effectiveResolvedBy = directResolver ?? undefined;
      } else if (!commentsTruncated) {
        const nonNullReplies = allComments
          .slice(1)
          .filter(
            (c): c is NonNullable<(typeof allComments)[number]> => c !== null,
          );
        const lastReply = nonNullReplies[nonNullReplies.length - 1];
        if (lastReply && isSameActor(lastReply.author?.login, self)) {
          const parsed = parseTrustedDismissalReply(lastReply.body);
          if (parsed && isHumanResolver(parsed.actor, self)) {
            effectiveResolvedBy = parsed.actor;
            commandDismissReason = parsed.reason;
            viaDismissalConfirmation = true;
          }
        }
      }
      if (!effectiveResolvedBy) continue;
      if (
        !(await isAuthorizedResolver(
          octokit,
          ref,
          effectiveResolvedBy,
          allComments,
          { requirePositive: viaDismissalConfirmation },
        ))
      ) {
        continue;
      }
    }

    const fingerprint = parseFindingFingerprint(root.body);
    const parsedHeader = parseRootSeverityAndTitle(root.body);
    const body = root.body
      .replace(
        /\n*\s*<!-- loupe:(?!summary:)[^\s]+ sha=[0-9a-f]{7,40} -->\s*$/,
        "",
      )
      .replace(
        /\n*\s*<!-- loupe:(?:fid:[0-9a-f]+|fp:[0-9a-f]+|model:[^\n]*?) -->\s*/gi,
        "",
      )
      .trim();
    const candidateReplies: CandidateFindingReply[] = [];
    for (const c of allComments.slice(1)) {
      if (!c) continue;
      const author = c.author?.login;
      if (!author) continue;
      if (isSameActor(author, self)) continue;
      if (c.author?.__typename === "Bot" || isBotLogin(author)) continue;
      const text = c.body.replace(/\s+/g, " ").trim().slice(0, 400);
      if (!text) continue;
      candidateReplies.push({
        author,
        authorKey: author.toLowerCase(),
        authorAssociation: c.authorAssociation,
        text,
        matchesAuthorizedResolver:
          effectiveResolvedBy !== undefined &&
          isSameActor(author, effectiveResolvedBy),
      });
    }
    const threadLine = thread.line ?? thread.originalLine ?? null;
    pendingFindings.push({
      base: {
        reviewer: marker.reviewer,
        path: thread.path,
        ...(threadLine === null ? {} : { line: threadLine }),
        ...(parsedHeader.title ? { title: parsedHeader.title } : {}),
        ...(parsedHeader.severity ? { severity: parsedHeader.severity } : {}),
        body,
        sha: marker.sha,
        ...(marker.scope ? { scope: marker.scope } : {}),
        ...(root.url ? { url: root.url } : {}),
        ...(fingerprint ? { fingerprint } : {}),
        ...(resolved && effectiveResolvedBy
          ? { resolvedBy: effectiveResolvedBy }
          : {}),
      },
      ...(commandDismissReason ? { commandDismissReason } : {}),
      ...(effectiveResolvedBy ? { effectiveResolvedBy } : {}),
      candidateReplies,
    });
  }

  const hasPermApi =
    typeof octokit.repos?.getCollaboratorPermissionLevel === "function";
  const replyPermCache = new Map<string, boolean | undefined>();
  if (hasPermApi) {
    // Reuse already-cached permission decisions (for example from earlier
    // resolver checks) for free so they never consume budget slots or get
    // dropped when the uncached lookup cap is reached. Then schedule uncached
    // authors round-robin across threads (with each thread ordering its own
    // unique authors by association priority tier, newest first, and each round
    // visiting higher-priority threads first) so a single noisy thread cannot
    // starve another thread's maintainer even if reported as `NONE`.
    interface ScheduledReplyAuthor {
      readonly author: string;
      readonly authorKey: string;
      readonly priority: 0 | 1 | 2;
    }
    const perThreadQueues: Array<ScheduledReplyAuthor[]> = [];
    for (const pending of pendingFindings) {
      const seenInThread = new Map<
        string,
        { author: string; priority: 0 | 1 | 2; order: number }
      >();
      let order = 0;
      for (let i = pending.candidateReplies.length - 1; i >= 0; i -= 1) {
        const reply = pending.candidateReplies[i];
        if (!reply || reply.matchesAuthorizedResolver) continue;
        if (replyPermCache.has(reply.authorKey)) continue;
        const cached = getCachedCollaboratorWriteAccess(
          octokit,
          ref,
          reply.author,
        );
        if (cached !== undefined) {
          replyPermCache.set(reply.authorKey, await cached);
          continue;
        }
        const priority = replyLookupPriority(reply.authorAssociation);
        const existing = seenInThread.get(reply.authorKey);
        if (!existing) {
          seenInThread.set(reply.authorKey, {
            author: reply.author,
            priority,
            order: order++,
          });
        } else if (priority < existing.priority) {
          seenInThread.set(reply.authorKey, {
            author: reply.author,
            priority,
            order: existing.order,
          });
        }
      }
      const queue: ScheduledReplyAuthor[] = [...seenInThread.entries()]
        .sort(
          (a, b) => a[1].priority - b[1].priority || a[1].order - b[1].order,
        )
        .map(([authorKey, entry]) => ({
          author: entry.author,
          authorKey,
          priority: entry.priority,
        }));
      perThreadQueues.push(queue);
    }

    const scheduled: Array<{ author: string; authorKey: string }> = [];
    const scheduledKeys = new Set<string>();
    const threadCursors = perThreadQueues.map(() => 0);
    while (scheduled.length < MAX_FINDINGS_REPLY_PERMISSION_LOOKUPS) {
      const roundEntries: ScheduledReplyAuthor[] = [];
      for (let t = 0; t < perThreadQueues.length; t += 1) {
        const queue = perThreadQueues[t];
        if (!queue) continue;
        let cursor = threadCursors[t] ?? 0;
        while (cursor < queue.length) {
          const candidate = queue[cursor];
          cursor += 1;
          if (
            !candidate ||
            replyPermCache.has(candidate.authorKey) ||
            scheduledKeys.has(candidate.authorKey)
          ) {
            continue;
          }
          roundEntries.push(candidate);
          break;
        }
        threadCursors[t] = cursor;
      }
      if (roundEntries.length === 0) break;
      roundEntries.sort((a, b) => a.priority - b.priority);
      for (const entry of roundEntries) {
        if (scheduledKeys.has(entry.authorKey)) continue;
        scheduledKeys.add(entry.authorKey);
        scheduled.push({ author: entry.author, authorKey: entry.authorKey });
        if (scheduled.length >= MAX_FINDINGS_REPLY_PERMISSION_LOOKUPS) break;
      }
    }

    for (const { author, authorKey } of scheduled) {
      const collabTrusted = await checkCollaboratorWriteAccess(
        octokit,
        ref,
        author,
      );
      replyPermCache.set(authorKey, collabTrusted);
    }
  }

  const findings: OpenLoupeFinding[] = [];
  for (const pending of pendingFindings) {
    const replies: ThreadReply[] = [];
    for (const reply of pending.candidateReplies) {
      if (!reply.matchesAuthorizedResolver) {
        if (hasPermApi) {
          if (!replyPermCache.has(reply.authorKey)) continue;
          const collabTrusted = replyPermCache.get(reply.authorKey);
          if (collabTrusted !== undefined) {
            if (!collabTrusted) continue;
          } else if (!isTrustedAssociation(reply.authorAssociation)) {
            continue;
          }
        } else if (!isTrustedAssociation(reply.authorAssociation)) {
          continue;
        }
      }
      replies.push({ author: reply.author, body: reply.text });
    }
    const dismissReason = pending.commandDismissReason;
    if (
      dismissReason &&
      !replies.some((r) =>
        r.body.toLowerCase().includes(dismissReason.toLowerCase()),
      )
    ) {
      replies.push({
        author: pending.effectiveResolvedBy ?? "reviewer",
        body: dismissReason,
      });
    }
    findings.push({
      ...pending.base,
      ...(replies.length > 0 ? { replies } : {}),
    });
  }

  const truncated = threadSnapshot.truncated;
  findings.sort(
    (a, b) =>
      a.path.localeCompare(b.path) ||
      (a.line ?? 0) - (b.line ?? 0) ||
      a.reviewer.localeCompare(b.reviewer),
  );
  return { findings, truncated };
}

/** List unresolved findings across configured reviewers together with whether
 * pagination hit the page cap (truncated scans fail open for skip guards). */
export function listOpenLoupeFindingsDetailed(
  octokit: Octokit,
  ref: PullRef,
  _headSha: string,
  reviewers?: ReadonlySet<string>,
  opts?: {
    readonly scope?: string;
    readonly matchScopeExactly?: boolean;
    readonly prefetchedThreads?: ReviewThreadsSnapshot;
  },
): Promise<{
  readonly findings: OpenLoupeFinding[];
  readonly truncated: boolean;
}> {
  return listLoupeFindingsByResolution(octokit, ref, false, reviewers, opts);
}

/** List unresolved findings across configured reviewers, including findings
 * retained by incremental reviews from an earlier head. */
export async function listOpenLoupeFindings(
  octokit: Octokit,
  ref: PullRef,
  _headSha: string,
  reviewers?: ReadonlySet<string>,
  opts?: {
    readonly scope?: string;
    readonly matchScopeExactly?: boolean;
    readonly prefetchedThreads?: ReviewThreadsSnapshot;
  },
): Promise<OpenLoupeFinding[]> {
  return (
    await listLoupeFindingsByResolution(octokit, ref, false, reviewers, opts)
  ).findings;
}

/** List findings whose thread a human has RESOLVED, i.e. dismissed as not-a-bug
 * or already fixed. These are the signal for not re-raising the same finding. */
export async function listResolvedLoupeFindings(
  octokit: Octokit,
  ref: PullRef,
  reviewers?: ReadonlySet<string>,
  opts?: {
    readonly scope?: string;
    readonly matchScopeExactly?: boolean;
    readonly prefetchedThreads?: ReviewThreadsSnapshot;
  },
): Promise<OpenLoupeFinding[]> {
  return (
    await listLoupeFindingsByResolution(octokit, ref, true, reviewers, opts)
  ).findings;
}

const RESOLVE_THREAD_MUTATION = `
mutation LoupeResolveThread($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) { thread { id isResolved } }
}`;

/** Post an in-thread reply to an existing pull request review comment. */
export async function replyToReviewComment(
  octokit: Octokit,
  ref: PullRef,
  rootCommentId: number,
  body: string,
  signal?: AbortSignal,
  opts?: {
    readonly noRetry?: boolean;
    readonly admitMutation?: () => boolean;
  },
): Promise<number> {
  const { data } = await octokit.pulls.createReplyForReviewComment({
    ...requestSignal(signal, opts),
    owner: ref.owner,
    repo: ref.repo,
    pull_number: ref.pull_number,
    comment_id: rootCommentId,
    body,
  });
  return data.id;
}

/** Update an existing pull request review comment body in place. */
export async function updateReviewComment(
  octokit: Octokit,
  ref: PullRef,
  commentId: number,
  body: string,
  signal?: AbortSignal,
  opts?: {
    readonly noRetry?: boolean;
    readonly admitMutation?: () => boolean;
  },
): Promise<void> {
  await octokit.pulls.updateReviewComment({
    ...requestSignal(signal, opts),
    owner: ref.owner,
    repo: ref.repo,
    comment_id: commentId,
    body,
  });
}

/** Resolve a pull request review thread via GraphQL. */
export async function resolveReviewThread(
  octokit: Octokit,
  threadId: string,
  signal?: AbortSignal,
  opts?: {
    readonly noRetry?: boolean;
    readonly admitMutation?: () => boolean;
  },
): Promise<void> {
  await octokit.graphql(RESOLVE_THREAD_MUTATION, {
    threadId,
    ...requestSignal(signal, opts),
  });
}

const TRANSIENT_NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
  "UND_ERR_SOCKET",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_ABORTED",
  "ABORT_ERR",
]);

/**
 * True when a `pulls.createReview` error is a transient/ambiguous 5xx or
 * network/timeout failure where GitHub may have persisted the review before
 * returning an error. Never matches 4xx validation or permission errors.
 */
function isTransientCreateReviewError(err: unknown): boolean {
  if (isSupersededMutationError(err)) return false;
  const obj = err as {
    readonly status?: unknown;
    readonly code?: unknown;
    readonly name?: unknown;
    readonly cause?: { readonly code?: unknown; readonly name?: unknown };
  } | null;
  if (typeof obj?.status === "number") {
    return obj.status >= 500 && obj.status <= 599;
  }
  const code =
    typeof obj?.code === "string"
      ? obj.code
      : typeof obj?.cause?.code === "string"
        ? obj.cause.code
        : undefined;
  if (code && TRANSIENT_NETWORK_CODES.has(code)) return true;
  const name =
    typeof obj?.name === "string"
      ? obj.name
      : typeof obj?.cause?.name === "string"
        ? obj.cause.name
        : undefined;
  if (name === "AbortError" || name === "TimeoutError") return true;
  const message =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : typeof (err as { readonly message?: unknown } | null)?.message ===
            "string"
          ? (err as { readonly message: string }).message
          : "";
  return /timeout|timed out|socket hang up|econnreset|epipe|etimedout|network|fetch failed|premature close|aborted/i.test(
    message,
  );
}

/**
 * Submit a body-only `REQUEST_CHANGES` review for `headSha` (used when an
 * in-place severity upgrade raises a finding to `blocker`, since editing a
 * `COMMENT` review comment does not upgrade GitHub's review verdict).
 * Returns true if `REQUEST_CHANGES` succeeded, false on own-PR 422 rejection.
 */
export async function submitRequestChangesReview(
  octokit: Octokit,
  ref: PullRef,
  headSha: string,
  body: string,
  logger: Logger,
  onReviewCreated?: (reviewId: number) => void,
  scope?: string,
  signal?: AbortSignal,
  admitMutation?: () => boolean,
): Promise<boolean> {
  const normalizedScope = normalizeCommentScope(scope);
  const trimmed = body.trim();
  const hasMarker =
    isLoupeReviewMarkerBody(trimmed) ||
    Boolean(parseFindingMarker(trimmed)) ||
    /<!-- loupe:review:[^\s]+ sha=[0-9a-f]{7,40} -->\s*$/.test(trimmed);
  const stampedBody = trimmed
    ? hasMarker
      ? body
      : `${trimmed}\n\n${makeReviewMarker(undefined, headSha, normalizedScope)}`
    : makeReviewMarker(undefined, headSha, normalizedScope);

  const findLandedRequestChanges = async (): Promise<
    | { readonly found: true; readonly reviewId?: number }
    | { readonly found: false }
  > => {
    if (
      typeof octokit.paginate !== "function" ||
      typeof octokit.pulls?.listReviews !== "function"
    ) {
      throw new Error("Cannot reconcile createReview: listReviews unavailable");
    }
    const self = await getSelfLogin(octokit);
    if (!isBotLogin(self)) {
      throw new Error(
        "Cannot reconcile createReview for a non-bot actor without unforgeable provenance",
      );
    }
    const { items: reviews, truncated: reviewsTruncated } =
      await paginateWithTruncation<ListedPullReview>(
        octokit,
        octokit.pulls.listReviews,
        { ...ref, per_page: 100 },
      );
    if (reviewsTruncated) {
      throw new Error(
        "Cannot reconcile createReview: listReviews pagination truncated",
      );
    }
    const matching = reviews.filter(
      (r) =>
        isSameActor(r.user?.login, self) &&
        r.commit_id === headSha &&
        r.state === "CHANGES_REQUESTED",
    );
    const normalizedStamped = stampedBody.trim();
    const requestedUpgrade = parseBlockerUpgradeMarker(normalizedStamped);
    const requestedMarker = parseLoupeReviewMarker(normalizedStamped);
    const exact = matching.find(
      (r) => typeof r.body === "string" && r.body.trim() === normalizedStamped,
    );
    const markedForHead =
      requestedUpgrade !== undefined
        ? matching.find((r) => {
            const parsed = parseBlockerUpgradeMarker(r.body);
            return (
              parsed !== undefined &&
              parsed.scope === requestedUpgrade.scope &&
              parsed.reviewer === requestedUpgrade.reviewer
            );
          })
        : requestedMarker !== undefined
          ? matching.find((r) => {
              const parsed = parseLoupeReviewMarker(r.body);
              return (
                parsed?.sha === headSha &&
                parsed.reviewer === requestedMarker.reviewer &&
                parsed.scope === requestedMarker.scope
              );
            })
          : undefined;
    const existing = exact ?? markedForHead;
    if (!existing) return { found: false };
    return {
      found: true,
      ...(typeof existing.id === "number" ? { reviewId: existing.id } : {}),
    };
  };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    signal?.throwIfAborted();
    if (admitMutation && !admitMutation()) {
      logger.debug(
        "Skipping REQUEST_CHANGES createReview: run superseded before POST",
        { attempt, headSha: headSha.slice(0, 7) },
      );
      return false;
    }
    try {
      const created = await octokit.pulls.createReview({
        ...ref,
        commit_id: headSha,
        body: stampedBody,
        event: "REQUEST_CHANGES",
        comments: [],
        // Review creation is not idempotent: disable Octokit automatic retries
        // and reconcile against GitHub before deciding whether to retry. Pass
        // admitMutation so plugin-throttling still retries short 403/429 rate
        // limits while blocking any replay if supersession latches during wait.
        request: {
          retries: 0,
          ...(signal ? { signal } : {}),
          ...(admitMutation ? { admitMutation } : {}),
        },
      });
      const reviewId = (created as { data?: { id?: unknown } } | undefined)
        ?.data?.id;
      if (typeof reviewId === "number") {
        onReviewCreated?.(reviewId);
      }
      return true;
    } catch (err) {
      if (isSupersededMutationError(err)) {
        logger.debug(
          "Skipping REQUEST_CHANGES createReview retry: run superseded before replay",
          { attempt, headSha: headSha.slice(0, 7) },
        );
        return false;
      }
      if (isOwnPullRequestRejection(err)) {
        logger.warn(
          "cannot request changes on own pull request; blocker upgrade stays visible in the comment",
        );
        return false;
      }
      if (!isTransientCreateReviewError(err)) throw err;
      let reconciled: { readonly found: boolean; readonly reviewId?: number };
      try {
        reconciled = await findLandedRequestChanges();
      } catch (reconcileErr) {
        logger.warn(
          "Could not reconcile ambiguous REQUEST_CHANGES createReview failure; not retrying to avoid duplicates",
          {
            error: err instanceof Error ? err.message : String(err),
            reconcileError:
              reconcileErr instanceof Error
                ? reconcileErr.message
                : String(reconcileErr),
          },
        );
        throw err;
      }
      if (reconciled.found) {
        logger.warn(
          "REQUEST_CHANGES createReview failed ambiguously, but reconciliation confirmed it already landed",
          {
            headSha: headSha.slice(0, 7),
            ...(reconciled.reviewId !== undefined
              ? { reviewId: reconciled.reviewId }
              : {}),
          },
        );
        if (reconciled.reviewId !== undefined) {
          onReviewCreated?.(reconciled.reviewId);
        }
        return true;
      }
      if (attempt === 1) throw err;
      logger.warn(
        "REQUEST_CHANGES createReview failed transiently before persistence; retrying once",
        {
          headSha: headSha.slice(0, 7),
          error: err instanceof Error ? err.message : String(err),
        },
      );
    }
  }
  return false;
}

/**
 * Take a point-in-time snapshot of this reviewer's prior comments eligible for
 * cleanup or stateful reconciliation. Only comments posted under loupe's own
 * login with this reviewer's marker qualify; a human quoting the marker is left
 * alone. Runs BEFORE the new review posts so the snapshot can never include
 * newly posted threads. Best-effort: a failed lookup selects nothing and warns.
 */
async function snapshotPriorComments(
  octokit: Octokit,
  ref: PullRef,
  reviewerName: string | undefined,
  policy: PriorComments,
  logger: Logger,
  scope?: (path: string) => boolean,
  commentScope?: string,
  prefetchedThreads?: ReviewThreadsSnapshot,
): Promise<PriorSnapshot> {
  if (policy === "keep") return EMPTY_SNAPSHOT;
  const prefix = markerPrefix(reviewerName, commentScope);
  try {
    const self = await getSelfLogin(octokit);
    if (policy === "delete") {
      const comments = await octokit.paginate(
        octokit.pulls.listReviewComments,
        {
          owner: ref.owner,
          repo: ref.repo,
          pull_number: ref.pull_number,
          per_page: 100,
        },
        capPages(),
      );
      return {
        commentIds: comments
          .filter(
            (c) =>
              c.user?.login === self &&
              c.body.includes(prefix) &&
              (!scope || (c.path !== undefined && scope(c.path))),
          )
          .map((c) => c.id),
        threads: [],
      };
    }
    const threads: PriorThreadSnapshot[] = [];
    const threadSnapshot =
      prefetchedThreads ?? (await fetchReviewThreadsSnapshot(octokit, ref));
    for (const t of threadSnapshot.threads) {
      if (!t || t.isResolved || (scope && !scope(t.path))) continue;
      const root = t.comments.nodes[0];
      if (!root || root.replyTo || !isSameActor(root.author?.login, self)) {
        continue;
      }
      if (!root.body.includes(prefix)) continue;

      const { comments: allComments } = await loadAllThreadComments(octokit, t);
      const parsedHeader = parseRootSeverityAndTitle(root.body);
      const fingerprint = parseFindingFingerprint(root.body);
      const marker = parseFindingMarker(root.body);
      let hasPriorDismissalMarker = false;
      const verifiedFixedShas: string[] = [];
      let lastSelfReplyBody: string | undefined;
      for (const reply of allComments.slice(1)) {
        if (!reply) continue;
        if (isSameActor(reply.author?.login, self)) {
          lastSelfReplyBody = reply.body;
          for (const m of reply.body.matchAll(VERIFIED_FIXED_RE)) {
            if (m[1]) verifiedFixedShas.push(m[1].toLowerCase());
          }
          if (parseTrustedDismissalReply(reply.body)) {
            hasPriorDismissalMarker = true;
          } else if (
            isLoupeClearanceReply(reply.body) ||
            reply.body.startsWith(REFLAG_MARKER)
          ) {
            hasPriorDismissalMarker = false;
          }
        }
      }
      const snap: PriorThreadSnapshot = {
        threadId: t.id,
        ...(typeof root.databaseId === "number"
          ? { rootCommentId: root.databaseId }
          : {}),
        path: t.path,
        line: t.line ?? t.originalLine ?? null,
        ...(root.url ? { url: root.url } : {}),
        body: root.body,
        ...(parsedHeader.severity ? { severity: parsedHeader.severity } : {}),
        ...(parsedHeader.title ? { title: parsedHeader.title } : {}),
        ...(fingerprint ? { fingerprint } : {}),
        ...(marker?.sha ? { sha: marker.sha } : {}),
        isOutdated: Boolean(t.isOutdated),
        viewerCanResolve: t.viewerCanResolve,
        hasPriorDismissalMarker,
        verifiedFixedShas,
        ...(lastSelfReplyBody !== undefined &&
        isVerifiedFixedReply(lastSelfReplyBody)
          ? { lastSelfReplyVerifiedFixed: true }
          : {}),
        ...(lastSelfReplyBody !== undefined &&
        isStrandedClearedReply(lastSelfReplyBody)
          ? { lastSelfReplyStrandedCleared: true }
          : {}),
        ...(lastSelfReplyBody !== undefined &&
        isLoupeClearanceReply(lastSelfReplyBody)
          ? { lastSelfReplyBotClearance: true }
          : {}),
        // A dismissal confirmation clears a thread for stale-review
        // dismissal just like a clearance reply, so a recurring blocker on
        // a thread whose latest Loupe reply is one must be re-flagged too.
        // Raw GraphQL bodies: the anchored prefix already rejects leading
        // whitespace.
        ...(lastSelfReplyBody !== undefined &&
        (isLoupeClearanceReply(lastSelfReplyBody) ||
          parseTrustedDismissalReply(lastSelfReplyBody) !== undefined)
          ? { lastSelfReplyClearance: true }
          : {}),
      };
      threads.push(snap);
    }
    return { commentIds: [], threads };
  } catch (err) {
    logger.warn(
      "Could not look up prior loupe comments; leaving them in place",
      {
        error: err instanceof Error ? err.message : String(err),
      },
    );
    return EMPTY_SNAPSHOT;
  }
}

export type KeptPriorThread = {
  readonly finding: Finding;
  readonly prior: PriorThreadSnapshot;
  readonly shouldUpdateInPlace: boolean;
  readonly upgradedToBlocker: boolean;
};

export type VerifiedFixedThread = {
  readonly prior: PriorThreadSnapshot;
  readonly shouldReplyVerifiedFixed: boolean;
  /** True when silently resolving a reopened thread that carries an older `@loupe dismiss` reply. */
  readonly needsReopenSupersede: boolean;
};

export type ReconciliationPlan = {
  /** New findings with no matching live open prior thread (post as new inline review comments). */
  readonly toPost: readonly Finding[];
  /** Existing live open prior threads matched by a still-unfixed finding (keep open; optionally edit in place). */
  readonly kept: readonly KeptPriorThread[];
  /** Matched prior threads that GitHub marked Outdated while the finding still exists on a live diff line (resolve silently and re-anchor). */
  readonly toResolveOutdated: readonly PriorThreadSnapshot[];
  /** Paired finding + outdated prior thread for each entry in `toResolveOutdated`. */
  readonly toReanchorOutdated?: readonly {
    readonly finding: Finding;
    readonly prior: PriorThreadSnapshot;
  }[];
  /** Unmatched prior open threads on reassessed files that still exist at HEAD (reply verified-fixed when touched + resolve). */
  readonly toVerifyFixedAndResolve: readonly VerifiedFixedThread[];
  /** Unmatched prior open threads whose files vanished from HEAD (resolve without verified-fixed reply). */
  readonly toResolveStranded: readonly PriorThreadSnapshot[];
  /**
   * Still-active prior threads (kept inline, retained, or concern-claimed) whose
   * latest Loupe reply is a clearance reply. Loupe must post a re-flag reply so
   * that stale clearance can no longer satisfy stale-review dismissal.
   */
  readonly toReflag?: readonly PriorThreadSnapshot[];
  /** True if any matched thread upgraded severity to blocker (requiring a REQUEST_CHANGES review). */
  readonly upgradedToBlocker: boolean;
};

const RECONCILE_LINE_PROXIMITY = 15;
const RECONCILE_BODY_SIMILARITY = 0.45;
const FINGERPRINT_BODY_SIMILARITY = 0.25;
const FINGERPRINT_TITLE_SIMILARITY = 0.45;
const FINGERPRINT_MIN_TITLE_LEN = 6;
const PROXIMITY_TITLE_SIMILARITY = 0.65;
const PROXIMITY_TITLE_BODY_FLOOR = 0.2;
const PROXIMITY_MIN_TITLE_LEN = 12;

/**
 * Semantic similarity gate shared by dismissal matching and stateful thread
 * reconciliation so a code-context fingerprint collision on the same line
 * (e.g. a nit and a SQL injection blocker on line 2) never cross-matches,
 * and short generic titles never hijack unrelated bugs within 15 lines.
 */
export function isSemanticallyMatchingFinding(
  candidate: { readonly body: string; readonly title?: string },
  prior: { readonly body: string; readonly title?: string },
  mode: "fingerprint" | "proximity",
): { readonly matched: boolean; readonly score: number } {
  const newNorm = normalizeFindingBody(candidate.body);
  const oldNorm = normalizeFindingBody(prior.body);
  if (newNorm.length > 0 && newNorm === oldNorm) {
    return { matched: true, score: 1 };
  }
  const bodySim =
    newNorm.length >= 3 && oldNorm.length >= 3
      ? bodySimilarity(newNorm, oldNorm)
      : 0;
  const newTitle = candidate.title?.trim().toLowerCase() ?? "";
  const oldTitle = (
    prior.title ??
    parseRootSeverityAndTitle(prior.body).title ??
    ""
  )
    .trim()
    .toLowerCase();
  const titleSim =
    newTitle.length >= 3 && oldTitle.length >= 3
      ? bodySimilarity(newTitle, oldTitle)
      : 0;

  if (mode === "fingerprint") {
    const matched =
      bodySim >= FINGERPRINT_BODY_SIMILARITY ||
      (newTitle.length >= FINGERPRINT_MIN_TITLE_LEN &&
        oldTitle.length >= FINGERPRINT_MIN_TITLE_LEN &&
        titleSim >= FINGERPRINT_TITLE_SIMILARITY);
    return { matched, score: Math.max(bodySim, titleSim) };
  }

  const matched =
    bodySim >= RECONCILE_BODY_SIMILARITY ||
    (newTitle.length >= PROXIMITY_MIN_TITLE_LEN &&
      oldTitle.length >= PROXIMITY_MIN_TITLE_LEN &&
      titleSim >= PROXIMITY_TITLE_SIMILARITY &&
      bodySim >= PROXIMITY_TITLE_BODY_FLOOR);
  return { matched, score: Math.max(bodySim, titleSim) };
}

function priorHasSuggestionBlock(body: string): boolean {
  return /^[ \t]{0,3}`{3,}suggestion\b/m.test(body);
}

/**
 * Committable GitHub `suggestion` blocks apply directly to the thread's original
 * diff anchor line. Only attach/render a suggestion during an in-place edit when
 * the thread is live (not outdated), anchored to the exact same single line, and
 * the finding has no multi-line `startLine` range.
 */
function canSafelyAttachSuggestionInPlace(
  finding: Finding,
  prior: PriorThreadSnapshot,
): boolean {
  return (
    finding.suggestion !== undefined &&
    !prior.isOutdated &&
    prior.line !== null &&
    prior.line === finding.line &&
    finding.startLine === undefined
  );
}

function shouldUpdateMatchedThread(
  finding: Finding,
  prior: PriorThreadSnapshot,
): { readonly shouldUpdate: boolean; readonly upgradedToBlocker: boolean } {
  const severityUpgraded =
    prior.severity !== undefined &&
    severityRank(finding.severity) < severityRank(prior.severity);
  const upgradedToBlocker =
    finding.severity === "blocker" && prior.severity !== "blocker";

  if (prior.rootCommentId === undefined) {
    return { shouldUpdate: false, upgradedToBlocker };
  }
  // Only edit a live kept thread in place on genuine upgrades (severity
  // escalation, newly added committable suggestion safely anchored to the same
  // line, or newly attached verified repro proof). Never rewrite untouched root
  // comments on mere wording paraphrases, which breaks human discussion context.
  if (severityUpgraded) {
    return { shouldUpdate: true, upgradedToBlocker };
  }
  if (
    canSafelyAttachSuggestionInPlace(finding, prior) &&
    !priorHasSuggestionBlock(prior.body)
  ) {
    return { shouldUpdate: true, upgradedToBlocker };
  }
  if (
    finding.proof !== undefined &&
    !prior.body.includes("<summary>Verified repro")
  ) {
    return { shouldUpdate: true, upgradedToBlocker };
  }
  return { shouldUpdate: false, upgradedToBlocker };
}

function concernMatchesPriorThread(
  concern: Concern,
  prior: PriorThreadSnapshot,
): boolean {
  const concernText = `${concern.title} ${concern.detail}`.trim();
  const sim = isSemanticallyMatchingFinding(
    { body: concernText, title: concern.title },
    prior,
    "proximity",
  );
  if (sim.matched) return true;
  if (
    concernText.includes(prior.path) ||
    concernText.includes(prior.path.split("/").pop() ?? prior.path)
  ) {
    const newNorm = normalizeFindingBody(concernText);
    const oldNorm = normalizeFindingBody(prior.body);
    if (
      newNorm.length >= 3 &&
      oldNorm.length >= 3 &&
      bodySimilarity(newNorm, oldNorm) >= FINGERPRINT_BODY_SIMILARITY
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Pure stateful reconciliation planner between new inline findings and open
 * prior Loupe threads on reassessed paths.
 */
export function reconcilePriorThreads(input: {
  readonly inline: readonly Finding[];
  readonly fingerprints: ReadonlyMap<Finding, string>;
  readonly priorThreads: readonly PriorThreadSnapshot[];
  readonly headSha: string;
  readonly headPaths?: ReadonlySet<string>;
  /** Active findings not posted inline (overflow + cross-reviewer deduped) so their prior threads are never falsely marked fixed. */
  readonly retainedFindings?: readonly Finding[];
  /** Active PR-level concerns so prior threads moved off-diff into concerns are never falsely marked fixed. */
  readonly concerns?: readonly Concern[];
  /** True when the review run degraded; never resolve unmatched live prior threads or claim Verified fixed. */
  readonly degraded?: boolean;
  /** Per-file touched RIGHT-side lines in the incremental commit range (gates Verified fixed replies). */
  readonly touchedLinesByPath?: ReadonlyMap<string, ReadonlySet<number>>;
}): ReconciliationPlan {
  const {
    inline,
    fingerprints,
    priorThreads,
    headSha,
    headPaths,
    retainedFindings = [],
    concerns = [],
    degraded = false,
    touchedLinesByPath,
  } = input;
  const shortSha = headSha.slice(0, 7).toLowerCase();
  const claimedThreadIds = new Set<string>();
  const matchedByFinding = new Map<Finding, PriorThreadSnapshot>();

  const claimThread = (finding: Finding, prior: PriorThreadSnapshot): void => {
    claimedThreadIds.add(prior.threadId);
    matchedByFinding.set(finding, prior);
  };

  const normalizeComparableTitle = (raw: string | undefined): string =>
    (raw ?? "").trim().toLowerCase().replace(/\s+/g, " ");

  const isTitleWordSubset = (a: string, b: string): boolean => {
    const wordsA = new Set(a.match(/[a-z0-9_]+/g) ?? []);
    const wordsB = new Set(b.match(/[a-z0-9_]+/g) ?? []);
    if (wordsA.size === 0 || wordsB.size === 0) return false;
    const [smaller, larger] =
      wordsA.size <= wordsB.size ? [wordsA, wordsB] : [wordsB, wordsA];
    for (const word of smaller) {
      if (!larger.has(word)) return false;
    }
    return true;
  };

  type Pass2Score = {
    readonly titleGroup: number;
    readonly lineDist: number;
    readonly titleTier: number;
    readonly titleSim: number;
    readonly isOutdatedRank: number;
  };

  type Pass2Pair = {
    readonly finding: Finding;
    readonly prior: PriorThreadSnapshot;
    readonly score: Pass2Score;
    readonly isRetained: boolean;
  };

  const scorePass2Pair = (
    finding: Finding,
    prior: PriorThreadSnapshot,
  ): Pass2Score => {
    const newTitle = normalizeComparableTitle(finding.title);
    const oldTitle = normalizeComparableTitle(
      prior.title ?? parseRootSeverityAndTitle(prior.body).title,
    );
    const titleSim =
      newTitle.length >= 3 && oldTitle.length >= 3
        ? bodySimilarity(newTitle, oldTitle)
        : 0;
    let titleTier: number;
    let titleGroup: number;
    if (newTitle.length > 0 && oldTitle.length > 0) {
      if (newTitle === oldTitle) {
        titleTier = 4;
        titleGroup = 2;
      } else if (
        titleSim >= FINGERPRINT_TITLE_SIMILARITY &&
        isTitleWordSubset(newTitle, oldTitle)
      ) {
        // Pure refinement without contradicting tokens (e.g. "Null pointer
        // dereference" vs "Null pointer dereference in export") stays in the
        // same strong title group so exact line proximity wins over a far-away
        // thread with the shorter generic title.
        titleTier = 3;
        titleGroup = 2;
      } else if (titleSim >= FINGERPRINT_TITLE_SIMILARITY) {
        // Similar phrasing with differing distinguishing tokens (e.g. "Delete
        // handler skips auth" vs "Update handler skips auth") loses to an exact
        // or pure-refinement title match even if the active handler moved onto
        // the fixed handler's former line.
        titleTier = 2;
        titleGroup = 1;
      } else {
        titleTier = 0;
        titleGroup = 0;
      }
    } else {
      titleTier = 1;
      titleGroup = 1;
    }
    const lineDist =
      prior.line !== null
        ? Math.abs(finding.line - prior.line)
        : Number.POSITIVE_INFINITY;
    return {
      titleGroup,
      lineDist,
      titleTier,
      titleSim,
      isOutdatedRank: prior.isOutdated ? 1 : 0,
    };
  };

  const comparePass2Pairs = (a: Pass2Pair, b: Pass2Pair): number => {
    if (a.score.titleGroup !== b.score.titleGroup) {
      return b.score.titleGroup - a.score.titleGroup;
    }
    if (a.score.lineDist !== b.score.lineDist) {
      return a.score.lineDist - b.score.lineDist;
    }
    if (a.score.titleTier !== b.score.titleTier) {
      return b.score.titleTier - a.score.titleTier;
    }
    if (a.score.titleSim !== b.score.titleSim) {
      return b.score.titleSim - a.score.titleSim;
    }
    if (a.score.isOutdatedRank !== b.score.isOutdatedRank) {
      return a.score.isOutdatedRank - b.score.isOutdatedRank;
    }
    if (a.isRetained !== b.isRetained) {
      return a.isRetained ? 1 : -1;
    }
    if (a.finding.path !== b.finding.path) {
      return a.finding.path < b.finding.path ? -1 : 1;
    }
    if (a.finding.line !== b.finding.line) {
      return a.finding.line - b.finding.line;
    }
    const aTitle = normalizeComparableTitle(a.finding.title);
    const bTitle = normalizeComparableTitle(b.finding.title);
    if (aTitle !== bTitle) {
      return aTitle < bTitle ? -1 : 1;
    }
    return a.prior.threadId < b.prior.threadId
      ? -1
      : a.prior.threadId > b.prior.threadId
        ? 1
        : 0;
  };

  const findBestMatch = (
    finding: Finding,
    pass: 1 | 2 | 3,
  ): PriorThreadSnapshot | undefined => {
    if (pass === 1) {
      const fp = fingerprints.get(finding);
      if (!fp) return undefined;
      let best: { prior: PriorThreadSnapshot; score: number } | undefined;
      for (const t of priorThreads) {
        if (
          claimedThreadIds.has(t.threadId) ||
          t.path !== finding.path ||
          t.fingerprint !== fp
        ) {
          continue;
        }
        const sem = isSemanticallyMatchingFinding(finding, t, "fingerprint");
        if (sem.matched && (!best || sem.score > best.score)) {
          best = { prior: t, score: sem.score };
        }
      }
      return best?.prior;
    }
    if (pass === 2) {
      const key = dismissalKey(finding.path, finding.body);
      let best: Pass2Pair | undefined;
      for (const t of priorThreads) {
        if (claimedThreadIds.has(t.threadId)) continue;
        if (dismissalKey(t.path, t.body) !== key) continue;
        const candidate: Pass2Pair = {
          finding,
          prior: t,
          score: scorePass2Pair(finding, t),
          isRetained: false,
        };
        if (!best || comparePass2Pairs(candidate, best) < 0) {
          best = candidate;
        }
      }
      return best?.prior;
    }
    let best: { prior: PriorThreadSnapshot; score: number } | undefined;
    for (const t of priorThreads) {
      if (claimedThreadIds.has(t.threadId) || t.path !== finding.path) continue;
      if (
        t.line !== null &&
        Math.abs(finding.line - t.line) > RECONCILE_LINE_PROXIMITY
      ) {
        continue;
      }
      const sem = isSemanticallyMatchingFinding(finding, t, "proximity");
      if (sem.matched && (!best || sem.score > best.score)) {
        best = { prior: t, score: sem.score };
      }
    }
    return best?.prior;
  };

  const matchedRetainedFindings = new Set<Finding>();

  // Pass 1: stable code-context fingerprint + semantic similarity check.
  for (const finding of inline) {
    const match = findBestMatch(finding, 1);
    if (match) claimThread(finding, match);
  }
  for (const finding of retainedFindings) {
    const match = findBestMatch(finding, 1);
    if (match) {
      claimedThreadIds.add(match.threadId);
      matchedRetainedFindings.add(finding);
    }
  }

  // Pass 2: exact normalized body match on the same path, disambiguated
  // globally across both inline and retained (overflow/dedup) findings by title
  // match and line proximity so identical bodies on different lines match
  // deterministically regardless of thread or finding order, and a weaker
  // inline match never steals a retained finding's active thread.
  const pass2Pairs: Pass2Pair[] = [];
  for (const finding of inline) {
    if (matchedByFinding.has(finding)) continue;
    const key = dismissalKey(finding.path, finding.body);
    for (const t of priorThreads) {
      if (claimedThreadIds.has(t.threadId)) continue;
      if (dismissalKey(t.path, t.body) !== key) continue;
      pass2Pairs.push({
        finding,
        prior: t,
        score: scorePass2Pair(finding, t),
        isRetained: false,
      });
    }
  }
  for (const finding of retainedFindings) {
    if (matchedRetainedFindings.has(finding)) continue;
    const key = dismissalKey(finding.path, finding.body);
    for (const t of priorThreads) {
      if (claimedThreadIds.has(t.threadId)) continue;
      if (dismissalKey(t.path, t.body) !== key) continue;
      pass2Pairs.push({
        finding,
        prior: t,
        score: scorePass2Pair(finding, t),
        isRetained: true,
      });
    }
  }
  pass2Pairs.sort(comparePass2Pairs);
  for (const pair of pass2Pairs) {
    if (pair.isRetained) {
      if (matchedRetainedFindings.has(pair.finding)) continue;
      if (claimedThreadIds.has(pair.prior.threadId)) continue;
      claimedThreadIds.add(pair.prior.threadId);
      matchedRetainedFindings.add(pair.finding);
      continue;
    }
    if (matchedByFinding.has(pair.finding)) continue;
    if (claimedThreadIds.has(pair.prior.threadId)) continue;
    claimThread(pair.finding, pair.prior);
  }

  // Pass 3: same path + line proximity (<= 15) + tightened body/title similarity.
  for (const finding of inline) {
    if (matchedByFinding.has(finding)) continue;
    const match = findBestMatch(finding, 3);
    if (match) claimThread(finding, match);
  }

  // Protect remaining prior threads whose findings stay active via overflow,
  // cross-reviewer dedup, or PR-level concerns so they are never falsely marked
  // Verified fixed.
  for (const finding of retainedFindings) {
    if (matchedRetainedFindings.has(finding)) continue;
    const match = findBestMatch(finding, 3);
    if (match) {
      claimedThreadIds.add(match.threadId);
      matchedRetainedFindings.add(finding);
    }
  }
  if (concerns.length > 0) {
    for (const t of priorThreads) {
      if (claimedThreadIds.has(t.threadId)) continue;
      if (concerns.some((c) => concernMatchesPriorThread(c, t))) {
        claimedThreadIds.add(t.threadId);
      }
    }
  }

  const toPost: Finding[] = [];
  const kept: KeptPriorThread[] = [];
  const toResolveOutdated: PriorThreadSnapshot[] = [];
  const toReanchorOutdated: {
    readonly finding: Finding;
    readonly prior: PriorThreadSnapshot;
  }[] = [];
  let upgradedToBlocker = false;
  for (const finding of inline) {
    const prior = matchedByFinding.get(finding);
    if (!prior) {
      toPost.push(finding);
      continue;
    }
    // If GitHub collapsed the old thread as Outdated while the finding still
    // exists on a live diff line, resolve the outdated thread cleanly and post
    // the active finding on the live line so blockers never hide under Outdated.
    // Keep the conservative viewerCanResolve guard here: unlike verified-fixed
    // and stranded cleanup, re-anchoring posts a replacement comment BEFORE
    // resolving the old thread, so a FORBIDDEN resolve would leave both open
    // and violate NoDuplicateOpenThreads.
    if (prior.isOutdated && prior.viewerCanResolve) {
      toResolveOutdated.push(prior);
      toReanchorOutdated.push({ finding, prior });
      toPost.push(finding);
      continue;
    }
    const update = shouldUpdateMatchedThread(finding, prior);
    if (update.upgradedToBlocker) upgradedToBlocker = true;
    kept.push({
      finding,
      prior,
      shouldUpdateInPlace: update.shouldUpdate,
      upgradedToBlocker: update.upgradedToBlocker,
    });
  }

  const toVerifyFixedAndResolve: VerifiedFixedThread[] = [];
  const toResolveStranded: PriorThreadSnapshot[] = [];
  for (const t of priorThreads) {
    if (claimedThreadIds.has(t.threadId)) continue;
    const fileStillAtHead = !headPaths || headPaths.has(t.path);
    if (fileStillAtHead) {
      // Never resolve unmatched live prior threads or claim Verified fixed on
      // a degraded/partial run.
      if (degraded) continue;
      // Suppress duplicate `Verified fixed` replies: same SHA already noted, or
      // (when Loupe cannot resolve the thread) the latest Loupe reply already
      // verified it fixed on a prior push, so it stays open only because
      // GitHub refuses the resolve. On resolvable threads an open thread after
      // `Verified fixed` means a human reopened it, so a fresh reply is useful.
      const alreadyReplied =
        t.verifiedFixedShas.some(
          (s) => s.startsWith(shortSha) || shortSha.startsWith(s),
        ) ||
        (!t.viewerCanResolve && t.lastSelfReplyVerifiedFixed === true);
      const sameHeadRerun =
        t.sha !== undefined &&
        (headSha.toLowerCase().startsWith(t.sha.toLowerCase()) ||
          t.sha.toLowerCase().startsWith(headSha.toLowerCase()));
      const linesTouched = sameHeadRerun
        ? false
        : touchedLinesByPath !== undefined
          ? t.isOutdated ||
            isLineNearTouched(touchedLinesByPath.get(t.path), t.line)
          : false;
      const shouldReplyVerifiedFixed =
        linesTouched && t.rootCommentId !== undefined && !alreadyReplied;
      toVerifyFixedAndResolve.push({
        prior: t,
        shouldReplyVerifiedFixed,
        needsReopenSupersede:
          !shouldReplyVerifiedFixed &&
          t.hasPriorDismissalMarker &&
          t.rootCommentId !== undefined,
      });
    } else {
      toResolveStranded.push(t);
    }
  }

  // A recurring finding reuses its thread, so any earlier clearance reply on
  // it must be invalidated (re-flagged) or dismissal would trust it.
  const outdatedIds = new Set(toResolveOutdated.map((t) => t.threadId));
  const toReflag = priorThreads.filter(
    (t) =>
      claimedThreadIds.has(t.threadId) &&
      !outdatedIds.has(t.threadId) &&
      t.lastSelfReplyClearance === true,
  );

  return {
    toPost,
    kept,
    toResolveOutdated,
    toReanchorOutdated,
    toVerifyFixedAndResolve,
    toResolveStranded,
    toReflag,
    upgradedToBlocker,
  };
}

const RATE_LIMIT_MSG_RE =
  /secondary rate limit|api rate limit exceeded|rate limit exceeded|abuse detection/i;

function isRateLimitError(err: unknown): boolean {
  const rec = err as {
    headers?: Record<string, unknown>;
    response?: {
      headers?: Record<string, unknown>;
      data?: { message?: unknown };
    };
    errors?: ReadonlyArray<{ type?: unknown; message?: unknown }>;
  } | null;
  for (const headers of [rec?.response?.headers, rec?.headers]) {
    if (!headers || typeof headers !== "object") continue;
    for (const [k, v] of Object.entries(headers)) {
      const lower = k.toLowerCase();
      const val =
        typeof v === "string"
          ? v.trim()
          : typeof v === "number"
            ? String(v)
            : "";
      if (lower === "retry-after" && val !== "") {
        return true;
      }
      if (lower === "x-ratelimit-remaining" && val === "0") {
        return true;
      }
    }
  }
  if (Array.isArray(rec?.errors)) {
    for (const e of rec.errors) {
      if (
        String(e?.type ?? "")
          .toUpperCase()
          .includes("RATE_LIMIT")
      ) {
        return true;
      }
      if (typeof e?.message === "string" && RATE_LIMIT_MSG_RE.test(e.message)) {
        return true;
      }
    }
  }
  if (
    typeof rec?.response?.data?.message === "string" &&
    RATE_LIMIT_MSG_RE.test(rec.response.data.message)
  ) {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return RATE_LIMIT_MSG_RE.test(msg);
}

/** True when GitHub refused a thread resolve for lack of permission (403 / `FORBIDDEN`), excluding rate limits. */
export function isResolveForbiddenError(err: unknown): boolean {
  if (isRateLimitError(err)) return false;
  const rec = err as {
    status?: unknown;
    response?: { status?: unknown };
    errors?: ReadonlyArray<{ type?: unknown }>;
  } | null;
  if (
    Array.isArray(rec?.errors) &&
    rec.errors.some((e) => String(e?.type ?? "").toUpperCase() === "FORBIDDEN")
  ) {
    return true;
  }
  const status = rec?.status ?? rec?.response?.status;
  if (status === 403) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /forbidden|resource not accessible|viewer does not have permission|not allowed to resolve/i.test(
    msg,
  );
}

const RESOLVE_ERROR_SECRET_RE =
  /\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|Bearer\s+\S+|token\s+\S+)\b/gi;

function sanitizeResolveDiagnosticText(raw: string): string {
  const cleaned = raw
    .replace(RESOLVE_ERROR_SECRET_RE, "[REDACTED]")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  return cleaned.length > 300 ? `${cleaned.slice(0, 297)}...` : cleaned;
}

function buildResolveThreadErrorMeta(
  threadId: string,
  opts: {
    readonly err?: unknown;
    readonly path?: string;
    readonly viewerCanResolve: boolean;
    readonly forbiddenLatched: boolean;
    readonly skippedByLatch?: boolean;
  },
): Record<string, unknown> {
  const meta: Record<string, unknown> = {
    operation: "resolveReviewThread",
    thread: threadId,
    viewerCanResolve: opts.viewerCanResolve,
    forbiddenLatched: opts.forbiddenLatched,
    skippedByLatch: Boolean(opts.skippedByLatch),
    ...(opts.path ? { path: opts.path } : {}),
  };
  const err = opts.err;
  if (err === undefined) {
    return meta;
  }
  const rec =
    typeof err === "object" && err !== null
      ? (err as {
          status?: unknown;
          response?: { status?: unknown };
          errors?: ReadonlyArray<{ type?: unknown }>;
        })
      : undefined;
  const rawStatus = rec?.status ?? rec?.response?.status;
  if (
    typeof rawStatus === "number" &&
    Number.isInteger(rawStatus) &&
    rawStatus >= 100 &&
    rawStatus <= 599
  ) {
    meta["httpStatus"] = rawStatus;
  }
  if (Array.isArray(rec?.errors)) {
    const errorTypes: string[] = [];
    for (const item of rec.errors) {
      if (typeof item?.type !== "string") continue;
      const sanitizedType = item.type
        .trim()
        .replace(/[^A-Za-z0-9_.-]/g, "")
        .toUpperCase()
        .slice(0, 64);
      if (sanitizedType && !errorTypes.includes(sanitizedType)) {
        errorTypes.push(sanitizedType);
      }
    }
    if (errorTypes.length > 0) {
      meta["graphqlErrorTypes"] = errorTypes;
    }
  }
  const rawMessage =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : (() => {
            try {
              return JSON.stringify(err) ?? "unknown error";
            } catch {
              return "unserializable error";
            }
          })();
  if (rawMessage) {
    meta["error"] = sanitizeResolveDiagnosticText(rawMessage);
  }
  return meta;
}

function isBlockingPriorThread(t: PriorThreadSnapshot): boolean {
  return t.severity !== "warning" && t.severity !== "nit";
}

async function hasActiveSelfRequestChanges(
  octokit: Octokit,
  ref: PullRef,
  logger: Logger,
): Promise<boolean> {
  if (
    typeof octokit.paginate !== "function" ||
    typeof octokit.pulls?.listReviews !== "function"
  ) {
    return false;
  }
  try {
    const self = await getSelfLogin(octokit);
    const reviews = (await octokit.paginate(
      octokit.pulls.listReviews,
      {
        owner: ref.owner,
        repo: ref.repo,
        pull_number: ref.pull_number,
        per_page: 100,
      },
      capPages(),
    )) as ReadonlyArray<{
      readonly user?: { readonly login?: string | null } | null;
      readonly state?: string;
    }>;
    return reviews.some(
      (r) =>
        isSameActor(r.user?.login, self) && r.state === "CHANGES_REQUESTED",
    );
  } catch (err) {
    logger.warn(
      "Could not check active REQUEST_CHANGES reviews before clearance dedup; posting fresh clearance",
      { error: err instanceof Error ? err.message : String(err) },
    );
    return true;
  }
}

/**
 * Post Loupe's idempotent stranded-thread clearance reply on a thread it cannot
 * resolve, stamped `sha=<headSha>`. Skipped when the latest Loupe reply is
 * already a bot clearance (`Verified fixed`, stranded-cleared, or
 * dismissal-superseded), unless an active Loupe `CHANGES_REQUESTED` review
 * still needs a fresh in-run `headSha`-stamped clearance on a blocking thread.
 * Best-effort.
 */
function assertMutationAdmittedWith(
  signal?: AbortSignal,
  admitMutation?: () => boolean,
): void {
  signal?.throwIfAborted();
  if (admitMutation && !admitMutation()) {
    const abortErr = new Error(
      "Review superseded: mutation rejected after termination latched",
    );
    abortErr.name = "AbortError";
    throw abortErr;
  }
}

async function postStrandedClearedReply(
  octokit: Octokit,
  ref: PullRef,
  t: PriorThreadSnapshot,
  logger: Logger,
  reason?: StrandedClearedReason,
  headSha?: string,
  checkActiveRequestChanges?: () => Promise<boolean>,
  signal?: AbortSignal,
  isFresh?: () => Promise<boolean>,
  admitMutation?: () => boolean,
): Promise<boolean> {
  if (t.lastSelfReplyBotClearance) {
    const needsFreshClearance =
      headSha !== undefined &&
      isBlockingPriorThread(t) &&
      checkActiveRequestChanges !== undefined &&
      (await checkActiveRequestChanges());
    if (!needsFreshClearance) {
      return false;
    }
  }
  if (
    t.rootCommentId === undefined ||
    typeof octokit.pulls?.createReplyForReviewComment !== "function"
  ) {
    return false;
  }
  if (isFresh && !(await isFresh())) return false;
  assertMutationAdmittedWith(signal, admitMutation);
  try {
    await replyToReviewComment(
      octokit,
      ref,
      t.rootCommentId,
      formatStrandedClearedReply(reason, headSha),
      signal,
      admitMutation ? { admitMutation } : undefined,
    );
    return true;
  } catch (err) {
    if (isSupersededMutationError(err)) throw err;
    logger.warn("Could not post stranded-cleared note on unresolvable thread", {
      thread: t.threadId,
      comment: t.rootCommentId,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/**
 * Post a dismissal-superseded reply on a reopened thread that carries an
 * unsuperseded `@loupe dismiss` marker BEFORE resolving it so bot resolution
 * never leaves the old dismissal marker as the final reply. Returns `ok: false`
 * if invalidation cannot be posted so callers skip resolving the thread.
 */
async function postReopenSupersedeReply(
  octokit: Octokit,
  ref: PullRef,
  t: PriorThreadSnapshot,
  logger: Logger,
  headSha?: string,
  signal?: AbortSignal,
  admitMutation?: () => boolean,
): Promise<{ readonly ok: boolean; readonly posted: boolean }> {
  if (!t.hasPriorDismissalMarker) {
    return { ok: true, posted: false };
  }
  if (
    t.rootCommentId === undefined ||
    typeof octokit.pulls?.createReplyForReviewComment !== "function"
  ) {
    logger.warn(
      "Cannot post dismissal-superseded note on reopened thread; leaving thread open",
      {
        thread: t.threadId,
        ...(t.rootCommentId !== undefined ? { comment: t.rootCommentId } : {}),
      },
    );
    return { ok: false, posted: false };
  }
  try {
    await replyToReviewComment(
      octokit,
      ref,
      t.rootCommentId,
      formatDismissalSupersededReply(headSha),
      signal,
      admitMutation ? { admitMutation } : undefined,
    );
    return { ok: true, posted: true };
  } catch (err) {
    if (isSupersededMutationError(err)) throw err;
    logger.warn(
      "Could not post dismissal-superseded note on reopened thread; leaving thread open",
      {
        thread: t.threadId,
        comment: t.rootCommentId,
        error: err instanceof Error ? err.message : String(err),
      },
    );
    return { ok: false, posted: false };
  }
}

/**
 * Apply the cleanup policy to a snapshot taken before posting. Each deletion
 * or resolution fails independently; a failure never blocks the others and
 * never touches anything outside the snapshot. With `strandedCleared`, threads
 * Loupe cannot resolve (`viewerCanResolve: false` or a forbidden resolve) get a
 * single idempotent `loupe:stranded-cleared` reply instead.
 */
/** Outcome of cleaning up prior Loupe review comments/threads. */
export interface CleanupPriorResult {
  /** Threads that received a fresh `sha=`-stamped clearance reply in this call. */
  readonly clearedThreadIds: readonly string[];
  /** Number of prior threads directly resolved or review comments deleted. */
  readonly sweptCount: number;
}

async function cleanupPriorComments(
  octokit: Octokit,
  ref: PullRef,
  snapshot: PriorSnapshot,
  logger: Logger,
  signal?: AbortSignal,
  strandedCleared?: {
    readonly reason?: StrandedClearedReason;
    /** Head SHA stamped on stranded-cleared replies. */
    readonly headSha?: string;
  },
  admitMutation?: () => boolean,
): Promise<CleanupPriorResult> {
  // The snapshot can include blockers posted after the initial scope check.
  // Fail closed and stop the sweep as soon as its head is no longer current.
  let fresh = true;
  const isFresh = async (): Promise<boolean> => {
    if (!fresh || !strandedCleared?.headSha) return fresh;
    signal?.throwIfAborted();
    try {
      const verdict = await checkPublishable(
        octokit,
        ref,
        strandedCleared.headSha,
      );
      fresh = verdict.publishable;
      if (!verdict.publishable) {
        logger.info("Stopping stranded thread cleanup", {
          reason: verdict.reason,
        });
      }
    } catch (err) {
      fresh = false;
      logger.warn(
        "Could not verify PR freshness before stranded thread cleanup",
        {
          error: err instanceof Error ? err.message : String(err),
        },
      );
    }
    return fresh;
  };
  // Threads that received a fresh `sha=`-stamped clearance reply in this call.
  const clearedThreadIds: string[] = [];
  let sweptCount = 0;
  const sequentialFreshness = Boolean(strandedCleared?.headSha);
  const deleteOneComment = async (id: number): Promise<boolean> => {
    if (sequentialFreshness && !(await isFresh())) return false;
    assertMutationAdmittedWith(signal, admitMutation);
    try {
      await octokit.pulls.deleteReviewComment({
        ...requestSignal(signal, admitMutation ? { admitMutation } : undefined),
        owner: ref.owner,
        repo: ref.repo,
        comment_id: id,
      });
      sweptCount += 1;
    } catch (err) {
      if (isSupersededMutationError(err)) throw err;
      logger.warn("Could not delete a prior loupe comment", {
        comment: id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return true;
  };
  if (sequentialFreshness || snapshot.commentIds.length <= 1) {
    for (const id of snapshot.commentIds) {
      if (!(await deleteOneComment(id))) break;
    }
  } else {
    await runWithBoundedConcurrency(
      snapshot.commentIds,
      THREAD_MUTATION_CONCURRENCY,
      async (id) => {
        await deleteOneComment(id);
      },
    );
  }
  let warnedCannotResolve = false;
  const warnCannotResolveOnce = (
    threadId: string,
    viewerCanResolve: boolean,
    path?: string,
    err?: unknown,
    skippedByLatch?: boolean,
    forbiddenLatched?: boolean,
  ): void => {
    if (warnedCannotResolve) return;
    warnedCannotResolve = true;
    logger.warn(
      'Cannot resolve prior loupe review threads; leaving them open. Grant `pull-requests: write` and `contents: write`, or set `priorComments: "delete"` to enable cleanup.',
      buildResolveThreadErrorMeta(threadId, {
        err,
        path,
        viewerCanResolve,
        forbiddenLatched:
          forbiddenLatched ?? isResolveForbiddenLatched(octokit, ref),
        skippedByLatch,
      }),
    );
  };
  let activeRequestChangesPromise: Promise<boolean> | undefined;
  const checkActiveRequestChanges = (): Promise<boolean> =>
    (activeRequestChangesPromise ??= hasActiveSelfRequestChanges(
      octokit,
      ref,
      logger,
    ));
  let strandedFallbackCount = 0;
  let firstStrandedFallbackThreadId: string | undefined;
  const clearedByIndex: Array<string | undefined> = Array.from(
    { length: snapshot.threads.length },
    () => undefined,
  );
  let deniedProbeStarted = false;
  let releaseDeniedProbe: (() => void) | undefined;
  const deniedProbeDone = new Promise<void>((resolve) => {
    releaseDeniedProbe = resolve;
  });
  const processCleanupThread = async (
    snap: PriorThreadSnapshot,
    index: number,
    concurrent: boolean,
  ): Promise<boolean> => {
    const viewerFalse = !snap.viewerCanResolve;
    let isDeniedProbe = false;
    if (concurrent && viewerFalse && !isResolveForbiddenLatched(octokit, ref)) {
      if (!deniedProbeStarted) {
        deniedProbeStarted = true;
        isDeniedProbe = true;
      } else {
        await deniedProbeDone;
      }
    }
    try {
      let forbiddenThisThread =
        viewerFalse && isResolveForbiddenLatched(octokit, ref);
      const skippedByLatch = forbiddenThisThread;
      let forbiddenLatchedAtFailure = isResolveForbiddenLatched(octokit, ref);
      let forbiddenErr: unknown;
      let postedSupersede = false;
      let resolved = false;
      if (!forbiddenThisThread) {
        if (snap.hasPriorDismissalMarker) {
          if (sequentialFreshness && !(await isFresh())) return false;
          assertMutationAdmittedWith(signal, admitMutation);
          const supersede = await postReopenSupersedeReply(
            octokit,
            ref,
            snap,
            logger,
            strandedCleared?.headSha,
            signal,
            admitMutation,
          );
          if (!supersede.ok) {
            return true;
          }
          if (supersede.posted) {
            postedSupersede = true;
          }
        }
        if (sequentialFreshness && !(await isFresh())) return false;
        assertMutationAdmittedWith(signal, admitMutation);
        try {
          await resolveReviewThread(
            octokit,
            snap.threadId,
            signal,
            admitMutation ? { admitMutation } : undefined,
          );
          sweptCount += 1;
          resolved = true;
          return true;
        } catch (err) {
          if (isSupersededMutationError(err)) throw err;
          if (isResolveForbiddenError(err)) {
            if (viewerFalse) {
              markResolveForbiddenLatched(octokit, ref);
            }
            forbiddenLatchedAtFailure = isResolveForbiddenLatched(octokit, ref);
            forbiddenThisThread = true;
            forbiddenErr = err;
          } else {
            logger.warn(
              "Could not resolve a prior loupe thread",
              buildResolveThreadErrorMeta(snap.threadId, {
                err,
                path: snap.path,
                viewerCanResolve: snap.viewerCanResolve,
                forbiddenLatched: isResolveForbiddenLatched(octokit, ref),
              }),
            );
            return true;
          }
        }
      }
      if (!resolved && forbiddenThisThread) {
        if (postedSupersede) {
          clearedByIndex[index] = snap.threadId;
        }
        if (strandedCleared) {
          if (
            !postedSupersede &&
            (await postStrandedClearedReply(
              octokit,
              ref,
              snap,
              logger,
              strandedCleared.reason,
              strandedCleared.headSha,
              checkActiveRequestChanges,
              signal,
              isFresh,
              admitMutation,
            ))
          ) {
            clearedByIndex[index] = snap.threadId;
            strandedFallbackCount += 1;
            firstStrandedFallbackThreadId ??= snap.threadId;
          }
          if (snap.viewerCanResolve) {
            warnCannotResolveOnce(
              snap.threadId,
              snap.viewerCanResolve,
              snap.path,
              forbiddenErr,
              skippedByLatch,
              forbiddenLatchedAtFailure,
            );
          }
        } else {
          warnCannotResolveOnce(
            snap.threadId,
            snap.viewerCanResolve,
            snap.path,
            forbiddenErr,
            skippedByLatch,
            forbiddenLatchedAtFailure,
          );
        }
      }
      return true;
    } finally {
      if (isDeniedProbe) {
        releaseDeniedProbe?.();
      }
    }
  };
  if (sequentialFreshness || snapshot.threads.length <= 1) {
    for (let i = 0; i < snapshot.threads.length; i += 1) {
      const snap = snapshot.threads[i];
      if (!snap) continue;
      if (!(await processCleanupThread(snap, i, false))) break;
    }
  } else {
    await runWithBoundedConcurrency(
      snapshot.threads,
      THREAD_MUTATION_CONCURRENCY,
      async (snap, index) => {
        await processCleanupThread(snap, index, true);
      },
    );
  }
  for (const id of clearedByIndex) {
    if (id !== undefined) clearedThreadIds.push(id);
  }
  if (strandedCleared && strandedFallbackCount > 0 && !warnedCannotResolve) {
    logger.info(
      "Cannot resolve stranded loupe review threads; marked them cleared instead",
      { count: strandedFallbackCount, thread: firstStrandedFallbackThreadId },
    );
  }
  const n = snapshot.commentIds.length + snapshot.threads.length;
  if (n > 0) logger.debug("Cleaned up prior loupe comments", { count: n });
  return { clearedThreadIds, sweptCount };
}

const SEV_EMOJI: Record<Finding["severity"], string> = {
  blocker: "🔴",
  warning: "🟡",
  nit: "🔵",
};

const SEV_LABEL: Record<Finding["severity"], string> = {
  blocker: "Blocker",
  warning: "Warning",
  nit: "Nit",
};

function codeFence(content: string): string {
  let maxRun = 0;
  for (const match of content.matchAll(/`+/g)) {
    if (match[0].length > maxRun) maxRun = match[0].length;
  }
  return "`".repeat(Math.max(3, maxRun + 1));
}

export function stripLoupeMarkers(text: string): string {
  let prev = text;
  while (true) {
    const next = prev
      .replace(/<!--\s*loupe:[\s\S]*?-->/gi, "")
      .replace(/<!--\s*loupe:/gi, "");
    if (next === prev) return next;
    prev = next;
  }
}

/** Format a GitHub committable suggestion block using a fence wider than any backtick run inside it. */
export function formatSuggestionBlock(suggestion: string): string {
  const fence = codeFence(suggestion);
  return `${fence}suggestion\n${suggestion}\n${fence}`;
}

/** Format a collapsible verified-repro proof block with escaped summary HTML, safe fences, and stripped loupe markers. */
export function formatProofBlock(proof: FindingProof): string {
  const cleanCmd = stripLoupeMarkers(proof.command)
    .replace(/\r?\n/g, " ")
    .trim();
  const cleanOut = stripLoupeMarkers(proof.output).trim();
  if (!cleanCmd || !cleanOut) return "";
  const fence = codeFence(cleanOut);
  return [
    "<details>",
    `<summary>Verified repro (<code>${escapeHtmlText(cleanCmd)}</code>)</summary>`,
    "",
    `${fence}text`,
    cleanOut,
    fence,
    "",
    "</details>",
  ].join("\n");
}

/** Options enabling rich v0.22.0 inline comment rendering (diff link, auto-linked citations, fix tip alert, AI prompt drawer, fid marker). */
export type FormatInlineCommentOptions = {
  readonly ref?: PullRef;
  readonly headSha?: string;
  readonly knownPaths?: readonly string[];
  /** Hidden stable code-context fingerprint marker (never hashes severity, title, or prose body). */
  readonly fp?: string;
  /** Hidden deterministic finding-id marker placed right before the final sha tag for collision-proof URL matching. */
  readonly fid?: string;
  /** Fallback model id used for single-model attribution when `finding.model` and `finding.consensus` are absent. */
  readonly model?: string;
  readonly includeAiPrompt?: boolean;
  readonly formatFixCallout?: boolean;
};

export type ParsedFindingModelMeta = {
  readonly models?: readonly string[];
  readonly verifiedBy?: string;
};

function sanitizeModelMetaToken(token: string): string {
  return token.replace(/[^a-zA-Z0-9._:@/+-]/g, "").replace(/--+/g, "-");
}

function canonicalModelMetaToken(raw: string): string {
  const canonical = normalizeModelId(raw);
  return sanitizeModelMetaToken(canonical);
}

/** Encode canonical flagged model(s) and optional verifier model for a hidden `loupe:model:` comment marker. */
export function encodeModelMeta(
  flaggedModels: readonly string[],
  verifiedBy?: string,
): string {
  const seen = new Set<string>();
  const cleanFlagged: string[] = [];
  for (const raw of flaggedModels) {
    const token = canonicalModelMetaToken(raw);
    if (!token || seen.has(token)) continue;
    seen.add(token);
    cleanFlagged.push(token);
  }
  const cleanVerified = verifiedBy ? canonicalModelMetaToken(verifiedBy) : "";
  const parts: string[] = [];
  if (cleanFlagged.length > 0) {
    parts.push(`flagged=${cleanFlagged.join(",")}`);
  }
  if (cleanVerified) {
    parts.push(`verified=${cleanVerified}`);
  }
  return parts.join(";");
}

/** Build a hidden `<!-- loupe:model:... -->` marker when at least one model is known. */
export function findingModelMarker(
  flaggedModels: readonly string[],
  verifiedBy?: string,
): string | undefined {
  const payload = encodeModelMeta(flaggedModels, verifiedBy);
  return payload ? `<!-- loupe:model:${payload} -->` : undefined;
}

/** Parse the last authentic `<!-- loupe:model:... -->` marker from an inline comment body. */
export function parseFindingModelMarker(
  body: string,
): ParsedFindingModelMeta | undefined {
  const re = /<!--\s*loupe:model:([a-zA-Z0-9._:@/+,;=-]+)\s*-->/g;
  let match: RegExpExecArray | null;
  let lastPayload: string | undefined;
  while ((match = re.exec(body)) !== null) {
    lastPayload = match[1];
  }
  if (!lastPayload) return undefined;

  let models: string[] | undefined;
  let verifiedBy: string | undefined;
  for (const part of lastPayload.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    const val = part.slice(eq + 1).trim();
    if (!val) continue;
    if (key === "flagged") {
      const seen = new Set<string>();
      const list: string[] = [];
      for (const raw of val.split(",")) {
        const cleaned = raw.trim();
        if (!cleaned || seen.has(cleaned)) continue;
        seen.add(cleaned);
        list.push(cleaned);
      }
      if (list.length > 0) models = list;
    } else if (key === "verified") {
      verifiedBy = val;
    }
  }
  if (!models && !verifiedBy) return undefined;
  return {
    ...(models ? { models } : {}),
    ...(verifiedBy ? { verifiedBy } : {}),
  };
}

/** Deterministic hidden finding-id marker used to match posted review comments even when GitHub returns `line: null`. */
export function findingIdMarker(
  finding: Finding,
  reviewerName: string | undefined,
  index: number,
): string {
  const hash = createHash("sha256")
    .update(
      `${reviewerName ?? "default"}\0${finding.path}\0${finding.line}\0${finding.startLine ?? ""}\0${index}\0${finding.title ?? ""}\0${finding.body.slice(0, 200)}`,
    )
    .digest("hex")
    .slice(0, 12);
  return `<!-- loupe:fid:${hash} -->`;
}

/**
 * Promote a clean trailing `**Fix:** ...` paragraph into a native GitHub `[!TIP]` alert
 * so diagnosis and action separate visually. Skips paragraphs containing code fences or
 * blockquotes so markdown structure is never corrupted.
 */
function promoteTrailingFixToTipAlert(body: string): string {
  const paragraphs = body.split(/\r?\n\s*\r?\n/);
  if (paragraphs.length < 2) return body;
  const last = paragraphs[paragraphs.length - 1]?.trim();
  if (!last) return body;
  if (!/^\*\*Fix:\*\*/i.test(last)) return body;
  if (/```|~~~|^>/m.test(last)) return body;
  const quoted = last
    .split(/\r?\n/)
    .map((line) => (line.trim().length > 0 ? `> ${line}` : ">"))
    .join("\n");
  const updated = [...paragraphs.slice(0, -1), `> [!TIP]\n${quoted}`];
  return updated.join("\n\n");
}

export type FormatConsensusBadgeOptions = {
  readonly verifiedBy?: string;
  readonly compact?: boolean;
};

/** Format an ensemble consensus badge for inline subtitles and summary tables. */
export function formatConsensusBadge(
  consensus: FindingConsensus | undefined,
  opts?: FormatConsensusBadgeOptions,
): string | undefined {
  if (!consensus) return undefined;
  const agreed = consensus.agreedModels.length;
  const total = consensus.panelModels.length;
  const models = formatModelList(consensus.agreedModels);
  const compact = opts?.compact === true;
  const cleanVerifier = opts?.verifiedBy
    ? formatModelDisplay(opts.verifiedBy)
    : "";

  if (compact) {
    if (consensus.verifiedMinority === true) {
      if (total >= 2 && agreed > 0) {
        return models.length > 0
          ? `🔎 ${agreed}/${total} (${models.join(", ")})`
          : `🔎 ${agreed}/${total} · verified`;
      }
      return "🔎 verified";
    }
    if (agreed >= 2 && total >= 2) {
      return `🤝 ${agreed}/${total}`;
    }
    return undefined;
  }

  const modelsFormatted =
    models.length > 0 ? models.map((m) => `\`${m}\``).join(", ") : "";
  const verifiedText = cleanVerifier
    ? `verified by \`${cleanVerifier}\``
    : "verified";

  if (consensus.verifiedMinority === true) {
    if (total >= 2 && agreed > 0) {
      return modelsFormatted
        ? `🔎 ${agreed}/${total} (${modelsFormatted}) · ${verifiedText}`
        : `🔎 ${agreed}/${total} · ${verifiedText}`;
    }
    return modelsFormatted
      ? `🔎 (${modelsFormatted}) · ${verifiedText}`
      : `🔎 ${verifiedText}`;
  }
  if (agreed >= 2 && total >= 2) {
    const base = modelsFormatted
      ? `🤝 ${agreed}/${total} (${modelsFormatted})`
      : `🤝 ${agreed}/${total}`;
    return cleanVerifier ? `${base} · ${verifiedText}` : base;
  }
  return undefined;
}

/** Format an inline PR review comment with a scannable title, severity badge, optional diff link, auto-linked citations, suggestion, proof, and AI prompt drawer. */
export function formatInlineComment(
  finding: Finding,
  reviewerName: string | undefined,
  tag: string,
  opts?: FormatInlineCommentOptions,
): string {
  const emoji = SEV_EMOJI[finding.severity];
  const label = SEV_LABEL[finding.severity];
  const reviewerChip = reviewerName ? ` · \`${reviewerName}\`` : "";
  const consensusBadge = formatConsensusBadge(finding.consensus, {
    ...(finding.verifiedBy !== undefined
      ? { verifiedBy: finding.verifiedBy }
      : {}),
  });
  const singleModel = finding.model ?? opts?.model;
  let consensusChip = "";
  if (consensusBadge) {
    consensusChip = ` · ${consensusBadge}`;
  } else {
    const attrParts: string[] = [];
    const cleanSingleModel = singleModel ? formatModelDisplay(singleModel) : "";
    if (cleanSingleModel) attrParts.push(`\`${cleanSingleModel}\``);
    const cleanVerifier = finding.verifiedBy
      ? formatModelDisplay(finding.verifiedBy)
      : "";
    if (cleanVerifier) attrParts.push(`verified by \`${cleanVerifier}\``);
    if (attrParts.length > 0) {
      consensusChip = ` · ${attrParts.join(" · ")}`;
    }
  }
  const flaggedModels =
    finding.consensus && finding.consensus.agreedModels.length > 0
      ? finding.consensus.agreedModels
      : singleModel
        ? [singleModel]
        : [];
  const modelMarker = findingModelMarker(flaggedModels, finding.verifiedBy);
  const rawBody = finding.body.trim();

  let renderedBody = rawBody;
  let referencedCodeBlock = "";
  if (
    opts?.ref &&
    opts.headSha &&
    opts.knownPaths &&
    opts.knownPaths.length > 0
  ) {
    const enriched = enrichMarkdownCitations(rawBody, {
      owner: opts.ref.owner,
      repo: opts.ref.repo,
      headSha: opts.headSha,
      knownPaths: opts.knownPaths,
      currentPath: finding.path,
    });
    renderedBody = enriched.markdown;
    const drawers = formatReferencedCodeDrawers(enriched.crossFilePermalinks);
    if (drawers) referencedCodeBlock = `\n\n${drawers}`;
  }

  // Never wrap committable suggestion blocks inside blockquotes/alerts (GitHub disables the Commit button inside quotes).
  if (
    opts &&
    opts.formatFixCallout !== false &&
    finding.suggestion === undefined
  ) {
    renderedBody = promoteTrailingFixToTipAlert(renderedBody);
  }

  const suggestionBlock =
    finding.suggestion !== undefined
      ? `\n\n${formatSuggestionBlock(finding.suggestion)}`
      : "";
  const formattedProof =
    finding.proof !== undefined ? formatProofBlock(finding.proof) : "";
  const proofBlock = formattedProof ? `\n\n${formattedProof}` : "";
  const aiPromptBlock =
    opts?.includeAiPrompt === true
      ? `\n\n${formatAiAgentPromptDrawer({
          severity: finding.severity,
          path: finding.path,
          line: finding.line,
          ...(finding.startLine !== undefined
            ? { startLine: finding.startLine }
            : {}),
          ...(finding.title !== undefined ? { title: finding.title } : {}),
          body: rawBody,
          ...(finding.proof !== undefined ? { proof: finding.proof } : {}),
          ...(reviewerName !== undefined ? { reviewerName } : {}),
        })}`
      : "";
  const diffLink = opts?.ref
    ? ` · [View in diff](${diffAnchorUrl(opts.ref, finding.path, finding.line)})`
    : "";

  const cleanTitle = finding.title
    ? truncateCleanly(finding.title.replace(/\r?\n/g, " ").trim(), 500)
    : undefined;
  const fullHeader = cleanTitle
    ? `#### ${emoji} ${cleanTitle}\n<sub>**${label}**${reviewerChip}${consensusChip}${diffLink}</sub>`
    : `${emoji} **${label}**${reviewerChip}${consensusChip}`;
  const minimalHeader = `${emoji} **${label}**`;
  const fpLine = opts?.fp
    ? `${opts.fp.startsWith("<!--") ? opts.fp : findingFingerprintMarker(opts.fp)}\n`
    : "";
  const modelLine = modelMarker ? `${modelMarker}\n` : "";
  const footer = `\n\n${fpLine}${modelLine}${opts?.fid ? `${opts.fid}\n` : ""}${tag}`;

  const assembleWithHeader = (
    headerPart: string,
    bodyPart: string,
    suggestionPart: string,
    refCodePart: string,
    proofPart: string,
    aiPromptPart: string,
  ): string =>
    `${headerPart}\n\n${bodyPart}${suggestionPart}${refCodePart}${proofPart}${aiPromptPart}${footer}`;

  const assemble = (
    bodyPart: string,
    suggestionPart: string,
    refCodePart: string,
    proofPart: string,
    aiPromptPart: string,
  ): string =>
    assembleWithHeader(
      fullHeader,
      bodyPart,
      suggestionPart,
      refCodePart,
      proofPart,
      aiPromptPart,
    );

  // Enforce GitHub's 65,536-char comment limit gracefully: shed optional drawers
  // first, then citation expansion, then suggestion if it cannot fit intact, and
  // finally truncate prose while keeping markers intact.
  const MAX_INLINE_COMMENT_CHARS = 65_000;
  let candidate = assemble(
    renderedBody,
    suggestionBlock,
    referencedCodeBlock,
    proofBlock,
    aiPromptBlock,
  );
  if (candidate.length <= MAX_INLINE_COMMENT_CHARS) return candidate;

  candidate = assemble(
    renderedBody,
    suggestionBlock,
    referencedCodeBlock,
    proofBlock,
    "",
  );
  if (candidate.length <= MAX_INLINE_COMMENT_CHARS) return candidate;

  candidate = assemble(renderedBody, suggestionBlock, "", proofBlock, "");
  if (candidate.length <= MAX_INLINE_COMMENT_CHARS) return candidate;

  candidate = assemble(renderedBody, suggestionBlock, "", "", "");
  if (candidate.length <= MAX_INLINE_COMMENT_CHARS) return candidate;

  // Revert citation enrichment in case a repetitive body expanded past the limit.
  const plainBody =
    opts && opts.formatFixCallout !== false && finding.suggestion === undefined
      ? promoteTrailingFixToTipAlert(rawBody)
      : rawBody;
  candidate = assemble(plainBody, suggestionBlock, "", "", "");
  if (candidate.length <= MAX_INLINE_COMMENT_CHARS) return candidate;

  // Drop suggestion rather than cutting inside a suggestion fence.
  candidate = assemble(plainBody, "", "", "", "");
  if (candidate.length <= MAX_INLINE_COMMENT_CHARS) return candidate;

  const suffix = "\n\n_(truncated to fit GitHub comment limit)_";
  const activeHeader =
    fullHeader.length + 2 + suffix.length + footer.length <=
    MAX_INLINE_COMMENT_CHARS
      ? fullHeader
      : minimalHeader;
  const overhead = activeHeader.length + 2 + suffix.length + footer.length;
  const maxBodyLen = Math.max(0, MAX_INLINE_COMMENT_CHARS - overhead);
  const truncated = assembleWithHeader(
    activeHeader,
    maxBodyLen > 0
      ? `${rawBody.slice(0, maxBodyLen).trimEnd()}${suffix}`
      : suffix.trimStart(),
    "",
    "",
    "",
    "",
  );
  if (truncated.length <= MAX_INLINE_COMMENT_CHARS) return truncated;
  return `${minimalHeader}\n\n_(truncated)_${footer}`.slice(
    -MAX_INLINE_COMMENT_CHARS,
  );
}

/**
 * How the run went, beyond the findings themselves. Rendered into the summary
 * so a degraded review (fallback, unverified, lossy parse) is visible on the PR
 * instead of only in the Actions log.
 */
export type ReviewDiagnostics = {
  /** How the review was produced: with tools, one-shot by design, or one-shot because the agentic run failed. */
  readonly mode: "agentic" | "headless" | "fallback";
  /** passed = complete valid verdicts applied; skipped = nothing to verify or verify off. */
  readonly verify: "passed" | "skipped" | "invalid" | "failed";
  /** unknown = history lookup or compare failed (or the PR file list was truncated), so a full review ran without cleanup. */
  readonly incremental: "full" | "delta" | "unknown";
  /** True when the PR changed-file list was truncated, so files beyond the cap were not reviewed. */
  readonly filesTruncated?: boolean;
  readonly malformedDropped: {
    readonly findings: number;
    readonly concerns: number;
  };
  /** Findings anchored outside the reassessed files on an incremental run. */
  readonly outOfScopeDropped: number;
  /** Inline findings removed by the noise profile. */
  readonly profileDropped: number;
  /** Inline findings the verification pass judged not real. */
  readonly verifyDropped: number;
  /** Present when the opt-in type-check command ran and its output was attached
   * to the review as ground truth. */
  readonly typeCheck?: "ran";
  /** Inline findings suppressed because a human already resolved the same
   * finding on this PR. Loupe does not re-raise what someone dismissed/fixed. */
  readonly dismissedDropped: number;
  /** Inline findings suppressed as duplicates of a finding another reviewer owns. */
  readonly crossReviewerDropped: number;
  /** Verified minority findings merged into an existing inline finding instead of duplicated. */
  readonly minorityDeduped?: number;
  /** Off-diff notes actually published under "Other notes". */
  readonly offDiff: number;
  /** Inline findings demoted to the summary by the comment cap. */
  readonly cappedDropped: number;
  /** Schema-rejected findings kept as notes instead of dropped. */
  readonly salvagedFindings: number;
  /**
   * Ensemble models that failed and were dropped from the merge so the
   * surviving legs' findings still post. Empty (and undefined semantically)
   * for a non-ensemble or fully-successful run; names the failed model ids
   * otherwise, so the summary can flag the review as degraded.
   */
  readonly degradedLegs: readonly string[];
  /**
   * Surviving ensemble models whose agentic run failed and fell back to a
   * one-shot diff-only pass. Omitted or empty when all surviving legs stayed
   * in their configured mode.
   */
  readonly fallbackLegs?: readonly string[];
  /** Number of primary review shards executed when automatic file sharding split a large PR. */
  readonly shardCount?: number;
  /** Focus files covered by zero surviving primary legs (triggers degraded state and protects prior threads). */
  readonly uncoveredFiles?: number;
  /** Number of delta files skipped via rebase-immune `git patch-id --stable` matching (`patchIdSkip: "on"`). */
  readonly patchIdSkipped?: number;
  /** Number of delta files that would have been skipped in `patchIdSkip: "shadow"` mode. */
  readonly patchIdShadowWouldSkip?: number;
  /** Ensemble or single-model legs that hit a forced max-turns wrap-up without an inlined diff (degrades coverage). */
  readonly truncatedLegs?: readonly string[];
  /** Count of active focus files not cleanly covered by all legs on a turn-capped run. */
  readonly truncatedFiles?: number;
  /** Number of per-leg shard executions that failed after retry (even when a sibling ensemble leg still covered those files). */
  readonly failedShards?: number;
  /** True when the incremental checkpoint advanced after repeated turn-capped runs on the same baseline. */
  readonly truncatedCheckpointAdvanced?: boolean;
  /** Optional wall-clock runtime of this reviewer in milliseconds. */
  readonly durationMs?: number;
  /** Primary model id for single-model reviews. */
  readonly model?: string;
  /** Primary harness name for single-model reviews. */
  readonly harness?: string;
  /** Panel model/voter ids for ensemble reviews. */
  readonly panelModels?: readonly string[];
  /** Verifier model id when cross-model verification ran (first verifier when multiple ran). */
  readonly verifyModel?: string;
  /** All distinct verifier model ids used across majority and minority verification. */
  readonly verifyModels?: readonly string[];
  /** Verifier harness name when cross-model verification ran (first harness when multiple ran). */
  readonly verifyHarness?: string;
  /** All distinct verifier harness names used across majority and minority verification. */
  readonly verifyHarnesses?: readonly string[];
  /** Optional token, cache, and cost usage metadata. */
  readonly usage?: {
    readonly inputTokens?: number;
    readonly outputTokens?: number;
    readonly cacheReadTokens?: number;
    readonly cacheWriteTokens?: number;
    readonly costUsd?: number;
  };
};

function formatDurationCompact(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0ms";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const mins = Math.floor(ms / 60_000);
  const secs = Math.round((ms % 60_000) / 1000);
  return secs === 60 ? `${mins + 1}m 0s` : `${mins}m ${secs}s`;
}

function formatTokenCount(count: number): string {
  if (!Number.isFinite(count) || count < 0) return "0";
  if (count < 1000) return String(Math.round(count));
  if (count < 1_000_000) return `${(count / 1000).toFixed(1)}k`;
  return `${(count / 1_000_000).toFixed(2)}M`;
}

function formatRunMetrics(d: ReviewDiagnostics): string | undefined {
  const parts: string[] = [];
  if (d.durationMs !== undefined) {
    parts.push(formatDurationCompact(d.durationMs));
  }
  if (d.usage) {
    const tokenParts: string[] = [];
    if (d.usage.inputTokens !== undefined) {
      tokenParts.push(`${formatTokenCount(d.usage.inputTokens)} in`);
    }
    if (d.usage.outputTokens !== undefined) {
      tokenParts.push(`${formatTokenCount(d.usage.outputTokens)} out`);
    }
    if (d.usage.cacheReadTokens !== undefined && d.usage.cacheReadTokens > 0) {
      tokenParts.push(
        `${formatTokenCount(d.usage.cacheReadTokens)} cache read`,
      );
    }
    if (
      d.usage.cacheWriteTokens !== undefined &&
      d.usage.cacheWriteTokens > 0
    ) {
      tokenParts.push(
        `${formatTokenCount(d.usage.cacheWriteTokens)} cache write`,
      );
    }
    if (tokenParts.length > 0) parts.push(tokenParts.join(" / "));
  }
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

/** True when the run lost or skipped something the reader should know about. */
export function isDegraded(d: ReviewDiagnostics): boolean {
  return (
    d.mode === "fallback" ||
    d.verify === "invalid" ||
    d.verify === "failed" ||
    d.incremental === "unknown" ||
    d.malformedDropped.findings + d.malformedDropped.concerns > 0 ||
    d.salvagedFindings > 0 ||
    d.degradedLegs.length > 0 ||
    (d.fallbackLegs?.length ?? 0) > 0 ||
    (d.truncatedLegs?.length ?? 0) > 0 ||
    (d.uncoveredFiles ?? 0) > 0
  );
}

/**
 * Default cap on consecutive turn-capped (`truncatedLegs`-only) runs stuck on
 * the same incremental baseline before advancing `sha=` to `headSha` (while
 * still marking the run degraded). Attempt 1 holds the baseline so transient
 * turn-caps get one full retry; attempt 2 advances the checkpoint so follow-up
 * pushes only review new changes instead of looping forever on the full diff.
 */
export const DEFAULT_MAX_TRUNCATED_CHECKPOINT_ATTEMPTS = 2;

/**
 * True when turn-cap wrap-up (`truncatedLegs`) is the ONLY reason the run is
 * degraded (no crashed legs, no uncovered files, no fallback mode, no verify
 * failure, no malformed/salvaged drops, and known incremental history).
 */
export function isTruncatedOnlyDegraded(d: ReviewDiagnostics): boolean {
  return (
    (d.truncatedLegs?.length ?? 0) > 0 &&
    d.mode !== "fallback" &&
    d.verify !== "invalid" &&
    d.verify !== "failed" &&
    d.incremental !== "unknown" &&
    d.malformedDropped.findings + d.malformedDropped.concerns === 0 &&
    d.salvagedFindings === 0 &&
    d.degradedLegs.length === 0 &&
    (d.fallbackLegs?.length ?? 0) === 0 &&
    (d.uncoveredFiles ?? 0) === 0 &&
    (d.failedShards ?? 0) === 0
  );
}

/**
 * True when soft coverage degradation (`truncatedLegs`, `fallbackLegs`, or
 * full-coverage headless `mode === "fallback"`) is the ONLY reason the run is
 * degraded (no crashed legs, no uncovered files, no failed shards, no verify
 * failure, no malformed/salvaged drops, and known incremental history).
 * Eligible for the bounded 2-attempt checkpoint advancement cap so repeated
 * turn-caps or diff-only fallbacks cannot loop infinitely on the full diff.
 */
export function isBoundedRecoverableDegraded(d: ReviewDiagnostics): boolean {
  const hasSoftCoverageDegradation =
    (d.truncatedLegs?.length ?? 0) > 0 ||
    (d.fallbackLegs?.length ?? 0) > 0 ||
    d.mode === "fallback";
  return (
    hasSoftCoverageDegradation &&
    d.verify !== "invalid" &&
    d.verify !== "failed" &&
    d.incremental !== "unknown" &&
    d.malformedDropped.findings + d.malformedDropped.concerns === 0 &&
    d.salvagedFindings === 0 &&
    d.degradedLegs.length === 0 &&
    (d.uncoveredFiles ?? 0) === 0 &&
    (d.failedShards ?? 0) === 0
  );
}

export type TruncatedCheckpointDecision = {
  /** Advance `sha=` to `headSha` on the degraded marker to break stuck-baseline replay loops. */
  readonly advanceCheckpoint: boolean;
  /** Next consecutive recoverable-degraded streak persisted on the summary row (0 when clean, hard-degraded, or just advanced). */
  readonly nextTruncatedStreak: number;
};

/**
 * Pure state-machine transition deciding whether a soft-degraded
 * (`truncatedLegs` / `fallbackLegs` / full-coverage `fallback`) run holds its
 * prior baseline for retry or advances `sha=` to `headSha` to bound
 * consecutive stuck-baseline replays.
 */
export function resolveTruncatedCheckpointDecision(input: {
  readonly diagnostics: ReviewDiagnostics;
  readonly priorTruncatedStreak: number;
  readonly maxAttempts?: number;
  /** Ad-hoc scope-filtered runs (e.g. CLI `--dir`) must not consume, increment, reset, or advance the reviewer-wide baseline. */
  readonly scopeFiltered?: boolean;
}): TruncatedCheckpointDecision {
  const prior =
    Number.isFinite(input.priorTruncatedStreak) &&
    input.priorTruncatedStreak > 0
      ? Math.floor(input.priorTruncatedStreak)
      : 0;
  if (input.scopeFiltered) {
    return { advanceCheckpoint: false, nextTruncatedStreak: prior };
  }
  if (!isBoundedRecoverableDegraded(input.diagnostics)) {
    return { advanceCheckpoint: false, nextTruncatedStreak: 0 };
  }
  const cap = Math.max(
    1,
    Math.floor(input.maxAttempts ?? DEFAULT_MAX_TRUNCATED_CHECKPOINT_ATTEMPTS),
  );
  const next = prior + 1;
  if (next >= cap) {
    return { advanceCheckpoint: true, nextTruncatedStreak: 0 };
  }
  return { advanceCheckpoint: false, nextTruncatedStreak: next };
}

function filteredDiagnosticItems(d: ReviewDiagnostics): string[] {
  const items: string[] = [];
  if (d.malformedDropped.findings > 0) {
    items.push(`${d.malformedDropped.findings} malformed finding(s)`);
  }
  if (d.malformedDropped.concerns > 0) {
    items.push(`${d.malformedDropped.concerns} malformed concern(s)`);
  }
  if (d.outOfScopeDropped > 0) {
    items.push(`${d.outOfScopeDropped} out of scope`);
  }
  if (d.profileDropped > 0) {
    items.push(`${d.profileDropped} below profile`);
  }
  if (d.verifyDropped > 0) {
    items.push(`${d.verifyDropped} rejected by verification`);
  }
  if (d.dismissedDropped > 0) {
    items.push(`${d.dismissedDropped} already resolved by a human`);
  }
  if (d.cappedDropped > 0) {
    items.push(`${d.cappedDropped} demoted by the comment cap`);
  }
  if (d.crossReviewerDropped > 0) {
    items.push(`${d.crossReviewerDropped} duplicate of another reviewer`);
  }
  return items;
}

function formatDiagnosticsModelSummary(
  d: ReviewDiagnostics,
): string | undefined {
  let primary = "";
  if (d.panelModels && d.panelModels.length > 0) {
    const models = formatModelList(d.panelModels);
    if (models.length >= 2) {
      primary = models.map((m) => `\`${m}\``).join(" + ");
    } else if (models.length === 1 && models[0]) {
      primary = d.harness
        ? `\`${models[0]}\` (\`${d.harness}\`)`
        : `\`${models[0]}\``;
    }
  } else if (d.model) {
    const m = formatModelDisplay(d.model);
    if (m) {
      primary = d.harness ? `\`${m}\` (\`${d.harness}\`)` : `\`${m}\``;
    }
  }
  if (!primary) return undefined;
  if (d.verify !== "skipped") {
    const rawVerifiers =
      d.verifyModels && d.verifyModels.length > 0
        ? d.verifyModels
        : d.verifyModel
          ? [d.verifyModel]
          : [];
    const verifiers = formatModelList(rawVerifiers);
    if (verifiers.length === 1 && verifiers[0]) {
      return `${primary} · verifier: \`${verifiers[0]}\``;
    }
    if (verifiers.length > 1) {
      return `${primary} · verifiers: ${verifiers.map((v) => `\`${v}\``).join(", ")}`;
    }
  }
  return primary;
}

export function renderDiagnostics(
  d: ReviewDiagnostics,
  checked: readonly string[] = [],
): string {
  const rows: string[] = [];
  const modelSummary = formatDiagnosticsModelSummary(d);
  if (modelSummary) {
    rows.push(`- **Model:** ${modelSummary}`);
  }
  rows.push(
    `- **Mode:** ${
      d.mode === "fallback" ? "headless fallback (agentic run failed)" : d.mode
    }`,
    `- **Verification:** ${d.verify}${d.typeCheck === "ran" ? " (+ type-check ground truth)" : ""}`,
    `- **Scope:** ${d.incremental}${d.incremental === "unknown" ? (d.filesTruncated ? " (PR file list truncated; prior comments kept)" : " (history lookup failed; prior comments kept)") : ""}`,
  );
  const filtered = filteredDiagnosticItems(d);
  if (filtered.length > 0) {
    rows.push(`- **Filtered:** ${filtered.join(", ")}`);
  }
  if (d.offDiff > 0 || d.salvagedFindings > 0) {
    rows.push(
      `- **Off-diff notes:** ${d.offDiff}${
        d.salvagedFindings > 0
          ? ` (${d.salvagedFindings} salvaged from malformed finding(s))`
          : ""
      }`,
    );
  }
  // Surface an ensemble row when any leg failed or fell back to diff-only.
  const ensembleDegradedParts: string[] = [];
  if (d.degradedLegs.length > 0) {
    const cleanDegraded = formatEnsembleLegIds(d.degradedLegs);
    ensembleDegradedParts.push(
      `${d.degradedLegs.length} model(s) failed and dropped: ${cleanDegraded.join(", ")}`,
    );
  }
  if (d.fallbackLegs && d.fallbackLegs.length > 0) {
    const cleanFallback = formatEnsembleLegIds(d.fallbackLegs);
    ensembleDegradedParts.push(
      `${d.fallbackLegs.length} model(s) fell back to diff-only: ${cleanFallback.join(", ")}`,
    );
  }
  if (ensembleDegradedParts.length > 0) {
    rows.push(
      `- **Ensemble:** ⚠️ degraded (${ensembleDegradedParts.join("; ")})`,
    );
  }
  if ((d.shardCount ?? 0) > 1) {
    rows.push(
      `- **Shards:** ${d.shardCount}${
        (d.uncoveredFiles ?? 0) > 0
          ? ` (⚠️ ${d.uncoveredFiles} uncovered file(s))`
          : ""
      }`,
    );
  } else if ((d.uncoveredFiles ?? 0) > 0) {
    rows.push(`- **Coverage:** ⚠️ ${d.uncoveredFiles} uncovered file(s)`);
  }
  if (d.truncatedLegs && d.truncatedLegs.length > 0) {
    const cleanTruncated = formatEnsembleLegIds(d.truncatedLegs);
    const incompleteFilesNote =
      (d.truncatedFiles ?? 0) > 0
        ? `; ${d.truncatedFiles} incomplete file(s)`
        : "";
    const checkpointNote = d.truncatedCheckpointAdvanced
      ? "; checkpoint advanced after repeated turn-capped runs so subsequent pushes only review new changes (run `@loupe review` for a full re-review)"
      : "";
    rows.push(
      `- **Turn-capped:** ${cleanTruncated.join(", ")} (hit max-turns wrap-up${incompleteFilesNote}${checkpointNote})`,
    );
  } else if (d.truncatedCheckpointAdvanced) {
    rows.push(
      "- **Checkpoint:** advanced after repeated degraded fallback runs so subsequent pushes only review new changes (run `@loupe review` for a full re-review)",
    );
  }
  const metrics = formatRunMetrics(d);
  if (metrics) {
    rows.push(`- **Runtime:** ${metrics}`);
  }
  const sections: string[] = [];
  if (checked.length > 0) {
    sections.push(
      `**Checked**\n${checked.map((c) => `- ${c.replace(/\s+/g, " ").trim()}`).join("\n")}`,
    );
  }
  sections.push(rows.join("\n"));
  const label =
    checked.length > 0
      ? `Run details · ${checked.length} check${checked.length === 1 ? "" : "s"}`
      : "Run details";
  return `<details><summary>${label}</summary>\n\n${sections.join("\n\n")}\n\n</details>`;
}

function formatEnsembleLegIds(ids: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of ids) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const { suffix } = splitModelVoterSuffix(trimmed);
    const display = formatModelDisplay(trimmed) || trimmed;
    out.push(`${display}${suffix}`);
  }
  return out;
}

function renderCheckedDetails(checked: readonly string[]): string {
  return `<details><summary>Checked (${checked.length})</summary>\n\n${checked.map((c) => `- ${c.replace(/\s+/g, " ").trim()}`).join("\n")}\n\n</details>`;
}

function renderCompactMetaLine(
  d: ReviewDiagnostics | undefined,
  commitLink: string,
): string {
  const bits: string[] = [];
  if (d) {
    const modelSummary = formatDiagnosticsModelSummary(d);
    if (modelSummary) bits.push(`Model: ${modelSummary}`);
    bits.push(`Mode: ${d.mode === "fallback" ? "headless fallback" : d.mode}`);
    bits.push(
      `Verification: ${d.verify}${d.typeCheck === "ran" ? " (+ type-check)" : ""}`,
    );
    bits.push(`Scope: ${d.incremental}`);
    const filtered = filteredDiagnosticItems(d);
    if (filtered.length > 0) bits.push(`Filtered: ${filtered.join(", ")}`);
    const metrics = formatRunMetrics(d);
    if (metrics) bits.push(`Runtime: ${metrics}`);
  }
  bits.push(`Commit: ${commitLink}`);
  return `<sub>${bits.join(" · ")}</sub>`;
}

export type SeverityCounts = {
  readonly blockers: number;
  readonly warnings: number;
  readonly nits: number;
};

export function countSeverities(
  inline: readonly Finding[],
  review: Pick<ReviewOutput, "concerns">,
  overflow: readonly Finding[] = [],
  extraFindings: readonly Finding[] = [],
): SeverityCounts {
  const all = [...inline, ...overflow, ...extraFindings, ...review.concerns];
  let blockers = 0;
  let warnings = 0;
  let nits = 0;
  for (const item of all) {
    if (item.severity === "blocker") blockers++;
    else if (item.severity === "warning") warnings++;
    else nits++;
  }
  return { blockers, warnings, nits };
}

/**
 * Synthesize an accurate post-filter summary sentence when all candidate
 * findings were cleared by verification, cross-reviewer deduplication, human
 * dismissal, noise-profile filtering, or incremental scope filtering. Prevents
 * a "✅ No issues" verdict from sitting next to a stale pre-filter bug summary.
 */
export function synthesizeFilteredCleanSummary(
  d: ReviewDiagnostics | undefined,
): string | undefined {
  if (!d) return undefined;
  const reasons: string[] = [];
  let total = 0;
  if (d.verifyDropped > 0) {
    total += d.verifyDropped;
    reasons.push(`${d.verifyDropped} rejected by verification`);
  }
  if (d.crossReviewerDropped > 0) {
    total += d.crossReviewerDropped;
    reasons.push(
      `${d.crossReviewerDropped} duplicate${d.crossReviewerDropped === 1 ? "" : "s"} covered by another reviewer`,
    );
  }
  if (d.dismissedDropped > 0) {
    total += d.dismissedDropped;
    reasons.push(`${d.dismissedDropped} already resolved by a human`);
  }
  if (d.profileDropped > 0) {
    total += d.profileDropped;
    reasons.push(`${d.profileDropped} below noise profile`);
  }
  if (d.outOfScopeDropped > 0) {
    total += d.outOfScopeDropped;
    reasons.push(`${d.outOfScopeDropped} outside incremental scope`);
  }
  if (total === 0) return undefined;
  if (reasons.length === 1 && reasons[0]) {
    return `No remaining issues (${reasons[0]}).`;
  }
  return `No remaining issues (${total} filtered: ${reasons.join(", ")}).`;
}

/** Concise verdict string across inline findings, overflow, 422-demoted findings, and PR-level concerns. */
function verdictLabel(
  inline: readonly Finding[],
  review: ReviewOutput,
  degraded: boolean,
  overflow: readonly Finding[] = [],
  demotedBy422: readonly Finding[] = [],
): string {
  const { blockers, warnings, nits } = countSeverities(
    inline,
    review,
    overflow,
    demotedBy422,
  );
  const bits: string[] = [];
  if (blockers) bits.push(`🔴 ${blockers}`);
  if (warnings) bits.push(`🟡 ${warnings}`);
  if (nits) bits.push(`🔵 ${nits}`);
  if (bits.length === 0) bits.push("✅ No issues");
  if (degraded) bits.push("⚠️ degraded run");
  return bits.join(" · ");
}

function scopeLabel(fileCount: number): string {
  return `${fileCount} file${fileCount === 1 ? "" : "s"}`;
}

/** One-line severity tally + file count across inline findings + PR-level concerns. */
function statLine(
  inline: readonly Finding[],
  review: ReviewOutput,
  fileCount: number,
  degraded: boolean,
  overflow: readonly Finding[] = [],
  demotedBy422: readonly Finding[] = [],
): string {
  return `${verdictLabel(inline, review, degraded, overflow, demotedBy422)} · ${scopeLabel(fileCount)}`;
}

function pluralize(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

function truncateCleanly(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const slice = text.slice(0, maxChars);
  const lastSpace = slice.lastIndexOf(" ");
  let truncated = (
    lastSpace >= Math.floor(maxChars * 0.55) ? slice.slice(0, lastSpace) : slice
  )
    .replace(/[,;:([\s]+$/, "")
    .trimEnd();
  // Never leave an unclosed inline code span in a summary line or table cell.
  const backtickCount = (truncated.match(/`/g) ?? []).length;
  if (backtickCount % 2 === 1) {
    const lastTick = truncated.lastIndexOf("`");
    if (lastTick > 0) truncated = truncated.slice(0, lastTick).trimEnd();
  }
  return `${truncated}…`;
}

const FINDING_LEAD_MAX_CHARS = 140;
const SUMMARY_TAKEAWAY_MAX_CHARS = 115;

/** Extract a scannable single-line lead from a Markdown finding body. */
function findingLead(body: string): string {
  const withoutCode = body.replace(/```[\s\S]*?```/g, " ");
  const firstPara =
    withoutCode
      .split(/\r?\n\s*\r?\n/)
      .map((p) => p.replace(/\s+/g, " ").trim())
      .find(Boolean) ?? body.replace(/\s+/g, " ").trim();
  const cleaned = firstPara.replace(/^(?:#{1,6}\s+|[-*+]\s+|>\s+)/, "").trim();
  return truncateCleanly(cleaned, FINDING_LEAD_MAX_CHARS);
}

/** Extract a crisp 1-line takeaway from a reviewer summary for the overview table. */
export function summaryTakeaway(summary: string): string | undefined {
  let withoutCode = summary.replace(/```[\s\S]*?```/g, " ");
  const innerDetailsRe =
    /<details\b[^>]*>(?:(?!<details\b)[\s\S])*?<\/details>/gi;
  for (let i = 0; i < 8; i++) {
    const next = withoutCode.replace(innerDetailsRe, " ");
    if (next === withoutCode) break;
    withoutCode = next;
  }
  const firstLine = withoutCode
    .split(/\r?\n/)
    .map((line) => line.replace(/^(?:#{1,6}\s+|[-*+]\s+|>\s+)/, "").trim())
    .find(Boolean);
  if (!firstLine) return undefined;
  const collapsed = firstLine.replace(/\s+/g, " ").trim();
  if (!collapsed) return undefined;
  // Prefer the first sentence when it fits comfortably; fall back to a clean truncation.
  const sentence = collapsed.match(/^(.+?[.!?])(?:\s|$)/);
  if (sentence?.[1] && sentence[1].length <= SUMMARY_TAKEAWAY_MAX_CHARS) {
    const backticks = (sentence[1].match(/`/g) ?? []).length;
    if (backticks % 2 === 0) return sentence[1];
  }
  return truncateCleanly(collapsed, SUMMARY_TAKEAWAY_MAX_CHARS);
}

function encodeRepoPath(path: string): string {
  return path
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function blobLineUrl(
  ref: PullRef,
  headSha: string,
  path: string,
  line?: number,
): string {
  const base = `https://github.com/${ref.owner}/${ref.repo}/blob/${headSha}/${encodeRepoPath(path)}`;
  return line === undefined ? base : `${base}#L${line}`;
}

/** GitHub PR Files Changed right-side diff anchor (`pull/<N>/files#diff-<sha256(path)>R<line>`). */
export function diffAnchorUrl(
  ref: PullRef,
  path: string,
  line: number,
): string {
  const digest = createHash("sha256").update(path).digest("hex");
  return `https://github.com/${ref.owner}/${ref.repo}/pull/${ref.pull_number}/files#diff-${digest}R${line}`;
}

/** Count non-overlapping committable suggestions that GitHub allows applying in a single batch. */
export function countBatchableSuggestions(
  findings: readonly {
    readonly path: string;
    readonly line: number;
    readonly startLine?: number;
    readonly suggestion?: string;
  }[],
): number {
  const byPath = new Map<
    string,
    Array<{ readonly start: number; readonly end: number }>
  >();
  for (const f of findings) {
    if (f.suggestion === undefined) continue;
    const start =
      f.startLine !== undefined && f.startLine < f.line ? f.startLine : f.line;
    const list = byPath.get(f.path) ?? [];
    list.push({ start, end: f.line });
    byPath.set(f.path, list);
  }
  let count = 0;
  for (const ranges of byPath.values()) {
    ranges.sort((a, b) => a.end - b.end || a.start - b.start);
    let lastEnd = 0;
    for (const r of ranges) {
      if (r.start > lastEnd) {
        count++;
        lastEnd = r.end;
      }
    }
  }
  return count;
}

/**
 * Compute short, readable display paths (starting at `parent/file`, expanding
 * only when two distinct paths in the same table collide).
 */
export function compactPathLabels(
  paths: readonly string[],
): Map<string, string> {
  const unique = [...new Set(paths)];
  const depth = new Map<string, number>();
  for (const p of unique) depth.set(p, 2);

  const labelFor = (p: string, d: number): string => {
    const parts = p.split("/");
    return parts.length <= d ? p : parts.slice(-d).join("/");
  };

  for (;;) {
    const buckets = new Map<string, string[]>();
    for (const p of unique) {
      const label = labelFor(p, depth.get(p) ?? 2);
      const list = buckets.get(label);
      if (list) list.push(p);
      else buckets.set(label, [p]);
    }
    let expanded = false;
    for (const colliding of buckets.values()) {
      if (colliding.length < 2) continue;
      for (const p of colliding) {
        const cur = depth.get(p) ?? 2;
        if (cur < p.split("/").length) {
          depth.set(p, cur + 1);
          expanded = true;
        }
      }
    }
    if (!expanded) break;
  }

  const out = new Map<string, string>();
  for (const p of unique) out.set(p, labelFor(p, depth.get(p) ?? 2));
  return out;
}

function formatLocationLink(
  displayLabel: string,
  fullLabel: string,
  url: string,
): string {
  const safeTitle = escapeTableCell(neutralizeMarkers(fullLabel)).replace(
    /"/g,
    "&quot;",
  );
  const safeDisplay = escapeTableCell(neutralizeMarkers(displayLabel)).replace(
    /\]/g,
    "\\]",
  );
  return `[\`${safeDisplay}\`](${url} "${safeTitle}")`;
}

function renderFindingsTable(
  inline: readonly Finding[],
  ref: PullRef,
  headSha: string,
  inlineUrls: ReadonlyMap<Finding, string>,
): string {
  const sorted = inline
    .map((finding, index) => ({ finding, index }))
    .sort(
      (a, b) =>
        severityRank(a.finding.severity) - severityRank(b.finding.severity) ||
        a.index - b.index,
    )
    .map(({ finding }) => finding);
  const labels = compactPathLabels(sorted.map((f) => f.path));
  const lines = ["| Severity | Location | Finding |", "| --- | --- | --- |"];
  for (const f of sorted) {
    const url = inlineUrls.get(f) ?? blobLineUrl(ref, headSha, f.path, f.line);
    const shortPath = labels.get(f.path) ?? f.path;
    const location = formatLocationLink(
      `${shortPath}:${f.line}`,
      `${f.path}:${f.line}`,
      url,
    );
    const title = f.title?.trim() || findingLead(f.body);
    const chips: string[] = [];
    const consensusBadge = formatConsensusBadge(f.consensus, {
      ...(f.verifiedBy !== undefined ? { verifiedBy: f.verifiedBy } : {}),
      compact: true,
    });
    if (consensusBadge) chips.push(`\`${consensusBadge}\``);
    if (f.suggestion !== undefined) chips.push("`suggestion`");
    if (f.proof !== undefined) chips.push("`verified repro`");
    const chipSuffix = chips.length > 0 ? ` ${chips.join(" ")}` : "";
    lines.push(
      `| ${SEV_EMOJI[f.severity]} ${SEV_LABEL[f.severity]} | ${location} | ${escapeTableCell(title)}${chipSuffix} |`,
    );
  }
  return lines.join("\n");
}

function escapeHtmlText(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** Compact finding metadata persisted inside each reviewer's row marker for cross-reviewer triage tables. */
export type SummaryFindingRow = {
  readonly severity: Severity;
  readonly path: string;
  readonly line: number;
  readonly startLine?: number;
  readonly title: string;
  readonly url?: string;
  readonly diffUrl?: string;
  readonly hasSuggestion?: boolean;
  readonly hasProof?: boolean;
  readonly bodyBrief?: string;
  readonly consensus?: FindingConsensus;
  readonly model?: string;
  readonly verifiedBy?: string;
};

/** Structured row metadata stored inside each combined-summary section. */
export type CombinedSummaryRow = {
  readonly verdict: string;
  readonly scope: string;
  readonly takeaway?: string;
  readonly sha?: string;
  /** Head SHA at which a scope-cleared baseline reset ran (separate from incremental baseline). */
  readonly clearedSha?: string;
  readonly commitUrl?: string;
  readonly priorSha?: string;
  readonly resolvedCount?: number;
  readonly batchableSuggestions?: number;
  readonly blockers?: number;
  readonly unanchoredBlockers?: number;
  /** Prior unanchored blockers in excess of this run's unanchored count. */
  readonly carriedUnanchoredBlockers?: number;
  readonly warnings?: number;
  readonly nits?: number;
  readonly failed?: boolean;
  readonly degraded?: boolean;
  /** Consecutive turn-capped-only degraded attempts stuck on the same baseline. */
  readonly truncatedStreak?: number;
  /** True when the incremental checkpoint advanced after repeated turn-capped runs. */
  readonly truncatedCheckpointAdvanced?: boolean;
  readonly skipped?: boolean;
  readonly notRun?: boolean;
  readonly running?: boolean;
  readonly clean?: boolean;
  readonly model?: string;
  readonly panelModels?: readonly string[];
  readonly verifyModel?: string;
  readonly verifyModels?: readonly string[];
  readonly findings?: readonly SummaryFindingRow[];
};

const findingConsensusSchema = z.object({
  agreedModels: z.array(z.string()),
  panelModels: z.array(z.string()),
  agreement: z.number(),
  verifiedMinority: z.boolean().optional(),
});

const summaryFindingRowSchema = z.object({
  severity: z.enum(["blocker", "warning", "nit"]),
  path: z.string(),
  line: z.number().int().positive(),
  startLine: z.number().int().positive().optional(),
  title: z.string(),
  url: z.string().optional(),
  diffUrl: z.string().optional(),
  hasSuggestion: z.boolean().optional(),
  hasProof: z.boolean().optional(),
  bodyBrief: z.string().optional(),
  consensus: findingConsensusSchema.optional(),
  model: z.string().optional(),
  verifiedBy: z.string().optional(),
});

const summaryRowSchema = z.object({
  verdict: z.string(),
  scope: z.string(),
  takeaway: z.string().optional(),
  sha: z.string().optional(),
  clearedSha: z.string().optional(),
  commitUrl: z.string().optional(),
  priorSha: z.string().optional(),
  resolvedCount: z.number().int().nonnegative().optional(),
  batchableSuggestions: z.number().int().nonnegative().optional(),
  blockers: z.number().int().nonnegative().optional(),
  unanchoredBlockers: z.number().int().nonnegative().optional(),
  carriedUnanchoredBlockers: z.number().int().nonnegative().optional(),
  warnings: z.number().int().nonnegative().optional(),
  nits: z.number().int().nonnegative().optional(),
  failed: z.boolean().optional(),
  degraded: z.boolean().optional(),
  truncatedStreak: z.number().int().nonnegative().optional(),
  truncatedCheckpointAdvanced: z.boolean().optional(),
  skipped: z.boolean().optional(),
  notRun: z.boolean().optional(),
  running: z.boolean().optional(),
  clean: z.boolean().optional(),
  model: z.string().optional(),
  panelModels: z.array(z.string()).optional(),
  verifyModel: z.string().optional(),
  verifyModels: z.array(z.string()).optional(),
  findings: z.array(summaryFindingRowSchema).optional(),
});

const MAX_PERSISTED_FINDINGS_PER_ROW = 25;
const MAX_COMBINED_COMMENT_CHARS = 62_000;
const FULL_SHA_HEX_RE = /^[0-9a-f]{40}$/i;

const DELTA_RUN_MARKER = "<!-- loupe:delta -->";
const MAX_PERSISTED_REVIEW_IDS = 50;

const persistedReviewerStateSchema = z.object({
  b: z.number().int().nonnegative(),
  u: z.number().int().nonnegative(),
  f: z.literal(1).optional(),
  d: z.literal(1).optional(),
  s: z.literal(1).optional(),
  r: z.literal(1).optional(),
});

const persistedSummaryStateSchema = z.object({
  v: z.literal(1),
  reviewers: z.record(z.string(), persistedReviewerStateSchema),
  reviewIds: z.array(z.number().int().positive()).optional(),
});

export type PersistedReviewerState = z.infer<
  typeof persistedReviewerStateSchema
>;
export type PersistedSummaryState = z.infer<typeof persistedSummaryStateSchema>;

export function encodeSummaryState(state: PersistedSummaryState): string {
  const json = JSON.stringify(state).replace(/-->/g, "--\\u003e");
  return `<!-- loupe:state:${json} -->`;
}

export type ParsedSummaryState =
  | { readonly found: false }
  | { readonly found: true; readonly valid: false }
  | {
      readonly found: true;
      readonly valid: true;
      readonly state: PersistedSummaryState;
    };

export function parseSummaryState(body: string): ParsedSummaryState {
  const prefix = "<!-- loupe:state:";
  const idx = body.lastIndexOf(prefix);
  if (idx < 0) return { found: false };
  const end = body.indexOf(" -->", idx + prefix.length);
  if (end < 0) return { found: true, valid: false };
  const raw = body.slice(idx + prefix.length, end).trim();
  try {
    const parsed = persistedSummaryStateSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return { found: true, valid: false };
    return { found: true, valid: true, state: parsed.data };
  } catch {
    return { found: true, valid: false };
  }
}

function mergePersistedReviewIds(
  priorIds: readonly number[],
  nextIds: readonly number[],
): number[] {
  const seen = new Set<number>();
  const merged: number[] = [];
  for (const id of [...priorIds, ...nextIds]) {
    if (
      typeof id === "number" &&
      Number.isInteger(id) &&
      id > 0 &&
      !seen.has(id)
    ) {
      seen.add(id);
      merged.push(id);
    }
  }
  return merged.length > MAX_PERSISTED_REVIEW_IDS
    ? merged.slice(-MAX_PERSISTED_REVIEW_IDS)
    : merged;
}

function rowToPersistedReviewerState(
  row: CombinedSummaryRow,
  content: string,
): PersistedReviewerState {
  const counts = rowCounts(row);
  let u = row.unanchoredBlockers;
  if (u === undefined) {
    if (counts.blockers > 0) {
      if (hasUnanchoredBlockerMarkup(content)) {
        u = counts.blockers;
      } else {
        const anchored = (row.findings ?? []).filter(
          (f) => f.severity === "blocker" && Boolean(f.url),
        ).length;
        u = Math.max(0, counts.blockers - anchored);
      }
    } else {
      u = hasUnanchoredBlockerMarkup(content) ? 1 : 0;
    }
  }
  return {
    b: Math.max(counts.blockers + (row.carriedUnanchoredBlockers ?? 0), u),
    u,
    ...(counts.failed ? { f: 1 as const } : {}),
    ...(counts.degraded ? { d: 1 as const } : {}),
    ...(counts.skipped ? { s: 1 as const } : {}),
    ...(counts.running ? { r: 1 as const } : {}),
  };
}

function isPersistedReviewerBlocking(state: PersistedReviewerState): boolean {
  return (
    state.b > 0 ||
    state.u > 0 ||
    state.f === 1 ||
    state.d === 1 ||
    state.s === 1 ||
    state.r === 1
  );
}

function extractPriorUnanchoredBlockers(
  content: string,
  priorState?: PersistedReviewerState,
): number {
  const fromState = priorState?.u ?? 0;
  const row = parseSummaryRow(content);
  if (row) {
    if (row.unanchoredBlockers !== undefined) {
      return Math.max(row.unanchoredBlockers, fromState);
    }
    const counts = rowCounts(row);
    if (counts.blockers > 0) {
      if (hasUnanchoredBlockerMarkup(content)) {
        return Math.max(counts.blockers, fromState);
      }
      const anchored = (row.findings ?? []).filter(
        (f) => f.severity === "blocker" && Boolean(f.url),
      ).length;
      const missing = Math.max(0, counts.blockers - anchored);
      // Legacy rows without `unanchoredBlockers` may omit findings or hide concerns:
      // if anchored URLs do not cover all blockers, preserve at least the gap.
      return Math.max(missing, fromState);
    }
    return Math.max(hasUnanchoredBlockerMarkup(content) ? 1 : 0, fromState);
  }
  return Math.max(hasUnanchoredBlockerMarkup(content) ? 1 : 0, fromState);
}

function injectCarriedUnanchoredIntoSection(
  content: string,
  carriedUnanchored: number,
): string {
  if (carriedUnanchored <= 0) return content;
  const row = parseSummaryRow(content);
  if (!row) return content;
  const currentUnanchored =
    row.unanchoredBlockers !== undefined
      ? row.unanchoredBlockers
      : hasUnanchoredBlockerMarkup(content)
        ? Math.max(rowCounts(row).blockers, 1)
        : 0;
  if (currentUnanchored >= carriedUnanchored) return content;
  const updatedRow: CombinedSummaryRow = {
    ...row,
    unanchoredBlockers: carriedUnanchored,
    carriedUnanchoredBlockers:
      (row.carriedUnanchoredBlockers ?? 0) +
      carriedUnanchored -
      currentUnanchored,
  };
  const re = /<!-- loupe:row:\{[^\n]*?\} -->/g;
  let lastMatch: RegExpExecArray | null = null;
  let match: RegExpExecArray | null;
  while ((match = re.exec(content)) !== null) {
    lastMatch = match;
  }
  if (!lastMatch) return content;
  const start = lastMatch.index;
  const end = start + lastMatch[0].length;
  return `${content.slice(0, start)}${encodeSummaryRow(updatedRow)}${content.slice(end)}`;
}

function injectCarriedStandaloneUnanchoredIntoSection(
  content: string,
  carriedUnanchored: number,
  carriedDetails?: ReadonlyArray<{
    readonly visibleBody?: string;
    readonly commentUrl?: string;
  }>,
): string {
  if (carriedUnanchored <= 0) return content;
  const row = parseSummaryRow(content);
  if (!row) return content;
  const counts = rowCounts(row);
  const currentUnanchored =
    row.unanchoredBlockers !== undefined
      ? row.unanchoredBlockers
      : hasUnanchoredBlockerMarkup(content)
        ? Math.max(counts.blockers, 1)
        : 0;
  const addedCarry = Math.max(0, carriedUnanchored - currentUnanchored);
  const alreadyCarried = row.carriedUnanchoredBlockers ?? 0;
  const mergedUnanchored = Math.max(currentUnanchored, carriedUnanchored);
  const mergedBlockers = Math.max(
    counts.blockers + alreadyCarried + addedCarry,
    mergedUnanchored,
  );
  let detailBlock = "";
  for (const detail of carriedDetails ?? []) {
    const bodySnippet = detail.visibleBody?.trim();
    const commentLink = detail.commentUrl
      ? `[prior standalone review](${detail.commentUrl})`
      : "prior standalone review";
    if (bodySnippet) {
      const escapedSnippet = escapeDetailsMarkup(bodySnippet);
      if (
        !content.includes(bodySnippet) &&
        !content.includes(escapedSnippet) &&
        !detailBlock.includes(escapedSnippet)
      ) {
        detailBlock += `<details><summary>Carried blocker details from prior standalone review</summary>\n\nCarried from ${commentLink}:\n\n${escapedSnippet}\n\n</details>\n\n`;
      }
    } else if (
      detail.commentUrl &&
      !content.includes(detail.commentUrl) &&
      !detailBlock.includes(detail.commentUrl)
    ) {
      detailBlock += `> ⚠️ Carried unanchored blocker from ${commentLink}.\n\n`;
    }
  }
  if (
    !detailBlock &&
    addedCarry === 0 &&
    alreadyCarried === 0 &&
    counts.blockers >= mergedBlockers &&
    !row.clean &&
    /blocker/i.test(row.verdict)
  ) {
    return content;
  }
  const isRestoredScopeCleared = isScopeClearedSection(content, row);
  const {
    carriedUnanchoredBlockers: _droppedCarried,
    notRun: existingNotRun,
    ...restRow
  } = row;
  let mergedVerdict = row.verdict;
  if (mergedBlockers > 0) {
    if (/🔴\s*\d+\s*blockers?/i.test(mergedVerdict)) {
      mergedVerdict = mergedVerdict.replace(
        /🔴\s*\d+\s*blockers?/i,
        `🔴 ${pluralize(mergedBlockers, "blocker")}`,
      );
    } else if (!/blocker/i.test(mergedVerdict)) {
      if (
        !isRestoredScopeCleared &&
        (counts.failed || counts.skipped || counts.running || counts.notRun)
      ) {
        mergedVerdict = `🔴 ${pluralize(mergedBlockers, "blocker")} · ${mergedVerdict}`;
      } else {
        mergedVerdict = counts.degraded
          ? `🔴 ${pluralize(mergedBlockers, "blocker")} · ⚠️ degraded`
          : `🔴 ${pluralize(mergedBlockers, "blocker")}`;
      }
    }
  }
  const updatedRow: CombinedSummaryRow = {
    ...restRow,
    ...(!isRestoredScopeCleared && existingNotRun !== undefined
      ? { notRun: existingNotRun }
      : {}),
    verdict: mergedVerdict,
    blockers: mergedBlockers,
    unanchoredBlockers: mergedUnanchored,
    clean: false,
  };
  const re = /<!-- loupe:row:\{[^\n]*?\} -->/g;
  let lastMatch: RegExpExecArray | null = null;
  let match: RegExpExecArray | null;
  while ((match = re.exec(content)) !== null) {
    lastMatch = match;
  }
  if (!lastMatch) return content;
  const start = lastMatch.index;
  const end = start + lastMatch[0].length;
  const withRow = `${content.slice(0, start)}${detailBlock}${encodeSummaryRow(updatedRow)}${content.slice(end)}`;
  return isRestoredScopeCleared
    ? withRow.replace(/\n?<!-- loupe:stub:scope-cleared -->/g, "")
    : withRow;
}

type SupersededDegradedUpdate = {
  readonly reviewer: string;
  readonly marker: string;
  readonly truncatedStreak: number;
  readonly partialPatchesMarker?: string;
  readonly row?: CombinedSummaryRow;
  readonly state?: PersistedReviewerState;
  readonly unanchoredBlockers: number;
  readonly visibleBody: string;
  readonly hadDeltaMarker: boolean;
};

const LOUPE_MACHINE_MARKER_RE =
  /\n?<!-- loupe:(?:row:\{[^\n]*?\}|delta|state:\{[^\n]*?\}|summary:[^\n]*|patches:[^\n]*|partial-patches:[^\n]*|baseline-reset:[^\n]*|stub:[^\n]*) -->/g;

function extractStandaloneSectionBody(commentBody: string): string {
  let text = commentBody.replace(LOUPE_MACHINE_MARKER_RE, "").trim();
  text = text.replace(/^## 🔍 [^\n]*(?:\n+<sub>[^\n]*<\/sub>)?\n*/, "");
  text = text.replace(
    /^> \[!(?:CAUTION|WARNING|NOTE|IMPORTANT)\]\n(?:>[^\n]*\n?)*\n*/,
    "",
  );
  text = text.replace(
    /^<sub>(?:[^<\n]*?(?:open|resolved|Commit)[^<\n]*)<\/sub>\n*/,
    "",
  );
  text = text.replace(/\n*<sub>Reviewed \[[^\n]*<\/sub>\s*$/, "");
  text = text.replace(
    /\n*<details>\s*\n<summary>Prompt for AI agent[^<]*<\/summary>[\s\S]*?<\/details>\s*$/,
    "",
  );
  return text.trim();
}

function stripSectionChromeForPreservation(sectionContent: string): string {
  return sectionContent
    .replace(LOUPE_MACHINE_MARKER_RE, "")
    .replace(/^#{2,4}\s+[^\n]*\n*/, "")
    .replace(/^> ℹ️ Not updated in this run\.\n*/, "")
    .trim();
}

function mergeSummaryFindings(
  newer?: readonly SummaryFindingRow[],
  older?: readonly SummaryFindingRow[],
): readonly SummaryFindingRow[] | undefined {
  const seen = new Set<string>();
  const merged: SummaryFindingRow[] = [];
  for (const list of [newer, older]) {
    for (const f of list ?? []) {
      const key = f.url
        ? `url\0${f.url}`
        : `${f.severity}\0${f.path}\0${f.line}\0${f.title}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(f);
    }
  }
  return merged.length > 0 ? merged : undefined;
}

function mergeSupersededDegradedSection(
  existingSection: string | undefined,
  update: SupersededDegradedUpdate,
  ref: PullRef,
  scope: string | undefined,
  priorReviewerState: PersistedReviewerState | undefined,
): string {
  const existingRow = existingSection
    ? (parseSummaryRow(existingSection) ??
      inferLegacySummaryRow(update.reviewer, existingSection, ref, scope))
    : undefined;
  const existingCounts = existingRow ? rowCounts(existingRow) : undefined;
  const updateCounts = update.row ? rowCounts(update.row) : undefined;
  const existingUnanchored = existingSection
    ? extractPriorUnanchoredBlockers(existingSection, priorReviewerState)
    : 0;
  const mergedUnanchored = Math.max(
    existingUnanchored,
    update.unanchoredBlockers,
  );
  const mergedFindings = mergeSummaryFindings(
    update.row?.findings,
    existingRow?.findings,
  );
  const existingTotalBlockers =
    (existingCounts?.blockers ?? 0) +
    (existingRow?.carriedUnanchoredBlockers ?? 0);
  const updateTotalBlockers =
    (updateCounts?.blockers ?? 0) +
    (update.row?.carriedUnanchoredBlockers ?? 0);
  const mergedAnchoredBlockers = Math.max(
    (mergedFindings ?? []).filter(
      (f) => f.severity === "blocker" && Boolean(f.url),
    ).length,
    Math.max(0, (existingCounts?.blockers ?? 0) - existingUnanchored),
    Math.max(0, (updateCounts?.blockers ?? 0) - update.unanchoredBlockers),
  );
  const mergedBlockers = Math.max(
    existingTotalBlockers,
    updateTotalBlockers,
    update.state?.b ?? 0,
    mergedAnchoredBlockers + mergedUnanchored,
  );
  const mergedWarnings = Math.max(
    existingCounts?.warnings ?? 0,
    updateCounts?.warnings ?? 0,
  );
  const mergedNits = Math.max(
    existingCounts?.nits ?? 0,
    updateCounts?.nits ?? 0,
  );
  const baseRow: CombinedSummaryRow = update.row ??
    existingRow ?? {
      verdict: "⚠️ degraded run",
      scope: "\u2014",
    };
  const {
    truncatedCheckpointAdvanced: _droppedAdvanced,
    carriedUnanchoredBlockers: _droppedCarried,
    clean: _droppedClean,
    notRun: _droppedNotRun,
    ...restRow
  } = baseRow;
  let mergedVerdict = baseRow.verdict;
  if (mergedBlockers > 0) {
    if (/🔴\s*\d+\s*blockers?/i.test(mergedVerdict)) {
      mergedVerdict = mergedVerdict.replace(
        /🔴\s*\d+\s*blockers?/i,
        `🔴 ${pluralize(mergedBlockers, "blocker")}`,
      );
    } else if (!/blocker/i.test(mergedVerdict)) {
      mergedVerdict = `🔴 ${pluralize(mergedBlockers, "blocker")} · ⚠️ degraded`;
    }
  } else if (mergedVerdict === "✅ No issues") {
    mergedVerdict = "⚠️ degraded run";
  }
  const mergedRow: CombinedSummaryRow = {
    ...restRow,
    verdict: mergedVerdict,
    blockers: mergedBlockers,
    ...(mergedBlockers > 0 || mergedUnanchored > 0
      ? { unanchoredBlockers: mergedUnanchored }
      : {}),
    warnings: mergedWarnings,
    nits: mergedNits,
    degraded: true,
    truncatedStreak: update.truncatedStreak,
    clean: false,
    ...(mergedFindings ? { findings: mergedFindings } : {}),
  };

  const parts: string[] = [
    `### ${update.reviewer} · ${mergedVerdict}`,
    "> ℹ️ Not updated in this run.",
  ];
  const existingVisible = existingSection
    ? stripSectionChromeForPreservation(existingSection)
    : "";
  if (update.visibleBody) {
    parts.push(update.visibleBody);
    if (
      existingSection &&
      hasUnanchoredBlockerMarkup(existingSection) &&
      existingVisible &&
      !update.visibleBody.includes(existingVisible)
    ) {
      parts.push(
        `<details><summary>Previous review details</summary>\n\n${escapeDetailsMarkup(existingVisible)}\n\n</details>`,
      );
    }
  } else if (existingVisible) {
    parts.push(existingVisible);
  }

  const preserveDeltaMarker =
    update.hadDeltaMarker ||
    Boolean(existingSection?.includes(DELTA_RUN_MARKER)) ||
    mergedUnanchored > 0;
  const trailingMarkers = [
    encodeSummaryRow(mergedRow),
    ...(preserveDeltaMarker ? [DELTA_RUN_MARKER] : []),
    ...(update.partialPatchesMarker ? [update.partialPatchesMarker] : []),
    update.marker,
  ].join("\n");
  parts.push(trailingMarkers);
  return parts.join("\n\n");
}

/** Encode overview-table row metadata inside a hidden HTML comment. */
export function encodeSummaryRow(row: CombinedSummaryRow): string {
  const json = JSON.stringify(row).replace(/-->/g, "--\\u003e");
  return `<!-- loupe:row:${json} -->`;
}

/** Parse the last authentic `<!-- loupe:row:... -->` metadata marker in a section. */
export function parseSummaryRow(
  section: string,
): CombinedSummaryRow | undefined {
  let match: RegExpExecArray | null;
  let lastJson: string | undefined;
  const re = /<!-- loupe:row:(\{[^\n]*?\}) -->/g;
  while ((match = re.exec(section)) !== null) {
    lastJson = match[1];
  }
  if (!lastJson) return undefined;
  try {
    const parsed = summaryRowSchema.safeParse(JSON.parse(lastJson));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** Sort priority for combined-summary overview rows and sections (issues first, then running, then clean). */
export function summaryRowPriority(verdict: string): number {
  if (verdict.includes("Failed") || verdict.includes("🔴")) return 0;
  if (verdict.includes("🟡") || verdict.includes("⚠️")) return 1;
  if (verdict.includes("🔵")) return 2;
  if (verdict.includes("⏳") || /\bRunning\b/i.test(verdict)) return 3;
  if (verdict.includes("✅")) return 4;
  if (verdict.includes("⏸️")) return 5;
  if (verdict.includes("➖")) return 6;
  return 4;
}

function escapeTableCell(value: string): string {
  return value.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
}

export const COMBINED_OVERVIEW_START = "<!-- loupe:overview:start -->";
export const COMBINED_OVERVIEW_END = "<!-- loupe:overview:end -->";

export type OverviewEntry = {
  readonly reviewer: string;
  readonly row: CombinedSummaryRow;
  readonly unchanged?: boolean;
};

export type CombinedSectionEntry = OverviewEntry & {
  readonly content: string;
};

function rowCounts(row: CombinedSummaryRow): {
  blockers: number;
  warnings: number;
  nits: number;
  failed: boolean;
  degraded: boolean;
  skipped: boolean;
  notRun: boolean;
  running: boolean;
} {
  const parsedCount = (emoji: string): number => {
    const m = new RegExp(`${emoji}\\s*(\\d+)`).exec(row.verdict);
    return m?.[1] ? Number(m[1]) : 0;
  };
  return {
    blockers: row.blockers ?? parsedCount("🔴"),
    warnings: row.warnings ?? parsedCount("🟡"),
    nits: row.nits ?? parsedCount("🔵"),
    failed: row.failed ?? row.verdict.includes("Failed"),
    degraded: row.degraded ?? row.verdict.includes("degraded"),
    skipped: row.skipped ?? row.verdict.includes("⏸️"),
    notRun: row.notRun ?? row.verdict.includes("➖"),
    running:
      row.running ??
      (row.verdict.includes("⏳") || /\bRunning\b/i.test(row.verdict)),
  };
}

function aggregateVerdict(entries: readonly OverviewEntry[]): {
  readonly label: string;
  readonly hasFindings: boolean;
  readonly ranCount: number;
  readonly blockers: number;
  readonly warnings: number;
  readonly nits: number;
  readonly failed: number;
  readonly degraded: number;
} {
  let blockers = 0;
  let warnings = 0;
  let nits = 0;
  let failed = 0;
  let degraded = 0;
  let skipped = 0;
  let running = 0;
  let ranCount = 0;
  for (const { row } of entries) {
    const c = rowCounts(row);
    if (c.notRun) continue;
    if (c.running) {
      running++;
      continue;
    }
    if (c.skipped) {
      skipped++;
      continue;
    }
    if (c.failed) {
      failed++;
      continue;
    }
    ranCount++;
    blockers += c.blockers;
    warnings += c.warnings;
    nits += c.nits;
    if (c.degraded) degraded++;
  }
  const bits: string[] = [];
  if (blockers > 0) bits.push(`🔴 ${pluralize(blockers, "blocker")}`);
  if (warnings > 0) bits.push(`🟡 ${pluralize(warnings, "warning")}`);
  if (nits > 0) bits.push(`🔵 ${pluralize(nits, "nit")}`);
  if (failed > 0) bits.push(`⚠️ ${failed} failed`);
  if (degraded > 0) bits.push("⚠️ degraded");
  if (running > 0) {
    bits.push(
      ranCount === 0 && bits.length === 0
        ? "⏳ Running"
        : `⏳ ${running} running`,
    );
  }
  const hasFindings = blockers + warnings + nits > 0;
  const counts = { blockers, warnings, nits, failed, degraded };
  if (bits.length > 0) {
    return { label: bits.join(" · "), hasFindings, ranCount, ...counts };
  }
  if (ranCount > 0) {
    return { label: "✅ No issues", hasFindings: false, ranCount, ...counts };
  }
  if (skipped > 0) {
    return { label: "⏸️ Skipped", hasFindings: false, ranCount: 0, ...counts };
  }
  return {
    label: "➖ Nothing in scope",
    hasFindings: false,
    ranCount: 0,
    ...counts,
  };
}

/** Render a single top-level GitHub Alert banner when blockers or coverage gaps exist; silent on clean PRs. */
function renderSummaryAlertBanner(counts: {
  readonly blockers: number;
  readonly failed: number;
  readonly degraded: number;
  readonly ranCount: number;
}): string | undefined {
  if (counts.blockers > 0) {
    const scopeText =
      counts.ranCount > 1
        ? ` across ${pluralize(counts.ranCount, "reviewer")}`
        : "";
    return `> [!CAUTION]\n> **Merge blocked:** ${pluralize(counts.blockers, "blocker")} found${scopeText}. Address blockers before merging.`;
  }
  if (counts.failed > 0 || counts.degraded > 0) {
    const parts: string[] = [];
    if (counts.failed > 0) parts.push(`${counts.failed} reviewer failed`);
    if (counts.degraded > 0) parts.push(`${counts.degraded} ran degraded`);
    return `> [!IMPORTANT]\n> **Partial review coverage:** ${parts.join(", ")}. Check Run details below before merging.`;
  }
  return undefined;
}

/** Render a non-interactive re-review progress strip (never uses interactive task checkboxes that mutate bot comments). */
function renderProgressStrip(
  entries: readonly CombinedSectionEntry[],
  totalOpenFindings: number,
  ref?: PullRef,
): string | undefined {
  const currentRanges = new Set<string>();
  let priorSha: string | undefined;
  let headSha: string | undefined;
  let resolvedCount = 0;

  for (const entry of entries) {
    const { row } = entry;
    if (row.resolvedCount && row.resolvedCount > 0) {
      resolvedCount = Math.max(resolvedCount, row.resolvedCount);
    }
    if (entry.unchanged) continue;
    if (
      row.priorSha &&
      row.sha &&
      FULL_SHA_HEX_RE.test(row.priorSha) &&
      FULL_SHA_HEX_RE.test(row.sha) &&
      row.priorSha !== row.sha
    ) {
      const rangeKey = `${row.priorSha}...${row.sha}`;
      currentRanges.add(rangeKey);
      priorSha = row.priorSha;
      headSha = row.sha;
    }
  }

  const hasSharedRange =
    currentRanges.size === 1 &&
    Boolean(priorSha && headSha && priorSha !== headSha);
  if (!hasSharedRange && resolvedCount === 0) return undefined;

  const bits: string[] = [];
  if (resolvedCount > 0) bits.push(`✅ ${resolvedCount} resolved on PR`);
  bits.push(
    totalOpenFindings > 0 ? `⬜ ${totalOpenFindings} open` : "✅ 0 open",
  );

  if (hasSharedRange && priorSha && headSha) {
    const shortPrev = priorSha.slice(0, 7);
    const rangeLink = ref
      ? ` ([\`compare\`](https://github.com/${ref.owner}/${ref.repo}/compare/${priorSha}...${headSha}))`
      : "";
    return `<sub>Incremental since \`${shortPrev}\`${rangeLink}: ${bits.join(" · ")}</sub>`;
  }
  return `<sub>Review progress: ${bits.join(" · ")}</sub>`;
}

type UnifiedFindingItem = SummaryFindingRow & {
  readonly reviewer: string;
  readonly sha?: string;
  readonly unchanged?: boolean;
};

/** Collect all structured findings across active reviewer sections sorted by severity. */
function collectUnifiedFindings(
  entries: readonly CombinedSectionEntry[],
): UnifiedFindingItem[] {
  const items: UnifiedFindingItem[] = [];
  for (const entry of entries) {
    const list = entry.row.findings;
    if (!list || list.length === 0) continue;
    for (const f of list) {
      items.push({
        ...f,
        reviewer: entry.reviewer,
        ...(entry.row.sha ? { sha: entry.row.sha } : {}),
        ...(entry.unchanged ? { unchanged: true } : {}),
      });
    }
  }
  return items
    .map((item, idx) => ({ item, idx }))
    .sort(
      (a, b) =>
        severityRank(a.item.severity) - severityRank(b.item.severity) ||
        a.idx - b.idx,
    )
    .map(({ item }) => item);
}

/** Render the unified cross-reviewer Triage Cockpit table + optional batchable-suggestions note. */
function renderTriageCockpit(
  items: readonly UnifiedFindingItem[],
  batchableSuggestions: number,
  ref?: PullRef,
  maxRows?: number,
): string {
  const shown = maxRows !== undefined ? items.slice(0, maxRows) : items;
  const labels = compactPathLabels(shown.map((f) => f.path));
  const lines = [
    "#### Findings to address",
    "",
    "| Severity | Finding | Location | Reviewer |",
    "| --- | --- | --- | --- |",
  ];
  for (const f of shown) {
    const shortPath = labels.get(f.path) ?? f.path;
    const locLabel = `${shortPath}:${f.line}`;
    const fullLabel = `${f.path}:${f.line}`;
    const locUrl = f.unchanged
      ? f.sha && ref
        ? blobLineUrl(ref, f.sha, f.path, f.line)
        : (f.url ?? f.diffUrl)
      : (f.diffUrl ??
        (f.sha && ref ? blobLineUrl(ref, f.sha, f.path, f.line) : f.url));
    const locCell = locUrl
      ? formatLocationLink(locLabel, fullLabel, locUrl)
      : `\`${escapeTableCell(neutralizeMarkers(locLabel))}\``;

    const cleanTitle = escapeTableCell(f.title);
    const titleLink = f.url ? `[${cleanTitle}](${f.url})` : cleanTitle;
    const chips: string[] = [];
    const consensusBadge = formatConsensusBadge(f.consensus, {
      ...(f.verifiedBy !== undefined ? { verifiedBy: f.verifiedBy } : {}),
      compact: true,
    });
    if (consensusBadge) chips.push(`\`${consensusBadge}\``);
    if (f.hasSuggestion) chips.push("`suggestion`");
    if (f.hasProof) chips.push("`verified repro`");
    const findingCell =
      chips.length > 0 ? `${titleLink} ${chips.join(" ")}` : titleLink;

    lines.push(
      `| ${SEV_EMOJI[f.severity]} ${SEV_LABEL[f.severity]} | ${findingCell} | ${locCell} | \`${escapeTableCell(f.reviewer)}\` |`,
    );
  }
  if (shown.length < items.length) {
    lines.push(
      "",
      `<sub>... and ${items.length - shown.length} more finding(s) in the reviewer sections below.</sub>`,
    );
  }
  if (batchableSuggestions >= 2) {
    lines.push(
      "",
      `<sub>💡 ${batchableSuggestions} committable suggestions can be applied together via <strong>Add suggestion to batch</strong> in Files changed.</sub>`,
    );
  }
  return lines.join("\n");
}

/** Render a PR-level concern as a native GitHub Alert matching severity. */
function renderConcernAlert(
  concern: {
    readonly severity: Severity;
    readonly title: string;
    readonly detail: string;
    readonly model?: string;
  },
  opts?: {
    readonly ref: PullRef;
    readonly headSha: string;
    readonly knownPaths: readonly string[];
  },
): string {
  const alertType =
    concern.severity === "blocker"
      ? "CAUTION"
      : concern.severity === "warning"
        ? "WARNING"
        : "NOTE";
  let detail = concern.detail.trim();
  if (opts && opts.knownPaths.length > 0) {
    detail = enrichMarkdownCitations(detail, {
      owner: opts.ref.owner,
      repo: opts.ref.repo,
      headSha: opts.headSha,
      knownPaths: opts.knownPaths,
    }).markdown;
  }
  const quotedDetail = detail
    .split(/\r?\n/)
    .map((line) => (line.trim().length > 0 ? `> ${line}` : ">"))
    .join("\n");
  const modelLabel = concern.model ? formatModelDisplay(concern.model) : "";
  const modelSuffix = modelLabel ? ` (\`${modelLabel}\`)` : "";
  return `> [!${alertType}]\n> ${SEV_EMOJI[concern.severity]} **${concern.title.trim()}**${modelSuffix}\n>\n${quotedDetail}`;
}

function formatOverviewModelCell(row: CombinedSummaryRow): string {
  if (row.panelModels && row.panelModels.length > 0) {
    const models = formatModelList(row.panelModels);
    if (models.length >= 2) {
      return models.map((m) => `\`${escapeTableCell(m)}\``).join(" + ");
    }
    if (models.length === 1 && models[0]) {
      return `\`${escapeTableCell(models[0])}\``;
    }
  }
  if (row.model) {
    const m = formatModelDisplay(row.model);
    if (m) return `\`${escapeTableCell(m)}\``;
  }
  return "-";
}

/** Render the top-level overview table for a combined summary comment. */
export function renderOverviewTable(
  entries: readonly OverviewEntry[],
  ref?: PullRef,
): string {
  const active = entries.filter(({ row }) => !rowCounts(row).notRun);
  const shown = active.length > 0 ? active : entries;
  const sorted = shown
    .map((entry, index) => ({ entry, index }))
    .sort(
      (a, b) =>
        summaryRowPriority(a.entry.row.verdict) -
          summaryRowPriority(b.entry.row.verdict) || a.index - b.index,
    )
    .map(({ entry }) => entry);

  const showModel = sorted.some((e) =>
    Boolean((e.row.panelModels && e.row.panelModels.length > 0) || e.row.model),
  );
  const distinctShas = new Set(
    sorted.map((e) => e.row.sha).filter((s): s is string => Boolean(s)),
  );
  const showCommit = distinctShas.size > 1;
  const showSummary = sorted.some((e) => Boolean(e.row.takeaway?.trim()));

  const headers = showModel
    ? ["Reviewer", "Model", "Verdict", "Scope"]
    : ["Reviewer", "Verdict", "Scope"];
  if (showCommit) headers.push("Commit");
  if (showSummary) headers.push("Summary");

  const lines = [
    COMBINED_OVERVIEW_START,
    `| ${headers.join(" | ")} |`,
    `| ${headers.map(() => "---").join(" | ")} |`,
  ];
  for (const { reviewer, row, unchanged } of sorted) {
    const verdict =
      unchanged && !row.verdict.includes("(unchanged)")
        ? `${row.verdict} _(unchanged)_`
        : row.verdict;
    const cells = showModel
      ? [
          `**${escapeTableCell(reviewer)}**`,
          formatOverviewModelCell(row),
          escapeTableCell(verdict),
          escapeTableCell(row.scope),
        ]
      : [
          `**${escapeTableCell(reviewer)}**`,
          escapeTableCell(verdict),
          escapeTableCell(row.scope),
        ];
    if (showCommit) {
      const shortSha = row.sha?.slice(0, 7);
      const commitUrl =
        row.commitUrl ??
        (row.sha && ref
          ? `https://github.com/${ref.owner}/${ref.repo}/commit/${row.sha}`
          : undefined);
      const commit =
        shortSha && commitUrl
          ? `[\`${shortSha}\`](${commitUrl})`
          : shortSha
            ? `\`${shortSha}\``
            : "\u2014";
      cells.push(commit);
    }
    if (showSummary) {
      cells.push(row.takeaway ? escapeTableCell(row.takeaway) : "\u2014");
    }
    lines.push(`| ${cells.join(" | ")} |`);
  }
  lines.push(COMBINED_OVERVIEW_END);
  return lines.join("\n");
}

function isCleanGroupableSection(entry: CombinedSectionEntry): boolean {
  const c = rowCounts(entry.row);
  if (c.notRun || c.running || c.skipped || c.failed || c.degraded) {
    return false;
  }
  if (c.blockers + c.warnings + c.nits > 0) return false;
  if (entry.row.clean === true) return true;
  if (entry.row.clean === false) return false;
  // Legacy v0.19.3 clean sections were wrapped in `<details><summary>✅ ...`.
  return (
    entry.row.verdict.includes("✅") &&
    /^<details>\s*\n<summary>✅ /.test(entry.content.trim())
  );
}

/** Unwrap a legacy v0.19.3 per-reviewer `<details>` clean block so grouping never nests `<details>`. */
function normalizeCleanSectionContent(
  reviewer: string,
  row: CombinedSummaryRow,
  content: string,
): string {
  const trimmed = content.trim();
  const match =
    /^<details>\s*\n<summary>[^\n]*<\/summary>\s*\n([\s\S]*?)\n<\/details>$/.exec(
      trimmed,
    );
  if (!match?.[1]) return trimmed;
  const inner = match[1].trim();
  const heading = `#### **${reviewer}** · ${row.scope}`;
  return inner.startsWith(`#### **${reviewer}**`)
    ? inner
    : `${heading}\n\n${inner}`;
}

function formatNotRunFooter(entries: readonly CombinedSectionEntry[]): string {
  const standard: string[] = [];
  const custom: string[] = [];
  for (const { reviewer, row } of entries) {
    const reason = row.scope.trim();
    if (
      !reason ||
      reason === "\u2014" ||
      /^No changed files in scope\.?$/i.test(reason)
    ) {
      standard.push(`\`${reviewer}\``);
    } else {
      custom.push(`\`${reviewer}\` (${reason})`);
    }
  }
  const bits: string[] = [];
  if (standard.length > 0) {
    bits.push(`Not run (no files in scope): ${standard.join(", ")}`);
  }
  if (custom.length > 0) {
    bits.push(`Not run: ${custom.join(", ")}`);
  }
  return `<sub>${bits.join(" · ")}</sub>`;
}

/**
 * Assemble a complete, scannable combined summary from per-reviewer section entries.
 * Shared by both initial rendering and incremental preservation so layout never drifts.
 */
export function assembleCombinedSummary(
  sections: readonly CombinedSectionEntry[],
  ref?: PullRef,
  opts?: { readonly scope?: string },
): string {
  const normalizedScope = normalizeCommentScope(opts?.scope);
  const aggregate = aggregateVerdict(sections);
  const heading = normalizedScope
    ? `## 🔍 Loupe review (${normalizedScope}) · ${aggregate.label}`
    : `## 🔍 Loupe review · ${aggregate.label}`;

  const sorted = sections
    .map((entry, index) => ({ entry, index }))
    .sort(
      (a, b) =>
        summaryRowPriority(a.entry.row.verdict) -
          summaryRowPriority(b.entry.row.verdict) || a.index - b.index,
    )
    .map(({ entry }) => entry);

  const notRunEntries = sorted.filter((e) => rowCounts(e.row).notRun);
  const activeEntries = sorted.filter((e) => !rowCounts(e.row).notRun);

  const wrapSection = (reviewer: string, content: string): string =>
    `<!-- loupe:section:${reviewer}:start -->\n${content.trim()}\n<!-- loupe:section:${reviewer}:end -->`;

  if (activeEntries.length === 0) {
    const names = notRunEntries.map((e) => `\`${e.reviewer}\``).join(", ");
    const blocks: string[] = [
      heading,
      names
        ? `No changed files in scope for any configured reviewer (${names}).`
        : "No reviewers ran.",
      ...notRunEntries.map((e) => wrapSection(e.reviewer, e.content)),
      "<sub>Mention <kbd>@loupe review</kbd> to run a full review.</sub>",
    ];
    return blocks.join("\n\n");
  }

  const expandedEntries = activeEntries.filter(
    (e) => !isCleanGroupableSection(e),
  );
  const cleanEntries = activeEntries.filter((e) => isCleanGroupableSection(e));

  const alertBanner = renderSummaryAlertBanner(aggregate);
  const unifiedFindings = collectUnifiedFindings(activeEntries);
  const activeSuggestionItems = unifiedFindings
    .filter((f) => !f.unchanged && f.hasSuggestion)
    .map((f) => ({
      path: f.path,
      line: f.line,
      ...(f.startLine !== undefined ? { startLine: f.startLine } : {}),
      suggestion: "x",
    }));
  const fallbackBatchable = activeEntries
    .filter(
      (e) => !e.unchanged && (!e.row.findings || e.row.findings.length === 0),
    )
    .reduce((sum, e) => sum + (e.row.batchableSuggestions ?? 0), 0);
  const totalBatchable =
    countBatchableSuggestions(activeSuggestionItems) + fallbackBatchable;
  const totalOpenCount =
    aggregate.blockers + aggregate.warnings + aggregate.nits;
  const progressStrip = renderProgressStrip(activeEntries, totalOpenCount, ref);

  const aggregatePromptFindings: AggregatePromptFinding[] = unifiedFindings.map(
    (f) => ({
      severity: f.severity,
      reviewer: f.reviewer,
      path: f.path,
      line: f.line,
      ...(f.startLine !== undefined ? { startLine: f.startLine } : {}),
      title: f.title,
      ...(f.bodyBrief !== undefined ? { bodyBrief: f.bodyBrief } : {}),
      ...(f.hasSuggestion !== undefined
        ? { hasSuggestion: f.hasSuggestion }
        : {}),
      ...(f.hasProof !== undefined ? { hasProof: f.hasProof } : {}),
    }),
  );

  const shas = [
    ...new Set(
      activeEntries
        .map((e) => e.row.sha)
        .filter((s): s is string => Boolean(s)),
    ),
  ];
  const footerBits: string[] = [];
  if (shas.length === 1 && shas[0]) {
    const sha = shas[0];
    const rowWithUrl = activeEntries.find(
      (e) => e.row.sha === sha && e.row.commitUrl,
    );
    const commitUrl =
      rowWithUrl?.row.commitUrl ??
      (ref
        ? `https://github.com/${ref.owner}/${ref.repo}/commit/${sha}`
        : undefined);
    const shortSha = sha.slice(0, 7);
    footerBits.push(
      commitUrl
        ? `Reviewed [\`${shortSha}\`](${commitUrl})`
        : `Reviewed \`${shortSha}\``,
    );
  }
  footerBits.push(
    aggregate.hasFindings
      ? "Use <kbd>@loupe fix</kbd> to address open findings, or mention <kbd>@loupe</kbd> to ask about this PR."
      : "Mention <kbd>@loupe</kbd> to ask about this PR, or <kbd>@loupe review</kbd> to re-run.",
  );
  const footer = `<sub>${footerBits.join(" · ")}</sub>`;

  const buildBody = (opts: {
    readonly includeAggregatePrompt: boolean;
    readonly cockpitMaxRows?: number;
  }): string => {
    const parts: string[] = [heading];
    if (alertBanner) parts.push(alertBanner);
    parts.push(renderOverviewTable(activeEntries, ref));
    if (progressStrip) parts.push(progressStrip);
    if (unifiedFindings.length > 0) {
      parts.push(
        renderTriageCockpit(
          unifiedFindings,
          totalBatchable,
          ref,
          opts.cockpitMaxRows,
        ),
      );
    }

    if (expandedEntries.length > 0) {
      parts.push(
        expandedEntries
          .map((e) => wrapSection(e.reviewer, e.content))
          .join("\n\n---\n\n"),
      );
    }

    if (cleanEntries.length > 0) {
      const labelNames = cleanEntries
        .map((e) => `<code>${escapeHtmlText(e.reviewer)}</code>`)
        .join(", ");
      const allPassed = expandedEntries.length === 0;
      const summaryLabel = allPassed
        ? cleanEntries.length === 1
          ? `Details &amp; checks (${labelNames})`
          : `Details &amp; checks (${cleanEntries.length}): ${labelNames}`
        : cleanEntries.length === 1
          ? `✅ Passed reviewer details (${labelNames})`
          : `✅ Passed reviewer details (${cleanEntries.length}): ${labelNames}`;
      const cleanBody = cleanEntries
        .map((e) =>
          wrapSection(
            e.reviewer,
            normalizeCleanSectionContent(e.reviewer, e.row, e.content),
          ),
        )
        .join("\n\n---\n\n");
      parts.push(
        `<details>\n<summary>${summaryLabel}</summary>\n\n${cleanBody}\n\n</details>`,
      );
    }

    if (opts.includeAggregatePrompt && aggregatePromptFindings.length > 0) {
      const drawer = formatAggregateAiAgentPromptDrawer(
        aggregatePromptFindings,
      );
      if (drawer) parts.push(drawer);
    }

    if (notRunEntries.length > 0) {
      parts.push(
        notRunEntries
          .map((e) => wrapSection(e.reviewer, e.content))
          .join("\n\n"),
      );
      parts.push(formatNotRunFooter(notRunEntries));
    }

    parts.push(footer);
    return parts.join("\n\n");
  };

  // Enforce GitHub's 65,536-char comment limit gracefully: trim optional outer
  // drawers first, then shrink cockpit rows, and if still oversized, trim prose
  // inside sections while ALWAYS preserving `loupe:section:*:start/end`,
  // `loupe:row:*`, and `loupe:summary:*` markers.
  let assembled = buildBody({ includeAggregatePrompt: true });
  if (assembled.length > MAX_COMBINED_COMMENT_CHARS) {
    assembled = buildBody({ includeAggregatePrompt: false });
  }
  if (
    assembled.length > MAX_COMBINED_COMMENT_CHARS &&
    unifiedFindings.length > 15
  ) {
    assembled = buildBody({
      includeAggregatePrompt: false,
      cockpitMaxRows: 15,
    });
  }
  if (
    assembled.length > MAX_COMBINED_COMMENT_CHARS &&
    unifiedFindings.length > 5
  ) {
    assembled = buildBody({
      includeAggregatePrompt: false,
      cockpitMaxRows: 5,
    });
  }
  if (assembled.length > MAX_COMBINED_COMMENT_CHARS) {
    assembled = compactOversizedSections(assembled, MAX_COMBINED_COMMENT_CHARS);
  }
  return assembled;
}

/**
 * Trim verbose prose inside `<!-- loupe:section:*:start/end -->` blocks when a
 * combined summary still exceeds GitHub's comment size limit, while strictly
 * preserving every structural marker (`loupe:section`, `loupe:row`, `loupe:summary`).
 */
function compactOversizedSections(body: string, maxChars: number): string {
  if (body.length <= maxChars) return body;
  const sectionRe =
    /(<!-- loupe:section:([^\s]+):start -->\n)([\s\S]*?)(\n<!-- loupe:section:\2:end -->)/g;
  const extractSections = (text: string) => {
    const list: {
      readonly full: string;
      readonly reviewer: string;
      readonly start: string;
      readonly content: string;
      readonly end: string;
    }[] = [];
    for (const m of text.matchAll(sectionRe)) {
      if (m[1] && m[2] && m[3] !== undefined && m[4]) {
        list.push({
          full: m[0],
          reviewer: m[2],
          start: m[1],
          content: m[3],
          end: m[4],
        });
      }
    }
    return list;
  };

  const stripFindingsFromRowMarker = (marker: string): string => {
    const parsed = parseSummaryRow(marker);
    if (!parsed || !parsed.findings || parsed.findings.length === 0) {
      return marker;
    }
    const { findings: _dropped, ...rest } = parsed;
    return encodeSummaryRow(rest);
  };

  const trimSectionsPass = (
    input: string,
    perSectionMin: number,
    proseMin: number,
    stripRowFindings: boolean,
  ): string => {
    const sections = extractSections(input);
    if (sections.length === 0) return input;
    const overflow = input.length - maxChars;
    if (overflow <= 0) return input;
    const totalSectionChars = sections.reduce(
      (s, x) => s + x.content.length,
      0,
    );

    let result = input;
    for (const sec of sections) {
      if (result.length <= maxChars) break;
      const share = Math.ceil(
        (sec.content.length / Math.max(1, totalSectionChars)) *
          (overflow + 512),
      );
      const targetLen = Math.max(perSectionMin, sec.content.length - share);
      const rawMarkers = [...sec.content.matchAll(/<!-- loupe:[^>]*-->/g)]
        .map((m) => m[0])
        .filter(
          (marker) =>
            !stripRowFindings ||
            (!marker.startsWith("<!-- loupe:patches:") &&
              !marker.startsWith("<!-- loupe:partial-patches:")),
        )
        .map((marker) =>
          stripRowFindings ? stripFindingsFromRowMarker(marker) : marker,
        );
      const markerTail =
        rawMarkers.length > 0 ? `\n\n${rawMarkers.join("\n")}` : "";
      const strippedProse = sec.content
        .replace(/<!-- loupe:[^>]*-->/g, "")
        .trim();
      const note = "\n\n_(section trimmed to fit GitHub comment limit)_";
      const allowedProse = Math.max(
        proseMin,
        targetLen - markerTail.length - note.length,
      );
      const nextProse =
        proseMin === 0 && targetLen <= markerTail.length + note.length
          ? "_(section trimmed to fit GitHub comment limit)_"
          : strippedProse.length > allowedProse
            ? `${strippedProse.slice(0, allowedProse).trimEnd()}${note}`
            : strippedProse;
      const nextContent = `${nextProse}${markerTail}`.trim();
      if (nextContent.length < sec.content.length) {
        result = result.replace(
          sec.full,
          `${sec.start}${nextContent}${sec.end}`,
        );
      }
    }
    return result;
  };

  // Pass 1: Gentle proportional trim keeping readable section snippets.
  let result = trimSectionsPass(body, 400, 120, false);
  if (result.length <= maxChars) return result;

  // Pass 2: Aggressive trim + drop heavy `findings` arrays from `loupe:row` markers.
  result = trimSectionsPass(result, 0, 0, true);
  if (result.length <= maxChars) return result;

  // Pass 3: Marker-safe minimal fallback so GitHub never rejects the comment with 422.
  const firstHeading =
    result
      .split("\n")
      .find((line) => line.startsWith("#"))
      ?.trim() ?? "## 🔍 Loupe review";
  const sections = extractSections(result);
  const minimalSections = sections.map((sec) => {
    const summaryMarkers = [
      ...sec.content.matchAll(
        /<!-- loupe:summary:[^\s]+ (?:sha=[0-9a-f]{40}(?: degraded=1 attemptedSha=[0-9a-f]{7,40})?|degraded=1 attemptedSha=[0-9a-f]{7,40}) -->|<!-- loupe:baseline-reset:[^\s]+ -->/g,
      ),
    ].map((m) => m[0]);
    const compactRows = [
      ...sec.content.matchAll(/<!-- loupe:row:\{[\s\S]*?\} -->/g),
    ].map((m) => stripFindingsFromRowMarker(m[0]));
    const inner = [...compactRows, ...summaryMarkers].join("\n");
    return `${sec.start}${inner || "_(trimmed)_"}${sec.end}`;
  });
  const minimalWithRows = [
    firstHeading,
    "_(Summary compacted to fit GitHub's 65,536-character comment limit. See inline review comments for full details.)_",
    ...minimalSections,
  ].join("\n\n");
  if (minimalWithRows.length <= maxChars) return minimalWithRows;

  // Extreme fallback: drop `loupe:row` metadata and keep only `loupe:summary:*` markers.
  const summaryMarkersOnly = [
    ...new Set(
      [
        ...result.matchAll(
          /<!-- loupe:summary:[^\s]+ (?:sha=[0-9a-f]{40}(?: degraded=1 attemptedSha=[0-9a-f]{7,40})?|degraded=1 attemptedSha=[0-9a-f]{7,40}) -->|<!-- loupe:baseline-reset:[^\s]+ -->/g,
        ),
      ].map((m) => m[0]),
    ),
  ];
  const bareFallback = [
    firstHeading,
    "_(Summary compacted to fit GitHub's comment limit.)_",
    ...summaryMarkersOnly,
  ].join("\n\n");
  if (bareFallback.length <= maxChars) return bareFallback;

  const markerBlock = summaryMarkersOnly.join("\n");
  if (markerBlock.length <= maxChars) return markerBlock;
  return bareFallback.slice(0, maxChars);
}

function inferLegacySummaryRow(
  reviewer: string,
  content: string,
  ref?: PullRef,
  scope?: string,
): CombinedSummaryRow {
  const sha =
    shaFromMarker(content, summaryMarkerPrefix(reviewer, scope)) ??
    (scope ? shaFromMarker(content, summaryMarkerPrefix(reviewer)) : undefined);
  const commitUrl =
    sha && ref
      ? `https://github.com/${ref.owner}/${ref.repo}/commit/${sha}`
      : undefined;
  const statMatch = content
    .split("\n")
    .map((l) => l.trim())
    .find((l) => /^(?:(?:🔴|🟡|🔵) \d+|✅ [Nn]o issues)(?: · .+)?$/.test(l));
  if (statMatch) {
    const parts = statMatch.split(" · ");
    const scope = parts.find((p) => /^\d+ files?$/.test(p)) ?? "\u2014";
    const verdict = parts
      .filter((p) => !/^\d+ files?$/.test(p))
      .map((p) => (p === "✅ no issues" ? "✅ No issues" : p))
      .join(" · ");
    return {
      verdict: verdict || "✅ No issues",
      scope,
      ...(sha ? { sha } : {}),
      ...(commitUrl ? { commitUrl } : {}),
    };
  }
  if (content.includes("⏳ Running")) {
    return { verdict: "⏳ Running", scope: "-", running: true };
  }
  if (content.includes("⚠️ Reviewer failed:")) {
    return { verdict: "⚠️ Failed", scope: "\u2014", failed: true };
  }
  if (content.includes("⏸️ Skipped:")) {
    return { verdict: "⏸️ Skipped", scope: "\u2014", skipped: true };
  }
  if (content.includes("_Not run:")) {
    return { verdict: "➖ Not run", scope: "\u2014", notRun: true };
  }
  return {
    verdict: "Previous review",
    scope: "\u2014",
    ...(sha ? { sha } : {}),
    ...(commitUrl ? { commitUrl } : {}),
  };
}

/** Rebuild the combined summary layout and overview table from the final sections. */
export function refreshCombinedOverview(
  body: string,
  ref?: PullRef,
  opts?: { readonly scope?: string },
): string {
  const sections: CombinedSectionEntry[] = [];
  for (const match of body.matchAll(
    /<!-- loupe:section:([^\s]+):start -->\n([\s\S]*?)\n<!-- loupe:section:\1:end -->/g,
  )) {
    const reviewer = match[1];
    const content = match[2];
    if (!reviewer || content === undefined) continue;
    const row =
      parseSummaryRow(content) ??
      inferLegacySummaryRow(reviewer, content, ref, opts?.scope);
    sections.push({
      reviewer,
      row,
      content,
      unchanged: content.includes("> ℹ️ Not updated in this run."),
    });
  }
  if (sections.length === 0) return body;
  return assembleCombinedSummary(sections, ref, opts);
}

type RenderReviewBodyInput = {
  readonly ref: PullRef;
  readonly title: string;
  readonly reviewerName: string;
  readonly verdict: string;
  readonly scope: string;
  readonly stats: string;
  readonly review: ReviewOutput;
  readonly inline: readonly Finding[];
  readonly inlineUrls: ReadonlyMap<Finding, string>;
  readonly overflow: readonly Finding[];
  readonly uncertain?: readonly Finding[];
  readonly commentCap?: number;
  readonly dropped: readonly Note[];
  readonly demotedBy422?: readonly Finding[];
  /** Unanchored blockers carried forward from a prior summary on delta runs. */
  readonly carriedUnanchoredBlockers?: number;
  /** Partial run (scope-filtered or partial-patch skip): emit delta marker so combined summaries never clear prior unanchored blockers. */
  readonly preservePriorUnanchored?: boolean;
  /** Protected state marker appended in the standalone footer (survives 65k cap). */
  readonly standaloneStateMarker?: string;
  /** Compact persisted per-file patch-id marker (or partial non-truncated marker on turn-capped runs). */
  readonly patchesMarker?: string;
  /** Consecutive turn-capped-only degraded streak persisted on the summary row. */
  readonly truncatedStreak?: number;
  /** True when the degraded checkpoint advanced to `headSha` after repeated turn-capped runs. */
  readonly truncatedCheckpointAdvanced?: boolean;
  readonly diagnostics: ReviewDiagnostics | undefined;
  readonly degraded: boolean;
  readonly headSha: string;
  readonly priorSha?: string;
  readonly resolvedCount?: number;
  readonly knownPaths?: readonly string[];
  readonly blastRadius?: BlastRadiusDiagram;
  readonly commitUrl: string;
  readonly summaryTag: string;
  /** True when rendered for the multi-reviewer combined summary comment. */
  readonly combined: boolean;
};

function formatDrawerModelSuffix(f: Finding): string {
  const models =
    f.consensus && f.consensus.agreedModels.length > 0
      ? formatModelList(f.consensus.agreedModels)
      : f.model
        ? [formatModelDisplay(f.model)].filter(Boolean)
        : [];
  if (models.length === 0) return "";
  return ` (${models.map((m) => `\`${m}\``).join(", ")})`;
}

/** Escape raw HTML `<details>`/`<summary>` tags outside code spans/fences so model text cannot break out of a wrapper drawer. */
function escapeDetailsMarkup(markdown: string): string {
  return markdown.replace(
    /(```[\s\S]*?```|`[^`\n]+`)|<(\/?(?:details|summary)\b[^>]*)>/gi,
    (match, code: string | undefined, tag: string | undefined) =>
      code !== undefined ? match : `&lt;${tag ?? ""}&gt;`,
  );
}

/** Assemble the rich Markdown review body from the structured review output. */
function renderReviewBody(input: RenderReviewBodyInput): string {
  const {
    ref,
    title,
    reviewerName,
    verdict,
    scope,
    stats,
    review,
    inline,
    inlineUrls,
    overflow,
    uncertain = [],
    commentCap,
    dropped,
    demotedBy422 = [],
    carriedUnanchoredBlockers = 0,
    preservePriorUnanchored = false,
    standaloneStateMarker,
    patchesMarker,
    truncatedStreak,
    truncatedCheckpointAdvanced,
    diagnostics,
    degraded,
    headSha,
    priorSha,
    resolvedCount,
    knownPaths = [],
    blastRadius,
    commitUrl,
    summaryTag,
    combined,
  } = input;
  const shortSha = headSha.slice(0, 7);
  const commitLink = `[\`${shortSha}\`](${commitUrl})`;
  const checked = review.checked ?? [];
  const counts = countSeverities(inline, review, overflow, demotedBy422);
  const currentUnanchoredBlockers = [
    ...overflow,
    ...review.concerns,
    ...demotedBy422,
  ].filter((item) => item.severity === "blocker").length;
  const unanchoredBlockers =
    currentUnanchoredBlockers + Math.max(0, carriedUnanchoredBlockers);
  const isDeltaRun =
    diagnostics !== undefined && diagnostics.incremental !== "full";
  const deltaMarker =
    isDeltaRun || preservePriorUnanchored ? DELTA_RUN_MARKER : "";
  const filteredCleanSummary =
    counts.blockers + counts.warnings + counts.nits === 0 &&
    dropped.length === 0
      ? synthesizeFilteredCleanSummary(diagnostics)
      : undefined;
  const takeaway = filteredCleanSummary
    ? truncateCleanly(filteredCleanSummary, SUMMARY_TAKEAWAY_MAX_CHARS)
    : summaryTakeaway(review.summary);

  const sortedInline = [...inline, ...demotedBy422]
    .map((finding, index) => ({ finding, index }))
    .sort(
      (a, b) =>
        severityRank(a.finding.severity) - severityRank(b.finding.severity) ||
        a.index - b.index,
    )
    .map(({ finding }) => finding);

  const singleFallbackModel =
    diagnostics?.model &&
    !(diagnostics.panelModels && diagnostics.panelModels.length >= 2)
      ? diagnostics.model
      : undefined;
  const demotedSet = new Set(demotedBy422);
  const persistedFindings: SummaryFindingRow[] = sortedInline
    .slice(0, MAX_PERSISTED_FINDINGS_PER_ROW)
    .map((f) => {
      const threadUrl = inlineUrls.get(f);
      const brief = truncateCleanly(findingLead(f.body), 160);
      const rawModel = f.model ?? singleFallbackModel;
      const cleanFindingModel = rawModel ? formatModelDisplay(rawModel) : "";
      const cleanVerifier = f.verifiedBy
        ? formatModelDisplay(f.verifiedBy)
        : "";
      return {
        severity: f.severity,
        path: f.path,
        line: f.line,
        ...(f.startLine !== undefined ? { startLine: f.startLine } : {}),
        title: truncateCleanly(f.title?.trim() || findingLead(f.body), 200),
        ...(threadUrl ? { url: threadUrl } : {}),
        diffUrl: diffAnchorUrl(ref, f.path, f.line),
        ...(!demotedSet.has(f) && f.suggestion !== undefined
          ? { hasSuggestion: true }
          : {}),
        ...(f.proof !== undefined ? { hasProof: true } : {}),
        ...(brief ? { bodyBrief: brief } : {}),
        ...(f.consensus !== undefined ? { consensus: f.consensus } : {}),
        ...(cleanFindingModel ? { model: cleanFindingModel } : {}),
        ...(cleanVerifier ? { verifiedBy: cleanVerifier } : {}),
      };
    });
  const batchableSuggestions = countBatchableSuggestions(inline);

  // In a combined summary, clean reviewers group into one shared `<details>`
  // drawer in `assembleCombinedSummary` so findings stand out immediately.
  // Deterministic `blastRadius` drawers attach only to expanded sections to
  // avoid duplicating blast-radius maps across clean reviewers or nesting
  // `<details>` blocks inside `Passed reviewer details`.
  const isCleanCollapsible =
    combined &&
    inline.length === 0 &&
    overflow.length === 0 &&
    uncertain.length === 0 &&
    review.concerns.length === 0 &&
    dropped.length === 0 &&
    !degraded &&
    !review.diagram &&
    !/<\/?details\b/i.test(review.summary);

  const cleanRowModel = diagnostics?.model
    ? formatModelDisplay(diagnostics.model)
    : undefined;
  const cleanRowPanelModels =
    diagnostics?.panelModels && diagnostics.panelModels.length > 0
      ? formatModelList(diagnostics.panelModels)
      : undefined;
  const cleanRowVerifyModels =
    diagnostics && diagnostics.verify !== "skipped"
      ? formatModelList(
          diagnostics.verifyModels && diagnostics.verifyModels.length > 0
            ? diagnostics.verifyModels
            : diagnostics.verifyModel
              ? [diagnostics.verifyModel]
              : [],
        )
      : [];
  const cleanRowVerifyModel = cleanRowVerifyModels[0];

  const rowMarker = encodeSummaryRow({
    verdict,
    scope,
    ...(takeaway ? { takeaway } : {}),
    sha: headSha,
    commitUrl,
    ...(priorSha && priorSha !== headSha ? { priorSha } : {}),
    ...(resolvedCount !== undefined && resolvedCount > 0
      ? { resolvedCount }
      : {}),
    ...(batchableSuggestions > 0 ? { batchableSuggestions } : {}),
    blockers: counts.blockers,
    ...(counts.blockers > 0 || unanchoredBlockers > 0
      ? { unanchoredBlockers }
      : {}),
    warnings: counts.warnings,
    nits: counts.nits,
    ...(degraded ? { degraded: true } : {}),
    ...(!truncatedCheckpointAdvanced && truncatedStreak !== undefined
      ? { truncatedStreak }
      : {}),
    ...(degraded && truncatedCheckpointAdvanced
      ? { truncatedCheckpointAdvanced: true }
      : {}),
    clean: isCleanCollapsible,
    ...(cleanRowModel ? { model: cleanRowModel } : {}),
    ...(cleanRowPanelModels && cleanRowPanelModels.length > 0
      ? { panelModels: cleanRowPanelModels }
      : {}),
    ...(cleanRowVerifyModel ? { verifyModel: cleanRowVerifyModel } : {}),
    ...(cleanRowVerifyModels.length > 1
      ? { verifyModels: cleanRowVerifyModels }
      : {}),
    ...(persistedFindings.length > 0 ? { findings: persistedFindings } : {}),
  });

  if (isCleanCollapsible) {
    const rawSummary = review.summary.trim();
    const inner: string[] = [
      `#### **${reviewerName}** · ${scope}`,
      filteredCleanSummary ?? (rawSummary || "No issues found."),
    ];
    if (filteredCleanSummary && rawSummary) {
      const safeSummary = escapeDetailsMarkup(rawSummary);
      if (safeSummary.includes("\n")) {
        const quoted = safeSummary
          .split(/\r?\n/)
          .map((line) => (line ? `> ${line}` : ">"))
          .join("\n");
        inner.push(`> _Pre-filter reviewer note:_\n>\n${quoted}`);
      } else {
        inner.push(`> _Pre-filter reviewer note:_ ${safeSummary}`);
      }
    }
    if (checked.length > 0) {
      inner.push(
        `**Checked**\n${checked.map((c) => `- ${c.replace(/\s+/g, " ").trim()}`).join("\n")}`,
      );
    }
    if (review.highlights.length > 0) {
      inner.push(
        `**Highlights**\n${review.highlights.map((h) => `- ✅ ${h}`).join("\n")}`,
      );
    }
    inner.push(renderCompactMetaLine(diagnostics, commitLink));
    inner.push(
      [
        rowMarker,
        ...(deltaMarker ? [deltaMarker] : []),
        ...(patchesMarker ? [patchesMarker] : []),
        ...(summaryTag ? [summaryTag] : []),
      ].join("\n"),
    );
    return inner.join("\n\n");
  }

  const standaloneModelSummary = diagnostics
    ? formatDiagnosticsModelSummary(diagnostics)
    : undefined;
  const standaloneSub = standaloneModelSummary
    ? `${scope} · ${standaloneModelSummary}`
    : scope;
  const parts: string[] = [
    combined
      ? `### ${reviewerName} · ${stats}`
      : `## 🔍 ${title} · ${verdict}\n\n<sub>${standaloneSub}</sub>`,
  ];
  if (!combined) {
    const singleBanner = renderSummaryAlertBanner({
      blockers: counts.blockers,
      failed: 0,
      degraded: degraded ? 1 : 0,
      ranCount: 1,
    });
    if (singleBanner) parts.push(singleBanner);
    const singleProgress = renderProgressStrip(
      [
        {
          reviewer: reviewerName,
          row: {
            verdict,
            scope,
            sha: headSha,
            ...(priorSha && priorSha !== headSha ? { priorSha } : {}),
            ...(resolvedCount !== undefined && resolvedCount > 0
              ? { resolvedCount }
              : {}),
          },
          content: "",
        },
      ],
      inline.length +
        overflow.length +
        demotedBy422.length +
        review.concerns.length,
      ref,
    );
    if (singleProgress) parts.push(singleProgress);
  }
  if (filteredCleanSummary) {
    parts.push(filteredCleanSummary);
    if (review.summary.trim()) {
      const summaryText = escapeDetailsMarkup(
        knownPaths.length > 0
          ? enrichMarkdownCitations(review.summary.trim(), {
              owner: ref.owner,
              repo: ref.repo,
              headSha,
              knownPaths,
            }).markdown
          : review.summary.trim(),
      );
      parts.push(
        `<details><summary>Pre-filter reviewer summary</summary>\n\n${summaryText}\n\n</details>`,
      );
    }
  } else if (review.summary.trim()) {
    const summaryText =
      knownPaths.length > 0
        ? enrichMarkdownCitations(review.summary.trim(), {
            owner: ref.owner,
            repo: ref.repo,
            headSha,
            knownPaths,
          }).markdown
        : review.summary.trim();
    parts.push(summaryText);
  }
  const renderFindingDrawer = (
    heading: string,
    items: readonly Finding[],
  ): string => {
    const rawItems = items
      .map((f) => {
        const safePath = neutralizeMarkers(f.path);
        const safeBody = escapeDetailsMarkup(neutralizeMarkers(f.body));
        const itemText = `- \`${safePath}:${f.line}\` [${f.severity}]${formatDrawerModelSuffix(f)} ${safeBody}`;
        return knownPaths.length > 0
          ? enrichMarkdownCitations(itemText, {
              owner: ref.owner,
              repo: ref.repo,
              headSha,
              knownPaths,
            }).markdown
          : itemText;
      })
      .join("\n");
    return `<details><summary>${heading}</summary>\n\n${rawItems}\n\n</details>`;
  };
  if (uncertain.length > 0) {
    parts.push(
      renderFindingDrawer(
        "Lower-confidence findings (raised by a minority of models)",
        uncertain,
      ),
    );
  }
  if (overflow.length > 0) {
    const cap = commentCap ?? 10;
    parts.push(
      renderFindingDrawer(
        `Additional findings (ranked below the ${cap}-comment cap)`,
        overflow,
      ),
    );
  }

  // Render PR-level concerns as native GitHub Alerts matching severity.
  if (review.concerns.length > 0) {
    parts.push(
      `#### PR-level concerns\n\n${review.concerns
        .map((c) =>
          renderConcernAlert(c, {
            ref,
            headSha,
            knownPaths,
          }),
        )
        .join("\n\n")}`,
    );
  }
  // In combined multi-reviewer summaries, the top-level "Findings to address"
  // Triage Cockpit is the single findings table; omit redundant per-reviewer tables.
  if (!combined && inline.length > 0) {
    parts.push(renderFindingsTable(inline, ref, headSha, inlineUrls));
    if (batchableSuggestions >= 2) {
      parts.push(
        `<sub>💡 ${batchableSuggestions} committable suggestions can be applied together via <strong>Add suggestion to batch</strong> in Files changed.</sub>`,
      );
    }
  }
  if (review.highlights.length > 0) {
    parts.push(
      `#### Highlights\n${review.highlights.map((h) => `- ✅ ${h}`).join("\n")}`,
    );
  }
  let blastRadiusDrawer: string | undefined;
  if (review.diagram) {
    parts.push("```mermaid\n" + review.diagram + "\n```");
  } else if (blastRadius) {
    blastRadiusDrawer = renderBlastRadiusDrawer(blastRadius);
    parts.push(blastRadiusDrawer);
  }
  if (dropped.length > 0) {
    const noteLabels = compactPathLabels(dropped.map((f) => f.path));
    parts.push(
      `<details><summary>Other notes (${dropped.length})</summary>\n\n${dropped
        .map((f) => {
          const shortPath = noteLabels.get(f.path) ?? f.path;
          const displayAnchor =
            f.line === undefined ? shortPath : `${shortPath}:${f.line}`;
          const link = formatLocationLink(
            displayAnchor,
            anchorLabel(f),
            blobLineUrl(ref, headSha, f.path, f.line),
          );
          const unanchored = f.line === undefined ? " _unanchored_" : "";
          const noteTitle = f.title
            ? ` · **${neutralizeMarkers(f.title)}**`
            : "";
          const noteModelLabel = f.model ? formatModelDisplay(f.model) : "";
          const noteModel = noteModelLabel ? ` · \`${noteModelLabel}\`` : "";
          return `${SEV_EMOJI[f.severity]} **${SEV_LABEL[f.severity]}** · ${link}${unanchored}${noteTitle}${noteModel}\n\n${escapeDetailsMarkup(neutralizeMarkers(f.body.trim()))}`;
        })
        .join("\n\n---\n\n")}\n\n</details>`,
    );
  }
  if (diagnostics) {
    parts.push(renderDiagnostics(diagnostics, checked));
  } else if (checked.length > 0) {
    parts.push(renderCheckedDetails(checked));
  }
  let standalonePromptDrawer: string | undefined;
  if (!combined && persistedFindings.length > 0) {
    const promptDrawer = formatAggregateAiAgentPromptDrawer(
      persistedFindings.map((f) => ({
        severity: f.severity,
        reviewer: reviewerName,
        path: f.path,
        line: f.line,
        ...(f.startLine !== undefined ? { startLine: f.startLine } : {}),
        title: f.title,
        ...(f.bodyBrief !== undefined ? { bodyBrief: f.bodyBrief } : {}),
        ...(f.hasSuggestion !== undefined
          ? { hasSuggestion: f.hasSuggestion }
          : {}),
        ...(f.hasProof !== undefined ? { hasProof: f.hasProof } : {}),
      })),
    );
    if (promptDrawer) standalonePromptDrawer = promptDrawer;
  }
  if (combined) {
    parts.push(`<sub>Commit: ${commitLink}</sub>`);
    parts.push(
      [
        rowMarker,
        ...(deltaMarker ? [deltaMarker] : []),
        ...(patchesMarker ? [patchesMarker] : []),
        ...(summaryTag ? [summaryTag] : []),
      ].join("\n"),
    );
    return parts.join("\n\n");
  }

  const MAX_STANDALONE_SUMMARY_CHARS = 65_000;
  const hasFindings = counts.blockers + counts.warnings + counts.nits > 0;
  const actionHint = hasFindings
    ? "Use <kbd>@loupe fix</kbd> to address open findings, or mention <kbd>@loupe</kbd> to ask about this PR."
    : "Mention <kbd>@loupe</kbd> to ask about this PR, or <kbd>@loupe review</kbd> to re-run.";
  const protectedMarkers = [
    rowMarker,
    ...(deltaMarker ? [deltaMarker] : []),
    ...(patchesMarker ? [patchesMarker] : []),
    ...(standaloneStateMarker ? [standaloneStateMarker] : []),
    ...(summaryTag ? [summaryTag] : []),
  ].join("\n");
  const standaloneFooter = `<sub>Reviewed ${commitLink} · ${actionHint}</sub>\n\n${protectedMarkers}`;

  const joinStandalone = (bodyParts: readonly string[]): string =>
    [...bodyParts, standaloneFooter].join("\n\n");

  const withPrompt = standalonePromptDrawer
    ? [...parts, standalonePromptDrawer]
    : parts;
  let candidate = joinStandalone(withPrompt);
  if (candidate.length <= MAX_STANDALONE_SUMMARY_CHARS) return candidate;

  // Drop optional aggregate AI prompt drawer first.
  candidate = joinStandalone(parts);
  if (candidate.length <= MAX_STANDALONE_SUMMARY_CHARS) return candidate;

  // Next drop optional deterministic blast-radius drawer if present.
  let bodyParts = parts;
  if (blastRadiusDrawer) {
    bodyParts = parts.filter((p) => p !== blastRadiusDrawer);
    candidate = joinStandalone(bodyParts);
    if (candidate.length <= MAX_STANDALONE_SUMMARY_CHARS) return candidate;
  }

  // Final marker-safe truncation preserving the footer, state marker, and summaryTag.
  const trimNote = "\n\n_(summary trimmed to fit GitHub comment limit)_";
  const bodyOnly = bodyParts.join("\n\n");
  const footerBlock = `\n\n${standaloneFooter}`;
  const maxBody = Math.max(
    0,
    MAX_STANDALONE_SUMMARY_CHARS - trimNote.length - footerBlock.length,
  );
  if (maxBody > 0) {
    return `${bodyOnly.slice(0, maxBody).trimEnd()}${trimNote}${footerBlock}`;
  }
  const minimalFooter = [
    ...(standaloneStateMarker ? [standaloneStateMarker] : []),
    ...(summaryTag ? [summaryTag] : []),
  ].join("\n");
  const maxHead = Math.max(
    0,
    MAX_STANDALONE_SUMMARY_CHARS -
      (minimalFooter ? minimalFooter.length + 2 : 0),
  );
  const head = (parts[0] ?? `## 🔍 ${title}`).slice(0, maxHead);
  return minimalFooter
    ? head
      ? `${head}\n\n${minimalFooter}`
      : minimalFooter
    : head;
}

/**
 * The cleanup scope for prior-comment snapshotting: `undefined` = every marked
 * comment of this reviewer, otherwise only those paths, plus any path
 * that no longer exists at head. A thread anchored at a vanished path (renamed
 * or deleted since it was posted) can never be superseded by a scoped refresh,
 * so it is swept regardless of scope rather than stranded forever. Threads on
 * paths that still exist stay bound to the scope filter.
 */
function scopeFor(
  refreshPaths: ReadonlySet<string> | undefined,
  headPaths: ReadonlySet<string> | undefined,
): ((path: string) => boolean) | undefined {
  // An empty refresh set means "clean up nothing"; keep that strictness.
  if (!refreshPaths) return undefined;
  if (refreshPaths.size === 0) return () => false;
  if (!headPaths) return (path) => refreshPaths.has(path);
  return (path) => refreshPaths.has(path) || !headPaths.has(path);
}

/**
 * Resolve or delete this reviewer's prior loupe comments anchored at paths that
 * no longer exist at head after a rename or deletion, where no scoped
 * refresh can ever reach them. Best-effort: failures leave threads in place.
 */
export async function cleanupStrandedThreads(
  octokit: Octokit,
  ref: PullRef,
  headPaths: ReadonlySet<string>,
  logger: Logger,
  options?: {
    signal?: AbortSignal;
    reviewerName?: string;
    priorComments?: PriorComments;
    /** Reason rendered in the `loupe:stranded-cleared` reply on unresolvable threads. */
    clearedReason?: StrandedClearedReason;
    /** Revalidate this head before cleanup and stamp it on clearance replies. */
    headSha?: string;
    /** Optional comment scope isolating thread ownership across concurrent workflows. */
    commentScope?: string;
  },
): Promise<CleanupPriorResult> {
  const policy = options?.priorComments ?? "resolve";
  if (policy === "keep") return { clearedThreadIds: [], sweptCount: 0 };
  const snapshot = await snapshotPriorComments(
    octokit,
    ref,
    options?.reviewerName,
    policy,
    logger,
    (path) => !headPaths.has(path),
    options?.commentScope,
  );
  return cleanupPriorComments(octokit, ref, snapshot, logger, options?.signal, {
    ...(options?.clearedReason ? { reason: options.clearedReason } : {}),
    ...(options?.headSha ? { headSha: options.headSha } : {}),
  });
}

/**
 * Standalone (non-combined) scope-cleared publish: rewrite this reviewer's
 * active standalone summary to an explicit clean `Not run` row and zeroed
 * persisted state (keeping recorded review IDs for dismissal provenance), so a
 * prior `b: 1` summary no longer blocks stale `CHANGES_REQUESTED` dismissal
 * once the PR has no file left in scope. No-op without a prior summary unless
 * a scoped bot has an orphaned prior-head `CHANGES_REQUESTED` review for this
 * `(scope, reviewer)`.
 */
export async function clearScopeClearedStandaloneSummary(
  octokit: Octokit,
  ref: PullRef,
  opts: {
    readonly signal?: AbortSignal;
    readonly reviewerName?: string;
    readonly headSha: string;
    /** Unmatched `whenChanged`: also reset the delta baseline. */
    readonly resetBaseline?: boolean;
    /** Optional comment scope isolating standalone summaries across concurrent workflows. */
    readonly commentScope?: string;
  },
  logger: Logger,
): Promise<boolean> {
  const normalizedScope = normalizeCommentScope(opts.commentScope);
  const self = await getSelfLogin(octokit);
  const comments = await listIssueComments(octokit, ref);
  // Provenance: exact self actor AND Loupe's own protected footer structure.
  // Never rewrite (or import review IDs from) a comment that merely contains
  // a quoted summary prefix or state marker.
  let footer: ReturnType<typeof parseTrustedStandaloneFooter>;
  const prior = [...comments].reverse().find((comment) => {
    if (!isSameActor(comment.user?.login, self)) return false;
    const body = comment.body;
    if (
      typeof body !== "string" ||
      isAnyCombinedSummaryMarker(body) ||
      body.includes("<!-- loupe:summary:stale -->")
    ) {
      return false;
    }
    footer = parseTrustedStandaloneFooter(
      body,
      opts.reviewerName,
      normalizedScope,
    );
    return footer !== undefined;
  });
  const expectedReviewerKey = opts.reviewerName ?? "default";
  const activeScopedSummaries = comments.filter((comment) => {
    if (
      !isSameActor(comment.user?.login, self) ||
      typeof comment.body !== "string" ||
      comment.body.includes("<!-- loupe:summary:stale -->")
    ) {
      return false;
    }
    const parsed = parseAnyTrustedScopedSummary(comment.body);
    return (
      parsed !== undefined &&
      parsed.reviewer === expectedReviewerKey &&
      parsed.scope === normalizedScope
    );
  });
  if (!prior || !footer) {
    // No-op without a prior standalone summary unless this run has active
    // same-reviewer scoped summaries to retire or a scoped bot run has an
    // orphaned prior-head CHANGES_REQUESTED review for `(scope, reviewer)`
    // (e.g. a first run crashed after submitting the review and before writing
    // its summary). Creating the clearance summary only in those cases avoids
    // commenting on unrelated PRs while letting dismissal clear blockers.
    let hasOrphanedScopedReview = activeScopedSummaries.length > 0;
    if (
      !hasOrphanedScopedReview &&
      normalizedScope &&
      isBotLogin(self) &&
      typeof octokit.paginate === "function" &&
      typeof octokit.pulls?.listReviews === "function" &&
      typeof octokit.issues?.createComment === "function"
    ) {
      try {
        const res = await paginateWithTruncation<ListedPullReview>(
          octokit,
          octokit.pulls.listReviews,
          {
            owner: ref.owner,
            repo: ref.repo,
            pull_number: ref.pull_number,
            per_page: 100,
          },
        );
        if (!res.truncated) {
          const expectedReviewer = opts.reviewerName ?? "default";
          hasOrphanedScopedReview = res.items.some((r) => {
            if (
              r.state !== "CHANGES_REQUESTED" ||
              !isExactActor(r.user?.login, self) ||
              typeof r.body !== "string"
            ) {
              return false;
            }
            if (!isLoupeReviewMarkerBody(r.body.trim())) return false;
            const marker =
              parseLoupeReviewMarker(r.body) ??
              parseBlockerUpgradeMarker(r.body);
            if (
              !marker ||
              marker.scope !== normalizedScope ||
              marker.reviewer !== expectedReviewer
            ) {
              return false;
            }
            const reviewSha =
              (typeof r.commit_id === "string" && r.commit_id.length > 0
                ? r.commit_id
                : undefined) ?? marker.sha;
            return (
              reviewSha !== undefined && !shaMatches(reviewSha, opts.headSha)
            );
          });
        }
      } catch (err: unknown) {
        logger.warn(
          "Could not check for orphaned scoped reviews before standalone scope-cleared no-op",
          {
            reviewer: opts.reviewerName ?? "default",
            error: err instanceof Error ? err.message : String(err),
          },
        );
      }
    }
    if (!hasOrphanedScopedReview) {
      logger.info(
        "No trusted standalone summary to clear for scope-cleared reviewer",
        {
          reviewer: opts.reviewerName ?? "default",
        },
      );
      return false;
    }
  }
  const scopedReviewIds: number[] = [];
  for (const scopedComment of activeScopedSummaries) {
    if (typeof scopedComment.body !== "string") continue;
    const parsedScoped = parseAnyTrustedScopedSummary(scopedComment.body);
    if (parsedScoped?.state?.reviewIds) {
      scopedReviewIds.push(...parsedScoped.state.reviewIds);
    }
  }
  const reviewIds = mergePersistedReviewIds(
    footer?.state?.reviewIds ?? [],
    scopedReviewIds,
  );
  const title = opts.reviewerName
    ? `Loupe · ${opts.reviewerName}`
    : "Loupe review";
  const body = [
    `## 🔍 ${title}`,
    "➖ No changed files remain in this reviewer's scope; prior findings no longer apply.",
    ...(opts.resetBaseline
      ? [makeBaselineResetMarker(opts.reviewerName, normalizedScope)]
      : []),
    // Protected footer: adjacent marker lines, matching renderReviewBody.
    [
      encodeSummaryRow({
        verdict: "➖ Not run",
        scope: "No changed files in scope.",
        ...(opts.resetBaseline && FULL_SHA_HEX_RE.test(opts.headSha)
          ? { clearedSha: opts.headSha }
          : {}),
        notRun: true,
        blockers: 0,
        unanchoredBlockers: 0,
        warnings: 0,
        nits: 0,
      }),
      SCOPE_CLEARED_STUB_MARKER,
      encodeSummaryState({
        v: 1,
        reviewers: { [opts.reviewerName ?? "default"]: { b: 0, u: 0 } },
        ...(reviewIds.length > 0 ? { reviewIds } : {}),
      }),
      // A baseline reset must not stamp `sha=`: a later lookup that misses the
      // reset line would otherwise advance the baseline to this head.
      opts.resetBaseline
        ? makeShalessSummaryMarker(opts.reviewerName, normalizedScope)
        : makeSummaryMarker(opts.reviewerName, opts.headSha, normalizedScope),
    ].join("\n"),
  ].join("\n\n");
  opts.signal?.throwIfAborted();
  if (prior) {
    await octokit.issues.updateComment({
      ...requestSignal(opts.signal),
      owner: ref.owner,
      repo: ref.repo,
      comment_id: prior.id,
      body,
    });
    logger.info("Cleared scope-cleared reviewer summary", {
      reviewer: opts.reviewerName ?? "default",
    });
  } else {
    await octokit.issues.createComment({
      ...requestSignal(opts.signal),
      owner: ref.owner,
      repo: ref.repo,
      issue_number: ref.pull_number,
      body,
    });
    logger.info(
      "Created scope-cleared reviewer summary to clear orphaned review",
      {
        reviewer: opts.reviewerName ?? "default",
      },
    );
  }
  for (const scopedComment of activeScopedSummaries) {
    if (typeof scopedComment.body !== "string") continue;
    opts.signal?.throwIfAborted();
    try {
      await octokit.issues.updateComment({
        ...requestSignal(opts.signal),
        owner: ref.owner,
        repo: ref.repo,
        comment_id: scopedComment.id,
        body: `${scopedComment.body}\n\n> ℹ️ Superseded by empty-scope clearance.\n<!-- loupe:summary:stale -->`,
      });
    } catch (err) {
      logger.warn("Could not mark superseded scoped summary stale", {
        commentId: scopedComment.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return true;
}

export type PostedInlineComment = {
  readonly finding: Finding;
  readonly commentId?: number;
  readonly url?: string;
  readonly fingerprint?: string;
  readonly fid?: string;
  readonly keptExisting?: boolean;
};

export type PostReviewPublishMeta = {
  readonly postedComments: readonly PostedInlineComment[];
  /** Post-dismissal findings ranked below the comment cap. */
  readonly overflow?: readonly Finding[];
  readonly requestedChanges: boolean;
  readonly effectiveInline?: readonly Finding[];
  readonly effectiveDropped?: readonly Note[];
  readonly demotedBy422?: readonly Finding[];
  /** Numeric GitHub review IDs created with `event: "REQUEST_CHANGES"` in this publish. */
  readonly createdRequestChangesReviewIds?: readonly number[];
  /**
   * Thread IDs that received a fresh clearance reply stamped with this run's
   * head SHA (`Verified fixed`, stranded-cleared, dismissal-superseded). Stale
   * review dismissal trusts an unresolved bot-cleared thread only when it is in
   * this in-run set.
   */
  readonly clearedThreadIds?: readonly string[];
};

/**
 * Post inline findings as an empty-body review and create or update this
 * reviewer's persistent issue-comment summary. Uses REQUEST_CHANGES when any
 * finding is a blocker, otherwise COMMENT (never APPROVE). Under the default
 * `resolve` policy, prior open threads on reassessed paths are reconciled
 * statefully: matching unfixed threads stay open (preserving human replies,
 * editing in place on severity/body upgrades) and fixed threads receive a
 * `Verified fixed` reply before resolving.
 */
export type PostReviewOptions = {
  readonly signal?: AbortSignal;
  /**
   * Optional strict admission predicate (Option 1C) evaluated immediately
   * before every GitHub write mutation (`createReview`, thread reply, thread
   * resolve). Returning `false` aborts without dispatching new mutations.
   */
  readonly admitMutation?: () => boolean;
  readonly reviewerName?: string;
  /** PR head SHA to stamp in the marker (for incremental review next time). */
  readonly headSha: string;
  /**
   * Prior-comment cleanup scope: undefined = every marked comment of this
   * reviewer, empty set = clean up nothing, otherwise only those paths.
   */
  readonly refreshPaths?: ReadonlySet<string>;
  /**
   * Paths that exist at head (the full PR file list). A prior thread anchored
   * at any other path is stranded (file renamed or deleted) and is swept
   * regardless of scope.
   */
  readonly headPaths?: ReadonlySet<string>;
  /** Files in scope, for the stat line. */
  readonly fileCount: number;
  /** Findings demoted by the comment cap: counted in tallies, listed collapsed. */
  readonly overflow?: readonly Finding[];
  /** Ensemble minority findings listed in a collapsed drawer without inflating tallies. */
  readonly uncertain?: readonly Finding[];
  /** Inline comment cap used to label the collapsed overflow drawer. */
  readonly commentCap?: number;
  /** What to do with prior inline comments (default resolve). */
  readonly priorComments?: PriorComments;
  /** Run diagnostics for the summary; omitted = not rendered. */
  readonly diagnostics?: ReviewDiagnostics;
  /** Let a higher-level orchestrator publish one summary for all reviewers. */
  readonly deferSummary?: boolean;
  /** Prior reviewed SHA on incremental runs, used to render a re-review progress strip. */
  readonly priorSha?: string;
  /** Count of findings resolved by humans so far, for the re-review progress strip. */
  readonly resolvedCount?: number;
  /** Optional deterministic blast-radius Mermaid diagram when the reviewer did not emit one. */
  readonly blastRadius?: BlastRadiusDiagram;
  /** Working directory for reading HEAD files to compute stable code-context fingerprints. */
  readonly workdir?: string;
  /** PR diff files (fallback code context for fingerprints when workdir is absent). */
  readonly files?: readonly DiffFile[];
  /** Findings suppressed by cross-reviewer dedup so prior threads for them are not falsely marked fixed. */
  readonly suppressedFindings?: readonly Finding[];
  /** Findings that must be posted inline without being collapsed into `kept` prior threads (e.g. failed streaming upgrade fallbacks). */
  readonly forcePostFindings?: readonly Finding[];
  /** Per-file touched RIGHT-side lines in the incremental commit range (gates Verified fixed replies). */
  readonly touchedLinesByPath?: ReadonlyMap<string, ReadonlySet<number>>;
  /** Optional GitHub token used for shallow-clone fetches of priorSha when computing incremental touched lines. */
  readonly gitToken?: string;
  /** Compact per-file patch-id snapshot persisted for rebase-immune incremental skipping (omitted on degraded runs). */
  readonly patchState?: PersistedPatchState;
  /** Non-truncated completed file patch-ids persisted on `truncatedLegs`-only degraded runs. */
  readonly partialPatchState?: PersistedPatchState;
  /** Consecutive turn-capped-only degraded attempts stuck on the same baseline. */
  readonly truncatedStreak?: number;
  /** Advance `sha=` to `headSha` on a `truncatedLegs`-only degraded marker after hitting the replay cap. */
  readonly advanceDegradedCheckpoint?: boolean;
  /**
   * Ad-hoc scoped (`--dir`) run: read the latest reviewer-wide checkpoint at
   * publication and re-emit it verbatim (whether this scoped run was clean,
   * turn-capped, or hard-degraded) so files outside `--dir` are never skipped
   * and concurrent unfiltered updates on the same head are never clobbered.
   */
  readonly preserveScopedCheckpoint?: boolean;
  /** Optional callback receiving posted/kept inline comment metadata and REQUEST_CHANGES status. */
  readonly onPublishMeta?: (meta: PostReviewPublishMeta) => void;
  /**
   * Partial (scope-filtered) run: carry this reviewer's prior unanchored
   * blockers forward instead of letting this run's clean result clear them.
   */
  readonly preservePriorUnanchored?: boolean;
  /** Optional comment scope isolating summary and incremental baseline markers across concurrent workflows. */
  readonly commentScope?: string;
  /** Optional point-in-time `REVIEW_THREADS_QUERY` snapshot shared with resolved-thread filtering inside one serialized publish step. */
  readonly prefetchedReviewThreads?: ReviewThreadsSnapshot;
};

function priorReviewerSection(
  priorBody: string,
  reviewer: string,
  scope?: string,
): string | undefined {
  const escaped = reviewer.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const startRe = new RegExp(
    `^<!-- loupe:section:${escaped}:start -->\\r?$`,
    "m",
  );
  const endRe = new RegExp(`^<!-- loupe:section:${escaped}:end -->\\r?$`, "gm");
  const startMatch = startRe.exec(priorBody);
  if (startMatch) {
    const contentStart = startMatch.index + startMatch[0].length;
    endRe.lastIndex = contentStart;
    const endMatch = endRe.exec(priorBody);
    if (endMatch) {
      const extracted = priorBody.slice(contentStart, endMatch.index).trim();
      return isNoUpdateStub(extracted) ? undefined : extracted;
    }
  }

  // Legacy combined summaries had no section boundaries. Bound the section by
  // the next generated reviewer heading/footer; accept a SHA marker only when
  // it is actually inside those bounds, never one retained at the comment end.
  const heading = `## ${reviewer}\n\n`;
  const start = priorBody.indexOf(heading);
  if (start < 0) return undefined;
  const afterHeading = start + heading.length;
  const nextHeading = priorBody.indexOf("\n\n---\n\n## ", afterHeading);
  const footer = priorBody.indexOf("\n\n---\n\nUse `@loupe fix`", afterHeading);
  const combinedMarker = priorBody.indexOf(
    `\n\n${makeCombinedSummaryMarker(scope)}`,
    afterHeading,
  );
  const candidates = [nextHeading, footer, combinedMarker].filter(
    (index) => index >= 0,
  );
  const end =
    candidates.length > 0 ? Math.min(...candidates) : priorBody.length;
  const section = priorBody.slice(start, end).trim();
  const escapedKey = scopedReviewerKey(reviewer, scope).replace(
    /[.*+?^${}()|[\]\\]/g,
    "\\$&",
  );
  const marker = new RegExp(
    `<!-- loupe:summary:${escapedKey} (?:sha=[0-9a-f]{7,40}(?: degraded=1 attemptedSha=[0-9a-f]{7,40})?|degraded=1 attemptedSha=[0-9a-f]{7,40}) -->`,
  ).exec(section);
  return marker ? section : undefined;
}

/**
 * True for a combined-summary section body that carries no findings and should
 * be restored from the prior summary: either the `_Not run:` stub (a reviewer
 * with nothing to reassess) or the `Skipped:` stub (a pre-publish freshness
 * skip - findings were computed but not posted, so the section has no SHA
 * marker and no content worth keeping). Both would otherwise wipe the
 * reviewer's previous findings when the combined summary is upserted, since
 * the summary gate only blocks merged/closed PRs and a head-moved PR is still
 * open (issue #39).
 */
function isPendingStub(content: string): boolean {
  return content.trim().includes("<!-- loupe:stub:pending -->");
}

function isNoUpdateStub(content: string): boolean {
  const trimmed = content.trim();
  return (
    trimmed.includes("<!-- loupe:stub:not-run -->") ||
    trimmed.includes("<!-- loupe:stub:skipped -->") ||
    trimmed.includes("<!-- loupe:stub:pending -->") ||
    /^## [^\n]+\n\n_Not run: [^\n]*_$/s.test(trimmed) ||
    /^## [^\n]+\n\n\u23F8\uFE0F Skipped: /.test(trimmed)
  );
}

/**
 * A scope-cleared section: explicit `loupe:stub:scope-cleared` marker on a
 * clean `Not run` row (no failed/degraded/skipped/running flags, zero blockers).
 */
function isScopeClearedSection(
  content: string,
  row: CombinedSummaryRow,
): boolean {
  if (!content.includes(SCOPE_CLEARED_STUB_MARKER) || !row.notRun) {
    return false;
  }
  const c = rowCounts(row);
  return (
    !c.failed &&
    !c.degraded &&
    !c.skipped &&
    !c.running &&
    c.blockers === 0 &&
    (row.unanchoredBlockers ?? 0) === 0
  );
}

function markUnchangedSection(priorSection: string): string {
  const trimmed = priorSection.trim();
  if (trimmed.includes("> ℹ️ Not updated in this run.")) return trimmed;
  if (trimmed.endsWith("</details>")) {
    const closeIdx = trimmed.lastIndexOf("</details>");
    const before = trimmed.slice(0, closeIdx).trimEnd();
    return `${before}\n\n> ℹ️ Not updated in this run.\n</details>`;
  }
  return `${trimmed}\n\n> ℹ️ Not updated in this run.`;
}

function preserveSkippedSummarySections(
  body: string,
  priorBody?: string,
  ref?: PullRef,
  opts?: {
    readonly scope?: string;
    readonly supersededReviewers?: ReadonlySet<string>;
  },
): string {
  if (!priorBody) return body;
  const normalizedScope = normalizeCommentScope(opts?.scope);
  const supersededReviewers = opts?.supersededReviewers;

  const priorStateParsed = parseSummaryState(priorBody);
  const priorState =
    priorStateParsed.found && priorStateParsed.valid
      ? priorStateParsed.state
      : undefined;
  const presentReviewers = new Set<string>();

  // New combined summaries have explicit structural boundaries. Replace the
  // content inside a skipped reviewer's pair, and carry forward any unanchored
  // blockers recorded by the prior summary whenever the new section is not a
  // clean, non-degraded full reassessment (delta, failed, degraded, skipped,
  // running, or not-run).
  let marked = body.replace(
    /<!-- loupe:section:([^\s]+):start -->\n([\s\S]*?)\n<!-- loupe:section:\1:end -->/g,
    (section, reviewer: string, content: string) => {
      presentReviewers.add(reviewer);
      if (supersededReviewers?.has(reviewer)) {
        return section;
      }
      const priorSection = priorReviewerSection(
        priorBody,
        reviewer,
        normalizedScope,
      );
      if (isNoUpdateStub(content)) {
        if (priorSection) {
          // Preserve a prior completed section while a reviewer is still running on
          // a re-review so a later head-moved skip never loses prior findings.
          const preserved = isPendingStub(content)
            ? priorSection
            : markUnchangedSection(priorSection);
          return `<!-- loupe:section:${reviewer}:start -->\n${preserved}\n<!-- loupe:section:${reviewer}:end -->`;
        }
        const carriedFromState = extractPriorUnanchoredBlockers(
          "",
          priorState?.reviewers[reviewer],
        );
        if (carriedFromState > 0) {
          const updated = injectCarriedUnanchoredIntoSection(
            content,
            carriedFromState,
          );
          return `<!-- loupe:section:${reviewer}:start -->\n${updated}\n<!-- loupe:section:${reviewer}:end -->`;
        }
        return section;
      }
      const parsedRow = parseSummaryRow(content);
      const row =
        parsedRow ??
        inferLegacySummaryRow(reviewer, content, ref, normalizedScope);
      const counts = rowCounts(row);
      // A scope-cleared section (no PR file left in this reviewer's scope) is
      // an authoritative clean replacement: never carry prior unanchored
      // blockers over it.
      const cannotClearPriorUnanchored =
        !isScopeClearedSection(content, row) &&
        (content.includes(DELTA_RUN_MARKER) ||
          counts.failed ||
          counts.degraded ||
          counts.skipped ||
          counts.running ||
          Boolean(row.notRun));
      if (cannotClearPriorUnanchored) {
        const carried = extractPriorUnanchoredBlockers(
          priorSection ?? "",
          priorState?.reviewers[reviewer],
        );
        if (carried > 0) {
          const updated = injectCarriedUnanchoredIntoSection(content, carried);
          return `<!-- loupe:section:${reviewer}:start -->\n${updated}\n<!-- loupe:section:${reviewer}:end -->`;
        }
      }
      return section;
    },
  );

  // Preserve blocking/degraded/failed/skipped/running sections for reviewers
  // present in `priorBody` that are absent from this run (e.g. partial
  // `--reviewer` / `LOUPE_REVIEWER` runs) so they are never silently dropped.
  if (presentReviewers.size > 0) {
    const absentPreserved: string[] = [];
    for (const match of priorBody.matchAll(
      /<!-- loupe:section:([^\s]+):start -->\n([\s\S]*?)\n<!-- loupe:section:\1:end -->/g,
    )) {
      const reviewer = match[1];
      const content = match[2];
      if (
        !reviewer ||
        content === undefined ||
        presentReviewers.has(reviewer) ||
        supersededReviewers?.has(reviewer)
      ) {
        continue;
      }
      if (isNoUpdateStub(content)) continue;
      const parsedRow = parseSummaryRow(content);
      const row =
        parsedRow ??
        inferLegacySummaryRow(reviewer, content, ref, normalizedScope);
      const persisted = rowToPersistedReviewerState(row, content);
      const priorFooterState = priorState?.reviewers[reviewer];
      // A baseline-reset section must survive later partial updates: dropping
      // it would let lookups fall back to an older `sha=` marker and run a
      // delta that skips in-scope changes never reviewed.
      const shouldPreserve =
        isPersistedReviewerBlocking(persisted) ||
        (priorFooterState !== undefined &&
          isPersistedReviewerBlocking(priorFooterState)) ||
        (!parsedRow && row.verdict === "Previous review") ||
        hasMarkerLine(
          content,
          makeBaselineResetMarker(reviewer, normalizedScope),
        );
      if (shouldPreserve) {
        presentReviewers.add(reviewer);
        absentPreserved.push(
          `<!-- loupe:section:${reviewer}:start -->\n${markUnchangedSection(content)}\n<!-- loupe:section:${reviewer}:end -->`,
        );
      }
    }
    if (absentPreserved.length > 0) {
      marked = `${marked.trimEnd()}\n\n${absentPreserved.join("\n\n")}`;
    }
  }

  // Backward compatibility for callers/new bodies created before section
  // boundaries were introduced.
  return marked.replace(
    /## ([^\n]+)\n\n(_Not run: [^\n]*_|\u23F8\uFE0F Skipped: [^\n]*)(?=\n\n---|$)/g,
    (stub, reviewer: string) => {
      const priorSection = priorReviewerSection(
        priorBody,
        reviewer,
        normalizedScope,
      );
      return priorSection ? markUnchangedSection(priorSection) : stub;
    },
  );
}

export type UpsertCombinedSummaryOptions = {
  readonly signal?: AbortSignal;
  /** Numeric GitHub review IDs created with `event: "REQUEST_CHANGES"` in this run. */
  readonly createdReviewIds?: readonly number[];
  /** Optional comment scope isolating this combined summary from sibling workflows. */
  readonly scope?: string;
  /** Receive the merged summary before attempting the GitHub write. */
  readonly onPreparedBody?: (body: string) => void;
  /**
   * Optional admission gate checked immediately before each GitHub write
   * mutation. When it returns `false`, the write is rejected so a superseded
   * or closed run cannot overwrite a newer summary after comment discovery.
   */
  readonly admitMutation?: (
    stage?: "summary" | "cleanup",
  ) => boolean | Promise<boolean>;
};

export type UpsertCombinedSummaryResult = {
  /** Final combined summary body written to GitHub. */
  readonly body: string;
  /** True when the issue-comments scan hit the pagination cap while merging prior summaries. */
  readonly truncated: boolean;
};

type ListedIssueComment = {
  readonly id: number;
  readonly node_id?: string | null;
  readonly body?: string | null;
  readonly created_at?: string;
  readonly updated_at?: string;
  readonly user?: { readonly login?: string | null } | null;
};

/** Create or update the single summary assembled after parallel reviewers finish. */
export async function upsertCombinedSummary(
  octokit: Octokit,
  ref: PullRef,
  body: string,
  opts?: UpsertCombinedSummaryOptions,
): Promise<UpsertCombinedSummaryResult> {
  const scope = normalizeCommentScope(opts?.scope);
  const scopeOpts = scope ? { scope } : undefined;
  const self = await getSelfLogin(octokit);
  const { items: comments, truncated: commentsTruncated } =
    await paginateWithTruncation<ListedIssueComment>(
      octokit,
      octokit.issues.listComments,
      {
        owner: ref.owner,
        repo: ref.repo,
        issue_number: ref.pull_number,
        per_page: 100,
      },
    );
  const selfComments = comments.filter((comment) =>
    isExactActor(comment.user?.login, self),
  );
  const orderedSelfComments = orderSummaryCommentsByRecency(selfComments, self);
  // Only a comment with Loupe's own combined-summary structure (heading first,
  // matching scope marker as the last line) is the prior summary. Choose the
  // most recently updated same-scope summary (matching `getLastReviewed`) so
  // preserved sections, blocker state, and baselines stay consistent when
  // concurrent runs created duplicate combined comments. A shared-PAT comment
  // that merely quotes the marker is neither overwritten nor trusted.
  let priorTrusted: ReturnType<typeof parseTrustedCombinedSummary>;
  const prior = orderedSelfComments.find((comment) => {
    priorTrusted = parseTrustedCombinedSummary(comment.body, scope);
    return priorTrusted !== undefined;
  });
  // Collect any active duplicate same-scope combined summaries created by a
  // concurrent first-run race so their blocking sections, unanchored blocker
  // counts, and recorded review IDs are folded into the main summary (including
  // visible rows and overview) before retiring the duplicates as stale.
  const duplicateCombinedSummaries: Array<{
    readonly id: number;
    readonly node_id?: string | null;
    readonly body: string;
    readonly state?: PersistedSummaryState;
  }> = [];
  const duplicateCombinedIds = new Set<number>();
  for (const comment of orderedSelfComments) {
    if (
      comment.id === prior?.id ||
      typeof comment.body !== "string" ||
      comment.body.includes("<!-- loupe:summary:stale -->")
    ) {
      continue;
    }
    const dupCombined = parseTrustedCombinedSummary(comment.body, scope);
    if (dupCombined) {
      duplicateCombinedIds.add(comment.id);
      duplicateCombinedSummaries.push({
        id: comment.id,
        node_id: comment.node_id,
        body: comment.body,
        ...(dupCombined.state ? { state: dupCombined.state } : {}),
      });
    }
  }
  // If `prior` already recorded an authoritative clean full reassessment (or
  // scope-cleared reset) for a reviewer, older duplicate summaries must not
  // resurrect that reviewer's superseded blocker even if retiring the
  // duplicate transiently failed on an earlier run.
  const priorClearedReviewers = new Set<string>();
  if (prior?.body) {
    for (const match of prior.body.matchAll(
      /<!-- loupe:section:([^\s]+):start -->\n([\s\S]*?)\n<!-- loupe:section:\1:end -->/g,
    )) {
      const rev = match[1];
      const content = match[2];
      if (!rev || content === undefined) continue;
      const row = parseSummaryRow(content);
      if (!row) continue;
      const counts = rowCounts(row);
      const isCleanFullOrScopeCleared =
        isScopeClearedSection(content, row) ||
        (!content.includes(DELTA_RUN_MARKER) &&
          !row.priorSha &&
          !isNoUpdateStub(content) &&
          !row.notRun &&
          !counts.failed &&
          !counts.degraded &&
          !counts.skipped &&
          !counts.running &&
          counts.blockers === 0 &&
          (row.unanchoredBlockers ?? 0) === 0 &&
          (row.carriedUnanchoredBlockers ?? 0) === 0);
      if (isCleanFullOrScopeCleared) {
        priorClearedReviewers.add(rev);
      }
    }
  }
  // Track reviewers that actually published a fresh section in this run's
  // `body` (excluding pending/not-run/skipped stubs, whose sections are
  // restored from `prior` without necessarily adding `Not updated in this run`).
  const freshlyPublishedReviewers = new Set<string>();
  for (const match of body.matchAll(
    /<!-- loupe:section:([^\s]+):start -->\n([\s\S]*?)\n<!-- loupe:section:\1:end -->/g,
  )) {
    const rev = match[1];
    const sec = match[2];
    if (rev && sec !== undefined && !isNoUpdateStub(sec)) {
      freshlyPublishedReviewers.add(rev);
    }
  }
  let preservedBody = preserveSkippedSummarySections(
    body,
    prior?.body ?? undefined,
    ref,
    scopeOpts,
  );
  for (const dup of duplicateCombinedSummaries) {
    preservedBody = preserveSkippedSummarySections(
      preservedBody,
      dup.body,
      ref,
      {
        ...(scope ? { scope } : {}),
        supersededReviewers: priorClearedReviewers,
      },
    );
  }
  let mergedBody = refreshCombinedOverview(preservedBody, ref, scopeOpts);
  // A reviewer whose section in this run's `body` sets a baseline or resets
  // it always takes precedence. Preserved sections copied from `prior` can
  // still be superseded by a newer same-scope standalone summary that is about
  // to be marked stale. A degraded section without a `sha=` baseline is
  // intentionally omitted so any prior complete `sha=` baseline carries over.
  const newRunReviewers = new Set(
    [
      ...body.matchAll(
        /<!-- loupe:summary:([^\s]+) sha=[0-9a-f]{40}(?: degraded=1 attemptedSha=[0-9a-f]{7,40})? -->|<!-- loupe:baseline-reset:([^\s]+) -->/g,
      ),
    ].map((match) => match[1] ?? match[2]),
  );
  // A SHA-less degraded summary from this run already has no baseline SHA; do
  // not retain an older `baseline-reset` marker alongside it (that would mask
  // the degraded attempt's `truncatedStreak` and `partial-patches` on the next
  // run), while still allowing an older complete `sha=` baseline to carry over.
  const newRunDegradedShalessReviewers = new Set(
    [
      ...body.matchAll(
        /<!-- loupe:summary:([^\s]+) degraded=1 attemptedSha=[0-9a-f]{7,40} -->/g,
      ),
    ].map((match) => match[1]),
  );
  const currentReviewers = new Set(
    [
      ...mergedBody.matchAll(
        /<!-- loupe:summary:([^\s]+) sha=[0-9a-f]{40}(?: degraded=1 attemptedSha=[0-9a-f]{7,40})? -->|<!-- loupe:baseline-reset:([^\s]+) -->/g,
      ),
    ].map((match) => match[1] ?? match[2]),
  );
  const preservedShalessDegradedTokens = new Set(
    [
      ...mergedBody.matchAll(
        /<!-- loupe:summary:([^\s]+) degraded=1 attemptedSha=[0-9a-f]{7,40} -->/g,
      ),
    ]
      .map((match) => match[1])
      .filter(
        (token): token is string =>
          Boolean(token) &&
          !newRunReviewers.has(token) &&
          !newRunDegradedShalessReviewers.has(token),
      ),
  );
  // Retain at most one marker per reviewer not present in this run, always
  // keeping the most recent marker (preferring active comments over stale
  // comments and newer update timestamps over older ones, matching
  // `getLastReviewed` recency) so neither combined nor same-scope standalone
  // summaries can roll back a newer baseline or reset. Sibling scopes'
  // combined and standalone comments are excluded so markers never leak.
  const priorState = prior ? priorTrusted?.state : undefined;
  const parseLegacySummaryComment = (
    commentBody: string,
  ): { readonly reviewer: string; readonly scope?: string } | undefined => {
    if (
      isAnyCombinedSummaryMarker(commentBody) ||
      commentBody.includes("<!-- loupe:summary:stale -->")
    ) {
      return undefined;
    }
    const match =
      /(?:^|\n)<!-- loupe:summary:([^\s]+)(?: sha=[0-9a-f]{40})?(?: degraded=1 attemptedSha=[0-9a-f]{7,40})? -->\s*$/.exec(
        commentBody.trim(),
      );
    if (!match?.[1]) return undefined;
    const parsed = parseSummaryMarkerToken(match[1]);
    if (!parsed || parsed.scope !== scope) return undefined;
    return parsed;
  };
  const isLegacySummaryComment = (commentBody: string): boolean =>
    parseLegacySummaryComment(commentBody) !== undefined;
  const latestRetainedByReviewer = new Map<string, string>();
  const latestRetainedPatchesByReviewer = new Map<string, string>();
  const supersededPreservedTokens = new Set<string>();
  const supersededDegradedUpdates = new Map<string, SupersededDegradedUpdate>();
  const buildSupersededDegradedUpdate = (
    commentBody: string,
    reviewer: string,
    attemptedSha: string,
    baselineSha: string | undefined,
  ): SupersededDegradedUpdate => {
    const normalizedRev = reviewer === "default" ? undefined : reviewer;
    const meta = readDegradedTruncatedMetadata(
      commentBody,
      normalizedRev,
      scope,
      attemptedSha,
    );
    const partialPatchesMarker = meta.partialPatches
      ? encodePartialPatchesMarker(
          normalizedRev,
          meta.partialPatches,
          scope ? { scope } : undefined,
        )
      : undefined;
    const trusted = parseAnyTrustedStandaloneSummary(commentBody);
    const state = trusted?.state?.reviewers[reviewer];
    const row = parseSummaryRow(commentBody);
    const unanchoredBlockers = extractPriorUnanchoredBlockers(
      commentBody,
      state,
    );
    return {
      reviewer,
      marker: makeDegradedSummaryMarker(
        normalizedRev,
        attemptedSha,
        baselineSha,
        scope,
      ),
      truncatedStreak: meta.truncatedStreak,
      ...(partialPatchesMarker ? { partialPatchesMarker } : {}),
      ...(row ? { row } : {}),
      ...(state ? { state } : {}),
      unanchoredBlockers,
      visibleBody: extractStandaloneSectionBody(commentBody),
      hadDeltaMarker: commentBody.includes(DELTA_RUN_MARKER),
    };
  };
  const activeSelfComments = selfComments.filter(
    (comment) => !comment.body?.includes("<!-- loupe:summary:stale -->"),
  );
  const commentsForRetainedScan: readonly ListedIssueComment[] = [
    ...orderedSelfComments,
  ]
    .reverse()
    .filter(
      (comment) =>
        comment === prior ||
        !isAnyCombinedSummaryMarker(comment.body) ||
        parseTrustedCombinedSummary(comment.body, scope) !== undefined,
    );
  const commentTimestamp = (
    comment: ListedIssueComment,
  ): number | undefined => {
    const parsed = Date.parse(comment.updated_at ?? comment.created_at ?? "");
    return Number.isFinite(parsed) ? parsed : undefined;
  };
  const commentIndexByRef = new Map(comments.map((c, idx) => [c, idx]));
  const priorTimestamp = prior ? commentTimestamp(prior) : undefined;
  const priorCommentIndex = prior ? (commentIndexByRef.get(prior) ?? -1) : -1;
  const syncRetainedPatchesForToken = (
    commentBody: string | null | undefined,
    token: string,
    reviewerName: string,
    isDegraded: boolean,
  ): void => {
    if (isDegraded) {
      latestRetainedPatchesByReviewer.delete(token);
      return;
    }
    const normalizedReviewer =
      reviewerName === "default" ? undefined : reviewerName;
    const priorPatches = parseLastPatchesMarker(
      commentBody,
      normalizedReviewer,
      scope,
    );
    if (priorPatches) {
      const encoded = encodePatchesMarker(
        normalizedReviewer,
        priorPatches,
        scope ? { scope } : undefined,
      );
      if (encoded) {
        latestRetainedPatchesByReviewer.set(token, encoded);
        return;
      }
    }
    latestRetainedPatchesByReviewer.delete(token);
  };
  for (const comment of commentsForRetainedScan) {
    const stamp = commentTimestamp(comment);
    const commentIndex = commentIndexByRef.get(comment) ?? -1;
    const isStrictlyNewerThanPrior =
      comment !== prior &&
      !comment.body?.includes("<!-- loupe:summary:stale -->") &&
      priorTimestamp !== undefined &&
      stamp !== undefined &&
      (stamp > priorTimestamp ||
        (stamp === priorTimestamp && commentIndex > priorCommentIndex));
    const isNewerStandaloneToRetire =
      typeof comment.body === "string" &&
      isLegacySummaryComment(comment.body) &&
      (!prior || isStrictlyNewerThanPrior);
    for (const match of comment.body?.matchAll(
      /<!-- loupe:summary:([^\s]+) sha=([0-9a-f]{40})(?: degraded=1 attemptedSha=([0-9a-f]{7,40}))? -->/g,
    ) ?? []) {
      const token = match[1];
      const sha = match[2];
      const attemptedSha = match[3];
      if (!token || !sha || newRunReviewers.has(token)) {
        continue;
      }
      const parsedToken = parseSummaryMarkerToken(token);
      if (!parsedToken || parsedToken.scope !== scope) {
        continue;
      }
      const isDegraded = attemptedSha !== undefined;
      if (
        isDegraded &&
        isNewerStandaloneToRetire &&
        !newRunDegradedShalessReviewers.has(token) &&
        typeof comment.body === "string"
      ) {
        if (
          currentReviewers.has(token) ||
          preservedShalessDegradedTokens.has(token)
        ) {
          supersededPreservedTokens.add(token);
        }
        latestRetainedByReviewer.delete(token);
        latestRetainedPatchesByReviewer.delete(token);
        supersededDegradedUpdates.set(
          token,
          buildSupersededDegradedUpdate(
            comment.body,
            parsedToken.reviewer,
            attemptedSha,
            sha,
          ),
        );
        continue;
      }
      if (
        currentReviewers.has(token) ||
        preservedShalessDegradedTokens.has(token)
      ) {
        if (isStrictlyNewerThanPrior) {
          supersededPreservedTokens.add(token);
          supersededDegradedUpdates.delete(token);
          latestRetainedByReviewer.set(
            token,
            makeSummaryMarker(parsedToken.reviewer, sha, scope),
          );
          syncRetainedPatchesForToken(
            comment.body,
            token,
            parsedToken.reviewer,
            isDegraded,
          );
        }
        continue;
      }
      supersededDegradedUpdates.delete(token);
      latestRetainedByReviewer.set(
        token,
        makeSummaryMarker(parsedToken.reviewer, sha, scope),
      );
      syncRetainedPatchesForToken(
        comment.body,
        token,
        parsedToken.reviewer,
        isDegraded,
      );
    }
    for (const resetMatch of comment.body?.matchAll(
      /<!-- loupe:baseline-reset:([^\s]+) -->/g,
    ) ?? []) {
      const resetToken = resetMatch[1];
      if (!resetToken || newRunReviewers.has(resetToken)) {
        continue;
      }
      const parsedReset = parseSummaryMarkerToken(resetToken);
      if (!parsedReset || parsedReset.scope !== scope) continue;
      if (newRunDegradedShalessReviewers.has(resetToken)) {
        // A newer baseline-reset invalidates any older retained `sha=` from
        // earlier comments, without appending a stale baseline-reset marker
        // that would mask this run's SHA-less degraded streak/partial patches.
        latestRetainedByReviewer.delete(resetToken);
        latestRetainedPatchesByReviewer.delete(resetToken);
        continue;
      }
      if (
        currentReviewers.has(resetToken) ||
        preservedShalessDegradedTokens.has(resetToken)
      ) {
        if (isStrictlyNewerThanPrior) {
          supersededPreservedTokens.add(resetToken);
          supersededDegradedUpdates.delete(resetToken);
          latestRetainedByReviewer.set(
            resetToken,
            makeBaselineResetMarker(parsedReset.reviewer, scope),
          );
          latestRetainedPatchesByReviewer.delete(resetToken);
        }
        continue;
      }
      supersededDegradedUpdates.delete(resetToken);
      latestRetainedByReviewer.set(
        resetToken,
        makeBaselineResetMarker(parsedReset.reviewer, scope),
      );
      latestRetainedPatchesByReviewer.delete(resetToken);
    }
    for (const degMatch of comment.body?.matchAll(
      /<!-- loupe:summary:([^\s]+) degraded=1 attemptedSha=([0-9a-f]{7,40}) -->/g,
    ) ?? []) {
      const degToken = degMatch[1];
      const attemptedSha = degMatch[2];
      if (!degToken || !attemptedSha || newRunReviewers.has(degToken)) continue;
      const parsedDeg = parseSummaryMarkerToken(degToken);
      if (!parsedDeg || parsedDeg.scope !== scope) continue;
      if (
        isNewerStandaloneToRetire &&
        !newRunDegradedShalessReviewers.has(degToken) &&
        typeof comment.body === "string"
      ) {
        if (
          currentReviewers.has(degToken) ||
          preservedShalessDegradedTokens.has(degToken)
        ) {
          supersededPreservedTokens.add(degToken);
        }
        latestRetainedByReviewer.delete(degToken);
        latestRetainedPatchesByReviewer.delete(degToken);
        supersededDegradedUpdates.set(
          degToken,
          buildSupersededDegradedUpdate(
            comment.body,
            parsedDeg.reviewer,
            attemptedSha,
            undefined,
          ),
        );
        continue;
      }
      if (
        currentReviewers.has(degToken) ||
        preservedShalessDegradedTokens.has(degToken)
      ) {
        continue;
      }
      // A newer SHA-less degraded marker means no complete baseline exists at
      // this point in history; clear any older retained `sha=` so subsequent
      // upserts (e.g., streaming progressive + final) cannot resurrect it.
      latestRetainedByReviewer.delete(degToken);
      latestRetainedPatchesByReviewer.delete(degToken);
    }
  }
  if (supersededPreservedTokens.size > 0) {
    mergedBody = mergedBody.replace(
      /\n?<!-- loupe:summary:([^\s]+) (?:sha=[0-9a-f]{40}(?: degraded=1 attemptedSha=[0-9a-f]{7,40})?|degraded=1 attemptedSha=[0-9a-f]{7,40}) -->|\n?<!-- loupe:baseline-reset:([^\s]+) -->|\n?<!-- loupe:(?:partial-)?patches:([^\s]+) [^\n]*-->/g,
      (
        full,
        summaryToken: string | undefined,
        resetToken: string | undefined,
        patchesToken: string | undefined,
      ) => {
        const token = summaryToken ?? resetToken ?? patchesToken;
        return token && supersededPreservedTokens.has(token) ? "" : full;
      },
    );
  }
  // When this run wrote a SHA-less degraded marker (e.g. a same-head rerun
  // where `priorSha` was omitted) and an older complete `sha=` baseline is
  // retained for the same reviewer, embed that retained `sha=` onto the
  // degraded marker instead of appending a separate trailing clean `sha=`
  // marker that would mask this run's `truncatedStreak` and `partial-patches`.
  for (const degToken of newRunDegradedShalessReviewers) {
    if (!degToken) continue;
    const retained = latestRetainedByReviewer.get(degToken);
    if (!retained) continue;
    const shaMatch = /^<!-- loupe:summary:[^\s]+ sha=([0-9a-f]{40}) -->$/.exec(
      retained,
    );
    const retainedSha = shaMatch?.[1];
    if (!retainedSha) continue;
    const escapedToken = degToken.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const degMarkerRe = new RegExp(
      `<!-- loupe:summary:${escapedToken} degraded=1 attemptedSha=([0-9a-f]{7,40}) -->`,
      "g",
    );
    let embedded = false;
    mergedBody = mergedBody.replace(
      degMarkerRe,
      (_full, attemptedSha: string) => {
        embedded = true;
        return `<!-- loupe:summary:${degToken} sha=${retainedSha} degraded=1 attemptedSha=${attemptedSha} -->`;
      },
    );
    if (embedded) {
      latestRetainedByReviewer.delete(degToken);
      latestRetainedPatchesByReviewer.delete(degToken);
    }
  }
  if (supersededDegradedUpdates.size > 0) {
    let consolidatedAnySection = false;
    for (const [token, update] of supersededDegradedUpdates) {
      const escapedRev = update.reviewer.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const sectionRe = new RegExp(
        `(<!-- loupe:section:${escapedRev}:start -->\\n)([\\s\\S]*?)(\\n<!-- loupe:section:${escapedRev}:end -->)`,
      );
      const sectionMatch = sectionRe.exec(mergedBody);
      if (sectionMatch && sectionMatch[2] !== undefined) {
        if (freshlyPublishedReviewers.has(update.reviewer)) {
          // Keep the incoming fresh section (e.g. a fresh failure row and error
          // text) intact while preserving the prior baseline checkpoint; a fresh
          // failure breaks consecutive turn-cap streaks so persist streak 0 and
          // drop partial patches (unanchored blockers are carried below).
          let preservedFresh = sectionMatch[2];
          const freshRow = parseSummaryRow(preservedFresh);
          const isFreshFailure = Boolean(
            freshRow && rowCounts(freshRow).failed,
          );
          const effectiveStreak = isFreshFailure ? 0 : update.truncatedStreak;
          if (freshRow && freshRow.truncatedStreak === undefined) {
            const re = /<!-- loupe:row:\{[^\n]*?\} -->/g;
            let lastRowMatch: RegExpExecArray | null = null;
            let rowMatch: RegExpExecArray | null;
            while ((rowMatch = re.exec(preservedFresh)) !== null) {
              lastRowMatch = rowMatch;
            }
            if (lastRowMatch) {
              preservedFresh = `${preservedFresh.slice(0, lastRowMatch.index)}${encodeSummaryRow({ ...freshRow, truncatedStreak: effectiveStreak })}${preservedFresh.slice(lastRowMatch.index + lastRowMatch[0].length)}`;
            }
          }
          const trailingMarkers = [
            ...(!isFreshFailure && update.partialPatchesMarker
              ? [update.partialPatchesMarker]
              : []),
            update.marker,
          ].join("\n");
          preservedFresh = `${preservedFresh.trimEnd()}\n${trailingMarkers}`;
          mergedBody = mergedBody.replace(
            sectionRe,
            `$1${preservedFresh.replace(/\$/g, "$$$$")}$3`,
          );
          consolidatedAnySection = true;
          continue;
        }
        const mergedSection = mergeSupersededDegradedSection(
          sectionMatch[2],
          update,
          ref,
          scope,
          priorState?.reviewers[update.reviewer],
        );
        mergedBody = mergedBody.replace(
          sectionRe,
          `$1${mergedSection.replace(/\$/g, "$$$$")}$3`,
        );
        consolidatedAnySection = true;
      } else if (/<!-- loupe:section:[^\s]+:start -->/.test(mergedBody)) {
        const mergedSection = mergeSupersededDegradedSection(
          undefined,
          update,
          ref,
          scope,
          priorState?.reviewers[update.reviewer],
        );
        mergedBody = `${mergedBody.trimEnd()}\n\n<!-- loupe:section:${update.reviewer}:start -->\n${mergedSection}\n<!-- loupe:section:${update.reviewer}:end -->`;
        consolidatedAnySection = true;
      } else {
        latestRetainedByReviewer.set(token, update.marker);
        if (update.partialPatchesMarker) {
          latestRetainedPatchesByReviewer.set(
            token,
            update.partialPatchesMarker,
          );
        }
      }
    }
    if (consolidatedAnySection) {
      mergedBody = refreshCombinedOverview(mergedBody, ref, scopeOpts);
    }
  }

  // Collect unanchored blockers from active same-scope standalone summaries
  // that this upsert is about to retire as stale so degraded/delta combined
  // sections never drop prior standalone blockers (only a clean full
  // reassessment or scope-clear may discard them).
  type ActiveStandaloneEntry = {
    readonly unanchoredBlockers: number;
    readonly state?: PersistedReviewerState;
    readonly isStrictlyNewerThanPrior: boolean;
    readonly isScoped: boolean;
    readonly visibleBody: string;
    readonly commentUrl: string;
  };
  const activeStandaloneEntries = new Map<string, ActiveStandaloneEntry[]>();
  const consolidatedScopedCommentIds = new Set<number>();
  for (const comment of activeSelfComments) {
    if (comment.id === prior?.id || typeof comment.body !== "string") {
      continue;
    }
    const parsedLegacy = parseLegacySummaryComment(comment.body);
    const trustedScoped = !parsedLegacy
      ? parseAnyTrustedScopedSummary(comment.body)
      : undefined;
    const matchedScoped =
      trustedScoped && trustedScoped.scope === scope
        ? trustedScoped
        : undefined;
    const reviewerKey = parsedLegacy?.reviewer ?? matchedScoped?.reviewer;
    if (!reviewerKey) continue;
    if (matchedScoped) {
      consolidatedScopedCommentIds.add(comment.id);
    }
    const stamp = commentTimestamp(comment);
    const commentIndex = commentIndexByRef.get(comment) ?? -1;
    const isStrictlyNewerThanPrior =
      priorTimestamp !== undefined && stamp !== undefined
        ? stamp > priorTimestamp ||
          (stamp === priorTimestamp && commentIndex > priorCommentIndex)
        : priorCommentIndex >= 0 && commentIndex > priorCommentIndex;
    const trusted = parsedLegacy
      ? parseAnyTrustedStandaloneSummary(comment.body)
      : matchedScoped;
    const state = trusted?.state?.reviewers[reviewerKey];
    const unanchoredBlockers = extractPriorUnanchoredBlockers(
      comment.body,
      state,
    );
    const list = activeStandaloneEntries.get(reviewerKey) ?? [];
    list.push({
      unanchoredBlockers,
      ...(state ? { state } : {}),
      isStrictlyNewerThanPrior,
      isScoped: Boolean(matchedScoped),
      visibleBody: extractStandaloneSectionBody(comment.body),
      commentUrl: `https://github.com/${ref.owner}/${ref.repo}/pull/${ref.pull_number}#issuecomment-${comment.id}`,
    });
    activeStandaloneEntries.set(reviewerKey, list);
  }

  const summarizeStandaloneCarries = (
    entries: readonly ActiveStandaloneEntry[],
    priorCleared: boolean,
  ): {
    readonly count: number;
    readonly sources: ReadonlyArray<{
      readonly visibleBody: string;
      readonly commentUrl: string;
    }>;
  } => {
    let legacyMax = 0;
    let legacySource:
      | { readonly visibleBody: string; readonly commentUrl: string }
      | undefined;
    let scopedSum = 0;
    const scopedSources: Array<{
      readonly visibleBody: string;
      readonly commentUrl: string;
    }> = [];
    for (const entry of entries) {
      if (priorCleared && !entry.isStrictlyNewerThanPrior) continue;
      if (entry.unanchoredBlockers <= 0) continue;
      if (entry.isScoped) {
        scopedSum += entry.unanchoredBlockers;
        scopedSources.push({
          visibleBody: entry.visibleBody,
          commentUrl: entry.commentUrl,
        });
      } else if (entry.unanchoredBlockers >= legacyMax) {
        legacyMax = entry.unanchoredBlockers;
        legacySource = {
          visibleBody: entry.visibleBody,
          commentUrl: entry.commentUrl,
        };
      }
    }
    return {
      count: Math.max(legacyMax, scopedSum),
      sources: [...(legacySource ? [legacySource] : []), ...scopedSources],
    };
  };

  // Apply standalone unanchored blocker carries to affected sections BEFORE
  // rebuilding the overview and persisted state footer so overview counts,
  // visible verdicts, check-run aggregation, and `loupe:state` all agree.
  if (activeStandaloneEntries.size > 0) {
    let injectedStandaloneCarry = false;
    mergedBody = mergedBody.replace(
      /(<!-- loupe:section:([^\s]+):start -->\n)([\s\S]*?)(\n<!-- loupe:section:\2:end -->)/g,
      (full, start: string, reviewer: string, content: string, end: string) => {
        const entries = activeStandaloneEntries.get(reviewer);
        if (!entries || entries.length === 0) return full;
        const parsedRow = parseSummaryRow(content);
        const row =
          parsedRow ?? inferLegacySummaryRow(reviewer, content, ref, scope);
        const persisted = rowToPersistedReviewerState(row, content);
        const isFreshScopeClear =
          freshlyPublishedReviewers.has(reviewer) &&
          isScopeClearedSection(content, row);
        const cannotClearPriorUnanchored =
          !isFreshScopeClear &&
          (!freshlyPublishedReviewers.has(reviewer) ||
            content.includes(DELTA_RUN_MARKER) ||
            content.includes("> ℹ️ Not updated in this run.") ||
            isNoUpdateStub(content) ||
            Boolean(row.notRun) ||
            persisted.f === 1 ||
            persisted.d === 1 ||
            persisted.s === 1 ||
            persisted.r === 1);
        if (!cannotClearPriorUnanchored) return full;
        const { count: carriedFromStandalone, sources: carriedSources } =
          summarizeStandaloneCarries(
            entries,
            priorClearedReviewers.has(reviewer),
          );
        if (carriedFromStandalone <= 0) return full;
        const updated = injectCarriedStandaloneUnanchoredIntoSection(
          content,
          carriedFromStandalone,
          carriedSources,
        );
        if (updated === content) return full;
        injectedStandaloneCarry = true;
        return `${start}${updated}${end}`;
      },
    );
    if (injectedStandaloneCarry) {
      mergedBody = refreshCombinedOverview(mergedBody, ref, scopeOpts);
    }
  }

  // Build compact protected state footer surviving the 65,000-char body cap.
  // Prior state comes only from trusted same-scope combined summaries (the
  // selected `prior` plus any duplicate combined summaries created by a
  // concurrent first-run race) plus any active same-scope standalone summaries
  // being retired into this combined summary.
  const persistedReviewers: Record<string, PersistedReviewerState> = {};
  for (const match of mergedBody.matchAll(
    /<!-- loupe:section:([^\s]+):start -->\n([\s\S]*?)\n<!-- loupe:section:\1:end -->/g,
  )) {
    const reviewer = match[1];
    const content = match[2];
    if (!reviewer || content === undefined) continue;
    const parsedRow = parseSummaryRow(content);
    const row =
      parsedRow ?? inferLegacySummaryRow(reviewer, content, ref, scope);
    let persisted = rowToPersistedReviewerState(row, content);
    // Only a clean, non-degraded full reassessment (or a scope-cleared run,
    // where no PR file remains in this reviewer's scope) may clear prior
    // unanchored blockers. Failed, degraded, skipped, running, no-delta
    // not-run, and delta sections carry forward any prior unanchored count.
    const isFreshScopeClear =
      freshlyPublishedReviewers.has(reviewer) &&
      isScopeClearedSection(content, row);
    const cannotClearPriorUnanchored =
      !isFreshScopeClear &&
      (!freshlyPublishedReviewers.has(reviewer) ||
        content.includes(DELTA_RUN_MARKER) ||
        content.includes("> ℹ️ Not updated in this run.") ||
        isNoUpdateStub(content) ||
        Boolean(row.notRun) ||
        persisted.f === 1 ||
        persisted.d === 1 ||
        persisted.s === 1 ||
        persisted.r === 1);
    if (cannotClearPriorUnanchored) {
      let carried = 0;
      if (prior?.body) {
        const priorSection = priorReviewerSection(prior.body, reviewer, scope);
        carried = Math.max(
          carried,
          extractPriorUnanchoredBlockers(
            priorSection ?? "",
            priorState?.reviewers[reviewer],
          ),
        );
      }
      if (!priorClearedReviewers.has(reviewer)) {
        for (const dup of duplicateCombinedSummaries) {
          const dupSection = priorReviewerSection(dup.body, reviewer, scope);
          carried = Math.max(
            carried,
            extractPriorUnanchoredBlockers(
              dupSection ?? "",
              dup.state?.reviewers[reviewer],
            ),
          );
        }
      }
      const { count: standaloneCarryCount } = summarizeStandaloneCarries(
        activeStandaloneEntries.get(reviewer) ?? [],
        priorClearedReviewers.has(reviewer),
      );
      carried = Math.max(carried, standaloneCarryCount);
      if (carried > persisted.u) {
        const addedCarry = carried - persisted.u;
        persisted = {
          ...persisted,
          u: carried,
          b: Math.max(persisted.b + addedCarry, carried),
        };
      }
    }
    persistedReviewers[reviewer] = persisted;
  }
  // Retain prior blocking reviewer state entries that were absent from sections
  // (e.g. after extreme compaction, partial reviewer-filtered runs, or a
  // concurrent first-run race that created duplicate same-scope summaries).
  const sectionReviewers = new Set(Object.keys(persistedReviewers));
  const mergeBlockingReviewerState = (
    a: PersistedReviewerState,
    b: PersistedReviewerState,
  ): PersistedReviewerState => ({
    b: Math.max(a.b, b.b),
    u: Math.max(a.u, b.u),
    ...(a.f === 1 || b.f === 1 ? { f: 1 as const } : {}),
    ...(a.d === 1 || b.d === 1 ? { d: 1 as const } : {}),
    ...(a.s === 1 || b.s === 1 ? { s: 1 as const } : {}),
    ...(a.r === 1 || b.r === 1 ? { r: 1 as const } : {}),
  });
  const retainBlockingReviewer = (
    reviewer: string,
    state: PersistedReviewerState,
  ): void => {
    if (sectionReviewers.has(reviewer) || !isPersistedReviewerBlocking(state)) {
      return;
    }
    const existing = persistedReviewers[reviewer];
    persistedReviewers[reviewer] = existing
      ? mergeBlockingReviewerState(existing, state)
      : state;
  };
  if (priorState) {
    for (const [reviewer, state] of Object.entries(priorState.reviewers)) {
      retainBlockingReviewer(reviewer, state);
    }
  }
  for (const [reviewer, entries] of activeStandaloneEntries) {
    for (const entry of entries) {
      if (
        !priorClearedReviewers.has(reviewer) ||
        entry.isStrictlyNewerThanPrior
      ) {
        const b = Math.max(entry.state?.b ?? 0, entry.unanchoredBlockers);
        const u = Math.max(entry.state?.u ?? 0, entry.unanchoredBlockers);
        if (b > 0 || u > 0) {
          retainBlockingReviewer(reviewer, {
            b,
            u,
            ...(entry.state?.f === 1 ? { f: 1 as const } : {}),
            ...(entry.state?.d === 1 ? { d: 1 as const } : {}),
            ...(entry.state?.s === 1 ? { s: 1 as const } : {}),
            ...(entry.state?.r === 1 ? { r: 1 as const } : {}),
          });
        }
      }
    }
  }
  for (const dup of duplicateCombinedSummaries) {
    if (dup.state) {
      for (const [reviewer, state] of Object.entries(dup.state.reviewers)) {
        if (!priorClearedReviewers.has(reviewer)) {
          retainBlockingReviewer(reviewer, state);
        }
      }
    }
    for (const match of dup.body.matchAll(
      /<!-- loupe:section:([^\s]+):start -->\n([\s\S]*?)\n<!-- loupe:section:\1:end -->/g,
    )) {
      const reviewer = match[1];
      const content = match[2];
      if (
        !reviewer ||
        content === undefined ||
        sectionReviewers.has(reviewer) ||
        priorClearedReviewers.has(reviewer)
      ) {
        continue;
      }
      const parsedRow = parseSummaryRow(content);
      const row =
        parsedRow ?? inferLegacySummaryRow(reviewer, content, ref, scope);
      retainBlockingReviewer(
        reviewer,
        rowToPersistedReviewerState(row, content),
      );
    }
  }
  // Only import recorded review IDs from validated Loupe summary comments
  // (the existing combined summary or active standalone reviewer summaries
  // matching this scope), never from arbitrary comments authored under a
  // shared PAT that happen to quote a `loupe:state` fragment.
  const priorReviewIds: number[] = [];
  if (priorState?.reviewIds) {
    priorReviewIds.push(...priorState.reviewIds);
  }
  for (const dup of duplicateCombinedSummaries) {
    if (dup.state?.reviewIds) {
      priorReviewIds.push(...dup.state.reviewIds);
    }
  }
  for (const comment of activeSelfComments) {
    if (comment.id === prior?.id || typeof comment.body !== "string") {
      continue;
    }
    if (isLegacySummaryComment(comment.body)) {
      // Strict standalone structure (Loupe heading first, protected footer
      // last): quoted or prose-wrapped markers never import review IDs.
      const trusted = parseAnyTrustedStandaloneSummary(comment.body);
      if (trusted && trusted.scope === scope && trusted.state?.reviewIds) {
        priorReviewIds.push(...trusted.state.reviewIds);
      }
      continue;
    }
    const trustedScoped = parseAnyTrustedScopedSummary(comment.body);
    if (
      trustedScoped &&
      trustedScoped.scope === scope &&
      trustedScoped.state?.reviewIds
    ) {
      priorReviewIds.push(...trustedScoped.state.reviewIds);
    }
  }
  const mergedReviewIds = mergePersistedReviewIds(
    priorReviewIds,
    opts?.createdReviewIds ?? [],
  );
  const hasPersistedState =
    Object.keys(persistedReviewers).length > 0 || mergedReviewIds.length > 0;
  const stateMarker = hasPersistedState
    ? encodeSummaryState({
        v: 1,
        reviewers: persistedReviewers,
        ...(mergedReviewIds.length > 0 ? { reviewIds: mergedReviewIds } : {}),
      })
    : "";

  const retainedShaMarkers = [...latestRetainedByReviewer.values()];
  const retainedPatchMarkers = [...latestRetainedPatchesByReviewer.values()];
  const mandatoryTrailer = [
    ...(stateMarker ? [stateMarker] : []),
    makeCombinedSummaryMarker(scope),
  ].join("\n\n");
  const FINAL_COMBINED_CAP = 65_000;
  const trimNote = "\n\n_(summary trimmed to fit GitHub comment limit)_";
  const trimmedMerged = mergedBody.trim();

  // Reserve budget for retained reviewer SHA checkpoints before packing
  // optional patch-id snapshots so optional patch markers never evict a
  // reviewer's incremental SHA baseline.
  const maxCriticalChars =
    trimmedMerged.length > 0
      ? Math.max(
          mandatoryTrailer.length,
          FINAL_COMBINED_CAP - trimNote.length - 2,
        )
      : FINAL_COMBINED_CAP;
  const packedShaMarkers: string[] = [];
  let criticalTrailer = mandatoryTrailer;
  for (const shaMarker of retainedShaMarkers) {
    const candidate = [...packedShaMarkers, shaMarker, mandatoryTrailer].join(
      "\n\n",
    );
    if (candidate.length <= maxCriticalChars) {
      packedShaMarkers.push(shaMarker);
      criticalTrailer = candidate;
    }
  }

  // Fit the current review summary and critical trailer first so retained
  // patch markers from other reviewers can never crowd out or force compaction
  // of the current run's review data.
  const maxMergedForCritical = Math.max(
    0,
    FINAL_COMBINED_CAP - criticalTrailer.length - 2,
  );
  const boundedMerged =
    trimmedMerged.length > maxMergedForCritical
      ? compactOversizedSections(trimmedMerged, maxMergedForCritical)
      : trimmedMerged;
  const bodyCharsWithSep =
    boundedMerged.length > 0 ? boundedMerged.length + 2 : 0;

  // Greedily pack optional retained patch markers only into whatever budget
  // remains after the current summary body and critical trailer.
  const packedPatchMarkers: string[] = [];
  let activeTrailer = criticalTrailer;
  for (const patchMarker of retainedPatchMarkers) {
    const candidate = [
      ...packedPatchMarkers,
      patchMarker,
      criticalTrailer,
    ].join("\n\n");
    if (bodyCharsWithSep + candidate.length <= FINAL_COMBINED_CAP) {
      packedPatchMarkers.push(patchMarker);
      activeTrailer = candidate;
    }
  }

  let markedBody = boundedMerged
    ? [boundedMerged, activeTrailer].join("\n\n")
    : activeTrailer;
  if (markedBody.length > FINAL_COMBINED_CAP) {
    const allowedMerged = Math.max(
      0,
      FINAL_COMBINED_CAP - criticalTrailer.length - trimNote.length - 2,
    );
    const compactBody = compactOversizedSections(trimmedMerged, allowedMerged);
    markedBody = [
      `${compactBody.slice(0, allowedMerged).trimEnd()}${trimNote}`,
      criticalTrailer,
    ]
      .filter(Boolean)
      .join("\n\n");
  }
  const assertSummaryMutationAdmitted = async (): Promise<void> => {
    opts?.signal?.throwIfAborted();
    if (opts?.admitMutation && !(await opts.admitMutation("summary"))) {
      throw createSupersededMutationError();
    }
  };
  opts?.onPreparedBody?.(markedBody);
  await assertSummaryMutationAdmitted();
  let summaryWriteAttempt = 0;
  const admitSummaryMutation = opts?.admitMutation;
  const summaryRequestOpts = admitSummaryMutation
    ? {
        admitRetry: async () => {
          summaryWriteAttempt += 1;
          if (summaryWriteAttempt === 1) return true;
          return Boolean(await admitSummaryMutation("summary"));
        },
      }
    : undefined;
  if (prior) {
    await octokit.issues.updateComment({
      ...requestSignal(opts?.signal, summaryRequestOpts),
      owner: ref.owner,
      repo: ref.repo,
      comment_id: prior.id,
      body: markedBody,
    });
  } else {
    await octokit.issues.createComment({
      ...requestSignal(opts?.signal, summaryRequestOpts),
      owner: ref.owner,
      repo: ref.repo,
      issue_number: ref.pull_number,
      body: markedBody,
    });
  }

  const MINIMIZE_COMMENT_MUTATION = `
mutation LoupeMinimizeStaleComment($subjectId: ID!) {
  minimizeComment(input: { subjectId: $subjectId, classifier: OUTDATED }) {
    minimizedComment { isMinimized }
  }
}`;

  // Preserve legacy comments and reconciled duplicate same-scope combined
  // summaries for history, tag them as stale, and best-effort minimize them as
  // OUTDATED only after the consolidated replacement exists.
  for (const comment of comments) {
    if (
      comment.id !== prior?.id &&
      isExactActor(comment.user?.login, self) &&
      typeof comment.body === "string" &&
      (isLegacySummaryComment(comment.body) ||
        consolidatedScopedCommentIds.has(comment.id) ||
        duplicateCombinedIds.has(comment.id))
    ) {
      const staleNotice = duplicateCombinedIds.has(comment.id)
        ? "> ℹ️ This duplicate Loupe summary has been consolidated into the main summary."
        : consolidatedScopedCommentIds.has(comment.id)
          ? "> ℹ️ This scoped Loupe summary has been consolidated into the main summary."
          : "> ℹ️ This legacy reviewer summary is stale. Loupe now publishes a single combined summary.";
      if (
        opts?.signal?.aborted ||
        (opts?.admitMutation && !(await opts.admitMutation("cleanup")))
      ) {
        break;
      }
      try {
        await octokit.issues.updateComment({
          ...requestSignal(
            opts?.signal,
            opts?.admitMutation ? { noRetry: true } : undefined,
          ),
          owner: ref.owner,
          repo: ref.repo,
          comment_id: comment.id,
          body: `${comment.body.trim()}\n\n${staleNotice}\n\n<!-- loupe:summary:stale -->`,
        });
      } catch {
        // The combined summary is already live; a stale-tagging failure must
        // not turn a completed review into a failed one.
      }
      const nodeId = (comment as { node_id?: unknown }).node_id;
      if (
        typeof nodeId === "string" &&
        nodeId.length > 0 &&
        typeof octokit.graphql === "function"
      ) {
        if (
          opts?.signal?.aborted ||
          (opts?.admitMutation && !(await opts.admitMutation("cleanup")))
        ) {
          break;
        }
        try {
          await octokit.graphql(MINIMIZE_COMMENT_MUTATION, {
            ...requestSignal(
              opts?.signal,
              opts?.admitMutation ? { noRetry: true } : undefined,
            ),
            subjectId: nodeId,
          });
        } catch {
          // Best-effort timeline cleanup; never fail a completed review.
        }
      }
    }
  }
  return { body: markedBody, truncated: commentsTruncated };
}

/** GitHub's 422 for a REQUEST_CHANGES review on a PR the caller authored. */
export function isOwnPullRequestRejection(err: unknown): boolean {
  const status = (err as { status?: unknown } | null)?.status;
  const message = err instanceof Error ? err.message : String(err);
  return (
    status === 422 && /request changes on your own pull request/i.test(message)
  );
}

function readHeadFileSafely(
  workdir: string,
  relPath: string,
  cache: Map<string, string | undefined>,
): string | undefined {
  if (cache.has(relPath)) return cache.get(relPath);
  try {
    const absTarget = resolveWithin(workdir, relPath);
    const content = readFileSync(absTarget, "utf8");
    cache.set(relPath, content);
    return content;
  } catch {
    cache.set(relPath, undefined);
    return undefined;
  }
}

async function hasActiveRequestChangesForHead(
  octokit: Octokit,
  ref: PullRef,
  headSha: string,
  commentScope?: string,
): Promise<boolean> {
  if (
    typeof octokit.paginate !== "function" ||
    typeof octokit.pulls?.listReviews !== "function"
  ) {
    return false;
  }
  const expectedScope = normalizeCommentScope(commentScope);
  try {
    const self = await getSelfLogin(octokit);
    const reviews = (await octokit.paginate(
      octokit.pulls.listReviews,
      {
        owner: ref.owner,
        repo: ref.repo,
        pull_number: ref.pull_number,
        per_page: 100,
      },
      capPages(),
    )) as ReadonlyArray<{
      readonly user?: { readonly login?: string | null } | null;
      readonly state?: string;
      readonly commit_id?: string | null;
      readonly body?: string | null;
    }>;
    return reviews.some(
      (r) =>
        isSameActor(r.user?.login, self) &&
        r.state === "CHANGES_REQUESTED" &&
        r.commit_id === headSha &&
        parseReviewBodyScope(r.body) === expectedScope,
    );
  } catch {
    return false;
  }
}

export async function postReview(
  octokit: Octokit,
  ref: PullRef,
  review: ReviewOutput,
  inline: readonly Finding[],
  dropped: readonly Note[],
  logger: Logger,
  opts: PostReviewOptions,
): Promise<string> {
  const assertMutationAdmitted = (): void => {
    opts.signal?.throwIfAborted();
    if (opts.admitMutation && !opts.admitMutation()) {
      const err = new Error(
        "Review superseded: mutation rejected after termination latched",
      );
      err.name = "AbortError";
      throw err;
    }
  };
  assertMutationAdmitted();
  const policy = opts.priorComments ?? "resolve";
  const degraded = opts.diagnostics ? isDegraded(opts.diagnostics) : false;
  const commentScope = normalizeCommentScope(opts.commentScope);

  // Snapshot first, reconcile/post second, clean up fixed/stale threads last:
  // a failed post must never leave the PR with its old comments gone and no
  // replacement. An empty refresh set means "clean up nothing" (unknown
  // history) so skip the lookup entirely.
  const prior =
    opts.refreshPaths?.size === 0
      ? EMPTY_SNAPSHOT
      : await snapshotPriorComments(
          octokit,
          ref,
          opts.reviewerName,
          policy,
          logger,
          scopeFor(opts.refreshPaths, opts.headPaths),
          commentScope,
          opts.prefetchedReviewThreads,
        );

  const overflow = opts.overflow ?? [];
  const forcePostSet = new Set(opts.forcePostFindings ?? []);
  const reconcileInline =
    forcePostSet.size > 0 ? inline.filter((f) => !forcePostSet.has(f)) : inline;
  const forcedToPost =
    forcePostSet.size > 0 ? inline.filter((f) => forcePostSet.has(f)) : [];
  const retainedFindings: readonly Finding[] = [
    ...overflow,
    ...(opts.suppressedFindings ?? []),
    ...forcedToPost,
  ];
  const patchByPath = new Map<string, string>();
  for (const file of opts.files ?? []) {
    if (file.patch) patchByPath.set(file.path, file.patch);
  }
  const fileContentCache = new Map<string, string | undefined>();
  const fingerprints = new Map<Finding, string>();
  for (const f of [...inline, ...retainedFindings]) {
    if (fingerprints.has(f)) continue;
    const fileContent = opts.workdir
      ? readHeadFileSafely(opts.workdir, f.path, fileContentCache)
      : undefined;
    const fp = computeFindingFingerprint({
      path: f.path,
      line: f.line,
      startLine: f.startLine,
      ...(fileContent !== undefined ? { fileContent } : {}),
      ...(patchByPath.has(f.path)
        ? { diffPatch: patchByPath.get(f.path) }
        : {}),
    });
    if (fp) fingerprints.set(f, fp);
  }

  const needsIncrementalTouchedLines =
    opts.touchedLinesByPath === undefined &&
    policy === "resolve" &&
    prior.threads.length > 0 &&
    Boolean(opts.priorSha) &&
    opts.priorSha !== opts.headSha;
  const priorPaths = needsIncrementalTouchedLines
    ? new Set(prior.threads.map((t) => t.path))
    : undefined;
  let touchedLinesByPath =
    opts.touchedLinesByPath ??
    (needsIncrementalTouchedLines && opts.workdir && opts.priorSha
      ? await changedLinesBetweenViaGitAsync(
          opts.workdir,
          opts.priorSha,
          opts.headSha,
          {
            ...(opts.gitToken ? { token: opts.gitToken } : {}),
            pullNumber: ref.pull_number,
            paths: priorPaths,
          },
        )
      : undefined);
  if (
    touchedLinesByPath === undefined &&
    needsIncrementalTouchedLines &&
    opts.priorSha
  ) {
    touchedLinesByPath = await changedLinesBetweenViaApi(
      octokit,
      ref,
      opts.priorSha,
      opts.headSha,
      logger,
      priorPaths,
    );
  }

  const reconciliation =
    policy === "resolve"
      ? reconcilePriorThreads({
          inline: reconcileInline,
          fingerprints,
          priorThreads: prior.threads,
          headSha: opts.headSha,
          ...(opts.headPaths ? { headPaths: opts.headPaths } : {}),
          retainedFindings,
          concerns: review.concerns,
          degraded,
          ...(touchedLinesByPath ? { touchedLinesByPath } : {}),
        })
      : undefined;

  const toPost: Finding[] = reconciliation
    ? [...reconciliation.toPost, ...forcedToPost]
    : [...inline];
  let effectiveInline: readonly Finding[] = inline;
  let effectiveDropped: readonly Note[] = dropped;
  let demotedBy422: readonly Finding[] = [];
  const hasBlocker = [...inline, ...overflow, ...review.concerns].some(
    (f) => f.severity === "blocker",
  );
  const hasUnanchoredBlocker = [...overflow, ...review.concerns].some(
    (f) => f.severity === "blocker",
  );
  const title = opts.reviewerName
    ? `Loupe · ${opts.reviewerName}`
    : "Loupe review";
  const tag = makeMarker(opts.reviewerName, opts.headSha, commentScope);
  const reviewTag = makeReviewMarker(
    opts.reviewerName,
    opts.headSha,
    commentScope,
  );
  const commitUrl = `https://github.com/${ref.owner}/${ref.repo}/commit/${opts.headSha}`;
  const scope = scopeLabel(opts.fileCount);

  const knownPaths = [
    ...new Set([
      ...(opts.headPaths ?? []),
      ...inline.map((f) => f.path),
      ...overflow.map((f) => f.path),
      ...dropped.map((f) => f.path),
    ]),
  ];

  const inlineUrls = new Map<Finding, string>();
  const inlineCommentIds = new Map<Finding, number>();
  const inlineFids = new Map<Finding, string>();
  const keptFindings = new Set<Finding>();
  let requestedChanges = false;
  const createdRequestChangesReviewIds: number[] = [];

  const fallbackInlineModel =
    opts.diagnostics?.model &&
    !(opts.diagnostics.panelModels && opts.diagnostics.panelModels.length >= 2)
      ? opts.diagnostics.model
      : undefined;

  // Invalidate stale clearance replies on still-active threads BEFORE anything
  // else publishes. Fail closed: if a re-flag cannot be written, abort the
  // publish so the summary marker does not advance, the reviewer reports a
  // failure (which blocks stale-review dismissal), and the next run retries.
  if (reconciliation?.toReflag && reconciliation.toReflag.length > 0) {
    const shortSha = opts.headSha.slice(0, 7).toLowerCase();
    for (const t of reconciliation.toReflag) {
      if (
        t.rootCommentId === undefined ||
        typeof octokit.pulls?.createReplyForReviewComment !== "function"
      ) {
        throw new Error(
          `Cannot re-flag still-active Loupe thread ${t.threadId} carrying a stale clearance reply`,
        );
      }
      assertMutationAdmitted();
      try {
        await replyToReviewComment(
          octokit,
          ref,
          t.rootCommentId,
          formatReflagReply(shortSha),
          opts.signal,
          opts.admitMutation
            ? { admitMutation: opts.admitMutation }
            : undefined,
        );
      } catch (err) {
        logger.warn(
          "Could not re-flag still-active Loupe thread; failing publish closed",
          {
            thread: t.threadId,
            error: err instanceof Error ? err.message : String(err),
          },
        );
        throw err;
      }
    }
  }

  // For reopened outdated threads that carry an older `@loupe dismiss` marker,
  // post `formatReflagReply(shortSha)` BEFORE publishing any replacement
  // comment. Unlike `formatDismissalSupersededReply`, a re-flag reply is NOT a
  // bot clearance reply, so if a later blocker re-flag or `pulls.createReview`
  // fails, an earlier outdated blocker thread remains open and truthfully
  // marked still-present while still invalidating the stale `@loupe dismiss`
  // marker.
  // - If the active finding is a blocker and the re-flag reply fails, fail
  //   closed (matching `toReflag` above) so we neither leave duplicate open
  //   threads nor silently drop an upgraded/active blocker onto an outdated
  //   warning or dismissed thread that stale-review dismissal could bypass.
  // - For non-blockers, keep the existing outdated thread and skip re-anchoring
  //   so we never leave duplicate open threads.
  const skippedOutdatedIds = new Set<string>();
  if (
    reconciliation?.toReanchorOutdated &&
    reconciliation.toReanchorOutdated.length > 0
  ) {
    const shortSha = opts.headSha.slice(0, 7).toLowerCase();
    const orderedReanchorOutdated = [...reconciliation.toReanchorOutdated].sort(
      (a, b) =>
        Number(b.finding.severity === "blocker") -
        Number(a.finding.severity === "blocker"),
    );
    for (const { finding, prior: outdatedPrior } of orderedReanchorOutdated) {
      if (!outdatedPrior.hasPriorDismissalMarker) continue;
      let reflagged = false;
      if (
        outdatedPrior.rootCommentId === undefined ||
        typeof octokit.pulls?.createReplyForReviewComment !== "function"
      ) {
        logger.warn(
          "Cannot re-flag reopened outdated thread carrying a prior dismissal marker; leaving thread open",
          {
            thread: outdatedPrior.threadId,
            ...(outdatedPrior.rootCommentId !== undefined
              ? { comment: outdatedPrior.rootCommentId }
              : {}),
          },
        );
      } else {
        assertMutationAdmitted();
        try {
          await replyToReviewComment(
            octokit,
            ref,
            outdatedPrior.rootCommentId,
            formatReflagReply(shortSha),
            opts.signal,
            opts.admitMutation
              ? { admitMutation: opts.admitMutation }
              : undefined,
          );
          reflagged = true;
        } catch (err) {
          if (isSupersededMutationError(err)) throw err;
          logger.warn(
            "Could not re-flag reopened outdated thread carrying a prior dismissal marker; leaving thread open",
            {
              thread: outdatedPrior.threadId,
              comment: outdatedPrior.rootCommentId,
              error: err instanceof Error ? err.message : String(err),
            },
          );
        }
      }
      if (!reflagged) {
        if (finding.severity === "blocker") {
          throw new Error(
            `Cannot supersede prior dismissal on reopened outdated blocker thread ${outdatedPrior.threadId}; failing publish closed`,
          );
        }
        skippedOutdatedIds.add(outdatedPrior.threadId);
        const idx = toPost.indexOf(finding);
        if (idx !== -1) toPost.splice(idx, 1);
        keptFindings.add(finding);
        if (outdatedPrior.url) inlineUrls.set(finding, outdatedPrior.url);
        if (outdatedPrior.rootCommentId !== undefined) {
          inlineCommentIds.set(finding, outdatedPrior.rootCommentId);
        }
      }
    }
  }

  // Apply in-place updates for kept open threads on genuine upgrades (severity
  // escalation, new committable suggestion, or new verified repro proof).
  if (reconciliation) {
    for (const [i, entry] of reconciliation.kept.entries()) {
      keptFindings.add(entry.finding);
      if (entry.prior.url) inlineUrls.set(entry.finding, entry.prior.url);
      if (entry.prior.rootCommentId !== undefined) {
        inlineCommentIds.set(entry.finding, entry.prior.rootCommentId);
      }
      if (
        entry.shouldUpdateInPlace &&
        entry.prior.rootCommentId !== undefined &&
        typeof octokit.pulls?.updateReviewComment === "function"
      ) {
        const fp = fingerprints.get(entry.finding) ?? entry.prior.fingerprint;
        const fid = findingIdMarker(entry.finding, opts.reviewerName, i);
        inlineFids.set(entry.finding, fid);
        // Preserve the thread's GitHub diff anchor line in the View-in-diff link.
        // Never render a committable suggestion unless the thread is live at the
        // exact single target line, so "Commit suggestion" cannot overwrite the
        // wrong lines.
        const baseAnchored =
          entry.prior.line !== null
            ? { ...entry.finding, line: entry.prior.line }
            : entry.finding;
        const anchoredFinding: Finding = canSafelyAttachSuggestionInPlace(
          entry.finding,
          entry.prior,
        )
          ? baseAnchored
          : (() => {
              const { suggestion: _s, startLine: _sl, ...rest } = baseAnchored;
              return rest;
            })();
        const updatedBody = formatInlineComment(
          anchoredFinding,
          opts.reviewerName,
          tag,
          {
            ref,
            headSha: opts.headSha,
            knownPaths,
            ...(fp ? { fp: findingFingerprintMarker(fp) } : {}),
            fid,
            ...(fallbackInlineModel ? { model: fallbackInlineModel } : {}),
            includeAiPrompt: true,
            formatFixCallout: true,
          },
        );
        assertMutationAdmitted();
        try {
          await updateReviewComment(
            octokit,
            ref,
            entry.prior.rootCommentId,
            updatedBody,
            opts.signal,
            opts.admitMutation
              ? { admitMutation: opts.admitMutation }
              : undefined,
          );
        } catch (err) {
          if (isSupersededMutationError(err)) throw err;
          logger.warn("Could not update an existing loupe thread in place", {
            comment: entry.prior.rootCommentId,
            path: entry.finding.path,
            error: err instanceof Error ? err.message : String(err),
          });
          const escalatedSeverity =
            entry.prior.severity === undefined ||
            severityRank(entry.finding.severity) <
              severityRank(entry.prior.severity);
          if (escalatedSeverity && !toPost.includes(entry.finding)) {
            keptFindings.delete(entry.finding);
            inlineUrls.delete(entry.finding);
            inlineCommentIds.delete(entry.finding);
            inlineFids.delete(entry.finding);
            toPost.push(entry.finding);
          }
        }
      }
    }
  }

  // Re-assert REQUEST_CHANGES on a new head commit when kept blockers persist
  // and Loupe has no active CHANGES_REQUESTED review on this head (e.g., an
  // earlier REQUEST_CHANGES review was dismissed or belongs to a prior commit).
  const keptBlockerOnly =
    Boolean(reconciliation) &&
    hasBlocker &&
    toPost.length === 0 &&
    !hasUnanchoredBlocker &&
    !reconciliation?.upgradedToBlocker;
  const alreadyRequestedChangesForHead =
    keptBlockerOnly &&
    (await hasActiveRequestChangesForHead(
      octokit,
      ref,
      opts.headSha,
      commentScope,
    ));
  const needsKeptBlockerReassertion =
    keptBlockerOnly && !alreadyRequestedChangesForHead;
  if (alreadyRequestedChangesForHead) {
    requestedChanges = true;
  }

  const shouldCreateReview =
    toPost.length > 0 ||
    hasUnanchoredBlocker ||
    Boolean(reconciliation?.upgradedToBlocker) ||
    needsKeptBlockerReassertion ||
    (!reconciliation && hasBlocker);

  if (shouldCreateReview) {
    const submitted = toPost.map((f, index) => {
      const fid = findingIdMarker(f, opts.reviewerName, index);
      inlineFids.set(f, fid);
      const fp = fingerprints.get(f);
      const body = formatInlineComment(f, opts.reviewerName, tag, {
        ref,
        headSha: opts.headSha,
        knownPaths,
        ...(fp ? { fp: findingFingerprintMarker(fp) } : {}),
        fid,
        ...(fallbackInlineModel ? { model: fallbackInlineModel } : {}),
        includeAiPrompt: true,
        formatFixCallout: true,
      });
      return {
        finding: f,
        fid,
        body,
        comment: {
          path: f.path,
          line: f.line,
          ...(f.startLine !== undefined && f.startLine < f.line
            ? { start_line: f.startLine, start_side: "RIGHT" as const }
            : {}),
          body,
        },
      };
    });
    const isHttp422 = (err: unknown): boolean =>
      (err as { status?: unknown } | null)?.status === 422;
    const extractErrorText = (err: unknown): string => {
      const parts: string[] = [];
      if (err instanceof Error) parts.push(err.message);
      else if (typeof err === "string") parts.push(err);
      const responseData = (
        err as {
          response?: {
            data?: {
              message?: unknown;
              errors?: ReadonlyArray<unknown>;
            };
          };
          errors?: ReadonlyArray<unknown>;
        } | null
      )?.response?.data;
      if (typeof responseData?.message === "string") {
        parts.push(responseData.message);
      }
      const errItems =
        responseData?.errors ??
        (err as { errors?: ReadonlyArray<unknown> } | null)?.errors;
      if (Array.isArray(errItems)) {
        for (const item of errItems) {
          if (typeof item === "string") parts.push(item);
          else if (item && typeof item === "object") {
            parts.push(JSON.stringify(item));
          }
        }
      }
      return parts.join(" ");
    };
    const isPrWideReview422 = (text: string): boolean =>
      /no commit found for sha|commit_id|pull request is (closed|locked)|pending review|rate limit/i.test(
        text,
      );
    const isCommentAnchor422 = (err: unknown): boolean => {
      if (!isHttp422(err)) return false;
      const text = extractErrorText(err);
      if (!text || isPrWideReview422(text)) return false;
      return /\b(?:line|start_line|position|path)\b|diff hunk|pull_request_review_thread|pull request review thread|could not be resolved|must be part of the (?:pull request )?diff|could not be found in the diff/i.test(
        text,
      );
    };

    const createdReviewIds: number[] = [];
    const postedFindings = new Set<Finding>();
    const rejectedFindings = new Set<Finding>();
    const rejectedReasons: string[] = [];
    let ownPrRejected = false;
    let partialFailureError: unknown;

    const recordReviewId = (id: number, isRequestChanges: boolean): void => {
      if (!createdReviewIds.includes(id)) {
        createdReviewIds.push(id);
      }
      if (isRequestChanges && !createdRequestChangesReviewIds.includes(id)) {
        createdRequestChangesReviewIds.push(id);
      }
    };

    const reconcileTransientCreateReview = async (
      batch: readonly (typeof submitted)[number][],
      wantChanges: boolean,
    ): Promise<readonly (typeof submitted)[number][]> => {
      if (
        typeof octokit.paginate !== "function" ||
        typeof octokit.pulls?.listReviews !== "function"
      ) {
        throw new Error(
          "Cannot reconcile createReview: listReviews pagination unavailable",
        );
      }
      const self = await getSelfLogin(octokit);
      if (!isBotLogin(self)) {
        throw new Error(
          "Cannot reconcile createReview for a non-bot actor without unforgeable provenance",
        );
      }
      const { items: allReviews, truncated: reviewsTruncated } =
        await paginateWithTruncation<ListedPullReview>(
          octokit,
          octokit.pulls.listReviews,
          { ...ref, per_page: 100 },
        );
      if (reviewsTruncated) {
        throw new Error(
          "Cannot reconcile createReview: listReviews pagination truncated",
        );
      }
      const reviewCommitById = new Map<number, string>();
      const botReviewsOnHead: ListedPullReview[] = [];
      const botReviewById = new Map<number, ListedPullReview>();
      for (const review of allReviews) {
        if (
          typeof review.id === "number" &&
          typeof review.commit_id === "string"
        ) {
          reviewCommitById.set(review.id, review.commit_id);
        }
        if (
          isSameActor(review.user?.login, self) &&
          review.commit_id === opts.headSha
        ) {
          botReviewsOnHead.push(review);
          if (typeof review.id === "number") {
            botReviewById.set(review.id, review);
          }
        }
      }

      if (batch.length > 0) {
        type ExistingReviewComment = {
          readonly id?: number;
          readonly user?: { readonly login?: string | null } | null;
          readonly path?: string;
          readonly body?: string | null;
          readonly html_url?: string;
          readonly pull_request_review_id?: number | null;
          readonly in_reply_to_id?: number | null;
          readonly commit_id?: string | null;
          readonly original_commit_id?: string | null;
        };
        const hasListReviewComments =
          typeof octokit.pulls?.listReviewComments === "function";
        const hasListCommentsForReview =
          typeof octokit.pulls?.listCommentsForReview === "function";
        if (!hasListReviewComments && !hasListCommentsForReview) {
          throw new Error(
            "Cannot reconcile createReview: review comment listing unavailable",
          );
        }

        const candidateComments: ExistingReviewComment[] = [];
        const seenCommentKeys = new Set<string>();
        const addCandidate = (
          c: ExistingReviewComment,
          fromHeadReview: boolean,
        ): void => {
          if (c.in_reply_to_id !== undefined && c.in_reply_to_id !== null) {
            return;
          }
          if (
            c.user?.login !== undefined &&
            !isSameActor(c.user?.login, self)
          ) {
            return;
          }
          if (!fromHeadReview && !isSameActor(c.user?.login, self)) {
            return;
          }
          const reviewId =
            typeof c.pull_request_review_id === "number"
              ? c.pull_request_review_id
              : undefined;
          if (
            !fromHeadReview &&
            reviewId !== undefined &&
            reviewCommitById.has(reviewId) &&
            reviewCommitById.get(reviewId) !== opts.headSha
          ) {
            return;
          }
          const belongsToHead =
            fromHeadReview ||
            (reviewId !== undefined && botReviewById.has(reviewId)) ||
            c.commit_id === opts.headSha ||
            c.original_commit_id === opts.headSha ||
            (typeof c.body === "string" && c.body.includes(tag));
          if (!belongsToHead) return;
          const parsedMarker =
            typeof c.body === "string" ? parseFindingMarker(c.body) : undefined;
          if (commentScope !== undefined) {
            if (parsedMarker?.scope !== commentScope) return;
          } else if (parsedMarker?.scope !== undefined) {
            return;
          }
          const key =
            typeof c.id === "number"
              ? `id:${c.id}`
              : typeof c.html_url === "string" && c.html_url.length > 0
                ? c.html_url
                : `${c.path ?? ""}\0${c.body ?? ""}`;
          if (seenCommentKeys.has(key)) return;
          seenCommentKeys.add(key);
          candidateComments.push(c);
        };

        if (hasListReviewComments) {
          const { items: prComments, truncated: commentsTruncated } =
            await paginateWithTruncation<ExistingReviewComment>(
              octokit,
              octokit.pulls.listReviewComments,
              { ...ref, per_page: 100 },
            );
          if (commentsTruncated) {
            throw new Error(
              "Cannot reconcile createReview: listReviewComments pagination truncated",
            );
          }
          for (const c of prComments) addCandidate(c, false);
        }
        if (
          hasListCommentsForReview &&
          botReviewsOnHead.length > 0 &&
          candidateComments.length === 0
        ) {
          for (const review of botReviewsOnHead) {
            if (typeof review.id !== "number") continue;
            const { items: revComments, truncated: reviewCommentsTruncated } =
              await paginateWithTruncation<ExistingReviewComment>(
                octokit,
                octokit.pulls.listCommentsForReview,
                { ...ref, review_id: review.id, per_page: 100 },
              );
            if (reviewCommentsTruncated) {
              throw new Error(
                "Cannot reconcile createReview: listCommentsForReview pagination truncated",
              );
            }
            for (const c of revComments) {
              addCandidate(
                c.pull_request_review_id == null
                  ? { ...c, pull_request_review_id: review.id }
                  : c,
                true,
              );
            }
          }
        }

        const remaining = [...candidateComments];
        const claimMatch = (
          idx: number,
          item: (typeof submitted)[number],
        ): void => {
          if (idx < 0) return;
          const [matched] = remaining.splice(idx, 1);
          if (!matched) return;
          postedFindings.add(item.finding);
          if (matched.html_url) inlineUrls.set(item.finding, matched.html_url);
          if (typeof matched.id === "number") {
            inlineCommentIds.set(item.finding, matched.id);
          }
          if (typeof matched.pull_request_review_id === "number") {
            const rev = botReviewById.get(matched.pull_request_review_id);
            const isReqChanges = rev?.state === "CHANGES_REQUESTED";
            recordReviewId(matched.pull_request_review_id, isReqChanges);
            if (isReqChanges) requestedChanges = true;
          }
        };

        // Pass 1: exact hidden finding-id marker match in the comment footer.
        for (const item of batch) {
          if (postedFindings.has(item.finding)) continue;
          const idx = remaining.findIndex(
            (c) =>
              c.path === item.finding.path &&
              typeof c.body === "string" &&
              c.body.slice(-240).includes(item.fid),
          );
          claimMatch(idx, item);
        }
        // Pass 2: exact body match fallback.
        for (const item of batch) {
          if (postedFindings.has(item.finding)) continue;
          const idx = remaining.findIndex(
            (c) =>
              c.path === item.finding.path &&
              typeof c.body === "string" &&
              c.body.trim() === item.body.trim(),
          );
          claimMatch(idx, item);
        }
      }

      if (wantChanges && !requestedChanges) {
        const expectedReviewer = opts.reviewerName ?? "default";
        const landedRequestChanges = botReviewsOnHead.find((r) => {
          if (r.state !== "CHANGES_REQUESTED") return false;
          if (typeof r.body === "string" && r.body.includes(reviewTag)) {
            return true;
          }
          const parsed = parseLoupeReviewMarker(r.body);
          return (
            parsed !== undefined &&
            parsed.reviewer === expectedReviewer &&
            parsed.scope === commentScope &&
            parsed.sha === opts.headSha
          );
        });
        if (landedRequestChanges) {
          requestedChanges = true;
          if (typeof landedRequestChanges.id === "number") {
            recordReviewId(landedRequestChanges.id, true);
          }
        }
      }

      return batch.filter((item) => !postedFindings.has(item.finding));
    };

    const submitBatch = async (
      batch: readonly (typeof submitted)[number][],
      allowRequestChanges: boolean,
      transientRetriesLeft = 1,
    ): Promise<void> => {
      const wantChanges =
        allowRequestChanges &&
        hasBlocker &&
        !ownPrRejected &&
        !requestedChanges;
      const payload = {
        ...ref,
        commit_id: opts.headSha,
        // Stamp a distinct invisible review marker on every REQUEST_CHANGES
        // review (even when inline comments are present) and on body-only
        // reviews. Unlike `<!-- loupe:<reviewer> sha=... -->`, this marker
        // does not match `markerPrefix` so a cancelled run before summary
        // upsert never poisons `getLastReviewed`. Keep inline COMMENT reviews
        // visually empty.
        body: wantChanges || batch.length === 0 ? reviewTag : "",
        comments: batch.map((s) => s.comment),
      };
      assertMutationAdmitted();
      try {
        const created = await octokit.pulls.createReview({
          ...payload,
          event: wantChanges ? "REQUEST_CHANGES" : "COMMENT",
          // Review creation is not idempotent: disable Octokit automatic retries
          // so ambiguous 5xx/timeout errors reconcile before retrying missing
          // items, while gating plugin-throttling replays on admitMutation.
          request: {
            retries: 0,
            ...(opts.signal ? { signal: opts.signal } : {}),
            ...(opts.admitMutation
              ? { admitMutation: opts.admitMutation }
              : {}),
          },
        });
        if (typeof created?.data?.id === "number") {
          recordReviewId(created.data.id, wantChanges);
        }
        for (const item of batch) {
          postedFindings.add(item.finding);
        }
        if (wantChanges) requestedChanges = true;
        return;
      } catch (err) {
        // GitHub rejects REQUEST_CHANGES (422) when the token's identity authored
        // the PR, e.g. bot-opened promotion PRs reviewed with the same
        // github-actions token. Still post the findings as a plain COMMENT
        // review; the blocker severity stays visible on each comment and in the
        // summary, only the changes-requested verdict is lost.
        if (wantChanges && isOwnPullRequestRejection(err)) {
          ownPrRejected = true;
          logger.warn(
            "cannot request changes on own pull request; posting blocker findings as a COMMENT review",
          );
          if (batch.length > 0) {
            await submitBatch(batch, false, transientRetriesLeft);
          }
          return;
        }
        if (isTransientCreateReviewError(err)) {
          let missing: readonly (typeof submitted)[number][];
          try {
            missing = await reconcileTransientCreateReview(batch, wantChanges);
          } catch (reconcileErr) {
            logger.warn(
              "Could not reconcile ambiguous createReview failure; not retrying to avoid duplicate reviews",
              {
                error: err instanceof Error ? err.message : String(err),
                reconcileError:
                  reconcileErr instanceof Error
                    ? reconcileErr.message
                    : String(reconcileErr),
              },
            );
            throw err;
          }
          const needsRetry =
            missing.length > 0 || (wantChanges && !requestedChanges);
          if (!needsRetry) {
            logger.warn(
              "GitHub createReview failed ambiguously, but reconciliation confirmed all findings already landed",
              {
                headSha: opts.headSha.slice(0, 7),
                batchSize: batch.length,
              },
            );
            return;
          }
          if (transientRetriesLeft > 0) {
            logger.warn(
              "GitHub createReview failed transiently; retrying only missing items after reconciliation",
              {
                headSha: opts.headSha.slice(0, 7),
                missing: missing.length,
                batchSize: batch.length,
                error: err instanceof Error ? err.message : String(err),
              },
            );
            await submitBatch(
              missing,
              allowRequestChanges,
              transientRetriesLeft - 1,
            );
            return;
          }
          throw err;
        }
        if (batch.length === 0 || !isCommentAnchor422(err)) {
          throw err;
        }
        // A comment-level HTTP 422 on a multi-comment batch must not drop all
        // valid inline comments. Bisect the batch to isolate unanchorable
        // comment(s) and demote only those into off-diff summary notes.
        if (batch.length === 1) {
          const rejected = batch[0];
          if (rejected) {
            rejectedFindings.add(rejected.finding);
            rejectedReasons.push(
              `${rejected.finding.path}:${rejected.finding.line} (${err instanceof Error ? err.message : String(err)})`,
            );
          }
          return;
        }
        const mid = Math.floor(batch.length / 2);
        await submitBatch(batch.slice(0, mid), allowRequestChanges);
        await submitBatch(batch.slice(mid), allowRequestChanges);
      }
    };

    try {
      await submitBatch(submitted, true);
    } catch (err) {
      if (postedFindings.size === 0 && keptFindings.size === 0) {
        throw err;
      }
      partialFailureError = err;
    }

    if (partialFailureError === undefined && rejectedFindings.size > 0) {
      logger.warn(
        "GitHub rejected one or more inline review anchors (HTTP 422); demoting those findings to off-diff summary notes",
        {
          rejected: rejectedFindings.size,
          totalSubmitted: submitted.length,
          anchors: rejectedReasons.slice(0, 10),
        },
      );
      effectiveInline = inline.filter((f) => !rejectedFindings.has(f));
      demotedBy422 = toPost.filter((f) => rejectedFindings.has(f));
      effectiveDropped = [...dropped, ...demotedBy422];
      // If all inline batches failed or no sub-batch succeeded with
      // REQUEST_CHANGES while blockers remain, preserve the blocker verdict.
      if (hasBlocker && !requestedChanges && !ownPrRejected) {
        try {
          await submitBatch([], true);
        } catch (err) {
          if (
            err instanceof Error &&
            (err.name === "AbortError" ||
              (err as { code?: unknown }).code === "ABORT_ERR")
          ) {
            throw err;
          }
          logger.warn(
            "Could not submit fallback REQUEST_CHANGES verdict after inline 422 recovery",
            { error: err instanceof Error ? err.message : String(err) },
          );
        }
      }
    }

    const postedSubmitted = submitted.filter((item) =>
      postedFindings.has(item.finding),
    );
    const createdReviewIdSet = new Set(createdReviewIds);

    if (
      postedSubmitted.length > 0 &&
      createdReviewIds.length > 0 &&
      typeof octokit.paginate === "function"
    ) {
      type PostedReviewComment = {
        readonly id?: number;
        readonly path?: string;
        readonly body?: string | null;
        readonly line?: number | null;
        readonly original_line?: number | null;
        readonly html_url?: string;
        readonly pull_request_review_id?: number | null;
        readonly in_reply_to_id?: number | null;
      };
      const claimedKeys = new Set<string>();
      const matchPostedUrls = (
        posted: readonly PostedReviewComment[],
      ): void => {
        const seenKeys = new Set<string>(claimedKeys);
        const remaining: PostedReviewComment[] = [];
        for (const c of posted) {
          const key =
            typeof c.html_url === "string" && c.html_url.length > 0
              ? c.html_url
              : typeof c.id === "number"
                ? `id:${c.id}`
                : undefined;
          if (!key) continue;
          if (seenKeys.has(key)) continue;
          seenKeys.add(key);
          remaining.push(c);
        }
        const claim = (idx: number, f: Finding): boolean => {
          if (idx < 0) return false;
          const [matched] = remaining.splice(idx, 1);
          if (!matched) return false;
          const key =
            typeof matched.html_url === "string" && matched.html_url.length > 0
              ? matched.html_url
              : typeof matched.id === "number"
                ? `id:${matched.id}`
                : undefined;
          if (key) claimedKeys.add(key);
          if (matched.html_url) inlineUrls.set(f, matched.html_url);
          if (typeof matched.id === "number") {
            inlineCommentIds.set(f, matched.id);
          }
          return Boolean(matched.html_url || typeof matched.id === "number");
        };

        // Pass 1: exact hidden fid marker match in the comment footer (immune
        // to GitHub's null-line bug and arbitrary fid text in finding bodies).
        for (const item of postedSubmitted) {
          if (
            inlineUrls.has(item.finding) ||
            inlineCommentIds.has(item.finding)
          ) {
            continue;
          }
          const idx = remaining.findIndex(
            (c) =>
              c.path === item.finding.path &&
              typeof c.body === "string" &&
              c.body.slice(-240).includes(item.fid),
          );
          claim(idx, item.finding);
        }

        // Pass 2: exact body match for comments without fid markers.
        for (const item of postedSubmitted) {
          if (
            inlineUrls.has(item.finding) ||
            inlineCommentIds.has(item.finding)
          ) {
            continue;
          }
          const idx = remaining.findIndex(
            (c) =>
              c.path === item.finding.path &&
              typeof c.body === "string" &&
              c.body.trim() === item.body.trim(),
          );
          claim(idx, item.finding);
        }

        // Pass 3: line/original_line fallback ONLY when (path, line) is
        // unambiguous among remaining unmatched findings and comments.
        const unmatchedByLoc = new Map<string, number>();
        for (const item of postedSubmitted) {
          if (
            inlineUrls.has(item.finding) ||
            inlineCommentIds.has(item.finding)
          ) {
            continue;
          }
          const k = `${item.finding.path}\0${item.finding.line}`;
          unmatchedByLoc.set(k, (unmatchedByLoc.get(k) ?? 0) + 1);
        }
        for (const item of postedSubmitted) {
          if (
            inlineUrls.has(item.finding) ||
            inlineCommentIds.has(item.finding)
          ) {
            continue;
          }
          const k = `${item.finding.path}\0${item.finding.line}`;
          if ((unmatchedByLoc.get(k) ?? 0) !== 1) continue;
          const matches = remaining
            .map((c, idx) => ({ c, idx }))
            .filter(
              ({ c }) =>
                c.path === item.finding.path &&
                (c.line === item.finding.line ||
                  c.original_line === item.finding.line),
            );
          if (matches.length === 1 && matches[0]) {
            claim(matches[0].idx, item.finding);
          }
        }
      };

      if (typeof octokit.pulls.listCommentsForReview === "function") {
        for (const reviewId of createdReviewIds) {
          try {
            const posted = (await octokit.paginate(
              octokit.pulls.listCommentsForReview,
              { ...ref, review_id: reviewId, per_page: 100 },
              capPages(),
            )) as readonly PostedReviewComment[];
            matchPostedUrls(posted);
          } catch (err) {
            logger.debug(
              "listCommentsForReview failed; will attempt listReviewComments fallback",
              { error: err instanceof Error ? err.message : String(err) },
            );
          }
        }
      }

      // Fallback to PR-wide review comments filtered by pull_request_review_id
      // if listCommentsForReview threw, was unavailable, or returned partial results.
      if (
        postedSubmitted.some((item) => !inlineUrls.has(item.finding)) &&
        typeof octokit.pulls.listReviewComments === "function"
      ) {
        try {
          const allPrComments = (await octokit.paginate(
            octokit.pulls.listReviewComments,
            { ...ref, per_page: 100 },
            capPages(),
          )) as readonly PostedReviewComment[];
          const scopedToReview = allPrComments.filter(
            (c) =>
              typeof c.pull_request_review_id === "number" &&
              createdReviewIdSet.has(c.pull_request_review_id) &&
              (c.in_reply_to_id === undefined || c.in_reply_to_id === null),
          );
          matchPostedUrls(scopedToReview);
        } catch (err) {
          logger.debug(
            "Could not look up inline comment URLs; falling back to commit blob links",
            { error: err instanceof Error ? err.message : String(err) },
          );
        }
      }
    }

    if (partialFailureError !== undefined) {
      const acceptedInline = inline.filter(
        (f) => keptFindings.has(f) || postedFindings.has(f),
      );
      const partialDropped: readonly Note[] = [
        ...dropped,
        ...toPost.filter((f) => rejectedFindings.has(f)),
      ];
      if (opts.onPublishMeta) {
        const postedComments: PostedInlineComment[] = acceptedInline.map(
          (f) => {
            const commentId = inlineCommentIds.get(f);
            const url = inlineUrls.get(f);
            const fp = fingerprints.get(f);
            const fid = inlineFids.get(f);
            return {
              finding: f,
              ...(commentId !== undefined ? { commentId } : {}),
              ...(url !== undefined ? { url } : {}),
              ...(fp !== undefined ? { fingerprint: fp } : {}),
              ...(fid !== undefined ? { fid } : {}),
              ...(keptFindings.has(f) ? { keptExisting: true } : {}),
            };
          },
        );
        opts.onPublishMeta({
          postedComments,
          overflow,
          requestedChanges,
          effectiveInline: acceptedInline,
          effectiveDropped: partialDropped,
          ...(rejectedFindings.size > 0
            ? {
                demotedBy422: toPost.filter((f) => rejectedFindings.has(f)),
              }
            : {}),
          ...(createdRequestChangesReviewIds.length > 0
            ? { createdRequestChangesReviewIds }
            : {}),
        });
      }
      throw partialFailureError;
    }
  }

  const verdict = verdictLabel(
    effectiveInline,
    review,
    degraded,
    overflow,
    demotedBy422,
  );
  const stats = statLine(
    effectiveInline,
    review,
    opts.fileCount,
    degraded,
    overflow,
    demotedBy422,
  );

  const effectiveDiagnostics =
    opts.diagnostics && effectiveDropped.length !== dropped.length
      ? { ...opts.diagnostics, offDiff: effectiveDropped.length }
      : opts.diagnostics;

  let priorStandaloneSummary:
    | {
        readonly id: number;
        readonly body?: string | null;
      }
    | undefined;
  let priorStandaloneSha: string | undefined;
  let carriedUnanchoredBlockers = 0;
  let standaloneStateMarker: string | undefined;

  let activeScopedToRetire: Array<{
    readonly id: number;
    readonly body: string;
  }> = [];

  // Scoped runs (`--dir` / `preserveScopedCheckpoint`) publish separately
  // with a checkpoint-neutral `loupe:scoped-summary` footer carrying blockers
  // and `reviewIds` for dismissal without ever reading-then-overwriting the
  // authoritative standalone summary (zero TOCTOU race with concurrent
  // unfiltered runs on the same PR head).
  if (!opts.deferSummary && opts.preserveScopedCheckpoint) {
    const standaloneReviewerKey = opts.reviewerName ?? "default";
    const currentBlockers = [
      ...effectiveInline,
      ...overflow,
      ...review.concerns,
      ...demotedBy422,
    ].filter((f) => f.severity === "blocker").length;
    const currentUnanchoredBlockers = [
      ...overflow,
      ...review.concerns,
      ...demotedBy422,
    ].filter((f) => f.severity === "blocker").length;
    standaloneStateMarker = encodeSummaryState({
      v: 1,
      reviewers: {
        [standaloneReviewerKey]: {
          b: Math.max(currentBlockers, currentUnanchoredBlockers),
          u: currentUnanchoredBlockers,
          ...(degraded ? { d: 1 as const } : {}),
        },
      },
      ...(createdRequestChangesReviewIds.length > 0
        ? {
            reviewIds: mergePersistedReviewIds(
              [],
              createdRequestChangesReviewIds,
            ),
          }
        : {}),
    });
  } else if (!opts.deferSummary) {
    const self = await getSelfLogin(octokit);
    const comments = await listIssueComments(octokit, ref);
    const standaloneReviewerKey = opts.reviewerName ?? "default";
    // Only a comment with Loupe's own standalone structure (heading first,
    // protected footer last) is this reviewer's prior summary: a shared-PAT
    // comment quoting the marker is never overwritten or trusted for state.
    priorStandaloneSummary = [...comments]
      .reverse()
      .find(
        (comment) =>
          comment.user?.login === self &&
          typeof comment.body === "string" &&
          !isAnyCombinedSummaryMarker(comment.body) &&
          !comment.body.includes("<!-- loupe:summary:stale -->") &&
          parseTrustedStandaloneFooter(
            comment.body,
            opts.reviewerName,
            commentScope,
          ) !== undefined,
      );
    const activeScopedSummaries = comments.filter((comment) => {
      if (
        comment.user?.login !== self ||
        typeof comment.body !== "string" ||
        comment.body.includes("<!-- loupe:summary:stale -->")
      ) {
        return false;
      }
      const parsed = parseAnyTrustedScopedSummary(comment.body);
      return (
        parsed !== undefined &&
        parsed.reviewer === standaloneReviewerKey &&
        parsed.scope === commentScope
      );
    });
    const priorBody = priorStandaloneSummary?.body ?? undefined;
    // Import recorded review IDs (dismissal provenance) and prior state only
    // from Loupe's own protected footer, never from a quoted state marker.
    const trustedPriorFooter = parseTrustedStandaloneFooter(
      priorBody,
      opts.reviewerName,
      commentScope,
    );
    priorStandaloneSha = trustedPriorFooter?.sha;
    const priorState = trustedPriorFooter?.state;
    const isDeltaRun =
      effectiveDiagnostics !== undefined &&
      effectiveDiagnostics.incremental !== "full";
    const cannotClearPrior =
      isDeltaRun || degraded || Boolean(opts.preservePriorUnanchored);
    if (cannotClearPrior && priorBody) {
      carriedUnanchoredBlockers = extractPriorUnanchoredBlockers(
        priorBody,
        priorState?.reviewers[standaloneReviewerKey],
      );
    }
    const priorReviewIds: number[] = [
      ...(trustedPriorFooter?.state?.reviewIds ?? []),
    ];
    for (const scopedComment of activeScopedSummaries) {
      if (typeof scopedComment.body !== "string") continue;
      const trustedScoped = parseAnyTrustedScopedSummary(scopedComment.body);
      if (trustedScoped?.state?.reviewIds) {
        priorReviewIds.push(...trustedScoped.state.reviewIds);
      }
      if (cannotClearPrior) {
        const scopedUnanchored = extractPriorUnanchoredBlockers(
          scopedComment.body,
          trustedScoped?.state?.reviewers[standaloneReviewerKey],
        );
        carriedUnanchoredBlockers = Math.max(
          carriedUnanchoredBlockers,
          scopedUnanchored,
        );
      }
    }
    if (!cannotClearPrior && activeScopedSummaries.length > 0) {
      activeScopedToRetire = activeScopedSummaries
        .filter(
          (c): c is typeof c & { readonly body: string } =>
            typeof c.body === "string",
        )
        .map((c) => ({ id: c.id, body: c.body }));
    }
    const mergedReviewIds = mergePersistedReviewIds(
      priorReviewIds,
      createdRequestChangesReviewIds,
    );
    const currentBlockers = [
      ...effectiveInline,
      ...overflow,
      ...review.concerns,
      ...demotedBy422,
    ].filter((f) => f.severity === "blocker").length;
    const currentUnanchoredBlockers =
      [...overflow, ...review.concerns, ...demotedBy422].filter(
        (f) => f.severity === "blocker",
      ).length + carriedUnanchoredBlockers;
    standaloneStateMarker = encodeSummaryState({
      v: 1,
      reviewers: {
        [standaloneReviewerKey]: {
          b: Math.max(currentBlockers, currentUnanchoredBlockers),
          u: currentUnanchoredBlockers,
          ...(degraded ? { d: 1 as const } : {}),
        },
      },
      ...(mergedReviewIds.length > 0 ? { reviewIds: mergedReviewIds } : {}),
    });
  }

  // Never advance the incremental baseline past a degraded review unless it is
  // a repeated soft-degraded (`truncatedLegs` / `fallbackLegs` / full-coverage
  // `fallback`) run that reached the replay cap; in that case advance `sha=` to
  // `opts.headSha` while keeping `degraded=1 attemptedSha=<headSha>` so the run
  // remains visibly degraded (neutral check-run, no stale dismissal, no ghost
  // thread resolution).
  const recoverableDegraded =
    degraded &&
    effectiveDiagnostics !== undefined &&
    isBoundedRecoverableDegraded(effectiveDiagnostics);
  const advanceTruncatedCheckpoint =
    recoverableDegraded && Boolean(opts.advanceDegradedCheckpoint);
  const priorCompleteSha =
    opts.priorSha && GIT_FULL_SHA_RE.test(opts.priorSha)
      ? opts.priorSha
      : priorStandaloneSha && GIT_FULL_SHA_RE.test(priorStandaloneSha)
        ? priorStandaloneSha
        : undefined;
  const degradedBaselineSha = advanceTruncatedCheckpoint
    ? opts.headSha
    : priorCompleteSha;
  const summaryTag = opts.preserveScopedCheckpoint
    ? opts.deferSummary
      ? ""
      : makeScopedSummaryMarker(opts.reviewerName, opts.headSha, commentScope)
    : degraded
      ? makeDegradedSummaryMarker(
          opts.reviewerName,
          opts.headSha,
          degradedBaselineSha,
          commentScope,
        )
      : makeSummaryMarker(opts.reviewerName, opts.headSha, commentScope);
  const patchesMarker = opts.preserveScopedCheckpoint
    ? undefined
    : !degraded && opts.patchState
      ? encodePatchesMarker(
          opts.reviewerName,
          opts.patchState,
          commentScope ? { scope: commentScope } : undefined,
        )
      : recoverableDegraded && opts.partialPatchState
        ? encodePartialPatchesMarker(
            opts.reviewerName,
            opts.partialPatchState,
            commentScope ? { scope: commentScope } : undefined,
          )
        : undefined;
  const persistedTruncatedStreak = opts.preserveScopedCheckpoint
    ? undefined
    : degraded && !advanceTruncatedCheckpoint
      ? recoverableDegraded &&
        opts.truncatedStreak !== undefined &&
        opts.truncatedStreak > 0
        ? opts.truncatedStreak
        : 0
      : undefined;

  const summaryBody = renderReviewBody({
    ref,
    title,
    reviewerName: opts.reviewerName ?? "default",
    verdict,
    scope,
    stats,
    review,
    inline: effectiveInline,
    inlineUrls,
    overflow,
    ...(opts.uncertain && opts.uncertain.length > 0
      ? { uncertain: opts.uncertain }
      : {}),
    ...(opts.commentCap !== undefined ? { commentCap: opts.commentCap } : {}),
    dropped: effectiveDropped,
    ...(demotedBy422.length > 0 ? { demotedBy422 } : {}),
    ...(carriedUnanchoredBlockers > 0 ? { carriedUnanchoredBlockers } : {}),
    ...(opts.preservePriorUnanchored ? { preservePriorUnanchored: true } : {}),
    ...(standaloneStateMarker ? { standaloneStateMarker } : {}),
    ...(patchesMarker ? { patchesMarker } : {}),
    ...(persistedTruncatedStreak !== undefined
      ? { truncatedStreak: persistedTruncatedStreak }
      : {}),
    ...(advanceTruncatedCheckpoint
      ? { truncatedCheckpointAdvanced: true }
      : {}),
    diagnostics: effectiveDiagnostics,
    degraded,
    headSha: opts.headSha,
    ...(opts.priorSha !== undefined ? { priorSha: opts.priorSha } : {}),
    ...(opts.resolvedCount !== undefined
      ? { resolvedCount: opts.resolvedCount }
      : {}),
    knownPaths,
    ...(opts.blastRadius !== undefined
      ? { blastRadius: opts.blastRadius }
      : {}),
    commitUrl,
    summaryTag,
    combined: Boolean(opts.deferSummary),
  });

  if (!opts.deferSummary) {
    assertMutationAdmitted();
    if (priorStandaloneSummary) {
      await octokit.issues.updateComment({
        ...requestSignal(opts.signal),
        owner: ref.owner,
        repo: ref.repo,
        comment_id: priorStandaloneSummary.id,
        body: summaryBody,
      });
    } else {
      await octokit.issues.createComment({
        ...requestSignal(opts.signal),
        owner: ref.owner,
        repo: ref.repo,
        issue_number: ref.pull_number,
        body: summaryBody,
      });
    }
    for (const staleScoped of activeScopedToRetire) {
      assertMutationAdmitted();
      try {
        await octokit.issues.updateComment({
          ...requestSignal(opts.signal),
          owner: ref.owner,
          repo: ref.repo,
          comment_id: staleScoped.id,
          body: `${staleScoped.body}\n\n> ℹ️ Superseded by a full Loupe review.\n<!-- loupe:summary:stale -->`,
        });
      } catch (err) {
        if (opts.signal?.aborted) throw err;
        logger.warn("Could not mark superseded scoped summary stale", {
          commentId: staleScoped.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  const clearedThreadIds: string[] = [];
  if (reconciliation) {
    const shortSha = opts.headSha.slice(0, 7);
    const verifiedById = new Map(
      reconciliation.toVerifyFixedAndResolve.map((item) => [
        item.prior.threadId,
        item,
      ]),
    );
    const outdatedIds = new Set(
      reconciliation.toResolveOutdated
        .map((t) => t.threadId)
        .filter((id) => !skippedOutdatedIds.has(id)),
    );
    const strandedIds = new Set(
      reconciliation.toResolveStranded.map((t) => t.threadId),
    );
    let warnedCannotResolve = false;
    const warnCannotResolveOnce = (
      threadId: string,
      viewerCanResolve: boolean,
      err?: unknown,
      skippedByLatch?: boolean,
      forbiddenLatched?: boolean,
    ): void => {
      if (warnedCannotResolve) return;
      warnedCannotResolve = true;
      logger.warn(
        'Cannot resolve a prior loupe thread; leaving it open. Grant `pull-requests: write` and `contents: write` to allow resolving review threads, or set `priorComments: "delete"`.',
        buildResolveThreadErrorMeta(threadId, {
          err,
          viewerCanResolve,
          forbiddenLatched:
            forbiddenLatched ?? isResolveForbiddenLatched(octokit, ref),
          skippedByLatch,
        }),
      );
    };
    const postReopenSupersede = (
      t: PriorThreadSnapshot,
    ): Promise<{ readonly ok: boolean; readonly posted: boolean }> => {
      assertMutationAdmitted();
      return postReopenSupersedeReply(
        octokit,
        ref,
        t,
        logger,
        opts.headSha,
        opts.signal,
        opts.admitMutation,
      );
    };

    let activeRequestChangesPromise: Promise<boolean> | undefined;
    const checkActiveRequestChanges = (): Promise<boolean> =>
      (activeRequestChangesPromise ??= hasActiveSelfRequestChanges(
        octokit,
        ref,
        logger,
      ));

    // GitHub reports `viewerCanResolve: false` on `GITHUB_TOKEN` even when
    // `contents: write` + `pull-requests: write` allow `resolveReviewThread`
    // to succeed. Probe `resolveReviewThread` on `!viewerCanResolve` threads
    // and latch forbidden state per `(octokit, owner/repo#pr)` after the first
    // genuine permission FORBIDDEN so restricted tokens pay at most one failed
    // mutation per PR without suppressing `viewerCanResolve: true` threads.
    const shouldSkipResolve = (viewerCanResolve: boolean): boolean =>
      !viewerCanResolve && isResolveForbiddenLatched(octokit, ref);
    const markResolveForbidden = (viewerCanResolve: boolean): void => {
      if (!viewerCanResolve) {
        markResolveForbiddenLatched(octokit, ref);
      }
    };

    const clearedByIndex: Array<string | undefined> = Array.from(
      { length: prior.threads.length },
      () => undefined,
    );
    const actionable: Array<{
      readonly thread: PriorThreadSnapshot;
      readonly index: number;
    }> = [];
    for (let i = 0; i < prior.threads.length; i += 1) {
      const priorThread = prior.threads[i];
      if (!priorThread) continue;
      if (
        verifiedById.has(priorThread.threadId) ||
        outdatedIds.has(priorThread.threadId) ||
        strandedIds.has(priorThread.threadId)
      ) {
        actionable.push({ thread: priorThread, index: i });
      }
    }

    // Phase 1: Post verified-fixed replies with bounded concurrency before
    // resolving threads so every thread keeps reply-before-resolve ordering
    // while avoiding serial RTTs across independent threads.
    const repliedVerifiedIds = new Set<string>();
    const verifiedToReply = actionable
      .map((item) => verifiedById.get(item.thread.threadId))
      .filter(
        (
          verified,
        ): verified is NonNullable<ReturnType<typeof verifiedById.get>> =>
          Boolean(
            verified &&
            verified.shouldReplyVerifiedFixed &&
            verified.prior.rootCommentId !== undefined &&
            typeof octokit.pulls?.createReplyForReviewComment === "function",
          ),
      );
    await runWithBoundedConcurrency(
      verifiedToReply,
      THREAD_MUTATION_CONCURRENCY,
      async (verified) => {
        assertMutationAdmitted();
        if (verified.prior.rootCommentId === undefined) return;
        try {
          await replyToReviewComment(
            octokit,
            ref,
            verified.prior.rootCommentId,
            `✅ Verified fixed in \`${shortSha}\`.`,
            opts.signal,
            opts.admitMutation
              ? { admitMutation: opts.admitMutation }
              : undefined,
          );
          repliedVerifiedIds.add(verified.prior.threadId);
        } catch (err) {
          if (isSupersededMutationError(err)) throw err;
          logger.warn(
            "Could not post verified-fixed reply on resolved thread",
            {
              thread: verified.prior.threadId,
              comment: verified.prior.rootCommentId,
              error: err instanceof Error ? err.message : String(err),
            },
          );
        }
      },
    );

    // Phase 2: Resolve threads with bounded concurrency, preserving original
    // order and gating subsequent `!viewerCanResolve` threads behind the first
    // `!viewerCanResolve` probe so restricted tokens pay at most 1 forbidden
    // mutation per PR.
    let deniedProbeStarted = false;
    let releaseDeniedProbe: (() => void) | undefined;
    const deniedProbeDone = new Promise<void>((resolve) => {
      releaseDeniedProbe = resolve;
    });

    const processReconciledThread = async (
      priorThread: PriorThreadSnapshot,
      index: number,
      concurrent: boolean,
    ): Promise<void> => {
      opts.signal?.throwIfAborted();
      const verified = verifiedById.get(priorThread.threadId);
      const isOutdated = !verified && outdatedIds.has(priorThread.threadId);
      const isStranded =
        !verified && !isOutdated && strandedIds.has(priorThread.threadId);
      let isDeniedProbe = false;
      if (
        concurrent &&
        !isOutdated &&
        !priorThread.viewerCanResolve &&
        !isResolveForbiddenLatched(octokit, ref)
      ) {
        if (!deniedProbeStarted) {
          deniedProbeStarted = true;
          isDeniedProbe = true;
        } else {
          await deniedProbeDone;
        }
      }
      try {
        if (verified) {
          const repliedVerified = repliedVerifiedIds.has(
            verified.prior.threadId,
          );
          let resolved = false;
          let postedSupersede = false;
          let forbiddenThisThread = shouldSkipResolve(
            verified.prior.viewerCanResolve,
          );
          const skippedByLatch = forbiddenThisThread;
          if (!forbiddenThisThread) {
            let canResolve = true;
            if (!repliedVerified && verified.prior.hasPriorDismissalMarker) {
              const supersede = await postReopenSupersede(verified.prior);
              canResolve = supersede.ok;
              postedSupersede = supersede.posted;
            }
            if (canResolve) {
              assertMutationAdmitted();
              try {
                await resolveReviewThread(
                  octokit,
                  verified.prior.threadId,
                  opts.signal,
                  opts.admitMutation
                    ? { admitMutation: opts.admitMutation }
                    : undefined,
                );
                resolved = true;
              } catch (err) {
                if (isSupersededMutationError(err)) throw err;
                if (isResolveForbiddenError(err)) {
                  markResolveForbidden(verified.prior.viewerCanResolve);
                  forbiddenThisThread = true;
                  warnCannotResolveOnce(
                    verified.prior.threadId,
                    verified.prior.viewerCanResolve,
                    err,
                    false,
                  );
                } else {
                  logger.warn(
                    "Could not resolve a verified-fixed loupe thread",
                    buildResolveThreadErrorMeta(verified.prior.threadId, {
                      err,
                      viewerCanResolve: verified.prior.viewerCanResolve,
                      forbiddenLatched: isResolveForbiddenLatched(octokit, ref),
                    }),
                  );
                }
              }
            }
          } else {
            warnCannotResolveOnce(
              verified.prior.threadId,
              verified.prior.viewerCanResolve,
              undefined,
              skippedByLatch,
            );
          }
          if (!resolved && forbiddenThisThread) {
            if (repliedVerified || postedSupersede) {
              clearedByIndex[index] = verified.prior.threadId;
            } else if (
              !verified.prior.viewerCanResolve &&
              verified.prior.lastSelfReplyBotClearance &&
              isBlockingPriorThread(verified.prior) &&
              verified.prior.rootCommentId !== undefined &&
              typeof octokit.pulls?.createReplyForReviewComment ===
                "function" &&
              (await checkActiveRequestChanges())
            ) {
              assertMutationAdmitted();
              try {
                await replyToReviewComment(
                  octokit,
                  ref,
                  verified.prior.rootCommentId,
                  `✅ Verified fixed in \`${shortSha}\`.`,
                  opts.signal,
                  opts.admitMutation
                    ? { admitMutation: opts.admitMutation }
                    : undefined,
                );
                clearedByIndex[index] = verified.prior.threadId;
              } catch (err) {
                if (isSupersededMutationError(err)) throw err;
                logger.warn(
                  "Could not refresh verified-fixed reply on unresolvable thread",
                  {
                    thread: verified.prior.threadId,
                    comment: verified.prior.rootCommentId,
                    error: err instanceof Error ? err.message : String(err),
                  },
                );
              }
            }
          }
        } else if (isOutdated) {
          // Replacement inline comments were already posted for every thread in
          // `outdatedIds` (gated on `viewerCanResolve: true` in reconciliation),
          // and any prior dismissal marker was already invalidated via
          // `formatReflagReply` before `pulls.createReview`, so resolve directly
          // without consulting an earlier forbidden latch.
          assertMutationAdmitted();
          try {
            await resolveReviewThread(
              octokit,
              priorThread.threadId,
              opts.signal,
              opts.admitMutation
                ? { admitMutation: opts.admitMutation }
                : undefined,
            );
          } catch (err) {
            if (isSupersededMutationError(err)) throw err;
            if (isResolveForbiddenError(err)) {
              warnCannotResolveOnce(
                priorThread.threadId,
                priorThread.viewerCanResolve,
                err,
                false,
              );
            } else {
              logger.warn(
                "Could not resolve an outdated re-anchored loupe thread",
                buildResolveThreadErrorMeta(priorThread.threadId, {
                  err,
                  viewerCanResolve: priorThread.viewerCanResolve,
                  forbiddenLatched: isResolveForbiddenLatched(octokit, ref),
                }),
              );
            }
          }
        } else if (isStranded) {
          let forbiddenThisThread = shouldSkipResolve(
            priorThread.viewerCanResolve,
          );
          const skippedByLatch = forbiddenThisThread;
          let forbiddenLatchedAtFailure = isResolveForbiddenLatched(
            octokit,
            ref,
          );
          let resolved = false;
          let postedSupersede = false;
          let forbiddenErr: unknown;
          if (!forbiddenThisThread) {
            if (priorThread.hasPriorDismissalMarker) {
              const supersede = await postReopenSupersede(priorThread);
              if (!supersede.ok) {
                return;
              }
              postedSupersede = supersede.posted;
            }
            assertMutationAdmitted();
            try {
              await resolveReviewThread(
                octokit,
                priorThread.threadId,
                opts.signal,
                opts.admitMutation
                  ? { admitMutation: opts.admitMutation }
                  : undefined,
              );
              resolved = true;
            } catch (err) {
              if (isSupersededMutationError(err)) throw err;
              if (isResolveForbiddenError(err)) {
                markResolveForbidden(priorThread.viewerCanResolve);
                forbiddenLatchedAtFailure = isResolveForbiddenLatched(
                  octokit,
                  ref,
                );
                forbiddenThisThread = true;
                forbiddenErr = err;
              } else {
                logger.warn(
                  "Could not resolve a stranded loupe thread",
                  buildResolveThreadErrorMeta(priorThread.threadId, {
                    err,
                    viewerCanResolve: priorThread.viewerCanResolve,
                    forbiddenLatched: isResolveForbiddenLatched(octokit, ref),
                  }),
                );
              }
            }
          }
          if (!resolved && forbiddenThisThread) {
            if (postedSupersede) {
              clearedByIndex[index] = priorThread.threadId;
            } else if (
              await postStrandedClearedReply(
                octokit,
                ref,
                priorThread,
                logger,
                undefined,
                opts.headSha,
                checkActiveRequestChanges,
                opts.signal,
                undefined,
                opts.admitMutation,
              )
            ) {
              clearedByIndex[index] = priorThread.threadId;
            }
            warnCannotResolveOnce(
              priorThread.threadId,
              priorThread.viewerCanResolve,
              forbiddenErr,
              skippedByLatch,
              forbiddenLatchedAtFailure,
            );
          }
        }
      } finally {
        if (isDeniedProbe) {
          releaseDeniedProbe?.();
        }
      }
    };

    if (actionable.length <= 1) {
      for (const item of actionable) {
        await processReconciledThread(item.thread, item.index, false);
      }
    } else {
      await runWithBoundedConcurrency(
        actionable,
        THREAD_MUTATION_CONCURRENCY,
        async (item) => {
          await processReconciledThread(item.thread, item.index, true);
        },
      );
    }
    for (const id of clearedByIndex) {
      if (id !== undefined) clearedThreadIds.push(id);
    }
  } else {
    await cleanupPriorComments(
      octokit,
      ref,
      prior,
      logger,
      opts.signal,
      undefined,
      opts.admitMutation,
    );
  }

  if (opts.onPublishMeta) {
    const postedComments: PostedInlineComment[] = effectiveInline.map((f) => {
      const commentId = inlineCommentIds.get(f);
      const url = inlineUrls.get(f);
      const fp = fingerprints.get(f);
      const fid = inlineFids.get(f);
      return {
        finding: f,
        ...(commentId !== undefined ? { commentId } : {}),
        ...(url !== undefined ? { url } : {}),
        ...(fp !== undefined ? { fingerprint: fp } : {}),
        ...(fid !== undefined ? { fid } : {}),
        ...(keptFindings.has(f) ? { keptExisting: true } : {}),
      };
    });
    opts.onPublishMeta({
      postedComments,
      overflow,
      requestedChanges,
      effectiveInline,
      effectiveDropped,
      ...(demotedBy422.length > 0 ? { demotedBy422 } : {}),
      ...(createdRequestChangesReviewIds.length > 0
        ? { createdRequestChangesReviewIds }
        : {}),
      ...(clearedThreadIds.length > 0 ? { clearedThreadIds } : {}),
    });
  }

  return summaryBody;
}

export type DismissStaleRequestChangesOptions = {
  readonly signal?: AbortSignal;
  /** PR head SHA this clearance decision was computed against. */
  readonly runHeadSha: string;
  /** True when this run still has any active blocker (inline, overflow, concern, or 422-demoted). */
  readonly hasActiveBlockers?: boolean;
  /** True when any reviewer in this run ran degraded (including incremental === "unknown"). */
  readonly degraded?: boolean;
  /** True when any reviewer in this run failed, was skipped, or was filtered out. */
  readonly incomplete?: boolean;
  /**
   * Final merged combined summary body written by the orchestrator. When
   * omitted, PR issue comments are fetched and checked for Loupe summaries.
   */
  readonly combinedSummaryBody?: string;
  /**
   * True when the orchestrator's `upsertCombinedSummary` scan hit the
   * pagination cap while listing PR issue comments. Forces fail-closed skip
   * (`truncated-comment-scan`) even when `combinedSummaryBody` is supplied.
   */
  readonly summaryScanTruncated?: boolean;
  /**
   * When true, fail closed if no Loupe combined summary is available to check
   * preserved non-reassessed reviewers.
   */
  readonly requireCombinedSummary?: boolean;
  /**
   * When true (used by `@loupe dismiss`), fail closed if no complete, parseable
   * Loupe summary (combined or standalone) is found on the PR.
   */
  readonly requireSummary?: boolean;
  /**
   * When true (used by `@loupe dismiss` where no review re-ran to refresh the
   * summary), anchored inline blockers recorded in summary rows are allowed
   * when `unanchoredBlockers === 0` (or legacy rows account for every blocker
   * via anchored inline finding URLs without unanchored blocker markup), since
   * PR-wide thread checks verify inline threads.
   */
  readonly allowAnchoredInlineBlockers?: boolean;
  /**
   * Review runs only: thread IDs this run itself cleared with a fresh reply
   * stamped `runHeadSha` (`Verified fixed`, stranded-cleared,
   * dismissal-superseded). When supplied, an unresolved bot-cleared thread
   * must be in this set AND its clearance SHA must match `runHeadSha`; when
   * omitted, only the SHA match is required. Ignored under
   * `allowAnchoredInlineBlockers` (chat dismiss trusts no bot clearance).
   */
  readonly inRunClearedThreadIds?: ReadonlySet<string>;
  /** Optional comment scope isolating dismissal to reviews recorded by that scope's summary. */
  readonly scope?: string;
  /** Optional dismissal message passed to `pulls.dismissReview`. */
  readonly message?: string;
  /** Optional strict admission predicate (Option 1C) checked before each dismissReview. */
  readonly admitMutation?: () => boolean;
};

export type DismissStaleRequestChangesResult = {
  readonly dismissedReviewIds: readonly number[];
  readonly skippedReason?: string;
};

function hasUnanchoredBlockerMarkup(content: string): boolean {
  const concernsIdx = content.indexOf("#### PR-level concerns");
  if (concernsIdx >= 0) {
    const afterConcerns = content.slice(concernsIdx);
    const headingLen = "#### PR-level concerns".length;
    const nextSection = afterConcerns
      .slice(headingLen)
      .search(/\n(?:###|####|<details>|<sub>)/);
    const concernsSlice =
      nextSection >= 0
        ? afterConcerns.slice(0, headingLen + nextSection)
        : afterConcerns;
    if (concernsSlice.includes("🔴") || concernsSlice.includes("[!CAUTION]")) {
      return true;
    }
  }
  const overflowMatch =
    /<details><summary>Additional findings \(ranked below the \d+-comment cap\)<\/summary>([\s\S]*?)<\/details>/.exec(
      content,
    );
  if (overflowMatch?.[1] && /\[blocker\]/i.test(overflowMatch[1])) {
    return true;
  }
  const otherNotesMatch =
    /<details><summary>Other notes \(\d+\)<\/summary>([\s\S]*?)<\/details>/.exec(
      content,
    );
  if (
    otherNotesMatch?.[1] &&
    /🔴\s*\*\*Blocker\*\*/i.test(otherNotesMatch[1])
  ) {
    return true;
  }
  return false;
}

function checkPersistedReviewerBlocking(
  state: PersistedReviewerState,
  allowAnchoredInlineBlockers: boolean,
): string | undefined {
  if (state.f === 1) return "preserved-failed";
  if (state.d === 1) return "preserved-degraded";
  if (state.r === 1) return "preserved-running";
  if (state.s === 1) return "preserved-skipped";
  if (state.u > 0) return "preserved-unanchored-blockers";
  if (!allowAnchoredInlineBlockers && state.b > 0) return "preserved-blockers";
  return undefined;
}

function checkSummaryRowBlocking(
  row: CombinedSummaryRow,
  content: string,
  allowAnchoredInlineBlockers: boolean,
): string | undefined {
  const counts = rowCounts(row);
  if (counts.failed) return "preserved-failed";
  if (counts.degraded) return "preserved-degraded";
  if (counts.running) return "preserved-running";
  if (counts.skipped) return "preserved-skipped";
  if ((row.unanchoredBlockers ?? 0) > 0) {
    return "preserved-unanchored-blockers";
  }
  if (counts.blockers <= 0) return undefined;

  if (!allowAnchoredInlineBlockers) {
    return "preserved-blockers";
  }

  if (row.unanchoredBlockers !== undefined) {
    return row.unanchoredBlockers > 0
      ? "preserved-unanchored-blockers"
      : undefined;
  }

  if (hasUnanchoredBlockerMarkup(content)) {
    return "preserved-unanchored-blockers";
  }
  const anchoredBlockerCount = (row.findings ?? []).filter(
    (f) => f.severity === "blocker" && Boolean(f.url),
  ).length;
  return anchoredBlockerCount >= counts.blockers
    ? undefined
    : "preserved-unanchored-blockers";
}

function checkCombinedSummaryBlocking(
  body: string,
  allowAnchoredInlineBlockers: boolean,
  ref?: PullRef,
  scope?: string,
): string | undefined {
  const stateParsed = parseSummaryState(body);
  if (stateParsed.found && !stateParsed.valid) {
    return "unparseable-combined-summary";
  }
  const validState =
    stateParsed.found && stateParsed.valid ? stateParsed.state : undefined;
  if (validState) {
    for (const reviewerState of Object.values(validState.reviewers)) {
      const stateReason = checkPersistedReviewerBlocking(
        reviewerState,
        allowAnchoredInlineBlockers,
      );
      if (stateReason) return stateReason;
    }
  }

  const startMarkers = [
    ...body.matchAll(/<!-- loupe:section:([^\s]+):start -->/g),
  ];
  const endMarkers = [...body.matchAll(/<!-- loupe:section:([^\s]+):end -->/g)];
  const sections: Array<{
    readonly reviewer: string;
    readonly content: string;
  }> = [];
  for (const match of body.matchAll(
    /<!-- loupe:section:([^\s]+):start -->\n([\s\S]*?)\n<!-- loupe:section:\1:end -->/g,
  )) {
    const reviewer = match[1];
    const content = match[2];
    if (reviewer && content !== undefined) {
      sections.push({ reviewer, content });
    }
  }

  const isCleanlyTrimmedWithState =
    validState !== undefined &&
    Object.keys(validState.reviewers).length > 0 &&
    body.includes("_(summary trimmed to fit GitHub comment limit)_") &&
    startMarkers.every(
      (m) => m[1] !== undefined && Object.hasOwn(validState.reviewers, m[1]),
    );

  if (startMarkers.length > 0 || endMarkers.length > 0) {
    if (
      (sections.length !== startMarkers.length ||
        sections.length !== endMarkers.length) &&
      !isCleanlyTrimmedWithState
    ) {
      return "unparseable-combined-summary";
    }
    for (const { reviewer, content } of sections) {
      const parsedRow = parseSummaryRow(content);
      const row =
        parsedRow ?? inferLegacySummaryRow(reviewer, content, ref, scope);
      if (!parsedRow && row.verdict === "Previous review") {
        return "unparseable-combined-summary";
      }
      const reason = checkSummaryRowBlocking(
        row,
        content,
        allowAnchoredInlineBlockers,
      );
      if (reason) return reason;
    }
    return undefined;
  }

  const rowMatches = [...body.matchAll(/<!-- loupe:row:(\{[^\n]*?\}) -->/g)];
  if (rowMatches.length > 0) {
    for (const match of rowMatches) {
      const json = match[1];
      if (!json) return "unparseable-combined-summary";
      let parsed: CombinedSummaryRow | undefined;
      try {
        const res = summaryRowSchema.safeParse(JSON.parse(json));
        parsed = res.success ? res.data : undefined;
      } catch {
        parsed = undefined;
      }
      if (!parsed) return "unparseable-combined-summary";
      const reason = checkSummaryRowBlocking(
        parsed,
        body,
        allowAnchoredInlineBlockers,
      );
      if (reason) return reason;
    }
    return undefined;
  }

  if (validState && Object.keys(validState.reviewers).length > 0) {
    return undefined;
  }

  return "unparseable-combined-summary";
}

const CLEAN_LEGACY_STANDALONE_HEADER_RE =
  /^## 🔍 [^\n]* · (?:✅ No issues|(?:🟡 \d+(?: · 🔵 \d+)?|🔵 \d+))\s*$/m;

function checkStandaloneSummaryBlocking(
  body: string,
  allowAnchoredInlineBlockers: boolean,
): string | undefined {
  const stateParsed = parseSummaryState(body);
  if (stateParsed.found && !stateParsed.valid) {
    return "unparseable-standalone-summary";
  }
  const validState =
    stateParsed.found && stateParsed.valid ? stateParsed.state : undefined;
  const hasValidStateReviewers =
    validState !== undefined && Object.keys(validState.reviewers).length > 0;
  if (validState) {
    for (const reviewerState of Object.values(validState.reviewers)) {
      const stateReason = checkPersistedReviewerBlocking(
        reviewerState,
        allowAnchoredInlineBlockers,
      );
      if (stateReason) return stateReason;
    }
  }
  const row = parseSummaryRow(body);
  if (!row && body.includes("<!-- loupe:row:")) {
    return "unparseable-standalone-summary";
  }
  if (row) {
    return checkSummaryRowBlocking(row, body, allowAnchoredInlineBlockers);
  }
  if (body.includes("⚠️ degraded run")) {
    return "preserved-degraded";
  }
  if (hasUnanchoredBlockerMarkup(body)) {
    return "preserved-unanchored-blockers";
  }
  if (hasValidStateReviewers) {
    return undefined;
  }
  if (
    body.includes("**Merge blocked:**") ||
    /^## 🔍 [^\n]*🔴\s*\d+/m.test(body)
  ) {
    return allowAnchoredInlineBlockers
      ? "preserved-unanchored-blockers"
      : "preserved-blockers";
  }
  // Legacy standalone summaries without `loupe:state` or `loupe:row` must carry
  // a positively recognized clean Loupe header verdict. A comment with only a
  // summary SHA marker and damaged or unrecognized prose fails closed.
  if (CLEAN_LEGACY_STANDALONE_HEADER_RE.test(body)) {
    return undefined;
  }
  return "unparseable-standalone-summary";
}

function checkScopedSummaryBlocking(
  body: string,
  allowAnchoredInlineBlockers: boolean,
): string | undefined {
  const stateParsed = parseSummaryState(body);
  if (stateParsed.found && !stateParsed.valid) {
    return "unparseable-scoped-summary";
  }
  const validState =
    stateParsed.found && stateParsed.valid ? stateParsed.state : undefined;
  if (validState) {
    for (const reviewerState of Object.values(validState.reviewers)) {
      if (reviewerState.u > 0) return "preserved-unanchored-blockers";
      if (!allowAnchoredInlineBlockers && reviewerState.b > 0) {
        return "preserved-blockers";
      }
    }
  }
  const row = parseSummaryRow(body);
  if (!row && body.includes("<!-- loupe:row:")) {
    return "unparseable-scoped-summary";
  }
  if (row) {
    const counts = rowCounts(row);
    const unanchored =
      row.unanchoredBlockers !== undefined
        ? row.unanchoredBlockers
        : hasUnanchoredBlockerMarkup(body)
          ? Math.max(counts.blockers, 1)
          : 0;
    if (unanchored > 0) return "preserved-unanchored-blockers";
    if (!allowAnchoredInlineBlockers && counts.blockers > 0) {
      return "preserved-blockers";
    }
    return undefined;
  }
  if (hasUnanchoredBlockerMarkup(body)) {
    return "preserved-unanchored-blockers";
  }
  return validState ? undefined : "unparseable-scoped-summary";
}

type ListedPullReview = {
  readonly id?: number;
  readonly state?: string;
  readonly commit_id?: string | null;
  readonly submitted_at?: string | null;
  readonly body?: string | null;
  readonly user?: { readonly login?: string | null } | null;
};

type ListedReviewComment = {
  readonly id?: number;
  readonly body?: string | null;
  readonly user?: { readonly login?: string | null } | null;
};

type ProvenanceCheckResult =
  | { readonly verdict: "loupe" }
  | { readonly verdict: "not-loupe" }
  | { readonly verdict: "truncated" };

async function checkLoupeReviewProvenance(
  octokit: Octokit,
  ref: PullRef,
  review: ListedPullReview,
  self: string,
  recordedReviewIds: ReadonlySet<number>,
  logger: Logger,
  expectedScope?: string | null,
): Promise<ProvenanceCheckResult> {
  if (typeof review.id !== "number") return { verdict: "not-loupe" };

  // When scoped (`string`) or unscoped-only (`null`), reject any review whose
  // body marker explicitly belongs to another scope.
  const reviewBodyScope = parseReviewBodyScope(review.body);
  if (
    typeof expectedScope === "string" &&
    reviewBodyScope !== undefined &&
    reviewBodyScope !== expectedScope
  ) {
    return { verdict: "not-loupe" };
  }
  if (expectedScope === null && reviewBodyScope !== undefined) {
    return { verdict: "not-loupe" };
  }

  // Primary provenance: exact review ID recorded by Loupe in its own summary
  // state footer (authored by `self`). Immune to shared-PAT human spoofing
  // and covers both marker-only reviews and `submitRequestChangesReview` prose.
  if (recordedReviewIds.has(review.id)) {
    return { verdict: "loupe" };
  }

  // Fallback for legacy pre-v0.33.0 or unrecorded reviews: ONLY allowed when
  // `self` is a real bot account (`*[bot]`) where humans cannot post reviews
  // under the same login. Under a shared non-bot PAT, never dismiss unrecorded
  // reviews so a human review quoting Loupe markers is never touched.
  if (!isBotLogin(self)) {
    return { verdict: "not-loupe" };
  }

  if (typeof octokit.pulls?.listCommentsForReview !== "function") {
    const trimmed = typeof review.body === "string" ? review.body.trim() : "";
    return trimmed.length > 0 && isLoupeReviewMarkerBody(trimmed)
      ? { verdict: "loupe" }
      : { verdict: "not-loupe" };
  }

  let reviewComments: readonly ListedReviewComment[];
  try {
    const res = await paginateWithTruncation<ListedReviewComment>(
      octokit,
      octokit.pulls.listCommentsForReview,
      {
        owner: ref.owner,
        repo: ref.repo,
        pull_number: ref.pull_number,
        review_id: review.id,
        per_page: 100,
      },
    );
    if (res.truncated) {
      logger.warn(
        "Review comment scan hit pagination cap while verifying provenance; failing closed",
        { reviewId: review.id },
      );
      return { verdict: "truncated" };
    }
    reviewComments = res.items;
  } catch (err: unknown) {
    logger.warn(
      "Could not inspect review comments for Loupe provenance; skipping review dismissal",
      {
        reviewId: review.id,
        error: err instanceof Error ? err.message : String(err),
      },
    );
    return { verdict: "not-loupe" };
  }

  const allCommentsAreLoupe = reviewComments.every((c) => {
    if (!isExactActor(c.user?.login, self) || typeof c.body !== "string") {
      return false;
    }
    const marker = parseFindingMarker(c.body);
    if (!marker) return false;
    if (expectedScope === null && marker.scope !== undefined) return false;
    if (typeof expectedScope === "string" && marker.scope !== expectedScope) {
      return false;
    }
    return true;
  });
  if (!allCommentsAreLoupe) {
    return { verdict: "not-loupe" };
  }

  const trimmed = typeof review.body === "string" ? review.body.trim() : "";
  if (trimmed.length > 0) {
    return isLoupeReviewMarkerBody(trimmed)
      ? { verdict: "loupe" }
      : { verdict: "not-loupe" };
  }

  // Legacy empty-body inline REQUEST_CHANGES review on a bot account: require
  // at least one Loupe finding comment (and zero non-Loupe comments, checked above).
  return reviewComments.length > 0
    ? { verdict: "loupe" }
    : { verdict: "not-loupe" };
}

/**
 * Strict fail-closed authorization check for review-dismissal clearance.
 * Unlike `isAuthorizedResolver` (which falls back to `true` when neither
 * permission API nor association metadata is available in legacy tests),
 * this check ALWAYS fails closed (`false`) unless write/maintain/admin repo
 * permission or a trusted `authorAssociation` (`OWNER`/`MEMBER`/`COLLABORATOR`)
 * is positively established.
 */
async function isAuthorizedDismissalResolver(
  octokit: Octokit,
  ref: PullRef,
  resolverLogin: string,
  replies: LoupeThread["replies"],
): Promise<boolean> {
  const permTrusted = await checkCollaboratorWriteAccess(
    octokit,
    ref,
    resolverLogin,
  );
  if (permTrusted !== undefined) return permTrusted;

  for (const reply of replies) {
    if (!isSameActor(reply.author, resolverLogin)) continue;
    if (isTrustedAssociation(reply.authorAssociation)) {
      return true;
    }
  }
  return false;
}

export const VERIFIED_FIXED_LINE_RE =
  /^\s*✅ Verified fixed in `([0-9a-f]{7,40})`/im;
/**
 * Determine whether a resolved Loupe blocker/unknown-severity thread was
 * legitimately cleared (by Loupe itself or an authorized maintainer/collaborator),
 * rather than unilaterally resolved by an untrusted PR author.
 */
async function isResolvedBlockingThreadAuthorized(
  octokit: Octokit,
  ref: PullRef,
  thread: LoupeThread,
  self: string,
): Promise<boolean> {
  if (thread.resolvedBy) {
    // Bot self-resolution (Verified fixed, outdated re-anchor, stranded sweep,
    // or @loupe dismiss after respond.ts authorization gate).
    if (isBotLogin(self) && isSameActor(thread.resolvedBy, self)) {
      // Decide on the latest Loupe reply that carries clearance meaning
      // (clearance, re-flag, or dismissal confirmation). A later plain
      // acknowledgment (e.g. an idempotent `already dismissed` retry) must
      // never mask an earlier dismissal confirmation's authorization check.
      const lastMeaningfulReply = [...thread.replies]
        .reverse()
        .find(
          (r) =>
            isSameActor(r.author, self) &&
            !r.hasLeadingWhitespace &&
            (isLoupeClearanceReply(r.body) ||
              r.body.startsWith(REFLAG_MARKER) ||
              parseTrustedDismissalReply(r.body) !== undefined),
        );
      if (
        lastMeaningfulReply &&
        !isLoupeClearanceReply(lastMeaningfulReply.body) &&
        !lastMeaningfulReply.body.startsWith(REFLAG_MARKER)
      ) {
        const dismissal = parseTrustedDismissalReply(lastMeaningfulReply.body);
        if (dismissal) {
          const actorPerm = await checkCollaboratorWriteAccess(
            octokit,
            ref,
            dismissal.actor,
          );
          // Fail closed when the permission API is missing or errors.
          if (actorPerm !== true) return false;
        }
      }
      return true;
    }
    return isAuthorizedDismissalResolver(
      octokit,
      ref,
      thread.resolvedBy,
      thread.replies,
    );
  }

  // Fallback when GraphQL `resolvedBy` is null/omitted: only accept explicit
  // bot-authored `Verified fixed` / `dismissal-superseded` / authorized
  // `@loupe dismiss` confirmation replies.
  if (isBotLogin(self)) {
    const lastSelfReply = [...thread.replies]
      .reverse()
      .find((r) => isSameActor(r.author, self));
    if (lastSelfReply && !lastSelfReply.hasLeadingWhitespace) {
      if (
        isVerifiedFixedReply(lastSelfReply.body) ||
        isDismissalSupersededReply(lastSelfReply.body)
      ) {
        return true;
      }
      const dismissal = parseTrustedDismissalReply(lastSelfReply.body);
      if (dismissal) {
        const actorPerm = await checkCollaboratorWriteAccess(
          octokit,
          ref,
          dismissal.actor,
        );
        return actorPerm === true;
      }
    }
  }
  return false;
}

/** How an unresolved bot-cleared thread may count as cleared for dismissal. */
type UnresolvedClearanceContext = {
  /** Chat `@loupe dismiss`: no reviewer re-ran, so no bot clearance counts. */
  readonly chatDismiss: boolean;
  readonly runHeadSha: string;
  readonly inRunClearedThreadIds?: ReadonlySet<string>;
};

/**
 * Decide whether an UNRESOLVED Loupe blocker/unknown-severity thread was
 * nonetheless cleared. Only applies when Loupe runs as a bot that GitHub
 * refuses to let resolve threads (`viewerCanResolve === false`, e.g.
 * `github-actions[bot]` under `GITHUB_TOKEN`): Loupe posts its clearance reply
 * but cannot flip `isResolved`, so a human resolve-then-reopen is invisible.
 * Fails closed otherwise:
 * - `viewerCanResolve` `true`/`undefined`: Loupe could have resolved it, so an
 *   open thread means a human reopened it (or clearance never happened).
 * - Non-bot (shared PAT) actors: a human could author the clearance text.
 * - Truncated replies: the latest self reply is unknown.
 * - The LATEST self reply decides; any later Loupe reply (re-flag,
 *   discussion) invalidates an earlier clearance.
 * - A trusted `@loupe dismiss` confirmation counts only when its actor has
 *   positively verified write access.
 * - Chat dismiss: bot clearances (`Verified fixed`, stranded-cleared,
 *   dismissal-superseded) never count; only authorized dismissals do.
 * - Review runs: a bot clearance counts only when its SHA matches
 *   `runHeadSha` and (when supplied) this run posted it
 *   (`inRunClearedThreadIds`), so a clearance from an older head or an
 *   earlier run at the same head cannot outlive a human reopen.
 */
async function getUnresolvedBlockingThreadClearance(
  octokit: Octokit,
  ref: PullRef,
  thread: LoupeThread,
  self: string,
  ctx: UnresolvedClearanceContext,
): Promise<"cleared" | "open" | "truncated"> {
  if (!isBotLogin(self) || thread.viewerCanResolve !== false) return "open";
  if (thread.commentsTruncated) return "truncated";
  const lastSelfReply = [...thread.replies]
    .reverse()
    .find((r) => isSameActor(r.author, self));
  if (!lastSelfReply || lastSelfReply.hasLeadingWhitespace) return "open";
  const dismissal = parseTrustedDismissalReply(lastSelfReply.body);
  if (dismissal) {
    // Require explicit positive authorization: a missing permission API or a
    // lookup error (`undefined`) must not clear an open blocker.
    const actorPerm = await checkCollaboratorWriteAccess(
      octokit,
      ref,
      dismissal.actor,
    );
    return actorPerm === true ? "cleared" : "open";
  }
  if (ctx.chatDismiss || !isLoupeClearanceReply(lastSelfReply.body)) {
    return "open";
  }
  if (!shaMatches(clearanceReplySha(lastSelfReply.body), ctx.runHeadSha)) {
    return "open";
  }
  if (
    ctx.inRunClearedThreadIds !== undefined &&
    !ctx.inRunClearedThreadIds.has(thread.threadId)
  ) {
    return "open";
  }
  return "cleared";
}

/**
 * Dismiss stale Loupe-authored `CHANGES_REQUESTED` reviews once all blockers on
 * the PR are verified cleared.
 *
 * Safety invariants (every check fails closed except the final `dismissReview`
 * API call, which fails open so permission/422/network errors never fail a run):
 * 1. Complete, non-degraded, non-filtered run with zero active blockers.
 * 2. Exact self-actor lookup (`getStrictSelfLogin`, failing closed on non-403
 *    `/user` errors) and exact actor matching on REST reviews/summaries.
 * 3. Zero blocking/unanchored/degraded/failed/skipped/running state in combined
 *    or active standalone summaries (checking both protected `loupe:state`
 *    footers and visible sections, failing closed on corruption or truncation).
 * 4. Strict Loupe provenance: recorded review ID from Loupe's own summary state
 *    footer, or (bot accounts only) pure Loupe marker body / legacy empty-body
 *    review with >=1 Loupe finding comment and zero non-Loupe comments.
 * 5. PR-wide thread clearance across ALL Loupe threads (resolved and unresolved),
 *    allowlisting only explicit `warning`/`nit`, failing closed on pagination
 *    truncation, and requiring every resolved blocking thread to be cleared by
 *    Loupe or an authorized collaborator (never an untrusted PR author).
 * 6. Live PR freshness (`checkPublishable` on `runHeadSha`) revalidated
 *    immediately before EACH `pulls.dismissReview` call.
 */
export async function dismissStaleLoupeRequestChanges(
  octokit: Octokit,
  ref: PullRef,
  logger: Logger,
  opts: DismissStaleRequestChangesOptions,
): Promise<DismissStaleRequestChangesResult> {
  if (opts.hasActiveBlockers) {
    logger.info(
      "Keeping Loupe REQUEST_CHANGES review: this run still reports active blockers",
    );
    return { dismissedReviewIds: [], skippedReason: "active-blockers" };
  }
  if (opts.incomplete) {
    return { dismissedReviewIds: [], skippedReason: "incomplete-run" };
  }
  if (opts.degraded) {
    return { dismissedReviewIds: [], skippedReason: "degraded-run" };
  }
  if (!opts.runHeadSha) {
    return { dismissedReviewIds: [], skippedReason: "missing-head-sha" };
  }
  if (
    typeof octokit.paginate !== "function" ||
    typeof octokit.pulls?.listReviews !== "function" ||
    typeof octokit.pulls?.dismissReview !== "function"
  ) {
    return { dismissedReviewIds: [], skippedReason: "api-unavailable" };
  }

  const selfResult = await getStrictSelfLogin(octokit);
  if (!selfResult.ok) {
    logger.warn(
      "Could not verify authenticated GitHub actor before stale-review dismissal; failing closed",
      { reason: selfResult.reason },
    );
    return { dismissedReviewIds: [], skippedReason: selfResult.reason };
  }
  const self = selfResult.login;

  let reviews: readonly ListedPullReview[];
  try {
    const res = await paginateWithTruncation<ListedPullReview>(
      octokit,
      octokit.pulls.listReviews,
      {
        owner: ref.owner,
        repo: ref.repo,
        pull_number: ref.pull_number,
        per_page: 100,
      },
    );
    if (res.truncated) {
      logger.warn(
        "Pull request reviews scan hit pagination cap; failing closed on stale-review dismissal",
      );
      return {
        dismissedReviewIds: [],
        skippedReason: "truncated-reviews-scan",
      };
    }
    reviews = res.items;
  } catch (err: unknown) {
    logger.warn(
      "Could not list pull request reviews for stale-review dismissal; failing closed",
      { error: err instanceof Error ? err.message : String(err) },
    );
    return { dismissedReviewIds: [], skippedReason: "reviews-lookup-failed" };
  }

  const candidateReviews = reviews.filter(
    (r) =>
      r.state === "CHANGES_REQUESTED" &&
      typeof r.id === "number" &&
      isExactActor(r.user?.login, self),
  );
  if (candidateReviews.length === 0) {
    return { dismissedReviewIds: [], skippedReason: "no-stale-reviews" };
  }

  // Verify no preserved/unanchored blockers remain in combined or active
  // standalone Loupe summaries, and collect recorded Loupe review IDs from
  // verified summary state footers authored by `self`.
  const allowAnchored = Boolean(opts.allowAnchoredInlineBlockers);
  const recordedReviewIds = new Set<number>();
  // Recorded IDs are imported only from protected footers of summaries with
  // Loupe's own strict structure (never from quoted or prose-wrapped markers).
  const collectRecordedIds = (
    state: PersistedSummaryState | undefined,
  ): void => {
    for (const id of state?.reviewIds ?? []) {
      recordedReviewIds.add(id);
    }
  };

  if (opts.summaryScanTruncated) {
    logger.warn(
      "Combined summary issue-comment scan hit pagination cap; failing closed on stale-review dismissal",
    );
    return {
      dismissedReviewIds: [],
      skippedReason: "truncated-comment-scan",
    };
  }

  const scope = normalizeCommentScope(opts.scope);
  const parseTimestampMs = (raw?: string | null): number | undefined => {
    const t = Date.parse(raw ?? "");
    return Number.isFinite(t) ? t : undefined;
  };
  const isAuthoritativeUnrecordedClearance = (
    content: string,
    row: CombinedSummaryRow | undefined,
  ): boolean => {
    if (!row) return false;
    if (isScopeClearedSection(content, row)) return true;
    const counts = rowCounts(row);
    if (
      content.includes(DELTA_RUN_MARKER) ||
      Boolean(row.priorSha) ||
      isNoUpdateStub(content) ||
      Boolean(row.notRun) ||
      counts.failed ||
      counts.degraded ||
      counts.skipped ||
      counts.running ||
      counts.blockers > 0 ||
      (row.unanchoredBlockers ?? 0) > 0 ||
      (row.carriedUnanchoredBlockers ?? 0) > 0
    ) {
      return false;
    }
    return true;
  };
  const extractClearedCombinedReviewerShas = (
    body: string,
    expectedScope: string,
  ): Map<string, string> => {
    const cleared = new Map<string, string>();
    for (const match of body.matchAll(
      /<!-- loupe:section:([^\s]+):start -->\n([\s\S]*?)\n<!-- loupe:section:\1:end -->/g,
    )) {
      const reviewer = match[1];
      const content = match[2];
      if (!reviewer || content === undefined) continue;
      const parsedRow = parseSummaryRow(content);
      if (!isAuthoritativeUnrecordedClearance(content, parsedRow)) {
        continue;
      }
      const lines = summaryLines(content);
      const lastLine = lines[lines.length - 1] ?? "";
      const markerMatch =
        /^<!-- loupe:summary:([^\s]+) sha=([0-9a-f]{40}) -->$/.exec(lastLine);
      if (markerMatch?.[1] && markerMatch[2]) {
        const parsed = parseSummaryMarkerToken(markerMatch[1]);
        if (
          parsed &&
          parsed.scope === expectedScope &&
          parsed.reviewer === reviewer
        ) {
          cleared.set(reviewer, markerMatch[2]);
        }
        continue;
      }
      // Scope-cleared baseline resets intentionally omit `sha=` from the
      // summary marker so incremental baselines stay reset; verify them via
      // the explicit `clearedSha` clearance metadata on `loupe:row`.
      if (
        parsedRow &&
        isScopeClearedSection(content, parsedRow) &&
        lastLine === makeBaselineResetMarker(reviewer, expectedScope) &&
        parsedRow.clearedSha &&
        FULL_SHA_HEX_RE.test(parsedRow.clearedSha)
      ) {
        cleared.set(reviewer, parsedRow.clearedSha);
      }
    }
    return cleared;
  };
  type ClearedReviewerRecord = {
    readonly sha: string;
    readonly summaryTimeMs?: number;
    readonly fromCurrentRun: boolean;
  };
  const clearedReviewers = new Map<string, ClearedReviewerRecord>();
  const recordClearedReviewer = (
    entryScope: string,
    reviewer: string,
    sha: string,
    meta: {
      readonly summaryTimeMs?: number;
      readonly fromCurrentRun: boolean;
    },
  ): void => {
    const key = `${entryScope}\0${reviewer}`;
    const existing = clearedReviewers.get(key);
    if (
      !existing ||
      (meta.fromCurrentRun && !existing.fromCurrentRun) ||
      (meta.summaryTimeMs !== undefined &&
        (existing.summaryTimeMs === undefined ||
          meta.summaryTimeMs > existing.summaryTimeMs))
    ) {
      clearedReviewers.set(key, { sha, ...meta });
    }
  };

  if (opts.combinedSummaryBody !== undefined) {
    const summaryReason = checkCombinedSummaryBlocking(
      opts.combinedSummaryBody,
      allowAnchored,
      ref,
      scope,
    );
    if (summaryReason) {
      logger.debug(
        "Keeping Loupe REQUEST_CHANGES review: combined summary still records blocking state",
        { reason: summaryReason },
      );
      return { dismissedReviewIds: [], skippedReason: summaryReason };
    }
    const parsedCombined = parseTrustedCombinedSummary(
      opts.combinedSummaryBody,
      scope,
    );
    collectRecordedIds(parsedCombined?.state);
    if (scope && parsedCombined) {
      for (const [reviewer, sha] of extractClearedCombinedReviewerShas(
        opts.combinedSummaryBody,
        scope,
      )) {
        recordClearedReviewer(scope, reviewer, sha, { fromCurrentRun: true });
      }
    }
  } else {
    if (typeof octokit.issues?.listComments !== "function") {
      return {
        dismissedReviewIds: [],
        skippedReason: "summary-check-unavailable",
      };
    }
    let issueComments: ReadonlyArray<{
      readonly user?: { readonly login?: string | null } | null;
      readonly body?: string | null;
      readonly created_at?: string;
      readonly updated_at?: string;
    }>;
    try {
      const res = await paginateWithTruncation<{
        readonly user?: { readonly login?: string | null } | null;
        readonly body?: string | null;
        readonly created_at?: string;
        readonly updated_at?: string;
      }>(octokit, octokit.issues.listComments, {
        owner: ref.owner,
        repo: ref.repo,
        issue_number: ref.pull_number,
        per_page: 100,
      });
      if (res.truncated) {
        logger.warn(
          "PR issue comments scan hit pagination cap; failing closed on stale-review dismissal",
        );
        return {
          dismissedReviewIds: [],
          skippedReason: "truncated-comment-scan",
        };
      }
      issueComments = res.items;
    } catch (err: unknown) {
      logger.warn(
        "Could not read PR summary comments before stale-review dismissal; failing closed",
        { error: err instanceof Error ? err.message : String(err) },
      );
      return { dismissedReviewIds: [], skippedReason: "summary-check-failed" };
    }

    // Only Loupe's own combined structure counts: a newer shared-PAT comment
    // quoting the combined marker must neither stand in for the real summary
    // (hiding its blocking state) nor contribute recorded review IDs.
    // Match `upsertCombinedSummary`'s recency order so duplicate summaries for
    // the same scope select the comment that was actually updated most recently.
    const combinedByScope = new Map<
      string,
      {
        readonly body: string;
        readonly state?: PersistedSummaryState;
        readonly scope?: string;
        readonly summaryTimeMs?: number;
        readonly extraDuplicates: Array<{
          readonly body: string;
          readonly state?: PersistedSummaryState;
        }>;
      }
    >();
    for (const c of orderSummaryCommentsByRecency(issueComments, self)) {
      if (typeof c.body !== "string") {
        continue;
      }
      const parsed = parseTrustedCombinedSummary(c.body, scope ?? "*");
      if (!parsed) continue;
      const scopeKey = parsed.scope ?? "";
      const existing = combinedByScope.get(scopeKey);
      if (!existing) {
        const summaryTimeMs = parseTimestampMs(c.updated_at ?? c.created_at);
        combinedByScope.set(scopeKey, {
          body: c.body,
          ...(parsed.state ? { state: parsed.state } : {}),
          ...(parsed.scope ? { scope: parsed.scope } : {}),
          ...(summaryTimeMs !== undefined ? { summaryTimeMs } : {}),
          extraDuplicates: [],
        });
      } else {
        // Keep older duplicate same-scope combined summaries so we verify every
        // blocking reviewer they recorded is covered and cleared by the
        // authoritative summary before importing any review IDs from them.
        existing.extraDuplicates.push({
          body: c.body,
          ...(parsed.state ? { state: parsed.state } : {}),
        });
      }
    }
    const checkOlderDuplicateCombinedSummaryBlocking = (
      dup: { readonly body: string; readonly state?: PersistedSummaryState },
      winning: {
        readonly body: string;
        readonly state?: PersistedSummaryState;
        readonly scope?: string;
      },
    ): string | undefined => {
      const winningSections = new Map<string, string>();
      for (const match of winning.body.matchAll(
        /<!-- loupe:section:([^\s]+):start -->\n([\s\S]*?)\n<!-- loupe:section:\1:end -->/g,
      )) {
        const reviewer = match[1];
        const content = match[2];
        if (reviewer && content !== undefined) {
          winningSections.set(reviewer, content);
        }
      }
      const isCoveredAndCleared = (
        reviewer: string,
        reason: string,
      ): boolean => {
        const winContent = winningSections.get(reviewer);
        if (winContent === undefined) return false;
        const winRow = parseSummaryRow(winContent);
        if (reason === "preserved-blockers") {
          return (
            winRow !== undefined &&
            !isNoUpdateStub(winContent) &&
            (isScopeClearedSection(winContent, winRow) || !winRow.notRun)
          );
        }
        return isAuthoritativeUnrecordedClearance(winContent, winRow);
      };

      const dupStateParsed = parseSummaryState(dup.body);
      if (dupStateParsed.found && !dupStateParsed.valid) {
        return "unparseable-combined-summary";
      }
      if (dup.state) {
        for (const [reviewer, rState] of Object.entries(dup.state.reviewers)) {
          const reason = checkPersistedReviewerBlocking(rState, allowAnchored);
          if (reason && !isCoveredAndCleared(reviewer, reason)) {
            return reason;
          }
        }
      }

      const startMarkers = [
        ...dup.body.matchAll(/<!-- loupe:section:([^\s]+):start -->/g),
      ];
      const endMarkers = [
        ...dup.body.matchAll(/<!-- loupe:section:([^\s]+):end -->/g),
      ];
      const dupSections: Array<{
        readonly reviewer: string;
        readonly content: string;
      }> = [];
      for (const match of dup.body.matchAll(
        /<!-- loupe:section:([^\s]+):start -->\n([\s\S]*?)\n<!-- loupe:section:\1:end -->/g,
      )) {
        const reviewer = match[1];
        const content = match[2];
        if (reviewer && content !== undefined) {
          dupSections.push({ reviewer, content });
        }
      }
      const dupState = dup.state;
      const dupCleanlyTrimmed =
        dupState !== undefined &&
        Object.keys(dupState.reviewers).length > 0 &&
        dup.body.includes("_(summary trimmed to fit GitHub comment limit)_") &&
        startMarkers.every(
          (m) => m[1] !== undefined && Object.hasOwn(dupState.reviewers, m[1]),
        );

      if (startMarkers.length > 0 || endMarkers.length > 0) {
        if (
          (dupSections.length !== startMarkers.length ||
            dupSections.length !== endMarkers.length) &&
          !dupCleanlyTrimmed
        ) {
          return "unparseable-combined-summary";
        }
        for (const { reviewer, content } of dupSections) {
          const parsedRow = parseSummaryRow(content);
          const row =
            parsedRow ??
            inferLegacySummaryRow(reviewer, content, ref, winning.scope);
          if (!parsedRow && row.verdict === "Previous review") {
            if (
              !isCoveredAndCleared(reviewer, "unparseable-combined-summary")
            ) {
              return "unparseable-combined-summary";
            }
            continue;
          }
          const reason = checkSummaryRowBlocking(row, content, allowAnchored);
          if (reason && !isCoveredAndCleared(reviewer, reason)) {
            return reason;
          }
        }
        return undefined;
      }

      if (!dup.state || Object.keys(dup.state.reviewers).length === 0) {
        return checkCombinedSummaryBlocking(
          dup.body,
          allowAnchored,
          ref,
          winning.scope,
        );
      }
      return undefined;
    };
    let foundSummary = false;
    if (combinedByScope.size > 0) {
      foundSummary = true;
      for (const combined of combinedByScope.values()) {
        const summaryReason = checkCombinedSummaryBlocking(
          combined.body,
          allowAnchored,
          ref,
          combined.scope,
        );
        if (summaryReason) {
          logger.debug(
            "Keeping Loupe REQUEST_CHANGES review: combined summary still records blocking state",
            { reason: summaryReason },
          );
          return { dismissedReviewIds: [], skippedReason: summaryReason };
        }
        for (const dup of combined.extraDuplicates) {
          const dupReason = checkOlderDuplicateCombinedSummaryBlocking(
            dup,
            combined,
          );
          if (dupReason) {
            logger.debug(
              "Keeping Loupe REQUEST_CHANGES review: older duplicate combined summary still records unassessed blocking state",
              { reason: dupReason },
            );
            return { dismissedReviewIds: [], skippedReason: dupReason };
          }
        }
        collectRecordedIds(combined.state);
        for (const dup of combined.extraDuplicates) {
          collectRecordedIds(dup.state);
        }
        if (combined.scope) {
          for (const [reviewer, sha] of extractClearedCombinedReviewerShas(
            combined.body,
            combined.scope,
          )) {
            recordClearedReviewer(combined.scope, reviewer, sha, {
              fromCurrentRun: false,
              ...(combined.summaryTimeMs !== undefined
                ? { summaryTimeMs: combined.summaryTimeMs }
                : {}),
            });
          }
        }
      }
    } else if (opts.requireCombinedSummary) {
      return {
        dismissedReviewIds: [],
        skippedReason: "combined-summary-missing",
      };
    }

    const standaloneSummaries = issueComments.filter((c) => {
      if (
        !isExactActor(c.user?.login, self) ||
        typeof c.body !== "string" ||
        isAnyCombinedSummaryMarker(c.body) ||
        c.body.includes("<!-- loupe:summary:stale -->")
      ) {
        return false;
      }
      for (const match of c.body.matchAll(
        /<!-- loupe:summary:([^\s]+)(?: sha=[0-9a-f]{40})?(?: degraded=1 attemptedSha=[0-9a-f]{7,40})? -->/g,
      )) {
        const token = match[1];
        if (!token) continue;
        const parsed = parseSummaryMarkerToken(token);
        if (!parsed) continue;
        if (!scope || parsed.scope === scope) return true;
      }
      return false;
    });
    for (const summary of standaloneSummaries) {
      if (typeof summary.body !== "string") continue;
      foundSummary = true;
      const summaryReason = checkStandaloneSummaryBlocking(
        summary.body,
        allowAnchored,
      );
      if (summaryReason) {
        logger.debug(
          "Keeping Loupe REQUEST_CHANGES review: standalone summary still records blocking state",
          { reason: summaryReason },
        );
        return { dismissedReviewIds: [], skippedReason: summaryReason };
      }
      const trusted = parseAnyTrustedStandaloneSummary(summary.body);
      if (!scope || trusted?.scope === scope) {
        collectRecordedIds(trusted?.state);
        const parsedRow = parseSummaryRow(summary.body);
        const clearedSha =
          trusted?.sha ??
          (parsedRow &&
          isScopeClearedSection(summary.body, parsedRow) &&
          parsedRow.clearedSha &&
          FULL_SHA_HEX_RE.test(parsedRow.clearedSha)
            ? parsedRow.clearedSha
            : undefined);
        if (
          trusted?.scope &&
          trusted.reviewer &&
          clearedSha &&
          isAuthoritativeUnrecordedClearance(summary.body, parsedRow)
        ) {
          const summaryTimeMs = parseTimestampMs(
            summary.updated_at ?? summary.created_at,
          );
          recordClearedReviewer(trusted.scope, trusted.reviewer, clearedSha, {
            fromCurrentRun: false,
            ...(summaryTimeMs !== undefined ? { summaryTimeMs } : {}),
          });
        }
      }
    }

    const scopedSummaries = issueComments.filter((c) => {
      if (
        !isExactActor(c.user?.login, self) ||
        typeof c.body !== "string" ||
        c.body.includes("<!-- loupe:summary:stale -->")
      ) {
        return false;
      }
      const parsed = parseAnyTrustedScopedSummary(c.body);
      if (!parsed) return false;
      return !scope || parsed.scope === scope;
    });
    for (const summary of scopedSummaries) {
      if (typeof summary.body !== "string") continue;
      const trustedScoped = parseAnyTrustedScopedSummary(summary.body);
      if (!trustedScoped) continue;
      foundSummary = true;
      collectRecordedIds(trustedScoped.state);
      const scopedReason = checkScopedSummaryBlocking(
        summary.body,
        allowAnchored,
      );
      if (scopedReason) {
        logger.debug(
          "Keeping Loupe REQUEST_CHANGES review: scoped summary still records blocking state",
          { reason: scopedReason },
        );
        return { dismissedReviewIds: [], skippedReason: scopedReason };
      }
    }

    if (opts.requireSummary && !foundSummary) {
      return { dismissedReviewIds: [], skippedReason: "summary-missing" };
    }
  }

  // An unrecorded scoped bot review (e.g. a prior run crashed before writing
  // its summary footer) may be dismissed ONLY when a trusted clean summary for
  // that exact `(scope, reviewer)` covers the current run head and strictly
  // postdates the review. Otherwise fail closed and leave the review in place.
  const isUnrecordedScopedBotReviewCleared = (
    r: ListedPullReview,
    requiredScope?: string,
  ): boolean => {
    if (!isBotLogin(self)) return false;
    if (
      !isLoupeReviewMarkerBody(typeof r.body === "string" ? r.body.trim() : "")
    ) {
      return false;
    }
    const parsedReviewMarker =
      parseLoupeReviewMarker(r.body) ?? parseBlockerUpgradeMarker(r.body);
    if (!parsedReviewMarker?.scope || !parsedReviewMarker.reviewer) {
      return false;
    }
    if (
      requiredScope !== undefined &&
      parsedReviewMarker.scope !== requiredScope
    ) {
      return false;
    }
    const reviewSha =
      (typeof r.commit_id === "string" && r.commit_id.length > 0
        ? r.commit_id
        : undefined) ?? parsedReviewMarker.sha;
    if (reviewSha === undefined || shaMatches(reviewSha, opts.runHeadSha)) {
      return false;
    }
    const clearance = clearedReviewers.get(
      `${parsedReviewMarker.scope}\0${parsedReviewMarker.reviewer}`,
    );
    if (!clearance || !shaMatches(clearance.sha, opts.runHeadSha)) {
      return false;
    }
    if (!clearance.fromCurrentRun) {
      const reviewTimeMs = parseTimestampMs(r.submitted_at);
      if (
        clearance.summaryTimeMs === undefined ||
        reviewTimeMs === undefined ||
        clearance.summaryTimeMs <= reviewTimeMs
      ) {
        return false;
      }
    }
    return true;
  };

  // Isolate dismissal by scope:
  // - Scoped run (`scope` set): only consider CHANGES_REQUESTED reviews
  //   explicitly recorded by this scope's summary (or a superseded prior-head
  //   bot review whose exact `(scope, reviewer)` passed fresh clearance at the
  //   current head), and never reviews stamped with another scope's marker.
  // - Unscoped run supplying only its own `combinedSummaryBody`: restrict to
  //   the unscoped namespace (`expectedScope = null`), excluding reviews
  //   stamped with any scoped marker so an unscoped workflow never dismisses a
  //   sibling scoped workflow's unanchored blocker.
  // - PR-wide mode (`scope` unset and `combinedSummaryBody` omitted): every
  //   present scope's summary was checked above; unrecorded prior-head scoped
  //   bot reviews require fresh, postdating clearance for their own
  //   `(scope, reviewer)`.
  const expectedReviewScope: string | null | undefined =
    scope ?? (opts.combinedSummaryBody !== undefined ? null : undefined);
  const scopedCandidateReviews = scope
    ? candidateReviews.filter((r) => {
        if (
          typeof r.id !== "number" ||
          (!recordedReviewIds.has(r.id) &&
            !isUnrecordedScopedBotReviewCleared(r, scope))
        ) {
          return false;
        }
        const bodyScope = parseReviewBodyScope(r.body);
        return bodyScope === undefined || bodyScope === scope;
      })
    : expectedReviewScope === null
      ? candidateReviews.filter(
          (r) => parseReviewBodyScope(r.body) === undefined,
        )
      : candidateReviews.filter((r) => {
          const bodyScope = parseReviewBodyScope(r.body);
          if (bodyScope === undefined) return true;
          if (typeof r.id === "number" && recordedReviewIds.has(r.id)) {
            return true;
          }
          return isUnrecordedScopedBotReviewCleared(r);
        });
  if (
    (scope || expectedReviewScope === null) &&
    scopedCandidateReviews.length === 0
  ) {
    return {
      dismissedReviewIds: [],
      skippedReason: "no-scoped-loupe-reviews",
    };
  }

  // Verify Loupe provenance for every candidate review.
  const verifiedReviewIds: number[] = [];
  const seenIds = new Set<number>();
  for (const review of scopedCandidateReviews) {
    if (typeof review.id !== "number" || seenIds.has(review.id)) continue;
    const provenance = await checkLoupeReviewProvenance(
      octokit,
      ref,
      review,
      self,
      recordedReviewIds,
      logger,
      expectedReviewScope,
    );
    if (provenance.verdict === "truncated") {
      return {
        dismissedReviewIds: [],
        skippedReason: "truncated-review-comments",
      };
    }
    if (provenance.verdict === "loupe") {
      seenIds.add(review.id);
      verifiedReviewIds.push(review.id);
    }
  }
  if (verifiedReviewIds.length === 0) {
    return {
      dismissedReviewIds: [],
      skippedReason: "no-loupe-authored-reviews",
    };
  }

  // PR-wide check across ALL Loupe threads (resolved and unresolved):
  // allowlist ONLY explicit `warning` and `nit`. Any other severity (including
  // `blocker`, `undefined`, or unknown values) blocks unless resolved by Loupe
  // itself or an authorized maintainer/collaborator. Revalidated immediately
  // before EACH `dismissReview` call alongside `checkPublishable` so a blocker
  // thread reopened mid-loop (without advancing headSha) stops remaining writes.
  if (typeof octokit.graphql !== "function") {
    return {
      dismissedReviewIds: [],
      skippedReason: "thread-check-unavailable",
    };
  }
  const verifyPrWideThreadClearance = async (): Promise<string | undefined> => {
    try {
      const { threads: allThreads, truncated: threadsTruncated } =
        await listLoupeThreadsWithMeta(octokit, ref, {
          unresolvedOnly: false,
          selfLogin: self,
        });
      if (threadsTruncated) {
        logger.warn(
          "Loupe thread scan hit pagination cap; failing closed on stale-review dismissal",
        );
        return "truncated-thread-scan";
      }
      // When dismissing only one scope's (or only unscoped) verified reviews,
      // apply the thread clearance gate to that namespace's threads so sibling
      // scopes' unresolvable threads (cleared by sibling runs with their own
      // `inRunClearedThreadIds`) never deadlock dismissal. Keep the PR-wide
      // gate across all scopes for PR-wide dismissal (`expectedReviewScope === undefined`).
      const scopedThreads =
        expectedReviewScope === undefined
          ? allThreads
          : expectedReviewScope === null
            ? allThreads.filter((t) => t.scope === undefined)
            : allThreads.filter((t) => t.scope === expectedReviewScope);
      const blockingThreads = scopedThreads.filter(
        (t) => t.severity !== "warning" && t.severity !== "nit",
      );
      const unresolvedBlocking: LoupeThread[] = [];
      for (const thread of blockingThreads) {
        if (thread.isResolved) continue;
        const clearance = await getUnresolvedBlockingThreadClearance(
          octokit,
          ref,
          thread,
          self,
          {
            chatDismiss: allowAnchored,
            runHeadSha: opts.runHeadSha,
            ...(opts.inRunClearedThreadIds
              ? { inRunClearedThreadIds: opts.inRunClearedThreadIds }
              : {}),
          },
        );
        if (clearance === "truncated") {
          logger.warn(
            "Unresolvable Loupe blocker thread replies hit pagination cap; failing closed on stale-review dismissal",
            { threadId: thread.threadId },
          );
          return "truncated-thread-scan";
        }
        if (clearance === "open") unresolvedBlocking.push(thread);
      }
      if (unresolvedBlocking.length > 0) {
        logger.info(
          "Keeping Loupe REQUEST_CHANGES review: unresolved Loupe blocker threads remain",
          {
            count: unresolvedBlocking.length,
            unknownSeverity: unresolvedBlocking.filter(
              (t) => t.severity === undefined,
            ).length,
            threadIds: unresolvedBlocking.slice(0, 10).map((t) => t.threadId),
          },
        );
        return "open-blocker-threads";
      }
      for (const thread of blockingThreads) {
        if (!thread.isResolved) continue;
        if (thread.commentsTruncated) {
          logger.warn(
            "Loupe blocker thread replies hit pagination cap; failing closed on stale-review dismissal",
            { threadId: thread.threadId },
          );
          return "truncated-thread-scan";
        }
        const authorized = await isResolvedBlockingThreadAuthorized(
          octokit,
          ref,
          thread,
          self,
        );
        if (!authorized) {
          logger.info(
            "Keeping Loupe REQUEST_CHANGES review: resolved blocker thread lacks authorized clearance",
            { threadId: thread.threadId, resolvedBy: thread.resolvedBy },
          );
          return "unauthorized-blocker-resolution";
        }
      }
      return undefined;
    } catch (err: unknown) {
      logger.warn(
        "Could not query Loupe threads before stale-review dismissal; failing closed",
        { error: err instanceof Error ? err.message : String(err) },
      );
      return "thread-check-failed";
    }
  };

  // Revalidate both PR-wide blocking-thread clearance and live PR freshness
  // immediately before EACH `dismissReview` call.
  const dismissedReviewIds: number[] = [];
  const message = opts.message ?? "All Loupe blockers resolved.";
  let stoppedReason: string | undefined;
  for (const reviewId of verifiedReviewIds) {
    const threadBlockReason = await verifyPrWideThreadClearance();
    if (threadBlockReason) {
      stoppedReason = threadBlockReason;
      break;
    }

    if (typeof octokit.pulls?.get !== "function") {
      stoppedReason = "freshness-check-unavailable";
      break;
    }

    try {
      const publishable = await checkPublishable(octokit, ref, opts.runHeadSha);
      if (!publishable.publishable) {
        logger.debug(
          "Stopping stale Loupe REQUEST_CHANGES dismissal: PR is no longer on the reviewed head",
          {
            reason: publishable.reason,
            runHeadSha: opts.runHeadSha,
            remainingReviewId: reviewId,
          },
        );
        stoppedReason = publishable.reason;
        break;
      }
    } catch (err: unknown) {
      logger.warn(
        "Could not verify PR freshness before stale-review dismissal; failing closed",
        { error: err instanceof Error ? err.message : String(err) },
      );
      stoppedReason = "freshness-check-failed";
      break;
    }

    opts.signal?.throwIfAborted();
    if (opts.admitMutation && !opts.admitMutation()) {
      stoppedReason = "superseded";
      break;
    }
    try {
      await octokit.pulls.dismissReview({
        ...requestSignal(opts.signal, { admitMutation: opts.admitMutation }),
        owner: ref.owner,
        repo: ref.repo,
        pull_number: ref.pull_number,
        review_id: reviewId,
        message,
      });
      dismissedReviewIds.push(reviewId);
    } catch (err: unknown) {
      if (isSupersededMutationError(err)) {
        stoppedReason = "superseded";
        break;
      }
      logger.warn("Could not dismiss stale Loupe REQUEST_CHANGES review", {
        reviewId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (dismissedReviewIds.length > 0) {
    logger.info("Dismissed stale Loupe REQUEST_CHANGES review(s)", {
      reviewIds: dismissedReviewIds,
      headSha: opts.runHeadSha,
      ...(stoppedReason ? { stoppedReason } : {}),
    });
    return {
      dismissedReviewIds,
      ...(stoppedReason ? { skippedReason: stoppedReason } : {}),
    };
  }
  if (stoppedReason) {
    logger.info("Kept stale Loupe REQUEST_CHANGES review(s)", {
      reviewIds: verifiedReviewIds,
      stoppedReason,
      headSha: opts.runHeadSha,
    });
  }
  return {
    dismissedReviewIds: [],
    skippedReason: stoppedReason ?? "dismiss-failed",
  };
}

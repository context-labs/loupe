import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";

import {
  aggregateReviewOutcomes,
  applyCarriedSummaryCounts,
  assembleCombinedSummary,
  checkPrOpen,
  checkPublishable,
  checkRunExternalId,
  cleanupStrandedThreads,
  computeFindingFingerprint,
  countSeverities,
  createInProgressCheckRun,
  createPrefixPrewarmCoordinator,
  DEFAULT_PREWARM_WAIT_TIMEOUT_MS,
  createReviewRunCache,
  DEFAULT_CHECK_RUN_NAME,
  dedupeFindings,
  dismissStaleLoupeRequestChanges,
  encodeSummaryRow,
  fetchConventions,
  fetchPullContext,
  fetchPullHistory,
  fetchReviewThreadsSnapshot,
  filterScopedPaths,
  findDuplicateEnsembleLeg,
  findingFingerprintMarker,
  formatCheckRunName,
  formatInlineComment,
  formatModelDisplay,
  formatModelList,
  hasCacheEnabledDetectorLeg,
  type HarnessName,
  isDegraded,
  isDismissedFinding,
  listOpenLoupeFindings,
  listResolvedLoupeFindings,
  makeBlockerUpgradeMarker,
  makeMarker,
  makeOctokit,
  matchesReviewerScope,
  parseSummaryRow,
  planStreamingDedup,
  postIssueComment,
  publishReviewCheckRun,
  reconcileOrphanedInProgressCheckRuns,
  resolveEnsembleVoterIds,
  resolvePrewarmPrefix,
  resolveWithin,
  retainCanonicalDiffFile,
  makeBaselineResetMarker,
  makeSummaryMarker,
  SCOPE_CLEARED_STUB_MARKER,
  severityRank,
  shouldRunVerifyCommand,
  submitRequestChangesReview,
  summaryTakeaway,
  synthesizeFilteredCleanSummary,
  synthesizeMissingPatches,
  updateReviewComment,
  upsertCombinedSummary,
  type CarriedReviewCounts,
  type CombinedSectionEntry,
  type CombinedSummaryRow,
  type DiffFile,
  type EnsembleLegSpec,
  type Finding,
  type OpenLoupeFinding,
  type PostReviewPublishMeta,
  type ProducedReview,
  type PublishCheck,
  type PublishedBeforeFailure,
  type PublishedFindingRecord,
  type PullContext,
  type PullHistory,
  type PullRef,
  type ReviewDiagnostics,
  type ReviewResult,
  type ReviewThreadsSnapshot,
  type ReviewerFindings,
  type SkipReason,
  type StreamingUpgradeAction,
  type SummaryFindingRow,
} from "@loupe/core";
import { HarnessError, type HarnessErrorKind } from "@loupe/harness";
import type { Logger } from "@loupe/logger";
import type { Octokit } from "@octokit/rest";

import type { Config } from "./config";
import {
  createPrWatcher,
  type PrWatcher,
  type TerminationReason,
  type WatcherTerminationReason,
} from "./pr-watcher";
import { loadReviewers, type Reviewer } from "./reviewers";
import {
  formatResult,
  produceReviewPullRequest,
  publishReviewPullRequest,
  resultFromProduced,
  type RunInput,
} from "./run";
import {
  createTraceCollector,
  writeReviewsTraceToSummary,
  type ReviewerTrace,
} from "./trace";

type StreamingDedupEntry = PublishedFindingRecord & {
  readonly ownerReviewer: string;
  readonly ownerSlotIndex: number;
};

type DedupState = {
  readonly entries: StreamingDedupEntry[];
  requestedChangesSubmitted: boolean;
};

/** What one reviewer did: its result, or the failure that was reported on the PR. */
export class CombinedSummaryPublicationError extends Error {
  /** The reviewer outcomes from the completed run, recoverable when the
   * combined summary failed to post so a caller can still surface status. */
  readonly outcomes: readonly ReviewerOutcome[];
  constructor(cause: unknown, outcomes: readonly ReviewerOutcome[]) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "CombinedSummaryPublicationError";
    this.cause = cause;
    this.outcomes = outcomes;
  }
}

/**
 * Thrown by `runReviews` when the proactive PR watcher confirms that the PR
 * head moved (`head-moved`) or the PR was closed/merged (`pr-closed`). Callers
 * (`main.ts`, `respond.ts`) treat this as a clean early exit (`exitCode = 0`)
 * with `status=superseded` or `status=pr-closed` and `verdict=skipped`.
 */
export class ReviewSupersededError extends Error {
  readonly reason: WatcherTerminationReason;
  readonly outcomes: readonly ReviewerOutcome[];
  readonly exitCode = 0;

  constructor(
    reason: WatcherTerminationReason,
    outcomes: readonly ReviewerOutcome[] = [],
  ) {
    super(
      reason === "pr-closed"
        ? "Loupe review stopped: PR was closed or merged"
        : "Loupe review superseded: PR head moved to a newer commit",
    );
    this.name = "AbortError";
    this.reason = reason;
    this.outcomes = outcomes;
  }
}

export type ReviewerOutcome =
  | {
      readonly name: string;
      readonly ok: true;
      readonly result: ReviewResult;
      /** Counts the merged combined summary still shows (e.g. carried prior blockers). */
      readonly carried?: CarriedReviewCounts;
    }
  | {
      readonly name: string;
      readonly ok: false;
      readonly error: string;
      /** The classified HarnessError kind, if the failure was a harness error. */
      readonly kind?: HarnessErrorKind;
      readonly model?: string;
      readonly panelModels?: readonly string[];
      readonly verifyModel?: string;
      /** What GitHub confirmed before publication threw (e.g. 422 bisection). */
      readonly published?: PublishedBeforeFailure;
      readonly carried?: CarriedReviewCounts;
    };

/** Confirmed publication metadata to keep on a failed outcome, if any landed. */
function publishedBeforeFailure(meta: PostReviewPublishMeta | undefined): {
  readonly published?: PublishedBeforeFailure;
} {
  if (!meta) return {};
  const inline =
    meta.effectiveInline ?? meta.postedComments.map((c) => c.finding);
  const overflow = meta.overflow ?? [];
  const demotedBy422 = meta.demotedBy422 ?? [];
  if (
    !meta.requestedChanges &&
    inline.length === 0 &&
    overflow.length === 0 &&
    demotedBy422.length === 0
  ) {
    return {};
  }
  return {
    published: {
      requestedChanges: meta.requestedChanges,
      inline,
      ...(overflow.length > 0 ? { overflow } : {}),
      ...(demotedBy422.length > 0 ? { demotedBy422 } : {}),
    },
  };
}

/** One reviewer's produce phase: its produced review, or the failure reported on the PR. */
type ProducedOutcome =
  | {
      readonly name: string;
      readonly ok: true;
      readonly produced: ProducedReview;
    }
  | {
      readonly name: string;
      readonly ok: false;
      readonly error: string;
      readonly kind?: HarnessErrorKind;
    };

async function checkPrOpenFailOpen(
  octokit: Octokit,
  ref: PullRef,
  logger: Logger,
  context: string,
): Promise<
  { readonly open: true } | { readonly open: false; readonly reason: string }
> {
  if (typeof checkPrOpen !== "function") return { open: true };
  try {
    return await checkPrOpen(octokit, ref);
  } catch (err: unknown) {
    logger.warn(
      `Could not verify PR open state before ${context}; failing open`,
      {
        error: err instanceof Error ? err.message : String(err),
      },
    );
    return { open: true };
  }
}

async function checkPrOpenFailClosed(
  octokit: Octokit,
  ref: PullRef,
  logger: Logger,
  context: string,
): Promise<
  { readonly open: true } | { readonly open: false; readonly reason: string }
> {
  if (typeof checkPrOpen !== "function") return { open: true };
  try {
    return await checkPrOpen(octokit, ref);
  } catch (err: unknown) {
    logger.warn(
      `Could not verify PR open state before ${context}; failing closed`,
      {
        error: err instanceof Error ? err.message : String(err),
      },
    );
    return { open: false, reason: "unknown" };
  }
}

function shouldFailClosedPublishability(
  config: Config,
  ctx: CheckRunContext,
): boolean {
  return (
    ctx.terminatedReason !== null ||
    config.serializedPrLock === true ||
    (ctx.watcher !== undefined && ctx.watcher.freshness !== "fresh")
  );
}

async function checkPublishableFailOpen(
  octokit: Octokit,
  ref: PullRef,
  headSha: string,
  logger: Logger,
  context: string,
  failClosed = false,
  terminatedReason: TerminationReason | null = null,
): Promise<
  | { readonly publishable: true }
  | { readonly publishable: false; readonly reason: SkipReason }
> {
  if (terminatedReason === "pr-closed") {
    return { publishable: false, reason: "closed" };
  }
  if (terminatedReason === "head-moved" || terminatedReason === "signal") {
    return { publishable: false, reason: "head-moved" };
  }
  if (typeof checkPublishable !== "function") return { publishable: true };
  try {
    return await checkPublishable(octokit, ref, headSha);
  } catch (err: unknown) {
    if (failClosed) {
      logger.warn(
        `Could not verify PR publishable state for ${context}; failing closed`,
        {
          error: err instanceof Error ? err.message : String(err),
        },
      );
      return { publishable: false, reason: "head-moved" };
    }
    logger.warn(
      `Could not verify PR publishable state for ${context}; failing open`,
      {
        error: err instanceof Error ? err.message : String(err),
      },
    );
    return { publishable: true };
  }
}

/**
 * Head SHAs a combined-summary write speaks for: the run's prefetched head
 * plus every completed reviewer's reviewed head.
 */
function summaryAnchorShas(
  outcomes: readonly (ReviewerOutcome | undefined)[],
  prefetchedHeadSha: string | undefined,
): Set<string> {
  const shas = new Set<string>();
  if (prefetchedHeadSha) shas.add(prefetchedHeadSha);
  for (const o of outcomes) {
    if (o?.ok && o.result.reviewedHeadSha) shas.add(o.result.reviewedHeadSha);
  }
  return shas;
}

/**
 * Freshness gate for progressive and final combined-summary writes. The
 * summary carries per-reviewer blocker and scope-cleared state for one head,
 * so it must never overwrite the summary after a push moved the head (the
 * push triggers its own run): compare the live head to the run's anchor head
 * as well as the open state. Reviewers that saw different heads mean a push
 * landed mid-run, so the write is skipped. Lookup errors fail open, matching
 * the existing open-state gate; with no anchor head only open state is
 * checked.
 */
async function checkSummaryFreshness(
  octokit: Octokit,
  ref: PullRef,
  logger: Logger,
  context: string,
  anchorShas: ReadonlySet<string>,
  failClosed = false,
  terminatedReason: TerminationReason | null = null,
): Promise<
  { readonly fresh: true } | { readonly fresh: false; readonly reason: string }
> {
  if (terminatedReason === "pr-closed") {
    return { fresh: false, reason: "closed" };
  }
  if (terminatedReason === "head-moved" || terminatedReason === "signal") {
    return { fresh: false, reason: "head-moved" };
  }
  if (anchorShas.size > 1) return { fresh: false, reason: "head-moved" };
  const [anchor] = anchorShas;
  if (anchor) {
    const verdict = await checkPublishableFailOpen(
      octokit,
      ref,
      anchor,
      logger,
      context,
      failClosed,
      terminatedReason,
    );
    return verdict.publishable
      ? { fresh: true }
      : { fresh: false, reason: verdict.reason };
  }
  const open = failClosed
    ? await checkPrOpenFailClosed(octokit, ref, logger, context)
    : await checkPrOpenFailOpen(octokit, ref, logger, context);
  return open.open ? { fresh: true } : { fresh: false, reason: open.reason };
}

/**
 * Freshness gate for an empty produced review. A scope-cleared outcome clears
 * the reviewer's prior blockers, so it must never publish against a moved
 * head or a closed/merged PR: convert it to `skipped` (which preserves the
 * prior section and blocks dismissal). Fails closed on lookup errors. Other
 * empty outcomes (no delta) carry no state change and pass through.
 */
async function resultForEmptyProduced(
  octokit: Octokit,
  ref: PullRef,
  produced: ProducedReview,
  logger: Logger,
  label: string,
): Promise<ReviewResult> {
  const result = resultFromProduced(produced);
  if (!produced.empty?.scopeCleared || !result.scopeCleared) return result;
  let verdict: PublishCheck;
  if (typeof checkPublishable !== "function") {
    verdict = { publishable: true };
  } else {
    try {
      verdict = await checkPublishable(octokit, ref, produced.headSha);
    } catch (err: unknown) {
      logger.warn(
        `[${label}] could not verify freshness for scope-cleared outcome; skipping`,
        { error: err instanceof Error ? err.message : String(err) },
      );
      verdict = { publishable: false, reason: "head-moved" };
    }
  }
  if (verdict.publishable) return result;
  logger.warn(`[${label}] skipping scope-cleared outcome - PR no longer safe`, {
    reason: verdict.reason,
  });
  const {
    scopeCleared: _scopeCleared,
    reviewedHeadSha: _reviewedHeadSha,
    ...rest
  } = result;
  return { ...rest, skipped: { reason: verdict.reason } };
}

function computeCandidateFingerprints(
  producedReview: ProducedReview,
  candidates: readonly Finding[],
  fallbackWorkdir?: string,
): Map<Finding, string> {
  const fingerprints = new Map<Finding, string>();
  if (
    typeof computeFindingFingerprint !== "function" ||
    candidates.length === 0
  ) {
    return fingerprints;
  }
  const workdir = producedReview.workdir ?? fallbackWorkdir;
  const patchByPath = new Map<string, string>();
  for (const file of producedReview.files ?? []) {
    if (file.patch) patchByPath.set(file.path, file.patch);
  }
  const fileCache = new Map<string, string | undefined>();
  for (const candidate of candidates) {
    let fileContent: string | undefined;
    if (workdir && typeof resolveWithin === "function") {
      if (fileCache.has(candidate.path)) {
        fileContent = fileCache.get(candidate.path);
      } else {
        try {
          const abs = resolveWithin(workdir, candidate.path);
          fileContent = readFileSync(abs, "utf8");
        } catch {
          fileContent = undefined;
        }
        fileCache.set(candidate.path, fileContent);
      }
    }
    const diffPatch = patchByPath.get(candidate.path);
    const fp = computeFindingFingerprint({
      path: candidate.path,
      line: candidate.line,
      startLine: candidate.startLine,
      ...(fileContent !== undefined ? { fileContent } : {}),
      ...(diffPatch !== undefined ? { diffPatch } : {}),
    });
    if (fp) fingerprints.set(candidate, fp);
  }
  return fingerprints;
}

function reconcileResultWithPublishMeta(
  result: ReviewResult,
  publishMeta: PostReviewPublishMeta | undefined,
  extraRequestedChanges = false,
): ReviewResult {
  // `extraRequestedChanges` backs an in-place upgrade of a peer's already
  // counted finding; flag it so aggregation never counts that blocker twice.
  if (!publishMeta) {
    return extraRequestedChanges && !result.requestedChanges
      ? {
          ...result,
          requestedChanges: true,
          requestedChangesBacksUpgrade: true,
        }
      : result;
  }
  const backsUpgrade = extraRequestedChanges && !publishMeta.requestedChanges;
  const postedInline =
    publishMeta.effectiveInline ??
    publishMeta.postedComments.map((c) => c.finding);
  const postedOverflow =
    publishMeta.overflow !== undefined
      ? publishMeta.overflow
      : result.overflow.filter((f) => !postedInline.includes(f));
  const postedDropped = publishMeta.effectiveDropped ?? result.dropped;
  const preVerifyCapped = Math.max(
    0,
    result.diagnostics.cappedDropped - result.overflow.length,
  );
  return {
    ...result,
    inline: postedInline,
    inlineCount: postedInline.length,
    overflow: postedOverflow,
    dropped: postedDropped,
    droppedCount: postedDropped.length,
    ...(publishMeta.demotedBy422 && publishMeta.demotedBy422.length > 0
      ? { demotedBy422: publishMeta.demotedBy422 }
      : {}),
    ...(publishMeta.clearedThreadIds && publishMeta.clearedThreadIds.length > 0
      ? { clearedThreadIds: publishMeta.clearedThreadIds }
      : {}),
    diagnostics: {
      ...result.diagnostics,
      cappedDropped: preVerifyCapped + postedOverflow.length,
      offDiff: postedDropped.length,
    },
    requestedChanges: publishMeta.requestedChanges || extraRequestedChanges,
    ...(backsUpgrade ? { requestedChangesBacksUpgrade: true } : {}),
  };
}

function formatVerdictFromCounts(
  blockers: number,
  warnings: number,
  nits: number,
  degraded?: boolean,
): string {
  const bits: string[] = [];
  if (blockers > 0) bits.push(`🔴 ${blockers}`);
  if (warnings > 0) bits.push(`🟡 ${warnings}`);
  if (nits > 0) bits.push(`🔵 ${nits}`);
  if (bits.length === 0) bits.push("✅ No issues");
  if (degraded) bits.push("⚠️ degraded run");
  return bits.join(" · ");
}

function applyUpgradeToReviewerOutcome(
  outcome: ReviewerOutcome,
  previousFinding: Finding,
  upgradedFinding: Finding,
  existingUrl?: string,
): ReviewerOutcome {
  const prevSev = previousFinding.severity;
  const nextSev = upgradedFinding.severity;
  let replacedInline = false;
  const inline = outcome.ok ? outcome.result.inline : outcome.published?.inline;
  const nextInline = (inline ?? []).map((item) => {
    if (
      !replacedInline &&
      (item === previousFinding ||
        (item.path === previousFinding.path &&
          item.line === previousFinding.line &&
          item.title === previousFinding.title))
    ) {
      replacedInline = true;
      return upgradedFinding;
    }
    return item;
  });
  if (!outcome.ok) {
    return outcome.published && replacedInline
      ? { ...outcome, published: { ...outcome.published, inline: nextInline } }
      : outcome;
  }
  let nextSummaryBody = outcome.result.summaryBody;
  if (nextSummaryBody) {
    const parsed = parseSummaryRow(nextSummaryBody);
    if (parsed) {
      const existingFindings = parsed.findings;
      let targetIdx = -1;
      if (existingFindings) {
        if (existingUrl) {
          targetIdx = existingFindings.findIndex((r) => r.url === existingUrl);
        }
        if (targetIdx === -1 && previousFinding.title !== undefined) {
          targetIdx = existingFindings.findIndex(
            (r) =>
              r.path === previousFinding.path &&
              r.line === previousFinding.line &&
              r.title === previousFinding.title,
          );
        }
        if (targetIdx === -1) {
          targetIdx = existingFindings.findIndex(
            (r) =>
              r.path === previousFinding.path &&
              r.line === previousFinding.line,
          );
        }
      }
      const nextFindings: SummaryFindingRow[] | undefined =
        existingFindings?.map((rowFinding, idx) => {
          if (idx === targetIdx) {
            return {
              ...rowFinding,
              severity: nextSev,
              title: upgradedFinding.title ?? rowFinding.title,
              ...(upgradedFinding.suggestion !== undefined
                ? { hasSuggestion: true }
                : {}),
              ...(upgradedFinding.proof !== undefined
                ? { hasProof: true }
                : {}),
              ...(upgradedFinding.consensus !== undefined
                ? { consensus: upgradedFinding.consensus }
                : {}),
              ...(upgradedFinding.verifiedBy !== undefined
                ? { verifiedBy: upgradedFinding.verifiedBy }
                : {}),
            };
          }
          return rowFinding;
        });

      let blockers = parsed.blockers ?? 0;
      let warnings = parsed.warnings ?? 0;
      let nits = parsed.nits ?? 0;
      if (prevSev !== nextSev) {
        if (prevSev === "blocker") blockers = Math.max(0, blockers - 1);
        else if (prevSev === "warning") warnings = Math.max(0, warnings - 1);
        else nits = Math.max(0, nits - 1);

        if (nextSev === "blocker") blockers += 1;
        else if (nextSev === "warning") warnings += 1;
        else nits += 1;
      }

      const updatedRow: CombinedSummaryRow = {
        ...parsed,
        blockers,
        warnings,
        nits,
        verdict: formatVerdictFromCounts(
          blockers,
          warnings,
          nits,
          parsed.degraded,
        ),
        ...(blockers > 0 || warnings > 0 || nits > 0 ? { clean: false } : {}),
        ...(nextFindings ? { findings: nextFindings } : {}),
      };
      const updatedHeading = updatedRow.scope
        ? `### ${outcome.name} · ${updatedRow.verdict} · ${updatedRow.scope}`
        : `### ${outcome.name} · ${updatedRow.verdict}`;
      const stripped = nextSummaryBody
        .replace(/<!-- loupe:row:\{[^\n]*?\} -->/g, "")
        .trim()
        .replace(/^### [^\n]+/, updatedHeading)
        .replace(/^(## 🔍 [^·\n]+?) · [^\n]+/, `$1 · ${updatedRow.verdict}`);
      nextSummaryBody = `${stripped}\n\n${encodeSummaryRow(updatedRow)}`;
    }
  }
  return {
    ...outcome,
    result: {
      ...outcome.result,
      inline: nextInline,
      // Do not flip requestedChanges synchronously before GitHub accepts a
      // REQUEST_CHANGES review (e.g. own-PR 422 rejections keep it false).
      requestedChanges: outcome.result.requestedChanges,
      ...(nextSummaryBody !== undefined
        ? { summaryBody: nextSummaryBody }
        : {}),
    },
  };
}

function markOutcomeRequestedChanges(
  outcome: ReviewerOutcome,
  backsUpgrade = false,
): ReviewerOutcome {
  const verdict = {
    requestedChanges: true,
    ...(backsUpgrade ? { requestedChangesBacksUpgrade: true } : {}),
  };
  if (!outcome.ok) {
    if (outcome.published?.requestedChanges) return outcome;
    return {
      ...outcome,
      published: { inline: [], ...outcome.published, ...verdict },
    };
  }
  if (outcome.result.requestedChanges) return outcome;
  return {
    ...outcome,
    result: { ...outcome.result, ...verdict },
  };
}

/**
 * Produce one reviewer's review without posting it, so the orchestrator can
 * deduplicate the union before publishing. A failure is reported on the PR so a
 * broken reviewer never reads as silence: the failure comment carries a bounded
 * reason and no marker or SHA, so it can never be mistaken for a review or
 * advance incremental state. `onTrace` receives the reviewer's normalized
 * harness events (if the caller wants to record them).
 */
async function produceOne(
  config: Config,
  input: RunInput,
  octokit: Octokit,
  label: string,
  logger: Logger,
  onTrace?: (e: Parameters<NonNullable<RunInput["trace"]>>[0]) => void,
  isTerminated?: () => boolean,
): Promise<ProducedOutcome> {
  try {
    const produced = await produceReviewPullRequest({
      ...input,
      trace: onTrace,
    });
    if (input.signal?.aborted) {
      throw abortReasonAsError(input.signal.reason);
    }
    if (isTerminated?.()) {
      throw createAbortError("Loupe review terminated");
    }
    logger.info(`[${label}] produced ${produced.inline.length} finding(s)`);
    return { name: label, ok: true, produced };
  } catch (err) {
    if (input.signal?.aborted) {
      throw isAbortError(err) ? err : abortReasonAsError(input.signal.reason);
    }
    if (isTerminated?.()) {
      throw isAbortError(err)
        ? err
        : createAbortError("Loupe review terminated");
    }
    const reason = err instanceof Error ? err.message : String(err);
    // The harness already classified its own failures when it built the
    // HarnessError, so carry that kind through. Don't re-classify arbitrary
    // error strings here - an Octokit 402/429 or a config error mentioning
    // "billing" would otherwise be misrouted to a quota/rate-limit status a
    // workflow routes to #billing. Non-harness failures stay undefined (failed).
    const kind = err instanceof HarnessError ? err.kind : undefined;
    logger.error(`[${label}] review failed`, { error: reason, kind });
    const ref: PullRef = {
      owner: config.owner,
      repo: config.repo,
      pull_number: config.pullNumber,
    };
    const open = await checkPrOpenFailOpen(
      octokit,
      ref,
      logger,
      `${label} failure comment`,
    );
    if (!open.open) {
      logger.warn(
        `[${label}] skipping failure comment - PR is no longer open`,
        {
          reason: open.reason,
        },
      );
    } else {
      try {
        await postIssueComment(
          octokit,
          ref,
          `⚠️ loupe · ${label} could not complete this review - ${reason.split("\n")[0]?.slice(0, 300)}\n\nSee the Actions run logs for details.`,
          input.signal,
        );
      } catch (postErr) {
        logger.warn(`[${label}] could not post the failure comment`, {
          error: postErr instanceof Error ? postErr.message : String(postErr),
        });
      }
    }
    return { name: label, ok: false, error: reason, kind };
  }
}

/** Human phrasing for a pre-publish skip, for the combined summary and re-review comment. */
export function skipReasonText(reason: SkipReason): string {
  if (reason === "merged") return "merged";
  if (reason === "closed") return "closed";
  return "head moved";
}

type RowModelConfig = {
  readonly model?: string;
  readonly ensembleModels?: readonly EnsembleLegSpec[];
  readonly verifyModel?: string;
  readonly verify?: boolean;
};

function rowModelsFromDiagnostics(
  diagnostics: ReviewDiagnostics | undefined,
): Pick<CombinedSummaryRow, "model" | "panelModels" | "verifyModel"> {
  if (!diagnostics) return {};
  const cleanPanelModels =
    diagnostics.panelModels && diagnostics.panelModels.length > 0
      ? formatModelList(diagnostics.panelModels)
      : undefined;
  const cleanModel = diagnostics.model
    ? formatModelDisplay(diagnostics.model)
    : undefined;
  const cleanVerifyModel =
    diagnostics.verifyModel && diagnostics.verify !== "skipped"
      ? formatModelDisplay(diagnostics.verifyModel)
      : undefined;
  return {
    ...(cleanModel ? { model: cleanModel } : {}),
    ...(cleanPanelModels && cleanPanelModels.length > 0
      ? { panelModels: cleanPanelModels }
      : {}),
    ...(cleanVerifyModel ? { verifyModel: cleanVerifyModel } : {}),
  };
}

function rowModelsFromInput(
  input: RowModelConfig | undefined,
): Pick<CombinedSummaryRow, "model" | "panelModels" | "verifyModel"> {
  if (!input) return {};
  const rawPanel =
    input.ensembleModels && input.ensembleModels.length > 0
      ? resolveEnsembleVoterIds(input.ensembleModels)
      : undefined;
  const cleanPanelModels = rawPanel ? formatModelList(rawPanel) : undefined;
  const cleanModel =
    !cleanPanelModels?.length && input.model
      ? formatModelDisplay(input.model)
      : undefined;
  const cleanVerifyModel =
    input.verify !== false && input.verifyModel
      ? formatModelDisplay(input.verifyModel)
      : undefined;
  return {
    ...(cleanModel ? { model: cleanModel } : {}),
    ...(cleanPanelModels && cleanPanelModels.length > 0
      ? { panelModels: cleanPanelModels }
      : {}),
    ...(cleanVerifyModel ? { verifyModel: cleanVerifyModel } : {}),
  };
}

function fallbackRowForResult(result: ReviewResult): CombinedSummaryRow {
  const counts = countSeverities(
    result.inline ?? [],
    { concerns: result.concerns ?? [] },
    result.overflow ?? [],
  );
  // A REQUEST_CHANGES that only backs an in-place upgrade of a peer's
  // finding is already counted on the owner's row; never count it twice.
  const blockers =
    counts.blockers ||
    (result.requestedChanges && !result.requestedChangesBacksUpgrade ? 1 : 0);
  const warnings = counts.warnings;
  const nits = counts.nits;
  const degraded = Boolean(
    result.diagnostics && isDegraded(result.diagnostics),
  );
  const bits: string[] = [];
  if (blockers) bits.push(`🔴 ${blockers}`);
  if (warnings) bits.push(`🟡 ${warnings}`);
  if (nits) bits.push(`🔵 ${nits}`);
  if (bits.length === 0) bits.push("✅ No issues");
  if (degraded) bits.push("⚠️ degraded run");
  const filteredCleanSummary =
    blockers + warnings + nits === 0 && (result.dropped?.length ?? 0) === 0
      ? synthesizeFilteredCleanSummary(result.diagnostics)
      : undefined;
  const takeaway = filteredCleanSummary
    ? (summaryTakeaway(filteredCleanSummary) ?? filteredCleanSummary)
    : result.summary
      ? summaryTakeaway(result.summary)
      : undefined;
  return {
    verdict: bits.join(" · "),
    scope: "\u2014",
    ...(takeaway ? { takeaway } : {}),
    ...(result.reviewedHeadSha ? { sha: result.reviewedHeadSha } : {}),
    blockers,
    warnings,
    nits,
    ...(degraded ? { degraded: true } : {}),
    ...rowModelsFromDiagnostics(result.diagnostics),
  };
}

function outcomeToSection(
  outcome: ReviewerOutcome,
  configured?: RowModelConfig,
  scope?: string,
): CombinedSectionEntry {
  let content: string;
  let row: CombinedSummaryRow;
  if (!outcome.ok) {
    const firstLine = outcome.error.split("\n")[0]?.slice(0, 300) ?? "";
    const configuredModels = rowModelsFromInput(configured);
    const failedPanelModels =
      outcome.panelModels && outcome.panelModels.length > 0
        ? formatModelList(outcome.panelModels)
        : configuredModels.panelModels;
    const failedModel = outcome.model
      ? formatModelDisplay(outcome.model)
      : !failedPanelModels?.length
        ? configuredModels.model
        : undefined;
    const failedVerifyModel = outcome.verifyModel
      ? formatModelDisplay(outcome.verifyModel)
      : configuredModels.verifyModel;
    const published = outcome.published;
    const blockers = published
      ? aggregateReviewOutcomes([outcome]).blockers
      : 0;
    const anchoredBlockers =
      published?.inline.filter((finding) => finding.severity === "blocker")
        .length ?? 0;
    row = {
      verdict: "⚠️ Failed",
      scope: "\u2014",
      takeaway: firstLine || "Reviewer failed",
      failed: true,
      ...(blockers > 0
        ? { blockers, unanchoredBlockers: blockers - anchoredBlockers }
        : {}),
      ...(failedModel ? { model: failedModel } : {}),
      ...(failedPanelModels && failedPanelModels.length > 0
        ? { panelModels: failedPanelModels }
        : {}),
      ...(failedVerifyModel ? { verifyModel: failedVerifyModel } : {}),
    };
    content = [
      `### ⚠️ ${outcome.name} · Failed`,
      `> Reviewer failed: ${firstLine}`,
      encodeSummaryRow(row),
    ].join("\n\n");
  } else if (outcome.result.skipped) {
    const reasonText = skipReasonText(outcome.result.skipped.reason);
    row = {
      verdict: "⏸️ Skipped",
      scope: `PR ${reasonText}`,
      takeaway: `PR ${reasonText} before publishing`,
      skipped: true,
      ...rowModelsFromDiagnostics(outcome.result.diagnostics),
    };
    content = [
      `> ⏸️ **${outcome.name}** (skipped): the PR ${reasonText} before loupe could publish. Findings were computed but not posted.`,
      `${encodeSummaryRow(row)}\n<!-- loupe:stub:skipped -->`,
    ].join("\n\n");
  } else if (!outcome.result.summaryBody && outcome.result.scopeCleared) {
    // No PR file remains in this reviewer's scope: replace (never preserve) the
    // prior section with an explicit clean row so stale blockers clear.
    const reason =
      outcome.result.summary.trim() || "No changed files in scope.";
    const sha = outcome.result.reviewedHeadSha;
    row = {
      verdict: "➖ Not run",
      scope: reason,
      ...(outcome.result.resetBaseline && sha && /^[0-9a-f]{40}$/.test(sha)
        ? { clearedSha: sha }
        : {}),
      notRun: true,
      blockers: 0,
      unanchoredBlockers: 0,
      warnings: 0,
      nits: 0,
    };
    // Advance this reviewer's last-reviewed marker to the cleared head so a
    // later revert to an older head's contents still yields a real delta. An
    // unmatched `whenChanged` trigger instead resets the baseline: in-scope
    // files may remain unreviewed, so the next trigger must review them all.
    content = [
      encodeSummaryRow(row),
      SCOPE_CLEARED_STUB_MARKER,
      ...(outcome.result.resetBaseline
        ? [makeBaselineResetMarker(outcome.name, scope)]
        : sha && /^[0-9a-f]{40}$/.test(sha)
          ? [makeSummaryMarker(outcome.name, sha, scope)]
          : []),
    ].join("\n");
  } else if (!outcome.result.summaryBody) {
    const reason =
      outcome.result.summary.trim() || "No changed files in scope.";
    row = { verdict: "➖ Not run", scope: reason, notRun: true };
    content = `${encodeSummaryRow(row)}\n<!-- loupe:stub:not-run -->`;
  } else {
    const normalized = outcome.result.summaryBody
      .trim()
      .replace(/^## 🔍 [^\n]+\n\n/, `### ${outcome.name}\n\n`)
      .replace(/^### 🔍 [^\n]+\n\n/, `### ${outcome.name}\n\n`);
    const parsed = parseSummaryRow(normalized);
    if (parsed) {
      const diagModels = rowModelsFromDiagnostics(outcome.result.diagnostics);
      const missingModel =
        !parsed.model &&
        !(parsed.panelModels && parsed.panelModels.length > 0) &&
        Boolean(diagModels.model || diagModels.panelModels?.length);
      const missingVerify =
        !parsed.verifyModel && Boolean(diagModels.verifyModel);
      if (missingModel || missingVerify) {
        row = {
          ...parsed,
          ...(missingModel
            ? {
                ...(diagModels.model ? { model: diagModels.model } : {}),
                ...(diagModels.panelModels
                  ? { panelModels: diagModels.panelModels }
                  : {}),
              }
            : {}),
          ...(missingVerify ? { verifyModel: diagModels.verifyModel } : {}),
        };
        content = `${normalized}\n\n${encodeSummaryRow(row)}`;
      } else {
        row = parsed;
        content = normalized;
      }
    } else {
      row = fallbackRowForResult(outcome.result);
      content = `${normalized}\n\n${encodeSummaryRow(row)}`;
    }
  }
  return {
    reviewer: outcome.name,
    row,
    content,
  };
}

function pendingSection(
  reviewer: string,
  configured?: RowModelConfig,
): CombinedSectionEntry {
  const row: CombinedSummaryRow = {
    verdict: "⏳ Running",
    scope: "In progress",
    running: true,
    notRun: false,
    ...rowModelsFromInput(configured),
  };
  const content = [
    `> ⏳ **${reviewer}** is still running...`,
    `${encodeSummaryRow(row)}\n<!-- loupe:stub:pending -->`,
  ].join("\n\n");
  return { reviewer, row, content };
}

export function renderProgressiveCombinedSummary(
  entries: readonly {
    readonly label: string;
    readonly input?: RowModelConfig;
  }[],
  outcomeSlots: readonly (ReviewerOutcome | undefined)[],
  ref?: PullRef,
  opts?: { readonly scope?: string },
): string {
  const sections: CombinedSectionEntry[] = entries.map((entry, idx) => {
    const outcome = outcomeSlots[idx];
    return outcome
      ? outcomeToSection(outcome, entry.input, opts?.scope)
      : pendingSection(entry.label, entry.input);
  });
  return assembleCombinedSummary(
    sections,
    ref,
    opts?.scope ? { scope: opts.scope } : undefined,
  );
}

export function renderCombinedSummary(
  outcomes: readonly ReviewerOutcome[],
  ref?: PullRef,
  opts?: { readonly scope?: string },
): string {
  return assembleCombinedSummary(
    outcomes.map((outcome) =>
      outcomeToSection(outcome, undefined, opts?.scope),
    ),
    ref,
    opts?.scope ? { scope: opts.scope } : undefined,
  );
}

export type RunReviewsOptions = {
  /** Override `config.full` (e.g. `@loupe review` forces a full review). */
  readonly full?: boolean;
  /**
   * Override agentic mode for every reviewer (e.g. force `false` when `@loupe review`
   * could not check out the PR head, so agents never read stale base-branch files).
   */
  readonly agentic?: boolean;
  /**
   * Whether `config.workdir` matches the PR head (default true). When false,
   * both primary review and verification run headless and worktree-derived
   * context (skills, call sites, formal specs, verify-command) is skipped.
   */
  readonly checkoutValid?: boolean;
  /**
   * The exact PR head SHA checked out in `config.workdir` (when known, e.g.
   * after `@loupe review` runs `checkoutPrHeadForRead`). If `prefetchedPull`
   * returns a newer head SHA (or prefetch fails so head alignment cannot be
   * guaranteed), `runReviews` downgrades to headless in an isolated temp dir
   * so agents never inspect a stale checkout while reviewing a newer diff.
   */
  readonly checkedOutSha?: string;
  /**
   * Pre-loaded reviewer profiles from the trusted base-branch checkout, used by
   * `@loupe review` before switching the working tree to the PR head.
   */
  readonly prefetchedReviewers?: readonly Reviewer[];
  /**
   * True only when `config` and `prefetchedReviewers` were loaded from a
   * trusted base-branch checkout (for example `@loupe review` running from the
   * default branch before checking out the PR head). Never set for PR-head
   * `pull_request` checkouts.
   */
  readonly trustedConfig?: boolean;
  /**
   * Publish the native "Loupe Review" check run on the reviewed head after the
   * run (default true). Fail-open: skipped silently without `checks: write`.
   */
  readonly publishCheckRun?: boolean;
  /**
   * Invoked when the final combined-summary write is skipped by the freshness
   * gate (PR merged, closed, or head moved), so callers such as `@loupe review`
   * do not report the combined summary as updated in place.
   */
  readonly onSummarySkipped?: (reason: string) => void;
  /** Optional cancellation signal forwarded to reviewers and check-run cleanup. */
  readonly signal?: AbortSignal;
  /**
   * Injectable process-signal emitter (defaults to `process`). One-shot
   * `SIGINT` and `SIGTERM` listeners are always removed in `finally`.
   */
  readonly signalTarget?: SignalTarget;
  /**
   * Optional hook called after bounded check-run cancellation on `SIGINT`/`SIGTERM`.
   * Defaults to setting `process.exitCode` (130 for `SIGINT`, 143 for `SIGTERM`).
   */
  readonly onSignalExit?: (signal: TerminationSignal, exitCode: number) => void;
  /** Maximum time (ms) to wait for drain and check-run cancellation on `SIGINT`/`SIGTERM` (default 5500). */
  readonly signalFinalizeTimeoutMs?: number;
  /** Maximum time (ms) to wait for drain and check-run cancellation on ETag supersession (default 25000). */
  readonly supersessionDrainTimeoutMs?: number;
  /** Override watcher poll interval in ms (testing; defaults to `config.pollIntervalSeconds * 1000`). */
  readonly pollIntervalMs?: number;
  /** Override watcher 2nd-read confirmation delay in ms (testing; default 2000). */
  readonly pollConfirmDelayMs?: number;
  /** Override watcher jitter PRNG returning [0, 1) (testing). */
  readonly pollJitterFn?: () => number;
};

export type TerminationSignal = "SIGINT" | "SIGTERM";

export type SignalTarget = {
  on(event: TerminationSignal, listener: () => void): unknown;
  off(event: TerminationSignal, listener: () => void): unknown;
};

const TITLE_SKIP_REASON = "Skipped: PR title matches skipTitlePatterns";
const REVIEWER_TITLE_SKIP_REASON = "Skipped by title rule.";

function makeTitleSkippedOutcome(label: string): ReviewerOutcome {
  return {
    name: label,
    ok: true,
    result: {
      inlineCount: 0,
      droppedCount: 0,
      requestedChanges: false,
      summary: REVIEWER_TITLE_SKIP_REASON,
      inline: [],
      overflow: [],
      dropped: [],
      diagnostics: SKIP_CLEAN_DIAGNOSTICS,
      titleSkipped: true,
    },
  };
}

function isNotRunSummary(summary: string): boolean {
  return (
    summary.startsWith("No changed files in scope") ||
    summary.startsWith("No in-scope changes since") ||
    summary === REVIEWER_TITLE_SKIP_REASON
  );
}

const SKIP_CLEAN_DIAGNOSTICS: ReviewDiagnostics = {
  mode: "agentic",
  verify: "skipped",
  incremental: "full",
  malformedDropped: { findings: 0, concerns: 0 },
  outOfScopeDropped: 0,
  profileDropped: 0,
  verifyDropped: 0,
  dismissedDropped: 0,
  crossReviewerDropped: 0,
  offDiff: 0,
  cappedDropped: 0,
  salvagedFindings: 0,
  degradedLegs: [],
};

function findMatchingTitlePattern(
  title: string,
  patterns: readonly string[],
): string | undefined {
  for (const pattern of patterns) {
    try {
      if (new RegExp(pattern, "i").test(title)) return pattern;
    } catch {
      // Invalid regexes are rejected at config load time; skip safely here.
    }
  }
  return undefined;
}

/** Run facts the inner review loop records for the check run and termination lifecycle. */
type CheckRunContext = {
  octokit?: Octokit;
  prefetchedHeadSha?: string;
  prOpen?: boolean;
  checkRunId?: number;
  checkRunHeadSha?: string;
  checkRunFinalized?: boolean;
  checkRunCreatePromise?: Promise<void>;
  checkRunFinalizePromise?: Promise<void>;
  terminatedReason: TerminationReason | null;
  watcher?: PrWatcher;
  inFlightPublish?: Promise<void>;
  flushClass1Summary?: () => Promise<void>;
  snapshotOutcomes?: () => ReviewerOutcome[];
};

type ChecksLifecycleApi = {
  readonly create?: (
    params: Record<string, unknown>,
  ) => Promise<{ data: { id: number } }>;
  readonly update?: (
    params: Record<string, unknown>,
  ) => Promise<{ data: { id: number } }>;
};

type DanglingCheckRunReason =
  | {
      readonly kind: "skipped";
      readonly reason: "pr-not-open" | "stale" | "head-moved" | "no-head-sha";
    }
  | {
      readonly kind: "error";
      readonly error?: unknown;
    };

function getChecksApi(
  octokit: Octokit | undefined,
): ChecksLifecycleApi | undefined {
  return (octokit as unknown as { checks?: ChecksLifecycleApi } | undefined)
    ?.checks;
}

function checkRunNameForConfig(config: Config): string | undefined {
  if (!config.commentScope && !config.reviewerFilter) return undefined;
  return formatCheckRunName({
    ...(config.commentScope ? { scope: config.commentScope } : {}),
    ...(config.reviewerFilter ? { reviewerFilter: config.reviewerFilter } : {}),
  });
}

const DEFAULT_SIGNAL_FINALIZE_TIMEOUT_MS = 5_500;
const DEFAULT_SUPERSESSION_DRAIN_TIMEOUT_MS = 25_000;

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const { name, code } = err as { name?: unknown; code?: unknown };
  return name === "AbortError" || code === "ABORT_ERR";
}

/**
 * Thrown by `runReviews` when cancelled via `SIGINT` or `SIGTERM` so callers
 * (`main.ts`, `respond.ts`) preserve the signal-specific exit code (130/143)
 * instead of overwriting it with generic failure code 1.
 */
export class ReviewSignalAbortError extends Error {
  readonly signal: TerminationSignal;
  readonly exitCode: number;

  constructor(signal: TerminationSignal) {
    super(`Loupe review cancelled by ${signal}`);
    this.name = "AbortError";
    this.signal = signal;
    this.exitCode = signal === "SIGINT" ? 130 : 143;
  }
}

function createAbortError(message: string): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

function abortReasonAsError(reason: unknown): Error {
  if (reason instanceof Error && isAbortError(reason)) return reason;
  const message =
    reason instanceof Error
      ? reason.message
      : typeof reason === "string" && reason.trim().length > 0
        ? reason
        : "Loupe review was cancelled";
  const err = createAbortError(message);
  if (reason !== undefined && reason !== message) {
    (err as Error & { cause?: unknown }).cause = reason;
  }
  return err;
}

async function waitForWorkOrSignal(
  work: Promise<void>,
  signal: AbortSignal,
  logger: Logger,
  context: string,
): Promise<void> {
  const safeWork = work.then(
    () => "done" as const,
    () => "done" as const,
  );
  if (signal.aborted) {
    logger.warn(`Timed out during ${context}`, { aborted: true });
    return;
  }
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<"timeout">((resolve) => {
    onAbort = () => resolve("timeout");
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const winner = await Promise.race([safeWork, abortPromise]);
    if (winner === "timeout") {
      logger.warn(`Timed out during ${context}`, { aborted: true });
    }
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

type TerminateTrigger =
  | {
      readonly reason: "head-moved";
      readonly observedHeadSha?: string;
    }
  | {
      readonly reason: "pr-closed";
      readonly prState?: string;
      readonly merged?: boolean;
    }
  | {
      readonly reason: "signal";
      readonly signal: TerminationSignal;
    }
  | {
      readonly reason: "caller-abort";
      readonly cause: unknown;
    };

export async function runReviews(
  config: Config,
  logger: Logger,
  overrideFullOrOpts?: boolean | RunReviewsOptions,
): Promise<ReviewerOutcome[]> {
  const opts: RunReviewsOptions =
    typeof overrideFullOrOpts === "boolean"
      ? { full: overrideFullOrOpts }
      : (overrideFullOrOpts ?? {});
  const ctx: CheckRunContext = { terminatedReason: null };
  // Split abort controllers:
  // - `llmController` cancels all LLM / harness / tool execution immediately
  //   on supersession (`head-moved` / `pr-closed`) or termination signal.
  // - `writeController` governs in-flight publish drain, gated Class 1 summary
  //   flush, and check-run finalization under a shared bounded deadline.
  const llmController = new AbortController();
  const writeController = new AbortController();
  const callerSignal = opts.signal;

  const signalTarget: SignalTarget = opts.signalTarget ?? process;
  const finalizeTimeoutMs =
    opts.signalFinalizeTimeoutMs ?? DEFAULT_SIGNAL_FINALIZE_TIMEOUT_MS;
  const supersessionDrainTimeoutMs =
    opts.supersessionDrainTimeoutMs ?? DEFAULT_SUPERSESSION_DRAIN_TIMEOUT_MS;

  let receivedSignal: TerminationSignal | null = null;
  let signalAbortError: ReviewSignalAbortError | undefined;
  let callerAbortError: Error | undefined;
  let drainPromise: Promise<void> | undefined;
  let drainDeadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let drainDeadlineAt = Number.POSITIVE_INFINITY;
  let rejectOnTermination: ((err: Error) => void) | undefined;
  const terminationPromise = new Promise<never>((_resolve, reject) => {
    rejectOnTermination = reject;
  });
  // Avoid unhandled rejections if work completes before termination or races cleanly.
  terminationPromise.catch(() => {});

  const clearDrainTimer = (): void => {
    if (drainDeadlineTimer !== undefined) {
      clearTimeout(drainDeadlineTimer);
      drainDeadlineTimer = undefined;
    }
    drainDeadlineAt = Number.POSITIVE_INFINITY;
  };

  const armWriteDeadline = (timeoutMs: number, abortErr: Error): void => {
    if (writeController.signal.aborted) return;
    if (timeoutMs <= 0) {
      clearDrainTimer();
      writeController.abort(abortErr);
      return;
    }
    const targetAt = Date.now() + timeoutMs;
    if (targetAt >= drainDeadlineAt && drainDeadlineTimer !== undefined) {
      return;
    }
    clearDrainTimer();
    drainDeadlineAt = targetAt;
    drainDeadlineTimer = setTimeout(() => {
      drainDeadlineTimer = undefined;
      drainDeadlineAt = Number.POSITIVE_INFINITY;
      if (!writeController.signal.aborted) {
        writeController.abort(abortErr);
      }
    }, timeoutMs);
    drainDeadlineTimer.unref?.();
  };

  const detachSignalListeners = (): void => {
    signalTarget.off("SIGINT", onSigInt);
    signalTarget.off("SIGTERM", onSigTerm);
  };

  const danglingReasonForTermination = (
    reason: TerminationReason,
    abortErr: Error,
  ): DanglingCheckRunReason => {
    if (reason === "head-moved") {
      return { kind: "skipped", reason: "head-moved" };
    }
    if (reason === "pr-closed") {
      return { kind: "skipped", reason: "pr-not-open" };
    }
    return { kind: "error", error: abortErr };
  };

  const triggerTermination = (trigger: TerminateTrigger): void => {
    ctx.watcher?.stop();

    if (trigger.reason === "signal") {
      if (receivedSignal === null) {
        receivedSignal = trigger.signal;
        signalAbortError = new ReviewSignalAbortError(trigger.signal);
        detachSignalListeners();
        logger.warn("Received termination signal; cancelling review", {
          signal: trigger.signal,
        });
      }
      // Tighten drain deadline even if an ETag drain is already in progress.
      armWriteDeadline(
        finalizeTimeoutMs,
        signalAbortError ?? new ReviewSignalAbortError(trigger.signal),
      );
    }

    if (ctx.terminatedReason !== null) {
      return;
    }

    const latchedReason: TerminationReason =
      trigger.reason === "caller-abort" ? "signal" : trigger.reason;
    ctx.terminatedReason = latchedReason;
    if (trigger.reason === "pr-closed") {
      ctx.prOpen = false;
    }

    let llmAbortErr: Error;
    let drainBudgetMs: number;
    if (trigger.reason === "head-moved") {
      llmAbortErr = new ReviewSupersededError("head-moved");
      drainBudgetMs = supersessionDrainTimeoutMs;
      logger.info("PR head moved; cancelling in-flight LLM work and draining", {
        observedHeadSha: trigger.observedHeadSha?.slice(0, 9),
        serializedPrLock: config.serializedPrLock === true,
      });
    } else if (trigger.reason === "pr-closed") {
      llmAbortErr = new ReviewSupersededError("pr-closed");
      drainBudgetMs = supersessionDrainTimeoutMs;
      logger.info("PR closed or merged; cancelling review and draining", {
        prState: trigger.prState,
        merged: trigger.merged,
      });
    } else if (trigger.reason === "signal") {
      llmAbortErr =
        signalAbortError ?? new ReviewSignalAbortError(trigger.signal);
      drainBudgetMs = finalizeTimeoutMs;
    } else {
      llmAbortErr = abortReasonAsError(trigger.cause);
      callerAbortError = llmAbortErr;
      drainBudgetMs = finalizeTimeoutMs;
    }

    // Abort LLM / harness calls immediately while keeping writeController alive
    // for the bounded drain window.
    llmController.abort(llmAbortErr);
    armWriteDeadline(drainBudgetMs, llmAbortErr);

    const runDrain = async (): Promise<void> => {
      if (ctx.checkRunCreatePromise) {
        await ctx.checkRunCreatePromise.catch(() => {});
      }
      const publishAndSummaryDrain = async (): Promise<void> => {
        if (ctx.inFlightPublish && !writeController.signal.aborted) {
          await ctx.inFlightPublish.catch(() => {});
        }
        if (
          latchedReason === "head-moved" &&
          config.serializedPrLock === true &&
          !writeController.signal.aborted &&
          ctx.flushClass1Summary
        ) {
          await ctx.flushClass1Summary().catch((err: unknown) => {
            logger.warn("Class 1 post-supersession summary flush failed", {
              error: err instanceof Error ? err.message : String(err),
            });
          });
        }
      };
      const checkRunDrain = async (): Promise<void> => {
        if (!writeController.signal.aborted) {
          await finalizeDanglingCheckRunFailOpen(
            config,
            logger,
            ctx,
            danglingReasonForTermination(latchedReason, llmAbortErr),
            writeController.signal,
          );
        }
      };
      // Finalize the owned H1 check run in parallel with in-flight publish and
      // Class 1 summary drain so a slow publish never starves check-run cancel.
      await Promise.all([publishAndSummaryDrain(), checkRunDrain()]);
    };

    drainPromise = waitForWorkOrSignal(
      runDrain(),
      writeController.signal,
      logger,
      `graceful drain (${latchedReason})`,
    ).finally(() => {
      clearDrainTimer();
      if (receivedSignal !== null && signalAbortError) {
        if (opts.onSignalExit) {
          opts.onSignalExit(receivedSignal, signalAbortError.exitCode);
        } else {
          process.exitCode = signalAbortError.exitCode;
        }
        rejectOnTermination?.(signalAbortError);
        return;
      }
      if (latchedReason === "head-moved" || latchedReason === "pr-closed") {
        const finalOutcomes = ctx.snapshotOutcomes?.() ?? [];
        rejectOnTermination?.(
          new ReviewSupersededError(latchedReason, finalOutcomes),
        );
        return;
      }
      rejectOnTermination?.(callerAbortError ?? llmAbortErr);
    });
  };

  const onCallerAbort = (): void => {
    triggerTermination({ reason: "caller-abort", cause: callerSignal?.reason });
  };
  if (callerSignal) {
    if (callerSignal.aborted) {
      triggerTermination({
        reason: "caller-abort",
        cause: callerSignal.reason,
      });
    } else {
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }
  }

  const onSigInt = (): void => {
    triggerTermination({ reason: "signal", signal: "SIGINT" });
  };
  const onSigTerm = (): void => {
    triggerTermination({ reason: "signal", signal: "SIGTERM" });
  };
  signalTarget.on("SIGINT", onSigInt);
  signalTarget.on("SIGTERM", onSigTerm);

  const buildTerminationError = (): Error | undefined => {
    if (receivedSignal !== null && signalAbortError) {
      return signalAbortError;
    }
    if (
      ctx.terminatedReason === "head-moved" ||
      ctx.terminatedReason === "pr-closed"
    ) {
      return new ReviewSupersededError(
        ctx.terminatedReason,
        ctx.snapshotOutcomes?.() ?? [],
      );
    }
    if (ctx.terminatedReason === "signal") {
      return (
        callerAbortError ?? abortReasonAsError(llmController.signal.reason)
      );
    }
    return undefined;
  };

  let caughtErr: unknown;
  let hasCaughtErr = false;
  const workPromise = (async (): Promise<ReviewerOutcome[]> => {
    const outcomes = await runReviewsInner(
      config,
      logger,
      opts,
      ctx,
      llmController.signal,
      writeController.signal,
      triggerTermination,
    );
    if (ctx.terminatedReason !== null || llmController.signal.aborted) {
      throw (
        buildTerminationError() ??
        abortReasonAsError(llmController.signal.reason)
      );
    }
    await publishCheckRunFailOpen(
      config,
      logger,
      opts,
      ctx,
      outcomes,
      false,
      llmController.signal,
    );
    return outcomes;
  })();
  // Prevent unhandled rejection if terminationPromise settles before workPromise.
  workPromise.catch(() => {});

  try {
    const result = await Promise.race([workPromise, terminationPromise]);
    if (drainPromise) {
      await drainPromise;
    }
    const termErr = buildTerminationError();
    if (termErr) throw termErr;
    return result;
  } catch (err: unknown) {
    caughtErr = err;
    hasCaughtErr = true;
    if (drainPromise) {
      await drainPromise;
    }
    const termErr = buildTerminationError();
    if (termErr) {
      caughtErr = termErr;
      throw termErr;
    }
    // Reviewers finished and posted; only the combined summary failed. Still
    // publish the check run (neutral unless blockers) before rethrowing.
    if (
      err instanceof CombinedSummaryPublicationError &&
      ctx.terminatedReason === null &&
      !writeController.signal.aborted
    ) {
      await publishCheckRunFailOpen(
        config,
        logger,
        opts,
        ctx,
        err.outcomes,
        true,
        llmController.signal,
      );
    }
    throw err;
  } finally {
    ctx.watcher?.stop();
    detachSignalListeners();
    if (callerSignal) {
      callerSignal.removeEventListener("abort", onCallerAbort);
    }
    if (drainPromise) {
      await drainPromise;
    }
    clearDrainTimer();
    if (
      ctx.checkRunId !== undefined &&
      !ctx.checkRunFinalized &&
      !writeController.signal.aborted
    ) {
      const fallbackReason: DanglingCheckRunReason =
        ctx.terminatedReason !== null
          ? danglingReasonForTermination(
              ctx.terminatedReason,
              buildTerminationError() ??
                abortReasonAsError(llmController.signal.reason),
            )
          : {
              kind: "error",
              ...(hasCaughtErr ? { error: caughtErr } : {}),
            };
      armWriteDeadline(
        Math.min(finalizeTimeoutMs, 2_500),
        createAbortError("Timed out finalizing check run"),
      );
      try {
        await waitForWorkOrSignal(
          finalizeDanglingCheckRunFailOpen(
            config,
            logger,
            ctx,
            fallbackReason,
            writeController.signal,
          ),
          writeController.signal,
          logger,
          "check run fallback finalization",
        );
      } finally {
        clearDrainTimer();
      }
    }
    if (!writeController.signal.aborted) {
      writeController.abort(createAbortError("Loupe review finished"));
    }
  }
}

/**
 * Create an `in_progress` "Loupe Review" check run once PR metadata is resolved
 * and active reviewers are scheduled. Fail-open: never aborts a review when
 * `checks: write` is absent or the API errors.
 */
async function startInProgressCheckRunFailOpen(
  config: Config,
  logger: Logger,
  opts: RunReviewsOptions,
  ctx: CheckRunContext,
  activeReviewerNames: readonly string[],
  writeSignal?: AbortSignal,
  llmSignal?: AbortSignal,
): Promise<void> {
  if (
    opts.publishCheckRun === false ||
    writeSignal?.aborted ||
    llmSignal?.aborted ||
    !ctx.octokit ||
    !ctx.prefetchedHeadSha ||
    activeReviewerNames.length === 0
  ) {
    return;
  }
  if (typeof createInProgressCheckRun !== "function") return;
  const checks = getChecksApi(ctx.octokit);
  // Require both create and update so we never start an in_progress check run
  // that cannot be updated in place on completion or failure.
  if (
    !checks ||
    typeof checks.create !== "function" ||
    typeof checks.update !== "function"
  ) {
    return;
  }
  const checkName = checkRunNameForConfig(config);
  const summary =
    activeReviewerNames.length === 1
      ? `Loupe is reviewing this pull request (${activeReviewerNames[0]}).`
      : `Loupe is reviewing this pull request (${activeReviewerNames.length} reviewers: ${activeReviewerNames.join(", ")}).`;
  const octokit = ctx.octokit;
  const headSha = ctx.prefetchedHeadSha;
  let createdCheckRunId: number | undefined;
  const createWork = (async (): Promise<void> => {
    try {
      const started = await createInProgressCheckRun(
        octokit,
        { owner: config.owner, repo: config.repo },
        {
          headSha,
          pullNumber: config.pullNumber,
          logger,
          signal: writeSignal,
          ...(checkName ? { name: checkName } : {}),
          ...(config.commentScope ? { scope: config.commentScope } : {}),
          summary,
        },
      );
      if (started.created) {
        createdCheckRunId = started.checkRunId;
        ctx.checkRunId = started.checkRunId;
        ctx.checkRunHeadSha = started.headSha;
        ctx.checkRunFinalized = false;
        if (writeSignal?.aborted || ctx.terminatedReason !== null) {
          await finalizeDanglingCheckRunFailOpen(
            config,
            logger,
            ctx,
            ctx.terminatedReason === "head-moved"
              ? { kind: "skipped", reason: "head-moved" }
              : ctx.terminatedReason === "pr-closed"
                ? { kind: "skipped", reason: "pr-not-open" }
                : {
                    kind: "error",
                    error: abortReasonAsError(
                      llmSignal?.reason ?? writeSignal?.reason,
                    ),
                  },
            writeSignal,
          );
        }
      }
    } catch (err: unknown) {
      logger.warn("In-progress check run creation failed (fail-open)", {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      ctx.checkRunCreatePromise = undefined;
    }
  })();
  ctx.checkRunCreatePromise = createWork;
  await createWork;
  // Launch orphan reconciliation in the background under `llmSignal` + a short
  // deadline ONLY when `serializedPrLock` is true (so an unlocked run never
  // cancels a still-live prior-head run that is reviewing or draining).
  if (
    config.serializedPrLock === true &&
    createdCheckRunId !== undefined &&
    ctx.terminatedReason === null &&
    !llmSignal?.aborted &&
    !writeSignal?.aborted &&
    typeof reconcileOrphanedInProgressCheckRuns === "function"
  ) {
    const reconcileSignals: AbortSignal[] = [AbortSignal.timeout(5_000)];
    if (llmSignal) reconcileSignals.push(llmSignal);
    const reconcileSignal = AbortSignal.any(reconcileSignals);
    void reconcileOrphanedInProgressCheckRuns(
      octokit,
      {
        owner: config.owner,
        repo: config.repo,
        pull_number: config.pullNumber,
      },
      {
        currentHeadSha: headSha,
        currentCheckRunId: createdCheckRunId,
        serializedPrLock: config.serializedPrLock === true,
        ...(checkName ? { name: checkName } : {}),
        ...(config.commentScope ? { scope: config.commentScope } : {}),
        logger,
        signal: reconcileSignal,
      },
    ).catch((err: unknown) => {
      logger.debug("Orphaned check run reconciliation failed (fail-open)", {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }
}

/**
 * Best-effort fallback that moves an `in_progress` check run to `completed`
 * when normal publication was skipped (PR closed/merged/head moved) or exited
 * early via an uncaught error or abort, so no run leaves a dangling yellow check.
 */
async function finalizeDanglingCheckRunFailOpen(
  config: Config,
  logger: Logger,
  ctx: CheckRunContext,
  reason: DanglingCheckRunReason,
  signal?: AbortSignal,
): Promise<void> {
  const checkRunId = ctx.checkRunId;
  if (checkRunId === undefined || ctx.checkRunFinalized || !ctx.octokit) return;
  if (ctx.checkRunFinalizePromise) {
    await ctx.checkRunFinalizePromise;
    return;
  }
  const checks = getChecksApi(ctx.octokit);
  if (!checks || typeof checks.update !== "function") return;
  const updateCheck = checks.update;
  const checkName = checkRunNameForConfig(config) ?? DEFAULT_CHECK_RUN_NAME;

  let conclusion: "cancelled" | "failure";
  let title: string;
  let summary: string;

  if (reason.kind === "skipped") {
    conclusion = "cancelled";
    if (reason.reason === "pr-not-open") {
      title = "Review cancelled";
      summary = "Pull request was closed or merged before review completed.";
    } else if (reason.reason === "head-moved" || reason.reason === "stale") {
      title = "Review superseded";
      summary =
        "Pull request head moved or changed before review completed; findings were withheld.";
    } else {
      title = "Review skipped";
      summary = "No valid pull request head SHA was available to finalize.";
    }
  } else if (isAbortError(reason.error)) {
    conclusion = "cancelled";
    title = "Review cancelled";
    summary = "Loupe review was cancelled before completion.";
  } else {
    conclusion = "failure";
    title = "Review failed";
    const detail =
      reason.error instanceof Error
        ? reason.error.message.split("\n")[0]?.trim().slice(0, 300)
        : typeof reason.error === "string"
          ? reason.error.split("\n")[0]?.trim().slice(0, 300)
          : undefined;
    summary = detail
      ? `Loupe review failed unexpectedly before completion: ${detail}\n\nSee the Actions run logs for details.`
      : "Loupe review failed unexpectedly before completion. See the Actions run logs for details.";
  }

  const finalizeWork = (async (): Promise<void> => {
    try {
      await updateCheck({
        owner: config.owner,
        repo: config.repo,
        check_run_id: checkRunId,
        name: checkName,
        status: "completed",
        conclusion,
        completed_at: new Date().toISOString(),
        external_id: checkRunExternalId(config.commentScope, config.pullNumber),
        output: { title, summary },
        request: { retries: 0, ...(signal ? { signal } : {}) },
      });
      // Mark finalized ONLY after GitHub accepts the update so a transient
      // failure can still be retried in `finally`.
      ctx.checkRunFinalized = true;
      logger.info("Finalized in-progress check run via fallback", {
        name: checkName,
        checkRunId,
        conclusion,
      });
    } catch (err: unknown) {
      logger.warn("Could not finalize in-progress check run (fail-open)", {
        checkRunId,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      ctx.checkRunFinalizePromise = undefined;
    }
  })();
  ctx.checkRunFinalizePromise = finalizeWork;
  await finalizeWork;
}

/**
 * Publish the native "Loupe Review" check run. Propagate cancellation while
 * treating checks API errors as optional.
 */
async function publishCheckRunFailOpen(
  config: Config,
  logger: Logger,
  opts: RunReviewsOptions,
  ctx: CheckRunContext,
  outcomes: readonly ReviewerOutcome[],
  summaryFailed: boolean,
  signal: AbortSignal,
): Promise<void> {
  if (opts.publishCheckRun === false || !ctx.octokit || ctx.checkRunFinalized) {
    return;
  }
  if (typeof publishReviewCheckRun !== "function") return;
  const octokit = ctx.octokit;
  const pullRef: PullRef = {
    owner: config.owner,
    repo: config.repo,
    pull_number: config.pullNumber,
  };
  const checkName = checkRunNameForConfig(config);
  const reviewedHeadShas = new Set<string>();
  for (const o of outcomes) {
    if (
      o.ok &&
      o.result.reviewedHeadSha &&
      !o.result.skipped &&
      !o.result.titleSkipped
    ) {
      reviewedHeadShas.add(o.result.reviewedHeadSha);
    }
  }
  const checkRunMatchesHead =
    ctx.checkRunId !== undefined &&
    (reviewedHeadShas.size === 0 ||
      (reviewedHeadShas.size === 1 &&
        ctx.checkRunHeadSha !== undefined &&
        reviewedHeadShas.has(ctx.checkRunHeadSha)));
  const checkRunIdForPublish = checkRunMatchesHead ? ctx.checkRunId : undefined;
  try {
    const res = await publishReviewCheckRun(
      octokit,
      { owner: config.owner, repo: config.repo },
      outcomes,
      {
        logger,
        signal,
        pullNumber: config.pullNumber,
        // Final gate: never annotate a head the PR has moved past, or a PR that
        // closed after the reviewers published (title-skip runs included).
        checkHead: (headSha) =>
          checkPublishableFailOpen(
            octokit,
            pullRef,
            headSha,
            logger,
            "check run",
            shouldFailClosedPublishability(config, ctx),
            ctx.terminatedReason,
          ),
        ...(checkRunIdForPublish !== undefined
          ? { checkRunId: checkRunIdForPublish }
          : {}),
        ...(ctx.prefetchedHeadSha
          ? { fallbackHeadSha: ctx.prefetchedHeadSha }
          : {}),
        ...(ctx.prOpen === false ? { prOpen: false } : {}),
        ...(summaryFailed ? { summaryFailed: true } : {}),
        ...(checkName ? { name: checkName } : {}),
        ...(config.commentScope ? { scope: config.commentScope } : {}),
      },
    );
    signal.throwIfAborted();
    if (checkRunIdForPublish !== undefined) {
      if (res?.published) {
        ctx.checkRunFinalized = true;
      } else if (
        res &&
        !res.published &&
        (res.skippedReason === "pr-not-open" ||
          res.skippedReason === "stale" ||
          res.skippedReason === "head-moved" ||
          res.skippedReason === "no-head-sha")
      ) {
        await finalizeDanglingCheckRunFailOpen(
          config,
          logger,
          ctx,
          {
            kind: "skipped",
            reason: res.skippedReason,
          },
          signal,
        );
      } else if (
        res &&
        !res.published &&
        (res.skippedReason === "missing-permission" ||
          res.skippedReason === "no-checks-api")
      ) {
        // Checks API is permanently unavailable for this token; skip retry.
        ctx.checkRunFinalized = true;
      }
      // On `api-error`, leave `checkRunFinalized` false so `finally` can retry.
    } else if (ctx.checkRunId !== undefined) {
      await finalizeDanglingCheckRunFailOpen(
        config,
        logger,
        ctx,
        {
          kind: "skipped",
          reason: "head-moved",
        },
        signal,
      );
    }
  } catch (err: unknown) {
    signal.throwIfAborted();
    logger.warn("Check run publication failed (fail-open)", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function runReviewsInner(
  config: Config,
  logger: Logger,
  opts: RunReviewsOptions,
  ctx: CheckRunContext,
  signal: AbortSignal,
  writeSignal: AbortSignal,
  triggerTermination: (trigger: TerminateTrigger) => void,
): Promise<ReviewerOutcome[]> {
  if (signal.aborted) {
    throw abortReasonAsError(signal.reason);
  }
  const full = opts.full ?? config.full;
  const ref = {
    owner: config.owner,
    repo: config.repo,
    pull_number: config.pullNumber,
  };
  const sharedOctokit = makeOctokit(config.token, logger);
  ctx.octokit = sharedOctokit;
  const trackWrite = <T>(work: Promise<T>): Promise<T> => {
    const settled = work.then(
      () => {},
      () => {},
    );
    const prev = ctx.inFlightPublish;
    ctx.inFlightPublish = prev
      ? Promise.all([prev.catch(() => {}), settled]).then(() => {})
      : settled;
    return work;
  };
  const createdRequestChangesReviewIds: number[] = [];
  const base = {
    token: config.token,
    octokit: sharedOctokit,
    owner: config.owner,
    repo: config.repo,
    pullNumber: config.pullNumber,
    harnessName: config.harnessName,
    workdir: config.workdir,
    checkoutValid: opts.checkoutValid,
    conventionPaths: config.conventionPaths,
    providers: config.providers,
    dirs: config.dirs,
    verify: config.verify,
    whipConfig: config.whipConfig,
    maxTurns: config.maxTurns,
    compactionMaxTokens: config.compactionMaxTokens,
    verifyMaxTurns: config.verifyMaxTurns,
    verifyCommand:
      opts.agentic === false || opts.checkoutValid === false
        ? undefined
        : config.verifyCommand,
    verifyCommandGlobs: config.verifyCommandGlobs,
    inlineDiffMaxChars: config.inlineDiffMaxChars,
    sharding: config.sharding,
    incremental: config.incremental,
    maxComments: config.maxComments,
    ...(config.commentScope ? { commentScope: config.commentScope } : {}),
    full,
    signal,
  };

  // Build the RunInput for each reviewer (or a single default review) without
  // posting. The orchestrator deduplicates the union before publishing.
  type InputEntry = {
    label: string;
    input: RunInput;
    precedentsPaths: readonly string[];
    incidentMemoryPaths: readonly string[];
    promptFilePaths: readonly string[];
    skipTitlePatterns?: readonly string[];
    onlyTitlePatterns?: readonly string[];
  };
  const inputs: InputEntry[] = [];
  const realWorkdir = (() => {
    try {
      return existsSync(config.workdir)
        ? realpathSync(config.workdir)
        : config.workdir;
    } catch {
      return config.workdir;
    }
  })();
  const toRepoRelCandidates = (absPath: string): string[] => {
    const out = new Set<string>();
    const logical = relative(config.workdir, absPath).replace(/\\/g, "/");
    if (logical && !logical.startsWith("..")) out.add(logical);
    try {
      if (existsSync(absPath)) {
        const real = relative(realWorkdir, realpathSync(absPath)).replace(
          /\\/g,
          "/",
        );
        if (real && !real.startsWith("..")) out.add(real);
      }
    } catch {
      // Fall back to logical path only when realpath cannot be resolved.
    }
    return [...out];
  };
  const configDir = config.configPath
    ? dirname(config.configPath)
    : config.workdir;
  const configPrecedentsPaths = config.precedentsFile
    ? toRepoRelCandidates(resolve(configDir, config.precedentsFile))
    : [];
  const configIncidentPaths = config.incidentMemoryFile
    ? toRepoRelCandidates(resolve(configDir, config.incidentMemoryFile))
    : [];
  const configPromptFilePaths = config.promptFile
    ? toRepoRelCandidates(config.promptFile)
    : [];
  const configFilePaths = config.configPath
    ? toRepoRelCandidates(config.configPath)
    : [];
  const configFileRel = configFilePaths[0];
  const resolvedReviewers =
    opts.prefetchedReviewers ??
    (config.configPath ? loadReviewers(config.configPath) : undefined);
  let isReviewerFilteredRun = Boolean(config.reviewerFilter);
  if (resolvedReviewers) {
    let reviewers = resolvedReviewers;
    if (config.reviewerFilter) {
      reviewers = reviewers.filter((r) => r.name === config.reviewerFilter);
      if (reviewers.length === 0) {
        const available = resolvedReviewers.map((r) => r.name).join(", ");
        throw new Error(
          `Reviewer "${config.reviewerFilter}" not found in config (available: ${available || "none"}).`,
        );
      }
      isReviewerFilteredRun = true;
    }
    logger.info("Running reviewers", {
      reviewers: reviewers.map((r) => r.name),
    });
    const exp = config.explicitInputs;
    for (const r of reviewers) {
      const reviewerPrecedentsPaths: string[] = [...configPrecedentsPaths];
      if (r.precedentsFile) {
        reviewerPrecedentsPaths.push(
          ...toRepoRelCandidates(resolve(configDir, r.precedentsFile)),
        );
      }
      const reviewerIncidentPaths: string[] = [...configIncidentPaths];
      if (r.incidentMemoryFile) {
        reviewerIncidentPaths.push(
          ...toRepoRelCandidates(resolve(configDir, r.incidentMemoryFile)),
        );
      }
      const reviewerPromptFilePaths: string[] = [...configPromptFilePaths];
      if (r.promptFile) {
        reviewerPromptFilePaths.push(
          ...toRepoRelCandidates(resolve(configDir, r.promptFile)),
        );
      }
      const resolvedHarnessName =
        exp?.harnessName ?? r.harness ?? config.harnessName;
      const resolvedReasoning =
        exp?.reasoning ?? r.reasoning ?? config.reasoning;
      const rawEnsembleModels =
        exp?.ensembleModels ??
        (exp?.model !== undefined
          ? undefined
          : (r.ensemble ??
            (config.ensembleModels.length
              ? config.ensembleModels
              : undefined)));
      // An explicit workflow/CLI harness override must also override per-leg
      // ensemble harnesses so a PR config leg cannot escape a pinned harness.
      const resolvedEnsembleModels =
        rawEnsembleModels && exp?.harnessName
          ? rawEnsembleModels.map((leg) =>
              typeof leg === "string" || leg.harness === undefined
                ? leg
                : { ...leg, harness: exp.harnessName as HarnessName },
            )
          : rawEnsembleModels;
      if (resolvedEnsembleModels && resolvedEnsembleModels.length >= 2) {
        const dup = findDuplicateEnsembleLeg(resolvedEnsembleModels, {
          harness: resolvedHarnessName,
          reasoning: resolvedReasoning,
        });
        if (dup) {
          throw new Error(
            `Reviewer "${r.name}" ensemble has duplicate leg "${dup.canonicalModel}" after applying effective harness/reasoning overrides`,
          );
        }
      }
      inputs.push({
        label: r.name,
        precedentsPaths: [...new Set(reviewerPrecedentsPaths)],
        incidentMemoryPaths: [...new Set(reviewerIncidentPaths)],
        promptFilePaths: [...new Set(reviewerPromptFilePaths)],
        skipTitlePatterns: r.skipTitlePatterns,
        onlyTitlePatterns: r.onlyTitlePatterns,
        input: {
          ...base,
          harnessName: resolvedHarnessName,
          dirs: exp?.dirs ?? r.dirs ?? base.dirs,
          reviewerName: r.name,
          guidance: r.guidance,
          include: r.include,
          exclude: r.exclude,
          whenChanged: r.whenChanged,
          agentic: opts.agentic ?? r.agentic,
          model: exp?.model ?? r.model ?? config.model,
          reasoning: resolvedReasoning,
          profile: exp?.profile ?? r.profile ?? config.profile,
          verify: r.verify ?? config.verify,
          verifyHarnessName:
            exp?.verifyHarnessName ??
            r.verifyHarness ??
            config.verifyHarnessName,
          verifyModel: exp?.verifyModel ?? r.verifyModel ?? config.verifyModel,
          verifyReasoning:
            exp?.verifyReasoning ?? r.verifyReasoning ?? config.verifyReasoning,
          verifyMaxTurns:
            exp?.verifyMaxTurns ?? r.verifyMaxTurns ?? config.verifyMaxTurns,
          verifyRouting:
            exp?.verifyRouting ?? r.verifyRouting ?? config.verifyRouting,
          skipUnanimousVerifyForNonBlockers:
            exp?.skipUnanimousVerifyForNonBlockers ??
            r.skipUnanimousVerifyForNonBlockers ??
            config.skipUnanimousVerifyForNonBlockers,
          repairModel: exp?.repairModel ?? r.repairModel ?? config.repairModel,
          pathInstructions: r.pathInstructions,
          precedentsText: r.precedentsText ?? config.precedentsText,
          hotspots: r.hotspots ?? config.hotspots,
          incidentMemoryText: r.incidentMemoryText ?? config.incidentMemoryText,
          ensembleModels: resolvedEnsembleModels,
          skills: [...new Set([...(r.skills ?? []), ...config.skills])],
          timezone: config.timezone,
          maxTurns: exp?.maxTurns ?? r.maxTurns ?? config.maxTurns,
          compactionMaxTokens:
            exp?.compactionMaxTokens ??
            config.compactionMaxTokensOverride ??
            r.compactionMaxTokens ??
            config.compactionMaxTokens,
          compactionMaxTokensOverride:
            exp?.compactionMaxTokens ?? config.compactionMaxTokensOverride,
          maxComments: exp?.maxComments ?? r.maxComments ?? config.maxComments,
          inlineDiffMaxChars: r.inlineDiffMaxChars ?? config.inlineDiffMaxChars,
          sharding: r.sharding ?? config.sharding,
          incremental: (() => {
            const patchIdSkip =
              exp?.incremental?.patchIdSkip ??
              r.incremental?.patchIdSkip ??
              config.incremental?.patchIdSkip;
            return patchIdSkip !== undefined ? { patchIdSkip } : undefined;
          })(),
          priorComments:
            exp?.priorComments ?? r.priorComments ?? config.priorComments,
          procedure: r.procedure ?? config.procedure,
          // Boolean opt-out only: the command string stays env-only.
          ...(r.verifyCommand === false ? { verifyCommand: undefined } : {}),
          promptCache: exp?.promptCache ?? r.promptCache ?? config.promptCache,
          cacheRetention:
            exp?.cacheRetention ??
            config.cacheRetentionOverride ??
            r.cacheRetention ??
            config.cacheRetention,
          cacheRetentionOverride:
            exp?.cacheRetention ?? config.cacheRetentionOverride,
          promptLayout:
            exp?.promptLayout ?? r.promptLayout ?? config.promptLayout,
          prewarmPrefix:
            exp?.prewarmPrefix ?? r.prewarmPrefix ?? config.prewarmPrefix,
          prewarmWaitTimeoutMs:
            exp?.prewarmWaitTimeoutMs ??
            r.prewarmWaitTimeoutMs ??
            config.prewarmWaitTimeoutMs,
          deferSummary: true,
          logger,
        },
      });
    }
  } else {
    inputs.push({
      label: "default",
      precedentsPaths: configPrecedentsPaths,
      incidentMemoryPaths: configIncidentPaths,
      promptFilePaths: configPromptFilePaths,
      input: {
        ...base,
        agentic: opts.agentic,
        model: config.model,
        reasoning: config.reasoning,
        verifyHarnessName: config.verifyHarnessName,
        verifyModel: config.verifyModel,
        verifyReasoning: config.verifyReasoning,
        verifyMaxTurns: config.verifyMaxTurns,
        verifyRouting: config.verifyRouting,
        skipUnanimousVerifyForNonBlockers:
          config.skipUnanimousVerifyForNonBlockers,
        repairModel: config.repairModel,
        compactionMaxTokens: config.compactionMaxTokens,
        compactionMaxTokensOverride:
          config.explicitInputs?.compactionMaxTokens ??
          config.compactionMaxTokensOverride,
        profile: config.profile,
        guidance: config.guidance,
        precedentsText: config.precedentsText,
        hotspots: config.hotspots,
        incidentMemoryText: config.incidentMemoryText,
        ensembleModels: config.ensembleModels.length
          ? config.explicitInputs?.harnessName
            ? config.ensembleModels.map((leg) =>
                typeof leg === "string" || leg.harness === undefined
                  ? leg
                  : {
                      ...leg,
                      harness: config.explicitInputs
                        ?.harnessName as HarnessName,
                    },
              )
            : config.ensembleModels
          : undefined,
        skills: config.skills.length ? config.skills : undefined,
        timezone: config.timezone,
        maxComments: config.maxComments,
        priorComments: config.priorComments,
        procedure: config.procedure,
        promptCache: config.promptCache,
        cacheRetention: config.cacheRetention,
        cacheRetentionOverride:
          config.explicitInputs?.cacheRetention ??
          config.cacheRetentionOverride,
        promptLayout: config.promptLayout,
        prewarmPrefix: config.prewarmPrefix,
        prewarmWaitTimeoutMs: config.prewarmWaitTimeoutMs,
        deferSummary: true,
        logger,
      },
    });
  }

  // Prefetch shared GitHub context ONCE for all concurrent reviewers:
  // 1. PullContext (anchors every reviewer on the exact same headSha - avoids
  //    split-head dedupe races proven in formal/review-publish/Spec.tla).
  // 2. Resolved Loupe threads (powers both prompt context and publish-time
  //    dismissal filtering without N redundant GraphQL walks).
  // 3. Convention docs, memoized per distinct (dirs, conventionPaths) tuple.
  const conventionKeys = new Map<string, readonly string[]>();
  for (const { input } of inputs) {
    const normalizedDirs = (input.dirs ?? [])
      .map((d) => d.replace(/^\/+|\/+$/g, ""))
      .filter(Boolean);
    const paths =
      normalizedDirs.length > 0
        ? normalizedDirs.flatMap((d) =>
            input.conventionPaths.map((p) => `${d}/${p}`),
          )
        : [...input.conventionPaths];
    const key = paths.join("\0");
    if (!conventionKeys.has(key)) conventionKeys.set(key, paths);
  }
  let prefetchedPull: PullContext | undefined;
  let prefetchedResolved: readonly OpenLoupeFinding[] | undefined;
  let prefetchedHistory: PullHistory | undefined;
  const runCache =
    typeof createReviewRunCache === "function"
      ? createReviewRunCache()
      : undefined;
  const prefetchedConventions = new Map<
    string,
    { readonly text: string; readonly found: readonly string[] }
  >();
  if (typeof fetchPullContext === "function") {
    const [pullResult, resolvedResult, historyResult, convEntries] =
      await Promise.all([
        fetchPullContext(sharedOctokit, ref).catch((err: unknown) => {
          logger.warn(
            "Shared PR context prefetch failed; falling back per reviewer",
            {
              error: err instanceof Error ? err.message : String(err),
            },
          );
          return undefined;
        }),
        typeof listResolvedLoupeFindings === "function"
          ? listResolvedLoupeFindings(sharedOctokit, ref, undefined, {
              ...(config.commentScope ? { scope: config.commentScope } : {}),
              matchScopeExactly: true,
            }).catch((err: unknown) => {
              logger.warn(
                "Could not prefetch resolved threads; continuing without",
                {
                  error: err instanceof Error ? err.message : String(err),
                },
              );
              return undefined;
            })
          : Promise.resolve(undefined),
        !full && typeof fetchPullHistory === "function"
          ? fetchPullHistory(sharedOctokit, ref).catch((err: unknown) => {
              logger.warn(
                "Shared PR history prefetch failed; falling back per reviewer",
                {
                  error: err instanceof Error ? err.message : String(err),
                },
              );
              return undefined;
            })
          : Promise.resolve(undefined),
        typeof fetchConventions === "function"
          ? Promise.all(
              [...conventionKeys.entries()].map(async ([key, paths]) => {
                const conv = await fetchConventions(
                  sharedOctokit,
                  ref,
                  paths,
                ).catch((err: unknown) => {
                  logger.warn(
                    "Shared conventions prefetch failed; falling back per reviewer",
                    {
                      error: err instanceof Error ? err.message : String(err),
                    },
                  );
                  return undefined;
                });
                return [key, conv] as const;
              }),
            )
          : Promise.resolve([]),
      ]);
    prefetchedPull = pullResult;
    ctx.prefetchedHeadSha = pullResult?.headSha;
    prefetchedResolved = resolvedResult;
    prefetchedHistory = historyResult;
    for (const [key, conv] of convEntries) {
      if (conv) prefetchedConventions.set(key, conv);
    }
  }
  if (signal.aborted) {
    throw abortReasonAsError(signal.reason);
  }

  const changedFileSet = new Set<string>();
  for (const file of prefetchedPull?.files ?? []) {
    changedFileSet.add(file.path);
    if (file.previousPath) changedFileSet.add(file.previousPath);
  }
  // Check exact path matches plus every ancestor directory component so
  // replacing a parent directory (for example `.loupe`) with a symlink in the
  // PR is detected as modifying the policy path.
  const isPathInChangedSet = (
    paths: readonly string[],
    fileSet: ReadonlySet<string>,
  ): boolean =>
    paths.some((candidate) => {
      if (fileSet.has(candidate)) return true;
      const parts = candidate.split("/").filter(Boolean);
      for (let i = 1; i < parts.length; i++) {
        if (fileSet.has(parts.slice(0, i).join("/"))) return true;
      }
      return false;
    });
  const isPathModifiedByPr = (paths: readonly string[]): boolean =>
    isPathInChangedSet(paths, changedFileSet);
  // Walk every segment from `workdir` to `targetPath` so intermediate symlinks
  // (e.g. `a/b -> c/d` where `c` is a symlink) cannot hide a PR-controlled
  // config target from `changedFileSet`.
  const hasSymlinkAlongPath = (
    workdir: string,
    targetPath: string,
  ): boolean => {
    const baseDir = resolve(workdir);
    const rel = relative(baseDir, resolve(targetPath));
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`)) return false;
    const parts = rel.split(sep).filter(Boolean);
    let cur = baseDir;
    for (const part of parts) {
      cur = join(cur, part);
      try {
        if (lstatSync(cur).isSymbolicLink()) return true;
      } catch {
        return true;
      }
    }
    return false;
  };
  const resolveGitTopLevel = (dir: string): string | undefined => {
    const res = spawnSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (res.status !== 0) return undefined;
    const raw = res.stdout.replace(/\r?\n$/, "");
    return raw && existsSync(raw) ? resolve(raw) : undefined;
  };
  // Verify that `absPath` is a regular tracked blob in `gitRoot`'s `HEAD` and
  // its on-disk bytes match the committed blob verbatim.
  const verifyTrackedBlobMatchesDisk = (
    gitRoot: string,
    relGitPath: string,
    absPath: string,
  ): boolean => {
    const lsTree = spawnSync(
      "git",
      [
        "-C",
        gitRoot,
        "--literal-pathspecs",
        "ls-tree",
        "HEAD",
        "--",
        relGitPath,
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    if (lsTree.status !== 0) return false;
    const treeMatch = /^(100644|100755) blob ([0-9a-f]{40,64})\t/.exec(
      lsTree.stdout.replace(/\r?\n$/, ""),
    );
    if (!treeMatch?.[2]) return false;
    const committedBlob = spawnSync(
      "git",
      ["-C", gitRoot, "cat-file", "blob", treeMatch[2]],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    if (committedBlob.status !== 0 || !Buffer.isBuffer(committedBlob.stdout)) {
      return false;
    }
    try {
      return readFileSync(absPath).equals(committedBlob.stdout);
    } catch {
      return false;
    }
  };
  // Verify that when a git checkout holds the config (including nested
  // checkouts under `GITHUB_WORKSPACE`), its HEAD (or GitHub Actions synthetic
  // pull_request merge commit second parent) aligns with
  // `prefetchedPull.headSha`. Read parent SHAs from the raw commit object so
  // shallow `fetch-depth: 1` merge clones (which graft away `HEAD^2`) still
  // verify cleanly.
  const inspectGitCheckout = (
    gitRoot: string | undefined,
    headSha: string | undefined,
  ): {
    readonly mismatched: boolean;
    readonly mergeBaseSha?: string;
  } => {
    if (!headSha || !gitRoot) {
      return { mismatched: true };
    }
    const headRes = spawnSync(
      "git",
      ["-C", gitRoot, "rev-parse", "--verify", "HEAD"],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    const localHead = headRes.status === 0 ? headRes.stdout.trim() : undefined;
    if (!localHead) return { mismatched: true };
    if (localHead === headSha) return { mismatched: false };
    // Shallow clones graft away HEAD's parents, so `HEAD^2` cannot resolve at
    // fetch-depth 1. The raw commit object still records them.
    const raw = spawnSync(
      "git",
      ["-C", gitRoot, "cat-file", "commit", "HEAD"],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    if (raw.status !== 0) return { mismatched: true };
    const header = raw.stdout.split("\n\n", 1)[0] ?? "";
    const parents = header
      .split("\n")
      .filter((line) => line.startsWith("parent "))
      .map((line) => line.slice("parent ".length).trim());
    if (parents[1] !== headSha) return { mismatched: true };
    return { mismatched: false, mergeBaseSha: parents[0] };
  };
  const configGitRoot = config.configPath
    ? resolveGitTopLevel(dirname(resolve(config.configPath)))
    : undefined;
  const effectiveConfigRelPath =
    config.configPath && configGitRoot
      ? relative(configGitRoot, resolve(config.configPath)).split(sep).join("/")
      : undefined;
  // Require a verified Git root holding the config file as a regular tracked
  // blob matching disk bytes before permitting any unpinned non-`pi` harness.
  // Non-git directories, failed Git root lookups (e.g. dubious ownership or
  // missing git binary), or locally edited/untracked configs fail closed.
  const configPathUnverifiable = Boolean(
    config.configPath &&
    (!configGitRoot ||
      !effectiveConfigRelPath ||
      effectiveConfigRelPath === ".." ||
      effectiveConfigRelPath.startsWith("../") ||
      !verifyTrackedBlobMatchesDisk(
        configGitRoot,
        effectiveConfigRelPath,
        resolve(config.configPath),
      )),
  );
  const effectiveConfigFilePaths = [
    ...new Set([
      ...configFilePaths,
      ...(effectiveConfigRelPath &&
      effectiveConfigRelPath !== ".." &&
      !effectiveConfigRelPath.startsWith("../")
        ? [effectiveConfigRelPath]
        : []),
    ]),
  ];
  const prModifiesConfig = isPathModifiedByPr(effectiveConfigFilePaths);
  const configPathHasSymlink = Boolean(
    config.configPath &&
    (hasSymlinkAlongPath(config.workdir, config.configPath) ||
      (configGitRoot && hasSymlinkAlongPath(configGitRoot, config.configPath))),
  );
  const gitCheckout = inspectGitCheckout(
    configGitRoot,
    prefetchedPull?.headSha,
  );
  const checkoutRevisionUnverified =
    opts.checkoutValid === false ||
    (opts.checkedOutSha !== undefined &&
      prefetchedPull?.headSha !== opts.checkedOutSha) ||
    configPathUnverifiable ||
    gitCheckout.mismatched;

  // Fail closed when a PR-head Loupe config (modified by the PR, symlinked,
  // loaded from a revision that does not match the live PR head, or whose
  // changed-file list is unavailable/truncated/unverifiable via an immutable
  // base/head comparison) attempts to select a shell-capable or arbitrary
  // harness without an explicit trusted workflow override. Only the in-process
  // shell-free `pi` harness is permitted from an untrusted PR-head config.
  const exp = config.explicitInputs;
  const isSafePrHarness = (name: string): boolean =>
    name.trim().toLowerCase() === "pi";
  const hasUnpinnedNonPiHarness = inputs.some((entry) => {
    if (!exp?.harnessName && !isSafePrHarness(entry.input.harnessName)) {
      return true;
    }
    if (
      entry.input.verify !== false &&
      !exp?.verifyHarnessName &&
      entry.input.verifyHarnessName !== undefined &&
      !isSafePrHarness(entry.input.verifyHarnessName)
    ) {
      return true;
    }
    if (!exp?.harnessName && entry.input.ensembleModels) {
      for (const leg of entry.input.ensembleModels) {
        if (
          typeof leg !== "string" &&
          leg.harness !== undefined &&
          !isSafePrHarness(leg.harness)
        ) {
          return true;
        }
      }
    }
    return false;
  });

  if (
    opts.trustedConfig !== true &&
    Boolean(config.configPath) &&
    hasUnpinnedNonPiHarness
  ) {
    let untrustedReason: string | undefined =
      opts.trustedConfig === false
        ? "initial chat checkout could not be verified as a trusted base revision"
        : prefetchedPull === undefined
          ? "shared pull context prefetch was unavailable"
          : prefetchedPull.filesTruncated === true
            ? "PR changed-file list was truncated"
            : configPathHasSymlink
              ? "the Loupe config path traverses a symlink"
              : checkoutRevisionUnverified
                ? "checkout revision does not match the live PR head"
                : prModifiesConfig
                  ? "the PR modifies the Loupe config file"
                  : undefined;

    // `fetchPullContext` reads PR metadata before paginating `pulls.listFiles`,
    // so a push mid-fetch could leave `prefetchedPull.files` describing a newer
    // revision than `prefetchedPull.headSha`. Confirm config immutability via
    // an immutable `baseSha...headSha` comparison before allowing any unpinned
    // non-`pi` harness.
    if (!untrustedReason && prefetchedPull) {
      const compareBaseSha = gitCheckout.mergeBaseSha ?? prefetchedPull.baseSha;
      const compareHeadSha = prefetchedPull.headSha;
      const compareApi = sharedOctokit.repos?.compareCommitsWithBasehead;
      // For merge checkouts whose first parent differs from the live PR
      // `baseSha`, verify that the merge's first parent is actually an ancestor
      // of the PR's base branch on GitHub before trusting it as the diff base
      // or reading config bytes from it. Otherwise an attacker-crafted merge
      // commit with a forged first parent could hide config edits.
      if (
        gitCheckout.mergeBaseSha &&
        gitCheckout.mergeBaseSha !== prefetchedPull.baseSha
      ) {
        const baseBranchTarget = prefetchedPull.baseRef
          ? `refs/heads/${prefetchedPull.baseRef}`
          : prefetchedPull.baseSha;
        if (!baseBranchTarget || typeof compareApi !== "function") {
          untrustedReason =
            "merge checkout base parent could not be verified on the PR base branch";
        } else {
          try {
            const { data: baseCmp } = await compareApi({
              owner: ref.owner,
              repo: ref.repo,
              basehead: `${gitCheckout.mergeBaseSha}...${baseBranchTarget}`,
            });
            if (baseCmp.status !== "ahead" && baseCmp.status !== "identical") {
              untrustedReason =
                "merge checkout base parent is not on the PR base branch";
            }
          } catch {
            untrustedReason = "merge checkout base parent verification failed";
          }
        }
      }
      if (
        !untrustedReason &&
        (!compareBaseSha || !compareHeadSha || typeof compareApi !== "function")
      ) {
        untrustedReason = "immutable base/head comparison was unavailable";
      } else if (!untrustedReason && compareBaseSha && compareHeadSha) {
        try {
          const { data: cmp } = await compareApi({
            owner: ref.owner,
            repo: ref.repo,
            basehead: `${compareBaseSha}...${compareHeadSha}`,
          });
          // GitHub's compare API caps `files` at 300 entries without file
          // pagination; treat a capped or missing file list as incomplete.
          if (!Array.isArray(cmp.files) || cmp.files.length >= 300) {
            untrustedReason = "immutable base/head comparison was incomplete";
          } else {
            const immutableChanged = new Set<string>();
            for (const f of cmp.files) {
              immutableChanged.add(f.filename);
              if (f.previous_filename)
                immutableChanged.add(f.previous_filename);
            }
            if (
              isPathInChangedSet(effectiveConfigFilePaths, immutableChanged)
            ) {
              untrustedReason = "the PR modifies the Loupe config file";
            }
          }
        } catch {
          untrustedReason = "immutable base/head comparison failed";
        }
      }
      // For merge checkouts (e.g. `refs/pull/N/merge`), parent SHAs alone do
      // not authenticate the merge commit's tree: verify the checked-out
      // config bytes match the trusted base commit's file via GitHub's API.
      if (
        !untrustedReason &&
        gitCheckout.mergeBaseSha &&
        effectiveConfigRelPath &&
        config.configPath
      ) {
        const getContentApi = sharedOctokit.repos?.getContent;
        if (typeof getContentApi !== "function") {
          untrustedReason =
            "merge checkout config could not be authenticated against base";
        } else {
          try {
            const { data: baseFile } = await getContentApi({
              owner: ref.owner,
              repo: ref.repo,
              path: effectiveConfigRelPath,
              ref: compareBaseSha,
            });
            if (
              Array.isArray(baseFile) ||
              baseFile.type !== "file" ||
              baseFile.encoding !== "base64" ||
              typeof baseFile.content !== "string"
            ) {
              untrustedReason =
                "merge checkout config could not be authenticated against base";
            } else {
              const baseBytes = Buffer.from(
                baseFile.content.replace(/\n/g, ""),
                "base64",
              );
              const diskBytes = readFileSync(resolve(config.configPath));
              if (!diskBytes.equals(baseBytes)) {
                untrustedReason =
                  "merge checkout config bytes do not match the trusted base commit";
              }
            }
          } catch {
            untrustedReason =
              "merge checkout config could not be authenticated against base";
          }
        }
      }
    }

    if (untrustedReason) {
      for (const entry of inputs) {
        if (!exp?.harnessName && !isSafePrHarness(entry.input.harnessName)) {
          throw new Error(
            `Refusing untrusted PR config harness "${entry.input.harnessName}" for reviewer "${entry.label}" (${untrustedReason}): only shell-free "pi" is allowed unless pinned via workflow input.`,
          );
        }
        if (
          entry.input.verify !== false &&
          !exp?.verifyHarnessName &&
          entry.input.verifyHarnessName !== undefined &&
          !isSafePrHarness(entry.input.verifyHarnessName)
        ) {
          throw new Error(
            `Refusing untrusted PR config verifyHarness "${entry.input.verifyHarnessName}" for reviewer "${entry.label}" (${untrustedReason}): only shell-free "pi" is allowed unless pinned via workflow input.`,
          );
        }
        if (!exp?.harnessName && entry.input.ensembleModels) {
          for (const leg of entry.input.ensembleModels) {
            if (
              typeof leg !== "string" &&
              leg.harness !== undefined &&
              !isSafePrHarness(leg.harness)
            ) {
              throw new Error(
                `Refusing untrusted PR config ensemble leg harness "${leg.harness}" for reviewer "${entry.label}" (${untrustedReason}): only shell-free "pi" is allowed unless pinned via workflow input.`,
              );
            }
          }
        }
      }
    }
  }

  // Do not let a PR weaken its own review by modifying precedents, incident
  // memory files, reviewer guidance files, or the Loupe config file in the same
  // PR. Fail closed when shared pull prefetch is unavailable or truncated so we
  // never trust PR-head policy files without verifying changed files.
  const guidanceGitRoot =
    configGitRoot ??
    (config.promptFile
      ? resolveGitTopLevel(dirname(resolve(config.promptFile)))
      : resolveGitTopLevel(config.workdir));
  const guidanceGitCheckout =
    guidanceGitRoot === configGitRoot
      ? gitCheckout
      : inspectGitCheckout(guidanceGitRoot, prefetchedPull?.headSha);
  const guidanceCheckoutUnverified =
    opts.trustedConfig === false ||
    opts.checkoutValid === false ||
    (opts.checkedOutSha !== undefined &&
      prefetchedPull?.headSha !== opts.checkedOutSha) ||
    configPathUnverifiable ||
    guidanceGitCheckout.mismatched;
  for (const entry of inputs) {
    if (entry.input.precedentsText !== undefined) {
      if (prefetchedPull === undefined || prefetchedPull.filesTruncated) {
        logger.warn(
          "Ignoring PR-head precedents because shared pull context prefetch was unavailable or truncated",
          {
            reviewer: entry.label,
            precedentsPaths: entry.precedentsPaths,
          },
        );
        entry.input = { ...entry.input, precedentsText: undefined };
      } else if (
        prModifiesConfig ||
        isPathModifiedByPr(entry.precedentsPaths)
      ) {
        logger.warn(
          "Ignoring PR-modified precedents or config-linked policy for this review until merged to base",
          {
            reviewer: entry.label,
            precedentsPaths: entry.precedentsPaths,
            prModifiesConfig,
          },
        );
        entry.input = { ...entry.input, precedentsText: undefined };
      }
    }
    if (entry.input.incidentMemoryText !== undefined) {
      if (prefetchedPull === undefined || prefetchedPull.filesTruncated) {
        logger.warn(
          "Ignoring PR-head incident memory because shared pull context prefetch was unavailable or truncated",
          {
            reviewer: entry.label,
            incidentMemoryPaths: entry.incidentMemoryPaths,
          },
        );
        entry.input = { ...entry.input, incidentMemoryText: undefined };
      } else if (
        prModifiesConfig ||
        isPathModifiedByPr(entry.incidentMemoryPaths)
      ) {
        logger.warn(
          "Ignoring PR-modified incident memory or config-linked policy for this review until merged to base",
          {
            reviewer: entry.label,
            incidentMemoryPaths: entry.incidentMemoryPaths,
            prModifiesConfig,
          },
        );
        entry.input = { ...entry.input, incidentMemoryText: undefined };
      }
    }
    if (
      opts.trustedConfig !== true &&
      (!opts.prefetchedReviewers || opts.trustedConfig === false) &&
      (entry.input.guidance !== undefined ||
        (entry.input.pathInstructions?.length ?? 0) > 0)
    ) {
      const promptPathHasSymlink = entry.promptFilePaths.some((p) => {
        const absPrompt = resolve(config.workdir, p);
        return (
          hasSymlinkAlongPath(config.workdir, absPrompt) ||
          Boolean(
            guidanceGitRoot && hasSymlinkAlongPath(guidanceGitRoot, absPrompt),
          )
        );
      });
      if (
        prefetchedPull === undefined ||
        prefetchedPull.filesTruncated ||
        guidanceCheckoutUnverified ||
        configPathHasSymlink ||
        promptPathHasSymlink
      ) {
        logger.warn(
          "Fencing PR-head reviewer guidance as untrusted because pull provenance or checkout alignment could not be verified",
          {
            reviewer: entry.label,
            promptFilePaths: entry.promptFilePaths,
            checkoutRevisionUnverified: guidanceCheckoutUnverified,
            configPathHasSymlink,
            promptPathHasSymlink,
          },
        );
        entry.input = { ...entry.input, untrustedGuidance: true };
      } else if (
        prModifiesConfig ||
        isPathModifiedByPr(entry.promptFilePaths)
      ) {
        logger.warn(
          "Fencing PR-modified reviewer guidance as untrusted until merged to base",
          {
            reviewer: entry.label,
            promptFilePaths: entry.promptFilePaths,
            prModifiesConfig,
          },
        );
        entry.input = { ...entry.input, untrustedGuidance: true };
      }
    }
  }

  // Fast-skip all reviewers before invoking any harness when this is not a
  // forced full review and the PR title matches a configured skipTitlePattern.
  // Never allow a PR that modifies the Loupe config file to self-skip.
  if (
    !full &&
    config.skipTitlePatterns &&
    config.skipTitlePatterns.length > 0 &&
    prefetchedPull?.title
  ) {
    if (prModifiesConfig) {
      logger.warn(
        "Ignoring skipTitlePatterns because this PR modifies the Loupe config file",
        { configFile: configFileRel, title: prefetchedPull.title },
      );
    } else {
      const matchedPattern = findMatchingTitlePattern(
        prefetchedPull.title,
        config.skipTitlePatterns,
      );
      if (matchedPattern) {
        logger.info(
          "Skipping all reviewers: PR title matches skipTitlePatterns",
          {
            title: prefetchedPull.title,
            pattern: matchedPattern,
            reviewers: inputs.map((entry) => entry.label),
          },
        );
        return inputs.map(({ label }) => ({
          name: label,
          ok: true as const,
          result: {
            inlineCount: 0,
            droppedCount: 0,
            requestedChanges: false,
            summary: TITLE_SKIP_REASON,
            inline: [],
            overflow: [],
            dropped: [],
            diagnostics: SKIP_CLEAN_DIAGNOSTICS,
          },
        }));
      }
    }
  }

  // Enforce per-reviewer skipTitlePatterns and onlyTitlePatterns with the same
  // !full and !prModifiesConfig policy isolation so a PR editing the config
  // file can never skip or filter its own reviewers.
  const hasPerReviewerTitleRules = inputs.some(
    (entry) =>
      (entry.skipTitlePatterns && entry.skipTitlePatterns.length > 0) ||
      (entry.onlyTitlePatterns && entry.onlyTitlePatterns.length > 0),
  );
  const preSkippedOutcomes = new Map<number, ReviewerOutcome>();
  if (!full && hasPerReviewerTitleRules && prefetchedPull?.title) {
    if (prModifiesConfig) {
      logger.warn(
        "Ignoring per-reviewer title rules because this PR modifies the Loupe config file",
        { configFile: configFileRel, title: prefetchedPull.title },
      );
    } else {
      for (let i = 0; i < inputs.length; i++) {
        const entry = inputs[i];
        if (!entry) continue;
        const skipMatch =
          entry.skipTitlePatterns && entry.skipTitlePatterns.length > 0
            ? findMatchingTitlePattern(
                prefetchedPull.title,
                entry.skipTitlePatterns,
              )
            : undefined;
        const onlyUnmatched =
          entry.onlyTitlePatterns && entry.onlyTitlePatterns.length > 0
            ? findMatchingTitlePattern(
                prefetchedPull.title,
                entry.onlyTitlePatterns,
              ) === undefined
            : false;
        if (skipMatch || onlyUnmatched) {
          logger.info("Skipping reviewer by title rule", {
            reviewer: entry.label,
            title: prefetchedPull.title,
            ...(skipMatch ? { skipPattern: skipMatch } : {}),
            ...(onlyUnmatched
              ? { onlyTitlePatterns: entry.onlyTitlePatterns }
              : {}),
          });
          preSkippedOutcomes.set(i, makeTitleSkippedOutcome(entry.label));
        }
      }
      if (preSkippedOutcomes.size === inputs.length) {
        return inputs.map(
          (entry, i) =>
            preSkippedOutcomes.get(i) ?? makeTitleSkippedOutcome(entry.label),
        );
      }
    }
  }

  // If the caller checked out a specific PR SHA (e.g. `@loupe review`), ensure
  // it still matches the prefetched PR head before allowing agentic analysis or
  // worktree-derived context. If the PR moved in between (or prefetch failed),
  // fall back to headless review in an isolated empty temp directory.
  const checkoutMismatched =
    opts.checkedOutSha !== undefined &&
    prefetchedPull?.headSha !== opts.checkedOutSha;
  let mismatchWorkdir: string | undefined;
  if (checkoutMismatched) {
    mismatchWorkdir = mkdtempSync(join(tmpdir(), "loupe-mismatch-"));
    logger.warn(
      "Checked-out PR SHA does not match prefetched PR head; falling back to headless review",
      {
        checkedOutSha: opts.checkedOutSha?.slice(0, 9),
        prefetchedSha: prefetchedPull?.headSha.slice(0, 9) ?? "unknown",
      },
    );
  }

  const pullPaths = prefetchedPull?.files.map((f) => f.path);
  const staticScopeClearedEntries: {
    readonly index: number;
    readonly entry: InputEntry;
    readonly resetBaseline: boolean;
  }[] = [];

  for (let i = 0; i < inputs.length; i++) {
    const entry = inputs[i];
    if (!entry) continue;
    const normalizedDirs = (entry.input.dirs ?? [])
      .map((d) => d.replace(/^\/+|\/+$/g, ""))
      .filter(Boolean);
    const convKey = (
      normalizedDirs.length > 0
        ? normalizedDirs.flatMap((d) =>
            entry.input.conventionPaths.map((p) => `${d}/${p}`),
          )
        : [...entry.input.conventionPaths]
    ).join("\0");
    const emptyInclude =
      entry.input.include !== undefined && entry.input.include.length === 0;
    const scopedPaths =
      pullPaths && typeof filterScopedPaths === "function"
        ? emptyInclude
          ? []
          : filterScopedPaths(pullPaths, {
              dirs: entry.input.dirs,
              include: entry.input.include,
              exclude: entry.input.exclude,
            })
        : undefined;

    let staticallyExcluded = preSkippedOutcomes.has(i);
    if (!staticallyExcluded && prefetchedPull && scopedPaths) {
      const noScopedFiles = scopedPaths.length === 0;
      const noWhenChangedTrigger =
        !noScopedFiles &&
        Boolean(
          entry.input.whenChanged && entry.input.whenChanged.length > 0,
        ) &&
        typeof matchesReviewerScope === "function" &&
        !matchesReviewerScope(scopedPaths, {
          whenChanged: entry.input.whenChanged,
        });
      if (noScopedFiles || noWhenChangedTrigger) {
        staticallyExcluded = true;
        if (prefetchedPull.filesTruncated || entry.input.scopeFiltered) {
          if (prefetchedPull.filesTruncated) {
            logger.warn(
              "PR file list truncated; not treating empty reviewer scope as scope-cleared",
              { reviewer: entry.label, listed: prefetchedPull.files.length },
            );
          } else {
            logger.info(
              "No changed files in the filtered scope; not treating it as scope-cleared",
              { reviewer: entry.label, dirs: entry.input.dirs },
            );
          }
          preSkippedOutcomes.set(i, {
            name: entry.label,
            ok: true,
            result: {
              inlineCount: 0,
              droppedCount: 0,
              requestedChanges: false,
              summary: prefetchedPull.filesTruncated
                ? "No changed files in scope (PR file list truncated; prior findings kept)."
                : "No changed files in the filtered scope (prior findings kept).",
              inline: [],
              overflow: [],
              dropped: [],
              diagnostics: {
                ...SKIP_CLEAN_DIAGNOSTICS,
                mode: (entry.input.agentic ?? true) ? "agentic" : "headless",
              },
            },
          });
        } else {
          logger.info("Pre-filtered reviewer with no matching files in scope", {
            reviewer: entry.label,
            reason: noWhenChangedTrigger ? "no_trigger" : "empty_scope",
          });
          staticScopeClearedEntries.push({
            index: i,
            entry,
            resetBaseline: noWhenChangedTrigger,
          });
        }
      }
    }

    const skipVerifyCommand =
      !staticallyExcluded &&
      !mismatchWorkdir &&
      Boolean(entry.input.verifyCommand) &&
      scopedPaths !== undefined &&
      typeof shouldRunVerifyCommand === "function" &&
      !shouldRunVerifyCommand(scopedPaths, config.verifyCommandGlobs);
    if (skipVerifyCommand) {
      logger.info(
        "Skipping verifyCommand for reviewer; no scoped files match verifyCommandGlobs",
        {
          reviewer: entry.label,
          scopedFiles: scopedPaths.length,
        },
      );
    }
    inputs[i] = {
      label: entry.label,
      precedentsPaths: entry.precedentsPaths,
      incidentMemoryPaths: entry.incidentMemoryPaths,
      promptFilePaths: entry.promptFilePaths,
      skipTitlePatterns: entry.skipTitlePatterns,
      onlyTitlePatterns: entry.onlyTitlePatterns,
      input: {
        ...entry.input,
        ...(mismatchWorkdir
          ? {
              workdir: mismatchWorkdir,
              agentic: false,
              checkoutValid: false,
              verifyCommand: undefined,
            }
          : skipVerifyCommand
            ? { verifyCommand: undefined }
            : {}),
        prefetchedPull,
        prefetchedConventions: prefetchedConventions.get(convKey),
        prefetchedResolved,
        prefetchedHistory,
        runCache,
      },
    };
  }

  let prefetchedPrStale = false;
  // Resolve all statically scope-cleared reviewers in one batched freshness
  // gate (and at most one shared open-thread lookup for stranded cleanup)
  // instead of N serial produce/publish cycles.
  if (staticScopeClearedEntries.length > 0 && prefetchedPull) {
    let verdict: PublishCheck;
    if (typeof checkPublishable !== "function") {
      verdict = { publishable: true };
    } else {
      try {
        verdict = await checkPublishable(
          sharedOctokit,
          ref,
          prefetchedPull.headSha,
        );
      } catch (err: unknown) {
        logger.warn(
          "Could not verify freshness for pre-filtered scope-cleared reviewers; skipping",
          { error: err instanceof Error ? err.message : String(err) },
        );
        verdict = { publishable: false, reason: "head-moved" };
      }
    }

    if (!verdict.publishable) {
      prefetchedPrStale = true;
      if (verdict.reason === "merged" || verdict.reason === "closed") {
        ctx.prOpen = false;
      }
      logger.warn(
        "Skipping pre-filtered scope-cleared outcomes - PR no longer safe",
        {
          reason: verdict.reason,
          reviewers: staticScopeClearedEntries.map((e) => e.entry.label),
        },
      );
      for (const { index, entry } of staticScopeClearedEntries) {
        preSkippedOutcomes.set(index, {
          name: entry.label,
          ok: true,
          result: {
            inlineCount: 0,
            droppedCount: 0,
            requestedChanges: false,
            summary: "No changed files in scope.",
            inline: [],
            overflow: [],
            dropped: [],
            diagnostics: {
              ...SKIP_CLEAN_DIAGNOSTICS,
              mode: (entry.input.agentic ?? true) ? "agentic" : "headless",
            },
            skipped: { reason: verdict.reason },
          },
        });
      }
    } else {
      const sweepEligible = staticScopeClearedEntries.filter(
        ({ entry }) =>
          !entry.input.dryRun &&
          (entry.input.priorComments ?? "resolve") !== "keep",
      );
      const sweptByIndex = new Map<
        number,
        {
          readonly clearedThreadIds: readonly string[];
          readonly sweptCount: number;
        }
      >();
      if (
        sweepEligible.length > 0 &&
        typeof listOpenLoupeFindings === "function" &&
        typeof cleanupStrandedThreads === "function" &&
        typeof sharedOctokit.graphql === "function"
      ) {
        const eligibleNames = new Set(
          sweepEligible.map(
            ({ entry }) => entry.input.reviewerName ?? "default",
          ),
        );
        let reviewersWithOpenThreads = new Set<string>();
        try {
          const openFindings = await listOpenLoupeFindings(
            sharedOctokit,
            ref,
            prefetchedPull.headSha,
            eligibleNames,
            {
              ...(config.commentScope ? { scope: config.commentScope } : {}),
              matchScopeExactly: true,
            },
          );
          reviewersWithOpenThreads = new Set(
            openFindings.map((finding) => finding.reviewer),
          );
        } catch (err: unknown) {
          logger.warn(
            "Could not check open threads for pre-filtered scope-cleared reviewers; skipping stranded sweep",
            { error: err instanceof Error ? err.message : String(err) },
          );
        }
        for (const { index, entry, resetBaseline } of sweepEligible) {
          if (ctx.terminatedReason !== null || writeSignal.aborted) {
            throw abortReasonAsError(
              signal.aborted ? signal.reason : writeSignal.reason,
            );
          }
          const reviewerKey = entry.input.reviewerName ?? "default";
          if (!reviewersWithOpenThreads.has(reviewerKey)) continue;
          try {
            const swept = await trackWrite(
              cleanupStrandedThreads(sharedOctokit, ref, new Set(), logger, {
                reviewerName: entry.input.reviewerName,
                priorComments: entry.input.priorComments,
                clearedReason: resetBaseline
                  ? "reviewer no longer triggered by this PR's changes"
                  : "file no longer changed in this PR",
                headSha: prefetchedPull.headSha,
                signal: writeSignal,
                ...(config.commentScope
                  ? { commentScope: config.commentScope }
                  : {}),
              }),
            );
            sweptByIndex.set(index, swept);
          } catch (err: unknown) {
            logger.warn(
              `[${entry.label}] could not sweep stranded threads for pre-filtered scope-cleared reviewer`,
              { error: err instanceof Error ? err.message : String(err) },
            );
          }
        }
      }

      for (const { index, entry, resetBaseline } of staticScopeClearedEntries) {
        const swept = sweptByIndex.get(index);
        preSkippedOutcomes.set(index, {
          name: entry.label,
          ok: true,
          result: {
            inlineCount: 0,
            droppedCount: 0,
            requestedChanges: false,
            summary: "No changed files in scope.",
            inline: [],
            overflow: [],
            dropped: [],
            diagnostics: {
              ...SKIP_CLEAN_DIAGNOSTICS,
              mode: (entry.input.agentic ?? true) ? "agentic" : "headless",
            },
            scopeCleared: true,
            reviewedHeadSha: prefetchedPull.headSha,
            ...(resetBaseline ? { resetBaseline: true } : {}),
            ...(swept && swept.clearedThreadIds.length > 0
              ? { clearedThreadIds: swept.clearedThreadIds }
              : {}),
            ...(swept && swept.sweptCount > 0 ? { sweptStranded: true } : {}),
          },
        });
      }
    }
  }

  const activeCollectors = inputs
    .map((entry, index) => ({
      index,
      label: entry.label,
      input: entry.input,
      collector: createTraceCollector(entry.label, entry.input.harnessName),
    }))
    .filter(({ index }) => !preSkippedOutcomes.has(index));

  // Pre-build ONE PR-canonical file list and diff file when any active
  // reviewer uses `shared-prefix` layout so every reviewer shares the exact
  // same diff path and canonical PR context inside its KV-cached prefix.
  const hasSharedPrefixCollector = activeCollectors.some(
    ({ input }) => (input.promptLayout ?? "legacy") === "shared-prefix",
  );
  let canonicalFiles: readonly DiffFile[] | undefined;
  let canonicalDiffPath: string | undefined;
  if (hasSharedPrefixCollector && prefetchedPull && runCache) {
    const hasCanonicalCheckout =
      opts.checkoutValid !== false && existsSync(config.workdir);
    canonicalFiles =
      hasCanonicalCheckout && typeof synthesizeMissingPatches === "function"
        ? await synthesizeMissingPatches(prefetchedPull.files, {
            workdir: config.workdir,
            headSha: prefetchedPull.headSha,
            baseSha: prefetchedPull.baseSha,
            token: config.token,
            logger,
            cache: runCache.synthesizedPatches,
          })
        : prefetchedPull.files;
    if (
      hasCanonicalCheckout &&
      activeCollectors.some(
        ({ input }) =>
          (input.promptLayout ?? "legacy") === "shared-prefix" &&
          (input.agentic ?? true),
      ) &&
      typeof retainCanonicalDiffFile === "function" &&
      canonicalFiles.length > 0
    ) {
      canonicalDiffPath = retainCanonicalDiffFile(
        canonicalFiles,
        logger,
        runCache,
      ).path;
    }
  }

  const prewarmParticipants = activeCollectors.filter(
    ({ input }) =>
      typeof resolvePrewarmPrefix === "function" &&
      resolvePrewarmPrefix(input.promptLayout, input.prewarmPrefix) &&
      (typeof hasCacheEnabledDetectorLeg === "function"
        ? hasCacheEnabledDetectorLeg({
            promptCache: input.promptCache,
            cacheRetention: input.cacheRetention,
            cacheRetentionOverride: input.cacheRetentionOverride,
            ensembleModels: input.ensembleModels,
          })
        : input.promptCache !== false && input.cacheRetention !== "none"),
  );
  const prewarmParticipantIds = prewarmParticipants.map(({ index }) =>
    String(index),
  );
  const prewarmParticipantSet = new Set(prewarmParticipantIds);
  const defaultPrewarmWaitTimeoutMs =
    typeof DEFAULT_PREWARM_WAIT_TIMEOUT_MS === "number"
      ? DEFAULT_PREWARM_WAIT_TIMEOUT_MS
      : 25_000;
  const participantPrewarmTimeoutMs = prewarmParticipants.reduce<
    number | undefined
  >((acc, { input }) => {
    const v = input.prewarmWaitTimeoutMs;
    const effective =
      v === undefined || v <= 0 ? defaultPrewarmWaitTimeoutMs : v;
    return acc === undefined ? effective : Math.max(acc, effective);
  }, undefined);
  const prewarmCoordinator =
    prewarmParticipantIds.length >= 2 &&
    typeof createPrefixPrewarmCoordinator === "function"
      ? createPrefixPrewarmCoordinator(prewarmParticipantIds, {
          logger,
          ...(participantPrewarmTimeoutMs !== undefined
            ? { prewarmTimeoutMs: participantPrewarmTimeoutMs }
            : {}),
        })
      : undefined;
  const coordinatedRunCache =
    prewarmCoordinator && runCache
      ? { ...runCache, prewarmCoordinator }
      : runCache;
  const scheduledCollectors = activeCollectors.map((entry) => {
    const isPrewarmParticipant =
      prewarmCoordinator !== undefined &&
      prewarmParticipantSet.has(String(entry.index));
    const isSharedPrefix =
      (entry.input.promptLayout ?? "legacy") === "shared-prefix";
    if (!isPrewarmParticipant && (!isSharedPrefix || !canonicalFiles)) {
      return entry;
    }
    return {
      ...entry,
      input: {
        ...entry.input,
        ...(isPrewarmParticipant && coordinatedRunCache
          ? { runCache: coordinatedRunCache }
          : {}),
        ...(isPrewarmParticipant
          ? { prewarmParticipantId: String(entry.index) }
          : {}),
        ...(isSharedPrefix && canonicalFiles ? { canonicalFiles } : {}),
        ...(isSharedPrefix && canonicalDiffPath ? { canonicalDiffPath } : {}),
      },
    };
  });

  const nonDryRunActiveNames = activeCollectors
    .filter(({ input }) => !input.dryRun)
    .map(({ label }) => label);
  if (!prefetchedPrStale && nonDryRunActiveNames.length > 0) {
    await startInProgressCheckRunFailOpen(
      config,
      logger,
      opts,
      ctx,
      nonDryRunActiveNames,
      writeSignal,
      signal,
    );
  }
  if (signal.aborted || ctx.terminatedReason !== null) {
    throw abortReasonAsError(signal.reason);
  }

  const watcherPollIntervalMs =
    opts.pollIntervalMs ??
    (config.pollIntervalSeconds !== undefined
      ? config.pollIntervalSeconds * 1_000
      : 15_000);
  if (
    prefetchedPull?.headSha &&
    !prefetchedPrStale &&
    nonDryRunActiveNames.length > 0 &&
    watcherPollIntervalMs > 0 &&
    ctx.terminatedReason === null
  ) {
    const watcher = createPrWatcher({
      octokit: sharedOctokit,
      ref,
      runHeadSha: prefetchedPull.headSha,
      pollIntervalMs: watcherPollIntervalMs,
      ...(opts.pollConfirmDelayMs !== undefined
        ? { confirmDelayMs: opts.pollConfirmDelayMs }
        : {}),
      ...(opts.pollJitterFn ? { jitterFn: opts.pollJitterFn } : {}),
      logger,
      onTerminate: (event) => {
        if (event.reason === "pr-closed") {
          triggerTermination({
            reason: "pr-closed",
            prState: event.prState,
            merged: event.merged,
          });
        } else {
          triggerTermination({
            reason: "head-moved",
            observedHeadSha: event.observedHeadSha,
          });
        }
      },
    });
    ctx.watcher = watcher;
    watcher.start();
  }

  // Shared outcome/flush state across both streaming and batch paths so
  // Class 1 post-supersession summary flushing works uniformly.
  const sharedOutcomeSlots: (ReviewerOutcome | undefined)[] = inputs.map(
    (_, i) => preSkippedOutcomes.get(i),
  );
  const completedPublishedIndices = new Set<number>();
  const summaryFlushedIndices = new Set<number>();
  let progressiveSummaryHasRunning = false;
  const makeSupersededSkippedOutcome = (
    entry: InputEntry,
    reason: SkipReason,
  ): ReviewerOutcome => ({
    name: entry.label,
    ok: true,
    result: {
      inlineCount: 0,
      droppedCount: 0,
      requestedChanges: false,
      summary: `Skipped: PR ${skipReasonText(reason)}.`,
      inline: [],
      overflow: [],
      dropped: [],
      diagnostics: {
        ...SKIP_CLEAN_DIAGNOSTICS,
        mode: (entry.input.agentic ?? true) ? "agentic" : "headless",
      },
      skipped: { reason },
    },
  });
  ctx.snapshotOutcomes = (): ReviewerOutcome[] => {
    const skipReason: SkipReason =
      ctx.terminatedReason === "pr-closed" ? "closed" : "head-moved";
    return inputs.map((entry, idx) => {
      const slot = sharedOutcomeSlots[idx];
      if (slot && (completedPublishedIndices.has(idx) || !slot.ok)) return slot;
      return makeSupersededSkippedOutcome(entry, skipReason);
    });
  };
  let class1Flushed = false;
  ctx.flushClass1Summary = async (): Promise<void> => {
    if (class1Flushed) return;
    if (
      ctx.terminatedReason !== "head-moved" ||
      config.serializedPrLock !== true ||
      writeSignal.aborted
    ) {
      return;
    }
    if (completedPublishedIndices.size === 0 && !progressiveSummaryHasRunning) {
      return;
    }
    const hasUnflushed = [...completedPublishedIndices].some(
      (idx) => !summaryFlushedIndices.has(idx),
    );
    if (!hasUnflushed && !progressiveSummaryHasRunning) return;
    const open = await checkPrOpenFailClosed(
      sharedOctokit,
      ref,
      logger,
      "Class 1 post-supersession summary flush",
    );
    if (!open.open || writeSignal.aborted) {
      logger.warn(
        "Skipping Class 1 summary flush - PR is not open or drain expired",
        { reason: open.open ? "aborted" : open.reason },
      );
      return;
    }
    class1Flushed = true;
    const flushSnapshot = new Set(completedPublishedIndices);
    const class1Outcomes: ReviewerOutcome[] = inputs.map((entry, idx) => {
      const slot = sharedOutcomeSlots[idx];
      if (slot && (flushSnapshot.has(idx) || !slot.ok)) {
        return slot;
      }
      return makeSupersededSkippedOutcome(entry, "head-moved");
    });
    await upsertCombinedSummary(
      sharedOctokit,
      ref,
      renderCombinedSummary(
        class1Outcomes,
        ref,
        config.commentScope ? { scope: config.commentScope } : undefined,
      ),
      {
        signal: writeSignal,
        createdReviewIds: createdRequestChangesReviewIds,
        ...(config.commentScope ? { scope: config.commentScope } : {}),
        admitMutation: async (stage) => {
          if (ctx.terminatedReason !== "head-moved" || writeSignal.aborted) {
            return false;
          }
          if (stage === "cleanup") {
            return false;
          }
          const openNow = await checkPrOpenFailClosed(
            sharedOctokit,
            ref,
            logger,
            "Class 1 post-supersession summary pre-write open check",
          );
          return (
            openNow.open &&
            ctx.terminatedReason === "head-moved" &&
            !writeSignal.aborted
          );
        },
      },
    );
    for (const idx of flushSnapshot) {
      summaryFlushedIndices.add(idx);
    }
    progressiveSummaryHasRunning = false;
    logger.info("Flushed Class 1 post-supersession combined summary", {
      completedReviewers: flushSnapshot.size,
      totalReviewers: inputs.length,
    });
  };

  let outcomes: ReviewerOutcome[];

  if (config.streamingPublication === true && activeCollectors.length >= 2) {
    // Streaming publication mode (formally verified in
    // formal/streaming-publish/Spec.tla): run all active reviewers concurrently
    // and serialize each reviewer's publish step as it finishes. Cross-reviewer
    // dedup runs only against findings already confirmed published, and a
    // reviewer's findings are appended only after publishReviewPullRequest
    // succeeds.
    const outcomeSlots = sharedOutcomeSlots;
    const traceSlots: (ReviewerTrace | undefined)[] = inputs.map(
      () => undefined,
    );
    // A failed shared prefetch lets reviewers observe different PR heads.
    const dedupByHead = new Map<string, DedupState>();
    let publishChain: Promise<void> = Promise.resolve();
    let summaryDirty = false;

    const enqueuePublish = (
      index: number,
      label: string,
      input: RunInput,
      producedOutcome: ProducedOutcome,
    ): Promise<void> => {
      const next = publishChain.then(async () => {
        // Strict Option 1C admission gate: once terminatedReason latches, admit
        // ZERO new createReview / updateReviewComment / thread mutations.
        if (ctx.terminatedReason !== null || writeSignal.aborted) {
          throw abortReasonAsError(
            signal.aborted ? signal.reason : writeSignal.reason,
          );
        }
        let finalOutcome: ReviewerOutcome;
        if (!producedOutcome.ok) {
          finalOutcome = {
            name: producedOutcome.name,
            ok: false,
            error: producedOutcome.error,
            kind: producedOutcome.kind,
            ...rowModelsFromInput(input),
          };
        } else {
          const producedReview = producedOutcome.produced;
          if (producedReview.empty) {
            finalOutcome = {
              name: producedOutcome.name,
              ok: true,
              result: await resultForEmptyProduced(
                sharedOctokit,
                ref,
                producedReview,
                logger,
                label,
              ),
            };
          } else {
            const publishable = await checkPublishableFailOpen(
              sharedOctokit,
              ref,
              producedReview.headSha,
              logger,
              label,
              shouldFailClosedPublishability(config, ctx),
              ctx.terminatedReason,
            );

            if (!publishable.publishable) {
              logger.warn(`[${label}] skipping publish - PR no longer safe`, {
                reason: publishable.reason,
              });
              const result = resultFromProduced(producedReview);
              finalOutcome = {
                name: producedOutcome.name,
                ok: true,
                result: {
                  ...result,
                  skipped: { reason: publishable.reason },
                },
              };
            } else {
              let dedupState = dedupByHead.get(producedReview.headSha);
              if (!dedupState) {
                dedupState = { entries: [], requestedChangesSubmitted: false };
                dedupByHead.set(producedReview.headSha, dedupState);
              }
              const hasDismissableItems =
                producedReview.inline.length > 0 ||
                producedReview.uncertain.length > 0 ||
                producedReview.dropped.length > 0;
              const shouldPrefetchPublishThreads =
                hasDismissableItems &&
                (config.priorComments ?? "resolve") === "resolve" &&
                producedReview.refreshPaths?.size !== 0 &&
                typeof sharedOctokit.graphql === "function" &&
                typeof fetchReviewThreadsSnapshot === "function";
              const readPublishResolved = async (
                snapshot: ReviewThreadsSnapshot | undefined,
                fallback: typeof prefetchedResolved,
              ) =>
                hasDismissableItems &&
                typeof listResolvedLoupeFindings === "function"
                  ? await listResolvedLoupeFindings(
                      sharedOctokit,
                      ref,
                      undefined,
                      {
                        ...(config.commentScope
                          ? { scope: config.commentScope }
                          : {}),
                        matchScopeExactly: true,
                        ...(snapshot ? { prefetchedThreads: snapshot } : {}),
                      },
                    ).catch((err: unknown) => {
                      logger.debug(
                        "Publish-time resolved-thread refresh failed; using initial snapshot",
                        {
                          error:
                            err instanceof Error ? err.message : String(err),
                        },
                      );
                      return fallback;
                    })
                  : fallback;

              let publishReviewThreadsSnapshot = shouldPrefetchPublishThreads
                ? await fetchReviewThreadsSnapshot(sharedOctokit, ref).catch(
                    () => undefined,
                  )
                : undefined;
              const snapshotHasResolved =
                publishReviewThreadsSnapshot?.threads.some(
                  (t) => t?.isResolved === true,
                ) ?? false;
              const snapshotHasOpen =
                publishReviewThreadsSnapshot?.threads.some(
                  (t) => t !== null && !t.isResolved,
                ) ?? false;
              let publishResolved = await readPublishResolved(
                publishReviewThreadsSnapshot,
                prefetchedResolved,
              );
              const refreshCoherentPublishSnapshot =
                async (): Promise<void> => {
                  if (!shouldPrefetchPublishThreads) return;
                  const refreshed = await fetchReviewThreadsSnapshot(
                    sharedOctokit,
                    ref,
                  ).catch(() => undefined);
                  if (!refreshed) {
                    publishReviewThreadsSnapshot = undefined;
                    return;
                  }
                  publishReviewThreadsSnapshot = refreshed;
                  publishResolved = await readPublishResolved(
                    refreshed,
                    publishResolved,
                  );
                };
              // If the initial snapshot contained both resolved threads (which
              // can trigger async collaborator permission lookups) and open
              // threads, refresh BOTH `publishResolved` and
              // `publishReviewThreadsSnapshot` from a single post-lookup
              // snapshot so dismissal filtering and prior-thread reconciliation
              // stay coherent without reposting or overwriting a concurrent
              // `@loupe dismiss`.
              if (snapshotHasResolved && snapshotHasOpen) {
                await refreshCoherentPublishSnapshot();
              }

              const singleReviewerModel =
                producedReview.diagnostics.model &&
                !(
                  producedReview.diagnostics.panelModels &&
                  producedReview.diagnostics.panelModels.length >= 2
                )
                  ? producedReview.diagnostics.model
                  : undefined;
              let inline: readonly Finding[] = producedReview.inline;
              let upgrades: readonly StreamingUpgradeAction[] = [];
              let suppressed = 0;
              const candidateToOriginal = new Map<Finding, Finding>();
              if (
                config.crossReviewerDedup &&
                dedupState.entries.length > 0 &&
                producedReview.inline.length > 0
              ) {
                const dedupCandidates = producedReview.inline.map((f) => {
                  const tagged =
                    !f.model && singleReviewerModel
                      ? { ...f, model: singleReviewerModel }
                      : f;
                  candidateToOriginal.set(tagged, f);
                  return tagged;
                });
                const candidateFingerprints = computeCandidateFingerprints(
                  producedReview,
                  dedupCandidates,
                  input.workdir,
                );
                const plan = planStreamingDedup(
                  dedupCandidates,
                  label,
                  dedupState.entries,
                  undefined,
                  candidateFingerprints.size > 0
                    ? candidateFingerprints
                    : undefined,
                );
                inline = plan.inline.map(
                  (f) => candidateToOriginal.get(f) ?? f,
                );
                upgrades = plan.upgrades;
                suppressed = plan.suppressed;
                logger.info("Cross-reviewer dedupe (streaming)", {
                  reviewer: label,
                  inline: inline.length,
                  upgrades: upgrades.length,
                  suppressed,
                });
              }

              const mutableInline: Finding[] = [...inline];
              const keptInlineSet = new Set(mutableInline);
              const mutableSuppressedFindings: Finding[] =
                producedReview.inline.filter((f) => !keptInlineSet.has(f));
              const restoredUpgradeFindings: Finding[] = [];
              let suppressedCount = suppressed;

              const restoreFailedUpgrade = (
                upgrade: StreamingUpgradeAction,
              ): void => {
                const isSeverityEscalation =
                  upgrade.upgradedToBlocker ||
                  severityRank(upgrade.upgraded.severity) <
                    severityRank(upgrade.existing.finding.severity);
                if (!isSeverityEscalation) return;
                const originalSource = upgrade.sourceFinding
                  ? (candidateToOriginal.get(upgrade.sourceFinding) ??
                    upgrade.sourceFinding)
                  : candidateToOriginal.get(upgrade.upgraded);
                const matchedIdx = mutableSuppressedFindings.findIndex(
                  (f) =>
                    (originalSource !== undefined && f === originalSource) ||
                    (f.path === upgrade.upgraded.path &&
                      f.line === upgrade.upgraded.line &&
                      f.severity === upgrade.upgraded.severity),
                );
                const fallbackFinding =
                  matchedIdx >= 0
                    ? (mutableSuppressedFindings[matchedIdx] ??
                      originalSource ??
                      upgrade.upgraded)
                    : (originalSource ?? upgrade.upgraded);
                if (!mutableInline.includes(fallbackFinding)) {
                  mutableInline.push(fallbackFinding);
                }
                if (!restoredUpgradeFindings.includes(fallbackFinding)) {
                  restoredUpgradeFindings.push(fallbackFinding);
                }
                if (matchedIdx >= 0) {
                  mutableSuppressedFindings.splice(matchedIdx, 1);
                }
                suppressedCount = Math.max(0, suppressedCount - 1);
              };

              const isResolvedMidRun = (
                entry: PublishedFindingRecord,
              ): boolean => {
                if (!publishResolved || publishResolved.length === 0) {
                  return false;
                }
                if (
                  entry.url &&
                  publishResolved.some((r) => r.url === entry.url)
                ) {
                  return true;
                }
                return isDismissedFinding(
                  {
                    ...entry.finding,
                    ...(entry.fingerprint
                      ? { fingerprint: entry.fingerprint }
                      : {}),
                  },
                  publishResolved,
                );
              };

              let anyUpgradedToBlocker = false;
              let anyStreamingUpgradeAttempted = false;
              const upgradedToBlockerOwnerSlots = new Set<number>();
              const knownPaths = [...producedReview.headPaths];
              for (const upgrade of upgrades) {
                if (isResolvedMidRun(upgrade.existing)) {
                  logger.info(
                    "Skipping streaming upgrade for thread resolved mid-run",
                    {
                      reviewer: label,
                      commentId: upgrade.existing.commentId,
                      path: upgrade.upgraded.path,
                    },
                  );
                  continue;
                }
                if (
                  upgrade.existing.commentId === undefined ||
                  typeof sharedOctokit.pulls?.updateReviewComment !== "function"
                ) {
                  restoreFailedUpgrade(upgrade);
                  continue;
                }
                const liveIdx = dedupState.entries.findIndex(
                  (entry) =>
                    entry === upgrade.existing ||
                    (upgrade.existing.commentId !== undefined &&
                      entry.commentId === upgrade.existing.commentId),
                );
                const liveEntry =
                  liveIdx >= 0 ? dedupState.entries[liveIdx] : undefined;
                const upgradeModel =
                  upgrade.upgraded.model ??
                  (upgrade.reviewer === label
                    ? (singleReviewerModel ?? upgrade.existing.finding.model)
                    : upgrade.existing.finding.model);
                const upgradedBody = formatInlineComment(
                  upgrade.upgraded,
                  upgrade.reviewer,
                  makeMarker(
                    liveEntry?.ownerReviewer ?? upgrade.existing.reviewer,
                    producedReview.headSha,
                    config.commentScope,
                  ),
                  {
                    ref,
                    headSha: producedReview.headSha,
                    knownPaths,
                    ...(upgradeModel ? { model: upgradeModel } : {}),
                    ...(upgrade.existing.fingerprint
                      ? {
                          fp: findingFingerprintMarker(
                            upgrade.existing.fingerprint,
                          ),
                        }
                      : {}),
                    ...(upgrade.existing.fid
                      ? { fid: upgrade.existing.fid }
                      : {}),
                    includeAiPrompt: true,
                    formatFixCallout: true,
                  },
                );
                if (ctx.terminatedReason !== null || writeSignal.aborted) {
                  throw abortReasonAsError(
                    signal.aborted ? signal.reason : writeSignal.reason,
                  );
                }
                anyStreamingUpgradeAttempted = true;
                try {
                  await updateReviewComment(
                    sharedOctokit,
                    ref,
                    upgrade.existing.commentId,
                    upgradedBody,
                    writeSignal,
                  );
                  const idx = dedupState.entries.findIndex(
                    (entry) =>
                      entry === upgrade.existing ||
                      (upgrade.existing.commentId !== undefined &&
                        entry.commentId === upgrade.existing.commentId),
                  );
                  const currentEntry =
                    idx >= 0 ? dedupState.entries[idx] : undefined;
                  if (currentEntry) {
                    const updatedFinding =
                      !upgrade.upgraded.model && upgradeModel
                        ? { ...upgrade.upgraded, model: upgradeModel }
                        : upgrade.upgraded;
                    dedupState.entries[idx] = {
                      ...currentEntry,
                      reviewer: upgrade.reviewer,
                      finding: updatedFinding,
                    };
                    const ownerSlot = outcomeSlots[currentEntry.ownerSlotIndex];
                    if (ownerSlot) {
                      outcomeSlots[currentEntry.ownerSlotIndex] =
                        applyUpgradeToReviewerOutcome(
                          ownerSlot,
                          currentEntry.finding,
                          updatedFinding,
                          currentEntry.url,
                        );
                    }
                    if (upgrade.upgradedToBlocker) {
                      upgradedToBlockerOwnerSlots.add(
                        currentEntry.ownerSlotIndex,
                      );
                    }
                  }
                  if (upgrade.upgradedToBlocker) {
                    anyUpgradedToBlocker = true;
                  }
                  logger.info(
                    "Upgraded existing streaming finding comment in place",
                    {
                      reviewer: label,
                      commentId: upgrade.existing.commentId,
                      path: upgrade.upgraded.path,
                      from: upgrade.existing.finding.severity,
                      to: upgrade.upgraded.severity,
                    },
                  );
                } catch (err: unknown) {
                  logger.warn(
                    "Could not upgrade existing streaming finding comment in place; keeping escalated finding inline",
                    {
                      reviewer: label,
                      commentId: upgrade.existing.commentId,
                      error: err instanceof Error ? err.message : String(err),
                    },
                  );
                  restoreFailedUpgrade(upgrade);
                }
              }
              if (anyStreamingUpgradeAttempted) {
                await refreshCoherentPublishSnapshot();
              }

              const ensureUpgradeRequestChanges =
                async (): Promise<boolean> => {
                  if (ctx.terminatedReason !== null || writeSignal.aborted) {
                    return false;
                  }
                  if (
                    !anyUpgradedToBlocker ||
                    dedupState.requestedChangesSubmitted ||
                    typeof sharedOctokit.pulls?.createReview !== "function"
                  ) {
                    return false;
                  }
                  try {
                    const sent = await submitRequestChangesReview(
                      sharedOctokit,
                      ref,
                      producedReview.headSha,
                      makeBlockerUpgradeMarker(
                        config.commentScope,
                        label,
                        producedReview.headSha,
                      ),
                      logger,
                      (reviewId) => {
                        createdRequestChangesReviewIds.push(reviewId);
                      },
                      config.commentScope,
                      writeSignal,
                      () =>
                        ctx.terminatedReason === null && !writeSignal.aborted,
                    );
                    if (sent) {
                      dedupState.requestedChangesSubmitted = true;
                    }
                    return sent;
                  } catch (err: unknown) {
                    logger.warn(
                      "Could not submit REQUEST_CHANGES after in-place blocker upgrade",
                      {
                        reviewer: label,
                        error: err instanceof Error ? err.message : String(err),
                      },
                    );
                    return false;
                  }
                };

              const diagnostics: ReviewDiagnostics = {
                ...producedReview.diagnostics,
                crossReviewerDropped: suppressedCount,
              };
              const result = resultFromProduced(
                producedReview,
                mutableInline,
                diagnostics,
              );
              let publishMeta: PostReviewPublishMeta | undefined;
              const publishInput: RunInput = {
                ...input,
                signal: writeSignal,
                admitMutation: () => ctx.terminatedReason === null,
                prefetchedResolved: publishResolved,
                ...(publishReviewThreadsSnapshot
                  ? { prefetchedReviewThreads: publishReviewThreadsSnapshot }
                  : {}),
                ...(mutableSuppressedFindings.length > 0
                  ? { suppressedFindings: mutableSuppressedFindings }
                  : {}),
                ...(restoredUpgradeFindings.length > 0
                  ? { forcePostFindings: restoredUpgradeFindings }
                  : {}),
                onPublishMeta: (meta) => {
                  publishMeta = meta;
                  if (meta.createdRequestChangesReviewIds) {
                    createdRequestChangesReviewIds.push(
                      ...meta.createdRequestChangesReviewIds,
                    );
                  }
                },
              };

              if (ctx.terminatedReason !== null || writeSignal.aborted) {
                throw abortReasonAsError(
                  signal.aborted ? signal.reason : writeSignal.reason,
                );
              }
              try {
                const summaryBody = await publishReviewPullRequest(
                  publishInput,
                  producedReview,
                  mutableInline,
                  diagnostics,
                );
                // Append ONLY confirmed posted inline findings (post-dismissal
                // and post-comment-cap) after publishReviewPullRequest succeeds
                // so a skipped, failed, dismissed, or overflow finding never
                // suppresses a peer reviewer's inline comment.
                const publishedFallbackModel =
                  diagnostics.model &&
                  !(
                    diagnostics.panelModels &&
                    diagnostics.panelModels.length >= 2
                  )
                    ? diagnostics.model
                    : undefined;
                if (publishMeta) {
                  const missingFpFindings = publishMeta.postedComments
                    .filter((posted) => posted.fingerprint === undefined)
                    .map((posted) => posted.finding);
                  const fallbackFps = computeCandidateFingerprints(
                    producedReview,
                    missingFpFindings,
                    input.workdir,
                  );
                  for (const posted of publishMeta.postedComments) {
                    const storedFinding =
                      !posted.finding.model && publishedFallbackModel
                        ? { ...posted.finding, model: publishedFallbackModel }
                        : posted.finding;
                    const fingerprint =
                      posted.fingerprint ?? fallbackFps.get(posted.finding);
                    dedupState.entries.push({
                      reviewer: label,
                      ownerReviewer: label,
                      ownerSlotIndex: index,
                      finding: storedFinding,
                      ...(posted.commentId !== undefined
                        ? { commentId: posted.commentId }
                        : {}),
                      ...(posted.url !== undefined ? { url: posted.url } : {}),
                      ...(fingerprint !== undefined ? { fingerprint } : {}),
                      ...(posted.fid !== undefined ? { fid: posted.fid } : {}),
                    });
                  }
                  if (publishMeta.requestedChanges) {
                    dedupState.requestedChangesSubmitted = true;
                  }
                } else {
                  const resolvedForFilter = publishResolved;
                  const afterDismissal =
                    resolvedForFilter && resolvedForFilter.length > 0
                      ? mutableInline.filter(
                          (f) => !isDismissedFinding(f, resolvedForFilter),
                        )
                      : mutableInline;
                  const postedInline = resultFromProduced(
                    producedReview,
                    afterDismissal,
                    diagnostics,
                  ).inline;
                  const fallbackFps = computeCandidateFingerprints(
                    producedReview,
                    postedInline,
                    input.workdir,
                  );
                  for (const finding of postedInline) {
                    const storedFinding =
                      !finding.model && publishedFallbackModel
                        ? { ...finding, model: publishedFallbackModel }
                        : finding;
                    const fingerprint = fallbackFps.get(finding);
                    dedupState.entries.push({
                      reviewer: label,
                      ownerReviewer: label,
                      ownerSlotIndex: index,
                      finding: storedFinding,
                      ...(fingerprint !== undefined ? { fingerprint } : {}),
                    });
                  }
                  if (result.requestedChanges) {
                    dedupState.requestedChangesSubmitted = true;
                  }
                }

                // Editing an existing COMMENT review comment cannot upgrade the
                // GitHub review event to REQUEST_CHANGES. Submit a body-only
                // REQUEST_CHANGES review if an in-place upgrade raised severity
                // to blocker and no REQUEST_CHANGES was submitted yet for this head.
                const requestChangesFromUpgrade =
                  await ensureUpgradeRequestChanges();
                if (
                  requestChangesFromUpgrade ||
                  Boolean(publishMeta?.requestedChanges) ||
                  dedupState.requestedChangesSubmitted
                ) {
                  for (const slotIdx of upgradedToBlockerOwnerSlots) {
                    const owner = outcomeSlots[slotIdx];
                    if (owner)
                      outcomeSlots[slotIdx] =
                        markOutcomeRequestedChanges(owner);
                  }
                }

                const reconciledResult = reconcileResultWithPublishMeta(
                  result,
                  publishMeta,
                  requestChangesFromUpgrade,
                );
                logger.info(`[${label}] ${formatResult(reconciledResult)}`);
                finalOutcome = {
                  name: producedOutcome.name,
                  ok: true,
                  result: {
                    ...reconciledResult,
                    summaryBody,
                    reviewedHeadSha: producedReview.headSha,
                  },
                };
                completedPublishedIndices.add(index);
              } catch (err: unknown) {
                writeSignal.throwIfAborted();
                if (ctx.terminatedReason !== null && isAbortError(err)) {
                  throw err;
                }
                if (publishMeta) {
                  const publishedFallbackModel =
                    diagnostics.model &&
                    !(
                      diagnostics.panelModels &&
                      diagnostics.panelModels.length >= 2
                    )
                      ? diagnostics.model
                      : undefined;
                  const missingFpFindings = publishMeta.postedComments
                    .filter((posted) => posted.fingerprint === undefined)
                    .map((posted) => posted.finding);
                  const fallbackFps = computeCandidateFingerprints(
                    producedReview,
                    missingFpFindings,
                    input.workdir,
                  );
                  for (const posted of publishMeta.postedComments) {
                    const storedFinding =
                      !posted.finding.model && publishedFallbackModel
                        ? { ...posted.finding, model: publishedFallbackModel }
                        : posted.finding;
                    const fingerprint =
                      posted.fingerprint ?? fallbackFps.get(posted.finding);
                    dedupState.entries.push({
                      reviewer: label,
                      ownerReviewer: label,
                      ownerSlotIndex: index,
                      finding: storedFinding,
                      ...(posted.commentId !== undefined
                        ? { commentId: posted.commentId }
                        : {}),
                      ...(posted.url !== undefined ? { url: posted.url } : {}),
                      ...(fingerprint !== undefined ? { fingerprint } : {}),
                      ...(posted.fid !== undefined ? { fid: posted.fid } : {}),
                    });
                  }
                  if (publishMeta.requestedChanges) {
                    dedupState.requestedChangesSubmitted = true;
                  }
                }
                // If an earlier in-place comment edit already upgraded a peer
                // thread to blocker, still submit REQUEST_CHANGES even though
                // this reviewer's own publish threw.
                const requestChangesFromUpgrade =
                  await ensureUpgradeRequestChanges();
                if (
                  requestChangesFromUpgrade ||
                  dedupState.requestedChangesSubmitted
                ) {
                  for (const slotIdx of upgradedToBlockerOwnerSlots) {
                    const owner = outcomeSlots[slotIdx];
                    if (owner)
                      outcomeSlots[slotIdx] =
                        markOutcomeRequestedChanges(owner);
                  }
                }
                const reason = err instanceof Error ? err.message : String(err);
                logger.error(`[${label}] review post failed`, {
                  error: reason,
                });
                finalOutcome = {
                  name: producedOutcome.name,
                  ok: false,
                  error: reason,
                  kind: err instanceof HarnessError ? err.kind : undefined,
                  ...rowModelsFromInput(input),
                  ...publishedBeforeFailure(publishMeta),
                };
                if (requestChangesFromUpgrade) {
                  finalOutcome = markOutcomeRequestedChanges(
                    finalOutcome,
                    true,
                  );
                }
              }
            }
          }
        }

        outcomeSlots[index] = finalOutcome;

        // Eagerly upsert progressive combined summary immediately after each
        // completed reviewer finishes postReview + thread reconcile while H1
        // is live (shrinking the watermark-loss window to ~300ms). Empty/not-run/
        // skipped stubs fold into the next active reviewer's summary or the
        // final combined summary instead of firing redundant summary upserts.
        const isRealOutcome = (o: ReviewerOutcome): boolean =>
          !o.ok ||
          (o.result.skipped === undefined &&
            (!isNotRunSummary(o.result.summary) ||
              Boolean(o.result.summaryBody)));
        summaryDirty ||= isRealOutcome(finalOutcome);
        if (
          summaryDirty &&
          ctx.terminatedReason === null &&
          !writeSignal.aborted &&
          outcomeSlots.includes(undefined)
        ) {
          summaryDirty = false;
          const progressiveAnchors = summaryAnchorShas(
            outcomeSlots,
            prefetchedPull?.headSha,
          );
          const fresh = await checkSummaryFreshness(
            sharedOctokit,
            ref,
            logger,
            `progressive summary (${label})`,
            progressiveAnchors,
            shouldFailClosedPublishability(config, ctx),
            ctx.terminatedReason,
          );
          if (!fresh.fresh) {
            logger.warn("Skipping progressive combined summary - stale run", {
              reviewer: label,
              reason: fresh.reason,
            });
          } else if (ctx.terminatedReason === null && !writeSignal.aborted) {
            const flushedSnapshot = new Set(completedPublishedIndices);
            let progressiveRejectedReason: string | undefined;
            try {
              const progressiveOpts = {
                signal: writeSignal,
                admitMutation: async (stage?: "summary" | "cleanup") => {
                  if (ctx.terminatedReason !== null || writeSignal.aborted) {
                    return false;
                  }
                  if (stage === "cleanup") return true;
                  const stillFresh = await checkSummaryFreshness(
                    sharedOctokit,
                    ref,
                    logger,
                    `progressive summary pre-write (${label})`,
                    progressiveAnchors,
                    shouldFailClosedPublishability(config, ctx),
                    ctx.terminatedReason,
                  );
                  if (!stillFresh.fresh) {
                    progressiveRejectedReason = stillFresh.reason;
                    return false;
                  }
                  return ctx.terminatedReason === null && !writeSignal.aborted;
                },
                ...(createdRequestChangesReviewIds.length > 0
                  ? { createdReviewIds: createdRequestChangesReviewIds }
                  : {}),
                ...(config.commentScope ? { scope: config.commentScope } : {}),
              };
              await upsertCombinedSummary(
                sharedOctokit,
                ref,
                renderProgressiveCombinedSummary(
                  inputs,
                  outcomeSlots,
                  ref,
                  config.commentScope
                    ? { scope: config.commentScope }
                    : undefined,
                ),
                progressiveOpts,
              );
              for (const idx of flushedSnapshot) {
                summaryFlushedIndices.add(idx);
              }
              progressiveSummaryHasRunning = true;
            } catch (err: unknown) {
              writeSignal.throwIfAborted();
              if (progressiveRejectedReason) {
                logger.warn(
                  "Skipping progressive combined summary - PR moved during discovery",
                  { reviewer: label, reason: progressiveRejectedReason },
                );
              } else {
                logger.warn("Progressive combined summary upsert failed", {
                  reviewer: label,
                  error: err instanceof Error ? err.message : String(err),
                });
              }
            }
          }
        }
      });
      publishChain = next.catch(() => {});
      return trackWrite(next);
    };

    try {
      await Promise.all(
        scheduledCollectors.map(({ index, label, input, collector }) =>
          produceOne(
            config,
            input,
            sharedOctokit,
            label,
            logger,
            collector.emit,
            () => ctx.terminatedReason !== null,
          )
            .finally(() => {
              if (input.prewarmParticipantId) {
                prewarmCoordinator?.leave(input.prewarmParticipantId);
              }
            })
            .then((producedOutcome) => {
              traceSlots[index] = collector.read();
              return enqueuePublish(index, label, input, producedOutcome);
            }),
        ),
      );
    } finally {
      runCache?.dispose?.();
      if (mismatchWorkdir) {
        rmSync(mismatchWorkdir, { recursive: true, force: true });
      }
    }

    const traces = traceSlots.filter(
      (t): t is ReviewerTrace => t !== undefined,
    );
    try {
      writeReviewsTraceToSummary(traces);
    } catch (err) {
      logger.warn("Could not write the review traces to the step summary", {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    outcomes = inputs.map((entry, i) => {
      const slot = outcomeSlots[i];
      if (!slot) {
        return {
          name: entry.label,
          ok: false as const,
          error: "Reviewer completed without an outcome",
          ...rowModelsFromInput(entry.input),
        };
      }
      return slot;
    });
  } else {
    // PHASE 1 - produce. All active reviewers run concurrently. Each writes only
    // into its own collector array, so there is no shared mutable buffer to race
    // on. Wait for every outcome (success or failure) before deduping or posting:
    // the trace must reflect the whole run, including reviewers that errored
    // mid-stream.
    const produced: {
      index: number;
      label: string;
      input: RunInput;
      outcome: ProducedOutcome;
      readTrace: () => ReviewerTrace;
    }[] = [];
    let settled: {
      index: number;
      label: string;
      input: RunInput;
      outcome: ProducedOutcome;
      readTrace: () => ReviewerTrace;
    }[];
    try {
      settled = await Promise.all(
        scheduledCollectors.map(({ index, label, input, collector }) =>
          produceOne(
            config,
            input,
            sharedOctokit,
            label,
            logger,
            collector.emit,
            () => ctx.terminatedReason !== null,
          )
            .finally(() => {
              if (input.prewarmParticipantId) {
                prewarmCoordinator?.leave(input.prewarmParticipantId);
              }
            })
            .then((outcome) => ({
              index,
              label,
              input,
              outcome,
              readTrace: collector.read,
            })),
        ),
      );
    } finally {
      runCache?.dispose?.();
      if (mismatchWorkdir) {
        rmSync(mismatchWorkdir, { recursive: true, force: true });
      }
    }
    for (const s of settled) produced.push(s);
    if (signal.aborted) {
      throw abortReasonAsError(signal.reason);
    }
    const traces = produced.map((r) => r.readTrace());

    // Offline, no model calls: append the captured transcripts to the step
    // summary after outcomes have completed. No-op unless GITHUB_STEP_SUMMARY is
    // set (e.g. local runs can point it at a scratch file).
    try {
      writeReviewsTraceToSummary(traces);
    } catch (err) {
      logger.warn("Could not write the review traces to the step summary", {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    // PHASE 2 & 3 - gate publishability once per distinct reviewed headSha
    // across all active (non-empty) reviewers before deduping/posting (proven
    // in formal/review-publish/Spec.tla: per-reviewer checks allow a push
    // between reviewer A and B to skip A's deduped winner while B posts without
    // the finding). Also refresh resolved threads once when any reviewer has
    // inline findings so mid-run human resolutions are suppressed cleanly.
    const okProduced = produced.filter(
      (
        p,
      ): p is typeof p & { outcome: { ok: true; produced: ProducedReview } } =>
        p.outcome.ok,
    );
    const activeProduced = okProduced.filter((p) => !p.outcome.produced.empty);

    const publishableBySha = new Map<
      string,
      Promise<
        | { readonly publishable: true }
        | { readonly publishable: false; readonly reason: SkipReason }
      >
    >();
    for (const p of activeProduced) {
      const sha = p.outcome.produced.headSha;
      if (!publishableBySha.has(sha)) {
        publishableBySha.set(
          sha,
          checkPublishableFailOpen(
            sharedOctokit,
            ref,
            sha,
            logger,
            `batch head ${sha.slice(0, 7)}`,
            shouldFailClosedPublishability(config, ctx),
            ctx.terminatedReason,
          ),
        );
      }
    }
    const anyHasDismissable = activeProduced.some(
      (p) =>
        p.outcome.produced.inline.length > 0 ||
        p.outcome.produced.uncertain.length > 0 ||
        p.outcome.produced.dropped.length > 0,
    );
    const refreshResolvedPromise = anyHasDismissable
      ? listResolvedLoupeFindings(sharedOctokit, ref, undefined, {
          ...(config.commentScope ? { scope: config.commentScope } : {}),
          matchScopeExactly: true,
        }).catch((err: unknown) => {
          logger.debug(
            "Publish-time resolved-thread refresh failed; using initial snapshot",
            {
              error: err instanceof Error ? err.message : String(err),
            },
          );
          return prefetchedResolved;
        })
      : Promise.resolve(prefetchedResolved);

    const publishVerdicts = new Map<
      string,
      | { readonly publishable: true }
      | { readonly publishable: false; readonly reason: SkipReason }
    >();
    const [, publishResolved] = await Promise.all([
      Promise.all(
        [...publishableBySha.entries()].map(async ([sha, promise]) => {
          publishVerdicts.set(sha, await promise);
        }),
      ),
      refreshResolvedPromise,
    ]);
    signal.throwIfAborted();

    const activeOutcomes: { index: number; outcome: ReviewerOutcome }[] = [];
    const publishableActive: typeof activeProduced = [];
    for (const p of produced) {
      if (!p.outcome.ok) {
        activeOutcomes.push({
          index: p.index,
          outcome: {
            name: p.outcome.name,
            ok: false,
            error: p.outcome.error,
            kind: p.outcome.kind,
            ...rowModelsFromInput(p.input),
          },
        });
        continue;
      }
      const producedReview = p.outcome.produced;
      if (producedReview.empty) {
        activeOutcomes.push({
          index: p.index,
          outcome: {
            name: p.outcome.name,
            ok: true,
            result: await resultForEmptyProduced(
              sharedOctokit,
              ref,
              producedReview,
              logger,
              p.label,
            ),
          },
        });
        continue;
      }
      const publishable =
        publishVerdicts.get(producedReview.headSha) ??
        (await checkPublishableFailOpen(
          sharedOctokit,
          ref,
          producedReview.headSha,
          logger,
          p.label,
          shouldFailClosedPublishability(config, ctx),
          ctx.terminatedReason,
        ));
      if (!publishable.publishable) {
        logger.warn(`[${p.label}] skipping publish - PR no longer safe`, {
          reason: publishable.reason,
        });
        const skippedResult = resultFromProduced(producedReview);
        activeOutcomes.push({
          index: p.index,
          outcome: {
            name: p.outcome.name,
            ok: true,
            result: {
              ...skippedResult,
              skipped: { reason: publishable.reason },
            },
          },
        });
        continue;
      }
      publishableActive.push(p as (typeof activeProduced)[number]);
    }

    const publishOneBatch = async (
      p: (typeof activeProduced)[number],
      inline: readonly Finding[],
      suppressed: number,
      forcePostFindings?: readonly Finding[],
    ): Promise<{
      readonly index: number;
      readonly outcome: ReviewerOutcome;
      readonly confirmedPosted: readonly Finding[];
      readonly publishMeta?: PostReviewPublishMeta;
    }> => {
      const producedReview = p.outcome.produced;
      const keptInlineSet = new Set(inline);
      const suppressedFindings = producedReview.inline.filter(
        (f) => !keptInlineSet.has(f),
      );
      const diagnostics: ReviewDiagnostics = {
        ...producedReview.diagnostics,
        crossReviewerDropped: suppressed,
      };
      const result = resultFromProduced(producedReview, inline, diagnostics);
      let publishMeta: PostReviewPublishMeta | undefined;
      const publishInput: RunInput = {
        ...p.input,
        signal: writeSignal,
        admitMutation: () => ctx.terminatedReason === null,
        prefetchedResolved: publishResolved,
        ...(suppressedFindings.length > 0 ? { suppressedFindings } : {}),
        ...(forcePostFindings && forcePostFindings.length > 0
          ? { forcePostFindings }
          : {}),
        onPublishMeta: (meta) => {
          publishMeta = meta;
          if (meta.createdRequestChangesReviewIds) {
            createdRequestChangesReviewIds.push(
              ...meta.createdRequestChangesReviewIds,
            );
          }
        },
      };
      if (ctx.terminatedReason !== null || writeSignal.aborted) {
        throw abortReasonAsError(
          signal.aborted ? signal.reason : writeSignal.reason,
        );
      }
      const inFlight = (async () => {
        try {
          const summaryBody = await publishReviewPullRequest(
            publishInput,
            producedReview,
            inline,
            diagnostics,
          );
          const reconciledResult = reconcileResultWithPublishMeta(
            result,
            publishMeta,
          );
          const confirmedPosted = publishMeta
            ? publishMeta.postedComments.map((c) => c.finding)
            : publishResolved && publishResolved.length > 0
              ? inline.filter((f) => !isDismissedFinding(f, publishResolved))
              : inline;
          logger.info(`[${p.label}] ${formatResult(reconciledResult)}`);
          const publishedOutcome: ReviewerOutcome = {
            name: p.outcome.name,
            ok: true as const,
            result: {
              ...reconciledResult,
              summaryBody,
              reviewedHeadSha: producedReview.headSha,
            },
          };
          sharedOutcomeSlots[p.index] = publishedOutcome;
          completedPublishedIndices.add(p.index);
          return {
            index: p.index,
            outcome: publishedOutcome,
            confirmedPosted,
            ...(publishMeta ? { publishMeta } : {}),
          };
        } catch (err: unknown) {
          writeSignal.throwIfAborted();
          if (ctx.terminatedReason !== null && isAbortError(err)) {
            throw err;
          }
          // Publishing failed after a successful produce. Report it as a failed
          // outcome so the combined summary surfaces it, without re-running the
          // reviewer (the model calls already succeeded).
          const reason = err instanceof Error ? err.message : String(err);
          logger.error(`[${p.label}] review post failed`, {
            error: reason,
          });
          const failedOutcome: ReviewerOutcome = {
            name: p.outcome.name,
            ok: false as const,
            error: reason,
            kind: err instanceof HarnessError ? err.kind : undefined,
            ...rowModelsFromInput(p.input),
            ...publishedBeforeFailure(publishMeta),
          };
          sharedOutcomeSlots[p.index] = failedOutcome;
          return {
            index: p.index,
            outcome: failedOutcome,
            confirmedPosted: publishMeta
              ? publishMeta.postedComments.map((c) => c.finding)
              : [],
            ...(publishMeta ? { publishMeta } : {}),
          };
        }
      })();
      return await trackWrite(inFlight);
    };

    if (config.crossReviewerDedup && publishableActive.length >= 2) {
      // Publish in dedup-safe waves: reviewers with zero suppressed findings
      // (dedup winners and disjoint reviewers) publish first in parallel. When
      // reviewers have mutual/cyclic dedup dependencies (no reviewer has 0
      // peer-suppressed findings), publish one reviewer with its post-confirmed
      // findings unsuppressed against unconfirmed peers so a later peer's
      // publish failure can never silently lose findings; the later peer then
      // suppresses duplicates or upgrades severities in place.
      const remaining = [...publishableActive];
      const batchOutcomeSlots = new Map<number, ReviewerOutcome>();
      const batchDedupState: DedupState = {
        entries: [],
        requestedChangesSubmitted: false,
      };
      let loggedInitialDedup = false;

      const isBatchResolvedMidRun = (
        entry: PublishedFindingRecord,
      ): boolean => {
        if (!publishResolved || publishResolved.length === 0) return false;
        if (entry.url && publishResolved.some((r) => r.url === entry.url)) {
          return true;
        }
        return isDismissedFinding(
          {
            ...entry.finding,
            ...(entry.fingerprint ? { fingerprint: entry.fingerprint } : {}),
          },
          publishResolved,
        );
      };

      const recordBatchPublished = (
        entry: (typeof activeProduced)[number],
        res: Awaited<ReturnType<typeof publishOneBatch>>,
      ): void => {
        if (!res.outcome.ok && !res.publishMeta) return;
        const producedReview = entry.outcome.produced;
        const publishedFallbackModel =
          producedReview.diagnostics.model &&
          !(
            producedReview.diagnostics.panelModels &&
            producedReview.diagnostics.panelModels.length >= 2
          )
            ? producedReview.diagnostics.model
            : undefined;
        if (res.publishMeta) {
          const missingFpFindings = res.publishMeta.postedComments
            .filter((posted) => posted.fingerprint === undefined)
            .map((posted) => posted.finding);
          const fallbackFps = computeCandidateFingerprints(
            producedReview,
            missingFpFindings,
            entry.input.workdir,
          );
          for (const posted of res.publishMeta.postedComments) {
            const storedFinding =
              !posted.finding.model && publishedFallbackModel
                ? { ...posted.finding, model: publishedFallbackModel }
                : posted.finding;
            const fp = posted.fingerprint ?? fallbackFps.get(posted.finding);
            batchDedupState.entries.push({
              reviewer: entry.label,
              ownerReviewer: entry.label,
              ownerSlotIndex: entry.index,
              finding: storedFinding,
              ...(posted.commentId !== undefined
                ? { commentId: posted.commentId }
                : {}),
              ...(posted.url !== undefined ? { url: posted.url } : {}),
              ...(fp !== undefined ? { fingerprint: fp } : {}),
              ...(posted.fid !== undefined ? { fid: posted.fid } : {}),
            });
          }
          if (res.publishMeta.requestedChanges) {
            batchDedupState.requestedChangesSubmitted = true;
          }
        } else if (res.outcome.ok) {
          const postedFps = computeCandidateFingerprints(
            producedReview,
            res.confirmedPosted,
            entry.input.workdir,
          );
          for (const finding of res.confirmedPosted) {
            const storedFinding =
              !finding.model && publishedFallbackModel
                ? { ...finding, model: publishedFallbackModel }
                : finding;
            const fp = postedFps.get(finding);
            batchDedupState.entries.push({
              reviewer: entry.label,
              ownerReviewer: entry.label,
              ownerSlotIndex: entry.index,
              finding: storedFinding,
              ...(fp !== undefined ? { fingerprint: fp } : {}),
            });
          }
          if (res.outcome.result.requestedChanges) {
            batchDedupState.requestedChangesSubmitted = true;
          }
        }
      };

      while (remaining.length > 0) {
        const afterPublished = new Map<
          string,
          {
            readonly inline: readonly Finding[];
            readonly upgrades: readonly StreamingUpgradeAction[];
            readonly suppressed: number;
            readonly suppressedCandidates: readonly Finding[];
            readonly candidateFingerprints: ReadonlyMap<Finding, string>;
            readonly candidateToOriginal: ReadonlyMap<Finding, Finding>;
          }
        >();
        for (const p of remaining) {
          const producedReview = p.outcome.produced;
          const singleReviewerModel =
            producedReview.diagnostics.model &&
            !(
              producedReview.diagnostics.panelModels &&
              producedReview.diagnostics.panelModels.length >= 2
            )
              ? producedReview.diagnostics.model
              : undefined;
          const candidateToOriginal = new Map<Finding, Finding>();
          if (
            batchDedupState.entries.length > 0 &&
            producedReview.inline.length > 0
          ) {
            const dedupCandidates = producedReview.inline.map((f) => {
              const tagged =
                !f.model && singleReviewerModel
                  ? { ...f, model: singleReviewerModel }
                  : f;
              candidateToOriginal.set(tagged, f);
              return tagged;
            });
            const candidateFingerprints = computeCandidateFingerprints(
              producedReview,
              dedupCandidates,
              p.input.workdir,
            );
            const plan = planStreamingDedup(
              dedupCandidates,
              p.label,
              batchDedupState.entries,
              undefined,
              candidateFingerprints.size > 0
                ? candidateFingerprints
                : undefined,
            );
            const planInlineSet = new Set(plan.inline);
            const suppressedCandidates = dedupCandidates.filter(
              (c) => !planInlineSet.has(c),
            );
            afterPublished.set(p.label, {
              inline: plan.inline.map((f) => candidateToOriginal.get(f) ?? f),
              upgrades: plan.upgrades,
              suppressed: plan.suppressed,
              suppressedCandidates,
              candidateFingerprints,
              candidateToOriginal,
            });
          } else {
            afterPublished.set(p.label, {
              inline: producedReview.inline,
              upgrades: [],
              suppressed: 0,
              suppressedCandidates: [],
              candidateFingerprints: new Map<Finding, string>(),
              candidateToOriginal,
            });
          }
        }

        const waveDeduped =
          remaining.length >= 2
            ? dedupeFindings(
                remaining.map((p) => ({
                  reviewer: p.label,
                  findings: [
                    ...(afterPublished.get(p.label)?.inline ??
                      p.outcome.produced.inline),
                  ],
                })) as ReviewerFindings[],
              )
            : undefined;

        const planByReviewer = new Map<
          string,
          {
            readonly inline: readonly Finding[];
            readonly upgrades: readonly StreamingUpgradeAction[];
            readonly suppressed: number;
            readonly peerSuppressed: number;
            readonly candidateToOriginal: ReadonlyMap<Finding, Finding>;
          }
        >();
        for (const p of remaining) {
          const prior = afterPublished.get(p.label) ?? {
            inline: p.outcome.produced.inline,
            upgrades: [],
            suppressed: 0,
            candidateToOriginal: new Map<Finding, Finding>(),
          };
          const peerEntry = waveDeduped?.find((d) => d.reviewer === p.label);
          planByReviewer.set(p.label, {
            inline: peerEntry ? peerEntry.inline : prior.inline,
            upgrades: prior.upgrades,
            suppressed: prior.suppressed + (peerEntry?.suppressed ?? 0),
            peerSuppressed: peerEntry?.suppressed ?? 0,
            candidateToOriginal: prior.candidateToOriginal,
          });
        }

        if (!loggedInitialDedup && waveDeduped) {
          loggedInitialDedup = true;
          logger.info("Cross-reviewer dedupe", {
            reviewers: waveDeduped.map((d) => ({
              reviewer: d.reviewer,
              inline: d.inline.length,
              suppressed: d.suppressed,
            })),
          });
        }

        const independent = remaining.filter(
          (p) => (planByReviewer.get(p.label)?.peerSuppressed ?? 0) === 0,
        );
        const firstRemaining = remaining[0];
        if (!firstRemaining) break;
        const cyclicFallback = independent.length === 0;
        const wave = cyclicFallback ? [firstRemaining] : independent;

        const executeBatchEntry = async (
          p: (typeof activeProduced)[number],
        ): Promise<void> => {
          const producedReview = p.outcome.produced;
          const priorPlan = afterPublished.get(p.label);
          const fullPlan = planByReviewer.get(p.label);
          // In a cyclic dependency where no peer has 0 suppressed findings,
          // publish this wave's chosen reviewer without suppressing against
          // unconfirmed peers so a later peer's publish failure cannot lose
          // findings; the later peer will suppress or upgrade in place.
          const baseInline = cyclicFallback
            ? (priorPlan?.inline ?? producedReview.inline)
            : (fullPlan?.inline ?? producedReview.inline);
          const baseSuppressed = cyclicFallback
            ? (priorPlan?.suppressed ?? 0)
            : (fullPlan?.suppressed ?? 0);
          const suppressedCandidates = priorPlan?.suppressedCandidates ?? [];
          const candidateFingerprints =
            priorPlan?.candidateFingerprints ?? new Map<Finding, string>();
          // Re-plan upgrades against live batchDedupState right before applying
          // so an earlier reviewer's in-place upgrade in the same serial wave
          // is never overwritten by a stale pre-wave snapshot.
          const upgrades =
            suppressedCandidates.length > 0 &&
            batchDedupState.entries.length > 0
              ? planStreamingDedup(
                  suppressedCandidates,
                  p.label,
                  batchDedupState.entries,
                  undefined,
                  candidateFingerprints.size > 0
                    ? candidateFingerprints
                    : undefined,
                ).upgrades
              : (priorPlan?.upgrades ?? []);
          const candidateToOriginal =
            priorPlan?.candidateToOriginal ?? new Map<Finding, Finding>();

          const mutableInline: Finding[] = [...baseInline];
          const restoredUpgradeFindings: Finding[] = [];
          let suppressedCount = baseSuppressed;
          const singleReviewerModel =
            producedReview.diagnostics.model &&
            !(
              producedReview.diagnostics.panelModels &&
              producedReview.diagnostics.panelModels.length >= 2
            )
              ? producedReview.diagnostics.model
              : undefined;

          const restoreBatchFailedUpgrade = (
            upgrade: StreamingUpgradeAction,
          ): void => {
            const isSeverityEscalation =
              upgrade.upgradedToBlocker ||
              severityRank(upgrade.upgraded.severity) <
                severityRank(upgrade.existing.finding.severity);
            if (!isSeverityEscalation) return;
            const fallbackFinding =
              (upgrade.sourceFinding
                ? candidateToOriginal.get(upgrade.sourceFinding)
                : undefined) ??
              candidateToOriginal.get(upgrade.upgraded) ??
              upgrade.sourceFinding ??
              upgrade.upgraded;
            if (!mutableInline.includes(fallbackFinding)) {
              mutableInline.push(fallbackFinding);
            }
            if (!restoredUpgradeFindings.includes(fallbackFinding)) {
              restoredUpgradeFindings.push(fallbackFinding);
            }
            suppressedCount = Math.max(0, suppressedCount - 1);
          };

          let anyUpgradedToBlocker = false;
          const upgradedToBlockerOwnerSlots = new Set<number>();
          const knownPaths = [...producedReview.headPaths];

          for (const upgrade of upgrades) {
            if (isBatchResolvedMidRun(upgrade.existing)) {
              logger.info(
                "Skipping batch upgrade for thread resolved mid-run",
                {
                  reviewer: p.label,
                  commentId: upgrade.existing.commentId,
                  path: upgrade.upgraded.path,
                },
              );
              continue;
            }
            if (
              upgrade.existing.commentId === undefined ||
              typeof sharedOctokit.pulls?.updateReviewComment !== "function"
            ) {
              restoreBatchFailedUpgrade(upgrade);
              continue;
            }
            const liveIdx = batchDedupState.entries.findIndex(
              (entry) =>
                entry === upgrade.existing ||
                (upgrade.existing.commentId !== undefined &&
                  entry.commentId === upgrade.existing.commentId),
            );
            const liveEntry =
              liveIdx >= 0 ? batchDedupState.entries[liveIdx] : undefined;
            if (
              liveEntry &&
              severityRank(upgrade.upgraded.severity) >
                severityRank(liveEntry.finding.severity)
            ) {
              logger.warn(
                "Skipping stale batch upgrade that would lower finding severity",
                {
                  reviewer: p.label,
                  commentId: upgrade.existing.commentId,
                  currentSeverity: liveEntry.finding.severity,
                  candidateSeverity: upgrade.upgraded.severity,
                },
              );
              continue;
            }
            const upgradeModel =
              upgrade.upgraded.model ??
              (upgrade.reviewer === p.label
                ? (singleReviewerModel ?? upgrade.existing.finding.model)
                : upgrade.existing.finding.model);
            const upgradedBody = formatInlineComment(
              upgrade.upgraded,
              upgrade.reviewer,
              makeMarker(
                liveEntry?.ownerReviewer ?? upgrade.existing.reviewer,
                producedReview.headSha,
                config.commentScope,
              ),
              {
                ref,
                headSha: producedReview.headSha,
                knownPaths,
                ...(upgradeModel ? { model: upgradeModel } : {}),
                ...(upgrade.existing.fingerprint
                  ? {
                      fp: findingFingerprintMarker(
                        upgrade.existing.fingerprint,
                      ),
                    }
                  : {}),
                ...(upgrade.existing.fid ? { fid: upgrade.existing.fid } : {}),
                includeAiPrompt: true,
                formatFixCallout: true,
              },
            );
            if (ctx.terminatedReason !== null || writeSignal.aborted) {
              throw abortReasonAsError(
                signal.aborted ? signal.reason : writeSignal.reason,
              );
            }
            try {
              await trackWrite(
                updateReviewComment(
                  sharedOctokit,
                  ref,
                  upgrade.existing.commentId,
                  upgradedBody,
                  writeSignal,
                ),
              );
              const idx = batchDedupState.entries.findIndex(
                (entry) =>
                  entry === upgrade.existing ||
                  (upgrade.existing.commentId !== undefined &&
                    entry.commentId === upgrade.existing.commentId),
              );
              const currentEntry =
                idx >= 0 ? batchDedupState.entries[idx] : undefined;
              if (currentEntry) {
                const updatedFinding =
                  !upgrade.upgraded.model && upgradeModel
                    ? { ...upgrade.upgraded, model: upgradeModel }
                    : upgrade.upgraded;
                batchDedupState.entries[idx] = {
                  ...currentEntry,
                  reviewer: upgrade.reviewer,
                  finding: updatedFinding,
                };
                const ownerSlot = batchOutcomeSlots.get(
                  currentEntry.ownerSlotIndex,
                );
                if (ownerSlot) {
                  const upgradedOwner = applyUpgradeToReviewerOutcome(
                    ownerSlot,
                    currentEntry.finding,
                    updatedFinding,
                    currentEntry.url,
                  );
                  batchOutcomeSlots.set(
                    currentEntry.ownerSlotIndex,
                    upgradedOwner,
                  );
                  sharedOutcomeSlots[currentEntry.ownerSlotIndex] =
                    upgradedOwner;
                }
                if (upgrade.upgradedToBlocker) {
                  upgradedToBlockerOwnerSlots.add(currentEntry.ownerSlotIndex);
                }
              }
              if (upgrade.upgradedToBlocker) {
                anyUpgradedToBlocker = true;
              }
            } catch (err: unknown) {
              logger.warn(
                "Could not upgrade existing batch finding comment in place; keeping escalated finding inline",
                {
                  reviewer: p.label,
                  commentId: upgrade.existing.commentId,
                  error: err instanceof Error ? err.message : String(err),
                },
              );
              restoreBatchFailedUpgrade(upgrade);
            }
          }

          const ensureBatchUpgradeRequestChanges =
            async (): Promise<boolean> => {
              if (ctx.terminatedReason !== null || writeSignal.aborted) {
                return false;
              }
              if (
                !anyUpgradedToBlocker ||
                batchDedupState.requestedChangesSubmitted ||
                typeof sharedOctokit.pulls?.createReview !== "function"
              ) {
                return false;
              }
              try {
                const sent = await trackWrite(
                  submitRequestChangesReview(
                    sharedOctokit,
                    ref,
                    producedReview.headSha,
                    makeBlockerUpgradeMarker(
                      config.commentScope,
                      p.label,
                      producedReview.headSha,
                    ),
                    logger,
                    (reviewId) => {
                      createdRequestChangesReviewIds.push(reviewId);
                    },
                    config.commentScope,
                    writeSignal,
                    () => ctx.terminatedReason === null && !writeSignal.aborted,
                  ),
                );
                if (sent) {
                  batchDedupState.requestedChangesSubmitted = true;
                }
                return sent;
              } catch (err: unknown) {
                logger.warn(
                  "Could not submit REQUEST_CHANGES after batch in-place blocker upgrade",
                  {
                    reviewer: p.label,
                    error: err instanceof Error ? err.message : String(err),
                  },
                );
                return false;
              }
            };

          const res = await publishOneBatch(
            p,
            mutableInline,
            suppressedCount,
            restoredUpgradeFindings.length > 0
              ? restoredUpgradeFindings
              : undefined,
          );
          recordBatchPublished(p, res);
          const requestChangesFromUpgrade =
            await ensureBatchUpgradeRequestChanges();
          if (
            requestChangesFromUpgrade ||
            Boolean(res.publishMeta?.requestedChanges) ||
            batchDedupState.requestedChangesSubmitted
          ) {
            for (const slotIdx of upgradedToBlockerOwnerSlots) {
              const owner = batchOutcomeSlots.get(slotIdx);
              if (owner) {
                const requestedOwner = markOutcomeRequestedChanges(owner);
                batchOutcomeSlots.set(slotIdx, requestedOwner);
                sharedOutcomeSlots[slotIdx] = requestedOwner;
              }
            }
          }
          const finalBatchOutcome = requestChangesFromUpgrade
            ? markOutcomeRequestedChanges(res.outcome, true)
            : res.outcome;
          batchOutcomeSlots.set(res.index, finalBatchOutcome);
          sharedOutcomeSlots[res.index] = finalBatchOutcome;
        };

        const waveHasUpgrades = wave.some(
          (p) => (afterPublished.get(p.label)?.upgrades.length ?? 0) > 0,
        );
        if (waveHasUpgrades) {
          for (const p of wave) {
            await executeBatchEntry(p);
          }
        } else {
          await Promise.all(wave.map((p) => executeBatchEntry(p)));
        }

        const waveSet = new Set(wave);
        for (let idx = remaining.length - 1; idx >= 0; idx--) {
          const item = remaining[idx];
          if (item && waveSet.has(item)) {
            remaining.splice(idx, 1);
          }
        }
      }

      for (const [index, outcome] of batchOutcomeSlots) {
        activeOutcomes.push({ index, outcome });
      }
    } else {
      const settledBatch = await Promise.all(
        publishableActive.map((p) =>
          publishOneBatch(p, p.outcome.produced.inline, 0),
        ),
      );
      for (const res of settledBatch) {
        activeOutcomes.push({ index: res.index, outcome: res.outcome });
      }
    }

    const outcomeByIndex = new Map<number, ReviewerOutcome>(preSkippedOutcomes);
    for (const { index, outcome } of activeOutcomes) {
      outcomeByIndex.set(index, outcome);
    }
    outcomes = inputs.map((entry, i) => {
      const slot = outcomeByIndex.get(i);
      if (!slot) {
        return {
          name: entry.label,
          ok: false as const,
          error: "Reviewer completed without an outcome",
          ...rowModelsFromInput(entry.input),
        };
      }
      return slot;
    });
  }

  // Preserve the prior valid combined summary when every non-empty reviewer in
  // this run was skipped (e.g. head moved while reviewers ran); overwriting it
  // with an all-skipped placeholder would wipe out the earlier review summary.
  if (ctx.terminatedReason !== null || writeSignal.aborted) {
    throw abortReasonAsError(
      signal.aborted ? signal.reason : writeSignal.reason,
    );
  }
  const anySkipped = outcomes.some(
    (o) => o.ok && o.result.skipped !== undefined,
  );
  const allNonEmptySkipped =
    anySkipped &&
    outcomes.every(
      (o) =>
        o.ok &&
        (o.result.skipped !== undefined || isNotRunSummary(o.result.summary)),
    );
  if (allNonEmptySkipped) {
    logger.warn("Skipping combined summary: all active reviewers were skipped");
    return outcomes;
  }

  // Gate the combined summary on the PR being still open (issue #39) AND
  // still at the head this run reviewed: a push mid-run must not let this
  // run's blocker or scope-cleared state overwrite the newer run's summary.
  const anchorShas = summaryAnchorShas(outcomes, prefetchedPull?.headSha);
  const fresh = await checkSummaryFreshness(
    sharedOctokit,
    ref,
    logger,
    "final combined summary",
    anchorShas,
    shouldFailClosedPublishability(config, ctx),
    ctx.terminatedReason,
  );
  const handleStaleFinalSummary = async (
    staleReason: string,
  ): Promise<ReviewerOutcome[]> => {
    if (
      staleReason === "head-moved" &&
      config.serializedPrLock === true &&
      (completedPublishedIndices.size > 0 || progressiveSummaryHasRunning) &&
      ctx.terminatedReason === null &&
      typeof sharedOctokit.pulls?.get === "function"
    ) {
      // Confirm with a live PR read before latching so fail-closed lookup
      // errors never trigger a spurious Class 1 flush.
      try {
        const { data: livePr } = await sharedOctokit.pulls.get({
          owner: ref.owner,
          repo: ref.repo,
          pull_number: ref.pull_number,
        });
        const liveHead = livePr.head?.sha;
        const isClosed = livePr.state !== "open" || livePr.merged === true;
        if (isClosed) {
          ctx.prOpen = false;
          triggerTermination({
            reason: "pr-closed",
            prState: livePr.state,
            merged: livePr.merged === true,
          });
          throw new ReviewSupersededError("pr-closed");
        }
        if (liveHead && (anchorShas.size > 1 || !anchorShas.has(liveHead))) {
          triggerTermination({
            reason: "head-moved",
            observedHeadSha: liveHead,
          });
          throw new ReviewSupersededError("head-moved");
        }
      } catch (confirmErr: unknown) {
        if (confirmErr instanceof ReviewSupersededError) throw confirmErr;
        logger.warn(
          "Could not confirm live head move before Class 1 flush; skipping summary",
          {
            error:
              confirmErr instanceof Error
                ? confirmErr.message
                : String(confirmErr),
          },
        );
      }
    }
    if (staleReason === "merged" || staleReason === "closed") {
      ctx.prOpen = false;
    }
    opts.onSummarySkipped?.(staleReason);
    logger.warn("Skipping combined summary - PR is no longer open or fresh", {
      reason: staleReason,
    });
    return outcomes;
  };
  if (!fresh.fresh) {
    return await handleStaleFinalSummary(fresh.reason);
  }

  if (ctx.terminatedReason !== null || writeSignal.aborted) {
    throw abortReasonAsError(
      signal.aborted ? signal.reason : writeSignal.reason,
    );
  }
  let combinedSummaryBody: string | undefined;
  let summaryScanTruncated = false;
  let preWriteStaleReason: string | undefined;
  try {
    const flushedSnapshot = new Set(completedPublishedIndices);
    const upserted = await trackWrite(
      (async () => {
        const res = await upsertCombinedSummary(
          sharedOctokit,
          ref,
          renderCombinedSummary(
            outcomes,
            ref,
            config.commentScope ? { scope: config.commentScope } : undefined,
          ),
          {
            signal: writeSignal,
            admitMutation: async (stage) => {
              if (ctx.terminatedReason !== null || writeSignal.aborted) {
                return false;
              }
              if (stage === "cleanup") return true;
              const stillFresh = await checkSummaryFreshness(
                sharedOctokit,
                ref,
                logger,
                "final combined summary pre-write",
                anchorShas,
                shouldFailClosedPublishability(config, ctx),
                ctx.terminatedReason,
              );
              if (!stillFresh.fresh) {
                preWriteStaleReason = stillFresh.reason;
                return false;
              }
              return ctx.terminatedReason === null && !writeSignal.aborted;
            },
            createdReviewIds: createdRequestChangesReviewIds,
            ...(config.commentScope ? { scope: config.commentScope } : {}),
            onPreparedBody: (body) => {
              combinedSummaryBody = body;
            },
          },
        );
        for (const idx of flushedSnapshot) {
          summaryFlushedIndices.add(idx);
        }
        progressiveSummaryHasRunning = false;
        return res;
      })(),
    );
    if (typeof upserted === "string") {
      combinedSummaryBody = upserted;
    } else if (upserted && typeof upserted === "object") {
      combinedSummaryBody = upserted.body;
      summaryScanTruncated = Boolean(upserted.truncated);
    }
  } catch (err) {
    writeSignal.throwIfAborted();
    if (ctx.terminatedReason !== null) {
      throw abortReasonAsError(signal.reason);
    }
    if (preWriteStaleReason) {
      return await handleStaleFinalSummary(preWriteStaleReason);
    }
    // The reviewers already finished; carry their outcomes so a caller can
    // still surface the run's status even when the summary failed to post.
    if (combinedSummaryBody !== undefined) {
      outcomes = applyCarriedSummaryCounts(outcomes, combinedSummaryBody);
    }
    throw new CombinedSummaryPublicationError(err, outcomes);
  }
  // The merged summary may restore prior blockers (delta runs, not-run
  // reviewers) that this run's raw outcomes never saw; surface them in the
  // check run and the action outputs too.
  if (
    typeof applyCarriedSummaryCounts === "function" &&
    typeof combinedSummaryBody === "string"
  ) {
    outcomes = applyCarriedSummaryCounts(outcomes, combinedSummaryBody);
  }

  if (typeof dismissStaleLoupeRequestChanges === "function") {
    const reviewedHeadShas = new Set<string>();
    const sweptHeadShas = new Set<string>();
    // Threads this run itself cleared at its head; stale bot clearances from
    // earlier runs never count for unresolved threads.
    const inRunClearedThreadIds = new Set<string>();
    let anyStrandedSwept = false;
    let hasActiveBlockers = false;
    let degraded = false;
    let incomplete = isReviewerFilteredRun;
    for (const o of outcomes) {
      if (!o.ok) {
        incomplete = true;
        continue;
      }
      if (
        o.result.skipped !== undefined ||
        o.result.titleSkipped ||
        o.result.summary === REVIEWER_TITLE_SKIP_REASON
      ) {
        incomplete = true;
      }
      if (isDegraded(o.result.diagnostics)) {
        degraded = true;
      }
      if (o.result.reviewedHeadSha) {
        reviewedHeadShas.add(o.result.reviewedHeadSha);
      }
      if (o.result.sweptStranded) {
        anyStrandedSwept = true;
      }
      if (o.result.sweptHeadSha) {
        sweptHeadShas.add(o.result.sweptHeadSha);
      }
      for (const id of o.result.clearedThreadIds ?? []) {
        inRunClearedThreadIds.add(id);
      }
      const row = o.result.summaryBody
        ? parseSummaryRow(o.result.summaryBody)
        : undefined;
      if (
        o.result.requestedChanges ||
        o.result.inline.some((f) => f.severity === "blocker") ||
        o.result.overflow.some((f) => f.severity === "blocker") ||
        (o.result.concerns ?? []).some((c) => c.severity === "blocker") ||
        (o.result.demotedBy422 ?? []).some((f) => f.severity === "blocker") ||
        (row?.blockers !== undefined && row.blockers > 0) ||
        (row?.unanchoredBlockers !== undefined && row.unanchoredBlockers > 0)
      ) {
        hasActiveBlockers = true;
      }
    }
    const runHeadSha =
      reviewedHeadShas.size === 1
        ? [...reviewedHeadShas][0]
        : reviewedHeadShas.size === 0 &&
            (inRunClearedThreadIds.size > 0 || anyStrandedSwept)
          ? sweptHeadShas.size === 1
            ? [...sweptHeadShas][0]
            : sweptHeadShas.size === 0
              ? prefetchedPull?.headSha
              : undefined
          : undefined;
    if (
      !incomplete &&
      !degraded &&
      !hasActiveBlockers &&
      runHeadSha &&
      (!prefetchedPull?.headSha || prefetchedPull.headSha === runHeadSha)
    ) {
      if (ctx.terminatedReason !== null || writeSignal.aborted) {
        throw abortReasonAsError(
          signal.aborted ? signal.reason : writeSignal.reason,
        );
      }
      await trackWrite(
        dismissStaleLoupeRequestChanges(sharedOctokit, ref, logger, {
          signal: writeSignal,
          admitMutation: () => ctx.terminatedReason === null,
          runHeadSha,
          hasActiveBlockers,
          degraded,
          incomplete,
          ...(config.commentScope ? { scope: config.commentScope } : {}),
          ...(typeof combinedSummaryBody === "string"
            ? { combinedSummaryBody }
            : {}),
          ...(summaryScanTruncated ? { summaryScanTruncated: true } : {}),
          requireCombinedSummary: true,
          inRunClearedThreadIds,
        }),
      );
    }
  }
  return outcomes;
}

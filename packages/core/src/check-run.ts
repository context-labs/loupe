import type { Logger } from "@loupe/logger";
import type { Octokit } from "@octokit/rest";

import {
  countSeverities,
  normalizeCommentScope,
  parseSummaryRow,
  type CombinedSummaryRow,
  type ReviewDiagnostics,
  type SkipReason,
} from "./github";
import {
  severityRank,
  type Concern,
  type Finding,
  type Severity,
} from "./types";

/** Default name of the native GitHub Check Run loupe publishes per reviewed head. */
export const DEFAULT_CHECK_RUN_NAME = "Loupe Review";
/** GitHub accepts at most 50 annotations per check-run create/update request. */
export const MAX_CHECK_RUN_ANNOTATIONS = 50;
/**
 * Marks check runs loupe created so an upsert never touches a same-named run
 * owned by something else (e.g. a workflow job literally named "Loupe Review").
 */
export const CHECK_RUN_EXTERNAL_ID = "loupe-review";

/**
 * Compute the GitHub Check Run `external_id` for an optional `commentScope`
 * and optional `pullNumber`. Including `pullNumber` isolates stacked PRs or
 * multiple PRs sharing a commit SHA while keeping calls without `pullNumber`
 * byte-identical to `CHECK_RUN_EXTERNAL_ID` / `loupe-review:<scope>`.
 */
export function checkRunExternalId(
  scope?: string,
  pullNumber?: number,
): string {
  const normalized = normalizeCommentScope(scope);
  const base = normalized
    ? `${CHECK_RUN_EXTERNAL_ID}:${normalized}`
    : CHECK_RUN_EXTERNAL_ID;
  if (
    typeof pullNumber === "number" &&
    Number.isInteger(pullNumber) &&
    pullNumber > 0
  ) {
    return `${base}:pr-${pullNumber}`;
  }
  return base;
}

/**
 * Compute the GitHub Check Run name for an optional `commentScope` and/or
 * single-reviewer filter. Scoped runs use `[<scope>]` so they never collide
 * with unscoped reviewer-filtered runs (`Loupe Review (<reviewer>)`) in
 * GitHub branch protection.
 */
export function formatCheckRunName(opts?: {
  readonly scope?: string;
  readonly reviewerFilter?: string;
}): string {
  const scope = normalizeCommentScope(opts?.scope);
  const reviewer = opts?.reviewerFilter?.trim() || undefined;
  const parts: string[] = [DEFAULT_CHECK_RUN_NAME];
  if (scope) parts.push(`[${scope}]`);
  if (reviewer) parts.push(`(${reviewer})`);
  return parts.join(" ");
}

const MAX_ANNOTATION_TITLE = 255;
const MAX_ANNOTATION_MESSAGE = 4_000;
/** GitHub caps output.summary and output.text at 65,535 chars; stay well under. */
const MAX_OUTPUT_CHARS = 60_000;

/**
 * The slice of a reviewer result the check run needs. Structurally satisfied by
 * `ReviewResult`, kept narrow so callers (and tests) need not build the whole thing.
 */
export type CheckRunReviewerResult = {
  readonly requestedChanges: boolean;
  readonly inline: readonly Finding[];
  readonly overflow: readonly Finding[];
  readonly concerns?: readonly Concern[];
  readonly demotedBy422?: readonly Finding[];
  readonly summaryBody?: string;
  readonly reviewedHeadSha?: string;
  readonly skipped?: { readonly reason: SkipReason };
  readonly titleSkipped?: boolean;
  /**
   * True when `requestedChanges` was set only to back an in-place upgrade of
   * another reviewer's already-counted finding, so it adds no blocker of its own.
   */
  readonly requestedChangesBacksUpgrade?: boolean;
  /** Optional structured diagnostics from `runReview`; used to detect degraded coverage. */
  readonly diagnostics?: ReviewDiagnostics;
  /** Explicitly marks this reviewer outcome as degraded coverage. */
  readonly degraded?: boolean;
  /** Optional human-readable explanation when `degraded` is set explicitly. */
  readonly degradedReason?: string;
};

/** Per-reviewer counts the merged combined summary still carries (e.g. prior unanchored blockers). */
export type CarriedReviewCounts = {
  readonly blockers: number;
  readonly warnings: number;
  readonly nits: number;
};

/** What a reviewer confirmed on GitHub before its publication threw (e.g. 422 bisection). */
export type PublishedBeforeFailure = {
  readonly requestedChanges: boolean;
  readonly requestedChangesBacksUpgrade?: boolean;
  readonly inline: readonly Finding[];
  readonly overflow?: readonly Finding[];
  readonly demotedBy422?: readonly Finding[];
};

export type CheckRunReviewerOutcome =
  | {
      readonly name: string;
      readonly ok: true;
      readonly result: CheckRunReviewerResult;
      readonly carried?: CarriedReviewCounts;
    }
  | {
      readonly name: string;
      readonly ok: false;
      readonly error?: string;
      readonly published?: PublishedBeforeFailure;
      readonly carried?: CarriedReviewCounts;
    };

/** Run-wide aggregate of reviewer outcomes, shared by the check run and action outputs. */
export type ReviewAggregate = {
  readonly blockers: number;
  readonly warnings: number;
  readonly nits: number;
  /** Any published reviewer submitted (or preserved) a REQUEST_CHANGES verdict. */
  readonly requestedChanges: boolean;
  /** Reviewers that actually reviewed and published a head. */
  readonly ran: number;
  /** Reviewers that failed outright. */
  readonly failed: number;
  /** Reviewers that did not run: title-skipped, empty scope, or no delta. */
  readonly notRun: number;
  /** Reviewers that computed findings but withheld them (merged/closed/head moved). */
  readonly stale: number;
  /** Distinct heads the publishing reviewers reviewed. */
  readonly reviewedHeadShas: readonly string[];
  /** True when any participating reviewer ran with degraded coverage (e.g. failed verification, fallback mode, or dropped legs). */
  readonly degraded?: boolean;
  /** Human-readable coverage degradation details aggregated across reviewers. */
  readonly degradedReason?: string;
};

/** Alias for `ReviewAggregate` used by check-run callers. */
export type CheckRunAggregate = ReviewAggregate;

function describeDiagnosticsDegradation(
  d: ReviewDiagnostics,
): string | undefined {
  const parts: string[] = [];
  if (d.mode === "fallback") {
    parts.push("fell back to diff-only headless review");
  }
  if (d.verify === "failed") {
    parts.push("verification failed");
  } else if (d.verify === "invalid") {
    parts.push("verification output invalid");
  }
  if (d.incremental === "unknown") {
    parts.push("incremental history unavailable");
  }
  if (Array.isArray(d.degradedLegs) && d.degradedLegs.length > 0) {
    parts.push(`degraded legs (${d.degradedLegs.join(", ")})`);
  }
  if (Array.isArray(d.fallbackLegs) && d.fallbackLegs.length > 0) {
    parts.push(`fallback legs (${d.fallbackLegs.join(", ")})`);
  }
  if (Array.isArray(d.truncatedLegs) && d.truncatedLegs.length > 0) {
    parts.push(`turn-capped legs (${d.truncatedLegs.join(", ")})`);
  }
  if ((d.uncoveredFiles ?? 0) > 0) {
    parts.push(`${d.uncoveredFiles} uncovered file(s)`);
  }
  const malformed =
    (d.malformedDropped?.findings ?? 0) + (d.malformedDropped?.concerns ?? 0);
  if (malformed > 0) {
    parts.push(`dropped ${malformed} malformed item(s)`);
  }
  if ((d.salvagedFindings ?? 0) > 0) {
    parts.push(`salvaged ${d.salvagedFindings} truncated finding(s)`);
  }
  return parts.length > 0 ? parts.join("; ") : undefined;
}

function reviewerDegradation(r: CheckRunReviewerResult): {
  readonly degraded: boolean;
  readonly reason?: string;
} {
  if (r.skipped !== undefined || r.titleSkipped) {
    return { degraded: false };
  }
  const diagReason = r.diagnostics
    ? describeDiagnosticsDegradation(r.diagnostics)
    : undefined;
  const explicitReason = r.degradedReason?.trim() || undefined;
  const degraded = Boolean(r.degraded) || diagReason !== undefined;
  if (!degraded) return { degraded: false };
  const parts = [explicitReason, diagReason].filter((p): p is string =>
    Boolean(p),
  );
  return {
    degraded: true,
    ...(parts.length > 0 ? { reason: parts.join("; ") } : {}),
  };
}

/** Findings that reached the PR: published results, or what a failed reviewer confirmed. */
function findingsOf(o: CheckRunReviewerOutcome): readonly Finding[] {
  if (!o.ok) {
    return [
      ...(o.published?.inline ?? []),
      ...(o.published?.overflow ?? []),
      ...(o.published?.demotedBy422 ?? []),
    ];
  }
  const r = o.result;
  if (r.skipped !== undefined) return [];
  return [
    ...(r.inline ?? []),
    ...(r.overflow ?? []),
    ...(r.demotedBy422 ?? []),
  ];
}

function summaryRowBlockers(row: CombinedSummaryRow | undefined): number {
  return Math.max(
    (row?.blockers ?? 0) + (row?.carriedUnanchoredBlockers ?? 0),
    row?.unanchoredBlockers ?? 0,
  );
}

/**
 * Aggregate per-reviewer outcomes into run-wide counts. `inline`, `overflow`,
 * `concerns`, and `demotedBy422` are disjoint after publication (a 422-rejected
 * finding is removed from `inline`), so summing them never double-counts. A
 * blocker signalled only via `requestedChanges` or the reviewer's summary row
 * (e.g. carried unanchored blockers on a delta run) counts as at least one, the
 * same rule the combined summary uses, unless it only backs an in-place upgrade
 * of another reviewer's already-counted blocker. `carried` counts from the
 * merged combined summary (prior blockers preserved across a delta run) raise
 * each reviewer's counts to at least what the PR summary shows. A failed
 * reviewer still contributes what it confirmed on GitHub before failing.
 * Withheld (stale) results are excluded: nothing from them reached the PR.
 */
export function aggregateReviewOutcomes(
  outcomes: readonly CheckRunReviewerOutcome[],
): ReviewAggregate {
  let blockers = 0;
  let warnings = 0;
  let nits = 0;
  let requestedChanges = false;
  let ran = 0;
  let failed = 0;
  let notRun = 0;
  let stale = 0;
  let degraded = false;
  const degradedReasons: string[] = [];
  const shas = new Set<string>();
  for (const o of outcomes) {
    const carried = o.carried;
    if (!o.ok) {
      failed++;
      const p = o.published;
      const c = countSeverities(
        p?.inline ?? [],
        { concerns: [] },
        p?.overflow ?? [],
        p?.demotedBy422 ?? [],
      );
      blockers += Math.max(
        c.blockers,
        p?.requestedChanges && !p.requestedChangesBacksUpgrade ? 1 : 0,
        carried?.blockers ?? 0,
      );
      warnings += Math.max(c.warnings, carried?.warnings ?? 0);
      nits += Math.max(c.nits, carried?.nits ?? 0);
      if (p?.requestedChanges) requestedChanges = true;
      continue;
    }
    const r = o.result;
    if (r.skipped !== undefined) {
      stale++;
      if (carried) {
        blockers += carried.blockers;
        warnings += carried.warnings;
        nits += carried.nits;
      }
      continue;
    }
    const counts = countSeverities(
      r.inline ?? [],
      { concerns: r.concerns ?? [] },
      r.overflow ?? [],
      r.demotedBy422 ?? [],
    );
    const row = r.summaryBody ? parseSummaryRow(r.summaryBody) : undefined;
    const reviewerBlockers = Math.max(
      counts.blockers,
      r.requestedChanges && !r.requestedChangesBacksUpgrade ? 1 : 0,
      summaryRowBlockers(row),
      carried?.blockers ?? 0,
    );
    const reviewerWarnings = Math.max(counts.warnings, carried?.warnings ?? 0);
    const reviewerNits = Math.max(counts.nits, carried?.nits ?? 0);
    blockers += reviewerBlockers;
    warnings += reviewerWarnings;
    nits += reviewerNits;
    if (r.requestedChanges) requestedChanges = true;
    const hasFindings = reviewerBlockers + reviewerWarnings + reviewerNits > 0;
    const revDegraded = reviewerDegradation(r);
    if (revDegraded.degraded) {
      degraded = true;
      if (revDegraded.reason) {
        const entry =
          outcomes.length > 1
            ? `${o.name}: ${revDegraded.reason}`
            : revDegraded.reason;
        if (!degradedReasons.includes(entry)) {
          degradedReasons.push(entry);
        }
      }
    }
    if (r.reviewedHeadSha && !r.titleSkipped) {
      ran++;
      shas.add(r.reviewedHeadSha);
    } else if (hasFindings) {
      ran++;
    } else {
      notRun++;
    }
  }
  return {
    blockers,
    warnings,
    nits,
    requestedChanges,
    ran,
    failed,
    notRun,
    stale,
    reviewedHeadShas: [...shas].sort(),
    ...(degraded ? { degraded: true } : {}),
    ...(degradedReasons.length > 0
      ? { degradedReason: degradedReasons.join("; ") }
      : {}),
  };
}

const SECTION_RE =
  /<!-- loupe:section:([^\s]+):start -->\n([\s\S]*?)\n<!-- loupe:section:\1:end -->/g;

/**
 * Per-reviewer counts recorded in a merged combined summary body (after prior
 * sections and carried unanchored blockers were restored), keyed by reviewer.
 */
export function carriedCountsFromCombinedSummary(
  body: string,
): Map<string, CarriedReviewCounts> {
  const out = new Map<string, CarriedReviewCounts>();
  for (const [, reviewer, content] of body.matchAll(SECTION_RE)) {
    if (!reviewer || content === undefined) continue;
    const row = parseSummaryRow(content);
    if (!row || row.skipped || row.running) continue;
    out.set(reviewer, {
      blockers: summaryRowBlockers(row),
      warnings: row.warnings ?? 0,
      nits: row.nits ?? 0,
    });
  }
  return out;
}

/**
 * Attach `carried` counts from the merged combined summary to this run's
 * outcomes, only where the summary shows more than the outcome itself (so a
 * clean delta run with a preserved prior blocker still reports it). Reviewers
 * absent from `outcomes` (e.g. outside a `--reviewer` filter) are ignored.
 */
export function applyCarriedSummaryCounts<T extends CheckRunReviewerOutcome>(
  outcomes: readonly T[],
  combinedSummaryBody: string | undefined,
): T[] {
  if (!combinedSummaryBody) return [...outcomes];
  const rows = carriedCountsFromCombinedSummary(combinedSummaryBody);
  return outcomes.map((o) => {
    const carried = rows.get(o.name);
    if (!carried) return o;
    const own = aggregateReviewOutcomes([o]);
    if (
      carried.blockers <= own.blockers &&
      carried.warnings <= own.warnings &&
      carried.nits <= own.nits
    ) {
      return o;
    }
    return { ...o, carried };
  });
}

export type CheckRunConclusion = "action_required" | "neutral" | "success";

/**
 * Deterministic conclusion mapping. `action_required` blocks merge when the
 * check is required; `neutral` passes branch protection but is visually
 * distinct from `success`, so an incomplete, degraded, or no-op review never
 * reads as a clean pass.
 */
export function checkRunConclusion(
  agg: ReviewAggregate,
  summaryFailed = false,
  degraded = false,
): CheckRunConclusion {
  if (agg.blockers > 0 || agg.requestedChanges) return "action_required";
  if (agg.failed > 0 || summaryFailed || agg.degraded || degraded) {
    return "neutral";
  }
  if (agg.ran === 0) return "neutral";
  return "success";
}

export type CheckRunAnnotation = {
  readonly path: string;
  readonly start_line: number;
  readonly end_line: number;
  readonly annotation_level: "failure" | "warning" | "notice";
  readonly title: string;
  readonly message: string;
};

const LEVEL: Record<Severity, CheckRunAnnotation["annotation_level"]> = {
  blocker: "failure",
  warning: "warning",
  nit: "notice",
};

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

const normalize = (s: string): string =>
  s.toLowerCase().replace(/\s+/g, " ").trim();

/** Keep the exact repository path; reject only blank or control-character paths. */
function isValidAnnotationPath(path: unknown): path is string {
  if (typeof path !== "string" || path.trim() === "") return false;
  for (let i = 0; i < path.length; i++) {
    const code = path.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

function firstLine(text: string): string {
  return (text.split("\n").find((l) => l.trim() !== "") ?? "").trim();
}

/**
 * Collect check-run annotations from every published reviewer's inline,
 * overflow (over the comment cap), and 422-demoted findings, so findings that
 * never became inline review comments still render on the Files Changed diff.
 * Deduplicated by path, line range, severity, and normalized title and body, ranked
 * blocker > warning > nit then reviewer/path/line, and capped at 50.
 */
export function collectCheckRunAnnotations(
  outcomes: readonly CheckRunReviewerOutcome[],
): { readonly annotations: CheckRunAnnotation[]; readonly total: number } {
  const published = outcomes.filter((o) => findingsOf(o).length > 0);
  const prefixReviewer = published.length > 1;
  const seen = new Set<string>();
  const candidates: {
    readonly annotation: CheckRunAnnotation;
    readonly rank: number;
    readonly reviewer: number;
  }[] = [];
  published.forEach((o, reviewer) => {
    for (const f of findingsOf(o)) {
      const path: unknown = f.path;
      if (!isValidAnnotationPath(path)) continue;
      if (!Number.isInteger(f.line) || f.line < 1) continue;
      const startLine =
        Number.isInteger(f.startLine) &&
        (f.startLine as number) >= 1 &&
        (f.startLine as number) <= f.line
          ? (f.startLine as number)
          : f.line;
      const severity: Severity = LEVEL[f.severity] ? f.severity : "nit";
      const baseTitle = f.title?.trim() || firstLine(f.body) || "Loupe finding";
      const key = JSON.stringify([
        path,
        startLine,
        f.line,
        severity,
        normalize(baseTitle),
        normalize(f.body),
      ]);
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push({
        reviewer,
        rank: severityRank(severity),
        annotation: {
          path,
          start_line: startLine,
          end_line: f.line,
          annotation_level: LEVEL[severity],
          title: truncate(
            prefixReviewer ? `[${o.name}] ${baseTitle}` : baseTitle,
            MAX_ANNOTATION_TITLE,
          ),
          message: truncate(f.body || baseTitle, MAX_ANNOTATION_MESSAGE),
        },
      });
    }
  });
  candidates.sort(
    (a, b) =>
      a.rank - b.rank ||
      a.reviewer - b.reviewer ||
      (a.annotation.path < b.annotation.path
        ? -1
        : a.annotation.path > b.annotation.path
          ? 1
          : 0) ||
      a.annotation.start_line - b.annotation.start_line ||
      a.annotation.end_line - b.annotation.end_line,
  );
  return {
    annotations: candidates
      .slice(0, MAX_CHECK_RUN_ANNOTATIONS)
      .map((c) => c.annotation),
    total: candidates.length,
  };
}

const plural = (n: number, word: string): string =>
  `${n} ${word}${n === 1 ? "" : "s"}`;

function countsLabel(agg: ReviewAggregate): string {
  const bits: string[] = [];
  if (agg.blockers > 0) bits.push(plural(agg.blockers, "blocker"));
  if (agg.warnings > 0) bits.push(plural(agg.warnings, "warning"));
  if (agg.nits > 0) bits.push(plural(agg.nits, "nit"));
  return bits.length > 0 ? bits.join(", ") : "No issues";
}

function reviewerLine(o: CheckRunReviewerOutcome): string {
  const name = o.name.replace(/[\r\n|]/g, " ");
  if (!o.ok) {
    const agg = aggregateReviewOutcomes([o]);
    if (agg.blockers + agg.warnings + agg.nits === 0) {
      return `| ${name} | ❌ failed |`;
    }
    return `| ${name} | ❌ failed (${countsLabel(agg)} already published) |`;
  }
  const r = o.result;
  if (r.skipped) return `| ${name} | ⏸️ withheld (${r.skipped.reason}) |`;
  const agg = aggregateReviewOutcomes([o]);
  if (agg.ran === 0) return `| ${name} | ➖ nothing to review |`;
  const suffix = agg.degraded ? " (degraded)" : "";
  return `| ${name} | ${countsLabel(agg)}${suffix} |`;
}

/** Build the check run's `output` (title, summary, annotations). */
export function buildCheckRunOutput(
  outcomes: readonly CheckRunReviewerOutcome[],
  opts: {
    readonly summaryFailed?: boolean;
    readonly degraded?: boolean;
    readonly degradedReason?: string;
  } = {},
): {
  readonly conclusion: CheckRunConclusion;
  readonly output: {
    readonly title: string;
    readonly summary: string;
    readonly annotations: CheckRunAnnotation[];
  };
} {
  const agg = aggregateReviewOutcomes(outcomes);
  const isRunDegraded = Boolean(opts.degraded || agg.degraded);
  const conclusion = checkRunConclusion(agg, opts.summaryFailed, isRunDegraded);
  const { annotations, total } = collectCheckRunAnnotations(outcomes);
  const degradedReasons: string[] = [];
  const pushReason = (reason: string | undefined): void => {
    const trimmed = reason?.trim();
    if (trimmed && !degradedReasons.includes(trimmed)) {
      degradedReasons.push(trimmed);
    }
  };
  pushReason(opts.degradedReason);
  pushReason(agg.degradedReason);

  let title: string;
  if (conclusion === "action_required") {
    title = countsLabel(agg);
    if (agg.blockers === 0) title = "Changes requested";
  } else if (agg.failed > 0 || opts.summaryFailed) {
    title = `Review incomplete: ${
      agg.failed > 0
        ? `${plural(agg.failed, "reviewer")} failed`
        : "summary failed to post"
    }`;
  } else if (isRunDegraded) {
    const countSuffix =
      agg.warnings + agg.nits > 0 ? ` (${countsLabel(agg)})` : "";
    title = `Review degraded${countSuffix}`;
  } else if (agg.ran === 0) {
    title = "Nothing to review";
  } else {
    title = countsLabel(agg);
  }
  const lines = [
    `**${title}**`,
    "",
    "| Reviewer | Result |",
    "| --- | --- |",
    ...outcomes.map(reviewerLine),
  ];
  if (isRunDegraded) {
    const coverageDetail =
      degradedReasons.length > 0
        ? degradedReasons.join("; ")
        : "One or more review or verification passes ran with reduced coverage.";
    const conclusionNote =
      conclusion === "neutral"
        ? " Concluded `neutral` instead of `success` because full coverage was not achieved."
        : "";
    lines.push(
      "",
      `**Coverage degraded:** ${coverageDetail}.${conclusionNote}`,
    );
  }
  if (opts.summaryFailed) {
    lines.push(
      "",
      "The combined PR summary comment failed to post; see the job logs.",
    );
  }
  if (agg.ran === 0 && agg.failed === 0) {
    lines.push(
      "",
      "No reviewable changes in this run. Findings from earlier commits, if any, remain on their review threads.",
    );
  }
  if (total > annotations.length) {
    lines.push(
      "",
      `Showing the ${annotations.length} highest-severity of ${total} line annotations; the full list is in the PR summary comment.`,
    );
  }
  return {
    conclusion,
    output: {
      title: truncate(title, MAX_ANNOTATION_TITLE),
      summary: truncate(lines.join("\n"), MAX_OUTPUT_CHARS),
      annotations,
    },
  };
}

export type CheckRunSkipReason =
  | "no-checks-api"
  | "no-head-sha"
  | "head-moved"
  | "stale"
  | "pr-not-open"
  | "missing-permission"
  | "api-error";

export type CheckRunPublishResult =
  | {
      readonly published: true;
      readonly checkRunId: number;
      readonly mode: "created" | "updated";
      readonly headSha: string;
      readonly conclusion: CheckRunConclusion;
      readonly annotations: number;
    }
  | {
      readonly published: false;
      readonly skippedReason: CheckRunSkipReason;
      readonly conclusion?: CheckRunConclusion;
    };

export type CreateInProgressCheckRunOptions = {
  readonly signal?: AbortSignal;
  readonly headSha: string;
  readonly logger: Logger;
  readonly name?: string;
  /** Optional `commentScope` isolating check-run name and `external_id`. */
  readonly scope?: string;
  /** Optional PR number isolating check-run ownership across PRs sharing a SHA. */
  readonly pullNumber?: number;
  readonly detailsUrl?: string;
  readonly title?: string;
  readonly summary?: string;
};

export type CreateInProgressCheckRunResult =
  | {
      readonly created: true;
      readonly checkRunId: number;
      readonly headSha: string;
    }
  | {
      readonly created: false;
      readonly skippedReason:
        | "no-checks-api"
        | "no-head-sha"
        | "missing-permission"
        | "api-error";
    };

export type PublishCheckRunOptions = {
  readonly logger: Logger;
  readonly signal?: AbortSignal;
  /** Head to annotate when no reviewer published one (e.g. all empty scope). */
  readonly fallbackHeadSha?: string;
  /** False when the PR was found closed/merged at the end of the run. */
  readonly prOpen?: boolean;
  readonly summaryFailed?: boolean;
  /** Existing check run ID (e.g. from `createInProgressCheckRun`) to update in place instead of creating a second run. */
  readonly checkRunId?: number;
  /** Explicitly mark this run degraded so it concludes `neutral` rather than `success` when there are no blockers. */
  readonly degraded?: boolean;
  /** Optional explicit coverage diagnostics shown in the check summary when degraded. */
  readonly degradedReason?: string;
  readonly name?: string;
  /** Optional `commentScope` isolating check-run name and `external_id`. */
  readonly scope?: string;
  /** Optional PR number isolating check-run ownership across PRs sharing a SHA. */
  readonly pullNumber?: number;
  readonly detailsUrl?: string;
  /**
   * Final freshness gate run on the resolved head right before writing. A
   * merged/closed PR or a head that moved past `headSha` skips publication.
   */
  readonly checkHead?: (
    headSha: string,
  ) => Promise<
    | { readonly publishable: true }
    | { readonly publishable: false; readonly reason: SkipReason }
  >;
};

/**
 * Pick the head to annotate, or why not to publish. Never annotates a stale
 * head: any withheld reviewer (merged/closed/head moved) or reviewers that
 * disagree on the reviewed head skip publication entirely; a newer run owns
 * the newer head.
 */
export function resolveCheckRunHeadSha(
  agg: ReviewAggregate,
  fallbackHeadSha?: string,
):
  | { readonly headSha: string }
  | { readonly skippedReason: "stale" | "head-moved" | "no-head-sha" } {
  if (agg.stale > 0) return { skippedReason: "stale" };
  if (agg.reviewedHeadShas.length > 1) return { skippedReason: "head-moved" };
  const headSha = agg.reviewedHeadShas[0] ?? fallbackHeadSha;
  if (!headSha || !/^[0-9a-f]{7,64}$/i.test(headSha)) {
    return { skippedReason: "no-head-sha" };
  }
  return { headSha };
}

type ListedCheckRun = {
  id: number;
  external_id?: string | null;
  status?: string | null;
  conclusion?: string | null;
  pull_requests?: readonly { readonly number?: number }[] | null;
  output?: { annotations_count?: number; title?: string | null } | null;
};

type ChecksApi = {
  readonly listForRef?: (params: Record<string, unknown>) => Promise<{
    data: { check_runs?: readonly ListedCheckRun[] };
  }>;
  readonly create?: (
    params: Record<string, unknown>,
  ) => Promise<{ data: { id: number } }>;
  readonly update?: (
    params: Record<string, unknown>,
  ) => Promise<{ data: { id: number } }>;
};

const statusOf = (err: unknown): number | undefined => {
  const s = (err as { status?: unknown } | null)?.status;
  return typeof s === "number" ? s : undefined;
};
const messageOf = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

/**
 * GitHub definitively refused the write (nothing was committed): the run is
 * not ours or not visible (403/404), or the payload was invalid (422, which
 * `send` already retried without annotations). Anything else (5xx, network,
 * timeouts) is ambiguous: the write may have landed with its response lost.
 */
function isDefinitiveRejection(err: unknown): boolean {
  const status = statusOf(err);
  return status === 403 || status === 404 || status === 422;
}

/**
 * True only for transient server (5xx) or network errors where an in-progress
 * check-run update may safely be retried once after confirming via `listForRef`
 * that the run is still `in_progress` with zero annotations. Never true for 4xx.
 */
function isTransientUpdateError(err: unknown): boolean {
  const status = statusOf(err);
  return status === undefined || status >= 500;
}

function isPermissionError(err: unknown): boolean {
  const status = statusOf(err);
  return (
    status === 403 ||
    status === 404 ||
    /resource not accessible by integration/i.test(messageOf(err))
  );
}

/**
 * Create an `in_progress` "Loupe Review" check run at the start of a review so
 * PR checks visibly reflect an active run. Pass the returned `checkRunId` to
 * `publishReviewCheckRun` to finalize it in place without creating a duplicate.
 * Fail-open by design: missing permissions or API errors return `{ created: false }`.
 */
export async function createInProgressCheckRun(
  octokit: Octokit,
  ref: { readonly owner: string; readonly repo: string },
  opts: CreateInProgressCheckRunOptions,
): Promise<CreateInProgressCheckRunResult> {
  const { logger } = opts;
  const scope = normalizeCommentScope(opts.scope);
  const externalId = checkRunExternalId(scope, opts.pullNumber);
  const name = opts.name?.trim() || formatCheckRunName({ scope });
  try {
    const checks = (octokit as unknown as { checks?: ChecksApi } | undefined)
      ?.checks;
    if (!checks || typeof checks.create !== "function") {
      return { created: false, skippedReason: "no-checks-api" };
    }
    if (!opts.headSha || !/^[0-9a-f]{7,64}$/i.test(opts.headSha)) {
      return { created: false, skippedReason: "no-head-sha" };
    }
    opts.signal?.throwIfAborted();
    const { data } = await checks.create({
      owner: ref.owner,
      repo: ref.repo,
      name,
      head_sha: opts.headSha,
      status: "in_progress",
      started_at: new Date().toISOString(),
      external_id: externalId,
      ...(opts.detailsUrl ? { details_url: opts.detailsUrl } : {}),
      output: {
        title: truncate(
          opts.title?.trim() || "Review in progress",
          MAX_ANNOTATION_TITLE,
        ),
        summary: truncate(
          opts.summary?.trim() || "Loupe is reviewing this pull request.",
          MAX_OUTPUT_CHARS,
        ),
      },
      request: { retries: 0 },
    });
    logger.info("Created in-progress check run", {
      name,
      checkRunId: data.id,
    });
    return {
      created: true,
      checkRunId: data.id,
      headSha: opts.headSha,
    };
  } catch (err: unknown) {
    if (isPermissionError(err)) {
      logger.info(
        "In-progress check run not created: token lacks checks: write",
        { status: statusOf(err) },
      );
      return { created: false, skippedReason: "missing-permission" };
    }
    logger.warn("In-progress check run not created (fail-open)", {
      status: statusOf(err),
      error: messageOf(err),
    });
    return { created: false, skippedReason: "api-error" };
  }
}

/**
 * Publish (or refresh) the native "Loupe Review" check run on the reviewed
 * head. Fail-open by design: a missing `checks: write` permission, a fork's
 * read-only token, an Octokit without `checks`, or any API error is logged and
 * reported as `{ published: false }`; it never throws and never changes the
 * run's status.
 *
 * Upsert: an existing loupe-owned run for the same head and name is updated
 * only when it carries no annotations (GitHub appends annotations on update,
 * so updating a run that already has some would mix stale and fresh ones);
 * otherwise, or when the update is definitively refused (another app owns it:
 * 403/404/422), a new run is created. An ambiguous update failure (5xx or
 * network) re-reads the run instead of creating, so a lost response never
 * duplicates the run. Writes disable Octokit retries for the same reason. The
 * newest run per name is what the PR checks list and branch protection evaluate.
 */
export async function publishReviewCheckRun(
  octokit: Octokit,
  ref: { readonly owner: string; readonly repo: string },
  outcomes: readonly CheckRunReviewerOutcome[],
  opts: PublishCheckRunOptions,
): Promise<CheckRunPublishResult> {
  const { logger } = opts;
  const scope = normalizeCommentScope(opts.scope);
  const externalId = checkRunExternalId(scope, opts.pullNumber);
  const name = opts.name?.trim() || formatCheckRunName({ scope });
  try {
    const checks = (octokit as unknown as { checks?: ChecksApi } | undefined)
      ?.checks;
    if (!checks || typeof checks.create !== "function") {
      return { published: false, skippedReason: "no-checks-api" };
    }
    if (opts.prOpen === false) {
      logger.info("Skipping check run: PR is no longer open");
      return { published: false, skippedReason: "pr-not-open" };
    }
    const agg = aggregateReviewOutcomes(outcomes);
    const head = resolveCheckRunHeadSha(agg, opts.fallbackHeadSha);
    if ("skippedReason" in head) {
      logger.info("Skipping check run: no single current head to annotate", {
        reason: head.skippedReason,
      });
      return { published: false, skippedReason: head.skippedReason };
    }
    const { conclusion, output } = buildCheckRunOutput(outcomes, {
      ...(opts.summaryFailed ? { summaryFailed: true } : {}),
      ...(opts.degraded ? { degraded: true } : {}),
      ...(opts.degradedReason ? { degradedReason: opts.degradedReason } : {}),
    });
    if (opts.checkHead) {
      const fresh = await opts.checkHead(head.headSha);
      if (!fresh.publishable) {
        logger.info("Skipping check run: PR changed before publication", {
          reason: fresh.reason,
        });
        return {
          published: false,
          skippedReason:
            fresh.reason === "head-moved" ? "head-moved" : "pr-not-open",
        };
      }
    }
    const base = {
      owner: ref.owner,
      repo: ref.repo,
      name,
      status: "completed",
      conclusion,
      completed_at: new Date().toISOString(),
      external_id: externalId,
      ...(opts.detailsUrl ? { details_url: opts.detailsUrl } : {}),
      // Check run writes are not idempotent (create duplicates the run, update
      // appends annotations), so never let the shared Octokit blindly retry.
      request: { retries: 0, ...(opts.signal ? { signal: opts.signal } : {}) },
    };

    let existingId: number | undefined =
      typeof opts.checkRunId === "number" &&
      Number.isInteger(opts.checkRunId) &&
      opts.checkRunId > 0
        ? opts.checkRunId
        : undefined;
    if (existingId === undefined && typeof checks.listForRef === "function") {
      try {
        const { data } = await checks.listForRef({
          owner: ref.owner,
          repo: ref.repo,
          ref: head.headSha,
          check_name: name,
          filter: "latest",
          per_page: 100,
        });
        const own = (data.check_runs ?? [])
          .filter((r) => r.external_id === externalId)
          .sort((a, b) => b.id - a.id)[0];
        if (own && (own.output?.annotations_count ?? 0) === 0) {
          existingId = own.id;
        }
      } catch (err: unknown) {
        // checks: read may be absent while checks: write is not; fall through
        // to create, which surfaces a real permission problem on its own.
        logger.debug("Could not list existing check runs; creating", {
          error: messageOf(err),
        });
      }
    }

    // Retry once without annotations on 422 so a single malformed anchor can
    // never drop the whole check run.
    const send = async (
      call: (
        params: Record<string, unknown>,
      ) => Promise<{ data: { id: number } }>,
      extra: Record<string, unknown>,
    ): Promise<{ id: number; annotations: number }> => {
      opts.signal?.throwIfAborted();
      try {
        const { data } = await call({ ...base, ...extra, output });
        return { id: data.id, annotations: output.annotations.length };
      } catch (err: unknown) {
        if (statusOf(err) !== 422 || output.annotations.length === 0) throw err;
        logger.warn(
          "Check run rejected annotations (HTTP 422); retrying without",
          {
            error: messageOf(err),
          },
        );
        opts.signal?.throwIfAborted();
        const { data } = await call({
          ...base,
          ...extra,
          output: { ...output, annotations: [] },
        });
        return { id: data.id, annotations: 0 };
      }
    };

    if (existingId !== undefined && typeof checks.update === "function") {
      const updateCheckRun = checks.update;
      const updateExisting = () =>
        send(updateCheckRun, { check_run_id: existingId });
      try {
        const sent = await updateExisting();
        logger.info("Updated check run", {
          name,
          conclusion,
          annotations: sent.annotations,
        });
        return {
          published: true,
          checkRunId: sent.id,
          mode: "updated",
          headSha: head.headSha,
          conclusion,
          annotations: sent.annotations,
        };
      } catch (err: unknown) {
        opts.signal?.throwIfAborted();
        if (!isDefinitiveRejection(err)) {
          // Ambiguous (5xx/network): the update may have landed. Re-read
          // instead of creating, so a lost response never yields a duplicate
          // run or duplicated annotations.
          return await reconcileAmbiguousUpdate(
            checks,
            ref,
            head.headSha,
            name,
            existingId,
            { conclusion, title: output.title },
            err,
            logger,
            updateExisting,
          );
        }
        logger.debug("Could not update existing check run; creating", {
          status: statusOf(err),
          error: messageOf(err),
        });
      }
    }

    const sent = await send(checks.create, { head_sha: head.headSha });
    logger.info("Published check run", {
      name,
      conclusion,
      annotations: sent.annotations,
    });
    return {
      published: true,
      checkRunId: sent.id,
      mode: "created",
      headSha: head.headSha,
      conclusion,
      annotations: sent.annotations,
    };
  } catch (err: unknown) {
    if (isPermissionError(err)) {
      logger.info(
        "Check run not published: token lacks checks: write (optional; grant it to get a Loupe Review check with annotations)",
        { status: statusOf(err) },
      );
      return { published: false, skippedReason: "missing-permission" };
    }
    logger.warn("Check run not published (fail-open)", {
      status: statusOf(err),
      error: messageOf(err),
    });
    return { published: false, skippedReason: "api-error" };
  }
}

/**
 * After an ambiguous `checks.update` failure, re-read the run: if it already
 * shows this run's conclusion and title the update landed; if a transient
 * 5xx/network failure left it `in_progress` with zero annotations, retry the
 * update once; otherwise fail open without creating a duplicate run.
 */
async function reconcileAmbiguousUpdate(
  checks: ChecksApi,
  ref: { readonly owner: string; readonly repo: string },
  headSha: string,
  name: string,
  checkRunId: number,
  expected: { readonly conclusion: CheckRunConclusion; readonly title: string },
  cause: unknown,
  logger: Logger,
  retryUpdate?: () => Promise<{ id: number; annotations: number }>,
): Promise<CheckRunPublishResult> {
  let current: ListedCheckRun | undefined;
  try {
    if (typeof checks.listForRef !== "function") throw new Error("no list");
    const { data } = await checks.listForRef({
      owner: ref.owner,
      repo: ref.repo,
      ref: headSha,
      check_name: name,
      filter: "latest",
      per_page: 100,
    });
    current = (data.check_runs ?? []).find((r) => r.id === checkRunId);
  } catch (err: unknown) {
    logger.debug("Could not re-read check run after ambiguous update", {
      error: messageOf(err),
    });
  }
  if (
    current?.status === "completed" &&
    current.conclusion === expected.conclusion &&
    current.output?.title === expected.title
  ) {
    logger.info("Updated check run (confirmed after ambiguous response)", {
      name,
      conclusion: expected.conclusion,
    });
    return {
      published: true,
      checkRunId,
      mode: "updated",
      headSha,
      conclusion: expected.conclusion,
      annotations: current.output?.annotations_count ?? 0,
    };
  }
  if (
    retryUpdate &&
    isTransientUpdateError(cause) &&
    current?.status === "in_progress" &&
    (current.output?.annotations_count ?? 0) === 0
  ) {
    logger.info(
      "Check run still in_progress with zero annotations after transient update error; retrying once",
      { name, checkRunId, status: statusOf(cause) },
    );
    try {
      const sent = await retryUpdate();
      logger.info("Updated check run (succeeded on retry)", {
        name,
        conclusion: expected.conclusion,
        annotations: sent.annotations,
      });
      return {
        published: true,
        checkRunId: sent.id,
        mode: "updated",
        headSha,
        conclusion: expected.conclusion,
        annotations: sent.annotations,
      };
    } catch (retryErr: unknown) {
      logger.warn(
        "Check run update retry failed; not creating a duplicate (fail-open)",
        { status: statusOf(retryErr), error: messageOf(retryErr) },
      );
      return {
        published: false,
        skippedReason: "api-error",
        conclusion: expected.conclusion,
      };
    }
  }
  logger.warn(
    "Check run update failed ambiguously; not creating a duplicate (fail-open)",
    { status: statusOf(cause), error: messageOf(cause) },
  );
  return {
    published: false,
    skippedReason: "api-error",
    conclusion: expected.conclusion,
  };
}

export type ReconcileOrphanedCheckRunsOptions = {
  readonly currentHeadSha: string;
  readonly currentCheckRunId?: number;
  /** Optional prior commit SHAs to inspect (most recent first). */
  readonly priorHeadShas?: readonly string[];
  /**
   * When true, the caller holds a serialized per-PR workflow lock, so strictly
   * older `in_progress` Loupe check runs on `currentHeadSha` (id < currentCheckRunId)
   * are guaranteed orphaned and safe to cancel. When false, `currentHeadSha` is
   * never touched so a live sibling run on the same SHA is never cancelled.
   */
  readonly serializedPrLock?: boolean;
  readonly logger: Logger;
  readonly name?: string;
  readonly scope?: string;
  readonly signal?: AbortSignal;
  /** Maximum number of distinct prior SHAs to inspect (default 5). */
  readonly maxPriorShas?: number;
};

export type ReconcileOrphanedCheckRunsResult = {
  readonly cancelledIds: readonly number[];
};

type PullCommitsApi = {
  readonly listCommits?: (params: Record<string, unknown>) => Promise<{
    data: readonly { readonly sha?: unknown }[];
  }>;
};

const DEFAULT_MAX_PRIOR_ORPHAN_SHAS = 5;

/**
 * Cancel orphaned `in_progress` / `queued` Loupe check runs left behind by a
 * prior `SIGKILL`ed or abruptly terminated run.
 *
 * Safety rules:
 * - Only touches check runs owned by Loupe for THIS PR and scope
 *   (`external_id === checkRunExternalId(scope, ref.pull_number)`), and never
 *   touches runs attached to a different PR in `pull_requests`.
 * - Only inspects commits strictly BEFORE `currentHeadSha` in the PR commit
 *   history (never newer commits pushed after `currentHeadSha`, and skipped
 *   entirely if `currentHeadSha` is absent from `listCommits`).
 * - Requires `serializedPrLock: true` (Mode B) so an unlocked concurrent run
 *   never cancels a still-live prior-head run that is reviewing or draining.
 * - Requires `currentCheckRunId` and enforces `run.id < currentCheckRunId` on
 *   BOTH prior SHAs and `currentHeadSha` so a newer check run is never cancelled.
 * - Fail-open: API or permission errors are logged and never block the review.
 */
export async function reconcileOrphanedInProgressCheckRuns(
  octokit: Octokit,
  ref: {
    readonly owner: string;
    readonly repo: string;
    readonly pull_number?: number;
  },
  opts: ReconcileOrphanedCheckRunsOptions,
): Promise<ReconcileOrphanedCheckRunsResult> {
  const { logger } = opts;
  const scope = normalizeCommentScope(opts.scope);
  const externalId = checkRunExternalId(scope, ref.pull_number);
  const name = opts.name?.trim() || formatCheckRunName({ scope });
  const maxPriorShas = opts.maxPriorShas ?? DEFAULT_MAX_PRIOR_ORPHAN_SHAS;
  const cancelledIds: number[] = [];

  if (
    opts.serializedPrLock !== true ||
    ref.pull_number === undefined ||
    opts.currentCheckRunId === undefined
  ) {
    return { cancelledIds };
  }
  const currentCheckRunId = opts.currentCheckRunId;
  const pullNumber = ref.pull_number;

  const checks = (octokit as unknown as { checks?: ChecksApi } | undefined)
    ?.checks;
  if (
    !checks ||
    typeof checks.listForRef !== "function" ||
    typeof checks.update !== "function"
  ) {
    return { cancelledIds };
  }
  const listForRef = checks.listForRef;
  const updateCheck = checks.update;

  const priorShas: string[] = [];
  const seen = new Set<string>([opts.currentHeadSha]);
  const pushSha = (sha: unknown): void => {
    if (
      typeof sha !== "string" ||
      !/^[0-9a-f]{7,64}$/i.test(sha) ||
      seen.has(sha) ||
      priorShas.length >= maxPriorShas
    ) {
      return;
    }
    seen.add(sha);
    priorShas.push(sha);
  };

  for (const sha of opts.priorHeadShas ?? []) {
    pushSha(sha);
  }

  if (priorShas.length < maxPriorShas) {
    const pulls = (octokit as unknown as { pulls?: PullCommitsApi } | undefined)
      ?.pulls;
    if (typeof pulls?.listCommits === "function") {
      try {
        opts.signal?.throwIfAborted();
        const { data: commits } = await pulls.listCommits({
          owner: ref.owner,
          repo: ref.repo,
          pull_number: pullNumber,
          per_page: 100,
          request: {
            retries: 0,
            ...(opts.signal ? { signal: opts.signal } : {}),
          },
        });
        // Commits come oldest-first. Locate currentHeadSha and walk strictly
        // backward so newer commits pushed after this run started are NEVER
        // inspected or cancelled. If currentHeadSha is absent, skip listCommits.
        const currentIdx = commits.findIndex(
          (c) => c?.sha === opts.currentHeadSha,
        );
        if (currentIdx > 0) {
          for (let i = currentIdx - 1; i >= 0; i--) {
            pushSha(commits[i]?.sha);
            if (priorShas.length >= maxPriorShas) break;
          }
        }
      } catch (err: unknown) {
        if (opts.signal?.aborted) return { cancelledIds };
        logger.debug("Could not list PR commits for orphaned check cleanup", {
          error: messageOf(err),
        });
      }
    }
  }

  const cancelOrphansForRef = async (sha: string): Promise<void> => {
    if (opts.signal?.aborted) return;
    let runs: readonly ListedCheckRun[] = [];
    try {
      const { data } = await listForRef({
        owner: ref.owner,
        repo: ref.repo,
        ref: sha,
        check_name: name,
        filter: "all",
        per_page: 100,
        request: {
          retries: 0,
          ...(opts.signal ? { signal: opts.signal } : {}),
        },
      });
      runs = data.check_runs ?? [];
    } catch (err: unknown) {
      if (opts.signal?.aborted) return;
      logger.debug("Could not list check runs for orphan reconciliation", {
        ref: sha.slice(0, 9),
        error: messageOf(err),
      });
      return;
    }

    for (const run of runs) {
      if (opts.signal?.aborted) return;
      if (run.external_id !== externalId) continue;
      if (run.status !== "in_progress" && run.status !== "queued") continue;
      if (run.id >= currentCheckRunId) continue;
      if (
        Array.isArray(run.pull_requests) &&
        run.pull_requests.some(
          (p) => typeof p?.number === "number" && p.number !== pullNumber,
        )
      ) {
        continue;
      }
      try {
        await updateCheck({
          owner: ref.owner,
          repo: ref.repo,
          check_run_id: run.id,
          name,
          status: "completed",
          conclusion: "cancelled",
          completed_at: new Date().toISOString(),
          external_id: externalId,
          output: {
            title: "Review superseded",
            summary:
              "Superseded by a newer Loupe review run after the prior run terminated unexpectedly.",
          },
          request: {
            retries: 0,
            ...(opts.signal ? { signal: opts.signal } : {}),
          },
        });
        cancelledIds.push(run.id);
        logger.info("Cancelled orphaned in-progress check run", {
          name,
          checkRunId: run.id,
          ref: sha.slice(0, 9),
        });
      } catch (err: unknown) {
        if (opts.signal?.aborted) return;
        logger.debug("Could not cancel orphaned check run (fail-open)", {
          checkRunId: run.id,
          ref: sha.slice(0, 9),
          error: messageOf(err),
        });
      }
    }
  };

  for (const sha of priorShas) {
    await cancelOrphansForRef(sha);
  }
  if (opts.serializedPrLock === true) {
    await cancelOrphansForRef(opts.currentHeadSha);
  }

  return { cancelledIds };
}

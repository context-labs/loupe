import type { Logger } from "@loupe/logger";
import type { Octokit } from "@octokit/rest";

import { countSeverities, parseSummaryRow, type SkipReason } from "./github";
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
};

export type CheckRunReviewerOutcome =
  | {
      readonly name: string;
      readonly ok: true;
      readonly result: CheckRunReviewerResult;
    }
  | { readonly name: string; readonly ok: false; readonly error?: string };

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
};

const findingsOf = (r: CheckRunReviewerResult): readonly Finding[] => [
  ...(r.inline ?? []),
  ...(r.overflow ?? []),
  ...(r.demotedBy422 ?? []),
];

/**
 * Aggregate per-reviewer outcomes into run-wide counts. `inline`, `overflow`,
 * `concerns`, and `demotedBy422` are disjoint after publication (a 422-rejected
 * finding is removed from `inline`), so summing them never double-counts. A
 * blocker signalled only via `requestedChanges` or the reviewer's summary row
 * (e.g. carried unanchored blockers on a delta run) counts as at least one, the
 * same rule the combined summary uses. Withheld (stale) results are excluded:
 * nothing from them reached the PR.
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
  const shas = new Set<string>();
  for (const o of outcomes) {
    if (!o.ok) {
      failed++;
      continue;
    }
    const r = o.result;
    if (r.skipped !== undefined) {
      stale++;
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
      r.requestedChanges ? 1 : 0,
      row?.blockers ?? 0,
      row?.unanchoredBlockers ?? 0,
    );
    blockers += reviewerBlockers;
    warnings += counts.warnings;
    nits += counts.nits;
    if (r.requestedChanges) requestedChanges = true;
    const hasFindings = reviewerBlockers + counts.warnings + counts.nits > 0;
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
  };
}

export type CheckRunConclusion = "action_required" | "neutral" | "success";

/**
 * Deterministic conclusion mapping. `action_required` blocks merge when the
 * check is required; `neutral` passes branch protection but is visually
 * distinct from `success`, so an incomplete or no-op review never reads as a
 * clean pass.
 */
export function checkRunConclusion(
  agg: ReviewAggregate,
  summaryFailed = false,
): CheckRunConclusion {
  if (agg.blockers > 0 || agg.requestedChanges) return "action_required";
  if (agg.failed > 0 || summaryFailed) return "neutral";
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

function firstLine(text: string): string {
  return (text.split("\n").find((l) => l.trim() !== "") ?? "").trim();
}

/**
 * Collect check-run annotations from every published reviewer's inline,
 * overflow (over the comment cap), and 422-demoted findings, so findings that
 * never became inline review comments still render on the Files Changed diff.
 * Deduplicated by (path, line, severity, normalized title/body), ranked
 * blocker > warning > nit then reviewer/path/line, and capped at 50.
 */
export function collectCheckRunAnnotations(
  outcomes: readonly CheckRunReviewerOutcome[],
): { readonly annotations: CheckRunAnnotation[]; readonly total: number } {
  const published = outcomes.filter(
    (o): o is Extract<CheckRunReviewerOutcome, { ok: true }> =>
      o.ok && o.result.skipped === undefined,
  );
  const prefixReviewer = published.length > 1;
  const seen = new Set<string>();
  const candidates: {
    readonly annotation: CheckRunAnnotation;
    readonly rank: number;
    readonly reviewer: number;
  }[] = [];
  published.forEach((o, reviewer) => {
    for (const f of findingsOf(o.result)) {
      const path = typeof f.path === "string" ? f.path.trim() : "";
      if (!path || path.includes("\0")) continue;
      if (!Number.isInteger(f.line) || f.line < 1) continue;
      const startLine =
        Number.isInteger(f.startLine) &&
        (f.startLine as number) >= 1 &&
        (f.startLine as number) <= f.line
          ? (f.startLine as number)
          : f.line;
      const severity: Severity = LEVEL[f.severity] ? f.severity : "nit";
      const baseTitle = f.title?.trim() || firstLine(f.body) || "Loupe finding";
      const key = [path, f.line, severity, normalize(f.title || f.body)].join(
        "\0",
      );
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
  if (!o.ok) return `| ${name} | ❌ failed |`;
  const r = o.result;
  if (r.skipped) return `| ${name} | ⏸️ withheld (${r.skipped.reason}) |`;
  const agg = aggregateReviewOutcomes([o]);
  if (agg.ran === 0) return `| ${name} | ➖ nothing to review |`;
  return `| ${name} | ${countsLabel(agg)} |`;
}

/** Build the check run's `output` (title, summary, annotations). */
export function buildCheckRunOutput(
  outcomes: readonly CheckRunReviewerOutcome[],
  opts: { readonly summaryFailed?: boolean } = {},
): {
  readonly conclusion: CheckRunConclusion;
  readonly output: {
    readonly title: string;
    readonly summary: string;
    readonly annotations: CheckRunAnnotation[];
  };
} {
  const agg = aggregateReviewOutcomes(outcomes);
  const conclusion = checkRunConclusion(agg, opts.summaryFailed);
  const { annotations, total } = collectCheckRunAnnotations(outcomes);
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

export type PublishCheckRunOptions = {
  readonly logger: Logger;
  /** Head to annotate when no reviewer published one (e.g. all empty scope). */
  readonly fallbackHeadSha?: string;
  /** False when the PR was found closed/merged at the end of the run. */
  readonly prOpen?: boolean;
  readonly summaryFailed?: boolean;
  readonly name?: string;
  readonly detailsUrl?: string;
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

type ChecksApi = {
  readonly listForRef?: (params: Record<string, unknown>) => Promise<{
    data: {
      check_runs?: readonly {
        id: number;
        external_id?: string | null;
        output?: { annotations_count?: number } | null;
      }[];
    };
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

function isPermissionError(err: unknown): boolean {
  const status = statusOf(err);
  return (
    status === 403 ||
    status === 404 ||
    /resource not accessible by integration/i.test(messageOf(err))
  );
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
 * otherwise, or when the update is refused (another app owns it: 403/404/422),
 * a new run is created. The newest run per name is what the PR checks list and
 * branch protection evaluate.
 */
export async function publishReviewCheckRun(
  octokit: Octokit,
  ref: { readonly owner: string; readonly repo: string },
  outcomes: readonly CheckRunReviewerOutcome[],
  opts: PublishCheckRunOptions,
): Promise<CheckRunPublishResult> {
  const { logger } = opts;
  const name = opts.name?.trim() || DEFAULT_CHECK_RUN_NAME;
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
    });
    const base = {
      owner: ref.owner,
      repo: ref.repo,
      name,
      status: "completed",
      conclusion,
      completed_at: new Date().toISOString(),
      external_id: CHECK_RUN_EXTERNAL_ID,
      ...(opts.detailsUrl ? { details_url: opts.detailsUrl } : {}),
    };

    let existingId: number | undefined;
    if (typeof checks.listForRef === "function") {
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
          .filter((r) => r.external_id === CHECK_RUN_EXTERNAL_ID)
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
        const { data } = await call({
          ...base,
          ...extra,
          output: { ...output, annotations: [] },
        });
        return { id: data.id, annotations: 0 };
      }
    };

    if (existingId !== undefined && typeof checks.update === "function") {
      try {
        const sent = await send(checks.update, { check_run_id: existingId });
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

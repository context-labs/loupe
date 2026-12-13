import { appendFileSync } from "node:fs";

import { aggregateReviewOutcomes } from "@loupe/core";
import { HarnessError, type HarnessErrorKind } from "@loupe/harness";

import type { ReviewerOutcome } from "./orchestrate";

/**
 * Write a `name=value` line to `$GITHUB_OUTPUT` so a consuming workflow can
 * branch on it (e.g. `steps.loupe-run.outputs.status`). No-op when the env var
 * is unset, so the CLI path and unit tests are unaffected.
 */
export function setOutput(name: string, value: string): void {
  const file = process.env["GITHUB_OUTPUT"];
  if (!file) return;
  appendFileSync(file, `${name}=${value}\n`);
}

/**
 * Emit a GitHub Actions error annotation. Annotations render on the run summary
 * and in the PR's Checks tab EVEN when the step is `continue-on-error: true` —
 * which the recommended loupe workflow is — so a real failure (quota/429/E2BIG)
 * is no longer invisible behind a green check. No-op outside Actions so the CLI
 * and unit tests stay silent.
 */
export function annotateFailure(message: string): void {
  if (!process.env["GITHUB_ACTIONS"]) return;
  // Escape GitHub Actions workflow-command control characters so untrusted
  // error strings cannot forge extra commands (% first so %0A/%0D are never
  // double-decoded or split by truncation).
  const oneLine = message
    .slice(0, 800)
    .replace(/%/g, "%25")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A");
  process.stdout.write(`::error title=loupe review failed::${oneLine}\n`);
}

/**
 * Map a thrown error to the action's `status` output value. Quota and
 * rate-limit harness failures are surfaced distinctly so a workflow can route
 * them differently (ping #billing for quota, auto-requeue for rate-limit);
 * everything else is a generic "failed". Used for setup errors that reject the
 * whole run (per-reviewer failures are carried as outcomes, not thrown).
 */
export function statusForError(err: unknown): string {
  return kindToStatus(err instanceof HarnessError ? err.kind : undefined);
}

/**
 * Derive the overall `status` from the per-reviewer outcomes. If every reviewer
 * succeeded and the summary posted, the run is `degraded` when coverage was
 * degraded (failed verification, diff-only fallback, dropped/fallback legs,
 * malformed/salvaged output, or unavailable incremental history), and `ok`
 * otherwise. Otherwise the status reflects the most actionable failure kind
 * across the reviewers (quota > rate-limit > failed), so a workflow branches on
 * the worst thing that happened rather than needing to inspect each.
 * `summaryFailed` covers a combined-summary publication failure: even when
 * every reviewer succeeded, a failed post means the run did not complete, so it
 * is `failed` unless a reviewer hit a more actionable kind (quota/rate-limit)
 * that outranks it.
 */
export function statusForOutcomes(
  outcomes: readonly ReviewerOutcome[],
  summaryFailed = false,
): string {
  if (outcomes.every((o) => o.ok) && !summaryFailed) {
    return aggregateReviewOutcomes(outcomes).degraded ? "degraded" : "ok";
  }
  let worst: HarnessErrorKind | undefined;
  for (const o of outcomes) {
    if (o.ok) continue;
    if (o.kind && outranks(o.kind, worst)) worst = o.kind;
  }
  return kindToStatus(worst);
}

function kindToStatus(kind: HarnessErrorKind | undefined): string {
  if (kind === "quota") return "quota";
  if (kind === "rate-limit") return "rate-limit";
  return "failed";
}

const RANK: Record<HarnessErrorKind, number> = {
  quota: 3,
  "rate-limit": 2,
  timeout: 1,
  unknown: 1,
};

function outranks(
  a: HarnessErrorKind,
  b: HarnessErrorKind | undefined,
): boolean {
  return b == null || RANK[a] > RANK[b];
}

/** The `verdict` output a workflow can branch on. */
export type ReviewVerdict =
  | "clean"
  | "nits"
  | "warnings"
  | "changes_requested"
  | "skipped"
  | "degraded"
  | "failed";

export type ReviewOutputs = {
  readonly verdict: ReviewVerdict;
  readonly blockers: number;
  readonly warnings: number;
  readonly nits: number;
};

/** Outputs for runs that never produced reviewer outcomes. */
export const SKIPPED_OUTPUTS: ReviewOutputs = {
  verdict: "skipped",
  blockers: 0,
  warnings: 0,
  nits: 0,
};
export const FAILED_OUTPUTS: ReviewOutputs = {
  verdict: "failed",
  blockers: 0,
  warnings: 0,
  nits: 0,
};

/**
 * Aggregate reviewer outcomes into the `verdict`/`blockers`/`warnings`/`nits`
 * outputs. Counts come from the shared core aggregate (inline, overflow,
 * concerns, and 422-demoted findings are disjoint, so nothing double-counts; a
 * blocker signalled only via REQUEST_CHANGES counts as one). Precedence:
 * changes_requested > failed > degraded > skipped > warnings > nits > clean, so
 * a workflow never mistakes an incomplete or degraded run for a clean one.
 */
export function summarizeOutputs(
  outcomes: readonly ReviewerOutcome[],
  summaryFailed = false,
): ReviewOutputs {
  const agg = aggregateReviewOutcomes(outcomes);
  const counts = {
    blockers: agg.blockers,
    warnings: agg.warnings,
    nits: agg.nits,
  };
  let verdict: ReviewVerdict;
  if (agg.blockers > 0 || agg.requestedChanges) verdict = "changes_requested";
  else if (summaryFailed || agg.failed > 0) verdict = "failed";
  else if (agg.degraded) verdict = "degraded";
  else if (agg.ran === 0) verdict = "skipped";
  else if (agg.warnings > 0) verdict = "warnings";
  else if (agg.nits > 0) verdict = "nits";
  else verdict = "clean";
  return { verdict, ...counts };
}

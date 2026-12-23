#!/usr/bin/env bun
import { createRootLogger, shutdownLogger } from "@loupe/logger";

import { loadConfig } from "./config";
import {
  annotateFailure,
  FAILED_OUTPUTS,
  setOutput,
  SKIPPED_OUTPUTS,
  statusForError,
  statusForOutcomes,
  summarizeOutputs,
  type ReviewOutputs,
} from "./output";
import {
  runReviews,
  CombinedSummaryPublicationError,
  ReviewSignalAbortError,
  ReviewSupersededError,
  type ReviewerOutcome,
} from "./orchestrate";
import { handleComment } from "./respond";

const logger = createRootLogger("loupe-action");

const COMMENT_EVENTS = new Set([
  "issue_comment",
  "pull_request_review_comment",
]);

export async function runMain(): Promise<void> {
  const config = loadConfig();
  // loupe is a shared action; a consumer could wire it on pull_request_target,
  // which runs with base-repo secrets while checking out attacker-controlled PR
  // head content - exactly the combination loupe's defenses assume never holds.
  // Refuse outright rather than silently running with secrets exposed.
  if (config.eventName === "pull_request_target") {
    throw new Error(
      "loupe refuses to run on pull_request_target: it exposes base-repo " +
        "secrets to attacker-controlled PR head content. Use pull_request " +
        "(fork PRs get a read-only token and no secrets) instead.",
    );
  }
  if (config.eventName && COMMENT_EVENTS.has(config.eventName)) {
    // Chat-triggered reviews (@loupe review) run runReviews inside
    // handleComment; return their outcomes so a chat-triggered quota/rate-limit
    // failure surfaces as status too, closing the same silent-green gap.
    const outcomes = await handleComment(config, logger);
    if (outcomes) {
      if (outcomes.some((o) => !o.ok)) process.exitCode = 1;
      annotateFailures(outcomes);
      writeReviewOutputs(
        statusForOutcomes(outcomes),
        summarizeOutputs(outcomes),
      );
    } else if (
      process.exitCode !== undefined &&
      process.exitCode !== null &&
      Number(process.exitCode) !== 0
    ) {
      annotateFailure("loupe chat command failed; see job logs for details");
      writeReviewOutputs("failed", FAILED_OUTPUTS);
    } else {
      writeReviewOutputs("ok", SKIPPED_OUTPUTS);
    }
    return;
  }
  const outcomes = await runReviews(config, logger);
  if (outcomes.some((o) => !o.ok)) process.exitCode = 1;
  annotateFailures(outcomes);
  writeReviewOutputs(statusForOutcomes(outcomes), summarizeOutputs(outcomes));
}

/**
 * Surface any failed reviewer as a GitHub Actions error annotation. The
 * per-reviewer failure path keeps the run non-blocking (a green-ish check), so
 * without this a quota/rate-limit/crash is only a ⚠️ PR comment nobody is paged
 * on; the annotation makes it visible on the run itself.
 */
function annotateFailures(outcomes: readonly ReviewerOutcome[]): void {
  const failed = outcomes.filter((o) => !o.ok);
  if (failed.length === 0) return;
  const detail = failed
    .map((o) => `${o.name} (${("kind" in o && o.kind) || "failed"})`)
    .join(", ");
  annotateFailure(`${failed.length} reviewer(s) failed: ${detail}`);
}

/** Write `status` plus the structured review outputs on every exit path. */
function writeReviewOutputs(status: string, outputs: ReviewOutputs): void {
  setOutput("status", status);
  setOutput("verdict", outputs.verdict);
  setOutput("blockers", String(outputs.blockers));
  setOutput("warnings", String(outputs.warnings));
  setOutput("nits", String(outputs.nits));
}

/** Top-level failure handler: annotate, emit outputs, and fail the step. */
export function handleMainError(err: unknown): void {
  if (err instanceof ReviewSupersededError) {
    const status = err.reason === "pr-closed" ? "pr-closed" : "superseded";
    logger.info("loupe stopped early after PR state change", {
      reason: err.reason,
      status,
    });
    writeReviewOutputs(status, SKIPPED_OUTPUTS);
    process.exitCode = 0;
    return;
  }
  if (err instanceof ReviewSignalAbortError) {
    logger.warn("loupe cancelled by termination signal", {
      signal: err.signal,
      exitCode: err.exitCode,
    });
    writeReviewOutputs("failed", FAILED_OUTPUTS);
    process.exitCode = err.exitCode;
    return;
  }
  logger.error("loupe failed", {
    error: err instanceof Error ? err.message : String(err),
  });
  annotateFailure(
    `loupe run failed: ${err instanceof Error ? err.message : String(err)}`,
  );
  // The reviewers may have finished before the summary post threw; if so,
  // surface the run's real status from those outcomes rather than a blanket
  // "failed", which would hide a quota/rate-limit failure this change targets.
  // summaryFailed=true means all-ok reviewers still report "failed" (the
  // summary never posted, so the run did not complete) unless a reviewer hit a
  // more actionable kind (quota/rate-limit) that outranks it.
  if (err instanceof CombinedSummaryPublicationError) {
    writeReviewOutputs(
      statusForOutcomes(err.outcomes, true),
      summarizeOutputs(err.outcomes, true),
    );
  } else {
    writeReviewOutputs(statusForError(err), FAILED_OUTPUTS);
  }
  process.exitCode = 1;
}

if (import.meta.main) {
  runMain()
    .catch(handleMainError)
    .finally(() => shutdownLogger());
}

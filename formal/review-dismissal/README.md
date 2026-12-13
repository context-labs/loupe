# Formal Spec: Stale `REQUEST_CHANGES` Auto-Dismissal

Models `dismissStaleLoupeRequestChanges` (`packages/core/src/github.ts`), its
summary state carry-forward (`upsertCombinedSummary` / `postReview`), and its
call sites (`packages/action/src/orchestrate.ts`, `packages/core/src/index.ts`,
`packages/action/src/respond.ts`).

## What it models

- **Two-phase observation and per-candidate mutation**: `ObserveClearance`
  verifies run completeness, summary clearance, and PR-wide thread clearance,
  populating `pendingQueue` with verified candidate reviews (`r1` recorded in
  `loupe:state`, `r2` legacy marker-only). `CheckFreshnessAndDismiss(r)` drains
  `pendingQueue` one review at a time, revalidating both PR freshness and live
  blocking-thread clearance before each dismissal so concurrent `PushCommit`,
  `CloseOrMergePr`, and `ReopenThread` transitions mid-loop abort remaining
  writes.
- **Bot vs shared-PAT provenance**: Models a human `REQUEST_CHANGES` review
  (`human`) carrying copied Loupe marker text under a shared non-bot PAT
  (`isBotAccount = FALSE`) alongside a real bot account (`isBotAccount = TRUE`).
- **Authorized vs unauthorized thread resolution**: Two Loupe threads (`t1`
  blocker, `t2` unknown severity) may be open, resolved by Loupe, resolved by an
  authorized collaborator, resolved unilaterally by an untrusted PR author
  (`resolved_unauthorized`), or reopened at any time (including mid-dismissal
  loop without changing `headSha`).
- **`viewerCanResolve`**: Under `GITHUB_TOKEN` (`github-actions[bot]`), GraphQL
  reports `viewerCanResolve = false`, so a bot clearance reply (`Verified fixed
  in <sha>`, stranded-cleared, dismissal-superseded) leaves the thread open
  (`verified_fixed_open`) and a trusted `@loupe dismiss` leaves it open with a
  dismissal record (`dismissed_open`). With `viewerCanResolve = true` Loupe
  resolves on clearance or dismissal. A human resolve-then-reopen after a bot
  clearance yields `reopened_verified` under either token; under a restricted
  token the implementation cannot tell it apart from `verified_fixed_open`.
  Each thread tracks `lastRecord` (`none`, `bot`, `dismissal`), `clearedSha`
  (head SHA of the latest bot clearance), and `inRunCleared` (the current run
  posted that clearance).
- **Run kinds**: `runKind = "review"` (`CompleteRun(mode, C)`, reviewers
  re-ran and verified threads `C` at `headSha`) or `runKind = "chat_dismiss"`
  (`ChatDismiss(t)`, `@loupe dismiss` re-runs no reviewers and posts a fresh
  dismissal on `t`). Unresolved bot clearances are trusted only for a bot
  account with `viewerCanResolve = false`, only in a review run, and only when
  this run posted the clearance at `runHeadSha`. Chat dismiss never trusts bot
  clearances; it accepts only trusted authorized dismissal records. Loupe never
  re-posts a clearance on a restricted thread whose latest Loupe reply is
  already a clearance, so only plain `open` threads (plus `reopened_verified`
  when `viewerCanResolve = true`, which get re-resolved) are cleared in-run.
  `LoupeClear(t)` models a prior run's clearance (`inRunCleared = false`).
- **Accepted residual race**: a human resolve+reopen inside the same run's
  publish-to-dismiss window, after Loupe's own in-run clearance at
  `runHeadSha`, is undetectable through the GitHub API under a restricted
  token. Ground truth treats that one case as cleared. A reopen before the
  current run, a stale-SHA clearance, or any bot clearance during chat dismiss
  is not cleared.
- **Scope-cleared runs**: `scope_cleared` (reviewer scope emptied or
  `whenChanged` no longer matches) sweeps the reviewer's eligible unresolved threads and
  clears its unanchored summary state; it counts as a complete run.
- **Delta unanchored carry-forward & preserved peers**: Models both
  same-reviewer unanchored blockers (carried forward on `delta_clean` until
  `full_clean`) and preserved unanchored blockers from another non-reassessed
  reviewer, plus `filtered_clean`, `degraded`, and `incomplete` runs.

## Safety invariants

| Invariant | Meaning |
| --- | --- |
| `HumanReviewNeverDismissed` | A human review under a shared PAT (even copying Loupe markers) is never dismissed. |
| `NeverDismissWithUnauthorizedResolution` | No dismissal occurs while any blocker or unknown-severity thread is open without a standing authorized dismissal or a fresh in-run bot clearance at `runHeadSha` (review runs only), human-reopened after a clearance (outside the residual race), or resolved without Loupe/collaborator authorization. |
| `NeverDismissWithPreservedUnanchoredBlocker` | No dismissal occurs while another non-reassessed reviewer preserves an unanchored blocker. |
| `NeverDismissWithDeltaErasedUnanchored` | No dismissal occurs after a delta run unless a full run cleared prior same-reviewer unanchored blockers. |
| `NeverDismissOnStaleHeadOrClosedPr` | No individual `dismissReview` call fires after the PR head advances or the PR closes/merges. |
| `NeverDismissOnIncompleteOrDegradedRun` | No dismissal occurs on degraded, incomplete, or reviewer-filtered runs. |

## Configs

- `SpecFixed.cfg`: all 9 guards enabled; TLC verifies every invariant holds.
- `SpecBrokenSharedPat.cfg`: violates `HumanReviewNeverDismissed`.
- `SpecBrokenUnauthorizedResolve.cfg`: violates `NeverDismissWithUnauthorizedResolution`.
- `SpecBrokenNoPreservedSummary.cfg`: violates `NeverDismissWithPreservedUnanchoredBlocker`.
- `SpecBrokenDeltaErasesUnanchored.cfg`: violates `NeverDismissWithDeltaErasedUnanchored`.
- `SpecBrokenStaleMidLoop.cfg`: violates `NeverDismissOnStaleHeadOrClosedPr`.
- `SpecBrokenThreadReopenMidLoop.cfg`: violates `NeverDismissWithUnauthorizedResolution` when a blocking thread reopens mid-loop without advancing `headSha`.
- `SpecBrokenFilteredOrDegradedRun.cfg`: violates `NeverDismissOnIncompleteOrDegradedRun`.
- `SpecBrokenOpenVerifiedWhenCanResolve.cfg`: trusts an open thread's Loupe clearance reply even when `viewerCanResolve = true`; violates `NeverDismissWithUnauthorizedResolution` after a human reopens a Loupe-resolved thread.
- `SpecBrokenStaleBotClearance.cfg`: trusts any historical bot clearance on an unresolved restricted thread (no `runHeadSha` / in-run / run-kind check); violates `NeverDismissWithUnauthorizedResolution` (shortest trace: a prior-run clearance on `t1`, then `@loupe dismiss` on `t2` dismisses the review while `t1` is still a live blocker).
- `SpecWitnessDismissVerifiedOpen.cfg`: reachability witness; the fixed guards still allow a `dismissReview` step while every blocking thread is `verified_fixed_open` (the `viewerCanResolve = false` deadlock is gone). `dismissedWithVerifiedOpen` latches only inside `CheckFreshnessAndDismiss`, so the counterexample proves the dismissal itself happened in that state.

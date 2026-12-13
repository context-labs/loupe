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
  reports `viewerCanResolve = false`, so Loupe's clearance reply (`Verified
  fixed`, stranded-cleared, dismissal-superseded, trusted `@loupe dismiss`)
  leaves the thread open (`verified_fixed_open`). The implementation trusts that
  reply only for bot accounts with `viewerCanResolve = false`. With
  `viewerCanResolve = true` Loupe resolves on clearance, so an open thread whose
  latest Loupe reply is a clearance was reopened by a human
  (`reopened_verified`) and still blocks.
- **Scope-cleared runs**: `scope_cleared` (reviewer scope emptied or
  `whenChanged` no longer matches) sweeps the reviewer's unresolved threads and
  clears its unanchored summary state; it counts as a complete run.
- **Delta unanchored carry-forward & preserved peers**: Models both
  same-reviewer unanchored blockers (carried forward on `delta_clean` until
  `full_clean`) and preserved unanchored blockers from another non-reassessed
  reviewer, plus `filtered_clean`, `degraded`, and `incomplete` runs.

## Safety invariants

| Invariant | Meaning |
| --- | --- |
| `HumanReviewNeverDismissed` | A human review under a shared PAT (even copying Loupe markers) is never dismissed. |
| `NeverDismissWithUnauthorizedResolution` | No dismissal occurs while any blocker or unknown-severity thread is open (other than `verified_fixed_open`), human-reopened after Loupe resolved it, or resolved without Loupe/collaborator authorization. |
| `NeverDismissWithPreservedUnanchoredBlocker` | No dismissal occurs while another non-reassessed reviewer preserves an unanchored blocker. |
| `NeverDismissWithDeltaErasedUnanchored` | No dismissal occurs after a delta run unless a full run cleared prior same-reviewer unanchored blockers. |
| `NeverDismissOnStaleHeadOrClosedPr` | No individual `dismissReview` call fires after the PR head advances or the PR closes/merges. |
| `NeverDismissOnIncompleteOrDegradedRun` | No dismissal occurs on degraded, incomplete, or reviewer-filtered runs. |

## Configs

- `SpecFixed.cfg`: all 8 guards enabled; TLC verifies every invariant holds.
- `SpecBrokenSharedPat.cfg`: violates `HumanReviewNeverDismissed`.
- `SpecBrokenUnauthorizedResolve.cfg`: violates `NeverDismissWithUnauthorizedResolution`.
- `SpecBrokenNoPreservedSummary.cfg`: violates `NeverDismissWithPreservedUnanchoredBlocker`.
- `SpecBrokenDeltaErasesUnanchored.cfg`: violates `NeverDismissWithDeltaErasedUnanchored`.
- `SpecBrokenStaleMidLoop.cfg`: violates `NeverDismissOnStaleHeadOrClosedPr`.
- `SpecBrokenThreadReopenMidLoop.cfg`: violates `NeverDismissWithUnauthorizedResolution` when a blocking thread reopens mid-loop without advancing `headSha`.
- `SpecBrokenFilteredOrDegradedRun.cfg`: violates `NeverDismissOnIncompleteOrDegradedRun`.
- `SpecBrokenOpenVerifiedWhenCanResolve.cfg`: trusts an open thread's Loupe clearance reply even when `viewerCanResolve = true`; violates `NeverDismissWithUnauthorizedResolution` after a human reopens a Loupe-resolved thread.
- `SpecWitnessDismissVerifiedOpen.cfg`: reachability witness; the fixed guards still allow a `dismissReview` step while every blocking thread is `verified_fixed_open` (the `viewerCanResolve = false` deadlock is gone). `dismissedWithVerifiedOpen` latches only inside `CheckFreshnessAndDismiss`, so the counterexample proves the dismissal itself happened in that state.

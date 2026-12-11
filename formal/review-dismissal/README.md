# Stale REQUEST_CHANGES Auto-Dismissal (TLA+)

Model of Loupe's stale `REQUEST_CHANGES` auto-dismissal protocol across
`packages/core/src/github.ts`, `packages/core/src/index.ts`,
`packages/action/src/orchestrate.ts`, and `packages/action/src/respond.ts`,
checked with [everystate](https://github.com/mattzcarey/everystate).

## Invariants

- `HumanReviewNeverDismissed`: a human-written `CHANGES_REQUESTED` review
  authored under the same shared PAT login is never dismissed by Loupe.
- `NeverDismissWithOpenBlocker`: Loupe never dismisses `CHANGES_REQUESTED`
  while an active blocker, an unresolved Loupe blocker or unknown-severity
  thread, or a failed GraphQL thread query exists.
- `NeverDismissOnDegradedOrStaleRun`: Loupe never dismisses when the PR closed
  or merged, head moved past `runHeadSha`, or any reviewer failed, skipped, or
  ran degraded.
- `NeverDismissWithPreservedUnanchoredBlocker`: Loupe never dismisses while a
  preserved non-reassessed reviewer still records an unanchored blocker in the
  combined summary.

## Code mapping

| Guard / Action | Code |
| --- | --- |
| `CheckProvenance` | `parseLoupeReviewMarker` + legacy `listCommentsForReview` marker verification in `packages/core/src/github.ts` |
| `CheckFreshness` | `checkPublishable(octokit, ref, runHeadSha)` immediately before `pulls.dismissReview` in `packages/core/src/github.ts` |
| `CheckCompleteCleanRun` | Zero failed/skipped/degraded/blocking reviewers in `packages/action/src/orchestrate.ts` and `packages/core/src/index.ts` |
| `CheckPrWideThreads` | Fail-closed `listLoupeThreads(octokit, ref, { unresolvedOnly: true })` check in `packages/core/src/github.ts` |
| `CheckPreservedSummary` | Combined and standalone summary row inspection (`blockers` / `unanchoredBlockers`) in `packages/core/src/github.ts` |
| `ChatDismiss` | `@loupe dismiss` post-resolution clearance check in `packages/action/src/respond.ts` |

## Checking

```sh
everystate -deadlock -config SpecFixed.cfg Spec.tla                      # exit 0
everystate -deadlock -config SpecBrokenSharedPat.cfg Spec.tla            # exit 12
everystate -deadlock -config SpecBrokenNoPrWideThreadCheck.cfg Spec.tla  # exit 12
everystate -deadlock -config SpecBrokenNoPreservedSummary.cfg Spec.tla   # exit 12
everystate -deadlock -config SpecBrokenNoFreshnessOrClean.cfg Spec.tla   # exit 12
```

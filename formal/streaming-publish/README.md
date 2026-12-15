# Streaming publication with post-publish dedup and in-place upgrade (TLA+)

Model of streaming multi-reviewer publication in `packages/action/src/orchestrate.ts`,
checked with [everystate](https://github.com/mattzcarey/everystate).

Two concurrent reviewers (`r1` at `"warning"`, `r2` at `"blocker"`) discover
the same shared finding `F` and race to publish while external PR mutations
(commit pushes, PR close) or GitHub publish/edit API failures may occur.

## Invariants

- `NoLostFinding`: if any reviewer posts, a finding discovered by every reviewer
  must be posted at least once. An in-flight, skipped, or failed reviewer must
  never suppress a finding from a reviewer that succeeds.
- `NoDuplicatePublish`: when in-place upgrade edits succeed without fallback, at
  most one copy of the shared finding is published across all reviewers, even
  when a slower reviewer raises the same finding at higher severity (`"blocker"`
  after an already-published `"warning"`).
- `NoLostBlockerEscalation`: whenever `r2` (the blocker reviewer) finishes
  publishing, a blocker is visible on GitHub and (unless GitHub rejects
  `REQUEST_CHANGES` on an own-PR) `REQUEST_CHANGES` has been accepted and
  reported, even if `updateReviewComment` fails during an in-place upgrade.
- `RequestedChangesMatchesAccepted`: Loupe never reports `requestedChanges = TRUE`
  unless GitHub actually accepted a `REQUEST_CHANGES` review submission (e.g.
  own-PR 422 rejections leave `requestedChanges = FALSE`).
- `SummaryMatchesActiveBlocker`: once finalized on an open PR, if an active
  blocker is published (directly or via in-place upgrade), the combined summary
  reflects that blocker instead of claiming 0 blockers while `REQUEST_CHANGES`
  is active.
- `NoPendingOnOpenFinalSummary`: once all reviewers settle on an open PR, the
  final combined summary never leaves a progressive "Running" row behind.
- `NoClobberedSummary`: when all active reviewers skip (head moved), progressive
  and final summary upserts preserve the prior valid combined summary.
- `NoCheckpointOnFailedReviewer`: a reviewer whose own publish failed or was
  skipped never leaves a reviewer checkpoint marker for head 1 on GitHub (for
  example via a body-only `REQUEST_CHANGES` upgrade review).

## Code mapping

| Action | Code (`packages/action/src/orchestrate.ts`) |
| --- | --- |
| `FinishProduce` | Concurrent `produceOne` completion |
| `EnterPublishAndDedupe` | Serialized `publishChain` entry + `planStreamingDedup` against published `dedupState.entries` |
| `UpgradeSucceed` | `updateReviewComment` succeeds, updating `dedupState.entries` and syncing the combined summary slot |
| `UpgradeFail` | `updateReviewComment` fails; finding stays in `inline` so blocker escalation posts and requests changes |
| `PublishSkipped` | `checkPublishable` returning `{ publishable: false }` |
| `PublishSucceed` | `publishReviewPullRequest` resolving, then updating `dedupState.entries` |
| `NextSummaryAfterStep` | Defer progressive updates while a produced reviewer is queued. Include all completed outcomes when the queue drains. |
| `PublishFail` | `publishReviewPullRequest` rejecting without adding unposted findings to `dedupState.entries` (retaining only comments already accepted by GitHub and emitted via `onPublishMeta` before the failure) |
| `FinalSummary` | Post-`Promise.all` final `upsertCombinedSummary` replacing any pending rows |

## Checking

```sh
everystate -deadlock -config SpecBroken.cfg Spec.tla                        # exit 12 (NoLostBlockerEscalation / SummaryMatchesActiveBlocker / RequestedChangesMatchesAccepted violated)
everystate -deadlock -config SpecBrokenUpgradeFail.cfg Spec.tla             # exit 12 (NoLostBlockerEscalation violated)
everystate -deadlock -config SpecBrokenSummarySync.cfg Spec.tla             # exit 12 (SummaryMatchesActiveBlocker violated)
everystate -deadlock -config SpecBrokenRequestChangesRejection.cfg Spec.tla # exit 12 (RequestedChangesMatchesAccepted violated)
everystate -deadlock -config SpecBrokenUpgradeCheckpoint.cfg Spec.tla       # exit 12 (NoCheckpointOnFailedReviewer violated)
everystate -deadlock -config SpecFixed.cfg Spec.tla                         # exit 0
```

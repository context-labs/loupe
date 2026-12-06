# Streaming publication with post-publish dedup (TLA+)

Model of streaming multi-reviewer publication in `packages/action/src/orchestrate.ts`,
checked with [everystate](https://github.com/mattzcarey/everystate).

## Invariants

- `NoLostFinding`: if any reviewer posts, a finding discovered by every reviewer
  must be posted at least once. An in-flight, skipped, or failed reviewer must
  never suppress a finding from a reviewer that succeeds.
- `NoDuplicateFinding`: the shared finding is posted at most once across all
  reviewers.
- `NoPendingOnOpenFinalSummary`: once all reviewers settle on an open PR, the
  final combined summary never leaves a progressive "Running" row behind.
- `NoClobberedSummary`: when all active reviewers skip (head moved), progressive
  and final summary upserts preserve the prior valid combined summary.

## Code mapping

| Action | Code (`packages/action/src/orchestrate.ts`) |
| --- | --- |
| `FinishProduce` | Concurrent `produceOne` completion |
| `EnterPublishAndDedupe` | Serialized `publishChain` entry + `dedupeFindings` against `publishedEntries` only |
| `PublishSkipped` | `checkPublishable` returning `{ publishable: false }` |
| `PublishSucceed` | `publishReviewPullRequest` resolving, then pushing to `publishedEntries` and progressive `upsertCombinedSummary` |
| `PublishFail` | `publishReviewPullRequest` rejecting without mutating `publishedEntries` |
| `FinalSummary` | Post-`Promise.all` final `upsertCombinedSummary` replacing any pending rows |

## Checking

```sh
everystate -deadlock -config SpecBroken.cfg Spec.tla  # exit 12 (counterexample)
everystate -deadlock -config SpecFixed.cfg Spec.tla   # exit 0
```

# Streaming publication with post-publish dedup (TLA+)

Model of streaming multi-reviewer publication in `packages/action/src/orchestrate.ts`,
checked with [everystate](https://github.com/mattzcarey/everystate).

Two concurrent reviewers (`r1` at `"warning"`, `r2` at `"blocker"`) discover
the same shared finding `F` and race to publish while external PR mutations
(commit pushes, PR close) or publish API failures may occur.

## Invariants

- `NoLostFinding`: if any reviewer posts, a finding discovered by every reviewer
  must be posted at least once. An in-flight, skipped, or failed reviewer must
  never suppress a finding from a reviewer that succeeds.
- `NoDuplicatePublish`: at most one copy of the shared finding is published
  across all reviewers, even when a slower reviewer raises the same finding at
  higher severity (`"blocker"` after an already-published `"warning"`).
- `NoPendingOnOpenFinalSummary`: once all reviewers settle on an open PR, the
  final combined summary never leaves a progressive "Running" row behind.
- `NoClobberedSummary`: when all active reviewers skip (head moved), progressive
  and final summary upserts preserve the prior valid combined summary.

## Code mapping

| Action | Code (`packages/action/src/orchestrate.ts`) |
| --- | --- |
| `FinishProduce` | Concurrent `produceOne` completion |
| `EnterPublishAndDedupe` | Serialized `publishChain` entry + `suppressPublishedDuplicates` against `publishedEntries` only |
| `PublishSkipped` | `checkPublishable` returning `{ publishable: false }` |
| `PublishSucceed` | `publishReviewPullRequest` resolving, then pushing to `publishedEntries` and progressive `upsertCombinedSummary` |
| `PublishFail` | `publishReviewPullRequest` rejecting without mutating `publishedEntries` |
| `FinalSummary` | Post-`Promise.all` final `upsertCombinedSummary` replacing any pending rows |

## Checking

`SpecBroken.cfg` models the representative-migration bug (`PreventRepMigration = FALSE`,
matching batch `dedupeFindings` in streaming mode): `r1` publishes `"warning"`,
then `r2` migrates ownership with `"blocker"` and publishes a duplicate,
violating `NoDuplicatePublish`. `SpecFixed.cfg` enables `PreventRepMigration = TRUE`
(`suppressPublishedDuplicates`) and passes all invariants.

```sh
everystate -config SpecBroken.cfg Spec.tla  # fails with NoDuplicatePublish violation
everystate -config SpecFixed.cfg Spec.tla   # exit 0
```

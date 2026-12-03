# Multi-reviewer produce / dedupe / publish protocol (TLA+)

Model of `packages/action/src/orchestrate.ts` checked with
[everystate](https://github.com/mattzcarey/everystate).

## Invariants

- `NoLostFindingOnCurrentHead`: if any reviewer posts, a finding discovered by
  every reviewer cannot be silently lost because the reviewer keeping the
  deduped copy was skipped on a head move while another reviewer posted without
  it.
- `NoClobberedSummary`: if every non-empty reviewer was skipped because the PR
  head moved, `upsertCombinedSummary` must not overwrite the prior valid
  combined summary with an all-skipped placeholder.

## Code mapping

| Action | Code (`packages/action/src/orchestrate.ts`) |
| --- | --- |
| `FetchShared` | Shared `fetchPullContext` once at run start |
| `Dedupe` | `dedupeFindings` + batch-level `checkPublishable` on shared `headSha` |
| `PublishReviewer` | `publishReviewPullRequest` |
| `PostSummary` | `upsertCombinedSummary` guarded against all-skipped batches |

## Checking

```sh
everystate -deadlock -config SpecCurrent.cfg Spec.tla  # exit 12 (counterexample)
everystate -deadlock -config SpecFixed.cfg Spec.tla    # exit 0
```

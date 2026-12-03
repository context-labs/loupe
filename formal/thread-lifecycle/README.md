# Incremental Review Thread Lifecycle (TLA+)

Model of `snapshotPriorComments`, `listResolvedLoupeFindings` (`packages/core/src/github.ts`), and `applyDismissals` (`packages/core/src/index.ts`), checked with [everystate](https://github.com/mattzcarey/everystate).

## Invariants

- `NoGhostDismissal`: `applyDismissals` must never suppress an unfixed finding just because loupe itself resolved an earlier superseded thread during `cleanupPriorComments`.
- `NoDuplicateOpenThreads`: re-reviewing a modified file resolves superseded prior threads so at most one open thread exists per finding.
- `NoStrandedOpenThreads`: once a commit deleting or renaming a file has been reviewed, no open thread remains stranded on the vanished path.
- `HumanDismissalSticks`: once a human resolves a thread for a finding, later runs do not re-post it.

## Code mapping

| Action / Guard | Code |
| --- | --- |
| `MatchGraphqlBotLogin` | `isSelfGraphqlAuthor` in `packages/core/src/github.ts` (`snapshotPriorComments`) |
| `ExcludeBotResolved` | `resolvedBy` filter in `listLoupeFindingsByResolution` (`packages/core/src/github.ts`) |
| `RunReview` dismissal filter | `applyDismissals` / pre-verify dismissal filter in `packages/core/src/index.ts` |

## Checking

```sh
everystate -deadlock -config SpecBrokenCleanup.cfg Spec.tla   # exit 12 (duplicate/stranded open threads)
everystate -deadlock -config SpecGhostDismissal.cfg Spec.tla  # exit 12 (NoGhostDismissal violated)
everystate -deadlock -config SpecFixed.cfg Spec.tla           # exit 0
```

# Thread resolution & semantic dismissal lifecycle (TLA+)

Model of `listResolvedLoupeFindings` (`packages/core/src/github.ts`),
`isDismissedFinding`, and `renderPriorDiscussions` (`packages/core/src/index.ts`),
checked with [everystate](https://github.com/mattzcarey/everystate).

## Invariants

- `NoAutoResolvedInDismissalSet`: threads auto-resolved by loupe's own cleanup
  (`cleanupPriorComments` / `cleanupStrandedThreads`), other bots, or
  unattributed actors (`resolvedBy == null`) must never enter the dismissal set.
- `NoSuppressionWithoutHumanDismissal`: neither an unfixed re-raised finding nor
  a distinct nearby finding matching semantically may be suppressed unless a
  human resolved a matching thread.
- `HumanDismissalHonored`: a finding whose thread was resolved by a human stays
  suppressed on subsequent runs.

## Code mapping

| Action | Code |
| --- | --- |
| `RunReview` (collect resolved) | `listResolvedLoupeFindings` + `isHumanResolver` in `packages/core/src/github.ts` |
| `RunReview` (suppress check) | `applyDismissals` + `isDismissedFinding` in `packages/core/src/index.ts` |
| `RunReview` (cleanup prior) | `cleanupPriorComments` in `packages/core/src/github.ts` |

## Checking

```sh
everystate -deadlock -config SpecCurrent.cfg Spec.tla  # exit 12 (counterexample)
everystate -deadlock -config SpecFixed.cfg Spec.tla    # exit 0
```

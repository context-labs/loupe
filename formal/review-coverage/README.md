# Sharded Review Coverage Formal Model (`formal/review-coverage`)

Models Loupe's sharded multi-leg review coverage, `refreshPaths` pruning, degradation, baseline `sha=` advancement, stale `REQUEST_CHANGES` dismissal, and turn-limit wrap-up truncation.

## Code Mapping

| TLA+ symbol | Source |
| --- | --- |
| `SettleShard` | `produceLeg` per-shard `Promise.allSettled` + single retry in `packages/core/src/index.ts` |
| `coveredShards` | `coveredByAnyLeg` union of surviving shard paths across legs in `packages/core/src/index.ts` |
| `refreshShards` | `effectiveRefreshPaths` (`refreshPaths` minus `uncoveredPaths`) in `packages/core/src/index.ts` |
| `resolvedThreads` | `reconcilePriorThreads` scoped to `produced.refreshPaths` (skipped when `degraded`) in `packages/core/src/github.ts` |
| `truncatedLegs` | `truncatedLegs` populated from `wrapUpHit && !diffInlined` in `packages/core/src/index.ts` |
| `fallbackLegs` | `fallbackLegs` populated from `ranFallback` (diff-only headless fallback) in `packages/core/src/index.ts` |
| `degraded` | `isDegraded(diagnostics)` (`degradedLegs`, `truncatedLegs`, `fallbackLegs`, `uncoveredFiles > 0`, etc.) in `packages/core/src/github.ts` |
| `baselineAdvanced` / `staleDismissed` | `degraded=1 attemptedSha=` guard, `resolveTruncatedCheckpointDecision` bounded attempt-2 retry exception (see also `formal/truncated-checkpoint`), and `!isDegraded(published.diagnostics)` gate in `packages/core/src/github.ts` and `packages/core/src/index.ts` |

## Configs

- `SpecFixed.cfg`: passes `everystate -deadlock` (exit 0).
- `SpecBrokenShardFailNoDegrade.cfg`: fails with exit 12 (counterexample: all legs fail shard 2, causing ghost thread resolution and premature baseline advancement).
- `SpecBrokenTruncatedAdvancesBaseline.cfg`: fails with exit 12 (counterexample: a leg hits turn-limit wrap-up without an inlined diff, yet advances the baseline past potentially unread files).
- `SpecBrokenWrapUpDegrades.cfg`: fails with exit 12 (counterexample: a leg hits turn-limit wrap-up even though its diff was already inlined, needlessly blocking baseline progress).

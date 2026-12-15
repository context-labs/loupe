# Sharded Review Coverage Formal Model (`formal/review-coverage`)

Models Loupe's sharded multi-leg review coverage, `refreshPaths` pruning, degradation, baseline `sha=` advancement, stale `REQUEST_CHANGES` dismissal, and turn-limit wrap-up truncation.

## Code Mapping

| TLA+ symbol | Source |
| --- | --- |
| `SettleShard` | `produceLeg` per-shard `Promise.allSettled` + single retry in `packages/core/src/index.ts` |
| `coveredShards` | `coveredByAnyLeg` union of surviving shard paths across legs in `packages/core/src/index.ts` |
| `refreshShards` | `effectiveRefreshPaths` (`refreshPaths` minus `uncoveredPaths`) in `packages/core/src/index.ts` |
| `resolvedThreads` | `reconcilePriorThreads` scoped to `produced.refreshPaths` in `packages/core/src/github.ts` |
| `truncatedLegs` | `truncatedLegs` populated from `wrapUpHit && !diffInlined` in `packages/core/src/index.ts` |
| `degraded` | `isDegraded(diagnostics)` (`degradedLegs`, `uncoveredFiles > 0`, etc.; NOT `truncatedLegs`) in `packages/core/src/github.ts` |
| `baselineAdvanced` / `staleDismissed` | `degraded=1 attemptedSha=` guard and `!isDegraded(published.diagnostics)` gate in `packages/core/src/github.ts` and `packages/core/src/index.ts` |

## Configs

- `SpecFixed.cfg`: passes `everystate -deadlock` (exit 0).
- `SpecBrokenShardFailNoDegrade.cfg`: fails with exit 12 (counterexample: all legs fail shard 2, causing ghost thread resolution and premature baseline advancement).
- `SpecBrokenWrapUpDegrades.cfg`: fails with exit 12 (counterexample: leg hits turn-limit wrap-up while covering all shards, causing permanent baseline livelock).

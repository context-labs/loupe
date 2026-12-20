# Truncated-Checkpoint Recovery Formal Model (`formal/truncated-checkpoint`)

Models Loupe's multi-push checkpoint state machine for repeated soft coverage-degraded (`truncatedLegs`, `fallbackLegs`, or full-coverage headless `mode === "fallback"`) runs so large PRs cannot loop forever on the same baseline while preserving safety guarantees for transient turn-caps/fallbacks and hard degradations.

## Code Mapping

| TLA+ symbol | Source |
| --- | --- |
| `RunClean` | Non-degraded publish in `packages/core/src/github.ts` (`makeSummaryMarker`) and `packages/core/src/index.ts` |
| `RunTruncatedOnly` | `isBoundedRecoverableDegraded` + `resolveTruncatedCheckpointDecision` in `packages/core/src/github.ts` and `produceReviewCore` in `packages/core/src/index.ts` |
| `RunHardDegraded` | Hard degradation (`degradedLegs`, `uncoveredFiles`, `failedShards`, `verify: failed/invalid`, `malformed`, `salvaged`, `unknown` history) resetting `truncatedStreak: 0` on the persisted summary row |
| `baselineSha` | `sha=` baseline written on `<!-- loupe:summary:... -->` and read by `getLastReviewedCheckpoint` |
| `truncatedStreak` | `truncatedStreak` / `truncatedCheckpointAdvanced` fields on `CombinedSummaryRow` (`<!-- loupe:row:... -->`) |
| `lastDegraded` / `lastStaleDismissed` / `lastGhostResolved` | `degraded=1 attemptedSha=` marker, `!isDegraded(published.diagnostics)` stale-dismissal gate, and `degraded` guard in `reconcilePriorThreads` |

## Configs

- `SpecFixed.cfg`: passes `everystate -deadlock` (exit 0).
- `SpecBrokenNeverAdvances.cfg`: fails with exit 12 (counterexample: repeated turn-capped pushes hold the same baseline forever, violating `BoundedTruncatedReplay`).
- `SpecBrokenAdvancesImmediately.cfg`: fails with exit 12 (counterexample: a single transient turn-cap advances the baseline on attempt 1, violating `NoFirstTruncatedAdvance`).
- `SpecBrokenHardDegradedAdvances.cfg`: fails with exit 12 (counterexample: a hard degraded run advances the baseline, violating `NoHardDegradedAdvance`).
- `SpecBrokenDismissesOnAdvance.cfg`: fails with exit 12 (counterexample: a degraded run that advances the checkpoint also dismisses stale `REQUEST_CHANGES`, violating `NoDegradedDismissalOrGhostResolve`).
- `SpecBrokenGhostResolvesOnDegraded.cfg`: fails with exit 12 (counterexample: a degraded run that advances the checkpoint also resolves prior open threads, violating `NoDegradedDismissalOrGhostResolve`).

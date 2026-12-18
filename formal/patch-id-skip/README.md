# Formal Model: Patch-ID Incremental Skip

Models Loupe's rebase-immune `git patch-id --stable` incremental skip protocol
(`packages/core/src/patch-id.ts` and `packages/core/src/index.ts`).

## Invariants

- `NoUnsafeSkip`: never skips a file whose patch changed, whose base branch
  moved with a failed/truncated/conflicting merge-base delta, that has an open
  Loupe review thread (or failed open-thread lookup), or when `verifyCommand`
  reported compiler diagnostics.
- `ShadowAndKillSwitchNeverSkip`: `"off"`, `"shadow"`, and the
  `LOUPE_PATCH_ID_SKIP=off` kill switch never skip any file.
- `NoGhostResolutionOfSkipped`: skipped files are excluded from `refreshPaths`
  so prior comments on skipped files are never falsely marked fixed.
- `TypeCheckAlwaysRuns`: `verifyCommand` always runs even when every candidate
  file matches its prior patch-id.

## Configs

- `SpecFixed.cfg`: production protocol with all fail-open guards enabled (passes).
- `SpecBrokenSkipOnConflict.cfg`: counterexample when semantic-conflict guard is
  disabled (`NoUnsafeSkip` violated).
- `SpecBrokenSkipWithOpenThread.cfg`: counterexample when open-thread guard is
  disabled (`NoUnsafeSkip` violated).
- `SpecBrokenSkipInShadow.cfg`: counterexample when shadow mode skips files
  (`ShadowAndKillSwitchNeverSkip` violated).
- `SpecBrokenRefreshIncludesSkipped.cfg`: counterexample when skipped files stay
  in `refreshPaths` (`NoGhostResolutionOfSkipped` violated).

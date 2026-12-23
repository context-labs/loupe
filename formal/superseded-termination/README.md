# Supersession-Aware Graceful Early Termination (`superseded-termination`)

TLA+ model checked with `everystate` for Phase 1 supersession-aware graceful early termination with useful output capture (`packages/action/src/pr-watcher.ts`, `packages/action/src/orchestrate.ts`, `packages/core/src/check-run.ts`).

`SpecFixed.cfg` exhaustively verifies both Mode A (`serializedLock = FALSE`) and Mode B (`serializedLock = TRUE`) simultaneously.

## Configurations

- `SpecFixed.cfg`: All 10 safety toggles enabled. Must pass with exit 0 across both Mode A and Mode B.
- `SpecBrokenNoLock.cfg`: `EnforceSerializedPrLock = FALSE`. Violates `NoSummaryClobber` (Run A Class 1 flush without Mode B lock overwrites Run B's newer H2 summary).
- `SpecBrokenDelayedWrite.cfg`: `DrainBeforeExit = FALSE`. Violates `NoOrphanedCheckRunOnCleanExit` / `NoPostExitWrite` (Run A exits before in-flight publish/summary/check writes settle).
- `SpecBrokenLateFilteredPost.cfg`: `StrictAdmissionGate = FALSE`. Violates `NoLatePostAfterSupersession` (new `createReview` admitted after termination latched).
- `SpecBrokenNeutralCheck.cfg`: `CancelSupersededCheckRun = FALSE`. Violates `NoNeutralOnSupersededCheckRun` (superseded check run finalized as `neutral` instead of `cancelled`).
- `SpecBrokenRestampAndStreak.cfg`: `PreserveAbortedWatermark = FALSE`. Violates `NoAbortedWatermarkAdvance` (aborted reviewer restamped with `H1` watermark).
- `SpecBrokenSingleReadGlitch.cfg`: `RequireTwoReadStreak = FALSE`. Violates `NoSpuriousGlitchSupersession` (1-read eventual-consistency glitch latches `head-moved`).
- `SpecBrokenReversibleLatch.cfg`: `IrreversibleTerminationLatch = FALSE`. Violates `IrreversibleLatch` (`H1 -> H2 -> H1` force-push revives Run A).
- `SpecBrokenStaleEtag304.cfg`: `ClearEtagOnMismatch = FALSE`. Violates `NoStaleEtag304Miss` (caching an `H2` ETag on a failed confirmation read turns the next poll into `304 Not Modified` -> false `"fresh"`).
- `SpecBrokenPostCloseSummary.cfg`: `SuppressSummaryOnPrClosed = FALSE`. Violates `NoSummaryWriteOnPrClosed` (writes a summary PATCH after `pr-closed`).
- `SpecBrokenNoTimeout.cfg`: `BoundedDrainTimeout = FALSE`. Violates `NoUnboundedDrainHang` (stalled GitHub API write wedges drain indefinitely).

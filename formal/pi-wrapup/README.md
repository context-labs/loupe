# Pi Two-Stage Cache-Safe Wrap-Up and Length Recovery (TLA+)

Models the two-stage wrap-up and bounded `stopReason="length"` recovery state machine in `piHarness` (`maxTurns >= 2`). Stage 1 keeps `tools` and omits `toolChoice: "none"` so tool-schema KV prompt caches stay warm, while default wrap-up reasoning is capped to at most `"low"` (clamped downward to model-supported levels; an explicit `wrapUpReasoning` override still wins). If a model disobeys `WRAP_UP_PROMPT` and emits tool calls without a complete JSON object, valid tool calls are blocked by `beforeToolCall` (and unknown/invalid-arg tool calls are rejected in `prepareToolCall` before execution), zero tools execute, and the loop promotes once to Stage 2 with `toolChoice: "none"`.

If an inspection turn (or early Stage 1 wrap-up with turns remaining) hits `stopReason="length"` with zero tool calls and no prior length recovery, `piHarness` enters at most one bounded `length_recovery` turn with `toolChoice: "none"` and reasoning lowered to at most `"low"` (never raising above the run's base thinking level). If recovery produces a non-truncated final response, the session succeeds; if recovery still truncates, errors, returns empty text, or emits tool calls without complete JSON (or if truncation happens when no recovery budget remains), `piHarness` throws `HarnessError` and never publishes truncated output as a clean `done` result.

## Invariants

- `NoToolExecutionInWrapUp` ensures zero tool calls execute during Stage 1, Stage 2, or length-recovery turns.
- `SoftWrapUpPreservesCache` ensures Stage 1 preserves `tools` and omits `toolChoice: "none"` so tool-schema KV prompt caches stay warm.
- `WrapUpCapsReasoning` ensures default Stage 1 and Stage 2 wrap-up reasoning is lowered to at most `"low"` (unless explicitly overridden via `wrapUpReasoning`).
- `HardWrapUpAtMostOnce` bounds Stage 2 fallback execution to at most one turn.
- `EmptyTextRecoveryAtMostOnce` bounds cache-safe empty-text recovery during inspection to at most one nudge before entering wrap-up.
- `LengthRecoveryAtMostOnce` bounds `stopReason="length"` recovery to at most one turn per session.
- `BoundedTurns` guarantees the session never exceeds `MaxTurns + 1` total turns.
- `TruncatedNeverSucceeds` guarantees a truncated assistant turn (`lastTurnTruncated = TRUE`) can never finish in `phase = "done"`.
- `TerminalConsistency` ensures `done` and `failed` phases always match valid terminal outcomes.

## Code mapping

| Model | `packages/harness/src/pi.ts` |
| --- | --- |
| `InspectToolTurn`, `InspectTruncatedToolTurn` -> `soft_wrapup` | `prepareNextTurnWithContext` sets `inWrapUpTurn = true` at `turnCount >= maxTurns - 1` |
| `InspectEmptyTextRecover` -> `soft_wrapup` | `finishTurn` sets `pendingEmptyTextRecovery = true` and `usedEmptyTextRecovery = true` on an agentic `stop` turn with empty text and zero tool calls; `prepareNextTurnWithContext` enters `inWrapUpTurn = true` with `EMPTY_TEXT_RECOVERY_PROMPT` |
| `InspectLengthRecover`, `SoftWrapUpLengthRecover` -> `length_recovery` | `finishTurn` sets `usedLengthRecovery = true` and `pendingLengthRecovery` on an agentic `length` turn with zero tool calls while `turnCount < maxTurns` and `!inHardWrapUpTurn`; `prepareNextTurnWithContext` sets `inWrapUpTurn = true`, `inHardWrapUpTurn = true`, `inLengthRecoveryTurn = true`; `lengthRecoveryThinkingLevel` lowers reasoning to at most `"low"` without raising, and `effectiveOptions` sets `toolChoice: "none"` |
| `SoftWrapUpPreservesCache` | `effectiveOptions` keeps `tools` and omits `toolChoice: "none"` when `!inHardWrapUpTurn` |
| `WrapUpCapsReasoning` | `wrapUpThinkingLevel` lowers default `"medium"`/`"high"`/`"xhigh"`/`"max"` reasoning to at most `"low"` via `lengthRecoveryThinkingLevel` (clamping to model-supported levels) unless `wrapUpReasoning` is explicitly set |
| `SoftWrapUpToolOnlyPromote` | `beforeToolCall` blocks valid tools without `terminate: true` (`prepareToolCall` rejects unknown/invalid-arg calls before execution); `finishTurn` sets `promoteToHardWrapUp = true` and returns `{ action: "continue" }` |
| `HardWrapUpSuccess`, `HardWrapUpStubbornTool` | `prepareNextTurnWithContext` flips `inHardWrapUpTurn = true`; `effectiveOptions` sets `toolChoice: "none"`; `finishTurn` always ends |
| `LengthRecoverySuccess`, `LengthRecoveryTruncatedOrError`, `TruncatedNeverSucceeds` | `finishTurn` always ends on `inLengthRecoveryTurn`; post-loop finalization throws `HarnessError` on `stopReason === "length"`, `lengthRecoveryFailed`, or provider `error` (preserving `quota`/`rate-limit` classification) and never emits truncated output as `done` |

## Checking

```sh
# From formal/pi-wrapup
everystate -deadlock -config SpecFixed.cfg Spec.tla                        # exit 0
everystate -deadlock -config SpecBrokenCacheBust.cfg Spec.tla                 # exit 12
everystate -deadlock -config SpecBrokenUncappedWrapUpReasoning.cfg Spec.tla  # exit 12
everystate -deadlock -config SpecBrokenNoHardCap.cfg Spec.tla              # exit 12
everystate -deadlock -config SpecBrokenExecutesToolOnWrapUp.cfg Spec.tla   # exit 12
everystate -deadlock -config SpecBrokenNoEmptyRecoveryCap.cfg Spec.tla     # exit 12
everystate -deadlock -config SpecBrokenNoLengthRecoveryCap.cfg Spec.tla    # exit 12
```

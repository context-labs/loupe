---- MODULE Spec ----
(*
 * Formal model of the two-stage wrap-up and bounded length-recovery loop in `piHarness`:
 *   - Stage 1 (soft wrap-up): entered at `turnCount = MaxTurns - 1` when
 *     `MaxTurns >= 2`, or early on an empty-text `stop` turn. Preserves tools
 *     and omits `toolChoice: "none"` so tool-schema KV prompt caches stay warm,
 *     while capping default wrap-up reasoning to at most `"low"` (unless an
 *     explicit `wrapUpReasoning` override is configured).
 *   - If Stage 1 produces final text (no tool calls) or a complete JSON object
 *     alongside a stray tool call, the session succeeds without executing tools.
 *   - If Stage 1 produces tool calls without a complete JSON object (and not
 *     error/aborted/length), all tool calls are blocked (never executed) and
 *     the loop promotes ONCE to Stage 2 (hard wrap-up) with `toolChoice: "none"`.
 *   - Stage 2 is strictly terminal: it succeeds on non-truncated text (or
 *     complete JSON with stray tool call) and fails with `max_turns_exceeded` /
 *     `empty_text_failed` / `truncated_or_error` otherwise.
 *   - Bounded length recovery: when an inspection turn (or early Stage 1 wrap-up
 *     with turns remaining) hits `stopReason = "length"` with 0 tool calls and
 *     no prior length recovery, enter AT MOST ONE `length_recovery` turn
 *     (`toolChoice: "none"`, reasoning lowered to at most `"low"` without ever
 *     raising above the base level). That turn is strictly terminal: it succeeds
 *     only on a non-truncated response (`ok_length_recovery` or
 *     `ok_json_with_stray_tool`), and fails with `truncated_or_error` if it
 *     still truncates, errors, returns empty text, or emits tool calls without
 *     complete JSON. Truncated output NEVER finishes as a clean `done` result.
 *
 * Configuration toggles:
 *   PreserveCacheOnSoftWrapUp - FALSE models sending toolChoice="none" or
 *     mutating tools on Stage 1 (busting the tool-schema KV prompt cache).
 *   CapReasoningOnWrapUp - FALSE models leaving default Stage 1 / Stage 2
 *     wrap-up reasoning uncapped at high/medium instead of lowering to at most
 *     `"low"`.
 *   UseHardFallbackCap - FALSE models forgetting the `!inHardWrapUpTurn` guard,
 *     allowing unbounded hard wrap-up retries on stubborn tool-calling models.
 *   BlockToolsOnWrapUp - FALSE models failing to block tool execution during
 *     wrap-up or length-recovery turns.
 *   UseEmptyTextRecoveryCap - FALSE models forgetting to transition into
 *     bounded wrap-up on empty-text recovery, allowing repeated empty-text
 *     nudges within the same session.
 *   UseLengthRecoveryCap - FALSE models forgetting the `!usedLengthRecovery`
 *     / `!inHardWrapUpTurn` guard, allowing repeated length-recovery turns.
 *)
EXTENDS Naturals

CONSTANTS
  MaxTurns,
  PreserveCacheOnSoftWrapUp,
  CapReasoningOnWrapUp,
  UseHardFallbackCap,
  BlockToolsOnWrapUp,
  UseEmptyTextRecoveryCap,
  UseLengthRecoveryCap

VARIABLES
  phase,
  turnCount,
  hardWrapUpCount,
  emptyTextRecoveryCount,
  lengthRecoveryCount,
  inEmptyTextRecovery,
  lastTurnTruncated,
  toolsExecutedDuringWrapUp,
  softWrapUpCacheBusted,
  wrapUpReasoningUncapped,
  outcome

vars == <<phase, turnCount, hardWrapUpCount, emptyTextRecoveryCount, lengthRecoveryCount, inEmptyTextRecovery, lastTurnTruncated, toolsExecutedDuringWrapUp, softWrapUpCacheBusted, wrapUpReasoningUncapped, outcome>>

TypeOK ==
  /\ phase \in {"inspect", "soft_wrapup", "hard_wrapup", "length_recovery", "done", "failed"}
  /\ turnCount \in 0..(MaxTurns + 3)
  /\ hardWrapUpCount \in 0..3
  /\ emptyTextRecoveryCount \in 0..3
  /\ lengthRecoveryCount \in 0..3
  /\ inEmptyTextRecovery \in BOOLEAN
  /\ lastTurnTruncated \in BOOLEAN
  /\ toolsExecutedDuringWrapUp \in 0..2
  /\ softWrapUpCacheBusted \in BOOLEAN
  /\ wrapUpReasoningUncapped \in BOOLEAN
  /\ outcome \in {
       "none",
       "ok_text",
       "ok_json_with_stray_tool",
       "ok_hard_fallback",
       "ok_length_recovery",
       "max_turns_exceeded",
       "empty_text_failed",
       "truncated_or_error"
     }

Init ==
  /\ phase = "inspect"
  /\ turnCount = 0
  /\ hardWrapUpCount = 0
  /\ emptyTextRecoveryCount = 0
  /\ lengthRecoveryCount = 0
  /\ inEmptyTextRecovery = FALSE
  /\ lastTurnTruncated = FALSE
  /\ toolsExecutedDuringWrapUp = 0
  /\ softWrapUpCacheBusted = FALSE
  /\ wrapUpReasoningUncapped = FALSE
  /\ outcome = "none"

\* Normal inspection turn ends cleanly with final text before reaching wrap-up.
InspectComplete ==
  /\ phase = "inspect"
  /\ turnCount < MaxTurns - 1
  /\ phase' = "done"
  /\ turnCount' = turnCount + 1
  /\ lastTurnTruncated' = FALSE
  /\ outcome' = "ok_text"
  /\ UNCHANGED <<hardWrapUpCount, emptyTextRecoveryCount, lengthRecoveryCount, inEmptyTextRecovery, toolsExecutedDuringWrapUp, softWrapUpCacheBusted, wrapUpReasoningUncapped>>

\* Normal inspection turn executes tool calls and advances toward MaxTurns - 1.
InspectToolTurn ==
  /\ phase = "inspect"
  /\ turnCount < MaxTurns - 1
  /\ turnCount' = turnCount + 1
  /\ lastTurnTruncated' = FALSE
  /\ phase' = IF turnCount + 1 = MaxTurns - 1 THEN "soft_wrapup" ELSE "inspect"
  /\ UNCHANGED <<hardWrapUpCount, emptyTextRecoveryCount, lengthRecoveryCount, inEmptyTextRecovery, toolsExecutedDuringWrapUp, softWrapUpCacheBusted, wrapUpReasoningUncapped, outcome>>

\* Normal inspection turn hits stopReason="length" with a truncated tool call:
\* pi-agent-core fails the tool call without executing it and advances the loop
\* (entering soft_wrapup if turnCount reaches MaxTurns - 1).
InspectTruncatedToolTurn ==
  /\ phase = "inspect"
  /\ turnCount < MaxTurns - 1
  /\ turnCount' = turnCount + 1
  /\ lastTurnTruncated' = TRUE
  /\ phase' = IF turnCount + 1 = MaxTurns - 1 THEN "soft_wrapup" ELSE "inspect"
  /\ UNCHANGED <<hardWrapUpCount, emptyTextRecoveryCount, lengthRecoveryCount, inEmptyTextRecovery, toolsExecutedDuringWrapUp, softWrapUpCacheBusted, wrapUpReasoningUncapped, outcome>>

\* Normal inspection turn ends with stopReason="stop", 0 tool calls, and empty
\* assistant text (e.g. a reasoning-only turn). With UseEmptyTextRecoveryCap=TRUE,
\* enter cache-safe soft_wrapup so recovery fires at most once.
InspectEmptyTextRecover ==
  /\ phase = "inspect"
  /\ turnCount < MaxTurns - 1
  /\ emptyTextRecoveryCount < 3
  /\ turnCount' = turnCount + 1
  /\ emptyTextRecoveryCount' = emptyTextRecoveryCount + 1
  /\ inEmptyTextRecovery' = TRUE
  /\ lastTurnTruncated' = FALSE
  /\ phase' = IF UseEmptyTextRecoveryCap \/ turnCount + 1 = MaxTurns - 1
              THEN "soft_wrapup"
              ELSE "inspect"
  /\ UNCHANGED <<hardWrapUpCount, lengthRecoveryCount, toolsExecutedDuringWrapUp, softWrapUpCacheBusted, wrapUpReasoningUncapped, outcome>>

\* Normal inspection turn hits stopReason="length" with 0 tool calls while
\* turns remain (turnCount' < MaxTurns). Enters bounded length_recovery once
\* (toolChoice="none", reasoning lowered to at most "low").
InspectLengthRecover ==
  /\ phase = "inspect"
  /\ turnCount < MaxTurns - 1
  /\ lengthRecoveryCount = 0
  /\ turnCount' = turnCount + 1
  /\ lengthRecoveryCount' = lengthRecoveryCount + 1
  /\ lastTurnTruncated' = TRUE
  /\ phase' = "length_recovery"
  /\ UNCHANGED <<hardWrapUpCount, emptyTextRecoveryCount, inEmptyTextRecovery, toolsExecutedDuringWrapUp, softWrapUpCacheBusted, wrapUpReasoningUncapped, outcome>>

\* Normal inspection turn hits provider error or abort.
InspectAbortOrError ==
  /\ phase = "inspect"
  /\ turnCount < MaxTurns - 1
  /\ phase' = "failed"
  /\ turnCount' = turnCount + 1
  /\ lastTurnTruncated' = FALSE
  /\ outcome' = "truncated_or_error"
  /\ UNCHANGED <<hardWrapUpCount, emptyTextRecoveryCount, lengthRecoveryCount, inEmptyTextRecovery, toolsExecutedDuringWrapUp, softWrapUpCacheBusted, wrapUpReasoningUncapped>>

\* Stage 1 (soft wrap-up): model obeys WRAP_UP_PROMPT and returns non-truncated text with no tool calls.
SoftWrapUpText ==
  /\ phase = "soft_wrapup"
  /\ turnCount' = turnCount + 1
  /\ softWrapUpCacheBusted' = (softWrapUpCacheBusted \/ ~PreserveCacheOnSoftWrapUp)
  /\ wrapUpReasoningUncapped' = (wrapUpReasoningUncapped \/ ~CapReasoningOnWrapUp)
  /\ lastTurnTruncated' = FALSE
  /\ phase' = "done"
  /\ outcome' = "ok_text"
  /\ UNCHANGED <<hardWrapUpCount, emptyTextRecoveryCount, lengthRecoveryCount, inEmptyTextRecovery, toolsExecutedDuringWrapUp>>

\* Stage 1 (soft wrap-up): model emits non-truncated complete JSON plus a stray tool call.
SoftWrapUpJsonWithStrayTool ==
  /\ phase = "soft_wrapup"
  /\ turnCount' = turnCount + 1
  /\ softWrapUpCacheBusted' = (softWrapUpCacheBusted \/ ~PreserveCacheOnSoftWrapUp)
  /\ wrapUpReasoningUncapped' = (wrapUpReasoningUncapped \/ ~CapReasoningOnWrapUp)
  /\ toolsExecutedDuringWrapUp' = IF BlockToolsOnWrapUp THEN toolsExecutedDuringWrapUp ELSE toolsExecutedDuringWrapUp + 1
  /\ lastTurnTruncated' = FALSE
  /\ phase' = "done"
  /\ outcome' = "ok_json_with_stray_tool"
  /\ UNCHANGED <<hardWrapUpCount, emptyTextRecoveryCount, lengthRecoveryCount, inEmptyTextRecovery>>

\* Stage 1 (soft wrap-up): model disobeys and emits tool calls without complete JSON.
\* Tools are blocked and the loop promotes once to Stage 2 (hard wrap-up).
SoftWrapUpToolOnlyPromote ==
  /\ phase = "soft_wrapup"
  /\ turnCount' = turnCount + 1
  /\ softWrapUpCacheBusted' = (softWrapUpCacheBusted \/ ~PreserveCacheOnSoftWrapUp)
  /\ wrapUpReasoningUncapped' = (wrapUpReasoningUncapped \/ ~CapReasoningOnWrapUp)
  /\ toolsExecutedDuringWrapUp' = IF BlockToolsOnWrapUp THEN toolsExecutedDuringWrapUp ELSE toolsExecutedDuringWrapUp + 1
  /\ lastTurnTruncated' = FALSE
  /\ phase' = "hard_wrapup"
  /\ UNCHANGED <<hardWrapUpCount, emptyTextRecoveryCount, lengthRecoveryCount, inEmptyTextRecovery, outcome>>

\* Stage 1 (soft wrap-up): model returns empty text (no tool calls) -> terminal failure.
\* Early empty-text recovery (turnCount < MaxTurns) reports empty_text_failed;
\* budget-limit wrap-up reports max_turns_exceeded.
SoftWrapUpEmpty ==
  /\ phase = "soft_wrapup"
  /\ turnCount' = turnCount + 1
  /\ softWrapUpCacheBusted' = (softWrapUpCacheBusted \/ ~PreserveCacheOnSoftWrapUp)
  /\ wrapUpReasoningUncapped' = (wrapUpReasoningUncapped \/ ~CapReasoningOnWrapUp)
  /\ lastTurnTruncated' = FALSE
  /\ phase' = "failed"
  /\ outcome' = IF inEmptyTextRecovery /\ (turnCount + 1) < MaxTurns
                THEN "empty_text_failed"
                ELSE "max_turns_exceeded"
  /\ UNCHANGED <<hardWrapUpCount, emptyTextRecoveryCount, lengthRecoveryCount, inEmptyTextRecovery, toolsExecutedDuringWrapUp>>

\* Early Stage 1 (soft wrap-up) with turns remaining hits stopReason="length"
\* with 0 tool calls: enters bounded length_recovery once.
SoftWrapUpLengthRecover ==
  /\ phase = "soft_wrapup"
  /\ turnCount + 1 < MaxTurns
  /\ lengthRecoveryCount = 0
  /\ turnCount' = turnCount + 1
  /\ softWrapUpCacheBusted' = (softWrapUpCacheBusted \/ ~PreserveCacheOnSoftWrapUp)
  /\ wrapUpReasoningUncapped' = (wrapUpReasoningUncapped \/ ~CapReasoningOnWrapUp)
  /\ lengthRecoveryCount' = lengthRecoveryCount + 1
  /\ lastTurnTruncated' = TRUE
  /\ phase' = "length_recovery"
  /\ UNCHANGED <<hardWrapUpCount, emptyTextRecoveryCount, inEmptyTextRecovery, toolsExecutedDuringWrapUp, outcome>>

\* Stage 1 (soft wrap-up): model hits length truncation (when no recovery budget
\* remains or with tool calls), provider error, or abort. Must NOT promote to Stage 2
\* and must NEVER finish as done.
SoftWrapUpTruncatedOrError ==
  /\ phase = "soft_wrapup"
  /\ turnCount' = turnCount + 1
  /\ softWrapUpCacheBusted' = (softWrapUpCacheBusted \/ ~PreserveCacheOnSoftWrapUp)
  /\ wrapUpReasoningUncapped' = (wrapUpReasoningUncapped \/ ~CapReasoningOnWrapUp)
  /\ \E isTrunc \in BOOLEAN:
       lastTurnTruncated' = isTrunc
  /\ phase' = "failed"
  /\ outcome' = "truncated_or_error"
  /\ UNCHANGED <<hardWrapUpCount, emptyTextRecoveryCount, lengthRecoveryCount, inEmptyTextRecovery, toolsExecutedDuringWrapUp>>

\* Stage 2 (hard wrap-up, toolChoice="none"): model produces non-truncated text.
HardWrapUpSuccess ==
  /\ phase = "hard_wrapup"
  /\ turnCount < MaxTurns + 3
  /\ hardWrapUpCount < 3
  /\ turnCount' = turnCount + 1
  /\ hardWrapUpCount' = hardWrapUpCount + 1
  /\ wrapUpReasoningUncapped' = (wrapUpReasoningUncapped \/ ~CapReasoningOnWrapUp)
  /\ lastTurnTruncated' = FALSE
  /\ phase' = "done"
  /\ outcome' = "ok_hard_fallback"
  /\ UNCHANGED <<emptyTextRecoveryCount, lengthRecoveryCount, inEmptyTextRecovery, toolsExecutedDuringWrapUp, softWrapUpCacheBusted>>

\* Stage 2 (hard wrap-up): model emits non-truncated complete JSON plus stray tool call.
HardWrapUpJsonWithStrayTool ==
  /\ phase = "hard_wrapup"
  /\ turnCount < MaxTurns + 3
  /\ hardWrapUpCount < 3
  /\ turnCount' = turnCount + 1
  /\ hardWrapUpCount' = hardWrapUpCount + 1
  /\ wrapUpReasoningUncapped' = (wrapUpReasoningUncapped \/ ~CapReasoningOnWrapUp)
  /\ toolsExecutedDuringWrapUp' = IF BlockToolsOnWrapUp THEN toolsExecutedDuringWrapUp ELSE toolsExecutedDuringWrapUp + 1
  /\ lastTurnTruncated' = FALSE
  /\ phase' = "done"
  /\ outcome' = "ok_json_with_stray_tool"
  /\ UNCHANGED <<emptyTextRecoveryCount, lengthRecoveryCount, inEmptyTextRecovery, softWrapUpCacheBusted>>

\* Stage 2 (hard wrap-up): stubborn model still emits tool calls without complete JSON.
\* With UseHardFallbackCap=TRUE, terminate; without it, retry again.
HardWrapUpStubbornTool ==
  /\ phase = "hard_wrapup"
  /\ turnCount < MaxTurns + 3
  /\ hardWrapUpCount < 3
  /\ turnCount' = turnCount + 1
  /\ hardWrapUpCount' = hardWrapUpCount + 1
  /\ wrapUpReasoningUncapped' = (wrapUpReasoningUncapped \/ ~CapReasoningOnWrapUp)
  /\ toolsExecutedDuringWrapUp' = IF BlockToolsOnWrapUp THEN toolsExecutedDuringWrapUp ELSE toolsExecutedDuringWrapUp + 1
  /\ lastTurnTruncated' = FALSE
  /\ IF UseHardFallbackCap
     THEN /\ phase' = "failed"
          /\ outcome' = IF inEmptyTextRecovery /\ (turnCount + 1) < MaxTurns
                        THEN "empty_text_failed"
                        ELSE "max_turns_exceeded"
     ELSE /\ phase' = "hard_wrapup"
          /\ UNCHANGED outcome
  /\ UNCHANGED <<emptyTextRecoveryCount, lengthRecoveryCount, inEmptyTextRecovery, softWrapUpCacheBusted>>

\* Stage 2 (hard wrap-up): model returns empty text or hits error/truncation.
\* Truncated output always terminates in failed (never done).
HardWrapUpEmptyOrError ==
  /\ phase = "hard_wrapup"
  /\ turnCount < MaxTurns + 3
  /\ hardWrapUpCount < 3
  /\ turnCount' = turnCount + 1
  /\ hardWrapUpCount' = hardWrapUpCount + 1
  /\ wrapUpReasoningUncapped' = (wrapUpReasoningUncapped \/ ~CapReasoningOnWrapUp)
  /\ \E isTrunc \in BOOLEAN:
       lastTurnTruncated' = isTrunc
  /\ phase' = "failed"
  /\ \E errOutcome \in {
       IF inEmptyTextRecovery /\ (turnCount + 1) < MaxTurns
       THEN "empty_text_failed"
       ELSE "max_turns_exceeded",
       "truncated_or_error"
     }:
       outcome' = errOutcome
  /\ UNCHANGED <<emptyTextRecoveryCount, lengthRecoveryCount, inEmptyTextRecovery, toolsExecutedDuringWrapUp, softWrapUpCacheBusted>>

\* Bounded length-recovery turn (toolChoice="none", reasoning lowered to at most "low"):
\* model returns concise, non-truncated final text with no tool calls.
LengthRecoverySuccess ==
  /\ phase = "length_recovery"
  /\ turnCount < MaxTurns + 3
  /\ turnCount' = turnCount + 1
  /\ lastTurnTruncated' = FALSE
  /\ phase' = "done"
  /\ outcome' = "ok_length_recovery"
  /\ UNCHANGED <<hardWrapUpCount, emptyTextRecoveryCount, lengthRecoveryCount, inEmptyTextRecovery, toolsExecutedDuringWrapUp, softWrapUpCacheBusted, wrapUpReasoningUncapped>>

\* Bounded length-recovery turn: model emits non-truncated complete JSON plus a stray tool call.
LengthRecoveryJsonWithStrayTool ==
  /\ phase = "length_recovery"
  /\ turnCount < MaxTurns + 3
  /\ turnCount' = turnCount + 1
  /\ toolsExecutedDuringWrapUp' = IF BlockToolsOnWrapUp THEN toolsExecutedDuringWrapUp ELSE toolsExecutedDuringWrapUp + 1
  /\ lastTurnTruncated' = FALSE
  /\ phase' = "done"
  /\ outcome' = "ok_json_with_stray_tool"
  /\ UNCHANGED <<hardWrapUpCount, emptyTextRecoveryCount, lengthRecoveryCount, inEmptyTextRecovery, softWrapUpCacheBusted, wrapUpReasoningUncapped>>

\* Bounded length-recovery turn: model emits a tool call without complete JSON.
\* Tools are blocked and the session fails loudly (never publishes truncated output).
LengthRecoveryStubbornTool ==
  /\ phase = "length_recovery"
  /\ turnCount < MaxTurns + 3
  /\ turnCount' = turnCount + 1
  /\ toolsExecutedDuringWrapUp' = IF BlockToolsOnWrapUp THEN toolsExecutedDuringWrapUp ELSE toolsExecutedDuringWrapUp + 1
  /\ lastTurnTruncated' = TRUE
  /\ phase' = "failed"
  /\ outcome' = "truncated_or_error"
  /\ UNCHANGED <<hardWrapUpCount, emptyTextRecoveryCount, lengthRecoveryCount, inEmptyTextRecovery, softWrapUpCacheBusted, wrapUpReasoningUncapped>>

\* Bounded length-recovery turn: model hits stopReason="length", empty text, or
\* provider error. With UseLengthRecoveryCap=TRUE, always fail loudly (never
\* publish truncated output as done); without it, retry length_recovery again.
LengthRecoveryTruncatedOrError ==
  /\ phase = "length_recovery"
  /\ turnCount < MaxTurns + 3
  /\ lengthRecoveryCount < 3
  /\ turnCount' = turnCount + 1
  /\ lastTurnTruncated' = TRUE
  /\ IF UseLengthRecoveryCap
     THEN /\ phase' = "failed"
          /\ outcome' = "truncated_or_error"
          /\ UNCHANGED lengthRecoveryCount
     ELSE /\ phase' = "length_recovery"
          /\ lengthRecoveryCount' = lengthRecoveryCount + 1
          /\ UNCHANGED outcome
  /\ UNCHANGED <<hardWrapUpCount, emptyTextRecoveryCount, inEmptyTextRecovery, toolsExecutedDuringWrapUp, softWrapUpCacheBusted, wrapUpReasoningUncapped>>

Done ==
  /\ phase \in {"done", "failed"}
  /\ UNCHANGED vars

Next ==
  \/ InspectComplete
  \/ InspectToolTurn
  \/ InspectTruncatedToolTurn
  \/ InspectEmptyTextRecover
  \/ InspectLengthRecover
  \/ InspectAbortOrError
  \/ SoftWrapUpText
  \/ SoftWrapUpJsonWithStrayTool
  \/ SoftWrapUpToolOnlyPromote
  \/ SoftWrapUpEmpty
  \/ SoftWrapUpLengthRecover
  \/ SoftWrapUpTruncatedOrError
  \/ HardWrapUpSuccess
  \/ HardWrapUpJsonWithStrayTool
  \/ HardWrapUpStubbornTool
  \/ HardWrapUpEmptyOrError
  \/ LengthRecoverySuccess
  \/ LengthRecoveryJsonWithStrayTool
  \/ LengthRecoveryStubbornTool
  \/ LengthRecoveryTruncatedOrError
  \/ Done

NoToolExecutionInWrapUp ==
  toolsExecutedDuringWrapUp = 0

SoftWrapUpPreservesCache ==
  ~softWrapUpCacheBusted

WrapUpCapsReasoning ==
  ~wrapUpReasoningUncapped

HardWrapUpAtMostOnce ==
  hardWrapUpCount <= 1

EmptyTextRecoveryAtMostOnce ==
  emptyTextRecoveryCount <= 1

LengthRecoveryAtMostOnce ==
  lengthRecoveryCount <= 1

BoundedTurns ==
  turnCount <= MaxTurns + 1

TruncatedNeverSucceeds ==
  (phase = "done") => ~lastTurnTruncated

TerminalConsistency ==
  /\ (phase = "done" => outcome \in {"ok_text", "ok_json_with_stray_tool", "ok_hard_fallback", "ok_length_recovery"})
  /\ (phase = "failed" => outcome \in {"max_turns_exceeded", "empty_text_failed", "truncated_or_error"})

Spec == Init /\ [][Next]_vars
====

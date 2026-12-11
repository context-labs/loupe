---- MODULE Spec ----
(*
 * Formal model of the two-stage wrap-up loop in `piHarness`:
 *   - Stage 1 (soft wrap-up): entered at `turnCount = MaxTurns - 1` when
 *     `MaxTurns >= 2`. Preserves tools, thinking level, and omits
 *     `toolChoice: "none"` so provider KV prompt caches stay warm.
 *   - If Stage 1 produces final text (no tool calls) or a complete JSON object
 *     alongside a stray tool call, the session succeeds without executing tools.
 *   - If Stage 1 produces tool calls without a complete JSON object (and not
 *     error/aborted/length), all tool calls are blocked (never executed) and
 *     the loop promotes ONCE to Stage 2 (hard wrap-up) with `toolChoice: "none"`.
 *   - Stage 2 is strictly terminal: it succeeds on text (or complete JSON with
 *     stray tool call) and fails with `max_turns_exceeded` otherwise.
 *
 * Configuration toggles:
 *   PreserveCacheOnSoftWrapUp - FALSE models sending toolChoice="none" or
 *     changing thinkingLevel on Stage 1 (busting the KV prompt cache).
 *   UseHardFallbackCap - FALSE models forgetting the `!inHardWrapUpTurn` guard,
 *     allowing unbounded hard wrap-up retries on stubborn tool-calling models.
 *   BlockToolsOnWrapUp - FALSE models failing to block tool execution during
 *     wrap-up turns.
 *   UseEmptyTextRecoveryCap - FALSE models forgetting to transition into
 *     bounded wrap-up on empty-text recovery, allowing repeated empty-text
 *     nudges within the same session.
 *)
EXTENDS Naturals

CONSTANTS
  MaxTurns,
  PreserveCacheOnSoftWrapUp,
  UseHardFallbackCap,
  BlockToolsOnWrapUp,
  UseEmptyTextRecoveryCap

VARIABLES
  phase,
  turnCount,
  hardWrapUpCount,
  emptyTextRecoveryCount,
  inEmptyTextRecovery,
  toolsExecutedDuringWrapUp,
  softWrapUpCacheBusted,
  outcome

vars == <<phase, turnCount, hardWrapUpCount, emptyTextRecoveryCount, inEmptyTextRecovery, toolsExecutedDuringWrapUp, softWrapUpCacheBusted, outcome>>

TypeOK ==
  /\ phase \in {"inspect", "soft_wrapup", "hard_wrapup", "done", "failed"}
  /\ turnCount \in 0..(MaxTurns + 3)
  /\ hardWrapUpCount \in 0..3
  /\ emptyTextRecoveryCount \in 0..3
  /\ inEmptyTextRecovery \in BOOLEAN
  /\ toolsExecutedDuringWrapUp \in 0..2
  /\ softWrapUpCacheBusted \in BOOLEAN
  /\ outcome \in {
       "none",
       "ok_text",
       "ok_json_with_stray_tool",
       "ok_hard_fallback",
       "max_turns_exceeded",
       "empty_text_failed",
       "truncated_or_error"
     }

Init ==
  /\ phase = "inspect"
  /\ turnCount = 0
  /\ hardWrapUpCount = 0
  /\ emptyTextRecoveryCount = 0
  /\ inEmptyTextRecovery = FALSE
  /\ toolsExecutedDuringWrapUp = 0
  /\ softWrapUpCacheBusted = FALSE
  /\ outcome = "none"

\* Normal inspection turn ends cleanly with final text before reaching wrap-up.
InspectComplete ==
  /\ phase = "inspect"
  /\ turnCount < MaxTurns - 1
  /\ phase' = "done"
  /\ turnCount' = turnCount + 1
  /\ outcome' = "ok_text"
  /\ UNCHANGED <<hardWrapUpCount, emptyTextRecoveryCount, inEmptyTextRecovery, toolsExecutedDuringWrapUp, softWrapUpCacheBusted>>

\* Normal inspection turn executes tool calls and advances toward MaxTurns - 1.
InspectToolTurn ==
  /\ phase = "inspect"
  /\ turnCount < MaxTurns - 1
  /\ turnCount' = turnCount + 1
  /\ phase' = IF turnCount + 1 = MaxTurns - 1 THEN "soft_wrapup" ELSE "inspect"
  /\ UNCHANGED <<hardWrapUpCount, emptyTextRecoveryCount, inEmptyTextRecovery, toolsExecutedDuringWrapUp, softWrapUpCacheBusted, outcome>>

\* Normal inspection turn hits stopReason="length" with a truncated tool call:
\* pi-agent-core fails the tool call without executing it and advances the loop
\* (entering soft_wrapup if turnCount reaches MaxTurns - 1).
InspectTruncatedToolTurn ==
  /\ phase = "inspect"
  /\ turnCount < MaxTurns - 1
  /\ turnCount' = turnCount + 1
  /\ phase' = IF turnCount + 1 = MaxTurns - 1 THEN "soft_wrapup" ELSE "inspect"
  /\ UNCHANGED <<hardWrapUpCount, emptyTextRecoveryCount, inEmptyTextRecovery, toolsExecutedDuringWrapUp, softWrapUpCacheBusted, outcome>>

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
  /\ phase' = IF UseEmptyTextRecoveryCap \/ turnCount + 1 = MaxTurns - 1
              THEN "soft_wrapup"
              ELSE "inspect"
  /\ UNCHANGED <<hardWrapUpCount, toolsExecutedDuringWrapUp, softWrapUpCacheBusted, outcome>>

\* Normal inspection turn hits provider error, abort, or non-tool length truncation.
InspectAbortOrError ==
  /\ phase = "inspect"
  /\ turnCount < MaxTurns - 1
  /\ phase' = "failed"
  /\ turnCount' = turnCount + 1
  /\ outcome' = "truncated_or_error"
  /\ UNCHANGED <<hardWrapUpCount, emptyTextRecoveryCount, inEmptyTextRecovery, toolsExecutedDuringWrapUp, softWrapUpCacheBusted>>

\* Stage 1 (soft wrap-up): model obeys WRAP_UP_PROMPT and returns text with no tool calls.
SoftWrapUpText ==
  /\ phase = "soft_wrapup"
  /\ turnCount' = turnCount + 1
  /\ softWrapUpCacheBusted' = (softWrapUpCacheBusted \/ ~PreserveCacheOnSoftWrapUp)
  /\ phase' = "done"
  /\ outcome' = "ok_text"
  /\ UNCHANGED <<hardWrapUpCount, emptyTextRecoveryCount, inEmptyTextRecovery, toolsExecutedDuringWrapUp>>

\* Stage 1 (soft wrap-up): model emits complete JSON plus a stray tool call.
SoftWrapUpJsonWithStrayTool ==
  /\ phase = "soft_wrapup"
  /\ turnCount' = turnCount + 1
  /\ softWrapUpCacheBusted' = (softWrapUpCacheBusted \/ ~PreserveCacheOnSoftWrapUp)
  /\ toolsExecutedDuringWrapUp' = IF BlockToolsOnWrapUp THEN toolsExecutedDuringWrapUp ELSE toolsExecutedDuringWrapUp + 1
  /\ phase' = "done"
  /\ outcome' = "ok_json_with_stray_tool"
  /\ UNCHANGED <<hardWrapUpCount, emptyTextRecoveryCount, inEmptyTextRecovery>>

\* Stage 1 (soft wrap-up): model disobeys and emits tool calls without complete JSON.
\* Tools are blocked and the loop promotes once to Stage 2 (hard wrap-up).
SoftWrapUpToolOnlyPromote ==
  /\ phase = "soft_wrapup"
  /\ turnCount' = turnCount + 1
  /\ softWrapUpCacheBusted' = (softWrapUpCacheBusted \/ ~PreserveCacheOnSoftWrapUp)
  /\ toolsExecutedDuringWrapUp' = IF BlockToolsOnWrapUp THEN toolsExecutedDuringWrapUp ELSE toolsExecutedDuringWrapUp + 1
  /\ phase' = "hard_wrapup"
  /\ UNCHANGED <<hardWrapUpCount, emptyTextRecoveryCount, inEmptyTextRecovery, outcome>>

\* Stage 1 (soft wrap-up): model returns empty text (no tool calls) -> terminal failure.
\* Early empty-text recovery (turnCount < MaxTurns) reports empty_text_failed;
\* budget-limit wrap-up reports max_turns_exceeded.
SoftWrapUpEmpty ==
  /\ phase = "soft_wrapup"
  /\ turnCount' = turnCount + 1
  /\ softWrapUpCacheBusted' = (softWrapUpCacheBusted \/ ~PreserveCacheOnSoftWrapUp)
  /\ phase' = "failed"
  /\ outcome' = IF inEmptyTextRecovery /\ (turnCount + 1) < MaxTurns
                THEN "empty_text_failed"
                ELSE "max_turns_exceeded"
  /\ UNCHANGED <<hardWrapUpCount, emptyTextRecoveryCount, inEmptyTextRecovery, toolsExecutedDuringWrapUp>>

\* Stage 1 (soft wrap-up): model hits length truncation, provider error, or abort.
\* Must NOT promote to Stage 2.
SoftWrapUpTruncatedOrError ==
  /\ phase = "soft_wrapup"
  /\ turnCount' = turnCount + 1
  /\ softWrapUpCacheBusted' = (softWrapUpCacheBusted \/ ~PreserveCacheOnSoftWrapUp)
  /\ phase' = "failed"
  /\ outcome' = "truncated_or_error"
  /\ UNCHANGED <<hardWrapUpCount, emptyTextRecoveryCount, inEmptyTextRecovery, toolsExecutedDuringWrapUp>>

\* Stage 2 (hard wrap-up, toolChoice="none"): model produces text (or complete JSON + stray tool).
HardWrapUpSuccess ==
  /\ phase = "hard_wrapup"
  /\ turnCount < MaxTurns + 3
  /\ hardWrapUpCount < 3
  /\ turnCount' = turnCount + 1
  /\ hardWrapUpCount' = hardWrapUpCount + 1
  /\ phase' = "done"
  /\ outcome' = "ok_hard_fallback"
  /\ UNCHANGED <<emptyTextRecoveryCount, inEmptyTextRecovery, toolsExecutedDuringWrapUp, softWrapUpCacheBusted>>

\* Stage 2 (hard wrap-up): model emits complete JSON plus stray tool call.
HardWrapUpJsonWithStrayTool ==
  /\ phase = "hard_wrapup"
  /\ turnCount < MaxTurns + 3
  /\ hardWrapUpCount < 3
  /\ turnCount' = turnCount + 1
  /\ hardWrapUpCount' = hardWrapUpCount + 1
  /\ toolsExecutedDuringWrapUp' = IF BlockToolsOnWrapUp THEN toolsExecutedDuringWrapUp ELSE toolsExecutedDuringWrapUp + 1
  /\ phase' = "done"
  /\ outcome' = "ok_json_with_stray_tool"
  /\ UNCHANGED <<emptyTextRecoveryCount, inEmptyTextRecovery, softWrapUpCacheBusted>>

\* Stage 2 (hard wrap-up): stubborn model still emits tool calls without complete JSON.
\* With UseHardFallbackCap=TRUE, terminate; without it, retry again.
HardWrapUpStubbornTool ==
  /\ phase = "hard_wrapup"
  /\ turnCount < MaxTurns + 3
  /\ hardWrapUpCount < 3
  /\ turnCount' = turnCount + 1
  /\ hardWrapUpCount' = hardWrapUpCount + 1
  /\ toolsExecutedDuringWrapUp' = IF BlockToolsOnWrapUp THEN toolsExecutedDuringWrapUp ELSE toolsExecutedDuringWrapUp + 1
  /\ IF UseHardFallbackCap
     THEN /\ phase' = "failed"
          /\ outcome' = IF inEmptyTextRecovery /\ (turnCount + 1) < MaxTurns
                        THEN "empty_text_failed"
                        ELSE "max_turns_exceeded"
     ELSE /\ phase' = "hard_wrapup"
          /\ UNCHANGED outcome
  /\ UNCHANGED <<emptyTextRecoveryCount, inEmptyTextRecovery, softWrapUpCacheBusted>>

\* Stage 2 (hard wrap-up): model returns empty text or hits error/truncation.
HardWrapUpEmptyOrError ==
  /\ phase = "hard_wrapup"
  /\ turnCount < MaxTurns + 3
  /\ hardWrapUpCount < 3
  /\ turnCount' = turnCount + 1
  /\ hardWrapUpCount' = hardWrapUpCount + 1
  /\ phase' = "failed"
  /\ \E errOutcome \in {
       IF inEmptyTextRecovery /\ (turnCount + 1) < MaxTurns
       THEN "empty_text_failed"
       ELSE "max_turns_exceeded",
       "truncated_or_error"
     }:
       outcome' = errOutcome
  /\ UNCHANGED <<emptyTextRecoveryCount, inEmptyTextRecovery, toolsExecutedDuringWrapUp, softWrapUpCacheBusted>>

Done ==
  /\ phase \in {"done", "failed"}
  /\ UNCHANGED vars

Next ==
  \/ InspectComplete
  \/ InspectToolTurn
  \/ InspectTruncatedToolTurn
  \/ InspectEmptyTextRecover
  \/ InspectAbortOrError
  \/ SoftWrapUpText
  \/ SoftWrapUpJsonWithStrayTool
  \/ SoftWrapUpToolOnlyPromote
  \/ SoftWrapUpEmpty
  \/ SoftWrapUpTruncatedOrError
  \/ HardWrapUpSuccess
  \/ HardWrapUpJsonWithStrayTool
  \/ HardWrapUpStubbornTool
  \/ HardWrapUpEmptyOrError
  \/ Done

NoToolExecutionInWrapUp ==
  toolsExecutedDuringWrapUp = 0

SoftWrapUpPreservesCache ==
  ~softWrapUpCacheBusted

HardWrapUpAtMostOnce ==
  hardWrapUpCount <= 1

EmptyTextRecoveryAtMostOnce ==
  emptyTextRecoveryCount <= 1

BoundedTurns ==
  turnCount <= MaxTurns + 1

TerminalConsistency ==
  /\ (phase = "done" => outcome \in {"ok_text", "ok_json_with_stray_tool", "ok_hard_fallback"})
  /\ (phase = "failed" => outcome \in {"max_turns_exceeded", "empty_text_failed", "truncated_or_error"})

Spec == Init /\ [][Next]_vars
====

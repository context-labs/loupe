---- MODULE Spec ----
(*
 * Formal model of Loupe's verify-outcome-by-lane and check-run lifecycle
 * (`packages/core/src/index.ts`, `packages/core/src/check-run.ts`).
 *
 * Models:
 *   1. Check-run lifecycle: none -> in_progress -> completed{success|neutral|action_required}
 *      with in-place update by checkRunId (no duplicate check runs) and crash finalization.
 *   2. Verification outcomes across majority and minority lanes:
 *      - majority lane verification (passed | failed)
 *      - minority single-model blocker lane: primary verifier attempt + 1 shard retry,
 *        optional fallback to a non-author panel verifier, and fail-safe inline surfacing
 *        at non-blocking posture if all verifiers fail.
 *
 * Configuration toggles compare the pre-fix protocol against the fixed one:
 *   DegradedForcesNeutral    - degraded/unverified runs conclude neutral, never success
 *   FinalizeOnCrash          - crashed runs finalize an in_progress check run to neutral
 *   SurfaceUnverifiedBlocker - unverified minority blockers surface inline (non-blocking)
 *   AllowFallbackVerifier    - failed primary minority verifier falls back to a panel leg
 *)
EXTENDS Naturals

CONSTANTS
  DegradedForcesNeutral,
  FinalizeOnCrash,
  SurfaceUnverifiedBlocker,
  AllowFallbackVerifier

VARIABLES
  phase,                     \* "init" | "running" | "crashed" | "done"
  checkState,                \* "none" | "in_progress" | "completed"
  conclusion,                \* "none" | "success" | "neutral" | "action_required"
  checkRunCount,             \* 0 | 1 | 2 (must stay <= 1 via in-place update)
  hasMajorityBlocker,        \* BOOLEAN
  hasMinorityBlocker,        \* BOOLEAN
  legDegraded,               \* BOOLEAN (e.g. ensemble leg failure or headless fallback)
  majorityVerify,            \* "none" | "pending" | "passed" | "failed"
  minorityAttempt,           \* 0 | 1 | 2 (primary verifier shard attempts)
  minorityFallbackTried,     \* BOOLEAN
  minorityVerify,            \* "none" | "pending" | "passed_confirmed" | "passed_rejected" | "failed"
  unverifiedBlockerSurfaced, \* BOOLEAN
  degraded                   \* BOOLEAN

vars == <<phase, checkState, conclusion, checkRunCount, hasMajorityBlocker,
          hasMinorityBlocker, legDegraded, majorityVerify, minorityAttempt,
          minorityFallbackTried, minorityVerify, unverifiedBlockerSurfaced,
          degraded>>

TypeOK ==
  /\ phase \in {"init", "running", "crashed", "done"}
  /\ checkState \in {"none", "in_progress", "completed"}
  /\ conclusion \in {"none", "success", "neutral", "action_required"}
  /\ checkRunCount \in {0, 1, 2}
  /\ hasMajorityBlocker \in BOOLEAN
  /\ hasMinorityBlocker \in BOOLEAN
  /\ legDegraded \in BOOLEAN
  /\ majorityVerify \in {"none", "pending", "passed", "failed"}
  /\ minorityAttempt \in {0, 1, 2}
  /\ minorityFallbackTried \in BOOLEAN
  /\ minorityVerify \in {"none", "pending", "passed_confirmed", "passed_rejected", "failed"}
  /\ unverifiedBlockerSurfaced \in BOOLEAN
  /\ degraded \in BOOLEAN

Init ==
  /\ phase = "init"
  /\ checkState = "none"
  /\ conclusion = "none"
  /\ checkRunCount = 0
  /\ hasMajorityBlocker \in BOOLEAN
  /\ hasMinorityBlocker \in BOOLEAN
  /\ legDegraded \in BOOLEAN
  /\ majorityVerify = "none"
  /\ minorityAttempt = 0
  /\ minorityFallbackTried = FALSE
  /\ minorityVerify = "none"
  /\ unverifiedBlockerSurfaced = FALSE
  /\ degraded = FALSE

\* Start review: create a single in_progress check run and enqueue verify lanes.
StartRun ==
  /\ phase = "init"
  /\ phase' = "running"
  /\ checkState' = "in_progress"
  /\ checkRunCount' = 1
  /\ majorityVerify' = IF hasMajorityBlocker THEN "pending" ELSE "none"
  /\ minorityVerify' = IF hasMinorityBlocker THEN "pending" ELSE "none"
  /\ degraded' = legDegraded
  /\ UNCHANGED <<conclusion, hasMajorityBlocker, hasMinorityBlocker, legDegraded,
                 minorityAttempt, minorityFallbackTried, unverifiedBlockerSurfaced>>

\* Majority verification lane completes (pass or fail).
MajorityVerifyPass ==
  /\ phase = "running"
  /\ majorityVerify = "pending"
  /\ majorityVerify' = "passed"
  /\ UNCHANGED <<phase, checkState, conclusion, checkRunCount, hasMajorityBlocker,
                 hasMinorityBlocker, legDegraded, minorityAttempt,
                 minorityFallbackTried, minorityVerify, unverifiedBlockerSurfaced,
                 degraded>>

MajorityVerifyFail ==
  /\ phase = "running"
  /\ majorityVerify = "pending"
  /\ majorityVerify' = "failed"
  /\ degraded' = TRUE
  /\ UNCHANGED <<phase, checkState, conclusion, checkRunCount, hasMajorityBlocker,
                 hasMinorityBlocker, legDegraded, minorityAttempt,
                 minorityFallbackTried, minorityVerify, unverifiedBlockerSurfaced>>

\* Minority lane: primary/explicit verifier succeeds (confirms or rejects blocker)
\* on attempt 1 or on shard retry attempt 2.
MinorityPrimaryPass(verdict) ==
  /\ phase = "running"
  /\ minorityVerify = "pending"
  /\ minorityAttempt < 2
  /\ verdict \in {"passed_confirmed", "passed_rejected"}
  /\ minorityAttempt' = minorityAttempt + 1
  /\ minorityVerify' = verdict
  /\ UNCHANGED <<phase, checkState, conclusion, checkRunCount, hasMajorityBlocker,
                 hasMinorityBlocker, legDegraded, majorityVerify,
                 minorityFallbackTried, unverifiedBlockerSurfaced, degraded>>

\* Minority lane: primary verifier attempt 1 fails transiently -> retry once.
MinorityPrimaryFailRetry ==
  /\ phase = "running"
  /\ minorityVerify = "pending"
  /\ minorityAttempt = 0
  /\ minorityAttempt' = 1
  /\ UNCHANGED <<phase, checkState, conclusion, checkRunCount, hasMajorityBlocker,
                 hasMinorityBlocker, legDegraded, majorityVerify,
                 minorityFallbackTried, minorityVerify, unverifiedBlockerSurfaced,
                 degraded>>

\* Minority lane: primary verifier fails its second attempt too.
\* If AllowFallbackVerifier = TRUE, non-author panel fallback is attempted next;
\* otherwise minority verification ends in failed state immediately.
MinorityPrimaryExhausted ==
  /\ phase = "running"
  /\ minorityVerify = "pending"
  /\ minorityAttempt = 1
  /\ minorityAttempt' = 2
  /\ IF AllowFallbackVerifier
     THEN UNCHANGED <<minorityVerify, unverifiedBlockerSurfaced, degraded>>
     ELSE /\ minorityVerify' = "failed"
          /\ degraded' = TRUE
          /\ unverifiedBlockerSurfaced' = SurfaceUnverifiedBlocker
  /\ UNCHANGED <<phase, checkState, conclusion, checkRunCount, hasMajorityBlocker,
                 hasMinorityBlocker, legDegraded, majorityVerify,
                 minorityFallbackTried>>

\* Minority lane: non-author panel fallback verifier succeeds.
MinorityFallbackPass(verdict) ==
  /\ phase = "running"
  /\ AllowFallbackVerifier = TRUE
  /\ minorityVerify = "pending"
  /\ minorityAttempt = 2
  /\ minorityFallbackTried = FALSE
  /\ verdict \in {"passed_confirmed", "passed_rejected"}
  /\ minorityFallbackTried' = TRUE
  /\ minorityVerify' = verdict
  /\ UNCHANGED <<phase, checkState, conclusion, checkRunCount, hasMajorityBlocker,
                 hasMinorityBlocker, legDegraded, majorityVerify,
                 minorityAttempt, unverifiedBlockerSurfaced, degraded>>

\* Minority lane: non-author panel fallback verifier also fails (total failure).
MinorityFallbackFail ==
  /\ phase = "running"
  /\ AllowFallbackVerifier = TRUE
  /\ minorityVerify = "pending"
  /\ minorityAttempt = 2
  /\ minorityFallbackTried = FALSE
  /\ minorityFallbackTried' = TRUE
  /\ minorityVerify' = "failed"
  /\ degraded' = TRUE
  /\ unverifiedBlockerSurfaced' = SurfaceUnverifiedBlocker
  /\ UNCHANGED <<phase, checkState, conclusion, checkRunCount, hasMajorityBlocker,
                 hasMinorityBlocker, legDegraded, majorityVerify,
                 minorityAttempt>>

\* Normal finalization once all verification lanes have settled.
\* Updates the existing in_progress check run in place (checkRunCount stays 1).
FinalizeNormal ==
  /\ phase = "running"
  /\ majorityVerify # "pending"
  /\ minorityVerify # "pending"
  /\ LET hasConfirmedBlocker ==
           hasMajorityBlocker \/ minorityVerify = "passed_confirmed"
         effectiveDegraded ==
           degraded \/ legDegraded \/ majorityVerify = "failed" \/ minorityVerify = "failed"
         nextConclusion ==
           IF hasConfirmedBlocker THEN "action_required"
           ELSE IF DegradedForcesNeutral /\ effectiveDegraded THEN "neutral"
           ELSE "success"
     IN /\ phase' = "done"
        /\ checkState' = "completed"
        /\ conclusion' = nextConclusion
        /\ degraded' = effectiveDegraded
  /\ UNCHANGED <<checkRunCount, hasMajorityBlocker, hasMinorityBlocker,
                 legDegraded, majorityVerify, minorityAttempt,
                 minorityFallbackTried, minorityVerify, unverifiedBlockerSurfaced>>

\* Unhandled crash during review execution.
CrashDuringRun ==
  /\ phase = "running"
  /\ phase' = "crashed"
  /\ degraded' = TRUE
  /\ UNCHANGED <<checkState, conclusion, checkRunCount, hasMajorityBlocker,
                 hasMinorityBlocker, legDegraded, majorityVerify,
                 minorityAttempt, minorityFallbackTried, minorityVerify,
                 unverifiedBlockerSurfaced>>

\* Crash handler finalizes the in_progress check run to neutral (when enabled).
HandleCrash ==
  /\ phase = "crashed"
  /\ phase' = "done"
  /\ IF FinalizeOnCrash
     THEN /\ checkState' = "completed"
          /\ conclusion' = "neutral"
     ELSE UNCHANGED <<checkState, conclusion>>
  /\ UNCHANGED <<checkRunCount, hasMajorityBlocker, hasMinorityBlocker,
                 legDegraded, majorityVerify, minorityAttempt,
                 minorityFallbackTried, minorityVerify, unverifiedBlockerSurfaced,
                 degraded>>

Stutter ==
  /\ phase = "done"
  /\ UNCHANGED vars

Next ==
  \/ StartRun
  \/ MajorityVerifyPass
  \/ MajorityVerifyFail
  \/ \E v \in {"passed_confirmed", "passed_rejected"} : MinorityPrimaryPass(v)
  \/ MinorityPrimaryFailRetry
  \/ MinorityPrimaryExhausted
  \/ \E v \in {"passed_confirmed", "passed_rejected"} : MinorityFallbackPass(v)
  \/ MinorityFallbackFail
  \/ FinalizeNormal
  \/ CrashDuringRun
  \/ HandleCrash
  \/ Stutter

Spec == Init /\ [][Next]_vars

\* --- Safety Invariants ---

\* Updating in place via checkRunId never creates a second check run.
SingleCheckRun ==
  checkRunCount <= 1

\* Degraded or unverified runs NEVER conclude success.
DegradedNeverSuccess ==
  (checkState = "completed" /\ degraded) => conclusion # "success"

\* Every terminated run (including crashed runs) finalizes out of in_progress.
TerminalFinalizesCheckRun ==
  (phase = "done" /\ checkState # "none") => checkState = "completed"

\* When verification of a single-model minority blocker fails, the blocker is
\* surfaced inline with degraded posture and never hidden behind a green check.
MinorityBlockerNotSilentlyBuried ==
  (phase = "done" /\ hasMinorityBlocker /\ minorityVerify = "failed")
    => (unverifiedBlockerSurfaced /\ conclusion # "success")

\* An unverified minority blocker does not escalate to action_required on its own.
UnverifiedBlockerNonBlocking ==
  (phase = "done" /\ ~hasMajorityBlocker /\ minorityVerify = "failed")
    => conclusion # "action_required"

====

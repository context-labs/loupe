---- MODULE Spec ----
(*
 * Formal model of Loupe's verify-outcome-by-lane and check-run lifecycle
 * (`packages/core/src/index.ts`, `packages/core/src/check-run.ts`).
 *
 * Models:
 *   1. Check-run lifecycle: none -> in_progress -> completed{success|neutral|action_required}
 *      with in-place update by checkRunId (no duplicate check runs) and crash finalization.
 *   2. Verification outcomes across majority and minority lanes:
 *      - majority lane (findings + concerns): primary verifier attempt + 1 shard retry,
 *        bounded 1-hop fallback to another panel leg when available (never reusing an
 *        excluded default verifier), and fail-open degraded posture if all verifiers fail.
 *      - minority single-model blocker lane: primary verifier attempt + 1 shard retry,
 *        bounded 1-hop fallback to a non-author panel verifier, and fail-safe inline surfacing
 *        at non-blocking posture if all verifiers fail.
 *
 * Configuration toggles compare the pre-fix protocol against the fixed one:
 *   DegradedForcesNeutral         - degraded/unverified runs conclude neutral, never success
 *   FinalizeOnCrash               - crashed runs finalize an in_progress check run to neutral
 *   SurfaceUnverifiedBlocker      - unverified minority blockers surface inline (non-blocking)
 *   AllowFallbackVerifier         - failed primary verifier falls back once to another panel leg
 *   RejectExcludedDefaultFallback - fallback never returns defaultVerifier when it matches excluded target
 *)
EXTENDS Naturals

CONSTANTS
  DegradedForcesNeutral,
  FinalizeOnCrash,
  SurfaceUnverifiedBlocker,
  AllowFallbackVerifier,
  RejectExcludedDefaultFallback

VARIABLES
  phase,                         \* "init" | "running" | "crashed" | "done"
  checkState,                    \* "none" | "in_progress" | "completed"
  conclusion,                    \* "none" | "success" | "neutral" | "action_required"
  checkRunCount,                 \* 0 | 1 | 2 (must stay <= 1 via in-place update)
  hasMajorityFinding,            \* BOOLEAN (any majority finding or concern)
  hasMajorityBlocker,            \* BOOLEAN (implies hasMajorityFinding)
  hasMinorityBlocker,            \* BOOLEAN
  hasFallbackLeg,                \* BOOLEAN (another non-excluded panel leg exists)
  legDegraded,                   \* BOOLEAN (e.g. ensemble leg failure or headless fallback)
  majorityAttempt,               \* 0 | 1 | 2 (primary verifier shard attempts)
  majorityFallbackTried,         \* BOOLEAN
  majorityFallbackReusedPrimary, \* BOOLEAN (true only under the excluded-default bug)
  majorityVerify,                \* "none" | "pending" | "passed" | "failed"
  minorityAttempt,               \* 0 | 1 | 2 (primary verifier shard attempts)
  minorityFallbackTried,         \* BOOLEAN
  minorityVerify,                \* "none" | "pending" | "passed_confirmed" | "passed_rejected" | "failed"
  unverifiedBlockerSurfaced,     \* BOOLEAN
  degraded                       \* BOOLEAN

vars == <<phase, checkState, conclusion, checkRunCount, hasMajorityFinding,
          hasMajorityBlocker, hasMinorityBlocker, hasFallbackLeg, legDegraded,
          majorityAttempt, majorityFallbackTried, majorityFallbackReusedPrimary,
          majorityVerify, minorityAttempt, minorityFallbackTried,
          minorityVerify, unverifiedBlockerSurfaced, degraded>>

TypeOK ==
  /\ phase \in {"init", "running", "crashed", "done"}
  /\ checkState \in {"none", "in_progress", "completed"}
  /\ conclusion \in {"none", "success", "neutral", "action_required"}
  /\ checkRunCount \in {0, 1, 2}
  /\ hasMajorityFinding \in BOOLEAN
  /\ hasMajorityBlocker \in BOOLEAN
  /\ hasMinorityBlocker \in BOOLEAN
  /\ hasFallbackLeg \in BOOLEAN
  /\ legDegraded \in BOOLEAN
  /\ majorityAttempt \in {0, 1, 2}
  /\ majorityFallbackTried \in BOOLEAN
  /\ majorityFallbackReusedPrimary \in BOOLEAN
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
  /\ hasMajorityFinding \in BOOLEAN
  /\ hasMajorityBlocker \in BOOLEAN
  /\ hasMajorityBlocker => hasMajorityFinding
  /\ hasMinorityBlocker \in BOOLEAN
  /\ hasFallbackLeg \in BOOLEAN
  /\ legDegraded \in BOOLEAN
  /\ majorityAttempt = 0
  /\ majorityFallbackTried = FALSE
  /\ majorityFallbackReusedPrimary = FALSE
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
  /\ majorityVerify' = IF hasMajorityFinding THEN "pending" ELSE "none"
  /\ minorityVerify' = IF hasMinorityBlocker THEN "pending" ELSE "none"
  /\ degraded' = legDegraded
  /\ UNCHANGED <<conclusion, hasMajorityFinding, hasMajorityBlocker,
                 hasMinorityBlocker, hasFallbackLeg, legDegraded,
                 majorityAttempt, majorityFallbackTried,
                 majorityFallbackReusedPrimary, minorityAttempt,
                 minorityFallbackTried, unverifiedBlockerSurfaced>>

\* Majority lane: primary verifier succeeds on attempt 1 or shard retry attempt 2.
MajorityPrimaryPass ==
  /\ phase = "running"
  /\ majorityVerify = "pending"
  /\ majorityAttempt < 2
  /\ majorityAttempt' = majorityAttempt + 1
  /\ majorityVerify' = "passed"
  /\ UNCHANGED <<phase, checkState, conclusion, checkRunCount,
                 hasMajorityFinding, hasMajorityBlocker, hasMinorityBlocker,
                 hasFallbackLeg, legDegraded, majorityFallbackTried,
                 majorityFallbackReusedPrimary, minorityAttempt,
                 minorityFallbackTried, minorityVerify,
                 unverifiedBlockerSurfaced, degraded>>

\* Majority lane: primary verifier attempt 1 fails transiently -> retry once.
MajorityPrimaryFailRetry ==
  /\ phase = "running"
  /\ majorityVerify = "pending"
  /\ majorityAttempt = 0
  /\ majorityAttempt' = 1
  /\ UNCHANGED <<phase, checkState, conclusion, checkRunCount,
                 hasMajorityFinding, hasMajorityBlocker, hasMinorityBlocker,
                 hasFallbackLeg, legDegraded, majorityFallbackTried,
                 majorityFallbackReusedPrimary, majorityVerify,
                 minorityAttempt, minorityFallbackTried, minorityVerify,
                 unverifiedBlockerSurfaced, degraded>>

\* Majority lane: primary verifier fails its second attempt too.
\* If AllowFallbackVerifier /\ hasFallbackLeg, another panel leg is tried next.
\* Without a distinct fallback leg, RejectExcludedDefaultFallback prevents
\* falling back to defaultVerifier when it matches the excluded primary target.
MajorityPrimaryExhausted ==
  /\ phase = "running"
  /\ majorityVerify = "pending"
  /\ majorityAttempt = 1
  /\ majorityAttempt' = 2
  /\ IF AllowFallbackVerifier /\ hasFallbackLeg
     THEN UNCHANGED <<majorityVerify, majorityFallbackReusedPrimary, degraded>>
     ELSE IF AllowFallbackVerifier /\ ~hasFallbackLeg /\ ~RejectExcludedDefaultFallback
          THEN /\ majorityFallbackReusedPrimary' = TRUE
               /\ majorityVerify' = "failed"
               /\ degraded' = TRUE
          ELSE /\ majorityVerify' = "failed"
               /\ degraded' = TRUE
               /\ UNCHANGED majorityFallbackReusedPrimary
  /\ UNCHANGED <<phase, checkState, conclusion, checkRunCount,
                 hasMajorityFinding, hasMajorityBlocker, hasMinorityBlocker,
                 hasFallbackLeg, legDegraded, majorityFallbackTried,
                 minorityAttempt, minorityFallbackTried, minorityVerify,
                 unverifiedBlockerSurfaced>>

\* Majority lane: bounded 1-hop panel fallback verifier succeeds cleanly.
MajorityFallbackPass ==
  /\ phase = "running"
  /\ AllowFallbackVerifier = TRUE
  /\ hasFallbackLeg = TRUE
  /\ majorityVerify = "pending"
  /\ majorityAttempt = 2
  /\ majorityFallbackTried = FALSE
  /\ majorityFallbackTried' = TRUE
  /\ majorityVerify' = "passed"
  /\ UNCHANGED <<phase, checkState, conclusion, checkRunCount,
                 hasMajorityFinding, hasMajorityBlocker, hasMinorityBlocker,
                 hasFallbackLeg, legDegraded, majorityAttempt,
                 majorityFallbackReusedPrimary, minorityAttempt,
                 minorityFallbackTried, minorityVerify,
                 unverifiedBlockerSurfaced, degraded>>

\* Majority lane: bounded 1-hop panel fallback verifier also fails -> fail open and degrade.
MajorityFallbackFail ==
  /\ phase = "running"
  /\ AllowFallbackVerifier = TRUE
  /\ hasFallbackLeg = TRUE
  /\ majorityVerify = "pending"
  /\ majorityAttempt = 2
  /\ majorityFallbackTried = FALSE
  /\ majorityFallbackTried' = TRUE
  /\ majorityVerify' = "failed"
  /\ degraded' = TRUE
  /\ UNCHANGED <<phase, checkState, conclusion, checkRunCount,
                 hasMajorityFinding, hasMajorityBlocker, hasMinorityBlocker,
                 hasFallbackLeg, legDegraded, majorityAttempt,
                 majorityFallbackReusedPrimary, minorityAttempt,
                 minorityFallbackTried, minorityVerify,
                 unverifiedBlockerSurfaced>>

\* Minority lane: primary/explicit verifier succeeds (confirms or rejects blocker)
\* on attempt 1 or on shard retry attempt 2.
MinorityPrimaryPass(verdict) ==
  /\ phase = "running"
  /\ minorityVerify = "pending"
  /\ minorityAttempt < 2
  /\ verdict \in {"passed_confirmed", "passed_rejected"}
  /\ minorityAttempt' = minorityAttempt + 1
  /\ minorityVerify' = verdict
  /\ UNCHANGED <<phase, checkState, conclusion, checkRunCount,
                 hasMajorityFinding, hasMajorityBlocker, hasMinorityBlocker,
                 hasFallbackLeg, legDegraded, majorityAttempt,
                 majorityFallbackTried, majorityFallbackReusedPrimary,
                 majorityVerify, minorityFallbackTried,
                 unverifiedBlockerSurfaced, degraded>>

\* Minority lane: primary verifier attempt 1 fails transiently -> retry once.
MinorityPrimaryFailRetry ==
  /\ phase = "running"
  /\ minorityVerify = "pending"
  /\ minorityAttempt = 0
  /\ minorityAttempt' = 1
  /\ UNCHANGED <<phase, checkState, conclusion, checkRunCount,
                 hasMajorityFinding, hasMajorityBlocker, hasMinorityBlocker,
                 hasFallbackLeg, legDegraded, majorityAttempt,
                 majorityFallbackTried, majorityFallbackReusedPrimary,
                 majorityVerify, minorityFallbackTried, minorityVerify,
                 unverifiedBlockerSurfaced, degraded>>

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
  /\ UNCHANGED <<phase, checkState, conclusion, checkRunCount,
                 hasMajorityFinding, hasMajorityBlocker, hasMinorityBlocker,
                 hasFallbackLeg, legDegraded, majorityAttempt,
                 majorityFallbackTried, majorityFallbackReusedPrimary,
                 majorityVerify, minorityFallbackTried>>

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
  /\ UNCHANGED <<phase, checkState, conclusion, checkRunCount,
                 hasMajorityFinding, hasMajorityBlocker, hasMinorityBlocker,
                 hasFallbackLeg, legDegraded, majorityAttempt,
                 majorityFallbackTried, majorityFallbackReusedPrimary,
                 majorityVerify, minorityAttempt, unverifiedBlockerSurfaced,
                 degraded>>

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
  /\ UNCHANGED <<phase, checkState, conclusion, checkRunCount,
                 hasMajorityFinding, hasMajorityBlocker, hasMinorityBlocker,
                 hasFallbackLeg, legDegraded, majorityAttempt,
                 majorityFallbackTried, majorityFallbackReusedPrimary,
                 majorityVerify, minorityAttempt>>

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
  /\ UNCHANGED <<checkRunCount, hasMajorityFinding, hasMajorityBlocker,
                 hasMinorityBlocker, hasFallbackLeg, legDegraded,
                 majorityAttempt, majorityFallbackTried,
                 majorityFallbackReusedPrimary, majorityVerify,
                 minorityAttempt, minorityFallbackTried, minorityVerify,
                 unverifiedBlockerSurfaced>>

\* Unhandled crash during review execution.
CrashDuringRun ==
  /\ phase = "running"
  /\ phase' = "crashed"
  /\ degraded' = TRUE
  /\ UNCHANGED <<checkState, conclusion, checkRunCount, hasMajorityFinding,
                 hasMajorityBlocker, hasMinorityBlocker, hasFallbackLeg,
                 legDegraded, majorityAttempt, majorityFallbackTried,
                 majorityFallbackReusedPrimary, majorityVerify,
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
  /\ UNCHANGED <<checkRunCount, hasMajorityFinding, hasMajorityBlocker,
                 hasMinorityBlocker, hasFallbackLeg, legDegraded,
                 majorityAttempt, majorityFallbackTried,
                 majorityFallbackReusedPrimary, majorityVerify,
                 minorityAttempt, minorityFallbackTried, minorityVerify,
                 unverifiedBlockerSurfaced, degraded>>

Stutter ==
  /\ phase = "done"
  /\ UNCHANGED vars

Next ==
  \/ StartRun
  \/ MajorityPrimaryPass
  \/ MajorityPrimaryFailRetry
  \/ MajorityPrimaryExhausted
  \/ MajorityFallbackPass
  \/ MajorityFallbackFail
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

\* Majority fallback never re-runs the excluded primary/default verifier.
FallbackNeverReusesExcludedPrimary ==
  ~majorityFallbackReusedPrimary

\* A failed majority verification always leaves the finalized run degraded and non-success.
MajorityFailedIsDegraded ==
  (phase = "done" /\ majorityVerify = "failed")
    => (degraded /\ conclusion # "success")

====

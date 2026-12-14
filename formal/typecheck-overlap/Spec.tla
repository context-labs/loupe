---- MODULE Spec ----
(*
 * Formal model of overlapped verifyCommand execution in produceReviewCore
 * (`packages/core/src/index.ts`).
 *
 * Models:
 *   - Eager launch of runTypeCheck before prep and primary LLM reviewers.
 *   - When verifyEnabled = TRUE: primary reviewers run concurrently with
 *     runTypeCheck without blocking; typeCheck is awaited before verification.
 *     If typeCheck completes with real diagnostics, a focused follow-up pass
 *     (or a fallback blocker concern on follow-up failure) surfaces them before
 *     verification.
 *   - When verifyEnabled = FALSE: primary awaits typeCheck before starting so
 *     the sole LLM pass receives compiler ground truth directly.
 *   - Early exit / primary failure aborts any still-running typeCheck waiter in
 *     finally so no child process is orphaned.
 *
 * Configuration toggles compare the fixed protocol against broken variants:
 *   RunFollowUpOnDiagnostics   - surface late compiler diagnostics via follow-up/fallback
 *   AbortTypeCheckOnEarlyExit  - abort in-flight typeCheck waiter in finally on early exit
 *)
EXTENDS Naturals

CONSTANTS
  RunFollowUpOnDiagnostics,
  AbortTypeCheckOnEarlyExit

VARIABLES
  phase,               \* "init" | "active" | "done" | "aborted"
  verifyEnabled,       \* BOOLEAN
  typeCheckState,      \* "idle" | "running" | "clean" | "diagnostics" | "skipped" | "aborted"
  primaryState,        \* "idle" | "running" | "done" | "failed"
  followUpState,       \* "none" | "done" | "fallback" | "skipped"
  verifyState,         \* "none" | "done"
  primarySawTypeCheck, \* BOOLEAN
  verifySawTypeCheck,  \* BOOLEAN
  diagnosticsSurfaced  \* BOOLEAN

vars == <<phase, verifyEnabled, typeCheckState, primaryState, followUpState,
          verifyState, primarySawTypeCheck, verifySawTypeCheck, diagnosticsSurfaced>>

TypeCheckSettled == typeCheckState \in {"clean", "diagnostics", "skipped", "aborted"}

TypeOK ==
  /\ phase \in {"init", "active", "done", "aborted"}
  /\ verifyEnabled \in BOOLEAN
  /\ typeCheckState \in {"idle", "running", "clean", "diagnostics", "skipped", "aborted"}
  /\ primaryState \in {"idle", "running", "done", "failed"}
  /\ followUpState \in {"none", "done", "fallback", "skipped"}
  /\ verifyState \in {"none", "done"}
  /\ primarySawTypeCheck \in BOOLEAN
  /\ verifySawTypeCheck \in BOOLEAN
  /\ diagnosticsSurfaced \in BOOLEAN

Init ==
  /\ phase = "init"
  /\ verifyEnabled \in BOOLEAN
  /\ typeCheckState = "idle"
  /\ primaryState = "idle"
  /\ followUpState = "none"
  /\ verifyState = "none"
  /\ primarySawTypeCheck = FALSE
  /\ verifySawTypeCheck = FALSE
  /\ diagnosticsSurfaced = FALSE

\* Start review and launch verifyCommand eagerly.
StartReview ==
  /\ phase = "init"
  /\ phase' = "active"
  /\ typeCheckState' = "running"
  /\ UNCHANGED <<verifyEnabled, primaryState, followUpState, verifyState,
                 primarySawTypeCheck, verifySawTypeCheck, diagnosticsSurfaced>>

\* verifyCommand settles concurrently at any point while active.
FinishTypeCheck(outcome) ==
  /\ phase = "active"
  /\ typeCheckState = "running"
  /\ outcome \in {"clean", "diagnostics", "skipped"}
  /\ typeCheckState' = outcome
  /\ UNCHANGED <<phase, verifyEnabled, primaryState, followUpState, verifyState,
                 primarySawTypeCheck, verifySawTypeCheck, diagnosticsSurfaced>>

\* Primary launches immediately when verifyEnabled = TRUE (overlapping typeCheck),
\* or waits for typeCheck to settle when verifyEnabled = FALSE.
StartPrimary ==
  /\ phase = "active"
  /\ primaryState = "idle"
  /\ (verifyEnabled \/ TypeCheckSettled)
  /\ primaryState' = "running"
  /\ primarySawTypeCheck' = (~verifyEnabled /\ TypeCheckSettled)
  /\ UNCHANGED <<phase, verifyEnabled, typeCheckState, followUpState, verifyState,
                 verifySawTypeCheck, diagnosticsSurfaced>>

PrimarySucceed ==
  /\ phase = "active"
  /\ primaryState = "running"
  /\ primaryState' = "done"
  /\ UNCHANGED <<phase, verifyEnabled, typeCheckState, followUpState, verifyState,
                 primarySawTypeCheck, verifySawTypeCheck, diagnosticsSurfaced>>

\* Primary fails early; finally block aborts any still-running typeCheck when fixed.
PrimaryFailEarly ==
  /\ phase = "active"
  /\ primaryState = "running"
  /\ primaryState' = "failed"
  /\ phase' = "aborted"
  /\ typeCheckState' = IF AbortTypeCheckOnEarlyExit /\ typeCheckState = "running"
                       THEN "aborted"
                       ELSE typeCheckState
  /\ UNCHANGED <<verifyEnabled, followUpState, verifyState,
                 primarySawTypeCheck, verifySawTypeCheck, diagnosticsSurfaced>>

\* After primary completes and typeCheck settles, decide follow-up pass.
RunDiagnosticFollowUp(outcome) ==
  /\ phase = "active"
  /\ primaryState = "done"
  /\ TypeCheckSettled
  /\ followUpState = "none"
  /\ verifyEnabled
  /\ typeCheckState = "diagnostics"
  /\ ~primarySawTypeCheck
  /\ RunFollowUpOnDiagnostics
  /\ outcome \in {"done", "fallback"}
  /\ followUpState' = outcome
  /\ diagnosticsSurfaced' = TRUE
  /\ UNCHANGED <<phase, verifyEnabled, typeCheckState, primaryState, verifyState,
                 primarySawTypeCheck, verifySawTypeCheck>>

SkipFollowUp ==
  /\ phase = "active"
  /\ primaryState = "done"
  /\ TypeCheckSettled
  /\ followUpState = "none"
  /\ ( ~verifyEnabled
       \/ typeCheckState /= "diagnostics"
       \/ primarySawTypeCheck
       \/ ~RunFollowUpOnDiagnostics )
  /\ followUpState' = "skipped"
  /\ UNCHANGED <<phase, verifyEnabled, typeCheckState, primaryState, verifyState,
                 primarySawTypeCheck, verifySawTypeCheck, diagnosticsSurfaced>>

\* Verification runs with full settled typeCheck ground truth (when enabled) and completes.
CompleteReview ==
  /\ phase = "active"
  /\ primaryState = "done"
  /\ TypeCheckSettled
  /\ followUpState /= "none"
  /\ phase' = "done"
  /\ verifyState' = IF verifyEnabled THEN "done" ELSE "none"
  /\ verifySawTypeCheck' = IF verifyEnabled THEN TRUE ELSE FALSE
  /\ UNCHANGED <<verifyEnabled, typeCheckState, primaryState, followUpState,
                 primarySawTypeCheck, diagnosticsSurfaced>>

Stutter ==
  /\ phase \in {"done", "aborted"}
  /\ UNCHANGED vars

Next ==
  \/ StartReview
  \/ \E o \in {"clean", "diagnostics", "skipped"} : FinishTypeCheck(o)
  \/ StartPrimary
  \/ PrimarySucceed
  \/ PrimaryFailEarly
  \/ \E o \in {"done", "fallback"} : RunDiagnosticFollowUp(o)
  \/ SkipFollowUp
  \/ CompleteReview
  \/ Stutter

Spec == Init /\ [][Next]_vars

\* Verification always receives settled typeCheck ground truth.
VerifyHasTypeCheckGroundTruth ==
  verifyState = "done" => (verifySawTypeCheck /\ TypeCheckSettled)

\* Real compiler diagnostics are never silently dropped on completed reviews.
NoSilentTypeCheckErrorLoss ==
  (phase = "done" /\ typeCheckState = "diagnostics") =>
    (primarySawTypeCheck \/ diagnosticsSurfaced)

\* Terminal states never leave a background typeCheck process running.
NoOrphanedTypeCheck ==
  phase \in {"done", "aborted"} => typeCheckState /= "running"
====

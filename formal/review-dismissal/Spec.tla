---- MODULE Spec ----
(*
 * Formal model of Loupe's stale REQUEST_CHANGES auto-dismissal protocol
 * (`packages/core/src/github.ts`, `packages/core/src/index.ts`,
 * `packages/action/src/orchestrate.ts`, `packages/action/src/respond.ts`).
 *
 * A PR initially carries two active CHANGES_REQUESTED reviews under the same
 * GitHub login `self` (shared PAT scenario):
 *   1. `loupeReview`: authored by Loupe (stamped with Loupe marker or legacy
 *      empty-body review with Loupe finding-marker comments).
 *   2. `humanSharedPatReview`: authored by a human sharing the same PAT login
 *      (non-Loupe body or non-Loupe comments).
 *
 * The PR also starts with an open Loupe blocker (or unknown-severity) thread
 * and a preserved unanchored blocker from a non-reassessed peer reviewer.
 * External events (commit push, PR close/merge, thread resolution, GraphQL
 * query failure, peer reassessment) can interleave freely with both a review
 * run (`StartRun -> FinishRun -> DismissAfterRun`) and `@loupe dismiss`
 * (`ChatDismiss`).
 *
 * Configuration toggles compare the guarded protocol (`SpecFixed.cfg`) against
 * missing-guard variants (counterexample configs):
 *   CheckProvenance       - verify Loupe marker / legacy Loupe comments before dismissing
 *   CheckFreshness        - gate on `checkPublishable` (prOpen /\ runHead = prHead)
 *   CheckCompleteCleanRun - require zero failed, skipped, degraded, or blocking reviewers
 *   CheckPrWideThreads    - fail closed on open blocker/unknown threads or GraphQL error
 *   CheckPreservedSummary - fail closed when any preserved reviewer still has unanchored blockers
 *)
EXTENDS Naturals

CONSTANTS
  CheckProvenance,
  CheckFreshness,
  CheckCompleteCleanRun,
  CheckPrWideThreads,
  CheckPreservedSummary

Heads == {1, 2}
ReviewStates == {"changes_requested", "dismissed"}
ThreadStates == {"none", "blocker", "unknown"}
RunStates == {"idle", "running", "ready_to_dismiss", "done"}
RunStatuses == {"clean", "degraded", "failed", "skipped", "active_blocker"}

VARIABLES
  prHead,
  prOpen,
  loupeReview,
  humanSharedPatReview,
  openBlockerThread,
  threadQueryFails,
  preservedUnanchoredBlocker,
  runState,
  runHead,
  runStatus,
  chatDismissDone,
  dismissedWithOpenBlocker,
  dismissedOnDegradedOrStale,
  dismissedWithPreservedBlocker

vars == <<prHead, prOpen, loupeReview, humanSharedPatReview,
          openBlockerThread, threadQueryFails, preservedUnanchoredBlocker,
          runState, runHead, runStatus, chatDismissDone,
          dismissedWithOpenBlocker, dismissedOnDegradedOrStale,
          dismissedWithPreservedBlocker>>

TypeOK ==
  /\ prHead \in Heads
  /\ prOpen \in BOOLEAN
  /\ loupeReview \in ReviewStates
  /\ humanSharedPatReview \in ReviewStates
  /\ openBlockerThread \in ThreadStates
  /\ threadQueryFails \in BOOLEAN
  /\ preservedUnanchoredBlocker \in BOOLEAN
  /\ runState \in RunStates
  /\ runHead \in {0} \union Heads
  /\ runStatus \in RunStatuses
  /\ chatDismissDone \in BOOLEAN
  /\ dismissedWithOpenBlocker \in BOOLEAN
  /\ dismissedOnDegradedOrStale \in BOOLEAN
  /\ dismissedWithPreservedBlocker \in BOOLEAN

Init ==
  /\ prHead = 1
  /\ prOpen = TRUE
  /\ loupeReview = "changes_requested"
  /\ humanSharedPatReview = "changes_requested"
  /\ openBlockerThread \in {"blocker", "unknown"}
  /\ threadQueryFails \in BOOLEAN
  /\ preservedUnanchoredBlocker \in BOOLEAN
  /\ runState = "idle"
  /\ runHead = 0
  /\ runStatus = "clean"
  /\ chatDismissDone = FALSE
  /\ dismissedWithOpenBlocker = FALSE
  /\ dismissedOnDegradedOrStale = FALSE
  /\ dismissedWithPreservedBlocker = FALSE

\* External PR mutations can occur at any step.
PushCommit ==
  /\ prOpen = TRUE
  /\ prHead = 1
  /\ prHead' = 2
  /\ UNCHANGED <<prOpen, loupeReview, humanSharedPatReview,
                 openBlockerThread, threadQueryFails, preservedUnanchoredBlocker,
                 runState, runHead, runStatus, chatDismissDone,
                 dismissedWithOpenBlocker, dismissedOnDegradedOrStale,
                 dismissedWithPreservedBlocker>>

ClosePr ==
  /\ prOpen = TRUE
  /\ prOpen' = FALSE
  /\ UNCHANGED <<prHead, loupeReview, humanSharedPatReview,
                 openBlockerThread, threadQueryFails, preservedUnanchoredBlocker,
                 runState, runHead, runStatus, chatDismissDone,
                 dismissedWithOpenBlocker, dismissedOnDegradedOrStale,
                 dismissedWithPreservedBlocker>>

\* Open Loupe thread is resolved (fixed on push or resolved by human).
ResolveOpenThread ==
  /\ openBlockerThread # "none"
  /\ openBlockerThread' = "none"
  /\ UNCHANGED <<prHead, prOpen, loupeReview, humanSharedPatReview,
                 threadQueryFails, preservedUnanchoredBlocker,
                 runState, runHead, runStatus, chatDismissDone,
                 dismissedWithOpenBlocker, dismissedOnDegradedOrStale,
                 dismissedWithPreservedBlocker>>

\* Peer reviewer reassesses and clears its preserved unanchored blocker.
ClearPreservedBlocker ==
  /\ preservedUnanchoredBlocker = TRUE
  /\ preservedUnanchoredBlocker' = FALSE
  /\ UNCHANGED <<prHead, prOpen, loupeReview, humanSharedPatReview,
                 openBlockerThread, threadQueryFails,
                 runState, runHead, runStatus, chatDismissDone,
                 dismissedWithOpenBlocker, dismissedOnDegradedOrStale,
                 dismissedWithPreservedBlocker>>

\* Transient GraphQL query outage toggles on or off.
ToggleThreadQueryFailure ==
  /\ threadQueryFails' = ~threadQueryFails
  /\ UNCHANGED <<prHead, prOpen, loupeReview, humanSharedPatReview,
                 openBlockerThread, preservedUnanchoredBlocker,
                 runState, runHead, runStatus, chatDismissDone,
                 dismissedWithOpenBlocker, dismissedOnDegradedOrStale,
                 dismissedWithPreservedBlocker>>

\* Phase 1: Start a Loupe review run anchored to the current PR head.
StartRun ==
  /\ runState = "idle"
  /\ runHead' = prHead
  /\ runState' = "running"
  /\ UNCHANGED <<prHead, prOpen, loupeReview, humanSharedPatReview,
                 openBlockerThread, threadQueryFails, preservedUnanchoredBlocker,
                 runStatus, chatDismissDone,
                 dismissedWithOpenBlocker, dismissedOnDegradedOrStale,
                 dismissedWithPreservedBlocker>>

\* Phase 2: All reviewers complete with a status (clean, degraded, failed, skipped, or active_blocker).
FinishRun(status) ==
  /\ runState = "running"
  /\ status \in RunStatuses
  /\ runStatus' = status
  /\ runState' = "ready_to_dismiss"
  /\ UNCHANGED <<prHead, prOpen, loupeReview, humanSharedPatReview,
                 openBlockerThread, threadQueryFails, preservedUnanchoredBlocker,
                 runHead, chatDismissDone,
                 dismissedWithOpenBlocker, dismissedOnDegradedOrStale,
                 dismissedWithPreservedBlocker>>

\* Phase 3: Evaluate dismissal gates after review publication & thread reconciliation.
DismissAfterRun ==
  /\ runState = "ready_to_dismiss"
  /\ LET freshnessOk == ~CheckFreshness \/ (prOpen /\ runHead = prHead)
         runOk == ~CheckCompleteCleanRun \/ (runStatus = "clean")
         threadsOk == ~CheckPrWideThreads \/ (openBlockerThread = "none" /\ ~threadQueryFails)
         summaryOk == ~CheckPreservedSummary \/ ~preservedUnanchoredBlocker
         willDismiss == freshnessOk /\ runOk /\ threadsOk /\ summaryOk /\ (loupeReview = "changes_requested")
     IN
       /\ runState' = "done"
       /\ loupeReview' = IF willDismiss THEN "dismissed" ELSE loupeReview
       /\ humanSharedPatReview' =
            IF willDismiss /\ ~CheckProvenance
            THEN "dismissed"
            ELSE humanSharedPatReview
       /\ dismissedWithOpenBlocker' =
            (dismissedWithOpenBlocker \/
             (willDismiss /\ (openBlockerThread # "none" \/ threadQueryFails \/ runStatus = "active_blocker")))
       /\ dismissedOnDegradedOrStale' =
            (dismissedOnDegradedOrStale \/
             (willDismiss /\ (~prOpen \/ runHead # prHead \/ runStatus \in {"degraded", "failed", "skipped"})))
       /\ dismissedWithPreservedBlocker' =
            (dismissedWithPreservedBlocker \/
             (willDismiss /\ preservedUnanchoredBlocker))
       /\ UNCHANGED <<prHead, prOpen, openBlockerThread, threadQueryFails,
                      preservedUnanchoredBlocker, runHead, runStatus, chatDismissDone>>

\* `@loupe dismiss` resolves the blocker thread on an open PR and runs PR-wide
\* clearance checks against the live head SHA.
ChatDismiss ==
  /\ chatDismissDone = FALSE
  /\ prOpen = TRUE
  /\ openBlockerThread # "none"
  /\ LET nextThread == "none"
         threadsOk == ~CheckPrWideThreads \/ (nextThread = "none" /\ ~threadQueryFails)
         summaryOk == ~CheckPreservedSummary \/ ~preservedUnanchoredBlocker
         willDismiss == threadsOk /\ summaryOk /\ (loupeReview = "changes_requested")
     IN
       /\ chatDismissDone' = TRUE
       /\ openBlockerThread' = nextThread
       /\ loupeReview' = IF willDismiss THEN "dismissed" ELSE loupeReview
       /\ humanSharedPatReview' =
            IF willDismiss /\ ~CheckProvenance
            THEN "dismissed"
            ELSE humanSharedPatReview
       /\ dismissedWithOpenBlocker' =
            (dismissedWithOpenBlocker \/ (willDismiss /\ threadQueryFails))
       /\ dismissedWithPreservedBlocker' =
            (dismissedWithPreservedBlocker \/ (willDismiss /\ preservedUnanchoredBlocker))
       /\ UNCHANGED <<prHead, prOpen, threadQueryFails, preservedUnanchoredBlocker,
                      runState, runHead, runStatus, dismissedOnDegradedOrStale>>

Done ==
  /\ runState = "done"
  /\ UNCHANGED vars

Next ==
  \/ PushCommit
  \/ ClosePr
  \/ ResolveOpenThread
  \/ ClearPreservedBlocker
  \/ ToggleThreadQueryFailure
  \/ StartRun
  \/ \E s \in RunStatuses : FinishRun(s)
  \/ DismissAfterRun
  \/ ChatDismiss
  \/ Done

Spec == Init /\ [][Next]_vars

(*
 * Invariant 1 (HumanReviewNeverDismissed):
 * A human-authored CHANGES_REQUESTED review sharing the same PAT login must
 * NEVER be dismissed by Loupe.
 *)
HumanReviewNeverDismissed ==
  humanSharedPatReview = "changes_requested"

(*
 * Invariant 2 (NeverDismissWithOpenBlocker):
 * Loupe must never dismiss a CHANGES_REQUESTED review while an active blocker,
 * an open Loupe blocker/unknown-severity thread, or a failed GraphQL thread
 * check exists.
 *)
NeverDismissWithOpenBlocker ==
  ~dismissedWithOpenBlocker

(*
 * Invariant 3 (NeverDismissOnDegradedOrStaleRun):
 * Loupe must never dismiss when the PR closed/merged, head moved past runHead,
 * or any reviewer failed, skipped, or ran degraded.
 *)
NeverDismissOnDegradedOrStaleRun ==
  ~dismissedOnDegradedOrStale

(*
 * Invariant 4 (NeverDismissWithPreservedUnanchoredBlocker):
 * Loupe must never dismiss while a preserved non-reassessed reviewer still
 * records an unanchored blocker in the combined summary.
 *)
NeverDismissWithPreservedUnanchoredBlocker ==
  ~dismissedWithPreservedBlocker

====

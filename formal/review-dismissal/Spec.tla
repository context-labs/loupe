---------------------------- MODULE Spec ----------------------------
EXTENDS Naturals, FiniteSets

(*
 * Formal safety model for Loupe's stale REQUEST_CHANGES auto-dismissal.
 *
 * Models:
 *   - Two Loupe candidate reviews ("r1" recorded in loupe:state, "r2" legacy
 *     marker-only) plus a human review ("human") with copied Loupe marker text
 *     under a shared PAT (isBotAccount = FALSE) or separate actor (isBotAccount = TRUE).
 *   - Two Loupe threads ("t1" blocker, "t2" unknown severity) that may be open,
 *     resolved by Loupe, resolved by an authorized collaborator, or resolved
 *     unilaterally by an untrusted PR author, and may reopen between runs.
 *   - viewerCanResolve: when FALSE (GITHUB_TOKEN as github-actions[bot]) Loupe
 *     cannot resolve its own threads, so its clearance reply (Verified fixed,
 *     stranded-cleared, superseded, trusted dismiss) leaves the thread open as
 *     "verified_fixed_open". When TRUE, Loupe resolves on clearance, so an open
 *     thread whose latest Loupe reply is a clearance was reopened by a human
 *     ("reopened_verified") and is a live blocker.
 *   - Run modes: "delta_clean" carries prior state forward; "scope_cleared"
 *     (reviewer's scope emptied or whenChanged no longer matches) sweeps the
 *     reviewer's unresolved threads and clears its unanchored state.
 *   - Prior unanchored blockers for both the same reviewer (must be carried
 *     forward on delta runs until a full run reassesses the PR) and another
 *     non-reassessed reviewer (preserved in the combined summary).
 *   - Split observation and per-candidate mutation: ObserveClearance computes
 *     pendingQueue; CheckFreshnessAndDismiss drains pendingQueue one review at
 *     a time, allowing concurrent head pushes, PR close/merge, and blocker
 *     thread reopenings mid-loop.
 *
 * Bug-injection constants (all TRUE in SpecFixed.cfg; flip one to FALSE in each
 * SpecBroken*.cfg to obtain a minimal counterexample trace):
 *   CHECK_PROVENANCE               : enforce recorded review ID / bot-only legacy check
 *   CHECK_THREAD_AUTH              : block on open OR unauthorized-resolved blocking threads
 *   CHECK_PRESERVED_SUMMARY        : block when another reviewer preserves unanchored blockers
 *   CHECK_DELTA_CARRY              : delta runs carry forward same-reviewer unanchored blockers
 *   CHECK_PER_WRITE_FRESHNESS      : revalidate PR open + headSha before EACH dismissReview
 *   CHECK_PER_WRITE_THREAD_RECHECK : revalidate blocking-thread clearance before EACH dismissReview
 *   CHECK_RUN_COMPLETENESS         : reject degraded, incomplete, or reviewer-filtered runs
 *   CHECK_CAN_RESOLVE_GATE         : trust an open thread's Loupe clearance reply only when
 *                                    viewerCanResolve = FALSE
 *)

CONSTANTS
  CHECK_PROVENANCE,
  CHECK_THREAD_AUTH,
  CHECK_PRESERVED_SUMMARY,
  CHECK_DELTA_CARRY,
  CHECK_PER_WRITE_FRESHNESS,
  CHECK_PER_WRITE_THREAD_RECHECK,
  CHECK_RUN_COMPLETENESS,
  CHECK_CAN_RESOLVE_GATE

ReviewIds == {"r1", "r2", "human"}
ThreadIds == {"t1", "t2"}

VARIABLES
  prState,
  headSha,
  isBotAccount,
  viewerCanResolve,
  reviews,
  threads,
  trueSameUnanchored,
  summarySameUnanchored,
  otherReviewerPreserved,
  runMode,
  runHeadSha,
  phase,
  pendingQueue,
  observedHeadSha,
  observedUnauthorizedThread,
  observedPreservedOther,
  observedSameUnanchored,
  observedBadRun,
  violatedThreadAuth,
  violatedPreservedOther,
  violatedSameUnanchored,
  violatedFreshness,
  violatedRunCompleteness,
  dismissedWithVerifiedOpen

vars == <<
  prState, headSha, isBotAccount, viewerCanResolve, reviews, threads,
  trueSameUnanchored, summarySameUnanchored, otherReviewerPreserved,
  runMode, runHeadSha, phase, pendingQueue, observedHeadSha,
  observedUnauthorizedThread, observedPreservedOther,
  observedSameUnanchored, observedBadRun,
  violatedThreadAuth, violatedPreservedOther,
  violatedSameUnanchored, violatedFreshness, violatedRunCompleteness,
  dismissedWithVerifiedOpen
>>

RecordedReviewIds == {"r1"}

IsBlockingSeverity(sev) == sev /= "warning" /\ sev /= "nit"

OpenStatuses == {"open", "verified_fixed_open", "reopened_verified"}

(* Ground truth: Loupe's unresolvable clearance stands; a human reopen of a
   Loupe-resolved thread is a live blocker. *)
ThreadLegitimatelyCleared(t) ==
  ~IsBlockingSeverity(threads[t].severity)
  \/ threads[t].status \in {"resolved_loupe", "resolved_authorized", "verified_fixed_open"}

AllThreadsAuthorizedCleared ==
  \A t \in ThreadIds : ThreadLegitimatelyCleared(t)

(* Implementation view: verified_fixed_open and reopened_verified look identical
   (open thread, latest Loupe reply is a clearance); only viewerCanResolve
   separates them. *)
ThreadObservedCleared(t) ==
  ~IsBlockingSeverity(threads[t].severity)
  \/ threads[t].status \in {"resolved_loupe", "resolved_authorized"}
  \/ (threads[t].status \in {"verified_fixed_open", "reopened_verified"}
      /\ (~CHECK_CAN_RESOLVE_GATE \/ (isBotAccount /\ ~viewerCanResolve)))

AllThreadsObservedCleared ==
  \A t \in ThreadIds : ThreadObservedCleared(t)

AllBlockingThreadsVerifiedOpen ==
  \A t \in ThreadIds :
    IsBlockingSeverity(threads[t].severity) => threads[t].status = "verified_fixed_open"

AllThreadsMerelyNotOpen ==
  \A t \in ThreadIds :
    ~IsBlockingSeverity(threads[t].severity) \/ threads[t].status /= "open"

ReviewIsProvenLoupe(r) ==
  IF r \in RecordedReviewIds THEN
    TRUE
  ELSE IF CHECK_PROVENANCE THEN
    isBotAccount /\ reviews[r].provenance = "loupe_legacy_marker"
  ELSE
    (* Broken: trusts copied marker body on a shared non-bot PAT. *)
    reviews[r].provenance \in {"loupe_legacy_marker", "human_copied_marker"}

ReviewOwnedBySelf(r) ==
  IF isBotAccount THEN r \in {"r1", "r2"} ELSE TRUE

CompleteModes == {"full_clean", "delta_clean", "scope_cleared"}

CandidateReviews ==
  { r \in ReviewIds :
      reviews[r].state = "changes_requested"
      /\ ReviewOwnedBySelf(r)
      /\ ReviewIsProvenLoupe(r) }

Init ==
  /\ prState = "open"
  /\ headSha = 1
  /\ isBotAccount \in {TRUE, FALSE}
  /\ viewerCanResolve \in {TRUE, FALSE}
  /\ reviews = [ r \in ReviewIds |->
       IF r = "r1" THEN
         [state |-> "changes_requested", provenance |-> "loupe_recorded"]
       ELSE IF r = "r2" THEN
         [state |-> "changes_requested", provenance |-> "loupe_legacy_marker"]
       ELSE
         [state |-> "changes_requested",
          provenance |-> IF isBotAccount THEN "other_human" ELSE "human_copied_marker"] ]
  /\ threads = [ t \in ThreadIds |->
       IF t = "t1" THEN [status |-> "open", severity |-> "blocker", loupeCleared |-> FALSE]
       ELSE [status |-> "open", severity |-> "unknown", loupeCleared |-> FALSE] ]
  /\ trueSameUnanchored \in {FALSE, TRUE}
  /\ summarySameUnanchored = trueSameUnanchored
  /\ otherReviewerPreserved \in {FALSE, TRUE}
  /\ runMode = "idle"
  /\ runHeadSha = 0
  /\ phase = "idle"
  /\ pendingQueue = {}
  /\ observedHeadSha = 0
  /\ observedUnauthorizedThread = FALSE
  /\ observedPreservedOther = FALSE
  /\ observedSameUnanchored = FALSE
  /\ observedBadRun = FALSE
  /\ violatedThreadAuth = FALSE
  /\ violatedPreservedOther = FALSE
  /\ violatedSameUnanchored = FALSE
  /\ violatedFreshness = FALSE
  /\ violatedRunCompleteness = FALSE
  /\ dismissedWithVerifiedOpen = FALSE

(* Concurrent PR mutations: allowed in ANY phase, including mid-dismissal loop. *)
PushCommit ==
  /\ prState = "open"
  /\ headSha < 2
  /\ headSha' = headSha + 1
  /\ UNCHANGED <<
       prState, isBotAccount, viewerCanResolve, reviews, threads,
       trueSameUnanchored, summarySameUnanchored, otherReviewerPreserved,
       runMode, runHeadSha, phase, pendingQueue, observedHeadSha,
       observedUnauthorizedThread, observedPreservedOther,
       observedSameUnanchored, observedBadRun,
       violatedThreadAuth, violatedPreservedOther,
       violatedSameUnanchored, violatedFreshness, violatedRunCompleteness,
       dismissedWithVerifiedOpen
     >>

CloseOrMergePr ==
  /\ prState = "open"
  /\ prState' \in {"closed", "merged"}
  /\ UNCHANGED <<
       headSha, isBotAccount, viewerCanResolve, reviews, threads,
       trueSameUnanchored, summarySameUnanchored, otherReviewerPreserved,
       runMode, runHeadSha, phase, pendingQueue, observedHeadSha,
       observedUnauthorizedThread, observedPreservedOther,
       observedSameUnanchored, observedBadRun,
       violatedThreadAuth, violatedPreservedOther,
       violatedSameUnanchored, violatedFreshness, violatedRunCompleteness,
       dismissedWithVerifiedOpen
     >>

(* Loupe verifies a fix (or clears a stranded thread) and resolves it when
   permitted; otherwise it leaves a clearance reply on the open thread. *)
ClearByLoupe(th) ==
  IF th.status \in {"open", "reopened_verified"} THEN
    [th EXCEPT !.status = IF viewerCanResolve THEN "resolved_loupe" ELSE "verified_fixed_open",
               !.loupeCleared = TRUE]
  ELSE th

LoupeClear(t) ==
  /\ phase = "idle"
  /\ threads[t].status \in {"open", "reopened_verified"}
  /\ threads' = [threads EXCEPT ![t] = ClearByLoupe(@)]
  /\ UNCHANGED <<
       prState, headSha, isBotAccount, viewerCanResolve, reviews,
       trueSameUnanchored, summarySameUnanchored, otherReviewerPreserved,
       runMode, runHeadSha, phase, pendingQueue, observedHeadSha,
       observedUnauthorizedThread, observedPreservedOther,
       observedSameUnanchored, observedBadRun,
       violatedThreadAuth, violatedPreservedOther,
       violatedSameUnanchored, violatedFreshness, violatedRunCompleteness,
       dismissedWithVerifiedOpen
     >>

(* Human thread resolution and reopening transitions while idle. *)
AuthorizedResolve(t) ==
  /\ phase = "idle"
  /\ threads[t].status \in OpenStatuses \cup {"resolved_unauthorized"}
  /\ threads' = [threads EXCEPT ![t].status = "resolved_authorized"]
  /\ UNCHANGED <<
       prState, headSha, isBotAccount, viewerCanResolve, reviews,
       trueSameUnanchored, summarySameUnanchored, otherReviewerPreserved,
       runMode, runHeadSha, phase, pendingQueue, observedHeadSha,
       observedUnauthorizedThread, observedPreservedOther,
       observedSameUnanchored, observedBadRun,
       violatedThreadAuth, violatedPreservedOther,
       violatedSameUnanchored, violatedFreshness, violatedRunCompleteness,
       dismissedWithVerifiedOpen
     >>

UnauthorizedResolve(t) ==
  /\ phase = "idle"
  /\ threads[t].status \in OpenStatuses
  /\ threads' = [threads EXCEPT ![t].status = "resolved_unauthorized"]
  /\ UNCHANGED <<
       prState, headSha, isBotAccount, viewerCanResolve, reviews,
       trueSameUnanchored, summarySameUnanchored, otherReviewerPreserved,
       runMode, runHeadSha, phase, pendingQueue, observedHeadSha,
       observedUnauthorizedThread, observedPreservedOther,
       observedSameUnanchored, observedBadRun,
       violatedThreadAuth, violatedPreservedOther,
       violatedSameUnanchored, violatedFreshness, violatedRunCompleteness,
       dismissedWithVerifiedOpen
     >>

(* Thread reopening can occur at ANY time, including mid-dismissal loop without changing headSha. *)
ReopenThread(t) ==
  /\ phase \in {"idle", "observed"}
  /\ threads[t].status \notin OpenStatuses
  (* Reopen keeps Loupe's latest reply. With viewerCanResolve = TRUE a reopen
     contests Loupe's clearance; with FALSE Loupe's clearance stands. *)
  /\ threads' = [threads EXCEPT ![t].status =
       IF ~threads[t].loupeCleared THEN "open"
       ELSE IF viewerCanResolve THEN "reopened_verified"
       ELSE "verified_fixed_open"]
  /\ UNCHANGED <<
       prState, headSha, isBotAccount, viewerCanResolve, reviews,
       trueSameUnanchored, summarySameUnanchored, otherReviewerPreserved,
       runMode, runHeadSha, phase, pendingQueue, observedHeadSha,
       observedUnauthorizedThread, observedPreservedOther,
       observedSameUnanchored, observedBadRun,
       violatedThreadAuth, violatedPreservedOther,
       violatedSameUnanchored, violatedFreshness, violatedRunCompleteness,
       dismissedWithVerifiedOpen
     >>

(* Run completion updates runMode, runHeadSha, and summary unanchored state. *)
CompleteRun(mode) ==
  /\ phase = "idle"
  /\ prState = "open"
  /\ runMode' = mode
  /\ runHeadSha' = headSha
  (* Ground truth: same-reviewer unanchored blocker is only cleared by a full run. *)
  /\ trueSameUnanchored' =
       IF mode \in {"full_clean", "scope_cleared"} THEN FALSE ELSE trueSameUnanchored
  (* Summary state: carries forward on delta only when CHECK_DELTA_CARRY holds. *)
  /\ summarySameUnanchored' =
       IF mode \in {"full_clean", "scope_cleared"} THEN FALSE
       ELSE IF mode = "delta_clean" THEN
         IF CHECK_DELTA_CARRY THEN summarySameUnanchored ELSE FALSE
       ELSE summarySameUnanchored
  (* scope_cleared sweeps the reviewer's unresolved threads (stranded cleanup). *)
  /\ threads' =
       IF mode = "scope_cleared" THEN [t \in ThreadIds |-> ClearByLoupe(threads[t])]
       ELSE threads
  /\ UNCHANGED <<
       prState, headSha, isBotAccount, viewerCanResolve, reviews,
       otherReviewerPreserved, phase, pendingQueue, observedHeadSha,
       observedUnauthorizedThread, observedPreservedOther,
       observedSameUnanchored, observedBadRun,
       violatedThreadAuth, violatedPreservedOther,
       violatedSameUnanchored, violatedFreshness, violatedRunCompleteness,
       dismissedWithVerifiedOpen
     >>

(* Phase 1: Observe clearance gates and snapshot pendingQueue of verified candidates. *)
ObserveClearance ==
  /\ phase = "idle"
  /\ runMode /= "idle"
  /\ runHeadSha > 0
  /\ IF CHECK_RUN_COMPLETENESS THEN
       runMode \in CompleteModes
     ELSE
       TRUE
  /\ IF CHECK_PRESERVED_SUMMARY THEN
       ~otherReviewerPreserved
     ELSE
       TRUE
  /\ ~summarySameUnanchored
  /\ IF CHECK_THREAD_AUTH THEN
       AllThreadsObservedCleared
     ELSE
       AllThreadsMerelyNotOpen
  (* When per-write freshness is broken, check freshness only once here. *)
  /\ IF ~CHECK_PER_WRITE_FRESHNESS THEN
       prState = "open" /\ headSha = runHeadSha
     ELSE
       TRUE
  /\ CandidateReviews /= {}
  /\ phase' = "observed"
  /\ pendingQueue' = CandidateReviews
  /\ observedHeadSha' = runHeadSha
  /\ observedUnauthorizedThread' = ~AllThreadsAuthorizedCleared
  /\ observedPreservedOther' = otherReviewerPreserved
  /\ observedSameUnanchored' = trueSameUnanchored
  /\ observedBadRun' = (runMode \notin CompleteModes)
  /\ UNCHANGED <<
       prState, headSha, isBotAccount, viewerCanResolve, reviews, threads,
       trueSameUnanchored, summarySameUnanchored, otherReviewerPreserved,
       runMode, runHeadSha,
       violatedThreadAuth, violatedPreservedOther,
       violatedSameUnanchored, violatedFreshness, violatedRunCompleteness,
       dismissedWithVerifiedOpen
     >>

(* Phase 2: Revalidate thread clearance and freshness before EACH candidate dismissal. *)
CheckFreshnessAndDismiss(r) ==
  /\ phase = "observed"
  /\ r \in pendingQueue
  /\ LET freshnessOK == (prState = "open" /\ headSha = observedHeadSha)
         threadClearanceOK ==
           IF CHECK_THREAD_AUTH THEN
             AllThreadsObservedCleared
           ELSE
             AllThreadsMerelyNotOpen
         perWriteGuardsOK ==
           /\ (~CHECK_PER_WRITE_FRESHNESS \/ freshnessOK)
           /\ (~CHECK_PER_WRITE_THREAD_RECHECK \/ threadClearanceOK)
     IN
       IF perWriteGuardsOK THEN
         /\ reviews' = [reviews EXCEPT ![r].state = "dismissed"]
         /\ pendingQueue' = pendingQueue \ {r}
         /\ phase' = IF pendingQueue \ {r} = {} THEN "idle" ELSE "observed"
         /\ violatedThreadAuth' =
              (violatedThreadAuth \/ observedUnauthorizedThread \/ ~AllThreadsAuthorizedCleared)
         /\ violatedPreservedOther' = (violatedPreservedOther \/ observedPreservedOther)
         /\ violatedSameUnanchored' = (violatedSameUnanchored \/ observedSameUnanchored)
         /\ violatedFreshness' = (violatedFreshness \/ ~freshnessOK)
         /\ violatedRunCompleteness' = (violatedRunCompleteness \/ observedBadRun)
         (* Latched only at the dismissal step itself. *)
         /\ dismissedWithVerifiedOpen' =
              (dismissedWithVerifiedOpen \/ AllBlockingThreadsVerifiedOpen)
       ELSE
         (* Freshness drifted or a blocking thread reopened mid-loop: abort without dismissing r. *)
         /\ pendingQueue' = {}
         /\ phase' = "idle"
         /\ UNCHANGED <<
              reviews, violatedThreadAuth, violatedPreservedOther,
              violatedSameUnanchored, violatedFreshness, violatedRunCompleteness,
              dismissedWithVerifiedOpen
            >>
  /\ UNCHANGED <<
       prState, headSha, isBotAccount, viewerCanResolve, threads,
       trueSameUnanchored, summarySameUnanchored, otherReviewerPreserved,
       runMode, runHeadSha, observedHeadSha,
       observedUnauthorizedThread, observedPreservedOther,
       observedSameUnanchored, observedBadRun
     >>

Next ==
  \/ PushCommit
  \/ CloseOrMergePr
  \/ \E t \in ThreadIds : LoupeClear(t)
  \/ \E t \in ThreadIds : AuthorizedResolve(t)
  \/ \E t \in ThreadIds : UnauthorizedResolve(t)
  \/ \E t \in ThreadIds : ReopenThread(t)
  \/ \E m \in {"full_clean", "delta_clean", "scope_cleared", "filtered_clean",
               "degraded", "incomplete"} :
       CompleteRun(m)
  \/ ObserveClearance
  \/ \E r \in ReviewIds : CheckFreshnessAndDismiss(r)

Spec == Init /\ [][Next]_vars

(* Safety invariants *)
HumanReviewNeverDismissed ==
  reviews["human"].state = "changes_requested"

NeverDismissWithUnauthorizedResolution ==
  ~violatedThreadAuth

NeverDismissWithPreservedUnanchoredBlocker ==
  ~violatedPreservedOther

NeverDismissWithDeltaErasedUnanchored ==
  ~violatedSameUnanchored

NeverDismissOnStaleHeadOrClosedPr ==
  ~violatedFreshness

NeverDismissOnIncompleteOrDegradedRun ==
  ~violatedRunCompleteness

(* Reachability witness (expected to FAIL in SpecWitnessDismissVerifiedOpen.cfg):
   a dismissReview step fires while every blocking thread is open with only a
   Loupe clearance reply (verified_fixed_open). The latch is set only inside
   CheckFreshnessAndDismiss, so later thread changes cannot fake the witness. *)
NoDismissalWithOnlyVerifiedOpenThreads ==
  ~dismissedWithVerifiedOpen

TypeOK ==
  /\ prState \in {"open", "closed", "merged"}
  /\ headSha \in 1..2
  /\ isBotAccount \in BOOLEAN
  /\ viewerCanResolve \in BOOLEAN
  /\ dismissedWithVerifiedOpen \in BOOLEAN
  /\ \A t \in ThreadIds :
       threads[t].status \in OpenStatuses \cup
         {"resolved_loupe", "resolved_authorized", "resolved_unauthorized"}
  /\ phase \in {"idle", "observed"}
  /\ pendingQueue \subseteq ReviewIds

=============================================================================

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
 *     unilaterally by an untrusted PR author, and may reopen at any time.
 *     Each thread tracks its latest Loupe record (lastRecord: none, bot
 *     clearance, or authorized dismissal), the head SHA of its latest bot
 *     clearance (clearedSha), and whether the current run itself posted that
 *     clearance (inRunCleared).
 *   - viewerCanResolve: when FALSE (GITHUB_TOKEN as github-actions[bot]) Loupe
 *     cannot resolve its own threads, so a bot clearance reply (Verified fixed,
 *     stranded-cleared, dismissal-superseded) leaves the thread open as
 *     "verified_fixed_open", and a trusted @loupe dismiss leaves it open as
 *     "dismissed_open". When TRUE, Loupe resolves on clearance or dismissal.
 *     A human resolve-then-reopen after a bot clearance yields
 *     "reopened_verified" under EITHER token; under a restricted token the
 *     implementation cannot tell it apart from "verified_fixed_open".
 *   - runKind: "review" (reviewers re-ran) or "chat_dismiss" (@loupe dismiss,
 *     which re-runs no reviewers and posts a fresh dismissal on its target).
 *     Review runs accept an unresolved restricted bot clearance only when this
 *     run posted it at runHeadSha; chat dismiss never accepts bot clearances.
 *   - Review run modes: "delta_clean" carries prior state forward;
 *     "scope_cleared" (reviewer's scope emptied or whenChanged no longer
 *     matches) sweeps the reviewer's eligible threads and clears its
 *     unanchored state.
 *   - Prior unanchored blockers for both the same reviewer (must be carried
 *     forward on delta runs until a full run reassesses the PR) and another
 *     non-reassessed reviewer (preserved in the combined summary).
 *   - Split observation and per-candidate mutation: ObserveClearance computes
 *     pendingQueue; CheckFreshnessAndDismiss drains pendingQueue one review at
 *     a time, allowing concurrent head pushes, PR close/merge, and blocker
 *     thread reopenings mid-loop.
 *
 * Accepted residual race: a human resolve+reopen inside the same run's
 * publish-to-dismiss window, after Loupe's own in-run clearance at runHeadSha,
 * is undetectable through the GitHub API under a restricted token. Ground
 * truth treats that one case as cleared; a reopen before the current run, a
 * stale-SHA clearance, or any bot clearance during chat dismiss is not.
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
 *   CHECK_CAN_RESOLVE_GATE         : trust an open thread's bot clearance reply only for a
 *                                    bot account with viewerCanResolve = FALSE
 *   CHECK_BOT_CLEARANCE_FRESHNESS  : trust that reply only in a review run that posted it
 *                                    at runHeadSha (never during chat dismiss)
 *)

CONSTANTS
  CHECK_PROVENANCE,
  CHECK_THREAD_AUTH,
  CHECK_PRESERVED_SUMMARY,
  CHECK_DELTA_CARRY,
  CHECK_PER_WRITE_FRESHNESS,
  CHECK_PER_WRITE_THREAD_RECHECK,
  CHECK_RUN_COMPLETENESS,
  CHECK_CAN_RESOLVE_GATE,
  CHECK_BOT_CLEARANCE_FRESHNESS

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
  runKind,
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
  runMode, runKind, runHeadSha, phase, pendingQueue, observedHeadSha,
  observedUnauthorizedThread, observedPreservedOther,
  observedSameUnanchored, observedBadRun,
  violatedThreadAuth, violatedPreservedOther,
  violatedSameUnanchored, violatedFreshness, violatedRunCompleteness,
  dismissedWithVerifiedOpen
>>

RecordedReviewIds == {"r1"}

IsBlockingSeverity(sev) == sev /= "warning" /\ sev /= "nit"

OpenStatuses ==
  {"open", "verified_fixed_open", "reopened_verified", "dismissed_open", "reopened_dismissed"}

ResolvedStatuses == {"resolved_loupe", "resolved_authorized", "resolved_unauthorized"}

(* Ground truth. An authorized dismissal record stands (out of scope). An
   unresolved bot clearance counts only in a review run at runHeadSha; a
   human-reopened one only in the accepted residual race (this run posted the
   clearance at runHeadSha, then the human resolved+reopened before dismissal). *)
ThreadLegitimatelyCleared(t) ==
  ~IsBlockingSeverity(threads[t].severity)
  \/ threads[t].status \in
       {"resolved_loupe", "resolved_authorized", "dismissed_open", "reopened_dismissed"}
  \/ (threads[t].status = "verified_fixed_open"
      /\ runKind = "review"
      /\ threads[t].clearedSha = runHeadSha)
  \/ (threads[t].status = "reopened_verified"
      /\ runKind = "review"
      /\ threads[t].inRunCleared
      /\ threads[t].clearedSha = runHeadSha)

AllThreadsAuthorizedCleared ==
  \A t \in ThreadIds : ThreadLegitimatelyCleared(t)

(* Implementation view: verified_fixed_open and reopened_verified look identical
   (open thread, latest Loupe reply is a bot clearance). *)
BotClearanceAccepted(t) ==
  IF ~CHECK_CAN_RESOLVE_GATE THEN
    TRUE
  ELSE
    /\ isBotAccount
    /\ ~viewerCanResolve
    /\ (~CHECK_BOT_CLEARANCE_FRESHNESS
        \/ (runKind = "review"
            /\ threads[t].clearedSha = runHeadSha
            /\ threads[t].inRunCleared))

ThreadObservedCleared(t) ==
  ~IsBlockingSeverity(threads[t].severity)
  \/ threads[t].status \in {"resolved_loupe", "resolved_authorized"}
  \/ (isBotAccount /\ ~viewerCanResolve
      /\ threads[t].status \in {"dismissed_open", "reopened_dismissed"})
  \/ (threads[t].status \in {"verified_fixed_open", "reopened_verified"}
      /\ BotClearanceAccepted(t))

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

ReviewModes ==
  {"full_clean", "delta_clean", "scope_cleared", "filtered_clean", "degraded", "incomplete"}

CompleteModes == {"full_clean", "delta_clean", "scope_cleared", "chat_dismiss"}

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
       [status |-> "open",
        severity |-> IF t = "t1" THEN "blocker" ELSE "unknown",
        lastRecord |-> "none",
        clearedSha |-> 0,
        inRunCleared |-> FALSE] ]
  /\ trueSameUnanchored \in {FALSE, TRUE}
  /\ summarySameUnanchored = trueSameUnanchored
  /\ otherReviewerPreserved \in {FALSE, TRUE}
  /\ runMode = "idle"
  /\ runKind = "none"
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
       runMode, runKind, runHeadSha, phase, pendingQueue, observedHeadSha,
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
       runMode, runKind, runHeadSha, phase, pendingQueue, observedHeadSha,
       observedUnauthorizedThread, observedPreservedOther,
       observedSameUnanchored, observedBadRun,
       violatedThreadAuth, violatedPreservedOther,
       violatedSameUnanchored, violatedFreshness, violatedRunCompleteness,
       dismissedWithVerifiedOpen
     >>

(* Loupe never re-posts a clearance on a restricted thread whose latest Loupe
   reply is already a clearance; with viewerCanResolve it re-resolves a
   human-reopened thread. *)
EligibleForClear(th) ==
  th.status = "open" \/ (viewerCanResolve /\ th.status = "reopened_verified")

(* Loupe verifies a fix (or clears a stranded thread) at headSha and resolves
   it when permitted; otherwise it leaves a clearance reply on the open thread. *)
ClearByLoupe(th, inRun) ==
  [th EXCEPT !.status = IF viewerCanResolve THEN "resolved_loupe" ELSE "verified_fixed_open",
             !.lastRecord = "bot",
             !.clearedSha = headSha,
             !.inRunCleared = inRun]

(* A PRIOR run's clearance (not posted by the current run). *)
LoupeClear(t) ==
  /\ phase = "idle"
  /\ EligibleForClear(threads[t])
  /\ threads' = [threads EXCEPT ![t] = ClearByLoupe(@, FALSE)]
  /\ UNCHANGED <<
       prState, headSha, isBotAccount, viewerCanResolve, reviews,
       trueSameUnanchored, summarySameUnanchored, otherReviewerPreserved,
       runMode, runKind, runHeadSha, phase, pendingQueue, observedHeadSha,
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
       runMode, runKind, runHeadSha, phase, pendingQueue, observedHeadSha,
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
       runMode, runKind, runHeadSha, phase, pendingQueue, observedHeadSha,
       observedUnauthorizedThread, observedPreservedOther,
       observedSameUnanchored, observedBadRun,
       violatedThreadAuth, violatedPreservedOther,
       violatedSameUnanchored, violatedFreshness, violatedRunCompleteness,
       dismissedWithVerifiedOpen
     >>

(* Thread reopening can occur at ANY time, including mid-dismissal loop without
   changing headSha. Reopen keeps Loupe's latest record, clearedSha, and
   inRunCleared: the implementation cannot see a resolve-then-reopen under a
   restricted token. A reopen after a bot clearance is "reopened_verified"
   regardless of viewerCanResolve. *)
ReopenThread(t) ==
  /\ phase \in {"idle", "observed"}
  /\ threads[t].status \in ResolvedStatuses
  /\ threads' = [threads EXCEPT ![t].status =
       IF threads[t].lastRecord = "bot" THEN "reopened_verified"
       ELSE IF threads[t].lastRecord = "dismissal" THEN "reopened_dismissed"
       ELSE "open"]
  /\ UNCHANGED <<
       prState, headSha, isBotAccount, viewerCanResolve, reviews,
       trueSameUnanchored, summarySameUnanchored, otherReviewerPreserved,
       runMode, runKind, runHeadSha, phase, pendingQueue, observedHeadSha,
       observedUnauthorizedThread, observedPreservedOther,
       observedSameUnanchored, observedBadRun,
       violatedThreadAuth, violatedPreservedOther,
       violatedSameUnanchored, violatedFreshness, violatedRunCompleteness,
       dismissedWithVerifiedOpen
     >>

(* Review run completion. C is the set of threads this run verified fixed at
   headSha; scope_cleared sweeps every eligible thread. Every other thread
   loses inRunCleared. *)
CompleteRun(mode, C) ==
  /\ phase = "idle"
  /\ prState = "open"
  /\ runMode' = mode
  /\ runKind' = "review"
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
  /\ threads' =
       [t \in ThreadIds |->
          IF EligibleForClear(threads[t]) /\ (t \in C \/ mode = "scope_cleared")
          THEN ClearByLoupe(threads[t], TRUE)
          ELSE [threads[t] EXCEPT !.inRunCleared = FALSE]]
  /\ UNCHANGED <<
       prState, headSha, isBotAccount, viewerCanResolve, reviews,
       otherReviewerPreserved, phase, pendingQueue, observedHeadSha,
       observedUnauthorizedThread, observedPreservedOther,
       observedSameUnanchored, observedBadRun,
       violatedThreadAuth, violatedPreservedOther,
       violatedSameUnanchored, violatedFreshness, violatedRunCompleteness,
       dismissedWithVerifiedOpen
     >>

(* @loupe dismiss by an authorized commenter: re-runs no reviewers, posts a
   fresh dismissal on the target thread (resolving it when permitted), then
   attempts stale-review dismissal. Summary state is untouched. *)
ChatDismiss(t) ==
  /\ phase = "idle"
  /\ prState = "open"
  /\ IsBlockingSeverity(threads[t].severity)
  /\ threads[t].status \in OpenStatuses
  /\ threads' =
       [u \in ThreadIds |->
          IF u = t THEN
            [threads[u] EXCEPT
               !.status = IF viewerCanResolve THEN "resolved_authorized" ELSE "dismissed_open",
               !.lastRecord = "dismissal",
               !.inRunCleared = FALSE]
          ELSE [threads[u] EXCEPT !.inRunCleared = FALSE]]
  /\ runMode' = "chat_dismiss"
  /\ runKind' = "chat_dismiss"
  /\ runHeadSha' = headSha
  /\ UNCHANGED <<
       prState, headSha, isBotAccount, viewerCanResolve, reviews,
       trueSameUnanchored, summarySameUnanchored, otherReviewerPreserved,
       phase, pendingQueue, observedHeadSha,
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
       runMode, runKind, runHeadSha,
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
       runMode, runKind, runHeadSha, observedHeadSha,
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
  \/ \E m \in ReviewModes, C \in SUBSET ThreadIds : CompleteRun(m, C)
  \/ \E t \in ThreadIds : ChatDismiss(t)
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
  /\ runMode \in {"idle", "chat_dismiss"} \cup ReviewModes
  /\ runKind \in {"none", "review", "chat_dismiss"}
  /\ runHeadSha \in 0..2
  /\ \A t \in ThreadIds :
       /\ threads[t].status \in OpenStatuses \cup ResolvedStatuses
       /\ threads[t].lastRecord \in {"none", "bot", "dismissal"}
       /\ threads[t].clearedSha \in 0..2
       /\ threads[t].inRunCleared \in BOOLEAN
  /\ phase \in {"idle", "observed"}
  /\ pendingQueue \subseteq ReviewIds

=============================================================================

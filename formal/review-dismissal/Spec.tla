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
 *   - Prior unanchored blockers for both the same reviewer (must be carried
 *     forward on delta runs until a full run reassesses the PR) and another
 *     non-reassessed reviewer (preserved in the combined summary).
 *   - Split observation and per-candidate mutation: ObserveClearance computes
 *     pendingQueue; CheckFreshnessAndDismiss drains pendingQueue one review at
 *     a time, allowing concurrent head pushes and PR close/merge mid-loop.
 *
 * Bug-injection constants (all TRUE in SpecFixed.cfg; flip one to FALSE in each
 * SpecBroken*.cfg to obtain a minimal counterexample trace):
 *   CHECK_PROVENANCE          : enforce recorded review ID / bot-only legacy check
 *   CHECK_THREAD_AUTH         : block on open OR unauthorized-resolved blocking threads
 *   CHECK_PRESERVED_SUMMARY   : block when another reviewer preserves unanchored blockers
 *   CHECK_DELTA_CARRY         : delta runs carry forward same-reviewer unanchored blockers
 *   CHECK_PER_WRITE_FRESHNESS : revalidate PR open + headSha before EACH dismissReview
 *   CHECK_RUN_COMPLETENESS    : reject degraded, incomplete, or reviewer-filtered runs
 *)

CONSTANTS
  CHECK_PROVENANCE,
  CHECK_THREAD_AUTH,
  CHECK_PRESERVED_SUMMARY,
  CHECK_DELTA_CARRY,
  CHECK_PER_WRITE_FRESHNESS,
  CHECK_RUN_COMPLETENESS

ReviewIds == {"r1", "r2", "human"}
ThreadIds == {"t1", "t2"}

VARIABLES
  prState,
  headSha,
  isBotAccount,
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
  violatedRunCompleteness

vars == <<
  prState, headSha, isBotAccount, reviews, threads,
  trueSameUnanchored, summarySameUnanchored, otherReviewerPreserved,
  runMode, runHeadSha, phase, pendingQueue, observedHeadSha,
  observedUnauthorizedThread, observedPreservedOther,
  observedSameUnanchored, observedBadRun,
  violatedThreadAuth, violatedPreservedOther,
  violatedSameUnanchored, violatedFreshness, violatedRunCompleteness
>>

RecordedReviewIds == {"r1"}

IsBlockingSeverity(sev) == sev /= "warning" /\ sev /= "nit"

ThreadLegitimatelyCleared(t) ==
  ~IsBlockingSeverity(threads[t].severity)
  \/ threads[t].status \in {"resolved_loupe", "resolved_authorized"}

AllThreadsAuthorizedCleared ==
  \A t \in ThreadIds : ThreadLegitimatelyCleared(t)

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

CandidateReviews ==
  { r \in ReviewIds :
      reviews[r].state = "changes_requested"
      /\ ReviewOwnedBySelf(r)
      /\ ReviewIsProvenLoupe(r) }

Init ==
  /\ prState = "open"
  /\ headSha = 1
  /\ isBotAccount \in {TRUE, FALSE}
  /\ reviews = [ r \in ReviewIds |->
       IF r = "r1" THEN
         [state |-> "changes_requested", provenance |-> "loupe_recorded"]
       ELSE IF r = "r2" THEN
         [state |-> "changes_requested", provenance |-> "loupe_legacy_marker"]
       ELSE
         [state |-> "changes_requested",
          provenance |-> IF isBotAccount THEN "other_human" ELSE "human_copied_marker"] ]
  /\ threads = [ t \in ThreadIds |->
       IF t = "t1" THEN [status |-> "open", severity |-> "blocker"]
       ELSE [status |-> "open", severity |-> "unknown"] ]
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

(* Concurrent PR mutations: allowed in ANY phase, including mid-dismissal loop. *)
PushCommit ==
  /\ prState = "open"
  /\ headSha < 2
  /\ headSha' = headSha + 1
  /\ UNCHANGED <<
       prState, isBotAccount, reviews, threads,
       trueSameUnanchored, summarySameUnanchored, otherReviewerPreserved,
       runMode, runHeadSha, phase, pendingQueue, observedHeadSha,
       observedUnauthorizedThread, observedPreservedOther,
       observedSameUnanchored, observedBadRun,
       violatedThreadAuth, violatedPreservedOther,
       violatedSameUnanchored, violatedFreshness, violatedRunCompleteness
     >>

CloseOrMergePr ==
  /\ prState = "open"
  /\ prState' \in {"closed", "merged"}
  /\ UNCHANGED <<
       headSha, isBotAccount, reviews, threads,
       trueSameUnanchored, summarySameUnanchored, otherReviewerPreserved,
       runMode, runHeadSha, phase, pendingQueue, observedHeadSha,
       observedUnauthorizedThread, observedPreservedOther,
       observedSameUnanchored, observedBadRun,
       violatedThreadAuth, violatedPreservedOther,
       violatedSameUnanchored, violatedFreshness, violatedRunCompleteness
     >>

(* Thread resolution and reopening transitions while idle. *)
AuthorizedResolve(t) ==
  /\ phase = "idle"
  /\ threads[t].status \in {"open", "resolved_unauthorized"}
  /\ \E st \in {"resolved_loupe", "resolved_authorized"} :
       threads' = [threads EXCEPT ![t].status = st]
  /\ UNCHANGED <<
       prState, headSha, isBotAccount, reviews,
       trueSameUnanchored, summarySameUnanchored, otherReviewerPreserved,
       runMode, runHeadSha, phase, pendingQueue, observedHeadSha,
       observedUnauthorizedThread, observedPreservedOther,
       observedSameUnanchored, observedBadRun,
       violatedThreadAuth, violatedPreservedOther,
       violatedSameUnanchored, violatedFreshness, violatedRunCompleteness
     >>

UnauthorizedResolve(t) ==
  /\ phase = "idle"
  /\ threads[t].status = "open"
  /\ threads' = [threads EXCEPT ![t].status = "resolved_unauthorized"]
  /\ UNCHANGED <<
       prState, headSha, isBotAccount, reviews,
       trueSameUnanchored, summarySameUnanchored, otherReviewerPreserved,
       runMode, runHeadSha, phase, pendingQueue, observedHeadSha,
       observedUnauthorizedThread, observedPreservedOther,
       observedSameUnanchored, observedBadRun,
       violatedThreadAuth, violatedPreservedOther,
       violatedSameUnanchored, violatedFreshness, violatedRunCompleteness
     >>

ReopenThread(t) ==
  /\ phase = "idle"
  /\ threads[t].status /= "open"
  /\ threads' = [threads EXCEPT ![t].status = "open"]
  /\ UNCHANGED <<
       prState, headSha, isBotAccount, reviews,
       trueSameUnanchored, summarySameUnanchored, otherReviewerPreserved,
       runMode, runHeadSha, phase, pendingQueue, observedHeadSha,
       observedUnauthorizedThread, observedPreservedOther,
       observedSameUnanchored, observedBadRun,
       violatedThreadAuth, violatedPreservedOther,
       violatedSameUnanchored, violatedFreshness, violatedRunCompleteness
     >>

(* Run completion updates runMode, runHeadSha, and summary unanchored state. *)
CompleteRun(mode) ==
  /\ phase = "idle"
  /\ prState = "open"
  /\ runMode' = mode
  /\ runHeadSha' = headSha
  (* Ground truth: same-reviewer unanchored blocker is only cleared by a full run. *)
  /\ trueSameUnanchored' =
       IF mode = "full_clean" THEN FALSE ELSE trueSameUnanchored
  (* Summary state: carries forward on delta only when CHECK_DELTA_CARRY holds. *)
  /\ summarySameUnanchored' =
       IF mode = "full_clean" THEN FALSE
       ELSE IF mode = "delta_clean" THEN
         IF CHECK_DELTA_CARRY THEN summarySameUnanchored ELSE FALSE
       ELSE summarySameUnanchored
  /\ UNCHANGED <<
       prState, headSha, isBotAccount, reviews, threads,
       otherReviewerPreserved, phase, pendingQueue, observedHeadSha,
       observedUnauthorizedThread, observedPreservedOther,
       observedSameUnanchored, observedBadRun,
       violatedThreadAuth, violatedPreservedOther,
       violatedSameUnanchored, violatedFreshness, violatedRunCompleteness
     >>

(* Phase 1: Observe clearance gates and snapshot pendingQueue of verified candidates. *)
ObserveClearance ==
  /\ phase = "idle"
  /\ runMode /= "idle"
  /\ runHeadSha > 0
  /\ IF CHECK_RUN_COMPLETENESS THEN
       runMode \in {"full_clean", "delta_clean"}
     ELSE
       TRUE
  /\ IF CHECK_PRESERVED_SUMMARY THEN
       ~otherReviewerPreserved
     ELSE
       TRUE
  /\ ~summarySameUnanchored
  /\ IF CHECK_THREAD_AUTH THEN
       AllThreadsAuthorizedCleared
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
  /\ observedBadRun' = (runMode \notin {"full_clean", "delta_clean"})
  /\ UNCHANGED <<
       prState, headSha, isBotAccount, reviews, threads,
       trueSameUnanchored, summarySameUnanchored, otherReviewerPreserved,
       runMode, runHeadSha,
       violatedThreadAuth, violatedPreservedOther,
       violatedSameUnanchored, violatedFreshness, violatedRunCompleteness
     >>

(* Phase 2: Revalidate freshness and dismiss one candidate review at a time. *)
CheckFreshnessAndDismiss(r) ==
  /\ phase = "observed"
  /\ r \in pendingQueue
  /\ IF CHECK_PER_WRITE_FRESHNESS THEN
       IF prState = "open" /\ headSha = observedHeadSha THEN
         /\ reviews' = [reviews EXCEPT ![r].state = "dismissed"]
         /\ pendingQueue' = pendingQueue \ {r}
         /\ phase' = IF pendingQueue \ {r} = {} THEN "idle" ELSE "observed"
         /\ violatedThreadAuth' = (violatedThreadAuth \/ observedUnauthorizedThread)
         /\ violatedPreservedOther' = (violatedPreservedOther \/ observedPreservedOther)
         /\ violatedSameUnanchored' = (violatedSameUnanchored \/ observedSameUnanchored)
         /\ violatedFreshness' = (violatedFreshness \/ prState /= "open" \/ headSha /= observedHeadSha)
         /\ violatedRunCompleteness' = (violatedRunCompleteness \/ observedBadRun)
       ELSE
         (* Freshness drifted mid-loop: abort immediately without dismissing r. *)
         /\ pendingQueue' = {}
         /\ phase' = "idle"
         /\ UNCHANGED <<
              reviews, violatedThreadAuth, violatedPreservedOther,
              violatedSameUnanchored, violatedFreshness, violatedRunCompleteness
            >>
     ELSE
       (* Broken: dismisses without per-write freshness revalidation. *)
       /\ reviews' = [reviews EXCEPT ![r].state = "dismissed"]
       /\ pendingQueue' = pendingQueue \ {r}
       /\ phase' = IF pendingQueue \ {r} = {} THEN "idle" ELSE "observed"
       /\ violatedThreadAuth' = (violatedThreadAuth \/ observedUnauthorizedThread)
       /\ violatedPreservedOther' = (violatedPreservedOther \/ observedPreservedOther)
       /\ violatedSameUnanchored' = (violatedSameUnanchored \/ observedSameUnanchored)
       /\ violatedFreshness' = (violatedFreshness \/ prState /= "open" \/ headSha /= observedHeadSha)
       /\ violatedRunCompleteness' = (violatedRunCompleteness \/ observedBadRun)
  /\ UNCHANGED <<
       prState, headSha, isBotAccount, threads,
       trueSameUnanchored, summarySameUnanchored, otherReviewerPreserved,
       runMode, runHeadSha, observedHeadSha,
       observedUnauthorizedThread, observedPreservedOther,
       observedSameUnanchored, observedBadRun
     >>

Next ==
  \/ PushCommit
  \/ CloseOrMergePr
  \/ \E t \in ThreadIds : AuthorizedResolve(t)
  \/ \E t \in ThreadIds : UnauthorizedResolve(t)
  \/ \E t \in ThreadIds : ReopenThread(t)
  \/ \E m \in {"full_clean", "delta_clean", "filtered_clean", "degraded", "incomplete"} :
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

TypeOK ==
  /\ prState \in {"open", "closed", "merged"}
  /\ headSha \in 1..2
  /\ isBotAccount \in BOOLEAN
  /\ phase \in {"idle", "observed"}
  /\ pendingQueue \subseteq ReviewIds

=============================================================================

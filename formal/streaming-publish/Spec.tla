---- MODULE Spec ----
(*
 * Formal model of loupe's streaming multi-reviewer publication with
 * post-publish cross-reviewer deduplication (`packages/action/src/orchestrate.ts`).
 *
 * Two reviewers (r1, r2) run concurrently against a PR anchored at shared
 * head SHA 1. Both independently discover the same finding F with different
 * severities: r1 raises "warning", r2 raises "blocker". While reviewers run
 * and publish, external commits may advance the PR head (1 -> 2), the PR may
 * close/merge, or a GitHub publish API call may fail.
 *
 * Configuration toggles compare broken dedup protocols against the fixed
 * serialized post-publish dedup protocol:
 *   SerializedPublish       - serialize publish steps via an async queue
 *   PostPublishDedup        - dedupe only against findings confirmed published
 *                             (append to dedup pool only AFTER publish succeeds)
 *   PreventRepMigration     - suppress any candidate matching an already-published
 *                             finding regardless of severity (never migrate ownership
 *                             to a slower higher-severity reviewer)
 *   GuardProgressiveSummary - skip progressive summary upserts when no active
 *                             reviewer has completed without skipping
 *)
EXTENDS Naturals

CONSTANTS
  SerializedPublish,
  PostPublishDedup,
  PreventRepMigration,
  GuardProgressiveSummary

Reviewers == {"r1", "r2"}
PoolSeverities == {"none", "warning", "blocker"}
Heads == {1, 2}

ReviewerSeverity(r) == IF r = "r1" THEN "warning" ELSE "blocker"
SevRank(s) == IF s = "blocker" THEN 2 ELSE IF s = "warning" THEN 1 ELSE 0
MaxSev(a, b) == IF SevRank(a) >= SevRank(b) THEN a ELSE b

VARIABLES
  prHead,       \* current PR head SHA (1 or 2)
  prOpen,       \* TRUE while PR is open
  rState,       \* [r \in Reviewers |-> "producing" | "produced" | "deduped" | "posted" | "skipped" | "failed"]
  publishLock,  \* "none" or the reviewer holding the serialized publish queue
  dedupPool,    \* highest severity of finding F in the dedup pool ("none" | "warning" | "blocker")
  keptFinding,  \* [r \in Reviewers |-> BOOLEAN] (whether r kept F after dedup)
  postedCount,  \* number of times finding F was actually posted to GitHub
  summaryState, \* "prior_valid" | "progressive_running" | "fresh" | "clobbered_skipped"
  finalized     \* TRUE after final combined summary check completes

vars == <<prHead, prOpen, rState, publishLock, dedupPool, keptFinding,
          postedCount, summaryState, finalized>>

TypeOK ==
  /\ prHead \in Heads
  /\ prOpen \in BOOLEAN
  /\ rState \in [Reviewers -> {"producing", "produced", "deduped", "posted", "skipped", "failed"}]
  /\ publishLock \in {"none"} \union Reviewers
  /\ dedupPool \in PoolSeverities
  /\ keptFinding \in [Reviewers -> BOOLEAN]
  /\ postedCount \in 0..2
  /\ summaryState \in {"prior_valid", "progressive_running", "fresh", "clobbered_skipped"}
  /\ finalized \in BOOLEAN

Init ==
  /\ prHead = 1
  /\ prOpen = TRUE
  /\ rState = [r \in Reviewers |-> "producing"]
  /\ publishLock = "none"
  /\ dedupPool = "none"
  /\ keptFinding = [r \in Reviewers |-> FALSE]
  /\ postedCount = 0
  /\ summaryState = "prior_valid"
  /\ finalized = FALSE

\* External PR mutations can happen at any point before the run finalizes.
PushCommit ==
  /\ prOpen = TRUE
  /\ prHead = 1
  /\ ~finalized
  /\ prHead' = 2
  /\ UNCHANGED <<prOpen, rState, publishLock, dedupPool, keptFinding,
                 postedCount, summaryState, finalized>>

ClosePr ==
  /\ prOpen = TRUE
  /\ ~finalized
  /\ prOpen' = FALSE
  /\ UNCHANGED <<prHead, rState, publishLock, dedupPool, keptFinding,
                 postedCount, summaryState, finalized>>

\* Reviewers finish producing findings concurrently in arbitrary order.
FinishProduce(r) ==
  /\ ~finalized
  /\ rState[r] = "producing"
  /\ rState' = [rState EXCEPT ![r] = "produced"]
  /\ UNCHANGED <<prHead, prOpen, publishLock, dedupPool, keptFinding,
                 postedCount, summaryState, finalized>>

\* Enter publish and deduplicate against dedupPool.
\* When SerializedPublish = TRUE, only one reviewer enters at a time.
\* When PostPublishDedup = FALSE, F is claimed in dedupPool BEFORE publish succeeds.
\* When PostPublishDedup = TRUE, dedupPool is read-only here and updated only after publish succeeds.
\* When PreventRepMigration = TRUE (`suppressPublishedDuplicates`), any already-published
\* copy suppresses r regardless of severity.
\* When PreventRepMigration = FALSE (`dedupeFindings`), a higher-severity reviewer
\* ("blocker" > "warning") migrates representative ownership and keeps F, causing a duplicate post.
EnterPublishAndDedupe(r) ==
  /\ ~finalized
  /\ rState[r] = "produced"
  /\ IF SerializedPublish THEN publishLock = "none" ELSE TRUE
  /\ publishLock' = IF SerializedPublish THEN r ELSE publishLock
  /\ LET rSev == ReviewerSeverity(r)
         shouldKeep ==
           IF dedupPool = "none"
           THEN TRUE
           ELSE IF PreventRepMigration
                THEN FALSE
                ELSE SevRank(rSev) > SevRank(dedupPool)
     IN /\ keptFinding' = [keptFinding EXCEPT ![r] = shouldKeep]
        /\ dedupPool' = IF PostPublishDedup
                        THEN dedupPool
                        ELSE MaxSev(dedupPool, rSev)
  /\ rState' = [rState EXCEPT ![r] = "deduped"]
  /\ UNCHANGED <<prHead, prOpen, postedCount, summaryState, finalized>>

NextSummaryAfterStep(nextState) ==
  LET anyPending == \E x \in Reviewers : nextState[x] \in {"producing", "produced", "deduped"}
      anyRealDone == \E x \in Reviewers : nextState[x] \in {"posted", "failed"}
      allSkipped == \A x \in Reviewers : nextState[x] = "skipped"
  IN IF ~prOpen
     THEN summaryState
     ELSE IF GuardProgressiveSummary
          THEN IF anyRealDone
               THEN (IF anyPending THEN "progressive_running" ELSE "fresh")
               ELSE summaryState
          ELSE IF anyPending
               THEN "progressive_running"
               ELSE (IF allSkipped THEN "clobbered_skipped" ELSE "fresh")

\* checkPublishable returns false because PR closed or head moved from shared runHead (1).
PublishSkipped(r) ==
  /\ ~finalized
  /\ rState[r] = "deduped"
  /\ IF SerializedPublish THEN publishLock = r ELSE TRUE
  /\ ~(prOpen /\ prHead = 1)
  /\ LET nextState == [rState EXCEPT ![r] = "skipped"]
     IN /\ rState' = nextState
        /\ summaryState' = NextSummaryAfterStep(nextState)
  /\ publishLock' = IF SerializedPublish THEN "none" ELSE publishLock
  /\ UNCHANGED <<prHead, prOpen, dedupPool, keptFinding, postedCount, finalized>>

\* checkPublishable returns true and publishReviewPullRequest succeeds.
\* Under PostPublishDedup = TRUE, finding F enters dedupPool ONLY here.
PublishSucceed(r) ==
  /\ ~finalized
  /\ rState[r] = "deduped"
  /\ IF SerializedPublish THEN publishLock = r ELSE TRUE
  /\ prOpen /\ prHead = 1
  /\ LET nextState == [rState EXCEPT ![r] = "posted"]
     IN /\ rState' = nextState
        /\ summaryState' = NextSummaryAfterStep(nextState)
  /\ postedCount' = IF keptFinding[r] THEN postedCount + 1 ELSE postedCount
  /\ dedupPool' = IF PostPublishDedup /\ keptFinding[r]
                  THEN MaxSev(dedupPool, ReviewerSeverity(r))
                  ELSE dedupPool
  /\ publishLock' = IF SerializedPublish THEN "none" ELSE publishLock
  /\ UNCHANGED <<prHead, prOpen, keptFinding, finalized>>

\* checkPublishable returns true, but publishReviewPullRequest fails with an API error.
PublishFail(r) ==
  /\ ~finalized
  /\ rState[r] = "deduped"
  /\ IF SerializedPublish THEN publishLock = r ELSE TRUE
  /\ prOpen /\ prHead = 1
  /\ LET nextState == [rState EXCEPT ![r] = "failed"]
     IN /\ rState' = nextState
        /\ summaryState' = NextSummaryAfterStep(nextState)
  /\ publishLock' = IF SerializedPublish THEN "none" ELSE publishLock
  /\ UNCHANGED <<prHead, prOpen, dedupPool, keptFinding, postedCount, finalized>>

\* After all reviewers settle, perform the final combined summary check and upsert.
FinalSummary ==
  /\ ~finalized
  /\ \A r \in Reviewers : rState[r] \in {"posted", "skipped", "failed"}
  /\ publishLock = "none"
  /\ LET allSkipped == \A r \in Reviewers : rState[r] = "skipped"
     IN IF ~prOpen
        THEN UNCHANGED summaryState
        ELSE IF allSkipped
             THEN IF GuardProgressiveSummary
                  THEN UNCHANGED summaryState
                  ELSE summaryState' = "clobbered_skipped"
             ELSE summaryState' = "fresh"
  /\ finalized' = TRUE
  /\ UNCHANGED <<prHead, prOpen, rState, publishLock, dedupPool, keptFinding, postedCount>>

Done ==
  /\ finalized
  /\ UNCHANGED vars

Next ==
  \/ PushCommit
  \/ ClosePr
  \/ \E r \in Reviewers : FinishProduce(r)
  \/ \E r \in Reviewers : EnterPublishAndDedupe(r)
  \/ \E r \in Reviewers : PublishSkipped(r)
  \/ \E r \in Reviewers : PublishSucceed(r)
  \/ \E r \in Reviewers : PublishFail(r)
  \/ FinalSummary
  \/ Done

Spec == Init /\ [][Next]_vars

(*
 * Invariant 1 (NoLostFinding):
 * If any reviewer actually posted, finding F (found by every reviewer) must
 * have been posted at least once. A skipped or failed reviewer must never
 * suppress a finding from a reviewer that does publish.
 *)
NoLostFinding ==
  (finalized /\ \E r \in Reviewers : rState[r] = "posted")
    => (postedCount >= 1)

(*
 * Invariant 2 (NoDuplicatePublish):
 * At most one copy of finding F is published across all reviewers, even when
 * a slower reviewer raises the same finding at higher severity ("blocker"
 * after an already-published "warning").
 *)
NoDuplicatePublish ==
  postedCount <= 1

(*
 * Invariant 3 (NoPendingOnOpenFinalSummary):
 * Once finalized on an open PR, the combined summary never retains a
 * progressive "Running" placeholder.
 *)
NoPendingOnOpenFinalSummary ==
  (finalized /\ prOpen) => (summaryState # "progressive_running")

(*
 * Invariant 4 (NoClobberedSummary):
 * If every active reviewer was skipped (e.g. head moved), loupe never
 * overwrites a prior valid summary with an all-skipped placeholder.
 *)
NoClobberedSummary ==
  summaryState # "clobbered_skipped"

====

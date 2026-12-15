---- MODULE Spec ----
(*
 * Formal model of loupe's streaming multi-reviewer publication with
 * post-publish cross-reviewer deduplication, in-place severity upgrade,
 * edit-failure fallback, and combined-summary severity synchronization
 * (`packages/action/src/orchestrate.ts`).
 *
 * Two reviewers (r1, r2) run concurrently against a PR anchored at shared
 * head SHA 1. Both independently discover the same finding F with different
 * severities: r1 raises "warning", r2 raises "blocker". While reviewers run
 * and publish, external commits may advance the PR head (1 -> 2), the PR may
 * close/merge, or GitHub publish/edit API calls may fail.
 *
 * Configuration toggles:
 *   SerializedPublish       - serialize publish steps via an async queue
 *   PostPublishDedup        - append to dedup pool only AFTER publish succeeds
 *   PreventRepMigration     - upgrade an already-published lower-severity finding
 *                             in place via updateReviewComment instead of posting
 *                             a duplicate comment
 *   GuardProgressiveSummary - skip progressive summary upserts when no active
 *                             reviewer has completed without skipping
 *   FallbackOnUpgradeFail   - if updateReviewComment fails during an in-place
 *                             upgrade, keep F in inline so blocker escalation is
 *                             posted and triggers REQUEST_CHANGES
 *   SyncSummaryOnUpgrade    - when an in-place upgrade succeeds, synchronize the
 *                             combined summary slot so final combined summary
 *                             reflects the active blocker
 *   CheckRequestChangesAccepted - only mark requestedChanges = TRUE after GitHub
 *                             accepts the REQUEST_CHANGES submission (never
 *                             synchronously before own-PR / API rejection checks)
 *   NoUpgradeCheckpointOnFailure - do not stamp a reviewer checkpoint marker
 *                             onto a body-only REQUEST_CHANGES upgrade review
 *                             so a failed or skipped reviewer never leaves a
 *                             false checkpoint for head SHA 1
 *)
EXTENDS Naturals

CONSTANTS
  SerializedPublish,
  PostPublishDedup,
  PreventRepMigration,
  GuardProgressiveSummary,
  FallbackOnUpgradeFail,
  SyncSummaryOnUpgrade,
  CheckRequestChangesAccepted,
  NoUpgradeCheckpointOnFailure

Reviewers == {"r1", "r2"}
PoolSeverities == {"none", "warning", "blocker"}
Heads == {1, 2}

ReviewerSeverity(r) == IF r = "r1" THEN "warning" ELSE "blocker"
SevRank(s) == IF s = "blocker" THEN 2 ELSE IF s = "warning" THEN 1 ELSE 0
MaxSev(a, b) == IF SevRank(a) >= SevRank(b) THEN a ELSE b

VARIABLES
  prHead,            \* current PR head SHA (1 or 2)
  prOpen,            \* TRUE while PR is open
  ownPr,             \* TRUE if token identity authored the PR (GitHub rejects REQUEST_CHANGES with 422)
  rState,            \* [r \in Reviewers |-> "producing" | "produced" | "upgrading" | "ready_to_publish" | "posted" | "skipped" | "failed"]
  publishLock,       \* "none" or the reviewer holding the serialized publish queue
  dedupPool,         \* highest severity of finding F in the dedup pool ("none" | "warning" | "blocker")
  keptFinding,       \* [r \in Reviewers |-> BOOLEAN] (whether r keeps F in inline)
  upgradeDone,       \* [r \in Reviewers |-> BOOLEAN] (whether r completed an in-place upgrade)
  upgradeEditFailed, \* TRUE if updateReviewComment failed during an in-place upgrade
  postedCount,       \* number of times finding F was actually posted to GitHub
  publishedSev,      \* highest severity of F currently visible on GitHub ("none" | "warning" | "blocker")
  rcAccepted,        \* TRUE if GitHub actually accepted a REQUEST_CHANGES review submission
  requestedChanges,  \* TRUE if Loupe's recorded outcome reports requestedChanges = TRUE
  summaryBlocker,    \* TRUE if the combined summary reports an active blocker
  summaryState,      \* "prior_valid" | "progressive_running" | "fresh" | "clobbered_skipped"
  checkpointed,      \* [r \in Reviewers |-> BOOLEAN] (whether GitHub holds a checkpoint marker for r at head 1)
  finalized          \* TRUE after final combined summary check completes

vars == <<prHead, prOpen, ownPr, rState, publishLock, dedupPool, keptFinding,
          upgradeDone, upgradeEditFailed, postedCount, publishedSev,
          rcAccepted, requestedChanges, summaryBlocker, summaryState,
          checkpointed, finalized>>

TypeOK ==
  /\ prHead \in Heads
  /\ prOpen \in BOOLEAN
  /\ ownPr \in BOOLEAN
  /\ rState \in [Reviewers -> {"producing", "produced", "upgrading", "ready_to_publish", "posted", "skipped", "failed"}]
  /\ publishLock \in {"none"} \union Reviewers
  /\ dedupPool \in PoolSeverities
  /\ keptFinding \in [Reviewers -> BOOLEAN]
  /\ upgradeDone \in [Reviewers -> BOOLEAN]
  /\ upgradeEditFailed \in BOOLEAN
  /\ postedCount \in 0..2
  /\ publishedSev \in PoolSeverities
  /\ rcAccepted \in BOOLEAN
  /\ requestedChanges \in BOOLEAN
  /\ summaryBlocker \in BOOLEAN
  /\ summaryState \in {"prior_valid", "progressive_running", "fresh", "clobbered_skipped"}
  /\ checkpointed \in [Reviewers -> BOOLEAN]
  /\ finalized \in BOOLEAN

Init ==
  /\ prHead = 1
  /\ prOpen = TRUE
  /\ ownPr \in BOOLEAN
  /\ rState = [r \in Reviewers |-> "producing"]
  /\ publishLock = "none"
  /\ dedupPool = "none"
  /\ keptFinding = [r \in Reviewers |-> FALSE]
  /\ upgradeDone = [r \in Reviewers |-> FALSE]
  /\ upgradeEditFailed = FALSE
  /\ postedCount = 0
  /\ publishedSev = "none"
  /\ rcAccepted = FALSE
  /\ requestedChanges = FALSE
  /\ summaryBlocker = FALSE
  /\ summaryState = "prior_valid"
  /\ checkpointed = [r \in Reviewers |-> FALSE]
  /\ finalized = FALSE

\* External PR mutations can happen at any point before the run finalizes.
PushCommit ==
  /\ prOpen = TRUE
  /\ prHead = 1
  /\ ~finalized
  /\ prHead' = 2
  /\ UNCHANGED <<prOpen, ownPr, rState, publishLock, dedupPool, keptFinding,
                 upgradeDone, upgradeEditFailed, postedCount, publishedSev,
                 rcAccepted, requestedChanges, summaryBlocker, summaryState,
                 checkpointed, finalized>>

ClosePr ==
  /\ prOpen = TRUE
  /\ ~finalized
  /\ prOpen' = FALSE
  /\ UNCHANGED <<prHead, ownPr, rState, publishLock, dedupPool, keptFinding,
                 upgradeDone, upgradeEditFailed, postedCount, publishedSev,
                 rcAccepted, requestedChanges, summaryBlocker, summaryState,
                 checkpointed, finalized>>

\* Reviewers finish producing findings concurrently in arbitrary order.
FinishProduce(r) ==
  /\ ~finalized
  /\ rState[r] = "producing"
  /\ rState' = [rState EXCEPT ![r] = "produced"]
  /\ UNCHANGED <<prHead, prOpen, ownPr, publishLock, dedupPool, keptFinding,
                 upgradeDone, upgradeEditFailed, postedCount, publishedSev,
                 rcAccepted, requestedChanges, summaryBlocker, summaryState,
                 checkpointed, finalized>>

\* Enter publish and deduplicate against dedupPool.
\* When PreventRepMigration = TRUE and r raises a higher severity than an
\* already-published entry ("blocker" > "warning"), plan an in-place upgrade
\* via updateReviewComment instead of posting a duplicate comment.
EnterPublishAndDedupe(r) ==
  /\ ~finalized
  /\ rState[r] = "produced"
  /\ IF SerializedPublish THEN publishLock = "none" ELSE TRUE
  /\ publishLock' = IF SerializedPublish THEN r ELSE publishLock
  /\ LET rSev == ReviewerSeverity(r)
         needsUpgrade ==
           (dedupPool # "none") /\ PreventRepMigration /\ (SevRank(rSev) > SevRank(dedupPool))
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
        /\ rState' = [rState EXCEPT ![r] = IF needsUpgrade THEN "upgrading" ELSE "ready_to_publish"]
  /\ UNCHANGED <<prHead, prOpen, ownPr, upgradeDone, upgradeEditFailed, postedCount,
                 publishedSev, rcAccepted, requestedChanges, summaryBlocker, summaryState,
                 checkpointed, finalized>>

NextSummaryAfterStep(nextState) ==
  LET anyPending == \E x \in Reviewers : nextState[x] \in {"producing", "produced", "upgrading", "ready_to_publish"}
      queued == \E x \in Reviewers : nextState[x] = "produced"
      anyRealDone == \E x \in Reviewers : nextState[x] \in {"posted", "failed"}
      allSkipped == \A x \in Reviewers : nextState[x] = "skipped"
  IN IF ~prOpen
     THEN summaryState
     ELSE IF GuardProgressiveSummary
          THEN IF anyRealDone /\ ~queued
               THEN (IF anyPending THEN "progressive_running" ELSE "fresh")
               ELSE summaryState
          ELSE IF anyPending
               THEN "progressive_running"
               ELSE (IF allSkipped THEN "clobbered_skipped" ELSE "fresh")

\* PR closed or head moved before in-place upgrade runs.
UpgradeSkipped(r) ==
  /\ ~finalized
  /\ rState[r] = "upgrading"
  /\ IF SerializedPublish THEN publishLock = r ELSE TRUE
  /\ ~(prOpen /\ prHead = 1)
  /\ LET nextState == [rState EXCEPT ![r] = "skipped"]
     IN /\ rState' = nextState
        /\ summaryState' = NextSummaryAfterStep(nextState)
  /\ publishLock' = IF SerializedPublish THEN "none" ELSE publishLock
  /\ UNCHANGED <<prHead, prOpen, ownPr, dedupPool, keptFinding, upgradeDone,
                 upgradeEditFailed, postedCount, publishedSev, rcAccepted,
                 requestedChanges, summaryBlocker, checkpointed, finalized>>

\* updateReviewComment succeeds: upgrade existing published comment to blocker
\* in place, update dedup pool, and (when SyncSummaryOnUpgrade) sync the
\* combined summary slot. Only mark requestedChanges after GitHub accepts the
\* REQUEST_CHANGES review when CheckRequestChangesAccepted = TRUE.
UpgradeSucceed(r) ==
  /\ ~finalized
  /\ rState[r] = "upgrading"
  /\ IF SerializedPublish THEN publishLock = r ELSE TRUE
  /\ prOpen /\ prHead = 1
  /\ publishedSev' = MaxSev(publishedSev, ReviewerSeverity(r))
  /\ dedupPool' = MaxSev(dedupPool, ReviewerSeverity(r))
  /\ upgradeDone' = [upgradeDone EXCEPT ![r] = TRUE]
  /\ summaryBlocker' = IF SyncSummaryOnUpgrade THEN TRUE ELSE summaryBlocker
  /\ requestedChanges' = IF ~CheckRequestChangesAccepted /\ ReviewerSeverity(r) = "blocker"
                         THEN TRUE
                         ELSE requestedChanges
  /\ rState' = [rState EXCEPT ![r] = "ready_to_publish"]
  /\ UNCHANGED <<prHead, prOpen, ownPr, publishLock, keptFinding, upgradeEditFailed,
                 postedCount, rcAccepted, summaryState, checkpointed, finalized>>

\* updateReviewComment fails: when FallbackOnUpgradeFail = TRUE, restore F
\* into inline so r posts the blocker comment and submits REQUEST_CHANGES.
\* When FallbackOnUpgradeFail = FALSE, F stays dropped (silent lost escalation).
UpgradeFail(r) ==
  /\ ~finalized
  /\ rState[r] = "upgrading"
  /\ IF SerializedPublish THEN publishLock = r ELSE TRUE
  /\ prOpen /\ prHead = 1
  /\ upgradeEditFailed' = TRUE
  /\ keptFinding' = IF FallbackOnUpgradeFail
                    THEN [keptFinding EXCEPT ![r] = TRUE]
                    ELSE keptFinding
  /\ rState' = [rState EXCEPT ![r] = "ready_to_publish"]
  /\ UNCHANGED <<prHead, prOpen, ownPr, publishLock, dedupPool, upgradeDone,
                 postedCount, publishedSev, rcAccepted, requestedChanges,
                 summaryBlocker, summaryState, checkpointed, finalized>>

\* checkPublishable returns false because PR closed or head moved from shared runHead (1).
PublishSkipped(r) ==
  /\ ~finalized
  /\ rState[r] = "ready_to_publish"
  /\ IF SerializedPublish THEN publishLock = r ELSE TRUE
  /\ ~(prOpen /\ prHead = 1)
  /\ LET nextState == [rState EXCEPT ![r] = "skipped"]
     IN /\ rState' = nextState
        /\ summaryState' = NextSummaryAfterStep(nextState)
  /\ publishLock' = IF SerializedPublish THEN "none" ELSE publishLock
  /\ UNCHANGED <<prHead, prOpen, ownPr, dedupPool, keptFinding, upgradeDone,
                 upgradeEditFailed, postedCount, publishedSev, rcAccepted,
                 requestedChanges, summaryBlocker, checkpointed, finalized>>

\* checkPublishable returns true and publishReviewPullRequest succeeds.
\* Under PostPublishDedup = TRUE, finding F enters dedupPool ONLY here.
\* On own-PR (ownPr = TRUE), GitHub rejects REQUEST_CHANGES with 422 while
\* still accepting inline COMMENT reviews.
PublishSucceed(r) ==
  /\ ~finalized
  /\ rState[r] = "ready_to_publish"
  /\ IF SerializedPublish THEN publishLock = r ELSE TRUE
  /\ prOpen /\ prHead = 1
  /\ LET nextState == [rState EXCEPT ![r] = "posted"]
         rSev == ReviewerSeverity(r)
         postedBlocker == keptFinding[r] /\ (rSev = "blocker")
         wantsRc == postedBlocker \/ upgradeDone[r]
         acceptedNow == wantsRc /\ ~ownPr
     IN /\ rState' = nextState
        /\ summaryState' = NextSummaryAfterStep(nextState)
        /\ postedCount' = IF keptFinding[r] THEN postedCount + 1 ELSE postedCount
        /\ publishedSev' = IF keptFinding[r] THEN MaxSev(publishedSev, rSev) ELSE publishedSev
        /\ dedupPool' = IF PostPublishDedup /\ keptFinding[r]
                        THEN MaxSev(dedupPool, rSev)
                        ELSE dedupPool
        /\ rcAccepted' = (rcAccepted \/ acceptedNow)
        /\ requestedChanges' = (requestedChanges \/ acceptedNow)
        /\ summaryBlocker' = (summaryBlocker \/ postedBlocker)
        /\ checkpointed' = [checkpointed EXCEPT ![r] = TRUE]
  /\ publishLock' = IF SerializedPublish THEN "none" ELSE publishLock
  /\ UNCHANGED <<prHead, prOpen, ownPr, keptFinding, upgradeDone, upgradeEditFailed, finalized>>

\* checkPublishable returns true, but publishReviewPullRequest fails with an API error.
\* If an in-place upgrade already succeeded for r, ensureUpgradeRequestChanges still runs.
\* When NoUpgradeCheckpointOnFailure = FALSE, stamping makeMarker(r, headSha) onto
\* that body-only upgrade review falsely checkpoints r even though r's publish failed.
PublishFail(r) ==
  /\ ~finalized
  /\ rState[r] = "ready_to_publish"
  /\ IF SerializedPublish THEN publishLock = r ELSE TRUE
  /\ prOpen /\ prHead = 1
  /\ LET nextState == [rState EXCEPT ![r] = "failed"]
         acceptedNow == upgradeDone[r] /\ ~ownPr
     IN /\ rState' = nextState
        /\ summaryState' = NextSummaryAfterStep(nextState)
        /\ rcAccepted' = (rcAccepted \/ acceptedNow)
        /\ requestedChanges' = (requestedChanges \/ acceptedNow)
        /\ checkpointed' = IF ~NoUpgradeCheckpointOnFailure /\ acceptedNow
                           THEN [checkpointed EXCEPT ![r] = TRUE]
                           ELSE checkpointed
  /\ publishLock' = IF SerializedPublish THEN "none" ELSE publishLock
  /\ UNCHANGED <<prHead, prOpen, ownPr, dedupPool, keptFinding, upgradeDone,
                 upgradeEditFailed, postedCount, publishedSev,
                 summaryBlocker, finalized>>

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
  /\ UNCHANGED <<prHead, prOpen, ownPr, rState, publishLock, dedupPool, keptFinding,
                 upgradeDone, upgradeEditFailed, postedCount, publishedSev,
                 rcAccepted, requestedChanges, summaryBlocker, checkpointed>>

Done ==
  /\ finalized
  /\ UNCHANGED vars

Next ==
  \/ PushCommit
  \/ ClosePr
  \/ \E r \in Reviewers : FinishProduce(r)
  \/ \E r \in Reviewers : EnterPublishAndDedupe(r)
  \/ \E r \in Reviewers : UpgradeSkipped(r)
  \/ \E r \in Reviewers : UpgradeSucceed(r)
  \/ \E r \in Reviewers : UpgradeFail(r)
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
 * When in-place upgrade edits succeed (no fallback required), at most one copy
 * of finding F is published across all reviewers, even when a slower reviewer
 * raises the same finding at higher severity ("blocker" after "warning").
 *)
NoDuplicatePublish ==
  (~upgradeEditFailed) => (postedCount <= 1)

(*
 * Invariant 3 (NoLostBlockerEscalation):
 * Whenever r2 (the blocker reviewer) succeeds in publishing, a blocker must be
 * visible on GitHub AND (unless GitHub rejects REQUEST_CHANGES on own-PR)
 * REQUEST_CHANGES must have been accepted and reported, even if an in-place
 * updateReviewComment edit failed.
 *)
NoLostBlockerEscalation ==
  (finalized /\ rState["r2"] = "posted")
    => (publishedSev = "blocker" /\ (ownPr \/ (rcAccepted /\ requestedChanges)))

(*
 * Invariant 4 (RequestedChangesMatchesAccepted):
 * Loupe never reports requestedChanges = TRUE unless GitHub actually accepted
 * a REQUEST_CHANGES review submission (e.g. own-PR 422 rejections keep it FALSE).
 *)
RequestedChangesMatchesAccepted ==
  requestedChanges => rcAccepted

(*
 * Invariant 4 (SummaryMatchesActiveBlocker):
 * On an open PR, once finalized, if an active blocker is published (either
 * directly or via in-place upgrade), the combined summary must reflect that
 * blocker rather than claiming 0 blockers while REQUEST_CHANGES is active.
 *)
SummaryMatchesActiveBlocker ==
  (finalized /\ prOpen /\ publishedSev = "blocker")
    => summaryBlocker

(*
 * Invariant 5 (NoPendingOnOpenFinalSummary):
 * Once finalized on an open PR, the combined summary never retains a
 * progressive "Running" placeholder.
 *)
NoPendingOnOpenFinalSummary ==
  (finalized /\ prOpen) => (summaryState # "progressive_running")

(*
 * Invariant 6 (NoClobberedSummary):
 * If every active reviewer was skipped (e.g. head moved), loupe never
 * overwrites a prior valid summary with an all-skipped placeholder.
 *)
NoClobberedSummary ==
  summaryState # "clobbered_skipped"

(*
 * Invariant 8 (NoCheckpointOnFailedReviewer):
 * A reviewer whose own publish failed or was skipped must never leave a
 * reviewer checkpoint marker for head 1 on GitHub (for example via a
 * body-only REQUEST_CHANGES upgrade review).
 *)
NoCheckpointOnFailedReviewer ==
  \A r \in Reviewers :
    rState[r] \in {"failed", "skipped"} => ~checkpointed[r]

====

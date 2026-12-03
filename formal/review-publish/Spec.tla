---- MODULE Spec ----
(*
 * Formal model of loupe's multi-reviewer produce -> dedupe -> publish ->
 * combined-summary protocol (`packages/action/src/orchestrate.ts`).
 *
 * Two reviewers (r1, r2) run concurrently against a PR whose head SHA can
 * advance (H1 -> H2) or close/merge while the run is in progress. Both
 * reviewers independently find the same bug F on the PR.
 *
 * Configuration toggles compare the pre-fix protocol against the fixed one:
 *   SharedFetch          - fetch PullContext once before spawning reviewers
 *   BatchPublishGate     - check publishability once for the shared runHead
 *                          before entering publish (prevents split-brain batch)
 *   PreserveValidSummary - do not overwrite an existing summary when every
 *                          non-empty reviewer was skipped for head-moved
 *)
EXTENDS Naturals

CONSTANTS
  SharedFetch,
  BatchPublishGate,
  PreserveValidSummary

Reviewers == {"r1", "r2"}
Heads == {1, 2}

VARIABLES
  prHead,          \* current PR head SHA (1 or 2)
  prOpen,          \* TRUE while PR is open
  runHead,         \* head captured once at run start (when SharedFetch = TRUE)
  batchAllowed,    \* batch-level checkPublishable verdict (when BatchPublishGate = TRUE)
  phase,           \* "fetch" | "produce" | "dedupe" | "publish" | "summary" | "done"
  fetchedHead,     \* [r \in Reviewers |-> 0 | 1 | 2]
  hasFinding,      \* [r \in Reviewers |-> BOOLEAN] (true once produced)
  keptFinding,     \* [r \in Reviewers |-> BOOLEAN] (survives dedupe)
  published,       \* [r \in Reviewers |-> "none" | "posted" | "skipped"]
  postedFindingOn, \* set of heads where finding F was actually posted
  summaryState     \* "prior_valid" | "fresh" | "clobbered_skipped"

vars == <<prHead, prOpen, runHead, batchAllowed, phase, fetchedHead, hasFinding,
          keptFinding, published, postedFindingOn, summaryState>>

TypeOK ==
  /\ prHead \in Heads
  /\ prOpen \in BOOLEAN
  /\ runHead \in {0} \union Heads
  /\ batchAllowed \in BOOLEAN
  /\ phase \in {"fetch", "produce", "dedupe", "publish", "summary", "done"}
  /\ fetchedHead \in [Reviewers -> {0} \union Heads]
  /\ hasFinding \in [Reviewers -> BOOLEAN]
  /\ keptFinding \in [Reviewers -> BOOLEAN]
  /\ published \in [Reviewers -> {"none", "posted", "skipped"}]
  /\ postedFindingOn \subseteq Heads
  /\ summaryState \in {"prior_valid", "fresh", "clobbered_skipped"}

Init ==
  /\ prHead = 1
  /\ prOpen = TRUE
  /\ runHead = 0
  /\ batchAllowed = FALSE
  /\ phase = "fetch"
  /\ fetchedHead = [r \in Reviewers |-> 0]
  /\ hasFinding = [r \in Reviewers |-> FALSE]
  /\ keptFinding = [r \in Reviewers |-> FALSE]
  /\ published = [r \in Reviewers |-> "none"]
  /\ postedFindingOn = {}
  /\ summaryState = "prior_valid"

\* External PR mutations can happen at any step before completion.
PushCommit ==
  /\ prOpen = TRUE
  /\ prHead = 1
  /\ phase # "done"
  /\ prHead' = 2
  /\ UNCHANGED <<prOpen, runHead, batchAllowed, phase, fetchedHead, hasFinding,
                 keptFinding, published, postedFindingOn, summaryState>>

ClosePr ==
  /\ prOpen = TRUE
  /\ phase # "done"
  /\ prOpen' = FALSE
  /\ UNCHANGED <<prHead, runHead, batchAllowed, phase, fetchedHead, hasFinding,
                 keptFinding, published, postedFindingOn, summaryState>>

\* Phase 0/1: Fetch PullContext (shared once vs independently per reviewer).
FetchShared ==
  /\ SharedFetch = TRUE
  /\ phase = "fetch"
  /\ runHead' = prHead
  /\ fetchedHead' = [r \in Reviewers |-> prHead]
  /\ phase' = "produce"
  /\ UNCHANGED <<prHead, prOpen, batchAllowed, hasFinding, keptFinding,
                 published, postedFindingOn, summaryState>>

FetchPerReviewer(r) ==
  /\ SharedFetch = FALSE
  /\ phase = "fetch"
  /\ fetchedHead[r] = 0
  /\ fetchedHead' = [fetchedHead EXCEPT ![r] = prHead]
  /\ phase' = IF \A x \in Reviewers : (x = r \/ fetchedHead[x] # 0)
              THEN "produce" ELSE "fetch"
  /\ UNCHANGED <<prHead, prOpen, runHead, batchAllowed, hasFinding, keptFinding,
                 published, postedFindingOn, summaryState>>

\* Phase 1: Both reviewers finish producing the same finding F.
ProduceAll ==
  /\ phase = "produce"
  /\ hasFinding' = [r \in Reviewers |-> TRUE]
  /\ phase' = "dedupe"
  /\ UNCHANGED <<prHead, prOpen, runHead, batchAllowed, fetchedHead,
                 keptFinding, published, postedFindingOn, summaryState>>

\* Phase 2: Cross-reviewer dedupe keeps r1's copy and drops r2's copy.
\* With BatchPublishGate = TRUE, check publishability once for the shared
\* runHead before entering publish so reviewers never split-brain mid-publish.
Dedupe ==
  /\ phase = "dedupe"
  /\ keptFinding' = [r \in Reviewers |-> (r = "r1")]
  /\ IF BatchPublishGate
     THEN IF prOpen /\ runHead = prHead
          THEN /\ batchAllowed' = TRUE
               /\ UNCHANGED published
          ELSE /\ batchAllowed' = FALSE
               /\ published' = [r \in Reviewers |-> "skipped"]
     ELSE UNCHANGED <<batchAllowed, published>>
  /\ phase' = IF BatchPublishGate /\ ~(prOpen /\ runHead = prHead)
              THEN "summary" ELSE "publish"
  /\ UNCHANGED <<prHead, prOpen, runHead, fetchedHead, hasFinding,
                 postedFindingOn, summaryState>>

\* Phase 3: Publish reviewers.
PublishReviewer(r) ==
  /\ phase = "publish"
  /\ published[r] = "none"
  /\ IF (BatchPublishGate /\ batchAllowed) \/ (~BatchPublishGate /\ prOpen /\ fetchedHead[r] = prHead)
     THEN /\ published' = [published EXCEPT ![r] = "posted"]
          /\ postedFindingOn' = IF keptFinding[r]
                                THEN postedFindingOn \union {fetchedHead[r]}
                                ELSE postedFindingOn
     ELSE /\ published' = [published EXCEPT ![r] = "skipped"]
          /\ UNCHANGED postedFindingOn
  /\ phase' = IF \A x \in Reviewers : (x = r \/ published[x] # "none")
              THEN "summary" ELSE "publish"
  /\ UNCHANGED <<prHead, prOpen, runHead, batchAllowed, fetchedHead, hasFinding,
                 keptFinding, summaryState>>

\* Phase 4: Combined summary upsert.
PostSummary ==
  /\ phase = "summary"
  /\ LET allSkipped == \A r \in Reviewers : published[r] = "skipped"
     IN IF ~prOpen
        THEN UNCHANGED summaryState
        ELSE IF PreserveValidSummary /\ allSkipped
             THEN UNCHANGED summaryState
             ELSE summaryState' = IF allSkipped
                                  THEN "clobbered_skipped"
                                  ELSE "fresh"
  /\ phase' = "done"
  /\ UNCHANGED <<prHead, prOpen, runHead, batchAllowed, fetchedHead, hasFinding,
                 keptFinding, published, postedFindingOn>>

Done ==
  /\ phase = "done"
  /\ UNCHANGED vars

Next ==
  \/ PushCommit
  \/ ClosePr
  \/ FetchShared
  \/ \E r \in Reviewers : FetchPerReviewer(r)
  \/ ProduceAll
  \/ Dedupe
  \/ \E r \in Reviewers : PublishReviewer(r)
  \/ PostSummary
  \/ Done

Spec == Init /\ [][Next]_vars

(*
 * Invariant 1 (NoLostFindingOnCurrentHead):
 * If any reviewer actually posted, finding F — which EVERY reviewer found —
 * must not have been silently suppressed by a skipped reviewer during dedupe.
 *)
NoLostFindingOnCurrentHead ==
  (phase = "done" /\ \E r \in Reviewers : published[r] = "posted")
    => (postedFindingOn # {})

(*
 * Invariant 2 (NoClobberedSummary):
 * When every reviewer was skipped because the PR head moved, loupe must NOT
 * overwrite an existing valid combined summary with an all-skipped placeholder.
 *)
NoClobberedSummary ==
  summaryState # "clobbered_skipped"

====

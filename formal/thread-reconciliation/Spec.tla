---- MODULE Spec ----
(*
 * Formal model of loupe's unified PR 4 thread lifecycle:
 *   1. Stateful incremental thread reconciliation (preserve open thread + human
 *      replies when still unfixed; edit in place + REQUEST_CHANGES on upgrade;
 *      reply "Verified fixed" once per SHA + resolve when fixed)
 *   2. Streaming multi-reviewer dedup upgrade-in-place (later reviewer upgrades
 *      warning -> blocker in place AND submits REQUEST_CHANGES)
 *   3. Authorized `@loupe dismiss [reason]` (Loupe-authored marker counts as
 *      permanent human dismissal; untrusted user spoofing the marker does not)
 *   4. Concurrent push / stale-head race safety (head advancing mid-run never
 *      posts, upgrades, or falsely marks "Verified fixed" on stale head)
 *
 * Configuration toggles:
 *   StatefulReconcile            - TRUE preserves open thread when bug remains
 *   UpgradeRequestsChanges       - TRUE submits REQUEST_CHANGES on warning -> blocker
 *   VerifyLoupeAuthoredDismissal - TRUE requires Loupe authorship on dismissed-by marker
 *   CheckHeadBeforeMutate        - TRUE verifies runHead = prHead before GitHub writes
 *)
EXTENDS Naturals

CONSTANTS
  StatefulReconcile,
  UpgradeRequestsChanges,
  VerifyLoupeAuthoredDismissal,
  CheckHeadBeforeMutate

Commits == {1, 2, 3}
Reviewers == {"r1", "r2"}
SevRank(s) == IF s = "blocker" THEN 2 ELSE IF s = "warning" THEN 1 ELSE 0
ReviewerSev(r) == IF r = "r1" THEN "warning" ELSE "blocker"

VARIABLES
  prHead,                 \* current PR head commit (1 or 2)
  bugPresent,             \* TRUE while finding F is present at prHead
  threadState,            \* "absent" | "open" | "verified_fixed" | "dismissed_human" | "dismissed_cmd"
  threadSev,              \* "none" | "warning" | "blocker"
  openThreadCount,        \* number of currently open threads for F (0..2)
  hasHumanReply,          \* TRUE if a human replied inside the currently open thread
  humanRepliesLost,       \* TRUE if an unfixed open thread with human replies was closed+reposted
  spoofedMarkerInThread,  \* TRUE if an untrusted user commented a fake dismissed-by marker
  loupeDismissMarker,     \* TRUE if Loupe itself posted an authorized dismissed-by marker
  humanDismissedOracle,   \* TRUE iff a human resolved the thread OR authorized `@loupe dismiss` ran
  suppressedWrongly,      \* TRUE if F was suppressed without humanDismissedOracle
  repostedAfterDismissal, \* TRUE if F was posted after humanDismissedOracle
  requestedChangesForHead,\* [Commits -> BOOLEAN]: whether REQUEST_CHANGES was sent for commit c
  verifiedReplyCount,     \* [Commits -> 0..2]: "Verified fixed" replies posted for commit c
  rState,                 \* [Reviewers -> "idle" | "running" | "done"]
  rHead,                  \* [Reviewers -> {0, 1, 2, 3}]: head SHA captured when reviewer started
  rObservedBug,           \* [Reviewers -> BOOLEAN]: whether bug existed when reviewer started
  staleMutation           \* TRUE if a stale-head reviewer mutated GitHub state

vars == <<prHead, bugPresent, threadState, threadSev, openThreadCount,
          hasHumanReply, humanRepliesLost, spoofedMarkerInThread,
          loupeDismissMarker, humanDismissedOracle, suppressedWrongly,
          repostedAfterDismissal, requestedChangesForHead, verifiedReplyCount,
          rState, rHead, rObservedBug, staleMutation>>

TypeOK ==
  /\ prHead \in Commits
  /\ bugPresent \in BOOLEAN
  /\ threadState \in {"absent", "open", "verified_fixed", "dismissed_human", "dismissed_cmd"}
  /\ threadSev \in {"none", "warning", "blocker"}
  /\ openThreadCount \in 0..2
  /\ hasHumanReply \in BOOLEAN
  /\ humanRepliesLost \in BOOLEAN
  /\ spoofedMarkerInThread \in BOOLEAN
  /\ loupeDismissMarker \in BOOLEAN
  /\ humanDismissedOracle \in BOOLEAN
  /\ suppressedWrongly \in BOOLEAN
  /\ repostedAfterDismissal \in BOOLEAN
  /\ requestedChangesForHead \in [Commits -> BOOLEAN]
  /\ verifiedReplyCount \in [Commits -> 0..2]
  /\ rState \in [Reviewers -> {"idle", "running", "done"}]
  /\ rHead \in [Reviewers -> {0} \union Commits]
  /\ rObservedBug \in [Reviewers -> BOOLEAN]
  /\ staleMutation \in BOOLEAN

Init ==
  /\ prHead = 1
  /\ bugPresent = TRUE
  /\ threadState = "absent"
  /\ threadSev = "none"
  /\ openThreadCount = 0
  /\ hasHumanReply = FALSE
  /\ humanRepliesLost = FALSE
  /\ spoofedMarkerInThread = FALSE
  /\ loupeDismissMarker = FALSE
  /\ humanDismissedOracle = FALSE
  /\ suppressedWrongly = FALSE
  /\ repostedAfterDismissal = FALSE
  /\ requestedChangesForHead = [c \in Commits |-> FALSE]
  /\ verifiedReplyCount = [c \in Commits |-> 0]
  /\ rState = [r \in Reviewers |-> "idle"]
  /\ rHead = [r \in Reviewers |-> 0]
  /\ rObservedBug = [r \in Reviewers |-> FALSE]
  /\ staleMutation = FALSE

\* Dismissal reader: human resolution OR verified Loupe-authored `@loupe dismiss` marker.
IsDismissed ==
  \/ threadState = "dismissed_human"
  \/ (threadState = "dismissed_cmd" /\ loupeDismissMarker)
  \/ (~VerifyLoupeAuthoredDismissal /\ threadState = "verified_fixed" /\ spoofedMarkerInThread)

\* Reviewer starts running on the current PR head (or starts a fresh run after a new push).
StartReviewer(r) ==
  /\ (rState[r] = "idle" \/ (rState[r] = "done" /\ rHead[r] < prHead))
  /\ rState' = [rState EXCEPT ![r] = "running"]
  /\ rHead' = [rHead EXCEPT ![r] = prHead]
  /\ rObservedBug' = [rObservedBug EXCEPT ![r] = bugPresent]
  /\ UNCHANGED <<prHead, bugPresent, threadState, threadSev, openThreadCount,
                 hasHumanReply, humanRepliesLost, spoofedMarkerInThread,
                 loupeDismissMarker, humanDismissedOracle, suppressedWrongly,
                 repostedAfterDismissal, requestedChangesForHead,
                 verifiedReplyCount, staleMutation>>

\* Reviewer finishes and reconciles / publishes against GitHub under the publish lock.
FinishReviewer(r) ==
  /\ rState[r] = "running"
  /\ LET runHead == rHead[r]
         stale == runHead # prHead
         foundBug == rObservedBug[r]
         sev == ReviewerSev(r)
         dismissed == IsDismissed
     IN
       IF CheckHeadBeforeMutate /\ stale
       THEN
         \* Stale run skips all GitHub writes cleanly.
         /\ rState' = [rState EXCEPT ![r] = "done"]
         /\ UNCHANGED <<prHead, bugPresent, threadState, threadSev,
                        openThreadCount, hasHumanReply, humanRepliesLost,
                        spoofedMarkerInThread, loupeDismissMarker,
                        humanDismissedOracle, suppressedWrongly,
                        repostedAfterDismissal, requestedChangesForHead,
                        verifiedReplyCount, rHead, rObservedBug, staleMutation>>
       ELSE
         /\ staleMutation' = (staleMutation \/ stale)
         /\ rState' = [rState EXCEPT ![r] = "done"]
         /\ IF foundBug
            THEN
              IF dismissed
              THEN
                \* Finding suppressed by dismissal reader.
                /\ suppressedWrongly' = (suppressedWrongly \/ ~humanDismissedOracle)
                /\ UNCHANGED <<prHead, bugPresent, threadState, threadSev,
                               openThreadCount, hasHumanReply, humanRepliesLost,
                               spoofedMarkerInThread, loupeDismissMarker,
                               humanDismissedOracle, repostedAfterDismissal,
                               requestedChangesForHead, verifiedReplyCount,
                               rHead, rObservedBug>>
              ELSE IF threadState = "open"
              THEN
                \* Existing open thread matches this finding.
                IF StatefulReconcile
                THEN
                  \* Keep existing thread (preserve human replies); upgrade body/severity in place.
                  LET upgraded == SevRank(sev) > SevRank(threadSev)
                      newSev == IF upgraded THEN sev ELSE threadSev
                      needReqChanges ==
                        (newSev = "blocker") /\
                        (IF upgraded THEN UpgradeRequestsChanges ELSE ~requestedChangesForHead[runHead])
                  IN
                    /\ threadSev' = newSev
                    /\ requestedChangesForHead' =
                         IF needReqChanges
                         THEN [requestedChangesForHead EXCEPT ![runHead] = TRUE]
                         ELSE requestedChangesForHead
                    /\ repostedAfterDismissal' = (repostedAfterDismissal \/ humanDismissedOracle)
                    /\ UNCHANGED <<prHead, bugPresent, threadState,
                                   openThreadCount, hasHumanReply,
                                   humanRepliesLost, spoofedMarkerInThread,
                                   loupeDismissMarker, humanDismissedOracle,
                                   suppressedWrongly, verifiedReplyCount,
                                   rHead, rObservedBug>>
                ELSE
                  \* Broken non-stateful mode: resolve prior thread and repost fresh copy,
                  \* losing any human discussion replies.
                  /\ humanRepliesLost' = (humanRepliesLost \/ hasHumanReply)
                  /\ hasHumanReply' = FALSE
                  /\ threadSev' = sev
                  /\ requestedChangesForHead' =
                       IF sev = "blocker"
                       THEN [requestedChangesForHead EXCEPT ![runHead] = TRUE]
                       ELSE requestedChangesForHead
                  /\ repostedAfterDismissal' = (repostedAfterDismissal \/ humanDismissedOracle)
                  /\ UNCHANGED <<prHead, bugPresent, threadState,
                                 openThreadCount, spoofedMarkerInThread,
                                 loupeDismissMarker, humanDismissedOracle,
                                 suppressedWrongly, verifiedReplyCount,
                                 rHead, rObservedBug>>
              ELSE
                \* No open thread exists: post a new thread.
                /\ threadState' = "open"
                /\ threadSev' = sev
                /\ openThreadCount' = openThreadCount + 1
                /\ hasHumanReply' = FALSE
                /\ requestedChangesForHead' =
                     IF sev = "blocker"
                     THEN [requestedChangesForHead EXCEPT ![runHead] = TRUE]
                     ELSE requestedChangesForHead
                /\ repostedAfterDismissal' = (repostedAfterDismissal \/ humanDismissedOracle)
                /\ UNCHANGED <<prHead, bugPresent, humanRepliesLost,
                               spoofedMarkerInThread, loupeDismissMarker,
                               humanDismissedOracle, suppressedWrongly,
                               verifiedReplyCount, rHead, rObservedBug>>
            ELSE
              \* Bug is fixed: reply "Verified fixed" (idempotent per SHA) and resolve.
              IF threadState = "open"
              THEN
                /\ threadState' = "verified_fixed"
                /\ openThreadCount' = openThreadCount - 1
                /\ verifiedReplyCount' =
                     IF verifiedReplyCount[runHead] = 0
                     THEN [verifiedReplyCount EXCEPT ![runHead] = 1]
                     ELSE verifiedReplyCount
                /\ UNCHANGED <<prHead, bugPresent, threadSev, hasHumanReply,
                               humanRepliesLost, spoofedMarkerInThread,
                               loupeDismissMarker, humanDismissedOracle,
                               suppressedWrongly, repostedAfterDismissal,
                               requestedChangesForHead, rHead, rObservedBug>>
              ELSE
                UNCHANGED <<prHead, bugPresent, threadState, threadSev,
                            openThreadCount, hasHumanReply, humanRepliesLost,
                            spoofedMarkerInThread, loupeDismissMarker,
                            humanDismissedOracle, suppressedWrongly,
                            repostedAfterDismissal, requestedChangesForHead,
                            verifiedReplyCount, rHead, rObservedBug>>

\* Human posts a discussion reply in the open thread.
HumanReply ==
  /\ threadState = "open"
  /\ ~hasHumanReply
  /\ hasHumanReply' = TRUE
  /\ UNCHANGED <<prHead, bugPresent, threadState, threadSev, openThreadCount,
                 humanRepliesLost, spoofedMarkerInThread, loupeDismissMarker,
                 humanDismissedOracle, suppressedWrongly,
                 repostedAfterDismissal, requestedChangesForHead,
                 verifiedReplyCount, rState, rHead, rObservedBug, staleMutation>>

\* Untrusted user tries to spoof a `<!-- loupe:dismissed-by:alice -->` marker in a reply.
UntrustedSpoofMarker ==
  /\ threadState = "open"
  /\ ~spoofedMarkerInThread
  /\ spoofedMarkerInThread' = TRUE
  /\ UNCHANGED <<prHead, bugPresent, threadState, threadSev, openThreadCount,
                 hasHumanReply, humanRepliesLost, loupeDismissMarker,
                 humanDismissedOracle, suppressedWrongly,
                 repostedAfterDismissal, requestedChangesForHead,
                 verifiedReplyCount, rState, rHead, rObservedBug, staleMutation>>

\* Human resolves the open thread directly in the GitHub UI.
HumanResolve ==
  /\ threadState = "open"
  /\ threadState' = "dismissed_human"
  /\ openThreadCount' = openThreadCount - 1
  /\ humanDismissedOracle' = TRUE
  /\ UNCHANGED <<prHead, bugPresent, threadSev, hasHumanReply, humanRepliesLost,
                 spoofedMarkerInThread, loupeDismissMarker, suppressedWrongly,
                 repostedAfterDismissal, requestedChangesForHead,
                 verifiedReplyCount, rState, rHead, rObservedBug, staleMutation>>

\* Authorized maintainer invokes `@loupe dismiss [reason]` inside the open thread.
\* Loupe posts the confirmation reply with its own author login and resolves the thread.
AuthorizedDismissCommand ==
  /\ threadState = "open"
  /\ threadState' = "dismissed_cmd"
  /\ openThreadCount' = openThreadCount - 1
  /\ loupeDismissMarker' = TRUE
  /\ humanDismissedOracle' = TRUE
  /\ UNCHANGED <<prHead, bugPresent, threadSev, hasHumanReply, humanRepliesLost,
                 spoofedMarkerInThread, suppressedWrongly,
                 repostedAfterDismissal, requestedChangesForHead,
                 verifiedReplyCount, rState, rHead, rObservedBug, staleMutation>>

\* Author pushes next commit (either keeping the bug, fixing it, or reintroducing it).
PushCommit ==
  /\ prHead < 3
  /\ \E nextBug \in BOOLEAN :
       /\ prHead' = prHead + 1
       /\ bugPresent' = nextBug
       /\ rState' = [r \in Reviewers |-> IF rState[r] = "done" THEN "idle" ELSE rState[r]]
       /\ UNCHANGED <<threadState, threadSev, openThreadCount, hasHumanReply,
                      humanRepliesLost, spoofedMarkerInThread,
                      loupeDismissMarker, humanDismissedOracle,
                      suppressedWrongly, repostedAfterDismissal,
                      requestedChangesForHead, verifiedReplyCount,
                      rHead, rObservedBug, staleMutation>>

Done ==
  /\ prHead = 3
  /\ \A r \in Reviewers : rState[r] = "done" /\ rHead[r] = 3
  /\ UNCHANGED vars

Next ==
  \/ \E r \in Reviewers : StartReviewer(r)
  \/ \E r \in Reviewers : FinishReviewer(r)
  \/ HumanReply
  \/ UntrustedSpoofMarker
  \/ HumanResolve
  \/ AuthorizedDismissCommand
  \/ PushCommit
  \/ Done

Spec == Init /\ [][Next]_vars

\* Invariant 1: Never more than one open thread for the same finding.
NoDuplicateOpenThreads ==
  openThreadCount <= 1

\* Invariant 2: Unfixed open threads keep their human discussion replies intact.
HumanRepliesPreserved ==
  ~humanRepliesLost

\* Invariant 3: Whenever a blocker is active on the current head (and no stale mutation),
\* a REQUEST_CHANGES review was submitted for that head.
BlockerAlwaysRequestsChanges ==
  (threadState = "open" /\ threadSev = "blocker" /\
   \E r \in Reviewers : rState[r] = "done" /\ rHead[r] = prHead /\ ReviewerSev(r) = "blocker")
    => requestedChangesForHead[prHead]

\* Invariant 4: Untrusted user spoofing a dismissed-by marker never suppresses real findings.
NoSpoofedDismissal ==
  ~suppressedWrongly

\* Invariant 5: Human resolution or authorized `@loupe dismiss` permanently prevents re-posting.
DismissalAlwaysSticks ==
  ~repostedAfterDismissal

\* Invariant 6: A stale-head reviewer never mutates GitHub threads.
NoStaleHeadMutation ==
  ~staleMutation

\* Invariant 7: "Verified fixed" is posted at most once per commit SHA.
VerifiedFixedIdempotent ==
  \A c \in Commits : verifiedReplyCount[c] <= 1

====

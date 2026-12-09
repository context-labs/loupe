---- MODULE Spec ----
(*
 * Formal model of loupe's unified PR 4 thread lifecycle:
 *   1. Stateful incremental thread reconciliation (preserve open thread + human
 *      replies when still unfixed; edit in place + REQUEST_CHANGES on upgrade;
 *      reply "Verified fixed" once per SHA + resolve ONLY on clean runs where
 *      anchored lines were touched; never resolve live threads on degraded runs)
 *   2. Streaming multi-reviewer dedup upgrade-in-place (later reviewer upgrades
 *      warning -> blocker in place AND submits REQUEST_CHANGES)
 *   3. Authorized `@loupe dismiss [reason]` (Loupe-authored final reply with
 *      exact prefix + marker counts as permanent human dismissal; untrusted
 *      user spoofing does not; reopening a dismissed thread clears dismissal
 *      and supersedes any older marker on subsequent bot resolution)
 *   4. Concurrent push / stale-head race safety (head advancing mid-run never
 *      posts, upgrades, or falsely marks "Verified fixed" on stale head)
 *
 * Configuration toggles:
 *   StatefulReconcile            - TRUE preserves open thread when bug remains
 *   UpgradeRequestsChanges       - TRUE submits REQUEST_CHANGES on warning -> blocker
 *   VerifyLoupeAuthoredDismissal - TRUE requires Loupe authorship on dismissed-by marker
 *   CheckHeadBeforeMutate        - TRUE verifies runHead = prHead before GitHub writes
 *   GuardDegradedAndUntouched    - TRUE blocks degraded resolution & untouched Verified fixed
 *   SupersedeReopenedDismissal   - TRUE clears stale dismissal marker on reopened thread resolution
 *)
EXTENDS Naturals

CONSTANTS
  StatefulReconcile,
  UpgradeRequestsChanges,
  VerifyLoupeAuthoredDismissal,
  CheckHeadBeforeMutate,
  GuardDegradedAndUntouched,
  SupersedeReopenedDismissal

Commits == {1, 2, 3}
Reviewers == {"r1", "r2"}
SevRank(s) == IF s = "blocker" THEN 2 ELSE IF s = "warning" THEN 1 ELSE 0
ReviewerSev(r) == IF r = "r1" THEN "warning" ELSE "blocker"

VARIABLES
  prHead,                 \* current PR head commit (1..3)
  bugPresent,             \* TRUE while finding F is present at prHead
  linesTouched,           \* [Commits -> BOOLEAN]: whether commit c touched anchored lines
  threadState,            \* "absent" | "open" | "bot_resolved" | "dismissed_human" | "dismissed_cmd"
  threadSev,              \* "none" | "warning" | "blocker"
  openThreadCount,        \* number of currently open threads for F (0..2)
  hasHumanReply,          \* TRUE if a human replied inside the currently open thread
  humanRepliesLost,       \* TRUE if an unfixed open thread with human replies was closed+reposted
  spoofedMarkerInThread,  \* TRUE if an untrusted user commented a fake dismissed-by marker
  loupeDismissMarker,     \* TRUE if Loupe ever posted an authorized dismissed-by marker in this thread
  lastReplyIsDismissal,   \* TRUE iff the final reply in the thread is Loupe's authorized dismissal reply
  humanDismissedOracle,   \* TRUE iff currently dismissed by a human or authorized `@loupe dismiss`
  suppressedWrongly,      \* TRUE if F was suppressed without humanDismissedOracle
  repostedAfterDismissal, \* TRUE if F was posted while humanDismissedOracle is TRUE
  falseVerifiedFixed,     \* TRUE if "Verified fixed" was posted on a degraded run or untouched lines
  degradedResolvedOpen,   \* TRUE if a degraded run resolved an open thread
  activeBlockerOnHead,    \* [Commits -> BOOLEAN]: TRUE when a run confirmed an active blocker on commit c
  requestedChangesForHead,\* [Commits -> BOOLEAN]: whether REQUEST_CHANGES was sent for commit c
  verifiedReplyCount,     \* [Commits -> 0..2]: "Verified fixed" replies posted for commit c
  rState,                 \* [Reviewers -> "idle" | "running" | "done"]
  rHead,                  \* [Reviewers -> {0, 1, 2, 3}]: head SHA captured when reviewer started
  rObservedBug,           \* [Reviewers -> BOOLEAN]: whether reviewer found F
  rDegraded,              \* [Reviewers -> BOOLEAN]: whether this reviewer run degraded
  staleMutation           \* TRUE if a stale-head reviewer mutated GitHub state

vars == <<prHead, bugPresent, linesTouched, threadState, threadSev,
          openThreadCount, hasHumanReply, humanRepliesLost,
          spoofedMarkerInThread, loupeDismissMarker, lastReplyIsDismissal,
          humanDismissedOracle, suppressedWrongly, repostedAfterDismissal,
          falseVerifiedFixed, degradedResolvedOpen, activeBlockerOnHead,
          requestedChangesForHead, verifiedReplyCount, rState, rHead,
          rObservedBug, rDegraded, staleMutation>>

TypeOK ==
  /\ prHead \in Commits
  /\ bugPresent \in BOOLEAN
  /\ linesTouched \in [Commits -> BOOLEAN]
  /\ threadState \in {"absent", "open", "bot_resolved", "dismissed_human", "dismissed_cmd"}
  /\ threadSev \in {"none", "warning", "blocker"}
  /\ openThreadCount \in 0..2
  /\ hasHumanReply \in BOOLEAN
  /\ humanRepliesLost \in BOOLEAN
  /\ spoofedMarkerInThread \in BOOLEAN
  /\ loupeDismissMarker \in BOOLEAN
  /\ lastReplyIsDismissal \in BOOLEAN
  /\ humanDismissedOracle \in BOOLEAN
  /\ suppressedWrongly \in BOOLEAN
  /\ repostedAfterDismissal \in BOOLEAN
  /\ falseVerifiedFixed \in BOOLEAN
  /\ degradedResolvedOpen \in BOOLEAN
  /\ activeBlockerOnHead \in [Commits -> BOOLEAN]
  /\ requestedChangesForHead \in [Commits -> BOOLEAN]
  /\ verifiedReplyCount \in [Commits -> 0..2]
  /\ rState \in [Reviewers -> {"idle", "running", "done"}]
  /\ rHead \in [Reviewers -> {0} \union Commits]
  /\ rObservedBug \in [Reviewers -> BOOLEAN]
  /\ rDegraded \in [Reviewers -> BOOLEAN]
  /\ staleMutation \in BOOLEAN

Init ==
  /\ prHead = 1
  /\ bugPresent = TRUE
  /\ linesTouched = [c \in Commits |-> FALSE]
  /\ threadState = "absent"
  /\ threadSev = "none"
  /\ openThreadCount = 0
  /\ hasHumanReply = FALSE
  /\ humanRepliesLost = FALSE
  /\ spoofedMarkerInThread = FALSE
  /\ loupeDismissMarker = FALSE
  /\ lastReplyIsDismissal = FALSE
  /\ humanDismissedOracle = FALSE
  /\ suppressedWrongly = FALSE
  /\ repostedAfterDismissal = FALSE
  /\ falseVerifiedFixed = FALSE
  /\ degradedResolvedOpen = FALSE
  /\ activeBlockerOnHead = [c \in Commits |-> FALSE]
  /\ requestedChangesForHead = [c \in Commits |-> FALSE]
  /\ verifiedReplyCount = [c \in Commits |-> 0]
  /\ rState = [r \in Reviewers |-> "idle"]
  /\ rHead = [r \in Reviewers |-> 0]
  /\ rObservedBug = [r \in Reviewers |-> FALSE]
  /\ rDegraded = [r \in Reviewers |-> FALSE]
  /\ staleMutation = FALSE

\* Dismissal reader: human resolution OR verified Loupe-authored `@loupe dismiss` final reply.
IsDismissed ==
  \/ threadState = "dismissed_human"
  \/ (threadState = "dismissed_cmd" /\
        IF SupersedeReopenedDismissal THEN lastReplyIsDismissal ELSE loupeDismissMarker)
  \/ (threadState = "bot_resolved" /\
        IF SupersedeReopenedDismissal THEN lastReplyIsDismissal ELSE loupeDismissMarker)
  \/ (~VerifyLoupeAuthoredDismissal /\ threadState = "bot_resolved" /\ spoofedMarkerInThread)

\* Reviewer starts running on the current PR head.
\* A degraded run may miss an active bug (`observed = FALSE` even when `bugPresent = TRUE`).
StartReviewer(r) ==
  /\ (rState[r] = "idle" \/ (rState[r] = "done" /\ rHead[r] < prHead))
  /\ \E degraded \in BOOLEAN :
       \E observed \in (IF degraded THEN {FALSE, bugPresent} ELSE {bugPresent}) :
         /\ rState' = [rState EXCEPT ![r] = "running"]
         /\ rHead' = [rHead EXCEPT ![r] = prHead]
         /\ rDegraded' = [rDegraded EXCEPT ![r] = degraded]
         /\ rObservedBug' = [rObservedBug EXCEPT ![r] = observed]
         /\ UNCHANGED <<prHead, bugPresent, linesTouched, threadState,
                        threadSev, openThreadCount, hasHumanReply,
                        humanRepliesLost, spoofedMarkerInThread,
                        loupeDismissMarker, lastReplyIsDismissal,
                        humanDismissedOracle, suppressedWrongly,
                        repostedAfterDismissal, falseVerifiedFixed,
                        degradedResolvedOpen, activeBlockerOnHead,
                        requestedChangesForHead, verifiedReplyCount,
                        staleMutation>>

\* Reviewer finishes and reconciles / publishes against GitHub under the publish lock.
FinishReviewer(r) ==
  /\ rState[r] = "running"
  /\ LET runHead == rHead[r]
         stale == runHead # prHead
         foundBug == rObservedBug[r]
         degraded == rDegraded[r]
         touched == linesTouched[runHead]
         sev == ReviewerSev(r)
         dismissed == IsDismissed
     IN
       IF CheckHeadBeforeMutate /\ stale
       THEN
         \* Stale run skips all GitHub writes cleanly.
         /\ rState' = [rState EXCEPT ![r] = "done"]
         /\ UNCHANGED <<prHead, bugPresent, linesTouched, threadState,
                        threadSev, openThreadCount, hasHumanReply,
                        humanRepliesLost, spoofedMarkerInThread,
                        loupeDismissMarker, lastReplyIsDismissal,
                        humanDismissedOracle, suppressedWrongly,
                        repostedAfterDismissal, falseVerifiedFixed,
                        degradedResolvedOpen, activeBlockerOnHead,
                        requestedChangesForHead, verifiedReplyCount, rHead,
                        rObservedBug, rDegraded, staleMutation>>
       ELSE
         /\ staleMutation' = (staleMutation \/ stale)
         /\ rState' = [rState EXCEPT ![r] = "done"]
         /\ IF foundBug
            THEN
              IF dismissed
              THEN
                \* Finding suppressed by dismissal reader.
                /\ suppressedWrongly' = (suppressedWrongly \/ ~humanDismissedOracle)
                /\ UNCHANGED <<prHead, bugPresent, linesTouched, threadState,
                               threadSev, openThreadCount, hasHumanReply,
                               humanRepliesLost, spoofedMarkerInThread,
                               loupeDismissMarker, lastReplyIsDismissal,
                               humanDismissedOracle, repostedAfterDismissal,
                               falseVerifiedFixed, degradedResolvedOpen,
                               activeBlockerOnHead, requestedChangesForHead,
                               verifiedReplyCount, rHead, rObservedBug,
                               rDegraded>>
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
                    /\ activeBlockerOnHead' =
                         IF newSev = "blocker"
                         THEN [activeBlockerOnHead EXCEPT ![runHead] = TRUE]
                         ELSE activeBlockerOnHead
                    /\ requestedChangesForHead' =
                         IF needReqChanges
                         THEN [requestedChangesForHead EXCEPT ![runHead] = TRUE]
                         ELSE requestedChangesForHead
                    /\ repostedAfterDismissal' = (repostedAfterDismissal \/ humanDismissedOracle)
                    /\ UNCHANGED <<prHead, bugPresent, linesTouched,
                                   threadState, openThreadCount, hasHumanReply,
                                   humanRepliesLost, spoofedMarkerInThread,
                                   loupeDismissMarker, lastReplyIsDismissal,
                                   humanDismissedOracle, suppressedWrongly,
                                   falseVerifiedFixed, degradedResolvedOpen,
                                   verifiedReplyCount, rHead, rObservedBug,
                                   rDegraded>>
                ELSE
                  \* Broken non-stateful mode: resolve prior thread and repost fresh copy,
                  \* losing any human discussion replies.
                  /\ humanRepliesLost' = (humanRepliesLost \/ hasHumanReply)
                  /\ hasHumanReply' = FALSE
                  /\ threadSev' = sev
                  /\ activeBlockerOnHead' =
                       IF sev = "blocker"
                       THEN [activeBlockerOnHead EXCEPT ![runHead] = TRUE]
                       ELSE activeBlockerOnHead
                  /\ requestedChangesForHead' =
                       IF sev = "blocker"
                       THEN [requestedChangesForHead EXCEPT ![runHead] = TRUE]
                       ELSE requestedChangesForHead
                  /\ repostedAfterDismissal' = (repostedAfterDismissal \/ humanDismissedOracle)
                  /\ UNCHANGED <<prHead, bugPresent, linesTouched, threadState,
                                 openThreadCount, spoofedMarkerInThread,
                                 loupeDismissMarker, lastReplyIsDismissal,
                                 humanDismissedOracle, suppressedWrongly,
                                 falseVerifiedFixed, degradedResolvedOpen,
                                 verifiedReplyCount, rHead, rObservedBug,
                                 rDegraded>>
              ELSE
                \* No open thread exists: post a new thread.
                /\ threadState' = "open"
                /\ threadSev' = sev
                /\ openThreadCount' = openThreadCount + 1
                /\ hasHumanReply' = FALSE
                /\ lastReplyIsDismissal' = FALSE
                /\ loupeDismissMarker' = FALSE
                /\ spoofedMarkerInThread' = FALSE
                /\ activeBlockerOnHead' =
                     IF sev = "blocker"
                     THEN [activeBlockerOnHead EXCEPT ![runHead] = TRUE]
                     ELSE activeBlockerOnHead
                /\ requestedChangesForHead' =
                     IF sev = "blocker"
                     THEN [requestedChangesForHead EXCEPT ![runHead] = TRUE]
                     ELSE requestedChangesForHead
                /\ repostedAfterDismissal' = (repostedAfterDismissal \/ humanDismissedOracle)
                /\ UNCHANGED <<prHead, bugPresent, linesTouched,
                               humanRepliesLost, humanDismissedOracle,
                               suppressedWrongly, falseVerifiedFixed,
                               degradedResolvedOpen, verifiedReplyCount,
                               rHead, rObservedBug, rDegraded>>
            ELSE
              \* Reviewer did not emit F: decide whether to leave open, silently resolve,
              \* or reply "Verified fixed" + resolve.
              IF threadState = "open"
              THEN
                IF GuardDegradedAndUntouched /\ degraded
                THEN
                  \* Degraded run: leave open thread untouched.
                  UNCHANGED <<prHead, bugPresent, linesTouched, threadState,
                              threadSev, openThreadCount, hasHumanReply,
                              humanRepliesLost, spoofedMarkerInThread,
                              loupeDismissMarker, lastReplyIsDismissal,
                              humanDismissedOracle, suppressedWrongly,
                              repostedAfterDismissal, falseVerifiedFixed,
                              degradedResolvedOpen, activeBlockerOnHead,
                              requestedChangesForHead, verifiedReplyCount,
                              rHead, rObservedBug, rDegraded>>
                ELSE
                  LET postVerified ==
                        IF GuardDegradedAndUntouched
                        THEN (~degraded /\ touched /\ verifiedReplyCount[runHead] = 0)
                        ELSE (verifiedReplyCount[runHead] = 0)
                  IN
                    /\ threadState' = "bot_resolved"
                    /\ openThreadCount' = openThreadCount - 1
                    /\ degradedResolvedOpen' = (degradedResolvedOpen \/ degraded)
                    /\ falseVerifiedFixed' =
                         (falseVerifiedFixed \/ (postVerified /\ (degraded \/ ~touched)))
                    /\ verifiedReplyCount' =
                         IF postVerified
                         THEN [verifiedReplyCount EXCEPT ![runHead] = 1]
                         ELSE verifiedReplyCount
                    \* Posting Verified fixed or loupe:dismissal-superseded supersedes any
                    \* older dismissal marker on a reopened thread.
                    /\ lastReplyIsDismissal' =
                         IF SupersedeReopenedDismissal THEN FALSE ELSE lastReplyIsDismissal
                    /\ UNCHANGED <<prHead, bugPresent, linesTouched, threadSev,
                                   hasHumanReply, humanRepliesLost,
                                   spoofedMarkerInThread, loupeDismissMarker,
                                   humanDismissedOracle, suppressedWrongly,
                                   repostedAfterDismissal, activeBlockerOnHead,
                                   requestedChangesForHead, rHead, rObservedBug,
                                   rDegraded>>
              ELSE
                UNCHANGED <<prHead, bugPresent, linesTouched, threadState,
                            threadSev, openThreadCount, hasHumanReply,
                            humanRepliesLost, spoofedMarkerInThread,
                            loupeDismissMarker, lastReplyIsDismissal,
                            humanDismissedOracle, suppressedWrongly,
                            repostedAfterDismissal, falseVerifiedFixed,
                            degradedResolvedOpen, activeBlockerOnHead,
                            requestedChangesForHead, verifiedReplyCount, rHead,
                            rObservedBug, rDegraded>>

\* Human posts a discussion reply in the open thread.
HumanReply ==
  /\ threadState = "open"
  /\ ~hasHumanReply
  /\ hasHumanReply' = TRUE
  /\ UNCHANGED <<prHead, bugPresent, linesTouched, threadState, threadSev,
                 openThreadCount, humanRepliesLost, spoofedMarkerInThread,
                 loupeDismissMarker, lastReplyIsDismissal,
                 humanDismissedOracle, suppressedWrongly,
                 repostedAfterDismissal, falseVerifiedFixed,
                 degradedResolvedOpen, activeBlockerOnHead,
                 requestedChangesForHead, verifiedReplyCount, rState, rHead,
                 rObservedBug, rDegraded, staleMutation>>

\* Untrusted user tries to spoof a `<!-- loupe:dismissed-by:alice -->` marker in a reply.
UntrustedSpoofMarker ==
  /\ threadState = "open"
  /\ ~spoofedMarkerInThread
  /\ spoofedMarkerInThread' = TRUE
  /\ UNCHANGED <<prHead, bugPresent, linesTouched, threadState, threadSev,
                 openThreadCount, hasHumanReply, humanRepliesLost,
                 loupeDismissMarker, lastReplyIsDismissal,
                 humanDismissedOracle, suppressedWrongly,
                 repostedAfterDismissal, falseVerifiedFixed,
                 degradedResolvedOpen, activeBlockerOnHead,
                 requestedChangesForHead, verifiedReplyCount, rState, rHead,
                 rObservedBug, rDegraded, staleMutation>>

\* Human resolves the open thread directly in the GitHub UI.
HumanResolve ==
  /\ threadState = "open"
  /\ threadState' = "dismissed_human"
  /\ openThreadCount' = openThreadCount - 1
  /\ humanDismissedOracle' = TRUE
  /\ UNCHANGED <<prHead, bugPresent, linesTouched, threadSev, hasHumanReply,
                 humanRepliesLost, spoofedMarkerInThread, loupeDismissMarker,
                 lastReplyIsDismissal, suppressedWrongly,
                 repostedAfterDismissal, falseVerifiedFixed,
                 degradedResolvedOpen, activeBlockerOnHead,
                 requestedChangesForHead, verifiedReplyCount, rState, rHead,
                 rObservedBug, rDegraded, staleMutation>>

\* Authorized maintainer invokes `@loupe dismiss [reason]` inside the open thread.
\* Loupe posts the confirmation reply with its own author login and resolves the thread.
AuthorizedDismissCommand ==
  /\ threadState = "open"
  /\ threadState' = "dismissed_cmd"
  /\ openThreadCount' = openThreadCount - 1
  /\ loupeDismissMarker' = TRUE
  /\ lastReplyIsDismissal' = TRUE
  /\ humanDismissedOracle' = TRUE
  /\ UNCHANGED <<prHead, bugPresent, linesTouched, threadSev, hasHumanReply,
                 humanRepliesLost, spoofedMarkerInThread, suppressedWrongly,
                 repostedAfterDismissal, falseVerifiedFixed,
                 degradedResolvedOpen, activeBlockerOnHead,
                 requestedChangesForHead, verifiedReplyCount, rState, rHead,
                 rObservedBug, rDegraded, staleMutation>>

\* Maintainer reopens a previously dismissed thread in the GitHub UI so the
\* finding can be reconsidered. Any earlier `@loupe dismiss` reply remains in
\* the thread history, so a later bot resolution must supersede it.
HumanReopen ==
  /\ threadState \in {"dismissed_human", "dismissed_cmd"}
  /\ threadState' = "open"
  /\ openThreadCount' = openThreadCount + 1
  /\ humanDismissedOracle' = FALSE
  /\ UNCHANGED <<prHead, bugPresent, linesTouched, threadSev, hasHumanReply,
                 humanRepliesLost, spoofedMarkerInThread, loupeDismissMarker,
                 lastReplyIsDismissal, suppressedWrongly,
                 repostedAfterDismissal, falseVerifiedFixed,
                 degradedResolvedOpen, activeBlockerOnHead,
                 requestedChangesForHead, verifiedReplyCount, rState, rHead,
                 rObservedBug, rDegraded, staleMutation>>

\* Author pushes next commit (touching or not touching the anchored lines;
\* keeping the bug, fixing it, or reintroducing it).
PushCommit ==
  /\ prHead < 3
  /\ \E nextBug \in BOOLEAN :
       \E touched \in BOOLEAN :
         /\ prHead' = prHead + 1
         /\ bugPresent' = nextBug
         /\ linesTouched' = [linesTouched EXCEPT ![prHead + 1] = touched]
         /\ rState' = [r \in Reviewers |-> IF rState[r] = "done" THEN "idle" ELSE rState[r]]
         /\ UNCHANGED <<threadState, threadSev, openThreadCount, hasHumanReply,
                        humanRepliesLost, spoofedMarkerInThread,
                        loupeDismissMarker, lastReplyIsDismissal,
                        humanDismissedOracle, suppressedWrongly,
                        repostedAfterDismissal, falseVerifiedFixed,
                        degradedResolvedOpen, activeBlockerOnHead,
                        requestedChangesForHead, verifiedReplyCount, rHead,
                        rObservedBug, rDegraded, staleMutation>>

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
  \/ HumanReopen
  \/ PushCommit
  \/ Done

Spec == Init /\ [][Next]_vars

\* Invariant 1: Never more than one open thread for the same finding.
NoDuplicateOpenThreads ==
  openThreadCount <= 1

\* Invariant 2: Unfixed open threads keep their human discussion replies intact.
HumanRepliesPreserved ==
  ~humanRepliesLost

\* Invariant 3: Whenever a run confirms an active blocker on commit c (new,
\* kept, or upgraded in place), a REQUEST_CHANGES review was submitted for c.
BlockerAlwaysRequestsChanges ==
  \A c \in Commits : activeBlockerOnHead[c] => requestedChangesForHead[c]

\* Invariant 4: Untrusted user spoofing or stale reopened dismissal marker never
\* suppresses a finding when humanDismissedOracle is FALSE.
NoSpoofedDismissal ==
  ~suppressedWrongly

\* Invariant 5: Human resolution or authorized `@loupe dismiss` prevents re-posting
\* while dismissed (until explicitly reopened).
DismissalAlwaysSticks ==
  ~repostedAfterDismissal

\* Invariant 6: A stale-head reviewer never mutates GitHub threads.
NoStaleHeadMutation ==
  ~staleMutation

\* Invariant 7: "Verified fixed" is posted at most once per commit SHA.
VerifiedFixedIdempotent ==
  \A c \in Commits : verifiedReplyCount[c] <= 1

\* Invariant 8: "Verified fixed" is never posted on a degraded run or untouched lines.
NoFalseVerifiedFixed ==
  ~falseVerifiedFixed

\* Invariant 9: A degraded run never resolves an open thread.
DegradedNeverResolvesOpen ==
  ~degradedResolvedOpen

====

---- MODULE Spec ----
(*
 * Formal model of loupe's incremental review thread lifecycle:
 *   - `snapshotPriorComments` + `cleanupPriorComments` (`packages/core/src/github.ts`)
 *   - `listResolvedLoupeFindings` (`packages/core/src/github.ts`)
 *   - `applyDismissals` (`packages/core/src/index.ts`)
 *
 * Models one finding F on file P across commits 1..3 while a human may resolve
 * an open thread at any point, and pushes may keep, fix, or delete file P.
 *
 * Configuration toggles:
 *   MatchGraphqlBotLogin - TRUE when snapshotPriorComments recognizes GitHub
 *                          GraphQL's "github-actions" author.login as self
 *                          ("github-actions[bot]"). FALSE reproduces the
 *                          pre-fix bug where prior threads are never resolved.
 *   ExcludeBotResolved   - TRUE when listResolvedLoupeFindings ignores threads
 *                          with resolvedBy == self. FALSE reproduces the ghost
 *                          dismissal bug where Loupe's own supersede cleanup
 *                          poisons applyDismissals on the next commit.
 *)
EXTENDS Naturals, FiniteSets

CONSTANTS
  MatchGraphqlBotLogin,
  ExcludeBotResolved

Commits == 1..3

VARIABLES
  head,                \* current PR head commit (1..3)
  fileExists,          \* TRUE while file P exists at head
  bugPresent,          \* TRUE while bug F still exists in P
  threads,             \* [c \in Commits -> "absent" | "open" | "resolved_bot" | "resolved_human"]
  humanDismissed,      \* oracle: TRUE iff a human ever resolved a thread for F
  reviewedHead,        \* last commit reviewed by loupe (0..3)
  suppressedOnCurrent  \* TRUE if the last review suppressed F via applyDismissals

vars == <<head, fileExists, bugPresent, threads, humanDismissed, reviewedHead, suppressedOnCurrent>>

TypeOK ==
  /\ head \in Commits
  /\ fileExists \in BOOLEAN
  /\ bugPresent \in BOOLEAN
  /\ threads \in [Commits -> {"absent", "open", "resolved_bot", "resolved_human"}]
  /\ humanDismissed \in BOOLEAN
  /\ reviewedHead \in {0} \union Commits
  /\ suppressedOnCurrent \in BOOLEAN

Init ==
  /\ head = 1
  /\ fileExists = TRUE
  /\ bugPresent = TRUE
  /\ threads = [c \in Commits |-> "absent"]
  /\ humanDismissed = FALSE
  /\ reviewedHead = 0
  /\ suppressedOnCurrent = FALSE

\* Author pushes a new commit touching file P (bug may remain or be fixed).
PushModifyFile ==
  /\ fileExists = TRUE
  /\ head < 3
  /\ \E stillBuggy \in BOOLEAN :
       /\ head' = head + 1
       /\ bugPresent' = stillBuggy
       /\ suppressedOnCurrent' = FALSE
       /\ UNCHANGED <<fileExists, threads, humanDismissed, reviewedHead>>

\* Author pushes a commit deleting or renaming file P (stranding open threads).
PushDeleteFile ==
  /\ fileExists = TRUE
  /\ head < 3
  /\ head' = head + 1
  /\ fileExists' = FALSE
  /\ bugPresent' = FALSE
  /\ suppressedOnCurrent' = FALSE
  /\ UNCHANGED <<threads, humanDismissed, reviewedHead>>

\* A human resolves an open loupe thread (dismissing or acknowledging as fixed).
HumanResolve(c) ==
  /\ threads[c] = "open"
  /\ threads' = [threads EXCEPT ![c] = "resolved_human"]
  /\ humanDismissed' = TRUE
  /\ UNCHANGED <<head, fileExists, bugPresent, reviewedHead, suppressedOnCurrent>>

\* Loupe reviews the current head:
\*   1. Snapshot prior open threads (before posting)
\*   2. Apply dismissal filter from listResolvedLoupeFindings
\*   3. Post new thread if bug is present and not dismissed
\*   4. Resolve snapshotted prior threads
RunReview ==
  /\ reviewedHead < head
  /\ LET dismissed ==
           IF ExcludeBotResolved
           THEN \E c \in Commits : threads[c] = "resolved_human"
           ELSE \E c \in Commits : threads[c] \in {"resolved_human", "resolved_bot"}
         shouldPost == fileExists /\ bugPresent /\ ~dismissed
         toResolve ==
           IF MatchGraphqlBotLogin
           THEN {c \in Commits : threads[c] = "open"}
           ELSE {}
     IN /\ threads' = [c \in Commits |->
                         IF c = head /\ shouldPost THEN "open"
                         ELSE IF c \in toResolve THEN "resolved_bot"
                         ELSE threads[c]]
        /\ reviewedHead' = head
        /\ suppressedOnCurrent' = (fileExists /\ bugPresent /\ dismissed)
        /\ UNCHANGED <<head, fileExists, bugPresent, humanDismissed>>

Done ==
  /\ reviewedHead = head
  /\ (head = 3 \/ ~fileExists)
  /\ UNCHANGED vars

Next ==
  \/ PushModifyFile
  \/ PushDeleteFile
  \/ \E c \in Commits : HumanResolve(c)
  \/ RunReview
  \/ Done

Spec == Init /\ [][Next]_vars

(*
 * Invariant 1 (NoGhostDismissal):
 * applyDismissals must NEVER suppress a real finding unless a human actually
 * resolved a prior thread for it. Bot supersede cleanup must not poison future runs.
 *)
NoGhostDismissal ==
  suppressedOnCurrent => humanDismissed

(*
 * Invariant 2 (NoDuplicateOpenThreads):
 * At most one open loupe thread for F exists at any time — re-reviews resolve
 * superseded prior threads rather than piling up duplicates.
 *)
NoDuplicateOpenThreads ==
  Cardinality({c \in Commits : threads[c] = "open"}) <= 1

(*
 * Invariant 3 (NoStrandedOpenThreads):
 * Once a commit that deletes/renames file P has been reviewed, no open thread
 * remains stranded on P.
 *)
NoStrandedOpenThreads ==
  (~fileExists /\ reviewedHead = head) =>
    (\A c \in Commits : threads[c] # "open")

(*
 * Invariant 4 (HumanDismissalSticks):
 * Once a human has resolved a thread for F, no subsequent review re-posts F.
 *)
HumanDismissalSticks ==
  (humanDismissed /\ reviewedHead = head) => (threads[head] # "open")

====

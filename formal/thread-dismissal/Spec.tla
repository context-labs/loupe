---- MODULE Spec ----
(*
 * Formal model of loupe's review-thread resolution and semantic dismissal
 * lifecycle (`packages/core/src/github.ts`, `packages/core/src/index.ts`).
 *
 * Across incremental pushes on a PR, loupe posts inline findings, auto-resolves
 * its own prior open threads during `cleanupPriorComments` (default policy
 * `priorComments = "resolve"`), and suppresses new findings matching threads
 * returned by `listResolvedLoupeFindings` via `isDismissedFinding` (exact OR
 * semantic match within +/-15 lines and trigram similarity >= 0.45).
 *
 * Two findings exist in the same file within +/-15 lines with overlapping prose:
 *   F1 - original finding raised on commit 1
 *   F2 - distinct later finding near F1 that semantically matches F1
 *
 * Configuration toggle compares pre-fix `main` against the fixed resolver check:
 *   RequireHumanResolver = FALSE -> `listResolvedLoupeFindings` accepts every
 *                                   `isResolved = true` thread regardless of
 *                                   `resolvedBy` (current main).
 *   RequireHumanResolver = TRUE  -> `listResolvedLoupeFindings` requires an
 *                                   attributable human `resolvedBy` (not self,
 *                                   not `[bot]`/`github-actions`, not null).
 *)
EXTENDS Naturals

CONSTANTS
  RequireHumanResolver

Threads == {"T1", "T2", "T3"}
Findings == {"F1", "F2"}

\* F1 matches F1 (exact/reworded) and semantically overlaps distinct nearby F2.
SemanticMatch(candidate, prior) ==
  (candidate = prior) \/ (candidate = "F2" /\ prior = "F1")

VARIABLES
  round,                           \* review round (0..3)
  threadStatus,                    \* [t \in Threads |-> "absent" | "open" | "bot_resolved" | "human_resolved" | "unknown_resolved"]
  threadFinding,                   \* [t \in Threads |-> "none" | "F1" | "F2"]
  humanDismissed,                  \* subset of Findings resolved by a human
  lastDismissalSet,                \* subset of Threads returned by listResolvedLoupeFindings
  suppressedWithoutHumanDismissal, \* subset of Findings wrongly suppressed with no human dismissal
  repostedAfterHumanDismissal      \* subset of Findings re-posted despite human dismissal

vars == <<round, threadStatus, threadFinding, humanDismissed, lastDismissalSet,
          suppressedWithoutHumanDismissal, repostedAfterHumanDismissal>>

TypeOK ==
  /\ round \in 0..3
  /\ threadStatus \in [Threads -> {"absent", "open", "bot_resolved", "human_resolved", "unknown_resolved"}]
  /\ threadFinding \in [Threads -> {"none"} \union Findings]
  /\ humanDismissed \subseteq Findings
  /\ lastDismissalSet \subseteq Threads
  /\ suppressedWithoutHumanDismissal \subseteq Findings
  /\ repostedAfterHumanDismissal \subseteq Findings

Init ==
  /\ round = 0
  /\ threadStatus = [t \in Threads |-> "absent"]
  /\ threadFinding = [t \in Threads |-> "none"]
  /\ humanDismissed = {}
  /\ lastDismissalSet = {}
  /\ suppressedWithoutHumanDismissal = {}
  /\ repostedAfterHumanDismissal = {}

\* Human clicks "Resolve conversation" on an open loupe thread.
HumanResolve(t) ==
  /\ round > 0
  /\ round < 3
  /\ threadStatus[t] = "open"
  /\ threadStatus' = [threadStatus EXCEPT ![t] = "human_resolved"]
  /\ humanDismissed' = humanDismissed \union {threadFinding[t]}
  /\ UNCHANGED <<round, threadFinding, lastDismissalSet,
                 suppressedWithoutHumanDismissal, repostedAfterHumanDismissal>>

\* Another bot or unattributed system actor resolves an open thread
\* (resolvedBy is `*[bot]`, `github-actions`, or `null`).
OtherBotOrUnknownResolve(t) ==
  /\ round > 0
  /\ round < 3
  /\ threadStatus[t] = "open"
  /\ threadStatus' = [threadStatus EXCEPT ![t] = "unknown_resolved"]
  /\ UNCHANGED <<round, threadFinding, humanDismissed, lastDismissalSet,
                 suppressedWithoutHumanDismissal, repostedAfterHumanDismissal>>

\* Incremental review on commit `round + 1` detects candidate finding `f`.
\* 1. `listResolvedLoupeFindings` collects resolved threads (with or without resolver check).
\* 2. `applyDismissals` checks `isDismissedFinding(f, resolved)`.
\* 3. `postReview` opens a new thread if not suppressed, then `cleanupPriorComments`
\*    auto-resolves prior open threads as `bot_resolved`.
RunReview(f) ==
  /\ round < 3
  /\ LET nextSlot == IF round = 0 THEN "T1" ELSE IF round = 1 THEN "T2" ELSE "T3"
         dismissalThreads ==
           IF RequireHumanResolver
           THEN {t \in Threads : threadStatus[t] = "human_resolved"}
           ELSE {t \in Threads : threadStatus[t] \in {"bot_resolved", "human_resolved", "unknown_resolved"}}
         suppressed ==
           \E t \in dismissalThreads : SemanticMatch(f, threadFinding[t])
         \* Only a thread actually resolved by a human legitimately justifies suppression.
         legitimatelyDismissed ==
           \E h \in humanDismissed : SemanticMatch(f, h)
     IN
       /\ round' = round + 1
       /\ lastDismissalSet' = dismissalThreads
       /\ suppressedWithoutHumanDismissal' =
            IF suppressed /\ ~legitimatelyDismissed
            THEN suppressedWithoutHumanDismissal \union {f}
            ELSE suppressedWithoutHumanDismissal
       /\ repostedAfterHumanDismissal' =
            IF ~suppressed /\ (f \in humanDismissed)
            THEN repostedAfterHumanDismissal \union {f}
            ELSE repostedAfterHumanDismissal
       /\ threadStatus' =
            [t \in Threads |->
              IF t = nextSlot /\ ~suppressed THEN "open"
              ELSE IF threadStatus[t] = "open" THEN "bot_resolved"
              ELSE threadStatus[t]]
       /\ threadFinding' =
            [t \in Threads |->
              IF t = nextSlot /\ ~suppressed THEN f
              ELSE threadFinding[t]]
       /\ UNCHANGED humanDismissed

Done ==
  /\ round = 3
  /\ UNCHANGED vars

Next ==
  \/ \E t \in Threads : HumanResolve(t)
  \/ \E t \in Threads : OtherBotOrUnknownResolve(t)
  \/ \E f \in Findings : RunReview(f)
  \/ Done

Spec == Init /\ [][Next]_vars

(*
 * Invariant 1 (NoAutoResolvedInDismissalSet):
 * Bot auto-resolved threads and unattributed/other-bot resolved threads must
 * never enter the dismissal set returned by `listResolvedLoupeFindings`.
 *)
NoAutoResolvedInDismissalSet ==
  \A t \in lastDismissalSet : threadStatus[t] = "human_resolved"

(*
 * Invariant 2 (NoSuppressionWithoutHumanDismissal):
 * Neither an unfixed re-raised finding (F1) nor a distinct nearby finding (F2)
 * may be suppressed by `isDismissedFinding` unless a human resolved a matching
 * thread.
 *)
NoSuppressionWithoutHumanDismissal ==
  suppressedWithoutHumanDismissal = {}

(*
 * Invariant 3 (HumanDismissalHonored):
 * A finding explicitly resolved by a human is still suppressed on later runs.
 *)
HumanDismissalHonored ==
  repostedAfterHumanDismissal = {}

====

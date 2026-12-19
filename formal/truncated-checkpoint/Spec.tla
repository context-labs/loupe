---- MODULE Spec ----
(*
 * Formal model of Loupe's multi-push checkpoint state machine for repeated
 * soft coverage-degraded (`truncatedLegs`, `fallbackLegs`, or full-coverage
 * headless `mode === "fallback"`) runs
 * (`packages/core/src/github.ts`, `packages/core/src/index.ts`).
 *
 * Across a sequence of PR pushes `1..MaxPushes`, each review finishes as:
 *   "clean"          - non-degraded review; advances baselineSha to push,
 *                      resets truncatedStreak to 0, may dismiss stale reviews
 *                      and reconcile prior threads.
 *   "truncated_only" - degraded ONLY by soft coverage degradation: a leg hit
 *                      max-turns wrap-up without an inlined diff
 *                      (`truncatedLegs`) or fell back to diff-only headless
 *                      review (`fallbackLegs` / full-coverage `fallback`),
 *                      with all shards surviving, verify passed/skipped, and
 *                      0 malformed/salvaged/uncovered.
 *                      Attempt 1 on a baseline holds baselineSha for one retry;
 *                      hitting `MaxTruncatedAttempts` advances baselineSha to
 *                      the current push while keeping the run degraded so
 *                      subsequent pushes cannot loop infinitely on the full PR.
 *   "hard_degraded"  - degraded for any other reason (failed leg, uncovered
 *                      files, failed shards, verify failure, malformed output,
 *                      unknown history). Never advances baselineSha and resets
 *                      the recoverable-degraded streak.
 *)
EXTENDS Naturals

CONSTANTS
  MaxPushes,
  MaxTruncatedAttempts,
  AllowHardDegradedAdvance,
  DismissOnAdvancedTruncated,
  AllowGhostResolveOnDegraded

VARIABLES
  push,                    \* 0..MaxPushes (current PR head commit index)
  baselineSha,             \* 0..MaxPushes (persisted sha= baseline; 0 = none)
  truncatedStreak,         \* consecutive truncated_only attempts held on baselineSha
  truncatedOnlyStuckCount, \* consecutive truncated_only runs without baseline advancing
  lastDegraded,            \* BOOLEAN
  lastStaleDismissed,      \* BOOLEAN
  lastGhostResolved,       \* BOOLEAN
  hadFirstTruncatedAdvance,\* BOOLEAN (latched violation witness)
  hadHardDegradedAdvance   \* BOOLEAN (latched violation witness)

vars == <<push, baselineSha, truncatedStreak, truncatedOnlyStuckCount,
          lastDegraded, lastStaleDismissed, lastGhostResolved,
          hadFirstTruncatedAdvance, hadHardDegradedAdvance>>

TypeOK ==
  /\ push \in 0..MaxPushes
  /\ baselineSha \in 0..MaxPushes
  /\ baselineSha <= push
  /\ truncatedStreak \in 0..MaxPushes
  /\ truncatedOnlyStuckCount \in 0..MaxPushes
  /\ lastDegraded \in BOOLEAN
  /\ lastStaleDismissed \in BOOLEAN
  /\ lastGhostResolved \in BOOLEAN
  /\ hadFirstTruncatedAdvance \in BOOLEAN
  /\ hadHardDegradedAdvance \in BOOLEAN

Init ==
  /\ push = 0
  /\ baselineSha = 0
  /\ truncatedStreak = 0
  /\ truncatedOnlyStuckCount = 0
  /\ lastDegraded = FALSE
  /\ lastStaleDismissed = FALSE
  /\ lastGhostResolved = FALSE
  /\ hadFirstTruncatedAdvance = FALSE
  /\ hadHardDegradedAdvance = FALSE

RunClean ==
  /\ push < MaxPushes
  /\ LET nextPush == push + 1
     IN /\ push' = nextPush
        /\ baselineSha' = nextPush
        /\ truncatedStreak' = 0
        /\ truncatedOnlyStuckCount' = 0
        /\ lastDegraded' = FALSE
        /\ lastStaleDismissed' = TRUE
        /\ lastGhostResolved' = FALSE
        /\ UNCHANGED <<hadFirstTruncatedAdvance, hadHardDegradedAdvance>>

RunTruncatedOnly ==
  /\ push < MaxPushes
  /\ LET nextPush == push + 1
         nextCount == truncatedStreak + 1
         advances == nextCount >= MaxTruncatedAttempts
     IN /\ push' = nextPush
        /\ baselineSha' = IF advances THEN nextPush ELSE baselineSha
        /\ truncatedStreak' = IF advances THEN 0 ELSE nextCount
        /\ truncatedOnlyStuckCount' = IF advances THEN 0 ELSE truncatedOnlyStuckCount + 1
        /\ lastDegraded' = TRUE
        /\ lastStaleDismissed' = IF advances /\ DismissOnAdvancedTruncated THEN TRUE ELSE FALSE
        /\ lastGhostResolved' = IF advances /\ AllowGhostResolveOnDegraded THEN TRUE ELSE FALSE
        /\ hadFirstTruncatedAdvance' =
             (hadFirstTruncatedAdvance \/ (truncatedStreak = 0 /\ advances))
        /\ UNCHANGED hadHardDegradedAdvance

RunHardDegraded ==
  /\ push < MaxPushes
  /\ LET nextPush == push + 1
         advances == AllowHardDegradedAdvance
     IN /\ push' = nextPush
        /\ baselineSha' = IF advances THEN nextPush ELSE baselineSha
        /\ truncatedStreak' = 0
        /\ truncatedOnlyStuckCount' = 0
        /\ lastDegraded' = TRUE
        /\ lastStaleDismissed' = FALSE
        /\ lastGhostResolved' = FALSE
        /\ hadHardDegradedAdvance' = (hadHardDegradedAdvance \/ advances)
        /\ UNCHANGED hadFirstTruncatedAdvance

Next ==
  \/ RunClean
  \/ RunTruncatedOnly
  \/ RunHardDegraded

Spec == Init /\ [][Next]_vars

\* Safety 1: A first truncated_only run on a fresh baseline never advances
\* baselineSha prematurely (transient turn-caps always get one full retry).
NoFirstTruncatedAdvance ==
  ~hadFirstTruncatedAdvance

\* Safety 2: Hard degraded runs (failed leg, uncovered files, failed shards,
\* verify failure, malformed output, unknown history) never advance baselineSha.
NoHardDegradedAdvance ==
  ~hadHardDegradedAdvance

\* Safety 3: No degraded run (including one that advances baselineSha after
\* hitting the truncated-only replay cap) may dismiss stale REQUEST_CHANGES
\* or ghost-resolve prior open threads.
NoDegradedDismissalOrGhostResolve ==
  lastDegraded => (~lastStaleDismissed /\ ~lastGhostResolved)

\* Safety 4 (anti-death-spiral): Consecutive truncated_only runs stuck on the
\* same baseline without advancing are strictly bounded (< 2 held runs).
BoundedTruncatedReplay ==
  truncatedOnlyStuckCount <= 1

====

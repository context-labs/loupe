---- MODULE Spec ----
(*
 * Formal model of Loupe's sharded multi-leg review coverage, refreshPaths
 * pruning, degradation, and wrap-up truncation protocol
 * (`packages/core/src/index.ts`, `packages/core/src/github.ts`,
 * `packages/core/src/shard.ts`).
 *
 * A PR has 2 disjoint shards (1 and 2) reviewed by 2 ensemble legs ("L1", "L2").
 * Prior open Loupe threads exist on both shards, and a prior stale
 * REQUEST_CHANGES review is pending dismissal.
 *
 * Each (leg, shard) nondeterministically finishes as:
 *   "ok"                  - completed normally; shard is covered by this leg
 *   "ok_wrapup_inlined"   - hit turn-limit wrap-up with diff already inlined in prompt;
 *                           does NOT populate truncatedLegs or degrade the run
 *   "ok_wrapup_truncated" - hit turn-limit wrap-up without inlined diff;
 *                           populates truncatedLegs so unread files cannot advance baseline
 *   "failed"              - failed after retry; shard is NOT covered by this leg
 *
 * Configuration toggles compare the fixed protocol against broken variants:
 *   PruneUncoveredRefresh  - exclude uncovered shards from refreshPaths so
 *                            reconcilePriorThreads never ghost-resolves them
 *   DegradeOnUncovered     - mark run degraded when uncoveredShards # {}
 *                            (prevents baseline advance and stale dismissal)
 *   DegradeOnTruncated     - mark run degraded when truncatedLegs # {}
 *                            (prevents baseline advance past unread files)
 *   DegradeOnInlinedWrapUp - broken variant: treat inlined wrap-up as degraded
 *                            (blocks baseline progress even when full diff was seen)
 *)
EXTENDS Naturals

CONSTANTS
  PruneUncoveredRefresh,
  DegradeOnUncovered,
  DegradeOnTruncated,
  DegradeOnInlinedWrapUp

Legs == {"L1", "L2"}
Shards == {1, 2}

VARIABLES
  phase,            \* "run" | "merge" | "published" | "aborted"
  shardOutcome,     \* [Legs -> [Shards -> "pending" | "ok" | "ok_wrapup_inlined" | "ok_wrapup_truncated" | "failed"]]
  coveredShards,    \* subset of Shards covered by >= 1 surviving leg
  refreshShards,    \* subset of Shards eligible for prior-thread reconciliation
  resolvedThreads,  \* subset of Shards whose prior open threads were resolved
  failedLegs,       \* subset of Legs whose shards all failed
  truncatedLegs,    \* subset of Legs with any "ok_wrapup_truncated" shard
  degraded,         \* BOOLEAN (blocks baseline advance & stale dismissal)
  baselineAdvanced, \* BOOLEAN (sha= marker advanced to current head)
  staleDismissed    \* BOOLEAN (prior REQUEST_CHANGES review dismissed)

vars == <<phase, shardOutcome, coveredShards, refreshShards, resolvedThreads,
          failedLegs, truncatedLegs, degraded, baselineAdvanced, staleDismissed>>

Outcomes == {"pending", "ok", "ok_wrapup_inlined", "ok_wrapup_truncated", "failed"}

TypeOK ==
  /\ phase \in {"run", "merge", "published", "aborted"}
  /\ shardOutcome \in [Legs -> [Shards -> Outcomes]]
  /\ coveredShards \subseteq Shards
  /\ refreshShards \subseteq Shards
  /\ resolvedThreads \subseteq Shards
  /\ failedLegs \subseteq Legs
  /\ truncatedLegs \subseteq Legs
  /\ degraded \in BOOLEAN
  /\ baselineAdvanced \in BOOLEAN
  /\ staleDismissed \in BOOLEAN

Init ==
  /\ phase = "run"
  /\ shardOutcome = [l \in Legs |-> [s \in Shards |-> "pending"]]
  /\ coveredShards = {}
  /\ refreshShards = {}
  /\ resolvedThreads = {}
  /\ failedLegs = {}
  /\ truncatedLegs = {}
  /\ degraded = FALSE
  /\ baselineAdvanced = FALSE
  /\ staleDismissed = FALSE

AllShardsSettled(outcomes) ==
  \A l \in Legs : \A s \in Shards : outcomes[l][s] # "pending"

SettleShard(l, s, res) ==
  /\ phase = "run"
  /\ shardOutcome[l][s] = "pending"
  /\ res \in {"ok", "ok_wrapup_inlined", "ok_wrapup_truncated", "failed"}
  /\ LET nextOutcomes == [shardOutcome EXCEPT ![l][s] = res]
     IN /\ shardOutcome' = nextOutcomes
        /\ phase' = IF AllShardsSettled(nextOutcomes) THEN "merge" ELSE "run"
  /\ UNCHANGED <<coveredShards, refreshShards, resolvedThreads, failedLegs,
                 truncatedLegs, degraded, baselineAdvanced, staleDismissed>>

SurvivingShard(l, s) ==
  shardOutcome[l][s] \in {"ok", "ok_wrapup_inlined", "ok_wrapup_truncated"}

LegSurvived(l) ==
  \E s \in Shards : SurvivingShard(l, s)

MergeAndPublish ==
  /\ phase = "merge"
  /\ LET survLegs == {l \in Legs : LegSurvived(l)}
         fLegs == Legs \ survLegs
         tLegs == {l \in survLegs : \E s \in Shards : shardOutcome[l][s] = "ok_wrapup_truncated"}
         iLegs == {l \in survLegs : \E s \in Shards : shardOutcome[l][s] = "ok_wrapup_inlined"}
         covered == {s \in Shards : \E l \in survLegs : SurvivingShard(l, s)}
         uncovered == Shards \ covered
         effRefresh == IF PruneUncoveredRefresh THEN covered ELSE Shards
         isDeg ==
           \/ fLegs # {}
           \/ (DegradeOnUncovered /\ uncovered # {})
           \/ (DegradeOnTruncated /\ tLegs # {})
           \/ (DegradeOnInlinedWrapUp /\ iLegs # {})
     IN IF survLegs = {}
        THEN /\ phase' = "aborted"
             /\ failedLegs' = fLegs
             /\ UNCHANGED <<shardOutcome, coveredShards, refreshShards,
                            resolvedThreads, truncatedLegs, degraded,
                            baselineAdvanced, staleDismissed>>
        ELSE /\ phase' = "published"
             /\ coveredShards' = covered
             /\ refreshShards' = effRefresh
             /\ resolvedThreads' = IF isDeg THEN {} ELSE effRefresh
             /\ failedLegs' = fLegs
             /\ truncatedLegs' = tLegs
             /\ degraded' = isDeg
             /\ baselineAdvanced' = ~isDeg
             /\ staleDismissed' = ~isDeg
             /\ UNCHANGED shardOutcome

Next ==
  \/ \E l \in Legs, s \in Shards, res \in {"ok", "ok_wrapup_inlined", "ok_wrapup_truncated", "failed"} :
       SettleShard(l, s, res)
  \/ MergeAndPublish

Spec == Init /\ [][Next]_vars

\* Safety 1: Prior open threads on any uncovered shard are NEVER ghost-resolved.
NoGhostResolution ==
  phase = "published" => (resolvedThreads \subseteq coveredShards)

\* Safety 2: If any shard went uncovered by all surviving legs OR any surviving
\* leg was turn-capped without an inlined diff, neither the incremental
\* baseline sha= nor stale REQUEST_CHANGES dismissal may advance.
NoPrematureBaselineOrDismissal ==
  (phase = "published" /\ (coveredShards # Shards \/ truncatedLegs # {})) =>
    (~baselineAdvanced /\ ~staleDismissed)

\* Safety 3 (anti-livelock): When all legs survived, every shard was covered,
\* and no leg hit non-inlined turn-limit truncation (inlined wrap-up is safe
\* because the full diff was already in the prompt), the run must NOT degrade
\* or block baseline advancement.
InlinedWrapUpDoesNotBlockProgress ==
  (phase = "published" /\ failedLegs = {} /\ coveredShards = Shards /\ truncatedLegs = {}) =>
    (~degraded /\ baselineAdvanced)

====

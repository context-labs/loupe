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
 *   "ok_fallback"         - agentic shard fell back to full-coverage diff-only headless review;
 *                           populates fallbackLegs (holds baseline on attempt 1, bounded advance on attempt 2)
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
  priorTruncatedStreak, \* 0 (attempt 1) or 1 (consecutive turn-cap-only retry attempt 2)
  shardOutcome,     \* [Legs -> [Shards -> "pending" | "ok" | "ok_wrapup_inlined" | "ok_wrapup_truncated" | "ok_fallback" | "failed"]]
  coveredShards,    \* subset of Shards covered by >= 1 surviving leg
  refreshShards,    \* subset of Shards eligible for prior-thread reconciliation
  resolvedThreads,  \* subset of Shards whose prior open threads were resolved
  failedLegs,       \* subset of Legs whose shards all failed
  truncatedLegs,    \* subset of Legs with any "ok_wrapup_truncated" shard
  fallbackLegs,     \* subset of Legs with any "ok_fallback" shard
  degraded,         \* BOOLEAN (blocks stale dismissal & thread resolution; blocks baseline advance except bounded retry cap)
  baselineAdvanced, \* BOOLEAN (sha= marker advanced to current head)
  staleDismissed    \* BOOLEAN (prior REQUEST_CHANGES review dismissed)

vars == <<phase, priorTruncatedStreak, shardOutcome, coveredShards, refreshShards,
          resolvedThreads, failedLegs, truncatedLegs, fallbackLegs, degraded,
          baselineAdvanced, staleDismissed>>

Outcomes == {"pending", "ok", "ok_wrapup_inlined", "ok_wrapup_truncated", "ok_fallback", "failed"}

TypeOK ==
  /\ phase \in {"run", "merge", "published", "aborted"}
  /\ priorTruncatedStreak \in {0, 1}
  /\ shardOutcome \in [Legs -> [Shards -> Outcomes]]
  /\ coveredShards \subseteq Shards
  /\ refreshShards \subseteq Shards
  /\ resolvedThreads \subseteq Shards
  /\ failedLegs \subseteq Legs
  /\ truncatedLegs \subseteq Legs
  /\ fallbackLegs \subseteq Legs
  /\ degraded \in BOOLEAN
  /\ baselineAdvanced \in BOOLEAN
  /\ staleDismissed \in BOOLEAN

Init ==
  /\ phase = "run"
  /\ priorTruncatedStreak \in {0, 1}
  /\ shardOutcome = [l \in Legs |-> [s \in Shards |-> "pending"]]
  /\ coveredShards = {}
  /\ refreshShards = {}
  /\ resolvedThreads = {}
  /\ failedLegs = {}
  /\ truncatedLegs = {}
  /\ fallbackLegs = {}
  /\ degraded = FALSE
  /\ baselineAdvanced = FALSE
  /\ staleDismissed = FALSE

AllShardsSettled(outcomes) ==
  \A l \in Legs : \A s \in Shards : outcomes[l][s] # "pending"

SettleShard(l, s, res) ==
  /\ phase = "run"
  /\ shardOutcome[l][s] = "pending"
  /\ res \in {"ok", "ok_wrapup_inlined", "ok_wrapup_truncated", "ok_fallback", "failed"}
  /\ LET nextOutcomes == [shardOutcome EXCEPT ![l][s] = res]
     IN /\ shardOutcome' = nextOutcomes
        /\ phase' = IF AllShardsSettled(nextOutcomes) THEN "merge" ELSE "run"
  /\ UNCHANGED <<priorTruncatedStreak, coveredShards, refreshShards, resolvedThreads,
                 failedLegs, truncatedLegs, fallbackLegs, degraded, baselineAdvanced, staleDismissed>>

SurvivingShard(l, s) ==
  shardOutcome[l][s] \in {"ok", "ok_wrapup_inlined", "ok_wrapup_truncated", "ok_fallback"}

LegSurvived(l) ==
  \E s \in Shards : SurvivingShard(l, s)

AnyShardFailed ==
  \E l \in Legs, s \in Shards : shardOutcome[l][s] = "failed"

MergeAndPublish ==
  /\ phase = "merge"
  /\ LET survLegs == {l \in Legs : LegSurvived(l)}
         fLegs == Legs \ survLegs
         tLegs == {l \in survLegs : \E s \in Shards : shardOutcome[l][s] = "ok_wrapup_truncated"}
         fbLegs == {l \in survLegs : \E s \in Shards : shardOutcome[l][s] = "ok_fallback"}
         iLegs == {l \in survLegs : \E s \in Shards : shardOutcome[l][s] = "ok_wrapup_inlined"}
         covered == {s \in Shards : \E l \in survLegs : SurvivingShard(l, s)}
         uncovered == Shards \ covered
         effRefresh == IF PruneUncoveredRefresh THEN covered ELSE Shards
         isDeg ==
           \/ fLegs # {}
           \/ (DegradeOnUncovered /\ uncovered # {})
           \/ (DegradeOnTruncated /\ tLegs # {})
           \/ fbLegs # {}
           \/ (DegradeOnInlinedWrapUp /\ iLegs # {})
         boundedRecoverableAdvance ==
           /\ DegradeOnTruncated
           /\ priorTruncatedStreak = 1
           /\ (tLegs # {} \/ fbLegs # {})
           /\ fLegs = {}
           /\ ~AnyShardFailed
           /\ uncovered = {}
     IN IF survLegs = {}
        THEN /\ phase' = "aborted"
             /\ failedLegs' = fLegs
             /\ UNCHANGED <<priorTruncatedStreak, shardOutcome, coveredShards,
                            refreshShards, resolvedThreads, truncatedLegs, fallbackLegs,
                            degraded, baselineAdvanced, staleDismissed>>
        ELSE /\ phase' = "published"
             /\ coveredShards' = covered
             /\ refreshShards' = effRefresh
             /\ resolvedThreads' = IF isDeg THEN {} ELSE effRefresh
             /\ failedLegs' = fLegs
             /\ truncatedLegs' = tLegs
             /\ fallbackLegs' = fbLegs
             /\ degraded' = isDeg
             /\ baselineAdvanced' = (~isDeg \/ boundedRecoverableAdvance)
             /\ staleDismissed' = ~isDeg
             /\ UNCHANGED <<priorTruncatedStreak, shardOutcome>>

Next ==
  \/ \E l \in Legs, s \in Shards, res \in {"ok", "ok_wrapup_inlined", "ok_wrapup_truncated", "ok_fallback", "failed"} :
       SettleShard(l, s, res)
  \/ MergeAndPublish

Spec == Init /\ [][Next]_vars

\* Safety 1: Prior open threads on any uncovered shard are NEVER ghost-resolved.
NoGhostResolution ==
  phase = "published" => (resolvedThreads \subseteq coveredShards)

\* Safety 2: Uncovered shards NEVER advance baseline sha= or dismiss stale
\* REQUEST_CHANGES. Turn-capped and diff-only fallback runs NEVER dismiss stale
\* REQUEST_CHANGES, and never advance baseline sha= on attempt 1 (or when
\* co-occurring with failed legs or any failed shard); only a consecutive
\* soft-degraded retry (attempt 2, modeled in full across pushes in
\* formal/truncated-checkpoint) may advance sha= while staying degraded.
NoPrematureBaselineOrDismissal ==
  phase = "published" =>
    /\ (coveredShards # Shards => (~baselineAdvanced /\ ~staleDismissed))
    /\ ((truncatedLegs # {} \/ fallbackLegs # {}) =>
          /\ ~staleDismissed
          /\ ((priorTruncatedStreak = 0 \/ failedLegs # {} \/ AnyShardFailed) => ~baselineAdvanced))

\* Safety 3 (anti-livelock): When all legs survived, every shard was covered,
\* and no leg hit non-inlined turn-limit truncation or diff-only fallback
\* (inlined wrap-up is safe because the full diff was already in the prompt),
\* the run must NOT degrade or block baseline advancement.
InlinedWrapUpDoesNotBlockProgress ==
  (phase = "published" /\ failedLegs = {} /\ coveredShards = Shards /\ truncatedLegs = {} /\ fallbackLegs = {}) =>
    (~degraded /\ baselineAdvanced)

====

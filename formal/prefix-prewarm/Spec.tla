---- MODULE Spec ----
(*
 * Formal model of bounded shared-prefix pre-warming (`packages/core/src/prewarm.ts`
 * and `packages/harness/src/pi.ts`):
 *   - Models without keyed or explicit prompt caching (neither
 *     `promptCacheKeyMode = "enabled"` nor `cacheControlFormat`) skip pre-warm.
 *   - For eligible multi-leg groups (>= 2 sessions sharing model + prefix hash),
 *     at most ONE pre-warm runs per group.
 *   - Participants await the pre-warm with a bounded timeout (`prewarmWaitTimeoutMs`)
 *     before launching parallel fan-out legs, preventing N parallel cold cache
 *     writes while guaranteeing progress on timeout or non-fatal pre-warm failure.
 *
 * Configuration toggles:
 *   SkipUnkeyed         - FALSE lets unkeyed models waste tokens on pre-warm.
 *   AwaitPrewarmBounded - FALSE launches fan-out legs before pre-warm completes
 *                         or times out (reproducing the N-way cold write race).
 *)
EXTENDS Naturals, FiniteSets

CONSTANTS
  Participants,
  SkipUnkeyed,
  AwaitPrewarmBounded

VARIABLES
  modelKind,
  pState,
  prewarmState,
  prewarmCount,
  coldFanoutRace

vars == <<modelKind, pState, prewarmState, prewarmCount, coldFanoutRace>>

TypeOK ==
  /\ modelKind \in {"keyed", "unkeyed"}
  /\ pState \in [Participants -> {"init", "registered", "waitingPrewarm", "running", "done"}]
  /\ prewarmState \in {"idle", "running", "succeeded", "failed", "timedOut"}
  /\ prewarmCount \in 0..Cardinality(Participants)
  /\ coldFanoutRace \in BOOLEAN

Init ==
  /\ modelKind \in {"keyed", "unkeyed"}
  /\ pState = [p \in Participants |-> "init"]
  /\ prewarmState = "idle"
  /\ prewarmCount = 0
  /\ coldFanoutRace = FALSE

Register(p) ==
  /\ pState[p] = "init"
  /\ pState' = [pState EXCEPT ![p] = "registered"]
  /\ UNCHANGED <<modelKind, prewarmState, prewarmCount, coldFanoutRace>>

AllRegistered ==
  \A p \in Participants: pState[p] = "registered"

StartPrewarm ==
  /\ AllRegistered
  /\ prewarmState = "idle"
  /\ (modelKind = "keyed" \/ ~SkipUnkeyed)
  /\ prewarmState' = "running"
  /\ prewarmCount' = prewarmCount + 1
  /\ pState' = [p \in Participants |->
        IF AwaitPrewarmBounded THEN "waitingPrewarm" ELSE "running"]
  /\ coldFanoutRace' = (coldFanoutRace \/ (~AwaitPrewarmBounded /\ modelKind = "keyed"))
  /\ UNCHANGED modelKind

SkipPrewarmForUnkeyed ==
  /\ AllRegistered
  /\ prewarmState = "idle"
  /\ modelKind = "unkeyed"
  /\ SkipUnkeyed
  /\ pState' = [p \in Participants |-> "running"]
  /\ UNCHANGED <<modelKind, prewarmState, prewarmCount, coldFanoutRace>>

PrewarmSucceeds ==
  /\ prewarmState = "running"
  /\ prewarmState' = "succeeded"
  /\ pState' = [p \in Participants |->
        IF pState[p] = "waitingPrewarm" THEN "running" ELSE pState[p]]
  /\ UNCHANGED <<modelKind, prewarmCount, coldFanoutRace>>

PrewarmFails ==
  /\ prewarmState = "running"
  /\ prewarmState' = "failed"
  /\ pState' = [p \in Participants |->
        IF pState[p] = "waitingPrewarm" THEN "running" ELSE pState[p]]
  /\ UNCHANGED <<modelKind, prewarmCount, coldFanoutRace>>

PrewarmWaitTimesOut ==
  /\ prewarmState = "running"
  /\ \E p \in Participants: pState[p] = "waitingPrewarm"
  /\ prewarmState' = "timedOut"
  /\ pState' = [p \in Participants |->
        IF pState[p] = "waitingPrewarm" THEN "running" ELSE pState[p]]
  /\ UNCHANGED <<modelKind, prewarmCount, coldFanoutRace>>

FinishLeg(p) ==
  /\ pState[p] = "running"
  /\ pState' = [pState EXCEPT ![p] = "done"]
  /\ UNCHANGED <<modelKind, prewarmState, prewarmCount, coldFanoutRace>>

Done ==
  /\ \A p \in Participants: pState[p] = "done"
  /\ prewarmState # "running"
  /\ UNCHANGED vars

Next ==
  \/ \E p \in Participants: Register(p) \/ FinishLeg(p)
  \/ StartPrewarm
  \/ SkipPrewarmForUnkeyed
  \/ PrewarmSucceeds
  \/ PrewarmFails
  \/ PrewarmWaitTimesOut
  \/ Done

Spec == Init /\ [][Next]_vars

AtMostOnePrewarm ==
  prewarmCount <= 1

NoUnkeyedPrewarm ==
  (modelKind = "unkeyed") => (prewarmCount = 0)

NoColdFanoutBeforePrewarmSettlesOrTimesOut ==
  ~coldFanoutRace

NoWaiterLeftBehind ==
  (prewarmState \in {"succeeded", "failed", "timedOut"}) =>
    (\A p \in Participants: pState[p] # "waitingPrewarm")

====

---- MODULE Spec ----
(*
 * Formal model of the cache-key probe in `whipHarness`:
 *   - callers sharing one binary, provider URL, and model
 *   - first streaming activity releases the probe while the process runs
 *   - a permanent rejection releases the probe before the keyless retry
 *   - a transient failure releases the probe and permits a fresh probe
 *
 * Configuration toggles:
 *   ResetOnTransient - FALSE leaves a stale probing entry after failure.
 *   SingleFlightGate - FALSE permits a second probe while one is active.
 *)
EXTENDS Naturals, FiniteSets

CONSTANTS
  Procs,
  ResetOnTransient,
  SingleFlightGate

VARIABLES
  capState,
  caller,
  lastProbeOutcome,
  keyedSpawnAfterUnsupported

vars == <<capState, caller, lastProbeOutcome, keyedSpawnAfterUnsupported>>

TypeOK ==
  /\ capState \in {"unknown", "probing", "supported", "unsupported"}
  /\ caller \in [Procs -> {"ready", "waiting", "probing", "withKey", "withoutKey", "done"}]
  /\ lastProbeOutcome \in {"none", "accepted", "rejected", "transient"}
  /\ keyedSpawnAfterUnsupported \in BOOLEAN

Init ==
  /\ capState = "unknown"
  /\ caller = [p \in Procs |-> "ready"]
  /\ lastProbeOutcome = "none"
  /\ keyedSpawnAfterUnsupported = FALSE

\* Record a keyed spawn at the point where the caller commits to its flags.
SpawnWithKey(p, state) ==
  /\ caller' = [caller EXCEPT ![p] = state]
  /\ keyedSpawnAfterUnsupported' = keyedSpawnAfterUnsupported \/ (capState = "unsupported")

StartProbe(p) ==
  /\ caller[p] = "ready"
  /\ capState = "unknown" \/ (~SingleFlightGate /\ capState = "probing")
  /\ SpawnWithKey(p, "probing")
  /\ capState' = "probing"
  /\ lastProbeOutcome' = "none"

WaitForProbe(p) ==
  /\ caller[p] = "ready"
  /\ capState = "probing"
  /\ caller' = [caller EXCEPT ![p] = "waiting"]
  /\ UNCHANGED <<capState, lastProbeOutcome, keyedSpawnAfterUnsupported>>

\* A slow first response only costs a waiter its optional cache key.
WaitCap(p) ==
  /\ caller[p] = "waiting"
  /\ capState = "probing"
  /\ caller' = [caller EXCEPT ![p] = "withoutKey"]
  /\ UNCHANGED <<capState, lastProbeOutcome, keyedSpawnAfterUnsupported>>

\* Resolving the promise makes each waiter runnable to check the gate again.
Release(p, capability, state, outcome) ==
  /\ capState' = capability
  /\ caller' = [q \in Procs |-> IF q = p THEN state
                                ELSE IF caller[q] = "waiting" THEN "ready"
                                ELSE caller[q]]
  /\ lastProbeOutcome' = outcome
  /\ UNCHANGED keyedSpawnAfterUnsupported

FirstActivity(p) ==
  /\ caller[p] = "probing"
  /\ Release(p, "supported", "withKey", "accepted")

\* Only an unstreamed probe can reject the cache key; once streaming activity
\* begins, the provider has accepted the key and late errors do not retry or
\* overwrite the capability entry.
CacheKeyRejection(p) ==
  /\ caller[p] = "probing"
  /\ Release(p, "unsupported", "withoutKey", "rejected")

\* A transient probe failure resets capability to unknown and lets existing
\* waiters proceed concurrently with the key rather than chaining serial probes.
ProbeTransient(p) ==
  /\ caller[p] = "probing"
  /\ \E state \in {"withoutKey", "done"}:
       IF ResetOnTransient
       THEN /\ capState' = "unknown"
            /\ caller' = [q \in Procs |-> IF q = p THEN state
                                          ELSE IF caller[q] = "waiting" THEN "withKey"
                                          ELSE caller[q]]
            /\ lastProbeOutcome' = "transient"
            /\ UNCHANGED keyedSpawnAfterUnsupported
       ELSE /\ caller' = [caller EXCEPT ![p] = state]
            /\ lastProbeOutcome' = "transient"
            /\ UNCHANGED <<capState, keyedSpawnAfterUnsupported>>

UseSupportedKey(p) ==
  /\ caller[p] = "ready"
  /\ capState = "supported"
  /\ SpawnWithKey(p, "withKey")
  /\ UNCHANGED <<capState, lastProbeOutcome>>

SkipUnsupportedKey(p) ==
  /\ caller[p] = "ready"
  /\ capState = "unsupported"
  /\ caller' = [caller EXCEPT ![p] = "withoutKey"]
  /\ UNCHANGED <<capState, lastProbeOutcome, keyedSpawnAfterUnsupported>>

Finish(p) ==
  /\ caller[p] \in {"withKey", "withoutKey"}
  /\ caller' = [caller EXCEPT ![p] = "done"]
  /\ UNCHANGED <<capState, lastProbeOutcome, keyedSpawnAfterUnsupported>>

\* Terminal stutter once all callers finish.
Done ==
  /\ \A p \in Procs: caller[p] = "done"
  /\ UNCHANGED vars

Next ==
  \/ \E p \in Procs:
       \/ StartProbe(p)
       \/ WaitForProbe(p)
       \/ WaitCap(p)
       \/ FirstActivity(p)
       \/ CacheKeyRejection(p)
       \/ ProbeTransient(p)
       \/ UseSupportedKey(p)
       \/ SkipUnsupportedKey(p)
       \/ Finish(p)
  \/ Done

Spec == Init /\ [][Next]_vars

AtMostOneProber ==
  Cardinality({p \in Procs: caller[p] = "probing"}) <= 1

NoWaitersWithoutProber ==
  (\E p \in Procs: caller[p] = "waiting") => (\E p \in Procs: caller[p] = "probing")

NoPoisonOnTransientError ==
  (lastProbeOutcome = "transient") => (capState = "unknown")

NoCacheKeyAfterUnsupported ==
  ~keyedSpawnAfterUnsupported

====

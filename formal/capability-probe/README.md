# Whip Cache-Key Capability Probe (TLA+)

Three concurrent `whipHarness` callers share one capability entry for a binary, provider URL, and model. The model treats promise resolution as making all waiters runnable. The first streaming event can release the probe while its subprocess continues.

## Invariants

- `AtMostOneProber` limits the initial keyed launch to one caller.
- `NoWaitersWithoutProber` requires an active probe whenever callers are waiting.
- `NoPoisonOnTransientError` requires an unknown capability after a transient probe failure.
- `NoCacheKeyAfterUnsupported` prevents new keyed launches after a rejection establishes that the key is unsupported.

## Code mapping

| Model | `packages/harness/src/index.ts` |
| --- | --- |
| `StartProbe`, `WaitForProbe` | Install or await the in-flight promise in `cacheKeyCapabilities` |
| `WaitCap` | After one second, a waiter proceeds without a key while the original probe continues |
| `FirstActivity` | Mark the capability as supported and release waiters from `runWhipStreaming` |
| `CacheKeyRejection` | Memoize the rejection and release waiters before retrying without the key |
| `ProbeTransient` | Clear the probing entry and release waiters in the retry or `finally` path |

## Checking

```sh
# From formal/capability-probe
everystate -deadlock -config SpecFixed.cfg Spec.tla          # exit 0
everystate -deadlock -config SpecBrokenNoReset.cfg Spec.tla  # exit 12
everystate -deadlock -config SpecBrokenNoGate.cfg Spec.tla   # exit 12
```

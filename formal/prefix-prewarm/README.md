# Prefix Pre-Warm Coordination (`formal/prefix-prewarm`)

Models bounded shared-prefix pre-warming in `packages/core/src/prewarm.ts` and unkeyed-model eligibility gating in `packages/harness/src/pi.ts`.

## Invariants

- `AtMostOnePrewarm`: at most one warm-up call fires per `(model, sharedPrefixHash)` group.
- `NoUnkeyedPrewarm`: models with neither keyed (`promptCacheKeyMode: "enabled"`) nor explicit (`cacheControlFormat`) prompt caching never trigger a pre-warm call.
- `NoColdFanoutBeforePrewarmSettlesOrTimesOut`: keyed/explicit-cache parallel fan-out legs await the pre-warm up to `prewarmWaitTimeoutMs` before starting, preventing N parallel cold cache writes.
- `NoWaiterLeftBehind`: once pre-warm succeeds, fails, or hits its bounded wait timeout, every waiting participant transitions to running without hanging.

## Configs

- `SpecFixed.cfg`: `SkipUnkeyed = TRUE`, `AwaitPrewarmBounded = TRUE` (expected PASS, exit 0).
- `SpecBrokenUnkeyedPrewarm.cfg`: `SkipUnkeyed = FALSE` (expected counterexample, exit 12).
- `SpecBrokenNonBlockingRace.cfg`: `AwaitPrewarmBounded = FALSE` (expected counterexample, exit 12).

# Pi Thinking-Limit Step-Down (TLA+)

Models per-turn recovery in the `pi` harness after the client-side thinking
guard (char cap or timer) aborts an attempt. Levels are the model's supported
reasoning levels, lowest first. A thinking-limit abort retries on the same
model, first at most `"low"`, then strictly lower. Only provider failures
(quota, exhausted 429/5xx retries, auth, availability) move to a fallback model.

## Invariants

- `ThinkingLimitNeverSwitchesModel`: a thinking-limit abort never changes the
  active model, so a cheap session is never moved cold onto a fallback.
- `ThinkingErrorOnlyAtLowestLevel`: the limit surfaces as an error only after
  the lowest supported level also tripped it.
- `BoundedAttempts`: attempts per turn stay within
  `(MaxLevel + 1) * NumCandidates`.

`SpecBrokenThinkingFailover.cfg` is the old behavior (one step-down, then
fail over): it violates `ThinkingLimitNeverSwitchesModel`.
`SpecBrokenSingleStepDown.cfg` drops failover but keeps one step-down: it
violates `ThinkingErrorOnlyAtLowestLevel`.

## Checking

```sh
everystate -deadlock -config SpecFixed.cfg Spec.tla                   # exit 0
everystate -deadlock -config SpecBrokenThinkingFailover.cfg Spec.tla  # exit 12
everystate -deadlock -config SpecBrokenSingleStepDown.cfg Spec.tla    # exit 12
```

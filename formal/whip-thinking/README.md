# Whip Thinking Guard (TLA+)

Models the character cap and reasoning timer in `runWhipStreaming`. The first
reasoning event arms the timer. Reply text and tool activity reset the phase.
The timer stays disarmed while any of up to two subagents is active.

## Invariants

- `NoTimerWhilePausedOrFinished` requires a disarmed timer during subagent work,
  after `done`, and after settlement.
- `ThinkingWithinBounds` bounds the character count and timer and requires that
  a running timer's remaining time plus the phase age equals its original budget.

`SpecBrokenRefresh.cfg` refreshes the timer on every reasoning event. A reasoning
event, a clock tick, and another reasoning event expose the extended deadline.

## Checking

```sh
everystate -deadlock -config SpecFixed.cfg Spec.tla           # exit 0
everystate -deadlock -config SpecBrokenRefresh.cfg Spec.tla  # exit 12
```

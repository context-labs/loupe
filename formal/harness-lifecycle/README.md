# Harness Subprocess Lifecycle (TLA+)

Model of `runWhipStreaming`, `armTimeout`, `armIdleTimeout`, and `killProcessTree` (`packages/harness/src/index.ts`), checked with [everystate](https://github.com/mattzcarey/everystate).

## Invariants

- `NoActiveTimersAfterSettle`: once the harness promise settles, neither the hard timeout nor the idle timeout remains armed (or can be re-armed by late stdout chunks).
- `NoOrphanAfterAbort`: once aborted via hard timeout, idle timeout, or streaming `whip` error, neither the direct child nor any spawned grandchild (nor their stdio pipes) remains alive as an orphan.
- `AtMostOneSettlement`: the harness promise settles at most once across racing timeout, error, and close events.
- `NoIdleFireDuringSubagent`: while one or more `subagent` tool calls are in flight inside a live child, the idle timer stays disarmed (and `touch()` does not re-arm it), while the hard wall-clock timeout remains armed.

## Code mapping

| Action / Guard | Code |
| --- | --- |
| `KillProcessGroup` | `detached` spawn + `killProcessTree` (`process.kill(-pid, signal)` + stdio destroy) in `packages/harness/src/index.ts` |
| `SingleSettlement` | `settled` guard + `settleResolve`/`settleReject` calling `clearAllTimers()` in `runCli` and `runWhipStreaming` |
| `IdleClearLatch` | `cleared` latch inside `armIdleTimeout` in `packages/harness/src/index.ts` |
| `PauseIdleDuringSubagent` | `inFlightSubagents` counter + `idleTimer.pause()` / `idleTimer.resume()` on `tool_start`/`tool_end` for `subagent` in `runWhipStreaming` |

## Checking

```sh
everystate -deadlock -config SpecBrokenOrphan.cfg Spec.tla        # exit 12 (NoOrphanAfterAbort violated)
everystate -deadlock -config SpecBrokenTimers.cfg Spec.tla        # exit 12 (NoActiveTimersAfterSettle / AtMostOneSettlement violated)
everystate -deadlock -config SpecBrokenSubagentIdle.cfg Spec.tla  # exit 12 (NoIdleFireDuringSubagent violated)
everystate -deadlock -config SpecFixed.cfg Spec.tla               # exit 0
```

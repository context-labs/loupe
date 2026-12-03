---- MODULE Spec ----
(*
 * Formal model of loupe's streaming harness subprocess lifecycle:
 *   - `runWhipStreaming`, `armTimeout`, `armIdleTimeout`, `killProcessTree`
 *     (`packages/harness/src/index.ts`)
 *
 * Models a detached (or non-detached) harness child that may spawn a
 * grandchild tool subprocess holding stdout open, racing with:
 *   - hard timeout (`armTimeout`)
 *   - idle timeout (`armIdleTimeout`, reset via `touch()` on stdout/stderr)
 *   - streaming `{"type":"error"}` event on stdout
 *   - child `"error"` and `"close"` events
 *
 * Configuration toggles:
 *   KillProcessGroup - TRUE when `killProcessTree` terminates the detached
 *                      process group (`-pid`) and destroys stdio pipes.
 *                      FALSE reproduces `child.kill("SIGKILL")`, leaving
 *                      grandchildren orphaned with stdout open.
 *   SingleSettlement - TRUE when `settleResolve`/`settleReject` clears both
 *                      timers and ignores events after settlement. FALSE
 *                      reproduces unguarded `reject()` where one timer firing
 *                      leaves the sibling timer armed or late stdout/close
 *                      triggers after settlement.
 *   IdleClearLatch   - TRUE when `armIdleTimeout.touch()` becomes a no-op once
 *                      `clear()` has run. FALSE reproduces late `touch()`
 *                      re-arming the idle timer after `clearAllTimers()`.
 *)
EXTENDS Naturals

CONSTANTS
  KillProcessGroup,
  SingleSettlement,
  IdleClearLatch

VARIABLES
  childAlive,
  grandchildAlive,
  stdioOpen,
  hardTimer,
  idleTimer,
  idleCleared,
  settled,
  outcome,
  settleCount

vars == <<childAlive, grandchildAlive, stdioOpen, hardTimer, idleTimer, idleCleared, settled, outcome, settleCount>>

TypeOK ==
  /\ childAlive \in BOOLEAN
  /\ grandchildAlive \in BOOLEAN
  /\ stdioOpen \in BOOLEAN
  /\ hardTimer \in BOOLEAN
  /\ idleTimer \in BOOLEAN
  /\ idleCleared \in BOOLEAN
  /\ settled \in BOOLEAN
  /\ outcome \in {"pending", "resolved", "rejected"}
  /\ settleCount \in 0..5

Init ==
  /\ childAlive = TRUE
  /\ grandchildAlive = FALSE
  /\ stdioOpen = TRUE
  /\ hardTimer = TRUE
  /\ idleTimer = TRUE
  /\ idleCleared = FALSE
  /\ settled = FALSE
  /\ outcome = "pending"
  /\ settleCount = 0

\* Direct child spawns a persistent tool subprocess (e.g. bash/everystate)
\* that inherits the stdout/stderr pipe fds.
SpawnGrandchild ==
  /\ childAlive = TRUE
  /\ grandchildAlive = FALSE
  /\ grandchildAlive' = TRUE
  /\ UNCHANGED <<childAlive, stdioOpen, hardTimer, idleTimer, idleCleared, settled, outcome, settleCount>>

\* Grandchild exits naturally.
GrandchildExit ==
  /\ grandchildAlive = TRUE
  /\ grandchildAlive' = FALSE
  /\ UNCHANGED <<childAlive, stdioOpen, hardTimer, idleTimer, idleCleared, settled, outcome, settleCount>>

\* Direct child exits on its own (before or without being aborted).
ChildExit ==
  /\ childAlive = TRUE
  /\ childAlive' = FALSE
  /\ UNCHANGED <<grandchildAlive, stdioOpen, hardTimer, idleTimer, idleCleared, settled, outcome, settleCount>>

\* Stdout/stderr chunk arrives while pipes are open; touches the idle timer
\* unless settlement guards drop post-settlement data events.
StdoutActivity ==
  /\ stdioOpen = TRUE
  /\ (childAlive \/ grandchildAlive)
  /\ IF SingleSettlement /\ settled
     THEN UNCHANGED vars
     ELSE /\ idleTimer' = IF IdleClearLatch /\ idleCleared THEN idleTimer ELSE TRUE
          /\ UNCHANGED <<childAlive, grandchildAlive, stdioOpen, hardTimer, idleCleared, settled, outcome, settleCount>>

\* Whip emits `{"type":"error"}` over NDJSON stdout.
WhipErrorEvent ==
  /\ childAlive = TRUE
  /\ stdioOpen = TRUE
  /\ IF SingleSettlement /\ settled
     THEN UNCHANGED vars
     ELSE /\ childAlive' = FALSE
          /\ grandchildAlive' = IF KillProcessGroup THEN FALSE ELSE grandchildAlive
          /\ stdioOpen' = IF KillProcessGroup THEN FALSE ELSE stdioOpen
          /\ hardTimer' = FALSE
          /\ idleTimer' = FALSE
          /\ idleCleared' = TRUE
          /\ settled' = TRUE
          /\ outcome' = IF settled THEN outcome ELSE "rejected"
          /\ settleCount' = IF settleCount < 5 THEN settleCount + 1 ELSE settleCount

\* Hard timeout fires (`armTimeout`).
HardTimeoutFire ==
  /\ hardTimer = TRUE
  /\ childAlive' = FALSE
  /\ grandchildAlive' = IF KillProcessGroup THEN FALSE ELSE grandchildAlive
  /\ stdioOpen' = IF KillProcessGroup THEN FALSE ELSE stdioOpen
  /\ hardTimer' = FALSE
  /\ IF SingleSettlement
     THEN /\ idleTimer' = FALSE
          /\ idleCleared' = TRUE
          /\ settled' = TRUE
          /\ outcome' = IF settled THEN outcome ELSE "rejected"
          /\ settleCount' = IF settled THEN settleCount ELSE settleCount + 1
     ELSE /\ UNCHANGED <<idleTimer, idleCleared>>
          /\ settled' = TRUE
          /\ outcome' = IF settled THEN outcome ELSE "rejected"
          /\ settleCount' = IF settleCount < 5 THEN settleCount + 1 ELSE settleCount

\* Idle timeout fires (`armIdleTimeout`).
IdleTimeoutFire ==
  /\ idleTimer = TRUE
  /\ childAlive' = FALSE
  /\ grandchildAlive' = IF KillProcessGroup THEN FALSE ELSE grandchildAlive
  /\ stdioOpen' = IF KillProcessGroup THEN FALSE ELSE stdioOpen
  /\ idleTimer' = FALSE
  /\ idleCleared' = TRUE
  /\ IF SingleSettlement
     THEN /\ hardTimer' = FALSE
          /\ settled' = TRUE
          /\ outcome' = IF settled THEN outcome ELSE "rejected"
          /\ settleCount' = IF settled THEN settleCount ELSE settleCount + 1
     ELSE /\ UNCHANGED <<hardTimer>>
          /\ settled' = TRUE
          /\ outcome' = IF settled THEN outcome ELSE "rejected"
          /\ settleCount' = IF settleCount < 5 THEN settleCount + 1 ELSE settleCount

\* Node child `"close"` event fires once both child and all grandchildren have
\* closed their inherited stdio fds.
StdioClose ==
  /\ stdioOpen = TRUE
  /\ ~childAlive
  /\ ~grandchildAlive
  /\ stdioOpen' = FALSE
  /\ IF SingleSettlement /\ settled
     THEN UNCHANGED <<childAlive, grandchildAlive, hardTimer, idleTimer, idleCleared, settled, outcome, settleCount>>
     ELSE /\ hardTimer' = FALSE
          /\ idleTimer' = FALSE
          /\ idleCleared' = TRUE
          /\ settled' = TRUE
          /\ outcome' = IF settled THEN outcome ELSE "resolved"
          /\ settleCount' = IF settleCount < 5 THEN settleCount + 1 ELSE settleCount
          /\ UNCHANGED <<childAlive, grandchildAlive>>

\* Terminal stutter once settled with no live processes or timers.
Done ==
  /\ settled = TRUE
  /\ ~childAlive
  /\ ~grandchildAlive
  /\ ~stdioOpen
  /\ ~hardTimer
  /\ ~idleTimer
  /\ UNCHANGED vars

Next ==
  \/ SpawnGrandchild
  \/ GrandchildExit
  \/ ChildExit
  \/ StdoutActivity
  \/ WhipErrorEvent
  \/ HardTimeoutFire
  \/ IdleTimeoutFire
  \/ StdioClose
  \/ Done

Spec == Init /\ [][Next]_vars

\* Once the promise settles, neither timer may remain armed (nor be re-armed).
NoActiveTimersAfterSettle ==
  settled => (~hardTimer /\ ~idleTimer)

\* Once aborted (timeout or whip error), neither child nor grandchild nor stdio
\* pipe may remain alive as an orphan.
NoOrphanAfterAbort ==
  (outcome = "rejected") => (~childAlive /\ ~grandchildAlive /\ ~stdioOpen)

\* The promise settles at most once (no duplicate post-settlement callbacks).
AtMostOneSettlement ==
  settleCount <= 1
====

---- MODULE Spec ----
(*
 * Formal model of loupe's streaming harness subprocess lifecycle:
 *   - `runWhipStreaming`, `armTimeout`, `armIdleTimeout`, `killProcessTree`
 *     (`packages/harness/src/index.ts`)
 *
 * Models a detached (or non-detached) harness child that may spawn a
 * grandchild tool subprocess holding stdout open, and may run silent
 * blocking `subagent` tool calls (up to 2 concurrently), racing with:
 *   - hard timeout (`armTimeout`)
 *   - idle timeout (`armIdleTimeout`, reset via `touch()` on stdout/stderr,
 *     paused/resumed across in-flight `subagent` calls)
 *   - streaming `{"type":"error"}` event on stdout
 *   - child `"error"` and `"close"` events
 *
 * Configuration toggles:
 *   KillProcessGroup        - TRUE when `killProcessTree` terminates the
 *                             detached process group (`-pid`) and destroys
 *                             stdio pipes. FALSE reproduces `child.kill`,
 *                             leaving grandchildren orphaned with stdout open.
 *   SingleSettlement        - TRUE when `settleResolve`/`settleReject` clears
 *                             both timers and ignores events after settlement.
 *                             FALSE reproduces unguarded `reject()`.
 *   IdleClearLatch          - TRUE when `armIdleTimeout.touch()`/`resume()`
 *                             become no-ops once `clear()` has run. FALSE
 *                             reproduces late events re-arming the idle timer.
 *   PauseIdleDuringSubagent - TRUE when `runWhipStreaming` pauses `idleTimer`
 *                             while `inFlightSubagents > 0` and ignores
 *                             `touch()` until the last subagent completes.
 *                             FALSE reproduces idle-killing active subagents.
 *)
EXTENDS Naturals

CONSTANTS
  KillProcessGroup,
  SingleSettlement,
  IdleClearLatch,
  PauseIdleDuringSubagent

VARIABLES
  childAlive,
  grandchildAlive,
  stdioOpen,
  hardTimer,
  idleTimer,
  idleCleared,
  idlePaused,
  inFlightSubagents,
  settled,
  outcome,
  settleCount

vars == <<childAlive, grandchildAlive, stdioOpen, hardTimer, idleTimer, idleCleared, idlePaused, inFlightSubagents, settled, outcome, settleCount>>

TypeOK ==
  /\ childAlive \in BOOLEAN
  /\ grandchildAlive \in BOOLEAN
  /\ stdioOpen \in BOOLEAN
  /\ hardTimer \in BOOLEAN
  /\ idleTimer \in BOOLEAN
  /\ idleCleared \in BOOLEAN
  /\ idlePaused \in BOOLEAN
  /\ inFlightSubagents \in 0..2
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
  /\ idlePaused = FALSE
  /\ inFlightSubagents = 0
  /\ settled = FALSE
  /\ outcome = "pending"
  /\ settleCount = 0

\* Direct child spawns a persistent tool subprocess (e.g. bash/everystate)
\* that inherits the stdout/stderr pipe fds.
SpawnGrandchild ==
  /\ childAlive = TRUE
  /\ grandchildAlive = FALSE
  /\ grandchildAlive' = TRUE
  /\ UNCHANGED <<childAlive, stdioOpen, hardTimer, idleTimer, idleCleared, idlePaused, inFlightSubagents, settled, outcome, settleCount>>

\* Grandchild exits naturally.
GrandchildExit ==
  /\ grandchildAlive = TRUE
  /\ grandchildAlive' = FALSE
  /\ UNCHANGED <<childAlive, stdioOpen, hardTimer, idleTimer, idleCleared, idlePaused, inFlightSubagents, settled, outcome, settleCount>>

\* Direct child exits on its own (before or without being aborted).
ChildExit ==
  /\ childAlive = TRUE
  /\ childAlive' = FALSE
  /\ UNCHANGED <<grandchildAlive, stdioOpen, hardTimer, idleTimer, idleCleared, idlePaused, inFlightSubagents, settled, outcome, settleCount>>

\* Whip emits `{"type":"tool_start","name":"subagent"}`.
SubagentStart ==
  /\ childAlive = TRUE
  /\ stdioOpen = TRUE
  /\ inFlightSubagents < 2
  /\ IF SingleSettlement /\ settled
     THEN UNCHANGED vars
     ELSE /\ inFlightSubagents' = inFlightSubagents + 1
          /\ IF PauseIdleDuringSubagent /\ ~(IdleClearLatch /\ idleCleared)
             THEN /\ idlePaused' = TRUE
                  /\ idleTimer' = FALSE
             ELSE UNCHANGED <<idlePaused, idleTimer>>
          /\ UNCHANGED <<childAlive, grandchildAlive, stdioOpen, hardTimer, idleCleared, settled, outcome, settleCount>>

\* Whip emits `{"type":"tool_end","name":"subagent"}`.
SubagentEnd ==
  /\ childAlive = TRUE
  /\ stdioOpen = TRUE
  /\ inFlightSubagents > 0
  /\ IF SingleSettlement /\ settled
     THEN UNCHANGED vars
     ELSE /\ inFlightSubagents' = inFlightSubagents - 1
          /\ IF PauseIdleDuringSubagent /\ inFlightSubagents = 1
             THEN /\ idlePaused' = FALSE
                  /\ idleTimer' = IF IdleClearLatch /\ idleCleared THEN idleTimer ELSE TRUE
             ELSE UNCHANGED <<idlePaused, idleTimer>>
          /\ UNCHANGED <<childAlive, grandchildAlive, stdioOpen, hardTimer, idleCleared, settled, outcome, settleCount>>

\* Stdout/stderr chunk arrives while pipes are open; touches the idle timer
\* unless settlement guards drop post-settlement data events or idle is paused.
StdoutActivity ==
  /\ stdioOpen = TRUE
  /\ (childAlive \/ grandchildAlive)
  /\ IF SingleSettlement /\ settled
     THEN UNCHANGED vars
     ELSE /\ idleTimer' = IF (IdleClearLatch /\ idleCleared) \/ idlePaused THEN idleTimer ELSE TRUE
          /\ UNCHANGED <<childAlive, grandchildAlive, stdioOpen, hardTimer, idleCleared, idlePaused, inFlightSubagents, settled, outcome, settleCount>>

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
          /\ idlePaused' = FALSE
          /\ inFlightSubagents' = 0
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
  /\ inFlightSubagents' = 0
  /\ IF SingleSettlement
     THEN /\ idleTimer' = FALSE
          /\ idleCleared' = TRUE
          /\ idlePaused' = FALSE
          /\ settled' = TRUE
          /\ outcome' = IF settled THEN outcome ELSE "rejected"
          /\ settleCount' = IF settled THEN settleCount ELSE settleCount + 1
     ELSE /\ UNCHANGED <<idleTimer, idleCleared, idlePaused>>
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
  /\ idlePaused' = FALSE
  /\ inFlightSubagents' = 0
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
     THEN UNCHANGED <<childAlive, grandchildAlive, hardTimer, idleTimer, idleCleared, idlePaused, inFlightSubagents, settled, outcome, settleCount>>
     ELSE /\ hardTimer' = FALSE
          /\ idleTimer' = FALSE
          /\ idleCleared' = TRUE
          /\ idlePaused' = FALSE
          /\ settled' = TRUE
          /\ outcome' = IF settled THEN outcome ELSE "resolved"
          /\ settleCount' = IF settleCount < 5 THEN settleCount + 1 ELSE settleCount
          /\ UNCHANGED <<childAlive, grandchildAlive, inFlightSubagents>>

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
  \/ SubagentStart
  \/ SubagentEnd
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

\* While any subagent tool call is in flight in a live child, the idle timer
\* must remain disarmed (hard timeout still bounds total wall-clock duration).
NoIdleFireDuringSubagent ==
  (childAlive /\ inFlightSubagents > 0 /\ ~settled) => ~idleTimer
====

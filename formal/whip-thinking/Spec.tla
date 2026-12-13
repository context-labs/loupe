---- MODULE Spec ----
EXTENDS Integers

CONSTANTS MaxChars, MaxTicks, RefreshOnReasoning
VARIABLES chars, age, remaining, subagents, done, settled

vars == <<chars, age, remaining, subagents, done, settled>>

Init ==
  /\ chars = 0
  /\ age = 0
  /\ remaining = 0
  /\ subagents = 0
  /\ done = FALSE
  /\ settled = FALSE

Reasoning ==
  /\ ~settled
  /\ IF chars = MaxChars
     THEN /\ settled' = TRUE
          /\ remaining' = 0
          /\ UNCHANGED <<chars, age>>
     ELSE /\ chars' = chars + 1
          /\ settled' = FALSE
          /\ age' = IF remaining = 0 THEN 0 ELSE age
          /\ remaining' =
               IF subagents > 0 \/ done THEN 0
               ELSE IF remaining = 0 \/ RefreshOnReasoning THEN MaxTicks
               ELSE remaining
  /\ UNCHANGED <<subagents, done>>

Progress(nextSubagents) ==
  /\ ~settled
  /\ chars' = 0
  /\ remaining' = 0
  /\ age' = 0
  /\ subagents' = nextSubagents
  /\ UNCHANGED <<done, settled>>

Tick ==
  /\ remaining > 0
  /\ remaining' = remaining - 1
  /\ age' = age + 1
  /\ settled' = (remaining' = 0)
  /\ UNCHANGED <<chars, subagents, done>>

Done ==
  /\ ~settled
  /\ done' = TRUE
  /\ remaining' = 0
  /\ UNCHANGED <<chars, age, subagents, settled>>

Settle ==
  /\ ~settled
  /\ settled' = TRUE
  /\ remaining' = 0
  /\ UNCHANGED <<chars, age, subagents, done>>

Next ==
  \/ Reasoning
  \/ Progress(subagents)
  \/ (subagents < 2 /\ Progress(subagents + 1))
  \/ (subagents > 0 /\ Progress(subagents - 1))
  \/ Tick
  \/ Done
  \/ Settle
  \/ (settled /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars

NoTimerWhilePausedOrFinished ==
  (subagents > 0 \/ done \/ settled) => remaining = 0

ThinkingWithinBounds ==
  /\ chars \in 0..MaxChars
  /\ age \in 0..MaxTicks
  /\ remaining \in 0..MaxTicks
  /\ remaining > 0 => remaining + age = MaxTicks
====

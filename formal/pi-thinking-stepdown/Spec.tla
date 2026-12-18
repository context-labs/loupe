---- MODULE Spec ----
\* Pi per-turn recovery after a client-side thinking-limit abort.
\* Levels 0..MaxLevel are the model's supported reasoning levels in order
\* (0 = lowest). LowLevel is the `"low"` index. Candidates 0..NumCandidates-1
\* are the primary model followed by configured fallback models.
EXTENDS Integers

CONSTANTS
  MaxLevel,
  LowLevel,
  NumCandidates,
  \* Broken (pre-fix) behavior: fail over to the next model on a thinking limit.
  FailoverOnThinkingLimit,
  \* Broken (pre-fix) behavior: only one step-down per candidate.
  SingleStepDown

VARIABLES cand, level, status, usedStepDown, thinkingSwitch, attempts

vars == <<cand, level, status, usedStepDown, thinkingSwitch, attempts>>

Statuses == {"running", "done", "thinkingError", "providerError"}

\* First drop to at most "low", then keep stepping strictly lower.
StepDown(l) == IF l > LowLevel THEN LowLevel ELSE l - 1

MaxAttempts == (MaxLevel + 1) * NumCandidates

Init ==
  /\ cand = 0
  /\ level \in 0..MaxLevel
  /\ status = "running"
  /\ usedStepDown = FALSE
  /\ thinkingSwitch = FALSE
  /\ attempts = 0

Succeed ==
  /\ status = "running"
  /\ status' = "done"
  /\ attempts' = attempts + 1
  /\ UNCHANGED <<cand, level, usedStepDown, thinkingSwitch>>

ThinkingLimit ==
  /\ status = "running"
  /\ attempts' = attempts + 1
  /\ IF level > 0 /\ ~(SingleStepDown /\ usedStepDown)
       THEN /\ level' = StepDown(level)
            /\ usedStepDown' = TRUE
            /\ UNCHANGED <<cand, status, thinkingSwitch>>
       ELSE IF FailoverOnThinkingLimit /\ cand + 1 < NumCandidates
         THEN /\ cand' = cand + 1
              /\ thinkingSwitch' = TRUE
              /\ usedStepDown' = FALSE
              /\ level' \in 0..MaxLevel
              /\ UNCHANGED status
         ELSE /\ status' = "thinkingError"
              /\ UNCHANGED <<cand, level, usedStepDown, thinkingSwitch>>

\* Quota, exhausted 429/5xx retries, auth, or availability failure.
ProviderFailure ==
  /\ status = "running"
  /\ attempts' = attempts + 1
  /\ IF cand + 1 < NumCandidates
       THEN /\ cand' = cand + 1
            /\ usedStepDown' = FALSE
            /\ level' \in 0..MaxLevel
            /\ UNCHANGED <<status, thinkingSwitch>>
       ELSE /\ status' = "providerError"
            /\ UNCHANGED <<cand, level, usedStepDown, thinkingSwitch>>

Next ==
  \/ Succeed
  \/ ThinkingLimit
  \/ ProviderFailure
  \/ (status # "running" /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ cand \in 0..(NumCandidates - 1)
  /\ level \in 0..MaxLevel
  /\ status \in Statuses
  /\ usedStepDown \in BOOLEAN
  /\ thinkingSwitch \in BOOLEAN
  /\ attempts \in 0..MaxAttempts

\* A thinking-limit abort never moves the session to another model.
ThinkingLimitNeverSwitchesModel == ~thinkingSwitch

\* The limit surfaces only after every lower supported level was tried.
ThinkingErrorOnlyAtLowestLevel == status = "thinkingError" => level = 0

\* Retries stay bounded within a turn.
BoundedAttempts == attempts <= MaxAttempts
====

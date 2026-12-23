---- MODULE Spec ----
(*
 * Formal model of the two-job chat authorization-to-secret-load TOCTOU window
 * in `.github/workflows/loupe-chat-run.yml`:
 *   - Job 1 (`verify`): checks commenter collaborator permission and same-repo PR.
 *   - Job 2 (`chat`): runs checkout and tool setup, re-verifies commenter
 *     permission + non-bot + comment binding + same-repo PR immediately before
 *     `Infisical/secrets-action`, then loads OIDC secrets.
 *
 * A collaborator's write access can be revoked (or comment edited/deleted, or
 * PR state invalidated) between jobs or during long setup steps (checkout and
 * binary downloads).
 *
 * Configuration toggles:
 *   RecheckInChat     - TRUE when `chat` re-checks live authorization instead
 *                       of trusting only `needs.verify.outputs.allowed`.
 *   RecheckAfterSetup - TRUE when `chat` runs checkout/tool setup BEFORE the
 *                       live authorization gate so no multi-second setup step
 *                       sits between the check and `LoadSecrets`.
 *)

CONSTANTS
  RecheckInChat,
  RecheckAfterSetup

VARIABLES
  actorAuthorized,       \* BOOLEAN: live collaborator write access + non-bot + comment binding + same-repo PR
  phase,                 \* "verify" | "chat_start" | "chat_pre_setup_checked" | "chat_setup_done" | "chat_ready_for_secrets" | "secrets_loaded" | "denied"
  secretsLoaded,         \* BOOLEAN: Infisical OIDC secrets loaded into chat job
  authorizedAtSecretLoad \* BOOLEAN: live authorization still held when secrets were loaded

vars == <<actorAuthorized, phase, secretsLoaded, authorizedAtSecretLoad>>

TypeOK ==
  /\ actorAuthorized \in BOOLEAN
  /\ phase \in {
       "verify",
       "chat_start",
       "chat_pre_setup_checked",
       "chat_setup_done",
       "chat_ready_for_secrets",
       "secrets_loaded",
       "denied"
     }
  /\ secretsLoaded \in BOOLEAN
  /\ authorizedAtSecretLoad \in BOOLEAN

Init ==
  /\ actorAuthorized = TRUE
  /\ phase = "verify"
  /\ secretsLoaded = FALSE
  /\ authorizedAtSecretLoad = FALSE

\* Collaborator permission can be revoked (or PR/comment invalidated) before secrets load.
\* Modeled during inter-job handoff (`chat_start`) and during multi-second setup
\* (`chat_pre_setup_checked` -> `chat_setup_done`), matching real GitHub Actions
\* runner scheduling and checkout/download latency.
RevokeBetweenJobs ==
  /\ phase = "chat_start"
  /\ actorAuthorized = TRUE
  /\ actorAuthorized' = FALSE
  /\ UNCHANGED <<phase, secretsLoaded, authorizedAtSecretLoad>>

RevokeDuringSetup ==
  /\ phase \in {"chat_pre_setup_checked", "chat_setup_done"}
  /\ actorAuthorized = TRUE
  /\ actorAuthorized' = FALSE
  /\ UNCHANGED <<phase, secretsLoaded, authorizedAtSecretLoad>>

\* Job 1: `verify` job checks live authorization.
RunVerify ==
  /\ phase = "verify"
  /\ IF actorAuthorized
     THEN phase' = "chat_start"
     ELSE phase' = "denied"
  /\ UNCHANGED <<actorAuthorized, secretsLoaded, authorizedAtSecretLoad>>

\* Job 2 (`chat`): branch depending on whether re-check happens before setup,
\* after setup, or not at all.
ChatEnter ==
  /\ phase = "chat_start"
  /\ IF ~RecheckInChat
     THEN phase' = "chat_setup_done"
     ELSE IF RecheckAfterSetup
          THEN phase' = "chat_setup_done"
          ELSE IF actorAuthorized
               THEN phase' = "chat_pre_setup_checked"
               ELSE phase' = "denied"
  /\ UNCHANGED <<actorAuthorized, secretsLoaded, authorizedAtSecretLoad>>

\* Setup step (checkout + tool install) when re-check ran prematurely before setup.
ChatSetupAfterPreCheck ==
  /\ phase = "chat_pre_setup_checked"
  /\ phase' = "chat_ready_for_secrets"
  /\ UNCHANGED <<actorAuthorized, secretsLoaded, authorizedAtSecretLoad>>

\* Immediate pre-secret authorization gate (fixed) vs direct jump to secret load (broken).
ChatPostSetupGate ==
  /\ phase = "chat_setup_done"
  /\ IF RecheckInChat /\ RecheckAfterSetup
     THEN IF actorAuthorized
          THEN phase' = "chat_ready_for_secrets"
          ELSE phase' = "denied"
     ELSE phase' = "chat_ready_for_secrets"
  /\ UNCHANGED <<actorAuthorized, secretsLoaded, authorizedAtSecretLoad>>

\* Load Infisical OIDC secrets.
LoadSecrets ==
  /\ phase = "chat_ready_for_secrets"
  /\ secretsLoaded' = TRUE
  /\ authorizedAtSecretLoad' = actorAuthorized
  /\ phase' = "secrets_loaded"
  /\ UNCHANGED <<actorAuthorized>>

Terminal ==
  /\ phase \in {"secrets_loaded", "denied"}
  /\ UNCHANGED vars

Next ==
  \/ RevokeBetweenJobs
  \/ RevokeDuringSetup
  \/ RunVerify
  \/ ChatEnter
  \/ ChatSetupAfterPreCheck
  \/ ChatPostSetupGate
  \/ LoadSecrets
  \/ Terminal

Spec == Init /\ [][Next]_vars

\* Secrets must never be loaded after the commenter's authorization was revoked.
CurrentAuthorizationRequired ==
  secretsLoaded => authorizedAtSecretLoad
====

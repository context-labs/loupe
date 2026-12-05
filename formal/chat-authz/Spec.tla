---- MODULE Spec ----
(*
 * Formal model of loupe's chat authorization, workflow OIDC split, fork guard,
 * credential resolution, and PR-head checkout state machine:
 *   - `.github/workflows/loupe-chat.yml` (unprivileged public comment gate)
 *   - `.github/workflows/loupe-chat-run.yml` (workflow_dispatch runner)
 *   - `packages/action/src/config.ts` (`resolveEventOverride`)
 *   - `packages/action/src/respond.ts` (`handleComment`, `isSameRepoPull`)
 *
 * Models both:
 *   1. Loupe's own public repo workflow (two-workflow dispatch split vs
 *      single issue_comment workflow with id-token: write — INF-8987).
 *   2. Any consumer workflow calling the shared Loupe action without a
 *      workflow-level fork guard (INF-9039), verifying that the action itself
 *      never resolves credentials or checks out PR head on a fork PR across
 *      `@loupe review`, `@loupe fix`, and `@loupe <question>`.
 *
 * Configuration toggles:
 *   SplitOidcFromIssueComment - TRUE when issue_comment workflow holds no
 *                               id-token: write and dispatches a separate
 *                               workflow_dispatch runner after authz + fork
 *                               checks. FALSE reproduces INF-8987.
 *   ActionForkGuard           - TRUE when handleComment enforces
 *                               isSameRepoPull before resolving credentials
 *                               or checking out PR head on review, fix, and
 *                               question commands. FALSE reproduces INF-9039.
 *   ProtectPrtOverride        - TRUE when LOUPE_EVENT_NAME is honored only on
 *                               workflow_dispatch and never overrides
 *                               pull_request_target.
 *)

CONSTANTS
  SplitOidcFromIssueComment,
  ActionForkGuard,
  ProtectPrtOverride

VARIABLES
  trigger,            \* "issue_comment" | "pull_request_target" | "consumer_ungated"
  actorHasPush,       \* BOOLEAN: commenter has admin/write on base repo
  isSameRepoPr,       \* BOOLEAN: pr.head.repo.full_name == pr.base.repo.full_name
  command,            \* "review" | "fix" | "question" | "help"
  phase,              \* "init" | "wf_gate" | "dispatched" | "wf_verify" | "action_authz" | "action_fork_check" | "creds_loaded" | "checked_out" | "done" | "denied"
  oidcOnIssueComment, \* BOOLEAN: an issue_comment job held id-token: write
  credsResolved,      \* BOOLEAN: provider credentials resolved by action
  prHeadCheckedOut,   \* BOOLEAN: PR head fetched/checked out by action
  prtBypassed         \* BOOLEAN: pull_request_target was overridden into chat

vars == <<trigger, actorHasPush, isSameRepoPr, command, phase, oidcOnIssueComment, credsResolved, prHeadCheckedOut, prtBypassed>>

TypeOK ==
  /\ trigger \in {"issue_comment", "pull_request_target", "consumer_ungated"}
  /\ actorHasPush \in BOOLEAN
  /\ isSameRepoPr \in BOOLEAN
  /\ command \in {"review", "fix", "question", "help"}
  /\ phase \in {"init", "wf_gate", "dispatched", "wf_verify", "action_authz", "action_fork_check", "creds_loaded", "checked_out", "done", "denied"}
  /\ oidcOnIssueComment \in BOOLEAN
  /\ credsResolved \in BOOLEAN
  /\ prHeadCheckedOut \in BOOLEAN
  /\ prtBypassed \in BOOLEAN

Init ==
  /\ trigger \in {"issue_comment", "pull_request_target", "consumer_ungated"}
  /\ actorHasPush \in BOOLEAN
  /\ isSameRepoPr \in BOOLEAN
  /\ command \in {"review", "fix", "question", "help"}
  /\ phase = "init"
  /\ oidcOnIssueComment = FALSE
  /\ credsResolved = FALSE
  /\ prHeadCheckedOut = FALSE
  /\ prtBypassed = FALSE

\* Step 1a: Public repo loupe-chat.yml triggered by issue_comment.
EnterIssueCommentWorkflow ==
  /\ phase = "init"
  /\ trigger = "issue_comment"
  /\ oidcOnIssueComment' = ~SplitOidcFromIssueComment
  /\ phase' = "wf_gate"
  /\ UNCHANGED <<trigger, actorHasPush, isSameRepoPr, command, credsResolved, prHeadCheckedOut, prtBypassed>>

\* Step 1b: Misconfigured workflow invokes action under pull_request_target
\* with LOUPE_EVENT_NAME set in env.
EnterPrtWorkflow ==
  /\ phase = "init"
  /\ trigger = "pull_request_target"
  /\ IF ProtectPrtOverride
     THEN /\ phase' = "denied"
          /\ prtBypassed' = FALSE
     ELSE /\ phase' = "action_authz"
          /\ prtBypassed' = TRUE
  /\ UNCHANGED <<trigger, actorHasPush, isSameRepoPr, command, oidcOnIssueComment, credsResolved, prHeadCheckedOut>>

\* Step 1c: Third-party consumer workflow invokes shared loupe action directly
\* on issue_comment without its own fork check.
EnterConsumerWorkflow ==
  /\ phase = "init"
  /\ trigger = "consumer_ungated"
  /\ phase' = "action_authz"
  /\ UNCHANGED <<trigger, actorHasPush, isSameRepoPr, command, oidcOnIssueComment, credsResolved, prHeadCheckedOut, prtBypassed>>

\* Step 2: loupe-chat.yml gate verifies push permission + same-repo PR head.
WorkflowGate ==
  /\ phase = "wf_gate"
  /\ IF actorHasPush /\ isSameRepoPr
     THEN phase' = IF SplitOidcFromIssueComment THEN "dispatched" ELSE "action_authz"
     ELSE phase' = "denied"
  /\ UNCHANGED <<trigger, actorHasPush, isSameRepoPr, command, oidcOnIssueComment, credsResolved, prHeadCheckedOut, prtBypassed>>

\* Step 3: loupe-chat-run.yml verify job (unprivileged) re-verifies comment + PR.
WorkflowVerify ==
  /\ phase = "dispatched"
  /\ IF actorHasPush /\ isSameRepoPr
     THEN phase' = "action_authz"
     ELSE phase' = "denied"
  /\ UNCHANGED <<trigger, actorHasPush, isSameRepoPr, command, oidcOnIssueComment, credsResolved, prHeadCheckedOut, prtBypassed>>

\* Step 4: handleComment authoritative push-access check.
ActionAuthz ==
  /\ phase = "action_authz"
  /\ IF ~actorHasPush
     THEN phase' = "denied"
     ELSE IF command = "help"
          THEN phase' = "done"
          ELSE phase' = "action_fork_check"
  /\ UNCHANGED <<trigger, actorHasPush, isSameRepoPr, command, oidcOnIssueComment, credsResolved, prHeadCheckedOut, prtBypassed>>

\* Step 5: handleComment same-repo PR guard before credentials / checkout.
\* When ActionForkGuard = FALSE, only `fix` checks forks; `review` and
\* `question` proceed to credentials and PR-head checkout (INF-9039).
ActionForkCheck ==
  /\ phase = "action_fork_check"
  /\ IF ActionForkGuard
     THEN IF isSameRepoPr
          THEN phase' = "creds_loaded"
          ELSE phase' = "denied"
     ELSE IF command = "fix" /\ ~isSameRepoPr
          THEN phase' = "denied"
          ELSE phase' = "creds_loaded"
  /\ UNCHANGED <<trigger, actorHasPush, isSameRepoPr, command, oidcOnIssueComment, credsResolved, prHeadCheckedOut, prtBypassed>>

\* Step 6: Resolve provider credentials and check out PR head.
LoadCredsAndCheckout ==
  /\ phase = "creds_loaded"
  /\ credsResolved' = TRUE
  /\ prHeadCheckedOut' = TRUE
  /\ phase' = "checked_out"
  /\ UNCHANGED <<trigger, actorHasPush, isSameRepoPr, command, oidcOnIssueComment, prtBypassed>>

\* Step 7: Complete command execution.
FinishRun ==
  /\ phase = "checked_out"
  /\ phase' = "done"
  /\ UNCHANGED <<trigger, actorHasPush, isSameRepoPr, command, oidcOnIssueComment, credsResolved, prHeadCheckedOut, prtBypassed>>

\* Terminal stutter.
Terminal ==
  /\ phase \in {"done", "denied"}
  /\ UNCHANGED vars

Next ==
  \/ EnterIssueCommentWorkflow
  \/ EnterPrtWorkflow
  \/ EnterConsumerWorkflow
  \/ WorkflowGate
  \/ WorkflowVerify
  \/ ActionAuthz
  \/ ActionForkCheck
  \/ LoadCredsAndCheckout
  \/ FinishRun
  \/ Terminal

Spec == Init /\ [][Next]_vars

\* INF-8987: Public issue_comment workflow never holds id-token: write.
NoOidcOnPublicIssueComment == ~oidcOnIssueComment

\* Unauthorized actors never reach credential resolution or PR checkout.
NoCredsForUnauthorized == (~actorHasPush) => (~credsResolved /\ ~prHeadCheckedOut)

\* INF-9039: Fork PRs never reach credential resolution or PR-head checkout,
\* even when a consumer workflow omits a workflow-level fork guard.
NoCredsOrCheckoutForFork == (~isSameRepoPr) => (~credsResolved /\ ~prHeadCheckedOut)

\* LOUPE_EVENT_NAME cannot bypass pull_request_target refusal.
NoPrtOverrideBypass == ~prtBypassed
====

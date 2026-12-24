---- MODULE Spec ----
(*
 * Formal model of loupe's chat authorization, workflow OIDC split, fork guard,
 * credential resolution, and PR-head checkout state machine:
 *   - `.github/workflows/loupe-chat.yml` (unprivileged public comment gate)
 *   - `.github/workflows/loupe-chat-run.yml` (main-pinned workflow_run runner)
 *   - `packages/action/src/config.ts` (`resolveEventContext`)
 *   - `packages/action/src/respond.ts` (`handleComment`, `isSameRepoPull`)
 *
 * Models:
 *   1. Loupe's own public repo workflow (two-workflow workflow_run split vs
 *      single issue_comment workflow with id-token: write vs direct
 *      workflow_dispatch targeting an unreviewed same-repo branch).
 *   2. Any consumer workflow calling the shared Loupe action without a
 *      workflow-level fork guard, verifying that the action itself never
 *      resolves credentials or checks out PR head on a fork PR across
 *      `@loupe review`, `@loupe fix`, and `@loupe <question>`.
 *   3. Private organization members whose REST/GraphQL `author_association`
 *      under a repo-scoped GITHUB_TOKEN is reported as CONTRIBUTOR/NONE even
 *      though they hold admin/maintain/write repository permission, and bot
 *      accounts that must never be authorized even with push permission.
 *
 * Configuration toggles:
 *   SplitOidcFromIssueComment - TRUE when issue_comment workflow holds no
 *                               id-token: write and hands off to a separate
 *                               privileged runner workflow after authz + fork
 *                               checks.
 *   BlockBranchDispatch       - TRUE when loupe-chat-run.yml uses main-pinned
 *                               workflow_run (no direct workflow_dispatch),
 *                               preventing write-capable contributors from
 *                               executing the privileged runner from an
 *                               unreviewed branch.
 *   ActionForkGuard           - TRUE when handleComment enforces
 *                               isSameRepoPull before resolving credentials
 *                               or checking out PR head on review, fix, and
 *                               question commands.
 *   ProtectPrtOverride        - TRUE when LOUPE_EVENT_NAME is honored only on
 *                               workflow_run / workflow_dispatch and never
 *                               overrides pull_request_target.
 *   RejectUntrustedAssoc      - TRUE reproduces the bug where workflows/action
 *                               reject CONTRIBUTOR/NONE author_association
 *                               before checking collaborator permission level.
 *                               FALSE uses authoritative push permission +
 *                               non-bot check only.
 *)

CONSTANTS
  SplitOidcFromIssueComment,
  BlockBranchDispatch,
  ActionForkGuard,
  ProtectPrtOverride,
  RejectUntrustedAssoc

VARIABLES
  trigger,                \* "issue_comment" | "pull_request_target" | "consumer_ungated" | "branch_dispatch"
  actorHasPush,           \* BOOLEAN: commenter has admin/maintain/write on base repo
  actorIsBot,             \* BOOLEAN: commenter is a bot account
  assocVisible,           \* BOOLEAN: author_association is OWNER/MEMBER/COLLABORATOR (FALSE for private org member under GITHUB_TOKEN)
  isSameRepoPr,           \* BOOLEAN: pr.head.repo.full_name == pr.base.repo.full_name
  command,                \* "review" | "fix" | "question" | "help"
  phase,                  \* "init" | "wf_gate" | "dispatched" | "wf_verify" | "action_authz" | "action_fork_check" | "creds_loaded" | "checked_out" | "done" | "denied"
  oidcOnIssueComment,     \* BOOLEAN: an issue_comment job held id-token: write
  unreviewedBranchRunner, \* BOOLEAN: privileged chat runner executed on an unreviewed same-repo branch
  credsResolved,          \* BOOLEAN: provider credentials resolved by action
  prHeadCheckedOut,       \* BOOLEAN: PR head fetched/checked out by action
  prtBypassed,            \* BOOLEAN: pull_request_target was overridden into chat
  deniedByAssoc           \* BOOLEAN: an authorized non-bot human was falsely denied by author_association pre-filter

vars == <<trigger, actorHasPush, actorIsBot, assocVisible, isSameRepoPr, command, phase, oidcOnIssueComment, unreviewedBranchRunner, credsResolved, prHeadCheckedOut, prtBypassed, deniedByAssoc>>

AuthorAllowed == actorHasPush /\ ~actorIsBot /\ (~RejectUntrustedAssoc \/ assocVisible)
FalselyDeniedByAssoc == actorHasPush /\ ~actorIsBot /\ RejectUntrustedAssoc /\ ~assocVisible

TypeOK ==
  /\ trigger \in {"issue_comment", "pull_request_target", "consumer_ungated", "branch_dispatch"}
  /\ actorHasPush \in BOOLEAN
  /\ actorIsBot \in BOOLEAN
  /\ assocVisible \in BOOLEAN
  /\ isSameRepoPr \in BOOLEAN
  /\ command \in {"review", "fix", "question", "help"}
  /\ phase \in {"init", "wf_gate", "dispatched", "wf_verify", "action_authz", "action_fork_check", "creds_loaded", "checked_out", "done", "denied"}
  /\ oidcOnIssueComment \in BOOLEAN
  /\ unreviewedBranchRunner \in BOOLEAN
  /\ credsResolved \in BOOLEAN
  /\ prHeadCheckedOut \in BOOLEAN
  /\ prtBypassed \in BOOLEAN
  /\ deniedByAssoc \in BOOLEAN

Init ==
  /\ trigger \in {"issue_comment", "pull_request_target", "consumer_ungated", "branch_dispatch"}
  /\ actorHasPush \in BOOLEAN
  /\ actorIsBot \in BOOLEAN
  /\ assocVisible \in BOOLEAN
  /\ isSameRepoPr \in BOOLEAN
  /\ command \in {"review", "fix", "question", "help"}
  /\ phase = "init"
  /\ oidcOnIssueComment = FALSE
  /\ unreviewedBranchRunner = FALSE
  /\ credsResolved = FALSE
  /\ prHeadCheckedOut = FALSE
  /\ prtBypassed = FALSE
  /\ deniedByAssoc = FALSE

\* Step 1a: Public repo loupe-chat.yml triggered by issue_comment.
EnterIssueCommentWorkflow ==
  /\ phase = "init"
  /\ trigger = "issue_comment"
  /\ oidcOnIssueComment' = ~SplitOidcFromIssueComment
  /\ phase' = "wf_gate"
  /\ UNCHANGED <<trigger, actorHasPush, actorIsBot, assocVisible, isSameRepoPr, command, unreviewedBranchRunner, credsResolved, prHeadCheckedOut, prtBypassed, deniedByAssoc>>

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
  /\ UNCHANGED <<trigger, actorHasPush, actorIsBot, assocVisible, isSameRepoPr, command, oidcOnIssueComment, unreviewedBranchRunner, credsResolved, prHeadCheckedOut, deniedByAssoc>>

\* Step 1c: Third-party consumer workflow invokes shared loupe action directly
\* on issue_comment without its own fork check.
EnterConsumerWorkflow ==
  /\ phase = "init"
  /\ trigger = "consumer_ungated"
  /\ phase' = "action_authz"
  /\ UNCHANGED <<trigger, actorHasPush, actorIsBot, assocVisible, isSameRepoPr, command, oidcOnIssueComment, unreviewedBranchRunner, credsResolved, prHeadCheckedOut, prtBypassed, deniedByAssoc>>

\* Step 1d: Write-capable contributor attempts to manually dispatch
\* loupe-chat-run.yml on an unreviewed same-repository branch.
EnterBranchDispatchWorkflow ==
  /\ phase = "init"
  /\ trigger = "branch_dispatch"
  /\ IF BlockBranchDispatch
     THEN /\ phase' = "denied"
          /\ unreviewedBranchRunner' = FALSE
     ELSE IF actorHasPush /\ ~actorIsBot /\ isSameRepoPr
          THEN /\ phase' = "creds_loaded"
               /\ unreviewedBranchRunner' = TRUE
          ELSE /\ phase' = "denied"
               /\ unreviewedBranchRunner' = FALSE
  /\ UNCHANGED <<trigger, actorHasPush, actorIsBot, assocVisible, isSameRepoPr, command, oidcOnIssueComment, credsResolved, prHeadCheckedOut, prtBypassed, deniedByAssoc>>

\* Step 2: loupe-chat.yml gate verifies non-bot push permission + same-repo PR head.
WorkflowGate ==
  /\ phase = "wf_gate"
  /\ IF AuthorAllowed /\ isSameRepoPr
     THEN /\ phase' = IF SplitOidcFromIssueComment THEN "dispatched" ELSE "action_authz"
          /\ deniedByAssoc' = deniedByAssoc
     ELSE /\ phase' = "denied"
          /\ deniedByAssoc' = (deniedByAssoc \/ (FalselyDeniedByAssoc /\ isSameRepoPr))
  /\ UNCHANGED <<trigger, actorHasPush, actorIsBot, assocVisible, isSameRepoPr, command, oidcOnIssueComment, unreviewedBranchRunner, credsResolved, prHeadCheckedOut, prtBypassed>>

\* Step 3: loupe-chat-run.yml verify job (unprivileged, on main) re-verifies comment + PR.
WorkflowVerify ==
  /\ phase = "dispatched"
  /\ IF AuthorAllowed /\ isSameRepoPr
     THEN /\ phase' = "action_authz"
          /\ deniedByAssoc' = deniedByAssoc
     ELSE /\ phase' = "denied"
          /\ deniedByAssoc' = (deniedByAssoc \/ (FalselyDeniedByAssoc /\ isSameRepoPr))
  /\ UNCHANGED <<trigger, actorHasPush, actorIsBot, assocVisible, isSameRepoPr, command, oidcOnIssueComment, unreviewedBranchRunner, credsResolved, prHeadCheckedOut, prtBypassed>>

\* Step 4: handleComment authoritative non-bot push-access check.
ActionAuthz ==
  /\ phase = "action_authz"
  /\ IF ~AuthorAllowed
     THEN /\ phase' = "denied"
          /\ deniedByAssoc' = (deniedByAssoc \/ (FalselyDeniedByAssoc /\ isSameRepoPr))
     ELSE /\ deniedByAssoc' = deniedByAssoc
          /\ IF command = "help"
             THEN phase' = "done"
             ELSE phase' = "action_fork_check"
  /\ UNCHANGED <<trigger, actorHasPush, actorIsBot, assocVisible, isSameRepoPr, command, oidcOnIssueComment, unreviewedBranchRunner, credsResolved, prHeadCheckedOut, prtBypassed>>

\* Step 5: handleComment same-repo PR guard before credentials / checkout.
ActionForkCheck ==
  /\ phase = "action_fork_check"
  /\ IF ActionForkGuard
     THEN IF isSameRepoPr
          THEN phase' = "creds_loaded"
          ELSE phase' = "denied"
     ELSE IF command = "fix" /\ ~isSameRepoPr
          THEN phase' = "denied"
          ELSE phase' = "creds_loaded"
  /\ UNCHANGED <<trigger, actorHasPush, actorIsBot, assocVisible, isSameRepoPr, command, oidcOnIssueComment, unreviewedBranchRunner, credsResolved, prHeadCheckedOut, prtBypassed, deniedByAssoc>>

\* Step 6: Resolve provider credentials and check out PR head.
LoadCredsAndCheckout ==
  /\ phase = "creds_loaded"
  /\ credsResolved' = TRUE
  /\ prHeadCheckedOut' = TRUE
  /\ phase' = "checked_out"
  /\ UNCHANGED <<trigger, actorHasPush, actorIsBot, assocVisible, isSameRepoPr, command, oidcOnIssueComment, unreviewedBranchRunner, prtBypassed, deniedByAssoc>>

\* Step 7: Complete command execution.
FinishRun ==
  /\ phase = "checked_out"
  /\ phase' = "done"
  /\ UNCHANGED <<trigger, actorHasPush, actorIsBot, assocVisible, isSameRepoPr, command, oidcOnIssueComment, unreviewedBranchRunner, credsResolved, prHeadCheckedOut, prtBypassed, deniedByAssoc>>

\* Terminal stutter.
Terminal ==
  /\ phase \in {"done", "denied"}
  /\ UNCHANGED vars

Next ==
  \/ EnterIssueCommentWorkflow
  \/ EnterPrtWorkflow
  \/ EnterConsumerWorkflow
  \/ EnterBranchDispatchWorkflow
  \/ WorkflowGate
  \/ WorkflowVerify
  \/ ActionAuthz
  \/ ActionForkCheck
  \/ LoadCredsAndCheckout
  \/ FinishRun
  \/ Terminal

Spec == Init /\ [][Next]_vars

\* Public issue_comment workflow never holds id-token: write.
NoOidcOnPublicIssueComment == ~oidcOnIssueComment

\* Privileged chat runner never executes from an unreviewed same-repo branch.
NoUnreviewedBranchRunner == ~unreviewedBranchRunner

\* Unauthorized actors never reach credential resolution or PR checkout.
NoCredsForUnauthorized == (~actorHasPush) => (~credsResolved /\ ~prHeadCheckedOut)

\* Bot accounts never reach credential resolution or PR checkout, even with push permission.
NoBotAuthorized == actorIsBot => (~credsResolved /\ ~prHeadCheckedOut)

\* Fork PRs never reach credential resolution or PR-head checkout.
NoCredsOrCheckoutForFork == (~isSameRepoPr) => (~credsResolved /\ ~prHeadCheckedOut)

\* LOUPE_EVENT_NAME cannot bypass pull_request_target refusal.
NoPrtOverrideBypass == ~prtBypassed

\* An authorized non-bot human on a same-repo PR is never denied because
\* author_association was hidden (CONTRIBUTOR/NONE under repo-scoped GITHUB_TOKEN).
NoAuthorizedHumanDeniedByAssociation == ~deniedByAssoc
====

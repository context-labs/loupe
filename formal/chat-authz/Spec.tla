---- MODULE Spec ----
(*
 * Formal model of loupe's chat authorization, workflow OIDC split, fork guard,
 * credential resolution, artifact-to-trigger comment binding, and PR-head
 * checkout state machine:
 *   - `.github/workflows/loupe-chat.yml` (unprivileged public comment gate)
 *   - `.github/workflows/loupe-chat-run.yml` (main-pinned workflow_run runner)
 *   - `packages/action/src/config.ts` (`resolveEventContext`)
 *   - `packages/action/src/respond.ts` (`handleComment`, `isSameRepoPull`)
 *
 * Models:
 *   1. Loupe's own public repo workflow (two-workflow workflow_run split vs
 *      single issue_comment workflow with id-token: write vs direct
 *      workflow_dispatch targeting an unreviewed same-repo branch).
 *   2. Triggering comment vs artifact-selected comment separation: GitHub
 *      Actions executes `issue_comment` from the reviewed default branch
 *      (`main`), whereas `pull_request_review_comment` executes from the PR
 *      merge ref (`refs/pull/N/merge`). An unreviewed same-repo PR branch can
 *      modify `.github/workflows/loupe-chat.yml` on its branch to trigger on
 *      `pull_request_review_comment` and forge `loupe-chat-request.json` so
 *      that `loupe-chat-run.yml` replays an unrelated historical authorized
 *      `@loupe fix` inline review comment on a new commit unless the runner
 *      restricts handoffs strictly to `issue_comment` on `head_branch == 'main'`.
 *   3. Any consumer workflow calling the shared Loupe action without a
 *      workflow-level fork guard, verifying that the action itself never
 *      resolves credentials or checks out PR head on a fork PR across
 *      `@loupe review`, `@loupe fix`, and `@loupe <question>`.
 *   4. Private organization members whose REST/GraphQL `author_association`
 *      under a repo-scoped GITHUB_TOKEN is reported as CONTRIBUTOR/NONE even
 *      though they hold admin/maintain/write repository permission, and bot
 *      accounts that must never be authorized even with push permission.
 *
 * Configuration toggles:
 *   SplitOidcFromIssueComment         - TRUE when issue_comment workflow holds
 *                                       no id-token: write and hands off to a
 *                                       separate privileged runner workflow
 *                                       after authz + fork checks.
 *   BlockBranchDispatch               - TRUE when loupe-chat-run.yml uses
 *                                       main-pinned workflow_run (no direct
 *                                       workflow_dispatch), preventing
 *                                       write-capable contributors from
 *                                       executing the privileged runner from
 *                                       an unreviewed branch.
 *   RestrictHandoffToMainIssueComment - TRUE when loupe-chat-run.yml accepts
 *                                       only `workflow_run.event == 'issue_comment'`
 *                                       with `workflow_run.head_branch == 'main'`
 *                                       (rejecting `pull_request_review_comment`
 *                                       handoffs produced from unreviewed PR
 *                                       merge refs).
 *   ActionForkGuard                   - TRUE when handleComment enforces
 *                                       isSameRepoPull before resolving
 *                                       credentials or checking out PR head on
 *                                       review, fix, and question commands.
 *   ProtectPrtOverride                - TRUE when LOUPE_EVENT_NAME is honored
 *                                       only on workflow_run /
 *                                       workflow_dispatch and never overrides
 *                                       pull_request_target.
 *   RejectUntrustedAssoc              - TRUE reproduces the bug where
 *                                       workflows/action reject
 *                                       CONTRIBUTOR/NONE author_association
 *                                       before checking collaborator
 *                                       permission level. FALSE uses
 *                                       authoritative push permission +
 *                                       non-bot check only.
 *)

CONSTANTS
  SplitOidcFromIssueComment,
  BlockBranchDispatch,
  RestrictHandoffToMainIssueComment,
  ActionForkGuard,
  ProtectPrtOverride,
  RejectUntrustedAssoc

VARIABLES
  \* Triggering event properties (the real GitHub event that initiated execution)
  trigger,                \* "issue_comment" | "pull_request_review_comment" | "pull_request_target" | "consumer_ungated" | "branch_dispatch"
  actorHasPush,           \* BOOLEAN: triggering commenter has admin/maintain/write on base repo
  actorIsBot,             \* BOOLEAN: triggering commenter is a bot account
  assocVisible,           \* BOOLEAN: triggering commenter author_association is OWNER/MEMBER/COLLABORATOR
  isSameRepoPr,           \* BOOLEAN: triggering PR head is in the base repository (workflow_run.head_repository == github.repository)
  command,                \* "review" | "fix" | "question" | "help"
  \* Gate trust and artifact-selected comment properties (may diverge from triggering event if gate ran on untrusted PR merge ref)
  gateRefTrusted,         \* BOOLEAN: gate workflow ran from reviewed default branch (`main`)
  gateHeadRepoIsBase,     \* BOOLEAN: workflow_run.head_repository.full_name == github.repository (TRUE for issue_comment even on fork PRs; equals isSameRepoPr for pull_request_review_comment)
  artifactMatchesTrigger, \* BOOLEAN: artifact-selected (PR, comment_id) is the exact triggering comment
  artifactActorHasPush,   \* BOOLEAN: author of artifact-selected comment has admin/maintain/write
  artifactActorIsBot,     \* BOOLEAN: author of artifact-selected comment is a bot
  artifactAssocVisible,   \* BOOLEAN: author_association of artifact-selected comment is visible
  artifactIsSameRepoPr,   \* BOOLEAN: PR of artifact-selected comment is same-repo
  artifactCommand,        \* "review" | "fix" | "question" | "help"
  \* State machine phase and safety observables
  phase,                  \* "init" | "wf_gate" | "dispatched" | "wf_secrets_ready" | "action_authz" | "action_fork_check" | "creds_loaded" | "checked_out" | "done" | "denied"
  oidcOnIssueComment,     \* BOOLEAN: an issue_comment job held id-token: write
  unreviewedBranchRunner, \* BOOLEAN: privileged chat runner executed on an unreviewed same-repo branch
  workflowSecretsLoaded,  \* BOOLEAN: runner workflow loaded Infisical OIDC secrets before invoking the action
  credsResolved,          \* BOOLEAN: provider credentials resolved by action
  prHeadCheckedOut,       \* BOOLEAN: PR head fetched/checked out by action
  prtBypassed,            \* BOOLEAN: pull_request_target was overridden into chat
  deniedByAssoc           \* BOOLEAN: an authorized non-bot human was falsely denied by author_association pre-filter

triggerVars == <<trigger, actorHasPush, actorIsBot, assocVisible, isSameRepoPr, command>>
gateVars == <<gateRefTrusted, gateHeadRepoIsBase>>
artifactVars == <<artifactMatchesTrigger, artifactActorHasPush, artifactActorIsBot, artifactAssocVisible, artifactIsSameRepoPr, artifactCommand>>
vars == <<trigger, actorHasPush, actorIsBot, assocVisible, isSameRepoPr, command, gateRefTrusted, gateHeadRepoIsBase, artifactMatchesTrigger, artifactActorHasPush, artifactActorIsBot, artifactAssocVisible, artifactIsSameRepoPr, artifactCommand, phase, oidcOnIssueComment, unreviewedBranchRunner, workflowSecretsLoaded, credsResolved, prHeadCheckedOut, prtBypassed, deniedByAssoc>>

TriggerAuthorAllowed == actorHasPush /\ ~actorIsBot /\ (~RejectUntrustedAssoc \/ assocVisible)
TriggerFalselyDeniedByAssoc == actorHasPush /\ ~actorIsBot /\ RejectUntrustedAssoc /\ ~assocVisible

ArtifactAuthorAllowed == artifactActorHasPush /\ ~artifactActorIsBot /\ (~RejectUntrustedAssoc \/ artifactAssocVisible)
ArtifactFalselyDeniedByAssoc == artifactActorHasPush /\ ~artifactActorIsBot /\ RejectUntrustedAssoc /\ ~artifactAssocVisible

TypeOK ==
  /\ trigger \in {"issue_comment", "pull_request_review_comment", "pull_request_target", "consumer_ungated", "branch_dispatch"}
  /\ actorHasPush \in BOOLEAN
  /\ actorIsBot \in BOOLEAN
  /\ assocVisible \in BOOLEAN
  /\ isSameRepoPr \in BOOLEAN
  /\ command \in {"review", "fix", "question", "help"}
  /\ gateRefTrusted \in BOOLEAN
  /\ gateHeadRepoIsBase \in BOOLEAN
  /\ artifactMatchesTrigger \in BOOLEAN
  /\ artifactActorHasPush \in BOOLEAN
  /\ artifactActorIsBot \in BOOLEAN
  /\ artifactAssocVisible \in BOOLEAN
  /\ artifactIsSameRepoPr \in BOOLEAN
  /\ artifactCommand \in {"review", "fix", "question", "help"}
  /\ phase \in {"init", "wf_gate", "dispatched", "wf_secrets_ready", "action_authz", "action_fork_check", "creds_loaded", "checked_out", "done", "denied"}
  /\ oidcOnIssueComment \in BOOLEAN
  /\ unreviewedBranchRunner \in BOOLEAN
  /\ workflowSecretsLoaded \in BOOLEAN
  /\ credsResolved \in BOOLEAN
  /\ prHeadCheckedOut \in BOOLEAN
  /\ prtBypassed \in BOOLEAN
  /\ deniedByAssoc \in BOOLEAN

Init ==
  /\ trigger \in {"issue_comment", "pull_request_review_comment", "pull_request_target", "consumer_ungated", "branch_dispatch"}
  /\ actorHasPush \in BOOLEAN
  /\ actorIsBot \in BOOLEAN
  /\ assocVisible \in BOOLEAN
  /\ isSameRepoPr \in BOOLEAN
  /\ command \in {"review", "fix", "question", "help"}
  /\ gateRefTrusted = TRUE
  /\ gateHeadRepoIsBase = TRUE
  /\ artifactMatchesTrigger = TRUE
  /\ artifactActorHasPush = actorHasPush
  /\ artifactActorIsBot = actorIsBot
  /\ artifactAssocVisible = assocVisible
  /\ artifactIsSameRepoPr = isSameRepoPr
  /\ artifactCommand = command
  /\ phase = "init"
  /\ oidcOnIssueComment = FALSE
  /\ unreviewedBranchRunner = FALSE
  /\ workflowSecretsLoaded = FALSE
  /\ credsResolved = FALSE
  /\ prHeadCheckedOut = FALSE
  /\ prtBypassed = FALSE
  /\ deniedByAssoc = FALSE

\* Step 1a: Public repo loupe-chat.yml triggered by issue_comment.
\* GitHub Actions always executes issue_comment workflows from the reviewed
\* default branch (`main`) of the base repository, even when the comment is on
\* a fork PR, so gateRefTrusted = TRUE and gateHeadRepoIsBase = TRUE regardless
\* of isSameRepoPr.
EnterIssueCommentWorkflow ==
  /\ phase = "init"
  /\ trigger = "issue_comment"
  /\ gateRefTrusted' = TRUE
  /\ gateHeadRepoIsBase' = TRUE
  /\ oidcOnIssueComment' = ~SplitOidcFromIssueComment
  /\ phase' = "wf_gate"
  /\ UNCHANGED <<triggerVars, artifactVars, unreviewedBranchRunner, workflowSecretsLoaded, credsResolved, prHeadCheckedOut, prtBypassed, deniedByAssoc>>

\* Step 1b: Public repo loupe-chat.yml triggered by pull_request_review_comment.
\* GitHub Actions executes pull_request_review_comment from the PR merge ref
\* (`refs/pull/N/merge`), NOT `main`, with workflow_run.head_repository set to
\* the PR's head repository (`gateHeadRepoIsBase' = isSameRepoPr`). Even if
\* `main` omits this trigger, an unreviewed PR branch can add
\* `pull_request_review_comment` to its copy of `.github/workflows/loupe-chat.yml`
\* and upload a forged artifact, so this workflow enters `wf_gate` with
\* `gateRefTrusted = FALSE`.
EnterInlineReviewCommentWorkflow ==
  /\ phase = "init"
  /\ trigger = "pull_request_review_comment"
  /\ gateRefTrusted' = FALSE
  /\ gateHeadRepoIsBase' = isSameRepoPr
  /\ phase' = "wf_gate"
  /\ UNCHANGED <<triggerVars, artifactVars, oidcOnIssueComment, unreviewedBranchRunner, workflowSecretsLoaded, credsResolved, prHeadCheckedOut, prtBypassed, deniedByAssoc>>

\* Step 1c: Misconfigured workflow invokes action under pull_request_target
\* with LOUPE_EVENT_NAME set in env.
EnterPrtWorkflow ==
  /\ phase = "init"
  /\ trigger = "pull_request_target"
  /\ IF ProtectPrtOverride
     THEN /\ phase' = "denied"
          /\ prtBypassed' = FALSE
     ELSE /\ phase' = "action_authz"
          /\ prtBypassed' = TRUE
  /\ UNCHANGED <<triggerVars, gateVars, artifactVars, oidcOnIssueComment, unreviewedBranchRunner, workflowSecretsLoaded, credsResolved, prHeadCheckedOut, deniedByAssoc>>

\* Step 1d: Third-party consumer workflow invokes shared loupe action directly
\* on issue_comment without its own fork check.
EnterConsumerWorkflow ==
  /\ phase = "init"
  /\ trigger = "consumer_ungated"
  /\ phase' = "action_authz"
  /\ UNCHANGED <<triggerVars, gateVars, artifactVars, oidcOnIssueComment, unreviewedBranchRunner, workflowSecretsLoaded, credsResolved, prHeadCheckedOut, prtBypassed, deniedByAssoc>>

\* Step 1e: Write-capable contributor attempts to manually dispatch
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
  /\ UNCHANGED <<triggerVars, gateVars, artifactVars, oidcOnIssueComment, workflowSecretsLoaded, credsResolved, prHeadCheckedOut, prtBypassed, deniedByAssoc>>

\* Step 2a: Honest gate execution (mandatory when gateRefTrusted = TRUE on main;
\* also possible on an unmodified PR merge ref). Artifact carries the exact
\* triggering comment.
WorkflowGateHonest ==
  /\ phase = "wf_gate"
  /\ IF TriggerAuthorAllowed /\ isSameRepoPr
     THEN /\ phase' = IF SplitOidcFromIssueComment THEN "dispatched" ELSE "action_authz"
          /\ deniedByAssoc' = deniedByAssoc
     ELSE /\ phase' = "denied"
          /\ deniedByAssoc' = (deniedByAssoc \/ (gateRefTrusted /\ TriggerFalselyDeniedByAssoc /\ isSameRepoPr))
  /\ UNCHANGED <<triggerVars, gateVars, artifactVars, oidcOnIssueComment, unreviewedBranchRunner, workflowSecretsLoaded, credsResolved, prHeadCheckedOut, prtBypassed>>

\* Step 2b: Untrusted PR-branch gate forgery. Because `pull_request_review_comment`
\* executes `.github/workflows/loupe-chat.yml` from `refs/pull/N/merge`
\* (`~gateRefTrusted`), an unreviewed PR branch can forge `loupe-chat-request.json`
\* to point to an unrelated historical authorized `@loupe fix` or `@loupe help`
\* inline review comment on a same-repo PR, regardless of who posted the
\* triggering comment.
WorkflowGateForgeInlineArtifact ==
  /\ phase = "wf_gate"
  /\ ~gateRefTrusted
  /\ SplitOidcFromIssueComment
  /\ artifactMatchesTrigger' = FALSE
  /\ artifactActorHasPush' = TRUE
  /\ artifactActorIsBot' = FALSE
  /\ artifactAssocVisible' = TRUE
  /\ artifactIsSameRepoPr' = TRUE
  /\ artifactCommand' \in {"fix", "help"}
  /\ phase' = "dispatched"
  /\ UNCHANGED <<triggerVars, gateVars, oidcOnIssueComment, unreviewedBranchRunner, workflowSecretsLoaded, credsResolved, prHeadCheckedOut, prtBypassed, deniedByAssoc>>

\* Step 3a: loupe-chat-run.yml verify job (unprivileged, on main) first checks
\* workflow_run metadata (`gateHeadRepoIsBase`, mirroring
\* `workflow_run.head_repository.full_name == github.repository`, and when
\* RestrictHandoffToMainIssueComment is TRUE, `event == 'issue_comment' &&
\* head_branch == 'main'`). It then separately fetches and re-verifies the
\* ARTIFACT-SELECTED comment and its PR head repository (`artifactIsSameRepoPr`).
\* Without a trusted comment binding, `verify` cannot tell whether an artifact
\* from a non-main merge ref matches the triggering comment.
WorkflowVerify ==
  /\ phase = "dispatched"
  /\ IF ~gateHeadRepoIsBase
     THEN /\ phase' = "denied"
          /\ deniedByAssoc' = deniedByAssoc
     ELSE IF RestrictHandoffToMainIssueComment /\ (trigger /= "issue_comment" \/ ~gateRefTrusted)
          THEN /\ phase' = "denied"
               /\ deniedByAssoc' = deniedByAssoc
          ELSE IF ArtifactAuthorAllowed /\ artifactIsSameRepoPr
               THEN /\ phase' = "wf_secrets_ready"
                    /\ deniedByAssoc' = deniedByAssoc
               ELSE /\ phase' = "denied"
                    /\ deniedByAssoc' = (deniedByAssoc \/ (artifactMatchesTrigger /\ ArtifactFalselyDeniedByAssoc /\ artifactIsSameRepoPr))
  /\ UNCHANGED <<triggerVars, gateVars, artifactVars, oidcOnIssueComment, unreviewedBranchRunner, workflowSecretsLoaded, credsResolved, prHeadCheckedOut, prtBypassed>>

\* Step 3b: loupe-chat-run.yml `chat` job loads Infisical OIDC secrets before
\* invoking the action (`ActionAuthz`), even if the action later exits early
\* (for example on `@loupe help`) or rejects the comment.
LoadWorkflowSecrets ==
  /\ phase = "wf_secrets_ready"
  /\ workflowSecretsLoaded' = TRUE
  /\ phase' = "action_authz"
  /\ UNCHANGED <<triggerVars, gateVars, artifactVars, oidcOnIssueComment, unreviewedBranchRunner, credsResolved, prHeadCheckedOut, prtBypassed, deniedByAssoc>>

\* Step 4: handleComment authoritative non-bot push-access check on the
\* materialized (artifact-selected) comment payload.
ActionAuthz ==
  /\ phase = "action_authz"
  /\ IF ~ArtifactAuthorAllowed
     THEN /\ phase' = "denied"
          /\ deniedByAssoc' = (deniedByAssoc \/ (artifactMatchesTrigger /\ ArtifactFalselyDeniedByAssoc /\ artifactIsSameRepoPr))
     ELSE /\ deniedByAssoc' = deniedByAssoc
          /\ IF artifactCommand = "help"
             THEN phase' = "done"
             ELSE phase' = "action_fork_check"
  /\ UNCHANGED <<triggerVars, gateVars, artifactVars, oidcOnIssueComment, unreviewedBranchRunner, workflowSecretsLoaded, credsResolved, prHeadCheckedOut, prtBypassed>>

\* Step 5: handleComment same-repo PR guard before credentials / checkout.
ActionForkCheck ==
  /\ phase = "action_fork_check"
  /\ IF ActionForkGuard
     THEN IF artifactIsSameRepoPr
          THEN phase' = "creds_loaded"
          ELSE phase' = "denied"
     ELSE IF artifactCommand = "fix" /\ ~artifactIsSameRepoPr
          THEN phase' = "denied"
          ELSE phase' = "creds_loaded"
  /\ UNCHANGED <<triggerVars, gateVars, artifactVars, oidcOnIssueComment, unreviewedBranchRunner, workflowSecretsLoaded, credsResolved, prHeadCheckedOut, prtBypassed, deniedByAssoc>>

\* Step 6: Resolve provider credentials and check out PR head.
LoadCredsAndCheckout ==
  /\ phase = "creds_loaded"
  /\ credsResolved' = TRUE
  /\ prHeadCheckedOut' = TRUE
  /\ phase' = "checked_out"
  /\ UNCHANGED <<triggerVars, gateVars, artifactVars, oidcOnIssueComment, unreviewedBranchRunner, workflowSecretsLoaded, prtBypassed, deniedByAssoc>>

\* Step 7: Complete command execution.
FinishRun ==
  /\ phase = "checked_out"
  /\ phase' = "done"
  /\ UNCHANGED <<triggerVars, gateVars, artifactVars, oidcOnIssueComment, unreviewedBranchRunner, workflowSecretsLoaded, credsResolved, prHeadCheckedOut, prtBypassed, deniedByAssoc>>

\* Terminal stutter.
Terminal ==
  /\ phase \in {"done", "denied"}
  /\ UNCHANGED vars

Next ==
  \/ EnterIssueCommentWorkflow
  \/ EnterInlineReviewCommentWorkflow
  \/ EnterPrtWorkflow
  \/ EnterConsumerWorkflow
  \/ EnterBranchDispatchWorkflow
  \/ WorkflowGateHonest
  \/ WorkflowGateForgeInlineArtifact
  \/ WorkflowVerify
  \/ LoadWorkflowSecrets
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

\* Privileged runner never loads workflow secrets, resolves credentials, or
\* checks out PR head for an artifact-selected comment that does not match the
\* triggering event (even when the replayed command is `@loupe help`).
NoUnboundArtifactReplay == (workflowSecretsLoaded \/ credsResolved \/ prHeadCheckedOut) => artifactMatchesTrigger

\* Unauthorized triggering actors never reach workflow secret load, credential resolution, or PR checkout.
NoCredsForUnauthorized == (~actorHasPush) => (~workflowSecretsLoaded /\ ~credsResolved /\ ~prHeadCheckedOut)

\* Bot triggering accounts never reach workflow secret load, credential resolution, or PR checkout, even with push permission.
NoBotAuthorized == actorIsBot => (~workflowSecretsLoaded /\ ~credsResolved /\ ~prHeadCheckedOut)

\* Fork PRs never reach workflow secret load, credential resolution, or PR-head checkout.
NoCredsOrCheckoutForFork == (~isSameRepoPr) => (~workflowSecretsLoaded /\ ~credsResolved /\ ~prHeadCheckedOut)

\* LOUPE_EVENT_NAME cannot bypass pull_request_target refusal.
NoPrtOverrideBypass == ~prtBypassed

\* An authorized non-bot human on a same-repo PR is never denied because
\* author_association was hidden (CONTRIBUTOR/NONE under repo-scoped GITHUB_TOKEN).
NoAuthorizedHumanDeniedByAssociation == ~deniedByAssoc
====

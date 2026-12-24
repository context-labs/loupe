# Chat Authorization, OIDC Split & Fork Guard (TLA+)

Model of the public `@loupe` chat workflow split (`.github/workflows/loupe-chat.yml` -> `.github/workflows/loupe-chat-run.yml`), event-override protection (`packages/action/src/config.ts`), non-bot collaborator-permission authorization (`packages/action/src/respond.ts`), and action-level same-repository fork guard, checked with [everystate](https://github.com/mattzcarey/everystate).

## Invariants

- `NoOidcOnPublicIssueComment`: the public `issue_comment` / `pull_request_review_comment` workflow never holds `id-token: write`.
- `NoUnreviewedBranchRunner`: the privileged chat runner never executes from an unreviewed same-repository branch via direct `workflow_dispatch`.
- `NoCredsForUnauthorized`: commenters without `admin`/`maintain`/`write` repository permission never reach credential resolution or PR-head checkout.
- `NoBotAuthorized`: bot accounts never reach credential resolution or PR-head checkout, even if granted repository push permission.
- `NoCredsOrCheckoutForFork`: fork PRs (`head.repo.full_name !== base.repo.full_name`) never reach credential resolution or PR-head checkout across `@loupe review`, `@loupe fix`, and `@loupe <question>`, even when invoked from a consumer workflow without a workflow-level fork guard.
- `NoPrtOverrideBypass`: `LOUPE_EVENT_NAME` is honored only under `workflow_run` / `workflow_dispatch` and never overrides `pull_request_target`.
- `NoAuthorizedHumanDeniedByAssociation`: a non-bot human with repository push access on a same-repo PR is never denied solely because GitHub reported `author_association` as `CONTRIBUTOR` or `NONE` under a repo-scoped `GITHUB_TOKEN`.

## Code mapping

| Action / Guard | Code |
| --- | --- |
| `SplitOidcFromIssueComment` | `.github/workflows/loupe-chat.yml` (unprivileged gate) handing off via artifact to `.github/workflows/loupe-chat-run.yml` (`workflow_run`) |
| `BlockBranchDispatch` | Removal of `workflow_dispatch` from `.github/workflows/loupe-chat-run.yml` in favor of default-branch `workflow_run` plus explicit `refs/heads/main` and `ref: main` enforcement |
| `ActionForkGuard` | `isSameRepoPull` gate in `handleComment` (`packages/action/src/respond.ts`) before `review`, `fix`, and `<question>` |
| `ProtectPrtOverride` | `resolveEventContext` in `packages/action/src/config.ts` |
| `RejectUntrustedAssoc` | Absence of `author_association` pre-filter in `loupe-chat.yml`, `loupe-chat-run.yml`, and `isAuthorizedThreadAuthor` (`packages/action/src/respond.ts`) |

## Checking

```sh
everystate -deadlock -config SpecBrokenOidc.cfg Spec.tla                 # exit 12 (NoOidcOnPublicIssueComment violated)
everystate -deadlock -config SpecBrokenBranchDispatch.cfg Spec.tla       # exit 12 (NoUnreviewedBranchRunner violated)
everystate -deadlock -config SpecBrokenForkGuard.cfg Spec.tla            # exit 12 (NoCredsOrCheckoutForFork violated)
everystate -deadlock -config SpecBrokenAssociationPreFilter.cfg Spec.tla # exit 12 (NoAuthorizedHumanDeniedByAssociation violated)
everystate -deadlock -config SpecFixed.cfg Spec.tla                      # exit 0
```

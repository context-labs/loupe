# Chat Authorization, OIDC Split & Fork Guard (TLA+)

Model of the public `@loupe` chat workflow split (`.github/workflows/loupe-chat.yml` → `.github/workflows/loupe-chat-run.yml`), event-override protection (`packages/action/src/config.ts`), and action-level same-repository fork guard (`packages/action/src/respond.ts`), checked with [everystate](https://github.com/mattzcarey/everystate).

## Invariants

- `NoOidcOnPublicIssueComment`: the public `issue_comment` / `pull_request_review_comment` workflow never holds `id-token: write` (INF-8987).
- `NoCredsForUnauthorized`: commenters without `admin`/`write` repository permission never reach credential resolution or PR-head checkout.
- `NoCredsOrCheckoutForFork`: fork PRs (`head.repo.full_name !== base.repo.full_name`) never reach credential resolution or PR-head checkout across `@loupe review`, `@loupe fix`, and `@loupe <question>`, even when invoked from a consumer workflow without a workflow-level fork guard (INF-9039).
- `NoPrtOverrideBypass`: `LOUPE_EVENT_NAME` is honored only under `workflow_dispatch` and never overrides `pull_request_target`.

## Code mapping

| Action / Guard | Code |
| --- | --- |
| `SplitOidcFromIssueComment` | `.github/workflows/loupe-chat.yml` (unprivileged gate) dispatching `.github/workflows/loupe-chat-run.yml` (`workflow_dispatch`) |
| `ActionForkGuard` | `isSameRepoPull` gate in `handleComment` (`packages/action/src/respond.ts`) before `review`, `fix`, and `<question>` |
| `ProtectPrtOverride` | `resolveEventContext` in `packages/action/src/config.ts` |

## Checking

```sh
everystate -deadlock -config SpecBrokenOidc.cfg Spec.tla       # exit 12 (NoOidcOnPublicIssueComment violated)
everystate -deadlock -config SpecBrokenForkGuard.cfg Spec.tla  # exit 12 (NoCredsOrCheckoutForFork violated)
everystate -deadlock -config SpecFixed.cfg Spec.tla            # exit 0
```

# Triggers


Two workflows, one action. They are separate files so neither shows as a perpetually skipped job on the other's events. loupe ships templates for both in `.github/workflows/`; `examples/` also contains a review workflow template.

| Workflow | Event | Runs when | Permissions |
| --- | --- | --- | --- |
| review | `pull_request`: opened, synchronize, reopened, ready_for_review | PR is not a draft, its branch belongs to this repository, and any optional `paths` filter matches | `id-token: write`, `pull-requests: write`, `contents: read` (optional `contents: write` if you want `GITHUB_TOKEN` to auto-resolve threads via GraphQL `resolveReviewThread`), optional `checks: write` ([Check run](./github-objects.md#check-run)) |
| chat | `issue_comment`, `pull_request_review_comment` (created) | Comment is on a PR, contains `@loupe`, is authored by a non-bot user, and the user has `admin`, `maintain`, or `write` repository permission (verified via `getCollaboratorPermissionLevel`) | `id-token: write`, `pull-requests: write`, `contents: write` (for `@loupe fix`), optional `checks: write` ([Check run](./github-objects.md#check-run)) |

## Decision flow

```mermaid
flowchart TD
    E[GitHub event] --> T{Event type}
    T -->|pull_request| D{Draft?}
    D -->|yes| S1[Skip]
    D -->|no| SR{Same-repo branch?}
    SR -->|no| S1
    SR -->|yes| P{"Optional paths filter matches?"}
    P -->|no| S1
    P -->|yes| C1[Cancel in-flight review for this PR]
    C1 --> R[Review job]
    T -->|issue_comment or review_comment| ISPR{On a PR?}
    ISPR -->|no| S1
    ISPR -->|yes| M{Body contains @loupe?}
    M -->|no| S1
    M -->|yes| A{Non-bot with write/maintain/admin permission?}
    A -->|no| S1
    A -->|yes| Q[Queue behind any running chat job for this PR]
    Q --> CH[Chat job]
```

## Concurrency

- **Review:** group `loupe-review-<pr>`, `cancel-in-progress: true`. A push while a review is running kills the old run; the new run reviews the new head.
- **Chat:** group `loupe-chat-<pr>`, `cancel-in-progress: false`. Two mentions in quick succession run one after the other, so a `fix` is never half-pushed.

## Job setup (both workflows)

1. `actions/checkout`. The review workflow lands on the PR merge ref. A comment-triggered chat workflow starts from the default branch; `@loupe fix` fetches and checks out the PR head branch before the agent edits it.
2. Install `claude` or `codex` if used. In CI, `whip` skips `PATH` and automatically downloads the SHA-256-verified pinned release, and `pi` runs in-process with no CLI install.
3. Provide the model provider's API key as an environment variable. Where it comes from (repo secret, Infisical, Vault) is the workflow's business, not loupe's.
4. `uses: context-labs/loupe@main` with `config: <path to .loupe.json>`.

Making every step `continue-on-error: true` keeps a loupe failure from blocking a merge.

## Inside the action

The action reads `GITHUB_EVENT_NAME` and branches:

- `pull_request_target` → hard refusal (the run throws). That event pairs
  base-repo secrets with attacker-controlled PR-head content, which loupe's
  defenses assume never happens; wire loupe on `pull_request` instead.
- `issue_comment` or `pull_request_review_comment` → [chat handler](./chat.md).
- anything else → [review run](./review-run.md) for every reviewer in the config.

The PR number comes from the event payload (`pull_request.number`, or `issue.number` only when `issue.pull_request` is present so ordinary Issue comments are ignored), or from `LOUPE_PR_NUMBER` when run from the CLI.

Next: [A review run](./review-run.md).

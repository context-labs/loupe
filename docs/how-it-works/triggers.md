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
    P -->|yes| G["Gate job: loupe-gate-N (cancel-in-progress: true)"]
    G --> Q1["Queue behind loupe-pr-N lock (cancel-in-progress: false)"]
    Q1 --> R["Review job: retarget checkout to live head SHA"]
    T -->|issue_comment or review_comment| ISPR{On a PR?}
    ISPR -->|no| S1
    ISPR -->|yes| M{Body contains @loupe?}
    M -->|no| S1
    M -->|yes| A{Non-bot with write/maintain/admin permission?}
    A -->|no| S1
    A -->|yes| Q2["Queue behind loupe-pr-N lock (cancel-in-progress: false)"]
    Q2 --> CH[Chat job]
```

## Concurrency

- **Review gate (Mode B):** group `loupe-gate-<pr>`, `cancel-in-progress: true`. Debounces `synchronize` pushes (90s) and checks live open/non-draft/same-repo state before queueing the review job so rapid pushes collapse cheaply.
- **Review and chat lock (Mode B):** unified group `loupe-pr-<pr>`, `cancel-in-progress: false`. Serializes reviews and `@loupe` chat commands on the same PR so a `fix` is never half-pushed and post-supersession Class 1 summary flushes never race with chat or the next review. When a newer push arrives mid-review, Loupe's conditional-GET watcher detects the head move, aborts in-flight LLM calls, flushes completed reviewers' watermarks, and exits `0` so the queued run starts on the live head. GitHub Actions keeps at most one pending job per concurrency group, so if both a push and an `@loupe` comment queue while a job holds `loupe-pr-<pr>`, the newer queued job replaces the older pending one; re-comment or run `@loupe review` if a queued run was evicted.

## Job setup (both workflows)

1. `actions/checkout`. The Mode B review job resolves the live `pr.head.sha` after acquiring `loupe-pr-<pr>` and checks out that SHA with `persist-credentials: false`, then passes `serialized-pr-lock: "true"` and `poll-interval-seconds: "15"`. A comment-triggered chat workflow starts from the default branch; `@loupe fix` fetches and checks out the PR head branch before the agent edits it.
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

# GitHub Action

`action.yml` is a composite action: it checks for a compatible preinstalled
Bun binary (`>= 1.4.0, < 2.0.0`) via `scripts/check-bun.sh` (skipping
`oven-sh/setup-bun` when already available on `PATH`, and falling back to
`oven-sh/setup-bun` otherwise), installs loupe's production
deps, and runs the reviewer against the PR. The install
(`scripts/install-deps.sh`) retries transient registry or cache failures up to
3 attempts (2s, then 5s backoff); the third attempt targets
`https://registry.npmjs.org` directly with a `::warning::` in case a configured
mirror is unreachable. Every attempt keeps `--frozen-lockfile --production`, so
lockfile integrity is always enforced. The default built-in `pi` harness runs
in-process and requires no CLI installation step. External CLI harnesses
(`claude`, `codex`) must be installed by the consuming workflow. For `whip`, CI
runs (`CI=true` or `GITHUB_ACTIONS=true`) always skip `PATH` lookup and download
the SHA-256-verified pinned `whip` release automatically (failing closed if
verification or download fails), so workflows do not need a separate `whip`
install step.

## Minimal workflow

```yaml
name: loupe
on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
    paths: ["**"]
permissions:
  contents: read # optional: set contents: write if you want GITHUB_TOKEN to auto-resolve fixed threads via GraphQL
  pull-requests: write # required to post the review
  checks: write # optional: "Loupe Review" check run with line annotations
jobs:
  review:
    if: github.event.pull_request.draft == false
    runs-on: ubuntu-latest
    continue-on-error: true # advisory: never block a PR
    steps:
      - uses: actions/checkout@v4
      - uses: context-labs/loupe@v0
        with:
          harness: pi # default
          model: moonshotai/kimi-k3.1-pro
          config: .loupe.json
        env:
          INFERENCE_API_KEY: ${{ secrets.INFERENCE_API_KEY }}
          # Required if .loupe.json ships a pi (or legacy whip) provider block
          # (fail closed on an unlisted host); set it to your provider's host.
          LOUPE_ALLOWED_PROVIDER_HOSTS: api.inference.net
```

See `examples/review.example.yml` for pi / claude / custom-prompt / config-driven
variants.

## Chat: `@loupe` in PR comments

Add a comment-triggered workflow with an unprivileged gate job that verifies
both (a) non-bot `admin`/`maintain`/`write` repository permission and (b) same-repo PR head (never
forks) **before** loading secrets or running Loupe:

```yaml
on:
  issue_comment: { types: [created] }
  pull_request_review_comment: { types: [created] }
permissions:
  contents: read
jobs:
  gate:
    if: >-
      ( github.event_name == 'pull_request_review_comment' ||
        (github.event_name == 'issue_comment' && github.event.issue.pull_request != null) ) &&
      github.event.comment.user.type != 'Bot' &&
      contains(github.event.comment.body, '@loupe')
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: read
    outputs:
      allowed: ${{ steps.authz.outputs.allowed }}
    steps:
      - id: authz
        uses: actions/github-script@f28e40c7f34bde8b3046d885e986cb6290c5673b # v7.1.0
        with:
          script: |
            const { owner, repo } = context.repo;
            const login = context.payload.comment?.user?.login;
            const pullNumber =
              context.payload.issue?.number ??
              context.payload.pull_request?.number;
            if (
              !login ||
              !pullNumber ||
              context.payload.comment?.user?.type?.toLowerCase() === "bot" ||
              /\[bot\]$/i.test(login) ||
              login.toLowerCase() === "github-actions"
            ) {
              core.setOutput("allowed", "false");
              return;
            }
            const { data: perm } =
              await github.rest.repos.getCollaboratorPermissionLevel({
                owner,
                repo,
                username: login,
              });
            if (!["admin", "maintain", "write"].includes(perm.permission)) {
              core.setOutput("allowed", "false");
              return;
            }
            const { data: pr } = await github.rest.pulls.get({
              owner,
              repo,
              pull_number: pullNumber,
            });
            const sameRepo =
              pr.head.repo?.full_name?.toLowerCase() ===
              `${owner}/${repo}`.toLowerCase();
            core.setOutput("allowed", sameRepo ? "true" : "false");
  chat:
    needs: gate
    if: needs.gate.outputs.allowed == 'true'
    runs-on: ubuntu-latest
    permissions:
      contents: write # required only if you use @loupe fix
      pull-requests: write
      checks: write # optional: "Loupe Review" check run with line annotations
    steps:
      - uses: actions/checkout@v4
        with:
          ref: ${{ github.event.repository.default_branch }}
          persist-credentials: false
      - uses: context-labs/loupe@v0
        with: { config: .loupe.json }
        env:
          INFERENCE_API_KEY: ${{ secrets.INFERENCE_API_KEY }}
          # Required if .loupe.json ships a pi (or legacy whip) provider block (fail closed).
          LOUPE_ALLOWED_PROVIDER_HOSTS: api.inference.net
```

> **Public repositories using OIDC (`id-token: write`):** do not grant
> `id-token: write` in an `issue_comment` workflow on a public repository. Keep
> the gate workflow unprivileged (`contents: read`, `pull-requests: read`),
> trigger it on `issue_comment` only, and hand off validated numeric IDs via
> artifact to a separate `workflow_run` runner workflow that requires
> `github.event.workflow_run.event == 'issue_comment'` and
> `github.event.workflow_run.head_branch == 'main'` (see this repo's
> `.github/workflows/loupe-chat.yml` and `.github/workflows/loupe-chat-run.yml`),
> with your OIDC trust policy pinned to `refs/heads/main`. Do **not** include
> `pull_request_review_comment` in a `workflow_run` artifact handoff: GitHub
> Actions executes `pull_request_review_comment` workflows from the PR merge
> ref (`refs/pull/N/merge`), not the default branch, so an unreviewed same-repo
> PR branch could modify the unprivileged gate workflow to forge the request
> artifact and replay an unrelated historical authorized `@loupe fix` inline
> review comment on a new commit. Restricting the handoff strictly to
> `issue_comment` with `head_branch == 'main'` ensures the artifact producer is
> always reviewed default-branch code (while avoiding direct `workflow_dispatch`
> on unreviewed branches). For chat (`@loupe <question>`) and `@loupe fix`,
> Loupe automatically routes shell-capable CLI harnesses (`whip`, `claude`,
> `codex`) through the shell-free in-process `pi` harness so untrusted PR
> comments cannot shell-read provider credentials.

Commands: `@loupe review` (re-review the whole PR), `@loupe review delta`
(incremental re-review of changes since the last Loupe review), `@loupe fix`
(top-level fixes all open Loupe findings in one commit; inside a review thread
fixes only that thread's finding), `@loupe fix blockers` (fix only open Loupe
blocker findings), `@loupe fix <what>` (make a specific change and push it to
the PR branch), `@loupe dismiss [reason]` (inside a Loupe review thread, record
a permanent dismissal and resolve it), `@loupe <question>` (answer grounded in
the diff and thread context), `@loupe help`. loupe auto-detects the comment
event and switches to chat mode; a comment without `@loupe` is ignored. As
defense in depth, loupe itself rejects bot commenters and verifies both
`admin`/`maintain`/`write` repository permission and that the PR head comes from the base repository
(`head.repo.full_name === base.repo.full_name`) before resolving credentials or
checking out PR head across `@loupe review`, `@loupe fix`, `@loupe dismiss`,
and `@loupe <question>`: fork PRs are refused regardless of whether the calling
workflow gated them.

`@loupe fix` needs the chat job to have `permissions: contents: write` (to push)
and only works on same-repo branches, not forks.

## Inputs

`harness`, `model`, `reasoning`, `verify-harness`, `verify-model`, `verify-reasoning`, `profile`,
`verify`, `full`, `prompt-file`, `config`, `reviewer` (runs only the named
reviewer from `config`; fails with an error listing available reviewers if it
matches none), `comment-scope` (optional slug isolating combined summaries,
incremental reviewer baselines, check runs, and stale-review dismissal across
concurrent workflows on the same PR; overrides `.loupe.json`), `dir`,
`convention-paths`, `credential-providers`, `ensemble`, `skills`, `timezone`,
`max-turns`, `verify-command`, `verify-command-globs`, `max-comments`, `cross-reviewer-dedup` (default
`true`), `streaming-publication` (default empty / `false`; overrides
`.loupe.json`, and when `true` publishes each reviewer as soon as it finishes
and updates the combined summary progressively), `patch-id-skip` (`off` | `shadow` | `on`; overrides `.loupe.json` `incremental.patchIdSkip`, defaults to `shadow`; workflow env `LOUPE_PATCH_ID_SKIP` takes highest precedence so `LOUPE_PATCH_ID_SKIP=off` always acts as an emergency kill switch even when `patch-id-skip: on` is set), `prompt-cache` (default
`true`), `cache-retention` (`none` | `short` | `long`; overrides top-level, per-reviewer, and per-leg `.loupe.json` settings, always forced to `none` when `prompt-cache` is `false`, and preserves workflow-level `env.LOUPE_CACHE_RETENTION` when omitted), `prompt-layout` (`legacy` default | `shared-prefix`; overrides per-reviewer and top-level `.loupe.json`, and preserves workflow-level `env.LOUPE_PROMPT_LAYOUT` when omitted), `prewarm-prefix` (`true` | `false`; requires `prompt-layout: shared-prefix`, defaults to `true` there and is ignored under `legacy`; overrides per-reviewer and top-level `.loupe.json`, and preserves workflow-level `env.LOUPE_PREWARM_PREFIX` when omitted), `prior-comments` (default `resolve`),
`serialized-pr-lock` (`true` | `false`, default `false`; enable ONLY when every Loupe review and chat job for the PR shares a single `cancel-in-progress: false` concurrency group so Loupe can safely flush completed reviewers' watermarks on supersession without racing the next run; note that GitHub Actions retains at most one pending job per concurrency group, so if a chat mention and push both queue behind a running job, re-comment or run `@loupe review` if the older pending job is evicted), `poll-interval-seconds` (non-negative integer, default `15`; conditional-GET ETag polling interval in seconds for proactive supersession and PR-closure detection; set to `0` to disable),
`github-token`. Each maps to a `LOUPE_*` env var (see below); config/prompt
paths resolve against `GITHUB_WORKSPACE` (the checkout), not the action's own
directory. Explicit Action inputs (`harness`, `dir`, `model`, `reasoning`,
`verify-harness`, `verify-model`, `verify-reasoning`, `profile`, `ensemble`,
`max-turns`, `max-comments`, `prior-comments`, `prompt-cache`, `patch-id-skip`, `prompt-layout`, `prewarm-prefix`) follow
**explicit Action input / `LOUPE_*` env -> per-reviewer `.loupe.json` ->
top-level `.loupe.json` -> built-in default**; `verify` is the intentional
exception where per-reviewer `verify` still wins over the Action input. Setting
an explicit `model` input without `ensemble` suppresses configured `ensemble`
panels. `verify-harness`, `verify-model`, and `verify-reasoning` override the
harness, model, and reasoning effort for the verification pass (cross-harness /
cross-model verification); when unset, verification uses the reviewer's
`harness`, `model`, and `reasoning`.

### Type-check ground truth (`verify-command`)

Opt-in. Set `verify-command` to your project's type-check (e.g. `bunx tsc
--noEmit`) and loupe launches it eagerly once per checkout (memoized across
reviewers). When verification is enabled (default), `verify-command` runs in
parallel with prep and primary LLM reviewers so clean runs pay `max(tsc, llm)`
instead of `tsc + llm`, and the verifier always receives the full compiler
ground truth before judging findings. If `verify-command` finishes with real
diagnostics on changed files or downstream callers, loupe runs a focused
single-leg diagnostic follow-up pass before verification so compiler errors are
never missed (with a fallback blocker concern if the follow-up pass fails on a
non-zero exit). When `verify: false`, loupe awaits `verify-command` before
primary review so the sole LLM pass receives compiler ground truth directly.
Your workflow must install the repo's
deps first (loupe does not), or the command skips silently. **Security:** this
is read only from the base-controlled action input / `LOUPE_VERIFY_COMMAND`,
never from a PR's `.loupe.json` (which is attacker-controlled on forks and
would otherwise be remote code execution in the runner). The command runs with
an explicit non-secret environment safelist (`VERIFY_ENV_SAFELIST` in
`packages/core/src/env.ts`: `PATH`, `HOME`, `GOMEMLIMIT`, `NODE_OPTIONS`,
toolchain/XDG/proxy vars). Loupe strips workflow secrets, `GITHUB_TOKEN`,
`GITHUB_ENV`, and OIDC request tokens.

The command is gated per reviewer: a reviewer only awaits `verify-command` when
at least one of its scoped changed files matches TS/JS extensions (`.ts`, `.tsx`,
`.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`), `tsconfig*.json`, or
`package.json`. Reviewers scoped only to non-matching files (such as docs or SQL
migrations) skip `verify-command` and start immediately. Override the default
file globs with the `verify-command-globs` input or comma-separated `LOUPE_VERIFY_COMMAND_GLOBS` (omitting `with.verify-command-globs` preserves workflow-level `env.LOUPE_VERIFY_COMMAND_GLOBS`; e.g.
`**/*.sql,**/*.ts`). A reviewer can also opt out entirely with `"verifyCommand": false`
in `.loupe.json` (boolean only; the command string never comes from repo config).

The command is capped at 3 minutes by default. A large monorepo whose cold
type-check runs longer needs `LOUPE_TYPE_CHECK_TIMEOUT_MS` raised (ms), or the
command is killed and the review proceeds without type-check context.

When `@loupe fix` runs in the chat workflow with `verify-command` set and at
least one edited file matches `verify-command-globs`, the command also gates
committing and pushing the fix (fixes that touch no matching file skip it, as
do fixes whose target findings all come from reviewers with
`verifyCommand: false`): on failure, loupe runs one
automatic repair pass and re-checks `verify-command`; if verification still
fails, loupe rolls the checkout back cleanly without committing or pushing,
posts the verification output plus a collapsible diff patch, and exits nonzero.

## Env vars

The entrypoint reads only these (parsed in `packages/action/src/config.ts`):
`GITHUB_TOKEN`, `GITHUB_REPOSITORY`, `GITHUB_EVENT_PATH`, `GITHUB_WORKSPACE`,
`LOUPE_PR_NUMBER`, `LOUPE_HARNESS`, `LOUPE_MODEL`, `LOUPE_REASONING`,
`LOUPE_VERIFY_HARNESS`, `LOUPE_VERIFY_MODEL`, `LOUPE_VERIFY_REASONING`,
`LOUPE_VERIFY_MAX_TURNS` (positive integer verification turn cap; overrides `.loupe.json` `verifyMaxTurns`, defaults to `6` capped by `maxTurns` when unset),
`LOUPE_VERIFY_ROUTING` (`default` | `cross-family-non-blockers`; defaults to `default`),
`LOUPE_SKIP_UNANIMOUS_VERIFY_FOR_NON_BLOCKERS` (`true` | `false`; defaults to `false`),
`LOUPE_REPAIR_MODEL` (optional cheaper model ID for JSON syntax repair calls),
`LOUPE_PROMPT_FILE`,
`LOUPE_CONFIG`, `LOUPE_REVIEWER`, `LOUPE_COMMENT_SCOPE` (optional scope slug matching `^[A-Za-z0-9._-]+$`, excluding `"combined"` and `"stale"`, isolating summaries, baselines, check runs, and stale-review dismissal across concurrent workflows on the same PR), `LOUPE_DIR`, `LOUPE_CONVENTION_PATHS`,
`LOUPE_CREDENTIAL_PROVIDERS`, `LOUPE_INFISICAL_ENV`,
`LOUPE_INFISICAL_PROJECT_ID`, `LOUPE_PROFILE`, `LOUPE_VERIFY`, `LOUPE_FULL`,
`LOUPE_ENSEMBLE`, `LOUPE_SKILLS`, `LOUPE_TIMEZONE`, `LOUPE_MAX_TURNS`,
`LOUPE_COMPACTION_MAX_TOKENS` (positive integer discretionary `pi` compaction trigger threshold; overrides per-leg, per-reviewer, top-level, and `pi.modelOverrides` / `whip.modelOverrides` settings, default `64000`),
`LOUPE_MAX_COMMENTS`, `LOUPE_PRIOR_COMMENTS`, `LOUPE_CROSS_REVIEWER_DEDUP`,
`LOUPE_STREAMING_PUBLICATION` (empty / default `false` falls back to
`.loupe.json` or `false`; `true` enables streaming publication),
`LOUPE_PROMPT_CACHE`, `LOUPE_CACHE_RETENTION` (`none` | `short` | `long`; forced to `none` when `prompt-cache` is `false`), `LOUPE_PROMPT_LAYOUT` (`legacy` | `shared-prefix`), `LOUPE_PREWARM_PREFIX` (`true` | `false`), `LOUPE_PREWARM_WAIT_TIMEOUT_MS` (non-negative integer ms; default `25000`, `0` skips waiting), `LOUPE_SERIALIZED_PR_LOCK` (`true` | `false`, default `false`), `LOUPE_POLL_INTERVAL_SECONDS` (non-negative integer seconds, default `15`; `0` disables proactive ETag polling),
`LOUPE_PATCH_ID_SKIP` (`off` | `shadow` | `on`; workflow env override and emergency kill switch taking precedence over `patch-id-skip` / `LOUPE_PATCH_ID_SKIP_INPUT` and `.loupe.json`),
`LOUPE_PATCH_ID_SKIP_INPUT` (internal bridge for the `patch-id-skip` Action input so `LOUPE_PATCH_ID_SKIP=off` always wins),
`LOUPE_ALLOWED_PROVIDER_HOSTS` (`pi`/`whip` provider-host allow-list; see [credentials.md](credentials.md)),
`LOUPE_HARNESS_TIMEOUT_MS` (hard wall-clock cap per harness run in ms, covering both CLI subprocesses and in-process `pi` runs; default 15 minutes),
`LOUPE_HARNESS_IDLE_TIMEOUT_MS` (continuous-silence cap in ms; default 5 minutes. For `whip`, reset on any stdout/stderr output, paused while any `subagent` tool call is active, and re-armed with a fresh window once the last `subagent` finishes; for in-process `pi`, reset on any agent event such as text/thinking deltas or tool start/end. Raise for legitimate long-silent model turns),
`LOUPE_PI_MAX_TURN_THINKING_CHARS` (per-attempt continuous thinking character cap for in-process `pi`; default `60000`, set to `0` to disable),
`LOUPE_PI_MAX_TURN_THINKING_MS` (per-attempt continuous thinking duration cap in ms for in-process `pi`; default `90000`, set to `0` to disable),
`LOUPE_VERIFY_COMMAND` (base-controlled command for type-check ground truth),
`LOUPE_VERIFY_COMMAND_GLOBS` (comma-separated globs gating which reviewers run `verify-command`; defaults to TS/JS files, `tsconfig*.json`, and `package.json`),
`LOUPE_TYPE_CHECK_TIMEOUT_MS` (timeout for `verify-command` in ms; default 3 minutes),
`LOUPE_PINNED_WHIP_ONLY` (trimmed, case-insensitive `1` or `true` skips `PATH` probing for `whip` and requires the SHA-256-verified pinned release; always enforced in CI when `CI=true` or `GITHUB_ACTIONS=true`).
Comment/chat mode is auto-detected from `GITHUB_EVENT_NAME` (`issue_comment` /
`pull_request_review_comment`), which the runner sets. Under `workflow_run` or
`workflow_dispatch` only, a gated runner workflow may pass `LOUPE_EVENT_NAME`
(`issue_comment` | `pull_request_review_comment`) and `LOUPE_EVENT_PATH` to
supply a verified comment payload (ignored on all other triggers, so
`pull_request_target` can never be overridden). Public `workflow_run` artifact
handoffs must restrict triggers to `issue_comment` with `head_branch == 'main'`
so an unreviewed PR merge ref cannot forge the handoff artifact; keep
`pull_request_review_comment` for trusted single-workflow setups (or runners
with a trusted binding to the originating comment).

## Review traces in the step summary

After every reviewer finishes, loupe appends a bounded Markdown **review trace**
to the Actions step summary (`GITHUB_STEP_SUMMARY`). When more than one reviewer
ran, the trace starts with an overview table
(`Reviewer | Status | Harness | Model | Inspections`). By default the summary
contains compact summary-only metadata (status, harness, model, phase and
inspection counts, and usage telemetry); raw reasoning, tool args/results,
reply text, and raw error payloads are omitted from `GITHUB_STEP_SUMMARY`. It
is automatic (the action
already sets `GITHUB_STEP_SUMMARY`), offline (no model calls), and writes
nothing into the repo. For local verification, set
`GITHUB_STEP_SUMMARY=/tmp/loupe-summary.md`. See [Review traces](review-traces.md).

## Recommended posture

- **Event.** Use `pull_request`. Fork PRs get a read-only token and no secrets.
  Loupe refuses `pull_request_target` because it exposes base-repo secrets to
  attacker PR-head content.
- **Advisory.** Set `continue-on-error: true` and keep the review check optional
  so findings remain advisory.
- **Cadence:** `ready_for_review` + skip drafts + `concurrency: cancel-in-progress`
  so drafts are ignored and rapid pushes collapse to the latest commit.
- **Reconciliation:** by default (`priorComments: "resolve"`), loupe reconciles
  each reviewer's prior threads statefully, keeping still-unfixed open
  discussions intact and resolving fixed threads instead of accumulating
  duplicates (`delete` remains opt-in).
## Check run

With `checks: write`, each review run publishes a native **Loupe Review** check
run on the reviewed head with up to 50 line annotations (including findings
ranked out by `max-comments` and findings GitHub rejected as inline comments).
It is optional and fail-open: without the permission (or on fork PRs) loupe
logs one line and continues. With the `reviewer` input the check is named
`Loupe Review (<reviewer>)`, so per-reviewer jobs do not overwrite each other.

| Run result | Conclusion |
| --- | --- |
| any blocker or `REQUEST_CHANGES` | `action_required` |
| a reviewer failed or the summary failed to post | `neutral` |
| coverage degraded (failed/invalid verification, diff-only fallback, dropped/fallback legs, malformed/salvaged output, or unavailable incremental history) | `neutral` |
| nothing to review (all skipped, empty scope, no delta) | `neutral` |
| otherwise | `success` |

When coverage is degraded without blockers, the check run concludes `neutral`
with title `Review degraded` (plus any warning/nit counts) and a
`**Coverage degraded:**` line in the summary. Once PR metadata is resolved and
at least one reviewer is scheduled to run, the Action creates an `in_progress`
**Loupe Review** check run via `createInProgressCheckRun` (fail-open if
`checks: write` is absent) and passes its `checkRunId` to
`publishReviewCheckRun` so the same check run finalizes in place on completion.
All-skipped runs (title rules, empty scope, or unmatched `whenChanged`) publish
the completed check run directly without starting an `in_progress` run. On
`SIGINT` or `SIGTERM`, the Action aborts active reviewers immediately (`llmController`), drains any in-flight GitHub publish and awaits best-effort
`cancelled` check-run finalization under a 5.5-second cap (`writeController`), and exits with code
`130` (`SIGINT`) or `143` (`SIGTERM`). If the proactive ETag PR watcher detects a confirmed head move or PR close/merge, active LLM calls abort immediately, any in-flight write drains under a 25-second cap (flushing completed reviewers' watermarks once when `serialized-pr-lock: true` and the PR is still open), the owned check run concludes `cancelled`, and the Action exits `0` with `status=superseded` or `status=pr-closed` and `verdict=skipped`. If an uncaught error, abort, or mid-run
PR close/merge/head move prevents normal publication after an `in_progress` run
was created, a fail-open `finally` fallback closes that check run out of
`in_progress` (`cancelled` on abort, termination signal, or PR state change;
`failure` on uncaught crash) so no PR is left with a dangling pending check.

Counts include blockers the combined summary carries from earlier runs (for
example an unanchored blocker preserved across a delta review) and anything a
failed reviewer already published, such as a submitted `REQUEST_CHANGES`.

A reported `neutral` check passes branch protection and `action_required`
blocks merge. Caveat for required checks: when no check run is reported at all
(missing `checks: write`, a GitHub API error, the PR closed or its head moved
before publication, or the job failed during setup before loupe ran), a
required `Loupe Review` check stays pending and blocks merge. Only mark it
required when every PR job has `checks: write`. See
[GitHub objects](how-it-works/github-objects.md#check-run).

## Branching on failure

The action exposes a `status` output so a workflow can detect a failed review
even while `continue-on-error: true` keeps it advisory. Give the step an id and
read `steps.<id>.outputs.status`:

```yaml
- id: loupe-run
  uses: context-labs/loupe@v0
  continue-on-error: true
  with:
    github-token: ${{ secrets.GITHUB_TOKEN }}
- if: steps.loupe-run.outputs.status == 'quota'
  run: |
    echo "loupe hit a billing/quota limit. Ping #billing."
    # e.g. send a Slack alert or open a tracking issue
- if: steps.loupe-run.outputs.status == 'rate-limit'
  run: echo "loupe was throttled; consider requeuing with backoff"
```

`status` is one of `ok | degraded | quota | rate-limit | superseded | pr-closed | failed`:

- `ok`: review completed cleanly and was posted.
- `degraded`: every reviewer completed and posted, but coverage was degraded (failed or invalid verification, diff-only fallback, dropped/fallback ensemble legs, malformed/salvaged output, or unavailable incremental history). The job still exits 0 while the Check Run concludes `neutral` (unless blockers trigger `action_required`).
- `quota`: the provider rejected the call for a permanent billing or account quota reason (HTTP 402, payment required, insufficient balance, `insufficient_quota`, account billing limit). Per-minute/per-second transient quota messages (RPM/TPM/QPM/QPS) classify as `rate-limit`, not `quota`. The one-shot fallback is **not** retried for this kind, so it costs one call per reviewer, not two.
- `rate-limit`: the provider throttled the call (HTTP 429, rate limit exceeded, or transient per-minute/per-second RPM/TPM/QPM/QPS quota limits). Also not retried via the mode-switch fallback.
- `superseded`: the proactive ETag PR watcher confirmed the PR head moved to a newer commit while the review was running; active LLM calls aborted early, the owned check run concluded `cancelled`, `verdict` is `skipped`, and the job exits `0`.
- `pr-closed`: the proactive ETag PR watcher detected the PR was closed or merged while the review was running; active LLM calls aborted early with zero summary writes, the owned check run concluded `cancelled`, `verdict` is `skipped`, and the job exits `0`.
- `failed`: any other failure (harness crash, wall-clock or idle timeout, transient error, or `SIGINT`/`SIGTERM` cancellation). The agentic-to-one-shot fallback still runs for unclassified errors.

Four more outputs describe what the review found, on every exit path once the
loupe entrypoint starts (PR review, `@loupe review`, other chat commands, and
loupe setup errors). A failure in an earlier composite step (`setup-bun` or the
dependency install) happens before loupe runs, so `status` and these outputs
are empty; treat an empty `status` as a failed run:

| Output | Values |
| --- | --- |
| `verdict` | `clean \| nits \| warnings \| changes_requested \| skipped \| degraded \| failed` |
| `blockers` | active blocker count, e.g. `"0"` |
| `warnings` | active warning count |
| `nits` | active nit count |

`verdict` precedence: `changes_requested` (any blocker or `REQUEST_CHANGES`) >
`failed` (a reviewer or the summary post failed) > `degraded` (coverage was
degraded without blockers) > `skipped` (nothing reviewed, or a non-review chat
command) > `warnings` > `nits` > `clean`.
Counts sum inline, overflow, PR-level concern, and 422-demoted findings across
published reviewers exactly once; a blocker signalled only by
`REQUEST_CHANGES` counts as one (an in-place severity upgrade of another
reviewer's finding counts once, not twice). Blockers, warnings, and nits the
combined summary carries from earlier runs (including for reviewers skipped as
`head-moved` whose prior summary section was preserved) and findings a failed
reviewer already published are included. New findings withheld because the PR
merged, closed, or moved are not counted, and Check Run publication remains
suppressed whenever any reviewer outcome is stale or withheld.

```yaml
- if: steps.loupe-run.outputs.verdict == 'changes_requested'
  run: echo "loupe found ${{ steps.loupe-run.outputs.blockers }} blocker(s)"
```

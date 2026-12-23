# Guide

## What loupe does

1. Fetches a PR's changed files (with patches) and the repo's convention docs.
2. Filters the files to each reviewer's scope (subdir + globs).
3. Builds a system prompt (reviewer guidance + reasoning + tool directive +
   JSON output contract) and a user prompt (PR metadata + conventions + diff).
4. Runs a harness (the built-in in-process `pi` loop or an agent CLI) to produce findings as JSON.
5. Validates each finding's `path:line` against the diff — off-diff findings
   degrade to summary notes so a bad line never rejects the review.
6. Posts inline findings in a PR review (`COMMENT` reviews use an empty body;
   `REQUEST_CHANGES` reviews carry a Loupe review provenance HTML marker for
   stale-review dismissal) and creates or updates one persistent summary issue
   comment per reviewer. Inline blockers produce a `REQUEST_CHANGES` verdict;
   other inline reviews use `COMMENT`. Never `APPROVE`.

## Install

```bash
bun install
```

Requires [Bun](https://bun.sh) 1.5.0. The default built-in `pi` harness runs in-process with no external CLI install; `claude` and `codex` must be installed on `PATH`. When opting in to `--harness whip` (`harness: "whip"`), locally (non-CI) [whip](https://github.com/context-labs/whip) prefers a genuine `whip` binary on `PATH` (probed with a stripped non-secret env) and falls back to the SHA-256-verified pinned release. Set `LOUPE_PINNED_WHIP_ONLY=1` or `LOUPE_PINNED_WHIP_ONLY=true` (trimmed, case-insensitive) to skip `PATH` probing and require the pinned release locally (this is always enforced in CI when `CI=true` or `GITHUB_ACTIONS=true`).

## Run a review locally

Agentic `review <pr>` verifies `--workdir` (default: current working directory) fail-closed before resolving or invoking a harness: it must be a git checkout of the target repository at the exact PR head SHA. To review purely from the GitHub diff without a matching local checkout, pass `--no-agentic` (or use a `--config` where every reviewer sets `agentic: false`).

```bash
# prerequisite for agentic review: check out the PR head SHA first
gh pr checkout 123 # or: git fetch origin <head-ref> && git checkout <head-sha>

# defaults: pi harness, model precedence (flag/input -> config model -> pi.defaultModel -> pi.models[0] -> moonshotai/kimi-k3.1-pro; legacy whip.* alias also supported), harness-default reasoning effort, agentic
bun run packages/action/src/cli.ts review owner/repo#123

# PR URL also works
bun run packages/action/src/cli.ts review https://github.com/owner/repo/pull/123

# diff-only review without a local checkout
bun run packages/action/src/cli.ts review owner/repo#123 --no-agentic --dry-run
```

Always start with `--dry-run` (computes and prints the review without posting):

```bash
LOG_LEVEL=debug bun run packages/action/src/cli.ts review owner/repo#123 --dry-run
```

## Shift-left local review (no GitHub required)

Review your branch, staged changes, or uncommitted edits before opening a PR using the full review pipeline (conventions, call sites, formal specs, verification, and `.loupe.json` reviewers):

```bash
# Review current branch against auto-detected base (origin/development, origin/main, development, main, HEAD~1)
bun run packages/action/src/cli.ts local

# Review only staged changes and fail CI/pre-commit on warnings or blockers
bun run packages/action/src/cli.ts local --staged --fail-on warning

# Review uncommitted edits against a specific base or directory, outputting JSON
bun run packages/action/src/cli.ts local --uncommitted --format json
bun run packages/action/src/cli.ts local --base origin/main --config .loupe.json --reviewer code --verify-command "bun run check"
```

Key `local` flags: `--base <ref>`, `--staged`, `--uncommitted`, `-w, --workdir <dir>`, `--config <path>` (auto-detects `.loupe.json` then `.loupe/config.json`; auto-discovered configs enforce `LOUPE_ALLOWED_PROVIDER_HOSTS` / `--allowed-provider-hosts` fail-closed for `pi`/`whip` provider blocks), `--allowed-provider-hosts <hosts>`, `--reviewer <name>`, `-d, --dir <dirs>`, `-H, --harness <name>`, `-m, --model <name>`, `-r, --reasoning <level>`, `--profile <name>`, `--verify-command <cmd>`, `--no-verify`, `--cache-retention <none|short|long>`, `--prompt-layout <legacy|shared-prefix>`, `--prewarm-prefix`, `--no-prewarm-prefix`, `--no-agentic`, `--format <text|json>`, `--fail-on <blocker|warning|nit>`, `-p, --providers <spec>`, `--infisical-env`, `--infisical-project`.

## Inspect PR threads

Fetch structured Loupe review threads from an open or closed pull request without scraping raw comments:

```bash
# List all Loupe threads on a PR
bun run packages/action/src/cli.ts threads owner/repo#123

# Filter to unresolved threads from one reviewer as JSON
bun run packages/action/src/cli.ts threads owner/repo#123 --unresolved-only --reviewer code --format json
```

Flags: `--unresolved-only`, `--reviewer <name>`, `--format <text|json>` (default `text`), `-t, --token <token>`.

## Measure review outcomes (`scorecard`)

Harvest recent pull requests and Loupe review threads to measure per-reviewer and per-severity precision (with a collapsible Mermaid `xychart-beta` precision chart in Markdown output), detect 7-day escaped-bug candidates, export replay eval datasets, distill human pushbacks into a `precedentsFile`, and identify recurring fixed-bug classes ready to graduate into deterministic lint/Semgrep/CI checks:

```bash
# Markdown precision scorecard over the 50 most recently updated PRs
bun run packages/action/src/cli.ts scorecard owner/repo

# Machine-readable JSON filtered to one reviewer across 100 PRs
bun run packages/action/src/cli.ts scorecard owner/repo --limit 100 --reviewer code --format json

# Export a labeled JSONL replay dataset, precedents file, and deterministic rule graduation proposals
bun run packages/action/src/cli.ts scorecard owner/repo \
  --export-dataset eval-dataset.jsonl \
  --export-precedents .loupe/precedents.md \
  --export-rules .loupe/rule-candidates.md
```

Flags: `--limit <n>` (default `50`), `--format <md|json>` (default `md`), `--reviewer <name>`, `--export-dataset <path>`, `--export-precedents <path>`, `--export-rules <path>`, `-t, --token <token>`.

Review and curate the generated Markdown from `--export-precedents`, commit it alongside `.loupe.json`, and point `precedentsFile` at it so future reviews inherit accepted team patterns for matching paths.

## Closed-loop replay evaluation (`eval`)

Measure prompt, model, or verifier changes against real historical labeled outcomes exported by `scorecard --export-dataset`:

```bash
# Replay 10 historical PRs in isolated temporary git worktrees and save a JSON baseline
bun run packages/action/src/cli.ts eval eval-dataset.jsonl \
  --repo-dir . \
  --config .loupe.json \
  --limit 10 \
  --out baseline.json

# Compare a candidate model/prompt against baseline and fail CI on regression
# (>2pp recall drop, >2pp FP rise, more failed cases, all replays failing, or unavailable recall/FP metrics)
bun run packages/action/src/cli.ts eval eval-dataset.jsonl \
  --repo-dir . \
  --config .loupe.json \
  --model moonshotai/kimi-k3.1-pro \
  --baseline baseline.json \
  --fail-on-regression

# Score offline saved predictions JSONL deterministically without invoking a model or git
bun run packages/action/src/cli.ts eval eval-dataset.jsonl --predictions predictions.jsonl
```

Flags: `--predictions <path>`, `--baseline <path>`, `--repo-dir <dir>`, `--limit <n>`, `--concurrency <n>`, `-H, --harness <name>` (defaults to confined `pi`; unconfined harnesses `whip`, `claude`, and `codex` are refused unless `--allow-unconfined-harness` is passed), `--allow-unconfined-harness`, `-m, --model <name>`, `-r, --reasoning <level>`, `--verify-model <name>`, `--verify-reasoning <level>`, `--config <path>` (configs resolving inside `--repo-dir`, `cwd`, or their enclosing Git checkout roots enforce `LOUPE_ALLOWED_PROVIDER_HOSTS` / `--allowed-provider-hosts` fail-closed for `pi`/`whip` provider blocks, and fail closed if Git checkout root discovery errors), `--allowed-provider-hosts <hosts>`, `--reviewer <name>`, `--profile <name>`, `--no-verify`, `--no-agentic`, `--max-turns <n>`, `--label <name>`, `--format <md|json>`, `--out <path>`, `--fail-on-regression`. `cacheRetention` (`none` | `short` | `long`) configured in `.loupe.json` (top-level or per reviewer) also applies to replayed eval runs.

## Verified auto-fix (`fix`)

Generate a minimal patch for Loupe findings inside an isolated detached git worktree. `--verify-command` is optional: when supplied, `--apply` writes the patch to `--workdir` only after the command exits 0 and leaves the isolated worktree diff unmodified; when omitted, `--apply` writes the generated patch directly without running a verification command (pass `--verify-command` whenever using `--apply` so only verified patches modify your checkout):

```bash
# Dry-run verified fix from `loupe local --format json` output
bun run packages/action/src/cli.ts local --format json > findings.json
bun run packages/action/src/cli.ts fix --findings findings.json --verify-command "bun test"

# Apply verified fixes directly for unresolved Loupe threads on a PR.
# Prerequisite: check out the exact PR head SHA first (a default branch or GitHub merge ref is rejected).
gh pr checkout 123 # or: git fetch origin <head-ref> && git checkout <head-sha>
bun run packages/action/src/cli.ts fix owner/repo#123 --verify-command "bun run check" --apply
```

Flags: `--findings <path>`, `-w, --workdir <dir>`, `--verify-command <cmd>`, `--apply`, `--reviewer <name>`, `--severity <blocker|warning|nit>`, `--config <path>` (auto-detects `.loupe.json` then `.loupe/config.json`; auto-discovered configs and any `--config` path inside a `loupe fix <pr>` checkout enforce `LOUPE_ALLOWED_PROVIDER_HOSTS` / `--allowed-provider-hosts` fail-closed for `pi`/`whip` provider blocks), `--allowed-provider-hosts <hosts>`, `-H, --harness <name>`, `-m, --model <name>`, `-r, --reasoning <level>`, `--cache-retention <none|short|long>`, `--max-turns <n>` (default `20`), `--timeout-ms <n>`, `--format <text|json>`, `-p, --providers <spec>`, `-t, --token <token>`.

## Native coding-agent MCP server (`mcp`)

Run Loupe as a stdio JSON-RPC 2.0 MCP server so Claude Code, Codex, and Antigravity can invoke Loupe natively mid-session:

```bash
bun --no-env-file run packages/action/src/cli.ts mcp -w /path/to/repo
```

Pass `--no-env-file` (and explicit `-w, --workdir`) when launching against untrusted repositories so Bun does not auto-load `.env` files from the repository directory (which could otherwise supply `LOUPE_VERIFY_COMMAND`, `LOUPE_MCP_WORKDIR`, `LOUPE_MCP_ALLOWED_REPOS`, or `LOUPE_ALLOWED_PROVIDER_HOSTS`).

Security boundaries for `mcp` are operator-controlled at server startup only:

- `-w, --workdir <dir>` (or `LOUPE_MCP_WORKDIR`, defaults to `cwd`): binds `loupe_review_local` and `loupe_hotspots` to a trusted workspace root. Caller-supplied `workdir` and `config` paths escaping this root (including `..`, absolute `config` paths, and symlinks through `.loupe.json`, `.loupe/config.json`, or `.loupe/`) are rejected.
- `--allowed-repos <repos>` (or `LOUPE_MCP_ALLOWED_REPOS`): comma-separated GitHub `owner/repo` allow-list for `loupe_list_threads` and `loupe_scorecard`. When omitted, `loupe mcp` binds automatically to the startup workspace's GitHub `origin` git remote (`-w`/`LOUPE_MCP_WORKDIR` or `cwd`) and rejects requests for any other repository before resolving a GitHub token or calling Octokit (failing closed when started outside a GitHub git checkout). Fork checkouts targeting an upstream repository, custom SSH host aliases (e.g. `git@github.com-work:`), and `git://` remotes must pass `--allowed-repos` explicitly.
- `--allowed-provider-hosts <hosts>` (or `LOUPE_ALLOWED_PROVIDER_HOSTS`): comma-separated allow-list required before `loupe_review_local` accepts any `.loupe.json` or `.loupe/config.json` `pi` (or legacy `whip`) provider block (unset/empty fails closed; embedded URL credentials, private/local addresses, and infrastructure or workstation secret `apiKeyEnv` names are rejected across `provider` and `providers[]`).
- `--verify-command <cmd>` (or `LOUPE_VERIFY_COMMAND`): attaches a fixed type-check or lint command as ground truth for `loupe_review_local`. The default TS/JS/tsconfig/package.json file gate still applies, so the command is skipped when no scoped file matches; set a reviewer's `verifyCommand` to `false` in `.loupe.json` to opt out (see the [`verifyCommand` field](./configuration.md#reviewer-fields)). Verification commands are never accepted as MCP tool arguments.

Exposed tools:

- `loupe_review_local`: run a shift-left local review and return structured findings and verdict (`approve`, `comment`, `request_changes`, `incomplete` on partial multi-reviewer failure without blockers, or `skipped` with empty `filesReviewed` when zero configured reviewers match or when an explicitly named `reviewer` does not match any changed files). Auto-discovers `.loupe.json` then `.loupe/config.json` when `config` is omitted; when `reviewer` is omitted and a config file is loaded, matches reviewer scopes before lazily loading prompt files and runs matching reviewers concurrently with cross-reviewer deduplication and abort-signal propagation. In multi-reviewer mode, each merged finding/concern carries `reviewer` and the response includes a `reviewers` array with `{ name, ok, summary, inlineCount, overflowCount, droppedCount, requestedChanges, diagnostics }` on success or `{ name, ok: false, error }` on failure. Accepts optional `cacheRetention` (`none` | `short` | `long`, overriding config and per-leg settings).
- `loupe_list_threads`: list Loupe review threads on a GitHub PR. Returns safe metadata only by default (`threadId`, `rootCommentId`, `reviewer`, `severity`, `path`, `line`, `isResolved`, `resolvedBy`, `isOutdated`, `commentsTruncated`, `url`, `sha`, `fingerprint`, `replyCount`, `replyAuthors`), omitting `title`, `body`, and `replies[].body` so untrusted PR comment text does not enter the agent context by default. Pass `includeUntrustedContent: true` (or the deprecated alias `includeReplies: true`) to opt in to `title`, `body`, and `replies` (with `authorAssociation`), explicitly framed as untrusted data with fence tags and an untrusted-data warning.
- `loupe_scorecard`: harvest recent PR review outcomes and compute a precision scorecard.
- `loupe_hotspots`: compute git churn, fix, and revert risk hotspots for changed or specified files.

## GitHub token

Resolved in order: `--token` -> `GITHUB_TOKEN` -> `GH_TOKEN` -> `gh auth token`. Needs
`pull-requests: write` to post. When using `GITHUB_TOKEN`, granting optional
`contents: write` also lets GitHub's GraphQL `resolveReviewThread` mutation
auto-resolve fixed threads under the default `priorComments: "resolve"`
(otherwise Loupe posts `Verified fixed` or clearance replies on open threads).
In the Action, `checks: write` is optional and enables the fail-open Loupe Review
check run.

## CLI flags

| Flag                                     | Default                                         | Purpose                                                                                         |
| ---------------------------------------- | ----------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `-H, --harness <name>`                   | `pi`                                            | Harness: `pi` (in-process, no CLI install), `whip`, `claude`, `codex`. Overrides top-level, per-reviewer, per-leg `ensemble[].harness`, and any configured `verifyHarness` in `.loupe.json` (leaving an unset `verifyHarness` automatic). |
| `-m, --model <name>`                     | `pi.defaultModel` -> `pi.models[0]` -> `moonshotai/kimi-k3.1-pro` | Model id passed to the harness (overrides top-level/reviewer `model` in `.loupe.json`; legacy `whip.*` alias also supported; with `pi`, supports `provider:model` or `provider/model`). |
| `-r, --reasoning <level>`                | harness default                                 | `low` \| `medium` \| `high`, passed to the harness natively.                                    |
| `--prior-comments <policy>`              | `resolve`                                       | Prior inline comments on re-review: `resolve` \| `delete` \| `keep`.                            |
| `--max-turns <n>`                        | `20` agentic (`10` headless)                    | Cap on the agentic tool loop (default `20` for `whip`/`pi` and `fix`; `10` headless safety cap). |
| `--max-comments <n>`                     | `10`                                            | Max inline comments per review; extras are ranked by severity into a collapsed summary section. |
| `--no-agentic`                           | (agentic on)                                    | Review one-shot from the diff, no tool use.                                                     |
| `--profile <name>`                       | `chill`                                         | Noise: `quiet` \| `chill` \| `assertive`.                                                       |
| `--no-verify`                            | (verify on)                                     | Skip the verification pass.                                                                     |
| `--no-prompt-cache`                      | (cache on)                                      | Don't send a prompt-cache key and force `cacheRetention: "none"` (for models that reject `prompt_cache_key` or cache control). |
| `--cache-retention <tier>`               | harness default                                 | Prompt cache retention policy: `none` \| `short` \| `long` (overrides top-level, per-reviewer, and per-leg config; forced to `none` when `--no-prompt-cache` or `promptCache: false` applies). |
| `--prompt-layout <layout>`               | `legacy`                                        | Prompt layout: `legacy` (default) \| `shared-prefix` (places PR-shared context ahead of reviewer/shard instructions and shares cache keys across concurrent reviewers and shards). |
| `--prewarm-prefix` / `--no-prewarm-prefix` | `true` for `shared-prefix`, `false` for `legacy` | Enable or disable the non-fatal prefix warm-up call before parallel fan-out when 2+ sessions share a prompt prefix (requires `--prompt-layout shared-prefix`; ignored under `legacy`). |
| `--timezone <tz>`                        | `UTC`                                           | Timezone label for the review environment line (e.g. `PST`).                                    |
| `--ensemble <models>`                    | —                                               | Run several models; keep findings a majority agree on.                                          |
| `--full`                                 | off                                             | Whole-PR review instead of the incremental delta.                                               |
| `-d, --dir <dirs>`                       | -                                               | Restrict to one or more directories, comma-separated (e.g. `packages/api,services/worker`). Marks the run scope-filtered, so empty scopes do not scope-clear prior threads or state and stale `REQUEST_CHANGES` reviews are not dismissed. |
| `--config <path>`                        | -                                               | `.loupe.json` reviewer profiles; runs each match. Full unfiltered multi-reviewer runs perform one aggregate stale `REQUEST_CHANGES` dismissal pass once all reviewers finish. |
| `--reviewer <name>`                      | -                                               | Run only one named reviewer from `--config`; fails with an error listing available reviewers if the name does not match. Filtering down a multi-reviewer config skips stale `REQUEST_CHANGES` dismissal (selecting the only configured reviewer still counts as unfiltered). |
| `--prompt-file <path>`                   | -                                               | Custom reviewer guidance (single-reviewer mode). In-repo paths follow the same policy-isolation fencing rules as `promptFile` in [docs/configuration.md](configuration.md) (fenced as untrusted PR context when modified by the PR or when base-branch provenance cannot be verified, such as in `--no-agentic` runs); explicit files outside a usable repo checkout stay trusted. |
| `-c, --conventions <paths>`              | `CLAUDE.md,AGENTS.md,.loupe.md,CONTRIBUTING.md` | Repo docs to enforce.                                                                           |
| `-p, --providers <spec>`                 | `env,dotenv`                                    | Credential provider chain.                                                                      |
| `-w, --workdir <dir>`                    | cwd                                             | Repo checkout the harness may explore. Agentic `review <pr>` fails closed unless this directory is a git checkout of the target repo at the exact PR head SHA (`--no-agentic`, or a config where all reviewers have `agentic: false`, skips the checkout requirement and runs diff-only). |
| `--dry-run`                              | off                                             | Compute + print, do not post.                                                                   |
| `-t, --token <token>`                    | —                                               | GitHub token override.                                                                          |
| `--infisical-env`, `--infisical-project` | —                                               | Infisical provider options.                                                                     |

## Logging

`LOG_LEVEL` = `debug` \| `info` (default) \| `warn` \| `error`. Pretty locally,
JSON under `CI=true`. Set `OTEL_EXPORTER_OTLP_ENDPOINT` to also export logs to an
OTLP collector. During a run you see live `thinking` and `streaming reply`
progress, plus `tool call` lines in agentic mode.

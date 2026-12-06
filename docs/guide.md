# Guide

## What loupe does

1. Fetches a PR's changed files (with patches) and the repo's convention docs.
2. Filters the files to each reviewer's scope (subdir + globs).
3. Builds a system prompt (reviewer guidance + reasoning + tool directive +
   JSON output contract) and a user prompt (PR metadata + conventions + diff).
4. Runs a harness (an agent CLI) to produce findings as JSON.
5. Validates each finding's `path:line` against the diff — off-diff findings
   degrade to summary notes so a bad line never rejects the review.
6. Posts inline findings in an empty-body review and creates or updates one
   persistent summary issue comment per reviewer. Inline blockers produce a
   `REQUEST_CHANGES` verdict; other inline reviews use `COMMENT`. Never `APPROVE`.

## Install

```bash
bun install
```

Requires [Bun](https://bun.sh) 1.3.14 and a harness CLI on `PATH` (default:
[whip](https://github.com/context-labs/whip); also `claude`, `codex`).

## Run a review locally

```bash
# defaults: whip harness, moonshotai/kimi-k3.1-pro, harness-default reasoning effort, agentic
bun run packages/action/src/cli.ts review owner/repo#123

# PR URL also works
bun run packages/action/src/cli.ts review https://github.com/owner/repo/pull/123
```

Always start with `--dry-run` — it computes and prints the review without posting:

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

Key `local` flags: `--base <ref>`, `--staged`, `--uncommitted`, `-w, --workdir <dir>`, `--config <path>`, `--reviewer <name>`, `-d, --dir <dirs>`, `-H, --harness <name>`, `-m, --model <name>`, `-r, --reasoning <level>`, `--profile <name>`, `--verify-command <cmd>`, `--no-verify`, `--no-agentic`, `--format <text|json>`, `--fail-on <blocker|warning|nit>`, `-p, --providers <spec>`, `--infisical-env`, `--infisical-project`.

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

Harvest recent pull requests and Loupe review threads to measure per-reviewer and per-severity precision, detect 7-day escaped-bug candidates, export replay eval datasets, and distill human pushbacks into a `precedentsFile`:

```bash
# Markdown precision scorecard over the 50 most recently updated PRs
bun run packages/action/src/cli.ts scorecard owner/repo

# Machine-readable JSON filtered to one reviewer across 100 PRs
bun run packages/action/src/cli.ts scorecard owner/repo --limit 100 --reviewer code --format json

# Export a labeled JSONL replay dataset and a glob-scoped precedents file
bun run packages/action/src/cli.ts scorecard owner/repo \
  --export-dataset eval-dataset.jsonl \
  --export-precedents .loupe/precedents.md
```

Flags: `--limit <n>` (default `50`), `--format <md|json>` (default `md`), `--reviewer <name>`, `--export-dataset <path>`, `--export-precedents <path>`, `-t, --token <token>`.

Review and curate the generated Markdown from `--export-precedents`, commit it alongside `.loupe.json`, and point `precedentsFile` at it so future reviews inherit accepted team patterns for matching paths.

## GitHub token

Resolved in order: `--token` → `GITHUB_TOKEN` → `gh auth token`. Needs
`pull-requests: write` to post.

## CLI flags

| Flag | Default | Purpose |
|---|---|---|
| `-H, --harness <name>` | `whip` | Agent CLI: `whip`, `claude`, `codex`. |
| `-m, --model <name>` | `moonshotai/kimi-k3.1-pro` | Model id passed to the harness. |
| `-r, --reasoning <level>` | harness default | `low` \| `medium` \| `high`, passed to the harness natively. |
| `--prior-comments <policy>` | `resolve` | Prior inline comments on re-review: `resolve` \| `delete` \| `keep`. |
| `--max-turns <n>` | `10` | Cap on the agentic tool loop. |
| `--max-comments <n>` | `10` | Max inline comments per review; extras are ranked by severity into a collapsed summary section. |
| `--no-agentic` | (agentic on) | Review one-shot from the diff, no tool use. |
| `--profile <name>` | `chill` | Noise: `quiet` \| `chill` \| `assertive`. |
| `--no-verify` | (verify on) | Skip the verification pass. |
| `--no-prompt-cache` | (cache on) | Don't send a prompt-cache key (for models that reject `prompt_cache_key`). |
| `--timezone <tz>` | `UTC` | Timezone label for the review environment line (e.g. `PST`). |
| `--ensemble <models>` | — | Run several models; keep findings a majority agree on. |
| `--full` | off | Whole-PR review instead of the incremental delta. |
| `-d, --dir <dirs>` | — | Restrict to one or more directories, comma-separated (e.g. `inference,elixir_engine`). |
| `--config <path>` | — | `.loupe.json` reviewer profiles; runs each match. |
| `--reviewer <name>` | — | Run only one named reviewer from `--config`. |
| `--prompt-file <path>` | — | Custom reviewer guidance (single-reviewer mode). |
| `-c, --conventions <paths>` | `CLAUDE.md,AGENTS.md,.loupe.md,CONTRIBUTING.md` | Repo docs to enforce. |
| `-p, --providers <spec>` | `env,dotenv` | Credential provider chain. |
| `-w, --workdir <dir>` | cwd | Repo checkout the harness may explore. |
| `--dry-run` | off | Compute + print, do not post. |
| `-t, --token <token>` | — | GitHub token override. |
| `--infisical-env`, `--infisical-project` | — | Infisical provider options. |

## Logging

`LOG_LEVEL` = `debug` \| `info` (default) \| `warn` \| `error`. Pretty locally,
JSON under `CI=true`. Set `OTEL_EXPORTER_OTLP_ENDPOINT` to also export logs to an
OTLP collector. During a run you see live `thinking` and `streaming reply`
progress, plus `tool call` lines in agentic mode.

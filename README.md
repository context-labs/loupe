# loupe

A harness- and model-agnostic AI pull-request reviewer. Define as many focused
reviewers as you want, run them from your terminal or as a GitHub Action, and
get **real GitHub reviews with inline, line-anchored comments** — not just a
wall-of-text PR comment.

**Docs:** [`docs/`](docs/README.md) — user guide, configuration, credentials,
GitHub Action, and the maintainer architecture reference.

## Why loupe

- **One reviewer is a blurry reviewer.** A single mega-prompt that tries to
  catch bugs _and_ migration risk _and_ security _and_ conventions does none of
  them well. loupe lets you define **multiple focused reviewers** — each with its
  own prompt, file globs, model, and reasoning effort — so a bug-hunter reads the
  source, a migration-risk reviewer reads the SQL, a security reviewer reads the
  auth code. Each posts its own labeled review, and a reviewer whose globs match
  nothing stays quiet.
- **Any harness, any model: your choice, not the vendor's.** loupe runs either
  its built-in in-process `pi` harness (multi-provider, no external CLI install)
  or an agent CLI subprocess ([whip](https://github.com/context-labs/whip),
  Claude, Codex), and any model those can reach. Pick the
  harness, model, and effort _per reviewer_. Hosted reviewers like Bugbot lock
  you to their backend and their model; loupe doesn't: point it at a frontier
  closed model, a fast open one, or a whole panel of them.
- **Local and CI are the same engine.** The exact review that runs in the GitHub
  Action runs from your terminal with one command — `--dry-run` to preview
  without posting. No separate local path to drift, no "works in CI only".
- **It reads the repo's own rules.** loupe enforces each repo's
  `CLAUDE.md` / `AGENTS.md` at review time — no vendored rulebook to copy around
  and keep in sync.
- **A panel of models for the hard calls.** Agentic reviewers can fan out
  subagents across a diverse set of models to independently double- or
  triple-confirm a suspected bug before flagging it — fewer false positives, and
  the confident ones land as inline comments.

## How it works

```
pull_request event  (or `loupe review` locally, or an @loupe comment)
  └─ @loupe/action        reads config from env/flags, resolves harness credentials
       ├─ @loupe/core     fetch PR + conventions → build prompt → run harness →
       │                  parse + validate findings against the diff →
       │                  POST /pulls/{n}/reviews (inline comments; review marker on REQUEST_CHANGES, empty on COMMENT)
       │                  POST/PATCH /issues/{n}/comments (persistent summary)
       ├─ @loupe/harness  in-process pi agent or CLI subprocess (whip, claude, codex)
       └─ @loupe/credentials  provider chain: env → dotenv → infisical → your own
```

A finding must anchor to a line that appears in the diff (GitHub 422s the whole
review otherwise); off-diff findings snap to the nearest changed line or degrade
to notes in the summary rather than failing the run. The review body is rendered
from structured output — summary, concerns, highlights, and an optional
diagram — not a restatement of the diff.

## Run it locally

```bash
bun install
# built-in pi harness (default, runs in-process with no CLI install):
ANTHROPIC_API_KEY=sk-... \
  bun run packages/action/src/cli.ts review owner/repo#123 --model anthropic/claude-sonnet-4-6

# or opt in to whip (self-authenticates from its own local login):
bun run packages/action/src/cli.ts review owner/repo#123 --harness whip

# or use another external CLI harness:
ANTHROPIC_API_KEY=sk-... \
  bun run packages/action/src/cli.ts review owner/repo#123 --harness claude
```

Token comes from `--token`, else `GITHUB_TOKEN`, else `GH_TOKEN`, else `gh auth token`.

Key flags (defaults in parens): `--harness` (pi), `--model` (flag/input -> config `model` -> `pi.defaultModel` -> `pi.models[0]` -> `moonshotai/kimi-k3.1-pro`; legacy `whip.*` alias also supported),
`--reasoning low|medium|high` (harness default; passed natively), `--profile quiet|chill|assertive` (chill),
`--config <path>` (focused reviewers), `--reviewer <name>` (run just one),
`--prompt-file <path>` (custom guidance), `--dir` (subdir scope), `--ensemble`
(multi-model majority), `--timezone`, `--max-turns` (agentic loop cap),
`--max-comments` (inline comment cap; extras ranked into the summary),
`--cache-retention none|short|long`, `--prompt-layout legacy|shared-prefix`,
`--prewarm-prefix`, `--no-prewarm-prefix`, `--no-verify`, `--no-agentic`,
`--providers env,dotenv,infisical`, `--dry-run`.

Use `--dry-run` (with `LOG_LEVEL=debug` to see raw harness output) to compute and
log a review without posting — the safe way to test.

## Focused reviewers (`.loupe.json`)

Instead of one generic reviewer, define several — each with its own prompt, the
file globs it applies to, and optional model/reasoning/profile. loupe runs every
reviewer whose globs match a changed file and posts each as its own labeled
review (`🔍 loupe · migrations`). A reviewer whose globs match nothing is skipped.

```json
{
  "skills": [".agents/skills/i-have-adhd"],
  "reviewers": [
    {
      "name": "bugs",
      "promptFile": "reviewers/bugs.md",
      "include": ["**/*.ts", "**/*.tsx"],
      "exclude": ["**/*.test.ts", "**/tests/**"],
      "reasoning": "medium"
    },
    {
      "name": "migrations",
      "promptFile": "reviewers/migrations.md",
      "include": ["**/migrations/**/*.sql", "**/migrations/**/migration.ts"],
      "reasoning": "high"
    }
  ]
}
```

Per-reviewer keys: `harness`, `prompt`/`promptFile`, `include`/`exclude`,
`model`, `reasoning`, `profile`, `agentic`, `verify`, `ensemble`, `skills`,
`pathInstructions`. Top-level `skills` apply to every reviewer.

### Top-level config — keep review policy out of the workflow

The config file also carries the **review defaults** that used to be repeated in
every workflow file: `harness`, `model`, `reasoning`, `profile`, `verify`
(default `true`; Action precedence: per-reviewer `verify` -> explicit Action
input / env -> top-level `verify` -> `true`; CLI precedence: explicit CLI flag
-> per-reviewer `verify` -> top-level `verify` -> `true`), `timezone`,
`dir`, and `maxTurns` (the agentic tool-loop cap; also per-reviewer), plus
`maxComments` (the inline comment cap; also per-reviewer). For all other
overridable review settings (`harness`, `model`, `reasoning`, `verifyHarness`,
`verifyModel`, `verifyReasoning`, `profile`, `dir`, `ensemble`, `maxTurns`,
`maxComments`, `priorComments`, `promptCache`, `promptLayout`, and `prewarmPrefix`), precedence is **explicit
Action input / `LOUPE_*` env / CLI flag -> per-reviewer `.loupe.json` ->
top-level `.loupe.json` -> built-in default**, so a workflow can override any
reviewer on demand while keeping normal policy in the repo.

It can also declare a **custom provider + model panel** under `pi` (or the
legacy alias `whip`), so the workflow does not need to hand-write provider
configs in a CI step. Only the API key _value_ stays in the workflow: its
env-var name lives in `.loupe.json`. When `harness: "whip"` is opted in, loupe
also materializes the block into a throwaway `WHIP_HOME` at review time (never
touching a developer's real `~/.whip`).

```json
{
  "harness": "pi",
  "model": "moonshotai/kimi-k3.1-pro",
  "timezone": "PST",
  "dir": "packages/api",
  "pi": {
    "provider": {
      "name": "inference-net",
      "baseUrl": "https://api.inference.net/v1",
      "apiKeyEnv": "INFERENCE_API_KEY"
    },
    "models": ["moonshotai/kimi-k3.1-pro", "glm-5.3-flash", "gpt-5.6-luna"]
  },
  "reviewers": [{ "name": "bugs", "promptFile": "reviewers/bugs.md" }]
}
```

With that, the whole workflow is just: checkout -> (install `claude` or `codex`
if used; `pi` is the default and runs in-process, and `whip` is downloaded and
SHA-256-verified automatically in CI) -> `context-labs/loupe@v0` with
`config: .loupe.json` and the secret in `env`. See Variant D in
`examples/review.example.yml`.

```bash
loupe review owner/repo#123 --config .loupe.json
loupe review owner/repo#123 --config .loupe.json --reviewer migrations
```

See `examples/.loupe.json` and `examples/reviewers/` for a ready bug-hunter +
migration-risk pair.

## Custom reviewer prompt

The system prompt is layered. `--prompt-file` (CLI) / `prompt-file` input
(Action) / a reviewer's `promptFile` replaces only the **guidance** layer
(persona + priorities). loupe always appends the review procedure (check
callers first; `procedure: false` removes it), the profile directive,
tool-access directive, repo conventions, and the JSON output contract, plus a
reasoning note when `reasoning` is set — so a custom prompt can't break parsing
or trigger tool loops. Write
only persona/priorities; never the JSON schema. See `examples/loupe-prompt.md`.
When `--prompt-file` points inside a reviewed repository checkout, Loupe applies
the same policy-isolation rules as `promptFile` in
[docs/configuration.md](docs/configuration.md): unmodified base-branch files stay
in the trusted system prompt, while PR-modified or unverified in-repo files (for
example under `--no-agentic`) are fenced as untrusted PR context; explicit files
outside a usable repo checkout remain trusted.

## GitHub integration

Pin the action by ref: `@v0` tracks the latest `v0.x.y` (recommended), or pin an
exact `@v0.10.1` / a SHA for reproducibility — see
[docs/releases.md](docs/releases.md).

`action.yml` is a composite Action. Copy `examples/review.example.yml`
into a consuming repo, or register it once at the org level. A second workflow on
comment events gives you **`@loupe` chat**: `@loupe review` (re-review),
`@loupe review delta` (incremental re-review), `@loupe fix` (top-level fixes
every open Loupe finding in one commit; inside a review thread fixes only that
thread's finding), `@loupe fix blockers` (fix only open blockers), `@loupe fix <what>` (make a
specific edit and push it), `@loupe dismiss [reason]` (inside a Loupe review
thread, record a permanent dismissal and resolve it), `@loupe <question>` (Q&A
grounded in the diff and thread context), and `@loupe help`. Inputs mirror
the CLI flags: `harness`, `model`, `reasoning`, `profile`, `config`, `reviewer`,
`comment-scope`, `prompt-file`, `dir`, `skills`, `ensemble`, `timezone`, `verify`,
`verify-harness`, `verify-model`, `verify-reasoning`, `full`, `max-turns`,
`verify-command`, `verify-command-globs`, `max-comments`, `prompt-cache`,
`cache-retention`, `prompt-layout`, `prewarm-prefix`, `prior-comments`,
`cross-reviewer-dedup`, `streaming-publication`, `patch-id-skip`, `serialized-pr-lock`,
`poll-interval-seconds`, `convention-paths`, `credential-providers`, `github-token`. Outputs: `status`, `verdict`,
`blockers`, `warnings`, `nits`. Grant the optional `checks: write` to get a
fail-open **Loupe Review** check run with line annotations; see
[docs/github-action.md](docs/github-action.md#check-run).

## Scope to a subdirectory

For a monorepo, restrict the review to one folder: only changed files under it
are reviewed, conventions are read from it (`packages/api/AGENTS.md`), and the
harness runs there:

```bash
loupe review owner/repo#123 --dir packages/api
```

In the Action, set the `dir` input (or `LOUPE_DIR`).

## Credentials

Harnesses that self-authenticate need no provider at all: `whip` reviews using
its own local login (`~/.whip/`), so `loupe review --harness whip` just works
once `whip auth inference-net login` has been run.

Otherwise `LOUPE_CREDENTIAL_PROVIDERS` is an ordered chain; first hit wins:

- `env` — `process.env` (default; works with plain GitHub secrets)
- `dotenv` — a `.env` file
- `infisical` — the Infisical CLI (`LOUPE_INFISICAL_ENV`, `LOUPE_INFISICAL_PROJECT_ID`)

Add your own by implementing `CredentialProvider` from `@loupe/credentials`.

## Logging

Structured logging via `@loupe/logger` (zero-dependency structured JSON logger).
`LOG_LEVEL` (`debug|info|warn|error`, default `info`); pretty locally, JSON
under `CI=true`. Set `OTEL_EXPORTER_OTLP_ENDPOINT` to also export logs to an
OTLP collector; otherwise logs stay stdout-only, so no collector is needed to
run.

In-process `pi` runs bind `reviewer` and `phase` onto their child logger and
emit per-turn `pi turn usage` logs (`turn`, `model`, `thinkingLevel`,
`durationMs`, token counts, `cacheHitPct`, executed `toolCalls`, `isWrapUp`,
and `hardWrapUp`) and an end-of-run `pi session usage` summary (totals,
`cacheHitPct`, `durationMs`, `maxTurnDurationMs`, `costUsd`, `readFileCalls`,
`readFilesCalls`, `readFilesSlices`, `readDedupHits`, `repoPrefixFallbacks`,
and `compactions`) in job/OTLP logs without changing the GitHub Actions
step-summary table columns.

## Dev

```bash
bun install
task check   # format + lint + tsc + test + audit
task formal  # verify TLA+ specs with everystate
```

Bun workspace monorepo: `@loupe/credentials`, `@loupe/harness`, `@loupe/logger`,
`@loupe/core`, `@loupe/action`. Tooling uses oxlint, oxfmt, `typescript-7`,
vitest, and Taskfile.

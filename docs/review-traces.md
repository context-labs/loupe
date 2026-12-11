# Review traces (GitHub Actions step summary)

When loupe runs a review it already streams live progress through its logger.
**Review traces** take the same normalized harness events a step further and
render a bounded, readable Markdown transcript into the GitHub Actions **step
summary** (`GITHUB_STEP_SUMMARY`) once every reviewer has finished — so a
completion has an audit trail of what each reviewer actually did: the reasoning
it emitted (collapsed), the tools it called and their results, the reply text it
generated, and its final result or diagnostic.

This is observability only. It **never issues model calls** and writes **no
trace files into the repo** (nothing is committed to the checkout); it only
appends pre-captured events to the Actions summary file at the very end after
all outcomes have completed.

## What lands in the summary

When more than one reviewer is traced, the summary opens with a compact overview
table (`Reviewer | Status | Harness | Model | Inspections`) summarizing every
reviewer at a glance (`✅ Done` when phases completed without errors,
`⚠️ Degraded` when errors occurred alongside completed phases such as a
recovered fallback or partial ensemble, `⚠️ Failed` when errors occurred with no
completed phase, and `➖ Empty` otherwise). Interleaved events from parallel
phases (such as ensemble legs or verification shards) are grouped by phase name
in first-seen order. When any traced reviewer emits `usage` events (such as
`pi`), the table expands to include usage columns
(`Reviewer | Status | Harness | Model | Inspections | Tokens | Cache | Cost | Duration`),
and the summary header includes aggregated token, cache hit %, cost, and
duration totals across the run. Harnesses that do not emit `usage` events keep
the 5-column table unchanged.

For every reviewer (or the single default review), the summary gets one section
(`### \`<reviewer>\``) containing:

- **metadata**: the harness (`whip`, `pi`, `claude`, ...), model, phase labels
  (`primary`, `fallback`, `ensemble:<model>`, `verify`,
  `verify-minority/<harness>:<model>[:shard-N]`), and (when `usage`
  events were recorded) inline token count, cache hit %, cost, and duration
  totals;
- **reasoning** — a collapsed `<details>` block with the total reasoning char
  count and the head of the aggregated reasoning text (bounded);
- **reply** — a collapsed `<details>` block with the emitted assistant text
  (the review JSON), bounded;
- **tools** — a numbered list of observable tool calls with their arguments,
  each followed by its result, both safe-Markdown-escaped and truncated;
- **result** — a `done` event (final output, collapsed + bounded) or an `error`
  event (the diagnostic), or a note that no terminal event was received.

Output is **bounded**: tool args/results and reply blobs are truncated, reasoning
is head-only, each reviewer section and the whole file have a character cap. The
step summary is free of unbounded dumps; "full detail is in the job logs" is
accurate for CLI harnesses, whose raw stderr/stdout and structured events are
logged as before; Pi's in-process logger binds `reviewer` and `phase` context onto its child
logger and records bounded tool arguments, 300-character tool-result previews,
per-turn `pi turn usage` entries (model, thinking level, duration,
token/cache-hit metrics, executed tool call count, `isWrapUp`, and `hardWrapUp`
when Stage 2 fallback runs), and an end-of-run `pi session usage` summary
(totals, `cacheHitPct`, `maxTurnDurationMs`, read/dedup/fallback counters, and
`compactions`) in job/OTLP logs rather than full reasoning or reply text or
extra step-summary columns.

Known **secrets don't leak**: CLI harnesses pass resolved credential values
(e.g. `ANTHROPIC_API_KEY`) to the subprocess via its env, while the built-in
`pi` harness passes them directly in-process. In both cases, those exact values
are scrubbed (`[REDACTED]`) from any reasoning delta, tool arg/result, or reply
text before it reaches the summary. Values shorter than the noise floor are left
alone, so nothing important is needlessly removed.

Escaping keeps the summary valid Markdown even when a tool returns backticks,
angles, or hashes: blob content is placed in fenced blocks and backticks are
escaped so they cannot close an unrelated fence.

### Harnesses without detailed traces

The reasoning/tool transcript comes from **whip's** structured NDJSON event log
or **pi's** in-process agent event stream. If a reviewer runs a different
harness (`claude`, `codex`), that stream doesn't exist, so its section carries
no per-step detail; instead it states **explicitly that detailed reasoning and
per-tool traces are available only for Whip and Pi** and names the harness that
ran, so the note is never mistaken for a run that silently produced nothing. The
final `done`/`error` result still renders.

## When it runs

The summary is produced **automatically when `GITHUB_STEP_SUMMARY` is set** and
at least one reviewer emitted trace events. In GitHub Actions that variable is
always present, so no extra workflow configuration is needed — the trace just
shows up. Outside Actions it is a **no-op** unless you set the variable yourself,
which is exactly how you verify locally.

## Local verification (no real review, no model calls)

You can render and write a trace without running a model at all — the renderer
and writer are exported and testable in isolation.

```bash
GITHUB_STEP_SUMMARY=/tmp/loupe-summary.md <anything that runs reviews>
```

Pointing `GITHUB_STEP_SUMMARY` at a scratch file is enough to make the Action
append its trace there on a normal run (pull_request or `@loupe review`).

To eyeball the exact summary output offline — no checkout, no harness, no model —
a **fixture preview** renders realistic whip/ensemble/error/non-whip reviewer
traces and writes them to a path (plain file write, never `GITHUB_STEP_SUMMARY`):

```bash
bun run trace:preview                # print to stdout
bun run trace:preview /tmp/trace.md  # write to a file
```

To sanity-check the rendering, the unit tests exercise the renderer and writer
directly (`packages/action/tests/trace.test.ts`), and the harness's raw-event →
normalized-event mapping plus secret scrubbing is covered by
`packages/harness/tests/trace.test.ts`:

```bash
bun run test
```

## Architecture boundaries

- `@loupe/harness` owns **capture/normalization** — the whip NDJSON event log is
  mapped to the normalized `HarnessTraceEvent` union and emitted through the
  optional `HarnessContext.trace` callback. It also scrubs the run's known
  credential values from every emitted payload. Nothing here knows about GitHub.
- `@loupe/core` owns **threading**: the trace callback is forwarded through
  `ReviewRequest` into every harness call (the primary agentic run, the one-shot
  fallback, each ensemble model, the verification pass, and ensemble minority
  verification `verify-minority/<harness>:<model>[:shard-N]`), with a `phase`
  label on each. Nothing here knows about Actions either.
- `@loupe/action` owns **rendering/writing** — `packages/action/src/trace.ts`
  collects per-reviewer events into per-reviewer arrays (safe with parallel
  reviewers, since each reviewer writes only its own buffer), renders bounded
  Markdown, and appends it to `GITHUB_STEP_SUMMARY` after all outcomes complete.

A writer/renderer that doesn't touch a subprocess means review traces are a
pure, offline transformation from already-captured events — trivially safe to
exercise locally and unintrusive in CI.
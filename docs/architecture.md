# Architecture (maintainers)

Bun monorepo, `workspace:*` packages. Tooling: oxlint (type-aware), oxfmt,
`typescript-7` (`tsc --build`), vitest. Run everything with `task check`.

## Packages

```
packages/
├─ credentials/  provider chain (env → dotenv → infisical → custom)
├─ harness/      harness abstraction + built-in in-process pi loop (`pi.ts`, `pi-tools.ts`) + CLI adapters (whip, claude, codex)
├─ logger/       zero-dependency structured logging + opt-in OTLP export
├─ core/         the review engine (no CLI/Action concerns)
└─ action/       CLI + GitHub Action entry, config, reviewer-profile loading
```

Dependency direction: `action` → `core` → (`harness`, `logger`); `harness` →
`logger`; `credentials` and `logger` are leaves. `core` knows nothing about the
CLI, env vars, or `.loupe.json` - those live in `action`.

## The review pipeline

`runReview()` in `packages/core/src/index.ts` is the whole engine:

1. **Scope** - normalize `subdir`; prefix convention paths with it.
2. **Fetch** (parallel) - `fetchPullContext` (PR + changed files with patches)
   and `fetchConventions` (repo docs at the PR head). Octokit's own logging is
   routed to `logger.debug` so expected 404s (probing optional docs) stay quiet.
3. **Filter** - keep files under `subdir` and matching `include`/`exclude`
   (`picomatch`). No files in scope -> return early (reviewer skipped).
4. **Prompt** - validate checkout via `checkoutValid` (`false` when explicitly
   disabled or when a caller-supplied `verifiedHeadSha` no longer matches
   `pull.headSha`) and `hasCheckout = checkoutValid && existsSync(scoped)`
   (resolving `subdir` within `req.workdir` via `resolveWithin` only when
   `checkoutValid` is true). Effective mode is
   `agentic = (req.agentic ?? true) && hasCheckout` (forcing headless mode when
   no valid checkout exists). `buildSystemPrompt` layers guidance + reasoning
   note + tool directive (headless vs agentic) + output contract;
   `buildUserPrompt` is PR metadata + conventions + rendered diff.
5. **Run** - pick `harnessCwd`: use `scoped` when `hasCheckout` is true;
   otherwise create and isolate the harness inside a fresh temporary empty
   directory (cleaned up in `finally`, never retaining `workdir` or
   `process.cwd()`, with a warning when `req.agentic ?? true` was requested).
   Each reviewer prepares its incremental patch alongside call sites, churn
   and formal checks. Reviewers with the same checkout, revisions and ordered
   focus paths share the patch. When agentic review exceeds the sharding
   threshold (`sharding`, default 12 files or 45,000 diff chars),
   `partitionFilesIntoShards` (`shard.ts`) splits focus files deterministically
   by changed-export call-site edges, test/source stem pairing, and parent
   directory (capped at `maxShards`), running each shard with a
   content-addressed `/shard:<hash>` cache key under a shared per-`(harness,
   model)` concurrency limiter. Each surviving leg collapses cross-shard
   duplicates via `dedupeSingleVoterFindings` before ensemble merging. Any focus
   file covered by zero surviving legs is excluded from `refreshPaths`
   (preventing ghost resolution of prior open threads) and recorded in
   `diagnostics.uncoveredFiles` (marking the run degraded so the baseline SHA
   and stale `REQUEST_CHANGES` dismissal do not advance; modeled in
   `formal/review-coverage/`). During `harness.review(ctx)`, concurrent `whip`
   sessions wait up to one second for cache-key support before proceeding
   without the optional key.
6. **Parse** - `parseReviewOutput` extracts the last JSON object and validates
   each finding independently (one malformed finding is dropped, not fatal).
7. **Validate** - `validateFindings` splits findings into `inline` (their
   `path:line` is in the diff) and `dropped` (off-diff → summary notes). This is
   what prevents a hallucinated line from 422-ing the whole review.
8. **Merge and verify.** Ensemble findings cluster by semantic agreement and
   anchor proximity. Checkout context widens the range inside the same function
   or method. Majority and high-severity minority verifiers run concurrently.
   Agentic minority batches of two or three findings run in parallel by file.
   Every shard sees all candidates in that small batch for duplicate checks.
   Only verdicts for its assigned indices count.
   Minority verifiers can cite same-file majority findings by index to suppress
   duplicates whose references survive verification.
9. **Post** - dry-run logs and returns; otherwise a pre-publish freshness check
   re-reads the PR and skips the per-reviewer publish if it has merged, closed,
   or had its head move since that reviewer fetched the PR (findings were computed
   but are not posted onto a diff nobody can act on; issue #39). `postReview` then
   reconciles this reviewer's prior inline threads according to `priorComments`
   (default `resolve`: keeps still-unfixed open threads intact, resolves fixed
   threads, and respects permanently dismissed findings; `delete` and `keep` are
   opt-in), creates a review containing only new inline findings (empty body on
   inline `COMMENT` reviews; invisible `<!-- loupe:review:<reviewer> sha=<head> -->`
   provenance marker on `REQUEST_CHANGES` and body-only reviews), and creates or
   updates the reviewer's marker-identified summary issue comment with a protected
   `<!-- loupe:state:... -->` footer recording per-reviewer blocker state and
   created `REQUEST_CHANGES` review IDs. Blockers produce `REQUEST_CHANGES`;
   other inline reviews use `COMMENT`. Streaming publication drains queued
   reviewers before writing a progressive summary. Each reviewer retains
   its own publication gate. Before every progressive and final
   combined-summary write, `checkSummaryFreshness` collects the run's anchor
   heads (`summaryAnchorShas`: the prefetched PR head plus each completed
   reviewer's `reviewedHeadSha`), skips the write as `head-moved` when they
   disagree (a push landed mid-run), and otherwise runs `checkPublishable` on
   the single anchor so a merge, close, or live head move skips the write
   (only open state is checked when no anchor exists; lookup errors fail open),
   so a stale run never overwrites a newer run's blocker or scope-cleared
   state. Once a
   complete, non-degraded, non-filtered run (or `@loupe dismiss` on the last
   blocker) clears every blocker and all fail-closed provenance, summary,
   authorized-thread-resolution, pagination, and per-write freshness checks pass
   (modeled in `formal/review-dismissal/`), `dismissStaleLoupeRequestChanges`
   dismisses Loupe's own stale `CHANGES_REQUESTED` reviews (failing open on
   dismiss API errors). Unresolved blocking threads count as cleared only when Loupe runs as a bot account that GitHub reports `viewerCanResolve: false` for and the thread's replies are not truncated, and its latest Loupe reply is either a `@loupe dismiss` confirmation from an actor who still has write access, or (review-run dismissal only) a Loupe clearance (`✅ Verified fixed in <sha>`, `<!-- loupe:stranded-cleared sha=<headSha> -->`, or `<!-- loupe:dismissal-superseded sha=<headSha> -->`) whose SHA matches the run head (exact or >=7-char prefix) and that this same run posted (`inRunClearedThreadIds`). Older clearances (prior heads, prior runs at the same head, or legacy markers without `sha=`) fail closed, and `@loupe dismiss` dismissal never trusts bot clearances because no reviewer re-ran. A reviewer whose scope no longer
   matches the PR (`scopePaths` match nothing, or `whenChanged` no longer fires)
   is scope-cleared: Loupe sweeps its stale threads, writes a clean
   `<!-- loupe:stub:scope-cleared -->` section, and still allows dismissal. An
   empty scope advances the reviewer's last-reviewed marker to that head; an
   unmatched `whenChanged` writes `<!-- loupe:baseline-reset:<reviewer> -->`
   instead, since unreviewed in-scope files may remain, so the next trigger runs
   a full review rather than a delta. A reviewer with no new delta keeps the `not-run` stub and its prior findings.
9. **Check run** - with `checks: write`, `publishReviewCheckRun` (`check-run.ts`)
   publishes the native `Loupe Review` check run on the single reviewed head.
   Counts aggregate this run's outcomes plus blockers the merged combined summary
   still carries (delta runs, not-run reviewers) and whatever a failed reviewer
   confirmed on GitHub before throwing. A final freshness check skips it if the
   PR closed or its head moved. Writes disable Octokit retries; an ambiguous
   5xx/network update error re-reads the run and retries `checks.update` once
   only when it is still `in_progress` with zero annotations (never retrying on
   4xx, completed runs, or runs with annotations, and never creating a
   duplicate). `runReviews` splits cancellation into `llmController` (aborted
   immediately on proactive ETag watcher supersession/close or `SIGINT`/`SIGTERM`)
   and `writeController` (bounded 25s drain on ETag supersession, 5.5s on
   `SIGINT`/`SIGTERM`), finalizing any owned `in_progress` check run to
   `cancelled` in parallel with in-flight publish drain before cleaning up
   listeners. Always fail-open: it never changes the run's status.

### core files

- `types.ts` - `Finding` / severity Zod schema (with alias normalization) and
  the loose review-output schema.
- `diff.ts` - `commentableLines` parses hunk headers to the RIGHT-side line set
  GitHub will accept comments on; `renderDiff` formats the diff for the prompt.
- `prompt.ts` - default guidance, the three system-prompt layers, user prompt.
- `shard.ts` - deterministic feature-coherent review sharding (excluding lockfiles/generated files and preferring delta size on incremental pushes), shared provider concurrency limiter, cross-shard export summary, and leg shard summary synthesis.
- `patch-id.ts` - pure `git patch-id --stable` per-file hashing, bounded marker persistence, and fail-open semantic-conflict/open-thread skip evaluation.
- `parse.ts` - brace-depth JSON extraction + per-finding `safeParse`.
- `validate.ts` - inline vs dropped split.
- `github.ts` - Octokit factory, PR/convention fetch, `postReview` + comment
  de-dup markers.

## Harness abstraction

`packages/harness/src/index.ts`:

- `Harness` = `{ name, credentialKeys, available(), review(ctx) }`.
- `HarnessContext` = `{ systemPrompt, userPrompt, model?, agentic?, workdir, env,
  logger }`.
- `review` runs the CLI to completion and returns its raw stdout (the review
  JSON); the core parses it. Adapters stay dumb.
- `runCli` (generic) pipes the prompt on stdin - used by `claude`
  (`--append-system-prompt`, `--model`) and `codex` (system prepended to stdin).
  The reviewed worktree is untrusted: `claude` runs with `--setting-sources user
  --strict-mcp-config --mcp-config '{"mcpServers":{}}'` so project
  `.claude/settings*.json` and `.mcp.json` never load, and `codex` runs with a
  throwaway `HOME`/`CODEX_HOME` (deleted after the run) with `OPENAI_API_KEY`
  mirrored to `CODEX_API_KEY` (existing `~/.codex/auth.json` logins are not
  inherited).
- `runWhipStreaming` runs `whip run --format json` and consumes the NDJSON event
  stream live: `reasoning`/`text` deltas become throttled `thinking` /
  `streaming reply` logs, `tool_start`/`tool_end` become `tool call` logs; it
  reassembles the assistant text from the stream. whip uses `-max-turns`
  (default `20` agentic, configurable via `maxTurns` / `--max-turns`, or `10`
  one-shot as a safety cap), `-system-file <path>` (with memoized fallback to
  `-system` for older whip binaries), `-m <model>`, optional `-p <provider>`,
  and optional `-cache-key` (with a process-wide single-flight capability probe
  and memoized fallback per `(binary, providerUrl, model)` when rejected;
  modeled in `formal/capability-probe/`).
- Whip's reasoning guard limits each uninterrupted thinking phase by character
  count and elapsed time. On every subprocess close, Loupe logs `whip session summary`
  with duration, reasoning characters, reply characters, and tool calls.
  When the binary emits usage, Loupe forwards reported token, cache, and cost
  metrics to `diagnostics.usage` and the session log. Standalone token and cost
  reports take precedence per component, while `done.usage` fills whichever
  component was not reported without double-counting. The reasoning timer is
  modeled in `formal/whip-thinking/`.
- Pi honors provider `Retry-After` hints when the session has time for another
  attempt. Model fallback keeps the current turn and its tool history.
- `registry()` maps name → harness; `getHarness(name)` throws with the known set.

## action files

- `config.ts` - the only place that reads `process.env`; parses with Zod and
  resolves `LOUPE_CONFIG`/`LOUPE_PROMPT_FILE` against `GITHUB_WORKSPACE`.
- `run.ts` - `reviewPullRequest`: resolve harness, best-effort forward creds
  (never hard-fail on a missing key), call `runReview`. Plus `formatResult` /
  `renderReview`.
- `reviewers.ts` - loads/validates `.loupe.json` into resolved `Reviewer[]`
  (reads `promptFile` relative to the config).
- `cli.ts` - commander CLI (single-reviewer or `--config` loop).
- `main.ts` - Action entry: same single/loop logic driven by env.

## Extending

- **New harness** - implement `Harness`, add it to `registry()`. Map
  `systemPrompt`/`userPrompt`/`model`/`agentic` onto its CLI; reuse `runCli` or
  write a streamer like whip's. Set `credentialKeys` to what it needs forwarded.
- **New credential provider** - implement `CredentialProvider`, add a case to
  `resolveProviders` in `action/src/config.ts`.
- **New reviewer** - edit `.loupe.json`. No code change.

## Tests

Vitest, beside the code (`packages/*/tests`). Run `task test` (or `task check`
for format + lint + tsc + test + audit). Formal TLA+ specs for stateful
workflows live under `formal/` and are verified with `task formal`
(`everystate`).

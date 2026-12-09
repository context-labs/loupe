# A review run

`runReviews` fans out one `runReview` per reviewer in `.loupe.json`, in parallel. Everything below happens once per reviewer. Code: `packages/core/src/index.ts`.

## Pipeline

```mermaid
flowchart LR
    A["Fetch PR context"] --> T{"Title gate passes? (!full & config unchanged)"}
    T -->|"skipped"| XT["Skip reviewer (Not run)"]
    T -->|"yes"| S["Scope PR files & choose full or incremental"]
    S --> C{"Files to assess?"}
    C -->|"no"| X["Stop; preserve prior comments"]
    C -->|"yes"| D["Build context and run agent"]
    D --> E["Parse, anchor, profile & dismissal filter"]
    E --> F{"Ensemble?"}
    F -->|"yes"| M["Merge; majority keeps findings inline"]
    F -->|"no"| V["Verify & calibrate severity"]
    M --> V
    V --> G["Post review and summary"]
```

## Step by step

1. **Fetch.** GitHub reads in parallel: `pulls.get`, `pulls.listFiles` (paginated, with patches), and `repos.getContent` for each convention doc at the PR head. Every paginated fetch (changed files, issue/review comments, reviews, review-thread walks) is capped at 20 pages (`MAX_PAGES`, ~2000 items) so a fork PR can't inflate a collection into a per-run self-DoS; past the cap the collection is silently truncated, so a PR over ~2000 changed files gets a review of the first 2000. Convention paths default to `CLAUDE.md, AGENTS.md, .loupe.md, CONTRIBUTING.md`, prefixed with `dir` when set.
2. **Title gate.** Before producing any review, on non-full runs (`!full`), the orchestrator checks top-level `skipTitlePatterns` (fast-skipping all reviewers when the PR title matches) and then per-reviewer `skipTitlePatterns` and `onlyTitlePatterns` (case-insensitive regexes: skipping a reviewer whose `skipTitlePatterns` match or whose `onlyTitlePatterns` do not match, marking it `Not run` with `Skipped by title rule.` without invoking a harness; if every reviewer is title-skipped, the run exits with no GitHub writes). Forced full runs (`full: true`, `--full`, `@loupe review`) bypass title gating, and **policy isolation** disables both top-level and per-reviewer title gating whenever the PR modifies the Loupe config file itself (or its symlink target) so a PR cannot self-skip or filter its own reviewers until the config change merges to the trusted base branch.
3. **Scope.** Keep files under any listed `dir` that match the reviewer's `include` and miss its `exclude`. If `whenChanged` is configured, at least one in-scope file must also match `whenChanged` (when triggered, the reviewer still sees all in-scope files). Zero files (or no `whenChanged` match) means the reviewer is skipped with no GitHub writes.
4. **Incremental or full.** See [First run vs later runs](./first-vs-incremental.md). Default is incremental. `@loupe review` and the `full` input force full.
5. **Prompts.** Every in-scope PR file's patch is rendered as a `### <path>` section and written to a temp file. loupe greps the checkout for callers of the exports the diff touches, three hops deep within the package. The user prompt carries the file tree, that path, the cwd-to-repo path mapping when `dir` is set, the call-site list, and on an incremental run the list of files to reassess. See [What the agent sees](./context.md).
6. **Run the agent.** For `whip`: `whip run --format json -quiet -no-session -max-turns <n> -system-file <path> -m <model> -cache-key loupe/<owner>/<repo>/<reviewer>` (automatically falling back to `-system <prompt>` if an older whip binary rejects `-system-file`), prompt on stdin, in a throwaway `WHIP_HOME` built from the config's `whip` block (with `defaultEffort` when `reasoning` is set). `claude` gets `--effort`, `codex` gets `-c model_reasoning_effort`. For `pi`: runs in-process via `@earendil-works/pi-agent-core` + `@earendil-works/pi-ai` with path-jailed tools (`read_file`, `grep_files`, `find_files`, `git_inspect`, plus explicit read-only `allowedReadPaths` for `pr.diff`, and `write_file`/`edit_file` only when `readOnly: false`); `pi` has no shell or subagent tool, so subagent, shell-proof, and `everystate` CLI directives are omitted from its prompts. Runs are bounded by a 15-minute wall-clock timeout (`LOUPE_HARNESS_TIMEOUT_MS`), and `whip` streaming plus in-process `pi` also enforce a 5-minute continuous-silence idle timeout (`LOUPE_HARNESS_IDLE_TIMEOUT_MS`: for `whip`, reset by any stdout/stderr activity, paused while any `subagent` tool call is active, and re-armed with a fresh idle window once the last `subagent` finishes; for `pi`, reset on any agent event such as stream deltas or tool lifecycle events) so wedged streams fail fast. If the agentic run throws (including wall-clock or idle timeout, classified as `HarnessError` kind `timeout`) or returns something that is not a review, loupe retries once headless with the reassessed files' diff inlined (bounded to 180,000 characters) and marks the run degraded, unless the harness classified the failure as `quota` or `rate-limit` (a `HarnessError` with that `kind`), which fails fast with no headless retry, since switching modes hits the same provider and the same billing/throttle. The Action surfaces the outcome as its `status` output; see [GitHub Action](../github-action.md#branching-on-failure).
7. **Parse.** The last `{...}` in stdout is the review. It must carry at least one recognized review key (`summary`, `findings`, `concerns`, `highlights`, or `diagram`), so `{}` or `{"status":"done"}` is a failure, not a clean review. Any of `summary`, `findings`, `concerns`, `highlights`, and `diagram` may be omitted or `null` and normalize to their empty/default values (`""`, `[]`, or `undefined`), while non-null values retain their expected types (`summary` string, `findings`/`concerns`/`highlights` arrays, `diagram` string). Each finding is validated on its own; malformed entries are dropped and counted. Off-scale severities (`critical`, `minor`, ...) and `null` severities map onto `blocker`, `warning`, or `nit` (defaulting to `warning`).
8. **Scope.** On an incremental run, findings anchored on a file outside the reassessed set are dropped and counted, so they cannot duplicate a prior comment that was deliberately kept.
9. **Anchor.** GitHub only accepts inline comments on lines present in the diff. A finding on an exact diff line stays inline. One within 10 lines snaps to the nearest diff line. Anything else, or on a file not in scope, becomes an off-diff note in the summary.
10. **Profile and pre-verify dismissal filter.** `quiet` keeps blockers, `chill` (default) keeps blockers and warnings, `assertive` keeps everything. Findings that already match a human-resolved thread on the PR (from prefetched resolved threads) are suppressed here before verification so they consume no verifier call; publish time still re-checks freshly resolved threads and accumulates both counts into `already resolved by a human` without double-counting.
11. **Verify and calibrate.** If any inline findings or PR-level `concerns` survived and `verify` is on (default), a second pass asks the verifier model (`verifyModel` / `verifyReasoning` when set, otherwise the reviewer's `model` / `reasoning`) to mark each finding and concern `real: true|false`, and optionally return a downgrade-only `severity` (`blocker → warning|nit`, `warning → nit`; the verifier can never escalate severity). After applying calibrated severities, the reviewer's `profile` filter runs again (for example, downgrading `blocker → warning` can remove `REQUEST_CHANGES`, and downgrading `warning → nit` under `chill` drops the finding and increments `below profile`). When the review was agentic and a real checkout exists, the verify pass is agentic too: it reads `pr.diff`, the surrounding code, type-check results, prior resolved discussions, and (for CLI harnesses with shell access, if installed) can run `everystate` or a quick verification proof command to confirm or refute each item, dropping findings and concerns that the real code refutes. When headless (one-shot, or agentic with no checkout), it judges from the diff alone and rejects claims that depend on code outside the diff as speculative. Findings and concerns judged not real are dropped and counted. An error, or a verdict set that is not exactly one verdict per item, keeps them all and marks verification `failed` or `invalid`. An `ensemble` (≥2 models) runs every model and keeps findings a majority agrees on inline, with minority findings in a collapsed lower-confidence section; the verify pass then still runs on the merged inline findings and concerns, since majority agreement filters cross-model noise but not the outside-diff class.
12. **Cap.** If more than `maxComments` findings are still inline, they are ranked by severity (`blocker` > `warning` > `nit`); the top ones stay inline and the rest are listed in a collapsed "Additional findings" section of the summary. A demoted blocker still yields a REQUEST_CHANGES verdict.
13. **Post.** Right before publishing, a freshness check re-reads the PR and skips the publish if it has merged, closed, or had its head move since the review started: findings were computed but are not posted onto a diff nobody can act on (issue #39). The reviewer is rendered as `⏸️ Skipped` in the combined summary. See [GitHub objects](./github-objects.md).

## Limits

| Knob | Default | Effect |
| --- | --- | --- |
| `maxTurns` | 20 (`whip`/`pi` agentic) | Agentic tool-loop cap, per reviewer or top level (default 20 for `whip`/`pi`; headless safety cap is 10) |
| `maxComments` | 10 | Inline comment cap; ranked-out extras go to the summary |
| headless cap | 10, fixed | Safety net for the one-shot retry and a headless verify pass |
| `reasoning` | harness default | Native effort setting on the harness plus one sentence in the prompt |
| `LOUPE_HARNESS_TIMEOUT_MS` | 15m (`900000`) | Hard wall-clock cap on a single harness run (CLI subprocess or in-process `pi`) |
| `LOUPE_HARNESS_IDLE_TIMEOUT_MS` | 5m (`300000`) | Continuous-silence cap on `whip` streaming and in-process `pi`: for `whip`, reset by any stdout/stderr output, paused while any `subagent` call is active, and re-armed after the last `subagent` finishes; for `pi`, reset by any agent event |

Hitting `maxTurns`, the wall-clock timeout, or the idle timeout is an error from the harness, which triggers the headless retry.

The pipeline hands its result to [GitHub objects](./github-objects.md), which defines the review, summary, and cleanup behavior.

Next: [What the agent sees](./context.md).

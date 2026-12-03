# First run vs later runs


The only state loupe keeps is a SHA inside its own comments. Each reviewer keeps its own.

## Decision

```mermaid
flowchart TD
    S[Start reviewer] --> F{full forced?}
    F -->|"@loupe review or full: true"| FULL
    F -->|no| R[Find newest summary comment by me with loupe:summary:reviewer marker]
    R -->|lookup failed| UNK[Full run, clean up nothing, scope = unknown]
    R -->|none| R2[Fallback: newest review body by me with loupe:reviewer marker]
    R2 -->|none| FULL[Full run]
    R -->|sha found| C{"sha equals head?"}
    R2 -->|sha found| C
    C -->|yes| FULL
    C -->|no| CMP[repos.compareCommits sha..head]
    CMP -->|error or 300-file cap, and local git fallback unavailable| UNK
    CMP -->|delta| INC[Incremental run: reassess in-scope delta files, whole in-scope diff as context]
    INC -->|0 files| KEEP[Post nothing, keep prior comments]
```

The "sha equals head" case happens on `reopened` or `ready_for_review` with no new commits, and on a manual re-run. Treating it as a full run means the review is recomputed and replaced, not skipped.

## Example: first run, then a push

| | First run at SHA A | Later push at SHA B |
| --- | --- | --- |
| Marker found | No | Yes, SHA A |
| Files assessed | All 12 in scope | 2 changed since A |
| Diff context | All 12 patches | All 12 patches |
| Prior threads touched | None | Only threads on those 2 files |
| Summary marker after run | SHA A | SHA B |

This is the **next push** loop from the [overview](./README.md#30-second-picture): the summary marker sends the next review back through scope selection without discarding findings on untouched files.

## Push that changes nothing in scope

Head moves to C, `compareCommits B..C` returns only files outside this reviewer's globs. The reviewer logs "keeping prior comments" and makes no writes. The summary still says `sha=B`, so the next push compares from B, not C.

## Forced full run

`@loupe review` calls the same pipeline with `full = true`. Every in-scope file is reviewed, every prior thread for this reviewer on an in-scope file is resolved (or deleted, or kept, per `priorComments`), and the summary is rewritten with a fresh stat line.

## History lookup failed

If reading the markers fails, or comparing commits fails / hits GitHub's 300-file cap and local `git diff --name-only` cannot resolve both commits (for example, no checkout or a GC'd force-pushed commit), loupe cannot tell what its prior comments covered. It reviews every in-scope file, posts normally with the new SHA, and cleans up nothing. The summary's run details say `scope: unknown` and the stat line shows `⚠️ degraded run`. When a local git checkout is present, loupe falls back to shallowly fetching any missing commit and running `git diff --name-only --no-renames -z <prior> <head>`, keeping incremental runs working even after merging a busy base branch pushes GitHub's compare endpoint past 300 files.

## Consequences worth knowing

- **The summary stat line reflects the last run only.** After an incremental run over 2 files it says "2 files", not the PR total.
- **A stale `REQUEST_CHANGES` review persists.** Fixing the blocker and pushing yields a new `COMMENT` review. The old request stays until dismissed.
- **Deleting the summary comment resets the reviewer to first-run behavior** on the next push, unless an older review body still carries a marker.
- **Human-resolved threads suppress re-raising; bot cleanup threads do not.** When a human resolves a thread (e.g., an accepted tradeoff or false positive), future runs suppress matching findings *before* verification (so already-dismissed matches consume no verifier call), and re-check against freshly fetched resolved threads at publish time — using both exact matches (`dismissalKey`) and semantic matches on the same file within ±15 lines with trigram similarity ≥ 0.45. The `already resolved by a human` count in `Run details` combines both stages without double-counting. Replies on human-resolved threads are also passed as fenced context to the reviewer and verifier so they don't re-litigate settled decisions. By contrast, threads auto-resolved by loupe's own cleanup (`priorComments: "resolve"`), another bot, or an unattributed actor (`resolvedBy == null`) are retained in history for visibility only and never suppress future findings. Reopen a human-resolved thread if the issue should be reconsidered.
- **N reviewers, N SHAs.** A reviewer whose globs never matched has no summary on the PR, so its first match is a full run.

Next: [@loupe chat](./chat.md).

# First run vs later runs


The only state loupe keeps is a SHA inside its own comments. Each reviewer keeps its own.

## Decision

```mermaid
flowchart TD
    S[Start reviewer] --> F{full forced?}
    F -->|"@loupe review or full: true"| FULL
    F -->|no| R[Find newest summary comment by me with loupe:summary:reviewer marker]
    R -->|lookup failed| UNK[Full run, clean up nothing, scope = unknown]
    R -->|"newest has loupe:baseline-reset:reviewer or sha-less degraded=1"| FULL
    R -->|none| R2[Fallback: newest review body by me with loupe:reviewer marker]
    R2 -->|none| FULL[Full run]
    R -->|complete baseline sha found| C{"sha equals head?"}
    R2 -->|sha found| C
    C -->|yes| FULL
    C -->|no| CMP[repos.compareCommits sha..head]
    CMP -->|error or 300-file cap, and local git fallback unavailable| UNK
    CMP -->|delta| INC[Incremental run: reassess in-scope delta files, whole in-scope diff as context]
    INC -->|0 files| KEEP[No review or summary checkpoint; sweep stranded threads and forward clearance IDs]
```

The "sha equals head" case happens on `reopened` or `ready_for_review` with no new commits, and on a manual re-run. Treating it as a full run means the review is recomputed and replaced, not skipped.

`getLastReviewed` walks this reviewer's summary comments newest first. If it reaches a `<!-- loupe:baseline-reset:<reviewer> -->` marker (written when the reviewer's `whenChanged` trigger stopped matching and its scope was cleared) before any `sha=` marker, it stops immediately with no baseline, without falling back to older summaries or review-body markers, so the next triggered run executes a full review of every in-scope file.

Degraded runs (such as a failed ensemble leg, fallback leg, failed verifier, or history lookup failure) never advance the incremental baseline SHA. They stamp `<!-- loupe:summary:<reviewer> [sha=<priorCompleteSha> ]degraded=1 attemptedSha=<headSha> -->` (preserving the prior complete `sha=<priorCompleteSha>` when one exists, or omitting `sha=` on a degraded first run) while still rendering the attempted `<headSha>` commit link and degraded badge visibly in the summary UI. When `getLastReviewed` encounters a degraded summary marker, it stops history traversal and returns only the preserved `sha=<priorCompleteSha>` (or no baseline if none was recorded, without falling back to older summaries or review-body markers), so the next push reassesses uncovered files instead of skipping them.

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

Head moves to C, `compareCommits B..C` returns only files outside this reviewer's globs. The reviewer logs "keeping prior comments" and writes no review or summary checkpoint (it may still sweep threads stranded on renamed or deleted paths, posting stranded-clearance replies when resolution fails and forwarding those cleared thread IDs to stale-review dismissal). The summary still says `sha=B`, so the next push compares from B, not C. This differs from a **scope-cleared** reviewer (no changed PR file left in its scope, or its `whenChanged` trigger stopped matching), which sweeps its stale threads, writes a clean `<!-- loupe:stub:scope-cleared -->` section, and advances its marker to C or writes `<!-- loupe:baseline-reset:<reviewer> -->`; see [A review run](./review-run.md#step-by-step).

## Forced full run

`@loupe review` calls the same pipeline with `full = true`. Every in-scope file is reviewed, prior threads for this reviewer on in-scope files are reconciled statefully (or deleted, or kept, per `priorComments`), and the summary is rewritten with a fresh stat line. The exact chat command `@loupe review delta` runs the same pipeline with `full = false` instead, so it behaves like a push-triggered incremental run (including the title gate).

## Stateful thread reconciliation (`priorComments: "resolve"`)

Instead of blindly resolving every prior thread and reposting duplicates on incremental or re-run reviews, loupe reconciles each open prior thread on reassessed files against the full active finding set (inline findings, comment-cap overflow, cross-reviewer deduplicated findings, and PR-level concerns) using stable code-context fingerprints (`<!-- loupe:fp:<16-hex> -->`) paired with semantic similarity, exact normalized body match, or same-file line proximity with body similarity:

- **Still unfixed:** Keep the existing live open thread untouched (preserving human replies and discussion history). Loupe only edits a kept root comment in place via `pulls.updateReviewComment` on genuine upgrades (severity escalation such as `warning` to `blocker`, a newly added committable `suggestion` block when the prior comment had none and the thread is live at the exact same single target line without a multi-line `startLine` range, or a newly attached `Verified repro` proof), never on mere wording paraphrases. If an in-place severity-escalation edit on a reviewer's own kept thread fails, loupe falls back to posting a fresh inline review comment for that finding so the escalation is not dropped. When a kept thread is a blocker (either upgraded or previously blocking) and no active `CHANGES_REQUESTED` review by loupe exists on the current head, loupe submits or re-asserts a `REQUEST_CHANGES` review so merge protection blocks. If GitHub marked a matched prior thread `Outdated` while the finding still exists on a live diff line and `viewerCanResolve` is true, loupe silently resolves the outdated thread and posts the live finding on the current diff line (when `viewerCanResolve` is false, loupe conservatively keeps the existing `Outdated` thread rather than risking a duplicate open thread if `resolveReviewThread` is rejected). When a kept (non-`Outdated`) thread's latest Loupe reply is a clearance (`✅ Verified fixed`, stranded-cleared, dismissal-superseded) or a `@loupe dismiss` confirmation, loupe first posts a re-flag reply `<!-- loupe:reopened -->` + ``Still present in `<shortSha>`.`` (`formatReflagReply`, `toReflag` in `reconcilePriorThreads`) so stale-review dismissal can no longer trust that stale clearance. Re-flags run fail closed before any in-place update or new inline finding: if one cannot be posted, the publish aborts, the summary marker does not advance, and the reviewer reports a failure (blocking dismissal) so the next run retries.
- **Verified fixed:** When an open prior Loupe thread on a reassessed file no longer appears in the full active finding set, loupe checks whether the run degraded and whether the thread's anchored lines were actually touched in the incremental commit range (`priorSha..headSha`, shallow-fetching `priorSha` if missing locally; when incremental line diff data is available, `Outdated` threads on non-same-head runs also count as touched). On a clean incremental run where the anchored lines were touched, loupe replies `✅ Verified fixed in \`<shortSha>\`.` (idempotently per commit SHA) and attempts `resolveReviewThread` via GraphQL even when GitHub reports `viewerCanResolve: false` (which GitHub returns for `GITHUB_TOKEN` even when `contents: write` allows the mutation to succeed). If GraphQL rejects `resolveReviewThread` with `FORBIDDEN`, loupe latches the forbidden state for the remainder of the run so later threads skip redundant mutations, keeps the `✅ Verified fixed` reply (skipping duplicates while the thread stays unresolvable), and logs at most one deduplicated warning per run advising to grant `pull-requests: write` and `contents: write` or set `priorComments: "delete"`. When the anchored lines were not touched, incremental line diff data is unavailable, or on a same-head re-run, loupe resolves silently without posting a false `Verified fixed` claim. On a degraded run, loupe leaves unmatched live open threads untouched instead of resolving them.
- **Stable fingerprints:** Each inline comment embeds `<!-- loupe:fp:<16-hex> -->` hashed from normalized `path`, enclosing symbol, the normalized reported line plus 2 neighboring context lines, and stable normalized category / sorted anchor-token identity (never `severity`, `title`, or `body`). Threads survive >15-line shifts whenever the reported line and its 2 neighboring context lines remain unchanged (and fall back to body/title similarity within ±15 lines when neighboring context changed). Both dismissal matching and reconciliation pass 1 require a fingerprint match AND a semantic similarity gate so two distinct issues on the same line (for example a dismissed nit and a new SQL injection blocker) never cross-match. Legacy `<!-- loupe:fid:... -->` markers remain fully supported.

## History lookup failed

If reading the markers fails, or comparing commits fails / hits GitHub's 300-file cap and local `git diff --name-only` cannot resolve both commits (for example, no checkout or a GC'd force-pushed commit), loupe cannot tell what its prior comments covered. It reviews every in-scope file, cleans up nothing, and marks the run degraded (`scope: unknown` in `Run details` and `⚠️ degraded run` in the stat line). Because the run is degraded, the summary marker records `degraded=1 attemptedSha=<headSha>` and preserves the prior complete baseline `sha=` when known (or omits `sha=` when none exists) rather than advancing `sha=` to `<headSha>`, while still rendering `<headSha>` visibly in the summary footer so the next push reassesses cleanly. When a local git checkout is present, loupe falls back to shallowly fetching any missing commit and running `git diff --name-only --no-renames -z <prior> <head>`, keeping incremental runs working even after merging a busy base branch pushes GitHub's compare endpoint past 300 files.

## Consequences worth knowing

- **The summary stat line reflects the last run only.** After an incremental run over 2 files it says "2 files", not the PR total.
- **Stale `REQUEST_CHANGES` reviews auto-dismiss once all blockers clear.** After a complete, non-degraded, non-filtered run with zero active blockers (or after `@loupe dismiss` resolves or retries an already-dismissed last blocker thread on an open PR with a parseable summary), Loupe dismisses its own stale `CHANGES_REQUESTED` reviews only when all fail-closed gates hold: exact actor identity and recorded-ID provenance in Loupe's protected `<!-- loupe:state:... -->` footer (bot-only fallback for legacy unrecorded reviews; legacy empty-body reviews under `priorComments: "delete"` fail safe once comments are deleted), zero open or unauthorized-resolved PR-wide Loupe threads outside explicit `warning`/`nit` (open blocking threads count as cleared only for a bot account that GitHub reports `viewerCanResolve: false` for, with untruncated replies, when the latest Loupe reply is a `@loupe dismiss` confirmation from an actor who still has write access or, on review-run dismissal only, a `✅ Verified fixed in <sha>`, `<!-- loupe:stranded-cleared sha=<headSha> -->`, or `<!-- loupe:dismissal-superseded sha=<headSha> -->` clearance whose SHA matches the run head (exact or >=7-char prefix) and that this same run posted; clearances from prior heads, prior runs at the same head, or legacy markers without `sha=` fail closed, and `@loupe dismiss` dismissal never trusts bot clearances), non-truncated GraphQL/REST scans, zero preserved or delta-carried unanchored blockers (delta runs carry forward prior unanchored blockers until a full run reassesses the PR), zero failed/skipped/title-skipped/degraded reviewers, and per-write `checkPublishable` freshness revalidation immediately before each `pulls.dismissReview` call. Dismiss API failures (403/422/network) warn and fail open.
- **Deleting the summary comment resets the reviewer to first-run behavior** on the next push, unless an older review body still carries a marker.
- **Authorized human-resolved and `@loupe dismiss` threads suppress re-raising; unauthorized and bot cleanup threads do not.** Both direct resolutions and `@loupe dismiss [reason]` (which posts a Loupe-authored `✅ Dismissed by @<actor>` reply embedding `<!-- loupe:dismissed-by:<actor> ... -->` as the final reply and resolves the thread) require the resolver to hold `write`, `maintain`, or `admin` repository permission. When an authorized human resolves a thread (e.g., an accepted tradeoff or false positive), future runs suppress matching findings *before* verification (so already-dismissed matches consume no verifier call), and re-check against freshly fetched resolved threads at publish time using stable fingerprint (`loupe:fp`) + semantic similarity, exact `dismissalKey`, or same-file ±15-line trigram similarity ≥ 0.45. The `already resolved by a human` count in `Run details` combines both stages without double-counting. Replies on authorized resolved threads are also filtered (keeping only replies from authorized collaborators or the authorized resolver, and excluding bots and unauthorized commenters) before being passed as fenced context to the reviewer and verifier so they don't re-litigate settled decisions. By contrast, threads resolved by users without `write`/`maintain`/`admin` permission, auto-resolved by loupe's own cleanup without a final Loupe-authored `✅ Dismissed by @<actor>` + matching `loupe:dismissed-by` marker, resolved by another bot, or resolved by an unattributed actor (`resolvedBy == null`) are excluded from both suppression and prior-discussion context. Spoofed markers written by non-Loupe users or prompt-injected chat replies are stripped/rejected. Reopening a dismissed thread clears its dismissal (and any later bot resolution supersedes the older marker with `Verified fixed` or `loupe:dismissal-superseded`).
- **N reviewers, N SHAs.** A reviewer whose globs never matched has no summary on the PR, so its first match is a full run.

Next: [@loupe chat](./chat.md).

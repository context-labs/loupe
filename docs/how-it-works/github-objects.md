# GitHub objects

Four kinds of object, all owned by loupe's TypeScript, never by the agent.

| Object                         | API                                                                                                                               | Per run                                                | Marker                                                                     |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ | -------------------------------------------------------------------------- |
| Pull request review            | `pulls.createReview` with `request: { retries: 0 }` and reconcile-before-retry on ambiguous 5xx/network errors (and `pulls.dismissReview` when stale `REQUEST_CHANGES` reviews clear) | 0 or 1 normally (only if there are inline findings or a blocker); 422 anchor-bisection recovery or partial-persistence 5xx reconciliation may split one reviewer's inline batch across multiple reviews | `<!-- loupe:review:<reviewer> sha=<head> -->` (or `<!-- loupe:review:<scope>:<reviewer> sha=<head> -->` when `commentScope` is set) in the body on `REQUEST_CHANGES` reviews and body-only reviews (except in-place blocker-upgrade reviews, where `submitRequestChangesReview` preserves the non-checkpoint `<!-- loupe:blocker-upgrade -->` or `<!-- loupe:blocker-upgrade:<scope> -->` marker; both are distinct from inline markers so cancelled runs never poison `getLastReviewed`; inline `COMMENT` reviews keep an empty body); created `REQUEST_CHANGES` review IDs are recorded in the protected `<!-- loupe:state:... -->` summary footer |
| Inline review comment          | created inside the review above; prior ones resolved via GraphQL `resolveReviewThread` (or deleted, or kept, per `priorComments`) | n                                                      | `<!-- loupe:<reviewer> sha=<head> -->` (or `<!-- loupe:<scope>:<reviewer> sha=<head> -->` when `commentScope` is set) appended to every comment body      |
| Combined summary issue comment | `issues.createComment` first time, `issues.updateComment` after                                                                   | exactly 1 per scope, updated after all reviewers finish (or progressively in streaming mode) | `<!-- loupe:summary:combined -->` (or `<!-- loupe:summary:combined:<scope> -->` when `commentScope` is set), protected `<!-- loupe:state:... -->` footer, plus each reviewer's SHA marker and optional bounded `<!-- loupe:patches:<reviewer> ... -->` (or `<scope>:<reviewer>`) marker |
| Check run (optional)           | `checks.create` (`in_progress` at start when reviewers are scheduled, or `completed` directly when all skip) and `checks.update` in place on completion or crash | 0 or 1 per run/scope; skipped without `checks: write` | `external_id: loupe-review:pr-<N>` (`loupe-review:<scope>:pr-<N>` with `commentScope`; unscoped `loupe-review` when no PR number is supplied); name `Loupe Review` (`Loupe Review [<scope>]` with `commentScope`, `Loupe Review (<reviewer>)` with `reviewer`, or `Loupe Review [<scope>] (<reviewer>)` with both) |

`<reviewer>` is the reviewer's `name` (or `default` with no config). When `commentScope` is set, inline, review-body, summary, patches, partial-patches, and baseline-reset markers prefix the reviewer key with `<scope>:` (`<scope>:<reviewer>`), combined summaries use `<!-- loupe:summary:combined:<scope> -->` and heading `## 🔍 Loupe review (<scope>) · ...`, and check runs isolate by `loupe-review:<scope>:pr-<N>` (or `loupe-review:<scope>` when no PR number is supplied) so concurrent workflows on the same PR or shared commits across PRs do not collide. Inline objects remain reviewer-specific; the combined summary preserves each reviewer's `<!-- loupe:summary:<reviewer> sha=<head> -->` (or `<!-- loupe:summary:<scope>:<reviewer> sha=<head> -->`) marker for incremental history and, on clean non-degraded runs when `incremental.patchIdSkip` is not `"off"`, an optional size-bounded `<!-- loupe:patches:<reviewer> ... -->` (or `<scope>:<reviewer>`) marker (capped at 4,096 characters / 100 files; evicted before retained SHA markers if the combined comment approaches GitHub's 65,000-character limit) storing the PR merge-base SHA and per-file patch fingerprints. On a first turn-cap-only degraded run (`truncatedLegs` with no other degradation), Loupe may write a distinct `<!-- loupe:partial-patches:<reviewer> ... -->` marker holding only non-truncated, cleanly covered files alongside `truncatedStreak` / `truncatedCheckpointAdvanced` metadata in the reviewer's `<!-- loupe:row:... -->` marker. Standalone scope-filtered (`--dir`) runs publish separately with a checkpoint-neutral `<!-- loupe:scoped-summary:<reviewer> [sha=<head>] -->` (or `<scope>:<reviewer>`) marker plus a `<!-- loupe:state:... -->` footer so `getLastReviewed` ignores them while `dismissStaleLoupeRequestChanges` still sees their blockers and `reviewIds` until an unfiltered full review, scope-clear, or combined summary consolidates and retires them.

## The posting sequence

This page expands the **Post review and summary** box in [A review run](./review-run.md#pipeline). Multi-reviewer runs support two publication modes:

### Batch mode (default)

1. All active reviewers finish producing concurrently. When `crossReviewerDedup` (default `true`) is enabled, loupe publishes reviewers in dedup-safe waves: reviewers with zero peer-suppressed findings publish first, and each confirmed published finding (with root comment ID and fingerprint) is recorded before later waves run post-publish dedup and in-place upgrades against confirmed findings. If a publisher fails, findings suppressed against it are restored to surviving peers in the next wave; if peers have a cyclic dependency (every remaining reviewer has peer-suppressed findings), loupe falls back to publishing the first remaining reviewer unsuppressed against unconfirmed peers so a later publish failure cannot drop findings, while later waves suppress duplicates or upgrade in place.
2. Right before publishing, a batch freshness check gates each distinct reviewed `headSha` once (skipping publish if the PR has merged, closed, or had its head move since the review fetched the PR), and when any reviewer has inline, minority, or off-diff items to post, the Action refreshes resolved loupe threads once across the batch (falling back to the pre-review snapshot on error) so threads resolved mid-run by a human are still suppressed at publish time. Direct `runReview` calls perform the same publish-time refresh whenever inline, minority, or off-diff items exist unless `prefetchedResolved` is explicitly supplied.
3. Each reviewer filters findings against resolved threads (stable `loupe:fp` fingerprint paired with semantic similarity, exact `dismissalKey` match, or same file within ±15 lines with trigram similarity ≥ 0.45), snapshots eligible prior threads, re-flags still-active threads whose latest Loupe reply is a clearance or `@loupe dismiss` confirmation (see [re-flag](#what-happens-to-prior-inline-comments)), reconciles still-unfixed threads in place against the full active finding set (inline + overflow + concerns + cross-reviewer deduped and dismissal-filtered findings, editing kept root comments only on genuine upgrades, re-anchoring `Outdated` threads, and firing/re-asserting `REQUEST_CHANGES` when blockers exist on the current head), posts only genuinely new inline findings, and resolves fixed threads (replying `✅ Verified fixed in \`<shortSha>\`.` only on non-degraded incremental runs where the thread's anchored lines were touched, resolving silently otherwise, and never resolving live threads on degraded runs).
4. After all parallel reviewers finish publishing, `checkSummaryFreshness` gates the combined summary: it collects the run's anchor heads (`summaryAnchorShas`: the prefetched PR head plus every completed reviewer's `reviewedHeadSha`), rejects the write as `head-moved` when they disagree (a push landed mid-run), and otherwise runs `checkPublishable` on that single anchor so a merge, close, or live head move skips the write (falling back to an open-state check when no anchor exists; lookup errors fail open). This keeps a stale run's blocker or scope-cleared state from overwriting a newer run's summary. Rewriting is also skipped when every active reviewer was skipped (for example `head-moved`), preserving the last valid summary.

### Streaming mode (`streamingPublication: true`, opt-in with 2+ active reviewers)

1. Active reviewers still produce concurrently, but as each reviewer finishes it enters a serialized publish queue so fast reviewers do not wait on a slow straggler.
2. For each finished non-empty reviewer, the publish queue runs a per-reviewer freshness check (`checkPublishable` on its `headSha`) and, when the reviewer has inline, minority, or off-diff items to publish, refreshes resolved loupe threads at publish time (falling back to the initial snapshot on error; reviewers with none of those items reuse the pre-review snapshot).
3. If `crossReviewerDedup` is enabled, **post-publish dedup** compares the reviewer's inline findings against findings already confirmed published by earlier reviewers in this run (including their root review comment database IDs). Matching duplicates are suppressed from posting new comments (while still passed as `suppressedFindings` so this reviewer's own prior threads are not falsely marked fixed). When a peer thread's root comment ID and API are available and the thread was not resolved mid-run, loupe attempts an in-place edit via `pulls.updateReviewComment` both on higher-severity upgrades (for example, `blocker` replacing an already-posted `warning`) and on equal- or lower-severity matches that enrich consensus (more agreeing or panel models), verifier (`verifiedBy`), `proof`, or `suggestion` metadata. Multiple matching candidates in the same batch coalesce by `commentId` into a single edit while preserving the highest severity and merged metadata. When an in-place upgrade succeeds, the original reviewer keeps its ownership marker (even across chained upgrades) and combined summary slot while loupe synchronizes its severity, counts, and verdict. If an in-place severity-escalation edit fails or `updateReviewComment` is unavailable, loupe falls back to posting the escalated finding inline (bypassing `kept` prior-thread reconciliation) so the blocker is never dropped. If an upgrade raised severity to `blocker` with no `REQUEST_CHANGES` review yet submitted for the current head, loupe also attempts a body-only `REQUEST_CHANGES` review stamped with a non-checkpoint marker (`<!-- loupe:blocker-upgrade -->`, never a reviewer SHA checkpoint) even if the later reviewer's own publish subsequently throws, recording `requestedChanges: true` only when GitHub accepts the submission (skipping gracefully on own-PR rejections and logging API failures without aborting the run).
4. The reviewer filters against refreshed resolved threads, reconciles eligible prior threads, posts its remaining new inline findings, and resolves fixed threads per `priorComments`. Confirmed posted inline findings (with root comment IDs and fingerprints, post-dismissal and post-comment-cap) are appended to the published set after `publishReviewPullRequest` succeeds; if publishing fails partway through after GitHub has already accepted some comments (for example, during 422 anchor bisection), those already-accepted comments emitted via `onPublishMeta` are also retained in the published set so later peer reviewers deduplicate against them rather than posting duplicates.
5. Right after each completed reviewer finishes `postReview` and thread reconciliation while the PR head is live, if peers are still running and the queue has accumulated a real outcome (an active review or a failure), it runs the `checkSummaryFreshness` anchor-head gate (mixed reviewed heads or a live head move, merge, or close skip the write) and eagerly upserts a progressive combined summary showing `⏳ Running` rows for in-flight reviewers (shrinking the watermark-loss window to ~300ms). Empty, not-run, and skipped outcomes (including statically pre-filtered empty-scope, unmatched-`whenChanged`, and title-skipped stubs) do not trigger progressive summary upserts; their stubs fold into the next active/failure outcome's progressive summary or the final combined summary. On re-reviews, each pending stub (`<!-- loupe:stub:pending -->`) preserves that reviewer's prior completed section in the combined summary until its new result lands so a later `head-moved` skip never loses earlier findings.
6. After the last reviewer settles, the orchestrator runs the same final `checkSummaryFreshness` gate and combined summary update as batch mode (skipping the rewrite if every active reviewer was skipped). If the proactive ETag PR watcher (`packages/action/src/pr-watcher.ts`) confirms a head move (2 consecutive mismatched reads) or PR close/merge (immediate 1-read latch), `llmController` aborts active LLM calls immediately while `writeController` drains already-dispatched publishes under a 25s cap (5.5s on `SIGINT`/`SIGTERM`). Zero new reviews, thread mutations, or dismissals are admitted after the latch; only when `serialized-pr-lock: true` and the reason is `head-moved` (never `pr-closed`) does Loupe flush one final Class 1 combined summary preserving completed reviewers' watermarks and rendering aborted peers as `skipped` (modeled in `formal/superseded-termination/`).

On migration, old bot-authored per-reviewer summaries are tagged stale and best-effort minimized via GraphQL `minimizeComment(classifier: OUTDATED)` after the combined comment exists.

## Check run

After every `runReviews` (PR event or `@loupe review`), loupe publishes a
native **Loupe Review** check run on the reviewed head SHA. It needs
`checks: write`; without it (the default for many workflows, and every fork
PR's read-only token) loupe logs one `info` line and moves on. Any other API
error logs a `warn`. Neither changes the run's `status`, outputs, or exit code.

Conclusion mapping (first match wins):

| Condition | Conclusion |
| --- | --- |
| any blocker (inline, overflow, concern, 422-demoted, or carried in the summary row) or a `REQUEST_CHANGES` verdict | `action_required` |
| any reviewer failed, or the combined summary failed to post | `neutral` |
| any participating reviewer had degraded coverage (failed/invalid verification, diff-only fallback, dropped/fallback legs, malformed/salvaged output, or unavailable incremental history) | `neutral` |
| no reviewer reviewed anything (title-skipped, empty scope, no delta) | `neutral` |
| otherwise (at least one reviewer ran cleanly, zero blockers) | `success` |

`action_required` blocks merge if you make the check required; `neutral`
passes branch protection but stays visually distinct from `success`, so an
incomplete or degraded run never reads as a clean pass. When a run concludes
`neutral` due to degraded coverage, the check run title reports
`Review degraded` (with any active warning/nit counts, e.g.
`Review degraded (1 warning)`) and the summary renders a
`**Coverage degraded:** <reason>` line naming the degraded reviewer(s) and
cause.

Annotations: up to 50 (GitHub's per-request cap) from every published
reviewer's inline findings, **overflow** findings ranked out by `maxComments`,
and findings GitHub's review API rejected with **422** (demoted to summary
notes). Those last two never become inline review comments, so the check run
is the only place they render on the Files Changed diff. Severity maps
`blocker` -> `failure`, `warning` -> `warning`, `nit` -> `notice`. Annotations
are deduplicated by path, line, severity, and normalized title/body, ranked by
severity, and capped; titles are capped at 255 chars and messages at 4,000.
A 422 on the annotations retries once without them.

Skipped entirely (never annotates a stale or closed head): the PR closed or
merged before the summary, any reviewer withheld its findings
(`merged` / `closed` / `head-moved`), reviewers reviewed different heads,
or a final `checkPublishable` re-read right before the write finds the PR
closed or its head moved (this also covers title-skip runs). A run where no
reviewer published a head uses the prefetched PR head.

Counts also include blockers the merged combined summary still carries for this
run's reviewers (for example a prior unanchored blocker preserved across a
delta run) and whatever a failed reviewer confirmed before its publish threw
(accepted comments and a submitted `REQUEST_CHANGES`). An in-place severity
upgrade of a peer's finding counts once.

Upsert and in-progress lifecycle: once PR metadata is resolved and at least one
non-dry-run reviewer is scheduled to run (and `publishCheckRun` is enabled),
`runReviews` calls `@loupe/core`'s `createInProgressCheckRun` (best-effort,
fail-open on missing `checks: write` or API errors) to create a
`status: "in_progress"` check run on the prefetched head SHA and captures its
`checkRunId`. At completion (including when the combined summary fails to
post), `publishReviewCheckRun` receives `checkRunId` and updates that run in
place via `checks.update` (skipping `checks.listForRef` so a second run is
never created). If every reviewer is statically skipped before execution (title
rules, empty scope, or unmatched `whenChanged`), loupe skips creating an
`in_progress` run and publishes the completed check run directly. `runReviews`
also installs one-shot `SIGINT` and `SIGTERM` handlers (removed in `finally`)
that abort active reviewers immediately via `llmController`, drain in-flight
publishes and await best-effort `cancelled` check-run finalization in parallel
under a 5.5-second cap (`writeController`), and propagate the signal-specific
exit code (`130` for `SIGINT`, `143` for `SIGTERM`). At review start under `serialized-pr-lock: true`, a
background fail-open pass (`reconcileOrphanedInProgressCheckRuns`) cancels
strictly older PR-scoped `in_progress` Loupe check runs on prior commits and
the current head that were left behind by a prior `SIGKILL` (skipped when
`serialized-pr-lock` is `false` so a concurrent run cannot cancel a live
prior-head check run). If the PR closed, merged, or moved
head mid-run so `publishReviewCheckRun` withholds findings, or if an uncaught
exception or abort exits `runReviews` after `checkRunId` was created, a
fail-open `finally` fallback updates `checkRunId` out of `in_progress`
(`cancelled` on abort, termination signal, or PR close/merge/head move;
`failure` on uncaught errors, preserving the original error) so a run never
leaves a dangling `in_progress` check run on the PR. When `checkRunId` is not
supplied (for example on an all-skipped run or when `createInProgressCheckRun`
could not run), GitHub appends annotations on `checks.update`, so loupe only
updates an existing loupe-owned run (matched by `external_id`) when it has no
annotations; otherwise, or when the update is definitively refused
(403/404/422), it creates a new run. Check run writes disable Octokit retries;
on an ambiguous update failure (transient 5xx or network error), reconciliation
re-reads the run and retries `checks.update` at most once only when the run is
still `in_progress` with zero annotations, never retrying on 4xx or creating a
duplicate run, so a lost response never duplicates the run or its annotations.
The newest run per name is what the PR checks list and branch protection use.

## Review verdict

```mermaid
flowchart LR
    F[inline findings + concerns] --> B{any blocker?}
    B -->|yes| RC[REQUEST_CHANGES]
    B -->|no| I{any inline finding?}
    I -->|yes| CM[COMMENT]
    I -->|no| N[No review object, summary comment only]
```

- **`REQUEST_CHANGES`** counts as a blocking review in the PR UI until dismissed. Once a clean, complete, non-degraded, non-filtered run (or `@loupe dismiss` on the last blocker thread, including idempotent retries) clears every blocker, Loupe automatically dismisses its own stale `CHANGES_REQUESTED` reviews via `pulls.dismissReview` after verifying fail-closed gates: (1) strict actor resolution (`users.getAuthenticated`, falling back to `github-actions[bot]` only on HTTP 403) and exact actor matching on REST endpoints, (2) strict Loupe provenance via recorded review IDs in Loupe's own protected `<!-- loupe:state:... -->` summary footer (with legacy pure-marker / empty-body fallback allowed only on bot accounts `*[bot]` and never on shared non-bot PATs; under `priorComments: "delete"`, deleting all comments from a legacy empty-body review fails safe and leaves the review undismissed) plus per-scope isolation (when `commentScope` is set, dismissal only considers `CHANGES_REQUESTED` reviews recorded in that scope's summary and never dismisses another scope's blocking review; an unscoped workflow passing its own `combinedSummaryBody` excludes reviews stamped with any scoped marker, while PR-wide dismissal without `combinedSummaryBody` checks the latest combined summary of every scope on the PR), (3) zero active inline, overflow, concern, or 422-demoted blockers and zero failed, skipped, title-skipped, or filtered-out reviewers, (4) zero blocking, unanchored, degraded, or failed states across combined and active standalone summaries (carrying forward prior same-reviewer unanchored blockers across delta runs until a full run reassesses the PR, preserving absent blocking sections, and surviving the 65,000-character truncation cap via `<!-- loupe:state:... -->`; `@loupe dismiss` requires a parseable summary to exist), (5) PR-wide thread clearance across all resolved and unresolved Loupe threads (allowlisting only explicit `warning` and `nit`, failing closed on pagination truncation, and blocking if any resolved blocker/unknown-severity thread lacks Loupe or authorized collaborator clearance; open blocking threads count as cleared only for a bot account that GitHub reports `viewerCanResolve: false` for, with untruncated replies, when the latest Loupe reply is either a `@loupe dismiss` confirmation from an actor who still has write access or, on review-run dismissal only, a Loupe clearance (`✅ Verified fixed in <sha>`, `<!-- loupe:stranded-cleared sha=<headSha> -->`, or `<!-- loupe:dismissal-superseded sha=<headSha> -->`) whose SHA matches the run head (exact or >=7-char prefix) and that this same review run posted (in-run cleared thread IDs, `inRunClearedThreadIds`); older clearances from prior heads, prior runs at the same head (for example after a human resolve-then-reopen), or legacy markers without `sha=` fail closed, and `@loupe dismiss` dismissal never trusts bot clearances because no reviewer re-ran), and (6) live PR freshness (`checkPublishable` on `runHeadSha`) and PR-wide blocking-thread clearance revalidated immediately before each individual `pulls.dismissReview` call. Errors from `pulls.dismissReview` (403/422/network) log a warning and fail open so they never fail a run.
- **Never `APPROVE`.** A bot must not satisfy a required-approver rule.
- **Review body** carries only the invisible Loupe review marker (`<!-- loupe:review:<reviewer> sha=<head> -->`) on `REQUEST_CHANGES` reviews (even with inline comments) and body-only reviews, except in-place blocker-upgrade reviews where `submitRequestChangesReview` preserves `<!-- loupe:blocker-upgrade -->` so they never act as reviewer SHA checkpoints. Inline `COMMENT` reviews keep an empty body (`""`).
- **Idempotent `pulls.createReview` retry (ambiguous 5xx / network errors):** Review creation is not idempotent on GitHub, so every `pulls.createReview` call (in both `postReview` and `submitRequestChangesReview`) passes `request: { retries: 0 }` to disable Octokit's automatic retries. On a transient 5xx (500/502/503/504) or network/timeout error without an HTTP status, Loupe reconciles against GitHub before retrying: it lists existing PR reviews and review comments authored by the authenticated bot actor on `headSha`, matches already-landed inline findings by hidden `loupe:fid:` marker (with exact body fallback) and already-landed `REQUEST_CHANGES` reviews by Loupe review marker or exact body, records their IDs, skips retrying if everything already landed, and otherwise retries at most once with only the missing items. Reconciliation only adopts matching reviews for bot logins (`*[bot]` or `github-actions`) and fails closed for non-bot/shared-PAT actors so pre-existing human reviews can never gain Loupe provenance. Deterministic 4xx/422 errors keep existing own-PR fallback and 422 comment-anchor bisection unchanged. Reconciliation also fails closed (rethrows the original transient error without retrying `pulls.createReview`) if GitHub reads fail or any paginated reconciliation listing (`listReviews`, `listReviewComments`, or `listCommentsForReview`) hits the pagination truncation cap.

## Inline comment body

When the finding includes a `title`:

````markdown
#### 🔴 <finding title>
<sub>**Blocker** · `<reviewer>` · [View in diff](https://github.com/owner/repo/pull/N/files#diff-<sha256>R<line>)</sub>

<finding body with auto-linked repo citations>

> [!TIP]
> **Fix:** <optional trailing fix paragraph when no suggestion block is present>

```suggestion
<optional exact replacement code>
```

<details>
<summary>Referenced code: <code>other/file.ts:10-20</code></summary>

https://github.com/owner/repo/blob/<headSha>/other/file.ts#L10-L20

</details>

<details>
<summary>Verified repro (<code>&lt;optional command&gt;</code>)</summary>

```text
<optional failing output>
```

</details>

<details>
<summary>Prompt for AI agent</summary>

```text
<self-contained copyable prompt for coding agents>
```

</details>

<!-- loupe:fp:<16-hex> -->
<!-- loupe:model:flagged=<models>;verified=<verifier> -->
<!-- loupe:fid:<12-hex> -->
<!-- loupe:<reviewer> sha=<head> -->
````

When `title` is omitted:

````markdown
🔴 **Blocker** · `<reviewer>`

<finding body>

```suggestion
<optional exact replacement code>
```

<details>
<summary>Verified repro (<code>&lt;optional command&gt;</code>)</summary>

```text
<optional failing output>
```

</details>

<!-- loupe:fp:<16-hex> -->
<!-- loupe:model:flagged=<models>;verified=<verifier> -->
<!-- loupe:fid:<12-hex> -->
<!-- loupe:<reviewer> sha=<head> -->
````

- **Diff anchor link:** Titled inline comments include a direct `View in diff` link using GitHub's `#diff-<sha256(path)>R<line>` fragment in the `<sub>` line so readers jumping from notifications or the PR timeline land straight on the diff line.
- **Model attribution & consensus badges:** Inline comment subtitles (`<sub>...</sub>`) include model attribution when known: single-model runs show `` `model` `` (plus `` · verified by `verifier` `` when verified), majority-confirmed multi-model consensus shows ``🤝 <agreed>/<panel> (`model-a`, `model-b`)`` (e.g. `2/2` or `3/4`, plus optional `` · verified by `verifier` ``), and verified high-severity below-majority findings (`real: true`) show ``🔎 <agreed>/<panel> (`model-a`, ...) · verified by `verifier` `` (e.g. `1/2` or `2/4`). Summary and triage tables use a compact badge variant (`🤝 2/2`, `🔎 1/2 (model-a)`, `🔎 2/4 · verified`, or `🔎 1/2 · verified`). When at least one model is known, loupe also writes an optional `<!-- loupe:model:flagged=...;verified=... -->` marker between `loupe:fp` and `loupe:fid` carrying canonical model IDs (gateway prefix stripped, vendor preserved, e.g. `openai/gpt-5.4`) for `byModel` scorecard precision tracking. Both `parseLoupeThreadComment` and `normalizeFindingBody` strip consensus badges and model markers so thread parsing and `dismissalKey` matching remain unaffected.
- **Auto-linked citations & native permalink cards:** `path:line` / `path:start-end` / `path#Lline` mentions of changed files in the current PR (plus finding/note paths), outside fenced code blocks and existing links, are rewritten into clickable blob links at `headSha`. Up to 2 cross-file citations (including single-line references and ranges) are also placed as bare commit permalink URLs inside collapsed `Referenced code` `<details>` drawers so GitHub renders native syntax-highlighted code embeds on expand.
- **Tip callout for prose fixes:** When no committable `suggestion` is attached and the finding ends with a clean `**Fix:**` paragraph (no code fences or blockquotes), Loupe promotes that paragraph into a GitHub `[!TIP]` alert. When a `suggestion` exists, the `suggestion` block always stays top-level (never inside a blockquote or alert, where GitHub disables the Commit button).
- **Committable suggestions:** When a validated `suggestion` is present, loupe appends a GitHub `suggestion` fenced block using a dynamic backtick fence (3 backticks by default, or `maxBacktickRun + 1` backticks when the suggestion itself contains triple or longer backtick runs). Snapped lines, invalid/cross-hunk ranges, and no-op suggestions identical to the current RIGHT-side hunk text are stripped before posting. For TS/JS files when the head file is readable on disk, loupe also splices the suggested replacement at `startLine..line` into the full head file and parses both original and patched files with `oxc-parser`; if the patched file has more syntax errors than the original (`patchedErrors > originalErrors`), the `suggestion` block is dropped with a warning while keeping the finding and its prose fix intact.
- **Verified repro proof blocks:** In agentic mode (with a valid checkout) on CLI harnesses with shell access (`whip`, `claude`, `codex`), the verification pass may confirm a kept blocker or warning with a fast read-only or ephemeral command and attach `proof: { command, output }`. The built-in `pi` harness runs its agentic verifier with read-only repository tools (no shell execution), so it does not emit command-backed `proof` blocks. Loupe renders it after any suggestion block as a collapsible `<details><summary>Verified repro (<code>...</code>)</summary>...</details>` block (HTML-escaped command, dynamic backtick fence around output, embedded loupe markers stripped). Headless passes cannot run commands against the checkout and strip any model-emitted `proof` blocks before posting.
- **Copyable AI agent prompt drawer:** Inline comments normally include a collapsed `Prompt for AI agent` `<details>` block containing a fenced `text` prompt (one-click copy on GitHub) with file, line range, severity, diagnosis, and repro command; Loupe may omit this optional drawer when enforcing the 65,000-character inline comment cap.
- **Collision-proof thread URL matching (`loupe:fid`) and stable code-context fingerprints (`loupe:fp`):** Every posted inline comment carries a deterministic 12-hex `<!-- loupe:fid:<hash> -->` comment (for URL matching) and a stable 16-hex `<!-- loupe:fp:<hash> -->` fingerprint hashed from normalized `path`, enclosing symbol, the normalized reported line plus 2 neighboring context lines, and stable normalized category / sorted anchor-token identity (never `severity`, `title`, or `body`). `postReview` resolves `#discussion_r...` URLs via 3-tier matching (`fid` -> exact body -> line fallback) with a `pulls.listReviewComments` fallback, and combines `loupe:fp` with a semantic similarity check so threads stay stable across >15-line shifts when surrounding context is unchanged without cross-matching distinct issues on the same line (falling back to body/title similarity within ±15 lines when neighboring context changed).
- **Multi-line anchors:** When a finding includes a validated `startLine < line` inside the same contiguous RIGHT-side diff hunk, `pulls.createReview` sends `start_line: startLine` and `start_side: "RIGHT"` alongside `line` so the comment (and any suggestion block) spans `startLine..line`.
- **Dismissal matching:** Severity emoji: 🔴 blocker, 🟡 warning, 🔵 nit. `normalizeFindingBody` strips collapsible Loupe drawers (Verified repro, Referenced code, Prompt for AI agent), rendered `suggestion` fenced blocks (3+ backticks), GitHub Alert prefixes (`> [!TIP]`), Loupe citation blob links, `fid` markers, both current header formats (including `View in diff`), legacy `🔴 **blocker**` prefixes, and markers so `dismissalKey` stays identical with or without citation enrichment, suggestions, or proof blocks while keeping distinct arbitrary Markdown link destinations separate.

## Summary comment body

In multi-reviewer runs, loupe publishes one combined summary comment with:

1. An aggregate verdict header (`## 🔍 Loupe review · ...`, or `## 🔍 Loupe review (<scope>) · ...` when `commentScope` is set) plus a single top-level GitHub Alert banner (`[!CAUTION]` when blockers exist, `[!IMPORTANT]` when a reviewer failed or ran degraded, omitted on clean PRs).
2. A priority-sorted overview table for reviewers that ran, failed, or were skipped (inserting a conditional `Model` column right after `Reviewer` whenever any displayed row has primary or panel model metadata, showing a 1-line `Summary` takeaway, and adding a `Commit` column only when reviewers span multiple SHAs; if every reviewer is `Not run`, the table is omitted in favor of a single quiet line).
3. A non-interactive re-review progress strip (`Incremental since \`prev123\` (\`compare\`): ✅ N resolved on PR · ⬜ M open`, or `Review progress: ...`) when the reviewed SHA advances or resolved threads exist. Never uses interactive task checkboxes.
4. A unified cross-reviewer **Findings to address** (`#### Findings to address`) triage table sorted by severity (`Severity | Finding | Location | Reviewer`), linking directly to `#discussion_r...` inline threads and `#diff-...` anchors, with ensemble consensus (`🤝 2/2` / `🔎 1/2 · verified`), `` `suggestion` ``, and `` `verified repro` `` chips plus a compact `<sub>💡 ...</sub>` batch-apply tip when 2+ non-overlapping suggestions exist.
5. Expanded sections for reviewers that are not clean-collapsible (any reviewer with inline findings, concerns, off-diff notes, dropped/capped notes, failures, degraded runs, model-emitted Mermaid diagrams, or `<details>` tags in its summary). In combined multi-reviewer summaries (`combined: true`), each reviewer section omits the redundant per-reviewer findings table so the unified top `#### Findings to address` Triage Cockpit stays the single scannable findings table while each reviewer section keeps its brief takeaway, PR-level concerns, Blast radius map, and `Run details` drawer (including optional compact duration/token/cache runtime metadata when supplied). Concerns render as severity-matched native GitHub Alerts (`[!CAUTION]`, `[!WARNING]`, `[!NOTE]`). When an expanded reviewer did not emit its own Mermaid diagram, Loupe attaches a deterministic **Blast radius map** (`flowchart LR`) built from changed files, external callers, `elevated`/`high` churn hotspots, and findings whenever external callers exist, `elevated`/`high` churn hotspots exist, or the diff spans at least 4 files (in both agentic and headless runs). High-risk maps (a blocker file paired with external callers or an `elevated`/`high` churn hotspot) auto-open (`<details open>`); lower-risk maps stay collapsed (`<details>`). Clean-collapsible reviewers stay grouped inside `Passed reviewer details`.
6. One grouped `<details>` drawer for all passed (clean) reviewers. When a reviewer's candidate findings were all removed by post-LLM filters (for example verification, cross-reviewer dedup, human dismissal, profile, or out-of-scope filtering) and no findings, concerns, or off-diff notes remain, both the overview `Summary` cell and the reviewer's body lead with a synthesized `No remaining issues (...)` verdict instead of the stale pre-filter bug summary, preserving the original pre-filter text as a quote or collapsed note.
7. An aggregate collapsed `Prompt for AI agent (N open findings)` copyable drawer when persisted inline findings exist in the unified triage table (concern-only or overflow-only sections do not produce the drawer).
8. A quiet footer listing `Not run` reviewers, the shared reviewed commit link, and a `<kbd>@loupe fix</kbd>` / `<kbd>@loupe</kbd>` hint (`<kbd>@loupe fix</kbd>` only when open findings exist). During assembly, a 62,000-character budget drops optional outer drawers first, shrinks the triage table, and compacts oversized sections; a final 65,000-character guard in `upsertCombinedSummary` bounds the refreshed body plus retained markers, preserving `<!-- loupe:summary:* -->` and `<!-- loupe:summary:combined -->` (or `<!-- loupe:summary:combined:<scope> -->` when `commentScope` is set) whenever the marker set itself fits within the budget.

On incremental runs, unchanged reviewers' prior sections are preserved and the layout + overview table are rebuilt so preserved rows show `_(unchanged)_` and mixed commit SHAs surface cleanly.

````markdown
## 🔍 Loupe review · 🔴 1 blocker · 🟡 2 warnings

> [!CAUTION]
> **Merge blocked:** 1 blocker found across 2 reviewers. Address blockers before merging.

| Reviewer | Model | Verdict | Scope | Summary |
| --- | --- | --- | --- | --- |
| **side-effects** | `model-a` + `model-b` | 🔴 1 · 🟡 2 | 4 files | Found one blocker in webhook handling. |
| **code** | `model-a` | ✅ No issues | 4 files | No regressions across auth or billing. |

<sub>Incremental since `prev123` ([`compare`](compare-url)): ✅ 2 resolved on PR · ⬜ 3 open</sub>

#### Findings to address

| Severity | Finding | Location | Reviewer |
| --- | --- | --- | --- |
| 🔴 Blocker | [Webhook write runs outside transaction](thread-url) `suggestion` `verified repro` | [`src/webhook.ts:84`](diff-url "packages/billing/src/webhook.ts:84") | `side-effects` |
| 🟡 Warning | [Backoff delay is uncapped when Retry-After is absent](thread-url) `suggestion` | [`src/retry.ts:41`](diff-url "packages/billing/src/retry.ts:41") | `side-effects` |

<sub>💡 2 committable suggestions can be applied together via <strong>Add suggestion to batch</strong> in Files changed.</sub>

### side-effects · 🔴 1 · 🟡 2 · 4 files

<concise verdict from the agent>

#### PR-level concerns

> [!WARNING]
> 🟡 **<title>**
>
> <detail>

#### Highlights
- ✅ ...

```mermaid   (if the agent returned a diagram; otherwise a deterministic Blast radius map <details> drawer when external callers, elevated/high hotspots, or 4+ changed files exist, auto-opened for blocker+caller/elevated-or-high-hotspot maps)
...
```

<details><summary>Other notes (n)</summary> off-diff findings with clickable blob links </details>

<details><summary>Run details · k checks</summary> checked callers/absence notes + model / mode / verification / scope / non-zero filtered counts / conditional Ensemble degradation row (naming dropped `degradedLegs` including failed verifiers prefixed with `verify:`, plus diff-only `fallbackLegs` with `@harness`/`@reasoning` voter qualifiers preserved) / optional `Shards` row (when sharded, appending `(⚠️ N uncovered file(s))` when any focus file has zero surviving coverage, which degrades the run and blocks baseline advancement) / optional `Coverage` row (non-sharded defensive case when `uncoveredFiles > 0`) / optional `Turn-capped` row (when a non-inlined leg hit turn-limit wrap-up, which degrades the run, holds baseline advancement on attempt 1, and advances `sha=` on consecutive turn-cap-only attempt 2 while staying degraded so large PRs cannot loop forever) / optional runtime metrics </details>

<sub>Commit: [`abc1234`](link)</sub>

<details>
<summary>✅ Passed reviewer details (<code>code</code>)</summary>

#### **code** · 4 files

<concise verdict + optional Checked list + compact metadata footer>

</details>

<details>
<summary>Prompt for AI agent (2 open findings)</summary>

```text
Address the open review findings below in severity order:
...
```

</details>

<sub>Not run (no files in scope): `migrations`</sub>

<sub>Reviewed [`abc1234`](link) · Use <kbd>@loupe fix</kbd> to address open findings, or mention <kbd>@loupe</kbd> to ask about this PR.</sub>
````

Standalone single-reviewer runs (`deferSummary: false`) render the same expanded structure under `## 🔍 Loupe · <reviewer> · <verdict>` with the clickable findings table, `Run details`, and `<sub>Reviewed [\`abc1234\`](link) · ...</sub>` plus `<!-- loupe:summary:<reviewer> sha=<head> -->` (or `<!-- loupe:summary:<scope>:<reviewer> sha=<head> -->` when `commentScope` is set). Ad-hoc scope-filtered (`--dir`) standalone runs instead post a separate comment ending with `<!-- loupe:scoped-summary:<reviewer> [sha=<head>] -->` (or `<scope>:<reviewer>`) and a `<!-- loupe:state:... -->` footer, leaving the authoritative reviewer-wide summary and incremental checkpoint untouched; `dismissStaleLoupeRequestChanges` reads active scoped summaries for blockers and `reviewIds` (counting them toward `requireSummary`), and subsequent unfiltered full reviews, standalone scope-clearances, or `upsertCombinedSummary` calls transfer their `reviewIds` (and carry any unanchored blockers on delta/degraded runs) before marking them `<!-- loupe:summary:stale -->`. On degraded runs (in both combined and standalone summaries), the visible footer still links to the attempted `<head>`, while the hidden summary marker writes `<!-- loupe:summary:<reviewer> [sha=<priorCompleteSha> ]degraded=1 attemptedSha=<head> -->` (or `<scope>:<reviewer>` when scoped, preserving the prior complete baseline `sha=` when one exists, or omitting `sha=` on a degraded first run) so the next push reassesses uncovered files instead of advancing the incremental baseline to `<head>`. Zero-value filter counters are omitted from `Run details`.

In ensemble mode, minority findings sit in a second `<details>` block titled "Lower-confidence findings (raised by a minority of models)".

## Author guard

A marker in a comment body is not proof loupe wrote it. A person quoting a loupe comment carries the marker too. Every "is this mine" check pairs the marker with the login from `users.getAuthenticated`, falling back to `github-actions[bot]` only on HTTP 403 (installation / `GITHUB_TOKEN` auth). Transient 401/5xx/network errors are not cached as `github-actions[bot]` and propagate so subsequent calls retry (and stale-review dismissal fails closed on any non-403 `/user` error). Only comments under the verified login are deleted or read for the last-reviewed SHA.

## What happens to prior inline comments

Policy `priorComments`, default `resolve`:

| Policy    | Effect on this reviewer's earlier threads                                                                                                                                        |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `resolve` | Reconciles threads statefully: still-unfixed threads stay open (preserving human discussion; upgraded root comments are edited in place without attaching committable suggestions unless the thread is live at the exact same single target line, and trigger `REQUEST_CHANGES` when promoted to `blocker`), while threads no longer present on reassessed files receive a `✅ Verified fixed in \`<shortSha>\`.` reply on non-degraded incremental runs when incremental line diff data (`priorSha..headSha`, computed only when `priorComments: "resolve"` has open prior threads to reconcile, via authenticated path-scoped local `git --literal-pathspecs diff` in bounded chunks of up to 200 paths / 32 KiB so partial clones with `persist-credentials: false` can lazily fetch promisor blobs and failing closed if any chunk fails, falling back to `repos.compareCommits` patches when local git diff is unavailable and failing closed on truncated or omitted patches) is available and their anchored lines were touched (or the thread became `Outdated` on a new commit) and that SHA has not already been reported; other fixed threads resolve silently. Loupe attempts `resolveReviewThread` directly even when GitHub reports `viewerCanResolve: false` (since `GITHUB_TOKEN` with `pull-requests: write` and optional `contents: write` can still resolve threads). For reopened threads carrying an older `@loupe dismiss` marker, loupe posts `Verified fixed` or `loupe:dismissal-superseded` before resolving and leaves the thread open if invalidation fails. If GraphQL rejects `resolveReviewThread` on a `viewerCanResolve: false` thread with a permission `FORBIDDEN` (excluding HTTP 403 rate limits), loupe latches the forbidden state for remaining `viewerCanResolve: false` threads in that run (never skipping `viewerCanResolve: true` or re-anchored `Outdated` threads), still posts `✅ Verified fixed` replies (once per thread while it stays unresolvable), and logs at most one deduplicated warning per run (`pull-requests: write` and `contents: write`, or `priorComments: "delete"`). Stranded threads (file no longer changed in the PR, or the reviewer's scope cleared) are also attempted via `resolveReviewThread`; if resolution fails with permission `FORBIDDEN` (or after the `viewerCanResolve: false` forbidden latch trips), they get one idempotent `✅ Cleared (<reason>). <!-- loupe:stranded-cleared sha=<headSha> -->` reply (`cleanupPriorComments` / `postStrandedClearedReply`, skipped when a supersede reply was just posted or when the latest Loupe reply is already a bot clearance such as `Verified fixed`, stranded-cleared, or dismissal-superseded unless an active Loupe `CHANGES_REQUESTED` review still needs a fresh in-run `headSha` clearance on a blocking thread) and emit the single deduplicated per-run cannot-resolve warning (with a non-warning info line for `viewerCanResolve: false` stranded threads when at least one stranded-cleared reply succeeded). Legacy `<!-- loupe:stranded-cleared -->` markers without `sha=` are still recognized for detection and sanitization but never count as fresh clearance. A still-active thread (claimed by a current finding and not `Outdated`) whose latest Loupe reply is a clearance (`✅ Verified fixed`, stranded-cleared, dismissal-superseded) or a `@loupe dismiss` confirmation gets a re-flag reply `<!-- loupe:reopened -->` + ``Still present in `<shortSha>`.`` (`formatReflagReply`, from `toReflag` in `reconcilePriorThreads`) so stale-review dismissal can no longer trust that stale clearance. If GitHub rejects an inline comment anchor with a comment-location HTTP 422 in a multi-comment batch, loupe bisects the batch and demotes only the unanchorable finding(s) to off-diff summary notes (PR-wide 422 errors such as missing commit SHAs rethrow without advancing the summary marker). Threads resolved by loupe cleanup without a Loupe-authored `loupe:dismissed-by` marker, another bot, an unattributed actor, or a user without `write`/`maintain`/`admin` repository permission do **not** suppress future findings. Threads resolved directly or via `@loupe dismiss [reason]` by a human with `write`, `maintain`, or `admin` permission suppress future matching findings across inline comments, lower-confidence minority findings, and off-diff notes (stable `loupe:fp` fingerprint, exact `dismissalKey`, or same-path ±15 lines with trigram similarity ≥ 0.45) and pass replies from authorized collaborators or the authorized resolver (excluding bots and unauthorized commenters) as fenced context. |
| `delete`  | Comment is deleted.                                                                                                                                                              |
| `keep`    | Nothing is touched. New comments accumulate.                                                                                                                                     |

Scope, for `resolve` and `delete`:

- **Full run:** every loupe-rooted thread with this reviewer's marker on a currently in-scope file.
- **Incremental run:** only those on the reassessed files. Threads on files unchanged since the last review stay.
- **History lookup failed:** nothing. The review is posted as a full run and the prior threads stay.
- **Never:** the summary comment (updated in place), reviews themselves (GitHub does not allow deleting reviews), human-rooted threads, other reviewers' threads.

Order: snapshot the eligible prior threads, post re-flag replies on still-active threads carrying a stale clearance (fail closed: a missing root comment ID or reply API, or a failed reply, throws before anything else publishes, so no in-place edit or new inline finding is posted, this reviewer's summary marker does not advance, the reviewer reports a failure that blocks stale-review dismissal, and the next run retries), apply any in-place root edits for genuine kept-thread upgrades (`pulls.updateReviewComment`), post the new review and summary, then resolve or delete only the remaining snapshot entries. If an in-place severity-escalation edit on a reviewer's own kept thread fails, loupe falls back to posting a fresh inline review comment for that finding so the escalation is not lost. A failed post leaves prior threads open and untouched aside from any kept-thread root comments already upgraded in place. Each resolve or delete fails independently and never falls back to the other action.

Next: [First run vs later runs](./first-vs-incremental.md).

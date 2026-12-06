# GitHub objects

Three kinds of object, all owned by loupe's TypeScript, never by the agent.

| Object                         | API                                                                                                                               | Per run                                                | Marker                                                                     |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ | -------------------------------------------------------------------------- |
| Pull request review            | `pulls.createReview`                                                                                                              | 0 or 1, only if there are inline findings or a blocker | `<!-- loupe:<reviewer> sha=<head> -->` in the body when no inline comments |
| Inline review comment          | created inside the review above; prior ones resolved via GraphQL `resolveReviewThread` (or deleted, or kept, per `priorComments`) | n                                                      | Same marker appended to every comment body                                 |
| Combined summary issue comment | `issues.createComment` first time, `issues.updateComment` after                                                                   | exactly 1, updated after all reviewers finish          | `<!-- loupe:summary:combined -->`, plus each reviewer's SHA marker         |

`<reviewer>` is the reviewer's `name` (or `default` with no config). Inline objects remain reviewer-specific; the single combined summary preserves each reviewer's `<!-- loupe:summary:<reviewer> sha=<head> -->` marker for incremental history.

## The posting sequence

This page expands the **Post review and summary** box in [A review run](./review-run.md#pipeline). Right before publishing, a batch freshness check gates each distinct reviewed `headSha` once (skipping publish if the PR has merged, closed, or had its head move since the review fetched the PR) and refreshes resolved loupe threads once across the batch so threads resolved mid-run by a human are still suppressed at publish time. Each reviewer then filters findings against resolved threads (exact `dismissalKey` match or same file within ±15 lines with trigram similarity ≥ 0.45), snapshots eligible prior threads, posts any required inline review, and resolves, deletes, or keeps that snapshot according to `priorComments`. After all parallel reviewers finish, a lighter check gates the combined summary against a merge or close (and skips rewriting when every active reviewer was skipped for `head-moved`, preserving the last valid summary). On migration, old bot-authored per-reviewer summaries are removed after the combined comment exists.

## Review verdict

```mermaid
flowchart LR
    F[inline findings + concerns] --> B{any blocker?}
    B -->|yes| RC[REQUEST_CHANGES]
    B -->|no| I{any inline finding?}
    I -->|yes| CM[COMMENT]
    I -->|no| N[No review object, summary comment only]
```

- **`REQUEST_CHANGES`** counts as a blocking review in the PR UI until dismissed. A later run with no blockers posts a `COMMENT` review, which does not dismiss the earlier request. Dismiss it by hand.
- **Never `APPROVE`.** A bot must not satisfy a required-approver rule.
- **Review body** is empty when there are inline comments. GitHub requires some body when there are none, so a blocker-only review carries just the marker.

## Inline comment body

When the finding includes a `title`:

````markdown
#### 🔴 <finding title>
<sub>**Blocker** · `<reviewer>`</sub>

<finding body>

```suggestion
<optional exact replacement code>
```

<!-- loupe:<reviewer> sha=<head> -->
````

When `title` is omitted:

````markdown
🔴 **Blocker** · `<reviewer>`

<finding body>

```suggestion
<optional exact replacement code>
```

<!-- loupe:<reviewer> sha=<head> -->
````

- **Committable suggestions:** When a validated `suggestion` is present, loupe appends a GitHub `suggestion` fenced block using a dynamic backtick fence (3 backticks by default, or `maxBacktickRun + 1` backticks when the suggestion itself contains triple or longer backtick runs). Snapped lines, invalid/cross-hunk ranges, and no-op suggestions identical to the current RIGHT-side hunk text are stripped before posting.
- **Multi-line anchors:** When a finding includes a validated `startLine < line` inside the same contiguous RIGHT-side diff hunk, `pulls.createReview` sends `start_line: startLine` and `start_side: "RIGHT"` alongside `line` so the comment (and any suggestion block) spans `startLine..line`.
- **Dismissal matching:** Severity emoji: 🔴 blocker, 🟡 warning, 🔵 nit. `normalizeFindingBody` strips rendered `suggestion` fenced blocks (3+ backticks), both current header formats, legacy `🔴 **blocker**` prefixes, and markers so `dismissalKey` stays identical with or without a suggestion block.

## Summary comment body

In multi-reviewer runs, loupe publishes one combined summary comment with:

1. An aggregate verdict header (`## 🔍 Loupe review · ...`).
2. A priority-sorted overview table for reviewers that ran, failed, or were skipped (showing a 1-line `Summary` takeaway and adding a `Commit` column only when reviewers span multiple SHAs; if every reviewer is `Not run`, the table is omitted in favor of a single quiet line).
3. Expanded sections only for reviewers with findings, concerns, notes, failures, diagrams, or degraded runs, with a severity-sorted clickable **Findings** table linking straight to each posted `#discussion_r...` inline thread (falling back to commit blob links when needed) using compact disambiguated paths.
4. One grouped `<details>` drawer for all passed (clean) reviewers.
5. A quiet footer listing `Not run` reviewers, the shared reviewed commit link, and a context-aware `@loupe` hint (`@loupe fix` only when open findings exist).

On incremental runs, unchanged reviewers' prior sections are preserved and the layout + overview table are rebuilt so preserved rows show `_(unchanged)_` and mixed commit SHAs surface cleanly.

````markdown
## 🔍 Loupe review · 🔴 1 blocker · 🟡 2 warnings

| Reviewer | Verdict | Scope | Summary |
| --- | --- | --- | --- |
| **side-effects** | 🔴 1 · 🟡 2 | 4 files | Found one blocker in webhook handling. |
| **code** | ✅ No issues | 4 files | No regressions across auth or billing. |

### side-effects · 🔴 1 · 🟡 2 · 4 files

<concise verdict from the agent>

#### PR-level concerns

##### 🟡 <title>

<detail>

| Severity | Location | Finding |
| --- | --- | --- |
| 🔴 Blocker | [`src/webhook.ts:84`](thread-url "packages/billing/src/webhook.ts:84") | Webhook write runs outside transaction |
| 🟡 Warning | [`src/retry.ts:41`](thread-url "packages/billing/src/retry.ts:41") | Backoff delay is uncapped when Retry-After is absent |

#### Highlights
- ✅ ...

```mermaid   (only if the agent returned a diagram)
...
```

<details><summary>Other notes (n)</summary> off-diff findings with clickable blob links </details>

<details><summary>Run details · k checks</summary> checked callers/absence notes + mode / verification / scope / non-zero filtered counts </details>

<sub>Commit: [`abc1234`](link)</sub>

<details>
<summary>✅ Passed reviewer details (<code>code</code>)</summary>

#### **code** · 4 files

<concise verdict + optional Checked list + compact metadata footer>

</details>

<sub>Not run (no files in scope): `migrations`</sub>

<sub>Reviewed [`abc1234`](link) · Use `@loupe fix` to address open findings, or mention `@loupe` to ask about this PR.</sub>
````

Standalone single-reviewer runs (`deferSummary: false`) render the same expanded structure under `## 🔍 Loupe · <reviewer> · <verdict>` with the clickable findings table, `Run details`, and `<sub>Reviewed [\`abc1234\`](link) · ...</sub>` plus `<!-- loupe:summary:<reviewer> sha=<head> -->`. Zero-value filter counters are omitted from `Run details`.

In ensemble mode, minority findings sit in a second `<details>` block titled "Lower-confidence findings (raised by a minority of models)".

## Author guard

A marker in a comment body is not proof loupe wrote it. A person quoting a loupe comment carries the marker too. Every "is this mine" check pairs the marker with the login from `users.getAuthenticated`, or `github-actions[bot]` when that call fails, which it does for the default Actions token. Only comments under that login are deleted or read for the last-reviewed SHA.

## What happens to prior inline comments

Policy `priorComments`, default `resolve`:

| Policy    | Effect on this reviewer's earlier threads                                                                                                                                        |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `resolve` | Thread is resolved for cleanup/history retention (visible under "Show resolved"). Threads resolved by loupe itself, another bot, or an unattributed actor do **not** suppress future findings. Only threads resolved by an attributable human suppress future matching findings (exact `dismissalKey` or same-path ±15 lines with trigram similarity ≥ 0.45) and pass replies as fenced context. Threads the token cannot resolve are left open with a warning. |
| `delete`  | Comment is deleted.                                                                                                                                                              |
| `keep`    | Nothing is touched. New comments accumulate.                                                                                                                                     |

Scope, for `resolve` and `delete`:

- **Full run:** every loupe-rooted thread with this reviewer's marker on a currently in-scope file.
- **Incremental run:** only those on the reassessed files. Threads on files unchanged since the last review stay.
- **History lookup failed:** nothing. The review is posted as a full run and the prior threads stay.
- **Never:** the summary comment (updated in place), reviews themselves (GitHub does not allow deleting reviews), human-rooted threads, other reviewers' threads.

Order: snapshot the eligible prior threads, post the new review and summary, then clean up only the snapshot. A failed post leaves the old comments in place. Each resolve or delete fails independently and never falls back to the other action.

Next: [First run vs later runs](./first-vs-incremental.md).

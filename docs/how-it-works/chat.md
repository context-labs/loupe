# @loupe chat

A PR comment containing `@loupe` (case-insensitive, word boundary) from a trusted author starts the chat job. Review-thread comments count too. The text after the mention is the instruction.

The chat handler default-denies: before any dispatch, it drops bot commenters and any comment unless the author's association is `OWNER`, `MEMBER`, or `COLLABORATOR` **and** GitHub's collaborator permission API confirms real push access (`admin`, `maintain`, or `write`) on the repository (logged, no reply; fails closed on API errors). The workflow `if:` and pre-secret gate carry the same checks, so an untrusted or bot author is stopped even if a consuming workflow omits them.

For every non-`help` command (`review`, `fix`, `dismiss`, and `<question>`), loupe then fetches the PR and enforces a fail-closed same-repository guard (`head.repo.full_name === base.repo.full_name`, matching `owner/repo` case-insensitively and rejecting deleted forks where `head.repo` is `null`) **before** posting an ack, loading reviewers, collecting findings, resolving credentials, or checking out the PR head.

## Dispatch

```mermaid
flowchart TD
    B[comment body] --> A{non-bot trusted author with admin/maintain/write?}
    A -->|no| X[ignore]
    A -->|yes| M{contains @loupe?}
    M -->|no| X[ignore]
    M -->|yes| I[instruction = body minus mention]
    I --> H{empty or starts with help}
    H -->|yes| HELP[post help reply]
    H -->|no| PR[fetch PR & check same-repo head]
    PR -->|fetch throws| ERR[post ⚠️ failure reply]
    PR -->|fork / missing repo| FORK[post fork refusal reply]
    PR -->|same-repo| D{starts with dismiss}
    D -->|yes| DIS[verify Loupe thread, resolve thread, then reply with loupe:dismissed-by marker]
    D -->|no| R{starts with review}
    R -->|yes| ACK1[post 🔍 ack] --> RD{exactly review delta}
    RD -->|yes| RVD[runReviews full = false: incremental]
    RD -->|no| RV[runReviews full = true]
    RV --> EDIT[edit ack into completion line: head SHA, active verdicts, not-run reasons + grouped out-of-scope line]
    RVD --> EDIT
    R -->|no| F{starts with fix}
    F -->|yes| ACK2[post 🔧 ack] --> FT{inline review thread}
    FT -->|no| FB{exactly fix blockers}
    FB -->|yes| FIXB[runFix: open blocker findings only]
    FB -->|no| FIX[runFix: all open findings, or the explicit instruction]
    FT -->|yes| FG{bare / all / blockers and context missing, finding resolved or unverifiable, or not a blocker on fix blockers}
    FG -->|yes| FREF[reply without editing]
    FG -->|no| FIXT[runFix: this thread only]
    FIXB -->|pushed| FIXR[in-process incremental re-review full = false with preloaded trusted config + update reply; non-fatal fallback to @loupe review delta]
    FIX -->|pushed| FIXR
    FIXT -->|pushed| FIXR
    F -->|no| Q[free-form question with inline thread context when triggered in a review thread]
    DIS -->|throws| ERR
    RV -->|throws| ERR
    RVD -->|throws| ERR
    FIX -->|throws| ERR
    FIXB -->|throws| ERR
    FIXT -->|throws| ERR
    Q -->|throws| ERR
```

When triggered from a `pull_request_review_comment` event (an inline review thread), loupe loads the thread's metadata (`path`, `line`, `diff_hunk`, root comment, and discussion replies) and posts replies **in-thread** via `pulls.createReplyForReviewComment` (editing its own inline reply in place for ack updates). For prompt safety, only Loupe's own finding body and replies (or non-Loupe root comments) authored by non-bot humans with verified repository push access (`OWNER`/`MEMBER`/`COLLABORATOR` plus `admin`/`maintain`/`write` permission, failing closed on missing `authorAssociation` or API errors) are included in chat/fix prompts; remaining thread context is wrapped in an untrusted-data fence. Top-level `issue_comment` mentions keep replying as top-level PR issue comments. This repo's `.github/workflows/loupe-chat-run.yml` forwards the inline review-comment payload fields (`in_reply_to_id`, `path`, `line`, `original_line`, `diff_hunk`, `html_url`) so dispatched chat runs have full thread context. The review pipeline reconciles prior inline threads statefully according to `priorComments`.

## `@loupe review` and `@loupe review delta`

Same pipeline as a push, with `full` forced (`@loupe review full` is equivalent). The exact command `@loupe review delta` runs the same flow with `full: false`, so loupe re-reviews incrementally (only what changed since its last reviewed SHA) instead of forcing a full review. See [First run vs later runs](./first-vs-incremental.md#forced-full-run). After the shared same-repository PR check passes, loupe posts the "🔍 On it" ack, checks that the PR is still open (short-circuiting with a closure notice if it is already merged or closed), loads configured reviewers from the trusted base-branch checkout, and switches the checkout to the PR head (`pull/<n>/head`, with a direct SHA fallback) so agentic reviewers read the PR's actual code rather than the default branch. If the checkout cannot be switched to the PR head, loupe falls back to headless review and verification in an isolated empty temp directory (`checkoutValid: false`, skipping skills, call-site/formal-spec scans, and `verify-command`) rather than inspecting stale base-branch files. All configured reviewers run in parallel. In default batch mode, all reviewers finish producing and then publish in dedup-safe waves (publishing independent winners first, running post-publish suppression and in-place upgrades against confirmed findings, restoring findings to surviving peers if a publisher fails, and falling back to publishing the first remaining reviewer unsuppressed on cyclic overlaps) before updating one combined summary in place; with opt-in streaming mode (`streamingPublication: true` and 2+ active reviewers), each reviewer publishes through the serialized post-publish dedup queue as soon as it finishes and updates the combined summary progressively (`⏳ Running` rows for peers still in flight, preserving prior completed sections on re-reviews) before the final combined summary update. When the run finishes the "🔍 On it" ack is edited into a completion reply showing the head SHA, bolded verdicts for reviewers that had files in scope (including model chips such as ``(`model`)`` or ``(`model-a` + `model-b`)`` whenever model metadata is present), and a single quiet `Not run (no files in scope)` line listing any out-of-scope reviewers (or a single `Nothing to review` notice listing the configured directories and out-of-scope reviewers when every reviewer is out of scope). A reviewer that did not review (skipped by a PR title rule, or an incremental run with no new in-scope changes since the last review) is listed as `➖ not run (<reason>)` rather than `✅ No issues`; when no in-scope reviewer ran, the reply opens with `⏭️ Re-review of <sha> skipped: no reviewer ran.` and makes no claim that the combined summary was updated. If one or more reviewers ran but the PR head moved (or the PR closed/merged) before final combined-summary publication, the freshness gate withholds the final summary write and the ack reports that the existing summary was left unchanged rather than updated in place. A reviewer that fails is represented in the combined summary and posts its own failure comment when the PR is still open (skipped if the PR is already merged or closed, failing open on PR-status API errors); the job exits nonzero.

## `@loupe <question>`

After the shared same-repository PR check passes, loupe resolves provider credentials, fetches the PR and its changed files, and attempts a detached checkout of `pull/<n>/head` at the PR's head SHA (using hook-disabled, fsmonitor-disabled, secret-stripped git invocations). To prevent prompt-injected PR comments from shell-reading provider credentials, `@loupe <question>` and `@loupe fix` automatically route shell-capable CLI harnesses (`whip`, `claude`, `codex`) through the shell-free in-process `pi` harness (which exposes no bash tool and keeps credentials strictly inside the in-process HTTP client) and fence the PR comment text in `<untrusted-pr-comment>` tags with non-delegable credential boundaries. When the checkout succeeds, loupe writes the full PR diff to a temp file and runs an agentic read-only call (`readOnly: true`, capped at 10 turns) with read access to the PR checkout so it can inspect surrounding files and answer from the actual PR code.

When a matching checkout is unavailable (for example, fetch or checkout fails), loupe falls back to a headless call in an isolated empty temp directory with no repo access and an inline diff bounded to 180,000 characters (prioritizing source files ahead of tests/generated/lockfiles, with an omitted-file summary). No reviewer guidance, skills, or conventions are included. When triggered inside a review thread, the prompt includes that thread's file, line, `diff_hunk`, original finding, and bounded, authorized discussion history (GraphQL thread fetches skip missing/bot authors and untrusted `authorAssociation` outside `OWNER`/`MEMBER`/`COLLABORATOR`, disable the 50-reply cap so all association-eligible replies within the GraphQL comment-page bound are evaluated, verify non-bot repository push access (`admin`/`maintain`/`write`, failing closed, cached per login) for every reply in both chat and `@loupe fix`, exclude the triggering reply, cap each reply at 1,500 chars, and retain the latest 10 authorized replies; when falling back to REST, verified Loupe-authored root findings are preserved while non-Loupe root comments and replies are verified with the same non-bot push-access gate and bounded to 1,500 chars; remaining thread context is wrapped in `<untrusted-thread-context>` fences), and the answer is posted in-thread. Before posting any model-generated chat answer, `sanitizeChatOutput` repeatedly strips hidden `<!-- loupe... -->` HTML comments, then drops every whole line that, after `normalizeReservedScan` (NFKC, then removing all whitespace, Unicode format characters, variation selectors, and Markdown/punctuation decoration such as `` *_`~>#|\[]()- ``, lowercased), contains a reserved lifecycle phrase (`RESERVED_CHAT_PHRASES`): `✅ Verified fixed` / `Verified fixed in`, `✅ Cleared`, `Dismissed by @` dismissal confirmations, and the `loupe:stranded-cleared`, `loupe:dismissal-superseded`, `loupe:dismissed-by`, and `loupe:reopened` (re-flag) markers. Prompt injection in PR comments therefore cannot forge verification, clearance, superseded, dismissal, or re-flag records, even with leading NBSP/zero-width characters or Markdown decoration. When a model is known, the posted answer appends a ``<sub>Model: `<model>`</sub>`` footer.

## `@loupe dismiss [reason]`

Authorized non-bot maintainers (`OWNER`, `MEMBER`, or `COLLABORATOR` with `admin`/`maintain`/`write` permission) can reply `@loupe dismiss [reason]` inside an open Loupe review thread to permanently dismiss that finding.

1. If invoked outside a review thread or on a non-Loupe thread, loupe replies explaining that `@loupe dismiss` only works inside a Loupe review thread.
2. On an unresolved Loupe thread, loupe attempts GraphQL `resolveReviewThread` and always posts a fresh in-thread confirmation reply starting with `✅ Dismissed by @<actor>` and embedding `<!-- loupe:dismissed-by:<actor> reason:<sanitized> -->`. When GitHub forbids resolving the thread, the confirmation is still posted and the thread stays open; any other resolve or reply error posts a failure reply instead (an open thread whose latest Loupe reply is an authorized confirmation still counts as cleared for stale-review dismissal on bot accounts with `viewerCanResolve: false`). If a retry targets an already-resolved thread that is missing a trusted dismissal marker, loupe still completes the confirmation reply (short-circuiting as already dismissed only when the thread is both resolved and already carries a trusted dismissal marker).
3. Future review runs treat a bot-resolved thread as a permanent dismissal only when its final reply is Loupe-authored, starts with the exact `✅ Dismissed by @<actor>` prefix, and carries a matching `loupe:dismissed-by:<actor>` marker (matching by stable fingerprint + semantic similarity, `dismissalKey`, or line+similarity). Untrusted user comments and prompt-injected chat replies cannot spoof the marker, and reopening a dismissed thread clears its dismissal so a later bot resolution supersedes the older marker rather than re-dismissing the thread.
4. After posting the confirmation reply (and on the idempotent already-dismissed retry path so a transient dismissal API failure can recover), if the PR is still open, loupe attempts `dismissStaleLoupeRequestChanges` with `requireSummary: true` and `allowAnchoredInlineBlockers: true`: it verifies a parseable Loupe summary exists with zero unanchored blockers, checks PR-wide clearance across all Loupe threads (failing closed on open or unauthorized-resolved blocker/unknown-severity threads or pagination truncation; open blocking threads count as cleared only via an authorized `@loupe dismiss` confirmation, never via bot `Verified fixed`, stranded-cleared, or dismissal-superseded replies, because no reviewer re-ran), and revalidates live PR freshness and blocking-thread clearance before each `pulls.dismissReview` call (failing open on `dismissReview` API errors). See [GitHub objects](./github-objects.md#review-verdict).

## `@loupe fix`, `@loupe fix blockers`, and `@loupe fix <what>`

Bare `@loupe fix` (or `@loupe fix all`) on a top-level PR comment gathers every unresolved inline finding
posted by a configured Loupe reviewer for the current PR head and gives them to
one fixer. When invoked inside an inline review thread, `@loupe fix` is scoped to **only that single thread's finding** (passing its exact `path`, `line`, `diff_hunk`, finding body, and authorized thread discussion context). On a non-Loupe review thread whose root comment is not authored by a verified maintainer (or is unavailable), bare `@loupe fix` (and `@loupe fix all`) stops without editing the branch and replies asking for an explicit `@loupe fix <what to change>` instruction. `@loupe fix <what>` keeps the targeted-instruction behavior (with authorized thread context attached when triggered in-thread).

The exact command `@loupe fix blockers` (or `@loupe fix --blockers`, case-insensitive) collects the same open findings but keeps only those whose root comment parses as `blocker` severity (warnings, nits, and unknown severity are skipped), replying `✅ No open Loupe blockers to fix.` when none remain. `blockers` is never forwarded as a freeform instruction; any other text after `@loupe fix` (including `@loupe fix blockers <more text>`) stays a freeform instruction. Inside a review thread, `@loupe fix blockers` fixes that thread only when it is a Loupe blocker and otherwise replies without editing.

Inline bare `@loupe fix`, `@loupe fix all`, and `@loupe fix blockers` fail closed and reply without editing when the thread's Loupe finding is already resolved, when a Loupe root's open state cannot be verified, or when the review thread context cannot be loaded; they never widen to PR-wide finding collection. An explicit `@loupe fix <what>` still runs.

The fix path is longer because it can write to the branch:

1. The shared post-help, pre-ack guard fetches the PR and refuses forked PRs immediately - before posting an ack, collecting findings, resolving credentials, or checking out the PR head.
2. Post a “🔧 Got it” acknowledgement and immediately stop and update the acknowledgement if the PR is already merged or closed.
3. For bare/all fix, collect current unresolved Loupe-owned inline threads; stop if there are none.
4. Re-fetch the PR inside `runFix` (re-verifying open state, head SHA freshness, and same-repository head as defense in depth), check out the exact PR head in place (`baselineSha`, preserving any configured subdirectory via `git rev-parse --show-prefix`), write the PR diff to a temp file, route shell-capable CLI harnesses (`whip`, `claude`, `codex`) through the shell-free in-process `pi` harness, give one agent the fenced findings (wrapped in `<untrusted-fix-findings>`) and any fenced PR comment instruction (`<untrusted-pr-comment>`) plus the changed-file list, and let it edit the checkout. Every git command Loupe invokes in `@loupe fix` disables repository hooks and fsmonitor (`-c core.hooksPath=/dev/null -c core.fsmonitor=false`) and runs with a secret-stripped environment. Change detection compares against `baselineSha` with `--no-renames` (failing closed on git errors), capturing both working-tree edits and any direct commits (`HEAD !== baselineSha`).
5. Enforce a pre-commit sensitive-path guard blocking edits, moves, or deletions affecting `.github/workflows/**`, `.github/actions/**`, `action.yml`, `action.yaml`, `CODEOWNERS` (`.github/CODEOWNERS`, `CODEOWNERS`, `docs/CODEOWNERS`), `.loupe/**`, and `.loupe.json` unless exact-matched by a finding's `path` or already modified in the PR diff. Symlink escapes outside the repository root (including dangling leaves under symlinked parent directories) and symlinks aliasing protected paths are always blocked. If blocked paths were modified, loupe refuses to commit or push, rolls the checkout back cleanly to `baselineSha` (`git reset --hard` plus `git clean -fd` without `-x`, preserving gitignored dependencies such as `node_modules`), reports the blocked paths cleanly, and exits nonzero.
6. If files changed, the workflow supplies a trusted `verify-command`, and at least one changed path matches `verify-command-globs` (default: TypeScript/JavaScript sources, `tsconfig*.json`, `package.json`), run it in a secret-stripped environment safelist (`PATH`, `HOME`, toolchain/proxy vars, never `GITHUB_TOKEN` or provider API keys). If it fails, give the agent one automatic repair pass with both the findings and verification output fenced as untrusted data (`<untrusted-fix-findings>` and `<untrusted-verify-output>`), re-check the sensitive-path guard, and run verification once more. Commit and push are gated on verification passing: if `verify-command` still fails after the repair pass, loupe does **not** commit or push broken code to the PR branch; instead it captures the unapplied diff, rolls the checkout back cleanly to `baselineSha` (preserving gitignored dependencies), posts the verification error plus a collapsible diff patch in the PR reply, and exits nonzero. When no changed path matches `verify-command-globs` (for example a docs-only fix), or every target finding comes from a reviewer that sets `verifyCommand: false`, loupe logs that verification was skipped and proceeds to commit. The opt-out is read from the trusted base-branch reviewer config before the checkout switches to the PR head; an explicit `@loupe fix <what>` with no target finding never opts out.
7. Re-check that the PR is still open (`checkPrOpen`, failing closed on API errors) before committing; if it merged or closed while the fix ran, roll back the checkout without pushing and post a notice.
8. If files changed and passed all guards, collapse any direct harness commits back onto `baselineSha`, stage tracked modifications (`git add -u`) plus newly created non-excluded paths (excluding untouched pre-existing untracked files and `verify-command` artifacts; files created or rewritten during a repair pass are included), re-verify the staged paths (`--no-renames`) against the sensitive-path guard, and commit once as loupe. Re-fetch the branch, verify its head is unchanged and a new commit was created, then make a normal fast-forward push (rolling back on any refusal or push failure).
9. Post the push reply (noting `@loupe review delta` and appending a ``<sub>Model: `<model>`</sub>`` footer when a model is known), then automatically run an in-process incremental delta re-review (`full: false`, `checkoutValid: true`, `checkedOutSha` set to the pushed commit) for both PR-level and inline-thread fixes using reviewer definitions preloaded from the trusted base-branch checkout before `runFix` switched to the PR head. When the re-review completes, loupe updates the push reply in place with the re-review completion summary (keeping the push confirmation and model footer). If trusted reviewer config could not be preloaded when `configPath` is set, or if the automatic re-review fails, loupe logs a warning and leaves the successful push reply intact with its `@loupe review delta` fallback hint without failing the fix job.

- Commit message: `loupe: <first 60 chars of instruction>`. Author `loupe <loupe@users.noreply.github.com>`.
- Pushes made with the Actions token do not fire GitHub's `pull_request` (`synchronize`) workflow, so loupe runs the automatic in-process incremental delta re-review (`full: false`) immediately after a successful push to verify fixed threads and dismiss stale `REQUEST_CHANGES` in the same job. If the automatic re-review is skipped or fails (non-fatal), ask for `@loupe review delta` after.
- A push rejected by branch protection posts a comment saying so and exits nonzero. The chat job needs `contents: write`.

## Failure comment

Pre-acknowledgement failures (such as `pulls.get` errors), `@loupe dismiss` failures, and `<question>` failures post a new reply (best-effort; secondary reply-posting errors are logged without masking the failure):

```
⚠️ I couldn't complete the <re-review|fix|dismissal|answer>: <first 500 chars of error>

See the Actions run logs for details.
```

All caught chat command failures (including pre-acknowledgement `pulls.get` errors, `@loupe dismiss` errors, `@loupe <question>` errors, `@loupe fix` errors, and best-effort failure-reply posting paths) set a nonzero job exit status. They emit Action output `status=failed` unless a rethrown `HarnessError` is classified as `quota` or `rate-limit`, in which case that more specific status is emitted.

For `@loupe review` and `@loupe fix`, failures that happen after the acknowledgement is posted edit that acknowledgement comment in place:

- `@loupe fix`: `⚠️ I couldn't complete the fix: <first 500 chars of error>` (plus `See the Actions run logs for details.`). Caught `@loupe fix` errors (including git checkout/commit failures, fail-closed `checkPrOpen` errors, and `HarnessError`), rejected pushes, blocked sensitive-path edits, and still-failing `verify-command` runs after repair (which refuse to commit/push and reply with the verification output plus a collapsible diff) all set a nonzero job exit status and emit `status=failed` (or `status=quota` / `status=rate-limit` when a rethrown `HarnessError` maps to one of those statuses).
- `@loupe <question>` and `@loupe dismiss`: every caught failure (not only `HarnessError`) sets a nonzero job exit status and emits Action `status=failed` after the best-effort failure reply, except a rethrown `HarnessError` on `<question>` whose final Action status preserves `quota` or `rate-limit` when applicable.
- `@loupe review`: `⚠️ Loupe could not complete the re-review: <first 500 chars of error>` (or `⚠️ Re-review finished, but Loupe could not publish the combined summary: <first 500 chars of error>` when only combined summary publication failed), followed by `See the Actions run logs for details.`.

Next: [Configuration](../configuration.md) for every knob, or back to the [index](./README.md).

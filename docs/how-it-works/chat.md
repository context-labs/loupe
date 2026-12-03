# @loupe chat

A PR comment containing `@loupe` (case-insensitive, word boundary) from a trusted author starts the chat job. Review-thread comments count too. The text after the mention is the instruction.

The chat handler default-denies: before any dispatch, it drops the comment unless the author's association is `OWNER`, `MEMBER`, or `COLLABORATOR` (logged, no reply). The workflow `if:` carries the same gate, so an untrusted author is stopped even if a consuming workflow omits it.

## Dispatch

```mermaid
flowchart TD
    B[comment body] --> A{trusted author?}
    A -->|no| X[ignore]
    A -->|yes| M{contains @loupe?}
    M -->|no| X[ignore]
    M -->|yes| I[instruction = body minus mention]
    I --> H{empty or starts with help}
    H -->|yes| HELP[post help comment]
    H -->|no| R{starts with review}
    R -->|yes| ACK1[post 🔍 ack] --> RV[runReviews full = true]
    RV --> EDIT[edit ack into completion line: head SHA, per-reviewer verdicts]
    R -->|no| F{starts with fix}
    F -->|yes| ACK2[post 🔧 ack] --> FIX[runFix]
    F -->|no| Q[free-form question]
    RV -->|throws| ERR[post ⚠️ failure comment]
    FIX -->|throws| ERR
    Q -->|throws| ERR
```

Question, help, fix, and failure replies are top-level issue comments. The review command updates its ack in place when it finishes, and the review pipeline may resolve or delete this reviewer's prior inline comments according to `priorComments`.

## `@loupe review`

Same pipeline as a push, with `full` forced. See [First run vs later runs](./first-vs-incremental.md#forced-full-run). Before running reviewers, loupe checks that the PR is still open (short-circuiting with a closure notice if it is already merged or closed), loads configured reviewers from the trusted base-branch checkout, and switches the checkout to the PR head (`pull/<n>/head`, with a direct SHA fallback) so agentic reviewers read the PR's actual code rather than the default branch. If the checkout cannot be switched to the PR head, loupe falls back to headless review and verification in an isolated empty temp directory (`checkoutValid: false`, skipping skills, call-site/formal-spec scans, and `verify-command`) rather than inspecting stale base-branch files. All configured reviewers run in parallel, then one combined summary is updated in place. When the run finishes the "🔍 On it" ack is edited into a completion line: the head SHA, one verdict per reviewer, and a note when no changed file fell under the config's configured directories. A reviewer that fails is represented in the combined summary and gets its own failure comment; the job exits nonzero.

## `@loupe <question>`

The chat job fetches the PR and its changed files, then attempts a detached checkout of `pull/<n>/head` at the PR's head SHA. When the checkout succeeds, loupe writes the full PR diff to a temp file and runs an agentic call (capped at 10 turns) with read access to the PR checkout so it can inspect surrounding files and answer from the actual PR code.

When a matching checkout is unavailable (for example, fetch or checkout fails), loupe falls back to a headless call in an isolated empty temp directory with no repo access and an inline diff bounded to 180,000 characters (prioritizing source files ahead of tests/generated/lockfiles, with an omitted-file summary). No reviewer guidance, skills, or conventions are included. The answer is prose, not JSON, posted as a top-level issue comment.

## `@loupe fix` and `@loupe fix <what>`

Bare `@loupe fix` (or `@loupe fix all`) gathers every unresolved inline finding
posted by a configured Loupe reviewer for the current PR head and gives them to
one fixer. `@loupe fix <what>` keeps the targeted-instruction behavior.

The fix path is longer because it can write to the branch:

1. Post a “🔧 Got it” acknowledgement and fetch the PR; immediately stop and update the acknowledgement if the PR is already merged or closed.
2. For bare/all fix, collect current unresolved Loupe-owned inline threads; stop if there are none.
3. Refuse forked PRs, which the Actions token cannot push to.
4. Check out the exact PR head, write the PR diff to a temp file, give one agent all findings (or the explicit instruction) and the changed-file list, and let it edit the checkout.
5. If files changed and the workflow supplies a trusted `verify-command`, run it in a secret-stripped environment safelist (`PATH`, `HOME`, toolchain/proxy vars — never `GITHUB_TOKEN` or provider API keys). If it fails, give the agent one automatic repair pass with the diagnostics and run verification once more, then annotate the pushed-fix comment with the pass/warning status.
6. Re-check that the PR is still open (`checkPrOpen`) before committing; if it merged or closed while the fix ran, leave the changes unpushed and post a notice.
7. If files changed, commit as loupe. Re-fetch the branch, verify its head is unchanged, then make a normal fast-forward push.
8. Ask the user to run `@loupe review`. The token-authored push does not trigger the review workflow.

- Commit message: `loupe: <first 60 chars of instruction>`. Author `loupe <loupe@users.noreply.github.com>`.
- The push does **not** trigger a new review run. Pushes made with the Actions token do not fire `pull_request` workflows. Ask for `@loupe review` after.
- A push rejected by branch protection posts a comment saying so. The chat job needs `contents: write`.

## Failure comment

Any thrown error after the ack posts:

```
⚠️ I couldn't complete the <review|fix|answer> — <first 500 chars of error>

See the Actions run logs for details.
```

Next: [Configuration](../configuration.md) for every knob, or back to the [index](./README.md).

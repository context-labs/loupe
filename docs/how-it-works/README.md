# How loupe works

loupe is a GitHub Action that reviews pull requests with an agentic coding harness (the built-in in-process `pi` loop, or an agent CLI: `whip`, `claude`, or `codex`). A repo declares one or more focused **reviewers** in a `.loupe.json`, each with its own prompt and file globs. loupe runs every reviewer whose globs match a changed file, posts reviewer-specific inline comments, and updates one persistent combined summary.

Source: [context-labs/loupe](https://github.com/context-labs/loupe). loupe reviews its own PRs with [`.loupe/config.json`](../../.loupe/config.json).

## Read in this order

1. [Triggers](./triggers.md) — which GitHub events start a run, and what stops one. 2 min.
2. [A review run](./review-run.md) — the pipeline from event to posted review. 5 min.
3. [What the agent sees](./context.md) — system prompt, user prompt, skills, conventions, diff file. 4 min.
4. [GitHub objects](./github-objects.md) — reviews, inline comments, the summary comment, markers, delete and update rules. 5 min.
5. [First run vs later runs](./first-vs-incremental.md) — incremental review keyed on a SHA marker. 4 min.
6. [@loupe chat](./chat.md): `review`, `fix`, `dismiss` (in Loupe review threads), `help`, and free-form questions. 3 min.
7. [Configuration](../configuration.md) — every knob in `.loupe.json`. Reference.

## 30-second picture

This is the map for the pages below. The numbered review path is the main story; chat branches from the same action.

```mermaid
flowchart LR
    E["1 · GitHub event"] --> A["2 · loupe action"]
    A --> R["3 · Scope and review"]
    R --> C["4 · Build agent context"]
    C --> P["5 · Post GitHub objects"]
    P -. "next push" .-> R
    A -->|"@loupe"| H["6 · Chat command"]
```

The detailed diagrams follow this same path rather than repeating the whole system:

1. [Triggers](./triggers.md) selects **events**.
2. [A review run](./review-run.md) owns **scope, agent execution, and filtering**.
3. [What the agent sees](./context.md) describes the **review input**.
4. [GitHub objects](./github-objects.md) explains **what gets posted**.
5. [First run vs later runs](./first-vs-incremental.md) explains the dotted **next-push loop**.
6. [@loupe chat](./chat.md) covers the separate **comment-command branch**.

- **Serialized per-PR lock (Mode B).** The recommended workflow uses a lightweight `loupe-gate-<pr>` (`cancel-in-progress: true`) ahead of a unified `loupe-pr-<pr>` lock (`cancel-in-progress: false`) shared by review and chat. When a newer push arrives mid-review, Loupe's conditional-GET watcher aborts in-flight LLM calls, flushes completed reviewers' watermarks, and exits `0` so the queued run reviews the live head.
- **Reviewers run in parallel** inside that job. In default batch mode, all reviewers finish producing, then publish in dedup-safe waves (publishing independent winners first, running post-publish suppression and in-place upgrades against confirmed findings, restoring findings if a publisher fails, and falling back to publishing the first remaining reviewer unsuppressed on cyclic overlaps) before the orchestrator updates one combined summary. In opt-in streaming mode (`streamingPublication: true` with 2+ active reviewers), each reviewer publishes as soon as it finishes using serialized post-publish dedup and updates the combined summary progressively (`⏳ Running` rows for in-flight peers, preserving prior sections on re-reviews) before the final combined update.
- **The agent never talks to GitHub.** It reads the checkout and a diff file on disk and emits one JSON object. loupe's TypeScript owns every GitHub API call.
- **Blockers request changes.** Everything else is a `COMMENT` review. loupe never approves.
- **Advisory by design.** The recommended workflow runs with `continue-on-error: true` and is not a required check.

## Pinning

`uses: context-labs/loupe@main` runs the latest code. A tag or SHA pin freezes behavior, including the GitHub-object rules in these docs, at that point.

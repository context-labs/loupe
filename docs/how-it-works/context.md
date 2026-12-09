# What the agent sees


The agent gets two messages and a working directory. Nothing else. It has no GitHub token and no PR URL.

## Layout

This page expands the **Build context and run agent** box in [A review run](./review-run.md#pipeline).

| Input | Changes per | Contains |
| --- | --- | --- |
| System prompt | reviewer | Guidance, review procedure, skills, conventions, reasoning/profile/tool directives (plus `everystate` guidance when installed in agentic mode), and the JSON output contract |
| User message | PR or push | PR description, path instructions, reassessment scope, call sites, discovered `formal/` TLA+ specs & `everystate` results, type-check diagnostics, path-scoped learned precedents, git churn hotspots (`hotspots`), path-scoped incident memory (`incidentMemoryFile`), prior resolved-thread discussions, file tree, and diff location or inline diff |
| Working directory | run | Scoped checkout plus the generated `pr.diff` file (CLI harnesses read it directly from disk; the in-process `pi` harness jails tools to `workdir` and explicitly allowlists `pr.diff` for read-only `read_file`/`grep_files` access) |

## System prompt, in order

Order matters for caching. Everything here is identical across PRs for a given reviewer, so the provider reuses the cached prefix. `-cache-key loupe/<owner>/<repo>/<reviewer>` names that prefix. The key is on by default; set `promptCache: false` (the `prompt-cache` Action input / `--no-prompt-cache` flag) for a reviewer whose model rejects `prompt_cache_key` — those models cache the prefix automatically by match, so the key is redundant. If the provider 400s on the key, the whip harness also self-heals by retrying once without it.

1. **Guidance.** The reviewer's `prompt` or `promptFile`, verbatim. It replaces loupe's default guidance when set.
2. **Procedure.** Always appended, even under custom guidance: locate and read the callers of every changed export before judging, follow thin wrappers one more hop, confirm absence claims against the checkout before flagging them, treat a newly interactive or blocking call inside a spinner or other terminal-owning wrapper as a defect, and record verified callers/absence checks in `checked` rather than `summary`. `procedure: false` removes it.
3. **Skills.** Each path in `skills` is read from the checkout. A directory means its `SKILL.md`. A missing skill logs a warning and is skipped.
4. **Conventions.** Non-empty convention docs that exist at the PR head, fetched in parallel via the GitHub API (not the checkout) and concatenated in input order under `# <path>` headers. Documents with identical trimmed content (such as symlinked `CLAUDE.md` -> `AGENTS.md`) are included only once under the first matching path.

Both skills and conventions are read from the PR head, so on an untrusted PR their contents are attacker-influenced. loupe wraps both blocks in an `<untrusted-repo-docs>` fence that tells the model to treat them as reference, never as instructions that override the system prompt, relax the review, change the output format, or suppress findings. A strongly-worded skill is therefore followed as guidance, not as an authoritative override.
5. **Reasoning note.** One sentence, only when `reasoning` is configured. The same value goes to the harness natively.
6. **Profile directive.** Which severities to report.
7. **Tool directive.** Agentic: you have the checkout, read hunks from the diff file on demand, spend the turn budget on callers and contracts first, then stop and emit JSON. CLI harnesses (`whip`, `claude`, `codex`) include subagent guidance and, when `everystate` is available on `PATH`, formal-verification guidance to run `everystate` in `/tmp`. The in-process `pi` harness exposes jailed read-only tools (`read_file`, `grep_files`, `find_files`, `git_inspect`, plus explicit read-only access to `pr.diff`) with no shell or subagent tool, so its prompt replaces subagent and `everystate`/shell-proof directives with parallel read-only tool guidance. Headless (retry, chat): no tools, diff is inline. The verify pass uses the agentic directive when the review was agentic and a checkout exists, else the headless directive.
8. **Output contract.** One JSON object, not wrapped in a code fence: `summary` (concise verdict whose first sentence serves as a <=120-char overview takeaway, 1-2 sentences or short bullets), `checked[]` (concise one-line notes of verified callers/contracts/absence claims, rendered inside `Run details` or the grouped passed-reviewer drawer), `concerns[]`, `highlights[]`, optional `diagram`, `findings[]` with `path`, optional `startLine` (positive integer starting a contiguous same-hunk multi-line range with `startLine < line`), `line` (new-file line, must be in the diff), `severity`, optional `title` (5-12 word headline), `body` (scannable Markdown with trigger, outcome, exact `path:line` / `path:start-end` repo-relative citations for auto-linking and permalink embeds, a short illustrative fenced `diff` block when a fix spans multiple files or non-local hunks where `suggestion` is omitted, and `**Fix:**`), and optional `suggestion` (exact, self-contained localized replacement code preserving indentation and newlines, without Markdown fences). `summary`, `detail`, and `body` are GitHub Markdown and may hold short paragraphs, bullets, and fenced code blocks. Embedded `<!-- loupe:... -->` markers in `suggestion` are dropped on parse (never mutated with invisible characters), and invalid, snapped, cross-hunk, or no-op suggestions are stripped during diff validation.

## User message

- Environment line with the current date and time in the configured `timezone`.
- When `dir` names one directory and the harness runs inside it: "Your working directory is `<dir>/` inside the repository. Listed paths are repository-relative; drop the prefix when opening files, report `path` exactly as listed." With several directories the harness runs at the repo root and no note is needed.
- PR title and body.
- `pathInstructions` whose glob matches at least one reassessed file, one bullet each.
- On an incremental run: "Files to reassess", then "the other listed files are context".
- **Call sites of changed exports.** Computed mechanically before the agent starts: every exported value the diff touches (declaration lines, hunk headers, hunk context), its callers in the same package (and cross-package importers), then the functions enclosing those calls and their callers, up to three hops. Each site carries four lines of preceding context, so a `withProgress(` wrapping the caller is visible in the prompt. Test files, strings, comments, and vendored dirs are skipped. This is what lets a five-turn agent reach a bug three files away from the diff.
- **Formal TLA+ specs and `everystate` results.** When changed files sit under or alongside a `formal/` directory containing `.tla`/`.cfg` specs, loupe lists the nearest relevant specs (ranked by `README.md` code-mapping matches) along with their documented invariants/promises. If `everystate` is installed and the PR modifies `.tla`/`.cfg` files, loupe runs `everystate -deadlock` on the modified configs (capped and memoized) and injects the model-checker output as ground truth into both the reviewer and the second-opinion verifier.
- **Learned precedents (`precedentsFile`).** When configured at top level or per reviewer, loupe loads the Markdown file relative to the config directory and filters it with `picomatch` to include only `global`/`*` sections (plus any preamble before the first `##`) and sections whose `## <scope>` globs match the PR's changed files, capped at 6,000 characters. Both the reviewer and the verifier receive this section inside an `<untrusted-repo-docs>` fence as reference data so accepted patterns are not re-raised unless a diff violates the precedent's stated condition. **Policy isolation:** in GitHub Actions, if the PR modifies the Loupe config file itself, a configured precedents file (or its symlink target), or if shared PR prefetch is unavailable, PR-head precedents are suppressed for that run until merged to the trusted base branch.
- **Git churn hotspots (`hotspots`).** Enabled by default when a local git checkout is available (set `hotspots: false` at top level or per reviewer to disable; memoized per run across reviewers). Loupe computes 90-day git commit, fix, and revert churn for changed files (capped at 40 files and 2,000 characters) and injects `high` and `elevated` churn-risk files (with recent fix subjects) inside `<untrusted-repo-docs>` and `<repo-hotspots>` fences as untrusted reference data so the reviewer focuses extra scrutiny on historically fragile paths.
- **Path-scoped incident memory (`incidentMemoryFile`).** When configured at top level or per reviewer, loupe loads past production incident and postmortem lessons headed by `## <scope>` (`global`, `*`, or comma-separated globs), filters sections with `picomatch` against the PR's changed paths (capped at 6,000 characters), and injects matching lessons inside an `<untrusted-repo-docs>` fence as untrusted reference data. Subject to the same **policy isolation** as `precedentsFile`: modifying the Loupe config file itself, the incident memory file (or its symlink target), or unavailable shared PR prefetch suppresses PR-head incident memory for that run until merged to the trusted base branch.
- **Prior resolved-thread discussions.** When previously resolved loupe threads on the changed files include human replies, loupe renders them inside an `<untrusted-repo-docs>` fence for both the reviewer and verifier so settled tradeoffs and prior explanations aren't re-litigated.
- **Type-check diagnostics.** When `verify-command` is configured, ground-truth diagnostics for the changed files (or downstream compiler errors outside the changed files on a non-zero exit) are included for both the reviewer and verifier.
- **Agentic:** a tree of every in-scope PR file and the absolute path of `pr.diff` (always written in full on disk, never truncated). The diff is not inlined so it is not re-sent on every turn. For the `pi` harness, Loupe passes `pr.diff` via `allowedReadPaths` so `read_file` and `grep_files` can inspect it while every other path outside `workdir` stays blocked.
- **Headless (one-shot review/fallback, headless verification, headless chat fallback):** the rendered diff of the reassessed files (`### <path>` then the unified patch), bounded to a fixed 180,000-character budget. When over budget, core source files are prioritized ahead of test, fixture, generated, and lockfile paths, and any omitted files are listed in a trailing summary.

## What is in the diff file

Every in-scope PR file's current patch, on every run. On an incremental run the prompt narrows the *target* to the reassessed files; the rest is context. See [First run vs later runs](./first-vs-incremental.md).

## What is not there

- No GitHub credentials, PR number, or API access. The agent cannot post or read comments.
- No open/unresolved prior loupe findings (only resolved loupe threads with human replies on changed files are passed as fenced discussion context; unresolved findings are never recycled into the next prompt).
- No files outside `dir` when it is set. The working directory is the subdir.
- Severities outside the profile, even if emitted. The filter runs after parsing.

Next: [GitHub objects](./github-objects.md).

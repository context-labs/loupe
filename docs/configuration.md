# Configuration

## Reviewer profiles (`.loupe.json` / `.loupe/config.json`)

Define focused reviewers in a repo's `.loupe.json` (or `.loupe/config.json`; local CLI commands and the MCP server auto-discover `.loupe.json` first and fall back to `.loupe/config.json`). loupe runs every reviewer
whose globs match a changed file and posts each as its own labeled review
(`🔍 loupe · <name>`). A reviewer that matches nothing is skipped.

```json
{
  "reviewers": [
    {
      "name": "code",
      "promptFile": "reviewers/bugs.md",
      "exclude": ["**/*.lock", "**/*.generated.ts", "**/dist/**"],
      "reasoning": "medium"
    },
    {
      "name": "migrations",
      "promptFile": "reviewers/migrations.md",
      "include": ["**/migrations/**/*.sql", "**/migrations/**/migration.ts"],
      "reasoning": "high"
    }
  ]
}
```

### Reviewer fields

| Field                    | Required | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------ | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                   | yes      | Unique reviewer label on the posted review and comment marker for de-dup; must match `^[A-Za-z0-9._-]+$` and duplicate reviewer names are rejected. |
| `prompt` or `promptFile` | one      | Reviewer guidance. `promptFile` resolves relative to the config file and must stay inside the workspace (in-workspace absolute paths are accepted; outside absolute paths, `../` traversal, and symlinks that point outside are rejected).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `include`                | no       | Globs; reviewer runs only when a changed file matches and sees only matching files. **Omit = the whole PR.**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `whenChanged`            | no       | Trigger globs; reviewer is skipped unless at least one in-scope changed file matches, but once triggered it still reviews **all** in-scope files (unlike `include`, which narrows the file set). Useful for cross-cutting reviewers such as migration/code compatibility checks.                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `dir`                    | no       | One directory or a list. Overrides the top-level `dir` for this reviewer; an explicit Action input / `LOUPE_DIR` env var outranks this per-reviewer value. |
| `exclude`                | no       | Globs removed from scope (lockfiles, generated output, …). |
| `harness`                | no       | `pi` (default) \| `whip` \| `claude` \| `codex`. Overrides the top-level `harness` for this reviewer; unset inherits the top-level harness (built-in default `pi`), and an explicit Action input / `LOUPE_HARNESS` env var outranks top-level, per-reviewer, and per-leg `ensemble[].harness` values. `pi` runs in-process (no CLI install) and supports cross-provider multi-model specs (`provider:model` / `provider/model`). **Policy isolation:** when a PR modifies the Loupe config file (or its parent directory), or when shared PR pull context is unavailable or truncated, untrusted PR-head configs fail closed unless every unpinned harness (`harness`, `verifyHarness`, and `ensemble[].harness`) resolves to shell-free `pi`. |
| `model`                  | no       | Overrides the top-level `model` for this reviewer; an explicit Action input / `LOUPE_MODEL` env var outranks this per-reviewer value (and suppresses configured `ensemble` when `LOUPE_ENSEMBLE` is unset). |
| `reasoning`              | no       | `low` \| `medium` \| `high`. Passed to the harness natively (`pi` reasoning level, whip `defaultEffort` in the materialized `WHIP_HOME`, `claude --effort`, codex `model_reasoning_effort`) and noted in the prompt. Unset = the harness's own default. An explicit Action input / `LOUPE_REASONING` env var outranks this per-reviewer value. `whip` without a `pi`/`whip` config block keeps its own default effort; only the prompt note applies. When an agentic primary run fails with `kind: "timeout"`, the headless diff-only fallback lowers `xhigh`, `high`, or `medium` reasoning to `low` (never raising `low`, `minimal`, `none`, or unset values). |
| `verifyHarness`          | no       | `pi` \| `whip` \| `claude` \| `codex`. Overrides the harness for the verification pass (so verification can run on a different harness than the primary leg(s)). Also a top-level default and the `verify-harness` Action input / `LOUPE_VERIFY_HARNESS` env var. Precedence: explicit Action input / env > per-reviewer > top-level config (CLI `--harness` also rewrites a configured `verifyHarness` while leaving an unset `verifyHarness` automatic); unset falls back to the reviewer's `harness` (default `pi`; or, on an `ensemble` when both `verifyModel` and `verifyHarness` are unset, prefers a non-author surviving leg per item and falls back to the reviewer's default verifier when none exists, such as unanimous consensus). |
| `verifyModel`            | no       | Overrides the model for the verification pass (cross-model verification). Also a top-level default and the `verify-model` Action input / `LOUPE_VERIFY_MODEL` env var. Precedence: explicit Action input / env > per-reviewer > top-level config; unset falls back to the reviewer's `model`. Author exclusion applies even when `verifyModel` is set: if the selected verifier matches a finding's originating model (including after failover), loupe routes that finding to an independent peer leg or fallback model, falling back to the author model with a warning only when no other model is available. |
| `verifyReasoning`        | no       | `low` \| `medium` \| `high`. Overrides the reasoning effort for the verification pass. Also a top-level default and the `verify-reasoning` Action input / `LOUPE_VERIFY_REASONING` env var. Precedence: explicit Action input / env > per-reviewer > top-level config. When unset, verification defaults to `medium` (preserving `low` when the reviewer/leg fallback reasoning is `low`) and escalates to `high` on shards containing a `blocker` or cross-model disagreement. |
| `verifyMaxTurns`         | no       | Positive integer cap on tool turns for the verification pass (default `6`, clamped to `6` when unset). When explicitly set at top level, per reviewer, or via `LOUPE_VERIFY_MAX_TURNS`, the verifier uses the configured turn budget directly instead of clamping to `6`. Precedence: explicit `LOUPE_VERIFY_MAX_TURNS` env > per-reviewer > top-level config. |
| `verifyRouting`          | no       | `default` (default) \| `cross-family-non-blockers`. Under `cross-family-non-blockers`, all `blocker` findings still route to the configured `verifyModel`, while non-blocker (`warning`) minority findings from a multi-family ensemble (`>= 2` distinct surviving model families) verify on a surviving ensemble peer from a different model family (never self-grading, falling back to `verifyModel` if the author family cannot be determined or no cross-family peer exists). Supported at top level, per reviewer, and via `LOUPE_VERIFY_ROUTING`. Precedence: explicit `LOUPE_VERIFY_ROUTING` env > per-reviewer > top-level config > `default`. |
| `skipUnanimousVerifyForNonBlockers` | no | Boolean (default `false`). When `true`, skips agentic verification only for non-blocker (`warning`) findings that achieved unanimous `2/2+` cross-family consensus across all surviving ensemble legs (`blocker` findings still always run through `verifyModel`). Supported at top level, per reviewer, and via `LOUPE_SKIP_UNANIMOUS_VERIFY_FOR_NON_BLOCKERS`. Precedence: explicit env > per-reviewer > top-level config > `false`. |
| `repairModel`            | no       | Optional model ID override used for pure JSON syntax repair calls (both primary review and verification passes) when an agentic turn returns malformed JSON. Defaults to the originating leg or verifier model when unset (preserving original model attribution and author-exclusion rules). Supported at top level, per reviewer, and via `LOUPE_REPAIR_MODEL`. Precedence: explicit `LOUPE_REPAIR_MODEL` env > per-reviewer > top-level config. |
| `compactionMaxTokens`    | no       | Positive integer discretionary context-compaction token threshold for built-in `pi` sessions (default `64000`). Supported at top level, per reviewer, per ensemble leg (`ensemble[].compactionMaxTokens`), per model (`pi.modelOverrides.<model>.compactionMaxTokens` / `whip.modelOverrides.<model>.compactionMaxTokens`), and via `LOUPE_COMPACTION_MAX_TOKENS`. Precedence: explicit `LOUPE_COMPACTION_MAX_TOKENS` env > per-leg > per-reviewer > top-level config > `pi.modelOverrides.<model>.compactionMaxTokens` > `64000`. Mandatory context-window protection always compacts near the model's context ceiling regardless of this value. |
| `agentic`                | no       | `false` to run one-shot; omitted = agentic (the default).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `profile`                | no       | Noise profile: `quiet` (blockers) \| `chill` (default) \| `assertive` (all). Precedence: explicit Action input / `LOUPE_PROFILE` env > per-reviewer > top-level config. |
| `verify`                 | no       | `false` to skip the verification pass (default `true`). Supported at both top level and per reviewer. For the GitHub Action, precedence is per-reviewer `verify` -> explicit Action input / env -> top-level `verify` -> `true`; for the CLI, precedence is explicit CLI flag -> per-reviewer `verify` -> top-level `verify` -> `true`. |
| `verifyCommand`          | no       | `false` opts this reviewer out of the workflow `verify-command` (for example, a docs or style reviewer that should never wait on `tsc --build`), even when its scoped files match `verifyCommandGlobs`. `true` or omitted inherits the workflow command, still gated by `verifyCommandGlobs`. `@loupe fix` honors the opt-out only when every finding it targets comes from opted-out reviewers. **Security:** boolean opt-out only; strings are rejected by schema validation. The command itself comes only from the trusted workflow input / `LOUPE_VERIFY_COMMAND`, CLI `--verify-command`, or MCP startup `--verify-command` / `LOUPE_VERIFY_COMMAND`, never from repo config or MCP tool arguments. |
| `pathInstructions`       | no       | `[{ glob, instruction }]` extra review instructions for matching files.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `ensemble`               | no       | Top-level or per-reviewer list of at least 2 entries. Each entry is either a model string (`"openai/gpt-5.4"`) or a heterogeneous leg object (`{ model, harness?, reasoning?, maxTurns?, compactionMaxTokens?, cacheRetention? }`). Duplicate legs with identical effective `(canonicalModel, harness, reasoning)` tuples are rejected by schema validation. Setting an explicit `model` input / `LOUPE_MODEL` (or CLI `--model`) without an explicit `ensemble` input / `LOUPE_ENSEMBLE` (or `--ensemble`) suppresses configured `ensemble` legs and runs that single model instead. Votes deduplicate by voter identity against the full configured panel size (plain canonical `provider/model` when models are distinct, or qualified by differing `harness`/`reasoning` when multiple legs intentionally share a canonical model). Majority findings post inline; high-severity minority findings (`blocker`/`warning`) promote inline with `verifiedMinority: true` only when verification explicitly returns `real: true` and calibrated severity remains `blocker` or `warning` (downgraded `nit` findings stay in `uncertain` under `assertive` or are dropped by stricter profiles). If minority verification fails or returns invalid output after retry and fallback, unverified minority `blocker` findings surface inline at non-blocking `warning` severity prefixed with `[Unverified blocker]` (removed from `uncertain`, marking the run degraded without escalating to `REQUEST_CHANGES`), while minority `warning` findings and `skipped` / `verify: false` items remain in `uncertain`. |
| `skills`                 | no       | Paths to skill docs (a `SKILL.md` or a skill dir) folded into the reviewer, e.g. `[".agents/skills/i-have-adhd"]` to enforce a terse output style.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `precedentsFile`         | no       | Optional path (relative to the config file, contained inside the config directory via `resolveWithin`) to a Markdown file of learned team precedents headed by `## <scope>` (`global`, `*`, or comma-separated globs). Supported at both top level and per reviewer; if both are set, their contents are merged. Only `global`/`*` sections and sections matching the PR's changed paths are injected inside an `<untrusted-repo-docs>` fence (bounded to 6,000 chars). **Policy isolation:** when a PR modifies the Loupe config file itself, a configured precedents file (or its symlink target), or when shared PR prefetch is unavailable, Loupe ignores PR-head precedents for that run so a PR cannot weaken its own review; edits take effect after merging to the trusted base branch. |
| `incidentMemoryFile`     | no       | Optional path (relative to the config file, contained inside the config directory via `resolveWithin`) to a Markdown file of past production incident/postmortem lessons headed by `## <scope>` (`global`, `*`, or comma-separated globs). Supported at both top level and per reviewer. Same **policy isolation** as `precedentsFile`: ignored on PRs that modify the Loupe config file itself, the incident memory file (or its symlink target), or when shared PR prefetch is unavailable, until merged to the trusted base branch. |
| `hotspots`               | no       | Default `true` when a local git checkout is available. Computes 90-day git commit, fix, and revert churn hotspots for changed files and injects high/elevated risk files into the review prompt (memoized per run across reviewers). Set `false` at top level or per reviewer to disable. |
| `skipTitlePatterns`      | no       | List of JavaScript regular expressions (validated at config load time; matched case-insensitively). Supported at both **top level** (fast-skips all reviewers) and **per reviewer** (skips only that reviewer so e.g. `rollout-separation` still runs on promotion PRs while general reviewers skip). Forced full reviews (`full: true`, `--full`, `@loupe review`) still run. **Policy isolation:** when a PR modifies the Loupe config file itself (or its symlink target), `skipTitlePatterns` is ignored for that run until merged to the trusted base branch so a PR cannot self-skip review. |
| `onlyTitlePatterns`      | no       | Per-reviewer list of JavaScript regular expressions (matched case-insensitively). On non-full runs (`!full`), the reviewer runs only when the PR title matches at least one pattern. Same `!full` and config-modification **policy isolation** as `skipTitlePatterns` (ignored when the PR modifies the Loupe config file itself until merged to the trusted base branch). |
| `streamingPublication`   | no       | Top-level boolean (default `false`; also `streaming-publication` Action input / `LOUPE_STREAMING_PUBLICATION`). When `true` with 2+ active reviewers, each reviewer publishes its inline comments as soon as it finishes and updates the combined summary progressively (`⏳ Running` rows for peers still in flight), with serialized post-publish cross-reviewer dedup (editing existing threads in place on higher-severity upgrades as well as same- or lower-severity matches that enrich consensus, verifier, `proof`, or `suggestion` metadata, coalescing multiple matches in a batch by comment ID while preserving highest severity) so fast reviewers are never blocked behind a slow straggler. If an in-place upgrade edit fails or is unavailable, loupe falls back to posting the escalated finding inline so the blocker is not dropped; on successful upgrades, the original reviewer keeps its combined summary slot while severity, counts, and verdict synchronize (recording `REQUEST_CHANGES` only when GitHub accepts the submission). Formally verified in `formal/streaming-publish/Spec.tla`. |
| `procedure`              | no       | `false` drops the always-on review procedure (caller check, wrapper rule) from this reviewer's prompt. Also a top-level default.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `promptCache`            | no       | `false` (default `true`) suppresses the stable prompt-cache key loupe sends so the provider reuses the cached system prefix, and forces `cacheRetention: "none"` on harnesses that support cache retention (preventing `pi` from injecting `cache_control` breakpoints). Set `false` for a reviewer whose model rejects `prompt_cache_key` as an unrecognized argument (e.g. some OpenAI-compatible endpoints strict-validate unknown fields). Also a top-level default and the `prompt-cache` Action input / `--no-prompt-cache` flag (precedence: explicit Action input / `LOUPE_PROMPT_CACHE` env > per-reviewer > top-level config). When a provider fails before emitting any streaming activity with recognized `prompt_cache_key` rejection evidence (e.g. HTTP 400/422 or invalid/unrecognized parameter mentioning `prompt_cache_key`, excluding transient 5xx/timeout/rate-limit/quota errors), both `whip` and `pi` retry once without the key and memoize the unsupported capability for the rest of the process; keep `promptCache: false` to avoid that round-trip or for providers with unrecognized error wording. |
| `cacheRetention`         | no       | `none` \| `short` \| `long`. Prompt cache retention policy forwarded to harnesses that support it (`pi` defaults to `short` when unset; `long` enables extended retention when supported by the provider/compat flags). Precedence (highest to lowest): `promptCache: false` (always forces `none`) > explicit Action input (`cache-retention` / `LOUPE_CACHE_RETENTION`), CLI `--cache-retention`, or MCP `cacheRetention` > per-leg `ensemble[].cacheRetention` > per-reviewer `cacheRetention` > top-level `cacheRetention` > harness default. |
| `promptLayout`           | no       | `legacy` (default) \| `shared-prefix`. `legacy` keeps the original prompt ordering unchanged. `shared-prefix` places global static instructions in the system prompt and PR-canonical shared context (metadata, full PR file tree, canonical `pr.diff` path, inline diff, call sites, formal specs, type-check diagnostics, precedents, hotspots, incident memory, prior resolved discussions) ahead of a fenced per-reviewer tail (working-directory mapping, in-scope file list, `<reviewer-instructions>`, and shard/delta diff) so differently-scoped reviewers share a byte-identical KV prefix on the same PR, shares a `(repo, headSha, targetRoute)` prompt-cache key across concurrent reviewers and shards (using the harness-resolved provider/endpoint/model target so direct and gateway routes stay distinct), and adds an Anthropic `cache_control` breakpoint at the shared user prefix boundary (respecting the 4-block limit). Supported at both top level and per reviewer (precedence: explicit Action input / `LOUPE_PROMPT_LAYOUT` env / CLI `--prompt-layout` > per-reviewer > top-level config > `legacy`). |
| `prewarmPrefix`          | no       | Boolean (requires `promptLayout: "shared-prefix"`; defaults to `true` there and is ignored under `promptLayout: "legacy"`). When enabled and 2+ planned detector sessions share `(harness, targetRoute, sharedPrefixHash)` on a model with keyed or explicit prompt caching (`promptCacheKeyMode: "enabled"`, `cacheControlFormat: "anthropic"`, native Anthropic Messages, or OpenAI Responses; unkeyed models skip pre-warm completely), sends one non-fatal warm-up call (`maxTokens: 1`, or `16` on `*-responses` APIs, `maxRetries: 0`, matching detector reasoning while skipping budget-based Anthropic thinking models whose cache budget depends on `max_tokens`, and attributing warm-up usage to the issuing session's totals) and awaits it up to `prewarmWaitTimeoutMs` before launching the parallel fan-out so concurrent legs hit warm cache reads instead of racing on simultaneous cold writes. Supported at both top level and per reviewer (precedence: explicit Action input / `LOUPE_PREWARM_PREFIX` env / CLI `--prewarm-prefix` or `--no-prewarm-prefix` > per-reviewer > top-level config). |
| `prewarmWaitTimeoutMs`   | no       | Non-negative integer cap in milliseconds (default `25000`; `0` launches legs without waiting for pre-warm) to await a keyed/explicit-cache prefix pre-warm before launching parallel fan-out legs. On timeout, fan-out proceeds normally without failing the review. Supported at top level, per reviewer, and via `LOUPE_PREWARM_WAIT_TIMEOUT_MS`. Precedence: explicit env > per-reviewer > top-level config > `25000`. |
| `priorComments`          | no       | What happens to this reviewer's earlier inline threads on a re-review: `resolve` (default: stateful thread reconciliation that keeps matching still-unfixed open discussions intact, edits kept root comments in place only on genuine upgrades, and resolves fixed threads with history preserved) \| `delete` (opt-in: delete prior comments before re-posting) \| `keep` (leave prior threads untouched so new comments accumulate). Also a top-level default and the `prior-comments` Action input / `--prior-comments` flag (precedence: explicit Action input / `LOUPE_PRIOR_COMMENTS` env > per-reviewer > top-level config). |
| `maxComments`            | no       | Max inline comments posted (default 10). Applied before verification on `warning` findings (keeping every `blocker` in the verification set, and leaving `nit`s untouched since they skip verification) so excess warnings do not burn verifier calls or surface unverified; applied again at publish time where remaining extras are ranked out by severity (`blocker` > `warning` > `nit`) and listed in a collapsed "Additional findings" section of the summary; a demoted blocker still requests changes. Failed severity-escalation fallback comments are preserved inline ahead of normal cap ranking and can cause a review to exceed `maxComments`. Also a top-level default and the `max-comments` Action input / `--max-comments` flag (precedence: explicit Action input / `LOUPE_MAX_COMMENTS` env > per-reviewer > top-level config). |
| `inlineDiffMaxChars`     | no       | Max rendered unified diff size (characters) to inline directly into agentic user prompts (default `60000`; `0` disables inlining and always uses the file tree + on-disk `pr.diff` pointer). Evaluated against the active focus files (reassessed delta files or assigned shard files) so follow-up commits and shards stay inlined even on large PRs. Supported at both top level and per reviewer. |
| `sharding`               | no       | Automatic review sharding for large agentic PRs (enabled by default). Set `false` to disable, or pass `{ maxFiles?, maxDiffChars?, maxShards?, concurrency? }` (defaults: `maxFiles: 12`, `maxDiffChars: 45000`, `maxShards: 6`, `concurrency: 3`) to override thresholds. Excludes lockfiles (`*.lock`, `bun.lock`, `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `mix.lock`, `Cargo.lock`) and generated files (`*.generated.*`, `*.snap`, `routeTree.gen.ts`) from diff size measurement, and measures incremental pushes against the smaller `deltaDiff` size when available while keeping the full `pr.diff` on disk. Partitions focus files deterministically by call-site coupling, test-to-source pairing, and directory proximity so each shard fits within the inline diff budget while keeping the full PR file tree as a shared prompt-cache prefix. Supported at both top level and per reviewer. |
| `incremental`            | no       | Incremental review controls: `{ patchIdSkip?: "off" | "shadow" | "on" }` (default `"shadow"`; precedence: `LOUPE_PATCH_ID_SKIP` env kill switch/override > `patch-id-skip` Action input > per-reviewer `incremental.patchIdSkip` > top-level `incremental.patchIdSkip` > `"shadow"`). Persists compact per-file composite patch fingerprints (`git patch-id --stable` paired with a rebase-immune whitespace-preserving strict fingerprint) and the actual PR merge-base SHA alongside the reviewer summary marker so rebased files whose patch did not change can be identified across line-number shifts without hiding whitespace/indentation edits. Fail-open semantic-conflict guards keep any file in review when either merge-base SHA is unknown, merge-base delta lookup fails or hits the 300-file cap, the base branch modified the file, a manifest, an imported dependency, or a changed-export call site, open-thread lookup fails or truncates, or the file has an open Loupe thread. Any configured `verifyCommand` for the scope must finish cleanly (`exit === 0`, zero diagnostics; timeouts or errors fail open). `"shadow"` logs structured `patchIdSkipShadow` telemetry without skipping; `"on"` skips eligible files while keeping them out of `refreshPaths`. Formally verified in `formal/patch-id-skip/Spec.tla`. Supported at both top level and per reviewer. |
| `crossReviewerDedup`     | no       | `false` lets the same finding post from multiple reviewers (no dedup). Default `true`: initial peer clustering deduplicates findings from different reviewers on the same file within +/-8 lines when bodies match (`bodySimilarity >= 0.45`), when both titles match (`titleSimilarity >= 0.50` backed by `bodySimilarity >= 0.10`, or `titleSimilarity >= 0.60` when both titles have at least 4 words), or within +/-3 lines when `findingsAgree` holds (same corroborated body, title, or `>= 2` shared `>= 6`-char backticked code identifiers with `bodySimilarity >= 0.05`); confirmed-publication dedup (used in streaming mode and subsequent batch waves) uses the same semantic match and can also match across larger line shifts when both code fingerprint and semantic identity match. Higher severity wins (`blocker` > `warning` > `nit`); on equal severity, specialized reviewers beat generic `"code"`/`"default"`. Also a top-level default and the `cross-reviewer-dedup` Action input. |
| `commentScope`           | no       | Top-level scope slug (`^[A-Za-z0-9._-]+$`, excluding `"combined"`, `"stale"`, `"summary"`, `"review"`, and `"blocker-upgrade"`; also `comment-scope` Action input / `LOUPE_COMMENT_SCOPE`, which overrides `.loupe.json`). Isolates combined summary comments (`Loupe review (<scope>)`), per-reviewer incremental baseline markers, GitHub Check Runs (`Loupe Review [<scope>]` and `loupe-review:<scope>:pr-<N>`, or `loupe-review:<scope>` when no PR number is supplied), and stale `CHANGES_REQUESTED` review dismissal when multiple Loupe workflows review different subrepos or packages on the same PR. Unset preserves default shared unscoped behavior. |

Globs are matched against repo-relative paths. `include` composes with `dir`.

### Top-level `pi` block (custom provider and Pi model overrides; legacy `whip` alias)

Optional top-level `pi` configuration in `.loupe.json` declares an OpenAI-compatible provider panel (used by `pi` and `whip`, subject to `LOUPE_ALLOWED_PROVIDER_HOSTS` in Actions, `loupe mcp`, and auto-discovered / PR-checkout CLI runs; see [Credentials](./credentials.md#repo-supplied-provider-block-loupejson-pi--whip)). The legacy top-level key `whip` is accepted as a backwards-compatible alias with the exact same schema and guards; specifying both `pi` and `whip` in the same config file is rejected by schema validation.

| Field | Required | Default | Applicability | Meaning |
| --- | --- | --- | --- | --- |
| `provider` | yes | unset | `pi`, `whip` | Primary provider connection object: `name` (non-empty string), `baseUrl` (`https:` URL), `apiKeyEnv` (env var name, never a job-infrastructure secret), plus optional `label`, `models`, `contextWindow`, `maxTokens`, and `compat`. |
| `providers` | no | unset | `pi`, `whip` | Optional array of additional custom OpenAI-compatible providers (e.g. a LiteLLM proxy alongside Inference.net). Each entry declares `name`, `baseUrl`, `apiKeyEnv`, and non-empty `models`, plus optional `label`, `contextWindow`, `maxTokens`, and `compat`. Every host is checked against `LOUPE_ALLOWED_PROVIDER_HOSTS` and every `apiKeyEnv` against the blocked-env list. |
| `models` | yes | unset | `pi`, `whip` | Non-empty array of model IDs served by `provider`. |
| `defaultModel` | no | first in `models` | `pi`, `whip` | Default model when neither the reviewer nor the CLI/Action sets `model`. |
| `fallbackModels` | no | unset | `pi` only | Ordered list of non-empty fallback model specs (`provider:model`, `provider/model`, or plain model IDs) Pi switches to monotonically after bounded transient per-turn retries or quota/rate-limit errors. On quota errors (`BudgetExceededError`, HTTP 402, or exhausted billing quota), Pi skips remaining candidates sharing the same `(baseUrl, apiKeyEnv)` (custom providers) or provider identity (built-in providers) and falls back only to candidates on a different endpoint or credential. Client-side thinking-limit aborts never fail over; they retry on the same model with lower reasoning. |
| `contextWindow` | no | unset | `pi` only | Default context window override (positive integer) for custom providers when not set on the provider or model override. |
| `maxTokens` | no | `32768` (custom providers) | `pi` only | Default max output token override (positive integer) for custom providers when not set on the provider or model override. Defaults to `32768` when omitted; custom providers or models with smaller output token caps should set an explicit lower `pi.maxTokens`, `provider.maxTokens`, or `modelOverrides.<model>.maxTokens`. |
| `compat` | no | unset | `pi` only | Default OpenAI-completions compatibility flags forwarded to `pi-ai` for custom providers. Supported keys (strict schema): `supportsStore` (boolean), `supportsDeveloperRole` (boolean), `supportsReasoningEffort` (boolean), `promptCacheKeyMode` (`"auto"` \| `"enabled"` \| `"disabled"`), `maxTokensField` (`"max_completion_tokens"` \| `"max_tokens"`), `requiresToolsWithToolHistory` (boolean), `requiresReasoningContentOnAssistantMessages` (boolean; sends assistant `reasoning_content` on follow-up turns for providers that require it), `cacheControlFormat` (`"anthropic"`; opt-in for custom OpenAI-compatible providers so strict proxies do not reject Anthropic `cache_control` blocks with HTTP 400; `pi-ai` auto-enables `"anthropic"` only when the provider is `openrouter` with an `anthropic/*` model), `sendSessionAffinityHeaders` (boolean; defaults to `pi-ai`'s provider default: off for custom OpenAI-compatible providers, enabled for OpenRouter unless explicitly set to `false`), `sessionAffinityFormat` (`"openai"` \| `"openai-nosession"` \| `"openrouter"`; selects header names when `sendSessionAffinityHeaders` is enabled), and `supportsLongCacheRetention` (boolean; opts into extended cache retention such as 1h/24h when requested). Non-`api.openai.com` custom providers default to `supportsStore: false` and `supportsDeveloperRole: false`. For custom OpenAI-completions models, `promptCacheKeyMode` defaults to `disabled` when no cache key is sent and no explicit mode is configured; an explicit mode overrides this default. |
| `modelOverrides` | no | unset | `pi` only | Map of non-empty model ID or `provider/model` spec to `{ contextWindow?: number, maxTokens?: number, compactionMaxTokens?: number, compat?: object }`. Applies to any Pi model (both built-in and custom provider models) and takes precedence over provider defaults. |

### `dir`: one directory or several

Top level or per reviewer, a string or a list:

```jsonc
{ "dir": "packages/api" }                        // one directory
{ "dir": ["packages/api", "services/worker"] }   // two systems reviewed together
```

Only changed files under a listed directory are in scope, and convention docs
(`AGENTS.md`, …) are read from each. With one directory the harness runs inside
it and the prompt explains the path mapping. With several it runs at the repo
root so the agent reads both sides of a change in one review. The Action input
and `--dir` flag take a comma-separated list. A single string keeps working as
before.

Run all matching reviewers, or one:

```bash
loupe review owner/repo#123 --config .loupe.json
loupe review owner/repo#123 --config .loupe.json --reviewer migrations
```

## The system prompt (three layers)

Every review's system prompt is assembled from:

1. **Reviewer guidance** — the persona/priorities. Default is a high-signal
   senior-reviewer prompt; a reviewer's `prompt`/`promptFile` (or `--prompt-file`)
   replaces this layer only.
2. **Reasoning note** — from `reasoning` / `--reasoning`.
3. **Tool directive + output contract** — always appended by loupe. This is why
   a custom prompt can never break JSON parsing or change tool behavior. Write
   only persona/priorities in a custom prompt, never the JSON schema.

Under `promptLayout: "shared-prefix"`, the system prompt holds only the shared
static layers (review procedure, instruction hierarchy, tool directive, output
contract, skills, and conventions) so concurrent reviewers and shards share an
identical KV cache prefix. Reviewer guidance, reasoning note, noise profile,
and path instructions move into the fenced `<reviewer-instructions>` block in
the user prompt tail.

## Agentic vs one-shot

- **Agentic (default):** the harness gets the checkout and uses tools to inspect
  the real schema/code, not just the diff (higher turn budget). Needs a real
  checkout as workdir — CI checks the repo out; locally pass `--workdir`.
- **One-shot:** `"agentic": false` (or `--no-agentic`) — reviews from the diff
  alone. Faster and cheaper; good for a general bug pass.

Agentic gives richer, grounded findings (it can read related migrations, callers,
indexes) at the cost of more model round-trips per review.

## Conventions

loupe reads the target repo's own docs at the PR head and injects them into the
review (no vendored rules). Default paths:
`CLAUDE.md, AGENTS.md, .loupe.md, CONTRIBUTING.md` (override with `--conventions`
or `LOUPE_CONVENTION_PATHS`). With `--dir`, paths resolve under the subdir
(`packages/api/AGENTS.md`). Combined convention text is capped at 48,000
characters by default (both for PR-head GitHub fetches and local runs): an
entry that exceeds the remaining budget is truncated with a budget notice, and
later convention docs are skipped once the combined budget is exhausted.

## Skills

Load your repo's skill docs into the reviewer. Each entry is a path (relative to
the checkout) to a `SKILL.md` or a skill directory; loupe reads them and folds
them into the system prompt. This is how you enhance the underlying agent harness
with your repo's own skills: the skills live in the **consuming repo**, not in
loupe. A `skills` path must stay inside the checkout (in-workspace absolute paths are accepted; outside absolute paths, `../`
traversal, and symlinks pointing outside are rejected and skipped). Skills are
bounded to 12,000 characters per skill and 48,000 characters total by default:
oversized entries are truncated with a budget notice, and later skills are
skipped once the combined budget is exhausted.

Two scopes:

- **Top-level `skills`** in `.loupe.json` — applied to **every** reviewer.
- **Per-reviewer `skills`** — added on top for one reviewer. `--skills` /
  `LOUPE_SKILLS` add more at the CLI/Action level. All sources are merged.

```json
{
  "skills": [".agents/skills/i-have-adhd"],
  "reviewers": [
    { "name": "code", "promptFile": "reviewers/bugs.md" },
    {
      "name": "migrations",
      "promptFile": "reviewers/migrations.md",
      "skills": [".agents/skills/db-safety"]
    }
  ]
}
```

## Signal-to-noise features

- **Verification pass** (on by default): after inline findings and PR-level
  `concerns` are produced (and after findings matching threads resolved directly
  or via `@loupe dismiss` by an actor with `write`, `maintain`, or `admin`
  repository permission are filtered out; unauthorized resolutions and replies
  are excluded from suppression and context), a second inference judges each one
  real or not (`real: true|false`), may optionally suggest a lower `severity`
  (downgrade-only:
  `blocker → warning|nit`, `warning → nit`; never escalates), can synthesize
  a committable `suggestion` block for kept findings that lack one (re-validated
  against the exact diff hunk before posting), and in agentic mode on CLI
  harnesses with shell access (`whip`, `claude`, `codex`) can attach a
  collapsible `Verified repro` `proof` block (`{ command, output }`) when
  confirmed with a fast read-only command or targeted test (the built-in `pi`
  harness runs its verifier with read-only repository tools and does not run
  shell commands or emit command-backed proof). Rejected findings
  and concerns are dropped, and the reviewer's noise `profile` is re-applied
  after calibration — so downgrading `blocker → warning` can remove a
  `REQUEST_CHANGES` verdict, and downgrading `warning → nit` is suppressed
  under `chill`. Set `verifyHarness` / `verifyModel` /
  `verifyReasoning` (or the `verify-harness` / `verify-model` /
  `verify-reasoning` Action inputs) to run verification on a second harness or
  model family (cross-model verification); explicit `verifyModel` /
  `verifyHarness` always take precedence. When unset, single-model reviewers
  fall back to the reviewer's own `harness` / `model` (with verifier reasoning
  defaulting to `medium`, preserving `low` when fallback reasoning is `low`,
  and escalating to `high` on shards with a `blocker` or cross-model
  disagreement), while ensembles route majority findings/concerns and minority
  findings per item by preferring a non-author surviving leg (another model
  family, then another model, then another voter): majority findings/concerns
  fall back to the reviewer's default verifier (or a surviving leg when `model`
  is unset) when no non-author survivor exists (for example, unanimous
  consensus), while minority findings skip verification and stay in `uncertain`
  when no explicit verifier or non-author surviving leg exists. `nit` findings
  and `nit` concerns bypass verification, and majority + minority items
  targeting the same verifier are merged into a single verifier call (with
  verifier system-prompt conventions trimmed to 12,000 chars). Whenever a real
  checkout exists (independent of whether the primary review ran agentic or
  headless), the verifier runs agentic: each candidate finding is warmed with
  its diff hunk, +/-30 lines of head-file context, and matching call sites, and
  the verifier reads the surrounding code along with `pr.diff`, type-check
  diagnostics, `everystate` model-checker results, path-scoped learned
  precedents, and prior resolved discussions to confirm or refute each item
  (e.g. whether an early return makes a crash unreachable, whether a caller
  nulls a value), so outside-diff claims are checked against the real code
  instead of acquitting them. Batches smaller than 8 findings stay in one
  bounded verify call; when 8 or more inline findings reach verification, loupe
  groups findings by file path (in deterministic first-appearance order) and
  packs them into parallel shards of up to 6 findings (concurrency 3) using
  global finding IDs and per-shard fail-open isolation; both `whip` and `pi`
  verify shards share the verifier's base `cacheKey` (`sharedCacheKey: true`)
  for KV-cache prefix reuse (with shard-specific `confirmedNote` and
  `sameBatchDuplicateNote` placed after `sharedPrefixLength`), while other
  harnesses keep distinct `:verify:<idx>` shard keys.
  When a verifier shard returns non-empty malformed JSON or prose (excluding
  output consisting solely of closed or truncated leaked tool-call markup,
  which skips JSON repair and continues directly to the remaining retry and
  fallback recovery steps), loupe first runs a single-turn headless JSON syntax
  repair attempt (`agentic: false`, `maxTurns: 1`, `reasoning: "low"`, using
  `repairModel` when configured and distinct from the shard's author models,
  omitting unjudged indices rather than fabricating verdicts). If a shard still
  errors or returns an invalid verdict set and the failure is retryable (not
  `quota`, `rate-limit`, or aborted), loupe retries that shard once (keeping
  the same `shardCacheKey` with `disableContinuation: true` instead of busting
  the cache with a `/retry` suffix, and stepping `verifyReasoning`/`reasoning`
  down from `xhigh`, `high`, or `medium` to `low` after a `timeout` failure
  without ever raising `low`, `minimal`, `none`, or unset values). On ensemble runs, if a primary
  verifier (explicit `verifyModel` / `verifyHarness` or panel leg) still fails
  or returns invalid output on either majority verification (findings and
  concerns) or minority verification, loupe performs a bounded 1-hop fallback
  for unverified items to another surviving panel leg (preferring non-author
  legs, bypassing the explicit-verifier short-circuit, and skipping fallback
  rather than re-running an excluded failed/default verifier when no distinct
  surviving leg exists). If verification still fails or remains invalid,
  majority shard items stay unchanged while surviving shards still apply their
  verdicts, verification is marked `failed`/`invalid`, and the failed verifier
  is recorded in `diagnostics.degradedLegs` with a `verify:` prefix. When no real
  checkout exists, verification runs headless from the diff alone and rejects
  claims that depend on code it can't see. Turn off with `verify: false` /
  `--no-verify`.
- **Ensemble**: run the review across at least 2 legs (`ensemble` at top level or per reviewer, or `--ensemble`). Each entry in `.loupe.json` can be a model string or an object `{ model, harness?, reasoning?, maxTurns? }` so heterogeneous panels can mix harnesses, reasoning levels, and turn caps. Agreement clustering stays anchor-based (non-transitive): within 5 lines on the same file, findings agree when their bodies corroborate (`bodySimilarity >= 0.28` backed by at least 2 shared stemmed content tokens with token Jaccard `>= 0.25`, or token Jaccard `>= 0.35` with `>= 2` shared tokens and `bodySimilarity >= 0.15`, or single-token bodies with `bodySimilarity >= 0.25` and token Jaccard `>= 0.50`); distinct voters up to 12 lines apart also cluster when titles match (`titleSimilarity >= 0.50` with `bodySimilarity >= 0.10`, or `titleSimilarity >= 0.60` when both titles have 4+ words) or when at least 2 distinctive backticked code identifiers (`>= 6` chars, keeping dotted member expressions intact) overlap with `bodySimilarity >= 0.05`. Same-voter findings stay separate unless within 5 lines and meeting `bodySimilarity >= 0.45`, while off-diff note deduplication (`dedupeNotes`) uses its own `NOTE_SIMILARITY_THRESHOLD` (`0.10`) so paraphrased notes still collapse. With a HEAD checkout, a strong semantic match (`bodySimilarity >= 0.25` plus corroborated bodies, matching titles, or `>= 2` shared code identifiers) can also cluster findings from distinct voters up to 80 lines apart in the same enclosing function or method. Votes are deduplicated by effective `(canonicalModel, harness, reasoning)` voter identity (`resolveEnsembleVoterIds` keeps plain `provider/model` when models are distinct and appends `@<harness>` / `@<reasoning>` only for differing dimensions on intentionally repeated models; exact duplicate legs are rejected by config validation) against the full configured distinct-voter panel denominator (so duplicate entries or a failed leg can never manufacture a false majority). The verification pass runs concurrently on majority-confirmed findings/concerns and high-severity (`blocker` / `warning`) minority findings. Explicit `verifyHarness` / `verifyModel` / `verifyReasoning` take precedence; when `verifyModel` and `verifyHarness` are unset on an ensemble, both majority findings/concerns and minority findings prefer a non-author surviving leg per item (another model family, then model, then voter): majority findings/concerns fall back to the reviewer's default verifier (or a surviving leg when `model` is unset) when no non-author survivor exists (for example, unanimous consensus), while minority findings skip verification and remain in `uncertain` when no explicit verifier or non-author surviving leg exists (if a primary verifier fails or returns invalid output on either majority findings/concerns or minority findings, loupe performs a bounded 1-hop fallback to another surviving panel leg, preferring non-author legs and excluding the failed/default verifier when no distinct candidate remains, before failing open). A minority finding promotes to inline as verified ONLY on an explicit `real: true` verdict whose calibrated severity stays `blocker` or `warning` (never on `skipped`, missing verdict IDs, or downgrades to `nit`), is deduplicated against confirmed inline findings at the strict `0.45` similarity threshold within 3 lines (upgrading severity and merging consensus/verification metadata when a matching minority finding is more severe rather than dropping a blocker), and is badged distinctly as a verified below-majority finding (``🔎 <agreed>/<panel> (`model-a`, ...) · verified by `verifier` ``, e.g. `1/2` or `2/4`) from majority-confirmed multi-model consensus (``🤝 <agreed>/<panel> (`model-a`, `model-b`)``, e.g. `2/2` or `3/4`, with optional `` · verified by `verifier` ``; summary tables use compact variants). Separately, if minority verification still ends `failed` or `invalid` after retry and fallback, unverified minority `blocker` findings surface inline as non-blocking `warning` comments prefixed with `[Unverified blocker]` (plus an unverified notice blockquote, removed from `uncertain`, marking the run degraded without escalating to `REQUEST_CHANGES`), while unverified minority `warning` findings and `skipped` / `verify: false` items stay in `uncertain`. Explicitly refuted (`real: false`) and already-dismissed minority findings are dropped from the lower-confidence drawer too. Higher precision at N× the review cost.
- **Noise profile**: `quiet` posts only blockers, `chill` (default) blockers +
  warnings, `assertive` everything. Both prompt-level and a hard severity
  filter across inline findings, PR-level `concerns` (pre- and
  post-verification), and off-diff notes.
- **Comment cap**: at most `maxComments` (default 10) inline comments per
  review. Applied before verification on `warning` findings (always keeping
  `blocker` findings in the verification set, capping minority `warning`
  verification candidates to remaining slots, and dropping excess unverified
  warnings before verification with `cappedDropped` telemetry) and again at
  publish time: when there are more surviving findings, they are ranked by
  severity (`blocker` > `warning` > `nit`), the top ones go inline, and the
  rest are listed in a collapsed "Additional findings" section of the summary.
  A demoted blocker still yields a REQUEST_CHANGES verdict. Failed
  severity-escalation fallback comments are preserved inline ahead of normal cap
  ranking and can cause a review to exceed `maxComments`.
- **Path instructions** — per-glob natural-language guidance injected only when
  a matching file changed (e.g. "in `**/*.sql`, flag full-table locks").
- **Incremental review** — on a re-review, loupe reassesses only the in-scope
  files changed since its last review of the PR. The whole in-scope PR diff is
  still written to disk as context, and the prompt names the files to reassess.
  Findings anchored on other files are dropped (counted in the run details).
  Prior comments are cleaned up only on the reassessed files, per
  `priorComments`. `--full` / `full: true` forces a whole-PR review. If the
  history lookup or compare fails, loupe does a full review and touches no
  prior comment.
- **Run details** - expanded and standalone summaries carry a collapsed
  `Run details` block listing verified `Checked` notes (when present), a
  conditional `Model` row (primary model + harness or ensemble panel models,
  plus `verifier: <model>` or `verifiers: <m1>, <m2>` when verification ran), the review mode (agentic,
  headless, or fallback), verification status, scope, any non-zero
  filtered/off-diff counts (zero counters are omitted), a conditional `Ensemble`
  row when any ensemble leg failed and was dropped or a verifier failed (`degradedLegs`, with failed verifiers prefixed as `verify:<model>` or `verify:<harness>`) or when a leg fell back
  to diff-only (`fallbackLegs`), preserving `@harness`/`@reasoning` voter
  qualifiers on repeated-model panels, optional `Shards` (when a large PR was
  automatically split into multiple shards, appending uncovered-file counts when
  any focus file has zero surviving coverage, which marks the run degraded and
  excludes uncovered paths from prior-thread cleanup and baseline advancement),
  optional `Coverage` (non-sharded defensive case when `uncoveredFiles > 0`),
  `Turn-capped` (when `truncatedLegs` is non-empty after a non-inlined leg hit
  its turn-limit wrap-up, which marks the run degraded and always blocks stale
  `REQUEST_CHANGES` dismissal; attempt 1 holds the prior baseline and may record
  cleanly completed files in `loupe:partial-patches:`, while consecutive
  turn-cap-only attempt 2 advances `sha=` on the degraded marker so large PRs
  do not loop indefinitely; inlined wrap-up does not populate `truncatedLegs`
  or degrade the run), and a
  conditional `Runtime` row (duration plus token/cache usage when reported). In
  combined
  summaries, passed (clean) reviewers group into one shared collapsed `<details>`
  drawer that renders each reviewer's `Checked` notes and compact metadata line
  (`Model: ...`, `Mode: ...`, `Verification: ...`, `Scope: ...`, optional
  `Filtered: ...`, optional `Runtime: ...`, and `Commit: ...`) directly instead
  of nested `Run details` toggles. The stat line and overview table show
  `⚠️ degraded run` when the review lost something.
- **Reviewer failures are visible**: a reviewer that throws posts a
  `⚠️ loupe · <name> could not complete this review` comment (no marker, no
  SHA) when the PR is still open (skipped if the PR is already merged or
  closed, while failing open on PR-status API errors), and the job exits 1;
  the other reviewers still run.

## What a review looks like

loupe posts inline, line-anchored findings as a real GitHub **review** with an
empty body. In multi-reviewer runs it maintains one combined summary issue
comment (updating in place on re-review); standalone single-reviewer runs
maintain one persistent summary comment per reviewer.

- **Summary comment**: combined summaries open with an aggregate verdict header
  (`## 🔍 Loupe review · ...`), a top-level GitHub Alert banner (`[!CAUTION]` for
  blockers, `[!IMPORTANT]` for failed or degraded reviewers), a priority-sorted
  overview table (`Reviewer | Verdict | Scope | Summary`, inserting a
  conditional `Model` column right after `Reviewer` whenever any displayed row
  has primary or panel model metadata, plus `Commit` when reviewers span
  multiple SHAs), an incremental progress strip (`resolved on PR
  · open` with a commit compare link when the reviewed SHA advances or resolved
  threads exist),
  and a unified cross-reviewer **Findings to address** triage table with direct
  thread/diff jump links, suggestion/repro badges, and a batch-apply tip when 2+
  non-overlapping suggestions exist. Below the cockpit sit expanded sections for
  any non-clean-collapsible reviewer (findings, concerns, off-diff or dropped
  notes, failures, degraded runs, or model diagrams/details), with
  severity-matched Alert callouts for **PR-level concerns**, optional
  **Highlights**, model Mermaid diagram or deterministic **Blast radius map**
  (when external callers, `elevated`/`high` churn hotspots, or 4+ changed files
  exist; auto-opened for blocker+caller/`elevated`/`high`-hotspot maps), **Other
  notes**, and `Run details` (combined summaries use the unified **Findings to
  address** table at the top instead of repeating a per-reviewer findings table;
  standalone single-reviewer summaries keep their clickable findings table),
  followed by one shared collapsed drawer for passed reviewers, a copyable
  aggregate **Prompt for AI agent** drawer, and a quiet footer with `Not run`
  reviewers and `<kbd>@loupe</kbd>` command hints. See
  [GitHub objects](./how-it-works/github-objects.md#summary-comment-body) for
  the full layout.
- **Inline comments**: one per `finding`, on the exact diff line, rendered with
  a bold `####` headline (when `title` is present), severity + reviewer badge +
  clickable `View in diff` link, auto-linked `path:line` citations for changed
  PR files (plus finding/note paths), collapsed `Referenced code` permalink
  drawers, `[!TIP]` callout for prose `**Fix:**`
  guidance (or a top-level committable `suggestion` block), optional `Verified
  repro` proof drawer, and an optional collapsed copyable `Prompt for AI agent`
  drawer (omitted if needed to stay under GitHub's comment size cap). If
  the model's line is a few off (common in agentic mode), loupe **snaps it to
  the nearest commentable line** rather than demoting it to a note, so findings
  land inline.

## Severities

Findings use `blocker` \| `warning` \| `nit`. Models often emit off-scale values
(`major`, `critical`, `minor`, …); loupe normalizes them and defaults unknowns to
`warning`. Any `blocker` among inline findings makes the verdict
`REQUEST_CHANGES`.

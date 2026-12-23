import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import type { Logger } from "@loupe/logger";

import { HarnessError, classifyHarnessError } from "./errors";
import { piHarness } from "./pi";
import type { PiScanCache } from "./pi-tools";
import type { HarnessTraceEvent } from "./trace";
import {
  MIN_SECRET_LENGTH,
  createStreamingRedactor,
  envSecretValues,
  forwardedSecretValues,
  redactSecrets,
} from "./trace";
import { PINNED_WHIP_TAG, resolveWhipBinary } from "./whip-binary";

export {
  HarnessError,
  classifyHarnessError,
  isNonRetryableHarnessError,
  type HarnessErrorKind,
} from "./errors";
export {
  DEFAULT_COMPACTION_KEEP_RECENT_TURNS,
  DEFAULT_COMPACTION_MAX_TOKENS,
  DEFAULT_PI_MAX_TURN_THINKING_CHARS,
  DEFAULT_PI_MAX_TURN_THINKING_MS,
  PI_CREDENTIAL_KEYS,
  applyOpenRouterThinkingBudgetPayload,
  applySharedPrefixCacheControl,
  clearPiPromptCacheKeyMemo,
  compactPiContext,
  compactPiContextWithWatermark,
  estimatePiContextTokens,
  isCompleteJsonObjectText,
  isRetryableTurnError,
  lengthRecoveryThinkingLevel,
  piHarness,
  quotaScopeKey,
  resolvePiModel,
  thinkingBudgetsForCharLimit,
  thinkingLimitStepDownLevel,
  wrapUpThinkingLevel,
  type CompactPiContextOptions,
  type CompactPiContextResult,
  type PiHarnessOptions,
  type ResolvedPiModel,
} from "./pi";
export {
  ALLOWED_GIT_SUBCOMMANDS,
  MAX_READ_BYTES,
  MAX_READ_FILES_BATCH,
  MAX_READ_FILES_BATCH_BYTES,
  clearGitNeutralizerCache,
  createPiScanCache,
  createPiTools,
  isSensitivePath,
  isShallowOrBloblessRepo,
  PiScanCache,
  resolveJailedPath,
  resolveReadablePath,
  type CreatePiToolsOptions,
  type PiToolList,
  type PiToolMetrics,
} from "./pi-tools";
export * from "./trace";

/** Compatibility overrides for custom OpenAI-compatible endpoints (forwarded to pi-ai). */
export type WhipProviderCompat = {
  readonly supportsStore?: boolean;
  readonly supportsDeveloperRole?: boolean;
  readonly supportsReasoningEffort?: boolean;
  readonly promptCacheKeyMode?: "auto" | "enabled" | "disabled";
  readonly maxTokensField?: "max_completion_tokens" | "max_tokens";
  readonly requiresToolsWithToolHistory?: boolean;
  readonly requiresReasoningContentOnAssistantMessages?: boolean;
  readonly cacheControlFormat?: "anthropic";
  readonly sendSessionAffinityHeaders?: boolean;
  readonly sessionAffinityFormat?: "openai" | "openai-nosession" | "openrouter";
  readonly supportsLongCacheRetention?: boolean;
};

/** Optional per-model context window, output token, compaction, and compat overrides for custom or newly released models. */
export type WhipModelOverride = {
  readonly contextWindow?: number;
  readonly maxTokens?: number;
  readonly compactionMaxTokens?: number;
  readonly compat?: WhipProviderCompat;
};

/** One OpenAI-compatible provider entry inside a `WhipConfig`. */
export type WhipProvider = {
  /** Provider key (e.g. "inference-net", "litellm"). */
  readonly name: string;
  readonly baseUrl: string;
  /** Env var the harness reads the API key from at runtime (e.g. "INFERENCE_API_KEY", "LITELLM_API_KEY"). */
  readonly apiKeyEnv: string;
  /** Display label; defaults to `name`. */
  readonly label?: string;
  /** Models routed through this provider. Optional on the primary `provider` (falls back to top-level `models`). */
  readonly models?: readonly string[];
  /** Optional default contextWindow for models served by this provider. */
  readonly contextWindow?: number;
  /** Optional default maxTokens for models served by this provider. */
  readonly maxTokens?: number;
  /** Optional OpenAI-completions compatibility overrides for this provider. */
  readonly compat?: WhipProviderCompat;
};

/**
 * A whip provider + model catalog, declared in loupe's config so the review
 * workflow doesn't have to hand-write `~/.whip/config.json` in a CI step. When
 * present, the whip harness materializes it into a throwaway config dir and
 * points `WHIP_HOME` at it, never touching a developer's real `~/.whip`.
 * Additional custom providers (for example a LiteLLM proxy alongside
 * Inference.net) can be listed under `providers`.
 */
export type WhipConfig = {
  /** Primary OpenAI-compatible provider whip/pi routes through. */
  readonly provider: WhipProvider;
  /** Optional additional OpenAI-compatible providers (each with its own baseUrl, apiKeyEnv, and models). */
  readonly providers?: readonly WhipProvider[];
  /** Models the primary provider may route to (the panel). The first is the default if unset. */
  readonly models: readonly string[];
  /** Default model; defaults to the review's model, else the first in `models`. */
  readonly defaultModel?: string;
  /** Optional ordered fallback model specs when the primary model fails transiently or hits quota/rate limits. */
  readonly fallbackModels?: readonly string[];
  /** Optional per-model contextWindow, maxTokens, and compat overrides keyed by model id or provider/model. */
  readonly modelOverrides?: Readonly<Record<string, WhipModelOverride>>;
  /** Optional default contextWindow override for custom models under the primary provider. */
  readonly contextWindow?: number;
  /** Optional default maxTokens override for custom models under the primary provider. */
  readonly maxTokens?: number;
  /** Optional default OpenAI-completions compatibility overrides for custom providers. */
  readonly compat?: WhipProviderCompat;
};

/**
 * Return every custom provider declared in `cfg` (primary `provider` followed
 * by any `providers` entries), preserving each provider object verbatim.
 */
export function listWhipProviders(cfg: WhipConfig): readonly WhipProvider[] {
  return [cfg.provider, ...(cfg.providers ?? [])];
}

/**
 * Return the models list owned by `provider` inside `cfg`. For the primary
 * provider, merges any `provider.models` with top-level `cfg.models` so
 * declaring `provider.models` never silently drops top-level `models`.
 */
export function whipProviderModels(
  cfg: WhipConfig,
  provider: WhipProvider,
): readonly string[] {
  if (provider !== cfg.provider) return provider.models ?? [];
  if (!provider.models || provider.models.length === 0) return cfg.models;
  return [...new Set([...provider.models, ...cfg.models])];
}

/** Return the deduplicated list of `apiKeyEnv` names declared across all providers in `cfg`. */
export function whipApiKeyEnvs(cfg: WhipConfig | undefined): readonly string[] {
  if (!cfg) return [];
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const p of listWhipProviders(cfg)) {
    if (!seen.has(p.apiKeyEnv)) {
      seen.add(p.apiKeyEnv);
      keys.push(p.apiKeyEnv);
    }
  }
  return keys;
}

/**
 * Resolve the model and explicit `-p <provider>` target for the `whip` CLI.
 * When `model` uses `<provider>:<modelId>` syntax matching a configured
 * provider, strips the prefix and preserves `provider` so `whip` routes via
 * `-p <provider>` instead of `defaultProvider`. When a plain model ID matches
 * a secondary provider in `cfg.providers`, sets `provider` to that provider
 * so `defaultProvider` does not hijack it.
 */
export function resolveWhipTargetForCli(
  model: string | undefined,
  cfg: WhipConfig | undefined,
): { readonly model?: string; readonly provider?: string } {
  if (!model || !cfg) return { model };
  const providers = listWhipProviders(cfg);
  const colonIdx = model.indexOf(":");
  if (colonIdx > 0 && colonIdx < model.length - 1) {
    const prefix = model.slice(0, colonIdx);
    const rest = model.slice(colonIdx + 1);
    const matched = providers.find((p) => p.name === prefix);
    if (matched) {
      const models = whipProviderModels(cfg, matched);
      if (models.length === 0 || models.includes(rest)) {
        return { model: rest, provider: matched.name };
      }
    }
  }
  const primaryModels = whipProviderModels(cfg, cfg.provider);
  if (primaryModels.includes(model)) {
    return { model };
  }
  const extraMatch = (cfg.providers ?? []).find((p) =>
    whipProviderModels(cfg, p).includes(model),
  );
  if (extraMatch) {
    return { model, provider: extraMatch.name };
  }
  return { model };
}

/**
 * Normalize a model spec for the `whip` CLI's `-m` flag. Prefer
 * {@link resolveWhipTargetForCli} when the provider name is also needed.
 */
export function resolveWhipModelForCli(
  model: string | undefined,
  cfg: WhipConfig | undefined,
): string | undefined {
  return resolveWhipTargetForCli(model, cfg).model;
}

/**
 * Maximum UTF-8 byte/character length enforced by OpenAI-compatible endpoints
 * for `prompt_cache_key`.
 */
export const MAX_PROMPT_CACHE_KEY_LENGTH = 64;

/**
 * Compact a prompt-cache key to at most {@link MAX_PROMPT_CACHE_KEY_LENGTH}
 * UTF-8 bytes so strict providers accept it without a rejected retry. Keys
 * already within the 64-byte budget pass through unchanged; longer keys keep an
 * up-to-47-byte, Unicode code-point-safe prefix plus a deterministic 16-hex
 * SHA-256 suffix so sibling shards stay distinct and cross-run prefix caching
 * remains stable.
 */
export function normalizePromptCacheKey(cacheKey: string): string {
  if (Buffer.byteLength(cacheKey, "utf8") <= MAX_PROMPT_CACHE_KEY_LENGTH) {
    return cacheKey;
  }
  const digest = createHash("sha256")
    .update(cacheKey)
    .digest("hex")
    .slice(0, 16);
  // Slice by Unicode code point while keeping UTF-8 byte length <= 47 so we
  // never split surrogate pairs or exceed 64 bytes/characters on any provider.
  const maxPrefixBytes = MAX_PROMPT_CACHE_KEY_LENGTH - 17;
  let prefix = "";
  let prefixBytes = 0;
  for (const ch of cacheKey) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (prefixBytes + chBytes > maxPrefixBytes) break;
    prefix += ch;
    prefixBytes += chBytes;
  }
  return `${prefix}-${digest}`;
}

/**
 * What a harness needs to run a review: the system prompt (reviewer persona +
 * output contract) and the user prompt (the diff), the model to use, a working
 * directory it may read from, the resolved secrets to inject into its subprocess
 * env (e.g. ANTHROPIC_API_KEY), and a logger so subprocess output is observable.
 */
/** Reasoning effort passed to the harness natively (whip defaultEffort, claude --effort, codex model_reasoning_effort). */
export type ReasoningEffort = "low" | "medium" | "high";

/** Prompt-cache retention tier forwarded to providers that support it. */
export type PromptCacheRetention = "none" | "short" | "long";

/** Default timeout (ms) for an optional shared-prefix cache pre-warm call. */
export const DEFAULT_PREWARM_TIMEOUT_MS = 15_000;

/**
 * Context passed to {@link Harness.prewarm} to warm a shared prompt prefix in
 * provider KV cache before concurrent reviewers or shards fan out.
 */
export type HarnessPrewarmContext = {
  readonly systemPrompt: string;
  /** Exact PR-shared prefix of the initial user prompt to cache-warm. */
  readonly sharedUserPrefix: string;
  readonly model?: string;
  readonly agentic?: boolean;
  readonly readOnly?: boolean;
  /** Reasoning effort matched against the detector leg so thinking settings align. */
  readonly reasoning?: ReasoningEffort;
  readonly workdir: string;
  readonly env: Record<string, string>;
  readonly whipConfig?: WhipConfig;
  readonly cacheKey?: string;
  readonly cacheRetention?: PromptCacheRetention;
  /** Short timeout in ms (defaults to {@link DEFAULT_PREWARM_TIMEOUT_MS}). */
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  /** Optional trace sink so warm-up token usage and cost roll into review totals. */
  readonly trace?: (event: HarnessTraceEvent) => void;
  /** Phase label attached to emitted warm-up trace events (defaults to `"prewarm"`). */
  readonly phase?: string;
  readonly logger: Logger;
};

/** Result returned by {@link Harness.prewarm} when a warm-up is skipped. */
export type HarnessPrewarmResult = {
  readonly skipped?: boolean;
  readonly reason?: string;
};

/** Context passed to {@link Harness.resolveCacheTarget} to identify the routed provider, endpoint, and model. */
export type HarnessCacheTargetContext = {
  readonly model?: string;
  readonly env?: Record<string, string>;
  readonly whipConfig?: WhipConfig;
};

export type HarnessContext = {
  readonly systemPrompt: string;
  readonly userPrompt: string;
  /**
   * Character length of the PR-shared prefix at the start of `userPrompt`
   * under `promptLayout: "shared-prefix"`. Harnesses that support explicit
   * prefix cache breakpoints (for example `pi` on Anthropic or
   * `cacheControlFormat: "anthropic"` endpoints) split the initial user message
   * at this offset so sibling reviewers and shards hit the cached prefix.
   */
  readonly sharedUserPrefixLength?: number;
  /**
   * True when `cacheKey` is intentionally shared across concurrent sibling
   * sessions (reviewers or shards). Harnesses that attach stateful thread
   * continuations to `sessionId` disable thread continuation while keeping
   * prompt-cache routing keys and cache breakpoints active.
   */
  readonly sharedCacheKey?: boolean;
  /** Model id, harness-specific (e.g. "moonshotai/kimi-k3.1-pro", "claude-opus-4-8"). */
  readonly model?: string;
  /** Optional fallback model specs tried in order when the primary model fails. */
  readonly fallbackModels?: readonly string[];
  /**
   * Optional model ids that harness-level or config-level failover must not
   * select (for example, finding author models during independent verification).
   */
  readonly excludedFallbackModels?: readonly string[];
  /** Allow the agent to use tools and explore the checkout (vs diff-only). */
  readonly agentic?: boolean;
  /**
   * Keep the harness read-only (default `true` for reviews). Set to `false`
   * only when the caller explicitly runs edits inside an isolated worktree
   * (such as `runVerifiedFix`).
   */
  readonly readOnly?: boolean;
  /**
   * True when `workdir` is an immutable commit snapshot (such as a CI PR
   * checkout) where external edits cannot occur during the run. Allows
   * read-only tools to retain directory scan caches across turns; defaults
   * to `false` so local/MCP reviews on live worktrees stay fresh.
   */
  readonly immutableSnapshot?: boolean;
  /**
   * Optional run-scoped read-only scan cache shared across harness sessions
   * over the same checkout (reviewers, ensemble legs, verify passes). Used by
   * `pi` only when `immutableSnapshot` is true and the session is read-only.
   */
  readonly scanCache?: PiScanCache;
  /**
   * Optional explicit absolute file paths outside `workdir` that read-only
   * inspection tools may read (for example, the temporary `pr.diff` file
   * written for agentic reviews). Never writable.
   */
  readonly allowedReadPaths?: readonly string[];
  readonly workdir: string;
  readonly env: Record<string, string>;
  /** whip provider/model catalog to materialize into a throwaway WHIP_HOME. */
  readonly whipConfig?: WhipConfig;
  /** Cap on the agentic tool loop; harness default (10) when unset. */
  readonly maxTurns?: number;
  /** Optional discretionary context compaction trigger ceiling in tokens (harness default 64000). */
  readonly compactionMaxTokens?: number;
  /**
   * Native reasoning effort. Unset leaves the harness's own default in place
   * (whip picks a model-aware default; claude/codex use their config).
   */
  readonly reasoning?: ReasoningEffort;
  /** Stable prompt-cache key (e.g. repo/reviewer) so the provider reuses the
   * cached system prefix across runs. Passed to whip as -cache-key. */
  readonly cacheKey?: string;
  /** Explicit prompt-cache retention preference for supported harnesses (e.g. pi). */
  readonly cacheRetention?: PromptCacheRetention;
  /** Optional cancellation signal forwarded by callers (e.g. MCP request abort). */
  readonly signal?: AbortSignal;
  /**
   * Optional trace sink. When supplied, every harness event (reasoning deltas,
   * text, tool_start/tool_end, done/error) is normalized and emitted here so a
   * caller can observe/record the run's progress and outcome without parsing
   * raw subprocess output. No-op when unset.
   */
  readonly trace?: (event: HarnessTraceEvent) => void;
  /**
   * Optional label for which pass or phase this context belongs to (e.g.
   * "primary", "fallback", "ensemble:model", "verify"). Carried onto emitted
   * trace events and structured harness logs; purely informational.
   */
  readonly phase?: string;
  /** Optional reviewer name (e.g. "code", "migrations") bound onto structured harness logs. */
  readonly reviewer?: string;
  /**
   * Set to `true` when the caller expects a single raw JSON object response.
   * Harnesses use this to append JSON-only reminders to wrap-up and empty-text
   * recovery turns without affecting free-form prose callers (such as chat).
   */
  readonly expectJson?: boolean;
  /**
   * Optional callback invoked with the actual resolved model identifier (and
   * again if the harness switches to a fallback model) so callers can record
   * which model actually produced the answer.
   */
  readonly onResolvedModel?: (model: string) => void;
  readonly logger: Logger;
};

/** Create a child logger bound with `reviewer` and `phase` context when present. */
export function harnessChildLogger(ctx: HarnessContext, name: string): Logger {
  const bound: Record<string, unknown> = {};
  if (ctx.reviewer) bound["reviewer"] = ctx.reviewer;
  if (ctx.phase) bound["phase"] = ctx.phase;
  return Object.keys(bound).length > 0
    ? ctx.logger.child(name, bound)
    : ctx.logger.child(name);
}

/** Optional capability flags declared by a harness for prompt tailoring. */
export type HarnessCapabilities = {
  /** Whether the harness exposes shell execution (defaults to `true`). */
  readonly shell?: boolean;
  /** Whether the harness can spawn subagents (defaults to `true`). */
  readonly subagents?: boolean;
};

/**
 * A coding-agent CLI or in-process loop wrapped as a reviewer. `review` runs
 * to completion and returns raw text; parsing findings out of that text is the
 * core's job, not the harness's — keeps adapters dumb and swappable.
 */
export type Harness = {
  readonly name: string;
  /** Which secret keys this harness expects to find in `ctx.env`. */
  readonly credentialKeys: readonly string[];
  /** Optional runtime capability flags; omitted fields default to `true`. */
  readonly capabilities?: HarnessCapabilities;
  /**
   * True when the harness handles turn-level transient retries internally,
   * so callers can avoid wrapping it in redundant full-session retries.
   */
  readonly handlesTransientRetries?: boolean;
  /** Is the harness installed and runnable? */
  available(): Promise<boolean>;
  review(ctx: HarnessContext): Promise<string>;
  /**
   * Optional minimal warm-up call for a shared `[tools, systemPrompt, sharedUserPrefix]`
   * prefix before launching concurrent fan-out legs. Callers must treat errors
   * as strictly non-fatal.
   */
  prewarm?(ctx: HarnessPrewarmContext): Promise<HarnessPrewarmResult | void>;
  /**
   * Optional pure route-identity resolver returning a stable key for the
   * resolved `(provider, endpoint, model)` target so shared-prefix cache keys
   * and pre-warm groups never conflate direct and gateway routes.
   */
  resolveCacheTarget?(ctx: HarnessCacheTargetContext): string;
  /**
   * Optional pure pre-flight check for whether shared-prefix pre-warming is
   * supported for this `(model, env, whipConfig, reasoning, cacheRetention)`
   * configuration. Returning `false` lets callers release sessions immediately
   * without waiting on a pre-warm barrier (for example when
   * `promptCacheKeyMode: "disabled"` or cache warming is non-replayable).
   */
  supportsPrewarm?(
    ctx: HarnessCacheTargetContext & {
      readonly reasoning?: ReasoningEffort;
      readonly cacheRetention?: PromptCacheRetention;
    },
  ): boolean;
};

/**
 * Minimal non-secret process-level vars a harness child needs to run. In the
 * Action every secret is injected into process.env, so spreading `...process.env`
 * into the child would hand every spawned harness the full secret set regardless
 * of its declared `credentialKeys`. Build the child env explicitly from this
 * safelist instead, merged with only the resolved credentials in `ctx.env`.
 */
const CHILD_ENV_SAFELIST = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "SHELL",
  "USER",
  // Proxy / TLS config a runner may need to reach the provider. Non-secret
  // infrastructure settings, not credentials — a proxied/corporate runner can't
  // make outbound HTTPS without them.
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
] as const;

/**
 * The explicit child env for a spawned harness: the safelist above plus any
 * `WHIP_*` the parent exports, merged with `ctx.env` (the resolved
 * credentialKeys, which also carries the materialized WHIP_HOME when set).
 */
function childEnv(ctxEnv: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of CHILD_ENV_SAFELIST) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith("WHIP_") && value !== undefined) env[key] = value;
  }
  return { ...env, ...ctxEnv };
}

/**
 * Hard ceiling on a single harness subprocess, so a model that hangs (stuck
 * stream, wedged tool loop) is bounded rather than consuming the whole CI job's
 * wall-clock. Overridable via LOUPE_HARNESS_TIMEOUT_MS; default 15 minutes —
 * comfortably above a real agentic run, well below a GitHub Actions job timeout.
 */
const HARNESS_TIMEOUT_MS = (() => {
  const raw = Number(process.env["LOUPE_HARNESS_TIMEOUT_MS"]);
  return Number.isFinite(raw) && raw > 0 ? raw : 15 * 60_000;
})();

/**
 * Ceiling on continuous silence (no stdout/stderr bytes at all) from a
 * streaming harness subprocess, so a wedged upstream stream fails fast
 * instead of burning the full 15-minute wall-clock timeout. Overridable via
 * LOUPE_HARNESS_IDLE_TIMEOUT_MS; default 5 minutes.
 */
const HARNESS_IDLE_TIMEOUT_MS = (() => {
  const raw = Number(process.env["LOUPE_HARNESS_IDLE_TIMEOUT_MS"]);
  return Number.isFinite(raw) && raw > 0 ? raw : 5 * 60_000;
})();

/** Minimal child-process handle needed to tear down a subprocess tree. */
export type KillableChild = Pick<ChildProcess, "kill"> & {
  readonly pid?: number;
  readonly stdout?: { destroy?: () => void } | null;
  readonly stderr?: { destroy?: () => void } | null;
  readonly unref?: () => void;
};

/**
 * Terminate a harness subprocess and, when spawned detached on POSIX, its whole
 * process group so child tool commands (bash, subagents, everystate) do not
 * survive as orphans holding stdio pipes open.
 */
export function killProcessTree(
  child: KillableChild,
  signal: NodeJS.Signals = "SIGKILL",
  detached = false,
): void {
  if (detached && child.pid) {
    try {
      process.kill(-child.pid, signal);
    } catch {
      try {
        child.kill(signal);
      } catch {
        // Process already exited.
      }
    }
  } else {
    try {
      child.kill(signal);
    } catch {
      // Process already exited.
    }
  }
  child.stdout?.destroy?.();
  child.stderr?.destroy?.();
  child.unref?.();
}

/**
 * Kill `child` if it outlives the timeout and reject with a classifiable error.
 * Returns a clear() the caller invokes on normal completion. A post-kill
 * `close`/`error` that rejects again is a harmless no-op on a settled promise.
 */
export function armTimeout(
  child: KillableChild,
  label: string,
  reject: (err: HarnessError) => void,
  detached = false,
  timeoutMs = HARNESS_TIMEOUT_MS,
): () => void {
  const effectiveMs = Math.max(1, Math.floor(timeoutMs));
  const timer = setTimeout(() => {
    killProcessTree(child, "SIGKILL", detached);
    reject(
      new HarnessError(`${label} timed out after ${effectiveMs}ms`, "timeout"),
    );
  }, effectiveMs);
  timer.unref?.();
  return () => clearTimeout(timer);
}

/** Control handle for `armIdleTimeout`. */
export type IdleTimerHandle = {
  readonly touch: () => void;
  readonly pause: () => void;
  readonly resume: () => void;
  readonly clear: () => void;
};

/**
 * Kill `child` if it emits no output for `idleMs` milliseconds. Calling
 * `touch()` resets the deadline whenever stdout/stderr activity arrives.
 * Calling `pause()` suspends the idle deadline during silent blocking tools
 * (such as `whip`'s `subagent` tool, which does not stream inner progress while
 * the hard wall-clock ceiling remains armed); `touch()` is ignored while paused
 * until `resume()` re-arms a fresh idle window.
 */
export function armIdleTimeout(
  child: KillableChild,
  label: string,
  reject: (err: HarnessError) => void,
  idleMs = HARNESS_IDLE_TIMEOUT_MS,
  detached = false,
): IdleTimerHandle {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cleared = false;
  let paused = false;
  const reset = (): void => {
    if (cleared || paused) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      if (cleared || paused) return;
      cleared = true;
      timer = undefined;
      killProcessTree(child, "SIGKILL", detached);
      reject(
        new HarnessError(
          `${label} stalled with no output for ${idleMs}ms`,
          "timeout",
        ),
      );
    }, idleMs);
    timer.unref?.();
  };
  reset();
  return {
    touch: reset,
    pause: () => {
      if (cleared) return;
      paused = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
    resume: () => {
      if (cleared || !paused) return;
      paused = false;
      reset();
    },
    clear: () => {
      cleared = true;
      paused = false;
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
  };
}

function commandExists(cmd: string): Promise<boolean> {
  return new Promise((resolve) => {
    const p = spawn("which", [cmd], { stdio: "ignore" });
    p.on("error", () => resolve(false));
    p.on("close", (code) => resolve(code === 0));
  });
}

/**
 * Run a command, feed `stdin` in, resolve with stdout. stderr is streamed to the
 * logger at debug (live visibility into what the agent is doing), and the full
 * stdout is logged at debug on completion so an empty or non-JSON response is
 * diagnosable. A non-zero exit rejects with stderr.
 */
export function runCli(
  cmd: string,
  args: readonly string[],
  stdin: string,
  ctx: HarnessContext,
): Promise<string> {
  const log = harnessChildLogger(ctx, cmd);
  const secrets = [
    ...envSecretValues(process.env),
    ...forwardedSecretValues(ctx.env),
  ];
  const emit = (event: HarnessTraceEvent): void =>
    ctx.trace?.({
      ...event,
      ...(event.type === "done"
        ? { text: redactSecrets(event.text, secrets) }
        : event.type === "error"
          ? { error: redactSecrets(event.error, secrets) }
          : {}),
      model: event.model ?? ctx.model,
      phase: event.phase ?? ctx.phase,
    });
  if (ctx.signal?.aborted) {
    const msg = `${cmd} aborted`;
    emit({ type: "error", error: msg });
    return Promise.reject(new HarnessError(msg, "unknown"));
  }
  log.debug("Spawning harness", {
    args: args.map((a) => redactSecrets(a, secrets)),
    cwd: ctx.workdir,
    model: ctx.model,
  });
  return new Promise((resolve, reject) => {
    const detached = process.platform !== "win32";
    const child = spawn(cmd, args, {
      cwd: ctx.workdir,
      env: childEnv(ctx.env),
      detached,
    });
    let settled = false;
    let onAbort: (() => void) | undefined;
    const cleanup = (): void => {
      clearTimer();
      if (onAbort) {
        ctx.signal?.removeEventListener("abort", onAbort);
      }
    };
    const settleResolve = (value: string): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const settleReject = (err: HarnessError): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const clearTimer = armTimeout(child, cmd, settleReject, detached);
    if (ctx.signal) {
      onAbort = () => {
        killProcessTree(child, "SIGTERM", detached);
        // Leave the unref'd SIGKILL escalation armed even after the direct child
        // exits so grandchildren that trap or delay SIGTERM are still terminated.
        setTimeout(() => {
          killProcessTree(child, "SIGKILL", detached);
        }, 2_000).unref?.();
        const msg = `${cmd} aborted`;
        emit({ type: "error", error: msg });
        settleReject(new HarnessError(msg, "unknown"));
      };
      ctx.signal.addEventListener("abort", onAbort, { once: true });
      if (ctx.signal.aborted) {
        onAbort();
        return;
      }
    }
    let stdout = "";
    let stderr = "";
    const stdoutLogRedactor = createStreamingRedactor(secrets);
    const stderrLogRedactor = createStreamingRedactor(secrets);
    const flushDebugLogs = (): void => {
      const stdoutTail = stdoutLogRedactor.flush().trimEnd();
      if (stdoutTail) log.debug(stdoutTail);
      const stderrTail = stderrLogRedactor.flush().trimEnd();
      if (stderrTail) log.debug(stderrTail);
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      const scrubbed = stdoutLogRedactor.push(chunk).trimEnd();
      if (scrubbed) log.debug(scrubbed);
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
      const scrubbed = stderrLogRedactor.push(chunk).trimEnd();
      if (scrubbed) log.debug(scrubbed);
    });
    child.on("error", (err) => {
      flushDebugLogs();
      const msg = redactSecrets(
        err instanceof Error ? err.message : String(err),
        secrets,
      );
      emit({ type: "error", error: msg });
      settleReject(new HarnessError(msg));
    });
    child.on("close", (code) => {
      flushDebugLogs();
      const scrubbedStdout = redactSecrets(stdout, secrets);
      log.debug("Harness exited", { code, stdoutChars: stdout.length });
      log.debug("Harness stdout", { stdout: scrubbedStdout });
      if (code === 0) {
        emit({ type: "done", text: scrubbedStdout });
        // Redaction belongs on the value the harness RETURNS, not only on the
        // trace copy: every publisher of the reply (PR comment, summary)
        // inherits it from here.
        settleResolve(scrubbedStdout);
      } else {
        const message = `${cmd} exited ${code}: ${redactSecrets(stderr, secrets).slice(0, 2000)}`;
        emit({ type: "error", error: message });
        settleReject(new HarnessError(message, classifyHarnessError(message)));
      }
    });
    child.stdin.on("error", () => {});
    child.stdin.write(stdin);
    child.stdin.end();
  });
}

/** Argument list for `claude -p`; exported so the flag mapping is testable. */
export function buildClaudeArgs(
  ctx: Pick<
    HarnessContext,
    "systemPrompt" | "model" | "reasoning" | "readOnly"
  >,
): string[] {
  const args = [
    "-p",
    // The reviewed worktree is untrusted: never load its project/local
    // `.claude/settings*.json` (hooks, apiKeyHelper, env) or `.mcp.json`.
    ...CLAUDE_ISOLATION_ARGS,
    "--permission-mode",
    ctx.readOnly === false ? "acceptEdits" : "plan",
    "--append-system-prompt",
    ctx.systemPrompt,
  ];
  if (ctx.model) args.push("--model", ctx.model);
  if (ctx.reasoning) args.push("--effort", ctx.reasoning);
  return args;
}

/** Flags that stop `claude` from loading config out of the reviewed worktree. */
export const CLAUDE_ISOLATION_ARGS: readonly string[] = [
  "--setting-sources",
  "user",
  "--strict-mcp-config",
  "--mcp-config",
  '{"mcpServers":{}}',
];

/** Claude Code CLI: `claude -p` reads the user prompt from stdin. */
export function claudeHarness(): Harness {
  return {
    name: "claude",
    credentialKeys: ["ANTHROPIC_API_KEY"],
    available: () => commandExists("claude"),
    review: (ctx) =>
      runCli("claude", buildClaudeArgs(ctx), ctx.userPrompt, ctx),
  };
}

/** Argument list for `codex exec`; exported so the flag mapping is testable. */
export function buildCodexArgs(
  ctx: Pick<HarnessContext, "model" | "reasoning" | "readOnly">,
): string[] {
  const args = ["exec"];
  if (ctx.readOnly === false) args.push("-s", "workspace-write");
  if (ctx.model) args.push("--model", ctx.model);
  if (ctx.reasoning) args.push("-c", `model_reasoning_effort=${ctx.reasoning}`);
  args.push("-");
  return args;
}

/** OpenAI Codex CLI: `codex exec` runs a one-shot prompt from stdin. */
export function codexHarness(): Harness {
  return {
    name: "codex",
    credentialKeys: ["OPENAI_API_KEY", "CODEX_API_KEY"],
    available: () => commandExists("codex"),
    review: async (ctx) => {
      // Codex has no system-prompt flag; prepend it to the piped input.
      const stdin = `${ctx.systemPrompt}\n\n---\n\n${ctx.userPrompt}`;
      const home = mkdtempSync(join(tmpdir(), "loupe-codex-"));
      try {
        return await runCli("codex", buildCodexArgs(ctx), stdin, {
          ...ctx,
          env: codexEnv(ctx.env, home),
        });
      } finally {
        try {
          rmSync(home, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup so a temp-dir removal error never masks a CLI failure.
        }
      }
    },
  };
}

/**
 * Child env for `codex exec`: a throwaway HOME/CODEX_HOME so codex never reads
 * or mutates the operator's `~/.codex` (auth, config, trusted projects) and
 * treats the reviewed worktree as untrusted. With an empty CODEX_HOME there is
 * no `auth.json`, and `codex exec` ignores OPENAI_API_KEY; it reads
 * CODEX_API_KEY instead, so map the resolved key onto it.
 */
export function codexEnv(
  ctxEnv: Record<string, string>,
  home: string,
): Record<string, string> {
  const codexKey = ctxEnv["CODEX_API_KEY"] || ctxEnv["OPENAI_API_KEY"];
  return {
    ...ctxEnv,
    ...(codexKey ? { CODEX_API_KEY: codexKey } : {}),
    HOME: home,
    CODEX_HOME: home,
  };
}

function whipSecretValues(ctx: HarnessContext): string[] {
  const out = [
    ...envSecretValues(process.env),
    ...forwardedSecretValues(ctx.env),
  ];
  if (ctx.whipConfig) {
    for (const key of whipApiKeyEnvs(ctx.whipConfig)) {
      for (const val of [ctx.env[key], process.env[key]]) {
        if (
          typeof val === "string" &&
          val.length >= MIN_SECRET_LENGTH &&
          !out.includes(val)
        ) {
          out.push(val);
        }
      }
    }
  }
  return out;
}

export const DEFAULT_WHIP_MAX_TURN_THINKING_CHARS = 60_000;
export const DEFAULT_WHIP_MAX_TURN_THINKING_MS = 90_000;

/** Tools considered file-mutating when observed on a read-only `whip` stream. */
export const WHIP_MUTATING_TOOLS: ReadonlySet<string> = new Set([
  "write",
  "edit",
  "apply_patch",
]);

/** Concise strict read-only policy appended to `whip`'s system prompt when `ctx.readOnly !== false`. */
export const WHIP_READ_ONLY_POLICY =
  "## Read-Only Review Policy\n" +
  "This review session is strictly read-only. Do NOT call `write`, `edit`, `apply_patch`, `subagent`, or `todowrite`, and do NOT run file-mutating `bash` commands (no redirects, `sed -i`, `rm`, `mv`, `cp`, `touch`, `git checkout`, `git apply`, `git reset`, or package installs). Prefer `read` and `rg` over raw `bash` or `sed` when inspecting files.";

/** Append {@link WHIP_READ_ONLY_POLICY} unless the caller explicitly sets `readOnly: false`. */
export function buildWhipSystemPrompt(
  systemPrompt: string,
  readOnly?: boolean,
  maxToolRounds?: number,
): string {
  if (readOnly === false) return systemPrompt;
  const budget =
    maxToolRounds && maxToolRounds > 0
      ? `You have up to ${maxToolRounds} tool rounds. Batch independent reads and searches in the same round. The checkout may be shallow, so use the supplied diff for changes instead of assuming HEAD^ or remote branches exist. Complete all required checks and return the requested final answer without interim narration.`
      : "";
  return [systemPrompt, WHIP_READ_ONLY_POLICY, budget]
    .filter(Boolean)
    .join("\n\n");
}

export type GitWorktreeSnapshot = {
  readonly repoRoot: string;
  /** Map from repo-relative path to its 2-character porcelain status code. */
  readonly entries: ReadonlyMap<string, string>;
};

export type GitWorktreeReconciliationPlan = {
  /** Paths newly staged in the index during the run. */
  readonly stagedToUnstage: readonly string[];
  /** Tracked paths clean before the run that were modified/deleted during the run. */
  readonly trackedToRestore: readonly string[];
  /** Untracked paths newly created during the run. */
  readonly untrackedToRemove: readonly string[];
};

function unquotePorcelainPath(raw: string): string {
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    return raw.slice(1, -1).replace(/\\(["\\tnr])/g, (_, ch: string) => {
      if (ch === "t") return "\t";
      if (ch === "n") return "\n";
      if (ch === "r") return "\r";
      return ch;
    });
  }
  return raw;
}

/**
 * Parse `git status --porcelain -uall` (with or without `-z`) into a map from
 * repo-relative path to its two-character status code. Renames (`R`) expand
 * into the new path (`A `) and the original path (`D `) so reconciliation can
 * unstage/remove the new path and restore the original tracked path.
 */
export function parseGitPorcelainStatus(
  output: string,
): ReadonlyMap<string, string> {
  const entries = new Map<string, string>();
  if (!output) return entries;

  if (output.includes("\0")) {
    const tokens = output.split("\0");
    if (tokens.length > 0 && tokens[tokens.length - 1] === "") {
      tokens.pop();
    }
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i] ?? "";
      if (token.length < 4 || token[2] !== " ") continue;
      const status = token.slice(0, 2);
      const path = token.slice(3);
      const isRename = status[0] === "R" || status[1] === "R";
      const isCopy = status[0] === "C" || status[1] === "C";
      if (isRename || isCopy) {
        const origPath = tokens[i + 1];
        if (origPath !== undefined) i += 1;
        if (path) entries.set(path, "A ");
        if (isRename && origPath) entries.set(origPath, "D ");
        continue;
      }
      if (path) entries.set(path, status);
    }
    return entries;
  }

  for (const rawLine of output.split(/\r?\n/)) {
    if (rawLine.length < 4 || rawLine[2] !== " ") continue;
    const status = rawLine.slice(0, 2);
    const rest = rawLine.slice(3);
    const isRename = status[0] === "R" || status[1] === "R";
    const isCopy = status[0] === "C" || status[1] === "C";
    if (isRename || isCopy) {
      const arrowIdx = rest.indexOf(" -> ");
      if (arrowIdx !== -1) {
        const origPath = unquotePorcelainPath(rest.slice(0, arrowIdx));
        const newPath = unquotePorcelainPath(rest.slice(arrowIdx + 4));
        if (newPath) entries.set(newPath, "A ");
        if (isRename && origPath) entries.set(origPath, "D ");
        continue;
      }
    }
    const path = unquotePorcelainPath(rest);
    if (path) entries.set(path, status);
  }
  return entries;
}

/**
 * Compute the minimal reconciliation plan to undo changes made between two
 * worktree snapshots while strictly preserving any path that was already dirty
 * or untracked in `before`. When `allowedPaths` is provided, only paths in that
 * set are eligible for reconciliation (used outside CI so concurrent local user
 * edits are never reverted).
 */
export function diffGitWorktreeSnapshots(
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
  allowedPaths?: ReadonlySet<string>,
): GitWorktreeReconciliationPlan {
  const stagedToUnstage: string[] = [];
  const trackedToRestore: string[] = [];
  const untrackedToRemove: string[] = [];

  for (const [path, status] of after) {
    if (before.has(path)) continue;
    if (allowedPaths !== undefined && !allowedPaths.has(path)) continue;
    if (status === "!!") continue;
    if (status === "??") {
      untrackedToRemove.push(path);
      continue;
    }
    const indexStatus = status[0] ?? " ";
    const worktreeStatus = status[1] ?? " ";
    if (indexStatus === "A") {
      stagedToUnstage.push(path);
      untrackedToRemove.push(path);
      continue;
    }
    if (indexStatus !== " " && indexStatus !== "?") {
      stagedToUnstage.push(path);
    }
    if (worktreeStatus !== " " || indexStatus !== " ") {
      trackedToRestore.push(path);
    }
  }

  stagedToUnstage.sort();
  trackedToRestore.sort();
  untrackedToRemove.sort();
  return { stagedToUnstage, trackedToRestore, untrackedToRemove };
}

function safeGitEnv(): Record<string, string> {
  const env: Record<string, string> = {
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_LITERAL_PATHSPECS: "1",
  };
  for (const key of ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR"]) {
    const val = process.env[key];
    if (val !== undefined) env[key] = val;
  }
  return env;
}

function isCiEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
  const ci = env["CI"]?.trim().toLowerCase();
  const gha = env["GITHUB_ACTIONS"]?.trim().toLowerCase();
  return ci === "true" || ci === "1" || gha === "true" || gha === "1";
}

function resolveGitRepoRoot(workdir: string): string | undefined {
  const env = safeGitEnv();
  const topRes = spawnSync(
    "git",
    ["-C", workdir, "rev-parse", "--show-toplevel"],
    {
      cwd: workdir,
      env,
      encoding: "utf8",
      timeout: 5_000,
      maxBuffer: 64 * 1024,
    },
  );
  if (topRes.error || topRes.status !== 0) return undefined;
  const rawTop = topRes.stdout.trim();
  if (!rawTop) return undefined;
  try {
    return realpathSync(rawTop);
  } catch {
    return resolve(rawTop);
  }
}

/**
 * Snapshot git worktree cleanliness (`git status --porcelain -z -uall`) for a
 * directory inside a git repository. Returns `undefined` when `workdir` is not
 * in a git repository or `git` is unavailable.
 */
export function snapshotGitWorktree(
  workdir: string,
): GitWorktreeSnapshot | undefined {
  const repoRoot = resolveGitRepoRoot(workdir);
  if (!repoRoot) return undefined;

  const statusRes = spawnSync(
    "git",
    ["-C", repoRoot, "status", "--porcelain", "-z", "-uall"],
    {
      cwd: repoRoot,
      env: safeGitEnv(),
      encoding: "utf8",
      timeout: 10_000,
      maxBuffer: 4 * 1024 * 1024,
    },
  );
  if (statusRes.error || statusRes.status !== 0) return undefined;
  return {
    repoRoot,
    entries: parseGitPorcelainStatus(statusRes.stdout),
  };
}

/**
 * Extract repo-relative paths explicitly targeted by a mutating `whip` tool
 * call (`write`, `edit`, `apply_patch`). Used outside CI so read-only cleanup
 * only reverts paths attributed to the run and never touches unrelated local
 * developer edits.
 */
export function extractMutatedToolPaths(
  toolName: string,
  args: unknown,
  workdir: string,
  repoRoot: string,
): readonly string[] {
  const lower = toolName.toLowerCase();
  if (!WHIP_MUTATING_TOOLS.has(lower)) return [];

  let realWorkdir: string;
  try {
    realWorkdir = existsSync(resolve(workdir))
      ? realpathSync(resolve(workdir))
      : resolve(workdir);
  } catch {
    realWorkdir = resolve(workdir);
  }
  let realRepoRoot: string;
  try {
    realRepoRoot = existsSync(resolve(repoRoot))
      ? realpathSync(resolve(repoRoot))
      : resolve(repoRoot);
  } catch {
    realRepoRoot = resolve(repoRoot);
  }

  const normalized = new Set<string>();
  const addCandidate = (rawPath: string): void => {
    const trimmed = rawPath.trim();
    if (!trimmed || trimmed === "/dev/null") return;
    const abs = resolve(realWorkdir, trimmed);
    const rel = relative(realRepoRoot, abs);
    if (
      !rel ||
      rel.startsWith("..") ||
      isAbsolute(rel) ||
      rel === ".git" ||
      rel.startsWith(`.git${sep}`) ||
      rel.startsWith(".git/")
    ) {
      return;
    }
    normalized.add(rel.replace(/\\/g, "/"));
  };

  const extractFromPatchText = (text: string): void => {
    for (const line of text.split(/\r?\n/)) {
      const applyMatch =
        /^\*\*\*\s+(?:Add File|Update File|Delete File|Move to):\s*(.+)$/.exec(
          line,
        );
      if (applyMatch?.[1]) {
        addCandidate(applyMatch[1]);
        continue;
      }
      const unifiedMatch = /^(?:---|\+\+\+)\s+([^\t\r\n]+)/.exec(line);
      if (unifiedMatch?.[1]) {
        const raw = unquotePorcelainPath(unifiedMatch[1].trim());
        const stripped =
          raw.startsWith("a/") || raw.startsWith("b/") ? raw.slice(2) : raw;
        addCandidate(stripped);
      }
    }
  };

  let parsedArgs: unknown = args;
  if (typeof args === "string") {
    try {
      parsedArgs = JSON.parse(args);
    } catch {
      if (lower === "apply_patch") {
        extractFromPatchText(args);
      }
      return [...normalized];
    }
  }

  if (
    parsedArgs &&
    typeof parsedArgs === "object" &&
    !Array.isArray(parsedArgs)
  ) {
    const rec = parsedArgs as Record<string, unknown>;
    for (const key of [
      "path",
      "file_path",
      "filePath",
      "file",
      "target",
      "target_file",
      "filename",
    ]) {
      const val = rec[key];
      if (typeof val === "string") addCandidate(val);
    }
    if (lower === "apply_patch") {
      for (const key of ["patch", "input", "diff", "content"]) {
        const val = rec[key];
        if (typeof val === "string") extractFromPatchText(val);
      }
    }
  }

  return [...normalized];
}

const GIT_PATH_CHUNK_SIZE = 200;

/**
 * Restore tracked files newly modified during a read-only run and unlink newly
 * created untracked files, without touching any file that was already dirty or
 * untracked in `before`. Uses `--literal-pathspecs` and `GIT_LITERAL_PATHSPECS=1`
 * so filenames containing glob characters (such as `*.ts`) never expand to
 * match pre-existing dirty files.
 */
export function reconcileGitWorktree(
  before: GitWorktreeSnapshot,
  after: GitWorktreeSnapshot,
  logger?: Logger,
  options?: { readonly allowedPaths?: ReadonlySet<string> },
): GitWorktreeReconciliationPlan {
  const plan = diffGitWorktreeSnapshots(
    before.entries,
    after.entries,
    options?.allowedPaths,
  );
  if (
    plan.stagedToUnstage.length === 0 &&
    plan.trackedToRestore.length === 0 &&
    plan.untrackedToRemove.length === 0
  ) {
    return plan;
  }

  const repoRoot = before.repoRoot;
  const env = safeGitEnv();

  for (let i = 0; i < plan.stagedToUnstage.length; i += GIT_PATH_CHUNK_SIZE) {
    const chunk = plan.stagedToUnstage.slice(i, i + GIT_PATH_CHUNK_SIZE);
    const resetRes = spawnSync(
      "git",
      [
        "--literal-pathspecs",
        "-C",
        repoRoot,
        "reset",
        "-q",
        "HEAD",
        "--",
        ...chunk,
      ],
      { cwd: repoRoot, env, encoding: "utf8", timeout: 10_000 },
    );
    if (resetRes.error || resetRes.status !== 0) {
      spawnSync(
        "git",
        [
          "--literal-pathspecs",
          "-C",
          repoRoot,
          "rm",
          "--cached",
          "-q",
          "-f",
          "--",
          ...chunk,
        ],
        { cwd: repoRoot, env, encoding: "utf8", timeout: 10_000 },
      );
    }
  }

  for (let i = 0; i < plan.trackedToRestore.length; i += GIT_PATH_CHUNK_SIZE) {
    const chunk = plan.trackedToRestore.slice(i, i + GIT_PATH_CHUNK_SIZE);
    spawnSync(
      "git",
      ["--literal-pathspecs", "-C", repoRoot, "checkout", "--", ...chunk],
      {
        cwd: repoRoot,
        env,
        encoding: "utf8",
        timeout: 10_000,
      },
    );
  }

  for (const rel of plan.untrackedToRemove) {
    const abs = resolve(repoRoot, rel);
    const relFromRoot = relative(repoRoot, abs);
    if (
      !relFromRoot ||
      relFromRoot.startsWith("..") ||
      isAbsolute(relFromRoot) ||
      relFromRoot === ".git" ||
      relFromRoot.startsWith(`.git${sep}`) ||
      relFromRoot.startsWith(".git/")
    ) {
      continue;
    }
    try {
      rmSync(abs, { force: true, recursive: true });
    } catch {
      // Best-effort removal so one failed unlink does not skip remaining paths.
    }
  }

  logger?.warn("reverted worktree mutations made during read-only whip run", {
    stagedUnstaged: plan.stagedToUnstage,
    trackedRestored: plan.trackedToRestore,
    untrackedRemoved: plan.untrackedToRemove,
  });
  return plan;
}

type RepoWorktreeGuard = {
  queue: Promise<void>;
  activeWriteRuns: number;
  activeReadOnlyRuns: number;
  writeOverlapDuringCohort: boolean;
  allImmutableSnapshots: boolean;
  baseline: GitWorktreeSnapshot | undefined;
  attributedPaths: Set<string>;
};

const repoWorktreeGuards = new Map<string, RepoWorktreeGuard>();

function getOrCreateRepoWorktreeGuard(repoRoot: string): RepoWorktreeGuard {
  let guard = repoWorktreeGuards.get(repoRoot);
  if (!guard) {
    guard = {
      queue: Promise.resolve(),
      activeWriteRuns: 0,
      activeReadOnlyRuns: 0,
      writeOverlapDuringCohort: false,
      allImmutableSnapshots: true,
      baseline: undefined,
      attributedPaths: new Set(),
    };
    repoWorktreeGuards.set(repoRoot, guard);
  }
  return guard;
}

function withRepoWorktreeLock<T>(
  repoRoot: string,
  fn: (guard: RepoWorktreeGuard) => T | Promise<T>,
): Promise<T> {
  const guard = getOrCreateRepoWorktreeGuard(repoRoot);
  const prev = guard.queue;
  let releaseLock!: () => void;
  guard.queue = new Promise<void>((res) => {
    releaseLock = res;
  });
  return prev
    .then(() => fn(guard))
    .finally(() => {
      releaseLock();
      if (
        guard.activeWriteRuns === 0 &&
        guard.activeReadOnlyRuns === 0 &&
        repoWorktreeGuards.get(repoRoot) === guard
      ) {
        repoWorktreeGuards.delete(repoRoot);
      }
    });
}

async function waitForChildProcessTreeExit(
  child: KillableChild,
  childExitPromise: Promise<void>,
  isChildClosed: () => boolean,
  wasKilled: () => boolean,
  detached: boolean,
): Promise<void> {
  if (!isChildClosed() || wasKilled()) {
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
    let hardCapTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (!isChildClosed()) {
        await Promise.race([
          childExitPromise,
          new Promise<void>((res) => {
            // Keep both timers ref'd until cleared in finally: killProcessTree
            // destroys stdio and unrefs `child`, so unref'd wait timers would
            // let the event loop drain and exit 0 when this subprocess is the
            // last active handle.
            forceKillTimer = setTimeout(() => {
              killProcessTree(child, "SIGKILL", detached);
            }, 2_200);
            hardCapTimer = setTimeout(res, 4_000);
          }),
        ]);
      }
    } finally {
      if (forceKillTimer !== undefined) clearTimeout(forceKillTimer);
      if (hardCapTimer !== undefined) clearTimeout(hardCapTimer);
    }
  }

  // Confirm no detached process-group members survive after the direct child closes,
  // even on normal exit (a background grandchild with redirected stdio could outlive it).
  const pid = child.pid;
  if (detached && pid && process.platform !== "win32") {
    const groupAlive = (): boolean => {
      try {
        process.kill(-pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    if (groupAlive()) {
      killProcessTree(child, "SIGKILL", detached);
      const deadline = Date.now() + 1_000;
      while (Date.now() < deadline && groupAlive()) {
        await new Promise((r) => setTimeout(r, 25));
      }
    }
  }
}

type WhipStreamingOptions = {
  readonly maxTurnThinkingChars?: number;
  readonly maxTurnThinkingMs?: number;
  readonly onMutatingToolCall?: (name: string, args: unknown) => void;
  readonly onChildSpawn?: (waitForExit: () => Promise<void>) => void;
};

function positiveInteger(value: number | undefined): number | undefined {
  return value !== undefined && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}

/**
 * Stream whip's `--format json` NDJSON event stream, logging activity live
 * (tool calls at info, reply text as it arrives at debug) so a long run is
 * observable instead of silent. Resolves with the assembled assistant text
 * (the review JSON), so the core parses it the same as any other harness.
 */
export function runWhipStreaming(
  args: readonly string[],
  ctx: HarnessContext,
  binary = "whip",
  idleTimeoutMs = HARNESS_IDLE_TIMEOUT_MS,
  onFirstActivity?: () => void,
  timeoutMs = HARNESS_TIMEOUT_MS,
  options?: WhipStreamingOptions,
): Promise<string> {
  const log = harnessChildLogger(ctx, "whip");
  const maxTurnThinkingChars =
    positiveInteger(options?.maxTurnThinkingChars) ??
    positiveInteger(
      Number(process.env["LOUPE_WHIP_MAX_TURN_THINKING_CHARS"]),
    ) ??
    DEFAULT_WHIP_MAX_TURN_THINKING_CHARS;
  const maxTurnThinkingMs = Math.min(
    positiveInteger(options?.maxTurnThinkingMs) ??
      positiveInteger(Number(process.env["LOUPE_WHIP_MAX_TURN_THINKING_MS"])) ??
      DEFAULT_WHIP_MAX_TURN_THINKING_MS,
    2 ** 31 - 1,
  );
  // Known secrets (resolved credential values handed to the subprocess via env,
  // plus every provider apiKeyEnv configured in whipConfig even if its name
  // starts with WHIP_ or lacks a generic secret suffix) are scrubbed from every
  // trace payload and diagnostic log.
  const secrets = whipSecretValues(ctx);
  const scrub = (s: string | undefined): string | undefined =>
    s === undefined ? undefined : redactSecrets(s, secrets);
  // Scrub every string field on an event (delta/args/result/text/error).
  const scrubEvent = (event: HarnessTraceEvent): HarnessTraceEvent =>
    ({
      ...event,
      ...("delta" in event ? { delta: scrub(event.delta) } : {}),
      ...("args" in event ? { args: scrub(event.args) } : {}),
      ...("result" in event ? { result: scrub(event.result) } : {}),
      ...("text" in event ? { text: scrub(event.text) } : {}),
      ...("error" in event ? { error: scrub(event.error) } : {}),
    }) as HarnessTraceEvent;
  // Normalize and forward a raw NDJSON event to the optional trace sink,
  // tagging it with the run's model/phase so renderers can label provenance.
  const emit = (event: HarnessTraceEvent): void =>
    ctx.trace?.({
      ...scrubEvent(event),
      model: event.model ?? ctx.model,
      phase: event.phase ?? ctx.phase,
    });
  if (ctx.signal?.aborted) {
    const msg = "whip aborted";
    emit({ type: "error", error: msg });
    return Promise.reject(new HarnessError(msg, "unknown"));
  }
  log.debug("Spawning harness", {
    args: args.map((a) => scrub(a) ?? a),
    cwd: ctx.workdir,
    model: ctx.model,
  });
  return new Promise((resolve, reject) => {
    const startMs = Date.now();
    const detached = process.platform !== "win32";
    const child = spawn(binary, args, {
      cwd: ctx.workdir,
      env: childEnv(ctx.env),
      detached,
    });
    let childClosed = false;
    let killedByHarness = false;
    const { promise: childExitPromise, resolve: resolveChildExit } =
      Promise.withResolvers<void>();
    const markChildExited = (): void => {
      if (childClosed) return;
      childClosed = true;
      resolveChildExit();
    };
    options?.onChildSpawn?.(() =>
      waitForChildProcessTreeExit(
        child,
        childExitPromise,
        () => childClosed,
        () => killedByHarness,
        detached,
      ),
    );
    let settled = false;
    let clearTimer = (): void => {};
    let idleTimer: IdleTimerHandle = {
      touch: () => {},
      pause: () => {},
      resume: () => {},
      clear: () => {},
    };
    let onAbort: (() => void) | undefined;
    let inFlightSubagents = 0;
    let turnThinkingChars = 0;
    let reasoningTimer: ReturnType<typeof setTimeout> | undefined;
    const clearReasoningTimer = (): void => {
      clearTimeout(reasoningTimer);
      reasoningTimer = undefined;
    };
    const resetTurnThinking = (): void => {
      turnThinkingChars = 0;
      clearReasoningTimer();
    };
    const clearAllTimers = (): void => {
      clearTimer();
      idleTimer.clear();
      clearReasoningTimer();
      if (onAbort) {
        ctx.signal?.removeEventListener("abort", onAbort);
      }
    };
    const settleResolve = (value: string): void => {
      if (settled) return;
      settled = true;
      clearAllTimers();
      resolve(value);
    };
    const settleReject = (err: HarnessError): void => {
      if (settled) return;
      settled = true;
      clearAllTimers();
      reject(err);
    };
    const stop = (message: string, kind: "timeout" | "unknown"): void => {
      if (settled) return;
      killedByHarness = true;
      settleReject(new HarnessError(message, kind));
      killProcessTree(child, "SIGTERM", detached);
      // Keep escalation armed after the direct child exits so grandchildren
      // that ignore SIGTERM are still terminated.
      setTimeout(
        () => killProcessTree(child, "SIGKILL", detached),
        2_000,
      ).unref?.();
      emit({ type: "error", error: message });
    };
    const rejectAfterKill = (err: HarnessError): void => {
      killedByHarness = true;
      settleReject(err);
    };
    clearTimer = armTimeout(
      child,
      "whip",
      rejectAfterKill,
      detached,
      timeoutMs,
    );
    idleTimer = armIdleTimeout(
      child,
      "whip",
      rejectAfterKill,
      idleTimeoutMs,
      detached,
    );
    let buffer = ""; // partial NDJSON line
    let text = ""; // accumulated assistant reply
    let logged = 0; // chars already flushed to the log
    let thinking = 0; // reasoning chars seen
    let thinkingLogged = 0; // reasoning chars already flushed to the log
    const usageTotals = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      costUsd: 0,
    };
    let sawUsage = false;
    let sawStandaloneUsage = false;
    let sawStandaloneDuration = false;
    let sawStandaloneTokenUsage = false;
    let sawStandaloneCostUsage = false;
    let toolCalls = 0;
    let sawDone = false;
    let stderr = "";
    let final: string | undefined;
    let firstActivity = onFirstActivity;
    const stderrLogRedactor = createStreamingRedactor(secrets);
    const nonJsonLogRedactor = createStreamingRedactor(secrets);
    const flushDebugLogs = (): void => {
      const nonJsonTail = nonJsonLogRedactor.flush().trimEnd();
      if (nonJsonTail) log.debug(nonJsonTail);
      const stderrTail = stderrLogRedactor.flush().trimEnd();
      if (stderrTail) log.debug(stderrTail);
    };

    const handle = (line: string): void => {
      if (settled) return;
      const trimmed = line.trim();
      if (!trimmed) return;
      let event: Record<string, unknown>;
      try {
        event = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        const scrubbed = nonJsonLogRedactor.push(`${trimmed}\n`).trimEnd();
        if (scrubbed) log.debug(scrubbed);
        return;
      }
      const type = event?.["type"];
      if (
        firstActivity &&
        (type === "reasoning" ||
          type === "text" ||
          type === "tool_start" ||
          type === "tool_end" ||
          type === "done")
      ) {
        const notify = firstActivity;
        firstActivity = undefined;
        notify();
        if (settled) return;
      }
      const elapsedMs =
        type === "done" && !sawStandaloneUsage
          ? Date.now() - startMs
          : undefined;
      for (const t of whipEventToTrace(event, secrets, elapsedMs)) {
        if (t.type === "usage") {
          const hasTokens =
            t.totalTokens > 0 ||
            t.inputTokens > 0 ||
            t.outputTokens > 0 ||
            t.cacheReadTokens > 0 ||
            t.cacheWriteTokens > 0 ||
            (t.reasoningTokens ?? 0) > 0;
          const hasCost = (t.costUsd ?? 0) > 0;
          let effective = t;
          if (type === "done") {
            // Standalone token and cost reports take precedence per component;
            // done.usage fills whichever component was not already reported,
            // without duplicating duration or turn counts from earlier reports.
            if (sawStandaloneTokenUsage && sawStandaloneCostUsage) continue;
            const stripTiming = sawStandaloneUsage
              ? {
                  ...(sawStandaloneDuration ? { durationMs: undefined } : {}),
                  turns: 0,
                }
              : {};
            if (sawStandaloneTokenUsage) {
              if (!hasCost) continue;
              effective = {
                ...t,
                ...stripTiming,
                inputTokens: 0,
                outputTokens: 0,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                reasoningTokens: undefined,
                totalTokens: 0,
              };
            } else if (sawStandaloneCostUsage) {
              if (!hasTokens) continue;
              effective = { ...t, ...stripTiming, costUsd: undefined };
            } else if (sawStandaloneUsage) {
              effective = { ...t, ...stripTiming };
            }
          } else if (type === "usage") {
            sawStandaloneUsage = true;
            if (t.durationMs !== undefined) sawStandaloneDuration = true;
            if (hasTokens) sawStandaloneTokenUsage = true;
            if (hasCost) sawStandaloneCostUsage = true;
          }
          sawUsage = true;
          usageTotals.inputTokens += effective.inputTokens;
          usageTotals.outputTokens += effective.outputTokens;
          usageTotals.cacheReadTokens += effective.cacheReadTokens;
          usageTotals.cacheWriteTokens += effective.cacheWriteTokens;
          usageTotals.reasoningTokens += effective.reasoningTokens ?? 0;
          usageTotals.totalTokens += effective.totalTokens;
          usageTotals.costUsd += effective.costUsd ?? 0;
          emit(effective);
          if (settled) return;
          continue;
        }
        emit(t);
        if (settled) return;
      }
      switch (type) {
        case "reasoning":
          if (typeof event["delta"] === "string") {
            thinking += event["delta"].length;
            if (!sawDone) {
              turnThinkingChars += event["delta"].length;
              if (turnThinkingChars > maxTurnThinkingChars) {
                stop(
                  `whip turn thinking exceeded ${maxTurnThinkingChars} characters`,
                  "timeout",
                );
                break;
              }
            }
          }
          if (
            !sawDone &&
            reasoningTimer === undefined &&
            inFlightSubagents === 0
          ) {
            reasoningTimer = setTimeout(() => {
              stop(
                `whip turn thinking timed out after ${maxTurnThinkingMs}ms`,
                "timeout",
              );
            }, maxTurnThinkingMs);
            reasoningTimer.unref?.();
          }
          if (thinking - thinkingLogged >= 200) {
            log.info("thinking", { chars: thinking });
            thinkingLogged = thinking;
          }
          break;
        case "text":
          // Accumulate the SCRUBBED delta: the assembled `text` is what the
          // harness returns to every downstream publisher, so redaction has to
          // happen here, not only on the trace copy `emit` builds.
          if (typeof event["delta"] === "string" && event["delta"].length > 0) {
            resetTurnThinking();
            text += scrub(event["delta"]) ?? "";
          }
          if (text.length - logged >= 120) {
            log.info("streaming reply", { chars: text.length });
            logged = text.length;
          }
          break;
        case "tool_start":
          resetTurnThinking();
          toolCalls += 1;
          if (event["name"] === "subagent") {
            inFlightSubagents += 1;
            if (inFlightSubagents === 1) idleTimer.pause();
          }
          if (
            ctx.readOnly !== false &&
            typeof event["name"] === "string" &&
            WHIP_MUTATING_TOOLS.has(event["name"].toLowerCase())
          ) {
            options?.onMutatingToolCall?.(event["name"], event["args"]);
            log.warn("mutating tool call emitted during read-only whip run", {
              name: event["name"],
              args: scrub(
                typeof event["args"] === "string"
                  ? event["args"]
                  : event["args"] === undefined
                    ? undefined
                    : JSON.stringify(event["args"]),
              ),
            });
          }
          log.info("tool call", {
            name: event["name"],
            // args may arrive as a string or an object; scrub a string form so
            // a secret echoed in a tool's arguments never lands in the log.
            args: scrub(
              typeof event["args"] === "string"
                ? event["args"]
                : event["args"] === undefined
                  ? undefined
                  : JSON.stringify(event["args"]),
            ),
          });
          break;
        case "tool_end":
          resetTurnThinking();
          if (event["name"] === "subagent" && inFlightSubagents > 0) {
            inFlightSubagents -= 1;
            if (inFlightSubagents === 0) idleTimer.resume();
          }
          log.info("tool result", {
            name: event["name"],
            result:
              typeof event["result"] === "string"
                ? scrub(event["result"])?.slice(0, 300)
                : undefined,
          });
          break;
        case "done":
          clearReasoningTimer();
          sawDone = true;
          final =
            typeof event["text"] === "string"
              ? (scrub(event["text"]) ?? "")
              : (scrub(text) ?? "");
          break;
        case "error": {
          killedByHarness = true;
          killProcessTree(child, "SIGKILL", detached);
          // The error payload can echo provider responses or the agent's own
          // text, which may carry a known secret; this message reaches a PR
          // failure comment, so it is scrubbed like every other egress copy.
          const message = `whip error: ${scrub(JSON.stringify(event["error"])) ?? ""}`;
          settleReject(
            new HarnessError(message, classifyHarnessError(message)),
          );
          break;
        }
        case "usage":
          break;
        default:
          log.debug("event", { raw: scrub(trimmed) ?? "" });
      }
    };

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (settled) return;
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) handle(line);
      if (!settled) idleTimer.touch();
    });
    child.stderr.on("data", (chunk: string) => {
      if (settled) return;
      idleTimer.touch();
      stderr += chunk;
      const scrubbed = stderrLogRedactor.push(chunk).trimEnd();
      if (scrubbed) log.debug(scrubbed);
    });
    child.on("error", (e) => {
      markChildExited();
      flushDebugLogs();
      settleReject(
        new HarnessError(
          scrub(e instanceof Error ? e.message : String(e)) ?? "",
        ),
      );
    });
    child.on("close", (code) => {
      markChildExited();
      if (buffer.trim()) handle(buffer);
      clearAllTimers();
      flushDebugLogs();
      const out = scrub(final ?? text) ?? "";
      const promptTokens =
        usageTotals.inputTokens +
        usageTotals.cacheReadTokens +
        usageTotals.cacheWriteTokens;
      log.info("whip session summary", {
        model: ctx.model,
        phase: ctx.phase,
        durationMs: Date.now() - startMs,
        replyChars: out.length,
        thinkingChars: thinking,
        toolCalls,
        sawDone,
        ...(sawUsage
          ? {
              ...usageTotals,
              cacheHitRate:
                promptTokens > 0
                  ? (usageTotals.cacheReadTokens / promptTokens) * 100
                  : 0,
            }
          : {}),
      });
      if (settled) return;
      if (code === 0) {
        if (out.trim().length === 0) {
          log.warn("whip exited 0 with empty reply", {
            thinkingChars: thinking,
            toolCalls,
            textChars: text.length,
            sawDone,
          });
        }
        settleResolve(out);
      } else {
        const message = `whip exited ${code}: ${redactSecrets(stderr, secrets).slice(0, 2000)}`;
        settleReject(new HarnessError(message, classifyHarnessError(message)));
      }
    });
    child.stdin.on("error", () => {});
    if (ctx.signal) {
      onAbort = () => stop("whip aborted", "unknown");
      ctx.signal.addEventListener("abort", onAbort, { once: true });
      if (ctx.signal.aborted) {
        onAbort();
        return;
      }
    }
    child.stdin.write(ctx.userPrompt);
    child.stdin.end();
  });
}

function usageRecord(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

function usageNumber(...values: unknown[]): number | undefined {
  return values.find(
    (value): value is number =>
      typeof value === "number" && Number.isFinite(value) && value >= 0,
  );
}

function extractWhipUsageEvent(
  raw: Record<string, unknown>,
  fallbackDurationMs?: number,
): Extract<HarnessTraceEvent, { type: "usage" }> | undefined {
  const nested = usageRecord(raw["usage"]);
  const usage = raw["type"] === "usage" ? { ...raw, ...nested } : nested;
  if (!usage) return undefined;

  const promptDetails = usageRecord(usage["prompt_tokens_details"]);
  const inputDetails = usageRecord(usage["input_tokens_details"]);
  const completionDetails = usageRecord(usage["completion_tokens_details"]);
  const separateCacheReadTokens = usageNumber(
    usage["cache_read_input_tokens"],
    usage["cacheReadTokens"],
  );
  const responseCachedTokens = usageNumber(inputDetails?.["cached_tokens"]);
  const cacheReadTokens =
    separateCacheReadTokens ??
    responseCachedTokens ??
    usageNumber(usage["cached_tokens"], promptDetails?.["cached_tokens"]) ??
    0;
  const cacheWriteTokens =
    usageNumber(
      usage["cache_creation_input_tokens"],
      usage["cacheWriteTokens"],
    ) ?? 0;
  const promptTokens = usageNumber(usage["prompt_tokens"]) ?? 0;
  const rawInputTokens = usageNumber(usage["input_tokens"]);
  // OpenAI Responses input includes cached tokens. Anthropic reports them separately.
  const responseInputTokens =
    rawInputTokens !== undefined &&
    responseCachedTokens !== undefined &&
    separateCacheReadTokens === undefined &&
    rawInputTokens >= responseCachedTokens
      ? rawInputTokens - responseCachedTokens
      : rawInputTokens;
  const inputTokens =
    responseInputTokens ??
    usageNumber(usage["inputTokens"]) ??
    Math.max(0, promptTokens - cacheReadTokens - cacheWriteTokens);
  const outputTokens =
    usageNumber(
      usage["output_tokens"],
      usage["outputTokens"],
      usage["completion_tokens"],
    ) ?? 0;
  const reasoningTokens = usageNumber(
    usage["reasoning_tokens"],
    usage["reasoningTokens"],
    completionDetails?.["reasoning_tokens"],
  );
  const totalTokens =
    usageNumber(
      usage["total_tokens"],
      usage["totalTokens"],
      inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
    ) ?? 0;
  const costUsd = usageNumber(
    usage["cost_usd"],
    usage["costUsd"],
    usage["cost"],
    usageRecord(usage["cost"])?.["total"],
  );
  const durationMs = usageNumber(usage["duration_ms"], usage["durationMs"]);
  const turns = usageNumber(usage["turns"]);
  if (
    ![
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      reasoningTokens,
      totalTokens,
      costUsd,
      durationMs,
      turns,
    ].some((value) => value !== undefined && value > 0)
  ) {
    return undefined;
  }
  return {
    type: "usage",
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    totalTokens,
    costUsd,
    durationMs: durationMs ?? usageNumber(fallbackDurationMs),
    turns,
  };
}

/**
 * Normalize one raw whip NDJSON event into the normalized trace events it
 * represents. Exported so the mapping is unit-testable without spawning a whip
 * process. Unknown event types and malformed payloads map to an empty list.
 * Tool args/results are truncated here so a trace consumer never sees an
 * unbounded blob.
 */
export function whipEventToTrace(
  raw: unknown,
  secrets?: readonly string[],
  fallbackDurationMs?: number,
): HarnessTraceEvent[] {
  if (!raw || typeof raw !== "object") return [];
  const event = raw as Record<string, unknown>;
  const name =
    typeof event["name"] === "string" ? (event["name"] as string) : "tool";
  const scrub = (s: string): string =>
    secrets && secrets.length > 0 ? redactSecrets(s, secrets) : s;
  const serialize = (value: unknown): string | undefined => {
    if (value === undefined) return undefined;
    if (typeof value === "string") return scrub(value).slice(0, 2000);
    try {
      return scrub(JSON.stringify(value)).slice(0, 2000);
    } catch {
      return "[unserializable tool payload]";
    }
  };
  switch (event["type"]) {
    case "reasoning":
      return typeof event["delta"] === "string"
        ? [{ type: "reasoning", delta: event["delta"] as string }]
        : [];
    case "text":
      return typeof event["delta"] === "string"
        ? [{ type: "text", delta: event["delta"] as string }]
        : [];
    case "tool_start":
      return [
        {
          type: "tool_start",
          name,
          args: serialize(event["args"]),
        },
      ];
    case "tool_end":
      return [
        {
          type: "tool_end",
          name,
          result: serialize(event["result"]),
        },
      ];
    case "usage": {
      const usage = extractWhipUsageEvent(event, fallbackDurationMs);
      return usage ? [usage] : [];
    }
    case "done": {
      const usage = extractWhipUsageEvent(event, fallbackDurationMs);
      return [
        ...(usage ? [usage] : []),
        {
          type: "done",
          text:
            typeof event["text"] === "string" ? (event["text"] as string) : "",
        },
      ];
    }
    case "error":
      return [
        { type: "error", error: JSON.stringify(event["error"] ?? event) },
      ];
    default:
      return [];
  }
}

/**
 * Materialize a WhipConfig into a throwaway config dir and return the env whip
 * needs: WHIP_HOME (pointing at that dir) plus every provider credential the
 * config names via `apiKeyEnv`, forwarded from the parent process.env. whip
 * declares no static `credentialKeys`, so without this forward the generic
 * child-env safelist (which deliberately drops the rest of process.env) would
 * starve whip of its provider keys. Every named var is already vetted on the
 * untrusted path (BLOCKED_API_KEY_ENVS + host allow-list in enforceWhipGuard),
 * so forwarding only those configured vars keeps N4's scoping.
 * Keeps loupe's `whip` block out of a developer's real ~/.whip and removes the
 * hand-written config step from CI.
 */
export function materializeWhipHome(
  cfg: WhipConfig,
  reasoning?: ReasoningEffort,
): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), "loupe-whip-"));
  const providers = listWhipProviders(cfg);
  const primaryProviderKey = cfg.provider.name;
  const rawDefaultModel = cfg.defaultModel ?? cfg.models[0];
  const resolvedDefault = resolveWhipTargetForCli(rawDefaultModel, cfg);
  const defaultModel = resolvedDefault.model;
  const defaultProvider = resolvedDefault.provider ?? primaryProviderKey;
  const providersMap: Record<
    string,
    {
      readonly name: string;
      readonly baseUrl: string;
      readonly api: "openai-completions";
      readonly apiKeyEnv: string;
    }
  > = {};
  const modelProviders = new Map<string, string[]>();
  for (const p of providers) {
    providersMap[p.name] = {
      name: p.label ?? p.name,
      baseUrl: p.baseUrl,
      api: "openai-completions",
      apiKeyEnv: p.apiKeyEnv,
    };
    for (const m of whipProviderModels(cfg, p)) {
      const list = modelProviders.get(m) ?? [];
      if (!list.includes(p.name)) list.push(p.name);
      modelProviders.set(m, list);
    }
  }
  const config = {
    defaultModel,
    defaultProvider,
    // An explicit effort pins whip's reasoning_effort for every request. Left
    // out, whip picks its model-aware default.
    ...(reasoning ? { defaultEffort: reasoning } : {}),
    providers: providersMap,
    models: Object.fromEntries(
      [...modelProviders.entries()].map(([m, provs]) => [
        m,
        { providers: provs },
      ]),
    ),
  };
  writeFileSync(join(dir, "config.json"), JSON.stringify(config, null, 2));
  const env: Record<string, string> = {};
  for (const apiKeyEnv of whipApiKeyEnvs(cfg)) {
    if (apiKeyEnv === "WHIP_HOME") continue;
    const apiKey = process.env[apiKeyEnv];
    if (apiKey !== undefined && apiKey.length > 0) env[apiKeyEnv] = apiKey;
  }
  env.WHIP_HOME = dir;
  return env;
}

type CacheKeyProbeOutcome = "settled" | "inconclusive";

type CacheKeyProbe = {
  status: "probing";
  promise: Promise<CacheKeyProbeOutcome>;
  resolve: (outcome: CacheKeyProbeOutcome) => void;
};

type CacheKeyCapabilityEntry =
  | { status: "supported" }
  | { status: "unsupported" }
  | CacheKeyProbe;

const unsupportedSystemFileBinaries = new Set<string>();
const unsupportedCacheKeyBinaries = new Set<string>();
const cacheKeyCapabilities = new Map<string, CacheKeyCapabilityEntry>();

/** Reset capability observations between tests. */
export function clearWhipCapabilityCache(): void {
  unsupportedSystemFileBinaries.clear();
  unsupportedCacheKeyBinaries.clear();
  cacheKeyCapabilities.clear();
}

function isCacheKeyFlagMissingError(err: unknown): boolean {
  return /flag provided but not defined: -cache-key/.test(String(err));
}

const UNSUPPORTED_CACHE_KEY_RE =
  /\b(?:400|422|unrecognized|unknown|unsupported|invalid|unexpected|extra_forbidden|additional properties|not (?:allowed|supported|permitted|recognized)|bad request)\b/i;

function isMemoizableCacheKeyRejection(err: unknown): boolean {
  if (isCacheKeyFlagMissingError(err)) return true;
  const msg = String(err);
  return (
    /prompt_cache_key/i.test(msg) &&
    UNSUPPORTED_CACHE_KEY_RE.test(msg) &&
    !["timeout", "rate-limit", "quota"].includes(classifyHarnessError(msg)) &&
    !/\b50[0234]\b/.test(msg) &&
    !/\b(?:timed?\s*out|timeout)\b/i.test(msg)
  );
}

// Coalesce fast flag/provider rejections without serializing siblings behind
// a model's time to first token. The review deadline is independent.
const DEFAULT_CACHE_KEY_PROBE_WAIT_MS = 1_000;

async function waitForCacheKeyProbe(
  promise: Promise<CacheKeyProbeOutcome>,
  maxWaitMs: number,
  deadlineRemainingMs: number,
): Promise<CacheKeyProbeOutcome | "wait-cap" | "timeout"> {
  if (deadlineRemainingMs <= 0) return "timeout";
  const effectiveWaitMs = Math.min(maxWaitMs, deadlineRemainingMs);
  const expiresDeadline = deadlineRemainingMs <= maxWaitMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<"wait-cap" | "timeout">((resolve) => {
        // Keep ref'd until cleared in finally so a sibling awaiting the probe
        // never drains the event loop if the probe holder's child was unref'd.
        timer = setTimeout(
          () => resolve(expiresDeadline ? "timeout" : "wait-cap"),
          effectiveWaitMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Decide whether a whip failure is a prompt-cache-key incompatibility worth one
 * retry without the key. Two cases, both requiring a key was actually sent:
 *   1. an older whip that predates the `-cache-key` flag ("flag provided but
 *      not defined: -cache-key"); and
 *   2. a provider that accepts the flag but rejects the resulting
 *      `prompt_cache_key` argument as unrecognized — some OpenAI-compatible
 *      endpoints strict-validate unknown fields. Those providers cache the
 *      stable system prefix automatically by prefix match, so dropping the key
 *      costs nothing and unblocks the model.
 * Exported so the retry condition is unit-testable without spawning whip.
 */
export function shouldRetryWithoutCacheKey(
  err: unknown,
  cacheKey?: string,
): boolean {
  if (!cacheKey) return false;
  const msg = String(err);
  return isCacheKeyFlagMissingError(msg) || /prompt_cache_key/i.test(msg);
}

/**
 * Decide whether a whip failure is an older binary rejecting `-system-file` so
 * we can fall back to passing `-system` directly on argv.
 */
export function shouldRetryWithoutSystemFile(
  err: unknown,
  usedSystemFile: boolean,
): boolean {
  if (!usedSystemFile) return false;
  return /flag provided but not defined: -system-file/.test(String(err));
}

/** Argument list for `whip run`; exported so flag selection is unit-testable. */
export function buildWhipArgs(opts: {
  readonly maxTurns: string;
  readonly systemFile?: string;
  readonly systemPrompt?: string;
  readonly model?: string;
  readonly provider?: string;
  readonly cacheKey?: string;
}): string[] {
  const args = [
    "run",
    "--format",
    "json",
    "-quiet",
    "-no-session",
    "-max-turns",
    opts.maxTurns,
  ];
  if (opts.systemFile) {
    args.push("-system-file", opts.systemFile);
  } else if (opts.systemPrompt !== undefined) {
    args.push("-system", opts.systemPrompt);
  }
  if (opts.model) args.push("-m", opts.model);
  if (opts.provider) args.push("-p", opts.provider);
  if (opts.cacheKey) {
    args.push("-cache-key", normalizePromptCacheKey(opts.cacheKey));
  }
  return args;
}

/**
 * whip (context-labs custom harness): runs `whip run --format json` and streams
 * the event log live. `-system-file` passes the reviewer/output/headless
 * instructions via a temp file (avoiding Linux's 128 KiB MAX_ARG_STRLEN E2BIG
 * limit on argv), with automatic fallback to `-system` for older whip binaries.
 * By default it self-authenticates from its own local login (~/.whip/); when a
 * `whipConfig` is supplied, loupe writes a throwaway WHIP_HOME config declaring
 * the provider + model panel instead. `-max-turns` caps the tool loop as a
 * safety net in case the model ignores the headless directive.
 *
 * Binary resolution: the `whip` on PATH wins; if it is absent (e.g. the
 * upstream v1.0.0 rename to `whipcode` removed it), loupe falls back to a
 * pinned release download so harness "whip" keeps working with no user action.
 */
export function whipHarness(options?: {
  readonly timeoutMs?: number;
}): Harness {
  const timeoutMs =
    typeof options?.timeoutMs === "number" &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? options.timeoutMs
      : HARNESS_TIMEOUT_MS;
  return {
    name: "whip",
    credentialKeys: [],
    available: () => resolveWhipBinary(null).then((b) => b !== null),
    review: async (ctx) => {
      const deadlineMs = Date.now() + timeoutMs;
      const binary = await resolveWhipBinary(ctx.logger);
      if (!binary) {
        throw new HarnessError(
          `whip binary unavailable (pinned release ${PINNED_WHIP_TAG} could not be verified or installed)`,
          "unknown",
        );
      }
      const target = resolveWhipTargetForCli(ctx.model, ctx.whipConfig);
      const effectiveModelSpec =
        ctx.model?.trim() ||
        ctx.whipConfig?.defaultModel?.trim() ||
        ctx.whipConfig?.models[0]?.trim();
      const capTarget = resolveWhipTargetForCli(
        effectiveModelSpec,
        ctx.whipConfig,
      );
      const resolvedModel =
        ctx.model?.trim() || target.model || effectiveModelSpec;
      const providerKey = ctx.whipConfig
        ? (listWhipProviders(ctx.whipConfig).find(
            (p) => p.name === capTarget.provider,
          )?.baseUrl ?? ctx.whipConfig.provider.baseUrl)
        : (capTarget.provider ?? "");
      const capKey = `${binary}\0${providerKey}\0${capTarget.model ?? resolvedModel ?? ""}`;
      let probe: CacheKeyProbe | undefined;
      const releaseProbe = (
        outcome: "supported" | "unsupported" | "inconclusive" = "inconclusive",
      ): void => {
        if (!probe) return;
        if (cacheKeyCapabilities.get(capKey) === probe) {
          if (outcome === "supported") {
            cacheKeyCapabilities.set(capKey, { status: "supported" });
          } else {
            cacheKeyCapabilities.delete(capKey);
          }
        }
        probe.resolve(outcome === "inconclusive" ? "inconclusive" : "settled");
        probe = undefined;
      };
      // Agentic reviews need room to explore the checkout with tools; headless
      // diff-only reviews should answer in one turn, capped as a safety net.
      // The agentic cap is configurable (config.json maxTurns / --max-turns).
      const maxTurns = ctx.agentic ? (ctx.maxTurns ?? 20) : 10;
      const whipEnv: Record<string, string> = ctx.whipConfig
        ? materializeWhipHome(ctx.whipConfig, ctx.reasoning)
        : {};
      if (ctx.reasoning && !ctx.whipConfig) {
        harnessChildLogger(ctx, "whip").warn(
          "reasoning is set but no whip config block is materialized; whip's own default effort applies",
        );
      }
      const runCtx = {
        ...ctx,
        env: {
          ...whipEnv,
          ...ctx.env,
          ...(whipEnv["WHIP_HOME"] ? { WHIP_HOME: whipEnv["WHIP_HOME"] } : {}),
        },
      };
      const readOnly = ctx.readOnly !== false;
      const effectiveSystemPrompt = buildWhipSystemPrompt(
        ctx.systemPrompt,
        ctx.readOnly,
        ctx.agentic ? maxTurns : undefined,
      );
      const tempDir =
        whipEnv["WHIP_HOME"] ?? mkdtempSync(join(tmpdir(), "loupe-whip-"));
      const systemFilePath = join(tempDir, "system-prompt.txt");
      let useSystemFile = !unsupportedSystemFileBinaries.has(binary);
      let cacheKey = ctx.cacheKey
        ? normalizePromptCacheKey(ctx.cacheKey)
        : undefined;
      const guardedRepoRoot = resolveGitRepoRoot(ctx.workdir);
      const runAttributedPaths = new Set<string>();
      const pendingTerminations: Array<() => Promise<void>> = [];
      let registeredGuard = false;
      try {
        if (guardedRepoRoot) {
          await withRepoWorktreeLock(guardedRepoRoot, (guard) => {
            if (readOnly) {
              if (guard.activeReadOnlyRuns === 0) {
                guard.baseline = snapshotGitWorktree(guardedRepoRoot);
                guard.attributedPaths = new Set();
                guard.writeOverlapDuringCohort = guard.activeWriteRuns > 0;
                guard.allImmutableSnapshots = ctx.immutableSnapshot === true;
              } else {
                if (guard.activeWriteRuns > 0) {
                  guard.writeOverlapDuringCohort = true;
                }
                guard.allImmutableSnapshots =
                  guard.allImmutableSnapshots && ctx.immutableSnapshot === true;
              }
              guard.activeReadOnlyRuns += 1;
            } else {
              guard.activeWriteRuns += 1;
              if (guard.activeReadOnlyRuns > 0) {
                guard.writeOverlapDuringCohort = true;
              }
            }
            registeredGuard = true;
          });
        }
        if (useSystemFile)
          writeFileSync(systemFilePath, effectiveSystemPrompt, "utf8");
        if (resolvedModel) ctx.onResolvedModel?.(resolvedModel);
        // Bounded flag-compatibility retries: at most one downgrade for
        // `-system-file` (older whip) and one for `-cache-key` (older whip or
        // strict provider rejecting prompt_cache_key).
        for (;;) {
          while (cacheKey) {
            const entry = cacheKeyCapabilities.get(capKey);
            if (
              unsupportedCacheKeyBinaries.has(binary) ||
              entry?.status === "unsupported"
            ) {
              cacheKey = undefined;
              releaseProbe("unsupported");
              break;
            }
            if (entry?.status === "supported" || (probe && entry === probe))
              break;
            if (entry?.status === "probing") {
              const remainingMs = deadlineMs - Date.now();
              const waitOutcome = await waitForCacheKeyProbe(
                entry.promise,
                DEFAULT_CACHE_KEY_PROBE_WAIT_MS,
                remainingMs,
              );
              if (waitOutcome === "timeout") {
                throw new HarnessError(
                  `whip timed out after ${timeoutMs}ms`,
                  "timeout",
                );
              }
              if (waitOutcome === "wait-cap") {
                // Leave the original probe in charge of the capability entry.
                // A late rejection must not trigger a retry storm in siblings.
                cacheKey = undefined;
                harnessChildLogger(ctx, "whip").info(
                  "Cache-key probe still pending, proceeding without the key",
                  { waitMs: DEFAULT_CACHE_KEY_PROBE_WAIT_MS },
                );
                break;
              }
              if (waitOutcome === "inconclusive") break;
              continue;
            }
            const { promise, resolve } =
              Promise.withResolvers<CacheKeyProbeOutcome>();
            probe = { status: "probing", promise, resolve };
            cacheKeyCapabilities.set(capKey, probe);
            break;
          }
          const remainingMs = deadlineMs - Date.now();
          if (remainingMs <= 0) {
            throw new HarnessError(
              `whip timed out after ${timeoutMs}ms`,
              "timeout",
            );
          }
          useSystemFile &&= !unsupportedSystemFileBinaries.has(binary);
          const args = buildWhipArgs({
            maxTurns: String(maxTurns),
            ...(useSystemFile
              ? { systemFile: systemFilePath }
              : { systemPrompt: effectiveSystemPrompt }),
            model: target.model,
            provider: target.provider,
            cacheKey,
          });
          let sawActivity = false;
          try {
            const output = await runWhipStreaming(
              args,
              runCtx,
              binary,
              undefined,
              () => {
                sawActivity = true;
                releaseProbe("supported");
              },
              remainingMs,
              {
                onMutatingToolCall: guardedRepoRoot
                  ? (name, toolArgs) => {
                      for (const p of extractMutatedToolPaths(
                        name,
                        toolArgs,
                        ctx.workdir,
                        guardedRepoRoot,
                      )) {
                        runAttributedPaths.add(p);
                      }
                    }
                  : undefined,
                onChildSpawn: (waitForExit) => {
                  pendingTerminations.push(waitForExit);
                },
              },
            );
            releaseProbe("supported");
            return output;
          } catch (err: unknown) {
            if (shouldRetryWithoutSystemFile(err, useSystemFile)) {
              unsupportedSystemFileBinaries.add(binary);
              harnessChildLogger(ctx, "whip").warn(
                "whip binary does not support -system-file; retrying with -system",
              );
              useSystemFile = false;
              continue;
            }
            if (!sawActivity && shouldRetryWithoutCacheKey(err, cacheKey)) {
              let settledUnsupported = false;
              if (isCacheKeyFlagMissingError(err)) {
                unsupportedCacheKeyBinaries.add(binary);
                settledUnsupported = true;
              } else if (isMemoizableCacheKeyRejection(err)) {
                cacheKeyCapabilities.set(capKey, { status: "unsupported" });
                settledUnsupported = true;
              }
              releaseProbe(settledUnsupported ? "unsupported" : "inconclusive");
              const whipSecrets = whipSecretValues(runCtx);
              harnessChildLogger(ctx, "whip").warn(
                "prompt cache key rejected; retrying without -cache-key. Set promptCache:false to skip this retry.",
                {
                  error: redactSecrets(String(err), whipSecrets).slice(0, 300),
                },
              );
              cacheKey = undefined;
              continue;
            }
            throw err;
          }
        }
      } finally {
        releaseProbe();
        if (pendingTerminations.length > 0) {
          await Promise.allSettled(pendingTerminations.map((wait) => wait()));
        }
        if (registeredGuard && guardedRepoRoot) {
          try {
            await withRepoWorktreeLock(guardedRepoRoot, (guard) => {
              if (!readOnly) {
                guard.activeWriteRuns = Math.max(0, guard.activeWriteRuns - 1);
                return;
              }
              for (const p of runAttributedPaths) {
                guard.attributedPaths.add(p);
              }
              guard.activeReadOnlyRuns = Math.max(
                0,
                guard.activeReadOnlyRuns - 1,
              );
              if (guard.activeReadOnlyRuns > 0) {
                return;
              }
              const baseline = guard.baseline;
              const attributedPaths = guard.attributedPaths;
              const hadWriteOverlap =
                guard.writeOverlapDuringCohort || guard.activeWriteRuns > 0;
              const allowFullDiff =
                isCiEnvironment() || guard.allImmutableSnapshots;
              guard.baseline = undefined;
              guard.attributedPaths = new Set();
              guard.writeOverlapDuringCohort = false;
              guard.allImmutableSnapshots = true;

              if (!baseline || hadWriteOverlap) {
                return;
              }
              if (!allowFullDiff && attributedPaths.size === 0) {
                return;
              }
              const postRunSnapshot = snapshotGitWorktree(baseline.repoRoot);
              if (postRunSnapshot) {
                reconcileGitWorktree(
                  baseline,
                  postRunSnapshot,
                  harnessChildLogger(ctx, "whip"),
                  allowFullDiff ? undefined : { allowedPaths: attributedPaths },
                );
              }
            });
          } catch (err) {
            harnessChildLogger(ctx, "whip").warn(
              "failed to reconcile worktree after read-only whip run",
              { error: err instanceof Error ? err.message : String(err) },
            );
          }
        }
        try {
          rmSync(tempDir, { recursive: true, force: true });
        } catch {
          // Best-effort temp cleanup.
        }
      }
    },
  };
}

export function registry(): Map<string, Harness> {
  const harnesses = [
    claudeHarness(),
    codexHarness(),
    piHarness(),
    whipHarness(),
  ];
  return new Map(harnesses.map((h) => [h.name, h]));
}

export function getHarness(name: string): Harness {
  const h = registry().get(name);
  if (!h) {
    const known = [...registry().keys()].join(", ");
    throw new Error(`Unknown harness "${name}". Known: ${known}`);
  }
  return h;
}

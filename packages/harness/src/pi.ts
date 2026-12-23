import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  Agent,
  type AgentEvent,
  type AgentMessage,
  type StreamFn,
  type ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import {
  clampThinkingLevel,
  createAssistantMessageEventStream,
  createProvider,
  envApiKeyAuth,
  getSupportedThinkingLevels,
  isCacheWarmingReplayable,
  isRetryableAssistantError,
  normalizeContext,
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AuthContext,
  type CacheRetention,
  type Message,
  type Model,
  type Models,
  type SimpleStreamOptions,
  type ThinkingBudgets,
  type ToolCall,
  type ToolResultMessage,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";

import { HarnessError, classifyHarnessError } from "./errors";
import {
  DEFAULT_PREWARM_TIMEOUT_MS,
  harnessChildLogger,
  listWhipProviders,
  normalizePromptCacheKey,
  whipProviderModels,
  type Harness,
  type HarnessCacheTargetContext,
  type HarnessContext,
  type HarnessPrewarmContext,
  type HarnessPrewarmResult,
  type PromptCacheRetention,
  type ReasoningEffort,
  type WhipConfig,
  type WhipModelOverride,
  type WhipProvider,
  type WhipProviderCompat,
} from "./index";
import { createPiTools, type PiToolMetrics } from "./pi-tools";
import {
  MIN_SECRET_LENGTH,
  envSecretValues,
  forwardedSecretValues,
  redactSecrets,
  type HarnessTraceEvent,
} from "./trace";

const PROVIDER_ENV_KEYS: Record<string, readonly string[]> = {
  // ANTHROPIC_AUTH_TOKEN is intentionally excluded from apiKey lookup: pi-ai
  // maps it to `Authorization: Bearer` via native provider auth rather than
  // `x-api-key`. It stays forwarded via EXTRA_CREDENTIAL_KEYS.
  anthropic: ["ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_API_KEY"],
  openai: ["OPENAI_API_KEY"],
  google: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  openrouter: ["OPENROUTER_API_KEY"],
  xai: ["XAI_API_KEY"],
  deepseek: ["DEEPSEEK_API_KEY"],
  groq: ["GROQ_API_KEY"],
  together: ["TOGETHER_API_KEY"],
  fireworks: ["FIREWORKS_API_KEY"],
  mistral: ["MISTRAL_API_KEY"],
  moonshotai: ["MOONSHOT_API_KEY", "MOONSHOTAI_API_KEY"],
  cerebras: ["CEREBRAS_API_KEY"],
  // In pi-ai, passing options.apiKey for amazon-bedrock explicitly selects
  // bearer-token auth (Authorization: Bearer <token>), bypassing SigV4 IAM
  // signing. Only forward AWS_BEARER_TOKEN_BEDROCK as apiKey; IAM keys are
  // forwarded separately via ctx.env for pi-ai's SigV4 auth context.
  "amazon-bedrock": ["AWS_BEARER_TOKEN_BEDROCK"],
};

const EXTRA_CREDENTIAL_KEYS = [
  "ANTHROPIC_AUTH_TOKEN",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "INFERENCE_API_KEY",
  "LITELLM_API_KEY",
] as const;

export const PI_CREDENTIAL_KEYS: readonly string[] = [
  ...new Set([
    ...Object.values(PROVIDER_ENV_KEYS).flat(),
    ...EXTRA_CREDENTIAL_KEYS,
  ]),
];

const DEFAULT_AGENTIC_MAX_TURNS = 20;
const DEFAULT_HEADLESS_MAX_TURNS = 10;
const DEFAULT_WALL_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;
/** Default max continuous thinking characters per turn attempt before aborting. */
export const DEFAULT_PI_MAX_TURN_THINKING_CHARS = 60_000;
/** Default max continuous thinking duration in ms per turn attempt before aborting. */
export const DEFAULT_PI_MAX_TURN_THINKING_MS = 90_000;
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;
const MAX_TRACE_PAYLOAD_CHARS = 2000;

const DEFAULT_COMPACTION_THRESHOLD_RATIO = 0.65;
/** Most-recent assistant turns (and their tool results) kept verbatim by compaction. */
export const DEFAULT_COMPACTION_KEEP_RECENT_TURNS = 2;
const DEFAULT_COMPACTION_MIN_FOLD_CHARS = 240;
const COMPACTION_PREVIEW_CHARS = 160;
const DEFAULT_COMPACTION_SAFETY_MARGIN = 4_096;
const DEFAULT_COMPACTION_CACHE_READ_COST_RATIO = 0.1;
const DEFAULT_COMPACTION_CACHE_WRITE_COST_RATIO = 1.0;
const COMPACTION_CHARS_PER_TOKEN = 3.5;
const COMPACTION_IMAGE_TOKENS = 1000;
/**
 * Absolute compaction trigger ceiling in tokens, independent of window size.
 * Kept well below large context windows: every turn re-sends the whole
 * transcript, so uncompacted tool output grows input spend quadratically.
 */
export const DEFAULT_COMPACTION_MAX_TOKENS = 64_000;
/**
 * Approximate thinking characters per token, used to convert the client-side
 * thinking char guard into a provider-native thinking budget.
 */
const THINKING_CHARS_PER_TOKEN = 4;
/** Mirrors pi-ai's default per-level thinking budgets for token-based providers. */
const PI_AI_DEFAULT_THINKING_BUDGETS = {
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 16384,
} as const;

const DEFAULT_MAX_TURN_RETRIES = 3;
const DEFAULT_MAX_TOTAL_RETRIES = 6;
const DEFAULT_RETRY_BASE_DELAY_MS = 1_000;
const DEFAULT_RETRY_MAX_DELAY_MS = 15_000;
const RETRY_AFTER_CAP_MS = 60_000;
const MAX_PARSED_RETRY_AFTER_MS = 24 * 60 * 60 * 1_000;
const MIN_RETRY_ATTEMPT_WINDOW_MS = 5_000;

const DEFAULT_CUSTOM_MAX_TOKENS = 32_768;

const WRAP_UP_PROMPT =
  "You have reached the inspection turn limit. Do not call any more tools. Synthesize your final answer now using only the information you have already gathered, in the exact format originally requested.";

const WRAP_UP_JSON_PROMPT =
  "You have reached the inspection turn limit. Do not call any more tools. Synthesize your final answer now using only the information you have already gathered. Respond with ONLY the single required JSON object (no prose or Markdown fences).";

const EMPTY_TEXT_RECOVERY_PROMPT =
  "Your previous response contained no final output text. Do not call any more tools. Synthesize and return your complete final answer now, in the exact format originally requested.";

const EMPTY_TEXT_RECOVERY_JSON_PROMPT =
  "Your previous response contained no final output text. Do not call any more tools. Synthesize and return your complete final answer now. Respond with ONLY the single required JSON object (no prose or Markdown fences).";

const LENGTH_RECOVERY_PROMPT =
  "Your previous response was cut off at the output token limit. Without calling any tools, provide a concise, complete final response in the exact format originally requested.";

const LENGTH_RECOVERY_JSON_PROMPT =
  "Your previous response was cut off at the output token limit. Without calling any tools, provide a concise, complete final response. Respond with ONLY the single required JSON object (no prose or Markdown fences).";

const PROVIDER_ALIASES: Record<string, string> = {
  gemini: "google",
  bedrock: "amazon-bedrock",
};

const PLAIN_SEARCH_PROVIDERS = [
  "anthropic",
  "openai",
  "google",
  "xai",
  "openrouter",
] as const;

export type PiHarnessOptions = {
  /** Injectable stream function for deterministic zero-network unit testing. */
  readonly streamFn?: StreamFn;
  /** Override wall-clock timeout in ms. */
  readonly timeoutMs?: number;
  /** Override idle-activity timeout in ms. */
  readonly idleTimeoutMs?: number;
  /**
   * Max continuous thinking characters per turn attempt before aborting the
   * attempt. Defaults to 60000 (`LOUPE_PI_MAX_TURN_THINKING_CHARS`). Set to 0
   * to disable.
   */
  readonly maxTurnThinkingChars?: number;
  /**
   * Max continuous thinking duration in ms per turn attempt before aborting
   * the attempt. Defaults to 90000 (`LOUPE_PI_MAX_TURN_THINKING_MS`). Set to 0
   * to disable.
   */
  readonly maxTurnThinkingMs?: number;
  /** Explicit prompt-cache retention preference passed to pi-ai. Defaults to "short". */
  readonly cacheRetention?: PromptCacheRetention;
  /**
   * Optional fallback model specs tried in order when the primary model hits
   * a provider failure (quota, exhausted 429/5xx retries, auth, availability).
   * Client-side thinking-limit aborts never fail over; they step reasoning
   * down on the same model.
   */
  readonly fallbackModels?: readonly string[];
  /** Optional per-model contextWindow / maxTokens overrides (in addition to whipConfig.modelOverrides). */
  readonly modelOverrides?: Readonly<Record<string, WhipModelOverride>>;
  /** Max transient retries per turn on the same model. Defaults to 3. */
  readonly maxTurnRetries?: number;
  /** Total transient retry cap across the entire run. Defaults to 6. */
  readonly maxTotalRetries?: number;
  /** Initial backoff in ms. Defaults to 1000. Zero waits only for provider Retry-After hints. */
  readonly retryBaseDelayMs?: number;
  /** Cap on per-attempt backoff delay in ms. Defaults to 15000. */
  readonly retryMaxDelayMs?: number;
  /** Context compaction trigger ratio of model.contextWindow. Defaults to 0.65. */
  readonly compactionThresholdRatio?: number;
  /** Number of most-recent turns kept verbatim during compaction. Defaults to 2. */
  readonly compactionKeepRecentTurns?: number;
  /**
   * Absolute compaction trigger ceiling in estimated tokens, applied as
   * `min(contextWindow * ratio, compactionMaxTokens)`. Defaults to 64000.
   */
  readonly compactionMaxTokens?: number;
  /**
   * Optional reasoning effort override for forced wrap-up turns. By default
   * wrap-up lowers `medium`/`high`/`xhigh`/`max` to at most `"low"` (never
   * raising it), since the turn only formats the final answer from reads
   * already done. Set explicitly to keep a higher level.
   */
  readonly wrapUpReasoning?: ReasoningEffort;
};

export type CompactPiContextOptions = {
  /** Model context window in tokens. Compaction triggers when estimated tokens exceed the effective threshold. */
  readonly contextWindow: number;
  /** Trigger threshold as a fraction of `contextWindow`. Defaults to 0.65. */
  readonly thresholdRatio?: number;
  /** Number of most-recent assistant turns (and their tool results) preserved verbatim. Defaults to 2. */
  readonly keepRecentTurns?: number;
  /** Minimum character length of a stale tool result before folding it. Defaults to 240. */
  readonly minFoldChars?: number;
  /**
   * Monotonic watermark index from prior turns. Any `toolResult` at
   * `index < minCompactedUpToIndex` is always folded first so the compacted
   * prefix remains byte-identical across turns until tokens exceed the
   * effective trigger again.
   */
  readonly minCompactedUpToIndex?: number;
  /**
   * Optional absolute discretionary trigger ceiling in tokens. When positive,
   * discretionary compaction triggers at
   * `min(maxTokensThreshold, floor(contextWindow * thresholdRatio), safetyCeiling)`.
   */
  readonly maxTokensThreshold?: number;
  /**
   * Reserved output tokens for mandatory context-window safety calculation
   * (`max(1, contextWindow - outputReserve - safetyMargin)`).
   */
  readonly outputReserve?: number;
  /**
   * Safety buffer below `contextWindow - outputReserve` where compaction is
   * mandatory and bypasses discretionary break-even hysteresis.
   */
  readonly safetyMargin?: number;
  /**
   * Actual prompt tokens observed on the last successful turn
   * (`input + cacheRead + cacheWrite`) plus estimated tokens of messages
   * appended since that turn. Used instead of the whole-transcript char
   * heuristic when finite and positive.
   */
  readonly observedPromptTokens?: number;
  /**
   * Remaining turns in the session, used for discretionary break-even
   * hysteresis against invalidating surviving cached prefix tokens.
   */
  readonly remainingTurns?: number;
  /**
   * Cached prefix tokens observed on the last turn (`cacheRead + cacheWrite`).
   * When positive alongside `remainingTurns`, discretionary folds that cost
   * more in cache-bust overhead than they save over `remainingTurns` are skipped.
   */
  readonly cachedPrefixTokens?: number;
  /**
   * Message count present in the last cached turn so break-even hysteresis
   * counts only surviving messages that were already cached (not freshly
   * appended tool results).
   */
  readonly cachedMessageCount?: number;
  /** Relative cost of cached read tokens vs fresh input tokens (default 0.1). */
  readonly cacheReadCostRatio?: number;
  /** Relative cost of cache-rewrite tokens vs fresh input tokens (default 1.0). */
  readonly cacheWriteCostRatio?: number;
};

export type CompactPiContextResult = {
  readonly messages: AgentMessage[];
  readonly compactedUpToIndex: number;
  /** Number of toolResult messages newly folded in this pass (beyond `minCompactedUpToIndex`). */
  readonly foldedCount: number;
  /** `toolCallId`s of the toolResult messages newly folded in this pass. */
  readonly foldedToolCallIds: readonly string[];
  /** Estimated tokens saved by the newly folded messages in this pass. */
  readonly estimatedSavedTokens: number;
};

export type ResolvedPiModel = {
  readonly model: Model<Api>;
  readonly apiKey?: string;
  readonly customProvider?: WhipProvider;
};

let cachedCatalog: Models | undefined;

function getCatalog(): Models {
  if (!cachedCatalog) {
    cachedCatalog = builtinModels();
  }
  return cachedCatalog;
}

function readTimeoutMs(envKey: string, fallbackMs: number): number {
  const raw = Number(process.env[envKey]);
  return Number.isFinite(raw) && raw > 0 ? raw : fallbackMs;
}

function positiveInt(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return Math.floor(value);
}

function nonNegativeInt(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  if (value === 0) return 0;
  const floored = Math.floor(value);
  return floored >= 1 ? floored : undefined;
}

function resolveNonNegativeLimit(
  optionValue: number | undefined,
  envKey: string,
  fallback: number,
): number {
  const fromOption = nonNegativeInt(optionValue);
  if (fromOption !== undefined) return fromOption;
  const rawEnv = process.env[envKey];
  if (rawEnv !== undefined && rawEnv.trim() !== "") {
    const fromEnv = nonNegativeInt(Number(rawEnv));
    if (fromEnv !== undefined) return fromEnv;
  }
  return fallback;
}

function findModelOverride(
  spec: string | undefined,
  model: Model<Api>,
  overrides: Readonly<Record<string, WhipModelOverride>> | undefined,
): WhipModelOverride | undefined {
  if (!overrides) return undefined;
  const keys = [
    spec,
    model.id,
    `${model.provider}/${model.id}`,
    `${model.provider}:${model.id}`,
  ];
  for (const key of keys) {
    if (key && Object.prototype.hasOwnProperty.call(overrides, key)) {
      return overrides[key];
    }
  }
  return undefined;
}

function applyModelOverrides(
  resolved: ResolvedPiModel,
  spec: string | undefined,
  whip: WhipConfig | undefined,
  extraOverrides?: Readonly<Record<string, WhipModelOverride>>,
): ResolvedPiModel {
  const perModelExtra = findModelOverride(spec, resolved.model, extraOverrides);
  const perModelWhip = findModelOverride(
    spec,
    resolved.model,
    whip?.modelOverrides,
  );
  const defaultContextWindow = resolved.customProvider
    ? (positiveInt(resolved.customProvider.contextWindow) ??
      positiveInt(whip?.contextWindow))
    : undefined;
  const defaultMaxTokens = resolved.customProvider
    ? (positiveInt(resolved.customProvider.maxTokens) ??
      positiveInt(whip?.maxTokens))
    : undefined;

  const contextWindow =
    positiveInt(perModelExtra?.contextWindow) ??
    positiveInt(perModelWhip?.contextWindow) ??
    defaultContextWindow;
  const maxTokens =
    positiveInt(perModelExtra?.maxTokens) ??
    positiveInt(perModelWhip?.maxTokens) ??
    defaultMaxTokens;
  const compatOverride =
    perModelWhip?.compat || perModelExtra?.compat
      ? { ...perModelWhip?.compat, ...perModelExtra?.compat }
      : undefined;

  if (
    contextWindow === undefined &&
    maxTokens === undefined &&
    compatOverride === undefined
  ) {
    return resolved;
  }

  const nextModel: Model<Api> =
    resolved.model.api === "openai-completions" && compatOverride
      ? {
          ...resolved.model,
          ...(contextWindow !== undefined ? { contextWindow } : {}),
          ...(maxTokens !== undefined ? { maxTokens } : {}),
          compat: {
            ...resolved.model.compat,
            ...compatOverride,
          },
        }
      : {
          ...resolved.model,
          ...(contextWindow !== undefined ? { contextWindow } : {}),
          ...(maxTokens !== undefined ? { maxTokens } : {}),
        };

  return {
    ...resolved,
    model: nextModel,
  };
}

function normalizeProviderId(raw: string): string {
  const lower = raw.trim().toLowerCase();
  return PROVIDER_ALIASES[lower] ?? lower;
}

const PI_NON_SECRET_ENV_SAFELIST = new Set<string>([
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
  "AWS_PROFILE",
  "AWS_DEFAULT_PROFILE",
  "AWS_SHARED_CREDENTIALS_FILE",
  "AWS_CONFIG_FILE",
  "AWS_WEB_IDENTITY_TOKEN_FILE",
  "AWS_ROLE_ARN",
  "AWS_ROLE_SESSION_NAME",
  "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
  "AWS_CONTAINER_CREDENTIALS_FULL_URI",
  "AWS_EC2_METADATA_DISABLED",
  "GOOGLE_CLOUD_PROJECT",
  "GCLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "CLOUD_ML_REGION",
  "VERTEX_LOCATION",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "AZURE_OPENAI_ENDPOINT",
  "AZURE_OPENAI_API_VERSION",
  "AZURE_OPENAI_DEPLOYMENT_NAME_MAP",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "HOME",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
]);

function lookupEnvValue(
  key: string,
  ctxEnv: Record<string, string> | undefined,
): string | undefined {
  if (ctxEnv !== undefined) {
    const fromCtx = ctxEnv[key];
    if (fromCtx && fromCtx.length > 0) return fromCtx;
    if (!PI_NON_SECRET_ENV_SAFELIST.has(key)) return undefined;
  }
  const fromProc = process.env[key];
  if (fromProc && fromProc.length > 0) return fromProc;
  return undefined;
}

function resolveProviderApiKey(
  providerId: string,
  ctxEnv: Record<string, string> | undefined,
): string | undefined {
  // pi-ai maps ANTHROPIC_AUTH_TOKEN to `Authorization: Bearer` with higher
  // priority than API keys; returning undefined lets pi-ai's auth context
  // construct the bearer header instead of sending an x-api-key header.
  if (
    providerId === "anthropic" &&
    lookupEnvValue("ANTHROPIC_AUTH_TOKEN", ctxEnv)
  ) {
    return undefined;
  }
  const keys = PROVIDER_ENV_KEYS[providerId];
  if (!keys) return undefined;
  for (const key of keys) {
    const value = lookupEnvValue(key, ctxEnv);
    if (value) return value;
  }
  return undefined;
}

function isOpenAiDirectBaseUrl(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).host.toLowerCase() === "api.openai.com";
  } catch {
    return false;
  }
}

function buildCustomModel(
  provider: WhipProvider,
  modelId: string,
  whip?: WhipConfig,
): Model<"openai-completions"> {
  // Non-OpenAI proxies (LiteLLM in front of Gemini/Anthropic, vLLM, SGLang,
  // Inference.net) reject OpenAI-specific fields like `store: false` or the
  // `developer` system role unless explicitly opted in. Leave
  // `supportsReasoningEffort` unset so pi-ai's URL detector still suppresses
  // `reasoning_effort` on endpoints that reject it (xAI, Moonshot, Together,
  // etc.) while enabling it on generic proxies. Keep `cacheControlFormat` and
  // `sendSessionAffinityHeaders` opt-in because strict OpenAI-compatible
  // proxies can reject Anthropic `cache_control` blocks or extra custom headers
  // (such as `session_id`) with HTTP 400 or CORS errors.
  const defaultCompat: WhipProviderCompat = isOpenAiDirectBaseUrl(
    provider.baseUrl,
  )
    ? {}
    : {
        supportsStore: false,
        supportsDeveloperRole: false,
      };
  const compat: WhipProviderCompat = {
    ...defaultCompat,
    ...whip?.compat,
    ...provider.compat,
  };
  return {
    id: modelId,
    name: modelId,
    api: "openai-completions",
    provider: provider.name,
    baseUrl: provider.baseUrl,
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: positiveInt(provider.contextWindow) ?? 128_000,
    maxTokens: positiveInt(provider.maxTokens) ?? DEFAULT_CUSTOM_MAX_TOKENS,
    ...(Object.keys(compat).length > 0 ? { compat } : {}),
  };
}

function resolveBuiltinModel(
  providerId: string,
  modelId: string,
  ctxEnv: Record<string, string> | undefined,
): ResolvedPiModel {
  const catalog = getCatalog();
  const provider = catalog.getProvider(providerId);
  if (provider?.auth && !provider.auth.apiKey && provider.auth.oauth) {
    throw new HarnessError(
      `Provider "${providerId}" only supports stored OAuth authentication, which is not supported by loupe's stateless pi harness. Use an API-key provider (for example "openai/${modelId}") or the "codex" CLI harness instead.`,
      "unknown",
    );
  }
  const exact = catalog.getModel(providerId, modelId);
  if (exact) {
    return {
      model: exact,
      apiKey: resolveProviderApiKey(providerId, ctxEnv),
    };
  }

  const providerModels = catalog.getModels(providerId);
  let template: Model<Api> | undefined;
  if (providerId === "openrouter") {
    const preferredApi: Api = /^~?anthropic\//i.test(modelId)
      ? "anthropic-messages"
      : "openai-completions";
    template =
      providerModels.find(
        (m) => m.api === preferredApi && !m.id.startsWith("~"),
      ) ?? providerModels.find((m) => m.api === preferredApi);
  }
  if (!template) {
    template =
      providerModels.find(
        (m) => !m.id.startsWith("~") && !m.compat && !m.thinkingLevelMap,
      ) ??
      providerModels.find((m) => !m.id.startsWith("~")) ??
      providerModels[0];
  }
  if (template) {
    const {
      compat: _compat,
      thinkingLevelMap: _thinkingLevelMap,
      ...neutralTemplate
    } = template;
    return {
      model: {
        ...neutralTemplate,
        id: modelId,
        name: modelId,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      } as Model<Api>,
      apiKey: resolveProviderApiKey(providerId, ctxEnv),
    };
  }

  return {
    model: {
      id: modelId,
      name: modelId,
      api: "openai-completions",
      provider: providerId,
      baseUrl: provider?.baseUrl ?? "",
      reasoning: true,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: DEFAULT_CUSTOM_MAX_TOKENS,
    },
    apiKey: resolveProviderApiKey(providerId, ctxEnv),
  };
}

function resolveCustomModel(
  provider: WhipProvider,
  modelId: string,
  ctxEnv: Record<string, string> | undefined,
  whip?: WhipConfig,
): ResolvedPiModel {
  return {
    model: buildCustomModel(provider, modelId, whip),
    apiKey: lookupEnvValue(provider.apiKeyEnv, ctxEnv),
    customProvider: provider,
  };
}

function inferBuiltinProviderFromPlainId(modelId: string): string | undefined {
  if (/^claude-/i.test(modelId)) return "anthropic";
  if (/^(?:gpt-|o[134](?:-|$)|chatgpt-|codex-)/i.test(modelId)) return "openai";
  if (/^(?:gemini-|gemma-)/i.test(modelId)) return "google";
  if (/^grok-/i.test(modelId)) return "xai";
  if (/^deepseek-/i.test(modelId)) return "deepseek";
  return undefined;
}

function pickDefaultBuiltinSpec(ctxEnv: Record<string, string> | undefined):
  | {
      readonly provider: string;
      readonly modelId: string;
    }
  | undefined {
  if (
    resolveProviderApiKey("anthropic", ctxEnv) ||
    lookupEnvValue("ANTHROPIC_AUTH_TOKEN", ctxEnv)
  ) {
    return { provider: "anthropic", modelId: "claude-opus-4-6" };
  }
  if (resolveProviderApiKey("openai", ctxEnv)) {
    return { provider: "openai", modelId: "gpt-5.4" };
  }
  if (resolveProviderApiKey("google", ctxEnv)) {
    return { provider: "google", modelId: "gemini-2.5-pro" };
  }
  if (resolveProviderApiKey("openrouter", ctxEnv)) {
    return { provider: "openrouter", modelId: "anthropic/claude-sonnet-4.6" };
  }
  if (resolveProviderApiKey("xai", ctxEnv)) {
    return { provider: "xai", modelId: "grok-4.6" };
  }
  return undefined;
}

/**
 * Resolve a model specification into a Pi `Model` and API key across built-in
 * providers (`anthropic`, `openai`, `google`, `openrouter`, `xai`,
 * `amazon-bedrock`, etc.) and custom OpenAI-compatible `whipConfig.provider`
 * endpoints.
 *
 * Accepted formats:
 * - `provider:model` (e.g. `anthropic:claude-opus-4-6`, `inference-net:moonshotai/kimi-k3.1-pro`)
 * - `provider/model` (e.g. `openai/gpt-5.4`, `google/gemini-2.5-pro`, `openrouter/anthropic/claude-sonnet-4.6`)
 * - plain model id (e.g. `claude-opus-4-6`, `gpt-5.4`, `gemini-2.5-pro`, or a model declared in `whipConfig`)
 */
export function resolvePiModel(
  modelSpec: string | undefined,
  ctx: Pick<HarnessContext, "whipConfig"> & {
    readonly env?: Record<string, string>;
  },
  extraOverrides?: Readonly<Record<string, WhipModelOverride>>,
): ResolvedPiModel {
  const catalog = getCatalog();
  const spec = modelSpec?.trim();
  const whip = ctx.whipConfig;
  const customProviders = whip ? listWhipProviders(whip) : [];
  const primaryCustomProvider = customProviders[0];
  const findCustomByName = (name: string): WhipProvider | undefined =>
    customProviders.find((p) => p.name === name);
  const findCustomByModel = (id: string): WhipProvider | undefined =>
    whip
      ? customProviders.find((p) => whipProviderModels(whip, p).includes(id))
      : undefined;
  const finish = (resolved: ResolvedPiModel): ResolvedPiModel =>
    applyModelOverrides(resolved, spec, whip, extraOverrides);
  const defaultInferenceNetProvider: WhipProvider = {
    name: "inference-net",
    label: "Inference.net",
    baseUrl: "https://api.inference.net/v1",
    apiKeyEnv: "INFERENCE_API_KEY",
  };
  const resolveMoonshotInferenceFallback = (
    rest: string,
  ): ResolvedPiModel | undefined => {
    // Config-less fallback for users migrating from the default whip+Inference.net
    // path to default pi without a provider block: when INFERENCE_API_KEY is
    // present and no Moonshot key is configured, route moonshotai/* models
    // through Inference.net rather than failing on a missing MOONSHOT_API_KEY.
    if (
      !whip &&
      !resolveProviderApiKey("moonshotai", ctx.env) &&
      lookupEnvValue("INFERENCE_API_KEY", ctx.env)
    ) {
      return resolveCustomModel(
        defaultInferenceNetProvider,
        `moonshotai/${rest}`,
        ctx.env,
        undefined,
      );
    }
    return undefined;
  };

  if (!spec) {
    if (whip && primaryCustomProvider) {
      const defaultId = whip.defaultModel?.trim() || whip.models[0]?.trim();
      if (defaultId) {
        return resolvePiModel(defaultId, ctx, extraOverrides);
      }
    }
    const keyedBuiltin = pickDefaultBuiltinSpec(ctx.env);
    if (keyedBuiltin) {
      return finish(
        resolveBuiltinModel(
          keyedBuiltin.provider,
          keyedBuiltin.modelId,
          ctx.env,
        ),
      );
    }
    if (resolveProviderApiKey("moonshotai", ctx.env)) {
      return finish(
        resolveBuiltinModel("moonshotai", "kimi-k3.1-pro", ctx.env),
      );
    }
    const inferenceFallback = resolveMoonshotInferenceFallback("kimi-k3.1-pro");
    if (inferenceFallback) {
      return finish(inferenceFallback);
    }
    return finish(resolveBuiltinModel("anthropic", "claude-opus-4-6", ctx.env));
  }

  // 1. Explicit `provider:model` syntax.
  const colonIdx = spec.indexOf(":");
  if (colonIdx > 0 && colonIdx < spec.length - 1) {
    const rawPrefix = spec.slice(0, colonIdx);
    const rest = spec.slice(colonIdx + 1);
    const customMatch = findCustomByName(rawPrefix);
    if (customMatch) {
      return finish(resolveCustomModel(customMatch, rest, ctx.env, whip));
    }
    if (!whip && rawPrefix.toLowerCase() === "inference-net" && rest.trim()) {
      return finish(
        resolveCustomModel(
          defaultInferenceNetProvider,
          rest.trim(),
          ctx.env,
          undefined,
        ),
      );
    }
    const normalized = normalizeProviderId(rawPrefix);
    if (catalog.getProvider(normalized)) {
      if (normalized === "moonshotai") {
        const inferenceFallback = resolveMoonshotInferenceFallback(rest);
        if (inferenceFallback) return finish(inferenceFallback);
      }
      return finish(resolveBuiltinModel(normalized, rest, ctx.env));
    }
  }

  // 2. Explicit `provider/model` syntax (and custom-provider panel entries containing `/`).
  const slashIdx = spec.indexOf("/");
  if (slashIdx > 0 && slashIdx < spec.length - 1) {
    const rawPrefix = spec.slice(0, slashIdx);
    const rest = spec.slice(slashIdx + 1);
    const customByPrefix = findCustomByName(rawPrefix);
    if (customByPrefix) {
      return finish(resolveCustomModel(customByPrefix, rest, ctx.env, whip));
    }
    const customByModel = findCustomByModel(spec);
    if (customByModel) {
      return finish(resolveCustomModel(customByModel, spec, ctx.env, whip));
    }
    if (whip && primaryCustomProvider && whip.defaultModel === spec) {
      return finish(
        resolveCustomModel(primaryCustomProvider, spec, ctx.env, whip),
      );
    }
    if (!whip && rawPrefix.toLowerCase() === "inference-net" && rest.trim()) {
      return finish(
        resolveCustomModel(
          defaultInferenceNetProvider,
          rest.trim(),
          ctx.env,
          undefined,
        ),
      );
    }
    const normalized = normalizeProviderId(rawPrefix);
    if (catalog.getProvider(normalized)) {
      if (normalized === "moonshotai") {
        const inferenceFallback = resolveMoonshotInferenceFallback(rest);
        if (inferenceFallback) return finish(inferenceFallback);
      }
      return finish(resolveBuiltinModel(normalized, rest, ctx.env));
    }
    if (primaryCustomProvider) {
      return finish(
        resolveCustomModel(primaryCustomProvider, spec, ctx.env, whip),
      );
    }
  }

  // 3. Plain model id: check every custom provider's declared model panel,
  //    well-known model family prefixes, built-in catalogs, then fall back to
  //    the primary custom provider if configured.
  const customByPlainModel = findCustomByModel(spec);
  if (customByPlainModel) {
    return finish(resolveCustomModel(customByPlainModel, spec, ctx.env, whip));
  }
  if (whip && primaryCustomProvider && whip.defaultModel === spec) {
    return finish(
      resolveCustomModel(primaryCustomProvider, spec, ctx.env, whip),
    );
  }

  const inferredProvider = inferBuiltinProviderFromPlainId(spec);
  if (inferredProvider) {
    return finish(resolveBuiltinModel(inferredProvider, spec, ctx.env));
  }

  for (const providerId of PLAIN_SEARCH_PROVIDERS) {
    if (catalog.getModel(providerId, spec)) {
      return finish(resolveBuiltinModel(providerId, spec, ctx.env));
    }
  }

  if (primaryCustomProvider) {
    return finish(
      resolveCustomModel(primaryCustomProvider, spec, ctx.env, whip),
    );
  }

  throw new HarnessError(
    `Unknown pi model "${spec}". Use "provider/model" (e.g. "anthropic/claude-opus-4-6", "openai/gpt-5.4", "google/gemini-2.5-pro") or configure a custom provider.`,
    "unknown",
  );
}

/**
 * Estimate token count for a Pi agent transcript using a fast, pure
 * characters-per-token heuristic matching pi-ai's estimator.
 */
export function estimatePiContextTokens(
  messages: readonly AgentMessage[],
): number {
  let chars = 0;
  let imageTokens = 0;

  for (const message of messages) {
    if (message.role === "system") {
      if (typeof message.content === "string") {
        chars += message.content.length;
      } else {
        for (const block of message.content) {
          chars += block.text.length;
        }
      }
      if (message.sections) {
        for (const [k, v] of Object.entries(message.sections)) {
          chars += k.length + (v ? v.length : 0);
        }
      }
      if (message.toolsAdded && message.toolsAdded.length > 0) {
        try {
          chars += JSON.stringify(message.toolsAdded).length;
        } catch {
          chars += message.toolsAdded.length * 200;
        }
      }
    } else if (message.role === "user") {
      if (typeof message.content === "string") {
        chars += message.content.length;
      } else {
        for (const block of message.content) {
          if (block.type === "text") chars += block.text.length;
          else if (block.type === "image")
            imageTokens += COMPACTION_IMAGE_TOKENS;
        }
      }
    } else if (message.role === "assistant") {
      for (const block of message.content) {
        if (block.type === "text") {
          chars += block.text.length;
        } else if (block.type === "thinking") {
          chars += block.thinking.length;
        } else if (block.type === "toolCall") {
          chars += block.name.length;
          try {
            chars += JSON.stringify(block.arguments).length;
          } catch {
            chars += 100;
          }
        }
      }
    } else if (message.role === "toolResult") {
      chars += message.toolName.length;
      for (const block of message.content) {
        if (block.type === "text") chars += block.text.length;
        else if (block.type === "image") imageTokens += COMPACTION_IMAGE_TOKENS;
      }
    }
  }

  return Math.ceil(chars / COMPACTION_CHARS_PER_TOKEN) + imageTokens;
}

/** Max `read_files` entries listed in a compacted summary. */
const COMPACTION_MAX_LISTED_FILES = 8;

function summarizePathRange(args: Record<string, unknown>): string | undefined {
  const path = typeof args["path"] === "string" ? args["path"] : undefined;
  if (!path) return undefined;
  const startLine =
    typeof args["startLine"] === "number"
      ? args["startLine"]
      : typeof args["start_line"] === "number"
        ? args["start_line"]
        : typeof args["offset"] === "number"
          ? args["offset"]
          : undefined;
  const endLine =
    typeof args["endLine"] === "number"
      ? args["endLine"]
      : typeof args["end_line"] === "number"
        ? args["end_line"]
        : typeof args["limit"] === "number" && startLine !== undefined
          ? startLine + args["limit"] - 1
          : undefined;

  if (endLine !== undefined) {
    return `${path}:${startLine ?? 1}-${endLine}`;
  }
  if (startLine !== undefined) return `${path}:${startLine}+`;
  return path;
}

function summarizeToolCallTarget(call: ToolCall | undefined): string {
  if (!call) return "";
  const args = call.arguments;
  const parts: string[] = [];

  const single = summarizePathRange(args);
  if (single) parts.push(single);
  // read_files batches: keep every path and line range so the model can
  // re-read exactly what was folded.
  const files = args["files"];
  if (Array.isArray(files)) {
    const listed: string[] = [];
    for (const entry of files) {
      if (listed.length >= COMPACTION_MAX_LISTED_FILES) break;
      if (typeof entry !== "object" || entry === null) continue;
      const target = summarizePathRange(entry as Record<string, unknown>);
      if (target) listed.push(target);
    }
    if (listed.length > 0) {
      const more =
        files.length > listed.length
          ? `, +${files.length - listed.length} more`
          : "";
      parts.push(`${listed.join(", ")}${more}`);
    }
  }

  if (typeof args["pattern"] === "string") {
    parts.push(`pattern=${JSON.stringify(args["pattern"].slice(0, 60))}`);
  }
  if (typeof args["glob"] === "string") {
    parts.push(`glob=${JSON.stringify(args["glob"].slice(0, 60))}`);
  }
  if (typeof args["subcommand"] === "string") {
    const extra = Array.isArray(args["args"])
      ? args["args"]
          .filter((item): item is string => typeof item === "string")
          .slice(0, 4)
          .join(" ")
      : "";
    parts.push(`git ${args["subcommand"]}${extra ? ` ${extra}` : ""}`);
  }

  return parts.length > 0 ? ` (${parts.join(", ")})` : "";
}

function foldToolResultMessage(
  message: ToolResultMessage,
  call: ToolCall | undefined,
  minFoldChars: number,
): ToolResultMessage {
  const textParts: string[] = [];
  const nonTextBlocks: ToolResultMessage["content"] = [];
  for (const block of message.content) {
    if (block.type === "text") {
      textParts.push(block.text);
    } else {
      nonTextBlocks.push(block);
    }
  }

  const fullText = textParts.join("\n");
  if (
    fullText.length <= minFoldChars ||
    fullText.startsWith("[compacted tool_result ")
  ) {
    return message;
  }

  const lineCount = fullText.length === 0 ? 0 : fullText.split("\n").length;
  const target = summarizeToolCallTarget(call);
  const compactPreview = fullText
    .slice(0, COMPACTION_PREVIEW_CHARS)
    .replace(/\s+/g, " ")
    .trim();
  const suffix = fullText.length > COMPACTION_PREVIEW_CHARS ? "..." : "";
  const errorTag = message.isError ? ", error" : "";
  const summary =
    `[compacted tool_result ${message.toolName}${target}: ${lineCount} lines, ${fullText.length} chars${errorTag}]\n` +
    `Preview: ${compactPreview}${suffix}\n` +
    `Re-run the tool on this target for full output.`;
  // Never "fold" into something larger than the original.
  if (summary.length >= fullText.length) return message;

  return {
    ...message,
    content: [{ type: "text", text: summary }, ...nonTextBlocks],
    details: undefined,
  };
}

/**
 * Pure cache-stable context compaction for Pi agent transcripts with monotonic
 * watermarking.
 *
 * When `minCompactedUpToIndex` is set, all `toolResult` messages at
 * `index < minCompactedUpToIndex` are always folded first so subsequent turns
 * keep a byte-identical compacted prefix. Only when estimated tokens after
 * folding that prefix still exceed `contextWindow * thresholdRatio` does the
 * watermark advance to the current `keepFromIndex` in a single batch.
 */
export function compactPiContextWithWatermark(
  messages: readonly AgentMessage[],
  opts: CompactPiContextOptions,
): CompactPiContextResult {
  const rawMin = opts.minCompactedUpToIndex;
  const minCompactedUpToIndex =
    typeof rawMin === "number" && Number.isFinite(rawMin) && rawMin > 0
      ? Math.min(messages.length, Math.floor(rawMin))
      : 0;

  const noOpResult = (outMessages: AgentMessage[]): CompactPiContextResult => ({
    messages: outMessages,
    compactedUpToIndex: minCompactedUpToIndex,
    foldedCount: 0,
    foldedToolCallIds: [],
    estimatedSavedTokens: 0,
  });

  const contextWindow = opts.contextWindow;
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) {
    return noOpResult([...messages]);
  }
  const thresholdRatio =
    opts.thresholdRatio ?? DEFAULT_COMPACTION_THRESHOLD_RATIO;
  const keepRecentTurns = Math.max(
    0,
    Math.floor(opts.keepRecentTurns ?? DEFAULT_COMPACTION_KEEP_RECENT_TURNS),
  );
  const minFoldChars = Math.max(
    0,
    Math.floor(opts.minFoldChars ?? DEFAULT_COMPACTION_MIN_FOLD_CHARS),
  );

  const ratioThreshold = Math.max(
    1,
    Math.floor(contextWindow * thresholdRatio),
  );
  const outputReserve =
    typeof opts.outputReserve === "number" &&
    Number.isFinite(opts.outputReserve) &&
    opts.outputReserve > 0
      ? Math.floor(opts.outputReserve)
      : 0;
  const safetyMargin =
    typeof opts.safetyMargin === "number" &&
    Number.isFinite(opts.safetyMargin) &&
    opts.safetyMargin > 0
      ? Math.floor(opts.safetyMargin)
      : 0;
  const safetyCeiling =
    outputReserve > 0 || safetyMargin > 0
      ? Math.max(1, Math.floor(contextWindow - outputReserve - safetyMargin))
      : ratioThreshold;
  const maxTokensThreshold = opts.maxTokensThreshold;
  const boundedRatio = Math.min(ratioThreshold, safetyCeiling);
  const discretionaryThreshold =
    typeof maxTokensThreshold === "number" &&
    Number.isFinite(maxTokensThreshold) &&
    maxTokensThreshold > 0
      ? Math.min(boundedRatio, Math.floor(maxTokensThreshold))
      : boundedRatio;

  const observedPromptTokens =
    typeof opts.observedPromptTokens === "number" &&
    Number.isFinite(opts.observedPromptTokens) &&
    opts.observedPromptTokens > 0
      ? opts.observedPromptTokens
      : undefined;

  if (minCompactedUpToIndex === 0) {
    const currentTokens =
      observedPromptTokens ?? estimatePiContextTokens(messages);
    if (currentTokens <= discretionaryThreshold) {
      return noOpResult([...messages]);
    }
  }

  const assistantIndices: number[] = [];
  // Associate each toolResult with the matching ToolCall from its preceding
  // assistant turn(s) so a later turn reusing the same toolCall.id never
  // mutates an earlier compacted summary and breaks prefix cache stability.
  const precedingToolCallsById = new Map<string, ToolCall>();
  const toolCallForResultIndex = new Map<number, ToolCall>();
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg) continue;
    if (msg.role === "assistant") {
      assistantIndices.push(i);
      for (const block of msg.content) {
        if (block.type === "toolCall") {
          precedingToolCallsById.set(block.id, block);
        }
      }
    } else if (msg.role === "toolResult") {
      const call = precedingToolCallsById.get(msg.toolCallId);
      if (call) {
        toolCallForResultIndex.set(i, call);
      }
    }
  }

  const foldUpTo = (
    input: readonly AgentMessage[],
    upToIndex: number,
  ): AgentMessage[] =>
    input.map((msg, index) => {
      if (index >= upToIndex || msg.role !== "toolResult") {
        return msg;
      }
      return foldToolResultMessage(
        msg,
        toolCallForResultIndex.get(index),
        minFoldChars,
      );
    });

  const prefixCompacted =
    minCompactedUpToIndex > 0
      ? foldUpTo(messages, minCompactedUpToIndex)
      : [...messages];

  const currentTokens =
    observedPromptTokens ?? estimatePiContextTokens(prefixCompacted);
  const mandatory = currentTokens > safetyCeiling;
  if (!mandatory && currentTokens <= discretionaryThreshold) {
    return noOpResult(prefixCompacted);
  }

  if (assistantIndices.length <= keepRecentTurns) {
    return noOpResult(prefixCompacted);
  }

  const keepFromIndex =
    keepRecentTurns === 0
      ? messages.length
      : (assistantIndices[assistantIndices.length - keepRecentTurns] ??
        messages.length);
  const nextWatermark = Math.max(minCompactedUpToIndex, keepFromIndex);
  if (nextWatermark <= minCompactedUpToIndex) {
    return noOpResult(prefixCompacted);
  }

  const foldedToolCallIds: string[] = [];
  let foldedCount = 0;
  let firstFoldedIndex = -1;
  const candidateMessages = prefixCompacted.map((msg, index) => {
    if (
      index < minCompactedUpToIndex ||
      index >= nextWatermark ||
      msg.role !== "toolResult"
    ) {
      return msg;
    }
    const folded = foldToolResultMessage(
      msg,
      toolCallForResultIndex.get(index),
      minFoldChars,
    );
    if (folded !== msg) {
      foldedCount += 1;
      if (firstFoldedIndex === -1) {
        firstFoldedIndex = index;
      }
      if (msg.toolCallId) {
        foldedToolCallIds.push(msg.toolCallId);
      }
    }
    return folded;
  });

  // Never advance watermark or claim a compaction when nothing was actually folded.
  if (foldedCount === 0) {
    return noOpResult(prefixCompacted);
  }

  const estimatedBefore = estimatePiContextTokens(prefixCompacted);
  const estimatedAfter = estimatePiContextTokens(candidateMessages);
  const estimatedSavedTokens = Math.max(0, estimatedBefore - estimatedAfter);

  // Discretionary break-even hysteresis: when well below mandatory
  // context-window protection and an active prefix cache is observed, skip
  // folding tiny increments whose cache-bust rewrite cost exceeds the cached
  // read savings over the remaining turns.
  const cachedPrefixTokens =
    typeof opts.cachedPrefixTokens === "number" &&
    Number.isFinite(opts.cachedPrefixTokens) &&
    opts.cachedPrefixTokens > 0
      ? opts.cachedPrefixTokens
      : 0;
  const remainingTurns =
    typeof opts.remainingTurns === "number" &&
    Number.isFinite(opts.remainingTurns)
      ? Math.max(1, Math.floor(opts.remainingTurns))
      : undefined;
  if (
    !mandatory &&
    cachedPrefixTokens > 0 &&
    remainingTurns !== undefined &&
    firstFoldedIndex >= 0
  ) {
    const cachedMessageCount =
      typeof opts.cachedMessageCount === "number" &&
      Number.isFinite(opts.cachedMessageCount) &&
      opts.cachedMessageCount > 0
        ? Math.min(
            candidateMessages.length,
            Math.floor(opts.cachedMessageCount),
          )
        : candidateMessages.length;
    if (firstFoldedIndex < cachedMessageCount) {
      const survivingAfterFold = estimatePiContextTokens(
        candidateMessages.slice(firstFoldedIndex, cachedMessageCount),
      );
      const invalidatedCachedTokens = Math.min(
        cachedPrefixTokens,
        survivingAfterFold,
      );
      const cacheReadRatio =
        typeof opts.cacheReadCostRatio === "number" &&
        Number.isFinite(opts.cacheReadCostRatio) &&
        opts.cacheReadCostRatio >= 0 &&
        opts.cacheReadCostRatio <= 1
          ? opts.cacheReadCostRatio
          : DEFAULT_COMPACTION_CACHE_READ_COST_RATIO;
      const cacheWriteRatio =
        typeof opts.cacheWriteCostRatio === "number" &&
        Number.isFinite(opts.cacheWriteCostRatio) &&
        opts.cacheWriteCostRatio >= cacheReadRatio
          ? opts.cacheWriteCostRatio
          : DEFAULT_COMPACTION_CACHE_WRITE_COST_RATIO;
      const expectedSavings =
        remainingTurns * cacheReadRatio * estimatedSavedTokens;
      const bustCost =
        (cacheWriteRatio - cacheReadRatio) * invalidatedCachedTokens;
      if (expectedSavings < bustCost) {
        return noOpResult(prefixCompacted);
      }
    }
  }

  return {
    messages: candidateMessages,
    compactedUpToIndex: nextWatermark,
    foldedCount,
    foldedToolCallIds,
    estimatedSavedTokens,
  };
}

/**
 * Pure context compaction for Pi agent transcripts.
 *
 * When estimated context tokens exceed the effective compaction threshold
 * (`contextWindow * thresholdRatio`, default 0.65, bounded by
 * `maxTokensThreshold` and the context-window safety ceiling), folds stale
 * `toolResult` messages older than the most recent `keepRecentTurns` turns
 * (default 2) into compact summaries while strictly preserving all `system`
 * messages, all `user` messages (including the initial prompt / inline diff),
 * all `assistant` messages, and everything in the last `keepRecentTurns` turns
 * verbatim.
 */
export function compactPiContext(
  messages: readonly AgentMessage[],
  opts: CompactPiContextOptions,
): AgentMessage[] {
  return compactPiContextWithWatermark(messages, opts).messages;
}

function expandHomePath(filePath: string): string {
  if (filePath === "~") return homedir();
  if (filePath.startsWith("~/") || filePath.startsWith("~\\")) {
    return join(homedir(), filePath.slice(2));
  }
  return filePath;
}

export function createPiAuthContext(
  ctxEnv?: Record<string, string>,
): AuthContext {
  return {
    env: (name) => Promise.resolve(lookupEnvValue(name, ctxEnv)),
    fileExists: (filePath) =>
      Promise.resolve(existsSync(expandHomePath(filePath))),
  };
}

function createDefaultStreamFn(
  candidates: readonly ResolvedPiModel[],
  ctxEnv: Record<string, string>,
): StreamFn {
  const models = builtinModels({ authContext: createPiAuthContext(ctxEnv) });
  const customByProvider = new Map<
    string,
    {
      provider: NonNullable<ResolvedPiModel["customProvider"]>;
      list: Model<Api>[];
    }
  >();
  for (const candidate of candidates) {
    if (!candidate.customProvider) continue;
    const cp = candidate.customProvider;
    const entry = customByProvider.get(cp.name) ?? { provider: cp, list: [] };
    if (!entry.list.some((m) => m.id === candidate.model.id)) {
      entry.list.push(candidate.model);
    }
    customByProvider.set(cp.name, entry);
  }
  for (const { provider: cp, list } of customByProvider.values()) {
    models.setProvider(
      createProvider({
        id: cp.name,
        name: cp.label ?? cp.name,
        baseUrl: cp.baseUrl,
        auth: {
          apiKey: envApiKeyAuth(cp.label ?? cp.name, [cp.apiKeyEnv]),
        },
        models: list,
        api: openAICompletionsApi(),
      }),
    );
  }
  return (model, context, streamOptions) =>
    models.streamSimple(model, context, {
      ...streamOptions,
      env: { ...ctxEnv, ...streamOptions?.env },
    });
}

function serializeBounded(
  value: unknown,
  secrets: readonly string[],
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string") {
    return redactSecrets(value, secrets).slice(0, MAX_TRACE_PAYLOAD_CHARS);
  }
  try {
    return redactSecrets(JSON.stringify(value), secrets).slice(
      0,
      MAX_TRACE_PAYLOAD_CHARS,
    );
  } catch {
    return "[unserializable payload]";
  }
}

function extractToolResultText(
  result: unknown,
  secrets: readonly string[],
): string | undefined {
  if (result === undefined) return undefined;
  if (typeof result === "string") {
    return redactSecrets(result, secrets).slice(0, MAX_TRACE_PAYLOAD_CHARS);
  }
  if (typeof result === "object" && result !== null && "content" in result) {
    const content = (result as { content?: unknown }).content;
    if (Array.isArray(content)) {
      const parts: string[] = [];
      for (const block of content) {
        if (
          typeof block === "object" &&
          block !== null &&
          "type" in block &&
          (block as { type?: unknown }).type === "text" &&
          "text" in block &&
          typeof (block as { text?: unknown }).text === "string"
        ) {
          parts.push((block as { text: string }).text);
        }
      }
      if (parts.length > 0) {
        return redactSecrets(parts.join("\n"), secrets).slice(
          0,
          MAX_TRACE_PAYLOAD_CHARS,
        );
      }
    }
  }
  return serializeBounded(result, secrets);
}

function createStreamingRedactor(secrets: readonly string[]): {
  push(chunk: string): string;
  flush(): string;
} {
  const active = secrets
    .filter((s) => s.length >= MIN_SECRET_LENGTH)
    .sort((a, b) => b.length - a.length);
  const maxLen = active[0]?.length ?? 0;
  const tailKeep = maxLen > 1 ? maxLen - 1 : 0;
  let pending = "";

  return {
    push(chunk: string): string {
      if (!chunk) return "";
      if (tailKeep === 0) return chunk;
      pending += chunk;
      if (pending.length <= tailKeep) {
        return "";
      }
      pending = redactSecrets(pending, active);
      if (pending.length <= tailKeep) {
        return "";
      }
      const emitLen = pending.length - tailKeep;
      const safe = pending.slice(0, emitLen);
      pending = pending.slice(emitLen);
      return safe;
    },
    flush(): string {
      if (!pending) return "";
      const final = redactSecrets(pending, active);
      pending = "";
      return final;
    },
  };
}

function extractAssistantText(message: AssistantMessage): string {
  const parts: string[] = [];
  for (const block of message.content) {
    if (block.type === "text") {
      parts.push(block.text);
    }
  }
  return parts.join("");
}

/**
 * True iff `text` (optionally wrapped in a ```json / ``` fence) parses as a
 * non-null, non-array JSON object.
 */
export function isCompleteJsonObjectText(text: string): boolean {
  let body = text.trim();
  if (!body) return false;
  const fenced = /^```(?:json)?[ \t]*\r?\n?([\s\S]*?)\r?\n?```$/i.exec(body);
  if (fenced) body = (fenced[1] ?? "").trim();
  if (!body.startsWith("{")) return false;
  try {
    const parsed: unknown = JSON.parse(body);
    return (
      typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    );
  } catch {
    return false;
  }
}

const THINKING_LEVEL_ORDER: readonly ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

/**
 * Compute the thinking level for a bounded length-recovery turn. Never raises
 * reasoning above `baseLevel`, and lowers `medium`/`high`/`xhigh`/`max` down to
 * at most `"low"` (walking downward through supported levels so models lacking
 * `"low"` fall down to `"minimal"` or `"off"` instead of clamping upward).
 */
export function lengthRecoveryThinkingLevel(
  model: Model<Api>,
  baseLevel: ThinkingLevel,
): ThinkingLevel {
  const baseIdx = THINKING_LEVEL_ORDER.indexOf(baseLevel);
  const lowIdx = THINKING_LEVEL_ORDER.indexOf("low");
  if (baseIdx !== -1 && baseIdx <= lowIdx) return baseLevel;
  const supported = getSupportedThinkingLevels(model);
  for (let i = lowIdx; i >= 0; i--) {
    const candidate = THINKING_LEVEL_ORDER[i];
    if (candidate && supported.includes(candidate)) {
      return candidate;
    }
  }
  const upperIdx = baseIdx === -1 ? THINKING_LEVEL_ORDER.length - 1 : baseIdx;
  for (let i = lowIdx + 1; i <= upperIdx; i++) {
    const candidate = THINKING_LEVEL_ORDER[i];
    if (candidate && supported.includes(candidate)) {
      return candidate;
    }
  }
  return baseLevel;
}

function supportsOffThinking(model: Model<Api>): boolean {
  // Gemini 2.5 Pro is thinking-only on Google Generative AI and Vertex: pi-ai
  // serializes "off" as thinkingBudget=0, which Google rejects (floor is 128,
  // matching "minimal").
  if (
    (model.api === "google-generative-ai" || model.api === "google-vertex") &&
    model.id.toLowerCase().includes("2.5-pro")
  ) {
    return false;
  }
  return true;
}

function getGeminiMajorVersion(id: string): number | undefined {
  const match = /gemini(?:-live)?-(\d+)/.exec(id.toLowerCase());
  if (!match?.[1]) return undefined;
  const major = Number.parseInt(match[1], 10);
  return Number.isFinite(major) ? major : undefined;
}

/**
 * Mirror `@earendil-works/pi-ai`'s Google wire-format split: explicit
 * `compat.thinkingConfig` takes precedence (`"level"` vs `"budget"`), falling
 * back to the model ID heuristic (Gemini 3+, Gemini 4+, Gemma 4, and
 * flash-latest aliases use discrete `thinkingLevel`; all other Google
 * reasoning models use token-based `thinkingBudget`).
 */
function usesGoogleThinkingLevel(model: Model<Api>): boolean {
  if (model.api === "google-generative-ai" || model.api === "google-vertex") {
    const format = (
      model as Model<"google-generative-ai"> | Model<"google-vertex">
    ).compat?.thinkingConfig;
    if (format !== undefined) {
      return format === "level";
    }
  }
  const id = model.id.toLowerCase();
  return (
    /gemini-3(?:\.\d+)?-(?:pro|flash)/.test(id) ||
    (getGeminiMajorVersion(id) ?? 0) >= 4 ||
    id === "gemini-flash-latest" ||
    id === "gemini-flash-lite-latest" ||
    /gemma-?4/.test(id)
  );
}

function isKnownGemini25BudgetModelId(id: string): boolean {
  const lower = id.toLowerCase();
  return (
    lower.includes("2.5-pro") ||
    lower.includes("2.5-flash-lite") ||
    lower.includes("2.5-flash")
  );
}

/**
 * Google reasoning models that serialize `thinkingBudget` on the wire but have
 * no built-in per-level table in `pi-ai`'s `getGoogleBudget`, which otherwise
 * emits `thinkingBudget: -1` (unbounded dynamic thinking) whenever
 * `customBudgets[level]` is omitted.
 */
function isDynamicGoogleBudgetModel(model: Model<Api> | undefined): boolean {
  if (!model || !model.reasoning) return false;
  if (model.api !== "google-generative-ai" && model.api !== "google-vertex") {
    return false;
  }
  return (
    !usesGoogleThinkingLevel(model) && !isKnownGemini25BudgetModelId(model.id)
  );
}

/**
 * Gemini 2.5 models routed through OpenRouter (`compat.thinkingFormat ===
 * "openrouter"`), where `pi-ai` emits `reasoning: { effort }` and ignores
 * `thinkingBudgets` even though OpenRouter accepts `reasoning: { max_tokens }`
 * to cap Gemini 2.5's `thinkingBudget`.
 */
function isOpenRouterGemini25BudgetModel(
  model: Model<Api> | undefined,
): boolean {
  if (!model || !model.reasoning || model.api !== "openai-completions") {
    return false;
  }
  const compat = (model as Model<"openai-completions">).compat;
  const isOpenRouter =
    compat?.thinkingFormat === "openrouter" ||
    model.provider === "openrouter" ||
    (typeof model.baseUrl === "string" &&
      model.baseUrl.toLowerCase().includes("openrouter.ai"));
  return isOpenRouter && /(?:^|\/)gemini-2\.5-(?:pro|flash)/i.test(model.id);
}

function isBedrockAdaptiveThinkingModel(model: Model<Api>): boolean {
  const values = model.name ? [model.id, model.name] : [model.id];
  const candidates = values.flatMap((value) => {
    const lower = value.toLowerCase();
    return [lower, lower.replace(/[\s_.:]+/g, "-")];
  });
  return candidates.some(
    (s) =>
      s.includes("opus-4-6") ||
      s.includes("opus-4-7") ||
      s.includes("opus-4-8") ||
      s.includes("opus-5") ||
      s.includes("sonnet-4-6") ||
      s.includes("sonnet-5") ||
      s.includes("haiku-5") ||
      s.includes("fable-5"),
  );
}

function usesTokenBudgetThinking(model: Model<Api>): boolean {
  if (!model.reasoning) return false;
  if (model.api === "anthropic-messages") {
    return (
      (model as Model<"anthropic-messages">).compat?.forceAdaptiveThinking !==
      true
    );
  }
  if (model.api === "bedrock-converse-stream") {
    return !isBedrockAdaptiveThinkingModel(model);
  }
  if (model.api === "google-generative-ai" || model.api === "google-vertex") {
    return !usesGoogleThinkingLevel(model);
  }
  if (isOpenRouterGemini25BudgetModel(model)) {
    return true;
  }
  if (model.api === "openai-completions") {
    return Boolean(
      (model as Model<"openai-completions">).compat?.thinkingTokenBudgetField,
    );
  }
  return false;
}

function effectiveTokenBudgetForLevel(
  model: Model<Api>,
  level: ThinkingLevel,
  thinkingBudgets?: ThinkingBudgets,
): number | undefined {
  if (level === "off" || !usesTokenBudgetThinking(model)) return undefined;
  const native = nativeThinkingBudgetsForModel(model);
  const key = level === "xhigh" || level === "max" ? "high" : level;
  return thinkingBudgets?.[key] ?? native[key];
}

function rawThinkingLimitStepDown(
  model: Model<Api>,
  supported: readonly ThinkingLevel[],
  current: ThinkingLevel,
): ThinkingLevel | undefined {
  const currentIdx = THINKING_LEVEL_ORDER.indexOf(current);
  const first = lengthRecoveryThinkingLevel(model, current);
  const firstIdx = THINKING_LEVEL_ORDER.indexOf(first);
  if (
    firstIdx !== -1 &&
    (currentIdx === -1 || firstIdx < currentIdx) &&
    supported.includes(first)
  ) {
    return first;
  }
  for (let i = 0; i < THINKING_LEVEL_ORDER.length; i++) {
    if (currentIdx !== -1 && i >= currentIdx) break;
    const candidate = THINKING_LEVEL_ORDER[i];
    if (candidate && supported.includes(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Next reasoning level to retry with after a client-side thinking-limit abort,
 * on the same model. First drops to at most `"low"` (like length recovery),
 * then to the lowest supported level (respecting thinking-only models whose
 * floor is `"minimal"`). When `thinkingBudgets` is provided on a token-budget
 * model, skips lower levels that serialize to the exact same token budget as
 * `current` so tight guards never repeat identical paid requests. Returns
 * `undefined` when no strictly lower effective level exists, so the caller
 * surfaces the limit instead of switching to a cold fallback model.
 */
export function thinkingLimitStepDownLevel(
  model: Model<Api>,
  current: ThinkingLevel,
  thinkingBudgets?: ThinkingBudgets,
): ThinkingLevel | undefined {
  const allowOff = supportsOffThinking(model);
  const supported = getSupportedThinkingLevels(model).filter(
    (level) => allowOff || level !== "off",
  );
  const currentBudget = effectiveTokenBudgetForLevel(
    model,
    current,
    thinkingBudgets,
  );
  let candidate = rawThinkingLimitStepDown(model, supported, current);
  while (candidate !== undefined) {
    if (currentBudget === undefined) return candidate;
    const nextBudget = effectiveTokenBudgetForLevel(
      model,
      candidate,
      thinkingBudgets,
    );
    if (nextBudget === undefined || nextBudget < currentBudget) {
      return candidate;
    }
    candidate = rawThinkingLimitStepDown(model, supported, candidate);
  }
  return undefined;
}

type NativeThinkingBudgets = {
  readonly minimal: number;
  readonly low: number;
  readonly medium: number;
  readonly high: number;
};

const OPENROUTER_EFFORT_RATIOS: Readonly<
  Record<keyof NativeThinkingBudgets, number>
> = {
  minimal: 0.1,
  low: 0.2,
  medium: 0.5,
  high: 0.8,
};

function gemini25ThinkingBounds(model: Model<Api>): {
  readonly min: number;
  readonly max: number;
} {
  const id = model.id.toLowerCase();
  if (id.includes("2.5-pro")) {
    return { min: 128, max: 32768 };
  }
  if (id.includes("2.5-flash-lite")) {
    return { min: 512, max: 24576 };
  }
  return { min: 128, max: 24576 };
}

function openRouterGemini25EffortBudgets(
  model: Model<Api>,
  maxTokensOverride?: number,
): NativeThinkingBudgets {
  const bounds = gemini25ThinkingBounds(model);
  const rawMaxTokens =
    maxTokensOverride !== undefined &&
    Number.isFinite(maxTokensOverride) &&
    maxTokensOverride > 0
      ? maxTokensOverride
      : Number.isFinite(model.maxTokens) && model.maxTokens > 0
        ? model.maxTokens
        : 65536;
  const clamp = (ratio: number): number =>
    Math.min(
      bounds.max,
      Math.max(bounds.min, Math.floor(rawMaxTokens * ratio)),
    );
  return {
    minimal: clamp(OPENROUTER_EFFORT_RATIOS.minimal),
    low: clamp(OPENROUTER_EFFORT_RATIOS.low),
    medium: clamp(OPENROUTER_EFFORT_RATIOS.medium),
    high: clamp(OPENROUTER_EFFORT_RATIOS.high),
  };
}

function minThinkingBudgetForModel(model?: Model<Api>): number {
  if (model && isOpenRouterGemini25BudgetModel(model)) {
    return gemini25ThinkingBounds(model).min;
  }
  return nativeThinkingBudgetsForModel(model).minimal;
}

function nativeThinkingBudgetsForModel(
  model?: Model<Api>,
): NativeThinkingBudgets {
  if (model && isOpenRouterGemini25BudgetModel(model)) {
    return openRouterGemini25EffortBudgets(model);
  }
  if (
    model &&
    (model.api === "google-generative-ai" || model.api === "google-vertex")
  ) {
    const id = model.id.toLowerCase();
    if (id.includes("2.5-pro")) {
      return { minimal: 128, low: 2048, medium: 8192, high: 32768 };
    }
    if (id.includes("2.5-flash-lite")) {
      return { minimal: 512, low: 2048, medium: 8192, high: 24576 };
    }
    if (id.includes("2.5-flash")) {
      return { minimal: 128, low: 2048, medium: 8192, high: 24576 };
    }
    if (isDynamicGoogleBudgetModel(model)) {
      return { minimal: 128, low: 2048, medium: 8192, high: 32768 };
    }
  }
  return PI_AI_DEFAULT_THINKING_BUDGETS;
}

/**
 * Provider-native thinking budgets aligned with the client-side thinking char
 * guard, so token-budget providers (Anthropic budget thinking, Gemini 2.5,
 * dynamic-budget Google models, OpenRouter Gemini 2.5,
 * Bedrock, budget-style OpenAI-compatible APIs) stop thinking on their own
 * before the guard has to abort a paid stream. Only levels whose native default
 * for `model` would exceed the guard are capped (except dynamic-default Google
 * models where omitting a level sends `thinkingBudget: -1` unbounded, so all
 * levels are explicitly bounded), preserving higher per-model defaults (such as
 * Gemini 2.5 Pro's 32,768 high budget) when the guard is generous.
 * Effort-based providers ignore budgets. Returns `undefined` when the guard is
 * disabled or already above every native level for `model`.
 */
export function thinkingBudgetsForCharLimit(
  maxTurnThinkingChars: number,
  model?: Model<Api>,
): ThinkingBudgets | undefined {
  if (!Number.isFinite(maxTurnThinkingChars) || maxTurnThinkingChars <= 0) {
    return undefined;
  }
  const native = nativeThinkingBudgetsForModel(model);
  const minFloor = minThinkingBudgetForModel(model);
  const cap = Math.max(
    minFloor,
    Math.floor(maxTurnThinkingChars / THINKING_CHARS_PER_TOKEN),
  );
  if (isDynamicGoogleBudgetModel(model)) {
    if (cap >= native.high) {
      return undefined;
    }
    return {
      minimal: Math.min(native.minimal, cap),
      low: Math.min(native.low, cap),
      medium: Math.min(native.medium, cap),
      high: Math.min(native.high, cap),
    };
  }
  const budgets: ThinkingBudgets = {};
  if (native.high > cap) budgets.high = cap;
  if (native.medium > cap) budgets.medium = cap;
  if (native.low > cap) budgets.low = cap;
  if (native.minimal > cap) budgets.minimal = cap;
  return Object.keys(budgets).length > 0 ? budgets : undefined;
}

/**
 * Thinking level for Stage 2 hard wrap-up turns or when an explicit wrap-up
 * override is configured. Stage 1 cache-safe wrap-up preserves the session's
 * base thinking level when `override` is unset so provider KV cache prefixes
 * stay intact; Stage 2 hard wrap-up lowers `medium`/`high`/`xhigh`/`max` to at
 * most `"low"` via {@link lengthRecoveryThinkingLevel} (walking downward on
 * models lacking `"low"`; `off`/`minimal`/`low` stay untouched when supported).
 * The result is always clamped to a level the model supports. An explicit
 * `override` is honored via `clampThinkingLevel`.
 */
export function wrapUpThinkingLevel(
  model: Model<Api>,
  level: ThinkingLevel,
  override?: ReasoningEffort,
): ThinkingLevel {
  if (override !== undefined) return clampThinkingLevel(model, override);
  // `lengthRecoveryThinkingLevel` returns `off`/`minimal`/`low` untouched, so
  // clamp the result: a model lacking `"off"` (reasoning unset) must get its
  // lowest supported level instead of an unsupported one.
  return clampThinkingLevel(model, lengthRecoveryThinkingLevel(model, level));
}

/**
 * Custom OpenAI-compatible provider models (`provider\0baseUrl\0modelId`)
 * observed rejecting `prompt_cache_key`. Process-wide so later runs skip the
 * failing first attempt.
 */
const promptCacheKeyRejectedModels = new Set<string>();

function promptCacheKeyMemoKey(model: Model<Api>): string {
  return `${model.provider}\0${model.baseUrl}\0${model.id}`;
}

/** Reset the process-wide `prompt_cache_key` rejection memo (tests only). */
export function clearPiPromptCacheKeyMemo(): void {
  promptCacheKeyRejectedModels.clear();
}

function turnBudgetNotice(
  turnCount: number,
  maxTurns: number,
  remainingToolTurns: number,
): string | undefined {
  if (remainingToolTurns === 2) {
    return `\n\n[turn budget: turn ${turnCount}/${maxTurns} (1 clean tool turn left before final response); batch remaining essential checks next with read_files or parallel calls, then finalize cleanly]`;
  }
  if (remainingToolTurns === 1) {
    return `\n\n[turn budget: turn ${turnCount}/${maxTurns}; emit your final response next without calling tools (another tool call forces wrap-up and marks coverage degraded; only run one more tool call if essential evidence is still missing)]`;
  }
  if (remainingToolTurns === 0) {
    return `\n\n[turn budget: turn ${turnCount}/${maxTurns} (final tool batch completed); emit your final response next without calling more tools]`;
  }
  return undefined;
}

function makeSyntheticErrorMessage(
  model: Model<Api>,
  errorMessage: string,
  stopReason: "error" | "aborted",
): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    errorMessage,
    timestamp: Date.now(),
  };
}

const HARD_PERMANENT_TURN_ERROR_RE =
  /(?<![a-z0-9_-])(?:401|402|403|404)(?![a-z0-9_-])|\b(?:insufficient_quota|billing|payment.?required|invalid_api_key|unauthorized|forbidden|permission.?denied|model.?not.?found|not_found)\b/i;

const QUOTA_EXCEEDED_RE = /\bquota_exceeded\b/i;

const TRANSIENT_TURN_ERROR_RE =
  /(?<![a-z0-9_-])(?:429|502|503|504)(?![a-z0-9_-])|\b(?:unavailable|service.?unavailable|overloaded|resource.?exhausted|bad.?gateway|gateway.?timeout|rate.?limit|econnreset|etimedout|socket hang up)\b|ServiceUnavailableError|Vertex_ai_betaException/i;

export function isRetryableTurnError(message: AssistantMessage): boolean {
  if (message.stopReason !== "error") return false;
  const errText = message.errorMessage ?? "";
  if (HARD_PERMANENT_TURN_ERROR_RE.test(errText)) {
    return false;
  }
  const kind = classifyHarnessError(errText);
  if (kind === "quota") {
    return false;
  }
  if (kind === "rate-limit") {
    return true;
  }
  if (QUOTA_EXCEEDED_RE.test(errText)) {
    return false;
  }
  if (isRetryableAssistantError(message)) return true;
  return TRANSIENT_TURN_ERROR_RE.test(errText);
}

function boundRetryAfterMs(delayMs: number): number | undefined {
  return Number.isFinite(delayMs)
    ? Math.min(MAX_PARSED_RETRY_AFTER_MS, Math.max(0, delayMs))
    : undefined;
}

export function parseRetryAfterMs(
  errorText: string,
  nowMs = Date.now(),
): number | undefined {
  const date =
    /\bretry[-_]after["']?\s*:\s*["']?((?:[a-z]{3},\s+)?\d{1,2}\s+[a-z]{3}\s+\d{4}\s+\d{2}:\d{2}:\d{2}\s+GMT)\b/i.exec(
      errorText,
    )?.[1];
  if (date !== undefined) {
    return boundRetryAfterMs(Date.parse(date) - nowMs);
  }
  const header =
    /\bretry[-_]after(?<ms>[-_]ms)?["']?\s*[:=]\s*["']?(?:(?<minutes>\d+(?:\.\d+)?)\s*m(?:in(?:ute)?s?)?(?:\s*(?<seconds>\d+(?:\.\d+)?)\s*s(?:ec(?:ond)?s?)?)?|(?<amount>\d+(?:\.\d+)?)(?:\s*(?<unit>ms|milliseconds?|s|sec(?:ond)?s?))?)(?![\w-]|\.[\w.]|[ \t]+[a-z]{3,9}[ \t]+\d{4}\b)/i.exec(
      errorText,
    )?.groups;
  if (header) {
    if (header["minutes"] !== undefined) {
      return boundRetryAfterMs(
        Number(header["minutes"]) * 60_000 +
          Number(header["seconds"] ?? 0) * 1_000,
      );
    }
    const unit = header["unit"]?.toLowerCase();
    const scale = header["ms"] || unit?.startsWith("m") ? 1 : 1_000;
    return boundRetryAfterMs(Number(header["amount"]) * scale);
  }
  const relative =
    /\b(?:retry\s+(?:after|in)|try\s+again\s+in)\s+(?:(?<minutes>\d+(?:\.\d+)?)\s*m(?:in(?:ute)?s?)?(?:\s*(?<seconds>\d+(?:\.\d+)?)\s*s(?:ec(?:ond)?s?)?)?|(?<amount>\d+(?:\.\d+)?)\s*(?<unit>ms|milliseconds?|s|seconds?))\b/i.exec(
      errorText,
    )?.groups;
  if (!relative) return undefined;
  if (relative["minutes"] !== undefined) {
    return boundRetryAfterMs(
      Number(relative["minutes"]) * 60_000 +
        Number(relative["seconds"] ?? 0) * 1_000,
    );
  }
  return boundRetryAfterMs(
    Number(relative["amount"]) *
      (relative["unit"]?.toLowerCase().startsWith("m") ? 1 : 1_000),
  );
}

export function computeRetryDelayMs(
  baseDelayMs: number,
  maxDelayMs: number,
  attempt: number,
  retryAfterMs?: number,
): number {
  const rawDelayMs = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
  const backoffMs =
    rawDelayMs > 0
      ? Math.min(
          maxDelayMs,
          Math.max(1, Math.round(rawDelayMs * (0.8 + Math.random() * 0.4))),
        )
      : 0;
  return retryAfterMs !== undefined && retryAfterMs > 0
    ? Math.max(backoffMs, retryAfterMs)
    : backoffMs;
}

function normalizeQuotaBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    const pathname = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${pathname}`;
  } catch {
    return trimmed.replace(/\/+$/, "").toLowerCase();
  }
}

/**
 * Quota isolation key for a resolved model candidate. Custom providers share a
 * quota bucket when they use the same `(baseUrl, apiKeyEnv)` pair; built-in
 * providers share a bucket within the same normalized provider identity.
 */
export function quotaScopeKey(resolved: ResolvedPiModel): string {
  if (resolved.customProvider) {
    return `custom:${normalizeQuotaBaseUrl(resolved.customProvider.baseUrl)}::${resolved.customProvider.apiKeyEnv}`;
  }
  return `builtin:${normalizeProviderId(resolved.model.provider)}`;
}

function isFallbackEligibleError(message: AssistantMessage): boolean {
  if (message.stopReason !== "error") return false;
  if (isRetryableTurnError(message)) return true;
  const errText = message.errorMessage ?? "";
  const kind = classifyHarnessError(errText);
  if (kind === "quota" || kind === "rate-limit") return true;
  return /(?<![a-z0-9_-])(?:401|402|403|404|429|5\d\d)(?![a-z0-9_-])|\b(?:unauthorized|forbidden|permission.?denied|invalid_api_key|model.?not.?found|not.?found|unavailable|overloaded|capacity|quota|billing|payment.?required|insufficient)\b/i.test(
    errText,
  );
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(!signal?.aborted);
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function buildUsageEvent(
  message: AssistantMessage,
  fallbackDurationMs: number,
): Extract<HarnessTraceEvent, { type: "usage" }> | undefined {
  const usage = message.usage;
  const inputTokens = Number.isFinite(usage?.input) ? usage.input : 0;
  const outputTokens = Number.isFinite(usage?.output) ? usage.output : 0;
  const cacheReadTokens = Number.isFinite(usage?.cacheRead)
    ? usage.cacheRead
    : 0;
  const cacheWriteTokens = Number.isFinite(usage?.cacheWrite)
    ? usage.cacheWrite
    : 0;
  const reasoningTokens =
    typeof usage?.reasoning === "number" && Number.isFinite(usage.reasoning)
      ? usage.reasoning
      : undefined;
  const computedTotal =
    inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
  const totalTokens =
    Number.isFinite(usage?.totalTokens) && usage.totalTokens > 0
      ? usage.totalTokens
      : computedTotal;
  const costTotal = usage?.cost?.total;
  const costUsd =
    typeof costTotal === "number" && Number.isFinite(costTotal) && costTotal > 0
      ? costTotal
      : undefined;

  const isFailedTurn =
    message.stopReason === "error" || message.stopReason === "aborted";
  if (isFailedTurn && totalTokens === 0 && costUsd === undefined) {
    return undefined;
  }

  const durationMs =
    typeof message.durationMs === "number" &&
    Number.isFinite(message.durationMs)
      ? Math.max(0, Math.round(message.durationMs))
      : Math.max(0, Math.round(fallbackDurationMs));

  return {
    type: "usage",
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    totalTokens,
    ...(costUsd !== undefined ? { costUsd } : {}),
    durationMs,
    turns: 1,
  };
}

function computeCacheHitPct(
  inputTokens: number,
  cacheReadTokens: number,
  cacheWriteTokens: number,
): number | undefined {
  const promptTokens = inputTokens + cacheReadTokens + cacheWriteTokens;
  if (promptTokens <= 0) return undefined;
  return Math.round((cacheReadTokens / promptTokens) * 1000) / 10;
}

const MAX_ANTHROPIC_CACHE_CONTROL_BLOCKS = 4;

function supportsAnthropicCacheControl(model: Model<Api>): boolean {
  if (model.api === "anthropic-messages") return true;
  if (model.api === "openai-completions") {
    return (
      (model as Model<"openai-completions">).compat?.cacheControlFormat ===
      "anthropic"
    );
  }
  return false;
}

function resolveSharedPrefixCacheControlMarker(
  model: Model<Api>,
  cacheRetention: CacheRetention,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  // Reuse any marker pi-ai already emitted on system/tools/messages so TTL
  // matches pi-ai's exact provider/compat decision.
  const inspectList = (items: unknown): Record<string, unknown> | undefined => {
    if (!Array.isArray(items)) return undefined;
    for (const item of items) {
      if (
        item &&
        typeof item === "object" &&
        "cache_control" in item &&
        item.cache_control &&
        typeof item.cache_control === "object"
      ) {
        return { ...(item.cache_control as Record<string, unknown>) };
      }
    }
    return undefined;
  };
  const fromSystem = inspectList(payload["system"]);
  if (fromSystem) return fromSystem;
  const fromTools = inspectList(payload["tools"]);
  if (fromTools) return fromTools;
  const messages = payload["messages"];
  if (Array.isArray(messages)) {
    for (const msg of messages) {
      if (msg && typeof msg === "object" && "content" in msg) {
        const fromContent = inspectList((msg as { content?: unknown }).content);
        if (fromContent) return fromContent;
      }
    }
  }
  const supportsLong =
    model.api === "anthropic-messages"
      ? ((model as Model<"anthropic-messages">).compat
          ?.supportsLongCacheRetention ?? true)
      : (model as Model<"openai-completions">).compat
          ?.supportsLongCacheRetention === true;
  if (cacheRetention === "long" && supportsLong) {
    return { type: "ephemeral", ttl: "1h" };
  }
  return { type: "ephemeral" };
}

function countAnthropicCacheControlBlocks(
  payload: Record<string, unknown>,
): number {
  let count = 0;
  const countBlocks = (items: unknown): void => {
    if (!Array.isArray(items)) return;
    for (const item of items) {
      if (
        item &&
        typeof item === "object" &&
        "cache_control" in item &&
        item.cache_control != null
      ) {
        count += 1;
      }
    }
  };
  countBlocks(payload["tools"]);
  countBlocks(payload["system"]);
  const messages = payload["messages"];
  if (Array.isArray(messages)) {
    for (const msg of messages) {
      if (msg && typeof msg === "object" && "content" in msg) {
        countBlocks((msg as { content?: unknown }).content);
      }
    }
  }
  return count;
}

/**
 * Split the first user message at `sharedPrefixLength` and attach an Anthropic
 * `cache_control` breakpoint to the shared PR prefix block while staying within
 * Anthropic's 4-breakpoint limit. No-op for non-Anthropic providers or when
 * `cacheRetention === "none"`.
 */
export function applySharedPrefixCacheControl(
  payload: unknown,
  model: Model<Api>,
  sharedPrefixLength: number,
  cacheRetention: CacheRetention,
): unknown {
  if (
    sharedPrefixLength <= 0 ||
    cacheRetention === "none" ||
    !supportsAnthropicCacheControl(model) ||
    !payload ||
    typeof payload !== "object"
  ) {
    return undefined;
  }
  const record = payload as Record<string, unknown>;
  const messages = record["messages"];
  if (!Array.isArray(messages) || messages.length === 0) {
    return undefined;
  }
  const firstUserIdx = messages.findIndex(
    (m) =>
      m !== null &&
      typeof m === "object" &&
      (m as { role?: unknown }).role === "user",
  );
  if (firstUserIdx < 0) return undefined;

  const firstUser = messages[firstUserIdx] as Record<string, unknown>;
  const existingCount = countAnthropicCacheControlBlocks(record);
  const marker = resolveSharedPrefixCacheControlMarker(
    model,
    cacheRetention,
    record,
  );

  let nextContent: unknown[] | undefined;
  if (typeof firstUser["content"] === "string") {
    const text = firstUser["content"];
    if (
      text.length <= sharedPrefixLength ||
      existingCount >= MAX_ANTHROPIC_CACHE_CONTROL_BLOCKS
    ) {
      return undefined;
    }
    nextContent = [
      {
        type: "text",
        text: text.slice(0, sharedPrefixLength),
        cache_control: marker,
      },
      {
        type: "text",
        text: text.slice(sharedPrefixLength),
      },
    ];
  } else if (
    Array.isArray(firstUser["content"]) &&
    firstUser["content"].length === 1
  ) {
    const only = firstUser["content"][0] as Record<string, unknown> | undefined;
    if (!only || only["type"] !== "text" || typeof only["text"] !== "string") {
      return undefined;
    }
    const text = only["text"];
    if (text.length <= sharedPrefixLength) {
      return undefined;
    }
    const hadCacheControl = only["cache_control"] != null;
    if (
      existingCount >= MAX_ANTHROPIC_CACHE_CONTROL_BLOCKS &&
      !hadCacheControl
    ) {
      return undefined;
    }
    const prefixText = text.slice(0, sharedPrefixLength);
    const tailText = text.slice(sharedPrefixLength);
    const keepTailCacheControl =
      hadCacheControl && existingCount < MAX_ANTHROPIC_CACHE_CONTROL_BLOCKS;
    const { cache_control: existingTailMarker, ...baseBlock } = only;
    nextContent = [
      {
        ...baseBlock,
        type: "text",
        text: prefixText,
        cache_control: marker,
      },
      {
        ...baseBlock,
        type: "text",
        text: tailText,
        ...(keepTailCacheControl ? { cache_control: existingTailMarker } : {}),
      },
    ];
  } else {
    return undefined;
  }

  const nextMessages = [...messages];
  nextMessages[firstUserIdx] = {
    ...firstUser,
    content: nextContent,
  };
  return {
    ...record,
    messages: nextMessages,
  };
}

/**
 * Align OpenRouter Gemini 2.5 payloads with Loupe's active token thinking
 * budget when `thinkingBudgets` caps the current level. OpenRouter accepts
 * `reasoning.max_tokens` (mutually exclusive with `reasoning.effort`) and
 * forwards it to Gemini's `thinkingBudget`, preventing `effort: "high"` from
 * allocating 80% of `max_tokens` and tripping Loupe's client-side turn guard.
 * No-op for non-OpenRouter models, Gemini 3+/4+, or when the guard does not
 * cap the active level.
 */
export function applyOpenRouterThinkingBudgetPayload(
  payload: unknown,
  model: Model<Api>,
  reasoningLevel: ThinkingLevel,
  thinkingBudgets: ThinkingBudgets | undefined,
): unknown {
  if (
    reasoningLevel === "off" ||
    !thinkingBudgets ||
    !isOpenRouterGemini25BudgetModel(model) ||
    !payload ||
    typeof payload !== "object"
  ) {
    return undefined;
  }
  const key =
    reasoningLevel === "xhigh" || reasoningLevel === "max"
      ? "high"
      : reasoningLevel;
  const cappedBudget = thinkingBudgets[key];
  if (cappedBudget === undefined || !Number.isFinite(cappedBudget)) {
    return undefined;
  }
  const record = payload as Record<string, unknown>;
  const existingReasoning = record["reasoning"];
  if (!existingReasoning || typeof existingReasoning !== "object") {
    return undefined;
  }
  const existingRecord = existingReasoning as Record<string, unknown>;
  if (typeof existingRecord["effort"] !== "string") {
    return undefined;
  }
  const bounds = gemini25ThinkingBounds(model);
  const maxTokensVal = record["max_tokens"] ?? record["max_completion_tokens"];
  const effectiveMaxTokens =
    typeof maxTokensVal === "number" &&
    Number.isFinite(maxTokensVal) &&
    maxTokensVal > 0
      ? maxTokensVal
      : undefined;
  const effortBudgets = openRouterGemini25EffortBudgets(
    model,
    effectiveMaxTokens,
  );
  let budget = Math.max(bounds.min, Math.floor(cappedBudget));
  if (effortBudgets[key] <= budget) {
    return undefined;
  }
  if (effectiveMaxTokens !== undefined) {
    const answerFloor = Math.floor(effectiveMaxTokens) - 1024;
    if (answerFloor < bounds.min) {
      return undefined;
    }
    budget = Math.min(budget, answerFloor);
  }
  const { effort: _effort, ...restReasoning } = existingRecord;
  return {
    ...record,
    reasoning: {
      ...restReasoning,
      max_tokens: budget,
    },
  };
}

function applyPiCacheKeyCompat(
  resolved: ResolvedPiModel,
  hasCacheKey: boolean,
): ResolvedPiModel {
  if (resolved.model.api !== "openai-completions" || !resolved.customProvider) {
    return resolved;
  }
  const openaiModel = resolved.model as Model<"openai-completions">;
  if (openaiModel.compat?.promptCacheKeyMode !== undefined) {
    return resolved;
  }
  const memoRejected = promptCacheKeyRejectedModels.has(
    promptCacheKeyMemoKey(openaiModel),
  );
  return {
    ...resolved,
    model: {
      ...openaiModel,
      compat: {
        ...openaiModel.compat,
        promptCacheKeyMode:
          hasCacheKey && !memoRejected ? "enabled" : "disabled",
      },
    },
  };
}

function readPromptCacheKeyMode(model: Model<Api>): string | undefined {
  const compat = (
    model as { readonly compat?: { readonly promptCacheKeyMode?: string } }
  ).compat;
  return compat?.promptCacheKeyMode;
}

function supportsKeyedOrExplicitPromptCache(
  model: Model<Api>,
  cacheRetention: CacheRetention = "short",
): boolean {
  if (model.api === "anthropic-messages") return true;
  if (
    model.api === "openai-responses" ||
    model.api === "openai-codex-responses" ||
    model.api === "azure-openai-responses"
  ) {
    return readPromptCacheKeyMode(model) !== "disabled";
  }
  if (model.api === "openai-completions") {
    const openaiModel = model as Model<"openai-completions">;
    if (supportsAnthropicCacheControl(model)) return true;
    const mode = openaiModel.compat?.promptCacheKeyMode;
    if (mode === "enabled") return true;
    if (mode === "auto" && cacheRetention === "long") return true;
    if (openaiModel.compat?.sendSessionAffinityHeaders === true) return true;
    // Direct OpenAI completions endpoints support prompt_cache_key unless disabled.
    if (model.provider === "openai" && mode !== "disabled") {
      return true;
    }
    return false;
  }
  return false;
}

function prewarmSkipReasonForModel(
  model: Model<Api>,
  cacheRetention: CacheRetention = "short",
): string | undefined {
  if (supportsKeyedOrExplicitPromptCache(model, cacheRetention)) {
    return undefined;
  }
  if (readPromptCacheKeyMode(model) === "disabled") {
    return "prompt-cache-key-disabled";
  }
  return "unkeyed-prompt-cache";
}

/**
 * In-process Pi agent harness powered by `@earendil-works/pi-agent-core` and
 * `@earendil-works/pi-ai`. Runs without spawning an external CLI, supports
 * multi-provider models (Anthropic, OpenAI, Google, OpenRouter, xAI, Bedrock,
 * plus custom OpenAI-compatible `whipConfig` endpoints), and enforces a strict
 * path-jailed tool sandbox.
 */
export function piHarness(options?: PiHarnessOptions): Harness {
  return {
    name: "pi",
    credentialKeys: PI_CREDENTIAL_KEYS,
    capabilities: { shell: false, subagents: false },
    handlesTransientRetries: true,
    available: () => Promise.resolve(true),
    resolveCacheTarget: (ctx: HarnessCacheTargetContext): string => {
      try {
        const resolved = resolvePiModel(
          ctx.model,
          {
            env: ctx.env,
            whipConfig: ctx.whipConfig,
          },
          options?.modelOverrides,
        );
        const baseUrl =
          resolved.model.baseUrl?.trim().replace(/\/+$/, "") || "";
        const routeHash = createHash("sha256")
          .update(resolved.model.provider)
          .update("\0")
          .update(baseUrl)
          .update("\0")
          .update(resolved.model.id)
          .digest("hex")
          .slice(0, 16);
        return `${resolved.model.provider}/${routeHash}`;
      } catch {
        return ctx.model?.trim().toLowerCase() || "(default)";
      }
    },
    supportsPrewarm: (ctx): boolean => {
      const cacheRetention: CacheRetention =
        ctx.cacheRetention ?? options?.cacheRetention ?? "short";
      if (cacheRetention === "none") return false;
      try {
        const resolved = applyPiCacheKeyCompat(
          resolvePiModel(
            ctx.model,
            {
              env: ctx.env,
              whipConfig: ctx.whipConfig,
            },
            options?.modelOverrides,
          ),
          true,
        );
        if (
          prewarmSkipReasonForModel(resolved.model, cacheRetention) !==
          undefined
        ) {
          return false;
        }
        const prewarmThinking: ThinkingLevel = ctx.reasoning
          ? clampThinkingLevel(resolved.model, ctx.reasoning)
          : "off";
        const prewarmReasoning =
          prewarmThinking === "off" ? undefined : prewarmThinking;
        if (
          !isCacheWarmingReplayable(resolved.model, {
            reasoning: prewarmReasoning,
          })
        ) {
          return false;
        }
        return true;
      } catch {
        // Fail open so review() surfaces model/auth errors cleanly.
        return true;
      }
    },
    prewarm: async (
      ctx: HarnessPrewarmContext,
    ): Promise<HarnessPrewarmResult | void> => {
      const cacheRetention: CacheRetention =
        ctx.cacheRetention ?? options?.cacheRetention ?? "short";
      if (cacheRetention === "none") {
        return { skipped: true, reason: "cache-disabled" };
      }
      if (!ctx.sharedUserPrefix.trim()) {
        return { skipped: true, reason: "empty-prefix" };
      }
      if (ctx.signal?.aborted) {
        return { skipped: true, reason: "aborted" };
      }
      const secrets: string[] = [
        ...envSecretValues(process.env),
        ...forwardedSecretValues(ctx.env),
      ];
      try {
        const rawResolved = resolvePiModel(
          ctx.model,
          {
            env: ctx.env,
            whipConfig: ctx.whipConfig,
          },
          options?.modelOverrides,
        );
        const capabilityResolved = applyPiCacheKeyCompat(rawResolved, true);
        const skipReason = prewarmSkipReasonForModel(
          capabilityResolved.model,
          cacheRetention,
        );
        if (skipReason !== undefined) {
          ctx.logger.debug(
            "Skipping shared-prefix pre-warm for unkeyed prompt-cache model",
            {
              provider: capabilityResolved.model.provider,
              model: capabilityResolved.model.id,
              reason: skipReason,
            },
          );
          return { skipped: true, reason: skipReason };
        }
        const resolved = applyPiCacheKeyCompat(
          rawResolved,
          ctx.cacheKey !== undefined,
        );
        if (
          resolved.apiKey &&
          resolved.apiKey.length >= MIN_SECRET_LENGTH &&
          !secrets.includes(resolved.apiKey)
        ) {
          secrets.push(resolved.apiKey);
        }
        const prewarmThinking: ThinkingLevel = ctx.reasoning
          ? clampThinkingLevel(resolved.model, ctx.reasoning)
          : "off";
        const prewarmReasoning =
          prewarmThinking === "off" ? undefined : prewarmThinking;
        // Budget-based Anthropic thinking derives `budget_tokens` from
        // `max_tokens`, so a minimal-output warm-up either changes the cache
        // key or risks spending a full thinking budget. Skip cleanly instead.
        if (
          !isCacheWarmingReplayable(resolved.model, {
            reasoning: prewarmReasoning,
          })
        ) {
          ctx.logger.debug(
            "Skipping shared-prefix pre-warm for budget-based Anthropic thinking model",
            {
              provider: resolved.model.provider,
              model: resolved.model.id,
              reasoning: prewarmReasoning,
            },
          );
          return { skipped: true, reason: "budget-based-anthropic-thinking" };
        }
        const prewarmMaxTokens = resolved.model.api.endsWith("-responses")
          ? 16
          : 1;
        const agentic = Boolean(ctx.agentic);
        const readOnly = ctx.readOnly !== false;
        const tools = createPiTools({
          workdir: ctx.workdir,
          agentic,
          readOnly,
          immutableSnapshot: true,
          secrets,
        });
        const toolDefs = tools.map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        }));
        const prewarmContext = normalizeContext({
          systemPrompt: ctx.systemPrompt,
          ...(toolDefs.length > 0 ? { tools: toolDefs } : {}),
          messages: [
            {
              role: "user",
              content: ctx.sharedUserPrefix,
              timestamp: Date.now(),
            },
          ],
        });
        const baseStreamFn =
          options?.streamFn ?? createDefaultStreamFn([resolved], ctx.env);
        const timeoutMs = Math.max(
          1,
          Math.min(
            ctx.timeoutMs ?? DEFAULT_PREWARM_TIMEOUT_MS,
            MAX_TIMER_DELAY_MS,
          ),
        );
        const timeoutController = new AbortController();
        const timeoutHandle = setTimeout(() => {
          timeoutController.abort(
            new HarnessError(
              `pi shared-prefix pre-warm timed out after ${timeoutMs}ms`,
              "timeout",
            ),
          );
        }, timeoutMs);
        const prewarmSignal = ctx.signal
          ? AbortSignal.any([ctx.signal, timeoutController.signal])
          : timeoutController.signal;
        const PREWARM_ABORT_SENTINEL = Symbol("prewarmAbort");
        const { promise: abortPromise, resolve: resolveAbort } =
          Promise.withResolvers<typeof PREWARM_ABORT_SENTINEL>();
        const onPrewarmAbort = (): void => {
          resolveAbort(PREWARM_ABORT_SENTINEL);
        };
        if (prewarmSignal.aborted) {
          resolveAbort(PREWARM_ABORT_SENTINEL);
        } else {
          prewarmSignal.addEventListener("abort", onPrewarmAbort, {
            once: true,
          });
        }
        const startedAt = Date.now();
        try {
          const stream = await Promise.race([
            Promise.resolve(
              baseStreamFn(resolved.model, prewarmContext, {
                apiKey: resolved.apiKey,
                cacheRetention,
                sessionId: ctx.cacheKey
                  ? normalizePromptCacheKey(ctx.cacheKey)
                  : undefined,
                disableContinuation: true,
                reasoning: prewarmReasoning,
                maxTokens: prewarmMaxTokens,
                maxRetries: 0,
                signal: prewarmSignal,
              }),
            ),
            abortPromise,
          ]);
          if (stream === PREWARM_ABORT_SENTINEL) {
            throw prewarmSignal.reason instanceof Error
              ? prewarmSignal.reason
              : new HarnessError(
                  "pi shared-prefix pre-warm aborted",
                  "timeout",
                );
          }
          const iterator = stream[Symbol.asyncIterator]();
          try {
            while (true) {
              const nextPromise = iterator.next();
              void nextPromise.catch(() => {});
              const next = await Promise.race([nextPromise, abortPromise]);
              if (next === PREWARM_ABORT_SENTINEL) {
                throw prewarmSignal.reason instanceof Error
                  ? prewarmSignal.reason
                  : new HarnessError(
                      "pi shared-prefix pre-warm aborted",
                      "timeout",
                    );
              }
              if (next.done) break;
              const event = next.value;
              if (event.type === "error") {
                const usageEvent = buildUsageEvent(
                  event.error,
                  Math.max(0, Date.now() - startedAt),
                );
                if (usageEvent && ctx.trace) {
                  ctx.trace({
                    ...usageEvent,
                    model:
                      ctx.model?.trim() ||
                      `${resolved.model.provider}/${resolved.model.id}`,
                    phase: ctx.phase ?? "prewarm",
                  });
                }
                const rawMsg =
                  event.error.errorMessage ??
                  "pi shared-prefix pre-warm failed";
                const scrubbed = redactSecrets(rawMsg, secrets);
                throw new HarnessError(
                  scrubbed,
                  classifyHarnessError(scrubbed),
                );
              }
              if (event.type === "done") {
                const usageEvent = buildUsageEvent(
                  event.message,
                  Math.max(0, Date.now() - startedAt),
                );
                if (usageEvent && ctx.trace) {
                  ctx.trace({
                    ...usageEvent,
                    model:
                      ctx.model?.trim() ||
                      `${resolved.model.provider}/${resolved.model.id}`,
                    phase: ctx.phase ?? "prewarm",
                  });
                }
                break;
              }
            }
          } finally {
            void iterator.return?.().catch(() => {});
          }
        } finally {
          prewarmSignal.removeEventListener("abort", onPrewarmAbort);
          clearTimeout(timeoutHandle);
        }
      } catch (err: unknown) {
        if (err instanceof HarnessError) {
          const scrubbed = redactSecrets(err.message, secrets);
          throw new HarnessError(scrubbed, err.kind, err.status);
        }
        const rawMsg = err instanceof Error ? err.message : String(err);
        const scrubbed = redactSecrets(rawMsg, secrets);
        throw new HarnessError(scrubbed, classifyHarnessError(scrubbed));
      }
    },
    review: async (ctx: HarnessContext): Promise<string> => {
      const log = harnessChildLogger(ctx, "pi");
      const withCacheKeyCompat = (resolved: ResolvedPiModel): ResolvedPiModel =>
        applyPiCacheKeyCompat(resolved, ctx.cacheKey !== undefined);
      const hasExplicitPromptCacheKeyMode = (
        resolved: ResolvedPiModel,
      ): boolean =>
        resolved.model.api === "openai-completions" &&
        (resolved.model as Model<"openai-completions">).compat
          ?.promptCacheKeyMode !== undefined;
      type PiCandidate = {
        readonly spec: string | undefined;
        resolved: ResolvedPiModel;
        readonly explicitPromptCacheKeyMode: boolean;
      };
      const makeCandidate = (
        spec: string | undefined,
        raw: ResolvedPiModel,
      ): PiCandidate => ({
        spec,
        resolved: withCacheKeyCompat(raw),
        explicitPromptCacheKeyMode: hasExplicitPromptCacheKeyMode(raw),
      });

      const primaryCandidate = makeCandidate(
        ctx.model,
        resolvePiModel(ctx.model, ctx, options?.modelOverrides),
      );
      const primary = primaryCandidate.resolved;
      const candidates: PiCandidate[] = [primaryCandidate];
      const disabledCacheKeyCandidates = new Set<number>();
      const exhaustedQuotaScopes = new Set<string>();
      const seenCandidateKeys = new Set<string>([
        `${primary.model.provider}/${primary.model.id}`,
      ]);
      const excludedFallbackKeys = new Set<string>();
      for (const rawExcluded of ctx.excludedFallbackModels ?? []) {
        const trimmed = rawExcluded.trim();
        if (!trimmed) continue;
        excludedFallbackKeys.add(trimmed.toLowerCase());
        const norm = normalizeModelIdForExclusion(trimmed);
        if (norm) excludedFallbackKeys.add(norm);
        try {
          const resolvedExcluded = resolvePiModel(
            trimmed,
            ctx,
            options?.modelOverrides,
          );
          const resolvedKey = `${resolvedExcluded.model.provider}/${resolvedExcluded.model.id}`;
          excludedFallbackKeys.add(resolvedKey.toLowerCase());
          const resolvedNorm = normalizeModelIdForExclusion(resolvedKey);
          if (resolvedNorm) excludedFallbackKeys.add(resolvedNorm);
        } catch {
          // Excluded model may not be configured in this harness; normalized string keys still match.
        }
      }
      const isExcludedFallback = (
        spec: string,
        resolved?: ResolvedPiModel,
      ): boolean => {
        if (excludedFallbackKeys.size === 0) return false;
        if (
          excludedFallbackKeys.has(spec.toLowerCase()) ||
          excludedFallbackKeys.has(normalizeModelIdForExclusion(spec))
        ) {
          return true;
        }
        if (!resolved) return false;
        const resolvedKey = `${resolved.model.provider}/${resolved.model.id}`;
        return (
          excludedFallbackKeys.has(resolvedKey.toLowerCase()) ||
          excludedFallbackKeys.has(normalizeModelIdForExclusion(resolvedKey))
        );
      };
      const rawFallbacks = [
        ...(ctx.fallbackModels ?? []),
        ...(options?.fallbackModels ?? []),
        ...(ctx.whipConfig?.fallbackModels ?? []),
      ];
      for (const fallbackSpec of rawFallbacks) {
        const trimmed = fallbackSpec.trim();
        if (!trimmed) continue;
        if (isExcludedFallback(trimmed)) continue;
        try {
          const fallbackCandidate = makeCandidate(
            trimmed,
            resolvePiModel(trimmed, ctx, options?.modelOverrides),
          );
          const resolvedFallback = fallbackCandidate.resolved;
          if (isExcludedFallback(trimmed, resolvedFallback)) continue;
          const key = `${resolvedFallback.model.provider}/${resolvedFallback.model.id}`;
          if (seenCandidateKeys.has(key)) continue;
          seenCandidateKeys.add(key);
          candidates.push(fallbackCandidate);
        } catch (err) {
          log.warn("ignoring unresolvable fallback model", {
            model: trimmed,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      const secrets: string[] = [
        ...envSecretValues(process.env),
        ...forwardedSecretValues(ctx.env),
      ];
      for (const candidate of candidates) {
        if (
          candidate.resolved.apiKey &&
          candidate.resolved.apiKey.length >= MIN_SECRET_LENGTH &&
          !secrets.includes(candidate.resolved.apiKey)
        ) {
          secrets.push(candidate.resolved.apiKey);
        }
      }

      const scrub = (s: string | undefined): string | undefined =>
        s === undefined ? undefined : redactSecrets(s, secrets);

      let activeCandidateIndex = 0;
      const getActiveCandidate = () =>
        candidates[activeCandidateIndex] ?? primaryCandidate;
      const getActiveResolved = (): ResolvedPiModel =>
        getActiveCandidate().resolved;
      const getActiveThinkingLevel = (model: Model<Api>): ThinkingLevel => {
        if (turnThinkingOverride !== undefined) {
          return clampThinkingLevel(model, turnThinkingOverride);
        }
        const baseLevel: ThinkingLevel = ctx.reasoning
          ? clampThinkingLevel(model, ctx.reasoning)
          : "off";
        if (inLengthRecoveryTurn) {
          return lengthRecoveryThinkingLevel(model, baseLevel);
        }
        if (!inWrapUpTurn) return baseLevel;
        if (!inHardWrapUpTurn && options?.wrapUpReasoning === undefined) {
          return baseLevel;
        }
        return wrapUpThinkingLevel(model, baseLevel, options?.wrapUpReasoning);
      };
      const getActiveTraceModel = (): string => {
        const current = getActiveCandidate();
        return (
          current.spec ??
          `${current.resolved.model.provider}/${current.resolved.model.id}`
        );
      };
      let lastReportedModel: string | undefined;
      const reportResolvedModel = (): void => {
        const active = getActiveTraceModel();
        if (active === lastReportedModel) return;
        lastReportedModel = active;
        ctx.onResolvedModel?.(active);
      };
      reportResolvedModel();

      const emit = (event: HarnessTraceEvent): void => {
        if (!ctx.trace) return;
        const scrubbed: HarnessTraceEvent = {
          ...event,
          ...("delta" in event ? { delta: scrub(event.delta) ?? "" } : {}),
          ...("args" in event ? { args: scrub(event.args) } : {}),
          ...("result" in event ? { result: scrub(event.result) } : {}),
          ...("text" in event ? { text: scrub(event.text) ?? "" } : {}),
          ...("error" in event ? { error: scrub(event.error) ?? "" } : {}),
          model: event.model ?? getActiveTraceModel(),
          phase: event.phase ?? ctx.phase,
        } as HarnessTraceEvent;
        ctx.trace(scrubbed);
      };

      const agentic = Boolean(ctx.agentic);
      const readOnly = ctx.readOnly !== false;
      const maxTurns =
        ctx.maxTurns ??
        (agentic ? DEFAULT_AGENTIC_MAX_TURNS : DEFAULT_HEADLESS_MAX_TURNS);
      const wallTimeoutMs =
        options?.timeoutMs ??
        readTimeoutMs("LOUPE_HARNESS_TIMEOUT_MS", DEFAULT_WALL_TIMEOUT_MS);
      const minRetryAttemptWindowMs =
        wallTimeoutMs >= 2 * MIN_RETRY_ATTEMPT_WINDOW_MS
          ? MIN_RETRY_ATTEMPT_WINDOW_MS
          : 0;
      const idleTimeoutMs =
        options?.idleTimeoutMs ??
        readTimeoutMs("LOUPE_HARNESS_IDLE_TIMEOUT_MS", DEFAULT_IDLE_TIMEOUT_MS);
      const maxTurnThinkingChars = resolveNonNegativeLimit(
        options?.maxTurnThinkingChars,
        "LOUPE_PI_MAX_TURN_THINKING_CHARS",
        DEFAULT_PI_MAX_TURN_THINKING_CHARS,
      );
      const maxTurnThinkingMs = Math.min(
        resolveNonNegativeLimit(
          options?.maxTurnThinkingMs,
          "LOUPE_PI_MAX_TURN_THINKING_MS",
          DEFAULT_PI_MAX_TURN_THINKING_MS,
        ),
        MAX_TIMER_DELAY_MS,
      );
      const cacheRetention: CacheRetention =
        ctx.cacheRetention ?? options?.cacheRetention ?? "short";
      const maxTurnRetries = Math.max(
        0,
        Math.floor(options?.maxTurnRetries ?? DEFAULT_MAX_TURN_RETRIES),
      );
      const maxTotalRetries = Math.max(
        0,
        Math.floor(options?.maxTotalRetries ?? DEFAULT_MAX_TOTAL_RETRIES),
      );
      const retryBaseDelayMs = Math.max(
        0,
        options?.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS,
      );
      const retryMaxDelayMs = Math.max(
        retryBaseDelayMs,
        options?.retryMaxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS,
      );
      const compactionThresholdRatio =
        options?.compactionThresholdRatio ?? DEFAULT_COMPACTION_THRESHOLD_RATIO;
      const compactionKeepRecentTurns =
        options?.compactionKeepRecentTurns ??
        DEFAULT_COMPACTION_KEEP_RECENT_TURNS;
      const getActiveCompactionMaxTokens = (): number => {
        const active = candidates[activeCandidateIndex] ?? primaryCandidate;
        const activeModel = active.resolved.model;
        const perModelExtra = findModelOverride(
          active.spec,
          activeModel,
          options?.modelOverrides,
        );
        const perModelWhip = findModelOverride(
          active.spec,
          activeModel,
          ctx.whipConfig?.modelOverrides,
        );
        return (
          positiveInt(ctx.compactionMaxTokens) ??
          positiveInt(perModelExtra?.compactionMaxTokens) ??
          positiveInt(perModelWhip?.compactionMaxTokens) ??
          positiveInt(options?.compactionMaxTokens) ??
          DEFAULT_COMPACTION_MAX_TOKENS
        );
      };
      const computeModelSafetyBounds = (
        model: Model<Api>,
      ): { readonly outputReserve: number; readonly safetyMargin: number } => {
        const outputReserve =
          model.maxTokens > 0 && model.maxTokens < model.contextWindow
            ? model.maxTokens
            : Math.floor(model.contextWindow * 0.2);
        const safetyMargin = Math.min(
          DEFAULT_COMPACTION_SAFETY_MARGIN,
          Math.floor(model.contextWindow * 0.05),
        );
        return { outputReserve, safetyMargin };
      };

      // Newly folded toolCallIds queued for the read-dedup cache so only
      // ranges backed by compacted tool results are evicted (never wiping
      // unaffected cached ranges or firing on no-op compaction checks).
      const pendingFoldedToolCallIds: string[] = [];
      const toolMetrics: PiToolMetrics = {
        readFileCalls: 0,
        readFilesCalls: 0,
        readFilesSlices: 0,
        readDedupHits: 0,
        repoPrefixFallbacks: 0,
      };
      const tools = createPiTools({
        workdir: ctx.workdir,
        agentic,
        readOnly,
        immutableSnapshot: ctx.immutableSnapshot === true,
        ...(ctx.immutableSnapshot === true && ctx.scanCache
          ? { scanCache: ctx.scanCache }
          : {}),
        secrets,
        allowedReadPaths: ctx.allowedReadPaths,
        drainFoldedToolCallIds: () => pendingFoldedToolCallIds.splice(0),
        metrics: toolMetrics,
      });

      const baseStreamFn =
        options?.streamFn ??
        createDefaultStreamFn(
          candidates.map((c) => c.resolved),
          ctx.env,
        );

      const sessionStartMs = Date.now();
      let sessionTurns = 0;
      let sessionInputTokens = 0;
      let sessionOutputTokens = 0;
      let sessionCacheReadTokens = 0;
      let sessionCacheWriteTokens = 0;
      let sessionReasoningTokens = 0;
      let sessionTotalTokens = 0;
      let sessionCostUsd = 0;
      let sessionCompactions = 0;
      let maxTurnDurationMs = 0;
      let compactedUpToIndex = 0;
      let lastObservedPromptTokens: number | undefined;
      let lastObservedMessageCount = 0;
      let lastObservedCacheTokens = 0;
      let pendingTransformMessageCount = 0;
      let pendingTransformEstimatedTokens = 0;

      const resetObservedPromptEstimate = (): void => {
        lastObservedPromptTokens = undefined;
        lastObservedMessageCount = 0;
        lastObservedCacheTokens = 0;
      };
      const recordActualCompaction = (
        compacted: CompactPiContextResult,
      ): void => {
        if (compacted.foldedCount <= 0) return;
        compactedUpToIndex = compacted.compactedUpToIndex;
        if (compacted.foldedToolCallIds.length > 0) {
          pendingFoldedToolCallIds.push(...compacted.foldedToolCallIds);
        }
        sessionCompactions += 1;
        resetObservedPromptEstimate();
      };

      let turnCount = 0;
      let turnToolCalls = 0;
      const blockedToolCallIds = new Set<string>();
      let inWrapUpTurn = false;
      let turnLimitWrapUp = false;
      let promoteToHardWrapUp = false;
      let inHardWrapUpTurn = false;
      let pendingEmptyTextRecovery = false;
      let usedEmptyTextRecovery = false;
      let inEmptyTextRecoveryWrapUp = false;
      let emptyTextRecoveryFailed = false;
      let pendingLengthRecovery: "empty" | "partial" | undefined;
      let usedLengthRecovery = false;
      let inLengthRecoveryTurn = false;
      let lengthRecoveryFailed = false;
      let maxTurnsExceeded = false;
      let turnThinkingOverride: ThinkingLevel | undefined;
      const initialThinkingLevel = getActiveThinkingLevel(primary.model);
      let totalRetriesUsed = 0;
      let turnStartMs = Date.now();
      let finalAssistant: AssistantMessage | undefined;
      let timeoutError: HarnessError | undefined;
      let thinkingLimitError: HarnessError | undefined;
      let errorEmitted = false;
      let resetIdleTimer: (retryDelayMs?: number) => void = () => {};

      const recordFailedAttemptUsage = (failed: AssistantMessage): void => {
        const usageEvent = buildUsageEvent(failed, 0);
        if (!usageEvent) return;
        sessionInputTokens += usageEvent.inputTokens;
        sessionOutputTokens += usageEvent.outputTokens;
        sessionCacheReadTokens += usageEvent.cacheReadTokens;
        sessionCacheWriteTokens += usageEvent.cacheWriteTokens;
        sessionReasoningTokens += usageEvent.reasoningTokens ?? 0;
        sessionTotalTokens += usageEvent.totalTokens;
        sessionCostUsd += usageEvent.costUsd ?? 0;
        const attemptDurationMs = usageEvent.durationMs ?? 0;
        if (attemptDurationMs > maxTurnDurationMs) {
          maxTurnDurationMs = attemptDurationMs;
        }
        emit({ ...usageEvent, turns: 0 });
      };

      const emitErrorOnce = (message: string): void => {
        if (errorEmitted) return;
        errorEmitted = true;
        emit({ type: "error", error: message });
      };

      const runAbortController = new AbortController();

      const ATTEMPT_ABORT_SENTINEL = Symbol("attemptAbort");
      type ThinkingGuardViolation = {
        readonly reason: "timeout" | "chars";
        readonly limit: number;
        readonly thinkingChars: number;
        readonly elapsedMs: number;
        readonly message: string;
      };

      const streamFn: StreamFn = (_model, context, streamOptions) => {
        const combinedSignal = streamOptions?.signal
          ? AbortSignal.any([streamOptions.signal, runAbortController.signal])
          : runAbortController.signal;
        const outerStream = createAssistantMessageEventStream();

        void (async () => {
          let turnRetriesForModel = 0;
          turnThinkingOverride = undefined;
          let activeContext = context;

          const switchToFallbackModel = (
            failedMessage: AssistantMessage | undefined,
            errorText: string | undefined,
          ): boolean => {
            const isQuotaError =
              errorText !== undefined &&
              classifyHarnessError(errorText) === "quota";
            if (isQuotaError) {
              exhaustedQuotaScopes.add(quotaScopeKey(getActiveResolved()));
            }
            const skippedForQuota: string[] = [];
            let nextCandidateIndex: number | undefined;
            for (let i = activeCandidateIndex + 1; i < candidates.length; i++) {
              const candidate = candidates[i];
              if (!candidate) continue;
              if (exhaustedQuotaScopes.has(quotaScopeKey(candidate.resolved))) {
                skippedForQuota.push(
                  candidate.spec ??
                    `${candidate.resolved.model.provider}/${candidate.resolved.model.id}`,
                );
                continue;
              }
              nextCandidateIndex = i;
              break;
            }
            if (nextCandidateIndex === undefined) {
              if (skippedForQuota.length > 0) {
                log.warn(
                  "skipping fallback models on quota-exhausted provider/endpoint",
                  {
                    from: getActiveTraceModel(),
                    skipped: skippedForQuota,
                    error: scrub(errorText),
                  },
                );
              }
              return false;
            }
            if (failedMessage) {
              recordFailedAttemptUsage(failedMessage);
            }
            const previousModel = getActiveTraceModel();
            activeCandidateIndex = nextCandidateIndex;
            turnRetriesForModel = 0;
            turnThinkingOverride = undefined;
            reportResolvedModel();
            const nextModel = getActiveResolved().model;
            resetObservedPromptEstimate();
            try {
              const { outputReserve, safetyMargin } =
                computeModelSafetyBounds(nextModel);
              const compacted = compactPiContextWithWatermark(
                activeContext.messages,
                {
                  contextWindow: nextModel.contextWindow,
                  thresholdRatio: compactionThresholdRatio,
                  keepRecentTurns: compactionKeepRecentTurns,
                  minCompactedUpToIndex: compactedUpToIndex,
                  maxTokensThreshold: getActiveCompactionMaxTokens(),
                  outputReserve,
                  safetyMargin,
                },
              );
              recordActualCompaction(compacted);
              pendingTransformMessageCount = compacted.messages.length;
              pendingTransformEstimatedTokens = estimatePiContextTokens(
                compacted.messages,
              );
              activeContext = normalizeContext({
                messages: compacted.messages as Message[],
              });
            } catch (err) {
              log.warn(
                "fallback context compaction failed; keeping current messages",
                {
                  error: err instanceof Error ? err.message : String(err),
                },
              );
            }
            log.warn("switching pi harness to fallback model", {
              from: previousModel,
              to: getActiveTraceModel(),
              ...(skippedForQuota.length > 0 ? { skippedForQuota } : {}),
              error: scrub(errorText),
            });
            resetIdleTimer();
            return true;
          };

          while (true) {
            const currentResolved = getActiveResolved();
            const currentThinking = getActiveThinkingLevel(
              currentResolved.model,
            );
            const currentThinkingBudgets = thinkingBudgetsForCharLimit(
              maxTurnThinkingChars,
              currentResolved.model,
            );
            const effectiveThinkingBudgets =
              currentThinkingBudgets || streamOptions?.thinkingBudgets
                ? {
                    ...currentThinkingBudgets,
                    ...streamOptions?.thinkingBudgets,
                  }
                : undefined;
            const attemptAbortController = new AbortController();
            const attemptSignal = AbortSignal.any([
              combinedSignal,
              attemptAbortController.signal,
            ]);
            const baseOnPayload = streamOptions?.onPayload;
            const sharedPrefixLength = ctx.sharedUserPrefixLength ?? 0;
            const needsSharedPrefixCacheControl =
              sharedPrefixLength > 0 && cacheRetention !== "none";
            const needsOpenRouterBudgetAlign =
              currentThinking !== "off" &&
              Boolean(effectiveThinkingBudgets) &&
              isOpenRouterGemini25BudgetModel(currentResolved.model);
            const effectiveOptions: SimpleStreamOptions = {
              ...streamOptions,
              apiKey: currentResolved.apiKey,
              cacheRetention,
              ...(ctx.sharedCacheKey ? { disableContinuation: true } : {}),
              ...(needsSharedPrefixCacheControl || needsOpenRouterBudgetAlign
                ? {
                    onPayload: async (payload, model) => {
                      let next = baseOnPayload
                        ? ((await baseOnPayload(payload, model)) ?? payload)
                        : payload;
                      if (needsSharedPrefixCacheControl) {
                        next =
                          applySharedPrefixCacheControl(
                            next,
                            model,
                            sharedPrefixLength,
                            cacheRetention,
                          ) ?? next;
                      }
                      if (needsOpenRouterBudgetAlign) {
                        next =
                          applyOpenRouterThinkingBudgetPayload(
                            next,
                            model,
                            currentThinking,
                            effectiveThinkingBudgets,
                          ) ?? next;
                      }
                      return next;
                    },
                  }
                : {}),
              // Keep toolChoice unset on Stage 1 (soft) wrap-up so provider KV
              // prompt caches stay warm; enforce toolChoice="none" only on the
              // single Stage 2 hard fallback if the model disobeyed WRAP_UP_PROMPT.
              ...(inHardWrapUpTurn ? { toolChoice: "none" as const } : {}),
              reasoning:
                currentThinking === "off" ? undefined : currentThinking,
              ...(currentThinking !== "off" && effectiveThinkingBudgets
                ? { thinkingBudgets: effectiveThinkingBudgets }
                : {}),
              signal: attemptSignal,
            };

            // Buffer non-terminal events for this attempt until a terminal
            // `done` arrives. Tool calls only execute after `done`, so holding
            // attempt events lets mid-stream transient errors (e.g. UNAVAILABLE
            // or ECONNRESET after thinking/text deltas) or per-attempt thinking
            // guard aborts retry cleanly in-turn without duplicating events or
            // discarding prior turns.
            const attemptEvents: AssistantMessageEvent[] = [];
            let attemptError: AssistantMessage | undefined;
            let completed = false;
            let thinkingViolation: ThinkingGuardViolation | undefined;
            let attemptThinkingChars = 0;
            let thinkingSegmentStartedAtMs: number | undefined;
            let thinkingTimer: ReturnType<typeof setTimeout> | undefined;

            const {
              promise: attemptAbortPromise,
              resolve: resolveAttemptAbort,
            } = Promise.withResolvers<typeof ATTEMPT_ABORT_SENTINEL>();
            const onAttemptAbort = (): void => {
              resolveAttemptAbort(ATTEMPT_ABORT_SENTINEL);
            };
            if (attemptSignal.aborted) {
              resolveAttemptAbort(ATTEMPT_ABORT_SENTINEL);
            } else {
              attemptSignal.addEventListener("abort", onAttemptAbort, {
                once: true,
              });
            }

            const clearThinkingTimer = (): void => {
              if (thinkingTimer !== undefined) {
                clearTimeout(thinkingTimer);
                thinkingTimer = undefined;
              }
            };

            const resetAttemptThinking = (): void => {
              attemptThinkingChars = 0;
              thinkingSegmentStartedAtMs = undefined;
              clearThinkingTimer();
            };

            const tripThinkingGuard = (
              violation: ThinkingGuardViolation,
            ): void => {
              if (completed || thinkingViolation) return;
              thinkingViolation = violation;
              clearThinkingTimer();
              attemptAbortController.abort(
                new HarnessError(violation.message, "timeout"),
              );
            };

            // Arm the per-segment thinking timer once on the first
            // thinking_start/thinking_delta of a segment; never refresh on
            // subsequent thinking_delta chunks (matches formal/whip-thinking).
            const ensureThinkingTimerArmed = (): void => {
              if (thinkingSegmentStartedAtMs === undefined) {
                thinkingSegmentStartedAtMs = Date.now();
              }
              if (thinkingTimer !== undefined || maxTurnThinkingMs <= 0) return;
              thinkingTimer = setTimeout(() => {
                thinkingTimer = undefined;
                const elapsedMs =
                  thinkingSegmentStartedAtMs !== undefined
                    ? Math.max(0, Date.now() - thinkingSegmentStartedAtMs)
                    : maxTurnThinkingMs;
                tripThinkingGuard({
                  reason: "timeout",
                  limit: maxTurnThinkingMs,
                  thinkingChars: attemptThinkingChars,
                  elapsedMs,
                  message: `pi turn thinking timed out after ${maxTurnThinkingMs}ms`,
                });
              }, maxTurnThinkingMs);
              thinkingTimer.unref?.();
            };

            const flushAttemptEvents = (): void => {
              for (const ev of attemptEvents) {
                outerStream.push(ev);
              }
              attemptEvents.length = 0;
            };

            try {
              const innerStream = await baseStreamFn(
                currentResolved.model,
                activeContext,
                effectiveOptions,
              );
              const iterator = innerStream[Symbol.asyncIterator]();
              try {
                while (true) {
                  if (attemptSignal.aborted) break;
                  const nextPromise = iterator.next();
                  void nextPromise.catch(() => {});
                  const next = await Promise.race([
                    nextPromise,
                    attemptAbortPromise,
                  ]);
                  if (
                    next === ATTEMPT_ABORT_SENTINEL ||
                    next.done ||
                    attemptSignal.aborted
                  ) {
                    break;
                  }
                  const event = next.value;
                  resetIdleTimer();
                  if (event.type === "thinking_start") {
                    ensureThinkingTimerArmed();
                  } else if (event.type === "thinking_delta") {
                    if (thinkingSegmentStartedAtMs === undefined) {
                      thinkingSegmentStartedAtMs = Date.now();
                    }
                    if (event.delta) {
                      attemptThinkingChars += event.delta.length;
                      if (
                        maxTurnThinkingChars > 0 &&
                        attemptThinkingChars > maxTurnThinkingChars
                      ) {
                        const elapsedMs = Math.max(
                          0,
                          Date.now() - thinkingSegmentStartedAtMs,
                        );
                        tripThinkingGuard({
                          reason: "chars",
                          limit: maxTurnThinkingChars,
                          thinkingChars: attemptThinkingChars,
                          elapsedMs,
                          message: `pi turn thinking exceeded ${maxTurnThinkingChars} chars`,
                        });
                        break;
                      }
                    }
                    ensureThinkingTimerArmed();
                  } else if (
                    (event.type === "text_delta" && event.delta.length > 0) ||
                    (event.type === "text_end" && event.content.length > 0) ||
                    event.type === "toolcall_start" ||
                    event.type === "toolcall_delta" ||
                    event.type === "toolcall_end"
                  ) {
                    resetAttemptThinking();
                  }
                  if (event.type === "done") {
                    resetAttemptThinking();
                    thinkingLimitError = undefined;
                    flushAttemptEvents();
                    outerStream.push(event);
                    outerStream.end(event.message);
                    completed = true;
                    break;
                  }
                  if (event.type === "error") {
                    resetAttemptThinking();
                    attemptError = event.error;
                    break;
                  }
                  attemptEvents.push(event);
                }
              } finally {
                void iterator.return?.().catch(() => {});
              }

              if (completed) return;

              if (
                !attemptError &&
                !thinkingViolation &&
                !combinedSignal.aborted
              ) {
                clearThinkingTimer();
                const settled = await innerStream.result();
                if (settled.stopReason === "error") {
                  attemptError = settled;
                } else if (settled.stopReason === "aborted") {
                  outerStream.push({
                    type: "error",
                    reason: "aborted",
                    error: settled,
                  });
                  outerStream.end(settled);
                  return;
                } else {
                  thinkingLimitError = undefined;
                  flushAttemptEvents();
                  outerStream.push({
                    type: "done",
                    reason:
                      settled.stopReason === "length" ||
                      settled.stopReason === "toolUse"
                        ? settled.stopReason
                        : "stop",
                    message: settled,
                  });
                  outerStream.end(settled);
                  return;
                }
              }
            } catch (err) {
              if (!thinkingViolation) {
                const errMsg = err instanceof Error ? err.message : String(err);
                const stopReason = combinedSignal.aborted ? "aborted" : "error";
                const synthetic = makeSyntheticErrorMessage(
                  currentResolved.model,
                  errMsg,
                  stopReason,
                );
                if (stopReason === "aborted") {
                  outerStream.push({
                    type: "error",
                    reason: stopReason,
                    error: synthetic,
                  });
                  outerStream.end(synthetic);
                  return;
                }
                attemptError = synthetic;
              }
            } finally {
              clearThinkingTimer();
              attemptSignal.removeEventListener("abort", onAttemptAbort);
            }

            if (combinedSignal.aborted) {
              const aborted =
                attemptError ??
                makeSyntheticErrorMessage(
                  currentResolved.model,
                  "pi request aborted",
                  "aborted",
                );
              outerStream.push({
                type: "error",
                reason: "aborted",
                error: aborted,
              });
              outerStream.end(aborted);
              return;
            }

            if (thinkingViolation) {
              // Thinking-limit aborts are not provider failures: retry on the
              // same model with lower reasoning (keeping its warm prompt cache)
              // and never fail over to a cold fallback model. Each step is
              // strictly lower, so retries stay bounded within the turn.
              const steppedDown = thinkingLimitStepDownLevel(
                currentResolved.model,
                currentThinking,
                effectiveThinkingBudgets,
              );
              if (steppedDown !== undefined) {
                if (attemptError) {
                  recordFailedAttemptUsage(attemptError);
                }
                turnThinkingOverride = steppedDown;
                log.warn(
                  "pi turn thinking limit exceeded; retrying attempt with stepped-down reasoning",
                  {
                    model: getActiveTraceModel(),
                    reason: thinkingViolation.reason,
                    limit: thinkingViolation.limit,
                    thinkingChars: thinkingViolation.thinkingChars,
                    elapsedMs: thinkingViolation.elapsedMs,
                    fromThinkingLevel: currentThinking,
                    toThinkingLevel: steppedDown,
                  },
                );
                resetIdleTimer();
                continue;
              }

              log.warn("pi turn thinking limit exceeded", {
                model: getActiveTraceModel(),
                reason: thinkingViolation.reason,
                limit: thinkingViolation.limit,
                thinkingChars: thinkingViolation.thinkingChars,
                elapsedMs: thinkingViolation.elapsedMs,
                thinkingLevel: currentThinking,
              });

              thinkingLimitError = new HarnessError(
                thinkingViolation.message,
                "timeout",
              );
              const terminalError = makeSyntheticErrorMessage(
                currentResolved.model,
                thinkingViolation.message,
                "error",
              );
              outerStream.push({
                type: "error",
                reason: "error",
                error: terminalError,
              });
              outerStream.end(terminalError);
              return;
            }

            if (!attemptError) return;

            if (attemptError.stopReason === "aborted") {
              outerStream.push({
                type: "error",
                reason: "aborted",
                error: attemptError,
              });
              outerStream.end(attemptError);
              return;
            }

            const activeCandidate = getActiveCandidate();
            const activeModel = activeCandidate.resolved.model;
            const attemptErrorText = attemptError.errorMessage ?? "";
            const attemptErrorKind = classifyHarnessError(attemptErrorText);
            if (
              attemptEvents.length === 0 &&
              activeModel.api === "openai-completions" &&
              !activeCandidate.explicitPromptCacheKeyMode &&
              !disabledCacheKeyCandidates.has(activeCandidateIndex) &&
              /prompt_cache_key/i.test(attemptErrorText) &&
              /\b(?:400|422|unrecognized|unknown|unsupported|invalid|unexpected|extra_forbidden|additional properties|not (?:allowed|supported|permitted|recognized)|bad request)\b/i.test(
                attemptErrorText,
              ) &&
              !isRetryableTurnError(attemptError) &&
              attemptErrorKind !== "timeout" &&
              attemptErrorKind !== "rate-limit" &&
              attemptErrorKind !== "quota" &&
              !/\b(?:timed?\s*out|timeout)\b/i.test(attemptErrorText)
            ) {
              const openaiModel = activeModel as Model<"openai-completions">;
              const mode = openaiModel.compat?.promptCacheKeyMode;
              if (
                mode !== "disabled" &&
                (ctx.cacheKey !== undefined || mode === "enabled")
              ) {
                disabledCacheKeyCandidates.add(activeCandidateIndex);
                if (activeCandidate.resolved.customProvider) {
                  promptCacheKeyRejectedModels.add(
                    promptCacheKeyMemoKey(openaiModel),
                  );
                }
                activeCandidate.resolved = {
                  ...activeCandidate.resolved,
                  model: {
                    ...openaiModel,
                    compat: {
                      ...openaiModel.compat,
                      promptCacheKeyMode: "disabled",
                    },
                  },
                };
                log.warn(
                  "provider rejected prompt_cache_key; retrying without it. Set promptCache:false to skip this retry.",
                  {
                    model: getActiveTraceModel(),
                    error: scrub(attemptErrorText),
                  },
                );
                recordFailedAttemptUsage(attemptError);
                resetIdleTimer();
                continue;
              }
            }

            const transient = isRetryableTurnError(attemptError);
            const retryDelayCapMs = Math.max(
              retryMaxDelayMs,
              RETRY_AFTER_CAP_MS,
            );
            const delayMs =
              transient &&
              turnRetriesForModel < maxTurnRetries &&
              totalRetriesUsed < maxTotalRetries
                ? computeRetryDelayMs(
                    retryBaseDelayMs,
                    retryMaxDelayMs,
                    turnRetriesForModel,
                    parseRetryAfterMs(attemptErrorText),
                  )
                : undefined;
            if (
              delayMs !== undefined &&
              delayMs <= retryDelayCapMs &&
              wallDeadlineMs - Date.now() > delayMs + minRetryAttemptWindowMs
            ) {
              recordFailedAttemptUsage(attemptError);
              turnRetriesForModel += 1;
              totalRetriesUsed += 1;
              log.warn("retrying transient pi turn error", {
                model: getActiveTraceModel(),
                attempt: turnRetriesForModel,
                maxTurnRetries,
                totalRetriesUsed,
                delayMs,
                error: scrub(attemptError.errorMessage),
              });
              resetIdleTimer(delayMs);
              const slept = await sleepAbortable(delayMs, combinedSignal);
              if (!slept) {
                const aborted = makeSyntheticErrorMessage(
                  currentResolved.model,
                  "pi request aborted during retry backoff",
                  "aborted",
                );
                outerStream.push({
                  type: "error",
                  reason: "aborted",
                  error: aborted,
                });
                outerStream.end(aborted);
                return;
              }
              resetIdleTimer();
              continue;
            }

            if (
              isFallbackEligibleError(attemptError) &&
              switchToFallbackModel(attemptError, attemptError.errorMessage)
            ) {
              continue;
            }

            outerStream.push({
              type: "error",
              reason: "error",
              error: attemptError,
            });
            outerStream.end(attemptError);
            return;
          }
        })();

        return outerStream;
      };

      const agent = new Agent({
        initialState: {
          systemPrompt: ctx.systemPrompt,
          model: primary.model,
          thinkingLevel: initialThinkingLevel,
          tools,
        },
        streamFn,
        getApiKey: () => getActiveResolved().apiKey,
        sessionId: ctx.cacheKey
          ? normalizePromptCacheKey(ctx.cacheKey)
          : undefined,
        // Always allow parallel tool execution on the agent: write_file and
        // edit_file declare executionMode: "sequential", so pi-agent-core runs
        // pure read/grep/find turns concurrently (including in @loupe fix) and
        // automatically serializes any turn containing a write or edit call.
        toolExecution: "parallel",
        transformContext: async (messages) => {
          try {
            const activeModel = getActiveResolved().model;
            const { outputReserve, safetyMargin } =
              computeModelSafetyBounds(activeModel);
            const observedPromptTokens =
              lastObservedPromptTokens !== undefined &&
              messages.length >= lastObservedMessageCount
                ? lastObservedPromptTokens +
                  estimatePiContextTokens(
                    messages.slice(lastObservedMessageCount),
                  )
                : undefined;
            const remainingTurns = Math.max(1, maxTurns - turnCount);
            const compacted = compactPiContextWithWatermark(messages, {
              contextWindow: activeModel.contextWindow,
              thresholdRatio: compactionThresholdRatio,
              keepRecentTurns: compactionKeepRecentTurns,
              minCompactedUpToIndex: compactedUpToIndex,
              maxTokensThreshold: getActiveCompactionMaxTokens(),
              outputReserve,
              safetyMargin,
              ...(observedPromptTokens !== undefined
                ? { observedPromptTokens }
                : {}),
              ...(lastObservedCacheTokens > 0
                ? {
                    cachedPrefixTokens: lastObservedCacheTokens,
                    cachedMessageCount: lastObservedMessageCount,
                    remainingTurns,
                  }
                : {}),
            });
            recordActualCompaction(compacted);
            pendingTransformMessageCount = compacted.messages.length;
            pendingTransformEstimatedTokens = estimatePiContextTokens(
              compacted.messages,
            );
            return compacted.messages;
          } catch (err) {
            log.warn("context compaction failed; keeping original messages", {
              error: err instanceof Error ? err.message : String(err),
            });
            pendingTransformMessageCount = messages.length;
            pendingTransformEstimatedTokens = estimatePiContextTokens(messages);
            return messages;
          }
        },
        prepareNextTurnWithContext: () => {
          if (pendingLengthRecovery !== undefined && !inHardWrapUpTurn) {
            const mode = pendingLengthRecovery;
            pendingLengthRecovery = undefined;
            inWrapUpTurn = true;
            inHardWrapUpTurn = true;
            inLengthRecoveryTurn = true;
            log.warn(
              "agentic turn hit output token limit (stopReason=length); entering bounded recovery wrap-up",
              {
                turnCount,
                maxTurns,
                mode,
              },
            );
            return {
              messages: [
                {
                  role: "user",
                  content: ctx.expectJson
                    ? LENGTH_RECOVERY_JSON_PROMPT
                    : LENGTH_RECOVERY_PROMPT,
                  timestamp: Date.now(),
                },
              ],
            };
          }
          if (promoteToHardWrapUp && !inHardWrapUpTurn) {
            promoteToHardWrapUp = false;
            inHardWrapUpTurn = true;
            log.warn(
              "wrap-up turn issued tool calls; retrying once with toolChoice=none",
              {
                turnCount,
                maxTurns,
              },
            );
            return {
              messages: [
                {
                  role: "user",
                  content: inEmptyTextRecoveryWrapUp
                    ? ctx.expectJson
                      ? EMPTY_TEXT_RECOVERY_JSON_PROMPT
                      : EMPTY_TEXT_RECOVERY_PROMPT
                    : ctx.expectJson
                      ? WRAP_UP_JSON_PROMPT
                      : WRAP_UP_PROMPT,
                  timestamp: Date.now(),
                },
              ],
            };
          }
          if (pendingEmptyTextRecovery && !inWrapUpTurn) {
            pendingEmptyTextRecovery = false;
            inWrapUpTurn = true;
            inEmptyTextRecoveryWrapUp = true;
            log.warn(
              "agentic turn produced empty text; entering cache-safe recovery wrap-up",
              {
                turnCount,
                maxTurns,
              },
            );
            return {
              messages: [
                {
                  role: "user",
                  content: ctx.expectJson
                    ? EMPTY_TEXT_RECOVERY_JSON_PROMPT
                    : EMPTY_TEXT_RECOVERY_PROMPT,
                  timestamp: Date.now(),
                },
              ],
            };
          }
          if (
            tools.length > 0 &&
            maxTurns >= 2 &&
            !inWrapUpTurn &&
            turnCount >= maxTurns - 1
          ) {
            inWrapUpTurn = true;
            turnLimitWrapUp = true;
            log.info("entering wrap-up turn", {
              turnCount,
              maxTurns,
              mode: "cache-safe",
            });
            return {
              messages: [
                {
                  role: "user",
                  content: inEmptyTextRecoveryWrapUp
                    ? ctx.expectJson
                      ? EMPTY_TEXT_RECOVERY_JSON_PROMPT
                      : EMPTY_TEXT_RECOVERY_PROMPT
                    : ctx.expectJson
                      ? WRAP_UP_JSON_PROMPT
                      : WRAP_UP_PROMPT,
                  timestamp: Date.now(),
                },
              ],
            };
          }
          return undefined;
        },
        prepareRequest: (request) => {
          turnCount += 1;
          const activeModel = getActiveResolved().model;
          const activeThinking = getActiveThinkingLevel(activeModel);
          if (
            request.model.id !== activeModel.id ||
            request.model.provider !== activeModel.provider ||
            request.thinkingLevel !== activeThinking
          ) {
            return {
              model: activeModel,
              thinkingLevel: activeThinking,
            };
          }
          return undefined;
        },
        beforeToolCall: async (beforeCtx) => {
          if (inWrapUpTurn || turnCount >= maxTurns) {
            // Keep a complete JSON answer emitted alongside a stray tool call.
            // On a Stage 1 (cache-safe) wrap-up without complete JSON, block
            // the tool without terminating so finishTurn can promote to one
            // hard toolChoice="none" fallback turn.
            const text = extractAssistantText(beforeCtx.assistantMessage);
            const hasCompleteJson =
              inWrapUpTurn && isCompleteJsonObjectText(text);
            const canPromoteToHardWrapUp =
              inWrapUpTurn && !inHardWrapUpTurn && !hasCompleteJson;
            if (!hasCompleteJson && !canPromoteToHardWrapUp) {
              if (inLengthRecoveryTurn) {
                lengthRecoveryFailed = true;
              } else if (inEmptyTextRecoveryWrapUp && turnCount < maxTurns) {
                emptyTextRecoveryFailed = true;
              } else {
                maxTurnsExceeded = true;
              }
            }
            blockedToolCallIds.add(beforeCtx.toolCall.id);
            return {
              block: true,
              reason:
                inLengthRecoveryTurn ||
                (inEmptyTextRecoveryWrapUp && turnCount < maxTurns)
                  ? "Tool calls are disabled during final response recovery; return your final response now."
                  : `Turn limit (${maxTurns}) reached; stop calling tools and return your final response.`,
              ...(canPromoteToHardWrapUp ? {} : { terminate: true }),
            };
          }
          return undefined;
        },
        afterToolCall: async (afterCtx) => {
          if (tools.length === 0 || maxTurns < 4 || inWrapUpTurn) {
            return undefined;
          }
          const remainingToolTurns = maxTurns - 1 - turnCount;
          if (remainingToolTurns < 0 || remainingToolTurns > 2) {
            return undefined;
          }
          // Attach once per batch (to the last tool call) so parallel calls do
          // not duplicate the notice. Appending to the tool result keeps the
          // system prompt and earlier prefix byte-stable for prompt caching.
          let lastToolCallId: string | undefined;
          for (const block of afterCtx.assistantMessage.content) {
            if (block.type === "toolCall") lastToolCallId = block.id;
          }
          if (
            lastToolCallId === undefined ||
            afterCtx.toolCall.id !== lastToolCallId
          ) {
            return undefined;
          }
          const notice = turnBudgetNotice(
            turnCount,
            maxTurns,
            remainingToolTurns,
          );
          if (!notice) return undefined;
          const content = [...afterCtx.result.content];
          const last = content[content.length - 1];
          if (last && last.type === "text") {
            content[content.length - 1] = {
              ...last,
              text: `${last.text}${notice}`,
            };
          } else {
            content.push({ type: "text", text: notice.trimStart() });
          }
          return {
            content,
            ...(afterCtx.result.structuredContent !== undefined
              ? { structuredContent: afterCtx.result.structuredContent }
              : {}),
          };
        },
        finishTurn: (turn) => {
          const hasToolCall = turn.message.content.some(
            (block) => block.type === "toolCall",
          );
          const assistantText = extractAssistantText(turn.message);
          const hasText = assistantText.trim().length > 0;
          if (
            agentic &&
            !hasToolCall &&
            turn.message.stopReason === "length" &&
            !usedLengthRecovery &&
            !inHardWrapUpTurn &&
            turnCount < maxTurns
          ) {
            usedLengthRecovery = true;
            pendingLengthRecovery = hasText ? "partial" : "empty";
            return { action: "continue" };
          }
          if (inWrapUpTurn || turnCount >= maxTurns) {
            if (
              inWrapUpTurn &&
              hasToolCall &&
              isCompleteJsonObjectText(assistantText)
            ) {
              log.warn(
                "ignored stray tool calls on wrap-up turn because a valid JSON response was produced",
                {
                  turnCount,
                  maxTurns,
                  ...(inHardWrapUpTurn ? { hardWrapUp: true } : {}),
                },
              );
              return { action: "end" };
            }
            if (
              inWrapUpTurn &&
              !inHardWrapUpTurn &&
              hasToolCall &&
              turn.message.stopReason !== "error" &&
              turn.message.stopReason !== "aborted" &&
              turn.message.stopReason !== "length"
            ) {
              promoteToHardWrapUp = true;
              return { action: "continue" };
            }
            if (hasToolCall || (inWrapUpTurn && !hasText)) {
              if (inLengthRecoveryTurn) {
                lengthRecoveryFailed = true;
              } else if (inEmptyTextRecoveryWrapUp && turnCount < maxTurns) {
                emptyTextRecoveryFailed = true;
              } else {
                maxTurnsExceeded = true;
              }
            }
            return { action: "end" };
          }
          if (
            agentic &&
            !usedEmptyTextRecovery &&
            !hasToolCall &&
            !hasText &&
            turn.message.stopReason === "stop"
          ) {
            pendingEmptyTextRecovery = true;
            usedEmptyTextRecovery = true;
            return { action: "continue" };
          }
          return undefined;
        },
      });

      let wallTimer: ReturnType<typeof setTimeout> | undefined;
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      let triggerTimeoutReject: ((err: HarnessError) => void) | undefined;

      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        triggerTimeoutReject = reject;
      });
      // Prevent unhandled rejection if the agent finishes before timeout fires.
      void timeoutPromise.catch(() => {});

      const clearTimers = (): void => {
        if (wallTimer) {
          clearTimeout(wallTimer);
          wallTimer = undefined;
        }
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = undefined;
        }
      };

      const abortWithTimeout = (err: HarnessError): void => {
        if (timeoutError) return;
        timeoutError = err;
        clearTimers();
        runAbortController.abort(err);
        agent.abort();
        triggerTimeoutReject?.(err);
      };

      resetIdleTimer = (retryDelayMs = 0): void => {
        if (timeoutError) return;
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          abortWithTimeout(
            new HarnessError(
              `pi stalled with no activity for ${idleTimeoutMs}ms`,
              "timeout",
            ),
          );
        }, idleTimeoutMs + retryDelayMs);
        idleTimer.unref?.();
      };

      if (ctx.signal?.aborted) {
        throw new HarnessError("pi aborted", "unknown");
      }
      const onExternalAbort = (): void => {
        abortWithTimeout(new HarnessError("pi aborted", "unknown"));
      };
      ctx.signal?.addEventListener("abort", onExternalAbort, { once: true });

      // Keep wallTimer referenced so a stalled provider stream without other
      // open handles cannot exit the process early with code 0; clearTimers()
      // releases it in finally.
      const wallDeadlineMs = Date.now() + wallTimeoutMs;
      wallTimer = setTimeout(() => {
        abortWithTimeout(
          new HarnessError(`pi timed out after ${wallTimeoutMs}ms`, "timeout"),
        );
      }, wallTimeoutMs);
      resetIdleTimer();

      const thinkingRedactor = createStreamingRedactor(secrets);
      const textRedactor = createStreamingRedactor(secrets);

      const flushStreamingRedactors = (): void => {
        const trailingThinking = thinkingRedactor.flush();
        if (trailingThinking) {
          emit({ type: "reasoning", delta: trailingThinking });
        }
        const trailingText = textRedactor.flush();
        if (trailingText) {
          emit({ type: "text", delta: trailingText });
        }
      };

      const unsubscribe = agent.subscribe((event: AgentEvent) => {
        resetIdleTimer();
        switch (event.type) {
          case "turn_start": {
            turnStartMs = Date.now();
            turnToolCalls = 0;
            turnThinkingOverride = undefined;
            blockedToolCallIds.clear();
            break;
          }
          case "message_update": {
            const sub = event.assistantMessageEvent;
            if (sub.type === "thinking_delta" && sub.delta) {
              const safe = thinkingRedactor.push(sub.delta);
              if (safe) emit({ type: "reasoning", delta: safe });
            } else if (sub.type === "thinking_end") {
              const tail = thinkingRedactor.flush();
              if (tail) emit({ type: "reasoning", delta: tail });
            } else if (sub.type === "text_delta" && sub.delta) {
              const safe = textRedactor.push(sub.delta);
              if (safe) emit({ type: "text", delta: safe });
            } else if (sub.type === "text_end") {
              const tail = textRedactor.flush();
              if (tail) emit({ type: "text", delta: tail });
            }
            break;
          }
          case "tool_execution_start": {
            flushStreamingRedactors();
            const serializedArgs = serializeBounded(event.args, secrets);
            log.info("tool call", {
              name: event.toolName,
              args: scrub(serializedArgs),
            });
            emit({
              type: "tool_start",
              name: event.toolName,
              args: serializedArgs,
            });
            break;
          }
          case "tool_execution_end": {
            // pi-agent-core sets `durationMs` only when a tool actually
            // executed (not on unknown-tool, invalid-arg, truncated, or
            // beforeToolCall-blocked rejections).
            if (
              event.durationMs !== undefined &&
              !blockedToolCallIds.has(event.toolCallId)
            ) {
              turnToolCalls += 1;
            }
            const resultText = extractToolResultText(event.result, secrets);
            log.info("tool result", {
              name: event.toolName,
              isError: event.isError,
              result: scrub(resultText)?.slice(0, 300),
            });
            emit({
              type: "tool_end",
              name: event.toolName,
              result: resultText,
            });
            break;
          }
          case "turn_end": {
            flushStreamingRedactors();
            if (event.message.role === "assistant") {
              finalAssistant = event.message;
              const usageEvent = buildUsageEvent(
                event.message,
                Date.now() - turnStartMs,
              );
              if (usageEvent) {
                sessionTurns += usageEvent.turns ?? 1;
                sessionInputTokens += usageEvent.inputTokens;
                sessionOutputTokens += usageEvent.outputTokens;
                sessionCacheReadTokens += usageEvent.cacheReadTokens;
                sessionCacheWriteTokens += usageEvent.cacheWriteTokens;
                sessionReasoningTokens += usageEvent.reasoningTokens ?? 0;
                sessionTotalTokens += usageEvent.totalTokens;
                sessionCostUsd += usageEvent.costUsd ?? 0;
                const turnDurationMs = usageEvent.durationMs ?? 0;
                if (turnDurationMs > maxTurnDurationMs) {
                  maxTurnDurationMs = turnDurationMs;
                }
                const observedPrompt =
                  usageEvent.inputTokens +
                  usageEvent.cacheReadTokens +
                  usageEvent.cacheWriteTokens;
                // Guard against gateways/mocks that omit cached tokens or emit
                // placeholder input counts far below the char-based lower bound;
                // when implausible, clear the observed baseline so compaction
                // falls back to the conservative char estimator rather than
                // letting context grow unbounded.
                const minPlausiblePromptTokens = Math.floor(
                  pendingTransformEstimatedTokens * 0.25,
                );
                if (
                  event.message.stopReason !== "error" &&
                  observedPrompt > 0 &&
                  observedPrompt >= minPlausiblePromptTokens
                ) {
                  lastObservedPromptTokens = observedPrompt;
                  lastObservedMessageCount = pendingTransformMessageCount;
                  lastObservedCacheTokens =
                    usageEvent.cacheReadTokens + usageEvent.cacheWriteTokens;
                } else {
                  resetObservedPromptEstimate();
                }
                const turnCacheHitPct = computeCacheHitPct(
                  usageEvent.inputTokens,
                  usageEvent.cacheReadTokens,
                  usageEvent.cacheWriteTokens,
                );
                const executedToolCalls =
                  event.message.stopReason === "length" || inWrapUpTurn
                    ? 0
                    : turnToolCalls;
                log.info("pi turn usage", {
                  turn: turnCount > 0 ? turnCount : sessionTurns,
                  model: getActiveTraceModel(),
                  thinkingLevel: getActiveThinkingLevel(
                    getActiveResolved().model,
                  ),
                  durationMs: turnDurationMs,
                  inputTokens: usageEvent.inputTokens,
                  outputTokens: usageEvent.outputTokens,
                  cacheReadTokens: usageEvent.cacheReadTokens,
                  ...(usageEvent.cacheWriteTokens > 0
                    ? { cacheWriteTokens: usageEvent.cacheWriteTokens }
                    : {}),
                  ...(turnCacheHitPct !== undefined
                    ? { cacheHitPct: turnCacheHitPct }
                    : {}),
                  ...(usageEvent.reasoningTokens !== undefined &&
                  usageEvent.reasoningTokens > 0
                    ? { reasoningTokens: usageEvent.reasoningTokens }
                    : {}),
                  toolCalls: executedToolCalls,
                  ...(inWrapUpTurn ? { isWrapUp: true } : {}),
                  ...(inHardWrapUpTurn ? { hardWrapUp: true } : {}),
                  ...(inLengthRecoveryTurn ? { lengthRecovery: true } : {}),
                });
                emit(usageEvent);
              }
            }
            break;
          }
          default:
            break;
        }
      });

      log.debug("Running in-process pi harness", {
        provider: primary.model.provider,
        model: primary.model.id,
        api: primary.model.api,
        contextWindow: primary.model.contextWindow,
        maxTokens: primary.model.maxTokens,
        fallbackModels: candidates
          .slice(1)
          .map((c) => `${c.resolved.model.provider}/${c.resolved.model.id}`),
        cacheRetention,
        agentic,
        readOnly,
        tools: tools.map((t) => t.name),
        maxTurns,
        maxTurnThinkingChars,
        maxTurnThinkingMs,
        thinkingLevel: initialThinkingLevel,
      });

      try {
        const promptPromise = agent.prompt(ctx.userPrompt);
        void promptPromise.catch(() => {});
        await Promise.race([promptPromise, timeoutPromise]);
      } catch (err) {
        if (timeoutError) {
          const scrubbed = redactSecrets(timeoutError.message, secrets);
          emitErrorOnce(scrubbed);
          throw new HarnessError(
            scrubbed,
            timeoutError.kind,
            timeoutError.status,
          );
        }
        if (thinkingLimitError) {
          const scrubbed = redactSecrets(thinkingLimitError.message, secrets);
          emitErrorOnce(scrubbed);
          throw new HarnessError(scrubbed, thinkingLimitError.kind);
        }
        if (err instanceof HarnessError) {
          const scrubbed = redactSecrets(err.message, secrets);
          emitErrorOnce(scrubbed);
          throw new HarnessError(scrubbed, err.kind, err.status);
        }
        const rawMsg = err instanceof Error ? err.message : String(err);
        const scrubbed = redactSecrets(rawMsg, secrets);
        emitErrorOnce(scrubbed);
        throw new HarnessError(scrubbed, classifyHarnessError(scrubbed));
      } finally {
        ctx.signal?.removeEventListener("abort", onExternalAbort);
        flushStreamingRedactors();
        clearTimers();
        unsubscribe();
        if (sessionTurns > 0 || sessionTotalTokens > 0 || sessionCostUsd > 0) {
          const sessionCacheHitPct = computeCacheHitPct(
            sessionInputTokens,
            sessionCacheReadTokens,
            sessionCacheWriteTokens,
          );
          log.info("pi session usage", {
            model: getActiveTraceModel(),
            turns: sessionTurns,
            inputTokens: sessionInputTokens,
            outputTokens: sessionOutputTokens,
            cacheReadTokens: sessionCacheReadTokens,
            cacheWriteTokens: sessionCacheWriteTokens,
            ...(sessionCacheHitPct !== undefined
              ? { cacheHitPct: sessionCacheHitPct }
              : {}),
            ...(sessionReasoningTokens > 0
              ? { reasoningTokens: sessionReasoningTokens }
              : {}),
            totalTokens: sessionTotalTokens,
            durationMs: Math.max(0, Date.now() - sessionStartMs),
            ...(maxTurnDurationMs > 0 ? { maxTurnDurationMs } : {}),
            ...(sessionCostUsd > 0 ? { costUsd: sessionCostUsd } : {}),
            ...(toolMetrics.readFileCalls > 0
              ? { readFileCalls: toolMetrics.readFileCalls }
              : {}),
            ...(toolMetrics.readFilesCalls > 0
              ? {
                  readFilesCalls: toolMetrics.readFilesCalls,
                  readFilesSlices: toolMetrics.readFilesSlices,
                }
              : {}),
            ...(toolMetrics.readDedupHits > 0
              ? { readDedupHits: toolMetrics.readDedupHits }
              : {}),
            ...(toolMetrics.repoPrefixFallbacks > 0
              ? { repoPrefixFallbacks: toolMetrics.repoPrefixFallbacks }
              : {}),
            ...(sessionCompactions > 0
              ? { compactions: sessionCompactions }
              : {}),
          });
        }
      }

      if (timeoutError) {
        const scrubbed = redactSecrets(timeoutError.message, secrets);
        emitErrorOnce(scrubbed);
        throw new HarnessError(
          scrubbed,
          timeoutError.kind,
          timeoutError.status,
        );
      }

      if (thinkingLimitError) {
        const scrubbed = redactSecrets(thinkingLimitError.message, secrets);
        emitErrorOnce(scrubbed);
        throw new HarnessError(scrubbed, thinkingLimitError.kind);
      }

      if (!finalAssistant) {
        const msg = "pi finished without producing an assistant message";
        emitErrorOnce(msg);
        throw new HarnessError(msg, "unknown");
      }

      if (finalAssistant.stopReason === "error") {
        const rawErr =
          finalAssistant.errorMessage ??
          agent.state.errorMessage ??
          "pi provider request failed";
        const scrubbed = redactSecrets(rawErr, secrets);
        const kind = classifyHarnessError(scrubbed);
        emitErrorOnce(scrubbed);
        throw new HarnessError(scrubbed, kind);
      }

      if (finalAssistant.stopReason === "aborted") {
        const rawErr =
          finalAssistant.errorMessage ??
          agent.state.errorMessage ??
          "pi request aborted";
        const scrubbed = redactSecrets(rawErr, secrets);
        emitErrorOnce(scrubbed);
        throw new HarnessError(scrubbed, "unknown");
      }

      if (finalAssistant.stopReason === "length" || lengthRecoveryFailed) {
        const msg =
          "pi response was truncated at the model output token limit (stopReason=length)";
        emitErrorOnce(msg);
        throw new HarnessError(msg, "unknown");
      }

      if (maxTurnsExceeded) {
        const msg = `pi reached maxTurns (${maxTurns}) without completing a final response`;
        emitErrorOnce(msg);
        throw new HarnessError(msg, "unknown");
      }

      if (emptyTextRecoveryFailed) {
        const msg = "pi finished without producing assistant text";
        emitErrorOnce(msg);
        throw new HarnessError(msg, "unknown");
      }

      const text = redactSecrets(extractAssistantText(finalAssistant), secrets);
      if (!text.trim()) {
        const msg = "pi finished without producing assistant text";
        emitErrorOnce(msg);
        throw new HarnessError(msg, "unknown");
      }
      reportResolvedModel();
      emit({
        type: "done",
        text,
        ...(turnLimitWrapUp ? { wrapUpHit: true } : {}),
      });
      return text;
    },
  };
}

const EXCLUSION_PROVIDER_ALIASES: Readonly<Record<string, string>> = {
  gemini: "google",
  bedrock: "amazon-bedrock",
  vertex: "google-vertex",
};

const EXCLUSION_GATEWAY_PREFIXES = new Set([
  "openrouter",
  "litellm",
  "inference-net",
  "inference",
  "whip",
]);

const EXCLUSION_BARE_MODEL_PROVIDERS: readonly (readonly [RegExp, string])[] = [
  [/^claude(?:[-_.]|$)/, "anthropic"],
  [/^(?:gpt|o1|o3|o4|chatgpt)(?:[-_.]|$)/, "openai"],
  [/^gemini(?:[-_.]|$)/, "google"],
  [/^grok(?:[-_.]|$)/, "xai"],
  [/^kimi(?:[-_.]|$)/, "moonshotai"],
  [/^deepseek(?:[-_.]|$)/, "deepseek"],
  [/^glm(?:[-_.]|$)/, "zhipu"],
  [/^qwen(?:[-_.]|$)/, "qwen"],
];

function inferExclusionBareProvider(modelId: string): string | undefined {
  for (const [pattern, provider] of EXCLUSION_BARE_MODEL_PROVIDERS) {
    if (pattern.test(modelId)) return provider;
  }
  return undefined;
}

function normalizeModelIdForExclusion(raw: string): string {
  let id = raw.trim().toLowerCase();
  if (!id) return "";
  if (/^[a-z0-9._-]+:[^\s]+$/.test(id)) {
    const colon = id.indexOf(":");
    id = `${id.slice(0, colon)}/${id.slice(colon + 1)}`;
  }
  let parts = id.split("/").filter(Boolean);
  while (parts.length >= 2 && EXCLUSION_GATEWAY_PREFIXES.has(parts[0] ?? "")) {
    const remainder = parts.slice(1).join("/");
    if (parts.length >= 3 || inferExclusionBareProvider(remainder)) {
      id = remainder;
      parts = id.split("/").filter(Boolean);
    } else {
      break;
    }
  }
  const slash = id.indexOf("/");
  if (slash > 0) {
    const rawProvider = id.slice(0, slash);
    const model = id.slice(slash + 1);
    const provider = EXCLUSION_PROVIDER_ALIASES[rawProvider] ?? rawProvider;
    return `${provider}/${model}`;
  }
  const inferred = inferExclusionBareProvider(id);
  return inferred ? `${inferred}/${id}` : id;
}

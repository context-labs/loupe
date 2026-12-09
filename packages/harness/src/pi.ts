import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  Agent,
  type AgentEvent,
  type StreamFn,
  type ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import {
  clampThinkingLevel,
  createProvider,
  envApiKeyAuth,
  type Api,
  type AssistantMessage,
  type AuthContext,
  type Model,
  type Models,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";

import { HarnessError, classifyHarnessError } from "./errors";
import type { Harness, HarnessContext, WhipConfig } from "./index";
import { createPiTools } from "./pi-tools";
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
const MAX_TRACE_PAYLOAD_CHARS = 2000;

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
};

export type ResolvedPiModel = {
  readonly model: Model<Api>;
  readonly apiKey?: string;
  readonly customProvider?: WhipConfig["provider"];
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

function normalizeProviderId(raw: string): string {
  const lower = raw.trim().toLowerCase();
  return PROVIDER_ALIASES[lower] ?? lower;
}

function lookupEnvValue(
  key: string,
  ctxEnv: Record<string, string>,
): string | undefined {
  const fromCtx = ctxEnv[key];
  if (fromCtx && fromCtx.length > 0) return fromCtx;
  const fromProc = process.env[key];
  if (fromProc && fromProc.length > 0) return fromProc;
  return undefined;
}

function resolveProviderApiKey(
  providerId: string,
  ctxEnv: Record<string, string>,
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

function buildCustomModel(
  provider: WhipConfig["provider"],
  modelId: string,
): Model<"openai-completions"> {
  return {
    id: modelId,
    name: modelId,
    api: "openai-completions",
    provider: provider.name,
    baseUrl: provider.baseUrl,
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 16_384,
  };
}

function resolveBuiltinModel(
  providerId: string,
  modelId: string,
  ctxEnv: Record<string, string>,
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

  const template = catalog.getModels(providerId)[0];
  if (template) {
    return {
      model: {
        ...template,
        id: modelId,
        name: modelId,
      },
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
      maxTokens: 16_384,
    },
    apiKey: resolveProviderApiKey(providerId, ctxEnv),
  };
}

function resolveCustomModel(
  provider: WhipConfig["provider"],
  modelId: string,
  ctxEnv: Record<string, string>,
): ResolvedPiModel {
  return {
    model: buildCustomModel(provider, modelId),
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

function pickDefaultBuiltinSpec(ctxEnv: Record<string, string>): {
  readonly provider: string;
  readonly modelId: string;
} {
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
  return { provider: "anthropic", modelId: "claude-opus-4-6" };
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
  ctx: Pick<HarnessContext, "env" | "whipConfig">,
): ResolvedPiModel {
  const catalog = getCatalog();
  const spec = modelSpec?.trim();
  const whip = ctx.whipConfig;

  if (!spec) {
    if (whip) {
      const defaultId = whip.defaultModel ?? whip.models[0];
      if (defaultId) {
        return resolveCustomModel(whip.provider, defaultId, ctx.env);
      }
    }
    const fallback = pickDefaultBuiltinSpec(ctx.env);
    return resolveBuiltinModel(fallback.provider, fallback.modelId, ctx.env);
  }

  // 1. Explicit `provider:model` syntax.
  const colonIdx = spec.indexOf(":");
  if (colonIdx > 0 && colonIdx < spec.length - 1) {
    const rawPrefix = spec.slice(0, colonIdx);
    const rest = spec.slice(colonIdx + 1);
    if (whip && rawPrefix === whip.provider.name) {
      return resolveCustomModel(whip.provider, rest, ctx.env);
    }
    const normalized = normalizeProviderId(rawPrefix);
    if (catalog.getProvider(normalized)) {
      return resolveBuiltinModel(normalized, rest, ctx.env);
    }
  }

  // 2. Explicit `provider/model` syntax (and custom-provider panel entries containing `/`).
  const slashIdx = spec.indexOf("/");
  if (slashIdx > 0 && slashIdx < spec.length - 1) {
    const rawPrefix = spec.slice(0, slashIdx);
    const rest = spec.slice(slashIdx + 1);
    if (whip && rawPrefix === whip.provider.name) {
      return resolveCustomModel(whip.provider, rest, ctx.env);
    }
    if (whip && (whip.models.includes(spec) || whip.defaultModel === spec)) {
      return resolveCustomModel(whip.provider, spec, ctx.env);
    }
    const normalized = normalizeProviderId(rawPrefix);
    if (catalog.getProvider(normalized)) {
      return resolveBuiltinModel(normalized, rest, ctx.env);
    }
    if (whip) {
      return resolveCustomModel(whip.provider, spec, ctx.env);
    }
  }

  // 3. Plain model id: check whipConfig panel, well-known model family prefixes,
  //    built-in catalogs, then fall back to whipConfig provider if configured.
  if (whip && (whip.models.includes(spec) || whip.defaultModel === spec)) {
    return resolveCustomModel(whip.provider, spec, ctx.env);
  }

  const inferredProvider = inferBuiltinProviderFromPlainId(spec);
  if (inferredProvider) {
    return resolveBuiltinModel(inferredProvider, spec, ctx.env);
  }

  for (const providerId of PLAIN_SEARCH_PROVIDERS) {
    if (catalog.getModel(providerId, spec)) {
      return resolveBuiltinModel(providerId, spec, ctx.env);
    }
  }

  if (whip) {
    return resolveCustomModel(whip.provider, spec, ctx.env);
  }

  throw new HarnessError(
    `Unknown pi model "${spec}". Use "provider/model" (e.g. "anthropic/claude-opus-4-6", "openai/gpt-5.4", "google/gemini-2.5-pro") or configure a custom provider.`,
    "unknown",
  );
}

function expandHomePath(filePath: string): string {
  if (filePath === "~") return homedir();
  if (filePath.startsWith("~/") || filePath.startsWith("~\\")) {
    return join(homedir(), filePath.slice(2));
  }
  return filePath;
}

export function createPiAuthContext(
  ctxEnv: Record<string, string>,
): AuthContext {
  return {
    env: (name) => Promise.resolve(lookupEnvValue(name, ctxEnv)),
    fileExists: (filePath) =>
      Promise.resolve(existsSync(expandHomePath(filePath))),
  };
}

function createDefaultStreamFn(
  resolved: ResolvedPiModel,
  ctxEnv: Record<string, string>,
): StreamFn {
  const models = builtinModels({ authContext: createPiAuthContext(ctxEnv) });
  if (resolved.customProvider) {
    const cp = resolved.customProvider;
    models.setProvider(
      createProvider({
        id: cp.name,
        name: cp.label ?? cp.name,
        baseUrl: cp.baseUrl,
        auth: {
          apiKey: envApiKeyAuth(cp.label ?? cp.name, [cp.apiKeyEnv]),
        },
        models: [resolved.model],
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
    available: () => Promise.resolve(true),
    review: async (ctx: HarnessContext): Promise<string> => {
      const log = ctx.logger.child("pi");
      const resolved = resolvePiModel(ctx.model, ctx);

      const secrets: string[] = [
        ...envSecretValues(process.env),
        ...forwardedSecretValues(ctx.env),
      ];
      if (resolved.apiKey && resolved.apiKey.length >= MIN_SECRET_LENGTH) {
        secrets.push(resolved.apiKey);
      }

      const scrub = (s: string | undefined): string | undefined =>
        s === undefined ? undefined : redactSecrets(s, secrets);

      const traceModel =
        ctx.model ?? `${resolved.model.provider}/${resolved.model.id}`;
      const emit = (event: HarnessTraceEvent): void => {
        if (!ctx.trace) return;
        const scrubbed: HarnessTraceEvent = {
          ...event,
          ...("delta" in event ? { delta: scrub(event.delta) ?? "" } : {}),
          ...("args" in event ? { args: scrub(event.args) } : {}),
          ...("result" in event ? { result: scrub(event.result) } : {}),
          ...("text" in event ? { text: scrub(event.text) ?? "" } : {}),
          ...("error" in event ? { error: scrub(event.error) ?? "" } : {}),
          model: event.model ?? traceModel,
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
      const idleTimeoutMs =
        options?.idleTimeoutMs ??
        readTimeoutMs("LOUPE_HARNESS_IDLE_TIMEOUT_MS", DEFAULT_IDLE_TIMEOUT_MS);

      const thinkingLevel: ThinkingLevel = ctx.reasoning
        ? clampThinkingLevel(resolved.model, ctx.reasoning)
        : "off";

      const tools = createPiTools({
        workdir: ctx.workdir,
        agentic,
        readOnly,
        secrets,
        allowedReadPaths: ctx.allowedReadPaths,
      });

      const baseStreamFn =
        options?.streamFn ?? createDefaultStreamFn(resolved, ctx.env);

      let turnCount = 0;
      let maxTurnsExceeded = false;
      let finalAssistant: AssistantMessage | undefined;
      let timeoutError: HarnessError | undefined;
      let errorEmitted = false;

      const emitErrorOnce = (message: string): void => {
        if (errorEmitted) return;
        errorEmitted = true;
        emit({ type: "error", error: message });
      };

      const runAbortController = new AbortController();

      const streamFn: StreamFn = (model, context, streamOptions) => {
        const combinedSignal = streamOptions?.signal
          ? AbortSignal.any([streamOptions.signal, runAbortController.signal])
          : runAbortController.signal;
        return baseStreamFn(model, context, {
          ...streamOptions,
          signal: combinedSignal,
        });
      };

      const agent = new Agent({
        initialState: {
          systemPrompt: ctx.systemPrompt,
          model: resolved.model,
          thinkingLevel,
          tools,
        },
        streamFn,
        getApiKey: () => resolved.apiKey,
        sessionId: ctx.cacheKey,
        toolExecution: readOnly ? "parallel" : "sequential",
        prepareRequest: () => {
          turnCount += 1;
        },
        beforeToolCall: async () => {
          if (turnCount >= maxTurns) {
            maxTurnsExceeded = true;
            return {
              block: true,
              reason: `Turn limit (${maxTurns}) reached; stop calling tools and return your final response.`,
              terminate: true,
            };
          }
          return undefined;
        },
        finishTurn: () => {
          if (turnCount >= maxTurns) {
            return { action: "end" };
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

      const resetIdleTimer = (): void => {
        if (timeoutError) return;
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          abortWithTimeout(
            new HarnessError(
              `pi stalled with no activity for ${idleTimeoutMs}ms`,
              "timeout",
            ),
          );
        }, idleTimeoutMs);
        idleTimer.unref?.();
      };

      // Keep wallTimer referenced so a stalled provider stream without other
      // open handles cannot exit the process early with code 0; clearTimers()
      // releases it in finally.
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
            }
            break;
          }
          default:
            break;
        }
      });

      log.debug("Running in-process pi harness", {
        provider: resolved.model.provider,
        model: resolved.model.id,
        api: resolved.model.api,
        agentic,
        readOnly,
        tools: tools.map((t) => t.name),
        maxTurns,
        thinkingLevel,
      });

      try {
        const promptPromise = agent.prompt(ctx.userPrompt);
        void promptPromise.catch(() => {});
        await Promise.race([promptPromise, timeoutPromise]);
      } catch (err) {
        if (timeoutError) {
          const scrubbed = redactSecrets(timeoutError.message, secrets);
          emitErrorOnce(scrubbed);
          throw new HarnessError(scrubbed, "timeout");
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
        flushStreamingRedactors();
        clearTimers();
        unsubscribe();
      }

      if (timeoutError) {
        const scrubbed = redactSecrets(timeoutError.message, secrets);
        emitErrorOnce(scrubbed);
        throw new HarnessError(scrubbed, "timeout");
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

      if (finalAssistant.stopReason === "length") {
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

      const text = redactSecrets(extractAssistantText(finalAssistant), secrets);
      if (!text.trim()) {
        const msg = "pi finished without producing assistant text";
        emitErrorOnce(msg);
        throw new HarnessError(msg, "unknown");
      }
      emit({ type: "done", text });
      return text;
    },
  };
}

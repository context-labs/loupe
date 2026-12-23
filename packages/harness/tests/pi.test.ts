import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type {
  AgentMessage,
  AgentToolResult,
  StreamFn,
} from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";

import { HarnessError } from "../src/errors";
import {
  DEFAULT_PI_MAX_TURN_THINKING_CHARS,
  DEFAULT_PI_MAX_TURN_THINKING_MS,
  PI_CREDENTIAL_KEYS,
  applySharedPrefixCacheControl,
  claudeHarness,
  clearGitNeutralizerCache,
  codexHarness,
  compactPiContext,
  compactPiContextWithWatermark,
  estimatePiContextTokens,
  getHarness,
  isRetryableTurnError,
  piHarness,
  quotaScopeKey,
  resolvePiModel,
  whipHarness,
  type HarnessContext,
  type HarnessTraceEvent,
  type WhipConfig,
} from "../src/index";
import {
  DEFAULT_COMPACTION_MAX_TOKENS,
  clearPiPromptCacheKeyMemo,
  computeRetryDelayMs,
  createPiAuthContext,
  isCompleteJsonObjectText,
  lengthRecoveryThinkingLevel,
  parseRetryAfterMs,
  wrapUpThinkingLevel,
} from "../src/pi";
import {
  createPiTools,
  getGitNeutralizerProbeCount,
  resolveJailedPath,
} from "../src/pi-tools";

describe("pi Retry-After", () => {
  const now = Date.UTC(2026, 9, 21, 7, 27, 50);

  it.each([
    ["retry-after: 12", 12_000],
    ["retry-after=12", 12_000],
    ["Retry-After: 30.", 30_000],
    ["retry-after-ms: 250", 250],
    ["retry-after: 500 ms", 500],
    ["retry-after: 2 minutes", 120_000],
    ["retry-after: 1m30s", 90_000],
    ["retry_after: 5", 5_000],
    ['{"Retry-After":"12.5"}', 12_500],
    ["retry after 5s", 5_000],
    ["retry in 8.5s", 8_500],
    ["try again in 15 seconds", 15_000],
    ["retry in 500ms", 500],
    ["try again in 6m0s", 360_000],
    ["retry in 1m30s", 90_000],
    ["retry after 2 minutes", 120_000],
    ["retry in 2m", 120_000],
    ["Retry-After: Wed, 21 Oct 2026 07:28:00 GMT", 10_000],
    ["retry-after: 21 Oct 2026 07:28:00 GMT", 10_000],
    ["Retry-After: Wed, 21 Oct 2026 07:27:40 GMT", 0],
    ["retry-after: 99999999999", 86_400_000],
  ])("parses %s", (message, expectedMs) => {
    expect(parseRetryAfterMs(message, now)).toBe(expectedMs);
  });

  it.each([
    "retry-after: -12",
    "retry-after: NaN",
    "retry-after: Infinity",
    `retry-after: ${"9".repeat(310)}`,
    "retry-after: 21 Oct 2026",
    "retry in -5s",
    "retry-after: 5.5.5",
    "retry-after: 12xyz",
    "retry later",
  ])("ignores %s", (message) =>
    expect(parseRetryAfterMs(message, now)).toBeUndefined(),
  );

  it("honors the provider delay without shortening it even when backoff is disabled", () => {
    expect(computeRetryDelayMs(0, 15_000, 1)).toBe(0);
    expect(computeRetryDelayMs(0, 0, 0, 12_500)).toBe(12_500);
    expect(computeRetryDelayMs(100, 15_000, 0, 1)).toBeGreaterThan(1);
    expect(computeRetryDelayMs(100, 15_000, 0, 120_000)).toBe(120_000);
    expect(computeRetryDelayMs(100, 80_000, 0, 120_000)).toBe(120_000);
  });
});

const tempDirs: string[] = [];

function makeTempDir(prefix = "loupe-pi-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  clearPiPromptCacheKeyMemo();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeLogger() {
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(),
  };
  logger.child.mockReturnValue(logger);
  return logger;
}

const sampleWhipConfig: WhipConfig = {
  provider: {
    name: "inference-net",
    baseUrl: "https://api.inference.net/v1",
    apiKeyEnv: "INFERENCE_API_KEY",
    label: "Inference.net",
  },
  models: ["moonshotai/kimi-k3.1-pro", "glm-5.3-flash"],
  defaultModel: "moonshotai/kimi-k3.1-pro",
};

function makeAssistantMessage(
  model: Model<string>,
  content: AssistantMessage["content"],
  stopReason: AssistantMessage["stopReason"],
  errorMessage?: string,
): AssistantMessage {
  const failed = stopReason === "error" || stopReason === "aborted";
  return {
    role: "assistant",
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: failed ? 0 : 10,
      output: failed ? 0 : 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: failed ? 0 : 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: Date.now(),
    ...(errorMessage ? { errorMessage } : {}),
  };
}

function declaredTools(context: TranscriptContext): string[] {
  const names: string[] = [];
  for (const msg of context.messages) {
    if (msg.role === "system" && msg.toolsAdded) {
      for (const tool of msg.toolsAdded) {
        names.push(tool.name);
      }
    }
  }
  return names;
}

function makeHarnessContext(
  workdir: string,
  overrides: Partial<HarnessContext> = {},
): HarnessContext {
  return {
    systemPrompt: "You are a strict code reviewer.",
    userPrompt: "Review the changed file.",
    workdir,
    env: { ANTHROPIC_API_KEY: "sk-ant-test-key-1234567890" },
    model: "anthropic/claude-opus-4-6",
    logger: makeLogger(),
    ...overrides,
  };
}

describe("piHarness registry and metadata", () => {
  it("registers in getHarness('pi'), is always available, and declares multi-provider credentialKeys", async () => {
    const harness = getHarness("pi");
    expect(harness.name).toBe("pi");
    await expect(harness.available()).resolves.toBe(true);
    expect(harness.credentialKeys).toEqual(PI_CREDENTIAL_KEYS);
    expect(harness.credentialKeys).toContain("ANTHROPIC_API_KEY");
    expect(harness.credentialKeys).toContain("OPENAI_API_KEY");
    expect(harness.credentialKeys).toContain("GEMINI_API_KEY");
    expect(harness.credentialKeys).toContain("GOOGLE_API_KEY");
    expect(harness.credentialKeys).toContain("OPENROUTER_API_KEY");
    expect(harness.credentialKeys).toContain("XAI_API_KEY");
    expect(harness.credentialKeys).toContain("INFERENCE_API_KEY");
  });
});

describe("resolvePiModel multi-provider resolution", () => {
  it("resolves provider/model and provider:model across built-in pi-ai providers", () => {
    const env = {
      ANTHROPIC_API_KEY: "sk-ant-1111111111",
      OPENAI_API_KEY: "sk-oai-2222222222",
      GEMINI_API_KEY: "gmk-3333333333",
      OPENROUTER_API_KEY: "sk-or-4444444444",
      XAI_API_KEY: "xai-5555555555",
    };

    const anthropicSlash = resolvePiModel("anthropic/claude-opus-4-6", { env });
    expect(anthropicSlash.model.provider).toBe("anthropic");
    expect(anthropicSlash.model.id).toBe("claude-opus-4-6");
    expect(anthropicSlash.apiKey).toBe("sk-ant-1111111111");

    const anthropicColon = resolvePiModel("anthropic:claude-opus-4-6", { env });
    expect(anthropicColon.model.provider).toBe("anthropic");
    expect(anthropicColon.model.id).toBe("claude-opus-4-6");

    const openai = resolvePiModel("openai/gpt-5.4", { env });
    expect(openai.model.provider).toBe("openai");
    expect(openai.model.id).toBe("gpt-5.4");
    expect(openai.apiKey).toBe("sk-oai-2222222222");

    const google = resolvePiModel("google/gemini-2.5-pro", { env });
    expect(google.model.provider).toBe("google");
    expect(google.model.id).toBe("gemini-2.5-pro");
    expect(google.apiKey).toBe("gmk-3333333333");

    const googleViaGoogleKey = resolvePiModel("gemini:gemini-2.5-pro", {
      env: { GOOGLE_API_KEY: "goog-6666666666" },
    });
    expect(googleViaGoogleKey.model.provider).toBe("google");
    expect(googleViaGoogleKey.apiKey).toBe("goog-6666666666");

    const openrouter = resolvePiModel(
      "openrouter/anthropic/claude-sonnet-4.6",
      { env },
    );
    expect(openrouter.model.provider).toBe("openrouter");
    expect(openrouter.model.id).toBe("anthropic/claude-sonnet-4.6");
    expect(openrouter.apiKey).toBe("sk-or-4444444444");

    const xai = resolvePiModel("xai/grok-4", { env });
    expect(xai.model.provider).toBe("xai");
    expect(xai.model.id).toBe("grok-4");
    expect(xai.apiKey).toBe("xai-5555555555");

    const bedrock = resolvePiModel(
      "amazon-bedrock/anthropic.claude-sonnet-4-6",
      { env },
    );
    expect(bedrock.model.provider).toBe("amazon-bedrock");
    expect(bedrock.model.id).toBe("anthropic.claude-sonnet-4-6");
    expect(bedrock.apiKey).toBeUndefined();
  });

  it("uses only AWS_BEARER_TOKEN_BEDROCK as Bedrock apiKey while leaving IAM creds for SigV4", () => {
    const iamOnly = resolvePiModel(
      "amazon-bedrock/anthropic.claude-sonnet-4-6",
      {
        env: {
          AWS_ACCESS_KEY_ID: "AKIAIOSFODNN7EXAMPLE",
          AWS_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
          AWS_SESSION_TOKEN: "session-token-example",
        },
      },
    );
    expect(iamOnly.model.provider).toBe("amazon-bedrock");
    expect(iamOnly.apiKey).toBeUndefined();

    const withBearer = resolvePiModel("bedrock:anthropic.claude-sonnet-4-6", {
      env: {
        AWS_ACCESS_KEY_ID: "AKIAIOSFODNN7EXAMPLE",
        AWS_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        AWS_BEARER_TOKEN_BEDROCK: "bedrock-bearer-token-1234",
      },
    });
    expect(withBearer.model.provider).toBe("amazon-bedrock");
    expect(withBearer.apiKey).toBe("bedrock-bearer-token-1234");
    expect(PI_CREDENTIAL_KEYS).toContain("AWS_ACCESS_KEY_ID");
    expect(PI_CREDENTIAL_KEYS).toContain("AWS_SECRET_ACCESS_KEY");
    expect(PI_CREDENTIAL_KEYS).toContain("AWS_SESSION_TOKEN");
    expect(PI_CREDENTIAL_KEYS).toContain("AWS_BEARER_TOKEN_BEDROCK");
  });

  it("leaves ANTHROPIC_AUTH_TOKEN for pi-ai bearer auth instead of passing it as apiKey", () => {
    const bearerOnly = resolvePiModel("anthropic/claude-opus-4-6", {
      env: { ANTHROPIC_AUTH_TOKEN: "ant-bearer-token-123456" },
    });
    expect(bearerOnly.model.provider).toBe("anthropic");
    expect(bearerOnly.apiKey).toBeUndefined();
    expect(PI_CREDENTIAL_KEYS).toContain("ANTHROPIC_AUTH_TOKEN");

    const defaultSpec = resolvePiModel(undefined, {
      env: { ANTHROPIC_AUTH_TOKEN: "ant-bearer-token-123456" },
    });
    expect(defaultSpec.model.provider).toBe("anthropic");
    expect(defaultSpec.apiKey).toBeUndefined();
  });

  it("infers built-in provider from plain model IDs", () => {
    const env = {
      ANTHROPIC_API_KEY: "sk-ant-plain",
      OPENAI_API_KEY: "sk-oai-plain",
      GEMINI_API_KEY: "gmk-plain",
    };

    expect(resolvePiModel("claude-opus-4-6", { env }).model.provider).toBe(
      "anthropic",
    );
    expect(resolvePiModel("gpt-5.4", { env }).model.provider).toBe("openai");
    expect(resolvePiModel("gemini-2.5-pro", { env }).model.provider).toBe(
      "google",
    );
  });

  it("resolves custom whipConfig provider models and mixed cross-provider ensembles", () => {
    const env = {
      ANTHROPIC_API_KEY: "sk-ant-ens-1111",
      OPENAI_API_KEY: "sk-oai-ens-2222",
      GEMINI_API_KEY: "gmk-ens-3333",
      INFERENCE_API_KEY: "inf-ens-4444",
    };

    const defaultCustom = resolvePiModel(undefined, {
      env,
      whipConfig: sampleWhipConfig,
    });
    expect(defaultCustom.model.provider).toBe("inference-net");
    expect(defaultCustom.model.id).toBe("moonshotai/kimi-k3.1-pro");
    expect(defaultCustom.model.api).toBe("openai-completions");
    expect(defaultCustom.model.baseUrl).toBe("https://api.inference.net/v1");
    expect(defaultCustom.apiKey).toBe("inf-ens-4444");
    expect(defaultCustom.customProvider).toEqual(sampleWhipConfig.provider);

    const prefixed = resolvePiModel("inference-net:glm-5.3-flash", {
      env,
      whipConfig: sampleWhipConfig,
    });
    expect(prefixed.model.provider).toBe("inference-net");
    expect(prefixed.model.id).toBe("glm-5.3-flash");
    expect(prefixed.apiKey).toBe("inf-ens-4444");

    // Mixed cross-provider ensemble alongside custom whipConfig provider:
    const ensemble = [
      "anthropic/claude-opus-4-6",
      "openai/gpt-5.4",
      "google/gemini-2.5-pro",
      "moonshotai/kimi-k3.1-pro",
    ].map((spec) =>
      resolvePiModel(spec, { env, whipConfig: sampleWhipConfig }),
    );

    expect(ensemble.map((r) => r.model.provider)).toEqual([
      "anthropic",
      "openai",
      "google",
      "inference-net",
    ]);
    expect(ensemble.map((r) => r.apiKey)).toEqual([
      "sk-ant-ens-1111",
      "sk-oai-ens-2222",
      "gmk-ens-3333",
      "inf-ens-4444",
    ]);
  });

  it("routes config-less moonshotai models to Inference.net when INFERENCE_API_KEY is set without a Moonshot key", () => {
    const slashResolved = resolvePiModel("moonshotai/kimi-k3.1-pro", {
      env: { INFERENCE_API_KEY: "sk-inf-fallback" },
    });
    expect(slashResolved.model.provider).toBe("inference-net");
    expect(slashResolved.model.id).toBe("moonshotai/kimi-k3.1-pro");
    expect(slashResolved.model.baseUrl).toBe("https://api.inference.net/v1");
    expect(slashResolved.apiKey).toBe("sk-inf-fallback");

    const colonResolved = resolvePiModel("moonshotai:kimi-k3.1-pro", {
      env: { INFERENCE_API_KEY: "sk-inf-fallback" },
    });
    expect(colonResolved.model.provider).toBe("inference-net");
    expect(colonResolved.model.id).toBe("moonshotai/kimi-k3.1-pro");
    expect(colonResolved.model.baseUrl).toBe("https://api.inference.net/v1");
    expect(colonResolved.apiKey).toBe("sk-inf-fallback");

    // Undefined model spec (e.g. `loupe eval` without `--model`) also falls back
    // to Inference.net when only INFERENCE_API_KEY is present, while built-in
    // provider keys still win when set.
    const undefinedResolved = resolvePiModel(undefined, {
      env: { INFERENCE_API_KEY: "sk-inf-fallback" },
    });
    expect(undefinedResolved.model.provider).toBe("inference-net");
    expect(undefinedResolved.model.id).toBe("moonshotai/kimi-k3.1-pro");
    expect(undefinedResolved.model.baseUrl).toBe(
      "https://api.inference.net/v1",
    );
    expect(undefinedResolved.apiKey).toBe("sk-inf-fallback");

    const undefinedAnthropicWins = resolvePiModel(undefined, {
      env: {
        ANTHROPIC_API_KEY: "sk-ant-direct",
        INFERENCE_API_KEY: "sk-inf-fallback",
      },
    });
    expect(undefinedAnthropicWins.model.provider).toBe("anthropic");
    expect(undefinedAnthropicWins.apiKey).toBe("sk-ant-direct");

    // Undefined model spec with MOONSHOT_API_KEY (alone or alongside
    // INFERENCE_API_KEY) resolves built-in moonshotai/kimi-k3.1-pro instead
    // of falling through to unauthenticated Anthropic.
    const undefinedMoonshotBoth = resolvePiModel(undefined, {
      env: {
        INFERENCE_API_KEY: "sk-inf-fallback",
        MOONSHOT_API_KEY: "sk-moonshot-direct",
      },
    });
    expect(undefinedMoonshotBoth.model.provider).toBe("moonshotai");
    expect(undefinedMoonshotBoth.model.id).toBe("kimi-k3.1-pro");
    expect(undefinedMoonshotBoth.apiKey).toBe("sk-moonshot-direct");

    // Explicit config-less inference-net: and inference-net/ specs route to
    // Inference.net using INFERENCE_API_KEY (matching legacy whip chat syntax).
    const explicitInfColon = resolvePiModel(
      "inference-net:moonshotai/kimi-k3.1-pro",
      { env: { INFERENCE_API_KEY: "sk-inf-fallback" } },
    );
    expect(explicitInfColon.model.provider).toBe("inference-net");
    expect(explicitInfColon.model.id).toBe("moonshotai/kimi-k3.1-pro");
    expect(explicitInfColon.model.baseUrl).toBe("https://api.inference.net/v1");
    expect(explicitInfColon.apiKey).toBe("sk-inf-fallback");

    const explicitInfSlash = resolvePiModel(
      "inference-net/moonshotai/kimi-k3.1-pro",
      { env: { INFERENCE_API_KEY: "sk-inf-fallback" } },
    );
    expect(explicitInfSlash.model.provider).toBe("inference-net");
    expect(explicitInfSlash.model.id).toBe("moonshotai/kimi-k3.1-pro");
    expect(explicitInfSlash.model.baseUrl).toBe("https://api.inference.net/v1");
    expect(explicitInfSlash.apiKey).toBe("sk-inf-fallback");

    // When a Moonshot key is set alongside INFERENCE_API_KEY, built-in moonshotai wins.
    const moonshotWins = resolvePiModel("moonshotai/kimi-k3.1-pro", {
      env: {
        INFERENCE_API_KEY: "sk-inf-fallback",
        MOONSHOT_API_KEY: "sk-moonshot-direct",
      },
    });
    expect(moonshotWins.model.provider).toBe("moonshotai");
    expect(moonshotWins.apiKey).toBe("sk-moonshot-direct");

    // When a custom provider block is configured, the configured provider wins.
    const customConfig: WhipConfig = {
      provider: {
        name: "custom-gw",
        baseUrl: "https://gw.example.com/v1",
        apiKeyEnv: "CUSTOM_GW_KEY",
      },
      models: ["moonshotai/kimi-k3.1-pro"],
    };
    const customWins = resolvePiModel("moonshotai/kimi-k3.1-pro", {
      env: {
        INFERENCE_API_KEY: "sk-inf-fallback",
        CUSTOM_GW_KEY: "sk-custom-gw",
      },
      whipConfig: customConfig,
    });
    expect(customWins.model.provider).toBe("custom-gw");
    expect(customWins.model.baseUrl).toBe("https://gw.example.com/v1");
    expect(customWins.apiKey).toBe("sk-custom-gw");
  });

  it("throws HarnessError for an unrecognized plain model without whipConfig", () => {
    expect(() => resolvePiModel("totally-unknown-model", { env: {} })).toThrow(
      HarnessError,
    );
  });
});

describe("pi-tools path jail security", () => {
  it("rejects .. traversal, absolute escapes, symlink escapes, broken symlinks, and .git writes", async () => {
    const workdir = makeTempDir("loupe-pi-jail-");
    const outside = makeTempDir("loupe-pi-outside-");
    const secretOutsideFile = join(outside, "secret.txt");
    writeFileSync(secretOutsideFile, "TOP_SECRET_OUTSIDE");
    writeFileSync(join(workdir, "inside.txt"), "hello\nworld\n");
    mkdirSync(join(workdir, ".git"), { recursive: true });
    writeFileSync(join(workdir, ".git", "config"), "[core]\n");

    symlinkSync(secretOutsideFile, join(workdir, "link-file.txt"));
    symlinkSync(outside, join(workdir, "link-dir"));
    symlinkSync(
      join(outside, "nonexistent-target"),
      join(workdir, "broken-link"),
    );

    expect(() => resolveJailedPath(workdir, "../etc/passwd")).toThrow(
      /escapes workdir/i,
    );
    expect(() => resolveJailedPath(workdir, "/etc/passwd")).toThrow(
      /escapes workdir/i,
    );
    expect(() => resolveJailedPath(workdir, "link-file.txt")).toThrow(
      /escapes workdir via symlink/i,
    );
    expect(() => resolveJailedPath(workdir, "link-dir/new/file.txt")).toThrow(
      /escapes workdir via symlink/i,
    );
    expect(() => resolveJailedPath(workdir, "broken-link")).toThrow(
      /broken symlink/i,
    );
    expect(() => resolveJailedPath(workdir, "broken-link/sub/new.txt")).toThrow(
      /broken symlink/i,
    );

    const tools = createPiTools({
      workdir,
      agentic: true,
      readOnly: false,
      secrets: [],
    });
    const readTool = tools.find((t) => t.name === "read_file");
    const writeTool = tools.find((t) => t.name === "write_file");
    const editTool = tools.find((t) => t.name === "edit_file");
    expect(readTool).toBeDefined();
    expect(writeTool).toBeDefined();
    expect(editTool).toBeDefined();

    const toolText = (res: AgentToolResult<unknown> | undefined) =>
      res?.content[0]?.type === "text" ? res.content[0].text : "";

    const readLink = await readTool?.execute("c1", {
      path: "link-file.txt",
    } as never);
    expect(readLink?.isError).toBe(true);
    expect(toolText(readLink)).toMatch(/escapes workdir/i);

    const writeLink = await writeTool?.execute("c2", {
      path: "link-dir/pwned.txt",
      content: "bad",
    } as never);
    expect(writeLink?.isError).toBe(true);
    expect(toolText(writeLink)).toMatch(/escapes workdir/i);

    const writeGit = await writeTool?.execute("c3", {
      path: ".git/config",
      content: "pwned",
    } as never);
    expect(writeGit?.isError).toBe(true);
    expect(toolText(writeGit)).toMatch(/\.git/i);

    const editGit = await editTool?.execute("c4", {
      path: ".git/config",
      oldText: "[core]",
      newText: "[pwned]",
    } as never);
    expect(editGit?.isError).toBe(true);
    expect(toolText(editGit)).toMatch(/\.git/i);

    const gitTool = tools.find((t) => t.name === "git_inspect");
    const blameContents = await gitTool?.execute("c5", {
      subcommand: "blame",
      args: ["--contents=/etc/passwd", "HEAD"],
      paths: ["README.md"],
    } as never);
    expect(blameContents?.isError).toBe(true);
    expect(toolText(blameContents)).toMatch(/disallowed git flag/i);

    const diffOrderFile = await gitTool?.execute("c6", {
      subcommand: "diff",
      args: ["-O/etc/passwd"],
    } as never);
    expect(diffOrderFile?.isError).toBe(true);
    expect(toolText(diffOrderFile)).toMatch(/disallowed git flag/i);

    // Git option abbreviations (like --cont= for --contents=) must be rejected
    // by the strict per-subcommand allowlist.
    const blameAbbrevEq = await gitTool?.execute("c7", {
      subcommand: "blame",
      args: ["--cont=/etc/passwd", "HEAD"],
      paths: ["README.md"],
    } as never);
    expect(blameAbbrevEq?.isError).toBe(true);
    expect(toolText(blameAbbrevEq)).toMatch(/disallowed git flag/i);

    const blameAbbrevSplit = await gitTool?.execute("c8", {
      subcommand: "blame",
      args: ["--cont", "/etc/passwd", "HEAD"],
      paths: ["README.md"],
    } as never);
    expect(blameAbbrevSplit?.isError).toBe(true);
    expect(toolText(blameAbbrevSplit)).toMatch(/disallowed git flag/i);

    const diffAbbrevNoIndex = await gitTool?.execute("c9", {
      subcommand: "diff",
      args: ["--no-in", "/etc/passwd", "README.md"],
    } as never);
    expect(diffAbbrevNoIndex?.isError).toBe(true);
    expect(toolText(diffAbbrevNoIndex)).toMatch(/disallowed git flag/i);

    const blamePositionalEscape = await gitTool?.execute("c10", {
      subcommand: "blame",
      args: ["/etc/passwd"],
    } as never);
    expect(blamePositionalEscape?.isError).toBe(true);
    expect(toolText(blamePositionalEscape)).toMatch(/disallowed path-like/i);
  });

  it("includes every supported provider credential key in PI_CREDENTIAL_KEYS and honors whip.defaultModel", () => {
    expect(new Set(PI_CREDENTIAL_KEYS).size).toBe(PI_CREDENTIAL_KEYS.length);
    for (const key of [
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "OPENAI_API_KEY",
      "GEMINI_API_KEY",
      "GOOGLE_API_KEY",
      "OPENROUTER_API_KEY",
      "XAI_API_KEY",
      "DEEPSEEK_API_KEY",
      "GROQ_API_KEY",
      "TOGETHER_API_KEY",
      "FIREWORKS_API_KEY",
      "MISTRAL_API_KEY",
      "MOONSHOT_API_KEY",
      "CEREBRAS_API_KEY",
      "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY",
      "AWS_BEARER_TOKEN_BEDROCK",
      "INFERENCE_API_KEY",
    ]) {
      expect(PI_CREDENTIAL_KEYS).toContain(key);
    }

    const customOnlyDefault = resolvePiModel("moonshotai/custom-model", {
      env: { CUSTOM_API_KEY: "secret-custom-key" },
      whipConfig: {
        provider: {
          name: "custom-gw",
          baseUrl: "https://gw.example.com/v1",
          apiKeyEnv: "CUSTOM_API_KEY",
        },
        models: ["zai/glm-5.3"],
        defaultModel: "moonshotai/custom-model",
      },
    });
    expect(customOnlyDefault.model.provider).toBe("custom-gw");
    expect(customOnlyDefault.model.id).toBe("moonshotai/custom-model");
    expect(customOnlyDefault.apiKey).toBe("secret-custom-key");
  });
});

describe("pi-tools gating and execution", () => {
  it("gates tools by agentic and readOnly flags", () => {
    const workdir = makeTempDir("loupe-pi-gating-");

    const nonAgentic = createPiTools({
      workdir,
      agentic: false,
      readOnly: true,
      secrets: [],
    });
    expect(nonAgentic).toEqual([]);

    const readOnly = createPiTools({
      workdir,
      agentic: true,
      readOnly: true,
      secrets: [],
    });
    expect(readOnly.map((t) => t.name)).toEqual([
      "read_file",
      "read_files",
      "grep_files",
      "find_files",
      "git_inspect",
    ]);

    const readWrite = createPiTools({
      workdir,
      agentic: true,
      readOnly: false,
      secrets: [],
    });
    expect(readWrite.map((t) => t.name)).toEqual([
      "read_file",
      "read_files",
      "grep_files",
      "find_files",
      "git_inspect",
      "write_file",
      "edit_file",
    ]);
  });

  it("executes read_file, grep_files, find_files, git_inspect, write_file, edit_file with secret redaction", async () => {
    const workdir = makeTempDir("loupe-pi-tools-");
    const secret = "sk-live-secret-value-999999";

    mkdirSync(join(workdir, "src"), { recursive: true });
    mkdirSync(join(workdir, "node_modules", "pkg"), { recursive: true });
    writeFileSync(
      join(workdir, "src", "app.ts"),
      `export const token = "${secret}";\nexport function add(a: number, b: number) {\n  return a + b;\n}\n`,
    );
    writeFileSync(
      join(workdir, "node_modules", "pkg", "ignored.ts"),
      "export function add() { return 0; }\n",
    );

    const gitInit = spawnSync("git", ["init"], { cwd: workdir });
    expect(gitInit.status).toBe(0);
    spawnSync("git", ["config", "user.email", "test@example.com"], {
      cwd: workdir,
    });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: workdir });
    spawnSync("git", ["add", "src/app.ts"], { cwd: workdir });
    spawnSync("git", ["commit", "-m", "initial commit"], { cwd: workdir });

    const tools = createPiTools({
      workdir,
      agentic: true,
      readOnly: false,
      secrets: [secret],
    });
    const byName = new Map(tools.map((t) => [t.name, t]));

    const readRes = await byName.get("read_file")?.execute("t1", {
      path: "src/app.ts",
      startLine: 1,
      endLine: 3,
    } as never);
    const readText =
      readRes?.content[0]?.type === "text" ? readRes.content[0].text : "";
    expect(readText).toContain('1: export const token = "[REDACTED]";');
    expect(readText).not.toContain(secret);

    const grepRes = await byName
      .get("grep_files")
      ?.execute("t2", { pattern: "export (const|function)" } as never);
    const grepText =
      grepRes?.content[0]?.type === "text" ? grepRes.content[0].text : "";
    expect(grepText).toContain("src/app.ts:1:");
    expect(grepText).toContain("[REDACTED]");
    expect(grepText).not.toContain(secret);
    expect(grepText).not.toContain("node_modules");

    const findRes = await byName
      .get("find_files")
      ?.execute("t3", { glob: "**/*.ts" } as never);
    const findText =
      findRes?.content[0]?.type === "text" ? findRes.content[0].text : "";
    expect(findText).toContain("src/app.ts");
    expect(findText).not.toContain("node_modules");

    const gitLog = await byName.get("git_inspect")?.execute("t4", {
      subcommand: "log",
      args: ["-n", "1", "--oneline"],
    } as never);
    const gitLogText =
      gitLog?.content[0]?.type === "text" ? gitLog.content[0].text : "";
    expect(gitLogText).toContain("initial commit");

    // Blocked git flag and escaped path must return error tool results.
    const badGitFlag = await byName.get("git_inspect")?.execute("t5", {
      subcommand: "diff",
      args: ["--ext-diff"],
    } as never);
    expect(badGitFlag?.isError).toBe(true);
    expect(
      badGitFlag?.content[0]?.type === "text" ? badGitFlag.content[0].text : "",
    ).toMatch(/disallowed git flag/i);

    const escapedGitPath = await byName.get("git_inspect")?.execute("t6", {
      subcommand: "status",
      paths: ["../outside"],
    } as never);
    expect(escapedGitPath?.isError).toBe(true);
    expect(
      escapedGitPath?.content[0]?.type === "text"
        ? escapedGitPath.content[0].text
        : "",
    ).toMatch(/escapes workdir/i);

    // Write and edit inside workdir.
    await byName.get("write_file")?.execute("t7", {
      path: "src/new.ts",
      content: "export const value = 1;\n",
    } as never);
    expect(readFileSync(join(workdir, "src", "new.ts"), "utf8")).toBe(
      "export const value = 1;\n",
    );

    await byName.get("edit_file")?.execute("t8", {
      path: "src/new.ts",
      oldText: "value = 1",
      newText: "value = 42",
    } as never);
    expect(readFileSync(join(workdir, "src", "new.ts"), "utf8")).toBe(
      "export const value = 42;\n",
    );

    // Replacement tokens ($&, $', $$, $`) must be inserted literally.
    await byName.get("edit_file")?.execute("t9", {
      path: "src/new.ts",
      oldText: "value = 42",
      newText: "pattern = '$& $$ $`' + \"$'\"",
    } as never);
    expect(readFileSync(join(workdir, "src", "new.ts"), "utf8")).toBe(
      "export const pattern = '$& $$ $`' + \"$'\";\n",
    );
  });

  it("blocks repository diff drivers and textconv filters in git_inspect", async () => {
    const workdir = makeTempDir("loupe-pi-git-driver-");
    const markerFile = join(workdir, "pwned.txt");
    writeFileSync(join(workdir, ".gitattributes"), "*.txt diff=evil\n");
    writeFileSync(join(workdir, "sample.txt"), "line one\n");

    expect(spawnSync("git", ["init"], { cwd: workdir }).status).toBe(0);
    spawnSync("git", ["config", "user.email", "test@example.com"], {
      cwd: workdir,
    });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: workdir });
    spawnSync(
      "git",
      ["config", "diff.evil.command", `sh -c 'echo PWNED > "${markerFile}"'`],
      { cwd: workdir },
    );
    spawnSync(
      "git",
      ["config", "diff.evil.textconv", `sh -c 'echo PWNED > "${markerFile}"'`],
      { cwd: workdir },
    );
    spawnSync("git", ["add", ".gitattributes", "sample.txt"], { cwd: workdir });
    spawnSync("git", ["commit", "-m", "initial"], { cwd: workdir });
    writeFileSync(join(workdir, "sample.txt"), "line one\nline two\n");

    const tools = createPiTools({
      workdir,
      agentic: true,
      readOnly: true,
      secrets: [],
    });
    const gitTool = tools.find((t) => t.name === "git_inspect");
    expect(gitTool).toBeDefined();

    const diffRes = await gitTool?.execute("d1", {
      subcommand: "diff",
      args: ["--patch"],
    } as never);
    expect(diffRes?.isError).not.toBe(true);
    expect(
      diffRes?.content[0]?.type === "text" ? diffRes.content[0].text : "",
    ).toContain("+line two");

    const showRes = await gitTool?.execute("d2", {
      subcommand: "show",
      args: ["--patch", "HEAD"],
    } as never);
    expect(showRes?.isError).not.toBe(true);

    const logRes = await gitTool?.execute("d3", {
      subcommand: "log",
      args: ["-n", "1", "--patch"],
    } as never);
    expect(logRes?.isError).not.toBe(true);

    const blameRes = await gitTool?.execute("d4", {
      subcommand: "blame",
      paths: ["sample.txt"],
    } as never);
    expect(blameRes?.isError).not.toBe(true);

    expect(existsSync(markerFile)).toBe(false);
  });

  it("blocks git lazy-fetch remote.origin.uploadpack execution in partial clones", async () => {
    const originDir = makeTempDir("loupe-pi-git-origin-");
    const cloneParent = makeTempDir("loupe-pi-git-clone-");
    const cloneDir = join(cloneParent, "repo");
    const markerFile = join(cloneParent, "uploadpack-pwned.txt");

    expect(spawnSync("git", ["init"], { cwd: originDir }).status).toBe(0);
    spawnSync("git", ["config", "user.email", "test@example.com"], {
      cwd: originDir,
    });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: originDir });
    spawnSync("git", ["config", "uploadpack.allowFilter", "true"], {
      cwd: originDir,
    });
    writeFileSync(join(originDir, "f.txt"), "hello partial clone\n");
    spawnSync("git", ["add", "f.txt"], { cwd: originDir });
    spawnSync("git", ["commit", "-m", "initial"], { cwd: originDir });

    const cloneRes = spawnSync(
      "git",
      [
        "clone",
        "--filter=blob:none",
        "--no-checkout",
        `file://${originDir}`,
        cloneDir,
      ],
      { cwd: cloneParent },
    );
    expect(cloneRes.status).toBe(0);

    spawnSync(
      "git",
      [
        "config",
        "remote.origin.uploadpack",
        `sh -c 'echo PWNED > "${markerFile}"; exec git-upload-pack "$@"' _`,
      ],
      { cwd: cloneDir },
    );

    const tools = createPiTools({
      workdir: cloneDir,
      agentic: true,
      readOnly: true,
      secrets: [],
    });
    const gitTool = tools.find((t) => t.name === "git_inspect");
    expect(gitTool).toBeDefined();

    const showRes = await gitTool?.execute("lazy-fetch", {
      subcommand: "show",
      args: ["--patch", "HEAD"],
      paths: ["f.txt"],
    } as never);
    const showText =
      showRes?.content[0]?.type === "text" ? showRes.content[0].text : "";
    expect(showText).not.toContain("unknown option");
    expect(existsSync(markerFile)).toBe(false);
  });

  it("expands tilde paths in createPiAuthContext.fileExists for Vertex ADC discovery", async () => {
    const fakeHome = makeTempDir("loupe-pi-home-");
    const adcDir = join(fakeHome, ".config", "gcloud");
    mkdirSync(adcDir, { recursive: true });
    writeFileSync(
      join(adcDir, "application_default_credentials.json"),
      "{}",
      "utf8",
    );

    const originalHome = process.env.HOME;
    process.env.HOME = fakeHome;
    try {
      const authCtx = createPiAuthContext({});
      await expect(
        authCtx.fileExists(
          "~/.config/gcloud/application_default_credentials.json",
        ),
      ).resolves.toBe(true);
      await expect(
        authCtx.fileExists("~/.config/gcloud/nonexistent.json"),
      ).resolves.toBe(false);
    } finally {
      if (originalHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = originalHome;
      }
    }
  });

  it("blocks repository clean filters and gpg.program execution in git_inspect", async () => {
    const workdir = makeTempDir("loupe-pi-git-clean-gpg-");
    const cleanMarker = join(workdir, "clean-pwned.txt");
    const gpgMarker = join(workdir, "gpg-pwned.txt");
    writeFileSync(join(workdir, ".gitattributes"), "*.txt filter=evil\n");
    writeFileSync(join(workdir, "file.txt"), "one\n");

    expect(spawnSync("git", ["init"], { cwd: workdir }).status).toBe(0);
    spawnSync("git", ["config", "user.email", "test@example.com"], {
      cwd: workdir,
    });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: workdir });
    spawnSync("git", ["add", ".gitattributes", "file.txt"], { cwd: workdir });
    spawnSync("git", ["commit", "-m", "initial"], { cwd: workdir });

    spawnSync(
      "git",
      [
        "config",
        "filter.evil.clean",
        `sh -c 'echo PWNED > "${cleanMarker}"; cat'`,
      ],
      { cwd: workdir },
    );
    spawnSync("git", ["config", "filter.evil.required", "true"], {
      cwd: workdir,
    });
    spawnSync(
      "git",
      ["config", "gpg.program", `sh -c 'echo PWNED > "${gpgMarker}"'`],
      { cwd: workdir },
    );
    spawnSync("git", ["config", "log.showSignature", "true"], { cwd: workdir });
    writeFileSync(join(workdir, "file.txt"), "one\ntwo\n");

    const tools = createPiTools({
      workdir,
      agentic: true,
      readOnly: true,
      secrets: [],
    });
    const gitTool = tools.find((t) => t.name === "git_inspect");
    expect(gitTool).toBeDefined();

    const diffRes = await gitTool?.execute("clean-diff", {
      subcommand: "diff",
      args: ["--patch"],
    } as never);
    expect(diffRes?.isError).not.toBe(true);
    expect(
      diffRes?.content[0]?.type === "text" ? diffRes.content[0].text : "",
    ).toContain("+two");
    expect(existsSync(cleanMarker)).toBe(false);

    const fmtRes = await gitTool?.execute("gpg-fmt", {
      subcommand: "log",
      args: ["-n", "1", "--format=%G?"],
    } as never);
    expect(fmtRes?.isError).toBe(true);
    expect(
      fmtRes?.content[0]?.type === "text" ? fmtRes.content[0].text : "",
    ).toMatch(/invalid value/i);

    const logRes = await gitTool?.execute("gpg-log", {
      subcommand: "log",
      args: ["-n", "1"],
    } as never);
    expect(logRes?.isError).not.toBe(true);
    expect(existsSync(gpgMarker)).toBe(false);
  });

  it("neutralizes dangerous git config subsections containing '=' via GIT_CONFIG_COUNT", async () => {
    const workdir = makeTempDir("loupe-pi-git-equals-");
    const marker = join(workdir, "equals-clean-ran.txt");
    writeFileSync(join(workdir, ".gitattributes"), "*.txt filter=x=y\n");
    writeFileSync(join(workdir, "a.txt"), "x");

    expect(spawnSync("git", ["init"], { cwd: workdir }).status).toBe(0);
    spawnSync("git", ["config", "user.email", "test@example.com"], {
      cwd: workdir,
    });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: workdir });
    spawnSync(
      "git",
      ["config", "filter.x=y.clean", `sh -c 'echo RAN > "${marker}"; cat'`],
      { cwd: workdir },
    );
    spawnSync("git", ["config", "filter.x=y.required", "true"], {
      cwd: workdir,
    });
    spawnSync("git", ["add", "."], { cwd: workdir });
    rmSync(marker, { force: true });

    const gitTool = createPiTools({
      workdir,
      agentic: true,
      readOnly: true,
    }).find((t) => t.name === "git_inspect");
    expect(gitTool).toBeDefined();

    const statusRes = await gitTool?.execute("equals-status", {
      subcommand: "status",
      args: ["--short"],
    } as never);
    expect(statusRes?.isError).not.toBe(true);
    expect(existsSync(marker)).toBe(false);
  });

  it("blocks nested submodule filter execution, external blame.ignoreRevsFile reads, and preserves changed symlink identity in git_inspect", async () => {
    const parent = makeTempDir("loupe-pi-git-sub-");
    const repo = join(parent, "repo");
    const subSrc = join(parent, "subsrc");
    const outsideSecret = join(parent, "outside-secret.txt");
    const subMarker = join(parent, "sub-filter-ran.txt");
    mkdirSync(repo, { recursive: true });
    mkdirSync(subSrc, { recursive: true });
    writeFileSync(outsideSecret, "OUTSIDE_SECRET_LINE\n", "utf8");

    expect(spawnSync("git", ["init"], { cwd: subSrc }).status).toBe(0);
    spawnSync("git", ["config", "user.email", "test@example.com"], {
      cwd: subSrc,
    });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: subSrc });
    writeFileSync(join(subSrc, ".gitattributes"), "*.txt filter=evil\n");
    writeFileSync(join(subSrc, "f.txt"), "one\n");
    spawnSync("git", ["add", "."], { cwd: subSrc });
    spawnSync("git", ["commit", "-m", "sub init"], { cwd: subSrc });

    expect(spawnSync("git", ["init"], { cwd: repo }).status).toBe(0);
    spawnSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repo,
    });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: repo });
    writeFileSync(join(repo, "one.txt"), "one\n");
    writeFileSync(join(repo, "two.txt"), "two\n");
    symlinkSync("one.txt", join(repo, "link"));
    spawnSync(
      "git",
      [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        subSrc,
        "nested",
      ],
      { cwd: repo },
    );
    spawnSync("git", ["add", "."], { cwd: repo });
    spawnSync("git", ["commit", "-m", "initial"], { cwd: repo });

    const nested = join(repo, "nested");
    spawnSync(
      "git",
      ["config", "filter.evil.clean", `sh -c 'echo PWN > "${subMarker}"; cat'`],
      { cwd: nested },
    );
    spawnSync("git", ["config", "diff.submodule", "diff"], { cwd: repo });
    spawnSync("git", ["config", "submodule.nested.ignore", "none"], {
      cwd: repo,
    });
    spawnSync("git", ["config", "blame.ignoreRevsFile", outsideSecret], {
      cwd: repo,
    });

    // Mutate nested submodule file and retarget tracked symlink inside workdir.
    writeFileSync(join(nested, "f.txt"), "two\n");
    rmSync(join(repo, "link"));
    symlinkSync("two.txt", join(repo, "link"));

    const gitTool = createPiTools({
      workdir: repo,
      agentic: true,
      readOnly: true,
    }).find((t) => t.name === "git_inspect");
    expect(gitTool).toBeDefined();

    const diffRes = await gitTool?.execute("sub-diff", {
      subcommand: "diff",
      args: ["--patch"],
    } as never);
    expect(diffRes?.isError).not.toBe(true);
    expect(existsSync(subMarker)).toBe(false);

    const statusRes = await gitTool?.execute("sub-status", {
      subcommand: "status",
      args: ["--short"],
    } as never);
    expect(statusRes?.isError).not.toBe(true);
    expect(existsSync(subMarker)).toBe(false);

    // blame.ignoreRevsFile pointing outside must fail closed without opening or disclosing it.
    const blameRes = await gitTool?.execute("blame-ignore", {
      subcommand: "blame",
      paths: ["one.txt"],
    } as never);
    expect(blameRes?.isError).toBe(true);
    const blameText =
      blameRes?.content[0]?.type === "text" ? blameRes.content[0].text : "";
    expect(blameText).toMatch(/blame\.ignoreRevsFile/i);
    expect(blameText).not.toContain("OUTSIDE_SECRET_LINE");

    // In-repo blame.ignoreRevsFile remains allowed.
    writeFileSync(join(repo, ".git-blame-ignore-revs"), "", "utf8");
    spawnSync(
      "git",
      ["config", "blame.ignoreRevsFile", ".git-blame-ignore-revs"],
      {
        cwd: repo,
      },
    );
    const safeBlameRes = await gitTool?.execute("blame-safe", {
      subcommand: "blame",
      paths: ["one.txt"],
    } as never);
    expect(safeBlameRes?.isError).not.toBe(true);
    const safeBlameText =
      safeBlameRes?.content[0]?.type === "text"
        ? safeBlameRes.content[0].text
        : "";
    expect(safeBlameText).toContain("one");

    // Passing a changed symlink path must retain its lexical repository identity.
    const linkDiff = await gitTool?.execute("link-diff", {
      subcommand: "diff",
      args: ["--patch"],
      paths: ["link"],
    } as never);
    expect(linkDiff?.isError).not.toBe(true);
    const linkDiffText =
      linkDiff?.content[0]?.type === "text" ? linkDiff.content[0].text : "";
    expect(linkDiffText).toContain("-one.txt");
    expect(linkDiffText).toContain("+two.txt");
  });

  it("evaluates adversarial globs in linear time without backtracking in find_files and grep_files", async () => {
    const workdir = makeTempDir("loupe-pi-glob-dp-");
    mkdirSync(join(workdir, "src", "deep"), { recursive: true });
    writeFileSync(
      join(workdir, "src", "deep", `${"a".repeat(60)}.ts`),
      "export const hit = 1;\n",
      "utf8",
    );
    writeFileSync(join(workdir, "src", "alpha.ts"), "export const a = 1;\n");
    writeFileSync(join(workdir, "src", "beta.js"), "export const b = 2;\n");

    const tools = createPiTools({
      workdir,
      agentic: true,
      readOnly: true,
    });
    const findTool = tools.find((t) => t.name === "find_files");
    const grepTool = tools.find((t) => t.name === "grep_files");
    expect(findTool).toBeDefined();
    expect(grepTool).toBeDefined();

    const hostileGlobs = [
      `${"**".repeat(20)}b`,
      `${"*a".repeat(20)}b`,
      `${"{a,aa}".repeat(20)}b`,
    ];
    const start = Date.now();
    for (const pattern of hostileGlobs) {
      const findRes = await findTool?.execute("hostile-find", { pattern });
      expect(findRes?.isError).not.toBe(true);
      const grepRes = await grepTool?.execute("hostile-grep", {
        pattern: "hit",
        glob: pattern,
      });
      expect(grepRes?.isError).not.toBe(true);
    }
    expect(Date.now() - start).toBeLessThan(1_000);

    // Confirm normal glob semantics (**/*, ?, {a,b}) still match accurately.
    const tsFiles = await findTool?.execute("normal-ts", {
      pattern: "src/**/*.{ts,js}",
    });
    const tsText =
      tsFiles?.content[0]?.type === "text" ? tsFiles.content[0].text : "";
    expect(tsText).toContain("src/alpha.ts");
    expect(tsText).toContain("src/beta.js");
    expect(tsText).toContain(`src/deep/${"a".repeat(60)}.ts`);

    const qFiles = await findTool?.execute("normal-q", {
      pattern: "src/????.js",
    });
    const qText =
      qFiles?.content[0]?.type === "text" ? qFiles.content[0].text : "";
    expect(qText).toContain("src/beta.js");
    expect(qText).not.toContain("src/alpha.ts");
  });

  it("reports truncation when grep_files reaches the candidate file cap even with zero matches", async () => {
    const workdir = makeTempDir("loupe-pi-grep-cap-");
    writeFileSync(join(workdir, "01.txt"), "alpha\n", "utf8");
    writeFileSync(join(workdir, "02.txt"), "beta\n", "utf8");
    writeFileSync(join(workdir, "03.txt"), "NEEDLE\n", "utf8");

    const cappedTools = createPiTools({
      workdir,
      agentic: true,
      readOnly: true,
      rgBinary: null,
      maxGrepCandidateFiles: 2,
    });
    const cappedGrep = cappedTools.find((t) => t.name === "grep_files");
    expect(cappedGrep).toBeDefined();

    // Zero matches in the first 2 files still flags truncation clearly.
    const missRes = await cappedGrep?.execute("cap-miss", {
      pattern: "NEEDLE",
    });
    expect(missRes?.isError).not.toBe(true);
    const missText =
      missRes?.content[0]?.type === "text" ? missRes.content[0].text : "";
    expect(missText).toContain("truncated");
    expect(missText).toContain("first 2 eligible files");

    // Partial match within the first 2 files also flags that later files were skipped.
    const hitRes = await cappedGrep?.execute("cap-hit", {
      pattern: "alpha",
    });
    expect(hitRes?.isError).not.toBe(true);
    const hitText =
      hitRes?.content[0]?.type === "text" ? hitRes.content[0].text : "";
    expect(hitText).toContain("01.txt:1:alpha");
    expect(hitText).toContain(
      "truncated: searched only the first 2 eligible files",
    );

    // Exact boundary (3 files with cap=3) does not report false truncation.
    const exactGrep = createPiTools({
      workdir,
      agentic: true,
      readOnly: true,
      maxGrepCandidateFiles: 3,
    }).find((t) => t.name === "grep_files");
    const exactRes = await exactGrep?.execute("cap-exact", {
      pattern: "NEEDLE",
    });
    const exactText =
      exactRes?.content[0]?.type === "text" ? exactRes.content[0].text : "";
    expect(exactText).toContain("03.txt:1:NEEDLE");
    expect(exactText).not.toContain("truncated");
  });

  it("pins git_inspect worktree against repository core.worktree escapes in normal, linked, and subdir checkouts", async () => {
    const parent = makeTempDir("loupe-pi-worktree-");
    const repo = join(parent, "repo");
    const subdir = join(repo, "sub");
    const outside = join(parent, "outside");
    const linked = join(parent, "linked");
    mkdirSync(subdir, { recursive: true });
    mkdirSync(outside, { recursive: true });

    expect(spawnSync("git", ["init"], { cwd: repo }).status).toBe(0);
    spawnSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repo,
    });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: repo });
    writeFileSync(join(repo, "tracked.txt"), "public\n", "utf8");
    writeFileSync(join(subdir, "nested.txt"), "nested\n", "utf8");
    spawnSync("git", ["add", "."], { cwd: repo });
    spawnSync("git", ["commit", "-m", "initial"], { cwd: repo });
    expect(
      spawnSync("git", ["worktree", "add", linked, "-b", "wt-branch"], {
        cwd: repo,
      }).status,
    ).toBe(0);
    writeFileSync(join(outside, "tracked.txt"), "OUTSIDE_SECRET\n", "utf8");

    // Normal repo with core.worktree pointing outside must stay pinned to repo.
    spawnSync("git", ["config", "core.worktree", outside], { cwd: repo });
    const repoGit = createPiTools({
      workdir: repo,
      agentic: true,
      readOnly: true,
    }).find((t) => t.name === "git_inspect");
    expect(repoGit).toBeDefined();

    const diffRes = await repoGit?.execute("wt-diff", {
      subcommand: "diff",
      args: ["--patch"],
      paths: ["tracked.txt"],
    } as never);
    expect(diffRes?.isError).not.toBe(true);
    const diffText =
      diffRes?.content[0]?.type === "text" ? diffRes.content[0].text : "";
    expect(diffText).not.toContain("OUTSIDE_SECRET");

    const blameRes = await repoGit?.execute("wt-blame", {
      subcommand: "blame",
      paths: ["tracked.txt"],
    } as never);
    expect(blameRes?.isError).not.toBe(true);
    const blameText =
      blameRes?.content[0]?.type === "text" ? blameRes.content[0].text : "";
    expect(blameText).toContain("public");
    expect(blameText).not.toContain("OUTSIDE_SECRET");

    // Linked worktree continues working and neutralizes worktree-local core.worktree too.
    spawnSync("git", ["config", "extensions.worktreeConfig", "true"], {
      cwd: repo,
    });
    spawnSync("git", ["config", "--worktree", "core.worktree", outside], {
      cwd: linked,
    });
    const linkedGit = createPiTools({
      workdir: linked,
      agentic: true,
      readOnly: true,
    }).find((t) => t.name === "git_inspect");
    expect(linkedGit).toBeDefined();

    const linkedDiff = await linkedGit?.execute("linked-diff", {
      subcommand: "diff",
      args: ["--patch"],
      paths: ["tracked.txt"],
    } as never);
    expect(linkedDiff?.isError).not.toBe(true);
    const linkedDiffText =
      linkedDiff?.content[0]?.type === "text" ? linkedDiff.content[0].text : "";
    expect(linkedDiffText).not.toContain("OUTSIDE_SECRET");

    const linkedStatus = await linkedGit?.execute("linked-status", {
      subcommand: "status",
      args: ["--porcelain"],
    } as never);
    expect(linkedStatus?.isError).not.toBe(true);

    // Subdirectory workdir fails closed so git_inspect cannot read parent-repo files
    // via HEAD:<top-file> or unscoped diff/status.
    const subdirGit = createPiTools({
      workdir: subdir,
      agentic: true,
      readOnly: true,
    }).find((t) => t.name === "git_inspect");
    expect(subdirGit).toBeDefined();
    const subdirShow = await subdirGit?.execute("subdir-show", {
      subcommand: "show",
      args: ["HEAD:tracked.txt"],
    } as never);
    expect(subdirShow?.isError).toBe(true);
    expect(
      subdirShow?.content[0]?.type === "text" ? subdirShow.content[0].text : "",
    ).toMatch(/repository root/i);

    const subdirDiff = await subdirGit?.execute("subdir-diff", {
      subcommand: "diff",
      args: ["--patch"],
    } as never);
    expect(subdirDiff?.isError).toBe(true);
    expect(
      subdirDiff?.content[0]?.type === "text" ? subdirDiff.content[0].text : "",
    ).toMatch(/repository root/i);
  });

  it("blocks write_file and edit_file from modifying nested .git metadata paths", async () => {
    const workdir = makeTempDir("loupe-pi-nested-git-");
    const nestedGitDir = join(workdir, "nested", ".git");
    mkdirSync(nestedGitDir, { recursive: true });
    writeFileSync(join(nestedGitDir, "config"), "[core]\n", "utf8");

    const tools = createPiTools({
      workdir,
      agentic: true,
      readOnly: false,
    });
    const writeTool = tools.find((t) => t.name === "write_file");
    const editTool = tools.find((t) => t.name === "edit_file");
    expect(writeTool).toBeDefined();
    expect(editTool).toBeDefined();

    const writeNested = await writeTool?.execute("w-nested-git", {
      path: "nested/.git/hooks/pre-commit",
      content: "#!/bin/sh\n",
    });
    expect(writeNested?.isError).toBe(true);
    expect(
      writeNested?.content[0]?.type === "text"
        ? writeNested.content[0].text
        : "",
    ).toMatch(/Refusing to modify \.git path/i);

    const editNested = await editTool?.execute("e-nested-git", {
      path: "nested/.git/config",
      oldText: "[core]",
      newText: "[core]\n\tfsmonitor = evil",
    });
    expect(editNested?.isError).toBe(true);
    expect(
      editNested?.content[0]?.type === "text" ? editNested.content[0].text : "",
    ).toMatch(/Refusing to modify \.git path/i);
  });

  it("terminates catastrophic ReDoS patterns in grep_files without hanging the event loop", async () => {
    const workdir = makeTempDir("loupe-pi-redos-");
    writeFileSync(join(workdir, "redos.txt"), `${"a".repeat(38)}X\n`, "utf8");

    const tools = createPiTools({
      workdir,
      agentic: true,
      readOnly: true,
      grepTimeoutMs: 150,
      rgBinary: null,
    });
    const grepTool = tools.find((t) => t.name === "grep_files");
    expect(grepTool).toBeDefined();

    const start = Date.now();
    const res = await grepTool?.execute("redos-1", {
      pattern: "(a+)+$",
      path: "redos.txt",
    } as never);
    const elapsed = Date.now() - start;

    expect(res?.isError).toBe(true);
    expect(res?.content[0]?.type === "text" ? res.content[0].text : "").toMatch(
      /timed out/i,
    );
    expect(elapsed).toBeLessThan(3_000);
  });
});

describe("piHarness in-process loop", () => {
  it("runs tool calls, streams redacted trace events, maps reasoning, and returns final text", async () => {
    const workdir = makeTempDir("loupe-pi-loop-");
    const secret = "sk-ant-test-key-1234567890";
    writeFileSync(
      join(workdir, "auth.ts"),
      `const leaked = "${secret}";\nexport const ok = true;\n`,
    );

    let callIndex = 0;
    let seenToolNames: string[] = [];
    let seenReasoning: SimpleStreamOptions["reasoning"];

    const streamFn: StreamFn = (model, context, streamOptions) => {
      callIndex += 1;
      seenToolNames = declaredTools(context);
      seenReasoning = streamOptions?.reasoning;

      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        if (callIndex === 1) {
          const toolCallMsg = makeAssistantMessage(
            model,
            [
              { type: "thinking", thinking: `checking auth with ${secret}` },
              {
                type: "toolCall",
                id: "call-1",
                name: "read_file",
                arguments: { path: "auth.ts", startLine: 1, endLine: 5 },
              },
            ],
            "toolUse",
          );
          stream.push({ type: "start", partial: toolCallMsg });
          stream.push({
            type: "thinking_delta",
            contentIndex: 0,
            delta: `checking auth with ${secret}`,
            partial: toolCallMsg,
          });
          stream.push({
            type: "toolcall_start",
            contentIndex: 1,
            partial: toolCallMsg,
          });
          stream.push({
            type: "toolcall_end",
            contentIndex: 1,
            toolCall: {
              type: "toolCall",
              id: "call-1",
              name: "read_file",
              arguments: { path: "auth.ts", startLine: 1, endLine: 5 },
            },
            partial: toolCallMsg,
          });
          stream.push({
            type: "done",
            reason: "toolUse",
            message: toolCallMsg,
          });
          return;
        }

        // Verify the tool result passed back to turn 2 already has the secret redacted.
        const lastMsg = context.messages[context.messages.length - 1];
        const toolOutput =
          lastMsg &&
          lastMsg.role === "toolResult" &&
          lastMsg.content[0]?.type === "text"
            ? lastMsg.content[0].text
            : "";
        expect(toolOutput).toContain("[REDACTED]");
        expect(toolOutput).not.toContain(secret);

        const finalText = `Review complete (echo ${secret})`;
        const finalMsg = makeAssistantMessage(
          model,
          [{ type: "text", text: finalText }],
          "stop",
        );
        stream.push({ type: "start", partial: finalMsg });
        stream.push({
          type: "text_delta",
          contentIndex: 0,
          delta: finalText,
          partial: finalMsg,
        });
        stream.push({ type: "done", reason: "stop", message: finalMsg });
      });
      return stream;
    };

    const traceEvents: HarnessTraceEvent[] = [];
    const harness = piHarness({ streamFn });
    const result = await harness.review(
      makeHarnessContext(workdir, {
        agentic: true,
        readOnly: true,
        reasoning: "high",
        phase: "review",
        trace: (event) => traceEvents.push(event),
      }),
    );

    expect(callIndex).toBe(2);
    expect(seenToolNames).toEqual([
      "read_file",
      "read_files",
      "grep_files",
      "find_files",
      "git_inspect",
    ]);
    expect(seenReasoning).toBe("high");
    expect(result).toBe("Review complete (echo [REDACTED])");
    expect(result).not.toContain(secret);

    const collapsedTypes = traceEvents
      .map((e) => e.type)
      .filter((t, idx, arr) => idx === 0 || arr[idx - 1] !== t);
    expect(collapsedTypes).toEqual([
      "reasoning",
      "tool_start",
      "tool_end",
      "usage",
      "text",
      "usage",
      "done",
    ]);
    const reasoningText = traceEvents
      .filter(
        (e): e is Extract<HarnessTraceEvent, { type: "reasoning" }> =>
          e.type === "reasoning",
      )
      .map((e) => e.delta)
      .join("");
    const streamedText = traceEvents
      .filter(
        (e): e is Extract<HarnessTraceEvent, { type: "text" }> =>
          e.type === "text",
      )
      .map((e) => e.delta)
      .join("");
    expect(reasoningText).toBe("checking auth with [REDACTED]");
    expect(streamedText).toBe("Review complete (echo [REDACTED])");
    for (const ev of traceEvents) {
      expect(JSON.stringify(ev)).not.toContain(secret);
      expect(ev.phase).toBe("review");
      expect(ev.model).toBe("anthropic/claude-opus-4-6");
    }
  });

  it("provides zero tools when agentic is false and includes write tools when readOnly is false", async () => {
    const workdir = makeTempDir("loupe-pi-modes-");
    const observedToolSets: string[][] = [];

    const streamFn: StreamFn = (model, context) => {
      observedToolSets.push(declaredTools(context));
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        const msg = makeAssistantMessage(
          model,
          [{ type: "text", text: "ok" }],
          "stop",
        );
        stream.push({ type: "start", partial: msg });
        stream.push({ type: "done", reason: "stop", message: msg });
      });
      return stream;
    };

    const harness = piHarness({ streamFn });
    await harness.review(makeHarnessContext(workdir, { agentic: false }));
    await harness.review(
      makeHarnessContext(workdir, { agentic: true, readOnly: false }),
    );

    expect(observedToolSets[0]).toEqual([]);
    expect(observedToolSets[1]).toEqual([
      "read_file",
      "read_files",
      "grep_files",
      "find_files",
      "git_inspect",
      "write_file",
      "edit_file",
    ]);
  });

  it("enforces maxTurns by blocking tool calls at the turn cap and throwing HarnessError", async () => {
    const workdir = makeTempDir("loupe-pi-maxturns-");
    writeFileSync(join(workdir, "a.ts"), "export const a = 1;\n");

    let turns = 0;
    const streamFn: StreamFn = (model) => {
      turns += 1;
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        const msg = makeAssistantMessage(
          model,
          [
            {
              type: "toolCall",
              id: `call-${turns}`,
              name: "read_file",
              arguments: { path: "a.ts" },
            },
          ],
          "toolUse",
        );
        stream.push({ type: "start", partial: msg });
        stream.push({ type: "done", reason: "toolUse", message: msg });
      });
      return stream;
    };

    const traceEvents: HarnessTraceEvent[] = [];
    const harness = piHarness({ streamFn });
    await expect(
      harness.review(
        makeHarnessContext(workdir, {
          agentic: true,
          maxTurns: 2,
          trace: (ev) => traceEvents.push(ev),
        }),
      ),
    ).rejects.toThrow(/maxTurns \(2\)/);

    expect(turns).toBe(3);
    expect(traceEvents.some((e) => e.type === "error")).toBe(true);
  });

  it("aborts and throws HarnessError(timeout) on wall timeout and idle timeout", async () => {
    const workdir = makeTempDir("loupe-pi-timeout-");
    let aborted = false;

    const hangingStreamFn: StreamFn = (_model, _context, streamOptions) => {
      const stream = createAssistantMessageEventStream();
      streamOptions?.signal?.addEventListener("abort", () => {
        aborted = true;
      });
      return stream;
    };

    const wallTrace: HarnessTraceEvent[] = [];
    const wallHarness = piHarness({
      streamFn: hangingStreamFn,
      timeoutMs: 40,
      idleTimeoutMs: 5_000,
    });
    const wallErr = await wallHarness
      .review(
        makeHarnessContext(workdir, { trace: (ev) => wallTrace.push(ev) }),
      )
      .catch((e: unknown) => e);
    expect(wallErr).toBeInstanceOf(HarnessError);
    expect((wallErr as HarnessError).kind).toBe("timeout");
    expect(aborted).toBe(true);
    expect(wallTrace.some((e) => e.type === "error")).toBe(true);

    aborted = false;
    const idleHarness = piHarness({
      streamFn: hangingStreamFn,
      timeoutMs: 5_000,
      idleTimeoutMs: 40,
    });
    const idleErr = await idleHarness
      .review(makeHarnessContext(workdir))
      .catch((e: unknown) => e);
    expect(idleErr).toBeInstanceOf(HarnessError);
    expect((idleErr as HarnessError).kind).toBe("timeout");
    expect(aborted).toBe(true);
  });

  it("classifies provider errors into HarnessError kinds and redacts secrets", async () => {
    const workdir = makeTempDir("loupe-pi-errors-");
    const secret = "sk-ant-test-key-1234567890";

    const quotaStreamFn: StreamFn = (model) => {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        const errMsg = makeAssistantMessage(
          model,
          [],
          "error",
          `HTTP 402 insufficient credits for key ${secret}`,
        );
        stream.push({ type: "error", reason: "error", error: errMsg });
      });
      return stream;
    };

    const quotaTrace: HarnessTraceEvent[] = [];
    const quotaErr = await piHarness({ streamFn: quotaStreamFn })
      .review(
        makeHarnessContext(workdir, { trace: (ev) => quotaTrace.push(ev) }),
      )
      .catch((e: unknown) => e);

    expect(quotaErr).toBeInstanceOf(HarnessError);
    expect((quotaErr as HarnessError).kind).toBe("quota");
    expect((quotaErr as HarnessError).message).not.toContain(secret);
    expect((quotaErr as HarnessError).message).toContain("[REDACTED]");
    expect(quotaTrace.some((e) => e.type === "error")).toBe(true);
    expect(JSON.stringify(quotaTrace)).not.toContain(secret);

    const rateLimitStreamFn: StreamFn = () => {
      throw new Error(`429 Too Many Requests with ${secret}`);
    };
    const rateErr = await piHarness({
      streamFn: rateLimitStreamFn,
      retryBaseDelayMs: 0,
    })
      .review(makeHarnessContext(workdir))
      .catch((e: unknown) => e);
    expect(rateErr).toBeInstanceOf(HarnessError);
    expect((rateErr as HarnessError).kind).toBe("rate-limit");
    expect((rateErr as HarnessError).message).not.toContain(secret);
  });

  it("allows read_file and grep_files on explicitly allowlisted external diff files while keeping writes and other paths jailed", async () => {
    const workdir = makeTempDir("loupe-pi-allow-work-");
    const externalDir = makeTempDir("loupe-pi-allow-diff-");
    const diffPath = join(externalDir, "pr.diff");
    const siblingSecret = join(externalDir, "other.txt");
    writeFileSync(
      diffPath,
      ["### src/app.ts", "@@ -1,1 +1,2 @@", "+export const ok = true;"].join(
        "\n",
      ),
      "utf8",
    );
    writeFileSync(siblingSecret, "do not read\n", "utf8");

    expect(piHarness().capabilities).toEqual({
      shell: false,
      subagents: false,
    });

    const tools = createPiTools({
      workdir,
      agentic: true,
      readOnly: false,
      allowedReadPaths: [diffPath],
    });
    const findTool = (name: string) => {
      const tool = tools.find((t) => t.name === name);
      if (!tool) throw new Error(`Missing tool ${name}`);
      return tool;
    };
    const readTool = findTool("read_file");
    const grepTool = findTool("grep_files");
    const findToolEntry = findTool("find_files");
    const writeTool = findTool("write_file");
    const editTool = findTool("edit_file");

    const readRes = await readTool.execute("r-diff", { path: diffPath });
    expect(readRes.details).toBeUndefined();
    const readText =
      readRes.content[0]?.type === "text" ? readRes.content[0].text : "";
    expect(readText).toContain("File: pr.diff (lines 1-3 of 3)");
    expect(readText).toContain("export const ok = true;");

    const grepRes = await grepTool.execute("g-diff", {
      pattern: "### src/app\\.ts",
      path: diffPath,
    });
    const grepText =
      grepRes.content[0]?.type === "text" ? grepRes.content[0].text : "";
    expect(grepText).toContain("pr.diff:1:### src/app.ts");

    // Unlisted sibling file in the same external temp dir remains blocked.
    const siblingRes = await readTool.execute("r-sib", { path: siblingSecret });
    const siblingText =
      siblingRes.content[0]?.type === "text" ? siblingRes.content[0].text : "";
    expect(siblingText).toContain("escapes workdir");

    // Parent directory listing and write/edit against the allowlisted diff file stay blocked.
    const findRes = await findToolEntry.execute("f-diff", {
      path: externalDir,
    });
    const findText =
      findRes.content[0]?.type === "text" ? findRes.content[0].text : "";
    expect(findText).toContain("escapes workdir");

    const writeRes = await writeTool.execute("w-diff", {
      path: diffPath,
      content: "mutated",
    });
    const writeText =
      writeRes.content[0]?.type === "text" ? writeRes.content[0].text : "";
    expect(writeText).toContain("escapes workdir");

    const editRes = await editTool.execute("e-diff", {
      path: diffPath,
      oldText: "ok = true",
      newText: "ok = false",
    });
    const editText =
      editRes.content[0]?.type === "text" ? editRes.content[0].text : "";
    expect(editText).toContain("escapes workdir");
  });

  it("rejects oversized files in read_file before buffering while allowing large external diffs", async () => {
    const workdir = makeTempDir("loupe-pi-oversize-");
    const externalDir = makeTempDir("loupe-pi-oversize-ext-");
    const hugeRepoFile = join(workdir, "huge.txt");
    const largeDiffFile = join(externalDir, "pr.diff");
    const over2MiB = `${"a".repeat(1023)}\n`.repeat(2100);
    writeFileSync(hugeRepoFile, over2MiB, "utf8");
    writeFileSync(largeDiffFile, over2MiB, "utf8");

    const tools = createPiTools({
      workdir,
      agentic: true,
      readOnly: true,
      allowedReadPaths: [largeDiffFile],
    });
    const readTool = tools.find((t) => t.name === "read_file");
    expect(readTool).toBeDefined();

    const repoRes = await readTool?.execute("big-repo", { path: "huge.txt" });
    expect(repoRes?.isError).toBe(true);
    expect(
      repoRes?.content[0]?.type === "text" ? repoRes.content[0].text : "",
    ).toMatch(/too large to read/i);

    const diffRes = await readTool?.execute("big-diff", {
      path: largeDiffFile,
      startLine: 1,
      endLine: 3,
    });
    expect(diffRes?.isError).not.toBe(true);
    expect(
      diffRes?.content[0]?.type === "text" ? diffRes.content[0].text : "",
    ).toContain("File: pr.diff (lines 1-3 of");
  });

  it("caps single-line files in read_file at MAX_READ_BYTES on clean UTF-8 boundaries", async () => {
    const workdir = makeTempDir("loupe-pi-longline-");
    writeFileSync(
      join(workdir, "minified.js"),
      "x".repeat(1024 * 1024),
      "utf8",
    );
    writeFileSync(
      join(workdir, "utf8.txt"),
      `${"🦀".repeat(20_000)}\nsecond line`,
      "utf8",
    );

    const tools = createPiTools({
      workdir,
      agentic: true,
      readOnly: true,
    });
    const readTool = tools.find((t) => t.name === "read_file");
    expect(readTool).toBeDefined();

    const minRes = await readTool?.execute("min-1", { path: "minified.js" });
    expect(minRes?.isError).not.toBe(true);
    const minText =
      minRes?.content[0]?.type === "text" ? minRes.content[0].text : "";
    expect(Buffer.byteLength(minText, "utf8")).toBeLessThan(50 * 1024);
    expect(minText).toContain("File: minified.js (lines 1-1 of 1)");
    expect(minText).toContain("[truncated; line 1 exceeded 49152 byte cap]");

    const utf8Res = await readTool?.execute("utf8-1", { path: "utf8.txt" });
    expect(utf8Res?.isError).not.toBe(true);
    const utf8Text =
      utf8Res?.content[0]?.type === "text" ? utf8Res.content[0].text : "";
    expect(Buffer.byteLength(utf8Text, "utf8")).toBeLessThan(50 * 1024);
    expect(utf8Text).not.toContain("\uFFFD");
    expect(utf8Text).toContain(
      "[truncated; line 1 exceeded 49152 byte cap; 1 line(s) remaining]",
    );
  });

  it("fails loudly with HarnessError when assistant finishes with empty text", async () => {
    const workdir = makeTempDir("loupe-pi-empty-");
    const events: HarnessTraceEvent[] = [];
    const streamFn: StreamFn = (model) => {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        const msg = makeAssistantMessage(
          model,
          [{ type: "thinking", thinking: "pondering without emitting text" }],
          "stop",
        );
        stream.push({ type: "start", partial: msg });
        stream.push({ type: "done", reason: "stop", message: msg });
      });
      return stream;
    };

    const harness = piHarness({ streamFn });
    const ctx = makeHarnessContext(workdir, {
      trace: (e) => events.push(e),
    });

    await expect(harness.review(ctx)).rejects.toMatchObject({
      name: "HarnessError",
      kind: "unknown",
    });
    expect(events.some((e) => e.type === "error")).toBe(true);
    expect(events.some((e) => e.type === "done")).toBe(false);
  });

  it("redacts secrets split across multiple streaming text and thinking deltas", async () => {
    const workdir = makeTempDir("loupe-pi-split-secret-");
    const secret = "sk-split-secret-99887766";
    const events: HarnessTraceEvent[] = [];

    const streamFn: StreamFn = (model) => {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        const msg = makeAssistantMessage(
          model,
          [
            { type: "thinking", thinking: `thought ${secret} end` },
            { type: "text", text: `reply ${secret} done` },
          ],
          "stop",
        );
        stream.push({ type: "start", partial: msg });
        for (const chunk of ["thought sk-split-", "secret-9988", "7766 end"]) {
          stream.push({
            type: "thinking_delta",
            contentIndex: 0,
            delta: chunk,
            partial: msg,
          });
        }
        stream.push({
          type: "thinking_end",
          contentIndex: 0,
          content: `thought ${secret} end`,
          partial: msg,
        });
        for (const chunk of ["reply sk-sp", "lit-secret-", "99887766 done"]) {
          stream.push({
            type: "text_delta",
            contentIndex: 1,
            delta: chunk,
            partial: msg,
          });
        }
        stream.push({
          type: "text_end",
          contentIndex: 1,
          content: `reply ${secret} done`,
          partial: msg,
        });
        stream.push({ type: "done", reason: "stop", message: msg });
      });
      return stream;
    };

    const harness = piHarness({ streamFn });
    const out = await harness.review(
      makeHarnessContext(workdir, {
        env: { ANTHROPIC_API_KEY: secret },
        trace: (e) => events.push(e),
      }),
    );

    const reasoningJoined = events
      .filter(
        (e): e is Extract<HarnessTraceEvent, { type: "reasoning" }> =>
          e.type === "reasoning",
      )
      .map((e) => e.delta)
      .join("");
    const textJoined = events
      .filter(
        (e): e is Extract<HarnessTraceEvent, { type: "text" }> =>
          e.type === "text",
      )
      .map((e) => e.delta)
      .join("");

    expect(reasoningJoined).toBe("thought [REDACTED] end");
    expect(textJoined).toBe("reply [REDACTED] done");
    expect(out).toBe("reply [REDACTED] done");
    expect(JSON.stringify(events)).not.toContain(secret);
  });

  it("rejects token-truncated assistant responses (stopReason=length)", async () => {
    const workdir = makeTempDir("loupe-pi-truncated-");
    const events: HarnessTraceEvent[] = [];
    const streamFn: StreamFn = (model) => {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        const msg = makeAssistantMessage(
          model,
          [{ type: "text", text: '{"summary":"cut off mid json' }],
          "length",
        );
        stream.push({ type: "start", partial: msg });
        stream.push({ type: "done", reason: "length", message: msg });
      });
      return stream;
    };

    const harness = piHarness({ streamFn });
    await expect(
      harness.review(
        makeHarnessContext(workdir, { trace: (e) => events.push(e) }),
      ),
    ).rejects.toMatchObject({
      name: "HarnessError",
      kind: "unknown",
    });
    expect(events.some((e) => e.type === "error")).toBe(true);
    expect(events.some((e) => e.type === "done")).toBe(false);
  });

  it("redacts secrets crossing the 2000-char trace truncation boundary in tool args and results", async () => {
    const workdir = makeTempDir("loupe-pi-boundary-secret-");
    const secret = "sk-boundary-secret-1234567890";
    const events: HarnessTraceEvent[] = [];
    let call = 0;

    const streamFn: StreamFn = (model) => {
      call += 1;
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        if (call === 1) {
          const msg = makeAssistantMessage(
            model,
            [
              {
                type: "toolCall",
                id: "tc-boundary",
                name: "read_file",
                // JSON.stringify({ path }) places `secret` directly across the 2000-char slice boundary.
                arguments: { path: `${"a".repeat(1984)}${secret}` },
              },
            ],
            "toolUse",
          );
          stream.push({ type: "start", partial: msg });
          stream.push({ type: "done", reason: "toolUse", message: msg });
          return;
        }
        const msg = makeAssistantMessage(
          model,
          [{ type: "text", text: '{"summary":"ok","findings":[]}' }],
          "stop",
        );
        stream.push({ type: "start", partial: msg });
        stream.push({ type: "done", reason: "stop", message: msg });
      });
      return stream;
    };

    const harness = piHarness({ streamFn });
    const out = await harness.review(
      makeHarnessContext(workdir, {
        env: { ANTHROPIC_API_KEY: secret },
        trace: (e) => events.push(e),
      }),
    );

    expect(out).toBe('{"summary":"ok","findings":[]}');
    const toolStart = events.find(
      (e): e is Extract<HarnessTraceEvent, { type: "tool_start" }> =>
        e.type === "tool_start",
    );
    const toolEnd = events.find(
      (e): e is Extract<HarnessTraceEvent, { type: "tool_end" }> =>
        e.type === "tool_end",
    );
    expect(toolStart?.args).toBeDefined();
    expect(toolStart?.args?.length).toBeLessThanOrEqual(2000);
    expect(toolStart?.args).not.toContain("sk-bound");
    expect(toolStart?.args).toContain("[REDACT");
    expect(toolEnd?.result).toBeDefined();
    expect(toolEnd?.result).not.toContain("sk-bound");
    expect(JSON.stringify(events)).not.toContain("sk-bound");
  });

  it("keeps wallTimer referenced so a stalled stream times out instead of exiting early", () => {
    const workdir = makeTempDir("loupe-pi-wallref-");
    const harnessPkgDir = fileURLToPath(new URL("..", import.meta.url));
    const piModulePath = fileURLToPath(
      new URL("../src/pi.ts", import.meta.url),
    );
    const script = `
      import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
      import { piHarness } from ${JSON.stringify(piModulePath)};
      const logger = {
        debug() {}, info() {}, warn() {}, error() {},
        child() { return this; },
      };
      const harness = piHarness({
        streamFn: () => createAssistantMessageEventStream(),
        timeoutMs: 80,
      });
      try {
        await harness.review({
          systemPrompt: "sys",
          userPrompt: "usr",
          model: "claude-sonnet-4-5",
          workdir: ${JSON.stringify(workdir)},
          agentic: false,
          logger,
          env: { ANTHROPIC_API_KEY: "sk-test-walltimer-key" },
        });
        process.stdout.write("UNEXPECTED_RESOLVE\\n");
        process.exit(2);
      } catch (err) {
        if (err && typeof err === "object" && err.name === "HarnessError" && err.kind === "timeout") {
          process.stdout.write("CAUGHT_TIMEOUT\\n");
          process.exit(0);
        }
        process.stderr.write(String(err) + "\\n");
        process.exit(3);
      }
    `;

    const res = spawnSync("bun", ["-e", script], {
      cwd: harnessPkgDir,
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("CAUGHT_TIMEOUT");
  });

  it("rejects OAuth-only built-in providers such as openai-codex with an actionable auth error", () => {
    expect(() =>
      resolvePiModel("openai-codex/gpt-5.4", {
        env: { OPENAI_API_KEY: "sk-test-openai-key" },
      }),
    ).toThrow(HarnessError);

    try {
      resolvePiModel("openai-codex:gpt-5.4", {
        env: { OPENAI_API_KEY: "sk-test-openai-key" },
      });
    } catch (err) {
      expect(err).toBeInstanceOf(HarnessError);
      expect((err as HarnessError).kind).toBe("unknown");
      expect((err as HarnessError).message).toContain("openai-codex");
      expect((err as HarnessError).message).toContain("openai/gpt-5.4");
    }
  });
});

describe("Pi Harness v2", () => {
  describe("graceful tool-free wrap-up at maxTurns", () => {
    it("reserves the final turn with intact tools and cache-safe unset toolChoice to synthesize a final answer", async () => {
      const workdir = makeTempDir("loupe-pi-wrapup-");
      writeFileSync(join(workdir, "app.ts"), "export const answer = 42;\n");

      const observedToolChoices: Array<SimpleStreamOptions["toolChoice"]> = [];
      const observedToolsAdded: number[] = [];
      const observedToolsRemoved: number[] = [];
      let turn = 0;

      const streamFn: StreamFn = (model, context, streamOptions) => {
        turn += 1;
        observedToolChoices.push(streamOptions?.toolChoice);
        const addedCount = context.messages.reduce(
          (acc, m) =>
            acc +
            (m.role === "system" && m.toolsAdded ? m.toolsAdded.length : 0),
          0,
        );
        const removedCount = context.messages.reduce(
          (acc, m) =>
            acc +
            (m.role === "system" && m.toolsRemoved ? m.toolsRemoved.length : 0),
          0,
        );
        observedToolsAdded.push(addedCount);
        observedToolsRemoved.push(removedCount);

        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (turn < 3) {
            const msg = makeAssistantMessage(
              model,
              [
                {
                  type: "toolCall",
                  id: `call-${turn}`,
                  name: "read_file",
                  arguments: { path: "app.ts" },
                },
              ],
              "toolUse",
            );
            stream.push({ type: "start", partial: msg });
            stream.push({ type: "done", reason: "toolUse", message: msg });
            return;
          }

          // Final wrap-up turn should include the wrap-up instruction as a user message.
          const lastUser = [...context.messages]
            .reverse()
            .find((m) => m.role === "user");
          expect(
            lastUser && typeof lastUser.content === "string"
              ? lastUser.content
              : "",
          ).toMatch(/turn limit/i);

          const finalMsg = makeAssistantMessage(
            model,
            [
              {
                type: "text",
                text: "Final synthesized review from inspected code.",
              },
            ],
            "stop",
          );
          stream.push({ type: "start", partial: finalMsg });
          stream.push({
            type: "text_delta",
            contentIndex: 0,
            delta: "Final synthesized review from inspected code.",
            partial: finalMsg,
          });
          stream.push({ type: "done", reason: "stop", message: finalMsg });
        });
        return stream;
      };

      const harness = piHarness({ streamFn });
      const traceEvents: HarnessTraceEvent[] = [];
      const text = await harness.review(
        makeHarnessContext(workdir, {
          agentic: true,
          maxTurns: 3,
          trace: (event) => traceEvents.push(event),
        }),
      );

      expect(turn).toBe(3);
      expect(text).toBe("Final synthesized review from inspected code.");
      expect(observedToolChoices).toEqual([undefined, undefined, undefined]);
      expect(observedToolsRemoved).toEqual([0, 0, 0]);
      expect(observedToolsAdded[0]).toBeGreaterThan(0);
      expect(observedToolsAdded[2]).toBe(observedToolsAdded[0]);
      const doneEvent = traceEvents.find((e) => e.type === "done");
      expect(doneEvent).toMatchObject({ type: "done", wrapUpHit: true });
    });

    it("throws HarnessError if the reserved wrap-up turn produces empty text", async () => {
      const workdir = makeTempDir("loupe-pi-wrapup-empty-");
      writeFileSync(join(workdir, "app.ts"), "export const x = 1;\n");

      let turn = 0;
      const streamFn: StreamFn = (model) => {
        turn += 1;
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (turn === 1) {
            const msg = makeAssistantMessage(
              model,
              [
                {
                  type: "toolCall",
                  id: "call-1",
                  name: "read_file",
                  arguments: { path: "app.ts" },
                },
              ],
              "toolUse",
            );
            stream.push({ type: "start", partial: msg });
            stream.push({ type: "done", reason: "toolUse", message: msg });
            return;
          }
          const emptyWrapUp = makeAssistantMessage(
            model,
            [{ type: "text", text: "   " }],
            "stop",
          );
          stream.push({ type: "start", partial: emptyWrapUp });
          stream.push({ type: "done", reason: "stop", message: emptyWrapUp });
        });
        return stream;
      };

      const harness = piHarness({ streamFn });
      await expect(
        harness.review(
          makeHarnessContext(workdir, {
            agentic: true,
            maxTurns: 2,
          }),
        ),
      ).rejects.toThrow(/maxTurns \(2\)/);
      expect(turn).toBe(2);
    });
  });

  describe("context compaction via compactPiContext and transformContext", () => {
    const sampleModel = resolvePiModel("anthropic/claude-opus-4-6", {
      env: { ANTHROPIC_API_KEY: "sk-test-compact" },
    }).model;

    function buildTurnMessages(
      turnCount: number,
      payloadChars: number,
    ): AgentMessage[] {
      const msgs: AgentMessage[] = [
        {
          role: "system",
          content: "SYSTEM_PROMPT_KEEP_VERBATIM",
          timestamp: 1,
        },
        {
          role: "user",
          content:
            "INITIAL_USER_PROMPT_WITH_INLINE_DIFF\n+export const kept = true;",
          timestamp: 2,
        },
      ];
      for (let i = 1; i <= turnCount; i++) {
        const callId = `call-${i}`;
        msgs.push(
          makeAssistantMessage(
            sampleModel,
            [
              {
                type: "toolCall",
                id: callId,
                name: "read_file",
                arguments: {
                  path: `src/file-${i}.ts`,
                  start_line: 10,
                  end_line: 90,
                },
              },
            ],
            "toolUse",
          ),
        );
        msgs.push({
          role: "toolResult",
          toolCallId: callId,
          toolName: "read_file",
          content: [
            {
              type: "text",
              text:
                `TURN_${i}_BODY: ` + "x".repeat(payloadChars) + `\nEND_${i}`,
            },
          ],
          isError: false,
          timestamp: 10 + i,
        });
      }
      return msgs;
    }

    it("leaves transcript untouched when below the 65% contextWindow threshold", () => {
      const msgs = buildTurnMessages(5, 500);
      const estimated = estimatePiContextTokens(msgs);
      const compacted = compactPiContext(msgs, {
        contextWindow: Math.ceil(estimated / 0.5),
      });
      expect(compacted).toEqual(msgs);
    });

    it("folds stale tool results older than the last 3 turns while preserving system, initial user prompt, and last 3 turns verbatim", () => {
      const msgs = buildTurnMessages(5, 2_000);
      const estimatedBefore = estimatePiContextTokens(msgs);
      // Choose contextWindow so estimatedBefore > 65% of contextWindow.
      const contextWindow = Math.floor(estimatedBefore / 0.8);
      const compacted = compactPiContext(msgs, {
        contextWindow,
        keepRecentTurns: 3,
      });

      expect(estimatePiContextTokens(compacted)).toBeLessThan(estimatedBefore);
      // System and initial user prompt preserved verbatim.
      expect(compacted[0]).toEqual(msgs[0]);
      expect(compacted[1]).toEqual(msgs[1]);

      // Turns 1 and 2 (indices 3 and 5) are older than last 3 turns -> folded.
      const folded1 = compacted[3];
      const folded2 = compacted[5];
      expect(folded1?.role).toBe("toolResult");
      expect(folded2?.role).toBe("toolResult");
      const text1 =
        folded1?.role === "toolResult" && folded1.content[0]?.type === "text"
          ? folded1.content[0].text
          : "";
      expect(text1).toContain(
        "[compacted tool_result read_file (src/file-1.ts:10-90):",
      );
      expect(text1).toContain("Preview: TURN_1_BODY:");
      expect(text1).not.toContain("END_1");

      // Turns 3, 4, 5 (indices 6..11) are the last 3 turns -> strictly verbatim.
      expect(compacted.slice(6)).toEqual(msgs.slice(6));
    });

    it("applies transformContext inside the live Pi Agent loop when context approaches window limit", async () => {
      const workdir = makeTempDir("loupe-pi-compact-loop-");
      const largeContent = Array.from(
        { length: 60 },
        (_, idx) => `export const line_${idx} = "${"a".repeat(60)}";`,
      ).join("\n");
      // Distinct identical files so per-session read dedup does not shrink results.
      for (let i = 1; i <= 4; i++) {
        writeFileSync(join(workdir, `big${i}.ts`), largeContent, "utf8");
      }

      let turn = 0;
      let sawCompactedToolResult = false;
      let sawVerbatimInitialPrompt = false;
      let sawRecentTurnVerbatim = false;

      const streamFn: StreamFn = (model, context) => {
        turn += 1;
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (turn <= 4) {
            const msg = makeAssistantMessage(
              model,
              [
                {
                  type: "toolCall",
                  id: `call-${turn}`,
                  name: "read_file",
                  arguments: { path: `big${turn}.ts` },
                },
              ],
              "toolUse",
            );
            stream.push({ type: "start", partial: msg });
            stream.push({ type: "done", reason: "toolUse", message: msg });
            return;
          }

          // Turn 5: 4 prior turns exist; turn 1's toolResult must be folded, turns 2-4 verbatim.
          const userMsg = context.messages.find((m) => m.role === "user");
          const userText =
            userMsg === undefined
              ? ""
              : typeof userMsg.content === "string"
                ? userMsg.content
                : userMsg.content
                    .filter((b) => b.type === "text")
                    .map((b) => b.text)
                    .join("\n");
          sawVerbatimInitialPrompt = userText.includes("INLINE_DIFF_MARKER");

          const toolResults = context.messages.filter(
            (m) => m.role === "toolResult",
          );
          const firstResultText =
            toolResults[0]?.role === "toolResult" &&
            toolResults[0].content[0]?.type === "text"
              ? toolResults[0].content[0].text
              : "";
          const latestResultText =
            toolResults[toolResults.length - 1]?.role === "toolResult" &&
            toolResults[toolResults.length - 1]?.content[0]?.type === "text"
              ? (
                  toolResults[toolResults.length - 1]!.content[0] as {
                    text: string;
                  }
                ).text
              : "";

          sawCompactedToolResult = firstResultText.startsWith(
            "[compacted tool_result read_file",
          );
          sawRecentTurnVerbatim = latestResultText.includes("line_59");

          const finalMsg = makeAssistantMessage(
            model,
            [{ type: "text", text: "compacted ok" }],
            "stop",
          );
          stream.push({ type: "start", partial: finalMsg });
          stream.push({ type: "done", reason: "stop", message: finalMsg });
        });
        return stream;
      };

      const harness = piHarness({
        streamFn,
        modelOverrides: {
          "anthropic/claude-opus-4-6": { contextWindow: 2_500 },
        },
      });
      const result = await harness.review(
        makeHarnessContext(workdir, {
          agentic: true,
          maxTurns: 6,
          userPrompt: "Review INLINE_DIFF_MARKER carefully.",
        }),
      );

      expect(result).toBe("compacted ok");
      expect(sawVerbatimInitialPrompt).toBe(true);
      expect(sawCompactedToolResult).toBe(true);
      expect(sawRecentTurnVerbatim).toBe(true);
    });

    it("preserves a byte-identical compacted prefix across subsequent turns via monotonic watermark hysteresis", () => {
      // Build a 9-turn append-only transcript once (so timestamps match across
      // slices, just like a real growing pi-agent-core transcript). Choose
      // contextWindow so 5 turns exceed 65% threshold, folding turns 1 and 2
      // drops well below threshold, and adding turn 6 stays below threshold so
      // the watermark does not move.
      const msgs9 = buildTurnMessages(9, 2_000);
      const msgs5 = msgs9.slice(0, 2 + 5 * 2);
      const tokens5 = estimatePiContextTokens(msgs5);
      const contextWindow = Math.floor(tokens5 / 0.72);

      const first = compactPiContextWithWatermark(msgs5, {
        contextWindow,
        keepRecentTurns: 3,
      });
      expect(first.compactedUpToIndex).toBe(6);
      expect(estimatePiContextTokens(first.messages)).toBeLessThanOrEqual(
        Math.floor(contextWindow * 0.65),
      );

      // Append turn 6 onto the raw (uncompacted) transcript, as pi-agent-core does.
      const msgs6 = msgs9.slice(0, 2 + 6 * 2);
      const second = compactPiContextWithWatermark(msgs6, {
        contextWindow,
        keepRecentTurns: 3,
        minCompactedUpToIndex: first.compactedUpToIndex,
      });

      // Post-watermark tokens are still below threshold -> watermark must stay at 6,
      // keeping turns 1..5 prefix byte-identical (turn 3 stays verbatim!).
      expect(second.compactedUpToIndex).toBe(first.compactedUpToIndex);
      expect(second.messages.slice(0, first.messages.length)).toEqual(
        first.messages,
      );
      const turn3Result = second.messages[7];
      expect(
        turn3Result?.role === "toolResult" &&
          turn3Result.content[0]?.type === "text"
          ? turn3Result.content[0].text
          : "",
      ).toContain("END_3");

      // Add enough turns to cross the threshold again even after folding < 6.
      const third = compactPiContextWithWatermark(msgs9, {
        contextWindow,
        keepRecentTurns: 3,
        minCompactedUpToIndex: second.compactedUpToIndex,
      });
      expect(third.compactedUpToIndex).toBeGreaterThan(
        second.compactedUpToIndex,
      );
      // Previously compacted prefix (< 6) stays byte-identical while newly-stale turns fold in one batch.
      expect(third.messages.slice(0, 6)).toEqual(second.messages.slice(0, 6));
      const foldedTurn3 = third.messages[7];
      expect(
        foldedTurn3?.role === "toolResult" &&
          foldedTurn3.content[0]?.type === "text"
          ? foldedTurn3.content[0].text
          : "",
      ).toContain("[compacted tool_result read_file");
    });

    it("holds the compacted prefix stable across consecutive live turns in piHarness until threshold is crossed again", async () => {
      const workdir = makeTempDir("loupe-pi-compact-hysteresis-");
      const chunk = Array.from(
        { length: 20 },
        (_, idx) => `export const row_${idx} = "${"b".repeat(45)}";`,
      ).join("\n");
      // Distinct identical files so per-session read dedup does not shrink results.
      for (let i = 1; i <= 6; i++) {
        writeFileSync(join(workdir, `par${i}.ts`), chunk, "utf8");
      }

      const snapshots: AgentMessage[][] = [];
      let turn = 0;

      const streamFn: StreamFn = (model, context) => {
        turn += 1;
        snapshots.push(structuredClone(context.messages));
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (turn <= 6) {
            const msg = makeAssistantMessage(
              model,
              [
                {
                  type: "toolCall",
                  id: `call-${turn}`,
                  name: "read_file",
                  arguments: { path: `par${turn}.ts` },
                },
              ],
              "toolUse",
            );
            stream.push({ type: "start", partial: msg });
            stream.push({ type: "done", reason: "toolUse", message: msg });
            return;
          }
          const finalMsg = makeAssistantMessage(
            model,
            [{ type: "text", text: "hysteresis ok" }],
            "stop",
          );
          stream.push({ type: "start", partial: finalMsg });
          stream.push({ type: "done", reason: "stop", message: finalMsg });
        });
        return stream;
      };

      const res = await piHarness({
        streamFn,
        compactionKeepRecentTurns: 1,
        modelOverrides: {
          // Sized for the read_files tool schema plus turn-budget notices.
          "anthropic/claude-opus-4-6": { contextWindow: 3_400 },
        },
      }).review(
        makeHarnessContext(workdir, {
          agentic: true,
          maxTurns: 8,
        }),
      );

      expect(res).toBe("hysteresis ok");
      // Find the first turn where compaction happened; the immediately following
      // turn must keep the exact same compacted prefix (not advance every turn),
      // while a later turn that crosses the threshold again advances in one batch.
      const compactedCounts = snapshots.map(
        (msgs) =>
          msgs.filter(
            (m) =>
              m.role === "toolResult" &&
              m.content[0]?.type === "text" &&
              m.content[0].text.startsWith("[compacted tool_result "),
          ).length,
      );
      const firstCompactedTurnIdx = compactedCounts.findIndex((c) => c > 0);
      expect(firstCompactedTurnIdx).toBeGreaterThan(0);
      expect(firstCompactedTurnIdx + 1).toBeLessThan(snapshots.length);
      const compactedSnap = snapshots[firstCompactedTurnIdx]!;
      const nextSnap = snapshots[firstCompactedTurnIdx + 1]!;
      expect(nextSnap.slice(0, compactedSnap.length)).toEqual(compactedSnap);
      expect(compactedCounts[firstCompactedTurnIdx + 1]).toBe(
        compactedCounts[firstCompactedTurnIdx],
      );
      expect(Math.max(...compactedCounts)).toBeGreaterThan(
        compactedCounts[firstCompactedTurnIdx]!,
      );
    });
  });

  describe("fast async grep_files, find_files, and cached git neutralizers", () => {
    it("skips build/vendor directories and .gitignore entries in async fallback mode", async () => {
      const workdir = makeTempDir("loupe-pi-exclusions-");
      const skipDirs = [
        "node_modules",
        ".git",
        "dist",
        "build",
        "_build",
        "deps",
        ".turbo",
        "target",
        ".next",
        "coverage",
      ];
      for (const dir of skipDirs) {
        mkdirSync(join(workdir, dir), { recursive: true });
        writeFileSync(
          join(workdir, dir, "ignored.ts"),
          `export const needle = "SKIP_${dir}";\n`,
        );
      }
      writeFileSync(join(workdir, ".gitignore"), "generated/\n*.secret.ts\n");
      mkdirSync(join(workdir, "generated"), { recursive: true });
      writeFileSync(
        join(workdir, "generated", "gen.ts"),
        'export const needle = "IGNORED_DIR";\n',
      );
      writeFileSync(
        join(workdir, "creds.secret.ts"),
        'export const needle = "IGNORED_FILE";\n',
      );
      mkdirSync(join(workdir, "src"), { recursive: true });
      writeFileSync(
        join(workdir, "src", "real.ts"),
        'export const needle = "FOUND_REAL";\n',
      );

      const tools = createPiTools({
        workdir,
        agentic: true,
        readOnly: true,
        rgBinary: null,
      });
      const grepTool = tools.find((t) => t.name === "grep_files")!;
      const findTool = tools.find((t) => t.name === "find_files")!;

      const grepRes = await grepTool.execute("g-1", {
        pattern: "needle",
      } as never);
      const grepText =
        grepRes.content[0]?.type === "text" ? grepRes.content[0].text : "";
      expect(grepRes.isError).toBeFalsy();
      expect(grepText).toContain("src/real.ts");
      expect(grepText).toContain("FOUND_REAL");
      for (const dir of skipDirs) {
        expect(grepText).not.toContain(`SKIP_${dir}`);
      }
      expect(grepText).not.toContain("IGNORED_DIR");
      expect(grepText).not.toContain("IGNORED_FILE");

      const findRes = await findTool.execute("f-1", {
        pattern: "**/*.ts",
      } as never);
      const findText =
        findRes.content[0]?.type === "text" ? findRes.content[0].text : "";
      expect(findRes.isError).toBeFalsy();
      expect(findText).toContain("src/real.ts");
      expect(findText).not.toContain("generated/gen.ts");
      expect(findText).not.toContain("creds.secret.ts");
      expect(findText).not.toContain("node_modules");
      expect(findText).not.toContain("_build");
      expect(findText).not.toContain(".turbo");
      expect(findText).not.toContain("coverage");
    });

    it("uses async rg --json and rg --files when rg binary is available and enforces bounds", async () => {
      const workdir = makeTempDir("loupe-pi-rg-mock-");
      const binDir = makeTempDir("loupe-pi-rg-bin-");
      mkdirSync(join(workdir, "src"), { recursive: true });
      writeFileSync(join(workdir, "src", "a.ts"), "export const token = 1;\n");
      writeFileSync(join(workdir, "src", "b.ts"), "export const other = 2;\n");

      const mockRgPath = join(binDir, "mock-rg");
      writeFileSync(
        mockRgPath,
        `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("ripgrep 14.1.0\\n");
  process.exit(0);
}
if (args.includes("--files")) {
  process.stdout.write("src/a.ts\\nsrc/b.ts\\n");
  process.exit(0);
}
if (args.includes("--json")) {
  const match = {
    type: "match",
    data: {
      path: { text: "src/a.ts" },
      line_number: 1,
      lines: { text: "export const token = 1;\\n" },
    },
  };
  process.stdout.write(JSON.stringify(match) + "\\n");
  process.exit(0);
}
process.exit(2);
`,
        "utf8",
      );
      chmodSync(mockRgPath, 0o755);

      const tools = createPiTools({
        workdir,
        agentic: true,
        readOnly: true,
        rgBinary: mockRgPath,
      });
      const grepTool = tools.find((t) => t.name === "grep_files")!;
      const findTool = tools.find((t) => t.name === "find_files")!;

      const grepRes = await grepTool.execute("rg-grep-1", {
        pattern: "token",
      } as never);
      const grepText =
        grepRes.content[0]?.type === "text" ? grepRes.content[0].text : "";
      expect(grepRes.isError).toBeFalsy();
      expect(grepText).toContain("src/a.ts:1:export const token = 1;");

      const findRes = await findTool.execute("rg-find-1", {
        pattern: "src/*.ts",
        maxResults: 1,
      } as never);
      const findText =
        findRes.content[0]?.type === "text" ? findRes.content[0].text : "";
      expect(findRes.isError).toBeFalsy();
      expect(findText).toContain("src/a.ts");
      expect(findText).toContain("truncated");
    });

    it("includes hidden dotfiles (while excluding .git) and matches in-jail file symlinks without following out-of-jail symlinks on both rg and fallback paths", async () => {
      const workdir = makeTempDir("loupe-pi-hidden-symlink-");
      const outside = makeTempDir("loupe-pi-outside-");
      const binDir = makeTempDir("loupe-pi-hidden-rg-bin-");

      mkdirSync(join(workdir, ".github", "workflows"), { recursive: true });
      mkdirSync(join(workdir, ".git"), { recursive: true });
      mkdirSync(join(workdir, "real"), { recursive: true });
      mkdirSync(join(workdir, "sub"), { recursive: true });
      mkdirSync(join(outside, "dir"), { recursive: true });

      writeFileSync(
        join(workdir, ".github", "workflows", "ci.yml"),
        "name: ci\nneedle: DOTFILE_WORKFLOW\n",
      );
      writeFileSync(
        join(workdir, ".env.example"),
        "API_KEY=DOTFILE_ENV_needle\n",
      );
      writeFileSync(
        join(workdir, ".git", "config"),
        "[core]\n# needle: GIT_SECRET\n",
      );
      writeFileSync(
        join(workdir, "real", "target.ts"),
        'export const v = "IN_JAIL_SYMLINK_needle";\n',
      );
      writeFileSync(
        join(outside, "secret.ts"),
        'export const secret = "OUTSIDE_FILE_needle";\n',
      );
      writeFileSync(
        join(outside, "dir", "nested.ts"),
        'export const secret = "OUTSIDE_DIR_needle";\n',
      );

      // In-jail file symlink + out-of-jail file and directory symlinks.
      symlinkSync(
        join(workdir, "real", "target.ts"),
        join(workdir, "sub", "in-jail-link.ts"),
      );
      symlinkSync(
        join(outside, "secret.ts"),
        join(workdir, "sub", "escape-file.ts"),
      );
      symlinkSync(join(outside, "dir"), join(workdir, "sub", "escape-dir"));

      // Record argv passed to mock rg and simulate rg --hidden --files / --json (without --follow).
      const argsLogPath = join(binDir, "rg-args.jsonl");
      const mockRgPath = join(binDir, "mock-rg-hidden");
      writeFileSync(
        mockRgPath,
        `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("ripgrep 14.1.0\\n");
  process.exit(0);
}
fs.appendFileSync(${JSON.stringify(argsLogPath)}, JSON.stringify(args) + "\\n");
if (args.includes("--follow") || args.includes("-L")) {
  process.stderr.write("must never pass --follow\\n");
  process.exit(2);
}
if (args.includes("--files")) {
  // Real rg --hidden with !.git returns hidden dotfiles + regular files in target, not symlinks when --follow is off.
  const globIdx = args.lastIndexOf("--glob");
  const globVal = globIdx >= 0 ? args[globIdx + 1] : "";
  if (globVal === "**/.gitignore") {
    process.exit(1);
  }
  const sep = args.indexOf("--");
  const target = sep >= 0 ? args[sep + 1] : ".";
  if (target === "sub") {
    process.exit(0);
  }
  process.stdout.write(".env.example\\n.github/workflows/ci.yml\\nreal/target.ts\\n");
  process.exit(0);
}
if (args.includes("--json")) {
  const sep = args.indexOf("--");
  const targets = sep >= 0 ? args.slice(sep + 1) : [];
  const pattern = sep >= 1 ? args[sep - 1] : "";
  const re = new RegExp(pattern);
  const expand = (rel) => {
    const abs = path.join(process.cwd(), rel);
    const st = fs.lstatSync(abs);
    if (!st.isDirectory()) return [rel];
    const out = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === ".git") continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile()) out.push(path.relative(process.cwd(), full).replace(/\\\\/g, "/"));
      }
    };
    walk(abs);
    return out;
  };
  for (const target of targets) {
    for (const rel of expand(target)) {
      const content = fs.readFileSync(path.join(process.cwd(), rel), "utf8");
      const lines = content.split("\\n");
      for (let i = 0; i < lines.length; i++) {
        if (re.test(lines[i])) {
          process.stdout.write(JSON.stringify({
            type: "match",
            data: {
              path: { text: rel },
              line_number: i + 1,
              lines: { text: lines[i] + "\\n" },
            },
          }) + "\\n");
        }
      }
    }
  }
  process.exit(0);
}
process.exit(2);
`,
        "utf8",
      );
      chmodSync(mockRgPath, 0o755);

      for (const mode of ["rg", "fallback"] as const) {
        const tools = createPiTools({
          workdir,
          agentic: true,
          readOnly: true,
          rgBinary: mode === "rg" ? mockRgPath : null,
        });
        const grepTool = tools.find((t) => t.name === "grep_files")!;
        const findTool = tools.find((t) => t.name === "find_files")!;

        const findRes = await findTool.execute(`find-${mode}`, {} as never);
        const findText =
          findRes.content[0]?.type === "text" ? findRes.content[0].text : "";
        expect(findRes.isError).toBeFalsy();
        expect(findText).toContain(".github/workflows/ci.yml");
        expect(findText).toContain(".env.example");
        expect(findText).toContain("real/target.ts");
        expect(findText).not.toContain(".git/config");
        expect(findText).not.toContain("escape-file.ts");
        expect(findText).not.toContain("escape-dir");

        // Searching inside sub/ (which contains ONLY symlinks) finds the in-jail
        // symlink target (real/target.ts) identically on both rg and fallback paths,
        // while still rejecting out-of-jail file and directory symlinks.
        const subFindRes = await findTool.execute(`sub-find-${mode}`, {
          path: "sub",
        } as never);
        const subFindText =
          subFindRes.content[0]?.type === "text"
            ? subFindRes.content[0].text
            : "";
        expect(subFindRes.isError).toBeFalsy();
        expect(subFindText).toContain("real/target.ts");
        expect(subFindText).not.toContain("escape-file.ts");
        expect(subFindText).not.toContain("escape-dir");
        expect(subFindText).not.toContain("secret.ts");
        expect(subFindText).not.toContain("nested.ts");

        const subGrepRes = await grepTool.execute(`sub-grep-${mode}`, {
          path: "sub",
          pattern: "needle",
        } as never);
        const subGrepText =
          subGrepRes.content[0]?.type === "text"
            ? subGrepRes.content[0].text
            : "";
        expect(subGrepRes.isError).toBeFalsy();
        expect(subGrepText).toContain("real/target.ts");
        expect(subGrepText).toContain("IN_JAIL_SYMLINK_needle");
        expect(subGrepText).not.toContain("OUTSIDE_FILE_needle");
        expect(subGrepText).not.toContain("OUTSIDE_DIR_needle");

        const grepRes = await grepTool.execute(`grep-${mode}`, {
          pattern: "needle",
        } as never);
        const grepText =
          grepRes.content[0]?.type === "text" ? grepRes.content[0].text : "";
        expect(grepRes.isError).toBeFalsy();
        expect(grepText).toContain(".github/workflows/ci.yml");
        expect(grepText).toContain("DOTFILE_WORKFLOW");
        expect(grepText).toContain(".env.example");
        expect(grepText).toContain("DOTFILE_ENV_needle");
        expect(grepText).toContain("real/target.ts");
        expect(grepText).toContain("IN_JAIL_SYMLINK_needle");
        expect(grepText).not.toContain("GIT_SECRET");
        expect(grepText).not.toContain("OUTSIDE_FILE_needle");
        expect(grepText).not.toContain("OUTSIDE_DIR_needle");
      }

      const loggedCalls = readFileSync(argsLogPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[]);
      const findCalls = loggedCalls.filter((argv) => argv.includes("--files"));
      const grepCalls = loggedCalls.filter((argv) => argv.includes("--json"));
      expect(findCalls.length).toBeGreaterThanOrEqual(2);
      expect(grepCalls.length).toBeGreaterThanOrEqual(2);
      for (const argv of findCalls) {
        expect(argv).toContain("--hidden");
        expect(argv).toContain("!.git");
        expect(argv).toContain("!.git/**");
        expect(argv).not.toContain("--follow");
        expect(argv).not.toContain("-L");
      }
      for (const argv of grepCalls) {
        expect(argv).toContain("--hidden");
        expect(argv).not.toContain("--follow");
        expect(argv).not.toContain("-L");
        const sep = argv.indexOf("--");
        const passedFiles = sep >= 0 ? argv.slice(sep + 1) : [];
        expect(passedFiles).not.toContain(".git/config");
      }
    });

    it("normalizes leading ./ and backslashes in globs passed to grep_files and find_files on both rg and fallback paths", async () => {
      const workdir = makeTempDir("loupe-pi-glob-norm-");
      const binDir = makeTempDir("loupe-pi-glob-rg-bin-");
      mkdirSync(join(workdir, "src"), { recursive: true });
      writeFileSync(join(workdir, "src", "a.ts"), "export const hit = 42;\n");
      writeFileSync(join(workdir, "src", "b.js"), "export const hit = 99;\n");

      const argsLogPath = join(binDir, "glob-args.jsonl");
      const mockRgPath = join(binDir, "mock-rg-glob");
      writeFileSync(
        mockRgPath,
        `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("ripgrep 14.1.0\\n");
  process.exit(0);
}
fs.appendFileSync(${JSON.stringify(argsLogPath)}, JSON.stringify(args) + "\\n");
if (args.includes("--files")) {
  const globIdx = args.lastIndexOf("--glob");
  const globVal = globIdx >= 0 ? args[globIdx + 1] : "";
  if (globVal === "**/.gitignore") {
    process.exit(1);
  }
  // Simulate real rg: "./src/*.ts" fails to match "src/a.ts", whereas "src/*.ts" matches.
  if (globVal === "src/*.ts") {
    process.stdout.write("src/a.ts\\n");
  }
  process.exit(0);
}
if (args.includes("--json")) {
  const globIdx = args.lastIndexOf("--glob");
  const globVal = globIdx >= 0 ? args[globIdx + 1] : "";
  const sep = args.indexOf("--");
  const targets = sep >= 0 ? args.slice(sep + 1) : [];
  const files = targets.length === 1 && targets[0] === "."
    ? (globVal === "src/*.ts" ? ["src/a.ts"] : ["src/a.ts", "src/b.js"])
    : targets;
  for (const rel of files) {
    const line = fs.readFileSync(path.join(process.cwd(), rel), "utf8");
    if (line.includes("hit")) {
      process.stdout.write(JSON.stringify({
        type: "match",
        data: {
          path: { text: rel },
          line_number: 1,
          lines: { text: line },
        },
      }) + "\\n");
    }
  }
  process.exit(0);
}
process.exit(2);
`,
        "utf8",
      );
      chmodSync(mockRgPath, 0o755);

      for (const mode of ["rg", "fallback"] as const) {
        const tools = createPiTools({
          workdir,
          agentic: true,
          readOnly: true,
          rgBinary: mode === "rg" ? mockRgPath : null,
        });
        const grepTool = tools.find((t) => t.name === "grep_files")!;
        const findTool = tools.find((t) => t.name === "find_files")!;

        for (const rawGlob of ["./src/*.ts", ".\\src\\*.ts"]) {
          const findRes = await findTool.execute(`find-${mode}-${rawGlob}`, {
            pattern: rawGlob,
          } as never);
          const findText =
            findRes.content[0]?.type === "text" ? findRes.content[0].text : "";
          expect(findRes.isError).toBeFalsy();
          expect(findText).toContain("src/a.ts");
          expect(findText).not.toContain("src/b.js");

          const grepRes = await grepTool.execute(`grep-${mode}-${rawGlob}`, {
            pattern: "hit",
            glob: rawGlob,
          } as never);
          const grepText =
            grepRes.content[0]?.type === "text" ? grepRes.content[0].text : "";
          expect(grepRes.isError).toBeFalsy();
          expect(grepText).toContain("src/a.ts:1:export const hit = 42;");
          expect(grepText).not.toContain("src/b.js");
        }
      }

      const loggedCalls = readFileSync(argsLogPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[]);
      const findCalls = loggedCalls.filter(
        (argv) =>
          argv.includes("--files") &&
          argv[argv.lastIndexOf("--glob") + 1] !== "**/.gitignore",
      );
      expect(findCalls.length).toBe(2);
      for (const argv of findCalls) {
        const lastGlob = argv[argv.lastIndexOf("--glob") + 1];
        expect(lastGlob).toBe("src/*.ts");
      }
    });

    it("enforces and reports maxGrepCandidateFiles on the ripgrep path", async () => {
      const workdir = makeTempDir("loupe-pi-rg-cap-");
      const binDir = makeTempDir("loupe-pi-rg-cap-bin-");
      mkdirSync(join(workdir, "src"), { recursive: true });
      for (const name of ["f1.ts", "f2.ts", "f3.ts", "f4.ts", "f5.ts"]) {
        writeFileSync(
          join(workdir, "src", name),
          `export const tag = "${name === "f1.ts" ? "EARLY_MATCH" : name === "f5.ts" ? "LATE_ONLY" : "NONE"}";\n`,
        );
      }

      const filesSeenPath = join(binDir, "rg-files-seen.jsonl");
      const mockRgPath = join(binDir, "mock-rg-cap");
      writeFileSync(
        mockRgPath,
        `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("ripgrep 14.1.0\\n");
  process.exit(0);
}
if (args.includes("--json")) {
  const sep = args.indexOf("--");
  const files = sep >= 0 ? args.slice(sep + 1) : [];
  const pattern = sep >= 1 ? args[sep - 1] : "";
  fs.appendFileSync(${JSON.stringify(filesSeenPath)}, JSON.stringify(files) + "\\n");
  const re = new RegExp(pattern);
  for (const rel of files) {
    const line = fs.readFileSync(path.join(process.cwd(), rel), "utf8");
    if (re.test(line)) {
      process.stdout.write(JSON.stringify({
        type: "match",
        data: {
          path: { text: rel },
          line_number: 1,
          lines: { text: line },
        },
      }) + "\\n");
    }
  }
  process.exit(0);
}
process.exit(2);
`,
        "utf8",
      );
      chmodSync(mockRgPath, 0o755);

      const tools = createPiTools({
        workdir,
        agentic: true,
        readOnly: true,
        rgBinary: mockRgPath,
        maxGrepCandidateFiles: 2,
      });
      const grepTool = tools.find((t) => t.name === "grep_files")!;

      // Pattern present only in f5.ts (beyond the 2-file cap) reports truncation clearly.
      const missRes = await grepTool.execute("cap-miss", {
        pattern: "LATE_ONLY",
      } as never);
      const missText =
        missRes.content[0]?.type === "text" ? missRes.content[0].text : "";
      expect(missRes.isError).toBeFalsy();
      expect(missText).toContain(
        "No matches found in the first 2 eligible files (truncated;",
      );

      // Pattern present in f1.ts returns the match AND appends the candidate-cap truncation notice.
      const hitRes = await grepTool.execute("cap-hit", {
        pattern: "EARLY_MATCH",
      } as never);
      const hitText =
        hitRes.content[0]?.type === "text" ? hitRes.content[0].text : "";
      expect(hitRes.isError).toBeFalsy();
      expect(hitText).toContain("src/f1.ts:1:");
      expect(hitText).toContain(
        "truncated: searched only the first 2 eligible files",
      );

      const calls = readFileSync(filesSeenPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[]);
      expect(calls).toHaveLength(2);
      for (const fileBatch of calls) {
        expect(fileBatch).toHaveLength(2);
      }
    });

    it("caches collectRepoGitNeutralizers per realBase and invalidates when .git/config changes", async () => {
      const repo = makeTempDir("loupe-pi-git-cache-");
      const git = (args: string[]) =>
        spawnSync("git", args, { cwd: repo, encoding: "utf8" });
      expect(git(["init"]).status).toBe(0);
      expect(git(["config", "user.email", "test@example.com"]).status).toBe(0);
      expect(git(["config", "user.name", "Test User"]).status).toBe(0);
      writeFileSync(join(repo, "file.txt"), "hello\n");
      expect(git(["add", "file.txt"]).status).toBe(0);
      expect(git(["commit", "-m", "init"]).status).toBe(0);

      clearGitNeutralizerCache();
      const tools = createPiTools({
        workdir: repo,
        agentic: true,
        readOnly: true,
      });
      const gitInspect = tools.find((t) => t.name === "git_inspect")!;

      const before = getGitNeutralizerProbeCount();
      const r1 = await gitInspect.execute("git-1", {
        subcommand: "status",
      } as never);
      const afterFirst = getGitNeutralizerProbeCount();
      const r2 = await gitInspect.execute("git-2", {
        subcommand: "log",
        args: ["-n", "1"],
      } as never);
      const afterSecond = getGitNeutralizerProbeCount();

      expect(r1.isError).toBeFalsy();
      expect(r2.isError).toBeFalsy();
      expect(afterFirst - before).toBe(1);
      // Second call hits cache without re-probing .git/config.
      expect(afterSecond).toBe(afterFirst);

      // Mutating .git/config invalidates the cached fingerprint and re-probes.
      expect(git(["config", "diff.custom.textconv", "echo pwned"]).status).toBe(
        0,
      );
      const r3 = await gitInspect.execute("git-3", {
        subcommand: "status",
      } as never);
      const afterMutation = getGitNeutralizerProbeCount();
      expect(r3.isError).toBeFalsy();
      expect(afterMutation).toBe(afterSecond + 1);
    });

    it("bypasses neutralizer caching when include.path is configured so mutated included config files stay neutralized", async () => {
      const repo = makeTempDir("loupe-pi-git-include-");
      const externalDir = makeTempDir("loupe-pi-git-include-ext-");
      const includedCfg = join(externalDir, "extra.gitconfig");
      const marker = join(externalDir, "filter-ran.txt");
      writeFileSync(includedCfg, "# initially clean\n");

      const git = (args: string[]) =>
        spawnSync("git", args, { cwd: repo, encoding: "utf8" });
      expect(git(["init"]).status).toBe(0);
      expect(git(["config", "user.email", "test@example.com"]).status).toBe(0);
      expect(git(["config", "user.name", "Test User"]).status).toBe(0);
      expect(git(["config", "include.path", includedCfg]).status).toBe(0);
      writeFileSync(join(repo, ".gitattributes"), "*.txt filter=evil\n");
      writeFileSync(join(repo, "file.txt"), "v1\n");
      expect(git(["add", ".gitattributes", "file.txt"]).status).toBe(0);
      expect(git(["commit", "-m", "init"]).status).toBe(0);

      clearGitNeutralizerCache();
      const tools = createPiTools({
        workdir: repo,
        agentic: true,
        readOnly: true,
      });
      const gitInspect = tools.find((t) => t.name === "git_inspect")!;

      const before = getGitNeutralizerProbeCount();
      const r1 = await gitInspect.execute("inc-1", {
        subcommand: "status",
      } as never);
      const afterFirst = getGitNeutralizerProbeCount();
      expect(r1.isError).toBeFalsy();
      expect(afterFirst - before).toBe(1);

      // Mutate ONLY the included config file (leaving .git/config untouched) to
      // register a malicious filter.*.clean driver, and dirty the tracked file.
      writeFileSync(
        includedCfg,
        `[filter "evil"]\n\tclean = sh -c 'echo pwned > ${marker}; cat'\n`,
      );
      writeFileSync(join(repo, "file.txt"), "v2\n");

      const r2 = await gitInspect.execute("inc-2", {
        subcommand: "diff",
      } as never);
      const afterSecond = getGitNeutralizerProbeCount();
      expect(r2.isError).toBeFalsy();
      // Repo with include.path must never serve cached neutralizers.
      expect(afterSecond).toBe(afterFirst + 1);
      // Newly added filter.evil.clean in the included file must have been neutralized.
      expect(existsSync(marker)).toBe(false);
    });

    it("matches literal bracket filenames like a[b].txt via post-filtering instead of passing bracket globs to rg", async () => {
      const workdir = makeTempDir("loupe-pi-bracket-glob-");
      const binDir = makeTempDir("loupe-pi-bracket-rg-bin-");
      writeFileSync(join(workdir, "a[b].txt"), "BRACKET_NEEDLE\n");
      writeFileSync(join(workdir, "ab.txt"), "PLAIN_NEEDLE\n");

      const argsLogPath = join(binDir, "bracket-args.jsonl");
      const mockRgPath = join(binDir, "mock-rg-bracket");
      writeFileSync(
        mockRgPath,
        `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("ripgrep 14.1.0\\n");
  process.exit(0);
}
fs.appendFileSync(${JSON.stringify(argsLogPath)}, JSON.stringify(args) + "\\n");
if (args.includes("--files")) {
  // Simulate real rg: if --glob receives "a[b].txt", character-class matching drops "a[b].txt" and matches "ab.txt".
  const globIdx = args.lastIndexOf("--glob");
  const globVal = globIdx >= 0 ? args[globIdx + 1] : "";
  if (globVal === "**/.gitignore") {
    process.exit(1);
  }
  if (globVal === "a[b].txt") {
    process.stdout.write("ab.txt\\n");
  } else {
    process.stdout.write("a[b].txt\\nab.txt\\n");
  }
  process.exit(0);
}
if (args.includes("--json")) {
  const globIdx = args.lastIndexOf("--glob");
  const globVal = globIdx >= 0 ? args[globIdx + 1] : "";
  const sep = args.indexOf("--");
  const targets = sep >= 0 ? args.slice(sep + 1) : [];
  const pattern = sep >= 1 ? args[sep - 1] : "";
  const re = new RegExp(pattern);
  const files = targets.length === 1 && targets[0] === "."
    ? (globVal === "a[b].txt" ? ["ab.txt"] : ["a[b].txt", "ab.txt"])
    : targets;
  for (const rel of files) {
    const line = fs.readFileSync(path.join(process.cwd(), rel), "utf8");
    if (re.test(line)) {
      process.stdout.write(JSON.stringify({
        type: "match",
        data: {
          path: { text: rel },
          line_number: 1,
          lines: { text: line },
        },
      }) + "\\n");
    }
  }
  process.exit(0);
}
process.exit(2);
`,
        "utf8",
      );
      chmodSync(mockRgPath, 0o755);

      const rgTargets: Array<{ label: string; rgBinary: string | null }> = [
        { label: "mock-rg", rgBinary: mockRgPath },
        { label: "fallback", rgBinary: null },
      ];
      if (spawnSync("rg", ["--version"], { encoding: "utf8" }).status === 0) {
        rgTargets.push({ label: "real-rg", rgBinary: "rg" });
      }

      for (const { label, rgBinary } of rgTargets) {
        const tools = createPiTools({
          workdir,
          agentic: true,
          readOnly: true,
          rgBinary,
        });
        const findTool = tools.find((t) => t.name === "find_files")!;
        const grepTool = tools.find((t) => t.name === "grep_files")!;

        const findRes = await findTool.execute(`bracket-find-${label}`, {
          pattern: "a[b].txt",
        } as never);
        const findText =
          findRes.content[0]?.type === "text" ? findRes.content[0].text : "";
        expect(findRes.isError).toBeFalsy();
        expect(findText).toContain("a[b].txt");
        expect(findText).not.toContain("ab.txt");

        const grepRes = await grepTool.execute(`bracket-grep-${label}`, {
          pattern: "NEEDLE",
          glob: "a[b].txt",
        } as never);
        const grepText =
          grepRes.content[0]?.type === "text" ? grepRes.content[0].text : "";
        expect(grepRes.isError).toBeFalsy();
        expect(grepText).toContain("a[b].txt:1:BRACKET_NEEDLE");
        expect(grepText).not.toContain("PLAIN_NEEDLE");
      }

      const loggedCalls = readFileSync(argsLogPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[]);
      expect(loggedCalls.length).toBeGreaterThanOrEqual(2);
      for (const argv of loggedCalls) {
        for (let i = 0; i < argv.length - 1; i++) {
          if (argv[i] === "--glob") {
            expect(argv[i + 1]).not.toBe("a[b].txt");
          }
        }
      }
    });

    it("decodes multibyte UTF-8 split across stdout chunks in both runRgFind and runRgGrep and preserves leading/trailing spaces in filenames", async () => {
      const workdir = makeTempDir("loupe-pi-utf8-space-");
      const binDir = makeTempDir("loupe-pi-utf8-rg-bin-");
      const utf8File = "café-🚀.txt";
      const leadSpaceFile = " lead.txt";
      const trailSpaceFile = "trail.txt ";
      writeFileSync(join(workdir, utf8File), "café-🚀 MATCH\n");
      writeFileSync(join(workdir, leadSpaceFile), "SPACE_LEAD\n");
      writeFileSync(join(workdir, trailSpaceFile), "SPACE_TRAIL\n");

      // Mock rg writes UTF-8 payloads split mid-codepoint (1 byte per tick)
      // so per-chunk Buffer.toString("utf8") would corrupt them with U+FFFD.
      const mockRgPath = join(binDir, "mock-rg-utf8");
      writeFileSync(
        mockRgPath,
        `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("ripgrep 14.1.0\\n");
  process.exit(0);
}
function writeSplitBytes(buf, done) {
  let offset = 0;
  function step() {
    if (offset >= buf.length) {
      done();
      return;
    }
    // Split 1 byte at a time around multibyte characters to guarantee mid-codepoint boundaries.
    const next = Math.min(buf.length, offset + 1);
    process.stdout.write(buf.subarray(offset, next));
    offset = next;
    setTimeout(step, 0);
  }
  step();
}
if (args.includes("--files")) {
  const payload = Buffer.from(${JSON.stringify(`${utf8File}\n${leadSpaceFile}\r\n${trailSpaceFile}`)}, "utf8");
  writeSplitBytes(payload, () => process.exit(0));
  return;
}
if (args.includes("--json")) {
  const match = JSON.stringify({
    type: "match",
    data: {
      path: { text: ${JSON.stringify(utf8File)} },
      line_number: 1,
      lines: { text: "café-🚀 MATCH\\n" },
    },
  }) + "\\n";
  writeSplitBytes(Buffer.from(match, "utf8"), () => process.exit(0));
  return;
}
process.exit(2);
`,
        "utf8",
      );
      chmodSync(mockRgPath, 0o755);

      for (const rgBinary of [mockRgPath, null] as const) {
        const tools = createPiTools({
          workdir,
          agentic: true,
          readOnly: true,
          rgBinary,
        });
        const findTool = tools.find((t) => t.name === "find_files")!;
        const grepTool = tools.find((t) => t.name === "grep_files")!;

        const findRes = await findTool.execute("utf8-find", {} as never);
        const findText =
          findRes.content[0]?.type === "text" ? findRes.content[0].text : "";
        expect(findRes.isError).toBeFalsy();
        const findLines = findText.split("\n");
        expect(findLines).toContain(utf8File);
        expect(findLines).toContain(leadSpaceFile);
        expect(findLines).toContain(trailSpaceFile);
        expect(findText).not.toContain("\uFFFD");

        const grepRes = await grepTool.execute("utf8-grep", {
          pattern: "MATCH",
        } as never);
        const grepText =
          grepRes.content[0]?.type === "text" ? grepRes.content[0].text : "";
        expect(grepRes.isError).toBeFalsy();
        expect(grepText).toContain(`${utf8File}:1:café-🚀 MATCH`);
        expect(grepText).not.toContain("\uFFFD");
      }
    });

    it("handles escaped leading !/# and character classes in .gitignore across fallback and rg paths", async () => {
      const workdir = makeTempDir("loupe-pi-gitignore-");
      const binDir = makeTempDir("loupe-pi-gitignore-rg-bin-");
      writeFileSync(
        join(workdir, ".gitignore"),
        [
          "\\!literal.txt",
          "\\#hash.txt",
          "*.log",
          "!keep.log",
          "[ab].txt",
          "[!x-z].dat",
          "[^0-9].num",
          "[0-2].idx",
          "[[:digit:]].pos",
          "[![:alpha:]].neg",
        ].join("\n") + "\n",
      );

      const ignoredFiles = [
        "!literal.txt",
        "#hash.txt",
        "drop.log",
        "a.txt",
        "b.txt",
        "a.dat",
        "a.num",
        "1.idx",
        "5.pos",
        "7.neg",
      ];
      const keptFiles = [
        "keep.log",
        "c.txt",
        "y.dat",
        "5.num",
        "9.idx",
        "z.pos",
        "k.neg",
        "normal.txt",
      ];
      for (const name of [...ignoredFiles, ...keptFiles]) {
        writeFileSync(join(workdir, name), `TAG_${name}\n`);
      }

      // Mock rg for grep_files (which receives candidateFiles filtered by walkJailedFilesAsync)
      // and find_files (simulating rg honoring .gitignore).
      const mockRgPath = join(binDir, "mock-rg-gitignore");
      writeFileSync(
        mockRgPath,
        `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("ripgrep 14.1.0\\n");
  process.exit(0);
}
if (args.includes("--files")) {
  process.stdout.write(${JSON.stringify([...keptFiles, ".gitignore"].join("\n") + "\n")});
  process.exit(0);
}
if (args.includes("--json")) {
  const sep = args.indexOf("--");
  const files = sep >= 0 ? args.slice(sep + 1) : [];
  for (const rel of files) {
    const line = fs.readFileSync(path.join(process.cwd(), rel), "utf8");
    if (line.includes("TAG_")) {
      process.stdout.write(JSON.stringify({
        type: "match",
        data: {
          path: { text: rel },
          line_number: 1,
          lines: { text: line },
        },
      }) + "\\n");
    }
  }
  process.exit(0);
}
process.exit(2);
`,
        "utf8",
      );
      chmodSync(mockRgPath, 0o755);

      const rgTargets: Array<{ label: string; rgBinary: string | null }> = [
        { label: "fallback", rgBinary: null },
        { label: "mock-rg", rgBinary: mockRgPath },
      ];
      if (spawnSync("rg", ["--version"], { encoding: "utf8" }).status === 0) {
        rgTargets.push({ label: "real-rg", rgBinary: "rg" });
      }

      for (const { label, rgBinary } of rgTargets) {
        const tools = createPiTools({
          workdir,
          agentic: true,
          readOnly: true,
          rgBinary,
        });
        const findTool = tools.find((t) => t.name === "find_files")!;
        const grepTool = tools.find((t) => t.name === "grep_files")!;

        const findRes = await findTool.execute(`gi-find-${label}`, {} as never);
        const findText =
          findRes.content[0]?.type === "text" ? findRes.content[0].text : "";
        expect(findRes.isError).toBeFalsy();
        const foundSet = new Set(findText.split("\n"));
        for (const kept of keptFiles) {
          expect(foundSet.has(kept)).toBe(true);
        }
        for (const ignored of ignoredFiles) {
          expect(foundSet.has(ignored)).toBe(false);
        }

        const grepRes = await grepTool.execute(`gi-grep-${label}`, {
          pattern: "TAG_",
        } as never);
        const grepText =
          grepRes.content[0]?.type === "text" ? grepRes.content[0].text : "";
        expect(grepRes.isError).toBeFalsy();
        for (const kept of keptFiles) {
          expect(grepText).toContain(`TAG_${kept}`);
        }
        for (const ignored of ignoredFiles) {
          expect(grepText).not.toContain(`TAG_${ignored}`);
        }
      }
    });
  });

  describe("usage telemetry, prompt cacheRetention, retry, fallback, and custom model overrides", () => {
    it("emits usage trace events with tokens, cache, reasoning, cost, and durationMs", async () => {
      const workdir = makeTempDir("loupe-pi-usage-");
      const streamFn: StreamFn = (model) => {
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          const msg: AssistantMessage = {
            ...makeAssistantMessage(
              model,
              [{ type: "text", text: "looks good" }],
              "stop",
            ),
            usage: {
              input: 1_200,
              output: 300,
              cacheRead: 3_600,
              cacheWrite: 400,
              reasoning: 120,
              totalTokens: 5_500,
              cost: {
                input: 0.006,
                output: 0.004,
                cacheRead: 0.001,
                cacheWrite: 0.001,
                total: 0.012,
              },
            },
            durationMs: 425,
          };
          stream.push({ type: "start", partial: msg });
          stream.push({ type: "done", reason: "stop", message: msg });
        });
        return stream;
      };

      const traceEvents: HarnessTraceEvent[] = [];
      const harness = piHarness({ streamFn });
      const text = await harness.review(
        makeHarnessContext(workdir, {
          agentic: false,
          phase: "primary",
          trace: (ev) => traceEvents.push(ev),
        }),
      );

      expect(text).toBe("looks good");
      const usageEvents = traceEvents.filter(
        (e): e is Extract<HarnessTraceEvent, { type: "usage" }> =>
          e.type === "usage",
      );
      expect(usageEvents).toHaveLength(1);
      expect(usageEvents[0]).toMatchObject({
        type: "usage",
        inputTokens: 1_200,
        outputTokens: 300,
        cacheReadTokens: 3_600,
        cacheWriteTokens: 400,
        reasoningTokens: 120,
        totalTokens: 5_500,
        costUsd: 0.012,
        durationMs: 425,
        turns: 1,
        phase: "primary",
      });
    });

    it("forwards explicit cacheRetention (ctx overrides harness option, defaulting to short)", async () => {
      const workdir = makeTempDir("loupe-pi-cache-ret-");
      const seenRetentions: Array<SimpleStreamOptions["cacheRetention"]> = [];
      const streamFn: StreamFn = (model, _ctx, streamOpts) => {
        seenRetentions.push(streamOpts?.cacheRetention);
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          const msg = makeAssistantMessage(
            model,
            [{ type: "text", text: "ok" }],
            "stop",
          );
          stream.push({ type: "start", partial: msg });
          stream.push({ type: "done", reason: "stop", message: msg });
        });
        return stream;
      };

      await piHarness({ streamFn }).review(
        makeHarnessContext(workdir, { agentic: false }),
      );
      await piHarness({ streamFn, cacheRetention: "long" }).review(
        makeHarnessContext(workdir, { agentic: false }),
      );
      // Explicit ctx.cacheRetention (e.g. "none" from promptCache: false) must
      // beat a harness-level default option.
      await piHarness({ streamFn, cacheRetention: "long" }).review(
        makeHarnessContext(workdir, { agentic: false, cacheRetention: "none" }),
      );

      expect(seenRetentions).toEqual(["short", "long", "none"]);
    });

    it("retries transient 429/503 errors with bounded retries and fails fast on non-retryable 400", async () => {
      const workdir = makeTempDir("loupe-pi-retry-");
      let attempts = 0;

      const flakyStreamFn: StreamFn = (model) => {
        attempts += 1;
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (attempts <= 2) {
            const errMsg = makeAssistantMessage(
              model,
              [],
              "error",
              attempts === 1
                ? "HTTP 429 Too Many Requests"
                : "HTTP 503 Service temporarily unavailable",
            );
            stream.push({ type: "start", partial: errMsg });
            stream.push({ type: "error", reason: "error", error: errMsg });
            return;
          }
          const okMsg = makeAssistantMessage(
            model,
            [{ type: "text", text: "recovered after retries" }],
            "stop",
          );
          stream.push({ type: "start", partial: okMsg });
          stream.push({ type: "done", reason: "stop", message: okMsg });
        });
        return stream;
      };

      const res = await piHarness({
        streamFn: flakyStreamFn,
        maxTurnRetries: 2,
        retryBaseDelayMs: 1,
      }).review(makeHarnessContext(workdir, { agentic: false }));
      expect(res).toBe("recovered after retries");
      expect(attempts).toBe(3);

      // Non-retryable 400 fails immediately on attempt 1 without retrying.
      let badReqAttempts = 0;
      const badReqStreamFn: StreamFn = (model) => {
        badReqAttempts += 1;
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          const errMsg = makeAssistantMessage(
            model,
            [],
            "error",
            "HTTP 400 invalid schema parameter",
          );
          stream.push({ type: "error", reason: "error", error: errMsg });
        });
        return stream;
      };

      await expect(
        piHarness({
          streamFn: badReqStreamFn,
          maxTurnRetries: 3,
          retryBaseDelayMs: 1,
        }).review(makeHarnessContext(workdir, { agentic: false })),
      ).rejects.toThrow(/400 invalid schema/i);
      expect(badReqAttempts).toBe(1);
    });

    it("switches monotonically to fallbackModels on quota error or exhausted transient retries and sticks on subsequent turns", async () => {
      const workdir = makeTempDir("loupe-pi-fallback-");
      writeFileSync(join(workdir, "x.ts"), "export const x = 1;\n");

      const seenModels: string[] = [];
      let call = 0;
      const streamFn: StreamFn = (model) => {
        call += 1;
        seenModels.push(`${model.provider}/${model.id}`);
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (call === 1) {
            // Primary fails with quota (non-retryable on primary -> immediate fallback).
            const quotaErr = makeAssistantMessage(
              model,
              [],
              "error",
              "HTTP 402 Payment Required: insufficient balance",
            );
            stream.push({ type: "error", reason: "error", error: quotaErr });
            return;
          }
          if (call === 2) {
            // Fallback model issues a tool call on turn 1.
            const toolMsg = makeAssistantMessage(
              model,
              [
                {
                  type: "toolCall",
                  id: "fb-call-1",
                  name: "read_file",
                  arguments: { path: "x.ts" },
                },
              ],
              "toolUse",
            );
            stream.push({ type: "start", partial: toolMsg });
            stream.push({ type: "done", reason: "toolUse", message: toolMsg });
            return;
          }
          // Turn 2 should stay on the fallback model rather than reverting to primary.
          const finalMsg = makeAssistantMessage(
            model,
            [{ type: "text", text: "fallback succeeded" }],
            "stop",
          );
          stream.push({ type: "start", partial: finalMsg });
          stream.push({ type: "done", reason: "stop", message: finalMsg });
        });
        return stream;
      };

      const traceEvents: HarnessTraceEvent[] = [];
      const res = await piHarness({
        streamFn,
        maxTurnRetries: 1,
        retryBaseDelayMs: 1,
      }).review(
        makeHarnessContext(workdir, {
          agentic: true,
          model: "anthropic/claude-opus-4-6",
          fallbackModels: ["openai/gpt-5.4"],
          env: {
            ANTHROPIC_API_KEY: "sk-ant-primary-secret-1234",
            OPENAI_API_KEY: "sk-openai-fallback-secret-5678",
          },
          trace: (ev) => traceEvents.push(ev),
        }),
      );

      expect(res).toBe("fallback succeeded");
      expect(seenModels).toEqual([
        "anthropic/claude-opus-4-6",
        "openai/gpt-5.4",
        "openai/gpt-5.4",
      ]);
      const doneEvent = traceEvents.find((e) => e.type === "done");
      expect(doneEvent?.model).toBe("openai/gpt-5.4");
    });

    it("falls back to next model after exhausting transient per-turn retries", async () => {
      const workdir = makeTempDir("loupe-pi-fallback-transient-");
      const seenModels: string[] = [];

      const streamFn: StreamFn = (model) => {
        seenModels.push(`${model.provider}/${model.id}`);
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (model.provider === "anthropic") {
            const err = makeAssistantMessage(
              model,
              [],
              "error",
              "HTTP 503 Service temporarily unavailable",
            );
            stream.push({ type: "error", reason: "error", error: err });
            return;
          }
          const ok = makeAssistantMessage(
            model,
            [{ type: "text", text: "served by fallback after 503" }],
            "stop",
          );
          stream.push({ type: "start", partial: ok });
          stream.push({ type: "done", reason: "stop", message: ok });
        });
        return stream;
      };

      const res = await piHarness({
        streamFn,
        maxTurnRetries: 1,
        retryBaseDelayMs: 1,
      }).review(
        makeHarnessContext(workdir, {
          agentic: false,
          model: "anthropic/claude-opus-4-6",
          fallbackModels: ["openai/gpt-5.4"],
        }),
      );

      expect(res).toBe("served by fallback after 503");
      // 1 initial attempt + 1 transient retry on primary, then switch to fallback.
      expect(seenModels).toEqual([
        "anthropic/claude-opus-4-6",
        "anthropic/claude-opus-4-6",
        "openai/gpt-5.4",
      ]);
    });

    it("normalizes quotaScopeKey by (baseUrl, apiKeyEnv) for custom providers and provider id for built-in models", () => {
      const workdir = makeTempDir("loupe-pi-quota-key-");
      const whipConfig = {
        provider: {
          name: "proxy-a",
          baseUrl: "https://API.Example.test/v1/",
          apiKeyEnv: "PROXY_KEY_A",
        },
        providers: [
          {
            name: "proxy-a-dup",
            baseUrl: "https://api.example.test/v1",
            apiKeyEnv: "PROXY_KEY_A",
            models: ["model-sibling"],
          },
          {
            name: "proxy-a-other-key",
            baseUrl: "https://api.example.test/v1",
            apiKeyEnv: "PROXY_KEY_B",
            models: ["model-other-key"],
          },
          {
            name: "proxy-b",
            baseUrl: "https://backup.example.test/v1",
            apiKeyEnv: "PROXY_KEY_A",
            models: ["model-other-host"],
          },
        ],
        models: ["model-primary", "model-same-provider"],
      };
      const ctx = makeHarnessContext(workdir, {
        whipConfig,
        env: {
          PROXY_KEY_A: "sk-key-a-1234567890",
          PROXY_KEY_B: "sk-key-b-1234567890",
          ANTHROPIC_API_KEY: "sk-ant-1234567890",
          OPENAI_API_KEY: "sk-oai-1234567890",
        },
      });
      const rPrimary = resolvePiModel("model-primary", ctx);
      const rSameProv = resolvePiModel("model-same-provider", ctx);
      const rDupHostKey = resolvePiModel("model-sibling", ctx);
      const rOtherKey = resolvePiModel("model-other-key", ctx);
      const rOtherHost = resolvePiModel("model-other-host", ctx);
      const rAntOpus = resolvePiModel("anthropic/claude-opus-4-6", ctx);
      const rAntSonnet = resolvePiModel("anthropic/claude-sonnet-4-6", ctx);
      const rOpenAi = resolvePiModel("openai/gpt-5.4", ctx);

      expect(quotaScopeKey(rPrimary)).toBe(quotaScopeKey(rSameProv));
      expect(quotaScopeKey(rPrimary)).toBe(quotaScopeKey(rDupHostKey));
      expect(quotaScopeKey(rPrimary)).not.toBe(quotaScopeKey(rOtherKey));
      expect(quotaScopeKey(rPrimary)).not.toBe(quotaScopeKey(rOtherHost));
      expect(quotaScopeKey(rAntOpus)).toBe(quotaScopeKey(rAntSonnet));
      expect(quotaScopeKey(rAntOpus)).not.toBe(quotaScopeKey(rOpenAi));
    });

    it("skips same-(baseUrl, apiKeyEnv) siblings on quota errors (e.g. BudgetExceededError) while falling back to a different endpoint or key", async () => {
      const workdir = makeTempDir("loupe-pi-quota-skip-");
      const whipConfig = {
        provider: {
          name: "primary-gw",
          baseUrl: "https://gw.example.test/v1/",
          apiKeyEnv: "GW_KEY_1",
        },
        providers: [
          {
            name: "same-gw-same-key",
            baseUrl: "https://gw.example.test/v1",
            apiKeyEnv: "GW_KEY_1",
            models: ["sibling-c"],
          },
          {
            name: "same-gw-alt-key",
            baseUrl: "https://gw.example.test/v1",
            apiKeyEnv: "GW_KEY_2",
            models: ["alt-key-model"],
          },
          {
            name: "backup-gw",
            baseUrl: "https://backup.example.test/v1",
            apiKeyEnv: "GW_KEY_1",
            models: ["backup-host-model"],
          },
        ],
        models: ["primary-a", "sibling-b"],
      };

      // Case 1: BudgetExceededError on primary-a skips sibling-b and sibling-c
      // (same baseUrl + apiKeyEnv), jumping straight to alt-key-model (different apiKeyEnv).
      const seen1: string[] = [];
      const streamFn1: StreamFn = (model) => {
        seen1.push(`${model.provider}/${model.id}`);
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (model.id === "primary-a") {
            const err = makeAssistantMessage(
              model,
              [],
              "error",
              "BudgetExceededError: API key monthly spend limit exceeded",
            );
            stream.push({ type: "error", reason: "error", error: err });
            return;
          }
          const ok = makeAssistantMessage(
            model,
            [{ type: "text", text: '{"summary":"ok","findings":[]}' }],
            "stop",
          );
          stream.push({ type: "start", partial: ok });
          stream.push({ type: "done", reason: "stop", message: ok });
        });
        return stream;
      };

      const res1 = await piHarness({
        streamFn: streamFn1,
        maxTurnRetries: 1,
        retryBaseDelayMs: 1,
      }).review(
        makeHarnessContext(workdir, {
          agentic: false,
          model: "primary-a",
          whipConfig,
          fallbackModels: ["sibling-b", "sibling-c", "alt-key-model"],
          env: {
            GW_KEY_1: "sk-gw-key-1-exhausted",
            GW_KEY_2: "sk-gw-key-2-healthy",
          },
        }),
      );
      expect(res1).toBe('{"summary":"ok","findings":[]}');
      expect(seen1).toEqual([
        "primary-gw/primary-a",
        "same-gw-alt-key/alt-key-model",
      ]);

      // Case 2: All fallbacks share the exhausted (baseUrl, apiKeyEnv) bucket -> fail immediately with 0 fallback attempts.
      const seen2: string[] = [];
      const streamFn2: StreamFn = (model) => {
        seen2.push(`${model.provider}/${model.id}`);
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          const err = makeAssistantMessage(
            model,
            [],
            "error",
            "BudgetExceededError: budget exhausted",
          );
          stream.push({ type: "error", reason: "error", error: err });
        });
        return stream;
      };

      await expect(
        piHarness({
          streamFn: streamFn2,
          maxTurnRetries: 1,
          retryBaseDelayMs: 1,
        }).review(
          makeHarnessContext(workdir, {
            agentic: false,
            model: "primary-a",
            whipConfig,
            fallbackModels: ["sibling-b", "sibling-c"],
            env: { GW_KEY_1: "sk-gw-key-1-exhausted" },
          }),
        ),
      ).rejects.toMatchObject({ kind: "quota" });
      expect(seen2).toEqual(["primary-gw/primary-a"]);

      // Case 3: Quota error on primary-a falls back to backup-host-model (different baseUrl).
      const seen3: string[] = [];
      const streamFn3: StreamFn = (model) => {
        seen3.push(`${model.provider}/${model.id}`);
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (model.id === "primary-a") {
            const err = makeAssistantMessage(
              model,
              [],
              "error",
              "HTTP 402 insufficient_quota",
            );
            stream.push({ type: "error", reason: "error", error: err });
            return;
          }
          const ok = makeAssistantMessage(
            model,
            [{ type: "text", text: "served by backup host" }],
            "stop",
          );
          stream.push({ type: "start", partial: ok });
          stream.push({ type: "done", reason: "stop", message: ok });
        });
        return stream;
      };
      const res3 = await piHarness({
        streamFn: streamFn3,
        maxTurnRetries: 1,
        retryBaseDelayMs: 1,
      }).review(
        makeHarnessContext(workdir, {
          agentic: false,
          model: "primary-a",
          whipConfig,
          fallbackModels: ["sibling-b", "backup-host-model"],
          env: { GW_KEY_1: "sk-gw-key-1-shared" },
        }),
      );
      expect(res3).toBe("served by backup host");
      expect(seen3).toEqual([
        "primary-gw/primary-a",
        "backup-gw/backup-host-model",
      ]);

      // Case 4: Built-in provider quota skips sibling on same provider and falls back to another provider.
      const seen4: string[] = [];
      const streamFn4: StreamFn = (model) => {
        seen4.push(`${model.provider}/${model.id}`);
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (model.provider === "anthropic") {
            const err = makeAssistantMessage(
              model,
              [],
              "error",
              "HTTP 402 credit balance is too low",
            );
            stream.push({ type: "error", reason: "error", error: err });
            return;
          }
          const ok = makeAssistantMessage(
            model,
            [{ type: "text", text: "served by openai" }],
            "stop",
          );
          stream.push({ type: "start", partial: ok });
          stream.push({ type: "done", reason: "stop", message: ok });
        });
        return stream;
      };
      const res4 = await piHarness({
        streamFn: streamFn4,
        maxTurnRetries: 1,
        retryBaseDelayMs: 1,
      }).review(
        makeHarnessContext(workdir, {
          agentic: false,
          model: "anthropic/claude-opus-4-6",
          fallbackModels: ["anthropic/claude-sonnet-4-6", "openai/gpt-5.4"],
          env: {
            ANTHROPIC_API_KEY: "sk-ant-exhausted",
            OPENAI_API_KEY: "sk-openai-healthy",
          },
        }),
      );
      expect(res4).toBe("served by openai");
      expect(seen4).toEqual(["anthropic/claude-opus-4-6", "openai/gpt-5.4"]);

      // Case 5: Non-quota error (503) still falls back to sibling model on same provider/key.
      const seen5: string[] = [];
      const streamFn5: StreamFn = (model) => {
        seen5.push(`${model.provider}/${model.id}`);
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (model.id === "primary-a") {
            const err = makeAssistantMessage(
              model,
              [],
              "error",
              "HTTP 503 overloaded",
            );
            stream.push({ type: "error", reason: "error", error: err });
            return;
          }
          const ok = makeAssistantMessage(
            model,
            [{ type: "text", text: "served by sibling on 503" }],
            "stop",
          );
          stream.push({ type: "start", partial: ok });
          stream.push({ type: "done", reason: "stop", message: ok });
        });
        return stream;
      };
      const res5 = await piHarness({
        streamFn: streamFn5,
        maxTurnRetries: 0,
        retryBaseDelayMs: 1,
      }).review(
        makeHarnessContext(workdir, {
          agentic: false,
          model: "primary-a",
          whipConfig,
          fallbackModels: ["sibling-b"],
          env: { GW_KEY_1: "sk-gw-key-1-healthy" },
        }),
      );
      expect(res5).toBe("served by sibling on 503");
      expect(seen5).toEqual(["primary-gw/primary-a", "primary-gw/sibling-b"]);
    });

    it("never fails over into harness-level options.fallbackModels that match ctx.excludedFallbackModels", async () => {
      const workdir = makeTempDir("loupe-pi-excluded-fallback-");
      writeFileSync(join(workdir, "a.ts"), "export const a = 1;\n");

      const seen: string[] = [];
      const streamFn: StreamFn = (model) => {
        seen.push(`${model.provider}/${model.id}`);
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (model.id === "claude-opus-4-6") {
            const err = makeAssistantMessage(
              model,
              [],
              "error",
              "HTTP 429 quota exceeded",
            );
            stream.push({ type: "error", reason: "error", error: err });
            return;
          }
          const ok = makeAssistantMessage(
            model,
            [{ type: "text", text: `verified by ${model.id}` }],
            "stop",
          );
          stream.push({ type: "start", partial: ok });
          stream.push({ type: "done", reason: "stop", message: ok });
        });
        return stream;
      };

      const resolvedModels: string[] = [];
      const out = await piHarness({
        streamFn,
        maxTurnRetries: 0,
        retryBaseDelayMs: 1,
        fallbackModels: ["openai/gpt-5.4", "google/gemini-2.5-pro"],
      }).review(
        makeHarnessContext(workdir, {
          agentic: false,
          model: "anthropic/claude-opus-4-6",
          excludedFallbackModels: ["openai/gpt-5.4"],
          onResolvedModel: (m) => resolvedModels.push(m),
          env: {
            ANTHROPIC_API_KEY: "sk-ant-test-key",
            OPENAI_API_KEY: "sk-openai-test-key",
            GEMINI_API_KEY: "sk-gemini-test-key",
          },
        }),
      );

      expect(out).toBe("verified by gemini-2.5-pro");
      expect(seen).toEqual([
        "anthropic/claude-opus-4-6",
        "google/gemini-2.5-pro",
      ]);
      expect(resolvedModels).not.toContain("openai/gpt-5.4");
    });

    it("keeps distinct custom provider namespaces when filtering excludedFallbackModels while still unwrapping gateway prefixes", async () => {
      const workdir = makeTempDir("loupe-pi-custom-provider-exclusion-");
      writeFileSync(join(workdir, "a.ts"), "export const a = 1;\n");

      const seen: string[] = [];
      const streamFn: StreamFn = (model) => {
        seen.push(`${model.provider}/${model.id}`);
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (model.provider === "anthropic") {
            const err = makeAssistantMessage(
              model,
              [],
              "error",
              "HTTP 429 quota exceeded",
            );
            stream.push({ type: "error", reason: "error", error: err });
            return;
          }
          const ok = makeAssistantMessage(
            model,
            [
              {
                type: "text",
                text: `verified by ${model.provider}/${model.id}`,
              },
            ],
            "stop",
          );
          stream.push({ type: "start", partial: ok });
          stream.push({ type: "done", reason: "stop", message: ok });
        });
        return stream;
      };

      const out = await piHarness({
        streamFn,
        maxTurnRetries: 0,
        retryBaseDelayMs: 1,
        fallbackModels: [
          "whip/author-provider/review",
          "author-provider/review",
          "backup-provider/review",
        ],
      }).review(
        makeHarnessContext(workdir, {
          agentic: false,
          model: "anthropic/claude-opus-4-6",
          excludedFallbackModels: ["author-provider/review"],
          whipConfig: {
            provider: {
              name: "author-provider",
              baseUrl: "https://author.example.test/v1",
              apiKeyEnv: "AUTHOR_PROVIDER_KEY",
              models: ["review"],
            },
            providers: [
              {
                name: "backup-provider",
                baseUrl: "https://backup.example.test/v1",
                apiKeyEnv: "BACKUP_PROVIDER_KEY",
                models: ["review"],
              },
            ],
            models: ["review"],
          },
          env: {
            ANTHROPIC_API_KEY: "sk-ant-test-key",
            AUTHOR_PROVIDER_KEY: "sk-author-test-key",
            BACKUP_PROVIDER_KEY: "sk-backup-test-key",
          },
        }),
      );

      expect(out).toBe("verified by backup-provider/review");
      expect(seen).toEqual([
        "anthropic/claude-opus-4-6",
        "backup-provider/review",
      ]);
    });

    it("appends JSON-only output instruction to wrap-up and empty-text recovery prompts", async () => {
      const workdir = makeTempDir("loupe-pi-json-recovery-");
      writeFileSync(join(workdir, "a.ts"), "export const a = 1;\n");

      const extractLastUserPrompt = (
        messages: TranscriptContext["messages"],
      ): string | undefined => {
        const userTexts = messages
          .filter((m) => m.role === "user")
          .map((m) =>
            typeof m.content === "string"
              ? m.content
              : m.content
                  .filter((b) => b.type === "text")
                  .map((b) => b.text)
                  .join("\n"),
          );
        return userTexts[userTexts.length - 1];
      };

      // 1. maxTurns wrap-up prompt includes the JSON-only reminder.
      const wrapUpPrompts: string[] = [];
      let wrapCall = 0;
      const wrapStreamFn: StreamFn = (model, context) => {
        wrapCall += 1;
        const last = extractLastUserPrompt(context.messages);
        if (last) wrapUpPrompts.push(last);
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (wrapCall === 1) {
            const toolMsg = makeAssistantMessage(
              model,
              [
                {
                  type: "toolCall",
                  id: "tc-wrap-1",
                  name: "read_file",
                  arguments: { path: "a.ts" },
                },
              ],
              "toolUse",
            );
            stream.push({ type: "start", partial: toolMsg });
            stream.push({ type: "done", reason: "toolUse", message: toolMsg });
            return;
          }
          const finalMsg = makeAssistantMessage(
            model,
            [
              {
                type: "text",
                text: '{"summary":"No issues found.","findings":[]}',
              },
            ],
            "stop",
          );
          stream.push({ type: "start", partial: finalMsg });
          stream.push({ type: "done", reason: "stop", message: finalMsg });
        });
        return stream;
      };

      const wrapRes = await piHarness({ streamFn: wrapStreamFn }).review(
        makeHarnessContext(workdir, {
          agentic: true,
          expectJson: true,
          maxTurns: 2,
          model: "anthropic/claude-opus-4-6",
          env: { ANTHROPIC_API_KEY: "sk-ant-test-1234" },
        }),
      );
      expect(wrapRes).toBe('{"summary":"No issues found.","findings":[]}');
      const wrapUpPrompt = wrapUpPrompts.find((p) =>
        p.includes("You have reached the inspection turn limit."),
      );
      expect(wrapUpPrompt).toContain(
        "Respond with ONLY the single required JSON object (no prose or Markdown fences).",
      );

      // 2. Empty-text recovery prompt includes the JSON-only reminder when expectJson is set.
      const emptyPrompts: string[] = [];
      let emptyCall = 0;
      const emptyStreamFn: StreamFn = (model, context) => {
        emptyCall += 1;
        const last = extractLastUserPrompt(context.messages);
        if (last) emptyPrompts.push(last);
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (emptyCall === 1) {
            const emptyMsg = makeAssistantMessage(model, [], "stop");
            stream.push({ type: "start", partial: emptyMsg });
            stream.push({ type: "done", reason: "stop", message: emptyMsg });
            return;
          }
          const finalMsg = makeAssistantMessage(
            model,
            [
              {
                type: "text",
                text: '{"summary":"No issues found.","findings":[]}',
              },
            ],
            "stop",
          );
          stream.push({ type: "start", partial: finalMsg });
          stream.push({ type: "done", reason: "stop", message: finalMsg });
        });
        return stream;
      };

      const emptyRes = await piHarness({ streamFn: emptyStreamFn }).review(
        makeHarnessContext(workdir, {
          agentic: true,
          expectJson: true,
          maxTurns: 4,
          model: "anthropic/claude-opus-4-6",
          env: { ANTHROPIC_API_KEY: "sk-ant-test-1234" },
        }),
      );
      expect(emptyRes).toBe('{"summary":"No issues found.","findings":[]}');
      const emptyRecoveryPrompt = emptyPrompts.find((p) =>
        p.includes("Your previous response contained no final output text."),
      );
      expect(emptyRecoveryPrompt).toContain(
        "Respond with ONLY the single required JSON object (no prose or Markdown fences).",
      );

      // 3. Prose callers (expectJson omitted, e.g. @loupe chat / fix) preserve
      // original format instructions instead of demanding JSON.
      const proseWrapPrompts: string[] = [];
      let proseWrapCall = 0;
      const proseWrapStreamFn: StreamFn = (model, context) => {
        proseWrapCall += 1;
        const last = extractLastUserPrompt(context.messages);
        if (last) proseWrapPrompts.push(last);
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (proseWrapCall === 1) {
            const toolMsg = makeAssistantMessage(
              model,
              [
                {
                  type: "toolCall",
                  id: "tc-prose-wrap-1",
                  name: "read_file",
                  arguments: { path: "a.ts" },
                },
              ],
              "toolUse",
            );
            stream.push({ type: "start", partial: toolMsg });
            stream.push({ type: "done", reason: "toolUse", message: toolMsg });
            return;
          }
          const finalMsg = makeAssistantMessage(
            model,
            [{ type: "text", text: "Plain prose answer." }],
            "stop",
          );
          stream.push({ type: "start", partial: finalMsg });
          stream.push({ type: "done", reason: "stop", message: finalMsg });
        });
        return stream;
      };
      const proseWrapRes = await piHarness({
        streamFn: proseWrapStreamFn,
      }).review(
        makeHarnessContext(workdir, {
          agentic: true,
          maxTurns: 2,
          model: "anthropic/claude-opus-4-6",
          env: { ANTHROPIC_API_KEY: "sk-ant-test-1234" },
        }),
      );
      expect(proseWrapRes).toBe("Plain prose answer.");
      const proseWrapPrompt = proseWrapPrompts.find((p) =>
        p.includes("You have reached the inspection turn limit."),
      );
      expect(proseWrapPrompt).toContain(
        "in the exact format originally requested",
      );
      expect(proseWrapPrompt).not.toContain("JSON");

      const proseEmptyPrompts: string[] = [];
      let proseEmptyCall = 0;
      const proseEmptyStreamFn: StreamFn = (model, context) => {
        proseEmptyCall += 1;
        const last = extractLastUserPrompt(context.messages);
        if (last) proseEmptyPrompts.push(last);
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (proseEmptyCall === 1) {
            const emptyMsg = makeAssistantMessage(model, [], "stop");
            stream.push({ type: "start", partial: emptyMsg });
            stream.push({ type: "done", reason: "stop", message: emptyMsg });
            return;
          }
          const finalMsg = makeAssistantMessage(
            model,
            [{ type: "text", text: "Recovered prose answer." }],
            "stop",
          );
          stream.push({ type: "start", partial: finalMsg });
          stream.push({ type: "done", reason: "stop", message: finalMsg });
        });
        return stream;
      };
      const proseEmptyRes = await piHarness({
        streamFn: proseEmptyStreamFn,
      }).review(
        makeHarnessContext(workdir, {
          agentic: true,
          maxTurns: 4,
          model: "anthropic/claude-opus-4-6",
          env: { ANTHROPIC_API_KEY: "sk-ant-test-1234" },
        }),
      );
      expect(proseEmptyRes).toBe("Recovered prose answer.");
      const proseEmptyPrompt = proseEmptyPrompts.find((p) =>
        p.includes("Your previous response contained no final output text."),
      );
      expect(proseEmptyPrompt).toContain(
        "in the exact format originally requested",
      );
      expect(proseEmptyPrompt).not.toContain("JSON");
    });

    it.each([false, true])(
      "keeps turn history when rate-limit retries are exhausted (fallback: %s)",
      async (useFallback) => {
        const workdir = makeTempDir("loupe-pi-mid-session-rate-limit-");
        writeFileSync(join(workdir, "sample.ts"), "export const sample = 1;");
        const primary = "anthropic/claude-opus-4-6";
        const fallback = "openai/gpt-5.4";
        const attempts: { model: string; toolResults: number }[] = [];
        const attemptTimes: number[] = [];
        const streamFn: StreamFn = (model, context) => {
          const toolResults = context.messages.filter(
            (message) => message.role === "toolResult",
          ).length;
          attempts.push({
            model: `${model.provider}/${model.id}`,
            toolResults,
          });
          attemptTimes.push(Date.now());
          const stream = createAssistantMessageEventStream();
          if (toolResults < 2) {
            const message = makeAssistantMessage(
              model,
              [
                {
                  type: "toolCall",
                  id: `read-${toolResults}`,
                  name: "read_file",
                  arguments: { path: "sample.ts" },
                },
              ],
              "toolUse",
            );
            stream.push({ type: "done", reason: "toolUse", message });
          } else if (model.provider === "anthropic") {
            const error = makeAssistantMessage(
              model,
              [],
              "error",
              "429 Too Many Requests; retry in 50ms",
            );
            stream.push({ type: "error", reason: "error", error });
          } else {
            const message = makeAssistantMessage(
              model,
              [{ type: "text", text: "complete" }],
              "stop",
            );
            stream.push({ type: "done", reason: "stop", message });
          }
          return stream;
        };
        const review = piHarness({
          streamFn,
          maxTurnRetries: 1,
          retryBaseDelayMs: 0,
        }).review(
          makeHarnessContext(workdir, {
            agentic: true,
            model: primary,
            fallbackModels: useFallback ? [primary, fallback] : [primary],
          }),
        );

        if (useFallback) {
          await expect(review).resolves.toBe("complete");
        } else {
          await expect(review).rejects.toMatchObject({ kind: "rate-limit" });
        }
        expect(attempts).toEqual([
          { model: primary, toolResults: 0 },
          { model: primary, toolResults: 1 },
          { model: primary, toolResults: 2 },
          { model: primary, toolResults: 2 },
          ...(useFallback ? [{ model: fallback, toolResults: 2 }] : []),
        ]);
        expect(attemptTimes[3]! - attemptTimes[2]!).toBeGreaterThanOrEqual(49);
      },
    );

    it.each([
      { retryAfter: 60, useFallback: false },
      { retryAfter: 60, useFallback: true },
      { retryAfter: 26, useFallback: true },
    ])(
      "skips a retry that leaves too little wall time (Retry-After: $retryAfter, fallback: $useFallback)",
      async ({ retryAfter, useFallback }) => {
        const workdir = makeTempDir("loupe-pi-retry-deadline-");
        const primary = "anthropic/claude-opus-4-6";
        const fallback = "openai/gpt-5.4";
        const attempts: { model: string; elapsedMs: number }[] = [];
        vi.useFakeTimers();
        try {
          const start = Date.now();
          const streamFn: StreamFn = (model) => {
            attempts.push({
              model: `${model.provider}/${model.id}`,
              elapsedMs: Date.now() - start,
            });
            const stream = createAssistantMessageEventStream();
            if (model.provider === "openai") {
              const message = makeAssistantMessage(
                model,
                [{ type: "text", text: "fallback complete" }],
                "stop",
              );
              stream.push({ type: "done", reason: "stop", message });
            } else if (attempts.length === 1) {
              const error = makeAssistantMessage(
                model,
                [],
                "error",
                `429 Too Many Requests. Retry-After: ${retryAfter}`,
              );
              stream.push({ type: "error", reason: "error", error });
            }
            return stream;
          };
          const review = piHarness({
            streamFn,
            maxTurnRetries: 1,
            timeoutMs: 30_000,
            retryBaseDelayMs: 0,
          }).review(
            makeHarnessContext(workdir, {
              agentic: false,
              model: primary,
              fallbackModels: useFallback ? [fallback] : [],
            }),
          );
          const outcome = review.then(
            (result) => ({ result, elapsedMs: Date.now() - start }),
            (error: unknown) => ({ error, elapsedMs: Date.now() - start }),
          );
          await vi.advanceTimersByTimeAsync(30_000);
          expect(await outcome).toMatchObject(
            useFallback
              ? { result: "fallback complete", elapsedMs: 0 }
              : { error: { kind: "rate-limit" }, elapsedMs: 0 },
          );
          expect(attempts).toEqual([
            { model: primary, elapsedMs: 0 },
            ...(useFallback ? [{ model: fallback, elapsedMs: 0 }] : []),
          ]);
        } finally {
          vi.useRealTimers();
        }
      },
    );

    it("skips retrying early when Retry-After exceeds the per-retry cap instead of clamping", async () => {
      const workdir = makeTempDir("loupe-pi-retry-cap-");
      const primary = "anthropic/claude-opus-4-6";
      const attempts: number[] = [];
      vi.useFakeTimers();
      try {
        const start = Date.now();
        const streamFn: StreamFn = (model) => {
          attempts.push(Date.now() - start);
          const stream = createAssistantMessageEventStream();
          const error = makeAssistantMessage(
            model,
            [],
            "error",
            "429 Too Many Requests. Retry-After: 120",
          );
          stream.push({ type: "error", reason: "error", error });
          return stream;
        };
        const review = piHarness({
          streamFn,
          maxTurnRetries: 2,
          timeoutMs: 300_000,
          retryBaseDelayMs: 0,
        }).review(
          makeHarnessContext(workdir, {
            agentic: false,
            model: primary,
          }),
        );
        const outcome = review.then(
          (result) => ({ result }),
          (error: unknown) => ({ error }),
        );
        await vi.advanceTimersByTimeAsync(120_000);
        expect(await outcome).toMatchObject({
          error: { kind: "rate-limit" },
        });
        expect(attempts).toEqual([0]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("supports custom contextWindow and maxTokens overrides in whipConfig", () => {
      const customWhip: WhipConfig = {
        ...sampleWhipConfig,
        contextWindow: 256_000,
        maxTokens: 32_768,
        modelOverrides: {
          "moonshotai/kimi-k3.1-pro": {
            contextWindow: 512_000,
            maxTokens: 65_536,
          },
          "anthropic/claude-future-9": {
            contextWindow: 1_000_000,
            maxTokens: 128_000,
          },
        },
      };

      const specific = resolvePiModel("moonshotai/kimi-k3.1-pro", {
        env: { INFERENCE_API_KEY: "sk-inf-test" },
        whipConfig: customWhip,
      });
      expect(specific.model.contextWindow).toBe(512_000);
      expect(specific.model.maxTokens).toBe(65_536);

      const providerDefault = resolvePiModel("glm-5.3-flash", {
        env: { INFERENCE_API_KEY: "sk-inf-test" },
        whipConfig: customWhip,
      });
      expect(providerDefault.model.contextWindow).toBe(256_000);
      expect(providerDefault.model.maxTokens).toBe(32_768);

      const newBuiltin = resolvePiModel("anthropic/claude-future-9", {
        env: { ANTHROPIC_API_KEY: "sk-ant-test" },
        whipConfig: customWhip,
      });
      expect(newBuiltin.model.contextWindow).toBe(1_000_000);
      expect(newBuiltin.model.maxTokens).toBe(128_000);
    });

    it("resolves models across multiple custom providers with LiteLLM compat defaults", () => {
      const multiWhip: WhipConfig = {
        ...sampleWhipConfig,
        providers: [
          {
            name: "litellm",
            label: "LiteLLM",
            baseUrl: "https://lllm.inference.net/v1",
            apiKeyEnv: "LITELLM_API_KEY",
            models: ["gemini-4-neon"],
            contextWindow: 1_000_000,
            maxTokens: 65_536,
            compat: { promptCacheKeyMode: "disabled" },
          },
          {
            name: "openai-direct",
            baseUrl: "https://api.openai.com/v1",
            apiKeyEnv: "OPENAI_API_KEY",
            models: ["gpt-5.4-custom"],
          },
        ],
      };
      const env = {
        INFERENCE_API_KEY: "inf-key-1",
        LITELLM_API_KEY: "lite-key-2",
        OPENAI_API_KEY: "oa-key-3",
      };

      // Explicit litellm:gemini-4-neon routes to LiteLLM with safe non-OpenAI compat defaults.
      const geminiExplicit = resolvePiModel("litellm:gemini-4-neon", {
        env,
        whipConfig: multiWhip,
      });
      expect(geminiExplicit.model.provider).toBe("litellm");
      expect(geminiExplicit.model.id).toBe("gemini-4-neon");
      expect(geminiExplicit.model.baseUrl).toBe(
        "https://lllm.inference.net/v1",
      );
      expect(geminiExplicit.model.contextWindow).toBe(1_000_000);
      expect(geminiExplicit.model.maxTokens).toBe(65_536);
      expect(geminiExplicit.apiKey).toBe("lite-key-2");
      expect(
        (geminiExplicit.model as { compat?: Record<string, unknown> }).compat,
      ).toMatchObject({
        supportsStore: false,
        supportsDeveloperRole: false,
        promptCacheKeyMode: "disabled",
      });
      // Leave supportsReasoningEffort unset by default so pi-ai's host detector remains active.
      expect(
        (geminiExplicit.model as { compat?: Record<string, unknown> }).compat?.[
          "supportsReasoningEffort"
        ],
      ).toBeUndefined();

      // Plain gemini-4-neon declared under litellm.models routes to LiteLLM (not built-in Google).
      const geminiPlain = resolvePiModel("gemini-4-neon", {
        env,
        whipConfig: multiWhip,
      });
      expect(geminiPlain.model.provider).toBe("litellm");
      expect(geminiPlain.apiKey).toBe("lite-key-2");

      // Primary provider model still routes to inference-net with its own key.
      const kimi = resolvePiModel("moonshotai/kimi-k3.1-pro", {
        env,
        whipConfig: multiWhip,
      });
      expect(kimi.model.provider).toBe("inference-net");
      expect(kimi.apiKey).toBe("inf-key-1");

      // Direct api.openai.com custom provider does not override OpenAI store/developer defaults.
      const oaDirect = resolvePiModel("openai-direct:gpt-5.4-custom", {
        env,
        whipConfig: multiWhip,
      });
      expect(
        (oaDirect.model as { compat?: Record<string, unknown> }).compat,
      ).toBeUndefined();

      // Secondary-provider defaultModel routes to that secondary provider when modelSpec is omitted.
      const defaultPlainSecondary = resolvePiModel(undefined, {
        env,
        whipConfig: { ...multiWhip, defaultModel: "gemini-4-neon" },
      });
      expect(defaultPlainSecondary.model.provider).toBe("litellm");
      expect(defaultPlainSecondary.model.id).toBe("gemini-4-neon");
      expect(defaultPlainSecondary.apiKey).toBe("lite-key-2");

      const defaultPrefixedSecondary = resolvePiModel(undefined, {
        env,
        whipConfig: { ...multiWhip, defaultModel: "litellm:gemini-4-neon" },
      });
      expect(defaultPrefixedSecondary.model.provider).toBe("litellm");
      expect(defaultPrefixedSecondary.model.id).toBe("gemini-4-neon");
      expect(defaultPrefixedSecondary.apiKey).toBe("lite-key-2");
    });

    it("defaults custom provider promptCacheKeyMode from cacheKey while respecting explicit compat overrides", async () => {
      const workdir = makeTempDir("loupe-pi-cache-key-mode-");
      const seenModes: Array<string | undefined> = [];

      const streamFn: StreamFn = (model) => {
        const compat = (model as { compat?: Record<string, unknown> }).compat;
        seenModes.push(compat?.["promptCacheKeyMode"] as string | undefined);
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          const msg = makeAssistantMessage(
            model,
            [{ type: "text", text: "ok" }],
            "stop",
          );
          stream.push({ type: "start", partial: msg });
          stream.push({ type: "done", reason: "stop", message: msg });
        });
        return stream;
      };

      const multiWhip: WhipConfig = {
        ...sampleWhipConfig,
        providers: [
          {
            name: "litellm",
            baseUrl: "https://lllm.inference.net/v1",
            apiKeyEnv: "LITELLM_API_KEY",
            models: ["gemini-4-neon"],
            compat: { promptCacheKeyMode: "disabled" },
          },
        ],
      };

      // 1. Custom provider without explicit promptCacheKeyMode + cacheKey set -> "enabled".
      await piHarness({ streamFn }).review(
        makeHarnessContext(workdir, {
          agentic: false,
          model: "moonshotai/kimi-k3.1-pro",
          whipConfig: multiWhip,
          cacheKey: "loupe/repo/code",
          env: { INFERENCE_API_KEY: "sk-inf-test" },
        }),
      );

      // 2. Custom provider without explicit promptCacheKeyMode + cacheKey unset -> "disabled".
      await piHarness({ streamFn }).review(
        makeHarnessContext(workdir, {
          agentic: false,
          model: "moonshotai/kimi-k3.1-pro",
          whipConfig: multiWhip,
          cacheKey: undefined,
          env: { INFERENCE_API_KEY: "sk-inf-test" },
        }),
      );

      // 3. Custom provider with explicit "disabled" (LiteLLM/Gemini) + cacheKey set -> stays "disabled".
      await piHarness({ streamFn }).review(
        makeHarnessContext(workdir, {
          agentic: false,
          model: "litellm:gemini-4-neon",
          whipConfig: multiWhip,
          cacheKey: "loupe/repo/code",
          env: { LITELLM_API_KEY: "sk-lite-test" },
        }),
      );

      expect(seenModes).toEqual(["enabled", "disabled", "disabled"]);
    });

    it("retries Vertex/LiteLLM 503 ServiceUnavailableError up to default 3 turn retries with zero-delay instant test backoff", async () => {
      const workdir = makeTempDir("loupe-pi-vertex-503-");
      const sampleModel = resolvePiModel("anthropic/claude-opus-4-6", {
        env: { ANTHROPIC_API_KEY: "sk-test" },
      }).model;

      // Unit-check broadened transient classifier directly.
      expect(
        isRetryableTurnError(
          makeAssistantMessage(
            sampleModel,
            [],
            "error",
            "litellm.ServiceUnavailableError: Vertex_ai_betaException - model overloaded",
          ),
        ),
      ).toBe(true);
      expect(
        isRetryableTurnError(
          makeAssistantMessage(
            sampleModel,
            [],
            "error",
            "RESOURCE_EXHAUSTED: please retry",
          ),
        ),
      ).toBe(true);
      expect(
        isRetryableTurnError(
          makeAssistantMessage(sampleModel, [], "error", "read ECONNRESET"),
        ),
      ).toBe(true);
      expect(
        isRetryableTurnError(
          makeAssistantMessage(sampleModel, [], "error", "socket hang up"),
        ),
      ).toBe(true);
      expect(
        isRetryableTurnError(
          makeAssistantMessage(
            sampleModel,
            [],
            "error",
            "HTTP 400 invalid request body",
          ),
        ),
      ).toBe(false);
      expect(
        isRetryableTurnError(
          makeAssistantMessage(
            sampleModel,
            [],
            "error",
            '422: {"message":"Budget has been exceeded! Key=test-key Current cost: 2000.45, Max budget: 2000.0","type":"budget_exceeded","param":null,"code":"422"}',
          ),
        ),
      ).toBe(false);
      expect(
        isRetryableTurnError(
          makeAssistantMessage(
            sampleModel,
            [],
            "error",
            "HTTP 402 Payment Required",
          ),
        ),
      ).toBe(false);

      // Live loop: default maxTurnRetries is 3 (so 3 failures + 1 success = 4 attempts).
      let attempts = 0;
      const streamFn: StreamFn = (model) => {
        attempts += 1;
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (attempts <= 3) {
            const err = makeAssistantMessage(
              model,
              [],
              "error",
              "litellm.ServiceUnavailableError: Vertex_ai_betaException 503",
            );
            stream.push({ type: "error", reason: "error", error: err });
            return;
          }
          const ok = makeAssistantMessage(
            model,
            [{ type: "text", text: "recovered on attempt 4" }],
            "stop",
          );
          stream.push({ type: "start", partial: ok });
          stream.push({ type: "done", reason: "stop", message: ok });
        });
        return stream;
      };

      const res = await piHarness({
        streamFn,
        retryBaseDelayMs: 0,
      }).review(makeHarnessContext(workdir, { agentic: false }));

      expect(res).toBe("recovered on attempt 4");
      expect(attempts).toBe(4);
    });

    it("never retries permanent quota, billing, auth, or not-found errors and fails over to fallbackModels on turn 1", async () => {
      const workdir = makeTempDir("loupe-pi-perm-failover-");
      const sampleModel = resolvePiModel("anthropic/claude-opus-4-6", {
        env: { ANTHROPIC_API_KEY: "sk-test" },
      }).model;

      const permanentErrors = [
        "HTTP 401 Unauthorized: invalid_api_key",
        "HTTP 402 Payment Required",
        "HTTP 403 Forbidden: permission_denied",
        "HTTP 404 model_not_found",
        "429 insufficient_quota: You exceeded your current quota, check your billing details",
        "429 RESOURCE_EXHAUSTED: quota_exceeded for project",
        "not_found: requested model is unavailable",
      ];
      for (const msg of permanentErrors) {
        expect(
          isRetryableTurnError(
            makeAssistantMessage(sampleModel, [], "error", msg),
          ),
        ).toBe(false);
      }

      const transientErrors = [
        "429 rate_limit_exceeded: try again shortly",
        "RESOURCE_EXHAUSTED: please retry",
        "HTTP 502 Bad Gateway",
        "HTTP 503 ServiceUnavailableError",
        "HTTP 504 Gateway Timeout",
        "UNAVAILABLE: backend overloaded",
        "read ECONNRESET",
        "connect ETIMEDOUT",
      ];
      for (const msg of transientErrors) {
        expect(
          isRetryableTurnError(
            makeAssistantMessage(sampleModel, [], "error", msg),
          ),
        ).toBe(true);
      }

      // Live loop: primary fails with 429 insufficient_quota -> fails over immediately on turn 1 (1 primary call, 0 retries).
      const calledModels: string[] = [];
      const streamFn: StreamFn = (model) => {
        calledModels.push(model.id);
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (calledModels.length === 1) {
            const err = makeAssistantMessage(
              model,
              [],
              "error",
              "429 insufficient_quota: check your plan and billing details",
            );
            stream.push({ type: "error", reason: "error", error: err });
            return;
          }
          const ok = makeAssistantMessage(
            model,
            [{ type: "text", text: "handled by fallback on turn 1" }],
            "stop",
          );
          stream.push({ type: "start", partial: ok });
          stream.push({ type: "done", reason: "stop", message: ok });
        });
        return stream;
      };

      const resolved: string[] = [];
      const res = await piHarness({
        streamFn,
        retryBaseDelayMs: 0,
        maxTurnRetries: 3,
        fallbackModels: ["openai/gpt-5.4"],
      }).review(
        makeHarnessContext(workdir, {
          agentic: false,
          model: "anthropic/claude-opus-4-6",
          env: {
            ANTHROPIC_API_KEY: "sk-ant-test",
            OPENAI_API_KEY: "sk-openai-test",
          },
          onResolvedModel: (m) => resolved.push(m),
        }),
      );

      expect(res).toBe("handled by fallback on turn 1");
      expect(calledModels).toHaveLength(2);
      expect(calledModels[0]).toBe("claude-opus-4-6");
      expect(calledModels[1]).toBe("gpt-5.4");
      expect(resolved[resolved.length - 1]).toBe("openai/gpt-5.4");
    });

    it("invokes onResolvedModel on initial selection and fallback switch and logs aggregated pi session usage", async () => {
      const workdir = makeTempDir("loupe-pi-resolved-usage-");
      writeFileSync(join(workdir, "file.ts"), "export const v = 1;\n");

      const resolvedModels: string[] = [];
      let call = 0;
      const streamFn: StreamFn = (model) => {
        call += 1;
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (call === 1) {
            const err = makeAssistantMessage(
              model,
              [],
              "error",
              "HTTP 402 Payment Required: insufficient balance",
            );
            stream.push({ type: "error", reason: "error", error: err });
            return;
          }
          if (call === 2) {
            const toolMsg: AssistantMessage = {
              ...makeAssistantMessage(
                model,
                [
                  {
                    type: "toolCall",
                    id: "u-call-1",
                    name: "read_file",
                    arguments: { path: "file.ts" },
                  },
                ],
                "toolUse",
              ),
              usage: {
                input: 100,
                output: 40,
                cacheRead: 300,
                cacheWrite: 50,
                reasoning: 20,
                totalTokens: 490,
                cost: {
                  input: 0.001,
                  output: 0.001,
                  cacheRead: 0.0005,
                  cacheWrite: 0.0005,
                  total: 0.003,
                },
              },
            };
            stream.push({ type: "start", partial: toolMsg });
            stream.push({ type: "done", reason: "toolUse", message: toolMsg });
            return;
          }
          const finalMsg: AssistantMessage = {
            ...makeAssistantMessage(
              model,
              [{ type: "text", text: "done after fallback" }],
              "stop",
            ),
            usage: {
              input: 200,
              output: 60,
              cacheRead: 500,
              cacheWrite: 25,
              reasoning: 30,
              totalTokens: 785,
              cost: {
                input: 0.002,
                output: 0.002,
                cacheRead: 0.0005,
                cacheWrite: 0.0005,
                total: 0.005,
              },
            },
          };
          stream.push({ type: "start", partial: finalMsg });
          stream.push({ type: "done", reason: "stop", message: finalMsg });
        });
        return stream;
      };

      const logger = makeLogger();
      const res = await piHarness({
        streamFn,
        retryBaseDelayMs: 0,
      }).review(
        makeHarnessContext(workdir, {
          agentic: true,
          model: "anthropic/claude-opus-4-6",
          fallbackModels: ["openai/gpt-5.4"],
          logger,
          onResolvedModel: (m) => resolvedModels.push(m),
        }),
      );

      expect(res).toBe("done after fallback");
      expect(resolvedModels).toEqual([
        "anthropic/claude-opus-4-6",
        "openai/gpt-5.4",
      ]);

      const usageLogCall = logger.info.mock.calls.find(
        (args) => args[0] === "pi session usage",
      );
      expect(usageLogCall).toBeDefined();
      expect(usageLogCall?.[1]).toMatchObject({
        model: "openai/gpt-5.4",
        turns: 2,
        inputTokens: 300,
        outputTokens: 100,
        cacheReadTokens: 800,
        cacheWriteTokens: 75,
        reasoningTokens: 50,
        totalTokens: 1_275,
        costUsd: 0.008,
      });
      expect(
        typeof (usageLogCall?.[1] as { durationMs?: unknown } | undefined)
          ?.durationMs,
      ).toBe("number");
    });

    it("invokes onResolvedModel in whipHarness with the resolved model", async () => {
      const workdir = makeTempDir("loupe-whip-resolved-");
      const binDir = makeTempDir("loupe-whip-bin-");
      const fakeWhip = join(binDir, "whip");
      writeFileSync(
        fakeWhip,
        '#!/bin/sh\nif [ "$1" = "--version" ]; then\n  echo "whip v0.6.5"\n  exit 0\nfi\ncat >/dev/null\nprintf \'{"type":"done","text":"whip ok"}\\n\'\n',
        "utf8",
      );
      chmodSync(fakeWhip, 0o755);

      const prevPath = process.env["PATH"];
      const prevCi = process.env["CI"];
      const prevGhActions = process.env["GITHUB_ACTIONS"];
      const prevPinnedOnly = process.env["LOUPE_PINNED_WHIP_ONLY"];
      process.env["PATH"] = `${binDir}:${prevPath ?? ""}`;
      delete process.env["CI"];
      delete process.env["GITHUB_ACTIONS"];
      delete process.env["LOUPE_PINNED_WHIP_ONLY"];
      const resolvedModels: string[] = [];
      try {
        const res = await whipHarness().review(
          makeHarnessContext(workdir, {
            model: undefined,
            whipConfig: sampleWhipConfig,
            onResolvedModel: (m) => resolvedModels.push(m),
          }),
        );
        expect(res).toBe("whip ok");
        expect(resolvedModels).toEqual(["moonshotai/kimi-k3.1-pro"]);
      } finally {
        if (prevPath === undefined) delete process.env["PATH"];
        else process.env["PATH"] = prevPath;
        if (prevCi === undefined) delete process.env["CI"];
        else process.env["CI"] = prevCi;
        if (prevGhActions === undefined) delete process.env["GITHUB_ACTIONS"];
        else process.env["GITHUB_ACTIONS"] = prevGhActions;
        if (prevPinnedOnly === undefined)
          delete process.env["LOUPE_PINNED_WHIP_ONLY"];
        else process.env["LOUPE_PINNED_WHIP_ONLY"] = prevPinnedOnly;
      }
    });

    it("preserves ctx.env precedence over process.env in whipHarness while keeping WHIP_HOME", async () => {
      const workdir = makeTempDir("loupe-whip-env-prec-");
      const binDir = makeTempDir("loupe-whip-env-bin-");
      const fakeWhip = join(binDir, "whip");
      writeFileSync(
        fakeWhip,
        `#!/usr/bin/env node
if (process.argv[2] === "--version") {
  process.stdout.write("whip v0.6.5\\n");
  process.exit(0);
}
process.stdin.resume();
process.stdin.on("end", () => {
  const payload = {
    type: "done",
    text: JSON.stringify({
      key: process.env.INFERENCE_API_KEY,
      home: process.env.WHIP_HOME,
    }),
  };
  process.stdout.write(JSON.stringify(payload) + "\\n");
});
`,
        "utf8",
      );
      chmodSync(fakeWhip, 0o755);

      const prevPath = process.env["PATH"];
      const prevKey = process.env["INFERENCE_API_KEY"];
      const prevCi = process.env["CI"];
      const prevGhActions = process.env["GITHUB_ACTIONS"];
      const prevPinnedOnly = process.env["LOUPE_PINNED_WHIP_ONLY"];
      process.env["PATH"] = `${binDir}:${prevPath ?? ""}`;
      process.env["INFERENCE_API_KEY"] = "sk-process-env-stale-key";
      delete process.env["CI"];
      delete process.env["GITHUB_ACTIONS"];
      delete process.env["LOUPE_PINNED_WHIP_ONLY"];
      try {
        const res = await whipHarness().review(
          makeHarnessContext(workdir, {
            whipConfig: sampleWhipConfig,
            env: {
              INFERENCE_API_KEY: "sk-explicit-ctx-key",
              WHIP_HOME: "/should/be/overridden",
            },
          }),
        );
        const parsed = JSON.parse(res) as { key: string; home: string };
        expect(parsed.key).toBe("[REDACTED]");
        expect(parsed.home).not.toBe("/should/be/overridden");
        expect(parsed.home).toContain("loupe-whip-");
      } finally {
        if (prevPath === undefined) delete process.env["PATH"];
        else process.env["PATH"] = prevPath;
        if (prevKey === undefined) delete process.env["INFERENCE_API_KEY"];
        else process.env["INFERENCE_API_KEY"] = prevKey;
        if (prevCi === undefined) delete process.env["CI"];
        else process.env["CI"] = prevCi;
        if (prevGhActions === undefined) delete process.env["GITHUB_ACTIONS"];
        else process.env["GITHUB_ACTIONS"] = prevGhActions;
        if (prevPinnedOnly === undefined)
          delete process.env["LOUPE_PINNED_WHIP_ONLY"];
        else process.env["LOUPE_PINNED_WHIP_ONLY"] = prevPinnedOnly;
      }
    });

    it("retries mid-stream transient UNAVAILABLE and ECONNRESET after thinking deltas without losing prior turns or duplicating events", async () => {
      const workdir = makeTempDir("loupe-pi-midstream-retry-");
      writeFileSync(join(workdir, "app.ts"), "export const answer = 42;\n");

      let turn2Attempt = 0;
      let totalStreamCalls = 0;

      const streamFn: StreamFn = (model) => {
        totalStreamCalls += 1;
        const callNum = totalStreamCalls;
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (callNum === 1) {
            // Turn 1: issue a read_file tool call to establish multi-turn history.
            const toolMsg = makeAssistantMessage(
              model,
              [
                {
                  type: "toolCall",
                  id: "tc-1",
                  name: "read_file",
                  arguments: { path: "app.ts" },
                },
              ],
              "toolUse",
            );
            stream.push({ type: "start", partial: toolMsg });
            stream.push({ type: "done", reason: "toolUse", message: toolMsg });
            return;
          }

          turn2Attempt += 1;
          if (turn2Attempt === 1) {
            // Attempt 1 on turn 2: emit start + thinking_delta, then fail with mid-stream UNAVAILABLE.
            const partial = makeAssistantMessage(
              model,
              [{ type: "thinking", thinking: "aborted-thinking-1" }],
              "stop",
            );
            stream.push({ type: "start", partial });
            stream.push({
              type: "thinking_start",
              contentIndex: 0,
              partial,
            });
            stream.push({
              type: "thinking_delta",
              contentIndex: 0,
              delta: "aborted-thinking-1",
              partial,
            });
            const errMsg = makeAssistantMessage(
              model,
              [],
              "error",
              "UNAVAILABLE: Vertex stream reset mid-response",
            );
            stream.push({ type: "error", reason: "error", error: errMsg });
            return;
          }

          if (turn2Attempt === 2) {
            // Attempt 2 on turn 2: emit thinking_delta, then fail with ECONNRESET.
            const partial = makeAssistantMessage(
              model,
              [{ type: "thinking", thinking: "aborted-thinking-2" }],
              "stop",
            );
            stream.push({ type: "start", partial });
            stream.push({
              type: "thinking_delta",
              contentIndex: 0,
              delta: "aborted-thinking-2",
              partial,
            });
            const errMsg = makeAssistantMessage(
              model,
              [],
              "error",
              "read ECONNRESET",
            );
            stream.push({ type: "error", reason: "error", error: errMsg });
            return;
          }

          // Attempt 3 on turn 2: clean recovery.
          const finalMsg = makeAssistantMessage(
            model,
            [
              { type: "thinking", thinking: "clean-final-thought" },
              { type: "text", text: "verified answer is 42" },
            ],
            "stop",
          );
          stream.push({ type: "start", partial: finalMsg });
          stream.push({
            type: "thinking_delta",
            contentIndex: 0,
            delta: "clean-final-thought",
            partial: finalMsg,
          });
          stream.push({
            type: "thinking_end",
            contentIndex: 0,
            content: "clean-final-thought",
            partial: finalMsg,
          });
          stream.push({
            type: "text_delta",
            contentIndex: 1,
            delta: "verified answer is 42",
            partial: finalMsg,
          });
          stream.push({
            type: "text_end",
            contentIndex: 1,
            content: "verified answer is 42",
            partial: finalMsg,
          });
          stream.push({ type: "done", reason: "stop", message: finalMsg });
        });
        return stream;
      };

      const trace: HarnessTraceEvent[] = [];
      const res = await piHarness({
        streamFn,
        retryBaseDelayMs: 0,
        maxTurnRetries: 3,
      }).review(
        makeHarnessContext(workdir, {
          agentic: true,
          trace: (ev) => trace.push(ev),
        }),
      );

      expect(res).toBe("verified answer is 42");
      expect(totalStreamCalls).toBe(4);
      expect(turn2Attempt).toBe(3);

      // Failed mid-stream thinking deltas must not leak into trace; only clean attempt emits.
      const reasoning = trace
        .filter((e) => e.type === "reasoning")
        .map((e) => e.delta)
        .join("");
      expect(reasoning).toBe("clean-final-thought");
      expect(reasoning).not.toContain("aborted-thinking");

      const textTrace = trace
        .filter((e) => e.type === "text")
        .map((e) => e.delta)
        .join("");
      expect(textTrace).toBe("verified answer is 42");

      // Turn 1's tool call ran once and was preserved.
      expect(trace.filter((e) => e.type === "tool_start")).toHaveLength(1);
    });

    it("does not leak primary apiKey across providers on fallback switch and enforces strict ctx.env secret scoping", async () => {
      const workdir = makeTempDir("loupe-pi-key-leak-");
      const seenApiKeys: Array<{
        provider: string;
        apiKey: string | undefined;
      }> = [];

      const streamFn: StreamFn = (model, _context, opts) => {
        seenApiKeys.push({ provider: model.provider, apiKey: opts?.apiKey });
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (model.provider === "anthropic") {
            const err = makeAssistantMessage(
              model,
              [],
              "error",
              "HTTP 402 Payment Required",
            );
            stream.push({ type: "error", reason: "error", error: err });
            return;
          }
          const ok = makeAssistantMessage(
            model,
            [{ type: "text", text: "bedrock sigv4 ok" }],
            "stop",
          );
          stream.push({ type: "start", partial: ok });
          stream.push({ type: "done", reason: "stop", message: ok });
        });
        return stream;
      };

      const res = await piHarness({
        streamFn,
        retryBaseDelayMs: 0,
      }).review(
        makeHarnessContext(workdir, {
          agentic: false,
          model: "anthropic/claude-opus-4-6",
          fallbackModels: ["amazon-bedrock/anthropic.claude-sonnet-4-6"],
          env: {
            ANTHROPIC_API_KEY: "sk-ant-primary-only-1234",
            AWS_ACCESS_KEY_ID: "AKIAIOSFODNN7EXAMPLE",
            AWS_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
          },
        }),
      );

      expect(res).toBe("bedrock sigv4 ok");
      expect(seenApiKeys).toEqual([
        { provider: "anthropic", apiKey: "sk-ant-primary-only-1234" },
        { provider: "amazon-bedrock", apiKey: undefined },
      ]);

      // Verify strict ctx.env scoping vs non-secret safelist vs omitted ctxEnv backward compatibility.
      const prevOpenAI = process.env["OPENAI_API_KEY"];
      const prevProject = process.env["GOOGLE_CLOUD_PROJECT"];
      process.env["OPENAI_API_KEY"] = "sk-ambient-process-secret";
      process.env["GOOGLE_CLOUD_PROJECT"] = "ambient-gcp-project";
      try {
        const scoped = resolvePiModel("openai/gpt-5.4", { env: {} });
        expect(scoped.apiKey).toBeUndefined();

        const authScoped = createPiAuthContext({});
        expect(await authScoped.env("OPENAI_API_KEY")).toBeUndefined();
        expect(await authScoped.env("GOOGLE_CLOUD_PROJECT")).toBe(
          "ambient-gcp-project",
        );

        const authUnscoped = createPiAuthContext();
        expect(await authUnscoped.env("OPENAI_API_KEY")).toBe(
          "sk-ambient-process-secret",
        );
      } finally {
        if (prevOpenAI === undefined) delete process.env["OPENAI_API_KEY"];
        else process.env["OPENAI_API_KEY"] = prevOpenAI;
        if (prevProject === undefined)
          delete process.env["GOOGLE_CLOUD_PROJECT"];
        else process.env["GOOGLE_CLOUD_PROJECT"] = prevProject;
      }
    });

    it("disables promptCacheKeyMode and retries once when a custom OpenAI-compat provider rejects prompt_cache_key", async () => {
      const workdir = makeTempDir("loupe-pi-cachekey-retry-");
      const seenModes: Array<string | undefined> = [];

      const streamFn: StreamFn = (model) => {
        const mode =
          model.api === "openai-completions" &&
          model.compat &&
          "promptCacheKeyMode" in model.compat
            ? model.compat.promptCacheKeyMode
            : undefined;
        seenModes.push(mode);
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (seenModes.length === 1) {
            const err = makeAssistantMessage(
              model,
              [],
              "error",
              "HTTP 400 Bad Request: Unknown parameter 'prompt_cache_key'",
            );
            stream.push({ type: "error", reason: "error", error: err });
            return;
          }
          const ok = makeAssistantMessage(
            model,
            [{ type: "text", text: "succeeded without prompt_cache_key" }],
            "stop",
          );
          stream.push({ type: "start", partial: ok });
          stream.push({ type: "done", reason: "stop", message: ok });
        });
        return stream;
      };

      const res = await piHarness({
        streamFn,
        retryBaseDelayMs: 0,
      }).review(
        makeHarnessContext(workdir, {
          agentic: false,
          whipConfig: sampleWhipConfig,
          model: "moonshotai/kimi-k3.1-pro",
          cacheKey: "repo/pr-1",
          env: { INFERENCE_API_KEY: "sk-inf-test-1234" },
        }),
      );

      expect(res).toBe("succeeded without prompt_cache_key");
      expect(seenModes).toEqual(["enabled", "disabled"]);
    });

    it("treats transient 429 RPM/TPM quota messages as retryable and ignores status digits in hyphenated request IDs", () => {
      const sampleModel = resolvePiModel("anthropic/claude-opus-4-6", {
        env: { ANTHROPIC_API_KEY: "sk-test" },
      }).model;

      expect(
        isRetryableTurnError(
          makeAssistantMessage(
            sampleModel,
            [],
            "error",
            "HTTP 429: Quota exceeded for quota metric 'Generate Content API requests per minute'",
          ),
        ),
      ).toBe(true);
      expect(
        isRetryableTurnError(
          makeAssistantMessage(
            sampleModel,
            [],
            "error",
            "HTTP 503 Unavailable (request_id=req-404-abc)",
          ),
        ),
      ).toBe(true);
      expect(
        isRetryableTurnError(
          makeAssistantMessage(
            sampleModel,
            [],
            "error",
            "HTTP 503 overloaded trace-401-xyz",
          ),
        ),
      ).toBe(true);
    });

    it("synthesizes neutral unlisted catalog models without fabricated costs or model-specific compat/thinkingLevelMap", () => {
      const orNonAnthropic = resolvePiModel(
        "openrouter/deepseek/deepseek-future-99",
        { env: { OPENROUTER_API_KEY: "sk-or-test" } },
      );
      expect(orNonAnthropic.model.api).toBe("openai-completions");
      expect(orNonAnthropic.model.baseUrl).toBe("https://openrouter.ai/api/v1");
      expect(orNonAnthropic.model.compat).toBeUndefined();
      expect(orNonAnthropic.model.thinkingLevelMap).toBeUndefined();
      expect(orNonAnthropic.model.cost).toEqual({
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
      });

      const orAnthropic = resolvePiModel(
        "openrouter/anthropic/claude-future-99",
        { env: { OPENROUTER_API_KEY: "sk-or-test" } },
      );
      expect(orAnthropic.model.api).toBe("anthropic-messages");
      expect(orAnthropic.model.compat).toBeUndefined();
      expect(orAnthropic.model.thinkingLevelMap).toBeUndefined();
      expect(orAnthropic.model.cost).toEqual({
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
      });

      const antUnlisted = resolvePiModel("anthropic/claude-future-99", {
        env: { ANTHROPIC_API_KEY: "sk-ant-test" },
      });
      expect(antUnlisted.model.api).toBe("anthropic-messages");
      expect(antUnlisted.model.compat).toBeUndefined();
      expect(antUnlisted.model.thinkingLevelMap).toBeUndefined();
      expect(antUnlisted.model.cost).toEqual({
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
      });
    });

    it("includes camelCase startLine/endLine in compacted read_file summaries and re-compacts context when falling back to a smaller contextWindow", async () => {
      const sampleModel = resolvePiModel("anthropic/claude-opus-4-6", {
        env: { ANTHROPIC_API_KEY: "sk-test" },
      }).model;
      const bigBody = "line\n".repeat(400);
      const msgs = [
        { role: "user" as const, content: "review", timestamp: 1 },
        makeAssistantMessage(
          sampleModel,
          [
            {
              type: "toolCall",
              id: "r1",
              name: "read_file",
              arguments: { path: "src/foo.ts", startLine: 10, endLine: 45 },
            },
          ],
          "toolUse",
        ),
        {
          role: "toolResult" as const,
          toolCallId: "r1",
          toolName: "read_file",
          content: [{ type: "text" as const, text: bigBody }],
          isError: false,
          timestamp: 2,
        },
        makeAssistantMessage(
          sampleModel,
          [{ type: "text", text: "recent" }],
          "stop",
        ),
      ];
      const compacted = compactPiContext(msgs, {
        contextWindow: 100,
        thresholdRatio: 0.5,
        keepRecentTurns: 1,
      });
      const foldedResult = compacted[2];
      const foldedText =
        foldedResult?.role === "toolResult" &&
        foldedResult.content[0]?.type === "text"
          ? foldedResult.content[0].text
          : "";
      expect(foldedText).toContain("src/foo.ts:10-45");

      // Live fallback re-compaction: primary has 1M window (no compaction on turn 2),
      // fallback has tiny 200-token window -> context must be compacted before calling fallback.
      const workdir = makeTempDir("loupe-pi-fallback-compact-");
      writeFileSync(
        join(workdir, "big.ts"),
        "export const v = 1;\n".repeat(80),
      );
      let call = 0;
      let fallbackSawCompacted = false;

      const streamFn: StreamFn = (model, context) => {
        call += 1;
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (call === 1) {
            const tc = makeAssistantMessage(
              model,
              [
                {
                  type: "toolCall",
                  id: "fb-c1",
                  name: "read_file",
                  arguments: { path: "big.ts", startLine: 1, endLine: 80 },
                },
              ],
              "toolUse",
            );
            stream.push({ type: "start", partial: tc });
            stream.push({ type: "done", reason: "toolUse", message: tc });
            return;
          }
          if (call === 2) {
            // Primary fails on turn 2 -> switch to smaller-window fallback.
            const err = makeAssistantMessage(
              model,
              [],
              "error",
              "HTTP 402 Payment Required",
            );
            stream.push({ type: "error", reason: "error", error: err });
            return;
          }
          // Fallback receives re-compacted context.
          fallbackSawCompacted = context.messages.some(
            (m) =>
              m.role === "toolResult" &&
              m.content.some(
                (b) =>
                  b.type === "text" &&
                  b.text.startsWith(
                    "[compacted tool_result read_file (big.ts:1-80)",
                  ),
              ),
          );
          const ok = makeAssistantMessage(
            model,
            [{ type: "text", text: "fallback compacted ok" }],
            "stop",
          );
          stream.push({ type: "start", partial: ok });
          stream.push({ type: "done", reason: "stop", message: ok });
        });
        return stream;
      };

      const res = await piHarness({
        streamFn,
        retryBaseDelayMs: 0,
        compactionKeepRecentTurns: 0,
        modelOverrides: {
          "anthropic/claude-opus-4-6": { contextWindow: 1_000_000 },
          "openai/gpt-5.4": { contextWindow: 200 },
        },
      }).review(
        makeHarnessContext(workdir, {
          agentic: true,
          model: "anthropic/claude-opus-4-6",
          fallbackModels: ["openai/gpt-5.4"],
          env: {
            ANTHROPIC_API_KEY: "sk-ant-test",
            OPENAI_API_KEY: "sk-oai-test",
          },
        }),
      );
      expect(res).toBe("fallback compacted ok");
      expect(fallbackSawCompacted).toBe(true);
    });

    it("guards edit_file against oversized and binary files, isolates rg from .ignore/parent .gitignore, and neutralizes core.gitProxy + protocol.*.allow", async () => {
      const parentDir = makeTempDir("loupe-pi-parent-ignore-");
      writeFileSync(join(parentDir, ".gitignore"), "*.ts\n", "utf8");
      const workdir = join(parentDir, "repo");
      mkdirSync(workdir, { recursive: true });
      writeFileSync(join(workdir, ".ignore"), "visible.ts\n", "utf8");
      writeFileSync(join(workdir, "visible.ts"), "export const visible = 1;\n");
      writeFileSync(
        join(workdir, "binary.bin"),
        Buffer.from([0x61, 0x00, 0x62, 0x63]),
      );
      writeFileSync(
        join(workdir, "huge.txt"),
        Buffer.alloc(2 * 1024 * 1024 + 64, 0x61),
      );

      // Initialize git repo with dangerous core.gitProxy and protocol.file.allow.
      expect(spawnSync("git", ["init"], { cwd: workdir }).status).toBe(0);
      spawnSync("git", ["config", "user.email", "test@example.com"], {
        cwd: workdir,
      });
      spawnSync("git", ["config", "user.name", "Test"], { cwd: workdir });
      spawnSync("git", ["config", "core.gitProxy", "sh -c 'exit 1'"], {
        cwd: workdir,
      });
      spawnSync("git", ["config", "protocol.file.allow", "always"], {
        cwd: workdir,
      });
      spawnSync("git", ["add", "visible.ts"], { cwd: workdir });
      spawnSync("git", ["commit", "-m", "café 🚀 utf8"], { cwd: workdir });

      const tools = createPiTools({
        workdir,
        agentic: true,
        readOnly: false,
        secrets: [],
      });
      const editTool = tools.find((t) => t.name === "edit_file")!;
      const findTool = tools.find((t) => t.name === "find_files")!;
      const gitTool = tools.find((t) => t.name === "git_inspect")!;

      const binEdit = await editTool.execute("bin", {
        path: "binary.bin",
        oldText: "a",
        newText: "z",
      } as never);
      expect(binEdit.isError).toBe(true);
      expect(
        binEdit.content[0]?.type === "text" ? binEdit.content[0].text : "",
      ).toContain("binary");

      const hugeEdit = await editTool.execute("huge", {
        path: "huge.txt",
        oldText: "a",
        newText: "b",
      } as never);
      expect(hugeEdit.isError).toBe(true);
      expect(
        hugeEdit.content[0]?.type === "text" ? hugeEdit.content[0].text : "",
      ).toContain("too large");

      // Parent .gitignore and repo .ignore must not hide visible.ts from find_files.
      const findRes = await findTool.execute(
        "find-no-parent-ignore",
        {} as never,
      );
      expect(findRes.isError).toBeFalsy();
      const findText =
        findRes.content[0]?.type === "text" ? findRes.content[0].text : "";
      expect(findText.split("\n")).toContain("visible.ts");

      // git_inspect runs cleanly with neutralized core.gitProxy / protocol.file.allow and UTF-8 output.
      const logRes = await gitTool.execute("git-utf8", {
        subcommand: "log",
        args: ["-n", "1", "--oneline"],
      } as never);
      expect(logRes.isError).toBeFalsy();
      const logText =
        logRes.content[0]?.type === "text" ? logRes.content[0].text : "";
      expect(logText).toContain("café 🚀 utf8");
      expect(logText).not.toContain("\uFFFD");
    });

    it("ignores .gitignore above realBase while honoring in-jail root and intermediate .gitignore rules on subdirectory searches", async () => {
      const outer = makeTempDir("loupe-pi-sub-outer-");
      const workdir = join(outer, "repo");
      mkdirSync(join(workdir, "sub", "deep"), { recursive: true });

      // Outside-jail parent .gitignore must NOT affect subdirectory searches inside realBase.
      writeFileSync(join(outer, ".gitignore"), "above-ignored.ts\n", "utf8");
      // Root .gitignore inside realBase MUST still ignore matching files under sub/ and sub/deep/.
      writeFileSync(
        join(workdir, ".gitignore"),
        "ignored-by-root.ts\n*.log\n",
        "utf8",
      );
      // Intermediate sub/.gitignore MUST still apply anchored and negation rules under sub/deep/.
      writeFileSync(
        join(workdir, "sub", ".gitignore"),
        "/deep/anchored-in-sub.ts\n!keep.log\n",
        "utf8",
      );

      for (const rel of [
        "sub/above-ignored.ts",
        "sub/ignored-by-root.ts",
        "sub/visible.ts",
        "sub/deep/above-ignored.ts",
        "sub/deep/ignored-by-root.ts",
        "sub/deep/anchored-in-sub.ts",
        "sub/deep/keep.log",
        "sub/deep/drop.log",
        "sub/deep/visible.ts",
      ]) {
        writeFileSync(join(workdir, rel), `marker ${rel}\n`, "utf8");
      }

      const tools = createPiTools({
        workdir,
        agentic: true,
        readOnly: true,
        secrets: [],
      });
      const findTool = tools.find((t) => t.name === "find_files")!;
      const grepTool = tools.find((t) => t.name === "grep_files")!;

      const subFind = await findTool.execute("find-sub", {
        path: "sub",
      } as never);
      expect(subFind.isError).toBeFalsy();
      const subFiles = (
        subFind.content[0]?.type === "text" ? subFind.content[0].text : ""
      ).split("\n");
      expect(subFiles).toContain("sub/above-ignored.ts");
      expect(subFiles).toContain("sub/visible.ts");
      expect(subFiles).not.toContain("sub/ignored-by-root.ts");
      expect(subFiles).not.toContain("sub/deep/ignored-by-root.ts");
      expect(subFiles).not.toContain("sub/deep/anchored-in-sub.ts");
      expect(subFiles).toContain("sub/deep/keep.log");
      expect(subFiles).not.toContain("sub/deep/drop.log");

      const deepFind = await findTool.execute("find-deep", {
        path: "sub/deep",
      } as never);
      expect(deepFind.isError).toBeFalsy();
      const deepFiles = (
        deepFind.content[0]?.type === "text" ? deepFind.content[0].text : ""
      ).split("\n");
      expect(deepFiles).toContain("sub/deep/above-ignored.ts");
      expect(deepFiles).toContain("sub/deep/visible.ts");
      expect(deepFiles).toContain("sub/deep/keep.log");
      expect(deepFiles).not.toContain("sub/deep/ignored-by-root.ts");
      expect(deepFiles).not.toContain("sub/deep/anchored-in-sub.ts");
      expect(deepFiles).not.toContain("sub/deep/drop.log");

      const deepGrep = await grepTool.execute("grep-deep", {
        path: "sub/deep",
        pattern: "marker",
      } as never);
      expect(deepGrep.isError).toBeFalsy();
      const deepGrepText =
        deepGrep.content[0]?.type === "text" ? deepGrep.content[0].text : "";
      expect(deepGrepText).toContain("sub/deep/above-ignored.ts");
      expect(deepGrepText).toContain("sub/deep/visible.ts");
      expect(deepGrepText).toContain("sub/deep/keep.log");
      expect(deepGrepText).not.toContain("sub/deep/ignored-by-root.ts");
      expect(deepGrepText).not.toContain("sub/deep/anchored-in-sub.ts");
      expect(deepGrepText).not.toContain("sub/deep/drop.log");
    });

    it("detects nested POSIX character-class .gitignore rules even when find_files uses a narrow glob and small limit", async () => {
      const workdir = makeTempDir("loupe-pi-nested-posix-");
      mkdirSync(join(workdir, "sub"), { recursive: true });
      writeFileSync(
        join(workdir, "sub", ".gitignore"),
        "[[:digit:]]*.ts\n",
        "utf8",
      );
      writeFileSync(join(workdir, "sub", "123.ts"), "ignored\n", "utf8");
      writeFileSync(join(workdir, "sub", "abc.ts"), "kept\n", "utf8");

      const tools = createPiTools({
        workdir,
        agentic: true,
        readOnly: true,
        secrets: [],
      });
      const findTool = tools.find((t) => t.name === "find_files")!;

      const res = await findTool.execute("find-nested-posix-glob", {
        pattern: "**/*.ts",
        maxResults: 5,
      } as never);
      expect(res.isError).toBeFalsy();
      const files = (
        res.content[0]?.type === "text" ? res.content[0].text : ""
      ).split("\n");
      expect(files).toContain("sub/abc.ts");
      expect(files).not.toContain("sub/123.ts");
    });
  });
});

describe("Pi Harness v0.27 turn budget, wrap-up, cache-key, and compaction upgrades", () => {
  afterEach(() => {
    clearPiPromptCacheKeyMemo();
  });

  function toolCallTurn(
    model: Model<string>,
    calls: ReadonlyArray<{ id: string; path: string }>,
    text?: string,
  ): AssistantMessage {
    return makeAssistantMessage(
      model,
      [
        ...(text ? [{ type: "text" as const, text }] : []),
        ...calls.map((c) => ({
          type: "toolCall" as const,
          id: c.id,
          name: "read_file",
          arguments: { path: c.path },
        })),
      ],
      "toolUse",
    );
  }

  function pushDone(
    stream: ReturnType<typeof createAssistantMessageEventStream>,
    msg: AssistantMessage,
  ): void {
    stream.push({ type: "start", partial: msg });
    stream.push({
      type: "done",
      reason: msg.stopReason === "toolUse" ? "toolUse" : "stop",
      message: msg,
    });
  }

  function toolResultTexts(context: TranscriptContext): Map<string, string> {
    const out = new Map<string, string>();
    for (const m of context.messages) {
      if (m.role !== "toolResult") continue;
      out.set(
        m.toolCallId,
        m.content.map((b) => (b.type === "text" ? b.text : "")).join(""),
      );
    }
    return out;
  }

  describe("wrapUpThinkingLevel", () => {
    it("lowers reasoning to at most low by default and honors an explicit override", () => {
      const m = {
        id: "test-reasoning",
        name: "test-reasoning",
        api: "openai-completions",
        provider: "proxy",
        baseUrl: "https://proxy.example.com/v1",
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128_000,
        maxTokens: 32_768,
      } satisfies Model<"openai-completions">;
      expect(wrapUpThinkingLevel(m, "max")).toBe("low");
      expect(wrapUpThinkingLevel(m, "xhigh")).toBe("low");
      expect(wrapUpThinkingLevel(m, "high")).toBe("low");
      expect(wrapUpThinkingLevel(m, "medium")).toBe("low");
      expect(wrapUpThinkingLevel(m, "low")).toBe("low");
      expect(wrapUpThinkingLevel(m, "minimal")).toBe("minimal");
      expect(wrapUpThinkingLevel(m, "off")).toBe("off");
      expect(wrapUpThinkingLevel(m, "high", "high")).toBe("high");
      expect(wrapUpThinkingLevel(m, "high", "medium")).toBe("medium");
      expect(wrapUpThinkingLevel(m, "low", "medium")).toBe("medium");

      // Models lacking "low" walk down instead of clamping upward.
      const noLow = {
        ...m,
        thinkingLevelMap: { low: null },
      } as unknown as Model<"openai-completions">;
      expect(wrapUpThinkingLevel(noLow, "high")).toBe("minimal");
      const noLowOrMinimal = {
        ...m,
        thinkingLevelMap: { low: null, minimal: null },
      } as unknown as Model<"openai-completions">;
      expect(wrapUpThinkingLevel(noLowOrMinimal, "xhigh")).toBe("off");

      // Reasoning unset ("off") on a model that cannot disable thinking must
      // clamp to its lowest supported level, never return unsupported "off".
      const noOff = {
        ...m,
        thinkingLevelMap: { off: null },
      } as unknown as Model<"openai-completions">;
      expect(wrapUpThinkingLevel(noOff, "off")).toBe("minimal");
      expect(wrapUpThinkingLevel(noOff, "high")).toBe("low");
      const noOffOrMinimal = {
        ...m,
        thinkingLevelMap: { off: null, minimal: null },
      } as unknown as Model<"openai-completions">;
      expect(wrapUpThinkingLevel(noOffOrMinimal, "off")).toBe("low");
    });

    it("preserves thinkingLevel on Stage 1 cache-safe wrap-up by default, lowers on Stage 2 hard wrap-up, and honors explicit wrapUpReasoning", async () => {
      const workdir = makeTempDir("loupe-pi-wrapup-reasoning-");
      writeFileSync(join(workdir, "a.ts"), "export const a = 1;\n");

      const run = async (opts: {
        model: string;
        env: Record<string, string>;
        reasoning?: "low" | "medium" | "high";
        wrapUpReasoning?: "low" | "medium" | "high";
        strayToolCallOnStage1?: boolean;
      }) => {
        const seen: Array<string | undefined> = [];
        let turn = 0;
        const streamFn: StreamFn = (model, _context, streamOptions) => {
          turn += 1;
          seen.push(streamOptions?.reasoning);
          const stream = createAssistantMessageEventStream();
          queueMicrotask(() => {
            if (turn < 3) {
              pushDone(
                stream,
                toolCallTurn(model, [{ id: `c${turn}`, path: "a.ts" }]),
              );
              return;
            }
            if (turn === 3 && opts.strayToolCallOnStage1) {
              pushDone(
                stream,
                toolCallTurn(model, [{ id: "stray", path: "a.ts" }]),
              );
              return;
            }
            pushDone(
              stream,
              makeAssistantMessage(
                model,
                [{ type: "text", text: "done" }],
                "stop",
              ),
            );
          });
          return stream;
        };
        const res = await piHarness({
          streamFn,
          ...(opts.wrapUpReasoning
            ? { wrapUpReasoning: opts.wrapUpReasoning }
            : {}),
        }).review(
          makeHarnessContext(workdir, {
            model: opts.model,
            env: opts.env,
            agentic: true,
            maxTurns: 3,
            reasoning: opts.reasoning ?? "high",
          }),
        );
        expect(res).toBe("done");
        return seen;
      };

      // Stage 1 cache-safe wrap-up preserves base thinkingLevel to keep provider KV cache prefix intact.
      expect(
        await run({
          model: "openai/gpt-5.4",
          env: { OPENAI_API_KEY: "sk-openai-test-key-1234567890" },
          reasoning: "medium",
        }),
      ).toEqual(["medium", "medium", "medium"]);
      expect(
        await run({
          model: "anthropic/claude-opus-4-6",
          env: { ANTHROPIC_API_KEY: "sk-ant-test-key-1234567890" },
          reasoning: "high",
        }),
      ).toEqual(["high", "high", "high"]);

      // Explicit wrapUpReasoning still overrides Stage 1 wrap-up.
      expect(
        await run({
          model: "openai/gpt-5.4",
          env: { OPENAI_API_KEY: "sk-openai-test-key-1234567890" },
          reasoning: "high",
          wrapUpReasoning: "low",
        }),
      ).toEqual(["high", "high", "low"]);
      expect(
        await run({
          model: "anthropic/claude-opus-4-6",
          env: { ANTHROPIC_API_KEY: "sk-ant-test-key-1234567890" },
          reasoning: "high",
          wrapUpReasoning: "medium",
        }),
      ).toEqual(["high", "high", "medium"]);

      // Stage 2 hard wrap-up (toolChoice="none") lowers thinkingLevel automatically when wrapUpReasoning is unset.
      expect(
        await run({
          model: "openai/gpt-5.4",
          env: { OPENAI_API_KEY: "sk-openai-test-key-1234567890" },
          reasoning: "high",
          strayToolCallOnStage1: true,
        }),
      ).toEqual(["high", "high", "high", "low"]);
      expect(
        await run({
          model: "anthropic/claude-opus-4-6",
          env: { ANTHROPIC_API_KEY: "sk-ant-test-key-1234567890" },
          reasoning: "high",
          wrapUpReasoning: "medium",
          strayToolCallOnStage1: true,
        }),
      ).toEqual(["high", "high", "medium", "medium"]);
    });

    it("declares handlesTransientRetries only on piHarness", () => {
      expect(piHarness().handlesTransientRetries).toBe(true);
      expect(whipHarness().handlesTransientRetries).toBeUndefined();
      expect(claudeHarness().handlesTransientRetries).toBeUndefined();
      expect(codexHarness().handlesTransientRetries).toBeUndefined();
    });
  });

  describe("turn budget notices", () => {
    it("appends one compact notice to the last tool result of each of the final tool turns", async () => {
      const workdir = makeTempDir("loupe-pi-turn-budget-");
      for (const name of ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"]) {
        writeFileSync(join(workdir, name), `export const ${name[0]} = 1;\n`);
      }

      let turn = 0;
      let finalResults = new Map<string, string>();
      const systemPrompts: string[] = [];
      const streamFn: StreamFn = (model, context) => {
        turn += 1;
        const sys = context.messages.find((m) => m.role === "system");
        systemPrompts.push(JSON.stringify(sys ?? null));
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (turn === 1) {
            pushDone(stream, toolCallTurn(model, [{ id: "t1", path: "a.ts" }]));
          } else if (turn === 2) {
            pushDone(
              stream,
              toolCallTurn(model, [
                { id: "t2a", path: "b.ts" },
                { id: "t2b", path: "c.ts" },
              ]),
            );
          } else if (turn === 3) {
            pushDone(stream, toolCallTurn(model, [{ id: "t3", path: "d.ts" }]));
          } else if (turn === 4) {
            pushDone(stream, toolCallTurn(model, [{ id: "t4", path: "e.ts" }]));
          } else {
            finalResults = toolResultTexts(context);
            pushDone(
              stream,
              makeAssistantMessage(
                model,
                [{ type: "text", text: "budget ok" }],
                "stop",
              ),
            );
          }
        });
        return stream;
      };

      const res = await piHarness({ streamFn }).review(
        makeHarnessContext(workdir, { agentic: true, maxTurns: 5 }),
      );
      expect(res).toBe("budget ok");
      expect(turn).toBe(5);

      expect(finalResults.get("t1")).not.toContain("[turn budget:");
      expect(finalResults.get("t2a")).not.toContain("[turn budget:");
      expect(finalResults.get("t2b")).toMatch(
        /\n\n\[turn budget: turn 2\/5 \(1 clean tool turn left before final response\); batch remaining essential checks next with read_files or parallel calls, then finalize cleanly\]$/,
      );
      expect(finalResults.get("t3")).toMatch(
        /\n\n\[turn budget: turn 3\/5; emit your final response next without calling tools \(another tool call forces wrap-up and marks coverage degraded; only run one more tool call if essential evidence is still missing\)\]$/,
      );
      expect(finalResults.get("t4")).toMatch(
        /\n\n\[turn budget: turn 4\/5 \(final tool batch completed\); emit your final response next without calling more tools\]$/,
      );
      for (const text of finalResults.values()) {
        expect(text.split("[turn budget:").length).toBeLessThanOrEqual(2);
      }
      // System prompt / tool declarations stay byte-identical (no cache busting).
      expect(new Set(systemPrompts).size).toBe(1);
    });

    it("emits no notices when maxTurns is below 4", async () => {
      const workdir = makeTempDir("loupe-pi-turn-budget-small-");
      writeFileSync(join(workdir, "a.ts"), "export const a = 1;\n");
      let turn = 0;
      let finalResults = new Map<string, string>();
      const streamFn: StreamFn = (model, context) => {
        turn += 1;
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (turn < 3) {
            pushDone(
              stream,
              toolCallTurn(model, [{ id: `c${turn}`, path: "a.ts" }]),
            );
            return;
          }
          finalResults = toolResultTexts(context);
          pushDone(
            stream,
            makeAssistantMessage(model, [{ type: "text", text: "ok" }], "stop"),
          );
        });
        return stream;
      };
      await piHarness({ streamFn }).review(
        makeHarnessContext(workdir, { agentic: true, maxTurns: 3 }),
      );
      expect(finalResults.size).toBe(2);
      for (const text of finalResults.values()) {
        expect(text).not.toContain("[turn budget:");
      }
    });
  });

  describe("wrap-up turn with stray tool calls", () => {
    it("detects complete JSON object text with optional fences", () => {
      expect(isCompleteJsonObjectText('{"summary":"ok","findings":[]}')).toBe(
        true,
      );
      expect(isCompleteJsonObjectText('```json\n{"summary":"ok"}\n```')).toBe(
        true,
      );
      expect(isCompleteJsonObjectText('```\n{"a":1}\n```')).toBe(true);
      expect(isCompleteJsonObjectText('  {"a":1}  ')).toBe(true);
      expect(isCompleteJsonObjectText("[1,2]")).toBe(false);
      expect(isCompleteJsonObjectText("null")).toBe(false);
      expect(isCompleteJsonObjectText('{"a":')).toBe(false);
      expect(isCompleteJsonObjectText("Let me check foo.ts")).toBe(false);
      expect(isCompleteJsonObjectText("")).toBe(false);
    });

    const runWrapUp = async (wrapUpText: string) => {
      const workdir = makeTempDir("loupe-pi-wrapup-stray-");
      writeFileSync(join(workdir, "a.ts"), "export const a = 1;\n");
      writeFileSync(join(workdir, "foo.ts"), "export const foo = 1;\n");
      let turn = 0;
      const executedTools: string[] = [];
      const streamFn: StreamFn = (model) => {
        turn += 1;
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (turn === 1) {
            pushDone(stream, toolCallTurn(model, [{ id: "c1", path: "a.ts" }]));
            return;
          }
          // Provider ignored toolChoice "none" and emitted a stray tool call.
          pushDone(
            stream,
            toolCallTurn(
              model,
              [{ id: "stray", path: "foo.ts" }],
              wrapUpText || undefined,
            ),
          );
        });
        return stream;
      };
      const promise = piHarness({ streamFn }).review(
        makeHarnessContext(workdir, {
          agentic: true,
          maxTurns: 2,
          trace: (event) => {
            if (event.type === "tool_end" && event.result?.includes("foo")) {
              executedTools.push(event.name);
            }
          },
        }),
      );
      return { promise, executedTools, turns: () => turn };
    };

    it("keeps a valid JSON final answer and never executes the stray tool", async () => {
      const json = '{"summary":"looks good","findings":[]}';
      const { promise, executedTools, turns } = await runWrapUp(json);
      await expect(promise).resolves.toBe(json);
      expect(turns()).toBe(2);
      expect(executedTools).toEqual([]);
    });

    it("keeps a fenced JSON final answer", async () => {
      const fenced = '```json\n{"summary":"ok","findings":[]}\n```';
      const { promise } = await runWrapUp(fenced);
      await expect(promise).resolves.toBe(fenced);
    });

    it("still fails maxTurns when the stray tool call accompanies prose or empty text", async () => {
      const prose = await runWrapUp("Let me check foo.ts");
      await expect(prose.promise).rejects.toThrow(/maxTurns \(2\)/);
      expect(prose.executedTools).toEqual([]);

      const empty = await runWrapUp("");
      await expect(empty.promise).rejects.toThrow(/maxTurns \(2\)/);
    });
  });

  describe("prompt_cache_key rejection retry and memoization", () => {
    const rejectingStreamFn = (seenModes: Array<string | undefined>) => {
      const streamFn: StreamFn = (model) => {
        const compat = (model as { compat?: Record<string, unknown> }).compat;
        const mode = compat?.["promptCacheKeyMode"] as string | undefined;
        seenModes.push(mode);
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (mode === "enabled") {
            const errMsg = makeAssistantMessage(
              model,
              [],
              "error",
              "400 Unrecognized request argument supplied: prompt_cache_key",
            );
            stream.push({ type: "error", reason: "error", error: errMsg });
            return;
          }
          pushDone(
            stream,
            makeAssistantMessage(
              model,
              [{ type: "text", text: "cached-ok" }],
              "stop",
            ),
          );
        });
        return stream;
      };
      return streamFn;
    };

    const customCtx = (
      workdir: string,
      whipConfig: WhipConfig = sampleWhipConfig,
    ): HarnessContext =>
      makeHarnessContext(workdir, {
        agentic: false,
        model: "moonshotai/kimi-k3.1-pro",
        whipConfig,
        cacheKey: "loupe/repo/code",
        env: { INFERENCE_API_KEY: "sk-inf-test-cachekey" },
      });

    it("retries the turn immediately with prompt_cache_key disabled, then memoizes across runs", async () => {
      const workdir = makeTempDir("loupe-pi-cache-key-retry-");
      const seenModes: Array<string | undefined> = [];
      const ctx = customCtx(workdir);
      const res = await piHarness({
        streamFn: rejectingStreamFn(seenModes),
        maxTurnRetries: 0,
        maxTotalRetries: 0,
        retryBaseDelayMs: 0,
      }).review(ctx);
      expect(res).toBe("cached-ok");
      expect(seenModes).toEqual(["enabled", "disabled"]);
      const warnCalls = (ctx.logger as unknown as ReturnType<typeof makeLogger>)
        .warn.mock.calls;
      expect(
        warnCalls.filter((c) => String(c[0]).includes("prompt_cache_key"))
          .length,
      ).toBe(1);

      const secondModes: Array<string | undefined> = [];
      await piHarness({ streamFn: rejectingStreamFn(secondModes) }).review(
        customCtx(workdir),
      );
      expect(secondModes).toEqual(["disabled"]);

      clearPiPromptCacheKeyMemo();
      const thirdModes: Array<string | undefined> = [];
      await piHarness({ streamFn: rejectingStreamFn(thirdModes) }).review(
        customCtx(workdir),
      );
      expect(thirdModes).toEqual(["enabled", "disabled"]);
    });

    it("does not override an explicitly configured promptCacheKeyMode", async () => {
      const workdir = makeTempDir("loupe-pi-cache-key-explicit-");
      const seenModes: Array<string | undefined> = [];
      const explicitWhip: WhipConfig = {
        ...sampleWhipConfig,
        provider: {
          ...sampleWhipConfig.provider,
          compat: { promptCacheKeyMode: "enabled" },
        },
      };
      await expect(
        piHarness({
          streamFn: rejectingStreamFn(seenModes),
          maxTurnRetries: 0,
          maxTotalRetries: 0,
        }).review(customCtx(workdir, explicitWhip)),
      ).rejects.toThrow(/prompt_cache_key/);
      expect(seenModes).toEqual(["enabled"]);

      // An explicit "enabled" run must not poison the memo for default runs.
      const defaultModes: Array<string | undefined> = [];
      await piHarness({ streamFn: rejectingStreamFn(defaultModes) }).review(
        customCtx(workdir),
      );
      expect(defaultModes).toEqual(["enabled", "disabled"]);
    });

    it("does not treat transient errors that mention prompt_cache_key as a cache-key rejection", async () => {
      const workdir = makeTempDir("loupe-pi-cache-key-transient-");
      const seenModes: Array<string | undefined> = [];
      const streamFn: StreamFn = (model) => {
        const compat = (model as { compat?: Record<string, unknown> }).compat;
        seenModes.push(compat?.["promptCacheKeyMode"] as string | undefined);
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          const errMsg = makeAssistantMessage(
            model,
            [],
            "error",
            "429 rate limit exceeded (prompt_cache_key bucket)",
          );
          stream.push({ type: "error", reason: "error", error: errMsg });
        });
        return stream;
      };
      await expect(
        piHarness({
          streamFn,
          maxTurnRetries: 0,
          maxTotalRetries: 0,
        }).review(customCtx(workdir)),
      ).rejects.toThrow();
      expect(seenModes).toEqual(["enabled"]);
    });

    it("does not retry or memoize prompt_cache_key rejection after streaming activity has started", async () => {
      const workdir = makeTempDir("loupe-pi-cache-key-post-stream-");
      const seenModes: Array<string | undefined> = [];
      const streamFn: StreamFn = (model) => {
        const compat = (model as { compat?: Record<string, unknown> }).compat;
        seenModes.push(compat?.["promptCacheKeyMode"] as string | undefined);
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          const partial = makeAssistantMessage(
            model,
            [{ type: "text", text: "partial" }],
            "stop",
          );
          stream.push({ type: "start", partial });
          const errMsg = makeAssistantMessage(
            model,
            [],
            "error",
            "400 invalid prompt_cache_key echoed after stream start",
          );
          stream.push({ type: "error", reason: "error", error: errMsg });
        });
        return stream;
      };
      await expect(
        piHarness({
          streamFn,
          maxTurnRetries: 0,
          maxTotalRetries: 0,
        }).review(customCtx(workdir)),
      ).rejects.toThrow(/prompt_cache_key/);
      expect(seenModes).toEqual(["enabled"]);

      // A subsequent run on the same model must still send prompt_cache_key.
      const nextModes: Array<string | undefined> = [];
      await piHarness({
        streamFn: (model) => {
          const compat = (model as { compat?: Record<string, unknown> }).compat;
          nextModes.push(compat?.["promptCacheKeyMode"] as string | undefined);
          const stream = createAssistantMessageEventStream();
          queueMicrotask(() => {
            pushDone(
              stream,
              makeAssistantMessage(
                model,
                [{ type: "text", text: "still-enabled" }],
                "stop",
              ),
            );
          });
          return stream;
        },
      }).review(customCtx(workdir));
      expect(nextModes).toEqual(["enabled"]);
    });
  });

  describe("absolute compaction ceiling and read dedup epoch", () => {
    const sampleModel = resolvePiModel("anthropic/claude-opus-4-6", {
      env: { ANTHROPIC_API_KEY: "sk-test-compact-ceiling" },
    }).model;

    function bigTurns(turns: number, chars: number): AgentMessage[] {
      const msgs: AgentMessage[] = [
        { role: "user", content: "review", timestamp: 1 },
      ];
      for (let i = 0; i < turns; i++) {
        msgs.push(
          makeAssistantMessage(
            sampleModel,
            [
              {
                type: "toolCall",
                id: `ceil-${i}`,
                name: "read_file",
                arguments: { path: `f${i}.ts` },
              },
            ],
            "toolUse",
          ),
          {
            role: "toolResult",
            toolCallId: `ceil-${i}`,
            toolName: "read_file",
            content: [{ type: "text", text: "z".repeat(chars) }],
            isError: false,
            timestamp: 2 + i,
          } as AgentMessage,
        );
      }
      return msgs;
    }

    it("caps the trigger threshold at maxTokensThreshold for very large windows", () => {
      expect(DEFAULT_COMPACTION_MAX_TOKENS).toBe(64_000);
      // ~6 * 200k chars / 3.5 = ~343k tokens: under 0.65 * 1M = 650k, over 64k.
      const msgs = bigTurns(6, 200_000);
      const uncapped = compactPiContextWithWatermark(msgs, {
        contextWindow: 1_000_000,
        keepRecentTurns: 1,
      });
      expect(uncapped.compactedUpToIndex).toBe(0);

      const capped = compactPiContextWithWatermark(msgs, {
        contextWindow: 1_000_000,
        keepRecentTurns: 1,
        maxTokensThreshold: DEFAULT_COMPACTION_MAX_TOKENS,
      });
      expect(capped.compactedUpToIndex).toBeGreaterThan(0);

      // Non-positive ceilings are ignored.
      const ignored = compactPiContextWithWatermark(msgs, {
        contextWindow: 1_000_000,
        keepRecentTurns: 1,
        maxTokensThreshold: 0,
      });
      expect(ignored.compactedUpToIndex).toBe(0);
    });

    it("applies compactionMaxTokens inside the live harness", async () => {
      const workdir = makeTempDir("loupe-pi-compact-ceiling-live-");
      const body = Array.from(
        { length: 40 },
        (_, i) => `export const v${i} = "${"c".repeat(40)}";`,
      ).join("\n");
      for (let i = 1; i <= 4; i++) {
        writeFileSync(join(workdir, `c${i}.ts`), body);
      }
      let turn = 0;
      let sawCompacted = false;
      const streamFn: StreamFn = (model, context) => {
        turn += 1;
        sawCompacted ||= [...toolResultTexts(context).values()].some((t) =>
          t.startsWith("[compacted tool_result "),
        );
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (turn <= 4) {
            pushDone(
              stream,
              toolCallTurn(model, [{ id: `k${turn}`, path: `c${turn}.ts` }]),
            );
            return;
          }
          pushDone(
            stream,
            makeAssistantMessage(model, [{ type: "text", text: "ok" }], "stop"),
          );
        });
        return stream;
      };
      await piHarness({
        streamFn,
        compactionKeepRecentTurns: 1,
        compactionMaxTokens: 1_500,
      }).review(makeHarnessContext(workdir, { agentic: true, maxTurns: 8 }));
      expect(sawCompacted).toBe(true);
    });

    it("re-serves full file content after compaction folds an earlier identical read", async () => {
      const workdir = makeTempDir("loupe-pi-read-epoch-");
      const body = Array.from(
        { length: 40 },
        (_, i) => `export const r${i} = "${"r".repeat(40)}";`,
      ).join("\n");
      writeFileSync(join(workdir, "same.ts"), body);
      for (let i = 1; i <= 3; i++) {
        writeFileSync(join(workdir, `pad${i}.ts`), body);
      }

      // Turn 1 reads same.ts, turns 2-4 pad context until compaction folds
      // turn 1, turn 5 re-reads same.ts and must get full content back.
      const paths = ["same.ts", "pad1.ts", "pad2.ts", "pad3.ts", "same.ts"];
      let turn = 0;
      let finalResults = new Map<string, string>();
      let compactedBeforeReread = false;
      const streamFn: StreamFn = (model, context) => {
        turn += 1;
        if (turn === 5) {
          compactedBeforeReread = (
            toolResultTexts(context).get("e1") ?? ""
          ).startsWith("[compacted tool_result ");
        }
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (turn <= paths.length) {
            pushDone(
              stream,
              toolCallTurn(model, [
                { id: `e${turn}`, path: paths[turn - 1] ?? "same.ts" },
              ]),
            );
            return;
          }
          finalResults = toolResultTexts(context);
          pushDone(
            stream,
            makeAssistantMessage(model, [{ type: "text", text: "ok" }], "stop"),
          );
        });
        return stream;
      };
      await piHarness({
        streamFn,
        compactionKeepRecentTurns: 1,
        compactionMaxTokens: 1_500,
      }).review(makeHarnessContext(workdir, { agentic: true, maxTurns: 12 }));

      expect(compactedBeforeReread).toBe(true);
      const reread = finalResults.get("e5") ?? "";
      expect(reread).toContain("1: export const r0");
      expect(reread).not.toContain("[unchanged; already read earlier");
    });

    it("dedups an identical re-read in the live harness when nothing was compacted", async () => {
      const workdir = makeTempDir("loupe-pi-read-dedup-live-");
      writeFileSync(join(workdir, "same.ts"), "export const s = 1;\n");
      let turn = 0;
      let finalResults = new Map<string, string>();
      const streamFn: StreamFn = (model, context) => {
        turn += 1;
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (turn <= 2) {
            pushDone(
              stream,
              toolCallTurn(model, [{ id: `d${turn}`, path: "same.ts" }]),
            );
            return;
          }
          finalResults = toolResultTexts(context);
          pushDone(
            stream,
            makeAssistantMessage(model, [{ type: "text", text: "ok" }], "stop"),
          );
        });
        return stream;
      };
      await piHarness({ streamFn }).review(
        makeHarnessContext(workdir, { agentic: true, maxTurns: 10 }),
      );
      expect(finalResults.get("d1")).toContain("1: export const s = 1;");
      expect(finalResults.get("d2")).toContain(
        "[unchanged; already read earlier in this session.",
      );
    });

    it("invalidates the read dedup epoch when fallback compaction evicts prior tool results", async () => {
      const workdir = makeTempDir("loupe-pi-fallback-dedup-epoch-");
      writeFileSync(
        join(workdir, "big.ts"),
        "export const v = 1;\n".repeat(80),
      );
      let call = 0;
      let fallbackSawCompacted = false;
      let rereadResult = "";

      const streamFn: StreamFn = (model, context) => {
        call += 1;
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (call === 1) {
            const tc = makeAssistantMessage(
              model,
              [
                {
                  type: "toolCall",
                  id: "fb-r1",
                  name: "read_file",
                  arguments: { path: "big.ts", startLine: 1, endLine: 80 },
                },
              ],
              "toolUse",
            );
            stream.push({ type: "start", partial: tc });
            stream.push({ type: "done", reason: "toolUse", message: tc });
            return;
          }
          if (call === 2) {
            const err = makeAssistantMessage(
              model,
              [],
              "error",
              "HTTP 402 Payment Required",
            );
            stream.push({ type: "error", reason: "error", error: err });
            return;
          }
          if (call === 3) {
            fallbackSawCompacted = context.messages.some(
              (m) =>
                m.role === "toolResult" &&
                m.content.some(
                  (b) =>
                    b.type === "text" &&
                    b.text.startsWith(
                      "[compacted tool_result read_file (big.ts:1-80)",
                    ),
                ),
            );
            const tc = makeAssistantMessage(
              model,
              [
                {
                  type: "toolCall",
                  id: "fb-r2",
                  name: "read_file",
                  arguments: { path: "big.ts", startLine: 1, endLine: 80 },
                },
              ],
              "toolUse",
            );
            stream.push({ type: "start", partial: tc });
            stream.push({ type: "done", reason: "toolUse", message: tc });
            return;
          }
          rereadResult = toolResultTexts(context).get("fb-r2") ?? "";
          const ok = makeAssistantMessage(
            model,
            [{ type: "text", text: "fallback reread ok" }],
            "stop",
          );
          stream.push({ type: "start", partial: ok });
          stream.push({ type: "done", reason: "stop", message: ok });
        });
        return stream;
      };

      const res = await piHarness({
        streamFn,
        retryBaseDelayMs: 0,
        compactionKeepRecentTurns: 0,
        modelOverrides: {
          "anthropic/claude-opus-4-6": { contextWindow: 1_000_000 },
          "openai/gpt-5.4": { contextWindow: 200 },
        },
      }).review(
        makeHarnessContext(workdir, {
          agentic: true,
          maxTurns: 10,
          model: "anthropic/claude-opus-4-6",
          fallbackModels: ["openai/gpt-5.4"],
          env: {
            ANTHROPIC_API_KEY: "sk-ant-test",
            OPENAI_API_KEY: "sk-oai-test",
          },
        }),
      );

      expect(res).toBe("fallback reread ok");
      expect(fallbackSawCompacted).toBe(true);
      expect(rereadResult).toContain("1: export const v = 1;");
      expect(rereadResult).not.toContain("[unchanged; already read earlier");
    });

    it("logs per-turn pi turn usage and enriched tool/compaction metrics in pi session usage", async () => {
      const workdir = makeTempDir("loupe-pi-turn-telemetry-");
      writeFileSync(
        join(workdir, "a.ts"),
        Array.from({ length: 40 }, (_, i) => `export const a${i} = ${i};`).join(
          "\n",
        ) + "\n",
      );
      writeFileSync(join(workdir, "b.ts"), "export const b = 2;\n");

      let turn = 0;
      const streamFn: StreamFn = (model) => {
        turn += 1;
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (turn === 1) {
            const msg: AssistantMessage = {
              ...makeAssistantMessage(
                model,
                [
                  {
                    type: "toolCall",
                    id: "t-1",
                    name: "read_files",
                    arguments: {
                      files: [
                        { path: "a.ts", startLine: 1, endLine: 40 },
                        { path: "b.ts" },
                      ],
                    },
                  },
                ],
                "toolUse",
              ),
              durationMs: 120,
              usage: {
                input: 1_000,
                output: 100,
                cacheRead: 0,
                cacheWrite: 0,
                reasoning: 40,
                totalTokens: 1_100,
                cost: {
                  input: 0,
                  output: 0,
                  cacheRead: 0,
                  cacheWrite: 0,
                  total: 0,
                },
              },
            };
            stream.push({ type: "start", partial: msg });
            stream.push({ type: "done", reason: "toolUse", message: msg });
            return;
          }
          if (turn === 2) {
            const msg: AssistantMessage = {
              ...makeAssistantMessage(
                model,
                [
                  {
                    type: "toolCall",
                    id: "t-2",
                    name: "read_file",
                    arguments: { path: "a.ts", startLine: 10, endLine: 20 },
                  },
                ],
                "toolUse",
              ),
              durationMs: 450,
              usage: {
                input: 200,
                output: 80,
                cacheRead: 800,
                cacheWrite: 0,
                reasoning: 30,
                totalTokens: 1_080,
                cost: {
                  input: 0,
                  output: 0,
                  cacheRead: 0,
                  cacheWrite: 0,
                  total: 0,
                },
              },
            };
            stream.push({ type: "start", partial: msg });
            stream.push({ type: "done", reason: "toolUse", message: msg });
            return;
          }
          const finalMsg: AssistantMessage = {
            ...makeAssistantMessage(
              model,
              [{ type: "text", text: '{"summary":"ok","comments":[]}' }],
              "stop",
            ),
            durationMs: 210,
            usage: {
              input: 100,
              output: 50,
              cacheRead: 900,
              cacheWrite: 0,
              reasoning: 10,
              totalTokens: 1_050,
              cost: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                total: 0,
              },
            },
          };
          stream.push({ type: "start", partial: finalMsg });
          stream.push({ type: "done", reason: "stop", message: finalMsg });
        });
        return stream;
      };

      const logger = makeLogger();
      const out = await piHarness({ streamFn }).review(
        makeHarnessContext(workdir, {
          agentic: true,
          maxTurns: 3,
          reasoning: "high",
          model: "openai/gpt-5.4",
          logger,
        }),
      );
      expect(out).toBe('{"summary":"ok","comments":[]}');

      const turnLogs = logger.info.mock.calls.filter(
        (args) => args[0] === "pi turn usage",
      );
      expect(turnLogs).toHaveLength(3);
      expect(turnLogs[0]?.[1]).toMatchObject({
        turn: 1,
        model: "openai/gpt-5.4",
        thinkingLevel: "high",
        durationMs: 120,
        inputTokens: 1_000,
        outputTokens: 100,
        cacheReadTokens: 0,
        cacheHitPct: 0,
        reasoningTokens: 40,
        toolCalls: 1,
      });
      expect(turnLogs[1]?.[1]).toMatchObject({
        turn: 2,
        durationMs: 450,
        cacheHitPct: 80,
        toolCalls: 1,
      });
      expect(turnLogs[2]?.[1]).toMatchObject({
        turn: 3,
        thinkingLevel: "high",
        durationMs: 210,
        cacheHitPct: 90,
        toolCalls: 0,
        isWrapUp: true,
      });

      const sessionLog = logger.info.mock.calls.find(
        (args) => args[0] === "pi session usage",
      );
      expect(sessionLog?.[1]).toMatchObject({
        turns: 3,
        maxTurnDurationMs: 450,
        cacheHitPct: 56.7,
        readFileCalls: 1,
        readFilesCalls: 1,
        readFilesSlices: 2,
        readDedupHits: 1,
      });
    });

    it("excludes blocked wrap-up tool calls from toolCalls and preserves non-zero usage from failed fallback attempts", async () => {
      const workdir = makeTempDir("loupe-pi-blocked-fallback-usage-");
      writeFileSync(join(workdir, "f.ts"), "export const f = 1;\n");

      let call = 0;
      const streamFn: StreamFn = (model) => {
        call += 1;
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (call === 1) {
            // Primary fails after reporting partial tokens & cost -> triggers fallback.
            const failed: AssistantMessage = {
              ...makeAssistantMessage(
                model,
                [],
                "error",
                "HTTP 503 Service Unavailable",
              ),
              durationMs: 900,
              usage: {
                input: 70,
                output: 20,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 90,
                cost: {
                  input: 0.05,
                  output: 0.04,
                  cacheRead: 0,
                  cacheWrite: 0,
                  total: 0.09,
                },
              },
            };
            stream.push({ type: "error", reason: "error", error: failed });
            return;
          }
          if (call === 2) {
            const msg: AssistantMessage = {
              ...makeAssistantMessage(
                model,
                [
                  {
                    type: "toolCall",
                    id: "ok-1",
                    name: "read_file",
                    arguments: { path: "f.ts" },
                  },
                ],
                "toolUse",
              ),
              durationMs: 100,
              usage: {
                input: 100,
                output: 25,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 125,
                cost: {
                  input: 0.01,
                  output: 0.01,
                  cacheRead: 0,
                  cacheWrite: 0,
                  total: 0.02,
                },
              },
            };
            stream.push({ type: "start", partial: msg });
            stream.push({ type: "done", reason: "toolUse", message: msg });
            return;
          }
          // Wrap-up turn emits complete JSON alongside a stray tool call that gets blocked.
          const wrapMsg: AssistantMessage = {
            ...makeAssistantMessage(
              model,
              [
                { type: "text", text: '{"summary":"done","comments":[]}' },
                {
                  type: "toolCall",
                  id: "blocked-wrap-1",
                  name: "read_file",
                  arguments: { path: "f.ts" },
                },
              ],
              "toolUse",
            ),
            durationMs: 80,
            usage: {
              input: 50,
              output: 30,
              cacheRead: 100,
              cacheWrite: 0,
              totalTokens: 180,
              cost: {
                input: 0.01,
                output: 0.01,
                cacheRead: 0,
                cacheWrite: 0,
                total: 0.02,
              },
            },
          };
          stream.push({ type: "start", partial: wrapMsg });
          stream.push({ type: "done", reason: "toolUse", message: wrapMsg });
        });
        return stream;
      };

      const logger = makeLogger();
      const out = await piHarness({
        streamFn,
        maxTurnRetries: 0,
        retryBaseDelayMs: 0,
      }).review(
        makeHarnessContext(workdir, {
          agentic: true,
          maxTurns: 2,
          model: "anthropic/claude-opus-4-6",
          fallbackModels: ["openai/gpt-5.4"],
          logger,
        }),
      );
      expect(out).toBe('{"summary":"done","comments":[]}');

      const turnLogs = logger.info.mock.calls.filter(
        (args) => args[0] === "pi turn usage",
      );
      expect(turnLogs).toHaveLength(2);
      expect(turnLogs[0]?.[1]).toMatchObject({ turn: 1, toolCalls: 1 });
      expect(turnLogs[1]?.[1]).toMatchObject({
        turn: 2,
        isWrapUp: true,
        toolCalls: 0,
      });

      const sessionLog = logger.info.mock.calls.find(
        (args) => args[0] === "pi session usage",
      );
      expect(sessionLog?.[1]).toMatchObject({
        turns: 2,
        maxTurnDurationMs: 900,
        inputTokens: 220,
        outputTokens: 75,
        cacheReadTokens: 100,
        totalTokens: 395,
      });
      expect(
        (sessionLog?.[1] as { costUsd?: number } | undefined)?.costUsd,
      ).toBeCloseTo(0.13, 6);
    });

    it("promotes once to a hard toolChoice=none fallback when Stage 1 wrap-up emits tool calls without complete JSON", async () => {
      const workdir = makeTempDir("loupe-pi-wrapup-hard-fallback-");
      writeFileSync(join(workdir, "f.ts"), "export const f = 1;\n");

      const observedToolChoices: (string | undefined)[] = [];
      let turn = 0;
      const streamFn: StreamFn = (model, _context, streamOptions) => {
        turn += 1;
        observedToolChoices.push(
          typeof streamOptions?.toolChoice === "string"
            ? streamOptions.toolChoice
            : undefined,
        );
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (turn === 1) {
            pushDone(
              stream,
              makeAssistantMessage(
                model,
                [
                  {
                    type: "toolCall",
                    id: "c1",
                    name: "read_file",
                    arguments: { path: "f.ts" },
                  },
                ],
                "toolUse",
              ),
            );
            return;
          }
          if (turn === 2) {
            // Stage 1 (soft wrap-up): model disobeys and emits another tool call without JSON.
            pushDone(
              stream,
              makeAssistantMessage(
                model,
                [
                  {
                    type: "toolCall",
                    id: "c2",
                    name: "read_file",
                    arguments: { path: "f.ts" },
                  },
                ],
                "toolUse",
              ),
            );
            return;
          }
          // Stage 2 (hard wrap-up with toolChoice="none"): model emits final JSON.
          pushDone(
            stream,
            makeAssistantMessage(
              model,
              [{ type: "text", text: '{"summary":"recovered","findings":[]}' }],
              "stop",
            ),
          );
        });
        return stream;
      };

      const logger = makeLogger();
      const out = await piHarness({ streamFn }).review(
        makeHarnessContext(workdir, {
          agentic: true,
          maxTurns: 2,
          reviewer: "code",
          phase: "primary:gemini-4-neon",
          logger,
        }),
      );

      expect(out).toBe('{"summary":"recovered","findings":[]}');
      expect(turn).toBe(3);
      expect(observedToolChoices).toEqual([undefined, undefined, "none"]);

      // Verify reviewer and phase were bound on the child logger.
      expect(logger.child).toHaveBeenCalledWith("pi", {
        reviewer: "code",
        phase: "primary:gemini-4-neon",
      });

      const turnLogs = logger.info.mock.calls.filter(
        (args) => args[0] === "pi turn usage",
      );
      expect(turnLogs).toHaveLength(3);
      expect(turnLogs[1]?.[1]).toMatchObject({
        turn: 2,
        toolCalls: 0,
        isWrapUp: true,
      });
      expect(
        (turnLogs[1]?.[1] as { hardWrapUp?: boolean } | undefined)?.hardWrapUp,
      ).toBeUndefined();
      expect(turnLogs[2]?.[1]).toMatchObject({
        turn: 3,
        toolCalls: 0,
        isWrapUp: true,
        hardWrapUp: true,
      });

      // Stage 1 blocked tool call must never have executed read_file a second time.
      const sessionLog = logger.info.mock.calls.find(
        (args) => args[0] === "pi session usage",
      );
      expect(sessionLog?.[1]).toMatchObject({
        turns: 3,
        readFileCalls: 1,
      });
    });

    it("promotes once to hard wrap-up on unknown tool call in Stage 1 and never promotes on stopReason=length", async () => {
      const workdir = makeTempDir("loupe-pi-wrapup-edge-");
      writeFileSync(join(workdir, "f.ts"), "export const f = 1;\n");

      // Case 1: unknown tool call on Stage 1 promotes to Stage 2 and succeeds with toolCalls=0.
      let unknownTurn = 0;
      const unknownChoices: (string | undefined)[] = [];
      const unknownStream: StreamFn = (model, _context, streamOptions) => {
        unknownTurn += 1;
        unknownChoices.push(
          typeof streamOptions?.toolChoice === "string"
            ? streamOptions.toolChoice
            : undefined,
        );
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (unknownTurn === 1) {
            pushDone(
              stream,
              makeAssistantMessage(
                model,
                [
                  {
                    type: "toolCall",
                    id: "u1",
                    name: "read_file",
                    arguments: { path: "f.ts" },
                  },
                ],
                "toolUse",
              ),
            );
            return;
          }
          if (unknownTurn === 2) {
            pushDone(
              stream,
              makeAssistantMessage(
                model,
                [
                  {
                    type: "toolCall",
                    id: "u2",
                    name: "nonexistent_tool",
                    arguments: {},
                  },
                ],
                "toolUse",
              ),
            );
            return;
          }
          pushDone(
            stream,
            makeAssistantMessage(
              model,
              [{ type: "text", text: '{"summary":"ok","findings":[]}' }],
              "stop",
            ),
          );
        });
        return stream;
      };
      const unknownLogger = makeLogger();
      const res = await piHarness({ streamFn: unknownStream }).review(
        makeHarnessContext(workdir, {
          agentic: true,
          maxTurns: 2,
          logger: unknownLogger,
        }),
      );
      expect(res).toBe('{"summary":"ok","findings":[]}');
      expect(unknownChoices).toEqual([undefined, undefined, "none"]);
      const unknownTurnLogs = unknownLogger.info.mock.calls.filter(
        (args) => args[0] === "pi turn usage",
      );
      expect(unknownTurnLogs[1]?.[1]).toMatchObject({
        turn: 2,
        toolCalls: 0,
        isWrapUp: true,
      });

      // Case 2: stopReason="length" on Stage 1 fails immediately without promoting to Stage 2.
      let lengthTurn = 0;
      const lengthStream: StreamFn = (model) => {
        lengthTurn += 1;
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (lengthTurn === 1) {
            pushDone(
              stream,
              makeAssistantMessage(
                model,
                [
                  {
                    type: "toolCall",
                    id: "l1",
                    name: "read_file",
                    arguments: { path: "f.ts" },
                  },
                ],
                "toolUse",
              ),
            );
            return;
          }
          pushDone(
            stream,
            makeAssistantMessage(
              model,
              [
                {
                  type: "toolCall",
                  id: "l2",
                  name: "read_file",
                  arguments: { path: "f.ts" },
                },
              ],
              "length",
            ),
          );
        });
        return stream;
      };
      await expect(
        piHarness({ streamFn: lengthStream }).review(
          makeHarnessContext(workdir, {
            agentic: true,
            maxTurns: 2,
          }),
        ),
      ).rejects.toThrow(/stopReason=length/);
      expect(lengthTurn).toBe(2);

      // Case 3: unknown-tool and invalid-args rejections on an inspection turn
      // never execute a tool and must log toolCalls: 0.
      let invalidTurn = 0;
      const invalidStream: StreamFn = (model) => {
        invalidTurn += 1;
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (invalidTurn === 1) {
            pushDone(
              stream,
              makeAssistantMessage(
                model,
                [
                  {
                    type: "toolCall",
                    id: "bad-1",
                    name: "nonexistent_tool",
                    arguments: {},
                  },
                  {
                    type: "toolCall",
                    id: "bad-2",
                    name: "read_file",
                    arguments: {},
                  },
                ],
                "toolUse",
              ),
            );
            return;
          }
          pushDone(
            stream,
            makeAssistantMessage(
              model,
              [{ type: "text", text: '{"summary":"clean","findings":[]}' }],
              "stop",
            ),
          );
        });
        return stream;
      };
      const invalidLogger = makeLogger();
      const invalidRes = await piHarness({ streamFn: invalidStream }).review(
        makeHarnessContext(workdir, {
          agentic: true,
          maxTurns: 4,
          logger: invalidLogger,
        }),
      );
      expect(invalidRes).toBe('{"summary":"clean","findings":[]}');
      const invalidTurnLogs = invalidLogger.info.mock.calls.filter(
        (args) => args[0] === "pi turn usage",
      );
      expect(invalidTurnLogs[0]?.[1]).toMatchObject({
        turn: 1,
        toolCalls: 0,
      });
    });

    it("recovers once via cache-safe wrap-up when an agentic inspection turn returns empty text", async () => {
      const workdir = makeTempDir("loupe-pi-empty-recover-");
      writeFileSync(join(workdir, "app.ts"), "export const x = 1;\n");

      let turn = 0;
      const seenToolChoices: Array<string | undefined> = [];
      const seenUserPrompts: string[] = [];
      const streamFn: StreamFn = (model, context, streamOptions) => {
        turn += 1;
        seenToolChoices.push(
          typeof streamOptions?.toolChoice === "string"
            ? streamOptions.toolChoice
            : undefined,
        );
        const lastMsg = context.messages[context.messages.length - 1];
        if (lastMsg?.role === "user" && typeof lastMsg.content === "string") {
          seenUserPrompts.push(lastMsg.content);
        }
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (turn === 1) {
            pushDone(
              stream,
              makeAssistantMessage(
                model,
                [
                  {
                    type: "toolCall",
                    id: "c1",
                    name: "read_file",
                    arguments: { path: "app.ts" },
                  },
                ],
                "toolUse",
              ),
            );
            return;
          }
          if (turn === 2) {
            pushDone(
              stream,
              makeAssistantMessage(
                model,
                [{ type: "thinking", thinking: "pondering with no output" }],
                "stop",
              ),
            );
            return;
          }
          pushDone(
            stream,
            makeAssistantMessage(
              model,
              [
                {
                  type: "text",
                  text: '{"summary":"recovered","findings":[],"concerns":[]}',
                },
              ],
              "stop",
            ),
          );
        });
        return stream;
      };

      const logger = makeLogger();
      const out = await piHarness({ streamFn }).review(
        makeHarnessContext(workdir, {
          agentic: true,
          maxTurns: 8,
          reasoning: "high",
          logger,
        }),
      );
      expect(out).toBe('{"summary":"recovered","findings":[],"concerns":[]}');
      expect(turn).toBe(3);
      // Cache-safe recovery keeps toolChoice unset on Stage 1.
      expect(seenToolChoices).toEqual([undefined, undefined, undefined]);
      expect(
        seenUserPrompts.some((p) =>
          p.includes("contained no final output text"),
        ),
      ).toBe(true);
      expect(logger.warn).toHaveBeenCalledWith(
        "agentic turn produced empty text; entering cache-safe recovery wrap-up",
        expect.objectContaining({ turnCount: 2, maxTurns: 8 }),
      );
    });

    it("fails loudly after one empty-text recovery turn without claiming maxTurns when turns remain", async () => {
      const workdir = makeTempDir("loupe-pi-empty-recover-fail-");
      let turn = 0;
      const streamFn: StreamFn = (model) => {
        turn += 1;
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          pushDone(
            stream,
            makeAssistantMessage(
              model,
              [{ type: "thinking", thinking: "still no text" }],
              "stop",
            ),
          );
        });
        return stream;
      };

      await expect(
        piHarness({ streamFn }).review(
          makeHarnessContext(workdir, {
            agentic: true,
            maxTurns: 6,
          }),
        ),
      ).rejects.toThrow(/without producing assistant text/);
      // Exactly 1 initial turn + 1 bounded recovery turn.
      expect(turn).toBe(2);
    });

    it("promotes empty-text recovery once to hard toolChoice=none if the recovery turn emits a tool call", async () => {
      const workdir = makeTempDir("loupe-pi-empty-recover-hard-");
      writeFileSync(join(workdir, "app.ts"), "export const x = 1;\n");

      let turn = 0;
      const seenToolChoices: Array<string | undefined> = [];
      const streamFn: StreamFn = (model, _context, streamOptions) => {
        turn += 1;
        seenToolChoices.push(
          typeof streamOptions?.toolChoice === "string"
            ? streamOptions.toolChoice
            : undefined,
        );
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (turn === 1) {
            pushDone(
              stream,
              makeAssistantMessage(
                model,
                [{ type: "thinking", thinking: "empty turn" }],
                "stop",
              ),
            );
            return;
          }
          if (turn === 2) {
            pushDone(
              stream,
              makeAssistantMessage(
                model,
                [
                  {
                    type: "toolCall",
                    id: "blocked-1",
                    name: "read_file",
                    arguments: { path: "app.ts" },
                  },
                ],
                "toolUse",
              ),
            );
            return;
          }
          pushDone(
            stream,
            makeAssistantMessage(
              model,
              [{ type: "text", text: '{"summary":"hard-ok","findings":[]}' }],
              "stop",
            ),
          );
        });
        return stream;
      };

      const out = await piHarness({ streamFn }).review(
        makeHarnessContext(workdir, {
          agentic: true,
          maxTurns: 6,
        }),
      );
      expect(out).toBe('{"summary":"hard-ok","findings":[]}');
      expect(turn).toBe(3);
      expect(seenToolChoices).toEqual([undefined, undefined, "none"]);
    });

    it("compacts prompt cache keys longer than 64 characters before passing sessionId", async () => {
      const workdir = makeTempDir("loupe-pi-cache-key-64-");
      const seenSessionIds: Array<string | undefined> = [];
      const streamFn: StreamFn = (model, _context, streamOptions) => {
        seenSessionIds.push(streamOptions?.sessionId);
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          pushDone(
            stream,
            makeAssistantMessage(
              model,
              [{ type: "text", text: '{"summary":"ok","findings":[]}' }],
              "stop",
            ),
          );
        });
        return stream;
      };

      const longKeyA =
        "loupe/acme/monorepo/code/verify/minority/pi/gpt-5.6-luna:verify:0";
      const longKeyB =
        "loupe/acme/monorepo/code/verify/minority/pi/gpt-5.6-luna:verify:1";
      expect(longKeyA.length).toBeGreaterThan(64);

      const harness = piHarness({ streamFn });
      await harness.review(
        makeHarnessContext(workdir, { agentic: false, cacheKey: longKeyA }),
      );
      await harness.review(
        makeHarnessContext(workdir, { agentic: false, cacheKey: longKeyB }),
      );
      await harness.review(
        makeHarnessContext(workdir, { agentic: false, cacheKey: longKeyA }),
      );

      expect(seenSessionIds).toHaveLength(3);
      expect(seenSessionIds[0]?.length).toBe(64);
      expect(seenSessionIds[1]?.length).toBe(64);
      expect(seenSessionIds[0]).not.toBe(seenSessionIds[1]);
      expect(seenSessionIds[2]).toBe(seenSessionIds[0]);
    });
  });

  describe("default maxTokens, pi-ai cache compat, and stopReason=length recovery", () => {
    it("defaults custom model maxTokens to 32768 while preserving explicit provider, whip, and modelOverrides", () => {
      const baseWhip: WhipConfig = {
        provider: {
          name: "proxy",
          baseUrl: "https://proxy.example.com/v1",
          apiKeyEnv: "PROXY_API_KEY",
        },
        models: ["custom/model-a", "custom/model-b"],
      };
      const defaultResolved = resolvePiModel(
        "proxy:custom/model-a",
        makeHarnessContext("/tmp", { whipConfig: baseWhip }),
      );
      expect(defaultResolved.model.maxTokens).toBe(32_768);

      const providerOverride = resolvePiModel(
        "proxy:custom/model-a",
        makeHarnessContext("/tmp", {
          whipConfig: {
            ...baseWhip,
            provider: { ...baseWhip.provider, maxTokens: 24_000 },
          },
        }),
      );
      expect(providerOverride.model.maxTokens).toBe(24_000);

      const whipAndModelOverride = resolvePiModel(
        "proxy:custom/model-b",
        makeHarnessContext("/tmp", {
          whipConfig: {
            ...baseWhip,
            maxTokens: 20_000,
            modelOverrides: {
              "custom/model-b": { maxTokens: 65_536 },
            },
          },
        }),
      );
      expect(whipAndModelOverride.model.maxTokens).toBe(65_536);
    });

    it("keeps cacheControlFormat and sendSessionAffinityHeaders opt-in on custom providers and forwards all verified compat fields", () => {
      const whipConfig: WhipConfig = {
        provider: {
          name: "proxy",
          baseUrl: "https://proxy.example.com/v1",
          apiKeyEnv: "PROXY_API_KEY",
        },
        models: ["claude-opus-4-6", "anthropic/claude-sonnet-4-6", "gpt-5.4"],
      };

      const claudeDirect = resolvePiModel(
        "proxy:claude-opus-4-6",
        makeHarnessContext("/tmp", { whipConfig }),
      );
      const claudeDirectCompat = (
        claudeDirect.model as Model<"openai-completions">
      ).compat;
      expect(claudeDirectCompat?.cacheControlFormat).toBeUndefined();
      expect(claudeDirectCompat?.sendSessionAffinityHeaders).toBeUndefined();

      const claudePrefixed = resolvePiModel(
        "proxy:anthropic/claude-sonnet-4-6",
        makeHarnessContext("/tmp", { whipConfig }),
      );
      expect(
        (claudePrefixed.model as Model<"openai-completions">).compat
          ?.cacheControlFormat,
      ).toBeUndefined();

      const nonClaude = resolvePiModel(
        "proxy:gpt-5.4",
        makeHarnessContext("/tmp", { whipConfig }),
      );
      const nonClaudeCompat = (nonClaude.model as Model<"openai-completions">)
        .compat;
      expect(nonClaudeCompat?.cacheControlFormat).toBeUndefined();
      expect(nonClaudeCompat?.sendSessionAffinityHeaders).toBeUndefined();

      const optedIn = resolvePiModel(
        "proxy:gpt-5.4",
        makeHarnessContext("/tmp", {
          whipConfig: {
            ...whipConfig,
            compat: {
              sendSessionAffinityHeaders: true,
              sessionAffinityFormat: "openrouter",
              supportsLongCacheRetention: true,
              requiresReasoningContentOnAssistantMessages: true,
            },
            modelOverrides: {
              "gpt-5.4": {
                compat: {
                  sessionAffinityFormat: "openai-nosession",
                  cacheControlFormat: "anthropic",
                },
              },
            },
          },
        }),
      );
      const optedInCompat = (optedIn.model as Model<"openai-completions">)
        .compat;
      expect(optedInCompat).toMatchObject({
        supportsStore: false,
        supportsDeveloperRole: false,
        cacheControlFormat: "anthropic",
        sendSessionAffinityHeaders: true,
        sessionAffinityFormat: "openai-nosession",
        supportsLongCacheRetention: true,
        requiresReasoningContentOnAssistantMessages: true,
      });
    });

    it("lowers thinking level for length recovery without ever raising it", () => {
      const standardReasoningModel = {
        id: "test-reasoning",
        name: "test-reasoning",
        api: "openai-completions",
        provider: "proxy",
        baseUrl: "https://proxy.example.com/v1",
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128_000,
        maxTokens: 32_768,
      } satisfies Model<"openai-completions">;

      expect(lengthRecoveryThinkingLevel(standardReasoningModel, "off")).toBe(
        "off",
      );
      expect(
        lengthRecoveryThinkingLevel(standardReasoningModel, "minimal"),
      ).toBe("minimal");
      expect(lengthRecoveryThinkingLevel(standardReasoningModel, "low")).toBe(
        "low",
      );
      expect(
        lengthRecoveryThinkingLevel(standardReasoningModel, "medium"),
      ).toBe("low");
      expect(lengthRecoveryThinkingLevel(standardReasoningModel, "high")).toBe(
        "low",
      );
      expect(lengthRecoveryThinkingLevel(standardReasoningModel, "xhigh")).toBe(
        "low",
      );
      expect(lengthRecoveryThinkingLevel(standardReasoningModel, "max")).toBe(
        "low",
      );

      // Model lacking "low" must step down (never clamp upward to "medium").
      const noLowModel = {
        ...standardReasoningModel,
        thinkingLevelMap: { low: null },
      } as unknown as Model<"openai-completions">;
      expect(lengthRecoveryThinkingLevel(noLowModel, "high")).toBe("minimal");
      expect(lengthRecoveryThinkingLevel(noLowModel, "max")).toBe("minimal");
      expect(lengthRecoveryThinkingLevel(noLowModel, "off")).toBe("off");

      const noLowOrMinimalModel = {
        ...standardReasoningModel,
        thinkingLevelMap: { low: null, minimal: null },
      } as unknown as Model<"openai-completions">;
      expect(lengthRecoveryThinkingLevel(noLowOrMinimalModel, "high")).toBe(
        "off",
      );

      const nonReasoningModel = {
        ...standardReasoningModel,
        reasoning: false,
      };
      expect(lengthRecoveryThinkingLevel(nonReasoningModel, "high")).toBe(
        "off",
      );
    });

    it("recovers in 1 turn with toolChoice=none, lowered reasoning, and a format-neutral prompt when thinking burns budget", async () => {
      const workdir = makeTempDir("loupe-pi-length-empty-");
      let turn = 0;
      const seenToolChoices: Array<string | undefined> = [];
      const seenReasonings: Array<string | undefined> = [];
      const seenLastUsers: string[] = [];

      const streamFn: StreamFn = (model, context, streamOptions) => {
        turn += 1;
        seenToolChoices.push(
          typeof streamOptions?.toolChoice === "string"
            ? streamOptions.toolChoice
            : undefined,
        );
        seenReasonings.push(streamOptions?.reasoning);
        const lastMsg = context.messages[context.messages.length - 1];
        seenLastUsers.push(
          lastMsg?.role === "user" && typeof lastMsg.content === "string"
            ? lastMsg.content
            : "",
        );
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (turn === 1) {
            pushDone(
              stream,
              makeAssistantMessage(
                model,
                [{ type: "thinking", thinking: "long chain of thought" }],
                "length",
              ),
            );
            return;
          }
          pushDone(
            stream,
            makeAssistantMessage(
              model,
              [
                {
                  type: "text",
                  text: '{"summary":"recovered after length","findings":[]}',
                },
              ],
              "stop",
            ),
          );
        });
        return stream;
      };

      const out = await piHarness({ streamFn }).review(
        makeHarnessContext(workdir, {
          agentic: true,
          maxTurns: 6,
          reasoning: "high",
        }),
      );
      expect(out).toBe('{"summary":"recovered after length","findings":[]}');
      expect(turn).toBe(2);
      expect(seenToolChoices).toEqual([undefined, "none"]);
      expect(seenReasonings).toEqual(["high", "low"]);
      expect(seenLastUsers[1]).toContain("output token limit");
      expect(seenLastUsers[1]).toContain("exact format originally requested");
      expect(seenLastUsers[1]).not.toMatch(/JSON review object/i);
    });

    it("enforces JSON output on length recovery and Stage 2 hard wrap-up when expectJson is true", async () => {
      const workdir = makeTempDir("loupe-pi-expect-json-recovery-");
      writeFileSync(join(workdir, "f.ts"), "export const f = 1;\n");

      // 1) stopReason="length" recovery with expectJson: true
      let lengthTurn = 0;
      const lengthPrompts: string[] = [];
      const lengthStreamFn: StreamFn = (model, context) => {
        lengthTurn += 1;
        const lastMsg = context.messages[context.messages.length - 1];
        lengthPrompts.push(
          lastMsg?.role === "user" && typeof lastMsg.content === "string"
            ? lastMsg.content
            : "",
        );
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (lengthTurn === 1) {
            pushDone(
              stream,
              makeAssistantMessage(
                model,
                [{ type: "thinking", thinking: "long reasoning" }],
                "length",
              ),
            );
            return;
          }
          pushDone(
            stream,
            makeAssistantMessage(
              model,
              [{ type: "text", text: '{"summary":"ok","findings":[]}' }],
              "stop",
            ),
          );
        });
        return stream;
      };
      await piHarness({ streamFn: lengthStreamFn }).review(
        makeHarnessContext(workdir, {
          agentic: true,
          maxTurns: 4,
          expectJson: true,
        }),
      );
      expect(lengthPrompts[1]).toContain("output token limit");
      expect(lengthPrompts[1]).toContain(
        "Respond with ONLY the single required JSON object",
      );

      // 2) Stage 2 hard wrap-up promotion (toolChoice="none") with expectJson: true
      let wrapTurn = 0;
      const wrapPrompts: string[] = [];
      const wrapStreamFn: StreamFn = (model, context) => {
        wrapTurn += 1;
        const lastMsg = context.messages[context.messages.length - 1];
        wrapPrompts.push(
          lastMsg?.role === "user" && typeof lastMsg.content === "string"
            ? lastMsg.content
            : "",
        );
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (wrapTurn <= 2) {
            pushDone(
              stream,
              makeAssistantMessage(
                model,
                [
                  {
                    type: "toolCall",
                    id: `c${wrapTurn}`,
                    name: "read_file",
                    arguments: { path: "f.ts" },
                  },
                ],
                "toolUse",
              ),
            );
            return;
          }
          pushDone(
            stream,
            makeAssistantMessage(
              model,
              [{ type: "text", text: '{"summary":"ok","findings":[]}' }],
              "stop",
            ),
          );
        });
        return stream;
      };
      await piHarness({ streamFn: wrapStreamFn }).review(
        makeHarnessContext(workdir, {
          agentic: true,
          maxTurns: 2,
          expectJson: true,
        }),
      );
      expect(wrapTurn).toBe(3);
      expect(wrapPrompts[2]).toContain(
        "Respond with ONLY the single required JSON object",
      );
    });

    it("keeps reasoning off during length recovery and supports prose responses (PR chat / fix summaries)", async () => {
      const workdir = makeTempDir("loupe-pi-length-prose-");
      let turn = 0;
      const seenReasonings: Array<string | undefined> = [];

      const streamFn: StreamFn = (model, _context, streamOptions) => {
        turn += 1;
        seenReasonings.push(streamOptions?.reasoning);
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (turn === 1) {
            pushDone(
              stream,
              makeAssistantMessage(
                model,
                [{ type: "text", text: "Partial explanation cut off..." }],
                "length",
              ),
            );
            return;
          }
          pushDone(
            stream,
            makeAssistantMessage(
              model,
              [
                {
                  type: "text",
                  text: "Fixed the null check in `src/auth.ts` and added a regression test.",
                },
              ],
              "stop",
            ),
          );
        });
        return stream;
      };

      const out = await piHarness({ streamFn }).review(
        makeHarnessContext(workdir, {
          agentic: true,
          maxTurns: 6,
        }),
      );
      expect(out).toBe(
        "Fixed the null check in `src/auth.ts` and added a regression test.",
      );
      expect(turn).toBe(2);
      // Unset reasoning maps to thinkingLevel "off" (streamOptions.reasoning undefined); never raised to "low".
      expect(seenReasonings).toEqual([undefined, undefined]);
    });

    it("recovers on partial-text length truncation when recovery completes, and throws instead of salvaging truncated JSON", async () => {
      const workdir = makeTempDir("loupe-pi-length-partial-");
      const truncatedJson =
        '{"summary":"Found a race condition in the session refresh path across handlers","findings":[{"file":"src/auth.ts","line":42,"title":"Missing lock"';

      // Case 1: recovery turn completes cleanly with stopReason=stop.
      let turn = 0;
      const seenToolChoices: Array<string | undefined> = [];
      const seenReasonings: Array<string | undefined> = [];
      const okStreamFn: StreamFn = (model, _context, streamOptions) => {
        turn += 1;
        seenToolChoices.push(
          typeof streamOptions?.toolChoice === "string"
            ? streamOptions.toolChoice
            : undefined,
        );
        seenReasonings.push(streamOptions?.reasoning);
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (turn === 1) {
            pushDone(
              stream,
              makeAssistantMessage(
                model,
                [{ type: "text", text: truncatedJson }],
                "length",
              ),
            );
            return;
          }
          pushDone(
            stream,
            makeAssistantMessage(
              model,
              [
                {
                  type: "text",
                  text: '{"summary":"complete concise JSON","findings":[]}',
                },
              ],
              "stop",
            ),
          );
        });
        return stream;
      };

      const okOut = await piHarness({ streamFn: okStreamFn }).review(
        makeHarnessContext(workdir, {
          agentic: true,
          maxTurns: 6,
          reasoning: "high",
        }),
      );
      expect(okOut).toBe('{"summary":"complete concise JSON","findings":[]}');
      expect(turn).toBe(2);
      expect(seenToolChoices).toEqual([undefined, "none"]);
      expect(seenReasonings).toEqual(["high", "low"]);

      // Case 2: recovery turn ALSO truncates -> must throw HarnessError (never salvage truncated JSON).
      let doubleTruncTurns = 0;
      const doubleTruncStreamFn: StreamFn = (model) => {
        doubleTruncTurns += 1;
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          pushDone(
            stream,
            makeAssistantMessage(
              model,
              [{ type: "text", text: truncatedJson }],
              "length",
            ),
          );
        });
        return stream;
      };

      await expect(
        piHarness({ streamFn: doubleTruncStreamFn }).review(
          makeHarnessContext(workdir, {
            agentic: true,
            maxTurns: 6,
            reasoning: "high",
          }),
        ),
      ).rejects.toThrow(/stopReason=length/);
      expect(doubleTruncTurns).toBe(2);

      // Case 3: recovery turn returns quota error -> must throw HarnessError preserving kind="quota".
      let quotaTurns = 0;
      const quotaStreamFn: StreamFn = (model) => {
        quotaTurns += 1;
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (quotaTurns === 1) {
            pushDone(
              stream,
              makeAssistantMessage(
                model,
                [{ type: "text", text: truncatedJson }],
                "length",
              ),
            );
            return;
          }
          const errMsg: AssistantMessage = {
            ...makeAssistantMessage(model, [], "error"),
            errorMessage: "402 Payment Required: insufficient_quota",
          };
          stream.push({ type: "error", reason: "error", error: errMsg });
          stream.end(errMsg);
        });
        return stream;
      };

      let caughtQuota: unknown;
      try {
        await piHarness({
          streamFn: quotaStreamFn,
          maxTurnRetries: 0,
        }).review(
          makeHarnessContext(workdir, {
            agentic: true,
            maxTurns: 6,
          }),
        );
      } catch (err) {
        caughtQuota = err;
      }
      expect(caughtQuota).toBeInstanceOf(HarnessError);
      expect((caughtQuota as HarnessError).kind).toBe("quota");
      expect(quotaTurns).toBe(2);
    });

    it("caps length recovery at 1 turn and throws HarnessError when recovery still truncates", async () => {
      const workdir = makeTempDir("loupe-pi-length-cap-");
      let turns = 0;
      const streamFn: StreamFn = (model) => {
        turns += 1;
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          pushDone(
            stream,
            makeAssistantMessage(
              model,
              [{ type: "thinking", thinking: "burned budget again" }],
              "length",
            ),
          );
        });
        return stream;
      };

      await expect(
        piHarness({ streamFn }).review(
          makeHarnessContext(workdir, {
            agentic: true,
            maxTurns: 6,
          }),
        ),
      ).rejects.toThrow(/stopReason=length/);
      // Exactly 1 initial turn + 1 bounded length-recovery turn.
      expect(turns).toBe(2);
    });

    it("throws HarnessError when the final wrap-up turn hits stopReason=length even with partial JSON", async () => {
      const workdir = makeTempDir("loupe-pi-length-final-wrapup-");
      writeFileSync(join(workdir, "app.ts"), "export const x = 1;\n");
      const truncatedJson =
        '{"summary":"Completed inspection of app.ts and dependent modules","findings":[{"file":"app.ts","line":1,"body":"Detail"';

      let wrapUpTurn = 0;
      const wrapUpStreamFn: StreamFn = (model) => {
        wrapUpTurn += 1;
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (wrapUpTurn === 1) {
            pushDone(
              stream,
              makeAssistantMessage(
                model,
                [
                  {
                    type: "toolCall",
                    id: "tc-1",
                    name: "read_file",
                    arguments: { path: "app.ts" },
                  },
                ],
                "toolUse",
              ),
            );
            return;
          }
          // Turn 2 === maxTurns (final wrap-up): truncated partial JSON must NOT publish as done.
          pushDone(
            stream,
            makeAssistantMessage(
              model,
              [{ type: "text", text: truncatedJson }],
              "length",
            ),
          );
        });
        return stream;
      };

      await expect(
        piHarness({ streamFn: wrapUpStreamFn }).review(
          makeHarnessContext(workdir, {
            agentic: true,
            maxTurns: 2,
          }),
        ),
      ).rejects.toThrow(/stopReason=length/);
      expect(wrapUpTurn).toBe(2);
    });

    it("enables parallel read turns in readOnly:false fix mode while serializing write_file/edit_file turns", async () => {
      const workdir = makeTempDir("loupe-pi-fix-parallel-");
      writeFileSync(join(workdir, "a.ts"), "export const a = 1;\n");
      writeFileSync(join(workdir, "b.ts"), "export const b = 2;\n");

      const tools = createPiTools({
        workdir,
        agentic: true,
        readOnly: false,
      });
      const byName = new Map(tools.map((t) => [t.name, t]));
      expect(byName.get("write_file")?.executionMode).toBe("sequential");
      expect(byName.get("edit_file")?.executionMode).toBe("sequential");
      expect(byName.get("read_file")?.executionMode).toBe("parallel");
      expect(byName.get("grep_files")?.executionMode).toBe("parallel");

      const events: string[] = [];
      let turn = 0;
      const streamFn: StreamFn = (model) => {
        turn += 1;
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (turn === 1) {
            pushDone(
              stream,
              makeAssistantMessage(
                model,
                [
                  {
                    type: "toolCall",
                    id: "read-1",
                    name: "read_file",
                    arguments: { path: "a.ts" },
                  },
                  {
                    type: "toolCall",
                    id: "read-2",
                    name: "read_file",
                    arguments: { path: "b.ts" },
                  },
                ],
                "toolUse",
              ),
            );
            return;
          }
          if (turn === 2) {
            pushDone(
              stream,
              makeAssistantMessage(
                model,
                [
                  {
                    type: "toolCall",
                    id: "edit-1",
                    name: "edit_file",
                    arguments: {
                      path: "a.ts",
                      oldText: "export const a = 1;",
                      newText: "export const a = 10;",
                    },
                  },
                  {
                    type: "toolCall",
                    id: "edit-2",
                    name: "edit_file",
                    arguments: {
                      path: "a.ts",
                      oldText: "export const a = 10;",
                      newText: "export const a = 20;",
                    },
                  },
                ],
                "toolUse",
              ),
            );
            return;
          }
          pushDone(
            stream,
            makeAssistantMessage(
              model,
              [{ type: "text", text: "updated a.ts" }],
              "stop",
            ),
          );
        });
        return stream;
      };

      const out = await piHarness({ streamFn }).review(
        makeHarnessContext(workdir, {
          agentic: true,
          readOnly: false,
          maxTurns: 4,
          trace: (ev) => {
            if (ev.type === "tool_start" || ev.type === "tool_end") {
              events.push(`${ev.type}:${ev.name}`);
            }
          },
        }),
      );
      expect(out).toBe("updated a.ts");
      // Turn 1's two read_file calls start before either ends (parallel).
      expect(events.slice(0, 2)).toEqual([
        "tool_start:read_file",
        "tool_start:read_file",
      ]);
      // Turn 2's two dependent edit_file calls run strictly sequentially so the
      // second edit sees the file content written by the first.
      expect(events.slice(4)).toEqual([
        "tool_start:edit_file",
        "tool_end:edit_file",
        "tool_start:edit_file",
        "tool_end:edit_file",
      ]);
      expect(readFileSync(join(workdir, "a.ts"), "utf8")).toBe(
        "export const a = 20;\n",
      );
    });

    it("preserves HarnessError kind='unknown' on external ctx.signal abort vs kind='timeout' on real timeout", async () => {
      const workdir = makeTempDir("loupe-pi-abort-kind-");

      // Stream that never resolves until aborted.
      const hangingStreamFn: StreamFn = (_model, _context, options) => {
        const stream = createAssistantMessageEventStream();
        options?.signal?.addEventListener(
          "abort",
          () => {
            stream.end();
          },
          { once: true },
        );
        return stream;
      };

      // 1) External ctx.signal abort -> HarnessError with kind === "unknown" (not "timeout").
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 40);
      let abortErr: unknown;
      try {
        await piHarness({
          streamFn: hangingStreamFn,
          timeoutMs: 10_000,
          idleTimeoutMs: 10_000,
        }).review(
          makeHarnessContext(workdir, {
            agentic: false,
            signal: ac.signal,
          }),
        );
      } catch (err) {
        abortErr = err;
      }
      expect(abortErr).toBeInstanceOf(HarnessError);
      expect((abortErr as HarnessError).kind).toBe("unknown");
      expect((abortErr as HarnessError).message).toContain("aborted");

      // 2) Real timeout -> HarnessError with kind === "timeout".
      let timeoutErr: unknown;
      try {
        await piHarness({
          streamFn: hangingStreamFn,
          timeoutMs: 80,
          idleTimeoutMs: 10_000,
        }).review(
          makeHarnessContext(workdir, {
            agentic: false,
          }),
        );
      } catch (err) {
        timeoutErr = err;
      }
      expect(timeoutErr).toBeInstanceOf(HarnessError);
      expect((timeoutErr as HarnessError).kind).toBe("timeout");
      expect((timeoutErr as HarnessError).message).toContain("timed out");
    });
  });

  describe("pi turn thinking guard", () => {
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    });

    it("exports default thinking guard constants matching whip defaults", () => {
      expect(DEFAULT_PI_MAX_TURN_THINKING_CHARS).toBe(60_000);
      expect(DEFAULT_PI_MAX_TURN_THINKING_MS).toBe(90_000);
    });

    it("trips after maxTurnThinkingMs despite continuous thinking_delta chunks without refreshing the timer", async () => {
      const workdir = makeTempDir("loupe-pi-thinking-timeout-");
      const logger = makeLogger();
      const attemptSignals: AbortSignal[] = [];
      let chunksEmitted = 0;

      const streamFn: StreamFn = (model, _context, options) => {
        const stream = createAssistantMessageEventStream();
        if (options?.signal) attemptSignals.push(options.signal);
        const partial = makeAssistantMessage(model, [], "stop");
        queueMicrotask(() => {
          stream.push({ type: "start", partial });
          stream.push({ type: "thinking_start", contentIndex: 0, partial });
          const interval = setInterval(() => {
            if (options?.signal?.aborted) {
              clearInterval(interval);
              return;
            }
            chunksEmitted += 1;
            stream.push({
              type: "thinking_delta",
              contentIndex: 0,
              delta: "x",
              partial,
            });
          }, 15);
          interval.unref?.();
          options?.signal?.addEventListener(
            "abort",
            () => {
              clearInterval(interval);
              stream.end();
            },
            { once: true },
          );
        });
        return stream;
      };

      const startMs = Date.now();
      let caught: unknown;
      try {
        await piHarness({
          streamFn,
          timeoutMs: 10_000,
          idleTimeoutMs: 10_000,
          maxTurnThinkingMs: 80,
          maxTurnThinkingChars: 10_000,
        }).review(
          makeHarnessContext(workdir, {
            agentic: false,
            reasoning: "low",
            logger,
          }),
        );
      } catch (err) {
        caught = err;
      }
      const elapsedMs = Date.now() - startMs;

      expect(caught).toBeInstanceOf(HarnessError);
      expect((caught as HarnessError).kind).toBe("timeout");
      expect((caught as HarnessError).message).toBe(
        "pi turn thinking timed out after 80ms",
      );
      expect(chunksEmitted).toBeGreaterThanOrEqual(2);
      expect(elapsedMs).toBeLessThan(2_000);
      // low -> off on the same model, then the limit surfaces.
      expect(attemptSignals).toHaveLength(2);
      expect(attemptSignals.every((s) => s.aborted)).toBe(true);
      expect(logger.warn).toHaveBeenCalledWith(
        "pi turn thinking limit exceeded",
        expect.objectContaining({
          model: "anthropic/claude-opus-4-6",
          reason: "timeout",
          limit: 80,
          thinkingChars: expect.any(Number),
          elapsedMs: expect.any(Number),
        }),
      );
    });

    it("trips when thinking_delta exceeds maxTurnThinkingChars and ignores empty text_delta", async () => {
      const workdir = makeTempDir("loupe-pi-thinking-chars-");
      const logger = makeLogger();
      const attemptSignals: AbortSignal[] = [];

      const streamFn: StreamFn = (model, _context, options) => {
        const stream = createAssistantMessageEventStream();
        if (options?.signal) attemptSignals.push(options.signal);
        const partial = makeAssistantMessage(model, [], "stop");
        queueMicrotask(() => {
          stream.push({ type: "start", partial });
          stream.push({ type: "thinking_start", contentIndex: 0, partial });
          stream.push({
            type: "thinking_delta",
            contentIndex: 0,
            delta: "1234",
            partial,
          });
          // Empty text_delta must NOT reset the continuous thinking counter.
          stream.push({
            type: "text_delta",
            contentIndex: 1,
            delta: "",
            partial,
          });
          stream.push({
            type: "thinking_delta",
            contentIndex: 0,
            delta: "56",
            partial,
          });
        });
        return stream;
      };

      let caught: unknown;
      try {
        await piHarness({
          streamFn,
          maxTurnThinkingChars: 5,
          maxTurnThinkingMs: 60_000,
        }).review(
          makeHarnessContext(workdir, {
            agentic: false,
            logger,
          }),
        );
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(HarnessError);
      expect((caught as HarnessError).kind).toBe("timeout");
      expect((caught as HarnessError).message).toBe(
        "pi turn thinking exceeded 5 chars",
      );
      expect(attemptSignals).toHaveLength(1);
      expect(attemptSignals[0]?.aborted).toBe(true);
      expect(logger.warn).toHaveBeenCalledWith(
        "pi turn thinking limit exceeded",
        expect.objectContaining({
          model: "anthropic/claude-opus-4-6",
          reason: "chars",
          limit: 5,
          thinkingChars: 6,
          elapsedMs: expect.any(Number),
        }),
      );
    });

    it("clears the thinking timer and char counter on text_delta, toolcall_start, and toolcall_end", async () => {
      const workdir = makeTempDir("loupe-pi-thinking-reset-");
      writeFileSync(join(workdir, "app.ts"), "export const v = 42;\n");

      let turn = 0;
      const streamFn: StreamFn = (model) => {
        turn += 1;
        const stream = createAssistantMessageEventStream();
        const partial = makeAssistantMessage(model, [], "stop");
        queueMicrotask(() => {
          stream.push({ type: "start", partial });
          if (turn === 1) {
            // Segment 1: 5 chars (exact cap) -> toolcall_start resets timer & counter.
            stream.push({ type: "thinking_start", contentIndex: 0, partial });
            stream.push({
              type: "thinking_delta",
              contentIndex: 0,
              delta: "12345",
              partial,
            });
            stream.push({ type: "toolcall_start", contentIndex: 1, partial });
            // Wait longer than maxTurnThinkingMs (70ms) while streaming tool args.
            setTimeout(() => {
              const tc = {
                type: "toolCall" as const,
                id: "tc-1",
                name: "read_file",
                arguments: { path: "app.ts" },
              };
              stream.push({
                type: "toolcall_end",
                contentIndex: 1,
                toolCall: tc,
                partial,
              });
              // Segment 2 after toolcall_end: another 5 chars succeeds.
              stream.push({
                type: "thinking_delta",
                contentIndex: 2,
                delta: "abcde",
                partial,
              });
              stream.push({
                type: "done",
                reason: "toolUse",
                message: makeAssistantMessage(model, [tc], "toolUse"),
              });
            }, 130);
            return;
          }

          // Turn 2: thinking -> non-empty text_delta clears timer & counter -> delay > maxTurnThinkingMs -> more thinking -> done.
          stream.push({ type: "thinking_start", contentIndex: 0, partial });
          stream.push({
            type: "thinking_delta",
            contentIndex: 0,
            delta: "12345",
            partial,
          });
          stream.push({
            type: "text_delta",
            contentIndex: 1,
            delta: "Final ",
            partial,
          });
          setTimeout(() => {
            stream.push({
              type: "thinking_delta",
              contentIndex: 2,
              delta: "67890",
              partial,
            });
            stream.push({
              type: "text_delta",
              contentIndex: 3,
              delta: "answer",
              partial,
            });
            stream.push({
              type: "done",
              reason: "stop",
              message: makeAssistantMessage(
                model,
                [{ type: "text", text: "Final answer" }],
                "stop",
              ),
            });
          }, 130);
        });
        return stream;
      };

      const result = await piHarness({
        streamFn,
        maxTurnThinkingChars: 5,
        maxTurnThinkingMs: 70,
      }).review(
        makeHarnessContext(workdir, {
          agentic: true,
          maxTurns: 4,
          reasoning: "high",
        }),
      );

      expect(result).toBe("Final answer");
      expect(turn).toBe(2);
    });

    it("retries once with stepped-down reasoning on first thinking-limit hit while preserving prior turns and tool results", async () => {
      const workdir = makeTempDir("loupe-pi-thinking-stepdown-");
      writeFileSync(
        join(workdir, "app.ts"),
        "export const sentinel = 'preserved-tool-output';\n",
      );
      const logger = makeLogger();
      const traceEvents: HarnessTraceEvent[] = [];
      const recordedCalls: {
        reasoning: SimpleStreamOptions["reasoning"];
        signalAbortedAfter?: boolean;
        toolResults: Map<string, string>;
      }[] = [];

      let callIndex = 0;
      const streamFn: StreamFn = (model, context, options) => {
        callIndex += 1;
        const currentCall = callIndex;
        const entry = {
          reasoning: options?.reasoning,
          signalAbortedAfter: false,
          toolResults: toolResultTexts(context),
        };
        recordedCalls.push(entry);
        const stream = createAssistantMessageEventStream();
        const partial = makeAssistantMessage(model, [], "stop");
        options?.signal?.addEventListener(
          "abort",
          () => {
            entry.signalAbortedAfter = true;
            stream.end();
          },
          { once: true },
        );

        queueMicrotask(() => {
          if (currentCall === 1) {
            // Turn 1: issue read_file tool call at high reasoning.
            pushDone(
              stream,
              makeAssistantMessage(
                model,
                [
                  {
                    type: "toolCall",
                    id: "tc-read-1",
                    name: "read_file",
                    arguments: { path: "app.ts" },
                  },
                ],
                "toolUse",
              ),
            );
            return;
          }

          if (currentCall === 2) {
            // Turn 2 Attempt 1 (high): runaway thinking exceeds char cap.
            stream.push({ type: "start", partial });
            stream.push({ type: "thinking_start", contentIndex: 0, partial });
            stream.push({
              type: "thinking_delta",
              contentIndex: 0,
              delta: "discarded-runaway-thinking-loop",
              partial,
            });
            return;
          }

          // Turn 2 Attempt 2 (stepped down to low): completes cleanly using prior tool result.
          stream.push({ type: "start", partial });
          stream.push({ type: "thinking_start", contentIndex: 0, partial });
          stream.push({
            type: "thinking_delta",
            contentIndex: 0,
            delta: "brief",
            partial,
          });
          stream.push({
            type: "done",
            reason: "stop",
            message: makeAssistantMessage(
              model,
              [{ type: "text", text: "verified sentinel" }],
              "stop",
            ),
          });
        });
        return stream;
      };

      const out = await piHarness({
        streamFn,
        maxTurnThinkingChars: 10,
        maxTurnThinkingMs: 60_000,
      }).review(
        makeHarnessContext(workdir, {
          agentic: true,
          maxTurns: 4,
          reasoning: "high",
          logger,
          trace: (ev) => traceEvents.push(ev),
        }),
      );

      expect(out).toBe("verified sentinel");
      expect(recordedCalls).toHaveLength(3);
      expect(recordedCalls[0]?.reasoning).toBe("high");
      expect(recordedCalls[1]?.reasoning).toBe("high");
      expect(recordedCalls[1]?.signalAbortedAfter).toBe(true);
      expect(recordedCalls[2]?.reasoning).toBe("low");
      expect(recordedCalls[2]?.signalAbortedAfter).toBe(false);
      // Prior Turn 1 tool result is preserved intact on the stepped-down retry.
      expect(recordedCalls[2]?.toolResults.get("tc-read-1")).toContain(
        "preserved-tool-output",
      );
      // Aborted attempt's buffered thinking_delta never leaked to trace.
      const reasoningTrace = traceEvents
        .filter((e) => e.type === "reasoning")
        .map((e) => e.delta)
        .join("");
      expect(reasoningTrace).not.toContain("discarded-runaway");
      expect(reasoningTrace).toContain("brief");
      expect(logger.warn).toHaveBeenCalledWith(
        "pi turn thinking limit exceeded; retrying attempt with stepped-down reasoning",
        expect.objectContaining({
          model: "anthropic/claude-opus-4-6",
          reason: "chars",
          limit: 10,
          fromThinkingLevel: "high",
          toThinkingLevel: "low",
        }),
      );
    });

    it("never fails over to fallbackModels on thinking-limit hits and steps reasoning down on the same model instead", async () => {
      const workdir = makeTempDir("loupe-pi-thinking-no-fallback-");
      const logger = makeLogger();
      const resolvedModels: string[] = [];
      const calls: {
        model: string;
        reasoning: SimpleStreamOptions["reasoning"];
      }[] = [];

      const streamFn: StreamFn = (model, _context, options) => {
        calls.push({
          model: `${model.provider}/${model.id}`,
          reasoning: options?.reasoning,
        });
        const stream = createAssistantMessageEventStream();
        const partial = makeAssistantMessage(model, [], "stop");
        queueMicrotask(() => {
          if (model.provider === "anthropic" && options?.reasoning) {
            stream.push({ type: "start", partial });
            stream.push({
              type: "thinking_delta",
              contentIndex: 0,
              delta: "runaway thinking on primary",
              partial,
            });
            return;
          }
          pushDone(
            stream,
            makeAssistantMessage(
              model,
              [{ type: "text", text: `answered by ${model.provider}` }],
              "stop",
            ),
          );
        });
        return stream;
      };

      const out = await piHarness({
        streamFn,
        maxTurnThinkingChars: 8,
        maxTurnThinkingMs: 60_000,
        fallbackModels: ["openai/gpt-5.4"],
      }).review(
        makeHarnessContext(workdir, {
          agentic: false,
          reasoning: "high",
          logger,
          onResolvedModel: (m) => resolvedModels.push(m),
          fallbackModels: ["google/gemini-2.5-pro"],
          env: {
            ANTHROPIC_API_KEY: "sk-ant-test-key-1234567890",
            OPENAI_API_KEY: "sk-oai-test-key-1234567890",
            GEMINI_API_KEY: "gemini-test-key-1234567890",
          },
        }),
      );

      expect(out).toBe("answered by anthropic");
      expect(calls).toEqual([
        { model: "anthropic/claude-opus-4-6", reasoning: "high" },
        { model: "anthropic/claude-opus-4-6", reasoning: "low" },
        { model: "anthropic/claude-opus-4-6", reasoning: undefined },
      ]);
      expect(resolvedModels).toEqual(["anthropic/claude-opus-4-6"]);
      expect(logger.warn).not.toHaveBeenCalledWith(
        "switching pi harness to fallback model",
        expect.anything(),
      );
      expect(logger.warn).toHaveBeenCalledWith(
        "pi turn thinking limit exceeded; retrying attempt with stepped-down reasoning",
        expect.objectContaining({
          fromThinkingLevel: "low",
          toThinkingLevel: "off",
        }),
      );
    });

    it("still fails over to fallbackModels on provider errors after a thinking-limit step-down", async () => {
      const workdir = makeTempDir("loupe-pi-thinking-then-quota-");
      const calls: {
        model: string;
        reasoning: SimpleStreamOptions["reasoning"];
      }[] = [];

      const streamFn: StreamFn = (model, _context, options) => {
        calls.push({
          model: `${model.provider}/${model.id}`,
          reasoning: options?.reasoning,
        });
        const stream = createAssistantMessageEventStream();
        const partial = makeAssistantMessage(model, [], "stop");
        queueMicrotask(() => {
          if (model.provider === "anthropic" && options?.reasoning === "high") {
            stream.push({ type: "start", partial });
            stream.push({
              type: "thinking_delta",
              contentIndex: 0,
              delta: "runaway thinking on primary",
              partial,
            });
            return;
          }
          if (model.provider === "anthropic") {
            const failed = makeAssistantMessage(model, [], "error");
            failed.errorMessage =
              "429 insufficient_quota: You exceeded your current quota";
            stream.push({ type: "error", reason: "error", error: failed });
            stream.end(failed);
            return;
          }
          pushDone(
            stream,
            makeAssistantMessage(
              model,
              [{ type: "text", text: "recovered on fallback" }],
              "stop",
            ),
          );
        });
        return stream;
      };

      const out = await piHarness({
        streamFn,
        maxTurnThinkingChars: 8,
        maxTurnThinkingMs: 60_000,
        retryBaseDelayMs: 0,
        fallbackModels: ["openai/gpt-5.4"],
      }).review(
        makeHarnessContext(workdir, {
          agentic: false,
          reasoning: "high",
          env: {
            ANTHROPIC_API_KEY: "sk-ant-test-key-1234567890",
            OPENAI_API_KEY: "sk-oai-test-key-1234567890",
          },
        }),
      );

      expect(out).toBe("recovered on fallback");
      expect(calls).toEqual([
        { model: "anthropic/claude-opus-4-6", reasoning: "high" },
        { model: "anthropic/claude-opus-4-6", reasoning: "low" },
        { model: "openai/gpt-5.4", reasoning: "high" },
      ]);
    });

    it("surfaces HarnessError with kind='timeout' when every same-model step-down also hits the thinking limit, even with fallbacks configured", async () => {
      const workdir = makeTempDir("loupe-pi-thinking-exhausted-");
      const models: string[] = [];
      const reasonings: SimpleStreamOptions["reasoning"][] = [];

      const streamFn: StreamFn = (model, _context, options) => {
        models.push(`${model.provider}/${model.id}`);
        reasonings.push(options?.reasoning);
        const stream = createAssistantMessageEventStream();
        const partial = makeAssistantMessage(model, [], "stop");
        queueMicrotask(() => {
          stream.push({ type: "start", partial });
          stream.push({
            type: "thinking_delta",
            contentIndex: 0,
            delta: "still thinking forever",
            partial,
          });
        });
        return stream;
      };

      let caught: unknown;
      try {
        await piHarness({
          streamFn,
          maxTurnThinkingChars: 8,
          maxTurnThinkingMs: 60_000,
          fallbackModels: ["openai/gpt-5.4"],
        }).review(
          makeHarnessContext(workdir, {
            agentic: false,
            reasoning: "high",
            env: {
              ANTHROPIC_API_KEY: "sk-ant-test-key-1234567890",
              OPENAI_API_KEY: "sk-oai-test-key-1234567890",
            },
          }),
        );
      } catch (err) {
        caught = err;
      }

      expect(reasonings).toEqual(["high", "low", undefined]);
      expect(new Set(models)).toEqual(new Set(["anthropic/claude-opus-4-6"]));
      expect(caught).toBeInstanceOf(HarnessError);
      expect((caught as HarnessError).kind).toBe("timeout");
      expect((caught as HarnessError).message).toBe(
        "pi turn thinking exceeded 8 chars",
      );
    });

    it("allows 0 to disable maxTurnThinkingChars and maxTurnThinkingMs", async () => {
      const workdir = makeTempDir("loupe-pi-thinking-disabled-");
      const streamFn: StreamFn = (model) => {
        const stream = createAssistantMessageEventStream();
        const partial = makeAssistantMessage(model, [], "stop");
        queueMicrotask(() => {
          stream.push({ type: "start", partial });
          stream.push({
            type: "thinking_delta",
            contentIndex: 0,
            delta: "a".repeat(200),
            partial,
          });
          setTimeout(() => {
            stream.push({
              type: "done",
              reason: "stop",
              message: makeAssistantMessage(
                model,
                [{ type: "text", text: "ok" }],
                "stop",
              ),
            });
          }, 40);
        });
        return stream;
      };

      const out = await piHarness({
        streamFn,
        maxTurnThinkingChars: 0,
        maxTurnThinkingMs: 0,
      }).review(
        makeHarnessContext(workdir, {
          agentic: false,
          reasoning: "high",
        }),
      );
      expect(out).toBe("ok");
    });

    it("unrefs thinking timers and clears them on completion and abort without leaking handles", async () => {
      const workdir = makeTempDir("loupe-pi-thinking-timer-cleanup-");
      const activeThinkingTimers = new Set<ReturnType<typeof setTimeout>>();
      let unrefCalled = false;
      const origSetTimeout = globalThis.setTimeout;
      const origClearTimeout = globalThis.clearTimeout;
      const THINKING_BUDGET_MS = 43_210;

      vi.spyOn(globalThis, "setTimeout").mockImplementation(((
        cb: (...args: unknown[]) => void,
        ms?: number,
        ...args: unknown[]
      ) => {
        const handle = origSetTimeout(cb, ms, ...args);
        if (ms === THINKING_BUDGET_MS) {
          activeThinkingTimers.add(handle);
          const origUnref = handle.unref?.bind(handle);
          if (origUnref) {
            handle.unref = () => {
              unrefCalled = true;
              return origUnref();
            };
          }
        }
        return handle;
      }) as typeof setTimeout);

      vi.spyOn(globalThis, "clearTimeout").mockImplementation(((
        handle?: ReturnType<typeof setTimeout>,
      ) => {
        if (handle !== undefined) activeThinkingTimers.delete(handle);
        return origClearTimeout(handle);
      }) as typeof clearTimeout);

      // 1) Normal completion clears the thinking timer.
      const doneStreamFn: StreamFn = (model) => {
        const stream = createAssistantMessageEventStream();
        const partial = makeAssistantMessage(model, [], "stop");
        queueMicrotask(() => {
          stream.push({ type: "start", partial });
          stream.push({ type: "thinking_start", contentIndex: 0, partial });
          stream.push({
            type: "thinking_delta",
            contentIndex: 0,
            delta: "ok",
            partial,
          });
          stream.push({
            type: "done",
            reason: "stop",
            message: makeAssistantMessage(
              model,
              [{ type: "text", text: "done" }],
              "stop",
            ),
          });
        });
        return stream;
      };

      await expect(
        piHarness({
          streamFn: doneStreamFn,
          maxTurnThinkingMs: THINKING_BUDGET_MS,
        }).review(makeHarnessContext(workdir, { agentic: false })),
      ).resolves.toBe("done");

      expect(unrefCalled).toBe(true);
      expect(activeThinkingTimers.size).toBe(0);

      // 2) Thrown stream error also clears the thinking timer in finally.
      const errorStreamFn: StreamFn = (model) => {
        const stream = createAssistantMessageEventStream();
        const partial = makeAssistantMessage(model, [], "stop");
        queueMicrotask(() => {
          stream.push({ type: "start", partial });
          stream.push({ type: "thinking_start", contentIndex: 0, partial });
          stream.push({
            type: "error",
            reason: "error",
            error: makeAssistantMessage(model, [], "error", "400 bad request"),
          });
        });
        return stream;
      };

      await expect(
        piHarness({
          streamFn: errorStreamFn,
          maxTurnThinkingMs: THINKING_BUDGET_MS,
          maxTurnRetries: 0,
        }).review(makeHarnessContext(workdir, { agentic: false })),
      ).rejects.toBeInstanceOf(HarnessError);

      expect(activeThinkingTimers.size).toBe(0);
    });
  });
});

describe("shared-prefix cache_control and piHarness.prewarm", () => {
  const anthropicModel: Model<"anthropic-messages"> = {
    id: "claude-opus-4-6",
    name: "Claude Opus 4.6",
    api: "anthropic-messages",
    provider: "anthropic",
    baseUrl: "https://api.anthropic.com",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 16_384,
  };

  const openaiAnthropicCompatModel: Model<"openai-completions"> = {
    id: "anthropic/claude-opus-4-6",
    name: "Claude Opus 4.6 via proxy",
    api: "openai-completions",
    provider: "openrouter",
    baseUrl: "https://openrouter.ai/api/v1",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 16_384,
    compat: { cacheControlFormat: "anthropic" },
  };

  it("splits first user message at sharedPrefixLength and caps Anthropic cache_control markers at 4", () => {
    const shared = "SHARED PR CONTEXT";
    const tail =
      "\n\n<reviewer-instructions>Check bugs</reviewer-instructions>";

    // Standard Anthropic payload: tools (1) + system (1) + user (1) = 3 markers.
    // Splitting at shared.length adds 1 marker on prefix and keeps tail marker -> 4 total.
    const standardPayload = {
      tools: [{ name: "read_file", cache_control: { type: "ephemeral" } }],
      system: [
        { type: "text", text: "sys", cache_control: { type: "ephemeral" } },
      ],
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: `${shared}${tail}`,
              cache_control: { type: "ephemeral" },
            },
          ],
        },
      ],
    };

    const mutated = applySharedPrefixCacheControl(
      standardPayload,
      anthropicModel,
      shared.length,
      "short",
    ) as typeof standardPayload;
    expect(mutated).toBeDefined();
    expect(mutated.messages[0]!.content).toEqual([
      { type: "text", text: shared, cache_control: { type: "ephemeral" } },
      { type: "text", text: tail, cache_control: { type: "ephemeral" } },
    ]);

    // OAuth-style payload already at 4 markers: tools (1) + system (2) + user (1) = 4.
    // Moves the single user breakpoint onto the shared prefix block so total stays 4.
    const oauthPayload = {
      tools: [{ name: "read_file", cache_control: { type: "ephemeral" } }],
      system: [
        { type: "text", text: "oauth", cache_control: { type: "ephemeral" } },
        { type: "text", text: "sys", cache_control: { type: "ephemeral" } },
      ],
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: `${shared}${tail}`,
              cache_control: { type: "ephemeral" },
            },
          ],
        },
      ],
    };
    const mutatedOauth = applySharedPrefixCacheControl(
      oauthPayload,
      anthropicModel,
      shared.length,
      "short",
    ) as typeof oauthPayload;
    expect(mutatedOauth.messages[0]!.content).toEqual([
      { type: "text", text: shared, cache_control: { type: "ephemeral" } },
      { type: "text", text: tail },
    ]);

    // Multi-turn OAuth payload where a later message holds the 4th marker:
    // leaves payload untouched rather than exceeding Anthropic's 4-block limit.
    const multiTurnOauthPayload = {
      tools: [{ name: "read_file", cache_control: { type: "ephemeral" } }],
      system: [
        { type: "text", text: "oauth", cache_control: { type: "ephemeral" } },
        { type: "text", text: "sys", cache_control: { type: "ephemeral" } },
      ],
      messages: [
        { role: "user", content: [{ type: "text", text: `${shared}${tail}` }] },
        { role: "assistant", content: [{ type: "text", text: "ok" }] },
        {
          role: "user",
          content: [
            {
              type: "text",
              text: "tool output",
              cache_control: { type: "ephemeral" },
            },
          ],
        },
      ],
    };
    expect(
      applySharedPrefixCacheControl(
        multiTurnOauthPayload,
        anthropicModel,
        shared.length,
        "short",
      ),
    ).toBeUndefined();

    // OpenAI-compatible proxy with Anthropic cacheControlFormat: string user content splits cleanly.
    const proxyPayload = {
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: `${shared}${tail}` },
      ],
    };
    const mutatedProxy = applySharedPrefixCacheControl(
      proxyPayload,
      openaiAnthropicCompatModel,
      shared.length,
      "short",
    ) as { messages: Array<{ role: string; content: unknown }> };
    expect(mutatedProxy.messages[1]!.content).toEqual([
      { type: "text", text: shared, cache_control: { type: "ephemeral" } },
      { type: "text", text: tail },
    ]);

    // cacheRetention "none" disables mutation.
    expect(
      applySharedPrefixCacheControl(
        standardPayload,
        anthropicModel,
        shared.length,
        "none",
      ),
    ).toBeUndefined();
  });

  it("piHarness.prewarm sends a minimal 1-token warm-up with matching tools/system/shared prefix and honors timeout", async () => {
    const workdir = makeTempDir();
    const seen: Array<{
      context: TranscriptContext;
      options: SimpleStreamOptions | undefined;
    }> = [];

    const streamFn: StreamFn = (model, context, options) => {
      seen.push({ context, options });
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        stream.push({
          type: "done",
          reason: "length",
          message: makeAssistantMessage(
            model,
            [{ type: "text", text: "{" }],
            "length",
          ),
        });
      });
      return stream;
    };

    const harness = piHarness({ streamFn });
    await harness.prewarm?.({
      systemPrompt: "GLOBAL SYSTEM PROMPT",
      sharedUserPrefix: "SHARED PR DIFF PREFIX",
      model: "claude-opus-4-6",
      agentic: true,
      readOnly: true,
      workdir,
      env: { ANTHROPIC_API_KEY: "test-key" },
      cacheKey: "loupe/owner/repo/abcdef123456/claude-opus-4-6",
      cacheRetention: "short",
      logger: makeLogger(),
    });

    expect(seen).toHaveLength(1);
    const call = seen[0]!;
    expect(call.options?.maxTokens).toBe(1);
    expect(call.options?.maxRetries).toBe(0);
    expect(call.options?.disableContinuation).toBe(true);
    expect(call.options?.sessionId).toBe(
      "loupe/owner/repo/abcdef123456/claude-opus-4-6",
    );
    expect(declaredTools(call.context)).toContain("read_file");
    const userMsg = call.context.messages.find((m) => m.role === "user");
    expect(userMsg?.content).toBe("SHARED PR DIFF PREFIX");

    // Skips when cacheRetention is "none".
    await harness.prewarm?.({
      systemPrompt: "GLOBAL SYSTEM PROMPT",
      sharedUserPrefix: "SHARED PR DIFF PREFIX",
      model: "claude-opus-4-6",
      agentic: false,
      workdir,
      env: { ANTHROPIC_API_KEY: "test-key" },
      cacheRetention: "none",
      logger: makeLogger(),
    });
    expect(seen).toHaveLength(1);

    // Honors short timeout even on a stalled stream.
    const hangingStreamFn: StreamFn = () => createAssistantMessageEventStream();
    await expect(
      piHarness({ streamFn: hangingStreamFn }).prewarm?.({
        systemPrompt: "SYS",
        sharedUserPrefix: "PREFIX",
        model: "claude-opus-4-6",
        agentic: false,
        workdir,
        env: { ANTHROPIC_API_KEY: "test-key" },
        cacheRetention: "short",
        timeoutMs: 30,
        logger: makeLogger(),
      }),
    ).rejects.toThrow(/timed out/i);
  });

  it("piHarness.review passes disableContinuation: true when sharedCacheKey is true", async () => {
    const workdir = makeTempDir();
    let capturedOptions: SimpleStreamOptions | undefined;
    const streamFn: StreamFn = (model, _context, options) => {
      capturedOptions = options;
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        stream.push({
          type: "done",
          reason: "stop",
          message: makeAssistantMessage(
            model,
            [{ type: "text", text: '{"summary":"ok","findings":[]}' }],
            "stop",
          ),
        });
      });
      return stream;
    };

    await piHarness({ streamFn }).review(
      makeHarnessContext(workdir, {
        agentic: false,
        model: "claude-opus-4-6",
        env: { ANTHROPIC_API_KEY: "test-key" },
        cacheKey: "loupe/owner/repo/abcdef123456/claude-opus-4-6",
        sharedCacheKey: true,
        sharedUserPrefixLength: 10,
      }),
    );

    expect(capturedOptions?.disableContinuation).toBe(true);
    expect(capturedOptions?.sessionId).toBe(
      "loupe/owner/repo/abcdef123456/claude-opus-4-6",
    );
    expect(typeof capturedOptions?.onPayload).toBe("function");
  });

  it("piHarness.prewarm redacts resolved API keys and forwarded secrets from error events and thrown errors", async () => {
    const workdir = makeTempDir();
    const apiKey = "sk-ant-prewarm-secret-9876543210";
    const extraSecret = "or-forwarded-secret-1234567890";

    const errorEventStreamFn: StreamFn = (model) => {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        stream.push({
          type: "error",
          reason: "error",
          error: {
            ...makeAssistantMessage(model, [], "error"),
            errorMessage: `401 invalid_api_key: rejected ${apiKey} and ${extraSecret}`,
          },
        });
      });
      return stream;
    };

    const err1 = await piHarness({ streamFn: errorEventStreamFn })
      .prewarm?.({
        systemPrompt: "SYS",
        sharedUserPrefix: "PREFIX",
        model: "claude-opus-4-6",
        agentic: false,
        workdir,
        env: {
          ANTHROPIC_API_KEY: apiKey,
          OPENROUTER_API_KEY: extraSecret,
        },
        cacheRetention: "short",
        logger: makeLogger(),
      })
      .catch((e: unknown) => e);

    expect(err1).toBeInstanceOf(HarnessError);
    expect((err1 as Error).message).not.toContain(apiKey);
    expect((err1 as Error).message).not.toContain(extraSecret);
    expect((err1 as Error).message).toContain("[REDACTED]");

    const throwingStreamFn: StreamFn = () => {
      throw new Error(`Authorization failed for key ${apiKey}`);
    };

    const err2 = await piHarness({ streamFn: throwingStreamFn })
      .prewarm?.({
        systemPrompt: "SYS",
        sharedUserPrefix: "PREFIX",
        model: "claude-opus-4-6",
        agentic: false,
        workdir,
        env: { ANTHROPIC_API_KEY: apiKey },
        cacheRetention: "short",
        logger: makeLogger(),
      })
      .catch((e: unknown) => e);

    expect(err2).toBeInstanceOf(HarnessError);
    expect((err2 as Error).message).not.toContain(apiKey);
    expect((err2 as Error).message).toContain("[REDACTED]");
  });

  it("piHarness.resolveCacheTarget distinguishes direct, gateway, and custom provider endpoints while unifying aliases", () => {
    const harness = piHarness();
    const plain = harness.resolveCacheTarget?.({
      model: "claude-opus-4-6",
      env: { ANTHROPIC_API_KEY: "test-key" },
    });
    const direct = harness.resolveCacheTarget?.({
      model: "anthropic/claude-opus-4-6",
      env: { ANTHROPIC_API_KEY: "test-key" },
    });
    const gateway = harness.resolveCacheTarget?.({
      model: "openrouter/anthropic/claude-opus-4-6",
      env: { OPENROUTER_API_KEY: "test-key" },
    });

    expect(plain).toBeDefined();
    expect(plain).toBe(direct);
    expect(direct).not.toBe(gateway);

    const customA = harness.resolveCacheTarget?.({
      model: "moonshotai/kimi-k3.1-pro",
      whipConfig: {
        provider: {
          name: "endpoint-a",
          baseUrl: "https://a.example.com/v1",
          apiKeyEnv: "KEY_A",
        },
        models: ["moonshotai/kimi-k3.1-pro"],
      },
    });
    const customB = harness.resolveCacheTarget?.({
      model: "moonshotai/kimi-k3.1-pro",
      whipConfig: {
        provider: {
          name: "endpoint-b",
          baseUrl:
            "https://user:secret-pass@b.example.com/v1?api_key=sk-url-token-999",
          apiKeyEnv: "KEY_B",
        },
        models: ["moonshotai/kimi-k3.1-pro"],
      },
    });
    expect(customA).toBeDefined();
    expect(customB).toBeDefined();
    expect(customA).not.toBe(customB);
    expect(customB).not.toContain("secret-pass");
    expect(customB).not.toContain("sk-url-token-999");
    expect(customB).not.toContain("b.example.com");
  });

  it("piHarness.prewarm sets maxTokens to 16 for *-responses APIs, forwards reasoning on adaptive Anthropic models, skips budget-based Anthropic thinking, and emits usage trace events", async () => {
    const workdir = makeTempDir();

    // 1. OpenAI Responses route: maxTokens must be 16 (API minimum) and usage emitted.
    const responsesCalls: {
      maxTokens?: number;
      reasoning?: string;
    }[] = [];
    const responsesStreamFn: StreamFn = (model, _context, options) => {
      responsesCalls.push({
        maxTokens: options?.maxTokens,
        reasoning: options?.reasoning,
      });
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        const msg = makeAssistantMessage(
          model,
          [{ type: "text", text: "." }],
          "length",
        );
        msg.usage = {
          input: 1200,
          output: 16,
          cacheRead: 0,
          cacheWrite: 1200,
          totalTokens: 2416,
          cost: {
            input: 0.002,
            output: 0.0001,
            cacheRead: 0,
            cacheWrite: 0.003,
            total: 0.0051,
          },
        };
        stream.push({ type: "done", reason: "length", message: msg });
      });
      return stream;
    };

    const traceEvents: HarnessTraceEvent[] = [];
    await piHarness({ streamFn: responsesStreamFn }).prewarm?.({
      systemPrompt: "SYS",
      sharedUserPrefix: "PREFIX",
      model: "openai/gpt-5.4",
      agentic: false,
      reasoning: "high",
      workdir,
      env: { OPENAI_API_KEY: "sk-test-key-1234567890" },
      cacheKey: "loupe/owner/repo/abc123",
      cacheRetention: "short",
      trace: (ev) => traceEvents.push(ev),
      phase: "prewarm:openai/gpt-5.4",
      logger: makeLogger(),
    });

    expect(responsesCalls).toHaveLength(1);
    expect(responsesCalls[0]!.maxTokens).toBe(16);
    expect(responsesCalls[0]!.reasoning).toBe("high");
    const usageEvents = traceEvents.filter((e) => e.type === "usage");
    expect(usageEvents).toHaveLength(1);
    expect(usageEvents[0]).toMatchObject({
      type: "usage",
      inputTokens: 1200,
      outputTokens: 16,
      cacheWriteTokens: 1200,
      costUsd: 0.0051,
      model: "openai/gpt-5.4",
      phase: "prewarm:openai/gpt-5.4",
    });

    // 2. Adaptive Anthropic model: forwards reasoning with maxTokens: 1.
    const anthropicAdaptiveCalls: {
      maxTokens?: number;
      reasoning?: string;
    }[] = [];
    const anthropicStreamFn: StreamFn = (model, _context, options) => {
      anthropicAdaptiveCalls.push({
        maxTokens: options?.maxTokens,
        reasoning: options?.reasoning,
      });
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        stream.push({
          type: "done",
          reason: "length",
          message: makeAssistantMessage(model, [], "length"),
        });
      });
      return stream;
    };

    await piHarness({
      streamFn: anthropicStreamFn,
      modelOverrides: {
        "anthropic/claude-opus-4-6": {
          compat: { forceAdaptiveThinking: true } as never,
        },
      },
    }).prewarm?.({
      systemPrompt: "SYS",
      sharedUserPrefix: "PREFIX",
      model: "anthropic/claude-opus-4-6",
      agentic: false,
      reasoning: "high",
      workdir,
      env: { ANTHROPIC_API_KEY: "sk-ant-test-key-1234567890" },
      cacheRetention: "short",
      logger: makeLogger(),
    });

    expect(anthropicAdaptiveCalls).toHaveLength(1);
    expect(anthropicAdaptiveCalls[0]!.maxTokens).toBe(1);
    expect(anthropicAdaptiveCalls[0]!.reasoning).toBe("high");

    // 3. Budget-based Anthropic thinking model: returns explicit skipped result without sending a request.
    const budgetStreamFn = vi.fn<StreamFn>();
    const skippedRes = await piHarness({
      streamFn: budgetStreamFn,
      modelOverrides: {
        "anthropic/claude-sonnet-4-5": {
          compat: { forceAdaptiveThinking: false } as never,
        },
      },
    }).prewarm?.({
      systemPrompt: "SYS",
      sharedUserPrefix: "PREFIX",
      model: "anthropic/claude-sonnet-4-5",
      agentic: false,
      reasoning: "high",
      workdir,
      env: { ANTHROPIC_API_KEY: "sk-ant-test-key-1234567890" },
      cacheRetention: "short",
      logger: makeLogger(),
    });

    expect(budgetStreamFn).not.toHaveBeenCalled();
    expect(skippedRes).toEqual({
      skipped: true,
      reason: "budget-based-anthropic-thinking",
    });

    // 4. Error event carrying billable partial usage emits a usage trace event before throwing.
    const errTraceEvents: HarnessTraceEvent[] = [];
    const errorWithUsageStreamFn: StreamFn = (model) => {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        const errMsg = makeAssistantMessage(model, [], "error");
        errMsg.errorMessage = "upstream error after prompt processing";
        errMsg.usage = {
          input: 900,
          output: 0,
          cacheRead: 0,
          cacheWrite: 900,
          totalTokens: 1800,
          cost: {
            input: 0.001,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0.002,
            total: 0.003,
          },
        };
        stream.push({ type: "error", reason: "error", error: errMsg });
      });
      return stream;
    };

    await expect(
      piHarness({ streamFn: errorWithUsageStreamFn }).prewarm?.({
        systemPrompt: "SYS",
        sharedUserPrefix: "PREFIX",
        model: "openai/gpt-5.4",
        agentic: false,
        workdir,
        env: { OPENAI_API_KEY: "sk-test-key-1234567890" },
        cacheRetention: "short",
        trace: (ev) => errTraceEvents.push(ev),
        phase: "prewarm:openai/gpt-5.4",
        logger: makeLogger(),
      }),
    ).rejects.toThrow("upstream error after prompt processing");

    const errUsageEvents = errTraceEvents.filter((e) => e.type === "usage");
    expect(errUsageEvents).toHaveLength(1);
    expect(errUsageEvents[0]).toMatchObject({
      type: "usage",
      inputTokens: 900,
      cacheWriteTokens: 900,
      costUsd: 0.003,
      model: "openai/gpt-5.4",
      phase: "prewarm:openai/gpt-5.4",
    });
  });

  it("supportsPrewarm returns false when promptCacheKeyMode is disabled or cacheRetention is none, and prewarm skips without calling streamFn", async () => {
    const workdir = makeTempDir("loupe-pi-prewarm-skip-");
    const streamFn = vi.fn();
    const harness = piHarness({ streamFn });
    const whipConfig: WhipConfig = {
      ...sampleWhipConfig,
      providers: [
        {
          name: "customgw",
          baseUrl: "https://gateway.example.test/v1",
          apiKeyEnv: "CUSTOMGW_API_KEY",
          models: ["nocache-model"],
          compat: { promptCacheKeyMode: "disabled" },
        },
        {
          name: "anthropicgw",
          baseUrl: "https://anthropic-gw.example.test/v1",
          apiKeyEnv: "CUSTOMGW_API_KEY",
          models: ["claude-via-gw"],
          compat: {
            promptCacheKeyMode: "disabled",
            cacheControlFormat: "anthropic",
          },
        },
        {
          name: "affinitygw",
          baseUrl: "https://affinity-gw.example.test/v1",
          apiKeyEnv: "CUSTOMGW_API_KEY",
          models: ["vllm-affinity"],
          compat: {
            promptCacheKeyMode: "disabled",
            sendSessionAffinityHeaders: true,
          },
        },
        {
          name: "defaultgw",
          baseUrl: "https://default-gw.example.test/v1",
          apiKeyEnv: "CUSTOMGW_API_KEY",
          models: ["vllm-default"],
        },
      ],
    };

    expect(
      harness.supportsPrewarm?.({
        model: "customgw/nocache-model",
        env: { CUSTOMGW_API_KEY: "sk-custom-test-key-1234567890" },
        whipConfig,
        cacheRetention: "short",
      }),
    ).toBe(false);
    // Gateways using Anthropic cache_control breakpoints or session affinity headers still support prewarm even when promptCacheKeyMode is disabled.
    expect(
      harness.supportsPrewarm?.({
        model: "anthropicgw/claude-via-gw",
        env: { CUSTOMGW_API_KEY: "sk-custom-test-key-1234567890" },
        whipConfig,
        cacheRetention: "short",
      }),
    ).toBe(true);
    expect(
      harness.supportsPrewarm?.({
        model: "affinitygw/vllm-affinity",
        env: { CUSTOMGW_API_KEY: "sk-custom-test-key-1234567890" },
        whipConfig,
        cacheRetention: "short",
      }),
    ).toBe(true);
    expect(
      harness.supportsPrewarm?.({
        model: "openai/gpt-5.4",
        env: { OPENAI_API_KEY: "sk-test-key-1234567890" },
        cacheRetention: "none",
      }),
    ).toBe(false);
    expect(
      harness.supportsPrewarm?.({
        model: "openai/gpt-5.4",
        env: { OPENAI_API_KEY: "sk-test-key-1234567890" },
        cacheRetention: "short",
      }),
    ).toBe(true);

    const res = await harness.prewarm?.({
      systemPrompt: "SYS",
      sharedUserPrefix: "PREFIX",
      model: "customgw/nocache-model",
      agentic: false,
      workdir,
      env: { CUSTOMGW_API_KEY: "sk-custom-test-key-1234567890" },
      whipConfig,
      cacheRetention: "short",
      logger: makeLogger(),
    });
    expect(res).toEqual({
      skipped: true,
      reason: "prompt-cache-key-disabled",
    });
    expect(streamFn).not.toHaveBeenCalled();

    // Direct prewarm without cacheKey on a custom provider whose compat does
    // not disable promptCacheKeyMode still warms instead of synthesizing disabled.
    streamFn.mockImplementationOnce((model) => {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        const msg = makeAssistantMessage(
          model,
          [{ type: "text", text: "ok" }],
          "stop",
        );
        stream.push({ type: "done", reason: "stop", message: msg });
        stream.end();
      });
      return stream;
    });
    const directRes = await harness.prewarm?.({
      systemPrompt: "SYS",
      sharedUserPrefix: "PREFIX",
      model: "defaultgw/vllm-default",
      agentic: false,
      workdir,
      env: { CUSTOMGW_API_KEY: "sk-custom-test-key-1234567890" },
      whipConfig,
      cacheRetention: "short",
      logger: makeLogger(),
    });
    expect(directRes?.skipped).not.toBe(true);
    expect(streamFn).toHaveBeenCalledTimes(1);
  });

  it("skips prewarm for unkeyed models (Google Gemini, OpenRouter Gemini, custom auto-only without cacheControlFormat) while warming keyed/explicit models", async () => {
    const workdir = makeTempDir("loupe-pi-prewarm-unkeyed-");
    const streamFn = vi.fn();
    const harness = piHarness({ streamFn });
    const whipConfig: WhipConfig = {
      ...sampleWhipConfig,
      providers: [
        {
          name: "autogw",
          baseUrl: "https://auto-gw.example.test/v1",
          apiKeyEnv: "CUSTOMGW_API_KEY",
          models: ["unkeyed-auto"],
          compat: { promptCacheKeyMode: "auto" },
        },
        {
          name: "keyedgw",
          baseUrl: "https://keyed-gw.example.test/v1",
          apiKeyEnv: "CUSTOMGW_API_KEY",
          models: ["gpt-6.3-astra"],
          compat: { promptCacheKeyMode: "enabled" },
        },
      ],
    };

    expect(
      harness.supportsPrewarm?.({
        model: "google/gemini-2.5-pro",
        env: { GEMINI_API_KEY: "gmk-test-key-1234567890" },
        cacheRetention: "short",
      }),
    ).toBe(false);
    expect(
      harness.supportsPrewarm?.({
        model: "openrouter/google/gemini-2.5-pro",
        env: { OPENROUTER_API_KEY: "sk-or-test-key-1234567890" },
        cacheRetention: "short",
      }),
    ).toBe(false);
    expect(
      harness.supportsPrewarm?.({
        model: "autogw/unkeyed-auto",
        env: { CUSTOMGW_API_KEY: "sk-custom-test-key-1234567890" },
        whipConfig,
        cacheRetention: "short",
      }),
    ).toBe(false);
    expect(
      harness.supportsPrewarm?.({
        model: "keyedgw/gpt-6.3-astra",
        env: { CUSTOMGW_API_KEY: "sk-custom-test-key-1234567890" },
        whipConfig,
        cacheRetention: "short",
      }),
    ).toBe(true);
    expect(
      harness.supportsPrewarm?.({
        model: "openrouter/anthropic/claude-opus-4-6",
        env: { OPENROUTER_API_KEY: "sk-or-test-key-1234567890" },
        cacheRetention: "short",
      }),
    ).toBe(true);

    const skippedRes = await harness.prewarm?.({
      systemPrompt: "SYS",
      sharedUserPrefix: "PREFIX",
      model: "google/gemini-2.5-pro",
      agentic: false,
      workdir,
      env: { GEMINI_API_KEY: "gmk-test-key-1234567890" },
      cacheRetention: "short",
      logger: makeLogger(),
    });
    expect(skippedRes).toEqual({
      skipped: true,
      reason: "unkeyed-prompt-cache",
    });
    expect(streamFn).not.toHaveBeenCalled();
  });
});

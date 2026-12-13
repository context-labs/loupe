import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  MAX_PROMPT_CACHE_KEY_LENGTH,
  buildClaudeArgs,
  buildCodexArgs,
  buildWhipArgs,
  materializeWhipHome,
  normalizePromptCacheKey,
  resolveWhipModelForCli,
  resolveWhipTargetForCli,
  shouldRetryWithoutCacheKey,
  shouldRetryWithoutSystemFile,
  whipApiKeyEnvs,
  whipProviderModels,
  type WhipConfig,
} from "../src/index";

const base: WhipConfig = {
  provider: {
    name: "inference-net",
    baseUrl: "https://api.inference.net/v1",
    apiKeyEnv: "INFERENCE_API_KEY",
    label: "Inference.net",
  },
  models: ["moonshotai/kimi-k3.1-pro", "glm-5.3-flash", "gpt-5.6-luna"],
  defaultModel: "moonshotai/kimi-k3.1-pro",
};

function writtenConfig(
  cfg: WhipConfig,
  reasoning?: "low" | "medium" | "high",
): {
  env: Record<string, string>;
  config: Record<string, unknown>;
} {
  const env = materializeWhipHome(cfg, reasoning);
  const config = JSON.parse(
    readFileSync(join(env["WHIP_HOME"]!, "config.json"), "utf8"),
  ) as Record<string, unknown>;
  return { env, config };
}

describe("materializeWhipHome", () => {
  it("writes a WHIP_HOME config with the provider and full model panel", () => {
    const { env, config } = writtenConfig(base);
    expect(env["WHIP_HOME"]).toBeTruthy();
    expect(config["defaultModel"]).toBe("moonshotai/kimi-k3.1-pro");
    expect(config["defaultProvider"]).toBe("inference-net");
    expect(config["providers"]).toEqual({
      "inference-net": {
        name: "Inference.net",
        baseUrl: "https://api.inference.net/v1",
        api: "openai-completions",
        apiKeyEnv: "INFERENCE_API_KEY",
      },
    });
    expect(Object.keys(config["models"] as object)).toEqual([
      "moonshotai/kimi-k3.1-pro",
      "glm-5.3-flash",
      "gpt-5.6-luna",
    ]);
    expect(
      (config["models"] as Record<string, unknown>)["gpt-5.6-luna"],
    ).toEqual({ providers: ["inference-net"] });
  });

  it("defaults defaultModel to the first model and label to the provider key", () => {
    const { config } = writtenConfig({
      provider: {
        name: "inference-net",
        baseUrl: "https://api.inference.net/v1",
        apiKeyEnv: "INFERENCE_API_KEY",
      },
      models: ["glm-5.3-flash", "moonshotai/kimi-k3.1-pro"],
    });
    expect(config["defaultModel"]).toBe("glm-5.3-flash");
    expect(
      (config["providers"] as Record<string, { name: string }>)["inference-net"]
        ?.name,
    ).toBe("inference-net");
  });

  it("pins defaultEffort only when a reasoning effort is given", () => {
    expect(writtenConfig(base).config).not.toHaveProperty("defaultEffort");
    expect(writtenConfig(base, "medium").config["defaultEffort"]).toBe(
      "medium",
    );
  });

  it("never lets apiKeyEnv overwrite the throwaway WHIP_HOME", () => {
    const prevWhipHome = process.env["WHIP_HOME"];
    process.env["WHIP_HOME"] = "/should/never/override/whip-home";
    try {
      const env = materializeWhipHome({
        ...base,
        provider: {
          ...base.provider,
          apiKeyEnv: "WHIP_HOME",
        },
      });
      expect(env["WHIP_HOME"]).toBeTruthy();
      expect(env["WHIP_HOME"]).not.toBe("/should/never/override/whip-home");
    } finally {
      if (prevWhipHome === undefined) delete process.env["WHIP_HOME"];
      else process.env["WHIP_HOME"] = prevWhipHome;
    }
  });
});

describe("native reasoning flags", () => {
  it("claude gets --effort, codex gets model_reasoning_effort, neither when unset", () => {
    expect(buildClaudeArgs({ systemPrompt: "s", reasoning: "high" })).toContain(
      "--effort",
    );
    expect(buildClaudeArgs({ systemPrompt: "s" })).not.toContain("--effort");
    expect(buildCodexArgs({ reasoning: "low" })).toEqual([
      "exec",
      "-c",
      "model_reasoning_effort=low",
      "-",
    ]);
    expect(buildCodexArgs({})).toEqual(["exec", "-"]);
  });
});

describe("shouldRetryWithoutCacheKey", () => {
  it("retries when the provider rejected prompt_cache_key as unrecognized", () => {
    // The shape from issue #37: a 400 wrapped in whip's "whip error:" prefix.
    const err = `whip error: "400 Bad Request: {"error":{"message":"Unrecognized request argument supplied: prompt_cache_key"}}"`;
    expect(shouldRetryWithoutCacheKey(err, "loupe/acme/app/code")).toBe(true);
  });

  it("retries when an older whip predates the -cache-key flag", () => {
    expect(
      shouldRetryWithoutCacheKey(
        "flag provided but not defined: -cache-key",
        "loupe/acme/app/code",
      ),
    ).toBe(true);
  });

  it("matches prompt_cache_key case-insensitively", () => {
    expect(shouldRetryWithoutCacheKey("PROMPT_CACHE_KEY bad", "k")).toBe(true);
  });

  it("does not retry an unrelated failure (a plain crash or a quota 400)", () => {
    expect(
      shouldRetryWithoutCacheKey("whip exited 1: boom", "loupe/acme/app/code"),
    ).toBe(false);
  });

  it("never retries when no cache key was sent (promptCache:false opt-out)", () => {
    // This is what guarantees the self-heal never fires for an opted-out
    // reviewer and never double-retries.
    expect(
      shouldRetryWithoutCacheKey("prompt_cache_key rejected", undefined),
    ).toBe(false);
  });
});

describe("buildWhipArgs", () => {
  it("passes -system-file when given a path, avoiding argv length limits", () => {
    expect(
      buildWhipArgs({
        maxTurns: "20",
        systemFile: "/tmp/loupe-whip-abc/system-prompt.txt",
        model: "glm-5.3-flash",
        cacheKey: "loupe/acme/app/code",
      }),
    ).toEqual([
      "run",
      "--format",
      "json",
      "-quiet",
      "-no-session",
      "-max-turns",
      "20",
      "-system-file",
      "/tmp/loupe-whip-abc/system-prompt.txt",
      "-m",
      "glm-5.3-flash",
      "-cache-key",
      "loupe/acme/app/code",
    ]);
  });

  it("falls back to -system when systemFile is omitted", () => {
    expect(
      buildWhipArgs({
        maxTurns: "10",
        systemPrompt: "Review carefully.",
      }),
    ).toEqual([
      "run",
      "--format",
      "json",
      "-quiet",
      "-no-session",
      "-max-turns",
      "10",
      "-system",
      "Review carefully.",
    ]);
  });
});

describe("shouldRetryWithoutSystemFile", () => {
  it("retries when an older whip binary rejects -system-file", () => {
    expect(
      shouldRetryWithoutSystemFile(
        "whip exited 2: flag provided but not defined: -system-file",
        true,
      ),
    ).toBe(true);
  });

  it("does not retry when -system-file was not used or the error is unrelated", () => {
    expect(
      shouldRetryWithoutSystemFile(
        "flag provided but not defined: -system-file",
        false,
      ),
    ).toBe(false);
    expect(shouldRetryWithoutSystemFile("whip exited 1: boom", true)).toBe(
      false,
    );
  });
});

describe("buildClaudeArgs and buildCodexArgs readOnly mode", () => {
  it("defaults claude to plan mode and switches to acceptEdits when readOnly is false", () => {
    const roArgs = buildClaudeArgs({ systemPrompt: "review" });
    expect(roArgs).toContain("plan");
    expect(roArgs).not.toContain("acceptEdits");

    const rwArgs = buildClaudeArgs({
      systemPrompt: "fix",
      readOnly: false,
      model: "claude-sonnet",
      reasoning: "high",
    });
    expect(rwArgs).toContain("acceptEdits");
    expect(rwArgs).not.toContain("plan");
    expect(rwArgs).toContain("--model");
    expect(rwArgs).toContain("--effort");
  });

  it("keeps codex read-only by default and passes -s workspace-write when readOnly is false", () => {
    const roArgs = buildCodexArgs({ model: "gpt-6.2-sol" });
    expect(roArgs).not.toContain("-s");
    expect(roArgs).not.toContain("workspace-write");

    const rwArgs = buildCodexArgs({
      model: "gpt-6.2-sol",
      reasoning: "high",
      readOnly: false,
    });
    expect(rwArgs).toEqual([
      "exec",
      "-s",
      "workspace-write",
      "--model",
      "gpt-6.2-sol",
      "-c",
      "model_reasoning_effort=high",
      "-",
    ]);
  });
});

describe("multi-provider whip config", () => {
  const multi: WhipConfig = {
    ...base,
    providers: [
      {
        name: "litellm",
        label: "LiteLLM",
        baseUrl: "https://lllm.inference.net/v1",
        apiKeyEnv: "LITELLM_API_KEY",
        models: ["gemini-4-neon"],
      },
    ],
  };

  it("materializes every provider and forwards every provider apiKeyEnv", () => {
    const prevInf = process.env["INFERENCE_API_KEY"];
    const prevLite = process.env["LITELLM_API_KEY"];
    process.env["INFERENCE_API_KEY"] = "inf-secret-123456";
    process.env["LITELLM_API_KEY"] = "litellm-secret-789012";
    try {
      const { env, config } = writtenConfig(multi);
      expect(env["INFERENCE_API_KEY"]).toBe("inf-secret-123456");
      expect(env["LITELLM_API_KEY"]).toBe("litellm-secret-789012");
      expect(whipApiKeyEnvs(multi)).toEqual([
        "INFERENCE_API_KEY",
        "LITELLM_API_KEY",
      ]);
      expect(config["providers"]).toEqual({
        "inference-net": {
          name: "Inference.net",
          baseUrl: "https://api.inference.net/v1",
          api: "openai-completions",
          apiKeyEnv: "INFERENCE_API_KEY",
        },
        litellm: {
          name: "LiteLLM",
          baseUrl: "https://lllm.inference.net/v1",
          api: "openai-completions",
          apiKeyEnv: "LITELLM_API_KEY",
        },
      });
      expect(config["models"]).toEqual({
        "moonshotai/kimi-k3.1-pro": { providers: ["inference-net"] },
        "glm-5.3-flash": { providers: ["inference-net"] },
        "gpt-5.6-luna": { providers: ["inference-net"] },
        "gemini-4-neon": { providers: ["litellm"] },
      });
    } finally {
      if (prevInf === undefined) delete process.env["INFERENCE_API_KEY"];
      else process.env["INFERENCE_API_KEY"] = prevInf;
      if (prevLite === undefined) delete process.env["LITELLM_API_KEY"];
      else process.env["LITELLM_API_KEY"] = prevLite;
    }
  });

  it("resolves explicit provider prefix and secondary-provider plain models to -m + -p for whip CLI", () => {
    expect(resolveWhipModelForCli("litellm:gemini-4-neon", multi)).toBe(
      "gemini-4-neon",
    );
    expect(resolveWhipTargetForCli("litellm:gemini-4-neon", multi)).toEqual({
      model: "gemini-4-neon",
      provider: "litellm",
    });
    expect(resolveWhipTargetForCli("gemini-4-neon", multi)).toEqual({
      model: "gemini-4-neon",
      provider: "litellm",
    });
    expect(
      resolveWhipTargetForCli("inference-net:moonshotai/kimi-k3.1-pro", multi),
    ).toEqual({
      model: "moonshotai/kimi-k3.1-pro",
      provider: "inference-net",
    });
    expect(resolveWhipTargetForCli("moonshotai/kimi-k3.1-pro", multi)).toEqual({
      model: "moonshotai/kimi-k3.1-pro",
    });
    expect(resolveWhipTargetForCli("openai:gpt-5.4", multi)).toEqual({
      model: "openai:gpt-5.4",
    });
    expect(
      buildWhipArgs({
        maxTurns: "10",
        systemFile: "/tmp/sys.txt",
        model: "gemini-4-neon",
        provider: "litellm",
      }),
    ).toContain("-p");
  });

  it("merges primary provider.models with top-level models without dropping either", () => {
    const mergedCfg: WhipConfig = {
      ...base,
      provider: {
        ...base.provider,
        models: ["extra-primary-model"],
      },
    };
    expect(whipProviderModels(mergedCfg, mergedCfg.provider)).toEqual([
      "extra-primary-model",
      "moonshotai/kimi-k3.1-pro",
      "glm-5.3-flash",
      "gpt-5.6-luna",
    ]);
  });

  it("derives defaultProvider from secondary-provider defaultModel (plain or prefixed)", () => {
    const plainSecondary = writtenConfig({
      ...multi,
      defaultModel: "gemini-4-neon",
    });
    expect(plainSecondary.config["defaultModel"]).toBe("gemini-4-neon");
    expect(plainSecondary.config["defaultProvider"]).toBe("litellm");

    const prefixedSecondary = writtenConfig({
      ...multi,
      defaultModel: "litellm:gemini-4-neon",
    });
    expect(prefixedSecondary.config["defaultModel"]).toBe("gemini-4-neon");
    expect(prefixedSecondary.config["defaultProvider"]).toBe("litellm");
  });

  it("compacts prompt cache keys longer than 64 characters deterministically without shard collisions", () => {
    const shortKey = "loupe/acme/app/side-effects/verify/gpt-5.6-luna";
    expect(shortKey.length).toBeLessThanOrEqual(MAX_PROMPT_CACHE_KEY_LENGTH);
    expect(normalizePromptCacheKey(shortKey)).toBe(shortKey);

    const exact64 = "a".repeat(MAX_PROMPT_CACHE_KEY_LENGTH);
    expect(normalizePromptCacheKey(exact64)).toBe(exact64);

    const shard0 =
      "loupe/acme/monorepo/code/verify/minority/whip/gpt-5.6-luna:verify:0";
    const shard1 =
      "loupe/acme/monorepo/code/verify/minority/whip/gpt-5.6-luna:verify:1";
    expect(shard0.length).toBeGreaterThan(MAX_PROMPT_CACHE_KEY_LENGTH);
    const compacted0 = normalizePromptCacheKey(shard0);
    const compacted1 = normalizePromptCacheKey(shard1);
    expect(compacted0.length).toBe(MAX_PROMPT_CACHE_KEY_LENGTH);
    expect(compacted1.length).toBe(MAX_PROMPT_CACHE_KEY_LENGTH);
    expect(compacted0).toBe(normalizePromptCacheKey(shard0));
    expect(compacted0).not.toBe(compacted1);
    expect(compacted0.startsWith(shard0.slice(0, 47) + "-")).toBe(true);

    const args = buildWhipArgs({
      maxTurns: "10",
      systemFile: "/tmp/sys.txt",
      cacheKey: shard0,
    });
    const idx = args.indexOf("-cache-key");
    expect(idx).toBeGreaterThan(-1);
    expect(args[idx + 1]).toBe(compacted0);

    // Multi-byte / surrogate-pair Unicode characters must never produce lone
    // surrogates or exceed 64 UTF-8 bytes after compaction.
    const unicodeKey = `${"a".repeat(46)}😀${"b".repeat(20)}`;
    const compactedUnicode = normalizePromptCacheKey(unicodeKey);
    expect(compactedUnicode.isWellFormed()).toBe(true);
    expect(Buffer.byteLength(compactedUnicode, "utf8")).toBeLessThanOrEqual(
      MAX_PROMPT_CACHE_KEY_LENGTH,
    );
    expect(compactedUnicode.length).toBeLessThanOrEqual(
      MAX_PROMPT_CACHE_KEY_LENGTH,
    );
    expect(compactedUnicode.startsWith("a".repeat(46) + "-")).toBe(true);
  });
});

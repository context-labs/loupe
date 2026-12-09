import { spawnSync } from "node:child_process";
import {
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

import type { AgentToolResult, StreamFn } from "@earendil-works/pi-agent-core";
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
  PI_CREDENTIAL_KEYS,
  getHarness,
  piHarness,
  resolvePiModel,
  type HarnessContext,
  type HarnessTraceEvent,
  type WhipConfig,
} from "../src/index";
import { createPiAuthContext } from "../src/pi";
import { createPiTools, resolveJailedPath } from "../src/pi-tools";

const tempDirs: string[] = [];

function makeTempDir(prefix = "loupe-pi-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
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
  return {
    role: "assistant",
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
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

    await gitTool?.execute("lazy-fetch", {
      subcommand: "show",
      args: ["--patch", "HEAD"],
      paths: ["f.txt"],
    } as never);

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
      "text",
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

    expect(turns).toBe(2);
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
    const rateErr = await piHarness({ streamFn: rateLimitStreamFn })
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

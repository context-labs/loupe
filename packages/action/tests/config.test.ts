import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { asMaxComments, loadConfig, resolveEventContext } from "../src/config";

describe("asMaxComments env parsing", () => {
  it("parses a valid positive integer", () => {
    expect(asMaxComments("10")).toBe(10);
    expect(asMaxComments("1")).toBe(1);
  });

  it("undefined means the input was not set, deferring to the file/default", () => {
    expect(asMaxComments(undefined)).toBeUndefined();
  });

  it("rejects non-integer, zero, negative, and empty values", () => {
    for (const bad of ["0", "-2", "2.5", "abc", "  ", "3,000"]) {
      expect(() => asMaxComments(bad)).toThrow(/Invalid max-comments/);
    }
  });
});

describe("resolveEventContext (workflow_dispatch chat runner)", () => {
  it("applies LOUPE_EVENT_NAME and LOUPE_EVENT_PATH only when triggered by workflow_dispatch", () => {
    expect(
      resolveEventContext({
        GITHUB_EVENT_NAME: "workflow_dispatch",
        GITHUB_EVENT_PATH: "/github/workflow/event.json",
        LOUPE_EVENT_NAME: "issue_comment",
        LOUPE_EVENT_PATH: "/runner/temp/loupe-chat-event.json",
      }),
    ).toEqual({
      eventName: "issue_comment",
      eventPath: "/runner/temp/loupe-chat-event.json",
    });

    expect(
      resolveEventContext({
        GITHUB_EVENT_NAME: "workflow_dispatch",
        GITHUB_EVENT_PATH: "/github/workflow/event.json",
        LOUPE_EVENT_NAME: "pull_request_review_comment",
        LOUPE_EVENT_PATH: "/runner/temp/loupe-chat-event.json",
      }),
    ).toEqual({
      eventName: "pull_request_review_comment",
      eventPath: "/runner/temp/loupe-chat-event.json",
    });
  });

  it("ignores LOUPE_EVENT_NAME/LOUPE_EVENT_PATH on pull_request_target and pull_request", () => {
    expect(
      resolveEventContext({
        GITHUB_EVENT_NAME: "pull_request_target",
        GITHUB_EVENT_PATH: "/github/workflow/event.json",
        LOUPE_EVENT_NAME: "issue_comment",
        LOUPE_EVENT_PATH: "/runner/temp/loupe-chat-event.json",
      }),
    ).toEqual({
      eventName: "pull_request_target",
      eventPath: "/github/workflow/event.json",
    });

    expect(
      resolveEventContext({
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_EVENT_PATH: "/github/workflow/event.json",
        LOUPE_EVENT_NAME: "issue_comment",
        LOUPE_EVENT_PATH: "/runner/temp/loupe-chat-event.json",
      }),
    ).toEqual({
      eventName: "pull_request",
      eventPath: "/github/workflow/event.json",
    });
  });

  it("ignores partial overrides on workflow_dispatch when either name or path is missing", () => {
    expect(
      resolveEventContext({
        GITHUB_EVENT_NAME: "workflow_dispatch",
        GITHUB_EVENT_PATH: "/github/workflow/event.json",
        LOUPE_EVENT_NAME: "issue_comment",
      }),
    ).toEqual({
      eventName: "workflow_dispatch",
      eventPath: "/github/workflow/event.json",
    });

    expect(
      resolveEventContext({
        GITHUB_EVENT_NAME: "workflow_dispatch",
        GITHUB_EVENT_PATH: "/github/workflow/event.json",
        LOUPE_EVENT_PATH: "/runner/temp/loupe-chat-event.json",
      }),
    ).toEqual({
      eventName: "workflow_dispatch",
      eventPath: "/github/workflow/event.json",
    });
  });
});

describe("loadConfig default model with whip provider", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("falls back to whip.defaultModel and whip.models[0] before the global default model", () => {
    const dir = mkdtempSync(join(tmpdir(), "loupe-config-whip-"));
    try {
      writeFileSync(
        join(dir, ".loupe.json"),
        JSON.stringify({
          harness: "pi",
          whip: {
            provider: {
              name: "custom-gw",
              baseUrl: "https://gw.example.com/v1",
              apiKeyEnv: "CUSTOM_API_KEY",
            },
            models: ["zai/glm-5.3"],
            defaultModel: "zai/glm-5.3",
          },
          reviewers: [{ name: "code" }],
        }),
        "utf8",
      );

      vi.stubEnv("GITHUB_TOKEN", "ghp_test");
      vi.stubEnv("GITHUB_REPOSITORY", "acme/app");
      vi.stubEnv("GITHUB_WORKSPACE", dir);
      vi.stubEnv("LOUPE_PR_NUMBER", "42");
      vi.stubEnv("LOUPE_CONFIG", ".loupe.json");
      vi.stubEnv("LOUPE_ALLOWED_PROVIDER_HOSTS", "gw.example.com");
      vi.stubEnv("LOUPE_MODEL", "");
      vi.stubEnv("LOUPE_HARNESS", "");

      const cfg = loadConfig();
      expect(cfg.harnessName).toBe("pi");
      expect(cfg.model).toBe("zai/glm-5.3");
      expect(cfg.verifyCommandGlobs).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses comma-separated LOUPE_VERIFY_COMMAND_GLOBS", () => {
    const dir = mkdtempSync(join(tmpdir(), "loupe-config-vcg-"));
    try {
      vi.stubEnv("GITHUB_TOKEN", "ghp_test");
      vi.stubEnv("GITHUB_REPOSITORY", "acme/app");
      vi.stubEnv("GITHUB_WORKSPACE", dir);
      vi.stubEnv("LOUPE_PR_NUMBER", "42");
      vi.stubEnv("LOUPE_VERIFY_COMMAND", "bun run typecheck");
      vi.stubEnv(
        "LOUPE_VERIFY_COMMAND_GLOBS",
        " **/*.ts , **/*.tsx , package.json ",
      );

      const cfg = loadConfig();
      expect(cfg.verifyCommand).toBe("bun run typecheck");
      expect(cfg.verifyCommandGlobs).toEqual([
        "**/*.ts",
        "**/*.tsx",
        "package.json",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("loads top-level verifyHarness and heterogeneous ensemble from .loupe.json and honors LOUPE_VERIFY_HARNESS override", () => {
    const dir = mkdtempSync(join(tmpdir(), "loupe-config-ens-"));
    try {
      writeFileSync(
        join(dir, ".loupe.json"),
        JSON.stringify({
          verifyHarness: "claude",
          ensemble: [
            "openai/gpt-5.4",
            {
              model: "anthropic/claude-opus-4-6",
              harness: "pi",
              reasoning: "high",
            },
          ],
          reviewers: [{ name: "code", prompt: "x" }],
        }),
      );
      vi.stubEnv("GITHUB_TOKEN", "ghp_test");
      vi.stubEnv("GITHUB_REPOSITORY", "acme/app");
      vi.stubEnv("GITHUB_WORKSPACE", dir);
      vi.stubEnv("LOUPE_PR_NUMBER", "42");
      vi.stubEnv("LOUPE_CONFIG", ".loupe.json");

      const fromFile = loadConfig();
      expect(fromFile.verifyHarnessName).toBe("claude");
      expect(fromFile.ensembleModels).toEqual([
        "openai/gpt-5.4",
        {
          model: "anthropic/claude-opus-4-6",
          harness: "pi",
          reasoning: "high",
        },
      ]);

      vi.stubEnv("LOUPE_VERIFY_HARNESS", "pi");
      vi.stubEnv("LOUPE_ENSEMBLE", "openai/gpt-5.4,google/gemini-2.5-pro");
      const fromEnv = loadConfig();
      expect(fromEnv.verifyHarnessName).toBe("pi");
      expect(fromEnv.ensembleModels).toEqual([
        "openai/gpt-5.4",
        "google/gemini-2.5-pro",
      ]);

      vi.stubEnv("LOUPE_VERIFY_HARNESS", "bogus");
      expect(() => loadConfig()).toThrow(/Invalid verify-harness/);

      vi.stubEnv("LOUPE_VERIFY_HARNESS", "pi");
      vi.stubEnv("LOUPE_ENSEMBLE", "openai/gpt-5.4");
      expect(() => loadConfig()).toThrow(/at least 2 models/i);

      vi.stubEnv("LOUPE_ENSEMBLE", "openai/gpt-5.4,OpenAI:GPT-5.4");
      expect(() => loadConfig()).toThrow(/duplicate canonical model/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

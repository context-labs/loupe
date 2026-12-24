import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { asMaxComments, loadConfig, resolveEventContext } from "../src/config";
import { resolveEnsembleAndVerifyHarnesses } from "../src/run";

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

describe("resolveEventContext (workflow_run / workflow_dispatch chat runner)", () => {
  it("applies LOUPE_EVENT_NAME and LOUPE_EVENT_PATH when triggered by workflow_run or workflow_dispatch", () => {
    for (const trigger of ["workflow_run", "workflow_dispatch"] as const) {
      expect(
        resolveEventContext({
          GITHUB_EVENT_NAME: trigger,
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
          GITHUB_EVENT_NAME: trigger,
          GITHUB_EVENT_PATH: "/github/workflow/event.json",
          LOUPE_EVENT_NAME: "pull_request_review_comment",
          LOUPE_EVENT_PATH: "/runner/temp/loupe-chat-event.json",
        }),
      ).toEqual({
        eventName: "pull_request_review_comment",
        eventPath: "/runner/temp/loupe-chat-event.json",
      });
    }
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

  it("ignores partial overrides on workflow_run and workflow_dispatch when either name or path is missing", () => {
    for (const trigger of ["workflow_run", "workflow_dispatch"] as const) {
      expect(
        resolveEventContext({
          GITHUB_EVENT_NAME: trigger,
          GITHUB_EVENT_PATH: "/github/workflow/event.json",
          LOUPE_EVENT_NAME: "issue_comment",
        }),
      ).toEqual({
        eventName: trigger,
        eventPath: "/github/workflow/event.json",
      });

      expect(
        resolveEventContext({
          GITHUB_EVENT_NAME: trigger,
          GITHUB_EVENT_PATH: "/github/workflow/event.json",
          LOUPE_EVENT_PATH: "/runner/temp/loupe-chat-event.json",
        }),
      ).toEqual({
        eventName: trigger,
        eventPath: "/github/workflow/event.json",
      });
    }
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

  it("lets .loupe.json verify:false and crossReviewerDedup:false win when env inputs are empty", () => {
    const dir = mkdtempSync(join(tmpdir(), "loupe-config-bool-"));
    try {
      writeFileSync(
        join(dir, ".loupe.json"),
        JSON.stringify({
          verify: false,
          crossReviewerDedup: false,
          reviewers: [{ name: "code", prompt: "x" }],
        }),
        "utf8",
      );
      vi.stubEnv("GITHUB_TOKEN", "ghp_test");
      vi.stubEnv("GITHUB_REPOSITORY", "acme/app");
      vi.stubEnv("GITHUB_WORKSPACE", dir);
      vi.stubEnv("LOUPE_PR_NUMBER", "42");
      vi.stubEnv("LOUPE_CONFIG", ".loupe.json");
      vi.stubEnv("LOUPE_VERIFY", "");
      vi.stubEnv("LOUPE_CROSS_REVIEWER_DEDUP", "");

      const fromFile = loadConfig();
      expect(fromFile.verify).toBe(false);
      expect(fromFile.crossReviewerDedup).toBe(false);

      vi.stubEnv("LOUPE_VERIFY", "true");
      vi.stubEnv("LOUPE_CROSS_REVIEWER_DEDUP", "true");
      const fromEnv = loadConfig();
      expect(fromEnv.verify).toBe(true);
      expect(fromEnv.crossReviewerDedup).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects invalid LOUPE_PROMPT_CACHE typos instead of silently disabling cache", () => {
    const dir = mkdtempSync(join(tmpdir(), "loupe-config-cache-"));
    try {
      vi.stubEnv("GITHUB_TOKEN", "ghp_test");
      vi.stubEnv("GITHUB_REPOSITORY", "acme/app");
      vi.stubEnv("GITHUB_WORKSPACE", dir);
      vi.stubEnv("LOUPE_PR_NUMBER", "42");
      vi.stubEnv("LOUPE_PROMPT_CACHE", "tru");

      expect(() => loadConfig()).toThrow();

      vi.stubEnv("LOUPE_PROMPT_CACHE", "false");
      expect(loadConfig().promptCache).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ignores issue_comment events on plain GitHub Issues without issue.pull_request", () => {
    const dir = mkdtempSync(join(tmpdir(), "loupe-config-issue-"));
    try {
      const plainIssueEvent = join(dir, "issue.json");
      writeFileSync(
        plainIssueEvent,
        JSON.stringify({ issue: { number: 99 } }),
        "utf8",
      );
      const prIssueEvent = join(dir, "pr-issue.json");
      writeFileSync(
        prIssueEvent,
        JSON.stringify({
          issue: {
            number: 101,
            pull_request: {
              url: "https://api.github.com/repos/acme/app/pulls/101",
            },
          },
        }),
        "utf8",
      );

      vi.stubEnv("GITHUB_TOKEN", "ghp_test");
      vi.stubEnv("GITHUB_REPOSITORY", "acme/app");
      vi.stubEnv("GITHUB_WORKSPACE", dir);
      vi.stubEnv("GITHUB_EVENT_NAME", "issue_comment");
      vi.stubEnv("GITHUB_EVENT_PATH", plainIssueEvent);

      expect(() => loadConfig()).toThrow(/Could not determine PR number/);

      vi.stubEnv("GITHUB_EVENT_PATH", prIssueEvent);
      expect(loadConfig().pullNumber).toBe(101);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves cacheRetention with env > file precedence and rejects invalid values", () => {
    const dir = mkdtempSync(join(tmpdir(), "loupe-config-ret-"));
    try {
      writeFileSync(
        join(dir, ".loupe.json"),
        JSON.stringify({
          cacheRetention: "long",
          reviewers: [{ name: "code", prompt: "x" }],
        }),
        "utf8",
      );
      vi.stubEnv("GITHUB_TOKEN", "ghp_test");
      vi.stubEnv("GITHUB_REPOSITORY", "acme/app");
      vi.stubEnv("GITHUB_WORKSPACE", dir);
      vi.stubEnv("LOUPE_PR_NUMBER", "42");
      vi.stubEnv("LOUPE_CONFIG", ".loupe.json");
      vi.stubEnv("LOUPE_CACHE_RETENTION", "");

      const fromFile = loadConfig();
      expect(fromFile.cacheRetention).toBe("long");
      expect(fromFile.cacheRetentionOverride).toBeUndefined();
      expect(fromFile.explicitInputs?.cacheRetention).toBeUndefined();

      vi.stubEnv("LOUPE_CACHE_RETENTION", "short");
      const fromEnv = loadConfig();
      expect(fromEnv.cacheRetention).toBe("short");
      expect(fromEnv.cacheRetentionOverride).toBe("short");
      expect(fromEnv.explicitInputs?.cacheRetention).toBe("short");

      vi.stubEnv("LOUPE_CACHE_RETENTION", "invalid");
      expect(() => loadConfig()).toThrow(/Invalid cache-retention/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("overrides per-leg ensemble cacheRetention when cacheRetentionOverride is explicitly set", async () => {
    const fakeHarness = { name: "pi", review: vi.fn() };
    const resolveOne = vi.fn().mockResolvedValue({
      harness: fakeHarness,
      harnessEnv: {},
    });
    const legs = [
      "openai/gpt-5.4",
      { model: "anthropic/claude-opus-4-6", cacheRetention: "long" as const },
    ];

    const withoutOverride = await resolveEnsembleAndVerifyHarnesses({
      defaultHarnessName: "pi",
      ensembleModels: legs,
      resolveOne,
    });
    expect(withoutOverride.ensembleModels).toEqual([
      "openai/gpt-5.4",
      { model: "anthropic/claude-opus-4-6", cacheRetention: "long" },
    ]);

    const withOverride = await resolveEnsembleAndVerifyHarnesses({
      defaultHarnessName: "pi",
      ensembleModels: legs,
      cacheRetentionOverride: "none",
      resolveOne,
    });
    expect(withOverride.ensembleModels).toEqual([
      { model: "openai/gpt-5.4", cacheRetention: "none" },
      { model: "anthropic/claude-opus-4-6", cacheRetention: "none" },
    ]);
  });

  it("exposes verify-command-globs, prompt-cache, and cache-retention inputs with job-level env fallbacks in action.yml", () => {
    const actionYml = readFileSync(
      join(__dirname, "..", "..", "..", "action.yml"),
      "utf8",
    );
    expect(actionYml).toContain("verify-command-globs:");
    expect(actionYml).toContain(
      "LOUPE_VERIFY_COMMAND_GLOBS: ${{ inputs.verify-command-globs || env.LOUPE_VERIFY_COMMAND_GLOBS }}",
    );
    expect(actionYml).toContain("prompt-cache:");
    expect(actionYml).toContain(
      "LOUPE_PROMPT_CACHE: ${{ inputs.prompt-cache || env.LOUPE_PROMPT_CACHE }}",
    );
    expect(actionYml).toContain("cache-retention:");
    expect(actionYml).toContain(
      "LOUPE_CACHE_RETENTION: ${{ inputs.cache-retention || env.LOUPE_CACHE_RETENTION }}",
    );
  });

  it("tracks explicitInputs.promptCache separately from .loupe.json top-level promptCache", () => {
    const dir = mkdtempSync(join(tmpdir(), "loupe-cfg-pc-override-"));
    try {
      const cfgPath = join(dir, ".loupe.json");
      writeFileSync(
        cfgPath,
        JSON.stringify({
          promptCache: false,
          reviewers: [{ name: "code", prompt: "x" }],
        }),
        "utf8",
      );
      vi.stubEnv("GITHUB_TOKEN", "ghp_test");
      vi.stubEnv("GITHUB_REPOSITORY", "acme/app");
      vi.stubEnv("GITHUB_WORKSPACE", dir);
      vi.stubEnv("LOUPE_PR_NUMBER", "42");
      vi.stubEnv("LOUPE_CONFIG", ".loupe.json");
      vi.stubEnv("LOUPE_PROMPT_CACHE", "");

      const fromFile = loadConfig();
      expect(fromFile.promptCache).toBe(false);
      expect(fromFile.explicitInputs?.promptCache).toBeUndefined();

      vi.stubEnv("LOUPE_PROMPT_CACHE", "false");
      const fromEnv = loadConfig();
      expect(fromEnv.promptCache).toBe(false);
      expect(fromEnv.explicitInputs?.promptCache).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("captures explicitInputs from LOUPE_* env vars and suppresses file.ensemble when LOUPE_MODEL is set without LOUPE_ENSEMBLE", () => {
    const dir = mkdtempSync(join(tmpdir(), "loupe-config-explicit-"));
    try {
      writeFileSync(
        join(dir, ".loupe.json"),
        JSON.stringify({
          harness: "whip",
          model: "file/model",
          ensemble: ["file/ens-1", "file/ens-2"],
          reasoning: "low",
          profile: "quiet",
          maxTurns: 4,
          maxComments: 3,
          priorComments: "keep",
          promptCache: false,
          reviewers: [{ name: "code", prompt: "x" }],
        }),
        "utf8",
      );
      vi.stubEnv("GITHUB_TOKEN", "ghp_test");
      vi.stubEnv("GITHUB_REPOSITORY", "acme/app");
      vi.stubEnv("GITHUB_WORKSPACE", dir);
      vi.stubEnv("LOUPE_PR_NUMBER", "42");
      vi.stubEnv("LOUPE_CONFIG", ".loupe.json");
      vi.stubEnv("LOUPE_MODEL", "");
      vi.stubEnv("LOUPE_ENSEMBLE", "");
      vi.stubEnv("LOUPE_HARNESS", "");

      const fromFile = loadConfig();
      expect(fromFile.ensembleModels).toEqual(["file/ens-1", "file/ens-2"]);
      expect(fromFile.explicitInputs).toEqual({});

      vi.stubEnv("LOUPE_MODEL", "override/single-model");
      vi.stubEnv("LOUPE_HARNESS", "pi");
      vi.stubEnv("LOUPE_DIR", "packages/a,packages/b");
      vi.stubEnv("LOUPE_REASONING", "high");
      vi.stubEnv("LOUPE_VERIFY_HARNESS", "claude");
      vi.stubEnv("LOUPE_VERIFY_MODEL", "override/verifier");
      vi.stubEnv("LOUPE_VERIFY_REASONING", "medium");
      vi.stubEnv("LOUPE_PROFILE", "assertive");
      vi.stubEnv("LOUPE_MAX_TURNS", "15");
      vi.stubEnv("LOUPE_MAX_COMMENTS", "8");
      vi.stubEnv("LOUPE_PRIOR_COMMENTS", "delete");
      vi.stubEnv("LOUPE_PROMPT_CACHE", "true");

      const withModelOnly = loadConfig();
      expect(withModelOnly.model).toBe("override/single-model");
      expect(withModelOnly.ensembleModels).toEqual([]);
      expect(withModelOnly.explicitInputs).toEqual({
        harnessName: "pi",
        dirs: ["packages/a", "packages/b"],
        model: "override/single-model",
        reasoning: "high",
        verifyHarnessName: "claude",
        verifyModel: "override/verifier",
        verifyReasoning: "medium",
        profile: "assertive",
        maxTurns: 15,
        maxComments: 8,
        priorComments: "delete",
        promptCache: true,
      });

      vi.stubEnv("LOUPE_ENSEMBLE", "override/e1,override/e2");
      const withBoth = loadConfig();
      expect(withBoth.ensembleModels).toEqual(["override/e1", "override/e2"]);
      expect(withBoth.explicitInputs?.ensembleModels).toEqual([
        "override/e1",
        "override/e2",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("loads incremental.patchIdSkip from .loupe.json and lets LOUPE_PATCH_ID_SKIP override it", () => {
    const dir = mkdtempSync(join(tmpdir(), "loupe-config-patchid-"));
    try {
      writeFileSync(
        join(dir, ".loupe.json"),
        JSON.stringify({
          incremental: { patchIdSkip: "on" },
          reviewers: [{ name: "code" }],
        }),
        "utf8",
      );
      vi.stubEnv("GITHUB_TOKEN", "ghp_test");
      vi.stubEnv("GITHUB_REPOSITORY", "acme/app");
      vi.stubEnv("GITHUB_WORKSPACE", dir);
      vi.stubEnv("LOUPE_PR_NUMBER", "42");
      vi.stubEnv("LOUPE_CONFIG", ".loupe.json");

      const fromFile = loadConfig();
      expect(fromFile.incremental).toEqual({ patchIdSkip: "on" });
      expect(fromFile.explicitInputs?.incremental).toBeUndefined();

      // Action input overrides .loupe.json when env kill switch is unset.
      vi.stubEnv("LOUPE_PATCH_ID_SKIP_INPUT", "shadow");
      const fromInput = loadConfig();
      expect(fromInput.incremental).toEqual({ patchIdSkip: "shadow" });
      expect(fromInput.explicitInputs?.incremental).toEqual({
        patchIdSkip: "shadow",
      });

      // Emergency kill switch LOUPE_PATCH_ID_SKIP=off ALWAYS overrides explicit Action input!
      vi.stubEnv("LOUPE_PATCH_ID_SKIP_INPUT", "on");
      vi.stubEnv("LOUPE_PATCH_ID_SKIP", "off");
      const killSwitched = loadConfig();
      expect(killSwitched.incremental).toEqual({ patchIdSkip: "off" });
      expect(killSwitched.explicitInputs?.incremental).toEqual({
        patchIdSkip: "off",
      });

      vi.stubEnv("LOUPE_PATCH_ID_SKIP", "bogus");
      expect(() => loadConfig()).toThrow(/Invalid patch-id-skip/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exposes comment-scope in action.yml, applies LOUPE_COMMENT_SCOPE > file.commentScope > undefined precedence, and validates slug rules", () => {
    const actionYml = readFileSync(
      join(__dirname, "..", "..", "..", "action.yml"),
      "utf8",
    );
    expect(actionYml).toContain("comment-scope:");
    expect(actionYml).toContain(
      "LOUPE_COMMENT_SCOPE: ${{ inputs.comment-scope || env.LOUPE_COMMENT_SCOPE }}",
    );

    const dir = mkdtempSync(join(tmpdir(), "loupe-cfg-scope-"));
    try {
      const cfgPath = join(dir, ".loupe.json");
      vi.stubEnv("GITHUB_TOKEN", "ghp_test");
      vi.stubEnv("GITHUB_REPOSITORY", "acme/app");
      vi.stubEnv("GITHUB_WORKSPACE", dir);
      vi.stubEnv("LOUPE_PR_NUMBER", "42");
      vi.stubEnv("LOUPE_CONFIG", ".loupe.json");
      vi.stubEnv("LOUPE_COMMENT_SCOPE", "");

      // Default undefined when neither env nor file sets commentScope.
      writeFileSync(
        cfgPath,
        JSON.stringify({ reviewers: [{ name: "code", prompt: "x" }] }),
        "utf8",
      );
      expect(loadConfig().commentScope).toBeUndefined();

      // File commentScope applies when env is empty.
      writeFileSync(
        cfgPath,
        JSON.stringify({
          commentScope: "subrepo_api.v1-main",
          reviewers: [{ name: "code", prompt: "x" }],
        }),
        "utf8",
      );
      expect(loadConfig().commentScope).toBe("subrepo_api.v1-main");

      // LOUPE_COMMENT_SCOPE overrides file.commentScope.
      vi.stubEnv("LOUPE_COMMENT_SCOPE", "frontend-web");
      expect(loadConfig().commentScope).toBe("frontend-web");

      // Reject invalid characters and reserved marker words in env.
      vi.stubEnv("LOUPE_COMMENT_SCOPE", "bad/scope");
      expect(() => loadConfig()).toThrow(/Invalid commentScope/);
      vi.stubEnv("LOUPE_COMMENT_SCOPE", "combined");
      expect(() => loadConfig()).toThrow(/Invalid commentScope/);
      vi.stubEnv("LOUPE_COMMENT_SCOPE", "stale");
      expect(() => loadConfig()).toThrow(/Invalid commentScope/);

      // Reject invalid characters and reserved marker words in .loupe.json.
      vi.stubEnv("LOUPE_COMMENT_SCOPE", "");
      writeFileSync(
        cfgPath,
        JSON.stringify({
          commentScope: "has space",
          reviewers: [{ name: "code", prompt: "x" }],
        }),
        "utf8",
      );
      expect(() => loadConfig()).toThrow();

      writeFileSync(
        cfgPath,
        JSON.stringify({
          commentScope: "combined",
          reviewers: [{ name: "code", prompt: "x" }],
        }),
        "utf8",
      );
      expect(() => loadConfig()).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses LOUPE_PROMPT_LAYOUT and LOUPE_PREWARM_PREFIX with env -> file precedence", () => {
    const dir = mkdtempSync(join(tmpdir(), "loupe-cfg-layout-"));
    try {
      const cfgPath = join(dir, ".loupe.json");
      writeFileSync(
        cfgPath,
        JSON.stringify({
          promptLayout: "shared-prefix",
          prewarmPrefix: false,
          reviewers: [{ name: "code", prompt: "x" }],
        }),
      );
      vi.stubEnv("GITHUB_TOKEN", "tok");
      vi.stubEnv("GITHUB_REPOSITORY", "acme/app");
      vi.stubEnv("GITHUB_WORKSPACE", dir);
      vi.stubEnv("LOUPE_PR_NUMBER", "7");
      vi.stubEnv("LOUPE_CONFIG", ".loupe.json");

      const fromFile = loadConfig();
      expect(fromFile.promptLayout).toBe("shared-prefix");
      expect(fromFile.prewarmPrefix).toBe(false);
      expect(fromFile.explicitInputs?.promptLayout).toBeUndefined();
      expect(fromFile.explicitInputs?.prewarmPrefix).toBeUndefined();

      vi.stubEnv("LOUPE_PROMPT_LAYOUT", "legacy");
      vi.stubEnv("LOUPE_PREWARM_PREFIX", "true");
      const fromEnv = loadConfig();
      expect(fromEnv.promptLayout).toBe("legacy");
      expect(fromEnv.prewarmPrefix).toBe(true);
      expect(fromEnv.explicitInputs?.promptLayout).toBe("legacy");
      expect(fromEnv.explicitInputs?.prewarmPrefix).toBe(true);

      vi.stubEnv("LOUPE_PROMPT_LAYOUT", "invalid-mode");
      expect(() => loadConfig()).toThrow(/Invalid prompt-layout/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses LOUPE_VERIFY_MAX_TURNS and LOUPE_COMPACTION_MAX_TOKENS with env -> file precedence and positive integer validation", () => {
    const dir = mkdtempSync(join(tmpdir(), "loupe-cfg-compact-verify-"));
    try {
      const cfgPath = join(dir, ".loupe.json");
      writeFileSync(
        cfgPath,
        JSON.stringify({
          verifyMaxTurns: 8,
          compactionMaxTokens: 128_000,
          reviewers: [{ name: "code", prompt: "x" }],
        }),
      );
      vi.stubEnv("GITHUB_TOKEN", "tok");
      vi.stubEnv("GITHUB_REPOSITORY", "acme/app");
      vi.stubEnv("GITHUB_WORKSPACE", dir);
      vi.stubEnv("LOUPE_PR_NUMBER", "7");
      vi.stubEnv("LOUPE_CONFIG", ".loupe.json");

      const fromFile = loadConfig();
      expect(fromFile.verifyMaxTurns).toBe(8);
      expect(fromFile.compactionMaxTokens).toBe(128_000);
      expect(fromFile.explicitInputs?.verifyMaxTurns).toBeUndefined();
      expect(fromFile.explicitInputs?.compactionMaxTokens).toBeUndefined();

      vi.stubEnv("LOUPE_VERIFY_MAX_TURNS", "12");
      vi.stubEnv("LOUPE_COMPACTION_MAX_TOKENS", "160000");
      const fromEnv = loadConfig();
      expect(fromEnv.verifyMaxTurns).toBe(12);
      expect(fromEnv.compactionMaxTokens).toBe(160_000);
      expect(fromEnv.explicitInputs?.verifyMaxTurns).toBe(12);
      expect(fromEnv.explicitInputs?.compactionMaxTokens).toBe(160_000);

      vi.stubEnv("LOUPE_VERIFY_MAX_TURNS", "0");
      expect(() => loadConfig()).toThrow(/Invalid verify-max-turns/);

      vi.stubEnv("LOUPE_VERIFY_MAX_TURNS", "12");
      vi.stubEnv("LOUPE_COMPACTION_MAX_TOKENS", "-5");
      expect(() => loadConfig()).toThrow(/Invalid compaction-max-tokens/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses LOUPE_VERIFY_ROUTING, LOUPE_SKIP_UNANIMOUS_VERIFY_FOR_NON_BLOCKERS, LOUPE_REPAIR_MODEL, and LOUPE_PREWARM_WAIT_TIMEOUT_MS with env -> file precedence", () => {
    const dir = mkdtempSync(join(tmpdir(), "loupe-cfg-wave2-"));
    try {
      const cfgPath = join(dir, ".loupe.json");
      writeFileSync(
        cfgPath,
        JSON.stringify({
          verifyRouting: "cross-family-non-blockers",
          skipUnanimousVerifyForNonBlockers: true,
          repairModel: "litellm:gemini-2.5-flash",
          prewarmWaitTimeoutMs: 20_000,
          reviewers: [{ name: "code", prompt: "x" }],
        }),
      );
      vi.stubEnv("GITHUB_TOKEN", "tok");
      vi.stubEnv("GITHUB_REPOSITORY", "acme/app");
      vi.stubEnv("GITHUB_WORKSPACE", dir);
      vi.stubEnv("LOUPE_PR_NUMBER", "7");
      vi.stubEnv("LOUPE_CONFIG", ".loupe.json");

      const fromFile = loadConfig();
      expect(fromFile.verifyRouting).toBe("cross-family-non-blockers");
      expect(fromFile.skipUnanimousVerifyForNonBlockers).toBe(true);
      expect(fromFile.repairModel).toBe("litellm:gemini-2.5-flash");
      expect(fromFile.prewarmWaitTimeoutMs).toBe(20_000);
      expect(fromFile.explicitInputs?.verifyRouting).toBeUndefined();
      expect(
        fromFile.explicitInputs?.skipUnanimousVerifyForNonBlockers,
      ).toBeUndefined();
      expect(fromFile.explicitInputs?.repairModel).toBeUndefined();
      expect(fromFile.explicitInputs?.prewarmWaitTimeoutMs).toBeUndefined();

      vi.stubEnv("LOUPE_VERIFY_ROUTING", "default");
      vi.stubEnv("LOUPE_SKIP_UNANIMOUS_VERIFY_FOR_NON_BLOCKERS", "false");
      vi.stubEnv("LOUPE_REPAIR_MODEL", "openai/gpt-5.4-mini");
      vi.stubEnv("LOUPE_PREWARM_WAIT_TIMEOUT_MS", "12000");
      const fromEnv = loadConfig();
      expect(fromEnv.verifyRouting).toBe("default");
      expect(fromEnv.skipUnanimousVerifyForNonBlockers).toBe(false);
      expect(fromEnv.repairModel).toBe("openai/gpt-5.4-mini");
      expect(fromEnv.prewarmWaitTimeoutMs).toBe(12_000);
      expect(fromEnv.explicitInputs?.verifyRouting).toBe("default");
      expect(fromEnv.explicitInputs?.skipUnanimousVerifyForNonBlockers).toBe(
        false,
      );
      expect(fromEnv.explicitInputs?.repairModel).toBe("openai/gpt-5.4-mini");
      expect(fromEnv.explicitInputs?.prewarmWaitTimeoutMs).toBe(12_000);

      vi.stubEnv("LOUPE_VERIFY_ROUTING", "bad-mode");
      expect(() => loadConfig()).toThrow(/Invalid verify-routing/);

      vi.stubEnv("LOUPE_VERIFY_ROUTING", "default");
      vi.stubEnv("LOUPE_PREWARM_WAIT_TIMEOUT_MS", "0");
      expect(loadConfig().prewarmWaitTimeoutMs).toBe(0);

      vi.stubEnv("LOUPE_PREWARM_WAIT_TIMEOUT_MS", "-10");
      expect(() => loadConfig()).toThrow(/Invalid prewarm-wait-timeout-ms/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects arbitrary or unknown harness values in LOUPE_HARNESS", () => {
    vi.stubEnv("GITHUB_TOKEN", "tok");
    vi.stubEnv("GITHUB_REPOSITORY", "acme/app");
    vi.stubEnv("LOUPE_PR_NUMBER", "7");
    vi.stubEnv("LOUPE_HARNESS", "/bin/sh");
    expect(() => loadConfig()).toThrow(/Invalid harness "\/bin\/sh"/);
  });

  it("parses LOUPE_SERIALIZED_PR_LOCK and LOUPE_POLL_INTERVAL_SECONDS and uses exec bun in action.yml", () => {
    const actionYml = readFileSync(
      join(__dirname, "..", "..", "..", "action.yml"),
      "utf8",
    );
    expect(actionYml).toContain("serialized-pr-lock:");
    expect(actionYml).toContain(
      "LOUPE_SERIALIZED_PR_LOCK: ${{ inputs.serialized-pr-lock }}",
    );
    expect(actionYml).toContain("poll-interval-seconds:");
    expect(actionYml).toContain(
      "LOUPE_POLL_INTERVAL_SECONDS: ${{ inputs.poll-interval-seconds }}",
    );
    expect(actionYml).toContain("exec bun run packages/action/src/main.ts");

    const dir = mkdtempSync(join(tmpdir(), "loupe-cfg-superseded-"));
    try {
      vi.stubEnv("GITHUB_TOKEN", "ghp_test");
      vi.stubEnv("GITHUB_REPOSITORY", "acme/app");
      vi.stubEnv("GITHUB_WORKSPACE", dir);
      vi.stubEnv("LOUPE_PR_NUMBER", "42");
      vi.stubEnv("LOUPE_SERIALIZED_PR_LOCK", "");
      vi.stubEnv("LOUPE_POLL_INTERVAL_SECONDS", "");

      const defaults = loadConfig();
      expect(defaults.serializedPrLock).toBe(false);
      expect(defaults.pollIntervalSeconds).toBe(15);

      vi.stubEnv("LOUPE_SERIALIZED_PR_LOCK", "true");
      vi.stubEnv("LOUPE_POLL_INTERVAL_SECONDS", "0");
      const custom = loadConfig();
      expect(custom.serializedPrLock).toBe(true);
      expect(custom.pollIntervalSeconds).toBe(0);

      vi.stubEnv("LOUPE_POLL_INTERVAL_SECONDS", "-1");
      expect(() => loadConfig()).toThrow(/Invalid poll-interval-seconds/);

      vi.stubEnv("LOUPE_POLL_INTERVAL_SECONDS", "1.5");
      expect(() => loadConfig()).toThrow(/Invalid poll-interval-seconds/);

      vi.stubEnv("LOUPE_POLL_INTERVAL_SECONDS", "86401");
      expect(() => loadConfig()).toThrow(/Invalid poll-interval-seconds/);

      vi.stubEnv("LOUPE_POLL_INTERVAL_SECONDS", "3000000");
      expect(() => loadConfig()).toThrow(/Invalid poll-interval-seconds/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("defaults harnessName to pi when omitted, leaves verifyHarnessName unset to inherit pi, and still honors explicit whip opt-in", () => {
    const dir = mkdtempSync(join(tmpdir(), "loupe-config-default-pi-"));
    try {
      vi.stubEnv("GITHUB_TOKEN", "ghp_test");
      vi.stubEnv("GITHUB_REPOSITORY", "acme/app");
      vi.stubEnv("GITHUB_WORKSPACE", dir);
      vi.stubEnv("LOUPE_PR_NUMBER", "42");
      vi.stubEnv("LOUPE_HARNESS", "");
      vi.stubEnv("LOUPE_VERIFY_HARNESS", "");

      const defaults = loadConfig();
      expect(defaults.harnessName).toBe("pi");
      expect(defaults.verifyHarnessName).toBeUndefined();

      vi.stubEnv("LOUPE_HARNESS", "whip");
      const explicitWhipEnv = loadConfig();
      expect(explicitWhipEnv.harnessName).toBe("whip");

      writeFileSync(
        join(dir, ".loupe.json"),
        JSON.stringify({
          harness: "whip",
          reviewers: [{ name: "code", prompt: "x" }],
        }),
        "utf8",
      );
      vi.stubEnv("LOUPE_HARNESS", "");
      vi.stubEnv("LOUPE_CONFIG", ".loupe.json");
      const explicitWhipFile = loadConfig();
      expect(explicitWhipFile.harnessName).toBe("whip");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports canonical pi provider config block identically to whip and enforces provider host allow-list", () => {
    const dir = mkdtempSync(join(tmpdir(), "loupe-config-pi-block-"));
    try {
      writeFileSync(
        join(dir, ".loupe.json"),
        JSON.stringify({
          pi: {
            provider: {
              name: "custom-gw",
              baseUrl: "https://gw.example.com/v1",
              apiKeyEnv: "CUSTOM_API_KEY",
            },
            models: ["zai/glm-5.3", "zai/glm-5.3-flash"],
            defaultModel: "zai/glm-5.3-flash",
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
      vi.stubEnv("LOUPE_MODEL", "");
      vi.stubEnv("LOUPE_HARNESS", "");
      vi.stubEnv("LOUPE_ALLOWED_PROVIDER_HOSTS", "");

      expect(() => loadConfig()).toThrow(/LOUPE_ALLOWED_PROVIDER_HOSTS/);

      vi.stubEnv("LOUPE_ALLOWED_PROVIDER_HOSTS", "gw.example.com");
      const cfg = loadConfig();
      expect(cfg.harnessName).toBe("pi");
      expect(cfg.model).toBe("zai/glm-5.3-flash");
      expect(cfg.whipConfig?.provider.baseUrl).toBe(
        "https://gw.example.com/v1",
      );

      // Falls back to pi.models[0] when defaultModel is omitted.
      writeFileSync(
        join(dir, ".loupe.json"),
        JSON.stringify({
          pi: {
            provider: {
              name: "custom-gw",
              baseUrl: "https://gw.example.com/v1",
              apiKeyEnv: "CUSTOM_API_KEY",
            },
            models: ["zai/glm-5.3"],
          },
          reviewers: [{ name: "code" }],
        }),
        "utf8",
      );
      expect(loadConfig().model).toBe("zai/glm-5.3");

      // Rejects specifying both pi and whip simultaneously.
      writeFileSync(
        join(dir, ".loupe.json"),
        JSON.stringify({
          pi: {
            provider: {
              name: "custom-gw",
              baseUrl: "https://gw.example.com/v1",
              apiKeyEnv: "CUSTOM_API_KEY",
            },
            models: ["zai/glm-5.3"],
          },
          whip: {
            provider: {
              name: "legacy-gw",
              baseUrl: "https://gw.example.com/v1",
              apiKeyEnv: "CUSTOM_API_KEY",
            },
            models: ["zai/glm-5.3"],
          },
          reviewers: [{ name: "code" }],
        }),
        "utf8",
      );
      expect(() => loadConfig()).toThrow(/cannot specify both pi and whip/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

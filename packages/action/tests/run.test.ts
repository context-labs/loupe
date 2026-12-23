import { describe, expect, it, vi } from "vitest";

import type {
  Finding,
  ProducedReview,
  PublishOptions,
  ReviewDiagnostics,
} from "@loupe/core";
import type { Logger } from "@loupe/logger";

const {
  publishReviewMock,
  makeOctokitMock,
  getHarnessMock,
  resolveCredentialsMock,
} = vi.hoisted(() => ({
  publishReviewMock: vi.fn(async (..._args: unknown[]) => "summary"),
  makeOctokitMock: vi.fn(() => ({ octokit: true })),
  getHarnessMock: vi.fn((name: string) => ({
    name,
    credentialKeys: ["INFERENCE_API_KEY"],
    available: async () => true,
    review: vi.fn(),
  })),
  resolveCredentialsMock: vi.fn(async (keys: readonly string[]) =>
    Object.fromEntries(keys.map((k) => [k, `val_${k}`])),
  ),
}));

vi.mock("@loupe/core", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    makeOctokit: makeOctokitMock,
    publishReview: publishReviewMock,
  };
});

vi.mock("@loupe/harness", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getHarness: getHarnessMock,
  };
});

vi.mock("@loupe/credentials", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    resolveCredentials: resolveCredentialsMock,
  };
});

import {
  buildRequest,
  formatResult,
  publishReviewPullRequest,
  resolveHarness,
  type RunInput,
} from "../src/run.js";

const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => silentLogger,
};

describe("publishReviewPullRequest", () => {
  it("forwards the cancellation signal and git token to publishReview", async () => {
    publishReviewMock.mockClear();
    makeOctokitMock.mockClear();

    const diagnostics: ReviewDiagnostics = {
      mode: "agentic",
      verify: "skipped",
      incremental: "full",
      malformedDropped: { findings: 0, concerns: 0 },
      outOfScopeDropped: 0,
      profileDropped: 0,
      verifyDropped: 0,
      dismissedDropped: 0,
      crossReviewerDropped: 0,
      offDiff: 0,
      cappedDropped: 0,
      salvagedFindings: 0,
      degradedLegs: [],
    };
    const inline: readonly Finding[] = [];
    const produced: ProducedReview = {
      review: {
        summary: "Looks good",
        findings: [],
        concerns: [],
        highlights: [],
      },
      inline,
      overflow: [],
      dropped: [],
      uncertain: [],
      diagnostics,
      headSha: "a".repeat(40),
      fileCount: 1,
      headPaths: new Set(["src/a.ts"]),
      refreshPaths: new Set(["src/a.ts"]),
    };
    const input: RunInput = {
      owner: "octo",
      repo: "repo",
      pullNumber: 42,
      token: "ghs_test_shallow_fetch_token",
      signal: new AbortController().signal,
      harnessName: "whip",
      conventionPaths: [],
      providers: [],
      workdir: "/tmp/repo",
      logger: silentLogger,
    };

    const summary = await publishReviewPullRequest(
      input,
      produced,
      inline,
      diagnostics,
    );

    expect(summary).toBe("summary");
    expect(makeOctokitMock).toHaveBeenCalledWith(
      "ghs_test_shallow_fetch_token",
      silentLogger,
    );
    expect(publishReviewMock).toHaveBeenCalledTimes(1);
    const opts = publishReviewMock.mock.calls[0]?.[4] as
      | PublishOptions
      | undefined;
    expect(opts?.gitToken).toBe("ghs_test_shallow_fetch_token");
    expect(opts?.signal).toBe(input.signal);
    expect("gitToken" in produced).toBe(false);
  });

  it("includes ensemble failedLegs and fallbackLegs in formatResult degraded summary", () => {
    const line = formatResult({
      inlineCount: 1,
      droppedCount: 0,
      requestedChanges: false,
      summary: "ok",
      inline: [],
      overflow: [],
      dropped: [],
      diagnostics: {
        mode: "agentic",
        verify: "passed",
        incremental: "full",
        malformedDropped: { findings: 0, concerns: 0 },
        outOfScopeDropped: 0,
        profileDropped: 0,
        verifyDropped: 0,
        dismissedDropped: 0,
        crossReviewerDropped: 0,
        offDiff: 0,
        cappedDropped: 0,
        salvagedFindings: 0,
        degradedLegs: ["model-c"],
        fallbackLegs: ["model-a"],
      },
    });
    expect(line).toContain("degraded (mode=agentic");
    expect(line).toContain("failedLegs=model-c");
    expect(line).toContain("fallbackLegs=model-a");
  });

  it("collects custom whip.providers[*].apiKeyEnv keys for both whip and pi harnesses", async () => {
    const whipConfig = {
      provider: {
        name: "primary-gw",
        baseUrl: "https://gw.example.com/v1",
        apiKeyEnv: "PRIMARY_GW_KEY",
      },
      providers: [
        {
          name: "litellm",
          baseUrl: "https://litellm.example.com/v1",
          apiKeyEnv: "LITELLM_CUSTOM_KEY",
          models: ["openai/gpt-5.4"],
        },
      ],
      models: ["zai/glm-5.3"],
    };

    for (const harnessName of ["whip", "pi"] as const) {
      resolveCredentialsMock.mockClear();
      getHarnessMock.mockClear();
      const { harnessEnv } = await resolveHarness({
        harnessName,
        providers: [],
        whipConfig,
        logger: silentLogger,
      });
      expect(resolveCredentialsMock).toHaveBeenCalledTimes(1);
      const requestedKeys = resolveCredentialsMock.mock.calls[0]?.[0] as
        | readonly string[]
        | undefined;
      expect(requestedKeys).toEqual(
        expect.arrayContaining([
          "INFERENCE_API_KEY",
          "PRIMARY_GW_KEY",
          "LITELLM_CUSTOM_KEY",
        ]),
      );
      expect(harnessEnv["LITELLM_CUSTOM_KEY"]).toBe("val_LITELLM_CUSTOM_KEY");
    }

    // Non-whip/pi harnesses do not request whip provider keys.
    resolveCredentialsMock.mockClear();
    await resolveHarness({
      harnessName: "claude",
      providers: [],
      whipConfig,
      logger: silentLogger,
    });
    const claudeKeys = resolveCredentialsMock.mock.calls[0]?.[0] as
      | readonly string[]
      | undefined;
    expect(claudeKeys).not.toContain("LITELLM_CUSTOM_KEY");
  });

  it("threads optional signal through buildRequest into ReviewRequest.signal", async () => {
    const controller = new AbortController();
    const baseInput: RunInput = {
      owner: "octo",
      repo: "repo",
      pullNumber: 42,
      token: "ghs_test",
      harnessName: "pi",
      conventionPaths: [],
      providers: [],
      workdir: "/tmp/repo",
      logger: silentLogger,
    };

    const withSignal = await buildRequest({
      ...baseInput,
      signal: controller.signal,
    });
    expect(withSignal.signal).toBe(controller.signal);

    const withoutSignal = await buildRequest(baseInput);
    expect(withoutSignal.signal).toBeUndefined();
  });

  it("applies compactionMaxTokensOverride above ensemble leg compactionMaxTokens in buildRequest", async () => {
    const baseInput: RunInput = {
      owner: "octo",
      repo: "repo",
      pullNumber: 42,
      token: "ghs_test",
      harnessName: "pi",
      conventionPaths: [],
      providers: [],
      workdir: "/tmp/repo",
      compactionMaxTokens: 80_000,
      ensembleModels: [
        { model: "openai/gpt-5.4", compactionMaxTokens: 120_000 },
        "anthropic/claude-opus-4-6",
      ],
      logger: silentLogger,
    };

    const withOverride = await buildRequest({
      ...baseInput,
      compactionMaxTokens: 25_000,
      compactionMaxTokensOverride: 25_000,
    });
    expect(withOverride.compactionMaxTokensOverride).toBe(25_000);
    expect(withOverride.ensembleModels).toEqual([
      expect.objectContaining({
        model: "openai/gpt-5.4",
        compactionMaxTokens: 25_000,
      }),
      expect.objectContaining({
        model: "anthropic/claude-opus-4-6",
        compactionMaxTokens: 25_000,
      }),
    ]);

    const withoutOverride = await buildRequest(baseInput);
    expect(withoutOverride.compactionMaxTokensOverride).toBeUndefined();
    expect(withoutOverride.ensembleModels).toEqual([
      expect.objectContaining({
        model: "openai/gpt-5.4",
        compactionMaxTokens: 120_000,
      }),
      "anthropic/claude-opus-4-6",
    ]);
  });
});

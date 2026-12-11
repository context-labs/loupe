import { describe, expect, it, vi } from "vitest";

import type {
  Finding,
  ProducedReview,
  PublishOptions,
  ReviewDiagnostics,
} from "@loupe/core";
import type { Logger } from "@loupe/logger";

const { publishReviewMock, makeOctokitMock } = vi.hoisted(() => ({
  publishReviewMock: vi.fn(async (..._args: unknown[]) => "summary"),
  makeOctokitMock: vi.fn(() => ({ octokit: true })),
}));

vi.mock("@loupe/core", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    makeOctokit: makeOctokitMock,
    publishReview: publishReviewMock,
  };
});

import {
  formatResult,
  publishReviewPullRequest,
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
  it("forwards gitToken from input.token to publishReview for shallow commit fetches", async () => {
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
});

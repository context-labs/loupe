import { existsSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import type { ReviewResult } from "@loupe/core";
import type { Logger } from "@loupe/logger";

// vi.mock factories are hoisted above all top-level code, so any values they
// close over must be created with vi.hoisted (which runs at hoist time). These
// are the levers the tests flip, plus the spy for the write we gate.
const {
  upsertCombinedSummary,
  postIssueComment,
  pullsGet,
  listResolvedLoupeFindings,
  produceReviewPullRequest,
  publishReviewPullRequest,
  state,
} = vi.hoisted(() => ({
  upsertCombinedSummary: vi.fn(async () => undefined),
  postIssueComment: vi.fn(async () => undefined),
  pullsGet: vi.fn(async () => ({
    data: { merged: false, state: "open", head: { sha: "h".repeat(40) } },
  })),
  listResolvedLoupeFindings: vi.fn(async () => [] as unknown[]),
  produceReviewPullRequest: vi.fn(),
  publishReviewPullRequest: vi.fn(
    async (_input?: unknown, ..._rest: unknown[]) => "summary body",
  ),
  // Mutable PR state the tests set before each call; the mock reads it live.
  state: {
    open: true,
    reason: "merged" as "merged" | "closed",
    headSha: "h".repeat(40),
    throws: false,
  },
}));

// pullsGet returns whatever `state` says right now, so each test drives the gate
// by mutating state before calling runReviews.
pullsGet.mockImplementation(async () => {
  if (state.throws) throw new Error("boom");
  return {
    data: {
      merged: !state.open && state.reason === "merged",
      state: state.open ? "open" : "closed",
      head: { sha: state.headSha },
    },
  };
});

vi.mock("@loupe/core", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    makeOctokit: () => ({ pulls: { get: pullsGet } }),
    fetchPullContext: vi.fn(async () => ({
      title: "PR",
      description: "",
      headSha: "h".repeat(40),
      headPaths: new Set<string>(["src/a.ts"]),
      files: [{ path: "src/a.ts", patch: "@@ -1 +1 @@\n+x" }],
    })),
    fetchConventions: vi.fn(async () => ({ text: "", found: [] })),
    fetchPullHistory: vi.fn(async () => ({
      self: "github-actions[bot]",
      issueComments: [],
    })),
    createReviewRunCache: () => ({
      callSites: new Map(),
      formalSpecs: new Map(),
      deltas: new Map(),
      hotspots: new Map(),
    }),
    listResolvedLoupeFindings,
    // Mirror checkPrOpen's real merged-then-closed ordering via the shared pullsGet.
    checkPrOpen: async () => {
      const pr = await pullsGet();
      if (pr.data.merged) return { open: false, reason: "merged" as const };
      if (pr.data.state === "closed")
        return { open: false, reason: "closed" as const };
      return { open: true };
    },
    // Mirror checkPublishable: same pullsGet, same merged/closed/head-moved order.
    checkPublishable: async () => {
      const pr = await pullsGet();
      if (pr.data.merged)
        return { publishable: false, reason: "merged" as const };
      if (pr.data.state === "closed")
        return { publishable: false, reason: "closed" as const };
      if (pr.data.head.sha !== "h".repeat(40))
        return { publishable: false, reason: "head-moved" as const };
      return { publishable: true };
    },
    dedupeFindings: vi.fn(
      (perReviewer: readonly { reviewer: string; findings: unknown[] }[]) =>
        perReviewer.map((r) => ({
          reviewer: r.reviewer,
          inline: r.findings,
          suppressed: 0,
        })),
    ),
    upsertCombinedSummary,
    postIssueComment,
  };
});

const diagnostics = {
  mode: "agentic" as const,
  verify: "skipped" as const,
  incremental: "full" as const,
  malformedDropped: { findings: 0, concerns: 0 },
  outOfScopeDropped: 0,
  profileDropped: 0,
  verifyDropped: 0,
  dismissedDropped: 0,
  offDiff: 0,
  salvagedFindings: 0,
  crossReviewerDropped: 0,
  cappedDropped: 0,
  degradedLegs: [] as string[],
};
const produced = {
  reviewerName: "default",
  review: {
    summary: "Looks fine.",
    findings: [],
    concerns: [],
    highlights: [],
  },
  inline: [],
  uncertain: [],
  overflow: [],
  dropped: [],
  diagnostics,
  headSha: "h".repeat(40),
  refreshPaths: new Set<string>(),
  headPaths: new Set<string>(),
  fileCount: 0,
};
const result: ReviewResult = {
  inlineCount: 0,
  droppedCount: 0,
  requestedChanges: false,
  summary: "Looks fine.",
  inline: [],
  overflow: [],
  dropped: [],
  diagnostics,
};
produceReviewPullRequest.mockImplementation(async () => produced);
vi.mock("../src/run", () => ({
  produceReviewPullRequest,
  publishReviewPullRequest,
  resultFromProduced: () => result,
  formatResult: () => "loupe: 0 inline comment(s)",
}));

import { runReviews } from "../src/orchestrate";
import type { Config } from "../src/config";

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: vi.fn(),
} as unknown as Logger;

function baseConfig(overrides: Partial<Config> = {}): Config {
  return {
    token: "t",
    owner: "acme",
    repo: "app",
    pullNumber: 7,
    harnessName: "fake",
    workdir: ".",
    conventionPaths: ["AGENTS.md"],
    providers: [],
    model: "m",
    profile: "chill",
    verify: false,
    full: false,
    ensembleModels: [],
    skills: [],
    timezone: "UTC",
    ...overrides,
  } as Config;
}

describe("runReviews combined-summary freshness gate", () => {
  it("writes the combined summary when the PR is still open", async () => {
    state.open = true;
    state.throws = false;
    upsertCombinedSummary.mockClear();
    await runReviews(baseConfig(), logger);
    expect(upsertCombinedSummary).toHaveBeenCalledTimes(1);
  });

  it("skips the combined summary when the PR merged mid-run", async () => {
    state.open = false;
    state.reason = "merged";
    state.throws = false;
    upsertCombinedSummary.mockClear();
    const outcomes = await runReviews(baseConfig(), logger);
    expect(upsertCombinedSummary).not.toHaveBeenCalled();
    // The reviewer outcome still surfaces (ok: true) - only the summary post was skipped.
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]!.ok).toBe(true);
  });

  it("skips the combined summary when the PR was closed mid-run", async () => {
    state.open = false;
    state.reason = "closed";
    state.throws = false;
    upsertCombinedSummary.mockClear();
    await runReviews(baseConfig(), logger);
    expect(upsertCombinedSummary).not.toHaveBeenCalled();
  });

  it("fails open: a transient checkPrOpen error still writes the summary", async () => {
    state.open = true;
    state.headSha = "h".repeat(40);
    state.throws = true;
    upsertCombinedSummary.mockClear();
    await runReviews(baseConfig(), logger);
    expect(upsertCombinedSummary).toHaveBeenCalledTimes(1);
    state.throws = false;
  });

  it("preserves prior combined summary when head moves and skips all active reviewers", async () => {
    state.open = true;
    state.headSha = "n".repeat(40);
    state.throws = false;
    upsertCombinedSummary.mockClear();
    const outcomes = await runReviews(baseConfig(), logger);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]?.ok).toBe(true);
    if (outcomes[0]?.ok) {
      expect(outcomes[0].result.skipped?.reason).toBe("head-moved");
    }
    expect(upsertCombinedSummary).not.toHaveBeenCalled();
    state.headSha = "h".repeat(40);
  });

  it("skips the final combined summary when a push lands after the reviewer published", async () => {
    state.open = true;
    state.headSha = "h".repeat(40);
    state.throws = false;
    upsertCombinedSummary.mockClear();
    publishReviewPullRequest.mockImplementationOnce(async () => {
      // Intervening push after this reviewer's publish gate passed.
      state.headSha = "n".repeat(40);
      return "summary body";
    });
    const outcomes = await runReviews(baseConfig(), logger);
    expect(publishReviewPullRequest).toHaveBeenCalled();
    expect(outcomes[0]?.ok).toBe(true);
    expect(upsertCombinedSummary).not.toHaveBeenCalled();
    state.headSha = "h".repeat(40);
  });

  it("refreshes resolved threads before publish so mid-run human dismissals are honored", async () => {
    state.open = true;
    state.headSha = "h".repeat(40);
    state.throws = false;
    const midRunResolved = [
      {
        threadId: "t1",
        path: "src/a.ts",
        line: 10,
        body: "Already fixed",
        replies: [],
      },
    ];
    listResolvedLoupeFindings
      .mockReset()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(midRunResolved);
    produceReviewPullRequest.mockResolvedValueOnce({
      ...produced,
      inline: [
        {
          path: "src/a.ts",
          line: 10,
          severity: "warning",
          title: "Check",
          body: "Already fixed",
        },
      ],
    });
    publishReviewPullRequest.mockClear();

    await runReviews(baseConfig(), logger);

    expect(listResolvedLoupeFindings).toHaveBeenCalledTimes(2);
    expect(publishReviewPullRequest).toHaveBeenCalledTimes(1);
    const publishInput = publishReviewPullRequest.mock.calls[0]?.[0] as
      | { prefetchedResolved?: unknown[] }
      | undefined;
    expect(publishInput?.prefetchedResolved).toEqual(midRunResolved);
  });

  it("downgrades to headless in a cleaned-up temp dir when checkedOutSha does not match prefetchedPull.headSha", async () => {
    state.open = true;
    state.headSha = "h".repeat(40);
    state.throws = false;
    produceReviewPullRequest.mockClear();
    let seenInput:
      | {
          workdir: string;
          agentic?: boolean;
          checkoutValid?: boolean;
          verifyCommand?: string;
        }
      | undefined;
    produceReviewPullRequest.mockImplementationOnce(
      async (input: {
        workdir: string;
        agentic?: boolean;
        checkoutValid?: boolean;
        verifyCommand?: string;
      }) => {
        seenInput = input;
        expect(existsSync(input.workdir)).toBe(true);
        return produced;
      },
    );

    const cfg = {
      ...baseConfig(),
      workdir: "/repo/base",
      verifyCommand: "tsc --build",
    };
    await runReviews(cfg, logger, {
      full: true,
      checkoutValid: true,
      checkedOutSha: "a".repeat(40),
    });

    expect(seenInput?.agentic).toBe(false);
    expect(seenInput?.checkoutValid).toBe(false);
    expect(seenInput?.verifyCommand).toBeUndefined();
    expect(seenInput?.workdir).not.toBe("/repo/base");
    expect(existsSync(seenInput?.workdir ?? "")).toBe(false);
  });
});

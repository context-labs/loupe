import type { Octokit } from "@octokit/rest";
import { describe, expect, it, vi } from "vitest";

import {
  dismissStaleLoupeRequestChanges,
  encodeSummaryRow,
  makeMarker,
  parseLoupeReviewMarker,
  postReview,
  submitRequestChangesReview,
  type CombinedSummaryRow,
} from "../src/github";
import type { Finding, ReviewOutput } from "../src/types";

const REF = { owner: "acme", repo: "app", pull_number: 42 };
const SHA_OLD = "a".repeat(40);
const SHA_HEAD = "b".repeat(40);
const SHA_MOVED = "c".repeat(40);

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

function makeCombinedSummary(
  sections: ReadonlyArray<{
    readonly reviewer: string;
    readonly row: CombinedSummaryRow;
    readonly extraBody?: string;
  }>,
): string {
  const parts = ["<!-- loupe:summary:combined -->"];
  for (const s of sections) {
    parts.push(`<!-- loupe:section:${s.reviewer}:start -->`);
    parts.push(encodeSummaryRow(s.row));
    if (s.extraBody) parts.push(s.extraBody);
    parts.push(`<!-- loupe:section:${s.reviewer}:end -->`);
  }
  return parts.join("\n");
}

type FakeDismissOctokitOpts = {
  readonly selfLogin?: string;
  readonly reviews?: readonly Record<string, unknown>[];
  readonly reviewCommentsByReviewId?: Readonly<
    Record<number, readonly Record<string, unknown>[]>
  >;
  readonly listCommentsForReviewError?: Error;
  readonly issueComments?: readonly Record<string, unknown>[];
  readonly listIssueCommentsError?: Error;
  readonly graphqlThreads?: readonly Record<string, unknown>[];
  readonly graphqlError?: Error;
  readonly omitGraphql?: boolean;
  readonly prState?: {
    readonly state?: "open" | "closed";
    readonly merged?: boolean;
    readonly headSha?: string;
  };
  readonly pullsGetError?: Error;
  readonly dismissImpl?: (params: {
    owner: string;
    repo: string;
    pull_number: number;
    review_id: number;
    message: string;
  }) => Promise<unknown>;
};

function makeDismissOctokit(opts: FakeDismissOctokitOpts = {}) {
  const listReviews = vi.fn();
  const listCommentsForReview = vi.fn();
  const listComments = vi.fn();
  const dismissReview = vi.fn(
    opts.dismissImpl ?? (async () => ({ data: { state: "DISMISSED" } })),
  );
  const pullsGet = vi.fn(async () => {
    if (opts.pullsGetError) throw opts.pullsGetError;
    return {
      data: {
        state: opts.prState?.state ?? "open",
        merged: opts.prState?.merged ?? false,
        head: { sha: opts.prState?.headSha ?? SHA_HEAD },
      },
    };
  });
  const graphql = vi.fn(async () => {
    if (opts.graphqlError) throw opts.graphqlError;
    return {
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: opts.graphqlThreads ?? [],
          },
        },
      },
    };
  });
  const paginate = vi.fn(
    async (
      fn: unknown,
      params: Record<string, unknown>,
      mapFn?: (response: { data: unknown[] }, done: () => void) => unknown[],
    ) => {
      let data: readonly unknown[] = [];
      if (fn === listReviews) {
        data = opts.reviews ?? [];
      } else if (fn === listCommentsForReview) {
        if (opts.listCommentsForReviewError) {
          throw opts.listCommentsForReviewError;
        }
        const id = Number(params["review_id"]);
        data = opts.reviewCommentsByReviewId?.[id] ?? [];
      } else if (fn === listComments) {
        if (opts.listIssueCommentsError) throw opts.listIssueCommentsError;
        data = opts.issueComments ?? [];
      }
      if (mapFn) return mapFn({ data: [...data] }, () => {});
      return [...data];
    },
  );

  const octokit = {
    paginate,
    ...(opts.omitGraphql ? {} : { graphql }),
    users: {
      getAuthenticated: vi.fn(async () => ({
        data: { login: opts.selfLogin ?? "github-actions[bot]" },
      })),
    },
    pulls: {
      get: pullsGet,
      listReviews,
      listCommentsForReview,
      dismissReview,
    },
    issues: {
      listComments,
    },
  };

  return {
    octokit: octokit as unknown as Octokit,
    dismissReview,
    pullsGet,
    graphql,
    paginate,
  };
}

describe("parseLoupeReviewMarker", () => {
  it("parses pure Loupe review marker bodies and rejects non-marker prose or summary markers", () => {
    expect(parseLoupeReviewMarker(makeMarker("code", SHA_HEAD))).toEqual({
      reviewer: "code",
      sha: SHA_HEAD,
    });
    expect(
      parseLoupeReviewMarker(`  \n${makeMarker("default", SHA_OLD)}\n `),
    ).toEqual({
      reviewer: "default",
      sha: SHA_OLD,
    });
    expect(parseLoupeReviewMarker("")).toBeUndefined();
    expect(parseLoupeReviewMarker(null)).toBeUndefined();
    expect(
      parseLoupeReviewMarker(`<!-- loupe:summary:code sha=${SHA_HEAD} -->`),
    ).toBeUndefined();
    expect(
      parseLoupeReviewMarker(
        `Human comment quoting marker\n\n${makeMarker("code", SHA_HEAD)}`,
      ),
    ).toBeUndefined();
    expect(
      parseLoupeReviewMarker(`${makeMarker("code", SHA_HEAD)}\nExtra text`),
    ).toBeUndefined();
  });
});

describe("Loupe provenance stamping on REQUEST_CHANGES reviews", () => {
  it("stamps Loupe marker on inline REQUEST_CHANGES reviews while keeping inline COMMENT reviews empty", async () => {
    const createReview = vi.fn(
      async (_input: {
        event: string;
        body: string;
        comments: readonly unknown[];
      }) => ({ data: { id: 101 } }),
    );
    const octokit = {
      paginate: vi.fn(async () => []),
      users: {
        getAuthenticated: vi.fn(async () => ({
          data: { login: "github-actions[bot]" },
        })),
      },
      pulls: {
        createReview,
        listReviewComments: vi.fn(),
        deleteReviewComment: vi.fn(),
      },
      issues: {
        listComments: vi.fn(),
        createComment: vi.fn(async () => ({ data: { id: 1 } })),
        updateComment: vi.fn(async () => ({})),
      },
    } as unknown as Octokit;

    const blocker: Finding = {
      path: "src/app.ts",
      line: 10,
      severity: "blocker",
      body: "Unhandled null pointer.",
    };
    const warning: Finding = {
      path: "src/app.ts",
      line: 12,
      severity: "warning",
      body: "Consider narrowing type.",
    };
    const reviewWithBlocker: ReviewOutput = {
      summary: "Found a blocker.",
      findings: [blocker],
      concerns: [],
      highlights: [],
    };
    const reviewWithWarning: ReviewOutput = {
      summary: "Found a warning.",
      findings: [warning],
      concerns: [],
      highlights: [],
    };

    await postReview(
      octokit,
      REF,
      reviewWithBlocker,
      [blocker],
      [],
      makeLogger(),
      {
        headSha: SHA_HEAD,
        fileCount: 1,
        reviewerName: "backend",
        priorComments: "keep",
        deferSummary: true,
      },
    );
    expect(createReview).toHaveBeenCalledTimes(1);
    expect(createReview.mock.calls[0]?.[0]).toMatchObject({
      event: "REQUEST_CHANGES",
      body: makeMarker("backend", SHA_HEAD),
    });

    createReview.mockClear();
    await postReview(
      octokit,
      REF,
      reviewWithWarning,
      [warning],
      [],
      makeLogger(),
      {
        headSha: SHA_HEAD,
        fileCount: 1,
        reviewerName: "backend",
        priorComments: "keep",
        deferSummary: true,
      },
    );
    expect(createReview).toHaveBeenCalledTimes(1);
    expect(createReview.mock.calls[0]?.[0]).toMatchObject({
      event: "COMMENT",
      body: "",
    });
  });

  it("ensures submitRequestChangesReview stamps a Loupe HTML marker", async () => {
    const createReview = vi.fn(async () => ({}));
    const octokit = {
      pulls: { createReview },
    } as unknown as Octokit;

    await submitRequestChangesReview(
      octokit,
      REF,
      SHA_HEAD,
      makeMarker("security", SHA_HEAD),
      makeLogger(),
    );
    expect(createReview).toHaveBeenLastCalledWith(
      expect.objectContaining({
        event: "REQUEST_CHANGES",
        body: makeMarker("security", SHA_HEAD),
      }),
    );

    await submitRequestChangesReview(octokit, REF, SHA_HEAD, "", makeLogger());
    expect(createReview).toHaveBeenLastCalledWith(
      expect.objectContaining({
        event: "REQUEST_CHANGES",
        body: makeMarker(undefined, SHA_HEAD),
      }),
    );
  });
});

describe("dismissStaleLoupeRequestChanges", () => {
  it("dismisses single and multiple Loupe-authored CHANGES_REQUESTED reviews and ignores non-blocking states or other actors", async () => {
    const cleanCombined = makeCombinedSummary([
      {
        reviewer: "backend",
        row: { verdict: "✅ LGTM", scope: "full", blockers: 0 },
      },
    ]);
    const { octokit, dismissReview } = makeDismissOctokit({
      reviews: [
        {
          id: 10,
          state: "CHANGES_REQUESTED",
          user: { login: "github-actions[bot]" },
          body: makeMarker("backend", SHA_OLD),
        },
        {
          id: 11,
          state: "CHANGES_REQUESTED",
          user: { login: "github-actions" },
          body: makeMarker("security", SHA_OLD),
        },
        {
          id: 12,
          state: "COMMENTED",
          user: { login: "github-actions[bot]" },
          body: makeMarker("backend", SHA_OLD),
        },
        {
          id: 13,
          state: "CHANGES_REQUESTED",
          user: { login: "teammate" },
          body: makeMarker("backend", SHA_OLD),
        },
      ],
      // Non-blocker open threads (warning / nit) do not block dismissal.
      graphqlThreads: [
        {
          id: "PRRT_WARN",
          isResolved: false,
          isOutdated: false,
          path: "src/a.ts",
          line: 5,
          comments: {
            nodes: [
              {
                databaseId: 501,
                url: "https://github.com/acme/app/pull/42#discussion_r501",
                author: { login: "github-actions" },
                body: `🟡 **Warning** · \`backend\`\n\nMinor nit.\n\n${makeMarker("backend", SHA_HEAD)}`,
              },
            ],
          },
        },
      ],
    });

    const res = await dismissStaleLoupeRequestChanges(
      octokit,
      REF,
      makeLogger(),
      {
        runHeadSha: SHA_HEAD,
        combinedSummaryBody: cleanCombined,
      },
    );

    expect(res).toEqual({ dismissedReviewIds: [10, 11] });
    expect(dismissReview).toHaveBeenCalledTimes(2);
    expect(dismissReview).toHaveBeenNthCalledWith(1, {
      ...REF,
      review_id: 10,
      message: "All Loupe blockers resolved.",
    });
    expect(dismissReview).toHaveBeenNthCalledWith(2, {
      ...REF,
      review_id: 11,
      message: "All Loupe blockers resolved.",
    });
  });

  it("dismisses legacy pre-v0.33.0 empty-body Loupe reviews when all comments by self carry Loupe finding markers", async () => {
    const { octokit, dismissReview } = makeDismissOctokit({
      reviews: [
        {
          id: 20,
          state: "CHANGES_REQUESTED",
          user: { login: "github-actions[bot]" },
          body: "",
        },
      ],
      reviewCommentsByReviewId: {
        20: [
          {
            id: 201,
            user: { login: "github-actions[bot]" },
            body: `🔴 **Blocker**\n\nFix this.\n\n${makeMarker("backend", SHA_OLD)}`,
          },
          {
            id: 202,
            user: { login: "github-actions[bot]" },
            body: `🟡 **Warning**\n\nAlso check this.\n\n${makeMarker("backend", SHA_OLD)}`,
          },
        ],
      },
    });

    const res = await dismissStaleLoupeRequestChanges(
      octokit,
      REF,
      makeLogger(),
      { runHeadSha: SHA_HEAD },
    );

    expect(res).toEqual({ dismissedReviewIds: [20] });
    expect(dismissReview).toHaveBeenCalledTimes(1);
    expect(dismissReview).toHaveBeenCalledWith(
      expect.objectContaining({ review_id: 20 }),
    );
  });

  it("never dismisses human-written reviews under a shared PAT (prose, quoted marker, empty body + non-marker, mixed comments, or empty comments)", async () => {
    const { octokit, dismissReview } = makeDismissOctokit({
      selfLogin: "shared-maintainer",
      reviews: [
        // 1. Human prose body
        {
          id: 30,
          state: "CHANGES_REQUESTED",
          user: { login: "shared-maintainer" },
          body: "Please add unit tests before merging.",
        },
        // 2. Human prose quoting a Loupe marker
        {
          id: 31,
          state: "CHANGES_REQUESTED",
          user: { login: "shared-maintainer" },
          body: `Quoting bot output:\n\n${makeMarker("backend", SHA_OLD)}`,
        },
        // 3. Empty body + human non-marker inline comment
        {
          id: 32,
          state: "CHANGES_REQUESTED",
          user: { login: "shared-maintainer" },
          body: "",
        },
        // 4. Empty body + mixed Loupe marker comment and human comment
        {
          id: 33,
          state: "CHANGES_REQUESTED",
          user: { login: "shared-maintainer" },
          body: "",
        },
        // 5. Empty body + zero comments
        {
          id: 34,
          state: "CHANGES_REQUESTED",
          user: { login: "shared-maintainer" },
          body: "",
        },
        // 6. Genuine Loupe review on the same shared PAT (ONLY this one should be dismissed)
        {
          id: 35,
          state: "CHANGES_REQUESTED",
          user: { login: "shared-maintainer" },
          body: makeMarker("backend", SHA_OLD),
        },
      ],
      reviewCommentsByReviewId: {
        32: [
          {
            id: 320,
            user: { login: "shared-maintainer" },
            body: "Human inline comment without Loupe marker.",
          },
        ],
        33: [
          {
            id: 330,
            user: { login: "shared-maintainer" },
            body: `🔴 **Blocker**\n\n${makeMarker("backend", SHA_OLD)}`,
          },
          {
            id: 331,
            user: { login: "shared-maintainer" },
            body: "Human note added to the same review.",
          },
        ],
        34: [],
      },
    });

    const res = await dismissStaleLoupeRequestChanges(
      octokit,
      REF,
      makeLogger(),
      { runHeadSha: SHA_HEAD },
    );

    expect(res).toEqual({ dismissedReviewIds: [35] });
    expect(dismissReview).toHaveBeenCalledTimes(1);
    expect(dismissReview).toHaveBeenCalledWith(
      expect.objectContaining({ review_id: 35 }),
    );
  });

  it("fails closed on empty-body review provenance lookup error", async () => {
    const logger = makeLogger();
    const { octokit, dismissReview } = makeDismissOctokit({
      reviews: [
        {
          id: 36,
          state: "CHANGES_REQUESTED",
          user: { login: "github-actions[bot]" },
          body: "",
        },
      ],
      listCommentsForReviewError: new Error("502 Bad Gateway"),
    });

    const res = await dismissStaleLoupeRequestChanges(octokit, REF, logger, {
      runHeadSha: SHA_HEAD,
    });

    expect(res).toEqual({
      dismissedReviewIds: [],
      skippedReason: "no-loupe-authored-reviews",
    });
    expect(dismissReview).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalled();
  });

  it("skips dismissal when caller gates indicate active blockers, degraded run, or incomplete run", async () => {
    const { octokit, dismissReview, paginate } = makeDismissOctokit({
      reviews: [
        {
          id: 40,
          state: "CHANGES_REQUESTED",
          user: { login: "github-actions[bot]" },
          body: makeMarker("backend", SHA_OLD),
        },
      ],
    });

    expect(
      await dismissStaleLoupeRequestChanges(octokit, REF, makeLogger(), {
        runHeadSha: SHA_HEAD,
        hasActiveBlockers: true,
      }),
    ).toEqual({ dismissedReviewIds: [], skippedReason: "active-blockers" });

    expect(
      await dismissStaleLoupeRequestChanges(octokit, REF, makeLogger(), {
        runHeadSha: SHA_HEAD,
        degraded: true,
      }),
    ).toEqual({ dismissedReviewIds: [], skippedReason: "degraded-run" });

    expect(
      await dismissStaleLoupeRequestChanges(octokit, REF, makeLogger(), {
        runHeadSha: SHA_HEAD,
        incomplete: true,
      }),
    ).toEqual({ dismissedReviewIds: [], skippedReason: "incomplete-run" });

    expect(paginate).not.toHaveBeenCalled();
    expect(dismissReview).not.toHaveBeenCalled();
  });

  it("fails closed on freshness drift (head-moved, closed, merged, or pulls.get error)", async () => {
    const baseReview = [
      {
        id: 50,
        state: "CHANGES_REQUESTED",
        user: { login: "github-actions[bot]" },
        body: makeMarker("backend", SHA_OLD),
      },
    ];

    for (const [label, opts, expectedReason] of [
      [
        "head moved",
        { reviews: baseReview, prState: { headSha: SHA_MOVED } },
        "head-moved",
      ],
      [
        "closed PR",
        { reviews: baseReview, prState: { state: "closed" as const } },
        "closed",
      ],
      [
        "merged PR",
        {
          reviews: baseReview,
          prState: { state: "closed" as const, merged: true },
        },
        "merged",
      ],
      [
        "pulls.get failure",
        { reviews: baseReview, pullsGetError: new Error("timeout") },
        "freshness-check-failed",
      ],
    ] as const) {
      const { octokit, dismissReview } = makeDismissOctokit(opts);
      const res = await dismissStaleLoupeRequestChanges(
        octokit,
        REF,
        makeLogger(),
        { runHeadSha: SHA_HEAD },
      );
      expect(res, label).toEqual({
        dismissedReviewIds: [],
        skippedReason: expectedReason,
      });
      expect(dismissReview, label).not.toHaveBeenCalled();
    }
  });

  it("fails closed on open Loupe blocker thread, undefined-severity thread, or GraphQL failure", async () => {
    const baseReview = [
      {
        id: 60,
        state: "CHANGES_REQUESTED",
        user: { login: "github-actions[bot]" },
        body: makeMarker("backend", SHA_OLD),
      },
    ];

    // 1. Open blocker thread
    {
      const { octokit, dismissReview } = makeDismissOctokit({
        reviews: baseReview,
        graphqlThreads: [
          {
            id: "PRRT_B1",
            isResolved: false,
            isOutdated: false,
            path: "src/db.ts",
            line: 20,
            comments: {
              nodes: [
                {
                  databaseId: 601,
                  url: "https://github.com/acme/app/pull/42#discussion_r601",
                  author: { login: "github-actions" },
                  body: `🔴 **Blocker** · \`backend\`\n\nSQL injection.\n\n${makeMarker("backend", SHA_OLD)}`,
                },
              ],
            },
          },
        ],
      });
      const res = await dismissStaleLoupeRequestChanges(
        octokit,
        REF,
        makeLogger(),
        { runHeadSha: SHA_HEAD },
      );
      expect(res).toEqual({
        dismissedReviewIds: [],
        skippedReason: "open-blocker-threads",
      });
      expect(dismissReview).not.toHaveBeenCalled();
    }

    // 2. Open thread with unparseable/undefined severity (fail closed)
    {
      const { octokit, dismissReview } = makeDismissOctokit({
        reviews: baseReview,
        graphqlThreads: [
          {
            id: "PRRT_UNKNOWN",
            isResolved: false,
            isOutdated: false,
            path: "src/db.ts",
            line: 25,
            comments: {
              nodes: [
                {
                  databaseId: 602,
                  url: "https://github.com/acme/app/pull/42#discussion_r602",
                  author: { login: "github-actions" },
                  body: `Unrecognized severity format.\n\n${makeMarker("backend", SHA_OLD)}`,
                },
              ],
            },
          },
        ],
      });
      const res = await dismissStaleLoupeRequestChanges(
        octokit,
        REF,
        makeLogger(),
        { runHeadSha: SHA_HEAD },
      );
      expect(res).toEqual({
        dismissedReviewIds: [],
        skippedReason: "open-blocker-threads",
      });
      expect(dismissReview).not.toHaveBeenCalled();
    }

    // 3. GraphQL query failure
    {
      const { octokit, dismissReview } = makeDismissOctokit({
        reviews: baseReview,
        graphqlError: new Error("GraphQL 502"),
      });
      const res = await dismissStaleLoupeRequestChanges(
        octokit,
        REF,
        makeLogger(),
        { runHeadSha: SHA_HEAD },
      );
      expect(res).toEqual({
        dismissedReviewIds: [],
        skippedReason: "thread-check-failed",
      });
      expect(dismissReview).not.toHaveBeenCalled();
    }

    // 4. Missing GraphQL client
    {
      const { octokit, dismissReview } = makeDismissOctokit({
        reviews: baseReview,
        omitGraphql: true,
      });
      const res = await dismissStaleLoupeRequestChanges(
        octokit,
        REF,
        makeLogger(),
        { runHeadSha: SHA_HEAD },
      );
      expect(res).toEqual({
        dismissedReviewIds: [],
        skippedReason: "thread-check-unavailable",
      });
      expect(dismissReview).not.toHaveBeenCalled();
    }
  });

  it("blocks dismissal when combined or standalone summary preserves blockers, unanchored blockers, or degraded/failed rows", async () => {
    const baseReview = [
      {
        id: 70,
        state: "CHANGES_REQUESTED",
        user: { login: "github-actions[bot]" },
        body: makeMarker("backend", SHA_OLD),
      },
    ];

    // 1. Preserved non-reassessed reviewer still has blockers > 0 in review mode
    {
      const combined = makeCombinedSummary([
        {
          reviewer: "backend",
          row: { verdict: "✅ LGTM", scope: "full", blockers: 0 },
        },
        {
          reviewer: "security",
          row: {
            verdict: "🔴 1 blocker",
            scope: "full",
            blockers: 1,
            unanchoredBlockers: 0,
          },
        },
      ]);
      const { octokit, dismissReview } = makeDismissOctokit({
        reviews: baseReview,
      });
      const res = await dismissStaleLoupeRequestChanges(
        octokit,
        REF,
        makeLogger(),
        { runHeadSha: SHA_HEAD, combinedSummaryBody: combined },
      );
      expect(res).toEqual({
        dismissedReviewIds: [],
        skippedReason: "preserved-blockers",
      });
      expect(dismissReview).not.toHaveBeenCalled();
    }

    // 2. In @loupe dismiss mode (allowAnchoredInlineBlockers: true), unanchoredBlockers > 0 STILL blocks dismissal
    {
      const combined = makeCombinedSummary([
        {
          reviewer: "security",
          row: {
            verdict: "🔴 1 blocker",
            scope: "full",
            blockers: 1,
            unanchoredBlockers: 1,
          },
        },
      ]);
      const { octokit, dismissReview } = makeDismissOctokit({
        reviews: baseReview,
        issueComments: [
          {
            id: 700,
            user: { login: "github-actions[bot]" },
            body: combined,
          },
        ],
      });
      const res = await dismissStaleLoupeRequestChanges(
        octokit,
        REF,
        makeLogger(),
        { runHeadSha: SHA_HEAD, allowAnchoredInlineBlockers: true },
      );
      expect(res).toEqual({
        dismissedReviewIds: [],
        skippedReason: "preserved-unanchored-blockers",
      });
      expect(dismissReview).not.toHaveBeenCalled();
    }

    // 3. In @loupe dismiss mode, legacy row lacking unanchoredBlockers with PR-level concern blocker fails closed
    {
      const combined = makeCombinedSummary([
        {
          reviewer: "security",
          row: {
            verdict: "🔴 1 blocker",
            scope: "full",
            blockers: 1,
            findings: [
              {
                severity: "blocker",
                title: "Missing auth check",
                path: "src/auth.ts",
                line: 10,
                url: "https://github.com/acme/app/pull/42#discussion_r1",
              },
            ],
          },
          extraBody: "#### PR-level concerns\n\n- 🔴 Missing rate limiting.",
        },
      ]);
      const { octokit, dismissReview } = makeDismissOctokit({
        reviews: baseReview,
      });
      const res = await dismissStaleLoupeRequestChanges(
        octokit,
        REF,
        makeLogger(),
        {
          runHeadSha: SHA_HEAD,
          combinedSummaryBody: combined,
          allowAnchoredInlineBlockers: true,
        },
      );
      expect(res).toEqual({
        dismissedReviewIds: [],
        skippedReason: "preserved-unanchored-blockers",
      });
      expect(dismissReview).not.toHaveBeenCalled();
    }

    // 4. Preserved degraded reviewer row blocks dismissal
    {
      const combined = makeCombinedSummary([
        {
          reviewer: "backend",
          row: { verdict: "✅ LGTM", scope: "full", blockers: 0 },
        },
        {
          reviewer: "security",
          row: {
            verdict: "⚠️ degraded",
            scope: "full",
            degraded: true,
            blockers: 0,
          },
        },
      ]);
      const { octokit, dismissReview } = makeDismissOctokit({
        reviews: baseReview,
      });
      const res = await dismissStaleLoupeRequestChanges(
        octokit,
        REF,
        makeLogger(),
        { runHeadSha: SHA_HEAD, combinedSummaryBody: combined },
      );
      expect(res).toEqual({
        dismissedReviewIds: [],
        skippedReason: "preserved-degraded",
      });
      expect(dismissReview).not.toHaveBeenCalled();
    }

    // 5. Missing combined summary fails closed when requireCombinedSummary is true
    {
      const { octokit, dismissReview } = makeDismissOctokit({
        reviews: baseReview,
        issueComments: [],
      });
      const res = await dismissStaleLoupeRequestChanges(
        octokit,
        REF,
        makeLogger(),
        { runHeadSha: SHA_HEAD, requireCombinedSummary: true },
      );
      expect(res).toEqual({
        dismissedReviewIds: [],
        skippedReason: "combined-summary-missing",
      });
      expect(dismissReview).not.toHaveBeenCalled();
    }

    // 6. Active standalone summary with blocker fails closed, stale standalone summary is ignored
    {
      const activeStandalone = [
        `<!-- loupe:summary:security sha=${SHA_OLD} -->`,
        encodeSummaryRow({
          verdict: "🔴 1 blocker",
          scope: "full",
          blockers: 1,
          unanchoredBlockers: 1,
        }),
      ].join("\n");
      const { octokit, dismissReview } = makeDismissOctokit({
        reviews: baseReview,
        issueComments: [
          {
            id: 701,
            user: { login: "github-actions[bot]" },
            body: activeStandalone,
          },
        ],
      });
      const res = await dismissStaleLoupeRequestChanges(
        octokit,
        REF,
        makeLogger(),
        { runHeadSha: SHA_HEAD },
      );
      expect(res).toEqual({
        dismissedReviewIds: [],
        skippedReason: "preserved-blockers",
      });
      expect(dismissReview).not.toHaveBeenCalled();

      const staleStandalone = `<!-- loupe:summary:stale -->\n${activeStandalone}`;
      const { octokit: octokit2, dismissReview: dismiss2 } = makeDismissOctokit(
        {
          reviews: baseReview,
          issueComments: [
            {
              id: 702,
              user: { login: "github-actions[bot]" },
              body: staleStandalone,
            },
          ],
        },
      );
      const res2 = await dismissStaleLoupeRequestChanges(
        octokit2,
        REF,
        makeLogger(),
        { runHeadSha: SHA_HEAD },
      );
      expect(res2).toEqual({ dismissedReviewIds: [70] });
      expect(dismiss2).toHaveBeenCalledTimes(1);
    }
  });

  it("fails open on pulls.dismissReview 403/422/network errors, warns, and continues to remaining reviews", async () => {
    const logger = makeLogger();
    const { octokit, dismissReview } = makeDismissOctokit({
      reviews: [
        {
          id: 80,
          state: "CHANGES_REQUESTED",
          user: { login: "github-actions[bot]" },
          body: makeMarker("backend", SHA_OLD),
        },
        {
          id: 81,
          state: "CHANGES_REQUESTED",
          user: { login: "github-actions[bot]" },
          body: makeMarker("security", SHA_OLD),
        },
        {
          id: 82,
          state: "CHANGES_REQUESTED",
          user: { login: "github-actions[bot]" },
          body: makeMarker("tests", SHA_OLD),
        },
      ],
      dismissImpl: async ({ review_id }) => {
        if (review_id === 80) {
          throw Object.assign(new Error("Resource not accessible"), {
            status: 403,
          });
        }
        if (review_id === 81) {
          throw Object.assign(new Error("Validation Failed"), { status: 422 });
        }
        return { data: { state: "DISMISSED" } };
      },
    });

    const res = await dismissStaleLoupeRequestChanges(octokit, REF, logger, {
      runHeadSha: SHA_HEAD,
    });

    expect(res).toEqual({ dismissedReviewIds: [82] });
    expect(dismissReview).toHaveBeenCalledTimes(3);
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });
});

import type { Logger } from "@loupe/logger";
import type { Octokit } from "@octokit/rest";
import { describe, expect, it, vi } from "vitest";

import {
  assembleCombinedSummary,
  clearScopeClearedStandaloneSummary,
  cleanupStrandedThreads,
  dismissStaleLoupeRequestChanges,
  encodeSummaryRow,
  getLastReviewed,
  isAnyCombinedSummaryMarker,
  isCombinedSummaryMarkerLine,
  listOpenLoupeFindings,
  listResolvedLoupeFindings,
  makeBaselineResetMarker,
  makeBlockerUpgradeMarker,
  makeCombinedSummaryMarker,
  makeMarker,
  makeReviewMarker,
  makeSummaryMarker,
  normalizeCommentScope,
  parseBlockerUpgradeMarker,
  parseLoupeReviewMarker,
  parseTrustedCombinedSummary,
  postReview,
  SCOPE_CLEARED_STUB_MARKER,
  submitRequestChangesReview,
  upsertCombinedSummary,
  type CombinedSectionEntry,
  type PullHistory,
} from "../src/github";
import { carriedCountsFromCombinedSummary } from "../src/check-run";
import { produceReview, publishReview } from "../src/index";
import { parseFindingMarker } from "../src/threads";
import { harvestPullRequestOutcomes } from "../src/scorecard";

const UNSCOPED_COMBINED_MARKER = "<!-- loupe:summary:combined -->";

const REF = { owner: "acme", repo: "monorepo", pull_number: 77 };
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);

function makeLogger(): Logger {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(),
    flush: vi.fn(),
  } as unknown as Logger;
}

function makeSection(
  reviewer: string,
  sha: string,
  opts: { readonly blockers?: number; readonly scope?: string } = {},
): CombinedSectionEntry {
  const blockers = opts.blockers ?? 0;
  const row = {
    verdict: blockers > 0 ? `🔴 ${blockers}` : "✅ No issues",
    scope: "1 file",
    sha,
    blockers,
    warnings: 0,
    nits: 0,
    ...(blockers === 0 ? { clean: true } : {}),
  };
  const content = [
    `### ${reviewer}`,
    "",
    blockers > 0 ? "Found a blocker." : "Looks good.",
    "",
    encodeSummaryRow(row),
    makeSummaryMarker(reviewer, sha, opts.scope),
  ].join("\n");
  return { reviewer, row, content };
}

describe("commentScope isolation", () => {
  it("validates commentScope slugs and formats scoped combined markers", () => {
    expect(normalizeCommentScope(undefined)).toBeUndefined();
    expect(normalizeCommentScope("   ")).toBeUndefined();
    expect(normalizeCommentScope("frontend_v2.0-rc1")).toBe(
      "frontend_v2.0-rc1",
    );
    expect(() => normalizeCommentScope("bad:scope")).toThrow(
      /Invalid commentScope/,
    );
    expect(() => normalizeCommentScope("combined")).toThrow(
      /Invalid commentScope/,
    );
    expect(() => normalizeCommentScope("STALE")).toThrow(
      /Invalid commentScope/,
    );
    expect(() => normalizeCommentScope("summary")).toThrow(
      /Invalid commentScope/,
    );
    expect(() => normalizeCommentScope("review")).toThrow(
      /Invalid commentScope/,
    );
    expect(() => normalizeCommentScope("blocker-upgrade")).toThrow(
      /Invalid commentScope/,
    );

    expect(makeCombinedSummaryMarker()).toBe(UNSCOPED_COMBINED_MARKER);
    expect(makeCombinedSummaryMarker("frontend")).toBe(
      "<!-- loupe:summary:combined:frontend -->",
    );

    expect(isCombinedSummaryMarkerLine(UNSCOPED_COMBINED_MARKER)).toBe(true);
    expect(
      isCombinedSummaryMarkerLine(UNSCOPED_COMBINED_MARKER, "frontend"),
    ).toBe(false);
    expect(
      isCombinedSummaryMarkerLine(
        "<!-- loupe:summary:combined:frontend -->",
        "frontend",
      ),
    ).toBe(true);
    expect(
      isCombinedSummaryMarkerLine(
        "<!-- loupe:summary:combined:frontend -->",
        "backend",
      ),
    ).toBe(false);
    expect(isAnyCombinedSummaryMarker(UNSCOPED_COMBINED_MARKER)).toBe(true);
    expect(
      isAnyCombinedSummaryMarker(
        "heading\n\n<!-- loupe:summary:combined:api -->",
      ),
    ).toBe(true);
    expect(isAnyCombinedSummaryMarker("no marker here")).toBe(false);
  });

  it("renders scoped combined summary heading and parses scopes strictly vs wildcard", () => {
    const unscoped = assembleCombinedSummary([makeSection("code", SHA_A)], REF);
    expect(unscoped).toContain("## 🔍 Loupe review · ✅ No issues");
    expect(unscoped).not.toContain("Loupe review (");

    const scoped = assembleCombinedSummary(
      [makeSection("code", SHA_A, { scope: "frontend" })],
      REF,
      { scope: "frontend" },
    );
    expect(scoped).toContain("## 🔍 Loupe review (frontend) · ✅ No issues");

    const unscopedMarked = `${unscoped}\n\n${makeCombinedSummaryMarker()}`;
    const scopedMarked = `${scoped}\n\n${makeCombinedSummaryMarker("frontend")}`;

    expect(parseTrustedCombinedSummary(unscopedMarked)).toEqual({});
    expect(
      parseTrustedCombinedSummary(unscopedMarked, "frontend"),
    ).toBeUndefined();
    expect(parseTrustedCombinedSummary(scopedMarked)).toBeUndefined();
    expect(
      parseTrustedCombinedSummary(scopedMarked, "backend"),
    ).toBeUndefined();
    expect(parseTrustedCombinedSummary(scopedMarked, "frontend")).toMatchObject(
      {
        scope: "frontend",
      },
    );
    expect(parseTrustedCombinedSummary(scopedMarked, "*")).toMatchObject({
      scope: "frontend",
    });
    expect(parseTrustedCombinedSummary(unscopedMarked, "*")).toEqual({});
  });

  it("isolates upsertCombinedSummary across scopes without overwriting, minimizing, or leaking retained markers", async () => {
    const comments: {
      id: number;
      node_id: string;
      body: string;
      user: { login: string };
    }[] = [];
    let nextId = 100;
    const graphql = vi.fn(async () => ({}));
    const octokit = {
      users: {
        getAuthenticated: vi.fn(async () => ({
          data: { login: "loupe-bot[bot]" },
        })),
      },
      issues: {
        listComments: vi.fn(async () => ({
          data: comments.map((c) => ({ ...c })),
        })),
        createComment: vi.fn(async (params: { body: string }) => {
          const id = ++nextId;
          comments.push({
            id,
            node_id: `IC_${id}`,
            body: params.body,
            user: { login: "loupe-bot[bot]" },
          });
          return { data: { id } };
        }),
        updateComment: vi.fn(
          async (params: { comment_id: number; body: string }) => {
            const target = comments.find((c) => c.id === params.comment_id);
            if (target) target.body = params.body;
            return { data: { id: params.comment_id } };
          },
        ),
      },
      paginate: vi.fn(
        async (
          fn: (p: Record<string, unknown>) => Promise<{ data: unknown[] }>,
          params: Record<string, unknown>,
        ) => {
          const res = await fn(params);
          return res.data;
        },
      ),
      graphql,
    } as unknown as Octokit;

    // 1. Scope "frontend" creates its own combined summary.
    const feBody1 = assembleCombinedSummary(
      [makeSection("code", SHA_A, { scope: "frontend", blockers: 1 })],
      REF,
      { scope: "frontend" },
    );
    await upsertCombinedSummary(octokit, REF, feBody1, {
      scope: "frontend",
      createdReviewIds: [501],
    });
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toContain("## 🔍 Loupe review (frontend)");
    expect(comments[0]?.body).toContain(
      "<!-- loupe:summary:combined:frontend -->",
    );
    expect(comments[0]?.body).toContain(
      `<!-- loupe:summary:frontend:code sha=${SHA_A} -->`,
    );

    // 2. Scope "backend" creates an independent second combined summary without
    // touching, minimizing, or inheriting markers from "frontend".
    const beBody1 = assembleCombinedSummary(
      [makeSection("code", SHA_B, { scope: "backend" })],
      REF,
      { scope: "backend" },
    );
    await upsertCombinedSummary(octokit, REF, beBody1, {
      scope: "backend",
      createdReviewIds: [601],
    });
    expect(comments).toHaveLength(2);
    expect(comments[0]?.body).not.toContain("<!-- loupe:summary:stale -->");
    expect(comments[1]?.body).toContain("## 🔍 Loupe review (backend)");
    expect(comments[1]?.body).toContain(
      "<!-- loupe:summary:combined:backend -->",
    );
    expect(comments[1]?.body).toContain(
      `<!-- loupe:summary:backend:code sha=${SHA_B} -->`,
    );
    expect(comments[1]?.body).not.toContain("frontend:code");
    expect(comments[1]?.body).not.toContain("501");
    expect(graphql).not.toHaveBeenCalled();

    // 3. Unscoped upsert creates a third independent summary and does not touch
    // either scoped summary or absorb their markers.
    const unscopedBody = assembleCombinedSummary(
      [makeSection("code", SHA_C)],
      REF,
    );
    await upsertCombinedSummary(octokit, REF, unscopedBody);
    expect(comments).toHaveLength(3);
    expect(comments[2]?.body).toContain(UNSCOPED_COMBINED_MARKER);
    expect(comments[2]?.body).not.toContain("frontend:code");
    expect(comments[2]?.body).not.toContain("backend:code");
    expect(graphql).not.toHaveBeenCalled();

    // 4. Updating "frontend" updates ONLY comment 0 in place and keeps its scoped heading.
    const feBody2 = assembleCombinedSummary(
      [makeSection("code", SHA_C, { scope: "frontend" })],
      REF,
      { scope: "frontend" },
    );
    await upsertCombinedSummary(octokit, REF, feBody2, { scope: "frontend" });
    expect(comments).toHaveLength(3);
    expect(comments[0]?.body).toContain(
      "## 🔍 Loupe review (frontend) · ✅ No issues",
    );
    expect(comments[0]?.body).toContain(
      `<!-- loupe:summary:frontend:code sha=${SHA_C} -->`,
    );
    expect(comments[0]?.body).toContain("501");
    expect(comments[1]?.body).toContain(
      `<!-- loupe:summary:backend:code sha=${SHA_B} -->`,
    );
  });

  it("isolates per-reviewer getLastReviewed baselines and resets across scopes sharing reviewer names", async () => {
    const history: PullHistory = {
      self: "loupe-bot[bot]",
      issueComments: [
        {
          user: { login: "loupe-bot[bot]" },
          created_at: "2026-01-01T00:00:00Z",
          body: [
            "## 🔍 Loupe review (frontend) · ✅ No issues",
            makeSummaryMarker("code", SHA_A, "frontend"),
            makeCombinedSummaryMarker("frontend"),
          ].join("\n\n"),
        },
        {
          user: { login: "loupe-bot[bot]" },
          created_at: "2026-01-01T00:01:00Z",
          body: [
            "## 🔍 Loupe review (backend) · ✅ No issues",
            makeSummaryMarker("code", SHA_B, "backend"),
            makeCombinedSummaryMarker("backend"),
          ].join("\n\n"),
        },
        {
          user: { login: "loupe-bot[bot]" },
          created_at: "2026-01-01T00:02:00Z",
          body: [
            "## 🔍 Loupe review · ✅ No issues",
            makeSummaryMarker("code", SHA_C),
            makeCombinedSummaryMarker(),
          ].join("\n\n"),
        },
      ],
      reviews: Promise.resolve([]),
    };
    const dummyOctokit = {} as unknown as Octokit;

    expect(
      await getLastReviewed(dummyOctokit, REF, "code", history, "frontend"),
    ).toEqual({ sha: SHA_A, unknown: false });
    expect(
      await getLastReviewed(dummyOctokit, REF, "code", history, "backend"),
    ).toEqual({ sha: SHA_B, unknown: false });
    expect(await getLastReviewed(dummyOctokit, REF, "code", history)).toEqual({
      sha: SHA_C,
      unknown: false,
    });
    // A brand-new scope with no history must not inherit unscoped or sibling baselines.
    expect(
      await getLastReviewed(dummyOctokit, REF, "code", history, "infra"),
    ).toEqual({ unknown: false });

    // A baseline reset in "frontend" clears only "frontend", never "backend" or unscoped.
    const historyWithReset: PullHistory = {
      self: "loupe-bot[bot]",
      issueComments: [
        ...history.issueComments,
        {
          user: { login: "loupe-bot[bot]" },
          created_at: "2026-01-01T00:03:00Z",
          body: [
            "## 🔍 Loupe review (frontend) · ➖ Not run",
            makeBaselineResetMarker("code", "frontend"),
            makeCombinedSummaryMarker("frontend"),
          ].join("\n\n"),
        },
      ],
      reviews: Promise.resolve([]),
    };
    expect(
      await getLastReviewed(
        dummyOctokit,
        REF,
        "code",
        historyWithReset,
        "frontend",
      ),
    ).toEqual({ unknown: false });
    expect(
      await getLastReviewed(
        dummyOctokit,
        REF,
        "code",
        historyWithReset,
        "backend",
      ),
    ).toEqual({ sha: SHA_B, unknown: false });
    expect(
      await getLastReviewed(dummyOctokit, REF, "code", historyWithReset),
    ).toEqual({ sha: SHA_C, unknown: false });
  });

  it("recognizes scoped combined and standalone summaries in scorecard harvesting", async () => {
    const scopedCombined = [
      "## 🔍 Loupe review (frontend) · ⚠️ Failed",
      "",
      "<!-- loupe:section:code:start -->",
      "### code",
      encodeSummaryRow({
        verdict: "⚠️ Failed",
        scope: "-",
        failed: true,
      }),
      "<!-- loupe:section:code:end -->",
      "",
      makeCombinedSummaryMarker("frontend"),
    ].join("\n");

    const scopedStandalone = [
      "## 🔍 Loupe review · ⚠️ degraded",
      makeSummaryMarker("migrations", SHA_A, "backend"),
    ].join("\n\n");

    const graphql = vi.fn(async () => ({
      repository: {
        pullRequests: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            {
              number: 77,
              title: "feat: multi-subrepo",
              state: "OPEN",
              url: "https://github.com/acme/monorepo/pull/77",
              createdAt: "2026-04-01T00:00:00Z",
              mergedAt: null,
              comments: {
                nodes: [
                  {
                    body: scopedCombined,
                    author: { __typename: "Bot", login: "loupe-bot" },
                  },
                  {
                    body: scopedStandalone,
                    author: { __typename: "Bot", login: "loupe-bot" },
                  },
                ],
              },
              reviewThreads: { nodes: [] },
            },
          ],
        },
      },
    }));

    const prs = await harvestPullRequestOutcomes(
      { graphql } as unknown as Octokit,
      { owner: "acme", repo: "monorepo", limit: 5 },
    );
    expect(prs).toHaveLength(1);
    expect(prs[0]?.loupeReviewed).toBe(true);
    expect(prs[0]?.failedReviewers).toEqual(["code"]);
    expect(prs[0]?.degradedReviewers).toEqual(["migrations"]);
  });

  it("scopes dismissStaleLoupeRequestChanges so clearing scope A dismisses only scope A's review and never scope B's", async () => {
    const logger = makeLogger();
    const dismissedIds: number[] = [];

    // Build two real scoped summaries via upsertCombinedSummary first so their
    // protected state footers record distinct reviewIds: 111 (frontend) & 222 (backend).
    const storedComments: {
      id: number;
      node_id: string;
      body: string;
      user: { login: string };
    }[] = [];
    let nextId = 10;
    const baseOctokit = {
      users: {
        getAuthenticated: vi.fn(async () => ({
          data: { login: "loupe-bot[bot]" },
        })),
      },
      issues: {
        listComments: vi.fn(async () => ({
          data: storedComments.map((c) => ({ ...c })),
        })),
        createComment: vi.fn(async (params: { body: string }) => {
          const id = ++nextId;
          storedComments.push({
            id,
            node_id: `IC_${id}`,
            body: params.body,
            user: { login: "loupe-bot[bot]" },
          });
          return { data: { id } };
        }),
        updateComment: vi.fn(
          async (params: { comment_id: number; body: string }) => {
            const target = storedComments.find(
              (c) => c.id === params.comment_id,
            );
            if (target) target.body = params.body;
            return { data: { id: params.comment_id } };
          },
        ),
      },
      pulls: {
        get: vi.fn(async () => ({
          data: {
            state: "open",
            merged: false,
            head: { sha: SHA_B },
          },
        })),
        listReviews: vi.fn(async () => ({
          data: [
            {
              id: 111,
              state: "CHANGES_REQUESTED",
              user: { login: "loupe-bot[bot]" },
              body: "",
            },
            {
              id: 222,
              state: "CHANGES_REQUESTED",
              user: { login: "loupe-bot[bot]" },
              body: "",
            },
          ],
        })),
        listCommentsForReview: vi.fn(async () => ({ data: [] })),
        dismissReview: vi.fn(async (params: { review_id: number }) => {
          dismissedIds.push(params.review_id);
          return { data: { id: params.review_id } };
        }),
      },
      paginate: vi.fn(
        async (
          fn: (p: Record<string, unknown>) => Promise<{ data: unknown[] }>,
          params: Record<string, unknown>,
        ) => {
          const res = await fn(params);
          return res.data;
        },
      ),
      graphql: vi.fn(async () => ({
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        },
      })),
    } as unknown as Octokit;

    // Frontend initially blocks (review 111), backend blocks (review 222).
    await upsertCombinedSummary(
      baseOctokit,
      REF,
      assembleCombinedSummary(
        [makeSection("code", SHA_A, { scope: "frontend", blockers: 1 })],
        REF,
        { scope: "frontend" },
      ),
      { scope: "frontend", createdReviewIds: [111] },
    );
    await upsertCombinedSummary(
      baseOctokit,
      REF,
      assembleCombinedSummary(
        [makeSection("code", SHA_A, { scope: "backend", blockers: 1 })],
        REF,
        { scope: "backend" },
      ),
      { scope: "backend", createdReviewIds: [222] },
    );

    // Frontend re-runs cleanly at SHA_B (retaining reviewId 111 in its footer).
    const feClean = await upsertCombinedSummary(
      baseOctokit,
      REF,
      assembleCombinedSummary(
        [makeSection("code", SHA_B, { scope: "frontend" })],
        REF,
        { scope: "frontend" },
      ),
      { scope: "frontend" },
    );

    // Scoped dismissal for "frontend" dismisses ONLY review 111, never backend's 222.
    const feDismiss = await dismissStaleLoupeRequestChanges(
      baseOctokit,
      REF,
      logger,
      {
        runHeadSha: SHA_B,
        hasActiveBlockers: false,
        degraded: false,
        incomplete: false,
        scope: "frontend",
        combinedSummaryBody: feClean.body,
        requireCombinedSummary: true,
      },
    );
    expect(feDismiss).toEqual({ dismissedReviewIds: [111] });
    expect(dismissedIds).toEqual([111]);

    // Unscoped dismissal checks ALL scoped summaries and blocks because backend
    // still records 1 blocker.
    const unscopedDismiss = await dismissStaleLoupeRequestChanges(
      baseOctokit,
      REF,
      logger,
      {
        runHeadSha: SHA_B,
        hasActiveBlockers: false,
        degraded: false,
        incomplete: false,
      },
    );
    expect(unscopedDismiss.dismissedReviewIds).toEqual([]);
    expect(unscopedDismiss.skippedReason).toBeDefined();
    expect(dismissedIds).toEqual([111]);

    // Scoped dismissal for a scope that has no recorded reviews skips cleanly.
    const infraClean = await upsertCombinedSummary(
      baseOctokit,
      REF,
      assembleCombinedSummary(
        [makeSection("code", SHA_B, { scope: "infra" })],
        REF,
        { scope: "infra" },
      ),
      { scope: "infra" },
    );
    const infraDismiss = await dismissStaleLoupeRequestChanges(
      baseOctokit,
      REF,
      logger,
      {
        runHeadSha: SHA_B,
        hasActiveBlockers: false,
        degraded: false,
        incomplete: false,
        scope: "infra",
        combinedSummaryBody: infraClean.body,
        requireCombinedSummary: true,
      },
    );
    expect(infraDismiss).toEqual({
      dismissedReviewIds: [],
      skippedReason: "no-scoped-loupe-reviews",
    });
    expect(dismissedIds).toEqual([111]);
  });

  it("prevents an unscoped Action run from dismissing a sibling scoped workflow's CHANGES_REQUESTED review", async () => {
    const logger = makeLogger();
    const dismissedIds: number[] = [];
    const unscopedSummary = [
      assembleCombinedSummary([makeSection("code", SHA_B)], REF),
      makeCombinedSummaryMarker(),
    ].join("\n\n");

    const octokit = {
      users: {
        getAuthenticated: vi.fn(async () => ({
          data: { login: "loupe-bot[bot]" },
        })),
      },
      issues: {
        listComments: vi.fn(async () => ({
          data: [
            {
              id: 1,
              user: { login: "loupe-bot[bot]" },
              created_at: "2026-01-01T00:00:00Z",
              body: unscopedSummary,
            },
          ],
        })),
      },
      pulls: {
        get: vi.fn(async () => ({
          data: { state: "open", merged: false, head: { sha: SHA_B } },
        })),
        listReviews: vi.fn(async () => ({
          data: [
            {
              id: 301,
              state: "CHANGES_REQUESTED",
              user: { login: "loupe-bot[bot]" },
              body: makeReviewMarker("code", SHA_A, "frontend"),
            },
            {
              id: 302,
              state: "CHANGES_REQUESTED",
              user: { login: "loupe-bot[bot]" },
              body: `Blockers remain.\n\n${makeBlockerUpgradeMarker("backend")}`,
            },
            {
              id: 303,
              state: "CHANGES_REQUESTED",
              user: { login: "loupe-bot[bot]" },
              body: "",
            },
            {
              id: 304,
              state: "CHANGES_REQUESTED",
              user: { login: "loupe-bot[bot]" },
              body: makeReviewMarker("code", SHA_A),
            },
          ],
        })),
        listCommentsForReview: vi.fn(async (params: { review_id: number }) => ({
          data:
            params.review_id === 303
              ? [
                  {
                    body: `🔴 Blocker\n\n${makeMarker("code", SHA_A, "api")}`,
                  },
                ]
              : [],
        })),
        dismissReview: vi.fn(async (params: { review_id: number }) => {
          dismissedIds.push(params.review_id);
          return { data: { id: params.review_id } };
        }),
      },
      paginate: vi.fn(
        async (
          fn: (p: Record<string, unknown>) => Promise<{ data: unknown[] }>,
          params: Record<string, unknown>,
        ) => {
          const res = await fn(params);
          return res.data;
        },
      ),
      graphql: vi.fn(async () => ({
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        },
      })),
    } as unknown as Octokit;

    const result = await dismissStaleLoupeRequestChanges(octokit, REF, logger, {
      runHeadSha: SHA_B,
      hasActiveBlockers: false,
      degraded: false,
      incomplete: false,
      combinedSummaryBody: unscopedSummary,
      requireCombinedSummary: true,
    });

    // Only unscoped review 304 may be dismissed; scoped reviews 301, 302, 303 stay active.
    expect(result).toEqual({ dismissedReviewIds: [304] });
    expect(dismissedIds).toEqual([304]);
  });

  it("isolates inline thread ownership in cleanupStrandedThreads and listOpenLoupeFindings across scopes", async () => {
    const logger = makeLogger();
    const resolvedThreadIds: string[] = [];
    const threads = [
      {
        id: "T_FE",
        isResolved: false,
        viewerCanResolve: true,
        path: "frontend/app.ts",
        line: 10,
        comments: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            {
              databaseId: 1001,
              body: `🔴 **Bug**: FE bug\n\n${makeMarker("code", SHA_A, "frontend")}`,
              author: { login: "loupe-bot" },
            },
          ],
        },
      },
      {
        id: "T_BE",
        isResolved: false,
        viewerCanResolve: true,
        path: "backend/server.ts",
        line: 20,
        comments: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            {
              databaseId: 1002,
              body: `🔴 **Bug**: BE bug\n\n${makeMarker("code", SHA_A, "backend")}`,
              author: { login: "loupe-bot" },
            },
          ],
        },
      },
      {
        id: "T_UNSCOPED",
        isResolved: false,
        viewerCanResolve: true,
        path: "shared/util.ts",
        line: 30,
        comments: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            {
              databaseId: 1003,
              body: `🟡 **Warn**: Shared warn\n\n${makeMarker("code", SHA_A)}`,
              author: { login: "loupe-bot" },
            },
          ],
        },
      },
    ];

    const octokit = {
      pulls: { get: vi.fn(async () => ({ data: { head: { sha: SHA_B } } })) },
      users: {
        getAuthenticated: vi.fn(async () => ({
          data: { login: "loupe-bot[bot]" },
        })),
      },
      graphql: vi.fn(async (query: string, vars: { threadId?: string }) => {
        if (query.includes("resolveReviewThread") && vars.threadId) {
          resolvedThreadIds.push(vars.threadId);
          return { resolveReviewThread: { thread: { isResolved: true } } };
        }
        return {
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: threads,
              },
            },
          },
        };
      }),
    } as unknown as Octokit;

    const feOpen = await listOpenLoupeFindings(
      octokit,
      REF,
      SHA_B,
      new Set(["code"]),
      { scope: "frontend", matchScopeExactly: true },
    );
    expect(feOpen.map((f) => f.path)).toEqual(["frontend/app.ts"]);

    const unscopedOpen = await listOpenLoupeFindings(
      octokit,
      REF,
      SHA_B,
      new Set(["code"]),
      { scope: undefined, matchScopeExactly: true },
    );
    expect(unscopedOpen.map((f) => f.path)).toEqual(["shared/util.ts"]);

    // An empty-scope cleanup for "frontend" resolves only "frontend"'s thread,
    // never touching "backend" or unscoped threads for the same reviewer name.
    await cleanupStrandedThreads(octokit, REF, new Set<string>(), logger, {
      reviewerName: "code",
      commentScope: "frontend",
      priorComments: "resolve",
      clearedReason: "file no longer changed in this PR",
      headSha: SHA_B,
    });
    expect(resolvedThreadIds).toEqual(["T_FE"]);
  });

  it("preserves newer same-scope standalone baselines and resets during scoped upsertCombinedSummary", async () => {
    const comments: {
      id: number;
      node_id: string;
      body: string;
      created_at: string;
      updated_at: string;
      user: { login: string };
    }[] = [
      {
        id: 10,
        node_id: "IC_10",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
        user: { login: "loupe-bot[bot]" },
        body: [
          assembleCombinedSummary(
            [
              makeSection("code", SHA_A, { scope: "frontend" }),
              makeSection("security", SHA_A, { scope: "frontend" }),
              makeSection("migrations", SHA_A, { scope: "frontend" }),
            ],
            REF,
            { scope: "frontend" },
          ),
          makeCombinedSummaryMarker("frontend"),
        ].join("\n\n"),
      },
      // Newer standalone CLI run for "frontend" updated "security" to SHA_B.
      {
        id: 11,
        node_id: "IC_11",
        created_at: "2026-01-01T00:05:00Z",
        updated_at: "2026-01-01T00:05:00Z",
        user: { login: "loupe-bot[bot]" },
        body: [
          "## 🔍 Loupe review · ✅ No issues",
          makeSummaryMarker("security", SHA_B, "frontend"),
        ].join("\n\n"),
      },
      // Newer standalone CLI run for "frontend" reset "migrations".
      {
        id: 12,
        node_id: "IC_12",
        created_at: "2026-01-01T00:06:00Z",
        updated_at: "2026-01-01T00:06:00Z",
        user: { login: "loupe-bot[bot]" },
        body: [
          "## 🔍 Loupe review · ➖ Not run",
          makeBaselineResetMarker("migrations", "frontend"),
        ].join("\n\n"),
      },
      // Newer standalone CLI run for sibling "backend" must be ignored.
      {
        id: 13,
        node_id: "IC_13",
        created_at: "2026-01-01T00:07:00Z",
        updated_at: "2026-01-01T00:07:00Z",
        user: { login: "loupe-bot[bot]" },
        body: [
          "## 🔍 Loupe review · ✅ No issues",
          makeSummaryMarker("security", SHA_C, "backend"),
        ].join("\n\n"),
      },
    ];
    const octokit = {
      users: {
        getAuthenticated: vi.fn(async () => ({
          data: { login: "loupe-bot[bot]" },
        })),
      },
      issues: {
        listComments: vi.fn(async () => ({
          data: comments.map((c) => ({ ...c })),
        })),
        updateComment: vi.fn(
          async (params: { comment_id: number; body: string }) => {
            const target = comments.find((c) => c.id === params.comment_id);
            if (target) target.body = params.body;
            return { data: { id: params.comment_id } };
          },
        ),
        createComment: vi.fn(),
      },
      paginate: vi.fn(
        async (
          fn: (p: Record<string, unknown>) => Promise<{ data: unknown[] }>,
          params: Record<string, unknown>,
        ) => {
          const res = await fn(params);
          return res.data;
        },
      ),
      graphql: vi.fn(async () => ({})),
    } as unknown as Octokit;

    // A partial combined run for "frontend" containing only "code" must retain
    // "security" at SHA_B (not SHA_A!), drop reset "migrations", and ignore "backend".
    const updated = await upsertCombinedSummary(
      octokit,
      REF,
      assembleCombinedSummary(
        [makeSection("code", SHA_C, { scope: "frontend" })],
        REF,
        { scope: "frontend" },
      ),
      { scope: "frontend" },
    );

    expect(updated.body).toContain(
      `<!-- loupe:summary:frontend:security sha=${SHA_B} -->`,
    );
    expect(updated.body).not.toContain(
      `<!-- loupe:summary:frontend:security sha=${SHA_A} -->`,
    );
    expect(updated.body).not.toContain("frontend:migrations sha=");
    expect(updated.body).not.toContain("backend:security");
  });

  it("prevents review creation recovery in postReview and submitRequestChangesReview from claiming a sibling scope's review", async () => {
    const logger = makeLogger();
    const createdUpgradeBodies: string[] = [];
    const createdUpgradeIds: number[] = [];
    let upgradeAttempt = 0;

    // 1. submitRequestChangesReview recovery: a sibling "backend" blocker-upgrade
    // review already exists on SHA_B. A transient failure on attempt 1 for "frontend"
    // must NOT claim backend's review 801; it must create a new "frontend" review 802.
    const upgradeOctokit = {
      users: {
        getAuthenticated: vi.fn(async () => ({
          data: { login: "loupe-bot[bot]" },
        })),
      },
      pulls: {
        createReview: vi.fn(async (params: { body?: string }) => {
          upgradeAttempt += 1;
          createdUpgradeBodies.push(params.body ?? "");
          if (upgradeAttempt === 1) {
            throw Object.assign(new Error("502 Bad Gateway"), { status: 502 });
          }
          return { data: { id: 802 } };
        }),
        listReviews: vi.fn(async () => ({
          data: [
            {
              id: 801,
              state: "CHANGES_REQUESTED",
              commit_id: SHA_B,
              user: { login: "loupe-bot[bot]" },
              body: makeBlockerUpgradeMarker("backend"),
            },
          ],
        })),
      },
      paginate: vi.fn(
        async (
          fn: (p: Record<string, unknown>) => Promise<{ data: unknown[] }>,
          params: Record<string, unknown>,
        ) => {
          const res = await fn(params);
          return res.data;
        },
      ),
    } as unknown as Octokit;

    const ok = await submitRequestChangesReview(
      upgradeOctokit,
      REF,
      SHA_B,
      makeBlockerUpgradeMarker("frontend"),
      logger,
      (id) => createdUpgradeIds.push(id),
      "frontend",
    );
    expect(ok).toBe(true);
    expect(upgradeAttempt).toBe(2);
    expect(createdUpgradeIds).toEqual([802]);
    expect(createdUpgradeBodies[0]).toBe(makeBlockerUpgradeMarker("frontend"));

    // 2. postReview batch recovery: a sibling "backend" review for reviewer "code"
    // already landed on SHA_B. A transient failure on attempt 1 for "frontend" must
    // NOT claim backend's review 901; it must retry and create "frontend" review 902.
    let postAttempt = 0;
    const postReviewIds: number[] = [];
    const postBodies: string[] = [];
    const postOctokit = {
      users: {
        getAuthenticated: vi.fn(async () => ({
          data: { login: "loupe-bot[bot]" },
        })),
      },
      pulls: {
        createReview: vi.fn(async (params: { body?: string }) => {
          postAttempt += 1;
          postBodies.push(params.body ?? "");
          if (postAttempt === 1) {
            throw Object.assign(new Error("502 Bad Gateway"), { status: 502 });
          }
          return { data: { id: 902 } };
        }),
        listReviews: vi.fn(async () => ({
          data: [
            {
              id: 901,
              state: "CHANGES_REQUESTED",
              commit_id: SHA_B,
              user: { login: "loupe-bot[bot]" },
              body: makeReviewMarker("code", SHA_B, "backend"),
            },
          ],
        })),
        listCommentsForReview: vi.fn(async () => ({
          data: [
            {
              path: "src/app.ts",
              line: 5,
              side: "RIGHT",
              body: `🔴 **Bug**: same path\n\n${makeMarker("code", SHA_B, "backend")}`,
            },
          ],
        })),
      },
      paginate: vi.fn(
        async (
          fn: (p: Record<string, unknown>) => Promise<{ data: unknown[] }>,
          params: Record<string, unknown>,
        ) => {
          const res = await fn(params);
          return res.data;
        },
      ),
      graphql: vi.fn(async () => ({
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        },
      })),
    } as unknown as Octokit;

    await postReview(
      postOctokit,
      REF,
      {
        summary: "Found a blocker.",
        findings: [
          {
            path: "src/app.ts",
            line: 5,
            severity: "blocker",
            title: "same path",
            body: "Detailed explanation.",
          },
        ],
        concerns: [],
        highlights: [],
      },
      [
        {
          path: "src/app.ts",
          line: 5,
          severity: "blocker",
          title: "same path",
          body: "Detailed explanation.",
        },
      ],
      [],
      logger,
      {
        headSha: SHA_B,
        fileCount: 1,
        reviewerName: "code",
        commentScope: "frontend",
        deferSummary: true,
        onPublishMeta: (meta) =>
          postReviewIds.push(...(meta.createdRequestChangesReviewIds ?? [])),
      },
    );
    expect(postAttempt).toBe(2);
    expect(postReviewIds).toEqual([902]);
    expect(postBodies[0]).toBe(makeReviewMarker("code", SHA_B, "frontend"));
  });

  it("supports valid scope slugs prefixed with reserved words (stale-api, combined.docs) in dismissal and scorecard", async () => {
    const logger = makeLogger();
    const staleApiStandalone = [
      "## 🔍 Loupe review · 🔴 1 blocker",
      "### Findings",
      "Unanchored blocker remains.",
      makeSummaryMarker("code", SHA_B, "stale-api"),
    ].join("\n\n");
    const combinedDocsStandalone = [
      "## 🔍 Loupe review · ⚠️ degraded",
      makeSummaryMarker("docs", SHA_B, "combined.docs"),
    ].join("\n\n");

    // 1. PR-wide dismissal must recognize the blocking standalone summary for
    // scope "stale-api" and refuse to dismiss the CHANGES_REQUESTED review.
    const dismissedIds: number[] = [];
    const octokit = {
      users: {
        getAuthenticated: vi.fn(async () => ({
          data: { login: "loupe-bot[bot]" },
        })),
      },
      issues: {
        listComments: vi.fn(async () => ({
          data: [
            {
              id: 50,
              created_at: "2026-01-01T00:00:00Z",
              user: { login: "loupe-bot[bot]" },
              body: staleApiStandalone,
            },
          ],
        })),
      },
      pulls: {
        get: vi.fn(async () => ({
          data: { state: "open", merged: false, head: { sha: SHA_B } },
        })),
        listReviews: vi.fn(async () => ({
          data: [
            {
              id: 701,
              state: "CHANGES_REQUESTED",
              user: { login: "loupe-bot[bot]" },
              body: makeReviewMarker("code", SHA_B, "stale-api"),
            },
          ],
        })),
        listCommentsForReview: vi.fn(async () => ({ data: [] })),
        dismissReview: vi.fn(async (params: { review_id: number }) => {
          dismissedIds.push(params.review_id);
          return { data: { id: params.review_id } };
        }),
      },
      paginate: vi.fn(
        async (
          fn: (p: Record<string, unknown>) => Promise<{ data: unknown[] }>,
          params: Record<string, unknown>,
        ) => {
          const res = await fn(params);
          return res.data;
        },
      ),
      graphql: vi.fn(async () => ({
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        },
      })),
    } as unknown as Octokit;

    const dismissResult = await dismissStaleLoupeRequestChanges(
      octokit,
      REF,
      logger,
      {
        runHeadSha: SHA_B,
        hasActiveBlockers: false,
        degraded: false,
        incomplete: false,
      },
    );
    expect(dismissResult.dismissedReviewIds).toEqual([]);
    expect(dismissResult.skippedReason).toBeDefined();
    expect(dismissedIds).toEqual([]);

    // 2. Scorecard harvesting recognizes both standalone summaries and scoped
    // inline thread markers for "stale-api" and "combined.docs".
    const scorecardGraphql = vi.fn(async () => ({
      repository: {
        pullRequests: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            {
              number: 78,
              title: "feat: reserved-prefix scopes",
              state: "OPEN",
              url: "https://github.com/acme/monorepo/pull/78",
              createdAt: "2026-04-02T00:00:00Z",
              mergedAt: null,
              comments: {
                nodes: [
                  {
                    body: staleApiStandalone,
                    author: { __typename: "Bot", login: "loupe-bot" },
                  },
                  {
                    body: combinedDocsStandalone,
                    author: { __typename: "Bot", login: "loupe-bot" },
                  },
                ],
              },
              reviewThreads: {
                nodes: [
                  {
                    isResolved: false,
                    isOutdated: false,
                    path: "api/handler.ts",
                    line: 12,
                    comments: {
                      nodes: [
                        {
                          body: `🔴 **Bug**: Bad null check\n\n${makeMarker("code", SHA_B, "stale-api")}`,
                          author: { __typename: "Bot", login: "loupe-bot" },
                          createdAt: "2026-04-02T00:01:00Z",
                        },
                      ],
                    },
                  },
                ],
              },
            },
          ],
        },
      },
    }));

    const prs = await harvestPullRequestOutcomes(
      { graphql: scorecardGraphql } as unknown as Octokit,
      { owner: "acme", repo: "monorepo", limit: 5 },
    );
    expect(prs).toHaveLength(1);
    expect(prs[0]?.loupeReviewed).toBe(true);
    expect(prs[0]?.degradedReviewers).toEqual(["docs"]);
    expect(prs[0]?.findings).toHaveLength(1);
    expect(prs[0]?.findings[0]?.reviewer).toBe("code");
  });

  it("carries newer standalone baseline-resets over preserved blocking sections and strips superseded SHAs", async () => {
    const comments: {
      id: number;
      node_id: string;
      body: string;
      created_at: string;
      updated_at: string;
      user: { login: string };
    }[] = [
      {
        id: 20,
        node_id: "IC_20",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
        user: { login: "loupe-bot[bot]" },
        body: [
          assembleCombinedSummary(
            [
              makeSection("code", SHA_A, { scope: "frontend" }),
              makeSection("security", SHA_A, {
                scope: "frontend",
                blockers: 1,
              }),
            ],
            REF,
            { scope: "frontend" },
          ),
          makeCombinedSummaryMarker("frontend"),
        ].join("\n\n"),
      },
      // Later-listed standalone CLI run with equal timestamp reset "security"'s baseline.
      {
        id: 21,
        node_id: "IC_21",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
        user: { login: "loupe-bot[bot]" },
        body: [
          "## 🔍 Loupe review · ➖ Not run",
          makeBaselineResetMarker("security", "frontend"),
        ].join("\n\n"),
      },
    ];
    const octokit = {
      users: {
        getAuthenticated: vi.fn(async () => ({
          data: { login: "loupe-bot[bot]" },
        })),
      },
      issues: {
        listComments: vi.fn(async () => ({
          data: comments.map((c) => ({ ...c })),
        })),
        updateComment: vi.fn(
          async (params: { comment_id: number; body: string }) => {
            const target = comments.find((c) => c.id === params.comment_id);
            if (target) {
              target.body = params.body;
              target.updated_at = "2026-01-01T00:10:00Z";
            }
            return { data: { id: params.comment_id } };
          },
        ),
        createComment: vi.fn(),
      },
      paginate: vi.fn(
        async (
          fn: (p: Record<string, unknown>) => Promise<{ data: unknown[] }>,
          params: Record<string, unknown>,
        ) => {
          const res = await fn(params);
          return res.data;
        },
      ),
      graphql: vi.fn(async () => ({})),
    } as unknown as Octokit;

    const updated = await upsertCombinedSummary(
      octokit,
      REF,
      assembleCombinedSummary(
        [makeSection("code", SHA_B, { scope: "frontend" })],
        REF,
        { scope: "frontend" },
      ),
      { scope: "frontend" },
    );

    // Preserved blocking section stays visible, its stale SHA is stripped, and
    // the reset marker is carried into the replacement summary.
    expect(updated.body).toContain("### security");
    expect(updated.body).not.toContain(
      `<!-- loupe:summary:frontend:security sha=${SHA_A} -->`,
    );
    expect(updated.body).toContain(
      makeBaselineResetMarker("security", "frontend"),
    );

    const last = await getLastReviewed(
      octokit,
      REF,
      "security",
      {
        self: "loupe-bot[bot]",
        issueComments: comments,
        reviews: Promise.resolve([]),
      },
      "frontend",
    );
    expect(last).toEqual({ unknown: false });
  });

  it("prevents postReview timeout recovery from claiming a sibling scope's inline comment with the same finding ID", async () => {
    const logger = makeLogger();
    const finding = {
      path: "src/shared.ts",
      line: 12,
      severity: "blocker" as const,
      title: "Shared bug",
      body: "Detailed explanation.",
    };
    let attempt = 0;
    const postedBodies: string[] = [];
    const createdReviewIds: number[] = [];
    let capturedSiblingBody = "";

    // Capture the exact body (including fid) that "backend" would post for the same finding.
    const probeOctokit = {
      users: {
        getAuthenticated: vi.fn(async () => ({
          data: { login: "loupe-bot[bot]" },
        })),
      },
      pulls: {
        createReview: vi.fn(
          async (params: { comments?: { body: string }[] }) => {
            capturedSiblingBody = params.comments?.[0]?.body ?? "";
            return { data: { id: 910 } };
          },
        ),
        listCommentsForReview: vi.fn(async () => ({ data: [] })),
      },
      paginate: vi.fn(async () => []),
      graphql: vi.fn(async () => ({
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        },
      })),
    } as unknown as Octokit;

    await postReview(
      probeOctokit,
      REF,
      { summary: "Bug", findings: [finding], concerns: [], highlights: [] },
      [finding],
      [],
      logger,
      {
        headSha: SHA_B,
        fileCount: 1,
        reviewerName: "code",
        commentScope: "backend",
        deferSummary: true,
      },
    );
    expect(capturedSiblingBody).toContain("<!-- loupe:fid:");
    expect(capturedSiblingBody).toContain(makeMarker("code", SHA_B, "backend"));

    // Now run "frontend" on the same finding and head SHA; attempt 1 times out
    // while listReviewComments already contains "backend"'s comment with the
    // identical fid. Recovery must ignore "backend"'s comment and repost for "frontend".
    const feOctokit = {
      users: {
        getAuthenticated: vi.fn(async () => ({
          data: { login: "loupe-bot[bot]" },
        })),
      },
      pulls: {
        createReview: vi.fn(
          async (params: { body?: string; comments?: { body: string }[] }) => {
            attempt += 1;
            postedBodies.push(params.comments?.[0]?.body ?? "");
            if (attempt === 1) {
              throw Object.assign(new Error("502 Bad Gateway"), {
                status: 502,
              });
            }
            return { data: { id: 920 } };
          },
        ),
        listReviews: vi.fn(async () => ({
          data: [
            {
              id: 910,
              state: "CHANGES_REQUESTED",
              commit_id: SHA_B,
              user: { login: "loupe-bot[bot]" },
              body: makeReviewMarker("code", SHA_B, "backend"),
            },
          ],
        })),
        listReviewComments: vi.fn(async () => ({
          data: [
            {
              id: 5001,
              path: finding.path,
              commit_id: SHA_B,
              pull_request_review_id: 910,
              user: { login: "loupe-bot[bot]" },
              body: capturedSiblingBody,
            },
          ],
        })),
        listCommentsForReview: vi.fn(async () => ({ data: [] })),
      },
      paginate: vi.fn(
        async (
          fn: (p: Record<string, unknown>) => Promise<{ data: unknown[] }>,
          params: Record<string, unknown>,
        ) => {
          const res = await fn(params);
          return res.data;
        },
      ),
      graphql: vi.fn(async () => ({
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        },
      })),
    } as unknown as Octokit;

    await postReview(
      feOctokit,
      REF,
      { summary: "Bug", findings: [finding], concerns: [], highlights: [] },
      [finding],
      [],
      logger,
      {
        headSha: SHA_B,
        fileCount: 1,
        reviewerName: "code",
        commentScope: "frontend",
        deferSummary: true,
        onPublishMeta: (meta) =>
          createdReviewIds.push(...(meta.createdRequestChangesReviewIds ?? [])),
      },
    );
    expect(attempt).toBe(2);
    expect(createdReviewIds).toEqual([920]);
    expect(postedBodies[1]).toContain(makeMarker("code", SHA_B, "frontend"));
  });

  it("auto-dismisses unrecorded scoped bot reviews on clean runs while keeping recorded-ID enforcement for shared PATs", async () => {
    const logger = makeLogger();
    const feCleanSummary = [
      assembleCombinedSummary(
        [makeSection("code", SHA_B, { scope: "frontend" })],
        REF,
        { scope: "frontend" },
      ),
      makeCombinedSummaryMarker("frontend"),
    ].join("\n\n");

    const runDismissalForActor = async (actorLogin: string) => {
      const dismissedIds: number[] = [];
      const octokit = {
        users: {
          getAuthenticated: vi.fn(async () => ({
            data: { login: actorLogin },
          })),
        },
        issues: {
          listComments: vi.fn(async () => ({
            data: [
              {
                id: 1,
                created_at: "2026-01-01T00:00:00Z",
                user: { login: actorLogin },
                body: feCleanSummary,
              },
            ],
          })),
        },
        pulls: {
          get: vi.fn(async () => ({
            data: { state: "open", merged: false, head: { sha: SHA_B } },
          })),
          listReviews: vi.fn(async () => ({
            data: [
              // Unrecorded review from an older head SHA_A left behind when an earlier "frontend" run was canceled before summary publish.
              {
                id: 601,
                state: "CHANGES_REQUESTED",
                commit_id: SHA_A,
                user: { login: actorLogin },
                body: makeReviewMarker("code", SHA_A, "frontend"),
              },
              // Unrecorded review on the SAME head SHA_B (e.g. concurrent run posting a fresh unanchored blocker) must NOT be dismissed.
              {
                id: 603,
                state: "CHANGES_REQUESTED",
                commit_id: SHA_B,
                user: { login: actorLogin },
                body: makeReviewMarker("code", SHA_B, "frontend"),
              },
              // Sibling "backend" review must never be touched.
              {
                id: 602,
                state: "CHANGES_REQUESTED",
                commit_id: SHA_A,
                user: { login: actorLogin },
                body: makeReviewMarker("code", SHA_A, "backend"),
              },
            ],
          })),
          listCommentsForReview: vi.fn(async () => ({ data: [] })),
          dismissReview: vi.fn(async (params: { review_id: number }) => {
            dismissedIds.push(params.review_id);
            return { data: { id: params.review_id } };
          }),
        },
        paginate: vi.fn(
          async (
            fn: (p: Record<string, unknown>) => Promise<{ data: unknown[] }>,
            params: Record<string, unknown>,
          ) => {
            const res = await fn(params);
            return res.data;
          },
        ),
        graphql: vi.fn(async () => ({
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [],
              },
            },
          },
        })),
      } as unknown as Octokit;

      const res = await dismissStaleLoupeRequestChanges(octokit, REF, logger, {
        runHeadSha: SHA_B,
        hasActiveBlockers: false,
        degraded: false,
        incomplete: false,
        scope: "frontend",
        combinedSummaryBody: feCleanSummary,
        requireCombinedSummary: true,
      });
      return { res, dismissedIds };
    };

    // Bot actor: unrecorded "frontend" marker review 601 is auto-dismissed; "backend" 602 stays.
    const botOutcome = await runDismissalForActor("loupe-bot[bot]");
    expect(botOutcome.res).toEqual({ dismissedReviewIds: [601] });
    expect(botOutcome.dismissedIds).toEqual([601]);

    // Shared PAT (non-bot): recorded-ID requirement remains strict, so 601 is not dismissed.
    const patOutcome = await runDismissalForActor("ci-human");
    expect(patOutcome.res).toEqual({
      dismissedReviewIds: [],
      skippedReason: "no-scoped-loupe-reviews",
    });
    expect(patOutcome.dismissedIds).toEqual([]);
  });

  it("parses bare unscoped reviewer names that match reserved scope keywords in finding and review markers", () => {
    expect(
      parseFindingMarker(
        `🔴 **Bug**: issue\n\n${makeMarker("combined", SHA_A)}`,
      ),
    ).toEqual({ reviewer: "combined", sha: SHA_A });
    expect(
      parseFindingMarker(`🔴 **Bug**: issue\n\n${makeMarker("stale", SHA_A)}`),
    ).toEqual({ reviewer: "stale", sha: SHA_A });
    expect(
      parseFindingMarker(
        `🔴 **Bug**: issue\n\n${makeMarker("blocker-upgrade", SHA_A)}`,
      ),
    ).toEqual({ reviewer: "blocker-upgrade", sha: SHA_A });
    expect(parseLoupeReviewMarker(makeReviewMarker("combined", SHA_A))).toEqual(
      { reviewer: "combined", sha: SHA_A },
    );
    expect(parseLoupeReviewMarker(makeReviewMarker("stale", SHA_A))).toEqual({
      reviewer: "stale",
      sha: SHA_A,
    });
    expect(
      parseLoupeReviewMarker(makeReviewMarker("blocker-upgrade", SHA_A)),
    ).toEqual({ reviewer: "blocker-upgrade", sha: SHA_A });
  });

  it("retains newer baselines from duplicate same-scope combined summaries during partial upserts", async () => {
    const comments: {
      id: number;
      node_id: string;
      body: string;
      created_at: string;
      updated_at: string;
      user: { login: string };
    }[] = [
      // Older-created combined comment for "frontend", updated MORE recently with blocking security@SHA_B.
      {
        id: 30,
        node_id: "IC_30",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:10:00Z",
        user: { login: "loupe-bot[bot]" },
        body: [
          assembleCombinedSummary(
            [
              makeSection("code", SHA_A, { scope: "frontend" }),
              makeSection("security", SHA_B, {
                scope: "frontend",
                blockers: 1,
              }),
            ],
            REF,
            { scope: "frontend" },
          ),
          makeCombinedSummaryMarker("frontend"),
        ].join("\n\n"),
      },
      // Later-created duplicate combined comment for "frontend" with older clean security@SHA_A.
      {
        id: 31,
        node_id: "IC_31",
        created_at: "2026-01-01T00:01:00Z",
        updated_at: "2026-01-01T00:02:00Z",
        user: { login: "loupe-bot[bot]" },
        body: [
          assembleCombinedSummary(
            [
              makeSection("code", SHA_A, { scope: "frontend" }),
              makeSection("security", SHA_A, { scope: "frontend" }),
            ],
            REF,
            { scope: "frontend" },
          ),
          makeCombinedSummaryMarker("frontend"),
        ].join("\n\n"),
      },
    ];
    const updatedCommentIds: number[] = [];
    const octokit = {
      users: {
        getAuthenticated: vi.fn(async () => ({
          data: { login: "loupe-bot[bot]" },
        })),
      },
      issues: {
        listComments: vi.fn(async () => ({
          data: comments.map((c) => ({ ...c })),
        })),
        updateComment: vi.fn(
          async (params: { comment_id: number; body: string }) => {
            updatedCommentIds.push(params.comment_id);
            const target = comments.find((c) => c.id === params.comment_id);
            if (target) target.body = params.body;
            return { data: { id: params.comment_id } };
          },
        ),
        createComment: vi.fn(),
      },
      paginate: vi.fn(
        async (
          fn: (p: Record<string, unknown>) => Promise<{ data: unknown[] }>,
          params: Record<string, unknown>,
        ) => {
          const res = await fn(params);
          return res.data;
        },
      ),
      graphql: vi.fn(async () => ({})),
    } as unknown as Octokit;

    const updated = await upsertCombinedSummary(
      octokit,
      REF,
      assembleCombinedSummary(
        [makeSection("code", SHA_C, { scope: "frontend" })],
        REF,
        { scope: "frontend" },
      ),
      { scope: "frontend" },
    );
    expect(updatedCommentIds[0]).toBe(30);
    expect(comments[1]?.body).toContain("<!-- loupe:summary:stale -->");
    expect(updated.body).toContain("### security");
    expect(updated.body).toContain('"security":{"b":1');
    expect(updated.body).toContain(
      `<!-- loupe:summary:frontend:security sha=${SHA_B} -->`,
    );
    expect(updated.body).not.toContain(
      `<!-- loupe:summary:frontend:security sha=${SHA_A} -->`,
    );
  });

  it("prevents PR-wide dismissal from clearing an unrecorded same-head scoped blocker before its summary lands", async () => {
    const logger = makeLogger();
    const dismissedIds: number[] = [];
    const cleanFeSummaryAtB = [
      assembleCombinedSummary(
        [makeSection("code", SHA_B, { scope: "frontend" })],
        REF,
        { scope: "frontend" },
      ),
      makeCombinedSummaryMarker("frontend"),
    ].join("\n\n");

    const octokit = {
      users: {
        getAuthenticated: vi.fn(async () => ({
          data: { login: "loupe-bot[bot]" },
        })),
      },
      issues: {
        listComments: vi.fn(async () => ({
          data: [
            {
              id: 1,
              created_at: "2026-01-01T00:00:00Z",
              updated_at: "2026-01-01T00:10:00Z",
              user: { login: "loupe-bot[bot]" },
              body: cleanFeSummaryAtB,
            },
          ],
        })),
      },
      pulls: {
        get: vi.fn(async () => ({
          data: { state: "open", merged: false, head: { sha: SHA_B } },
        })),
        listReviews: vi.fn(async () => ({
          data: [
            // Newly posted unanchored blocker from "frontend" at head SHA_B before summary updated.
            {
              id: 750,
              state: "CHANGES_REQUESTED",
              commit_id: SHA_B,
              submitted_at: "2026-01-01T00:11:00Z",
              user: { login: "loupe-bot[bot]" },
              body: makeReviewMarker("code", SHA_B, "frontend"),
            },
            // Superseded prior-head scoped review at SHA_A (predating the SHA_B clean summary) can still be dismissed.
            {
              id: 751,
              state: "CHANGES_REQUESTED",
              commit_id: SHA_A,
              submitted_at: "2026-01-01T00:05:00Z",
              user: { login: "loupe-bot[bot]" },
              body: makeReviewMarker("code", SHA_A, "frontend"),
            },
          ],
        })),
        listCommentsForReview: vi.fn(async () => ({ data: [] })),
        dismissReview: vi.fn(async (params: { review_id: number }) => {
          dismissedIds.push(params.review_id);
          return { data: { id: params.review_id } };
        }),
      },
      paginate: vi.fn(
        async (
          fn: (p: Record<string, unknown>) => Promise<{ data: unknown[] }>,
          params: Record<string, unknown>,
        ) => {
          const res = await fn(params);
          return res.data;
        },
      ),
      graphql: vi.fn(async () => ({
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        },
      })),
    } as unknown as Octokit;

    const result = await dismissStaleLoupeRequestChanges(octokit, REF, logger, {
      runHeadSha: SHA_B,
      hasActiveBlockers: false,
      degraded: false,
      incomplete: false,
    });
    expect(result).toEqual({ dismissedReviewIds: [751] });
    expect(dismissedIds).toEqual([751]);
  });

  it("picks the most recently updated duplicate combined summary per scope during dismissal", async () => {
    const logger = makeLogger();
    const dismissedIds: number[] = [];

    // Seed two duplicate combined summaries for "frontend":
    // - Comment 1 (created earlier, updated MORE recently) was cleared cleanly at SHA_B
    //   and records reviewId 810.
    // - Comment 2 (created later, never updated) still records 1 blocker at SHA_A.
    const storedComments: {
      id: number;
      node_id: string;
      created_at: string;
      updated_at: string;
      body: string;
      user: { login: string };
    }[] = [];
    const seedOctokit = {
      users: {
        getAuthenticated: vi.fn(async () => ({
          data: { login: "loupe-bot[bot]" },
        })),
      },
      issues: {
        listComments: vi.fn(async () => ({
          data: storedComments.map((c) => ({ ...c })),
        })),
        createComment: vi.fn(async (params: { body: string }) => {
          const id = storedComments.length + 1;
          storedComments.push({
            id,
            node_id: `IC_${id}`,
            created_at: "2026-01-01T00:00:00Z",
            updated_at: "2026-01-01T00:10:00Z",
            body: params.body,
            user: { login: "loupe-bot[bot]" },
          });
          return { data: { id } };
        }),
        updateComment: vi.fn(),
      },
      paginate: vi.fn(
        async (
          fn: (p: Record<string, unknown>) => Promise<{ data: unknown[] }>,
          params: Record<string, unknown>,
        ) => (await fn(params)).data,
      ),
      graphql: vi.fn(async () => ({})),
    } as unknown as Octokit;

    const cleanSummary = await upsertCombinedSummary(
      seedOctokit,
      REF,
      assembleCombinedSummary(
        [makeSection("code", SHA_B, { scope: "frontend" })],
        REF,
        { scope: "frontend" },
      ),
      { scope: "frontend", createdReviewIds: [810] },
    );
    const obsoleteBlockingSummary = [
      assembleCombinedSummary(
        [makeSection("code", SHA_A, { scope: "frontend", blockers: 1 })],
        REF,
        { scope: "frontend" },
      ),
      makeCombinedSummaryMarker("frontend"),
    ].join("\n\n");

    const octokit = {
      users: {
        getAuthenticated: vi.fn(async () => ({
          data: { login: "loupe-bot[bot]" },
        })),
      },
      issues: {
        listComments: vi.fn(async () => ({
          data: [
            {
              id: 1,
              created_at: "2026-01-01T00:00:00Z",
              updated_at: "2026-01-01T00:10:00Z",
              user: { login: "loupe-bot[bot]" },
              body: cleanSummary.body,
            },
            {
              id: 2,
              created_at: "2026-01-01T00:01:00Z",
              updated_at: "2026-01-01T00:02:00Z",
              user: { login: "loupe-bot[bot]" },
              body: obsoleteBlockingSummary,
            },
          ],
        })),
      },
      pulls: {
        get: vi.fn(async () => ({
          data: { state: "open", merged: false, head: { sha: SHA_B } },
        })),
        listReviews: vi.fn(async () => ({
          data: [
            {
              id: 810,
              state: "CHANGES_REQUESTED",
              commit_id: SHA_A,
              user: { login: "loupe-bot[bot]" },
              body: makeReviewMarker("code", SHA_A, "frontend"),
            },
          ],
        })),
        listCommentsForReview: vi.fn(async () => ({ data: [] })),
        dismissReview: vi.fn(async (params: { review_id: number }) => {
          dismissedIds.push(params.review_id);
          return { data: { id: params.review_id } };
        }),
      },
      paginate: vi.fn(
        async (
          fn: (p: Record<string, unknown>) => Promise<{ data: unknown[] }>,
          params: Record<string, unknown>,
        ) => (await fn(params)).data,
      ),
      graphql: vi.fn(async () => ({
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        },
      })),
    } as unknown as Octokit;

    const result = await dismissStaleLoupeRequestChanges(octokit, REF, logger, {
      runHeadSha: SHA_B,
      hasActiveBlockers: false,
      degraded: false,
      incomplete: false,
      requireSummary: true,
    });
    expect(result).toEqual({ dismissedReviewIds: [810] });
    expect(dismissedIds).toEqual([810]);
  });

  it("does not allow PR-wide dismissal to clear a prior-head scoped review whose own scope never passed clearance", async () => {
    const logger = makeLogger();
    const dismissedIds: number[] = [];
    const cleanFrontendSummary = [
      assembleCombinedSummary(
        [makeSection("code", SHA_B, { scope: "frontend" })],
        REF,
        { scope: "frontend" },
      ),
      makeCombinedSummaryMarker("frontend"),
    ].join("\n\n");

    const octokit = {
      users: {
        getAuthenticated: vi.fn(async () => ({
          data: { login: "loupe-bot[bot]" },
        })),
      },
      issues: {
        listComments: vi.fn(async () => ({
          data: [
            // Only "frontend" published a clean summary at SHA_B; "backend" was
            // canceled after posting its unanchored blocker and has NO summary.
            {
              id: 1,
              created_at: "2026-01-01T00:00:00Z",
              updated_at: "2026-01-01T00:10:00Z",
              user: { login: "loupe-bot[bot]" },
              body: cleanFrontendSummary,
            },
          ],
        })),
      },
      pulls: {
        get: vi.fn(async () => ({
          data: { state: "open", merged: false, head: { sha: SHA_B } },
        })),
        listReviews: vi.fn(async () => ({
          data: [
            // "frontend" prior-head bot review predating SHA_B clean summary: eligible.
            {
              id: 820,
              state: "CHANGES_REQUESTED",
              commit_id: SHA_A,
              submitted_at: "2026-01-01T00:05:00Z",
              user: { login: "loupe-bot[bot]" },
              body: makeReviewMarker("code", SHA_A, "frontend"),
            },
            // "backend" prior-head bot review: MUST NOT be dismissed because
            // no summary for "backend" was checked and cleared.
            {
              id: 821,
              state: "CHANGES_REQUESTED",
              commit_id: SHA_A,
              submitted_at: "2026-01-01T00:05:00Z",
              user: { login: "loupe-bot[bot]" },
              body: makeReviewMarker("code", SHA_A, "backend"),
            },
          ],
        })),
        listCommentsForReview: vi.fn(async () => ({ data: [] })),
        dismissReview: vi.fn(async (params: { review_id: number }) => {
          dismissedIds.push(params.review_id);
          return { data: { id: params.review_id } };
        }),
      },
      paginate: vi.fn(
        async (
          fn: (p: Record<string, unknown>) => Promise<{ data: unknown[] }>,
          params: Record<string, unknown>,
        ) => (await fn(params)).data,
      ),
      graphql: vi.fn(async () => ({
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        },
      })),
    } as unknown as Octokit;

    const result = await dismissStaleLoupeRequestChanges(octokit, REF, logger, {
      runHeadSha: SHA_B,
      hasActiveBlockers: false,
      degraded: false,
      incomplete: false,
      requireSummary: true,
    });
    expect(result).toEqual({ dismissedReviewIds: [820] });
    expect(dismissedIds).toEqual([820]);
  });

  it("never lets an older clean summary or another reviewer's clearance dismiss an unrecorded newer blocker", async () => {
    const logger = makeLogger();
    const dismissedIds: number[] = [];

    // Scenario 1: "frontend" published a clean summary at SHA_A (00:00), then
    // "code" posted an unanchored blocker at SHA_B (00:05) and crashed before
    // updating the summary. PR-wide dismissal runs at SHA_C (00:10).
    // Scenario 2: "backend" updated its combined summary at SHA_C (00:10) for
    // "code" (code@SHA_C) while preserving "security" at SHA_A; "security"
    // posted an unrecorded blocker at SHA_B (00:05). Even though the comment's
    // updated_at (00:10) postdates 00:05, "security" was not cleared at SHA_C.
    // Scenario 3: "backend" "code" HAS a clean summary at SHA_C (00:10), but
    // review 833 has no `submitted_at` timestamp (fails closed) and review 834
    // has `submitted_at` at 00:12 (postdates summary -> fails closed).
    const staleFeSummaryAtA = [
      assembleCombinedSummary(
        [makeSection("code", SHA_A, { scope: "frontend" })],
        REF,
        { scope: "frontend" },
      ),
      makeCombinedSummaryMarker("frontend"),
    ].join("\n\n");
    const partialBeSummaryAtC = [
      assembleCombinedSummary(
        [
          makeSection("code", SHA_C, { scope: "backend" }),
          makeSection("security", SHA_A, { scope: "backend" }),
        ],
        REF,
        { scope: "backend" },
      ),
      makeCombinedSummaryMarker("backend"),
    ].join("\n\n");

    const octokit = {
      users: {
        getAuthenticated: vi.fn(async () => ({
          data: { login: "loupe-bot[bot]" },
        })),
      },
      issues: {
        listComments: vi.fn(async () => ({
          data: [
            {
              id: 1,
              created_at: "2026-01-01T00:00:00Z",
              updated_at: "2026-01-01T00:00:00Z",
              user: { login: "loupe-bot[bot]" },
              body: staleFeSummaryAtA,
            },
            {
              id: 2,
              created_at: "2026-01-01T00:00:00Z",
              updated_at: "2026-01-01T00:10:00Z",
              user: { login: "loupe-bot[bot]" },
              body: partialBeSummaryAtC,
            },
          ],
        })),
      },
      pulls: {
        get: vi.fn(async () => ({
          data: { state: "open", merged: false, head: { sha: SHA_C } },
        })),
        listReviews: vi.fn(async () => ({
          data: [
            // Older clean summary at SHA_A (00:00) must NOT clear newer blocker at SHA_B (00:05).
            {
              id: 830,
              state: "CHANGES_REQUESTED",
              commit_id: SHA_B,
              submitted_at: "2026-01-01T00:05:00Z",
              user: { login: "loupe-bot[bot]" },
              body: makeReviewMarker("code", SHA_B, "frontend"),
            },
            // Preserved security@SHA_A section must NOT clear security@SHA_B blocker.
            {
              id: 831,
              state: "CHANGES_REQUESTED",
              commit_id: SHA_B,
              submitted_at: "2026-01-01T00:05:00Z",
              user: { login: "loupe-bot[bot]" },
              body: makeReviewMarker("security", SHA_B, "backend"),
            },
            // Missing submitted_at on unrecorded review fails closed.
            {
              id: 833,
              state: "CHANGES_REQUESTED",
              commit_id: SHA_B,
              user: { login: "loupe-bot[bot]" },
              body: makeReviewMarker("code", SHA_B, "backend"),
            },
            // Review submitted AFTER summary update (00:12 > 00:10) fails closed.
            {
              id: 834,
              state: "CHANGES_REQUESTED",
              commit_id: SHA_B,
              submitted_at: "2026-01-01T00:12:00Z",
              user: { login: "loupe-bot[bot]" },
              body: makeReviewMarker("code", SHA_B, "backend"),
            },
            // Legitimately cleared: backend/code has clean summary at SHA_C (00:10) > 00:05.
            {
              id: 835,
              state: "CHANGES_REQUESTED",
              commit_id: SHA_B,
              submitted_at: "2026-01-01T00:05:00Z",
              user: { login: "loupe-bot[bot]" },
              body: makeReviewMarker("code", SHA_B, "backend"),
            },
          ],
        })),
        listCommentsForReview: vi.fn(async () => ({ data: [] })),
        dismissReview: vi.fn(async (params: { review_id: number }) => {
          dismissedIds.push(params.review_id);
          return { data: { id: params.review_id } };
        }),
      },
      paginate: vi.fn(
        async (
          fn: (p: Record<string, unknown>) => Promise<{ data: unknown[] }>,
          params: Record<string, unknown>,
        ) => (await fn(params)).data,
      ),
      graphql: vi.fn(async () => ({
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        },
      })),
    } as unknown as Octokit;

    const result = await dismissStaleLoupeRequestChanges(octokit, REF, logger, {
      runHeadSha: SHA_C,
      hasActiveBlockers: false,
      degraded: false,
      incomplete: false,
      requireSummary: true,
    });
    expect(result).toEqual({ dismissedReviewIds: [835] });
    expect(dismissedIds).toEqual([835]);
  });

  it("avoids deadlock when two scopes each verify unresolvable blocker threads on the same head", async () => {
    const logger = makeLogger();
    const dismissedIds: number[] = [];

    // Build real scoped summaries recording review 901 ("frontend") and 902 ("backend").
    const storedComments: {
      id: number;
      node_id: string;
      body: string;
      user: { login: string };
    }[] = [];
    const seedOctokit = {
      users: {
        getAuthenticated: vi.fn(async () => ({
          data: { login: "loupe-bot[bot]" },
        })),
      },
      issues: {
        listComments: vi.fn(async () => ({
          data: storedComments.map((c) => ({ ...c })),
        })),
        createComment: vi.fn(async (params: { body: string }) => {
          const id = storedComments.length + 1;
          storedComments.push({
            id,
            node_id: `IC_${id}`,
            body: params.body,
            user: { login: "loupe-bot[bot]" },
          });
          return { data: { id } };
        }),
        updateComment: vi.fn(),
      },
      paginate: vi.fn(
        async (
          fn: (p: Record<string, unknown>) => Promise<{ data: unknown[] }>,
          params: Record<string, unknown>,
        ) => (await fn(params)).data,
      ),
      graphql: vi.fn(async () => ({})),
    } as unknown as Octokit;

    const feSummary = await upsertCombinedSummary(
      seedOctokit,
      REF,
      assembleCombinedSummary(
        [makeSection("code", SHA_B, { scope: "frontend" })],
        REF,
        { scope: "frontend" },
      ),
      { scope: "frontend", createdReviewIds: [901] },
    );
    const beSummary = await upsertCombinedSummary(
      seedOctokit,
      REF,
      assembleCombinedSummary(
        [makeSection("code", SHA_B, { scope: "backend" })],
        REF,
        { scope: "backend" },
      ),
      { scope: "backend", createdReviewIds: [902] },
    );

    const makeUnresolvableBlockerNode = (
      threadId: string,
      threadScope: string,
    ) => ({
      id: threadId,
      path: `${threadScope}/index.ts`,
      line: 10,
      originalLine: 10,
      isResolved: false,
      isOutdated: false,
      viewerCanResolve: false,
      resolvedBy: null,
      comments: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [
          {
            databaseId: threadId === "T_fe" ? 1001 : 1002,
            url: `https://github.com/acme/monorepo/pull/77#discussion_r_${threadId}`,
            body: `🔴 **Bug**: issue\n\n${makeMarker("code", SHA_A, threadScope)}`,
            author: { __typename: "Bot", login: "loupe-bot" },
            replyTo: null,
          },
          {
            databaseId: threadId === "T_fe" ? 1003 : 1004,
            url: `https://github.com/acme/monorepo/pull/77#discussion_r_${threadId}_reply`,
            body: `✅ Verified fixed in \`${SHA_B.slice(0, 7)}\`.`,
            author: { __typename: "Bot", login: "loupe-bot" },
            replyTo: { id: "root" },
          },
        ],
      },
    });

    const octokit = {
      users: {
        getAuthenticated: vi.fn(async () => ({
          data: { login: "loupe-bot[bot]" },
        })),
      },
      issues: {
        listComments: vi.fn(async () => ({
          data: storedComments.map((c) => ({ ...c })),
        })),
      },
      pulls: {
        get: vi.fn(async () => ({
          data: { state: "open", merged: false, head: { sha: SHA_B } },
        })),
        listReviews: vi.fn(async () => ({
          data: [
            {
              id: 901,
              state: "CHANGES_REQUESTED",
              commit_id: SHA_A,
              user: { login: "loupe-bot[bot]" },
              body: makeReviewMarker("code", SHA_A, "frontend"),
            },
            {
              id: 902,
              state: "CHANGES_REQUESTED",
              commit_id: SHA_A,
              user: { login: "loupe-bot[bot]" },
              body: makeReviewMarker("code", SHA_A, "backend"),
            },
          ],
        })),
        listCommentsForReview: vi.fn(async () => ({ data: [] })),
        dismissReview: vi.fn(async (params: { review_id: number }) => {
          dismissedIds.push(params.review_id);
          return { data: { id: params.review_id } };
        }),
      },
      paginate: vi.fn(
        async (
          fn: (p: Record<string, unknown>) => Promise<{ data: unknown[] }>,
          params: Record<string, unknown>,
        ) => (await fn(params)).data,
      ),
      graphql: vi.fn(async () => ({
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                makeUnresolvableBlockerNode("T_fe", "frontend"),
                makeUnresolvableBlockerNode("T_be", "backend"),
              ],
            },
          },
        },
      })),
    } as unknown as Octokit;

    // Frontend run only cleared T_fe in-run; must dismiss 901 without deadlocking on T_be.
    const feResult = await dismissStaleLoupeRequestChanges(
      octokit,
      REF,
      logger,
      {
        runHeadSha: SHA_B,
        hasActiveBlockers: false,
        degraded: false,
        incomplete: false,
        scope: "frontend",
        combinedSummaryBody: feSummary.body,
        requireCombinedSummary: true,
        inRunClearedThreadIds: new Set(["T_fe"]),
      },
    );
    expect(feResult).toEqual({ dismissedReviewIds: [901] });

    // Backend run only cleared T_be in-run; must dismiss 902 without deadlocking on T_fe.
    const beResult = await dismissStaleLoupeRequestChanges(
      octokit,
      REF,
      logger,
      {
        runHeadSha: SHA_B,
        hasActiveBlockers: false,
        degraded: false,
        incomplete: false,
        scope: "backend",
        combinedSummaryBody: beSummary.body,
        requireCombinedSummary: true,
        inRunClearedThreadIds: new Set(["T_be"]),
      },
    );
    expect(beResult).toEqual({ dismissedReviewIds: [902] });
    expect(dismissedIds).toEqual([901, 902]);

    // If frontend's own thread T_fe was NOT cleared in-run, frontend still fails closed.
    const feUnverified = await dismissStaleLoupeRequestChanges(
      octokit,
      REF,
      logger,
      {
        runHeadSha: SHA_B,
        hasActiveBlockers: false,
        degraded: false,
        incomplete: false,
        scope: "frontend",
        combinedSummaryBody: feSummary.body,
        requireCombinedSummary: true,
        inRunClearedThreadIds: new Set(),
      },
    );
    expect(feUnverified).toEqual({
      dismissedReviewIds: [],
      skippedReason: "open-blocker-threads",
    });

    // PR-wide dismissal still inspects ALL scopes' threads and rejects if either lacks in-run clearance.
    const prWideIncomplete = await dismissStaleLoupeRequestChanges(
      octokit,
      REF,
      logger,
      {
        runHeadSha: SHA_B,
        hasActiveBlockers: false,
        degraded: false,
        incomplete: false,
        inRunClearedThreadIds: new Set(["T_fe"]),
      },
    );
    expect(prWideIncomplete).toEqual({
      dismissedReviewIds: [],
      skippedReason: "open-blocker-threads",
    });
  });

  it("refuses to dismiss an unrecorded review on a delta summary, while allowing full reassessment or scope-cleared summaries", async () => {
    const logger = makeLogger();
    const buildDeltaSection = (
      reviewer: string,
      sha: string,
      scope: string,
    ) => {
      const row = {
        verdict: "✅ No issues",
        scope: "1 file",
        sha,
        priorSha: SHA_A,
        blockers: 0,
        warnings: 0,
        nits: 0,
        clean: true,
      };
      return {
        reviewer,
        row,
        content: [
          `### ${reviewer}`,
          "",
          "Delta looks good.",
          "",
          "<!-- loupe:delta -->",
          encodeSummaryRow(row),
          makeSummaryMarker(reviewer, sha, scope),
        ].join("\n"),
      };
    };
    const buildScopeClearedSection = (
      reviewer: string,
      sha: string,
      scope: string,
    ) => {
      const row = {
        verdict: "➖ Not run",
        scope: "No files in scope.",
        notRun: true,
        blockers: 0,
        unanchoredBlockers: 0,
        warnings: 0,
        nits: 0,
      };
      return {
        reviewer,
        row,
        content: [
          encodeSummaryRow(row),
          SCOPE_CLEARED_STUB_MARKER,
          makeSummaryMarker(reviewer, sha, scope),
        ].join("\n"),
      };
    };

    const runWithSummary = async (summaryBody: string) => {
      const dismissedIds: number[] = [];
      const octokit = {
        users: {
          getAuthenticated: vi.fn(async () => ({
            data: { login: "loupe-bot[bot]" },
          })),
        },
        pulls: {
          get: vi.fn(async () => ({
            data: { state: "open", merged: false, head: { sha: SHA_C } },
          })),
          listReviews: vi.fn(async () => ({
            data: [
              // Unrecorded unanchored blocker from SHA_B left behind by an earlier canceled full rerun.
              {
                id: 940,
                state: "CHANGES_REQUESTED",
                commit_id: SHA_B,
                submitted_at: "2026-01-01T00:05:00Z",
                user: { login: "loupe-bot[bot]" },
                body: makeReviewMarker("code", SHA_B, "frontend"),
              },
            ],
          })),
          listCommentsForReview: vi.fn(async () => ({ data: [] })),
          dismissReview: vi.fn(async (params: { review_id: number }) => {
            dismissedIds.push(params.review_id);
            return { data: { id: params.review_id } };
          }),
        },
        paginate: vi.fn(
          async (
            fn: (p: Record<string, unknown>) => Promise<{ data: unknown[] }>,
            params: Record<string, unknown>,
          ) => (await fn(params)).data,
        ),
        graphql: vi.fn(async () => ({
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [],
              },
            },
          },
        })),
      } as unknown as Octokit;

      const res = await dismissStaleLoupeRequestChanges(octokit, REF, logger, {
        runHeadSha: SHA_C,
        hasActiveBlockers: false,
        degraded: false,
        incomplete: false,
        scope: "frontend",
        combinedSummaryBody: summaryBody,
        requireCombinedSummary: true,
      });
      return { res, dismissedIds };
    };

    // 1. Delta summary at SHA_C MUST NOT dismiss unrecorded blocker from SHA_B.
    const deltaSummary = [
      assembleCombinedSummary(
        [buildDeltaSection("code", SHA_C, "frontend")],
        REF,
        { scope: "frontend" },
      ),
      makeCombinedSummaryMarker("frontend"),
    ].join("\n\n");
    const deltaOut = await runWithSummary(deltaSummary);
    expect(deltaOut.res).toEqual({
      dismissedReviewIds: [],
      skippedReason: "no-scoped-loupe-reviews",
    });
    expect(deltaOut.dismissedIds).toEqual([]);

    // 2. Explicit scope-cleared summary at SHA_C DOES dismiss unrecorded blocker from SHA_B.
    const scopeClearedSummary = [
      assembleCombinedSummary(
        [buildScopeClearedSection("code", SHA_C, "frontend")],
        REF,
        { scope: "frontend" },
      ),
      makeCombinedSummaryMarker("frontend"),
    ].join("\n\n");
    const scopeClearedOut = await runWithSummary(scopeClearedSummary);
    expect(scopeClearedOut.res).toEqual({ dismissedReviewIds: [940] });
    expect(scopeClearedOut.dismissedIds).toEqual([940]);

    // 3. Clean full reassessment at SHA_C DOES dismiss unrecorded blocker from SHA_B.
    const fullSummary = [
      assembleCombinedSummary(
        [makeSection("code", SHA_C, { scope: "frontend" })],
        REF,
        { scope: "frontend" },
      ),
      makeCombinedSummaryMarker("frontend"),
    ].join("\n\n");
    const fullOut = await runWithSummary(fullSummary);
    expect(fullOut.res).toEqual({ dismissedReviewIds: [940] });
    expect(fullOut.dismissedIds).toEqual([940]);
  });

  it("stamps scoped blocker-upgrade markers with reviewer and sha so unrecorded upgrade reviews can be auto-dismissed on fresh clearance", async () => {
    const marker = makeBlockerUpgradeMarker("frontend", "code", SHA_A);
    expect(marker).toBe(
      `<!-- loupe:blocker-upgrade:frontend:code sha=${SHA_A} -->`,
    );
    expect(parseBlockerUpgradeMarker(marker)).toEqual({
      scope: "frontend",
      reviewer: "code",
      sha: SHA_A,
    });
    expect(makeBlockerUpgradeMarker(undefined, "code", SHA_A)).toBe(
      "<!-- loupe:blocker-upgrade -->",
    );

    const logger = makeLogger();
    const dismissedIds: number[] = [];
    const fullFeSummary = [
      assembleCombinedSummary(
        [makeSection("code", SHA_B, { scope: "frontend" })],
        REF,
        { scope: "frontend" },
      ),
      makeCombinedSummaryMarker("frontend"),
    ].join("\n\n");

    const octokit = {
      users: {
        getAuthenticated: vi.fn(async () => ({
          data: { login: "loupe-bot[bot]" },
        })),
      },
      pulls: {
        get: vi.fn(async () => ({
          data: { state: "open", merged: false, head: { sha: SHA_B } },
        })),
        listReviews: vi.fn(async () => ({
          data: [
            // Unrecorded upgrade review owned by frontend/code at SHA_A -> cleared by frontend/code@SHA_B.
            {
              id: 951,
              state: "CHANGES_REQUESTED",
              commit_id: SHA_A,
              user: { login: "loupe-bot[bot]" },
              body: makeBlockerUpgradeMarker("frontend", "code", SHA_A),
            },
            // Unrecorded upgrade review owned by frontend/security at SHA_A -> NOT cleared because security did not run.
            {
              id: 952,
              state: "CHANGES_REQUESTED",
              commit_id: SHA_A,
              user: { login: "loupe-bot[bot]" },
              body: makeBlockerUpgradeMarker("frontend", "security", SHA_A),
            },
            // Unrecorded upgrade review owned by backend/code at SHA_A -> NOT touched by frontend.
            {
              id: 953,
              state: "CHANGES_REQUESTED",
              commit_id: SHA_A,
              user: { login: "loupe-bot[bot]" },
              body: makeBlockerUpgradeMarker("backend", "code", SHA_A),
            },
          ],
        })),
        listCommentsForReview: vi.fn(async () => ({ data: [] })),
        dismissReview: vi.fn(async (params: { review_id: number }) => {
          dismissedIds.push(params.review_id);
          return { data: { id: params.review_id } };
        }),
      },
      paginate: vi.fn(
        async (
          fn: (p: Record<string, unknown>) => Promise<{ data: unknown[] }>,
          params: Record<string, unknown>,
        ) => (await fn(params)).data,
      ),
      graphql: vi.fn(async () => ({
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        },
      })),
    } as unknown as Octokit;

    const result = await dismissStaleLoupeRequestChanges(octokit, REF, logger, {
      runHeadSha: SHA_B,
      hasActiveBlockers: false,
      degraded: false,
      incomplete: false,
      scope: "frontend",
      combinedSummaryBody: fullFeSummary,
      requireCombinedSummary: true,
    });
    expect(result).toEqual({ dismissedReviewIds: [951] });
    expect(dismissedIds).toEqual([951]);
  });

  it("isolates retained-blocker REQUEST_CHANGES reassertion by commentScope so sibling reviews never satisfy another scope", async () => {
    const logger = makeLogger();
    const finding = {
      path: "backend/service.ts",
      line: 12,
      severity: "blocker" as const,
      title: "SQL injection",
      body: "Unsanitized input in query.",
    };

    const runRetainedReassertion = async (
      existingReviews: ReadonlyArray<{
        readonly id: number;
        readonly state: string;
        readonly commit_id: string;
        readonly user: { readonly login: string };
        readonly body: string;
      }>,
    ) => {
      const createdReviews: { event?: string; body?: string }[] = [];
      let requestedChanges: boolean | undefined;
      const octokit = {
        users: {
          getAuthenticated: vi.fn(async () => ({
            data: { login: "loupe-bot[bot]" },
          })),
        },
        pulls: {
          listReviews: vi.fn(async () => ({ data: existingReviews })),
          createReview: vi.fn(
            async (params: { event?: string; body?: string }) => {
              createdReviews.push(params);
              return { data: { id: 990 } };
            },
          ),
        },
        paginate: vi.fn(
          async (
            fn: (p: Record<string, unknown>) => Promise<{ data: unknown[] }>,
            params: Record<string, unknown>,
          ) => (await fn(params)).data,
        ),
        graphql: vi.fn(async () => ({
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  {
                    id: "T_be_kept",
                    path: finding.path,
                    line: finding.line,
                    originalLine: finding.line,
                    isResolved: false,
                    isOutdated: false,
                    viewerCanResolve: true,
                    resolvedBy: null,
                    comments: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [
                        {
                          databaseId: 7001,
                          url: "https://github.com/acme/monorepo/pull/77#discussion_r7001",
                          body: `#### 🔴 ${finding.title}\n<sub>**Blocker** · \`code\`</sub>\n\n${finding.body}\n\n${makeMarker("code", SHA_A, "backend")}`,
                          author: { __typename: "Bot", login: "loupe-bot" },
                          replyTo: null,
                        },
                      ],
                    },
                  },
                ],
              },
            },
          },
        })),
      } as unknown as Octokit;

      await postReview(
        octokit,
        REF,
        { summary: "Kept", findings: [finding], concerns: [], highlights: [] },
        [finding],
        [],
        logger,
        {
          headSha: SHA_B,
          fileCount: 1,
          reviewerName: "code",
          commentScope: "backend",
          deferSummary: true,
          onPublishMeta: (meta) => {
            requestedChanges = meta.requestedChanges;
          },
        },
      );
      return { requestedChanges, createdReviews };
    };

    // 1. Only sibling "frontend" has an active CHANGES_REQUESTED review at SHA_B:
    // "backend" MUST still re-assert its own scoped CHANGES_REQUESTED review.
    const withOnlySiblingReview = await runRetainedReassertion([
      {
        id: 880,
        state: "CHANGES_REQUESTED",
        commit_id: SHA_B,
        user: { login: "loupe-bot[bot]" },
        body: makeReviewMarker("code", SHA_B, "frontend"),
      },
    ]);
    expect(withOnlySiblingReview.requestedChanges).toBe(true);
    expect(withOnlySiblingReview.createdReviews).toHaveLength(1);
    expect(withOnlySiblingReview.createdReviews[0]?.event).toBe(
      "REQUEST_CHANGES",
    );
    expect(withOnlySiblingReview.createdReviews[0]?.body).toBe(
      makeReviewMarker("code", SHA_B, "backend"),
    );

    // 2. When "backend" ALREADY has its own same-head CHANGES_REQUESTED review,
    // it skips duplicate reassertion.
    const withOwnReview = await runRetainedReassertion([
      {
        id: 881,
        state: "CHANGES_REQUESTED",
        commit_id: SHA_B,
        user: { login: "loupe-bot[bot]" },
        body: makeReviewMarker("code", SHA_B, "backend"),
      },
    ]);
    expect(withOwnReview.requestedChanges).toBe(true);
    expect(withOwnReview.createdReviews).toHaveLength(0);
  });

  it("merges recorded reviewIds across duplicate same-scope combined summaries in both upsert and dismissal", async () => {
    const logger = makeLogger();
    const storedComments: {
      id: number;
      node_id: string;
      created_at: string;
      updated_at: string;
      body: string;
      user: { login: string };
    }[] = [];

    // Seed two duplicate combined summaries for "frontend" created in a race:
    // comment 1 records reviewId 701, comment 2 records reviewId 702.
    const makeSeedOctokit = () =>
      ({
        users: {
          getAuthenticated: vi.fn(async () => ({
            data: { login: "ci-human" },
          })),
        },
        issues: {
          listComments: vi.fn(async () => ({ data: [] })),
          createComment: vi.fn(async (params: { body: string }) => {
            const id = storedComments.length + 1;
            storedComments.push({
              id,
              node_id: `IC_${id}`,
              created_at:
                id === 1 ? "2026-01-01T00:00:00Z" : "2026-01-01T00:01:00Z",
              updated_at:
                id === 1 ? "2026-01-01T00:10:00Z" : "2026-01-01T00:02:00Z",
              body: params.body,
              user: { login: "ci-human" },
            });
            return { data: { id } };
          }),
          updateComment: vi.fn(),
        },
        paginate: vi.fn(
          async (
            fn: (p: Record<string, unknown>) => Promise<{ data: unknown[] }>,
            params: Record<string, unknown>,
          ) => (await fn(params)).data,
        ),
        graphql: vi.fn(async () => ({})),
      }) as unknown as Octokit;

    await upsertCombinedSummary(
      makeSeedOctokit(),
      REF,
      assembleCombinedSummary(
        [makeSection("code", SHA_B, { scope: "frontend" })],
        REF,
        { scope: "frontend" },
      ),
      { scope: "frontend", createdReviewIds: [701] },
    );
    await upsertCombinedSummary(
      makeSeedOctokit(),
      REF,
      assembleCombinedSummary(
        [makeSection("code", SHA_A, { scope: "frontend", blockers: 1 })],
        REF,
        { scope: "frontend" },
      ),
      { scope: "frontend", createdReviewIds: [702] },
    );

    // 1. Dismissal under a shared PAT (non-bot) reads the newest clean summary
    // (comment 1) for state AND merges recorded reviewId 702 from duplicate comment 2.
    const dismissedIds: number[] = [];
    const dismissOctokit = {
      users: {
        getAuthenticated: vi.fn(async () => ({ data: { login: "ci-human" } })),
      },
      issues: {
        listComments: vi.fn(async () => ({
          data: storedComments.map((c) => ({ ...c })),
        })),
        updateComment: vi.fn(
          async (params: { comment_id: number; body: string }) => {
            const target = storedComments.find(
              (c) => c.id === params.comment_id,
            );
            if (target) target.body = params.body;
            return { data: { id: params.comment_id } };
          },
        ),
        createComment: vi.fn(),
      },
      pulls: {
        get: vi.fn(async () => ({
          data: { state: "open", merged: false, head: { sha: SHA_B } },
        })),
        listReviews: vi.fn(async () => ({
          data: [
            {
              id: 701,
              state: "CHANGES_REQUESTED",
              commit_id: SHA_A,
              user: { login: "ci-human" },
              body: makeReviewMarker("code", SHA_A, "frontend"),
            },
            {
              id: 702,
              state: "CHANGES_REQUESTED",
              commit_id: SHA_A,
              user: { login: "ci-human" },
              body: makeReviewMarker("code", SHA_A, "frontend"),
            },
          ],
        })),
        listCommentsForReview: vi.fn(async () => ({ data: [] })),
        dismissReview: vi.fn(async (params: { review_id: number }) => {
          dismissedIds.push(params.review_id);
          return { data: { id: params.review_id } };
        }),
      },
      paginate: vi.fn(
        async (
          fn: (p: Record<string, unknown>) => Promise<{ data: unknown[] }>,
          params: Record<string, unknown>,
        ) => (await fn(params)).data,
      ),
      graphql: vi.fn(async () => ({
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        },
      })),
    } as unknown as Octokit;

    const dismissResult = await dismissStaleLoupeRequestChanges(
      dismissOctokit,
      REF,
      logger,
      {
        runHeadSha: SHA_B,
        hasActiveBlockers: false,
        degraded: false,
        incomplete: false,
        scope: "frontend",
        requireSummary: true,
      },
    );
    expect(dismissResult).toEqual({ dismissedReviewIds: [701, 702] });
    expect(dismissedIds).toEqual([701, 702]);

    // 2. Subsequent upsertCombinedSummary carries forward BOTH 701 and 702.
    const upserted = await upsertCombinedSummary(
      dismissOctokit,
      REF,
      assembleCombinedSummary(
        [makeSection("code", SHA_C, { scope: "frontend" })],
        REF,
        { scope: "frontend" },
      ),
      { scope: "frontend" },
    );
    expect(
      parseTrustedCombinedSummary(upserted.body, "frontend")?.state?.reviewIds,
    ).toEqual(expect.arrayContaining([701, 702]));
  });

  it("clears unrecorded scoped bot reviews on scope-cleared baseline resets using clearedSha metadata", async () => {
    const logger = makeLogger();
    const dismissedIds: number[] = [];
    const resetRow = {
      verdict: "➖ Not run",
      scope: "whenChanged trigger unmatched.",
      clearedSha: SHA_C,
      notRun: true,
      blockers: 0,
      unanchoredBlockers: 0,
      warnings: 0,
      nits: 0,
    };
    const resetSection: CombinedSectionEntry = {
      reviewer: "code",
      row: resetRow,
      content: [
        encodeSummaryRow(resetRow),
        SCOPE_CLEARED_STUB_MARKER,
        makeBaselineResetMarker("code", "frontend"),
      ].join("\n"),
    };
    const resetSummary = [
      assembleCombinedSummary([resetSection], REF, { scope: "frontend" }),
      makeCombinedSummaryMarker("frontend"),
    ].join("\n\n");

    // Confirm incremental baseline remains reset (no sha= stamped on the marker).
    const history: PullHistory = {
      self: "loupe-bot[bot]",
      issueComments: [
        {
          user: { login: "loupe-bot[bot]" },
          created_at: "2026-01-01T00:00:00Z",
          body: resetSummary,
        },
      ],
      reviews: Promise.resolve([]),
    };
    expect(
      await getLastReviewed(
        {} as unknown as Octokit,
        REF,
        "code",
        history,
        "frontend",
      ),
    ).toEqual({ unknown: false });

    const octokit = {
      users: {
        getAuthenticated: vi.fn(async () => ({
          data: { login: "loupe-bot[bot]" },
        })),
      },
      pulls: {
        get: vi.fn(async () => ({
          data: { state: "open", merged: false, head: { sha: SHA_C } },
        })),
        listReviews: vi.fn(async () => ({
          data: [
            {
              id: 960,
              state: "CHANGES_REQUESTED",
              commit_id: SHA_B,
              user: { login: "loupe-bot[bot]" },
              body: makeReviewMarker("code", SHA_B, "frontend"),
            },
          ],
        })),
        listCommentsForReview: vi.fn(async () => ({ data: [] })),
        dismissReview: vi.fn(async (params: { review_id: number }) => {
          dismissedIds.push(params.review_id);
          return { data: { id: params.review_id } };
        }),
      },
      paginate: vi.fn(
        async (
          fn: (p: Record<string, unknown>) => Promise<{ data: unknown[] }>,
          params: Record<string, unknown>,
        ) => (await fn(params)).data,
      ),
      graphql: vi.fn(async () => ({
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        },
      })),
    } as unknown as Octokit;

    const result = await dismissStaleLoupeRequestChanges(octokit, REF, logger, {
      runHeadSha: SHA_C,
      hasActiveBlockers: false,
      degraded: false,
      incomplete: false,
      scope: "frontend",
      combinedSummaryBody: resetSummary,
      requireCombinedSummary: true,
    });
    expect(result).toEqual({ dismissedReviewIds: [960] });
    expect(dismissedIds).toEqual([960]);
  });

  it("refuses to dismiss an unreviewed blocker recorded in an older duplicate same-scope combined summary", async () => {
    const logger = makeLogger();
    const unanchoredRow = {
      verdict: "🔴 1",
      scope: "1 file",
      sha: SHA_A,
      blockers: 1,
      unanchoredBlockers: 1,
      warnings: 0,
      nits: 0,
    };
    const unanchoredMigrationsSection: CombinedSectionEntry = {
      reviewer: "migrations",
      row: unanchoredRow,
      content: [
        "#### PR-level concerns",
        "- 🔴 Unanchored migration blocker",
        encodeSummaryRow(unanchoredRow),
        makeSummaryMarker("migrations", SHA_A, "frontend"),
      ].join("\n"),
    };

    const storedComments: {
      id: number;
      node_id: string;
      created_at: string;
      updated_at: string;
      body: string;
      user: { login: string };
    }[] = [];

    const makeSeedOctokit = () =>
      ({
        users: {
          getAuthenticated: vi.fn(async () => ({
            data: { login: "ci-human" },
          })),
        },
        issues: {
          listComments: vi.fn(async () => ({ data: [] })),
          createComment: vi.fn(async (params: { body: string }) => {
            const id = storedComments.length + 1;
            storedComments.push({
              id,
              node_id: `IC_${id}`,
              created_at:
                id === 1 ? "2026-01-01T00:00:00Z" : "2026-01-01T00:01:00Z",
              updated_at:
                id === 1 ? "2026-01-01T00:10:00Z" : "2026-01-01T00:02:00Z",
              body: params.body,
              user: { login: "ci-human" },
            });
            return { data: { id } };
          }),
          updateComment: vi.fn(),
        },
        paginate: vi.fn(
          async (
            fn: (p: Record<string, unknown>) => Promise<{ data: unknown[] }>,
            params: Record<string, unknown>,
          ) => (await fn(params)).data,
        ),
        graphql: vi.fn(async () => ({})),
      }) as unknown as Octokit;

    // Comment 1 (newer updated_at): covers only "code" cleanly, reviewId 701.
    await upsertCombinedSummary(
      makeSeedOctokit(),
      REF,
      assembleCombinedSummary(
        [makeSection("code", SHA_B, { scope: "frontend" })],
        REF,
        { scope: "frontend" },
      ),
      { scope: "frontend", createdReviewIds: [701] },
    );
    // Comment 2 (older duplicate): covers "migrations" with an unanchored blocker, reviewId 702.
    await upsertCombinedSummary(
      makeSeedOctokit(),
      REF,
      assembleCombinedSummary([unanchoredMigrationsSection], REF, {
        scope: "frontend",
      }),
      { scope: "frontend", createdReviewIds: [702] },
    );

    const dismissedIds: number[] = [];
    const buildOctokit = () =>
      ({
        users: {
          getAuthenticated: vi.fn(async () => ({
            data: { login: "ci-human" },
          })),
        },
        issues: {
          listComments: vi.fn(async () => ({
            data: storedComments.map((c) => ({ ...c })),
          })),
          updateComment: vi.fn(
            async (params: { comment_id: number; body: string }) => {
              const target = storedComments.find(
                (c) => c.id === params.comment_id,
              );
              if (target) {
                target.body = params.body;
                target.updated_at = "2026-01-01T00:20:00Z";
              }
              return { data: { id: params.comment_id } };
            },
          ),
          createComment: vi.fn(),
        },
        pulls: {
          get: vi.fn(async () => ({
            data: { state: "open", merged: false, head: { sha: SHA_B } },
          })),
          listReviews: vi.fn(async () => ({
            data: [
              {
                id: 701,
                state: "CHANGES_REQUESTED",
                commit_id: SHA_A,
                user: { login: "ci-human" },
                body: makeReviewMarker("code", SHA_A, "frontend"),
              },
              {
                id: 702,
                state: "CHANGES_REQUESTED",
                commit_id: SHA_A,
                user: { login: "ci-human" },
                body: makeReviewMarker("migrations", SHA_A, "frontend"),
              },
            ],
          })),
          listCommentsForReview: vi.fn(async () => ({ data: [] })),
          dismissReview: vi.fn(async (params: { review_id: number }) => {
            dismissedIds.push(params.review_id);
            return { data: { id: params.review_id } };
          }),
        },
        paginate: vi.fn(
          async (
            fn: (p: Record<string, unknown>) => Promise<{ data: unknown[] }>,
            params: Record<string, unknown>,
          ) => (await fn(params)).data,
        ),
        graphql: vi.fn(async () => ({
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [],
              },
            },
          },
        })),
      }) as unknown as Octokit;

    // 1. Even under `@loupe dismiss` (`allowAnchoredInlineBlockers: true`),
    // dismissal must fail closed because "migrations" has an unassessed
    // unanchored blocker in the older duplicate summary.
    const blockedResult = await dismissStaleLoupeRequestChanges(
      buildOctokit(),
      REF,
      logger,
      {
        runHeadSha: SHA_B,
        hasActiveBlockers: false,
        degraded: false,
        incomplete: false,
        allowAnchoredInlineBlockers: true,
        scope: "frontend",
        requireSummary: true,
      },
    );
    expect(blockedResult).toEqual({
      dismissedReviewIds: [],
      skippedReason: "preserved-unanchored-blockers",
    });
    expect(dismissedIds).toEqual([]);

    // 2. A raw concurrent delta summary for "migrations" (before upsert retires
    // duplicate #2) cannot clear the prior unanchored blocker in duplicate #2.
    const deltaRow = {
      verdict: "✅ No issues",
      scope: "1 file (delta)",
      sha: SHA_B,
      priorSha: SHA_A,
      blockers: 0,
      unanchoredBlockers: 0,
      warnings: 0,
      nits: 0,
      clean: true,
    };
    const deltaMigrationsSection: CombinedSectionEntry = {
      reviewer: "migrations",
      row: deltaRow,
      content: [
        "<!-- loupe:delta -->",
        encodeSummaryRow(deltaRow),
        makeSummaryMarker("migrations", SHA_B, "frontend"),
      ].join("\n"),
    };
    const origComment1Body = storedComments[0]?.body ?? "";
    const rawDeltaSummary = [
      assembleCombinedSummary(
        [
          makeSection("code", SHA_B, { scope: "frontend" }),
          deltaMigrationsSection,
        ],
        REF,
        { scope: "frontend" },
      ),
      '<!-- loupe:state:{"v":1,"reviewers":{"code":{"b":0,"u":0},"migrations":{"b":0,"u":0}},"reviewIds":[701]} -->',
      makeCombinedSummaryMarker("frontend"),
    ].join("\n\n");
    if (storedComments[0]) {
      storedComments[0].body = rawDeltaSummary;
    }
    const rawDeltaDismiss = await dismissStaleLoupeRequestChanges(
      buildOctokit(),
      REF,
      logger,
      {
        runHeadSha: SHA_B,
        hasActiveBlockers: false,
        degraded: false,
        incomplete: false,
        allowAnchoredInlineBlockers: true,
        scope: "frontend",
        requireSummary: true,
      },
    );
    expect(rawDeltaDismiss).toEqual({
      dismissedReviewIds: [],
      skippedReason: "preserved-unanchored-blockers",
    });
    expect(dismissedIds).toEqual([]);
    if (storedComments[0]) {
      storedComments[0].body = origComment1Body;
    }

    // 3. A partial upsert covering only "code" must preserve "migrations"'s
    // blocking state from the duplicate summary alongside merging reviewIds
    // and retiring the duplicate, and a subsequent delta still carries `u: 1`.
    const partialUpsert = await upsertCombinedSummary(
      buildOctokit(),
      REF,
      assembleCombinedSummary(
        [makeSection("code", SHA_B, { scope: "frontend" })],
        REF,
        { scope: "frontend" },
      ),
      { scope: "frontend" },
    );
    const partialState = parseTrustedCombinedSummary(
      partialUpsert.body,
      "frontend",
    )?.state;
    expect(partialState?.reviewIds).toEqual(expect.arrayContaining([701, 702]));
    expect(partialState?.reviewers.migrations).toEqual({ b: 1, u: 1 });
    expect(storedComments[1]?.body).toContain("<!-- loupe:summary:stale -->");

    await upsertCombinedSummary(
      buildOctokit(),
      REF,
      assembleCombinedSummary(
        [
          makeSection("code", SHA_B, { scope: "frontend" }),
          deltaMigrationsSection,
        ],
        REF,
        { scope: "frontend" },
      ),
      { scope: "frontend" },
    );
    const deltaDismiss = await dismissStaleLoupeRequestChanges(
      buildOctokit(),
      REF,
      logger,
      {
        runHeadSha: SHA_B,
        hasActiveBlockers: false,
        degraded: false,
        incomplete: false,
        allowAnchoredInlineBlockers: true,
        scope: "frontend",
        requireSummary: true,
      },
    );
    expect(deltaDismiss).toEqual({
      dismissedReviewIds: [],
      skippedReason: "preserved-unanchored-blockers",
    });
    expect(dismissedIds).toEqual([]);

    // 4. Once a clean full reassessment covers BOTH "code" and "migrations",
    // both 701 and 702 are safely dismissed.
    await upsertCombinedSummary(
      buildOctokit(),
      REF,
      assembleCombinedSummary(
        [
          makeSection("code", SHA_B, { scope: "frontend" }),
          makeSection("migrations", SHA_B, { scope: "frontend" }),
        ],
        REF,
        { scope: "frontend" },
      ),
      { scope: "frontend" },
    );
    const clearedDismiss = await dismissStaleLoupeRequestChanges(
      buildOctokit(),
      REF,
      logger,
      {
        runHeadSha: SHA_B,
        hasActiveBlockers: false,
        degraded: false,
        incomplete: false,
        allowAnchoredInlineBlockers: true,
        scope: "frontend",
        requireSummary: true,
      },
    );
    expect(clearedDismiss).toEqual({ dismissedReviewIds: [701, 702] });
    expect(dismissedIds).toEqual([701, 702]);
  });

  it("carries duplicate unanchored blockers into visible rows/overview, retires duplicates, and prevents delta resurrection after full clearance", async () => {
    const unanchoredRow = {
      verdict: "🔴 1",
      scope: "1 file",
      sha: SHA_A,
      blockers: 1,
      unanchoredBlockers: 1,
      warnings: 0,
      nits: 0,
    };
    const unanchoredMigrationsSection: CombinedSectionEntry = {
      reviewer: "migrations",
      row: unanchoredRow,
      content: [
        "#### PR-level concerns",
        "- 🔴 Unanchored migration blocker",
        encodeSummaryRow(unanchoredRow),
        makeSummaryMarker("migrations", SHA_A, "frontend"),
      ].join("\n"),
    };
    const deltaRow = {
      verdict: "✅ No issues",
      scope: "1 file (delta)",
      sha: SHA_B,
      priorSha: SHA_A,
      blockers: 0,
      unanchoredBlockers: 0,
      warnings: 0,
      nits: 0,
      clean: true,
    };
    const deltaMigrationsSection: CombinedSectionEntry = {
      reviewer: "migrations",
      row: deltaRow,
      content: [
        "<!-- loupe:delta -->",
        encodeSummaryRow(deltaRow),
        makeSummaryMarker("migrations", SHA_B, "frontend"),
      ].join("\n"),
    };

    const storedComments: Array<{
      id: number;
      node_id: string;
      created_at: string;
      updated_at: string;
      body: string;
      user: { login: string };
    }> = [];
    const makeSeedOctokit = () =>
      ({
        users: {
          getAuthenticated: vi.fn(async () => ({
            data: { login: "loupe-bot[bot]" },
          })),
        },
        issues: {
          listComments: vi.fn(async () => ({ data: [] })),
          createComment: vi.fn(async (params: { body: string }) => {
            const id = storedComments.length + 1;
            storedComments.push({
              id,
              node_id: `IC_${id}`,
              created_at:
                id === 1 ? "2026-01-01T00:00:00Z" : "2026-01-01T00:01:00Z",
              updated_at:
                id === 1 ? "2026-01-01T00:10:00Z" : "2026-01-01T00:02:00Z",
              body: params.body,
              user: { login: "loupe-bot[bot]" },
            });
            return { data: { id } };
          }),
          updateComment: vi.fn(),
        },
        paginate: vi.fn(
          async (
            fn: (p: Record<string, unknown>) => Promise<{ data: unknown[] }>,
            params: Record<string, unknown>,
          ) => (await fn(params)).data,
        ),
        graphql: vi.fn(async () => ({})),
      }) as unknown as Octokit;

    // Seed comment 1 (clean "code") and duplicate comment 2 (unanchored "migrations" blocker).
    await upsertCombinedSummary(
      makeSeedOctokit(),
      REF,
      assembleCombinedSummary(
        [makeSection("code", SHA_A, { scope: "frontend" })],
        REF,
        { scope: "frontend" },
      ),
      { scope: "frontend", createdReviewIds: [701] },
    );
    await upsertCombinedSummary(
      makeSeedOctokit(),
      REF,
      assembleCombinedSummary([unanchoredMigrationsSection], REF, {
        scope: "frontend",
      }),
      { scope: "frontend", createdReviewIds: [702] },
    );

    const makeUpsertOctokit = (failDuplicateRetirement = false) =>
      ({
        users: {
          getAuthenticated: vi.fn(async () => ({
            data: { login: "loupe-bot[bot]" },
          })),
        },
        issues: {
          listComments: vi.fn(async () => ({
            data: storedComments.map((c) => ({ ...c })),
          })),
          updateComment: vi.fn(
            async (params: { comment_id: number; body: string }) => {
              if (failDuplicateRetirement && params.comment_id === 2) {
                throw new Error("transient 502");
              }
              const target = storedComments.find(
                (c) => c.id === params.comment_id,
              );
              if (target) {
                target.body = params.body;
                target.updated_at = "2026-01-01T00:20:00Z";
              }
              return { data: { id: params.comment_id } };
            },
          ),
          createComment: vi.fn(),
        },
        paginate: vi.fn(
          async (
            fn: (p: Record<string, unknown>) => Promise<{ data: unknown[] }>,
            params: Record<string, unknown>,
          ) => (await fn(params)).data,
        ),
        graphql: vi.fn(async () => ({})),
      }) as unknown as Octokit;

    // 1. Clean delta encountering an unassessed unanchored blocker in duplicate #2
    // writes `carriedUnanchoredBlockers: 1` into the visible section row and
    // updates the overview heading to blocking (not `✅ No issues`).
    const savedBeforeDelta = storedComments.map((c) => ({ ...c }));
    const deltaUpsert = await upsertCombinedSummary(
      makeUpsertOctokit(),
      REF,
      assembleCombinedSummary(
        [
          makeSection("code", SHA_B, { scope: "frontend" }),
          deltaMigrationsSection,
        ],
        REF,
        { scope: "frontend" },
      ),
      { scope: "frontend" },
    );
    expect(deltaUpsert.body).toContain('"carriedUnanchoredBlockers":1');
    expect(deltaUpsert.body).toContain('"unanchoredBlockers":1');
    expect(
      carriedCountsFromCombinedSummary(deltaUpsert.body).get("migrations")
        ?.blockers,
    ).toBe(1);
    expect(storedComments[1]?.body).toContain("<!-- loupe:summary:stale -->");

    // 2. Restore the active duplicate and simulate a clean full reassessment
    // where retiring duplicate #2 fails transiently; a subsequent clean delta
    // still must not resurrect the superseded blocker from #2.
    storedComments.splice(
      0,
      storedComments.length,
      ...savedBeforeDelta.map((c) => ({ ...c })),
    );
    await upsertCombinedSummary(
      makeUpsertOctokit(true),
      REF,
      assembleCombinedSummary(
        [
          makeSection("code", SHA_B, { scope: "frontend" }),
          makeSection("migrations", SHA_B, { scope: "frontend" }),
        ],
        REF,
        { scope: "frontend" },
      ),
      { scope: "frontend" },
    );
    expect(storedComments[1]?.body).not.toContain(
      "<!-- loupe:summary:stale -->",
    );

    const postClearDelta = await upsertCombinedSummary(
      makeUpsertOctokit(false),
      REF,
      assembleCombinedSummary(
        [
          makeSection("code", SHA_C, { scope: "frontend" }),
          deltaMigrationsSection,
        ],
        REF,
        { scope: "frontend" },
      ),
      { scope: "frontend" },
    );
    expect(postClearDelta.body).not.toContain('"carriedUnanchoredBlockers":1');
    expect(postClearDelta.body.split("\n")[0]).toContain("✅ No issues");
    expect(
      parseTrustedCombinedSummary(postClearDelta.body, "frontend")?.state
        ?.reviewers.migrations,
    ).toEqual({ b: 0, u: 0 });
    expect(storedComments[1]?.body).toContain("<!-- loupe:summary:stale -->");
  });

  it("creates a scoped standalone clearance summary only when an orphaned prior-head review exists", async () => {
    const logger = makeLogger();
    const buildStandaloneOctokit = (
      reviews: Array<{
        id: number;
        state: string;
        commit_id: string;
        submitted_at: string;
        user: { login: string };
        body: string;
      }>,
    ) => {
      const comments: Array<{
        id: number;
        created_at: string;
        updated_at: string;
        user: { login: string };
        body: string;
      }> = [];
      const dismissedIds: number[] = [];
      const octokit = {
        users: {
          getAuthenticated: vi.fn(async () => ({
            data: { login: "loupe-bot[bot]" },
          })),
        },
        issues: {
          listComments: vi.fn(async () => ({
            data: comments.map((c) => ({ ...c })),
          })),
          createComment: vi.fn(async (params: { body: string }) => {
            const id = comments.length + 1;
            comments.push({
              id,
              created_at: "2026-01-01T00:10:00Z",
              updated_at: "2026-01-01T00:10:00Z",
              user: { login: "loupe-bot[bot]" },
              body: params.body,
            });
            return { data: { id } };
          }),
          updateComment: vi.fn(
            async (params: { comment_id: number; body: string }) => {
              const target = comments.find((c) => c.id === params.comment_id);
              if (target) {
                target.body = params.body;
                target.updated_at = "2026-01-01T00:20:00Z";
              }
              return { data: { id: params.comment_id } };
            },
          ),
        },
        pulls: {
          get: vi.fn(async () => ({
            data: { state: "open", merged: false, head: { sha: SHA_B } },
          })),
          listReviews: vi.fn(async () => ({ data: reviews })),
          listCommentsForReview: vi.fn(async () => ({ data: [] })),
          dismissReview: vi.fn(async (params: { review_id: number }) => {
            dismissedIds.push(params.review_id);
            return { data: { id: params.review_id } };
          }),
        },
        paginate: vi.fn(
          async (
            fn: (p: Record<string, unknown>) => Promise<{ data: unknown[] }>,
            params: Record<string, unknown>,
          ) => (await fn(params)).data,
        ),
        graphql: vi.fn(async () => ({
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [],
              },
            },
          },
        })),
      } as unknown as Octokit;
      return { octokit, comments, dismissedIds };
    };

    // 1. No orphaned review for ("frontend", "migrations") (only sibling scope
    // "backend" and a same-head review): remains a no-op with zero comments.
    const noOrphan = buildStandaloneOctokit([
      {
        id: 801,
        state: "CHANGES_REQUESTED",
        commit_id: SHA_A,
        submitted_at: "2026-01-01T00:00:00Z",
        user: { login: "loupe-bot[bot]" },
        body: makeReviewMarker("migrations", SHA_A, "backend"),
      },
      {
        id: 802,
        state: "CHANGES_REQUESTED",
        commit_id: SHA_B,
        submitted_at: "2026-01-01T00:05:00Z",
        user: { login: "loupe-bot[bot]" },
        body: makeReviewMarker("migrations", SHA_B, "frontend"),
      },
    ]);
    expect(
      await clearScopeClearedStandaloneSummary(
        noOrphan.octokit,
        REF,
        {
          reviewerName: "migrations",
          headSha: SHA_B,
          resetBaseline: true,
          commentScope: "frontend",
        },
        logger,
      ),
    ).toBe(false);
    expect(noOrphan.comments).toHaveLength(0);

    // 2. First-run orphan review from prior head SHA_A for ("frontend", "migrations"):
    // creates scoped clearance summary with `clearedSha: SHA_B`, keeps baseline
    // reset, and lets dismissal clear the orphaned review without touching "backend".
    const withOrphan = buildStandaloneOctokit([
      {
        id: 810,
        state: "CHANGES_REQUESTED",
        commit_id: SHA_A,
        submitted_at: "2026-01-01T00:00:00Z",
        user: { login: "loupe-bot[bot]" },
        body: makeReviewMarker("migrations", SHA_A, "frontend"),
      },
      {
        id: 811,
        state: "CHANGES_REQUESTED",
        commit_id: SHA_A,
        submitted_at: "2026-01-01T00:00:00Z",
        user: { login: "loupe-bot[bot]" },
        body: makeReviewMarker("migrations", SHA_A, "backend"),
      },
    ]);
    expect(
      await clearScopeClearedStandaloneSummary(
        withOrphan.octokit,
        REF,
        {
          reviewerName: "migrations",
          headSha: SHA_B,
          resetBaseline: true,
          commentScope: "frontend",
        },
        logger,
      ),
    ).toBe(true);
    expect(withOrphan.comments).toHaveLength(1);
    expect(withOrphan.comments[0]?.body).toContain(
      makeBaselineResetMarker("migrations", "frontend"),
    );
    expect(withOrphan.comments[0]?.body).toContain(`"clearedSha":"${SHA_B}"`);
    await expect(
      getLastReviewed(
        withOrphan.octokit,
        REF,
        "migrations",
        {
          self: "loupe-bot[bot]",
          issueComments: withOrphan.comments,
          reviews: Promise.resolve([]),
        },
        "frontend",
      ),
    ).resolves.toEqual({ unknown: false });

    const dismissed = await dismissStaleLoupeRequestChanges(
      withOrphan.octokit,
      REF,
      logger,
      {
        runHeadSha: SHA_B,
        hasActiveBlockers: false,
        degraded: false,
        incomplete: false,
        scope: "frontend",
      },
    );
    expect(dismissed).toEqual({ dismissedReviewIds: [810] });
    expect(withOrphan.dismissedIds).toEqual([810]);
  });

  it("isolates listResolvedLoupeFindings and dismissal suppression across commentScope values", async () => {
    const logger = makeLogger();
    const findingBody =
      "**🔴 Null dereference**\n\n`user.id` throws when `user` is null.";
    const frontendMarker = makeMarker("code", SHA_A, "frontend");
    const backendMarker = makeMarker("code", SHA_A, "backend");
    const unscopedMarker = makeMarker("code", SHA_A);

    const graphql = vi.fn(async () => ({
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                id: "T_FE",
                isResolved: true,
                isOutdated: false,
                viewerCanResolve: true,
                path: "src/app.ts",
                line: 2,
                originalLine: 2,
                resolvedBy: { login: "alice" },
                comments: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      id: "C_FE",
                      databaseId: 101,
                      url: "https://github.com/acme/monorepo/pull/77#discussion_r101",
                      author: { login: "loupe-bot[bot]" },
                      authorAssociation: "NONE",
                      body: `${findingBody}\n\n${frontendMarker}`,
                      replyTo: null,
                    },
                  ],
                },
              },
              {
                id: "T_UNSCOPED",
                isResolved: true,
                isOutdated: false,
                viewerCanResolve: true,
                path: "src/other.ts",
                line: 2,
                originalLine: 2,
                resolvedBy: { login: "alice" },
                comments: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      id: "C_UN",
                      databaseId: 102,
                      url: "https://github.com/acme/monorepo/pull/77#discussion_r102",
                      author: { login: "loupe-bot[bot]" },
                      authorAssociation: "NONE",
                      body: `${findingBody}\n\n${unscopedMarker}`,
                      replyTo: null,
                    },
                  ],
                },
              },
              {
                id: "T_BE",
                isResolved: true,
                isOutdated: false,
                viewerCanResolve: true,
                path: "src/backend.ts",
                line: 2,
                originalLine: 2,
                resolvedBy: { login: "alice" },
                comments: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      id: "C_BE",
                      databaseId: 103,
                      url: "https://github.com/acme/monorepo/pull/77#discussion_r103",
                      author: { login: "loupe-bot[bot]" },
                      authorAssociation: "NONE",
                      body: `${findingBody}\n\n${backendMarker}`,
                      replyTo: null,
                    },
                  ],
                },
              },
            ],
          },
        },
      },
    }));

    const createdReviews: unknown[] = [];
    const octokit = {
      users: {
        getAuthenticated: vi.fn(async () => ({
          data: { login: "loupe-bot[bot]" },
        })),
      },
      repos: {
        getCollaboratorPermissionLevel: vi.fn(async () => ({
          data: { permission: "write" },
        })),
      },
      pulls: {
        get: vi.fn(async () => ({
          data: {
            title: "Test PR",
            body: "",
            state: "open",
            merged: false,
            head: { sha: SHA_B },
            base: { sha: SHA_A },
          },
        })),
        listFiles: vi.fn(async () => ({
          data: [
            {
              filename: "src/app.ts",
              status: "modified",
              patch: "@@ -1,1 +1,2 @@\n const a = 1;\n+const b = user.id;",
            },
          ],
        })),
        listReviews: vi.fn(async () => ({ data: [] })),
        listReviewComments: vi.fn(async () => ({ data: [] })),
        createReview: vi.fn(async (params: unknown) => {
          createdReviews.push(params);
          return { data: { id: 500 } };
        }),
      },
      issues: {
        listComments: vi.fn(async () => ({ data: [] })),
        createComment: vi.fn(async () => ({ data: { id: 600 } })),
        updateComment: vi.fn(async () => ({ data: { id: 600 } })),
      },
      paginate: vi.fn(
        async (
          fn: (p: Record<string, unknown>) => Promise<{ data: unknown[] }>,
          params: Record<string, unknown>,
        ) => (await fn(params)).data,
      ),
      graphql,
    } as unknown as Octokit;

    // Direct listResolvedLoupeFindings scope isolation.
    const feResolved = await listResolvedLoupeFindings(
      octokit,
      REF,
      undefined,
      { scope: "frontend", matchScopeExactly: true },
    );
    expect(feResolved.map((r) => r.path)).toEqual(["src/app.ts"]);

    const beResolved = await listResolvedLoupeFindings(
      octokit,
      REF,
      undefined,
      { scope: "backend", matchScopeExactly: true },
    );
    expect(beResolved.map((r) => r.path)).toEqual(["src/backend.ts"]);

    const unscopedResolved = await listResolvedLoupeFindings(
      octokit,
      REF,
      undefined,
      { matchScopeExactly: true },
    );
    expect(unscopedResolved.map((r) => r.path)).toEqual(["src/other.ts"]);

    // End-to-end: a dismissal in "frontend" must NOT suppress a blocker on src/app.ts
    // in "backend" or unscoped reviews.
    const harness = {
      name: "fake-scope-dismissal",
      credentialKeys: [],
      available: async () => true,
      review: async () =>
        JSON.stringify({
          summary: "Found blocker",
          findings: [
            {
              path: "src/app.ts",
              line: 2,
              severity: "blocker",
              title: "Null dereference",
              body: "`user.id` throws when `user` is null.",
            },
          ],
          concerns: [],
        }),
    };

    const backendProduced = await produceReview({
      octokit,
      ref: REF,
      harness,
      workdir: "/tmp",
      harnessEnv: {},
      conventionPaths: [],
      reviewerName: "code",
      commentScope: "backend",
      agentic: false,
      verify: false,
      logger,
    });
    expect(backendProduced.inline).toHaveLength(1);
    expect(backendProduced.diagnostics.dismissedDropped).toBe(0);

    await publishReview(octokit, REF, backendProduced, logger);
    const postedReview = createdReviews[0] as
      | { readonly event?: string; readonly comments?: readonly unknown[] }
      | undefined;
    expect(postedReview?.comments).toHaveLength(1);
    expect(postedReview?.event).toBe("REQUEST_CHANGES");

    const frontendProduced = await produceReview({
      octokit,
      ref: REF,
      harness,
      workdir: "/tmp",
      harnessEnv: {},
      conventionPaths: [],
      reviewerName: "code",
      commentScope: "frontend",
      agentic: false,
      verify: false,
      logger,
    });
    expect(frontendProduced.inline).toHaveLength(0);
    expect(frontendProduced.diagnostics.dismissedDropped).toBe(1);
  });
});

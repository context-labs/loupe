import type { Logger } from "@loupe/logger";
import type { Octokit } from "@octokit/rest";
import { describe, expect, it, vi } from "vitest";

import {
  assembleCombinedSummary,
  dismissStaleLoupeRequestChanges,
  encodeSummaryRow,
  getLastReviewed,
  isAnyCombinedSummaryMarker,
  isCombinedSummaryMarkerLine,
  makeBaselineResetMarker,
  makeCombinedSummaryMarker,
  makeSummaryMarker,
  normalizeCommentScope,
  parseTrustedCombinedSummary,
  upsertCombinedSummary,
  type CombinedSectionEntry,
  type PullHistory,
} from "../src/github";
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
});

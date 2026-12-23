import type { Logger } from "@loupe/logger";
import type { Octokit } from "@octokit/rest";
import { describe, expect, it, vi } from "vitest";

import {
  aggregateReviewOutcomes,
  applyCarriedSummaryCounts,
  buildCheckRunOutput,
  CHECK_RUN_EXTERNAL_ID,
  checkRunConclusion,
  checkRunExternalId,
  collectCheckRunAnnotations,
  createInProgressCheckRun,
  formatCheckRunName,
  MAX_CHECK_RUN_ANNOTATIONS,
  publishReviewCheckRun,
  reconcileOrphanedInProgressCheckRuns,
  type CheckRunAggregate,
  type CheckRunReviewerOutcome,
  type CheckRunReviewerResult,
} from "../src/check-run";
import {
  encodeSummaryRow,
  upsertCombinedSummary,
  type ReviewDiagnostics,
} from "../src/github";
import type { Finding } from "../src/types";

const HEAD = "a".repeat(40);
const OTHER = "c".repeat(40);

const f = (
  path: string,
  line: number,
  severity: Finding["severity"],
  body: string,
  extra: Partial<Finding> = {},
): Finding => ({ path, line, severity, body, ...extra });

const ok = (
  name: string,
  result: Partial<CheckRunReviewerResult> = {},
): CheckRunReviewerOutcome => ({
  name,
  ok: true,
  result: {
    requestedChanges: false,
    inline: [],
    overflow: [],
    reviewedHeadSha: HEAD,
    ...result,
  },
});
const failed = (name: string): CheckRunReviewerOutcome => ({
  name,
  ok: false,
  error: "boom",
});
const notRun = (name: string): CheckRunReviewerOutcome =>
  ok(name, { reviewedHeadSha: undefined });

function makeLogger() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(),
  };
}

const ref = { owner: "acme", repo: "app" };
const asOctokit = (checks: unknown): Octokit =>
  ({ checks }) as unknown as Octokit;
const httpError = (status: number, message = `HTTP ${status}`) =>
  Object.assign(new Error(message), { status });

describe("checkRunConclusion", () => {
  const conclusion = (outcomes: CheckRunReviewerOutcome[], sf = false) =>
    checkRunConclusion(aggregateReviewOutcomes(outcomes), sf);

  it("is action_required on blockers or requestedChanges, even with failures", () => {
    expect(
      conclusion([ok("a", { inline: [f("x.ts", 1, "blocker", "b")] })]),
    ).toBe("action_required");
    expect(conclusion([ok("a", { requestedChanges: true })])).toBe(
      "action_required",
    );
    expect(
      conclusion([
        ok("a", { overflow: [f("x.ts", 1, "blocker", "b")] }),
        failed("b"),
      ]),
    ).toBe("action_required");
  });

  it("is neutral when a reviewer failed or the summary failed", () => {
    expect(conclusion([ok("a"), failed("b")])).toBe("neutral");
    expect(conclusion([ok("a")], true)).toBe("neutral");
  });

  it("is neutral when nothing was reviewed", () => {
    expect(conclusion([notRun("a"), ok("b", { titleSkipped: true })])).toBe(
      "neutral",
    );
    expect(conclusion([])).toBe("neutral");
  });

  it("is success when at least one reviewer ran with zero blockers", () => {
    expect(conclusion([ok("a")])).toBe("success");
    expect(
      conclusion([
        ok("a", {
          inline: [f("x.ts", 1, "warning", "w")],
          concerns: [{ title: "c", detail: "d", severity: "nit" }],
        }),
        notRun("b"),
      ]),
    ).toBe("success");
  });

  it("counts a blocker carried only in the reviewer's summary row", () => {
    const summaryBody =
      'text\n<!-- loupe:row:{"verdict":"x","scope":"y","blockers":0,"unanchoredBlockers":2} -->';
    const agg = aggregateReviewOutcomes([ok("a", { summaryBody })]);
    expect(agg.blockers).toBe(2);
    expect(checkRunConclusion(agg)).toBe("action_required");
  });
});

describe("collectCheckRunAnnotations", () => {
  it("collects inline, overflow, and 422-demoted findings with level mapping", () => {
    const { annotations, total } = collectCheckRunAnnotations([
      ok("code", {
        inline: [f("a.ts", 3, "nit", "inline nit")],
        overflow: [f("b.ts", 7, "warning", "overflow warn")],
        demotedBy422: [f("c.ts", 9, "blocker", "demoted blocker")],
      }),
    ]);
    expect(total).toBe(3);
    expect(annotations.map((a) => [a.path, a.annotation_level])).toEqual([
      ["c.ts", "failure"],
      ["b.ts", "warning"],
      ["a.ts", "notice"],
    ]);
    expect(annotations[0]!.title).toBe("demoted blocker");
  });

  it("dedupes cross-reviewer duplicates and prefixes multi-reviewer titles", () => {
    const dup = f("a.ts", 3, "warning", "Same   Issue", { title: "Leak" });
    const { annotations } = collectCheckRunAnnotations([
      ok("one", { inline: [dup] }),
      ok("two", { inline: [{ ...dup, title: "leak " }] }),
      ok("three", { inline: [{ ...dup, severity: "nit" }] }),
    ]);
    expect(annotations).toHaveLength(2);
    expect(annotations[0]!.title).toBe("[one] Leak");
    expect(annotations[1]!.annotation_level).toBe("notice");
  });

  it("keeps same-title findings with different bodies or line ranges", () => {
    const first = f("a.ts", 3, "warning", "First issue", { title: "Leak" });
    const { annotations, total } = collectCheckRunAnnotations([
      ok("one", { inline: [first, { ...first, body: "Second issue" }] }),
      ok("two", {
        inline: [
          { ...first, body: " FIRST   ISSUE " },
          { ...first, startLine: 2 },
        ],
      }),
    ]);
    expect(total).toBe(3);
    expect(annotations.map((a) => [a.start_line, a.message])).toEqual([
      [3, "First issue"],
      [3, "Second issue"],
      [2, "First issue"],
    ]);
  });

  it("ranks by severity and caps at 50", () => {
    const nits = Array.from({ length: 60 }, (_, i) =>
      f("n.ts", i + 1, "nit", `nit ${i}`),
    );
    const { annotations, total } = collectCheckRunAnnotations([
      ok("a", { inline: nits, overflow: [f("z.ts", 1, "blocker", "late")] }),
    ]);
    expect(total).toBe(61);
    expect(annotations).toHaveLength(MAX_CHECK_RUN_ANNOTATIONS);
    expect(annotations[0]!.path).toBe("z.ts");
    expect(annotations[1]!.start_line).toBe(1);
  });

  it("drops invalid paths/lines and normalizes start/end lines", () => {
    const { annotations } = collectCheckRunAnnotations([
      ok("a", {
        inline: [
          f("", 3, "nit", "empty path"),
          f("   ", 3, "nit", "blank path"),
          f("a.ts", 0, "nit", "zero line"),
          f("a.ts", 2.5, "nit", "fractional"),
          f("a.ts", 10, "nit", "range", { startLine: 5 }),
          f("b.ts", 10, "nit", "inverted", { startLine: 20 }),
        ],
      }),
    ]);
    expect(annotations.map((a) => [a.path, a.start_line, a.end_line])).toEqual([
      ["a.ts", 5, 10],
      ["b.ts", 10, 10],
    ]);
  });

  it("ignores withheld (stale) and failed reviewers", () => {
    const { annotations } = collectCheckRunAnnotations([
      ok("a", {
        inline: [f("a.ts", 1, "blocker", "x")],
        skipped: { reason: "head-moved" },
      }),
      failed("b"),
    ]);
    expect(annotations).toHaveLength(0);
  });

  it("truncates long titles and messages", () => {
    const { annotations } = collectCheckRunAnnotations([
      ok("a", {
        inline: [
          f("a.ts", 1, "nit", "m".repeat(10_000), { title: "t".repeat(400) }),
        ],
      }),
    ]);
    expect(annotations[0]!.title.length).toBe(255);
    expect(annotations[0]!.message.length).toBe(4_000);
    expect(annotations[0]!.message.endsWith("…")).toBe(true);
  });
});

describe("buildCheckRunOutput", () => {
  it("titles counts, failures, and no-op runs", () => {
    expect(
      buildCheckRunOutput([
        ok("a", {
          inline: [f("a.ts", 1, "warning", "w")],
          overflow: [f("a.ts", 2, "nit", "n"), f("a.ts", 3, "nit", "n2")],
        }),
      ]).output.title,
    ).toBe("1 warning, 2 nits");
    expect(buildCheckRunOutput([ok("a")]).output.title).toBe("No issues");
    expect(buildCheckRunOutput([ok("a"), failed("b")]).output.title).toBe(
      "Review incomplete: 1 reviewer failed",
    );
    expect(buildCheckRunOutput([notRun("a")]).output.title).toBe(
      "Nothing to review",
    );
    expect(
      buildCheckRunOutput([ok("a", { requestedChanges: true })]).output.title,
    ).toBe("1 blocker");
  });

  it("keeps the summary under GitHub's output limit", () => {
    const many = Array.from({ length: 3_000 }, (_, i) =>
      ok(`reviewer-${"x".repeat(30)}-${i}`),
    );
    const { output } = buildCheckRunOutput(many);
    expect(output.summary.length).toBeLessThanOrEqual(60_000);
  });
});

describe("publishReviewCheckRun", () => {
  it("creates a completed check run on the reviewed head", async () => {
    const logger = makeLogger();
    const create = vi.fn(async () => ({ data: { id: 11 } }));
    const res = await publishReviewCheckRun(
      asOctokit({ create }),
      ref,
      [ok("a", { inline: [f("a.ts", 4, "blocker", "bad")] })],
      { logger: logger as unknown as Logger },
    );
    expect(res).toMatchObject({
      published: true,
      mode: "created",
      headSha: HEAD,
      conclusion: "action_required",
      annotations: 1,
    });
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: "acme",
        repo: "app",
        name: "Loupe Review",
        head_sha: HEAD,
        status: "completed",
        conclusion: "action_required",
        external_id: CHECK_RUN_EXTERNAL_ID,
      }),
    );
  });

  it("fails open at info level on 403 (missing checks: write)", async () => {
    const logger = makeLogger();
    const create = vi.fn(async () => {
      throw httpError(403, "Resource not accessible by integration");
    });
    const res = await publishReviewCheckRun(
      asOctokit({ create }),
      ref,
      [ok("a")],
      {
        logger: logger as unknown as Logger,
      },
    );
    expect(res).toEqual({
      published: false,
      skippedReason: "missing-permission",
    });
    expect(logger.info).toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("fails open at warn level on other API errors", async () => {
    const logger = makeLogger();
    const create = vi.fn(async () => {
      throw httpError(500);
    });
    const res = await publishReviewCheckRun(
      asOctokit({ create }),
      ref,
      [ok("a")],
      {
        logger: logger as unknown as Logger,
      },
    );
    expect(res).toEqual({ published: false, skippedReason: "api-error" });
    expect(logger.warn).toHaveBeenCalled();
  });

  it("is a no-op when the Octokit has no checks API", async () => {
    const res = await publishReviewCheckRun(
      {} as unknown as Octokit,
      ref,
      [ok("a")],
      { logger: makeLogger() as unknown as Logger },
    );
    expect(res).toEqual({ published: false, skippedReason: "no-checks-api" });
  });

  it("updates an existing annotation-free loupe run, else falls back to create", async () => {
    const logger = makeLogger();
    const listForRef = vi.fn(async () => ({
      data: {
        check_runs: [
          { id: 1, external_id: null, output: { annotations_count: 0 } },
          {
            id: 7,
            external_id: CHECK_RUN_EXTERNAL_ID,
            output: { annotations_count: 0 },
          },
        ],
      },
    }));
    const update = vi.fn(async () => ({ data: { id: 7 } }));
    const create = vi.fn(async () => ({ data: { id: 8 } }));
    const res = await publishReviewCheckRun(
      asOctokit({ listForRef, update, create }),
      ref,
      [ok("a")],
      { logger: logger as unknown as Logger },
    );
    expect(res).toMatchObject({
      published: true,
      mode: "updated",
      checkRunId: 7,
    });
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ check_run_id: 7, conclusion: "success" }),
    );
    expect(create).not.toHaveBeenCalled();

    update.mockRejectedValueOnce(httpError(403));
    const res2 = await publishReviewCheckRun(
      asOctokit({ listForRef, update, create }),
      ref,
      [ok("a")],
      { logger: logger as unknown as Logger },
    );
    expect(res2).toMatchObject({
      published: true,
      mode: "created",
      checkRunId: 8,
    });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("never updates a run that already has annotations (GitHub appends them)", async () => {
    const listForRef = vi.fn(async () => ({
      data: {
        check_runs: [
          {
            id: 7,
            external_id: CHECK_RUN_EXTERNAL_ID,
            output: { annotations_count: 3 },
          },
        ],
      },
    }));
    const update = vi.fn(async () => ({ data: { id: 7 } }));
    const create = vi.fn(async () => ({ data: { id: 9 } }));
    const res = await publishReviewCheckRun(
      asOctokit({ listForRef, update, create }),
      ref,
      [ok("a")],
      { logger: makeLogger() as unknown as Logger },
    );
    expect(res).toMatchObject({ mode: "created" });
    expect(update).not.toHaveBeenCalled();
  });

  it("still creates when listing check runs is forbidden", async () => {
    const listForRef = vi.fn(async () => {
      throw httpError(403);
    });
    const create = vi.fn(async () => ({ data: { id: 3 } }));
    const res = await publishReviewCheckRun(
      asOctokit({ listForRef, create }),
      ref,
      [ok("a")],
      { logger: makeLogger() as unknown as Logger },
    );
    expect(res).toMatchObject({ published: true, mode: "created" });
  });

  it("retries without annotations when GitHub rejects them with 422", async () => {
    const create = vi
      .fn()
      .mockRejectedValueOnce(httpError(422))
      .mockResolvedValueOnce({ data: { id: 4 } });
    const res = await publishReviewCheckRun(
      asOctokit({ create }),
      ref,
      [ok("a", { inline: [f("a.ts", 1, "nit", "n")] })],
      { logger: makeLogger() as unknown as Logger },
    );
    expect(res).toMatchObject({ published: true, annotations: 0 });
    const second = create.mock.calls[1]![0] as {
      output: { annotations: unknown[] };
    };
    expect(second.output.annotations).toEqual([]);
  });

  it.each([
    [
      "a withheld (head-moved) reviewer",
      [ok("a"), ok("b", { skipped: { reason: "head-moved" } })],
      "stale",
    ],
    [
      "a merged PR",
      [ok("a", { skipped: { reason: "merged" }, reviewedHeadSha: undefined })],
      "stale",
    ],
    [
      "reviewers that disagree on the head",
      [ok("a"), ok("b", { reviewedHeadSha: OTHER })],
      "head-moved",
    ],
    ["no head at all", [notRun("a")], "no-head-sha"],
  ] as const)("skips on %s", async (_label, outcomes, reason) => {
    const create = vi.fn(async () => ({ data: { id: 1 } }));
    const res = await publishReviewCheckRun(
      asOctokit({ create }),
      ref,
      outcomes as unknown as CheckRunReviewerOutcome[],
      { logger: makeLogger() as unknown as Logger },
    );
    expect(res).toEqual({ published: false, skippedReason: reason });
    expect(create).not.toHaveBeenCalled();
  });

  it("skips when the PR is no longer open", async () => {
    const create = vi.fn(async () => ({ data: { id: 1 } }));
    const res = await publishReviewCheckRun(
      asOctokit({ create }),
      ref,
      [ok("a")],
      {
        logger: makeLogger() as unknown as Logger,
        prOpen: false,
      },
    );
    expect(res).toEqual({ published: false, skippedReason: "pr-not-open" });
    expect(create).not.toHaveBeenCalled();
  });

  it("uses the fallback head for all-empty-scope runs (neutral)", async () => {
    const create = vi.fn(async () => ({ data: { id: 2 } }));
    const res = await publishReviewCheckRun(
      asOctokit({ create }),
      ref,
      [notRun("a")],
      { logger: makeLogger() as unknown as Logger, fallbackHeadSha: OTHER },
    );
    expect(res).toMatchObject({
      published: true,
      headSha: OTHER,
      conclusion: "neutral",
    });
  });

  it("marks a summary failure neutral and names custom checks", async () => {
    const create = vi.fn(async () => ({ data: { id: 2 } }));
    await publishReviewCheckRun(asOctokit({ create }), ref, [ok("a")], {
      logger: makeLogger() as unknown as Logger,
      summaryFailed: true,
      name: "Loupe Review (code)",
    });
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Loupe Review (code)",
        conclusion: "neutral",
      }),
    );
  });

  it("disables Octokit retries on check run writes", async () => {
    const create = vi.fn(async () => ({ data: { id: 3 } }));
    await publishReviewCheckRun(asOctokit({ create }), ref, [ok("a")], {
      logger: makeLogger() as unknown as Logger,
    });
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ request: { retries: 0 } }),
    );
  });

  const ownRun = (extra: Record<string, unknown> = {}) => ({
    id: 7,
    external_id: CHECK_RUN_EXTERNAL_ID,
    output: { annotations_count: 0 },
    ...extra,
  });

  it("never creates a duplicate after an ambiguous 500/network update failure", async () => {
    for (const err of [httpError(500), new Error("socket hang up")]) {
      const logger = makeLogger();
      const listForRef = vi.fn(async () => ({
        data: { check_runs: [ownRun()] },
      }));
      const update = vi.fn(async () => {
        throw err;
      });
      const create = vi.fn(async () => ({ data: { id: 8 } }));
      const res = await publishReviewCheckRun(
        asOctokit({ listForRef, update, create }),
        ref,
        [ok("a")],
        { logger: logger as unknown as Logger },
      );
      expect(create).not.toHaveBeenCalled();
      expect(listForRef).toHaveBeenCalledTimes(2);
      expect(res).toMatchObject({
        published: false,
        skippedReason: "api-error",
      });
    }
  });

  it("confirms an ambiguous update that actually landed", async () => {
    const listForRef = vi
      .fn()
      .mockResolvedValueOnce({ data: { check_runs: [ownRun()] } })
      .mockResolvedValueOnce({
        data: {
          check_runs: [
            ownRun({
              status: "completed",
              conclusion: "success",
              output: { annotations_count: 0, title: "No issues" },
            }),
          ],
        },
      });
    const update = vi.fn(async () => {
      throw httpError(502);
    });
    const create = vi.fn(async () => ({ data: { id: 8 } }));
    const res = await publishReviewCheckRun(
      asOctokit({ listForRef, update, create }),
      ref,
      [ok("a")],
      { logger: makeLogger() as unknown as Logger },
    );
    expect(create).not.toHaveBeenCalled();
    expect(res).toMatchObject({
      published: true,
      mode: "updated",
      checkRunId: 7,
    });
  });

  it("falls back to create on definitive 404 (not owned) update rejections", async () => {
    const listForRef = vi.fn(async () => ({
      data: { check_runs: [ownRun()] },
    }));
    const update = vi.fn(async () => {
      throw httpError(404);
    });
    const create = vi.fn(async () => ({ data: { id: 8 } }));
    const res = await publishReviewCheckRun(
      asOctokit({ listForRef, update, create }),
      ref,
      [ok("a")],
      { logger: makeLogger() as unknown as Logger },
    );
    expect(res).toMatchObject({ published: true, mode: "created" });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("skips when the final head check finds the head moved or the PR closed", async () => {
    const create = vi.fn(async () => ({ data: { id: 9 } }));
    const moved = await publishReviewCheckRun(
      asOctokit({ create }),
      ref,
      [ok("a")],
      {
        logger: makeLogger() as unknown as Logger,
        checkHead: async () => ({ publishable: false, reason: "head-moved" }),
      },
    );
    const closed = await publishReviewCheckRun(
      asOctokit({ create }),
      ref,
      [ok("a")],
      {
        logger: makeLogger() as unknown as Logger,
        checkHead: async () => ({ publishable: false, reason: "merged" }),
      },
    );
    expect(moved).toEqual({ published: false, skippedReason: "head-moved" });
    expect(closed).toEqual({ published: false, skippedReason: "pr-not-open" });
    expect(create).not.toHaveBeenCalled();
  });
});

describe("carried and partially published counts", () => {
  it.each([
    { mode: "full", currentUnanchored: 1, expected: 1 },
    { mode: "delta", currentUnanchored: 0, expected: 2 },
  ])(
    "counts $expected blocker(s) after merging a $mode summary",
    async ({ mode, currentUnanchored, expected }) => {
      const summary = (unanchoredBlockers: number, delta = false) =>
        [
          "## 🔍 Loupe review",
          "<!-- loupe:section:code:start -->",
          ...(delta ? ["<!-- loupe:delta -->"] : []),
          encodeSummaryRow({
            verdict: "🔴 1 blocker",
            scope: "1 file",
            blockers: 1,
            unanchoredBlockers,
          }),
          "<!-- loupe:section:code:end -->",
          "<!-- loupe:summary:combined -->",
        ].join("\n");
      const octokit = {
        paginate: vi.fn(async () => [
          { id: 1, user: { login: "github-actions[bot]" }, body: summary(1) },
        ]),
        issues: {
          listComments: vi.fn(),
          updateComment: vi.fn(async () => ({})),
        },
      } as unknown as Octokit;
      const delta = mode === "delta";
      const { body } = await upsertCombinedSummary(
        octokit,
        { ...ref, pull_number: 7 },
        summary(currentUnanchored, delta),
      );
      const finding = f("a.ts", 3, "blocker", "current blocker");
      const outcome = ok(
        "code",
        delta ? { inline: [finding] } : { overflow: [finding] },
      );
      expect(
        aggregateReviewOutcomes(applyCarriedSummaryCounts([outcome], body))
          .blockers,
      ).toBe(expected);
    },
  );

  it("raises a clean delta run to action_required from a carried summary blocker", () => {
    const body = [
      "<!-- loupe:section:code:start -->",
      `### code\n\n${encodeSummaryRow({ verdict: "✅ No issues", scope: "delta", blockers: 0, unanchoredBlockers: 1 })}`,
      "<!-- loupe:section:code:end -->",
      "<!-- loupe:section:other:start -->",
      `### other\n\n${encodeSummaryRow({ verdict: "🔴 3", scope: "x", blockers: 3 })}`,
      "<!-- loupe:section:other:end -->",
    ].join("\n");
    const outcomes = applyCarriedSummaryCounts([ok("code")], body);
    expect(outcomes[0]).toMatchObject({
      carried: { blockers: 1, warnings: 0, nits: 0 },
    });
    const agg = aggregateReviewOutcomes(outcomes);
    // `other` is outside this run's reviewers and is not counted.
    expect(agg.blockers).toBe(1);
    expect(checkRunConclusion(agg)).toBe("action_required");
    // Without the merged summary the same run reads clean (the bug).
    expect(checkRunConclusion(aggregateReviewOutcomes([ok("code")]))).toBe(
      "success",
    );
  });

  it("leaves outcomes untouched when the summary shows nothing extra", () => {
    const o = ok("code", { inline: [f("a.ts", 1, "blocker", "b")] });
    const body = `<!-- loupe:section:code:start -->\n${encodeSummaryRow({ verdict: "🔴 1", scope: "x", blockers: 1 })}\n<!-- loupe:section:code:end -->`;
    expect(applyCarriedSummaryCounts([o], body)[0]).toBe(o);
  });

  it("keeps a failed reviewer's already-published REQUEST_CHANGES", () => {
    const partial: CheckRunReviewerOutcome = {
      name: "code",
      ok: false,
      error: "422 bisection failed",
      published: {
        requestedChanges: true,
        inline: [f("a.ts", 3, "blocker", "accepted before failure")],
      },
    };
    const agg = aggregateReviewOutcomes([partial]);
    expect(agg).toMatchObject({
      blockers: 1,
      failed: 1,
      requestedChanges: true,
    });
    expect(checkRunConclusion(agg)).toBe("action_required");
    const { annotations } = collectCheckRunAnnotations([partial]);
    expect(annotations.map((a) => a.path)).toEqual(["a.ts"]);
  });

  it("counts an in-place upgrade's REQUEST_CHANGES once, not twice", () => {
    const owner = ok("owner", {
      requestedChanges: true,
      inline: [f("a.ts", 1, "blocker", "upgraded in place")],
    });
    const upgrader = ok("upgrader", {
      requestedChanges: true,
      requestedChangesBacksUpgrade: true,
    });
    expect(aggregateReviewOutcomes([owner, upgrader]).blockers).toBe(1);
  });

  it("preserves carried summary counts on skipped (head-moved) outcomes while still blocking check-run publication", async () => {
    const body = [
      "<!-- loupe:section:code:start -->",
      encodeSummaryRow({ verdict: "🔴 1 blocker", scope: "x", blockers: 1 }),
      "<!-- loupe:section:code:end -->",
      "<!-- loupe:section:docs:start -->",
      encodeSummaryRow({ verdict: "✅ No issues", scope: "x", blockers: 0 }),
      "<!-- loupe:section:docs:end -->",
    ].join("\n");
    const outcomes = applyCarriedSummaryCounts(
      [ok("code", { skipped: { reason: "head-moved" } }), ok("docs")],
      body,
    );
    const agg = aggregateReviewOutcomes(outcomes);
    expect(agg.blockers).toBe(1);
    expect(agg.stale).toBe(1);
    expect(checkRunConclusion(agg)).toBe("action_required");

    const create = vi.fn();
    const res = await publishReviewCheckRun(
      asOctokit({ create }),
      ref,
      outcomes,
      { logger: makeLogger() as unknown as Logger },
    );
    expect(res).toEqual({ published: false, skippedReason: "stale" });
    expect(create).not.toHaveBeenCalled();
  });

  it("does not double-count carried unanchored blockers on legacy unanchored rows without unanchoredBlockers", async () => {
    const priorSummary = [
      "## 🔍 Loupe review",
      "<!-- loupe:section:code:start -->",
      encodeSummaryRow({
        verdict: "🔴 1 blocker",
        scope: "1 file",
        blockers: 1,
        unanchoredBlockers: 1,
      }),
      "<!-- loupe:section:code:end -->",
      "<!-- loupe:summary:combined -->",
    ].join("\n");
    const currentDeltaWithoutUnanchoredField = [
      "<!-- loupe:section:code:start -->",
      "<!-- loupe:delta -->",
      "#### PR-level concerns",
      "- 🔴 **Blocker**: overflow blocker",
      encodeSummaryRow({
        verdict: "🔴 1 blocker",
        scope: "1 file",
        blockers: 1,
      }),
      "<!-- loupe:section:code:end -->",
      "<!-- loupe:summary:combined -->",
    ].join("\n");
    const octokit = {
      paginate: vi.fn(async () => [
        { id: 1, user: { login: "github-actions[bot]" }, body: priorSummary },
      ]),
      issues: {
        listComments: vi.fn(),
        updateComment: vi.fn(async () => ({})),
      },
    } as unknown as Octokit;
    const { body } = await upsertCombinedSummary(
      octokit,
      { ...ref, pull_number: 8 },
      currentDeltaWithoutUnanchoredField,
    );
    const outcome = ok("code", {
      overflow: [f("a.ts", 3, "blocker", "overflow blocker")],
    });
    expect(
      aggregateReviewOutcomes(applyCarriedSummaryCounts([outcome], body))
        .blockers,
    ).toBe(1);
  });

  it("preserves prior carried unanchored blockers when a delta row omits unanchoredBlockers and has no unanchored markup", async () => {
    const priorSummary = [
      "## 🔍 Loupe review",
      "<!-- loupe:section:code:start -->",
      encodeSummaryRow({
        verdict: "🔴 1 blocker",
        scope: "1 file",
        blockers: 1,
        unanchoredBlockers: 1,
      }),
      "<!-- loupe:section:code:end -->",
      "<!-- loupe:summary:combined -->",
    ].join("\n");
    const currentDeltaAnchoredOnly = [
      "<!-- loupe:section:code:start -->",
      "<!-- loupe:delta -->",
      encodeSummaryRow({
        verdict: "🔴 1 blocker",
        scope: "1 file",
        blockers: 1,
      }),
      "<!-- loupe:section:code:end -->",
      "<!-- loupe:summary:combined -->",
    ].join("\n");
    const octokit = {
      paginate: vi.fn(async () => [
        { id: 1, user: { login: "github-actions[bot]" }, body: priorSummary },
      ]),
      issues: {
        listComments: vi.fn(),
        updateComment: vi.fn(async () => ({})),
      },
    } as unknown as Octokit;
    const { body } = await upsertCombinedSummary(
      octokit,
      { ...ref, pull_number: 9 },
      currentDeltaAnchoredOnly,
    );
    const outcome = ok("code", {
      inline: [f("a.ts", 3, "blocker", "anchored blocker")],
    });
    expect(
      aggregateReviewOutcomes(applyCarriedSummaryCounts([outcome], body))
        .blockers,
    ).toBe(2);
  });

  it("keeps annotation paths exactly and rejects control characters", () => {
    const { annotations } = collectCheckRunAnnotations([
      ok("a", {
        inline: [
          f(" padded.ts ", 1, "nit", "legal file name with spaces"),
          f("bad\npath.ts", 1, "nit", "control char"),
          f("bad\u007fpath.ts", 1, "nit", "DEL"),
        ],
      }),
    ]);
    expect(annotations.map((a) => a.path)).toEqual([" padded.ts "]);
  });
});

function makeDiagnostics(
  overrides: Partial<ReviewDiagnostics> = {},
): ReviewDiagnostics {
  return {
    mode: "agentic",
    incremental: "full",
    verify: "passed",
    malformedDropped: { findings: 0, concerns: 0 },
    salvagedFindings: 0,
    outOfScopeDropped: 0,
    profileDropped: 0,
    verifyDropped: 0,
    dismissedDropped: 0,
    cappedDropped: 0,
    crossReviewerDropped: 0,
    offDiff: 0,
    degradedLegs: [],
    ...overrides,
  };
}

describe("degraded coverage and in_progress check-run lifecycle", () => {
  it("concludes neutral (never success) when degraded is set on aggregate, option, or diagnostics", () => {
    const cleanAgg: CheckRunAggregate = aggregateReviewOutcomes([ok("code")]);
    expect(checkRunConclusion(cleanAgg)).toBe("success");
    expect(checkRunConclusion({ ...cleanAgg, degraded: true })).toBe("neutral");
    expect(checkRunConclusion(cleanAgg, false, true)).toBe("neutral");

    const fromDiag = buildCheckRunOutput([
      ok("code", {
        inline: [
          f(
            "svc/a.ts",
            2,
            "warning",
            "> **Unverified single-model blocker:** independent verification failed",
            { title: "[Unverified blocker] Potential race" },
          ),
        ],
        diagnostics: makeDiagnostics({
          verify: "failed",
          degradedLegs: ["verify:anthropic/claude-opus-4-6"],
        }),
      }),
    ]);
    expect(fromDiag.conclusion).toBe("neutral");
    expect(fromDiag.output.title).toBe("Review degraded (1 warning)");
    expect(fromDiag.output.summary).toContain("**Coverage degraded:**");
    expect(fromDiag.output.summary).toContain("verification failed");
    expect(fromDiag.output.summary).toContain(
      "verify:anthropic/claude-opus-4-6",
    );
    expect(fromDiag.output.summary).toContain("(degraded)");
    expect(fromDiag.output.annotations).toHaveLength(1);

    const fromOpt = buildCheckRunOutput([ok("code")], {
      degraded: true,
      degradedReason: "verifier timed out on minority shard",
    });
    expect(fromOpt.conclusion).toBe("neutral");
    expect(fromOpt.output.title).toBe("Review degraded");
    expect(fromOpt.output.summary).toContain(
      "verifier timed out on minority shard",
    );
  });

  it("keeps action_required when blockers exist on a degraded run while reporting coverage diagnostics", () => {
    const built = buildCheckRunOutput(
      [
        ok("code", {
          requestedChanges: true,
          inline: [f("svc/a.ts", 2, "blocker", "Confirmed SQL injection")],
          diagnostics: makeDiagnostics({
            fallbackLegs: ["openai/gpt-5.4"],
          }),
        }),
      ],
      { degradedReason: "fallback leg ran headless" },
    );
    expect(built.conclusion).toBe("action_required");
    expect(built.output.summary).toContain("**Coverage degraded:**");
    expect(built.output.summary).toContain("fallback leg ran headless");
    expect(built.output.summary).toContain("fallback legs (openai/gpt-5.4)");
  });

  it("createInProgressCheckRun creates an in_progress check run and fails open on errors", async () => {
    const logger = makeLogger();
    const create = vi.fn(async () => ({ data: { id: 42 } }));
    const created = await createInProgressCheckRun(asOctokit({ create }), ref, {
      headSha: HEAD,
      logger: logger as unknown as Logger,
      detailsUrl: "https://example.test/runs/1",
    });
    expect(created).toEqual({
      created: true,
      checkRunId: 42,
      headSha: HEAD,
    });
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: "acme",
        repo: "app",
        name: "Loupe Review",
        head_sha: HEAD,
        status: "in_progress",
        external_id: CHECK_RUN_EXTERNAL_ID,
        details_url: "https://example.test/runs/1",
        request: { retries: 0 },
      }),
    );

    const noApi = await createInProgressCheckRun(
      {} as unknown as Octokit,
      ref,
      { headSha: HEAD, logger: logger as unknown as Logger },
    );
    expect(noApi).toEqual({
      created: false,
      skippedReason: "no-checks-api",
    });

    const badSha = await createInProgressCheckRun(asOctokit({ create }), ref, {
      headSha: "not-a-sha",
      logger: logger as unknown as Logger,
    });
    expect(badSha).toEqual({
      created: false,
      skippedReason: "no-head-sha",
    });

    const denied = await createInProgressCheckRun(
      asOctokit({
        create: vi.fn(async () => {
          throw httpError(403, "Resource not accessible by integration");
        }),
      }),
      ref,
      { headSha: HEAD, logger: logger as unknown as Logger },
    );
    expect(denied).toEqual({
      created: false,
      skippedReason: "missing-permission",
    });

    const serverErr = await createInProgressCheckRun(
      asOctokit({
        create: vi.fn(async () => {
          throw httpError(500);
        }),
      }),
      ref,
      { headSha: HEAD, logger: logger as unknown as Logger },
    );
    expect(serverErr).toEqual({
      created: false,
      skippedReason: "api-error",
    });
  });

  it("updates an existing in_progress checkRunId in place without listing or creating a duplicate", async () => {
    const logger = makeLogger();
    const create = vi.fn(async () => ({ data: { id: 77 } }));
    const listForRef = vi.fn(async () => ({ data: { check_runs: [] } }));
    const update = vi.fn(async () => ({ data: { id: 77 } }));
    const octokit = asOctokit({ create, listForRef, update });

    const started = await createInProgressCheckRun(octokit, ref, {
      headSha: HEAD,
      logger: logger as unknown as Logger,
    });
    expect(started).toEqual({ created: true, checkRunId: 77, headSha: HEAD });

    const finalized = await publishReviewCheckRun(
      octokit,
      ref,
      [
        ok("code", {
          diagnostics: makeDiagnostics({ verify: "failed" }),
        }),
      ],
      {
        logger: logger as unknown as Logger,
        checkRunId: started.created ? started.checkRunId : undefined,
      },
    );
    expect(finalized).toMatchObject({
      published: true,
      checkRunId: 77,
      mode: "updated",
      headSha: HEAD,
      conclusion: "neutral",
    });
    expect(create).toHaveBeenCalledTimes(1);
    expect(listForRef).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        check_run_id: 77,
        status: "completed",
        conclusion: "neutral",
      }),
    );
  });

  it("finalizes an in_progress checkRunId to neutral when a run crashes before reviewers finish", async () => {
    const logger = makeLogger();
    const update = vi.fn(async () => ({ data: { id: 88 } }));
    const create = vi.fn(async () => ({ data: { id: 99 } }));
    const finalized = await publishReviewCheckRun(
      asOctokit({ update, create }),
      ref,
      [failed("code")],
      {
        logger: logger as unknown as Logger,
        checkRunId: 88,
        fallbackHeadSha: HEAD,
      },
    );
    expect(finalized).toMatchObject({
      published: true,
      checkRunId: 88,
      mode: "updated",
      headSha: HEAD,
      conclusion: "neutral",
    });
    expect(create).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        check_run_id: 88,
        status: "completed",
        conclusion: "neutral",
      }),
    );
  });

  it("retries checks.update once after a transient 5xx or network error when listForRef confirms in_progress with zero annotations", async () => {
    for (const err of [httpError(502), new Error("ECONNRESET")]) {
      const logger = makeLogger();
      const listForRef = vi.fn(async () => ({
        data: {
          check_runs: [
            {
              id: 91,
              external_id: CHECK_RUN_EXTERNAL_ID,
              status: "in_progress",
              output: { annotations_count: 0 },
            },
          ],
        },
      }));
      const update = vi
        .fn()
        .mockRejectedValueOnce(err)
        .mockResolvedValueOnce({ data: { id: 91 } });
      const create = vi.fn(async () => ({ data: { id: 92 } }));

      const res = await publishReviewCheckRun(
        asOctokit({ listForRef, update, create }),
        ref,
        [ok("a", { inline: [f("a.ts", 2, "warning", "warn")] })],
        {
          logger: logger as unknown as Logger,
          checkRunId: 91,
        },
      );

      expect(res).toMatchObject({
        published: true,
        checkRunId: 91,
        mode: "updated",
        headSha: HEAD,
        conclusion: "success",
        annotations: 1,
      });
      expect(listForRef).toHaveBeenCalledTimes(1);
      expect(update).toHaveBeenCalledTimes(2);
      expect(create).not.toHaveBeenCalled();
    }
  });

  it("fails open without creating a duplicate if the single in_progress retry also fails", async () => {
    const logger = makeLogger();
    const listForRef = vi.fn(async () => ({
      data: {
        check_runs: [
          {
            id: 93,
            external_id: CHECK_RUN_EXTERNAL_ID,
            status: "in_progress",
            output: { annotations_count: 0 },
          },
        ],
      },
    }));
    const update = vi
      .fn()
      .mockRejectedValueOnce(httpError(503))
      .mockRejectedValueOnce(httpError(502));
    const create = vi.fn(async () => ({ data: { id: 94 } }));

    const res = await publishReviewCheckRun(
      asOctokit({ listForRef, update, create }),
      ref,
      [ok("a")],
      { logger: logger as unknown as Logger, checkRunId: 93 },
    );

    expect(res).toEqual({
      published: false,
      skippedReason: "api-error",
      conclusion: "success",
    });
    expect(update).toHaveBeenCalledTimes(2);
    expect(create).not.toHaveBeenCalled();
  });

  it("never retries reconcileAmbiguousUpdate on 4xx, completed runs, or runs that already have annotations", async () => {
    const cases = [
      {
        label: "429 rate limit",
        err: httpError(429),
        run: {
          id: 95,
          external_id: CHECK_RUN_EXTERNAL_ID,
          status: "in_progress",
          output: { annotations_count: 0 },
        },
      },
      {
        label: "400 bad request",
        err: httpError(400),
        run: {
          id: 95,
          external_id: CHECK_RUN_EXTERNAL_ID,
          status: "in_progress",
          output: { annotations_count: 0 },
        },
      },
      {
        label: "already completed with different output",
        err: httpError(500),
        run: {
          id: 95,
          external_id: CHECK_RUN_EXTERNAL_ID,
          status: "completed",
          conclusion: "neutral",
          output: { annotations_count: 0, title: "Prior title" },
        },
      },
      {
        label: "in_progress with existing annotations",
        err: httpError(500),
        run: {
          id: 95,
          external_id: CHECK_RUN_EXTERNAL_ID,
          status: "in_progress",
          output: { annotations_count: 2 },
        },
      },
    ];

    for (const tc of cases) {
      const listForRef = vi.fn(async () => ({
        data: { check_runs: [tc.run] },
      }));
      const update = vi.fn(async () => {
        throw tc.err;
      });
      const create = vi.fn(async () => ({ data: { id: 96 } }));

      const res = await publishReviewCheckRun(
        asOctokit({ listForRef, update, create }),
        ref,
        [ok("a")],
        { logger: makeLogger() as unknown as Logger, checkRunId: 95 },
      );

      expect(res, tc.label).toEqual({
        published: false,
        skippedReason: "api-error",
        conclusion: "success",
      });
      expect(update, tc.label).toHaveBeenCalledTimes(1);
      expect(create, tc.label).not.toHaveBeenCalled();
    }
  });

  it("isolates check-run name and external_id by commentScope while keeping unscoped defaults unchanged", async () => {
    expect(checkRunExternalId()).toBe(CHECK_RUN_EXTERNAL_ID);
    expect(checkRunExternalId("   ")).toBe(CHECK_RUN_EXTERNAL_ID);
    expect(checkRunExternalId("frontend")).toBe(
      `${CHECK_RUN_EXTERNAL_ID}:frontend`,
    );

    // Scoped runs use `[<scope>]` so a full run with `commentScope: "code"`
    // never collides with an unscoped reviewer-filtered run (`Loupe Review (code)`).
    expect(formatCheckRunName()).toBe("Loupe Review");
    expect(formatCheckRunName({ reviewerFilter: "code" })).toBe(
      "Loupe Review (code)",
    );
    expect(formatCheckRunName({ scope: "code" })).toBe("Loupe Review [code]");
    expect(formatCheckRunName({ scope: "code", reviewerFilter: "code" })).toBe(
      "Loupe Review [code] (code)",
    );

    const logger = makeLogger();
    const create = vi.fn(async () => ({ data: { id: 201 } }));
    const started = await createInProgressCheckRun(asOctokit({ create }), ref, {
      headSha: HEAD,
      scope: "frontend",
      logger: logger as unknown as Logger,
    });
    expect(started).toEqual({
      created: true,
      checkRunId: 201,
      headSha: HEAD,
    });
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Loupe Review [frontend]",
        external_id: `${CHECK_RUN_EXTERNAL_ID}:frontend`,
      }),
    );

    // listForRef returns runs from unscoped + backend + frontend; scoped publish
    // must match ONLY its own external_id ("loupe-review:frontend").
    const listForRef = vi.fn(async () => ({
      data: {
        check_runs: [
          {
            id: 300,
            external_id: CHECK_RUN_EXTERNAL_ID,
            output: { annotations_count: 0 },
          },
          {
            id: 301,
            external_id: `${CHECK_RUN_EXTERNAL_ID}:backend`,
            output: { annotations_count: 0 },
          },
          {
            id: 302,
            external_id: `${CHECK_RUN_EXTERNAL_ID}:frontend`,
            output: { annotations_count: 0 },
          },
        ],
      },
    }));
    const update = vi.fn(async () => ({ data: { id: 302 } }));
    const createFinal = vi.fn(async () => ({ data: { id: 303 } }));
    const published = await publishReviewCheckRun(
      asOctokit({ listForRef, update, create: createFinal }),
      ref,
      [ok("code")],
      {
        logger: logger as unknown as Logger,
        scope: "frontend",
      },
    );
    expect(published).toMatchObject({
      published: true,
      checkRunId: 302,
      mode: "updated",
    });
    expect(listForRef).toHaveBeenCalledWith(
      expect.objectContaining({
        check_name: "Loupe Review [frontend]",
      }),
    );
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        check_run_id: 302,
        name: "Loupe Review [frontend]",
        external_id: `${CHECK_RUN_EXTERNAL_ID}:frontend`,
      }),
    );
    expect(createFinal).not.toHaveBeenCalled();
  });
});

describe("reconcileOrphanedInProgressCheckRuns", () => {
  const OLD_SHA = "b".repeat(40);
  const NEW_SHA = "c".repeat(40);
  const prRef = { owner: "acme", repo: "app", pull_number: 7 };
  const prExternalId = checkRunExternalId(undefined, prRef.pull_number);

  it("cancels strictly older PR-scoped in_progress Loupe checks on prior SHAs and current head under serializedPrLock=true while never touching newer commits or other PRs", async () => {
    const listCommits = vi.fn(async () => ({
      data: [{ sha: OLD_SHA }, { sha: HEAD }, { sha: NEW_SHA }],
    }));
    const listForRef = vi.fn(async ({ ref: sha }: { ref: string }) => ({
      data: {
        check_runs:
          sha === OLD_SHA
            ? [
                {
                  id: 10,
                  status: "in_progress",
                  external_id: prExternalId,
                  pull_requests: [{ number: 7 }],
                },
                {
                  // Newer checkRunId on a prior SHA (e.g. force-push/re-run) must NOT be cancelled
                  id: 30,
                  status: "in_progress",
                  external_id: prExternalId,
                  pull_requests: [{ number: 7 }],
                },
                {
                  // Shared commit on another PR (different external_id) must NOT be cancelled
                  id: 9,
                  status: "in_progress",
                  external_id: checkRunExternalId(undefined, 99),
                  pull_requests: [{ number: 99 }],
                },
                {
                  // Legacy unscoped external_id with another PR in pull_requests must NOT be cancelled
                  id: 8,
                  status: "in_progress",
                  external_id: CHECK_RUN_EXTERNAL_ID,
                  pull_requests: [{ number: 99 }],
                },
                {
                  id: 11,
                  status: "in_progress",
                  external_id: "unrelated-other-tool",
                },
                {
                  id: 12,
                  status: "completed",
                  external_id: prExternalId,
                },
              ]
            : [
                {
                  id: 20,
                  status: "in_progress",
                  external_id: prExternalId,
                },
                {
                  id: 21,
                  status: "in_progress",
                  external_id: prExternalId,
                },
              ],
      },
    }));
    const update = vi.fn(async () => ({ data: {} }));
    const octokit = {
      pulls: { listCommits },
      checks: { listForRef, update },
    } as unknown as Octokit;

    const res = await reconcileOrphanedInProgressCheckRuns(octokit, prRef, {
      currentHeadSha: HEAD,
      currentCheckRunId: 21,
      serializedPrLock: true,
      logger: makeLogger() as unknown as Logger,
    });
    expect(res).toEqual({ cancelledIds: [10, 20] });
    // Newer commit NEW_SHA pushed after HEAD must NEVER be inspected!
    expect(listForRef).toHaveBeenCalledTimes(2);
    expect(listForRef).toHaveBeenCalledWith(
      expect.objectContaining({ ref: OLD_SHA }),
    );
    expect(listForRef).toHaveBeenCalledWith(
      expect.objectContaining({ ref: HEAD }),
    );
    expect(update).toHaveBeenCalledTimes(2);
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        check_run_id: 10,
        status: "completed",
        conclusion: "cancelled",
        external_id: prExternalId,
      }),
    );
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        check_run_id: 20,
        status: "completed",
        conclusion: "cancelled",
        external_id: prExternalId,
      }),
    );
  });

  it("skips reconciliation completely when serializedPrLock=false so a concurrent run never cancels a live prior-head check", async () => {
    const listCommits = vi.fn();
    const listForRef = vi.fn();
    const update = vi.fn();
    const octokit = {
      pulls: { listCommits },
      checks: { listForRef, update },
    } as unknown as Octokit;

    const res = await reconcileOrphanedInProgressCheckRuns(octokit, prRef, {
      currentHeadSha: HEAD,
      currentCheckRunId: 21,
      serializedPrLock: false,
      logger: makeLogger() as unknown as Logger,
    });
    expect(res).toEqual({ cancelledIds: [] });
    expect(listCommits).not.toHaveBeenCalled();
    expect(listForRef).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it("skips listCommits reconciliation when currentHeadSha is not found in the PR commit list (force-push/truncated page)", async () => {
    const listCommits = vi.fn(async () => ({
      data: [{ sha: OLD_SHA }, { sha: NEW_SHA }],
    }));
    const listForRef = vi.fn(async () => ({ data: { check_runs: [] } }));
    const update = vi.fn(async () => ({ data: {} }));
    const octokit = {
      pulls: { listCommits },
      checks: { listForRef, update },
    } as unknown as Octokit;

    const res = await reconcileOrphanedInProgressCheckRuns(octokit, prRef, {
      currentHeadSha: HEAD,
      currentCheckRunId: 21,
      serializedPrLock: true,
      logger: makeLogger() as unknown as Logger,
    });
    expect(res).toEqual({ cancelledIds: [] });
    // listCommits skipped OLD_SHA/NEW_SHA because HEAD was absent; only HEAD itself is checked.
    expect(listForRef).toHaveBeenCalledTimes(1);
    expect(listForRef).toHaveBeenCalledWith(
      expect.objectContaining({ ref: HEAD }),
    );
    expect(update).not.toHaveBeenCalled();
  });

  it("also cancels strictly older PR-scoped in_progress runs on currentHeadSha when serializedPrLock=true", async () => {
    const listCommits = vi.fn(async () => ({ data: [{ sha: HEAD }] }));
    const listForRef = vi.fn(async () => ({
      data: {
        check_runs: [
          { id: 19, status: "in_progress", external_id: prExternalId },
          { id: 21, status: "in_progress", external_id: prExternalId },
          { id: 25, status: "in_progress", external_id: prExternalId },
        ],
      },
    }));
    const update = vi.fn(async () => ({ data: {} }));
    const octokit = {
      pulls: { listCommits },
      checks: { listForRef, update },
    } as unknown as Octokit;

    const res = await reconcileOrphanedInProgressCheckRuns(octokit, prRef, {
      currentHeadSha: HEAD,
      currentCheckRunId: 21,
      serializedPrLock: true,
      logger: makeLogger() as unknown as Logger,
    });
    expect(res).toEqual({ cancelledIds: [19] });
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ check_run_id: 19, conclusion: "cancelled" }),
    );
  });

  it("fails open when listCommits or listForRef errors", async () => {
    const octokit = {
      pulls: {
        listCommits: vi.fn(async () => {
          throw httpError(500);
        }),
      },
      checks: {
        listForRef: vi.fn(async () => {
          throw httpError(403);
        }),
        update: vi.fn(),
      },
    } as unknown as Octokit;

    const res = await reconcileOrphanedInProgressCheckRuns(octokit, prRef, {
      currentHeadSha: HEAD,
      currentCheckRunId: 21,
      serializedPrLock: true,
      logger: makeLogger() as unknown as Logger,
    });
    expect(res).toEqual({ cancelledIds: [] });
  });
});

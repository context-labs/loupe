import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import type { Harness, HarnessContext } from "@loupe/harness";
import type { Logger } from "@loupe/logger";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  buildEvalReport,
  compareEvalReports,
  groupReplayCases,
  matchFindingsToGroundTruth,
  parseReplayDatasetJsonl,
  renderEvalReportMarkdown,
  scorePredictionsJsonl,
  type PredictedEvalFinding,
  type ReplayCaseResult,
} from "../src/eval";
import { runReplayEval } from "../src/index";
import {
  buildReplayDatasetJsonl,
  type HarvestedPrSummary,
  type ReplayDatasetEntry,
} from "../src/scorecard";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeLogger(): Logger {
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(),
  };
  logger.child.mockReturnValue(logger);
  return logger as unknown as Logger;
}

function git(cwd: string, args: readonly string[]): string {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Eval Test",
      GIT_AUTHOR_EMAIL: "eval@example.com",
      GIT_COMMITTER_NAME: "Eval Test",
      GIT_COMMITTER_EMAIL: "eval@example.com",
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

function initGitRepo(): string {
  const dir = makeTempDir("loupe-eval-repo-");
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.name", "Eval Test"]);
  git(dir, ["config", "user.email", "eval@example.com"]);
  return dir;
}

function makeEntry(
  overrides: Partial<ReplayDatasetEntry> = {},
): ReplayDatasetEntry {
  return {
    pr: 101,
    url: "https://github.com/org/repo/pull/101",
    baseSha: "1111111111111111111111111111111111111111",
    headSha: "2222222222222222222222222222222222222222",
    reviewer: "correctness",
    severity: "blocker",
    path: "src/auth.ts",
    line: 25,
    title: "Missing null check before reading token payload",
    body: "Decoding the token can return null when header is malformed, causing a null dereference.",
    outcome: "fixed",
    humanReply: "Good catch, fixed in next commit",
    ...overrides,
  };
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop() as string, { recursive: true, force: true });
  }
  vi.clearAllMocks();
});

describe("parseReplayDatasetJsonl", () => {
  it("parses valid JSONL, ignores blank lines, and round-trips buildReplayDatasetJsonl", () => {
    const prs: HarvestedPrSummary[] = [
      {
        number: 42,
        title: "feat: auth guard",
        url: "https://github.com/org/repo/pull/42",
        state: "MERGED",
        createdAt: "2026-12-01T00:00:00Z",
        mergedAt: "2026-12-01T01:00:00Z",
        baseSha: "aaaa111",
        headSha: "bbbb222",
        files: ["src/auth.ts"],
        findings: [
          {
            prNumber: 42,
            prUrl: "https://github.com/org/repo/pull/42",
            baseSha: "aaaa111",
            headSha: "bbbb222",
            reviewer: "security",
            sha: "bbbb222",
            severity: "blocker",
            path: "src/auth.ts",
            line: 14,
            title: "Missing tenant check",
            body: "Handler queries records without filtering by tenantId.",
            bodySnippet:
              "Handler queries records without filtering by tenantId.",
            url: "https://github.com/org/repo/pull/42#discussion_r1",
            createdAt: "2026-12-01T00:10:00Z",
            isResolved: true,
            isOutdated: true,
            replies: [],
            humanReply: null,
            outcome: "fixed",
          },
        ],
      },
    ];

    const jsonl = `\n${buildReplayDatasetJsonl(prs)}\n   \r\n`;
    const parsed = parseReplayDatasetJsonl(jsonl);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({
      pr: 42,
      baseSha: "aaaa111",
      headSha: "bbbb222",
      reviewer: "security",
      severity: "blocker",
      path: "src/auth.ts",
      line: 14,
      outcome: "fixed",
      humanReply: null,
    });
  });

  it("throws clear line-numbered error on malformed JSON", () => {
    const valid = JSON.stringify(makeEntry());
    const badJsonl = `${valid}\n\n{not-valid-json\n`;
    expect(() => parseReplayDatasetJsonl(badJsonl)).toThrow(
      /Malformed JSON on line 3:/,
    );
  });

  it("throws clear line-numbered error on missing or invalid fields", () => {
    const invalidRow = JSON.stringify({
      pr: 12,
      url: "https://github.com/org/repo/pull/12",
      baseSha: "abc",
      headSha: "def",
      reviewer: "correctness",
      severity: "critical",
      path: "src/a.ts",
      line: 10,
      title: "Bad severity",
      body: "Body",
      outcome: "fixed",
      humanReply: null,
    });
    expect(() => parseReplayDatasetJsonl(`\n${invalidRow}`)).toThrow(
      /Invalid replay dataset entry on line 2:.*severity/,
    );
  });
});

describe("groupReplayCases", () => {
  it("groups entries by (pr, baseSha, headSha) in deterministic order and separates fixed/dismissed", () => {
    const entries = [
      makeEntry({ pr: 20, baseSha: "b1", headSha: "h1", outcome: "fixed" }),
      makeEntry({
        pr: 10,
        baseSha: "b2",
        headSha: "h2",
        outcome: "dismissed",
        reviewer: "style",
      }),
      makeEntry({
        pr: 20,
        baseSha: "b1",
        headSha: "h1",
        outcome: "dismissed",
        reviewer: "security",
      }),
      makeEntry({
        pr: 20,
        baseSha: "b1",
        headSha: "h1",
        outcome: "ignored",
      }),
      makeEntry({
        pr: 20,
        baseSha: "b1",
        headSha: "h3",
        outcome: "fixed",
      }),
    ];

    const cases = groupReplayCases(entries);
    expect(cases).toHaveLength(3);
    expect(cases[0]?.pr).toBe(20);
    expect(cases[0]?.headSha).toBe("h1");
    expect(cases[0]?.fixedFindings).toHaveLength(1);
    expect(cases[0]?.dismissedFindings).toHaveLength(1);
    expect(cases[0]?.otherFindings).toHaveLength(1);
    expect(cases[0]?.reviewers).toEqual(["correctness", "security"]);

    expect(cases[1]?.pr).toBe(10);
    expect(cases[1]?.dismissedFindings).toHaveLength(1);

    expect(cases[2]?.pr).toBe(20);
    expect(cases[2]?.headSha).toBe("h3");
    expect(cases[2]?.fixedFindings).toHaveLength(1);
  });
});

describe("matchFindingsToGroundTruth", () => {
  it("normalizes paths, enforces line tolerance, and matches null lines", () => {
    const gt = [
      makeEntry({
        path: "src/auth.ts",
        line: 30,
        title: "Null check missing on token payload",
        body: "Malformed header returns null payload and crashes handler.",
        outcome: "fixed",
      }),
      makeEntry({
        path: "src/db.ts",
        line: null,
        title: "SQL migration locks table without concurrently",
        body: "Create index without concurrently blocks writes.",
        outcome: "dismissed",
      }),
    ];

    const predicted: PredictedEvalFinding[] = [
      // Within 15-line tolerance (delta = 15) and leading `./` path normalization.
      {
        severity: "blocker",
        path: "./src/auth.ts",
        line: 45,
        title: "Missing null check for token payload",
        body: "When header is malformed, token payload is null and crashes.",
      },
      // Ground-truth line is null, leading `/` path normalization.
      {
        severity: "warning",
        path: "/src/db.ts",
        line: 88,
        title: "SQL migration index locks table",
        body: "Create index without concurrently locks table writes.",
      },
    ];

    const res = matchFindingsToGroundTruth(predicted, gt);
    expect(res.matchedFixed).toHaveLength(1);
    expect(res.matchedFixed[0]?.lineDelta).toBe(15);
    expect(res.missedFixed).toHaveLength(0);
    expect(res.matchedDismissed).toHaveLength(1);
    expect(res.matchedDismissed[0]?.lineDelta).toBeNull();
    expect(res.avoidedDismissed).toHaveLength(0);
    expect(res.novelPredictions).toHaveLength(0);

    // Line delta 16 exceeds default 15 tolerance -> no match.
    const tooFar = matchFindingsToGroundTruth(
      [{ ...predicted[0]!, line: 46 }],
      [gt[0]!],
    );
    expect(tooFar.matchedFixed).toHaveLength(0);
    expect(tooFar.missedFixed).toHaveLength(1);
    expect(tooFar.novelPredictions).toHaveLength(1);
  });

  it("performs 1-to-1 greedy best-match pairing so each ground truth matches at most once", () => {
    const gt = [
      makeEntry({
        path: "src/worker.ts",
        line: 50,
        title: "Swallowed promise rejection in retry worker",
        body: "Empty catch hides network timeout errors in retry worker.",
        outcome: "fixed",
      }),
    ];

    const weaker: PredictedEvalFinding = {
      severity: "warning",
      path: "src/worker.ts",
      line: 55,
      title: "Swallowed promise rejection",
      body: "Retry worker catches errors silently.",
    };
    const stronger: PredictedEvalFinding = {
      severity: "blocker",
      path: "src/worker.ts",
      line: 51,
      title: "Swallowed promise rejection in retry worker",
      body: "Empty catch hides network timeout errors in retry worker loop.",
    };

    const res = matchFindingsToGroundTruth([weaker, stronger], gt);
    expect(res.matchedFixed).toHaveLength(1);
    expect(res.matchedFixed[0]?.predicted).toEqual(stronger);
    expect(res.missedFixed).toHaveLength(0);
    expect(res.novelPredictions).toEqual([weaker]);
  });

  it("ignores ignored/open ground-truth entries and respects minSimilarity threshold", () => {
    const gt = [
      makeEntry({
        path: "src/a.ts",
        line: 10,
        title: "Cache key collision on tenant prefix",
        body: "Keys omit tenant identifier causing cross tenant cache reads.",
        outcome: "ignored",
      }),
      makeEntry({
        path: "src/a.ts",
        line: 12,
        title: "Unrelated formatting warning",
        body: "Prefer alphabetical import sorting for readability.",
        outcome: "fixed",
      }),
    ];

    const predicted: PredictedEvalFinding[] = [
      {
        severity: "warning",
        path: "src/a.ts",
        line: 11,
        title: "Cache key collision on tenant prefix",
        body: "Keys omit tenant identifier causing cross tenant cache reads.",
      },
    ];

    const res = matchFindingsToGroundTruth(predicted, gt);
    expect(res.matchedFixed).toHaveLength(0);
    expect(res.missedFixed).toHaveLength(1);
    expect(res.novelPredictions).toHaveLength(1);
  });

  it("enforces reviewer-scoped matching when predicted.reviewer is set so reviewers never cross-credit", () => {
    const gt = [
      makeEntry({
        reviewer: "security",
        path: "src/auth.ts",
        line: 30,
        title: "Missing tenant authorization check on query",
        body: "Endpoint allows cross tenant access without verifying tenantId ownership.",
        outcome: "fixed",
      }),
    ];

    // Reviewer A ("correctness") raises the exact same path/line/text as Reviewer B ("security") GT.
    const wrongReviewer: PredictedEvalFinding[] = [
      {
        reviewer: "correctness",
        severity: "blocker",
        path: "src/auth.ts",
        line: 30,
        title: "Missing tenant authorization check on query",
        body: "Endpoint allows cross tenant access without verifying tenantId ownership.",
      },
    ];
    const noCrossCredit = matchFindingsToGroundTruth(wrongReviewer, gt);
    expect(noCrossCredit.matchedFixed).toHaveLength(0);
    expect(noCrossCredit.missedFixed).toHaveLength(1);
    expect(noCrossCredit.novelPredictions).toHaveLength(1);

    // When both Reviewer A and Reviewer B raise it, only Reviewer B matches Reviewer B's GT.
    const bothReviewers: PredictedEvalFinding[] = [
      ...wrongReviewer,
      {
        reviewer: "security",
        severity: "blocker",
        path: "src/auth.ts",
        line: 31,
        title: "Missing tenant authorization check",
        body: "Endpoint allows cross tenant access without verifying tenantId.",
      },
    ];
    const scoped = matchFindingsToGroundTruth(bothReviewers, gt);
    expect(scoped.matchedFixed).toHaveLength(1);
    expect(scoped.matchedFixed[0]?.predicted.reviewer).toBe("security");
    expect(scoped.novelPredictions).toHaveLength(1);
    expect(scoped.novelPredictions[0]?.reviewer).toBe("correctness");

    // Undefined predicted.reviewer keeps deterministic path+line+text matching.
    const unscoped = matchFindingsToGroundTruth(
      [
        {
          severity: "blocker",
          path: "src/auth.ts",
          line: 30,
          title: "Missing tenant authorization check on query",
          body: "Endpoint allows cross tenant access without verifying tenantId ownership.",
        },
      ],
      gt,
    );
    expect(unscoped.matchedFixed).toHaveLength(1);
  });
});

describe("buildEvalReport, compareEvalReports, and renderEvalReportMarkdown", () => {
  function makeCaseResult(input: {
    pr: number;
    durationMs: number;
    status?: "completed" | "failed";
    error?: string;
    matchedFixedCount?: number;
    missedFixedCount?: number;
    matchedDismissedCount?: number;
    avoidedDismissedCount?: number;
    novelCount?: number;
    reviewer?: string;
  }): ReplayCaseResult {
    const reviewer = input.reviewer ?? "correctness";
    const mkPair = (outcome: "fixed" | "dismissed", idx: number) => ({
      predicted: {
        reviewer,
        severity: "warning" as const,
        path: `src/f${idx}.ts`,
        line: 10,
        body: "finding",
      },
      groundTruth: makeEntry({ pr: input.pr, reviewer, outcome }),
      similarity: 0.8,
      lineDelta: 0,
    });
    return {
      pr: input.pr,
      url: `https://github.com/org/repo/pull/${input.pr}`,
      baseSha: "aaaa1111",
      headSha: "bbbb2222",
      status: input.status ?? "completed",
      ...(input.error ? { error: input.error } : {}),
      durationMs: input.durationMs,
      predicted: [],
      match: {
        matchedFixed: Array.from(
          { length: input.matchedFixedCount ?? 0 },
          (_, i) => mkPair("fixed", i),
        ),
        missedFixed: Array.from({ length: input.missedFixedCount ?? 0 }, () =>
          makeEntry({ pr: input.pr, reviewer, outcome: "fixed" }),
        ),
        matchedDismissed: Array.from(
          { length: input.matchedDismissedCount ?? 0 },
          (_, i) => mkPair("dismissed", i),
        ),
        avoidedDismissed: Array.from(
          { length: input.avoidedDismissedCount ?? 0 },
          () => makeEntry({ pr: input.pr, reviewer, outcome: "dismissed" }),
        ),
        novelPredictions: Array.from({ length: input.novelCount ?? 0 }, () => ({
          reviewer,
          severity: "nit" as const,
          path: "src/novel.ts",
          line: 5,
          body: "novel",
        })),
      },
    };
  }

  it("computes recall, FP rate, precision, p50/p90/max/mean latency, and excludes failed cases from metrics", () => {
    const report = buildEvalReport(
      [
        makeCaseResult({
          pr: 1,
          durationMs: 100,
          matchedFixedCount: 4,
          missedFixedCount: 1,
          matchedDismissedCount: 1,
          avoidedDismissedCount: 4,
          novelCount: 2,
          reviewer: "correctness",
        }),
        makeCaseResult({
          pr: 2,
          durationMs: 200,
          matchedFixedCount: 3,
          missedFixedCount: 0,
          matchedDismissedCount: 0,
          avoidedDismissedCount: 5,
          novelCount: 1,
          reviewer: "security",
        }),
        makeCaseResult({
          pr: 3,
          durationMs: 900,
          matchedFixedCount: 1,
          missedFixedCount: 1,
          matchedDismissedCount: 1,
          avoidedDismissedCount: 0,
          reviewer: "correctness",
        }),
        makeCaseResult({
          pr: 4,
          durationMs: 5000,
          status: "failed",
          error: "baseSha missing",
          missedFixedCount: 5,
          reviewer: "correctness",
        }),
      ],
      { repo: "org/repo", model: "kimi-k3", harness: "whip" },
    );

    expect(report.totalCases).toBe(4);
    expect(report.completedCases).toBe(3);
    expect(report.failedCases).toBe(1);
    expect(report.matchedFixed).toBe(8);
    expect(report.totalFixed).toBe(10);
    expect(report.fixedRecall).toBeCloseTo(0.8);
    expect(report.matchedDismissed).toBe(2);
    expect(report.totalDismissed).toBe(11);
    expect(report.dismissedFpRate).toBeCloseTo(2 / 11);
    expect(report.estimatedPrecision).toBeCloseTo(8 / 10);
    expect(report.novelCount).toBe(3);

    // Completed durations: [100, 200, 900] -> p50=200, p90=900, max=900, mean=400.
    expect(report.latencyMs).toEqual({
      p50: 200,
      p90: 900,
      max: 900,
      mean: 400,
      sampleCount: 3,
    });

    expect(report.byReviewer).toHaveLength(2);
    expect(report.byReviewer[0]?.reviewer).toBe("correctness");
    expect(report.byReviewer[0]?.fixedRecall).toBeCloseTo(5 / 7);
    expect(report.byReviewer[1]?.reviewer).toBe("security");
    expect(report.byReviewer[1]?.fixedRecall).toBe(1);
  });

  it("handles empty reports with null ratios and null latencies", () => {
    const empty = buildEvalReport([]);
    expect(empty.fixedRecall).toBeNull();
    expect(empty.dismissedFpRate).toBeNull();
    expect(empty.estimatedPrecision).toBeNull();
    expect(empty.latencyMs).toEqual({
      p50: null,
      p90: null,
      max: null,
      mean: null,
      sampleCount: 0,
    });
  });

  it("detects recall and FP rate regressions > 0.02 without false alarms at exact 0.02 boundary", () => {
    const baseline = buildEvalReport([
      makeCaseResult({
        pr: 1,
        durationMs: 1000,
        matchedFixedCount: 82,
        missedFixedCount: 18,
        matchedDismissedCount: 10,
        avoidedDismissedCount: 90,
      }),
    ]);

    // Exactly 0.02 drop in recall (0.82 -> 0.80) and 0.02 rise in FP (0.10 -> 0.12): NOT regressed.
    const boundary = buildEvalReport([
      makeCaseResult({
        pr: 1,
        durationMs: 900,
        matchedFixedCount: 80,
        missedFixedCount: 20,
        matchedDismissedCount: 12,
        avoidedDismissedCount: 88,
      }),
    ]);
    const boundaryCmp = compareEvalReports(boundary, baseline);
    expect(boundaryCmp.regressed).toBe(false);
    expect(boundaryCmp.recallDelta).toBeCloseTo(-0.02);
    expect(boundaryCmp.fpRateDelta).toBeCloseTo(0.02);
    expect(boundaryCmp.p90LatencyDeltaMs).toBe(-100);

    // 0.03 drop in recall -> regressed.
    const recallDrop = buildEvalReport([
      makeCaseResult({
        pr: 1,
        durationMs: 1200,
        matchedFixedCount: 79,
        missedFixedCount: 21,
        matchedDismissedCount: 10,
        avoidedDismissedCount: 90,
      }),
    ]);
    const recallCmp = compareEvalReports(recallDrop, baseline);
    expect(recallCmp.regressed).toBe(true);
    expect(recallCmp.reasons[0]).toContain("Fixed recall dropped");

    // 0.03 increase in FP rate -> regressed.
    const fpRise = buildEvalReport([
      makeCaseResult({
        pr: 1,
        durationMs: 1100,
        matchedFixedCount: 85,
        missedFixedCount: 15,
        matchedDismissedCount: 13,
        avoidedDismissedCount: 87,
      }),
    ]);
    const fpCmp = compareEvalReports(fpRise, baseline);
    expect(fpCmp.regressed).toBe(true);
    expect(fpCmp.reasons[0]).toContain("Dismissed FP rate increased");

    const md = renderEvalReportMarkdown(fpRise, fpCmp);
    expect(md).toContain("85.0% (85/100)");
    expect(md).toContain("13.0% (13/100)");
    expect(md).toContain("**REGRESSED**");
    expect(md).not.toContain("\u2014");
  });

  it("flags regression when all cases fail or failed cases increase vs baseline", () => {
    const baseline = buildEvalReport([
      makeCaseResult({
        pr: 1,
        durationMs: 500,
        matchedFixedCount: 4,
        missedFixedCount: 1,
        matchedDismissedCount: 0,
        avoidedDismissedCount: 5,
      }),
    ]);

    const allFailed = buildEvalReport([
      makeCaseResult({
        pr: 1,
        durationMs: 50,
        status: "failed",
        error: "harness crashed",
      }),
    ]);

    const cmp = compareEvalReports(allFailed, baseline);
    expect(cmp.regressed).toBe(true);
    expect(cmp.reasons.some((r) => r.includes("All replay cases failed"))).toBe(
      true,
    );
    expect(
      cmp.reasons.some((r) => r.includes("Failed replay cases increased")),
    ).toBe(true);
  });
});

describe("scorePredictionsJsonl", () => {
  it("scores offline flat per-finding and per-case predictions JSONL deterministically", () => {
    const dataset = [
      makeEntry({
        pr: 50,
        baseSha: "base50",
        headSha: "head50",
        path: "src/pay.ts",
        line: 20,
        title: "Missing idempotency key on charge call",
        body: "Retrying charge without idempotency key causes duplicate billing.",
        outcome: "fixed",
      }),
      makeEntry({
        pr: 50,
        baseSha: "base50",
        headSha: "head50",
        path: "src/pay.ts",
        line: 80,
        title: "Prefer const assertion on currency list",
        body: "Currency array can use as const.",
        outcome: "dismissed",
      }),
      makeEntry({
        pr: 51,
        baseSha: "base51",
        headSha: "head51",
        path: "src/auth.ts",
        line: 10,
        title: "Missing tenant authorization check",
        body: "Endpoint allows cross tenant access without ownership check.",
        outcome: "fixed",
      }),
    ];

    const predictionsJsonl = [
      // Per-finding flat row for PR 50
      JSON.stringify({
        pr: 50,
        baseSha: "base50",
        headSha: "head50",
        reviewer: "correctness",
        severity: "blocker",
        path: "src/pay.ts",
        line: 22,
        title: "Missing idempotency key on charge request",
        body: "Duplicate billing happens when retrying charge without idempotency key.",
        durationMs: 320,
      }),
      // Per-case row for PR 51 with 1 matched + 1 novel
      JSON.stringify({
        pr: 51,
        baseSha: "base51",
        headSha: "head51",
        durationMs: 480,
        findings: [
          {
            reviewer: "correctness",
            severity: "blocker",
            path: "src/auth.ts",
            line: 12,
            title: "Missing tenant authorization check",
            body: "Endpoint permits cross tenant access without ownership check.",
          },
          {
            reviewer: "correctness",
            severity: "warning",
            path: "src/auth.ts",
            line: 99,
            title: "Unrelated novel finding",
            body: "Different issue far away in the file.",
          },
        ],
      }),
    ].join("\n");

    const report = scorePredictionsJsonl(dataset, predictionsJsonl, {
      label: "offline-ci",
    });
    expect(report.completedCases).toBe(2);
    expect(report.failedCases).toBe(0);
    expect(report.fixedRecall).toBe(1);
    expect(report.dismissedFpRate).toBe(0);
    expect(report.estimatedPrecision).toBe(1);
    expect(report.novelCount).toBe(1);
    expect(report.latencyMs.p50).toBe(320);
    expect(report.latencyMs.p90).toBe(480);
  });

  it("throws line-numbered error on malformed predictions JSONL", () => {
    expect(() => scorePredictionsJsonl([makeEntry()], "{bad json")).toThrow(
      /Malformed predictions JSON on line 1:/,
    );
  });

  it("marks omitted dataset cases as failed and triggers compareEvalReports regression while allowing explicit 0-finding rows", () => {
    const dataset = [
      makeEntry({
        pr: 60,
        baseSha: "base60",
        headSha: "head60",
        path: "src/pay.ts",
        line: 20,
        title: "Missing idempotency key on charge call",
        body: "Retrying charge without idempotency key causes duplicate billing.",
        outcome: "fixed",
      }),
      makeEntry({
        pr: 61,
        baseSha: "base61",
        headSha: "head61",
        path: "src/auth.ts",
        line: 10,
        title: "Missing tenant authorization check",
        body: "Endpoint allows cross tenant access without ownership check.",
        outcome: "fixed",
      }),
    ];

    const fullPredictions = [
      JSON.stringify({
        pr: 60,
        baseSha: "base60",
        headSha: "head60",
        durationMs: 250,
        findings: [
          {
            reviewer: "correctness",
            severity: "blocker",
            path: "src/pay.ts",
            line: 20,
            title: "Missing idempotency key on charge call",
            body: "Retrying charge without idempotency key causes duplicate billing.",
          },
        ],
      }),
      JSON.stringify({
        pr: 61,
        baseSha: "base61",
        headSha: "head61",
        durationMs: 300,
        findings: [],
      }),
    ].join("\n");

    const baseline = scorePredictionsJsonl(dataset, fullPredictions);
    expect(baseline.totalCases).toBe(2);
    expect(baseline.completedCases).toBe(2);
    expect(baseline.failedCases).toBe(0);
    expect(baseline.fixedRecall).toBe(0.5);

    // Partial predictions omitting PR 61 must fail PR 61 instead of silently scoring 0 findings.
    const partialPredictions = JSON.stringify({
      pr: 60,
      baseSha: "base60",
      headSha: "head60",
      durationMs: 250,
      findings: [
        {
          reviewer: "correctness",
          severity: "blocker",
          path: "src/pay.ts",
          line: 20,
          title: "Missing idempotency key on charge call",
          body: "Retrying charge without idempotency key causes duplicate billing.",
        },
      ],
    });

    const partial = scorePredictionsJsonl(dataset, partialPredictions);
    expect(partial.totalCases).toBe(2);
    expect(partial.completedCases).toBe(1);
    expect(partial.failedCases).toBe(1);
    expect(partial.cases[1]?.status).toBe("failed");
    expect(partial.cases[1]?.error).toBe(
      "Missing prediction row for case in predictions JSONL",
    );
    expect(partial.cases[1]?.durationMs).toBe(0);

    const cmp = compareEvalReports(partial, baseline);
    expect(cmp.regressed).toBe(true);
    expect(
      cmp.reasons.some((r) => r.includes("Failed replay cases increased")),
    ).toBe(true);
  });

  it("rejects stale or ambiguous prediction revisions instead of falling back to the first PR case", () => {
    const dataset = [
      makeEntry({
        pr: 70,
        baseSha: "base70a",
        headSha: "head70a",
        path: "src/a.ts",
        line: 10,
        title: "Missing null check in handler A",
        body: "Handler A dereferences nullable payload.",
        outcome: "fixed",
      }),
      makeEntry({
        pr: 70,
        baseSha: "base70b",
        headSha: "head70b",
        path: "src/b.ts",
        line: 20,
        title: "Missing null check in handler B",
        body: "Handler B dereferences nullable payload.",
        outcome: "fixed",
      }),
    ];

    // Stale/misspelled revision + revision-free row on a multi-revision PR must NOT match case 0.
    const predictions = [
      JSON.stringify({
        pr: 70,
        baseSha: "base70a",
        headSha: "typo-head",
        findings: [
          {
            reviewer: "correctness",
            severity: "blocker",
            path: "src/a.ts",
            line: 10,
            title: "Missing null check in handler A",
            body: "Handler A dereferences nullable payload.",
          },
        ],
      }),
      JSON.stringify({
        pr: 70,
        findings: [
          {
            reviewer: "correctness",
            severity: "blocker",
            path: "src/a.ts",
            line: 10,
            title: "Missing null check in handler A",
            body: "Handler A dereferences nullable payload.",
          },
        ],
      }),
    ].join("\n");

    const report = scorePredictionsJsonl(dataset, predictions);
    expect(report.totalCases).toBe(2);
    expect(report.completedCases).toBe(0);
    expect(report.failedCases).toBe(2);
    expect(report.matchedFixed).toBe(0);
  });

  it("matches full 40-char prediction SHAs against abbreviated 7-char dataset SHAs", () => {
    const fullBase = "1111111222222233333334444444555555566666";
    const fullHead = "aaaaaaa222222233333334444444555555566666";
    const dataset = [
      makeEntry({
        pr: 71,
        baseSha: fullBase.slice(0, 7),
        headSha: fullHead.slice(0, 7),
        path: "src/a.ts",
        line: 10,
        title: "Missing idempotency guard",
        body: "Retrying handler duplicates charges.",
        outcome: "fixed",
      }),
    ];

    const predictions = JSON.stringify({
      pr: 71,
      baseSha: fullBase,
      headSha: fullHead,
      findings: [
        {
          reviewer: "correctness",
          severity: "blocker",
          path: "src/a.ts",
          line: 10,
          title: "Missing idempotency guard",
          body: "Retrying handler duplicates charges.",
        },
      ],
    });

    const report = scorePredictionsJsonl(dataset, predictions);
    expect(report.completedCases).toBe(1);
    expect(report.failedCases).toBe(0);
    expect(report.matchedFixed).toBe(1);
  });

  it("filters offline predictions by meta.reviewerFilter so other or untagged reviewers do not inflate counts", () => {
    const dataset = [
      makeEntry({
        pr: 72,
        baseSha: "base720",
        headSha: "head720",
        reviewer: "security",
        path: "src/auth.ts",
        line: 15,
        title: "Missing tenant authorization check",
        body: "Cross-tenant read allowed without ownership check.",
        outcome: "fixed",
      }),
    ];

    const predictions = JSON.stringify({
      pr: 72,
      baseSha: "base720",
      headSha: "head720",
      findings: [
        // Untagged finding matching the same bug must be filtered out when reviewerFilter="security".
        {
          severity: "blocker",
          path: "src/auth.ts",
          line: 15,
          title: "Missing tenant authorization check",
          body: "Cross-tenant read allowed without ownership check.",
        },
        // Finding from a different reviewer must also be filtered out (no novelCount inflation).
        {
          reviewer: "docs",
          severity: "warning",
          path: "README.md",
          line: 5,
          title: "Stale flag doc",
          body: "Documentation references old flag.",
        },
      ],
    });

    const report = scorePredictionsJsonl(dataset, predictions, {
      reviewerFilter: "security",
    });
    expect(report.completedCases).toBe(1);
    expect(report.matchedFixed).toBe(0);
    expect(report.novelCount).toBe(0);
  });

  it("matches non-ASCII and CJK findings against ground truth", () => {
    const gt = [
      makeEntry({
        pr: 73,
        path: "src/i18n.ts",
        line: 12,
        title: "空指针异常未处理",
        body: "解析令牌可能返回空值，直接访问属性会崩溃。",
        outcome: "fixed",
      }),
    ];
    const match = matchFindingsToGroundTruth(
      [
        {
          reviewer: "correctness",
          severity: "blocker",
          path: "src/i18n.ts",
          line: 12,
          title: "空指针异常未处理",
          body: "解析令牌可能返回空值，直接访问属性会崩溃。",
        },
      ],
      gt,
    );
    expect(match.matchedFixed).toHaveLength(1);
    expect(match.missedFixed).toHaveLength(0);
    expect(match.novelPredictions).toHaveLength(0);
  });
});

describe("runReplayEval (live git worktree replay)", () => {
  it("runs in isolated temp worktrees, scores findings, cleans up worktrees, and isolates missing SHAs", async () => {
    const repoDir = initGitRepo();
    mkdirSync(join(repoDir, "src"), { recursive: true });
    writeFileSync(
      join(repoDir, "src", "auth.ts"),
      [
        "export function parseToken(raw: string): { sub: string } | null {",
        "  if (!raw) return null;",
        "  return { sub: raw };",
        "}",
        "",
      ].join("\n"),
    );
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "initial commit"]);
    const baseSha = git(repoDir, ["rev-parse", "HEAD"]);

    writeFileSync(
      join(repoDir, "src", "auth.ts"),
      [
        "export function parseToken(raw: string): { sub: string } | null {",
        "  if (!raw) return null;",
        "  return { sub: raw };",
        "}",
        "",
        "export function getSubject(raw: string): string {",
        "  const parsed = parseToken(raw);",
        "  return parsed.sub;",
        "}",
        "",
      ].join("\n"),
    );
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "feat: add getSubject helper"]);
    const headSha = git(repoDir, ["rev-parse", "HEAD"]);

    // Add a later commit on main to prove the replay worktree checks out headSha, not HEAD!
    writeFileSync(
      join(repoDir, "src", "later.ts"),
      "export const later = 1;\n",
    );
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "chore: later commit"]);

    const seenWorkdirs: string[] = [];
    const seenPrompts: string[] = [];
    const harness: Harness = {
      name: "mock-harness",
      credentialKeys: [],
      available: vi.fn(async () => true),
      review: vi.fn(async (ctx: HarnessContext) => {
        seenWorkdirs.push(ctx.workdir);
        seenPrompts.push(ctx.userPrompt);
        // Verify isolated worktree is checked out at headSha (has auth.ts, NOT later.ts).
        expect(resolve(ctx.workdir)).not.toBe(resolve(repoDir));
        expect(existsSync(join(ctx.workdir, "src", "auth.ts"))).toBe(true);
        expect(existsSync(join(ctx.workdir, "src", "later.ts"))).toBe(false);
        expect(
          readFileSync(join(ctx.workdir, "src", "auth.ts"), "utf8"),
        ).toContain("return parsed.sub;");
        return JSON.stringify({
          summary: "Found null dereference",
          findings: [
            {
              path: "src/auth.ts",
              line: 8,
              severity: "blocker",
              title: "Null dereference on parsed token",
              body: "parseToken returns null for empty raw input, so parsed.sub throws.",
            },
          ],
          concerns: [],
          highlights: [],
        });
      }),
    };

    const entries: ReplayDatasetEntry[] = [
      makeEntry({
        pr: 77,
        baseSha,
        headSha,
        reviewer: "correctness",
        severity: "blocker",
        path: "src/auth.ts",
        line: 8,
        title: "Possible null dereference on parsed token",
        body: "parseToken returns null on empty input so parsed.sub can throw.",
        outcome: "fixed",
      }),
      makeEntry({
        pr: 78,
        baseSha: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
        headSha,
        reviewer: "correctness",
        outcome: "fixed",
      }),
    ];

    const report = await runReplayEval({
      repoDir,
      entries,
      concurrency: 2,
      harness,
      allowUnconfinedHarness: true,
      model: "mock-model",
      verify: false,
      precedentsText: "## global\n- Always respect explicit null checks.\n",
      logger: makeLogger(),
    });

    expect(report.totalCases).toBe(2);
    expect(report.completedCases).toBe(1);
    expect(report.failedCases).toBe(1);
    expect(report.fixedRecall).toBe(1);
    expect(report.estimatedPrecision).toBe(1);
    expect(report.cases[0]?.status).toBe("completed");
    expect(report.cases[1]?.status).toBe("failed");
    expect(report.cases[1]?.error).toContain("baseSha");

    // Verify precedents reached the prompt.
    expect(seenPrompts[0]).toContain("Always respect explicit null checks.");

    // Verify temporary worktree was completely removed from disk and git metadata.
    expect(seenWorkdirs).toHaveLength(1);
    expect(existsSync(seenWorkdirs[0]!)).toBe(false);
    const worktreeList = git(repoDir, ["worktree", "list", "--porcelain"]);
    const worktreeLines = worktreeList
      .split("\n")
      .filter((line) => line.startsWith("worktree "));
    expect(worktreeLines).toHaveLength(1);
  });

  it("cleans up temporary worktree even when harness throws and supports configPath + limit", async () => {
    const repoDir = initGitRepo();
    mkdirSync(join(repoDir, "src"), { recursive: true });
    writeFileSync(join(repoDir, "src", "app.ts"), "export const a = 1;\n");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "base"]);
    const baseSha = git(repoDir, ["rev-parse", "HEAD"]);

    writeFileSync(
      join(repoDir, "src", "app.ts"),
      "export const a = 2;\nexport const b = 3;\n",
    );
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "head"]);
    const headSha = git(repoDir, ["rev-parse", "HEAD"]);

    const configPath = join(repoDir, ".loupe.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        reviewers: [
          {
            name: "security",
            prompt: "Focus on security bugs.",
            verify: false,
          },
        ],
      }),
    );

    const seenWorkdirs: string[] = [];
    const failingHarness: Harness = {
      name: "failing-harness",
      credentialKeys: [],
      available: vi.fn(async () => true),
      review: vi.fn(async (ctx: HarnessContext) => {
        seenWorkdirs.push(ctx.workdir);
        throw new Error("simulated provider crash");
      }),
    };

    const entries: ReplayDatasetEntry[] = [
      makeEntry({ pr: 1, baseSha, headSha, reviewer: "security" }),
      makeEntry({ pr: 2, baseSha, headSha, reviewer: "security" }),
    ];

    const report = await runReplayEval({
      repoDir,
      entries,
      limit: 1,
      harness: failingHarness,
      allowUnconfinedHarness: true,
      model: "mock-model",
      verify: false,
      reviewerFilter: "security",
      configPath,
      logger: makeLogger(),
    });

    expect(report.totalCases).toBe(1);
    expect(report.failedCases).toBe(1);
    expect(report.cases[0]?.error).toContain("simulated provider crash");
    expect(seenWorkdirs.length).toBeGreaterThanOrEqual(1);
    expect(existsSync(seenWorkdirs[0]!)).toBe(false);

    const worktreeLines = git(repoDir, ["worktree", "list", "--porcelain"])
      .split("\n")
      .filter((line) => line.startsWith("worktree "));
    expect(worktreeLines).toHaveLength(1);
  });

  it("computes 3-dot merge-base PR diff so later commits on base do not pollute the replayed diff", async () => {
    const repoDir = initGitRepo();
    mkdirSync(join(repoDir, "src"), { recursive: true });
    writeFileSync(join(repoDir, "src", "shared.ts"), "export const v = 1;\n");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "initial common ancestor"]);

    // Create PR branch with one change.
    git(repoDir, ["checkout", "-b", "feat-pr"]);
    writeFileSync(
      join(repoDir, "src", "pr-change.ts"),
      "export const prValue = 42;\n",
    );
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "feat: add pr-change"]);
    const headSha = git(repoDir, ["rev-parse", "HEAD"]);

    // Advance main after PR branched (so baseSha is no longer an ancestor of headSha).
    git(repoDir, ["checkout", "main"]);
    writeFileSync(
      join(repoDir, "src", "main-only.ts"),
      "export const unrelatedMainCommit = true;\n",
    );
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "chore: unrelated main commit"]);
    const baseSha = git(repoDir, ["rev-parse", "HEAD"]);

    const seenPrompts: string[] = [];
    const harness: Harness = {
      name: "mock-harness",
      credentialKeys: [],
      available: vi.fn(async () => true),
      review: vi.fn(async (ctx: HarnessContext) => {
        seenPrompts.push(ctx.userPrompt);
        return JSON.stringify({
          summary: "Clean",
          findings: [],
          concerns: [],
          highlights: [],
        });
      }),
    };

    const report = await runReplayEval({
      repoDir,
      entries: [
        makeEntry({
          pr: 99,
          baseSha,
          headSha,
          path: "src/pr-change.ts",
          line: 1,
          outcome: "fixed",
        }),
      ],
      harness,
      allowUnconfinedHarness: true,
      verify: false,
      agentic: false,
      logger: makeLogger(),
    });

    expect(report.completedCases).toBe(1);
    expect(report.failedCases).toBe(0);
    expect(seenPrompts).toHaveLength(1);
    expect(seenPrompts[0]).toContain("src/pr-change.ts");
    expect(seenPrompts[0]).not.toContain("src/main-only.ts");
  });

  it("forwards configured reviewer ensemble models during replay", async () => {
    const repoDir = initGitRepo();
    mkdirSync(join(repoDir, "src"), { recursive: true });
    writeFileSync(join(repoDir, "src", "calc.ts"), "export const x = 1;\n");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "base"]);
    const baseSha = git(repoDir, ["rev-parse", "HEAD"]);

    writeFileSync(join(repoDir, "src", "calc.ts"), "export const x = 2;\n");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "head"]);
    const headSha = git(repoDir, ["rev-parse", "HEAD"]);

    const configPath = join(repoDir, ".loupe.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        reviewers: [
          {
            name: "code",
            prompt: "Find bugs.",
            ensemble: ["model-a", "model-b", "model-c"],
            verify: false,
            agentic: false,
          },
        ],
      }),
    );

    const seenModels: string[] = [];
    const harness: Harness = {
      name: "mock-harness",
      credentialKeys: [],
      available: vi.fn(async () => true),
      review: vi.fn(async (ctx: HarnessContext) => {
        if (ctx.model) seenModels.push(ctx.model);
        return JSON.stringify({
          summary: "Clean",
          findings: [],
          concerns: [],
          highlights: [],
        });
      }),
    };

    const report = await runReplayEval({
      repoDir,
      entries: [
        makeEntry({
          pr: 105,
          baseSha,
          headSha,
          reviewer: "code",
          path: "src/calc.ts",
          line: 1,
          outcome: "fixed",
        }),
      ],
      harness,
      allowUnconfinedHarness: true,
      configPath,
      logger: makeLogger(),
    });

    expect(report.completedCases).toBe(1);
    expect(seenModels.sort()).toEqual(["model-a", "model-b", "model-c"]);
  });

  it("forwards prTitle/prDescription, incidentMemoryFile, and hotspots config during replay", async () => {
    const repoDir = initGitRepo();
    mkdirSync(join(repoDir, "src"), { recursive: true });
    writeFileSync(join(repoDir, "src", "billing.ts"), "export const x = 1;\n");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "base"]);
    const baseSha = git(repoDir, ["rev-parse", "HEAD"]);

    writeFileSync(join(repoDir, "src", "billing.ts"), "export const x = 2;\n");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "wip: internal commit subject"]);
    const headSha = git(repoDir, ["rev-parse", "HEAD"]);

    writeFileSync(
      join(repoDir, "incidents.md"),
      "## src/billing.ts\n- INC-404: Always require idempotency key on retry.\n",
    );
    const configPath = join(repoDir, ".loupe.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        hotspots: false,
        incidentMemoryFile: "incidents.md",
        reviewers: [
          {
            name: "code",
            prompt: "Find bugs.",
            verify: false,
            agentic: false,
          },
        ],
      }),
    );

    const seenPrompts: string[] = [];
    const harness: Harness = {
      name: "mock-harness",
      credentialKeys: [],
      available: vi.fn(async () => true),
      review: vi.fn(async (ctx: HarnessContext) => {
        seenPrompts.push(ctx.userPrompt);
        return JSON.stringify({
          summary: "Clean",
          findings: [],
          concerns: [],
          highlights: [],
        });
      }),
    };

    const report = await runReplayEval({
      repoDir,
      entries: [
        makeEntry({
          pr: 106,
          prTitle: "feat(billing): enforce idempotent retries",
          prDescription: "Prevents duplicate charges during webhook retries.",
          baseSha,
          headSha,
          reviewer: "code",
          path: "src/billing.ts",
          line: 1,
          outcome: "fixed",
        }),
      ],
      harness,
      allowUnconfinedHarness: true,
      configPath,
      logger: makeLogger(),
    });

    expect(report.completedCases).toBe(1);
    expect(seenPrompts).toHaveLength(1);
    expect(seenPrompts[0]).toContain(
      "feat(billing): enforce idempotent retries",
    );
    expect(seenPrompts[0]).toContain(
      "Prevents duplicate charges during webhook retries.",
    );
    expect(seenPrompts[0]).not.toContain("wip: internal commit subject");
    expect(seenPrompts[0]).toContain("INC-404");
    expect(seenPrompts[0]).not.toContain("Git churn hotspots");
  });

  it("forwards verifyHarness and per-leg ensemble harness through replay eval", async () => {
    const repoDir = initGitRepo();
    mkdirSync(join(repoDir, "src"), { recursive: true });
    writeFileSync(join(repoDir, "src", "calc.ts"), "export const v = 1;\n");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "base"]);
    const baseSha = git(repoDir, ["rev-parse", "HEAD"]);

    writeFileSync(join(repoDir, "src", "calc.ts"), "export const v = 2;\n");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "head"]);
    const headSha = git(repoDir, ["rev-parse", "HEAD"]);

    const configPath = join(repoDir, ".loupe.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        verifyHarness: "claude",
        verifyModel: "anthropic/claude-sonnet-4-6",
        reviewers: [
          {
            name: "code",
            prompt: "Find bugs.",
            agentic: false,
            verify: true,
            ensemble: [
              "openai/gpt-5.4",
              {
                model: "google/gemini-2.5-pro",
                harness: "pi",
                reasoning: "high",
                maxTurns: 9,
              },
            ],
          },
        ],
      }),
    );

    const bug = {
      path: "src/calc.ts",
      line: 1,
      severity: "blocker" as const,
      title: "Wrong constant value",
      body: "Changed v from 1 to 2 breaks invariant.",
    };
    const defaultCalls: HarnessContext[] = [];
    const piCalls: HarnessContext[] = [];
    const claudeVerifyCalls: HarnessContext[] = [];

    const makeStubHarness = (
      name: string,
      calls: HarnessContext[],
      response: string,
    ): Harness => ({
      name,
      credentialKeys: [],
      available: vi.fn(async () => true),
      review: vi.fn(async (ctx: HarnessContext) => {
        calls.push(ctx);
        return response;
      }),
    });

    const defaultHarness = makeStubHarness(
      "whip",
      defaultCalls,
      JSON.stringify({
        summary: "Found bug",
        findings: [bug],
        concerns: [],
        highlights: [],
      }),
    );
    const piHarness = makeStubHarness(
      "pi",
      piCalls,
      JSON.stringify({
        summary: "Found bug",
        findings: [bug],
        concerns: [],
        highlights: [],
      }),
    );
    const claudeHarness = makeStubHarness(
      "claude",
      claudeVerifyCalls,
      JSON.stringify({
        verdicts: [{ index: 0, real: true, reason: "confirmed" }],
      }),
    );

    const resolveHarness = vi.fn(
      async (
        name: string,
      ): Promise<{ harness: Harness; harnessEnv: Record<string, string> }> => {
        if (name === "pi") {
          return { harness: piHarness, harnessEnv: { LEG_KEY: "pi-secret" } };
        }
        if (name === "claude") {
          return {
            harness: claudeHarness,
            harnessEnv: { VERIFY_KEY: "claude-secret" },
          };
        }
        throw new Error(`Unexpected harness ${name}`);
      },
    );

    const entries = [
      makeEntry({
        pr: 107,
        baseSha,
        headSha,
        reviewer: "code",
        path: "src/calc.ts",
        line: 1,
        outcome: "fixed",
      }),
    ];

    const report = await runReplayEval({
      repoDir,
      entries,
      harness: defaultHarness,
      harnessEnv: { DEFAULT_KEY: "whip-secret" },
      allowUnconfinedHarness: true,
      resolveHarness,
      configPath,
      logger: makeLogger(),
    });

    expect(report.completedCases).toBe(1);
    expect(resolveHarness).toHaveBeenCalledTimes(2);
    expect(defaultCalls).toHaveLength(1);
    expect(defaultCalls[0]?.model).toBe("openai/gpt-5.4");
    expect(defaultCalls[0]?.env).toEqual({ DEFAULT_KEY: "whip-secret" });

    expect(piCalls).toHaveLength(1);
    expect(piCalls[0]?.model).toBe("google/gemini-2.5-pro");
    expect(piCalls[0]?.env).toEqual({ LEG_KEY: "pi-secret" });
    expect(piCalls[0]?.reasoning).toBe("high");
    expect(piCalls[0]?.maxTurns).toBe(9);

    expect(claudeVerifyCalls).toHaveLength(1);
    expect(claudeVerifyCalls[0]?.model).toBe("anthropic/claude-sonnet-4-6");
    expect(claudeVerifyCalls[0]?.env).toEqual({ VERIFY_KEY: "claude-secret" });

    // Without resolveHarness, non-default verifyHarness/leg harness fails fast instead of being silently ignored.
    await expect(
      runReplayEval({
        repoDir,
        entries,
        harness: defaultHarness,
        allowUnconfinedHarness: true,
        configPath,
        logger: makeLogger(),
      }),
    ).rejects.toThrow(/no resolveHarness callback was supplied/i);
  });

  it("preserves reviewer/config harness and deduplicates overlapping findings across multi-reviewer eval runs", async () => {
    const repoDir = initGitRepo();
    mkdirSync(join(repoDir, "src"), { recursive: true });
    writeFileSync(
      join(repoDir, "src/calc.ts"),
      "export function add(a: number, b: number) { return a + b; }\n",
    );
    git(repoDir, ["add", "src/calc.ts"]);
    git(repoDir, ["commit", "-m", "init"]);
    const baseSha = git(repoDir, ["rev-parse", "HEAD"]);
    writeFileSync(
      join(repoDir, "src/calc.ts"),
      "export function add(a: number, b: number) { return a - b; }\n",
    );
    git(repoDir, ["add", "src/calc.ts"]);
    git(repoDir, ["commit", "-m", "break add"]);
    const headSha = git(repoDir, ["rev-parse", "HEAD"]);

    const configDir = makeTempDir("loupe-eval-multirev-");
    const configPath = join(configDir, ".loupe.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        harness: "whip",
        reviewers: [
          { name: "code", model: "openai/gpt-5.4", verify: false },
          {
            name: "security",
            harness: "claude",
            model: "anthropic/claude-opus-4-6",
            verify: false,
          },
        ],
      }),
    );

    const dupFinding = {
      path: "src/calc.ts",
      line: 1,
      severity: "blocker" as const,
      title: "Wrong subtraction operator in add",
      body: "add subtracts b from a instead of adding them together.",
    };
    const piCalls: HarnessContext[] = [];
    const claudeCalls: HarnessContext[] = [];
    const whipCalls: HarnessContext[] = [];

    const makeStub = (name: string, sink: HarnessContext[]): Harness => ({
      name,
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        sink.push(ctx);
        // Emit two identical copies within the same reviewer to verify intra-reviewer dedupe
        // while keeping distinct reviewers' findings intact for reviewer-scoped matching.
        return JSON.stringify({
          summary: "Found bug",
          findings: [dupFinding, { ...dupFinding }],
          concerns: [],
          highlights: [],
        });
      },
    });

    const whipHarness = makeStub("whip", whipCalls);
    const piHarness = makeStub("pi", piCalls);
    const claudeHarness = makeStub("claude", claudeCalls);

    // Passing harness: piHarness simulates CLI `--harness pi`, which overrides
    // top-level `"harness": "whip"` while per-reviewer `r.harness: "claude"` wins.
    const report = await runReplayEval({
      repoDir,
      entries: [
        makeEntry({
          pr: 108,
          baseSha,
          headSha,
          reviewer: "code",
          path: "src/calc.ts",
          line: 1,
          title: "Wrong subtraction operator in add",
          body: "add subtracts b from a instead of adding them together.",
          outcome: "fixed",
        }),
        makeEntry({
          pr: 108,
          baseSha,
          headSha,
          reviewer: "security",
          path: "src/calc.ts",
          line: 1,
          title: "Wrong subtraction operator in add",
          body: "add subtracts b from a instead of adding them together.",
          outcome: "fixed",
        }),
      ],
      harness: piHarness,
      allowUnconfinedHarness: true,
      resolveHarness: async (name) => {
        if (name === "whip") return { harness: whipHarness, harnessEnv: {} };
        if (name === "claude")
          return { harness: claudeHarness, harnessEnv: {} };
        throw new Error(`Unexpected harness ${name}`);
      },
      configPath,
      logger: makeLogger(),
    });

    expect(whipCalls).toHaveLength(0);
    expect(piCalls).toHaveLength(1);
    expect(claudeCalls).toHaveLength(1);
    expect(report.completedCases).toBe(1);
    // Intra-reviewer duplicates collapse (2 -> 1 per reviewer), while distinct
    // reviewers preserve their own reviewer-scoped predictions so both match.
    expect(report.cases[0]?.predicted).toHaveLength(2);
    expect(report.matchedFixed).toBe(2);
    expect(report.totalFixed).toBe(2);
    expect(report.fixedRecall).toBe(1);
  });

  it("refuses unconfined harnesses by default across primary, verify, reviewer, and ensemble legs while allowing confined pi", async () => {
    const repoDir = initGitRepo();
    mkdirSync(join(repoDir, "src"), { recursive: true });
    writeFileSync(join(repoDir, "src", "calc.ts"), "export const x = 1;\n");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "base"]);
    const baseSha = git(repoDir, ["rev-parse", "HEAD"]);
    writeFileSync(join(repoDir, "src", "calc.ts"), "export const x = 2;\n");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "head"]);
    const headSha = git(repoDir, ["rev-parse", "HEAD"]);

    const entries = [
      makeEntry({
        pr: 201,
        baseSha,
        headSha,
        reviewer: "code",
        path: "src/calc.ts",
        line: 1,
        outcome: "fixed",
      }),
    ];

    const makeStub = (name: string): Harness => ({
      name,
      credentialKeys: [],
      available: vi.fn(async () => true),
      review: vi.fn(async () =>
        JSON.stringify({
          summary: "Clean",
          findings: [],
          concerns: [],
          highlights: [],
        }),
      ),
    });

    const piHarness = makeStub("pi");
    const whipHarness = makeStub("whip");
    const claudeHarness = makeStub("claude");
    const codexHarness = makeStub("codex");

    // 1. Primary unconfined harnesses are refused fail-closed without allowUnconfinedHarness.
    for (const h of [whipHarness, claudeHarness, codexHarness]) {
      await expect(
        runReplayEval({
          repoDir,
          entries,
          harness: h,
          verify: false,
          logger: makeLogger(),
        }),
      ).rejects.toThrow(/refuses unconfined harness/i);
    }

    // 2. Explicit verifyHarness that is unconfined is refused fail-closed.
    await expect(
      runReplayEval({
        repoDir,
        entries,
        harness: piHarness,
        verifyHarness: claudeHarness,
        logger: makeLogger(),
      }),
    ).rejects.toThrow(/refuses unconfined harness "claude"/i);

    // 3. Config-declared reviewer harness, verifyHarness, and ensemble leg harness are refused before resolveHarness is called.
    const resolveSpy = vi.fn(async (name: string) => ({
      harness: makeStub(name),
      harnessEnv: {},
    }));

    const reviewerCfg = join(repoDir, ".loupe-reviewer-unconfined.json");
    writeFileSync(
      reviewerCfg,
      JSON.stringify({
        reviewers: [{ name: "code", harness: "claude", verify: false }],
      }),
    );
    await expect(
      runReplayEval({
        repoDir,
        entries,
        harness: piHarness,
        resolveHarness: resolveSpy,
        configPath: reviewerCfg,
        logger: makeLogger(),
      }),
    ).rejects.toThrow(/refuses unconfined harness "claude"/i);

    const verifyCfg = join(repoDir, ".loupe-verify-unconfined.json");
    writeFileSync(
      verifyCfg,
      JSON.stringify({
        verifyHarness: "codex",
        reviewers: [{ name: "code", verify: true }],
      }),
    );
    await expect(
      runReplayEval({
        repoDir,
        entries,
        harness: piHarness,
        resolveHarness: resolveSpy,
        configPath: verifyCfg,
        logger: makeLogger(),
      }),
    ).rejects.toThrow(/refuses unconfined harness "codex"/i);

    const ensembleCfg = join(repoDir, ".loupe-ensemble-unconfined.json");
    writeFileSync(
      ensembleCfg,
      JSON.stringify({
        reviewers: [
          {
            name: "code",
            verify: false,
            ensemble: ["model-a", { model: "model-b", harness: "whip" }],
          },
        ],
      }),
    );
    await expect(
      runReplayEval({
        repoDir,
        entries,
        harness: piHarness,
        resolveHarness: resolveSpy,
        configPath: ensembleCfg,
        logger: makeLogger(),
      }),
    ).rejects.toThrow(/refuses unconfined harness "whip"/i);
    expect(resolveSpy).not.toHaveBeenCalled();

    // 4. Confined `pi` succeeds by default without allowUnconfinedHarness.
    const piReviewSpy = vi.fn(async () =>
      JSON.stringify({
        summary: "Clean",
        findings: [],
        concerns: [],
        highlights: [],
      }),
    );
    const piHarnessChecked: Harness = {
      name: "pi",
      credentialKeys: [],
      available: vi.fn(async () => true),
      review: piReviewSpy,
    };
    const piReport = await runReplayEval({
      repoDir,
      entries,
      harness: piHarnessChecked,
      verify: false,
      agentic: false,
      logger: makeLogger(),
    });
    expect(piReport.completedCases).toBe(1);
    expect(piReviewSpy).toHaveBeenCalledTimes(1);
  });
});

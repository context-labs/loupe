import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  HarnessError,
  type Harness,
  type HarnessContext,
} from "@loupe/harness";
import { describe, expect, it, vi } from "vitest";

import {
  clearScopeClearedStandaloneSummary,
  dismissStaleLoupeRequestChanges,
} from "../src/github";

import {
  DEFAULT_MAX_TRUNCATED_CHECKPOINT_ATTEMPTS,
  encodePartialPatchesMarker,
  encodeSummaryRow,
  encodeSummaryState,
  getLastReviewed,
  getLastReviewedCheckpoint,
  isBoundedRecoverableDegraded,
  isDegraded,
  isTruncatedOnlyDegraded,
  makeBaselineResetMarker,
  makeCombinedSummaryMarker,
  parseLastPartialPatchesMarker,
  parseLastPatchesMarker,
  parseSummaryRow,
  parseSummaryState,
  postReview,
  produceReview,
  renderDiagnostics,
  resolveTruncatedCheckpointDecision,
  upsertCombinedSummary,
  type ReviewDiagnostics,
  type ReviewRequest,
} from "../src/index";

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

function makeBaseDiagnostics(
  overrides: Partial<ReviewDiagnostics> = {},
): ReviewDiagnostics {
  return {
    mode: "agentic",
    verify: "passed",
    incremental: "delta",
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
    ...overrides,
  };
}

describe("truncatedLegs checkpoint state machine", () => {
  it("classifies truncatedLegs-only degradation strictly", () => {
    expect(isTruncatedOnlyDegraded(makeBaseDiagnostics())).toBe(false);
    expect(
      isTruncatedOnlyDegraded(
        makeBaseDiagnostics({ truncatedLegs: ["openai/gpt-6.2-sol"] }),
      ),
    ).toBe(true);

    // Any co-occurring degradation trigger disqualifies truncated-only classification.
    const disqualifiers: Partial<ReviewDiagnostics>[] = [
      { mode: "fallback" },
      { verify: "failed" },
      { verify: "invalid" },
      { incremental: "unknown" },
      { malformedDropped: { findings: 1, concerns: 0 } },
      { malformedDropped: { findings: 0, concerns: 1 } },
      { salvagedFindings: 1 },
      { degradedLegs: ["anthropic/claude-sonnet-5-5"] },
      { fallbackLegs: ["openai/gpt-6.2-sol"] },
      { uncoveredFiles: 2 },
    ];
    for (const extra of disqualifiers) {
      expect(
        isTruncatedOnlyDegraded(
          makeBaseDiagnostics({
            truncatedLegs: ["openai/gpt-6.2-sol"],
            ...extra,
          }),
        ),
      ).toBe(false);
    }
  });

  it("satisfies bounded replay and safety invariants across randomized multi-push sequences", () => {
    // Deterministic xorshift32 PRNG for reproducible property-based coverage.
    let seed = 0x51a7c3d9;
    const nextRand = () => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) / 0x100000000;
    };

    const outcomes = ["clean", "truncated_only", "hard_degraded"] as const;
    for (let trial = 0; trial < 500; trial += 1) {
      let baselinePush = 0;
      let streak = 0;
      let consecutiveTruncatedStuck = 0;

      for (let push = 1; push <= 12; push += 1) {
        const pick = outcomes[Math.floor(nextRand() * outcomes.length)]!;
        const diag =
          pick === "clean"
            ? makeBaseDiagnostics()
            : pick === "truncated_only"
              ? makeBaseDiagnostics({ truncatedLegs: ["leg-a"] })
              : makeBaseDiagnostics({
                  truncatedLegs: ["leg-a"],
                  uncoveredFiles: 1,
                });

        const decision = resolveTruncatedCheckpointDecision({
          diagnostics: diag,
          priorTruncatedStreak: streak,
        });

        if (pick === "clean") {
          expect(decision.advanceCheckpoint).toBe(false);
          expect(decision.nextTruncatedStreak).toBe(0);
          baselinePush = push;
          streak = 0;
          consecutiveTruncatedStuck = 0;
        } else if (pick === "hard_degraded") {
          // Hard degradation must NEVER advance the baseline.
          expect(decision.advanceCheckpoint).toBe(false);
          expect(decision.nextTruncatedStreak).toBe(0);
          streak = 0;
          consecutiveTruncatedStuck = 0;
        } else {
          // Attempt 1 on a fresh baseline must NEVER advance immediately.
          if (streak === 0) {
            expect(decision.advanceCheckpoint).toBe(false);
            expect(decision.nextTruncatedStreak).toBe(1);
          }
          if (decision.advanceCheckpoint) {
            baselinePush = push;
            streak = decision.nextTruncatedStreak;
            expect(streak).toBe(0);
            consecutiveTruncatedStuck = 0;
          } else {
            streak = decision.nextTruncatedStreak;
            consecutiveTruncatedStuck += 1;
          }
          // Anti-death-spiral bound: never hold the same baseline past cap - 1 pushes.
          expect(consecutiveTruncatedStuck).toBeLessThan(
            DEFAULT_MAX_TRUNCATED_CHECKPOINT_ATTEMPTS,
          );
          expect(baselinePush).toBeLessThanOrEqual(push);
        }
      }
    }
  });

  it("isolates partial-patches markers from clean patches markers", () => {
    const state = {
      baseSha: "a".repeat(40),
      filePatchIds: { "src/a.ts": "0123456789abcdef.fedcba9876543210" },
    };
    const marker = encodePartialPatchesMarker("code", state, { scope: "web" })!;
    expect(marker).toContain("<!-- loupe:partial-patches:web:code ");
    expect(parseLastPatchesMarker(marker, "code", "web")).toBeUndefined();
    expect(parseLastPartialPatchesMarker(marker, "code", "web")).toEqual(state);
    expect(
      parseLastPartialPatchesMarker(marker, "code", "other"),
    ).toBeUndefined();
  });
});

describe("end-to-end truncatedLegs checkpoint recovery & partial patch-id skipping", () => {
  function initMultiCommitRepo() {
    const dir = mkdtempSync(join(tmpdir(), "loupe-trunc-checkpoint-"));
    const git = (args: string[]) =>
      execFileSync("git", args, {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      }).trim();

    git(["init", "-b", "main"]);
    mkdirSync(join(dir, "pkg-a"), { recursive: true });
    mkdirSync(join(dir, "pkg-b"), { recursive: true });
    writeFileSync(join(dir, "pkg-a/one.ts"), "export const one = 0;\n");
    writeFileSync(join(dir, "pkg-a/two.ts"), "export const two = 0;\n");
    writeFileSync(join(dir, "pkg-b/three.ts"), "export const three = 0;\n");
    writeFileSync(join(dir, "pkg-b/four.ts"), "export const four = 0;\n");
    git(["add", "."]);
    git(["commit", "-m", "base"]);
    const baseSha = git(["rev-parse", "HEAD"]);

    const patchFor = (from: string, to: string, path: string): string => {
      const raw = git(["diff", "-U3", `${from}..${to}`, "--", path]);
      const idx = raw.indexOf("@@ ");
      return idx >= 0 ? raw.slice(idx) : "";
    };

    // Push 1: modifies all 4 files across pkg-a and pkg-b.
    writeFileSync(join(dir, "pkg-a/one.ts"), "export const one = 1;\n");
    writeFileSync(join(dir, "pkg-a/two.ts"), "export const two = 1;\n");
    writeFileSync(join(dir, "pkg-b/three.ts"), "export const three = 1;\n");
    writeFileSync(join(dir, "pkg-b/four.ts"), "export const four = 1;\n");
    git(["add", "."]);
    git(["commit", "-m", "push 1"]);
    const head1 = git(["rev-parse", "HEAD"]);

    // Push 2: edits only pkg-b/four.ts.
    writeFileSync(join(dir, "pkg-b/four.ts"), "export const four = 2;\n");
    git(["add", "."]);
    git(["commit", "-m", "push 2"]);
    const head2 = git(["rev-parse", "HEAD"]);

    // Push 3: edits only pkg-a/one.ts.
    writeFileSync(join(dir, "pkg-a/one.ts"), "export const one = 3;\n");
    git(["add", "."]);
    git(["commit", "-m", "push 3"]);
    const head3 = git(["rev-parse", "HEAD"]);

    return { dir, baseSha, head1, head2, head3, git, patchFor };
  }

  function makeOctokit(opts: {
    readonly baseSha: string;
    readonly headSha: string;
    readonly files: ReadonlyArray<{
      readonly filename: string;
      readonly patch: string;
    }>;
    readonly issueComments: Array<{
      id: number;
      body: string;
      user: { login: string };
    }>;
    readonly compareMap?: ReadonlyMap<
      string,
      ReadonlyArray<{
        filename: string;
        patch?: string;
        status?: string;
        changes?: number;
      }>
    >;
  }) {
    const restApi = {
      pulls: {
        get: vi.fn().mockResolvedValue({
          data: {
            title: "Large PR",
            body: "",
            head: { sha: opts.headSha },
            base: { sha: opts.baseSha },
            state: "open",
            merged: false,
          },
        }),
        listFiles: vi.fn().mockResolvedValue({
          data: opts.files.map((f) => ({
            filename: f.filename,
            status: "modified",
            patch: f.patch,
          })),
        }),
        listReviews: vi.fn().mockResolvedValue({ data: [] }),
        listReviewComments: vi.fn().mockResolvedValue({ data: [] }),
        createReview: vi.fn().mockResolvedValue({ data: { id: 100 } }),
      },
      issues: {
        listComments: vi.fn().mockImplementation(async () => ({
          data: opts.issueComments,
        })),
        createComment: vi
          .fn()
          .mockImplementation(async ({ body }: { body: string }) => {
            opts.issueComments.push({ id: 500, body, user: { login: "bot" } });
            return { data: { id: 500 } };
          }),
        updateComment: vi
          .fn()
          .mockImplementation(
            async ({
              comment_id,
              body,
            }: {
              comment_id: number;
              body: string;
            }) => {
              const target = opts.issueComments.find(
                (c) => c.id === comment_id,
              );
              if (target) target.body = body;
              return { data: { id: comment_id } };
            },
          ),
      },
      repos: {
        getContent: vi.fn().mockRejectedValue({ status: 404 }),
        compareCommits: vi
          .fn()
          .mockImplementation(
            async ({ base, head }: { base: string; head: string }) => {
              const mapped = opts.compareMap?.get(`${base}..${head}`) ?? [];
              return {
                data: {
                  status: "ahead",
                  merge_base_commit: { sha: base },
                  files: mapped,
                },
              };
            },
          ),
      },
      users: {
        getAuthenticated: vi.fn().mockResolvedValue({ data: { login: "bot" } }),
      },
    };
    return {
      ...restApi,
      rest: restApi,
      paginate: vi.fn().mockImplementation(async (fn: unknown) => {
        if (fn === restApi.pulls.listFiles) {
          return opts.files.map((f) => ({
            filename: f.filename,
            status: "modified",
            patch: f.patch,
          }));
        }
        if (fn === restApi.issues.listComments) {
          return opts.issueComments;
        }
        return [];
      }),
      graphql: vi.fn().mockResolvedValue({
        repository: {
          pullRequest: {
            reviewThreads: {
              nodes: [],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      }),
    } as unknown as ReviewRequest["octokit"];
  }

  it("persists non-truncated shard patch-IDs on push 1, advances degraded checkpoint on push 2, and runs a clean 1-file delta on push 3", async () => {
    const repo = initMultiCommitRepo();
    const logger = makeLogger();
    const issueComments: Array<{
      id: number;
      body: string;
      user: { login: string };
    }> = [];
    const allPaths = [
      "pkg-a/one.ts",
      "pkg-a/two.ts",
      "pkg-b/three.ts",
      "pkg-b/four.ts",
    ];

    try {
      // --- PUSH 1 (head1): shard 1 (pkg-a) finishes clean; shard 2 (pkg-b) hits wrapUpHit ---
      repo.git(["checkout", repo.head1]);
      const filesAtHead1 = allPaths.map((p) => ({
        filename: p,
        patch: repo.patchFor(repo.baseSha, repo.head1, p),
      }));
      const octokit1 = makeOctokit({
        baseSha: repo.baseSha,
        headSha: repo.head1,
        files: filesAtHead1,
        issueComments,
      });
      const push1Harness: Harness = {
        name: "fake-trunc",
        credentialKeys: [],
        available: async () => true,
        review: async (ctx: HarnessContext) => {
          const isShard2 =
            ctx.userPrompt.includes("pkg-b/three.ts") &&
            ctx.phase?.includes("/s2");
          if (isShard2) {
            ctx.trace?.({ type: "done", text: "", wrapUpHit: true });
          }
          return JSON.stringify({ summary: "ok", findings: [], concerns: [] });
        },
      };

      const produced1 = await produceReview({
        octokit: octokit1,
        ref: { owner: "o", repo: "r", pull_number: 10 },
        harness: push1Harness,
        workdir: repo.dir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        model: "openai/gpt-6.2-sol",
        agentic: true,
        inlineDiffMaxChars: 0,
        verify: false,
        hotspots: false,
        sharding: { maxFiles: 2, maxDiffChars: 10_000, maxShards: 2 },
        incremental: { patchIdSkip: "on" },
        logger,
      });

      expect(isDegraded(produced1.diagnostics)).toBe(true);
      expect(isTruncatedOnlyDegraded(produced1.diagnostics)).toBe(true);
      expect(produced1.diagnostics.truncatedLegs).toEqual([
        "openai/gpt-6.2-sol",
      ]);
      expect(produced1.advanceDegradedCheckpoint).toBeUndefined();
      expect(produced1.truncatedStreak).toBe(1);
      expect(produced1.patchState).toBeUndefined();
      // Only non-truncated shard 1 files (pkg-a/*) are recorded in partialPatchState.
      expect(
        Object.keys(produced1.partialPatchState?.filePatchIds ?? {}).sort(),
      ).toEqual(["pkg-a/one.ts", "pkg-a/two.ts"]);

      const summary1 = await postReview(
        octokit1,
        { owner: "o", repo: "r", pull_number: 10 },
        produced1.review,
        produced1.inline,
        produced1.dropped,
        logger,
        {
          reviewerName: "code",
          headSha: produced1.headSha,
          priorSha: produced1.priorSha,
          diagnostics: produced1.diagnostics,
          patchState: produced1.patchState,
          partialPatchState: produced1.partialPatchState,
          truncatedStreak: produced1.truncatedStreak,
          advanceDegradedCheckpoint: produced1.advanceDegradedCheckpoint,
          fileCount: produced1.fileCount,
        },
      );
      expect(summary1).toContain(
        `<!-- loupe:summary:code degraded=1 attemptedSha=${repo.head1} -->`,
      );
      expect(summary1).not.toContain(`sha=${repo.head1}`);
      expect(summary1).not.toContain("<!-- loupe:patches:code ");
      expect(summary1).toContain("<!-- loupe:partial-patches:code ");

      // getLastReviewed preserves existing contract (no sha, no patches).
      expect(
        await getLastReviewed(
          octokit1,
          { owner: "o", repo: "r", pull_number: 10 },
          "code",
        ),
      ).toEqual({ unknown: false });
      // getLastReviewedCheckpoint exposes truncatedStreak + partialPatches.
      const cp1 = await getLastReviewedCheckpoint(
        octokit1,
        { owner: "o", repo: "r", pull_number: 10 },
        "code",
      );
      expect(cp1.unknown).toBe(false);
      if (!cp1.unknown) {
        expect(cp1.sha).toBeUndefined();
        expect(cp1.truncatedStreak).toBe(1);
        expect(cp1.degradedAttemptSha).toBe(repo.head1);
        expect(
          Object.keys(cp1.partialPatches?.filePatchIds ?? {}).sort(),
        ).toEqual(["pkg-a/one.ts", "pkg-a/two.ts"]);
      }

      // --- PUSH 2 (head2): edits only pkg-b/four.ts; partialPatchState skips pkg-a/*,
      // and pkg-b still truncates -> streak hits cap (2) and advances checkpoint to head2 ---
      repo.git(["checkout", repo.head2]);
      const filesAtHead2 = allPaths.map((p) => ({
        filename: p,
        patch: repo.patchFor(repo.baseSha, repo.head2, p),
      }));
      const octokit2 = makeOctokit({
        baseSha: repo.baseSha,
        headSha: repo.head2,
        files: filesAtHead2,
        issueComments,
      });
      const push2Prompts: string[] = [];
      const push2Harness: Harness = {
        name: "fake-trunc-2",
        credentialKeys: [],
        available: async () => true,
        review: async (ctx: HarnessContext) => {
          push2Prompts.push(ctx.userPrompt);
          ctx.trace?.({ type: "done", text: "", wrapUpHit: true });
          return JSON.stringify({ summary: "ok", findings: [], concerns: [] });
        },
      };

      const produced2 = await produceReview({
        octokit: octokit2,
        ref: { owner: "o", repo: "r", pull_number: 10 },
        harness: push2Harness,
        workdir: repo.dir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        model: "openai/gpt-6.2-sol",
        agentic: true,
        inlineDiffMaxChars: 0,
        verify: false,
        hotspots: false,
        sharding: { maxFiles: 2, maxDiffChars: 10_000, maxShards: 2 },
        incremental: { patchIdSkip: "on" },
        logger,
      });

      // Push 2 skipped the 2 already-cleanly-reviewed pkg-a/* files via partialPatches!
      expect(produced2.diagnostics.patchIdSkipped).toBe(2);
      expect(produced2.fileCount).toBe(2);
      expect(produced2.diagnostics.shardCount).toBeUndefined();
      expect(push2Prompts).toHaveLength(1);
      // Still degraded (neutral check-run, no stale dismissal), AND advances checkpoint!
      expect(isDegraded(produced2.diagnostics)).toBe(true);
      expect(produced2.advanceDegradedCheckpoint).toBe(true);
      expect(produced2.diagnostics.truncatedCheckpointAdvanced).toBe(true);
      expect(renderDiagnostics(produced2.diagnostics)).toContain(
        "checkpoint advanced after repeated turn-capped runs",
      );

      const summary2 = await postReview(
        octokit2,
        { owner: "o", repo: "r", pull_number: 10 },
        produced2.review,
        produced2.inline,
        produced2.dropped,
        logger,
        {
          reviewerName: "code",
          headSha: produced2.headSha,
          priorSha: produced2.priorSha,
          diagnostics: produced2.diagnostics,
          patchState: produced2.patchState,
          partialPatchState: produced2.partialPatchState,
          truncatedStreak: produced2.truncatedStreak,
          advanceDegradedCheckpoint: produced2.advanceDegradedCheckpoint,
          fileCount: produced2.fileCount,
        },
      );
      expect(summary2).toContain(
        `<!-- loupe:summary:code sha=${repo.head2} degraded=1 attemptedSha=${repo.head2} -->`,
      );

      // --- PUSH 3 (head3): edits only pkg-a/one.ts; baseline is now head2 -> 1-file clean delta! ---
      repo.git(["checkout", repo.head3]);
      const filesAtHead3 = allPaths.map((p) => ({
        filename: p,
        patch: repo.patchFor(repo.baseSha, repo.head3, p),
      }));
      const octokit3 = makeOctokit({
        baseSha: repo.baseSha,
        headSha: repo.head3,
        files: filesAtHead3,
        issueComments,
        compareMap: new Map([
          [
            `${repo.head2}..${repo.head3}`,
            [
              {
                filename: "pkg-a/one.ts",
                status: "modified",
                changes: 2,
                patch: repo.patchFor(repo.head2, repo.head3, "pkg-a/one.ts"),
              },
            ],
          ],
        ]),
      });
      const push3Harness: Harness = {
        name: "fake-clean-3",
        credentialKeys: [],
        available: async () => true,
        review: async () =>
          JSON.stringify({
            summary: "clean delta",
            findings: [],
            concerns: [],
          }),
      };

      const produced3 = await produceReview({
        octokit: octokit3,
        ref: { owner: "o", repo: "r", pull_number: 10 },
        harness: push3Harness,
        workdir: repo.dir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        model: "openai/gpt-6.2-sol",
        agentic: true,
        verify: false,
        hotspots: false,
        sharding: { maxFiles: 2, maxDiffChars: 10_000, maxShards: 2 },
        incremental: { patchIdSkip: "on" },
        logger,
      });

      expect(produced3.diagnostics.incremental).toBe("delta");
      expect(produced3.priorSha).toBe(repo.head2);
      expect(produced3.fileCount).toBe(1);
      expect(produced3.diagnostics.shardCount).toBeUndefined();
      expect(isDegraded(produced3.diagnostics)).toBe(false);
    } finally {
      rmSync(repo.dir, { recursive: true, force: true });
    }
  });

  it("infers truncatedStreak=1 from legacy degraded Turn-capped comments without a row streak field", async () => {
    const head1 = "1".repeat(40);
    const octokit = makeOctokit({
      baseSha: "0".repeat(40),
      headSha: head1,
      files: [],
      issueComments: [
        {
          id: 1,
          user: { login: "bot" },
          body: [
            "## 🔍 Loupe · code · ⚠️ degraded run",
            "- **Turn-capped:** gpt-6.2-sol (hit max-turns wrap-up)",
            `<!-- loupe:summary:code degraded=1 attemptedSha=${head1} -->`,
          ].join("\n\n"),
        },
      ],
    });
    const cp = await getLastReviewedCheckpoint(
      octokit,
      { owner: "o", repo: "r", pull_number: 11 },
      "code",
    );
    expect(cp.unknown).toBe(false);
    if (!cp.unknown) {
      expect(cp.truncatedStreak).toBe(1);
      expect(cp.degradedAttemptSha).toBe(head1);
    }

    // Legacy comment with a non-truncation degradation (e.g., uncovered files) must stay streak 0.
    const hardOctokit = makeOctokit({
      baseSha: "0".repeat(40),
      headSha: head1,
      files: [],
      issueComments: [
        {
          id: 2,
          user: { login: "bot" },
          body: [
            "## 🔍 Loupe · code · ⚠️ degraded run",
            "- **Coverage:** ⚠️ 2 uncovered file(s)",
            "- **Turn-capped:** gpt-6.2-sol (hit max-turns wrap-up)",
            `<!-- loupe:summary:code degraded=1 attemptedSha=${head1} -->`,
          ].join("\n\n"),
        },
      ],
    });
    const hardCp = await getLastReviewedCheckpoint(
      hardOctokit,
      { owner: "o", repo: "r", pull_number: 11 },
      "code",
    );
    expect(hardCp.unknown).toBe(false);
    if (!hardCp.unknown) {
      expect(hardCp.truncatedStreak).toBeUndefined();
    }

    // Legacy comment with Verification: failed + Turn-capped must stay streak 0.
    const verifyFailOctokit = makeOctokit({
      baseSha: "0".repeat(40),
      headSha: head1,
      files: [],
      issueComments: [
        {
          id: 3,
          user: { login: "bot" },
          body: [
            "## 🔍 Loupe · code · ⚠️ degraded run",
            "- **Verification:** failed",
            "- **Turn-capped:** gpt-6.2-sol (hit max-turns wrap-up)",
            `<!-- loupe:summary:code degraded=1 attemptedSha=${head1} -->`,
          ].join("\n\n"),
        },
      ],
    });
    const verifyFailCp = await getLastReviewedCheckpoint(
      verifyFailOctokit,
      { owner: "o", repo: "r", pull_number: 11 },
      "code",
    );
    expect(verifyFailCp.unknown).toBe(false);
    if (!verifyFailCp.unknown) {
      expect(verifyFailCp.truncatedStreak).toBeUndefined();
    }

    // New-format hard-degraded row explicitly writing truncatedStreak: 0 must never fall back to legacy inference.
    const explicitZeroOctokit = makeOctokit({
      baseSha: "0".repeat(40),
      headSha: head1,
      files: [],
      issueComments: [
        {
          id: 4,
          user: { login: "bot" },
          body: [
            "## 🔍 Loupe · code · ⚠️ degraded run",
            "- **Turn-capped:** gpt-6.2-sol (hit max-turns wrap-up)",
            encodeSummaryRow({
              verdict: "⚠️ degraded run",
              scope: "2 files",
              degraded: true,
              truncatedStreak: 0,
            }),
            `<!-- loupe:summary:code degraded=1 attemptedSha=${head1} -->`,
          ].join("\n\n"),
        },
      ],
    });
    const explicitZeroCp = await getLastReviewedCheckpoint(
      explicitZeroOctokit,
      { owner: "o", repo: "r", pull_number: 11 },
      "code",
    );
    expect(explicitZeroCp.unknown).toBe(false);
    if (!explicitZeroCp.unknown) {
      expect(explicitZeroCp.truncatedStreak).toBeUndefined();
    }
  });

  it("does not cross-read another reviewer's truncatedStreak in a combined summary", async () => {
    const head1 = "1".repeat(40);
    const octokit = makeOctokit({
      baseSha: "0".repeat(40),
      headSha: head1,
      files: [],
      issueComments: [
        {
          id: 10,
          user: { login: "bot" },
          body: [
            "## 🔍 Loupe review",
            "<!-- loupe:section:alpha:start -->",
            "### alpha · ⚠️ degraded run",
            "- **Turn-capped:** gpt-6.2-sol (hit max-turns wrap-up)",
            encodeSummaryRow({
              verdict: "⚠️ degraded run",
              scope: "2 files",
              degraded: true,
              truncatedStreak: 1,
            }),
            `<!-- loupe:summary:alpha degraded=1 attemptedSha=${head1} -->`,
            "<!-- loupe:section:alpha:end -->",
            `<!-- loupe:summary:beta degraded=1 attemptedSha=${head1} -->`,
            makeCombinedSummaryMarker(),
          ].join("\n"),
        },
      ],
    });
    const alphaCp = await getLastReviewedCheckpoint(
      octokit,
      { owner: "o", repo: "r", pull_number: 12 },
      "alpha",
    );
    const betaCp = await getLastReviewedCheckpoint(
      octokit,
      { owner: "o", repo: "r", pull_number: 12 },
      "beta",
    );
    expect(alphaCp.unknown).toBe(false);
    if (!alphaCp.unknown) expect(alphaCp.truncatedStreak).toBe(1);
    expect(betaCp.unknown).toBe(false);
    if (!betaCp.unknown) expect(betaCp.truncatedStreak).toBeUndefined();
  });

  it("supersedes a prior baseline-reset marker in combined summaries without resurrecting an older SHA", async () => {
    const oldSha = "0".repeat(40);
    const head1 = "1".repeat(40);
    const issueComments: Array<{
      id: number;
      body: string;
      user: { login: string };
      updated_at?: string;
    }> = [
      {
        id: 19,
        user: { login: "bot" },
        updated_at: "2026-12-18T10:00:00Z",
        body: [
          "## 🔍 Loupe · code · ✅ No issues",
          `<!-- loupe:summary:code sha=${oldSha} -->`,
          "<!-- loupe:summary:stale -->",
        ].join("\n"),
      },
      {
        id: 20,
        user: { login: "bot" },
        updated_at: "2026-12-18T11:00:00Z",
        body: [
          "## 🔍 Loupe review",
          "<!-- loupe:section:code:start -->",
          "### code · ➖ Not run",
          makeBaselineResetMarker("code"),
          encodeSummaryRow({
            verdict: "➖ Not run",
            scope: "No changed files in scope.",
            notRun: true,
            blockers: 0,
            unanchoredBlockers: 0,
          }),
          "<!-- loupe:stub:scope-cleared -->",
          "<!-- loupe:section:code:end -->",
          makeCombinedSummaryMarker(),
        ].join("\n"),
      },
    ];
    const octokit = makeOctokit({
      baseSha: "0".repeat(40),
      headSha: head1,
      files: [],
      issueComments,
    });
    const nextCombined = [
      "## 🔍 Loupe review",
      "<!-- loupe:section:code:start -->",
      "### code · ⚠️ degraded run",
      encodeSummaryRow({
        verdict: "⚠️ degraded run",
        scope: "4 files",
        degraded: true,
        truncatedStreak: 1,
      }),
      `<!-- loupe:summary:code degraded=1 attemptedSha=${head1} -->`,
      "<!-- loupe:section:code:end -->",
      makeCombinedSummaryMarker(),
    ].join("\n");

    const upserted1 = await upsertCombinedSummary(
      octokit,
      { owner: "o", repo: "r", pull_number: 13 },
      nextCombined,
    );
    expect(upserted1.body).not.toContain(makeBaselineResetMarker("code"));
    expect(upserted1.body).not.toContain(`sha=${oldSha}`);

    // Upsert a second time (simulating streaming progressive + final summary):
    // the older stale `sha=` comment must still NOT be resurrected now that the
    // baseline-reset marker was replaced by the SHA-less degraded marker.
    const upserted2 = await upsertCombinedSummary(
      octokit,
      { owner: "o", repo: "r", pull_number: 13 },
      nextCombined,
    );
    expect(upserted2.body).not.toContain(makeBaselineResetMarker("code"));
    expect(upserted2.body).not.toContain(`sha=${oldSha}`);

    const cp = await getLastReviewedCheckpoint(
      octokit,
      { owner: "o", repo: "r", pull_number: 13 },
      "code",
    );
    expect(cp.unknown).toBe(false);
    if (!cp.unknown) {
      expect(cp.sha).toBeUndefined();
      expect(cp.truncatedStreak).toBe(1);
      expect(cp.degradedAttemptSha).toBe(head1);
    }
  });

  it("preserves prior unanchored blockers on a clean partial-patch retry without a prior baseline SHA", async () => {
    const repo = initMultiCommitRepo();
    const logger = makeLogger();
    const issueComments: Array<{
      id: number;
      body: string;
      user: { login: string };
    }> = [];
    const allPaths = [
      "pkg-a/one.ts",
      "pkg-a/two.ts",
      "pkg-b/three.ts",
      "pkg-b/four.ts",
    ];
    try {
      repo.git(["checkout", repo.head1]);
      const filesAtHead1 = allPaths.map((p) => ({
        filename: p,
        patch: repo.patchFor(repo.baseSha, repo.head1, p),
      }));
      const octokit1 = makeOctokit({
        baseSha: repo.baseSha,
        headSha: repo.head1,
        files: filesAtHead1,
        issueComments,
      });
      // Push 1: shard 1 (pkg-a) succeeds and raises an unanchored blocker concern; shard 2 (pkg-b) truncates.
      const push1Harness: Harness = {
        name: "fake-unanchored-trunc",
        credentialKeys: [],
        available: async () => true,
        review: async (ctx: HarnessContext) => {
          const isShard2 =
            ctx.userPrompt.includes("pkg-b/three.ts") &&
            ctx.phase?.includes("/s2");
          if (isShard2) {
            ctx.trace?.({ type: "done", text: "", wrapUpHit: true });
            return JSON.stringify({
              summary: "ok",
              findings: [],
              concerns: [],
            });
          }
          return JSON.stringify({
            summary: "Blocker concern in pkg-a",
            findings: [],
            concerns: [
              {
                severity: "blocker",
                title: "Unanchored architecture blocker in pkg-a",
                detail:
                  "Missing transactional boundary across pkg-a/one.ts and pkg-a/two.ts.",
              },
            ],
          });
        },
      };
      const produced1 = await produceReview({
        octokit: octokit1,
        ref: { owner: "o", repo: "r", pull_number: 14 },
        harness: push1Harness,
        workdir: repo.dir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        model: "openai/gpt-6.2-sol",
        agentic: true,
        inlineDiffMaxChars: 0,
        verify: false,
        hotspots: false,
        sharding: { maxFiles: 2, maxDiffChars: 10_000, maxShards: 2 },
        incremental: { patchIdSkip: "on" },
        logger,
      });
      await postReview(
        octokit1,
        { owner: "o", repo: "r", pull_number: 14 },
        produced1.review,
        produced1.inline,
        produced1.dropped,
        logger,
        {
          reviewerName: "code",
          headSha: produced1.headSha,
          priorSha: produced1.priorSha,
          diagnostics: produced1.diagnostics,
          patchState: produced1.patchState,
          partialPatchState: produced1.partialPatchState,
          truncatedStreak: produced1.truncatedStreak,
          advanceDegradedCheckpoint: produced1.advanceDegradedCheckpoint,
          fileCount: produced1.fileCount,
        },
      );

      // Push 2: edits pkg-b/four.ts only; pkg-a/* is skipped via partialPatches; pkg-b returns clean.
      repo.git(["checkout", repo.head2]);
      const filesAtHead2 = allPaths.map((p) => ({
        filename: p,
        patch: repo.patchFor(repo.baseSha, repo.head2, p),
      }));
      const octokit2 = makeOctokit({
        baseSha: repo.baseSha,
        headSha: repo.head2,
        files: filesAtHead2,
        issueComments,
      });
      const cleanHarness: Harness = {
        name: "fake-clean-2",
        credentialKeys: [],
        available: async () => true,
        review: async () =>
          JSON.stringify({
            summary: "pkg-b clean",
            findings: [],
            concerns: [],
          }),
      };
      const produced2 = await produceReview({
        octokit: octokit2,
        ref: { owner: "o", repo: "r", pull_number: 14 },
        harness: cleanHarness,
        workdir: repo.dir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        model: "openai/gpt-6.2-sol",
        agentic: true,
        inlineDiffMaxChars: 0,
        verify: false,
        hotspots: false,
        sharding: { maxFiles: 2, maxDiffChars: 10_000, maxShards: 2 },
        incremental: { patchIdSkip: "on" },
        logger,
      });

      expect(produced2.diagnostics.patchIdSkipped).toBe(2);
      expect(produced2.preservePriorUnanchored).toBe(true);

      const summary2 = await postReview(
        octokit2,
        { owner: "o", repo: "r", pull_number: 14 },
        produced2.review,
        produced2.inline,
        produced2.dropped,
        logger,
        {
          reviewerName: "code",
          headSha: produced2.headSha,
          priorSha: produced2.priorSha,
          diagnostics: produced2.diagnostics,
          preservePriorUnanchored: produced2.preservePriorUnanchored,
          patchState: produced2.patchState,
          fileCount: produced2.fileCount,
        },
      );
      expect(summary2).toContain("<!-- loupe:delta -->");
      expect(summary2).toContain('"u":1');
    } finally {
      rmSync(repo.dir, { recursive: true, force: true });
    }
  });

  it("records files in partialPatchState only when all configured ensemble voters completed them cleanly", async () => {
    const repo = initMultiCommitRepo();
    const logger = makeLogger();
    const allPaths = [
      "pkg-a/one.ts",
      "pkg-a/two.ts",
      "pkg-b/three.ts",
      "pkg-b/four.ts",
    ];
    try {
      repo.git(["checkout", repo.head1]);
      const filesAtHead1 = allPaths.map((p) => ({
        filename: p,
        patch: repo.patchFor(repo.baseSha, repo.head1, p),
      }));
      const octokit = makeOctokit({
        baseSha: repo.baseSha,
        headSha: repo.head1,
        files: filesAtHead1,
        issueComments: [],
      });
      // Model A finishes both shards cleanly; Model B finishes shard 1 (pkg-a)
      // cleanly and turn-caps on shard 2 (pkg-b). Only pkg-a/* (completed by
      // BOTH voters) may be persisted in partialPatchState.
      const ensembleHarness: Harness = {
        name: "fake-ensemble-trunc",
        credentialKeys: [],
        available: async () => true,
        review: async (ctx: HarnessContext) => {
          if (ctx.model === "model-b" && ctx.phase?.includes("/s2")) {
            ctx.trace?.({ type: "done", text: "", wrapUpHit: true });
          }
          return JSON.stringify({ summary: "ok", findings: [], concerns: [] });
        },
      };
      const produced = await produceReview({
        octokit,
        ref: { owner: "o", repo: "r", pull_number: 15 },
        harness: ensembleHarness,
        workdir: repo.dir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        ensembleModels: ["model-a", "model-b"],
        agentic: true,
        inlineDiffMaxChars: 0,
        verify: false,
        hotspots: false,
        sharding: { maxFiles: 2, maxDiffChars: 10_000, maxShards: 2 },
        incremental: { patchIdSkip: "on" },
        logger,
      });

      expect(produced.diagnostics.truncatedLegs).toEqual(["model-b"]);
      expect(produced.diagnostics.truncatedFiles).toBe(2);
      expect(
        Object.keys(produced.partialPatchState?.filePatchIds ?? {}).sort(),
      ).toEqual(["pkg-a/one.ts", "pkg-a/two.ts"]);
    } finally {
      rmSync(repo.dir, { recursive: true, force: true });
    }
  });

  it("consolidates a newer standalone SHA-less hard-degraded run over an older preserved SHA-less turn-cap streak", async () => {
    const head1 = "1".repeat(40);
    const head2 = "2".repeat(40);
    const partialMarker = encodePartialPatchesMarker("code", {
      baseSha: "0".repeat(40),
      filePatchIds: { "src/a.ts": "0123456789abcdef.fedcba9876543210" },
    })!;
    const issueComments: Array<{
      id: number;
      body: string;
      user: { login: string };
      updated_at?: string;
    }> = [
      {
        id: 30,
        user: { login: "bot" },
        updated_at: "2026-12-18T11:00:00Z",
        body: [
          "## 🔍 Loupe review",
          "<!-- loupe:section:code:start -->",
          "### code · ⚠️ degraded run",
          encodeSummaryRow({
            verdict: "⚠️ degraded run",
            scope: "4 files",
            degraded: true,
            truncatedStreak: 1,
          }),
          partialMarker,
          `<!-- loupe:summary:code degraded=1 attemptedSha=${head1} -->`,
          "<!-- loupe:section:code:end -->",
          makeCombinedSummaryMarker(),
        ].join("\n"),
      },
      {
        id: 31,
        user: { login: "bot" },
        updated_at: "2026-12-18T12:00:00Z",
        body: [
          "## 🔍 Loupe · code · ⚠️ degraded run",
          "- **Verification:** failed",
          encodeSummaryRow({
            verdict: "⚠️ degraded run",
            scope: "4 files",
            degraded: true,
            truncatedStreak: 0,
          }),
          `<!-- loupe:summary:code degraded=1 attemptedSha=${head2} -->`,
        ].join("\n"),
      },
    ];
    const octokit = makeOctokit({
      baseSha: "0".repeat(40),
      headSha: head2,
      files: [],
      issueComments,
    });
    // Another reviewer (`docs`) updates the combined summary while `code` is
    // unchanged/not-run, preserving `code`'s section and marking standalone #31 stale.
    const docsOnlyCombined = [
      "## 🔍 Loupe review",
      "<!-- loupe:section:code:start -->",
      "### code",
      "<!-- loupe:stub:not-run -->",
      "<!-- loupe:section:code:end -->",
      "<!-- loupe:section:docs:start -->",
      "### docs · ✅ No issues",
      encodeSummaryRow({
        verdict: "✅ No issues",
        scope: "1 file",
        clean: true,
      }),
      `<!-- loupe:summary:docs sha=${head2} -->`,
      "<!-- loupe:section:docs:end -->",
      makeCombinedSummaryMarker(),
    ].join("\n");

    const upserted = await upsertCombinedSummary(
      octokit,
      { owner: "o", repo: "r", pull_number: 16 },
      docsOnlyCombined,
    );
    expect(upserted.body).toContain(
      `<!-- loupe:summary:code degraded=1 attemptedSha=${head2} -->`,
    );
    expect(upserted.body).not.toContain(`attemptedSha=${head1}`);
    expect(upserted.body).not.toContain("<!-- loupe:partial-patches:code ");

    const cp = await getLastReviewedCheckpoint(
      octokit,
      { owner: "o", repo: "r", pull_number: 16 },
      "code",
    );
    expect(cp.unknown).toBe(false);
    if (!cp.unknown) {
      expect(cp.sha).toBeUndefined();
      expect(cp.degradedAttemptSha).toBe(head2);
      expect(cp.truncatedStreak).toBeUndefined();
      expect(cp.partialPatches).toBeUndefined();
    }
  });

  it("preserves newer standalone SHA-less degraded findings and unanchored blockers during combined-summary consolidation", async () => {
    const head1 = "9".repeat(40);
    const head2 = "a".repeat(40);
    const issueComments: Array<{
      id: number;
      body: string;
      user: { login: string };
      updated_at?: string;
    }> = [
      {
        id: 40,
        user: { login: "bot" },
        updated_at: "2026-12-18T11:00:00Z",
        body: [
          "## 🔍 Loupe review · ⚠️ 1 degraded",
          "<!-- loupe:section:code:start -->",
          "### code · ⚠️ degraded run",
          "Earlier degraded run had no blockers.",
          encodeSummaryRow({
            verdict: "⚠️ degraded run",
            scope: "4 files",
            blockers: 0,
            unanchoredBlockers: 0,
            degraded: true,
            truncatedStreak: 1,
          }),
          `<!-- loupe:summary:code degraded=1 attemptedSha=${head1} -->`,
          "<!-- loupe:section:code:end -->",
          encodeSummaryState({
            v: 1,
            reviewers: { code: { b: 0, u: 0, d: 1 } },
          }),
          makeCombinedSummaryMarker(),
        ].join("\n\n"),
      },
      {
        id: 41,
        user: { login: "bot" },
        updated_at: "2026-12-18T12:00:00Z",
        body: [
          "## 🔍 Loupe · code · 🔴 1 blocker · ⚠️ degraded",
          "<sub>4 files</sub>",
          "> [!CAUTION]\n> **1 blocking issue** found.",
          "Found an unanchored shutdown race while turn-capped.",
          "**Concerns**\n- **Blocker**: unanchored race condition during graceful shutdown",
          encodeSummaryRow({
            verdict: "🔴 1 blocker · ⚠️ degraded",
            scope: "4 files",
            sha: head2,
            blockers: 1,
            unanchoredBlockers: 1,
            warnings: 1,
            degraded: true,
            truncatedStreak: 1,
            findings: [
              {
                severity: "blocker",
                path: "src/shutdown.ts",
                line: 42,
                title: "Race condition during graceful shutdown",
              },
            ],
          }),
          encodeSummaryState({
            v: 1,
            reviewers: { code: { b: 1, u: 1, d: 1 } },
          }),
          `<!-- loupe:summary:code degraded=1 attemptedSha=${head2} -->`,
        ].join("\n\n"),
      },
    ];
    const octokit = makeOctokit({
      baseSha: "0".repeat(40),
      headSha: head2,
      files: [],
      issueComments,
    });
    const docsOnlyCombined = [
      "## 🔍 Loupe review",
      "<!-- loupe:section:code:start -->",
      "### code",
      "<!-- loupe:stub:not-run -->",
      "<!-- loupe:section:code:end -->",
      "<!-- loupe:section:docs:start -->",
      "### docs · ✅ No issues",
      encodeSummaryRow({
        verdict: "✅ No issues",
        scope: "1 file",
        clean: true,
      }),
      `<!-- loupe:summary:docs sha=${head2} -->`,
      "<!-- loupe:section:docs:end -->",
      makeCombinedSummaryMarker(),
    ].join("\n");

    const upserted = await upsertCombinedSummary(
      octokit,
      { owner: "o", repo: "r", pull_number: 17 },
      docsOnlyCombined,
    );

    // Overview heading, alert banner, unified findings, visible concerns, row, and state all preserve the blocker.
    expect(upserted.body).toContain("🔴 1 blocker");
    expect(upserted.body).toContain("Race condition during graceful shutdown");
    expect(upserted.body).toContain(
      "unanchored race condition during graceful shutdown",
    );
    expect(upserted.body).toContain(
      `<!-- loupe:summary:code degraded=1 attemptedSha=${head2} -->`,
    );
    const codeSection =
      /<!-- loupe:section:code:start -->\n([\s\S]*?)\n<!-- loupe:section:code:end -->/.exec(
        upserted.body,
      )?.[1] ?? "";
    const codeRow = parseSummaryRow(codeSection);
    expect(codeRow?.blockers).toBe(1);
    expect(codeRow?.unanchoredBlockers).toBe(1);
    expect(codeRow?.degraded).toBe(true);
    expect(codeRow?.truncatedStreak).toBe(1);
    expect(codeRow?.findings?.[0]?.title).toBe(
      "Race condition during graceful shutdown",
    );

    const state = parseSummaryState(upserted.body);
    expect(state.found).toBe(true);
    if (state.found && state.valid) {
      expect(state.state.reviewers.code).toEqual({ b: 1, u: 1, d: 1 });
    }
    // Standalone comment #41 was retired as stale only after consolidating its blocker.
    expect(issueComments[1]?.body).toContain("<!-- loupe:summary:stale -->");
  });

  it("preserves reviewer-wide checkpoint recovery state across turn-capped and hard-degraded scopeFiltered (--dir) retries", async () => {
    const truncDiag = makeBaseDiagnostics({ truncatedLegs: ["single"] });
    const hardDiag = makeBaseDiagnostics({ verify: "failed" });
    expect(
      resolveTruncatedCheckpointDecision({
        diagnostics: truncDiag,
        priorTruncatedStreak: 0,
        scopeFiltered: true,
      }),
    ).toEqual({ advanceCheckpoint: false, nextTruncatedStreak: 0 });
    expect(
      resolveTruncatedCheckpointDecision({
        diagnostics: truncDiag,
        priorTruncatedStreak: 1,
        scopeFiltered: true,
      }),
    ).toEqual({ advanceCheckpoint: false, nextTruncatedStreak: 1 });
    expect(
      resolveTruncatedCheckpointDecision({
        diagnostics: hardDiag,
        priorTruncatedStreak: 1,
        scopeFiltered: true,
      }),
    ).toEqual({ advanceCheckpoint: false, nextTruncatedStreak: 1 });

    const repo = initMultiCommitRepo();
    const logger = makeLogger();
    const issueComments: Array<{
      id: number;
      body: string;
      user: { login: string };
    }> = [];
    const allPaths = [
      "pkg-a/one.ts",
      "pkg-a/two.ts",
      "pkg-b/three.ts",
      "pkg-b/four.ts",
    ];
    try {
      // Seed clean baseline at head1.
      repo.git(["checkout", repo.head1]);
      const filesAtHead1 = allPaths.map((p) => ({
        filename: p,
        patch: repo.patchFor(repo.baseSha, repo.head1, p),
      }));
      const cleanHarness: Harness = {
        name: "fake-clean",
        credentialKeys: [],
        available: async () => true,
        review: async () =>
          JSON.stringify({
            summary: "Clean baseline.",
            findings: [],
            concerns: [],
          }),
      };
      const octokit1 = makeOctokit({
        baseSha: repo.baseSha,
        headSha: repo.head1,
        files: filesAtHead1,
        issueComments,
      });
      const baseReq = {
        ref: { owner: "o", repo: "r", pull_number: 18 },
        workdir: repo.dir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        model: "openai/gpt-6.2-sol",
        agentic: true,
        inlineDiffMaxChars: 0,
        verify: false,
        hotspots: false,
        sharding: { maxFiles: 1, maxDiffChars: 10_000, maxShards: 2 },
        incremental: { patchIdSkip: "on" },
        logger,
      } as const;
      const p1 = await produceReview({
        ...baseReq,
        octokit: octokit1,
        harness: cleanHarness,
      });
      await postReview(
        octokit1,
        { owner: "o", repo: "r", pull_number: 18 },
        p1.review,
        p1.inline,
        p1.dropped,
        logger,
        {
          reviewerName: "code",
          headSha: p1.headSha,
          diagnostics: p1.diagnostics,
          patchState: p1.patchState,
          fileCount: p1.fileCount,
        },
      );

      // Push 3 (head3) modifies both pkg-a/one.ts and pkg-b/four.ts relative to head1.
      // Unfiltered attempt 1 completes shard 1 cleanly and truncates shard 2 -> holds head1 baseline
      // with truncatedStreak=1 and partialPatchState covering the completed shard.
      repo.git(["checkout", repo.head3]);
      const filesAtHead3 = allPaths.map((p) => ({
        filename: p,
        patch: repo.patchFor(repo.baseSha, repo.head3, p),
      }));
      const partialTruncHarness: Harness = {
        name: "fake-partial-trunc",
        credentialKeys: [],
        available: async () => true,
        review: async (ctx: HarnessContext) => {
          if (ctx.phase?.includes("/s2")) {
            ctx.trace?.({ type: "done", text: "", wrapUpHit: true });
          }
          return JSON.stringify({
            summary: "Turn-capped on shard 2.",
            findings: [],
            concerns: [],
          });
        },
      };
      const truncHarness: Harness = {
        name: "fake-trunc",
        credentialKeys: [],
        available: async () => true,
        review: async (ctx: HarnessContext) => {
          ctx.trace?.({ type: "done", text: "", wrapUpHit: true });
          return JSON.stringify({
            summary: "Turn-capped.",
            findings: [],
            concerns: [],
          });
        },
      };
      const octokit3 = makeOctokit({
        baseSha: repo.baseSha,
        headSha: repo.head3,
        files: filesAtHead3,
        issueComments,
        compareMap: new Map([
          [
            `${repo.head1}..${repo.head3}`,
            [{ filename: "pkg-a/one.ts" }, { filename: "pkg-b/four.ts" }],
          ],
        ]),
      });
      const p2 = await produceReview({
        ...baseReq,
        octokit: octokit3,
        harness: partialTruncHarness,
      });
      expect(p2.truncatedStreak).toBe(1);
      expect(p2.advanceDegradedCheckpoint).toBeUndefined();
      expect(p2.partialPatchState).toBeDefined();
      const savedPartialPatches = p2.partialPatchState;
      await postReview(
        octokit3,
        { owner: "o", repo: "r", pull_number: 18 },
        p2.review,
        p2.inline,
        p2.dropped,
        logger,
        {
          reviewerName: "code",
          headSha: p2.headSha,
          priorSha: p2.priorSha,
          diagnostics: p2.diagnostics,
          truncatedStreak: p2.truncatedStreak,
          advanceDegradedCheckpoint: p2.advanceDegradedCheckpoint,
          partialPatchState: p2.partialPatchState,
          fileCount: p2.fileCount,
        },
      );

      // Ad-hoc CLI retry with `--dir pkg-a` (`scopeFiltered: true`) hits turn-cap:
      // must preserve head1 baseline, truncatedStreak=1, prior partialPatchState, and prior attemptedSha (head3).
      const pFiltered = await produceReview({
        ...baseReq,
        octokit: octokit3,
        harness: truncHarness,
        dirs: ["pkg-a"],
        scopeFiltered: true,
      });
      expect(pFiltered.advanceDegradedCheckpoint).toBeUndefined();
      expect(pFiltered.diagnostics.truncatedCheckpointAdvanced).toBeUndefined();
      expect(pFiltered.truncatedStreak).toBe(1);
      expect(pFiltered.preserveScopedCheckpoint).toBe(true);
      await postReview(
        octokit3,
        { owner: "o", repo: "r", pull_number: 18 },
        pFiltered.review,
        pFiltered.inline,
        pFiltered.dropped,
        logger,
        {
          reviewerName: "code",
          headSha: pFiltered.headSha,
          priorSha: pFiltered.priorSha,
          diagnostics: pFiltered.diagnostics,
          truncatedStreak: pFiltered.truncatedStreak,
          advanceDegradedCheckpoint: pFiltered.advanceDegradedCheckpoint,
          partialPatchState: pFiltered.partialPatchState,
          preserveScopedCheckpoint: pFiltered.preserveScopedCheckpoint,
          preservePriorUnanchored: pFiltered.preservePriorUnanchored,
          fileCount: pFiltered.fileCount,
        },
      );

      // Even a hard-degraded scoped retry (e.g. one ensemble leg throws) preserves recovery state.
      const hardDegradedHarness: Harness = {
        name: "fake-hard-degraded",
        credentialKeys: [],
        available: async () => true,
        review: async (ctx: HarnessContext) => {
          if (ctx.model === "anthropic/claude-sonnet-5-5") {
            throw new Error("provider 503");
          }
          return JSON.stringify({
            summary: "Single surviving leg.",
            findings: [],
            concerns: [],
          });
        },
      };
      const pFilteredHard = await produceReview({
        ...baseReq,
        octokit: octokit3,
        harness: hardDegradedHarness,
        ensembleModels: ["openai/gpt-6.2-sol", "anthropic/claude-sonnet-5-5"],
        dirs: ["pkg-a"],
        scopeFiltered: true,
      });
      expect(pFilteredHard.diagnostics.degradedLegs.length).toBeGreaterThan(0);
      expect(isTruncatedOnlyDegraded(pFilteredHard.diagnostics)).toBe(false);
      expect(pFilteredHard.truncatedStreak).toBe(1);
      expect(pFilteredHard.preserveScopedCheckpoint).toBe(true);
      await postReview(
        octokit3,
        { owner: "o", repo: "r", pull_number: 18 },
        pFilteredHard.review,
        pFilteredHard.inline,
        pFilteredHard.dropped,
        logger,
        {
          reviewerName: "code",
          headSha: pFilteredHard.headSha,
          priorSha: pFilteredHard.priorSha,
          diagnostics: pFilteredHard.diagnostics,
          truncatedStreak: pFilteredHard.truncatedStreak,
          advanceDegradedCheckpoint: pFilteredHard.advanceDegradedCheckpoint,
          partialPatchState: pFilteredHard.partialPatchState,
          preserveScopedCheckpoint: pFilteredHard.preserveScopedCheckpoint,
          preservePriorUnanchored: pFilteredHard.preservePriorUnanchored,
          fileCount: pFilteredHard.fileCount,
        },
      );

      // A CLEAN `--dir pkg-a` run (and even `--dir pkg-a --full`) MUST ALSO preserve the
      // reviewer-wide checkpoint and recovery state instead of writing a clean sha=head3,
      // and `--full` must never skip previously covered files via patch-IDs.
      for (const fullFlag of [false, true]) {
        const seenPrompts: string[] = [];
        const pFilteredClean = await produceReview({
          ...baseReq,
          octokit: octokit3,
          harness: {
            ...cleanHarness,
            review: async (ctx: HarnessContext) => {
              seenPrompts.push(ctx.userPrompt);
              return JSON.stringify({
                summary: "Clean scoped.",
                findings: [],
                concerns: [],
              });
            },
          },
          dirs: ["pkg-a"],
          scopeFiltered: true,
          full: fullFlag,
        });
        expect(isDegraded(pFilteredClean.diagnostics)).toBe(false);
        if (fullFlag) {
          expect(pFilteredClean.diagnostics.patchIdSkipped).toBeUndefined();
          expect(seenPrompts.join("\n")).toContain("pkg-a/one.ts");
          expect(seenPrompts.join("\n")).toContain("pkg-a/two.ts");
        }
        expect(pFilteredClean.preserveScopedCheckpoint).toBe(true);
        await postReview(
          octokit3,
          { owner: "o", repo: "r", pull_number: 18 },
          pFilteredClean.review,
          pFilteredClean.inline,
          pFilteredClean.dropped,
          logger,
          {
            reviewerName: "code",
            headSha: pFilteredClean.headSha,
            priorSha: pFilteredClean.priorSha,
            diagnostics: pFilteredClean.diagnostics,
            truncatedStreak: pFilteredClean.truncatedStreak,
            advanceDegradedCheckpoint: pFilteredClean.advanceDegradedCheckpoint,
            patchState: pFilteredClean.patchState,
            partialPatchState: pFilteredClean.partialPatchState,
            preserveScopedCheckpoint: pFilteredClean.preserveScopedCheckpoint,
            preservePriorUnanchored: pFilteredClean.preservePriorUnanchored,
            fileCount: pFilteredClean.fileCount,
          },
        );
      }

      // If history lookup fails transiently during a `--dir` run, publication retries
      // from fresh history (leaving the existing standalone summary untouched if still failing).
      const octokitTransientFail = makeOctokit({
        baseSha: repo.baseSha,
        headSha: repo.head3,
        files: filesAtHead3,
        issueComments,
      });
      (
        octokitTransientFail.paginate as unknown as ReturnType<typeof vi.fn>
      ).mockImplementation(async (fn: unknown) => {
        if (fn === octokitTransientFail.pulls.listFiles) {
          return filesAtHead3.map((f) => ({
            filename: f.filename,
            status: "modified",
            patch: f.patch,
          }));
        }
        if (fn === octokitTransientFail.issues.listComments) {
          throw new Error("GitHub comments API 503");
        }
        return [];
      });
      const pUnknownHistory = await produceReview({
        ...baseReq,
        octokit: octokitTransientFail,
        harness: cleanHarness,
        dirs: ["pkg-a"],
        scopeFiltered: true,
      });
      expect(pUnknownHistory.preserveScopedCheckpoint).toBe(true);
      const summaryBeforeOutage = issueComments[0]?.body;
      const commentCountBeforeOutage = issueComments.length;
      // Even when history lookup failed, scoped publication posts a separate
      // marker-less comment and leaves the authoritative standalone summary untouched.
      await postReview(
        octokitTransientFail,
        { owner: "o", repo: "r", pull_number: 18 },
        pUnknownHistory.review,
        pUnknownHistory.inline,
        pUnknownHistory.dropped,
        logger,
        {
          reviewerName: "code",
          headSha: pUnknownHistory.headSha,
          diagnostics: pUnknownHistory.diagnostics,
          preserveScopedCheckpoint: pUnknownHistory.preserveScopedCheckpoint,
          preservePriorUnanchored: pUnknownHistory.preservePriorUnanchored,
          fileCount: pUnknownHistory.fileCount,
        },
      );
      expect(issueComments[0]?.body).toBe(summaryBeforeOutage);
      expect(issueComments.length).toBe(commentCountBeforeOutage + 1);
      expect(issueComments.at(-1)?.body).toContain(
        `<!-- loupe:scoped-summary:code sha=${repo.head3} -->`,
      );
      expect(issueComments.at(-1)?.body).not.toContain("<!-- loupe:summary:");
      expect(issueComments.at(-1)?.body).not.toContain("<!-- loupe:patches:");
      expect(issueComments.at(-1)?.body).not.toContain(
        "<!-- loupe:partial-patches:",
      );

      // Reviewer-wide recovery state is completely intact for the next unfiltered retry.
      const cpAfterFiltered = await getLastReviewedCheckpoint(
        octokit3,
        { owner: "o", repo: "r", pull_number: 18 },
        "code",
      );
      expect(cpAfterFiltered.unknown).toBe(false);
      if (!cpAfterFiltered.unknown) {
        expect(cpAfterFiltered.sha).toBe(repo.head1);
        expect(cpAfterFiltered.degradedAttemptSha).toBe(repo.head3);
        expect(cpAfterFiltered.truncatedStreak).toBe(1);
        expect(cpAfterFiltered.partialPatches).toEqual(savedPartialPatches);
      }

      // Concurrent same-head race: start a `--dir` run while streak=1, then an unfiltered
      // hard-degraded run resets streak=0 on the same head before the `--dir` run publishes.
      // Scoped publication publishes separately without touching the authoritative summary
      // comment (`updateComment` is never called), preventing any TOCTOU rollback.
      const pInFlightScoped = await produceReview({
        ...baseReq,
        octokit: octokit3,
        harness: cleanHarness,
        dirs: ["pkg-a"],
        scopeFiltered: true,
      });
      const pConcurrentUnfilteredHard = await produceReview({
        ...baseReq,
        octokit: octokit3,
        harness: hardDegradedHarness,
        ensembleModels: ["openai/gpt-6.2-sol", "anthropic/claude-sonnet-5-5"],
      });
      await postReview(
        octokit3,
        { owner: "o", repo: "r", pull_number: 18 },
        pConcurrentUnfilteredHard.review,
        pConcurrentUnfilteredHard.inline,
        pConcurrentUnfilteredHard.dropped,
        logger,
        {
          reviewerName: "code",
          headSha: pConcurrentUnfilteredHard.headSha,
          priorSha: pConcurrentUnfilteredHard.priorSha,
          diagnostics: pConcurrentUnfilteredHard.diagnostics,
          truncatedStreak: pConcurrentUnfilteredHard.truncatedStreak,
          fileCount: pConcurrentUnfilteredHard.fileCount,
        },
      );
      const authoritativeBodyAfterUnfiltered = issueComments[0]?.body;
      const updateCallsBeforeScoped = (
        octokit3.issues.updateComment as unknown as ReturnType<typeof vi.fn>
      ).mock.calls.length;
      await postReview(
        octokit3,
        { owner: "o", repo: "r", pull_number: 18 },
        pInFlightScoped.review,
        pInFlightScoped.inline,
        pInFlightScoped.dropped,
        logger,
        {
          reviewerName: "code",
          headSha: pInFlightScoped.headSha,
          diagnostics: pInFlightScoped.diagnostics,
          preserveScopedCheckpoint: pInFlightScoped.preserveScopedCheckpoint,
          preservePriorUnanchored: pInFlightScoped.preservePriorUnanchored,
          fileCount: pInFlightScoped.fileCount,
        },
      );
      expect(issueComments[0]?.body).toBe(authoritativeBodyAfterUnfiltered);
      expect(
        (octokit3.issues.updateComment as unknown as ReturnType<typeof vi.fn>)
          .mock.calls.length,
      ).toBe(updateCallsBeforeScoped);
      const cpAfterRace = await getLastReviewedCheckpoint(
        octokit3,
        { owner: "o", repo: "r", pull_number: 18 },
        "code",
      );
      expect(cpAfterRace.unknown).toBe(false);
      if (!cpAfterRace.unknown) {
        expect(cpAfterRace.sha).toBe(repo.head1);
        expect(cpAfterRace.truncatedStreak).toBeUndefined();
        expect(cpAfterRace.partialPatches).toBeUndefined();
      }

      // Legacy review-body checkpoint (no summary comments yet) is also preserved
      // because scoped publication omits reviewer-wide checkpoint markers.
      const legacyComments: Array<{
        id: number;
        body: string;
        user: { login: string };
      }> = [];
      const octokitLegacy = makeOctokit({
        baseSha: repo.baseSha,
        headSha: repo.head3,
        files: filesAtHead3,
        issueComments: legacyComments,
      });
      (
        octokitLegacy.paginate as unknown as ReturnType<typeof vi.fn>
      ).mockImplementation(async (fn: unknown) => {
        if (fn === octokitLegacy.pulls.listFiles) {
          return filesAtHead3.map((f) => ({
            filename: f.filename,
            status: "modified",
            patch: f.patch,
          }));
        }
        if (fn === octokitLegacy.issues.listComments) {
          return legacyComments;
        }
        if (fn === octokitLegacy.pulls.listReviews) {
          return [
            {
              id: 77,
              user: { login: "bot" },
              body: `Legacy review\n<!-- loupe:code sha=${repo.head1} -->`,
            },
          ];
        }
        return [];
      });
      await postReview(
        octokitLegacy,
        { owner: "o", repo: "r", pull_number: 30 },
        {
          summary: "Scoped clean.",
          highlights: [],
          findings: [],
          concerns: [],
        },
        [],
        [],
        logger,
        {
          reviewerName: "code",
          headSha: repo.head3,
          preserveScopedCheckpoint: true,
          preservePriorUnanchored: true,
          fileCount: 2,
        },
      );
      expect(legacyComments[0]?.body).not.toContain("<!-- loupe:summary:");
      const cpLegacy = await getLastReviewedCheckpoint(
        octokitLegacy,
        { owner: "o", repo: "r", pull_number: 30 },
        "code",
      );
      expect(cpLegacy).toEqual({ unknown: false, sha: repo.head1 });
    } finally {
      rmSync(repo.dir, { recursive: true, force: true });
    }
  });

  it("carries active standalone unanchored blockers into degraded/delta combined runs without overriding the new checkpoint, and clears them on clean full reassessment", async () => {
    const head1 = "b".repeat(40);
    const head2 = "c".repeat(40);
    const head3 = "d".repeat(40);
    const issueComments: Array<{
      id: number;
      body: string;
      user: { login: string };
      updated_at?: string;
    }> = [
      {
        id: 50,
        user: { login: "bot" },
        updated_at: "2026-12-18T11:00:00Z",
        body: [
          "## 🔍 Loupe · code · 🔴 1 blocker",
          "**Concerns**\n- **Blocker**: unanchored standalone blocker",
          encodeSummaryRow({
            verdict: "🔴 1 blocker",
            scope: "4 files",
            sha: head1,
            blockers: 1,
            unanchoredBlockers: 1,
          }),
          encodeSummaryState({
            v: 1,
            reviewers: { code: { b: 1, u: 1 } },
          }),
          `<!-- loupe:summary:code sha=${head1} -->`,
        ].join("\n\n"),
      },
    ];
    const octokit = makeOctokit({
      baseSha: "0".repeat(40),
      headSha: head2,
      files: [],
      issueComments,
    });

    // Next run switches to a combined summary with a degraded run that advances sha=head2
    // (putting `code` in `newRunReviewers`) and reports 0 new findings in this run.
    const degradedCombined = [
      "## 🔍 Loupe review · ⚠️ 1 degraded",
      "<!-- loupe:section:code:start -->",
      "### code · ⚠️ degraded run",
      encodeSummaryRow({
        verdict: "⚠️ degraded run",
        scope: "2 files",
        sha: head2,
        blockers: 0,
        unanchoredBlockers: 0,
        degraded: true,
        truncatedCheckpointAdvanced: true,
      }),
      `<!-- loupe:summary:code sha=${head2} degraded=1 attemptedSha=${head2} -->`,
      "<!-- loupe:section:code:end -->",
      makeCombinedSummaryMarker(),
    ].join("\n");

    const upsertedDegraded = await upsertCombinedSummary(
      octokit,
      { owner: "o", repo: "r", pull_number: 19 },
      degradedCombined,
    );
    // Keeps the current run's advanced checkpoint, carries the standalone unanchored blocker,
    // AND updates the visible combined overview so it never hides the carried blocker.
    expect(upsertedDegraded.body).toContain(
      `<!-- loupe:summary:code sha=${head2} degraded=1 attemptedSha=${head2} -->`,
    );
    expect(upsertedDegraded.body).toContain("🔴 1 blocker");
    expect(upsertedDegraded.body).toContain("> [!CAUTION]");
    const degradedState = parseSummaryState(upsertedDegraded.body);
    expect(degradedState.found).toBe(true);
    if (degradedState.found && degradedState.valid) {
      expect(degradedState.state.reviewers.code).toEqual({ b: 1, u: 1, d: 1 });
    }
    const degradedSection =
      /<!-- loupe:section:code:start -->\n([\s\S]*?)\n<!-- loupe:section:code:end -->/.exec(
        upsertedDegraded.body,
      )?.[1] ?? "";
    expect(parseSummaryRow(degradedSection)?.blockers).toBe(1);
    expect(parseSummaryRow(degradedSection)?.unanchoredBlockers).toBe(1);
    expect(issueComments[0]?.body).toContain("<!-- loupe:summary:stale -->");

    // Also verify a clean delta run directly replacing a standalone blocker updates the visible overview (never "No issues").
    const deltaOnlyComments: Array<{
      id: number;
      body: string;
      user: { login: string };
      updated_at?: string;
    }> = [
      {
        id: 51,
        user: { login: "bot" },
        updated_at: "2026-12-18T11:00:00Z",
        body: [
          "## 🔍 Loupe · code · 🔴 1 blocker",
          "**Concerns**\n- **Blocker**: unanchored standalone blocker",
          encodeSummaryRow({
            verdict: "🔴 1 blocker",
            scope: "4 files",
            sha: head1,
            blockers: 1,
            unanchoredBlockers: 1,
          }),
          encodeSummaryState({
            v: 1,
            reviewers: { code: { b: 1, u: 1 } },
          }),
          `<!-- loupe:summary:code sha=${head1} -->`,
        ].join("\n\n"),
      },
    ];
    const octokitDeltaReplace = makeOctokit({
      baseSha: "0".repeat(40),
      headSha: head2,
      files: [],
      issueComments: deltaOnlyComments,
    });
    const cleanDeltaReplacingStandalone = await upsertCombinedSummary(
      octokitDeltaReplace,
      { owner: "o", repo: "r", pull_number: 21 },
      [
        "## 🔍 Loupe review · ✅ No issues",
        "<!-- loupe:section:code:start -->",
        "### code · ✅ No issues",
        encodeSummaryRow({
          verdict: "✅ No issues",
          scope: "1 file",
          sha: head2,
          priorSha: head1,
          blockers: 0,
          unanchoredBlockers: 0,
          clean: true,
        }),
        "<!-- loupe:delta -->",
        `<!-- loupe:summary:code sha=${head2} -->`,
        "<!-- loupe:section:code:end -->",
        makeCombinedSummaryMarker(),
      ].join("\n"),
    );
    expect(cleanDeltaReplacingStandalone.body.split("\n")[0]).toContain(
      "🔴 1 blocker",
    );
    expect(cleanDeltaReplacingStandalone.body.split("\n")[0]).not.toContain(
      "No issues",
    );
    expect(cleanDeltaReplacingStandalone.body).toContain("> [!CAUTION]");
    expect(cleanDeltaReplacingStandalone.body).toContain(
      "unanchored standalone blocker",
    );
    expect(cleanDeltaReplacingStandalone.body).toContain("#issuecomment-51");
    expect(deltaOnlyComments[0]?.body).toContain(
      "<!-- loupe:summary:stale -->",
    );

    // Verify a combined delta with 1 new inline blocker + 1 carried standalone unanchored blocker
    // totals 2 blockers (never Math.max(1, 1) === 1) across overview, row, and state.
    const inlinePlusCarryComments: Array<{
      id: number;
      body: string;
      user: { login: string };
      updated_at?: string;
    }> = [
      {
        id: 52,
        user: { login: "bot" },
        updated_at: "2026-12-18T11:00:00Z",
        body: [
          "## 🔍 Loupe · code · 🔴 1 blocker",
          "**Concerns**\n- **Blocker**: unanchored standalone blocker",
          encodeSummaryRow({
            verdict: "🔴 1 blocker",
            scope: "4 files",
            sha: head1,
            blockers: 1,
            unanchoredBlockers: 1,
          }),
          encodeSummaryState({
            v: 1,
            reviewers: { code: { b: 1, u: 1 } },
          }),
          `<!-- loupe:summary:code sha=${head1} -->`,
        ].join("\n\n"),
      },
    ];
    const octokitInlinePlusCarry = makeOctokit({
      baseSha: "0".repeat(40),
      headSha: head2,
      files: [],
      issueComments: inlinePlusCarryComments,
    });
    const inlinePlusCarryUpsert = await upsertCombinedSummary(
      octokitInlinePlusCarry,
      { owner: "o", repo: "r", pull_number: 22 },
      [
        "## 🔍 Loupe review · 🔴 1 blocker",
        "<!-- loupe:section:code:start -->",
        "### code · 🔴 1 blocker",
        encodeSummaryRow({
          verdict: "🔴 1 blocker",
          scope: "1 file",
          sha: head2,
          priorSha: head1,
          blockers: 1,
          unanchoredBlockers: 0,
          findings: [
            {
              severity: "blocker",
              path: "src/new.ts",
              line: 10,
              title: "New inline blocker",
              url: "https://github.com/o/r/pull/22#discussion_r1",
            },
          ],
        }),
        "<!-- loupe:delta -->",
        `<!-- loupe:summary:code sha=${head2} -->`,
        "<!-- loupe:section:code:end -->",
        makeCombinedSummaryMarker(),
      ].join("\n"),
    );
    expect(inlinePlusCarryUpsert.body.split("\n")[0]).toContain(
      "🔴 2 blockers",
    );
    const inlinePlusCarrySec =
      /<!-- loupe:section:code:start -->\n([\s\S]*?)\n<!-- loupe:section:code:end -->/.exec(
        inlinePlusCarryUpsert.body,
      )?.[1] ?? "";
    expect(parseSummaryRow(inlinePlusCarrySec)?.blockers).toBe(2);
    expect(parseSummaryRow(inlinePlusCarrySec)?.unanchoredBlockers).toBe(1);
    const inlinePlusCarryState = parseSummaryState(inlinePlusCarryUpsert.body);
    expect(inlinePlusCarryState.found).toBe(true);
    if (inlinePlusCarryState.found && inlinePlusCarryState.valid) {
      expect(inlinePlusCarryState.state.reviewers.code).toEqual({
        b: 2,
        u: 1,
      });
    }

    // Verify carrying a standalone blocker onto a Failed/Skipped section keeps the visible status.
    const failedCarryComments: Array<{
      id: number;
      body: string;
      user: { login: string };
      updated_at?: string;
    }> = [
      {
        id: 53,
        user: { login: "bot" },
        updated_at: "2026-12-18T11:00:00Z",
        body: [
          "## 🔍 Loupe · code · 🔴 1 blocker",
          "**Concerns**\n- **Blocker**: unanchored standalone blocker",
          encodeSummaryRow({
            verdict: "🔴 1 blocker",
            scope: "4 files",
            sha: head1,
            blockers: 1,
            unanchoredBlockers: 1,
          }),
          encodeSummaryState({
            v: 1,
            reviewers: { code: { b: 1, u: 1 } },
          }),
          `<!-- loupe:summary:code sha=${head1} -->`,
        ].join("\n\n"),
      },
    ];
    const octokitFailedCarry = makeOctokit({
      baseSha: "0".repeat(40),
      headSha: head2,
      files: [],
      issueComments: failedCarryComments,
    });
    const failedCarryUpsert = await upsertCombinedSummary(
      octokitFailedCarry,
      { owner: "o", repo: "r", pull_number: 23 },
      [
        "## 🔍 Loupe review · ⚠️ 1 failed",
        "<!-- loupe:section:code:start -->",
        "### code · ⚠️ Failed",
        encodeSummaryRow({
          verdict: "⚠️ Failed",
          scope: "4 files",
          failed: true,
        }),
        "<!-- loupe:section:code:end -->",
        makeCombinedSummaryMarker(),
      ].join("\n"),
    );
    const failedCarrySec =
      /<!-- loupe:section:code:start -->\n([\s\S]*?)\n<!-- loupe:section:code:end -->/.exec(
        failedCarryUpsert.body,
      )?.[1] ?? "";
    expect(parseSummaryRow(failedCarrySec)?.verdict).toBe(
      "🔴 1 blocker · ⚠️ Failed",
    );

    // Verify consolidation of a preserved anchored inline blocker + a newer standalone
    // degraded PR-level unanchored blocker sums distinct blockers to 2 (not max(1,1)=1).
    const distinctBlockerComments: Array<{
      id: number;
      body: string;
      user: { login: string };
      updated_at?: string;
    }> = [
      {
        id: 54,
        user: { login: "bot" },
        updated_at: "2026-12-18T11:00:00Z",
        body: [
          "## 🔍 Loupe review · 🔴 1 blocker",
          "<!-- loupe:section:code:start -->",
          "### code · 🔴 1 blocker",
          encodeSummaryRow({
            verdict: "🔴 1 blocker",
            scope: "4 files",
            sha: head1,
            blockers: 1,
            unanchoredBlockers: 0,
            findings: [
              {
                severity: "blocker",
                path: "src/inline.ts",
                line: 15,
                title: "Anchored inline blocker",
                url: "https://github.com/o/r/pull/24#discussion_r10",
              },
            ],
          }),
          `<!-- loupe:summary:code sha=${head1} -->`,
          "<!-- loupe:section:code:end -->",
          encodeSummaryState({
            v: 1,
            reviewers: { code: { b: 1, u: 0 } },
          }),
          makeCombinedSummaryMarker(),
        ].join("\n\n"),
      },
      {
        id: 55,
        user: { login: "bot" },
        updated_at: "2026-12-18T12:00:00Z",
        body: [
          "## 🔍 Loupe · code · 🔴 1 blocker · ⚠️ degraded",
          "**Concerns**\n- **Blocker**: PR-level unanchored blocker",
          encodeSummaryRow({
            verdict: "🔴 1 blocker · ⚠️ degraded",
            scope: "4 files",
            sha: head2,
            blockers: 1,
            unanchoredBlockers: 1,
            degraded: true,
            truncatedStreak: 1,
          }),
          encodeSummaryState({
            v: 1,
            reviewers: { code: { b: 1, u: 1, d: 1 } },
          }),
          `<!-- loupe:summary:code degraded=1 attemptedSha=${head2} -->`,
        ].join("\n\n"),
      },
    ];
    const octokitDistinct = makeOctokit({
      baseSha: "0".repeat(40),
      headSha: head2,
      files: [],
      issueComments: distinctBlockerComments,
    });
    const distinctUpsert = await upsertCombinedSummary(
      octokitDistinct,
      { owner: "o", repo: "r", pull_number: 24 },
      [
        "## 🔍 Loupe review",
        "<!-- loupe:section:code:start -->",
        "### code",
        "<!-- loupe:stub:not-run -->",
        "<!-- loupe:section:code:end -->",
        "<!-- loupe:section:docs:start -->",
        "### docs · ✅ No issues",
        encodeSummaryRow({
          verdict: "✅ No issues",
          scope: "1 file",
          clean: true,
        }),
        `<!-- loupe:summary:docs sha=${head2} -->`,
        "<!-- loupe:section:docs:end -->",
        makeCombinedSummaryMarker(),
      ].join("\n"),
    );
    expect(distinctUpsert.body.split("\n")[0]).toContain("🔴 2 blockers");
    const distinctCodeSec =
      /<!-- loupe:section:code:start -->\n([\s\S]*?)\n<!-- loupe:section:code:end -->/.exec(
        distinctUpsert.body,
      )?.[1] ?? "";
    expect(parseSummaryRow(distinctCodeSec)?.blockers).toBe(2);
    expect(parseSummaryRow(distinctCodeSec)?.unanchoredBlockers).toBe(1);
    const distinctState = parseSummaryState(distinctUpsert.body);
    expect(distinctState.found).toBe(true);
    if (distinctState.found && distinctState.valid) {
      expect(distinctState.state.reviewers.code).toEqual({
        b: 2,
        u: 1,
        d: 1,
      });
    }

    // Restored older clean section (`> ℹ️ Not updated in this run.`) must NOT drop a
    // newer standalone unanchored blocker before retiring that standalone comment.
    const restoredCleanComments: Array<{
      id: number;
      body: string;
      user: { login: string };
      updated_at?: string;
    }> = [
      {
        id: 56,
        user: { login: "bot" },
        updated_at: "2026-12-18T11:00:00Z",
        body: [
          "## 🔍 Loupe review · ✅ No issues",
          "<!-- loupe:section:code:start -->",
          "### code · ✅ No issues",
          encodeSummaryRow({
            verdict: "✅ No issues",
            scope: "4 files",
            sha: head1,
            blockers: 0,
            unanchoredBlockers: 0,
            clean: true,
          }),
          `<!-- loupe:summary:code sha=${head1} -->`,
          "<!-- loupe:section:code:end -->",
          encodeSummaryState({
            v: 1,
            reviewers: { code: { b: 0, u: 0 } },
          }),
          makeCombinedSummaryMarker(),
        ].join("\n\n"),
      },
      {
        id: 57,
        user: { login: "bot" },
        updated_at: "2026-12-18T12:00:00Z",
        body: [
          "## 🔍 Loupe · code · 🔴 1 blocker",
          "**Concerns**\n- **Blocker**: newer standalone unanchored blocker",
          encodeSummaryRow({
            verdict: "🔴 1 blocker",
            scope: "4 files",
            sha: head2,
            blockers: 1,
            unanchoredBlockers: 1,
          }),
          encodeSummaryState({
            v: 1,
            reviewers: { code: { b: 1, u: 1 } },
          }),
          `<!-- loupe:summary:code sha=${head2} -->`,
        ].join("\n\n"),
      },
    ];
    const octokitRestoredClean = makeOctokit({
      baseSha: "0".repeat(40),
      headSha: head2,
      files: [],
      issueComments: restoredCleanComments,
    });
    const restoredCleanUpsert = await upsertCombinedSummary(
      octokitRestoredClean,
      { owner: "o", repo: "r", pull_number: 25 },
      [
        "## 🔍 Loupe review",
        "<!-- loupe:section:code:start -->",
        "### code",
        "<!-- loupe:stub:not-run -->",
        "<!-- loupe:section:code:end -->",
        "<!-- loupe:section:docs:start -->",
        "### docs · ✅ No issues",
        encodeSummaryRow({
          verdict: "✅ No issues",
          scope: "1 file",
          clean: true,
        }),
        `<!-- loupe:summary:docs sha=${head2} -->`,
        "<!-- loupe:section:docs:end -->",
        makeCombinedSummaryMarker(),
      ].join("\n"),
    );
    expect(restoredCleanUpsert.body.split("\n")[0]).toContain("🔴 1 blocker");
    const restoredState = parseSummaryState(restoredCleanUpsert.body);
    expect(restoredState.found).toBe(true);
    if (restoredState.found && restoredState.valid) {
      expect(restoredState.state.reviewers.code).toEqual({ b: 1, u: 1 });
    }
    expect(restoredCleanComments[1]?.body).toContain(
      "<!-- loupe:summary:stale -->",
    );

    // Progressive update (`<!-- loupe:stub:pending -->`) restores an older clean section
    // WITHOUT `> ℹ️ Not updated in this run.` and must still preserve a newer standalone blocker.
    const pendingRestoreComments: Array<{
      id: number;
      body: string;
      user: { login: string };
      updated_at?: string;
    }> = [
      {
        id: 58,
        user: { login: "bot" },
        updated_at: "2026-12-18T11:00:00Z",
        body: [
          "## 🔍 Loupe review · ✅ No issues",
          "<!-- loupe:section:code:start -->",
          "### code · ✅ No issues",
          encodeSummaryRow({
            verdict: "✅ No issues",
            scope: "4 files",
            sha: head1,
            blockers: 0,
            unanchoredBlockers: 0,
            clean: true,
          }),
          `<!-- loupe:summary:code sha=${head1} -->`,
          "<!-- loupe:section:code:end -->",
          encodeSummaryState({
            v: 1,
            reviewers: { code: { b: 0, u: 0 } },
          }),
          makeCombinedSummaryMarker(),
        ].join("\n\n"),
      },
      {
        id: 59,
        user: { login: "bot" },
        updated_at: "2026-12-18T12:00:00Z",
        body: [
          "## 🔍 Loupe · code · 🔴 1 blocker",
          "**Concerns**\n- **Blocker**: newer standalone unanchored blocker during pending",
          encodeSummaryRow({
            verdict: "🔴 1 blocker",
            scope: "4 files",
            sha: head2,
            blockers: 1,
            unanchoredBlockers: 1,
          }),
          encodeSummaryState({
            v: 1,
            reviewers: { code: { b: 1, u: 1 } },
          }),
          `<!-- loupe:summary:code sha=${head2} -->`,
        ].join("\n\n"),
      },
    ];
    const octokitPendingRestore = makeOctokit({
      baseSha: "0".repeat(40),
      headSha: head2,
      files: [],
      issueComments: pendingRestoreComments,
    });
    const pendingRestoreUpsert = await upsertCombinedSummary(
      octokitPendingRestore,
      { owner: "o", repo: "r", pull_number: 26 },
      [
        "## 🔍 Loupe review",
        "<!-- loupe:section:code:start -->",
        "### code",
        "<!-- loupe:stub:pending -->",
        "<!-- loupe:section:code:end -->",
        "<!-- loupe:section:docs:start -->",
        "### docs · ✅ No issues",
        encodeSummaryRow({
          verdict: "✅ No issues",
          scope: "1 file",
          clean: true,
        }),
        `<!-- loupe:summary:docs sha=${head2} -->`,
        "<!-- loupe:section:docs:end -->",
        makeCombinedSummaryMarker(),
      ].join("\n"),
    );
    expect(pendingRestoreUpsert.body.split("\n")[0]).toContain("🔴 1 blocker");
    const pendingState = parseSummaryState(pendingRestoreUpsert.body);
    expect(pendingState.found).toBe(true);
    if (pendingState.found && pendingState.valid) {
      expect(pendingState.state.reviewers.code).toEqual({ b: 1, u: 1 });
    }
    expect(pendingRestoreComments[1]?.body).toContain(
      "<!-- loupe:summary:stale -->",
    );

    // Consolidation deduplicates anchored findings by thread URL when title/line shifts.
    const sameUrlComments: Array<{
      id: number;
      body: string;
      user: { login: string };
      updated_at?: string;
    }> = [
      {
        id: 60,
        user: { login: "bot" },
        updated_at: "2026-12-18T11:00:00Z",
        body: [
          "## 🔍 Loupe review · 🔴 1 blocker",
          "<!-- loupe:section:code:start -->",
          "### code · 🔴 1 blocker",
          encodeSummaryRow({
            verdict: "🔴 1 blocker",
            scope: "4 files",
            sha: head1,
            blockers: 1,
            unanchoredBlockers: 0,
            findings: [
              {
                severity: "blocker",
                path: "src/inline.ts",
                line: 15,
                title: "Original blocker title",
                url: "https://github.com/o/r/pull/27#discussion_r99",
              },
            ],
          }),
          `<!-- loupe:summary:code sha=${head1} -->`,
          "<!-- loupe:section:code:end -->",
          encodeSummaryState({
            v: 1,
            reviewers: { code: { b: 1, u: 0 } },
          }),
          makeCombinedSummaryMarker(),
        ].join("\n\n"),
      },
      {
        id: 61,
        user: { login: "bot" },
        updated_at: "2026-12-18T12:00:00Z",
        body: [
          "## 🔍 Loupe · code · 🔴 1 blocker · ⚠️ degraded",
          encodeSummaryRow({
            verdict: "🔴 1 blocker · ⚠️ degraded",
            scope: "4 files",
            sha: head2,
            blockers: 1,
            unanchoredBlockers: 0,
            degraded: true,
            truncatedStreak: 1,
            findings: [
              {
                severity: "blocker",
                path: "src/inline.ts",
                line: 19,
                title: "Rephrased blocker title",
                url: "https://github.com/o/r/pull/27#discussion_r99",
              },
            ],
          }),
          encodeSummaryState({
            v: 1,
            reviewers: { code: { b: 1, u: 0, d: 1 } },
          }),
          `<!-- loupe:summary:code degraded=1 attemptedSha=${head2} -->`,
        ].join("\n\n"),
      },
    ];
    const octokitSameUrl = makeOctokit({
      baseSha: "0".repeat(40),
      headSha: head2,
      files: [],
      issueComments: sameUrlComments,
    });
    const sameUrlUpsert = await upsertCombinedSummary(
      octokitSameUrl,
      { owner: "o", repo: "r", pull_number: 27 },
      [
        "## 🔍 Loupe review",
        "<!-- loupe:section:code:start -->",
        "### code",
        "<!-- loupe:stub:not-run -->",
        "<!-- loupe:section:code:end -->",
        "<!-- loupe:section:docs:start -->",
        "### docs · ✅ No issues",
        encodeSummaryRow({
          verdict: "✅ No issues",
          scope: "1 file",
          clean: true,
        }),
        `<!-- loupe:summary:docs sha=${head2} -->`,
        "<!-- loupe:section:docs:end -->",
        makeCombinedSummaryMarker(),
      ].join("\n"),
    );
    expect(sameUrlUpsert.body.split("\n")[0]).toContain("🔴 1 blocker");
    expect(sameUrlUpsert.body.split("\n")[0]).not.toContain("2 blockers");
    const sameUrlSec =
      /<!-- loupe:section:code:start -->\n([\s\S]*?)\n<!-- loupe:section:code:end -->/.exec(
        sameUrlUpsert.body,
      )?.[1] ?? "";
    const sameUrlRow = parseSummaryRow(sameUrlSec);
    expect(sameUrlRow?.blockers).toBe(1);
    expect(sameUrlRow?.findings).toHaveLength(1);
    expect(sameUrlRow?.findings?.[0]?.title).toBe("Rephrased blocker title");

    // Fresh failure section is preserved (error text + Failed status) while carrying
    // prior standalone degraded checkpoint, streak, and unanchored blocker.
    const freshFailComments: Array<{
      id: number;
      body: string;
      user: { login: string };
      updated_at?: string;
    }> = [
      {
        id: 62,
        user: { login: "bot" },
        updated_at: "2026-12-18T11:00:00Z",
        body: [
          "## 🔍 Loupe review · ✅ No issues",
          "<!-- loupe:section:code:start -->",
          "### code · ✅ No issues",
          encodeSummaryRow({
            verdict: "✅ No issues",
            scope: "4 files",
            sha: head1,
            clean: true,
          }),
          `<!-- loupe:summary:code sha=${head1} -->`,
          "<!-- loupe:section:code:end -->",
          makeCombinedSummaryMarker(),
        ].join("\n\n"),
      },
      {
        id: 63,
        user: { login: "bot" },
        updated_at: "2026-12-18T12:00:00Z",
        body: [
          "## 🔍 Loupe · code · 🔴 1 blocker · ⚠️ degraded",
          "**Concerns**\n- **Blocker**: standalone blocker before failure",
          encodeSummaryRow({
            verdict: "🔴 1 blocker · ⚠️ degraded",
            scope: "4 files",
            sha: head2,
            blockers: 1,
            unanchoredBlockers: 1,
            degraded: true,
            truncatedStreak: 1,
          }),
          encodeSummaryState({
            v: 1,
            reviewers: { code: { b: 1, u: 1, d: 1 } },
          }),
          encodePartialPatchesMarker("code", {
            baseSha: "0".repeat(40),
            filePatchIds: { "src/a.ts": "1234567890abcdef.abcdef1234567890" },
          })!,
          `<!-- loupe:summary:code degraded=1 attemptedSha=${head2} -->`,
        ].join("\n\n"),
      },
    ];
    const octokitFreshFail = makeOctokit({
      baseSha: "0".repeat(40),
      headSha: head2,
      files: [],
      issueComments: freshFailComments,
    });
    const freshFailUpsert = await upsertCombinedSummary(
      octokitFreshFail,
      { owner: "o", repo: "r", pull_number: 28 },
      [
        "## 🔍 Loupe review · ⚠️ 1 failed",
        "<!-- loupe:section:code:start -->",
        "### code · ⚠️ Failed",
        "Harness crashed with HTTP 503.",
        encodeSummaryRow({
          verdict: "⚠️ Failed",
          scope: "4 files",
          failed: true,
        }),
        "<!-- loupe:section:code:end -->",
        makeCombinedSummaryMarker(),
      ].join("\n"),
    );
    expect(freshFailUpsert.body).toContain("Harness crashed with HTTP 503.");
    expect(freshFailUpsert.body).toContain(
      `<!-- loupe:summary:code degraded=1 attemptedSha=${head2} -->`,
    );
    const freshFailSec =
      /<!-- loupe:section:code:start -->\n([\s\S]*?)\n<!-- loupe:section:code:end -->/.exec(
        freshFailUpsert.body,
      )?.[1] ?? "";
    const freshFailRow = parseSummaryRow(freshFailSec);
    expect(freshFailRow?.failed).toBe(true);
    expect(freshFailRow?.verdict).toBe("🔴 1 blocker · ⚠️ Failed");
    // Fresh failure breaks consecutive turn-cap streak (0) and drops partial patches.
    expect(freshFailRow?.truncatedStreak).toBe(0);
    expect(freshFailUpsert.body).not.toContain(
      "<!-- loupe:partial-patches:code ",
    );
    expect(freshFailUpsert.body).toContain("standalone blocker before failure");
    expect(freshFailUpsert.body).toContain("#issuecomment-63");
    const freshFailState = parseSummaryState(freshFailUpsert.body);
    expect(freshFailState.found).toBe(true);
    if (freshFailState.found && freshFailState.valid) {
      expect(freshFailState.state.reviewers.code).toEqual({
        b: 1,
        u: 1,
        f: 1,
      });
    }

    // Restored older scope-cleared section (pending reviewer) must NOT drop a
    // strictly newer standalone blocker before retiring the standalone comment.
    const restoredScopeClearComments: Array<{
      id: number;
      body: string;
      user: { login: string };
      updated_at?: string;
    }> = [
      {
        id: 64,
        user: { login: "bot" },
        updated_at: "2026-12-18T11:00:00Z",
        body: [
          "## 🔍 Loupe review · ➖ Not run",
          "<!-- loupe:section:code:start -->",
          "### code · ➖ Not run",
          makeBaselineResetMarker("code"),
          encodeSummaryRow({
            verdict: "➖ Not run",
            scope: "No changed files in scope.",
            notRun: true,
            blockers: 0,
            unanchoredBlockers: 0,
          }),
          "<!-- loupe:stub:scope-cleared -->",
          "<!-- loupe:section:code:end -->",
          encodeSummaryState({
            v: 1,
            reviewers: { code: { b: 0, u: 0 } },
          }),
          makeCombinedSummaryMarker(),
        ].join("\n\n"),
      },
      {
        id: 65,
        user: { login: "bot" },
        updated_at: "2026-12-18T12:00:00Z",
        body: [
          "## 🔍 Loupe · code · 🔴 1 blocker",
          "**Concerns**\n- **Blocker**: newer standalone blocker after older scope-clear",
          encodeSummaryRow({
            verdict: "🔴 1 blocker",
            scope: "2 files",
            sha: head2,
            blockers: 1,
            unanchoredBlockers: 1,
          }),
          encodeSummaryState({
            v: 1,
            reviewers: { code: { b: 1, u: 1 } },
          }),
          `<!-- loupe:summary:code sha=${head2} -->`,
        ].join("\n\n"),
      },
    ];
    const octokitRestoredScopeClear = makeOctokit({
      baseSha: "0".repeat(40),
      headSha: head2,
      files: [],
      issueComments: restoredScopeClearComments,
    });
    const restoredScopeClearUpsert = await upsertCombinedSummary(
      octokitRestoredScopeClear,
      { owner: "o", repo: "r", pull_number: 29 },
      [
        "## 🔍 Loupe review",
        "<!-- loupe:section:code:start -->",
        "### code",
        "<!-- loupe:stub:pending -->",
        "<!-- loupe:section:code:end -->",
        "<!-- loupe:section:docs:start -->",
        "### docs · ✅ No issues",
        encodeSummaryRow({
          verdict: "✅ No issues",
          scope: "1 file",
          clean: true,
        }),
        `<!-- loupe:summary:docs sha=${head2} -->`,
        "<!-- loupe:section:docs:end -->",
        makeCombinedSummaryMarker(),
      ].join("\n"),
    );
    expect(restoredScopeClearUpsert.body.split("\n")[0]).toContain(
      "🔴 1 blocker",
    );
    const restoredScopeClearState = parseSummaryState(
      restoredScopeClearUpsert.body,
    );
    expect(restoredScopeClearState.found).toBe(true);
    if (restoredScopeClearState.found && restoredScopeClearState.valid) {
      expect(restoredScopeClearState.state.reviewers.code).toEqual({
        b: 1,
        u: 1,
      });
    }
    expect(restoredScopeClearComments[1]?.body).toContain(
      "<!-- loupe:summary:stale -->",
    );

    // Equal unanchored counts (1 standalone concern A + 1 fresh delta concern B) still
    // carry A's details and link before retiring the standalone comment.
    const equalCountComments: Array<{
      id: number;
      body: string;
      user: { login: string };
      updated_at?: string;
    }> = [
      {
        id: 66,
        user: { login: "bot" },
        updated_at: "2026-12-18T11:00:00Z",
        body: [
          "## 🔍 Loupe · code · 🔴 1 blocker",
          "**Concerns**\n- **Blocker**: standalone concern A",
          encodeSummaryRow({
            verdict: "🔴 1 blocker",
            scope: "2 files",
            sha: head1,
            blockers: 1,
            unanchoredBlockers: 1,
          }),
          encodeSummaryState({
            v: 1,
            reviewers: { code: { b: 1, u: 1 } },
          }),
          `<!-- loupe:summary:code sha=${head1} -->`,
        ].join("\n\n"),
      },
    ];
    const octokitEqualCount = makeOctokit({
      baseSha: "0".repeat(40),
      headSha: head2,
      files: [],
      issueComments: equalCountComments,
    });
    const equalCountUpsert = await upsertCombinedSummary(
      octokitEqualCount,
      { owner: "o", repo: "r", pull_number: 31 },
      [
        "## 🔍 Loupe review · 🔴 1 blocker",
        "<!-- loupe:section:code:start -->",
        "### code · 🔴 1 blocker",
        "**Concerns**\n- **Blocker**: fresh delta concern B",
        encodeSummaryRow({
          verdict: "🔴 1 blocker",
          scope: "1 file",
          sha: head2,
          priorSha: head1,
          blockers: 1,
          unanchoredBlockers: 1,
        }),
        "<!-- loupe:delta -->",
        `<!-- loupe:summary:code sha=${head2} -->`,
        "<!-- loupe:section:code:end -->",
        makeCombinedSummaryMarker(),
      ].join("\n"),
    );
    expect(equalCountUpsert.body).toContain("fresh delta concern B");
    expect(equalCountUpsert.body).toContain("standalone concern A");
    expect(equalCountUpsert.body).toContain("#issuecomment-66");
    expect(equalCountComments[0]?.body).toContain(
      "<!-- loupe:summary:stale -->",
    );

    // A subsequent clean delta run still carries the unanchored blocker forward.
    const cleanDeltaCombined = [
      "## 🔍 Loupe review · ✅ No issues",
      "<!-- loupe:section:code:start -->",
      "### code · ✅ No issues",
      encodeSummaryRow({
        verdict: "✅ No issues",
        scope: "1 file",
        sha: head3,
        priorSha: head2,
        blockers: 0,
        unanchoredBlockers: 0,
        clean: true,
      }),
      "<!-- loupe:delta -->",
      `<!-- loupe:summary:code sha=${head3} -->`,
      "<!-- loupe:section:code:end -->",
      makeCombinedSummaryMarker(),
    ].join("\n");
    const upsertedDelta = await upsertCombinedSummary(
      octokit,
      { owner: "o", repo: "r", pull_number: 19 },
      cleanDeltaCombined,
    );
    const deltaState = parseSummaryState(upsertedDelta.body);
    expect(deltaState.found).toBe(true);
    if (deltaState.found && deltaState.valid) {
      expect(deltaState.state.reviewers.code).toEqual({ b: 1, u: 1 });
    }

    // A clean full reassessment clears the carried unanchored blocker.
    const cleanFullCombined = [
      "## 🔍 Loupe review · ✅ No issues",
      "<!-- loupe:section:code:start -->",
      "### code · ✅ No issues",
      encodeSummaryRow({
        verdict: "✅ No issues",
        scope: "4 files",
        sha: head3,
        blockers: 0,
        unanchoredBlockers: 0,
        clean: true,
      }),
      `<!-- loupe:summary:code sha=${head3} -->`,
      "<!-- loupe:section:code:end -->",
      makeCombinedSummaryMarker(),
    ].join("\n");
    const upsertedFull = await upsertCombinedSummary(
      octokit,
      { owner: "o", repo: "r", pull_number: 19 },
      cleanFullCombined,
    );
    const fullState = parseSummaryState(upsertedFull.body);
    expect(fullState.found).toBe(true);
    if (fullState.found && fullState.valid) {
      expect(fullState.state.reviewers.code).toEqual({ b: 0, u: 0 });
    }
  });

  it("embeds retained baseline SHA onto degraded marker on same-head combined reruns so streak and partial patches survive", async () => {
    const repo = initMultiCommitRepo();
    const logger = makeLogger();
    const issueComments: Array<{
      id: number;
      body: string;
      user: { login: string };
    }> = [];
    const allPaths = [
      "pkg-a/one.ts",
      "pkg-a/two.ts",
      "pkg-b/three.ts",
      "pkg-b/four.ts",
    ];
    try {
      repo.git(["checkout", repo.head1]);
      const filesAtHead1 = allPaths.map((p) => ({
        filename: p,
        patch: repo.patchFor(repo.baseSha, repo.head1, p),
      }));
      const octokit = makeOctokit({
        baseSha: repo.baseSha,
        headSha: repo.head1,
        files: filesAtHead1,
        issueComments,
      });

      // 1. Clean combined summary establishes baseline sha=head1.
      const cleanHarness: Harness = {
        name: "fake-clean",
        credentialKeys: [],
        available: async () => true,
        review: async () =>
          JSON.stringify({ summary: "Clean.", findings: [], concerns: [] }),
      };
      const baseReq = {
        octokit,
        ref: { owner: "o", repo: "r", pull_number: 20 },
        workdir: repo.dir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        model: "openai/gpt-6.2-sol",
        agentic: true,
        inlineDiffMaxChars: 0,
        verify: false,
        hotspots: false,
        sharding: { maxFiles: 2, maxDiffChars: 10_000, maxShards: 2 },
        incremental: { patchIdSkip: "on" },
        logger,
      } as const;
      const pClean = await produceReview({ ...baseReq, harness: cleanHarness });
      const cleanSec = await postReview(
        octokit,
        baseReq.ref,
        pClean.review,
        pClean.inline,
        pClean.dropped,
        logger,
        {
          reviewerName: "code",
          headSha: pClean.headSha,
          diagnostics: pClean.diagnostics,
          patchState: pClean.patchState,
          fileCount: pClean.fileCount,
          deferSummary: true,
        },
      );
      await upsertCombinedSummary(
        octokit,
        baseReq.ref,
        `## 🔍 Loupe review\n\n<!-- loupe:section:code:start -->\n${cleanSec}\n<!-- loupe:section:code:end -->`,
      );

      // 2. First same-head rerun at head1 (`priorSha` omitted) hits turn-cap on shard 2.
      const truncHarness: Harness = {
        name: "fake-same-head-trunc",
        credentialKeys: [],
        available: async () => true,
        review: async (ctx: HarnessContext) => {
          if (ctx.phase?.includes("/s2")) {
            ctx.trace?.({ type: "done", text: "", wrapUpHit: true });
          }
          return JSON.stringify({
            summary: "Turn-capped on shard 2.",
            findings: [],
            concerns: [],
          });
        },
      };
      const pRetry1 = await produceReview({
        ...baseReq,
        harness: truncHarness,
      });
      expect(pRetry1.priorSha).toBeUndefined();
      expect(pRetry1.truncatedStreak).toBe(1);
      expect(pRetry1.advanceDegradedCheckpoint).toBeUndefined();
      expect(pRetry1.partialPatchState).toBeDefined();
      const retrySec1 = await postReview(
        octokit,
        baseReq.ref,
        pRetry1.review,
        pRetry1.inline,
        pRetry1.dropped,
        logger,
        {
          reviewerName: "code",
          headSha: pRetry1.headSha,
          priorSha: pRetry1.priorSha,
          diagnostics: pRetry1.diagnostics,
          partialPatchState: pRetry1.partialPatchState,
          truncatedStreak: pRetry1.truncatedStreak,
          advanceDegradedCheckpoint: pRetry1.advanceDegradedCheckpoint,
          fileCount: pRetry1.fileCount,
          deferSummary: true,
        },
      );
      const upserted1 = await upsertCombinedSummary(
        octokit,
        baseReq.ref,
        `## 🔍 Loupe review\n\n<!-- loupe:section:code:start -->\n${retrySec1}\n<!-- loupe:section:code:end -->`,
      );
      // Retained sha=head1 is embedded onto the degraded marker; no trailing clean sha= marker masks it.
      expect(upserted1.body).toContain(
        `<!-- loupe:summary:code sha=${repo.head1} degraded=1 attemptedSha=${repo.head1} -->`,
      );
      expect(upserted1.body).not.toContain(
        `<!-- loupe:summary:code sha=${repo.head1} -->`,
      );
      const cp1 = await getLastReviewedCheckpoint(octokit, baseReq.ref, "code");
      expect(cp1.unknown).toBe(false);
      if (!cp1.unknown) {
        expect(cp1.sha).toBe(repo.head1);
        expect(cp1.truncatedStreak).toBe(1);
        expect(cp1.partialPatches).toBeDefined();
      }

      // 3. Second same-head rerun at head1 sees priorTruncatedStreak=1 and advances instead of looping at streak=0.
      const pRetry2 = await produceReview({
        ...baseReq,
        harness: {
          name: "fake-same-head-trunc-2",
          credentialKeys: [],
          available: async () => true,
          review: async (ctx: HarnessContext) => {
            ctx.trace?.({ type: "done", text: "", wrapUpHit: true });
            return JSON.stringify({
              summary: "Turn-capped again.",
              findings: [],
              concerns: [],
            });
          },
        },
      });
      expect(pRetry2.advanceDegradedCheckpoint).toBe(true);
      expect(pRetry2.diagnostics.truncatedCheckpointAdvanced).toBe(true);
      expect(pRetry2.truncatedStreak).toBeUndefined();
      const retrySec2 = await postReview(
        octokit,
        baseReq.ref,
        pRetry2.review,
        pRetry2.inline,
        pRetry2.dropped,
        logger,
        {
          reviewerName: "code",
          headSha: pRetry2.headSha,
          priorSha: pRetry2.priorSha,
          diagnostics: pRetry2.diagnostics,
          truncatedStreak: pRetry2.truncatedStreak,
          advanceDegradedCheckpoint: pRetry2.advanceDegradedCheckpoint,
          fileCount: pRetry2.fileCount,
          deferSummary: true,
        },
      );
      await upsertCombinedSummary(
        octokit,
        baseReq.ref,
        `## 🔍 Loupe review\n\n<!-- loupe:section:code:start -->\n${retrySec2}\n<!-- loupe:section:code:end -->`,
      );
      const cp2 = await getLastReviewedCheckpoint(octokit, baseReq.ref, "code");
      expect(cp2.unknown).toBe(false);
      if (!cp2.unknown) {
        expect(cp2.sha).toBe(repo.head1);
        expect(cp2.truncatedStreak).toBeUndefined();
      }
    } finally {
      rmSync(repo.dir, { recursive: true, force: true });
    }
  });

  it("persists scoped review IDs and unanchored blockers for dismissal across deltas until a full review clears them", async () => {
    const head1 = "a".repeat(40);
    const head2 = "b".repeat(40);
    const head3 = "c".repeat(40);
    const logger = makeLogger();
    const issueComments: Array<{
      id: number;
      body: string;
      user: { login: string };
      updated_at?: string;
    }> = [];
    const reviews: Array<{
      id: number;
      state: string;
      user: { login: string };
      body: string;
      commit_id: string;
      submitted_at: string;
    }> = [];
    const dismissedIds: number[] = [];

    // Use a non-bot PAT login ("shared-user") to prove scoped reviewIds are
    // preserved for non-bot PAT provenance during stale-review dismissal.
    const makeDismissalOctokit = (headSha: string) => {
      const octokit = {
        users: {
          getAuthenticated: vi.fn(async () => ({
            data: { login: "shared-user" },
          })),
        },
        pulls: {
          get: vi.fn(async () => ({
            data: {
              title: "Scoped blocker lifecycle PR",
              body: "",
              state: "open",
              base: { sha: "0".repeat(40), ref: "main" },
              head: { sha: headSha, ref: "feat" },
              changed_files: 2,
              user: { login: "author" },
            },
          })),
          listFiles: vi.fn(),
          listReviews: vi.fn(),
          listReviewComments: vi.fn(),
          createReview: vi.fn(
            async (input: {
              event?: string;
              body?: string;
              commit_id?: string;
            }) => {
              const id = 900 + reviews.length + 1;
              if (input.event === "REQUEST_CHANGES") {
                reviews.push({
                  id,
                  state: "CHANGES_REQUESTED",
                  user: { login: "shared-user" },
                  body: input.body ?? "",
                  commit_id: input.commit_id ?? headSha,
                  submitted_at: "2026-12-18T11:05:00Z",
                });
              }
              return { data: { id } };
            },
          ),
          dismissReview: vi.fn(async (input: { review_id: number }) => {
            dismissedIds.push(input.review_id);
            const r = reviews.find((rev) => rev.id === input.review_id);
            if (r) r.state = "DISMISSED";
            return { data: {} };
          }),
        },
        issues: {
          listComments: vi.fn(),
          createComment: vi.fn(async (input: { body: string }) => {
            const id = 100 + issueComments.length + 1;
            issueComments.push({
              id,
              body: input.body,
              user: { login: "shared-user" },
              updated_at: `2026-12-18T11:${String(10 + issueComments.length).padStart(2, "0")}:00Z`,
            });
            return { data: { id } };
          }),
          updateComment: vi.fn(
            async (input: { comment_id: number; body: string }) => {
              const found = issueComments.find(
                (c) => c.id === input.comment_id,
              );
              if (found) found.body = input.body;
              return { data: { id: input.comment_id } };
            },
          ),
        },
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
        paginate: vi.fn(async (fn: unknown) => {
          if (fn === octokit.issues.listComments) return [...issueComments];
          if (fn === octokit.pulls.listReviews) return [...reviews];
          if (fn === octokit.pulls.listReviewComments) return [];
          return [];
        }),
      };
      return octokit as unknown as Parameters<typeof postReview>[0];
    };

    const ref = { owner: "o", repo: "r", pull_number: 55 };
    const octokit1 = makeDismissalOctokit(head1);

    // 1. Initial unfiltered clean review establishes authoritative baseline head1.
    await postReview(
      octokit1,
      ref,
      { summary: "Clean initial.", highlights: [], findings: [], concerns: [] },
      [],
      [],
      logger,
      {
        reviewerName: "code",
        headSha: head1,
        diagnostics: makeBaseDiagnostics(),
        fileCount: 2,
      },
    );
    expect(issueComments).toHaveLength(1);
    const authoritativeCommentId = issueComments[0]!.id;

    // 2. Scoped `--dir --full` run on head1 raises an unanchored blocker + REQUEST_CHANGES #901.
    await postReview(
      octokit1,
      ref,
      {
        summary: "Scoped blocker found.",
        highlights: [],
        findings: [],
        concerns: [
          {
            severity: "blocker",
            title: "Scoped unanchored blocker",
            detail: "Missing auth check in scoped dir.",
          },
        ],
      },
      [],
      [],
      logger,
      {
        reviewerName: "code",
        headSha: head1,
        diagnostics: makeBaseDiagnostics(),
        preserveScopedCheckpoint: true,
        preservePriorUnanchored: true,
        fileCount: 1,
      },
    );
    expect(issueComments).toHaveLength(2);
    expect(reviews).toHaveLength(1);
    const scopedReviewId = reviews[0]!.id;
    const scopedCommentBody = issueComments[1]!.body;
    expect(scopedCommentBody).toContain(
      `<!-- loupe:scoped-summary:code sha=${head1} -->`,
    );
    expect(scopedCommentBody).not.toContain("<!-- loupe:summary:");
    const parsedScopedState = parseSummaryState(scopedCommentBody);
    expect(parsedScopedState.found && parsedScopedState.valid).toBe(true);
    if (parsedScopedState.found && parsedScopedState.valid) {
      expect(parsedScopedState.state.reviewIds).toContain(scopedReviewId);
    }
    // Reviewer-wide checkpoint still points strictly at the authoritative summary.
    expect(await getLastReviewedCheckpoint(octokit1, ref, "code")).toEqual({
      unknown: false,
      sha: head1,
    });

    // 3. A clean standalone DELTA touching another directory carries the scoped
    // unanchored blocker and refuses to dismiss REQUEST_CHANGES #901.
    const octokit2 = makeDismissalOctokit(head2);
    await postReview(
      octokit2,
      ref,
      {
        summary: "Clean delta on other dir.",
        highlights: [],
        findings: [],
        concerns: [],
      },
      [],
      [],
      logger,
      {
        reviewerName: "code",
        headSha: head2,
        priorSha: head1,
        diagnostics: makeBaseDiagnostics({ incremental: "delta" }),
        fileCount: 1,
      },
    );
    expect(issueComments[0]!.id).toBe(authoritativeCommentId);
    expect(parseSummaryRow(issueComments[0]!.body)?.unanchoredBlockers).toBe(1);
    expect(issueComments[1]!.body).not.toContain(
      "<!-- loupe:summary:stale -->",
    );

    const blockedStandaloneDismiss = await dismissStaleLoupeRequestChanges(
      octokit2,
      ref,
      logger,
      {
        runHeadSha: head2,
        hasActiveBlockers: false,
        incomplete: false,
        degraded: false,
        allowAnchoredInlineBlockers: true,
      },
    );
    expect(blockedStandaloneDismiss.dismissedReviewIds).toEqual([]);
    expect(blockedStandaloneDismiss.skippedReason).toBe(
      "preserved-unanchored-blockers",
    );

    // 4. Combined summary delta also carries the scoped unanchored blocker AND
    // reviewIds so `dismissStaleLoupeRequestChanges` with `combinedSummaryBody`
    // refuses to dismiss #901.
    const combinedDelta = await upsertCombinedSummary(
      octokit2,
      ref,
      [
        "## 🔍 Loupe review · ✅ No issues",
        "<!-- loupe:section:code:start -->",
        "### code · ✅ No issues",
        encodeSummaryRow({
          verdict: "✅ No issues",
          scope: "1 file",
          sha: head2,
          priorSha: head1,
          blockers: 0,
          unanchoredBlockers: 0,
          clean: true,
        }),
        "<!-- loupe:delta -->",
        `<!-- loupe:summary:code sha=${head2} -->`,
        "<!-- loupe:section:code:end -->",
        makeCombinedSummaryMarker(),
      ].join("\n"),
    );
    const parsedDeltaState = parseSummaryState(combinedDelta.body);
    expect(parsedDeltaState.found && parsedDeltaState.valid).toBe(true);
    if (parsedDeltaState.found && parsedDeltaState.valid) {
      expect(parsedDeltaState.state.reviewers.code?.u).toBe(1);
      expect(parsedDeltaState.state.reviewIds).toContain(scopedReviewId);
    }
    const blockedCombinedDismiss = await dismissStaleLoupeRequestChanges(
      octokit2,
      ref,
      logger,
      {
        runHeadSha: head2,
        hasActiveBlockers: false,
        incomplete: false,
        degraded: false,
        allowAnchoredInlineBlockers: true,
        combinedSummaryBody: combinedDelta.body,
      },
    );
    expect(blockedCombinedDismiss.dismissedReviewIds).toEqual([]);
    expect(blockedCombinedDismiss.skippedReason).toBe(
      "preserved-unanchored-blockers",
    );

    // 5. A clean FULL reassessment on head3 clears the blocker while keeping
    // the scoped review ID #901, allowing dismissal even under a non-bot PAT.
    const octokit3 = makeDismissalOctokit(head3);
    const combinedFullClean = await upsertCombinedSummary(
      octokit3,
      ref,
      [
        "## 🔍 Loupe review · ✅ No issues",
        "<!-- loupe:section:code:start -->",
        "### code · ✅ No issues",
        encodeSummaryRow({
          verdict: "✅ No issues",
          scope: "2 files",
          sha: head3,
          blockers: 0,
          unanchoredBlockers: 0,
          clean: true,
        }),
        `<!-- loupe:summary:code sha=${head3} -->`,
        "<!-- loupe:section:code:end -->",
        makeCombinedSummaryMarker(),
      ].join("\n"),
    );
    const parsedFullState = parseSummaryState(combinedFullClean.body);
    expect(parsedFullState.found && parsedFullState.valid).toBe(true);
    if (parsedFullState.found && parsedFullState.valid) {
      expect(parsedFullState.state.reviewers.code?.u).toBe(0);
      expect(parsedFullState.state.reviewIds).toContain(scopedReviewId);
    }

    const allowedDismiss = await dismissStaleLoupeRequestChanges(
      octokit3,
      ref,
      logger,
      {
        runHeadSha: head3,
        hasActiveBlockers: false,
        incomplete: false,
        degraded: false,
        allowAnchoredInlineBlockers: true,
        combinedSummaryBody: combinedFullClean.body,
      },
    );
    expect(allowedDismiss.dismissedReviewIds).toEqual([scopedReviewId]);
    expect(dismissedIds).toEqual([scopedReviewId]);

    // 6. Scoped-only PR (no authoritative summary): `@loupe dismiss` with
    // `requireSummary: true` recognizes the scoped summary once its last inline
    // blocker is cleared, and `clearScopeClearedStandaloneSummary` transfers
    // review IDs and retires active scoped summaries when scope becomes empty.
    const scopedOnlyComments: Array<{
      id: number;
      body: string;
      user: { login: string };
    }> = [];
    const scopedOnlyReviews: Array<{
      id: number;
      state: string;
      user: { login: string };
      body: string;
      commit_id: string;
      submitted_at: string;
    }> = [];
    const scopedOnlyDismissed: number[] = [];
    let scopedOnlyHead = head2;
    const scopedOnlyOctokit = {
      users: {
        getAuthenticated: vi.fn(async () => ({
          data: { login: "shared-user" },
        })),
      },
      pulls: {
        get: vi.fn(async () => ({
          data: {
            title: "Scoped-only PR",
            body: "",
            state: "open",
            base: { sha: "0".repeat(40), ref: "main" },
            head: { sha: scopedOnlyHead, ref: "feat" },
            changed_files: 1,
            user: { login: "author" },
          },
        })),
        listFiles: vi.fn(),
        listReviews: vi.fn(),
        listReviewComments: vi.fn(),
        createReview: vi.fn(
          async (input: {
            event?: string;
            body?: string;
            commit_id?: string;
          }) => {
            const id = 950 + scopedOnlyReviews.length + 1;
            if (input.event === "REQUEST_CHANGES") {
              scopedOnlyReviews.push({
                id,
                state: "CHANGES_REQUESTED",
                user: { login: "shared-user" },
                body: input.body ?? "",
                commit_id: input.commit_id ?? head1,
                submitted_at: "2026-12-18T11:05:00Z",
              });
            }
            return { data: { id } };
          },
        ),
        dismissReview: vi.fn(async (input: { review_id: number }) => {
          scopedOnlyDismissed.push(input.review_id);
          const r = scopedOnlyReviews.find((rev) => rev.id === input.review_id);
          if (r) r.state = "DISMISSED";
          return { data: {} };
        }),
      },
      issues: {
        listComments: vi.fn(),
        createComment: vi.fn(async (input: { body: string }) => {
          const id = 200 + scopedOnlyComments.length + 1;
          scopedOnlyComments.push({
            id,
            body: input.body,
            user: { login: "shared-user" },
          });
          return { data: { id } };
        }),
        updateComment: vi.fn(
          async (input: { comment_id: number; body: string }) => {
            const found = scopedOnlyComments.find(
              (c) => c.id === input.comment_id,
            );
            if (found) found.body = input.body;
            return { data: { id: input.comment_id } };
          },
        ),
      },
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
      paginate: vi.fn(async (fn: unknown) => {
        if (fn === scopedOnlyOctokit.issues.listComments) {
          return [...scopedOnlyComments];
        }
        if (fn === scopedOnlyOctokit.pulls.listReviews) {
          return [...scopedOnlyReviews];
        }
        if (fn === scopedOnlyOctokit.pulls.listReviewComments) return [];
        return [];
      }),
    };
    const scopedOnlyApi = scopedOnlyOctokit as unknown as Parameters<
      typeof postReview
    >[0];
    // Post a scoped-only review with an ANCHORED blocker (u=0, b=1, reviewId #951).
    await postReview(
      scopedOnlyApi,
      ref,
      {
        summary: "Scoped inline blocker.",
        highlights: [],
        findings: [
          {
            path: "pkg-a/one.ts",
            line: 1,
            severity: "blocker",
            title: "Inline bug",
            body: "Null deref",
          },
        ],
        concerns: [],
      },
      [
        {
          path: "pkg-a/one.ts",
          line: 1,
          severity: "blocker",
          title: "Inline bug",
          body: "Null deref",
        },
      ],
      [],
      logger,
      {
        reviewerName: "code",
        headSha: head1,
        diagnostics: makeBaseDiagnostics(),
        preserveScopedCheckpoint: true,
        preservePriorUnanchored: true,
        fileCount: 1,
      },
    );
    expect(scopedOnlyReviews).toHaveLength(1);
    const scopedOnlyReviewId = scopedOnlyReviews[0]!.id;
    // Once inline threads are resolved, `requireSummary: true` succeeds on the scoped summary.
    const scopedOnlyDismiss = await dismissStaleLoupeRequestChanges(
      scopedOnlyApi,
      ref,
      logger,
      {
        runHeadSha: head2,
        hasActiveBlockers: false,
        incomplete: false,
        degraded: false,
        requireSummary: true,
        allowAnchoredInlineBlockers: true,
      },
    );
    expect(scopedOnlyDismiss.dismissedReviewIds).toEqual([scopedOnlyReviewId]);
    expect(scopedOnlyDismissed).toEqual([scopedOnlyReviewId]);

    // Now test empty-scope clearance retiring a scoped unanchored blocker and transferring its reviewId.
    await postReview(
      scopedOnlyApi,
      ref,
      {
        summary: "Scoped unanchored blocker.",
        highlights: [],
        findings: [],
        concerns: [
          {
            severity: "blocker",
            title: "Scoped architecture concern",
            detail: "Still open until files leave scope.",
          },
        ],
      },
      [],
      [],
      logger,
      {
        reviewerName: "code",
        headSha: head2,
        diagnostics: makeBaseDiagnostics(),
        preserveScopedCheckpoint: true,
        preservePriorUnanchored: true,
        fileCount: 1,
      },
    );
    const secondScopedReviewId = scopedOnlyReviews[1]!.id;
    scopedOnlyHead = head3;
    const cleared = await clearScopeClearedStandaloneSummary(
      scopedOnlyApi,
      ref,
      { reviewerName: "code", headSha: head3 },
      logger,
    );
    expect(cleared).toBe(true);
    // Scoped summaries were marked stale and the new scope-cleared summary holds secondScopedReviewId.
    expect(scopedOnlyComments[1]!.body).toContain(
      "<!-- loupe:summary:stale -->",
    );
    const clearDismiss = await dismissStaleLoupeRequestChanges(
      scopedOnlyApi,
      ref,
      logger,
      {
        runHeadSha: head3,
        hasActiveBlockers: false,
        incomplete: false,
        degraded: false,
        requireSummary: true,
        allowAnchoredInlineBlockers: true,
      },
    );
    expect(clearDismiss.dismissedReviewIds).toEqual([secondScopedReviewId]);

    // 7. Two separate `--dir` scoped runs for the same reviewer each reporting a
    // distinct unanchored blocker: combined delta consolidation preserves BOTH
    // blocker counts (u=2) and BOTH source links/details before marking them stale.
    const multiScopedComments: Array<{
      id: number;
      body: string;
      user: { login: string };
      updated_at?: string;
    }> = [];
    const multiScopedOctokit = {
      users: {
        getAuthenticated: vi.fn(async () => ({
          data: { login: "shared-user" },
        })),
      },
      pulls: {
        createReview: vi.fn(async () => ({ data: { id: 980 } })),
      },
      issues: {
        listComments: vi.fn(),
        createComment: vi.fn(async (input: { body: string }) => {
          const id = 300 + multiScopedComments.length + 1;
          multiScopedComments.push({
            id,
            body: input.body,
            user: { login: "shared-user" },
            updated_at: `2026-12-18T12:0${multiScopedComments.length}:00Z`,
          });
          return { data: { id } };
        }),
        updateComment: vi.fn(
          async (input: { comment_id: number; body: string }) => {
            const found = multiScopedComments.find(
              (c) => c.id === input.comment_id,
            );
            if (found) found.body = input.body;
            return { data: { id: input.comment_id } };
          },
        ),
      },
      paginate: vi.fn(async (fn: unknown) => {
        if (fn === multiScopedOctokit.issues.listComments) {
          return [...multiScopedComments];
        }
        return [];
      }),
    } as unknown as Parameters<typeof postReview>[0];

    await postReview(
      multiScopedOctokit,
      ref,
      {
        summary: "Scoped dir A blocker.",
        highlights: [],
        findings: [],
        concerns: [
          {
            severity: "blocker",
            title: "Dir A concern",
            detail: "Distinct blocker in dir A.",
          },
        ],
      },
      [],
      [],
      logger,
      {
        reviewerName: "code",
        headSha: head1,
        diagnostics: makeBaseDiagnostics(),
        preserveScopedCheckpoint: true,
        preservePriorUnanchored: true,
        fileCount: 1,
      },
    );
    await postReview(
      multiScopedOctokit,
      ref,
      {
        summary: "Scoped dir B blocker.",
        highlights: [],
        findings: [],
        concerns: [
          {
            severity: "blocker",
            title: "Dir B concern",
            detail: "Distinct blocker in dir B.",
          },
        ],
      },
      [],
      [],
      logger,
      {
        reviewerName: "code",
        headSha: head1,
        diagnostics: makeBaseDiagnostics(),
        preserveScopedCheckpoint: true,
        preservePriorUnanchored: true,
        fileCount: 1,
      },
    );
    const mergedMultiScoped = await upsertCombinedSummary(
      multiScopedOctokit,
      ref,
      [
        "## 🔍 Loupe review · ✅ No issues",
        "<!-- loupe:section:code:start -->",
        "### code · ✅ No issues",
        encodeSummaryRow({
          verdict: "✅ No issues",
          scope: "1 file",
          sha: head2,
          priorSha: head1,
          blockers: 0,
          unanchoredBlockers: 0,
          clean: true,
        }),
        "<!-- loupe:delta -->",
        `<!-- loupe:summary:code sha=${head2} -->`,
        "<!-- loupe:section:code:end -->",
        makeCombinedSummaryMarker(),
      ].join("\n"),
    );
    expect(mergedMultiScoped.body).toContain("Distinct blocker in dir A.");
    expect(mergedMultiScoped.body).toContain("Distinct blocker in dir B.");
    expect(mergedMultiScoped.body).toContain("#issuecomment-301");
    expect(mergedMultiScoped.body).toContain("#issuecomment-302");
    const parsedMultiState = parseSummaryState(mergedMultiScoped.body);
    expect(parsedMultiState.found && parsedMultiState.valid).toBe(true);
    if (parsedMultiState.found && parsedMultiState.valid) {
      expect(parsedMultiState.state.reviewers.code?.u).toBe(2);
      expect(parsedMultiState.state.reviewers.code?.b).toBe(2);
    }
    expect(multiScopedComments[0]!.body).toContain(
      "<!-- loupe:summary:stale -->",
    );
    expect(multiScopedComments[1]!.body).toContain(
      "<!-- loupe:summary:stale -->",
    );
  });

  it("resets truncatedStreak without advancing checkpoint when a surviving ensemble leg had a failed shard", async () => {
    const repo = initMultiCommitRepo();
    try {
      repo.git(["checkout", repo.head3]);
      const allPaths = [
        "pkg-a/one.ts",
        "pkg-a/two.ts",
        "pkg-b/three.ts",
        "pkg-b/four.ts",
      ];
      const filesAtHead3 = allPaths.map((p) => ({
        filename: p,
        patch: repo.patchFor(repo.baseSha, repo.head3, p),
      }));
      const issueComments = [
        {
          id: 40,
          user: { login: "bot" },
          body: [
            "## 🔍 Loupe · code · ⚠️ degraded",
            encodeSummaryRow({
              verdict: "⚠️ degraded",
              scope: "4 files",
              sha: repo.head3,
              degraded: true,
              truncatedStreak: 1,
            }),
            `<!-- loupe:summary:code sha=${repo.head1} degraded=1 attemptedSha=${repo.head3} -->`,
          ].join("\n\n"),
        },
      ];
      const octokit = makeOctokit({
        baseSha: repo.baseSha,
        headSha: repo.head3,
        files: filesAtHead3,
        issueComments,
        compareMap: new Map([[`${repo.head1}..${repo.head3}`, filesAtHead3]]),
      });
      const logger = makeLogger();

      // Leg 1 ("model-a"): turn-caps on shard 1 AND fails shard 2 after retry.
      // Leg 2 ("model-b"): completes both shards cleanly (so uncoveredFiles === 0
      // and degradedLegs === [], yet shard 2 lost a panel vote).
      const harness: Harness = {
        name: "fake-mixed-fail-trunc",
        credentialKeys: [],
        available: async () => true,
        review: async (ctx: HarnessContext) => {
          if (ctx.model === "model-a" && ctx.phase?.includes("/s2")) {
            throw new HarnessError("quota exhausted on shard 2", "quota");
          }
          if (ctx.model === "model-a" && ctx.phase?.includes("/s1")) {
            ctx.trace?.({ type: "done", text: "", wrapUpHit: true });
          }
          return JSON.stringify({
            summary: "ok",
            findings: [],
            concerns: [],
          });
        },
      };

      const produced = await produceReview({
        octokit,
        ref: { owner: "o", repo: "r", pull_number: 56 },
        harness,
        workdir: repo.dir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        ensembleModels: ["model-a", "model-b"],
        agentic: true,
        inlineDiffMaxChars: 0,
        verify: false,
        hotspots: false,
        sharding: { maxFiles: 2, maxDiffChars: 10_000, maxShards: 2 },
        logger,
      });

      expect(produced.diagnostics.shardCount).toBe(2);
      expect(produced.diagnostics.uncoveredFiles).toBeUndefined();
      expect(produced.diagnostics.degradedLegs).toEqual([]);
      expect(produced.diagnostics.truncatedLegs).toEqual(["model-a"]);
      expect(produced.diagnostics.failedShards).toBe(1);
      expect(isDegraded(produced.diagnostics)).toBe(true);
      expect(isTruncatedOnlyDegraded(produced.diagnostics)).toBe(false);
      expect(produced.advanceDegradedCheckpoint).toBeUndefined();
      expect(produced.truncatedStreak).toBeUndefined();
      expect(produced.partialPatchState).toBeUndefined();

      await postReview(
        octokit,
        { owner: "o", repo: "r", pull_number: 56 },
        produced.review,
        produced.inline,
        produced.dropped,
        logger,
        {
          reviewerName: "code",
          headSha: produced.headSha,
          priorSha: produced.priorSha,
          diagnostics: produced.diagnostics,
          truncatedStreak: produced.truncatedStreak,
          advanceDegradedCheckpoint: produced.advanceDegradedCheckpoint,
          partialPatchState: produced.partialPatchState,
          fileCount: produced.fileCount,
        },
      );
      const cp = await getLastReviewedCheckpoint(
        octokit,
        { owner: "o", repo: "r", pull_number: 56 },
        "code",
      );
      expect(cp.unknown).toBe(false);
      if (!cp.unknown) {
        expect(cp.sha).toBe(repo.head1);
        expect(cp.truncatedStreak).toBeUndefined();
        expect(cp.partialPatches).toBeUndefined();
      }
    } finally {
      rmSync(repo.dir, { recursive: true, force: true });
    }
  });

  it("classifies fallbackLegs and full-coverage mode=fallback as bounded-recoverable degraded (excluding hard failures)", () => {
    const base: ReviewDiagnostics = {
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
      durationMs: 100,
      harness: "pi",
    };

    expect(isBoundedRecoverableDegraded(base)).toBe(false);
    expect(
      isBoundedRecoverableDegraded({ ...base, fallbackLegs: ["model-a"] }),
    ).toBe(true);
    expect(isBoundedRecoverableDegraded({ ...base, mode: "fallback" })).toBe(
      true,
    );
    expect(
      isBoundedRecoverableDegraded({
        ...base,
        fallbackLegs: ["model-a"],
        degradedLegs: ["model-b"],
      }),
    ).toBe(false);
    expect(
      isBoundedRecoverableDegraded({
        ...base,
        fallbackLegs: ["model-a"],
        uncoveredFiles: 1,
      }),
    ).toBe(false);
    expect(
      isBoundedRecoverableDegraded({
        ...base,
        fallbackLegs: ["model-a"],
        failedShards: 1,
      }),
    ).toBe(false);
    expect(
      isBoundedRecoverableDegraded({
        ...base,
        mode: "fallback",
        verify: "failed",
      }),
    ).toBe(false);

    // Decision state machine: attempt 1 holds baseline (streak=1), attempt 2 advances (streak=0).
    const d1 = resolveTruncatedCheckpointDecision({
      diagnostics: { ...base, fallbackLegs: ["model-a"] },
      priorTruncatedStreak: 0,
    });
    expect(d1).toEqual({ advanceCheckpoint: false, nextTruncatedStreak: 1 });

    const d2 = resolveTruncatedCheckpointDecision({
      diagnostics: { ...base, fallbackLegs: ["model-a"] },
      priorTruncatedStreak: 1,
    });
    expect(d2).toEqual({ advanceCheckpoint: true, nextTruncatedStreak: 0 });

    const diagRendered = renderDiagnostics({
      ...base,
      fallbackLegs: ["model-a"],
      truncatedCheckpointAdvanced: true,
    });
    expect(diagRendered).toContain(
      "advanced after repeated degraded fallback runs",
    );
  });

  it("bounds repeated fallbackLegs degraded runs: attempt 1 saves non-fallback partial patches, attempt 2 advances sha= while staying degraded", async () => {
    const repo = initMultiCommitRepo();
    try {
      const allPaths = [
        "pkg-a/one.ts",
        "pkg-a/two.ts",
        "pkg-b/three.ts",
        "pkg-b/four.ts",
      ];
      repo.git(["checkout", repo.head2]);
      const filesAtHead2 = allPaths.map((p) => ({
        filename: p,
        patch: repo.patchFor(repo.baseSha, repo.head2, p),
      }));

      const issueComments: {
        id: number;
        body: string;
        user: { login: string };
      }[] = [
        {
          id: 1,
          user: { login: "bot" },
          body: [
            "Clean baseline",
            `<!-- loupe:summary:code sha=${repo.head1} -->`,
          ].join("\n\n"),
        },
      ];
      const logger = makeLogger();

      // Always fail shard 2 agentically on model-a so it falls back to diff-only,
      // while shard 1 completes cleanly agentically on both legs.
      const fallbackHarness: Harness = {
        name: "fake-fallback-bounded",
        credentialKeys: [],
        available: async () => true,
        review: async (ctx: HarnessContext) => {
          if (
            ctx.model === "model-a" &&
            ctx.agentic &&
            ctx.phase?.includes("/s2")
          ) {
            throw new Error("transient tool failure on shard 2");
          }
          return JSON.stringify({
            summary: "ok",
            findings: [],
            concerns: [],
          });
        },
      };

      // Attempt 1 (head2): holds sha=head1, persists truncatedStreak=1 and
      // partialPatchState containing ONLY shard 1 (excluding the fallback shard 2).
      const octokit1 = makeOctokit({
        baseSha: repo.baseSha,
        headSha: repo.head2,
        files: filesAtHead2,
        issueComments,
        compareMap: new Map([[`${repo.head1}..${repo.head2}`, filesAtHead2]]),
      });
      const p1 = await produceReview({
        octokit: octokit1,
        ref: { owner: "o", repo: "r", pull_number: 61 },
        harness: fallbackHarness,
        workdir: repo.dir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        ensembleModels: ["model-a", "model-b"],
        agentic: true,
        inlineDiffMaxChars: 0,
        verify: false,
        hotspots: false,
        incremental: { patchIdSkip: "on" },
        sharding: { maxFiles: 2, maxDiffChars: 10_000, maxShards: 2 },
        logger,
      });

      expect(p1.diagnostics.fallbackLegs).toEqual(["model-a"]);
      expect(p1.diagnostics.uncoveredFiles).toBeUndefined();
      expect(isDegraded(p1.diagnostics)).toBe(true);
      expect(isBoundedRecoverableDegraded(p1.diagnostics)).toBe(true);
      expect(p1.advanceDegradedCheckpoint).toBeUndefined();
      expect(p1.truncatedStreak).toBe(1);
      expect(p1.partialPatchState).toBeDefined();
      expect(
        Object.keys(p1.partialPatchState?.filePatchIds ?? {}).sort(),
      ).toEqual(["pkg-a/one.ts", "pkg-a/two.ts"]);

      await postReview(
        octokit1,
        { owner: "o", repo: "r", pull_number: 61 },
        p1.review,
        p1.inline,
        p1.dropped,
        logger,
        {
          reviewerName: "code",
          headSha: p1.headSha,
          priorSha: p1.priorSha,
          diagnostics: p1.diagnostics,
          truncatedStreak: p1.truncatedStreak,
          advanceDegradedCheckpoint: p1.advanceDegradedCheckpoint,
          partialPatchState: p1.partialPatchState,
          fileCount: p1.fileCount,
        },
      );

      const cp1 = await getLastReviewedCheckpoint(
        octokit1,
        { owner: "o", repo: "r", pull_number: 61 },
        "code",
      );
      expect(cp1.unknown).toBe(false);
      if (!cp1.unknown) {
        expect(cp1.sha).toBe(repo.head1);
        expect(cp1.truncatedStreak).toBe(1);
        expect(cp1.partialPatches).toBeDefined();
      }

      // Attempt 2 (head3): still hits fallbackLegs -> advances sha=head3 on the
      // degraded marker while staying degraded (no stale dismissal / ghost resolve).
      repo.git(["checkout", repo.head3]);
      const filesAtHead3 = allPaths.map((p) => ({
        filename: p,
        patch: repo.patchFor(repo.baseSha, repo.head3, p),
      }));
      const octokit2 = makeOctokit({
        baseSha: repo.baseSha,
        headSha: repo.head3,
        files: filesAtHead3,
        issueComments,
        compareMap: new Map([[`${repo.head1}..${repo.head3}`, filesAtHead3]]),
      });
      const p2 = await produceReview({
        octokit: octokit2,
        ref: { owner: "o", repo: "r", pull_number: 61 },
        harness: fallbackHarness,
        workdir: repo.dir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        ensembleModels: ["model-a", "model-b"],
        agentic: true,
        inlineDiffMaxChars: 0,
        verify: false,
        hotspots: false,
        incremental: { patchIdSkip: "on" },
        sharding: { maxFiles: 2, maxDiffChars: 10_000, maxShards: 2 },
        logger,
      });

      expect(p2.diagnostics.fallbackLegs).toEqual(["model-a"]);
      expect(p2.diagnostics.truncatedCheckpointAdvanced).toBe(true);
      expect(p2.advanceDegradedCheckpoint).toBe(true);
      expect(p2.truncatedStreak).toBeUndefined();

      await postReview(
        octokit2,
        { owner: "o", repo: "r", pull_number: 61 },
        p2.review,
        p2.inline,
        p2.dropped,
        logger,
        {
          reviewerName: "code",
          headSha: p2.headSha,
          priorSha: p2.priorSha,
          diagnostics: p2.diagnostics,
          truncatedStreak: p2.truncatedStreak,
          advanceDegradedCheckpoint: p2.advanceDegradedCheckpoint,
          partialPatchState: p2.partialPatchState,
          fileCount: p2.fileCount,
        },
      );

      const cp2 = await getLastReviewedCheckpoint(
        octokit2,
        { owner: "o", repo: "r", pull_number: 61 },
        "code",
      );
      expect(cp2.unknown).toBe(false);
      if (!cp2.unknown) {
        expect(cp2.sha).toBe(repo.head3);
        expect(cp2.truncatedStreak).toBeUndefined();
      }
    } finally {
      rmSync(repo.dir, { recursive: true, force: true });
    }
  });

  it("does not infer legacy streak from pre-streak fallback summary comments that cannot rule out failed shards", async () => {
    const priorSha = "1111111111111111111111111111111111111111";
    const attemptedSha = "2222222222222222222222222222222222222222";
    const octokitFallbackOnly = makeOctokit({
      baseSha: priorSha,
      headSha: attemptedSha,
      files: [],
      issueComments: [
        {
          id: 1,
          user: { login: "bot" },
          body: [
            "- **Ensemble:** ⚠️ degraded (1 model(s) fell back to diff-only: model-a)",
            `<!-- loupe:summary:code sha=${priorSha} degraded=1 attemptedSha=${attemptedSha} -->`,
          ].join("\n\n"),
        },
      ],
    });
    const cpFallbackOnly = await getLastReviewedCheckpoint(
      octokitFallbackOnly,
      { owner: "o", repo: "r", pull_number: 62 },
      "code",
    );
    expect(cpFallbackOnly.unknown).toBe(false);
    if (!cpFallbackOnly.unknown) {
      expect(cpFallbackOnly.sha).toBe(priorSha);
      expect(cpFallbackOnly.truncatedStreak).toBeUndefined();
    }

    // Mixed fallback + failed-and-dropped leg is a hard degradation -> streak stays undefined.
    const octokitMixedHard = makeOctokit({
      baseSha: priorSha,
      headSha: attemptedSha,
      files: [],
      issueComments: [
        {
          id: 1,
          user: { login: "bot" },
          body: [
            "- **Ensemble:** ⚠️ degraded (1 model(s) failed and dropped: model-b; 1 model(s) fell back to diff-only: model-a)",
            `<!-- loupe:summary:code sha=${priorSha} degraded=1 attemptedSha=${attemptedSha} -->`,
          ].join("\n\n"),
        },
      ],
    });
    const cpMixedHard = await getLastReviewedCheckpoint(
      octokitMixedHard,
      { owner: "o", repo: "r", pull_number: 63 },
      "code",
    );
    expect(cpMixedHard.unknown).toBe(false);
    if (!cpMixedHard.unknown) {
      expect(cpMixedHard.truncatedStreak).toBeUndefined();
    }
  });

  it("refuses to advance fallback checkpoint when headless fallback saw a missing-patch file or a partial fallback batch failed", async () => {
    const priorSha = "1111111111111111111111111111111111111111";
    const headSha = "2222222222222222222222222222222222222222";
    const logger = makeLogger();

    // Case 1: missing-patch file (patch: undefined) on headless fallback ->
    // must count as uncovered (never advance checkpoint without seeing code).
    const repo1 = initMultiCommitRepo();
    try {
      const filesMissingPatch = [
        { filename: "src/huge.ts", patch: undefined as unknown as string },
      ];
      const octokit1 = makeOctokit({
        baseSha: repo1.baseSha,
        headSha: repo1.head2,
        files: filesMissingPatch,
        issueComments: [
          {
            id: 1,
            user: { login: "bot" },
            body: [
              encodeSummaryRow({
                verdict: "⚠️ degraded",
                scope: "1 file",
                sha: repo1.head2,
                degraded: true,
                truncatedStreak: 1,
              }),
              `<!-- loupe:summary:code sha=${repo1.head1} degraded=1 attemptedSha=${repo1.head2} -->`,
            ].join("\n\n"),
          },
        ],
        compareMap: new Map([
          [`${repo1.head1}..${repo1.head2}`, filesMissingPatch],
        ]),
      });
      const fallbackOnlyHarness: Harness = {
        name: "fake-missing-patch-fallback",
        credentialKeys: [],
        available: async () => true,
        review: async (ctx: HarnessContext) => {
          if (ctx.agentic) throw new Error("agentic failed");
          return JSON.stringify({ summary: "ok", findings: [], concerns: [] });
        },
      };
      const pMissing = await produceReview({
        octokit: octokit1,
        ref: { owner: "o", repo: "r", pull_number: 64 },
        harness: fallbackOnlyHarness,
        workdir: repo1.dir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        agentic: true,
        verify: false,
        hotspots: false,
        logger,
      });
      expect(pMissing.diagnostics.mode).toBe("fallback");
      expect(pMissing.diagnostics.uncoveredFiles).toBe(1);
      expect(isBoundedRecoverableDegraded(pMissing.diagnostics)).toBe(false);
      expect(pMissing.advanceDegradedCheckpoint).toBeUndefined();
    } finally {
      rmSync(repo1.dir, { recursive: true, force: true });
    }

    // Case 2: multi-batch headless fallback where batch 2 fails while sibling
    // leg covers all files -> failedShards > 0 prevents checkpoint advance.
    const repo2 = initMultiCommitRepo();
    try {
      const bigPatchA = `@@ -1,1 +1,2 @@\n const a = 0;\n+const padA = "${"a".repeat(120_000)}";`;
      const bigPatchB = `@@ -1,1 +1,2 @@\n const b = 0;\n+const padB = "${"b".repeat(120_000)}";`;
      const bigFiles = [
        { filename: "src/a.ts", patch: bigPatchA },
        { filename: "src/b.ts", patch: bigPatchB },
      ];
      const octokit2 = makeOctokit({
        baseSha: priorSha,
        headSha,
        files: bigFiles,
        issueComments: [
          {
            id: 1,
            user: { login: "bot" },
            body: [
              encodeSummaryRow({
                verdict: "⚠️ degraded",
                scope: "2 files",
                sha: headSha,
                degraded: true,
                truncatedStreak: 1,
              }),
              `<!-- loupe:summary:code sha=${priorSha} degraded=1 attemptedSha=${headSha} -->`,
            ].join("\n\n"),
          },
        ],
        compareMap: new Map([[`${priorSha}..${headSha}`, bigFiles]]),
      });
      const partialBatchFallbackHarness: Harness = {
        name: "fake-partial-batch-fallback",
        credentialKeys: [],
        available: async () => true,
        review: async (ctx: HarnessContext) => {
          if (ctx.model === "model-a" && ctx.agentic) {
            throw new Error("agentic failed on model-a");
          }
          if (ctx.model === "model-a" && ctx.phase?.includes("/b2")) {
            throw new HarnessError("fallback batch 2 failed", "quota");
          }
          return JSON.stringify({ summary: "ok", findings: [], concerns: [] });
        },
      };
      const pBatchFail = await produceReview({
        octokit: octokit2,
        ref: { owner: "o", repo: "r", pull_number: 65 },
        harness: partialBatchFallbackHarness,
        workdir: repo2.dir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        ensembleModels: ["model-a", "model-b"],
        agentic: true,
        verify: false,
        hotspots: false,
        sharding: false,
        logger,
      });
      expect(pBatchFail.diagnostics.fallbackLegs).toEqual(["model-a"]);
      expect(pBatchFail.diagnostics.uncoveredFiles).toBeUndefined();
      expect(pBatchFail.diagnostics.failedShards).toBe(1);
      expect(isBoundedRecoverableDegraded(pBatchFail.diagnostics)).toBe(false);
      expect(pBatchFail.advanceDegradedCheckpoint).toBeUndefined();
    } finally {
      rmSync(repo2.dir, { recursive: true, force: true });
    }

    // Case 3: single-file oversized patch truncated during headless fallback on
    // leg 1 while sibling leg 2 covers it agentically -> failedShards > 0
    // prevents checkpoint advancement despite uncoveredFiles === 0.
    const repo3 = initMultiCommitRepo();
    try {
      const oversizedPatch = `@@ -1,1 +1,2 @@\n const huge = 0;\n+const payload = "${"z".repeat(200_000)}";`;
      const oversizedFiles = [
        { filename: "src/huge.ts", patch: oversizedPatch },
      ];
      const octokit3 = makeOctokit({
        baseSha: priorSha,
        headSha,
        files: oversizedFiles,
        issueComments: [
          {
            id: 1,
            user: { login: "bot" },
            body: [
              encodeSummaryRow({
                verdict: "⚠️ degraded",
                scope: "1 file",
                sha: headSha,
                degraded: true,
                truncatedStreak: 1,
              }),
              `<!-- loupe:summary:code sha=${priorSha} degraded=1 attemptedSha=${headSha} -->`,
            ].join("\n\n"),
          },
        ],
        compareMap: new Map([[`${priorSha}..${headSha}`, oversizedFiles]]),
      });
      const truncatedFallbackEnsemble: Harness = {
        name: "fake-truncated-fallback-ensemble",
        credentialKeys: [],
        available: async () => true,
        review: async (ctx: HarnessContext) => {
          if (ctx.model === "model-a" && ctx.agentic) {
            throw new Error("agentic failed on model-a");
          }
          return JSON.stringify({ summary: "ok", findings: [], concerns: [] });
        },
      };
      const pTruncatedFallback = await produceReview({
        octokit: octokit3,
        ref: { owner: "o", repo: "r", pull_number: 66 },
        harness: truncatedFallbackEnsemble,
        workdir: repo3.dir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        ensembleModels: ["model-a", "model-b"],
        agentic: true,
        verify: false,
        hotspots: false,
        sharding: false,
        logger,
      });
      expect(pTruncatedFallback.diagnostics.fallbackLegs).toEqual(["model-a"]);
      expect(pTruncatedFallback.diagnostics.uncoveredFiles).toBeUndefined();
      expect(pTruncatedFallback.diagnostics.failedShards).toBe(1);
      expect(isBoundedRecoverableDegraded(pTruncatedFallback.diagnostics)).toBe(
        false,
      );
      expect(pTruncatedFallback.advanceDegradedCheckpoint).toBeUndefined();
    } finally {
      rmSync(repo3.dir, { recursive: true, force: true });
    }
  });
});

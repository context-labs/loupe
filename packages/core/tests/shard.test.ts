import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  HarnessError,
  type Harness,
  type HarnessContext,
} from "@loupe/harness";
import { describe, expect, it, vi } from "vitest";

import type { DiffFile } from "../src/diff";
import {
  createConcurrencyLimiter,
  createReviewRunCache,
  dedupeSingleVoterFindings,
  DEFAULT_SHARD_CONCURRENCY,
  DEFAULT_SHARD_MAX_DIFF_CHARS,
  DEFAULT_SHARD_MAX_FILES,
  DEFAULT_SHARD_MAX_SHARDS,
  filterDiffSectionsForPaths,
  formatOtherShardExports,
  isDegraded,
  mergeEnsemble,
  mergeLegShardSummaries,
  partitionFilesIntoShards,
  produceReview,
  renderDiagnostics,
  resolveShardingConfig,
  shouldShardReview,
  unescapeGitDiffPath,
  type Finding,
  type ReviewRequest,
} from "../src/index";

const SHA_HEAD = "c".repeat(40);
const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: vi.fn(),
};
logger.child.mockReturnValue(logger);

function makePatch(line = "export const x = 1;"): string {
  return `@@ -1,1 +1,2 @@\n const base = 0;\n+${line}`;
}

function makeTempCheckout(paths: readonly string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "loupe-shard-e2e-"));
  for (const p of paths) {
    const full = join(dir, p);
    const parent = full.slice(0, full.lastIndexOf("/"));
    if (parent) mkdirSync(parent, { recursive: true });
    writeFileSync(full, "const base = 0;\nexport const x = 1;\n");
  }
  return dir;
}

function fakeOctokitForFiles(
  files: ReadonlyArray<{ readonly filename: string; readonly patch: string }>,
): ReviewRequest["octokit"] {
  const listFiles = vi.fn().mockResolvedValue({
    data: files.map((f) => ({
      filename: f.filename,
      status: "modified",
      patch: f.patch,
    })),
  });
  const restApi = {
    pulls: {
      get: vi.fn().mockResolvedValue({
        data: {
          title: "Large feature PR",
          body: "Multi-file feature",
          head: { sha: SHA_HEAD },
          base: { sha: "d".repeat(40) },
          state: "open",
          merged: false,
        },
      }),
      listFiles,
      listReviews: vi.fn().mockResolvedValue({ data: [] }),
      listReviewComments: vi.fn().mockResolvedValue({ data: [] }),
    },
    issues: {
      listComments: vi.fn().mockResolvedValue({ data: [] }),
    },
    repos: {
      getContent: vi.fn().mockRejectedValue({ status: 404 }),
      compareCommits: vi.fn().mockResolvedValue({ data: { files: [] } }),
    },
    users: {
      getAuthenticated: vi.fn().mockResolvedValue({ data: { login: "bot" } }),
    },
  };
  return {
    ...restApi,
    rest: restApi,
    paginate: vi.fn().mockResolvedValue(
      files.map((f) => ({
        filename: f.filename,
        status: "modified",
        patch: f.patch,
      })),
    ),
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

describe("resolveShardingConfig & shouldShardReview", () => {
  it("resolves defaults and false opt-out", () => {
    expect(resolveShardingConfig()).toEqual({
      enabled: true,
      maxFiles: DEFAULT_SHARD_MAX_FILES,
      maxDiffChars: DEFAULT_SHARD_MAX_DIFF_CHARS,
      maxShards: DEFAULT_SHARD_MAX_SHARDS,
      concurrency: DEFAULT_SHARD_CONCURRENCY,
    });
    expect(resolveShardingConfig(false).enabled).toBe(false);
    expect(
      resolveShardingConfig({ maxFiles: 8, maxShards: 4, concurrency: 2 }),
    ).toMatchObject({
      enabled: true,
      maxFiles: 8,
      maxShards: 4,
      concurrency: 2,
    });
  });

  it("triggers sharding on file count or diff char threshold and never on 1 file", () => {
    const cfg = resolveShardingConfig({ maxFiles: 3, maxDiffChars: 500 });
    const small: DiffFile[] = [
      { path: "a.ts", patch: makePatch() },
      { path: "b.ts", patch: makePatch() },
    ];
    expect(shouldShardReview(small, cfg).shouldShard).toBe(false);

    const fourFiles: DiffFile[] = Array.from({ length: 4 }, (_, i) => ({
      path: `f${i}.ts`,
      patch: makePatch(),
    }));
    expect(shouldShardReview(fourFiles, cfg).shouldShard).toBe(true);

    const singleHuge: DiffFile[] = [
      { path: "huge.ts", patch: makePatch("x".repeat(1_000)) },
    ];
    expect(shouldShardReview(singleHuge, cfg).shouldShard).toBe(false);
  });
});

describe("partitionFilesIntoShards", () => {
  it("groups call-site linked files and test/source pairs into the same shard deterministically", () => {
    const files: DiffFile[] = [
      {
        path: "src/auth/token.ts",
        patch: makePatch("export function sign() {}"),
      },
      { path: "src/billing/checkout.ts", patch: makePatch("sign();") },
      {
        path: "src/auth/tests/token.test.ts",
        patch: makePatch("expect(sign()).toBeDefined();"),
      },
      { path: "src/ui/a.tsx", patch: makePatch() },
      { path: "src/ui/b.tsx", patch: makePatch() },
      { path: "src/worker/job.ts", patch: makePatch() },
    ];
    const config = resolveShardingConfig({ maxFiles: 3, maxDiffChars: 20_000 });
    const changedExports = [{ file: "src/auth/token.ts", name: "sign" }];
    const callSites = new Map([
      [
        "src/auth/token.ts\0sign",
        [{ path: "src/billing/checkout.ts", line: 2, text: "sign();" }],
      ],
    ]);

    const shardsA = partitionFilesIntoShards(files, {
      config,
      changedExports,
      callSites,
    });
    const shardsB = partitionFilesIntoShards([...files].reverse(), {
      config,
      changedExports,
      callSites,
    });

    expect(shardsA.map((s) => s.paths)).toEqual(shardsB.map((s) => s.paths));
    expect(shardsA.map((s) => s.id)).toEqual(shardsB.map((s) => s.id));

    const allPaths = shardsA.flatMap((s) => s.paths).sort();
    expect(allPaths).toEqual(files.map((f) => f.path).sort());

    const tokenShard = shardsA.find((s) =>
      s.paths.includes("src/auth/token.ts"),
    );
    expect(tokenShard?.paths).toContain("src/billing/checkout.ts");
    expect(tokenShard?.paths).toContain("src/auth/tests/token.test.ts");
  });

  it("respects maxShards cap and assigns every file to exactly one shard", () => {
    const files: DiffFile[] = Array.from({ length: 30 }, (_, i) => ({
      path: `pkg-${i}/file.ts`,
      patch: makePatch("a".repeat(200)),
    }));
    const config = resolveShardingConfig({
      maxFiles: 3,
      maxDiffChars: 1_000,
      maxShards: 4,
    });
    const shards = partitionFilesIntoShards(files, { config });
    expect(shards.length).toBeLessThanOrEqual(4);
    expect(shards.length).toBeGreaterThan(1);
    const flat = shards.flatMap((s) => s.paths);
    expect(flat.length).toBe(30);
    expect(new Set(flat).size).toBe(30);
  });
});

describe("dedupeSingleVoterFindings & helpers", () => {
  it("collapses duplicate findings emitted by multiple shards of one leg so it casts 1 vote in mergeEnsemble", () => {
    const f1: Finding = {
      path: "src/a.ts",
      line: 2,
      severity: "warning",
      title: "Reset selection on prop change",
      body: "useEffect depends on catalogPlans array identity and resets selectedPlanKey on parent re-render.",
      model: "model-a",
    };
    const f2: Finding = {
      path: "src/a.ts",
      line: 3,
      severity: "blocker",
      title: "Selection resets on catalogPlans identity change",
      body: "useEffect depends on catalogPlans array identity and resets selectedPlanKey on parent re-render, wiping user choice.",
      model: "model-a",
    };
    const deduped = dedupeSingleVoterFindings([f1, f2]);
    expect(deduped).toHaveLength(1);
    expect(deduped[0]?.severity).toBe("blocker");

    // In a 2-model ensemble, a single leg emitting the same bug in two shards
    // must NOT reach 2/2 consensus on its own.
    const merged = mergeEnsemble([
      { model: "model-a", findings: deduped },
      { model: "model-b", findings: [] },
    ]);
    expect(merged.confirmed).toHaveLength(0);
    expect(merged.uncertain).toHaveLength(1);
  });

  it("formats other-shard exports and synthesizes leg shard summaries", () => {
    const other = formatOtherShardExports(new Set(["src/a.ts"]), [
      { file: "src/a.ts", name: "localFn" },
      { file: "src/b.ts", name: "remoteFn" },
    ]);
    expect(other).toBe("- `remoteFn` (src/b.ts)");

    const clean = mergeLegShardSummaries([
      {
        shardIndex: 1,
        shardTotal: 2,
        summary: "Auth paths look solid.",
        findingCount: 0,
        concernCount: 0,
      },
      {
        shardIndex: 2,
        shardTotal: 2,
        summary: "UI looks clean.",
        findingCount: 0,
        concernCount: 0,
      },
    ]);
    expect(clean).toContain("Reviewed across 2 shards with no issues found.");

    const mixed = mergeLegShardSummaries([
      {
        shardIndex: 1,
        shardTotal: 2,
        summary: "Null dereference in auth middleware.",
        findingCount: 1,
        concernCount: 0,
      },
      {
        shardIndex: 2,
        shardTotal: 2,
        summary: "Dialog resets selection on re-render.",
        findingCount: 1,
        concernCount: 0,
      },
    ]);
    expect(mixed).toContain("Found 2 findings across 2 of 2 review shards.");
    expect(mixed).toContain("Shard 1/2");
    expect(mixed).toContain("Shard 2/2");
  });

  it("enforces bounded concurrency in createConcurrencyLimiter", async () => {
    const limiter = createConcurrencyLimiter(2);
    let active = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 6 }, () =>
        limiter(async () => {
          active += 1;
          peak = Math.max(peak, active);
          await new Promise((r) => setTimeout(r, 10));
          active -= 1;
        }),
      ),
    );
    expect(peak).toBeLessThanOrEqual(2);
    expect(active).toBe(0);
  });
});

describe("produceReview sharded execution, coverage & wrap-up diagnostics", () => {
  it("shards large PRs with unique content-addressed cache keys, retries a failed shard once, and uses shard-only files on fallback", async () => {
    const fileList = Array.from({ length: 6 }, (_, i) => ({
      filename: `pkg-${i}/file.ts`,
      patch: makePatch(`export const v${i} = ${i};`),
    }));
    const workdir = makeTempCheckout(fileList.map((f) => f.filename));
    try {
      const seenCacheKeys: string[] = [];
      const fallbackPrompts: string[] = [];
      let shard1PrimaryCalls = 0;

      const harness: Harness = {
        name: "fake-shard",
        credentialKeys: [],
        available: async () => true,
        review: async (ctx: HarnessContext) => {
          if (ctx.agentic && ctx.cacheKey) {
            seenCacheKeys.push(ctx.cacheKey);
          }
          // Fail shard 1 (both primary and fallback) on attempt 1 so produceLeg's
          // shard retry runs and succeeds on attempt 2. Force shard 2 into headless
          // fallback so we verify shard-only fallback prompt scoping.
          if (ctx.phase?.includes("/s1")) {
            if (ctx.agentic) shard1PrimaryCalls += 1;
            if (shard1PrimaryCalls === 1) {
              throw new HarnessError("transient network blip", "unknown");
            }
          }
          if (ctx.agentic && ctx.phase?.includes("/s2")) {
            throw new HarnessError("agentic crash", "unknown");
          }
          if (!ctx.agentic && ctx.phase?.startsWith("fallback/s2")) {
            fallbackPrompts.push(ctx.userPrompt);
            return JSON.stringify({
              summary: "Fallback shard 2 clean",
              findings: [],
              concerns: [],
            });
          }
          return JSON.stringify({
            summary: "Shard clean",
            findings: [
              {
                path: "pkg-0/file.ts",
                line: 2,
                severity: "warning",
                title: "Duplicate across shards",
                body: "Shard finding body on pkg-0/file.ts line 2.",
              },
            ],
            concerns: [],
          });
        },
      };

      const produced = await produceReview({
        octokit: fakeOctokitForFiles(fileList),
        ref: { owner: "acme", repo: "app", pull_number: 42 },
        harness,
        workdir,
        harnessEnv: {},
        conventionPaths: [],
        agentic: true,
        verify: false,
        hotspots: false,
        sharding: { maxFiles: 2, maxDiffChars: 10_000, maxShards: 3 },
        runCache: createReviewRunCache(),
        logger,
      });

      expect(shard1PrimaryCalls).toBe(2);
      expect(produced.diagnostics.shardCount).toBe(3);
      expect(produced.diagnostics.uncoveredFiles).toBeUndefined();
      expect(produced.diagnostics.mode).toBe("fallback");
      // Every shard gets a distinct /shard:<12-hex> cache key suffix.
      const uniqueKeys = new Set(seenCacheKeys);
      expect(uniqueKeys.size).toBe(3);
      for (const k of uniqueKeys) {
        expect(k).toMatch(/\/shard:[0-9a-f]{12}$/);
      }
      // Headless fallback for shard 2 must only receive shard 2's 2 files, not all 6.
      expect(fallbackPrompts.length).toBe(1);
      const fallbackFileHeaders =
        fallbackPrompts[0]?.match(/^### pkg-\d+\/file\.ts$/gm) ?? [];
      expect(fallbackFileHeaders.length).toBe(2);
      // Duplicate findings emitted by shard 1 & shard 3 collapse to 1 inline finding.
      expect(produced.inline).toHaveLength(1);
    } finally {
      rmSync(workdir, { recursive: true, force: true });
    }
  });

  it("removes uncovered shard paths from refreshPaths and marks degraded when all legs fail a shard", async () => {
    const fileList = Array.from({ length: 4 }, (_, i) => ({
      filename: `mod-${i}/index.ts`,
      patch: makePatch(`export const m${i} = ${i};`),
    }));
    const workdir = makeTempCheckout(fileList.map((f) => f.filename));
    try {
      const harness: Harness = {
        name: "fake-uncovered",
        credentialKeys: [],
        available: async () => true,
        review: async (ctx: HarnessContext) => {
          if (ctx.phase?.includes("/s2")) {
            throw new HarnessError("quota exhausted on shard 2", "quota");
          }
          return JSON.stringify({
            summary: "Shard 1 clean",
            findings: [],
            concerns: [],
          });
        },
      };

      const produced = await produceReview({
        octokit: fakeOctokitForFiles(fileList),
        ref: { owner: "acme", repo: "app", pull_number: 43 },
        harness,
        workdir,
        harnessEnv: {},
        conventionPaths: [],
        agentic: true,
        verify: false,
        hotspots: false,
        sharding: { maxFiles: 2, maxDiffChars: 10_000, maxShards: 2 },
        logger,
      });

      expect(produced.diagnostics.shardCount).toBe(2);
      expect(produced.diagnostics.uncoveredFiles).toBe(2);
      expect(isDegraded(produced.diagnostics)).toBe(true);
      expect(produced.refreshPaths.size).toBe(2);
      expect(renderDiagnostics(produced.diagnostics)).toContain("uncovered");
    } finally {
      rmSync(workdir, { recursive: true, force: true });
    }
  });

  it("does NOT mark degraded when one ensemble leg fails a shard but another surviving leg covers it", async () => {
    const fileList = Array.from({ length: 4 }, (_, i) => ({
      filename: `svc-${i}/a.ts`,
      patch: makePatch(`export const s${i} = ${i};`),
    }));
    const workdir = makeTempCheckout(fileList.map((f) => f.filename));
    try {
      const harness: Harness = {
        name: "fake-ensemble",
        credentialKeys: [],
        available: async () => true,
        review: async (ctx: HarnessContext) => {
          if (ctx.model === "model-a" && ctx.phase?.includes("/s2")) {
            throw new HarnessError("model-a shard 2 error", "quota");
          }
          return JSON.stringify({
            summary: "Clean shard",
            findings: [],
            concerns: [],
          });
        },
      };

      const produced = await produceReview({
        octokit: fakeOctokitForFiles(fileList),
        ref: { owner: "acme", repo: "app", pull_number: 44 },
        harness,
        workdir,
        harnessEnv: {},
        conventionPaths: [],
        agentic: true,
        verify: false,
        hotspots: false,
        ensembleModels: ["model-a", "model-b"],
        sharding: { maxFiles: 2, maxDiffChars: 10_000, maxShards: 2 },
        logger,
      });

      expect(produced.diagnostics.shardCount).toBe(2);
      expect(produced.diagnostics.uncoveredFiles).toBeUndefined();
      expect(produced.refreshPaths.size).toBe(4);
      expect(isDegraded(produced.diagnostics)).toBe(false);
    } finally {
      rmSync(workdir, { recursive: true, force: true });
    }
  });

  it("records truncatedLegs on wrapUpHit without marking degraded (and omits it when diff was inlined)", async () => {
    const fileList = [
      { filename: "src/big.ts", patch: makePatch("x".repeat(500)) },
    ];
    const workdir = makeTempCheckout(["src/big.ts"]);
    try {
      const harness: Harness = {
        name: "fake-wrapup",
        credentialKeys: [],
        available: async () => true,
        review: async (ctx: HarnessContext) => {
          const text = JSON.stringify({
            summary: "Done at wrap-up",
            findings: [],
            concerns: [],
          });
          ctx.trace?.({ type: "done", text, wrapUpHit: true });
          return text;
        },
      };

      const notInlined = await produceReview({
        octokit: fakeOctokitForFiles(fileList),
        ref: { owner: "acme", repo: "app", pull_number: 45 },
        harness,
        workdir,
        harnessEnv: {},
        conventionPaths: [],
        model: "google/gemini-4-neon",
        agentic: true,
        verify: false,
        hotspots: false,
        inlineDiffMaxChars: 50,
        sharding: false,
        logger,
      });
      expect(notInlined.diagnostics.truncatedLegs).toEqual([
        "google/gemini-4-neon",
      ]);
      expect(isDegraded(notInlined.diagnostics)).toBe(false);
      expect(renderDiagnostics(notInlined.diagnostics)).toContain(
        "Turn-capped:",
      );

      const inlined = await produceReview({
        octokit: fakeOctokitForFiles(fileList),
        ref: { owner: "acme", repo: "app", pull_number: 46 },
        harness,
        workdir,
        harnessEnv: {},
        conventionPaths: [],
        model: "google/gemini-4-neon",
        agentic: true,
        verify: false,
        hotspots: false,
        inlineDiffMaxChars: 60_000,
        sharding: false,
        logger,
      });
      expect(inlined.diagnostics.truncatedLegs).toBeUndefined();
      expect(isDegraded(inlined.diagnostics)).toBe(false);
    } finally {
      rmSync(workdir, { recursive: true, force: true });
    }
  });
});

describe("filterDiffSectionsForPaths", () => {
  it("matches C-quoted non-ASCII UTF-8 octal paths, spaces, quotes, renames, and mode-only diffs", () => {
    const rawDiff = [
      'diff --git "a/src/caf\\303\\251.ts" "b/src/caf\\303\\251.ts"',
      "index 1111111..2222222 100644",
      '--- "a/src/caf\\303\\251.ts"',
      '+++ "b/src/caf\\303\\251.ts"',
      "@@ -1,2 +1,2 @@",
      "-const a = 1;",
      "+const a = 2;",
      'diff --git "a/src/say \\"hi\\".ts" "b/src/say \\"hi\\".ts"',
      "index 1111111..2222222 100644",
      '--- "a/src/say \\"hi\\".ts"',
      '+++ "b/src/say \\"hi\\".ts"',
      "@@ -1 +1 @@",
      "-old",
      "+new",
      "diff --git a/src/old name.ts b/src/new name.ts",
      "similarity index 100%",
      "rename from src/old name.ts",
      "rename to src/new name.ts",
      "diff --git a/src/unmatched.ts b/src/unmatched.ts",
      "index 1111111..2222222 100644",
      "--- a/src/unmatched.ts",
      "+++ b/src/unmatched.ts",
      "@@ -1 +1,2 @@",
      "+// +++ b/src/café.ts",
      "diff --git a/scripts/run.sh b/scripts/run.sh",
      "old mode 100644",
      "new mode 100755",
      "",
    ].join("\n");

    expect(unescapeGitDiffPath('"b/src/caf\\303\\251.ts"')).toBe(
      "b/src/café.ts",
    );
    const filtered = filterDiffSectionsForPaths(
      rawDiff,
      new Set([
        "src/café.ts",
        'src/say "hi".ts',
        "src/new name.ts",
        "scripts/run.sh",
      ]),
    );
    expect(filtered).toBeDefined();
    expect(filtered).toContain("caf\\303\\251.ts");
    expect(filtered).toContain('say \\"hi\\".ts');
    expect(filtered).toContain("rename to src/new name.ts");
    expect(filtered).toContain("scripts/run.sh");
    expect(filtered).not.toContain("src/unmatched.ts");
  });

  it("does not match paths mentioned only inside hunk bodies", () => {
    const rawDiff = [
      "diff --git a/src/other.ts b/src/other.ts",
      "--- a/src/other.ts",
      "+++ b/src/other.ts",
      "@@ -1 +1,2 @@",
      "+++ b/src/target.ts",
      "",
    ].join("\n");
    expect(
      filterDiffSectionsForPaths(rawDiff, new Set(["src/target.ts"])),
    ).toBeUndefined();
  });
});

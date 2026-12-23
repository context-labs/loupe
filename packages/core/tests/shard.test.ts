import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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
  DEFAULT_INLINE_DIFF_MAX_CHARS,
  willInlineAgenticDiff,
} from "../src/prompt";
import {
  changedFilesBetweenDetailed,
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
  isShardExcludedDiffPath,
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

  it("records truncatedLegs on wrapUpHit and marks degraded (and omits it when diff was inlined)", async () => {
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
      expect(isDegraded(notInlined.diagnostics)).toBe(true);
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

describe("delta-measured sharding & lockfile/generated exclusion", () => {
  it("excludes lockfiles, generated files, snapshots, and routeTree.gen.ts from shard diffChars", () => {
    const excluded = [
      "bun.lock",
      "packages/app/bun.lock",
      "package-lock.json",
      "pnpm-lock.yaml",
      "yarn.lock",
      "mix.lock",
      "Cargo.lock",
      "poetry.lock",
      "src/schema.generated.ts",
      "src/__snapshots__/app.test.tsx.snap",
      "apps/web/src/routeTree.gen.ts",
    ];
    for (const p of excluded) {
      expect(isShardExcludedDiffPath(p)).toBe(true);
    }
    for (const p of [
      "src/lock.ts",
      "src/snapshot.ts",
      "src/routeTree.ts",
      "package.json",
    ]) {
      expect(isShardExcludedDiffPath(p)).toBe(false);
    }

    const cfg = resolveShardingConfig({ maxFiles: 10, maxDiffChars: 1_000 });
    const files: DiffFile[] = [
      { path: "src/a.ts", patch: makePatch("export const a = 1;") },
      { path: "src/b.ts", patch: makePatch("export const b = 2;") },
      { path: "bun.lock", patch: makePatch("x".repeat(50_000)) },
      {
        path: "apps/web/src/routeTree.gen.ts",
        patch: makePatch("y".repeat(50_000)),
      },
      {
        path: "src/api.generated.ts",
        patch: makePatch("z".repeat(50_000)),
      },
      { path: "tests/ui.snap", patch: makePatch("s".repeat(50_000)) },
    ];
    const decision = shouldShardReview(files, cfg);
    expect(decision.shouldShard).toBe(false);
    expect(decision.totalDiffChars).toBeLessThan(1_000);
    expect(decision.measuredSource).toBe("full");
  });

  it("uses smaller deltaDiff size on incremental pushes instead of exploding on full base..head size", () => {
    const cfg = resolveShardingConfig({ maxFiles: 10, maxDiffChars: 2_000 });
    const hugeBaseHeadFiles: DiffFile[] = [
      { path: "src/a.ts", patch: makePatch("a".repeat(3_000)) },
      { path: "src/b.ts", patch: makePatch("b".repeat(3_000)) },
      { path: "src/c.ts", patch: makePatch("c".repeat(3_000)) },
    ];

    const fullDecision = shouldShardReview(hugeBaseHeadFiles, cfg);
    expect(fullDecision.shouldShard).toBe(true);
    expect(fullDecision.measuredSource).toBe("full");

    const tinyDeltaDiff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1 +1,2 @@",
      "+const fix = 1;",
      "diff --git a/bun.lock b/bun.lock",
      "--- a/bun.lock",
      "+++ b/bun.lock",
      "@@ -1 +1,2 @@",
      `+${"l".repeat(10_000)}`,
      "",
    ].join("\n");
    const deltaDecision = shouldShardReview(hugeBaseHeadFiles, cfg, {
      deltaDiff: tinyDeltaDiff,
    });
    expect(deltaDecision.shouldShard).toBe(false);
    expect(deltaDecision.measuredSource).toBe("delta");
    expect(deltaDecision.totalDiffChars).toBeLessThan(500);
  });

  it("produceReview avoids sharding a tiny incremental push on a large PR while keeping full pr.diff on disk", async () => {
    const dir = mkdtempSync(join(tmpdir(), "loupe-delta-shard-e2e-"));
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
    try {
      git(["init", "-b", "main"]);
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "src/a.ts"), "export const a0 = 0;\n");
      writeFileSync(join(dir, "src/b.ts"), "export const b0 = 0;\n");
      git(["add", "."]);
      git(["commit", "-m", "base"]);
      const baseSha = git(["rev-parse", "HEAD"]);

      const bigBodyA = Array.from(
        { length: 80 },
        (_, i) => `export const a${i} = ${i};`,
      ).join("\n");
      const bigBodyB = Array.from(
        { length: 80 },
        (_, i) => `export const b${i} = ${i};`,
      ).join("\n");
      writeFileSync(join(dir, "src/a.ts"), `${bigBodyA}\n`);
      writeFileSync(join(dir, "src/b.ts"), `${bigBodyB}\n`);
      git(["add", "."]);
      git(["commit", "-m", "push 1"]);
      const head1 = git(["rev-parse", "HEAD"]);

      writeFileSync(
        join(dir, "src/a.ts"),
        `${bigBodyA}\nexport const aFix = 1;\n`,
      );
      writeFileSync(
        join(dir, "src/b.ts"),
        `${bigBodyB}\nexport const bFix = 1;\n`,
      );
      git(["add", "."]);
      git(["commit", "-m", "push 2"]);
      const head2 = git(["rev-parse", "HEAD"]);

      const extractHunks = (file: string) => {
        const raw = git(["diff", "-U3", `${baseSha}..${head2}`, "--", file]);
        return raw.slice(raw.indexOf("@@ "));
      };
      const fullPatchA = extractHunks("src/a.ts");
      const fullPatchB = extractHunks("src/b.ts");
      expect(fullPatchA.length + fullPatchB.length).toBeGreaterThan(2_500);

      const restApi = {
        pulls: {
          get: vi.fn().mockResolvedValue({
            data: {
              title: "Large PR with small push 2",
              body: "",
              head: { sha: head2 },
              base: { sha: baseSha },
              state: "open",
              merged: false,
            },
          }),
          listFiles: vi.fn(),
          listReviews: vi.fn().mockResolvedValue({ data: [] }),
          listReviewComments: vi.fn().mockResolvedValue({ data: [] }),
        },
        issues: {
          listComments: vi.fn(),
        },
        repos: {
          getContent: vi.fn().mockRejectedValue({ status: 404 }),
          compareCommits: vi.fn().mockResolvedValue({
            data: {
              status: "ahead",
              files: [{ filename: "src/a.ts" }, { filename: "src/b.ts" }],
            },
          }),
        },
        users: {
          getAuthenticated: vi
            .fn()
            .mockResolvedValue({ data: { login: "bot" } }),
        },
      };
      const octokit = {
        ...restApi,
        rest: restApi,
        paginate: vi.fn().mockImplementation(async (endpoint: unknown) => {
          if (endpoint === restApi.pulls.listFiles) {
            return [
              { filename: "src/a.ts", status: "modified", patch: fullPatchA },
              { filename: "src/b.ts", status: "modified", patch: fullPatchB },
            ];
          }
          if (endpoint === restApi.issues.listComments) {
            return [
              {
                id: 1,
                body: `Prior\n<!-- loupe:summary:code sha=${head1} -->`,
                user: { login: "bot" },
              },
            ];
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

      let harnessCalls = 0;
      let fullDiffDiskText = "";
      const harness: Harness = {
        name: "fake",
        credentialKeys: [],
        available: () => Promise.resolve(true),
        review: async (ctx) => {
          harnessCalls += 1;
          const p = ctx.allowedReadPaths?.[0];
          if (p) fullDiffDiskText = readFileSync(p, "utf8");
          return JSON.stringify({ summary: "ok", findings: [], concerns: [] });
        },
      };

      const produced = await produceReview({
        octokit,
        ref: { owner: "o", repo: "r", pull_number: 1 },
        harness,
        workdir: dir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        verify: false,
        sharding: { maxFiles: 10, maxDiffChars: 1_500 },
        incremental: { patchIdSkip: "off" },
        logger,
      });

      expect(harnessCalls).toBe(1);
      expect(produced.diagnostics.shardCount).toBeUndefined();
      expect(fullDiffDiskText).toContain("export const a0 = 0;");
      expect(fullDiffDiskText).toContain("export const b79 = 79;");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("excludes zero-measured-diff generated and snapshot files from the maxFiles sharding threshold while keeping them reviewable", () => {
    const cfg = resolveShardingConfig({ maxFiles: 12, maxDiffChars: 45_000 });
    const thirteenGenerated: DiffFile[] = [
      ...Array.from({ length: 8 }, (_, i) => ({
        path: `src/__snapshots__/comp-${i}.test.tsx.snap`,
        patch: makePatch("s".repeat(10_000)),
      })),
      ...Array.from({ length: 3 }, (_, i) => ({
        path: `src/api-${i}.generated.ts`,
        patch: makePatch("g".repeat(10_000)),
      })),
      { path: "src/client.gen.ts", patch: makePatch("c".repeat(10_000)) },
      { path: "bun.lock", patch: makePatch("l".repeat(10_000)) },
    ];
    const genDecision = shouldShardReview(thirteenGenerated, cfg);
    expect(genDecision.shouldShard).toBe(false);
    expect(genDecision.totalDiffChars).toBe(0);
    // Partitioning keeps all 13 files in a single reviewable shard.
    const genShards = partitionFilesIntoShards(thirteenGenerated, {
      config: cfg,
    });
    expect(genShards).toHaveLength(1);
    expect(genShards[0]?.files).toHaveLength(13);

    // 10 real code files + 5 generated/snapshot files (15 total > maxFiles 12) stays unsharded.
    const mixedFiles: DiffFile[] = [
      ...Array.from({ length: 10 }, (_, i) => ({
        path: `src/mod-${i}.ts`,
        patch: makePatch(`export const m${i} = ${i};`),
      })),
      ...thirteenGenerated.slice(0, 5),
    ];
    const mixedDecision = shouldShardReview(mixedFiles, cfg);
    expect(mixedDecision.shouldShard).toBe(false);

    // 1 normal code file + lockfiles/snapshots stays in 1 shard.
    const normalCodePlusGen: DiffFile[] = [
      { path: "src/normal.ts", patch: makePatch("x".repeat(10_000)) },
      { path: "bun.lock", patch: makePatch("l".repeat(60_000)) },
      { path: "src/normal.test.ts.snap", patch: makePatch("s".repeat(60_000)) },
    ];
    expect(shouldShardReview(normalCodePlusGen, cfg).shouldShard).toBe(false);
    expect(
      partitionFilesIntoShards(normalCodePlusGen, { config: cfg }),
    ).toHaveLength(1);

    // 1 oversized code file (> maxDiffChars 45k) + snapshot splits away the
    // snapshot so the code file stays eligible for inline diff (<= 60k).
    const oversizedCodePlusSnap: DiffFile[] = [
      { path: "src/a.test.ts.snap", patch: makePatch("s".repeat(10_000)) },
      { path: "src/big.ts", patch: makePatch("x".repeat(55_000)) },
    ];
    expect(shouldShardReview(oversizedCodePlusSnap, cfg).shouldShard).toBe(
      true,
    );
    const splitShards = partitionFilesIntoShards(oversizedCodePlusSnap, {
      config: cfg,
    });
    expect(splitShards).toHaveLength(2);
    expect(splitShards.map((s) => s.paths)).toEqual([
      ["src/a.test.ts.snap"],
      ["src/big.ts"],
    ]);

    // When sharding IS triggered by code files, generated files piggyback on sibling bins without spawning extra shards.
    const shardedCodePlusGen: DiffFile[] = [
      ...Array.from({ length: 15 }, (_, i) => ({
        path: `pkg-${i % 2}/mod-${i}.ts`,
        patch: makePatch(`export const c${i} = ${i};`),
      })),
      ...Array.from({ length: 10 }, (_, i) => ({
        path: `pkg-${i % 2}/mod-${i}.snap`,
        patch: makePatch("z".repeat(5_000)),
      })),
    ];
    const shards = partitionFilesIntoShards(shardedCodePlusGen, {
      config: resolveShardingConfig({ maxFiles: 8, maxDiffChars: 45_000 }),
    });
    expect(shards).toHaveLength(2);
    expect(shards.flatMap((s) => s.paths).sort()).toEqual(
      shardedCodePlusGen.map((f) => f.path).sort(),
    );

    // 400 snapshots in one directory under default maxShards=6 spreads overflow evenly
    // across shards instead of piling all merged bins into bin 0 (max 80, not 200).
    const fourHundredSnaps: DiffFile[] = Array.from(
      { length: 400 },
      (_, i) => ({
        path: `tests/__snapshots__/case-${String(i).padStart(3, "0")}.test.ts.snap`,
        patch: makePatch("s".repeat(200)),
      }),
    );
    const snapShards = partitionFilesIntoShards(fourHundredSnaps, {
      config: resolveShardingConfig(),
    });
    expect(snapShards).toHaveLength(6);
    const snapCounts = snapShards.map((s) => s.files.length);
    expect(snapCounts.reduce((a, b) => a + b, 0)).toBe(400);
    expect(Math.max(...snapCounts)).toBeLessThanOrEqual(80);
    expect(Math.min(...snapCounts)).toBeGreaterThanOrEqual(40);

    // Independent excluded-file cap (40) is NOT scaled up by higher maxFiles (e.g. 100):
    // 1 source file + 200 snapshots must still shard instead of staying in 1 oversized shard.
    const highMaxFilesCfg = resolveShardingConfig({ maxFiles: 100 });
    const oneCodePlus200Snaps: DiffFile[] = [
      { path: "src/app.ts", patch: makePatch("export const x = 1;") },
      ...fourHundredSnaps.slice(0, 200),
    ];
    expect(
      shouldShardReview(oneCodePlus200Snaps, highMaxFilesCfg).shouldShard,
    ).toBe(true);
    const highCapShards = partitionFilesIntoShards(oneCodePlus200Snaps, {
      config: highMaxFilesCfg,
    });
    expect(highCapShards.length).toBeGreaterThan(1);
    expect(
      Math.max(...highCapShards.map((s) => s.files.length)),
    ).toBeLessThanOrEqual(41);

    // With maxShards=2, a 20k code file + 70 snapshots in another dir merges the 30-snap
    // overflow bin with the code bin (within all budgets) rather than overloading to 70 snaps.
    const codePlus70Snaps: DiffFile[] = [
      { path: "src/app.ts", patch: makePatch("x".repeat(20_000)) },
      ...fourHundredSnaps.slice(0, 70),
    ];
    const balancedTwoShards = partitionFilesIntoShards(codePlus70Snaps, {
      config: resolveShardingConfig({ maxShards: 2 }),
    });
    expect(balancedTwoShards).toHaveLength(2);
    const snapCountsPerShard = balancedTwoShards.map(
      (s) => s.files.filter((f) => isShardExcludedDiffPath(f.path)).length,
    );
    expect(Math.max(...snapCountsPerShard)).toBeLessThanOrEqual(40);
  });

  it("reports measuredSource 'delta' on incremental pushes even when newly added files have git header overhead", () => {
    const cfg = resolveShardingConfig({ maxFiles: 10, maxDiffChars: 2_000 });
    const newFiles: DiffFile[] = [
      { path: "src/new-a.ts", patch: makePatch("export const a = 1;") },
      { path: "src/new-b.ts", patch: makePatch("export const b = 2;") },
    ];
    // Raw git diff includes diff --git / index / --- / +++ headers that exceed
    // `renderDiff(newFiles).length`, yet incremental delta measurement must still
    // report measuredSource: "delta" and bounded totalDiffChars.
    const rawDelta = [
      "diff --git a/src/new-a.ts b/src/new-a.ts",
      "new file mode 100644",
      "index 0000000000..1111111111",
      "--- /dev/null",
      "+++ b/src/new-a.ts",
      makePatch("export const a = 1;"),
      "diff --git a/src/new-b.ts b/src/new-b.ts",
      "new file mode 100644",
      "index 0000000000..2222222222",
      "--- /dev/null",
      "+++ b/src/new-b.ts",
      makePatch("export const b = 2;"),
      "",
    ].join("\n");
    const decision = shouldShardReview(newFiles, cfg, { deltaDiff: rawDelta });
    expect(decision.shouldShard).toBe(false);
    expect(decision.measuredSource).toBe("delta");
    expect(decision.totalDiffChars).toBeLessThan(200);
  });

  it("falls back to compareCommits delta patches when priorSha is absent from a shallow local checkout", async () => {
    const workdir = makeTempCheckout(["src/a.ts", "src/b.ts"]);
    try {
      const priorSha = "a".repeat(40);
      const headSha = "b".repeat(40);
      const bigPatchA = makePatch("a".repeat(3_000));
      const bigPatchB = makePatch("b".repeat(3_000));
      const tinyDeltaA = "@@ -1,1 +1,2 @@\n const base = 0;\n+const fixA = 1;";
      const tinyDeltaB = "@@ -1,1 +1,2 @@\n const base = 0;\n+const fixB = 2;";

      const restApi = {
        pulls: {
          get: vi.fn().mockResolvedValue({
            data: {
              title: "Shallow checkout incremental PR",
              body: "",
              head: { sha: headSha },
              base: { sha: "0".repeat(40) },
              state: "open",
              merged: false,
            },
          }),
          listFiles: vi.fn().mockResolvedValue({
            data: [
              { filename: "src/a.ts", status: "modified", patch: bigPatchA },
              { filename: "src/b.ts", status: "modified", patch: bigPatchB },
            ],
          }),
          listReviews: vi.fn().mockResolvedValue({ data: [] }),
          listReviewComments: vi.fn().mockResolvedValue({ data: [] }),
        },
        issues: {
          listComments: vi.fn().mockResolvedValue({
            data: [
              {
                id: 1,
                body: `Prior\n<!-- loupe:summary:code sha=${priorSha} -->`,
                user: { login: "bot" },
              },
            ],
          }),
        },
        repos: {
          getContent: vi.fn().mockRejectedValue({ status: 404 }),
          compareCommits: vi.fn().mockResolvedValue({
            data: {
              status: "ahead",
              files: [
                {
                  filename: "src/a.ts",
                  status: "modified",
                  changes: 1,
                  patch: tinyDeltaA,
                },
                {
                  filename: "src/b.ts",
                  status: "modified",
                  changes: 1,
                  patch: tinyDeltaB,
                },
              ],
            },
          }),
        },
        users: {
          getAuthenticated: vi.fn().mockResolvedValue({
            data: { login: "bot" },
          }),
        },
      };
      const octokit = {
        ...restApi,
        rest: restApi,
        paginate: vi.fn().mockImplementation(async (fn: unknown) => {
          if (fn === restApi.pulls.listFiles) {
            return [
              { filename: "src/a.ts", status: "modified", patch: bigPatchA },
              { filename: "src/b.ts", status: "modified", patch: bigPatchB },
            ];
          }
          if (fn === restApi.issues.listComments) {
            return [
              {
                id: 1,
                body: `Prior\n<!-- loupe:summary:code sha=${priorSha} -->`,
                user: { login: "bot" },
              },
            ];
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

      let harnessCalls = 0;
      const harness: Harness = {
        name: "fake-shallow",
        credentialKeys: [],
        available: () => Promise.resolve(true),
        review: async () => {
          harnessCalls += 1;
          return JSON.stringify({ summary: "ok", findings: [], concerns: [] });
        },
      };

      const produced = await produceReview({
        octokit,
        ref: { owner: "o", repo: "r", pull_number: 2 },
        harness,
        workdir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        verify: false,
        sharding: { maxFiles: 10, maxDiffChars: 1_500 },
        incremental: { patchIdSkip: "off" },
        logger,
      });

      // Without the compareCommits fallback, full base..head (>6k chars) would
      // exceed maxDiffChars (1,500) and explode into 2 shards.
      expect(harnessCalls).toBe(1);
      expect(produced.diagnostics.shardCount).toBeUndefined();
      expect(produced.diagnostics.incremental).toBe("delta");
    } finally {
      rmSync(workdir, { recursive: true, force: true });
    }
  });

  it("does not exclude *.gen.test.ts and still shards extreme generated-file counts above the per-shard cap", () => {
    expect(isShardExcludedDiffPath("src/foo.gen.test.ts")).toBe(false);
    expect(isShardExcludedDiffPath("src/foo.gen.spec.ts")).toBe(false);
    expect(isShardExcludedDiffPath("src/client.gen.ts")).toBe(true);
    expect(isShardExcludedDiffPath("src/types.gen.d.ts")).toBe(true);

    const cfg = resolveShardingConfig({ maxFiles: 12, maxDiffChars: 45_000 });
    const extremeSnapshots: DiffFile[] = [
      { path: "src/app.ts", patch: makePatch("export const app = 1;") },
      ...Array.from({ length: 50 }, (_, i) => ({
        path: `src/__snapshots__/snap-${i}.snap`,
        patch: makePatch(`snap ${i}`),
      })),
    ];
    expect(shouldShardReview(extremeSnapshots, cfg).shouldShard).toBe(true);
    const shards = partitionFilesIntoShards(extremeSnapshots, { config: cfg });
    expect(shards.length).toBeGreaterThan(1);
    expect(shards.flatMap((s) => s.paths).sort()).toEqual(
      extremeSnapshots.map((f) => f.path).sort(),
    );
  });

  it("omits compareDeltaDiff on modified renames with missing patches and on diverged comparisons", async () => {
    const baseOctokit = (resp: Record<string, unknown>) =>
      ({
        repos: {
          compareCommits: vi.fn().mockResolvedValue({ data: resp }),
        },
      }) as unknown as ReviewRequest["octokit"];

    // Renamed file with nonzero changes and omitted patch must bail out (never under-measure).
    const modifiedRename = await changedFilesBetweenDetailed(
      baseOctokit({
        status: "ahead",
        files: [
          {
            filename: "src/small.ts",
            status: "modified",
            changes: 1,
            patch: "@@ -1 +1 @@\n-a\n+b",
          },
          {
            filename: "src/big-renamed.ts",
            status: "renamed",
            changes: 100_000,
          },
        ],
      }),
      { owner: "o", repo: "r", pull_number: 1 },
      "a".repeat(40),
      "b".repeat(40),
    );
    expect(modifiedRename.paths.has("src/big-renamed.ts")).toBe(true);
    expect(modifiedRename.compareDeltaDiff).toBeUndefined();

    // Pure rename with 0 changes is safe.
    const pureRename = await changedFilesBetweenDetailed(
      baseOctokit({
        status: "ahead",
        files: [
          {
            filename: "src/small.ts",
            status: "modified",
            changes: 1,
            patch: "@@ -1 +1 @@\n-a\n+b",
          },
          { filename: "src/moved.ts", status: "renamed", changes: 0 },
        ],
      }),
      { owner: "o", repo: "r", pull_number: 1 },
      "a".repeat(40),
      "b".repeat(40),
    );
    expect(pureRename.compareDeltaDiff).toContain("src/small.ts");

    // Patchless `status: "modified", changes: 0` (e.g. binary-to-text) must bail out so
    // callers fall back to full rendered diff sizing instead of skipping that file.
    const patchlessZeroChangeMod = await changedFilesBetweenDetailed(
      baseOctokit({
        status: "ahead",
        files: [
          {
            filename: "src/binary-to-text.ts",
            status: "modified",
            changes: 0,
          },
          {
            filename: "src/small.ts",
            status: "modified",
            changes: 1,
            patch: "@@ -1 +1 @@\n-a\n+b",
          },
        ],
      }),
      { owner: "o", repo: "r", pull_number: 1 },
      "a".repeat(40),
      "b".repeat(40),
    );
    expect(patchlessZeroChangeMod.compareDeltaDiff).toBeUndefined();

    // Diverged (rebased/force-pushed) comparison must not trust three-dot file
    // lists or patches without a local git checkout for exact two-tree diffing.
    await expect(
      changedFilesBetweenDetailed(
        baseOctokit({
          status: "diverged",
          files: [
            {
              filename: "src/small.ts",
              status: "modified",
              changes: 1,
              patch: "@@ -1 +1 @@\n-a\n+b",
            },
          ],
        }),
        { owner: "o", repo: "r", pull_number: 1 },
        "a".repeat(40),
        "b".repeat(40),
      ),
    ).rejects.toThrow(/non-linear|diverged/i);
  });

  it("fails safe to full diff sharding when a reviewable focus file delta contains NUL bytes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "loupe-nul-delta-shard-"));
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
    try {
      git(["init", "-b", "main"]);
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "src/big.ts"), "export const big = 0;\n");
      writeFileSync(join(dir, "src/tiny.ts"), "export const tiny = 0;\n");
      git(["add", "."]);
      git(["commit", "-m", "base"]);
      const baseSha = git(["rev-parse", "HEAD"]);

      // Commit 1 (priorSha): src/big.ts contains a NUL byte while forced as text diff in gitattributes.
      writeFileSync(join(dir, ".gitattributes"), "src/big.ts diff\n");
      writeFileSync(
        join(dir, "src/big.ts"),
        Buffer.from("export const big = 'a\0b';\n"),
      );
      git(["add", "."]);
      git(["commit", "-m", "prior"]);
      const priorSha = git(["rev-parse", "HEAD"]);

      // Commit 2 (headSha): replaces src/big.ts with a large clean text file + tiny edit to src/tiny.ts.
      const bigBody = Array.from(
        { length: 200 },
        (_, i) => `export const line${i} = "${"x".repeat(40)}";`,
      ).join("\n");
      writeFileSync(join(dir, "src/big.ts"), `${bigBody}\n`);
      writeFileSync(join(dir, "src/tiny.ts"), "export const tiny = 1;\n");
      git(["add", "."]);
      git(["commit", "-m", "head"]);
      const headSha = git(["rev-parse", "HEAD"]);

      const bigPatch = git([
        "diff",
        "-U3",
        `${baseSha}..${headSha}`,
        "--",
        "src/big.ts",
      ]);
      const tinyPatch = git([
        "diff",
        "-U3",
        `${baseSha}..${headSha}`,
        "--",
        "src/tiny.ts",
      ]);
      const stripHeader = (raw: string) => {
        const idx = raw.indexOf("@@ ");
        return idx >= 0 ? raw.slice(idx) : "";
      };

      const restApi = {
        pulls: {
          get: vi.fn().mockResolvedValue({
            data: {
              title: "NUL replace PR",
              body: "",
              head: { sha: headSha },
              base: { sha: baseSha },
              state: "open",
              merged: false,
            },
          }),
          listFiles: vi.fn().mockResolvedValue({
            data: [
              {
                filename: "src/big.ts",
                status: "modified",
                patch: stripHeader(bigPatch),
              },
              {
                filename: "src/tiny.ts",
                status: "modified",
                patch: stripHeader(tinyPatch),
              },
            ],
          }),
          listReviews: vi.fn().mockResolvedValue({ data: [] }),
          listReviewComments: vi.fn().mockResolvedValue({ data: [] }),
        },
        issues: {
          listComments: vi.fn().mockResolvedValue({
            data: [
              {
                id: 1,
                user: { login: "bot" },
                body: `## 🔍 Loupe · code\n\n<!-- loupe:summary:code sha=${priorSha} -->`,
              },
            ],
          }),
        },
        repos: {
          getContent: vi.fn().mockRejectedValue({ status: 404 }),
          compareCommits: vi.fn().mockResolvedValue({
            data: {
              status: "ahead",
              merge_base_commit: { sha: priorSha },
              files: [
                { filename: "src/big.ts", status: "modified", changes: 200 },
                {
                  filename: "src/tiny.ts",
                  status: "modified",
                  changes: 1,
                  patch: "@@ -1 +1 @@\n-0\n+1",
                },
              ],
            },
          }),
        },
        users: {
          getAuthenticated: vi
            .fn()
            .mockResolvedValue({ data: { login: "bot" } }),
        },
      };
      const octokit = {
        ...restApi,
        rest: restApi,
        paginate: vi.fn().mockImplementation(async (fn: unknown) => {
          if (fn === restApi.pulls.listFiles) {
            return (await restApi.pulls.listFiles()).data;
          }
          if (fn === restApi.issues.listComments) {
            return (await restApi.issues.listComments()).data;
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

      const logger = {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        child: vi.fn(),
      };
      logger.child.mockReturnValue(logger);

      const produced = await produceReview({
        octokit,
        ref: { owner: "o", repo: "r", pull_number: 99 },
        harness: {
          name: "fake-nul-shard",
          credentialKeys: [],
          available: async () => true,
          review: async () =>
            JSON.stringify({ summary: "ok", findings: [], concerns: [] }),
        },
        workdir: dir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        model: "openai/gpt-6.2-sol",
        agentic: true,
        inlineDiffMaxChars: 0,
        verify: false,
        hotspots: false,
        sharding: { maxFiles: 10, maxDiffChars: 2_000, maxShards: 4 },
        logger,
      });

      // Because src/big.ts's priorSha..headSha delta contained NUL bytes, delta sizing
      // fails safe to full rendered diff sizing and shards src/big.ts away from src/tiny.ts.
      expect(produced.diagnostics.shardCount).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("retains sharding when >maxFiles same-directory snapshots would push rendered focus diff over the inline budget while source diff fits inline", () => {
    const cfg = resolveShardingConfig();
    const snapshotsPlusSource: DiffFile[] = [
      ...Array.from({ length: 13 }, (_, i) => ({
        path: `src/comp-${String(i).padStart(2, "0")}.test.tsx.snap`,
        patch: makePatch("s".repeat(4_500)),
      })),
      { path: "src/app.ts", patch: makePatch("a".repeat(4_000)) },
      { path: "src/util.ts", patch: makePatch("b".repeat(4_000)) },
    ];

    // Total rendered diff (~67 KB) exceeds DEFAULT_INLINE_DIFF_MAX_CHARS (60 KB),
    // while the 2 source files (~8 KB) fit inline, so the maxFiles exemption retains
    // the split and isolates the source shard so both shards stay inlineable.
    const decision = shouldShardReview(snapshotsPlusSource, cfg);
    expect(decision.shouldShard).toBe(true);

    const shards = partitionFilesIntoShards(snapshotsPlusSource, {
      config: cfg,
    });
    expect(shards).toHaveLength(2);
    const sourceShard = shards.find((s) => s.paths.includes("src/app.ts"));
    const snapShard = shards.find((s) =>
      s.paths.includes("src/comp-00.test.tsx.snap"),
    );
    expect(sourceShard?.paths).toEqual(["src/app.ts", "src/util.ts"]);
    expect(sourceShard?.diffChars).toBeLessThanOrEqual(
      DEFAULT_INLINE_DIFF_MAX_CHARS,
    );
    expect(snapShard?.files).toHaveLength(13);
    expect(snapShard?.diffChars).toBeLessThanOrEqual(
      DEFAULT_INLINE_DIFF_MAX_CHARS,
    );
    expect(
      willInlineAgenticDiff({
        files: snapshotsPlusSource,
        diffPath: "/tmp/pr.diff",
        focusPaths: sourceShard?.paths,
      }).inlined,
    ).toBe(true);

    // Contrast: 13 small snapshots + 2 source files fitting well under the 60 KB
    // inline budget still stay unsharded under the maxFiles artifact exemption.
    const smallSnapshotsPlusSource: DiffFile[] = [
      ...Array.from({ length: 13 }, (_, i) => ({
        path: `src/comp-${String(i).padStart(2, "0")}.test.tsx.snap`,
        patch: makePatch(`snapshot ${i}`),
      })),
      { path: "src/app.ts", patch: makePatch("export const a = 1;") },
      { path: "src/util.ts", patch: makePatch("export const b = 2;") },
    ];
    expect(shouldShardReview(smallSnapshotsPlusSource, cfg).shouldShard).toBe(
      false,
    );

    // Incremental delta where snapshot delta consumes the 20 KB delta budget:
    // 42 KB cumulative source diff (1 KB source delta) + 12 snapshots (10 KB total,
    // 20 KB snapshot delta) still splits so the source shard stays inlineable using
    // its source-filtered delta budget (42 KB + 1 KB <= 60 KB).
    const sourcePlusTwelveSnaps: DiffFile[] = [
      { path: "src/core.ts", patch: makePatch("x".repeat(42_000)) },
      ...Array.from({ length: 12 }, (_, i) => ({
        path: `src/view-${String(i).padStart(2, "0")}.test.tsx.snap`,
        patch: makePatch("s".repeat(800)),
      })),
    ];
    const incrementalDelta = [
      "diff --git a/src/core.ts b/src/core.ts",
      "--- a/src/core.ts",
      "+++ b/src/core.ts",
      "@@ -1 +1,2 @@",
      `+${"e".repeat(1_000)}`,
      "diff --git a/src/view-00.test.tsx.snap b/src/view-00.test.tsx.snap",
      "--- a/src/view-00.test.tsx.snap",
      "+++ b/src/view-00.test.tsx.snap",
      "@@ -1 +1,2 @@",
      `+${"d".repeat(20_000)}`,
      "",
    ].join("\n");
    expect(
      shouldShardReview(sourcePlusTwelveSnaps, cfg, {
        deltaDiff: incrementalDelta,
      }).shouldShard,
    ).toBe(true);
    const deltaSplitShards = partitionFilesIntoShards(sourcePlusTwelveSnaps, {
      config: cfg,
      deltaDiff: incrementalDelta,
    });
    expect(deltaSplitShards).toHaveLength(2);
    const isolatedSourceShard = deltaSplitShards.find((s) =>
      s.paths.includes("src/core.ts"),
    );
    expect(isolatedSourceShard?.paths).toEqual(["src/core.ts"]);
    expect(
      willInlineAgenticDiff({
        files: sourcePlusTwelveSnaps,
        diffPath: "/tmp/pr.diff",
        focusPaths: isolatedSourceShard?.paths,
        deltaDiff: filterDiffSectionsForPaths(
          incrementalDelta,
          new Set(isolatedSourceShard?.paths ?? []),
        ),
      }).inlined,
    ).toBe(true);

    // Per-shard delta budgeting: 30 KB source (18 KB source delta) + 12 snapshots
    // totaling 42 KB (2 KB snapshot delta) splits into exactly 2 shards (1 source,
    // 1 snapshot) because the snapshot shard pays only its own 2 KB delta (42 + 2 <= 60 KB),
    // not the unrelated 18 KB source delta.
    const perShardDeltaFiles: DiffFile[] = [
      { path: "src/engine.ts", patch: makePatch("x".repeat(30_000)) },
      ...Array.from({ length: 12 }, (_, i) => ({
        path: `src/snap-${String(i).padStart(2, "0")}.test.tsx.snap`,
        patch: makePatch("s".repeat(3_400)),
      })),
    ];
    const perShardDelta = [
      "diff --git a/src/engine.ts b/src/engine.ts",
      "--- a/src/engine.ts",
      "+++ b/src/engine.ts",
      "@@ -1 +1,2 @@",
      `+${"e".repeat(18_000)}`,
      "diff --git a/src/snap-00.test.tsx.snap b/src/snap-00.test.tsx.snap",
      "--- a/src/snap-00.test.tsx.snap",
      "+++ b/src/snap-00.test.tsx.snap",
      "@@ -1 +1,2 @@",
      `+${"d".repeat(2_000)}`,
      "",
    ].join("\n");
    expect(
      shouldShardReview(perShardDeltaFiles, cfg, {
        deltaDiff: perShardDelta,
      }).shouldShard,
    ).toBe(true);
    const perShardPartition = partitionFilesIntoShards(perShardDeltaFiles, {
      config: cfg,
      deltaDiff: perShardDelta,
    });
    expect(perShardPartition).toHaveLength(2);
    for (const shard of perShardPartition) {
      expect(
        willInlineAgenticDiff({
          files: perShardDeltaFiles,
          diffPath: "/tmp/pr.diff",
          focusPaths: shard.paths,
          deltaDiff: filterDiffSectionsForPaths(
            perShardDelta,
            new Set(shard.paths),
          ),
        }).inlined,
      ).toBe(true);
    }

    // Exhausted remaining inline budget (`compInlineLimit === 0` when artifact deltas
    // collectively consume the full inlineDiffMaxChars) still splits artifact groups
    // during component splitting and bin packing when smaller groups fit inline.
    const exhaustedBudgetFiles: DiffFile[] = [
      { path: "src/app.ts", patch: makePatch("a".repeat(2_000)) },
      ...Array.from({ length: 12 }, (_, i) => ({
        path: `src/snap-${String(i).padStart(2, "0")}.test.tsx.snap`,
        patch: makePatch("s".repeat(1_000)),
      })),
    ];
    const exhaustedDelta = [
      "diff --git a/src/app.ts b/src/app.ts",
      "--- a/src/app.ts",
      "+++ a/src/app.ts",
      "@@ -1 +1,2 @@",
      `+${"a".repeat(1_000)}`,
      "diff --git a/src/snap-00.test.tsx.snap b/src/snap-00.test.tsx.snap",
      "--- a/src/snap-00.test.tsx.snap",
      "+++ a/src/snap-00.test.tsx.snap",
      "@@ -1 +1,2 @@",
      `+${"d".repeat(6_000)}`,
      "diff --git a/src/snap-06.test.tsx.snap b/src/snap-06.test.tsx.snap",
      "--- a/src/snap-06.test.tsx.snap",
      "+++ a/src/snap-06.test.tsx.snap",
      "@@ -1 +1,2 @@",
      `+${"d".repeat(6_000)}`,
      "",
    ].join("\n");
    const exhaustedShards = partitionFilesIntoShards(exhaustedBudgetFiles, {
      config: resolveShardingConfig({ maxFiles: 12, maxShards: 4 }),
      deltaDiff: exhaustedDelta,
      inlineDiffMaxChars: 10_000,
    });
    expect(exhaustedShards.length).toBeGreaterThanOrEqual(3);
    for (const shard of exhaustedShards) {
      expect(
        willInlineAgenticDiff({
          files: exhaustedBudgetFiles,
          diffPath: "/tmp/pr.diff",
          focusPaths: shard.paths,
          deltaDiff: filterDiffSectionsForPaths(
            exhaustedDelta,
            new Set(shard.paths),
          ),
          inlineDiffMaxChars: 10_000,
        }).inlined,
      ).toBe(true);
    }
  });
});

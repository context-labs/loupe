import { createHash } from "node:crypto";
import { basename, dirname } from "node:path";

import type { CallSite, ChangedExport } from "./callsites";
import { renderDiff, type DiffFile } from "./diff";

/** Default maximum number of focus files per shard before splitting a large review. */
export const DEFAULT_SHARD_MAX_FILES = 12;

/** Default maximum rendered unified diff size (chars) per shard before splitting. */
export const DEFAULT_SHARD_MAX_DIFF_CHARS = 45_000;

/** Default hard cap on shards per reviewer leg so giant PRs stay cost- and latency-bounded. */
export const DEFAULT_SHARD_MAX_SHARDS = 6;

/** Default maximum concurrent shard calls per provider/harness limiter. */
export const DEFAULT_SHARD_CONCURRENCY = 3;

export type ShardingOptions = {
  readonly maxFiles?: number;
  readonly maxDiffChars?: number;
  readonly maxShards?: number;
  readonly concurrency?: number;
};

/** `false` disables automatic sharding; an object overrides individual thresholds. */
export type ShardingConfig = false | ShardingOptions;

export type ResolvedShardingConfig = {
  readonly enabled: boolean;
  readonly maxFiles: number;
  readonly maxDiffChars: number;
  readonly maxShards: number;
  readonly concurrency: number;
};

export type ReviewShard = {
  /** Content-addressed short hash of sorted shard file paths (stable cache key suffix). */
  readonly id: string;
  /** 1-based shard index in deterministic shard order. */
  readonly index: number;
  /** Total shard count for this partition. */
  readonly total: number;
  readonly files: readonly DiffFile[];
  readonly paths: readonly string[];
  readonly diffChars: number;
};

export type ConcurrencyLimiter = <T>(fn: () => Promise<T>) => Promise<T>;

export function resolveShardingConfig(
  config?: ShardingConfig,
): ResolvedShardingConfig {
  if (config === false) {
    return {
      enabled: false,
      maxFiles: DEFAULT_SHARD_MAX_FILES,
      maxDiffChars: DEFAULT_SHARD_MAX_DIFF_CHARS,
      maxShards: DEFAULT_SHARD_MAX_SHARDS,
      concurrency: DEFAULT_SHARD_CONCURRENCY,
    };
  }
  const positiveInt = (v: number | undefined, fallback: number): number =>
    v !== undefined && Number.isInteger(v) && v > 0 ? v : fallback;
  return {
    enabled: true,
    maxFiles: positiveInt(config?.maxFiles, DEFAULT_SHARD_MAX_FILES),
    maxDiffChars: positiveInt(
      config?.maxDiffChars,
      DEFAULT_SHARD_MAX_DIFF_CHARS,
    ),
    maxShards: positiveInt(config?.maxShards, DEFAULT_SHARD_MAX_SHARDS),
    concurrency: positiveInt(config?.concurrency, DEFAULT_SHARD_CONCURRENCY),
  };
}

/**
 * Decide whether `focusFiles` should be partitioned into focused shards.
 * Uses the exact same {@link renderDiff} measurement that prompt inlining uses
 * so trigger and inline-diff thresholds never disagree.
 */
export function shouldShardReview(
  focusFiles: readonly DiffFile[],
  config: ResolvedShardingConfig,
): { readonly shouldShard: boolean; readonly totalDiffChars: number } {
  if (!config.enabled || focusFiles.length <= 1) {
    return { shouldShard: false, totalDiffChars: 0 };
  }
  const totalDiffChars = renderDiff(focusFiles).length;
  const shouldShard =
    focusFiles.length > config.maxFiles || totalDiffChars > config.maxDiffChars;
  return { shouldShard, totalDiffChars };
}

class UnionFind {
  private readonly parent: number[];

  constructor(size: number) {
    this.parent = Array.from({ length: size }, (_, i) => i);
  }

  find(x: number): number {
    let root = x;
    while (this.parent[root] !== root) {
      root = this.parent[root] ?? root;
    }
    let cur = x;
    while (cur !== root) {
      const next = this.parent[cur] ?? root;
      this.parent[cur] = root;
      cur = next;
    }
    return root;
  }

  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) return;
    if (ra < rb) this.parent[rb] = ra;
    else this.parent[ra] = rb;
  }
}

const TEST_STEM_SUFFIX_RE =
  /(?:\.vitest)?(?:\.(?:test|spec)|[_-](?:test|spec))$/i;

function normalizedFileStem(filePath: string): {
  readonly stem: string;
  readonly isTest: boolean;
  readonly anchorDir: string;
} {
  const base = basename(filePath);
  const dotIdx = base.indexOf(".");
  const withoutExt = dotIdx > 0 ? base.slice(0, dotIdx) : base;
  // Also handle multi-dot test suffixes like `foo.vitest.test.ts` or `foo.test.tsx`.
  const noCodeExt = base.replace(/\.[a-zA-Z0-9]+$/, "");
  const isTest = TEST_STEM_SUFFIX_RE.test(noCodeExt);
  const stem = isTest
    ? noCodeExt.replace(TEST_STEM_SUFFIX_RE, "").toLowerCase()
    : withoutExt.toLowerCase();
  const dir = dirname(filePath);
  // Strip trailing test/src folder segment so `pkg/src/foo.ts` and
  // `pkg/tests/foo.test.ts` or `feature/Foo.tsx` and `feature/tests/foo.test.ts`
  // share the same anchor directory.
  const segments = dir === "." ? [] : dir.split("/");
  const last = segments[segments.length - 1]?.toLowerCase();
  const anchorSegments =
    last === "src" ||
    last === "test" ||
    last === "tests" ||
    last === "__tests__"
      ? segments.slice(0, -1)
      : segments;
  return {
    stem,
    isTest,
    anchorDir: anchorSegments.join("/"),
  };
}

function commonPrefixDepth(a: string, b: string): number {
  const pa = a.split("/");
  const pb = b.split("/");
  let depth = 0;
  const limit = Math.min(pa.length, pb.length);
  for (let i = 0; i < limit; i++) {
    if (pa[i] !== pb[i]) break;
    depth += 1;
  }
  return depth;
}

function fileDiffChars(file: DiffFile): number {
  return renderDiff([file]).length;
}

export function shardContentId(paths: readonly string[]): string {
  const sorted = [...paths].sort();
  return createHash("sha256")
    .update(sorted.join("\0"))
    .digest("hex")
    .slice(0, 12);
}

type FileCluster = {
  readonly files: DiffFile[];
  diffChars: number;
  readonly primaryDir: string;
};

/**
 * Partition `focusFiles` into deterministic, feature-coherent shards.
 *
 * Grouping priority:
 * 1. Union-find coupling on cross-file changed-export -> call-site edges
 *    within `focusFiles` and test-to-source stem matches in the same feature.
 * 2. Sibling files sharing the same parent directory.
 * 3. Oversized clusters (> maxFiles or > maxDiffChars with >1 file) split
 *    deterministically by path order.
 * 4. First-Fit Decreasing bin-packing respecting `maxFiles` and `maxDiffChars`.
 * 5. Hard cap at `maxShards` by merging the lightest shards (preferring shared
 *    directory prefix) so every file appears in exactly one shard.
 */
export function partitionFilesIntoShards(
  focusFiles: readonly DiffFile[],
  opts: {
    readonly config: ResolvedShardingConfig;
    readonly changedExports?: readonly ChangedExport[];
    readonly callSites?: ReadonlyMap<string, readonly CallSite[]>;
  },
): readonly ReviewShard[] {
  if (focusFiles.length === 0) return [];
  const sortedFiles = [...focusFiles].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
  const { config } = opts;

  if (!config.enabled || sortedFiles.length <= 1 || config.maxShards <= 1) {
    const paths = sortedFiles.map((f) => f.path);
    return [
      {
        id: shardContentId(paths),
        index: 1,
        total: 1,
        files: sortedFiles,
        paths,
        diffChars: renderDiff(sortedFiles).length,
      },
    ];
  }

  const indexByPath = new Map<string, number>();
  const charsByIndex: number[] = [];
  sortedFiles.forEach((f, i) => {
    indexByPath.set(f.path, i);
    charsByIndex.push(fileDiffChars(f));
  });

  const uf = new UnionFind(sortedFiles.length);

  // 1a. Union files linked by changed-export -> call-site edges within focusFiles.
  if (opts.changedExports && opts.callSites) {
    for (const exp of opts.changedExports) {
      const exporterIdx = indexByPath.get(exp.file);
      if (exporterIdx === undefined) continue;
      const keyed = `${exp.file}\0${exp.name}`;
      const sites =
        opts.callSites.get(keyed) ?? opts.callSites.get(exp.name) ?? [];
      for (const site of sites) {
        const callerIdx = indexByPath.get(site.path);
        if (callerIdx !== undefined && callerIdx !== exporterIdx) {
          uf.union(exporterIdx, callerIdx);
        }
      }
    }
  }

  // 1b. Union test files with their matching source file in the same feature anchor dir.
  const sourcesByKey = new Map<string, number[]>();
  const testsByKey = new Map<string, number[]>();
  sortedFiles.forEach((f, i) => {
    const info = normalizedFileStem(f.path);
    if (!info.stem) return;
    const key = `${info.anchorDir}\0${info.stem}`;
    const bucket = info.isTest ? testsByKey : sourcesByKey;
    const list = bucket.get(key);
    if (list) list.push(i);
    else bucket.set(key, [i]);
  });
  for (const [key, testIndices] of testsByKey) {
    const srcIndices = sourcesByKey.get(key);
    if (!srcIndices || srcIndices.length === 0) continue;
    const anchorSrc = srcIndices[0];
    if (anchorSrc === undefined) continue;
    for (const tIdx of testIndices) {
      uf.union(anchorSrc, tIdx);
    }
  }

  // 2. Group remaining files sharing the same parent directory when combined size fits.
  const byDir = new Map<string, number[]>();
  sortedFiles.forEach((f, i) => {
    const dir = dirname(f.path);
    const list = byDir.get(dir);
    if (list) list.push(i);
    else byDir.set(dir, [i]);
  });
  for (const indices of byDir.values()) {
    if (indices.length <= 1) continue;
    const first = indices[0];
    if (first === undefined) continue;
    for (let k = 1; k < indices.length; k++) {
      const next = indices[k];
      if (next !== undefined) uf.union(first, next);
    }
  }

  // Materialize connected components.
  const compMap = new Map<number, number[]>();
  for (let i = 0; i < sortedFiles.length; i++) {
    const root = uf.find(i);
    const list = compMap.get(root);
    if (list) list.push(i);
    else compMap.set(root, [i]);
  }

  // 3. Split any single component that exceeds maxFiles or maxDiffChars (when >1 file).
  const chunks: FileCluster[] = [];
  for (const memberIndices of compMap.values()) {
    memberIndices.sort((a, b) => a - b);
    const totalChars = memberIndices.reduce(
      (sum, idx) => sum + (charsByIndex[idx] ?? 0),
      0,
    );
    if (
      memberIndices.length <= 1 ||
      (memberIndices.length <= config.maxFiles &&
        totalChars <= config.maxDiffChars)
    ) {
      const files = memberIndices
        .map((idx) => sortedFiles[idx])
        .filter((f): f is DiffFile => f !== undefined);
      const firstPath = files[0]?.path ?? "";
      chunks.push({
        files,
        diffChars: totalChars,
        primaryDir: dirname(firstPath),
      });
      continue;
    }

    let curFiles: DiffFile[] = [];
    let curChars = 0;
    for (const idx of memberIndices) {
      const f = sortedFiles[idx];
      if (!f) continue;
      const fChars = charsByIndex[idx] ?? 0;
      const wouldExceed =
        curFiles.length > 0 &&
        (curFiles.length + 1 > config.maxFiles ||
          curChars + fChars > config.maxDiffChars);
      if (wouldExceed) {
        chunks.push({
          files: curFiles,
          diffChars: curChars,
          primaryDir: dirname(curFiles[0]?.path ?? ""),
        });
        curFiles = [];
        curChars = 0;
      }
      curFiles.push(f);
      curChars += fChars;
    }
    if (curFiles.length > 0) {
      chunks.push({
        files: curFiles,
        diffChars: curChars,
        primaryDir: dirname(curFiles[0]?.path ?? ""),
      });
    }
  }

  // 4. First-Fit Decreasing bin-packing preferring shared directory prefix.
  chunks.sort((a, b) => {
    if (b.diffChars !== a.diffChars) return b.diffChars - a.diffChars;
    const ap = a.files[0]?.path ?? "";
    const bp = b.files[0]?.path ?? "";
    return ap < bp ? -1 : ap > bp ? 1 : 0;
  });

  const bins: FileCluster[] = [];
  for (const chunk of chunks) {
    let bestBinIdx = -1;
    let bestPrefix = -1;
    let bestRemaining = Number.POSITIVE_INFINITY;

    for (let i = 0; i < bins.length; i++) {
      const bin = bins[i];
      if (!bin) continue;
      if (bin.files.length + chunk.files.length > config.maxFiles) continue;
      if (bin.diffChars + chunk.diffChars > config.maxDiffChars) continue;
      const prefixDepth = commonPrefixDepth(bin.primaryDir, chunk.primaryDir);
      const remaining = config.maxDiffChars - (bin.diffChars + chunk.diffChars);
      if (
        prefixDepth > bestPrefix ||
        (prefixDepth === bestPrefix && remaining < bestRemaining)
      ) {
        bestBinIdx = i;
        bestPrefix = prefixDepth;
        bestRemaining = remaining;
      }
    }

    if (bestBinIdx >= 0) {
      const target = bins[bestBinIdx];
      if (target) {
        target.files.push(...chunk.files);
        target.diffChars += chunk.diffChars;
      }
    } else {
      bins.push({
        files: [...chunk.files],
        diffChars: chunk.diffChars,
        primaryDir: chunk.primaryDir,
      });
    }
  }

  // 5. Enforce maxShards cap by merging the lightest bin into its closest/lightest partner.
  while (bins.length > config.maxShards) {
    // Pick the lightest bin (tie-break by fewest files, then path).
    let smallestIdx = 0;
    for (let i = 1; i < bins.length; i++) {
      const cur = bins[i];
      const best = bins[smallestIdx];
      if (!cur || !best) continue;
      if (
        cur.diffChars < best.diffChars ||
        (cur.diffChars === best.diffChars &&
          cur.files.length < best.files.length)
      ) {
        smallestIdx = i;
      }
    }
    const [smallest] = bins.splice(smallestIdx, 1);
    if (!smallest) break;

    let partnerIdx = 0;
    let bestScore = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < bins.length; i++) {
      const candidate = bins[i];
      if (!candidate) continue;
      const prefix = commonPrefixDepth(
        candidate.primaryDir,
        smallest.primaryDir,
      );
      // Prefer lighter target bins first, breaking ties by shared directory prefix.
      const score = -candidate.diffChars + prefix * 2_000;
      if (score > bestScore) {
        bestScore = score;
        partnerIdx = i;
      }
    }
    const partner = bins[partnerIdx];
    if (partner) {
      partner.files.push(...smallest.files);
      partner.diffChars += smallest.diffChars;
    }
  }

  // 6. Sort files inside each bin and order bins deterministically by first path.
  const finalized = bins
    .map((bin) => {
      const files = [...bin.files].sort((a, b) =>
        a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
      );
      const paths = files.map((f) => f.path);
      return {
        id: shardContentId(paths),
        files,
        paths,
        diffChars: renderDiff(files).length,
      };
    })
    .sort((a, b) => {
      const ap = a.paths[0] ?? "";
      const bp = b.paths[0] ?? "";
      return ap < bp ? -1 : ap > bp ? 1 : 0;
    });

  const total = finalized.length;
  return finalized.map((shard, i) => ({
    ...shard,
    index: i + 1,
    total,
  }));
}

/**
 * Simple FIFO bounded-concurrency semaphore shared across shards and legs so
 * parallel reviews never stampede a single model provider.
 */
export function createConcurrencyLimiter(limit: number): ConcurrencyLimiter {
  const cap = Math.max(1, Math.floor(limit));
  let active = 0;
  const queue: Array<() => void> = [];

  const acquire = (): Promise<void> => {
    if (active < cap) {
      active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      queue.push(() => {
        active += 1;
        resolve();
      });
    });
  };

  const release = (): void => {
    active = Math.max(0, active - 1);
    const next = queue.shift();
    if (next) next();
  };

  return async <T>(fn: () => Promise<T>): Promise<T> => {
    await acquire();
    try {
      return await fn();
    } finally {
      release();
    }
  };
}

/**
 * Render a compact summary of changed exports defined in OTHER shards of the PR
 * so each shard has cross-shard signature visibility without spending turns
 * reading unrelated diff sections.
 */
export function formatOtherShardExports(
  shardPaths: ReadonlySet<string>,
  changedExports?: readonly ChangedExport[],
  maxItems = 40,
): string {
  if (!changedExports || changedExports.length === 0) return "";
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const exp of changedExports) {
    if (shardPaths.has(exp.file)) continue;
    const key = `${exp.file}\0${exp.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push(`- \`${exp.name}\` (${exp.file})`);
    if (lines.length >= maxItems) break;
  }
  return lines.join("\n");
}

function firstSentence(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  const match = clean.match(/^(.+?[.!?])(?:\s|$)/);
  if (match?.[1] && match[1].length <= 140) return match[1];
  return clean.length <= 140 ? clean : `${clean.slice(0, 137).trimEnd()}...`;
}

/**
 * Combine per-shard summaries from one leg into a concise PR-wide leg summary.
 * Keeps sentence 1 <= 120 chars for the overview table and lists notable shard
 * summaries as short bullets without pretending shard 1 represents the whole PR.
 */
export function mergeLegShardSummaries(
  shards: readonly {
    readonly shardIndex: number;
    readonly shardTotal: number;
    readonly summary: string;
    readonly findingCount: number;
    readonly concernCount: number;
  }[],
): string {
  if (shards.length === 0) return "";
  if (shards.length === 1) return shards[0]?.summary ?? "";

  const withIssues = shards.filter(
    (s) => s.findingCount > 0 || s.concernCount > 0,
  );
  const totalFindings = shards.reduce((sum, s) => sum + s.findingCount, 0);
  const totalConcerns = shards.reduce((sum, s) => sum + s.concernCount, 0);

  if (withIssues.length === 0) {
    const lead = firstSentence(shards[0]?.summary ?? "");
    return lead
      ? `Reviewed across ${shards.length} shards with no issues found. ${lead}`
      : `Reviewed across ${shards.length} shards with no issues found.`;
  }

  if (withIssues.length === 1 && withIssues[0]?.summary.trim()) {
    return withIssues[0].summary.trim();
  }

  const issueBits: string[] = [];
  if (totalFindings > 0) {
    issueBits.push(`${totalFindings} finding${totalFindings === 1 ? "" : "s"}`);
  }
  if (totalConcerns > 0) {
    issueBits.push(`${totalConcerns} concern${totalConcerns === 1 ? "" : "s"}`);
  }
  const headline = `Found ${issueBits.join(" and ")} across ${withIssues.length} of ${shards.length} review shards.`;
  const bullets: string[] = [];
  for (const s of withIssues.slice(0, 5)) {
    const takeaway = firstSentence(s.summary);
    if (!takeaway) continue;
    bullets.push(`- **Shard ${s.shardIndex}/${s.shardTotal}:** ${takeaway}`);
  }
  return bullets.length > 0 ? `${headline}\n\n${bullets.join("\n")}` : headline;
}

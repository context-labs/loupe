import { createHash } from "node:crypto";
import { basename, dirname } from "node:path";

import type { CallSite, ChangedExport } from "./callsites";
import { renderDiff, type DiffFile } from "./diff";
import { DEFAULT_INLINE_DIFF_MAX_CHARS, DELTA_DIFF_MAX_CHARS } from "./prompt";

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
 * Maximum excluded lockfiles/generated artifacts packed into a single shard
 * before sharding still splits them so an extreme PR (e.g. 1 code file + 200
 * snapshots) does not overload a single leg into turn-cap truncation.
 */
export const DEFAULT_SHARD_MAX_EXCLUDED_FILES = 40;

/**
 * Lockfiles and generated artifacts excluded from shard diff-size and
 * `maxFiles` measurement (up to `DEFAULT_SHARD_MAX_EXCLUDED_FILES` per shard)
 * so typical lockfiles or snapshots do not split a small code review into
 * unnecessary shards while remaining reviewable when scoped.
 */
const SHARD_EXCLUDED_DIFF_PATH_RE =
  /(?:^|\/)(?:bun\.lockb?|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|mix\.lock|Cargo\.lock|routeTree\.gen\.ts)$|\.lock$|\.generated\.[^/]+$|\.gen\.(?:[cm]?[jt]sx?|d\.ts|go|rs|py|json)$|\.snap$/i;

/** True when `filePath` is a lockfile or generated file excluded from shard `diffChars` and `maxFiles`. */
export function isShardExcludedDiffPath(filePath: string): boolean {
  return SHARD_EXCLUDED_DIFF_PATH_RE.test(filePath);
}

export type ShouldShardOptions = {
  /**
   * Optional incremental `priorSha..headSha` unified diff. When available,
   * shard sizing measures the incremental delta diff (bounded above by the
   * full `base..head` diff) instead of the cumulative PR diff while keeping
   * the full `pr.diff` on disk for cross-hunk context.
   */
  readonly deltaDiff?: string;
  /**
   * Effective inline-diff character budget (`DEFAULT_INLINE_DIFF_MAX_CHARS` by
   * default). Used so the artifact exemption for `maxFiles` still splits when
   * generated/snapshot diffs would otherwise push the rendered focus diff over
   * the inline budget while the non-excluded source diff fits inline.
   */
  readonly inlineDiffMaxChars?: number;
};

function computeEffectiveInlineLimit(opts?: {
  readonly deltaDiff?: string;
  readonly inlineDiffMaxChars?: number;
}): number {
  const inlineLimit = opts?.inlineDiffMaxChars ?? DEFAULT_INLINE_DIFF_MAX_CHARS;
  if (inlineLimit <= 0) return 0;
  const rawDeltaDiff = opts?.deltaDiff?.trim();
  const boundedDeltaLen = rawDeltaDiff
    ? Math.min(rawDeltaDiff.length, DELTA_DIFF_MAX_CHARS)
    : 0;
  return Math.max(0, inlineLimit - boundedDeltaLen);
}

function computeSourceInlineLimit(
  opts:
    | {
        readonly deltaDiff?: string;
        readonly inlineDiffMaxChars?: number;
      }
    | undefined,
  sizedPathSet: ReadonlySet<string>,
): number {
  const filteredDelta = opts?.deltaDiff
    ? filterDiffSectionsForPaths(opts.deltaDiff, sizedPathSet)
    : undefined;
  return computeEffectiveInlineLimit({
    deltaDiff: filteredDelta,
    inlineDiffMaxChars: opts?.inlineDiffMaxChars,
  });
}

/**
 * Measure a single `diff --git` section using `renderDiff`-comparable hunk
 * length (`### <path>\n` + hunk lines), excluding git metadata headers
 * (`diff --git`, `index`, `---`, `+++`, mode/rename headers) so newly-added
 * incremental files do not exceed their `renderDiff` size due to header bytes.
 */
function normalizedDeltaSectionChars(section: string): number {
  const trimmed = section.trim();
  if (!trimmed) return 0;
  const lines = trimmed.split("\n");
  let firstHunkIdx = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i]?.startsWith("@@ ")) {
      firstHunkIdx = i;
      break;
    }
  }
  const paths = extractDiffSectionPaths(trimmed);
  const labelPath = [...paths][paths.size - 1] ?? "";
  const headerLen = labelPath ? `### ${labelPath}\n`.length : 0;
  if (firstHunkIdx < 0) {
    return headerLen > 0 ? headerLen + "(no patch)".length : 0;
  }
  return headerLen + lines.slice(firstHunkIdx).join("\n").length;
}

const BINARY_DIFF_SECTION_RE = /^(?:Binary files .+ differ|GIT binary patch)$/m;

function measureFilteredDeltaChars(
  deltaDiff: string,
  sizedPathSet: ReadonlySet<string>,
): number | undefined {
  if (sizedPathSet.size === 0) return 0;
  if (!/^diff --git /m.test(deltaDiff)) {
    return deltaDiff.trim().length;
  }
  const sections = deltaDiff.split(/(?=^diff --git )/m).filter(Boolean);
  let matchedChars = 0;
  let matchedCount = 0;
  let excludedCount = 0;
  for (const sec of sections) {
    const paths = extractDiffSectionPaths(sec);
    let matched = false;
    for (const p of paths) {
      if (sizedPathSet.has(p)) {
        matched = true;
        break;
      }
    }
    if (matched) {
      if (BINARY_DIFF_SECTION_RE.test(sec)) {
        // A binary-to-text delta has no unified hunks even when the PR diff is
        // large text; fail safe to full rendered diff sizing.
        return undefined;
      }
      matchedChars += normalizedDeltaSectionChars(sec);
      matchedCount += 1;
    } else if (
      paths.size > 0 &&
      [...paths].every((p) => isShardExcludedDiffPath(p))
    ) {
      excludedCount += 1;
    }
  }
  if (matchedCount > 0) return matchedChars;
  if (sections.length > 0 && excludedCount === sections.length) return 0;
  return undefined;
}

function measureDeltaCharsByPath(
  deltaDiff: string,
): ReadonlyMap<string, number> {
  const byPath = new Map<string, number>();
  if (!deltaDiff || !/^diff --git /m.test(deltaDiff)) return byPath;
  const sections = deltaDiff.split(/(?=^diff --git )/m).filter(Boolean);
  for (const section of sections) {
    if (BINARY_DIFF_SECTION_RE.test(section)) continue;
    const len = normalizedDeltaSectionChars(section);
    for (const p of extractDiffSectionPaths(section)) {
      byPath.set(p, (byPath.get(p) ?? 0) + len);
    }
  }
  return byPath;
}

/**
 * Decide whether `focusFiles` should be partitioned into focused shards.
 * Excludes lockfiles and generated files from both `diffChars` and the
 * `maxFiles` threshold (while keeping them in `focusFiles` so they remain
 * reviewable), and on incremental runs measures `deltaDiff` when available so
 * small follow-up pushes on large PRs do not over-shard.
 */
export function shouldShardReview(
  focusFiles: readonly DiffFile[],
  config: ResolvedShardingConfig,
  opts?: ShouldShardOptions,
): {
  readonly shouldShard: boolean;
  readonly totalDiffChars: number;
  readonly measuredSource?: "full" | "delta";
} {
  if (!config.enabled || focusFiles.length <= 1) {
    return { shouldShard: false, totalDiffChars: 0 };
  }
  const sizedFiles = focusFiles.filter((f) => !isShardExcludedDiffPath(f.path));
  const excludedCount = focusFiles.length - sizedFiles.length;
  const maxExcludedPerShard = DEFAULT_SHARD_MAX_EXCLUDED_FILES;
  const fullDiffChars =
    sizedFiles.length > 0 ? renderDiff(sizedFiles).length : 0;
  const sizedPathSet = new Set(sizedFiles.map((f) => f.path));
  const deltaChars =
    opts?.deltaDiff !== undefined
      ? measureFilteredDeltaChars(opts.deltaDiff, sizedPathSet)
      : undefined;
  const hasDelta = deltaChars !== undefined;
  const totalDiffChars = hasDelta
    ? Math.min(deltaChars, fullDiffChars)
    : fullDiffChars;
  const measuredSource = hasDelta ? "delta" : "full";
  const inlineLimit = opts?.inlineDiffMaxChars ?? DEFAULT_INLINE_DIFF_MAX_CHARS;
  const combinedInlineLimit = computeEffectiveInlineLimit(opts);
  const sourceInlineLimit = computeSourceInlineLimit(opts, sizedPathSet);
  const inlineOverflowFromExcluded =
    focusFiles.length > config.maxFiles &&
    sizedFiles.length > 0 &&
    excludedCount > 0 &&
    inlineLimit > 0 &&
    sourceInlineLimit > 0 &&
    fullDiffChars <= sourceInlineLimit &&
    (combinedInlineLimit === 0 ||
      renderDiff(focusFiles).length > combinedInlineLimit);
  const shouldShard =
    sizedFiles.length > config.maxFiles ||
    excludedCount > maxExcludedPerShard ||
    totalDiffChars > config.maxDiffChars ||
    inlineOverflowFromExcluded;
  return {
    shouldShard,
    totalDiffChars,
    measuredSource,
  };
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
  sizedCount: number;
  excludedCount: number;
  diffChars: number;
  rawDiffChars: number;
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
    readonly deltaDiff?: string;
    readonly inlineDiffMaxChars?: number;
  },
): readonly ReviewShard[] {
  if (focusFiles.length === 0) return [];
  const sortedFiles = [...focusFiles].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
  const { config } = opts;

  const isSizedByIndex = sortedFiles.map(
    (f) => !isShardExcludedDiffPath(f.path),
  );
  const totalSizedCount = isSizedByIndex.reduce(
    (sum, sized) => sum + (sized ? 1 : 0),
    0,
  );
  const totalExcludedCount = sortedFiles.length - totalSizedCount;
  const maxExcludedPerShard = DEFAULT_SHARD_MAX_EXCLUDED_FILES;
  const deltaByPath = opts.deltaDiff
    ? measureDeltaCharsByPath(opts.deltaDiff)
    : undefined;
  const indexByPath = new Map<string, number>();
  const charsByIndex: number[] = [];
  const rawCharsByIndex: number[] = [];
  let totalMeasuredChars = 0;
  let totalSizedRawChars = 0;
  let totalAllRawChars = 0;
  sortedFiles.forEach((f, i) => {
    indexByPath.set(f.path, i);
    const fullChars = fileDiffChars(f);
    rawCharsByIndex.push(fullChars);
    totalAllRawChars += (i > 0 ? 2 : 0) + fullChars;
    if (isShardExcludedDiffPath(f.path)) {
      charsByIndex.push(0);
    } else {
      totalSizedRawChars += (totalSizedRawChars > 0 ? 2 : 0) + fullChars;
      const deltaChars = deltaByPath?.get(f.path);
      const measured =
        deltaChars !== undefined ? Math.min(fullChars, deltaChars) : fullChars;
      charsByIndex.push(measured);
      totalMeasuredChars += measured;
    }
  });
  const sizedPathSet = new Set(
    sortedFiles.filter((_, i) => isSizedByIndex[i]).map((f) => f.path),
  );
  const inlineLimit = opts.inlineDiffMaxChars ?? DEFAULT_INLINE_DIFF_MAX_CHARS;
  const effectiveInlineLimit = computeEffectiveInlineLimit(opts);
  const sourceInlineLimit = computeSourceInlineLimit(opts, sizedPathSet);
  const splitExcludedForInline =
    sortedFiles.length > config.maxFiles &&
    totalSizedCount > 0 &&
    totalExcludedCount > 0 &&
    inlineLimit > 0 &&
    sourceInlineLimit > 0 &&
    totalSizedRawChars <= sourceInlineLimit &&
    (effectiveInlineLimit === 0 || totalAllRawChars > effectiveInlineLimit);
  const inlineLimitForFiles = (files: readonly DiffFile[]): number => {
    if (inlineLimit <= 0) return 0;
    if (!opts.deltaDiff) return inlineLimit;
    const filtered = filterDiffSectionsForPaths(
      opts.deltaDiff,
      new Set(files.map((f) => f.path)),
    );
    return computeEffectiveInlineLimit({
      deltaDiff: filtered,
      inlineDiffMaxChars: opts.inlineDiffMaxChars,
    });
  };

  if (
    !config.enabled ||
    sortedFiles.length <= 1 ||
    (totalSizedCount <= 1 &&
      totalExcludedCount <= maxExcludedPerShard &&
      totalMeasuredChars <= config.maxDiffChars &&
      !splitExcludedForInline) ||
    config.maxShards <= 1
  ) {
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

  const uf = new UnionFind(sortedFiles.length);
  const canUnion = (a: number, b: number): boolean =>
    !splitExcludedForInline || isSizedByIndex[a] === isSizedByIndex[b];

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
        if (
          callerIdx !== undefined &&
          callerIdx !== exporterIdx &&
          canUnion(exporterIdx, callerIdx)
        ) {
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
      if (canUnion(anchorSrc, tIdx)) {
        uf.union(anchorSrc, tIdx);
      }
    }
  }

  // 2. Group remaining files sharing the same parent directory when combined size fits.
  const byDir = new Map<string, number[]>();
  sortedFiles.forEach((f, i) => {
    const dir = dirname(f.path);
    const groupKey = splitExcludedForInline
      ? `${isSizedByIndex[i] ? "s" : "e"}\0${dir}`
      : dir;
    const list = byDir.get(groupKey);
    if (list) list.push(i);
    else byDir.set(groupKey, [i]);
  });
  for (const indices of byDir.values()) {
    if (indices.length <= 1) continue;
    const first = indices[0];
    if (first === undefined) continue;
    for (let k = 1; k < indices.length; k++) {
      const next = indices[k];
      if (next !== undefined && canUnion(first, next)) uf.union(first, next);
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

  // 3. Split any single component that exceeds maxFiles, maxExcludedPerShard, or maxDiffChars.
  const chunks: FileCluster[] = [];
  for (const memberIndices of compMap.values()) {
    memberIndices.sort((a, b) => a - b);
    const totalChars = memberIndices.reduce(
      (sum, idx) => sum + (charsByIndex[idx] ?? 0),
      0,
    );
    const totalRawChars = memberIndices.reduce(
      (sum, idx, pos) => sum + (pos > 0 ? 2 : 0) + (rawCharsByIndex[idx] ?? 0),
      0,
    );
    const totalSized = memberIndices.reduce(
      (sum, idx) => sum + (isSizedByIndex[idx] ? 1 : 0),
      0,
    );
    const totalExcluded = memberIndices.length - totalSized;
    const memberFiles = memberIndices
      .map((idx) => sortedFiles[idx])
      .filter((f): f is DiffFile => f !== undefined);
    const compInlineLimit =
      splitExcludedForInline && totalExcluded > 0
        ? inlineLimitForFiles(memberFiles)
        : 0;
    const exceedsInlineRaw =
      splitExcludedForInline &&
      totalExcluded > 0 &&
      compInlineLimit > 0 &&
      totalRawChars > compInlineLimit;
    if (
      memberIndices.length <= 1 ||
      (totalSized <= config.maxFiles &&
        totalExcluded <= maxExcludedPerShard &&
        totalChars <= config.maxDiffChars &&
        !exceedsInlineRaw)
    ) {
      const firstPath = memberFiles[0]?.path ?? "";
      chunks.push({
        files: memberFiles,
        sizedCount: totalSized,
        excludedCount: totalExcluded,
        diffChars: totalChars,
        rawDiffChars: totalRawChars,
        primaryDir: dirname(firstPath),
      });
      continue;
    }

    let curFiles: DiffFile[] = [];
    let curSized = 0;
    let curExcluded = 0;
    let curChars = 0;
    let curRawChars = 0;
    for (const idx of memberIndices) {
      const f = sortedFiles[idx];
      if (!f) continue;
      const fSized = isSizedByIndex[idx] ? 1 : 0;
      const fExcluded = fSized ? 0 : 1;
      const fChars = charsByIndex[idx] ?? 0;
      const fRawChars = rawCharsByIndex[idx] ?? 0;
      const nextRawChars =
        curFiles.length > 0 ? curRawChars + 2 + fRawChars : fRawChars;
      const nextInlineLimit =
        exceedsInlineRaw && curFiles.length > 0
          ? inlineLimitForFiles([...curFiles, f])
          : compInlineLimit;
      const wouldExceed =
        curFiles.length > 0 &&
        ((fSized > 0 && curSized > 0 && curSized + fSized > config.maxFiles) ||
          (fExcluded > 0 &&
            curExcluded > 0 &&
            curExcluded + fExcluded > maxExcludedPerShard) ||
          curChars + fChars > config.maxDiffChars ||
          (exceedsInlineRaw &&
            (nextInlineLimit === 0 || nextRawChars > nextInlineLimit)));
      if (wouldExceed) {
        chunks.push({
          files: curFiles,
          sizedCount: curSized,
          excludedCount: curExcluded,
          diffChars: curChars,
          rawDiffChars: curRawChars,
          primaryDir: dirname(curFiles[0]?.path ?? ""),
        });
        curFiles = [];
        curSized = 0;
        curExcluded = 0;
        curChars = 0;
        curRawChars = 0;
      }
      curRawChars =
        curFiles.length > 0 ? curRawChars + 2 + fRawChars : fRawChars;
      curFiles.push(f);
      curSized += fSized;
      curExcluded += fExcluded;
      curChars += fChars;
    }
    if (curFiles.length > 0) {
      chunks.push({
        files: curFiles,
        sizedCount: curSized,
        excludedCount: curExcluded,
        diffChars: curChars,
        rawDiffChars: curRawChars,
        primaryDir: dirname(curFiles[0]?.path ?? ""),
      });
    }
  }

  // 4. First-Fit Decreasing bin-packing preferring shared directory prefix.
  chunks.sort((a, b) => {
    if (b.diffChars !== a.diffChars) return b.diffChars - a.diffChars;
    if (b.sizedCount !== a.sizedCount) return b.sizedCount - a.sizedCount;
    if (b.excludedCount !== a.excludedCount) {
      return b.excludedCount - a.excludedCount;
    }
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
      if (
        chunk.sizedCount > 0 &&
        bin.sizedCount + chunk.sizedCount > config.maxFiles
      ) {
        continue;
      }
      if (
        chunk.excludedCount > 0 &&
        bin.excludedCount + chunk.excludedCount > maxExcludedPerShard
      ) {
        continue;
      }
      if (bin.diffChars + chunk.diffChars > config.maxDiffChars) {
        continue;
      }
      const combinedRawChars =
        bin.files.length > 0 && chunk.files.length > 0
          ? bin.rawDiffChars + 2 + chunk.rawDiffChars
          : bin.rawDiffChars + chunk.rawDiffChars;
      if (
        splitExcludedForInline &&
        bin.excludedCount + chunk.excludedCount > 0
      ) {
        const pairInlineLimit = inlineLimitForFiles([
          ...bin.files,
          ...chunk.files,
        ]);
        if (
          pairInlineLimit === 0
            ? bin.sizedCount + chunk.sizedCount > 0
            : combinedRawChars > pairInlineLimit
        ) {
          continue;
        }
      }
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
        const sep = target.files.length > 0 && chunk.files.length > 0 ? 2 : 0;
        target.files.push(...chunk.files);
        target.sizedCount += chunk.sizedCount;
        target.excludedCount += chunk.excludedCount;
        target.diffChars += chunk.diffChars;
        target.rawDiffChars += sep + chunk.rawDiffChars;
      }
    } else {
      bins.push({
        files: [...chunk.files],
        sizedCount: chunk.sizedCount,
        excludedCount: chunk.excludedCount,
        diffChars: chunk.diffChars,
        rawDiffChars: chunk.rawDiffChars,
        primaryDir: chunk.primaryDir,
      });
    }
  }

  // 5. Enforce maxShards cap by merging the lightest bin into its closest/lightest partner.
  while (bins.length > config.maxShards) {
    // Pick the lightest bin (tie-break by fewest sized files, then total files).
    let smallestIdx = 0;
    for (let i = 1; i < bins.length; i++) {
      const cur = bins[i];
      const best = bins[smallestIdx];
      if (!cur || !best) continue;
      if (
        cur.diffChars < best.diffChars ||
        (cur.diffChars === best.diffChars &&
          (cur.sizedCount < best.sizedCount ||
            (cur.sizedCount === best.sizedCount &&
              cur.files.length < best.files.length)))
      ) {
        smallestIdx = i;
      }
    }
    const [smallest] = bins.splice(smallestIdx, 1);
    if (!smallest) break;

    let partnerIdx = 0;
    let bestFitsBudget = false;
    let bestScore = Number.NEGATIVE_INFINITY;
    let bestResultingExcluded = Number.POSITIVE_INFINITY;
    let bestResultingFiles = Number.POSITIVE_INFINITY;
    for (let i = 0; i < bins.length; i++) {
      const candidate = bins[i];
      if (!candidate) continue;
      const prefix = commonPrefixDepth(
        candidate.primaryDir,
        smallest.primaryDir,
      );
      const resultingSized = candidate.sizedCount + smallest.sizedCount;
      const resultingExcluded =
        candidate.excludedCount + smallest.excludedCount;
      const resultingDiffChars = candidate.diffChars + smallest.diffChars;
      const resultingRawDiffChars =
        candidate.files.length > 0 && smallest.files.length > 0
          ? candidate.rawDiffChars + 2 + smallest.rawDiffChars
          : candidate.rawDiffChars + smallest.rawDiffChars;
      const resultingFiles = candidate.files.length + smallest.files.length;
      const breaksSourceInline =
        splitExcludedForInline &&
        resultingSized > 0 &&
        resultingExcluded > 0 &&
        (() => {
          const pairInlineLimit = inlineLimitForFiles([
            ...candidate.files,
            ...smallest.files,
          ]);
          return (
            pairInlineLimit === 0 || resultingRawDiffChars > pairInlineLimit
          );
        })();
      const fitsBudget =
        resultingSized <= config.maxFiles &&
        resultingExcluded <= maxExcludedPerShard &&
        resultingDiffChars <= config.maxDiffChars &&
        !breaksSourceInline;
      const excludedOverflowPenalty =
        smallest.excludedCount > 0
          ? Math.max(0, resultingExcluded - DEFAULT_SHARD_MAX_EXCLUDED_FILES) *
            200
          : 0;
      // Prefer merge partners that stay within all shard budgets first, then
      // lighter target bins with minimal excluded-file overflow and shared
      // directory prefix.
      const score =
        -candidate.diffChars + prefix * 2_000 - excludedOverflowPenalty;
      const better =
        (fitsBudget && !bestFitsBudget) ||
        (fitsBudget === bestFitsBudget &&
          (score > bestScore ||
            (score === bestScore &&
              (resultingExcluded < bestResultingExcluded ||
                (resultingExcluded === bestResultingExcluded &&
                  resultingFiles < bestResultingFiles)))));
      if (better) {
        bestFitsBudget = fitsBudget;
        bestScore = score;
        bestResultingExcluded = resultingExcluded;
        bestResultingFiles = resultingFiles;
        partnerIdx = i;
      }
    }
    const partner = bins[partnerIdx];
    if (partner) {
      const sep = partner.files.length > 0 && smallest.files.length > 0 ? 2 : 0;
      partner.files.push(...smallest.files);
      partner.sizedCount += smallest.sizedCount;
      partner.excludedCount += smallest.excludedCount;
      partner.diffChars += smallest.diffChars;
      partner.rawDiffChars += sep + smallest.rawDiffChars;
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

const C_ESCAPES: Readonly<Record<string, number>> = {
  a: 0x07,
  b: 0x08,
  t: 0x09,
  n: 0x0a,
  v: 0x0b,
  f: 0x0c,
  r: 0x0d,
  '"': 0x22,
  "\\": 0x5c,
};

/**
 * Decode a single Git diff path token (either bare or C-quoted with octal UTF-8
 * byte escapes). Strips trailing tab padding added by Git for unquoted paths
 * containing spaces.
 */
export function unescapeGitDiffPath(rawToken: string): string {
  const token = rawToken.replace(/\r$/, "");
  if (token.startsWith('"')) {
    const closeIdx = findClosingQuote(token, 0);
    if (closeIdx > 0) {
      return decodeCQuotedBytes(token.slice(1, closeIdx));
    }
  }
  // Unquoted `---`/`+++` headers may carry a trailing tab (or tab+timestamp).
  const tabIdx = token.indexOf("\t");
  return tabIdx >= 0 ? token.slice(0, tabIdx) : token;
}

function findClosingQuote(s: string, openIdx: number): number {
  for (let i = openIdx + 1; i < s.length; i++) {
    const ch = s[i];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === '"') return i;
  }
  return -1;
}

function decodeCQuotedBytes(inner: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "\\" && i + 1 < inner.length) {
      const next = inner[i + 1] ?? "";
      const c2 = inner[i + 2] ?? "";
      const c3 = inner[i + 3] ?? "";
      if (
        next >= "0" &&
        next <= "7" &&
        i + 3 < inner.length &&
        c2 >= "0" &&
        c2 <= "7" &&
        c3 >= "0" &&
        c3 <= "7"
      ) {
        bytes.push(Number.parseInt(inner.slice(i + 1, i + 4), 8) & 0xff);
        i += 3;
        continue;
      }
      const mapped = C_ESCAPES[next];
      if (mapped !== undefined) {
        bytes.push(mapped);
        i += 1;
        continue;
      }
    }
    const encoded = Buffer.from(ch ?? "", "utf8");
    for (const b of encoded) bytes.push(b);
  }
  return Buffer.from(bytes).toString("utf8");
}

function stripDiffPrefix(path: string, prefix: "a/" | "b/"): string {
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

function extractDiffGitLinePaths(line: string): readonly string[] {
  const rest = line.slice("diff --git ".length).replace(/\r$/, "");
  if (!rest) return [];
  const out: string[] = [];
  if (rest.startsWith('"')) {
    const close1 = findClosingQuote(rest, 0);
    if (close1 > 0) {
      const p1 = stripDiffPrefix(
        unescapeGitDiffPath(rest.slice(0, close1 + 1)),
        "a/",
      );
      if (p1) out.push(p1);
      const after = rest.slice(close1 + 1).trimStart();
      if (after) {
        const p2 = stripDiffPrefix(unescapeGitDiffPath(after), "b/");
        if (p2) out.push(p2);
      }
      return out;
    }
  }
  // Unquoted lhs/rhs: match `a/<lhs> b/<rhs>` (preferring identical lhs==rhs split,
  // or a ` "b/` boundary when only rhs is quoted).
  const quotedRhsIdx = rest.indexOf(' "');
  if (quotedRhsIdx > 0) {
    const p1 = stripDiffPrefix(rest.slice(0, quotedRhsIdx), "a/");
    const p2 = stripDiffPrefix(
      unescapeGitDiffPath(rest.slice(quotedRhsIdx + 1)),
      "b/",
    );
    if (p1) out.push(p1);
    if (p2) out.push(p2);
    return out;
  }
  const sep = " b/";
  const sepIdx = rest.indexOf(sep);
  if (sepIdx > 0) {
    // Handle paths containing " b/" by checking whether an exact symmetric split exists.
    let splitAt = sepIdx;
    let searchFrom = 0;
    while (true) {
      const idx = rest.indexOf(sep, searchFrom);
      if (idx < 0) break;
      const lhs = stripDiffPrefix(rest.slice(0, idx), "a/");
      const rhs = rest.slice(idx + sep.length);
      if (lhs === rhs) {
        splitAt = idx;
        break;
      }
      searchFrom = idx + 1;
    }
    const p1 = stripDiffPrefix(rest.slice(0, splitAt), "a/");
    const p2 = rest.slice(splitAt + sep.length);
    if (p1) out.push(p1);
    if (p2) out.push(p2);
  }
  return out;
}

export function extractDiffSectionPaths(section: string): Set<string> {
  const sectionPaths = new Set<string>();
  const lines = section.split("\n");
  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, "");
    if (line.startsWith("@@ ")) break;
    if (line.startsWith("diff --git ")) {
      for (const p of extractDiffGitLinePaths(line)) sectionPaths.add(p);
    } else if (line.startsWith("+++ ")) {
      const raw = line.slice(4);
      if (raw !== "/dev/null") {
        sectionPaths.add(stripDiffPrefix(unescapeGitDiffPath(raw), "b/"));
      }
    } else if (line.startsWith("--- ")) {
      const raw = line.slice(4);
      if (raw !== "/dev/null") {
        sectionPaths.add(stripDiffPrefix(unescapeGitDiffPath(raw), "a/"));
      }
    } else if (line.startsWith("rename to ")) {
      sectionPaths.add(unescapeGitDiffPath(line.slice("rename to ".length)));
    } else if (line.startsWith("rename from ")) {
      sectionPaths.add(unescapeGitDiffPath(line.slice("rename from ".length)));
    }
  }
  return sectionPaths;
}

/**
 * Filter a raw multi-file `git diff` string down to sections whose header paths
 * (`+++`, `---`, `rename from/to`, or `diff --git`) match any path in `paths`,
 * decoding Git C-quoted and octal-escaped paths.
 */
export function filterDiffSectionsForPaths(
  rawDiff: string,
  paths: ReadonlySet<string>,
): string | undefined {
  if (!rawDiff || paths.size === 0) return undefined;
  const sections = rawDiff.split(/(?=^diff --git )/m).filter(Boolean);
  const kept: string[] = [];
  for (const section of sections) {
    const sectionPaths = extractDiffSectionPaths(section);
    let matched = false;
    for (const p of sectionPaths) {
      if (paths.has(p)) {
        matched = true;
        break;
      }
    }
    if (matched) kept.push(section);
  }
  const joined = kept.join("").trim();
  return joined ? joined : undefined;
}

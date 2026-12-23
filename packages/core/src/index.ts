import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import {
  HarnessError,
  createPiScanCache,
  isNonRetryableHarnessError,
  killProcessTree,
  type Harness,
  type PiScanCache,
  type HarnessTraceEvent,
  type PromptCacheRetention,
  type WhipConfig,
} from "@loupe/harness";
import type { Logger } from "@loupe/logger";
import type { Octokit } from "@octokit/rest";
import { jsonrepair } from "jsonrepair";
import picomatch from "picomatch";

import {
  changedFilesBetweenDetailed,
  changedFilesBetweenTrees,
  checkPublishable,
  cleanupStrandedThreads,
  clearScopeClearedStandaloneSummary,
  dismissalKey,
  dismissStaleLoupeRequestChanges,
  ensureGitCommitAsync,
  fetchConventions,
  fetchPullContext,
  fetchReviewThreadsSnapshot,
  getLastReviewedCheckpoint,
  isBotLogin,
  isBoundedRecoverableDegraded,
  isDegraded,
  isSemanticallyMatchingFinding,
  listOpenLoupeFindingsDetailed,
  listResolvedLoupeFindings,
  minimalGitEnv,
  normalizeFindingBody,
  parseSummaryRow,
  postReview,
  resolveGitFileModesAsync,
  resolvePullMergeBaseSha,
  resolveTruncatedCheckpointDecision,
  type ChangedFilesBetweenResult,
  type Conventions,
  type OpenLoupeFinding,
  type PostReviewPublishMeta,
  type PriorComments,
  type PullContext,
  type StrandedClearedReason,
  type PullHistory,
  type PullRef,
  type ReviewDiagnostics,
  type ReviewThreadsSnapshot,
  type SkipReason,
} from "./github";
import { computeFindingFingerprint } from "./fingerprint";
import {
  collectLocalDiff,
  loadLocalConventions,
  type LocalDiffContext,
} from "./local";
import {
  discoverFormalSpecs,
  hasEverystate,
  renderFormalSpecs,
  runEverystateOnChangedSpecs,
  type FormalSpecHit,
} from "./formal";
import {
  bodySimilarity,
  DEDUPE_TIGHT_PROXIMITY,
  dedupeNotes,
  dedupeSingleVoterFindings,
  isStrictDuplicateFinding,
  mergeConsensus,
  mergeEnsemble,
  modelFamily,
  normalizeModelId,
  resolveEnsembleVoterIds,
  selectEnsembleSummary,
  splitModelVoterSuffix,
  type EnsembleSummaryCandidate,
} from "./ensemble";
import {
  extractLastJsonObject,
  hasVerdictsShape,
  isLeakedToolCallOnlyOutput,
  parseReviewOutput,
  parseVerification,
  type ParsedReview,
  type Verdict,
  type VerificationResult,
} from "./parse";
import {
  DEFAULT_PROMPT_LAYOUT,
  DEFAULT_VERIFY_ROUTING,
  resolveEffectiveCacheRetention,
  resolvePrewarmPrefix,
  severityRank,
  severitiesForProfile,
  verificationSchema,
  type Concern,
  type EnsembleModelInput,
  type Finding,
  type Note,
  type Profile,
  type PromptLayout,
  type ReviewOutput,
  type Severity,
  type VerifyRouting,
} from "./types";
import {
  DEFAULT_REVIEW_GUIDANCE,
  buildJsonRepairSystemPrompt,
  buildJsonRepairUserPrompt,
  buildSystemPrompt,
  buildTypeCheckFollowUpPrompt,
  buildUserPromptParts,
  buildVerifyJsonRepairSystemPrompt,
  buildVerifyJsonRepairUserPrompt,
  buildVerifySystemPrompt,
  buildVerifyUserPromptParts,
  exportCallSiteKey,
  willInlineAgenticDiff,
  type ReasoningEffort,
  type UserPromptParts,
} from "./prompt";
import {
  buildSharedCacheKey,
  computeSharedPrefixHash,
  prewarmSharedPrefixes,
  type PrefixPrewarmCoordinator,
  type PrewarmSessionPlan,
} from "./prewarm";
import {
  createConcurrencyLimiter,
  extractDiffSectionPaths,
  filterDiffSectionsForPaths,
  formatOtherShardExports,
  isShardExcludedDiffPath,
  mergeLegShardSummaries,
  partitionFilesIntoShards,
  resolveShardingConfig,
  shouldShardReview,
  type ConcurrencyLimiter,
  type ReviewShard,
  type ShardingConfig,
} from "./shard";
import {
  changedExports,
  createCallSitesCache,
  createEnclosingSymbolResolver,
  transitiveCallSites,
  renderCallSites,
  renderCallSitesSelection,
  type CallSite,
  type CallSiteGroup,
  type CallSitesCache,
  type ChangedExport,
} from "./callsites";
import { buildBlastRadiusDiagram, type BlastRadiusDiagram } from "./diagram";
import { verifyCommandEnv } from "./env";
import {
  diffFilesIncludedInBudget,
  diffLineRanges,
  HEADLESS_DIFF_MAX_CHARS,
  partitionFilesForDiffBudget,
  renderDiff,
  sanitizePromptPath,
  type DiffFile,
  type DiffLineRangeMap,
} from "./diff";
import { resolveWithin } from "./paths";
import {
  readPrecedentsFile,
  selectPrecedents,
  selectPrecedentsSupplement,
} from "./precedents";
import {
  collectChurnHotspots,
  formatHotspotsForPrompt,
  type FileHotspot,
} from "./hotspots";
import {
  runReplayEvalWithRunner,
  type EvalReport,
  type RunReplayEvalOptions,
} from "./eval";
import { validateFindings } from "./validate";
import { normalizeCommentScope } from "./threads";
import {
  MERGE_BASE_DELTA_CAP,
  applyTypeCheckFailureToShadowEvaluation,
  buildNextPersistedPatchState,
  computeFileSkipFingerprint,
  evaluatePatchIdSkip,
  patchIdMatches,
  resolvePatchIdSkipMode,
  type IncrementalConfig,
  type MergeBaseDeltaResult,
  type OpenThreadsLookupResult,
  type PatchIdSkipEvaluation,
  type PersistedPatchState,
} from "./patch-id";

const RATE_LIMIT_RETRIES = 2;
/** Base backoff, doubled each attempt. Overridable via LOUPE_RATE_LIMIT_BASE_MS. */
const RATE_LIMIT_BASE_MS = 2000;

/** Hard cap on the opt-in verifyCommand. Overridable via
 * LOUPE_TYPE_CHECK_TIMEOUT_MS; default 3 minutes - enough for a warm
 * incremental build, raise it for a repo whose cold type-check runs longer. */
const TYPE_CHECK_TIMEOUT_MS = (() => {
  const raw = Number(process.env["LOUPE_TYPE_CHECK_TIMEOUT_MS"]);
  return Number.isFinite(raw) && raw > 0 ? raw : 180_000;
})();
const TYPE_CHECK_MAX_CHARS = 8_000;
const TYPE_CHECK_MAX_BYTES = 16 * 1024 * 1024;
type TypeCheckResult = {
  readonly report?: string;
  readonly status: "ran" | "skipped";
  readonly hasDiagnostics?: boolean;
  readonly exit?: number | null;
};
type RawTypeCheck =
  | { readonly status: "skipped" }
  | {
      readonly status: "ran";
      readonly durationMs: number;
      readonly exit: number | null;
      readonly lines: readonly string[];
    };
/** In-flight-only coalescing when callers do not supply a per-run cache. */
const inFlightTypeChecks = new Map<string, Promise<RawTypeCheck>>();

type SharedTypeCheckState = {
  readonly controller: AbortController;
  waiters: number;
  settled: boolean;
};

/** Tracks active waiters and cancellation controller for each shared type-check promise. */
const sharedTypeCheckStates = new WeakMap<
  Promise<RawTypeCheck>,
  SharedTypeCheckState
>();

/** Run `cmd` asynchronously in `cwd` with a hard timeout and abort support; never blocks the event loop. */
function execTypeCheckRaw(
  cwd: string,
  cmd: string,
  logger: Logger,
  timeoutMs = TYPE_CHECK_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<RawTypeCheck> {
  if (signal?.aborted) {
    return Promise.resolve({ status: "skipped" });
  }
  if (!existsSync(cwd)) {
    logger.warn("verifyCommand cwd missing; skipping type-check context", {
      cwd,
      cmd,
    });
    return Promise.resolve({ status: "skipped" });
  }
  return new Promise((resolve) => {
    const detached = process.platform !== "win32";
    const started = Date.now();
    const child = spawn(cmd, {
      cwd,
      env: verifyCommandEnv(),
      shell: true,
      detached,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let timedOut = false;
    let settled = false;
    let onAbort: (() => void) | undefined;
    const finish = (result: RawTypeCheck): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const append = (chunk: Buffer): void => {
      if (out.length < TYPE_CHECK_MAX_BYTES) out += chunk.toString("utf8");
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child, "SIGTERM", detached);
      // Leave the unref'd SIGKILL escalation armed even after the shell closes
      // so grandchildren that trap or delay SIGTERM are still terminated.
      setTimeout(
        () => killProcessTree(child, "SIGKILL", detached),
        2_000,
      ).unref();
      // Settle immediately rather than waiting for `close`: killProcessTree
      // unrefs `child` and destroys stdio, which would otherwise drain the
      // event loop and exit 0 when this command is the sole active handle.
      logger.warn("verifyCommand timed out; skipping type-check context", {
        timeoutMs,
        cmd,
      });
      finish({ status: "skipped" });
    }, timeoutMs);
    timer.unref();
    if (signal) {
      onAbort = () => {
        killProcessTree(child, "SIGTERM", detached);
        setTimeout(
          () => killProcessTree(child, "SIGKILL", detached),
          2_000,
        ).unref();
        finish({ status: "skipped" });
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    child.on("error", (err) => {
      logger.warn("verifyCommand did not run; skipping type-check context", {
        error: err.message,
        cmd,
      });
      finish({ status: "skipped" });
    });
    child.on("close", (code) => {
      if (timedOut) {
        finish({ status: "skipped" });
        return;
      }
      finish({
        status: "ran",
        durationMs: Date.now() - started,
        exit: code,
        lines: out.split("\n"),
      });
    });
  });
}

function formatTypeCheckReport(
  raw: Extract<RawTypeCheck, { status: "ran" }>,
  changedPaths: readonly string[],
): {
  readonly report: string;
  readonly relevantCount: number;
  readonly hasDiagnostics: boolean;
} {
  const relevant = raw.lines.filter((l) =>
    changedPaths.some((p) => l.includes(p)),
  );
  if (raw.exit === 0 || raw.exit === null) {
    const report =
      relevant.length > 0
        ? relevant.join("\n").slice(0, TYPE_CHECK_MAX_CHARS)
        : "The type-check command reported no diagnostics on the changed files.";
    return {
      report,
      relevantCount: relevant.length,
      hasDiagnostics: relevant.length > 0,
    };
  }
  const downstream = raw.lines.filter(
    (l) => /\berror\b/i.test(l) && !changedPaths.some((p) => l.includes(p)),
  );
  if (relevant.length > 0 && downstream.length > 0) {
    const combined = [
      ...relevant,
      "",
      "Downstream diagnostics outside the changed files (possible caller breakage):",
      ...downstream.slice(0, 40),
    ].join("\n");
    return {
      report: combined.slice(0, TYPE_CHECK_MAX_CHARS),
      relevantCount: relevant.length + downstream.length,
      hasDiagnostics: true,
    };
  }
  if (relevant.length > 0) {
    return {
      report: relevant.join("\n").slice(0, TYPE_CHECK_MAX_CHARS),
      relevantCount: relevant.length,
      hasDiagnostics: true,
    };
  }
  if (downstream.length > 0) {
    const report = [
      `The type-check command exited with code ${raw.exit}. Downstream errors appeared outside the changed files (possible caller breakage):`,
      ...downstream.slice(0, 60),
    ]
      .join("\n")
      .slice(0, TYPE_CHECK_MAX_CHARS);
    return { report, relevantCount: downstream.length, hasDiagnostics: true };
  }
  const fallback = raw.lines.filter((l) => l.trim().length > 0).slice(0, 40);
  const report = [
    `The type-check command exited with code ${raw.exit}:`,
    ...fallback,
  ]
    .join("\n")
    .slice(0, TYPE_CHECK_MAX_CHARS);
  return { report, relevantCount: fallback.length, hasDiagnostics: true };
}

/**
 * Run the opt-in verifyCommand once per checkout (raw output memoized across
 * reviewers in the run) and return its diagnostics formatted for this
 * reviewer's changed files, including downstream errors on non-zero exit.
 * The command is base-workflow-controlled (never from PR-head config), so shell
 * execution is in-trust. Best-effort: a failed spawn or timeout skips the
 * context rather than failing the review.
 */
export async function runTypeCheck(
  cwd: string,
  cmd: string,
  changedPaths: readonly string[],
  logger: Logger,
  cache?: Map<string, Promise<RawTypeCheck>>,
  timeoutMs = TYPE_CHECK_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<TypeCheckResult> {
  if (signal?.aborted) {
    return { status: "skipped" };
  }
  const key = `${cwd}\0${cmd}`;
  const store = cache ?? inFlightTypeChecks;
  let pending = store.get(key);
  if (!pending) {
    const controller = new AbortController();
    const state: SharedTypeCheckState = {
      controller,
      waiters: 0,
      settled: false,
    };
    pending = execTypeCheckRaw(cwd, cmd, logger, timeoutMs, controller.signal);
    sharedTypeCheckStates.set(pending, state);
    store.set(key, pending);
    const tracked = pending;
    if (cache) {
      void tracked.then(
        (res) => {
          state.settled = true;
          if (
            (res.status === "skipped" ||
              res.exit === null ||
              controller.signal.aborted) &&
            cache.get(key) === tracked
          ) {
            cache.delete(key);
          }
        },
        () => {
          state.settled = true;
          if (cache.get(key) === tracked) cache.delete(key);
        },
      );
    } else {
      void tracked.finally(() => {
        state.settled = true;
        if (inFlightTypeChecks.get(key) === tracked) {
          inFlightTypeChecks.delete(key);
        }
      });
    }
  }

  const state = sharedTypeCheckStates.get(pending);
  const raw = await new Promise<RawTypeCheck>((resolveWaiter, rejectWaiter) => {
    let waiterDone = false;
    let waiterRegistered = false;
    if (state && !state.settled) {
      state.waiters += 1;
      waiterRegistered = true;
    }
    const releaseWaiter = (cancelled: boolean): void => {
      if (!waiterRegistered || !state) return;
      waiterRegistered = false;
      state.waiters = Math.max(0, state.waiters - 1);
      if (cancelled && state.waiters === 0 && !state.settled) {
        if (store.get(key) === pending) {
          store.delete(key);
        }
        state.controller.abort();
      }
    };
    const cleanup = (): void => {
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = signal
      ? () => {
          if (waiterDone) return;
          waiterDone = true;
          cleanup();
          releaseWaiter(true);
          resolveWaiter({ status: "skipped" });
        }
      : undefined;
    if (onAbort) {
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
    }
    pending.then(
      (res) => {
        if (waiterDone) return;
        waiterDone = true;
        cleanup();
        releaseWaiter(false);
        resolveWaiter(res);
      },
      (err) => {
        if (waiterDone) return;
        waiterDone = true;
        cleanup();
        releaseWaiter(false);
        rejectWaiter(err);
      },
    );
  });

  if (signal?.aborted || raw.status === "skipped") return { status: "skipped" };
  const { report, relevantCount, hasDiagnostics } = formatTypeCheckReport(
    raw,
    changedPaths,
  );
  logger.info("Type-check context attached", {
    cmd,
    durationMs: raw.durationMs,
    exit: raw.exit,
    diagnostics: relevantCount,
  });
  return { report, status: "ran", hasDiagnostics, exit: raw.exit };
}

/** Parse a "retry after N" / "Retry-After: N" (seconds) hint from a provider
 * error message, in ms, if present. */
function retryAfterMs(message: string): number | undefined {
  const m = /retry[-\s]?after[:\s]+(\d+)/i.exec(message);
  return m ? Number(m[1]) * 1000 : undefined;
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error(
        typeof signal.reason === "string" && signal.reason.length > 0
          ? signal.reason
          : "Operation aborted",
      );
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(abortError(signal));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal ? abortError(signal) : new Error("Operation aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function harnessHandlesTransientRetries(harness: Harness): boolean {
  return Boolean(
    (harness as { readonly handlesTransientRetries?: boolean })
      .handlesTransientRetries,
  );
}

/**
 * Run `fn`, retrying only on a `rate-limit` HarnessError with exponential
 * backoff (honoring a parseable Retry-After). A 429 is transient - the provider
 * is telling us to wait, not that the request is doomed - so a single one should
 * not lose a reviewer. Quota (402) and every other kind are NOT retried: they
 * are not helped by waiting. `sleep` is injectable so the backoff is testable
 * without real time, and backoff waits abort immediately when `signal` aborts.
 */
export async function withRateLimitRetry<T>(
  fn: () => Promise<T>,
  opts: {
    retries?: number;
    baseMs?: number;
    signal?: AbortSignal;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
    onRetry?: (attempt: number, waitMs: number, err: HarnessError) => void;
  } = {},
): Promise<T> {
  const retries = opts.retries ?? RATE_LIMIT_RETRIES;
  const envBase = Number(process.env["LOUPE_RATE_LIMIT_BASE_MS"]);
  const baseMs =
    opts.baseMs ?? (Number.isFinite(envBase) ? envBase : RATE_LIMIT_BASE_MS);
  const sleep = opts.sleep ?? abortableSleep;
  for (let attempt = 0; ; attempt++) {
    if (opts.signal?.aborted) {
      throw abortError(opts.signal);
    }
    try {
      return await fn();
    } catch (err) {
      const rateLimited =
        err instanceof HarnessError && err.kind === "rate-limit";
      if (!rateLimited || attempt >= retries || opts.signal?.aborted) throw err;
      const waitMs = retryAfterMs(err.message) ?? baseMs * 2 ** attempt;
      opts.onRetry?.(attempt + 1, waitMs, err);
      await sleep(waitMs, opts.signal);
    }
  }
}

/**
 * Write the full unified diff to a throwaway temp file and return its path, so
 * an agentic review or `@loupe` command can read hunks from it on demand
 * instead of carrying the whole diff inline in every turn's prompt.
 */
export function writeDiffFile(
  files: readonly DiffFile[],
  logger: Logger,
): string {
  return writeDiffContent(renderDiff(files), files.length, logger);
}

function writeDiffContent(
  content: string,
  fileCount: number,
  logger: Logger,
): string {
  const dir = mkdtempSync(join(tmpdir(), "loupe-diff-"));
  const path = join(dir, "pr.diff");
  try {
    writeFileSync(path, content);
  } catch (err) {
    // No lease exists yet, so nobody else will ever clean this directory.
    removeDiffFile(path);
    throw err;
  }
  logger.debug("Wrote diff file for agentic exploration", {
    path,
    files: fileCount,
  });
  return path;
}

/**
 * Stable partition putting files whose path is in `focus` (the delta being
 * reassessed) ahead of the rest of the scoped files, so budgeted pre-flight
 * context (changed exports, call sites) favors newly modified files.
 */
export function prioritizeDeltaFiles(
  scopedFiles: readonly DiffFile[],
  focus: ReadonlySet<string>,
): DiffFile[] {
  const head: DiffFile[] = [];
  const tail: DiffFile[] = [];
  for (const f of scopedFiles) (focus.has(f.path) ? head : tail).push(f);
  return [...head, ...tail];
}

/**
 * Stable partition putting call-site groups rooted at a delta file first.
 * `transitiveCallSites` groups by package root and appends cross-package-only
 * groups last, which can bury delta exports behind unchanged files before the
 * rendered character cap applies. `focusPaths` must use the same
 * (cwd-relative) path form as `group.root.file`.
 */
export function prioritizeDeltaCallSiteGroups(
  groups: readonly CallSiteGroup[],
  focusPaths: ReadonlySet<string>,
): CallSiteGroup[] {
  const head: CallSiteGroup[] = [];
  const tail: CallSiteGroup[] = [];
  for (const g of groups) {
    (g.root && focusPaths.has(g.root.file) ? head : tail).push(g);
  }
  return [...head, ...tail];
}

/**
 * Unambiguous call-site bundle cache key. A JSON tuple keeps the boundary
 * between scoped and focus paths explicit, so no file name can make a full
 * run collide with a delta run. `focusPaths` is `undefined` for full scope.
 */
export function callSiteCacheKey(
  harnessCwd: string,
  prefix: string,
  scopedPaths: readonly string[],
  focusPaths?: readonly string[],
): string {
  return JSON.stringify([
    harnessCwd,
    prefix,
    scopedPaths,
    focusPaths ? [...focusPaths].sort() : null,
  ]);
}

/** Refcounted `pr.diff` shared via {@link ReviewRunCache.diffFiles}. */
export type SharedDiffFile = {
  readonly path: string;
  refs: number;
};

/** A held reference to a `pr.diff` file; `release()` is idempotent. */
export type DiffFileLease = {
  readonly path: string;
  readonly release: () => void;
};

/**
 * Acquire a `pr.diff` for `files`. With a run cache, reviewers, ensemble legs,
 * and verify passes rendering byte-identical diffs share one file, removed
 * when the last holder releases it (or on {@link ReviewRunCache.dispose}).
 * Without a run cache, each call owns a private temp file.
 */
export function acquireDiffFile(
  files: readonly DiffFile[],
  logger: Logger,
  runCache?: ReviewRunCache,
): DiffFileLease {
  const shared = runCache?.diffFiles;
  if (!shared) {
    const path = writeDiffFile(files, logger);
    let released = false;
    return {
      path,
      release: () => {
        if (released) return;
        released = true;
        removeDiffFile(path);
      },
    };
  }
  const content = renderDiff(files);
  const key = createHash("sha256").update(content).digest("hex");
  let entry = shared.get(key);
  if (!entry || !existsSync(entry.path)) {
    entry = { path: writeDiffContent(content, files.length, logger), refs: 0 };
    shared.set(key, entry);
  }
  const held = entry;
  held.refs += 1;
  let released = false;
  return {
    path: held.path,
    release: () => {
      if (released) return;
      released = true;
      held.refs -= 1;
      if (held.refs > 0) return;
      if (shared.get(key) === held) shared.delete(key);
      // A failed unlink is retried by ReviewRunCache.dispose().
      if (!tryRemoveDiffDir(held.path)) {
        runCache?.pendingDiffCleanup?.add(held.path);
      }
    },
  };
}

/**
 * Remove the `loupe-diff-*` temp directory holding `diffPath`. Returns true
 * when the directory is gone (or was never ours), false on a failed unlink.
 */
function tryRemoveDiffDir(diffPath: string): boolean {
  const dir = dirname(diffPath);
  if (!basename(dir).startsWith("loupe-diff-")) return true;
  try {
    rmSync(dir, { recursive: true, force: true });
    return true;
  } catch {
    return !existsSync(dir);
  }
}

/** Remove the throwaway temp directory created by {@link writeDiffFile}. */
export function removeDiffFile(diffPath: string | undefined): void {
  if (!diffPath) return;
  // Best-effort cleanup of temp directory.
  tryRemoveDiffDir(diffPath);
}

/** Max synthesized patch size (chars) so giant generated files do not blow memory. */
export const MAX_SYNTHESIZED_PATCH_CHARS = 200_000;
const GIT_DIFF_MAX_BUFFER = 4 * 1024 * 1024;
const GIT_DIFF_TIMEOUT_MS = 15_000;
const DEFAULT_SYNTHESIZE_PATCH_CONCURRENCY = 8;
const SAFE_GIT_REV_RE = /^[0-9a-zA-Z._/@^{}~-]+$/;

function isSafeGitRev(rev: string | undefined): rev is string {
  return Boolean(
    rev && rev.length > 0 && !rev.startsWith("-") && SAFE_GIT_REV_RE.test(rev),
  );
}

function runGitDiffAsync(
  args: readonly string[],
  cwd: string,
  maxBuffer = GIT_DIFF_MAX_BUFFER,
  token?: string,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      "git",
      args,
      {
        cwd,
        env: minimalGitEnv(token),
        encoding: "utf8",
        maxBuffer,
        timeout: GIT_DIFF_TIMEOUT_MS,
      },
      (err, stdout) => {
        if (err) {
          resolve(undefined);
          return;
        }
        resolve(stdout);
      },
    );
  });
}

function selectTargetFileDiffSection(
  rawDiff: string,
  targetPath: string | undefined,
): string {
  if (!targetPath) return rawDiff;
  const sections = rawDiff.split(/(?=^diff --git )/m).filter(Boolean);
  if (sections.length <= 1) return rawDiff;
  const matching = sections.find(
    (section) =>
      section.includes(`\n+++ b/${targetPath}\n`) ||
      section.includes(`\n+++ "b/${targetPath}"\n`) ||
      section.includes(`\nrename to ${targetPath}\n`),
  );
  return matching ?? rawDiff;
}

function extractPatchFromGitDiff(
  rawDiff: string,
  maxPatchChars: number,
  targetPath?: string,
): string | undefined {
  if (!rawDiff || rawDiff.includes("\0")) return undefined;
  const normalized = selectTargetFileDiffSection(
    rawDiff.replace(/\r\n/g, "\n"),
    targetPath,
  );
  if (
    /^Binary files /m.test(normalized) ||
    /^GIT binary patch$/m.test(normalized)
  ) {
    return undefined;
  }
  const lines = normalized.endsWith("\n")
    ? normalized.slice(0, -1).split("\n")
    : normalized.split("\n");
  const hunkStart = lines.findIndex((line) => line.startsWith("@@ "));
  if (hunkStart < 0) return undefined;
  const patch = lines.slice(hunkStart).join("\n");
  if (!patch || patch.length > maxPatchChars) return undefined;
  return patch;
}

async function resolveLocalBaseSha(
  workdir: string,
  baseSha: string | undefined,
  headSha: string,
  runGit: (
    args: readonly string[],
    cwd: string,
  ) => string | undefined | Promise<string | undefined>,
): Promise<string | undefined> {
  if (baseSha !== undefined) {
    if (!isSafeGitRev(baseSha)) return undefined;
    const out = await runGit(["merge-base", baseSha, headSha], workdir);
    const sha = out?.trim();
    return isSafeGitRev(sha) && sha !== headSha ? sha : undefined;
  }
  const envBase = process.env["GITHUB_BASE_REF"]?.trim();
  if (!envBase) return undefined;
  const candidates = [`origin/${envBase}`, envBase];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (!isSafeGitRev(candidate) || seen.has(candidate)) continue;
    seen.add(candidate);
    const out = await runGit(["merge-base", candidate, headSha], workdir);
    const sha = out?.trim();
    if (isSafeGitRev(sha) && sha !== headSha) return sha;
  }
  return undefined;
}

export type SynthesizeMissingPatchesOptions = {
  readonly workdir: string;
  readonly baseSha?: string;
  readonly headSha: string;
  readonly token?: string;
  readonly maxPatchChars?: number;
  readonly logger?: Logger;
  /** Bounded concurrency for local `git diff` subprocesses (default 8). */
  readonly concurrency?: number;
  /** Optional per-run memoization map shared across concurrent reviewers. */
  readonly cache?: Map<string, Promise<string | undefined>>;
  /** Optional injectable git runner for unit testing. */
  readonly runGit?: (
    args: readonly string[],
    cwd: string,
  ) => string | undefined | Promise<string | undefined>;
};

/**
 * Synthesize unified diff patches locally via async `git diff` with bounded
 * concurrency and per-path memoization for changed files where GitHub
 * `pulls.listFiles` omitted `patch` (typically large text files).
 * Skips binary files, caps each synthesized patch at `maxPatchChars` (default
 * 200,000), and fails open on shallow clones or missing git history.
 */
export async function synthesizeMissingPatches(
  files: readonly DiffFile[],
  opts: SynthesizeMissingPatchesOptions,
): Promise<readonly DiffFile[]> {
  const missingIndices: number[] = [];
  for (let i = 0; i < files.length; i += 1) {
    if (files[i]?.patch === undefined) missingIndices.push(i);
  }
  if (missingIndices.length === 0) return files;
  if (!isSafeGitRev(opts.headSha) || opts.headSha === "working-tree") {
    return files;
  }
  const runGit =
    opts.runGit ??
    ((args, cwd) =>
      runGitDiffAsync(args, cwd, GIT_DIFF_MAX_BUFFER, opts.token));
  const memo = opts.cache ?? new Map<string, Promise<string | undefined>>();
  const baseCacheKey = `${opts.workdir}\0merge-base\0${opts.baseSha ?? `env:${process.env["GITHUB_BASE_REF"]?.trim() ?? ""}`}\0${opts.headSha}`;
  let basePromise = opts.runGit ? undefined : memo.get(baseCacheKey);
  if (!basePromise) {
    basePromise = resolveLocalBaseSha(
      opts.workdir,
      opts.baseSha,
      opts.headSha,
      runGit,
    );
    if (!opts.runGit) {
      memo.set(baseCacheKey, basePromise);
      const trackedBase = basePromise;
      void trackedBase.catch(() => {
        if (memo.get(baseCacheKey) === trackedBase) memo.delete(baseCacheKey);
      });
    }
  }
  const baseRef = await basePromise;
  if (!baseRef) return files;

  const maxPatchChars = opts.maxPatchChars ?? MAX_SYNTHESIZED_PATCH_CHARS;
  const concurrency = Math.max(
    1,
    Math.floor(opts.concurrency ?? DEFAULT_SYNTHESIZE_PATCH_CONCURRENCY),
  );
  const out: DiffFile[] = [...files];
  let synthesized = 0;
  let cursor = 0;

  const synthesizeFile = (file: DiffFile): Promise<string | undefined> => {
    const key = `${opts.workdir}\0${baseRef}\0${opts.headSha}\0${file.previousPath ?? ""}\0${file.path}\0${maxPatchChars}`;
    const cached = memo.get(key);
    if (cached) return cached;
    const isRename = Boolean(
      file.previousPath && file.previousPath !== file.path,
    );
    const diffArgs =
      isRename && file.previousPath
        ? [
            "--literal-pathspecs",
            "diff",
            "--no-ext-diff",
            "-M",
            "-U3",
            `${baseRef}..${opts.headSha}`,
            "--",
            file.previousPath,
            file.path,
          ]
        : [
            "--literal-pathspecs",
            "diff",
            "--no-ext-diff",
            "-U3",
            `${baseRef}..${opts.headSha}`,
            "--",
            file.path,
          ];
    const pending = Promise.resolve(runGit(diffArgs, opts.workdir)).then(
      (raw) =>
        raw
          ? extractPatchFromGitDiff(raw, maxPatchChars, file.path)
          : undefined,
    );
    memo.set(key, pending);
    void pending.catch(() => {
      if (memo.get(key) === pending) memo.delete(key);
    });
    return pending;
  };

  const workerCount = Math.min(concurrency, missingIndices.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < missingIndices.length) {
        const idx = missingIndices[cursor];
        cursor += 1;
        if (idx === undefined) break;
        const file = files[idx];
        if (!file) continue;
        const patch = await synthesizeFile(file);
        if (!patch) continue;
        synthesized += 1;
        out[idx] = {
          path: file.path,
          patch,
          ...(file.previousPath ? { previousPath: file.previousPath } : {}),
        };
      }
    }),
  );

  if (synthesized > 0) {
    opts.logger?.info("Synthesized missing file patches from local git diff", {
      synthesized,
    });
  }
  return synthesized > 0 ? out : files;
}

function stripNullSections(raw: string): string | undefined {
  if (!raw.includes("\0")) return raw.trim() ? raw : undefined;
  const sections = raw.split(/(?=^diff --git )/m).filter(Boolean);
  const kept: string[] = [];
  for (const section of sections) {
    if (!section.includes("\0")) {
      kept.push(section);
      continue;
    }
    const paths = extractDiffSectionPaths(section);
    // Only strip NUL-containing sections for shard-excluded artifacts. If any
    // reviewable focus file's delta section contains NUL bytes, fail safe to
    // `undefined` so `shouldShardReview` never under-sizes it relative to the
    // full diff charged by `partitionFilesIntoShards`.
    if (
      paths.size === 0 ||
      [...paths].some((p) => !isShardExcludedDiffPath(p))
    ) {
      return undefined;
    }
  }
  const clean = kept.join("");
  return clean.trim() ? clean : undefined;
}

async function cachedEnsureGitCommit(
  cwd: string,
  sha: string,
  opts?: {
    readonly token?: string;
    readonly fallbackRef?: string;
    readonly runCache?: ReviewRunCache;
  },
): Promise<boolean> {
  const cache = opts?.runCache?.gitCommits;
  if (!cache) {
    return ensureGitCommitAsync(cwd, sha, {
      ...(opts?.token ? { token: opts.token } : {}),
      ...(opts?.fallbackRef ? { fallbackRef: opts.fallbackRef } : {}),
    });
  }
  const key = `${cwd}\0${sha.toLowerCase()}`;
  const existing = cache.get(key);
  if (existing) return existing;
  const promise = ensureGitCommitAsync(cwd, sha, {
    ...(opts?.token ? { token: opts.token } : {}),
    ...(opts?.fallbackRef ? { fallbackRef: opts.fallbackRef } : {}),
  })
    .then((ok) => {
      if (!ok && cache.get(key) === promise) {
        cache.delete(key);
      }
      return ok;
    })
    .catch((err) => {
      if (cache.get(key) === promise) {
        cache.delete(key);
      }
      throw err;
    });
  cache.set(key, promise);
  return promise;
}

async function cachedResolveGitFileModes(
  cwd: string,
  rev: string,
  paths: readonly string[],
  token: string | undefined,
  runCache?: ReviewRunCache,
  canonicalAllPaths?: readonly string[],
): Promise<Map<string, string>> {
  if (paths.length === 0) return new Map();
  const cache = runCache?.gitFileModes;
  if (!cache) {
    return resolveGitFileModesAsync(cwd, rev, paths, token);
  }
  const hasCanonical =
    canonicalAllPaths !== undefined && canonicalAllPaths.length > 0;
  const queryPaths = hasCanonical ? canonicalAllPaths : paths;
  const key = hasCanonical
    ? `${cwd}\0${rev.toLowerCase()}`
    : `${cwd}\0${rev.toLowerCase()}\0${createHash("sha256")
        .update([...queryPaths].sort().join("\0"))
        .digest("hex")}`;
  let pending = cache.get(key);
  if (!pending) {
    pending = resolveGitFileModesAsync(cwd, rev, queryPaths, token)
      .then((modes) => {
        if (modes.size === 0 && cache.get(key) === pending) {
          cache.delete(key);
        }
        return modes;
      })
      .catch((err) => {
        if (cache.get(key) === pending) {
          cache.delete(key);
        }
        throw err;
      });
    cache.set(key, pending);
  }
  return pending;
}

async function computeIncrementalDeltaDiff(
  workdir: string,
  priorSha: string,
  headSha: string,
  focusPaths: readonly string[],
  opts?: {
    readonly token?: string;
    readonly pullNumber?: number;
    readonly runCache?: ReviewRunCache;
  },
): Promise<string | undefined> {
  if (
    !isSafeGitRev(priorSha) ||
    !isSafeGitRev(headSha) ||
    focusPaths.length === 0
  ) {
    return undefined;
  }
  const [hasPrior, hasHead] = await Promise.all([
    cachedEnsureGitCommit(workdir, priorSha, {
      token: opts?.token,
      runCache: opts?.runCache,
    }),
    cachedEnsureGitCommit(workdir, headSha, {
      token: opts?.token,
      ...(opts?.pullNumber
        ? { fallbackRef: `refs/pull/${opts.pullNumber}/head` }
        : {}),
      runCache: opts?.runCache,
    }),
  ]);
  if (!hasPrior || !hasHead) {
    return undefined;
  }
  const runForPaths = (paths: readonly string[]) =>
    runGitDiffAsync(
      [
        "--literal-pathspecs",
        "diff",
        "--no-ext-diff",
        "-U3",
        `${priorSha}..${headSha}`,
        "--",
        ...paths,
      ],
      workdir,
      GIT_DIFF_MAX_BUFFER,
      opts?.token,
    );
  let raw = await runForPaths(focusPaths);
  // If a huge lockfile/generated file in `focusPaths` blew GIT_DIFF_MAX_BUFFER,
  // retry with only non-excluded paths so code files still get a delta diff.
  if (!raw) {
    const sizedPaths = focusPaths.filter((p) => !isShardExcludedDiffPath(p));
    if (sizedPaths.length > 0 && sizedPaths.length < focusPaths.length) {
      raw = await runForPaths(sizedPaths);
    }
  }
  if (!raw) return undefined;
  return stripNullSections(raw);
}

export type SharedVerifiedFindingOutcome =
  | {
      readonly status: "confirmed";
      readonly finding: Finding;
      readonly verifyModel?: string;
      readonly verifyHarness?: string;
    }
  | {
      readonly status: "rejected";
      readonly verifyModel?: string;
      readonly verifyHarness?: string;
    }
  | {
      readonly status: "unusable";
    };

export type SharedVerifiedFindingSlot = {
  readonly headSha: string;
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly finding: Finding;
  readonly verifiedAsBlocker: boolean;
  readonly verifierKey: string;
  readonly promise: Promise<SharedVerifiedFindingOutcome>;
};

export type SharedTypeCheckFollowUpResult = {
  readonly inline: readonly Finding[];
  readonly concerns: readonly Concern[];
  readonly dropped: readonly Note[];
  readonly failed: boolean;
};

/**
 * Ephemeral per-run cache shared across concurrent reviewers within a single
 * orchestrator run. Stores in-flight Promises so concurrent reviewers coalesce
 * onto a single computation (rejected promises are evicted so transient errors
 * never poison subsequent callers).
 *
 * SAFETY INVARIANT: Never cache `checkPublishable`, `checkPrOpen`, or any live
 * head-freshness check here; those must remain live GitHub reads.
 */
export type ReviewRunCache = {
  readonly callSites: Map<string, Promise<string>>;
  readonly callSiteData?: Map<
    string,
    Promise<{
      readonly exports: readonly ChangedExport[];
      readonly sites: ReadonlyMap<string, readonly CallSite[]>;
      readonly groups?: readonly CallSiteGroup[];
      readonly includedCount?: number;
    }>
  >;
  /** Per-file and per-symbol callsite cache shared across reviewers with different file globs. */
  readonly callSitesCache?: CallSitesCache;
  readonly formalSpecs: Map<string, Promise<readonly FormalSpecHit[]>>;
  readonly everystateRuns?: Map<string, Promise<string | undefined>>;
  readonly typeChecks?: Map<string, Promise<RawTypeCheck>>;
  readonly synthesizedPatches?: Map<string, Promise<string | undefined>>;
  readonly deltas: Map<string, Promise<Set<string>>>;
  readonly detailedDeltas?: Map<string, Promise<ChangedFilesBetweenResult>>;
  readonly deltaDiffs?: Map<string, Promise<string | undefined>>;
  readonly hotspots: Map<string, Promise<string>>;
  readonly hotspotsData?: Map<string, Promise<readonly FileHotspot[]>>;
  /**
   * Read-only `find_files` / `grep_files` scan cache shared by `pi` sessions
   * over the same immutable PR checkout. Never used for mutable sessions.
   */
  readonly piScanCache?: PiScanCache;
  /** Refcounted shared `pr.diff` files keyed by SHA-256 of the rendered diff. */
  readonly diffFiles?: Map<string, SharedDiffFile>;
  /**
   * Canonical PR diff leases retained across the lifetime of the run (released
   * in `dispose()`) so sequential or concurrent `shared-prefix` reviewers reuse
   * the exact same `pr.diff` path on disk.
   */
  readonly canonicalDiffLeases?: Map<string, DiffFileLease>;
  /** Released `pr.diff` paths whose unlink failed; retried by `dispose()`. */
  readonly pendingDiffCleanup?: Set<string>;
  /**
   * Run-scoped registry of findings already verified (or currently mid-verify)
   * on the same head SHA so sibling reviewers skip duplicate verification calls
   * for identical findings.
   */
  readonly verifiedFindings?: SharedVerifiedFindingSlot[];
  /**
   * Memoized type-check diagnostic follow-up passes keyed by
   * `(headSha, cwd, verifyCommand, sha256(report))` so sibling reviewers seeing
   * identical diagnostics run the follow-up LLM pass once instead of N times.
   */
  readonly typeCheckFollowUps?: Map<
    string,
    Promise<SharedTypeCheckFollowUpResult>
  >;
  /**
   * Startup snapshot of resolved Loupe threads per PR
   * (`owner/repo#number`), used ONLY as read-only prompt context. Post-review
   * publish, reconciliation, and dismissal paths always query live state.
   */
  readonly resolvedThreads?: Map<string, Promise<OpenLoupeFinding[]>>;
  /**
   * Startup snapshot of open/unresolved Loupe threads per PR
   * (`owner/repo#number`), including pagination truncation status, used by
   * the patch-id skip guard so files with open threads (or truncated scans)
   * are never skipped.
   */
  readonly openThreads?: Map<
    string,
    Promise<{
      readonly findings: readonly OpenLoupeFinding[];
      readonly truncated: boolean;
    }>
  >;
  /**
   * Resolved PR merge-base SHAs (`owner/repo:baseSha:headSha`), memoized
   * across reviewers in one run so patch-id skip compares actual merge bases
   * rather than base branch tips.
   */
  readonly mergeBaseShas?: Map<string, Promise<string | undefined>>;
  /**
   * Memoized local git commit availability (`cwd\0sha`) shared across
   * concurrent reviewers so identical `cat-file`/`fetch` subprocesses run once.
   */
  readonly gitCommits?: Map<string, Promise<boolean>>;
  /**
   * Memoized `git ls-tree` file mode maps (`cwd\0rev`) shared across
   * concurrent reviewers so identical tree scans run once per PR head.
   */
  readonly gitFileModes?: Map<string, Promise<Map<string, string>>>;
  /**
   * Shared per-(harness, model) concurrency limiters for sharded reviews so
   * concurrent reviewers do not stampede a single model provider.
   */
  readonly shardLimiters?: Map<string, ConcurrencyLimiter>;
  /**
   * Optional run-scoped coordinator that fires at most one shared-prefix
   * pre-warm call per unique `(harness, model, sharedPrefixHash)` shared by
   * `>= 2` concurrent sessions across reviewers and shards.
   */
  readonly prewarmCoordinator?: PrefixPrewarmCoordinator;
  /**
   * Drop retained scan results and remove idle shared temp files. Never
   * deletes a `pr.diff` still leased by a running reviewer or verifier.
   */
  readonly dispose?: () => void;
};

export function createReviewRunCache(): ReviewRunCache {
  const piScanCache = createPiScanCache();
  const diffFiles = new Map<string, SharedDiffFile>();
  const canonicalDiffLeases = new Map<string, DiffFileLease>();
  const pendingDiffCleanup = new Set<string>();
  return {
    callSites: new Map(),
    callSiteData: new Map(),
    callSitesCache: createCallSitesCache(),
    formalSpecs: new Map(),
    everystateRuns: new Map(),
    typeChecks: new Map(),
    synthesizedPatches: new Map(),
    deltas: new Map(),
    detailedDeltas: new Map(),
    deltaDiffs: new Map(),
    hotspots: new Map(),
    hotspotsData: new Map(),
    piScanCache,
    diffFiles,
    canonicalDiffLeases,
    pendingDiffCleanup,
    verifiedFindings: [],
    typeCheckFollowUps: new Map(),
    resolvedThreads: new Map(),
    openThreads: new Map(),
    mergeBaseShas: new Map(),
    gitCommits: new Map(),
    gitFileModes: new Map(),
    shardLimiters: new Map(),
    // Removes only idle shared files: a sibling still holding a lease (for
    // example after an early Promise.all rejection) keeps its `pr.diff`, and
    // its own release() deletes the file once the last holder finishes.
    dispose: () => {
      for (const lease of canonicalDiffLeases.values()) {
        lease.release();
      }
      canonicalDiffLeases.clear();
      for (const [key, entry] of diffFiles) {
        if (entry.refs > 0) continue;
        diffFiles.delete(key);
        if (!tryRemoveDiffDir(entry.path)) pendingDiffCleanup.add(entry.path);
      }
      // Entries leave the set only once their directory is actually gone.
      for (const path of pendingDiffCleanup) {
        if (tryRemoveDiffDir(path)) pendingDiffCleanup.delete(path);
      }
      piScanCache.clear();
    },
  };
}

/**
 * Acquire (and retain for the lifetime of `runCache`, released by `dispose()`)
 * a single canonical PR diff file so concurrent and sequential `shared-prefix`
 * reviewers receive the exact same temp file path on disk.
 */
export function retainCanonicalDiffFile(
  files: readonly DiffFile[],
  logger: Logger,
  runCache?: ReviewRunCache,
): DiffFileLease {
  if (!runCache?.canonicalDiffLeases) {
    return acquireDiffFile(files, logger, runCache);
  }
  const key = createHash("sha256").update(renderDiff(files)).digest("hex");
  let retained = runCache.canonicalDiffLeases.get(key);
  if (!retained || !existsSync(retained.path)) {
    retained = acquireDiffFile(files, logger, runCache);
    runCache.canonicalDiffLeases.set(key, retained);
  }
  // Retained for the lifetime of `runCache` (released by `runCache.dispose()`),
  // so individual callers' `finally` blocks do not delete it out from under
  // sequential reviewers sharing the same canonical PR diff path.
  return {
    path: retained.path,
    release: () => {},
  };
}

/**
 * Coalesce concurrent async work in a Promise-valued Map. Inserts synchronously
 * before awaiting and evicts on rejection so transient failures never poison
 * the cache.
 */
function getOrCachePromise<V>(
  cache: Map<string, Promise<V>> | undefined,
  key: string,
  compute: () => Promise<V>,
): Promise<V> {
  const existing = cache?.get(key);
  if (existing) return existing;
  let promise: Promise<V>;
  try {
    promise = compute();
  } catch (err) {
    return Promise.reject(err);
  }
  if (!cache) return promise;
  cache.set(key, promise);
  promise.catch(() => {
    if (cache.get(key) === promise) {
      cache.delete(key);
    }
  });
  return promise;
}

/** Default globs that determine whether a reviewer's scoped files need `verifyCommand`. */
export const DEFAULT_VERIFY_COMMAND_GLOBS: readonly string[] = [
  "**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}",
  "**/tsconfig*.json",
  "tsconfig*.json",
  "**/package.json",
  "package.json",
];

/**
 * Filter repo-relative paths with the same `dirs`/`include`/`exclude` rules as
 * {@link produceReview}. Exported so orchestrators can scope-gate preflight work.
 */
export function filterScopedPaths(
  paths: readonly string[],
  scope: {
    readonly dirs?: readonly string[];
    readonly include?: readonly string[];
    readonly exclude?: readonly string[];
  },
): string[] {
  const dirs = (scope.dirs ?? [])
    .map((d) => d.replace(/^\/+|\/+$/g, ""))
    .filter(Boolean);
  const prefixes = dirs.map((d) => `${d}/`);
  const include = scope.include
    ? picomatch([...scope.include], { dot: true })
    : undefined;
  const exclude = scope.exclude
    ? picomatch([...scope.exclude], { dot: true })
    : undefined;
  return paths.filter((path) => {
    if (prefixes.length > 0 && !prefixes.some((p) => path.startsWith(p))) {
      return false;
    }
    if (include && !include(path)) return false;
    if (exclude && exclude(path)) return false;
    return true;
  });
}

/**
 * Return true when at least one scoped path matches the configured
 * `verifyCommandGlobs` (or {@link DEFAULT_VERIFY_COMMAND_GLOBS} when unset).
 */
export function shouldRunVerifyCommand(
  scopedPaths: readonly string[],
  verifyCommandGlobs?: readonly string[],
): boolean {
  if (scopedPaths.length === 0) return false;
  const globs =
    verifyCommandGlobs && verifyCommandGlobs.length > 0
      ? [...verifyCommandGlobs]
      : [...DEFAULT_VERIFY_COMMAND_GLOBS];
  const match = picomatch(globs, { dot: true });
  return scopedPaths.some((p) => match(p));
}

export * from "./types";
export * from "./diff";
export * from "./prompt";
export * from "./parse";
export * from "./validate";
export * from "./github";
export * from "./ensemble";
export * from "./callsites";
export * from "./diagram";
export * from "./env";
export * from "./formal";
export * from "./markdown-enrich";
export * from "./scorecard";
export * from "./paths";
export * from "./precedents";
export * from "./local";
export * from "./fingerprint";
export * from "./threads";
export * from "./fix";
export * from "./eval";
export * from "./graduation";
export * from "./hotspots";
export * from "./check-run";
export * from "./shard";
export * from "./patch-id";
export * from "./prewarm";

export { resolveEffectiveCacheRetention };
export type { PromptCacheRetention };

/** Options shared by GitHub PR review and local shift-left review. */
export type CommonReviewRequest = {
  readonly harness: Harness;
  readonly workdir: string;
  /**
   * Whether `workdir` actually matches the diff head being reviewed (default true).
   * Set false when PR-head checkout failed so neither the primary review nor the
   * verifier, call-site scanner, formal-spec scanner, or skill loader reads stale
   * base-branch files.
   */
  readonly checkoutValid?: boolean;
  /**
   * Optional commit SHA that the caller verified `workdir` against. When set
   * and `pull.headSha` differs (for example, the PR advanced between CLI
   * preflight and `fetchPullContext`), `checkoutValid` is treated as `false`
   * so local tools never read a stale checkout.
   */
  readonly verifiedHeadSha?: string;
  /** Secrets to inject into the harness subprocess (e.g. ANTHROPIC_API_KEY). */
  readonly harnessEnv: Record<string, string>;
  /** whip provider/model catalog to materialize into a throwaway WHIP_HOME. */
  readonly whipConfig?: WhipConfig;
  /** Convention doc paths to pull from the target repo, in priority order. */
  readonly conventionPaths: readonly string[];
  /**
   * Restrict the review to one or more repo directories (e.g. ["inference",
   * "elixir_engine"]). Only changed files under them are reviewed and
   * convention docs are read from each. With one dir the harness runs inside
   * it; with several it runs at the repo root so the agent sees every dir.
   */
  readonly dirs?: readonly string[];
  /** Model id passed to the harness (e.g. "moonshotai/kimi-k3.1-pro"). */
  readonly model?: string;
  /**
   * Reasoning effort, passed to the harness natively and noted in the prompt.
   * Omitted: the harness's own default applies and no note is added.
   */
  readonly reasoning?: ReasoningEffort;
  /**
   * Opt-in: a shell command (e.g. `bunx tsc --noEmit`) run once in the checkout
   * before an agentic review, whose output is injected as ground truth so the
   * model can confirm/refute type-dependent findings against the real compiler.
   * MUST originate from the base-controlled workflow env or local CLI, never
   * from PR-head config. Unset = no type-check context.
   */
  readonly verifyCommand?: string;
  /**
   * Optional file globs that gate when `verifyCommand` is awaited for a
   * reviewer. Defaults to TS/JS extensions, `tsconfig*.json`, and
   * `package.json`. Reviewers whose scoped files do not match skip waiting on
   * `verifyCommand`.
   */
  readonly verifyCommandGlobs?: readonly string[];
  /**
   * Max rendered unified diff length (chars) to inline directly into agentic
   * user prompts (default 60,000). Set to 0 to always use file-list + pointer.
   */
  readonly inlineDiffMaxChars?: number;
  /**
   * Automatic review sharding for large PRs (enabled by default). Set `false`
   * to disable, or pass an options object to override thresholds/concurrency.
   */
  readonly sharding?: ShardingConfig;
  /**
   * Incremental review controls (rebase-immune `git patch-id --stable` skip
   * mode: `"off" | "shadow" | "on"`). Defaults to `"shadow"`.
   */
  readonly incremental?: IncrementalConfig;
  /** Custom reviewer guidance replacing the default; contract is still appended. */
  readonly guidance?: string;
  /** True when `guidance`/`pathInstructions` came from an untrusted PR-modified file and must be fenced. */
  readonly untrustedGuidance?: boolean;
  /** Named reviewer profile; labels the review (e.g. "migrations"). */
  readonly reviewerName?: string;
  /** Only review changed files matching these globs (in addition to dirs). */
  readonly include?: readonly string[];
  /** Exclude changed files matching these globs. */
  readonly exclude?: readonly string[];
  /**
   * Only run this reviewer when at least one in-scope changed file matches one
   * of these globs. Unlike `include`, when triggered the reviewer still sees
   * ALL its in-scope files (ideal for cross-cutting reviewers like
   * rollout-separation that need full PR context only when migrations change).
   */
  readonly whenChanged?: readonly string[];
  /** Let the harness use tools to explore the checkout (needs a real workdir). */
  readonly agentic?: boolean;
  /** Noise profile: quiet (blockers) | chill (default) | assertive (all). */
  readonly profile?: Profile;
  /** Per-glob extra review instructions applied to matching changed files. */
  readonly pathInstructions?: readonly { glob: string; instruction: string }[];
  /**
   * Raw learned-precedents Markdown pre-loaded from the trusted base checkout.
   * Filtered per run to `global`/`*` plus sections matching the changed paths.
   */
  readonly precedentsText?: string;
  /**
   * Optional precedents file path relative to `workdir`, used only when
   * `precedentsText` is omitted and `checkoutValid` is true.
   */
  readonly precedentsFile?: string;
  /**
   * Compute git churn/fix/revert hotspots for changed files and attach
   * high/elevated risk files to the review prompt (default true when checkoutValid).
   */
  readonly hotspots?: boolean;
  /**
   * Raw incident/postmortem memory Markdown pre-loaded from the trusted base
   * checkout. Filtered per run to `global`/`*` plus sections matching changed paths.
   */
  readonly incidentMemoryText?: string;
  /**
   * Optional incident memory file path relative to `workdir`, used only when
   * `incidentMemoryText` is omitted and `checkoutValid` is true.
   */
  readonly incidentMemoryFile?: string;
  /** Second-opinion verification pass to drop false positives (default true). */
  readonly verify?: boolean;
  /** Optional harness override for the verification pass (defaults to `harness`). */
  readonly verifyHarness?: Harness;
  /** Optional credentials/env for `verifyHarness` (defaults to `harnessEnv`). */
  readonly verifyHarnessEnv?: Record<string, string>;
  /** Optional model override for the verification pass (cross-model verification). */
  readonly verifyModel?: string;
  /** Optional reasoning override for the verification pass. */
  readonly verifyReasoning?: ReasoningEffort;
  /** Optional turn cap for the verification pass (defaults to 6 when unset; explicit values are honored directly). */
  readonly verifyMaxTurns?: number;
  /**
   * Verification model routing strategy (`"default"` default, or
   * `"cross-family-non-blockers"` to keep blockers on `verifyModel` while
   * routing non-blocker minority findings to a different model family from the
   * ensemble).
   */
  readonly verifyRouting?: VerifyRouting;
  /**
   * Opt-in (default `false`): skip agentic verification only for non-blocker
   * findings with unanimous `>= 2`-leg cross-family ensemble agreement.
   * Blockers always still run through `verifyModel`.
   */
  readonly skipUnanimousVerifyForNonBlockers?: boolean;
  /**
   * Optional cheaper model for pure JSON syntax repair calls (both primary and
   * verification). Defaults to the originating leg or verifier model when unset.
   */
  readonly repairModel?: string;
  /** Optional PR-canonical file list shared across concurrent `shared-prefix` reviewers. */
  readonly canonicalFiles?: readonly DiffFile[];
  /** Optional pre-created PR-canonical diff file path shared across concurrent `shared-prefix` reviewers. */
  readonly canonicalDiffPath?: string;
  /** Optional pre-fetched repo conventions shared across concurrent reviewers. */
  readonly prefetchedConventions?: {
    readonly text: string;
    readonly found: readonly string[];
  };
  /** Optional per-run cache shared across concurrent reviewers for pre-flight work. */
  readonly runCache?: ReviewRunCache;
  /**
   * Run the review with several models (optionally with per-leg harness,
   * reasoning, and maxTurns overrides) and keep findings a majority of
   * distinct canonical models agree on; high-severity minority findings can be
   * promoted only when explicitly confirmed (`real: true`) by verification.
   * Needs >= 2 entries to take effect.
   */
  readonly ensembleModels?: readonly EnsembleModelInput[];
  /**
   * Skill docs to fold into the reviewer: paths (relative to the checkout) to a
   * SKILL.md or a skill directory (SKILL.md is appended). E.g.
   * ".agents/skills/i-have-adhd" to enforce that output style.
   */
  readonly skills?: readonly string[];
  /** Timezone label for the review's environment line (e.g. "PST"). */
  readonly timezone?: string;
  /** Cap on the agentic tool loop passed to the harness (default 10). */
  readonly maxTurns?: number;
  /** Optional discretionary context compaction trigger ceiling in tokens (harness default 64000). */
  readonly compactionMaxTokens?: number;
  /** Explicit invocation-level compactionMaxTokens override (wins over per-leg config). */
  readonly compactionMaxTokensOverride?: number;
  /**
   * Max inline comments per review (default 10). When there are more findings,
   * they are ranked by severity (blocker > warning > nit), the top ones go
   * inline, and the rest are listed in overflow.
   */
  readonly maxComments?: number;
  /** Append the always-on review procedure to the system prompt (default true). */
  readonly procedure?: boolean;
  /**
   * Send a stable prompt-cache key to the harness so the provider reuses the
   * cached system prefix across runs. Default true.
   */
  readonly promptCache?: boolean;
  /**
   * Prompt cache retention policy forwarded to harnesses that support it
   * (`"none" | "short" | "long"`). Overridden to `"none"` when `promptCache` is
   * `false`.
   */
  readonly cacheRetention?: PromptCacheRetention;
  /**
   * Prompt section layout mode (`"legacy"` default, or `"shared-prefix"` for
   * cross-reviewer / cross-shard KV prefix cache sharing).
   */
  readonly promptLayout?: PromptLayout;
  /**
   * Send one minimal warm-up call per unique `(model, sharedPrefixHash)` when
   * `>= 2` planned detector sessions share it. Defaults to `true` when
   * `promptLayout === "shared-prefix"`, `false` otherwise.
   */
  readonly prewarmPrefix?: boolean;
  /** Bounded wait timeout (ms) for shared-prefix pre-warm before parallel leg fan-out (default 25_000). */
  readonly prewarmWaitTimeoutMs?: number;
  /** Internal participant ID used with `runCache.prewarmCoordinator`. */
  readonly prewarmParticipantId?: string;
  /** Optional cancellation signal forwarded to active harness runs. */
  readonly signal?: AbortSignal;
  /**
   * Optional trace sink forwarded to every harness call this review makes
   * (its primary run, one-shot fallback, each ensemble model, and the
   * verification pass). When unset, no trace events are emitted.
   */
  readonly trace?: (event: HarnessTraceEvent) => void;
  readonly logger: Logger;
};

export type ReviewRequest = CommonReviewRequest & {
  /** Authenticated GitHub client; see makeOctokit. */
  readonly octokit: Octokit;
  readonly ref: PullRef;
  /** Optional GitHub token for ephemeral `git fetch` auth during local delta fallback. */
  readonly gitToken?: string;
  /** Compute and log the review without posting it to the PR. */
  readonly dryRun?: boolean;
  /** Optional pre-fetched PR context shared across concurrent reviewers. */
  readonly prefetchedPull?: PullContext;
  /** Optional pre-fetched resolved Loupe threads shared across concurrent reviewers. */
  readonly prefetchedResolved?: readonly OpenLoupeFinding[];
  /** Optional pre-fetched PR comment/review history for incremental lookups. */
  readonly prefetchedHistory?: PullHistory;
  /** Force a full review instead of the incremental delta since last review. */
  readonly full?: boolean;
  /** What to do with this reviewer's prior inline comments (default resolve). */
  readonly priorComments?: PriorComments;
  /** Post inline findings now, but let the caller aggregate the summary. */
  readonly deferSummary?: boolean;
  /**
   * Never dismiss stale `CHANGES_REQUESTED` reviews from this run. Set when
   * this reviewer is only part of the configured set (a `--reviewer` filter,
   * or one of several reviewers run sequentially), so a clean result here
   * cannot speak for reviewers that did not run.
   */
  readonly skipStaleReviewDismissal?: boolean;
  /**
   * The caller narrowed this reviewer's scope below its configured scope for
   * an ad-hoc run (e.g. CLI `--dir`). Such a partial run is never
   * authoritative for the PR: an empty filtered scope is reported as `not-run`
   * (never scope-cleared), prior unanchored blockers are carried forward, and
   * stale `CHANGES_REQUESTED` reviews are never dismissed.
   */
  /**
   * Optional scope isolating combined summaries, per-reviewer incremental
   * baselines, check runs, and stale-review dismissal across concurrent
   * workflows on the same PR (e.g. multi-subrepo monorepos).
   */
  readonly commentScope?: string;
  readonly scopeFiltered?: boolean;
  /**
   * When true, a publishability lookup error fails closed (skips publish as
   * `head-moved`) instead of failing open. Used when a proactive PR watcher or
   * termination latch is active.
   */
  readonly failClosedPublishability?: boolean;
};

export type LocalReviewRequest = CommonReviewRequest & {
  /** Pre-collected local diff context (shared across concurrent reviewers). */
  readonly diff?: LocalDiffContext;
  /** Base ref for branch diff when `diff` is omitted. */
  readonly base?: string;
  /** Diff staged changes (`git diff --cached`) when `diff` is omitted. */
  readonly staged?: boolean;
  /** Diff all uncommitted changes (`git diff HEAD`) when `diff` is omitted. */
  readonly uncommitted?: boolean;
};

export type ReviewResult = {
  readonly inlineCount: number;
  readonly droppedCount: number;
  readonly requestedChanges: boolean;
  readonly summary: string;
  readonly inline: readonly Finding[];
  /** Findings ranked out by the comment cap; listed collapsed in the summary. */
  readonly overflow: readonly Finding[];
  /** PR-level concerns not anchored to a single diff line. */
  readonly concerns?: readonly Concern[];
  readonly dropped: readonly Note[];
  /** Inline findings demoted to summary notes after GitHub rejected their anchor with HTTP 422. */
  readonly demotedBy422?: readonly Finding[];
  readonly diagnostics: ReviewDiagnostics;
  /** Rich per-reviewer Markdown used by the action's combined summary. */
  readonly summaryBody?: string;
  /** Present only when this run actually reviewed and published the PR head. */
  readonly reviewedHeadSha?: string;
  /**
   * Thread IDs this run cleared with a fresh reply stamped `reviewedHeadSha`
   * (`Verified fixed`, stranded-cleared, dismissal-superseded). Passed to
   * stale-review dismissal as `inRunClearedThreadIds`.
   */
  readonly clearedThreadIds?: readonly string[];
  /**
   * True when an empty-scope or no-delta sweep directly resolved or deleted
   * at least one stranded prior thread (even without posting a clearance reply).
   */
  readonly sweptStranded?: boolean;
  /** PR head SHA at which a stranded sweep cleared, resolved, or deleted threads. */
  readonly sweptHeadSha?: string;
  /**
   * Present when findings were computed but not published because the PR was no
   * longer safe to post onto (merged, closed, or the head moved since the review
   * started). The reviewer stays silent on GitHub rather than commenting on a
   * dead diff. See issue #39.
   */
  readonly skipped?: { readonly reason: SkipReason };
  /** True when the reviewer was skipped by a configured `skipTitlePatterns` rule. */
  readonly titleSkipped?: boolean;
  /**
   * True when no changed PR file remains in this reviewer's scope (or its
   * `whenChanged` trigger), e.g. after a revert. Distinct from a no-delta run
   * (in-scope files unchanged since the last review): prior findings for this
   * reviewer no longer apply, so its summary section is cleared.
   */
  readonly scopeCleared?: boolean;
  /**
   * True when a scope-cleared run came from an unmatched `whenChanged`
   * trigger. In-scope files may still be changed on the PR without having
   * been reviewed, so the persisted last-reviewed baseline is reset (not
   * advanced to this head): the next triggered run reviews every in-scope
   * file instead of a delta that would miss earlier changes.
   */
  readonly resetBaseline?: boolean;
  /**
   * True when `requestedChanges` was set only to back an in-place upgrade of
   * another reviewer's already-counted finding (adds no blocker of its own).
   */
  readonly requestedChangesBacksUpgrade?: boolean;
};

/** Default cap on inline comments posted per review; extras go to the summary. */
const DEFAULT_MAX_COMMENTS = 10;

const CLEAN_DIAGNOSTICS: ReviewDiagnostics = {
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
};

/**
 * A completed review that hasn't been posted yet - everything `postReview`
 * needs, captured during the produce phase so a caller can deduplicate across
 * reviewers before publishing. `empty` marks the no-op cases (no files in
 * scope, no incremental delta) that carry nothing to post.
 */
export type ProducedReview = {
  readonly reviewerName?: string;
  readonly commentScope?: string;
  readonly review: ReviewOutput;
  readonly inline: readonly Finding[];
  readonly uncertain: readonly Finding[];
  /** Findings ranked out by the comment cap; listed in the summary's collapsed section. */
  readonly overflow: readonly Finding[];
  /** The effective maxComments cap applied when ranking overflow out. */
  readonly commentCap?: number;
  readonly dropped: readonly Note[];
  readonly diagnostics: ReviewDiagnostics;
  /** PR head SHA to stamp in the marker. */
  readonly headSha: string;
  /** Prior reviewed SHA on incremental runs, used to render a re-review progress strip. */
  readonly priorSha?: string;
  /** Prior-comment cleanup scope (paths reassessed this run). */
  readonly refreshPaths: ReadonlySet<string>;
  /** Full PR file list at head (for stranded-thread sweeping). */
  readonly headPaths: ReadonlySet<string>;
  /** True when `headPaths` is incomplete (file list truncated); never sweep stranded threads then. */
  readonly headPathsTruncated?: boolean;
  /**
   * Partial (scope-filtered) run: the summary must carry forward this
   * reviewer's prior unanchored blockers instead of clearing them.
   */
  readonly preservePriorUnanchored?: boolean;
  /** Files in scope, for the stat line. */
  readonly fileCount: number;
  /** In-scope diff files for post-dedup blast-radius diagram generation. */
  readonly files?: readonly DiffFile[];
  /** Exported symbols changed in this scope (repo-relative paths). */
  readonly changedExports?: readonly ChangedExport[];
  /** Transitive call sites of changed exports (repo-relative paths). */
  readonly callSites?: ReadonlyMap<string, readonly CallSite[]>;
  /** Git churn hotspots for changed files. */
  readonly hotspots?: readonly FileHotspot[];
  /** Deterministic blast-radius Mermaid diagram when the reviewer did not emit one. */
  readonly blastRadius?: BlastRadiusDiagram;
  /** Validated checkout root for reading HEAD files when computing stable finding fingerprints. */
  readonly workdir?: string;
  /** Resolved Loupe threads fetched during produceReview, reused by publishReview. */
  readonly resolvedThreads?: readonly OpenLoupeFinding[];
  /** Findings suppressed by pre-verification dismissal filtering, retained for thread reconciliation. */
  readonly dismissedFindings?: readonly Finding[];
  /** Warnings trimmed by the pre-verification comment cap, retained for thread reconciliation only so existing open threads are not falsely resolved. */
  readonly preVerifyCappedFindings?: readonly Finding[];
  /**
   * Compact per-file `git patch-id --stable` state persisted alongside the
   * reviewer's summary marker on clean, non-degraded runs.
   */
  readonly patchState?: PersistedPatchState;
  /**
   * Non-truncated completed file patch-ids persisted on `truncatedLegs`-only
   * degraded runs so the next push can skip already-covered shards.
   */
  readonly partialPatchState?: PersistedPatchState;
  /** Consecutive turn-capped-only degraded streak stuck on the same baseline. */
  readonly truncatedStreak?: number;
  /** Advance `sha=` to `headSha` on a `truncatedLegs`-only degraded marker after hitting the replay cap. */
  readonly advanceDegradedCheckpoint?: boolean;
  /**
   * Ad-hoc scoped (`--dir`) run: publication refreshes and re-emits the latest
   * reviewer-wide checkpoint verbatim regardless of this scoped run's verdict.
   */
  readonly preserveScopedCheckpoint?: boolean;
  /** Nothing to post (no files in scope / no delta since last review). */
  readonly empty?: {
    readonly summary: string;
    /** No changed PR file remains in scope (vs. no delta since the last review). */
    readonly scopeCleared?: boolean;
    /** Scope-cleared by an unmatched `whenChanged` trigger; see {@link ReviewResult.resetBaseline}. */
    readonly resetBaseline?: boolean;
    /** Threads the scope-cleared or no-delta sweep cleared with a fresh `sha=`-stamped reply. */
    readonly clearedThreadIds?: readonly string[];
    /** True when the sweep directly resolved or deleted at least one stranded prior thread. */
    readonly sweptStranded?: boolean;
  };
};

/**
 * Apply the inline comment cap at result/publish time - after verification,
 * ensemble merge, and cross-reviewer dedupe have finalized the finding set -
 * so unique findings are only demoted once duplicates have had their chance
 * to vacate slots. Ranks by severity (blocker > warning > nit); ties keep
 * the incoming order. Findings beyond the cap are the `overflow`, listed
 * collapsed in the summary and still counted by the verdict and tallies.
 */
export function applyCommentCap(
  inline: readonly Finding[],
  cap: number,
  priorityFindings?: ReadonlySet<Finding>,
): { inline: readonly Finding[]; overflow: readonly Finding[] } {
  const priorityCount =
    priorityFindings && priorityFindings.size > 0
      ? inline.filter((f) => priorityFindings.has(f)).length
      : 0;
  const effectiveCap = Math.max(cap, priorityCount);
  if (inline.length <= effectiveCap) return { inline, overflow: [] };
  const ranked = [...inline].sort((a, b) => {
    const aPriority = priorityFindings?.has(a) ? 0 : 1;
    const bPriority = priorityFindings?.has(b) ? 0 : 1;
    if (aPriority !== bPriority) return aPriority - bPriority;
    return severityRank(a.severity) - severityRank(b.severity);
  });
  return {
    inline: ranked.slice(0, effectiveCap),
    overflow: ranked.slice(effectiveCap),
  };
}

/**
 * Build a {@link ReviewResult} from a produced review, optionally overriding
 * the inline findings and diagnostics (after cross-reviewer dedupe). The
 * requested-changes verdict is recomputed from the (possibly deduped) inline
 * set so a reviewer whose only blocker was a duplicate doesn't request changes.
 */
export function reviewResultFromProduced(
  produced: ProducedReview,
  inline: readonly Finding[] = produced.inline,
  diagnostics: ReviewDiagnostics = produced.diagnostics,
): ReviewResult {
  if (produced.empty) {
    return {
      inlineCount: 0,
      droppedCount: 0,
      requestedChanges: false,
      summary: produced.empty.summary,
      inline: [],
      overflow: [],
      concerns: [],
      dropped: [],
      diagnostics,
      // A scope-cleared run is a complete assessment of this head: no file is
      // in scope, so stale-review dismissal may consider it (freshness is
      // revalidated before every dismissal write).
      ...(produced.empty.scopeCleared
        ? { scopeCleared: true, reviewedHeadSha: produced.headSha }
        : {}),
      ...(produced.empty.scopeCleared && produced.empty.resetBaseline
        ? { resetBaseline: true }
        : {}),
      ...(produced.empty.clearedThreadIds &&
      produced.empty.clearedThreadIds.length > 0
        ? { clearedThreadIds: produced.empty.clearedThreadIds }
        : {}),
      ...(produced.empty.sweptStranded ? { sweptStranded: true } : {}),
      ...((produced.empty.clearedThreadIds?.length ?? 0) > 0 ||
      produced.empty.sweptStranded
        ? { sweptHeadSha: produced.headSha }
        : {}),
    };
  }
  const capped = applyCommentCap(
    inline,
    produced.commentCap ?? DEFAULT_MAX_COMMENTS,
  );
  const requestedChanges = [
    ...capped.inline,
    ...capped.overflow,
    ...produced.review.concerns,
  ].some((f) => f.severity === "blocker");
  return {
    inlineCount: capped.inline.length,
    droppedCount: produced.dropped.length,
    requestedChanges,
    summary: produced.review.summary,
    inline: capped.inline,
    overflow: capped.overflow,
    concerns: produced.review.concerns,
    dropped: produced.dropped,
    diagnostics: {
      ...diagnostics,
      cappedDropped: (diagnostics.cappedDropped ?? 0) + capped.overflow.length,
    },
  };
}

/** Options for {@link publishReview} that let a caller adjust what gets posted. */
export type PublishOptions = {
  readonly signal?: AbortSignal;
  /** Optional strict admission predicate (Option 1C) evaluated before each GitHub mutation. */
  readonly admitMutation?: () => boolean;
  /** Override inline findings (e.g. after cross-reviewer dedupe). */
  readonly inline?: readonly Finding[];
  /** Override diagnostics (e.g. with crossReviewerDropped filled in). */
  readonly diagnostics?: ReviewDiagnostics;
  /** What to do with prior inline comments (default resolve). */
  readonly priorComments?: PriorComments;
  /** Let a higher-level orchestrator publish one summary for all reviewers. */
  readonly deferSummary?: boolean;
  /** Pre-fetched resolved Loupe threads to avoid redundant GraphQL queries per reviewer. */
  readonly prefetchedResolved?: readonly OpenLoupeFinding[];
  /** Override checkout directory for computing stable code-context fingerprints. */
  readonly workdir?: string;
  /** Optional GitHub token used for shallow-clone fetches during incremental reconciliation. */
  readonly gitToken?: string;
  /** Active findings suppressed from inline posting (e.g. cross-reviewer deduped) so prior threads are not falsely marked fixed. */
  readonly suppressedFindings?: readonly Finding[];
  /** Findings that must be posted inline without being collapsed into `kept` prior threads (e.g. failed streaming upgrade fallbacks). */
  readonly forcePostFindings?: readonly Finding[];
  /** Optional callback receiving posted/kept inline comment metadata and REQUEST_CHANGES status. */
  readonly onPublishMeta?: (meta: PostReviewPublishMeta) => void;
  /** Optional point-in-time `REVIEW_THREADS_QUERY` snapshot shared across dismissal filtering and prior-comment reconciliation inside one serialized publish step. */
  readonly prefetchedReviewThreads?: ReviewThreadsSnapshot;
};

const DISMISSAL_LINE_WINDOW = 15;
const DISMISSAL_SIMILARITY_THRESHOLD = 0.45;
const MAX_PRIOR_DISCUSSIONS = 15;
const MAX_PRIOR_DISCUSSIONS_CHARS = 4_000;

/**
 * Defense-in-depth guard for callers passing resolved threads into dismissal
 * matching or prompt rendering: reject threads explicitly attributed to a bot
 * or an empty/unattributed resolver.
 */
function isEligibleDismissal(r: OpenLoupeFinding): boolean {
  if (r.resolvedBy === undefined) return true;
  return Boolean(r.resolvedBy) && !isBotLogin(r.resolvedBy);
}

/**
 * True when a candidate finding matches a human-resolved (or authorized
 * `@loupe dismiss`) Loupe thread by stable code-context fingerprint, exact
 * normalized text (`dismissalKey`), OR semantically: same file, within +/-15
 * lines, and high trigram similarity (`>= 0.45`).
 */
export function isDismissedFinding(
  finding: {
    readonly path: string;
    readonly line?: number;
    readonly body: string;
    readonly title?: string;
    readonly fingerprint?: string;
  },
  resolved: readonly OpenLoupeFinding[],
): boolean {
  const key = dismissalKey(finding.path, finding.body);
  const norm = normalizeFindingBody(finding.body);
  for (const r of resolved) {
    if (!isEligibleDismissal(r)) continue;
    if (r.path !== finding.path) continue;
    if (
      finding.fingerprint &&
      r.fingerprint &&
      finding.fingerprint === r.fingerprint &&
      isSemanticallyMatchingFinding(finding, r, "fingerprint").matched
    ) {
      return true;
    }
    if (dismissalKey(r.path, r.body) === key) return true;
    if (
      finding.line !== undefined &&
      r.line !== undefined &&
      Math.abs(finding.line - r.line) <= DISMISSAL_LINE_WINDOW &&
      bodySimilarity(norm, normalizeFindingBody(r.body)) >=
        DISMISSAL_SIMILARITY_THRESHOLD
    ) {
      return true;
    }
  }
  return false;
}

function selectPriorDiscussions(
  resolved: readonly OpenLoupeFinding[],
  scopePaths?: ReadonlySet<string>,
): { readonly text: string; readonly included: ReadonlySet<OpenLoupeFinding> } {
  const included = new Set<OpenLoupeFinding>();
  const filtered = resolved.filter(
    (r) => isEligibleDismissal(r) && (!scopePaths || scopePaths.has(r.path)),
  );
  if (filtered.length === 0) return { text: "", included };
  // Prioritize threads where a human actually replied explaining why they resolved it.
  const ordered = [...filtered]
    .sort((a, b) => (b.replies?.length ?? 0) - (a.replies?.length ?? 0))
    .slice(0, MAX_PRIOR_DISCUSSIONS);
  const lines: string[] = [];
  let total = 0;
  for (const r of ordered) {
    const loc = r.line !== undefined ? `${r.path}:${r.line}` : r.path;
    const summary = r.body.replace(/\s+/g, " ").trim().slice(0, 220);
    const replyBlock = (r.replies ?? [])
      .slice(0, 2)
      .map((rep) => `  - Reply (@${rep.author}): ${rep.body.slice(0, 240)}`)
      .join("\n");
    const entry = replyBlock
      ? `- ${loc} [${r.reviewer}]: ${summary}\n${replyBlock}`
      : `- ${loc} [${r.reviewer}] (resolved): ${summary}`;
    if (total + entry.length > MAX_PRIOR_DISCUSSIONS_CHARS) break;
    included.add(r);
    lines.push(entry);
    total += entry.length + 1;
  }
  return { text: lines.join("\n"), included };
}

/**
 * Render prior human-resolved Loupe threads (prioritizing threads with human
 * replies) into a compact context block for the reviewer and verifier prompts.
 */
export function renderPriorDiscussions(
  resolved: readonly OpenLoupeFinding[],
  scopePaths?: ReadonlySet<string>,
): string {
  return selectPriorDiscussions(resolved, scopePaths).text;
}

/**
 * Drop findings a human already RESOLVED on this PR (dismissed as not-a-bug, or
 * fixed) so loupe does not re-raise them. Matched by path + normalized body OR
 * line proximity + text similarity across all reviewers (a dismissal sticks
 * whoever re-raises it, even when reworded). Best-effort: a lookup failure
 * posts everything rather than silently dropping the review.
 */
function fingerprintForDismissal(
  finding: Finding | Note,
  workdir: string | undefined,
  files: readonly DiffFile[] | undefined,
  fileCache: Map<string, string | undefined>,
): string | undefined {
  if (finding.line === undefined) return undefined;
  let fileContent: string | undefined;
  if (workdir) {
    if (fileCache.has(finding.path)) {
      fileContent = fileCache.get(finding.path);
    } else {
      try {
        const resolved = resolveWithin(workdir, finding.path);
        fileContent = readFileSync(resolved, "utf8");
      } catch {
        fileContent = undefined;
      }
      fileCache.set(finding.path, fileContent);
    }
  }
  const diffPatch = files?.find((file) => file.path === finding.path)?.patch;
  return computeFindingFingerprint({
    path: finding.path,
    line: finding.line,
    startLine: finding.startLine,
    ...(fileContent !== undefined ? { fileContent } : {}),
    ...(diffPatch !== undefined ? { diffPatch } : {}),
  });
}

function notesWithLinesAsFindings(notes: readonly Note[]): Finding[] {
  const out: Finding[] = [];
  for (const n of notes) {
    if (typeof n.line === "number") {
      out.push({ ...n, line: n.line });
    }
  }
  return out;
}

function filterDismissedItems<T extends Finding | Note>(
  items: readonly T[],
  resolved: readonly OpenLoupeFinding[],
  context?: {
    readonly workdir?: string;
    readonly files?: readonly DiffFile[];
    readonly fileCache?: Map<string, string | undefined>;
  },
): {
  readonly kept: readonly T[];
  readonly dropped: readonly T[];
  readonly droppedCount: number;
} {
  if (items.length === 0 || resolved.length === 0) {
    return { kept: items, dropped: [], droppedCount: 0 };
  }
  const hasFingerprintedDismissal = resolved.some((r) =>
    Boolean(r.fingerprint),
  );
  const fileCache = context?.fileCache ?? new Map<string, string | undefined>();
  const kept: T[] = [];
  const dropped: T[] = [];
  for (const item of items) {
    const fingerprint = hasFingerprintedDismissal
      ? fingerprintForDismissal(
          item,
          context?.workdir,
          context?.files,
          fileCache,
        )
      : undefined;
    if (
      isDismissedFinding(
        fingerprint ? { ...item, fingerprint } : item,
        resolved,
      )
    ) {
      dropped.push(item);
    } else {
      kept.push(item);
    }
  }
  return { kept, dropped, droppedCount: dropped.length };
}

function filterResolvedByCommentScope(
  resolved: readonly OpenLoupeFinding[],
  commentScope: string | undefined,
): readonly OpenLoupeFinding[] {
  const expectedScope = normalizeCommentScope(commentScope);
  return resolved.filter(
    (item) => normalizeCommentScope(item.scope) === expectedScope,
  );
}

async function resolveDismissedThreads(
  octokit: Octokit,
  ref: PullRef,
  logger: Logger,
  commentScope?: string,
  prefetchedResolved?: readonly OpenLoupeFinding[],
  prefetchedThreads?: ReviewThreadsSnapshot,
): Promise<readonly OpenLoupeFinding[] | undefined> {
  if (prefetchedResolved !== undefined) {
    return filterResolvedByCommentScope(prefetchedResolved, commentScope);
  }
  try {
    const normalizedScope = normalizeCommentScope(commentScope);
    return await listResolvedLoupeFindings(octokit, ref, undefined, {
      ...(normalizedScope ? { scope: normalizedScope } : {}),
      matchScopeExactly: true,
      ...(prefetchedThreads ? { prefetchedThreads } : {}),
    });
  } catch (err) {
    logger.warn("Could not load resolved findings; skipping dismissal filter", {
      error: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

type PublishReviewDetailedResult = {
  readonly summaryBody: string;
  readonly inline: readonly Finding[];
  readonly overflow: readonly Finding[];
  readonly dropped: readonly Note[];
  readonly demotedBy422?: readonly Finding[];
  readonly diagnostics: ReviewDiagnostics;
  readonly requestedChanges: boolean;
  readonly clearedThreadIds?: readonly string[];
};

async function publishReviewDetailed(
  octokit: Octokit,
  ref: PullRef,
  produced: ProducedReview,
  logger: Logger,
  opts?: PublishOptions,
): Promise<PublishReviewDetailedResult> {
  opts?.signal?.throwIfAborted();
  // Apply the comment cap here, on the deduped set, so what posts inline,
  // what renders as the summary's overflow section, and what the caller's
  // ReviewResult reports are consistent, and unique findings are only demoted
  // after cross-reviewer dedupe has had its chance to free slots. The dismissal
  // filter runs first: a finding a human already resolved should not even
  // compete for a comment slot.
  const baseDiagnostics = opts?.diagnostics ?? produced.diagnostics;
  const effectiveWorkdir = opts?.workdir ?? produced.workdir;
  const rawInline = opts?.inline ?? produced.inline;
  const needsLookup =
    rawInline.length > 0 ||
    produced.dropped.length > 0 ||
    produced.uncertain.length > 0;
  let sharedReviewThreads = opts?.prefetchedReviewThreads;
  if (
    !sharedReviewThreads &&
    opts?.prefetchedResolved === undefined &&
    needsLookup &&
    (opts?.priorComments ?? "resolve") === "resolve" &&
    produced.refreshPaths?.size !== 0 &&
    typeof octokit.graphql === "function"
  ) {
    sharedReviewThreads = await fetchReviewThreadsSnapshot(octokit, ref).catch(
      () => undefined,
    );
  }
  const rawResolved =
    opts?.prefetchedResolved !== undefined
      ? opts.prefetchedResolved
      : needsLookup
        ? ((await resolveDismissedThreads(
            octokit,
            ref,
            logger,
            produced.commentScope,
            undefined,
            sharedReviewThreads,
          )) ?? produced.resolvedThreads)
        : produced.resolvedThreads;
  const resolved = rawResolved
    ? filterResolvedByCommentScope(rawResolved, produced.commentScope)
    : undefined;
  const fileCache = new Map<string, string | undefined>();
  const dismissalCtx = {
    ...(effectiveWorkdir ? { workdir: effectiveWorkdir } : {}),
    ...(produced.files ? { files: produced.files } : {}),
    fileCache,
  };
  const inlineFiltered = resolved
    ? filterDismissedItems(rawInline, resolved, dismissalCtx)
    : { kept: rawInline, dropped: [] as readonly Finding[], droppedCount: 0 };
  const droppedFiltered = resolved
    ? filterDismissedItems(produced.dropped, resolved, dismissalCtx)
    : {
        kept: produced.dropped,
        dropped: [] as readonly Note[],
        droppedCount: 0,
      };
  const uncertainFiltered = resolved
    ? filterDismissedItems(produced.uncertain, resolved, dismissalCtx)
    : {
        kept: produced.uncertain,
        dropped: [] as readonly Finding[],
        droppedCount: 0,
      };
  const dismissedForReconciliation: readonly Finding[] = [
    ...(produced.dismissedFindings ?? []),
    ...inlineFiltered.dropped,
    ...uncertainFiltered.dropped,
    ...notesWithLinesAsFindings(droppedFiltered.dropped),
  ];
  const suppressedForPost: readonly Finding[] = [
    ...(opts?.suppressedFindings ?? []),
    ...(produced.preVerifyCappedFindings ?? []),
    ...dismissedForReconciliation,
  ];
  const dismissedDropped =
    inlineFiltered.droppedCount +
    droppedFiltered.droppedCount +
    uncertainFiltered.droppedCount;
  if (dismissedDropped > 0) {
    logger.info("Suppressed findings a human already resolved", {
      dropped: dismissedDropped,
    });
  }
  const forcePostSet =
    opts?.forcePostFindings && opts.forcePostFindings.length > 0
      ? new Set(opts.forcePostFindings)
      : undefined;
  const { inline, overflow } = applyCommentCap(
    inlineFiltered.kept,
    produced.commentCap ?? DEFAULT_MAX_COMMENTS,
    forcePostSet,
  );
  const diagnostics: ReviewDiagnostics = {
    ...baseDiagnostics,
    dismissedDropped: baseDiagnostics.dismissedDropped + dismissedDropped,
    offDiff: droppedFiltered.kept.length,
    cappedDropped: (baseDiagnostics.cappedDropped ?? 0) + overflow.length,
  };
  const commentCap = produced.commentCap ?? DEFAULT_MAX_COMMENTS;
  const blastRadius = !produced.review.diagram
    ? produced.files
      ? buildBlastRadiusDiagram({
          files: produced.files,
          findings: [...inline, ...overflow],
          changedExports: produced.changedExports,
          callSites: produced.callSites,
          hotspots: produced.hotspots,
        })
      : produced.blastRadius
    : undefined;
  let publishMeta: PostReviewPublishMeta | undefined;
  const summaryBody = await postReview(
    octokit,
    ref,
    produced.review,
    inline,
    droppedFiltered.kept,
    logger,
    {
      reviewerName: produced.reviewerName,
      signal: opts?.signal,
      ...(opts?.admitMutation ? { admitMutation: opts.admitMutation } : {}),
      ...(produced.commentScope ? { commentScope: produced.commentScope } : {}),
      headSha: produced.headSha,
      priorSha: produced.priorSha,
      resolvedCount: resolved?.length,
      blastRadius,
      refreshPaths: produced.refreshPaths,
      // A truncated file list omits real PR files: never treat a missing path
      // as stranded (that would resolve and clear live blockers).
      ...(produced.headPathsTruncated ? {} : { headPaths: produced.headPaths }),
      fileCount: produced.fileCount,
      ...(produced.preservePriorUnanchored
        ? { preservePriorUnanchored: true }
        : {}),
      overflow,
      ...(uncertainFiltered.kept.length > 0
        ? { uncertain: uncertainFiltered.kept }
        : {}),
      commentCap,
      priorComments: opts?.priorComments,
      diagnostics,
      deferSummary: opts?.deferSummary,
      ...(effectiveWorkdir ? { workdir: effectiveWorkdir } : {}),
      ...(produced.files ? { files: produced.files } : {}),
      ...(opts?.gitToken ? { gitToken: opts.gitToken } : {}),
      ...(suppressedForPost.length > 0
        ? { suppressedFindings: suppressedForPost }
        : {}),
      ...(opts?.forcePostFindings
        ? { forcePostFindings: opts.forcePostFindings }
        : {}),
      ...(produced.patchState ? { patchState: produced.patchState } : {}),
      ...(produced.partialPatchState
        ? { partialPatchState: produced.partialPatchState }
        : {}),
      ...(produced.truncatedStreak !== undefined && produced.truncatedStreak > 0
        ? { truncatedStreak: produced.truncatedStreak }
        : {}),
      ...(produced.advanceDegradedCheckpoint
        ? { advanceDegradedCheckpoint: true }
        : {}),
      ...(produced.preserveScopedCheckpoint
        ? { preserveScopedCheckpoint: true }
        : {}),
      ...(sharedReviewThreads
        ? { prefetchedReviewThreads: sharedReviewThreads }
        : {}),
      onPublishMeta: (meta) => {
        publishMeta = meta;
        opts?.onPublishMeta?.(meta);
      },
    },
  );
  const effectiveInline = publishMeta?.effectiveInline ?? inline;
  const effectiveDropped =
    publishMeta?.effectiveDropped ?? droppedFiltered.kept;
  const effectiveDiagnostics: ReviewDiagnostics =
    effectiveDropped.length !== diagnostics.offDiff
      ? { ...diagnostics, offDiff: effectiveDropped.length }
      : diagnostics;
  const requestedChanges =
    publishMeta !== undefined
      ? publishMeta.requestedChanges
      : [...inline, ...overflow, ...produced.review.concerns].some(
          (f) => f.severity === "blocker",
        );
  return {
    summaryBody,
    inline: effectiveInline,
    overflow,
    dropped: effectiveDropped,
    ...(publishMeta?.demotedBy422 && publishMeta.demotedBy422.length > 0
      ? { demotedBy422: publishMeta.demotedBy422 }
      : {}),
    diagnostics: effectiveDiagnostics,
    requestedChanges,
    ...(publishMeta?.clearedThreadIds
      ? { clearedThreadIds: publishMeta.clearedThreadIds }
      : {}),
  };
}

export async function publishReview(
  octokit: Octokit,
  ref: PullRef,
  produced: ProducedReview,
  logger: Logger,
  opts?: PublishOptions,
): Promise<string> {
  const published = await publishReviewDetailed(
    octokit,
    ref,
    produced,
    logger,
    opts,
  );
  return published.summaryBody;
}

/**
 * Merge concerns across ensemble legs (issue #40): concerns aren't line-
 * anchored, so agreement is decided on title + detail similarity. Legs
 * raising a similar concern collapse to the strongest representative -
 * highest severity (per the canonical SEV order, not string comparison),
 * then fullest detail - while dissimilar ones are all kept, so a concern
 * raised by only one model is never silently discarded just because it
 * wasn't first. Order-preserving and deterministic.
 */

/**
 * Title similarity needs a stricter gate than finding bodies:
 * finding body similarity was calibrated on multi-sentence bodies, but
 * titles are short prefixes that share vocabulary by convention ("Retry budget
 * is shared across request paths" vs "Retry loop has no backoff" share
 * headword trigrams without being the same concern). Calibration on title
 * pairs: genuine rewordings score >= ~0.39, distinct prefix-sharing titles
 * mostly < 0.1 with one observed false-positive pair at 0.409 ("Missing error
 * handling in the parser" vs "Missing null check in the parser"). So require
 * high title similarity OR moderately-similar titles that share the same
 * first headword AND corroborate on detail.
 */
const CONCERN_TITLE_THRESHOLD = 0.4;
/** Detail similarity needed to corroborate a title match. A title-only match
 * merges "Missing error handling..." with "Missing null check..." (0.409), so the
 * detail must independently agree: true reworded pairs score ~0.24, distinct
 * issues sharing a prefix ~0.1. */
const CONCERN_DETAIL_THRESHOLD = 0.15;
const CONCERN_MIN_SIMILARITY = 0.1;

/** Two concerns are the same claim when their titles are closely similar AND
 * the details corroborate, or when titles overlap moderately with the same
 * first headword and the details strongly corroborate. Both branches demand
 * detail agreement: unlike findings, a missed concern merge keeps BOTH (the
 * inclusive outcome - nothing is lost), while a false merge silently drops a
 * model's concern, so this gate errs strict. */
function concernSimilar(a: Concern, b: Concern): boolean {
  const titleSim = bodySimilarity(a.title, b.title);
  const detailSim = bodySimilarity(a.detail, b.detail);
  if (
    titleSim >= CONCERN_TITLE_THRESHOLD &&
    detailSim >= CONCERN_MIN_SIMILARITY
  ) {
    return true;
  }
  return (
    titleSim >= CONCERN_MIN_SIMILARITY &&
    firstWord(a.title) === firstWord(b.title) &&
    detailSim >= CONCERN_DETAIL_THRESHOLD
  );
}

function firstWord(s: string): string {
  return s.trim().toLowerCase().split(/\s+/)[0] ?? "";
}

function mergeEnsembleConcerns(
  concernLists: readonly (readonly Concern[])[],
): Concern[] {
  const SEV_ORDER: Record<Severity, number> = {
    blocker: 2,
    warning: 1,
    nit: 0,
  };
  const flat: Concern[] = concernLists.flat();
  const out: Concern[] = [];
  for (const concern of flat) {
    const idx = out.findIndex((kept) => concernSimilar(kept, concern));
    const kept = idx >= 0 ? out[idx] : undefined;
    if (!kept) {
      out.push(concern);
      continue;
    }
    // Merge into the strongest representative - but NEVER allow a severity
    // downgrade: a later model's nit with a longer writeup must not replace
    // the first raiser's blocker (Bugbot: the posted concern and the
    // requested-changes verdict would silently drop). Longer detail only
    // upgrades within the same severity.
    const higherSev = SEV_ORDER[concern.severity] > SEV_ORDER[kept.severity];
    if (higherSev) {
      out[idx] = concern;
    } else if (
      SEV_ORDER[concern.severity] === SEV_ORDER[kept.severity] &&
      concern.detail.length > kept.detail.length
    ) {
      out[idx] = concern;
    }
  }
  return out;
}

/**
 * Union highlights across ensemble legs (issue #40), deduped by normalized
 * text. Order-preserving: first leg's highlights first.
 */
function mergeHighlights(lists: readonly (readonly string[])[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const h of lists.flat()) {
    const key = h.toLowerCase().trim();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(h);
    }
  }
  return out;
}

type ResolvedScope = {
  readonly dirs: readonly string[];
  readonly subdir: string | undefined;
  readonly prefix: string;
  readonly prefixes: readonly string[];
  readonly conventionPaths: readonly string[];
};

function resolveScope(req: CommonReviewRequest): ResolvedScope {
  const dirs = (req.dirs ?? [])
    .map((d) => d.replace(/^\/+|\/+$/g, ""))
    .filter(Boolean);
  // A single dir scopes the harness cwd and the path prefix; several dirs share
  // the repo root, so no prefix is stripped and no cwd note is needed.
  const subdir = dirs.length === 1 ? dirs[0] : undefined;
  const prefix = subdir ? `${subdir}/` : "";
  const prefixes = dirs.map((d) => `${d}/`);
  const conventionPaths =
    dirs.length > 0
      ? dirs.flatMap((d) => req.conventionPaths.map((p) => `${d}/${p}`))
      : [...req.conventionPaths];
  return { dirs, subdir, prefix, prefixes, conventionPaths };
}

function filterScopedFiles(
  req: CommonReviewRequest,
  scope: ResolvedScope,
  files: readonly DiffFile[],
): DiffFile[] {
  const include = req.include
    ? picomatch([...req.include], { dot: true })
    : undefined;
  const exclude = req.exclude
    ? picomatch([...req.exclude], { dot: true })
    : undefined;
  return files.filter((f) => {
    if (
      scope.prefixes.length > 0 &&
      !scope.prefixes.some((p) => f.path.startsWith(p))
    ) {
      return false;
    }
    if (include && !include(f.path)) return false;
    if (exclude && exclude(f.path)) return false;
    return true;
  });
}

function makeEmptyProduced(
  req: CommonReviewRequest & { readonly commentScope?: string },
  pull: PullContext,
  summary: string,
  opts?: {
    readonly scopeCleared?: boolean;
    readonly resetBaseline?: boolean;
    readonly clearedThreadIds?: readonly string[];
    readonly sweptStranded?: boolean;
    readonly incremental?: ReviewDiagnostics["incremental"];
    readonly typeCheck?: ReviewDiagnostics["typeCheck"];
    readonly patchIdSkipped?: number;
    readonly patchIdShadowWouldSkip?: number;
  },
): ProducedReview {
  const emptyDiagnostics: ReviewDiagnostics = {
    ...CLEAN_DIAGNOSTICS,
    mode: (req.agentic ?? true) ? "agentic" : "headless",
    ...(opts?.incremental ? { incremental: opts.incremental } : {}),
    ...(opts?.typeCheck ? { typeCheck: opts.typeCheck } : {}),
    ...(opts?.patchIdSkipped && opts.patchIdSkipped > 0
      ? { patchIdSkipped: opts.patchIdSkipped }
      : {}),
    ...(opts?.patchIdShadowWouldSkip && opts.patchIdShadowWouldSkip > 0
      ? { patchIdShadowWouldSkip: opts.patchIdShadowWouldSkip }
      : {}),
  };
  return {
    reviewerName: req.reviewerName,
    ...(req.commentScope ? { commentScope: req.commentScope } : {}),
    review: { summary, findings: [], concerns: [], highlights: [] },
    inline: [],
    uncertain: [],
    overflow: [],
    dropped: [],
    diagnostics: emptyDiagnostics,
    headSha: pull.headSha,
    refreshPaths: new Set(),
    headPaths: pull.headPaths,
    ...(pull.filesTruncated ? { headPathsTruncated: true } : {}),
    fileCount: 0,
    empty: {
      summary,
      ...(opts?.scopeCleared ? { scopeCleared: true } : {}),
      ...(opts?.resetBaseline ? { resetBaseline: true } : {}),
      ...(opts?.clearedThreadIds && opts.clearedThreadIds.length > 0
        ? { clearedThreadIds: opts.clearedThreadIds }
        : {}),
      ...(opts?.sweptStranded ? { sweptStranded: true } : {}),
    },
  };
}

/**
 * Freshness-gated stranded-thread sweep: resolve prior threads outside
 * `headPaths` (or mark them `loupe:stranded-cleared` when Loupe cannot
 * resolve), gated on live PR freshness (`checkPublishable` at `pull.headSha`)
 * so a stale `prefetchedPull` snapshot never sweeps threads after a push,
 * merge, or close. Best-effort; skipped on dry runs and under
 * `priorComments: "keep"`.
 */
async function sweepStrandedThreadsIfFresh(
  req: ReviewRequest,
  pull: PullContext,
  headPaths: ReadonlySet<string>,
  opts: {
    readonly clearedReason?: StrandedClearedReason;
    readonly label:
      | "scope-cleared"
      | "no-delta stranded"
      | "patch-id-skipped stranded";
  },
): Promise<{
  readonly clearedThreadIds: readonly string[];
  readonly sweptCount: number;
}> {
  const empty = { clearedThreadIds: [] as readonly string[], sweptCount: 0 };
  if (
    req.signal?.aborted ||
    req.dryRun ||
    (req.priorComments ?? "resolve") === "keep"
  ) {
    return empty;
  }
  const { logger } = req;
  try {
    const publishable = await checkPublishable(
      req.octokit,
      req.ref,
      pull.headSha,
    );
    if (req.signal?.aborted) return empty;
    if (!publishable.publishable) {
      logger.info(`Skipping ${opts.label} thread sweep; PR moved on`, {
        reviewer: req.reviewerName ?? "default",
        reason: publishable.reason,
      });
      return empty;
    }
  } catch (err) {
    logger.warn(
      `Could not verify PR freshness; skipping ${opts.label} thread sweep`,
      {
        reviewer: req.reviewerName ?? "default",
        error: err instanceof Error ? err.message : String(err),
      },
    );
    return empty;
  }
  return cleanupStrandedThreads(req.octokit, req.ref, headPaths, logger, {
    signal: req.signal,
    reviewerName: req.reviewerName,
    priorComments: req.priorComments,
    ...(opts.clearedReason ? { clearedReason: opts.clearedReason } : {}),
    headSha: pull.headSha,
    ...(req.commentScope ? { commentScope: req.commentScope } : {}),
  });
}

function matchesWhenChanged(
  req: CommonReviewRequest,
  scopedFiles: readonly DiffFile[],
): boolean {
  if (!req.whenChanged || req.whenChanged.length === 0) return true;
  const trigger = picomatch([...req.whenChanged], { dot: true });
  return scopedFiles.some((f) => trigger(f.path));
}

/**
 * Evaluate whether a reviewer with optional `dirs`, `include`, `exclude`, and
 * `whenChanged` filters matches any of the changed `paths`. Mirrors the scope
 * filtering applied by {@link produceReview} and {@link produceLocalReview}.
 */
export function matchesReviewerScope(
  paths: readonly string[],
  scope: {
    readonly dirs?: readonly string[];
    readonly include?: readonly string[];
    readonly exclude?: readonly string[];
    readonly whenChanged?: readonly string[];
  },
): boolean {
  const prefixes = (scope.dirs ?? [])
    .map((d) => d.replace(/^\/+|\/+$/g, ""))
    .filter(Boolean)
    .map((d) => `${d}/`);
  if (scope.include !== undefined && scope.include.length === 0) return false;
  const include =
    scope.include && scope.include.length > 0
      ? picomatch([...scope.include], { dot: true })
      : undefined;
  const exclude =
    scope.exclude && scope.exclude.length > 0
      ? picomatch([...scope.exclude], { dot: true })
      : undefined;
  const scoped = paths.filter((p) => {
    if (prefixes.length > 0 && !prefixes.some((pre) => p.startsWith(pre))) {
      return false;
    }
    if (include && !include(p)) return false;
    if (exclude && exclude(p)) return false;
    return true;
  });
  if (scoped.length === 0) return false;
  if (!scope.whenChanged || scope.whenChanged.length === 0) return true;
  const trigger = picomatch([...scope.whenChanged], { dot: true });
  return scoped.some((p) => trigger(p));
}

/** Run the harness and produce a review without posting it. */
export async function produceReview(
  req: ReviewRequest,
): Promise<ProducedReview> {
  const { logger } = req;
  const scope = resolveScope(req);
  const { dirs, conventionPaths } = scope;

  logger.info("Reviewing pull request", {
    repo: `${req.ref.owner}/${req.ref.repo}`,
    pull: req.ref.pull_number,
    reviewer: req.reviewerName ?? "default",
    harness: req.harness.name,
    dirs,
  });

  const { octokit } = req;
  logger.debug("Fetching PR context and conventions", { conventionPaths });
  const [pull, conventions] = await Promise.all([
    req.prefetchedPull ?? fetchPullContext(octokit, req.ref),
    req.prefetchedConventions ??
      fetchConventions(
        octokit,
        req.ref,
        conventionPaths,
        req.prefetchedPull?.headSha,
      ),
  ]);

  logger.info("Loaded PR", {
    title: pull.title,
    changedFiles: pull.files.length,
    conventionsFound: conventions.found,
  });
  if (conventions.found.length === 0) {
    logger.warn("No convention docs resolved; reviewing with defaults", {
      checked: conventionPaths,
    });
  }

  const scopedFiles = filterScopedFiles(req, scope, pull.files);
  // A truncated PR file list cannot prove the reviewer's scope is empty (or
  // that no trigger file changed), and an ad-hoc caller filter (CLI `--dir`)
  // says nothing about files outside it: report `not-run` and leave threads
  // and persisted blocker state untouched instead of scope-clearing.
  if (
    (pull.filesTruncated || req.scopeFiltered) &&
    (scopedFiles.length === 0 || !matchesWhenChanged(req, scopedFiles))
  ) {
    if (pull.filesTruncated) {
      logger.warn(
        "PR file list truncated; not treating empty reviewer scope as scope-cleared",
        { reviewer: req.reviewerName ?? "default", listed: pull.files.length },
      );
    } else {
      logger.info(
        "No changed files in the filtered scope; not treating it as scope-cleared",
        { reviewer: req.reviewerName ?? "default", dirs },
      );
    }
    return makeEmptyProduced(
      req,
      pull,
      pull.filesTruncated
        ? "No changed files in scope (PR file list truncated; prior findings kept)."
        : "No changed files in the filtered scope (prior findings kept).",
    );
  }
  if (scopedFiles.length === 0) {
    logger.info("No changed files in scope; nothing to review", { dirs });
    const swept = await sweepStrandedThreadsIfFresh(req, pull, new Set(), {
      clearedReason: "file no longer changed in this PR",
      label: "scope-cleared",
    });
    return makeEmptyProduced(req, pull, "No changed files in scope.", {
      scopeCleared: true,
      clearedThreadIds: swept.clearedThreadIds,
      sweptStranded: swept.sweptCount > 0,
    });
  }

  if (!matchesWhenChanged(req, scopedFiles)) {
    logger.info("No trigger files changed in scope; skipping reviewer", {
      reviewer: req.reviewerName ?? "default",
      whenChanged: req.whenChanged,
    });
    const swept = await sweepStrandedThreadsIfFresh(req, pull, new Set(), {
      clearedReason: "reviewer no longer triggered by this PR's changes",
      label: "scope-cleared",
    });
    // Unlike an empty scope, in-scope files may still be changed (and never
    // reviewed) here, so reset rather than advance the delta baseline.
    return makeEmptyProduced(req, pull, "No changed files in scope.", {
      scopeCleared: true,
      resetBaseline: true,
      clearedThreadIds: swept.clearedThreadIds,
      sweptStranded: swept.sweptCount > 0,
    });
  }

  // Incremental review: reassess only the in-scope files changed since this
  // reviewer's last review of the PR, and clean up only comments on those
  // files. The full in-scope PR diff still goes on disk as context. A failed
  // history lookup or compare means "unknown": review everything but leave
  // every prior comment alone, since we cannot tell what they covered.
  let files = scopedFiles;
  let refreshPaths = new Set(scopedFiles.map((f) => f.path));
  let incremental: ReviewDiagnostics["incremental"] = "full";
  let priorSha: string | undefined;
  let priorPatches: PersistedPatchState | undefined;
  let priorPartialPatches: PersistedPatchState | undefined;
  let priorDegradedAttemptSha: string | undefined;
  let priorTruncatedStreak = 0;
  let compareDeltaDiff: string | undefined;
  if (!req.full) {
    const last = await getLastReviewedCheckpoint(
      octokit,
      req.ref,
      req.reviewerName,
      req.prefetchedHistory,
      req.commentScope,
    );
    if (last.unknown) {
      logger.warn(
        "Could not read prior review history; full review, keeping prior comments",
        {
          error: last.reason,
        },
      );
      refreshPaths = new Set();
      incremental = "unknown";
    } else {
      priorPartialPatches = last.partialPatches;
      priorDegradedAttemptSha = last.degradedAttemptSha;
      priorTruncatedStreak = last.truncatedStreak ?? 0;
      if (
        last.sha &&
        // An abbreviation of the head SHA is the same commit, not a new one.
        // A plain `!==` would treat it as different, take the delta path, and
        // compare head against itself (zero delta), silently suppressing review.
        !pull.headSha.startsWith(last.sha) &&
        !last.sha.startsWith(pull.headSha)
      ) {
        priorPatches = last.patches;
        try {
          const lastSha = last.sha;
          const deltaKey = `${lastSha}\0${pull.headSha}`;
          let delta: Set<string>;
          if (req.runCache?.detailedDeltas) {
            const detailed = await getOrCachePromise(
              req.runCache.detailedDeltas,
              deltaKey,
              () =>
                changedFilesBetweenDetailed(
                  octokit,
                  req.ref,
                  lastSha,
                  pull.headSha,
                  {
                    ...(isCheckoutValidForHead(req, pull.headSha)
                      ? { workdir: req.workdir }
                      : {}),
                    token: req.gitToken,
                    logger,
                  },
                ),
            );
            delta = detailed.paths;
            compareDeltaDiff = detailed.compareDeltaDiff;
            if (!req.runCache.deltas.has(deltaKey)) {
              req.runCache.deltas.set(deltaKey, Promise.resolve(delta));
            }
          } else {
            const cachedDelta = req.runCache?.deltas.get(deltaKey);
            if (cachedDelta) {
              delta = await cachedDelta;
            } else {
              const detailed = await changedFilesBetweenDetailed(
                octokit,
                req.ref,
                lastSha,
                pull.headSha,
                {
                  ...(isCheckoutValidForHead(req, pull.headSha)
                    ? { workdir: req.workdir }
                    : {}),
                  token: req.gitToken,
                  logger,
                },
              );
              delta = detailed.paths;
              compareDeltaDiff = detailed.compareDeltaDiff;
              req.runCache?.deltas.set(deltaKey, Promise.resolve(delta));
            }
          }
          files = scopedFiles.filter((f) => delta.has(f.path));
          refreshPaths = new Set(files.map((f) => f.path));
          incremental = "delta";
          priorSha = last.sha;
          logger.info("Incremental review", {
            priorSha: last.sha.slice(0, 9),
            headSha: pull.headSha.slice(0, 9),
            deltaInScope: files.length,
          });
          if (files.length === 0) {
            logger.info(
              "No in-scope files changed since last review; keeping prior comments",
            );
            // Even with nothing to reassess, threads stranded by a rename or
            // deletion since the last review would otherwise sit there forever,
            // since no scoped refresh will ever reach them. Skipped on dry runs,
            // which must not mutate the PR.
            const swept = !pull.filesTruncated
              ? await sweepStrandedThreadsIfFresh(req, pull, pull.headPaths, {
                  label: "no-delta stranded",
                })
              : { clearedThreadIds: [] as readonly string[], sweptCount: 0 };
            return makeEmptyProduced(
              req,
              pull,
              "No in-scope changes since the last review.",
              {
                clearedThreadIds: swept.clearedThreadIds,
                sweptStranded: swept.sweptCount > 0,
              },
            );
          }
        } catch (err) {
          logger.warn(
            "Incremental compare failed; full review, keeping prior comments",
            {
              error: err instanceof Error ? err.message : String(err),
            },
          );
          files = scopedFiles;
          refreshPaths = new Set();
          incremental = "unknown";
        }
      }
    }
  }

  // A truncated PR file list hides real PR files from this run, so a clean
  // result cannot speak for the omitted ones. Degrade exactly like an unknown
  // history: review the visible files, keep every prior comment, carry prior
  // unanchored blockers forward, and never dismiss stale reviews.
  if (pull.filesTruncated) {
    logger.warn(
      "PR file list truncated; degrading review so it cannot clear prior blockers",
      { reviewer: req.reviewerName ?? "default", listed: pull.files.length },
    );
    refreshPaths = new Set();
    incremental = "unknown";
  }

  let prefetchedResolved = req.prefetchedResolved
    ? filterResolvedByCommentScope(req.prefetchedResolved, req.commentScope)
    : undefined;
  if (
    prefetchedResolved === undefined &&
    typeof octokit.graphql === "function"
  ) {
    try {
      const ref = req.ref;
      const normalizedScope = normalizeCommentScope(req.commentScope);
      const resolvedCacheKey = normalizedScope
        ? `${ref.owner}/${ref.repo}#${ref.pull_number}#${normalizedScope}`
        : `${ref.owner}/${ref.repo}#${ref.pull_number}`;
      prefetchedResolved = await getOrCachePromise(
        req.runCache?.resolvedThreads,
        resolvedCacheKey,
        () =>
          listResolvedLoupeFindings(octokit, ref, undefined, {
            ...(normalizedScope ? { scope: normalizedScope } : {}),
            matchScopeExactly: true,
          }),
      );
    } catch (err) {
      logger.warn(
        "Could not preload resolved findings; continuing without prior-discussion context",
        { error: err instanceof Error ? err.message : String(err) },
      );
    }
  }

  return produceReviewCore({
    req,
    pull,
    conventions,
    scope,
    scopedFiles,
    files,
    refreshPaths,
    incremental,
    priorSha,
    priorPatches,
    ...(priorPartialPatches ? { priorPartialPatches } : {}),
    ...(priorDegradedAttemptSha ? { priorDegradedAttemptSha } : {}),
    ...(priorTruncatedStreak > 0 ? { priorTruncatedStreak } : {}),
    ...(compareDeltaDiff !== undefined ? { compareDeltaDiff } : {}),
    resolveMergeBaseSha: async (): Promise<string | undefined> => {
      if (!pull.baseSha) return undefined;
      const cacheKey = `${req.ref.owner}/${req.ref.repo}:${pull.baseSha.toLowerCase()}:${pull.headSha.toLowerCase()}`;
      return getOrCachePromise(req.runCache?.mergeBaseShas, cacheKey, () =>
        resolvePullMergeBaseSha(octokit, req.ref, pull.baseSha, pull.headSha, {
          ...(isCheckoutValidForHead(req, pull.headSha)
            ? { workdir: req.workdir }
            : {}),
          token: req.gitToken,
          logger,
        }),
      );
    },
    fetchMergeBaseDelta: async (
      oldBaseSha: string,
      newBaseSha: string,
    ): Promise<MergeBaseDeltaResult> => {
      if (oldBaseSha.toLowerCase() === newBaseSha.toLowerCase()) {
        return { status: "same_base" };
      }
      try {
        const deltaKey = `base:${oldBaseSha.toLowerCase()}\0${newBaseSha.toLowerCase()}`;
        const changed = await getOrCachePromise(
          req.runCache?.deltas,
          deltaKey,
          () =>
            changedFilesBetweenTrees(octokit, req.ref, oldBaseSha, newBaseSha, {
              ...(isCheckoutValidForHead(req, pull.headSha)
                ? { workdir: req.workdir }
                : {}),
              token: req.gitToken,
              logger,
            }),
        );
        if (changed.size >= MERGE_BASE_DELTA_CAP) {
          return { status: "truncated" };
        }
        return { status: "ok", files: changed };
      } catch (err) {
        logger.warn(
          "Merge-base delta lookup failed for patch-id skip; failing open",
          {
            oldBaseSha: oldBaseSha.slice(0, 9),
            newBaseSha: newBaseSha.slice(0, 9),
            error: err instanceof Error ? err.message : String(err),
          },
        );
        return { status: "failed" };
      }
    },
    fetchOpenThreadPaths: async (): Promise<OpenThreadsLookupResult> => {
      if (typeof octokit.graphql !== "function") {
        return { status: "failed" };
      }
      try {
        const ref = req.ref;
        const normalizedScope = normalizeCommentScope(req.commentScope);
        const { findings: openFindings, truncated } = await getOrCachePromise(
          req.runCache?.openThreads,
          `${ref.owner}/${ref.repo}#${ref.pull_number}#${normalizedScope ?? ""}`,
          () =>
            listOpenLoupeFindingsDetailed(
              octokit,
              ref,
              pull.headSha,
              undefined,
              {
                ...(normalizedScope ? { scope: normalizedScope } : {}),
                matchScopeExactly: true,
              },
            ),
        );
        if (truncated) {
          logger.warn(
            "Open Loupe thread scan truncated at page cap; failing open for patch-id skip",
            {
              reviewer: req.reviewerName ?? "default",
              collectedFindings: openFindings.length,
            },
          );
          return { status: "failed" };
        }
        const reviewerKey = req.reviewerName ?? "default";
        const paths = new Set<string>();
        for (const finding of openFindings) {
          if (finding.reviewer === reviewerKey) {
            paths.add(finding.path);
          }
        }
        return { status: "ok", paths };
      } catch (err) {
        logger.warn(
          "Open Loupe thread lookup failed for patch-id skip; failing open",
          {
            reviewer: req.reviewerName ?? "default",
            error: err instanceof Error ? err.message : String(err),
          },
        );
        return { status: "failed" };
      }
    },
    sweepOnAllSkipped: () =>
      sweepStrandedThreadsIfFresh(req, pull, pull.headPaths, {
        label: "patch-id-skipped stranded",
      }),
    repoKey: `${req.ref.owner}/${req.ref.repo}`,
    cacheKeyPrefix: `loupe/${req.ref.owner}/${req.ref.repo}/${req.reviewerName ?? "default"}`,
    prefetchedResolved,
    gitToken: req.gitToken,
    pullNumber: req.ref.pull_number,
    immutableSnapshot: true,
    ...(req.scopeFiltered
      ? { preservePriorUnanchored: true, scopeFiltered: true }
      : {}),
    ...(req.commentScope ? { commentScope: req.commentScope } : {}),
  });
}

/**
 * Produce a shift-left local review directly from the git working tree with
 * zero GitHub API dependency. Reuses the exact same review pipeline (diff
 * budgeting, call sites, formal specs/everystate, verifyCommand, skills,
 * pathInstructions, harness, ensemble, verifier, validation, profile filter).
 */
export async function produceLocalReview(
  req: LocalReviewRequest,
): Promise<ProducedReview> {
  if (req.signal?.aborted) {
    throw new Error("Review aborted");
  }
  const { logger } = req;
  const scope = resolveScope(req);
  const { dirs, conventionPaths } = scope;

  const pull: LocalDiffContext =
    req.diff ??
    collectLocalDiff(req.workdir, {
      base: req.base,
      staged: req.staged,
      uncommitted: req.uncommitted,
    });

  logger.info("Reviewing local changes", {
    baseRef: pull.baseRef,
    headSha: pull.headSha.slice(0, 12),
    reviewer: req.reviewerName ?? "default",
    harness: req.harness.name,
    dirs,
  });

  const conventions: Conventions =
    req.prefetchedConventions ??
    loadLocalConventions(req.workdir, conventionPaths);

  logger.info("Loaded local diff", {
    title: pull.title,
    changedFiles: pull.files.length,
    conventionsFound: conventions.found,
  });
  if (conventions.found.length === 0) {
    logger.warn("No convention docs resolved; reviewing with defaults", {
      checked: conventionPaths,
    });
  }

  const scopedFiles = filterScopedFiles(req, scope, pull.files);
  if (scopedFiles.length === 0) {
    logger.info("No changed files in scope; nothing to review", { dirs });
    return makeEmptyProduced(req, pull, "No changed files in scope.");
  }

  if (!matchesWhenChanged(req, scopedFiles)) {
    logger.info("No trigger files changed in scope; skipping reviewer", {
      reviewer: req.reviewerName ?? "default",
      whenChanged: req.whenChanged,
    });
    return makeEmptyProduced(req, pull, "No changed files in scope.");
  }

  const repoLabel = basename(resolve(req.workdir)) || "repo";
  return produceReviewCore({
    req,
    pull,
    conventions,
    scope,
    scopedFiles,
    files: scopedFiles,
    refreshPaths: new Set(scopedFiles.map((f) => f.path)),
    incremental: "full",
    repoKey: `local/${repoLabel}`,
    cacheKeyPrefix: `loupe/local/${repoLabel}/${req.reviewerName ?? "default"}`,
  });
}

/** Produce a local review and format it into a {@link ReviewResult}. */
export async function runLocalReview(
  req: LocalReviewRequest,
): Promise<ReviewResult> {
  return reviewResultFromProduced(await produceLocalReview(req));
}

/**
 * Run a live closed-loop replay evaluation over a labeled dataset using
 * isolated temporary git worktrees per `(pr, baseSha, headSha)` case.
 */
export async function runReplayEval(
  opts: RunReplayEvalOptions,
): Promise<EvalReport> {
  return runReplayEvalWithRunner(opts, {
    runLocalReview,
    createReviewRunCache,
  });
}

function isCheckoutValidForHead(
  req: Pick<CommonReviewRequest, "checkoutValid" | "verifiedHeadSha">,
  headSha: string,
): boolean {
  if (req.checkoutValid === false) return false;
  if (req.verifiedHeadSha !== undefined && req.verifiedHeadSha !== headSha) {
    return false;
  }
  return true;
}

async function produceReviewCore(input: {
  readonly req: CommonReviewRequest;
  readonly pull: PullContext;
  readonly conventions: Conventions;
  readonly scope: ResolvedScope;
  readonly scopedFiles: readonly DiffFile[];
  readonly files: readonly DiffFile[];
  readonly refreshPaths: ReadonlySet<string>;
  readonly incremental: ReviewDiagnostics["incremental"];
  readonly priorSha?: string;
  readonly priorPatches?: PersistedPatchState;
  readonly priorPartialPatches?: PersistedPatchState;
  readonly priorDegradedAttemptSha?: string;
  readonly priorTruncatedStreak?: number;
  readonly compareDeltaDiff?: string;
  readonly resolveMergeBaseSha?: () => Promise<string | undefined>;
  readonly fetchMergeBaseDelta?: (
    oldBaseSha: string,
    newBaseSha: string,
  ) => Promise<MergeBaseDeltaResult>;
  readonly fetchOpenThreadPaths?: () => Promise<OpenThreadsLookupResult>;
  readonly sweepOnAllSkipped?: () => Promise<{
    readonly clearedThreadIds: readonly string[];
    readonly sweptCount: number;
  }>;
  readonly repoKey: string;
  readonly cacheKeyPrefix: string;
  readonly prefetchedResolved?: readonly OpenLoupeFinding[];
  readonly gitToken?: string;
  readonly pullNumber?: number;
  readonly immutableSnapshot?: boolean;
  /** Partial (scope-filtered) run: carry prior unanchored blockers forward. */
  readonly preservePriorUnanchored?: boolean;
  /** Ad-hoc scope-filtered run (e.g. CLI `--dir`): never consume/increment truncation streak or advance reviewer-wide checkpoint. */
  readonly scopeFiltered?: boolean;
  /** Optional `commentScope` propagated onto `ProducedReview`. */
  readonly commentScope?: string;
}): Promise<ProducedReview> {
  const {
    req,
    pull,
    conventions,
    scope,
    scopedFiles: rawScopedFiles,
    files: rawFiles,
    refreshPaths,
    incremental,
    priorSha,
    priorPatches,
    priorPartialPatches,
    priorDegradedAttemptSha,
    priorTruncatedStreak = 0,
    compareDeltaDiff,
    repoKey,
    cacheKeyPrefix,
    prefetchedResolved: rawPrefetchedResolved,
    gitToken,
    pullNumber,
    immutableSnapshot,
  } = input;
  const prefetchedResolved = rawPrefetchedResolved
    ? filterResolvedByCommentScope(rawPrefetchedResolved, input.commentScope)
    : undefined;
  const promptLayout: PromptLayout = req.promptLayout ?? DEFAULT_PROMPT_LAYOUT;
  const isSharedPrefix = promptLayout === "shared-prefix";
  const prewarmEnabled =
    resolvePrewarmPrefix(promptLayout, req.prewarmPrefix) &&
    req.promptCache !== false;
  if (req.prewarmPrefix === true && !isSharedPrefix) {
    req.logger.warn(
      "Ignoring prewarmPrefix because promptLayout is legacy; set promptLayout to shared-prefix to enable prefix pre-warming",
      {
        reviewer: req.reviewerName ?? "default",
        promptLayout,
      },
    );
  }
  const effectiveReviewerGuidance =
    req.guidance?.trim() || DEFAULT_REVIEW_GUIDANCE;
  const runStartMs = Date.now();
  const usageTotals = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
  let usageCostUsd: number | undefined;
  const tapTrace = (event: HarnessTraceEvent): void => {
    if (event.type === "usage") {
      if (Number.isFinite(event.inputTokens) && event.inputTokens > 0) {
        usageTotals.inputTokens += event.inputTokens;
      }
      if (Number.isFinite(event.outputTokens) && event.outputTokens > 0) {
        usageTotals.outputTokens += event.outputTokens;
      }
      if (Number.isFinite(event.cacheReadTokens) && event.cacheReadTokens > 0) {
        usageTotals.cacheReadTokens += event.cacheReadTokens;
      }
      if (
        Number.isFinite(event.cacheWriteTokens) &&
        event.cacheWriteTokens > 0
      ) {
        usageTotals.cacheWriteTokens += event.cacheWriteTokens;
      }
      if (
        event.costUsd !== undefined &&
        Number.isFinite(event.costUsd) &&
        event.costUsd >= 0
      ) {
        usageCostUsd = (usageCostUsd ?? 0) + event.costUsd;
      }
    }
    req.trace?.(event);
  };
  const { logger } = req;
  const { subdir, prefix } = scope;
  const focus = new Set(rawFiles.map((f) => f.path));

  // Agentic (explore the checkout with tools) is the default; a reviewer opts
  // out with agentic: false to run one-shot from the diff alone. When there is
  // no valid checkout on disk, force headless mode in an isolated empty temp
  // directory so agentic tools can never read an unrelated local directory.
  const requestedAgentic = req.agentic ?? true;
  const profile = req.profile ?? "chill";

  // Per-glob instructions that apply to at least one file being reassessed.
  const pathInstructions = (req.pathInstructions ?? [])
    .filter((pi) => {
      const match = picomatch(pi.glob, { dot: true });
      return rawFiles.some((f) => match(f.path));
    })
    .map((pi) => `(${pi.glob}) ${pi.instruction}`);

  const checkoutValid = isCheckoutValidForHead(req, pull.headSha);
  if (
    req.checkoutValid !== false &&
    req.verifiedHeadSha !== undefined &&
    req.verifiedHeadSha !== pull.headSha
  ) {
    logger.warn(
      "PR head moved after checkout verification; isolating review without local checkout",
      {
        verifiedHeadSha: req.verifiedHeadSha.slice(0, 12),
        headSha: pull.headSha.slice(0, 12),
      },
    );
  }
  const skills = checkoutValid
    ? loadSkills(req.workdir, req.skills, logger)
    : [];
  if (skills.length > 0) {
    logger.info("Loaded skills", { count: skills.length });
  }

  // The harness runs where the repo is checked out. Scope to the subdir only if
  // it actually exists on disk and matches the PR head; otherwise isolate the
  // harness inside a fresh empty temp directory so it never sees req.workdir or
  // process.cwd().
  const scoped =
    checkoutValid && subdir ? resolveWithin(req.workdir, subdir) : req.workdir;
  const hasCheckout = checkoutValid && existsSync(scoped);
  const agentic = requestedAgentic && hasCheckout;
  const treeMode = agentic && hasCheckout;
  const isolatedCwd = hasCheckout
    ? undefined
    : mkdtempSync(join(tmpdir(), "loupe-no-checkout-"));
  const harnessCwd = isolatedCwd ?? scoped;
  let diffLease: ReturnType<typeof acquireDiffFile> | undefined;
  let diffPath: string | undefined;

  const rawScopedPaths = rawScopedFiles.map((f) => f.path);
  const rawScopedCwdPaths = rawScopedFiles.map((f) =>
    f.path.slice(prefix.length),
  );
  const runVerifyCmd =
    treeMode &&
    Boolean(req.verifyCommand) &&
    shouldRunVerifyCommand(rawScopedPaths, req.verifyCommandGlobs);
  const typeCheckAc = new AbortController();
  const onTypeCheckSignalAbort = () => typeCheckAc.abort(req.signal?.reason);
  if (req.signal?.aborted) {
    typeCheckAc.abort(req.signal.reason);
  } else if (req.signal) {
    req.signal.addEventListener("abort", onTypeCheckSignalAbort, {
      once: true,
    });
  }
  let typeCheckSettled = false;

  try {
    if (treeMode && req.verifyCommand && !runVerifyCmd) {
      logger.info(
        "Skipping verifyCommand; no scoped files match verifyCommandGlobs",
        {
          reviewer: req.reviewerName ?? "default",
          scopedFiles: rawScopedPaths.length,
        },
      );
    }
    // Start verifyCommand eagerly before local git patch synthesis and context
    // gathering so type-checking overlaps with prep and primary LLM passes.
    const typeCheckPromise: Promise<TypeCheckResult> =
      runVerifyCmd && req.verifyCommand
        ? runTypeCheck(
            harnessCwd,
            req.verifyCommand,
            rawScopedCwdPaths,
            logger,
            req.runCache?.typeChecks,
            TYPE_CHECK_TIMEOUT_MS,
            typeCheckAc.signal,
          )
        : Promise.resolve<TypeCheckResult>({ status: "skipped" });
    void typeCheckPromise.finally(() => {
      typeCheckSettled = true;
    });

    const scopedFiles = hasCheckout
      ? await synthesizeMissingPatches(rawScopedFiles, {
          workdir: req.workdir,
          baseSha: pull.baseSha,
          headSha: pull.headSha,
          ...(gitToken ? { token: gitToken } : {}),
          ...(req.runCache?.synthesizedPatches
            ? { cache: req.runCache.synthesizedPatches }
            : {}),
          logger,
        })
      : rawScopedFiles;
    const files =
      scopedFiles === rawScopedFiles
        ? rawFiles
        : (() => {
            const byPath = new Map(
              scopedFiles.map((f) => [f.path, f] as const),
            );
            return rawFiles.map((f) => byPath.get(f.path) ?? f);
          })();

    // Under `shared-prefix`, build PR-canonical file/diff/context inputs across
    // the full PR (`pull.files`) so differently-scoped reviewers (e.g. code vs
    // docs vs migrations) produce byte-for-byte identical `sharedPrefix` bytes
    // and reuse one canonical temp `pr.diff` path, while placing each
    // reviewer's narrower `scopedPaths` in the prompt tail.
    const canonicalFiles: readonly DiffFile[] = !isSharedPrefix
      ? scopedFiles
      : req.canonicalFiles !== undefined
        ? req.canonicalFiles
        : pull.files.length === scopedFiles.length &&
            pull.files.every((f, i) => scopedFiles[i]?.path === f.path)
          ? scopedFiles
          : hasCheckout
            ? await (async () => {
                const scopedByPath = new Map(
                  scopedFiles.map((f) => [f.path, f] as const),
                );
                const seeded = pull.files.map(
                  (f) => scopedByPath.get(f.path) ?? f,
                );
                return synthesizeMissingPatches(seeded, {
                  workdir: req.workdir,
                  baseSha: pull.baseSha,
                  headSha: pull.headSha,
                  ...(gitToken ? { token: gitToken } : {}),
                  ...(req.runCache?.synthesizedPatches
                    ? { cache: req.runCache.synthesizedPatches }
                    : {}),
                  logger,
                });
              })()
            : pull.files;
    const promptSharedFiles = isSharedPrefix ? canonicalFiles : scopedFiles;
    const useCanonicalSharedContext =
      isSharedPrefix &&
      (canonicalFiles.length !== scopedFiles.length ||
        Boolean(subdir && harnessCwd === scoped));
    const contextCwd = useCanonicalSharedContext ? req.workdir : harnessCwd;
    const contextPrefix = useCanonicalSharedContext ? "" : prefix;

    if (requestedAgentic && !hasCheckout) {
      logger.warn(
        checkoutValid
          ? "Agentic review has no matching checkout on disk; forcing headless review in an isolated directory. Pass --workdir pointing at a checkout, or set agentic: false."
          : "Agentic review disabled because checkout is invalid; forcing headless review in an isolated directory.",
        { scoped, fallbackCwd: harnessCwd },
      );
    }

    // Agentic reviews with a real checkout get a changed-file TREE of every
    // in-scope PR file plus a diff file holding all their patches, and a focus
    // list when only some are being reassessed. Headless reviews (and runs
    // without a valid checkout) inline only the files under review.
    const hasShell = req.harness.capabilities?.shell !== false;
    const hasSubagents = req.harness.capabilities?.subagents !== false;
    const everystateAvailable = hasCheckout && hasShell && hasEverystate();
    const promptOpts = {
      guidance: req.guidance,
      untrustedGuidance: req.untrustedGuidance,
      reasoning: req.reasoning,
      profile,
      skills,
      procedure: req.procedure,
      conventions: conventions.text,
      subagents: hasSubagents,
      everystateAvailable,
      promptLayout,
      guidanceInUserTail: isSharedPrefix,
    };
    const systemPrompt = buildSystemPrompt({ ...promptOpts, agentic });
    const scanCache = immutableSnapshot ? req.runCache?.piScanCache : undefined;
    if (treeMode) {
      if (isSharedPrefix && req.canonicalDiffPath) {
        // Hold a refcounted lease on the shared canonical diff entry when
        // present in `runCache.diffFiles` so an early `runCache.dispose()`
        // cannot delete `pr.diff` while this reviewer is still reading it.
        const sharedDiffEntry = req.runCache?.diffFiles
          ? [...req.runCache.diffFiles.entries()].find(
              ([, entry]) => entry.path === req.canonicalDiffPath,
            )
          : undefined;
        if (sharedDiffEntry && req.runCache?.diffFiles) {
          const [sharedKey, entry] = sharedDiffEntry;
          entry.refs += 1;
          let released = false;
          const diffFilesMap = req.runCache.diffFiles;
          const pendingCleanup = req.runCache.pendingDiffCleanup;
          diffLease = {
            path: entry.path,
            release: () => {
              if (released) return;
              released = true;
              entry.refs -= 1;
              if (entry.refs <= 0) {
                diffFilesMap.delete(sharedKey);
                if (!tryRemoveDiffDir(entry.path)) {
                  pendingCleanup?.add(entry.path);
                }
              }
            },
          };
          diffPath = diffLease.path;
        } else {
          diffPath = req.canonicalDiffPath;
        }
      } else if (isSharedPrefix && req.runCache?.canonicalDiffLeases) {
        retainCanonicalDiffFile(promptSharedFiles, logger, req.runCache);
        diffLease = acquireDiffFile(promptSharedFiles, logger, req.runCache);
        diffPath = diffLease.path;
      } else {
        diffLease = acquireDiffFile(promptSharedFiles, logger, req.runCache);
        diffPath = diffLease.path;
      }
    }
    const contextCwdPaths = promptSharedFiles.map((f) =>
      contextPrefix && f.path.startsWith(contextPrefix)
        ? f.path.slice(contextPrefix.length)
        : f.path,
    );
    const scopeCacheKey = `${contextCwd}\0${contextPrefix}\0${contextCwdPaths.join("\0")}`;
    // Delta runs put the newly changed files first so call-site caps
    // (frontier size, rendered chars) never crowd them out on large PRs. Under
    // `shared-prefix`, keep the shared call-site block canonically ordered over
    // `promptSharedFiles` so full, incremental, and differently-scoped sibling
    // reviewers share identical prefix bytes, and append any omitted focus or
    // scope call sites in the tail.
    const deltaSubset = files.length < scopedFiles.length;
    const scopedSubsetOfCanonical =
      isSharedPrefix && scopedFiles.length < canonicalFiles.length;
    const prioritizeDeltaInSharedCallSites = deltaSubset && !isSharedPrefix;
    const callSiteFiles = prioritizeDeltaInSharedCallSites
      ? prioritizeDeltaFiles(scopedFiles, focus)
      : promptSharedFiles;
    const bundleCacheKey = callSiteCacheKey(
      contextCwd,
      contextPrefix,
      contextCwdPaths,
      prioritizeDeltaInSharedCallSites ? [...focus] : undefined,
    );
    const focusCwdPaths = new Set(
      [...focus].map((p) =>
        contextPrefix && p.startsWith(contextPrefix)
          ? p.slice(contextPrefix.length)
          : p,
      ),
    );
    // Callers of the exports this diff changes, found mechanically in the
    // checkout so the agent does not spend its turn budget grepping for them.
    // Diff paths are repo-relative; the checkout cwd is the subdir, so strip the
    // prefix to exclude/grep and add it back when rendering.
    const computeCallSiteBundle = async (): Promise<{
      readonly text: string;
      readonly exports: readonly ChangedExport[];
      readonly sites: ReadonlyMap<string, readonly CallSite[]>;
      readonly groups: readonly CallSiteGroup[];
      readonly includedCount: number;
    }> => {
      const rawExports = changedExports(
        callSiteFiles,
        req.runCache?.callSitesCache,
        { workdir: req.workdir },
      );
      const changed = rawExports.map((c) => ({
        ...c,
        file:
          contextPrefix && c.file.startsWith(contextPrefix)
            ? c.file.slice(contextPrefix.length)
            : c.file,
      }));
      const rawGroups = await transitiveCallSites(
        contextCwd,
        changed,
        new Set(contextCwdPaths),
        req.runCache?.callSitesCache,
      );
      // Keep delta exports first through grouping so the rendered cap keeps them.
      const groups = prioritizeDeltaInSharedCallSites
        ? prioritizeDeltaCallSiteGroups(rawGroups, focusCwdPaths)
        : rawGroups;
      const renderedCallSites = renderCallSitesSelection(groups, contextPrefix);
      const text = renderedCallSites.text;
      const rootByName = new Map<string, ChangedExport>();
      const ambiguousNames = new Set<string>();
      for (const exp of rawExports) {
        if (rootByName.has(exp.name)) {
          ambiguousNames.add(exp.name);
        } else {
          rootByName.set(exp.name, exp);
        }
      }
      const parentOf = new Map<string, string>();
      for (const g of groups) {
        if (g.via) parentOf.set(g.name, g.via.uses);
      }
      const resolveRootName = (name: string): string => {
        let cur = name;
        const visited = new Set<string>();
        while (!rootByName.has(cur) && parentOf.has(cur) && !visited.has(cur)) {
          visited.add(cur);
          cur = parentOf.get(cur) ?? cur;
        }
        return cur;
      };
      const sitesByExport = new Map<string, CallSite[]>();
      for (const g of groups) {
        let key: string;
        if (g.root) {
          key = exportCallSiteKey(
            `${contextPrefix}${g.root.file}`,
            g.root.name,
          );
        } else {
          const rootName = resolveRootName(g.name);
          const uniqueRoot = !ambiguousNames.has(rootName)
            ? rootByName.get(rootName)
            : undefined;
          key = uniqueRoot
            ? exportCallSiteKey(uniqueRoot.file, uniqueRoot.name)
            : rootName;
        }
        const list = sitesByExport.get(key) ?? [];
        for (const s of g.sites) {
          list.push(
            contextPrefix ? { ...s, path: `${contextPrefix}${s.path}` } : s,
          );
        }
        sitesByExport.set(key, list);
      }
      if (text) {
        logger.info("Located call sites of changed exports", {
          exports: changed.map((c) => c.name),
        });
      }
      return {
        text,
        exports: rawExports,
        sites: sitesByExport,
        groups,
        includedCount: renderedCallSites.includedCount,
      };
    };

    let callSitesPromise: Promise<string>;
    let callSiteDataPromise: Promise<
      | {
          readonly exports: readonly ChangedExport[];
          readonly sites: ReadonlyMap<string, readonly CallSite[]>;
          readonly groups?: readonly CallSiteGroup[];
          readonly includedCount?: number;
        }
      | undefined
    >;
    if (treeMode) {
      const existingText = req.runCache?.callSites.get(bundleCacheKey);
      if (existingText) {
        callSitesPromise = existingText;
        callSiteDataPromise =
          req.runCache?.callSiteData?.get(bundleCacheKey) ??
          Promise.resolve(undefined);
      } else {
        const bundlePromise = computeCallSiteBundle();
        const textPromise = bundlePromise.then((b) => b.text);
        const dataPromise = bundlePromise.then((b) => ({
          exports: b.exports,
          sites: b.sites,
          groups: b.groups,
          includedCount: b.includedCount,
        }));
        if (req.runCache) {
          req.runCache.callSites.set(bundleCacheKey, textPromise);
          textPromise.catch(() => {
            if (req.runCache?.callSites.get(bundleCacheKey) === textPromise) {
              req.runCache.callSites.delete(bundleCacheKey);
            }
          });
          req.runCache.callSiteData?.set(bundleCacheKey, dataPromise);
          dataPromise.catch(() => {
            if (
              req.runCache?.callSiteData?.get(bundleCacheKey) === dataPromise
            ) {
              req.runCache.callSiteData.delete(bundleCacheKey);
            }
          });
        }
        callSitesPromise = textPromise;
        callSiteDataPromise = dataPromise;
      }
    } else {
      callSitesPromise = Promise.resolve("");
      callSiteDataPromise = Promise.resolve(undefined);
    }

    const formalSpecsPromise: Promise<readonly FormalSpecHit[]> = treeMode
      ? getOrCachePromise(req.runCache?.formalSpecs, scopeCacheKey, () =>
          Promise.resolve(discoverFormalSpecs(contextCwd, contextCwdPaths)),
        )
      : Promise.resolve([]);

    const changedPaths = files.map((f) => f.path);
    const scopedPaths = scopedFiles.map((f) => f.path);
    const canonicalPaths = canonicalFiles.map((f) => f.path);
    // In `shared-prefix` mode, compute PR-shared context (hotspots, precedents,
    // incident memory, prior discussions) from PR-canonical paths so
    // differently-scoped, full, and incremental reviewers all hash to the exact
    // same prefix and pre-warm together.
    const sharedContextPaths = isSharedPrefix ? canonicalPaths : changedPaths;
    // When verification is enabled (default), overlap verifyCommand with the
    // primary LLM reviewers so clean runs pay max(tsc, llm) instead of
    // tsc + llm; typeCheckPromise is awaited before verification (and triggers
    // a focused diagnostic follow-up pass if real compiler errors appear).
    // When verification is disabled, await verifyCommand before primary so the
    // sole LLM pass receives compiler ground truth directly.
    const overlapTypeCheck = req.verify !== false;

    // Async call sites, formal spec discovery, static everystate run on
    // modified .tla/.cfg specs, and git churn hotspots run concurrently and
    // non-blockingly (each memoized across reviewers).
    const hotspotsDataPromise = (() => {
      if (
        !hasCheckout ||
        req.hotspots === false ||
        sharedContextPaths.length === 0
      ) {
        return Promise.resolve<readonly FileHotspot[]>([]);
      }
      const hotspotKey = `${req.workdir}\0${sharedContextPaths.join("\0")}`;
      return getOrCachePromise(req.runCache?.hotspotsData, hotspotKey, () =>
        collectChurnHotspots({
          workdir: req.workdir,
          files: sharedContextPaths,
          minRisk: "elevated",
        }).catch(() => [] as readonly FileHotspot[]),
      );
    })();
    const hotspotsPromise = (() => {
      if (
        !hasCheckout ||
        req.hotspots === false ||
        sharedContextPaths.length === 0
      ) {
        return Promise.resolve("");
      }
      const hotspotKey = `${req.workdir}\0${sharedContextPaths.join("\0")}`;
      return getOrCachePromise(req.runCache?.hotspots, hotspotKey, () =>
        hotspotsDataPromise
          .then((list) => formatHotspotsForPrompt(list))
          .catch(() => ""),
      );
    })();
    const focusPaths =
      deltaSubset || incremental === "delta" ? [...focus] : undefined;
    // The incremental patch depends only on the revisions and the exact focus
    // set. Fetch it alongside call sites, hotspots and formal checks.
    let deltaDiffPromise: Promise<string | undefined> | undefined;
    if (incremental === "delta" && priorSha && focusPaths?.length) {
      const compareFallback = (): string | undefined => {
        if (compareDeltaDiff === undefined) return undefined;
        if (compareDeltaDiff === "") return "";
        return filterDiffSectionsForPaths(compareDeltaDiff, focus);
      };
      if (hasCheckout) {
        const key = JSON.stringify([
          req.workdir,
          priorSha,
          pull.headSha,
          focusPaths,
        ]);
        const cache = req.runCache?.deltaDiffs;
        deltaDiffPromise = getOrCachePromise(cache, key, async () => {
          const patch = await computeIncrementalDeltaDiff(
            req.workdir,
            priorSha,
            pull.headSha,
            focusPaths,
            {
              token: gitToken,
              pullNumber,
              runCache: req.runCache,
            },
          );
          const resolved = patch ?? compareFallback();
          // A transient git failure resolves undefined. Let later reviewers retry.
          if (resolved === undefined && cache?.get(key) === deltaDiffPromise) {
            cache?.delete(key);
          }
          return resolved;
        });
      } else {
        deltaDiffPromise = Promise.resolve(compareFallback());
      }
    }
    const [
      deltaDiff,
      callSites,
      callSiteData,
      formalSpecHits,
      primaryTypeCheck,
      everystateReport,
      hotspotsText,
      rawHotspots,
    ] = await Promise.all([
      deltaDiffPromise,
      callSitesPromise,
      callSiteDataPromise,
      formalSpecsPromise,
      overlapTypeCheck
        ? Promise.resolve<TypeCheckResult>({ status: "skipped" })
        : typeCheckPromise,
      treeMode
        ? runEverystateOnChangedSpecs(contextCwd, contextCwdPaths, logger, {
            cache: req.runCache?.everystateRuns,
          })
        : Promise.resolve(undefined),
      hotspotsPromise,
      hotspotsDataPromise,
    ]);
    if (req.signal?.aborted) {
      throw new Error("Review aborted");
    }
    const repoChangedExports = callSiteData?.exports;
    const repoCallSites = callSiteData?.sites;

    const patchIdSkipMode = resolvePatchIdSkipMode(req.incremental);
    const guardChangedExports =
      repoChangedExports ??
      (patchIdSkipMode !== "off" && !pull.filesTruncated
        ? changedExports(scopedFiles, req.runCache?.callSitesCache, {
            workdir: hasCheckout ? req.workdir : undefined,
          })
        : undefined);
    const verifyCommandExpected = Boolean(
      req.verifyCommand &&
      shouldRunVerifyCommand(rawScopedPaths, req.verifyCommandGlobs),
    );
    const isTypeCheckCleanForSkip = (tc: TypeCheckResult): boolean =>
      !verifyCommandExpected ||
      (tc.status === "ran" && tc.exit === 0 && !tc.hasDiagnostics);
    const forceFull = "full" in req && Boolean(req.full);
    const effectivePriorPatches = forceFull
      ? undefined
      : incremental === "delta"
        ? (priorPatches ?? priorPartialPatches)
        : priorPartialPatches;
    const usedPartialPatches = Boolean(
      effectivePriorPatches &&
      effectivePriorPatches === priorPartialPatches &&
      priorPartialPatches !== priorPatches,
    );
    const patchSkipHeadBaseSha = usedPartialPatches
      ? (priorDegradedAttemptSha ?? priorSha)
      : priorSha;
    const needsPatchIdSkipEvaluation =
      patchIdSkipMode !== "off" &&
      (incremental === "delta" ||
        (incremental === "full" &&
          usedPartialPatches &&
          Boolean(patchSkipHeadBaseSha))) &&
      !pull.filesTruncated &&
      Boolean(effectivePriorPatches);

    const preLlmGitStartMs = Date.now();
    let mergeBaseDurationMs: number | undefined;
    let fileModesDurationMs: number | undefined;
    const mergeBaseShaPromise: Promise<string | undefined> =
      patchIdSkipMode !== "off" &&
      !pull.filesTruncated &&
      input.resolveMergeBaseSha
        ? input
            .resolveMergeBaseSha()
            .then((sha) => {
              mergeBaseDurationMs = Math.max(0, Date.now() - preLlmGitStartMs);
              return sha;
            })
            .catch(() => {
              mergeBaseDurationMs = Math.max(0, Date.now() - preLlmGitStartMs);
              return undefined;
            })
        : Promise.resolve(undefined);
    const canonicalPullPaths =
      req.runCache?.gitFileModes && !pull.filesTruncated
        ? pull.files.map((f) => f.path)
        : undefined;
    const headFileModesPromise: Promise<Map<string, string>> =
      patchIdSkipMode !== "off" && !pull.filesTruncated && hasCheckout
        ? cachedResolveGitFileModes(
            req.workdir,
            pull.headSha,
            scopedFiles.map((f) => f.path),
            input.gitToken,
            req.runCache,
            canonicalPullPaths,
          )
            .then((modes) => {
              fileModesDurationMs = Math.max(0, Date.now() - preLlmGitStartMs);
              return modes;
            })
            .catch(() => {
              fileModesDurationMs = Math.max(0, Date.now() - preLlmGitStartMs);
              return new Map<string, string>();
            })
        : Promise.resolve(new Map<string, string>());

    let currentMergeBaseSha: string | undefined;
    let headFileModes = new Map<string, string>();
    let resolvedPreLlmGitMeta = false;
    const ensurePreLlmGitMeta = async (): Promise<void> => {
      if (resolvedPreLlmGitMeta) return;
      const [mb, fm] = await Promise.all([
        mergeBaseShaPromise,
        headFileModesPromise,
      ]);
      currentMergeBaseSha = mb;
      headFileModes = fm;
      resolvedPreLlmGitMeta = true;
    };
    const attachFileModes = (list: readonly DiffFile[]): readonly DiffFile[] =>
      patchIdSkipMode !== "off"
        ? list.map((file) => {
            const mode = file.mode ?? headFileModes.get(file.path);
            return mode ? { ...file, mode } : file;
          })
        : list;

    if (needsPatchIdSkipEvaluation) {
      await ensurePreLlmGitMeta();
      logger.debug("Pre-LLM git metadata resolved", {
        deferred: false,
        mergeBaseDurationMs,
        fileModesDurationMs,
        totalMs: Math.max(0, Date.now() - preLlmGitStartMs),
      });
    } else if (patchIdSkipMode !== "off" && !pull.filesTruncated) {
      logger.debug(
        "Deferred pre-LLM git metadata until checkpoint persistence",
        { deferred: true },
      );
    }

    let mergeBaseDelta: MergeBaseDeltaResult | undefined;
    let headDelta: MergeBaseDeltaResult | undefined;
    let patchIdSkippedCount = 0;
    let patchIdShadowWouldSkip = 0;
    let pendingShadowEvaluation: PatchIdSkipEvaluation | undefined;
    let earlyTypeCheck: TypeCheckResult | undefined;
    let activeFiles: readonly DiffFile[] = files;
    let activeFocus: ReadonlySet<string> = focus;
    let activeRefreshPaths: ReadonlySet<string> = refreshPaths;
    let activeDeltaDiff: string | undefined = deltaDiff;
    let activePathInstructions: readonly string[] = pathInstructions;
    let activeChangedPaths: readonly string[] = changedPaths;
    let activeFocusPaths: readonly string[] | undefined = focusPaths;
    let activeHotspotsText = hotspotsText;

    if (needsPatchIdSkipEvaluation && effectivePriorPatches) {
      const scopedFilesWithModes = attachFileModes(scopedFiles);
      const candidateFilesWithModes = attachFileModes(files);
      const oldBaseSha = effectivePriorPatches.baseSha?.toLowerCase();
      const currentBaseSha = currentMergeBaseSha?.toLowerCase();
      const hasAnyScopedPatchMatch = scopedFilesWithModes.some(
        (f) =>
          Boolean(f.mode) &&
          patchIdMatches(
            effectivePriorPatches.filePatchIds[f.path],
            computeFileSkipFingerprint(f),
          ),
      );
      const hasAnyCandidatePatchMatch = candidateFilesWithModes.some(
        (f) =>
          Boolean(f.mode) &&
          patchIdMatches(
            effectivePriorPatches.filePatchIds[f.path],
            computeFileSkipFingerprint(f),
          ),
      );

      const mergeBasePromise: Promise<MergeBaseDeltaResult | undefined> =
        !oldBaseSha || !currentBaseSha
          ? Promise.resolve(undefined)
          : oldBaseSha === currentBaseSha
            ? Promise.resolve<MergeBaseDeltaResult>({ status: "same_base" })
            : hasAnyScopedPatchMatch && input.fetchMergeBaseDelta
              ? input.fetchMergeBaseDelta(oldBaseSha, currentBaseSha)
              : Promise.resolve(undefined);

      const headDeltaPromise: Promise<MergeBaseDeltaResult | undefined> =
        !hasAnyScopedPatchMatch
          ? Promise.resolve(undefined)
          : !patchSkipHeadBaseSha || !input.fetchMergeBaseDelta
            ? Promise.resolve<MergeBaseDeltaResult>({ status: "failed" })
            : input.fetchMergeBaseDelta(patchSkipHeadBaseSha, pull.headSha);

      const openThreadsPromise: Promise<OpenThreadsLookupResult> =
        hasAnyCandidatePatchMatch && input.fetchOpenThreadPaths
          ? input.fetchOpenThreadPaths()
          : Promise.resolve<OpenThreadsLookupResult>({
              status: "ok",
              paths: new Set(),
            });

      const [resolvedMergeBaseDelta, resolvedHeadDelta, openThreadPaths] =
        await Promise.all([
          mergeBasePromise,
          headDeltaPromise,
          openThreadsPromise,
        ]);
      mergeBaseDelta = resolvedMergeBaseDelta;
      headDelta = resolvedHeadDelta;

      const effectiveMergeBaseDelta: MergeBaseDeltaResult =
        mergeBaseDelta ??
        (currentBaseSha && oldBaseSha === currentBaseSha
          ? { status: "same_base" }
          : { status: "failed" });
      const evaluation = evaluatePatchIdSkip({
        mode: patchIdSkipMode,
        candidateFiles: candidateFilesWithModes,
        priorPatches: effectivePriorPatches,
        currentBaseSha: currentMergeBaseSha,
        mergeBaseDelta: effectiveMergeBaseDelta,
        headDelta: resolvedHeadDelta,
        openThreadPaths,
        workdir: hasCheckout ? req.workdir : undefined,
        changedExports: guardChangedExports,
        callSites: repoCallSites,
        requireFileMode: true,
        typeCheckFailed:
          !overlapTypeCheck && !isTypeCheckCleanForSkip(primaryTypeCheck),
      });

      if (patchIdSkipMode === "shadow") {
        if (verifyCommandExpected && overlapTypeCheck) {
          // Keep primary review concurrent with verifyCommand and emit shadow
          // telemetry once verification settles using the exact same clean
          // predicate as `on` mode.
          pendingShadowEvaluation = evaluation;
        } else {
          patchIdShadowWouldSkip = evaluation.wouldSkipFiles.length;
          logger.info("Patch-id incremental skip shadow evaluation", {
            reviewer: req.reviewerName ?? "default",
            patchIdSkipShadow: evaluation,
          });
        }
      } else if (
        evaluation.wouldSkipFiles.length > 0 &&
        (!usedPartialPatches || evaluation.keptFiles.length > 0)
      ) {
        // When verifyCommand is configured for this scope, always await its
        // completion before skipping any file; timeouts, spawn errors, or
        // diagnostics fail open and review all delta files.
        let tcForSkip: TypeCheckResult | undefined;
        let typeCheckBlocksSkip = false;
        if (verifyCommandExpected) {
          tcForSkip = overlapTypeCheck
            ? await typeCheckPromise
            : primaryTypeCheck;
          if (req.signal?.aborted) {
            throw new Error("Review aborted");
          }
          if (!isTypeCheckCleanForSkip(tcForSkip)) {
            earlyTypeCheck = tcForSkip;
            typeCheckBlocksSkip = true;
            logger.warn(
              "verifyCommand failed, timed out, or reported diagnostics on patch-id-matched push; failing open and reviewing all delta files",
              {
                reviewer: req.reviewerName ?? "default",
                candidateFiles: files.length,
                verifyStatus: tcForSkip.status,
                ...(tcForSkip.exit !== undefined
                  ? { verifyExit: tcForSkip.exit }
                  : {}),
              },
            );
          }
        }

        if (!typeCheckBlocksSkip) {
          if (evaluation.keptFiles.length === 0) {
            logger.info("Patch-id incremental skip skipped all delta files", {
              reviewer: req.reviewerName ?? "default",
              skippedCount: evaluation.wouldSkipFiles.length,
              skippedFiles: evaluation.wouldSkipFiles,
              baseMoved: evaluation.baseMoved,
              ...(evaluation.mergeBaseDeltaCount !== undefined
                ? { mergeBaseDeltaCount: evaluation.mergeBaseDeltaCount }
                : {}),
            });
            if (req.signal?.aborted) {
              throw new Error("Review aborted");
            }
            const swept =
              !pull.filesTruncated && input.sweepOnAllSkipped
                ? await input.sweepOnAllSkipped()
                : {
                    clearedThreadIds: [] as readonly string[],
                    sweptCount: 0,
                  };
            if (req.signal?.aborted) {
              throw new Error("Review aborted");
            }
            return makeEmptyProduced(
              req,
              pull,
              "All in-scope changes matched prior reviewed patch-ids; skipped reassessment.",
              {
                incremental: "delta",
                ...(tcForSkip?.status === "ran"
                  ? { typeCheck: "ran" as const }
                  : {}),
                patchIdSkipped: evaluation.wouldSkipFiles.length,
                clearedThreadIds: swept.clearedThreadIds,
                sweptStranded: swept.sweptCount > 0,
              },
            );
          }
          const skippedSet = new Set(evaluation.wouldSkipFiles);
          patchIdSkippedCount = skippedSet.size;
          activeFiles = files.filter((f) => !skippedSet.has(f.path));
          activeFocus = new Set(activeFiles.map((f) => f.path));
          activeRefreshPaths = new Set(
            [...refreshPaths].filter((p) => !skippedSet.has(p)),
          );
          activeDeltaDiff = deltaDiff
            ? filterDiffSectionsForPaths(deltaDiff, activeFocus)
            : undefined;
          activeChangedPaths = activeFiles.map((f) => f.path);
          activeFocusPaths =
            activeFiles.length < scopedFiles.length || incremental === "delta"
              ? [...activeFocus]
              : undefined;
          activePathInstructions = (req.pathInstructions ?? [])
            .filter((pi) => {
              const match = picomatch(pi.glob, { dot: true });
              return activeFiles.some((f) => match(f.path));
            })
            .map((pi) => `(${pi.glob}) ${pi.instruction}`);
          if (rawHotspots.length > 0) {
            activeHotspotsText = formatHotspotsForPrompt(
              rawHotspots.filter((h) => activeFocus.has(h.path)),
            );
          }
          logger.info("Patch-id incremental skip applied", {
            reviewer: req.reviewerName ?? "default",
            skippedCount: evaluation.wouldSkipFiles.length,
            skippedFiles: evaluation.wouldSkipFiles,
            keptCount: evaluation.keptFiles.length,
            keptFiles: evaluation.keptFiles,
            guardReasons: evaluation.guardReasons,
          });
        }
      }
    }

    const formalSpecs =
      formalSpecHits.length > 0
        ? renderFormalSpecs(formalSpecHits, contextPrefix)
        : "";
    if (formalSpecHits.length > 0) {
      logger.info("Discovered formal TLA+ specs for changed files", {
        specs: formalSpecHits.map((h) => h.dir),
      });
    }
    const priorDiscussionsSelection = prefetchedResolved?.length
      ? selectPriorDiscussions(
          prefetchedResolved,
          new Set(isSharedPrefix ? canonicalPaths : scopedPaths),
        )
      : { text: "", included: new Set<OpenLoupeFinding>() };
    const priorDiscussions = priorDiscussionsSelection.text;
    const activeContextPaths = isSharedPrefix
      ? sharedContextPaths
      : activeChangedPaths;
    const precedentsMarkdown =
      req.precedentsText !== undefined
        ? req.precedentsText
        : req.precedentsFile && checkoutValid
          ? readPrecedentsFile(req.workdir, req.precedentsFile)
          : "";
    const precedents = precedentsMarkdown
      ? selectPrecedents(precedentsMarkdown, activeContextPaths)
      : "";
    const incidentMemoryMarkdown =
      req.incidentMemoryText !== undefined
        ? req.incidentMemoryText
        : req.incidentMemoryFile && checkoutValid
          ? readPrecedentsFile(req.workdir, req.incidentMemoryFile)
          : "";
    const incidentMemory = incidentMemoryMarkdown
      ? selectPrecedents(incidentMemoryMarkdown, activeContextPaths)
      : "";
    const computeCallSitesSupplement = (
      targetCwdPaths: ReadonlySet<string>,
    ): string => {
      if (!isSharedPrefix || !callSiteData?.groups) return "";
      const includedCount =
        callSiteData.includedCount ?? callSiteData.groups.length;
      if (includedCount >= callSiteData.groups.length) return "";
      const omittedTargetGroups = callSiteData.groups
        .slice(includedCount)
        .filter((g) => g.root && targetCwdPaths.has(g.root.file));
      return omittedTargetGroups.length > 0
        ? renderCallSites(omittedTargetGroups, contextPrefix)
        : "";
    };
    const needsScopeOrDeltaSupplement =
      isSharedPrefix && (deltaSubset || scopedSubsetOfCanonical);
    let deltaCallSitesSupplement = needsScopeOrDeltaSupplement
      ? computeCallSitesSupplement(focusCwdPaths)
      : "";
    if (
      treeMode &&
      needsScopeOrDeltaSupplement &&
      (callSiteData?.exports.length ?? 0) > 30
    ) {
      const includedCount =
        callSiteData?.includedCount ?? callSiteData?.groups?.length ?? 0;
      const includedKeys = new Set(
        (callSiteData?.groups ?? [])
          .slice(0, includedCount)
          .flatMap((g) =>
            !g.via && g.root ? [`${g.root.file}\0${g.root.name}`] : [],
          ),
      );
      const missingFocusExports = (callSiteData?.exports ?? [])
        .map((c) => ({
          ...c,
          file:
            contextPrefix && c.file.startsWith(contextPrefix)
              ? c.file.slice(contextPrefix.length)
              : c.file,
        }))
        .filter(
          (c) =>
            focusCwdPaths.has(c.file) &&
            !includedKeys.has(`${c.file}\0${c.name}`),
        );
      if (missingFocusExports.length > 0) {
        const extraGroups = await transitiveCallSites(
          contextCwd,
          missingFocusExports,
          new Set(contextCwdPaths),
          req.runCache?.callSitesCache,
        );
        const renderedExtra = renderCallSites(extraGroups, contextPrefix);
        if (renderedExtra) deltaCallSitesSupplement = renderedExtra;
      }
    }
    const supplementTargetPaths =
      activeFocusPaths ?? (scopedSubsetOfCanonical ? scopedPaths : undefined);
    const focusPrecedentsSupplement =
      needsScopeOrDeltaSupplement &&
      precedentsMarkdown &&
      supplementTargetPaths?.length
        ? selectPrecedentsSupplement(
            precedentsMarkdown,
            sharedContextPaths,
            supplementTargetPaths,
          )
        : "";
    const focusIncidentMemorySupplement =
      needsScopeOrDeltaSupplement &&
      incidentMemoryMarkdown &&
      supplementTargetPaths?.length
        ? selectPrecedentsSupplement(
            incidentMemoryMarkdown,
            sharedContextPaths,
            supplementTargetPaths,
          )
        : "";
    const focusPriorDiscussionsSupplement =
      needsScopeOrDeltaSupplement &&
      prefetchedResolved?.length &&
      supplementTargetPaths?.length
        ? renderPriorDiscussions(
            prefetchedResolved.filter(
              (r) => !priorDiscussionsSelection.included.has(r),
            ),
            new Set(supplementTargetPaths),
          )
        : "";
    const commonPrompt = {
      title: pull.title,
      description: pull.description,
      pathInstructions: activePathInstructions,
      timezone: req.timezone,
      precedents: precedents || undefined,
      precedentsSupplement: focusPrecedentsSupplement || undefined,
      hotspots:
        (isSharedPrefix ? hotspotsText : activeHotspotsText) || undefined,
      incidentMemory: incidentMemory || undefined,
      incidentMemorySupplement: focusIncidentMemorySupplement || undefined,
      priorDiscussions: priorDiscussions || undefined,
      priorDiscussionsSupplement: focusPriorDiscussionsSupplement || undefined,
      promptLayout,
      untrustedGuidance: req.untrustedGuidance,
      ...(isSharedPrefix
        ? {
            reviewerGuidance: req.untrustedGuidance
              ? req.guidance?.trim()
              : effectiveReviewerGuidance,
            reviewerProfile: profile,
            reviewerReasoning: req.reasoning,
          }
        : {}),
    };
    const buildHeadlessUserPromptParts = (
      legReasoning?: ReasoningEffort,
      overrideFiles?: readonly DiffFile[],
    ): UserPromptParts =>
      buildUserPromptParts({
        ...commonPrompt,
        ...(isSharedPrefix ? { reviewerReasoning: legReasoning } : {}),
        files: overrideFiles ?? activeFiles,
        typeCheckReport: (earlyTypeCheck ?? primaryTypeCheck).report,
      });
    const headlessUserPromptParts = buildHeadlessUserPromptParts(req.reasoning);

    const enclosingSymbol = hasCheckout
      ? createEnclosingSymbolResolver(
          req.workdir,
          activeFiles,
          req.runCache?.callSitesCache,
        )
      : undefined;

    const resolvedSharding = resolveShardingConfig(req.sharding);
    const shardDecision =
      agentic && hasCheckout && diffPath
        ? shouldShardReview(activeFiles, resolvedSharding, {
            deltaDiff: activeDeltaDiff,
            ...(req.inlineDiffMaxChars !== undefined
              ? { inlineDiffMaxChars: req.inlineDiffMaxChars }
              : {}),
          })
        : {
            shouldShard: false,
            totalDiffChars: 0,
            measuredSource: "full" as const,
          };
    const reviewShards: readonly ReviewShard[] = shardDecision.shouldShard
      ? partitionFilesIntoShards(activeFiles, {
          config: resolvedSharding,
          changedExports: repoChangedExports,
          callSites: repoCallSites,
          deltaDiff: activeDeltaDiff,
          ...(req.inlineDiffMaxChars !== undefined
            ? { inlineDiffMaxChars: req.inlineDiffMaxChars }
            : {}),
        })
      : [];
    const isSharded = reviewShards.length > 1;
    if (isSharded) {
      logger.info("Sharding large review", {
        reviewer: req.reviewerName ?? "default",
        shards: reviewShards.length,
        focusFiles: activeFiles.length,
        totalDiffChars: shardDecision.totalDiffChars,
        measuredSource: shardDecision.measuredSource,
      });
    }
    const shareIncrementalFocusInPrefix = Boolean(
      isSharedPrefix &&
      activeFocusPaths?.length &&
      !isSharded &&
      req.ensembleModels &&
      req.ensembleModels.length >= 2,
    );
    const tailScopedPaths = scopedSubsetOfCanonical ? scopedPaths : undefined;
    const agenticUserPromptParts = diffPath
      ? buildUserPromptParts({
          ...commonPrompt,
          files: promptSharedFiles,
          diffPath,
          inlineDiffMaxChars: req.inlineDiffMaxChars,
          shell: hasShell,
          cwdSubdir: subdir && harnessCwd === scoped ? subdir : undefined,
          callSites,
          callSitesSupplement: deltaCallSitesSupplement || undefined,
          formalSpecs,
          everystateReport,
          typeCheckReport: (earlyTypeCheck ?? primaryTypeCheck).report,
          scopedPaths: tailScopedPaths,
          focusPaths: activeFocusPaths,
          priorSha,
          headSha: pull.headSha,
          deltaDiff: activeDeltaDiff,
          ...(shareIncrementalFocusInPrefix
            ? { shareIncrementalFocusInPrefix: true }
            : {}),
        })
      : headlessUserPromptParts;
    const agenticUserPrompt = agenticUserPromptParts.prompt;
    const unshardedDiffInlined =
      Boolean(diffPath) &&
      (willInlineAgenticDiff({
        files: promptSharedFiles,
        diffPath,
        focusPaths: activeFocusPaths,
        deltaDiff: activeDeltaDiff,
        inlineDiffMaxChars: req.inlineDiffMaxChars,
      }).inlined ||
        Boolean(
          isSharedPrefix &&
          !activeFocusPaths?.length &&
          tailScopedPaths?.length &&
          willInlineAgenticDiff({
            files: promptSharedFiles,
            diffPath,
            focusPaths: tailScopedPaths,
            deltaDiff: activeDeltaDiff,
            inlineDiffMaxChars: req.inlineDiffMaxChars,
          }).inlined,
        ));

    type ShardPlan = {
      readonly shard: ReviewShard;
      readonly diffInlined: boolean;
      readonly getHeadlessPromptParts: (
        legReasoning?: ReasoningEffort,
        overrideFiles?: readonly DiffFile[],
      ) => UserPromptParts;
      readonly getAgenticPromptParts: (
        legHasShell: boolean,
        legReasoning?: ReasoningEffort,
      ) => UserPromptParts;
    };
    const shardPlans: readonly ShardPlan[] = isSharded
      ? reviewShards.map((shard) => {
          const shardPathSet = new Set(shard.paths);
          const shardPathInstructions = (req.pathInstructions ?? [])
            .filter((pi) => {
              const match = picomatch(pi.glob, { dot: true });
              return shard.files.some((f) => match(f.path));
            })
            .map((pi) => `(${pi.glob}) ${pi.instruction}`);
          // In `shared-prefix` mode, keep scope-wide hotspots, precedents,
          // incident memory, and prior discussions in the PR-shared prefix so
          // all shards of the same PR share a byte-identical KV cache prefix.
          // When PR-wide prior discussions hit the cap, append any omitted
          // shard-scoped threads in the tail so a shard never drops its own
          // resolved discussion history.
          const shardHotspots = isSharedPrefix
            ? hotspotsText
            : rawHotspots.length > 0
              ? formatHotspotsForPrompt(
                  rawHotspots.filter((h) => shardPathSet.has(h.path)),
                )
              : "";
          const shardPrecedents = isSharedPrefix
            ? precedents
            : precedentsMarkdown
              ? selectPrecedents(precedentsMarkdown, shard.paths)
              : "";
          const shardPrecedentsSupplement =
            isSharedPrefix && precedentsMarkdown
              ? selectPrecedentsSupplement(
                  precedentsMarkdown,
                  sharedContextPaths,
                  shard.paths,
                )
              : "";
          const shardIncidentMemory = isSharedPrefix
            ? incidentMemory
            : incidentMemoryMarkdown
              ? selectPrecedents(incidentMemoryMarkdown, shard.paths)
              : "";
          const shardIncidentMemorySupplement =
            isSharedPrefix && incidentMemoryMarkdown
              ? selectPrecedentsSupplement(
                  incidentMemoryMarkdown,
                  sharedContextPaths,
                  shard.paths,
                )
              : "";
          const shardCwdPathSet = new Set(
            shard.paths.map((p) =>
              contextPrefix && p.startsWith(contextPrefix)
                ? p.slice(contextPrefix.length)
                : p,
            ),
          );
          const shardCallSitesSupplement = isSharedPrefix
            ? computeCallSitesSupplement(shardCwdPathSet)
            : "";
          const shardPriorDiscussions = isSharedPrefix
            ? priorDiscussions
            : prefetchedResolved?.length
              ? renderPriorDiscussions(prefetchedResolved, shardPathSet)
              : "";
          const shardPriorDiscussionsSupplement =
            isSharedPrefix && prefetchedResolved?.length
              ? renderPriorDiscussions(
                  prefetchedResolved.filter(
                    (r) => !priorDiscussionsSelection.included.has(r),
                  ),
                  shardPathSet,
                )
              : "";
          const shardOtherChangedExports = formatOtherShardExports(
            shardPathSet,
            repoChangedExports,
          );
          const shardDeltaDiff = activeDeltaDiff
            ? filterDiffSectionsForPaths(activeDeltaDiff, shardPathSet)
            : undefined;
          const makeShardCommonPrompt = (legReasoning?: ReasoningEffort) => ({
            title: pull.title,
            description: pull.description,
            pathInstructions: shardPathInstructions,
            timezone: req.timezone,
            precedents: shardPrecedents || undefined,
            precedentsSupplement: shardPrecedentsSupplement || undefined,
            hotspots: shardHotspots || undefined,
            incidentMemory: shardIncidentMemory || undefined,
            incidentMemorySupplement:
              shardIncidentMemorySupplement || undefined,
            priorDiscussions: shardPriorDiscussions || undefined,
            priorDiscussionsSupplement:
              shardPriorDiscussionsSupplement || undefined,
            promptLayout,
            untrustedGuidance: req.untrustedGuidance,
            ...(isSharedPrefix
              ? {
                  reviewerGuidance: req.untrustedGuidance
                    ? req.guidance?.trim()
                    : effectiveReviewerGuidance,
                  reviewerProfile: profile,
                  reviewerReasoning: legReasoning,
                }
              : {}),
          });
          const cachedHeadlessParts = new Map<string, UserPromptParts>();
          const getHeadlessPromptParts = (
            legReasoning?: ReasoningEffort,
            overrideFiles?: readonly DiffFile[],
          ): UserPromptParts => {
            const effectiveReasoning = isSharedPrefix
              ? legReasoning
              : undefined;
            if (overrideFiles) {
              return buildUserPromptParts({
                ...makeShardCommonPrompt(effectiveReasoning),
                files: overrideFiles,
                typeCheckReport: (earlyTypeCheck ?? primaryTypeCheck).report,
              });
            }
            const cacheKeyForParts = effectiveReasoning ?? "";
            let parts = cachedHeadlessParts.get(cacheKeyForParts);
            if (!parts) {
              parts = buildUserPromptParts({
                ...makeShardCommonPrompt(effectiveReasoning),
                files: shard.files,
                typeCheckReport: (earlyTypeCheck ?? primaryTypeCheck).report,
              });
              cachedHeadlessParts.set(cacheKeyForParts, parts);
            }
            return parts;
          };
          const shardDiffInlined =
            Boolean(diffPath) &&
            willInlineAgenticDiff({
              files: promptSharedFiles,
              diffPath,
              focusPaths: shard.paths,
              deltaDiff: shardDeltaDiff,
              inlineDiffMaxChars: req.inlineDiffMaxChars,
            }).inlined;
          const cachedAgenticParts = new Map<string, UserPromptParts>();
          const buildShardAgenticPromptParts = (
            legHasShell: boolean,
            legReasoning?: ReasoningEffort,
          ): UserPromptParts => {
            if (!diffPath) return getHeadlessPromptParts(legReasoning);
            return buildUserPromptParts({
              ...makeShardCommonPrompt(legReasoning),
              files: promptSharedFiles,
              diffPath,
              inlineDiffMaxChars: req.inlineDiffMaxChars,
              shell: legHasShell,
              cwdSubdir: subdir && harnessCwd === scoped ? subdir : undefined,
              callSites,
              callSitesSupplement: shardCallSitesSupplement || undefined,
              formalSpecs,
              everystateReport,
              typeCheckReport: (earlyTypeCheck ?? primaryTypeCheck).report,
              focusPaths: shard.paths,
              priorSha,
              headSha: pull.headSha,
              deltaDiff: shardDeltaDiff,
              shard: {
                index: shard.index,
                total: shard.total,
                ...(shardOtherChangedExports
                  ? { otherChangedExports: shardOtherChangedExports }
                  : {}),
              },
            });
          };
          return {
            shard,
            diffInlined: shardDiffInlined,
            getHeadlessPromptParts,
            getAgenticPromptParts: (
              legHasShell: boolean,
              legReasoning?: ReasoningEffort,
            ): UserPromptParts => {
              const effectiveReasoning = isSharedPrefix
                ? legReasoning
                : undefined;
              const cacheKeyForParts = `${legHasShell ? "1" : "0"}:${effectiveReasoning ?? ""}`;
              let parts = cachedAgenticParts.get(cacheKeyForParts);
              if (!parts) {
                parts = buildShardAgenticPromptParts(
                  legHasShell,
                  effectiveReasoning,
                );
                cachedAgenticParts.set(cacheKeyForParts, parts);
              }
              return parts;
            },
          };
        })
      : [];

    // Stable prompt-cache key per repo+reviewer so whip reuses the cached system
    // prefix across runs (and its own turns within a run). Omitted when a
    // reviewer opted out of prompt caching (promptCache:false).
    const cacheKey = req.promptCache !== false ? cacheKeyPrefix : undefined;

    // Noise profile: hard-filter by severity (the prompt asks too, this enforces).
    const keep = new Set(severitiesForProfile(profile));

    const counts = {
      mode: (agentic ? "agentic" : "headless") as ReviewDiagnostics["mode"],
      malformedFindings: 0,
      malformedConcerns: 0,
      salvagedFindings: 0,
      outOfScope: 0,
      profileDropped: 0,
    };

    type ResolvedLeg = {
      readonly model: string | undefined;
      readonly harness: Harness;
      readonly harnessEnv: Record<string, string>;
      readonly reasoning: ReasoningEffort | undefined;
      readonly maxTurns: number | undefined;
      readonly compactionMaxTokens: number | undefined;
      readonly cacheRetention: PromptCacheRetention | undefined;
    };

    const headlessSystemPrompt = buildSystemPrompt({
      ...promptOpts,
      agentic: false,
    });

    const promptsForLeg = (leg: ResolvedLeg) => {
      if (leg.harness === req.harness && leg.reasoning === req.reasoning) {
        return {
          system: systemPrompt,
          headlessSystem: headlessSystemPrompt,
          agenticUser: agenticUserPrompt,
          agenticUserParts: agenticUserPromptParts,
          headlessUserParts: headlessUserPromptParts,
          hasShell,
        };
      }
      const legHasShell = leg.harness.capabilities?.shell !== false;
      const legHasSubagents = leg.harness.capabilities?.subagents !== false;
      const legPromptOpts = {
        ...promptOpts,
        reasoning: leg.reasoning,
        subagents: legHasSubagents,
        everystateAvailable: hasCheckout && legHasShell && hasEverystate(),
      };
      const legCommonPrompt = isSharedPrefix
        ? { ...commonPrompt, reviewerReasoning: leg.reasoning }
        : commonPrompt;
      const legHeadlessParts = isSharedPrefix
        ? buildHeadlessUserPromptParts(leg.reasoning)
        : headlessUserPromptParts;
      const legAgenticParts = diffPath
        ? legHasShell === hasShell &&
          (!isSharedPrefix || leg.reasoning === req.reasoning)
          ? agenticUserPromptParts
          : buildUserPromptParts({
              ...legCommonPrompt,
              files: promptSharedFiles,
              diffPath,
              inlineDiffMaxChars: req.inlineDiffMaxChars,
              shell: legHasShell,
              cwdSubdir: subdir && harnessCwd === scoped ? subdir : undefined,
              callSites,
              callSitesSupplement: deltaCallSitesSupplement || undefined,
              formalSpecs,
              everystateReport,
              typeCheckReport: (earlyTypeCheck ?? primaryTypeCheck).report,
              scopedPaths: tailScopedPaths,
              focusPaths: activeFocusPaths,
              priorSha,
              headSha: pull.headSha,
              deltaDiff: activeDeltaDiff,
              ...(shareIncrementalFocusInPrefix
                ? { shareIncrementalFocusInPrefix: true }
                : {}),
            })
        : legHeadlessParts;
      return {
        system: buildSystemPrompt({ ...legPromptOpts, agentic }),
        headlessSystem: buildSystemPrompt({ ...legPromptOpts, agentic: false }),
        agenticUser: legAgenticParts.prompt,
        agenticUserParts: legAgenticParts,
        headlessUserParts: legHeadlessParts,
        hasShell: legHasShell,
      };
    };

    const resolveLegTargetKey = (leg: ResolvedLeg): string | undefined =>
      leg.harness.resolveCacheTarget?.({
        model: leg.model,
        env: leg.harnessEnv,
        whipConfig: req.whipConfig,
      });

    const resolveIsolatedLegCacheKey = (
      leg: ResolvedLeg,
      tag: string,
      cacheKeySuffix?: string,
    ): string | undefined => {
      if (!cacheKey) return undefined;
      const baseLegCacheKey =
        tag === "ensemble" && leg.model
          ? `${cacheKey}/${leg.harness.name}/${leg.model}${leg.reasoning ? `@reasoning=${leg.reasoning}` : ""}`
          : cacheKey;
      return cacheKeySuffix
        ? `${baseLegCacheKey}${cacheKeySuffix}`
        : baseLegCacheKey;
    };

    const resolveLegCacheKey = (
      leg: ResolvedLeg,
      tag: string,
      cacheKeySuffix?: string,
    ): string | undefined => {
      if (!cacheKey) return undefined;
      if (isSharedPrefix) {
        // Non-shard follow-up passes (e.g. `/typecheck`) run standalone without
        // shared-prefix continuation suppression, so keep reviewer/leg identity
        // isolated instead of sharing a key across concurrent reviewers.
        if (cacheKeySuffix && !cacheKeySuffix.startsWith("/shard:")) {
          return resolveIsolatedLegCacheKey(leg, tag, cacheKeySuffix);
        }
        return buildSharedCacheKey({
          repoKey,
          headSha: pull.headSha,
          model: leg.model,
          targetKey: resolveLegTargetKey(leg),
        });
      }
      return resolveIsolatedLegCacheKey(leg, tag, cacheKeySuffix);
    };

    // Run one model leg and return its (scope-, profile-filtered, diff-anchored)
    // findings. A subprocess failure or unparseable output from the agentic run
    // falls back once to a one-shot diff-only review so something still posts;
    // the fallback's own failure propagates. `tag` labels the provenance of the
    // pass on trace events ("primary" for the single/majority model, "ensemble"
    // for an ensemble leg); the model id is appended when known.
    const localShardLimiters = new Map<string, ConcurrencyLimiter>();
    const getShardLimiter = (leg: ResolvedLeg): ConcurrencyLimiter => {
      const store = req.runCache?.shardLimiters ?? localShardLimiters;
      const key = `${leg.harness.name}:${normalizeModelId(leg.model ?? req.model ?? "default")}`;
      let limiter = store.get(key);
      if (!limiter) {
        limiter = createConcurrencyLimiter(resolvedSharding.concurrency);
        store.set(key, limiter);
      }
      return limiter;
    };

    type ProduceOneResult = {
      inline: Finding[];
      review: ReviewOutput;
      dropped: Note[];
      resolvedModel: string | undefined;
      resolvedModels: readonly string[];
      ranFallback: boolean;
      wrapUpHit: boolean;
      diffInlined: boolean;
      fallbackCoveredPaths?: ReadonlySet<string>;
      fallbackPatchCoveredPaths?: ReadonlySet<string>;
      failedFallbackBatchCount?: number;
    };

    const produceOne = async (
      leg: ResolvedLeg,
      tag = "primary",
      runOpts?: {
        readonly systemPromptOverride?: string;
        readonly sharedCacheKeyOverride?: boolean;
        readonly userPromptOverride?: string;
        readonly sharedUserPrefixLengthOverride?: number;
        readonly getHeadlessUserPromptParts?: (
          reasoning?: ReasoningEffort,
          overrideFiles?: readonly DiffFile[],
        ) => UserPromptParts;
        readonly maxTurnsOverride?: number;
        readonly cacheKeySuffix?: string;
        readonly phaseSuffix?: string;
        readonly diffInlined?: boolean;
        readonly disableFallback?: boolean;
        readonly focusFilesOverride?: readonly DiffFile[];
        readonly fallbackFilesOverride?: readonly DiffFile[];
        readonly skipProfileFilter?: boolean;
      },
    ): Promise<ProduceOneResult> => {
      const passFiles = runOpts?.focusFilesOverride ?? activeFiles;
      const fallbackFiles = runOpts?.fallbackFilesOverride ?? passFiles;
      const passFocus = runOpts?.focusFilesOverride
        ? new Set(runOpts.focusFilesOverride.map((f) => f.path))
        : activeFocus;
      const { model } = leg;
      const legPrompts = promptsForLeg(leg);
      const legCacheKey = resolveLegCacheKey(leg, tag, runOpts?.cacheKeySuffix);
      const isolatedLegCacheKey = resolveIsolatedLegCacheKey(
        leg,
        tag,
        runOpts?.cacheKeySuffix,
      );
      const phaseSuffix = runOpts?.phaseSuffix ?? "";
      const effectiveMaxTurns = runOpts?.maxTurnsOverride ?? leg.maxTurns;
      logger.info("Running harness", {
        reviewer: req.reviewerName ?? "default",
        harness: leg.harness.name,
        model: model ?? "(harness default)",
        agentic,
        tag: `${tag}${phaseSuffix}`,
        filesInScope: passFiles.length,
        cwd: harnessCwd,
      });
      const ownsTransientRetries = harnessHandlesTransientRetries(leg.harness);
      let retriesRemaining = ownsTransientRetries ? 0 : RATE_LIMIT_RETRIES;
      const invokeRaw = async (callOpts: {
        readonly systemPrompt: string;
        readonly userPrompt: string;
        readonly sharedUserPrefixLength?: number;
        readonly sharedCacheKey?: boolean;
        readonly agentic: boolean;
        readonly phase: string;
        readonly modelOverride?: string;
        readonly maxTurns?: number;
        readonly reasoning?: ReasoningEffort;
        readonly cacheKey?: string;
        readonly allowedReadPaths?: readonly string[];
        readonly onResolvedModel?: (resolved: string) => void;
        readonly traceOverride?: (event: HarnessTraceEvent) => void;
      }): Promise<string> => {
        let retriesUsed = 0;
        try {
          return await withRateLimitRetry(
            () =>
              leg.harness.review({
                systemPrompt: callOpts.systemPrompt,
                userPrompt: callOpts.userPrompt,
                ...(callOpts.sharedUserPrefixLength &&
                callOpts.sharedUserPrefixLength > 0
                  ? {
                      sharedUserPrefixLength: callOpts.sharedUserPrefixLength,
                    }
                  : {}),
                ...(callOpts.sharedCacheKey ? { sharedCacheKey: true } : {}),
                model: callOpts.modelOverride ?? model,
                agentic: callOpts.agentic,
                immutableSnapshot,
                ...(scanCache ? { scanCache } : {}),
                allowedReadPaths: callOpts.allowedReadPaths,
                workdir: harnessCwd,
                env: leg.harnessEnv,
                whipConfig: req.whipConfig,
                maxTurns: callOpts.maxTurns,
                ...(leg.compactionMaxTokens !== undefined
                  ? { compactionMaxTokens: leg.compactionMaxTokens }
                  : {}),
                reasoning: callOpts.reasoning,
                cacheKey: callOpts.cacheKey,
                cacheRetention: resolveEffectiveCacheRetention(
                  req.promptCache,
                  leg.cacheRetention,
                ),
                signal: req.signal,
                trace: callOpts.traceOverride ?? tapTrace,
                phase: callOpts.phase,
                reviewer: req.reviewerName ?? "default",
                expectJson: true,
                onResolvedModel: callOpts.onResolvedModel,
                logger,
              }),
            {
              retries: ownsTransientRetries ? 0 : retriesRemaining,
              signal: req.signal,
              onRetry: (attempt, waitMs) => {
                retriesUsed = attempt;
                logger.warn("Rate-limited; backing off before retry", {
                  attempt,
                  waitMs,
                  phase: callOpts.phase,
                });
              },
            },
          );
        } finally {
          retriesRemaining = Math.max(0, retriesRemaining - retriesUsed);
        }
      };

      let parsed: ParsedReview | undefined;
      let ranAgentic = agentic;
      let ranFallback = false;
      let primaryWrapUpHit = false;
      let resolvedPrimaryModel: string | undefined;
      let resolvedFallbackModel: string | undefined;
      let fallbackResolvedModels: readonly string[] | undefined;
      let fallbackCoveredPaths: ReadonlySet<string> | undefined;
      let fallbackPatchCoveredPaths: ReadonlySet<string> | undefined;
      let failedFallbackBatchCount = 0;
      let rawPrimary: string | undefined;
      let primaryFailed = false;
      let primaryErr: unknown;
      const primaryTrace = (event: HarnessTraceEvent): void => {
        if (event.type === "done" && event.wrapUpHit) {
          primaryWrapUpHit = true;
        }
        tapTrace(event);
      };
      const primaryUserParts = agentic
        ? legPrompts.agenticUserParts
        : legPrompts.headlessUserParts;
      const primarySharedPrefixLength =
        runOpts?.userPromptOverride !== undefined
          ? runOpts.sharedUserPrefixLengthOverride
          : primaryUserParts.sharedPrefixLength;
      const primarySharedCacheKey =
        runOpts?.sharedCacheKeyOverride ??
        (isSharedPrefix && legCacheKey !== undefined);
      try {
        rawPrimary = await invokeRaw({
          systemPrompt:
            runOpts?.systemPromptOverride ??
            (agentic ? legPrompts.system : legPrompts.headlessSystem),
          userPrompt: runOpts?.userPromptOverride ?? primaryUserParts.prompt,
          sharedUserPrefixLength: primarySharedPrefixLength,
          sharedCacheKey: primarySharedCacheKey,
          agentic,
          allowedReadPaths: agentic && diffPath ? [diffPath] : undefined,
          maxTurns: effectiveMaxTurns,
          reasoning: leg.reasoning,
          cacheKey: legCacheKey,
          phase: model
            ? `${tag}${phaseSuffix}:${model}`
            : `${tag}${phaseSuffix}`,
          traceOverride: primaryTrace,
          onResolvedModel: (resolved) => {
            const clean = resolved.trim();
            if (clean) resolvedPrimaryModel = clean;
          },
        });
      } catch (err) {
        primaryFailed = true;
        primaryErr = err;
      }

      if (!primaryFailed) {
        try {
          parsed = parseReviewOutput(rawPrimary ?? "");
        } catch (parseErr) {
          if (!agentic) throw parseErr;
          if (
            rawPrimary &&
            rawPrimary.trim().length > 0 &&
            !isLeakedToolCallOnlyOutput(rawPrimary)
          ) {
            logger.warn(
              "Agentic review output failed JSON parsing; attempting one-shot JSON repair",
              {
                error:
                  parseErr instanceof Error
                    ? parseErr.message
                    : String(parseErr),
                rawChars: rawPrimary.length,
                model: model ?? "(harness default)",
              },
            );
            const primaryRepairModel = req.repairModel?.trim() || undefined;
            const repairUsesSeparateModel =
              primaryRepairModel !== undefined &&
              (!model ||
                normalizeModelId(primaryRepairModel) !==
                  normalizeModelId(model));
            try {
              const repairPhaseModel = primaryRepairModel ?? model;
              const repairedRaw = await invokeRaw({
                systemPrompt: buildJsonRepairSystemPrompt(),
                userPrompt: buildJsonRepairUserPrompt(rawPrimary),
                ...(primaryRepairModel
                  ? { modelOverride: primaryRepairModel }
                  : {}),
                agentic: false,
                maxTurns: 1,
                reasoning: "low",
                cacheKey: isolatedLegCacheKey
                  ? `${isolatedLegCacheKey}/repair`
                  : undefined,
                phase: repairPhaseModel
                  ? `repair${phaseSuffix}:${repairPhaseModel}`
                  : `repair${phaseSuffix}`,
                onResolvedModel: (resolved) => {
                  // Keep the primary model's attribution when known (or when a
                  // separate repairModel is configured): this one-shot repair
                  // call only reformats JSON syntax from `rawPrimary` (it never
                  // sees the diff or repo), so findings and concerns remain
                  // authored by the original leg model. If repair fails and the
                  // headless diff fallback runs below, `resolvedFallbackModel`
                  // replaces `actualModel`.
                  if (primaryRepairModel) return;
                  const clean = resolved.trim();
                  if (clean && !resolvedPrimaryModel) {
                    resolvedPrimaryModel = clean;
                  }
                },
              });
              parsed = parseReviewOutput(repairedRaw);
              logger.info("JSON repair recovered agentic review output", {
                findings: parsed.review.findings.length,
                concerns: parsed.review.concerns.length,
                model: model ?? "(harness default)",
              });
            } catch (repairErr) {
              if (
                runOpts?.disableFallback ||
                req.signal?.aborted ||
                (!repairUsesSeparateModel &&
                  isNonRetryableHarnessError(repairErr))
              ) {
                throw repairErr;
              }
              logger.warn(
                "JSON repair failed; falling back to one-shot diff review",
                {
                  error:
                    repairErr instanceof Error
                      ? repairErr.message
                      : String(repairErr),
                  kind:
                    repairErr instanceof HarnessError
                      ? repairErr.kind
                      : undefined,
                  model: model ?? "(harness default)",
                },
              );
            }
          } else {
            if (runOpts?.disableFallback) throw parseErr;
            const leakedToolCall =
              typeof rawPrimary === "string" &&
              rawPrimary.trim().length > 0 &&
              isLeakedToolCallOnlyOutput(rawPrimary);
            logger.warn(
              leakedToolCall
                ? "Agentic review emitted raw tool-call markup instead of review output; falling back to one-shot diff review"
                : "Agentic review returned empty output; falling back to one-shot diff review",
              {
                error:
                  parseErr instanceof Error
                    ? parseErr.message
                    : String(parseErr),
                ...(leakedToolCall && rawPrimary !== undefined
                  ? { rawChars: rawPrimary.length }
                  : {}),
                model: model ?? "(harness default)",
              },
            );
          }
        }
      } else {
        // Agentic runs can run away (hit the tool-turn cap) or otherwise fail;
        // fall back to a one-shot diff-only review so we still post something.
        // A quota/rate-limit failure is not helped by switching modes (same
        // provider, same billing/throttle), so re-throw immediately instead of
        // spending a second doomed call per reviewer.
        if (
          !agentic ||
          runOpts?.disableFallback ||
          isNonRetryableHarnessError(primaryErr)
        ) {
          throw primaryErr;
        }
        logger.warn("Agentic review failed; retrying one-shot from the diff", {
          error:
            primaryErr instanceof Error
              ? primaryErr.message
              : String(primaryErr),
          kind:
            primaryErr instanceof HarnessError ? primaryErr.kind : undefined,
        });
      }

      if (!parsed) {
        // Set the fallback mode only once the headless retry actually resolves.
        // In an ensemble, this runs per leg against shared counts; a leg that
        // dies on the fallback too must not leave "fallback" behind to taint the
        // survivors' mode.
        const primaryTimedOut =
          primaryFailed &&
          primaryErr instanceof HarnessError &&
          primaryErr.kind === "timeout";
        const fallbackReasoning = primaryTimedOut
          ? stepDownReasoningForTimeout(leg.reasoning)
          : leg.reasoning;
        const fallbackSystemPrompt =
          fallbackReasoning === leg.reasoning
            ? legPrompts.headlessSystem
            : buildSystemPrompt({
                ...promptOpts,
                reasoning: fallbackReasoning,
                subagents: leg.harness.capabilities?.subagents !== false,
                everystateAvailable:
                  hasCheckout && legPrompts.hasShell && hasEverystate(),
                agentic: false,
              });
        const fallbackBatches =
          fallbackFiles.length > 1
            ? partitionFilesForDiffBudget(
                fallbackFiles,
                HEADLESS_DIFF_MAX_CHARS,
              )
            : [];
        if (fallbackBatches.length > 1) {
          const runFallbackBatch = async (
            batch: readonly DiffFile[],
            idx: number,
          ) => {
            let batchResolvedModel: string | undefined;
            const batchParts = runOpts?.getHeadlessUserPromptParts
              ? runOpts.getHeadlessUserPromptParts(fallbackReasoning, batch)
              : buildHeadlessUserPromptParts(fallbackReasoning, batch);
            const batchRaw = await invokeRaw({
              systemPrompt: fallbackSystemPrompt,
              userPrompt: batchParts.prompt,
              sharedUserPrefixLength: batchParts.sharedPrefixLength,
              sharedCacheKey: false,
              agentic: false,
              maxTurns: leg.maxTurns,
              reasoning: fallbackReasoning,
              cacheKey: resolveIsolatedLegCacheKey(
                leg,
                tag,
                `${runOpts?.cacheKeySuffix ?? ""}/fb:${idx + 1}`,
              ),
              phase: model
                ? `fallback${phaseSuffix}/b${idx + 1}:${model}`
                : `fallback${phaseSuffix}/b${idx + 1}`,
              onResolvedModel: (resolved) => {
                const clean = resolved.trim();
                if (clean) batchResolvedModel = clean;
              },
            });
            return {
              batch,
              parsed: parseReviewOutput(batchRaw),
              resolvedModel: batchResolvedModel,
            };
          };

          // Sharded runs already hold a shard limiter slot; run batches
          // sequentially inside that slot to avoid deadlock. Unsharded runs
          // fan out under the shard limiter and settle all batches before
          // returning or throwing so no sibling call outlives the fallback.
          type BatchOutcome = PromiseSettledResult<{
            readonly batch: readonly DiffFile[];
            readonly parsed: ParsedReview;
            readonly resolvedModel: string | undefined;
          }>;
          let batchOutcomes: BatchOutcome[];
          if (runOpts?.getHeadlessUserPromptParts) {
            batchOutcomes = [];
            for (let idx = 0; idx < fallbackBatches.length; idx += 1) {
              const batch = fallbackBatches[idx];
              if (!batch) continue;
              try {
                const value = await runFallbackBatch(batch, idx);
                batchOutcomes.push({ status: "fulfilled", value });
              } catch (reason) {
                batchOutcomes.push({ status: "rejected", reason });
              }
            }
          } else {
            const fallbackLimiter = getShardLimiter(leg);
            batchOutcomes = await Promise.allSettled(
              fallbackBatches.map((batch, idx) =>
                fallbackLimiter(() => runFallbackBatch(batch, idx)),
              ),
            );
          }

          const survivingBatches: {
            readonly batch: readonly DiffFile[];
            readonly parsed: ParsedReview;
            readonly resolvedModel: string | undefined;
          }[] = [];
          const failedBatchErrors: unknown[] = [];
          for (let idx = 0; idx < batchOutcomes.length; idx += 1) {
            const outcome = batchOutcomes[idx];
            if (!outcome) continue;
            if (outcome.status === "fulfilled") {
              survivingBatches.push(outcome.value);
            } else {
              failedBatchErrors.push(outcome.reason);
              logger.warn("Headless fallback batch failed", {
                batch: idx + 1,
                totalBatches: fallbackBatches.length,
                model: model ?? "(harness default)",
                error:
                  outcome.reason instanceof Error
                    ? outcome.reason.message
                    : String(outcome.reason),
              });
            }
          }

          if (survivingBatches.length === 0) {
            const firstErr = failedBatchErrors[0];
            throw firstErr instanceof Error
              ? firstErr
              : new Error(
                  `all ${fallbackBatches.length} headless fallback batches failed: ${String(firstErr)}`,
                );
          }

          // Attribute every batch's findings, salvaged notes, and concerns to
          // that batch's own resolved model and scope findings to the batch's
          // assigned files so one batch cannot leak out-of-batch findings under
          // a different failover model and manufacture extra votes within one leg.
          const fallbackKnownPaths = new Set<string>(
            pull.files.map((f) => f.path),
          );
          for (const f of scopedFiles) fallbackKnownPaths.add(f.path);
          for (const p of passFocus) fallbackKnownPaths.add(p);
          const fallbackSanitizedToReal = new Map<string, string | null>();
          for (const p of fallbackKnownPaths) {
            const sanitized = sanitizePromptPath(p);
            if (sanitized !== p) {
              fallbackSanitizedToReal.set(
                sanitized,
                fallbackSanitizedToReal.has(sanitized) ? null : p,
              );
            }
          }
          const resolveFallbackPath = (rawPath: string): string => {
            if (fallbackKnownPaths.has(rawPath)) return rawPath;
            return fallbackSanitizedToReal.get(rawPath) ?? rawPath;
          };
          const batchResolvedModels: string[] = [];
          const batchParsed = survivingBatches.map((b) => {
            const batchModel = b.resolvedModel ?? model;
            if (batchModel && !batchResolvedModels.includes(batchModel)) {
              batchResolvedModels.push(batchModel);
            }
            const batchPaths = new Set(b.batch.map((f) => f.path));
            const scopedBatchFindings = b.parsed.review.findings.filter((f) =>
              batchPaths.has(resolveFallbackPath(f.path)),
            );
            const scopedBatchSalvaged = b.parsed.salvagedFindings.filter((n) =>
              batchPaths.has(resolveFallbackPath(n.path)),
            );
            counts.outOfScope +=
              b.parsed.review.findings.length -
              scopedBatchFindings.length +
              (b.parsed.salvagedFindings.length - scopedBatchSalvaged.length);
            return {
              ...b.parsed,
              review: {
                ...b.parsed.review,
                findings: batchModel
                  ? scopedBatchFindings.map((f) => ({
                      ...f,
                      model: batchModel,
                    }))
                  : scopedBatchFindings,
                concerns: batchModel
                  ? b.parsed.review.concerns.map((c) => ({
                      ...c,
                      model: batchModel,
                    }))
                  : b.parsed.review.concerns,
              },
              salvagedFindings: batchModel
                ? scopedBatchSalvaged.map((n) => ({
                    ...n,
                    model: batchModel,
                  }))
                : scopedBatchSalvaged,
            };
          });
          fallbackResolvedModels = batchResolvedModels;
          resolvedFallbackModel = pickPrimaryResolvedModel(
            model,
            batchResolvedModels,
          );
          const mergedHighlights = mergeHighlights(
            batchParsed.map((b) => b.review.highlights),
          );
          const mergedChecked = mergeHighlights(
            batchParsed.map((b) => b.review.checked ?? []),
          );
          const mergedConcerns = mergeEnsembleConcerns(
            batchParsed.map((b) => b.review.concerns),
          );
          const mergedSummary = batchParsed
            .map((b) => b.review.summary.trim())
            .filter(Boolean)
            .join("\n\n");
          parsed = {
            review: {
              summary:
                mergedSummary || "Reviewed across headless fallback batches.",
              findings: batchParsed.flatMap((b) => b.review.findings),
              concerns: mergedConcerns,
              highlights: mergedHighlights,
              ...(mergedChecked.length > 0 ? { checked: mergedChecked } : {}),
            },
            malformedFindings: batchParsed.reduce(
              (sum, b) => sum + b.malformedFindings,
              0,
            ),
            malformedConcerns: batchParsed.reduce(
              (sum, b) => sum + b.malformedConcerns,
              0,
            ),
            salvagedFindings: batchParsed.flatMap((b) => b.salvagedFindings),
          };
          failedFallbackBatchCount = failedBatchErrors.length;
          const covered = new Set<string>();
          for (const { batch } of survivingBatches) {
            for (const p of diffFilesIncludedInBudget(
              batch.filter((f) => f.patch !== undefined),
              HEADLESS_DIFF_MAX_CHARS,
            )) {
              covered.add(p);
            }
          }
          fallbackCoveredPaths = covered;
          fallbackPatchCoveredPaths = covered;
        } else {
          const fallbackUserParts = runOpts?.getHeadlessUserPromptParts
            ? runOpts.getHeadlessUserPromptParts(fallbackReasoning)
            : isSharedPrefix && fallbackReasoning !== leg.reasoning
              ? buildHeadlessUserPromptParts(fallbackReasoning)
              : legPrompts.headlessUserParts;
          const fallbackUserPrompt = fallbackUserParts.prompt;
          const fallbackSharedPrefixLength =
            fallbackUserParts.sharedPrefixLength;
          const fallbackRaw = await invokeRaw({
            systemPrompt: fallbackSystemPrompt,
            userPrompt: fallbackUserPrompt,
            sharedUserPrefixLength: fallbackSharedPrefixLength,
            sharedCacheKey: primarySharedCacheKey,
            agentic: false,
            maxTurns: leg.maxTurns,
            reasoning: fallbackReasoning,
            cacheKey: legCacheKey,
            phase: model
              ? `fallback${phaseSuffix}:${model}`
              : `fallback${phaseSuffix}`,
            onResolvedModel: (resolved) => {
              const clean = resolved.trim();
              if (clean) resolvedFallbackModel = clean;
            },
          });
          parsed = parseReviewOutput(fallbackRaw);
          const shown = diffFilesIncludedInBudget(
            fallbackFiles.filter((f) => f.patch !== undefined),
            HEADLESS_DIFF_MAX_CHARS,
          );
          fallbackCoveredPaths = shown;
          fallbackPatchCoveredPaths = shown;
        }
        if (
          failedFallbackBatchCount === 0 &&
          fallbackCoveredPaths !== undefined &&
          fallbackFiles.some((f) => !fallbackCoveredPaths?.has(f.path))
        ) {
          // Incomplete fallback coverage (truncated or missing patch) marks
          // this fallback shard failed so sibling ensemble coverage cannot
          // mask it into advancing the checkpoint.
          failedFallbackBatchCount = 1;
        }
        ranAgentic = false;
        ranFallback = true;
      }
      const actualModel = ranFallback
        ? (resolvedFallbackModel ?? model)
        : (resolvedPrimaryModel ?? model);
      counts.malformedFindings += parsed.malformedFindings;
      counts.malformedConcerns += parsed.malformedConcerns;
      // Incremental runs reassess only the focus files; a finding anchored on a
      // context file would duplicate a prior comment we deliberately kept.
      // Also map uniquely sanitized display paths (e.g. filenames with tabs,
      // newlines, or backslashes escaped by `sanitizePromptPath`) back to their
      // exact repo path across all files shown in the PR so models echoing the
      // file-tree spelling do not lose findings, while never remapping an exact
      // path for another (e.g. context) file onto a focus file.
      const allKnownPaths = new Set<string>(pull.files.map((f) => f.path));
      for (const f of scopedFiles) allKnownPaths.add(f.path);
      for (const p of passFocus) allKnownPaths.add(p);
      const sanitizedToRealPath = new Map<string, string | null>();
      for (const p of allKnownPaths) {
        const sanitized = sanitizePromptPath(p);
        if (sanitized !== p) {
          sanitizedToRealPath.set(
            sanitized,
            sanitizedToRealPath.has(sanitized) ? null : p,
          );
        }
      }
      const normalizePassPath = <T extends { readonly path: string }>(
        item: T,
      ): T => {
        if (allKnownPaths.has(item.path)) return item;
        const mapped = sanitizedToRealPath.get(item.path);
        return mapped ? { ...item, path: mapped } : item;
      };
      const inScope = parsed.review.findings
        .map(normalizePassPath)
        .filter((f) => passFocus.has(f.path));
      counts.outOfScope += parsed.review.findings.length - inScope.length;
      // Salvaged findings have no anchor to validate, so they go straight to the
      // off-diff notes under the same scope rule as everything else.
      const salvaged = parsed.salvagedFindings
        .map(normalizePassPath)
        .filter((f) => passFocus.has(f.path));
      counts.salvagedFindings += salvaged.length;
      counts.outOfScope += parsed.salvagedFindings.length - salvaged.length;
      const validated = validateFindings(inScope, passFiles, {
        workdir: hasCheckout ? req.workdir : undefined,
        logger,
      });
      // Headless or no-shell runs cannot execute repro commands against the tree;
      // never surface model-fabricated proof blocks from those passes.
      const sanitizedInline =
        ranAgentic && legPrompts.hasShell
          ? validated.inline
          : validated.inline.map(({ proof: _proof, ...rest }) => rest);
      const effectiveKeep = runOpts?.skipProfileFilter
        ? new Set<Severity>(["blocker", "warning", "nit"])
        : keep;
      const filteredInline = sanitizedInline.filter((f) =>
        effectiveKeep.has(f.severity),
      );
      counts.profileDropped += sanitizedInline.length - filteredInline.length;
      const stampedInline = filteredInline.map((f) =>
        f.model ? f : actualModel ? { ...f, model: actualModel } : f,
      );
      const rawDropped: Note[] = [...validated.dropped, ...salvaged];
      const filteredDropped = rawDropped.filter((n) =>
        effectiveKeep.has(n.severity),
      );
      counts.profileDropped += rawDropped.length - filteredDropped.length;
      const stampedDropped = filteredDropped.map((n) =>
        n.model ? n : actualModel ? { ...n, model: actualModel } : n,
      );
      const filteredConcerns = parsed.review.concerns.filter((c) =>
        effectiveKeep.has(c.severity),
      );
      counts.profileDropped +=
        parsed.review.concerns.length - filteredConcerns.length;
      const stampedReview: ReviewOutput = {
        ...parsed.review,
        concerns: filteredConcerns.map((c) =>
          c.model ? c : actualModel ? { ...c, model: actualModel } : c,
        ),
      };
      const resolvedModels =
        ranFallback &&
        fallbackResolvedModels &&
        fallbackResolvedModels.length > 0
          ? fallbackResolvedModels
          : actualModel
            ? [actualModel]
            : [];
      return {
        inline: stampedInline,
        review: stampedReview,
        dropped: stampedDropped,
        resolvedModel: actualModel,
        resolvedModels,
        ranFallback,
        wrapUpHit: ranAgentic && primaryWrapUpHit,
        diffInlined: Boolean(runOpts?.diffInlined),
        ...(fallbackCoveredPaths ? { fallbackCoveredPaths } : {}),
        ...(fallbackPatchCoveredPaths ? { fallbackPatchCoveredPaths } : {}),
        ...(failedFallbackBatchCount > 0 ? { failedFallbackBatchCount } : {}),
      };
    };

    const produceLeg = async (
      leg: ResolvedLeg,
      tag = "primary",
    ): Promise<{
      inline: Finding[];
      review: ReviewOutput;
      dropped: Note[];
      resolvedModel: string | undefined;
      resolvedModels: readonly string[];
      ranFallback: boolean;
      truncated: boolean;
      failedShardCount: number;
      coveredPaths: ReadonlySet<string>;
      patchCoveredPaths: ReadonlySet<string>;
    }> => {
      if (!isSharded) {
        const res = await produceOne(leg, tag, {
          diffInlined: unshardedDiffInlined,
        });
        const usedHeadless = !agentic || !diffPath || res.ranFallback;
        const truncated = res.wrapUpHit && !res.diffInlined;
        const shownPaths = usedHeadless
          ? (res.fallbackPatchCoveredPaths ??
            diffFilesIncludedInBudget(activeFiles, HEADLESS_DIFF_MAX_CHARS))
          : new Set(activeFocus);
        const singleModel = res.resolvedModel ?? leg.model;
        const singleModels =
          res.resolvedModels.length > 0
            ? res.resolvedModels
            : singleModel
              ? [singleModel]
              : [];
        return {
          inline: res.inline,
          review: res.review,
          dropped: res.dropped,
          resolvedModel: res.resolvedModel,
          resolvedModels: singleModels,
          ranFallback: res.ranFallback,
          truncated,
          failedShardCount: res.failedFallbackBatchCount ?? 0,
          coveredPaths: usedHeadless
            ? (res.fallbackCoveredPaths ?? shownPaths)
            : shownPaths,
          patchCoveredPaths:
            truncated || res.ranFallback ? new Set<string>() : shownPaths,
        };
      }
      const limiter = getShardLimiter(leg);
      const legHasShell = leg.harness.capabilities?.shell !== false;
      const runShardOnce = (plan: ShardPlan) =>
        limiter(() => {
          const shardAgenticParts = plan.getAgenticPromptParts(
            legHasShell,
            leg.reasoning,
          );
          return produceOne(leg, tag, {
            userPromptOverride: shardAgenticParts.prompt,
            sharedUserPrefixLengthOverride:
              shardAgenticParts.sharedPrefixLength,
            getHeadlessUserPromptParts: plan.getHeadlessPromptParts,
            fallbackFilesOverride: plan.shard.files,
            cacheKeySuffix: `/shard:${plan.shard.id}`,
            phaseSuffix: `/s${plan.shard.index}`,
            diffInlined: plan.diffInlined,
          });
        });

      const settled = await Promise.allSettled(
        shardPlans.map(async (plan) => {
          try {
            return { plan, res: await runShardOnce(plan) };
          } catch (firstErr) {
            if (req.signal?.aborted || isNonRetryableHarnessError(firstErr)) {
              throw firstErr;
            }
            logger.warn("Review shard failed; retrying once", {
              shard: plan.shard.index,
              totalShards: plan.shard.total,
              model: leg.model ?? "(harness default)",
              error:
                firstErr instanceof Error ? firstErr.message : String(firstErr),
            });
            return { plan, res: await runShardOnce(plan) };
          }
        }),
      );

      const surviving: {
        readonly plan: ShardPlan;
        readonly res: ProduceOneResult;
      }[] = [];
      const failedShards: {
        readonly index: number;
        readonly error: unknown;
      }[] = [];
      settled.forEach((outcome, i) => {
        const plan = shardPlans[i];
        if (!plan) return;
        if (outcome.status === "fulfilled") {
          surviving.push(outcome.value);
        } else {
          failedShards.push({ index: plan.shard.index, error: outcome.reason });
          logger.warn("Review shard failed after retry", {
            shard: plan.shard.index,
            totalShards: plan.shard.total,
            model: leg.model ?? "(harness default)",
            paths: plan.shard.paths.slice(0, 10),
            error:
              outcome.reason instanceof Error
                ? outcome.reason.message
                : String(outcome.reason),
          });
        }
      });

      if (surviving.length === 0) {
        const firstErr = failedShards[0]?.error;
        throw firstErr instanceof Error
          ? firstErr
          : new Error(
              `all ${shardPlans.length} review shards failed: ${String(firstErr)}`,
            );
      }

      const coveredPaths = new Set<string>();
      const patchCoveredPaths = new Set<string>();
      for (const s of surviving) {
        const shardUsedHeadless = !agentic || !diffPath || s.res.ranFallback;
        const shardTruncated = s.res.wrapUpHit && !s.res.diffInlined;
        const shownPaths = shardUsedHeadless
          ? (s.res.fallbackPatchCoveredPaths ??
            diffFilesIncludedInBudget(
              s.plan.shard.files,
              HEADLESS_DIFF_MAX_CHARS,
            ))
          : s.plan.shard.paths;
        const shardCovered = shardUsedHeadless
          ? (s.res.fallbackCoveredPaths ?? shownPaths)
          : s.plan.shard.paths;
        for (const p of shardCovered) coveredPaths.add(p);
        if (!shardTruncated && !s.res.ranFallback) {
          for (const p of shownPaths) patchCoveredPaths.add(p);
        }
      }
      const dedupedInline = dedupeSingleVoterFindings(
        surviving.flatMap((s) => s.res.inline),
        enclosingSymbol,
      );
      const mergedDropped = dedupeNotes(surviving.map((s) => s.res.dropped));
      const mergedConcerns = mergeEnsembleConcerns(
        surviving.map((s) => s.res.review.concerns),
      );
      const mergedHighlights = mergeHighlights(
        surviving.map((s) => s.res.review.highlights),
      );
      const mergedChecked = mergeHighlights(
        surviving.map((s) => s.res.review.checked ?? []),
      );
      const mergedDiagram = surviving.find((s) => s.res.review.diagram)?.res
        .review.diagram;
      const mergedSummary = mergeLegShardSummaries(
        surviving.map((s) => ({
          shardIndex: s.plan.shard.index,
          shardTotal: s.plan.shard.total,
          summary: s.res.review.summary,
          findingCount: s.res.inline.length,
          concernCount: s.res.review.concerns.length,
        })),
      );
      const resolvedModels: string[] = [];
      for (const s of surviving) {
        const shardModels =
          s.res.resolvedModels.length > 0
            ? s.res.resolvedModels
            : s.res.resolvedModel
              ? [s.res.resolvedModel]
              : leg.model
                ? [leg.model]
                : [];
        for (const shardModel of shardModels) {
          if (shardModel && !resolvedModels.includes(shardModel)) {
            resolvedModels.push(shardModel);
          }
        }
      }
      const resolvedModel = pickPrimaryResolvedModel(leg.model, resolvedModels);
      return {
        inline: dedupedInline,
        review: {
          summary: mergedSummary,
          findings: dedupedInline,
          concerns: mergedConcerns,
          highlights: mergedHighlights,
          checked: mergedChecked,
          ...(mergedDiagram ? { diagram: mergedDiagram } : {}),
        },
        dropped: mergedDropped,
        resolvedModel,
        resolvedModels,
        ranFallback: surviving.some((s) => s.res.ranFallback),
        truncated: surviving.some((s) => s.res.wrapUpHit && !s.res.diffInlined),
        failedShardCount:
          failedShards.length +
          surviving.reduce(
            (sum, s) => sum + (s.res.failedFallbackBatchCount ?? 0),
            0,
          ),
        coveredPaths,
        patchCoveredPaths,
      };
    };

    const ensembleLegs:
      | readonly (ResolvedLeg & { readonly model: string })[]
      | undefined =
      req.ensembleModels && req.ensembleModels.length >= 2
        ? req.ensembleModels.map((entry) =>
            typeof entry === "string"
              ? {
                  model: entry,
                  harness: req.harness,
                  harnessEnv: req.harnessEnv,
                  reasoning: req.reasoning,
                  maxTurns: req.maxTurns,
                  compactionMaxTokens:
                    req.compactionMaxTokensOverride ?? req.compactionMaxTokens,
                  cacheRetention: req.cacheRetention,
                }
              : {
                  model: entry.model,
                  harness: entry.harness ?? req.harness,
                  harnessEnv: entry.harnessEnv ?? req.harnessEnv,
                  reasoning: entry.reasoning ?? req.reasoning,
                  maxTurns: entry.maxTurns ?? req.maxTurns,
                  compactionMaxTokens:
                    req.compactionMaxTokensOverride ??
                    entry.compactionMaxTokens ??
                    req.compactionMaxTokens,
                  cacheRetention: entry.cacheRetention ?? req.cacheRetention,
                },
          )
        : undefined;

    let review: ReviewOutput;
    let dropped: Note[];
    let inline: Finding[];
    let uncertain: Finding[] = [];
    let verify: ReviewDiagnostics["verify"] = "skipped";
    let verifyDropped = 0;
    let preVerifyDismissed = 0;
    let singleResolvedModel: string | undefined;
    let ensemblePanelVoterIds: readonly string[] | undefined;
    let ensemblePanelMembers:
      | readonly {
          readonly model: string;
          readonly harness: string;
          readonly reasoning: ReasoningEffort | undefined;
        }[]
      | undefined;
    const actualVerifyModels: string[] = [];
    const actualVerifyHarnesses: string[] = [];
    const recordVerifyAttribution = (
      models: readonly string[],
      harnessName?: string,
    ): void => {
      for (const m of models) {
        const trimmed = m.trim();
        if (trimmed && !actualVerifyModels.includes(trimmed)) {
          actualVerifyModels.push(trimmed);
        }
      }
      const trimmedHarness = harnessName?.trim();
      if (trimmedHarness && !actualVerifyHarnesses.includes(trimmedHarness)) {
        actualVerifyHarnesses.push(trimmedHarness);
      }
    };
    // Models that failed and were dropped from an ensemble merge so the
    // surviving legs' findings still post. Stays empty for a non-ensemble run or
    // a fully-successful one; populated per leg below. Surfaced on the summary as
    // a degraded-run note so a lost leg never reads as silence.
    let failedLegs: string[] = [];
    let fallbackLegs: string[] = [];
    let truncatedLegs: string[] = [];
    let failedShardCount = 0;
    const coveredByAnyLeg = new Set<string>();
    const patchCoveredByAnyLeg = new Set<string>();
    const patchCoveredByAllLegs = new Set<string>();
    type SurvivingLeg = ResolvedLeg & {
      readonly model: string;
      readonly effectiveModel: string;
      readonly resolvedModels: readonly string[];
    };
    let survivingLegs: SurvivingLeg[] = [];
    let ensembleSummaryCandidates: EnsembleSummaryCandidate[] = [];
    const survivingLegByConfig = new Map<
      ResolvedLeg & { readonly model: string },
      SurvivingLeg
    >();

    const singleLeg: ResolvedLeg = {
      model: req.model,
      harness: req.harness,
      harnessEnv: req.harnessEnv,
      reasoning: req.reasoning,
      maxTurns: req.maxTurns,
      compactionMaxTokens:
        req.compactionMaxTokensOverride ?? req.compactionMaxTokens,
      cacheRetention: req.cacheRetention,
    };

    // Optional shared-prefix cache pre-warm before launching concurrent legs or
    // shards. Groups planned sessions by `(harness, model, sharedPrefixHash)`
    // and fires at most ONE non-fatal warm-up per group with >= 2 sessions.
    if (prewarmEnabled || req.runCache?.prewarmCoordinator) {
      const plannedLegs: readonly ResolvedLeg[] = ensembleLegs ?? [singleLeg];
      const plannedTag = ensembleLegs ? "ensemble" : "primary";
      const prewarmPlans: PrewarmSessionPlan[] = [];
      if (prewarmEnabled) {
        for (const leg of plannedLegs) {
          if (typeof leg.harness.prewarm !== "function") continue;
          const legRetention = resolveEffectiveCacheRetention(
            req.promptCache,
            leg.cacheRetention,
          );
          if (legRetention === "none") continue;
          if (
            leg.harness.supportsPrewarm?.({
              model: leg.model,
              env: leg.harnessEnv,
              whipConfig: req.whipConfig,
              reasoning: leg.reasoning,
              cacheRetention: legRetention,
            }) === false
          ) {
            continue;
          }
          const legPrompts = promptsForLeg(leg);
          const legSystemPrompt = agentic
            ? legPrompts.system
            : legPrompts.headlessSystem;
          const legModelKey = leg.model?.trim() || "(default)";
          const legTargetKey = resolveLegTargetKey(leg);
          const legCacheKey = resolveLegCacheKey(leg, plannedTag);

          const addSessionPlan = (sharedUserPrefix: string): void => {
            if (!sharedUserPrefix) return;
            const sharedPrefixHash = computeSharedPrefixHash({
              systemPrompt: legSystemPrompt,
              sharedUserPrefix,
              agentic,
              reasoning: leg.reasoning,
            });
            prewarmPlans.push({
              harnessName: leg.harness.name,
              model: legModelKey,
              ...(legTargetKey ? { targetKey: legTargetKey } : {}),
              sharedPrefixHash,
              prewarm: async (prewarmSignal) =>
                leg.harness.prewarm?.({
                  systemPrompt: legSystemPrompt,
                  sharedUserPrefix,
                  model: leg.model,
                  agentic,
                  readOnly: true,
                  reasoning: leg.reasoning,
                  workdir: harnessCwd,
                  env: leg.harnessEnv,
                  whipConfig: req.whipConfig,
                  cacheKey: legCacheKey,
                  cacheRetention: legRetention,
                  signal: req.signal
                    ? AbortSignal.any([req.signal, prewarmSignal])
                    : prewarmSignal,
                  trace: tapTrace,
                  phase: leg.model ? `prewarm:${leg.model}` : "prewarm",
                  logger,
                }),
            });
          };

          if (isSharded) {
            // Only count up to `resolvedSharding.concurrency` concurrent shard
            // sessions per leg: when shards execute serially (`concurrency: 1`),
            // a single leg cannot race on a cold cache write and should not
            // emit an extra warm-up call unless another reviewer or ensemble
            // leg shares the same prefix concurrently.
            const concurrentShardCount = Math.max(
              1,
              Math.min(shardPlans.length, resolvedSharding.concurrency),
            );
            for (const plan of shardPlans.slice(0, concurrentShardCount)) {
              const parts = agentic
                ? plan.getAgenticPromptParts(legPrompts.hasShell, leg.reasoning)
                : plan.getHeadlessPromptParts(leg.reasoning);
              addSessionPlan(parts.sharedPrefix);
            }
          } else {
            const parts = agentic
              ? legPrompts.agenticUserParts
              : legPrompts.headlessUserParts;
            addSessionPlan(parts.sharedPrefix);
          }
        }
      }

      if (
        req.runCache?.prewarmCoordinator &&
        req.prewarmParticipantId !== undefined
      ) {
        await req.runCache.prewarmCoordinator.register(
          req.prewarmParticipantId,
          prewarmPlans,
          {
            signal: req.signal,
            ...(req.prewarmWaitTimeoutMs !== undefined
              ? { waitTimeoutMs: req.prewarmWaitTimeoutMs }
              : {}),
          },
        );
      } else if (prewarmPlans.length >= 2) {
        await prewarmSharedPrefixes(prewarmPlans, {
          logger,
          ...(req.prewarmWaitTimeoutMs !== undefined
            ? { prewarmWaitTimeoutMs: req.prewarmWaitTimeoutMs }
            : {}),
          signal: req.signal,
        });
      }
    }

    if (ensembleLegs) {
      logger.info("Ensemble review", {
        models: ensembleLegs.map((l) => l.model),
        harnesses: ensembleLegs.map((l) => l.harness.name),
      });
      // Legs are independent model calls; run them concurrently and keep input
      // order (allSettled preserves it) so "first survivor" below still means the
      // first configured leg that lived. A rejected leg degrades the ensemble
      // without taking down the survivors.
      const settled = await Promise.allSettled(
        ensembleLegs.map((leg) => produceLeg(leg, "ensemble")),
      );
      const runs: {
        legIndex: number;
        leg: SurvivingLeg;
        inline: Finding[];
        review: ReviewOutput;
        dropped: Note[];
        ranFallback: boolean;
        truncated: boolean;
        failedShardCount: number;
        coveredPaths: ReadonlySet<string>;
        patchCoveredPaths: ReadonlySet<string>;
      }[] = [];
      const failedLegIndices: number[] = [];
      settled.forEach((result, i) => {
        const leg = ensembleLegs[i];
        if (!leg) return;
        if (result.status === "fulfilled") {
          const surviving: SurvivingLeg = {
            ...leg,
            effectiveModel: result.value.resolvedModel ?? leg.model,
            resolvedModels:
              result.value.resolvedModels.length > 0
                ? result.value.resolvedModels
                : [result.value.resolvedModel ?? leg.model],
          };
          survivingLegByConfig.set(leg, surviving);
          for (const p of result.value.coveredPaths) coveredByAnyLeg.add(p);
          for (const p of result.value.patchCoveredPaths) {
            patchCoveredByAnyLeg.add(p);
          }
          runs.push({
            legIndex: i,
            leg: surviving,
            inline: result.value.inline,
            review: result.value.review,
            dropped: result.value.dropped,
            ranFallback: result.value.ranFallback,
            truncated: result.value.truncated,
            failedShardCount: result.value.failedShardCount,
            coveredPaths: result.value.coveredPaths,
            patchCoveredPaths: result.value.patchCoveredPaths,
          });
          return;
        }
        failedLegIndices.push(i);
        logger.warn("Ensemble leg failed; degrading to remaining models", {
          model: leg.model,
          harness: leg.harness.name,
          reasoning: leg.reasoning,
          error:
            result.reason instanceof Error
              ? result.reason.message
              : String(result.reason),
        });
      });
      // Keep the majority threshold and voter disambiguation relative to the
      // full configured panel so both failed and fallback legs keep their
      // @harness/@reasoning qualifiers on repeated-model panels. Never let a
      // leg's failover onto another leg's model slot collapse panelModels and
      // shrink the quorum denominator; per-finding model stamps still
      // deduplicate votes from the same originating model inside mergeEnsemble.
      const panelSlotKey = (
        modelName: string,
        harnessName: string,
        reasoning: ReasoningEffort | undefined,
      ): string =>
        `${normalizeModelId(modelName)}\0${harnessName}\0${reasoning ?? ""}`;
      const configuredSlots = ensembleLegs.map((l) =>
        panelSlotKey(l.model, l.harness.name, l.reasoning),
      );
      const effectiveSlots = ensembleLegs.map((l) =>
        panelSlotKey(
          survivingLegByConfig.get(l)?.effectiveModel ?? l.model,
          l.harness.name,
          l.reasoning,
        ),
      );
      const resolvedPanelMembers = ensembleLegs.map((l, idx) => {
        const effectiveModel =
          survivingLegByConfig.get(l)?.effectiveModel ?? l.model;
        const configuredSlot = configuredSlots[idx];
        const effectiveSlot = effectiveSlots[idx];
        const collidesWithPeer =
          effectiveSlot !== configuredSlot &&
          ensembleLegs.some(
            (_, j) =>
              j !== idx &&
              (configuredSlots[j] === effectiveSlot ||
                effectiveSlots[j] === effectiveSlot),
          );
        return {
          model: collidesWithPeer ? l.model : effectiveModel,
          harness: l.harness.name,
          reasoning: l.reasoning,
        };
      });
      ensemblePanelMembers = resolvedPanelMembers;
      ensemblePanelVoterIds = resolveEnsembleVoterIds(resolvedPanelMembers);
      for (const idx of failedLegIndices) {
        const leg = ensembleLegs[idx];
        if (!leg) continue;
        failedLegs.push(ensemblePanelVoterIds[idx] ?? leg.model);
      }
      // Borrow the review narrative (summary) from the first surviving leg, not
      // the first configured leg: the first leg may be one that failed.
      // If no leg survived, let the reviewer-level failure path post the warning
      // comment and exit 1 rather than posting a vacuous "clean" review.
      const [firstSurvivor] = runs;
      if (!firstSurvivor) {
        throw new Error(`all ensemble models failed: ${failedLegs.join(", ")}`);
      }
      survivingLegs = runs.map((r) => r.leg);
      ensembleSummaryCandidates = runs.map((r) => ({
        voterId:
          ensemblePanelVoterIds?.[r.legIndex] ??
          normalizeModelId(r.leg.effectiveModel),
        model: r.leg.effectiveModel,
        summary: r.review.summary,
        findingCount: r.inline.length,
        concernCount: r.review.concerns.length,
      }));
      review = {
        ...firstSurvivor.review,
        concerns: mergeEnsembleConcerns(runs.map((r) => r.review.concerns)),
        highlights: mergeHighlights(runs.map((r) => r.review.highlights)),
        checked: mergeHighlights(runs.map((r) => r.review.checked ?? [])),
      };
      dropped = dedupeNotes(runs.map((r) => r.dropped));
      fallbackLegs = runs
        .filter((r) => r.ranFallback)
        .map(
          (r) => ensemblePanelVoterIds?.[r.legIndex] ?? r.leg.effectiveModel,
        );
      truncatedLegs = runs
        .filter((r) => r.truncated)
        .map(
          (r) => ensemblePanelVoterIds?.[r.legIndex] ?? r.leg.effectiveModel,
        );
      failedShardCount = runs.reduce((sum, r) => sum + r.failedShardCount, 0);
      // Only files cleanly covered by EVERY configured panel voter may enter
      // `partialPatchState`, so partial-patch skip on retry never bypasses
      // ensemble quorum for a file where one voter truncated.
      if (failedLegIndices.length === 0 && runs.length > 0) {
        const firstRunCovered = runs[0]?.patchCoveredPaths;
        if (firstRunCovered) {
          for (const p of firstRunCovered) {
            if (runs.every((r) => r.patchCoveredPaths.has(p))) {
              patchCoveredByAllLegs.add(p);
            }
          }
        }
      }
      counts.mode = !agentic
        ? "headless"
        : fallbackLegs.length === runs.length
          ? "fallback"
          : "agentic";
      const merged = mergeEnsemble(
        runs.map((r) => ({
          model:
            resolvedPanelMembers[r.legIndex]?.model ?? r.leg.effectiveModel,
          harness: r.leg.harness.name,
          reasoning: r.leg.reasoning,
          findings: r.inline,
        })),
        undefined,
        {
          panelModels: resolvedPanelMembers,
          enclosingSymbol,
        },
      );
      inline = [...merged.confirmed];
      uncertain = [...merged.uncertain];
      logger.info("Ensemble merged", {
        confirmed: inline.length,
        uncertain: uncertain.length,
        degradedLegs: failedLegs,
        fallbackLegs,
        truncatedLegs,
      });
    } else {
      const one = await produceLeg(singleLeg);
      for (const p of one.coveredPaths) coveredByAnyLeg.add(p);
      for (const p of one.patchCoveredPaths) {
        patchCoveredByAnyLeg.add(p);
        patchCoveredByAllLegs.add(p);
      }
      singleResolvedModel = one.resolvedModel ?? req.model;
      if (one.truncated) {
        truncatedLegs = [singleResolvedModel ?? req.harness.name];
      }
      failedShardCount = one.failedShardCount;
      counts.mode = one.ranFallback
        ? "fallback"
        : agentic
          ? "agentic"
          : "headless";
      review = one.review;
      dropped = one.dropped;
      inline = one.inline;
    }

    const uncoveredPaths = [...activeFocus].filter(
      (p) => !coveredByAnyLeg.has(p),
    );
    const uncoveredSet = new Set(uncoveredPaths);
    const effectiveRefreshPaths =
      uncoveredSet.size > 0
        ? new Set([...activeRefreshPaths].filter((p) => !uncoveredSet.has(p)))
        : activeRefreshPaths;
    if (uncoveredPaths.length > 0) {
      logger.warn(
        "Some focus files were not covered by any surviving shard; marking review degraded and preserving prior threads on uncovered files",
        {
          uncoveredCount: uncoveredPaths.length,
          uncoveredPaths: uncoveredPaths.slice(0, 20),
        },
      );
    }

    // Complete any overlapped verifyCommand before dismissal and verification.
    // On clean runs (no diagnostics), zero extra LLM calls occur and the
    // verifier receives the full compiler ground truth. When real compiler
    // diagnostics were reported while primary reviewers ran in parallel, run a
    // focused single-leg diagnostic follow-up so zero type errors are missed.
    const typeCheck: TypeCheckResult = earlyTypeCheck
      ? earlyTypeCheck
      : overlapTypeCheck
        ? await typeCheckPromise
        : primaryTypeCheck;
    if (req.signal?.aborted) {
      throw new Error("Review aborted");
    }

    if (pendingShadowEvaluation) {
      const finalShadowEvaluation = isTypeCheckCleanForSkip(typeCheck)
        ? pendingShadowEvaluation
        : applyTypeCheckFailureToShadowEvaluation(
            pendingShadowEvaluation,
            files.map((f) => f.path),
          );
      patchIdShadowWouldSkip = finalShadowEvaluation.wouldSkipFiles.length;
      logger.info("Patch-id incremental skip shadow evaluation", {
        reviewer: req.reviewerName ?? "default",
        patchIdSkipShadow: finalShadowEvaluation,
      });
    }

    if (
      !earlyTypeCheck &&
      overlapTypeCheck &&
      typeCheck.status === "ran" &&
      typeCheck.hasDiagnostics &&
      typeCheck.report
    ) {
      const anchorLeg: ResolvedLeg = survivingLegs[0] ?? {
        model: singleResolvedModel ?? req.model,
        harness: req.harness,
        harnessEnv: req.harnessEnv,
        reasoning: req.reasoning,
        maxTurns: req.maxTurns,
        compactionMaxTokens:
          req.compactionMaxTokensOverride ?? req.compactionMaxTokens,
        cacheRetention: req.cacheRetention,
      };
      const anchorHasShell = anchorLeg.harness.capabilities?.shell !== false;
      const followUpFocusPaths =
        patchIdSkippedCount > 0 ? [...focus] : activeFocusPaths;
      const followUpFocusSet = new Set(
        patchIdSkippedCount > 0 ? focus : activeFocus,
      );
      const reportHash = createHash("sha256")
        .update(typeCheck.report)
        .digest("hex");
      const scopeHash = createHash("sha256")
        .update([...followUpFocusSet].sort().join("\0"))
        .digest("hex");
      const typeCheckFollowUpKey = `${pull.headSha}\0${harnessCwd}\0${req.verifyCommand ?? ""}\0${reportHash}\0${scopeHash}`;
      const tcCache = req.runCache?.typeCheckFollowUps;
      const runTypeCheckFollowUp =
        async (): Promise<SharedTypeCheckFollowUpResult> => {
          const followUpFiles = scopedFiles;
          const followUpPrompt = buildTypeCheckFollowUpPrompt({
            title: pull.title,
            description: pull.description,
            files: followUpFiles,
            typeCheckReport: typeCheck.report ?? "",
            existingFindings: tcCache ? [] : inline,
            existingConcerns: tcCache ? [] : review.concerns,
            diffPath,
            inlineDiffMaxChars: req.inlineDiffMaxChars,
            shell: anchorHasShell,
            cwdSubdir: subdir && harnessCwd === scoped ? subdir : undefined,
            timezone: req.timezone,
            focusPaths: followUpFocusPaths,
            callSites,
          });
          // Build a neutral legacy system prompt when sharing across reviewers
          // (or under shared-prefix layout) so PR/compiler text cannot forge
          // `<reviewer-instructions>` and the first reviewer's profile/guidance
          // never suppresses warnings needed by sibling reviewers.
          const followUpSystemPrompt =
            tcCache || isSharedPrefix
              ? buildSystemPrompt({
                  ...promptOpts,
                  ...(tcCache
                    ? { profile: "assertive" as const, guidance: undefined }
                    : {}),
                  reasoning: anchorLeg.reasoning,
                  subagents:
                    anchorLeg.harness.capabilities?.subagents !== false,
                  everystateAvailable:
                    hasCheckout && anchorHasShell && hasEverystate(),
                  promptLayout: "legacy",
                  guidanceInUserTail: false,
                  agentic,
                })
              : undefined;
          try {
            const tc = await produceOne(anchorLeg, "typecheck", {
              ...(followUpSystemPrompt !== undefined
                ? {
                    systemPromptOverride: followUpSystemPrompt,
                    sharedCacheKeyOverride: false,
                  }
                : {}),
              userPromptOverride: followUpPrompt,
              sharedUserPrefixLengthOverride: 0,
              maxTurnsOverride: Math.min(anchorLeg.maxTurns ?? 20, 8),
              cacheKeySuffix: "/typecheck",
              disableFallback: true,
              ...(tcCache ? { skipProfileFilter: true } : {}),
              ...(patchIdSkippedCount > 0 ? { focusFilesOverride: files } : {}),
            });
            return {
              inline: tc.inline,
              concerns: tc.review.concerns,
              dropped: tc.dropped,
              failed: false,
            };
          } catch (err) {
            if (req.signal?.aborted) throw err;
            logger.warn(
              "Type-check diagnostic follow-up failed; continuing with primary findings and verify ground truth",
              {
                error: err instanceof Error ? err.message : String(err),
              },
            );
            return {
              inline: [],
              concerns: [],
              dropped: [],
              failed: true,
            };
          }
        };

      let sharedTcHit = false;
      const tcResult =
        await (async (): Promise<SharedTypeCheckFollowUpResult> => {
          if (!tcCache) return runTypeCheckFollowUp();
          const existing = tcCache.get(typeCheckFollowUpKey);
          if (existing) {
            sharedTcHit = true;
            return existing;
          }
          const pending = runTypeCheckFollowUp();
          tcCache.set(typeCheckFollowUpKey, pending);
          void pending.then(
            (res) => {
              if (res.failed && tcCache.get(typeCheckFollowUpKey) === pending) {
                tcCache.delete(typeCheckFollowUpKey);
              }
            },
            () => {
              if (tcCache.get(typeCheckFollowUpKey) === pending) {
                tcCache.delete(typeCheckFollowUpKey);
              }
            },
          );
          return pending;
        })();

      if (tcResult.failed) {
        if (
          typeCheck.exit !== 0 &&
          typeCheck.exit !== null &&
          inline.length === 0 &&
          review.concerns.length === 0 &&
          keep.has("blocker")
        ) {
          review = {
            ...review,
            concerns: [
              {
                severity: "blocker",
                title: "Type-check command failed",
                detail: typeCheck.report,
                ...(anchorLeg.model ? { model: anchorLeg.model } : {}),
              },
            ],
          };
        }
      } else {
        const scopedTcInline = tcResult.inline.filter(
          (candidate) =>
            followUpFocusSet.has(candidate.path) &&
            keep.has(candidate.severity),
        );
        const scopedTcDropped = tcResult.dropped.filter(
          (note) =>
            (!note.path || followUpFocusSet.has(note.path)) &&
            keep.has(note.severity),
        );
        const scopedTcConcerns = tcResult.concerns.filter((c) =>
          keep.has(c.severity),
        );
        let addedInline = 0;
        for (const candidate of scopedTcInline) {
          const dupIdx = inline.findIndex((existing) =>
            isStrictDuplicateFinding(
              existing,
              candidate,
              DEDUPE_TIGHT_PROXIMITY,
            ),
          );
          if (dupIdx >= 0) {
            const existing = inline[dupIdx];
            if (
              existing &&
              severityRank(candidate.severity) < severityRank(existing.severity)
            ) {
              inline[dupIdx] = { ...existing, severity: candidate.severity };
            }
            continue;
          }
          inline.push(candidate);
          addedInline += 1;
          if (uncertain.length > 0) {
            uncertain = uncertain.filter(
              (u) =>
                !isStrictDuplicateFinding(u, candidate, DEDUPE_TIGHT_PROXIMITY),
            );
          }
        }
        if (scopedTcDropped.length > 0) {
          dropped = dedupeNotes([dropped, scopedTcDropped]);
        }
        const prevConcernCount = review.concerns.length;
        if (scopedTcConcerns.length > 0) {
          review = {
            ...review,
            concerns: mergeEnsembleConcerns([
              review.concerns,
              scopedTcConcerns,
            ]),
          };
        }
        logger.info("Type-check diagnostic follow-up completed", {
          addedInline,
          addedConcerns: Math.max(0, review.concerns.length - prevConcernCount),
          addedDropped: scopedTcDropped.length,
          ...(sharedTcHit ? { deduplicated: true } : {}),
        });
      }
    }

    // Filter findings already resolved by a human BEFORE running the
    // verification pass so we never spend a second-opinion model call on a
    // finding that will immediately be dropped at publish time. Apply the same
    // fingerprinted dismissal check to uncertain (minority) and dropped notes so
    // dismissed findings never leak into "Lower-confidence findings" or off-diff
    // notes.
    let preVerifyDismissedFindings: Finding[] = [];
    if (
      prefetchedResolved &&
      prefetchedResolved.length > 0 &&
      (inline.length > 0 || uncertain.length > 0 || dropped.length > 0)
    ) {
      const fpFileCache = new Map<string, string | undefined>();
      const dismissalCtx = {
        ...(checkoutValid ? { workdir: req.workdir } : {}),
        files: scopedFiles,
        fileCache: fpFileCache,
      };
      const inlineFiltered = filterDismissedItems(
        inline,
        prefetchedResolved,
        dismissalCtx,
      );
      const uncertainFiltered = filterDismissedItems(
        uncertain,
        prefetchedResolved,
        dismissalCtx,
      );
      const droppedFiltered = filterDismissedItems(
        dropped,
        prefetchedResolved,
        dismissalCtx,
      );
      preVerifyDismissed =
        inlineFiltered.droppedCount +
        uncertainFiltered.droppedCount +
        droppedFiltered.droppedCount;
      if (preVerifyDismissed > 0) {
        logger.info(
          "Suppressed already-resolved findings before verification",
          {
            dropped: preVerifyDismissed,
          },
        );
        preVerifyDismissedFindings = [
          ...inlineFiltered.dropped,
          ...uncertainFiltered.dropped,
          ...notesWithLinesAsFindings(droppedFiltered.dropped),
        ];
        inline = [...inlineFiltered.kept];
        uncertain = [...uncertainFiltered.kept];
        dropped = [...droppedFiltered.kept];
      }
    }

    const commentCap = req.maxComments ?? DEFAULT_MAX_COMMENTS;
    const preVerifyCappedWarnings: Finding[] = [];
    const preVerifyReconciliationFindings: Finding[] = [];
    if (req.verify !== false) {
      // Apply the comment cap before verification on verifiable severities so
      // warnings ranked below maxComments never burn verifier calls or leak
      // unverified into overflow. Always keep every blocker in the
      // verification set; nits bypass verification (0 verifier calls) and flow
      // cleanly into cross-reviewer dedup and publish-time overflow ranking.
      // Retained in `preVerifyCappedFindings` for prior-thread reconciliation
      // only so matching active open threads are never falsely marked fixed.
      const blockerCount = inline.filter(
        (f) => f.severity === "blocker",
      ).length;
      let warningBudget = Math.max(0, commentCap - blockerCount);
      const keptBeforeVerify: Finding[] = [];
      for (const f of inline) {
        if (f.severity === "blocker" || f.severity === "nit") {
          keptBeforeVerify.push(f);
        } else if (warningBudget > 0) {
          keptBeforeVerify.push(f);
          warningBudget -= 1;
        } else {
          preVerifyCappedWarnings.push(f);
          preVerifyReconciliationFindings.push(f);
        }
      }
      if (preVerifyCappedWarnings.length > 0) {
        inline = keptBeforeVerify;
      }
    }

    const baseVerifyOpts = {
      cwdSubdir: subdir && harnessCwd === scoped ? subdir : undefined,
      conventions: conventions.text || undefined,
      title: pull.title || undefined,
      description: pull.description || undefined,
      pathInstructions:
        pathInstructions.length > 0 ? pathInstructions : undefined,
      untrustedGuidance: req.untrustedGuidance,
      diffPath,
      diffLineRanges: diffPath ? diffLineRanges(promptSharedFiles) : undefined,
      workdir: hasCheckout ? req.workdir : undefined,
      callSites: callSites || undefined,
      callSitesByExport: repoCallSites,
      changedExports: repoChangedExports,
      typeCheck: typeCheck.report,
      formalVerification: everystateReport,
      precedents: precedents || undefined,
      priorDiscussions: priorDiscussions || undefined,
      immutableSnapshot,
      scanCache,
      trace: tapTrace,
    };

    const mergeVerifyStatus = (
      a: ReviewDiagnostics["verify"],
      b: ReviewDiagnostics["verify"],
    ): ReviewDiagnostics["verify"] => {
      if (a === "skipped") return b;
      if (b === "skipped") return a;
      if (a === "failed" || b === "failed") return "failed";
      if (a === "invalid" || b === "invalid") return "invalid";
      return "passed";
    };

    type EnsembleVerifierTarget = {
      readonly key: string;
      readonly harness: Harness;
      readonly harnessEnv: Record<string, string>;
      readonly model: string | undefined;
      readonly reasoning: ReasoningEffort | undefined;
      readonly maxTurns: number | undefined;
      readonly cacheRetention: PromptCacheRetention | undefined;
    };

    const hasExplicitVerifier =
      req.verifyModel !== undefined || req.verifyHarness !== undefined;
    const defaultVerifier: EnsembleVerifierTarget = {
      key: `default:${(req.verifyHarness ?? req.harness).name}:${req.verifyModel ?? req.model ?? ""}`,
      harness: req.verifyHarness ?? req.harness,
      harnessEnv: req.verifyHarness
        ? (req.verifyHarnessEnv ?? req.harnessEnv)
        : req.harnessEnv,
      model: req.verifyModel ?? req.model,
      reasoning: req.reasoning,
      maxTurns: req.maxTurns,
      cacheRetention: req.cacheRetention,
    };

    const legVoterIdMap = new Map<SurvivingLeg, string>();
    if (ensembleLegs && survivingLegs.length > 0) {
      // Map each surviving leg using its actual runtime effectiveModel while
      // preserving the full panel's qualifier disambiguation (@harness/@reasoning),
      // including any per-finding shard-fallback models that mergeEnsemble used
      // when building `findingVariants`, so (a) a leg that failed over onto an
      // author's model is never selected as a distinct voter, and (b) a
      // surviving author leg keeps its @reasoning/@harness qualifier whenever
      // a peer leg produced a shard-fallback finding with the same model.
      const runtimeMembers = ensembleLegs.map((l) => ({
        model: survivingLegByConfig.get(l)?.effectiveModel ?? l.model,
        harness: l.harness.name,
        reasoning: l.reasoning,
      }));
      const findingFallbackMembers: {
        readonly model: string;
        readonly harness: string;
        readonly reasoning: ReasoningEffort | undefined;
      }[] = [];
      for (const leg of survivingLegs) {
        const legCanon = normalizeModelId(leg.effectiveModel);
        for (const resolvedModel of leg.resolvedModels) {
          const resolvedCanon = normalizeModelId(resolvedModel);
          if (!resolvedCanon || resolvedCanon === legCanon) continue;
          findingFallbackMembers.push({
            model: resolvedModel,
            harness: leg.harness.name,
            reasoning: leg.reasoning,
          });
        }
      }
      const basePanelMembers = ensemblePanelMembers ?? runtimeMembers;
      const runtimeVoterIds = resolveEnsembleVoterIds([
        ...basePanelMembers,
        ...runtimeMembers,
        ...findingFallbackMembers,
      ]).slice(
        basePanelMembers.length,
        basePanelMembers.length + runtimeMembers.length,
      );
      ensembleLegs.forEach((leg, i) => {
        const surviving = survivingLegByConfig.get(leg);
        if (!surviving) return;
        legVoterIdMap.set(
          surviving,
          runtimeVoterIds[i] ?? normalizeModelId(surviving.effectiveModel),
        );
      });
    }

    const toLegVerifierTarget = (
      leg: SurvivingLeg,
    ): EnsembleVerifierTarget => ({
      key: `leg:${leg.harness.name}:${leg.effectiveModel}:${leg.reasoning ?? ""}`,
      harness: leg.harness,
      harnessEnv: leg.harnessEnv,
      model: leg.effectiveModel,
      reasoning: leg.reasoning,
      maxTurns: leg.maxTurns,
      cacheRetention: leg.cacheRetention,
    });

    const isExcludedTarget = (
      candidate: EnsembleVerifierTarget,
      excluded: EnsembleVerifierTarget | undefined,
    ): boolean => {
      if (!excluded) return false;
      if (candidate === excluded || candidate.key === excluded.key) return true;
      if (candidate.harness.name !== excluded.harness.name) return false;
      if (excluded.model === undefined && candidate.model === undefined) {
        return true;
      }
      if (excluded.model !== undefined && candidate.model !== undefined) {
        return (
          normalizeModelId(candidate.model) === normalizeModelId(excluded.model)
        );
      }
      return false;
    };

    const warnedSelfVerifyModels = new Set<string>();
    const warnNoIndependentVerifier = (
      verifierModel: string | undefined,
      authorModels: ReadonlySet<string>,
    ): void => {
      const key = `${verifierModel ?? "default"}:${[...authorModels].sort().join(",")}`;
      if (warnedSelfVerifyModels.has(key)) return;
      warnedSelfVerifyModels.add(key);
      logger.warn(
        "No independent verifier model available; falling back to author model",
        {
          verifierModel,
          authorModels: [...authorModels],
        },
      );
    };

    const pickNonAuthorVerifier = (
      authorVotersInput: readonly string[],
      allowAnchorFallback: boolean,
      pickOpts?: {
        readonly bypassExplicitVerifier?: boolean;
        readonly excludeTarget?: EnsembleVerifierTarget;
      },
    ): EnsembleVerifierTarget | undefined => {
      const excluded = pickOpts?.excludeTarget;
      const authorVoters = new Set(authorVotersInput);
      const authorModels = new Set(
        [...authorVoters]
          .map((m) => normalizeModelId(splitModelVoterSuffix(m).base))
          .filter((m) => m.length > 0),
      );
      const authorFamilies = new Set([...authorModels].map(modelFamily));
      const defaultVerifierModelNorm = defaultVerifier.model
        ? normalizeModelId(defaultVerifier.model)
        : undefined;
      const defaultMatchesAuthor =
        defaultVerifierModelNorm !== undefined &&
        authorModels.has(defaultVerifierModelNorm);

      const pickIndependentFallbackTarget = ():
        | EnsembleVerifierTarget
        | undefined => {
        const fallbackPool = req.whipConfig?.fallbackModels ?? [];
        if (fallbackPool.length === 0) return undefined;
        const candidates: EnsembleVerifierTarget[] = [];
        for (const spec of fallbackPool) {
          const trimmed = spec.trim();
          const norm = normalizeModelId(trimmed);
          if (!norm || authorModels.has(norm)) continue;
          const target: EnsembleVerifierTarget = {
            key: `fallback:${defaultVerifier.harness.name}:${norm}`,
            harness: defaultVerifier.harness,
            harnessEnv: defaultVerifier.harnessEnv,
            model: trimmed,
            reasoning: defaultVerifier.reasoning,
            maxTurns: defaultVerifier.maxTurns,
            cacheRetention: defaultVerifier.cacheRetention,
          };
          if (!isExcludedTarget(target, excluded)) {
            candidates.push(target);
          }
        }
        return (
          candidates.find(
            (t) =>
              t.model !== undefined &&
              !authorFamilies.has(modelFamily(t.model)),
          ) ?? candidates[0]
        );
      };

      const candidateLegs =
        ensembleLegs && survivingLegs.length > 0
          ? excluded
            ? survivingLegs.filter(
                (leg) => !isExcludedTarget(toLegVerifierTarget(leg), excluded),
              )
            : survivingLegs
          : [];

      const pickDistinctModelSurvivingLeg = ():
        | EnsembleVerifierTarget
        | undefined => {
        if (candidateLegs.length === 0) return undefined;
        const diffFamilyLeg = candidateLegs.find(
          (leg) => !authorFamilies.has(modelFamily(leg.effectiveModel)),
        );
        const diffModelLeg =
          diffFamilyLeg ??
          candidateLegs.find(
            (leg) => !authorModels.has(normalizeModelId(leg.effectiveModel)),
          );
        return diffModelLeg ? toLegVerifierTarget(diffModelLeg) : undefined;
      };

      const legMatchesAuthorVoter = (
        leg: SurvivingLeg,
        authorVoter: string,
      ): boolean => {
        const { base, suffix } = splitModelVoterSuffix(authorVoter);
        if (normalizeModelId(leg.effectiveModel) !== normalizeModelId(base)) {
          return false;
        }
        if (!suffix) return true;
        const qual = suffix.slice(1).toLowerCase();
        const legHarness = leg.harness.name.trim().toLowerCase() || "default";
        const legReasoning = leg.reasoning?.trim().toLowerCase() || "default";
        return (
          qual === `${legHarness}:${legReasoning}` ||
          qual === legHarness ||
          qual === legReasoning
        );
      };

      const pickDistinctVoterSurvivingLeg = ():
        | EnsembleVerifierTarget
        | undefined => {
        if (candidateLegs.length === 0) return undefined;
        const diffVoterLeg = candidateLegs.find((leg) => {
          const voterId = legVoterIdMap.get(leg);
          if (voterId === undefined || authorVoters.has(voterId)) {
            return false;
          }
          for (const authorVoter of authorVoters) {
            if (legMatchesAuthorVoter(leg, authorVoter)) return false;
          }
          return true;
        });
        return diffVoterLeg ? toLegVerifierTarget(diffVoterLeg) : undefined;
      };

      // Enforce author exclusion even when an explicit verifyModel is configured:
      // if the configured verifier matches a finding's originating model (including
      // after producer failover), prefer a distinct-model peer leg or independent
      // fallback model before considering a same-model different-reasoning peer,
      // and only fall back to the author model when no other model exists.
      if (hasExplicitVerifier && !pickOpts?.bypassExplicitVerifier) {
        if (!defaultMatchesAuthor) {
          return isExcludedTarget(defaultVerifier, excluded)
            ? undefined
            : defaultVerifier;
        }
        const independentPeer =
          pickDistinctModelSurvivingLeg() ??
          pickIndependentFallbackTarget() ??
          pickDistinctVoterSurvivingLeg();
        if (independentPeer) {
          return independentPeer;
        }
        if (
          !allowAnchorFallback ||
          isExcludedTarget(defaultVerifier, excluded)
        ) {
          return undefined;
        }
        warnNoIndependentVerifier(defaultVerifier.model, authorModels);
        return defaultVerifier;
      }

      if (!ensembleLegs || survivingLegs.length === 0) {
        if (!allowAnchorFallback) return undefined;
        if (defaultMatchesAuthor) {
          const independentFallback = pickIndependentFallbackTarget();
          if (independentFallback) return independentFallback;
        }
        return isExcludedTarget(defaultVerifier, excluded)
          ? undefined
          : defaultVerifier;
      }

      const independentPeer =
        pickDistinctModelSurvivingLeg() ??
        pickIndependentFallbackTarget() ??
        pickDistinctVoterSurvivingLeg();
      if (independentPeer) {
        return independentPeer;
      }
      if (!allowAnchorFallback) {
        return undefined;
      }
      const anchorModel = req.model ?? candidateLegs[0]?.effectiveModel;
      const diffAnchorFamilyLeg = anchorModel
        ? candidateLegs.find(
            (leg) =>
              modelFamily(leg.effectiveModel) !== modelFamily(anchorModel),
          )
        : undefined;
      const diffAnchorModelLeg =
        diffAnchorFamilyLeg ??
        (anchorModel
          ? candidateLegs.find(
              (leg) =>
                normalizeModelId(leg.effectiveModel) !==
                normalizeModelId(anchorModel),
            )
          : undefined);
      if (diffAnchorModelLeg) {
        return toLegVerifierTarget(diffAnchorModelLeg);
      }
      if (
        defaultVerifier.model !== undefined &&
        !pickOpts?.bypassExplicitVerifier &&
        !isExcludedTarget(defaultVerifier, excluded)
      ) {
        if (defaultMatchesAuthor) {
          warnNoIndependentVerifier(defaultVerifier.model, authorModels);
        }
        return defaultVerifier;
      }
      const fallbackLeg = candidateLegs[0];
      if (fallbackLeg) {
        return toLegVerifierTarget(fallbackLeg);
      }
      if (
        isExcludedTarget(defaultVerifier, excluded) ||
        excluded !== undefined ||
        pickOpts?.bypassExplicitVerifier
      ) {
        return undefined;
      }
      return defaultVerifier;
    };

    const findingAuthorVoters = (f: Finding): readonly string[] => {
      const voters: string[] = [];
      const seen = new Set<string>();
      if (f.consensus?.agreedModels) {
        for (const m of f.consensus.agreedModels) {
          if (m && !seen.has(m)) {
            seen.add(m);
            voters.push(m);
          }
        }
      }
      if (f.model) {
        const norm = normalizeModelId(f.model);
        if (norm && !seen.has(norm)) {
          const coveredByQualified = voters.some(
            (v) => normalizeModelId(splitModelVoterSuffix(v).base) === norm,
          );
          if (!coveredByQualified) {
            seen.add(norm);
            voters.push(norm);
          }
        }
      }
      return voters;
    };

    const findingAuthorModelSet = (f: Finding): ReadonlySet<string> => {
      const models = new Set<string>();
      for (const v of findingAuthorVoters(f)) {
        const norm = normalizeModelId(splitModelVoterSuffix(v).base);
        if (norm) models.add(norm);
      }
      return models;
    };

    const isUnanimousCrossFamilyNonBlocker = (f: Finding): boolean => {
      if (req.skipUnanimousVerifyForNonBlockers !== true) return false;
      if (f.severity === "blocker") return false;
      if (!ensembleLegs || survivingLegs.length < 2) return false;
      const agreed = f.consensus?.agreedModels;
      if (!agreed || agreed.length < Math.max(2, survivingLegs.length)) {
        return false;
      }
      const panelSize = f.consensus?.panelModels.length ?? survivingLegs.length;
      if (panelSize < 2 || agreed.length < panelSize) return false;
      const families = new Set<string>();
      for (const m of agreed) {
        const base = normalizeModelId(splitModelVoterSuffix(m).base);
        const fam = base ? modelFamily(base) : "";
        if (fam) families.add(fam);
      }
      return families.size >= 2;
    };

    const effectiveVerifyRouting: VerifyRouting =
      req.verifyRouting ?? DEFAULT_VERIFY_ROUTING;
    const survivingEnsembleFamilies = new Set(
      survivingLegs
        .map((leg) => modelFamily(leg.effectiveModel))
        .filter((fam) => fam.length > 0),
    );

    const pickCrossFamilyEnsemblePeer = (
      authorVotersInput: readonly string[],
    ): EnsembleVerifierTarget | undefined => {
      if (effectiveVerifyRouting !== "cross-family-non-blockers") {
        return undefined;
      }
      if (!ensembleLegs || survivingLegs.length < 2) return undefined;
      if (survivingEnsembleFamilies.size < 2) return undefined;
      const authorModels = new Set(
        authorVotersInput
          .map((m) => normalizeModelId(splitModelVoterSuffix(m).base))
          .filter((m) => m.length > 0),
      );
      if (authorModels.size === 0) return undefined;
      const authorFamilies = new Set<string>();
      for (const model of authorModels) {
        const fam = modelFamily(model);
        if (!fam) return undefined;
        authorFamilies.add(fam);
      }
      if (authorFamilies.size === 0) return undefined;
      const peerLeg = survivingLegs.find((leg) => {
        const legModel = normalizeModelId(leg.effectiveModel);
        const legFam = modelFamily(leg.effectiveModel);
        return (
          legModel.length > 0 &&
          legFam.length > 0 &&
          !authorModels.has(legModel) &&
          !authorFamilies.has(legFam)
        );
      });
      return peerLeg ? toLegVerifierTarget(peerLeg) : undefined;
    };

    const normalizeVerifyDedupPath = (p: string): string =>
      p.replace(/^\.\/+/, "").replace(/\\/g, "/");
    const normalizeVerifyDedupTitle = (title: string | undefined): string =>
      (title ?? "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .trim();
    const findingLineRange = (f: Finding): readonly [number, number] => {
      const end = f.line;
      const start =
        f.startLine !== undefined && f.startLine <= end ? f.startLine : end;
      return [start, end];
    };
    const normalizeVerifyDedupBodyTokens = (
      body: string | undefined,
    ): Set<string> => {
      const stopwords = new Set([
        "the",
        "and",
        "for",
        "with",
        "that",
        "this",
        "from",
        "into",
        "when",
        "then",
        "than",
        "does",
        "not",
        "are",
        "was",
        "were",
        "has",
        "have",
        "had",
        "can",
        "will",
        "should",
      ]);
      const tokens = (body ?? "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .trim()
        .split(/\s+/)
        .filter((t) => t.length >= 3 && !stopwords.has(t));
      return new Set(tokens);
    };
    const bodiesSimilarForPreVerifyDedup = (
      bodyA: string | undefined,
      bodyB: string | undefined,
    ): boolean => {
      const normA = normalizeVerifyDedupTitle(bodyA);
      const normB = normalizeVerifyDedupTitle(bodyB);
      if (normA.length === 0 && normB.length === 0) return true;
      if (normA.length === 0 || normB.length === 0) return false;
      if (normA === normB) return true;
      if (
        Math.min(normA.length, normB.length) >= 20 &&
        (normA.includes(normB) || normB.includes(normA))
      ) {
        return true;
      }
      const tokensA = normalizeVerifyDedupBodyTokens(bodyA);
      const tokensB = normalizeVerifyDedupBodyTokens(bodyB);
      if (tokensA.size === 0 || tokensB.size === 0) return false;
      let intersection = 0;
      for (const tok of tokensA) {
        if (tokensB.has(tok)) intersection += 1;
      }
      const union = tokensA.size + tokensB.size - intersection;
      return union > 0 && intersection / union >= 0.45;
    };
    const findingsMatchForPreVerifyDedup = (
      slotFinding: Finding,
      candidate: Finding,
    ): boolean => {
      if (
        normalizeVerifyDedupPath(slotFinding.path) !==
        normalizeVerifyDedupPath(candidate.path)
      ) {
        return false;
      }
      if (!bodiesSimilarForPreVerifyDedup(slotFinding.body, candidate.body)) {
        return false;
      }
      const [s1, e1] = findingLineRange(slotFinding);
      const [s2, e2] = findingLineRange(candidate);
      const overlaps = s1 <= e2 && s2 <= e1;
      if (!overlaps) {
        return false;
      }
      const t1 = normalizeVerifyDedupTitle(slotFinding.title);
      const t2 = normalizeVerifyDedupTitle(candidate.title);
      if (t1.length > 0 && t1 === t2) {
        return true;
      }
      return isStrictDuplicateFinding(
        slotFinding,
        candidate,
        DEDUPE_TIGHT_PROXIMITY,
      );
    };
    const targetVerifierKey = (target: EnsembleVerifierTarget): string =>
      `${target.harness.name}\0${normalizeModelId(target.model ?? "")}`;
    const awaitSlotWithSignal = (
      promise: Promise<SharedVerifiedFindingOutcome>,
      signal: AbortSignal | undefined,
    ): Promise<SharedVerifiedFindingOutcome> => {
      if (!signal) return promise;
      if (signal.aborted) return Promise.resolve({ status: "unusable" });
      return new Promise<SharedVerifiedFindingOutcome>((resolve) => {
        const onAbort = () => resolve({ status: "unusable" });
        signal.addEventListener("abort", onAbort, { once: true });
        void promise.then(
          (outcome) => {
            signal.removeEventListener("abort", onAbort);
            resolve(outcome);
          },
          () => {
            signal.removeEventListener("abort", onAbort);
            resolve({ status: "unusable" });
          },
        );
      });
    };
    const adoptSharedVerifiedCalibration = (
      candidate: Finding,
      outcome: Extract<SharedVerifiedFindingOutcome, { status: "confirmed" }>,
    ): Finding => {
      const ref = outcome.finding;
      const verifiedBy =
        outcome.verifyModel ?? ref.verifiedBy ?? candidate.verifiedBy;
      // Calibration may only downgrade or preserve severity, never escalate a
      // sibling reviewer's warning into a blocker.
      const calibratedSeverity =
        severityRank(ref.severity) > severityRank(candidate.severity)
          ? ref.severity
          : candidate.severity;
      const adoptSuggestion =
        candidate.suggestion === undefined &&
        ref.suggestion !== undefined &&
        normalizeVerifyDedupPath(ref.path) ===
          normalizeVerifyDedupPath(candidate.path) &&
        ref.line === candidate.line &&
        (candidate.startLine === undefined ||
          ref.startLine === candidate.startLine);
      return {
        ...candidate,
        severity: calibratedSeverity,
        ...(verifiedBy ? { verifiedBy } : {}),
        ...(!candidate.proof && ref.proof ? { proof: ref.proof } : {}),
        ...(adoptSuggestion
          ? {
              suggestion: ref.suggestion,
              ...(ref.startLine !== undefined
                ? { startLine: ref.startLine }
                : {}),
            }
          : {}),
      };
    };

    type RegisteredSlotHandle = {
      readonly resolve: (outcome: SharedVerifiedFindingOutcome) => void;
      settled: boolean;
    };
    const createSlotDeferred = (): {
      readonly promise: Promise<SharedVerifiedFindingOutcome>;
      readonly handle: RegisteredSlotHandle;
    } => {
      let resolveFn!: (outcome: SharedVerifiedFindingOutcome) => void;
      const promise = new Promise<SharedVerifiedFindingOutcome>((r) => {
        resolveFn = r;
      });
      const handle: RegisteredSlotHandle = {
        settled: false,
        resolve(outcome) {
          if (handle.settled) return;
          handle.settled = true;
          resolveFn(outcome);
        },
      };
      return { promise, handle };
    };

    // Verification pass: a second opinion that drops false positives and
    // calibrates over-inflated severities. Runs after both a single-model
    // review and an ensemble merge. Nit findings and concerns skip agentic
    // verification; majority and minority candidates targeting the same
    // verifier share one verify call instead of spawning two sessions.
    type VerifyGroup = {
      readonly target: EnsembleVerifierTarget;
      readonly majorityFindingIndices: number[];
      readonly minorityFindingIndices: number[];
      readonly concernIndices: number[];
      readonly majoritySlotHandles: Map<number, RegisteredSlotHandle>;
      readonly minoritySlotHandles: Map<number, RegisteredSlotHandle>;
    };
    const verifyGroups = new Map<string, VerifyGroup>();
    const ensureVerifyGroup = (target: EnsembleVerifierTarget): VerifyGroup => {
      let group = verifyGroups.get(target.key);
      if (!group) {
        group = {
          target,
          majorityFindingIndices: [],
          minorityFindingIndices: [],
          concernIndices: [],
          majoritySlotHandles: new Map(),
          minoritySlotHandles: new Map(),
        };
        verifyGroups.set(target.key, group);
      }
      return group;
    };

    const passthroughMajorityFindingIndices = new Set<number>();
    const passthroughConcernIndices = new Set<number>();
    const preVerifiedMajorityKept = new Map<number, Finding>();
    const preVerifiedMajorityRejected = new Set<number>();
    const preVerifiedMinorityKept = new Map<
      number,
      { readonly finding: Finding; readonly verifyModel?: string }
    >();
    const preVerifiedMinorityRejected = new Set<number>();
    let hasVerifiableMajority = false;
    let minorityCandidateCount = 0;
    let skippedUnverifiableMinority = 0;
    let skippedUnanimousNonBlockers = 0;
    let preVerifiedReusedCount = 0;

    if (req.verify !== false) {
      // Phase 1 (synchronous): partition candidates and match against any
      // already-registered cross-reviewer verification slots BEFORE awaiting
      // or registering this reviewer's own slots (prevents A<->B wait cycles).
      const majorityCandidates: number[] = [];
      const minorityCandidates: number[] = [];

      inline.forEach((f, idx) => {
        if (f.severity === "nit") {
          passthroughMajorityFindingIndices.add(idx);
          return;
        }
        if (isUnanimousCrossFamilyNonBlocker(f)) {
          passthroughMajorityFindingIndices.add(idx);
          skippedUnanimousNonBlockers += 1;
          return;
        }
        majorityCandidates.push(idx);
      });

      if (ensembleLegs && uncertain.length > 0) {
        const majorityHighSeverityCount = inline.filter(
          (f) => f.severity === "blocker" || f.severity === "warning",
        ).length;
        let verifiedMinorityBlockerCount = 0;
        // Always verify every minority blocker (never skip verifying a blocker).
        uncertain.forEach((f, idx) => {
          if (f.severity !== "blocker") return;
          verifiedMinorityBlockerCount += 1;
          minorityCandidates.push(idx);
        });
        // Cap minority warnings to remaining comment slots so excess warnings
        // never burn verifier calls when higher-priority findings fill the cap.
        let remainingMinorityWarningSlots = Math.max(
          0,
          commentCap - majorityHighSeverityCount - verifiedMinorityBlockerCount,
        );
        uncertain.forEach((f, idx) => {
          if (f.severity !== "warning") return;
          if (remainingMinorityWarningSlots <= 0) {
            preVerifyReconciliationFindings.push(f);
            return;
          }
          remainingMinorityWarningSlots -= 1;
          minorityCandidates.push(idx);
        });
      }

      const sharedVerifiedPool = req.runCache?.verifiedFindings;
      const resolveMinorityVerifierTarget = (
        f: Finding,
      ): EnsembleVerifierTarget | undefined => {
        const authors = findingAuthorVoters(f);
        // Critical safety rule: ALL blockers ALWAYS route through the
        // reviewer's configured verifyModel; only non-blocker minority
        // findings may opt into cross-family ensemble peer verification.
        return f.severity !== "blocker"
          ? (pickCrossFamilyEnsemblePeer(authors) ??
              pickNonAuthorVerifier(authors, false))
          : pickNonAuthorVerifier(authors, false);
      };
      const findMatchingSlot = (
        f: Finding,
        intendedTarget: EnsembleVerifierTarget | undefined,
      ): SharedVerifiedFindingSlot | undefined => {
        if (
          !sharedVerifiedPool ||
          sharedVerifiedPool.length === 0 ||
          !intendedTarget
        ) {
          return undefined;
        }
        const intendedKey = targetVerifierKey(intendedTarget);
        for (const slot of sharedVerifiedPool) {
          if (slot.headSha !== pull.headSha) continue;
          if (slot.verifierKey !== intendedKey) continue;
          if (f.severity === "blocker" && !slot.verifiedAsBlocker) continue;
          if (findingsMatchForPreVerifyDedup(slot.finding, f)) {
            return slot;
          }
        }
        return undefined;
      };

      const matchedMajoritySlots = new Map<number, SharedVerifiedFindingSlot>();
      const matchedMinoritySlots = new Map<number, SharedVerifiedFindingSlot>();
      if (sharedVerifiedPool && sharedVerifiedPool.length > 0) {
        for (const idx of majorityCandidates) {
          const f = inline[idx];
          if (!f) continue;
          const intendedTarget = pickNonAuthorVerifier(
            findingAuthorVoters(f),
            true,
          );
          const slot = findMatchingSlot(f, intendedTarget);
          if (slot) matchedMajoritySlots.set(idx, slot);
        }
        for (const idx of minorityCandidates) {
          const f = uncertain[idx];
          if (!f) continue;
          const intendedTarget = resolveMinorityVerifierTarget(f);
          const slot = findMatchingSlot(f, intendedTarget);
          if (slot) matchedMinoritySlots.set(idx, slot);
        }
      }

      // Phase 2: await matched slots before registering any new slots.
      if (matchedMajoritySlots.size > 0 || matchedMinoritySlots.size > 0) {
        await Promise.all([
          ...[...matchedMajoritySlots.entries()].map(async ([idx, slot]) => {
            const f = inline[idx];
            if (!f) return;
            const outcome = await awaitSlotWithSignal(slot.promise, req.signal);
            if (outcome.status === "unusable") return;
            // Require a known verifyModel so author exclusion can never be skipped.
            const verifyModelNorm = outcome.verifyModel
              ? normalizeModelId(outcome.verifyModel)
              : undefined;
            if (!verifyModelNorm) return;
            if (findingAuthorModelSet(f).has(verifyModelNorm)) {
              return;
            }
            // Never delete a blocker based on another reviewer's rejection.
            if (f.severity === "blocker" && outcome.status === "rejected") {
              return;
            }
            if (outcome.status === "confirmed") {
              preVerifiedMajorityKept.set(
                idx,
                adoptSharedVerifiedCalibration(f, outcome),
              );
            } else {
              preVerifiedMajorityRejected.add(idx);
            }
            hasVerifiableMajority = true;
            preVerifiedReusedCount += 1;
            recordVerifyAttribution(
              outcome.verifyModel ? [outcome.verifyModel] : [],
              outcome.verifyHarness,
            );
          }),
          ...[...matchedMinoritySlots.entries()].map(async ([idx, slot]) => {
            const f = uncertain[idx];
            if (!f) return;
            const outcome = await awaitSlotWithSignal(slot.promise, req.signal);
            if (outcome.status === "unusable") return;
            const verifyModelNorm = outcome.verifyModel
              ? normalizeModelId(outcome.verifyModel)
              : undefined;
            if (!verifyModelNorm) return;
            if (findingAuthorModelSet(f).has(verifyModelNorm)) {
              return;
            }
            if (f.severity === "blocker" && outcome.status === "rejected") {
              return;
            }
            if (outcome.status === "confirmed") {
              preVerifiedMinorityKept.set(idx, {
                finding: adoptSharedVerifiedCalibration(f, outcome),
                verifyModel: outcome.verifyModel,
              });
            } else {
              preVerifiedMinorityRejected.add(idx);
            }
            minorityCandidateCount += 1;
            preVerifiedReusedCount += 1;
            recordVerifyAttribution(
              outcome.verifyModel ? [outcome.verifyModel] : [],
              outcome.verifyHarness,
            );
          }),
        ]);
      }

      if (preVerifiedReusedCount > 0) {
        verify = mergeVerifyStatus(verify, "passed");
        logger.info("Reused cross-reviewer verification verdicts", {
          reused: preVerifiedReusedCount,
        });
      }
      if (skippedUnanimousNonBlockers > 0) {
        logger.info(
          "Skipped verification for unanimous cross-family non-blocker findings",
          { skipped: skippedUnanimousNonBlockers },
        );
      }

      // Phase 3 (synchronous): route remaining unmatched candidates into
      // verifyGroups and register deferred slots for sibling reviewers.
      for (const idx of majorityCandidates) {
        if (
          preVerifiedMajorityKept.has(idx) ||
          preVerifiedMajorityRejected.has(idx)
        ) {
          continue;
        }
        const f = inline[idx];
        if (!f) continue;
        const target = pickNonAuthorVerifier(findingAuthorVoters(f), true);
        if (target) {
          const group = ensureVerifyGroup(target);
          group.majorityFindingIndices.push(idx);
          hasVerifiableMajority = true;
          if (sharedVerifiedPool) {
            const { promise, handle } = createSlotDeferred();
            const [startLine, endLine] = findingLineRange(f);
            sharedVerifiedPool.push({
              headSha: pull.headSha,
              path: normalizeVerifyDedupPath(f.path),
              startLine,
              endLine,
              finding: f,
              verifiedAsBlocker: f.severity === "blocker",
              verifierKey: targetVerifierKey(target),
              promise,
            });
            group.majoritySlotHandles.set(idx, handle);
          }
        } else {
          passthroughMajorityFindingIndices.add(idx);
        }
      }

      review.concerns.forEach((c, idx) => {
        if (c.severity === "nit") {
          passthroughConcernIndices.add(idx);
          return;
        }
        const concernAuthors = c.model ? [normalizeModelId(c.model)] : [];
        const target = pickNonAuthorVerifier(concernAuthors, true);
        if (target) {
          ensureVerifyGroup(target).concernIndices.push(idx);
          hasVerifiableMajority = true;
        } else {
          passthroughConcernIndices.add(idx);
        }
      });

      for (const idx of minorityCandidates) {
        if (
          preVerifiedMinorityKept.has(idx) ||
          preVerifiedMinorityRejected.has(idx)
        ) {
          continue;
        }
        const f = uncertain[idx];
        if (!f) continue;
        const target = resolveMinorityVerifierTarget(f);
        if (!target) {
          skippedUnverifiableMinority += 1;
          continue;
        }
        minorityCandidateCount += 1;
        const group = ensureVerifyGroup(target);
        group.minorityFindingIndices.push(idx);
        if (sharedVerifiedPool) {
          const { promise, handle } = createSlotDeferred();
          const [startLine, endLine] = findingLineRange(f);
          sharedVerifiedPool.push({
            headSha: pull.headSha,
            path: normalizeVerifyDedupPath(f.path),
            startLine,
            endLine,
            finding: f,
            verifiedAsBlocker: f.severity === "blocker",
            verifierKey: targetVerifierKey(target),
            promise,
          });
          group.minoritySlotHandles.set(idx, handle);
        }
      }
    }
    if (skippedUnverifiableMinority > 0) {
      logger.debug(
        "Skipping minority promotion verification without an independent verifier",
        { skipped: skippedUnverifiableMinority },
      );
    }

    const settleAllVerifyGroupSlotsUnusable = (): void => {
      for (const group of verifyGroups.values()) {
        for (const handle of group.majoritySlotHandles.values()) {
          handle.resolve({ status: "unusable" });
        }
        for (const handle of group.minoritySlotHandles.values()) {
          handle.resolve({ status: "unusable" });
        }
      }
    };

    let verifyOutcomes:
      | {
          readonly target: EnsembleVerifierTarget;
          readonly majorityFindingIndices: number[];
          readonly minorityFindingIndices: number[];
          readonly concernIndices: number[];
          readonly normalizedDuplicateOfByLocalIdx: Map<
            number,
            | { readonly kind: "inline"; readonly origInlineIdx: number }
            | { readonly kind: "minority"; readonly groupLocalIdx: number }
          >;
          readonly v: VerifyInlineResult;
          readonly failedVerifiers: string[];
        }[]
      | undefined;

    try {
      if (verifyGroups.size > 0 && hasCheckout && !diffPath) {
        diffLease = acquireDiffFile(promptSharedFiles, logger, req.runCache);
        diffPath = diffLease.path;
      }

      const effectiveVerifyOpts =
        diffPath !== baseVerifyOpts.diffPath
          ? {
              ...baseVerifyOpts,
              diffPath,
              diffLineRanges: diffPath
                ? diffLineRanges(promptSharedFiles)
                : undefined,
            }
          : baseVerifyOpts;

      const multiGroup = verifyGroups.size > 1;
      verifyOutcomes =
        verifyGroups.size > 0
          ? await Promise.all(
              [...verifyGroups.values()].map(
                async ({
                  target,
                  majorityFindingIndices,
                  minorityFindingIndices,
                  concernIndices,
                  majoritySlotHandles,
                  minoritySlotHandles,
                }) => {
                  const resolveGroupSlots = (
                    finalV?: VerifyInlineResult,
                  ): void => {
                    const majCount = majorityFindingIndices.length;
                    majorityFindingIndices.forEach((origIdx, localIdx) => {
                      const handle = majoritySlotHandles.get(origIdx);
                      if (!handle) return;
                      if (finalV?.confirmedIds.has(localIdx)) {
                        const kept =
                          finalV.keptByIdx.get(localIdx) ?? inline[origIdx];
                        if (kept) {
                          handle.resolve({
                            status: "confirmed",
                            finding: kept,
                            verifyModel:
                              kept.verifiedBy ??
                              finalV.verifyModelByIdx.get(localIdx) ??
                              finalV.verifyModel,
                            verifyHarness: finalV.verifyHarness,
                          });
                          return;
                        }
                      } else if (finalV?.rejectedIds.has(localIdx)) {
                        const verdictModel =
                          finalV.verifyModelByIdx.get(localIdx);
                        if (verdictModel) {
                          handle.resolve({
                            status: "rejected",
                            verifyModel: verdictModel,
                            verifyHarness: finalV.verifyHarness,
                          });
                          return;
                        }
                      }
                      handle.resolve({ status: "unusable" });
                    });
                    minorityFindingIndices.forEach((uncertainIdx, mIdx) => {
                      const handle = minoritySlotHandles.get(uncertainIdx);
                      if (!handle) return;
                      const localIdx = majCount + mIdx;
                      if (finalV?.confirmedIds.has(localIdx)) {
                        const kept =
                          finalV.keptByIdx.get(localIdx) ??
                          uncertain[uncertainIdx];
                        if (kept) {
                          handle.resolve({
                            status: "confirmed",
                            finding: kept,
                            verifyModel:
                              kept.verifiedBy ??
                              finalV.verifyModelByIdx.get(localIdx) ??
                              finalV.verifyModel,
                            verifyHarness: finalV.verifyHarness,
                          });
                          return;
                        }
                      } else if (finalV?.rejectedIds.has(localIdx)) {
                        const verdictModel =
                          finalV.verifyModelByIdx.get(localIdx);
                        if (verdictModel) {
                          handle.resolve({
                            status: "rejected",
                            verifyModel: verdictModel,
                            verifyHarness: finalV.verifyHarness,
                          });
                          return;
                        }
                      }
                      handle.resolve({ status: "unusable" });
                    });
                  };

                  try {
                    const majorityCount = majorityFindingIndices.length;
                    const minorityCount = minorityFindingIndices.length;
                    const hasMajorityInGroup =
                      majorityCount > 0 || concernIndices.length > 0;
                    const hasMinorityInGroup = minorityCount > 0;
                    const majorityBatchFindings = majorityFindingIndices
                      .map((i) => inline[i])
                      .filter((f): f is Finding => f !== undefined);
                    const minorityBatchFindings = minorityFindingIndices
                      .map((i) => uncertain[i])
                      .filter((f): f is Finding => f !== undefined);
                    const batchFindings = [
                      ...majorityBatchFindings,
                      ...minorityBatchFindings,
                    ];
                    const batchConcerns = concernIndices
                      .map((i) => review.concerns[i])
                      .filter((c): c is Concern => c !== undefined);

                    const primaryCacheSuffix =
                      !hasMajorityInGroup && hasMinorityInGroup
                        ? `minority/${target.harness.name}`
                        : hasMajorityInGroup && hasMinorityInGroup
                          ? multiGroup
                            ? `combined/${target.harness.name}`
                            : undefined
                          : multiGroup
                            ? `majority/${target.harness.name}`
                            : undefined;

                    const collectExcludedFallbackModels = (
                      items: readonly Finding[],
                      concerns: readonly Concern[],
                      verifierModel: string | undefined,
                    ): ReadonlySet<string> | undefined => {
                      const verifierNorm = verifierModel
                        ? normalizeModelId(verifierModel)
                        : undefined;
                      const authors = new Set<string>();
                      for (const item of items) {
                        for (const v of findingAuthorVoters(item)) {
                          const norm = normalizeModelId(
                            splitModelVoterSuffix(v).base,
                          );
                          if (norm && norm !== verifierNorm) {
                            authors.add(norm);
                          }
                        }
                      }
                      for (const concern of concerns) {
                        if (concern.model) {
                          const norm = normalizeModelId(
                            splitModelVoterSuffix(concern.model).base,
                          );
                          if (norm && norm !== verifierNorm) {
                            authors.add(norm);
                          }
                        }
                      }
                      return authors.size > 0 ? authors : undefined;
                    };
                    const primaryExcludedFallbacks =
                      collectExcludedFallbackModels(
                        batchFindings,
                        batchConcerns,
                        target.model,
                      );

                    const v = await verifyInline(
                      req,
                      cacheKeyPrefix,
                      files,
                      batchFindings,
                      batchConcerns,
                      harnessCwd,
                      hasCheckout,
                      {
                        ...effectiveVerifyOpts,
                        ...(target !== defaultVerifier ||
                        (!hasMajorityInGroup && hasMinorityInGroup)
                          ? {
                              harness: target.harness,
                              harnessEnv: target.harnessEnv,
                              model: target.model,
                              reasoning: target.reasoning,
                              maxTurns: target.maxTurns,
                              cacheRetention: target.cacheRetention,
                            }
                          : {}),
                        ...(primaryExcludedFallbacks
                          ? { excludedFallbackModels: primaryExcludedFallbacks }
                          : {}),
                        ...(target.model === undefined &&
                        target.harness === req.harness &&
                        !ensembleLegs
                          ? { allowImplicitSameDefaultVerifier: true }
                          : {}),
                        ...(primaryCacheSuffix
                          ? { cacheSuffix: primaryCacheSuffix }
                          : {}),
                        ...(hasMinorityInGroup
                          ? majorityCount > 0
                            ? {
                                sameBatchDuplicateBaseCount: majorityCount,
                                minorityStartIdx: majorityCount,
                              }
                            : {
                                confirmedFindings: inline,
                                minorityStartIdx: 0,
                              }
                          : {}),
                      },
                    );

                    // Normalize every duplicateOf reference into a tagged target
                    // (either an original `inline` index or an earlier minority
                    // local index in the same group) so merged, fallback, and
                    // minority-only passes share one resolution path.
                    type NormalizedDuplicateTarget =
                      | {
                          readonly kind: "inline";
                          readonly origInlineIdx: number;
                        }
                      | {
                          readonly kind: "minority";
                          readonly groupLocalIdx: number;
                        };
                    const normalizedDuplicateOfByLocalIdx = new Map<
                      number,
                      NormalizedDuplicateTarget
                    >();
                    if (hasMinorityInGroup) {
                      for (const [localIdx, dup] of v.duplicateOfByIdx) {
                        if (localIdx < majorityCount) continue;
                        if (majorityCount > 0) {
                          if (dup < majorityCount) {
                            const origInlineIdx = majorityFindingIndices[dup];
                            if (origInlineIdx !== undefined) {
                              normalizedDuplicateOfByLocalIdx.set(localIdx, {
                                kind: "inline",
                                origInlineIdx,
                              });
                            }
                          } else if (dup < localIdx) {
                            normalizedDuplicateOfByLocalIdx.set(localIdx, {
                              kind: "minority",
                              groupLocalIdx: dup,
                            });
                          }
                        } else {
                          normalizedDuplicateOfByLocalIdx.set(localIdx, {
                            kind: "inline",
                            origInlineIdx: dup,
                          });
                        }
                      }
                    }

                    const failedVerifiers: string[] = [];
                    const recordFailedVerifier = (
                      t: EnsembleVerifierTarget,
                    ): void => {
                      const label = `verify:${t.model ?? t.harness.name}`;
                      if (!failedVerifiers.includes(label)) {
                        failedVerifiers.push(label);
                      }
                    };

                    if (v.status !== "failed" && v.status !== "invalid") {
                      resolveGroupSlots(v);
                      return {
                        target,
                        majorityFindingIndices,
                        minorityFindingIndices,
                        concernIndices,
                        normalizedDuplicateOfByLocalIdx,
                        v,
                        failedVerifiers,
                      };
                    }
                    if (req.signal?.aborted) {
                      recordFailedVerifier(target);
                      resolveGroupSlots(v);
                      return {
                        target,
                        majorityFindingIndices,
                        minorityFindingIndices,
                        concernIndices,
                        normalizedDuplicateOfByLocalIdx,
                        v,
                        failedVerifiers,
                      };
                    }

                    // Collect findings and concerns that did not receive a verdict on
                    // the failed/invalid pass and attempt bounded 1-hop fallback to
                    // another ensemble leg (preferring non-author legs and bypassing
                    // any explicit verifier short-circuit).
                    type FallbackGroup = {
                      readonly target: EnsembleVerifierTarget;
                      readonly localMajorityIndices: number[];
                      readonly localMinorityIndices: number[];
                      readonly localConcernIndices: number[];
                    };
                    const fallbackGroups = new Map<string, FallbackGroup>();
                    const ensureFallbackGroup = (
                      fbTarget: EnsembleVerifierTarget,
                    ): FallbackGroup => {
                      let group = fallbackGroups.get(fbTarget.key);
                      if (!group) {
                        group = {
                          target: fbTarget,
                          localMajorityIndices: [],
                          localMinorityIndices: [],
                          localConcernIndices: [],
                        };
                        fallbackGroups.set(fbTarget.key, group);
                      }
                      return group;
                    };

                    let unrecoveredWithoutFallback = 0;
                    majorityFindingIndices.forEach((origIdx, localIdx) => {
                      if (
                        v.confirmedIds.has(localIdx) ||
                        v.rejectedIds.has(localIdx)
                      ) {
                        return;
                      }
                      const f = inline[origIdx];
                      if (!f) return;
                      const fbTarget = pickNonAuthorVerifier(
                        findingAuthorVoters(f),
                        true,
                        {
                          bypassExplicitVerifier: true,
                          excludeTarget: target,
                        },
                      );
                      if (!fbTarget) {
                        unrecoveredWithoutFallback += 1;
                        return;
                      }
                      ensureFallbackGroup(fbTarget).localMajorityIndices.push(
                        localIdx,
                      );
                    });
                    minorityFindingIndices.forEach((uncertainIdx, mIdx) => {
                      const localIdx = majorityCount + mIdx;
                      if (
                        v.confirmedIds.has(localIdx) ||
                        v.rejectedIds.has(localIdx)
                      ) {
                        return;
                      }
                      const f = uncertain[uncertainIdx];
                      if (!f) return;
                      const fbTarget = pickNonAuthorVerifier(
                        findingAuthorVoters(f),
                        false,
                        {
                          bypassExplicitVerifier: isExcludedTarget(
                            defaultVerifier,
                            target,
                          ),
                          excludeTarget: target,
                        },
                      );
                      if (!fbTarget) {
                        unrecoveredWithoutFallback += 1;
                        return;
                      }
                      ensureFallbackGroup(fbTarget).localMinorityIndices.push(
                        localIdx,
                      );
                    });
                    concernIndices.forEach((origIdx, localIdx) => {
                      if (
                        v.confirmedConcernIds.has(localIdx) ||
                        v.rejectedConcernIds.has(localIdx)
                      ) {
                        return;
                      }
                      const c = review.concerns[origIdx];
                      if (!c) return;
                      const concernAuthors = c.model
                        ? [normalizeModelId(c.model)]
                        : [];
                      const fbTarget = pickNonAuthorVerifier(
                        concernAuthors,
                        true,
                        {
                          bypassExplicitVerifier: true,
                          excludeTarget: target,
                        },
                      );
                      if (!fbTarget) {
                        unrecoveredWithoutFallback += 1;
                        return;
                      }
                      ensureFallbackGroup(fbTarget).localConcernIndices.push(
                        localIdx,
                      );
                    });

                    if (fallbackGroups.size === 0) {
                      recordFailedVerifier(target);
                      resolveGroupSlots(v);
                      return {
                        target,
                        majorityFindingIndices,
                        minorityFindingIndices,
                        concernIndices,
                        normalizedDuplicateOfByLocalIdx,
                        v,
                        failedVerifiers,
                      };
                    }

                    logger.warn(
                      "Verification failed; falling back to panel verifier",
                      {
                        failedVerifier: target.model ?? target.harness.name,
                        status: v.status,
                        fallbackTargets: [...fallbackGroups.values()].map(
                          (g) => g.target.model ?? g.target.harness.name,
                        ),
                      },
                    );

                    const mergedKeptByIdx = new Map(v.keptByIdx);
                    const mergedConfirmedIds = new Set(v.confirmedIds);
                    const mergedRejectedIds = new Set(v.rejectedIds);
                    const mergedVerifyModelByIdx = new Map(v.verifyModelByIdx);
                    const mergedDuplicateOfByIdx = new Map(v.duplicateOfByIdx);
                    const mergedKeptConcernsByIdx = new Map(
                      v.keptConcernsByIdx,
                    );
                    const mergedConfirmedConcernIds = new Set(
                      v.confirmedConcernIds,
                    );
                    const mergedRejectedConcernIds = new Set(
                      v.rejectedConcernIds,
                    );
                    const hadPrimaryVerdict =
                      v.confirmedIds.size > 0 ||
                      v.rejectedIds.size > 0 ||
                      v.confirmedConcernIds.size > 0 ||
                      v.rejectedConcernIds.size > 0;
                    const mergedVerifyModels = hadPrimaryVerdict
                      ? [...v.verifyModels]
                      : [];
                    let mergedCalibratedConcerns = v.calibratedConcerns;
                    let effectiveStatus: ReviewDiagnostics["verify"] =
                      unrecoveredWithoutFallback > 0 ? v.status : "passed";
                    let effectiveVerifyModel = hadPrimaryVerdict
                      ? v.verifyModel
                      : undefined;
                    let effectiveVerifyHarness = v.verifyHarness;

                    const fbResults = await Promise.all(
                      [...fallbackGroups.values()].map(
                        async ({
                          target: fbTarget,
                          localMajorityIndices,
                          localMinorityIndices,
                          localConcernIndices,
                        }) => {
                          const fbMajorityFindings = localMajorityIndices
                            .map((localIdx) => {
                              const origIdx = majorityFindingIndices[localIdx];
                              return origIdx !== undefined
                                ? inline[origIdx]
                                : undefined;
                            })
                            .filter((f): f is Finding => f !== undefined);
                          const fbMinorityFindings = localMinorityIndices
                            .map((localIdx) => {
                              const uIdx =
                                minorityFindingIndices[
                                  localIdx - majorityCount
                                ];
                              return uIdx !== undefined
                                ? uncertain[uIdx]
                                : undefined;
                            })
                            .filter((f): f is Finding => f !== undefined);
                          const fbFindings = [
                            ...fbMajorityFindings,
                            ...fbMinorityFindings,
                          ];
                          const fbConcerns = localConcernIndices
                            .map((localIdx) => {
                              const origIdx = concernIndices[localIdx];
                              return origIdx !== undefined
                                ? review.concerns[origIdx]
                                : undefined;
                            })
                            .filter((c): c is Concern => c !== undefined);
                          const fbMajCount = localMajorityIndices.length;
                          const fbHasMin = localMinorityIndices.length > 0;
                          const fbHasMaj =
                            fbMajCount > 0 || localConcernIndices.length > 0;
                          const fbPrefix =
                            !fbHasMaj && fbHasMin
                              ? "minority-fallback"
                              : fbHasMaj && fbHasMin
                                ? "combined-fallback"
                                : "majority-fallback";
                          const fbExcludedFallbacks =
                            collectExcludedFallbackModels(
                              fbFindings,
                              fbConcerns,
                              fbTarget.model,
                            );
                          const fbV = await verifyInline(
                            req,
                            cacheKeyPrefix,
                            files,
                            fbFindings,
                            fbConcerns,
                            harnessCwd,
                            hasCheckout,
                            {
                              ...effectiveVerifyOpts,
                              harness: fbTarget.harness,
                              harnessEnv: fbTarget.harnessEnv,
                              model: fbTarget.model,
                              reasoning: fbTarget.reasoning,
                              maxTurns: fbTarget.maxTurns,
                              cacheRetention: fbTarget.cacheRetention,
                              ...(fbExcludedFallbacks
                                ? {
                                    excludedFallbackModels: fbExcludedFallbacks,
                                  }
                                : {}),
                              cacheSuffix: `${fbPrefix}/${fbTarget.harness.name}/${target.key}`,
                              ...(fbHasMin
                                ? fbMajCount > 0
                                  ? {
                                      sameBatchDuplicateBaseCount: fbMajCount,
                                      minorityStartIdx: fbMajCount,
                                    }
                                  : {
                                      confirmedFindings: inline,
                                      minorityStartIdx: 0,
                                    }
                                : {}),
                            },
                          );
                          return {
                            fbTarget,
                            localMajorityIndices,
                            localMinorityIndices,
                            localConcernIndices,
                            fbV,
                          };
                        },
                      ),
                    );

                    for (const {
                      fbTarget,
                      localMajorityIndices,
                      localMinorityIndices,
                      localConcernIndices,
                      fbV,
                    } of fbResults) {
                      for (const m of fbV.verifyModels) {
                        if (!mergedVerifyModels.includes(m)) {
                          mergedVerifyModels.push(m);
                        }
                      }
                      mergedCalibratedConcerns =
                        mergedCalibratedConcerns || fbV.calibratedConcerns;
                      if (fbV.status === "passed") {
                        effectiveVerifyModel =
                          fbV.verifyModel ?? effectiveVerifyModel;
                        effectiveVerifyHarness = fbV.verifyHarness;
                      } else {
                        effectiveStatus = mergeVerifyStatus(
                          effectiveStatus === "passed"
                            ? v.status
                            : effectiveStatus,
                          fbV.status,
                        );
                        recordFailedVerifier(target);
                        recordFailedVerifier(fbTarget);
                      }
                      const fbMajCount = localMajorityIndices.length;
                      localMajorityIndices.forEach(
                        (origLocalIdx, fbLocalIdx) => {
                          const fbVerdictModel =
                            fbV.verifyModelByIdx.get(fbLocalIdx) ??
                            fbV.verifyModel;
                          if (fbV.confirmedIds.has(fbLocalIdx)) {
                            mergedConfirmedIds.add(origLocalIdx);
                            if (fbVerdictModel) {
                              mergedVerifyModelByIdx.set(
                                origLocalIdx,
                                fbVerdictModel,
                              );
                            }
                            const kept = fbV.keptByIdx.get(fbLocalIdx);
                            if (kept) mergedKeptByIdx.set(origLocalIdx, kept);
                          } else if (fbV.rejectedIds.has(fbLocalIdx)) {
                            mergedRejectedIds.add(origLocalIdx);
                            if (fbVerdictModel) {
                              mergedVerifyModelByIdx.set(
                                origLocalIdx,
                                fbVerdictModel,
                              );
                            }
                            mergedKeptByIdx.delete(origLocalIdx);
                          }
                        },
                      );
                      localMinorityIndices.forEach((origLocalIdx, mIdx) => {
                        const fbLocalIdx = fbMajCount + mIdx;
                        const fbVerdictModel =
                          fbV.verifyModelByIdx.get(fbLocalIdx) ??
                          fbV.verifyModel;
                        if (fbV.confirmedIds.has(fbLocalIdx)) {
                          mergedConfirmedIds.add(origLocalIdx);
                          if (fbVerdictModel) {
                            mergedVerifyModelByIdx.set(
                              origLocalIdx,
                              fbVerdictModel,
                            );
                          }
                          const kept = fbV.keptByIdx.get(fbLocalIdx);
                          if (kept) mergedKeptByIdx.set(origLocalIdx, kept);
                          const dup = fbV.duplicateOfByIdx.get(fbLocalIdx);
                          if (dup !== undefined) {
                            mergedDuplicateOfByIdx.set(origLocalIdx, dup);
                            if (fbMajCount > 0) {
                              if (dup < fbMajCount) {
                                const origMajLocal = localMajorityIndices[dup];
                                const origInlineIdx =
                                  origMajLocal !== undefined
                                    ? majorityFindingIndices[origMajLocal]
                                    : undefined;
                                if (origInlineIdx !== undefined) {
                                  normalizedDuplicateOfByLocalIdx.set(
                                    origLocalIdx,
                                    { kind: "inline", origInlineIdx },
                                  );
                                }
                              } else if (dup < fbLocalIdx) {
                                const origMinLocal =
                                  localMinorityIndices[dup - fbMajCount];
                                if (
                                  origMinLocal !== undefined &&
                                  origMinLocal < origLocalIdx
                                ) {
                                  normalizedDuplicateOfByLocalIdx.set(
                                    origLocalIdx,
                                    {
                                      kind: "minority",
                                      groupLocalIdx: origMinLocal,
                                    },
                                  );
                                }
                              }
                            } else {
                              normalizedDuplicateOfByLocalIdx.set(
                                origLocalIdx,
                                {
                                  kind: "inline",
                                  origInlineIdx: dup,
                                },
                              );
                            }
                          }
                        } else if (fbV.rejectedIds.has(fbLocalIdx)) {
                          mergedRejectedIds.add(origLocalIdx);
                          if (fbVerdictModel) {
                            mergedVerifyModelByIdx.set(
                              origLocalIdx,
                              fbVerdictModel,
                            );
                          }
                          mergedKeptByIdx.delete(origLocalIdx);
                        }
                      });
                      localConcernIndices.forEach(
                        (origLocalIdx, fbLocalIdx) => {
                          if (fbV.confirmedConcernIds.has(fbLocalIdx)) {
                            mergedConfirmedConcernIds.add(origLocalIdx);
                            const kept = fbV.keptConcernsByIdx.get(fbLocalIdx);
                            if (kept)
                              mergedKeptConcernsByIdx.set(origLocalIdx, kept);
                          } else if (fbV.rejectedConcernIds.has(fbLocalIdx)) {
                            mergedRejectedConcernIds.add(origLocalIdx);
                            mergedKeptConcernsByIdx.delete(origLocalIdx);
                          }
                        },
                      );
                    }

                    if (effectiveStatus !== "passed") {
                      recordFailedVerifier(target);
                      if (mergedVerifyModels.length === 0) {
                        for (const m of v.verifyModels) {
                          if (!mergedVerifyModels.includes(m)) {
                            mergedVerifyModels.push(m);
                          }
                        }
                      }
                    }

                    const mergedKept: Finding[] = [];
                    for (let i = 0; i < batchFindings.length; i++) {
                      const f = mergedKeptByIdx.get(i);
                      if (f) mergedKept.push(f);
                    }
                    const mergedKeptConcerns: Concern[] = [];
                    for (let j = 0; j < concernIndices.length; j++) {
                      const c = mergedKeptConcernsByIdx.get(j);
                      if (c) mergedKeptConcerns.push(c);
                    }

                    const finalMergedV = {
                      ...v,
                      kept: mergedKept,
                      keptByIdx: mergedKeptByIdx,
                      confirmedIds: mergedConfirmedIds,
                      rejectedIds: mergedRejectedIds,
                      duplicateOfByIdx: mergedDuplicateOfByIdx,
                      keptConcerns: mergedKeptConcerns,
                      keptConcernsByIdx: mergedKeptConcernsByIdx,
                      confirmedConcernIds: mergedConfirmedConcernIds,
                      rejectedConcernIds: mergedRejectedConcernIds,
                      calibratedConcerns: mergedCalibratedConcerns,
                      status: effectiveStatus,
                      verifyModel: effectiveVerifyModel ?? v.verifyModel,
                      verifyModels: mergedVerifyModels,
                      verifyModelByIdx: mergedVerifyModelByIdx,
                      verifyHarness: effectiveVerifyHarness,
                    };
                    resolveGroupSlots(finalMergedV);

                    return {
                      target,
                      majorityFindingIndices,
                      minorityFindingIndices,
                      concernIndices,
                      normalizedDuplicateOfByLocalIdx,
                      v: finalMergedV,
                      failedVerifiers,
                    };
                  } finally {
                    resolveGroupSlots(undefined);
                  }
                },
              ),
            )
          : undefined;
    } finally {
      settleAllVerifyGroupSlotsUnusable();
    }

    const verifyDegradedLegs: string[] = [];
    const confirmedInlineIndices = new Map<number, number>();
    if (verifyOutcomes) {
      for (const { target, v, failedVerifiers } of verifyOutcomes) {
        verify = mergeVerifyStatus(verify, v.status);
        recordVerifyAttribution(
          v.verifyModels.length > 0
            ? v.verifyModels
            : v.verifyModel
              ? [v.verifyModel]
              : [],
          v.verifyHarness,
        );
        for (const label of failedVerifiers) {
          if (!verifyDegradedLegs.includes(label)) {
            verifyDegradedLegs.push(label);
          }
        }
        if (
          failedVerifiers.length === 0 &&
          (v.status === "failed" || v.status === "invalid")
        ) {
          const label = `verify:${target.model ?? target.harness.name}`;
          if (!verifyDegradedLegs.includes(label)) {
            verifyDegradedLegs.push(label);
          }
        }
      }
    }

    const hasPreVerifiedMajority =
      preVerifiedMajorityKept.size > 0 || preVerifiedMajorityRejected.size > 0;
    const hasPreVerifiedMinority =
      preVerifiedMinorityKept.size > 0 || preVerifiedMinorityRejected.size > 0;

    if ((verifyOutcomes || hasPreVerifiedMajority) && hasVerifiableMajority) {
      const keptFindingsByIdx = new Map<number, Finding>();
      for (const idx of passthroughMajorityFindingIndices) {
        const f = inline[idx];
        if (f) keptFindingsByIdx.set(idx, f);
      }
      for (const [idx, f] of preVerifiedMajorityKept) {
        keptFindingsByIdx.set(idx, f);
      }
      const keptConcernsByIdx = new Map<number, Concern>();
      for (const idx of passthroughConcernIndices) {
        const c = review.concerns[idx];
        if (c) keptConcernsByIdx.set(idx, c);
      }
      let anyCalibratedConcerns = false;

      for (const {
        majorityFindingIndices,
        concernIndices,
        v,
      } of verifyOutcomes ?? []) {
        anyCalibratedConcerns = anyCalibratedConcerns || v.calibratedConcerns;
        majorityFindingIndices.forEach((origIdx, localIdx) => {
          const kept = v.keptByIdx.get(localIdx);
          if (kept) keptFindingsByIdx.set(origIdx, kept);
        });
        concernIndices.forEach((origIdx, localIdx) => {
          const kept = v.keptConcernsByIdx.get(localIdx);
          if (kept) keptConcernsByIdx.set(origIdx, kept);
        });
      }

      const keptInline: Finding[] = [];
      for (let i = 0; i < inline.length; i++) {
        const f = keptFindingsByIdx.get(i);
        if (f && keep.has(f.severity)) {
          confirmedInlineIndices.set(i, keptInline.length);
          keptInline.push(f);
        }
      }
      const keptConcerns: Concern[] = [];
      for (let j = 0; j < review.concerns.length; j++) {
        const c = keptConcernsByIdx.get(j);
        if (c) keptConcerns.push(c);
      }

      verifyDropped =
        inline.length -
        keptFindingsByIdx.size +
        (review.concerns.length - keptConcerns.length);
      // Re-apply the noise profile in case the verifier calibrated a finding
      // or concern down below this reviewer's minimum severity (e.g. warning -> nit under chill).
      counts.profileDropped += keptFindingsByIdx.size - keptInline.length;
      inline = keptInline;
      const afterProfileConcerns = keptConcerns.filter((c) =>
        keep.has(c.severity),
      );
      counts.profileDropped +=
        keptConcerns.length - afterProfileConcerns.length;
      if (
        afterProfileConcerns.length !== review.concerns.length ||
        anyCalibratedConcerns
      ) {
        review = { ...review, concerns: afterProfileConcerns };
      }
    } else if (verifyOutcomes || hasPreVerifiedMinority) {
      // No majority items were verified (e.g. only passthrough nits existed
      // alongside minority candidates); map surviving inline indices 1:1.
      inline.forEach((_, i) => {
        confirmedInlineIndices.set(i, i);
      });
    }

    // Verified high-severity minority promotion: promote on an explicit
    // positive verdict (`real: true` from a valid verification pass), drop
    // explicitly refuted findings (`real: false`), and when verification fails
    // after retry + fallback, surface unverified single-model blockers inline
    // with an explicit unverified badge at non-blocking warning severity so a
    // blocker is never silently hidden behind a clean check.
    let totalMinorityDeduped = 0;
    let totalUnverifiedBlockersSurfaced = 0;
    const minorityGroupOutcomes = verifyOutcomes?.filter(
      (o) => o.minorityFindingIndices.length > 0,
    );
    if (
      (minorityGroupOutcomes && minorityGroupOutcomes.length > 0) ||
      hasPreVerifiedMinority
    ) {
      const promoted: Finding[] = [];
      const mergedInline = [...inline];
      const removedFromUncertain = new Set<number>();

      const mergePromotedIntoExisting = (
        existing: Finding,
        candidate: Finding,
      ): Finding => {
        const mergedConsensus = mergeConsensus([existing, candidate]);
        const upgradeSeverity =
          severityRank(candidate.severity) < severityRank(existing.severity);
        const adoptSuggestion =
          existing.suggestion === undefined &&
          candidate.suggestion !== undefined &&
          candidate.path === existing.path &&
          candidate.line === existing.line &&
          (existing.startLine === undefined ||
            candidate.startLine === existing.startLine);
        return {
          ...existing,
          ...(upgradeSeverity ? { severity: candidate.severity } : {}),
          ...(!existing.title && candidate.title
            ? { title: candidate.title }
            : {}),
          ...(upgradeSeverity
            ? { verifiedBy: candidate.verifiedBy ?? existing.verifiedBy }
            : !existing.verifiedBy && candidate.verifiedBy
              ? { verifiedBy: candidate.verifiedBy }
              : {}),
          ...(!existing.proof && candidate.proof
            ? { proof: candidate.proof }
            : {}),
          ...(adoptSuggestion
            ? {
                suggestion: candidate.suggestion,
                ...(candidate.startLine !== undefined
                  ? { startLine: candidate.startLine }
                  : {}),
              }
            : {}),
          ...(mergedConsensus ? { consensus: mergedConsensus } : {}),
        };
      };

      for (const [
        uncertainIdx,
        { finding: calibrated, verifyModel },
      ] of preVerifiedMinorityKept) {
        if (!keep.has(calibrated.severity)) {
          removedFromUncertain.add(uncertainIdx);
          counts.profileDropped++;
          continue;
        }
        if (
          calibrated.severity !== "blocker" &&
          calibrated.severity !== "warning"
        ) {
          uncertain[uncertainIdx] = calibrated;
          continue;
        }
        removedFromUncertain.add(uncertainIdx);
        const baseConsensus = calibrated.consensus ?? {
          agreedModels: [],
          panelModels: [],
          agreement: 0,
        };
        const verifiedBy = calibrated.verifiedBy ?? verifyModel;
        const candidate: Finding = {
          ...calibrated,
          ...(verifiedBy ? { verifiedBy } : {}),
          consensus: {
            ...baseConsensus,
            verifiedMinority: true,
          },
        };
        const inlineMatchIdx = mergedInline.findIndex((existing) =>
          isStrictDuplicateFinding(existing, candidate, DEDUPE_TIGHT_PROXIMITY),
        );
        if (inlineMatchIdx >= 0) {
          const existing = mergedInline[inlineMatchIdx];
          if (existing) {
            mergedInline[inlineMatchIdx] = mergePromotedIntoExisting(
              existing,
              candidate,
            );
          }
          totalMinorityDeduped++;
          continue;
        }
        const promotedMatchIdx = promoted.findIndex((existing) =>
          isStrictDuplicateFinding(existing, candidate, DEDUPE_TIGHT_PROXIMITY),
        );
        if (promotedMatchIdx >= 0) {
          const existing = promoted[promotedMatchIdx];
          if (existing) {
            promoted[promotedMatchIdx] = mergePromotedIntoExisting(
              existing,
              candidate,
            );
          }
          totalMinorityDeduped++;
          continue;
        }
        promoted.push(candidate);
      }
      for (const uncertainIdx of preVerifiedMinorityRejected) {
        removedFromUncertain.add(uncertainIdx);
        verifyDropped++;
      }

      for (const {
        majorityFindingIndices,
        minorityFindingIndices,
        normalizedDuplicateOfByLocalIdx,
        v: mv,
      } of minorityGroupOutcomes ?? []) {
        const majorityCount = majorityFindingIndices.length;
        const resolvedMinorityTargets = new Map<
          number,
          { readonly list: "inline" | "promoted"; readonly idx: number }
        >();

        minorityFindingIndices.forEach((uncertainIdx, mIdx) => {
          const localIdx = majorityCount + mIdx;
          if (mv.confirmedIds.has(localIdx)) {
            const calibrated = mv.keptByIdx.get(localIdx);
            if (!calibrated) return;
            const dupTarget = normalizedDuplicateOfByLocalIdx.get(localIdx);
            if (dupTarget?.kind === "inline") {
              const confirmedIdx = confirmedInlineIndices.get(
                dupTarget.origInlineIdx,
              );
              if (confirmedIdx !== undefined) {
                const existing = mergedInline[confirmedIdx];
                if (existing) {
                  mergedInline[confirmedIdx] = mergePromotedIntoExisting(
                    existing,
                    calibrated,
                  );
                  resolvedMinorityTargets.set(localIdx, {
                    list: "inline",
                    idx: confirmedIdx,
                  });
                  removedFromUncertain.add(uncertainIdx);
                  totalMinorityDeduped++;
                  return;
                }
              }
            } else if (dupTarget?.kind === "minority") {
              const earlier = resolvedMinorityTargets.get(
                dupTarget.groupLocalIdx,
              );
              if (earlier) {
                const targetArr =
                  earlier.list === "inline" ? mergedInline : promoted;
                const existing = targetArr[earlier.idx];
                if (existing) {
                  targetArr[earlier.idx] = mergePromotedIntoExisting(
                    existing,
                    calibrated,
                  );
                  resolvedMinorityTargets.set(localIdx, earlier);
                  removedFromUncertain.add(uncertainIdx);
                  totalMinorityDeduped++;
                  return;
                }
              }
            }
            if (!keep.has(calibrated.severity)) {
              removedFromUncertain.add(uncertainIdx);
              counts.profileDropped++;
              return;
            }
            // Only promote a verified minority finding inline when its
            // calibrated severity remains blocker or warning; if downgraded
            // to nit, keep the calibrated finding in uncertain.
            if (
              calibrated.severity !== "blocker" &&
              calibrated.severity !== "warning"
            ) {
              uncertain[uncertainIdx] = calibrated;
              return;
            }
            removedFromUncertain.add(uncertainIdx);
            const baseConsensus = calibrated.consensus ?? {
              agreedModels: [],
              panelModels: [],
              agreement: 0,
            };
            const verifiedBy = calibrated.verifiedBy ?? mv.verifyModel;
            const candidate: Finding = {
              ...calibrated,
              ...(verifiedBy ? { verifiedBy } : {}),
              consensus: {
                ...baseConsensus,
                verifiedMinority: true,
              },
            };
            const inlineMatchIdx = mergedInline.findIndex((existing) =>
              isStrictDuplicateFinding(
                existing,
                candidate,
                DEDUPE_TIGHT_PROXIMITY,
              ),
            );
            if (inlineMatchIdx >= 0) {
              const existing = mergedInline[inlineMatchIdx];
              if (existing) {
                mergedInline[inlineMatchIdx] = mergePromotedIntoExisting(
                  existing,
                  candidate,
                );
              }
              resolvedMinorityTargets.set(localIdx, {
                list: "inline",
                idx: inlineMatchIdx,
              });
              totalMinorityDeduped++;
              return;
            }
            const promotedMatchIdx = promoted.findIndex((existing) =>
              isStrictDuplicateFinding(
                existing,
                candidate,
                DEDUPE_TIGHT_PROXIMITY,
              ),
            );
            if (promotedMatchIdx >= 0) {
              const existing = promoted[promotedMatchIdx];
              if (existing) {
                promoted[promotedMatchIdx] = mergePromotedIntoExisting(
                  existing,
                  candidate,
                );
              }
              resolvedMinorityTargets.set(localIdx, {
                list: "promoted",
                idx: promotedMatchIdx,
              });
              totalMinorityDeduped++;
              return;
            }
            resolvedMinorityTargets.set(localIdx, {
              list: "promoted",
              idx: promoted.length,
            });
            promoted.push(candidate);
          } else if (mv.rejectedIds.has(localIdx)) {
            removedFromUncertain.add(uncertainIdx);
            verifyDropped++;
          } else if (mv.status === "failed" || mv.status === "invalid") {
            // Verifier fail-safe: never silently hide an unverified single-model
            // blocker in the collapsed drawer. Surface it inline with an explicit
            // unverified marker at non-blocking warning severity so it stays
            // visible in COMMENT posture without escalating to REQUEST_CHANGES.
            const orig = uncertain[uncertainIdx];
            if (
              !orig ||
              orig.severity !== "blocker" ||
              !keep.has(orig.severity)
            ) {
              return;
            }
            const unverifiedTitle = orig.title
              ? `[Unverified blocker] ${orig.title}`
              : "[Unverified blocker]";
            const unverifiedNotice = `> **Unverified single-model blocker:** independent verification ${mv.status === "invalid" ? "returned invalid output" : "failed"}; surfaced inline without requesting changes so this potential blocker is not hidden.`;
            const unverifiedConsensus = orig.consensus
              ? {
                  agreedModels: orig.consensus.agreedModels,
                  panelModels: orig.consensus.panelModels,
                  agreement: orig.consensus.agreement,
                }
              : undefined;
            const surfaced: Finding = {
              ...orig,
              severity: "warning",
              title: unverifiedTitle,
              body: `${unverifiedNotice}\n\n${orig.body}`,
              ...(unverifiedConsensus
                ? { consensus: unverifiedConsensus }
                : {}),
            };
            const alreadyInline =
              mergedInline.some((existing) =>
                isStrictDuplicateFinding(
                  existing,
                  orig,
                  DEDUPE_TIGHT_PROXIMITY,
                ),
              ) ||
              promoted.some((existing) =>
                isStrictDuplicateFinding(
                  existing,
                  surfaced,
                  DEDUPE_TIGHT_PROXIMITY,
                ),
              );
            removedFromUncertain.add(uncertainIdx);
            if (alreadyInline) {
              totalMinorityDeduped++;
              return;
            }
            promoted.push(surfaced);
            totalUnverifiedBlockersSurfaced++;
          }
        });
      }

      if (
        promoted.length > 0 ||
        totalMinorityDeduped > 0 ||
        removedFromUncertain.size > 0
      ) {
        inline = [...mergedInline, ...promoted];
        uncertain = uncertain.filter((_, i) => !removedFromUncertain.has(i));
        logger.info("Minority verification complete", {
          candidates: minorityCandidateCount,
          promoted: promoted.length,
          unverifiedBlockersSurfaced: totalUnverifiedBlockersSurfaced,
          deduped: totalMinorityDeduped,
          removedFromUncertain: removedFromUncertain.size,
        });
      }
    }

    if (ensembleSummaryCandidates.length > 0) {
      const selectedSummary = selectEnsembleSummary(
        ensembleSummaryCandidates,
        inline,
        review.concerns,
      );
      if (selectedSummary !== review.summary) {
        review = { ...review, summary: selectedSummary };
      }
    }

    if (dropped.length > 0) {
      logger.warn("Some findings could not anchor to the diff", {
        dropped: dropped.length,
      });
    }

    const durationMs = Math.max(0, Date.now() - runStartMs);
    const hasUsage =
      usageTotals.inputTokens > 0 ||
      usageTotals.outputTokens > 0 ||
      usageTotals.cacheReadTokens > 0 ||
      usageTotals.cacheWriteTokens > 0 ||
      usageCostUsd !== undefined;
    const resolvedSingleModel = !ensembleLegs
      ? (singleResolvedModel ?? req.model)
      : undefined;

    const combinedDegradedLegs = [
      ...failedLegs,
      ...verifyDegradedLegs.filter((leg) => !failedLegs.includes(leg)),
    ];

    const truncatedIncompletePaths =
      truncatedLegs.length > 0
        ? [...activeFocus].filter((p) => !patchCoveredByAllLegs.has(p))
        : [];
    const baseDiagnostics: ReviewDiagnostics = {
      mode: counts.mode,
      verify,
      incremental,
      ...(pull.filesTruncated ? { filesTruncated: true } : {}),
      malformedDropped: {
        findings: counts.malformedFindings,
        concerns: counts.malformedConcerns,
      },
      outOfScopeDropped: counts.outOfScope,
      profileDropped: counts.profileDropped,
      verifyDropped,
      dismissedDropped: preVerifyDismissed,
      ...(typeCheck.status === "ran" ? { typeCheck: "ran" as const } : {}),
      crossReviewerDropped: 0,
      ...(totalMinorityDeduped > 0
        ? { minorityDeduped: totalMinorityDeduped }
        : {}),
      offDiff: dropped.length,
      cappedDropped: preVerifyCappedWarnings.length,
      salvagedFindings: counts.salvagedFindings,
      degradedLegs: combinedDegradedLegs,
      ...(fallbackLegs.length > 0 ? { fallbackLegs } : {}),
      ...(isSharded ? { shardCount: reviewShards.length } : {}),
      ...(patchIdSkippedCount > 0
        ? { patchIdSkipped: patchIdSkippedCount }
        : {}),
      ...(patchIdShadowWouldSkip > 0 ? { patchIdShadowWouldSkip } : {}),
      ...(uncoveredPaths.length > 0
        ? { uncoveredFiles: uncoveredPaths.length }
        : {}),
      ...(truncatedLegs.length > 0 ? { truncatedLegs } : {}),
      ...(truncatedIncompletePaths.length > 0
        ? { truncatedFiles: truncatedIncompletePaths.length }
        : {}),
      ...(failedShardCount > 0 ? { failedShards: failedShardCount } : {}),
      durationMs,
      harness: req.harness.name,
      ...(resolvedSingleModel ? { model: resolvedSingleModel } : {}),
      ...(ensemblePanelVoterIds && ensemblePanelVoterIds.length > 0
        ? { panelModels: ensemblePanelVoterIds }
        : {}),
      ...(verify !== "skipped" && actualVerifyModels[0]
        ? { verifyModel: actualVerifyModels[0] }
        : {}),
      ...(verify !== "skipped" && actualVerifyModels.length > 0
        ? { verifyModels: actualVerifyModels }
        : {}),
      ...(verify !== "skipped" && actualVerifyHarnesses[0]
        ? { verifyHarness: actualVerifyHarnesses[0] }
        : {}),
      ...(verify !== "skipped" && actualVerifyHarnesses.length > 0
        ? { verifyHarnesses: actualVerifyHarnesses }
        : {}),
      ...(hasUsage
        ? {
            usage: {
              ...usageTotals,
              ...(usageCostUsd !== undefined ? { costUsd: usageCostUsd } : {}),
            },
          }
        : {}),
    };
    const truncatedCheckpointDecision = resolveTruncatedCheckpointDecision({
      diagnostics: baseDiagnostics,
      priorTruncatedStreak,
      ...(input.scopeFiltered ? { scopeFiltered: true } : {}),
    });
    const diagnostics: ReviewDiagnostics =
      truncatedCheckpointDecision.advanceCheckpoint
        ? { ...baseDiagnostics, truncatedCheckpointAdvanced: true }
        : baseDiagnostics;

    const blastRadius = !review.diagram
      ? buildBlastRadiusDiagram({
          files: scopedFiles,
          findings: inline,
          changedExports: repoChangedExports,
          callSites: repoCallSites,
          hotspots: rawHotspots.length > 0 ? rawHotspots : undefined,
        })
      : undefined;

    const patchStateIncremental =
      usedPartialPatches && patchIdSkippedCount > 0 ? "delta" : incremental;
    const shouldBuildNextPatchState =
      !input.scopeFiltered &&
      patchIdSkipMode !== "off" &&
      !isDegraded(diagnostics) &&
      truncatedLegs.length === 0 &&
      uncoveredPaths.length === 0 &&
      !pull.filesTruncated;
    const shouldBuildNextPartialPatchState =
      !input.scopeFiltered &&
      patchIdSkipMode !== "off" &&
      isBoundedRecoverableDegraded(diagnostics) &&
      !truncatedCheckpointDecision.advanceCheckpoint &&
      patchCoveredByAllLegs.size > 0 &&
      !pull.filesTruncated;
    if (shouldBuildNextPatchState || shouldBuildNextPartialPatchState) {
      await ensurePreLlmGitMeta();
      if (!needsPatchIdSkipEvaluation) {
        logger.debug("Deferred pre-LLM git metadata awaited for checkpoint", {
          mergeBaseDurationMs,
          fileModesDurationMs,
        });
      }
    }
    const checkpointScopedFilesWithModes =
      shouldBuildNextPatchState || shouldBuildNextPartialPatchState
        ? attachFileModes(scopedFiles)
        : scopedFiles;
    const nextPatchState = shouldBuildNextPatchState
      ? buildNextPersistedPatchState({
          incremental: patchStateIncremental,
          currentBaseSha: currentMergeBaseSha,
          scopedFiles: checkpointScopedFilesWithModes,
          coveredPaths: patchCoveredByAnyLeg,
          omittedPaths: new Set(
            [...activeFocus].filter((p) => !patchCoveredByAnyLeg.has(p)),
          ),
          priorPatches: effectivePriorPatches,
          mergeBaseDelta,
          headDelta,
          workdir: hasCheckout ? req.workdir : undefined,
          changedExports: guardChangedExports,
          callSites: repoCallSites,
          requireFileMode: true,
        })
      : undefined;

    const nextPartialPatchState = shouldBuildNextPartialPatchState
      ? buildNextPersistedPatchState({
          incremental: patchStateIncremental,
          currentBaseSha: currentMergeBaseSha,
          scopedFiles: checkpointScopedFilesWithModes,
          coveredPaths: patchCoveredByAllLegs,
          omittedPaths: new Set(
            [...activeFocus].filter((p) => !patchCoveredByAllLegs.has(p)),
          ),
          priorPatches: effectivePriorPatches,
          mergeBaseDelta,
          headDelta,
          workdir: hasCheckout ? req.workdir : undefined,
          changedExports: guardChangedExports,
          callSites: repoCallSites,
          requireFileMode: true,
        })
      : undefined;

    const produced: ProducedReview = {
      reviewerName: req.reviewerName,
      ...(input.commentScope ? { commentScope: input.commentScope } : {}),
      review,
      inline,
      uncertain,
      overflow: [],
      commentCap,
      dropped,
      diagnostics,
      headSha: pull.headSha,
      ...(priorSha ? { priorSha } : {}),
      refreshPaths: effectiveRefreshPaths,
      headPaths: pull.headPaths,
      ...(pull.filesTruncated ? { headPathsTruncated: true } : {}),
      ...(input.preservePriorUnanchored ||
      (usedPartialPatches && patchIdSkippedCount > 0)
        ? { preservePriorUnanchored: true }
        : {}),
      fileCount: activeFiles.length,
      files: scopedFiles,
      ...(repoChangedExports ? { changedExports: repoChangedExports } : {}),
      ...(repoCallSites ? { callSites: repoCallSites } : {}),
      ...(rawHotspots.length > 0 ? { hotspots: rawHotspots } : {}),
      ...(blastRadius ? { blastRadius } : {}),
      ...(checkoutValid ? { workdir: req.workdir } : {}),
      ...(prefetchedResolved !== undefined
        ? { resolvedThreads: prefetchedResolved }
        : {}),
      ...(preVerifyDismissedFindings.length > 0
        ? { dismissedFindings: preVerifyDismissedFindings }
        : {}),
      ...(preVerifyReconciliationFindings.length > 0
        ? { preVerifyCappedFindings: preVerifyReconciliationFindings }
        : {}),
      ...(nextPatchState ? { patchState: nextPatchState } : {}),
      ...(nextPartialPatchState
        ? { partialPatchState: nextPartialPatchState }
        : {}),
      ...(truncatedCheckpointDecision.nextTruncatedStreak > 0
        ? { truncatedStreak: truncatedCheckpointDecision.nextTruncatedStreak }
        : {}),
      ...(truncatedCheckpointDecision.advanceCheckpoint
        ? { advanceDegradedCheckpoint: true }
        : {}),
      ...(input.scopeFiltered ? { preserveScopedCheckpoint: true } : {}),
    };

    logger.info("Review produced", {
      reviewer: req.reviewerName ?? "default",
      inline: inline.length,
      uncertain: uncertain.length,
      dropped: dropped.length,
      profile,
      degradedLegs: diagnostics.degradedLegs,
      fallbackLegs: diagnostics.fallbackLegs ?? [],
      diagnostics,
    });

    return produced;
  } finally {
    if (!typeCheckSettled) {
      typeCheckAc.abort();
    }
    if (req.signal) {
      req.signal.removeEventListener("abort", onTypeCheckSignalAbort);
    }
    if (
      req.runCache?.prewarmCoordinator &&
      req.prewarmParticipantId !== undefined
    ) {
      req.runCache.prewarmCoordinator.leave(req.prewarmParticipantId);
    }
    diffLease?.release();
    if (isolatedCwd) {
      try {
        rmSync(isolatedCwd, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of isolated temp directory.
      }
    }
  }
}

/**
 * Standalone scope-cleared run: the thread sweep already ran in
 * {@link produceReview}; clear this reviewer's prior standalone summary and
 * attempt stale `REQUEST_CHANGES` dismissal. Every write is gated on live PR
 * freshness; dismissal re-runs its own fail-closed checks (threads, summaries,
 * provenance, freshness) before each write. Best-effort.
 */
async function finalizeScopeClearedStandalone(
  req: ReviewRequest,
  produced: ProducedReview,
): Promise<void> {
  const { logger } = req;
  const incomplete = Boolean(req.skipStaleReviewDismissal || req.scopeFiltered);
  try {
    const publishable = await checkPublishable(
      req.octokit,
      req.ref,
      produced.headSha,
    );
    if (!publishable.publishable) return;
    await clearScopeClearedStandaloneSummary(
      req.octokit,
      req.ref,
      {
        signal: req.signal,
        reviewerName: req.reviewerName,
        headSha: produced.headSha,
        ...(req.commentScope ? { commentScope: req.commentScope } : {}),
        ...(produced.empty?.resetBaseline ? { resetBaseline: true } : {}),
      },
      logger,
    );
  } catch (err) {
    logger.warn("Could not clear scope-cleared reviewer summary", {
      reviewer: req.reviewerName ?? "default",
      error: err instanceof Error ? err.message : String(err),
    });
    return;
  }
  if (incomplete) {
    logger.info(
      "Skipping stale REQUEST_CHANGES dismissal: reviewer-filtered or partial run",
      { reviewer: req.reviewerName ?? "default" },
    );
    return;
  }
  await dismissStaleLoupeRequestChanges(req.octokit, req.ref, logger, {
    signal: req.signal,
    runHeadSha: produced.headSha,
    hasActiveBlockers: false,
    degraded: false,
    incomplete,
    ...(req.commentScope ? { scope: req.commentScope } : {}),
    inRunClearedThreadIds: new Set(produced.empty?.clearedThreadIds ?? []),
  });
}

/**
 * End-to-end: produce a review and post it immediately. A single-reviewer run
 * (or the CLI) uses this; the multi-reviewer orchestrator calls
 * {@link produceReview} for each reviewer, deduplicates the union, then posts
 * via {@link publishReview} so the same reworded claim posts once.
 */
export async function runReview(req: ReviewRequest): Promise<ReviewResult> {
  const { logger } = req;
  const produced = await produceReview(req);
  req.signal?.throwIfAborted();

  if (produced.empty) {
    const result = reviewResultFromProduced(produced);
    if (req.dryRun) {
      logger.info("Dry run: nothing to post");
      return result;
    }
    if (produced.empty.scopeCleared && !req.deferSummary) {
      await finalizeScopeClearedStandalone(req, produced);
    } else if (
      !req.deferSummary &&
      !req.skipStaleReviewDismissal &&
      !req.scopeFiltered &&
      ((produced.empty.clearedThreadIds?.length ?? 0) > 0 ||
        produced.empty.sweptStranded)
    ) {
      await dismissStaleLoupeRequestChanges(req.octokit, req.ref, logger, {
        signal: req.signal,
        runHeadSha: produced.headSha,
        hasActiveBlockers: false,
        degraded: false,
        incomplete: false,
        ...(req.commentScope ? { scope: req.commentScope } : {}),
        inRunClearedThreadIds: new Set(produced.empty.clearedThreadIds ?? []),
      });
    }
    return result;
  }

  const result = reviewResultFromProduced(produced);
  if (req.dryRun) {
    logger.info("Dry run - not posting review", {
      profile: req.profile ?? "chill",
      inline: produced.inline.length,
      uncertain: produced.uncertain.length,
      summary: produced.review.summary,
      diagnostics: produced.diagnostics,
    });
    return result;
  }

  // The review ran for minutes; the PR can merge, close, or receive a new push
  // in that window. Re-read it right before publishing and stay silent if it is
  // no longer safe to post onto - findings anchored to a dead diff read as the
  // author ignoring a tool they never had a chance to act on (issue #39). The
  // findings stay on the result for the trace; only the GitHub writes are
  // suppressed. The check itself failing open: a lookup error proceeds to post,
  // since a stale-but-correct finding is better than a silent dropped review.
  req.signal?.throwIfAborted();
  const publishable = await checkPublishable(
    req.octokit,
    req.ref,
    produced.headSha,
  ).catch((err: unknown) => {
    if (req.failClosedPublishability) {
      logger.warn(
        "Publishability check failed (fail-closed); skipping publish",
        {
          error: err instanceof Error ? err.message : String(err),
        },
      );
      return { publishable: false, reason: "head-moved" } as const;
    }
    logger.warn("Publishability check failed; posting anyway", {
      error: err instanceof Error ? err.message : String(err),
    });
    return { publishable: true } as const;
  });
  req.signal?.throwIfAborted();
  if (!publishable.publishable) {
    logger.warn("Skipping publish - PR no longer safe to post onto", {
      reviewer: req.reviewerName ?? "default",
      reason: publishable.reason,
      inline: produced.inline.length,
      dropped: produced.dropped.length,
    });
    return { ...result, skipped: { reason: publishable.reason } };
  }

  const published = await publishReviewDetailed(
    req.octokit,
    req.ref,
    produced,
    req.logger,
    {
      signal: req.signal,
      priorComments: req.priorComments,
      deferSummary: req.deferSummary,
      prefetchedResolved: req.prefetchedResolved,
      gitToken: req.gitToken,
    },
  );
  logger.info("Posted review", {
    reviewer: req.reviewerName ?? "default",
    inline: published.inline.length,
    dropped: published.dropped.length,
    diagnostics: published.diagnostics,
  });

  const publishedSummaryRow = parseSummaryRow(published.summaryBody);
  const hasActiveBlockers =
    published.requestedChanges ||
    published.inline.some((f) => f.severity === "blocker") ||
    published.overflow.some((f) => f.severity === "blocker") ||
    produced.review.concerns.some((c) => c.severity === "blocker") ||
    (published.demotedBy422 ?? []).some((f) => f.severity === "blocker") ||
    (publishedSummaryRow?.unanchoredBlockers ?? 0) > 0;

  if (
    !req.deferSummary &&
    !req.skipStaleReviewDismissal &&
    // A scope-filtered (CLI `--dir`) run cannot vouch for files outside it.
    !req.scopeFiltered &&
    !hasActiveBlockers &&
    !isDegraded(published.diagnostics)
  ) {
    await dismissStaleLoupeRequestChanges(req.octokit, req.ref, req.logger, {
      signal: req.signal,
      runHeadSha: produced.headSha,
      hasActiveBlockers: false,
      degraded: false,
      incomplete: false,
      ...(req.commentScope ? { scope: req.commentScope } : {}),
      inRunClearedThreadIds: new Set(published.clearedThreadIds ?? []),
    });
  }

  return {
    ...result,
    inlineCount: published.inline.length,
    droppedCount: published.dropped.length,
    requestedChanges: published.requestedChanges,
    summary: produced.review.summary,
    inline: published.inline,
    overflow: published.overflow,
    dropped: published.dropped,
    ...(published.demotedBy422 && published.demotedBy422.length > 0
      ? { demotedBy422: published.demotedBy422 }
      : {}),
    diagnostics: published.diagnostics,
    summaryBody: published.summaryBody,
    reviewedHeadSha: produced.headSha,
    ...(published.clearedThreadIds
      ? { clearedThreadIds: published.clearedThreadIds }
      : {}),
  };
}

/** Downgrade-only severity calibration: the verifier can lower an inflated
 * severity (e.g. blocker -> warning), never silently escalate one. */
export function calibrateSeverity(
  original: Severity,
  suggested: Severity | undefined,
): Severity {
  if (suggested && severityRank(suggested) > severityRank(original)) {
    return suggested;
  }
  return original;
}

/**
 * Parse verdicts for one verification shard while preserving global finding IDs
 * (`#0..#N-1` for findings, `#N..#N+M-1` for concerns). Reuses
 * {@link parseVerification} for all sanitization and schema checks so rules
 * stay in one place.
 */
function parseShardVerification(
  stdout: string,
  expectedGlobalIds: readonly number[],
  totalCount: number,
  sharded: boolean,
): VerificationResult {
  if (!sharded) {
    return parseVerification(stdout, totalCount);
  }
  // If the model (or a mock) returned a complete verdict set for all 0..totalCount-1
  // items, accept it and slice to this shard's expected global IDs.
  const full = parseVerification(stdout, totalCount);
  if (full.valid) {
    const sliced = new Map<number, Verdict>();
    for (const id of expectedGlobalIds) {
      const v = full.verdicts.get(id);
      if (v) sliced.set(id, v);
    }
    if (sliced.size === expectedGlobalIds.length) {
      return { valid: true, verdicts: sliced };
    }
  }

  const candidate =
    extractLastJsonObject(stdout, hasVerdictsShape) ??
    extractLastJsonObject(stdout);
  if (!candidate) return { valid: false, reasons: ["no JSON object"] };
  let parsed: unknown;
  try {
    try {
      parsed = JSON.parse(candidate);
    } catch {
      parsed = JSON.parse(jsonrepair(candidate));
    }
  } catch (err) {
    return {
      valid: false,
      reasons: [
        `unparseable JSON: ${err instanceof Error ? err.message : String(err)}`,
      ],
    };
  }
  const hasVerdictsArray =
    typeof parsed === "object" &&
    parsed !== null &&
    "verdicts" in parsed &&
    Array.isArray((parsed as { verdicts?: unknown }).verdicts);
  if (!hasVerdictsArray) {
    return { valid: false, reasons: ["schema mismatch"] };
  }
  const schemaResult = verificationSchema.safeParse(parsed);
  if (!schemaResult.success) {
    return { valid: false, reasons: ["schema mismatch"] };
  }

  const globalToLocal = new Map<number, number>();
  expectedGlobalIds.forEach((globalId, localPos) => {
    globalToLocal.set(globalId, localPos);
  });

  const seen = new Set<number>();
  const reasons: string[] = [];
  const remappedVerdicts: unknown[] = [];
  for (const v of schemaResult.data.verdicts) {
    const localPos = globalToLocal.get(v.index);
    if (localPos === undefined) {
      reasons.push(`index ${v.index} out of shard range`);
    } else if (seen.has(v.index)) {
      reasons.push(`duplicate index ${v.index}`);
    } else {
      seen.add(v.index);
      remappedVerdicts.push({ ...v, index: localPos });
    }
  }
  for (const id of expectedGlobalIds) {
    if (!seen.has(id)) reasons.push(`missing verdict for #${id}`);
  }
  if (reasons.length > 0) {
    return { valid: false, reasons };
  }

  const normalized = parseVerification(
    JSON.stringify({ verdicts: remappedVerdicts }),
    expectedGlobalIds.length,
  );
  if (!normalized.valid) return normalized;

  const verdicts = new Map<number, Verdict>();
  expectedGlobalIds.forEach((globalId, localPos) => {
    const v = normalized.verdicts.get(localPos);
    if (v) verdicts.set(globalId, v);
  });
  return { valid: true, verdicts };
}

function isVerificationParseFailure(reasons: readonly string[]): boolean {
  return reasons.some(
    (reason) =>
      reason === "no JSON object" ||
      reason === "schema mismatch" ||
      reason.startsWith("unparseable JSON:"),
  );
}

const VERIFY_SHARD_MIN_FINDINGS = 8;
const VERIFY_SHARD_MAX_SIZE = 6;
const VERIFY_SHARD_CONCURRENCY = 3;
export const DEFAULT_VERIFY_MAX_TURNS = 6;

export type VerifyShard = {
  readonly shardIdx: number;
  readonly findingIndices: readonly number[];
  readonly findings: readonly Finding[];
  readonly concernIndices: readonly number[];
  readonly concerns: readonly Concern[];
};

/**
 * Lower `"xhigh"`, `"high"`, or `"medium"` reasoning effort to `"low"` after a
 * timeout so headless fallbacks and verify-shard retries spend their budget on
 * synthesis instead of extended thinking. Never raises `"low"`, `"minimal"`,
 * `"none"`, or `undefined`.
 */
export function stepDownReasoningForTimeout(
  reasoning: ReasoningEffort | undefined,
): ReasoningEffort | undefined;
export function stepDownReasoningForTimeout(
  reasoning: string | undefined,
): string | undefined;
export function stepDownReasoningForTimeout(
  reasoning: string | undefined,
): string | undefined {
  switch (reasoning) {
    case "xhigh":
    case "high":
    case "medium":
      return "low";
    default:
      return reasoning;
  }
}

type VerifyShardOutcome = {
  readonly status: "passed" | "invalid" | "failed";
  readonly keptFindings: ReadonlyMap<number, Finding>;
  readonly confirmedIds: ReadonlySet<number>;
  readonly rejectedIds: ReadonlySet<number>;
  readonly duplicateOfByIdx: ReadonlyMap<number, number>;
  readonly keptConcerns: ReadonlyMap<number, Concern>;
  readonly confirmedConcernIds: ReadonlySet<number>;
  readonly rejectedConcernIds: ReadonlySet<number>;
  readonly calibrated: number;
  readonly calibratedConcerns: boolean;
  readonly synthesizedSuggestions: number;
  readonly attachedProofs: number;
  readonly resolvedModel?: string;
};

/** Default reasoning effort for verification passes when not explicitly configured. */
export const DEFAULT_VERIFY_REASONING: ReasoningEffort = "medium";

/**
 * Resolve effective verifier reasoning for a verification shard.
 * Explicit `verifyReasoning` always wins. Otherwise, if the caller or leg
 * fallback reasoning is `"low"`, stay at `"low"`. Escalate to `"high"` when
 * any blocker or cross-model disagreement is present in the shard; default to
 * `"medium"` for routine warnings.
 */
export function resolveEffectiveVerifyReasoning(opts: {
  readonly explicitVerifyReasoning?: ReasoningEffort;
  readonly fallbackReasoning?: ReasoningEffort;
  readonly findings: readonly Finding[];
  readonly concerns: readonly Concern[];
  readonly hasCrossModelDispute?: boolean;
}): ReasoningEffort {
  if (opts.explicitVerifyReasoning !== undefined) {
    return opts.explicitVerifyReasoning;
  }
  if (opts.fallbackReasoning === "low") {
    return "low";
  }
  const hasBlocker =
    opts.findings.some((f) => f.severity === "blocker") ||
    opts.concerns.some((c) => c.severity === "blocker");
  const hasDispute =
    opts.hasCrossModelDispute === true ||
    opts.findings.some(
      (f) =>
        f.consensus !== undefined &&
        f.consensus.panelModels.length >= 2 &&
        f.consensus.agreement < 1,
    );
  if (hasBlocker || hasDispute) {
    return "high";
  }
  return DEFAULT_VERIFY_REASONING;
}

export function buildVerifyShards(
  findings: readonly Finding[],
  concerns: readonly Concern[],
): VerifyShard[] {
  if (findings.length < VERIFY_SHARD_MIN_FINDINGS) {
    return [
      {
        shardIdx: 0,
        findingIndices: findings.map((_, i) => i),
        findings,
        concernIndices: concerns.map((_, j) => j),
        concerns,
      },
    ];
  }

  // Group findings by file path in deterministic order of first appearance so
  // same-file findings stay together in one shard (avoiding redundant file
  // reads and keeping intra-file duplicate rejection intact).
  const byPath = new Map<
    string,
    Array<{ readonly globalIdx: number; readonly finding: Finding }>
  >();
  findings.forEach((finding, globalIdx) => {
    const bucket = byPath.get(finding.path);
    if (bucket) bucket.push({ globalIdx, finding });
    else byPath.set(finding.path, [{ globalIdx, finding }]);
  });

  // Split oversized single-file groups into chunks of at most
  // VERIFY_SHARD_MAX_SIZE, then first-fit pack intact chunks into shards.
  const chunks: Array<
    Array<{ readonly globalIdx: number; readonly finding: Finding }>
  > = [];
  for (const group of byPath.values()) {
    for (let i = 0; i < group.length; i += VERIFY_SHARD_MAX_SIZE) {
      chunks.push(group.slice(i, i + VERIFY_SHARD_MAX_SIZE));
    }
  }

  const bins: Array<
    Array<{ readonly globalIdx: number; readonly finding: Finding }>
  > = [];
  for (const chunk of chunks) {
    const target = bins.find(
      (bin) => bin.length + chunk.length <= VERIFY_SHARD_MAX_SIZE,
    );
    if (target) {
      target.push(...chunk);
    } else {
      bins.push([...chunk]);
    }
  }

  return bins.map((bin, s) => {
    const isLast = s === bins.length - 1;
    return {
      shardIdx: s,
      findingIndices: bin.map((entry) => entry.globalIdx),
      findings: bin.map((entry) => entry.finding),
      concernIndices: isLast ? concerns.map((_, j) => j) : [],
      concerns: isLast ? concerns : [],
    };
  });
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const runners = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (nextIdx < items.length) {
        const idx = nextIdx++;
        const item = items[idx];
        if (item !== undefined) {
          results[idx] = await worker(item);
        }
      }
    },
  );
  await Promise.all(runners);
  return results;
}

/** Ask the harness to judge each finding real or not (and optionally calibrate
 * inflated severities down); drop the ones it rejects. Agentic whenever a real
 * checkout exists; one-shot from the diff otherwise. Agentic minority batches
 * and batches of 4+ findings use bounded parallel file groups that
 * share `baseVerifyCacheKey` on stateless `whip` (`-no-session -cache-key`)
 * for KV-cache reuse while keeping distinct `:verify:<idx>` keys on stateful
 * harnesses like `pi` and distinct per-shard telemetry phases. Fail-open: a
 * failed or invalid shard keeps its findings unchanged and reports degraded
 * status. */
type VerifyInlineResult = {
  readonly kept: Finding[];
  readonly keptByIdx: ReadonlyMap<number, Finding>;
  readonly confirmedIds: ReadonlySet<number>;
  readonly rejectedIds: ReadonlySet<number>;
  readonly duplicateOfByIdx: ReadonlyMap<number, number>;
  readonly keptConcerns: Concern[];
  readonly keptConcernsByIdx: ReadonlyMap<number, Concern>;
  readonly confirmedConcernIds: ReadonlySet<number>;
  readonly rejectedConcernIds: ReadonlySet<number>;
  readonly calibratedConcerns: boolean;
  readonly status: ReviewDiagnostics["verify"];
  readonly verifyModel: string | undefined;
  readonly verifyModels: readonly string[];
  readonly verifyModelByIdx: ReadonlyMap<number, string>;
  readonly verifyHarness: string;
};

async function verifyInline(
  req: CommonReviewRequest,
  cacheKeyPrefix: string,
  files: readonly { path: string; patch: string | undefined }[],
  findings: readonly Finding[],
  concerns: readonly Concern[],
  harnessCwd: string,
  hasCheckout: boolean,
  opts: {
    readonly cwdSubdir?: string;
    readonly conventions?: string;
    readonly title?: string;
    readonly description?: string;
    readonly pathInstructions?: readonly string[];
    readonly untrustedGuidance?: boolean;
    readonly diffPath?: string;
    readonly diffLineRanges?: DiffLineRangeMap;
    readonly workdir?: string;
    readonly callSites?: string;
    readonly callSitesByExport?: ReadonlyMap<string, readonly CallSite[]>;
    readonly changedExports?: readonly ChangedExport[];
    readonly typeCheck?: string;
    readonly formalVerification?: string;
    readonly precedents?: string;
    readonly priorDiscussions?: string;
    readonly everystateAvailable?: boolean;
    readonly harness?: Harness;
    readonly harnessEnv?: Record<string, string>;
    readonly model?: string;
    readonly reasoning?: ReasoningEffort;
    readonly maxTurns?: number;
    readonly verifyMaxTurns?: number;
    readonly compactionMaxTokens?: number;
    readonly excludedFallbackModels?: ReadonlySet<string>;
    readonly cacheRetention?: PromptCacheRetention;
    readonly immutableSnapshot?: boolean;
    /** Optional shared read-only scan cache (immutable snapshots only). */
    readonly scanCache?: PiScanCache;
    /** Optional cancellation signal forwarded to active harness runs. */
    /**
     * True when single-model verification runs on the same harness with both
     * `model` and `verifyModel` unset, so resolving to the harness's built-in
     * default primary model without failover is intentional rather than failover.
     */
    readonly allowImplicitSameDefaultVerifier?: boolean;
    readonly signal?: AbortSignal;
    readonly cacheSuffix?: string;
    readonly confirmedFindings?: readonly Finding[];
    /** When majority and minority findings share one batch, majority findings occupy indices `0..sameBatchDuplicateBaseCount - 1`. */
    readonly sameBatchDuplicateBaseCount?: number;
    /** Start index of minority findings in `findings`, used for per-shard cross-model dispute reasoning. */
    readonly minorityStartIdx?: number;
    readonly trace?: (event: HarnessTraceEvent) => void;
  } = {},
): Promise<VerifyInlineResult> {
  // Verify agentically whenever a real checkout exists, even if the primary
  // ran headless. A reading verifier can confirm/refute cross-file claims; a
  // headless one can only guess and (per its directive) drops them, losing true
  // positives. The checkout is the only thing agentic verify actually needs.
  const verifyAgentic = hasCheckout;
  const verifyHarness = opts.harness ?? req.verifyHarness ?? req.harness;
  const verifyHarnessEnv =
    opts.harnessEnv ??
    (opts.harness
      ? req.harnessEnv
      : req.verifyHarness
        ? (req.verifyHarnessEnv ?? req.harnessEnv)
        : req.harnessEnv);
  const hasShell = verifyHarness.capabilities?.shell !== false;
  const verifyEverystateAvailable =
    opts.everystateAvailable ?? (hasCheckout && hasShell && hasEverystate());
  const verifyModel = opts.model ?? req.verifyModel ?? req.model;
  const fallbackVerifyReasoning = opts.reasoning ?? req.reasoning;
  const explicitVerifyMaxTurns = opts.verifyMaxTurns ?? req.verifyMaxTurns;
  const verifyMaxTurns =
    explicitVerifyMaxTurns !== undefined
      ? explicitVerifyMaxTurns
      : Math.min(
          opts.maxTurns ?? req.maxTurns ?? DEFAULT_VERIFY_MAX_TURNS,
          DEFAULT_VERIFY_MAX_TURNS,
        );
  const verifyCompactionMaxTokens =
    req.compactionMaxTokensOverride ??
    opts.compactionMaxTokens ??
    req.compactionMaxTokens;
  const excludedFallbackList =
    opts.excludedFallbackModels && opts.excludedFallbackModels.size > 0
      ? [...opts.excludedFallbackModels]
      : undefined;
  const verifyWhipConfig =
    req.whipConfig &&
    req.whipConfig.fallbackModels &&
    req.whipConfig.fallbackModels.length > 0 &&
    opts.excludedFallbackModels &&
    opts.excludedFallbackModels.size > 0
      ? {
          ...req.whipConfig,
          fallbackModels: req.whipConfig.fallbackModels.filter(
            (spec) => !opts.excludedFallbackModels?.has(normalizeModelId(spec)),
          ),
        }
      : req.whipConfig;
  const verifyTrace = opts.trace ?? req.trace;
  const totalCount = findings.length + concerns.length;
  const verifyScope = opts.cacheSuffix
    ? `verify/${opts.cacheSuffix}`
    : "verify";
  const baseVerifyCacheKey =
    req.promptCache !== false
      ? `${cacheKeyPrefix}/${verifyScope}/${verifyModel ?? "default"}`
      : undefined;
  const verifyCacheRetention = resolveEffectiveCacheRetention(
    req.promptCache,
    opts.cacheRetention ?? req.cacheRetention,
  );
  const confirmedPaths = new Set(opts.confirmedFindings?.map((f) => f.path));
  const sameBatchBaseCount = opts.sameBatchDuplicateBaseCount;
  const shards = buildVerifyShards(findings, concerns);
  const sharded = shards.length > 1;
  const systemPrompt = buildVerifySystemPrompt({
    agentic: verifyAgentic,
    shell: hasShell,
    everystateAvailable: verifyEverystateAvailable,
    conventions: opts.conventions,
    allowDuplicateReferences: findings.some((f) => confirmedPaths.has(f.path)),
  });

  const keepAllInShard = (
    shard: VerifyShard,
    status: "invalid" | "failed",
    resolvedModel?: string,
  ): VerifyShardOutcome => {
    const keptFindings = new Map<number, Finding>();
    shard.findings.forEach((f, localIdx) => {
      const globalIdx = shard.findingIndices[localIdx];
      if (globalIdx !== undefined) keptFindings.set(globalIdx, f);
    });
    const keptConcerns = new Map<number, Concern>();
    shard.concerns.forEach((c, localIdx) => {
      const globalIdx = shard.concernIndices[localIdx];
      if (globalIdx !== undefined) keptConcerns.set(globalIdx, c);
    });
    return {
      status,
      keptFindings,
      confirmedIds: new Set(),
      rejectedIds: new Set(),
      duplicateOfByIdx: new Map(),
      keptConcerns,
      confirmedConcernIds: new Set(),
      rejectedConcernIds: new Set(),
      calibrated: 0,
      calibratedConcerns: false,
      synthesizedSuggestions: 0,
      attachedProofs: 0,
      ...(resolvedModel !== undefined ? { resolvedModel } : {}),
    };
  };

  const verifyOwnsTransientRetries =
    harnessHandlesTransientRetries(verifyHarness);

  const runShard = async (shard: VerifyShard): Promise<VerifyShardOutcome> => {
    const concernGlobalIds = shard.concernIndices.map(
      (j) => findings.length + j,
    );
    const expectedGlobalIds = [...shard.findingIndices, ...concernGlobalIds];
    const minorityStartIdx = opts.minorityStartIdx;
    const shardHasMinority =
      minorityStartIdx !== undefined &&
      shard.findingIndices.some((idx) => idx >= minorityStartIdx);
    const shardHasSameBatchDuplicates = (() => {
      if (sameBatchBaseCount === undefined) return false;
      const seenPaths = new Set<string>();
      for (let i = 0; i < shard.findings.length; i++) {
        const f = shard.findings[i];
        const gIdx = shard.findingIndices[i];
        if (!f || gIdx === undefined) continue;
        if (gIdx >= sameBatchBaseCount && seenPaths.has(f.path)) {
          return true;
        }
        seenPaths.add(f.path);
      }
      return false;
    })();
    const shardVerifyReasoning = resolveEffectiveVerifyReasoning({
      explicitVerifyReasoning: req.verifyReasoning,
      fallbackReasoning: fallbackVerifyReasoning,
      findings: shard.findings,
      concerns: shard.concerns,
      hasCrossModelDispute: shardHasMinority,
    });
    // Share `baseVerifyCacheKey` across concurrent verify shards for `whip`
    // (`-no-session -cache-key`) AND `pi` (`sharedCacheKey: true` sets
    // `disableContinuation: true` so parallel shards never clobber process-wide
    // continuation state while reusing 100% of the verify KV prefix cache).
    // Other stateful harnesses keep distinct per-shard keys when sharded.
    const shardCacheKey =
      baseVerifyCacheKey === undefined
        ? undefined
        : sharded &&
            verifyHarness.name !== "whip" &&
            verifyHarness.name !== "pi"
          ? `${baseVerifyCacheKey}:verify:${shard.shardIdx}`
          : baseVerifyCacheKey;
    const phasePrefix = opts.cacheSuffix
      ? `verify-${opts.cacheSuffix}`
      : "verify";
    const shardPhase = sharded
      ? verifyModel
        ? `${phasePrefix}:${verifyModel}:shard-${shard.shardIdx}`
        : `${phasePrefix}:shard-${shard.shardIdx}`
      : verifyModel
        ? `${phasePrefix}:${verifyModel}`
        : phasePrefix;

    const runShardAttempt = async (
      attemptIdx: 0 | 1,
      attemptReasoning: ReasoningEffort | undefined,
    ): Promise<{
      readonly outcome: VerifyShardOutcome;
      readonly retryable: boolean;
      readonly timedOut: boolean;
    }> => {
      // Keep the identical `shardCacheKey` on retry (no `/retry` cache bust!)
      // and pass `sharedCacheKey: true` so `pi` disables continuation state
      // while preserving 100% verify prefix KV cache reuse.
      const attemptCacheKey = shardCacheKey;
      const useSharedVerifyCacheKey =
        attemptCacheKey !== undefined &&
        (verifyHarness.name === "pi" || verifyHarness.name === "whip");
      const verifyPromptParts = buildVerifyUserPromptParts(
        shard.findings,
        files,
        {
          cwdSubdir: verifyAgentic ? opts.cwdSubdir : undefined,
          title: opts.title,
          description: opts.description,
          pathInstructions: opts.pathInstructions,
          untrustedGuidance: opts.untrustedGuidance,
          diffPath: verifyAgentic ? opts.diffPath : undefined,
          diffLineRanges: verifyAgentic ? opts.diffLineRanges : undefined,
          workdir: verifyAgentic ? opts.workdir : undefined,
          shell: hasShell,
          typeCheck: opts.typeCheck,
          formalVerification: opts.formalVerification,
          precedents: opts.precedents,
          priorDiscussions: opts.priorDiscussions,
          callSites: opts.callSites,
          callSitesByExport: opts.callSitesByExport,
          changedExports: opts.changedExports,
          concerns: shard.concerns,
          confirmedFindings: opts.confirmedFindings,
          sameBatchDuplicateReferences: shardHasSameBatchDuplicates,
          findingIndices: shard.findingIndices,
          concernIndices: concernGlobalIds,
        },
      );
      let shardResolvedModel: string | undefined;
      const shardResolvedHistory: string[] = [];
      let usedRepairResolvedModel: string | undefined;
      try {
        const stdout = await withRateLimitRetry(
          () =>
            verifyHarness.review({
              systemPrompt,
              userPrompt: verifyPromptParts.prompt,
              ...(verifyPromptParts.sharedPrefixLength > 0
                ? {
                    sharedUserPrefixLength:
                      verifyPromptParts.sharedPrefixLength,
                  }
                : {}),
              ...(useSharedVerifyCacheKey ? { sharedCacheKey: true } : {}),
              model: verifyModel,
              ...(excludedFallbackList
                ? { excludedFallbackModels: excludedFallbackList }
                : {}),
              agentic: verifyAgentic,
              immutableSnapshot: opts.immutableSnapshot,
              ...(opts.immutableSnapshot && opts.scanCache
                ? { scanCache: opts.scanCache }
                : {}),
              allowedReadPaths:
                verifyAgentic && opts.diffPath ? [opts.diffPath] : undefined,
              workdir: harnessCwd,
              env: verifyHarnessEnv,
              whipConfig: verifyWhipConfig,
              maxTurns: verifyMaxTurns,
              ...(verifyCompactionMaxTokens !== undefined
                ? { compactionMaxTokens: verifyCompactionMaxTokens }
                : {}),
              reasoning: attemptReasoning,
              cacheKey: attemptCacheKey,
              cacheRetention: verifyCacheRetention,
              signal: req.signal,
              trace: verifyTrace,
              phase: shardPhase,
              reviewer: req.reviewerName ?? "default",
              expectJson: true,
              logger: req.logger,
              onResolvedModel: (m) => {
                const clean = m.trim();
                if (!clean) return;
                shardResolvedModel = clean;
                shardResolvedHistory.push(clean);
              },
            }),
          {
            ...(verifyOwnsTransientRetries ? { retries: 0 } : {}),
            signal: req.signal,
            onRetry: (attempt, waitMs) =>
              req.logger.warn(
                "Rate-limited on verify; backing off before retry",
                {
                  attempt,
                  waitMs,
                  ...(sharded ? { shardIdx: shard.shardIdx } : {}),
                },
              ),
          },
        );
        let result = parseShardVerification(
          stdout,
          expectedGlobalIds,
          totalCount,
          sharded,
        );
        if (
          !result.valid &&
          isVerificationParseFailure(result.reasons) &&
          stdout.trim().length > 0 &&
          !isLeakedToolCallOnlyOutput(stdout)
        ) {
          req.logger.warn(
            "Verification output invalid; attempting one-shot JSON repair",
            {
              reasons: result.reasons,
              ...(sharded ? { shardIdx: shard.shardIdx } : {}),
            },
          );
          let repairResolvedModel: string | undefined;
          const rawRepairModel = req.repairModel?.trim() || undefined;
          const rawRepairNorm = rawRepairModel
            ? normalizeModelId(rawRepairModel)
            : undefined;
          const repairCollidesWithAuthor =
            rawRepairNorm !== undefined &&
            (opts.excludedFallbackModels?.has(rawRepairNorm) === true ||
              shard.findings.some((f) => {
                if (f.model && normalizeModelId(f.model) === rawRepairNorm) {
                  return true;
                }
                return (f.consensus?.agreedModels ?? []).some(
                  (m) =>
                    normalizeModelId(splitModelVoterSuffix(m).base) ===
                    rawRepairNorm,
                );
              }) ||
              shard.concerns.some(
                (c) => c.model && normalizeModelId(c.model) === rawRepairNorm,
              ));
          const configuredVerifyRepairModel = repairCollidesWithAuthor
            ? undefined
            : rawRepairModel;
          const effectiveVerifyRepairModel =
            configuredVerifyRepairModel ?? verifyModel;
          try {
            const repairedStdout = await withRateLimitRetry(
              () =>
                verifyHarness.review({
                  systemPrompt:
                    buildVerifyJsonRepairSystemPrompt(expectedGlobalIds),
                  userPrompt: buildVerifyJsonRepairUserPrompt(
                    stdout,
                    expectedGlobalIds,
                  ),
                  model: effectiveVerifyRepairModel,
                  ...(excludedFallbackList
                    ? { excludedFallbackModels: excludedFallbackList }
                    : {}),
                  agentic: false,
                  workdir: harnessCwd,
                  env: verifyHarnessEnv,
                  whipConfig: verifyWhipConfig,
                  maxTurns: 1,
                  ...(verifyCompactionMaxTokens !== undefined
                    ? { compactionMaxTokens: verifyCompactionMaxTokens }
                    : {}),
                  reasoning: "low",
                  cacheKey: attemptCacheKey
                    ? `${attemptCacheKey}/repair`
                    : undefined,
                  cacheRetention: verifyCacheRetention,
                  signal: req.signal,
                  trace: verifyTrace,
                  phase: `${shardPhase}:repair`,
                  reviewer: req.reviewerName ?? "default",
                  expectJson: true,
                  logger: req.logger,
                  onResolvedModel: (m) => {
                    repairResolvedModel = m;
                  },
                }),
              {
                ...(verifyOwnsTransientRetries ? { retries: 0 } : {}),
                signal: req.signal,
                onRetry: (attempt, waitMs) =>
                  req.logger.warn(
                    "Rate-limited on verify JSON repair; backing off before retry",
                    {
                      attempt,
                      waitMs,
                      ...(sharded ? { shardIdx: shard.shardIdx } : {}),
                    },
                  ),
              },
            );
            const repaired = parseShardVerification(
              repairedStdout,
              expectedGlobalIds,
              totalCount,
              sharded,
            );
            if (repaired.valid) {
              result = repaired;
              usedRepairResolvedModel =
                repairResolvedModel?.trim() || undefined;
              if (!shardResolvedModel && usedRepairResolvedModel) {
                shardResolvedModel = usedRepairResolvedModel;
              }
              req.logger.info("Verification JSON repair succeeded", {
                ...(sharded ? { shardIdx: shard.shardIdx } : {}),
              });
            } else {
              req.logger.warn(
                "Verification JSON repair produced invalid output",
                {
                  reasons: repaired.reasons,
                  ...(sharded ? { shardIdx: shard.shardIdx } : {}),
                },
              );
            }
          } catch (repairErr) {
            req.logger.warn("Verification JSON repair failed", {
              error:
                repairErr instanceof Error
                  ? repairErr.message
                  : String(repairErr),
              ...(sharded ? { shardIdx: shard.shardIdx } : {}),
            });
          }
        }
        if (!result.valid) {
          req.logger.warn(
            "Verification output invalid; keeping shard findings",
            {
              reasons: result.reasons,
              ...(attemptIdx > 0 ? { attempt: attemptIdx + 1 } : {}),
              ...(sharded ? { shardIdx: shard.shardIdx } : {}),
            },
          );
          return {
            outcome: keepAllInShard(shard, "invalid", shardResolvedModel),
            retryable: !req.signal?.aborted,
            timedOut: false,
          };
        }

        const effectiveShardModel = shardResolvedModel ?? verifyModel;
        const effectiveShardNorm = effectiveShardModel
          ? normalizeModelId(effectiveShardModel)
          : undefined;
        const primaryFailoverDetected =
          (shardResolvedModel !== undefined &&
            verifyModel !== undefined &&
            normalizeModelId(shardResolvedModel) !==
              normalizeModelId(verifyModel)) ||
          new Set(shardResolvedHistory.map(normalizeModelId).filter(Boolean))
            .size > 1;
        const enforceExcludedAuthors =
          !opts.allowImplicitSameDefaultVerifier || primaryFailoverDetected;
        const repairNorm = usedRepairResolvedModel
          ? normalizeModelId(usedRepairResolvedModel)
          : undefined;
        const configuredVerifyRepairModel =
          req.repairModel?.trim() || undefined;
        const expectedRepairModelNorm = configuredVerifyRepairModel
          ? normalizeModelId(configuredVerifyRepairModel)
          : verifyModel
            ? normalizeModelId(verifyModel)
            : undefined;
        const repairFailoverDetected =
          repairNorm !== undefined &&
          ((expectedRepairModelNorm !== undefined &&
            repairNorm !== expectedRepairModelNorm) ||
            (!configuredVerifyRepairModel &&
              effectiveShardNorm !== undefined &&
              repairNorm !== effectiveShardNorm));
        const matchingDisallowedAuthorModel = (
          authors: ReadonlySet<string>,
        ): string | undefined => {
          if (
            effectiveShardNorm !== undefined &&
            authors.has(effectiveShardNorm) &&
            ((enforceExcludedAuthors &&
              opts.excludedFallbackModels?.has(effectiveShardNorm) === true) ||
              primaryFailoverDetected)
          ) {
            return effectiveShardModel;
          }
          if (
            repairNorm !== undefined &&
            authors.has(repairNorm) &&
            ((enforceExcludedAuthors &&
              opts.excludedFallbackModels?.has(repairNorm) === true) ||
              primaryFailoverDetected ||
              repairFailoverDetected)
          ) {
            return usedRepairResolvedModel;
          }
          return undefined;
        };
        const findingNormalizedAuthors = (f: Finding): ReadonlySet<string> => {
          const authors = new Set<string>();
          for (const agreed of f.consensus?.agreedModels ?? []) {
            const norm = normalizeModelId(splitModelVoterSuffix(agreed).base);
            if (norm) authors.add(norm);
          }
          if (f.model) {
            const norm = normalizeModelId(splitModelVoterSuffix(f.model).base);
            if (norm) authors.add(norm);
          }
          return authors;
        };
        const keptFindings = new Map<number, Finding>();
        const confirmedIds = new Set<number>();
        const rejectedIds = new Set<number>();
        const duplicateOfByIdx = new Map<number, number>();
        let calibrated = 0;
        let synthesizedSuggestions = 0;
        let attachedProofs = 0;
        let selfVerifiedCount = 0;

        const shardFindingIdxSet = new Set(shard.findingIndices);
        shard.findings.forEach((f, localIdx) => {
          const globalIdx = shard.findingIndices[localIdx];
          if (globalIdx === undefined) return;
          const disallowedAuthorVerifier = matchingDisallowedAuthorModel(
            findingNormalizedAuthors(f),
          );
          if (disallowedAuthorVerifier !== undefined) {
            selfVerifiedCount += 1;
            req.logger.warn(
              "Verification failover resolved to a finding author model; ignoring self-verdict",
              {
                path: f.path,
                line: f.line,
                verifierModel: disallowedAuthorVerifier,
                ...(sharded ? { shardIdx: shard.shardIdx } : {}),
              },
            );
            keptFindings.set(globalIdx, f);
            return;
          }
          const v = result.verdicts.get(globalIdx);
          const isConfirmedDup =
            v?.duplicateOf !== undefined &&
            opts.confirmedFindings?.[v.duplicateOf]?.path === f.path;
          const isSameBatchDup =
            v?.duplicateOf !== undefined &&
            sameBatchBaseCount !== undefined &&
            globalIdx >= sameBatchBaseCount &&
            v.duplicateOf >= 0 &&
            v.duplicateOf < globalIdx &&
            shardFindingIdxSet.has(v.duplicateOf) &&
            findings[v.duplicateOf]?.path === f.path;
          if (isConfirmedDup || isSameBatchDup) {
            duplicateOfByIdx.set(globalIdx, v.duplicateOf);
          }
          if (v?.real === false) {
            rejectedIds.add(globalIdx);
            req.logger.info("Verification rejected a finding", {
              path: f.path,
              line: f.line,
              reason: v.reason,
            });
            return;
          }
          let updated: Finding = f;
          if (v?.real === true) {
            confirmedIds.add(globalIdx);
            if (effectiveShardModel !== undefined) {
              updated = { ...updated, verifiedBy: effectiveShardModel };
            }
          }
          const nextSeverity = calibrateSeverity(f.severity, v?.severity);
          if (nextSeverity !== f.severity) {
            calibrated++;
            req.logger.info("Verification calibrated finding severity", {
              path: f.path,
              line: f.line,
              from: f.severity,
              to: nextSeverity,
              reason: v?.reason,
            });
            updated = { ...updated, severity: nextSeverity };
          }
          if (verifyAgentic && hasShell && v?.proof !== undefined) {
            attachedProofs++;
            updated = { ...updated, proof: v.proof };
          }
          if (updated.suggestion === undefined && v?.suggestion !== undefined) {
            const { startLine: _priorStartLine, ...withoutStartLine } = updated;
            const candidate: Finding = {
              ...withoutStartLine,
              ...(v.startLine !== undefined ? { startLine: v.startLine } : {}),
              suggestion: v.suggestion,
            };
            const revalidated = validateFindings([candidate], files, {
              workdir: hasCheckout ? req.workdir : undefined,
              logger: req.logger,
            }).inline[0];
            if (
              revalidated &&
              revalidated.line === updated.line &&
              revalidated.suggestion !== undefined
            ) {
              synthesizedSuggestions++;
              updated = revalidated;
            } else {
              req.logger.debug(
                "Dropped invalid verifier-synthesized suggestion",
                {
                  path: updated.path,
                  line: updated.line,
                  startLine: v.startLine,
                },
              );
            }
          }
          keptFindings.set(globalIdx, updated);
        });

        const keptConcerns = new Map<number, Concern>();
        const confirmedConcernIds = new Set<number>();
        const rejectedConcernIds = new Set<number>();
        let calibratedConcerns = false;
        shard.concerns.forEach((c, localIdx) => {
          const globalIdx = shard.concernIndices[localIdx];
          const globalVerdictId = concernGlobalIds[localIdx];
          if (globalIdx === undefined || globalVerdictId === undefined) return;
          const concernAuthorNorm = c.model
            ? normalizeModelId(splitModelVoterSuffix(c.model).base)
            : undefined;
          const disallowedConcernAuthorVerifier = concernAuthorNorm
            ? matchingDisallowedAuthorModel(new Set([concernAuthorNorm]))
            : undefined;
          if (disallowedConcernAuthorVerifier !== undefined) {
            selfVerifiedCount += 1;
            req.logger.warn(
              "Verification failover resolved to a concern author model; ignoring self-verdict",
              {
                title: c.title,
                verifierModel: disallowedConcernAuthorVerifier,
                ...(sharded ? { shardIdx: shard.shardIdx } : {}),
              },
            );
            keptConcerns.set(globalIdx, c);
            return;
          }
          const v = result.verdicts.get(globalVerdictId);
          if (v?.real === false) {
            rejectedConcernIds.add(globalIdx);
            req.logger.info("Verification rejected a concern", {
              title: c.title,
              reason: v.reason,
            });
            return;
          }
          if (v?.real === true) {
            confirmedConcernIds.add(globalIdx);
          }
          const nextSeverity = calibrateSeverity(c.severity, v?.severity);
          if (nextSeverity !== c.severity) {
            calibrated++;
            calibratedConcerns = true;
            req.logger.info("Verification calibrated concern severity", {
              title: c.title,
              from: c.severity,
              to: nextSeverity,
              reason: v?.reason,
            });
            keptConcerns.set(globalIdx, { ...c, severity: nextSeverity });
          } else {
            keptConcerns.set(globalIdx, c);
          }
        });

        const acceptedIndependentVerdicts =
          confirmedIds.size +
          rejectedIds.size +
          confirmedConcernIds.size +
          rejectedConcernIds.size;
        return {
          outcome: {
            status: selfVerifiedCount > 0 ? "invalid" : "passed",
            keptFindings,
            confirmedIds,
            rejectedIds,
            duplicateOfByIdx,
            keptConcerns,
            confirmedConcernIds,
            rejectedConcernIds,
            calibrated,
            calibratedConcerns,
            synthesizedSuggestions,
            attachedProofs,
            ...(effectiveShardModel !== undefined &&
            (selfVerifiedCount === 0 || acceptedIndependentVerdicts > 0)
              ? { resolvedModel: effectiveShardModel }
              : {}),
          },
          retryable: false,
          timedOut: false,
        };
      } catch (err) {
        req.logger.warn("Verification pass failed; keeping shard findings", {
          error: err instanceof Error ? err.message : String(err),
          agentic: verifyAgentic,
          ...(attemptIdx > 0 ? { attempt: attemptIdx + 1 } : {}),
          ...(sharded ? { shardIdx: shard.shardIdx } : {}),
        });
        const retryable =
          !isNonRetryableHarnessError(err) &&
          !req.signal?.aborted &&
          !(err instanceof Error && err.name === "AbortError");
        const timedOut = err instanceof HarnessError && err.kind === "timeout";
        return {
          outcome: keepAllInShard(shard, "failed", shardResolvedModel),
          retryable,
          timedOut,
        };
      }
    };

    const first = await runShardAttempt(0, shardVerifyReasoning);
    if (
      first.outcome.status !== "passed" &&
      first.retryable &&
      !req.signal?.aborted
    ) {
      const retryReasoning = first.timedOut
        ? stepDownReasoningForTimeout(shardVerifyReasoning)
        : shardVerifyReasoning;
      req.logger.warn("Retrying failed verify shard once", {
        status: first.outcome.status,
        ...(first.timedOut && retryReasoning !== shardVerifyReasoning
          ? { reasoning: retryReasoning }
          : {}),
        ...(sharded ? { shardIdx: shard.shardIdx } : {}),
      });
      const second = await runShardAttempt(1, retryReasoning);
      return second.outcome;
    }
    return first.outcome;
  };

  const outcomes = await mapWithConcurrency(
    shards,
    VERIFY_SHARD_CONCURRENCY,
    runShard,
  );

  const keptByIdx = new Map<number, Finding>();
  const confirmedIds = new Set<number>();
  const rejectedIds = new Set<number>();
  const duplicateOfByIdx = new Map<number, number>();
  const keptConcernsByIdx = new Map<number, Concern>();
  const confirmedConcernIds = new Set<number>();
  const rejectedConcernIds = new Set<number>();
  let anyFailed = false;
  let anyInvalid = false;
  let calibrated = 0;
  let calibratedConcerns = false;
  let synthesizedSuggestions = 0;
  let attachedProofs = 0;
  const shardVerifyModels: string[] = [];
  const verifyModelByIdx = new Map<number, string>();

  for (const outcome of outcomes) {
    if (outcome.status === "failed") anyFailed = true;
    if (outcome.status === "invalid") anyInvalid = true;
    if (
      outcome.resolvedModel !== undefined &&
      !shardVerifyModels.includes(outcome.resolvedModel)
    ) {
      shardVerifyModels.push(outcome.resolvedModel);
    }
    const shardVerdictModel = outcome.resolvedModel ?? verifyModel;
    calibrated += outcome.calibrated;
    calibratedConcerns = calibratedConcerns || outcome.calibratedConcerns;
    synthesizedSuggestions += outcome.synthesizedSuggestions;
    attachedProofs += outcome.attachedProofs;
    for (const [idx, f] of outcome.keptFindings) keptByIdx.set(idx, f);
    for (const idx of outcome.confirmedIds) {
      confirmedIds.add(idx);
      if (shardVerdictModel) verifyModelByIdx.set(idx, shardVerdictModel);
    }
    for (const idx of outcome.rejectedIds) {
      rejectedIds.add(idx);
      if (shardVerdictModel) verifyModelByIdx.set(idx, shardVerdictModel);
    }
    for (const [idx, duplicateOf] of outcome.duplicateOfByIdx) {
      duplicateOfByIdx.set(idx, duplicateOf);
    }
    for (const [idx, c] of outcome.keptConcerns) keptConcernsByIdx.set(idx, c);
    for (const idx of outcome.confirmedConcernIds) confirmedConcernIds.add(idx);
    for (const idx of outcome.rejectedConcernIds) rejectedConcernIds.add(idx);
  }
  const finalVerifyModels =
    shardVerifyModels.length > 0
      ? shardVerifyModels
      : verifyModel !== undefined
        ? [verifyModel]
        : [];
  const finalVerifyModel = finalVerifyModels[0];

  const kept: Finding[] = [];
  for (let i = 0; i < findings.length; i++) {
    const f = keptByIdx.get(i);
    if (f) kept.push(f);
  }
  const keptConcerns: Concern[] = [];
  for (let j = 0; j < concerns.length; j++) {
    const c = keptConcernsByIdx.get(j);
    if (c) keptConcerns.push(c);
  }

  const status: ReviewDiagnostics["verify"] = anyFailed
    ? "failed"
    : anyInvalid
      ? "invalid"
      : "passed";

  if (status === "passed") {
    req.logger.info("Verification pass", {
      before: totalCount,
      after: kept.length + keptConcerns.length,
      dropped: totalCount - kept.length - keptConcerns.length,
      calibrated,
      synthesizedSuggestions,
      attachedProofs,
      shards: shards.length,
      agentic: verifyAgentic,
      harness: verifyHarness.name,
      model: finalVerifyModel ?? "(harness default)",
    });
  }

  return {
    kept,
    keptByIdx,
    confirmedIds,
    rejectedIds,
    duplicateOfByIdx,
    keptConcerns,
    keptConcernsByIdx,
    confirmedConcernIds,
    rejectedConcernIds,
    calibratedConcerns,
    status,
    verifyModel: finalVerifyModel,
    verifyModels: finalVerifyModels,
    verifyModelByIdx,
    verifyHarness: verifyHarness.name,
  };
}

/** Default total character budget across all loaded skills. */
export const DEFAULT_MAX_SKILLS_TOTAL_CHARS = 48_000;
/** Default character budget for a single loaded SKILL.md document. */
export const DEFAULT_MAX_SKILL_CHARS = 12_000;
const SKILL_TRUNCATION_NOTICE = "\n... (truncated to skill budget)";

/**
 * Load skill docs from the checkout to fold into the reviewer. Each entry is a
 * path to a SKILL.md or a skill directory (SKILL.md is appended). Enforces
 * per-skill and total character budgets so PR-head docs cannot blow context
 * limits. Best-effort: a missing or escaping skill is warned and skipped.
 */
export function loadSkills(
  workdir: string,
  paths: readonly string[] | undefined,
  logger: Logger,
  opts?: {
    readonly maxTotalChars?: number;
    readonly maxSkillChars?: number;
  },
): string[] {
  const maxTotalChars = opts?.maxTotalChars ?? DEFAULT_MAX_SKILLS_TOTAL_CHARS;
  const maxSkillChars = opts?.maxSkillChars ?? DEFAULT_MAX_SKILL_CHARS;
  const out: string[] = [];
  let usedChars = 0;
  for (const p of paths ?? []) {
    const remainingTotal =
      maxTotalChars > 0 ? maxTotalChars - usedChars : Infinity;
    if (remainingTotal <= 0) {
      logger.warn(
        "Skill character budget exhausted; skipping remaining skills",
        {
          skill: p,
          maxTotalChars,
        },
      );
      break;
    }
    try {
      // Decide dir-vs-file first, then run the containment/realpath guard on the
      // final path actually read so a symlinked SKILL.md cannot escape the tree.
      const resolved = resolve(workdir, p);
      const isDir = existsSync(resolved) && statSync(resolved).isDirectory();
      const file = resolveWithin(workdir, isDir ? join(p, "SKILL.md") : p);
      if (basename(file) !== "SKILL.md") {
        throw new Error(`Skill "${p}" must be a directory or a SKILL.md file`);
      }
      const raw = readFileSync(file, "utf8");
      const perSkillCap = maxSkillChars > 0 ? maxSkillChars : Infinity;
      const cap = Math.min(perSkillCap, remainingTotal);
      let content = raw;
      if (raw.length > cap) {
        if (cap > SKILL_TRUNCATION_NOTICE.length + 20) {
          content = `${raw.slice(0, cap - SKILL_TRUNCATION_NOTICE.length)}${SKILL_TRUNCATION_NOTICE}`;
        } else if (remainingTotal <= SKILL_TRUNCATION_NOTICE.length + 20) {
          logger.warn(
            "Skill character budget exhausted; skipping remaining skills",
            { skill: p, maxTotalChars },
          );
          break;
        } else {
          content = raw.slice(0, cap);
        }
        logger.warn("Truncated skill to character budget", {
          skill: p,
          originalChars: raw.length,
          maxChars: cap,
        });
      }
      out.push(content);
      usedChars += content.length;
    } catch {
      logger.warn("Could not load skill; skipping", { skill: p });
    }
  }
  return out;
}

/**
 * Pick one representative resolved model for a multi-shard or multi-batch leg.
 * Prefer a resolved model matching the configured leg model so an isolated
 * fallback on shard/batch 1 does not relabel the entire leg as the fallback
 * model. When every shard/batch resolved to one model, return that model.
 */
function pickPrimaryResolvedModel(
  configuredModel: string | undefined,
  resolvedModels: readonly string[],
): string | undefined {
  if (resolvedModels.length === 0) return configuredModel;
  if (configuredModel) {
    const configuredNorm = normalizeModelId(configuredModel);
    const matchingConfigured = resolvedModels.find(
      (m) => normalizeModelId(m) === configuredNorm,
    );
    if (matchingConfigured) return matchingConfigured;
  }
  if (resolvedModels.length === 1) return resolvedModels[0];
  return configuredModel ?? resolvedModels[0];
}

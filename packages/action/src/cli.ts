#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  parse,
  relative,
  resolve,
  sep,
} from "node:path";

import {
  anchorLabel,
  analyzeRuleGraduationCandidates,
  assertAllowedEvalHarness,
  buildReplayDatasetJsonl,
  buildScorecard,
  collectLocalDiff,
  compareEvalReports,
  createPrefixPrewarmCoordinator,
  DEFAULT_PREWARM_WAIT_TIMEOUT_MS,
  createReviewRunCache,
  dedupeFindings,
  dismissStaleLoupeRequestChanges,
  fetchPullContext,
  findDuplicateEnsembleLeg,
  formatThreadsText,
  harvestPullRequestOutcomes,
  hasCacheEnabledDetectorLeg,
  isDegraded,
  listLoupeThreads,
  makeOctokit,
  parseReplayDatasetJsonl,
  produceLocalReview,
  renderEvalReportMarkdown,
  renderPrecedentsMarkdown,
  renderRuleGraduationMarkdown,
  renderScorecardMarkdown,
  parseSummaryRow,
  resolvePatchIdSkipMode,
  resolvePrewarmPrefix,
  reviewResultFromProduced,
  runReplayEval,
  runVerifiedFix,
  scorePredictionsJsonl,
  severityRank,
  type Concern,
  type EnsembleLegSpec,
  type EvalReport,
  type Finding,
  type FixFindingInput,
  type HarnessName,
  type PriorComments,
  type ProducedReview,
  type Profile,
  type PromptCacheRetention,
  type PromptLayout,
  type PullContext,
  type PullRef,
  type ReasoningEffort,
  type ReviewResult,
  type ReviewerFindings,
  type Severity,
} from "@loupe/core";
import type { Harness } from "@loupe/harness";
import { createRootLogger, shutdownLogger, type Logger } from "@loupe/logger";
import type { Octokit } from "@octokit/rest";
import { Command } from "commander";
import { z } from "zod";

import { resolveProviders } from "./config";
import { assertLocalCheckoutMatchesPr } from "./fix-guard";
import {
  resolveMcpAllowedProviderHosts,
  resolveMcpAllowedRepos,
  resolveMcpRootDir,
  resolveMcpVerifyCommand,
  runLoupeMcpStdio,
} from "./mcp";
import {
  asDirs,
  loadReviewers,
  loadSettings,
  parseAllowedProviderHosts,
  resolveAutoConfigPath,
  type LoupeSettings,
  type Reviewer,
} from "./reviewers";
import {
  formatResult,
  renderReview,
  resolveEnsembleAndVerifyHarnesses,
  resolveHarness,
  reviewPullRequest,
} from "./run";

/**
 * Where a CLI `--config` run dismisses stale `REQUEST_CHANGES` reviews.
 * A clean single-reviewer result cannot vouch for configured reviewers that
 * were filtered out (`--reviewer`) or have not run yet, so per-reviewer
 * dismissal is skipped then; multi-reviewer configs dismiss once, in the
 * aggregate pass, after every reviewer finished. Selecting the ONLY
 * configured reviewer with `--reviewer` covers the whole config, so it is not
 * a filtered run and dismisses normally.
 */
export function cliStaleDismissalPlan(input: {
  readonly configuredReviewers: number;
  readonly selectedReviewers: number;
  readonly scopeFiltered: boolean;
}): {
  readonly skipPerReviewer: boolean;
  readonly aggregate: boolean;
  readonly filtered: boolean;
} {
  const reviewerFiltered = input.selectedReviewers < input.configuredReviewers;
  return {
    skipPerReviewer: reviewerFiltered || input.configuredReviewers > 1,
    aggregate: input.configuredReviewers > 1,
    filtered: reviewerFiltered || input.scopeFiltered,
  };
}

/**
 * Head SHA for the single PR-wide stale-review dismissal pass after a
 * multi-reviewer CLI run, mirroring the orchestrator's final aggregate pass.
 * Returns `undefined` (no dismissal) unless the run covered every configured
 * reviewer (no `--reviewer`/`--dir` filter, not a dry run, no failures) and
 * every reviewer finished complete (not skipped), non-degraded, with zero
 * blockers, all at one reviewed head SHA.
 */
export function cliAggregateDismissalHeadSha(input: {
  readonly results: readonly ReviewResult[];
  readonly configuredReviewers: number;
  readonly failed: number;
  readonly filtered: boolean;
  readonly dryRun: boolean;
}): string | undefined {
  const { results } = input;
  if (
    input.filtered ||
    input.dryRun ||
    input.failed > 0 ||
    results.length === 0 ||
    results.length !== input.configuredReviewers
  ) {
    return undefined;
  }
  const heads = new Set<string>();
  const sweptHeads = new Set<string>();
  let anyStrandedClearedOrSwept = false;
  for (const r of results) {
    if (
      r.skipped !== undefined ||
      r.titleSkipped ||
      isDegraded(r.diagnostics)
    ) {
      return undefined;
    }
    const row = r.summaryBody ? parseSummaryRow(r.summaryBody) : undefined;
    if (
      r.requestedChanges ||
      r.inline.some((f) => f.severity === "blocker") ||
      r.overflow.some((f) => f.severity === "blocker") ||
      (r.concerns ?? []).some((c) => c.severity === "blocker") ||
      (r.demotedBy422 ?? []).some((f) => f.severity === "blocker") ||
      (row?.blockers ?? 0) > 0 ||
      (row?.unanchoredBlockers ?? 0) > 0
    ) {
      return undefined;
    }
    if (r.reviewedHeadSha) heads.add(r.reviewedHeadSha);
    if ((r.clearedThreadIds?.length ?? 0) > 0 || r.sweptStranded) {
      anyStrandedClearedOrSwept = true;
      if (r.sweptHeadSha) sweptHeads.add(r.sweptHeadSha);
    }
  }
  if (heads.size === 1) {
    const [head] = heads;
    return head;
  }
  if (heads.size === 0 && anyStrandedClearedOrSwept && sweptHeads.size === 1) {
    const [head] = sweptHeads;
    return head;
  }
  return undefined;
}

/**
 * Run the single aggregate stale-review dismissal pass after a multi-reviewer
 * CLI run (each reviewer ran with per-reviewer dismissal disabled). No-op
 * unless {@link cliAggregateDismissalHeadSha} approves the run. Dismissal
 * itself re-runs every fail-closed check (summaries, threads, provenance,
 * freshness) before each write.
 */
export async function runCliAggregateStaleDismissal(
  octokit: Parameters<typeof dismissStaleLoupeRequestChanges>[0],
  ref: PullRef,
  logger: Logger,
  input: Parameters<typeof cliAggregateDismissalHeadSha>[0] & {
    readonly scope?: string;
  },
  dismiss: typeof dismissStaleLoupeRequestChanges = dismissStaleLoupeRequestChanges,
): Promise<boolean> {
  const runHeadSha = cliAggregateDismissalHeadSha(input);
  if (!runHeadSha) {
    logger.info(
      "Skipping aggregate stale REQUEST_CHANGES dismissal: filtered, partial, degraded, or blocking run",
    );
    return false;
  }
  await dismiss(octokit, ref, logger, {
    runHeadSha,
    hasActiveBlockers: false,
    degraded: false,
    incomplete: false,
    requireSummary: true,
    ...(input.scope ? { scope: input.scope } : {}),
    inRunClearedThreadIds: new Set(
      input.results.flatMap((r) => r.clearedThreadIds ?? []),
    ),
  });
  return true;
}

const REASONING: readonly ReasoningEffort[] = ["low", "medium", "high"];
const PRIOR_COMMENTS: readonly PriorComments[] = ["resolve", "delete", "keep"];
const CACHE_RETENTIONS: readonly PromptCacheRetention[] = [
  "none",
  "short",
  "long",
];
const PROMPT_LAYOUTS: readonly PromptLayout[] = ["legacy", "shared-prefix"];

function parseCacheRetention(
  raw: string | undefined,
): PromptCacheRetention | undefined {
  if (raw === undefined) return undefined;
  if ((CACHE_RETENTIONS as readonly string[]).includes(raw)) {
    return raw as PromptCacheRetention;
  }
  throw new Error(
    `Invalid --cache-retention "${raw}". Use: ${CACHE_RETENTIONS.join(", ")}`,
  );
}

export function parsePromptLayout(
  raw: string | undefined,
): PromptLayout | undefined {
  if (raw === undefined) return undefined;
  if ((PROMPT_LAYOUTS as readonly string[]).includes(raw)) {
    return raw as PromptLayout;
  }
  throw new Error(
    `Invalid --prompt-layout "${raw}". Use: ${PROMPT_LAYOUTS.join(", ")}`,
  );
}

function parsePriorComments(
  raw: string | undefined,
): PriorComments | undefined {
  if (raw === undefined) return undefined;
  if ((PRIOR_COMMENTS as readonly string[]).includes(raw)) {
    return raw as PriorComments;
  }
  throw new Error(
    `Invalid --prior-comments "${raw}". Use: ${PRIOR_COMMENTS.join(", ")}`,
  );
}

function parseReasoning(raw: string): ReasoningEffort {
  if ((REASONING as readonly string[]).includes(raw))
    return raw as ReasoningEffort;
  throw new Error(`Invalid --reasoning "${raw}". Use: ${REASONING.join(", ")}`);
}

const PROFILES: readonly Profile[] = ["quiet", "chill", "assertive"];
const FORMATS = ["text", "json"] as const;
type OutputFormat = (typeof FORMATS)[number];
const SEVERITIES: readonly Severity[] = ["blocker", "warning", "nit"];

function parseProfile(raw: string): Profile {
  if ((PROFILES as readonly string[]).includes(raw)) return raw as Profile;
  throw new Error(`Invalid --profile "${raw}". Use: ${PROFILES.join(", ")}`);
}

function parseFormat(raw: string): OutputFormat {
  if ((FORMATS as readonly string[]).includes(raw)) return raw as OutputFormat;
  throw new Error(`Invalid --format "${raw}". Use: ${FORMATS.join(", ")}`);
}

function parseFailOn(raw: string | undefined): Severity | undefined {
  if (raw === undefined) return undefined;
  if ((SEVERITIES as readonly string[]).includes(raw)) return raw as Severity;
  throw new Error(`Invalid --fail-on "${raw}". Use: ${SEVERITIES.join(", ")}`);
}

/**
 * Stderr-only logger used when `--format json` is active so stdout stays pure
 * parseable JSON.
 */
function createStderrLogger(): Logger {
  const verbose = process.env.LOG_LEVEL?.toLowerCase() === "debug";
  const write = (
    level: string,
    message: string,
    props?: Record<string, unknown>,
  ): void => {
    const extra =
      props && Object.keys(props).length ? ` ${JSON.stringify(props)}` : "";
    process.stderr.write(`[${level}] ${message}${extra}\n`);
  };
  const logger: Logger = {
    debug: (m, p) => {
      if (verbose) write("debug", m, p);
    },
    info: (m, p) => {
      if (verbose) write("info", m, p);
    },
    warn: (m, p) => write("warn", m, p),
    error: (m, p) => write("error", m, p),
    child: () => logger,
  };
  return logger;
}

/** Read package version dynamically from packages/action/package.json. */
export function readPackageVersion(): string {
  try {
    const pkgUrl = new URL("../package.json", import.meta.url);
    const parsed = JSON.parse(readFileSync(pkgUrl, "utf8")) as {
      version?: unknown;
    };
    if (typeof parsed.version === "string" && parsed.version.length > 0) {
      return parsed.version;
    }
  } catch {
    // Fall through to default when package metadata is unavailable.
  }
  return "0.0.0";
}

/** Parse owner/repo/number from a GitHub PR URL or an owner/repo#N shorthand. */
export function parsePr(input: string): {
  owner: string;
  repo: string;
  pullNumber: number;
} {
  const trimmed = input.trim();
  const match =
    /github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)/.exec(trimmed) ??
    /^([^/\s]+)\/([^#\s]+)#(\d+)$/.exec(trimmed);
  const [, owner, repo, number] = match ?? [];
  if (owner && repo && number) {
    const pullNumber = Number(number);
    if (Number.isInteger(pullNumber) && pullNumber > 0) {
      return { owner, repo, pullNumber };
    }
  }
  throw new Error(
    `Could not parse PR "${input}". Use a PR URL or owner/repo#123.`,
  );
}

/** Parse owner/repo from a GitHub repo URL or an owner/repo shorthand. */
function parseRepo(input: string): { owner: string; repo: string } {
  const cleaned = input
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/, "");
  const match =
    /github\.com\/([^/]+)\/([^/]+)$/.exec(cleaned) ??
    /^([^/]+)\/([^/]+)$/.exec(cleaned);
  const [, owner, repo] = match ?? [];
  if (owner && repo) {
    return { owner, repo };
  }
  throw new Error(
    `Could not parse repository "${input}". Use owner/repo or a GitHub repo URL.`,
  );
}

type ScorecardFormat = "md" | "json";
const SCORECARD_FORMATS: readonly ScorecardFormat[] = ["md", "json"];

function parseScorecardFormat(raw: string): ScorecardFormat {
  if ((SCORECARD_FORMATS as readonly string[]).includes(raw)) {
    return raw as ScorecardFormat;
  }
  throw new Error(
    `Invalid --format "${raw}". Use: ${SCORECARD_FORMATS.join(", ")}`,
  );
}

const GH_AUTH_TOKEN_TIMEOUT_MS = 10_000;

/** GITHUB_TOKEN / GH_TOKEN env, else the gh CLI's token. */
export function resolveToken(
  explicit?: string,
  spawn: typeof spawnSync = spawnSync,
): string {
  if (explicit) return explicit;
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  if (process.env.GH_TOKEN) return process.env.GH_TOKEN;
  const res = spawn("gh", ["auth", "token"], {
    encoding: "utf8",
    timeout: GH_AUTH_TOKEN_TIMEOUT_MS,
  });
  const token =
    res.status === 0 && typeof res.stdout === "string" ? res.stdout.trim() : "";
  if (!token) {
    throw new Error(
      "No token: set GITHUB_TOKEN or GH_TOKEN, pass --token, or run `gh auth login`.",
    );
  }
  return token;
}

export type CliReviewerOverrideInput = {
  readonly reviewer: Reviewer;
  readonly settings: LoupeSettings;
  readonly cli: {
    readonly harness?: string;
    readonly model?: string;
    readonly reasoning?: string;
    readonly profile?: string;
    readonly dir?: string;
    readonly maxTurns?: number;
    readonly maxComments?: number;
    readonly priorComments?: string;
    readonly verify: boolean;
    readonly verifyExplicit: boolean;
    readonly agentic: boolean;
    readonly agenticExplicit: boolean;
    readonly promptCache: boolean;
    readonly promptCacheExplicit: boolean;
    readonly cacheRetention?: string;
    readonly promptLayout?: string;
    readonly prewarmPrefix?: boolean;
    readonly prewarmPrefixExplicit?: boolean;
    readonly explicitEnsemble?: readonly string[];
    readonly skills?: readonly string[];
  };
  readonly base: {
    readonly harnessName: string;
    readonly model: string;
    readonly reasoning?: ReasoningEffort;
    readonly profile: Profile;
    readonly dirs?: readonly string[];
    readonly maxTurns?: number;
    readonly maxComments?: number;
    readonly priorComments?: PriorComments;
    readonly cacheRetention?: PromptCacheRetention;
    readonly promptLayout?: PromptLayout;
    readonly prewarmPrefix?: boolean;
    readonly prewarmWaitTimeoutMs?: number;
    readonly ensembleModels?: readonly (
      | string
      | {
          readonly model: string;
          readonly harness?: "whip" | "pi" | "claude" | "codex";
          readonly reasoning?: ReasoningEffort;
          readonly maxTurns?: number;
          readonly compactionMaxTokens?: number;
          readonly cacheRetention?: PromptCacheRetention;
        }
    )[];
  };
};

function overrideEnsembleHarness(
  models: readonly EnsembleLegSpec[] | undefined,
  explicitHarness: string | undefined,
): readonly EnsembleLegSpec[] | undefined {
  if (!models || !explicitHarness) return models;
  return models.map((leg) =>
    typeof leg === "string" || leg.harness === undefined
      ? leg
      : { ...leg, harness: explicitHarness as HarnessName },
  );
}

/**
 * Resolve effective per-reviewer options for `loupe review --config`.
 * Explicit CLI flags override reviewer and top-level `.loupe.json` defaults;
 * skills from CLI are merged with the reviewer's configured skills.
 */
export function resolveCliReviewerOptions({
  reviewer: r,
  settings,
  cli,
  base,
}: CliReviewerOverrideInput) {
  const mergedSkills = [
    ...new Set([...(r.skills ?? []), ...(cli.skills ?? [])]),
  ];
  const explicitDirs = asDirs(cli.dir);
  const rawEnsemble =
    cli.explicitEnsemble ??
    (cli.model === undefined ? (r.ensemble ?? base.ensembleModels) : undefined);
  return {
    harnessName: cli.harness ?? r.harness ?? base.harnessName,
    reviewerName: r.name,
    guidance: r.guidance,
    include: r.include,
    exclude: r.exclude,
    whenChanged: r.whenChanged,
    agentic: cli.agenticExplicit ? cli.agentic : (r.agentic ?? true),
    model: cli.model ?? r.model ?? base.model,
    reasoning: cli.reasoning
      ? parseReasoning(cli.reasoning)
      : r.reasoning
        ? parseReasoning(r.reasoning)
        : base.reasoning,
    profile: cli.profile
      ? parseProfile(cli.profile)
      : (r.profile ?? base.profile),
    verify: cli.verifyExplicit
      ? cli.verify
      : (r.verify ?? settings.verify ?? true),
    verifyHarnessName:
      cli.harness && (r.verifyHarness ?? settings.verifyHarness) !== undefined
        ? (cli.harness as HarnessName)
        : (r.verifyHarness ?? settings.verifyHarness),
    verifyModel: r.verifyModel ?? settings.verifyModel,
    verifyReasoning: r.verifyReasoning ?? settings.verifyReasoning,
    verifyMaxTurns: r.verifyMaxTurns ?? settings.verifyMaxTurns,
    verifyRouting: r.verifyRouting ?? settings.verifyRouting,
    skipUnanimousVerifyForNonBlockers:
      r.skipUnanimousVerifyForNonBlockers ??
      settings.skipUnanimousVerifyForNonBlockers,
    repairModel: r.repairModel ?? settings.repairModel,
    pathInstructions: r.pathInstructions,
    precedentsText: r.precedentsText ?? settings.precedentsText,
    hotspots: r.hotspots ?? settings.hotspots,
    incidentMemoryText: r.incidentMemoryText ?? settings.incidentMemoryText,
    ensembleModels: overrideEnsembleHarness(rawEnsemble, cli.harness),
    skills: mergedSkills.length > 0 ? mergedSkills : undefined,
    maxTurns: cli.maxTurns ?? r.maxTurns ?? base.maxTurns,
    compactionMaxTokens: r.compactionMaxTokens ?? settings.compactionMaxTokens,
    maxComments: cli.maxComments ?? r.maxComments ?? base.maxComments,
    inlineDiffMaxChars: r.inlineDiffMaxChars ?? settings.inlineDiffMaxChars,
    sharding: r.sharding ?? settings.sharding,
    incremental: (() => {
      const configured =
        r.incremental?.patchIdSkip ?? settings.incremental?.patchIdSkip;
      const envOverride = process.env["LOUPE_PATCH_ID_SKIP"];
      if (configured === undefined && !envOverride?.trim()) return undefined;
      return {
        patchIdSkip: resolvePatchIdSkipMode(
          configured !== undefined ? { patchIdSkip: configured } : undefined,
          envOverride,
        ),
      };
    })(),
    priorComments: cli.priorComments
      ? parsePriorComments(cli.priorComments)
      : (r.priorComments ?? base.priorComments),
    procedure: r.procedure ?? settings.procedure,
    promptCache: cli.promptCacheExplicit
      ? cli.promptCache
      : (r.promptCache ?? settings.promptCache),
    cacheRetention: cli.cacheRetention
      ? parseCacheRetention(cli.cacheRetention)
      : (r.cacheRetention ?? base.cacheRetention),
    cacheRetentionOverride: parseCacheRetention(cli.cacheRetention),
    promptLayout: cli.promptLayout
      ? parsePromptLayout(cli.promptLayout)
      : (r.promptLayout ?? base.promptLayout),
    prewarmPrefix: cli.prewarmPrefixExplicit
      ? cli.prewarmPrefix
      : (r.prewarmPrefix ?? base.prewarmPrefix),
    prewarmWaitTimeoutMs:
      r.prewarmWaitTimeoutMs ?? settings.prewarmWaitTimeoutMs,
    dirs: explicitDirs ?? r.dirs ?? base.dirs,
  };
}

export function parseCliEnsemble(
  raw: string | undefined,
): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  const models = raw
    .split(",")
    .map((m) => m.trim())
    .filter(Boolean);
  if (models.length < 2) {
    throw new Error(
      `Invalid --ensemble "${raw}": at least 2 models are required`,
    );
  }
  const dup = findDuplicateEnsembleLeg(models);
  if (dup) {
    throw new Error(
      `Invalid --ensemble "${raw}": duplicate canonical model "${dup.canonicalModel}"`,
    );
  }
  return models;
}

export type CliReviewCheckoutInput = {
  readonly octokit: Pick<Octokit, "pulls">;
  readonly owner: string;
  readonly repo: string;
  readonly pullNumber: number;
  readonly workdir: string;
  readonly anyAgentic: boolean;
  readonly checkCheckout?: typeof assertLocalCheckoutMatchesPr;
};

/**
 * Verify that `workdir` matches the target PR repo and head SHA before running
 * an agentic `loupe review <pr>`. Diff-only (`--no-agentic`) reviews do not
 * require a local checkout and force `checkoutValid: false` so core never reads
 * local files from an unverified working directory.
 */
export async function resolveCliReviewCheckout(
  input: CliReviewCheckoutInput,
): Promise<{
  readonly checkoutValid: boolean;
  readonly verifiedHeadSha?: string;
}> {
  if (!input.anyAgentic) {
    return { checkoutValid: false };
  }
  const { data: prData } = await input.octokit.pulls.get({
    owner: input.owner,
    repo: input.repo,
    pull_number: input.pullNumber,
  });
  const check = input.checkCheckout ?? assertLocalCheckoutMatchesPr;
  check({
    workdir: input.workdir,
    owner: input.owner,
    repo: input.repo,
    pullNumber: input.pullNumber,
    expectedHeadSha: prData.head.sha,
    expectedHeadRef: prData.head.ref,
    action: "review",
  });
  return { checkoutValid: true, verifiedHeadSha: prData.head.sha };
}

export type CliReviewRunEntry = {
  readonly label?: string;
  readonly agentic: boolean;
  readonly run: (
    checkoutValid: boolean,
    verifiedHeadSha?: string,
    prefetchedPull?: PullContext,
  ) => Promise<ReviewResult>;
};

/**
 * Gate CLI PR review execution behind {@link resolveCliReviewCheckout} so a
 * mismatched or unrelated `--workdir` fails closed before any harness is
 * resolved or invoked.
 */
export async function executeCliReview(input: {
  readonly octokit: Pick<Octokit, "pulls">;
  readonly owner: string;
  readonly repo: string;
  readonly pullNumber: number;
  readonly workdir: string;
  readonly entries: readonly CliReviewRunEntry[];
  readonly checkCheckout?: typeof assertLocalCheckoutMatchesPr;
  /** Optional shared PullContext fetcher invoked once after checkout checks. */
  readonly fetchPull?: () => Promise<PullContext | undefined>;
  readonly onResult?: (result: ReviewResult, label?: string) => void;
  readonly onError?: (err: unknown, label?: string) => void;
}): Promise<{
  readonly checkoutValid: boolean;
  readonly verifiedHeadSha?: string;
  readonly failed: number;
}> {
  const anyAgentic = input.entries.some((entry) => entry.agentic);
  const { checkoutValid, verifiedHeadSha } = await resolveCliReviewCheckout({
    octokit: input.octokit,
    owner: input.owner,
    repo: input.repo,
    pullNumber: input.pullNumber,
    workdir: input.workdir,
    anyAgentic,
    checkCheckout: input.checkCheckout,
  });

  const prefetchedPull = input.fetchPull ? await input.fetchPull() : undefined;

  const invoke = (entry: CliReviewRunEntry): Promise<ReviewResult> =>
    prefetchedPull !== undefined
      ? entry.run(checkoutValid, verifiedHeadSha, prefetchedPull)
      : entry.run(checkoutValid, verifiedHeadSha);

  if (input.entries.length === 1 && !input.entries[0]?.label) {
    const entry = input.entries[0];
    if (entry) {
      const result = await invoke(entry);
      input.onResult?.(result);
    }
    return { checkoutValid, verifiedHeadSha, failed: 0 };
  }

  let failed = 0;
  for (const entry of input.entries) {
    try {
      const result = await invoke(entry);
      input.onResult?.(result, entry.label);
    } catch (err) {
      failed++;
      input.onError?.(err, entry.label);
    }
  }
  return { checkoutValid, verifiedHeadSha, failed };
}

export function resolveEvalConfigPath(
  configPath: string,
  repoDir: string,
  cwd: string = process.cwd(),
): string {
  if (isAbsolute(configPath)) return configPath;
  const fromCwd = resolve(cwd, configPath);
  if (existsSync(fromCwd)) return fromCwd;
  return resolve(repoDir, configPath);
}

type GitCheckoutRootResult =
  | { readonly kind: "root"; readonly path: string }
  | { readonly kind: "not-repo" }
  | { readonly kind: "error" };

const GIT_NOT_A_REPO_RE =
  /not a git repository \(or any (?:of the parent directories|parent up to mount point)/i;

function resolveGitCheckoutRoot(dir: string): GitCheckoutRootResult {
  const res = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: resolve(dir),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 5_000,
  });
  if (!res.error && res.status === 0) {
    const root = res.stdout.replace(/\r?\n$/, "");
    return root.length > 0 ? { kind: "root", path: root } : { kind: "error" };
  }
  if (
    !res.error &&
    res.status === 128 &&
    GIT_NOT_A_REPO_RE.test(res.stderr ?? "")
  ) {
    return { kind: "not-repo" };
  }
  return { kind: "error" };
}

const DOTENV_ALLOWED_HOSTS_ASSIGNMENT_RE =
  /^\s*(?:export\s+)?["']?LOUPE_ALLOWED_PROVIDER_HOSTS["']?\s*=/im;

function getBunAutoLoadedDotenvFiles(dir: string): string[] {
  const names = new Set<string>([
    ".env",
    ".env.local",
    ".env.development",
    ".env.development.local",
    ".env.production",
    ".env.production.local",
    ".env.test",
    ".env.test.local",
  ]);
  const nodeEnv = process.env.NODE_ENV?.trim();
  if (nodeEnv && !nodeEnv.includes("/") && !nodeEnv.includes("\\")) {
    names.add(`.env.${nodeEnv}`);
    names.add(`.env.${nodeEnv}.local`);
  }
  return [...names].map((name) => join(dir, name));
}

function checkoutDefinesAllowedProviderHosts(dirs: readonly string[]): boolean {
  const checkedDirs = new Set<string>();
  for (const dir of dirs) {
    const resolvedDir = resolve(dir);
    if (checkedDirs.has(resolvedDir)) continue;
    checkedDirs.add(resolvedDir);
    for (const candidate of getBunAutoLoadedDotenvFiles(resolvedDir)) {
      let st: ReturnType<typeof statSync>;
      try {
        st = statSync(candidate);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") continue;
        // Fail closed on unexpected stat errors (e.g. EACCES / ELOOP).
        return true;
      }
      if (!st.isFile()) continue;
      try {
        const raw = readFileSync(candidate, "utf8").replace(/^\uFEFF/, "");
        if (DOTENV_ALLOWED_HOSTS_ASSIGNMENT_RE.test(raw)) {
          return true;
        }
      } catch {
        // Fail closed if a present .env* file cannot be read cleanly.
        return true;
      }
    }
  }
  return false;
}

const LINUX_PROC_FD_PATH_RE = /^\/proc\/(?:self|\d+)(?:\/task\/\d+)?\/fd\/\d+$/;
const LINUX_PROC_PIPE_TARGET_RE = /^pipe:\[\d+\]$/;

function isLinuxProcFdPipeLink(entry: string, target: string): boolean {
  return (
    LINUX_PROC_FD_PATH_RE.test(entry) && LINUX_PROC_PIPE_TARGET_RE.test(target)
  );
}

function canonicalizeWorkdir(workdir: string): string | undefined {
  const realpathFn =
    typeof realpathSync.native === "function"
      ? realpathSync.native
      : realpathSync;
  try {
    return realpathFn(workdir);
  } catch {
    return undefined;
  }
}

function inspectSymlinkTraversal(path: string):
  | {
      readonly parents: readonly string[];
      readonly isProcFdPipe: boolean;
    }
  | undefined {
  const parts = (p: string) =>
    p.slice(parse(p).root.length).split(sep === "\\" ? /[\\/]+/ : /\/+/);
  const pending = parts(path);
  let dir = parse(path).root || process.cwd();
  const parents: string[] = [];
  let isProcFdPipe = false;
  try {
    while (pending.length) {
      const part = pending.shift();
      if (!part || part === ".") continue;
      const entry = join(dir, part);
      const stat = lstatSync(entry);
      if (!stat.isSymbolicLink()) {
        if (pending.length && !stat.isDirectory()) return undefined;
        dir = entry;
        continue;
      }
      // Expand one hop at a time so neither a chain nor a later ".." can
      // hide a link in the checkout. Bound cycles as on Linux.
      if (parents.length >= 40) return undefined;
      parents.push(dir);
      const target = readlinkSync(entry);
      // On Linux, process substitution (`<(...)`) and piped `/dev/stdin`
      // terminate at `/proc/<pid>/fd/<n>` -> `pipe:[<ino>]`, which is a
      // kernel pseudo-name rather than a relative filesystem path.
      if (
        !pending.some((p) => p && p !== ".") &&
        isLinuxProcFdPipeLink(entry, target)
      ) {
        isProcFdPipe = true;
        break;
      }
      dir = parse(target).root || dir;
      pending.unshift(...parts(target));
    }
  } catch {
    return undefined;
  }
  return { parents, isProcFdPipe };
}

/** Directories controlling each traversed link, or undefined on inspection failure. */
export function symlinkParents(path: string): readonly string[] | undefined {
  return inspectSymlinkTraversal(path)?.parents;
}

export function isPathInsideDir(
  dir: string,
  targetPath: string,
  opts?: { readonly caseInsensitive?: boolean },
): boolean {
  const resolvedDir = resolve(dir);
  const resolvedTarget = resolve(targetPath);
  const caseInsensitive =
    opts?.caseInsensitive ??
    (process.platform === "darwin" || process.platform === "win32");
  const normalizeForCompare = (p: string): string =>
    caseInsensitive ? p.toLowerCase() : p;
  const contains = (parent: string, child: string): boolean => {
    const rel = relative(
      normalizeForCompare(parent),
      normalizeForCompare(child),
    );
    return (
      rel === "" ||
      (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
    );
  };
  if (contains(resolvedDir, resolvedTarget)) return true;

  const realpathFn =
    typeof realpathSync.native === "function"
      ? realpathSync.native
      : realpathSync;

  let realDir: string;
  let realTarget: string;
  try {
    realDir = realpathFn(dir);
    realTarget = realpathFn(targetPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return false;
    }
    // Fail closed on unexpected filesystem errors (e.g. ELOOP / EACCES).
    return true;
  }

  if (!isAbsolute(realTarget)) {
    if (inspectSymlinkTraversal(targetPath)?.isProcFdPipe) {
      return false;
    }
    // Fail closed if realpath returns an unexpected non-absolute pseudo-path.
    return true;
  }

  if (contains(realDir, realTarget)) return true;

  // Catch case-insensitive mounts on Linux and filesystem aliases by walking
  // realTarget's ancestors and matching (dev, ino) against realDir.
  try {
    const dirStat = statSync(realDir, { bigint: true });
    if (dirStat.ino !== 0n) {
      let cursor = realTarget;
      for (;;) {
        const st = statSync(cursor, { bigint: true });
        if (st.dev === dirStat.dev && st.ino === dirStat.ino) {
          return true;
        }
        const parent = dirname(cursor);
        if (parent === cursor) break;
        cursor = parent;
      }
    }
  } catch {
    return true;
  }
  return false;
}

export type LoadCliSettingsOptions = {
  readonly explicitConfig?: string;
  readonly workdir: string;
  /** Working directory used to detect Bun auto-loaded `.env*` files (defaults to `process.cwd()`). */
  readonly cwd?: string;
  /**
   * When true, `workdir` is a checked-out PR head (e.g. `loupe fix <pr>`), so
   * any config resolving inside `workdir` (whether auto-discovered or passed
   * via `--config`) is guarded fail-closed with `WhipGuard`. When false,
   * auto-discovered repo configs are still guarded while an explicit `--config`
   * is treated as operator-chosen.
   */
  readonly prCheckout?: boolean;
  readonly allowedProviderHosts?: readonly string[];
  readonly logger: Logger;
};

/**
 * Load `.loupe.json` / `.loupe/config.json` settings for CLI commands that
 * operate on a repository checkout (`loupe fix`, `loupe local`). Auto-discovered
 * repo configs and any config inside a verified PR checkout always pass a
 * fail-closed `WhipGuard` built from `--allowed-provider-hosts` or
 * `LOUPE_ALLOWED_PROVIDER_HOSTS` (refusing env values tainted by checkout
 * `.env*` files that Bun auto-loads).
 */
export function loadCliSettings(opts: LoadCliSettingsOptions): {
  readonly configPath: string | undefined;
  readonly settings: LoupeSettings;
} {
  const isAutoDiscovered = opts.explicitConfig === undefined;
  const configPath = isAutoDiscovered
    ? resolveAutoConfigPath(opts.workdir)
    : opts.explicitConfig || undefined;
  if (!configPath) {
    return { configPath: undefined, settings: {} };
  }

  const requireWhipGuard =
    isAutoDiscovered ||
    (opts.prCheckout === true && isPathInsideDir(opts.workdir, configPath));
  if (!requireWhipGuard) {
    return { configPath, settings: loadSettings(configPath) };
  }

  let allowedProviderHosts: readonly string[];
  if (opts.allowedProviderHosts !== undefined) {
    allowedProviderHosts = opts.allowedProviderHosts;
  } else {
    const envHosts = parseAllowedProviderHosts(
      process.env.LOUPE_ALLOWED_PROVIDER_HOSTS,
    );
    if (
      envHosts.length > 0 &&
      checkoutDefinesAllowedProviderHosts([
        opts.cwd ?? process.cwd(),
        opts.workdir,
      ])
    ) {
      opts.logger.warn(
        "Ignoring LOUPE_ALLOWED_PROVIDER_HOSTS from process.env because a checkout .env* file defines it; pass --allowed-provider-hosts on the CLI instead.",
      );
      allowedProviderHosts = [];
    } else {
      allowedProviderHosts = envHosts;
    }
  }
  return {
    configPath,
    settings: loadSettings(configPath, {
      allowedProviderHosts,
      logger: opts.logger,
    }),
  };
}

export type LoadEvalCliSettingsOptions = {
  readonly explicitConfig?: string;
  readonly repoDir: string;
  /** Working directory used to detect Bun auto-loaded `.env*` files (defaults to `process.cwd()`). */
  readonly cwd?: string;
  readonly allowedProviderHosts?: readonly string[];
  readonly logger: Logger;
};

/**
 * Load `.loupe.json` / `.loupe/config.json` settings for `loupe eval --config`.
 * Any config resolving inside `--repo-dir` or `cwd` (or any run that supplies
 * `--allowed-provider-hosts`) enforces fail-closed `ProviderGuard` (`WhipGuard`)
 * with checkout `.env*` taint protection so contributor-controlled configs
 * cannot redirect operator provider API keys to arbitrary hosts.
 */
export function loadEvalCliSettings(opts: LoadEvalCliSettingsOptions): {
  readonly configPath: string | undefined;
  readonly settings: LoupeSettings;
} {
  if (!opts.explicitConfig) {
    return { configPath: undefined, settings: {} };
  }
  const cwd = opts.cwd ?? process.cwd();
  const configPath = resolveEvalConfigPath(
    opts.explicitConfig,
    opts.repoDir,
    cwd,
  );
  const rawFromCwd = isAbsolute(opts.explicitConfig)
    ? opts.explicitConfig
    : `${resolve(cwd)}${sep}${opts.explicitConfig}`;
  const rawConfigPath =
    isAbsolute(opts.explicitConfig) || existsSync(rawFromCwd)
      ? rawFromCwd
      : `${resolve(opts.repoDir)}${sep}${opts.explicitConfig}`;
  const realpathFn =
    typeof realpathSync.native === "function"
      ? realpathSync.native
      : realpathSync;
  let resolvedConfigPath = configPath;
  let canonicalConfigPath = configPath;
  let canonicalizationFailed = false;
  try {
    canonicalConfigPath = realpathFn(rawConfigPath);
    const parentReal = realpathFn(dirname(rawConfigPath));
    resolvedConfigPath = join(parentReal, basename(rawConfigPath));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      canonicalizationFailed = true;
    }
  }
  const checkoutDirs: string[] = [opts.repoDir, cwd];
  let gitDiscoveryFailed = false;
  for (const dir of [opts.repoDir, cwd]) {
    const gitRes = resolveGitCheckoutRoot(dir);
    if (gitRes.kind === "root") {
      checkoutDirs.push(gitRes.path);
    } else if (gitRes.kind === "error") {
      gitDiscoveryFailed = true;
    }
  }
  const inCheckout =
    gitDiscoveryFailed ||
    canonicalizationFailed ||
    checkoutDirs.some(
      (dir) =>
        isPathInsideDir(dir, rawConfigPath) ||
        isPathInsideDir(dir, configPath) ||
        isPathInsideDir(dir, resolvedConfigPath) ||
        isPathInsideDir(dir, canonicalConfigPath),
    );
  const requireProviderGuard =
    inCheckout || opts.allowedProviderHosts !== undefined;
  if (!requireProviderGuard) {
    return {
      configPath: resolvedConfigPath,
      settings: loadSettings(resolvedConfigPath),
    };
  }

  let allowedProviderHosts: readonly string[];
  if (opts.allowedProviderHosts !== undefined) {
    allowedProviderHosts = opts.allowedProviderHosts;
  } else {
    const envHosts = parseAllowedProviderHosts(
      process.env.LOUPE_ALLOWED_PROVIDER_HOSTS,
    );
    if (
      envHosts.length > 0 &&
      checkoutDefinesAllowedProviderHosts(checkoutDirs)
    ) {
      opts.logger.warn(
        "Ignoring LOUPE_ALLOWED_PROVIDER_HOSTS from process.env because a checkout .env* file defines it; pass --allowed-provider-hosts on the CLI instead.",
      );
      allowedProviderHosts = [];
    } else {
      allowedProviderHosts = envHosts;
    }
  }
  return {
    configPath: resolvedConfigPath,
    settings: loadSettings(resolvedConfigPath, {
      allowedProviderHosts,
      logger: opts.logger,
    }),
  };
}

export type LocalSpec = {
  readonly label: string;
  readonly run: () => Promise<ProducedReview>;
};

export function buildLocalReviewerSpecs(params: {
  readonly reviewers: readonly Reviewer[];
  readonly settings: LoupeSettings;
  readonly diff: Parameters<typeof produceLocalReview>[0]["diff"];
  readonly workdir: string;
  readonly conventionPaths: readonly string[];
  readonly explicitDirs?: readonly string[];
  readonly dirs?: readonly string[];
  readonly harnessName: string;
  readonly explicitHarness?: string;
  readonly explicitModel?: string;
  readonly model: string;
  readonly explicitReasoning?: string;
  readonly reasoning?: ReasoningEffort;
  readonly explicitProfile?: string;
  readonly profile: Profile;
  readonly verify: boolean;
  readonly verifyExplicit: boolean;
  readonly agentic: boolean;
  readonly agenticExplicit: boolean;
  readonly explicitCacheRetention?: PromptCacheRetention;
  readonly explicitPromptLayout?: PromptLayout;
  readonly explicitPrewarmPrefix?: boolean;
  readonly verifyCommand?: string;
  readonly runCache: ReturnType<typeof createReviewRunCache>;
  readonly logger: Logger;
  readonly resolveOne: (
    harnessName: string,
  ) => Promise<{ harness: Harness; harnessEnv: Record<string, string> }>;
  readonly produce?: typeof produceLocalReview;
}): LocalSpec[] {
  const produce = params.produce ?? produceLocalReview;
  const resolvedConfigs = params.reviewers.map((r, index) => {
    const promptLayout =
      params.explicitPromptLayout ??
      r.promptLayout ??
      params.settings.promptLayout;
    const prewarmPrefix =
      params.explicitPrewarmPrefix ??
      r.prewarmPrefix ??
      params.settings.prewarmPrefix;
    const promptCache = r.promptCache ?? params.settings.promptCache;
    const cacheRetention =
      params.explicitCacheRetention ??
      r.cacheRetention ??
      params.settings.cacheRetention;
    const ensembleModels =
      params.explicitModel === undefined
        ? (r.ensemble ?? params.settings.ensemble)
        : undefined;
    const prewarmEnabled =
      resolvePrewarmPrefix(promptLayout, prewarmPrefix) &&
      hasCacheEnabledDetectorLeg({
        promptCache,
        cacheRetention,
        cacheRetentionOverride: params.explicitCacheRetention,
        ensembleModels,
      });
    return {
      r,
      participantId: String(index),
      promptLayout,
      prewarmPrefix,
      promptCache,
      cacheRetention,
      prewarmEnabled,
    };
  });
  const prewarmIds = resolvedConfigs
    .filter((entry) => entry.prewarmEnabled)
    .map((entry) => entry.participantId);
  const prewarmTimeoutMs = resolvedConfigs
    .filter((entry) => entry.prewarmEnabled)
    .reduce<number | undefined>((acc, { r }) => {
      const v = r.prewarmWaitTimeoutMs ?? params.settings.prewarmWaitTimeoutMs;
      const effective =
        v === undefined || v <= 0 ? DEFAULT_PREWARM_WAIT_TIMEOUT_MS : v;
      return acc === undefined ? effective : Math.max(acc, effective);
    }, undefined);
  const prewarmCoordinator =
    prewarmIds.length >= 2
      ? createPrefixPrewarmCoordinator(prewarmIds, {
          logger: params.logger,
          ...(prewarmTimeoutMs !== undefined ? { prewarmTimeoutMs } : {}),
        })
      : undefined;
  const coordinatedRunCache = prewarmCoordinator
    ? { ...params.runCache, prewarmCoordinator }
    : params.runCache;
  return resolvedConfigs.map(
    ({
      r,
      participantId,
      promptLayout,
      prewarmPrefix,
      promptCache,
      cacheRetention,
      prewarmEnabled,
    }) => {
      const reviewerHarnessName =
        params.explicitHarness ?? r.harness ?? params.harnessName;
      const verify = params.verifyExplicit
        ? params.verify
        : (r.verify ?? params.settings.verify ?? true);
      return {
        label: r.name,
        run: async () => {
          try {
            const resolved = await resolveEnsembleAndVerifyHarnesses({
              defaultHarnessName: reviewerHarnessName,
              verify,
              verifyHarnessName:
                params.explicitHarness &&
                (r.verifyHarness ?? params.settings.verifyHarness) !== undefined
                  ? (params.explicitHarness as HarnessName)
                  : (r.verifyHarness ?? params.settings.verifyHarness),
              ensembleModels:
                params.explicitModel === undefined
                  ? overrideEnsembleHarness(
                      r.ensemble ?? params.settings.ensemble,
                      params.explicitHarness,
                    )
                  : undefined,
              cacheRetentionOverride: params.explicitCacheRetention,
              resolveOne: params.resolveOne,
            });
            return await produce({
              diff: params.diff,
              harness: resolved.harness,
              harnessEnv: resolved.harnessEnv,
              workdir: params.workdir,
              whipConfig: params.settings.pi ?? params.settings.whip,
              conventionPaths: params.conventionPaths,
              dirs: params.explicitDirs ?? r.dirs ?? params.dirs,
              reviewerName: r.name,
              guidance: r.guidance,
              include: r.include,
              exclude: r.exclude,
              whenChanged: r.whenChanged,
              agentic: params.agenticExplicit
                ? params.agentic
                : (r.agentic ?? true),
              model: params.explicitModel ?? r.model ?? params.model,
              reasoning: params.explicitReasoning
                ? params.reasoning
                : r.reasoning
                  ? parseReasoning(r.reasoning)
                  : params.reasoning,
              profile: params.explicitProfile
                ? params.profile
                : (r.profile ?? params.profile),
              verify,
              verifyHarness: resolved.verifyHarness,
              verifyHarnessEnv: resolved.verifyHarnessEnv,
              verifyModel: r.verifyModel ?? params.settings.verifyModel,
              verifyReasoning:
                r.verifyReasoning ?? params.settings.verifyReasoning,
              verifyMaxTurns:
                r.verifyMaxTurns ?? params.settings.verifyMaxTurns,
              verifyRouting: r.verifyRouting ?? params.settings.verifyRouting,
              skipUnanimousVerifyForNonBlockers:
                r.skipUnanimousVerifyForNonBlockers ??
                params.settings.skipUnanimousVerifyForNonBlockers,
              repairModel: r.repairModel ?? params.settings.repairModel,
              // Boolean opt-out only: the command string never comes from config.
              verifyCommand:
                r.verifyCommand === false ? undefined : params.verifyCommand,
              pathInstructions: r.pathInstructions,
              precedentsText:
                r.precedentsText ?? params.settings.precedentsText,
              hotspots: r.hotspots ?? params.settings.hotspots,
              incidentMemoryText:
                r.incidentMemoryText ?? params.settings.incidentMemoryText,
              ensembleModels: resolved.ensembleModels,
              skills: r.skills,
              timezone: params.settings.timezone ?? "UTC",
              maxTurns: r.maxTurns ?? params.settings.maxTurns,
              compactionMaxTokens:
                r.compactionMaxTokens ?? params.settings.compactionMaxTokens,
              maxComments: r.maxComments ?? params.settings.maxComments,
              inlineDiffMaxChars:
                r.inlineDiffMaxChars ?? params.settings.inlineDiffMaxChars,
              sharding: r.sharding ?? params.settings.sharding,
              procedure: r.procedure ?? params.settings.procedure,
              promptCache,
              cacheRetention,
              promptLayout,
              prewarmPrefix,
              prewarmWaitTimeoutMs:
                r.prewarmWaitTimeoutMs ?? params.settings.prewarmWaitTimeoutMs,
              ...(prewarmCoordinator && prewarmEnabled
                ? { prewarmParticipantId: participantId }
                : {}),
              runCache: coordinatedRunCache,
              logger: params.logger,
            });
          } finally {
            if (prewarmCoordinator && prewarmEnabled) {
              prewarmCoordinator.leave(participantId);
            }
          }
        },
      };
    },
  );
}

export type LocalFindingEntry = Finding & {
  readonly reviewer: string;
  readonly capped?: boolean;
};

export type LocalConcernEntry = Concern & {
  readonly reviewer: string;
};

/** Format local review findings and PR-level concerns for terminal output. */
export function formatLocalReviewText(input: {
  readonly baseRef: string;
  readonly headSha: string;
  readonly fileCount: number;
  readonly counts: {
    readonly blocker: number;
    readonly warning: number;
    readonly nit: number;
    readonly total: number;
  };
  readonly reviewers: readonly (
    | { readonly name: string; readonly ok: true; readonly summary: string }
    | { readonly name: string; readonly ok: false; readonly error: string }
  )[];
  readonly findings: readonly LocalFindingEntry[];
  readonly concerns: readonly LocalConcernEntry[];
}): string {
  const lines: string[] = [
    `Local review (base=${input.baseRef}, head=${input.headSha.slice(0, 12)}, files=${input.fileCount})`,
    `Totals: ${input.counts.blocker} blocker(s), ${input.counts.warning} warning(s), ${input.counts.nit} nit(s)`,
  ];
  for (const r of input.reviewers) {
    if (!r.ok) {
      lines.push(`\n[${r.name}] FAILED: ${r.error}`);
      continue;
    }
    lines.push(`\n[${r.name}] ${r.summary}`);
  }
  if (input.concerns.length > 0) {
    lines.push("", "Concerns:");
    for (const c of input.concerns) {
      const icon = LOCAL_SEVERITY_ICON[c.severity];
      const title = c.title ? ` - ${c.title}` : "";
      lines.push(`${icon} ${c.severity} (${c.reviewer})${title}`);
      for (const line of c.detail.split(/\r?\n/)) {
        lines.push(`  ${line}`);
      }
      lines.push("");
    }
  }
  if (input.findings.length > 0) {
    lines.push("");
    for (const f of input.findings) {
      const icon = LOCAL_SEVERITY_ICON[f.severity];
      const title = f.title ? ` - ${f.title}` : "";
      const capped = f.capped ? " [capped]" : "";
      lines.push(
        `${icon} ${f.severity} ${anchorLabel(f)} (${f.reviewer})${title}${capped}`,
      );
      for (const line of f.body.split(/\r?\n/)) {
        lines.push(`  ${line}`);
      }
      if (f.suggestion !== undefined) {
        lines.push("  Suggested replacement:");
        for (const line of f.suggestion.split(/\r?\n/)) {
          lines.push(`  + ${line}`);
        }
      }
      lines.push("");
    }
  }
  return lines.join("\n");
}

export const program = new Command();

program
  .name("loupe")
  .description("AI PR reviewer that posts inline comments")
  .version(readPackageVersion());

program
  .command("review")
  .description("Review a pull request and post inline comments")
  .argument("<pr>", "PR URL (github.com/owner/repo/pull/N) or owner/repo#N")
  .option("-H, --harness <name>", "agent harness to review with (default pi)")
  .option(
    "-m, --model <name>",
    "model id for the harness (default moonshotai/kimi-k3.1-pro)",
  )
  .option(
    "-r, --reasoning <level>",
    "reasoning effort: low|medium|high (default: harness default)",
  )
  .option(
    "--prompt-file <path>",
    "custom reviewer guidance replacing the default (output contract still enforced)",
  )
  .option("-p, --providers <spec>", "credential provider chain", "env,dotenv")
  .option("-t, --token <token>", "GitHub token (else GITHUB_TOKEN or gh)")
  .option(
    "-w, --workdir <dir>",
    "repo checkout the harness may read",
    process.cwd(),
  )
  .option(
    "-c, --conventions <paths>",
    "convention docs to enforce",
    "CLAUDE.md,AGENTS.md,.loupe.md,CONTRIBUTING.md",
  )
  .option(
    "-d, --dir <dirs>",
    "restrict review to repo directories, comma-separated (e.g. inference,elixir_engine)",
  )
  .option(
    "--config <path>",
    "reviewer-profiles config (.loupe.json) - runs each matching reviewer",
  )
  .option("--reviewer <name>", "run only this named reviewer from --config")
  .option(
    "--no-agentic",
    "review one-shot from the diff only, instead of exploring the checkout with tools",
  )
  .option(
    "--profile <name>",
    "noise profile: quiet|chill|assertive (default chill)",
  )
  .option("--timezone <tz>", "timezone label for the review environment line")
  .option(
    "--ensemble <models>",
    "comma-separated models to ensemble; keep findings a majority agree on",
  )
  .option(
    "--skills <paths>",
    "comma-separated skill paths (SKILL.md or skill dir) to fold into the reviewer",
  )
  .option("--max-turns <n>", "cap the agentic tool loop (default 10)", (v) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n <= 0)
      throw new Error(`Invalid --max-turns "${v}". Use a positive integer.`);
    return n;
  })
  .option(
    "--max-comments <n>",
    "max inline comments per review; extras go to the summary (default 10)",
    (v) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n <= 0)
        throw new Error(
          `Invalid --max-comments "${v}". Use a positive integer.`,
        );
      return n;
    },
  )
  .option("--no-verify", "skip the second-opinion verification pass")
  .option(
    "--no-prompt-cache",
    "don't send a prompt-cache key (for models that reject prompt_cache_key)",
  )
  .option(
    "--cache-retention <tier>",
    "prompt cache retention policy: none|short|long",
  )
  .option(
    "--prompt-layout <layout>",
    "prompt layout: legacy (default) | shared-prefix",
  )
  .option(
    "--prewarm-prefix",
    "pre-warm shared prompt prefixes before parallel fan-out",
  )
  .option(
    "--no-prewarm-prefix",
    "skip shared prompt prefix pre-warming before parallel fan-out",
  )
  .option(
    "--prior-comments <policy>",
    "prior inline comments on re-review: resolve (default) | delete | keep",
  )
  .option(
    "--full",
    "review the whole PR instead of the incremental delta",
    false,
  )
  .option("--dry-run", "compute and log the review without posting it", false)
  .option("--infisical-env <env>", "Infisical environment slug")
  .option("--infisical-project <id>", "Infisical project id")
  .action(
    async (
      pr: string,
      opts: {
        harness?: string;
        model?: string;
        reasoning?: string;
        promptFile?: string;
        providers: string;
        token?: string;
        workdir: string;
        conventions: string;
        dir?: string;
        config?: string;
        reviewer?: string;
        agentic: boolean;
        profile?: string;
        timezone?: string;
        maxTurns?: number;
        maxComments?: number;
        ensemble?: string;
        skills?: string;
        verify: boolean;
        promptCache: boolean;
        cacheRetention?: string;
        promptLayout?: string;
        prewarmPrefix?: boolean;
        full: boolean;
        dryRun: boolean;
        priorComments?: string;
        infisicalEnv?: string;
        infisicalProject?: string;
      },
      cmd: Command,
    ) => {
      const logger = createRootLogger("loupe-cli");
      try {
        const { owner, repo, pullNumber } = parsePr(pr);
        const verifyExplicit =
          cmd.getOptionValueSource("verify") === "cli" || opts.verify === false;
        const agenticExplicit =
          cmd.getOptionValueSource("agentic") === "cli" ||
          opts.agentic === false;
        const promptCacheExplicit =
          cmd.getOptionValueSource("promptCache") === "cli" ||
          opts.promptCache === false;
        const prewarmPrefixExplicit =
          cmd.getOptionValueSource("prewarmPrefix") === "cli";
        const guidancePath = opts.config || opts.promptFile;
        const guidanceTraversal = guidancePath
          ? inspectSymlinkTraversal(guidancePath)
          : { parents: [], isProcFdPipe: false };
        const guidanceLinks = guidanceTraversal?.parents;
        // Top-level review defaults from .loupe.json; a flag overrides the file,
        // the file overrides loupe's built-in default.
        const settings = opts.config ? loadSettings(opts.config) : {};
        const providerConfig = settings.pi ?? settings.whip;
        const harnessName = opts.harness ?? settings.harness ?? "pi";
        const model =
          opts.model ??
          settings.model ??
          providerConfig?.defaultModel ??
          providerConfig?.models[0] ??
          "moonshotai/kimi-k3.1-pro";
        const reasoningRaw = opts.reasoning ?? settings.reasoning;
        const reasoning = reasoningRaw
          ? parseReasoning(reasoningRaw)
          : undefined;
        const priorComments = parsePriorComments(
          opts.priorComments ?? settings.priorComments,
        );
        const profile = parseProfile(
          opts.profile ?? settings.profile ?? "chill",
        );
        const timezone = opts.timezone ?? settings.timezone ?? "UTC";
        const dirs = asDirs(opts.dir) ?? settings.dirs;
        // An explicit `--dir` is an ad-hoc narrowing, never authoritative
        // PR-wide scope: it can neither scope-clear nor dismiss reviews.
        const scopeFiltered = asDirs(opts.dir) !== undefined;
        const maxTurns = opts.maxTurns ?? settings.maxTurns;
        const maxComments = opts.maxComments ?? settings.maxComments;
        // --no-prompt-cache explicitly sets false (an override); otherwise defer
        // to the file so a top-level .loupe.json promptCache:false still wins.
        const promptCache = promptCacheExplicit
          ? opts.promptCache
          : settings.promptCache;
        const cacheRetention = parseCacheRetention(
          opts.cacheRetention ?? settings.cacheRetention,
        );
        const promptLayout = parsePromptLayout(
          opts.promptLayout ?? settings.promptLayout,
        );
        const prewarmPrefix = prewarmPrefixExplicit
          ? opts.prewarmPrefix
          : settings.prewarmPrefix;
        const verify = verifyExplicit ? opts.verify : (settings.verify ?? true);
        const explicitEnsemble = parseCliEnsemble(opts.ensemble);
        const ensembleModels =
          explicitEnsemble ??
          (opts.model === undefined ? settings.ensemble : undefined);
        const skills = opts.skills
          ? opts.skills
              .split(",")
              .map((m) => m.trim())
              .filter(Boolean)
          : undefined;
        const token = resolveToken(opts.token);
        const octokit = makeOctokit(token, logger);
        const canonicalWorkdir = canonicalizeWorkdir(opts.workdir);
        const effectiveWorkdir = canonicalWorkdir ?? opts.workdir;
        const base = {
          token,
          octokit,
          owner,
          repo,
          pullNumber,
          harnessName,
          workdir: effectiveWorkdir,
          conventionPaths: opts.conventions
            .split(",")
            .map((p) => p.trim())
            .filter(Boolean),
          providers: resolveProviders(opts.providers, {
            env: opts.infisicalEnv,
            projectId: opts.infisicalProject,
          }),
          dirs,
          dryRun: opts.dryRun,
          verify,
          verifyHarnessName:
            opts.harness && settings.verifyHarness !== undefined
              ? (opts.harness as HarnessName)
              : settings.verifyHarness,
          verifyModel: settings.verifyModel,
          verifyReasoning: settings.verifyReasoning,
          verifyMaxTurns: settings.verifyMaxTurns,
          full: opts.full,
          promptCache,
          cacheRetention,
          cacheRetentionOverride: parseCacheRetention(opts.cacheRetention),
          promptLayout,
          prewarmPrefix,
          ensembleModels: overrideEnsembleHarness(ensembleModels, opts.harness),
          skills,
          timezone,
          maxTurns,
          compactionMaxTokens: settings.compactionMaxTokens,
          maxComments,
          priorComments,
          whipConfig: providerConfig,
          ...(settings.commentScope
            ? { commentScope: settings.commentScope }
            : {}),
        };

        // Resolve Git repository top-level once against canonical `--workdir`,
        // stripping only the terminating newline so trailing spaces are preserved.
        // If `realpath` failed (for example `/repo/file/..`), treat the checkout
        // as unavailable rather than lexically collapsing `..`.
        const topLevelRes = canonicalWorkdir
          ? spawnSync(
              "git",
              ["-C", canonicalWorkdir, "rev-parse", "--show-toplevel"],
              { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
            )
          : undefined;
        const rawTopLevel =
          topLevelRes?.status === 0
            ? topLevelRes.stdout.replace(/\r?\n$/, "")
            : "";
        const canonicalTopLevel = rawTopLevel
          ? canonicalizeWorkdir(rawTopLevel)
          : undefined;
        const repoRootUsable = Boolean(
          canonicalTopLevel && existsSync(canonicalTopLevel),
        );
        const repoRootAbs =
          canonicalTopLevel ?? canonicalWorkdir ?? resolve(opts.workdir);
        const hasUnverifiedTraversal = (
          parents: readonly string[] | undefined,
        ) =>
          parents === undefined ||
          parents.some((dir) => isPathInsideDir(repoRootAbs, dir));
        const toGitRelPath = (abs: string): string =>
          relative(repoRootAbs, abs).split(sep).join("/");
        // Compare in-memory loaded bytes against the committed blob at
        // `verifiedHeadSha` (never a fresh disk read or mutable `HEAD`),
        // allowing clean `core.autocrlf` CRLF/LF conversion on text files
        // without running repository-defined filters.
        const textBlobMatches = (
          loaded: Buffer,
          committed: Buffer,
        ): boolean => {
          if (loaded.equals(committed)) return true;
          if (loaded.includes(0) || committed.includes(0)) return false;
          return (
            loaded.toString("utf8").replace(/\r\n/g, "\n") ===
            committed.toString("utf8").replace(/\r\n/g, "\n")
          );
        };
        const verifyLoadedBytesAtCommit = (
          commitSha: string | undefined,
          relGitPath: string | undefined,
          loadedBytes: Buffer | undefined,
        ): boolean => {
          if (
            !repoRootUsable ||
            !commitSha ||
            !relGitPath ||
            !loadedBytes ||
            relGitPath === ".." ||
            relGitPath.startsWith("../")
          ) {
            return false;
          }
          const lsTree = spawnSync(
            "git",
            [
              "-C",
              repoRootAbs,
              "--literal-pathspecs",
              "ls-tree",
              commitSha,
              "--",
              relGitPath,
            ],
            { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
          );
          if (lsTree.status !== 0) return false;
          const treeMatch = /^(100644|100755) blob ([0-9a-f]{40,64})\t/.exec(
            lsTree.stdout.replace(/\r?\n$/, ""),
          );
          if (!treeMatch?.[2]) return false;
          const committedBlob = spawnSync(
            "git",
            ["-C", repoRootAbs, "cat-file", "blob", treeMatch[2]],
            { stdio: ["ignore", "pipe", "ignore"] },
          );
          if (
            committedBlob.status !== 0 ||
            !Buffer.isBuffer(committedBlob.stdout)
          ) {
            return false;
          }
          return textBlobMatches(loadedBytes, committedBlob.stdout);
        };
        const matchesPathInSet = (
          p: string | undefined,
          fileSet: ReadonlySet<string>,
        ): boolean => {
          if (!p || p === ".." || p.startsWith("../")) return false;
          if (fileSet.has(p)) return true;
          const segs = p.split("/").filter(Boolean);
          for (let i = 1; i < segs.length; i++) {
            if (fileSet.has(segs.slice(0, i).join("/"))) return true;
          }
          return false;
        };
        let immutableComparePromise:
          | Promise<ReadonlySet<string> | undefined>
          | undefined;
        const fetchImmutableChangedSet = (
          baseSha: string | undefined,
          headSha: string | undefined,
        ): Promise<ReadonlySet<string> | undefined> => {
          if (!immutableComparePromise) {
            immutableComparePromise = (async () => {
              const compareApi = octokit.repos?.compareCommitsWithBasehead;
              if (!baseSha || !headSha || typeof compareApi !== "function") {
                return undefined;
              }
              try {
                const { data: cmp } = await compareApi({
                  owner,
                  repo,
                  basehead: `${baseSha}...${headSha}`,
                });
                if (!Array.isArray(cmp.files) || cmp.files.length >= 300) {
                  return undefined;
                }
                const set = new Set<string>();
                for (const f of cmp.files) {
                  set.add(f.filename);
                  if (f.previous_filename) set.add(f.previous_filename);
                }
                return set;
              } catch {
                return undefined;
              }
            })();
          }
          return immutableComparePromise;
        };
        const evaluateCliGuidanceUntrusted = async (params: {
          readonly hasGuidance: boolean;
          readonly files: readonly {
            readonly absPath: string;
            readonly lexicalPath?: string;
            readonly loadedBytes: Buffer | undefined;
          }[];
          readonly checkoutValid: boolean;
          readonly verifiedHeadSha: string | undefined;
          readonly prefetchedPull:
            | Awaited<ReturnType<typeof fetchPullContext>>
            | undefined;
        }): Promise<{
          readonly untrusted: boolean;
          readonly reason?: string;
        }> => {
          if (!params.hasGuidance || params.files.length === 0) {
            return { untrusted: false };
          }
          if (hasUnverifiedTraversal(guidanceLinks)) {
            return {
              untrusted: true,
              reason:
                "guidance path traverses a repository symlink or could not be verified",
            };
          }
          const trackedTargets = params.files.map((f) => {
            const inRepo =
              isPathInsideDir(repoRootAbs, f.absPath) ||
              (f.lexicalPath !== undefined &&
                isPathInsideDir(repoRootAbs, f.lexicalPath));
            const rel = toGitRelPath(f.absPath);
            return { ...f, inRepo, rel };
          });
          // Explicit files outside a usable repo checkout stay trusted.
          if (repoRootUsable && trackedTargets.every((t) => !t.inRepo)) {
            return { untrusted: false };
          }
          if (!repoRootUsable) {
            return {
              untrusted: true,
              reason: "could not determine a trusted git repository root",
            };
          }
          if (!params.checkoutValid) {
            return {
              untrusted: true,
              reason:
                "agentic checkout verification did not run or failed (for example, --no-agentic mode)",
            };
          }
          if (!params.verifiedHeadSha) {
            return {
              untrusted: true,
              reason: "PR head commit could not be verified",
            };
          }
          if (params.prefetchedPull === undefined) {
            return {
              untrusted: true,
              reason: "shared PR context prefetch was unavailable",
            };
          }
          if (params.prefetchedPull.filesTruncated === true) {
            return {
              untrusted: true,
              reason: "PR changed-file list was truncated",
            };
          }
          if (params.prefetchedPull.headSha !== params.verifiedHeadSha) {
            return {
              untrusted: true,
              reason: "checked-out commit does not match live PR head",
            };
          }
          const changedSet = new Set<string>();
          for (const file of params.prefetchedPull.files) {
            changedSet.add(file.path);
            if (file.previousPath) changedSet.add(file.previousPath);
          }
          for (const t of trackedTargets) {
            if (!t.inRepo) continue;
            if (
              hasUnverifiedTraversal(symlinkParents(t.absPath)) ||
              (t.lexicalPath !== undefined &&
                hasUnverifiedTraversal(symlinkParents(t.lexicalPath)))
            ) {
              return {
                untrusted: true,
                reason:
                  "guidance file path traverses a symlink or could not be verified",
              };
            }
            if (!t.rel || t.rel === ".." || t.rel.startsWith("../")) {
              return {
                untrusted: true,
                reason: "guidance file path is outside the git repository root",
              };
            }
            if (
              !verifyLoadedBytesAtCommit(
                params.verifiedHeadSha,
                t.rel,
                t.loadedBytes,
              )
            ) {
              return {
                untrusted: true,
                reason:
                  "loaded guidance bytes do not match the committed file at the verified PR head",
              };
            }
            if (matchesPathInSet(t.rel, changedSet)) {
              return {
                untrusted: true,
                reason: "guidance file is modified by this PR",
              };
            }
          }
          const immutableSet = await fetchImmutableChangedSet(
            params.prefetchedPull.baseSha,
            params.prefetchedPull.headSha,
          );
          if (immutableSet === undefined) {
            return {
              untrusted: true,
              reason:
                "immutable base/head comparison was unavailable or incomplete",
            };
          }
          if (
            trackedTargets.some(
              (t) => t.inRepo && matchesPathInSet(t.rel, immutableSet),
            )
          ) {
            return {
              untrusted: true,
              reason:
                "guidance file is modified in the immutable base/head diff",
            };
          }
          return { untrusted: false };
        };

        if (opts.config) {
          type CapturedGuidanceFile = {
            readonly absPath: string;
            readonly lexicalPath: string;
            readonly loadedBytes: Buffer;
          };
          let capturedConfigFile: CapturedGuidanceFile | undefined;
          const loadedGuidanceFiles = new Map<string, CapturedGuidanceFile>();
          let reviewers = loadReviewers(opts.config, {
            onFileRead: (absPath, bytes, lexicalPath) => {
              const entry: CapturedGuidanceFile = {
                absPath,
                lexicalPath: lexicalPath ?? absPath,
                loadedBytes: bytes,
              };
              if (!capturedConfigFile) capturedConfigFile = entry;
              loadedGuidanceFiles.set(absPath, entry);
              if (lexicalPath) loadedGuidanceFiles.set(lexicalPath, entry);
            },
          });
          const configAbs = capturedConfigFile?.absPath ?? resolve(opts.config);
          const configLexicalAbs =
            capturedConfigFile?.lexicalPath ?? resolve(opts.config);
          const configDir = dirname(configLexicalAbs);
          const capturedConfigBytes = capturedConfigFile?.loadedBytes;
          const configuredReviewers = reviewers.length;
          const results: ReviewResult[] = [];
          if (opts.reviewer) {
            reviewers = reviewers.filter((r) => r.name === opts.reviewer);
            if (reviewers.length === 0) {
              throw new Error(`No reviewer named "${opts.reviewer}" in config`);
            }
          }
          const dismissalPlan = cliStaleDismissalPlan({
            configuredReviewers,
            selectedReviewers: reviewers.length,
            scopeFiltered,
          });
          const skipStaleReviewDismissal = dismissalPlan.skipPerReviewer;
          const resolvedReviewers = reviewers.map((r) => {
            const promptLexicalAbs = r.promptFile
              ? resolve(configDir, r.promptFile)
              : undefined;
            const capturedPromptFile = promptLexicalAbs
              ? loadedGuidanceFiles.get(promptLexicalAbs)
              : undefined;
            const promptAbs = capturedPromptFile?.absPath ?? promptLexicalAbs;
            const capturedPromptBytes = capturedPromptFile?.loadedBytes;
            return {
              reviewer: r,
              promptAbs,
              promptLexicalAbs,
              capturedPromptBytes,
              reviewerOpts: resolveCliReviewerOptions({
                reviewer: r,
                settings,
                cli: {
                  harness: opts.harness,
                  model: opts.model,
                  reasoning: opts.reasoning,
                  profile: opts.profile,
                  dir: opts.dir,
                  maxTurns: opts.maxTurns,
                  maxComments: opts.maxComments,
                  priorComments: opts.priorComments,
                  verify: opts.verify,
                  verifyExplicit,
                  agentic: opts.agentic,
                  agenticExplicit,
                  promptCache: opts.promptCache,
                  promptCacheExplicit,
                  cacheRetention: opts.cacheRetention,
                  promptLayout: opts.promptLayout,
                  prewarmPrefix: opts.prewarmPrefix,
                  prewarmPrefixExplicit,
                  explicitEnsemble,
                  skills,
                },
                base: {
                  harnessName: base.harnessName,
                  model,
                  reasoning,
                  profile,
                  dirs,
                  maxTurns,
                  maxComments,
                  priorComments,
                  cacheRetention,
                  promptLayout,
                  prewarmPrefix,
                  prewarmWaitTimeoutMs: settings.prewarmWaitTimeoutMs,
                  ensembleModels,
                },
              }),
            };
          });
          logger.info("Running reviewers", {
            reviewers: reviewers.map((r) => r.name),
          });
          // Fetch one shared PullContext so every sequential reviewer evaluates
          // and sweeps against the same PR head SHA (preventing split-head
          // suppression in aggregate stale-review dismissal).
          const { failed } = await executeCliReview({
            octokit,
            owner,
            repo,
            pullNumber,
            workdir: effectiveWorkdir,
            fetchPull: () =>
              fetchPullContext(octokit, {
                owner,
                repo,
                pull_number: pullNumber,
              }).catch((err: unknown) => {
                logger.warn(
                  "Could not prefetch PR context for multi-reviewer CLI run; each reviewer will fetch independently",
                  {
                    error: err instanceof Error ? err.message : String(err),
                  },
                );
                return undefined;
              }),
            entries: resolvedReviewers.map(
              ({
                reviewer: r,
                promptAbs,
                promptLexicalAbs,
                capturedPromptBytes,
                reviewerOpts,
              }) => ({
                label: r.name,
                agentic: reviewerOpts.agentic,
                run: async (checkoutValid, verifiedHeadSha, prefetchedPull) => {
                  const guidanceFiles = [
                    {
                      absPath: configAbs,
                      lexicalPath: configLexicalAbs,
                      loadedBytes: capturedConfigBytes,
                    },
                    ...(promptAbs
                      ? [
                          {
                            absPath: promptAbs,
                            ...(promptLexicalAbs
                              ? { lexicalPath: promptLexicalAbs }
                              : {}),
                            loadedBytes: capturedPromptBytes,
                          },
                        ]
                      : []),
                  ];
                  const guidanceTrust = await evaluateCliGuidanceUntrusted({
                    hasGuidance:
                      reviewerOpts.guidance !== undefined ||
                      (reviewerOpts.pathInstructions?.length ?? 0) > 0,
                    files: guidanceFiles,
                    checkoutValid,
                    verifiedHeadSha,
                    prefetchedPull,
                  });
                  if (guidanceTrust.untrusted) {
                    logger.warn(
                      "Custom guidance could not be verified as unmodified base-branch policy; replacing system guidance with the default prompt and fencing custom text as untrusted PR context",
                      {
                        reviewer: r.name,
                        files: guidanceFiles.map((f) => f.absPath),
                        reason: guidanceTrust.reason,
                      },
                    );
                  }
                  return reviewPullRequest({
                    ...base,
                    ...reviewerOpts,
                    ...(guidanceTrust.untrusted
                      ? { untrustedGuidance: true }
                      : {}),
                    checkoutValid,
                    verifiedHeadSha,
                    ...(prefetchedPull ? { prefetchedPull } : {}),
                    ...(skipStaleReviewDismissal
                      ? { skipStaleReviewDismissal: true }
                      : {}),
                    ...(scopeFiltered ? { scopeFiltered: true } : {}),
                    logger,
                  });
                },
              }),
            ),
            onResult: (result, label) => {
              results.push(result);
              logger.info(`[${label}] ${formatResult(result)}`);
              if (opts.dryRun) console.log(renderReview(result));
            },
            onError: (err, label) => {
              logger.error(`[${label}] review failed`, {
                error: err instanceof Error ? err.message : String(err),
              });
            },
          });
          if (failed > 0) process.exitCode = 1;
          if (dismissalPlan.aggregate) {
            await runCliAggregateStaleDismissal(
              octokit,
              { owner, repo, pull_number: pullNumber },
              logger,
              {
                results,
                configuredReviewers,
                failed,
                filtered: dismissalPlan.filtered,
                dryRun: opts.dryRun,
                ...(settings.commentScope
                  ? { scope: settings.commentScope }
                  : {}),
              },
            );
          }
          return;
        }

        const singlePromptAbs = opts.promptFile
          ? guidanceTraversal?.isProcFdPipe
            ? resolve(opts.promptFile)
            : (() => {
                try {
                  return realpathSync.native(opts.promptFile);
                } catch {
                  return undefined;
                }
              })()
          : undefined;
        const singlePromptNeedsPullCheck = Boolean(
          opts.promptFile &&
          (!repoRootUsable ||
            !singlePromptAbs ||
            isPathInsideDir(repoRootAbs, singlePromptAbs)),
        );
        await executeCliReview({
          octokit,
          owner,
          repo,
          pullNumber,
          workdir: effectiveWorkdir,
          ...(singlePromptNeedsPullCheck
            ? {
                fetchPull: () =>
                  fetchPullContext(octokit, {
                    owner,
                    repo,
                    pull_number: pullNumber,
                  }).catch(() => undefined),
              }
            : {}),
          entries: [
            {
              agentic: opts.agentic,
              run: async (checkoutValid, verifiedHeadSha, prefetchedPull) => {
                const resolvePromptTarget = (
                  traversal:
                    | ReturnType<typeof inspectSymlinkTraversal>
                    | undefined,
                ): string | undefined => {
                  if (!opts.promptFile) return undefined;
                  if (traversal?.isProcFdPipe) return resolve(opts.promptFile);
                  try {
                    return realpathSync.native(opts.promptFile);
                  } catch {
                    return undefined;
                  }
                };
                const promptTraversalBeforeRead = opts.promptFile
                  ? inspectSymlinkTraversal(opts.promptFile)
                  : undefined;
                const resolvedPromptBeforeRead = resolvePromptTarget(
                  promptTraversalBeforeRead,
                );
                const singlePromptBytes = opts.promptFile
                  ? readFileSync(opts.promptFile)
                  : undefined;
                const promptTraversalAfterRead = opts.promptFile
                  ? inspectSymlinkTraversal(opts.promptFile)
                  : undefined;
                const resolvedPromptAbs = resolvePromptTarget(
                  promptTraversalAfterRead,
                );
                const singlePromptLexicalAbs = opts.promptFile
                  ? resolve(opts.promptFile)
                  : undefined;
                const singleGuidanceText = singlePromptBytes
                  ? singlePromptBytes.toString("utf8")
                  : undefined;
                const singlePromptChanged = Boolean(
                  opts.promptFile &&
                  (!guidanceTraversal ||
                    !promptTraversalBeforeRead ||
                    !promptTraversalAfterRead ||
                    hasUnverifiedTraversal(promptTraversalBeforeRead.parents) ||
                    hasUnverifiedTraversal(promptTraversalAfterRead.parents) ||
                    promptTraversalBeforeRead.isProcFdPipe !==
                      guidanceTraversal.isProcFdPipe ||
                    promptTraversalAfterRead.isProcFdPipe !==
                      guidanceTraversal.isProcFdPipe ||
                    !singlePromptAbs ||
                    !resolvedPromptBeforeRead ||
                    !resolvedPromptAbs ||
                    resolvedPromptBeforeRead !== singlePromptAbs ||
                    resolvedPromptAbs !== singlePromptAbs),
                );
                const guidanceTrust =
                  opts.promptFile && !singlePromptChanged && resolvedPromptAbs
                    ? await evaluateCliGuidanceUntrusted({
                        hasGuidance: singleGuidanceText !== undefined,
                        files: [
                          {
                            absPath: resolvedPromptAbs,
                            ...(singlePromptLexicalAbs
                              ? { lexicalPath: singlePromptLexicalAbs }
                              : {}),
                            loadedBytes: singlePromptBytes,
                          },
                        ],
                        checkoutValid,
                        verifiedHeadSha,
                        prefetchedPull,
                      })
                    : opts.promptFile
                      ? {
                          untrusted: true,
                          reason:
                            "guidance path traversal or target changed before reading or could not be verified",
                        }
                      : { untrusted: false };
                if (guidanceTrust.untrusted && opts.promptFile) {
                  logger.warn(
                    "Custom guidance could not be verified as unmodified base-branch policy; replacing system guidance with the default prompt and fencing custom text as untrusted PR context",
                    {
                      files: [
                        resolvedPromptAbs ??
                          singlePromptLexicalAbs ??
                          opts.promptFile,
                      ],
                      reason: guidanceTrust.reason,
                    },
                  );
                }
                return reviewPullRequest({
                  ...base,
                  checkoutValid,
                  verifiedHeadSha,
                  ...(prefetchedPull ? { prefetchedPull } : {}),
                  agentic: opts.agentic,
                  model,
                  reasoning,
                  profile,
                  guidance: singleGuidanceText,
                  ...(guidanceTrust.untrusted
                    ? { untrustedGuidance: true }
                    : {}),
                  precedentsText: settings.precedentsText,
                  hotspots: settings.hotspots,
                  incidentMemoryText: settings.incidentMemoryText,
                  inlineDiffMaxChars: settings.inlineDiffMaxChars,
                  sharding: settings.sharding,
                  incremental: (() => {
                    const configured = settings.incremental?.patchIdSkip;
                    const envOverride = process.env["LOUPE_PATCH_ID_SKIP"];
                    if (configured === undefined && !envOverride?.trim()) {
                      return undefined;
                    }
                    return {
                      patchIdSkip: resolvePatchIdSkipMode(
                        configured !== undefined
                          ? { patchIdSkip: configured }
                          : undefined,
                        envOverride,
                      ),
                    };
                  })(),
                  ...(scopeFiltered ? { scopeFiltered: true } : {}),
                  logger,
                });
              },
            },
          ],
          onResult: (result) => {
            logger.info(formatResult(result));
            if (opts.dryRun) console.log(renderReview(result));
          },
        });
      } finally {
        await shutdownLogger();
      }
    },
  );

program
  .command("scorecard")
  .description(
    "Harvest recent PR review outcomes and render a reviewer precision scorecard",
  )
  .argument("<repo>", "Repository as owner/repo or GitHub URL")
  .option("--limit <n>", "max recent PRs to harvest (default 50)", (v) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n <= 0) {
      throw new Error(`Invalid --limit "${v}". Use a positive integer.`);
    }
    return n;
  })
  .option("--format <fmt>", "output format: md|json", "md")
  .option("--reviewer <name>", "filter findings to a single named reviewer")
  .option(
    "--export-dataset <path>",
    "write labeled findings as JSONL for replay benchmarking",
  )
  .option(
    "--export-precedents <path>",
    "write distilled dismissed-finding precedents Markdown (.loupe/precedents.md)",
  )
  .option(
    "--export-rules <path>",
    "write recurring fixed-bug deterministic rule graduation candidates Markdown",
  )
  .option("-t, --token <token>", "GitHub token (else GITHUB_TOKEN or gh)")
  .action(
    async (
      repoArg: string,
      opts: {
        limit?: number;
        format: string;
        reviewer?: string;
        exportDataset?: string;
        exportPrecedents?: string;
        exportRules?: string;
        token?: string;
      },
    ) => {
      const format = parseScorecardFormat(opts.format);
      const logger =
        format === "json"
          ? createStderrLogger()
          : createRootLogger("loupe-scorecard");
      try {
        const { owner, repo } = parseRepo(repoArg);
        const octokit = makeOctokit(resolveToken(opts.token), logger);

        const prs = await harvestPullRequestOutcomes(octokit, {
          owner,
          repo,
          limit: opts.limit ?? 50,
          reviewerFilter: opts.reviewer,
        });

        const report = buildScorecard(prs, {
          repository: `${owner}/${repo}`,
        });

        if (opts.exportDataset) {
          mkdirSync(dirname(opts.exportDataset), { recursive: true });
          writeFileSync(
            opts.exportDataset,
            buildReplayDatasetJsonl(prs),
            "utf8",
          );
        }

        if (opts.exportPrecedents) {
          mkdirSync(dirname(opts.exportPrecedents), { recursive: true });
          writeFileSync(
            opts.exportPrecedents,
            renderPrecedentsMarkdown(report),
            "utf8",
          );
        }

        if (opts.exportRules) {
          const candidates = analyzeRuleGraduationCandidates(prs);
          mkdirSync(dirname(opts.exportRules), { recursive: true });
          writeFileSync(
            opts.exportRules,
            renderRuleGraduationMarkdown(candidates, `${owner}/${repo}`),
            "utf8",
          );
        }

        if (format === "json") {
          console.log(JSON.stringify(report, null, 2));
        } else {
          console.log(renderScorecardMarkdown(report));
        }
      } finally {
        if (format !== "json") await shutdownLogger();
      }
    },
  );

const LOCAL_SEVERITY_ICON: Record<Severity, string> = {
  blocker: "🔴",
  warning: "🟡",
  nit: "🔵",
};

program
  .command("local")
  .description("Review local git changes without GitHub API access")
  .option(
    "--base <ref>",
    "base git ref for branch diff (auto-detected if omitted)",
  )
  .option("--staged", "review staged changes (git diff --cached)", false)
  .option(
    "--uncommitted",
    "review all uncommitted changes (git diff HEAD)",
    false,
  )
  .option(
    "-w, --workdir <dir>",
    "git repository checkout to review",
    process.cwd(),
  )
  .option(
    "--config <path>",
    "reviewer-profiles config (.loupe.json or .loupe/config.json); auto-detected in workdir if present",
  )
  .option("--reviewer <name>", "run only this named reviewer from config")
  .option(
    "-d, --dir <dirs>",
    "restrict review to repo directories, comma-separated",
  )
  .option(
    "-c, --conventions <paths>",
    "convention docs to enforce",
    "CLAUDE.md,AGENTS.md,.loupe.md,CONTRIBUTING.md",
  )
  .option("-H, --harness <name>", "agent harness to review with (default pi)")
  .option(
    "-m, --model <name>",
    "model id for the harness (default moonshotai/kimi-k3.1-pro)",
  )
  .option(
    "-r, --reasoning <level>",
    "reasoning effort: low|medium|high (default: harness default)",
  )
  .option(
    "--profile <name>",
    "noise profile: quiet|chill|assertive (default chill)",
  )
  .option(
    "--verify-command <cmd>",
    "type-check or lint command whose output is attached as ground truth",
  )
  .option("--no-verify", "skip the second-opinion verification pass")
  .option(
    "--cache-retention <tier>",
    "prompt cache retention policy: none|short|long",
  )
  .option(
    "--prompt-layout <layout>",
    "prompt layout: legacy (default) | shared-prefix",
  )
  .option(
    "--prewarm-prefix",
    "pre-warm shared prompt prefixes before parallel fan-out",
  )
  .option(
    "--no-prewarm-prefix",
    "skip shared prompt prefix pre-warming before parallel fan-out",
  )
  .option(
    "--no-agentic",
    "review one-shot from the diff only, instead of exploring the checkout with tools",
  )
  .option("--format <format>", "output format: text|json", "text")
  .option(
    "--fail-on <severity>",
    "exit with code 1 when findings reach severity: blocker|warning|nit",
  )
  .option(
    "--allowed-provider-hosts <hosts>",
    "comma-separated allow-list of pi/whip provider hosts for auto-discovered configs (falls back to LOUPE_ALLOWED_PROVIDER_HOSTS; unset fails closed)",
  )
  .option("-p, --providers <spec>", "credential provider chain", "env,dotenv")
  .option("--infisical-env <env>", "Infisical environment slug")
  .option("--infisical-project <id>", "Infisical project id")
  .action(
    async (
      opts: {
        base?: string;
        staged: boolean;
        uncommitted: boolean;
        workdir: string;
        config?: string;
        reviewer?: string;
        dir?: string;
        conventions: string;
        harness?: string;
        model?: string;
        reasoning?: string;
        profile?: string;
        verifyCommand?: string;
        verify: boolean;
        cacheRetention?: string;
        promptLayout?: string;
        prewarmPrefix?: boolean;
        agentic: boolean;
        format: string;
        failOn?: string;
        allowedProviderHosts?: string;
        providers: string;
        infisicalEnv?: string;
        infisicalProject?: string;
      },
      cmd: Command,
    ) => {
      const format = parseFormat(opts.format);
      const failOn = parseFailOn(opts.failOn);
      const verifyExplicit =
        cmd.getOptionValueSource("verify") === "cli" || opts.verify === false;
      const agenticExplicit =
        cmd.getOptionValueSource("agentic") === "cli" || opts.agentic === false;
      const prewarmPrefixExplicit =
        cmd.getOptionValueSource("prewarmPrefix") === "cli";
      const explicitDirs = asDirs(opts.dir);
      const logger =
        format === "json"
          ? createStderrLogger()
          : createRootLogger("loupe-local");
      try {
        const { configPath, settings } = loadCliSettings({
          explicitConfig: opts.config,
          workdir: opts.workdir,
          prCheckout: false,
          ...(opts.allowedProviderHosts !== undefined
            ? {
                allowedProviderHosts: parseAllowedProviderHosts(
                  opts.allowedProviderHosts,
                ),
              }
            : {}),
          logger,
        });

        const providerConfig = settings.pi ?? settings.whip;
        const harnessName = opts.harness ?? settings.harness ?? "pi";
        const model =
          opts.model ??
          settings.model ??
          providerConfig?.defaultModel ??
          providerConfig?.models[0] ??
          "moonshotai/kimi-k3.1-pro";
        const reasoningRaw = opts.reasoning ?? settings.reasoning;
        const reasoning = reasoningRaw
          ? parseReasoning(reasoningRaw)
          : undefined;
        const cacheRetention = parseCacheRetention(
          opts.cacheRetention ?? settings.cacheRetention,
        );
        const explicitPromptLayout = parsePromptLayout(opts.promptLayout);
        const promptLayout = explicitPromptLayout ?? settings.promptLayout;
        const explicitPrewarmPrefix = prewarmPrefixExplicit
          ? opts.prewarmPrefix
          : undefined;
        const prewarmPrefix = explicitPrewarmPrefix ?? settings.prewarmPrefix;
        const profile = parseProfile(
          opts.profile ?? settings.profile ?? "chill",
        );
        const dirs = asDirs(opts.dir) ?? settings.dirs;
        const conventionPaths = opts.conventions
          .split(",")
          .map((p) => p.trim())
          .filter(Boolean);

        const diff = collectLocalDiff(opts.workdir, {
          base: opts.base,
          staged: opts.staged,
          uncommitted: opts.uncommitted,
        });

        if (diff.files.length === 0) {
          if (format === "json") {
            console.log(
              JSON.stringify(
                {
                  baseRef: diff.baseRef,
                  headSha: diff.headSha,
                  reviewers: [],
                  findings: [],
                  concerns: [],
                  counts: { blocker: 0, warning: 0, nit: 0, total: 0 },
                },
                null,
                2,
              ),
            );
          } else {
            console.log(
              `No changed files to review (base=${diff.baseRef}, head=${diff.headSha.slice(0, 12)}).`,
            );
          }
          return;
        }

        const providers = resolveProviders(opts.providers, {
          env: opts.infisicalEnv,
          projectId: opts.infisicalProject,
        });
        const resolvedHarnesses = new Map<
          string,
          Promise<{ harness: Harness; harnessEnv: Record<string, string> }>
        >();
        const getResolvedHarness = (name: string) => {
          const cached = resolvedHarnesses.get(name);
          if (cached) return cached;
          const pending = resolveHarness({
            harnessName: name,
            providers,
            whipConfig: providerConfig,
            logger,
          });
          resolvedHarnesses.set(name, pending);
          return pending;
        };

        const runCache = createReviewRunCache();
        const specs: LocalSpec[] = [];

        if (configPath) {
          let reviewers = loadReviewers(configPath);
          if (opts.reviewer) {
            reviewers = reviewers.filter((r) => r.name === opts.reviewer);
            if (reviewers.length === 0) {
              throw new Error(
                `No reviewer named "${opts.reviewer}" in config "${configPath}"`,
              );
            }
          }
          specs.push(
            ...buildLocalReviewerSpecs({
              reviewers,
              settings,
              diff,
              workdir: opts.workdir,
              conventionPaths,
              explicitDirs,
              dirs,
              harnessName,
              explicitHarness: opts.harness,
              explicitModel: opts.model,
              model,
              explicitReasoning: opts.reasoning,
              reasoning,
              explicitProfile: opts.profile,
              profile,
              verify: opts.verify,
              verifyExplicit,
              agentic: opts.agentic,
              agenticExplicit,
              explicitCacheRetention: parseCacheRetention(opts.cacheRetention),
              explicitPromptLayout,
              explicitPrewarmPrefix,
              verifyCommand: opts.verifyCommand,
              runCache,
              logger,
              resolveOne: getResolvedHarness,
            }),
          );
        } else {
          if (opts.reviewer) {
            throw new Error(
              `No .loupe.json or .loupe/config.json found for --reviewer "${opts.reviewer}". Pass --config <path>.`,
            );
          }
          const { harness, harnessEnv } = await getResolvedHarness(harnessName);
          specs.push({
            label: "default",
            run: () =>
              produceLocalReview({
                diff,
                harness,
                harnessEnv,
                workdir: opts.workdir,
                whipConfig: providerConfig,
                conventionPaths,
                dirs,
                agentic: opts.agentic,
                model,
                reasoning,
                profile,
                verify: verifyExplicit
                  ? opts.verify
                  : (settings.verify ?? true),
                verifyRouting: settings.verifyRouting,
                skipUnanimousVerifyForNonBlockers:
                  settings.skipUnanimousVerifyForNonBlockers,
                repairModel: settings.repairModel,
                verifyCommand: opts.verifyCommand,
                precedentsText: settings.precedentsText,
                hotspots: settings.hotspots,
                incidentMemoryText: settings.incidentMemoryText,
                inlineDiffMaxChars: settings.inlineDiffMaxChars,
                sharding: settings.sharding,
                promptCache: settings.promptCache,
                cacheRetention,
                promptLayout,
                prewarmPrefix,
                prewarmWaitTimeoutMs: settings.prewarmWaitTimeoutMs,
                runCache,
                logger,
              }),
          });
        }

        type SettledLocal =
          | {
              readonly name: string;
              readonly ok: true;
              readonly produced: ProducedReview;
            }
          | {
              readonly name: string;
              readonly ok: false;
              readonly error: string;
            };

        const settled: SettledLocal[] = await Promise.all(
          specs.map(async (spec): Promise<SettledLocal> => {
            try {
              const produced = await spec.run();
              return { name: spec.label, ok: true, produced };
            } catch (err) {
              return {
                name: spec.label,
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              };
            }
          }),
        );
        runCache.dispose?.();

        const active = settled.filter(
          (s): s is Extract<SettledLocal, { ok: true }> =>
            s.ok && !s.produced.empty,
        );
        const shouldDedup =
          settings.crossReviewerDedup !== false && active.length >= 2;
        const deduped = shouldDedup
          ? dedupeFindings(
              active.map((s): ReviewerFindings => ({
                reviewer: s.name,
                findings: [...s.produced.inline],
              })),
            )
          : undefined;
        const dedupedMap = new Map(deduped?.map((d) => [d.reviewer, d]) ?? []);

        const allFindings: LocalFindingEntry[] = [];
        const allConcerns: LocalConcernEntry[] = [];
        const counts = { blocker: 0, warning: 0, nit: 0, total: 0 };
        let failedCount = 0;

        const reviewerEntries: Array<
          | {
              readonly name: string;
              readonly ok: true;
              readonly summary: string;
              readonly inlineCount: number;
              readonly overflowCount: number;
              readonly droppedCount: number;
              readonly requestedChanges: boolean;
              readonly result: ReviewResult;
            }
          | {
              readonly name: string;
              readonly ok: false;
              readonly error: string;
            }
        > = [];

        for (const item of settled) {
          if (!item.ok) {
            failedCount += 1;
            reviewerEntries.push(item);
            continue;
          }
          const d = dedupedMap.get(item.name);
          const inline = d ? d.inline : item.produced.inline;
          const diagnostics = d
            ? {
                ...item.produced.diagnostics,
                crossReviewerDropped: d.suppressed,
              }
            : item.produced.diagnostics;
          const result = reviewResultFromProduced(
            item.produced,
            inline,
            diagnostics,
          );
          reviewerEntries.push({
            name: item.name,
            ok: true,
            summary: result.summary,
            inlineCount: result.inlineCount,
            overflowCount: result.overflow.length,
            droppedCount: result.droppedCount,
            requestedChanges: result.requestedChanges,
            result,
          });
          for (const f of result.inline) {
            allFindings.push({ ...f, reviewer: item.name });
            counts[f.severity] += 1;
            counts.total += 1;
          }
          for (const f of result.overflow) {
            allFindings.push({ ...f, reviewer: item.name, capped: true });
            counts[f.severity] += 1;
            counts.total += 1;
          }
          for (const c of item.produced.review.concerns) {
            allConcerns.push({ ...c, reviewer: item.name });
            counts[c.severity] += 1;
            counts.total += 1;
          }
        }

        allFindings.sort(
          (a, b) =>
            severityRank(a.severity) - severityRank(b.severity) ||
            a.path.localeCompare(b.path) ||
            a.line - b.line,
        );
        allConcerns.sort(
          (a, b) =>
            severityRank(a.severity) - severityRank(b.severity) ||
            a.title.localeCompare(b.title),
        );

        if (format === "json") {
          console.log(
            JSON.stringify(
              {
                baseRef: diff.baseRef,
                headSha: diff.headSha,
                reviewers: reviewerEntries.map((r) =>
                  r.ok
                    ? {
                        name: r.name,
                        ok: true,
                        summary: r.summary,
                        inlineCount: r.inlineCount,
                        overflowCount: r.overflowCount,
                        droppedCount: r.droppedCount,
                        requestedChanges: r.requestedChanges,
                        diagnostics: r.result.diagnostics,
                      }
                    : r,
                ),
                findings: allFindings,
                concerns: allConcerns,
                counts,
              },
              null,
              2,
            ),
          );
        } else {
          console.log(
            formatLocalReviewText({
              baseRef: diff.baseRef,
              headSha: diff.headSha,
              fileCount: diff.files.length,
              counts,
              reviewers: reviewerEntries,
              findings: allFindings,
              concerns: allConcerns,
            }),
          );
        }

        const failThresholdReached =
          failOn !== undefined &&
          allFindings.some(
            (f) => severityRank(f.severity) <= severityRank(failOn),
          );
        const concernThresholdReached =
          failOn !== undefined &&
          settled.some(
            (s) =>
              s.ok &&
              s.produced.review.concerns.some(
                (c) => severityRank(c.severity) <= severityRank(failOn),
              ),
          );
        if (
          failedCount > 0 ||
          failThresholdReached ||
          concernThresholdReached
        ) {
          process.exitCode = 1;
        }
      } finally {
        if (format !== "json") await shutdownLogger();
      }
    },
  );

program
  .command("threads")
  .description("List structured Loupe review threads on a pull request")
  .argument("<pr>", "PR URL (github.com/owner/repo/pull/N) or owner/repo#N")
  .option("--unresolved-only", "show only unresolved threads", false)
  .option("--reviewer <name>", "filter to threads from a specific reviewer")
  .option("--format <format>", "output format: text|json", "text")
  .option("-t, --token <token>", "GitHub token (else GITHUB_TOKEN or gh)")
  .action(
    async (
      pr: string,
      opts: {
        unresolvedOnly: boolean;
        reviewer?: string;
        format: string;
        token?: string;
      },
    ) => {
      const format = parseFormat(opts.format);
      const logger =
        format === "json"
          ? createStderrLogger()
          : createRootLogger("loupe-threads");
      try {
        const { owner, repo, pullNumber } = parsePr(pr);
        const octokit = makeOctokit(resolveToken(opts.token), logger);
        const threads = await listLoupeThreads(
          octokit,
          { owner, repo, pull_number: pullNumber },
          {
            unresolvedOnly: opts.unresolvedOnly,
            reviewer: opts.reviewer,
          },
        );
        if (format === "json") {
          console.log(JSON.stringify(threads, null, 2));
        } else {
          console.log(formatThreadsText(threads));
        }
      } finally {
        if (format !== "json") await shutdownLogger();
      }
    },
  );

const fixFindingSchema = z.object({
  path: z.string().min(1),
  line: z.number().int().positive().optional(),
  startLine: z.number().int().positive().optional(),
  severity: z.enum(["blocker", "warning", "nit"]).default("warning"),
  title: z.string().optional(),
  body: z.string().min(1),
  suggestion: z.string().optional(),
  reviewer: z.string().optional(),
});

const fixFindingsFileSchema = z.union([
  z.array(fixFindingSchema),
  z.object({ findings: z.array(fixFindingSchema) }),
]);

function parsePositiveInt(flagName: string, raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`Invalid ${flagName} "${raw}". Use a positive integer.`);
  }
  return n;
}

program
  .command("eval")
  .description(
    "Replay a labeled scorecard JSONL dataset (or score offline predictions) to measure recall, FP rate, precision, and latency",
  )
  .argument(
    "<dataset>",
    "Path to JSONL replay dataset from scorecard --export-dataset",
  )
  .option(
    "--predictions <path>",
    "score a saved predictions JSONL file offline without invoking any harness or git",
  )
  .option(
    "--baseline <path>",
    "compare against a saved JSON EvalReport and show metric deltas",
  )
  .option(
    "--repo-dir <dir>",
    "local git repository checkout used for live worktree replay",
    process.cwd(),
  )
  .option("--limit <n>", "max PR cases to evaluate", (v) =>
    parsePositiveInt("--limit", v),
  )
  .option("--concurrency <n>", "concurrent replay cases (default 2)", (v) =>
    parsePositiveInt("--concurrency", v),
  )
  .option("-H, --harness <name>", "agent harness to review with (default pi)")
  .option(
    "--allow-unconfined-harness",
    "allow shell-capable harnesses (whip, claude, codex) during replay eval (default refuses unconfined harnesses)",
    false,
  )
  .option("-m, --model <name>", "model id override for the eval run")
  .option("-r, --reasoning <level>", "reasoning effort: low|medium|high")
  .option(
    "--verify-model <name>",
    "model id override for the verification pass",
  )
  .option(
    "--verify-reasoning <level>",
    "reasoning effort override for the verification pass: low|medium|high",
  )
  .option("--config <path>", "reviewer-profiles config (.loupe.json)")
  .option(
    "--allowed-provider-hosts <hosts>",
    "comma-separated allow-list of pi/whip provider hosts for repo-scoped --config files (falls back to LOUPE_ALLOWED_PROVIDER_HOSTS; unset fails closed)",
  )
  .option(
    "--reviewer <name>",
    "filter dataset and config to one named reviewer",
  )
  .option("--profile <name>", "noise profile override: quiet|chill|assertive")
  .option("--no-verify", "skip the second-opinion verification pass")
  .option("--no-agentic", "review one-shot from the diff only")
  .option("--max-turns <n>", "cap the agentic tool loop", (v) =>
    parsePositiveInt("--max-turns", v),
  )
  .option("--label <name>", "label stored in the eval report metadata")
  .option("--format <fmt>", "output format: md|json", "md")
  .option(
    "--out <path>",
    "write JSON EvalReport to file (for future --baseline)",
  )
  .option(
    "--fail-on-regression",
    "exit with code 1 when --baseline detects recall drop > 2pp or FP rate rise > 2pp",
    false,
  )
  .option("-p, --providers <spec>", "credential provider chain", "env,dotenv")
  .option("--infisical-env <env>", "Infisical environment slug")
  .option("--infisical-project <id>", "Infisical project id")
  .action(
    async (
      datasetPath: string,
      opts: {
        predictions?: string;
        baseline?: string;
        repoDir: string;
        limit?: number;
        concurrency?: number;
        harness?: string;
        allowUnconfinedHarness: boolean;
        model?: string;
        reasoning?: string;
        verifyModel?: string;
        verifyReasoning?: string;
        config?: string;
        allowedProviderHosts?: string;
        reviewer?: string;
        profile?: string;
        verify: boolean;
        agentic: boolean;
        maxTurns?: number;
        label?: string;
        format: string;
        out?: string;
        failOnRegression: boolean;
        providers: string;
        infisicalEnv?: string;
        infisicalProject?: string;
      },
      cmd: Command,
    ) => {
      const format = parseScorecardFormat(opts.format);
      const logger =
        format === "json"
          ? createStderrLogger()
          : createRootLogger("loupe-eval");
      try {
        const rawDataset = readFileSync(datasetPath, "utf8");
        const entries = parseReplayDatasetJsonl(rawDataset);
        const filteredEntries = opts.reviewer
          ? entries.filter((e) => e.reviewer === opts.reviewer)
          : entries;

        let report: EvalReport;
        if (opts.predictions) {
          const rawPredictions = readFileSync(opts.predictions, "utf8");
          report = scorePredictionsJsonl(filteredEntries, rawPredictions, {
            ...(opts.model ? { model: opts.model } : {}),
            ...(opts.reasoning
              ? { reasoning: parseReasoning(opts.reasoning) }
              : {}),
            ...(opts.reviewer ? { reviewerFilter: opts.reviewer } : {}),
            ...(opts.label ? { label: opts.label } : {}),
          });
        } else {
          const { configPath: resolvedConfigPath, settings } =
            loadEvalCliSettings({
              explicitConfig: opts.config,
              repoDir: opts.repoDir,
              ...(opts.allowedProviderHosts !== undefined
                ? {
                    allowedProviderHosts: parseAllowedProviderHosts(
                      opts.allowedProviderHosts,
                    ),
                  }
                : {}),
              logger,
            });
          const providerConfig = settings.pi ?? settings.whip;
          const harnessName = opts.harness ?? settings.harness ?? "pi";
          assertAllowedEvalHarness(harnessName, opts.allowUnconfinedHarness);
          const providers = resolveProviders(opts.providers, {
            env: opts.infisicalEnv,
            projectId: opts.infisicalProject,
          });
          const { harness, harnessEnv } = await resolveHarness({
            harnessName,
            providers,
            whipConfig: providerConfig,
            logger,
          });
          const verifyOverride =
            cmd.getOptionValueSource("verify") === "cli"
              ? opts.verify
              : undefined;
          const agenticOverride =
            cmd.getOptionValueSource("agentic") === "cli"
              ? opts.agentic
              : undefined;
          const modelOverride = opts.config
            ? opts.model
            : (opts.model ?? settings.model);
          const reasoningOverride = opts.reasoning
            ? parseReasoning(opts.reasoning)
            : opts.config
              ? undefined
              : settings.reasoning;
          const verifyModelOverride = opts.config
            ? opts.verifyModel
            : (opts.verifyModel ?? settings.verifyModel);
          const verifyReasoningOverride = opts.verifyReasoning
            ? parseReasoning(opts.verifyReasoning)
            : opts.config
              ? undefined
              : settings.verifyReasoning;
          report = await runReplayEval({
            repoDir: opts.repoDir,
            entries: filteredEntries,
            limit: opts.limit,
            concurrency: opts.concurrency,
            harness,
            harnessEnv,
            allowUnconfinedHarness: opts.allowUnconfinedHarness,
            resolveHarness: (name) => {
              assertAllowedEvalHarness(name, opts.allowUnconfinedHarness);
              return resolveHarness({
                harnessName: name,
                providers,
                whipConfig: providerConfig,
                logger,
              });
            },
            whipConfig: providerConfig,
            model: modelOverride,
            reasoning: reasoningOverride,
            verify: verifyOverride,
            verifyModel: verifyModelOverride,
            verifyReasoning: verifyReasoningOverride,
            reviewerFilter: opts.reviewer,
            configPath: resolvedConfigPath,
            profile: opts.profile ? parseProfile(opts.profile) : undefined,
            agentic: agenticOverride,
            maxTurns: opts.maxTurns,
            label: opts.label,
            logger,
          });
        }

        const baseline = opts.baseline
          ? (JSON.parse(readFileSync(opts.baseline, "utf8")) as EvalReport)
          : undefined;
        const comparison = baseline
          ? compareEvalReports(report, baseline)
          : undefined;

        if (opts.out) {
          mkdirSync(dirname(opts.out), { recursive: true });
          writeFileSync(opts.out, JSON.stringify(report, null, 2), "utf8");
        }

        if (format === "json") {
          console.log(
            JSON.stringify(
              comparison ? { report, comparison } : report,
              null,
              2,
            ),
          );
        } else {
          console.log(renderEvalReportMarkdown(report, comparison));
        }

        if (
          opts.failOnRegression &&
          (comparison?.regressed ||
            (report.totalCases > 0 && report.completedCases === 0))
        ) {
          process.exitCode = 1;
        }
      } finally {
        if (format !== "json") await shutdownLogger();
      }
    },
  );

program
  .command("fix")
  .description(
    "Generate and verify a minimal patch for Loupe findings inside an isolated git worktree",
  )
  .argument(
    "[pr]",
    "Optional PR URL or owner/repo#N to fetch unresolved Loupe threads from",
  )
  .option(
    "--findings <path>",
    "JSON file from `loupe local --format json` or an array of findings",
  )
  .option(
    "-w, --workdir <dir>",
    "git repository checkout to patch",
    process.cwd(),
  )
  .option(
    "--verify-command <cmd>",
    "verification command that must exit 0 inside the isolated worktree before applying",
  )
  .option(
    "--apply",
    "atomically apply the verified patch to --workdir (default prints preview diff only)",
    false,
  )
  .option("--reviewer <name>", "filter findings or PR threads to one reviewer")
  .option("--severity <level>", "minimum severity to fix: blocker|warning|nit")
  .option(
    "--config <path>",
    "optional .loupe.json or .loupe/config.json for default harness/model/pi",
  )
  .option("-H, --harness <name>", "agent harness to fix with (default pi)")
  .option("-m, --model <name>", "model id for the fix harness")
  .option("-r, --reasoning <level>", "reasoning effort: low|medium|high")
  .option(
    "--cache-retention <tier>",
    "prompt cache retention policy: none|short|long",
  )
  .option("--max-turns <n>", "cap the fixer tool loop (default 20)", (v) =>
    parsePositiveInt("--max-turns", v),
  )
  .option("--timeout-ms <n>", "timeout for --verify-command in ms", (v) =>
    parsePositiveInt("--timeout-ms", v),
  )
  .option(
    "--allowed-provider-hosts <hosts>",
    "comma-separated allow-list of pi/whip provider hosts for auto-discovered or PR-checkout configs (falls back to LOUPE_ALLOWED_PROVIDER_HOSTS; unset fails closed)",
  )
  .option("--format <format>", "output format: text|json", "text")
  .option("-p, --providers <spec>", "credential provider chain", "env,dotenv")
  .option("-t, --token <token>", "GitHub token when fetching PR threads")
  .option("--infisical-env <env>", "Infisical environment slug")
  .option("--infisical-project <id>", "Infisical project id")
  .action(
    async (
      prArg: string | undefined,
      opts: {
        findings?: string;
        workdir: string;
        verifyCommand?: string;
        apply: boolean;
        reviewer?: string;
        severity?: string;
        config?: string;
        harness?: string;
        model?: string;
        reasoning?: string;
        cacheRetention?: string;
        maxTurns?: number;
        timeoutMs?: number;
        allowedProviderHosts?: string;
        format: string;
        providers: string;
        token?: string;
        infisicalEnv?: string;
        infisicalProject?: string;
      },
    ) => {
      const format = parseFormat(opts.format);
      const minSeverity = parseFailOn(opts.severity);
      const logger =
        format === "json"
          ? createStderrLogger()
          : createRootLogger("loupe-fix");
      try {
        if (!prArg && !opts.findings) {
          throw new Error(
            "Provide either a PR target (owner/repo#123) or --findings <path>.",
          );
        }
        if (prArg && opts.findings) {
          throw new Error("Pass either a PR target or --findings, not both.");
        }

        let findings: FixFindingInput[];
        if (opts.findings) {
          const parsedJson: unknown = JSON.parse(
            readFileSync(opts.findings, "utf8"),
          );
          const validated = fixFindingsFileSchema.parse(parsedJson);
          findings = Array.isArray(validated) ? validated : validated.findings;
        } else if (prArg) {
          const { owner, repo, pullNumber } = parsePr(prArg);
          const octokit = makeOctokit(resolveToken(opts.token), logger);
          const { data: prData } = await octokit.pulls.get({
            owner,
            repo,
            pull_number: pullNumber,
          });
          assertLocalCheckoutMatchesPr({
            workdir: opts.workdir,
            owner,
            repo,
            pullNumber,
            expectedHeadSha: prData.head.sha,
            expectedHeadRef: prData.head.ref,
          });
          const threads = await listLoupeThreads(
            octokit,
            { owner, repo, pull_number: pullNumber },
            { unresolvedOnly: true, reviewer: opts.reviewer },
          );
          findings = threads.map((t) => ({
            path: t.path,
            ...(t.line !== null ? { line: t.line } : {}),
            severity: t.severity ?? "warning",
            ...(t.title ? { title: t.title } : {}),
            body: t.body,
            reviewer: t.reviewer,
          }));
        } else {
          throw new Error(
            "Provide either a PR target (owner/repo#123) or --findings <path>.",
          );
        }

        if (opts.reviewer) {
          findings = findings.filter((f) => f.reviewer === opts.reviewer);
        }
        if (minSeverity) {
          findings = findings.filter(
            (f) => severityRank(f.severity) <= severityRank(minSeverity),
          );
        }

        const { settings } = loadCliSettings({
          explicitConfig: opts.config,
          workdir: opts.workdir,
          prCheckout: Boolean(prArg),
          ...(opts.allowedProviderHosts !== undefined
            ? {
                allowedProviderHosts: parseAllowedProviderHosts(
                  opts.allowedProviderHosts,
                ),
              }
            : {}),
          logger,
        });
        const providerConfig = settings.pi ?? settings.whip;
        const harnessName = opts.harness ?? settings.harness ?? "pi";
        const model =
          opts.model ??
          settings.model ??
          providerConfig?.defaultModel ??
          providerConfig?.models[0] ??
          "moonshotai/kimi-k3.1-pro";
        const reasoningRaw = opts.reasoning ?? settings.reasoning;
        const reasoning = reasoningRaw
          ? parseReasoning(reasoningRaw)
          : undefined;
        const cacheRetention = parseCacheRetention(
          opts.cacheRetention ?? settings.cacheRetention,
        );

        const providers = resolveProviders(opts.providers, {
          env: opts.infisicalEnv,
          projectId: opts.infisicalProject,
        });
        const { harness, harnessEnv } = await resolveHarness({
          harnessName,
          providers,
          whipConfig: providerConfig,
          logger,
        });

        const result = await runVerifiedFix({
          workdir: opts.workdir,
          findings,
          harness,
          harnessEnv,
          whipConfig: providerConfig,
          model,
          reasoning,
          promptCache: settings.promptCache,
          cacheRetention,
          verifyCommand: opts.verifyCommand,
          apply: opts.apply,
          maxTurns: opts.maxTurns,
          timeoutMs: opts.timeoutMs,
          logger,
        });

        if (format === "json") {
          console.log(JSON.stringify(result, null, 2));
        } else {
          const status = result.ok
            ? result.applied
              ? "APPLIED"
              : "VERIFIED (dry-run; pass --apply to write)"
            : "FAILED";
          console.log(`loupe fix: ${status}`);
          if (result.summary) console.log(`Summary: ${result.summary}`);
          if (result.filesChanged.length > 0) {
            console.log(`Files: ${result.filesChanged.join(", ")}`);
          }
          if (result.verifyCommand) {
            console.log(
              `Verify (${result.verifyCommand}): ${result.verifyPassed === true ? "PASSED" : result.verifyPassed === false ? "FAILED" : "SKIPPED"}`,
            );
          }
          if (result.error) console.log(`Error: ${result.error}`);
          if (result.verifyPassed === false && result.verifyOutput) {
            console.log(`\nVerification output:\n${result.verifyOutput}`);
          }
          if (!result.applied && result.diff) {
            console.log(`\nDiff:\n${result.diff}`);
          }
        }

        if (!result.ok) {
          process.exitCode = 1;
        }
      } finally {
        if (format !== "json") await shutdownLogger();
      }
    },
  );

program
  .command("mcp")
  .description(
    "Start Loupe's native JSON-RPC 2.0 MCP server over stdio for coding agents",
  )
  .option(
    "-w, --workdir <dir>",
    "Trusted workspace root directory for local MCP tools (falls back to LOUPE_MCP_WORKDIR or cwd)",
  )
  .option(
    "--allowed-repos <repos>",
    "Comma-separated GitHub owner/repo allow-list for loupe_list_threads and loupe_scorecard (falls back to LOUPE_MCP_ALLOWED_REPOS, else binds to the startup workspace git origin remote)",
  )
  .option(
    "--allowed-provider-hosts <hosts>",
    "Comma-separated allow-list of pi/whip provider hosts for .loupe.json / .loupe/config.json configs (falls back to LOUPE_ALLOWED_PROVIDER_HOSTS; unset fails closed)",
  )
  .option(
    "--verify-command <cmd>",
    "Operator-controlled type-check or lint command attached as ground truth for loupe_review_local (falls back to LOUPE_VERIFY_COMMAND)",
  )
  .action(
    async (opts: {
      workdir?: string;
      allowedRepos?: string;
      allowedProviderHosts?: string;
      verifyCommand?: string;
    }) => {
      await runLoupeMcpStdio({
        rootDir: resolveMcpRootDir(opts.workdir),
        allowedRepos: resolveMcpAllowedRepos(opts.allowedRepos),
        allowedProviderHosts: resolveMcpAllowedProviderHosts(
          opts.allowedProviderHosts,
        ),
        verifyCommand: resolveMcpVerifyCommand(opts.verifyCommand),
      });
    },
  );

if (import.meta.main) {
  program.parseAsync().catch((err: unknown) => {
    console.error("loupe failed:", err instanceof Error ? err.message : err);
    process.exit(1);
  });
}

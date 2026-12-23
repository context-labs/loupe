import {
  anchorLabel,
  isDegraded,
  makeOctokit,
  produceReview,
  publishReview,
  reviewResultFromProduced,
  runReview,
  type DiffFile,
  type EnsembleLegSpec,
  type EnsembleModelInput,
  type Finding,
  type HarnessName,
  type IncrementalConfig,
  type OpenLoupeFinding,
  type PostReviewPublishMeta,
  type PriorComments,
  type ProducedReview,
  type Profile,
  type PromptCacheRetention,
  type PromptLayout,
  type PullContext,
  type PullHistory,
  type ReasoningEffort,
  type ReviewDiagnostics,
  type ReviewRequest,
  type ReviewResult,
  type ReviewRunCache,
  type ReviewThreadsSnapshot,
  type ShardingConfig,
  type VerifyRouting,
} from "@loupe/core";
import {
  resolveCredentials,
  type CredentialProvider,
} from "@loupe/credentials";
import {
  getHarness,
  whipApiKeyEnvs,
  type Harness,
  type HarnessTraceEvent,
  type WhipConfig,
} from "@loupe/harness";
import type { Logger } from "@loupe/logger";
import type { Octokit } from "@octokit/rest";

export type RunInput = {
  readonly token: string;
  /** Optional shared Octokit instance so self-login cache and throttling state persist across reviewers. */
  readonly octokit?: Octokit;
  readonly owner: string;
  readonly repo: string;
  readonly pullNumber: number;
  readonly harnessName: string;
  readonly workdir: string;
  readonly checkoutValid?: boolean;
  readonly verifiedHeadSha?: string;
  readonly conventionPaths: readonly string[];
  readonly providers: readonly CredentialProvider[];
  readonly dirs?: readonly string[];
  readonly dryRun?: boolean;
  readonly model?: string;
  readonly reasoning?: ReasoningEffort;
  readonly guidance?: string;
  readonly untrustedGuidance?: boolean;
  readonly reviewerName?: string;
  readonly include?: readonly string[];
  readonly exclude?: readonly string[];
  readonly whenChanged?: readonly string[];
  readonly agentic?: boolean;
  readonly profile?: Profile;
  readonly verify?: boolean;
  readonly verifyHarnessName?: HarnessName;
  readonly verifyModel?: string;
  readonly verifyReasoning?: ReasoningEffort;
  readonly verifyMaxTurns?: number;
  readonly verifyRouting?: VerifyRouting;
  readonly skipUnanimousVerifyForNonBlockers?: boolean;
  readonly repairModel?: string;
  readonly full?: boolean;
  readonly prefetchedPull?: PullContext;
  readonly prefetchedConventions?: {
    readonly text: string;
    readonly found: readonly string[];
  };
  readonly prefetchedResolved?: readonly OpenLoupeFinding[];
  readonly prefetchedReviewThreads?: ReviewThreadsSnapshot;
  readonly prefetchedHistory?: PullHistory;
  readonly runCache?: ReviewRunCache;
  readonly pathInstructions?: readonly { glob: string; instruction: string }[];
  readonly precedentsText?: string;
  readonly hotspots?: boolean;
  readonly incidentMemoryText?: string;
  readonly ensembleModels?: readonly EnsembleLegSpec[];
  readonly skills?: readonly string[];
  readonly timezone?: string;
  readonly whipConfig?: WhipConfig;
  readonly maxTurns?: number;
  readonly compactionMaxTokens?: number;
  /** Explicit invocation-level compactionMaxTokens override (wins over per-leg config). */
  readonly compactionMaxTokensOverride?: number;
  readonly verifyCommand?: string;
  readonly verifyCommandGlobs?: readonly string[];
  readonly inlineDiffMaxChars?: number;
  readonly sharding?: ShardingConfig;
  readonly incremental?: IncrementalConfig;
  readonly maxComments?: number;
  readonly priorComments?: PriorComments;
  readonly procedure?: boolean;
  readonly promptCache?: boolean;
  readonly cacheRetention?: PromptCacheRetention;
  /** Explicit invocation-level cacheRetention override (wins over per-leg config). */
  readonly cacheRetentionOverride?: PromptCacheRetention;
  readonly promptLayout?: PromptLayout;
  readonly prewarmPrefix?: boolean;
  readonly prewarmWaitTimeoutMs?: number;
  readonly prewarmParticipantId?: string;
  readonly canonicalFiles?: readonly DiffFile[];
  readonly canonicalDiffPath?: string;
  readonly deferSummary?: boolean;
  /** Never dismiss stale `CHANGES_REQUESTED` reviews (reviewer-filtered or partial runs). */
  readonly skipStaleReviewDismissal?: boolean;
  /** Ad-hoc scope narrowing (CLI `--dir`): never scope-clear, carry prior blockers, never dismiss. */
  readonly scopeFiltered?: boolean;
  /** Optional scope slug isolating summary markers, incremental baselines, and stale-review dismissal. */
  readonly commentScope?: string;
  /** Active findings suppressed from inline posting (e.g. cross-reviewer deduped) so prior threads are not falsely marked fixed. */
  readonly suppressedFindings?: readonly Finding[];
  /** Findings that must be posted inline without being collapsed into `kept` prior threads (e.g. failed streaming upgrade fallbacks). */
  readonly forcePostFindings?: readonly Finding[];
  /** Optional callback receiving posted/kept inline comment metadata and REQUEST_CHANGES status. */
  readonly onPublishMeta?: (meta: PostReviewPublishMeta) => void;
  /** Optional mutation admission gate checked right before each GitHub write inside `postReview`. */
  readonly admitMutation?: () => boolean;
  /** Fail closed on publishability lookup errors (used when watcher/PR-lock is active). */
  readonly failClosedPublishability?: boolean;
  /** Optional cancellation signal forwarded to active harness runs. */
  readonly signal?: AbortSignal;
  /** Optional trace sink forwarded to every harness call this review makes. */
  readonly trace?: (event: HarnessTraceEvent) => void;
  readonly logger: Logger;
};

/** Resolve the harness, verify it is installed, and forward its env. */
export async function resolveHarness(input: {
  readonly harnessName: string;
  readonly providers: readonly CredentialProvider[];
  readonly whipConfig?: WhipConfig;
  readonly logger: Logger;
}): Promise<{
  harness: Harness;
  harnessEnv: Record<string, string>;
}> {
  const { logger } = input;
  const harness = getHarness(input.harnessName);
  if (!(await harness.available())) {
    throw new Error(`Harness "${harness.name}" CLI is not installed.`);
  }
  const customApiKeyEnvs =
    harness.name === "pi" || harness.name === "whip"
      ? whipApiKeyEnvs(input.whipConfig)
      : [];
  const credentialKeys =
    customApiKeyEnvs.length > 0
      ? [...new Set([...harness.credentialKeys, ...customApiKeyEnvs])]
      : harness.credentialKeys;
  // Best-effort: forward whatever credential keys the providers can supply.
  // We don't hard-fail on a missing key: harnesses often self-authenticate
  // from a local login (whip via ~/.whip, claude via its own login). If a key
  // is genuinely required and absent, the harness surfaces its own auth error.
  const harnessEnv = await resolveCredentials(credentialKeys, input.providers);
  const missing = credentialKeys.filter((k) => !(k in harnessEnv));
  logger.debug("Harness ready", {
    harness: harness.name,
    forwardedKeys: Object.keys(harnessEnv),
    missingKeys: missing,
    providers: input.providers.map((p) => p.name),
  });
  return { harness, harnessEnv };
}

/**
 * Resolve the default harness, optional `verifyHarnessName`, and any per-leg
 * harness overrides on `ensembleModels`, caching resolution per distinct
 * harness name so each harness binary/credential set is resolved at most once.
 */
export async function resolveEnsembleAndVerifyHarnesses(input: {
  readonly defaultHarnessName: string;
  readonly verify?: boolean;
  readonly verifyHarnessName?: HarnessName;
  readonly ensembleModels?: readonly EnsembleLegSpec[];
  readonly cacheRetentionOverride?: PromptCacheRetention;
  readonly compactionMaxTokensOverride?: number;
  readonly resolveOne: (
    harnessName: string,
  ) => Promise<{ harness: Harness; harnessEnv: Record<string, string> }>;
}): Promise<{
  readonly harness: Harness;
  readonly harnessEnv: Record<string, string>;
  readonly verifyHarness?: Harness;
  readonly verifyHarnessEnv?: Record<string, string>;
  readonly ensembleModels?: readonly EnsembleModelInput[];
}> {
  const cache = new Map<
    string,
    Promise<{ harness: Harness; harnessEnv: Record<string, string> }>
  >();
  const get = (name: string) => {
    let pending = cache.get(name);
    if (!pending) {
      pending = input.resolveOne(name);
      cache.set(name, pending);
    }
    return pending;
  };

  const primary = await get(input.defaultHarnessName);
  const verifyResolved =
    input.verify !== false && input.verifyHarnessName
      ? await get(input.verifyHarnessName)
      : undefined;
  const ensembleModels: EnsembleModelInput[] | undefined = input.ensembleModels
    ? await Promise.all(
        input.ensembleModels.map(async (leg): Promise<EnsembleModelInput> => {
          if (typeof leg === "string") {
            return input.cacheRetentionOverride !== undefined ||
              input.compactionMaxTokensOverride !== undefined
              ? {
                  model: leg,
                  ...(input.cacheRetentionOverride !== undefined
                    ? { cacheRetention: input.cacheRetentionOverride }
                    : {}),
                  ...(input.compactionMaxTokensOverride !== undefined
                    ? { compactionMaxTokens: input.compactionMaxTokensOverride }
                    : {}),
                }
              : leg;
          }
          const legResolved = leg.harness ? await get(leg.harness) : undefined;
          const legCacheRetention =
            input.cacheRetentionOverride ?? leg.cacheRetention;
          const legCompactionMaxTokens =
            input.compactionMaxTokensOverride ?? leg.compactionMaxTokens;
          return {
            model: leg.model,
            ...(legResolved
              ? {
                  harness: legResolved.harness,
                  harnessEnv: legResolved.harnessEnv,
                }
              : {}),
            ...(leg.reasoning !== undefined
              ? { reasoning: leg.reasoning }
              : {}),
            ...(leg.maxTurns !== undefined ? { maxTurns: leg.maxTurns } : {}),
            ...(legCompactionMaxTokens !== undefined
              ? { compactionMaxTokens: legCompactionMaxTokens }
              : {}),
            ...(legCacheRetention !== undefined
              ? { cacheRetention: legCacheRetention }
              : {}),
          };
        }),
      )
    : undefined;

  return {
    harness: primary.harness,
    harnessEnv: primary.harnessEnv,
    ...(verifyResolved
      ? {
          verifyHarness: verifyResolved.harness,
          verifyHarnessEnv: verifyResolved.harnessEnv,
        }
      : {}),
    ...(ensembleModels ? { ensembleModels } : {}),
  };
}

/** Build a ReviewRequest from a RunInput (shared by produce/publish/run). */
export async function buildRequest(input: RunInput): Promise<ReviewRequest> {
  const { logger } = input;
  const resolved = await resolveEnsembleAndVerifyHarnesses({
    defaultHarnessName: input.harnessName,
    verify: input.verify,
    verifyHarnessName: input.verifyHarnessName,
    ensembleModels: input.ensembleModels,
    cacheRetentionOverride: input.cacheRetentionOverride,
    compactionMaxTokensOverride: input.compactionMaxTokensOverride,
    resolveOne: (harnessName) =>
      resolveHarness({
        harnessName,
        providers: input.providers,
        whipConfig: input.whipConfig,
        logger,
      }),
  });
  return {
    octokit: input.octokit ?? makeOctokit(input.token, logger),
    ref: {
      owner: input.owner,
      repo: input.repo,
      pull_number: input.pullNumber,
    },
    harness: resolved.harness,
    workdir: input.workdir,
    checkoutValid: input.checkoutValid,
    verifiedHeadSha: input.verifiedHeadSha,
    gitToken: input.token,
    harnessEnv: resolved.harnessEnv,
    whipConfig: input.whipConfig,
    conventionPaths: input.conventionPaths,
    dirs: input.dirs,
    dryRun: input.dryRun,
    model: input.model,
    reasoning: input.reasoning,
    guidance: input.guidance,
    untrustedGuidance: input.untrustedGuidance,
    reviewerName: input.reviewerName,
    include: input.include,
    exclude: input.exclude,
    whenChanged: input.whenChanged,
    agentic: input.agentic,
    profile: input.profile,
    verify: input.verify,
    verifyHarness: resolved.verifyHarness,
    verifyHarnessEnv: resolved.verifyHarnessEnv,
    verifyModel: input.verifyModel,
    verifyReasoning: input.verifyReasoning,
    verifyMaxTurns: input.verifyMaxTurns,
    verifyRouting: input.verifyRouting,
    skipUnanimousVerifyForNonBlockers: input.skipUnanimousVerifyForNonBlockers,
    repairModel: input.repairModel,
    full: input.full,
    prefetchedPull: input.prefetchedPull,
    prefetchedConventions: input.prefetchedConventions,
    prefetchedResolved: input.prefetchedResolved,
    prefetchedHistory: input.prefetchedHistory,
    runCache: input.runCache,
    pathInstructions: input.pathInstructions,
    precedentsText: input.precedentsText,
    hotspots: input.hotspots,
    incidentMemoryText: input.incidentMemoryText,
    ensembleModels: resolved.ensembleModels,
    skills: input.skills,
    timezone: input.timezone,
    maxTurns: input.maxTurns,
    compactionMaxTokens: input.compactionMaxTokens,
    compactionMaxTokensOverride: input.compactionMaxTokensOverride,
    verifyCommand: input.verifyCommand,
    verifyCommandGlobs: input.verifyCommandGlobs,
    inlineDiffMaxChars: input.inlineDiffMaxChars,
    sharding: input.sharding,
    incremental: input.incremental,
    maxComments: input.maxComments,
    priorComments: input.priorComments,
    procedure: input.procedure,
    promptCache: input.promptCache,
    cacheRetention: input.cacheRetention,
    promptLayout: input.promptLayout,
    prewarmPrefix: input.prewarmPrefix,
    prewarmWaitTimeoutMs: input.prewarmWaitTimeoutMs,
    prewarmParticipantId: input.prewarmParticipantId,
    canonicalFiles: input.canonicalFiles,
    canonicalDiffPath: input.canonicalDiffPath,
    deferSummary: input.deferSummary,
    ...(input.skipStaleReviewDismissal
      ? { skipStaleReviewDismissal: true }
      : {}),
    ...(input.scopeFiltered ? { scopeFiltered: true } : {}),
    ...(input.commentScope ? { commentScope: input.commentScope } : {}),
    ...(input.failClosedPublishability
      ? { failClosedPublishability: true }
      : {}),
    ...(input.signal ? { signal: input.signal } : {}),
    trace: input.trace,
    logger,
  };
}

/** Resolve the harness + credentials, then review end-to-end. Shared by Action and CLI. */
export async function reviewPullRequest(
  input: RunInput,
): Promise<ReviewResult> {
  return runReview(await buildRequest(input));
}

/**
 * Produce a review without posting it. The multi-reviewer orchestrator calls
 * this for every reviewer, deduplicates the union of their inline findings,
 * then posts the survivors via {@link publishReviewPullRequest}.
 */
export async function produceReviewPullRequest(
  input: RunInput,
): Promise<ProducedReview> {
  return produceReview(await buildRequest(input));
}

/**
 * Post a produced review as inline comments + (unless deferred) a summary. The
 * orchestrator passes the deduped inline set and updated diagnostics so only
 * surviving findings post. Returns the summary body (empty when deferred).
 */
export async function publishReviewPullRequest(
  input: RunInput,
  produced: ProducedReview,
  inline: readonly Finding[],
  diagnostics: ReviewDiagnostics,
): Promise<string> {
  const { logger } = input;
  input.signal?.throwIfAborted();
  return publishReview(
    input.octokit ?? makeOctokit(input.token, logger),
    {
      owner: input.owner,
      repo: input.repo,
      pull_number: input.pullNumber,
    },
    produced,
    logger,
    {
      inline,
      diagnostics,
      signal: input.signal,
      gitToken: input.token,
      priorComments: input.priorComments,
      deferSummary: input.deferSummary,
      prefetchedResolved: input.prefetchedResolved,
      ...(input.prefetchedReviewThreads
        ? { prefetchedReviewThreads: input.prefetchedReviewThreads }
        : {}),
      ...(input.suppressedFindings
        ? { suppressedFindings: input.suppressedFindings }
        : {}),
      ...(input.forcePostFindings
        ? { forcePostFindings: input.forcePostFindings }
        : {}),
      ...(input.onPublishMeta ? { onPublishMeta: input.onPublishMeta } : {}),
      ...(input.admitMutation ? { admitMutation: input.admitMutation } : {}),
    },
  );
}

/** Build a ReviewResult from a produced review (optionally with deduped inline). */
export function resultFromProduced(
  produced: ProducedReview,
  inline: readonly Finding[] = produced.inline,
  diagnostics: ReviewDiagnostics = produced.diagnostics,
): ReviewResult {
  return reviewResultFromProduced(produced, inline, diagnostics);
}

export function formatResult(result: ReviewResult): string {
  const d = result.diagnostics;
  return (
    `loupe: ${result.inlineCount} inline comment(s)` +
    (result.diagnostics.cappedDropped > 0
      ? `, ${result.diagnostics.cappedDropped} capped (in summary)`
      : "") +
    (result.droppedCount > 0
      ? `, ${result.droppedCount} off-diff note(s)`
      : "") +
    (result.requestedChanges ? " - requested changes" : "") +
    (isDegraded(d)
      ? ` - degraded (mode=${d.mode}, verify=${d.verify}, scope=${d.incremental}, malformed=${d.malformedDropped.findings + d.malformedDropped.concerns}${
          d.degradedLegs.length > 0
            ? `, failedLegs=${d.degradedLegs.join("|")}`
            : ""
        }${
          d.fallbackLegs && d.fallbackLegs.length > 0
            ? `, fallbackLegs=${d.fallbackLegs.join("|")}`
            : ""
        }${
          d.truncatedLegs && d.truncatedLegs.length > 0
            ? `, truncatedLegs=${d.truncatedLegs.join("|")}`
            : ""
        }${
          d.uncoveredFiles && d.uncoveredFiles > 0
            ? `, uncoveredFiles=${d.uncoveredFiles}`
            : ""
        })`
      : "")
  );
}

const SEVERITY_MARK: Record<string, string> = {
  blocker: "🔴",
  warning: "🟡",
  nit: "🔵",
};

/** Human-readable rendering of a dry-run review for the terminal. */
export function renderReview(result: ReviewResult): string {
  const d = result.diagnostics;
  const lines = [
    `\nSummary: ${result.summary}\n`,
    `Run: mode=${d.mode} verify=${d.verify} scope=${d.incremental} malformed=${d.malformedDropped.findings}/${d.malformedDropped.concerns} outOfScope=${d.outOfScopeDropped} profile=${d.profileDropped} verifyDropped=${d.verifyDropped} crossReviewerDropped=${d.crossReviewerDropped}\n`,
  ];
  if (d.cappedDropped > 0) {
    lines.push(
      `Capped by the comment cap (see summary): ${d.cappedDropped} finding(s) ranked below the cut`,
    );
  }
  for (const f of [...result.inline, ...result.dropped]) {
    lines.push(`${SEVERITY_MARK[f.severity] ?? "•"} ${anchorLabel(f)}`);
    lines.push(`   ${f.body}\n`);
  }
  for (const f of result.overflow) {
    lines.push(
      `${SEVERITY_MARK[f.severity] ?? "•"} ${anchorLabel(f)} [capped]`,
    );
    lines.push(`   ${f.body}\n`);
  }
  return lines.join("\n");
}

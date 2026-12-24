import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  findDuplicateEnsembleLeg,
  normalizeCommentScope,
  type EnsembleLegSpec,
  type HarnessName,
  type IncrementalConfig,
  type PatchIdSkipMode,
  type PriorComments,
  type Profile,
  type PromptCacheRetention,
  type PromptLayout,
  type ReasoningEffort,
  type ShardingConfig,
  type VerifyRouting,
} from "@loupe/core";
import {
  dotenvProvider,
  envProvider,
  infisicalProvider,
  type CredentialProvider,
} from "@loupe/credentials";
import type { WhipConfig } from "@loupe/harness";
import { createRootLogger, type Logger } from "@loupe/logger";
import { z } from "zod";

import {
  asDirs,
  loadSettings,
  parseAllowedProviderHosts,
  type LoupeSettings,
} from "./reviewers";

export { parseAllowedProviderHosts };

/** An empty string from an unset Action input counts as "not provided". */
const optionalInput = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() ? v.trim() : undefined));

/**
 * All environment reading happens here, parsed with Zod, then passed inward as
 * typed values. Nothing downstream touches process.env.
 */
const envSchema = z.object({
  GITHUB_TOKEN: z.string().min(1, "GITHUB_TOKEN is required"),
  GITHUB_REPOSITORY: z.string().regex(/^[^/]+\/[^/]+$/, "expected owner/repo"),
  GITHUB_EVENT_PATH: z.string().optional(),
  GITHUB_EVENT_NAME: z.string().optional(),
  // Optional overrides for a privileged workflow_run or workflow_dispatch
  // runner triggered by an unprivileged issue_comment /
  // pull_request_review_comment gate workflow. Ignored for every other trigger
  // so pull_request_target can never be overridden.
  LOUPE_EVENT_NAME: optionalInput.pipe(
    z.enum(["issue_comment", "pull_request_review_comment"]).optional(),
  ),
  LOUPE_EVENT_PATH: optionalInput,
  GITHUB_WORKSPACE: z.string().optional(),
  LOUPE_PR_NUMBER: z.coerce.number().int().positive().optional(),
  // Movable defaults: an unset input yields "" → undefined here, so a value in
  // .loupe.json can win. Precedence (input → file → builtin) resolves below.
  LOUPE_HARNESS: optionalInput,
  LOUPE_MODEL: optionalInput,
  LOUPE_REASONING: optionalInput,
  LOUPE_VERIFY_HARNESS: optionalInput,
  LOUPE_VERIFY_MODEL: optionalInput,
  LOUPE_VERIFY_REASONING: optionalInput,
  LOUPE_VERIFY_MAX_TURNS: optionalInput,
  LOUPE_VERIFY_ROUTING: optionalInput,
  LOUPE_SKIP_UNANIMOUS_VERIFY_FOR_NON_BLOCKERS: optionalInput
    .pipe(z.enum(["true", "false"]).optional())
    .transform((v) => (v === undefined ? undefined : v === "true")),
  LOUPE_REPAIR_MODEL: optionalInput,
  LOUPE_PROMPT_FILE: z.string().optional(),
  LOUPE_CONVENTION_PATHS: z
    .string()
    .default("CLAUDE.md,AGENTS.md,.loupe.md,CONTRIBUTING.md"),
  LOUPE_CREDENTIAL_PROVIDERS: z.string().default("env"),
  // Operator allow-list of permitted pi/whip provider hosts (comma-separated).
  // Non-empty = a repo's provider baseUrl host must be a member; empty = fail
  // closed (refuse any repo-supplied pi/whip provider block).
  LOUPE_ALLOWED_PROVIDER_HOSTS: z.string().default(""),
  LOUPE_INFISICAL_ENV: z.string().optional(),
  LOUPE_INFISICAL_PROJECT_ID: z.string().optional(),
  LOUPE_DIR: optionalInput,
  LOUPE_CONFIG: z.string().optional(),
  LOUPE_REVIEWER: z.string().optional(),
  LOUPE_COMMENT_SCOPE: optionalInput,
  LOUPE_PROFILE: optionalInput,
  LOUPE_VERIFY: optionalInput
    .pipe(z.enum(["true", "false"]).optional())
    .transform((v) => (v === undefined ? undefined : v === "true")),
  LOUPE_FULL: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  LOUPE_ENSEMBLE: z.string().default(""),
  LOUPE_SKILLS: z.string().default(""),
  LOUPE_TIMEZONE: optionalInput,
  LOUPE_MAX_TURNS: optionalInput,
  LOUPE_COMPACTION_MAX_TOKENS: optionalInput,
  LOUPE_VERIFY_COMMAND: optionalInput,
  LOUPE_VERIFY_COMMAND_GLOBS: optionalInput,
  LOUPE_MAX_COMMENTS: optionalInput,
  LOUPE_PRIOR_COMMENTS: optionalInput,
  LOUPE_CROSS_REVIEWER_DEDUP: optionalInput
    .pipe(z.enum(["true", "false"]).optional())
    .transform((v) => (v === undefined ? undefined : v === "true")),
  LOUPE_STREAMING_PUBLICATION: optionalInput
    .pipe(z.enum(["true", "false"]).optional())
    .transform((v) => (v === undefined ? undefined : v === "true")),
  // Unset input -> undefined so a .loupe.json promptCache can win; resolves true
  // by default in loadConfig (input -> file -> builtin).
  LOUPE_PROMPT_CACHE: optionalInput
    .pipe(z.enum(["true", "false"]).optional())
    .transform((v) => (v === undefined ? undefined : v === "true")),
  LOUPE_CACHE_RETENTION: optionalInput,
  LOUPE_PATCH_ID_SKIP_INPUT: optionalInput,
  LOUPE_PATCH_ID_SKIP: optionalInput,
  LOUPE_PROMPT_LAYOUT: optionalInput,
  LOUPE_PREWARM_PREFIX: optionalInput
    .pipe(z.enum(["true", "false"]).optional())
    .transform((v) => (v === undefined ? undefined : v === "true")),
  LOUPE_PREWARM_WAIT_TIMEOUT_MS: optionalInput,
  LOUPE_SERIALIZED_PR_LOCK: optionalInput
    .pipe(z.enum(["true", "false"]).optional())
    .transform((v) => v === "true"),
  LOUPE_POLL_INTERVAL_SECONDS: optionalInput,
});

function asMaxTurns(v: string | undefined): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`Invalid max-turns "${v}". Use a positive integer.`);
  }
  return n;
}

function asVerifyMaxTurns(v: string | undefined): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`Invalid verify-max-turns "${v}". Use a positive integer.`);
  }
  return n;
}

function asCompactionMaxTokens(v: string | undefined): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(
      `Invalid compaction-max-tokens "${v}". Use a positive integer.`,
    );
  }
  return n;
}

export function asMaxComments(v: string | undefined): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`Invalid max-comments "${v}". Use a positive integer.`);
  }
  return n;
}

const MAX_POLL_INTERVAL_SECONDS = 86_400;

function asPollIntervalSeconds(v: string | undefined): number {
  if (v === undefined) return 15;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > MAX_POLL_INTERVAL_SECONDS) {
    throw new Error(
      `Invalid poll-interval-seconds "${v}". Use an integer from 0 to ${MAX_POLL_INTERVAL_SECONDS} (0 disables polling).`,
    );
  }
  return n;
}

const HARNESSES = ["pi", "whip", "claude", "codex"] as const;
const REASONING = ["low", "medium", "high"] as const;
const PROFILES = ["quiet", "chill", "assertive"] as const;
const PRIOR_COMMENTS = ["resolve", "delete", "keep"] as const;
const CACHE_RETENTIONS = ["none", "short", "long"] as const;
const PATCH_ID_SKIP_MODES = ["off", "shadow", "on"] as const;
const PROMPT_LAYOUTS = ["legacy", "shared-prefix"] as const;
const VERIFY_ROUTINGS = ["default", "cross-family-non-blockers"] as const;

function asVerifyRouting(v: string | undefined): VerifyRouting | undefined {
  if (v === undefined) return undefined;
  if ((VERIFY_ROUTINGS as readonly string[]).includes(v)) {
    return v as VerifyRouting;
  }
  throw new Error(
    `Invalid verify-routing "${v}". Use: ${VERIFY_ROUTINGS.join(", ")}`,
  );
}

function asPrewarmWaitTimeoutMs(v: string | undefined): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(
      `Invalid prewarm-wait-timeout-ms "${v}". Use a non-negative integer.`,
    );
  }
  return n;
}

function asHarnessName(
  v: string | undefined,
  field: "harness" | "verify-harness" = "verify-harness",
): HarnessName | undefined {
  if (v === undefined) return undefined;
  if ((HARNESSES as readonly string[]).includes(v)) return v as HarnessName;
  throw new Error(`Invalid ${field} "${v}". Use: ${HARNESSES.join(", ")}`);
}

function asPriorComments(v: string | undefined): PriorComments | undefined {
  if (v === undefined) return undefined;
  if ((PRIOR_COMMENTS as readonly string[]).includes(v)) {
    return v as PriorComments;
  }
  throw new Error(
    `Invalid prior-comments "${v}". Use: ${PRIOR_COMMENTS.join(", ")}`,
  );
}

function asReasoning(v: string | undefined): ReasoningEffort | undefined {
  if (v === undefined) return undefined;
  if ((REASONING as readonly string[]).includes(v)) return v as ReasoningEffort;
  throw new Error(`Invalid reasoning "${v}". Use: ${REASONING.join(", ")}`);
}

function asProfile(v: string | undefined): Profile | undefined {
  if (v === undefined) return undefined;
  if ((PROFILES as readonly string[]).includes(v)) return v as Profile;
  throw new Error(`Invalid profile "${v}". Use: ${PROFILES.join(", ")}`);
}

function asCacheRetention(
  v: string | undefined,
): PromptCacheRetention | undefined {
  if (v === undefined) return undefined;
  if ((CACHE_RETENTIONS as readonly string[]).includes(v)) {
    return v as PromptCacheRetention;
  }
  throw new Error(
    `Invalid cache-retention "${v}". Use: ${CACHE_RETENTIONS.join(", ")}`,
  );
}

function asPatchIdSkipMode(v: string | undefined): PatchIdSkipMode | undefined {
  if (v === undefined) return undefined;
  const normalized = v.toLowerCase();
  if ((PATCH_ID_SKIP_MODES as readonly string[]).includes(normalized)) {
    return normalized as PatchIdSkipMode;
  }
  throw new Error(
    `Invalid patch-id-skip "${v}". Use: ${PATCH_ID_SKIP_MODES.join(", ")}`,
  );
}

function asPromptLayout(v: string | undefined): PromptLayout | undefined {
  if (v === undefined) return undefined;
  if ((PROMPT_LAYOUTS as readonly string[]).includes(v)) {
    return v as PromptLayout;
  }
  throw new Error(
    `Invalid prompt-layout "${v}". Use: ${PROMPT_LAYOUTS.join(", ")}`,
  );
}

export type ExplicitConfigInputs = {
  readonly harnessName?: string;
  readonly dirs?: readonly string[];
  readonly model?: string;
  readonly reasoning?: ReasoningEffort;
  readonly verifyHarnessName?: HarnessName;
  readonly verifyModel?: string;
  readonly verifyReasoning?: ReasoningEffort;
  readonly verifyMaxTurns?: number;
  readonly verifyRouting?: VerifyRouting;
  readonly skipUnanimousVerifyForNonBlockers?: boolean;
  readonly repairModel?: string;
  readonly profile?: Profile;
  readonly ensembleModels?: readonly EnsembleLegSpec[];
  readonly maxTurns?: number;
  readonly compactionMaxTokens?: number;
  readonly maxComments?: number;
  readonly inlineDiffMaxChars?: number;
  readonly sharding?: ShardingConfig;
  readonly incremental?: IncrementalConfig;
  readonly priorComments?: PriorComments;
  readonly promptCache?: boolean;
  readonly cacheRetention?: PromptCacheRetention;
  readonly promptLayout?: PromptLayout;
  readonly prewarmPrefix?: boolean;
  readonly prewarmWaitTimeoutMs?: number;
};

export type Config = {
  readonly token: string;
  readonly owner: string;
  readonly repo: string;
  readonly pullNumber: number;
  readonly harnessName: string;
  readonly workdir: string;
  readonly conventionPaths: readonly string[];
  readonly providers: readonly CredentialProvider[];
  /** Directories in scope; several are reviewed together from the repo root. */
  readonly dirs?: readonly string[];
  readonly model: string;
  /** Unset = harness default effort and no reasoning note in the prompt. */
  readonly reasoning?: ReasoningEffort;
  /** Optional harness override for the verification pass. */
  readonly verifyHarnessName?: HarnessName;
  /** Optional model override for the verification pass (cross-model verification). */
  readonly verifyModel?: string;
  /** Optional reasoning override for the verification pass. */
  readonly verifyReasoning?: ReasoningEffort;
  /** Optional max tool turns override for the verification pass (default 6). */
  readonly verifyMaxTurns?: number;
  /** Verification routing mode ("default" | "cross-family-non-blockers"). */
  readonly verifyRouting?: VerifyRouting;
  /** Skip agentic verification for unanimous 2/2+ cross-family non-blocker findings. */
  readonly skipUnanimousVerifyForNonBlockers?: boolean;
  /** Optional model override for pure JSON syntax repair calls. */
  readonly repairModel?: string;
  readonly guidance?: string;
  readonly promptFile?: string;
  readonly configPath?: string;
  readonly reviewerFilter?: string;
  /** Optional scope slug isolating combined summaries, baselines, check runs, and stale-review dismissal. */
  readonly commentScope?: string;
  readonly profile: Profile;
  readonly verify: boolean;
  readonly full: boolean;
  readonly ensembleModels: readonly EnsembleLegSpec[];
  readonly skills: readonly string[];
  readonly timezone: string;
  readonly whipConfig?: WhipConfig;
  readonly maxTurns?: number;
  /** Optional context compaction token threshold for built-in pi sessions (default 64,000). */
  readonly compactionMaxTokens?: number;
  /** Explicit LOUPE_COMPACTION_MAX_TOKENS override (wins over per-reviewer and per-leg config). */
  readonly compactionMaxTokensOverride?: number;
  /** Opt-in type-check command, env-only (see build note). */
  readonly verifyCommand?: string;
  /** Optional glob list gating which reviewers await `verifyCommand`. */
  readonly verifyCommandGlobs?: readonly string[];
  readonly maxComments?: number;
  readonly inlineDiffMaxChars?: number;
  readonly sharding?: ShardingConfig;
  /** Incremental review settings (e.g. `patchIdSkip`: `"off" | "shadow" | "on"`). */
  readonly incremental?: IncrementalConfig;
  /** Explicit input/file value only; core defaults to "resolve". */
  readonly priorComments?: PriorComments;
  /** File value only; core defaults to true. */
  readonly procedure?: boolean;
  /** Deduplicate the same finding across reviewers before posting (default true). */
  readonly crossReviewerDedup: boolean;
  /** Publish each reviewer as it finishes with post-publish dedup (default false). */
  readonly streamingPublication?: boolean;
  /** Input -> file -> builtin true. false skips the prompt-cache key. */
  readonly promptCache?: boolean;
  /** Prompt cache retention policy ("none" | "short" | "long"). */
  readonly cacheRetention?: PromptCacheRetention;
  /** Explicit Action input / LOUPE_CACHE_RETENTION override (wins over per-reviewer and per-leg config). */
  readonly cacheRetentionOverride?: PromptCacheRetention;
  /** Prompt layout mode ("legacy" | "shared-prefix"). Unset defaults to "legacy". */
  readonly promptLayout?: PromptLayout;
  /** Pre-warm shared prompt prefixes before parallel fan-out (defaults to true for shared-prefix, false for legacy). */
  readonly prewarmPrefix?: boolean;
  /** Max milliseconds to await a keyed/explicit-cache pre-warm before parallel fan-out (default 25000). */
  readonly prewarmWaitTimeoutMs?: number;
  /** Explicit LOUPE_* overrides that outrank per-reviewer .loupe.json settings. */
  readonly explicitInputs?: ExplicitConfigInputs;
  /** Optional top-level precedents file path relative to `configPath`. */
  readonly precedentsFile?: string;
  /** Learned-precedents Markdown pre-loaded from the config checkout. */
  readonly precedentsText?: string;
  /** Compute git churn hotspots for changed files (default true). */
  readonly hotspots?: boolean;
  /** Optional top-level incident memory file path relative to `configPath`. */
  readonly incidentMemoryFile?: string;
  /** Incident memory Markdown pre-loaded from the config checkout. */
  readonly incidentMemoryText?: string;
  /** PR title regex patterns that fast-skip non-full runs. */
  readonly skipTitlePatterns?: readonly string[];
  /** True when the workflow holds a serialized per-PR concurrency lock (`cancel-in-progress: false`). */
  readonly serializedPrLock?: boolean;
  /** Seconds between conditional ETag PR polls (default 15; 0 disables proactive polling). */
  readonly pollIntervalSeconds?: number;
  readonly eventName?: string;
  readonly eventPath?: string;
};

const CHAT_RUNNER_EVENTS = new Set(["workflow_dispatch", "workflow_run"]);

/**
 * Resolve the effective event name and payload path. `LOUPE_EVENT_NAME` /
 * `LOUPE_EVENT_PATH` are honored ONLY when the real workflow trigger is
 * `workflow_run` or `workflow_dispatch` (and both are provided), allowing a
 * public repo to split its unprivileged `issue_comment` gate from a privileged
 * runner workflow without ever allowing `pull_request_target` (or any other
 * trigger) to be masked.
 */
export function resolveEventContext(env: {
  readonly GITHUB_EVENT_NAME?: string;
  readonly GITHUB_EVENT_PATH?: string;
  readonly LOUPE_EVENT_NAME?: "issue_comment" | "pull_request_review_comment";
  readonly LOUPE_EVENT_PATH?: string;
}): {
  readonly eventName?: string;
  readonly eventPath?: string;
} {
  if (
    env.GITHUB_EVENT_NAME &&
    CHAT_RUNNER_EVENTS.has(env.GITHUB_EVENT_NAME) &&
    env.LOUPE_EVENT_NAME &&
    env.LOUPE_EVENT_PATH
  ) {
    return {
      eventName: env.LOUPE_EVENT_NAME,
      eventPath: env.LOUPE_EVENT_PATH,
    };
  }
  return {
    eventName: env.GITHUB_EVENT_NAME,
    eventPath: env.GITHUB_EVENT_PATH,
  };
}

export function loadConfig(
  logger: Logger = createRootLogger("loupe-config"),
): Config {
  const env = envSchema.parse(process.env);
  const [owner, repo] = env.GITHUB_REPOSITORY.split("/") as [string, string];
  const workdir = env.GITHUB_WORKSPACE ?? process.cwd();
  const { eventName, eventPath } = resolveEventContext(env);
  // Config/prompt paths are relative to the checked-out repo, not the action's
  // own cwd (the composite action runs from its own directory).
  const inWorkspace = (p: string): string => resolve(workdir, p);

  const configPath = env.LOUPE_CONFIG
    ? inWorkspace(env.LOUPE_CONFIG)
    : undefined;
  const allowedProviderHosts = parseAllowedProviderHosts(
    env.LOUPE_ALLOWED_PROVIDER_HOSTS,
  );
  // Top-level review defaults from .loupe.json. Precedence for the movable
  // settings: Action input (explicit) → file → loupe's built-in default. The
  // whip guard contains the PR-supplied provider host (see loadSettings).
  const file: LoupeSettings = configPath
    ? loadSettings(configPath, { allowedProviderHosts, logger })
    : {};

  const explicitHarnessName = asHarnessName(env.LOUPE_HARNESS, "harness");
  const explicitDirs = asDirs(env.LOUPE_DIR);
  const explicitModel = env.LOUPE_MODEL;
  const explicitReasoning = asReasoning(env.LOUPE_REASONING);
  const explicitVerifyHarnessName = asHarnessName(
    env.LOUPE_VERIFY_HARNESS,
    "verify-harness",
  );
  const explicitVerifyModel = env.LOUPE_VERIFY_MODEL;
  const explicitVerifyReasoning = asReasoning(env.LOUPE_VERIFY_REASONING);
  const explicitVerifyMaxTurns = asVerifyMaxTurns(env.LOUPE_VERIFY_MAX_TURNS);
  const explicitVerifyRouting = asVerifyRouting(env.LOUPE_VERIFY_ROUTING);
  const explicitSkipUnanimousVerifyForNonBlockers =
    env.LOUPE_SKIP_UNANIMOUS_VERIFY_FOR_NON_BLOCKERS;
  const explicitRepairModel = env.LOUPE_REPAIR_MODEL;
  const explicitProfile = asProfile(env.LOUPE_PROFILE);
  const explicitEnsembleModels = (() => {
    const fromEnv = env.LOUPE_ENSEMBLE.split(",")
      .map((m) => m.trim())
      .filter(Boolean);
    if (fromEnv.length === 1) {
      throw new Error(
        `Invalid LOUPE_ENSEMBLE "${env.LOUPE_ENSEMBLE}": at least 2 models are required`,
      );
    }
    if (fromEnv.length >= 2) {
      const dup = findDuplicateEnsembleLeg(fromEnv);
      if (dup) {
        throw new Error(
          `Invalid LOUPE_ENSEMBLE "${env.LOUPE_ENSEMBLE}": duplicate canonical model "${dup.canonicalModel}"`,
        );
      }
      return fromEnv;
    }
    return undefined;
  })();
  const explicitMaxTurns = asMaxTurns(env.LOUPE_MAX_TURNS);
  const explicitCompactionMaxTokens = asCompactionMaxTokens(
    env.LOUPE_COMPACTION_MAX_TOKENS,
  );
  const explicitMaxComments = asMaxComments(env.LOUPE_MAX_COMMENTS);
  const explicitPriorComments = asPriorComments(env.LOUPE_PRIOR_COMMENTS);
  const explicitPromptCache = env.LOUPE_PROMPT_CACHE;
  const explicitCacheRetention = asCacheRetention(env.LOUPE_CACHE_RETENTION);
  const envPatchIdSkip = asPatchIdSkipMode(env.LOUPE_PATCH_ID_SKIP);
  const inputPatchIdSkip = asPatchIdSkipMode(env.LOUPE_PATCH_ID_SKIP_INPUT);
  // Workflow env `LOUPE_PATCH_ID_SKIP` takes precedence over `patch-id-skip`
  // input so `LOUPE_PATCH_ID_SKIP=off` always works as an emergency kill switch.
  const explicitPatchIdSkip = envPatchIdSkip ?? inputPatchIdSkip;
  const explicitIncremental: IncrementalConfig | undefined =
    explicitPatchIdSkip !== undefined
      ? { patchIdSkip: explicitPatchIdSkip }
      : undefined;
  const explicitPromptLayout = asPromptLayout(env.LOUPE_PROMPT_LAYOUT);
  const explicitPrewarmPrefix = env.LOUPE_PREWARM_PREFIX;
  const explicitPrewarmWaitTimeoutMs = asPrewarmWaitTimeoutMs(
    env.LOUPE_PREWARM_WAIT_TIMEOUT_MS,
  );
  const explicitInputs: ExplicitConfigInputs = {
    ...(explicitHarnessName !== undefined
      ? { harnessName: explicitHarnessName }
      : {}),
    ...(explicitDirs !== undefined ? { dirs: explicitDirs } : {}),
    ...(explicitModel !== undefined ? { model: explicitModel } : {}),
    ...(explicitReasoning !== undefined
      ? { reasoning: explicitReasoning }
      : {}),
    ...(explicitVerifyHarnessName !== undefined
      ? { verifyHarnessName: explicitVerifyHarnessName }
      : {}),
    ...(explicitVerifyModel !== undefined
      ? { verifyModel: explicitVerifyModel }
      : {}),
    ...(explicitVerifyReasoning !== undefined
      ? { verifyReasoning: explicitVerifyReasoning }
      : {}),
    ...(explicitVerifyMaxTurns !== undefined
      ? { verifyMaxTurns: explicitVerifyMaxTurns }
      : {}),
    ...(explicitVerifyRouting !== undefined
      ? { verifyRouting: explicitVerifyRouting }
      : {}),
    ...(explicitSkipUnanimousVerifyForNonBlockers !== undefined
      ? {
          skipUnanimousVerifyForNonBlockers:
            explicitSkipUnanimousVerifyForNonBlockers,
        }
      : {}),
    ...(explicitRepairModel !== undefined
      ? { repairModel: explicitRepairModel }
      : {}),
    ...(explicitProfile !== undefined ? { profile: explicitProfile } : {}),
    ...(explicitEnsembleModels !== undefined
      ? { ensembleModels: explicitEnsembleModels }
      : {}),
    ...(explicitMaxTurns !== undefined ? { maxTurns: explicitMaxTurns } : {}),
    ...(explicitCompactionMaxTokens !== undefined
      ? { compactionMaxTokens: explicitCompactionMaxTokens }
      : {}),
    ...(explicitMaxComments !== undefined
      ? { maxComments: explicitMaxComments }
      : {}),
    ...(explicitPriorComments !== undefined
      ? { priorComments: explicitPriorComments }
      : {}),
    ...(explicitPromptCache !== undefined
      ? { promptCache: explicitPromptCache }
      : {}),
    ...(explicitCacheRetention !== undefined
      ? { cacheRetention: explicitCacheRetention }
      : {}),
    ...(explicitIncremental !== undefined
      ? { incremental: explicitIncremental }
      : {}),
    ...(explicitPromptLayout !== undefined
      ? { promptLayout: explicitPromptLayout }
      : {}),
    ...(explicitPrewarmPrefix !== undefined
      ? { prewarmPrefix: explicitPrewarmPrefix }
      : {}),
    ...(explicitPrewarmWaitTimeoutMs !== undefined
      ? { prewarmWaitTimeoutMs: explicitPrewarmWaitTimeoutMs }
      : {}),
  };

  return {
    token: env.GITHUB_TOKEN,
    owner,
    repo,
    pullNumber: resolvePullNumber(env.LOUPE_PR_NUMBER, eventPath),
    harnessName: explicitHarnessName ?? file.harness ?? "pi",
    workdir,
    conventionPaths: env.LOUPE_CONVENTION_PATHS.split(",")
      .map((p) => p.trim())
      .filter(Boolean),
    providers: buildProviders(env),
    dirs: explicitDirs ?? file.dirs,
    model:
      explicitModel ??
      file.model ??
      (file.pi ?? file.whip)?.defaultModel ??
      (file.pi ?? file.whip)?.models[0] ??
      "moonshotai/kimi-k3.1-pro",
    reasoning: explicitReasoning ?? file.reasoning,
    verifyHarnessName: explicitVerifyHarnessName ?? file.verifyHarness,
    verifyModel: explicitVerifyModel ?? file.verifyModel,
    verifyReasoning: explicitVerifyReasoning ?? file.verifyReasoning,
    verifyMaxTurns: explicitVerifyMaxTurns ?? file.verifyMaxTurns,
    verifyRouting: explicitVerifyRouting ?? file.verifyRouting,
    skipUnanimousVerifyForNonBlockers:
      explicitSkipUnanimousVerifyForNonBlockers ??
      file.skipUnanimousVerifyForNonBlockers,
    repairModel: explicitRepairModel ?? file.repairModel,
    guidance: env.LOUPE_PROMPT_FILE
      ? readFileSync(inWorkspace(env.LOUPE_PROMPT_FILE), "utf8")
      : undefined,
    promptFile: env.LOUPE_PROMPT_FILE
      ? inWorkspace(env.LOUPE_PROMPT_FILE)
      : undefined,
    configPath,
    reviewerFilter: env.LOUPE_REVIEWER,
    commentScope:
      normalizeCommentScope(env.LOUPE_COMMENT_SCOPE) ?? file.commentScope,
    profile: explicitProfile ?? file.profile ?? "chill",
    verify: env.LOUPE_VERIFY ?? file.verify ?? true,
    full: env.LOUPE_FULL,
    ensembleModels:
      explicitEnsembleModels ??
      (explicitModel === undefined ? (file.ensemble ?? []) : []),
    skills: env.LOUPE_SKILLS.split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    timezone: env.LOUPE_TIMEZONE ?? file.timezone ?? "UTC",
    maxTurns: explicitMaxTurns ?? file.maxTurns,
    compactionMaxTokens:
      explicitCompactionMaxTokens ?? file.compactionMaxTokens,
    compactionMaxTokensOverride: explicitCompactionMaxTokens,
    // Env-only by design: verifyCommand executes a shell command in the runner,
    // and `file` is the PR-head .loupe.json (attacker-controlled on forks). It
    // must come from the base-controlled workflow env, never from head config.
    verifyCommand: env.LOUPE_VERIFY_COMMAND,
    verifyCommandGlobs: env.LOUPE_VERIFY_COMMAND_GLOBS
      ? env.LOUPE_VERIFY_COMMAND_GLOBS.split(",")
          .map((g) => g.trim())
          .filter(Boolean)
      : undefined,
    maxComments: explicitMaxComments ?? file.maxComments,
    inlineDiffMaxChars: file.inlineDiffMaxChars,
    sharding: file.sharding,
    incremental: (() => {
      const patchIdSkip = explicitPatchIdSkip ?? file.incremental?.patchIdSkip;
      return patchIdSkip !== undefined ? { patchIdSkip } : undefined;
    })(),
    priorComments: explicitPriorComments ?? file.priorComments,
    procedure: file.procedure,
    crossReviewerDedup:
      env.LOUPE_CROSS_REVIEWER_DEDUP ?? file.crossReviewerDedup ?? true,
    streamingPublication:
      env.LOUPE_STREAMING_PUBLICATION ?? file.streamingPublication ?? false,
    promptCache: explicitPromptCache ?? file.promptCache,
    cacheRetention: explicitCacheRetention ?? file.cacheRetention,
    cacheRetentionOverride: explicitCacheRetention,
    promptLayout: explicitPromptLayout ?? file.promptLayout,
    prewarmPrefix: explicitPrewarmPrefix ?? file.prewarmPrefix,
    prewarmWaitTimeoutMs:
      explicitPrewarmWaitTimeoutMs ?? file.prewarmWaitTimeoutMs,
    explicitInputs,
    precedentsFile: file.precedentsFile,
    precedentsText: file.precedentsText,
    hotspots: file.hotspots,
    incidentMemoryFile: file.incidentMemoryFile,
    incidentMemoryText: file.incidentMemoryText,
    skipTitlePatterns: file.skipTitlePatterns,
    serializedPrLock: env.LOUPE_SERIALIZED_PR_LOCK,
    pollIntervalSeconds: asPollIntervalSeconds(env.LOUPE_POLL_INTERVAL_SECONDS),
    whipConfig: file.pi ?? file.whip,
    eventName,
    eventPath,
  };
}

function resolvePullNumber(
  explicit: number | undefined,
  eventPath: string | undefined,
): number {
  if (explicit) return explicit;
  if (eventPath) {
    const event: unknown = JSON.parse(readFileSync(eventPath, "utf8"));
    // pull_request events carry pull_request.number; issue_comment on a PR
    // carries issue.number alongside issue.pull_request; plain GitHub Issues
    // omit issue.pull_request and must be ignored.
    const parsed = z
      .object({
        pull_request: z.object({ number: z.number() }).optional(),
        issue: z
          .object({
            number: z.number(),
            pull_request: z.unknown().optional(),
          })
          .optional(),
      })
      .safeParse(event);
    const n = parsed.success
      ? (parsed.data.pull_request?.number ??
        (parsed.data.issue?.pull_request
          ? parsed.data.issue.number
          : undefined))
      : undefined;
    if (n) return n;
  }
  throw new Error(
    "Could not determine PR number: set LOUPE_PR_NUMBER or run on a pull_request/comment event",
  );
}

/** Build a provider chain from a comma-separated spec like "env,dotenv,infisical". */
export function resolveProviders(
  spec: string,
  infisical: { env?: string; projectId?: string } = {},
): readonly CredentialProvider[] {
  return spec
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((name) => {
      switch (name) {
        case "env":
          return envProvider();
        case "dotenv":
          return dotenvProvider();
        case "infisical":
          return infisicalProvider(infisical);
        default:
          throw new Error(`Unknown credential provider "${name}"`);
      }
    });
}

function buildProviders(
  env: z.infer<typeof envSchema>,
): readonly CredentialProvider[] {
  return resolveProviders(env.LOUPE_CREDENTIAL_PROVIDERS, {
    env: env.LOUPE_INFISICAL_ENV,
    projectId: env.LOUPE_INFISICAL_PROJECT_ID,
  });
}

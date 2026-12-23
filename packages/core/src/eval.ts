import { execFile } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import type { Harness, PromptCacheRetention, WhipConfig } from "@loupe/harness";
import type { Logger } from "@loupe/logger";
import { z } from "zod";

import {
  dedupeFindings,
  findDuplicateEnsembleLeg,
  isStrictDuplicateFinding,
} from "./ensemble";
import type { LocalReviewRequest, ReviewResult, ReviewRunCache } from "./index";
import { parseUnifiedDiff, type LocalDiffContext } from "./local";
import { resolveWithin } from "./paths";
import type { ReasoningEffort } from "./prompt";
import type { FindingOutcomeKind, ReplayDatasetEntry } from "./scorecard";
import {
  severityRank,
  type EnsembleLegSpec,
  type EnsembleModelInput,
  type Finding,
  type HarnessName,
  type Profile,
  type Severity,
} from "./types";

const DEFAULT_LINE_TOLERANCE = 15;
const DEFAULT_MIN_SIMILARITY = 0.25;
const DEFAULT_CONCURRENCY = 2;
const REGRESSION_THRESHOLD = 0.02;
const FLOAT_EPSILON = 1e-9;
const GIT_TIMEOUT_MS = 60_000;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const DEFAULT_CONVENTION_PATHS: readonly string[] = [
  "CLAUDE.md",
  "AGENTS.md",
  ".loupe.md",
  "CONTRIBUTING.md",
];

const STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "that",
  "this",
  "with",
  "from",
  "are",
  "was",
  "were",
  "but",
  "can",
  "will",
  "has",
  "have",
  "had",
  "its",
  "into",
  "onto",
  "when",
  "where",
  "which",
  "while",
  "who",
  "whom",
  "why",
  "how",
  "all",
  "any",
  "both",
  "each",
  "few",
  "more",
  "most",
  "other",
  "some",
  "such",
  "only",
  "own",
  "same",
  "than",
  "too",
  "very",
  "just",
  "also",
  "been",
  "being",
  "does",
  "did",
  "about",
  "above",
  "after",
  "again",
  "against",
  "because",
  "before",
  "below",
  "between",
  "during",
  "further",
  "here",
  "there",
  "these",
  "those",
  "they",
  "them",
  "their",
  "through",
  "under",
  "until",
  "would",
  "could",
  "should",
  "might",
  "our",
  "out",
  "over",
  "then",
  "once",
  "your",
  "you",
]);

const severityLiteralSchema = z.enum(["blocker", "warning", "nit"]);
const outcomeLiteralSchema = z.enum(["fixed", "dismissed", "ignored", "open"]);

const replayDatasetEntrySchema = z.object({
  pr: z.number().int().positive(),
  url: z.string(),
  prTitle: z.string().optional(),
  prDescription: z.string().optional(),
  baseSha: z.string(),
  headSha: z.string(),
  reviewer: z.string().min(1),
  severity: severityLiteralSchema,
  path: z.string().min(1),
  line: z.number().int().nullable(),
  title: z.string(),
  body: z.string(),
  outcome: outcomeLiteralSchema,
  humanReply: z.string().nullable(),
});

const predictedFindingSchema = z.object({
  reviewer: z.string().min(1).optional(),
  severity: severityLiteralSchema.default("warning"),
  path: z.string().min(1),
  line: z.number().int().nullable().optional(),
  title: z.string().optional(),
  body: z.string(),
});

const flatPredictionRowSchema = predictedFindingSchema.extend({
  pr: z.number().int().positive(),
  baseSha: z.string().optional(),
  headSha: z.string().optional(),
  durationMs: z.number().nonnegative().optional(),
});

const casePredictionRowSchema = z.object({
  pr: z.number().int().positive(),
  baseSha: z.string().optional(),
  headSha: z.string().optional(),
  status: z.enum(["completed", "failed"]).optional(),
  error: z.string().optional(),
  durationMs: z.number().nonnegative().optional(),
  findings: z.array(predictedFindingSchema),
});

const evalHarnessSchema = z.enum(["whip", "pi", "claude", "codex"]);
const evalCacheRetentionSchema = z.enum(["none", "short", "long"]);

const evalEnsembleEntrySchema = z.union([
  z.string().trim().min(1),
  z
    .object({
      model: z.string().trim().min(1),
      harness: evalHarnessSchema.optional(),
      reasoning: z.enum(["low", "medium", "high"]).optional(),
      maxTurns: z.number().int().positive().optional(),
      compactionMaxTokens: z.number().int().positive().optional(),
      cacheRetention: evalCacheRetentionSchema.optional(),
    })
    .strict(),
]);

const evalEnsembleSchema = z
  .array(evalEnsembleEntrySchema)
  .min(2)
  .superRefine((entries, ctx) => {
    const dup = findDuplicateEnsembleLeg(entries);
    if (dup) {
      ctx.addIssue({
        code: "custom",
        path: [dup.index],
        message: `duplicate ensemble leg "${dup.canonicalModel}" (matches index ${dup.firstIndex} with identical model, harness, and reasoning); differentiate harness or reasoning or use distinct models`,
      });
    }
  });

const evalReviewerConfigSchema = z.object({
  name: z.string().min(1),
  harness: evalHarnessSchema.optional(),
  prompt: z.string().optional(),
  promptFile: z.string().optional(),
  include: z.array(z.string()).optional(),
  exclude: z.array(z.string()).optional(),
  whenChanged: z.array(z.string()).optional(),
  model: z.string().optional(),
  reasoning: z.enum(["low", "medium", "high"]).optional(),
  agentic: z.boolean().optional(),
  profile: z.enum(["quiet", "chill", "assertive"]).optional(),
  verify: z.boolean().optional(),
  verifyHarness: evalHarnessSchema.optional(),
  verifyModel: z.string().optional(),
  verifyReasoning: z.enum(["low", "medium", "high"]).optional(),
  verifyMaxTurns: z.number().int().positive().optional(),
  pathInstructions: z
    .array(z.object({ glob: z.string(), instruction: z.string() }))
    .optional(),
  ensemble: evalEnsembleSchema.optional(),
  skills: z.array(z.string()).optional(),
  maxTurns: z.number().int().positive().optional(),
  compactionMaxTokens: z.number().int().positive().optional(),
  maxComments: z.number().int().positive().optional(),
  procedure: z.boolean().optional(),
  promptCache: z.boolean().optional(),
  cacheRetention: evalCacheRetentionSchema.optional(),
  dir: z.union([z.string(), z.array(z.string())]).optional(),
  precedentsFile: z.string().min(1).optional(),
  hotspots: z.boolean().optional(),
  incidentMemoryFile: z.string().min(1).optional(),
});

const evalConfigSchema = z
  .object({
    reviewers: z.array(evalReviewerConfigSchema).min(1),
    skills: z.array(z.string()).optional(),
    precedentsFile: z.string().min(1).optional(),
    hotspots: z.boolean().optional(),
    incidentMemoryFile: z.string().min(1).optional(),
    harness: evalHarnessSchema.optional(),
    model: z.string().optional(),
    reasoning: z.enum(["low", "medium", "high"]).optional(),
    verifyHarness: evalHarnessSchema.optional(),
    verifyModel: z.string().optional(),
    verifyReasoning: z.enum(["low", "medium", "high"]).optional(),
    verifyMaxTurns: z.number().int().positive().optional(),
    ensemble: evalEnsembleSchema.optional(),
    profile: z.enum(["quiet", "chill", "assertive"]).optional(),
    timezone: z.string().optional(),
    dir: z.union([z.string(), z.array(z.string())]).optional(),
    maxTurns: z.number().int().positive().optional(),
    compactionMaxTokens: z.number().int().positive().optional(),
    maxComments: z.number().int().positive().optional(),
    procedure: z.boolean().optional(),
    promptCache: z.boolean().optional(),
    cacheRetention: evalCacheRetentionSchema.optional(),
  })
  .superRefine((cfg, ctx) => {
    if (cfg.ensemble && !findDuplicateEnsembleLeg(cfg.ensemble)) {
      const dup = findDuplicateEnsembleLeg(cfg.ensemble, {
        harness: cfg.harness,
        reasoning: cfg.reasoning,
      });
      if (dup) {
        ctx.addIssue({
          code: "custom",
          path: ["ensemble", dup.index],
          message: `duplicate ensemble leg "${dup.canonicalModel}" after inheriting top-level harness/reasoning (matches index ${dup.firstIndex})`,
        });
      }
    }
    cfg.reviewers.forEach((r, idx) => {
      if (r.ensemble && !findDuplicateEnsembleLeg(r.ensemble)) {
        const dup = findDuplicateEnsembleLeg(r.ensemble, {
          harness: r.harness ?? cfg.harness,
          reasoning: r.reasoning ?? cfg.reasoning,
        });
        if (dup) {
          ctx.addIssue({
            code: "custom",
            path: ["reviewers", idx, "ensemble", dup.index],
            message: `duplicate ensemble leg "${dup.canonicalModel}" after inheriting reviewer harness/reasoning (matches index ${dup.firstIndex})`,
          });
        }
      }
    });
  });

export type ReplayCase = {
  readonly key: string;
  readonly pr: number;
  readonly url: string;
  readonly prTitle?: string;
  readonly prDescription?: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly reviewers: readonly string[];
  readonly entries: readonly ReplayDatasetEntry[];
  readonly fixedFindings: readonly ReplayDatasetEntry[];
  readonly dismissedFindings: readonly ReplayDatasetEntry[];
  readonly otherFindings: readonly ReplayDatasetEntry[];
};

export type PredictedEvalFinding = {
  readonly reviewer?: string;
  readonly severity: Severity;
  readonly path: string;
  readonly line?: number | null;
  readonly title?: string;
  readonly body: string;
};

export type MatchFindingsOptions = {
  readonly lineTolerance?: number;
  readonly minSimilarity?: number;
};

export type MatchedFindingPair = {
  readonly predicted: PredictedEvalFinding;
  readonly groundTruth: ReplayDatasetEntry;
  readonly similarity: number;
  readonly lineDelta: number | null;
};

export type FindingMatchResult = {
  readonly matchedFixed: readonly MatchedFindingPair[];
  readonly missedFixed: readonly ReplayDatasetEntry[];
  readonly matchedDismissed: readonly MatchedFindingPair[];
  readonly avoidedDismissed: readonly ReplayDatasetEntry[];
  readonly novelPredictions: readonly PredictedEvalFinding[];
};

export type ReplayCaseResult = {
  readonly pr: number;
  readonly url: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly status: "completed" | "failed";
  readonly error?: string;
  readonly durationMs: number;
  readonly predicted: readonly PredictedEvalFinding[];
  readonly match: FindingMatchResult;
};

export type EvalReportMeta = {
  readonly generatedAt?: string;
  readonly repo?: string;
  readonly harness?: string;
  readonly model?: string;
  readonly reasoning?: ReasoningEffort;
  readonly verify?: boolean;
  readonly verifyModel?: string;
  readonly verifyReasoning?: ReasoningEffort;
  readonly reviewerFilter?: string;
  readonly label?: string;
};

export type LatencySummary = {
  readonly p50: number | null;
  readonly p90: number | null;
  readonly max: number | null;
  readonly mean: number | null;
  readonly sampleCount: number;
};

export type EvalReviewerMetrics = {
  readonly reviewer: string;
  readonly matchedFixed: number;
  readonly totalFixed: number;
  readonly fixedRecall: number | null;
  readonly matchedDismissed: number;
  readonly totalDismissed: number;
  readonly dismissedFpRate: number | null;
  readonly estimatedPrecision: number | null;
  readonly precisionDenominator: number;
  readonly novelCount: number;
};

export type EvalReport = {
  readonly generatedAt: string;
  readonly meta: EvalReportMeta;
  readonly totalCases: number;
  readonly completedCases: number;
  readonly failedCases: number;
  readonly matchedFixed: number;
  readonly totalFixed: number;
  readonly fixedRecall: number | null;
  readonly matchedDismissed: number;
  readonly totalDismissed: number;
  readonly dismissedFpRate: number | null;
  readonly estimatedPrecision: number | null;
  readonly precisionDenominator: number;
  readonly novelCount: number;
  readonly latencyMs: LatencySummary;
  readonly byReviewer: readonly EvalReviewerMetrics[];
  readonly cases: readonly ReplayCaseResult[];
};

export type EvalComparison = {
  readonly recallDelta: number | null;
  readonly fpRateDelta: number | null;
  readonly precisionDelta: number | null;
  readonly p90LatencyDeltaMs: number | null;
  readonly regressed: boolean;
  readonly reasons: readonly string[];
};

export const CONFINED_EVAL_HARNESSES: ReadonlySet<HarnessName> = new Set([
  "pi",
]);

/**
 * Enforce replay eval harness confinement fail-closed.
 *
 * Replay datasets include untrusted PR titles, descriptions, diffs, and checked-out
 * files. Only `pi` confines file reads to the temporary worktree without shell access.
 * Unconfined harnesses (`whip`, `claude`, `codex`) require an explicit opt-in.
 */
export function assertAllowedEvalHarness(
  harnessName: string,
  allowUnconfinedHarness = false,
): void {
  if (allowUnconfinedHarness) return;
  if (CONFINED_EVAL_HARNESSES.has(harnessName as HarnessName)) return;
  throw new Error(
    `Replay eval refuses unconfined harness "${harnessName}" by default because its tools are not confined to the temporary worktree. Use the confined "pi" harness, or pass --allow-unconfined-harness (allowUnconfinedHarness: true) to explicitly opt in.`,
  );
}

export type RunReplayEvalOptions = {
  readonly repoDir: string;
  readonly entries: readonly ReplayDatasetEntry[];
  readonly limit?: number;
  readonly concurrency?: number;
  readonly harness: Harness;
  readonly harnessEnv?: Record<string, string>;
  /**
   * Explicitly allow shell-capable / unconfined harnesses (`whip`, `claude`, `codex`)
   * during replay evaluation. Defaults to `false` (only confined `pi` is allowed).
   */
  readonly allowUnconfinedHarness?: boolean;
  readonly whipConfig?: WhipConfig;
  readonly model?: string;
  readonly reasoning?: ReasoningEffort;
  readonly verify?: boolean;
  readonly verifyHarness?: Harness;
  readonly verifyHarnessEnv?: Record<string, string>;
  readonly verifyModel?: string;
  readonly verifyReasoning?: ReasoningEffort;
  readonly verifyMaxTurns?: number;
  /**
   * Optional resolver for named harnesses (`verifyHarness` and per-leg
   * `ensemble[].harness`) declared in `.loupe.json`. Results are cached per
   * harness name for the duration of the replay run.
   */
  readonly resolveHarness?: (
    harnessName: HarnessName,
  ) => Promise<{ harness: Harness; harnessEnv: Record<string, string> }>;
  readonly reviewerFilter?: string;
  readonly configPath?: string;
  readonly precedentsText?: string;
  readonly conventionPaths?: readonly string[];
  readonly profile?: Profile;
  readonly agentic?: boolean;
  readonly maxTurns?: number;
  readonly compactionMaxTokens?: number;
  readonly matchOptions?: MatchFindingsOptions;
  readonly label?: string;
  readonly logger?: Logger;
};

type ResolvedEvalReviewer = {
  readonly name: string;
  readonly harness?: HarnessName;
  readonly guidance?: string;
  readonly include?: readonly string[];
  readonly exclude?: readonly string[];
  readonly whenChanged?: readonly string[];
  readonly model?: string;
  readonly reasoning?: ReasoningEffort;
  readonly agentic?: boolean;
  readonly profile?: Profile;
  readonly verify?: boolean;
  readonly verifyHarness?: HarnessName;
  readonly verifyModel?: string;
  readonly verifyReasoning?: ReasoningEffort;
  readonly verifyMaxTurns?: number;
  readonly pathInstructions?: readonly { glob: string; instruction: string }[];
  readonly ensemble?: readonly EnsembleLegSpec[];
  readonly skills?: readonly string[];
  readonly maxTurns?: number;
  readonly compactionMaxTokens?: number;
  readonly maxComments?: number;
  readonly procedure?: boolean;
  readonly promptCache?: boolean;
  readonly cacheRetention?: PromptCacheRetention;
  readonly dirs?: readonly string[];
  readonly timezone?: string;
  readonly precedentsText?: string;
  readonly hotspots?: boolean;
  readonly incidentMemoryText?: string;
};

type ResolvedEvalReviewerWithHarnesses = ResolvedEvalReviewer & {
  readonly resolvedHarness?: Harness;
  readonly resolvedHarnessEnv?: Record<string, string>;
  readonly resolvedVerifyHarness?: Harness;
  readonly resolvedVerifyHarnessEnv?: Record<string, string>;
  readonly resolvedEnsembleModels?: readonly EnsembleModelInput[];
};

type GitExecResult = {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
};

function makeNoopLogger(): Logger {
  const logger: Logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    child: () => logger,
  };
  return logger;
}

function caseKey(pr: number, baseSha: string, headSha: string): string {
  return `${pr}:${baseSha}:${headSha}`;
}

function normalizeEvalPath(rawPath: string): string {
  return rawPath
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/|\/)+/, "");
}

function normalizeTextForFallback(text: string): string {
  return text.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}

function tokenizeForMatch(text: string): ReadonlySet<string> {
  const expanded = text
    .normalize("NFKC")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase();
  const tokens = new Set<string>();
  // Match Unicode letter/number runs so non-ASCII languages (Cyrillic, Greek,
  // Arabic, CJK, accented Latin) tokenize instead of yielding empty sets.
  const matches = expanded.match(/[\p{L}\p{N}]+/gu);
  if (!matches) return tokens;
  for (const token of matches) {
    const isAscii = /^[a-z0-9]+$/.test(token);
    if (isAscii) {
      if (token.length >= 3 && !STOPWORDS.has(token)) {
        tokens.add(token);
      }
      continue;
    }
    // For ideographic scripts without spaces (e.g. CJK), emit individual
    // characters plus adjacent bigrams so slight phrasing edits still overlap.
    if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(token)) {
      const chars = Array.from(token);
      for (let i = 0; i < chars.length; i++) {
        const ch = chars[i];
        if (ch) tokens.add(ch);
        if (i + 1 < chars.length) {
          tokens.add(`${ch}${chars[i + 1]}`);
        }
      }
    } else if (token.length >= 2) {
      tokens.add(token);
    }
  }
  return tokens;
}

function jaccardSimilarity(
  a: ReadonlySet<string>,
  b: ReadonlySet<string>,
): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) intersection++;
  }
  const union = a.size + b.size - intersection;
  return union > 0 ? intersection / union : 0;
}

function formatZodIssues(err: z.ZodError): string {
  return err.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
      return `${path}${issue.message}`;
    })
    .join("; ");
}

/**
 * Parse a replay dataset JSONL string into validated `ReplayDatasetEntry` items.
 * Ignores blank lines and throws clear 1-based line-numbered errors on malformed JSON
 * or missing/invalid required fields.
 */
export function parseReplayDatasetJsonl(jsonl: string): ReplayDatasetEntry[] {
  const lines = jsonl.split(/\r?\n/);
  const entries: ReplayDatasetEntry[] = [];

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]?.trim() ?? "";
    if (raw.length === 0) continue;
    const lineNumber = i + 1;

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`Malformed JSON on line ${lineNumber}: ${detail}`);
    }

    const validated = replayDatasetEntrySchema.safeParse(parsedJson);
    if (!validated.success) {
      throw new Error(
        `Invalid replay dataset entry on line ${lineNumber}: ${formatZodIssues(validated.error)}`,
      );
    }

    const d = validated.data;
    entries.push({
      pr: d.pr,
      url: d.url,
      ...(d.prTitle !== undefined ? { prTitle: d.prTitle } : {}),
      ...(d.prDescription !== undefined
        ? { prDescription: d.prDescription }
        : {}),
      baseSha: d.baseSha,
      headSha: d.headSha,
      reviewer: d.reviewer,
      severity: d.severity,
      path: d.path,
      line: d.line,
      title: d.title,
      body: d.body,
      outcome: d.outcome as FindingOutcomeKind,
      humanReply: d.humanReply,
    });
  }

  return entries;
}

/**
 * Group replay dataset entries by `(pr, baseSha, headSha)` in deterministic
 * first-seen order, separating `fixed` and `dismissed` ground-truth findings.
 */
export function groupReplayCases(
  entries: readonly ReplayDatasetEntry[],
): ReplayCase[] {
  const grouped = new Map<
    string,
    {
      pr: number;
      url: string;
      prTitle?: string;
      prDescription?: string;
      baseSha: string;
      headSha: string;
      reviewers: Set<string>;
      entries: ReplayDatasetEntry[];
      fixedFindings: ReplayDatasetEntry[];
      dismissedFindings: ReplayDatasetEntry[];
      otherFindings: ReplayDatasetEntry[];
    }
  >();

  for (const entry of entries) {
    const key = caseKey(entry.pr, entry.baseSha, entry.headSha);
    let bucket = grouped.get(key);
    if (!bucket) {
      bucket = {
        pr: entry.pr,
        url: entry.url,
        ...(entry.prTitle !== undefined ? { prTitle: entry.prTitle } : {}),
        ...(entry.prDescription !== undefined
          ? { prDescription: entry.prDescription }
          : {}),
        baseSha: entry.baseSha,
        headSha: entry.headSha,
        reviewers: new Set<string>(),
        entries: [],
        fixedFindings: [],
        dismissedFindings: [],
        otherFindings: [],
      };
      grouped.set(key, bucket);
    } else {
      if (bucket.prTitle === undefined && entry.prTitle !== undefined) {
        bucket.prTitle = entry.prTitle;
      }
      if (
        bucket.prDescription === undefined &&
        entry.prDescription !== undefined
      ) {
        bucket.prDescription = entry.prDescription;
      }
    }
    bucket.reviewers.add(entry.reviewer);
    bucket.entries.push(entry);
    if (entry.outcome === "fixed") {
      bucket.fixedFindings.push(entry);
    } else if (entry.outcome === "dismissed") {
      bucket.dismissedFindings.push(entry);
    } else {
      bucket.otherFindings.push(entry);
    }
  }

  return Array.from(grouped.entries()).map(([key, bucket]) => ({
    key,
    pr: bucket.pr,
    url: bucket.url,
    ...(bucket.prTitle !== undefined ? { prTitle: bucket.prTitle } : {}),
    ...(bucket.prDescription !== undefined
      ? { prDescription: bucket.prDescription }
      : {}),
    baseSha: bucket.baseSha,
    headSha: bucket.headSha,
    reviewers: Array.from(bucket.reviewers).sort((a, b) => a.localeCompare(b)),
    entries: bucket.entries,
    fixedFindings: bucket.fixedFindings,
    dismissedFindings: bucket.dismissedFindings,
    otherFindings: bucket.otherFindings,
  }));
}

/**
 * Greedily pair predicted findings 1-to-1 against ground-truth `fixed` and
 * `dismissed` entries by normalized path, line proximity, and token Jaccard similarity.
 */
export function matchFindingsToGroundTruth(
  predicted: readonly PredictedEvalFinding[],
  groundTruth: readonly ReplayDatasetEntry[],
  options?: MatchFindingsOptions,
): FindingMatchResult {
  const lineTolerance = options?.lineTolerance ?? DEFAULT_LINE_TOLERANCE;
  const minSimilarity = options?.minSimilarity ?? DEFAULT_MIN_SIMILARITY;

  const predPrep = predicted.map((finding, index) => ({
    index,
    finding,
    reviewer:
      finding.reviewer !== undefined && finding.reviewer.trim() !== ""
        ? finding.reviewer
        : undefined,
    normPath: normalizeEvalPath(finding.path),
    line: finding.line ?? null,
    tokens: tokenizeForMatch(`${finding.title ?? ""} ${finding.body}`),
    normText: normalizeTextForFallback(
      `${finding.title ?? ""} ${finding.body}`,
    ),
  }));

  const labeledGt = groundTruth
    .map((entry, index) => ({
      index,
      entry,
      normPath: normalizeEvalPath(entry.path),
      line: entry.line,
      tokens: tokenizeForMatch(`${entry.title} ${entry.body}`),
      normText: normalizeTextForFallback(`${entry.title} ${entry.body}`),
    }))
    .filter(
      (item) =>
        item.entry.outcome === "fixed" || item.entry.outcome === "dismissed",
    );

  type CandidatePair = {
    readonly predIdx: number;
    readonly gtIdx: number;
    readonly similarity: number;
    readonly lineDelta: number | null;
    readonly sortLineDistance: number;
  };

  const candidates: CandidatePair[] = [];
  for (const p of predPrep) {
    for (const g of labeledGt) {
      if (p.reviewer !== undefined && p.reviewer !== g.entry.reviewer) continue;
      if (p.normPath !== g.normPath) continue;
      let lineDelta: number | null = null;
      if (p.line !== null && g.line !== null) {
        lineDelta = Math.abs(p.line - g.line);
        if (lineDelta > lineTolerance) continue;
      }
      const similarity =
        p.tokens.size === 0 && g.tokens.size === 0
          ? p.normText.length > 0 && p.normText === g.normText
            ? 1
            : 0
          : jaccardSimilarity(p.tokens, g.tokens);
      if (similarity + FLOAT_EPSILON < minSimilarity) continue;
      candidates.push({
        predIdx: p.index,
        gtIdx: g.index,
        similarity,
        lineDelta,
        sortLineDistance: lineDelta ?? lineTolerance + 1,
      });
    }
  }

  candidates.sort(
    (a, b) =>
      b.similarity - a.similarity ||
      a.sortLineDistance - b.sortLineDistance ||
      a.predIdx - b.predIdx ||
      a.gtIdx - b.gtIdx,
  );

  const usedPred = new Set<number>();
  const usedGt = new Set<number>();
  const matchedFixed: MatchedFindingPair[] = [];
  const matchedDismissed: MatchedFindingPair[] = [];

  for (const pair of candidates) {
    if (usedPred.has(pair.predIdx) || usedGt.has(pair.gtIdx)) continue;
    const predFinding = predicted[pair.predIdx];
    const gtEntry = groundTruth[pair.gtIdx];
    if (!predFinding || !gtEntry) continue;
    usedPred.add(pair.predIdx);
    usedGt.add(pair.gtIdx);

    const record: MatchedFindingPair = {
      predicted: predFinding,
      groundTruth: gtEntry,
      similarity: pair.similarity,
      lineDelta: pair.lineDelta,
    };
    if (gtEntry.outcome === "fixed") {
      matchedFixed.push(record);
    } else if (gtEntry.outcome === "dismissed") {
      matchedDismissed.push(record);
    }
  }

  const missedFixed: ReplayDatasetEntry[] = [];
  const avoidedDismissed: ReplayDatasetEntry[] = [];
  for (const g of labeledGt) {
    if (usedGt.has(g.index)) continue;
    if (g.entry.outcome === "fixed") {
      missedFixed.push(g.entry);
    } else if (g.entry.outcome === "dismissed") {
      avoidedDismissed.push(g.entry);
    }
  }

  const novelPredictions: PredictedEvalFinding[] = [];
  for (const p of predPrep) {
    if (!usedPred.has(p.index)) {
      novelPredictions.push(p.finding);
    }
  }

  return {
    matchedFixed,
    missedFixed,
    matchedDismissed,
    avoidedDismissed,
    novelPredictions,
  };
}

function emptyMatchForCase(replayCase: ReplayCase): FindingMatchResult {
  return {
    matchedFixed: [],
    missedFixed: [...replayCase.fixedFindings],
    matchedDismissed: [],
    avoidedDismissed: [...replayCase.dismissedFindings],
    novelPredictions: [],
  };
}

function computePercentile(
  sorted: readonly number[],
  percentile: number,
): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(percentile * sorted.length) - 1),
  );
  return sorted[idx] ?? null;
}

function summarizeLatency(durations: readonly number[]): LatencySummary {
  if (durations.length === 0) {
    return {
      p50: null,
      p90: null,
      max: null,
      mean: null,
      sampleCount: 0,
    };
  }
  const sorted = [...durations].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    p50: computePercentile(sorted, 0.5),
    p90: computePercentile(sorted, 0.9),
    max: sorted[sorted.length - 1] ?? null,
    mean: sum / sorted.length,
    sampleCount: sorted.length,
  };
}

/**
 * Aggregate per-case replay results into an `EvalReport` with explicit denominators,
 * latency percentiles, and per-reviewer breakdown.
 */
export function buildEvalReport(
  caseResults: readonly ReplayCaseResult[],
  meta: EvalReportMeta = {},
): EvalReport {
  let completedCases = 0;
  let failedCases = 0;
  let matchedFixed = 0;
  let totalFixed = 0;
  let matchedDismissed = 0;
  let totalDismissed = 0;
  let novelCount = 0;
  const completedDurations: number[] = [];

  type MutableReviewerCounts = {
    matchedFixed: number;
    totalFixed: number;
    matchedDismissed: number;
    totalDismissed: number;
    novelCount: number;
  };
  const reviewerMap = new Map<string, MutableReviewerCounts>();
  const getReviewer = (name: string): MutableReviewerCounts => {
    let bucket = reviewerMap.get(name);
    if (!bucket) {
      bucket = {
        matchedFixed: 0,
        totalFixed: 0,
        matchedDismissed: 0,
        totalDismissed: 0,
        novelCount: 0,
      };
      reviewerMap.set(name, bucket);
    }
    return bucket;
  };

  for (const result of caseResults) {
    if (result.status === "failed") {
      failedCases++;
      continue;
    }
    completedCases++;
    completedDurations.push(result.durationMs);

    const m = result.match;
    matchedFixed += m.matchedFixed.length;
    totalFixed += m.matchedFixed.length + m.missedFixed.length;
    matchedDismissed += m.matchedDismissed.length;
    totalDismissed += m.matchedDismissed.length + m.avoidedDismissed.length;
    novelCount += m.novelPredictions.length;

    for (const pair of m.matchedFixed) {
      const r = getReviewer(pair.groundTruth.reviewer);
      r.matchedFixed++;
      r.totalFixed++;
    }
    for (const entry of m.missedFixed) {
      const r = getReviewer(entry.reviewer);
      r.totalFixed++;
    }
    for (const pair of m.matchedDismissed) {
      const r = getReviewer(pair.groundTruth.reviewer);
      r.matchedDismissed++;
      r.totalDismissed++;
    }
    for (const entry of m.avoidedDismissed) {
      const r = getReviewer(entry.reviewer);
      r.totalDismissed++;
    }
    for (const pred of m.novelPredictions) {
      const r = getReviewer(pred.reviewer ?? "default");
      r.novelCount++;
    }
  }

  const fixedRecall = totalFixed > 0 ? matchedFixed / totalFixed : null;
  const dismissedFpRate =
    totalDismissed > 0 ? matchedDismissed / totalDismissed : null;
  const precisionDenominator = matchedFixed + matchedDismissed;
  const estimatedPrecision =
    precisionDenominator > 0 ? matchedFixed / precisionDenominator : null;

  const byReviewer: EvalReviewerMetrics[] = Array.from(reviewerMap.entries())
    .map(([reviewer, counts]) => {
      const revPrecDenom = counts.matchedFixed + counts.matchedDismissed;
      return {
        reviewer,
        matchedFixed: counts.matchedFixed,
        totalFixed: counts.totalFixed,
        fixedRecall:
          counts.totalFixed > 0
            ? counts.matchedFixed / counts.totalFixed
            : null,
        matchedDismissed: counts.matchedDismissed,
        totalDismissed: counts.totalDismissed,
        dismissedFpRate:
          counts.totalDismissed > 0
            ? counts.matchedDismissed / counts.totalDismissed
            : null,
        estimatedPrecision:
          revPrecDenom > 0 ? counts.matchedFixed / revPrecDenom : null,
        precisionDenominator: revPrecDenom,
        novelCount: counts.novelCount,
      };
    })
    .sort(
      (a, b) =>
        b.totalFixed + b.totalDismissed - (a.totalFixed + a.totalDismissed) ||
        a.reviewer.localeCompare(b.reviewer),
    );

  return {
    generatedAt: meta.generatedAt ?? new Date().toISOString(),
    meta,
    totalCases: caseResults.length,
    completedCases,
    failedCases,
    matchedFixed,
    totalFixed,
    fixedRecall,
    matchedDismissed,
    totalDismissed,
    dismissedFpRate,
    estimatedPrecision,
    precisionDenominator,
    novelCount,
    latencyMs: summarizeLatency(completedDurations),
    byReviewer,
    cases: [...caseResults],
  };
}

/**
 * Compare a current eval report against a baseline report and flag regression
 * if fixed recall dropped by > 0.02 or dismissed FP rate increased by > 0.02.
 */
export function compareEvalReports(
  current: EvalReport,
  baseline: EvalReport,
): EvalComparison {
  const recallDelta =
    current.fixedRecall !== null && baseline.fixedRecall !== null
      ? current.fixedRecall - baseline.fixedRecall
      : null;
  const fpRateDelta =
    current.dismissedFpRate !== null && baseline.dismissedFpRate !== null
      ? current.dismissedFpRate - baseline.dismissedFpRate
      : null;
  const precisionDelta =
    current.estimatedPrecision !== null && baseline.estimatedPrecision !== null
      ? current.estimatedPrecision - baseline.estimatedPrecision
      : null;
  const p90LatencyDeltaMs =
    current.latencyMs.p90 !== null && baseline.latencyMs.p90 !== null
      ? current.latencyMs.p90 - baseline.latencyMs.p90
      : null;

  const reasons: string[] = [];
  if (baseline.completedCases > 0 && current.completedCases === 0) {
    reasons.push(
      `All replay cases failed (0/${current.totalCases} completed vs ${baseline.completedCases}/${baseline.totalCases} in baseline)`,
    );
  }
  if (current.failedCases > baseline.failedCases) {
    reasons.push(
      `Failed replay cases increased (${baseline.failedCases} -> ${current.failedCases})`,
    );
  }
  if (baseline.fixedRecall !== null && current.fixedRecall === null) {
    reasons.push(
      "Fixed recall became unavailable (no fixed ground-truth cases completed)",
    );
  }
  if (baseline.dismissedFpRate !== null && current.dismissedFpRate === null) {
    reasons.push(
      "Dismissed FP rate became unavailable (no dismissed ground-truth cases completed)",
    );
  }
  if (
    recallDelta !== null &&
    recallDelta < -REGRESSION_THRESHOLD - FLOAT_EPSILON
  ) {
    reasons.push(
      `Fixed recall dropped by ${(Math.abs(recallDelta) * 100).toFixed(1)}pp (${((baseline.fixedRecall ?? 0) * 100).toFixed(1)}% -> ${((current.fixedRecall ?? 0) * 100).toFixed(1)}%)`,
    );
  }
  if (
    fpRateDelta !== null &&
    fpRateDelta > REGRESSION_THRESHOLD + FLOAT_EPSILON
  ) {
    reasons.push(
      `Dismissed FP rate increased by ${(fpRateDelta * 100).toFixed(1)}pp (${((baseline.dismissedFpRate ?? 0) * 100).toFixed(1)}% -> ${((current.dismissedFpRate ?? 0) * 100).toFixed(1)}%)`,
    );
  }

  return {
    recallDelta,
    fpRateDelta,
    precisionDelta,
    p90LatencyDeltaMs,
    regressed: reasons.length > 0,
    reasons,
  };
}

function escapeCell(value: string): string {
  return value.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
}

function formatRatio(
  rate: number | null,
  numerator: number,
  denominator: number,
): string {
  if (rate === null || denominator === 0) {
    return `n/a (${numerator}/${denominator})`;
  }
  return `${(rate * 100).toFixed(1)}% (${numerator}/${denominator})`;
}

function formatMs(value: number | null): string {
  if (value === null) return "n/a";
  return `${Math.round(value)} ms`;
}

function formatPctDelta(delta: number | null): string {
  if (delta === null) return "n/a";
  const sign = delta > 0 ? "+" : "";
  return `${sign}${(delta * 100).toFixed(1)}pp`;
}

function formatMsDelta(delta: number | null): string {
  if (delta === null) return "n/a";
  const rounded = Math.round(delta);
  const sign = rounded > 0 ? "+" : "";
  return `${sign}${rounded} ms`;
}

/**
 * Render an `EvalReport` (and optional baseline comparison) into scannable
 * Markdown tables with explicit denominators.
 */
export function renderEvalReportMarkdown(
  report: EvalReport,
  comparison?: EvalComparison,
): string {
  const lines: string[] = [];
  const titleSuffix = report.meta.label
    ? `: ${report.meta.label}`
    : report.meta.repo
      ? `: ${report.meta.repo}`
      : "";
  lines.push(`# Loupe Replay Eval Report${titleSuffix}`);
  lines.push("");

  const metaParts: string[] = [
    `Cases: **${report.totalCases}** (${report.completedCases} completed, ${report.failedCases} failed)`,
  ];
  if (report.meta.harness)
    metaParts.push(`Harness: \`${report.meta.harness}\``);
  if (report.meta.model) metaParts.push(`Model: \`${report.meta.model}\``);
  if (report.meta.reasoning) {
    metaParts.push(`Reasoning: \`${report.meta.reasoning}\``);
  }
  if (report.meta.verify !== undefined) {
    metaParts.push(`Verify: \`${report.meta.verify ? "on" : "off"}\``);
  }
  if (report.meta.reviewerFilter) {
    metaParts.push(`Reviewer filter: \`${report.meta.reviewerFilter}\``);
  }
  lines.push(metaParts.join(" | "));
  lines.push("");

  lines.push("## Overall");
  lines.push("");
  lines.push(
    "| Fixed Recall | Dismissed FP Rate | Estimated Precision | Novel Findings | Latency p50 | Latency p90 | Latency max | Latency mean |",
  );
  lines.push("| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  lines.push(
    `| ${formatRatio(report.fixedRecall, report.matchedFixed, report.totalFixed)} | ${formatRatio(report.dismissedFpRate, report.matchedDismissed, report.totalDismissed)} | ${formatRatio(report.estimatedPrecision, report.matchedFixed, report.precisionDenominator)} | ${report.novelCount} | ${formatMs(report.latencyMs.p50)} | ${formatMs(report.latencyMs.p90)} | ${formatMs(report.latencyMs.max)} | ${formatMs(report.latencyMs.mean)} |`,
  );
  lines.push("");

  if (comparison) {
    lines.push("## Baseline Comparison");
    lines.push("");
    lines.push(
      "| Status | Recall Delta | FP Rate Delta | Precision Delta | p90 Latency Delta |",
    );
    lines.push("| --- | ---: | ---: | ---: | ---: |");
    lines.push(
      `| **${comparison.regressed ? "REGRESSED" : "PASS"}** | ${formatPctDelta(comparison.recallDelta)} | ${formatPctDelta(comparison.fpRateDelta)} | ${formatPctDelta(comparison.precisionDelta)} | ${formatMsDelta(comparison.p90LatencyDeltaMs)} |`,
    );
    if (comparison.reasons.length > 0) {
      lines.push("");
      for (const reason of comparison.reasons) {
        lines.push(`- ${reason}`);
      }
    }
    lines.push("");
  }

  lines.push("## By Reviewer");
  lines.push("");
  if (report.byReviewer.length === 0) {
    lines.push("No reviewer metrics recorded.");
  } else {
    lines.push(
      "| Reviewer | Fixed Recall | Dismissed FP Rate | Estimated Precision | Novel |",
    );
    lines.push("| --- | ---: | ---: | ---: | ---: |");
    for (const r of report.byReviewer) {
      lines.push(
        `| \`${escapeCell(r.reviewer)}\` | ${formatRatio(r.fixedRecall, r.matchedFixed, r.totalFixed)} | ${formatRatio(r.dismissedFpRate, r.matchedDismissed, r.totalDismissed)} | ${formatRatio(r.estimatedPrecision, r.matchedFixed, r.precisionDenominator)} | ${r.novelCount} |`,
      );
    }
  }
  lines.push("");

  lines.push("## Cases");
  lines.push("");
  if (report.cases.length === 0) {
    lines.push("No replay cases evaluated.");
  } else {
    lines.push(
      "| PR | Range | Status | Fixed Recall | Dismissed FP | Novel | Duration | Notes |",
    );
    lines.push("| --- | --- | --- | ---: | ---: | ---: | ---: | --- |");
    for (const c of report.cases) {
      const prCell = c.url ? `[#${c.pr}](${c.url})` : `#${c.pr}`;
      const range = `\`${c.baseSha.slice(0, 7)}..${c.headSha.slice(0, 7)}\``;
      const caseFixedTotal =
        c.match.matchedFixed.length + c.match.missedFixed.length;
      const caseDismissedTotal =
        c.match.matchedDismissed.length + c.match.avoidedDismissed.length;
      const fixedCell =
        c.status === "failed"
          ? "n/a"
          : formatRatio(
              caseFixedTotal > 0
                ? c.match.matchedFixed.length / caseFixedTotal
                : null,
              c.match.matchedFixed.length,
              caseFixedTotal,
            );
      const fpCell =
        c.status === "failed"
          ? "n/a"
          : formatRatio(
              caseDismissedTotal > 0
                ? c.match.matchedDismissed.length / caseDismissedTotal
                : null,
              c.match.matchedDismissed.length,
              caseDismissedTotal,
            );
      const notes = c.error ? escapeCell(c.error) : "";
      lines.push(
        `| ${prCell} | ${range} | ${c.status} | ${fixedCell} | ${fpCell} | ${c.match.novelPredictions.length} | ${formatMs(c.durationMs)} | ${notes} |`,
      );
    }
  }
  lines.push("");

  return lines.join("\n");
}

/**
 * Deterministically score a saved predictions JSONL file against a ground-truth
 * replay dataset without invoking any LLM or git subprocess.
 *
 * Accepts either:
 * - Per-finding JSONL rows: `{ pr, baseSha?, headSha?, reviewer?, severity, path, line?, title?, body, durationMs? }`
 * - Per-case JSONL rows: `{ pr, baseSha?, headSha?, status?, error?, durationMs?, findings: [...] }`
 */
export function scorePredictionsJsonl(
  datasetEntries: readonly ReplayDatasetEntry[],
  predictionsJsonl: string,
  meta: EvalReportMeta = {},
  matchOptions?: MatchFindingsOptions,
): EvalReport {
  const cases = groupReplayCases(datasetEntries);
  const caseByFullKey = new Map<string, ReplayCase>();
  const casesByPr = new Map<number, ReplayCase[]>();
  for (const c of cases) {
    caseByFullKey.set(c.key, c);
    const list = casesByPr.get(c.pr);
    if (list) list.push(c);
    else casesByPr.set(c.pr, [c]);
  }

  type CaseAccumulator = {
    findings: PredictedEvalFinding[];
    status: "completed" | "failed";
    error?: string;
    durationMs: number;
  };
  const accumulators = new Map<string, CaseAccumulator>();
  const representedCases = new Set<string>();
  for (const c of cases) {
    accumulators.set(c.key, {
      findings: [],
      status: "completed",
      durationMs: 0,
    });
  }

  const shasCompatible = (datasetSha: string, predSha: string): boolean => {
    if (datasetSha === predSha) return true;
    const minLen = Math.min(datasetSha.length, predSha.length);
    if (minLen < 7) return false;
    return datasetSha.startsWith(predSha) || predSha.startsWith(datasetSha);
  };

  const resolveCaseKey = (
    pr: number,
    baseSha?: string,
    headSha?: string,
  ): string | undefined => {
    const candidates = casesByPr.get(pr);
    if (!candidates || candidates.length === 0) return undefined;
    if (baseSha !== undefined && headSha !== undefined) {
      const exact = caseKey(pr, baseSha, headSha);
      if (caseByFullKey.has(exact)) return exact;
      const prefixMatches = candidates.filter(
        (c) =>
          shasCompatible(c.baseSha, baseSha) &&
          shasCompatible(c.headSha, headSha),
      );
      return prefixMatches.length === 1 ? prefixMatches[0]?.key : undefined;
    }
    if (headSha !== undefined) {
      const headMatches = candidates.filter((c) =>
        shasCompatible(c.headSha, headSha),
      );
      return headMatches.length === 1 ? headMatches[0]?.key : undefined;
    }
    if (baseSha !== undefined) {
      const baseMatches = candidates.filter((c) =>
        shasCompatible(c.baseSha, baseSha),
      );
      return baseMatches.length === 1 ? baseMatches[0]?.key : undefined;
    }
    return candidates.length === 1 ? candidates[0]?.key : undefined;
  };

  const reviewerFilter = meta?.reviewerFilter;

  const lines = predictionsJsonl.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]?.trim() ?? "";
    if (raw.length === 0) continue;
    const lineNumber = i + 1;

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Malformed predictions JSON on line ${lineNumber}: ${detail}`,
      );
    }

    if (
      typeof parsedJson === "object" &&
      parsedJson !== null &&
      "findings" in parsedJson
    ) {
      const parsedCase = casePredictionRowSchema.safeParse(parsedJson);
      if (!parsedCase.success) {
        throw new Error(
          `Invalid prediction case entry on line ${lineNumber}: ${formatZodIssues(parsedCase.error)}`,
        );
      }
      const row = parsedCase.data;
      const targetKey = resolveCaseKey(row.pr, row.baseSha, row.headSha);
      if (!targetKey) continue;
      const acc = accumulators.get(targetKey);
      if (!acc) continue;
      representedCases.add(targetKey);
      if (row.status) acc.status = row.status;
      if (row.error) acc.error = row.error;
      if (row.durationMs !== undefined) acc.durationMs = row.durationMs;
      for (const f of row.findings) {
        if (reviewerFilter !== undefined && f.reviewer !== reviewerFilter) {
          continue;
        }
        acc.findings.push({
          ...(f.reviewer ? { reviewer: f.reviewer } : {}),
          severity: f.severity,
          path: f.path,
          line: f.line ?? null,
          ...(f.title ? { title: f.title } : {}),
          body: f.body,
        });
      }
      continue;
    }

    const parsedFlat = flatPredictionRowSchema.safeParse(parsedJson);
    if (!parsedFlat.success) {
      throw new Error(
        `Invalid prediction finding entry on line ${lineNumber}: ${formatZodIssues(parsedFlat.error)}`,
      );
    }
    const row = parsedFlat.data;
    const targetKey = resolveCaseKey(row.pr, row.baseSha, row.headSha);
    if (!targetKey) continue;
    const acc = accumulators.get(targetKey);
    if (!acc) continue;
    if (reviewerFilter !== undefined && row.reviewer !== reviewerFilter) {
      continue;
    }
    representedCases.add(targetKey);
    if (row.durationMs !== undefined && row.durationMs > acc.durationMs) {
      acc.durationMs = row.durationMs;
    }
    acc.findings.push({
      ...(row.reviewer ? { reviewer: row.reviewer } : {}),
      severity: row.severity,
      path: row.path,
      line: row.line ?? null,
      ...(row.title ? { title: row.title } : {}),
      body: row.body,
    });
  }

  const caseResults: ReplayCaseResult[] = cases.map((c) => {
    if (!representedCases.has(c.key)) {
      return {
        pr: c.pr,
        url: c.url,
        baseSha: c.baseSha,
        headSha: c.headSha,
        status: "failed",
        error: "Missing prediction row for case in predictions JSONL",
        durationMs: 0,
        predicted: [],
        match: emptyMatchForCase(c),
      };
    }
    const acc = accumulators.get(c.key) ?? {
      findings: [],
      status: "completed" as const,
      durationMs: 0,
    };
    if (acc.status === "failed") {
      return {
        pr: c.pr,
        url: c.url,
        baseSha: c.baseSha,
        headSha: c.headSha,
        status: "failed",
        ...(acc.error ? { error: acc.error } : {}),
        durationMs: acc.durationMs,
        predicted: [],
        match: emptyMatchForCase(c),
      };
    }
    const match = matchFindingsToGroundTruth(
      acc.findings,
      c.entries,
      matchOptions,
    );
    return {
      pr: c.pr,
      url: c.url,
      baseSha: c.baseSha,
      headSha: c.headSha,
      status: "completed",
      durationMs: acc.durationMs,
      predicted: acc.findings,
      match,
    };
  });

  return buildEvalReport(caseResults, meta);
}

function runGitAsync(
  cwd: string,
  args: readonly string[],
): Promise<GitExecResult> {
  return new Promise((resolvePromise) => {
    execFile(
      "git",
      [...args],
      {
        cwd,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        encoding: "utf8",
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER,
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolvePromise({ status: 0, stdout, stderr });
          return;
        }
        const rawCode = (err as NodeJS.ErrnoException & { code?: unknown })
          .code;
        const status = typeof rawCode === "number" ? rawCode : 1;
        resolvePromise({
          status,
          stdout: stdout ?? "",
          stderr: stderr || err.message,
        });
      },
    );
  });
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(Math.floor(concurrency), items.length));
  const results = new Array<R>(items.length);
  let nextIdx = 0;

  const runners = Array.from({ length: limit }, async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) return;
      const item = items[idx];
      if (item === undefined) return;
      results[idx] = await worker(item, idx);
    }
  });

  await Promise.all(runners);
  return results;
}

function normalizeDirs(
  dir: string | readonly string[] | undefined,
): readonly string[] | undefined {
  if (dir === undefined) return undefined;
  const list = (typeof dir === "string" ? dir.split(",") : dir)
    .map((d) => d.trim())
    .filter(Boolean);
  return list.length > 0 ? list : undefined;
}

function readOptionalRelativeFile(baseDir: string, relPath: string): string {
  const abs = resolveWithin(baseDir, relPath);
  if (!existsSync(abs) || !statSync(abs).isFile()) return "";
  return readFileSync(abs, "utf8");
}

function loadEvalReviewersFromConfig(
  repoDir: string,
  configPath: string,
  reviewerFilter?: string,
): ResolvedEvalReviewer[] {
  const absConfig = isAbsolute(configPath)
    ? configPath
    : resolve(repoDir, configPath);
  const configDir = dirname(absConfig);
  const parsedJson: unknown = JSON.parse(readFileSync(absConfig, "utf8"));
  const cfg = evalConfigSchema.parse(parsedJson);

  const topDirs = normalizeDirs(cfg.dir);
  const topPrecedents = cfg.precedentsFile
    ? readOptionalRelativeFile(configDir, cfg.precedentsFile).trim()
    : "";
  const topIncidentMemory = cfg.incidentMemoryFile
    ? readOptionalRelativeFile(configDir, cfg.incidentMemoryFile).trim()
    : "";

  const reviewers: ResolvedEvalReviewer[] = cfg.reviewers.map((r) => {
    const guidance = r.promptFile
      ? readFileSync(resolveWithin(configDir, r.promptFile), "utf8")
      : r.prompt;
    const revPrecedents = r.precedentsFile
      ? readOptionalRelativeFile(configDir, r.precedentsFile).trim()
      : "";
    const mergedPrecedents = [topPrecedents, revPrecedents]
      .filter(Boolean)
      .join("\n\n");
    const revIncidentMemory = r.incidentMemoryFile
      ? readOptionalRelativeFile(configDir, r.incidentMemoryFile).trim()
      : "";
    const mergedIncidentMemory = [topIncidentMemory, revIncidentMemory]
      .filter(Boolean)
      .join("\n\n");
    const mergedSkills = [...(cfg.skills ?? []), ...(r.skills ?? [])];

    return {
      name: r.name,
      ...(r.harness !== undefined ? { harness: r.harness } : {}),
      ...(guidance !== undefined ? { guidance } : {}),
      ...(r.include ? { include: r.include } : {}),
      ...(r.exclude ? { exclude: r.exclude } : {}),
      ...(r.whenChanged ? { whenChanged: r.whenChanged } : {}),
      model: r.model ?? cfg.model,
      reasoning: r.reasoning ?? cfg.reasoning,
      agentic: r.agentic,
      profile: r.profile ?? cfg.profile,
      verify: r.verify,
      verifyHarness: r.verifyHarness ?? cfg.verifyHarness,
      verifyModel: r.verifyModel ?? cfg.verifyModel,
      verifyReasoning: r.verifyReasoning ?? cfg.verifyReasoning,
      verifyMaxTurns: r.verifyMaxTurns ?? cfg.verifyMaxTurns,
      pathInstructions: r.pathInstructions,
      ...((r.ensemble ?? cfg.ensemble)
        ? { ensemble: r.ensemble ?? cfg.ensemble }
        : {}),
      ...(mergedSkills.length > 0 ? { skills: mergedSkills } : {}),
      maxTurns: r.maxTurns ?? cfg.maxTurns,
      compactionMaxTokens: r.compactionMaxTokens ?? cfg.compactionMaxTokens,
      maxComments: r.maxComments ?? cfg.maxComments,
      procedure: r.procedure ?? cfg.procedure,
      promptCache: r.promptCache ?? cfg.promptCache,
      cacheRetention: r.cacheRetention ?? cfg.cacheRetention,
      dirs: normalizeDirs(r.dir) ?? topDirs,
      timezone: cfg.timezone,
      ...(mergedPrecedents ? { precedentsText: mergedPrecedents } : {}),
      ...(r.hotspots !== undefined || cfg.hotspots !== undefined
        ? { hotspots: r.hotspots ?? cfg.hotspots }
        : {}),
      ...(mergedIncidentMemory
        ? { incidentMemoryText: mergedIncidentMemory }
        : {}),
    };
  });

  if (!reviewerFilter) return reviewers;
  const matched = reviewers.filter((r) => r.name === reviewerFilter);
  if (matched.length === 0) {
    throw new Error(
      `Reviewer "${reviewerFilter}" not found in config "${configPath}".`,
    );
  }
  return matched;
}

async function resolveCommitInRepo(
  repoDir: string,
  ref: string,
): Promise<string | null> {
  const trimmed = ref.trim();
  if (!trimmed || trimmed.startsWith("-")) return null;
  const res = await runGitAsync(repoDir, [
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${trimmed}^{commit}`,
  ]);
  if (res.status !== 0) return null;
  const sha = res.stdout.trim();
  return sha.length > 0 ? sha : null;
}

export type ReplayReviewRunner = {
  readonly runLocalReview: (req: LocalReviewRequest) => Promise<ReviewResult>;
  readonly createReviewRunCache: () => ReviewRunCache;
};

async function resolveEvalReviewerHarnesses(
  reviewers: readonly ResolvedEvalReviewer[],
  opts: RunReplayEvalOptions,
): Promise<readonly ResolvedEvalReviewerWithHarnesses[]> {
  const cache = new Map<
    HarnessName,
    Promise<{ harness: Harness; harnessEnv: Record<string, string> }>
  >();
  const getHarness = (
    name: HarnessName,
  ): Promise<{ harness: Harness; harnessEnv: Record<string, string> }> => {
    assertAllowedEvalHarness(name, opts.allowUnconfinedHarness);
    if (name === opts.harness.name) {
      return Promise.resolve({
        harness: opts.harness,
        harnessEnv: opts.harnessEnv ?? {},
      });
    }
    const existing = cache.get(name);
    if (existing) return existing;
    if (!opts.resolveHarness) {
      throw new Error(
        `Eval config requires harness "${name}", which differs from active harness "${opts.harness.name}", but no resolveHarness callback was supplied.`,
      );
    }
    const pending = opts.resolveHarness(name);
    cache.set(name, pending);
    return pending;
  };

  return Promise.all(
    reviewers.map(
      async (reviewer): Promise<ResolvedEvalReviewerWithHarnesses> => {
        const primaryResolved =
          reviewer.harness !== undefined
            ? await getHarness(reviewer.harness)
            : undefined;
        const effectiveVerify = opts.verify ?? reviewer.verify;
        const verifyResolved =
          effectiveVerify !== false &&
          opts.verifyHarness === undefined &&
          reviewer.verifyHarness !== undefined
            ? await getHarness(reviewer.verifyHarness)
            : undefined;

        const resolvedEnsembleModels: EnsembleModelInput[] | undefined =
          opts.model === undefined &&
          reviewer.ensemble &&
          reviewer.ensemble.length >= 2
            ? await Promise.all(
                reviewer.ensemble.map(
                  async (leg): Promise<EnsembleModelInput> => {
                    if (typeof leg === "string") return leg;
                    const legResolved = leg.harness
                      ? await getHarness(leg.harness)
                      : undefined;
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
                      ...(leg.maxTurns !== undefined
                        ? { maxTurns: leg.maxTurns }
                        : {}),
                      ...(leg.compactionMaxTokens !== undefined
                        ? { compactionMaxTokens: leg.compactionMaxTokens }
                        : {}),
                      ...(leg.cacheRetention !== undefined
                        ? { cacheRetention: leg.cacheRetention }
                        : {}),
                    };
                  },
                ),
              )
            : undefined;

        return {
          ...reviewer,
          ...(primaryResolved
            ? {
                resolvedHarness: primaryResolved.harness,
                resolvedHarnessEnv: primaryResolved.harnessEnv,
              }
            : {}),
          ...(verifyResolved
            ? {
                resolvedVerifyHarness: verifyResolved.harness,
                resolvedVerifyHarnessEnv: verifyResolved.harnessEnv,
              }
            : {}),
          ...(resolvedEnsembleModels ? { resolvedEnsembleModels } : {}),
        };
      },
    ),
  );
}

async function runSingleReplayCase(
  replayCase: ReplayCase,
  opts: RunReplayEvalOptions,
  reviewers: readonly ResolvedEvalReviewerWithHarnesses[],
  runner: ReplayReviewRunner,
  logger: Logger,
): Promise<ReplayCaseResult> {
  const startedAt = Date.now();
  const makeFailed = (error: string): ReplayCaseResult => ({
    pr: replayCase.pr,
    url: replayCase.url,
    baseSha: replayCase.baseSha,
    headSha: replayCase.headSha,
    status: "failed",
    error,
    durationMs: Date.now() - startedAt,
    predicted: [],
    match: emptyMatchForCase(replayCase),
  });

  const resolvedBase = await resolveCommitInRepo(
    opts.repoDir,
    replayCase.baseSha,
  );
  if (!resolvedBase) {
    logger.warn("Skipping replay case; baseSha missing locally", {
      pr: replayCase.pr,
      baseSha: replayCase.baseSha,
    });
    return makeFailed(
      `baseSha "${replayCase.baseSha}" does not exist in local repository`,
    );
  }

  const resolvedHead = await resolveCommitInRepo(
    opts.repoDir,
    replayCase.headSha,
  );
  if (!resolvedHead) {
    logger.warn("Skipping replay case; headSha missing locally", {
      pr: replayCase.pr,
      headSha: replayCase.headSha,
    });
    return makeFailed(
      `headSha "${replayCase.headSha}" does not exist in local repository`,
    );
  }

  const tempParent = mkdtempSync(join(tmpdir(), "loupe-eval-wt-"));
  const worktreeDir = join(tempParent, "checkout");
  let worktreeAdded = false;

  try {
    const addRes = await runGitAsync(opts.repoDir, [
      "worktree",
      "add",
      "--detach",
      worktreeDir,
      resolvedHead,
    ]);
    if (addRes.status !== 0) {
      return makeFailed(
        `Failed to create worktree at ${resolvedHead.slice(0, 12)}: ${addRes.stderr.trim()}`,
      );
    }
    worktreeAdded = true;

    let diffRes = await runGitAsync(worktreeDir, [
      "diff",
      "--no-ext-diff",
      "-U3",
      `${resolvedBase}...${resolvedHead}`,
      "--",
    ]);
    if (diffRes.status !== 0) {
      diffRes = await runGitAsync(worktreeDir, [
        "diff",
        "--no-ext-diff",
        "-U3",
        `${resolvedBase}..${resolvedHead}`,
        "--",
      ]);
    }
    if (diffRes.status !== 0) {
      return makeFailed(
        `Failed to compute diff ${resolvedBase.slice(0, 12)}...${resolvedHead.slice(0, 12)}: ${diffRes.stderr.trim()}`,
      );
    }

    const files = parseUnifiedDiff(diffRes.stdout);
    let prTitle = replayCase.prTitle;
    let prDescription = replayCase.prDescription;
    if (prTitle === undefined) {
      const subjectRes = await runGitAsync(worktreeDir, [
        "log",
        "-1",
        "--pretty=%s",
        resolvedHead,
      ]);
      prTitle =
        subjectRes.status === 0 && subjectRes.stdout.trim()
          ? subjectRes.stdout.trim()
          : `PR #${replayCase.pr}`;
    }
    if (prDescription === undefined) {
      const bodyRes = await runGitAsync(worktreeDir, [
        "log",
        "-1",
        "--pretty=%b",
        resolvedHead,
      ]);
      prDescription = bodyRes.status === 0 ? bodyRes.stdout.trim() : "";
    }
    const diffContext: LocalDiffContext = {
      baseRef: resolvedBase,
      headSha: resolvedHead,
      title: prTitle,
      description: prDescription,
      files,
      headPaths: new Set(files.map((f) => f.path)),
    };

    const runCache = runner.createReviewRunCache();
    const conventionPaths = opts.conventionPaths ?? DEFAULT_CONVENTION_PATHS;
    const perReviewerFindings: Array<{
      readonly reviewer: string;
      readonly findings: readonly Finding[];
    }> = [];

    try {
      for (const reviewer of reviewers) {
        const mergedPrecedents = [opts.precedentsText, reviewer.precedentsText]
          .map((t) => t?.trim())
          .filter((t): t is string => Boolean(t))
          .join("\n\n");

        const req: LocalReviewRequest = {
          harness: reviewer.resolvedHarness ?? opts.harness,
          workdir: worktreeDir,
          harnessEnv: reviewer.resolvedHarnessEnv ?? opts.harnessEnv ?? {},
          ...(opts.whipConfig ? { whipConfig: opts.whipConfig } : {}),
          conventionPaths,
          diff: diffContext,
          base: resolvedBase,
          reviewerName: reviewer.name,
          ...(reviewer.guidance !== undefined
            ? { guidance: reviewer.guidance }
            : {}),
          ...(reviewer.include ? { include: reviewer.include } : {}),
          ...(reviewer.exclude ? { exclude: reviewer.exclude } : {}),
          ...(reviewer.whenChanged
            ? { whenChanged: reviewer.whenChanged }
            : {}),
          ...(reviewer.dirs ? { dirs: reviewer.dirs } : {}),
          ...(reviewer.pathInstructions
            ? { pathInstructions: reviewer.pathInstructions }
            : {}),
          ...(reviewer.skills ? { skills: reviewer.skills } : {}),
          ...(opts.model !== undefined
            ? { model: opts.model }
            : reviewer.model !== undefined
              ? { model: reviewer.model }
              : {}),
          ...(opts.reasoning !== undefined
            ? { reasoning: opts.reasoning }
            : reviewer.reasoning !== undefined
              ? { reasoning: reviewer.reasoning }
              : {}),
          ...(opts.verify !== undefined
            ? { verify: opts.verify }
            : reviewer.verify !== undefined
              ? { verify: reviewer.verify }
              : {}),
          ...(opts.verifyHarness !== undefined
            ? {
                verifyHarness: opts.verifyHarness,
                ...(opts.verifyHarnessEnv !== undefined
                  ? { verifyHarnessEnv: opts.verifyHarnessEnv }
                  : {}),
              }
            : reviewer.resolvedVerifyHarness !== undefined
              ? {
                  verifyHarness: reviewer.resolvedVerifyHarness,
                  verifyHarnessEnv: reviewer.resolvedVerifyHarnessEnv,
                }
              : {}),
          ...(opts.verifyModel !== undefined
            ? { verifyModel: opts.verifyModel }
            : reviewer.verifyModel !== undefined
              ? { verifyModel: reviewer.verifyModel }
              : {}),
          ...(opts.verifyReasoning !== undefined
            ? { verifyReasoning: opts.verifyReasoning }
            : reviewer.verifyReasoning !== undefined
              ? { verifyReasoning: reviewer.verifyReasoning }
              : {}),
          ...(opts.verifyMaxTurns !== undefined
            ? { verifyMaxTurns: opts.verifyMaxTurns }
            : reviewer.verifyMaxTurns !== undefined
              ? { verifyMaxTurns: reviewer.verifyMaxTurns }
              : {}),
          ...(opts.profile !== undefined
            ? { profile: opts.profile }
            : reviewer.profile !== undefined
              ? { profile: reviewer.profile }
              : {}),
          ...(opts.agentic !== undefined
            ? { agentic: opts.agentic }
            : reviewer.agentic !== undefined
              ? { agentic: reviewer.agentic }
              : {}),
          ...(opts.maxTurns !== undefined
            ? { maxTurns: opts.maxTurns }
            : reviewer.maxTurns !== undefined
              ? { maxTurns: reviewer.maxTurns }
              : {}),
          ...(opts.compactionMaxTokens !== undefined
            ? { compactionMaxTokens: opts.compactionMaxTokens }
            : reviewer.compactionMaxTokens !== undefined
              ? { compactionMaxTokens: reviewer.compactionMaxTokens }
              : {}),
          ...(reviewer.resolvedEnsembleModels
            ? { ensembleModels: reviewer.resolvedEnsembleModels }
            : {}),
          ...(reviewer.maxComments !== undefined
            ? { maxComments: reviewer.maxComments }
            : {}),
          ...(reviewer.procedure !== undefined
            ? { procedure: reviewer.procedure }
            : {}),
          ...(reviewer.promptCache !== undefined
            ? { promptCache: reviewer.promptCache }
            : {}),
          ...(reviewer.cacheRetention !== undefined
            ? { cacheRetention: reviewer.cacheRetention }
            : {}),
          ...(reviewer.timezone ? { timezone: reviewer.timezone } : {}),
          ...(mergedPrecedents ? { precedentsText: mergedPrecedents } : {}),
          ...(reviewer.hotspots !== undefined
            ? { hotspots: reviewer.hotspots }
            : {}),
          ...(reviewer.incidentMemoryText
            ? { incidentMemoryText: reviewer.incidentMemoryText }
            : {}),
          runCache,
          logger,
        };

        const reviewResult = await runner.runLocalReview(req);
        perReviewerFindings.push({
          reviewer: reviewer.name,
          findings: [...reviewResult.inline, ...reviewResult.overflow],
        });
      }
    } finally {
      runCache.dispose?.();
    }

    const stampReviewer = Boolean(opts.configPath || opts.reviewerFilter);
    const dedupeWithinReviewer = (
      findings: readonly Finding[],
    ): readonly Finding[] => {
      const kept: Finding[] = [];
      for (const f of findings) {
        const matchIdx = kept.findIndex((existing) =>
          isStrictDuplicateFinding(existing, f),
        );
        if (matchIdx === -1) {
          kept.push(f);
        } else {
          const existing = kept[matchIdx];
          if (
            existing &&
            (severityRank(f.severity) < severityRank(existing.severity) ||
              (severityRank(f.severity) === severityRank(existing.severity) &&
                f.body.length > existing.body.length))
          ) {
            kept[matchIdx] = f;
          }
        }
      }
      return kept;
    };
    const dedupedByReviewer = stampReviewer
      ? perReviewerFindings.map((r) => ({
          reviewer: r.reviewer,
          inline: dedupeWithinReviewer(r.findings),
          suppressed: 0,
        }))
      : perReviewerFindings.length > 1
        ? dedupeFindings(perReviewerFindings)
        : perReviewerFindings.map((r) => ({
            reviewer: r.reviewer,
            inline: r.findings,
            suppressed: 0,
          }));
    const predicted: PredictedEvalFinding[] = [];
    for (const entry of dedupedByReviewer) {
      for (const finding of entry.inline) {
        predicted.push({
          ...(stampReviewer ? { reviewer: entry.reviewer } : {}),
          severity: finding.severity,
          path: finding.path,
          line: finding.line,
          ...(finding.title ? { title: finding.title } : {}),
          body: finding.body,
        });
      }
    }

    const match = matchFindingsToGroundTruth(
      predicted,
      replayCase.entries,
      opts.matchOptions,
    );

    return {
      pr: replayCase.pr,
      url: replayCase.url,
      baseSha: replayCase.baseSha,
      headSha: replayCase.headSha,
      status: "completed",
      durationMs: Date.now() - startedAt,
      predicted,
      match,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.warn("Replay eval case failed", {
      pr: replayCase.pr,
      error: message,
    });
    return makeFailed(message);
  } finally {
    if (worktreeAdded) {
      await runGitAsync(opts.repoDir, [
        "worktree",
        "remove",
        "--force",
        worktreeDir,
      ]);
    }
    try {
      rmSync(tempParent, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of temporary worktree parent directory.
    }
  }
}

/**
 * Run a live closed-loop replay evaluation over a labeled dataset using isolated
 * temporary git worktrees per `(pr, baseSha, headSha)` case with an explicit
 * review runner (keeping `eval.ts` strictly acyclic from `index.ts`).
 */
export async function runReplayEvalWithRunner(
  opts: RunReplayEvalOptions,
  runner: ReplayReviewRunner,
): Promise<EvalReport> {
  assertAllowedEvalHarness(opts.harness.name, opts.allowUnconfinedHarness);
  if (opts.verifyHarness) {
    assertAllowedEvalHarness(
      opts.verifyHarness.name,
      opts.allowUnconfinedHarness,
    );
  }
  const logger = opts.logger ?? makeNoopLogger();
  const filteredEntries = opts.reviewerFilter
    ? opts.entries.filter((e) => e.reviewer === opts.reviewerFilter)
    : opts.entries;

  const allCases = groupReplayCases(filteredEntries);
  const selectedCases =
    opts.limit !== undefined
      ? allCases.slice(0, Math.max(0, Math.floor(opts.limit)))
      : allCases;

  const rawReviewers: readonly ResolvedEvalReviewer[] = opts.configPath
    ? loadEvalReviewersFromConfig(
        opts.repoDir,
        opts.configPath,
        opts.reviewerFilter,
      )
    : [{ name: opts.reviewerFilter ?? "default" }];
  const reviewers = await resolveEvalReviewerHarnesses(rawReviewers, opts);

  const concurrency = Math.max(
    1,
    Math.floor(opts.concurrency ?? DEFAULT_CONCURRENCY),
  );

  logger.info("Starting replay eval", {
    repoDir: opts.repoDir,
    cases: selectedCases.length,
    concurrency,
    harness: opts.harness.name,
    model: opts.model ?? "(harness default)",
    reviewers: reviewers.map((r) => r.name),
  });

  const caseResults = await mapWithConcurrency(
    selectedCases,
    concurrency,
    (replayCase) =>
      runSingleReplayCase(replayCase, opts, reviewers, runner, logger),
  );

  const meta: EvalReportMeta = {
    repo: basename(resolve(opts.repoDir)) || opts.repoDir,
    harness: opts.harness.name,
    ...(opts.model ? { model: opts.model } : {}),
    ...(opts.reasoning ? { reasoning: opts.reasoning } : {}),
    ...(opts.verify !== undefined ? { verify: opts.verify } : {}),
    ...(opts.verifyModel ? { verifyModel: opts.verifyModel } : {}),
    ...(opts.verifyReasoning ? { verifyReasoning: opts.verifyReasoning } : {}),
    ...(opts.reviewerFilter ? { reviewerFilter: opts.reviewerFilter } : {}),
    ...(opts.label ? { label: opts.label } : {}),
  };

  return buildEvalReport(caseResults, meta);
}

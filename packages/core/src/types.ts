import type {
  Harness,
  PromptCacheRetention,
  ReasoningEffort,
} from "@loupe/harness";
import { z } from "zod";

export type HarnessName = "whip" | "pi" | "claude" | "codex";

/**
 * Prompt section layout mode.
 * - `"legacy"` (default): original ordering (reviewer guidance first in system prompt).
 * - `"shared-prefix"`: repo-global static blocks first in system prompt and PR-shared
 *   context first in user prompt so concurrent reviewers and shards share a KV cache prefix.
 */
export type PromptLayout = "legacy" | "shared-prefix";

export const DEFAULT_PROMPT_LAYOUT: PromptLayout = "legacy";

/**
 * Verification model routing mode.
 * - `"default"` (default): route verifiable findings through the configured verifier (`verifyModel` or non-author peer).
 * - `"cross-family-non-blockers"`: keep all `blocker` findings on the configured `verifyModel`,
 *   and route non-blocker (`warning`/`nit`) minority findings from a multi-family ensemble
 *   to an independent surviving ensemble leg from a different model family (never self-grading).
 */
export type VerifyRouting = "default" | "cross-family-non-blockers";

export const DEFAULT_VERIFY_ROUTING: VerifyRouting = "default";

/**
 * Resolve whether shared-prefix cache pre-warming is enabled.
 * Requires `promptLayout === "shared-prefix"`; defaults to `true` there and
 * returns `false` under `promptLayout: "legacy"`.
 */
export function resolvePrewarmPrefix(
  promptLayout: PromptLayout | undefined,
  prewarmPrefix: boolean | undefined,
): boolean {
  if ((promptLayout ?? DEFAULT_PROMPT_LAYOUT) !== "shared-prefix") {
    return false;
  }
  return prewarmPrefix ?? true;
}

/**
 * Resolve the effective prompt-cache retention to forward to a harness.
 * When `promptCache` is explicitly disabled (`false`), always force `"none"`
 * so harnesses like `pi` do not fall back to `"short"` and inject provider
 * cache breakpoints.
 */
export function resolveEffectiveCacheRetention(
  promptCache: boolean | undefined,
  cacheRetention: PromptCacheRetention | undefined,
): PromptCacheRetention | undefined {
  if (promptCache === false) return "none";
  return cacheRetention;
}

/**
 * Determine whether a reviewer configuration has at least one detector leg
 * whose effective prompt-cache retention is not `"none"`. Accounts for
 * per-leg ensemble `cacheRetention` overrides (which can enable caching even
 * when the reviewer-level default is `"none"`) while respecting `promptCache:
 * false` and invocation-level `cacheRetentionOverride: "none"`.
 */
export function hasCacheEnabledDetectorLeg(opts: {
  readonly promptCache?: boolean;
  readonly cacheRetention?: PromptCacheRetention;
  readonly cacheRetentionOverride?: PromptCacheRetention;
  readonly ensembleModels?: readonly (
    | string
    | {
        readonly model?: string;
        readonly cacheRetention?: PromptCacheRetention;
      }
  )[];
}): boolean {
  if (opts.promptCache === false) return false;
  if (opts.cacheRetentionOverride === "none") return false;
  if (opts.ensembleModels && opts.ensembleModels.length >= 2) {
    return opts.ensembleModels.some((entry) => {
      const legRetention =
        opts.cacheRetentionOverride ??
        (typeof entry === "string"
          ? opts.cacheRetention
          : (entry.cacheRetention ?? opts.cacheRetention));
      return legRetention !== "none";
    });
  }
  return (opts.cacheRetentionOverride ?? opts.cacheRetention) !== "none";
}

export type EnsembleLegConfig = {
  readonly model: string;
  readonly harness?: HarnessName;
  readonly reasoning?: ReasoningEffort;
  readonly maxTurns?: number;
  readonly compactionMaxTokens?: number;
  readonly cacheRetention?: PromptCacheRetention;
};

export type EnsembleLegSpec = string | EnsembleLegConfig;

export type EnsembleLeg = {
  readonly model: string;
  readonly harness?: Harness;
  readonly harnessEnv?: Record<string, string>;
  readonly reasoning?: ReasoningEffort;
  readonly maxTurns?: number;
  readonly compactionMaxTokens?: number;
  readonly cacheRetention?: PromptCacheRetention;
};

export type EnsembleModelInput = string | EnsembleLeg;

export type FindingConsensus = {
  readonly agreedModels: readonly string[];
  readonly panelModels: readonly string[];
  readonly agreement: number;
  readonly verifiedMinority?: boolean;
  /** Originating panel leg voter IDs for summary attribution when shard fallbacks diverge from leg models. */
  readonly agreedLegs?: readonly string[];
};

export type Severity = "blocker" | "warning" | "nit";

/**
 * Models don't reliably stick to our three severities — they emit "major",
 * "critical", "minor", "info", etc. Map common synonyms onto our scale rather
 * than rejecting the whole review; unknown values default to warning.
 */
const SEVERITY_ALIASES: Record<string, Severity> = {
  blocker: "blocker",
  critical: "blocker",
  high: "blocker",
  error: "blocker",
  warning: "warning",
  major: "warning",
  medium: "warning",
  moderate: "warning",
  nit: "nit",
  minor: "nit",
  low: "nit",
  info: "nit",
  trivial: "nit",
  suggestion: "nit",
};

// Severity is often missing, null, or off-scale; never let that reject a finding.
const severitySchema = z
  .string()
  .nullish()
  .transform((s): Severity =>
    s ? (SEVERITY_ALIASES[s.toLowerCase().trim()] ?? "warning") : "warning",
  );

const optionalTitleSchema = z
  .string()
  .nullish()
  .transform((v) => v?.replace(/\s+/g, " ").trim() || undefined);

const positiveIntSchema = z
  .union([z.number(), z.string().trim().min(1)])
  .transform((v) => Number(v))
  .pipe(z.number().int().positive());

function parseOptionalStartLine(raw: unknown): {
  readonly value: number | undefined;
  readonly invalid: boolean;
} {
  if (raw === undefined || raw === null) {
    return { value: undefined, invalid: false };
  }
  const parsed = positiveIntSchema.safeParse(raw);
  if (parsed.success) {
    return { value: parsed.data, invalid: false };
  }
  return { value: undefined, invalid: true };
}

const optionalSuggestionSchema = z
  .string()
  .nullish()
  .transform((v) => (v && v.trim().length > 0 ? v : undefined))
  .catch(undefined);

const LOUPE_MARKER_RE = /<!--\s*loupe:/i;
const PROOF_COMMAND_MAX_CHARS = 300;
const PROOF_OUTPUT_MAX_CHARS = 2000;

export type FindingProof = {
  readonly command: string;
  readonly output: string;
};

const optionalProofSchema = z
  .object({
    command: z
      .string()
      .transform((v) => v.replace(/\r?\n/g, " ").trim())
      .refine(
        (v) =>
          v.length > 0 &&
          v.length <= PROOF_COMMAND_MAX_CHARS &&
          !LOUPE_MARKER_RE.test(v),
      ),
    output: z
      .string()
      .transform((v) => v.trim())
      .refine(
        (v) =>
          v.length > 0 &&
          v.length <= PROOF_OUTPUT_MAX_CHARS &&
          !LOUPE_MARKER_RE.test(v),
      ),
  })
  .nullish()
  .transform((v): FindingProof | undefined =>
    v ? { command: v.command, output: v.output } : undefined,
  )
  .catch(undefined);

/**
 * A single review finding, anchored to a line in the new version of a file.
 * `line` is the line number in the file as it exists after the PR (RIGHT side
 * of the diff) — GitHub only accepts inline comments on lines in the diff.
 */
export const findingSchema = z
  .object({
    path: z.string(),
    startLine: z.unknown().optional(),
    line: z.coerce.number().int().positive(),
    severity: severitySchema,
    title: optionalTitleSchema,
    body: z.string(),
    suggestion: optionalSuggestionSchema,
    proof: optionalProofSchema,
  })
  .transform(
    ({
      startLine: rawStartLine,
      suggestion,
      proof,
      ...rest
    }): {
      path: string;
      line: number;
      severity: Severity;
      title?: string;
      body: string;
      startLine?: number;
      suggestion?: string;
      proof?: FindingProof;
    } => {
      const sl = parseOptionalStartLine(rawStartLine);
      return {
        ...rest,
        ...(sl.value !== undefined ? { startLine: sl.value } : {}),
        // An invalid non-nullish startLine means the model intended a range
        // replacement we cannot safely anchor; drop suggestion too so it never
        // mutates a single line with a multi-line replacement.
        ...(!sl.invalid && suggestion !== undefined ? { suggestion } : {}),
        ...(proof !== undefined ? { proof } : {}),
      };
    },
  );
export type Finding = z.infer<typeof findingSchema> & {
  readonly consensus?: FindingConsensus;
  /** Model id that produced this finding (attached post-parse). */
  readonly model?: string;
  /** Verifier model id that confirmed this finding (attached post-parse). */
  readonly verifiedBy?: string;
};

/**
 * A finding published as an off-diff note instead of an inline comment. `line`
 * is absent when the model never produced a usable one; path and body are still
 * enough to read the note.
 */
export type Note = Omit<Finding, "line"> & { readonly line?: number };

/**
 * A finding that failed `findingSchema` but still reads. Salvaged into the
 * notes rather than discarded: a missing or off-scale `line` costs the inline
 * anchor, not the finding itself. Path and body are both required — without
 * them there is nothing to render.
 *
 * Severity is capped at `warning`: a finding that couldn't even produce a
 * usable line is lower-trust than one we anchored, so it must not surface as a
 * 🔴 blocker next to verified findings.
 */
export const salvagedFindingSchema = z
  .object({
    path: z.string().trim().min(1),
    startLine: z.unknown().optional(),
    line: z.coerce.number().int().positive().optional().catch(undefined),
    severity: severitySchema.transform((s: Severity): Severity =>
      s === "blocker" ? "warning" : s,
    ),
    title: optionalTitleSchema,
    body: z.string().trim().min(1),
    suggestion: optionalSuggestionSchema,
    proof: optionalProofSchema,
  })
  .transform(
    ({
      startLine: rawStartLine,
      suggestion,
      proof,
      ...rest
    }): {
      path: string;
      line?: number;
      severity: Severity;
      title?: string;
      body: string;
      startLine?: number;
      suggestion?: string;
      proof?: FindingProof;
    } => {
      const sl = parseOptionalStartLine(rawStartLine);
      return {
        ...rest,
        ...(sl.value !== undefined ? { startLine: sl.value } : {}),
        ...(!sl.invalid && suggestion !== undefined ? { suggestion } : {}),
        ...(proof !== undefined ? { proof } : {}),
      };
    },
  );

/** `path:line`, or just `path` for a note with no usable line. */
export function anchorLabel(f: Note): string {
  return f.line === undefined ? f.path : `${f.path}:${f.line}`;
}

/** A major, PR-level callout that isn't tied to a single diff line. */
export const concernSchema = z.object({
  title: z.string(),
  detail: z.string(),
  severity: severitySchema,
});
export type Concern = z.infer<typeof concernSchema> & {
  /** Model id that raised this concern (attached post-parse). */
  readonly model?: string;
};

/**
 * The harness's JSON. Findings and concerns are validated individually by the
 * parser so one malformed entry can't reject the whole review — keep the arrays
 * loose here.
 */
export const reviewOutputSchema = z.object({
  summary: z
    .string()
    .nullish()
    .transform((v) => v ?? ""),
  findings: z
    .array(z.unknown())
    .nullish()
    .transform((v) => v ?? []),
  concerns: z
    .array(z.unknown())
    .nullish()
    .transform((v) => v ?? []),
  highlights: z
    .array(z.unknown())
    .nullish()
    .transform((arr) =>
      (arr ?? []).filter((item): item is string => typeof item === "string"),
    ),
  checked: z
    .array(z.unknown())
    .nullish()
    .transform((arr) =>
      (arr ?? []).filter((item): item is string => typeof item === "string"),
    ),
  // Optional Mermaid diagram (body only, no fences) for a genuinely complex flow.
  diagram: z
    .string()
    .nullish()
    .transform((v) => v || undefined),
});
export type ReviewOutput = {
  readonly summary: string;
  readonly findings: readonly Finding[];
  readonly concerns: readonly Concern[];
  readonly highlights: readonly string[];
  /** Concise notes of callers, contracts, or absence claims verified against the checkout. */
  readonly checked?: readonly string[];
  readonly diagram?: string;
};

/** Review noise profile: which severities to keep. */
export type Profile = "quiet" | "chill" | "assertive";
const PROFILE_KEEP: Record<Profile, readonly Severity[]> = {
  quiet: ["blocker"],
  chill: ["blocker", "warning"],
  assertive: ["blocker", "warning", "nit"],
};
export function severitiesForProfile(profile: Profile): readonly Severity[] {
  return PROFILE_KEEP[profile];
}

/** Sort order for ranking findings: blockers first, then warnings, then nits. */
const SEVERITY_RANK: Record<Severity, number> = {
  blocker: 0,
  warning: 1,
  nit: 2,
};
export function severityRank(severity: Severity): number {
  return SEVERITY_RANK[severity];
}

/** Optional severity calibration from the verification pass (downgrade-only). */
const optionalSeveritySchema = z
  .string()
  .nullish()
  .transform((s): Severity | undefined =>
    s ? SEVERITY_ALIASES[s.toLowerCase().trim()] : undefined,
  );

/** One verdict from the verification pass, keyed by finding index. */
export const verdictSchema = z
  .object({
    index: z.coerce.number().int().nonnegative(),
    real: z.boolean(),
    duplicateOf: z.number().int().nonnegative().optional().catch(undefined),
    reason: z
      .string()
      .nullish()
      .transform((v) => v ?? undefined),
    severity: optionalSeveritySchema,
    startLine: z.unknown().optional(),
    suggestion: optionalSuggestionSchema,
    proof: optionalProofSchema,
  })
  .transform(
    ({
      startLine: rawStartLine,
      suggestion,
      proof,
      ...rest
    }): {
      index: number;
      real: boolean;
      duplicateOf?: number;
      reason?: string;
      severity?: Severity;
      startLine?: number;
      suggestion?: string;
      proof?: FindingProof;
    } => {
      const sl = parseOptionalStartLine(rawStartLine);
      return {
        ...rest,
        ...(sl.value !== undefined ? { startLine: sl.value } : {}),
        ...(!sl.invalid && suggestion !== undefined ? { suggestion } : {}),
        ...(proof !== undefined ? { proof } : {}),
      };
    },
  );
export const verificationSchema = z.object({
  verdicts: z.array(verdictSchema).default([]),
});

import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import {
  COMMENT_SCOPE_RE,
  findDuplicateEnsembleLeg,
  normalizeCommentScope,
  resolveWithin,
  type EnsembleLegSpec,
  type HarnessName,
  type IncrementalConfig,
  type PriorComments,
  type Profile,
  type PromptCacheRetention,
  type PromptLayout,
  type ReasoningEffort,
  type ShardingConfig,
  type VerifyRouting,
} from "@loupe/core";
import type { Logger } from "@loupe/logger";
import { z } from "zod";

const regexPatternSchema = z
  .string()
  .min(1)
  .superRefine((pattern, ctx) => {
    try {
      new RegExp(pattern);
    } catch (err) {
      ctx.addIssue({
        code: "custom",
        message: `invalid regex pattern "${pattern}": ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  });

/**
 * A named reviewer profile from a repo's `.loupe.json`. Each reviewer is a
 * focused reviewer — its own guidance prompt, the file globs it applies to, and
 * optional model/reasoning overrides — so a repo can run, say, a bug-hunting
 * reviewer over source and a migration-risk reviewer over SQL in one pass.
 */
export type ReviewerHarness = HarnessName;

const reviewerHarnessSchema = z.enum(["pi", "whip", "claude", "codex"]);
const cacheRetentionSchema = z.enum(["none", "short", "long"]);
const promptLayoutSchema = z.enum(["legacy", "shared-prefix"]);
const verifyRoutingSchema = z.enum(["default", "cross-family-non-blockers"]);
const shardingSchema = z.union([
  z.literal(false),
  z
    .object({
      maxFiles: z.number().int().positive().optional(),
      maxDiffChars: z.number().int().positive().optional(),
      maxShards: z.number().int().positive().optional(),
      concurrency: z.number().int().positive().optional(),
    })
    .strict(),
]);
const incrementalSchema = z
  .object({
    patchIdSkip: z.enum(["off", "shadow", "on"]).optional(),
  })
  .strict();

const ensembleLegObjectSchema = z
  .object({
    model: z.string().trim().min(1),
    harness: reviewerHarnessSchema.optional(),
    reasoning: z.enum(["low", "medium", "high"]).optional(),
    maxTurns: z.number().int().positive().optional(),
    compactionMaxTokens: z.number().int().positive().optional(),
    cacheRetention: cacheRetentionSchema.optional(),
  })
  .strict();

const ensembleEntrySchema = z.union([
  z.string().trim().min(1),
  ensembleLegObjectSchema,
]);

const ensembleSchema = z
  .array(ensembleEntrySchema)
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

const REVIEWER_NAME_RE = /^[A-Za-z0-9._-]+$/;
const commentScopeSchema = z
  .string()
  .min(1)
  .regex(
    COMMENT_SCOPE_RE,
    "commentScope must contain only letters, digits, '.', '_', or '-'",
  )
  .superRefine((value, ctx) => {
    try {
      normalizeCommentScope(value);
    } catch (err) {
      ctx.addIssue({
        code: "custom",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

const reviewerSchema = z
  .object({
    name: z
      .string()
      .min(1)
      .regex(
        REVIEWER_NAME_RE,
        "reviewer name must contain only letters, digits, '.', '_', or '-'",
      ),
    /** Optional harness override for this reviewer (falls back to top-level harness). */
    harness: reviewerHarnessSchema.optional(),
    /** Inline reviewer guidance, or... */
    prompt: z.string().optional(),
    /** ...a path to a guidance file, relative to the config file. */
    promptFile: z.string().optional(),
    /** Only run this reviewer when changed files match these globs. */
    include: z.array(z.string()).optional(),
    exclude: z.array(z.string()).optional(),
    /** Only run this reviewer if at least one in-scope file matches these globs (still sees all in-scope files). */
    whenChanged: z.array(z.string()).optional(),
    /** PR title regexes that fast-skip this reviewer on non-full runs. */
    skipTitlePatterns: z.array(regexPatternSchema).optional(),
    /** PR title regexes; if set, this reviewer runs on non-full runs only when the PR title matches at least one. */
    onlyTitlePatterns: z.array(regexPatternSchema).optional(),
    model: z.string().optional(),
    reasoning: z.enum(["low", "medium", "high"]).optional(),
    /** Let this reviewer use tools to explore the checkout (needs a workdir). */
    agentic: z.boolean().optional(),
    /** Noise profile: quiet | chill | assertive. */
    profile: z.enum(["quiet", "chill", "assertive"]).optional(),
    /** Second-opinion verification pass to cut false positives (default true). */
    verify: z.boolean().optional(),
    /** Optional harness override for the verification pass. */
    verifyHarness: reviewerHarnessSchema.optional(),
    /** Optional model override for the verification pass (cross-model verification). */
    verifyModel: z.string().optional(),
    /** Optional reasoning override for the verification pass. */
    verifyReasoning: z.enum(["low", "medium", "high"]).optional(),
    /** Optional max tool turns override for the verification pass (default 6). */
    verifyMaxTurns: z.number().int().positive().optional(),
    /** Verification routing mode ("default" | "cross-family-non-blockers"). */
    verifyRouting: verifyRoutingSchema.optional(),
    /** Skip agentic verification for non-blocker findings with unanimous 2/2+ cross-family consensus (blockers always verify). */
    skipUnanimousVerifyForNonBlockers: z.boolean().optional(),
    /** Optional model override for pure JSON syntax repair calls (defaults to leg/verify model). */
    repairModel: z.string().trim().min(1).optional(),
    /** Per-glob extra review instructions. */
    pathInstructions: z
      .array(z.object({ glob: z.string(), instruction: z.string() }))
      .optional(),
    /** Models or heterogeneous leg objects to ensemble (>= 2 legs required). */
    ensemble: ensembleSchema.optional(),
    /** Skill docs (paths to SKILL.md or a skill dir) to fold into the reviewer. */
    skills: z.array(z.string()).optional(),
    /** Cap on the agentic tool loop for this reviewer (default 10). */
    maxTurns: z.number().int().positive().optional(),
    /** Optional context compaction token threshold for built-in pi sessions (default 64,000). */
    compactionMaxTokens: z.number().int().positive().optional(),
    /** Max inline comments for this reviewer; extras go to the summary (default 10). */
    maxComments: z.number().int().positive().optional(),
    /** Max unified diff chars to inline in agentic prompts (default 60,000; 0 disables inlining). */
    inlineDiffMaxChars: z.number().int().nonnegative().optional(),
    /** Automatic review sharding for large PRs (`false` disables, object overrides thresholds). */
    sharding: shardingSchema.optional(),
    /** Incremental review settings (e.g. rebase-immune `patchIdSkip`: `"off" | "shadow" | "on"`). */
    incremental: incrementalSchema.optional(),
    /** What to do with this reviewer's prior inline comments on a re-review. */
    priorComments: z.enum(["resolve", "delete", "keep"]).optional(),
    /** false = drop the always-on review procedure from this reviewer's prompt. */
    procedure: z.boolean().optional(),
    /** false = don't send a prompt-cache key for this reviewer (for models whose
     * endpoint rejects `prompt_cache_key` as an unrecognized argument). */
    promptCache: z.boolean().optional(),
    /** Prompt cache retention policy ("none" | "short" | "long"). */
    cacheRetention: cacheRetentionSchema.optional(),
    /** Prompt layout mode ("legacy" | "shared-prefix"). */
    promptLayout: promptLayoutSchema.optional(),
    /** Pre-warm shared prompt prefixes before parallel fan-out. */
    prewarmPrefix: z.boolean().optional(),
    /** Max milliseconds to await a keyed/explicit-cache pre-warm before parallel fan-out (default 25000). */
    prewarmWaitTimeoutMs: z.number().int().nonnegative().optional(),
    /** Directory or directories this reviewer covers; overrides the top-level `dir`. */
    dir: z.union([z.string(), z.array(z.string())]).optional(),
    /** Optional path to a learned-precedents Markdown file, relative to the config file. */
    precedentsFile: z.string().min(1).optional(),
    /** Compute git churn hotspots for changed files (default true). */
    hotspots: z.boolean().optional(),
    /** Optional path to an incident-memory Markdown file, relative to the config file. */
    incidentMemoryFile: z.string().min(1).optional(),
    /**
     * `false` opts this reviewer out of the workflow's `verifyCommand`.
     * Boolean only: the command string itself comes solely from the trusted
     * workflow env/input (`LOUPE_VERIFY_COMMAND`), never from repo config.
     */
    verifyCommand: z.boolean().optional(),
  })
  .refine((r) => !(r.prompt && r.promptFile), {
    message: "reviewer has both prompt and promptFile; use one",
  });

const whipProviderCompatSchema = z
  .object({
    supportsStore: z.boolean().optional(),
    supportsDeveloperRole: z.boolean().optional(),
    supportsReasoningEffort: z.boolean().optional(),
    promptCacheKeyMode: z.enum(["auto", "enabled", "disabled"]).optional(),
    maxTokensField: z.enum(["max_completion_tokens", "max_tokens"]).optional(),
    requiresToolsWithToolHistory: z.boolean().optional(),
    requiresReasoningContentOnAssistantMessages: z.boolean().optional(),
    cacheControlFormat: z.enum(["anthropic"]).optional(),
    sendSessionAffinityHeaders: z.boolean().optional(),
    sessionAffinityFormat: z
      .enum(["openai", "openai-nosession", "openrouter"])
      .optional(),
    supportsLongCacheRetention: z.boolean().optional(),
  })
  .strict();

const whipModelOverrideSchema = z.object({
  contextWindow: z.number().int().positive().optional(),
  maxTokens: z.number().int().positive().optional(),
  compactionMaxTokens: z.number().int().positive().optional(),
  compat: whipProviderCompatSchema.optional(),
});

/**
 * Job-infrastructure and workstation secrets that may be present in the parent
 * process env (the harness inherits `process.env`) but are never a legitimate
 * model-provider key. `apiKeyEnv` is the variable whose VALUE pi/whip sends to
 * `baseUrl` as the credential, so a config that names one of these would
 * exfiltrate tokens or cloud/infra credentials to the provider host. Enforced
 * unconditionally in the schema and in `enforceProviderGuard` regardless of the
 * host allow-list.
 */
const BLOCKED_API_KEY_ENVS: readonly RegExp[] = [
  /^GITHUB_/,
  /^GH_/,
  /^ACTIONS_/,
  /^RUNNER_/,
  /^AWS_/,
  /^AZURE_/,
  /^GOOGLE_/,
  /^GCP_/,
  /^INFISICAL_/,
  /^LOUPE_/,
  /^SSH_/,
  /^NPM_/,
  /^NODE_AUTH_TOKEN$/,
  /^KUBE/,
  /^VAULT_/,
  /^CLOUDFLARE_/,
  /^SLACK_/,
  /^LINEAR_/,
  /^STRIPE_/,
  /^DATABASE_URL$/,
  /^PGPASSWORD$/,
  /^POSTGRES_/,
  /^TAILSCALE_/,
  /^TS_AUTHKEY$/,
  /^GITLAB_/,
  /^CI_JOB_TOKEN$/,
  /^CI_REGISTRY_PASSWORD$/,
  /^SENTRY_/,
  /^WHIP_HOME$/,
  /^CODEX_HOME$/,
  /^HOME$/,
  /^PATH$/,
  /^LD_/,
  /^DYLD_/,
  /^NODE_OPTIONS$/,
  /^BUN_OPTIONS$/,
];

const whipProviderBaseSchema = z.object({
  name: z.string().min(1),
  // This block comes from the reviewed PR's config and selects where model
  // traffic (and the chosen credential) goes, so constrain it: an https URL
  // only (host is further checked against an operator allow-list in
  // loadSettings), and an env-var *name* shape excluding job-infrastructure
  // secrets so a PR can't exfiltrate an arbitrary secret by naming its var.
  baseUrl: z
    .string()
    .url()
    .refine((u) => new URL(u).protocol === "https:", {
      message: "provider baseUrl must be an https URL",
    }),
  apiKeyEnv: z
    .string()
    .regex(/^[A-Z][A-Z0-9_]*$/, "apiKeyEnv must be an env-var name")
    .superRefine((apiKeyEnv, ctx) => {
      if (BLOCKED_API_KEY_ENVS.some((re) => re.test(apiKeyEnv))) {
        ctx.addIssue({
          code: "custom",
          message: `provider apiKeyEnv "${apiKeyEnv}" names a job-infrastructure secret and cannot be used as a provider credential`,
        });
      }
    }),
  label: z.string().optional(),
  models: z.array(z.string().min(1)).optional(),
  contextWindow: z.number().int().positive().optional(),
  maxTokens: z.number().int().positive().optional(),
  compat: whipProviderCompatSchema.optional(),
});

const whipExtraProviderSchema = whipProviderBaseSchema.extend({
  models: z.array(z.string().min(1)).min(1),
});

/** whip provider + model panel, so the review workflow needn't hand-write
 * ~/.whip/config.json in a CI step. loupe materializes it into a throwaway
 * WHIP_HOME at review time. Additional providers (e.g. a LiteLLM proxy
 * alongside Inference.net) can be declared under `providers`. */
const whipConfigSchema = z
  .object({
    provider: whipProviderBaseSchema,
    providers: z.array(whipExtraProviderSchema).optional(),
    models: z.array(z.string().min(1)).min(1),
    defaultModel: z.string().optional(),
    fallbackModels: z.array(z.string().min(1)).optional(),
    modelOverrides: z
      .record(z.string().min(1), whipModelOverrideSchema)
      .optional(),
    contextWindow: z.number().int().positive().optional(),
    maxTokens: z.number().int().positive().optional(),
    compat: whipProviderCompatSchema.optional(),
  })
  .superRefine((cfg, ctx) => {
    const seen = new Set<string>([cfg.provider.name]);
    for (let i = 0; i < (cfg.providers?.length ?? 0); i++) {
      const extra = cfg.providers?.[i];
      if (!extra) continue;
      if (seen.has(extra.name)) {
        ctx.addIssue({
          code: "custom",
          path: ["providers", i, "name"],
          message: `duplicate provider name "${extra.name}"`,
        });
      }
      seen.add(extra.name);
    }
  });

/**
 * Parse a comma-separated provider host allow-list (e.g. from
 * `LOUPE_ALLOWED_PROVIDER_HOSTS` or `--allowed-provider-hosts`) into normalized
 * lowercase host entries.
 */
export function parseAllowedProviderHosts(raw?: string): readonly string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

/** Operator-controlled constraints for a repo-supplied pi/whip provider block. */
export type ProviderGuard = {
  /** Permitted provider hosts; empty/unset refuses any repo-supplied pi/whip block. */
  readonly allowedProviderHosts: readonly string[];
  readonly logger: Logger;
};

/** Backwards-compatible alias for {@link ProviderGuard}. */
export type WhipGuard = ProviderGuard;

function isPrivateIpv4(a: number, b: number, c: number): boolean {
  return (
    a === 0 ||
    a === 10 ||
    (a === 100 && b >= 64 && b <= 127) ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

function parseIpv4Octets(
  value: string,
): readonly [number, number, number, number] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value);
  if (!match) return null;
  const octets = [
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
    Number(match[4]),
  ] as const;
  if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) {
    return null;
  }
  return octets;
}

function parseIpv6Groups(raw: string): readonly number[] | null {
  const addr = raw.split("%")[0] ?? "";
  if (!addr) return null;
  const doubleColonParts = addr.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (token === undefined) return null;
      if (token.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const ipv4 = parseIpv4Octets(token);
        if (!ipv4) return null;
        groups.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
        groups.push(Number.parseInt(token, 16));
      }
    }
    return groups;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSide(doubleColonParts[0] ?? "");
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseSide(doubleColonParts[0] ?? "");
  const right = parseSide(doubleColonParts[1] ?? "");
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isPrivateOrLocalHost(hostname: string): boolean {
  const normalized = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  if (
    !normalized ||
    normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    normalized.endsWith(".local") ||
    normalized.endsWith(".internal")
  ) {
    return true;
  }

  const ipv4 = parseIpv4Octets(normalized);
  if (ipv4) {
    return isPrivateIpv4(ipv4[0], ipv4[1], ipv4[2]);
  }

  if (normalized.includes(":")) {
    const groups = parseIpv6Groups(normalized);
    if (!groups) return true;
    const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    const allZeroPrefix =
      g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
    if (allZeroPrefix && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) {
      return true;
    }
    if (
      (g0 & 0xfe00) === 0xfc00 ||
      (g0 & 0xffc0) === 0xfe80 ||
      (g0 & 0xffc0) === 0xfec0 ||
      (g0 & 0xff00) === 0xff00
    ) {
      return true;
    }
    // IPv4-mapped (::ffff:0:0/96), IPv4-translated (::ffff:0:0:0/96),
    // IPv4-compatible (::/96), or NAT64 (64:ff9b::/96).
    const isMappedIpv4 =
      (allZeroPrefix && (g5 === 0xffff || g5 === 0)) ||
      (g0 === 0 &&
        g1 === 0 &&
        g2 === 0 &&
        g3 === 0 &&
        g4 === 0xffff &&
        g5 === 0) ||
      (g0 === 0x0064 &&
        g1 === 0xff9b &&
        g2 === 0 &&
        g3 === 0 &&
        g4 === 0 &&
        g5 === 0);
    if (isMappedIpv4) {
      return isPrivateIpv4((g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff);
    }
    // 6to4 (2002::/16) embeds an IPv4 address in g1..g2.
    if (g0 === 0x2002) {
      return isPrivateIpv4((g1 >> 8) & 0xff, g1 & 0xff, (g2 >> 8) & 0xff);
    }
  }

  return false;
}

/**
 * Enforce operator constraints on every repo-supplied pi/whip provider entry
 * (`provider` and `providers[]`). `apiKeyEnv` may never name an infrastructure
 * or workstation secret (also enforced in schema), `baseUrl` may never carry
 * embedded credentials or target private/local addresses, and every host must
 * appear in a non-empty operator allow-list (fail closed when empty). `baseUrl`
 * is already validated as an `https:` URL by `whipConfigSchema`.
 */
export function enforceProviderGuard(
  providerConfig: z.infer<typeof whipConfigSchema>,
  guard: ProviderGuard,
): void {
  const allowedHosts = guard.allowedProviderHosts
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  const allProviders = [
    providerConfig.provider,
    ...(providerConfig.providers ?? []),
  ];
  for (const prov of allProviders) {
    const apiKeyEnv = prov.apiKeyEnv;
    if (BLOCKED_API_KEY_ENVS.some((re) => re.test(apiKeyEnv))) {
      throw new Error(
        `provider apiKeyEnv "${apiKeyEnv}" names a job-infrastructure secret and cannot be used as a provider credential`,
      );
    }
    const parsedUrl = new URL(prov.baseUrl);
    if (parsedUrl.username || parsedUrl.password) {
      throw new Error(
        `provider baseUrl for host "${parsedUrl.host.toLowerCase()}" must not contain embedded credentials`,
      );
    }
    const host = parsedUrl.host.toLowerCase();
    if (isPrivateOrLocalHost(parsedUrl.hostname)) {
      throw new Error(
        `provider baseUrl host "${host}" targets a private or local network address and cannot be used`,
      );
    }
    if (allowedHosts.length === 0) {
      throw new Error(
        `a repo-supplied pi/whip provider block requires LOUPE_ALLOWED_PROVIDER_HOSTS to be set; refusing to route a provider credential to unvalidated host "${host}"`,
      );
    }
    if (!allowedHosts.includes(host)) {
      throw new Error(
        `provider baseUrl host "${host}" is not in the allowed provider hosts`,
      );
    }
  }
}

/** Backwards-compatible alias for {@link enforceProviderGuard}. */
export const enforceWhipGuard = enforceProviderGuard;

/**
 * Resolve an optional precedents file relative to the config directory.
 * Rejects path escapes and outside symlinks via `resolveWithin`; returns an
 * empty string when the optional file does not exist on disk yet.
 */
function readPrecedentsFromConfigDir(
  configDir: string,
  relPath: string,
): { readonly abs: string; readonly text: string } {
  const abs = resolveWithin(configDir, relPath);
  if (!existsSync(abs) || !statSync(abs).isFile()) {
    return { abs, text: "" };
  }
  return { abs, text: readFileSync(abs, "utf8") };
}

function mergePrecedentsTexts(texts: readonly string[]): string | undefined {
  const nonEmpty = texts.map((t) => t.trim()).filter(Boolean);
  return nonEmpty.length > 0 ? nonEmpty.join("\n\n") : undefined;
}

const configSchema = z
  .object({
    reviewers: z.array(reviewerSchema).min(1),
    /** Skills applied to every reviewer (merged with each reviewer's own). */
    skills: z.array(z.string()).optional(),
    /** Optional path to a learned-precedents Markdown file shared across reviewers. */
    precedentsFile: z.string().min(1).optional(),
    /** Compute git churn hotspots for changed files (default true). */
    hotspots: z.boolean().optional(),
    /** Optional path to an incident-memory Markdown file shared across reviewers. */
    incidentMemoryFile: z.string().min(1).optional(),
    /** PR title regexes that fast-skip non-full runs before invoking any harness. */
    skipTitlePatterns: z.array(regexPatternSchema).optional(),
    // Top-level review defaults. Action inputs / CLI flags override these; these
    // in turn override loupe's built-in defaults. Keeps harness/model/timezone/dir
    // with the repo's review policy instead of duplicated across workflow files.
    harness: reviewerHarnessSchema.optional(),
    model: z.string().optional(),
    reasoning: z.enum(["low", "medium", "high"]).optional(),
    verify: z.boolean().optional(),
    verifyHarness: reviewerHarnessSchema.optional(),
    verifyModel: z.string().optional(),
    verifyReasoning: z.enum(["low", "medium", "high"]).optional(),
    verifyMaxTurns: z.number().int().positive().optional(),
    verifyRouting: verifyRoutingSchema.optional(),
    skipUnanimousVerifyForNonBlockers: z.boolean().optional(),
    repairModel: z.string().trim().min(1).optional(),
    ensemble: ensembleSchema.optional(),
    profile: z.enum(["quiet", "chill", "assertive"]).optional(),
    timezone: z.string().optional(),
    /** One directory or several; several are reviewed together from the repo root. */
    dir: z.union([z.string(), z.array(z.string())]).optional(),
    /** Optional scope slug isolating summary comments, baselines, check runs, and stale-review dismissal. */
    commentScope: commentScopeSchema.optional(),
    maxTurns: z.number().int().positive().optional(),
    compactionMaxTokens: z.number().int().positive().optional(),
    maxComments: z.number().int().positive().optional(),
    inlineDiffMaxChars: z.number().int().nonnegative().optional(),
    sharding: shardingSchema.optional(),
    incremental: incrementalSchema.optional(),
    priorComments: z.enum(["resolve", "delete", "keep"]).optional(),
    procedure: z.boolean().optional(),
    /** false = let the same finding post from multiple reviewers (no dedup). */
    crossReviewerDedup: z.boolean().optional(),
    /** true = publish each reviewer as it finishes with post-publish dedup and progressive summary updates. */
    streamingPublication: z.boolean().optional(),
    promptCache: z.boolean().optional(),
    cacheRetention: cacheRetentionSchema.optional(),
    promptLayout: promptLayoutSchema.optional(),
    prewarmPrefix: z.boolean().optional(),
    prewarmWaitTimeoutMs: z.number().int().nonnegative().optional(),
    pi: whipConfigSchema.optional(),
    whip: whipConfigSchema.optional(),
  })
  .superRefine((cfg, ctx) => {
    if (cfg.pi && cfg.whip) {
      ctx.addIssue({
        code: "custom",
        path: ["whip"],
        message:
          "cannot specify both pi and whip provider config blocks; use pi (canonical) or whip (legacy alias)",
      });
    }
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
    const seenReviewers = new Set<string>();
    cfg.reviewers.forEach((r, idx) => {
      if (seenReviewers.has(r.name)) {
        ctx.addIssue({
          code: "custom",
          path: ["reviewers", idx, "name"],
          message: `duplicate reviewer name "${r.name}"`,
        });
      }
      seenReviewers.add(r.name);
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

/** The top-level, non-reviewer settings from a .loupe.json — review defaults a
 * repo declares once instead of repeating them in every workflow file. */
export type LoupeSettings = {
  readonly harness?: ReviewerHarness;
  readonly model?: string;
  readonly reasoning?: ReasoningEffort;
  readonly verify?: boolean;
  readonly verifyHarness?: ReviewerHarness;
  readonly verifyModel?: string;
  readonly verifyReasoning?: ReasoningEffort;
  readonly verifyMaxTurns?: number;
  readonly verifyRouting?: VerifyRouting;
  readonly skipUnanimousVerifyForNonBlockers?: boolean;
  readonly repairModel?: string;
  readonly ensemble?: readonly EnsembleLegSpec[];
  readonly profile?: Profile;
  readonly timezone?: string;
  readonly dirs?: readonly string[];
  readonly commentScope?: string;
  readonly maxTurns?: number;
  readonly compactionMaxTokens?: number;
  readonly maxComments?: number;
  readonly inlineDiffMaxChars?: number;
  readonly sharding?: ShardingConfig;
  readonly incremental?: IncrementalConfig;
  readonly priorComments?: PriorComments;
  readonly procedure?: boolean;
  readonly crossReviewerDedup?: boolean;
  readonly streamingPublication?: boolean;
  readonly promptCache?: boolean;
  readonly cacheRetention?: PromptCacheRetention;
  readonly promptLayout?: PromptLayout;
  readonly prewarmPrefix?: boolean;
  readonly prewarmWaitTimeoutMs?: number;
  readonly precedentsFile?: string;
  readonly precedentsText?: string;
  readonly hotspots?: boolean;
  readonly incidentMemoryFile?: string;
  readonly incidentMemoryText?: string;
  readonly skipTitlePatterns?: readonly string[];
  readonly pi?: z.infer<typeof whipConfigSchema>;
  readonly whip?: z.infer<typeof whipConfigSchema>;
};

/**
 * Read only the top-level settings from a config file (not the reviewers).
 * `guard`, when supplied, validates every repo-supplied pi/whip provider
 * (rejecting embedded credentials and private/local addresses, and checking
 * every host fail-closed against `LOUPE_ALLOWED_PROVIDER_HOSTS`). Callers that
 * load config from a PR checkout, MCP workspace, or auto-discovered
 * `.loupe.json` in a checked-out workdir (the GitHub Action, `loupe mcp`,
 * `loupe fix`, and auto-discovered `loupe local`) must pass `guard`; it remains
 * optional only for explicit operator-owned CLI `--config` files outside a PR
 * checkout.
 */
export function loadSettings(
  configPath: string,
  guard?: ProviderGuard,
): LoupeSettings {
  const raw: unknown = JSON.parse(readFileSync(configPath, "utf8"));
  const dir = resolveConfigDir(configPath);
  const c = configSchema.parse(raw);
  const providerConfig = c.pi ?? c.whip;
  if (providerConfig && guard) enforceProviderGuard(providerConfig, guard);
  const topPrecedents = c.precedentsFile
    ? readPrecedentsFromConfigDir(dir, c.precedentsFile)
    : undefined;
  const topIncidentMemory = c.incidentMemoryFile
    ? readPrecedentsFromConfigDir(dir, c.incidentMemoryFile)
    : undefined;
  return {
    harness: c.harness,
    model: c.model,
    reasoning: c.reasoning,
    verify: c.verify,
    verifyHarness: c.verifyHarness,
    verifyModel: c.verifyModel,
    verifyReasoning: c.verifyReasoning,
    verifyMaxTurns: c.verifyMaxTurns,
    verifyRouting: c.verifyRouting,
    skipUnanimousVerifyForNonBlockers: c.skipUnanimousVerifyForNonBlockers,
    repairModel: c.repairModel,
    ensemble: c.ensemble,
    profile: c.profile,
    timezone: c.timezone,
    dirs: asDirs(c.dir),
    commentScope: c.commentScope,
    maxTurns: c.maxTurns,
    compactionMaxTokens: c.compactionMaxTokens,
    maxComments: c.maxComments,
    inlineDiffMaxChars: c.inlineDiffMaxChars,
    sharding: c.sharding,
    incremental: c.incremental,
    priorComments: c.priorComments,
    procedure: c.procedure,
    crossReviewerDedup: c.crossReviewerDedup,
    streamingPublication: c.streamingPublication,
    promptCache: c.promptCache,
    cacheRetention: c.cacheRetention,
    promptLayout: c.promptLayout,
    prewarmPrefix: c.prewarmPrefix,
    prewarmWaitTimeoutMs: c.prewarmWaitTimeoutMs,
    precedentsFile: c.precedentsFile,
    precedentsText: topPrecedents
      ? mergePrecedentsTexts([topPrecedents.text])
      : undefined,
    hotspots: c.hotspots,
    incidentMemoryFile: c.incidentMemoryFile,
    incidentMemoryText: topIncidentMemory
      ? mergePrecedentsTexts([topIncidentMemory.text])
      : undefined,
    skipTitlePatterns: c.skipTitlePatterns,
    pi: providerConfig,
    whip: providerConfig,
  };
}

export type Reviewer = {
  readonly name: string;
  readonly harness?: ReviewerHarness;
  readonly guidance?: string;
  /** Original relative promptFile path when configured (used for lazy prompt loading). */
  readonly promptFile?: string;
  readonly include?: readonly string[];
  readonly exclude?: readonly string[];
  readonly whenChanged?: readonly string[];
  readonly skipTitlePatterns?: readonly string[];
  readonly onlyTitlePatterns?: readonly string[];
  readonly model?: string;
  readonly reasoning?: ReasoningEffort;
  readonly agentic?: boolean;
  readonly profile?: Profile;
  readonly verify?: boolean;
  readonly verifyHarness?: ReviewerHarness;
  readonly verifyModel?: string;
  readonly verifyReasoning?: ReasoningEffort;
  readonly verifyMaxTurns?: number;
  readonly verifyRouting?: VerifyRouting;
  readonly skipUnanimousVerifyForNonBlockers?: boolean;
  readonly repairModel?: string;
  readonly pathInstructions?: readonly { glob: string; instruction: string }[];
  readonly ensemble?: readonly EnsembleLegSpec[];
  readonly skills?: readonly string[];
  readonly maxTurns?: number;
  readonly compactionMaxTokens?: number;
  readonly maxComments?: number;
  readonly inlineDiffMaxChars?: number;
  readonly sharding?: ShardingConfig;
  readonly incremental?: IncrementalConfig;
  readonly priorComments?: PriorComments;
  readonly procedure?: boolean;
  readonly promptCache?: boolean;
  readonly cacheRetention?: PromptCacheRetention;
  readonly promptLayout?: PromptLayout;
  readonly prewarmPrefix?: boolean;
  readonly prewarmWaitTimeoutMs?: number;
  readonly dirs?: readonly string[];
  readonly commentScope?: string;
  readonly precedentsFile?: string;
  readonly precedentsText?: string;
  readonly hotspots?: boolean;
  readonly incidentMemoryFile?: string;
  readonly incidentMemoryText?: string;
  /** `false` opts out of the workflow `verifyCommand`; never a command string. */
  readonly verifyCommand?: boolean;
};

/**
 * Auto-discover a repo Loupe config file in `workdir`. Checks `.loupe.json`
 * first and falls back to `.loupe/config.json`, returning the first existing
 * regular file (or `undefined` when neither exists).
 */
export function resolveAutoConfigPath(workdir: string): string | undefined {
  for (const candidate of [
    join(workdir, ".loupe.json"),
    join(workdir, ".loupe", "config.json"),
  ]) {
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Missing path, non-directory parent, or dangling symlink: try next.
    }
  }
  return undefined;
}

/** Normalize the `dir` setting (string or list) into a list; undefined stays undefined. */
export function asDirs(
  dir: string | readonly string[] | undefined,
): readonly string[] | undefined {
  if (dir === undefined) return undefined;
  const list = (typeof dir === "string" ? dir.split(",") : dir)
    .map((d) => d.trim())
    .filter(Boolean);
  return list.length > 0 ? list : undefined;
}

// Let the filesystem apply ".." after expanding directory symlinks. A config
// file that is itself a symlink still has companions beside the link.
function resolveConfigDir(configPath: string): string {
  return realpathSync.native(dirname(configPath));
}

/**
 * Read a reviewer's `promptFile` contained inside the directory of `configPath`.
 * Used both eagerly by {@link loadReviewers} and lazily when callers filter
 * reviewers by scope before loading prompt files.
 */
export function readReviewerPromptFile(
  configPath: string,
  promptFile: string,
  opts?: {
    readonly onFileRead?: (
      absPath: string,
      bytes: Buffer,
      lexicalPath?: string,
    ) => void;
  },
): string {
  // promptFile comes from the reviewed PR's config, so contain it to the
  // config's own directory before reading it as a reviewer system prompt.
  const dir = resolveConfigDir(configPath);
  const absPath = resolveWithin(dir, promptFile);
  const bytes = readFileSync(absPath);
  opts?.onFileRead?.(absPath, bytes, resolve(dir, promptFile));
  return bytes.toString("utf8");
}

/**
 * Load and resolve reviewer profiles from a local config file (the checked-out
 * repo's `.loupe.json`, or a path passed to --config). promptFile paths resolve
 * relative to the config file. Pass `{ lazyPrompts: true }` to defer reading
 * `promptFile` until after scope matching.
 */
export function loadReviewers(
  configPath: string,
  opts?: {
    readonly lazyPrompts?: boolean;
    readonly onFileRead?: (
      absPath: string,
      bytes: Buffer,
      lexicalPath?: string,
    ) => void;
  },
): Reviewer[] {
  // Read with the exact same path semantics as `loadSettings(configPath)` so a
  // path containing `..` after a symlinked directory always loads settings and
  // reviewer profiles from the same file; keep provenance normalization separate.
  const configBytes = readFileSync(configPath);
  const canonicalConfigPath = realpathSync.native(configPath);
  const dir = resolveConfigDir(configPath);
  opts?.onFileRead?.(
    canonicalConfigPath,
    configBytes,
    join(dir, basename(configPath)),
  );
  const raw: unknown = JSON.parse(configBytes.toString("utf8"));
  const config = configSchema.parse(raw);
  const topSkills = config.skills ?? [];
  const topPrecedents = config.precedentsFile
    ? readPrecedentsFromConfigDir(dir, config.precedentsFile)
    : undefined;
  const topIncidentMemory = config.incidentMemoryFile
    ? readPrecedentsFromConfigDir(dir, config.incidentMemoryFile)
    : undefined;
  // Cache promptFile reads per canonical path so multiple reviewers sharing a
  // promptFile always decode and verify the exact same snapshot read once.
  const promptReadCache = new Map<
    string,
    { readonly text: string; readonly bytes: Buffer }
  >();
  const readCachedPromptFile = (promptFile: string): string => {
    const absPath = resolveWithin(dir, promptFile);
    const lexicalPath = resolve(dir, promptFile);
    const cached = promptReadCache.get(absPath);
    if (cached) {
      opts?.onFileRead?.(absPath, cached.bytes, lexicalPath);
      return cached.text;
    }
    const bytes = readFileSync(absPath);
    const text = bytes.toString("utf8");
    promptReadCache.set(absPath, { text, bytes });
    opts?.onFileRead?.(absPath, bytes, lexicalPath);
    return text;
  };
  return config.reviewers.map((r) => {
    const reviewerPrecedents = r.precedentsFile
      ? readPrecedentsFromConfigDir(dir, r.precedentsFile)
      : undefined;
    const precedentParts: string[] = [];
    if (topPrecedents?.text) precedentParts.push(topPrecedents.text);
    if (
      reviewerPrecedents?.text &&
      reviewerPrecedents.abs !== topPrecedents?.abs
    ) {
      precedentParts.push(reviewerPrecedents.text);
    }
    const reviewerIncidentMemory = r.incidentMemoryFile
      ? readPrecedentsFromConfigDir(dir, r.incidentMemoryFile)
      : undefined;
    const incidentParts: string[] = [];
    if (topIncidentMemory?.text) incidentParts.push(topIncidentMemory.text);
    if (
      reviewerIncidentMemory?.text &&
      reviewerIncidentMemory.abs !== topIncidentMemory?.abs
    ) {
      incidentParts.push(reviewerIncidentMemory.text);
    }
    return {
      name: r.name,
      harness: r.harness,
      guidance:
        r.prompt ??
        (!opts?.lazyPrompts && r.promptFile
          ? readCachedPromptFile(r.promptFile)
          : undefined),
      promptFile: r.promptFile,
      include: r.include,
      exclude: r.exclude,
      whenChanged: r.whenChanged,
      skipTitlePatterns: r.skipTitlePatterns,
      onlyTitlePatterns: r.onlyTitlePatterns,
      model: r.model,
      reasoning: r.reasoning,
      agentic: r.agentic,
      profile: r.profile,
      verify: r.verify,
      verifyHarness: r.verifyHarness,
      verifyModel: r.verifyModel,
      verifyReasoning: r.verifyReasoning,
      verifyMaxTurns: r.verifyMaxTurns,
      verifyRouting: r.verifyRouting,
      skipUnanimousVerifyForNonBlockers: r.skipUnanimousVerifyForNonBlockers,
      repairModel: r.repairModel,
      pathInstructions: r.pathInstructions,
      ensemble: r.ensemble,
      // Top-level skills apply to every reviewer, plus any reviewer-specific ones.
      skills: [...new Set([...topSkills, ...(r.skills ?? [])])],
      maxTurns: r.maxTurns,
      compactionMaxTokens: r.compactionMaxTokens,
      maxComments: r.maxComments,
      inlineDiffMaxChars: r.inlineDiffMaxChars,
      sharding: r.sharding,
      incremental: r.incremental,
      priorComments: r.priorComments,
      procedure: r.procedure,
      promptCache: r.promptCache,
      cacheRetention: r.cacheRetention,
      promptLayout: r.promptLayout,
      prewarmPrefix: r.prewarmPrefix,
      prewarmWaitTimeoutMs: r.prewarmWaitTimeoutMs,
      dirs: asDirs(r.dir),
      precedentsFile: r.precedentsFile ?? config.precedentsFile,
      precedentsText: mergePrecedentsTexts(precedentParts),
      hotspots: r.hotspots ?? config.hotspots,
      incidentMemoryFile: r.incidentMemoryFile ?? config.incidentMemoryFile,
      incidentMemoryText: mergePrecedentsTexts(incidentParts),
      verifyCommand: r.verifyCommand,
    };
  });
}

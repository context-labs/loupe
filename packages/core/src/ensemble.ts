import type {
  Concern,
  Finding,
  FindingConsensus,
  Note,
  Severity,
} from "./types";

const SEV_RANK: Record<Severity, number> = { blocker: 3, warning: 2, nit: 1 };

export const ENSEMBLE_PROXIMITY = 5;
export const ENSEMBLE_EXTENDED_PROXIMITY = 12;
const ENSEMBLE_SYMBOL_PROXIMITY = 80;

const PROVIDER_ALIASES: Readonly<Record<string, string>> = {
  gemini: "google",
  bedrock: "amazon-bedrock",
  vertex: "google-vertex",
};

const GATEWAY_PREFIXES = new Set([
  "openrouter",
  "litellm",
  "inference-net",
  "inference",
]);

const BARE_MODEL_PROVIDERS: readonly (readonly [RegExp, string])[] = [
  [/^claude(?:[-_.]|$)/, "anthropic"],
  [/^(?:gpt|o1|o3|o4|chatgpt)(?:[-_.]|$)/, "openai"],
  [/^gemini(?:[-_.]|$)/, "google"],
  [/^grok(?:[-_.]|$)/, "xai"],
  [/^kimi(?:[-_.]|$)/, "moonshotai"],
  [/^deepseek(?:[-_.]|$)/, "deepseek"],
  [/^glm(?:[-_.]|$)/, "zhipu"],
  [/^qwen(?:[-_.]|$)/, "qwen"],
];

function inferBareModelProvider(modelId: string): string | undefined {
  for (const [pattern, provider] of BARE_MODEL_PROVIDERS) {
    if (pattern.test(modelId)) return provider;
  }
  return undefined;
}

/**
 * Normalize a model identifier to a canonical `provider/model` form so
 * duplicate votes cannot be manufactured via casing, `provider:model` syntax,
 * gateway prefixes (`openrouter/...`, `litellm:...`, `inference-net:...`), or
 * omitting a well-known provider prefix.
 */
export function normalizeModelId(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return "";
  // Preserve any voter-disambiguation suffix (`@harness`, `@reasoning`, `@harness:reasoning`)
  // without mis-splitting versioned model IDs such as `claude-sonnet-4@20250514`.
  const split = splitModelVoterSuffix(trimmed);
  let id = split.base;
  const suffix = split.suffix;
  // Convert leading `provider:<model>` (including `gateway:org/model`) into `/`.
  if (/^[a-z0-9._-]+:[^\s]+$/.test(id)) {
    const colon = id.indexOf(":");
    id = `${id.slice(0, colon)}/${id.slice(colon + 1)}`;
  }
  // Unwrap gateway/proxy prefixes (`openrouter/org/model`, `litellm/gemini-4-neon`,
  // `inference-net/moonshotai/kimi-k3.1-pro`) so cross-family consensus tracks the
  // underlying model family rather than the proxy hostname.
  const parts = id.split("/").filter(Boolean);
  if (parts.length >= 2 && GATEWAY_PREFIXES.has(parts[0] ?? "")) {
    const remainder = parts.slice(1).join("/");
    if (parts.length >= 3 || inferBareModelProvider(remainder)) {
      id = remainder;
    }
  }
  const slash = id.indexOf("/");
  if (slash > 0) {
    const rawProvider = id.slice(0, slash);
    const model = id.slice(slash + 1);
    const provider = PROVIDER_ALIASES[rawProvider] ?? rawProvider;
    return `${provider}/${model}${suffix}`;
  }
  const inferred = inferBareModelProvider(id);
  if (inferred) return `${inferred}/${id}${suffix}`;
  return `${id}${suffix}`;
}

/** Return the provider/family prefix of a model id (e.g. "openai", "anthropic"). */
export function modelFamily(raw: string): string {
  const canonical = normalizeModelId(raw);
  const base = splitModelVoterSuffix(canonical).base;
  const slash = base.indexOf("/");
  return slash > 0 ? base.slice(0, slash) : base;
}

const KNOWN_VOTER_SUFFIX_RE =
  /^@(?:(?:whip|pi|claude|codex|default)(?::(?:low|medium|high|default))?|(?:low|medium|high|default)|[a-z][a-z0-9._-]*:(?:low|medium|high|default))$/i;

/**
 * Split a trailing voter-disambiguation qualifier (`@harness`, `@reasoning`,
 * `@harness:reasoning`) from a model id using `lastIndexOf("@")` while keeping
 * version/date pins (e.g. `claude-sonnet-4@20250514`) intact in `base`.
 */
export function splitModelVoterSuffix(raw: string): {
  readonly base: string;
  readonly suffix: string;
} {
  const trimmed = raw.trim();
  const lastAt = trimmed.lastIndexOf("@");
  if (lastAt <= 0) return { base: trimmed, suffix: "" };
  const candidate = trimmed.slice(lastAt);
  const hasEarlierAt = trimmed.indexOf("@") < lastAt;
  if (
    KNOWN_VOTER_SUFFIX_RE.test(candidate) ||
    (hasEarlierAt && !/^@\d/.test(candidate))
  ) {
    return {
      base: trimmed.slice(0, lastAt),
      suffix: candidate,
    };
  }
  return { base: trimmed, suffix: "" };
}

/**
 * Format a raw model or voter id for human display in PR comments and tables.
 * Strips `@harness` suffixes, leading gateway prefixes before `:` (e.g.
 * `litellm:`, `inference:`), and vendor prefixes before `/` (e.g. `google/`,
 * `moonshotai/`). Never exposes raw gateway names.
 */
export function formatModelDisplay(model: string): string {
  const trimmed = model.trim();
  if (!trimmed) return "";
  let id = splitModelVoterSuffix(trimmed).base.trim();
  if (!id) return "";
  // Strip leading gateway/provider prefix before `:` (only when `:` precedes any `/`).
  const colonIdx = id.indexOf(":");
  const firstSlashIdx = id.indexOf("/");
  if (
    colonIdx > 0 &&
    (firstSlashIdx < 0 || colonIdx < firstSlashIdx) &&
    colonIdx < id.length - 1
  ) {
    id = id.slice(colonIdx + 1);
  }
  // Strip vendor/gateway path prefix before the final `/`.
  const lastSlashIdx = id.lastIndexOf("/");
  if (lastSlashIdx >= 0 && lastSlashIdx < id.length - 1) {
    id = id.slice(lastSlashIdx + 1);
  }
  return id.trim() || trimmed;
}

/**
 * Format a list of model or voter ids for display. Strips `@harness` suffixes
 * unless two distinct voter ids in the same list collapse to the same short
 * model name, and deduplicates exact duplicates while preserving order.
 */
export function formatModelList(models: readonly string[]): string[] {
  const parsed: Array<{
    readonly short: string;
    readonly shortKey: string;
    readonly suffix: string;
    readonly suffixKey: string;
  }> = [];
  const suffixesByShort = new Map<string, Set<string>>();
  for (const raw of models) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const short = formatModelDisplay(trimmed);
    if (!short) continue;
    const shortKey = short.toLowerCase();
    const { suffix } = splitModelVoterSuffix(trimmed);
    const suffixKey = suffix.toLowerCase();
    parsed.push({ short, shortKey, suffix, suffixKey });
    let set = suffixesByShort.get(shortKey);
    if (!set) {
      set = new Set<string>();
      suffixesByShort.set(shortKey, set);
    }
    set.add(suffixKey);
  }

  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of parsed) {
    const needsSuffix = (suffixesByShort.get(item.shortKey)?.size ?? 0) > 1;
    const display =
      needsSuffix && item.suffix ? `${item.short}${item.suffix}` : item.short;
    const dedupeKey = display.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push(display);
  }
  return out;
}

export type EnsemblePanelMember =
  | string
  | {
      readonly model: string;
      readonly harness?: string;
      readonly reasoning?: string;
    };

export type EnsembleLegFindings = {
  readonly model: string;
  readonly harness?: string;
  readonly reasoning?: string;
  readonly findings: readonly Finding[];
};

export type MergeEnsembleOptions = {
  /**
   * Full configured panel of legs or model ids (including legs that failed or
   * timed out). Deduplicated by voter identity so the quorum denominator
   * reflects distinct configured voters rather than surviving legs or
   * duplicate entries.
   */
  readonly panelModels?: readonly EnsemblePanelMember[];
  readonly enclosingSymbol?: (path: string, line: number) => string | undefined;
};

type NormalizedPanelMember = {
  readonly canonicalModel: string;
  readonly harness: string;
  readonly reasoning: string;
};

type ModelVariantSummary = {
  readonly harnesses: Set<string>;
  readonly reasonings: Set<string>;
};

function normalizePanelMember(
  member: EnsemblePanelMember,
): NormalizedPanelMember | undefined {
  const rawModel = typeof member === "string" ? member : member.model;
  const canonicalModel = normalizeModelId(rawModel);
  if (!canonicalModel) return undefined;
  const harness =
    typeof member === "string"
      ? ""
      : (member.harness?.trim().toLowerCase() ?? "");
  const reasoning =
    typeof member === "string"
      ? ""
      : (member.reasoning?.trim().toLowerCase() ?? "");
  return { canonicalModel, harness, reasoning };
}

function buildModelVariantMap(
  members: readonly NormalizedPanelMember[],
): Map<string, ModelVariantSummary> {
  const variants = new Map<string, ModelVariantSummary>();
  for (const m of members) {
    let entry = variants.get(m.canonicalModel);
    if (!entry) {
      entry = { harnesses: new Set(), reasonings: new Set() };
      variants.set(m.canonicalModel, entry);
    }
    entry.harnesses.add(m.harness);
    entry.reasonings.add(m.reasoning);
  }
  return variants;
}

function formatVoterId(
  member: NormalizedPanelMember,
  variants: ReadonlyMap<string, ModelVariantSummary>,
): string {
  const summary = variants.get(member.canonicalModel);
  const multiHarness = (summary?.harnesses.size ?? 0) > 1;
  const multiReasoning = (summary?.reasonings.size ?? 0) > 1;
  if (!multiHarness && !multiReasoning) {
    return member.canonicalModel;
  }
  const qualifiers: string[] = [];
  if (multiHarness) qualifiers.push(member.harness || "default");
  if (multiReasoning) qualifiers.push(member.reasoning || "default");
  return `${member.canonicalModel}@${qualifiers.join(":")}`;
}

/**
 * Resolve one voter identity string per panel entry. When every leg uses a
 * distinct canonical model (or only repeats identical `(model, harness,
 * reasoning)` tuples), the voter id is the plain canonical `provider/model`.
 * When multiple legs share a canonical model with different `harness` or
 * `reasoning`, the differing dimensions are appended (`@<harness>`,
 * `@<reasoning>`, or `@<harness>:<reasoning>`) so mixed-harness /
 * mixed-reasoning panels can reach quorum while exact duplicates still collapse
 * to one voter.
 */
export function resolveEnsembleVoterIds(
  members: readonly EnsemblePanelMember[],
): string[] {
  const normalized = members.map(normalizePanelMember);
  const variants = buildModelVariantMap(
    normalized.filter((m): m is NormalizedPanelMember => m !== undefined),
  );
  return normalized.map((m) => (m ? formatVoterId(m, variants) : ""));
}

/**
 * Find the first duplicate ensemble leg whose effective
 * `(canonicalModel, harness, reasoning)` tuple matches an earlier entry.
 * Returns `undefined` when every leg is a distinct voter.
 */
export function findDuplicateEnsembleLeg(
  entries: readonly EnsemblePanelMember[],
  defaults?: { readonly harness?: string; readonly reasoning?: string },
):
  | {
      readonly index: number;
      readonly firstIndex: number;
      readonly canonicalModel: string;
    }
  | undefined {
  const defaultHarness = defaults?.harness?.trim().toLowerCase() ?? "";
  const defaultReasoning = defaults?.reasoning?.trim().toLowerCase() ?? "";
  const seen = new Map<string, number>();
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry) continue;
    const norm = normalizePanelMember(entry);
    if (!norm) continue;
    const effHarness = norm.harness || defaultHarness;
    const effReasoning = norm.reasoning || defaultReasoning;
    const tupleKey = `${norm.canonicalModel}\0${effHarness}\0${effReasoning}`;
    const prev = seen.get(tupleKey);
    if (prev !== undefined) {
      return {
        index: i,
        firstIndex: prev,
        canonicalModel: norm.canonicalModel,
      };
    }
    seen.set(tupleKey, i);
  }
  return undefined;
}

export type EnsembleResult = {
  /** Findings a majority of models agreed on (high confidence). */
  readonly confirmed: readonly Finding[];
  /** Findings only a minority raised (lower confidence). */
  readonly uncertain: readonly Finding[];
};

/** Majority threshold for N models: 2-of-2, 2-of-3, 3-of-4, ... */
export function majority(n: number): number {
  return Math.floor(n / 2) + 1;
}

function isEnsembleLegFindingsArray(
  perModel: readonly (readonly Finding[])[] | readonly EnsembleLegFindings[],
): perModel is readonly EnsembleLegFindings[] {
  return perModel.length > 0 && !Array.isArray(perModel[0]);
}

function dedupeCanonicalModels(models: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of models) {
    const canonical = normalizeModelId(raw);
    if (!canonical || seen.has(canonical)) continue;
    seen.add(canonical);
    out.push(canonical);
  }
  return out;
}

function dedupeVoterIds(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * Merge the findings from several models into agreement clusters. Two findings
 * agree when they are on the same file within a small line window AND their
 * bodies, titles, or backticked code identifiers match (see {@link findingsAgree}).
 * Votes are deduplicated by voter identity (canonical `provider/model`,
 * disambiguated by differing `harness`/`reasoning` only when multiple legs
 * intentionally share a canonical model) so identical duplicate entries cannot
 * manufacture a majority while mixed-harness/mixed-reasoning panels can reach
 * consensus.
 *
 * The union is sorted by (path, line) and clustered in a single left-to-right
 * pass using a fixed anchor (the earliest member), preventing transitive
 * chaining across unrelated nearby issues.
 */
export function mergeEnsemble(
  perModel: readonly (readonly Finding[])[] | readonly EnsembleLegFindings[],
  threshold?: number,
  options?: MergeEnsembleOptions,
): EnsembleResult {
  const legs: readonly EnsembleLegFindings[] = isEnsembleLegFindingsArray(
    perModel,
  )
    ? perModel
    : perModel.map((findings, i) => {
        const entry = options?.panelModels?.[i];
        if (typeof entry === "string") {
          return { model: entry, findings };
        }
        if (entry) {
          return {
            model: entry.model,
            harness: entry.harness,
            reasoning: entry.reasoning,
            findings,
          };
        }
        return { model: `model-${i + 1}`, findings };
      });

  const panelInput: readonly EnsemblePanelMember[] = options?.panelModels ?? [];
  const allMembers: readonly EnsemblePanelMember[] = [
    ...panelInput,
    ...legs.map((l) => ({
      model: l.model,
      harness: l.harness,
      reasoning: l.reasoning,
    })),
  ];
  const allVoterIds = resolveEnsembleVoterIds(allMembers);
  const panelModels = dedupeVoterIds(allVoterIds);
  const legVoterIds = allVoterIds.slice(panelInput.length);
  const effectiveThreshold =
    threshold ?? majority(Math.max(2, panelModels.length));

  // Build variant map including any per-finding shard-fallback models so
  // sharded fallback provenance preserves the actual originating model while
  // keeping `panelModels` fixed at the configured panel denominator.
  const memberListWithFindings: NormalizedPanelMember[] = [];
  for (const m of allMembers) {
    const norm = normalizePanelMember(m);
    if (norm) memberListWithFindings.push(norm);
  }
  for (const leg of legs) {
    const legCanon = normalizeModelId(leg.model);
    for (const finding of leg.findings) {
      if (!finding.model) continue;
      const findingCanon = normalizeModelId(finding.model);
      if (!findingCanon || findingCanon === legCanon) continue;
      const norm = normalizePanelMember({
        model: finding.model,
        harness: leg.harness,
        reasoning: leg.reasoning,
      });
      if (norm) memberListWithFindings.push(norm);
    }
  }
  const findingVariants = buildModelVariantMap(memberListWithFindings);

  // Flatten into one stream tagged with resolved model voter id and originating
  // panel leg voter id, then sort by (path, line).
  type Member = {
    voterId: string;
    legVoterId: string;
    legIndex: number;
    finding: Finding;
  };
  const flat: Member[] = [];
  legs.forEach((leg, i) => {
    const legVoterId = legVoterIds[i];
    if (!legVoterId) return;
    const normLegMember = normalizePanelMember({
      model: leg.model,
      harness: leg.harness,
      reasoning: leg.reasoning,
    });
    const resolvedLegVoterId = normLegMember
      ? formatVoterId(normLegMember, findingVariants)
      : legVoterId;
    const legCanon = normalizeModelId(leg.model);
    for (const finding of leg.findings) {
      let voterId = resolvedLegVoterId;
      if (finding.model) {
        const findingCanon = normalizeModelId(finding.model);
        if (findingCanon && findingCanon !== legCanon) {
          const normFindingMember = normalizePanelMember({
            model: finding.model,
            harness: leg.harness,
            reasoning: leg.reasoning,
          });
          if (normFindingMember) {
            voterId = formatVoterId(normFindingMember, findingVariants);
          }
        }
      }
      flat.push({ voterId, legVoterId, legIndex: i, finding });
    }
  });
  flat.sort((a, b) =>
    a.finding.path < b.finding.path
      ? -1
      : a.finding.path > b.finding.path
        ? 1
        : a.finding.line - b.finding.line,
  );

  // Cluster in a single left-to-right pass against each cluster's fixed anchor.
  type Cluster = {
    anchor: Member;
    rep: Member;
    members: Member[];
    models: Set<string>;
    legs: Set<string>;
    legIndices: Set<number>;
    legVoterEdges: Map<number, Set<string>>;
  };
  const clusters: Cluster[] = [];
  const enclosingSymbol = options?.enclosingSymbol;
  const maxProximity = enclosingSymbol
    ? ENSEMBLE_SYMBOL_PROXIMITY
    : ENSEMBLE_EXTENDED_PROXIMITY;
  for (const member of flat) {
    let target: Cluster | undefined;
    for (let i = clusters.length - 1; i >= 0; i--) {
      const c = clusters[i];
      if (!c) break;
      if (c.anchor.finding.path !== member.finding.path) break;
      const lineDelta = member.finding.line - c.anchor.finding.line;
      // Anchors are sorted by line, so the first one beyond the maximum
      // clustering window marks the end of the scan.
      if (lineDelta > maxProximity) {
        break;
      }
      // Never merge two distinct findings from the same voter at the loose
      // cross-model similarity floor (0.1). Only collapse same-voter entries
      // when they are near-verbatim duplicates within the tight window.
      if (c.models.has(member.voterId)) {
        if (
          lineDelta <= ENSEMBLE_PROXIMITY &&
          isSameVoterDuplicate(c.anchor.finding, member.finding)
        ) {
          target = c;
          break;
        }
        continue;
      }
      if (
        findingsAgree(
          c.anchor.finding,
          member.finding,
          undefined,
          enclosingSymbol,
        )
      ) {
        target = c;
        break;
      }
    }
    if (target) {
      target.models.add(member.voterId);
      target.legs.add(member.legVoterId);
      target.legIndices.add(member.legIndex);
      let legVoters = target.legVoterEdges.get(member.legIndex);
      if (!legVoters) {
        legVoters = new Set();
        target.legVoterEdges.set(member.legIndex, legVoters);
      }
      legVoters.add(member.voterId);
      target.members.push(member);
      if (isStronger(member.finding, target.rep.finding)) target.rep = member;
    } else {
      clusters.push({
        anchor: member,
        rep: member,
        members: [member],
        models: new Set([member.voterId]),
        legs: new Set([member.legVoterId]),
        legIndices: new Set([member.legIndex]),
        legVoterEdges: new Map([[member.legIndex, new Set([member.voterId])]]),
      });
    }
  }

  const hasExplicitModels =
    isEnsembleLegFindingsArray(perModel) ||
    (options?.panelModels !== undefined && options.panelModels.length > 0);
  const confirmed: Finding[] = [];
  const uncertain: Finding[] = [];
  for (const c of clusters) {
    const chosen = selectClusterRepresentative(
      c.rep.finding,
      c.members.map((m) => m.finding),
    );
    const agreedModels = [
      ...panelModels.filter((m) => c.models.has(m)),
      ...[...c.models].filter((m) => !panelModels.includes(m)),
    ];
    const agreedLegs = [
      ...panelModels.filter((m) => c.legs.has(m)),
      ...[...c.legs].filter((m) => !panelModels.includes(m)),
    ];
    const includeAgreedLegs =
      agreedLegs.length !== agreedModels.length ||
      agreedLegs.some((leg, idx) => leg !== agreedModels[idx]);
    const independentVotes = maxBipartiteMatching(c.legVoterEdges);
    const consensus: FindingConsensus = {
      agreedModels,
      panelModels,
      agreement:
        panelModels.length > 0
          ? Math.min(1, independentVotes / panelModels.length)
          : 0,
      ...(includeAgreedLegs ? { agreedLegs } : {}),
    };
    const resolvedModel =
      chosen.model ??
      (hasExplicitModels
        ? c.rep.voterId ||
          (agreedModels.length === 1 ? agreedModels[0] : undefined)
        : undefined);
    const withConsensus: Finding = {
      ...chosen,
      consensus,
      ...(resolvedModel ? { model: resolvedModel } : {}),
    };
    (independentVotes >= effectiveThreshold ? confirmed : uncertain).push(
      withConsensus,
    );
  }
  return { confirmed, uncertain };
}

/**
 * Maximum cardinality bipartite matching over `(legIndex, voterId)` vote edges
 * via augmenting-path DFS. Ensures overlapping shard/batch fallback votes
 * across legs (e.g. leg 0 reporting X+Y while legs 1 and 2 both fall back to Z)
 * count only pairwise-independent `(leg, model)` votes.
 */
function maxBipartiteMatching(
  edges: ReadonlyMap<number, ReadonlySet<string>>,
): number {
  const matchedVoter = new Map<string, number>();
  const augment = (legIndex: number, visited: Set<string>): boolean => {
    const voters = edges.get(legIndex);
    if (!voters) return false;
    for (const voter of voters) {
      if (visited.has(voter)) continue;
      visited.add(voter);
      const owner = matchedVoter.get(voter);
      if (owner === undefined || augment(owner, visited)) {
        matchedVoter.set(voter, legIndex);
        return true;
      }
    }
    return false;
  };
  let matches = 0;
  for (const legIndex of edges.keys()) {
    if (augment(legIndex, new Set())) matches++;
  }
  return matches;
}

function selectClusterRepresentative(
  rep: Finding,
  members: readonly Finding[],
): Finding {
  let suggestion = rep.suggestion;
  let startLine = rep.startLine;
  if (suggestion === undefined) {
    // Adopt a validated suggestion from an agreeing member on the exact same
    // path and end line (and compatible startLine) so a longer prose body
    // without a suggestion does not drop another model's valid committable fix.
    let suggestionDonor: Finding | undefined;
    for (const m of members) {
      if (m.suggestion === undefined) continue;
      if (m.path !== rep.path || m.line !== rep.line) continue;
      if (rep.startLine !== undefined && m.startLine !== rep.startLine) {
        continue;
      }
      if (!suggestionDonor || isStronger(m, suggestionDonor)) {
        suggestionDonor = m;
      }
    }
    if (suggestionDonor) {
      suggestion = suggestionDonor.suggestion;
      if (suggestionDonor.startLine !== undefined) {
        startLine = suggestionDonor.startLine;
      }
    }
  }

  let proof = rep.proof;
  if (proof === undefined) {
    let proofDonor: Finding | undefined;
    for (const m of members) {
      if (m.proof === undefined) continue;
      if (!proofDonor || isStronger(m, proofDonor)) {
        proofDonor = m;
      }
    }
    if (proofDonor) {
      proof = proofDonor.proof;
    }
  }

  let verifiedBy = rep.verifiedBy;
  if (verifiedBy === undefined) {
    let verifiedDonor: Finding | undefined;
    for (const m of members) {
      if (m.verifiedBy === undefined) continue;
      if (!verifiedDonor || isStronger(m, verifiedDonor)) {
        verifiedDonor = m;
      }
    }
    if (verifiedDonor) {
      verifiedBy = verifiedDonor.verifiedBy;
    }
  }

  let model = rep.model;
  if (model === undefined) {
    let modelDonor: Finding | undefined;
    for (const m of members) {
      if (m.model === undefined) continue;
      if (!modelDonor || isStronger(m, modelDonor)) {
        modelDonor = m;
      }
    }
    if (modelDonor) {
      model = modelDonor.model;
    }
  }

  if (
    suggestion === rep.suggestion &&
    startLine === rep.startLine &&
    proof === rep.proof &&
    verifiedBy === rep.verifiedBy &&
    model === rep.model
  ) {
    return rep;
  }

  return {
    ...rep,
    ...(startLine !== undefined ? { startLine } : {}),
    ...(suggestion !== undefined ? { suggestion } : {}),
    ...(proof !== undefined ? { proof } : {}),
    ...(verifiedBy !== undefined ? { verifiedBy } : {}),
    ...(model !== undefined ? { model } : {}),
  };
}

function isStronger(a: Finding, b: Finding): boolean {
  if (SEV_RANK[a.severity] !== SEV_RANK[b.severity]) {
    return SEV_RANK[a.severity] > SEV_RANK[b.severity];
  }
  return a.body.length > b.body.length;
}

/**
 * A finding tagged with the reviewer (or single-model run) that produced it.
 * The reviewer name is carried through so the dedupe can hand the surviving
 * representative back to the right reviewer for posting.
 */
export type ReviewerFindings = {
  readonly reviewer: string;
  readonly findings: readonly Finding[];
};

/**
 * Result of cross-reviewer dedupe: one reviewer's surviving inline findings
 * (after near-duplicates raised by other reviewers were suppressed) plus the
 * number that were dropped as duplicates of a finding kept by another reviewer.
 */
export type DedupeResult = {
  readonly reviewer: string;
  readonly inline: readonly Finding[];
  readonly suppressed: number;
};

/**
 * Similarity gate for body comparison: character-trigram Jaccard.
 *
 * Calibration (see the bodySimilarity tests in packages/core/tests/diff.test.ts):
 * real cross-model agreements (same defect, rephrased) score well above this
 * floor or corroborate via shared content tokens, titles, or code identifiers,
 * while unrelated bugs on nearby lines sharing generic prose framing stay below
 * agreement thresholds.
 *
 * Trigram sets are cheap to build but pair comparisons are quadratic, so cache
 * them per body string with FIFO eviction across reviews.
 */
export const SIMILARITY_THRESHOLD = 0.25;
/** Trigram threshold dedicated to off-diff note deduplication (`dedupeNotes`). */
export const NOTE_SIMILARITY_THRESHOLD = 0.1;
/** Direct trigram threshold for merging without title/identifier corroboration. */
const BODY_AGREE_TRIGRAM_THRESHOLD = 0.28;
/** Content-token Jaccard threshold for merging paraphrased descriptions. */
const BODY_AGREE_TOKEN_THRESHOLD = 0.35;
/** Minimum trigram overlap required alongside content-token agreement. */
const BODY_TOKEN_TRIGRAM_FLOOR = 0.15;
/** Minimum content-token Jaccard required even when trigram overlap meets BODY_AGREE_TRIGRAM_THRESHOLD. */
const BODY_TRIGRAM_TOKEN_FLOOR = 0.25;
/** Minimum body trigram overlap required to corroborate a title match. */
const TITLE_MATCH_BODY_FLOOR = 0.1;

const MAX_TRIGRAM_CACHE_ENTRIES = 2_000;
const trigramCache = new Map<string, Set<string>>();

function trigrams(s: string): Set<string> {
  const cached = trigramCache.get(s);
  if (cached) return cached;
  const normalized = s.toLowerCase().replace(/\s+/g, " ").trim();
  const set = new Set<string>();
  for (let i = 0; i + 3 <= normalized.length; i++)
    set.add(normalized.slice(i, i + 3));
  if (trigramCache.size >= MAX_TRIGRAM_CACHE_ENTRIES) {
    const oldest = trigramCache.keys().next().value;
    if (oldest !== undefined) trigramCache.delete(oldest);
  }
  trigramCache.set(s, set);
  return set;
}

/**
 * Character-trigram Jaccard similarity between two strings, 0–1. Robust to word
 * order and punctuation for short review prose — the reason to use this over
 * token Jaccard: "SQL injection, unsanitized input" vs "user input not
 * parameterized, injection" still scores high.
 */
export function bodySimilarity(a: string, b: string): number {
  const A = trigrams(a);
  const B = trigrams(b);
  if (A.size === 0 && B.size === 0) return 1; // both empty → treat as equal
  if (A.size === 0 || B.size === 0) return 0; // one empty → nothing in common
  let inter = 0;
  for (const g of A) if (B.has(g)) inter++;
  return inter / (A.size + B.size - inter);
}

/** Bodies too short for trigram Jaccard to be meaningful. */
function isDegenerateBody(s: string): boolean {
  return trigrams(s).size < 3;
}

const CODE_IDENTIFIER_STOPWORDS = new Set([
  "null",
  "undefined",
  "true",
  "false",
  "const",
  "let",
  "var",
  "return",
  "async",
  "await",
  "error",
  "string",
  "number",
  "boolean",
  "void",
  "any",
  "unknown",
  "never",
  "object",
  "array",
  "promise",
  "function",
  "class",
  "type",
  "interface",
  "import",
  "export",
  "default",
  "this",
  "new",
  "try",
  "catch",
  "throw",
  "else",
  "for",
  "while",
  "switch",
  "case",
  "break",
  "continue",
  "from",
  "value",
  "data",
  "result",
  "item",
  "index",
  "key",
]);

const MIN_CODE_IDENTIFIER_LENGTH = 6;
const IDENTIFIER_SIMILARITY_FLOOR = 0.05;

const PROSE_STOPWORDS = new Set([
  "a",
  "an",
  "the",
  "and",
  "or",
  "but",
  "if",
  "in",
  "on",
  "at",
  "to",
  "for",
  "of",
  "with",
  "by",
  "from",
  "as",
  "into",
  "about",
  "after",
  "before",
  "during",
  "without",
  "under",
  "over",
  "between",
  "through",
  "out",
  "off",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "being",
  "has",
  "have",
  "had",
  "do",
  "does",
  "did",
  "can",
  "could",
  "will",
  "would",
  "should",
  "may",
  "might",
  "must",
  "this",
  "that",
  "these",
  "those",
  "it",
  "its",
  "they",
  "them",
  "their",
  "we",
  "our",
  "you",
  "your",
  "not",
  "no",
  "never",
  "when",
  "while",
  "where",
  "which",
  "who",
  "what",
  "how",
  "than",
  "then",
  "also",
  "only",
  "just",
  "very",
  "more",
  "most",
  "some",
  "any",
  "all",
  "each",
  "every",
  "error",
  "issue",
  "bug",
  "problem",
  "handler",
  "function",
  "method",
  "code",
  "line",
  "value",
  "data",
  "request",
  "response",
  "return",
  "returns",
  "returning",
  "cause",
  "causes",
  "causing",
  "calling",
  "call",
  "calls",
  "used",
  "using",
  "use",
]);

function stemContentToken(word: string): string {
  if (word.length > 6 && word.endsWith("ation")) return word.slice(0, -3);
  if (word.length > 5 && word.endsWith("ing")) return word.slice(0, -3);
  if (word.length > 5 && word.endsWith("tion")) return word.slice(0, -4);
  if (word.length > 4 && word.endsWith("ed")) return word.slice(0, -2);
  if (word.length > 4 && word.endsWith("es")) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) {
    return word.slice(0, -1);
  }
  return word;
}

function contentTokens(s: string): Set<string> {
  const out = new Set<string>();
  for (const raw of s.toLowerCase().split(/[^a-z0-9_]+/)) {
    if (raw.length < 3 || PROSE_STOPWORDS.has(raw)) continue;
    const stemmed = stemContentToken(raw);
    if (stemmed.length >= 2 && !PROSE_STOPWORDS.has(stemmed)) {
      out.add(stemmed);
    }
  }
  return out;
}

function tokenSimilarity(
  a: string,
  b: string,
): {
  readonly jaccard: number;
  readonly shared: number;
  readonly minSize: number;
} {
  const A = contentTokens(a);
  const B = contentTokens(b);
  const minSize = Math.min(A.size, B.size);
  if (minSize === 0) return { jaccard: 0, shared: 0, minSize: 0 };
  let shared = 0;
  for (const t of A) {
    if (B.has(t)) shared++;
  }
  return {
    jaccard: shared / (A.size + B.size - shared),
    shared,
    minSize,
  };
}

/**
 * True when two finding bodies strongly corroborate the same root cause via
 * either high trigram similarity backed by content-token overlap or high
 * content-token Jaccard backed by a trigram floor.
 */
function bodiesCorroborate(a: string, b: string, bodySim: number): boolean {
  const tok = tokenSimilarity(a, b);
  if (bodySim >= BODY_AGREE_TRIGRAM_THRESHOLD) {
    return (
      tok.minSize < 2 ||
      (tok.shared >= 2 && tok.jaccard >= BODY_TRIGRAM_TOKEN_FLOOR)
    );
  }
  if (tok.minSize === 1) {
    return (
      bodySim >= SIMILARITY_THRESHOLD && tok.shared === 1 && tok.jaccard >= 0.5
    );
  }
  return (
    bodySim >= BODY_TOKEN_TRIGRAM_FLOOR &&
    tok.shared >= 2 &&
    tok.jaccard >= BODY_AGREE_TOKEN_THRESHOLD
  );
}

function extractCodeIdentifiers(finding: Finding): Set<string> {
  const text = `${finding.title ?? ""} ${finding.body}`;
  const ids = new Set<string>();
  const backtickRe = /`([^`\r\n]{2,120})`/g;
  let match: RegExpExecArray | null;
  while ((match = backtickRe.exec(text)) !== null) {
    const span = match[1]?.trim();
    if (!span) continue;
    // Match dotted member expressions as a single identifier so one access like
    // `leg.harness` does not split into two separate tokens (`leg` + `harness`),
    // and require >= 6 chars to exclude short local/receiver names.
    const tokenRe = /[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*/g;
    let tok: RegExpExecArray | null;
    while ((tok = tokenRe.exec(span)) !== null) {
      const normalized = tok[0].toLowerCase().replace(/^this\./, "");
      if (
        normalized.length >= MIN_CODE_IDENTIFIER_LENGTH &&
        !CODE_IDENTIFIER_STOPWORDS.has(normalized)
      ) {
        ids.add(normalized);
      }
    }
  }
  return ids;
}

function sharedCodeIdentifierCount(a: Finding, b: Finding): number {
  const idsA = extractCodeIdentifiers(a);
  if (idsA.size < 2) return 0;
  const idsB = extractCodeIdentifiers(b);
  if (idsB.size < 2) return 0;
  let shared = 0;
  for (const id of idsA) {
    if (idsB.has(id)) {
      shared++;
      if (shared >= 2) return shared;
    }
  }
  return shared;
}

/**
 * Findings agree when they are on the same file within `proximity` lines
 * (default 5) and their bodies are textually similar. When using the default
 * window (`proximity >= 5`), findings up to `ENSEMBLE_EXTENDED_PROXIMITY` (12)
 * lines apart also agree when they share a strong title match ({@link titlesMatch})
 * or at least 2 distinctive backticked code identifiers (>= 6 chars, keeping
 * dotted member expressions intact) backed by minimal body overlap
 * (`bodySimilarity >= 0.05`).
 * Beyond that window, findings up to 80 lines apart in the same function need
 * stronger body similarity, or a title or identifier match with body overlap.
 * Degenerate (one-liner) bodies fall back to position-only agreement within 3 lines.
 */
export function findingsAgree(
  a: Finding,
  b: Finding,
  proximity = ENSEMBLE_PROXIMITY,
  enclosingSymbol?: MergeEnsembleOptions["enclosingSymbol"],
): boolean {
  if (a.path !== b.path) return false;
  const near = Math.abs(a.line - b.line);
  // Degenerate (one-liner) bodies carry too few trigrams for a meaningful
  // similarity score, so fall back to position-only agreement within 3 lines.
  if (isDegenerateBody(a.body) || isDegenerateBody(b.body)) {
    return near <= 3;
  }
  const maxWindow =
    proximity >= ENSEMBLE_PROXIMITY
      ? Math.max(proximity, ENSEMBLE_EXTENDED_PROXIMITY)
      : proximity;
  const symbol =
    near > proximity && near <= ENSEMBLE_SYMBOL_PROXIMITY
      ? enclosingSymbol?.(a.path, a.line)
      : undefined;
  const sameSymbol = !!symbol && symbol === enclosingSymbol?.(b.path, b.line);
  if (near > maxWindow && !sameSymbol) return false;
  const bodySim = bodySimilarity(a.body, b.body);
  if (near > maxWindow) {
    return (
      bodySim >= SIMILARITY_THRESHOLD &&
      (bodiesCorroborate(a.body, b.body, bodySim) ||
        titlesMatch(a, b, bodySim) ||
        sharedCodeIdentifierCount(a, b) >= 2)
    );
  }
  if (
    (near <= proximity || sameSymbol) &&
    bodiesCorroborate(a.body, b.body, bodySim)
  ) {
    return true;
  }
  if (titlesMatch(a, b, bodySim)) return true;
  if (
    bodySim >= IDENTIFIER_SIMILARITY_FLOOR &&
    sharedCodeIdentifierCount(a, b) >= 2
  ) {
    return true;
  }
  return false;
}

export const DEDUPE_PROXIMITY = 8;
export const DEDUPE_TIGHT_PROXIMITY = 3;
export const DEDUPE_BODY_SIMILARITY_THRESHOLD = 0.45;
export const DEDUPE_TITLE_SIMILARITY_THRESHOLD = 0.5;
const SPECIFIC_TITLE_MIN_WORDS = 4;

export function isStrictDuplicateFinding(
  a: Finding,
  b: Finding,
  maxLines = DEDUPE_TIGHT_PROXIMITY,
): boolean {
  if (a.path !== b.path) return false;
  if (Math.abs(a.line - b.line) > maxLines) return false;
  if (isDegenerateBody(a.body) || isDegenerateBody(b.body)) {
    return (
      Math.abs(a.line - b.line) <= 1 &&
      a.body.trim().toLowerCase() === b.body.trim().toLowerCase()
    );
  }
  return bodySimilarity(a.body, b.body) >= DEDUPE_BODY_SIMILARITY_THRESHOLD;
}

function isSameVoterDuplicate(a: Finding, b: Finding): boolean {
  return isStrictDuplicateFinding(a, b, ENSEMBLE_PROXIMITY);
}

const GENERIC_REVIEWERS = new Set(["code", "default"]);

function isSpecializedReviewer(reviewer: string): boolean {
  return !GENERIC_REVIEWERS.has(reviewer.trim().toLowerCase());
}

function titleWordCount(title: string): number {
  return title
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 2).length;
}

function titlesMatch(a: Finding, b: Finding, bodySim: number): boolean {
  const ta = a.title?.trim();
  const tb = b.title?.trim();
  if (!ta || !tb) return false;
  const exact = ta.toLowerCase() === tb.toLowerCase();
  const titleSim = exact
    ? 1
    : isDegenerateBody(ta) || isDegenerateBody(tb)
      ? 0
      : bodySimilarity(ta, tb);
  if (titleSim < DEDUPE_TITLE_SIMILARITY_THRESHOLD) {
    return false;
  }
  // Require body evidence for short/generic titles (e.g. "Missing validation")
  // so distinct defects sharing a generic heading stay separate.
  const specificTitles =
    titleWordCount(ta) >= SPECIFIC_TITLE_MIN_WORDS &&
    titleWordCount(tb) >= SPECIFIC_TITLE_MIN_WORDS;
  return (
    bodySim >= TITLE_MATCH_BODY_FLOOR || (specificTitles && titleSim >= 0.6)
  );
}

/**
 * Cross-reviewer duplicate matching: two findings on the same file match when
 * within `proximity` lines (default +-8) and either their bodies are strongly
 * similar (`>= 0.45`) or both carry matching titles backed by body overlap (or
 * highly specific multi-word titles). Within the tight +-3 line window, also
 * honors `findingsAgree` so closely anchored reworded copies continue to merge.
 */
export function findingsDedupeMatch(
  a: Finding,
  b: Finding,
  proximity = DEDUPE_PROXIMITY,
): boolean {
  if (a.path !== b.path) return false;
  const near = Math.abs(a.line - b.line);
  if (near > proximity) return false;
  const bodySim =
    !isDegenerateBody(a.body) && !isDegenerateBody(b.body)
      ? bodySimilarity(a.body, b.body)
      : 0;
  if (bodySim >= DEDUPE_BODY_SIMILARITY_THRESHOLD) {
    return true;
  }
  if (titlesMatch(a, b, bodySim)) return true;
  const tight = Math.min(DEDUPE_TIGHT_PROXIMITY, proximity);
  if (near <= tight && findingsAgree(a, b, tight)) return true;
  return false;
}

export function mergeConsensus(
  members: readonly Finding[],
): FindingConsensus | undefined {
  if (members.length === 0) return undefined;
  if (members.length === 1) {
    return members[0]?.consensus;
  }
  const hasExplicitConsensus = members.some((m) => m.consensus !== undefined);
  const withConsensus: FindingConsensus[] = [];
  for (const m of members) {
    if (m.consensus !== undefined) {
      withConsensus.push(m.consensus);
    } else if (m.model) {
      const canonical = normalizeModelId(m.model);
      if (canonical) {
        withConsensus.push({
          agreedModels: [canonical],
          panelModels: [canonical],
          agreement: 1,
        });
      }
    }
  }
  if (withConsensus.length === 0) return undefined;
  const panelModels = dedupeCanonicalModels(
    withConsensus.flatMap((c) => [...c.panelModels, ...c.agreedModels]),
  );
  const agreedSet = new Set(
    dedupeCanonicalModels(withConsensus.flatMap((c) => c.agreedModels)),
  );
  const agreedModels = [
    ...panelModels.filter((m) => agreedSet.has(m)),
    ...[...agreedSet].filter((m) => !panelModels.includes(m)),
  ];
  if (!hasExplicitConsensus && panelModels.length < 2) {
    return undefined;
  }
  const agreement =
    panelModels.length > 0 ? agreedModels.length / panelModels.length : 0;
  const anyVerifiedMinority = withConsensus.some(
    (c) => c.verifiedMinority === true,
  );
  const allVerifiedMinority = withConsensus.every(
    (c) => c.verifiedMinority === true,
  );
  const keepVerifiedMinority =
    (agreedModels.length < 2 && anyVerifiedMinority) ||
    (allVerifiedMinority &&
      agreedModels.length < majority(Math.max(2, panelModels.length)));
  const anyAgreedLegs = withConsensus.some(
    (c) => c.agreedLegs !== undefined && c.agreedLegs.length > 0,
  );
  const mergedAgreedLegs = anyAgreedLegs
    ? (() => {
        const legSet = new Set(
          dedupeCanonicalModels(
            withConsensus.flatMap((c) => c.agreedLegs ?? c.agreedModels),
          ),
        );
        return [
          ...panelModels.filter((m) => legSet.has(m)),
          ...[...legSet].filter((m) => !panelModels.includes(m)),
        ];
      })()
    : undefined;
  const includeAgreedLegs =
    mergedAgreedLegs !== undefined &&
    (mergedAgreedLegs.length !== agreedModels.length ||
      mergedAgreedLegs.some((leg, idx) => leg !== agreedModels[idx]));
  return {
    agreedModels,
    panelModels,
    agreement,
    ...(keepVerifiedMinority ? { verifiedMinority: true } : {}),
    ...(includeAgreedLegs ? { agreedLegs: mergedAgreedLegs } : {}),
  };
}

/**
 * Deduplicate the union of several reviewers' inline findings before they are
 * published, so the same reworded claim raised by two reviewers posts once.
 *
 * Two findings from different reviewers match when they are on the same file
 * within `proximity` lines (default +-8) and match by body similarity or title
 * similarity (see {@link findingsDedupeMatch}). The union is sorted by
 * (path, line) and clustered in a single left-to-right pass against each
 * cluster's fixed anchor (earliest member) to prevent transitive chaining.
 *
 * Each cluster collapses to a single representative: higher severity wins
 * (`blocker` > `warning` > `nit`); on equal severity, a specialized reviewer
 * (non-`"code"`, non-`"default"`) wins over a generic one, then longer body.
 */
export function dedupeFindings(
  perReviewer: readonly ReviewerFindings[],
  proximity = DEDUPE_PROXIMITY,
): DedupeResult[] {
  // Flatten into one stream tagged with reviewer, then sort by (path, line) so
  // findings on the same file are contiguous and in line order.
  type Member = { reviewer: string; finding: Finding };
  const isStrongerMember = (a: Member, b: Member): boolean => {
    if (SEV_RANK[a.finding.severity] !== SEV_RANK[b.finding.severity]) {
      return SEV_RANK[a.finding.severity] > SEV_RANK[b.finding.severity];
    }
    const aSpec = isSpecializedReviewer(a.reviewer);
    const bSpec = isSpecializedReviewer(b.reviewer);
    if (aSpec !== bSpec) {
      return aSpec;
    }
    return a.finding.body.length > b.finding.body.length;
  };
  const flat: Member[] = [];
  for (const { reviewer, findings } of perReviewer) {
    for (const finding of findings) flat.push({ reviewer, finding });
  }
  flat.sort((a, b) =>
    a.finding.path < b.finding.path
      ? -1
      : a.finding.path > b.finding.path
        ? 1
        : a.finding.line - b.finding.line,
  );

  // Cluster in a single left-to-right pass. Each cluster's anchor is its
  // first (earliest-line) member; a finding from another reviewer joins only
  // if it matches the anchor and that reviewer is not already in the cluster.
  type Cluster = { anchor: Member; rep: Member; members: Member[] };
  const clusters: Cluster[] = [];
  for (const member of flat) {
    let target: Cluster | undefined;
    for (let i = clusters.length - 1; i >= 0; i--) {
      const c = clusters[i];
      if (!c) break;
      if (c.anchor.finding.path !== member.finding.path) break;
      if (member.finding.line - c.anchor.finding.line > proximity) break;
      if (c.members.some((m) => m.reviewer === member.reviewer)) continue;
      if (findingsDedupeMatch(c.anchor.finding, member.finding, proximity)) {
        target = c;
        break;
      }
    }
    if (target) {
      target.members.push(member);
      if (isStrongerMember(member, target.rep)) target.rep = member;
    } else {
      clusters.push({ anchor: member, rep: member, members: [member] });
    }
  }

  // Each cluster has exactly one owner (the reviewer of its representative).
  // The owner posts the representative once; every other member is a duplicate
  // and gets suppressed + counted.
  const byReviewer = new Map<string, { inline: Finding[]; suppressed: number }>(
    perReviewer.map((r) => [r.reviewer, { inline: [], suppressed: 0 }]),
  );
  for (const c of clusters) {
    const ownerSlot = byReviewer.get(c.rep.reviewer);
    if (ownerSlot) {
      const memberFindings = c.members.map((m) => m.finding);
      const chosen = selectClusterRepresentative(c.rep.finding, memberFindings);
      const consensus = mergeConsensus(memberFindings);
      ownerSlot.inline.push(consensus ? { ...chosen, consensus } : chosen);
    }
    for (const m of c.members) {
      if (m.reviewer === c.rep.reviewer) continue;
      const slot = byReviewer.get(m.reviewer);
      if (!slot) continue; // reviewer with no findings still listed in result
      slot.suppressed++;
    }
  }
  return perReviewer.map((r) => {
    const slot = byReviewer.get(r.reviewer);
    // byReviewer is built from perReviewer keys, so every reviewer maps to its slot.
    if (!slot)
      throw new Error(`dedupeFindings: no slot for reviewer ${r.reviewer}`);
    return {
      reviewer: r.reviewer,
      inline: slot.inline,
      suppressed: slot.suppressed,
    };
  });
}

export type PublishedFindingRecord = {
  readonly reviewer: string;
  readonly finding: Finding;
  readonly commentId?: number;
  readonly url?: string;
  readonly fingerprint?: string;
  readonly fid?: string;
};

export type StreamingUpgradeAction = {
  readonly existing: PublishedFindingRecord;
  readonly upgraded: Finding;
  /** The candidate finding from the current reviewer that triggered this upgrade. */
  readonly sourceFinding?: Finding;
  readonly reviewer: string;
  readonly upgradedToBlocker: boolean;
};

export type StreamingDedupPlan = {
  readonly inline: Finding[];
  readonly upgrades: StreamingUpgradeAction[];
  readonly suppressed: number;
};

/**
 * Plan streaming cross-reviewer deduplication with in-place severity upgrade.
 *
 * Matches each candidate against findings already confirmed published by
 * earlier reviewers (by stable fingerprint when present, or by
 * {@link findingsDedupeMatch}). When a later reviewer raises a strictly higher
 * severity on an already-published finding whose root comment ID is known, it
 * schedules an in-place comment edit (and flags `upgradedToBlocker` when
 * raising to `blocker` so the caller also submits a `REQUEST_CHANGES` review)
 * instead of silently dropping the escalation or posting a duplicate thread.
 */
export function planStreamingDedup(
  candidate: readonly Finding[],
  candidateReviewer: string,
  published: readonly PublishedFindingRecord[],
  proximity = DEDUPE_PROXIMITY,
  candidateFingerprints?: ReadonlyMap<Finding, string>,
): StreamingDedupPlan {
  const byPath = new Map<string, PublishedFindingRecord[]>();
  for (const record of published) {
    const list = byPath.get(record.finding.path);
    if (list) list.push(record);
    else byPath.set(record.finding.path, [record]);
  }

  const inline: Finding[] = [];
  const upgradesByCommentId = new Map<number, StreamingUpgradeAction>();
  const effectiveByRecord = new Map<PublishedFindingRecord, Finding>();
  const reviewerByRecord = new Map<PublishedFindingRecord, string>();
  let suppressed = 0;

  for (const finding of candidate) {
    const peers = byPath.get(finding.path);
    const candidateFp = candidateFingerprints?.get(finding);
    const match = peers?.find((existing) => {
      const tracked =
        existing.commentId !== undefined
          ? (upgradesByCommentId.get(existing.commentId)?.upgraded ??
            effectiveByRecord.get(existing) ??
            existing.finding)
          : (effectiveByRecord.get(existing) ?? existing.finding);
      if (
        candidateFp !== undefined &&
        existing.fingerprint !== undefined &&
        candidateFp === existing.fingerprint
      ) {
        // A matching code fingerprint proves identical code context even across
        // line shifts beyond `proximity`, but two unrelated findings on the
        // same line share a code fingerprint. Require semantic match as well.
        return (
          findingsDedupeMatch(
            { ...existing.finding, line: finding.line },
            finding,
            0,
          ) ||
          (tracked !== existing.finding &&
            findingsDedupeMatch({ ...tracked, line: finding.line }, finding, 0))
        );
      }
      return (
        findingsDedupeMatch(existing.finding, finding, proximity) ||
        (tracked !== existing.finding &&
          findingsDedupeMatch(tracked, finding, proximity))
      );
    });
    if (!match) {
      inline.push(finding);
      continue;
    }
    if (match.commentId === undefined) {
      const currentFinding = effectiveByRecord.get(match) ?? match.finding;
      if (SEV_RANK[finding.severity] > SEV_RANK[currentFinding.severity]) {
        // Without a known commentId we cannot edit the lower-severity thread in
        // place; keep the higher-severity finding inline so escalation is not lost.
        effectiveByRecord.set(match, finding);
        inline.push(finding);
        continue;
      }
      suppressed++;
      continue;
    }
    suppressed++;
    if (match.commentId !== undefined) {
      const prevUpgrade = upgradesByCommentId.get(match.commentId);
      const currentFinding =
        prevUpgrade?.upgraded ?? effectiveByRecord.get(match) ?? match.finding;
      const currentReviewer =
        prevUpgrade?.reviewer ?? reviewerByRecord.get(match) ?? match.reviewer;
      const baseExisting = prevUpgrade?.existing ?? match;
      const mergedConsensus = mergeConsensus([currentFinding, finding]);

      if (SEV_RANK[finding.severity] > SEV_RANK[currentFinding.severity]) {
        const merged = selectClusterRepresentative(finding, [
          finding,
          currentFinding,
        ]);
        const upgraded: Finding =
          mergedConsensus !== undefined
            ? { ...merged, consensus: mergedConsensus }
            : merged;
        effectiveByRecord.set(match, upgraded);
        reviewerByRecord.set(match, candidateReviewer);
        upgradesByCommentId.set(match.commentId, {
          existing: baseExisting,
          upgraded,
          sourceFinding: finding,
          reviewer: candidateReviewer,
          upgradedToBlocker:
            (prevUpgrade?.upgradedToBlocker ?? false) ||
            (upgraded.severity === "blocker" &&
              baseExisting.finding.severity !== "blocker"),
        });
      } else {
        const merged = selectClusterRepresentative(currentFinding, [
          currentFinding,
          finding,
        ]);
        const baselineAgreed =
          currentFinding.consensus?.agreedModels.length ??
          (currentFinding.model && normalizeModelId(currentFinding.model)
            ? 1
            : 0);
        const baselinePanel =
          currentFinding.consensus?.panelModels.length ??
          (currentFinding.model && normalizeModelId(currentFinding.model)
            ? 1
            : 0);
        const consensusGrew =
          mergedConsensus !== undefined &&
          (mergedConsensus.agreedModels.length > baselineAgreed ||
            mergedConsensus.panelModels.length > baselinePanel);
        const gainedVerifier =
          currentFinding.verifiedBy === undefined &&
          merged.verifiedBy !== undefined;
        const gainedProof =
          currentFinding.proof === undefined && merged.proof !== undefined;
        const gainedSuggestion =
          currentFinding.suggestion === undefined &&
          merged.suggestion !== undefined;
        if (
          consensusGrew ||
          gainedVerifier ||
          gainedProof ||
          gainedSuggestion
        ) {
          const upgraded: Finding =
            mergedConsensus !== undefined
              ? { ...merged, consensus: mergedConsensus }
              : merged;
          effectiveByRecord.set(match, upgraded);
          reviewerByRecord.set(match, currentReviewer);
          upgradesByCommentId.set(match.commentId, {
            existing: baseExisting,
            upgraded,
            sourceFinding: prevUpgrade?.sourceFinding ?? finding,
            reviewer: currentReviewer,
            upgradedToBlocker: prevUpgrade?.upgradedToBlocker ?? false,
          });
        }
      }
    }
  }

  return { inline, upgrades: [...upgradesByCommentId.values()], suppressed };
}

/**
 * Suppress candidate findings that match any finding already published by an
 * earlier reviewer in streaming publication mode. Unlike {@link dedupeFindings},
 * ownership never migrates to a later higher-severity or specialized finding:
 * once a matching finding is already published on the PR, later duplicates are
 * dropped so no duplicate inline comment is posted.
 */
export function suppressPublishedDuplicates(
  candidate: readonly Finding[],
  published: readonly ReviewerFindings[],
  proximity = DEDUPE_PROXIMITY,
): { readonly inline: Finding[]; readonly suppressed: number } {
  const publishedByPath = new Map<string, Finding[]>();
  for (const entry of published) {
    for (const finding of entry.findings) {
      const list = publishedByPath.get(finding.path);
      if (list) list.push(finding);
      else publishedByPath.set(finding.path, [finding]);
    }
  }

  const inline: Finding[] = [];
  let suppressed = 0;
  for (const finding of candidate) {
    const peers = publishedByPath.get(finding.path);
    const isDuplicate =
      peers !== undefined &&
      peers.some((existing) =>
        findingsDedupeMatch(existing, finding, proximity),
      );
    if (isDuplicate) {
      suppressed++;
    } else {
      inline.push(finding);
    }
  }

  return { inline, suppressed };
}

/**
 * Union several models' off-diff notes, collapsing reworded copies of the
 * same note. Notes have no reliable line anchor (a `line` may be missing
 * entirely, or salvaged from a malformed finding), so agreement is decided
 * solely on path + body similarity — no line term.
 *
 * Deterministic: notes are grouped by path (paths emit in first-seen order,
 * notes within a path in leg order, and the ensemble leg order is fixed), so
 * first-model-wins. A note is kept only when its body differs from EVERY note
 * kept so far on the same path — a last-note-only comparison would let an
 * unrelated note sit between two reworded copies and hide the match, since
 * trigram similarity doesn't follow lexicographic order.
 */
export function dedupeNotes(noteLists: readonly (readonly Note[])[]): Note[] {
  const flat: Note[] = [];
  for (const list of noteLists) flat.push(...list);
  const byPath = new Map<string, Note[]>();
  for (const note of flat) {
    const kept = byPath.get(note.path) ?? [];
    const dup = kept.some(
      (k) => bodySimilarity(k.body, note.body) >= NOTE_SIMILARITY_THRESHOLD,
    );
    if (!dup) {
      kept.push(note);
      byPath.set(note.path, kept);
    }
  }
  const out: Note[] = [];
  const seen = new Set<string>();
  for (const note of flat) {
    if (seen.has(note.path)) continue;
    seen.add(note.path);
    out.push(...(byPath.get(note.path) ?? []));
  }
  return out;
}

export type EnsembleSummaryCandidate = {
  readonly voterId: string;
  readonly model: string;
  readonly summary: string;
  readonly findingCount: number;
  readonly concernCount: number;
};

/**
 * Pick the ensemble narrative summary that matches the final post-merge,
 * post-verification verdict. Prevents a clean first leg ("No defects found")
 * from contradicting promoted minority or non-first-leg findings, and prevents
 * a noisy first leg whose findings were dropped by ensemble merge from
 * contradicting a clean final verdict.
 */
export function selectEnsembleSummary(
  candidates: readonly EnsembleSummaryCandidate[],
  finalFindings: readonly Finding[],
  finalConcerns: readonly Concern[],
): string {
  const first = candidates[0];
  if (!first) return "";

  const hasActiveItems = finalFindings.length > 0 || finalConcerns.length > 0;
  if (!hasActiveItems) {
    if (first.findingCount === 0 && first.concernCount === 0) {
      return first.summary;
    }
    const clean = candidates.find(
      (c) =>
        c.findingCount === 0 &&
        c.concernCount === 0 &&
        c.summary.trim().length > 0,
    );
    return clean ? clean.summary : first.summary;
  }

  const normalizedCandidates = candidates.map((c) => ({
    candidate: c,
    normVoterId: normalizeModelId(c.voterId),
    normModel: normalizeModelId(c.model),
  }));
  const voterIdSet = new Set(normalizedCandidates.map((c) => c.normVoterId));

  const contributedCount = new Array<number>(candidates.length).fill(0);
  const bestSeverity = new Array<number>(candidates.length).fill(0);

  const attribute = (
    rawAuthors: readonly string[],
    severity: Severity,
  ): void => {
    const rank = SEV_RANK[severity] ?? 0;
    const matchedIndices = new Set<number>();
    for (const raw of rawAuthors) {
      const norm = normalizeModelId(raw);
      if (!norm) continue;
      let hit = false;
      for (let i = 0; i < normalizedCandidates.length; i++) {
        if (normalizedCandidates[i]?.normVoterId === norm) {
          matchedIndices.add(i);
          hit = true;
        }
      }
      if (
        !hit &&
        !splitModelVoterSuffix(norm).suffix &&
        !voterIdSet.has(norm)
      ) {
        for (let i = 0; i < normalizedCandidates.length; i++) {
          if (normalizedCandidates[i]?.normModel === norm) {
            matchedIndices.add(i);
          }
        }
      }
    }
    for (const idx of matchedIndices) {
      contributedCount[idx] = (contributedCount[idx] ?? 0) + 1;
      bestSeverity[idx] = Math.max(bestSeverity[idx] ?? 0, rank);
    }
  };

  for (const finding of finalFindings) {
    const authors =
      finding.consensus?.agreedLegs && finding.consensus.agreedLegs.length > 0
        ? finding.consensus.agreedLegs
        : finding.consensus?.agreedModels &&
            finding.consensus.agreedModels.length > 0
          ? finding.consensus.agreedModels
          : finding.model
            ? [finding.model]
            : [];
    attribute(authors, finding.severity);
  }
  for (const concern of finalConcerns) {
    if (concern.model) {
      attribute([concern.model], concern.severity);
    }
  }

  if ((contributedCount[0] ?? 0) > 0 && first.summary.trim().length > 0) {
    return first.summary;
  }

  let bestIdx = -1;
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    if (!c || (contributedCount[i] ?? 0) === 0 || c.summary.trim().length === 0)
      continue;
    if (bestIdx < 0) {
      bestIdx = i;
      continue;
    }
    const sevDiff = (bestSeverity[i] ?? 0) - (bestSeverity[bestIdx] ?? 0);
    if (sevDiff > 0) {
      bestIdx = i;
    } else if (
      sevDiff === 0 &&
      (contributedCount[i] ?? 0) > (contributedCount[bestIdx] ?? 0)
    ) {
      bestIdx = i;
    }
  }

  return bestIdx >= 0
    ? (candidates[bestIdx]?.summary ?? first.summary)
    : first.summary;
}

/**
 * Deduplicate findings emitted across multiple file shards of the SAME ensemble
 * leg so that leg contributes at most one vote per distinct issue when passed
 * to {@link mergeEnsemble}. Uses the same agreement and strength rules as
 * cross-model clustering while preserving original leg model attribution.
 */
export function dedupeSingleVoterFindings(
  findings: readonly Finding[],
  enclosingSymbol?: MergeEnsembleOptions["enclosingSymbol"],
): Finding[] {
  if (findings.length <= 1) return [...findings];
  const sorted = [...findings].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line,
  );
  const maxProximity = enclosingSymbol
    ? ENSEMBLE_SYMBOL_PROXIMITY
    : ENSEMBLE_EXTENDED_PROXIMITY;
  const clusters: { anchor: Finding; rep: Finding }[] = [];
  for (const finding of sorted) {
    let target: { anchor: Finding; rep: Finding } | undefined;
    for (let i = clusters.length - 1; i >= 0; i--) {
      const c = clusters[i];
      if (!c) break;
      if (c.anchor.path !== finding.path) break;
      const lineDelta = finding.line - c.anchor.line;
      if (lineDelta > maxProximity) break;
      if (findingsAgree(c.anchor, finding, undefined, enclosingSymbol)) {
        target = c;
        break;
      }
    }
    if (target) {
      if (isStronger(finding, target.rep)) {
        target.rep = finding;
      }
    } else {
      clusters.push({ anchor: finding, rep: finding });
    }
  }
  return clusters.map((c) => c.rep);
}

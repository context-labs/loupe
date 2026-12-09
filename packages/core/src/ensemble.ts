import type { Finding, Note, Severity } from "./types";

const SEV_RANK: Record<Severity, number> = { blocker: 3, warning: 2, nit: 1 };

export type EnsembleResult = {
  /** Findings a majority of models agreed on — high confidence. */
  readonly confirmed: readonly Finding[];
  /** Findings only a minority raised — surfaced as lower-confidence. */
  readonly uncertain: readonly Finding[];
};

/** Majority threshold for N models: 2-of-2, 2-of-3, 3-of-4, … */
export function majority(n: number): number {
  return Math.floor(n / 2) + 1;
}

/**
 * Merge the findings from several models into agreement clusters. Two findings
 * agree when they're on the same file within a small line window AND their
 * bodies are textually similar (see {@link findingsAgree}). A cluster
 * confirmed by at least `threshold` distinct models is
 * high-confidence; the rest are uncertain. The representative is the
 * highest-severity, most detailed finding in the cluster.
 *
 * The union is sorted by (path, line) and clustered in a single left-to-right
 * pass using a fixed anchor (the earliest member), the same approach as
 * {@link dedupeFindings}. This prevents transitive chaining: without it, a
 * model's vote on a nearby-but-distinct issue could inflate an unrelated
 * finding to "confirmed" by pooling votes through an intermediate finding.
 */
export function mergeEnsemble(
  perModel: readonly (readonly Finding[])[],
  threshold: number,
): EnsembleResult {
  // Flatten into one stream tagged with model index, then sort by (path, line).
  type Member = { model: number; finding: Finding };
  const flat: Member[] = [];
  perModel.forEach((findings, model) => {
    for (const finding of findings) flat.push({ model, finding });
  });
  flat.sort((a, b) =>
    a.finding.path < b.finding.path
      ? -1
      : a.finding.path > b.finding.path
        ? 1
        : a.finding.line - b.finding.line,
  );

  // Cluster in a single left-to-right pass. A finding joins a cluster when it
  // agrees with that cluster's anchor (earliest member), not with the previous
  // finding. Since agreement now has a textual term, a dissimilar finding on
  // the same lines can start a new cluster BETWEEN two agreeing findings — so
  // scan back over every earlier cluster still within the line window, not
  // just the last one. The scan stops as soon as a cluster's anchor is too far
  // away or on another path, so it stays bounded by the window.
  type Cluster = {
    anchor: Member;
    rep: Member;
    members: Member[];
    models: Set<number>;
  };
  const clusters: Cluster[] = [];
  for (const member of flat) {
    let target: Cluster | undefined;
    for (let i = clusters.length - 1; i >= 0; i--) {
      const c = clusters[i];
      if (!c) break;
      if (c.anchor.finding.path !== member.finding.path) break;
      // Anchors are sorted by line, so the first one more than a window away
      // marks the end of the scan — earlier anchors are farther still.
      if (member.finding.line - c.anchor.finding.line > 5) break;
      if (findingsAgree(c.anchor.finding, member.finding)) {
        target = c;
        break;
      }
    }
    if (target) {
      target.models.add(member.model);
      target.members.push(member);
      if (isStronger(member.finding, target.rep.finding)) target.rep = member;
    } else {
      clusters.push({
        anchor: member,
        rep: member,
        members: [member],
        models: new Set([member.model]),
      });
    }
  }

  const confirmed: Finding[] = [];
  const uncertain: Finding[] = [];
  for (const c of clusters) {
    const chosen = selectClusterRepresentative(
      c.rep.finding,
      c.members.map((m) => m.finding),
    );
    (c.models.size >= threshold ? confirmed : uncertain).push(chosen);
  }
  return { confirmed, uncertain };
}

function selectClusterRepresentative(
  rep: Finding,
  members: readonly Finding[],
): Finding {
  if (rep.suggestion !== undefined) return rep;
  // Adopt a validated suggestion from an agreeing member on the exact same
  // end line (and compatible startLine) so a longer prose body without a
  // suggestion does not drop another model's valid committable fix.
  let donor: Finding | undefined;
  for (const m of members) {
    if (m.suggestion === undefined) continue;
    if (m.line !== rep.line) continue;
    if (rep.startLine !== undefined && m.startLine !== rep.startLine) continue;
    if (!donor || isStronger(m, donor)) donor = m;
  }
  if (!donor) return rep;
  return {
    ...rep,
    ...(donor.startLine !== undefined ? { startLine: donor.startLine } : {}),
    suggestion: donor.suggestion,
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
 * real cross-model agreements (same defect, rephrased) score >= 0.09 even for
 * one-line bodies, while same-line findings describing *different* defects
 * score <= ~0.13 with the observed worst case at 0.133 — the classes are close,
 * so the threshold is deliberately inclusive (issue #40: a missed agreement
 * only demotes a finding to the uncertain section, and verify + the profile
 * severity filter still gate what gets posted; a false merge would post a
 * confirmed wrong comment, but position agreement below this threshold is
 * overwhelmingly unrelated same-line noise, which scores at the floor).
 *
 * Trigram sets are cheap to build but pair comparisons are quadratic, so cache
 * them per body string. The cache lives for the process; bodies are short and
 * bounded by the size of a review, so unbounded growth isn't a concern.
 */
export const SIMILARITY_THRESHOLD = 0.1;

const trigramCache = new Map<string, Set<string>>();

function trigrams(s: string): Set<string> {
  const cached = trigramCache.get(s);
  if (cached) return cached;
  const normalized = s.toLowerCase().replace(/\s+/g, " ").trim();
  const set = new Set<string>();
  for (let i = 0; i + 3 <= normalized.length; i++)
    set.add(normalized.slice(i, i + 3));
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

/**
 * Findings agree when they're on the same file within `proximity` lines of each
 * other (default 5, matching `mergeEnsemble`) AND their bodies are similar.
 * Position is the cheap pre-filter; only positional candidates pay the
 * trigram comparison. We deliberately err on the side of leaving things in: a
 * degenerate (one-liner) body falls back to position-only agreement within the
 * tight 3-line window, and the threshold is low because a missed agreement
 * costs a finding its confirmed status while a false merge costs one comment.
 */
export function findingsAgree(a: Finding, b: Finding, proximity = 5): boolean {
  if (a.path !== b.path) return false;
  const near = Math.abs(a.line - b.line);
  // Degenerate (one-liner) bodies carry too few trigrams for a meaningful
  // similarity score, so fall back to position-only agreement — but only
  // within the tight 3-line window, so a tiny body can't merge with something
  // anchored far away.
  if (isDegenerateBody(a.body) || isDegenerateBody(b.body)) {
    return near <= 3;
  }
  return (
    near <= proximity && bodySimilarity(a.body, b.body) >= SIMILARITY_THRESHOLD
  );
}

export const DEDUPE_PROXIMITY = 8;
export const DEDUPE_TIGHT_PROXIMITY = 3;
export const DEDUPE_BODY_SIMILARITY_THRESHOLD = 0.45;
export const DEDUPE_TITLE_SIMILARITY_THRESHOLD = 0.5;
const SPECIFIC_TITLE_MIN_WORDS = 4;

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
  if (titleSim < DEDUPE_TITLE_SIMILARITY_THRESHOLD) return false;
  // Require body evidence for short/generic titles (e.g. "Missing validation")
  // so distinct defects sharing a generic heading stay separate.
  const specificTitles =
    titleWordCount(ta) >= SPECIFIC_TITLE_MIN_WORDS &&
    titleWordCount(tb) >= SPECIFIC_TITLE_MIN_WORDS;
  return bodySim >= SIMILARITY_THRESHOLD || (specificTitles && titleSim >= 0.6);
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
  if (near <= tight) {
    return findingsAgree(a, b, tight);
  }
  return false;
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
      ownerSlot.inline.push(
        selectClusterRepresentative(
          c.rep.finding,
          c.members.map((m) => m.finding),
        ),
      );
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
  const upgrades: StreamingUpgradeAction[] = [];
  let suppressed = 0;

  for (const finding of candidate) {
    const peers = byPath.get(finding.path);
    const candidateFp = candidateFingerprints?.get(finding);
    const match = peers?.find(
      (existing) =>
        (candidateFp !== undefined &&
          existing.fingerprint !== undefined &&
          candidateFp === existing.fingerprint) ||
        findingsDedupeMatch(existing.finding, finding, proximity),
    );
    if (!match) {
      inline.push(finding);
      continue;
    }
    suppressed++;
    if (
      match.commentId !== undefined &&
      SEV_RANK[finding.severity] > SEV_RANK[match.finding.severity]
    ) {
      upgrades.push({
        existing: match,
        upgraded: finding,
        reviewer: candidateReviewer,
        upgradedToBlocker:
          finding.severity === "blocker" &&
          match.finding.severity !== "blocker",
      });
    }
  }

  return { inline, upgrades, suppressed };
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
      (k) => bodySimilarity(k.body, note.body) >= SIMILARITY_THRESHOLD,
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

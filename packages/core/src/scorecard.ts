import type { Octokit } from "@octokit/rest";

import type { Severity } from "./types";
import { sanitizeMermaidLabel } from "./diagram";
import { formatModelDisplay, normalizeModelId } from "./ensemble";
import { stripLoupeDrawers } from "./markdown-enrich";
import {
  DISMISSAL_SUPERSEDED_MARKER_RE,
  type DismissalMarker,
  VERIFIED_FIXED_LINE_RE,
  getSelfLogin,
  isAnyCombinedSummaryMarker,
  isBotLogin,
  isSameActor,
  parseAnyTrustedScopedSummary,
  parseFindingModelMarker,
  parseSummaryMarkerToken,
  parseSummaryRow,
  parseTrustedDismissalReply,
} from "./github";

export type FindingOutcomeKind = "fixed" | "dismissed" | "ignored" | "open";

export type HarvestPrState = "OPEN" | "MERGED" | "CLOSED";

export type HarvestReply = {
  readonly author: string;
  readonly body: string;
  readonly createdAt?: string;
  readonly isBot?: boolean;
  /**
   * True only when harvesting verified the reply was posted by Loupe's own
   * login. Lifecycle confirmations (`✅ Dismissed by @...`, `✅ Verified fixed`,
   * `loupe:dismissal-superseded`) are trusted from these replies alone.
   */
  readonly isLoupe?: boolean;
};

export type ParsedLoupeThreadMeta = {
  readonly reviewer: string;
  readonly sha: string;
  readonly severity: Severity;
  readonly title: string;
  readonly bodySnippet: string;
  readonly models?: readonly string[];
  readonly verifiedBy?: string;
};

export type ClassifyFindingOutcomeInput = {
  readonly prState: HarvestPrState;
  readonly isResolved: boolean;
  readonly isOutdated: boolean;
  readonly createdAt: string;
  readonly replies?: readonly HarvestReply[];
  readonly hasCommitAfterComment?: boolean;
  readonly fileModifiedAfterComment?: boolean;
  readonly commitTimestampsAfterComment?: readonly string[];
  readonly resolvedBy?: string | null;
  readonly resolvedByIsBot?: boolean;
};

export type HarvestedFinding = {
  readonly prNumber: number;
  readonly prUrl: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly reviewer: string;
  readonly sha: string;
  readonly severity: Severity;
  readonly path: string;
  readonly line: number | null;
  readonly title: string;
  readonly body: string;
  readonly bodySnippet: string;
  readonly url: string;
  readonly createdAt: string;
  readonly isResolved: boolean;
  readonly isOutdated: boolean;
  readonly resolvedBy?: string;
  readonly replies: readonly HarvestReply[];
  readonly humanReply: string | null;
  readonly outcome: FindingOutcomeKind;
  readonly models?: readonly string[];
  readonly verifiedBy?: string;
};

export type HarvestedPrSummary = {
  readonly number: number;
  readonly title: string;
  readonly body?: string;
  readonly url: string;
  readonly state: HarvestPrState;
  readonly createdAt: string;
  readonly mergedAt?: string;
  readonly closedAt?: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly files: readonly string[];
  readonly findings: readonly HarvestedFinding[];
  readonly totalLoupeFindings?: number;
  readonly reviewerFiltered?: boolean;
  readonly loupeReviewed?: boolean;
  readonly degradedReviewers?: readonly string[];
  readonly failedReviewers?: readonly string[];
};

export type ScorecardBucketMetrics = {
  readonly totalFindings: number;
  readonly fixed: number;
  readonly dismissed: number;
  readonly ignored: number;
  readonly open: number;
  readonly precision: number | null;
  readonly precisionDenominator: number;
  readonly actionRate: number | null;
  readonly actionRateDenominator: number;
};

export type ReviewerMetrics = ScorecardBucketMetrics & {
  readonly reviewer: string;
  readonly degradedRuns: number;
  readonly failedRuns: number;
};

export type SeverityMetrics = ScorecardBucketMetrics & {
  readonly severity: Severity;
};

export type DismissedPattern = {
  readonly pattern: string;
  readonly dismissedCount: number;
  readonly totalCount: number;
  readonly reviewers: readonly string[];
  readonly sampleTitles: readonly string[];
  readonly sampleRationales: readonly string[];
};

export type EscapedBugCandidate = {
  readonly originPr: number;
  readonly originTitle: string;
  readonly originUrl: string;
  readonly originMergedAt: string;
  readonly followUpPr: number;
  readonly followUpTitle: string;
  readonly followUpUrl: string;
  readonly followUpAt: string;
  readonly kind: "revert" | "fix";
  readonly daysAfterMerge: number;
  readonly overlappingFiles: readonly string[];
};

export type ScorecardReport = {
  readonly generatedAt: string;
  readonly repository?: string;
  readonly prsAnalyzed: number;
  readonly prsMerged: number;
  readonly prsOpen: number;
  readonly prsClosed: number;
  readonly prsReviewedByLoupe: number;
  readonly degradedRuns: number;
  readonly failedRuns: number;
  readonly overall: ScorecardBucketMetrics;
  readonly byReviewer: readonly ReviewerMetrics[];
  readonly bySeverity: readonly SeverityMetrics[];
  readonly byModel: Readonly<Record<string, ScorecardBucketMetrics>>;
  readonly dismissedPatterns: readonly DismissedPattern[];
  readonly escapedBugCandidates: readonly EscapedBugCandidate[];
  readonly dismissedWithRationale: readonly HarvestedFinding[];
};

export type ReplayDatasetEntry = {
  readonly pr: number;
  readonly url: string;
  readonly prTitle?: string;
  readonly prDescription?: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly reviewer: string;
  readonly severity: Severity;
  readonly path: string;
  readonly line: number | null;
  readonly title: string;
  readonly body: string;
  readonly outcome: FindingOutcomeKind;
  readonly humanReply: string | null;
};

export type HarvestOptions = {
  readonly owner: string;
  readonly repo: string;
  readonly limit?: number;
  readonly states?: readonly HarvestPrState[];
  readonly reviewerFilter?: string;
  readonly maxPages?: number;
};

const FINDING_MARKER_RE =
  /<!-- loupe:(?!summary:|review:|blocker-upgrade(?::|\s))([^\s]+) sha=([0-9a-f]{7,40}) -->\s*$/;

const FINDING_FID_MARKER_RE = /\n*\s*<!-- loupe:fid:[0-9a-f]+ -->\s*/gi;

const FINDING_MODEL_MARKER_RE =
  /\n*\s*<!--\s*loupe:model:[a-zA-Z0-9._:@/+,;=-]+\s*-->\s*/gi;

const DETAILS_BLOCK_RE = /<details(?:\s[^>]*)?>[\s\S]*?<\/details>/gi;

const ALERT_LINE_ONLY_RE =
  /^>\s*\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*$/i;

const ALERT_LINE_INLINE_RE =
  /^>\s*\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s+(.+)$/i;

const FIX_CONFIRM_RE =
  /\b(?:fixed|addressed|updated|applied|resolved)(?:\s+\S+){0,6}\s+(?:in|by|with)\b|\b(?:fixed|addressed|updated|applied|resolved)\b[^\n]{0,60}\/commits?\/[0-9a-f]{7,40}\b|\b(?:good catch|nice catch|done in)\b|\bfixed!/i;

const NEGATED_FIX_RE =
  /\b(?:not|no|never|isn'?t|wasn'?t|aren'?t|weren'?t|don'?t|doesn'?t|didn'?t|won'?t|haven'?t|hasn'?t|cannot|can'?t)\s+(?:actually\s+|really\s+|yet\s+)?(?:fixed|addressed|updated|applied|resolved|done)\b|\bnot\s+(?:a\s+)?(?:good|nice)\s+catch\b/i;

const PUSHBACK_RE =
  /\b(intentional|by design|exact parity|false positive|not needed|won'?t fix|expected behavior|verified against|not a bug|works as intended)\b/i;

/** Human `@loupe dismiss [reason]` chat command; inert until Loupe confirms it. */
const LOUPE_DISMISS_COMMAND_RE = /^\s*@loupe\s+dismiss\b/i;

/** Lifecycle text reserved for Loupe's own replies; never a human signal. */
const RESERVED_LIFECYCLE_RE =
  /Dismissed by @|✅\s*Verified fixed\b|<!--\s*loupe[:-]/i;

const REVERT_PR_RE = /^revert\b/i;
const FIX_PR_RE = /^fix(?:\(|!?:)/i;
const PROMOTE_PR_RE = /^promote\s+\S+\s+to\s+\S+/i;
const NOISY_OVERLAP_FILE_RE =
  /(?:^|\/)(?:bun\.lockb?|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|poetry\.lock|uv\.lock|go\.sum|Gemfile\.lock|composer\.lock|manifest\.json|openapi\.json|schema\.json|snapshot\.json|migrations-head\.txt)$|\.(?:lock|snap|generated\.[^./]+)$/i;

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const SEVERITY_ORDER: readonly Severity[] = ["blocker", "warning", "nit"];
const DEFAULT_HARVEST_LIMIT = 50;
const DEFAULT_MAX_PAGES = 20;
const PR_PAGE_SIZE = 25;
const MAX_THREAD_PAGES = 10;
const BODY_SNIPPET_MAX = 280;
const TITLE_MAX = 120;

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 3).trimEnd()}...`;
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function detectSeverity(header: string): Severity {
  if (header.includes("🔴")) return "blocker";
  if (header.includes("🟡")) return "warning";
  if (header.includes("🔵")) return "nit";
  if (/\b(blocker|critical|high|error)\b/i.test(header)) return "blocker";
  if (/\b(nit|minor|low|info|trivial|suggestion)\b/i.test(header)) return "nit";
  if (/\b(warning|major|medium|moderate)\b/i.test(header)) return "warning";
  return "warning";
}

function stripLegacyBadgeLine(line: string): {
  readonly isBadgeOnly: boolean;
  readonly remainder: string;
} {
  const match =
    /^(?:(?:🔴|🟡|🔵)\s*)?(?:\*\*(?:blocker|warning|nit|critical|high|error|major|medium|minor|low|info)\*\*|\[(?:blocker|warning|nit|critical|high|error|major|medium|minor|low|info)\])(?:\s*·\s*`[^`]+`)?(?:\s*·\s*\[[^\]]+\]\([^)]+\))?(?:\s*[:\-\u2013\u2014]\s*(.*))?$/i.exec(
      line.trim(),
    );
  if (!match) {
    return { isBadgeOnly: false, remainder: line.trim() };
  }
  const remainder = (match[1] ?? "").trim();
  return { isBadgeOnly: remainder.length === 0, remainder };
}

function stripAlertLines(lines: readonly string[]): string[] {
  const out: string[] = [];
  let inAlert = false;
  for (const line of lines) {
    if (ALERT_LINE_ONLY_RE.test(line)) {
      inAlert = true;
      continue;
    }
    const inlineAlert = ALERT_LINE_INLINE_RE.exec(line);
    if (inlineAlert?.[1]) {
      inAlert = true;
      out.push(inlineAlert[1].trim());
      continue;
    }
    if (inAlert && line.startsWith(">")) {
      const text = line.replace(/^>\s*/, "").trim();
      if (text) out.push(text);
      continue;
    }
    inAlert = false;
    out.push(line);
  }
  return out;
}

/**
 * Parse reviewer, commit SHA, severity, title, and normalized body snippet
 * from a Loupe inline review comment (v0.22.0, v0.19.4, and legacy formats).
 */
export function parseLoupeThreadMeta(
  body: string,
): ParsedLoupeThreadMeta | undefined {
  const markerMatch = FINDING_MARKER_RE.exec(body);
  const rawToken = markerMatch?.[1];
  const sha = markerMatch?.[2];
  if (!rawToken || !sha || markerMatch === null) return undefined;
  const parsedToken = parseSummaryMarkerToken(rawToken);
  const reviewer = parsedToken?.reviewer;
  if (!reviewer) return undefined;

  const modelMeta = parseFindingModelMarker(body);

  const withoutMarker = stripLoupeDrawers(
    body
      .slice(0, markerMatch.index)
      .replace(FINDING_FID_MARKER_RE, "\n")
      .replace(FINDING_MODEL_MARKER_RE, "\n"),
  )
    .replace(DETAILS_BLOCK_RE, "\n")
    .trim();
  const rawLines = withoutMarker
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const firstLine = rawLines[0] ?? "";
  const secondLine = rawLines[1] ?? "";
  const headerLines = `${firstLine}\n${secondLine}`;
  const severity = detectSeverity(headerLines);

  let title = "";
  let bodyLines: string[];

  const v19Heading = /^#{1,6}\s+(?:(?:🔴|🟡|🔵)\s*)?(.+)$/.exec(firstLine);
  if (v19Heading?.[1]) {
    title = collapseWhitespace(v19Heading[1]);
    let startIdx = 1;
    if (
      rawLines[startIdx] !== undefined &&
      /^<sub>.*<\/sub>$/i.test(rawLines[startIdx] ?? "")
    ) {
      startIdx++;
    }
    bodyLines = rawLines.slice(startIdx);
  } else {
    const legacy = stripLegacyBadgeLine(firstLine);
    if (legacy.isBadgeOnly) {
      let startIdx = 1;
      if (
        rawLines[startIdx] !== undefined &&
        /^<sub>.*<\/sub>$/i.test(rawLines[startIdx] ?? "")
      ) {
        startIdx++;
      }
      bodyLines = rawLines.slice(startIdx);
      title = collapseWhitespace(
        (bodyLines[0] ?? "").replace(/^#{1,6}\s+/, ""),
      );
    } else if (legacy.remainder !== firstLine) {
      title = collapseWhitespace(legacy.remainder);
      bodyLines = rawLines.slice(1);
    } else {
      title = collapseWhitespace(firstLine.replace(/^(?:🔴|🟡|🔵)\s*/, ""));
      bodyLines = rawLines.slice(1);
    }
  }

  const normalizedBody = collapseWhitespace(
    stripAlertLines(bodyLines)
      .join(" ")
      .replace(/<!--[^]*?-->/g, " "),
  );
  const finalTitle = truncate(
    title || normalizedBody || "(untitled)",
    TITLE_MAX,
  );
  const bodySnippet = truncate(normalizedBody || finalTitle, BODY_SNIPPET_MAX);

  return {
    reviewer,
    sha,
    severity,
    title: finalTitle,
    bodySnippet,
    ...(modelMeta?.models ? { models: modelMeta.models } : {}),
    ...(modelMeta?.verifiedBy ? { verifiedBy: modelMeta.verifiedBy } : {}),
  };
}

function isHumanReply(reply: HarvestReply): boolean {
  if (reply.isLoupe === true || reply.isBot === true) return false;
  return !isBotLogin(reply.author);
}

/**
 * Human text usable as pushback rationale. Reserved Loupe lifecycle text and
 * `@loupe dismiss` commands are excluded: only Loupe's own confirmation reply
 * can assert a dismissal, so neither can be forged or poisoned by a commenter.
 */
function isHumanPushback(text: string): boolean {
  return (
    !RESERVED_LIFECYCLE_RE.test(text) &&
    !LOUPE_DISMISS_COMMAND_RE.test(text) &&
    PUSHBACK_RE.test(text)
  );
}

type ThreadLifecycle = {
  readonly signal:
    | "fix"
    | "pushback"
    | "loupe-fixed"
    | "loupe-dismissed"
    | undefined;
  /** Dismissal rationale valid for the final lifecycle state, if any. */
  readonly rationale: string | null;
};

/**
 * Single chronological pass over a thread's replies yielding both the latest
 * lifecycle signal and the dismissal rationale that belongs to it.
 *
 * - Only replies with verified Loupe authorship (`isLoupe`) can assert
 *   `✅ Dismissed by @...`, `✅ Verified fixed in ...`, or
 *   `loupe:dismissal-superseded`. Other bots are ignored entirely.
 * - A confirmed dismissal holds until Loupe supersedes it or verifies a fix;
 *   human replies cannot override it.
 * - A supersession or verified fix clears every earlier rationale.
 * - A confirmed dismissal takes its rationale from the reason Loupe recorded,
 *   else from pushback written by the confirmed actor, never from others.
 */
function analyzeThreadLifecycle(
  replies: readonly HarvestReply[],
): ThreadLifecycle {
  let signal: ThreadLifecycle["signal"];
  let dismissal: DismissalMarker | undefined;
  let pushbacks: { readonly author: string; readonly text: string }[] = [];

  for (const reply of replies) {
    const text = reply.body.trim();
    if (!text) continue;
    if (reply.isLoupe === true) {
      const superseded = DISMISSAL_SUPERSEDED_MARKER_RE.test(text);
      if (superseded || VERIFIED_FIXED_LINE_RE.test(text)) {
        signal = superseded ? undefined : "loupe-fixed";
        dismissal = undefined;
        pushbacks = [];
        continue;
      }
      const confirmed = parseTrustedDismissalReply(text);
      if (confirmed) {
        signal = "loupe-dismissed";
        dismissal = confirmed;
      }
      continue;
    }
    if (!isHumanReply(reply)) continue;
    if (isHumanPushback(text)) {
      if (signal !== "loupe-fixed") {
        pushbacks.push({ author: reply.author, text });
        if (signal !== "loupe-dismissed") signal = "pushback";
      }
      continue;
    }
    if (
      signal !== "loupe-dismissed" &&
      signal !== "loupe-fixed" &&
      !RESERVED_LIFECYCLE_RE.test(text) &&
      FIX_CONFIRM_RE.test(text) &&
      !NEGATED_FIX_RE.test(text)
    ) {
      signal = "fix";
    }
  }

  const actor = dismissal?.actor.toLowerCase();
  const texts = (
    actor === undefined
      ? pushbacks
      : pushbacks.filter((p) => p.author.toLowerCase() === actor)
  ).map((p) => p.text);
  const rationale =
    dismissal?.reason?.trim() || (texts.length > 0 ? texts.join(" | ") : null);
  return { signal, rationale };
}

/**
 * Dismissal rationale for learned precedents, derived from the same lifecycle
 * pass as the outcome so unrelated chatter, superseded dismissals, and replies
 * from unverified authors are never promoted.
 */
function extractDismissalRationale(finding: HarvestedFinding): string | null {
  const { rationale } = analyzeThreadLifecycle(finding.replies);
  if (rationale !== null || finding.replies.some(isHumanReply)) {
    return rationale;
  }
  // Rows that only carry the flattened `humanReply` text.
  const fallback = finding.humanReply?.trim();
  return fallback && isHumanPushback(fallback) ? fallback : null;
}

/**
 * Deterministic outcome classification for a harvested Loupe review thread.
 */
export function classifyFindingOutcome(
  input: ClassifyFindingOutcomeInput,
): FindingOutcomeKind {
  const latestSignal = analyzeThreadLifecycle(input.replies ?? []).signal;

  // Loupe's own verified lifecycle confirmations are authoritative even when
  // Loupe resolved the thread itself or could not resolve it at all
  // (`viewerCanResolve=false`).
  if (latestSignal === "loupe-dismissed") return "dismissed";
  if (latestSignal === "loupe-fixed") return "fixed";

  // Explicit human pushback on a resolved thread overrides heuristic signals.
  if (input.isResolved && latestSignal === "pushback") {
    return "dismissed";
  }

  const hasCommitAfterComment =
    input.hasCommitAfterComment ??
    (input.commitTimestampsAfterComment !== undefined &&
      input.commitTimestampsAfterComment.length > 0);

  if (
    latestSignal === "fix" ||
    (input.isOutdated && hasCommitAfterComment) ||
    input.fileModifiedAfterComment === true
  ) {
    return "fixed";
  }

  const resolvedByBot =
    input.resolvedByIsBot === true ||
    (typeof input.resolvedBy === "string" && isBotLogin(input.resolvedBy));
  // Explicit null means GitHub omitted resolver attribution; do not count
  // unattributed or bot resolutions as human dismissals.
  const hasAttributableHumanResolver =
    !resolvedByBot && input.resolvedBy !== null;

  if (input.isResolved && hasAttributableHumanResolver) {
    return "dismissed";
  }

  if (input.prState === "OPEN") {
    return "open";
  }

  return "ignored";
}

/**
 * Identify merged PRs where Loupe posted 0 findings (or clean review) on files
 * that were subsequently touched within 7 days by a revert or fix PR.
 */
export function detectEscapedBugCandidates(
  prs: readonly HarvestedPrSummary[],
): EscapedBugCandidate[] {
  const candidates: EscapedBugCandidate[] = [];

  const followUps: Array<{
    readonly pr: HarvestedPrSummary;
    readonly kind: "revert" | "fix";
    readonly timestamp: string;
    readonly ms: number;
    readonly fileSet: ReadonlySet<string>;
  }> = [];

  for (const pr of prs) {
    if (pr.state !== "MERGED" || !pr.mergedAt) continue;
    let kind: "revert" | "fix" | undefined;
    if (REVERT_PR_RE.test(pr.title.trim())) {
      kind = "revert";
    } else if (FIX_PR_RE.test(pr.title.trim())) {
      kind = "fix";
    }
    if (!kind) continue;
    const timestamp = pr.mergedAt;
    const ms = Date.parse(timestamp);
    if (!Number.isFinite(ms)) continue;
    followUps.push({
      pr,
      kind,
      timestamp,
      ms,
      fileSet: new Set(pr.files),
    });
  }

  for (const origin of prs) {
    if (origin.state !== "MERGED") continue;
    if (!origin.mergedAt) continue;
    if (PROMOTE_PR_RE.test(origin.title.trim())) continue;
    if (origin.loupeReviewed === false) continue;
    if (origin.reviewerFiltered) continue;
    if ((origin.failedReviewers?.length ?? 0) > 0) continue;
    if ((origin.totalLoupeFindings ?? origin.findings.length) > 0) continue;
    if (origin.files.length === 0) continue;

    const originMs = Date.parse(origin.mergedAt);
    if (!Number.isFinite(originMs)) continue;

    for (const followUp of followUps) {
      if (followUp.pr.number === origin.number) continue;
      const deltaMs = followUp.ms - originMs;
      if (deltaMs <= 0 || deltaMs > SEVEN_DAYS_MS) continue;

      const overlappingFiles = Array.from(
        new Set(
          origin.files.filter(
            (file) =>
              followUp.fileSet.has(file) && !NOISY_OVERLAP_FILE_RE.test(file),
          ),
        ),
      ).sort((a, b) => a.localeCompare(b));

      if (overlappingFiles.length === 0) continue;

      const daysAfterMerge =
        Math.round((deltaMs / (24 * 60 * 60 * 1000)) * 10) / 10;
      candidates.push({
        originPr: origin.number,
        originTitle: origin.title,
        originUrl: origin.url,
        originMergedAt: origin.mergedAt,
        followUpPr: followUp.pr.number,
        followUpTitle: followUp.pr.title,
        followUpUrl: followUp.pr.url,
        followUpAt: followUp.timestamp,
        kind: followUp.kind,
        daysAfterMerge,
        overlappingFiles,
      });
    }
  }

  return candidates.sort(
    (a, b) =>
      Date.parse(b.originMergedAt) - Date.parse(a.originMergedAt) ||
      a.originPr - b.originPr ||
      a.followUpPr - b.followUpPr,
  );
}

/** Convert a repo file path to a directory glob pattern (`<dir>/**` or the exact root filename). */
export function pathToGlobPattern(filePath: string): string {
  const normalized = filePath.replace(/^\.?\//, "").trim();
  const slashIdx = normalized.lastIndexOf("/");
  if (slashIdx <= 0) return normalized || "*";
  return `${normalized.slice(0, slashIdx)}/**`;
}

type MutableCounts = {
  fixed: number;
  dismissed: number;
  ignored: number;
  open: number;
};

function emptyCounts(): MutableCounts {
  return { fixed: 0, dismissed: 0, ignored: 0, open: 0 };
}

function finalizeBucket(counts: MutableCounts): ScorecardBucketMetrics {
  const totalFindings =
    counts.fixed + counts.dismissed + counts.ignored + counts.open;
  const precisionDenominator = counts.fixed + counts.dismissed;
  const actionRateDenominator =
    counts.fixed + counts.dismissed + counts.ignored;
  return {
    totalFindings,
    fixed: counts.fixed,
    dismissed: counts.dismissed,
    ignored: counts.ignored,
    open: counts.open,
    precision:
      precisionDenominator > 0 ? counts.fixed / precisionDenominator : null,
    precisionDenominator,
    actionRate:
      actionRateDenominator > 0 ? counts.fixed / actionRateDenominator : null,
    actionRateDenominator,
  };
}

/**
 * Aggregate harvested PR summaries into a complete precision scorecard report.
 */
export function buildScorecard(
  prs: readonly HarvestedPrSummary[],
  options?: {
    readonly repository?: string;
    readonly generatedAt?: string;
  },
): ScorecardReport {
  const overallCounts = emptyCounts();
  const reviewerCounts = new Map<
    string,
    { counts: MutableCounts; degradedRuns: number; failedRuns: number }
  >();
  const severityCounts = new Map<Severity, MutableCounts>();
  for (const sev of SEVERITY_ORDER) {
    severityCounts.set(sev, emptyCounts());
  }
  const modelCounts = new Map<string, MutableCounts>();

  const patternMap = new Map<
    string,
    {
      dismissedCount: number;
      totalCount: number;
      reviewers: Set<string>;
      sampleTitles: string[];
      sampleRationales: string[];
    }
  >();

  let prsMerged = 0;
  let prsOpen = 0;
  let prsClosed = 0;
  let prsReviewedByLoupe = 0;
  let degradedRuns = 0;
  let failedRuns = 0;
  const dismissedWithRationale: HarvestedFinding[] = [];

  const getReviewerEntry = (name: string) => {
    let entry = reviewerCounts.get(name);
    if (!entry) {
      entry = { counts: emptyCounts(), degradedRuns: 0, failedRuns: 0 };
      reviewerCounts.set(name, entry);
    }
    return entry;
  };

  for (const pr of prs) {
    if (pr.state === "MERGED") prsMerged++;
    else if (pr.state === "OPEN") prsOpen++;
    else prsClosed++;

    const hasDegraded = (pr.degradedReviewers?.length ?? 0) > 0;
    const hasFailed = (pr.failedReviewers?.length ?? 0) > 0;
    if (
      pr.loupeReviewed === true ||
      pr.findings.length > 0 ||
      hasDegraded ||
      hasFailed
    ) {
      prsReviewedByLoupe++;
    }

    for (const reviewer of pr.degradedReviewers ?? []) {
      degradedRuns++;
      getReviewerEntry(reviewer).degradedRuns++;
    }
    for (const reviewer of pr.failedReviewers ?? []) {
      failedRuns++;
      getReviewerEntry(reviewer).failedRuns++;
    }

    for (const finding of pr.findings) {
      overallCounts[finding.outcome]++;
      getReviewerEntry(finding.reviewer).counts[finding.outcome]++;
      const sevBucket = severityCounts.get(finding.severity);
      if (sevBucket) sevBucket[finding.outcome]++;
      if (finding.models && finding.models.length > 0) {
        const seenModels = new Set<string>();
        for (const rawModel of finding.models) {
          const model = normalizeModelId(rawModel) || rawModel.trim();
          if (!model || seenModels.has(model)) continue;
          seenModels.add(model);
          let bucket = modelCounts.get(model);
          if (!bucket) {
            bucket = emptyCounts();
            modelCounts.set(model, bucket);
          }
          bucket[finding.outcome]++;
        }
      }

      const pattern = pathToGlobPattern(finding.path);
      let pat = patternMap.get(pattern);
      if (!pat) {
        pat = {
          dismissedCount: 0,
          totalCount: 0,
          reviewers: new Set<string>(),
          sampleTitles: [],
          sampleRationales: [],
        };
        patternMap.set(pattern, pat);
      }
      pat.totalCount++;

      if (finding.outcome === "dismissed") {
        pat.dismissedCount++;
        pat.reviewers.add(finding.reviewer);
        if (
          pat.sampleTitles.length < 3 &&
          !pat.sampleTitles.includes(finding.title)
        ) {
          pat.sampleTitles.push(finding.title);
        }
        const rationale = extractDismissalRationale(finding);
        if (rationale) {
          dismissedWithRationale.push(finding);
          if (
            pat.sampleRationales.length < 3 &&
            !pat.sampleRationales.includes(rationale)
          ) {
            pat.sampleRationales.push(rationale);
          }
        }
      }
    }
  }

  const byReviewer: ReviewerMetrics[] = Array.from(reviewerCounts.entries())
    .map(([reviewer, data]) => ({
      reviewer,
      ...finalizeBucket(data.counts),
      degradedRuns: data.degradedRuns,
      failedRuns: data.failedRuns,
    }))
    .sort(
      (a, b) =>
        b.totalFindings - a.totalFindings ||
        a.reviewer.localeCompare(b.reviewer),
    );

  const bySeverity: SeverityMetrics[] = SEVERITY_ORDER.map((severity) => ({
    severity,
    ...finalizeBucket(severityCounts.get(severity) ?? emptyCounts()),
  }));

  const sortedModelMetrics = Array.from(modelCounts.entries())
    .map(([model, counts]) => [model, finalizeBucket(counts)] as const)
    .sort(
      ([modelA, metricsA], [modelB, metricsB]) =>
        metricsB.totalFindings - metricsA.totalFindings ||
        modelA.localeCompare(modelB),
    );
  const byModel: Record<string, ScorecardBucketMetrics> = {};
  for (const [model, metrics] of sortedModelMetrics) {
    byModel[model] = metrics;
  }

  const dismissedPatterns: DismissedPattern[] = Array.from(patternMap.entries())
    .filter(([, data]) => data.dismissedCount > 0)
    .map(([pattern, data]) => ({
      pattern,
      dismissedCount: data.dismissedCount,
      totalCount: data.totalCount,
      reviewers: Array.from(data.reviewers).sort((a, b) => a.localeCompare(b)),
      sampleTitles: data.sampleTitles,
      sampleRationales: data.sampleRationales,
    }))
    .sort(
      (a, b) =>
        b.dismissedCount - a.dismissedCount ||
        b.dismissedCount / b.totalCount - a.dismissedCount / a.totalCount ||
        a.pattern.localeCompare(b.pattern),
    );

  const escapedBugCandidates = detectEscapedBugCandidates(prs);

  return {
    generatedAt: options?.generatedAt ?? new Date().toISOString(),
    ...(options?.repository ? { repository: options.repository } : {}),
    prsAnalyzed: prs.length,
    prsMerged,
    prsOpen,
    prsClosed,
    prsReviewedByLoupe,
    degradedRuns,
    failedRuns,
    overall: finalizeBucket(overallCounts),
    byReviewer,
    bySeverity,
    byModel,
    dismissedPatterns,
    escapedBugCandidates,
    dismissedWithRationale,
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

function renderReviewerChartDrawer(
  byReviewer: readonly ReviewerMetrics[],
): string | undefined {
  const active = byReviewer.filter((r) => r.totalFindings > 0);
  if (active.length === 0) return undefined;

  const resolved = active.filter((r) => r.precision !== null);
  const chartLines: string[] = ["xychart-beta"];

  if (resolved.length > 0) {
    const rows = resolved.slice(0, 10);
    const xLabels = rows
      .map((r) => `"${sanitizeMermaidLabel(r.reviewer, 24) || "reviewer"}"`)
      .join(", ");
    const values = rows
      .map((r) => Number(((r.precision ?? 0) * 100).toFixed(1)))
      .join(", ");
    chartLines.push('    title "Reviewer Precision (%)"');
    chartLines.push(`    x-axis [${xLabels}]`);
    chartLines.push('    y-axis "Precision (%)" 0 --> 100');
    chartLines.push(`    bar [${values}]`);
  } else {
    const rows = active.slice(0, 10);
    const xLabels = rows
      .map((r) => `"${sanitizeMermaidLabel(r.reviewer, 24) || "reviewer"}"`)
      .join(", ");
    const values = rows.map((r) => r.totalFindings).join(", ");
    const maxVal = Math.max(1, ...rows.map((r) => r.totalFindings));
    chartLines.push('    title "Findings by Reviewer"');
    chartLines.push(`    x-axis [${xLabels}]`);
    chartLines.push(`    y-axis "Findings" 0 --> ${maxVal}`);
    chartLines.push(`    bar [${values}]`);
  }

  return [
    "<details>",
    "<summary>Precision chart (Mermaid)</summary>",
    "",
    "```mermaid",
    ...chartLines,
    "```",
    "",
    "</details>",
  ].join("\n");
}

/**
 * Render a ScorecardReport into scannable Markdown tables with explicit denominators.
 */
export function renderScorecardMarkdown(report: ScorecardReport): string {
  const lines: string[] = [];
  const heading = report.repository
    ? `# Loupe Review Scorecard: ${report.repository}`
    : "# Loupe Review Scorecard";
  lines.push(heading);
  lines.push("");
  lines.push(
    `PRs analyzed: **${report.prsAnalyzed}** (${report.prsMerged} merged, ${report.prsOpen} open, ${report.prsClosed} closed) | Loupe-reviewed: **${report.prsReviewedByLoupe}** | Degraded runs: **${report.degradedRuns}** | Failed runs: **${report.failedRuns}**`,
  );
  lines.push("");

  lines.push("## Overall");
  lines.push("");
  lines.push(
    "| Total | Fixed | Dismissed | Ignored | Open | Precision (fixed / resolved) | Action Rate (fixed / non-open) |",
  );
  lines.push("| ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  lines.push(
    `| ${report.overall.totalFindings} | ${report.overall.fixed} | ${report.overall.dismissed} | ${report.overall.ignored} | ${report.overall.open} | ${formatRatio(report.overall.precision, report.overall.fixed, report.overall.precisionDenominator)} | ${formatRatio(report.overall.actionRate, report.overall.fixed, report.overall.actionRateDenominator)} |`,
  );
  lines.push("");

  lines.push("## By Reviewer");
  lines.push("");
  if (report.byReviewer.length === 0) {
    lines.push("No reviewer findings recorded.");
  } else {
    lines.push(
      "| Reviewer | Total | Fixed | Dismissed | Ignored | Open | Precision | Action Rate | Degraded | Failed |",
    );
    lines.push(
      "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    );
    for (const r of report.byReviewer) {
      lines.push(
        `| \`${escapeCell(r.reviewer)}\` | ${r.totalFindings} | ${r.fixed} | ${r.dismissed} | ${r.ignored} | ${r.open} | ${formatRatio(r.precision, r.fixed, r.precisionDenominator)} | ${formatRatio(r.actionRate, r.fixed, r.actionRateDenominator)} | ${r.degradedRuns} | ${r.failedRuns} |`,
      );
    }
    const reviewerChart = renderReviewerChartDrawer(report.byReviewer);
    if (reviewerChart) {
      lines.push("");
      lines.push(reviewerChart);
    }
  }
  lines.push("");

  lines.push("## By Severity");
  lines.push("");
  lines.push(
    "| Severity | Total | Fixed | Dismissed | Ignored | Open | Precision | Action Rate |",
  );
  lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const s of report.bySeverity) {
    lines.push(
      `| ${s.severity} | ${s.totalFindings} | ${s.fixed} | ${s.dismissed} | ${s.ignored} | ${s.open} | ${formatRatio(s.precision, s.fixed, s.precisionDenominator)} | ${formatRatio(s.actionRate, s.fixed, s.actionRateDenominator)} |`,
    );
  }
  lines.push("");

  const modelEntries = Object.entries(report.byModel);
  if (modelEntries.length > 0) {
    const shortDisplayCounts = new Map<string, number>();
    for (const [model] of modelEntries) {
      const shortName = formatModelDisplay(model).toLowerCase();
      shortDisplayCounts.set(
        shortName,
        (shortDisplayCounts.get(shortName) ?? 0) + 1,
      );
    }
    lines.push("### Precision by model");
    lines.push("");
    lines.push(
      "| Model | Total | Fixed | Dismissed | Ignored | Open | Precision | Action Rate |",
    );
    lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
    for (const [model, m] of modelEntries) {
      const shortName = formatModelDisplay(model);
      const displayModel =
        shortName && (shortDisplayCounts.get(shortName.toLowerCase()) ?? 0) <= 1
          ? shortName
          : model;
      lines.push(
        `| \`${escapeCell(displayModel)}\` | ${m.totalFindings} | ${m.fixed} | ${m.dismissed} | ${m.ignored} | ${m.open} | ${formatRatio(m.precision, m.fixed, m.precisionDenominator)} | ${formatRatio(m.actionRate, m.fixed, m.actionRateDenominator)} |`,
      );
    }
    lines.push("");
  }

  lines.push("## Top Dismissed Patterns");
  lines.push("");
  if (report.dismissedPatterns.length === 0) {
    lines.push("No dismissed finding patterns detected.");
  } else {
    lines.push("| Path Pattern | Dismissed | Reviewers | Sample Findings |");
    lines.push("| --- | ---: | --- | --- |");
    for (const p of report.dismissedPatterns.slice(0, 10)) {
      const rate = formatRatio(
        p.totalCount > 0 ? p.dismissedCount / p.totalCount : null,
        p.dismissedCount,
        p.totalCount,
      );
      const reviewers = p.reviewers
        .map((name) => `\`${escapeCell(name)}\``)
        .join(", ");
      const samples = p.sampleTitles
        .map((title) => escapeCell(truncate(title, 60)))
        .join("; ");
      lines.push(
        `| \`${escapeCell(p.pattern)}\` | ${rate} | ${reviewers} | ${samples} |`,
      );
    }
  }
  lines.push("");

  lines.push("## Escaped-Bug Candidates (7d window)");
  lines.push("");
  if (report.escapedBugCandidates.length === 0) {
    lines.push("No escaped-bug candidates detected in the harvested window.");
  } else {
    lines.push(
      "| Origin PR | Follow-up PR | Kind | Days | Overlapping Files |",
    );
    lines.push("| --- | --- | --- | ---: | --- |");
    for (const c of report.escapedBugCandidates) {
      const originCell = `[#${c.originPr}](${c.originUrl}) ${escapeCell(truncate(c.originTitle, 50))}`;
      const followUpCell = `[#${c.followUpPr}](${c.followUpUrl}) ${escapeCell(truncate(c.followUpTitle, 50))}`;
      const filesCell = c.overlappingFiles
        .slice(0, 5)
        .map((file) => `\`${escapeCell(file)}\``)
        .join(", ");
      const extraFiles =
        c.overlappingFiles.length > 5
          ? ` (+${c.overlappingFiles.length - 5} more)`
          : "";
      lines.push(
        `| ${originCell} | ${followUpCell} | ${c.kind} | ${c.daysAfterMerge.toFixed(1)} | ${filesCell}${extraFiles} |`,
      );
    }
  }
  lines.push("");

  return lines.join("\n");
}

/**
 * Distill dismissed findings that include human rationale into glob-scoped
 * Markdown sections (`## <dir>/**`) suitable for `.loupe/precedents.md`.
 */
export function renderPrecedentsMarkdown(report: ScorecardReport): string {
  const lines: string[] = [
    "# Review Precedents",
    "",
    "Auto-distilled from dismissed Loupe findings with human rationale.",
  ];

  const grouped = new Map<string, HarvestedFinding[]>();
  for (const finding of report.dismissedWithRationale) {
    const rationale = extractDismissalRationale(finding);
    if (!rationale) continue;
    const glob = pathToGlobPattern(finding.path);
    const list = grouped.get(glob);
    if (list) {
      list.push(finding);
    } else {
      grouped.set(glob, [finding]);
    }
  }

  if (grouped.size === 0) {
    lines.push("");
    lines.push("No dismissed findings with human rationale found.");
    lines.push("");
    return lines.join("\n");
  }

  const sortedGlobs = Array.from(grouped.entries()).sort(
    ([globA, listA], [globB, listB]) =>
      listB.length - listA.length || globA.localeCompare(globB),
  );

  for (const [glob, findings] of sortedGlobs) {
    lines.push("");
    lines.push(`## ${glob}`);
    lines.push("");
    const seen = new Set<string>();
    for (const f of findings) {
      const extracted = extractDismissalRationale(f);
      if (!extracted) continue;
      const rationale = truncate(collapseWhitespace(extracted), 300);
      const dedupeKey = `${f.path}\0${f.title.toLowerCase()}\0${rationale.toLowerCase()}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      const title = collapseWhitespace(f.title);
      lines.push(
        `- **${title}** (\`${f.path}\`, reviewer: \`${f.reviewer}\`, PR #${f.prNumber}): ${rationale}`,
      );
    }
  }

  lines.push("");
  return lines.join("\n");
}

/**
 * Emit one JSON line per labeled finding for replay benchmarking.
 * Excludes `"open"` findings by default because their outcome is not yet terminal.
 */
export function buildReplayDatasetJsonl(
  prs: readonly HarvestedPrSummary[],
  options?: { readonly includeOpen?: boolean },
): string {
  const includeOpen = options?.includeOpen ?? false;
  const rows: string[] = [];

  for (const pr of prs) {
    for (const finding of pr.findings) {
      if (!includeOpen && finding.outcome === "open") continue;
      const entry: ReplayDatasetEntry = {
        pr: finding.prNumber,
        url: finding.url || pr.url,
        ...(pr.title ? { prTitle: pr.title } : {}),
        ...(pr.body !== undefined ? { prDescription: pr.body } : {}),
        baseSha: finding.baseSha || pr.baseSha,
        headSha: finding.sha || finding.headSha || pr.headSha,
        reviewer: finding.reviewer,
        severity: finding.severity,
        path: finding.path,
        line: finding.line,
        title: finding.title,
        body: finding.body,
        outcome: finding.outcome,
        humanReply: finding.humanReply,
      };
      rows.push(JSON.stringify(entry));
    }
  }

  return rows.length > 0 ? `${rows.join("\n")}\n` : "";
}

// ---------------------------------------------------------------------------
// GitHub GraphQL harvesting (I/O)
// ---------------------------------------------------------------------------

type GraphqlActor = {
  readonly __typename?: string | null;
  readonly login?: string | null;
} | null;

type GraphqlThreadComment = {
  readonly body: string;
  readonly url?: string | null;
  readonly createdAt: string;
  readonly author: GraphqlActor;
  readonly replyTo: { readonly id: string } | null;
} | null;

type GraphqlReviewThread = {
  readonly id: string;
  readonly path: string;
  readonly line: number | null;
  readonly originalLine?: number | null;
  readonly isResolved: boolean;
  readonly isOutdated: boolean;
  readonly resolvedBy?: GraphqlActor;
  readonly comments: {
    readonly pageInfo?: {
      readonly hasNextPage: boolean;
      readonly endCursor: string | null;
    } | null;
    readonly nodes: ReadonlyArray<GraphqlThreadComment>;
  };
} | null;

type HarvestThreadCommentsPage = {
  readonly node: {
    readonly comments?: {
      readonly pageInfo: {
        readonly hasNextPage: boolean;
        readonly endCursor: string | null;
      };
      readonly nodes: ReadonlyArray<GraphqlThreadComment>;
    } | null;
  } | null;
};

type GraphqlPullRequestNode = {
  readonly number: number;
  readonly title: string;
  readonly body?: string | null;
  readonly url: string;
  readonly state: HarvestPrState;
  readonly createdAt: string;
  readonly mergedAt: string | null;
  readonly closedAt: string | null;
  readonly baseRefOid: string | null;
  readonly headRefOid: string | null;
  readonly files?: {
    readonly nodes?: ReadonlyArray<{ readonly path: string } | null> | null;
  } | null;
  readonly commits?: {
    readonly nodes?: ReadonlyArray<{
      readonly commit?: {
        readonly oid?: string | null;
        readonly committedDate?: string | null;
        readonly pushedDate?: string | null;
        readonly files?: readonly string[];
      } | null;
    } | null> | null;
  } | null;
  readonly comments?: {
    readonly nodes?: ReadonlyArray<{
      readonly body: string;
      readonly createdAt?: string | null;
      readonly author?: GraphqlActor;
    } | null> | null;
  } | null;
  readonly reviewThreads?: {
    readonly pageInfo?: {
      readonly hasNextPage: boolean;
      readonly endCursor: string | null;
    } | null;
    readonly nodes?: ReadonlyArray<GraphqlReviewThread> | null;
  } | null;
} | null;

type HarvestPrsPage = {
  readonly repository: {
    readonly pullRequests: {
      readonly pageInfo: {
        readonly hasNextPage: boolean;
        readonly endCursor: string | null;
      };
      readonly nodes: ReadonlyArray<GraphqlPullRequestNode>;
    };
  } | null;
};

type HarvestPrThreadsPage = {
  readonly repository: {
    readonly pullRequest: {
      readonly reviewThreads: {
        readonly pageInfo: {
          readonly hasNextPage: boolean;
          readonly endCursor: string | null;
        };
        readonly nodes: ReadonlyArray<GraphqlReviewThread>;
      };
    } | null;
  } | null;
};

const HARVEST_PRS_QUERY = `
query LoupeScorecardPrs(
  $owner: String!
  $repo: String!
  $first: Int!
  $after: String
  $states: [PullRequestState!]
) {
  repository(owner: $owner, name: $repo) {
    pullRequests(
      first: $first
      after: $after
      states: $states
      orderBy: { field: UPDATED_AT, direction: DESC }
    ) {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        number
        title
        body
        url
        state
        createdAt
        mergedAt
        closedAt
        baseRefOid
        headRefOid
        files(first: 100) {
          nodes {
            path
          }
        }
        commits(last: 100) {
          nodes {
            commit {
              oid
              committedDate
              pushedDate
            }
          }
        }
        comments(first: 100) {
          nodes {
            body
            createdAt
            author {
              __typename
              login
            }
          }
        }
        reviewThreads(first: 100) {
          pageInfo {
            hasNextPage
            endCursor
          }
          nodes {
            id
            path
            line
            originalLine
            isResolved
            isOutdated
            resolvedBy {
              __typename
              login
            }
            comments(first: 50) {
              pageInfo {
                hasNextPage
                endCursor
              }
              nodes {
                body
                url
                createdAt
                author {
                  __typename
                  login
                }
                replyTo {
                  id
                }
              }
            }
          }
        }
      }
    }
  }
}`;

const HARVEST_PR_THREADS_QUERY = `
query LoupeScorecardPrThreads(
  $owner: String!
  $repo: String!
  $number: Int!
  $after: String
) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $after) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          id
          path
          line
          originalLine
          isResolved
          isOutdated
          resolvedBy {
            __typename
            login
          }
          comments(first: 50) {
            pageInfo {
              hasNextPage
              endCursor
            }
            nodes {
              body
              url
              createdAt
              author {
                __typename
                login
              }
              replyTo {
                id
              }
            }
          }
        }
      }
    }
  }
}`;

const HARVEST_THREAD_COMMENTS_QUERY = `
query LoupeScorecardThreadComments(
  $threadId: ID!
  $after: String
) {
  node(id: $threadId) {
    ... on PullRequestReviewThread {
      comments(first: 50, after: $after) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          body
          url
          createdAt
          author {
            __typename
            login
          }
          replyTo {
            id
          }
        }
      }
    }
  }
}`;

const MAX_THREAD_COMMENT_PAGES = 5;

function actorIsBot(actor: GraphqlActor): boolean {
  if (!actor) return false;
  if (actor.__typename === "Bot") return true;
  return actor.login ? isBotLogin(actor.login) : false;
}

function isLoupeActor(
  actor: GraphqlActor | undefined,
  selfLogin: string | undefined,
): boolean {
  if (!actor?.login) return false;
  if (selfLogin) return isSameActor(actor.login, selfLogin);
  return actorIsBot(actor);
}

function parseIssueCommentsForStatus(
  comments: ReadonlyArray<{
    readonly body: string;
    readonly author?: GraphqlActor;
  }>,
  reviewerFilter?: string,
  selfLogin?: string,
): {
  readonly loupeReviewed: boolean;
  readonly degradedReviewers: string[];
  readonly failedReviewers: string[];
} {
  let loupeReviewed = false;
  const degraded = new Set<string>();
  const failed = new Set<string>();

  for (const comment of comments) {
    const body = comment.body;
    if (!body) continue;
    if (!isLoupeActor(comment.author, selfLogin)) continue;

    const isStaleSummary = body.includes("<!-- loupe:summary:stale -->");

    if (isAnyCombinedSummaryMarker(body)) {
      loupeReviewed = true;
      if (isStaleSummary) {
        continue;
      }
      const sectionRe =
        /<!-- loupe:section:([^\s]+):start -->\n([\s\S]*?)\n<!-- loupe:section:\1:end -->/g;
      let match: RegExpExecArray | null;
      while ((match = sectionRe.exec(body)) !== null) {
        const reviewer = match[1];
        const section = match[2];
        if (!reviewer || !section) continue;
        if (reviewerFilter && reviewer !== reviewerFilter) continue;
        const row = parseSummaryRow(section);
        const isFailed =
          row?.failed === true ||
          row?.verdict.includes("Failed") === true ||
          section.includes("⚠️ Reviewer failed:");
        const isDegraded =
          row?.degraded === true ||
          row?.verdict.includes("degraded") === true ||
          section.includes("⚠️ degraded");
        if (isFailed) failed.add(reviewer);
        if (isDegraded) degraded.add(reviewer);
      }
      continue;
    }

    let reviewer: string | undefined;
    const scopedBodyForParse = isStaleSummary
      ? body.replace(/\n\n> ℹ️ [^\n]*\n<!-- loupe:summary:stale -->\s*$/, "")
      : body;
    const trustedScoped = parseAnyTrustedScopedSummary(scopedBodyForParse);
    if (trustedScoped) {
      reviewer = trustedScoped.reviewer;
    } else {
      for (const match of body.matchAll(
        /<!-- loupe:summary:([^\s]+)(?: sha=[0-9a-f]{7,40})?(?: degraded=1 attemptedSha=[0-9a-f]{7,40})? -->/g,
      )) {
        const token = match[1];
        if (!token) continue;
        const parsed = parseSummaryMarkerToken(token);
        if (parsed) {
          reviewer = parsed.reviewer;
          break;
        }
      }
    }
    if (reviewer) {
      loupeReviewed = true;
      if (isStaleSummary) {
        continue;
      }
      if (reviewerFilter && reviewer !== reviewerFilter) continue;
      if (body.includes("⚠️ Reviewer failed:")) {
        failed.add(reviewer);
      }
      if (
        body.includes("⚠️ degraded") ||
        body.includes("headless fallback (agentic run failed)")
      ) {
        degraded.add(reviewer);
      }
    }
  }

  return {
    loupeReviewed,
    degradedReviewers: Array.from(degraded).sort((a, b) => a.localeCompare(b)),
    failedReviewers: Array.from(failed).sort((a, b) => a.localeCompare(b)),
  };
}

/**
 * Harvest recent pull requests and their Loupe review thread outcomes via GitHub GraphQL.
 */
export async function harvestPullRequestOutcomes(
  octokit: Octokit,
  opts: HarvestOptions,
): Promise<HarvestedPrSummary[]> {
  const limit = Math.max(1, Math.floor(opts.limit ?? DEFAULT_HARVEST_LIMIT));
  const maxPages = Math.max(1, Math.floor(opts.maxPages ?? DEFAULT_MAX_PAGES));
  const states: readonly HarvestPrState[] = opts.states ?? ["MERGED", "OPEN"];

  let selfLogin: string | undefined;
  if (typeof octokit.users?.getAuthenticated === "function") {
    selfLogin = await getSelfLogin(octokit);
  }

  const results: HarvestedPrSummary[] = [];
  let after: string | null = null;
  let pages = 0;

  while (results.length < limit && pages < maxPages) {
    const remaining = limit - results.length;
    const first = Math.min(PR_PAGE_SIZE, remaining);

    const page: HarvestPrsPage = await octokit.graphql(HARVEST_PRS_QUERY, {
      owner: opts.owner,
      repo: opts.repo,
      first,
      after,
      states,
    });

    const conn = page.repository?.pullRequests;
    if (!conn) break;

    for (const pr of conn.nodes) {
      if (!pr || results.length >= limit) continue;

      const files = (pr.files?.nodes ?? [])
        .map((node) => node?.path)
        .filter((path): path is string => typeof path === "string");

      const commits = (pr.commits?.nodes ?? [])
        .map((node) => node?.commit)
        .filter(
          (
            commit,
          ): commit is {
            readonly oid?: string | null;
            readonly committedDate?: string | null;
            readonly pushedDate?: string | null;
            readonly files?: readonly string[];
          } => commit !== null && commit !== undefined,
        );

      const issueComments = (pr.comments?.nodes ?? []).filter(
        (c): c is { readonly body: string; readonly author?: GraphqlActor } =>
          c !== null && c !== undefined && typeof c.body === "string",
      );

      const status = parseIssueCommentsForStatus(
        issueComments,
        opts.reviewerFilter,
        selfLogin,
      );

      const threads: GraphqlReviewThread[] = [
        ...(pr.reviewThreads?.nodes ?? []),
      ];

      let threadAfter = pr.reviewThreads?.pageInfo?.hasNextPage
        ? (pr.reviewThreads.pageInfo.endCursor ?? null)
        : null;
      let threadPages = 0;

      while (threadAfter && threadPages < MAX_THREAD_PAGES) {
        const threadPage: HarvestPrThreadsPage = await octokit.graphql(
          HARVEST_PR_THREADS_QUERY,
          {
            owner: opts.owner,
            repo: opts.repo,
            number: pr.number,
            after: threadAfter,
          },
        );
        const threadConn = threadPage.repository?.pullRequest?.reviewThreads;
        if (!threadConn) break;
        threads.push(...threadConn.nodes);
        threadAfter = threadConn.pageInfo.hasNextPage
          ? threadConn.pageInfo.endCursor
          : null;
        threadPages++;
      }

      const findings: HarvestedFinding[] = [];
      let totalLoupeFindings = 0;
      let sawAnyLoupeThread = false;
      const compareCache = new Map<string, ReadonlySet<string> | null>();

      const getModifiedFilesSince = async (
        baseSha: string,
        headSha: string,
      ): Promise<ReadonlySet<string> | null> => {
        if (
          !baseSha ||
          !headSha ||
          baseSha === headSha ||
          headSha.startsWith(baseSha) ||
          typeof octokit.repos?.compareCommits !== "function"
        ) {
          return null;
        }
        const key = `${baseSha}..${headSha}`;
        if (compareCache.has(key)) return compareCache.get(key) ?? null;
        try {
          const res = await octokit.repos.compareCommits({
            owner: opts.owner,
            repo: opts.repo,
            base: baseSha,
            head: headSha,
          });
          const changed = new Set(
            (res.data.files ?? [])
              .map((f) => f.filename)
              .filter((p): p is string => typeof p === "string"),
          );
          compareCache.set(key, changed);
          return changed;
        } catch {
          compareCache.set(key, null);
          return null;
        }
      };

      for (const thread of threads) {
        if (!thread) continue;
        const root = thread.comments.nodes[0];
        if (!root || root.replyTo) continue;
        if (!isLoupeActor(root.author, selfLogin)) continue;

        const meta = parseLoupeThreadMeta(root.body);
        if (!meta) continue;
        sawAnyLoupeThread = true;
        totalLoupeFindings++;

        if (opts.reviewerFilter && meta.reviewer !== opts.reviewerFilter) {
          continue;
        }

        const rootCreatedMs = Date.parse(root.createdAt);
        let hasCommitAfterComment = false;
        let fileModifiedAfterComment = false;

        if (Number.isFinite(rootCreatedMs)) {
          for (const commit of commits) {
            const ts = commit.pushedDate ?? commit.committedDate;
            if (!ts) continue;
            const commitMs = Date.parse(ts);
            if (!Number.isFinite(commitMs) || commitMs <= rootCreatedMs) {
              continue;
            }
            hasCommitAfterComment = true;
            if (commit.files?.includes(thread.path)) {
              fileModifiedAfterComment = true;
            }
          }
        }

        if (
          !fileModifiedAfterComment &&
          !thread.isOutdated &&
          hasCommitAfterComment &&
          pr.headRefOid
        ) {
          const changedSince = await getModifiedFilesSince(
            meta.sha,
            pr.headRefOid,
          );
          if (changedSince?.has(thread.path)) {
            fileModifiedAfterComment = true;
          }
        }

        const allThreadComments: GraphqlThreadComment[] = [
          ...thread.comments.nodes,
        ];
        let commentAfter = thread.comments.pageInfo?.hasNextPage
          ? (thread.comments.pageInfo.endCursor ?? null)
          : null;
        let commentPages = 0;
        while (commentAfter && commentPages < MAX_THREAD_COMMENT_PAGES) {
          const commentPage: HarvestThreadCommentsPage = await octokit.graphql(
            HARVEST_THREAD_COMMENTS_QUERY,
            {
              threadId: thread.id,
              after: commentAfter,
            },
          );
          const commentConn = commentPage.node?.comments;
          if (!commentConn) break;
          allThreadComments.push(...commentConn.nodes);
          commentAfter = commentConn.pageInfo.hasNextPage
            ? commentConn.pageInfo.endCursor
            : null;
          commentPages++;
        }

        const rootAuthorLogin = root.author?.login ?? undefined;
        const replies: HarvestReply[] = [];
        for (const comment of allThreadComments.slice(1)) {
          if (!comment) continue;
          const author = comment.author?.login ?? "unknown";
          const sameAsBotRoot =
            rootAuthorLogin !== undefined &&
            actorIsBot(root.author) &&
            author.toLowerCase() === rootAuthorLogin.toLowerCase();
          // Verified Loupe authorship: the authenticated login when known,
          // else the bot login that authored this thread's Loupe root. Any
          // other bot is never trusted for lifecycle confirmations.
          const isLoupe = selfLogin
            ? isSameActor(comment.author?.login, selfLogin)
            : sameAsBotRoot;
          const isBot = actorIsBot(comment.author) || sameAsBotRoot;
          const cleanText = collapseWhitespace(comment.body);
          if (!cleanText) continue;
          replies.push({
            author,
            body: cleanText,
            createdAt: comment.createdAt,
            isBot,
            ...(isLoupe ? { isLoupe: true } : {}),
          });
        }

        const humanReplies = replies.filter(isHumanReply);
        const humanReply =
          humanReplies.length > 0
            ? humanReplies.map((r) => r.body).join(" | ")
            : null;

        const outcome = classifyFindingOutcome({
          prState: pr.state,
          isResolved: thread.isResolved,
          isOutdated: thread.isOutdated,
          createdAt: root.createdAt,
          replies,
          hasCommitAfterComment,
          fileModifiedAfterComment,
          resolvedBy: thread.resolvedBy?.login ?? null,
          resolvedByIsBot: actorIsBot(thread.resolvedBy ?? null),
        });

        const cleanedBody = root.body
          .replace(FINDING_MARKER_RE, "")
          .replace(FINDING_FID_MARKER_RE, "\n")
          .replace(FINDING_MODEL_MARKER_RE, "\n")
          .trim();

        findings.push({
          prNumber: pr.number,
          prUrl: pr.url,
          baseSha: pr.baseRefOid ?? "",
          headSha: pr.headRefOid ?? "",
          reviewer: meta.reviewer,
          sha: meta.sha,
          severity: meta.severity,
          path: thread.path,
          line: thread.line ?? thread.originalLine ?? null,
          title: meta.title,
          body: cleanedBody,
          bodySnippet: meta.bodySnippet,
          url: root.url ?? pr.url,
          createdAt: root.createdAt,
          isResolved: thread.isResolved,
          isOutdated: thread.isOutdated,
          ...(thread.resolvedBy?.login
            ? { resolvedBy: thread.resolvedBy.login }
            : {}),
          replies,
          humanReply,
          outcome,
          ...(meta.models ? { models: meta.models } : {}),
          ...(meta.verifiedBy ? { verifiedBy: meta.verifiedBy } : {}),
        });
      }

      results.push({
        number: pr.number,
        title: pr.title,
        ...(pr.body !== undefined && pr.body !== null ? { body: pr.body } : {}),
        url: pr.url,
        state: pr.state,
        createdAt: pr.createdAt,
        ...(pr.mergedAt ? { mergedAt: pr.mergedAt } : {}),
        ...(pr.closedAt ? { closedAt: pr.closedAt } : {}),
        baseSha: pr.baseRefOid ?? "",
        headSha: pr.headRefOid ?? "",
        files,
        findings,
        totalLoupeFindings,
        ...(opts.reviewerFilter ? { reviewerFiltered: true } : {}),
        loupeReviewed: status.loupeReviewed || sawAnyLoupeThread,
        degradedReviewers: status.degradedReviewers,
        failedReviewers: status.failedReviewers,
      });
    }

    pages++;
    after = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
    if (!after) break;
  }

  return results;
}

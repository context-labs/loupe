import {
  pathToGlobPattern,
  type HarvestedFinding,
  type HarvestedPrSummary,
} from "./scorecard";
import type { Severity } from "./types";

export type GraduationTargetTool = "oxlint" | "semgrep" | "ci-check";

export type BugClassSignature = {
  readonly signature: string;
  readonly label: string;
  readonly matchedRule: boolean;
  readonly scopeGlob: string;
};

export type RuleGraduationOptions = {
  readonly minOccurrences?: number;
  readonly minDistinctPrs?: number;
  readonly maxSamples?: number;
};

export type RuleGraduationSample = {
  readonly prNumber: number;
  readonly prUrl: string;
  readonly findingUrl: string;
  readonly path: string;
  readonly line: number | null;
  readonly severity: Severity;
  readonly title: string;
};

export type RuleGraduationCandidate = {
  readonly signature: string;
  readonly label: string;
  readonly reviewer: string;
  readonly scopeGlob: string;
  readonly occurrences: number;
  readonly distinctPrs: number;
  readonly severities: Readonly<Record<Severity, number>>;
  readonly targetTool: GraduationTargetTool;
  readonly rationale: string;
  readonly sampleTitles: readonly string[];
  readonly prUrls: readonly string[];
  readonly samples: readonly RuleGraduationSample[];
};

const DEFAULT_MIN_OCCURRENCES = 3;
const DEFAULT_MIN_DISTINCT_PRS = 2;
const DEFAULT_MAX_SAMPLES = 5;

const JS_TS_EXT_RE = /\.(?:[cm]?[jt]sx?)$/i;
const DOC_SQL_CONFIG_EXT_RE =
  /(?:^|\/)(?:Dockerfile|Makefile|Justfile|Taskfile\.ya?ml|CODEOWNERS)$|\.(?:md|mdx|sql|json|jsonc|ya?ml|toml|ini|cfg|tla|env|sh|bash|tf|hcl|xml|prisma)$/i;

const KEYWORD_STOPWORDS = new Set([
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
  "not",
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
  "after",
  "before",
  "between",
  "during",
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
  "use",
  "used",
  "using",
  "ensure",
  "consider",
  "avoid",
  "instead",
  "may",
  "can",
  "will",
  "without",
  "missing",
  "check",
  "issue",
  "bug",
  "fix",
  "code",
  "line",
  "file",
  "function",
  "method",
  "value",
  "return",
  "returns",
  "returned",
  "call",
  "called",
  "calling",
]);

type BugClassRule = {
  readonly signature: string;
  readonly label: string;
  readonly test: (text: string, path: string) => boolean;
  readonly rationale: string;
};

const BUG_CLASS_RULES: readonly BugClassRule[] = [
  {
    signature: "path-traversal",
    label: "Path traversal / uncontained filesystem path",
    test: (text) =>
      /\b(?:path\s+traversal|directory\s+traversal|symlink\s+escape|escapes?\s+(?:the\s+)?(?:workspace|root|workdir)|resolveWithin|unsanitized\s+path|arbitrary\s+file\s+(?:read|write))\b|\.\.\/.+traversal/i.test(
        text,
      ),
    rationale:
      "Enforce path containment helper usage (e.g. resolveWithin) on all user- or repo-supplied file paths via static pattern rule.",
  },
  {
    signature: "sql-migration-lock",
    label: "Unsafe SQL migration / table lock",
    test: (text, path) =>
      /\b(?:access\s+exclusive|lock\s+table|without\s+concurrently|missing\s+concurrently|create\s+(?:unique\s+)?index(?!\s+concurrently)|table\s+rewrite|blocking\s+migration|migration\s+lock|drop\s+column.*downtime|not\s+null.*table\s+lock)\b/i.test(
        text,
      ) ||
      (/\.sql$/i.test(path) &&
        /\b(?:lock|concurrently|rewrite|destructive|downtime)\b/i.test(text)),
    rationale:
      "Validate SQL migration files in CI (squawk or migration lint) to reject blocking DDL and non-concurrent index creation in milliseconds.",
  },
  {
    signature: "zdr-retention-leak",
    label: "ZDR / prompt retention or PII logging leak",
    test: (text) =>
      /\b(?:zdr|zero\s+data\s+retention|retention\s+leak|(?:log|logs|logging|persist|store|storing|record|write)[^\n]{0,40}\b(?:prompt|prompts|completion|completions|request\s+body|pii|customer\s+payload)s?)\b/i.test(
        text,
      ),
    rationale:
      "Block logging or persisting prompt/completion payloads and enforce ZDR guard checks statically with a targeted Semgrep rule.",
  },
  {
    signature: "admin-surface-leak",
    label: "Admin / staff surface exposed publicly",
    test: (text) =>
      /\b(?:admin\s+surface|super[-_ ]?admin|staff[- ]?only|inf\s+admin|internal\s+(?:endpoint|route|id|channel|workflow)[^\n]{0,40}public|admin[^\n]{0,40}(?:openapi|public\s+docs|marketing))\b/i.test(
        text,
      ),
    rationale:
      "Prevent internal, staff, and super-admin routes or identifiers from appearing on public docs, OpenAPI specs, or unguarded routers.",
  },
  {
    signature: "missing-authz",
    label: "Missing authentication or authorization check",
    test: (text) =>
      /\b(?:missing\s+auth(?:n|z|entication|orization)?|unauthenticated|unauthorized|authorization\s+check|authz|rbac|idor|cross[- ]?tenant|tenant\s+isolation|ownership\s+check|permission\s+check|access\s+control|bypass(?:es|ing)?\s+auth|without\s+(?:checking\s+)?(?:auth|permission|ownership|role))\b/i.test(
        text,
      ),
    rationale:
      "Require explicit authz/tenant-scoping middleware or policy calls on every route handler via a Semgrep taint/pattern rule.",
  },
  {
    signature: "error-swallow",
    label: "Swallowed error / empty catch",
    test: (text) =>
      /\b(?:swallow(?:s|ed|ing)?\s+(?:the\s+)?(?:error|exception|rejection)|empty\s+catch|silent(?:ly)?\s+(?:catch|ignore|drop|swallow)|unhandled\s+(?:promise\s+)?rejection|ignored\s+error|suppress(?:es|ed|ing)?\s+(?:the\s+)?error)\b|\.catch\(\s*\(\)\s*=>\s*(?:undefined|null|\{\s*\})\s*\)/i.test(
        text,
      ),
    rationale:
      "Ban empty catch blocks and silent `.catch(() => undefined)` handlers via deterministic lint rule.",
  },
  {
    signature: "missing-timeout",
    label: "Missing timeout / AbortSignal on I/O",
    test: (text) =>
      /\b(?:missing\s+timeout|no\s+timeout|without\s+(?:a\s+)?timeout|abort\s*signal|abortcontroller|hang\s+indefinitely|unbounded\s+wait|request\s+timeout|fetch\s+timeout|socket\s+timeout)\b/i.test(
        text,
      ),
    rationale:
      "Require explicit timeout / AbortSignal options on outbound HTTP, RPC, and subprocess calls via lint rule.",
  },
  {
    signature: "unbounded-concurrency",
    label: "Unbounded concurrency / serial await loop",
    test: (text) =>
      /\b(?:unbounded\s+concurrency|unbounded\s+promise\.all|promise\.all[^\n]{0,30}unbounded|limitConcurrency|serial\s+(?:for\s+)?await|await\s+inside\s+(?:a\s+)?(?:for\s+)?loop|sequential\s+loop|concurrency\s+limit|n\+1\s+(?:query|queries|requests?))\b/i.test(
        text,
      ),
    rationale:
      "Flag raw `Promise.all(items.map(...))` without bounded concurrency and `await` inside loops via deterministic lint rule.",
  },
  {
    signature: "null-deref",
    label: "Null / undefined dereference",
    test: (text) =>
      /\b(?:null\s+deref(?:erence)?|null\s+pointer|possibly\s+(?:null|undefined)|may\s+be\s+(?:null|undefined)|cannot\s+read\s+propert|non-null\s+assertion|unchecked\s+(?:index|access)|missing\s+null\s+check|null\s+check|optional\s+chaining|undefined\s+deref(?:erence)?)\b/i.test(
        text,
      ),
    rationale:
      "Enforce strict null checks (`noUncheckedIndexedAccess`, `no-non-null-assertion`) at lint/typecheck time.",
  },
  {
    signature: "doc-drift",
    label: "Documentation / schema / API drift",
    test: (text, path) =>
      /\b(?:doc\s+drift|docs?\s+out\s+of\s+sync|stale\s+doc|outdated\s+doc|readme[^\n]{0,30}drift|openapi[^\n]{0,30}drift|spec\s+mismatch|documented[^\n]{0,30}differs|broken\s+(?:doc\s+)?link|doc(?:umentation)?\s+mismatch)\b/i.test(
        text,
      ) ||
      (/\.(?:md|mdx)$/i.test(path) &&
        /\b(?:stale|outdated|mismatch|drift|wrong\s+flag|renamed|removed)\b/i.test(
          text,
        )),
    rationale:
      "Add a deterministic CI check that verifies docs, CLI flags, or OpenAPI artifacts stay in sync with source code.",
  },
];

const SECURITY_SIGNATURES = new Set([
  "missing-authz",
  "path-traversal",
  "zdr-retention-leak",
  "admin-surface-leak",
]);

const CI_CHECK_SIGNATURES = new Set(["sql-migration-lock", "doc-drift"]);

function normalizePath(rawPath: string): string {
  return rawPath
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/|\/)+/, "");
}

function extractTopKeywords(title: string, body: string, limit = 3): string[] {
  const counts = new Map<string, number>();

  const addText = (text: string, weight: number): void => {
    const expanded = text.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
    const tokens = expanded.match(/[a-z][a-z0-9]{2,}/g) ?? [];
    for (const token of tokens) {
      if (KEYWORD_STOPWORDS.has(token)) continue;
      counts.set(token, (counts.get(token) ?? 0) + weight);
    }
  };

  addText(title, 3);
  addText(body, 1);

  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([token]) => token)
    .sort((a, b) => a.localeCompare(b));
}

/**
 * Deterministically classify a harvested finding into a canonical bug-class
 * signature paired with its directory scope glob (`pathToGlobPattern`).
 */
export function extractBugClassSignature(
  finding: HarvestedFinding,
): BugClassSignature {
  const scopeGlob = pathToGlobPattern(finding.path);
  const text = `${finding.title}\n${finding.bodySnippet || finding.body}`;

  for (const rule of BUG_CLASS_RULES) {
    if (rule.test(text, finding.path)) {
      return {
        signature: rule.signature,
        label: rule.label,
        matchedRule: true,
        scopeGlob,
      };
    }
  }

  const keywords = extractTopKeywords(
    finding.title,
    finding.bodySnippet || finding.body,
    3,
  );
  const reviewerSlug =
    finding.reviewer
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "default";
  const keywordPart = keywords.length > 0 ? keywords.join("-") : "general";
  const signature = `${reviewerSlug}:${keywordPart}`;
  const label =
    keywords.length > 0
      ? `Recurring ${finding.reviewer} pattern (${keywords.join(", ")})`
      : `Recurring ${finding.reviewer} pattern`;

  return {
    signature,
    label,
    matchedRule: false,
    scopeGlob,
  };
}

function commonGlobPattern(paths: readonly string[]): string {
  const normalized = paths.map(normalizePath).filter(Boolean);
  if (normalized.length === 0) return "**";

  const first = normalized[0] ?? "";
  if (normalized.every((p) => p === first) && !first.includes("/")) {
    return first;
  }

  const dirLists = normalized.map((p) => {
    const slashIdx = p.lastIndexOf("/");
    return slashIdx > 0 ? p.slice(0, slashIdx).split("/") : [];
  });

  let prefix = dirLists[0] ?? [];
  for (let i = 1; i < dirLists.length; i++) {
    const current = dirLists[i] ?? [];
    let shared = 0;
    const maxLen = Math.min(prefix.length, current.length);
    while (shared < maxLen && prefix[shared] === current[shared]) {
      shared++;
    }
    prefix = prefix.slice(0, shared);
    if (prefix.length === 0) break;
  }

  return prefix.length > 0 ? `${prefix.join("/")}/**` : "**";
}

function selectTargetTool(
  signature: string,
  paths: readonly string[],
): GraduationTargetTool {
  if (CI_CHECK_SIGNATURES.has(signature)) {
    return "ci-check";
  }

  const normalized = paths.map(normalizePath).filter(Boolean);
  const allDocSqlConfig =
    normalized.length > 0 &&
    normalized.every((p) => DOC_SQL_CONFIG_EXT_RE.test(p));

  if (signature === "admin-surface-leak") {
    return allDocSqlConfig ? "ci-check" : "semgrep";
  }

  if (SECURITY_SIGNATURES.has(signature)) {
    return "semgrep";
  }

  if (allDocSqlConfig) {
    return "ci-check";
  }

  const codePaths = normalized.filter((p) => !DOC_SQL_CONFIG_EXT_RE.test(p));
  if (codePaths.length > 0 && codePaths.every((p) => JS_TS_EXT_RE.test(p))) {
    return "oxlint";
  }

  if (codePaths.length === 0) {
    return "ci-check";
  }

  return "semgrep";
}

function rationaleForCandidate(
  signature: string,
  targetTool: GraduationTargetTool,
): string {
  const rule = BUG_CLASS_RULES.find((r) => r.signature === signature);
  if (rule) return rule.rationale;
  if (targetTool === "oxlint") {
    return "Promote recurring JS/TS code pattern to an oxlint custom rule so it fails locally in milliseconds.";
  }
  if (targetTool === "semgrep") {
    return "Promote recurring multi-language or API pattern to a deterministic Semgrep rule in CI.";
  }
  return "Add a deterministic CI check script for this recurring docs, SQL, or config issue.";
}

/**
 * Analyze harvested PR summaries (strictly `outcome === "fixed"` findings) to
 * detect recurring bug classes that should graduate into fast deterministic
 * lint/Semgrep/CI checks.
 */
export function analyzeRuleGraduationCandidates(
  prs: readonly HarvestedPrSummary[],
  options?: RuleGraduationOptions,
): RuleGraduationCandidate[] {
  const minOccurrences = Math.max(
    1,
    Math.floor(options?.minOccurrences ?? DEFAULT_MIN_OCCURRENCES),
  );
  const minDistinctPrs = Math.max(
    1,
    Math.floor(options?.minDistinctPrs ?? DEFAULT_MIN_DISTINCT_PRS),
  );
  const maxSamples = Math.max(
    1,
    Math.floor(options?.maxSamples ?? DEFAULT_MAX_SAMPLES),
  );

  type GroupBucket = {
    readonly signature: string;
    readonly label: string;
    readonly reviewer: string;
    readonly findings: HarvestedFinding[];
  };

  const groups = new Map<string, GroupBucket>();

  for (const pr of prs) {
    for (const finding of pr.findings) {
      if (finding.outcome !== "fixed") continue;
      const sig = extractBugClassSignature(finding);
      const key = `${sig.signature}\0${finding.reviewer}`;
      let bucket = groups.get(key);
      if (!bucket) {
        bucket = {
          signature: sig.signature,
          label: sig.label,
          reviewer: finding.reviewer,
          findings: [],
        };
        groups.set(key, bucket);
      }
      bucket.findings.push(finding);
    }
  }

  const candidates: RuleGraduationCandidate[] = [];

  for (const bucket of groups.values()) {
    const occurrences = bucket.findings.length;
    if (occurrences < minOccurrences) continue;

    const prMap = new Map<number, string>();
    const severities: Record<Severity, number> = {
      blocker: 0,
      warning: 0,
      nit: 0,
    };
    for (const f of bucket.findings) {
      if (!prMap.has(f.prNumber)) {
        prMap.set(f.prNumber, f.prUrl || f.url);
      }
      severities[f.severity]++;
    }

    const distinctPrs = prMap.size;
    if (distinctPrs < minDistinctPrs) continue;

    const paths = bucket.findings.map((f) => f.path);
    const scopeGlob = commonGlobPattern(paths);
    const targetTool = selectTargetTool(bucket.signature, paths);
    const rationale = rationaleForCandidate(bucket.signature, targetTool);

    const orderedFindings = [...bucket.findings].sort(
      (a, b) =>
        b.prNumber - a.prNumber ||
        a.path.localeCompare(b.path) ||
        (a.line ?? 0) - (b.line ?? 0),
    );

    const sampleTitles: string[] = [];
    const seenTitles = new Set<string>();
    const samples: RuleGraduationSample[] = [];
    for (const f of orderedFindings) {
      const cleanTitle = f.title.replace(/\s+/g, " ").trim();
      if (
        cleanTitle &&
        sampleTitles.length < maxSamples &&
        !seenTitles.has(cleanTitle.toLowerCase())
      ) {
        seenTitles.add(cleanTitle.toLowerCase());
        sampleTitles.push(cleanTitle);
      }
      if (samples.length < maxSamples) {
        samples.push({
          prNumber: f.prNumber,
          prUrl: f.prUrl || f.url,
          findingUrl: f.url || f.prUrl,
          path: f.path,
          line: f.line,
          severity: f.severity,
          title: cleanTitle || f.title,
        });
      }
    }

    const prUrls = Array.from(prMap.entries())
      .sort((a, b) => b[0] - a[0])
      .map(([, url]) => url);

    candidates.push({
      signature: bucket.signature,
      label: bucket.label,
      reviewer: bucket.reviewer,
      scopeGlob,
      occurrences,
      distinctPrs,
      severities,
      targetTool,
      rationale,
      sampleTitles,
      prUrls,
      samples,
    });
  }

  return candidates.sort(
    (a, b) =>
      b.occurrences - a.occurrences ||
      b.distinctPrs - a.distinctPrs ||
      a.signature.localeCompare(b.signature) ||
      a.reviewer.localeCompare(b.reviewer),
  );
}

function escapeCell(value: string): string {
  return value.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 3).trimEnd()}...`;
}

/**
 * Render deterministic rule graduation candidates into a crisp Markdown report.
 */
export function renderRuleGraduationMarkdown(
  candidates: readonly RuleGraduationCandidate[],
  repo?: string,
): string {
  const lines: string[] = [];
  const heading = repo
    ? `# Deterministic Rule Graduation Candidates: ${repo}`
    : "# Deterministic Rule Graduation Candidates";
  lines.push(heading);
  lines.push("");

  if (candidates.length === 0) {
    lines.push("No recurring fixed-bug classes met the graduation threshold.");
    lines.push("");
    return lines.join("\n");
  }

  const totalFixed = candidates.reduce((acc, c) => acc + c.occurrences, 0);
  const toolCounts: Record<GraduationTargetTool, number> = {
    oxlint: 0,
    semgrep: 0,
    "ci-check": 0,
  };
  for (const c of candidates) {
    toolCounts[c.targetTool]++;
  }

  lines.push(
    `Candidates: **${candidates.length}** | Fixed findings covered: **${totalFixed}** | Tools: \`oxlint\` (${toolCounts.oxlint}), \`semgrep\` (${toolCounts.semgrep}), \`ci-check\` (${toolCounts["ci-check"]})`,
  );
  lines.push("");

  lines.push("## Summary");
  lines.push("");
  lines.push(
    "| Bug Class | Reviewer | Scope | Fixed Occurrences | Distinct PRs | Target Tool | Sample Findings |",
  );
  lines.push("| --- | --- | --- | ---: | ---: | --- | --- |");

  for (const c of candidates) {
    const sampleCell = c.sampleTitles
      .slice(0, 3)
      .map((t) => escapeCell(truncate(t, 55)))
      .join("; ");
    lines.push(
      `| \`${escapeCell(c.signature)}\` | \`${escapeCell(c.reviewer)}\` | \`${escapeCell(c.scopeGlob)}\` | ${c.occurrences} | ${c.distinctPrs} | \`${c.targetTool}\` | ${sampleCell} |`,
    );
  }
  lines.push("");

  lines.push("## Candidate Details");
  lines.push("");
  for (const c of candidates) {
    lines.push(`### \`${c.signature}\` (${c.reviewer})`);
    lines.push("");
    lines.push(`- **Class**: ${c.label}`);
    lines.push(
      `- **Scope**: \`${c.scopeGlob}\` | **Occurrences**: ${c.occurrences} fixed across ${c.distinctPrs} PRs (blockers: ${c.severities.blocker}, warnings: ${c.severities.warning}, nits: ${c.severities.nit})`,
    );
    lines.push(`- **Target tool**: \`${c.targetTool}\``);
    lines.push(`- **Recommendation**: ${c.rationale}`);
    lines.push("- **Examples**:");
    for (const sample of c.samples) {
      const loc =
        sample.line !== null ? `${sample.path}:${sample.line}` : sample.path;
      const prLink = sample.prUrl
        ? `[#${sample.prNumber}](${sample.prUrl})`
        : `#${sample.prNumber}`;
      lines.push(
        `  - ${prLink} \`${loc}\` [${sample.severity}]: ${truncate(sample.title, 100)}`,
      );
    }
    lines.push("");
  }

  return lines.join("\n");
}

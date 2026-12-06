import { describe, expect, it } from "vitest";

import {
  analyzeRuleGraduationCandidates,
  extractBugClassSignature,
  renderRuleGraduationMarkdown,
} from "../src/graduation";
import type { HarvestedFinding, HarvestedPrSummary } from "../src/scorecard";

function makeFinding(
  overrides: Partial<HarvestedFinding> = {},
): HarvestedFinding {
  const prNumber = overrides.prNumber ?? 100;
  return {
    prNumber,
    prUrl: `https://github.com/org/repo/pull/${prNumber}`,
    baseSha: "aaaa111",
    headSha: "bbbb222",
    reviewer: "correctness",
    sha: "bbbb222",
    severity: "warning",
    path: "apps/relay/src/service.ts",
    line: 42,
    title: "Swallowed error in empty catch block",
    body: "Using .catch(() => undefined) hides unexpected storage failures.",
    bodySnippet:
      "Using .catch(() => undefined) hides unexpected storage failures.",
    url: `https://github.com/org/repo/pull/${prNumber}#discussion_r1`,
    createdAt: "2026-12-01T00:00:00Z",
    isResolved: true,
    isOutdated: true,
    replies: [],
    humanReply: null,
    outcome: "fixed",
    ...overrides,
  };
}

function makePr(
  prNumber: number,
  findings: readonly HarvestedFinding[],
): HarvestedPrSummary {
  return {
    number: prNumber,
    title: `PR #${prNumber}`,
    url: `https://github.com/org/repo/pull/${prNumber}`,
    state: "MERGED",
    createdAt: "2026-12-01T00:00:00Z",
    mergedAt: "2026-12-01T01:00:00Z",
    baseSha: "aaaa111",
    headSha: "bbbb222",
    files: Array.from(new Set(findings.map((f) => f.path))),
    findings,
  };
}

describe("extractBugClassSignature", () => {
  it("classifies known deterministic bug classes and pairs with directory glob scope", () => {
    const cases: Array<{
      readonly expected: string;
      readonly finding: HarvestedFinding;
      readonly expectedGlob: string;
    }> = [
      {
        expected: "null-deref",
        expectedGlob: "packages/core/src/**",
        finding: makeFinding({
          path: "packages/core/src/parser.ts",
          title: "Missing null check before property read",
          bodySnippet:
            "Token can be possibly undefined and cause a null dereference.",
        }),
      },
      {
        expected: "missing-authz",
        expectedGlob: "apps/relay/src/routers/**",
        finding: makeFinding({
          path: "apps/relay/src/routers/billing.ts",
          reviewer: "security",
          title: "Missing authorization check on team billing endpoint",
          bodySnippet:
            "Allows cross-tenant IDOR access without ownership check.",
        }),
      },
      {
        expected: "error-swallow",
        expectedGlob: "apps/worker/src/**",
        finding: makeFinding({
          path: "apps/worker/src/sync.ts",
          title: "Promise rejection swallowed silently",
          bodySnippet: "Avoid .catch(() => undefined) when syncing state.",
        }),
      },
      {
        expected: "missing-timeout",
        expectedGlob: "packages/sdk/src/**",
        finding: makeFinding({
          path: "packages/sdk/src/client.ts",
          title: "Outbound fetch missing timeout",
          bodySnippet:
            "Pass AbortSignal timeout so requests cannot hang indefinitely.",
        }),
      },
      {
        expected: "unbounded-concurrency",
        expectedGlob: "apps/jobs/src/**",
        finding: makeFinding({
          path: "apps/jobs/src/backfill.ts",
          title: "Unbounded Promise.all over user records",
          bodySnippet: "Use limitConcurrency instead of unbounded concurrency.",
        }),
      },
      {
        expected: "sql-migration-lock",
        expectedGlob: "apps/migrations/**",
        finding: makeFinding({
          path: "apps/migrations/0042_idx.sql",
          reviewer: "migrations",
          title: "CREATE INDEX without CONCURRENTLY",
          bodySnippet: "Takes an ACCESS EXCLUSIVE lock on production table.",
        }),
      },
      {
        expected: "zdr-retention-leak",
        expectedGlob: "apps/relay/src/**",
        finding: makeFinding({
          path: "apps/relay/src/proxy.ts",
          reviewer: "security",
          title: "ZDR retention leak when logging request body",
          bodySnippet:
            "Zero data retention policy forbids logging customer prompts.",
        }),
      },
      {
        expected: "admin-surface-leak",
        expectedGlob: "apps/docs/content/**",
        finding: makeFinding({
          path: "apps/docs/content/cli.mdx",
          reviewer: "docs",
          title: "Super-admin CLI flags exposed in public docs",
          bodySnippet: "Do not publish inf admin commands on public surface.",
        }),
      },
      {
        expected: "path-traversal",
        expectedGlob: "packages/core/src/**",
        finding: makeFinding({
          path: "packages/core/src/loader.ts",
          reviewer: "security",
          title: "Path traversal via uncontained skill path",
          bodySnippet:
            "Use resolveWithin to prevent symlink escape outside workdir.",
        }),
      },
      {
        expected: "doc-drift",
        expectedGlob: "docs/**",
        finding: makeFinding({
          path: "docs/cli.md",
          reviewer: "docs",
          title: "Stale documentation flag name",
          bodySnippet: "Docs out of sync with renamed CLI option.",
        }),
      },
    ];

    for (const tc of cases) {
      const sig = extractBugClassSignature(tc.finding);
      expect(sig.signature).toBe(tc.expected);
      expect(sig.matchedRule).toBe(true);
      expect(sig.scopeGlob).toBe(tc.expectedGlob);
    }
  });

  it("falls back to normalized top-3 domain keywords plus reviewer deterministically", () => {
    const a = extractBugClassSignature(
      makeFinding({
        reviewer: "billing",
        title: "Stripe webhook signature timestamp skew",
        bodySnippet: "Reject webhook signature with stale timestamp tolerance.",
      }),
    );
    const b = extractBugClassSignature(
      makeFinding({
        reviewer: "billing",
        title: "Timestamp skew in Stripe webhook signature",
        bodySnippet: "Webhook signature tolerance check requires timestamp.",
      }),
    );

    expect(a.matchedRule).toBe(false);
    expect(a.signature).toBe(b.signature);
    expect(a.signature.startsWith("billing:")).toBe(true);
  });
});

describe("analyzeRuleGraduationCandidates", () => {
  it("clusters recurring fixed bugs, ignores dismissed/ignored/open, and ranks properly", () => {
    const prs: HarvestedPrSummary[] = [
      makePr(10, [
        makeFinding({
          prNumber: 10,
          path: "apps/relay/src/a.ts",
          reviewer: "correctness",
          severity: "warning",
          title: "Swallowed error in cache refresh",
          bodySnippet: "Empty catch block hides Redis failure.",
          outcome: "fixed",
        }),
        makeFinding({
          prNumber: 10,
          path: "apps/relay/src/b.ts",
          reviewer: "correctness",
          severity: "blocker",
          title: "Silently swallowed promise rejection",
          bodySnippet: "Do not use .catch(() => undefined).",
          outcome: "fixed",
        }),
        // Dismissed findings must NEVER count toward graduation!
        makeFinding({
          prNumber: 10,
          path: "apps/relay/src/c.ts",
          reviewer: "correctness",
          title: "Missing null check on config",
          bodySnippet: "Possibly undefined field access.",
          outcome: "dismissed",
        }),
        makeFinding({
          prNumber: 10,
          path: "apps/relay/src/d.ts",
          reviewer: "correctness",
          title: "Missing null check on logger",
          bodySnippet: "Possibly undefined field access.",
          outcome: "ignored",
        }),
      ]),
      makePr(11, [
        makeFinding({
          prNumber: 11,
          path: "apps/relay/src/c.ts",
          reviewer: "correctness",
          severity: "warning",
          title: "Empty catch hides DB write error",
          bodySnippet: "Swallows exception during insert.",
          outcome: "fixed",
        }),
        makeFinding({
          prNumber: 11,
          path: "apps/relay/src/routers/admin.ts",
          reviewer: "security",
          severity: "blocker",
          title: "Missing authorization check on invoice route",
          bodySnippet: "Cross-tenant IDOR without ownership check.",
          outcome: "fixed",
        }),
        makeFinding({
          prNumber: 11,
          path: "apps/relay/src/routers/team.ts",
          reviewer: "security",
          severity: "blocker",
          title: "Missing authorization check on team delete",
          bodySnippet: "Unauthorized caller can delete team.",
          outcome: "fixed",
        }),
        // Ignored/open findings for null-deref
        makeFinding({
          prNumber: 11,
          path: "apps/relay/src/e.ts",
          reviewer: "correctness",
          title: "Missing null check on user",
          bodySnippet: "Possibly undefined user.",
          outcome: "open",
        }),
      ]),
      makePr(12, [
        makeFinding({
          prNumber: 12,
          path: "apps/relay/tests/helper.ts",
          reviewer: "correctness",
          severity: "nit",
          title: "Swallowed rejection in cleanup helper",
          bodySnippet: "Avoid silent catch block.",
          outcome: "fixed",
        }),
        makeFinding({
          prNumber: 12,
          path: "apps/relay/src/routers/keys.ts",
          reviewer: "security",
          severity: "blocker",
          title: "Missing authz check on API key list",
          bodySnippet: "Endpoint misses tenant isolation check.",
          outcome: "fixed",
        }),
      ]),
    ];

    const candidates = analyzeRuleGraduationCandidates(prs);
    expect(candidates).toHaveLength(2);

    // Ranked by occurrences desc: error-swallow (4 fixed across 3 PRs) before missing-authz (3 fixed across 2 PRs).
    expect(candidates[0]).toMatchObject({
      signature: "error-swallow",
      reviewer: "correctness",
      scopeGlob: "apps/relay/**",
      occurrences: 4,
      distinctPrs: 3,
      targetTool: "oxlint",
      severities: { blocker: 1, warning: 2, nit: 1 },
    });
    expect(candidates[0]?.prUrls).toEqual([
      "https://github.com/org/repo/pull/12",
      "https://github.com/org/repo/pull/11",
      "https://github.com/org/repo/pull/10",
    ]);

    expect(candidates[1]).toMatchObject({
      signature: "missing-authz",
      reviewer: "security",
      scopeGlob: "apps/relay/src/routers/**",
      occurrences: 3,
      distinctPrs: 2,
      targetTool: "semgrep",
      severities: { blocker: 3, warning: 0, nit: 0 },
    });
  });

  it("enforces minOccurrences and minDistinctPrs thresholds accurately", () => {
    const prs: HarvestedPrSummary[] = [
      // 3 occurrences on a SINGLE PR -> fails default minDistinctPrs = 2!
      makePr(20, [
        makeFinding({
          prNumber: 20,
          path: "src/a.ts",
          title: "Missing timeout on fetch 1",
          bodySnippet: "Pass AbortSignal timeout.",
        }),
        makeFinding({
          prNumber: 20,
          path: "src/b.ts",
          title: "Missing timeout on fetch 2",
          bodySnippet: "Pass AbortSignal timeout.",
        }),
        makeFinding({
          prNumber: 20,
          path: "src/c.ts",
          title: "Missing timeout on fetch 3",
          bodySnippet: "Pass AbortSignal timeout.",
        }),
      ]),
      // 2 occurrences across 2 PRs -> fails default minOccurrences = 3!
      makePr(21, [
        makeFinding({
          prNumber: 21,
          path: "apps/migrations/001.sql",
          reviewer: "migrations",
          title: "CREATE INDEX without CONCURRENTLY",
          bodySnippet: "Locks table.",
        }),
      ]),
      makePr(22, [
        makeFinding({
          prNumber: 22,
          path: "apps/migrations/002.sql",
          reviewer: "migrations",
          title: "Blocking ALTER TABLE lock",
          bodySnippet: "Table rewrite locks table.",
        }),
      ]),
    ];

    expect(analyzeRuleGraduationCandidates(prs)).toHaveLength(0);

    const relaxed = analyzeRuleGraduationCandidates(prs, {
      minOccurrences: 2,
      minDistinctPrs: 2,
    });
    expect(relaxed).toHaveLength(1);
    expect(relaxed[0]?.signature).toBe("sql-migration-lock");
    expect(relaxed[0]?.targetTool).toBe("ci-check");
    expect(relaxed[0]?.scopeGlob).toBe("apps/migrations/**");

    const singlePrAllowed = analyzeRuleGraduationCandidates(prs, {
      minOccurrences: 3,
      minDistinctPrs: 1,
    });
    expect(singlePrAllowed).toHaveLength(1);
    expect(singlePrAllowed[0]?.signature).toBe("missing-timeout");
    expect(singlePrAllowed[0]?.targetTool).toBe("oxlint");
  });

  it("selects semgrep for non-JS/TS code patterns and ci-check for docs/SQL/config", () => {
    const prs: HarvestedPrSummary[] = [
      makePr(30, [
        makeFinding({
          prNumber: 30,
          path: "services/worker/handler.py",
          reviewer: "correctness",
          title: "Swallowed exception in Python worker",
          bodySnippet: "Empty catch silently ignores exception.",
        }),
        makeFinding({
          prNumber: 30,
          path: "docs/setup.md",
          reviewer: "docs",
          title: "Outdated docs flag reference",
          bodySnippet: "Doc drift after CLI rename.",
        }),
      ]),
      makePr(31, [
        makeFinding({
          prNumber: 31,
          path: "services/worker/queue.py",
          reviewer: "correctness",
          title: "Swallowed error in queue consumer",
          bodySnippet: "Silent catch hides failure.",
        }),
        makeFinding({
          prNumber: 31,
          path: "docs/api.md",
          reviewer: "docs",
          title: "Stale doc response schema",
          bodySnippet: "Docs out of sync with API.",
        }),
      ]),
      makePr(32, [
        makeFinding({
          prNumber: 32,
          path: "services/worker/retry.py",
          reviewer: "correctness",
          title: "Ignored error in retry loop",
          bodySnippet: "Silently drops error.",
        }),
        makeFinding({
          prNumber: 32,
          path: "docs/deploy.md",
          reviewer: "docs",
          title: "Broken doc link in deploy guide",
          bodySnippet: "Documentation mismatch.",
        }),
      ]),
    ];

    const candidates = analyzeRuleGraduationCandidates(prs);
    const bySig = new Map(candidates.map((c) => [c.signature, c]));
    expect(bySig.get("error-swallow")?.targetTool).toBe("semgrep");
    expect(bySig.get("doc-drift")?.targetTool).toBe("ci-check");
  });
});

describe("renderRuleGraduationMarkdown", () => {
  it("renders crisp Markdown with zero em dashes for both populated and empty reports", () => {
    const emptyMd = renderRuleGraduationMarkdown([], "org/repo");
    expect(emptyMd).toContain(
      "Deterministic Rule Graduation Candidates: org/repo",
    );
    expect(emptyMd).toContain(
      "No recurring fixed-bug classes met the graduation threshold.",
    );
    expect(emptyMd).not.toContain("\u2014");

    const prs: HarvestedPrSummary[] = [
      makePr(40, [
        makeFinding({
          prNumber: 40,
          path: "packages/core/src/a.ts",
          title: "Swallowed error in sync",
          bodySnippet: "Empty catch block.",
        }),
        makeFinding({
          prNumber: 40,
          path: "packages/core/src/b.ts",
          title: "Silent catch in parser",
          bodySnippet: "Swallows exception.",
        }),
      ]),
      makePr(41, [
        makeFinding({
          prNumber: 41,
          path: "packages/core/src/c.ts",
          title: "Promise rejection swallowed",
          bodySnippet: "Avoid .catch(() => undefined).",
        }),
      ]),
    ];
    const candidates = analyzeRuleGraduationCandidates(prs);
    const md = renderRuleGraduationMarkdown(candidates, "org/repo");

    expect(md).toContain(
      "# Deterministic Rule Graduation Candidates: org/repo",
    );
    expect(md).toContain(
      "| `error-swallow` | `correctness` | `packages/core/src/**` | 3 | 2 | `oxlint` |",
    );
    expect(md).toContain("[#41](https://github.com/org/repo/pull/41)");
    expect(md).toContain("[#40](https://github.com/org/repo/pull/40)");
    expect(md).not.toContain("\u2014");
  });
});

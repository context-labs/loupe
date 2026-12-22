import { describe, expect, it, vi } from "vitest";

import {
  bodySimilarity,
  dedupeFindings,
  dedupeNotes,
  findingsAgree,
  findingsDedupeMatch,
  formatModelDisplay,
  formatModelList,
  majority,
  mergeConsensus,
  mergeEnsemble,
  modelFamily,
  normalizeModelId,
  NOTE_SIMILARITY_THRESHOLD,
  planStreamingDedup,
  resolveEnsembleVoterIds,
  selectEnsembleSummary,
  splitModelVoterSuffix,
  type PublishedFindingRecord,
} from "../src/ensemble";
import type { Finding } from "../src/types";

describe("function-scoped ensemble agreement", () => {
  const finding: Finding = {
    path: "src/load.ts",
    line: 10,
    severity: "warning",
    body: "A rejected request leaves the pending cache entry behind.",
  };

  it("agrees on matching findings in one function up to 80 lines apart", () => {
    const enclosingSymbol = (_path: string, line: number): string =>
      line < 100 ? "load" : "reload";
    const later = { ...finding, line: 35 };
    expect(findingsAgree(finding, later)).toBe(false);
    expect(findingsAgree(finding, later, undefined, enclosingSymbol)).toBe(
      true,
    );
    expect(
      findingsAgree(
        finding,
        { ...finding, line: 90 },
        undefined,
        enclosingSymbol,
      ),
    ).toBe(true);
    expect(
      findingsAgree(
        finding,
        { ...finding, line: 91 },
        undefined,
        enclosingSymbol,
      ),
    ).toBe(false);
    expect(
      findingsAgree(
        { ...finding, line: 90 },
        { ...finding, line: 115 },
        undefined,
        enclosingSymbol,
      ),
    ).toBe(false);
    expect(findingsAgree(finding, later, undefined, () => undefined)).toBe(
      false,
    );
    expect(
      findingsAgree(
        finding,
        { ...later, body: "XML syntax corrupts typography." },
        undefined,
        enclosingSymbol,
      ),
    ).toBe(false);
    const merged = mergeEnsemble([[finding], [later]], undefined, {
      enclosingSymbol,
    });
    expect(merged.confirmed).toHaveLength(1);
    expect(merged.uncertain).toEqual([]);
    expect(
      mergeEnsemble([[finding, later], []], undefined, { enclosingSymbol })
        .uncertain,
    ).toHaveLength(2);
  });

  it("requires more than weak body overlap across one function", () => {
    const enclosingSymbol = (): string => "load:5";
    const first: Finding = {
      ...finding,
      title: "Pending cache entry leaks",
      body: "In `loadRequest`, request handling leaves the pending cache entry behind.",
    };
    const second: Finding = {
      ...finding,
      line: 65,
      title: "Response encoding breaks Unicode",
      body: "The `loadRequest` response truncates Unicode during encoding.",
    };
    const similarity = bodySimilarity(first.body, second.body);
    expect(similarity).toBeGreaterThan(0.1);
    expect(similarity).toBeLessThanOrEqual(0.2);
    const separate = mergeEnsemble([[first], [second]], undefined, {
      enclosingSymbol,
    });
    expect(separate.confirmed).toEqual([]);
    expect(separate.uncertain).toHaveLength(2);
    expect(
      findingsAgree(
        first,
        {
          ...second,
          title: first.title,
          body: "XML syntax corrupts typography.",
        },
        undefined,
        enclosingSymbol,
      ),
    ).toBe(false);
  });

  it("evicts trigram entries in FIFO order at the 2,000-entry limit", () => {
    const prefix = "trigram eviction fixture ";
    const key = (index: number): string => prefix + index;
    const spy = vi.spyOn(Map.prototype, "delete");
    let evicted: string[];
    try {
      for (let i = 0; i < 2_002; i++) bodySimilarity(key(i), key(i));
      bodySimilarity(key(2_001), key(2_001));
      bodySimilarity(key(0), key(0));
      evicted = spy.mock.calls.flatMap(([entry]) =>
        typeof entry === "string" && entry.startsWith(prefix) ? [entry] : [],
      );
    } finally {
      spy.mockRestore();
    }
    expect(evicted).toEqual([key(0), key(1), key(2)]);
  });
});

describe("formatModelDisplay and formatModelList", () => {
  it("strips leading gateway prefixes, vendor prefixes, and @harness suffixes", () => {
    expect(formatModelDisplay("litellm:gemini-4-neon")).toBe("gemini-4-neon");
    expect(formatModelDisplay("inference:moonshotai/kimi-k3.1-pro")).toBe(
      "kimi-k3.1-pro",
    );
    expect(formatModelDisplay("inference-net:openai/gpt-5.6-luna")).toBe(
      "gpt-5.6-luna",
    );
    expect(formatModelDisplay("openrouter/moonshotai/kimi-k3.1-pro")).toBe(
      "kimi-k3.1-pro",
    );
    expect(formatModelDisplay("google/gemini-4-neon")).toBe("gemini-4-neon");
    expect(formatModelDisplay("openai/gpt-5.6-luna")).toBe("gpt-5.6-luna");
    expect(formatModelDisplay("google/gemini-4-neon@pi")).toBe("gemini-4-neon");
    expect(formatModelDisplay("litellm:gemini-4-neon@pi:high")).toBe(
      "gemini-4-neon",
    );
    expect(formatModelDisplay("google/gemini-2.5-pro:free")).toBe(
      "gemini-2.5-pro:free",
    );
    expect(formatModelDisplay("   ")).toBe("");
  });

  it("keeps @harness only when distinct voter IDs collapse to the same short name and deduplicates in order", () => {
    expect(
      formatModelList([
        "google/gemini-4-neon@pi",
        "moonshotai/kimi-k3.1-pro@whip",
      ]),
    ).toEqual(["gemini-4-neon", "kimi-k3.1-pro"]);

    expect(
      formatModelList([
        "google/gemini-4-neon@pi",
        "google/gemini-4-neon@whip",
        "moonshotai/kimi-k3.1-pro@whip",
      ]),
    ).toEqual(["gemini-4-neon@pi", "gemini-4-neon@whip", "kimi-k3.1-pro"]);

    // Exact duplicates collapse while preserving first-seen order.
    expect(
      formatModelList([
        "litellm:gemini-4-neon@pi",
        "google/gemini-4-neon@pi",
        "openai/gpt-5.6-luna",
        "litellm:gemini-4-neon@pi",
      ]),
    ).toEqual(["gemini-4-neon", "gpt-5.6-luna"]);
  });
});

describe("mergeEnsemble representative carryover and provenance", () => {
  it("carries over proof from the strongest agreeing member when representative lacks proof", () => {
    const legA: Finding[] = [
      {
        path: "src/auth.ts",
        line: 20,
        severity: "blocker",
        title: "Missing signature check",
        body: "Webhook handler parses JSON before validating the HMAC signature, allowing forged requests.",
      },
    ];
    const legB: Finding[] = [
      {
        path: "src/auth.ts",
        line: 22,
        severity: "warning",
        title: "Missing signature check",
        body: "Webhook handler parses JSON before validating HMAC signature.",
        proof: {
          command: "bun test tests/webhook.test.ts",
          output: "FAIL expected 401, received 200",
        },
        verifiedBy: "openai/gpt-5.6-luna",
      },
    ];
    const legC: Finding[] = [
      {
        path: "src/auth.ts",
        line: 21,
        severity: "nit",
        title: "Missing signature check",
        body: "Webhook parses JSON before HMAC validation.",
        proof: {
          command: "echo weak proof",
          output: "weak output",
        },
      },
    ];

    const { confirmed } = mergeEnsemble(
      [
        { model: "google/gemini-4-neon", findings: legA },
        { model: "moonshotai/kimi-k3.1-pro", findings: legB },
        { model: "openai/gpt-5.6-luna", findings: legC },
      ],
      majority(3),
    );

    expect(confirmed).toHaveLength(1);
    expect(confirmed[0]?.severity).toBe("blocker");
    expect(confirmed[0]?.proof).toEqual({
      command: "bun test tests/webhook.test.ts",
      output: "FAIL expected 401, received 200",
    });
    expect(confirmed[0]?.verifiedBy).toBe("openai/gpt-5.6-luna");
    expect(confirmed[0]?.model).toBe("google/gemini-4-neon");
  });

  it("carries over suggestion only on exact same path, line, and compatible startLine", () => {
    const rep: Finding = {
      path: "src/calc.ts",
      startLine: 10,
      line: 12,
      severity: "blocker",
      body: "Integer overflow in accumulator loop produces negative totals on large inputs.",
    };
    const mismatchStart: Finding = {
      path: "src/calc.ts",
      startLine: 9,
      line: 12,
      severity: "warning",
      body: "Accumulator loop overflows on large inputs.",
      suggestion: "let total = 0n;",
    };
    const exactMatch: Finding = {
      path: "src/calc.ts",
      startLine: 10,
      line: 12,
      severity: "nit",
      body: "Accumulator overflows on large inputs.",
      suggestion: "let total = BigInt(0);",
    };

    const { confirmed } = mergeEnsemble(
      [
        { model: "google/gemini-4-neon", findings: [rep] },
        { model: "moonshotai/kimi-k3.1-pro", findings: [mismatchStart] },
        { model: "openai/gpt-5.6-luna", findings: [exactMatch] },
      ],
      majority(3),
    );

    expect(confirmed).toHaveLength(1);
    expect(confirmed[0]?.suggestion).toBe("let total = BigInt(0);");
    expect(confirmed[0]?.startLine).toBe(10);
    expect(confirmed[0]?.line).toBe(12);
  });

  it("attaches single agreeing model on uncertain findings", () => {
    const { confirmed, uncertain } = mergeEnsemble([
      {
        model: "litellm:gemini-4-neon",
        findings: [
          {
            path: "src/cache.ts",
            line: 8,
            severity: "warning",
            body: "Cache key omits tenant identifier and leaks cross-tenant data.",
          },
        ],
      },
      {
        model: "inference:moonshotai/kimi-k3.1-pro",
        findings: [],
      },
    ]);

    expect(confirmed).toHaveLength(0);
    expect(uncertain).toHaveLength(1);
    expect(uncertain[0]?.model).toBe("google/gemini-4-neon");
    expect(uncertain[0]?.consensus?.agreedModels).toEqual([
      "google/gemini-4-neon",
    ]);
  });
});

describe("planStreamingDedup consensus and provenance merging", () => {
  it("merges consensus and preserves verifiedBy, model, and proof on severity upgrades", () => {
    const published: PublishedFindingRecord[] = [
      {
        reviewer: "code",
        commentId: 501,
        finding: {
          path: "src/billing.ts",
          line: 42,
          severity: "warning",
          title: "Missing idempotency key",
          body: "Payment retry loop can double-charge the customer when network times out.",
          model: "google/gemini-4-neon",
          verifiedBy: "openai/gpt-5.6-luna",
          proof: {
            command: "bun test tests/billing.test.ts",
            output: "FAIL charged twice",
          },
          consensus: {
            agreedModels: ["google/gemini-4-neon"],
            panelModels: ["google/gemini-4-neon", "moonshotai/kimi-k3.1-pro"],
            agreement: 0.5,
            verifiedMinority: true,
          },
        },
      },
    ];

    const candidate: Finding[] = [
      {
        path: "src/billing.ts",
        line: 42,
        severity: "blocker",
        title: "Missing idempotency key",
        body: "Payment retry loop double-charges customers on network timeout because no idempotency key is sent.",
        consensus: {
          agreedModels: ["openai/gpt-5.6-luna"],
          panelModels: ["openai/gpt-5.6-luna", "anthropic/claude-sonnet-4"],
          agreement: 0.5,
        },
      },
    ];

    const plan = planStreamingDedup(candidate, "security", published);
    expect(plan.inline).toHaveLength(0);
    expect(plan.suppressed).toBe(1);
    expect(plan.upgrades).toHaveLength(1);
    const upgrade = plan.upgrades[0]!;
    expect(upgrade.reviewer).toBe("security");
    expect(upgrade.upgradedToBlocker).toBe(true);
    expect(upgrade.upgraded.severity).toBe("blocker");
    expect(upgrade.upgraded.verifiedBy).toBe("openai/gpt-5.6-luna");
    expect(upgrade.upgraded.model).toBe("google/gemini-4-neon");
    expect(upgrade.upgraded.proof).toEqual({
      command: "bun test tests/billing.test.ts",
      output: "FAIL charged twice",
    });
    expect(upgrade.upgraded.consensus?.agreedModels).toEqual([
      "google/gemini-4-neon",
      "openai/gpt-5.6-luna",
    ]);
    expect(upgrade.upgraded.consensus?.panelModels).toEqual([
      "google/gemini-4-neon",
      "moonshotai/kimi-k3.1-pro",
      "openai/gpt-5.6-luna",
      "anthropic/claude-sonnet-4",
    ]);
    expect(upgrade.upgraded.consensus?.verifiedMinority).toBeUndefined();
  });

  it("merges peer consensus on equal-severity dedup match without changing reviewer or blocker verdict", () => {
    const published: PublishedFindingRecord[] = [
      {
        reviewer: "code",
        commentId: 601,
        finding: {
          path: "src/auth.ts",
          line: 15,
          severity: "blocker",
          title: "Unverified JWT signature",
          body: "JWT payload is decoded without verifying the cryptographic signature.",
          model: "google/gemini-4-neon",
          consensus: {
            agreedModels: ["google/gemini-4-neon"],
            panelModels: ["google/gemini-4-neon", "moonshotai/kimi-k3.1-pro"],
            agreement: 0.5,
            verifiedMinority: true,
          },
        },
      },
    ];

    const candidate: Finding[] = [
      {
        path: "src/auth.ts",
        line: 16,
        severity: "blocker",
        title: "Unverified JWT signature",
        body: "JWT payload is decoded without cryptographic signature verification.",
        verifiedBy: "openai/gpt-5.6-luna",
        consensus: {
          agreedModels: ["moonshotai/kimi-k3.1-pro"],
          panelModels: ["google/gemini-4-neon", "moonshotai/kimi-k3.1-pro"],
          agreement: 0.5,
        },
      },
    ];

    const plan = planStreamingDedup(candidate, "security", published);
    expect(plan.inline).toHaveLength(0);
    expect(plan.suppressed).toBe(1);
    expect(plan.upgrades).toHaveLength(1);
    expect(plan.upgrades[0]?.reviewer).toBe("code");
    expect(plan.upgrades[0]?.upgradedToBlocker).toBe(false);
    expect(plan.upgrades[0]?.upgraded.verifiedBy).toBe("openai/gpt-5.6-luna");
    expect(plan.upgrades[0]?.upgraded.consensus?.agreedModels).toEqual([
      "google/gemini-4-neon",
      "moonshotai/kimi-k3.1-pro",
    ]);
    expect(plan.upgrades[0]?.upgraded.consensus?.agreement).toBe(1);
  });

  it("suppresses plain equal-severity duplicates without emitting redundant edits", () => {
    const published: PublishedFindingRecord[] = [
      {
        reviewer: "code",
        commentId: 701,
        finding: {
          path: "src/a.ts",
          line: 10,
          severity: "warning",
          body: "Unchecked array index can throw at runtime on empty list.",
        },
      },
    ];
    const candidate: Finding[] = [
      {
        path: "src/a.ts",
        line: 10,
        severity: "warning",
        body: "Unchecked array index can throw at runtime on empty list.",
      },
    ];
    const plan = planStreamingDedup(candidate, "other", published);
    expect(plan.inline).toHaveLength(0);
    expect(plan.suppressed).toBe(1);
    expect(plan.upgrades).toHaveLength(0);
  });

  it("coalesces multiple candidates matching the same commentId into one upgrade preserving highest severity, consensus, proof, suggestion, and verifiedBy", () => {
    const published: PublishedFindingRecord[] = [
      {
        reviewer: "code",
        commentId: 801,
        finding: {
          path: "src/billing.ts",
          line: 42,
          severity: "warning",
          title: "Missing idempotency key",
          body: "Payment retry loop can double-charge the customer when network times out.",
          model: "google/gemini-4-neon",
        },
      },
    ];

    const blockerCandidate: Finding = {
      path: "src/billing.ts",
      line: 42,
      severity: "blocker",
      title: "Missing idempotency key",
      body: "Payment retry loop double-charges customers on network timeout because no idempotency key is sent.",
      model: "openai/gpt-5.4",
    };
    const verifiedWarningCandidate: Finding = {
      path: "src/billing.ts",
      line: 42,
      severity: "warning",
      title: "Missing idempotency key",
      body: "Payment retry loop can double-charge the customer when network times out without an idempotency key.",
      model: "anthropic/claude-opus-4-6",
      verifiedBy: "moonshotai/kimi-k3.1-pro",
      proof: {
        command: "bun test tests/billing.test.ts",
        output: "FAIL charged twice",
      },
      suggestion: "await charge(req, { idempotencyKey: req.id });",
    };

    // Order A: blocker first, then lower-severity verified warning.
    const planA = planStreamingDedup(
      [blockerCandidate, verifiedWarningCandidate],
      "security",
      published,
    );
    expect(planA.inline).toHaveLength(0);
    expect(planA.suppressed).toBe(2);
    expect(planA.upgrades).toHaveLength(1);
    expect(planA.upgrades[0]!.upgraded.severity).toBe("blocker");
    expect(planA.upgrades[0]!.upgradedToBlocker).toBe(true);
    expect(planA.upgrades[0]!.reviewer).toBe("security");
    expect(planA.upgrades[0]!.upgraded.verifiedBy).toBe(
      "moonshotai/kimi-k3.1-pro",
    );
    expect(planA.upgrades[0]!.upgraded.proof).toEqual({
      command: "bun test tests/billing.test.ts",
      output: "FAIL charged twice",
    });
    expect(planA.upgrades[0]!.upgraded.suggestion).toBe(
      "await charge(req, { idempotencyKey: req.id });",
    );
    expect(planA.upgrades[0]!.upgraded.consensus?.agreedModels).toEqual([
      "google/gemini-4-neon",
      "openai/gpt-5.4",
      "anthropic/claude-opus-4-6",
    ]);

    // Order B: verified warning first, then blocker.
    const planB = planStreamingDedup(
      [verifiedWarningCandidate, blockerCandidate],
      "security",
      published,
    );
    expect(planB.upgrades).toHaveLength(1);
    expect(planB.upgrades[0]!.upgraded.severity).toBe("blocker");
    expect(planB.upgrades[0]!.upgradedToBlocker).toBe(true);
    expect(planB.upgrades[0]!.reviewer).toBe("security");
    expect(planB.upgrades[0]!.upgraded.verifiedBy).toBe(
      "moonshotai/kimi-k3.1-pro",
    );
    expect(planB.upgrades[0]!.upgraded.proof).toEqual({
      command: "bun test tests/billing.test.ts",
      output: "FAIL charged twice",
    });
    expect(planB.upgrades[0]!.upgraded.suggestion).toBe(
      "await charge(req, { idempotencyKey: req.id });",
    );
    expect(planB.upgrades[0]!.upgraded.consensus?.agreedModels).toEqual([
      "google/gemini-4-neon",
      "anthropic/claude-opus-4-6",
      "openai/gpt-5.4",
    ]);
  });

  it("preserves standalone single-model votes in mergeConsensus during cross-reviewer and streaming dedup", () => {
    const deduped = dedupeFindings([
      {
        reviewer: "code",
        findings: [
          {
            path: "src/auth.ts",
            line: 10,
            severity: "warning",
            title: "Missing CSRF token check",
            body: "POST handler mutates account email without validating the CSRF token header.",
            model: "litellm:gemini-4-neon",
          },
        ],
      },
      {
        reviewer: "security",
        findings: [
          {
            path: "src/auth.ts",
            line: 11,
            severity: "blocker",
            title: "Missing CSRF token check",
            body: "POST handler mutates account email without validating the CSRF token.",
            model: "openai/gpt-5.4",
          },
        ],
      },
    ]);

    const securitySlot = deduped.find((d) => d.reviewer === "security");
    expect(securitySlot?.inline).toHaveLength(1);
    expect(securitySlot?.inline[0]?.consensus).toEqual({
      agreedModels: ["google/gemini-4-neon", "openai/gpt-5.4"],
      panelModels: ["google/gemini-4-neon", "openai/gpt-5.4"],
      agreement: 1,
    });

    // Two standalone findings from the same model do not fabricate a 2-model consensus
    // or trigger a redundant streaming edit.
    const sameModelPlan = planStreamingDedup(
      [
        {
          path: "src/auth.ts",
          line: 10,
          severity: "warning",
          title: "Missing CSRF token check",
          body: "POST handler mutates account email without validating the CSRF token.",
          model: "openai/gpt-5.4",
        },
      ],
      "security",
      [
        {
          reviewer: "code",
          commentId: 901,
          finding: {
            path: "src/auth.ts",
            line: 10,
            severity: "warning",
            title: "Missing CSRF token check",
            body: "POST handler mutates account email without validating the CSRF token header.",
            model: "openai/gpt-5.4",
          },
        },
      ],
    );
    expect(sameModelPlan.suppressed).toBe(1);
    expect(sameModelPlan.upgrades).toHaveLength(0);
  });

  it("does not collapse two distinct findings from the same voter at loose similarity while collapsing verbatim duplicates", () => {
    const modelAFindings: Finding[] = [
      {
        path: "src/handler.ts",
        line: 20,
        severity: "blocker",
        title: "Missing tenant authorization check",
        body: "Handler reads request record without verifying tenant ownership before returning account data.",
      },
      {
        path: "src/handler.ts",
        line: 22,
        severity: "warning",
        title: "Unclosed database cursor on error",
        body: "Handler leaks database cursor when returning early on malformed request payload.",
      },
    ];
    const modelBFindings: Finding[] = [
      {
        path: "src/handler.ts",
        line: 20,
        severity: "blocker",
        title: "Missing tenant authorization check",
        body: "Handler reads request record without checking tenant ownership before returning account data.",
      },
    ];

    const merged = mergeEnsemble([
      { model: "openai/gpt-5.4", findings: modelAFindings },
      { model: "anthropic/claude-opus-4-6", findings: modelBFindings },
    ]);
    // Auth bug gets 2/2 confirmed; cursor leak from same voter stays separate in uncertain.
    expect(merged.confirmed).toHaveLength(1);
    expect(merged.confirmed[0]?.title).toBe(
      "Missing tenant authorization check",
    );
    expect(merged.uncertain).toHaveLength(1);
    expect(merged.uncertain[0]?.title).toBe(
      "Unclosed database cursor on error",
    );

    // Near-verbatim same-voter duplicate still collapses into one cluster.
    const dupMerged = mergeEnsemble([
      {
        model: "openai/gpt-5.4",
        findings: [
          modelAFindings[0]!,
          {
            ...modelAFindings[0]!,
            line: 21,
            body: "Handler reads request record without verifying tenant ownership before returning account data!",
          },
        ],
      },
      { model: "anthropic/claude-opus-4-6", findings: [] },
    ]);
    expect(dupMerged.confirmed).toHaveLength(0);
    expect(dupMerged.uncertain).toHaveLength(1);
  });

  it("preserves versioned @ model IDs while splitting trailing @harness/@reasoning voter suffixes", () => {
    expect(splitModelVoterSuffix("claude-sonnet-4@20250514")).toEqual({
      base: "claude-sonnet-4@20250514",
      suffix: "",
    });
    expect(
      splitModelVoterSuffix("google-vertex/claude-sonnet-4@20250514@pi:high"),
    ).toEqual({
      base: "google-vertex/claude-sonnet-4@20250514",
      suffix: "@pi:high",
    });
    expect(normalizeModelId("claude-sonnet-4@20250514")).toBe(
      "anthropic/claude-sonnet-4@20250514",
    );
    expect(
      normalizeModelId(
        "openrouter/anthropic/claude-sonnet-4@20250514@codex:medium",
      ),
    ).toBe("anthropic/claude-sonnet-4@20250514@codex:medium");
    expect(modelFamily("claude-sonnet-4@20250514@pi:high")).toBe("anthropic");
    expect(
      formatModelDisplay("google-vertex/claude-sonnet-4@20250514@pi:high"),
    ).toBe("claude-sonnet-4@20250514");
    expect(
      resolveEnsembleVoterIds([
        { model: "google-vertex/claude-sonnet-4@20250514", harness: "pi" },
        { model: "google-vertex/claude-sonnet-4@20250514", harness: "whip" },
      ]),
    ).toEqual([
      "google-vertex/claude-sonnet-4@20250514@pi",
      "google-vertex/claude-sonnet-4@20250514@whip",
    ]);
  });

  it("does not dedupe two unrelated findings on the same line that share a code fingerprint", () => {
    const sharedFp = "abcdef0123456789";
    const published: PublishedFindingRecord[] = [
      {
        reviewer: "security",
        commentId: 910,
        fingerprint: sharedFp,
        finding: {
          path: "src/db.ts",
          line: 25,
          severity: "blocker",
          title: "SQL injection via interpolated user input",
          body: "User-controlled filter is interpolated straight into the SQL query string without parameterization.",
        },
      },
    ];
    const unrelatedCandidate: Finding = {
      path: "src/db.ts",
      line: 25,
      severity: "warning",
      title: "Leaked database connection on early return",
      body: "Connection borrowed from the pool is never released when the validation branch returns early.",
    };
    const plan = planStreamingDedup(
      [unrelatedCandidate],
      "code",
      published,
      undefined,
      new Map([[unrelatedCandidate, sharedFp]]),
    );
    expect(plan.inline).toEqual([unrelatedCandidate]);
    expect(plan.suppressed).toBe(0);
    expect(plan.upgrades).toHaveLength(0);
  });

  it("keeps higher-severity escalations inline when published record lacks a commentId", () => {
    const published: PublishedFindingRecord[] = [
      {
        reviewer: "code",
        finding: {
          path: "src/auth.ts",
          line: 10,
          severity: "warning",
          title: "Missing CSRF token check",
          body: "POST handler mutates account email without validating the CSRF token header.",
        },
      },
    ];
    const blockerCandidate: Finding = {
      path: "src/auth.ts",
      line: 10,
      severity: "blocker",
      title: "Missing CSRF token check",
      body: "POST handler mutates account email without validating the CSRF token header.",
    };
    const plan = planStreamingDedup([blockerCandidate], "security", published);
    expect(plan.inline).toEqual([blockerCandidate]);
    expect(plan.suppressed).toBe(0);
    expect(plan.upgrades).toHaveLength(0);
  });

  it("preserves verifiedMinority in mergeConsensus for 4-model panels below majority and clears it at majority", () => {
    const panel = [
      "openai/gpt-5.4",
      "anthropic/claude-sonnet-4",
      "google/gemini-4-neon",
      "moonshotai/kimi-k3.1-pro",
    ];
    const mk = (model: string): Finding => ({
      path: "src/pay.ts",
      line: 10,
      severity: "blocker",
      body: "Missing idempotency check.",
      consensus: {
        agreedModels: [model],
        panelModels: panel,
        agreement: 0.25,
        verifiedMinority: true,
      },
    });
    const twoOfFour = mergeConsensus([
      mk("openai/gpt-5.4"),
      mk("anthropic/claude-sonnet-4"),
    ]);
    expect(twoOfFour?.agreedModels).toHaveLength(2);
    expect(twoOfFour?.verifiedMinority).toBe(true);

    const threeOfFour = mergeConsensus([
      mk("openai/gpt-5.4"),
      mk("anthropic/claude-sonnet-4"),
      mk("google/gemini-4-neon"),
    ]);
    expect(threeOfFour?.agreedModels).toHaveLength(3);
    expect(threeOfFour?.verifiedMinority).toBeUndefined();
  });

  it("does not merge distinct bugs (duplicate payment charge vs database connection leak) 2 lines apart into 2/2 consensus", () => {
    const duplicateCharge: Finding = {
      path: "src/checkout.ts",
      line: 42,
      severity: "blocker",
      title: "Duplicate payment charge on retry",
      body: "Calling the payment gateway without an idempotency key causes a duplicate charge when the request times out and retries.",
    };
    const connectionLeak: Finding = {
      path: "src/checkout.ts",
      line: 44,
      severity: "blocker",
      title: "Database connection leak on timeout",
      body: "The database connection borrowed from the pool is never released when the request times out, causing a connection leak.",
    };

    const sim = bodySimilarity(duplicateCharge.body, connectionLeak.body);
    expect(sim).toBeGreaterThan(0.18);
    expect(sim).toBeLessThan(0.35);

    expect(findingsAgree(duplicateCharge, connectionLeak)).toBe(false);
    expect(findingsDedupeMatch(duplicateCharge, connectionLeak)).toBe(false);

    const merged = mergeEnsemble([
      { model: "openai/gpt-5.4", findings: [duplicateCharge] },
      { model: "anthropic/claude-opus-4-6", findings: [connectionLeak] },
    ]);
    expect(merged.confirmed).toEqual([]);
    expect(merged.uncertain).toHaveLength(2);
    expect(merged.uncertain.map((f) => f.title)).toEqual([
      "Duplicate payment charge on retry",
      "Database connection leak on timeout",
    ]);
  });

  it("does not dedupe unrelated adjacent-line cache-key defects (tenant leak vs unbounded memory growth)", () => {
    const tenantLeak: Finding = {
      path: "src/cache.ts",
      line: 10,
      severity: "blocker",
      body: "Cache key ignores tenant id, exposing another customer records",
    };
    const memoryGrowth: Finding = {
      path: "src/cache.ts",
      line: 11,
      severity: "warning",
      body: "Cache key grows without bound when tenant ids change, causing memory exhaustion",
    };

    const sim = bodySimilarity(tenantLeak.body, memoryGrowth.body);
    expect(sim).toBeGreaterThan(0.15);
    expect(sim).toBeLessThan(0.25);

    expect(findingsAgree(tenantLeak, memoryGrowth)).toBe(false);
    expect(findingsDedupeMatch(tenantLeak, memoryGrowth)).toBe(false);
  });

  it("does not merge distinct findings whose short titles share two generic tokens below the title threshold", () => {
    const authBypass: Finding = {
      path: "src/session.ts",
      line: 20,
      severity: "blocker",
      title: "Incorrect session expiration",
      body: "Expired sessions remain valid because the expiry timestamp is never checked.",
    };
    const uxWarning: Finding = {
      path: "src/session.ts",
      line: 21,
      severity: "warning",
      title: "Session expiration warning",
      body: "Users receive no warning before their active session expires.",
    };

    expect(findingsAgree(authBypass, uxWarning)).toBe(false);
    expect(findingsDedupeMatch(authBypass, uxWarning)).toBe(false);
  });

  it("still merges reordered SQL-injection paraphrases into ensemble consensus", () => {
    const a: Finding = {
      path: "src/query.ts",
      line: 15,
      severity: "blocker",
      body: "Possible SQL injection via string concatenation; input is not escaped before query execution",
    };
    const b: Finding = {
      path: "src/query.ts",
      line: 16,
      severity: "blocker",
      body: "Injection vulnerability: query built by concatenating unescaped user input",
    };

    const sim = bodySimilarity(a.body, b.body);
    expect(sim).toBeGreaterThan(0.28);
    expect(sim).toBeLessThan(0.35);

    expect(findingsAgree(a, b)).toBe(true);
    const merged = mergeEnsemble([
      { model: "openai/gpt-5.4", findings: [a] },
      { model: "anthropic/claude-opus-4-6", findings: [b] },
    ]);
    expect(merged.confirmed).toHaveLength(1);
    expect(merged.uncertain).toEqual([]);
  });

  it("preserves off-diff note deduplication for paraphrased retry-limit notes using NOTE_SIMILARITY_THRESHOLD", () => {
    const noteA = {
      path: "src/retry.ts",
      severity: "warning" as const,
      body: "Retry limit is capped at 3 attempts, which may drop transient errors under spike load.",
    };
    const noteB = {
      path: "src/retry.ts",
      severity: "warning" as const,
      body: "Capping retry attempts at 3 can still fail during brief upstream throttling spikes.",
    };

    const sim = bodySimilarity(noteA.body, noteB.body);
    expect(sim).toBeGreaterThanOrEqual(NOTE_SIMILARITY_THRESHOLD);
    expect(sim).toBeLessThan(0.25);
    expect(dedupeNotes([[noteA], [noteB]])).toHaveLength(1);
  });
});

describe("selectEnsembleSummary", () => {
  const warningFromLegB: Finding = {
    path: "src/metrics.ts",
    line: 42,
    severity: "warning",
    title: "Unauthenticated metrics endpoint blocks event loop",
    body: "Synchronously reads up to 40 MB of JSONL on every request.",
    model: "google/gemini-4-neon",
    consensus: {
      agreedModels: ["google/gemini-4-neon"],
      panelModels: ["moonshotai/kimi-k3.1-pro", "google/gemini-4-neon"],
      agreement: 1,
      verifiedMinority: true,
    },
  };

  it("picks the contributing leg summary when the first leg was clean and minority findings were promoted", () => {
    const selected = selectEnsembleSummary(
      [
        {
          voterId: "moonshotai/kimi-k3.1-pro",
          model: "moonshotai/kimi-k3.1-pro",
          summary: "No production defects found.",
          findingCount: 0,
          concernCount: 0,
        },
        {
          voterId: "google/gemini-4-neon",
          model: "google/gemini-4-neon",
          summary:
            "Two warnings found in metrics I/O and revival gating logic.",
          findingCount: 2,
          concernCount: 0,
        },
      ],
      [warningFromLegB],
      [],
    );
    expect(selected).toBe(
      "Two warnings found in metrics I/O and revival gating logic.",
    );
  });

  it("keeps the first leg summary when the first leg contributed to surviving findings", () => {
    const consensusFinding: Finding = {
      ...warningFromLegB,
      consensus: {
        agreedModels: ["moonshotai/kimi-k3.1-pro", "google/gemini-4-neon"],
        panelModels: ["moonshotai/kimi-k3.1-pro", "google/gemini-4-neon"],
        agreement: 2,
      },
    };
    const selected = selectEnsembleSummary(
      [
        {
          voterId: "moonshotai/kimi-k3.1-pro",
          model: "moonshotai/kimi-k3.1-pro",
          summary: "Primary leg summary describing the metrics warning.",
          findingCount: 1,
          concernCount: 0,
        },
        {
          voterId: "google/gemini-4-neon",
          model: "google/gemini-4-neon",
          summary: "Secondary leg summary.",
          findingCount: 1,
          concernCount: 0,
        },
      ],
      [consensusFinding],
      [],
    );
    expect(selected).toBe(
      "Primary leg summary describing the metrics warning.",
    );
  });

  it("prefers higher-severity then higher-count contributing legs when the first leg did not contribute", () => {
    const blockerFromC: Finding = {
      path: "src/auth.ts",
      line: 10,
      severity: "blocker",
      body: "Auth bypass on empty header.",
      model: "anthropic/claude-opus-4-6",
      consensus: {
        agreedModels: ["anthropic/claude-opus-4-6"],
        panelModels: [
          "moonshotai/kimi-k3.1-pro",
          "google/gemini-4-neon",
          "anthropic/claude-opus-4-6",
        ],
        agreement: 1,
        verifiedMinority: true,
      },
    };
    const selected = selectEnsembleSummary(
      [
        {
          voterId: "moonshotai/kimi-k3.1-pro",
          model: "moonshotai/kimi-k3.1-pro",
          summary: "No issues found.",
          findingCount: 0,
          concernCount: 0,
        },
        {
          voterId: "google/gemini-4-neon",
          model: "google/gemini-4-neon",
          summary: "Found two warnings.",
          findingCount: 2,
          concernCount: 0,
        },
        {
          voterId: "anthropic/claude-opus-4-6",
          model: "anthropic/claude-opus-4-6",
          summary: "Found a blocker in auth verification.",
          findingCount: 1,
          concernCount: 0,
        },
      ],
      [warningFromLegB, warningFromLegB, blockerFromC],
      [],
    );
    expect(selected).toBe("Found a blocker in auth verification.");
  });

  it("picks a clean secondary leg summary when the final verdict is clean and the first leg had dropped findings", () => {
    const selected = selectEnsembleSummary(
      [
        {
          voterId: "moonshotai/kimi-k3.1-pro",
          model: "moonshotai/kimi-k3.1-pro",
          summary: "Found one minor nit in helper naming.",
          findingCount: 1,
          concernCount: 0,
        },
        {
          voterId: "google/gemini-4-neon",
          model: "google/gemini-4-neon",
          summary: "No production defects found.",
          findingCount: 0,
          concernCount: 0,
        },
      ],
      [],
      [],
    );
    expect(selected).toBe("No production defects found.");
  });

  it("attributes strictly to the matching voter id on mixed-harness panels with the same model", () => {
    const findingFromPi: Finding = {
      path: "src/api.ts",
      line: 12,
      severity: "warning",
      body: "Missing retry backoff.",
      consensus: {
        agreedModels: ["openai/gpt-5.4@pi"],
        panelModels: ["openai/gpt-5.4@whip", "openai/gpt-5.4@pi"],
        agreement: 1,
        verifiedMinority: true,
      },
    };
    const selected = selectEnsembleSummary(
      [
        {
          voterId: "openai/gpt-5.4@whip",
          model: "openai/gpt-5.4",
          summary: "No issues found.",
          findingCount: 0,
          concernCount: 0,
        },
        {
          voterId: "openai/gpt-5.4@pi",
          model: "openai/gpt-5.4",
          summary: "Retry loop lacks backoff under throttling.",
          findingCount: 1,
          concernCount: 0,
        },
      ],
      [findingFromPi],
      [],
    );
    expect(selected).toBe("Retry loop lacks backoff under throttling.");
  });

  it("does not double-count one model config when a primary leg and fallback leg share a voter id alongside an unrelated reasoning fallback", () => {
    const sharedFinding: Finding = {
      path: "src/auth.ts",
      line: 10,
      severity: "blocker",
      title: "Missing signature check",
      body: "Webhook payload is parsed without verifying the HMAC signature.",
    };
    const unrelatedFinding: Finding = {
      path: "src/other.ts",
      line: 42,
      severity: "warning",
      title: "Unbounded cache map",
      body: "Cache map grows without eviction.",
    };

    const merged = mergeEnsemble(
      [
        {
          model: "openai/gpt-5.4",
          reasoning: "high",
          findings: [sharedFinding],
        },
        {
          model: "anthropic/claude-opus-4-6",
          reasoning: "high",
          // Shard fell back to openai/gpt-5.4 under the same reasoning level.
          findings: [{ ...sharedFinding, model: "openai/gpt-5.4" }],
        },
        {
          model: "google/gemini-4-neon",
          reasoning: "low",
          // Unrelated finding fell back to openai/gpt-5.4 at reasoning: "low",
          // forcing reasoning qualification in findingVariants.
          findings: [{ ...unrelatedFinding, model: "openai/gpt-5.4" }],
        },
      ],
      undefined,
      {
        panelModels: [
          { model: "openai/gpt-5.4", reasoning: "high" },
          { model: "anthropic/claude-opus-4-6", reasoning: "high" },
          { model: "google/gemini-4-neon", reasoning: "low" },
        ],
      },
    );

    // 3-leg panel requires 2 votes for majority; openai/gpt-5.4@high must only count once.
    expect(merged.confirmed).toHaveLength(0);
    const authFinding = merged.uncertain.find((f) => f.path === "src/auth.ts");
    expect(authFinding).toBeDefined();
    expect(authFinding?.consensus?.agreedModels).toEqual([
      "openai/gpt-5.4@high",
    ]);
    expect(authFinding?.consensus?.agreedLegs).toEqual([
      "openai/gpt-5.4",
      "anthropic/claude-opus-4-6",
    ]);
    expect(authFinding?.consensus?.panelModels).toHaveLength(3);
  });

  it("preserves originating leg summary attribution when another leg falls back to leg A's model at a different reasoning level", () => {
    const legAFinding: Finding = {
      path: "src/auth.ts",
      line: 10,
      severity: "warning",
      title: "Token expiry check off by one",
      body: "Token expiry uses strict greater-than instead of greater-or-equal.",
    };
    const legBFinding: Finding = {
      path: "src/cache.ts",
      line: 25,
      severity: "warning",
      title: "Unbounded cache map",
      body: "Cache map grows without eviction.",
    };

    const merged = mergeEnsemble(
      [
        {
          model: "openai/gpt-5.4",
          reasoning: "high",
          findings: [legAFinding],
        },
        {
          model: "google/gemini-4-neon",
          reasoning: "low",
          // Shard fell back to openai/gpt-5.4 at reasoning: "low", causing
          // findingVariants to suffix both openai/gpt-5.4 findings.
          findings: [{ ...legBFinding, model: "openai/gpt-5.4" }],
        },
      ],
      undefined,
      {
        panelModels: [
          { model: "openai/gpt-5.4", reasoning: "high" },
          { model: "google/gemini-4-neon", reasoning: "low" },
        ],
      },
    );

    const findingA = merged.uncertain.find((f) => f.path === "src/auth.ts");
    const findingB = merged.uncertain.find((f) => f.path === "src/cache.ts");
    expect(findingA?.consensus?.agreedModels).toEqual(["openai/gpt-5.4@high"]);
    expect(findingA?.consensus?.agreedLegs).toEqual(["openai/gpt-5.4"]);
    expect(findingB?.consensus?.agreedModels).toEqual(["openai/gpt-5.4@low"]);
    expect(findingB?.consensus?.agreedLegs).toEqual(["google/gemini-4-neon"]);

    const selected = selectEnsembleSummary(
      [
        {
          voterId: "openai/gpt-5.4",
          model: "openai/gpt-5.4",
          summary: "Leg A summary: token expiry check is off by one.",
          findingCount: 1,
          concernCount: 0,
        },
        {
          voterId: "google/gemini-4-neon",
          model: "google/gemini-4-neon",
          summary: "Leg B summary: cache map is unbounded.",
          findingCount: 1,
          concernCount: 0,
        },
      ],
      [findingA!, findingB!],
      [],
    );
    expect(selected).toBe("Leg A summary: token expiry check is off by one.");

    // When only leg B's fallback finding survives, attribute to leg B (not leg A).
    const selectedFallbackOnly = selectEnsembleSummary(
      [
        {
          voterId: "openai/gpt-5.4",
          model: "openai/gpt-5.4",
          summary: "Leg A summary: token expiry check is off by one.",
          findingCount: 1,
          concernCount: 0,
        },
        {
          voterId: "google/gemini-4-neon",
          model: "google/gemini-4-neon",
          summary: "Leg B summary: cache map is unbounded.",
          findingCount: 1,
          concernCount: 0,
        },
      ],
      [findingB!],
      [],
    );
    expect(selectedFallbackOnly).toBe("Leg B summary: cache map is unbounded.");
  });

  it("caps agreement at 1.0 even when duplicate panel leg models emit findings from distinct resolved models", () => {
    const sharedFinding: Finding = {
      path: "src/auth.ts",
      line: 10,
      severity: "blocker",
      title: "Missing signature check",
      body: "Webhook payload is parsed without verifying the HMAC signature.",
    };
    const merged = mergeEnsemble(
      [
        {
          model: "openai/gpt-5.4",
          findings: [{ ...sharedFinding, model: "openai/gpt-5.4" }],
        },
        {
          model: "openai/gpt-5.4",
          findings: [{ ...sharedFinding, model: "anthropic/claude-opus-4-6" }],
        },
      ],
      undefined,
      {
        panelModels: ["openai/gpt-5.4", "openai/gpt-5.4"],
      },
    );
    expect(merged.confirmed).toHaveLength(1);
    expect(merged.confirmed[0]?.consensus?.agreement).toBeLessThanOrEqual(1);
  });

  it("never lets a single leg satisfy quorum by emitting the same finding under two distinct resolved models", () => {
    const sharedFinding: Finding = {
      path: "src/auth.ts",
      line: 10,
      severity: "blocker",
      title: "Missing signature check",
      body: "Webhook payload is parsed without verifying the HMAC signature.",
    };
    const merged = mergeEnsemble(
      [
        {
          model: "openai/gpt-5.4",
          findings: [
            { ...sharedFinding, model: "openai/gpt-5.4" },
            { ...sharedFinding, model: "anthropic/claude-opus-4-6" },
          ],
        },
        {
          model: "anthropic/claude-opus-4-6",
          findings: [],
        },
      ],
      undefined,
      {
        panelModels: ["openai/gpt-5.4", "anthropic/claude-opus-4-6"],
      },
    );
    expect(merged.confirmed).toHaveLength(0);
    expect(merged.uncertain).toHaveLength(1);
    expect(merged.uncertain[0]?.consensus?.agreement).toBe(0.5);
  });

  it("uses maximum bipartite matching over (leg, voter) edges so overlapping fallbacks across legs cannot overcount quorum", () => {
    const sharedFinding: Finding = {
      path: "src/auth.ts",
      line: 10,
      severity: "blocker",
      title: "Missing signature check",
      body: "Webhook payload is parsed without verifying the HMAC signature.",
    };
    // 4-leg panel (quorum = 3):
    // - Leg 0 reports under both X and Y -> edges (0, X), (0, Y)
    // - Leg 1 falls back to Z -> edge (1, Z)
    // - Leg 2 falls back to Z -> edge (2, Z)
    // - Leg 3 reports nothing
    // Distinct models = 3 ({X, Y, Z}) and distinct legs = 3 ({0, 1, 2}),
    // but maximum independent (leg, voter) matching is only 2 -> must stay uncertain.
    const merged = mergeEnsemble(
      [
        {
          model: "openai/gpt-5.4",
          findings: [
            { ...sharedFinding, model: "openai/gpt-5.4" },
            { ...sharedFinding, model: "anthropic/claude-opus-4-6" },
          ],
        },
        {
          model: "anthropic/claude-opus-4-6",
          findings: [{ ...sharedFinding, model: "google/gemini-4-neon" }],
        },
        {
          model: "google/gemini-4-neon",
          findings: [{ ...sharedFinding, model: "google/gemini-4-neon" }],
        },
        {
          model: "xai/grok-4",
          findings: [],
        },
      ],
      undefined,
      {
        panelModels: [
          "openai/gpt-5.4",
          "anthropic/claude-opus-4-6",
          "google/gemini-4-neon",
          "xai/grok-4",
        ],
      },
    );
    expect(merged.confirmed).toHaveLength(0);
    expect(merged.uncertain).toHaveLength(1);
    expect(merged.uncertain[0]?.consensus?.agreement).toBe(0.5);
  });
});

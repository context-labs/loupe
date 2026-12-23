import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Harness, HarnessContext } from "@loupe/harness";
import type { Logger } from "@loupe/logger";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_VERIFY_REASONING,
  buildVerifyShards,
  produceReview,
  resolveEffectiveVerifyReasoning,
  runReview,
  type Finding,
  type ReviewRequest,
} from "../src/index";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeCheckout(): string {
  const dir = mkdtempSync(join(tmpdir(), "loupe-verify-fanout-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, "svc"), { recursive: true });
  writeFileSync(
    join(dir, "svc/a.ts"),
    "export function a(x: string) {\n  return x.trim();\n}\n",
  );
  writeFileSync(
    join(dir, "svc/b.ts"),
    "export function b(items: number[]) {\n  return items[0];\n}\n",
  );
  writeFileSync(
    join(dir, "svc/c.ts"),
    "export function c(flag: boolean) {\n  return flag ? 1 : 0;\n}\n",
  );
  return dir;
}

const BASE_SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const HEAD_SHA = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

function makeOctokit() {
  const files = [
    {
      filename: "svc/a.ts",
      patch:
        "@@ -1,2 +1,3 @@\n export function a(x: string) {\n+  return x.trim();\n }",
    },
    {
      filename: "svc/b.ts",
      patch:
        "@@ -1,2 +1,3 @@\n export function b(items: number[]) {\n+  return items[0];\n }",
    },
    {
      filename: "svc/c.ts",
      patch:
        "@@ -1,2 +1,3 @@\n export function c(flag: boolean) {\n+  return flag ? 1 : 0;\n }",
    },
  ];
  const api = {
    paginate: vi.fn(
      async (
        fn: (params: Record<string, unknown>) => Promise<{ data: unknown[] }>,
        params: Record<string, unknown>,
      ) => {
        const res = await fn(params);
        return res.data;
      },
    ),
    pulls: {
      get: vi.fn().mockResolvedValue({
        data: {
          title: "feat: verify fanout test",
          body: "Tests verification fanout optimizations.",
          state: "open",
          merged: false,
          changed_files: files.length,
          head: { sha: HEAD_SHA },
          base: { sha: BASE_SHA },
        },
      }),
      listFiles: vi.fn().mockResolvedValue({ data: files }),
      listReviews: vi.fn().mockResolvedValue({ data: [] }),
      listReviewComments: vi.fn().mockResolvedValue({ data: [] }),
      createReview: vi.fn().mockResolvedValue({ data: { id: 101 } }),
      dismissReview: vi.fn().mockResolvedValue({ data: {} }),
      updateReviewComment: vi.fn().mockResolvedValue({ data: {} }),
    },
    issues: {
      listComments: vi.fn().mockResolvedValue({ data: [] }),
      createComment: vi.fn().mockResolvedValue({ data: { id: 202 } }),
      updateComment: vi.fn().mockResolvedValue({ data: { id: 202 } }),
    },
    repos: {
      getContent: vi.fn().mockRejectedValue({ status: 404 }),
      compareCommits: vi.fn().mockResolvedValue({ data: { files } }),
    },
    users: {
      getAuthenticated: vi.fn().mockResolvedValue({ data: { login: "loupe" } }),
    },
    graphql: vi.fn().mockResolvedValue({
      repository: {
        pullRequest: {
          reviewThreads: {
            nodes: [],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      },
    }),
  };
  return api;
}

const logger: Logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: () => logger,
};

function makeRequest(
  octokit: ReturnType<typeof makeOctokit>,
  harness: Harness,
  workdir: string,
  extra: Partial<ReviewRequest> = {},
): ReviewRequest {
  return {
    octokit: octokit as never,
    ref: { owner: "acme", repo: "app", pull_number: 7 },
    harness,
    workdir,
    harnessEnv: {},
    conventionPaths: [],
    dirs: ["svc"],
    reviewerName: "code",
    hotspots: false,
    logger,
    ...extra,
  };
}

function reviewJson(findings: object[], concerns: object[] = []): string {
  return JSON.stringify({
    summary: "reviewed",
    findings,
    concerns,
    highlights: [],
  });
}

function confirmAllInPrompt(userPrompt: string): string {
  const ids = [...userPrompt.matchAll(/^#(\d+)\s+\[/gm)].map((m) =>
    Number(m[1]),
  );
  return JSON.stringify({
    verdicts: ids.map((index) => ({ index, real: true, reason: "confirmed" })),
  });
}

describe("verify fanout optimizations", () => {
  it("applies comment cap before verification while always verifying every blocker", async () => {
    const octokit = makeOctokit();
    const verifyCalls: HarnessContext[] = [];
    const findings = [
      { path: "svc/a.ts", line: 2, severity: "warning", body: "warn-0" },
      { path: "svc/b.ts", line: 2, severity: "warning", body: "warn-1" },
      { path: "svc/c.ts", line: 2, severity: "warning", body: "warn-2" },
      { path: "svc/a.ts", line: 2, severity: "blocker", body: "blocker-0" },
      { path: "svc/b.ts", line: 2, severity: "blocker", body: "blocker-1" },
      { path: "svc/c.ts", line: 2, severity: "blocker", body: "blocker-2" },
    ];
    const harness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          verifyCalls.push(ctx);
          return confirmAllInPrompt(ctx.userPrompt);
        }
        return reviewJson(findings);
      },
    };

    // maxComments=2 with 3 blockers + 3 warnings: all 3 blockers MUST still be
    // verified, while none of the 3 warnings burn verifier calls.
    const result = await runReview(
      makeRequest(octokit, harness, makeCheckout(), {
        maxComments: 2,
      }),
    );

    expect(verifyCalls).toHaveLength(1);
    const prompt = verifyCalls[0]?.userPrompt ?? "";
    expect(prompt).toContain("blocker-0");
    expect(prompt).toContain("blocker-1");
    expect(prompt).toContain("blocker-2");
    expect(prompt).not.toContain("warn-0");
    expect(prompt).not.toContain("warn-1");
    expect(prompt).not.toContain("warn-2");
    // Publish cap posts 2 verified blockers inline and puts the 3rd verified
    // blocker in overflow (never surfacing the 3 unverified warnings); total
    // cappedDropped reflects 3 pre-verify capped warnings + 1 publish overflow.
    expect(result.inlineCount).toBe(2);
    expect(result.overflow).toHaveLength(1);
    expect(result.overflow[0]?.severity).toBe("blocker");
    expect(result.diagnostics.cappedDropped).toBe(4);
    expect(result.requestedChanges).toBe(true);
  });

  it("caps minority warning verification candidates to remaining slots while verifying all minority blockers", async () => {
    const octokit = makeOctokit();
    const verifyCalls: HarnessContext[] = [];
    const harness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          verifyCalls.push(ctx);
          return confirmAllInPrompt(ctx.userPrompt);
        }
        if (ctx.model === "openai/gpt-5.4") {
          return reviewJson([
            {
              path: "svc/a.ts",
              line: 2,
              severity: "warning",
              title: "Shared warning",
              body: "Shared warning agreed by both models.",
            },
            {
              path: "svc/b.ts",
              line: 2,
              severity: "blocker",
              title: "Minority blocker",
              body: "Critical null dereference seen by gpt-5.4 only.",
            },
            {
              path: "svc/c.ts",
              line: 2,
              severity: "warning",
              title: "Minority warning beyond cap",
              body: "Minority warning that exceeds remaining maxComments slots.",
            },
          ]);
        }
        return reviewJson([
          {
            path: "svc/a.ts",
            line: 2,
            severity: "warning",
            title: "Shared warning",
            body: "Shared warning agreed by both models.",
          },
        ]);
      },
    };

    const produced = await produceReview(
      makeRequest(octokit, harness, makeCheckout(), {
        ensembleModels: ["openai/gpt-5.4", "anthropic/claude-opus-4-6"],
        verifyModel: "google/gemini-2.5-pro",
        maxComments: 2,
      }),
    );

    // 1 shared warning + 1 minority blocker fill maxComments=2, so the minority
    // warning does not burn a verifier slot, and majority + minority merge into 1 call.
    expect(verifyCalls).toHaveLength(1);
    expect(verifyCalls[0]?.userPrompt).toContain("Shared warning");
    expect(verifyCalls[0]?.userPrompt).toContain("Minority blocker");
    expect(verifyCalls[0]?.userPrompt).not.toContain(
      "Minority warning beyond cap",
    );
    expect(produced.inline.map((f) => f.title)).toEqual([
      "Shared warning",
      "Minority blocker",
    ]);
    expect(produced.uncertain.map((f) => f.title)).toEqual([
      "Minority warning beyond cap",
    ]);
    expect(produced.preVerifyCappedFindings?.map((f) => f.title)).toEqual([
      "Minority warning beyond cap",
    ]);
  });

  it("skips agentic verification on nit findings and nit concerns", async () => {
    const octokit = makeOctokit();
    const verifyCalls: HarnessContext[] = [];
    const harness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          verifyCalls.push(ctx);
          return confirmAllInPrompt(ctx.userPrompt);
        }
        return reviewJson(
          [
            { path: "svc/a.ts", line: 2, severity: "nit", body: "naming nit" },
            { path: "svc/b.ts", line: 2, severity: "nit", body: "style nit" },
          ],
          [
            {
              severity: "nit",
              title: "Minor style concern",
              detail: "Consider consistent naming across helpers.",
            },
          ],
        );
      },
    };

    const onlyNits = await produceReview(
      makeRequest(octokit, harness, makeCheckout(), {
        profile: "assertive",
      }),
    );

    expect(verifyCalls).toHaveLength(0);
    expect(onlyNits.diagnostics.verify).toBe("skipped");
    expect(onlyNits.inline).toHaveLength(2);
    expect(onlyNits.review.concerns).toHaveLength(1);

    // Mixed batch: only the warning hits the verifier; the nit passes through unchanged.
    const mixedVerifyCalls: HarnessContext[] = [];
    const mixedHarness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          mixedVerifyCalls.push(ctx);
          return confirmAllInPrompt(ctx.userPrompt);
        }
        return reviewJson([
          { path: "svc/a.ts", line: 2, severity: "nit", body: "keep-nit" },
          {
            path: "svc/b.ts",
            line: 2,
            severity: "warning",
            body: "verify-warning",
          },
        ]);
      },
    };
    const mixed = await produceReview(
      makeRequest(octokit, mixedHarness, makeCheckout(), {
        profile: "assertive",
      }),
    );
    expect(mixedVerifyCalls).toHaveLength(1);
    expect(mixedVerifyCalls[0]?.userPrompt).toContain("verify-warning");
    expect(mixedVerifyCalls[0]?.userPrompt).not.toContain("keep-nit");
    expect(mixed.diagnostics.verify).toBe("passed");
    expect(mixed.inline.map((f) => f.body)).toEqual([
      "keep-nit",
      "verify-warning",
    ]);
  });

  it("merges majority and minority verification sharing a verifier into 1 call with same-batch duplicateOf dedup", async () => {
    const octokit = makeOctokit();
    const verifyCalls: HarnessContext[] = [];
    const harness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          verifyCalls.push(ctx);
          // #0 = majority warning on svc/a.ts:2
          // #1 = minority duplicate on svc/a.ts:2 (duplicateOf: 0)
          // #2 = distinct minority warning on svc/b.ts:2
          return JSON.stringify({
            verdicts: [
              { index: 0, real: true, reason: "confirmed majority" },
              {
                index: 1,
                real: true,
                duplicateOf: 0,
                reason: "same root cause as #0",
              },
              { index: 2, real: true, reason: "confirmed distinct minority" },
            ],
          });
        }
        if (ctx.model === "openai/gpt-5.4") {
          return reviewJson([
            {
              path: "svc/a.ts",
              line: 2,
              severity: "warning",
              title: "Trim called on nullable input",
              body: "x.trim() throws if caller passes undefined.",
            },
            {
              path: "svc/b.ts",
              line: 2,
              severity: "warning",
              title: "Empty array indexing",
              body: "items[0] returns undefined when items is empty.",
            },
          ]);
        }
        if (ctx.model === "anthropic/claude-opus-4-6") {
          return reviewJson([
            {
              path: "svc/a.ts",
              line: 2,
              severity: "warning",
              title: "Trim called on nullable input",
              body: "x.trim() throws if caller passes undefined.",
            },
          ]);
        }
        return reviewJson([
          {
            path: "svc/a.ts",
            line: 2,
            severity: "blocker",
            title: "Crash when argument is missing",
            body: "Unchecked dereference during string sanitization.",
          },
        ]);
      },
    };

    const produced = await produceReview(
      makeRequest(octokit, harness, makeCheckout(), {
        ensembleModels: [
          "openai/gpt-5.4",
          "anthropic/claude-opus-4-6",
          "google/gemini-2.5-pro",
        ],
        // Independent verifier outside the ensemble so every item can share 1 call.
        verifyModel: "deepseek/deepseek-r1",
      }),
    );

    // Majority + both minority findings share verifyModel -> 1 single verifier call.
    expect(verifyCalls).toHaveLength(1);
    expect(verifyCalls[0]?.userPrompt).toContain(
      "earlier finding on the same file shown in this list",
    );
    expect(verifyCalls[0]?.systemPrompt).not.toContain(
      '"duplicateOf": <optional',
    );
    expect(produced.diagnostics.verify).toBe("passed");
    expect(produced.diagnostics.minorityDeduped).toBe(1);
    expect(produced.inline).toHaveLength(2);
    // Duplicate minority blocker merged into majority #0 and upgraded severity to blocker.
    expect(produced.inline[0]?.severity).toBe("blocker");
    expect(produced.inline[0]?.consensus?.agreedModels).toEqual([
      "openai/gpt-5.4",
      "anthropic/claude-opus-4-6",
      "google/gemini-2.5-pro",
    ]);
    expect(produced.inline[1]?.title).toBe("Empty array indexing");
    expect(produced.inline[1]?.consensus?.verifiedMinority).toBe(true);
    expect(produced.uncertain).toEqual([]);
  });

  it("keeps small multi-file batches in 1 bounded verifier shard (no per-file explosion)", () => {
    const mk = (path: string, idx: number): Finding => ({
      path,
      line: 2,
      severity: "warning",
      body: `finding-${idx}`,
    });
    const threeFiles = [
      mk("svc/a.ts", 0),
      mk("svc/b.ts", 1),
      mk("svc/c.ts", 2),
    ];
    const shards = buildVerifyShards(threeFiles, []);
    expect(shards).toHaveLength(1);
    expect(shards[0]?.findingIndices).toEqual([0, 1, 2]);
  });

  it("defaults verifyReasoning to medium, escalates to high on blockers or cross-model disputes, honors explicit overrides, and preserves low", async () => {
    expect(DEFAULT_VERIFY_REASONING).toBe("medium");

    const warn: Finding = {
      path: "svc/a.ts",
      line: 2,
      severity: "warning",
      body: "warning",
    };
    const blocker: Finding = {
      path: "svc/a.ts",
      line: 2,
      severity: "blocker",
      body: "blocker",
    };
    const partialAgreementWarn: Finding = {
      ...warn,
      consensus: {
        agreedModels: ["openai/gpt-5.4", "anthropic/claude-opus-4-6"],
        panelModels: [
          "openai/gpt-5.4",
          "anthropic/claude-opus-4-6",
          "google/gemini-2.5-pro",
        ],
        agreement: 2 / 3,
      },
    };
    const unanimousWarn: Finding = {
      ...warn,
      consensus: {
        agreedModels: ["openai/gpt-5.4", "anthropic/claude-opus-4-6"],
        panelModels: ["openai/gpt-5.4", "anthropic/claude-opus-4-6"],
        agreement: 1,
      },
    };

    expect(
      resolveEffectiveVerifyReasoning({
        fallbackReasoning: "high",
        findings: [unanimousWarn],
        concerns: [],
      }),
    ).toBe("medium");
    expect(
      resolveEffectiveVerifyReasoning({
        fallbackReasoning: "high",
        findings: [blocker],
        concerns: [],
      }),
    ).toBe("high");
    expect(
      resolveEffectiveVerifyReasoning({
        fallbackReasoning: "high",
        findings: [warn],
        concerns: [],
        hasCrossModelDispute: true,
      }),
    ).toBe("high");
    expect(
      resolveEffectiveVerifyReasoning({
        fallbackReasoning: "high",
        findings: [partialAgreementWarn],
        concerns: [],
      }),
    ).toBe("high");
    expect(
      resolveEffectiveVerifyReasoning({
        explicitVerifyReasoning: "medium",
        fallbackReasoning: "high",
        findings: [blocker],
        concerns: [],
        hasCrossModelDispute: true,
      }),
    ).toBe("medium");
    expect(
      resolveEffectiveVerifyReasoning({
        fallbackReasoning: "low",
        findings: [blocker],
        concerns: [],
        hasCrossModelDispute: true,
      }),
    ).toBe("low");

    // End-to-end check: primary reasoning="high" with unanimous warning uses
    // verify reasoning="medium", while a blocker escalates to "high".
    const observedVerifyReasonings: Array<string | undefined> = [];
    const makeHarness = (severity: "warning" | "blocker"): Harness => ({
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          observedVerifyReasonings.push(ctx.reasoning);
          return confirmAllInPrompt(ctx.userPrompt);
        }
        return reviewJson([
          { path: "svc/a.ts", line: 2, severity, body: `issue-${severity}` },
        ]);
      },
    });

    await produceReview(
      makeRequest(makeOctokit(), makeHarness("warning"), makeCheckout(), {
        reasoning: "high",
      }),
    );
    await produceReview(
      makeRequest(makeOctokit(), makeHarness("blocker"), makeCheckout(), {
        reasoning: "high",
      }),
    );
    await produceReview(
      makeRequest(makeOctokit(), makeHarness("blocker"), makeCheckout(), {
        reasoning: "high",
        verifyReasoning: "medium",
      }),
    );

    expect(observedVerifyReasonings).toEqual(["medium", "high", "medium"]);
  });

  it("rejects out-of-shard duplicateOf references in sharded merged batches and merges same-shard minority duplicates", async () => {
    const octokit = makeOctokit();
    const harness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          const ids = [...ctx.userPrompt.matchAll(/^#(\d+)\s+\[/gm)].map((m) =>
            Number(m[1]),
          );
          // Shard 0 has [0..5] (6 majority warnings on svc/a.ts).
          // Shard 1 has [6, 7] (2 minority blockers on svc/a.ts).
          // #6 emits an invalid out-of-shard duplicateOf: 0 (must be IGNORED
          // so blocker #6 is NOT erased); #7 emits a valid in-shard
          // duplicateOf: 6 (merges into #6).
          return JSON.stringify({
            verdicts: ids.map((index) => ({
              index,
              real: true,
              ...(index === 6 ? { duplicateOf: 0 } : {}),
              ...(index === 7 ? { duplicateOf: 6 } : {}),
            })),
          });
        }
        const sixMajority = [
          {
            path: "svc/a.ts",
            line: 2,
            severity: "warning",
            title: "Missing trim fallback",
            body: "Null input crashes string normalization in trim helper.",
          },
          {
            path: "svc/a.ts",
            line: 2,
            severity: "warning",
            title: "Unbounded retry loop",
            body: "Backoff scheduler never terminates when upstream keeps failing.",
          },
          {
            path: "svc/a.ts",
            line: 2,
            severity: "warning",
            title: "Leaked file descriptor",
            body: "Temporary socket stays open after timeout cancellation.",
          },
          {
            path: "svc/a.ts",
            line: 2,
            severity: "warning",
            title: "Stale cursor pagination",
            body: "Page cursor skips records inserted between fetches.",
          },
          {
            path: "svc/a.ts",
            line: 2,
            severity: "warning",
            title: "Race on shared map",
            body: "Concurrent eviction deletes an active entry mid-flight.",
          },
          {
            path: "svc/a.ts",
            line: 2,
            severity: "warning",
            title: "Missing abort cleanup",
            body: "Listener stays attached when parent signal aborts early.",
          },
        ];
        if (ctx.model === "openai/gpt-5.4") {
          return reviewJson([
            ...sixMajority,
            {
              path: "svc/a.ts",
              line: 2,
              severity: "blocker",
              title: "Auth bypass blocker",
              body: "Critical auth bypass seen only by gpt-5.4.",
            },
          ]);
        }
        if (ctx.model === "anthropic/claude-opus-4-6") {
          return reviewJson([
            ...sixMajority,
            {
              path: "svc/a.ts",
              line: 2,
              severity: "blocker",
              title: "Anonymous token acceptance",
              body: "Unchecked session cookie lets unauthenticated caller proceed.",
            },
          ]);
        }
        return reviewJson(sixMajority);
      },
    };

    const produced = await produceReview(
      makeRequest(octokit, harness, makeCheckout(), {
        ensembleModels: [
          "openai/gpt-5.4",
          "anthropic/claude-opus-4-6",
          "google/gemini-2.5-pro",
        ],
        // Independent verifier outside the ensemble so all items route to the same verifier.
        verifyModel: "deepseek/deepseek-r1",
      }),
    );

    // 6 majority warnings + 1 promoted minority blocker (#6 preserved despite
    // out-of-shard duplicateOf: 0, #7 merged into #6 via in-shard duplicateOf: 6).
    expect(produced.inline).toHaveLength(7);
    expect(produced.inline.slice(0, 6).map((f) => f.severity)).toEqual([
      "warning",
      "warning",
      "warning",
      "warning",
      "warning",
      "warning",
    ]);
    expect(produced.inline[6]?.severity).toBe("blocker");
    expect(produced.inline[6]?.title).toBe("Auth bypass blocker");
    expect(produced.inline[6]?.consensus?.agreedModels).toEqual([
      "openai/gpt-5.4",
      "anthropic/claude-opus-4-6",
    ]);
    expect(produced.diagnostics.minorityDeduped).toBe(1);
    expect(produced.uncertain).toEqual([]);
  });

  it("carries pre-verify capped warnings for thread reconciliation so active open threads are not falsely resolved", async () => {
    const octokit = makeOctokit();
    const resolveMutations: unknown[] = [];
    // Simulate an already-open Loupe thread on svc/b.ts:2 matching the 2nd
    // warning that will fall below maxComments=1 before verification.
    octokit.graphql = vi
      .fn()
      .mockImplementation(async (query: string, vars: unknown) => {
        if (query.includes("resolveReviewThread")) {
          resolveMutations.push(vars);
          return { resolveReviewThread: { thread: { isResolved: true } } };
        }
        return {
          repository: {
            pullRequest: {
              reviewThreads: {
                nodes: [
                  {
                    id: "PRRT_open_capped_warning",
                    isResolved: false,
                    isOutdated: false,
                    viewerCanResolve: true,
                    path: "svc/b.ts",
                    line: 2,
                    originalLine: 2,
                    comments: {
                      nodes: [
                        {
                          databaseId: 501,
                          author: { login: "loupe" },
                          body: [
                            "#### 🟡 Unchecked index access",
                            "<sub>**Warning** · `code`</sub>",
                            "",
                            "items[0] returns undefined on empty array.",
                            "",
                            `<!-- loupe:code sha=${BASE_SHA} -->`,
                          ].join("\n"),
                        },
                      ],
                    },
                  },
                ],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        };
      });

    const verifyCalls: HarnessContext[] = [];
    const harness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          verifyCalls.push(ctx);
          return confirmAllInPrompt(ctx.userPrompt);
        }
        return reviewJson([
          {
            path: "svc/a.ts",
            line: 2,
            severity: "warning",
            title: "Trim on nullable input",
            body: "x.trim() throws on undefined input.",
          },
          {
            path: "svc/b.ts",
            line: 2,
            severity: "warning",
            title: "Unchecked index access",
            body: "items[0] returns undefined on empty array.",
          },
        ]);
      },
    };

    const result = await runReview(
      makeRequest(octokit, harness, makeCheckout(), {
        maxComments: 1,
      }),
    );

    // Only warning #1 hit the verifier; warning #2 was capped pre-verify, did
    // not leak into overflow, and kept its prior open thread from resolving.
    expect(verifyCalls).toHaveLength(1);
    expect(verifyCalls[0]?.userPrompt).toContain("Trim on nullable input");
    expect(verifyCalls[0]?.userPrompt).not.toContain("Unchecked index access");
    expect(result.inlineCount).toBe(1);
    expect(result.overflow).toHaveLength(0);
    expect(result.diagnostics.cappedDropped).toBe(1);
    expect(resolveMutations).toHaveLength(0);
  });

  it("includes same-batch duplicateOf guidance when two minority findings share a file disjoint from majority findings", async () => {
    const octokit = makeOctokit();
    const verifyCalls: HarnessContext[] = [];
    const harness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          verifyCalls.push(ctx);
          // #0 = majority warning on svc/a.ts
          // #1 = minority warning on svc/b.ts (gpt-5.4)
          // #2 = minority blocker on svc/b.ts (claude) duplicating #1
          return JSON.stringify({
            verdicts: [
              { index: 0, real: true },
              { index: 1, real: true },
              { index: 2, real: true, duplicateOf: 1 },
            ],
          });
        }
        const sharedA = {
          path: "svc/a.ts",
          line: 2,
          severity: "warning",
          title: "Trim nullable string",
          body: "x.trim() throws when x is undefined.",
        };
        if (ctx.model === "openai/gpt-5.4") {
          return reviewJson([
            sharedA,
            {
              path: "svc/b.ts",
              line: 2,
              severity: "warning",
              title: "Unchecked first element",
              body: "items[0] returns undefined when array is empty.",
            },
          ]);
        }
        if (ctx.model === "anthropic/claude-opus-4-6") {
          return reviewJson([
            sharedA,
            {
              path: "svc/b.ts",
              line: 2,
              severity: "blocker",
              title: "Crash on empty collection indexing",
              body: "Direct slot access fails downstream when collection has zero entries.",
            },
          ]);
        }
        return reviewJson([sharedA]);
      },
    };

    const produced = await produceReview(
      makeRequest(octokit, harness, makeCheckout(), {
        ensembleModels: [
          "openai/gpt-5.4",
          "anthropic/claude-opus-4-6",
          "google/gemini-2.5-pro",
        ],
        // Independent verifier outside the ensemble so every item can share 1 call.
        verifyModel: "deepseek/deepseek-r1",
      }),
    );

    expect(verifyCalls).toHaveLength(1);
    expect(verifyCalls[0]?.userPrompt).toContain(
      "earlier finding on the same file shown in this list",
    );
    expect(produced.inline).toHaveLength(2);
    expect(produced.inline[1]?.severity).toBe("blocker");
    expect(produced.diagnostics.minorityDeduped).toBe(1);
  });

  it("enforces author exclusion even when explicit verifyModel matches an ensemble leg or failover target", async () => {
    const octokit = makeOctokit();
    const verifyCalls: {
      model: string | undefined;
      fallbackModels?: readonly string[];
      userPrompt: string;
    }[] = [];
    const harness: Harness = {
      name: "pi",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          verifyCalls.push({
            model: ctx.model,
            fallbackModels: ctx.whipConfig?.fallbackModels,
            userPrompt: ctx.userPrompt,
          });
          return confirmAllInPrompt(ctx.userPrompt);
        }
        if (ctx.model === "litellm:gemini-4-neon") {
          return reviewJson([
            {
              path: "svc/a.ts",
              line: 2,
              severity: "blocker",
              title: "Neon solo blocker",
              body: "x.trim() throws when x is null.",
            },
          ]);
        }
        // Second ensemble leg reports a different file; simulates producer failover
        // onto litellm:gemini-4-neon on one leg if needed.
        return reviewJson([
          {
            path: "svc/b.ts",
            line: 2,
            severity: "warning",
            title: "Peer solo warning",
            body: "items[0] is undefined on empty array.",
          },
        ]);
      },
    };

    const produced = await produceReview(
      makeRequest(octokit, harness, makeCheckout(), {
        ensembleModels: ["litellm:gemini-4-neon", "openai/gpt-5.4"],
        verifyModel: "litellm:gemini-4-neon",
        whipConfig: {
          provider: {
            name: "p",
            baseUrl: "https://example.com/v1",
            apiKeyEnv: "TEST_KEY",
          },
          models: ["openai/gpt-5.4"],
          fallbackModels: [
            "litellm:gemini-4-neon",
            "anthropic/claude-opus-4-6",
          ],
        },
      }),
    );

    expect(produced.diagnostics.verify).toBe("passed");
    expect(verifyCalls).toHaveLength(2);
    const neonFindingVerify = verifyCalls.find((c) =>
      c.userPrompt.includes("Neon solo blocker"),
    );
    const peerFindingVerify = verifyCalls.find((c) =>
      c.userPrompt.includes("Peer solo warning"),
    );
    // Neon MUST NOT verify its own solo blocker; routed to independent peer openai/gpt-5.4.
    expect(neonFindingVerify?.model).toBe("openai/gpt-5.4");
    // Verifier fallbackModels must strip the batch author model (litellm:gemini-4-neon).
    expect(neonFindingVerify?.fallbackModels).toEqual([
      "anthropic/claude-opus-4-6",
    ]);
    // Peer solo warning is not authored by Neon, so explicit verifyModel (Neon) verifies it.
    expect(peerFindingVerify?.model).toBe("litellm:gemini-4-neon");
    expect(peerFindingVerify?.fallbackModels).toEqual([
      "litellm:gemini-4-neon",
      "anthropic/claude-opus-4-6",
    ]);
  });

  it("excludes author after producer failover onto explicit verifyModel and warns when no independent model exists", async () => {
    const octokit = makeOctokit();
    const verifyModels: (string | undefined)[] = [];
    const harness: Harness = {
      name: "pi",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          verifyModels.push(ctx.model);
          return confirmAllInPrompt(ctx.userPrompt);
        }
        // Single-model producer requested openai/gpt-5.4, but failed over to
        // litellm:gemini-4-neon (which equals explicit verifyModel).
        ctx.onResolvedModel?.("litellm:gemini-4-neon");
        return reviewJson([
          {
            path: "svc/a.ts",
            line: 2,
            severity: "warning",
            title: "Failover finding",
            body: "x.trim() throws on missing argument.",
          },
        ]);
      },
    };

    // With an independent fallback model available, routes away from self-verification.
    await produceReview(
      makeRequest(octokit, harness, makeCheckout(), {
        model: "openai/gpt-5.4",
        verifyModel: "litellm:gemini-4-neon",
        whipConfig: {
          provider: {
            name: "p",
            baseUrl: "https://example.com/v1",
            apiKeyEnv: "TEST_KEY",
          },
          models: ["openai/gpt-5.4"],
          fallbackModels: [
            "litellm:gemini-4-neon",
            "anthropic/claude-sonnet-4-6",
          ],
        },
      }),
    );
    expect(verifyModels).toEqual(["anthropic/claude-sonnet-4-6"]);

    // When literally no independent model exists, falls back with a warning.
    verifyModels.length = 0;
    const warnSpy = vi.fn();
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: warnSpy,
      error: vi.fn(),
      child: vi.fn(),
    } as unknown as Logger;
    (logger.child as ReturnType<typeof vi.fn>).mockReturnValue(logger);

    await produceReview(
      makeRequest(octokit, harness, makeCheckout(), {
        model: "litellm:gemini-4-neon",
        verifyModel: "litellm:gemini-4-neon",
        logger,
      }),
    );
    expect(verifyModels).toEqual(["litellm:gemini-4-neon"]);
    expect(warnSpy).toHaveBeenCalledWith(
      "No independent verifier model available; falling back to author model",
      expect.objectContaining({ verifierModel: "litellm:gemini-4-neon" }),
    );
  });

  it("honors explicit verifyMaxTurns instead of clamping to 6 while clamping when unset", async () => {
    const octokit = makeOctokit();
    const observedMaxTurns: (number | undefined)[] = [];
    const harness: Harness = {
      name: "pi",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          observedMaxTurns.push(ctx.maxTurns);
          return confirmAllInPrompt(ctx.userPrompt);
        }
        return reviewJson([
          {
            path: "svc/a.ts",
            line: 2,
            severity: "warning",
            title: "Nullable input",
            body: "x.trim() throws on null input.",
          },
        ]);
      },
    };

    // Unset verifyMaxTurns with maxTurns: 14 clamps verifier to 6.
    await produceReview(
      makeRequest(octokit, harness, makeCheckout(), {
        maxTurns: 14,
      }),
    );
    // Explicit verifyMaxTurns: 10 is honored directly without clamping to 6.
    await produceReview(
      makeRequest(octokit, harness, makeCheckout(), {
        maxTurns: 14,
        verifyMaxTurns: 10,
      }),
    );
    expect(observedMaxTurns).toEqual([6, 10]);
  });

  it("preserves per-shard resolved fallback model provenance on findings and agreedModels", async () => {
    const octokit = makeOctokit();
    const verifyCalls: { model: string | undefined; userPrompt: string }[] = [];
    const harness: Harness = {
      name: "pi",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          verifyCalls.push({ model: ctx.model, userPrompt: ctx.userPrompt });
          return confirmAllInPrompt(ctx.userPrompt);
        }
        if (ctx.model === "openai/gpt-5.4") {
          // Shard covering svc/b.ts falls back to fallback/model-x; shard covering svc/a.ts stays on gpt-5.4.
          if (
            ctx.userPrompt.includes("svc/b.ts") &&
            !ctx.userPrompt.includes("Review shard 1/")
          ) {
            ctx.onResolvedModel?.("fallback/model-x");
            return reviewJson([
              {
                path: "svc/b.ts",
                line: 2,
                severity: "warning",
                title: "Shard fallback bug",
                body: "items[0] returns undefined when array is empty.",
              },
            ]);
          }
          if (
            ctx.userPrompt.includes("svc/a.ts") &&
            ctx.userPrompt.includes("Review shard 1/")
          ) {
            ctx.onResolvedModel?.("openai/gpt-5.4");
            return reviewJson([
              {
                path: "svc/a.ts",
                line: 2,
                severity: "warning",
                title: "Shard primary bug",
                body: "x.trim() throws when x is undefined.",
              },
            ]);
          }
          return reviewJson([]);
        }
        return reviewJson([]);
      },
    };

    const produced = await produceReview(
      makeRequest(octokit, harness, makeCheckout(), {
        ensembleModels: ["openai/gpt-5.4", "anthropic/claude-opus-4-6"],
        verifyModel: "fallback/model-x",
        sharding: {
          maxFiles: 1,
          maxDiffChars: 10,
          maxShards: 3,
          concurrency: 2,
        },
      }),
    );

    const shardFallbackFinding = produced.inline.find(
      (f) => f.title === "Shard fallback bug",
    );
    expect(shardFallbackFinding?.model).toBe("fallback/model-x");
    expect(shardFallbackFinding?.consensus?.agreedModels).toEqual([
      "fallback/model-x",
    ]);
    // Because shard fallback finding originated from fallback/model-x (same as verifyModel),
    // author exclusion routes its verification to an independent peer!
    const fallbackVerify = verifyCalls.find((c) =>
      c.userPrompt.includes("Shard fallback bug"),
    );
    expect(fallbackVerify?.model).not.toBe("fallback/model-x");
  });

  it("enforces compactionMaxTokensOverride over ensemble leg compactionMaxTokens", async () => {
    const octokit = makeOctokit();
    const observedByModel = new Map<string, number | undefined>();
    const harness: Harness = {
      name: "pi",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (ctx.model) observedByModel.set(ctx.model, ctx.compactionMaxTokens);
        return reviewJson([]);
      },
    };

    await produceReview(
      makeRequest(octokit, harness, makeCheckout(), {
        verify: false,
        compactionMaxTokens: 80_000,
        compactionMaxTokensOverride: 25_000,
        ensembleModels: [
          { model: "openai/gpt-5.4", compactionMaxTokens: 120_000 },
          { model: "anthropic/claude-opus-4-6" },
        ],
      }),
    );
    expect(observedByModel.get("openai/gpt-5.4")).toBe(25_000);
    expect(observedByModel.get("anthropic/claude-opus-4-6")).toBe(25_000);

    observedByModel.clear();
    await produceReview(
      makeRequest(octokit, harness, makeCheckout(), {
        verify: false,
        compactionMaxTokens: 80_000,
        ensembleModels: [
          { model: "openai/gpt-5.4", compactionMaxTokens: 120_000 },
          { model: "anthropic/claude-opus-4-6" },
        ],
      }),
    );
    expect(observedByModel.get("openai/gpt-5.4")).toBe(120_000);
    expect(observedByModel.get("anthropic/claude-opus-4-6")).toBe(80_000);
  });

  it("prefers an independent fallback model over a same-model different-reasoning peer leg for verification", async () => {
    const octokit = makeOctokit();
    const verifyModels: (string | undefined)[] = [];
    const harness: Harness = {
      name: "pi",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          verifyModels.push(ctx.model);
          return confirmAllInPrompt(ctx.userPrompt);
        }
        if (ctx.reasoning === "high") {
          return reviewJson([
            {
              path: "svc/a.ts",
              line: 2,
              severity: "warning",
              title: "Solo high-reasoning bug",
              body: "x.trim() throws when x is undefined.",
            },
          ]);
        }
        return reviewJson([]);
      },
    };

    await produceReview(
      makeRequest(octokit, harness, makeCheckout(), {
        ensembleModels: [
          { model: "openai/gpt-5.4", reasoning: "high" },
          { model: "openai/gpt-5.4", reasoning: "low" },
        ],
        verifyModel: "openai/gpt-5.4",
        whipConfig: {
          provider: {
            name: "p",
            baseUrl: "https://example.com/v1",
            apiKeyEnv: "TEST_KEY",
          },
          models: ["openai/gpt-5.4"],
          fallbackModels: ["anthropic/claude-opus-4-6"],
        },
      }),
    );

    expect(verifyModels).toEqual(["anthropic/claude-opus-4-6"]);
  });

  it("excludes concern author models from verifier fallbackModels on both primary and fallback verify calls", async () => {
    const octokit = makeOctokit();
    const seenVerifyFallbacks: {
      model: string | undefined;
      fallbacks: readonly string[] | undefined;
    }[] = [];
    let verifyAttempt = 0;
    const harness: Harness = {
      name: "pi",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          verifyAttempt += 1;
          seenVerifyFallbacks.push({
            model: ctx.model,
            fallbacks: ctx.whipConfig?.fallbackModels,
          });
          // Fail the first verifier target (including its retry) so panel fallback runs.
          if (ctx.model === "anthropic/claude-opus-4-6") {
            throw new Error("transient verifier outage");
          }
          return JSON.stringify({
            verdicts: [],
            concernVerdicts: [{ id: 1, real: true, reason: "confirmed" }],
          });
        }
        if (ctx.model === "openai/gpt-5.4") {
          return JSON.stringify({
            summary: "found concern",
            findings: [],
            concerns: [
              {
                title: "Missing migration rollback",
                detail: "Schema change drops column without rollback path.",
                severity: "warning",
              },
            ],
            highlights: [],
          });
        }
        return reviewJson([]);
      },
    };

    const produced = await produceReview(
      makeRequest(octokit, harness, makeCheckout(), {
        ensembleModels: [
          "openai/gpt-5.4",
          "anthropic/claude-opus-4-6",
          "google/gemini-4-neon",
        ],
        verifyModel: "anthropic/claude-opus-4-6",
        whipConfig: {
          provider: {
            name: "p",
            baseUrl: "https://example.com/v1",
            apiKeyEnv: "TEST_KEY",
          },
          models: ["openai/gpt-5.4"],
          fallbackModels: ["openai/gpt-5.4", "xai/grok-4"],
        },
      }),
    );

    expect(verifyAttempt).toBeGreaterThanOrEqual(2);
    // Primary verifier (claude-opus-4-6) and panel fallback verifier (gemini-4-neon)
    // must both exclude concern author openai/gpt-5.4 from fallbackModels.
    const primarySeen = seenVerifyFallbacks.find(
      (c) => c.model === "anthropic/claude-opus-4-6",
    );
    const panelFallbackSeen = seenVerifyFallbacks.find(
      (c) => c.model === "google/gemini-4-neon",
    );
    expect(primarySeen?.fallbacks).toEqual(["xai/grok-4"]);
    expect(panelFallbackSeen?.fallbacks).toEqual(["xai/grok-4"]);
    expect(produced.review.concerns).toHaveLength(1);
  });

  it("preserves configured 4-model quorum and <=1.0 agreement when shard 1 falls back to another panel model", async () => {
    // Part A: 4-model sharded panel [A, B, C, D]; leg B falls back to A on shard 1 and runs as B on shard 2.
    // A 2-model blocker (B + C) on shard 2 MUST remain uncertain (2/4, threshold 3), never promoted as 2/3.
    const octokit4 = makeOctokit();
    const shard2Blocker = {
      path: "svc/b.ts",
      line: 2,
      severity: "blocker" as const,
      title: "Shard 2 two-of-four blocker",
      body: "items[0] crashes when array is empty.",
    };
    const harness4: Harness = {
      name: "pi",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (ctx.model === "anthropic/claude-opus-4-6") {
          if (ctx.userPrompt.includes("Review shard 1/")) {
            ctx.onResolvedModel?.("openai/gpt-5.4");
            return reviewJson([]);
          }
          ctx.onResolvedModel?.("anthropic/claude-opus-4-6");
          return reviewJson([shard2Blocker]);
        }
        if (ctx.model === "google/gemini-4-neon") {
          ctx.onResolvedModel?.("google/gemini-4-neon");
          return ctx.userPrompt.includes("svc/b.ts") &&
            !ctx.userPrompt.includes("Review shard 1/")
            ? reviewJson([shard2Blocker])
            : reviewJson([]);
        }
        ctx.onResolvedModel?.(ctx.model ?? "unknown");
        return reviewJson([]);
      },
    };
    const produced4 = await produceReview(
      makeRequest(octokit4, harness4, makeCheckout(), {
        verify: false,
        ensembleModels: [
          "openai/gpt-5.4",
          "anthropic/claude-opus-4-6",
          "google/gemini-4-neon",
          "xai/grok-4",
        ],
        sharding: {
          maxFiles: 1,
          maxDiffChars: 10,
          maxShards: 3,
          concurrency: 2,
        },
      }),
    );
    expect(produced4.inline).toHaveLength(0);
    const uncertainBlocker = produced4.uncertain.find(
      (f) => f.title === "Shard 2 two-of-four blocker",
    );
    expect(uncertainBlocker).toBeDefined();
    expect(uncertainBlocker?.consensus?.panelModels).toHaveLength(4);
    expect(uncertainBlocker?.consensus?.agreedModels).toEqual([
      "anthropic/claude-opus-4-6",
      "google/gemini-4-neon",
    ]);
    expect(uncertainBlocker?.consensus?.agreement).toBe(0.5);

    // Part B: 2-model sharded panel [A, B]; leg B falls back to A on shard 1 and runs as B on shard 2.
    // On shard 2, agreement between A and B MUST be 1.0 (2/2), never 2.0 (200%).
    const octokit2 = makeOctokit();
    const harness2: Harness = {
      name: "pi",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (ctx.model === "anthropic/claude-opus-4-6") {
          if (ctx.userPrompt.includes("Review shard 1/")) {
            ctx.onResolvedModel?.("openai/gpt-5.4");
            return reviewJson([]);
          }
          ctx.onResolvedModel?.("anthropic/claude-opus-4-6");
          return reviewJson([shard2Blocker]);
        }
        ctx.onResolvedModel?.("openai/gpt-5.4");
        return ctx.userPrompt.includes("svc/b.ts") &&
          !ctx.userPrompt.includes("Review shard 1/")
          ? reviewJson([shard2Blocker])
          : reviewJson([]);
      },
    };
    const produced2 = await produceReview(
      makeRequest(octokit2, harness2, makeCheckout(), {
        verify: false,
        ensembleModels: ["openai/gpt-5.4", "anthropic/claude-opus-4-6"],
        sharding: {
          maxFiles: 1,
          maxDiffChars: 10,
          maxShards: 3,
          concurrency: 2,
        },
      }),
    );
    expect(produced2.inline).toHaveLength(1);
    expect(produced2.inline[0]?.consensus?.panelModels).toEqual([
      "openai/gpt-5.4",
      "anthropic/claude-opus-4-6",
    ]);
    expect(produced2.inline[0]?.consensus?.agreement).toBe(1);

    // Part C: Unsharded 4-model panel where leg B completely falls back to A still keeps quorum at 3/4.
    const octokitUnsharded = makeOctokit();
    const unshardedBlocker = {
      path: "svc/a.ts",
      line: 2,
      severity: "blocker" as const,
      title: "Unsharded two-of-four blocker",
      body: "x.trim() throws when x is null.",
    };
    const harnessUnsharded: Harness = {
      name: "pi",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (ctx.model === "anthropic/claude-opus-4-6") {
          ctx.onResolvedModel?.("openai/gpt-5.4");
          return reviewJson([]);
        }
        if (
          ctx.model === "google/gemini-4-neon" ||
          ctx.model === "xai/grok-4"
        ) {
          ctx.onResolvedModel?.(ctx.model);
          return reviewJson([unshardedBlocker]);
        }
        ctx.onResolvedModel?.("openai/gpt-5.4");
        return reviewJson([]);
      },
    };
    const producedUnsharded = await produceReview(
      makeRequest(octokitUnsharded, harnessUnsharded, makeCheckout(), {
        verify: false,
        sharding: false,
        ensembleModels: [
          "openai/gpt-5.4",
          "anthropic/claude-opus-4-6",
          "google/gemini-4-neon",
          "xai/grok-4",
        ],
      }),
    );
    expect(producedUnsharded.inline).toHaveLength(0);
    expect(producedUnsharded.uncertain).toHaveLength(1);
    expect(producedUnsharded.uncertain[0]?.consensus?.panelModels).toHaveLength(
      4,
    );
    expect(producedUnsharded.uncertain[0]?.consensus?.agreement).toBe(0.5);
  });

  it("rejects verifier verdicts when failover resolves to a finding author model and passes excludedFallbackModels to the harness", async () => {
    const octokit = makeOctokit();
    const seenExcluded: (readonly string[] | undefined)[] = [];
    const seenVerifyModels: (string | undefined)[] = [];
    const harness: Harness = {
      name: "pi",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          seenExcluded.push(ctx.excludedFallbackModels);
          seenVerifyModels.push(ctx.model);
          if (ctx.model === "anthropic/claude-opus-4-6") {
            // Simulate a harness/proxy failover that landed back on the finding's author.
            ctx.onResolvedModel?.("openai/gpt-5.4");
            return confirmAllInPrompt(ctx.userPrompt);
          }
          // Independent 1-hop fallback verifier rejects the false positive.
          ctx.onResolvedModel?.(ctx.model ?? "google/gemini-4-neon");
          return JSON.stringify({
            verdicts: [{ index: 0, real: false, reason: "false positive" }],
          });
        }
        if (ctx.model === "openai/gpt-5.4") {
          ctx.onResolvedModel?.("openai/gpt-5.4");
          return reviewJson([
            {
              path: "svc/a.ts",
              line: 2,
              severity: "blocker",
              title: "Author-only blocker",
              body: "x.trim() throws when x is null.",
            },
          ]);
        }
        ctx.onResolvedModel?.(ctx.model ?? "unknown");
        return reviewJson([]);
      },
    };

    // Case 1: 3-model panel; primary verifier fails over to author openai/gpt-5.4 -> core rejects self-verdict
    // and falls back to independent peer google/gemini-4-neon, which refutes it.
    const produced3 = await produceReview(
      makeRequest(octokit, harness, makeCheckout(), {
        ensembleModels: [
          "openai/gpt-5.4",
          "anthropic/claude-opus-4-6",
          "google/gemini-4-neon",
        ],
        verifyModel: "anthropic/claude-opus-4-6",
      }),
    );
    expect(seenExcluded[0]).toContain("openai/gpt-5.4");
    expect(seenVerifyModels).toEqual([
      "anthropic/claude-opus-4-6",
      "google/gemini-4-neon",
    ]);
    expect(produced3.inline).toHaveLength(0);

    // Case 2: 2-model panel with no other independent verifier -> self-verdict is rejected,
    // NEVER promoted as verifiedMinority:true and NEVER attributed verifiedBy: openai/gpt-5.4.
    const octokit2 = makeOctokit();
    const produced2 = await produceReview(
      makeRequest(octokit2, harness, makeCheckout(), {
        ensembleModels: ["openai/gpt-5.4", "anthropic/claude-opus-4-6"],
        verifyModel: "anthropic/claude-opus-4-6",
      }),
    );
    expect(produced2.diagnostics.verify).toBe("invalid");
    for (const f of [...produced2.inline, ...produced2.uncertain]) {
      expect(f.verifiedBy).not.toBe("openai/gpt-5.4");
      expect(f.consensus?.verifiedMinority).not.toBe(true);
    }
  });

  it("never selects the original author leg on retry when a same-model peer fell back to another model", async () => {
    const octokit = makeOctokit();
    const verifyCalls: {
      model: string | undefined;
      reasoning: string | undefined;
    }[] = [];

    const harness: Harness = {
      name: "pi",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (ctx.phase?.startsWith("verify")) {
          verifyCalls.push({ model: ctx.model, reasoning: ctx.reasoning });
          if (ctx.model === "anthropic/claude-opus-4-6") {
            throw new Error("verifier unavailable");
          }
          ctx.onResolvedModel?.(ctx.model ?? "openai/gpt-5.4");
          return confirmAllInPrompt(ctx.userPrompt);
        }
        // A@high emits a minority blocker; A@low falls back to B@low; B@low emits nothing.
        if (ctx.model === "openai/gpt-5.4" && ctx.reasoning === "high") {
          ctx.onResolvedModel?.("openai/gpt-5.4");
          return reviewJson([
            {
              path: "svc/a.ts",
              line: 2,
              severity: "blocker",
              title: "Minority blocker from A@high",
              body: "x.trim() throws when x is null.",
            },
          ]);
        }
        ctx.onResolvedModel?.("anthropic/claude-opus-4-6");
        return reviewJson([]);
      },
    };

    const produced = await produceReview(
      makeRequest(octokit, harness, makeCheckout(), {
        ensembleModels: [
          { model: "openai/gpt-5.4", reasoning: "high" },
          { model: "openai/gpt-5.4", reasoning: "low" },
          { model: "anthropic/claude-opus-4-6", reasoning: "low" },
        ],
      }),
    );

    // Verification must never retry on the original author A@high; the unverified
    // minority blocker stays downgraded to an unverified warning instead of being
    // self-confirmed as a blocker.
    expect(
      verifyCalls.some(
        (c) => c.model === "openai/gpt-5.4" && c.reasoning === "high",
      ),
    ).toBe(false);
    expect(produced.inline).toHaveLength(1);
    expect(produced.inline[0]?.severity).toBe("warning");
    expect(produced.inline[0]?.verifiedBy).toBeUndefined();
    expect(produced.inline[0]?.consensus?.verifiedMinority).toBeUndefined();
  });

  it("accepts ordinary single-model verification when both model and verifyModel are unset", async () => {
    const octokit = makeOctokit();
    const harness: Harness = {
      name: "pi",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        // Harness uses its own default model for both passes without failover.
        ctx.onResolvedModel?.("openai/gpt-5.4");
        if (ctx.phase?.startsWith("verify")) {
          return JSON.stringify({
            verdicts: [{ index: 0, real: false, reason: "false positive" }],
          });
        }
        return reviewJson([
          {
            path: "svc/a.ts",
            line: 2,
            severity: "blocker",
            title: "False positive blocker",
            body: "x.trim() throws when x is null.",
          },
        ]);
      },
    };

    const produced = await produceReview(
      makeRequest(octokit, harness, makeCheckout(), {
        model: undefined,
        verifyModel: undefined,
      }),
    );

    expect(produced.diagnostics.verify).toBe("passed");
    expect(produced.inline).toHaveLength(0);
  });

  it("rejects verifier JSON repair verdicts when repair fails over to the finding author model", async () => {
    const octokit = makeOctokit();
    const harness: Harness = {
      name: "pi",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (ctx.phase?.endsWith(":repair")) {
          // JSON repair failed over to the finding author and dropped its own finding.
          ctx.onResolvedModel?.("openai/gpt-5.4");
          return JSON.stringify({
            verdicts: [{ index: 0, real: false, reason: "author self-drop" }],
          });
        }
        if (ctx.phase?.startsWith("verify")) {
          ctx.onResolvedModel?.("anthropic/claude-opus-4-6");
          return "not valid json { verdicts: [";
        }
        ctx.onResolvedModel?.("openai/gpt-5.4");
        return reviewJson([
          {
            path: "svc/a.ts",
            line: 2,
            severity: "blocker",
            title: "Confirmed auth bypass",
            body: "x.trim() throws when x is null.",
          },
        ]);
      },
    };

    const produced = await produceReview(
      makeRequest(octokit, harness, makeCheckout(), {
        model: "openai/gpt-5.4",
        verifyModel: "anthropic/claude-opus-4-6",
      }),
    );

    expect(produced.diagnostics.verify).toBe("invalid");
    expect(produced.inline).toHaveLength(1);
    expect(produced.inline[0]?.verifiedBy).toBeUndefined();
  });

  it("never lets A@high verify its own blocker on retry after a peer leg falls back to A@low on one shard only", async () => {
    const octokit = makeOctokit();
    const verifyCalls: {
      model: string | undefined;
      reasoning: string | undefined;
      prompt: string;
    }[] = [];

    const harness: Harness = {
      name: "pi",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (ctx.phase?.startsWith("verify")) {
          verifyCalls.push({
            model: ctx.model,
            reasoning: ctx.reasoning,
            prompt: ctx.userPrompt,
          });
          if (ctx.model === "anthropic/claude-opus-4-6") {
            throw new Error("explicit verifier unavailable");
          }
          ctx.onResolvedModel?.(ctx.model ?? "openai/gpt-5.4");
          return confirmAllInPrompt(ctx.userPrompt);
        }
        const isShard1 = ctx.userPrompt.includes("Review shard 1/");
        const isShard2 = ctx.userPrompt.includes("Review shard 2/");
        if (ctx.model === "openai/gpt-5.4" && ctx.reasoning === "high") {
          ctx.onResolvedModel?.("openai/gpt-5.4");
          return isShard2
            ? reviewJson([
                {
                  path: "svc/b.ts",
                  line: 2,
                  severity: "blocker",
                  title: "Minority blocker authored by A@high",
                  body: "items[0] returns undefined when items is empty.",
                },
              ])
            : reviewJson([]);
        }
        // Peer B@low falls back to A on shard 1 only (so mergeEnsemble qualifies
        // A findings as A@high / A@low) and runs as B on shards 2 and 3.
        if (isShard1) {
          ctx.onResolvedModel?.("openai/gpt-5.4");
          return reviewJson([
            {
              path: "svc/a.ts",
              line: 2,
              severity: "warning",
              title: "Shard warning from fallback A@low",
              body: "x.trim() may throw on null.",
            },
          ]);
        }
        ctx.onResolvedModel?.("anthropic/claude-opus-4-6");
        return reviewJson([]);
      },
    };

    const produced = await produceReview(
      makeRequest(octokit, harness, makeCheckout(), {
        ensembleModels: [
          { model: "openai/gpt-5.4", reasoning: "high" },
          { model: "anthropic/claude-opus-4-6", reasoning: "low" },
        ],
        verifyModel: "anthropic/claude-opus-4-6",
        sharding: {
          maxFiles: 1,
          maxDiffChars: 10,
          maxShards: 3,
          concurrency: 2,
        },
      }),
    );

    // Retry must never dispatch A@high to verify its own blocker.
    expect(
      verifyCalls.some(
        (c) =>
          c.model === "openai/gpt-5.4" &&
          c.reasoning === "high" &&
          c.prompt.includes("Minority blocker authored by A@high"),
      ),
    ).toBe(false);
    const shard2Finding = produced.inline.find((f) =>
      f.title?.includes("Minority blocker authored by A@high"),
    );
    expect(shard2Finding?.severity).toBe("warning");
    expect(shard2Finding?.verifiedBy).toBeUndefined();
    expect(shard2Finding?.consensus?.verifiedMinority).toBeUndefined();
  });
});

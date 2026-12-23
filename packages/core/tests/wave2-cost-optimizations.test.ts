import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Harness, HarnessContext } from "@loupe/harness";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createReviewRunCache,
  produceReview,
  retainCanonicalDiffFile,
  type Finding,
  type PullContext,
  type PullHistory,
} from "../src/index";
import { buildVerifyUserPromptParts } from "../src/prompt";

function makeLogger() {
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(),
  };
  logger.child.mockReturnValue(logger);
  return logger;
}

const tempDirs: string[] = [];

function makeWorkdir(): string {
  const dir = mkdtempSync(join(tmpdir(), "loupe-wave2-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const stubOctokit = {} as never;
const baseRef = { owner: "acme", repo: "app", pull_number: 42 };
const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);

function makeHistory(): PullHistory {
  return {
    self: "loupe[bot]",
    issueComments: [],
    reviews: Promise.resolve([]),
  };
}

function makePull(): PullContext {
  return {
    title: "Wave-2 cost optimization test PR",
    description: "Touches both src and docs.",
    baseSha,
    headSha,
    files: [
      {
        path: "src/app.ts",
        patch: [
          "@@ -1,4 +1,6 @@",
          " export function calc(x: number) {",
          "+  const next = x + 1;",
          "+  if (next < 0) return 0;",
          "   return x;",
          " }",
        ].join("\n"),
      },
      {
        path: "docs/guide.md",
        patch: [
          "@@ -1,2 +1,4 @@",
          " # Guide",
          "+Updated section for calc.",
          "+More details.",
        ].join("\n"),
      },
    ],
    filesTruncated: false,
    headPaths: new Set(["src/app.ts", "docs/guide.md"]),
  };
}

describe("Wave-2 PR-canonical sharedPrefix and canonical diff lease", () => {
  it("produces byte-identical sharedPrefix and pr.diff path across differently-scoped reviewers while keeping scope in tail", async () => {
    const workdir = makeWorkdir();
    writeFileSync(
      join(workdir, "src-placeholder.txt"),
      "placeholder\n",
      "utf8",
    );
    const logger = makeLogger();
    const pull = makePull();
    const runCache = createReviewRunCache();
    const canonicalLease = retainCanonicalDiffFile(
      pull.files,
      logger,
      runCache,
    );
    const captured = new Map<string, HarnessContext>();

    const harness: Harness = {
      name: "pi",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        const isDocs = ctx.userPrompt.includes("Review docs accuracy only.");
        captured.set(isDocs ? "docs" : "code", ctx);
        return JSON.stringify({
          summary: "Clean.",
          findings: [],
          concerns: [],
        });
      },
    };

    try {
      // Run sequentially too, proving retainCanonicalDiffFile survives caller
      // finally blocks until runCache.dispose() is called.
      await produceReview({
        octokit: stubOctokit,
        ref: baseRef,
        prefetchedPull: pull,
        prefetchedHistory: makeHistory(),
        prefetchedResolved: [],
        harness,
        harnessEnv: {},
        conventionPaths: [],
        workdir,
        verifiedHeadSha: headSha,
        model: "openai/gpt-6.2-sol",
        reviewerName: "code",
        guidance: "Review TypeScript logic bugs only.",
        include: ["src/**"],
        verify: false,
        hotspots: false,
        inlineDiffMaxChars: 0,
        promptLayout: "shared-prefix",
        prewarmPrefix: false,
        canonicalFiles: pull.files,
        canonicalDiffPath: canonicalLease.path,
        runCache,
        logger,
      });

      expect(existsSync(canonicalLease.path)).toBe(true);

      await produceReview({
        octokit: stubOctokit,
        ref: baseRef,
        prefetchedPull: pull,
        prefetchedHistory: makeHistory(),
        prefetchedResolved: [],
        harness,
        harnessEnv: {},
        conventionPaths: [],
        workdir,
        verifiedHeadSha: headSha,
        model: "openai/gpt-6.2-sol",
        reviewerName: "docs",
        guidance: "Review docs accuracy only.",
        include: ["docs/**"],
        verify: false,
        hotspots: false,
        inlineDiffMaxChars: 0,
        promptLayout: "shared-prefix",
        prewarmPrefix: false,
        canonicalFiles: pull.files,
        canonicalDiffPath: canonicalLease.path,
        runCache,
        logger,
      });

      const codeCtx = captured.get("code")!;
      const docsCtx = captured.get("docs")!;
      expect(codeCtx).toBeDefined();
      expect(docsCtx).toBeDefined();
      expect(codeCtx.systemPrompt).toBe(docsCtx.systemPrompt);

      const codePrefix = codeCtx.userPrompt.slice(
        0,
        codeCtx.sharedUserPrefixLength ?? 0,
      );
      const docsPrefix = docsCtx.userPrompt.slice(
        0,
        docsCtx.sharedUserPrefixLength ?? 0,
      );
      expect(codePrefix.length).toBeGreaterThan(0);
      expect(codePrefix).toBe(docsPrefix);
      expect(codePrefix).toContain(canonicalLease.path);
      expect(codePrefix).not.toContain("In-scope files for this reviewer:");
      expect(codePrefix).not.toContain("<reviewer-instructions>");

      const codeTail = codeCtx.userPrompt.slice(
        codeCtx.sharedUserPrefixLength ?? 0,
      );
      const docsTail = docsCtx.userPrompt.slice(
        docsCtx.sharedUserPrefixLength ?? 0,
      );
      expect(codeTail).toContain("In-scope files for this reviewer:");
      expect(codeTail).toContain("src/app.ts");
      expect(codeTail).not.toContain("- docs/guide.md");
      expect(docsTail).toContain("In-scope files for this reviewer:");
      expect(docsTail).toContain("docs/guide.md");
      expect(docsTail).not.toContain("- src/app.ts");
    } finally {
      runCache.dispose?.();
    }

    expect(existsSync(canonicalLease.path)).toBe(false);
  });
});

describe("Wave-2 cache-aligned verify prompt and no /retry cache bust", () => {
  it("keeps buildVerifyUserPromptParts sharedPrefix byte-identical when confirmedNote or duplicate count change", () => {
    const pull = makePull();
    const candidate: Finding = {
      path: "src/app.ts",
      line: 2,
      severity: "warning",
      title: "Unused next variable",
      body: "next is computed and ignored.",
    };
    const confirmed: Finding = {
      path: "src/app.ts",
      line: 3,
      severity: "blocker",
      title: "Already confirmed bug",
      body: "Confirmed elsewhere.",
    };

    const partsA = buildVerifyUserPromptParts([candidate], pull.files, {
      title: pull.title,
      description: pull.description,
      diffPath: "/tmp/canonical/pr.diff",
    });
    const partsB = buildVerifyUserPromptParts([candidate], pull.files, {
      title: pull.title,
      description: pull.description,
      diffPath: "/tmp/canonical/pr.diff",
      confirmedFindings: [confirmed],
    });
    const partsC = buildVerifyUserPromptParts([candidate], pull.files, {
      title: pull.title,
      description: pull.description,
      diffPath: "/tmp/canonical/pr.diff",
      sameBatchDuplicateReferences: true,
    });

    expect(partsA.sharedPrefixLength).toBeGreaterThan(0);
    expect(partsA.prompt.slice(0, partsA.sharedPrefixLength)).toBe(
      partsB.prompt.slice(0, partsB.sharedPrefixLength),
    );
    expect(partsA.prompt.slice(0, partsA.sharedPrefixLength)).toBe(
      partsC.prompt.slice(0, partsC.sharedPrefixLength),
    );
    expect(partsB.sharedPrefix).not.toContain("Already confirmed bug");
    expect(partsB.tail).toContain("Already confirmed bug");
    expect(partsC.sharedPrefix).not.toContain("duplicateOf");
    expect(partsC.tail).toContain("duplicateOf");
  });

  it("reuses the exact verify cacheKey (no /retry suffix) with sharedCacheKey and sharedUserPrefixLength on pi retry", async () => {
    const workdir = makeWorkdir();
    const pull = makePull();
    const verifyCalls: HarnessContext[] = [];
    let verifyAttempt = 0;

    const harness: Harness = {
      name: "pi",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (ctx.phase?.startsWith("verify")) {
          verifyCalls.push(ctx);
          verifyAttempt++;
          if (verifyAttempt === 1) {
            return "";
          }
          return JSON.stringify({
            verdicts: [{ index: 0, real: true, reason: "Verified on retry" }],
          });
        }
        return JSON.stringify({
          summary: "Found issue.",
          findings: [
            {
              path: "src/app.ts",
              line: 2,
              severity: "warning",
              title: "Ignored computed value",
              body: "next is never returned.",
            },
          ],
          concerns: [],
        });
      },
    };

    const produced = await produceReview({
      octokit: stubOctokit,
      ref: baseRef,
      prefetchedPull: pull,
      prefetchedHistory: makeHistory(),
      prefetchedResolved: [],
      harness,
      harnessEnv: {},
      conventionPaths: [],
      workdir,
      verifiedHeadSha: headSha,
      model: "openai/gpt-6.2-sol",
      verify: true,
      verifyModel: "openai/gpt-6.3-astra",
      hotspots: false,
      promptLayout: "shared-prefix",
      prewarmPrefix: false,
      logger: makeLogger(),
    });

    expect(produced.inline).toHaveLength(1);
    // Filter out any JSON repair call (which carries /repair), checking the
    // initial verify call + retry verify call.
    const shardVerifyCalls = verifyCalls.filter(
      (c) => !c.cacheKey?.includes("/repair"),
    );
    expect(shardVerifyCalls.length).toBeGreaterThanOrEqual(2);
    const firstKey = shardVerifyCalls[0]!.cacheKey;
    expect(firstKey).toBeTruthy();
    expect(firstKey).not.toContain("/retry");
    expect(shardVerifyCalls[0]!.sharedCacheKey).toBe(true);
    expect(shardVerifyCalls[0]!.sharedUserPrefixLength).toBeGreaterThan(0);

    const retryCall = shardVerifyCalls[1]!;
    expect(retryCall.cacheKey).toBe(firstKey);
    expect(retryCall.cacheKey).not.toContain("/retry");
    expect(retryCall.sharedCacheKey).toBe(true);
  });
});

describe("Wave-2 verifyRouting cross-family-non-blockers and skipUnanimousVerifyForNonBlockers", () => {
  it("routes minority non-blockers to a different ensemble family while always routing blockers to verifyModel", async () => {
    const workdir = makeWorkdir();
    const pull = makePull();
    const verifyCalls: { model: string | undefined; prompt: string }[] = [];

    const harness: Harness = {
      name: "pi",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (ctx.phase?.startsWith("verify")) {
          verifyCalls.push({ model: ctx.model, prompt: ctx.userPrompt });
          const count = (ctx.userPrompt.match(/^#\d+\s+\[/gm) ?? []).length;
          return JSON.stringify({
            verdicts: Array.from({ length: count }, (_, index) => ({
              index,
              real: true,
              reason: "Confirmed",
            })),
          });
        }
        if (ctx.model === "google/gemini-4-neon") {
          return JSON.stringify({
            summary: "Neon review.",
            findings: [
              {
                path: "src/app.ts",
                line: 2,
                severity: "warning",
                title: "Neon-only warning",
                body: "Flagged only by neon.",
              },
              {
                path: "src/app.ts",
                line: 3,
                severity: "blocker",
                title: "Neon-only blocker",
                body: "Critical issue flagged by neon.",
              },
            ],
            concerns: [],
          });
        }
        return JSON.stringify({
          summary: "Sol review.",
          findings: [
            {
              path: "docs/guide.md",
              line: 2,
              severity: "warning",
              title: "Sol-only warning",
              body: "Flagged only by sol.",
            },
          ],
          concerns: [],
        });
      },
    };

    const produced = await produceReview({
      octokit: stubOctokit,
      ref: baseRef,
      prefetchedPull: pull,
      prefetchedHistory: makeHistory(),
      prefetchedResolved: [],
      harness,
      harnessEnv: {},
      conventionPaths: [],
      workdir,
      verifiedHeadSha: headSha,
      ensembleModels: ["google/gemini-4-neon", "openai/gpt-6.2-sol"],
      verify: true,
      verifyModel: "openai/gpt-6.3-astra",
      verifyRouting: "cross-family-non-blockers",
      hotspots: false,
      prewarmPrefix: false,
      logger: makeLogger(),
    });

    expect(produced.inline).toHaveLength(3);
    const neonWarningCall = verifyCalls.find((c) =>
      c.prompt.includes("Neon-only warning"),
    );
    const solWarningCall = verifyCalls.find((c) =>
      c.prompt.includes("Sol-only warning"),
    );
    const blockerCall = verifyCalls.find((c) =>
      c.prompt.includes("Neon-only blocker"),
    );

    expect(neonWarningCall?.model).toBe("openai/gpt-6.2-sol");
    expect(solWarningCall?.model).toBe("google/gemini-4-neon");
    expect(blockerCall?.model).toBe("openai/gpt-6.3-astra");
  });

  it("falls back to verifyModel for cross-family-non-blockers when ensemble legs share the same family", async () => {
    const workdir = makeWorkdir();
    const pull = makePull();
    const verifyModels: (string | undefined)[] = [];

    const harness: Harness = {
      name: "pi",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (ctx.phase?.startsWith("verify")) {
          verifyModels.push(ctx.model);
          return JSON.stringify({
            verdicts: [{ index: 0, real: true, reason: "Confirmed" }],
          });
        }
        if (ctx.model === "openai/gpt-6.2-sol") {
          return JSON.stringify({
            summary: "Sol review.",
            findings: [
              {
                path: "src/app.ts",
                line: 2,
                severity: "warning",
                title: "Same-family minority warning",
                body: "No cross-family peer exists.",
              },
            ],
            concerns: [],
          });
        }
        return JSON.stringify({
          summary: "Clean.",
          findings: [],
          concerns: [],
        });
      },
    };

    const produced = await produceReview({
      octokit: stubOctokit,
      ref: baseRef,
      prefetchedPull: pull,
      prefetchedHistory: makeHistory(),
      prefetchedResolved: [],
      harness,
      harnessEnv: {},
      conventionPaths: [],
      workdir,
      verifiedHeadSha: headSha,
      ensembleModels: ["openai/gpt-6.2-sol", "openai/gpt-5.4"],
      verify: true,
      verifyModel: "anthropic/claude-opus-4-6",
      verifyRouting: "cross-family-non-blockers",
      hotspots: false,
      prewarmPrefix: false,
      logger: makeLogger(),
    });

    expect(produced.inline).toHaveLength(1);
    expect(verifyModels).toEqual(["anthropic/claude-opus-4-6"]);
  });

  it("skips verify only for unanimous 2/2+ cross-family non-blockers when skipUnanimousVerifyForNonBlockers is enabled, never for blockers or same-family", async () => {
    const workdir = makeWorkdir();
    const pull = makePull();
    const verifiedPrompts: string[] = [];

    const harness: Harness = {
      name: "pi",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (ctx.phase?.startsWith("verify")) {
          verifiedPrompts.push(ctx.userPrompt);
          const count = (ctx.userPrompt.match(/^#\d+\s+\[/gm) ?? []).length;
          return JSON.stringify({
            verdicts: Array.from({ length: count }, (_, index) => ({
              index,
              real: true,
              reason: "Confirmed",
            })),
          });
        }
        // Both cross-family legs report the same warning AND the same blocker.
        return JSON.stringify({
          summary: "Found two issues.",
          findings: [
            {
              path: "src/app.ts",
              line: 2,
              severity: "warning",
              title: "Dead variable next",
              body: "next is computed and ignored.",
            },
            {
              path: "src/app.ts",
              line: 3,
              severity: "blocker",
              title: "Negative input returns wrong value",
              body: "Returns x instead of next.",
            },
          ],
          concerns: [],
        });
      },
    };

    const produced = await produceReview({
      octokit: stubOctokit,
      ref: baseRef,
      prefetchedPull: pull,
      prefetchedHistory: makeHistory(),
      prefetchedResolved: [],
      harness,
      harnessEnv: {},
      conventionPaths: [],
      workdir,
      verifiedHeadSha: headSha,
      ensembleModels: ["google/gemini-4-neon", "openai/gpt-6.2-sol"],
      verify: true,
      verifyModel: "openai/gpt-6.3-astra",
      skipUnanimousVerifyForNonBlockers: true,
      hotspots: false,
      prewarmPrefix: false,
      logger: makeLogger(),
    });

    expect(produced.inline).toHaveLength(2);
    expect(verifiedPrompts).toHaveLength(1);
    expect(verifiedPrompts[0]).toContain("Negative input returns wrong value");
    expect(verifiedPrompts[0]).not.toContain("Dead variable next");

    // Same-family 2/2 unanimous warning must NOT skip verify.
    const sameFamilyPrompts: string[] = [];
    const sameFamilyHarness: Harness = {
      name: "pi",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (ctx.phase?.startsWith("verify")) {
          sameFamilyPrompts.push(ctx.userPrompt);
          return JSON.stringify({
            verdicts: [{ index: 0, real: true, reason: "Confirmed" }],
          });
        }
        return JSON.stringify({
          summary: "Found warning.",
          findings: [
            {
              path: "src/app.ts",
              line: 2,
              severity: "warning",
              title: "Dead variable next",
              body: "next is computed and ignored.",
            },
          ],
          concerns: [],
        });
      },
    };

    await produceReview({
      octokit: stubOctokit,
      ref: baseRef,
      prefetchedPull: pull,
      prefetchedHistory: makeHistory(),
      prefetchedResolved: [],
      harness: sameFamilyHarness,
      harnessEnv: {},
      conventionPaths: [],
      workdir,
      verifiedHeadSha: headSha,
      ensembleModels: ["openai/gpt-6.2-sol", "openai/gpt-5.4"],
      verify: true,
      verifyModel: "anthropic/claude-opus-4-6",
      skipUnanimousVerifyForNonBlockers: true,
      hotspots: false,
      prewarmPrefix: false,
      logger: makeLogger(),
    });

    expect(sameFamilyPrompts).toHaveLength(1);
    expect(sameFamilyPrompts[0]).toContain("Dead variable next");
  });
});

describe("Wave-2 cross-reviewer pre-verify dedup", () => {
  it("reuses confirmed and rejected verdicts across reviewers without duplicate verifier calls, while enforcing blocker and author-exclusion guards", async () => {
    const workdir = makeWorkdir();
    const pull = makePull();
    const runCache = createReviewRunCache();
    const verifyCalls: { model: string | undefined; prompt: string }[] = [];

    const harness: Harness = {
      name: "pi",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (ctx.phase?.startsWith("verify")) {
          verifyCalls.push({ model: ctx.model, prompt: ctx.userPrompt });
          const verdicts: { index: number; real: boolean; reason: string }[] =
            [];
          const lines = ctx.userPrompt.split("\n");
          let idx = 0;
          for (const line of lines) {
            if (/^#\d+\s+\[/.test(line)) {
              const reject = line.includes("False positive warning");
              verdicts.push({
                index: idx,
                real: !reject,
                reason: reject ? "Not a bug" : "Confirmed real",
              });
              idx++;
            }
          }
          return JSON.stringify({ verdicts });
        }
        if (ctx.systemPrompt.includes("Reviewer B")) {
          return JSON.stringify({
            summary: "Reviewer B findings.",
            findings: [
              // Identical confirmed warning -> should reuse Reviewer A's verdict.
              {
                path: "src/app.ts",
                line: 2,
                severity: "warning",
                title: "Shared confirmed warning",
                body: "Variable next is computed and ignored before returning x.",
              },
              // Identical rejected warning -> should reuse Reviewer A's rejection.
              {
                path: "docs/guide.md",
                line: 2,
                severity: "warning",
                title: "False positive warning",
                body: "Guide heading phrasing could be clearer for readers.",
              },
              // Same spot as Reviewer A's warning, but elevated to blocker -> MUST NOT reuse warning verdict!
              {
                path: "src/app.ts",
                line: 3,
                severity: "blocker",
                title: "Elevated blocker check",
                body: "Negative branch clamps next to zero instead of throwing.",
              },
            ],
            concerns: [],
          });
        }
        return JSON.stringify({
          summary: "Reviewer A findings.",
          findings: [
            {
              path: "src/app.ts",
              line: 2,
              severity: "warning",
              title: "Shared confirmed warning",
              body: "Variable next is computed and ignored before returning x.",
            },
            {
              path: "docs/guide.md",
              line: 2,
              severity: "warning",
              title: "False positive warning",
              body: "Guide heading phrasing could be clearer for readers.",
            },
            {
              path: "src/app.ts",
              line: 3,
              severity: "warning",
              title: "Elevated blocker check",
              body: "Negative branch clamps next to zero instead of throwing.",
            },
          ],
          concerns: [],
        });
      },
    };

    try {
      const resA = await produceReview({
        octokit: stubOctokit,
        ref: baseRef,
        prefetchedPull: pull,
        prefetchedHistory: makeHistory(),
        prefetchedResolved: [],
        harness,
        harnessEnv: {},
        conventionPaths: [],
        workdir,
        verifiedHeadSha: headSha,
        model: "openai/gpt-6.2-sol",
        reviewerName: "code",
        guidance: "Reviewer A",
        verify: true,
        verifyModel: "openai/gpt-6.3-astra",
        hotspots: false,
        prewarmPrefix: false,
        runCache,
        logger: makeLogger(),
      });

      expect(resA.inline.map((f) => f.title)).toEqual([
        "Shared confirmed warning",
        "Elevated blocker check",
      ]);
      expect(verifyCalls).toHaveLength(1);

      const resB = await produceReview({
        octokit: stubOctokit,
        ref: baseRef,
        prefetchedPull: pull,
        prefetchedHistory: makeHistory(),
        prefetchedResolved: [],
        harness,
        harnessEnv: {},
        conventionPaths: [],
        workdir,
        verifiedHeadSha: headSha,
        model: "google/gemini-4-neon",
        reviewerName: "side-effects",
        guidance: "Reviewer B",
        verify: true,
        verifyModel: "openai/gpt-6.3-astra",
        hotspots: false,
        prewarmPrefix: false,
        runCache,
        logger: makeLogger(),
      });

      // Reviewer B gets the confirmed warning via dedup, drops the rejected
      // warning via dedup, and only calls the verifier for the escalated blocker!
      expect(resB.inline.map((f) => f.title)).toEqual([
        "Shared confirmed warning",
        "Elevated blocker check",
      ]);
      expect(verifyCalls).toHaveLength(2);
      expect(verifyCalls[1]!.prompt).toContain("Elevated blocker check");
      expect(verifyCalls[1]!.prompt).not.toContain("Shared confirmed warning");
      expect(verifyCalls[1]!.prompt).not.toContain("False positive warning");

      // Author-exclusion guard: Reviewer C authored by `openai/gpt-6.3-astra`
      // MUST NOT reuse Reviewer A's verdict verified by `openai/gpt-6.3-astra`.
      const resC = await produceReview({
        octokit: stubOctokit,
        ref: baseRef,
        prefetchedPull: pull,
        prefetchedHistory: makeHistory(),
        prefetchedResolved: [],
        harness,
        harnessEnv: {},
        conventionPaths: [],
        workdir,
        verifiedHeadSha: headSha,
        model: "openai/gpt-6.3-astra",
        reviewerName: "security",
        guidance: "Reviewer A",
        verify: true,
        verifyModel: "anthropic/claude-opus-4-6",
        hotspots: false,
        prewarmPrefix: false,
        runCache,
        logger: makeLogger(),
      });
      expect(resC.inline).toHaveLength(2);
      expect(verifyCalls).toHaveLength(3);
      expect(verifyCalls[2]!.model).toBe("anthropic/claude-opus-4-6");
      expect(verifyCalls[2]!.prompt).toContain("Shared confirmed warning");
    } finally {
      runCache.dispose?.();
    }
  });

  it("never deadlocks when two concurrent reviewers flag the same findings in opposite order", async () => {
    const workdir = makeWorkdir();
    const pull = makePull();
    const runCache = createReviewRunCache();
    let verifyCount = 0;

    const finding1: Finding = {
      path: "src/app.ts",
      line: 2,
      severity: "warning",
      title: "First concurrent finding",
      body: "Issue 1.",
    };
    const finding2: Finding = {
      path: "docs/guide.md",
      line: 2,
      severity: "warning",
      title: "Second concurrent finding",
      body: "Issue 2.",
    };

    const harness: Harness = {
      name: "pi",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (ctx.phase?.startsWith("verify")) {
          verifyCount++;
          await new Promise((r) => setTimeout(r, 15));
          const count = (ctx.userPrompt.match(/^#\d+\s+\[/gm) ?? []).length;
          return JSON.stringify({
            verdicts: Array.from({ length: count }, (_, index) => ({
              index,
              real: true,
              reason: "Confirmed",
            })),
          });
        }
        const reverse = ctx.systemPrompt.includes("Rev 2");
        return JSON.stringify({
          summary: "Concurrent findings.",
          findings: reverse ? [finding2, finding1] : [finding1, finding2],
          concerns: [],
        });
      },
    };

    try {
      const [r1, r2] = await Promise.all([
        produceReview({
          octokit: stubOctokit,
          ref: baseRef,
          prefetchedPull: pull,
          prefetchedHistory: makeHistory(),
          prefetchedResolved: [],
          harness,
          harnessEnv: {},
          conventionPaths: [],
          workdir,
          verifiedHeadSha: headSha,
          model: "openai/gpt-6.2-sol",
          reviewerName: "rev-1",
          guidance: "Rev 1",
          verify: true,
          verifyModel: "openai/gpt-6.3-astra",
          hotspots: false,
          prewarmPrefix: false,
          runCache,
          logger: makeLogger(),
        }),
        produceReview({
          octokit: stubOctokit,
          ref: baseRef,
          prefetchedPull: pull,
          prefetchedHistory: makeHistory(),
          prefetchedResolved: [],
          harness,
          harnessEnv: {},
          conventionPaths: [],
          workdir,
          verifiedHeadSha: headSha,
          model: "google/gemini-4-neon",
          reviewerName: "rev-2",
          guidance: "Rev 2",
          verify: true,
          verifyModel: "openai/gpt-6.3-astra",
          hotspots: false,
          prewarmPrefix: false,
          runCache,
          logger: makeLogger(),
        }),
      ]);

      expect(r1.inline).toHaveLength(2);
      expect(r2.inline).toHaveLength(2);
      // Both reviewers saw both findings; the second should await and reuse
      // the first reviewer's verification without running a second pass.
      expect(verifyCount).toBe(1);
    } finally {
      runCache.dispose?.();
    }
  });
});

describe("Wave-2 repairModel and deduplicated typecheck follow-up", () => {
  it("routes primary and verify JSON syntax repair calls to repairModel while keeping original model attribution", async () => {
    const workdir = makeWorkdir();
    const pull = makePull();
    const repairModels: (string | undefined)[] = [];
    let primarySawBad = false;
    let verifySawBad = false;

    const harness: Harness = {
      name: "pi",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (ctx.cacheKey?.includes("/repair")) {
          repairModels.push(ctx.model);
          if (ctx.phase?.startsWith("verify")) {
            return JSON.stringify({
              verdicts: [{ index: 0, real: true, reason: "Repaired verdict" }],
            });
          }
          return JSON.stringify({
            summary: "Repaired review.",
            findings: [
              {
                path: "src/app.ts",
                line: 2,
                severity: "warning",
                title: "Repaired finding",
                body: "Recovered from prose.",
              },
            ],
            concerns: [],
          });
        }
        if (ctx.phase?.startsWith("verify")) {
          if (!verifySawBad) {
            verifySawBad = true;
            return "Here is my verdict in plain text instead of JSON.";
          }
          return JSON.stringify({
            verdicts: [{ index: 0, real: true, reason: "Retry confirmed" }],
          });
        }
        if (!primarySawBad) {
          primarySawBad = true;
          return "Here is my review in plain prose instead of JSON.";
        }
        return JSON.stringify({
          summary: "Clean.",
          findings: [],
          concerns: [],
        });
      },
    };

    const produced = await produceReview({
      octokit: stubOctokit,
      ref: baseRef,
      prefetchedPull: pull,
      prefetchedHistory: makeHistory(),
      prefetchedResolved: [],
      harness,
      harnessEnv: {},
      conventionPaths: [],
      workdir,
      verifiedHeadSha: headSha,
      model: "openai/gpt-6.3-astra",
      verify: true,
      verifyModel: "anthropic/claude-opus-4-6",
      repairModel: "google/gemini-2.5-flash",
      hotspots: false,
      prewarmPrefix: false,
      logger: makeLogger(),
    });

    expect(produced.inline).toHaveLength(1);
    expect(produced.inline[0]!.title).toBe("Repaired finding");
    expect(repairModels.length).toBeGreaterThanOrEqual(2);
    expect(repairModels.every((m) => m === "google/gemini-2.5-flash")).toBe(
      true,
    );
  });

  it("deduplicates identical verifyCommand typecheck follow-up calls across reviewers sharing runCache", async () => {
    const workdir = makeWorkdir();
    const pull = makePull();
    const runCache = createReviewRunCache();
    let typecheckFollowUpCalls = 0;

    const harness: Harness = {
      name: "pi",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (ctx.phase?.startsWith("verify")) {
          const count = (ctx.userPrompt.match(/^#\d+\s+\[/gm) ?? []).length;
          return JSON.stringify({
            verdicts: Array.from({ length: count }, (_, index) => ({
              index,
              real: true,
              reason: "Confirmed",
            })),
          });
        }
        if (ctx.cacheKey?.includes("/typecheck")) {
          typecheckFollowUpCalls++;
          return JSON.stringify({
            summary: "Type error found.",
            findings: [
              {
                path: "src/app.ts",
                line: 2,
                severity: "blocker",
                title: "TS2322 type mismatch",
                body: "Number is not assignable to string.",
              },
            ],
            concerns: [],
          });
        }
        return JSON.stringify({
          summary: "Clean.",
          findings: [],
          concerns: [],
        });
      },
    };

    const verifyCommand =
      "node -e \"console.error('src/app.ts(2,3): error TS2322: Type number is not assignable to type string.'); process.exit(1);\"";

    try {
      const [revA, revB] = await Promise.all([
        produceReview({
          octokit: stubOctokit,
          ref: baseRef,
          prefetchedPull: pull,
          prefetchedHistory: makeHistory(),
          prefetchedResolved: [],
          harness,
          harnessEnv: {},
          conventionPaths: [],
          workdir,
          verifiedHeadSha: headSha,
          model: "openai/gpt-6.2-sol",
          reviewerName: "code",
          verify: true,
          verifyModel: "openai/gpt-6.3-astra",
          verifyCommand,
          hotspots: false,
          prewarmPrefix: false,
          runCache,
          logger: makeLogger(),
        }),
        produceReview({
          octokit: stubOctokit,
          ref: baseRef,
          prefetchedPull: pull,
          prefetchedHistory: makeHistory(),
          prefetchedResolved: [],
          harness,
          harnessEnv: {},
          conventionPaths: [],
          workdir,
          verifiedHeadSha: headSha,
          model: "openai/gpt-6.2-sol",
          reviewerName: "side-effects",
          verify: true,
          verifyModel: "openai/gpt-6.3-astra",
          verifyCommand,
          hotspots: false,
          prewarmPrefix: false,
          runCache,
          logger: makeLogger(),
        }),
      ]);

      expect(typecheckFollowUpCalls).toBe(1);
      expect(revA.inline.map((f) => f.title)).toContain("TS2322 type mismatch");
      expect(revB.inline.map((f) => f.title)).toContain("TS2322 type mismatch");
    } finally {
      runCache.dispose?.();
    }
  });
});

describe("Wave-2 adversarial safety regressions", () => {
  it("never allows an author model to self-confirm its own minority blocker on fallback", async () => {
    const workdir = makeWorkdir();
    const pull = makePull();
    const verifyModelsCalled: (string | undefined)[] = [];

    const harness: Harness = {
      name: "pi",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (ctx.phase?.startsWith("verify")) {
          verifyModelsCalled.push(ctx.model);
          if (ctx.model === "openai/gpt-6.2-sol") {
            throw new Error("gpt verifier outage");
          }
          return JSON.stringify({
            verdicts: [{ index: 0, real: true, reason: "Self-approved" }],
          });
        }
        if (ctx.model === "google/gemini-4-neon") {
          return JSON.stringify({
            summary: "Found blocker.",
            findings: [
              {
                path: "src/app.ts",
                line: 2,
                severity: "blocker",
                title: "Gemini-only blocker",
                body: "Critical bug only gemini reported.",
              },
            ],
            concerns: [],
          });
        }
        return JSON.stringify({
          summary: "Clean.",
          findings: [],
          concerns: [],
        });
      },
    };

    const produced = await produceReview({
      octokit: stubOctokit,
      ref: baseRef,
      prefetchedPull: pull,
      prefetchedHistory: makeHistory(),
      prefetchedResolved: [],
      harness,
      harnessEnv: {},
      conventionPaths: [],
      workdir,
      verifiedHeadSha: headSha,
      ensembleModels: ["google/gemini-4-neon", "openai/gpt-6.2-sol"],
      verify: true,
      verifyModel: "google/gemini-4-neon",
      hotspots: false,
      prewarmPrefix: false,
      logger: makeLogger(),
    });

    // Must NOT fall back to google/gemini-4-neon (the blocker's own author!).
    expect(verifyModelsCalled.length).toBeGreaterThanOrEqual(1);
    expect(verifyModelsCalled.every((m) => m === "openai/gpt-6.2-sol")).toBe(
      true,
    );
    expect(produced.diagnostics.verify).toBe("failed");
    expect(produced.inline.some((f) => f.severity === "blocker")).toBe(false);
  });

  it("requires body similarity for pre-verify dedup, never reuses rejections for blockers, respects verifier identity, and never upgrades warning to blocker", async () => {
    const workdir = makeWorkdir();
    const pull = makePull();
    const runCache = createReviewRunCache();
    const verifyCalls: { model: string | undefined; prompt: string }[] = [];

    const harness: Harness = {
      name: "pi",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (ctx.phase?.startsWith("verify")) {
          verifyCalls.push({ model: ctx.model, prompt: ctx.userPrompt });
          const verdicts: { index: number; real: boolean; reason: string }[] =
            [];
          const lines = ctx.userPrompt.split("\n");
          let idx = 0;
          for (const line of lines) {
            if (/^#\d+\s+\[/.test(line)) {
              const isLoggingHelper = ctx.userPrompt.includes(
                "Logging helper swallows stderr",
              );
              verdicts.push({
                index: idx,
                real: !isLoggingHelper,
                reason: isLoggingHelper ? "Benign logging" : "Confirmed real",
              });
              idx++;
            }
          }
          return JSON.stringify({ verdicts });
        }
        if (ctx.systemPrompt.includes("RevA-Logging")) {
          return JSON.stringify({
            summary: "A",
            findings: [
              {
                path: "src/app.ts",
                line: 2,
                severity: "blocker",
                title: "Missing error handling",
                body: "Logging helper swallows stderr write error silently.",
              },
            ],
            concerns: [],
          });
        }
        if (ctx.systemPrompt.includes("RevB-Ledger")) {
          return JSON.stringify({
            summary: "B",
            findings: [
              {
                path: "src/app.ts",
                line: 2,
                severity: "blocker",
                title: "Missing error handling",
                body: "Ledger debit update commits partial state without rollback.",
              },
            ],
            concerns: [],
          });
        }
        if (ctx.systemPrompt.includes("RevC-CheapBlocker")) {
          return JSON.stringify({
            summary: "C",
            findings: [
              {
                path: "docs/guide.md",
                line: 2,
                severity: "blocker",
                title: "Broken guide example",
                body: "The guide snippet passes a string where calc expects a number.",
              },
            ],
            concerns: [],
          });
        }
        return JSON.stringify({
          summary: "D",
          findings: [
            {
              path: "docs/guide.md",
              line: 2,
              severity: "warning",
              title: "Broken guide example",
              body: "The guide snippet passes a string where calc expects a number.",
            },
          ],
          concerns: [],
        });
      },
    };

    try {
      // A's "Missing error handling" (logging) is rejected.
      const resA = await produceReview({
        octokit: stubOctokit,
        ref: baseRef,
        prefetchedPull: pull,
        prefetchedHistory: makeHistory(),
        prefetchedResolved: [],
        harness,
        harnessEnv: {},
        conventionPaths: [],
        workdir,
        verifiedHeadSha: headSha,
        model: "openai/gpt-6.2-sol",
        guidance: "RevA-Logging",
        verify: true,
        verifyModel: "openai/gpt-6.3-astra",
        hotspots: false,
        prewarmPrefix: false,
        runCache,
        logger: makeLogger(),
      });
      expect(resA.inline).toHaveLength(0);

      // B's "Missing error handling" (ledger corruption) MUST NOT be dropped
      // by A's rejection!
      const resB = await produceReview({
        octokit: stubOctokit,
        ref: baseRef,
        prefetchedPull: pull,
        prefetchedHistory: makeHistory(),
        prefetchedResolved: [],
        harness,
        harnessEnv: {},
        conventionPaths: [],
        workdir,
        verifiedHeadSha: headSha,
        model: "google/gemini-4-neon",
        guidance: "RevB-Ledger",
        verify: true,
        verifyModel: "openai/gpt-6.3-astra",
        hotspots: false,
        prewarmPrefix: false,
        runCache,
        logger: makeLogger(),
      });
      expect(resB.inline).toHaveLength(1);
      expect(resB.inline[0]!.body).toContain("Ledger debit");

      // C verifies a blocker with cheap/verifier-1; D has a matching warning
      // with verifyModel: anthropic/claude-opus-4-6 -> D MUST invoke opus and
      // MUST NOT be upgraded from warning to blocker.
      await produceReview({
        octokit: stubOctokit,
        ref: baseRef,
        prefetchedPull: pull,
        prefetchedHistory: makeHistory(),
        prefetchedResolved: [],
        harness,
        harnessEnv: {},
        conventionPaths: [],
        workdir,
        verifiedHeadSha: headSha,
        model: "openai/gpt-6.2-sol",
        guidance: "RevC-CheapBlocker",
        verify: true,
        verifyModel: "cheap/verifier-1",
        hotspots: false,
        prewarmPrefix: false,
        runCache,
        logger: makeLogger(),
      });
      const resD = await produceReview({
        octokit: stubOctokit,
        ref: baseRef,
        prefetchedPull: pull,
        prefetchedHistory: makeHistory(),
        prefetchedResolved: [],
        harness,
        harnessEnv: {},
        conventionPaths: [],
        workdir,
        verifiedHeadSha: headSha,
        model: "google/gemini-4-neon",
        guidance: "RevD-OpusWarning",
        verify: true,
        verifyModel: "anthropic/claude-opus-4-6",
        hotspots: false,
        prewarmPrefix: false,
        runCache,
        logger: makeLogger(),
      });
      expect(
        verifyCalls.some((c) => c.model === "anthropic/claude-opus-4-6"),
      ).toBe(true);
      expect(resD.inline).toHaveLength(1);
      expect(resD.inline[0]!.severity).toBe("warning");

      // Even when E shares C's exact verifyModel (cheap/verifier-1), reusing
      // C's confirmed blocker verdict MUST NOT upgrade E's warning to blocker.
      const beforeE = verifyCalls.length;
      const resE = await produceReview({
        octokit: stubOctokit,
        ref: baseRef,
        prefetchedPull: pull,
        prefetchedHistory: makeHistory(),
        prefetchedResolved: [],
        harness,
        harnessEnv: {},
        conventionPaths: [],
        workdir,
        verifiedHeadSha: headSha,
        model: "google/gemini-4-neon",
        guidance: "RevD-OpusWarning",
        verify: true,
        verifyModel: "cheap/verifier-1",
        hotspots: false,
        prewarmPrefix: false,
        runCache,
        logger: makeLogger(),
      });
      expect(verifyCalls.length).toBe(beforeE);
      expect(resE.inline).toHaveLength(1);
      expect(resE.inline[0]!.severity).toBe("warning");
    } finally {
      runCache.dispose?.();
    }
  });

  it("keeps quiet reviewer profile from suppressing warnings for chill sibling on shared typecheck follow-up, and isolates disjoint scopes", async () => {
    const workdir = makeWorkdir();
    const pull = makePull();
    const runCache = createReviewRunCache();
    let tcCalls = 0;

    const harness: Harness = {
      name: "pi",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (ctx.phase?.startsWith("verify")) {
          const count = (ctx.userPrompt.match(/^#\d+\s+\[/gm) ?? []).length;
          return JSON.stringify({
            verdicts: Array.from({ length: count }, (_, index) => ({
              index,
              real: true,
              reason: "Confirmed",
            })),
          });
        }
        if (ctx.cacheKey?.includes("/typecheck")) {
          tcCalls += 1;
          return JSON.stringify({
            summary: "Type warning.",
            findings: [
              {
                path: "src/app.ts",
                line: 2,
                severity: "warning",
                title: "Implicit any warning",
                body: "Compiler reports implicit any.",
              },
            ],
            concerns: [],
          });
        }
        return JSON.stringify({
          summary: "Clean.",
          findings: [],
          concerns: [],
        });
      },
    };

    const verifyCommand =
      "node -e \"console.error('src/app.ts(2,3): error TS7006: Implicit any.'); process.exit(1);\"";

    try {
      const quietRev = await produceReview({
        octokit: stubOctokit,
        ref: baseRef,
        prefetchedPull: pull,
        prefetchedHistory: makeHistory(),
        prefetchedResolved: [],
        harness,
        harnessEnv: {},
        conventionPaths: [],
        workdir,
        verifiedHeadSha: headSha,
        model: "openai/gpt-6.2-sol",
        reviewerName: "quiet-rev",
        profile: "quiet",
        verify: true,
        verifyModel: "openai/gpt-6.3-astra",
        verifyCommand,
        hotspots: false,
        prewarmPrefix: false,
        runCache,
        logger: makeLogger(),
      });
      const chillRev = await produceReview({
        octokit: stubOctokit,
        ref: baseRef,
        prefetchedPull: pull,
        prefetchedHistory: makeHistory(),
        prefetchedResolved: [],
        harness,
        harnessEnv: {},
        conventionPaths: [],
        workdir,
        verifiedHeadSha: headSha,
        model: "openai/gpt-6.2-sol",
        reviewerName: "chill-rev",
        profile: "chill",
        verify: true,
        verifyModel: "openai/gpt-6.3-astra",
        verifyCommand,
        hotspots: false,
        prewarmPrefix: false,
        runCache,
        logger: makeLogger(),
      });

      expect(tcCalls).toBe(1);
      expect(quietRev.inline).toHaveLength(0);
      expect(chillRev.inline.map((f) => f.title)).toContain(
        "Implicit any warning",
      );
    } finally {
      runCache.dispose?.();
    }
  });

  it("inlines narrow reviewer scoped diff in the tail on large shared-prefix PRs while keeping sharedPrefix byte-identical", async () => {
    const workdir = makeWorkdir();
    const bigLines = Array.from(
      { length: 200 },
      (_, i) => `+export const v${i} = "${"x".repeat(400)}";`,
    ).join("\n");
    const largePull: PullContext = {
      title: "Large PR",
      description: "Big src change plus small docs change.",
      baseSha,
      headSha,
      files: [
        {
          path: "src/huge.ts",
          patch: `@@ -0,0 +1,200 @@\n${bigLines}`,
        },
        {
          path: "docs/guide.md",
          patch: "@@ -1,2 +1,3 @@\n # Guide\n+Small doc tweak.",
        },
      ],
      filesTruncated: false,
      headPaths: new Set(["src/huge.ts", "docs/guide.md"]),
    };
    const runCache = createReviewRunCache();
    const logger = makeLogger();
    const canonicalLease = retainCanonicalDiffFile(
      largePull.files,
      logger,
      runCache,
    );
    const captured = new Map<string, HarnessContext>();

    const harness: Harness = {
      name: "pi",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        const isDocs = ctx.userPrompt.includes("Docs only");
        captured.set(isDocs ? "docs" : "code", ctx);
        return JSON.stringify({
          summary: "Clean.",
          findings: [],
          concerns: [],
        });
      },
    };

    try {
      await Promise.all([
        produceReview({
          octokit: stubOctokit,
          ref: baseRef,
          prefetchedPull: largePull,
          prefetchedHistory: makeHistory(),
          prefetchedResolved: [],
          harness,
          harnessEnv: {},
          conventionPaths: [],
          workdir,
          verifiedHeadSha: headSha,
          model: "openai/gpt-6.2-sol",
          reviewerName: "code",
          guidance: "Code only",
          include: ["src/**"],
          sharding: false,
          verify: false,
          hotspots: false,
          promptLayout: "shared-prefix",
          prewarmPrefix: false,
          canonicalFiles: largePull.files,
          canonicalDiffPath: canonicalLease.path,
          runCache,
          logger,
        }),
        produceReview({
          octokit: stubOctokit,
          ref: baseRef,
          prefetchedPull: largePull,
          prefetchedHistory: makeHistory(),
          prefetchedResolved: [],
          harness,
          harnessEnv: {},
          conventionPaths: [],
          workdir,
          verifiedHeadSha: headSha,
          model: "openai/gpt-6.2-sol",
          reviewerName: "docs",
          guidance: "Docs only",
          include: ["docs/**"],
          sharding: false,
          verify: false,
          hotspots: false,
          promptLayout: "shared-prefix",
          prewarmPrefix: false,
          canonicalFiles: largePull.files,
          canonicalDiffPath: canonicalLease.path,
          runCache,
          logger,
        }),
      ]);

      const codeCtx = captured.get("code")!;
      const docsCtx = captured.get("docs")!;
      expect(
        codeCtx.userPrompt.slice(0, codeCtx.sharedUserPrefixLength ?? 0),
      ).toBe(docsCtx.userPrompt.slice(0, docsCtx.sharedUserPrefixLength ?? 0));
      const docsTail = docsCtx.userPrompt.slice(
        docsCtx.sharedUserPrefixLength ?? 0,
      );
      expect(docsTail).toContain("Small doc tweak.");
    } finally {
      runCache.dispose?.();
    }
  });

  it("avoids using repairModel for verify JSON repair when repairModel equals a finding author model", async () => {
    const workdir = makeWorkdir();
    const pull = makePull();
    const repairModels: (string | undefined)[] = [];
    let verifyFirst = true;

    const harness: Harness = {
      name: "pi",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (ctx.cacheKey?.includes("/repair")) {
          repairModels.push(ctx.model);
          return JSON.stringify({
            verdicts: [{ index: 0, real: false, reason: "False positive" }],
          });
        }
        if (ctx.phase?.startsWith("verify")) {
          if (verifyFirst) {
            verifyFirst = false;
            return "Malformed non-JSON verify output";
          }
          return JSON.stringify({
            verdicts: [{ index: 0, real: false, reason: "Retry rejected" }],
          });
        }
        return JSON.stringify({
          summary: "Found warning.",
          findings: [
            {
              path: "src/app.ts",
              line: 2,
              severity: "warning",
              title: "Author finding",
              body: "Authored by gemini.",
            },
          ],
          concerns: [],
        });
      },
    };

    const produced = await produceReview({
      octokit: stubOctokit,
      ref: baseRef,
      prefetchedPull: pull,
      prefetchedHistory: makeHistory(),
      prefetchedResolved: [],
      harness,
      harnessEnv: {},
      conventionPaths: [],
      workdir,
      verifiedHeadSha: headSha,
      model: "google/gemini-4-neon",
      verify: true,
      verifyModel: "openai/gpt-6.3-astra",
      repairModel: "google/gemini-4-neon",
      hotspots: false,
      prewarmPrefix: false,
      logger: makeLogger(),
    });

    expect(repairModels).toEqual(["openai/gpt-6.3-astra"]);
    expect(produced.diagnostics.verify).toBe("passed");
    expect(produced.inline).toHaveLength(0);
  });

  it("never shares a pre-verify rejection across adjacent non-overlapping line ranges", async () => {
    const workdir = makeWorkdir();
    const pull = makePull();
    const runCache = createReviewRunCache();
    let verifyCalls = 0;

    const harness: Harness = {
      name: "pi",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (ctx.phase?.startsWith("verify")) {
          verifyCalls += 1;
          const isLine2 = /src\/app\.ts`?:2\b/.test(ctx.userPrompt);
          return JSON.stringify({
            verdicts: [
              {
                index: 0,
                real: !isLine2,
                reason: isLine2
                  ? "Line 2 is guarded"
                  : "Line 4 is actually buggy",
              },
            ],
          });
        }
        const isFirst =
          ctx.systemPrompt.includes("Rev A") ||
          ctx.userPrompt.includes("Rev A");
        return JSON.stringify({
          summary: "Found warning.",
          findings: [
            {
              path: "src/app.ts",
              line: isFirst ? 2 : 4,
              severity: "warning",
              title: "Unchecked result value",
              body: "The return value is dereferenced without checking for undefined before property access.",
            },
          ],
          concerns: [],
        });
      },
    };

    try {
      const r1 = await produceReview({
        octokit: stubOctokit,
        ref: baseRef,
        prefetchedPull: pull,
        prefetchedHistory: makeHistory(),
        prefetchedResolved: [],
        harness,
        harnessEnv: {},
        conventionPaths: [],
        workdir,
        verifiedHeadSha: headSha,
        model: "openai/gpt-6.2-sol",
        reviewerName: "code",
        guidance: "Rev A",
        verify: true,
        verifyModel: "openai/gpt-6.3-astra",
        hotspots: false,
        prewarmPrefix: false,
        runCache,
        logger: makeLogger(),
      });
      const r2 = await produceReview({
        octokit: stubOctokit,
        ref: baseRef,
        prefetchedPull: pull,
        prefetchedHistory: makeHistory(),
        prefetchedResolved: [],
        harness,
        harnessEnv: {},
        conventionPaths: [],
        workdir,
        verifiedHeadSha: headSha,
        model: "openai/gpt-6.2-sol",
        reviewerName: "side-effects",
        guidance: "Rev B",
        verify: true,
        verifyModel: "openai/gpt-6.3-astra",
        hotspots: false,
        prewarmPrefix: false,
        runCache,
        logger: makeLogger(),
      });

      expect(r1.inline).toHaveLength(0);
      expect(r2.inline).toHaveLength(1);
      expect(r2.inline[0]!.line).toBe(4);
      expect(verifyCalls).toBe(2);
    } finally {
      runCache.dispose?.();
    }
  });

  it("falls back to one-shot diff review on the leg model when a separate repairModel hits rate-limit or quota", async () => {
    const workdir = makeWorkdir();
    const pull = makePull();
    const { HarnessError } = await import("@loupe/harness");
    let primaryCalls = 0;
    let fallbackCalls = 0;

    const harness: Harness = {
      name: "pi",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (ctx.cacheKey?.includes("/repair")) {
          throw new HarnessError("repairModel quota exhausted", "quota");
        }
        if (ctx.agentic) {
          primaryCalls += 1;
          return "Plain text instead of JSON review output";
        }
        fallbackCalls += 1;
        return JSON.stringify({
          summary: "Recovered via leg one-shot diff fallback.",
          findings: [
            {
              path: "src/app.ts",
              line: 2,
              severity: "warning",
              title: "Fallback finding",
              body: "Recovered after separate repairModel hit quota.",
            },
          ],
          concerns: [],
        });
      },
    };

    const produced = await produceReview({
      octokit: stubOctokit,
      ref: baseRef,
      prefetchedPull: pull,
      prefetchedHistory: makeHistory(),
      prefetchedResolved: [],
      harness,
      harnessEnv: {},
      conventionPaths: [],
      workdir,
      verifiedHeadSha: headSha,
      model: "openai/gpt-6.3-astra",
      repairModel: "google/gemini-2.5-flash",
      verify: false,
      hotspots: false,
      prewarmPrefix: false,
      logger: makeLogger(),
    });

    expect(primaryCalls).toBe(1);
    expect(fallbackCalls).toBe(1);
    expect(produced.inline).toHaveLength(1);
    expect(produced.inline[0]!.title).toBe("Fallback finding");
  });
});

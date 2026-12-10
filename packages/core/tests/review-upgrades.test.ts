import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  Harness,
  HarnessContext,
  HarnessTraceEvent,
} from "@loupe/harness";
import { describe, expect, it, vi } from "vitest";

import {
  DEFAULT_VERIFY_MAX_TURNS,
  MAX_SYNTHESIZED_PATCH_CHARS,
  produceReview,
  runReview,
  synthesizeMissingPatches,
  type ReviewRequest,
} from "../src/index";

const ref = { owner: "acme", repo: "app", pull_number: 42 };
const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: vi.fn(),
};
logger.child.mockReturnValue(logger);

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function createTempGitRepo(): {
  dir: string;
  baseSha: string;
  priorSha: string;
  headSha: string;
} {
  const dir = mkdtempSync(join(tmpdir(), "loupe-upgrades-repo-"));
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.name", "Test User"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  mkdirSync(join(dir, "src"), { recursive: true });

  writeFileSync(
    join(dir, "src/large.ts"),
    "export function compute(x: number) {\n  return x + 1;\n}\n",
  );
  writeFileSync(
    join(dir, "src/delta.ts"),
    "export function greet(name: string) {\n  return `hi ${name}`;\n}\n",
  );
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "base"]);
  const baseSha = git(dir, ["rev-parse", "HEAD"]);
  git(dir, ["checkout", "-b", "feat/test"]);

  writeFileSync(
    join(dir, "src/large.ts"),
    "export function compute(x: number) {\n  const doubled = x * 2;\n  return doubled;\n}\n",
  );
  writeFileSync(
    join(dir, "src/delta.ts"),
    "export function greet(name: string) {\n  return `hello ${name}`;\n}\n",
  );
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "prior"]);
  const priorSha = git(dir, ["rev-parse", "HEAD"]);

  writeFileSync(
    join(dir, "src/delta.ts"),
    "export function greet(name: string) {\n  return `hey ${name.trim()}`;\n}\n",
  );
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "head"]);
  const headSha = git(dir, ["rev-parse", "HEAD"]);

  return { dir, baseSha, priorSha, headSha };
}

function makeOctokit(opts: {
  headSha: string;
  baseSha?: string;
  files: Array<{ filename: string; patch?: string; status?: string }>;
  priorSummarySha?: string;
  changedSincePrior?: string[];
}) {
  const issueComments = opts.priorSummarySha
    ? [
        {
          id: 901,
          user: { login: "bot" },
          body: `<!-- loupe:summary:code sha=${opts.priorSummarySha} -->\nprior`,
        },
      ]
    : [];
  const createComment = vi.fn(async () => ({
    data: { id: 902, html_url: "https://github.com/acme/app/pull/42#c902" },
  }));
  const updateComment = vi.fn(async () => ({
    data: { id: 901, html_url: "https://github.com/acme/app/pull/42#c901" },
  }));
  const createReview = vi.fn(async () => ({ data: { id: 903 } }));
  const listFiles = vi.fn(async () => ({ data: opts.files }));
  const listReviewComments = vi.fn(async () => ({ data: [] }));
  const listComments = vi.fn(async () => ({ data: issueComments }));

  return {
    users: {
      getAuthenticated: vi.fn(async () => ({ data: { login: "bot" } })),
    },
    paginate: vi.fn(
      async (
        fn: (...args: unknown[]) => Promise<{ data: unknown[] }>,
        params: unknown,
      ) => {
        const res = await fn(params);
        return res.data;
      },
    ),
    pulls: {
      get: vi.fn(async () => ({
        data: {
          title: "Upgrade test PR",
          body: "Testing core upgrades",
          state: "open",
          merged: false,
          head: { sha: opts.headSha },
          base: { sha: opts.baseSha ?? opts.headSha, ref: "main" },
        },
      })),
      listFiles,
      listReviewComments,
      createReview,
      deleteReviewComment: vi.fn(async () => ({})),
    },
    issues: {
      listComments,
      createComment,
      updateComment,
    },
    repos: {
      getContent: vi.fn(async () => {
        throw new Error("404");
      }),
      compareCommits: vi.fn(async () => ({
        data: {
          files: (opts.changedSincePrior ?? []).map((filename) => ({
            filename,
          })),
        },
      })),
    },
    graphql: vi.fn(async () => ({
      repository: {
        pullRequest: {
          reviewThreads: {
            nodes: [],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      },
    })),
  };
}

function makeReq(
  api: ReturnType<typeof makeOctokit>,
  harness: Harness,
  workdir: string,
  extra: Partial<ReviewRequest> = {},
): ReviewRequest {
  return {
    octokit: api as unknown as ReviewRequest["octokit"],
    ref,
    harness,
    harnessEnv: {},
    workdir,
    reviewerName: "code",
    profile: "chill",
    conventionPaths: [],
    logger: logger as unknown as ReviewRequest["logger"],
    ...extra,
  };
}

function reviewJson(
  findings: unknown[],
  extra: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    summary: "Review summary",
    findings,
    concerns: [],
    highlights: [],
    ...extra,
  });
}

describe("synthesizeMissingPatches", () => {
  it("synthesizes missing patches from a local git repo and skips binaries and oversized patches", () => {
    const repo = createTempGitRepo();
    const files = [
      { path: "src/large.ts", patch: undefined },
      { path: "src/already.ts", patch: "@@ -1,1 +1,1 @@\n-a\n+b" },
    ];
    const result = synthesizeMissingPatches(files, {
      workdir: repo.dir,
      baseSha: repo.baseSha,
      headSha: repo.headSha,
      logger: logger as unknown as ReviewRequest["logger"],
    });
    expect(result[0]!.patch).toContain("@@");
    expect(result[0]!.patch).toContain("+  const doubled = x * 2;");
    expect(result[1]!.patch).toBe("@@ -1,1 +1,1 @@\n-a\n+b");

    // Binary diff and NUL bytes are skipped.
    const binarySkipped = synthesizeMissingPatches(
      [
        { path: "assets/logo.png", patch: undefined },
        { path: "assets/raw.bin", patch: undefined },
      ],
      {
        workdir: repo.dir,
        baseSha: repo.baseSha,
        headSha: repo.headSha,
        runGit: (args) => {
          const file = args[args.length - 1];
          if (file === "assets/logo.png") {
            return "diff --git a/assets/logo.png b/assets/logo.png\nBinary files a/assets/logo.png and b/assets/logo.png differ\n";
          }
          return "diff --git a/assets/raw.bin b/assets/raw.bin\n@@ -1 +1 @@\n+\0binary";
        },
      },
    );
    expect(binarySkipped[0]!.patch).toBeUndefined();
    expect(binarySkipped[1]!.patch).toBeUndefined();

    // Oversized synthesized patch beyond MAX_SYNTHESIZED_PATCH_CHARS is skipped.
    const oversized = synthesizeMissingPatches(
      [{ path: "pnpm-lock.yaml", patch: undefined }],
      {
        workdir: repo.dir,
        baseSha: repo.baseSha,
        headSha: repo.headSha,
        runGit: () =>
          `diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml\n@@ -1,1 +1,2 @@\n+${"a".repeat(MAX_SYNTHESIZED_PATCH_CHARS + 10)}`,
      },
    );
    expect(oversized[0]!.patch).toBeUndefined();
  });
});

describe("core review upgrades (v0.26.0)", () => {
  it("synthesizes missing large-file patches in produceReview so findings anchor inline instead of off-diff", async () => {
    const repo = createTempGitRepo();
    const api = makeOctokit({
      headSha: repo.headSha,
      baseSha: repo.baseSha,
      files: [{ filename: "src/large.ts", patch: undefined }],
    });
    const contexts: HarnessContext[] = [];
    const harness: Harness = {
      name: "fake",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        contexts.push(ctx);
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          return JSON.stringify({
            verdicts: [{ index: 0, real: true, reason: "confirmed" }],
          });
        }
        return reviewJson([
          {
            path: "src/large.ts",
            line: 2,
            severity: "warning",
            title: "Doubling bug",
            body: "Multiplies by 2 instead of adding 1.",
          },
        ]);
      },
    };

    const produced = await produceReview(
      makeReq(api, harness, repo.dir, { model: "openai/gpt-5.4" }),
    );
    expect(produced.inline).toHaveLength(1);
    expect(produced.inline[0]!.path).toBe("src/large.ts");
    expect(produced.inline[0]!.line).toBe(2);
    expect(produced.dropped).toHaveLength(0);
    // Date-only environment line in primary user prompt.
    expect(contexts[0]!.userPrompt).toContain("Environment: current date is");
    expect(contexts[0]!.userPrompt).not.toContain("current date and time");
  });

  it("computes incremental delta diff from local git history and injects it into buildUserPrompt", async () => {
    const repo = createTempGitRepo();
    const api = makeOctokit({
      headSha: repo.headSha,
      baseSha: repo.baseSha,
      priorSummarySha: repo.priorSha,
      changedSincePrior: ["src/delta.ts"],
      files: [
        {
          filename: "src/delta.ts",
          patch:
            "@@ -1,3 +1,3 @@\n export function greet(name: string) {\n-  return `hi ${name}`;\n+  return `hey ${name.trim()}`;\n }",
        },
        {
          filename: "src/large.ts",
          patch:
            "@@ -1,3 +1,4 @@\n export function compute(x: number) {\n+  const doubled = x * 2;\n   return doubled;\n }",
        },
      ],
    });
    const contexts: HarnessContext[] = [];
    const harness: Harness = {
      name: "fake",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        contexts.push(ctx);
        return reviewJson([]);
      },
    };

    const produced = await produceReview(makeReq(api, harness, repo.dir));
    expect(produced.diagnostics.incremental).toBe("delta");
    const prompt = contexts[0]!.userPrompt;
    const shortPrior = repo.priorSha.slice(0, 7);
    const shortHead = repo.headSha.slice(0, 7);
    expect(prompt).toContain(
      `Changes since prior review (\`${shortPrior}..${shortHead}\`):`,
    );
    expect(prompt).toContain("-  return `hello ${name}`;");
    expect(prompt).toContain("+  return `hey ${name.trim()}`;");
    expect(prompt.indexOf("Files to reassess")).toBeLessThan(
      prompt.indexOf("Changes since prior review"),
    );
  });

  it("scopes ensemble cacheKeys per harness/model while keeping single-model cacheKey unchanged", async () => {
    const repo = createTempGitRepo();
    const api = makeOctokit({
      headSha: repo.headSha,
      baseSha: repo.baseSha,
      files: [
        {
          filename: "src/delta.ts",
          patch: "@@ -1,2 +1,2 @@\n-old\n+new",
        },
      ],
    });

    const singleContexts: HarnessContext[] = [];
    const singleHarness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        singleContexts.push(ctx);
        return reviewJson([]);
      },
    };
    await produceReview(
      makeReq(api, singleHarness, repo.dir, { model: "openai/gpt-5.4" }),
    );
    expect(singleContexts[0]!.cacheKey).toBe("loupe/acme/app/code");

    const ensembleContexts: HarnessContext[] = [];
    const ensembleHarness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        ensembleContexts.push(ctx);
        return reviewJson([]);
      },
    };
    await produceReview(
      makeReq(api, ensembleHarness, repo.dir, {
        ensembleModels: ["openai/gpt-5.4", "anthropic/claude-opus-4-6"],
      }),
    );
    expect(ensembleContexts.map((c) => c.cacheKey)).toEqual([
      "loupe/acme/app/code/whip/openai/gpt-5.4",
      "loupe/acme/app/code/whip/anthropic/claude-opus-4-6",
    ]);
  });

  it("wires full model provenance, onResolvedModel, verifiedBy, durationMs, trace usage, and drawer attribution", async () => {
    const repo = createTempGitRepo();
    const api = makeOctokit({
      headSha: repo.headSha,
      baseSha: repo.baseSha,
      files: [
        {
          filename: "src/delta.ts",
          patch:
            "@@ -1,3 +1,3 @@\n export function greet(name: string) {\n-  return `hi ${name}`;\n+  return `hey ${name.trim()}`;\n }",
        },
      ],
    });

    const seenEvents: HarnessTraceEvent[] = [];
    const singleHarness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          ctx.onResolvedModel?.("anthropic/claude-sonnet-4-6");
          ctx.trace?.({
            type: "usage",
            inputTokens: 400,
            outputTokens: 80,
            cacheReadTokens: 200,
            cacheWriteTokens: 50,
            totalTokens: 730,
            phase: ctx.phase,
          });
          return JSON.stringify({
            verdicts: [
              { index: 0, real: true, reason: "confirmed" },
              { index: 1, real: true, reason: "confirmed concern" },
            ],
          });
        }
        ctx.onResolvedModel?.("openai/gpt-5.4-mini");
        ctx.trace?.({
          type: "usage",
          inputTokens: 1000,
          outputTokens: 250,
          cacheReadTokens: 600,
          cacheWriteTokens: 100,
          totalTokens: 1950,
          phase: ctx.phase,
        });
        return reviewJson(
          [
            {
              path: "src/delta.ts",
              line: 2,
              severity: "warning",
              title: "Trim crash on null",
              body: "name may be undefined at runtime.",
            },
            {
              path: "src/delta.ts",
              line: 99,
              severity: "nit",
              title: "Off-diff note",
              body: "Not in diff.",
            },
          ],
          {
            concerns: [
              {
                title: "Missing input validation",
                detail: "API boundary does not validate name.",
                severity: "warning",
              },
            ],
          },
        );
      },
    };

    const single = await produceReview(
      makeReq(api, singleHarness, repo.dir, {
        model: "openai/gpt-5.4",
        verifyModel: "anthropic/claude-opus-4-6",
        profile: "assertive",
        trace: (e) => seenEvents.push(e),
      }),
    );

    expect(single.inline[0]!.model).toBe("openai/gpt-5.4-mini");
    expect(single.inline[0]!.verifiedBy).toBe("anthropic/claude-sonnet-4-6");
    expect(single.dropped[0]!.model).toBe("openai/gpt-5.4-mini");
    expect(single.review.concerns[0]!.model).toBe("openai/gpt-5.4-mini");
    expect(single.diagnostics.model).toBe("openai/gpt-5.4-mini");
    expect(single.diagnostics.harness).toBe("whip");
    expect(single.diagnostics.verifyModel).toBe("anthropic/claude-sonnet-4-6");
    expect(single.diagnostics.verifyHarness).toBe("whip");
    expect(single.diagnostics.durationMs).toBeGreaterThanOrEqual(0);
    expect(single.diagnostics.usage).toEqual({
      inputTokens: 1400,
      outputTokens: 330,
      cacheReadTokens: 800,
      cacheWriteTokens: 150,
    });
    expect(seenEvents.filter((e) => e.type === "usage")).toHaveLength(2);

    // Ensemble drawer attribution for Lower-confidence findings and Additional findings.
    const api2 = makeOctokit({
      headSha: repo.headSha,
      baseSha: repo.baseSha,
      files: [
        {
          filename: "src/delta.ts",
          patch:
            "@@ -1,3 +1,3 @@\n export function greet(name: string) {\n-  return `hi ${name}`;\n+  return `hey ${name.trim()}`;\n }",
        },
        {
          filename: "src/large.ts",
          patch:
            "@@ -1,3 +1,4 @@\n export function compute(x: number) {\n+  const doubled = x * 2;\n   return doubled;\n }",
        },
      ],
    });
    const ensembleHarness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          return JSON.stringify({
            verdicts: [
              { index: 0, real: true, reason: "confirmed" },
              { index: 1, real: true, reason: "confirmed" },
            ],
          });
        }
        if (ctx.model === "openai/gpt-5.4") {
          return reviewJson([
            {
              path: "src/delta.ts",
              line: 2,
              severity: "blocker",
              body: "Blocker shared",
            },
            {
              path: "src/large.ts",
              line: 2,
              severity: "nit",
              body: "Shared overflow nit",
            },
            {
              path: "src/large.ts",
              line: 3,
              severity: "nit",
              body: "Minority nit only from gpt",
            },
          ]);
        }
        return reviewJson([
          {
            path: "src/delta.ts",
            line: 2,
            severity: "blocker",
            body: "Blocker shared",
          },
          {
            path: "src/large.ts",
            line: 2,
            severity: "nit",
            body: "Shared overflow nit",
          },
        ]);
      },
    };
    const posted = await runReview(
      makeReq(api2, ensembleHarness, repo.dir, {
        ensembleModels: ["openai/gpt-5.4", "anthropic/claude-opus-4-6"],
        maxComments: 1,
        profile: "assertive",
      }),
    );
    expect(posted.diagnostics.panelModels).toEqual([
      "openai/gpt-5.4",
      "anthropic/claude-opus-4-6",
    ]);
    const commentCall = api2.issues.createComment.mock.calls[0] as
      | [{ body: string }]
      | undefined;
    const summaryBody = commentCall?.[0].body ?? "";
    expect(summaryBody).toContain("Lower-confidence findings");
    expect(summaryBody).toContain("(`gpt-5.4`) Minority nit only from gpt");
    expect(summaryBody).toContain("Additional findings");
    expect(summaryBody).toContain(
      "(`gpt-5.4`, `claude-opus-4-6`) Shared overflow nit",
    );
  });

  it("caps verifyMaxTurns to DEFAULT_VERIFY_MAX_TURNS, repairs invalid verifier JSON, and picks cross-family majority verifier", async () => {
    expect(DEFAULT_VERIFY_MAX_TURNS).toBe(6);
    const repo = createTempGitRepo();
    const api = makeOctokit({
      headSha: repo.headSha,
      baseSha: repo.baseSha,
      files: [
        {
          filename: "src/delta.ts",
          patch:
            "@@ -1,3 +1,3 @@\n export function greet(name: string) {\n-  return `hi ${name}`;\n+  return `hey ${name.trim()}`;\n }",
        },
        {
          filename: "src/large.ts",
          patch:
            "@@ -1,3 +1,4 @@\n export function compute(x: number) {\n+  const doubled = x * 2;\n   return doubled;\n }",
        },
      ],
    });

    // 1) Verify maxTurns cap (20 -> 6) + one-shot JSON repair recovers invalid verifier output.
    const verifyContexts: HarnessContext[] = [];
    const repairHarness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          verifyContexts.push(ctx);
          return "I checked both findings. #0 is real, #1 is not real.";
        }
        if (ctx.phase?.endsWith(":repair")) {
          verifyContexts.push(ctx);
          return JSON.stringify({
            verdicts: [
              { index: 0, real: true, reason: "confirmed" },
              { index: 1, real: false, reason: "false positive" },
            ],
          });
        }
        return reviewJson([
          {
            path: "src/delta.ts",
            line: 2,
            severity: "warning",
            body: "Real issue",
          },
          {
            path: "src/large.ts",
            line: 2,
            severity: "warning",
            body: "False positive",
          },
        ]);
      },
    };
    const repaired = await produceReview(
      makeReq(api, repairHarness, repo.dir, {
        model: "openai/gpt-5.4",
        maxTurns: 20,
      }),
    );
    expect(repaired.diagnostics.verify).toBe("passed");
    expect(repaired.diagnostics.verifyDropped).toBe(1);
    expect(repaired.inline).toHaveLength(1);
    expect(repaired.inline[0]!.body).toBe("Real issue");
    expect(repaired.inline[0]!.verifiedBy).toBe("openai/gpt-5.4");
    expect(verifyContexts).toHaveLength(2);
    expect(verifyContexts[0]!.maxTurns).toBe(6);
    expect(verifyContexts[1]!.agentic).toBe(false);
    expect(verifyContexts[1]!.maxTurns).toBe(1);
    expect(verifyContexts[1]!.reasoning).toBe("low");

    // 2) Lower explicit maxTurns (< 6) is preserved rather than inflated.
    let lowVerifyTurns: number | undefined;
    const lowTurnHarness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          lowVerifyTurns = ctx.maxTurns;
          return JSON.stringify({
            verdicts: [{ index: 0, real: true, reason: "confirmed" }],
          });
        }
        return reviewJson([
          {
            path: "src/delta.ts",
            line: 2,
            severity: "warning",
            body: "Real issue",
          },
        ]);
      },
    };
    await produceReview(
      makeReq(api, lowTurnHarness, repo.dir, {
        model: "openai/gpt-5.4",
        maxTurns: 3,
      }),
    );
    expect(lowVerifyTurns).toBe(3);

    // 3) Majority ensemble verification picks a cross-family surviving leg when verifyModel is unset.
    let chosenMajorityVerifyModel: string | undefined;
    const crossFamilyHarness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          chosenMajorityVerifyModel = ctx.model;
          return JSON.stringify({
            verdicts: [{ index: 0, real: true, reason: "confirmed" }],
          });
        }
        // Two OpenAI legs agree on the finding; Anthropic leg does not.
        if (ctx.model?.startsWith("openai/")) {
          return reviewJson([
            {
              path: "src/delta.ts",
              line: 2,
              severity: "warning",
              body: "Shared openai finding",
            },
          ]);
        }
        return reviewJson([]);
      },
    };
    const crossFamily = await produceReview(
      makeReq(api, crossFamilyHarness, repo.dir, {
        model: "openai/gpt-5.4",
        ensembleModels: [
          "openai/gpt-5.4",
          "openai/gpt-5.4-mini",
          "anthropic/claude-opus-4-6",
        ],
      }),
    );
    expect(chosenMajorityVerifyModel).toBe("anthropic/claude-opus-4-6");
    expect(crossFamily.diagnostics.verifyModel).toBe(
      "anthropic/claude-opus-4-6",
    );
    expect(crossFamily.inline[0]!.verifiedBy).toBe("anthropic/claude-opus-4-6");
  });
});

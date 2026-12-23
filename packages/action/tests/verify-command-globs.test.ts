import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Harness, HarnessContext } from "@loupe/harness";
import { afterEach, describe, expect, it, vi } from "vitest";

const capturedPrompts: string[] = [];

const fakeHarness: Harness = {
  name: "fake-harness",
  credentialKeys: [],
  available: async () => true,
  review: async (ctx: HarnessContext) => {
    capturedPrompts.push(ctx.userPrompt);
    return JSON.stringify({ summary: "Checked SQL migration.", findings: [] });
  },
};

vi.mock("@loupe/harness", async () => {
  const actual =
    await vi.importActual<Record<string, unknown>>("@loupe/harness");
  return {
    ...actual,
    getHarness: vi.fn(() => fakeHarness),
  };
});

const mockPull = {
  title: "Add user index migration",
  body: "",
  baseSha: "a".repeat(40),
  headSha: "b".repeat(40),
  author: "dev",
  files: [
    {
      path: "migrations/001_add_index.sql",
      status: "added" as const,
      patch: "@@ -0,0 +1,1 @@\n+CREATE INDEX idx_users_email ON users(email);",
      additions: 1,
      deletions: 0,
    },
  ],
};

vi.mock("@loupe/core", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("@loupe/core");
  return {
    ...actual,
    makeOctokit: () => ({
      repos: {
        compareCommitsWithBasehead: vi.fn(async () => ({
          data: {
            status: "ahead",
            files: mockPull.files.map((f) => ({ filename: f.path })),
          },
        })),
      },
    }),
    fetchPullContext: vi.fn(async () => mockPull),
    fetchConventions: vi.fn(async () => ({ text: "", found: [] })),
    listResolvedLoupeFindings: vi.fn(async () => []),
    getLastReviewed: vi.fn(async () => ({
      lastSha: undefined,
      priorCommentCount: 0,
    })),
    checkPublishable: vi.fn(async () => ({ ok: true as const })),
    checkPrOpen: vi.fn(async () => ({ ok: true as const })),
    postReview: vi.fn(async () => ({
      inlineCount: 0,
      requestedChanges: false,
      summaryBody: "",
    })),
    upsertCombinedSummary: vi.fn(async () => {}),
    publishReview: vi.fn(async () => "summary"),
  };
});

import type { Config } from "../src/config";
import { runReviews } from "../src/orchestrate";

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: vi.fn(() => logger),
} as never;

const dirsToClean: string[] = [];

afterEach(() => {
  capturedPrompts.length = 0;
  for (const dir of dirsToClean.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("verifyCommandGlobs action-to-core integration", () => {
  it("executes verifyCommand end-to-end for a SQL-only reviewer when custom verifyCommandGlobs matches **/*.sql", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "loupe-vc-e2e-"));
    dirsToClean.push(workdir);
    mkdirSync(join(workdir, "migrations"), { recursive: true });
    writeFileSync(
      join(workdir, "migrations/001_add_index.sql"),
      "CREATE INDEX idx_users_email ON users(email);\n",
    );
    const configPath = join(workdir, ".loupe.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        reviewers: [
          {
            name: "migrations",
            prompt: "Review SQL migrations.",
            include: ["**/*.sql"],
            verify: false,
          },
        ],
      }),
    );

    const marker = join(workdir, "sql-check.ran");
    const cmd = `printf ran >> ${marker}; printf 'migrations/001_add_index.sql(1,1): error SQL001 missing CONCURRENTLY\\n'`;

    const baseCfg: Config = {
      token: "ghp_test",
      owner: "o",
      repo: "r",
      pullNumber: 1,
      harnessName: "fake-harness",
      explicitInputs: { harnessName: "fake-harness" as never },
      workdir,
      conventionPaths: [],
      providers: [],
      model: "test-model",
      profile: "chill",
      timezone: "UTC",
      configPath,
      verify: false,
      full: true,
      ensembleModels: [],
      skills: [],
      verifyCommand: cmd,
      verifyCommandGlobs: ["**/*.sql"],
      crossReviewerDedup: true,
      streamingPublication: false,
    };

    const outcomes = await runReviews(baseCfg, logger);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]?.ok).toBe(true);
    expect(existsSync(marker)).toBe(true);
    expect(readFileSync(marker, "utf8")).toBe("ran");
    expect(capturedPrompts).toHaveLength(1);
    expect(capturedPrompts[0]).toContain("SQL001 missing CONCURRENTLY");

    // Control: without custom verifyCommandGlobs, the same SQL-only reviewer
    // does not trigger the default TS/JS verifyCommand.
    const defaultMarker = join(workdir, "default-check.ran");
    const defaultCmd = `printf ran >> ${defaultMarker}`;
    capturedPrompts.length = 0;

    const skippedOutcomes = await runReviews(
      {
        ...baseCfg,
        verifyCommand: defaultCmd,
        verifyCommandGlobs: undefined,
      },
      logger,
    );
    expect(skippedOutcomes).toHaveLength(1);
    expect(skippedOutcomes[0]?.ok).toBe(true);
    expect(existsSync(defaultMarker)).toBe(false);
  });
});

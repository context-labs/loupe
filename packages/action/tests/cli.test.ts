import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { createReviewRunCache, type ProducedReview } from "@loupe/core";
import type { Harness } from "@loupe/harness";
import type { Logger } from "@loupe/logger";
import type { Octokit } from "@octokit/rest";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  buildLocalReviewerSpecs,
  executeCliReview,
  formatLocalReviewText,
  parseCliEnsemble,
  parsePr,
  readPackageVersion,
  resolveCliReviewerOptions,
  resolveEvalConfigPath,
  resolveToken,
} from "../src/cli";
import type { LoupeSettings, Reviewer } from "../src/reviewers";

describe("CLI helpers", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("reads release version dynamically from packages/action/package.json (not 0.1.0 placeholder)", () => {
    const pkg = JSON.parse(
      readFileSync(join(__dirname, "..", "package.json"), "utf8"),
    ) as { version: string };
    const version = readPackageVersion();
    expect(version).toBe(pkg.version);
    expect(version).not.toBe("0.1.0");
    const [major = 0, minor = 0] = version.split(".").map(Number);
    expect(major > 0 || minor >= 27).toBe(true);
  });

  it("trims parsePr input and rejects pullNumber <= 0", () => {
    expect(parsePr("  acme/app#42  ")).toEqual({
      owner: "acme",
      repo: "app",
      pullNumber: 42,
    });
    expect(parsePr(" https://github.com/acme/app/pull/7 ")).toEqual({
      owner: "acme",
      repo: "app",
      pullNumber: 7,
    });
    expect(() => parsePr("acme/app#0")).toThrow(/Could not parse PR/);
    expect(() => parsePr("https://github.com/acme/app/pull/0")).toThrow(
      /Could not parse PR/,
    );
  });

  it("falls back to GH_TOKEN and passes a timeout to gh auth token", () => {
    vi.stubEnv("GITHUB_TOKEN", "");
    vi.stubEnv("GH_TOKEN", "gho_from_gh_token");
    const spawn = vi.fn();
    expect(resolveToken(undefined, spawn as any)).toBe("gho_from_gh_token");
    expect(spawn).not.toHaveBeenCalled();

    vi.stubEnv("GH_TOKEN", "");
    spawn.mockReturnValue({ status: 0, stdout: "gho_from_cli\n" });
    expect(resolveToken(undefined, spawn as any)).toBe("gho_from_cli");
    expect(spawn).toHaveBeenCalledWith(
      "gh",
      ["auth", "token"],
      expect.objectContaining({ encoding: "utf8", timeout: 10_000 }),
    );
  });

  it("honors whenChanged, merges CLI --skills with reviewer skills, and lets explicit CLI flags override config defaults", () => {
    const reviewer: Reviewer = {
      name: "backend",
      whenChanged: ["packages/server/**"],
      skills: ["skills/a.md"],
      verify: true,
      agentic: true,
      promptCache: true,
      reasoning: "low",
      profile: "quiet",
      maxTurns: 5,
      maxComments: 3,
      priorComments: "keep",
      cacheRetention: "short",
      dirs: ["packages/server"],
    };
    const settings: LoupeSettings = {
      verify: true,
      promptCache: true,
      cacheRetention: "short",
    };

    const resolved = resolveCliReviewerOptions({
      reviewer,
      settings,
      cli: {
        verify: false,
        verifyExplicit: true,
        agentic: false,
        agenticExplicit: true,
        promptCache: false,
        promptCacheExplicit: true,
        cacheRetention: "long",
        reasoning: "high",
        profile: "assertive",
        maxTurns: 12,
        maxComments: 8,
        priorComments: "delete",
        dir: "packages/api",
        skills: ["skills/b.md", "skills/a.md"],
      },
      base: {
        harnessName: "whip",
        model: "moonshotai/kimi-k3.1-pro",
        profile: "chill",
        cacheRetention: "none",
      },
    });

    expect(resolved.whenChanged).toEqual(["packages/server/**"]);
    expect(resolved.skills).toEqual(["skills/a.md", "skills/b.md"]);
    expect(resolved.verify).toBe(false);
    expect(resolved.agentic).toBe(false);
    expect(resolved.promptCache).toBe(false);
    expect(resolved.cacheRetention).toBe("long");
    expect(resolved.reasoning).toBe("high");
    expect(resolved.profile).toBe("assertive");
    expect(resolved.maxTurns).toBe(12);
    expect(resolved.maxComments).toBe(8);
    expect(resolved.priorComments).toBe("delete");
    expect(resolved.dirs).toEqual(["packages/api"]);

    // Without explicit CLI overrides, reviewer and settings defaults apply.
    const fromConfig = resolveCliReviewerOptions({
      reviewer: {
        ...reviewer,
        verify: undefined,
        promptCache: undefined,
        cacheRetention: undefined,
      },
      settings: { verify: false, promptCache: false },
      cli: {
        verify: true,
        verifyExplicit: false,
        agentic: true,
        agenticExplicit: false,
        promptCache: true,
        promptCacheExplicit: false,
      },
      base: {
        harnessName: "whip",
        model: "moonshotai/kimi-k3.1-pro",
        profile: "chill",
        cacheRetention: "long",
      },
    });
    expect(fromConfig.verify).toBe(false);
    expect(fromConfig.agentic).toBe(true);
    expect(fromConfig.promptCache).toBe(false);
    expect(fromConfig.cacheRetention).toBe("long");
    expect(fromConfig.reasoning).toBe("low");
    expect(fromConfig.profile).toBe("quiet");
  });

  it("renders PR-level concerns in loupe local text output", () => {
    const out = formatLocalReviewText({
      baseRef: "origin/main",
      headSha: "abcdef1234567890",
      fileCount: 2,
      counts: { blocker: 1, warning: 0, nit: 0, total: 1 },
      reviewers: [{ name: "code", ok: true, summary: "One concern found." }],
      findings: [],
      concerns: [
        {
          reviewer: "code",
          severity: "blocker",
          title: "Missing rollback",
          detail: "Migration drops column without backfill.",
        },
      ],
    });
    expect(out).toContain("Concerns:");
    expect(out).toContain("🔴 blocker (code) - Missing rollback");
    expect(out).toContain("  Migration drops column without backfill.");
  });

  it("validates --ensemble length and duplicate canonical models in parseCliEnsemble", () => {
    expect(parseCliEnsemble(undefined)).toBeUndefined();
    expect(() => parseCliEnsemble("")).toThrow(/at least 2 models/i);
    expect(() => parseCliEnsemble("   ")).toThrow(/at least 2 models/i);
    expect(() => parseCliEnsemble(",,")).toThrow(/at least 2 models/i);
    expect(() => parseCliEnsemble("openai/gpt-5.4")).toThrow(
      /at least 2 models/i,
    );
    expect(() => parseCliEnsemble("openai/gpt-5.4,OpenAI:GPT-5.4")).toThrow(
      /duplicate canonical model/i,
    );
    expect(
      parseCliEnsemble(" openai/gpt-5.4 , anthropic/claude-opus-4-6 "),
    ).toEqual(["openai/gpt-5.4", "anthropic/claude-opus-4-6"]);
  });

  it("resolves eval config path once across absolute, CWD-relative, and repoDir-relative locations", () => {
    const dir = mkdtempSync(join(tmpdir(), "loupe-cli-eval-cfg-"));
    const repoDir = join(dir, "repo");
    const absPath = join(dir, "abs.json");
    try {
      expect(resolveEvalConfigPath(absPath, repoDir)).toBe(absPath);

      // Non-existent relative path in CWD falls back to repoDir.
      const missingRel = ".loupe-nonexistent-eval-test.json";
      expect(resolveEvalConfigPath(missingRel, repoDir)).toBe(
        resolve(repoDir, missingRel),
      );

      // Existing relative path from CWD resolves against CWD rather than repoDir.
      expect(resolveEvalConfigPath("package.json", repoDir)).toBe(
        resolve("package.json"),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves harnesses inside each loupe local spec.run() so one broken reviewer harness does not block peers", async () => {
    const fakeHarness = (name: string): Harness => ({
      name,
      credentialKeys: [],
      available: async () => true,
      review: vi.fn(async () => "{}"),
    });
    const resolveOne = vi.fn(async (name: string) => {
      if (name === "codex") {
        throw new Error('Harness "codex" CLI is not installed.');
      }
      return { harness: fakeHarness(name), harnessEnv: {} };
    });
    const produce = vi.fn(
      async (opts: { reviewerName?: string }) =>
        ({
          reviewerName: opts.reviewerName,
          inline: [],
          overflow: [],
          dropped: [],
          uncertain: [],
          headSha: "a".repeat(40),
          fileCount: 1,
          headPaths: new Set(["a.ts"]),
          refreshPaths: new Set(["a.ts"]),
          review: { summary: "ok", findings: [], concerns: [], highlights: [] },
          diagnostics: {} as ProducedReview["diagnostics"],
        }) as unknown as ProducedReview,
    );
    const silentLogger: Logger = {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
      child: () => silentLogger,
    };

    // Building specs must not resolve harnesses eagerly or throw.
    const specs = buildLocalReviewerSpecs({
      reviewers: [
        { name: "broken", harness: "codex" },
        { name: "healthy", harness: "pi" },
      ],
      settings: {},
      diff: {
        baseRef: "origin/main",
        headSha: "a".repeat(40),
        title: "Local review",
        description: "",
        headPaths: new Set<string>(),
        files: [],
      },
      workdir: "/tmp/repo",
      conventionPaths: [],
      harnessName: "whip",
      model: "openai/gpt-5.4",
      profile: "chill",
      verify: false,
      verifyExplicit: true,
      agentic: true,
      agenticExplicit: false,
      runCache: createReviewRunCache(),
      logger: silentLogger,
      resolveOne,
      produce: produce as unknown as Parameters<
        typeof buildLocalReviewerSpecs
      >[0]["produce"],
    });
    expect(resolveOne).not.toHaveBeenCalled();

    const settled = await Promise.all(
      specs.map(async (spec) => {
        try {
          const produced = await spec.run();
          return { name: spec.label, ok: true as const, produced };
        } catch (err) {
          return {
            name: spec.label,
            ok: false as const,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }),
    );

    expect(settled[0]).toEqual({
      name: "broken",
      ok: false,
      error: 'Harness "codex" CLI is not installed.',
    });
    expect(settled[1]?.ok).toBe(true);
    expect(produce).toHaveBeenCalledTimes(1);
    expect(produce.mock.calls[0]?.[0]?.reviewerName).toBe("healthy");
  });

  it("blocks agentic loupe review from unrelated directories/repos before invoking the reviewer and allows matching checkouts or --no-agentic", async () => {
    const tempDirs: string[] = [];
    const makeRepo = (remoteUrl: string): { dir: string; headSha: string } => {
      const dir = mkdtempSync(join(tmpdir(), "loupe-cli-review-repo-"));
      tempDirs.push(dir);
      execFileSync("git", ["init", "-q"], { cwd: dir });
      execFileSync("git", ["config", "user.email", "test@example.com"], {
        cwd: dir,
      });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
      writeFileSync(join(dir, "README.md"), "hello\n");
      execFileSync("git", ["add", "README.md"], { cwd: dir });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
      execFileSync("git", ["remote", "add", "origin", remoteUrl], { cwd: dir });
      const headSha = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: dir,
        encoding: "utf8",
      }).trim();
      return { dir, headSha };
    };

    try {
      const matching = makeRepo("https://github.com/acme/target-repo.git");
      const unrelatedRepo = makeRepo("https://github.com/acme/other-repo.git");
      const nonGitDir = mkdtempSync(join(tmpdir(), "loupe-cli-review-home-"));
      tempDirs.push(nonGitDir);

      const makeOctokit = (headSha: string) => {
        const get = vi.fn(async () => ({
          data: { head: { sha: headSha, ref: "feat/pr" } },
        }));
        return {
          octokit: { pulls: { get } } as unknown as Octokit,
          get,
        };
      };

      // 1) Non-git directory (e.g. $HOME) fails closed before invoking run().
      const runNonGit = vi.fn(async () => ({}) as never);
      const api1 = makeOctokit(matching.headSha);
      await expect(
        executeCliReview({
          octokit: api1.octokit,
          owner: "acme",
          repo: "target-repo",
          pullNumber: 42,
          workdir: nonGitDir,
          entries: [{ agentic: true, run: runNonGit }],
        }),
      ).rejects.toThrow(/not a valid git checkout/);
      expect(runNonGit).not.toHaveBeenCalled();

      // 2) Unrelated repository fails closed before invoking run().
      const runWrongRepo = vi.fn(async () => ({}) as never);
      const api2 = makeOctokit(unrelatedRepo.headSha);
      await expect(
        executeCliReview({
          octokit: api2.octokit,
          owner: "acme",
          repo: "target-repo",
          pullNumber: 42,
          workdir: unrelatedRepo.dir,
          entries: [{ agentic: true, run: runWrongRepo }],
        }),
      ).rejects.toThrow(/do not match acme\/target-repo/);
      expect(runWrongRepo).not.toHaveBeenCalled();

      // 3) Matching repository at wrong HEAD fails closed before invoking run().
      const runWrongSha = vi.fn(async () => ({}) as never);
      const api3 = makeOctokit("0".repeat(40));
      await expect(
        executeCliReview({
          octokit: api3.octokit,
          owner: "acme",
          repo: "target-repo",
          pullNumber: 42,
          workdir: matching.dir,
          entries: [{ agentic: true, run: runWrongSha }],
        }),
      ).rejects.toThrow(/does not match PR head/);
      expect(runWrongSha).not.toHaveBeenCalled();

      // 4) Matching repository and PR head SHA runs with checkoutValid: true.
      const runMatching = vi.fn(async () => ({}) as never);
      const api4 = makeOctokit(matching.headSha);
      await executeCliReview({
        octokit: api4.octokit,
        owner: "acme",
        repo: "target-repo",
        pullNumber: 42,
        workdir: matching.dir,
        entries: [{ agentic: true, run: runMatching }],
      });
      expect(api4.get).toHaveBeenCalledWith({
        owner: "acme",
        repo: "target-repo",
        pull_number: 42,
      });
      expect(runMatching).toHaveBeenCalledWith(true, matching.headSha);

      // 5) Non-agentic (--no-agentic) review from an unrelated dir passes checkoutValid: false.
      const runDiffOnly = vi.fn(async () => ({}) as never);
      const api5 = makeOctokit(matching.headSha);
      await executeCliReview({
        octokit: api5.octokit,
        owner: "acme",
        repo: "target-repo",
        pullNumber: 42,
        workdir: nonGitDir,
        entries: [{ agentic: false, run: runDiffOnly }],
      });
      expect(api5.get).not.toHaveBeenCalled();
      expect(runDiffOnly).toHaveBeenCalledWith(false, undefined);
    } finally {
      for (const dir of tempDirs) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
});

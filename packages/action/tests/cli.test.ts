import { readFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  formatLocalReviewText,
  parsePr,
  readPackageVersion,
  resolveCliReviewerOptions,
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
});

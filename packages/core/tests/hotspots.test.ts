import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  collectChurnHotspots,
  formatHotspotsForPrompt,
  loadIncidentMemory,
  type FileHotspot,
} from "../src/hotspots";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function git(
  cwd: string,
  args: readonly string[],
  extraEnv: Record<string, string> = {},
): string {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.com",
      ...extraEnv,
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

function initRepo(): string {
  const dir = makeTempDir("loupe-hotspots-git-");
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.name", "Test User"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  return dir;
}

function commitFile(
  repoDir: string,
  relPath: string,
  content: string,
  message: string,
  isoDate?: string,
): void {
  const abs = join(repoDir, relPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, "utf8");
  git(repoDir, ["add", "--", relPath]);
  const env: Record<string, string> = isoDate
    ? { GIT_AUTHOR_DATE: isoDate, GIT_COMMITTER_DATE: isoDate }
    : {};
  git(repoDir, ["commit", "-m", message], env);
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop() as string, { recursive: true, force: true });
  }
});

describe("collectChurnHotspots", () => {
  it("counts commits, fixes, reverts, scores, risk tiers, and sorts by score descending", async () => {
    const repo = initRepo();

    // High risk: 5 commits (1 feat, 3 fixes/hotfix, 1 revert) => score = 5 + 3*2 + 1*3 = 14
    commitFile(repo, "src/auth.ts", "v1\n", "feat: add auth middleware");
    commitFile(repo, "src/auth.ts", "v2\n", "fix: handle expired session");
    commitFile(repo, "src/auth.ts", "v3\n", "fix(auth): prevent token race");
    commitFile(repo, "src/auth.ts", "v4\n", "chore: hotfix refresh loop");
    commitFile(
      repo,
      "src/auth.ts",
      "v5\n",
      'Revert "chore: hotfix refresh loop"',
    );

    // Elevated by defect count: 3 commits (1 feat, 1 fix!, 1 bugfix) => score = 3 + 2*2 = 7
    commitFile(repo, "src/retry.ts", "v1\n", "feat: add retry helper");
    commitFile(repo, "src/retry.ts", "v2\n", "fix!: cap backoff delay");
    commitFile(repo, "src/retry.ts", "v3\n", "chore: bugfix jitter sign");

    // Elevated by commit count (>= 6): 6 normal commits => score = 6
    for (let i = 1; i <= 6; i++) {
      commitFile(repo, "src/billing.ts", `v${i}\n`, `feat: billing step ${i}`);
    }

    // Normal: 2 normal commits => score = 2
    commitFile(repo, "src/utils.ts", "v1\n", "feat: add util");
    commitFile(repo, "src/utils.ts", "v2\n", "refactor: simplify util");

    // High risk via regression keyword + 8 commits
    for (let i = 1; i <= 5; i++) {
      commitFile(repo, "src/queue.ts", `v${i}\n`, `feat: queue update ${i}`);
    }
    commitFile(repo, "src/queue.ts", "v6\n", "fix: drain stuck item");
    commitFile(repo, "src/queue.ts", "v7\n", "chore: regression in worker ack");
    commitFile(repo, "src/queue.ts", "v8\n", "fix(queue): guard empty batch");

    const hotspots = await collectChurnHotspots({
      workdir: repo,
      files: [
        "src/utils.ts",
        "src/billing.ts",
        "src/auth.ts",
        "./src/auth.ts",
        "src/retry.ts",
        "src/queue.ts",
      ],
    });

    expect(hotspots.map((h) => h.path)).toEqual([
      "src/auth.ts",
      "src/queue.ts",
      "src/retry.ts",
      "src/billing.ts",
      "src/utils.ts",
    ]);

    const auth = hotspots[0]!;
    expect(auth).toMatchObject({
      path: "src/auth.ts",
      commits: 5,
      fixCommits: 3,
      revertCommits: 1,
      score: 14,
      risk: "high",
    });
    expect(auth.fixRatio).toBeCloseTo(0.8, 5);
    expect(auth.recentFixSubjects).toEqual([
      'Revert "chore: hotfix refresh loop"',
      "chore: hotfix refresh loop",
      "fix(auth): prevent token race",
    ]);

    const queue = hotspots[1]!;
    expect(queue).toMatchObject({
      path: "src/queue.ts",
      commits: 8,
      fixCommits: 3,
      revertCommits: 0,
      score: 14,
      risk: "high",
    });
    expect(queue.fixRatio).toBeCloseTo(3 / 8, 5);

    const retry = hotspots[2]!;
    expect(retry).toMatchObject({
      path: "src/retry.ts",
      commits: 3,
      fixCommits: 2,
      revertCommits: 0,
      score: 7,
      risk: "elevated",
    });

    const billing = hotspots[3]!;
    expect(billing).toMatchObject({
      path: "src/billing.ts",
      commits: 6,
      fixCommits: 0,
      revertCommits: 0,
      fixRatio: 0,
      score: 6,
      risk: "elevated",
      recentFixSubjects: [],
    });

    const utils = hotspots[4]!;
    expect(utils).toMatchObject({
      path: "src/utils.ts",
      commits: 2,
      fixCommits: 0,
      revertCommits: 0,
      score: 2,
      risk: "normal",
    });
  });

  it("respects sinceDays window and ignores merge commits", async () => {
    const repo = initRepo();

    // Backdated commit 200 days ago (outside 30-day window).
    const oldDate = new Date(
      Date.now() - 200 * 24 * 60 * 60 * 1000,
    ).toISOString();
    commitFile(repo, "src/app.ts", "old\n", "fix: ancient bug", oldDate);
    commitFile(repo, "src/app.ts", "new\n", "feat: recent change");

    // Create a merge commit touching src/app.ts.
    git(repo, ["checkout", "-b", "side"]);
    commitFile(repo, "src/other.ts", "side\n", "feat: side change");
    git(repo, ["checkout", "main"]);
    git(repo, ["merge", "--no-ff", "side", "-m", "fix: merge branch"]);

    const hotspots = await collectChurnHotspots({
      workdir: repo,
      files: ["src/app.ts"],
      sinceDays: 30,
    });

    expect(hotspots).toHaveLength(1);
    expect(hotspots[0]).toMatchObject({
      path: "src/app.ts",
      commits: 1,
      fixCommits: 0,
      revertCommits: 0,
      risk: "normal",
    });
  });

  it("rejects flag-injection paths, traversals, absolute paths, and outside symlinks while handling spaces", async () => {
    const repo = initRepo();
    const outside = makeTempDir("loupe-hotspots-outside-");
    writeFileSync(join(outside, "secret.ts"), "secret\n", "utf8");
    symlinkSync(join(outside, "secret.ts"), join(repo, "escape.ts"));

    commitFile(repo, "src/my file.ts", "v1\n", "feat: spaced file");
    commitFile(repo, "src/my file.ts", "v2\n", "fix: handle space");

    const hotspots = await collectChurnHotspots({
      workdir: repo,
      files: [
        "-n",
        "--exec=touch /tmp/pwned",
        "--since=1970-01-01",
        "../outside/secret.ts",
        "/etc/passwd",
        "escape.ts",
        "src/bad\nname.ts",
        "src/my file.ts",
      ],
    });

    expect(hotspots).toHaveLength(1);
    expect(hotspots[0]).toMatchObject({
      path: "src/my file.ts",
      commits: 2,
      fixCommits: 1,
      revertCommits: 0,
    });
  });

  it("handles non-git directories, missing dirs, untracked files, and maxFiles gracefully", async () => {
    const nonGit = makeTempDir("loupe-hotspots-nongit-");
    writeFileSync(join(nonGit, "a.ts"), "x\n", "utf8");
    expect(
      await collectChurnHotspots({ workdir: nonGit, files: ["a.ts"] }),
    ).toEqual([]);
    expect(
      await collectChurnHotspots({
        workdir: join(nonGit, "does-not-exist"),
        files: ["a.ts"],
      }),
    ).toEqual([]);

    const repo = initRepo();
    commitFile(repo, "src/a.ts", "1\n", "feat: a");
    commitFile(repo, "src/b.ts", "1\n", "feat: b");
    writeFileSync(join(repo, "src/untracked.ts"), "u\n", "utf8");

    expect(
      await collectChurnHotspots({
        workdir: repo,
        files: ["src/untracked.ts"],
      }),
    ).toEqual([]);

    const capped = await collectChurnHotspots({
      workdir: repo,
      files: ["src/a.ts", "src/b.ts"],
      maxFiles: 1,
      concurrency: 1,
    });
    expect(capped).toHaveLength(1);
    expect(capped[0]?.path).toBe("src/a.ts");

    expect(
      await collectChurnHotspots({
        workdir: repo,
        files: ["src/a.ts"],
        maxFiles: 0,
      }),
    ).toEqual([]);
  });

  it("short-circuits depth-1 shallow checkouts when minRisk is elevated without losing normal callers", async () => {
    const upstream = initRepo();
    commitFile(upstream, "src/a.ts", "v1\n", "feat: initial");
    commitFile(upstream, "src/a.ts", "v2\n", "fix: hotfix regression");

    const shallow = makeTempDir("loupe-hotspots-shallow-");
    git(shallow, ["clone", "--depth=1", `file://${upstream}`, "."]);

    const elevated = await collectChurnHotspots({
      workdir: shallow,
      files: ["src/a.ts"],
      minRisk: "elevated",
    });
    expect(elevated).toEqual([]);

    const normal = await collectChurnHotspots({
      workdir: shallow,
      files: ["src/a.ts"],
      minRisk: "normal",
    });
    expect(normal).toHaveLength(1);
    expect(normal[0]).toMatchObject({
      path: "src/a.ts",
      commits: 1,
      risk: "normal",
    });
  });
});

describe("formatHotspotsForPrompt", () => {
  const sampleHotspots: readonly FileHotspot[] = [
    {
      path: "src/auth|token.ts",
      commits: 9,
      fixCommits: 3,
      revertCommits: 1,
      fixRatio: 4 / 9,
      score: 18,
      risk: "high",
      recentFixSubjects: [
        'Revert "feat: cache | v2"',
        "fix: session race\non refresh",
      ],
    },
    {
      path: "src/billing.ts",
      commits: 6,
      fixCommits: 1,
      revertCommits: 0,
      fixRatio: 1 / 6,
      score: 8,
      risk: "elevated",
      recentFixSubjects: ["fix: rounding edge case"],
    },
    {
      path: "src/readme.ts",
      commits: 2,
      fixCommits: 0,
      revertCommits: 0,
      fixRatio: 0,
      score: 2,
      risk: "normal",
      recentFixSubjects: [],
    },
  ];

  it("formats only high and elevated hotspots and escapes pipes/newlines", () => {
    const out = formatHotspotsForPrompt(sampleHotspots);
    expect(out).toContain("| File | Risk | Commits | Fixes | Reverts |");
    expect(out).toContain("`src/auth\\|token.ts`");
    expect(out).toContain("`src/billing.ts`");
    expect(out).not.toContain("src/readme.ts");
    expect(out).toContain('Revert "feat: cache \\| v2"');
    expect(out).toContain("fix: session race on refresh");
  });

  it("returns empty string when only normal hotspots exist or maxChars <= 0", () => {
    expect(formatHotspotsForPrompt([sampleHotspots[2]!])).toBe("");
    expect(formatHotspotsForPrompt([])).toBe("");
    expect(formatHotspotsForPrompt(sampleHotspots, 0)).toBe("");
  });

  it("strictly respects maxChars budget including tight budgets", () => {
    const medium = formatHotspotsForPrompt(sampleHotspots, 260);
    expect(medium.length).toBeLessThanOrEqual(260);
    expect(medium).toContain("src/auth\\|token.ts");
    expect(medium).not.toContain("src/billing.ts");

    const tight = formatHotspotsForPrompt(sampleHotspots, 60);
    expect(tight.length).toBeLessThanOrEqual(60);
    expect(tight.length).toBeGreaterThan(0);
  });
});

describe("loadIncidentMemory", () => {
  const SAMPLE_INCIDENTS = [
    "# Postmortem Lessons",
    "",
    "## global",
    "- INC-101: Never hold a DB transaction open across an outbound HTTP call.",
    "",
    "## packages/billing/**",
    "- INC-204: Always lock ledger rows with SELECT FOR UPDATE before crediting.",
    "",
    "## packages/auth/**/*.ts",
    "- INC-309: Validate JWT aud claim before trusting tenant claims.",
  ].join("\n");

  it("loads global and path-matching incident lessons only", () => {
    const dir = makeTempDir("loupe-incidents-");
    mkdirSync(join(dir, ".loupe"), { recursive: true });
    writeFileSync(join(dir, ".loupe/incidents.md"), SAMPLE_INCIDENTS, "utf8");

    const out = loadIncidentMemory(dir, ".loupe/incidents.md", [
      "packages/billing/src/ledger.ts",
    ]);
    expect(out).toContain("INC-101");
    expect(out).toContain("INC-204");
    expect(out).not.toContain("INC-309");
  });

  it("respects maxChars and safely returns empty string on missing or escaping paths", () => {
    const dir = makeTempDir("loupe-incidents-root-");
    const outside = makeTempDir("loupe-incidents-outside-");
    writeFileSync(join(outside, "secret.md"), "## global\n- secret", "utf8");
    symlinkSync(join(outside, "secret.md"), join(dir, "escape.md"));
    writeFileSync(join(dir, "incidents.md"), SAMPLE_INCIDENTS, "utf8");

    const bounded = loadIncidentMemory(
      dir,
      "incidents.md",
      ["packages/billing/a.ts", "packages/auth/b.ts"],
      120,
    );
    expect(bounded.length).toBeLessThanOrEqual(120);
    expect(bounded).toContain("INC-101");

    expect(loadIncidentMemory(dir, "missing.md", ["a.ts"])).toBe("");
    expect(loadIncidentMemory(dir, "/etc/passwd", ["a.ts"])).toBe("");
    expect(loadIncidentMemory(dir, "../outside/secret.md", ["a.ts"])).toBe("");
    expect(loadIncidentMemory(dir, "escape.md", ["a.ts"])).toBe("");
    expect(loadIncidentMemory(dir, "incidents.md", ["a.ts"], 0)).toBe("");
  });
});

import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Harness, HarnessContext } from "@loupe/harness";
import type { Logger } from "@loupe/logger";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  collectLocalDiff,
  detectDefaultBaseRef,
  loadLocalConventions,
  parseUnifiedDiff,
  produceLocalReview,
  runLocalReview,
} from "../src/index";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeLogger(): Logger {
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(),
  };
  logger.child.mockReturnValue(logger);
  return logger as unknown as Logger;
}

function git(cwd: string, args: readonly string[]): string {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

function initRepo(defaultBranch = "main"): string {
  const dir = makeTempDir("loupe-local-git-");
  git(dir, ["init", "-b", defaultBranch]);
  git(dir, ["config", "user.name", "Test User"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop() as string, { recursive: true, force: true });
  }
  vi.clearAllMocks();
});

describe("parseUnifiedDiff", () => {
  it("returns empty array for empty or whitespace input", () => {
    expect(parseUnifiedDiff("")).toEqual([]);
    expect(parseUnifiedDiff("   \n\n  ")).toEqual([]);
  });

  it("parses new, modified multi-hunk, deleted, renamed, and binary files", () => {
    const raw = [
      "diff --git a/src/added.ts b/src/added.ts",
      "new file mode 100644",
      "index 0000000..1111111",
      "--- /dev/null",
      "+++ b/src/added.ts",
      "@@ -0,0 +1,2 @@",
      "+export const x = 1;",
      "+export const y = 2;",
      "diff --git a/src/removed.ts b/src/removed.ts",
      "deleted file mode 100644",
      "index 2222222..0000000",
      "--- a/src/removed.ts",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-const a = 1;",
      "-const b = 2;",
      "diff --git a/src/old-name.ts b/src/new-name.ts",
      "similarity index 90%",
      "rename from src/old-name.ts",
      "rename to src/new-name.ts",
      "index 3333333..4444444 100644",
      "--- a/src/old-name.ts",
      "+++ b/src/new-name.ts",
      "@@ -1,2 +1,2 @@",
      "-export const oldName = true;",
      "+export const newName = true;",
      "diff --git a/src/pure-old.ts b/src/pure-new.ts",
      "similarity index 100%",
      "rename from src/pure-old.ts",
      "rename to src/pure-new.ts",
      "diff --git a/assets/logo.png b/assets/logo.png",
      "new file mode 100644",
      "index 0000000..5555555",
      "Binary files /dev/null and b/assets/logo.png differ",
      "diff --git a/src/multi.ts b/src/multi.ts",
      "index 6666666..7777777 100644",
      "--- a/src/multi.ts",
      "+++ b/src/multi.ts",
      "@@ -1,3 +1,4 @@",
      " line1",
      "+addedTop",
      " line2",
      " line3",
      "@@ -20,2 +21,3 @@",
      " line20",
      "+addedBottom",
      " line21",
      "",
    ].join("\n");

    const parsed = parseUnifiedDiff(raw);
    expect(parsed).toHaveLength(6);

    expect(parsed[0]).toEqual({
      path: "src/added.ts",
      patch: "@@ -0,0 +1,2 @@\n+export const x = 1;\n+export const y = 2;",
    });
    expect(parsed[1]).toEqual({
      path: "src/removed.ts",
      patch: "@@ -1,2 +0,0 @@\n-const a = 1;\n-const b = 2;",
    });
    expect(parsed[2]).toEqual({
      path: "src/new-name.ts",
      patch:
        "@@ -1,2 +1,2 @@\n-export const oldName = true;\n+export const newName = true;",
    });
    expect(parsed[3]).toEqual({
      path: "src/pure-new.ts",
      patch: undefined,
    });
    expect(parsed[4]).toEqual({
      path: "assets/logo.png",
      patch: undefined,
    });
    expect(parsed[5]).toEqual({
      path: "src/multi.ts",
      patch: [
        "@@ -1,3 +1,4 @@",
        " line1",
        "+addedTop",
        " line2",
        " line3",
        "@@ -20,2 +21,3 @@",
        " line20",
        "+addedBottom",
        " line21",
      ].join("\n"),
    });
  });

  it("handles spaces and C-quoted UTF-8 paths", () => {
    const raw = [
      "diff --git a/docs/my guide.md b/docs/my guide.md",
      "index 1111111..2222222 100644",
      "--- a/docs/my guide.md",
      "+++ b/docs/my guide.md",
      "@@ -1 +1,2 @@",
      " hello",
      "+world",
      'diff --git "a/dir/caf\\303\\251 \\"menu\\".ts" "b/dir/caf\\303\\251 \\"menu\\".ts"',
      "new file mode 100644",
      "--- /dev/null",
      '+++ "b/dir/caf\\303\\251 \\"menu\\".ts"',
      "@@ -0,0 +1 @@",
      "+export const coffee = true;",
    ].join("\n");

    const parsed = parseUnifiedDiff(raw);
    expect(parsed).toEqual([
      {
        path: "docs/my guide.md",
        patch: "@@ -1 +1,2 @@\n hello\n+world",
      },
      {
        path: 'dir/café "menu".ts',
        patch: "@@ -0,0 +1 @@\n+export const coffee = true;",
      },
    ]);
  });
});

describe("loadLocalConventions", () => {
  it("loads existing docs, skips traversal and external symlinks, and dedupes internal symlinks", () => {
    const workdir = makeTempDir("loupe-conv-");
    const outside = makeTempDir("loupe-outside-");
    writeFileSync(join(outside, "secret.md"), "TOP SECRET");
    writeFileSync(join(workdir, "AGENTS.md"), "Rule 1: Always test.\n");
    writeFileSync(
      join(workdir, "CONTRIBUTING.md"),
      "Rule 2: Keep diffs small.\n",
    );
    writeFileSync(join(workdir, "EMPTY.md"), "   \n  ");
    symlinkSync(join(workdir, "AGENTS.md"), join(workdir, "CLAUDE.md"));
    symlinkSync(join(outside, "secret.md"), join(workdir, "EVIL.md"));

    const res = loadLocalConventions(workdir, [
      "../secret.md",
      "EVIL.md",
      "CLAUDE.md",
      "AGENTS.md",
      "EMPTY.md",
      "MISSING.md",
      "CONTRIBUTING.md",
    ]);

    expect(res.found).toEqual(["CLAUDE.md", "CONTRIBUTING.md"]);
    expect(res.text).toContain("# CLAUDE.md");
    expect(res.text).toContain("Rule 1: Always test.");
    expect(res.text).toContain("# CONTRIBUTING.md");
    expect(res.text).not.toContain("# AGENTS.md");
    expect(res.text).not.toContain("TOP SECRET");
  });

  it("caps combined conventions at maxChars", () => {
    const workdir = makeTempDir("loupe-conv-cap-");
    writeFileSync(join(workdir, "A.md"), "A".repeat(400));
    writeFileSync(join(workdir, "B.md"), "B".repeat(400));

    const res = loadLocalConventions(workdir, ["A.md", "B.md"], 500);
    expect(res.found).toEqual(["A.md"]);
    expect(res.text.length).toBeLessThanOrEqual(500);
  });
});

describe("detectDefaultBaseRef and collectLocalDiff", () => {
  it("detects default base refs in priority order", () => {
    const dir = initRepo("main");
    writeFileSync(join(dir, "a.txt"), "v1\n");
    git(dir, ["add", "a.txt"]);
    git(dir, ["commit", "-m", "init"]);

    expect(detectDefaultBaseRef(dir)).toBe("main");

    git(dir, ["branch", "development"]);
    expect(detectDefaultBaseRef(dir)).toBe("development");
  });

  it("collects branch, staged, and uncommitted diffs from a real git repo", () => {
    const dir = initRepo("main");
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src/app.ts"), "export const v = 1;\n");
    git(dir, ["add", "."]);
    git(dir, ["commit", "-m", "initial commit"]);

    git(dir, ["checkout", "-b", "feat/demo"]);
    writeFileSync(
      join(dir, "src/app.ts"),
      "export const v = 2;\nexport function greet() { return 'hi'; }\n",
    );
    git(dir, ["add", "src/app.ts"]);
    git(dir, ["commit", "-m", "feat: add greet", "-m", "Adds greet helper."]);
    const headSha = git(dir, ["rev-parse", "HEAD"]);

    // 1. Clean branch diff against main
    const branchDiff = collectLocalDiff(dir, { base: "main" });
    expect(branchDiff.baseRef).toBe("main");
    expect(branchDiff.headSha).toBe(headSha);
    expect(branchDiff.title).toBe("feat: add greet");
    expect(branchDiff.description).toBe("Adds greet helper.");
    expect(branchDiff.files.map((f) => f.path)).toEqual(["src/app.ts"]);
    expect(branchDiff.files[0]?.patch).toContain("+export function greet()");
    expect(branchDiff.headPaths.has("src/app.ts")).toBe(true);

    // 2. Staged diff (working-tree)
    writeFileSync(join(dir, "src/staged.ts"), "export const staged = true;\n");
    git(dir, ["add", "src/staged.ts"]);
    writeFileSync(join(dir, "src/app.ts"), "export const v = 3;\n");

    const stagedDiff = collectLocalDiff(dir, { staged: true });
    expect(stagedDiff.baseRef).toBe("HEAD");
    expect(stagedDiff.headSha).toBe("working-tree");
    expect(stagedDiff.files.map((f) => f.path)).toEqual(["src/staged.ts"]);

    // 3. Uncommitted diff (includes staged, unstaged tracked edits, and untracked files)
    writeFileSync(
      join(dir, "src/untracked.ts"),
      "export const brandNew = 42;\n",
    );
    const uncommittedDiff = collectLocalDiff(dir, { uncommitted: true });
    expect(uncommittedDiff.baseRef).toBe("HEAD");
    expect(uncommittedDiff.headSha).toBe("working-tree");
    expect(uncommittedDiff.files.map((f) => f.path).sort()).toEqual([
      "src/app.ts",
      "src/staged.ts",
      "src/untracked.ts",
    ]);
    const untrackedFile = uncommittedDiff.files.find(
      (f) => f.path === "src/untracked.ts",
    );
    expect(untrackedFile?.patch).toContain("+export const brandNew = 42;");

    // 4. Rejects conflicting flags
    expect(() =>
      collectLocalDiff(dir, { staged: true, uncommitted: true }),
    ).toThrow(/Cannot combine/);

    // 5. Rejects filenames or option-like strings passed as --base instead of
    // silently returning an empty diff.
    expect(() => collectLocalDiff(dir, { base: "src/app.ts" })).toThrow(
      /Invalid base ref/,
    );
    expect(() => collectLocalDiff(dir, { base: "--stat" })).toThrow(
      /Invalid base ref/,
    );
  });

  it("skips untracked escaping symlinks cleanly instead of crashing collectLocalDiff", () => {
    const dir = initRepo("main");
    const outside = makeTempDir("loupe-local-outside-");
    writeFileSync(join(outside, "secret.txt"), "TOP SECRET OUTSIDE\n");
    writeFileSync(join(dir, "tracked.txt"), "base\n");
    git(dir, ["add", "."]);
    git(dir, ["commit", "-m", "init"]);

    symlinkSync(join(outside, "secret.txt"), join(dir, "escape-link.txt"));
    writeFileSync(join(dir, "legit-untracked.txt"), "safe content\n");

    const diff = collectLocalDiff(dir, { uncommitted: true });
    expect(diff.files.map((f) => f.path)).toEqual(["legit-untracked.txt"]);
    expect(diff.files[0]?.patch).toContain("+safe content");
  });
});

describe("produceLocalReview and runLocalReview", () => {
  it("runs the full review, validation, and verification pipeline with zero GitHub calls", async () => {
    const dir = initRepo("main");
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "AGENTS.md"), "Always validate user input.\n");
    writeFileSync(
      join(dir, "src/calc.ts"),
      "export function add(a: number, b: number) { return a + b; }\n",
    );
    writeFileSync(
      join(dir, "src/caller.ts"),
      "import { add } from './calc';\nexport const sum = add(1, 2);\n",
    );
    git(dir, ["add", "."]);
    git(dir, ["commit", "-m", "initial"]);

    git(dir, ["checkout", "-b", "feat/bug"]);
    writeFileSync(
      join(dir, "src/calc.ts"),
      "export function add(a: number, b: number) {\n  return a - b;\n}\n",
    );
    git(dir, ["add", "src/calc.ts"]);
    git(dir, ["commit", "-m", "refactor: break add"]);

    const calls: HarnessContext[] = [];
    const harness: Harness = {
      name: "fake-local",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        calls.push(ctx);
        if (ctx.phase?.startsWith("verify")) {
          // Reject index 1 (false positive), calibrate index 0 to blocker
          return JSON.stringify({
            verdicts: [
              { index: 0, real: true, reason: "Confirmed subtraction bug" },
              { index: 1, real: false, reason: "Not an issue" },
            ],
          });
        }
        if (ctx.phase?.startsWith("typecheck")) {
          return JSON.stringify({
            summary: "Type-check diagnostics already covered.",
            findings: [],
            concerns: [],
            highlights: [],
          });
        }
        return JSON.stringify({
          summary: "Found a subtraction bug in add().",
          findings: [
            {
              path: "src/calc.ts",
              line: 2,
              severity: "blocker",
              title: "Wrong arithmetic operator",
              body: "`add` subtracts `b` from `a` instead of adding.",
            },
            {
              path: "src/calc.ts",
              line: 1,
              severity: "warning",
              title: "False positive warning",
              body: "This should be dropped by verifier.",
            },
            {
              path: "src/calc.ts",
              line: 99,
              severity: "warning",
              title: "Off-diff line",
              body: "Line 99 is not in the diff and should become a dropped note.",
            },
          ],
          concerns: [],
          highlights: [],
        });
      },
    };

    const logger = makeLogger();
    const produced = await produceLocalReview({
      harness,
      harnessEnv: {},
      workdir: dir,
      base: "main",
      conventionPaths: ["AGENTS.md"],
      reviewerName: "code",
      pathInstructions: [
        { glob: "src/*.ts", instruction: "Check arithmetic carefully." },
      ],
      verifyCommand: "echo 'src/calc.ts:2:1 error TS0001: mock diagnostic'",
      profile: "chill",
      verify: true,
      logger,
    });

    // Primary + diagnostic typecheck follow-up + verify calls ran; no Octokit existed anywhere
    expect(calls).toHaveLength(3);
    expect(calls[0]?.systemPrompt).toContain("Always validate user input.");
    expect(calls[0]?.userPrompt).toContain("Check arithmetic carefully.");
    expect(calls[0]?.cacheKey).toContain("loupe/local/");
    expect(calls[1]?.phase).toBe("typecheck");
    expect(calls[1]?.userPrompt).toContain(
      "src/calc.ts:2:1 error TS0001: mock diagnostic",
    );
    expect(calls[2]?.phase).toBe("verify");
    expect(calls[2]?.userPrompt).toContain(
      "src/calc.ts:2:1 error TS0001: mock diagnostic",
    );

    // Validation kept on-diff findings and moved line 99 to dropped notes
    expect(produced.dropped).toHaveLength(1);
    expect(produced.dropped[0]?.line).toBe(99);
    // Verifier dropped index 1 and kept index 0
    expect(produced.inline).toHaveLength(1);
    expect(produced.inline[0]?.severity).toBe("blocker");
    expect(produced.inline[0]?.title).toBe("Wrong arithmetic operator");
    expect(produced.diagnostics.verify).toBe("passed");
    expect(produced.diagnostics.verifyDropped).toBe(1);
    expect(produced.diagnostics.typeCheck).toBe("ran");

    // runLocalReview returns ReviewResult with requestedChanges=true
    const result = await runLocalReview({
      harness,
      harnessEnv: {},
      workdir: dir,
      base: "main",
      conventionPaths: ["AGENTS.md"],
      verify: false,
      profile: "quiet",
      logger,
    });
    expect(result.requestedChanges).toBe(true);
    expect(result.inline).toHaveLength(1);
    expect(result.dropped).toHaveLength(0);
    expect(result.diagnostics.profileDropped).toBe(2);
  });

  it("returns an empty review without invoking the harness when no files match scope", async () => {
    const dir = initRepo("main");
    writeFileSync(join(dir, "README.md"), "hello\n");
    git(dir, ["add", "."]);
    git(dir, ["commit", "-m", "init"]);
    git(dir, ["checkout", "-b", "feat/docs"]);
    writeFileSync(join(dir, "README.md"), "hello world\n");
    git(dir, ["add", "README.md"]);
    git(dir, ["commit", "-m", "docs"]);

    const reviewSpy = vi.fn();
    const harness: Harness = {
      name: "fake-empty",
      credentialKeys: [],
      available: async () => true,
      review: reviewSpy,
    };

    const produced = await produceLocalReview({
      harness,
      harnessEnv: {},
      workdir: dir,
      base: "main",
      conventionPaths: ["AGENTS.md"],
      include: ["src/**"],
      logger: makeLogger(),
    });

    expect(produced.empty).toBeDefined();
    expect(produced.inline).toEqual([]);
    expect(reviewSpy).not.toHaveBeenCalled();
  });
});

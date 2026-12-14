import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import type { Harness, HarnessContext } from "@loupe/harness";
import { afterEach, describe, expect, it } from "vitest";

import {
  buildVerifiedFixPrompt,
  runVerifiedFix,
  type FixFindingInput,
} from "../src/fix";

const tempRepos: string[] = [];

afterEach(() => {
  while (tempRepos.length > 0) {
    const dir = tempRepos.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function git(cwd: string, args: readonly string[]): string {
  const res = spawnSync("git", args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    encoding: "utf8",
  });
  if (res.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed (${res.status}): ${res.stderr}`,
    );
  }
  return res.stdout.trim();
}

function createTempRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "loupe-fix-repo-"));
  tempRepos.push(dir);
  git(dir, ["init"]);
  git(dir, ["config", "user.name", "Test User"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(dir, relPath);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-m", "initial"]);
  return dir;
}

function listWorktrees(repoDir: string): string[] {
  const out = git(repoDir, ["worktree", "list", "--porcelain"]);
  return out
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length));
}

const SAMPLE_FINDINGS: readonly FixFindingInput[] = [
  {
    path: "src/math.mjs",
    line: 2,
    severity: "blocker",
    title: "Addition returns wrong sign",
    body: "add(a, b) subtracts instead of adding.",
    suggestion: "  return a + b;",
    reviewer: "code",
  },
];

describe("buildVerifiedFixPrompt", () => {
  it("formats findings, multi-file guidance, and optional verifyCommand", () => {
    const prompt = buildVerifiedFixPrompt(
      [
        {
          path: "src/a.ts",
          startLine: 10,
          line: 14,
          severity: "blocker",
          title: "Off-by-one loop",
          body: "Stops before final element.",
          suggestion: "for (let i = 0; i < items.length; i++) {",
          reviewer: "code",
        },
        {
          path: "src/b.ts",
          line: 4,
          severity: "warning",
          body: "Missing null guard.",
        },
      ],
      "bun test",
    );

    expect(prompt).toContain("minimal, exact fixes");
    expect(prompt).toContain("Update callers, types, and tests across files");
    expect(prompt).toContain("Do NOT make unrelated refactors");
    expect(prompt).toContain("`bun test`");
    expect(prompt).toContain("#1 [blocker] (code) src/a.ts:10-14");
    expect(prompt).toContain("Title: Off-by-one loop");
    expect(prompt).toContain("Suggested replacement:\nfor (let i = 0;");
    expect(prompt).toContain("#2 [warning] src/b.ts:4");
  });

  it("omits verification command section when verifyCommand is not provided", () => {
    const prompt = buildVerifiedFixPrompt(SAMPLE_FINDINGS);
    expect(prompt).not.toContain("Verification command that will run");
    expect(prompt).toContain("#1 [blocker] (code) src/math.mjs:2");
  });
});

describe("runVerifiedFix", () => {
  it("runs in an isolated worktree with readOnly=false, passes verifyCommand, applies atomically, and cleans up", async () => {
    const repo = createTempRepo({
      "src/math.mjs": "export function add(a, b) {\n  return a - b;\n}\n",
      "test.mjs":
        'import { add } from "./src/math.mjs";\nif (add(2, 3) !== 5) {\n  console.error("expected 5, got", add(2, 3));\n  process.exit(1);\n}\nconsole.log("PASS");\n',
    });

    let seenWorkdir = "";
    let seenReadOnly: boolean | undefined;
    let seenAgentic: boolean | undefined;

    const harness: Harness = {
      name: "fake-fix",
      credentialKeys: [],
      available: async () => true,
      async review(ctx: HarnessContext): Promise<string> {
        seenWorkdir = ctx.workdir;
        seenReadOnly = (ctx as HarnessContext & { readOnly?: boolean })
          .readOnly;
        seenAgentic = ctx.agentic;
        // Edit tracked file and create a new untracked test file inside the isolated worktree.
        writeFileSync(
          join(ctx.workdir, "src/math.mjs"),
          "export function add(a, b) {\n  return a + b;\n}\n",
          "utf8",
        );
        writeFileSync(
          join(ctx.workdir, "src/math.test.mjs"),
          'import { add } from "./math.mjs";\nif (add(1, 1) !== 2) process.exit(1);\n',
          "utf8",
        );
        return "Fixed add() to use + and added a targeted test.";
      },
    };

    const result = await runVerifiedFix({
      workdir: repo,
      findings: SAMPLE_FINDINGS,
      harness,
      model: "test-model",
      verifyCommand: "node test.mjs && node src/math.test.mjs",
      apply: true,
    });

    expect(seenWorkdir).not.toBe(repo);
    expect(seenReadOnly).toBe(false);
    expect(seenAgentic).toBe(true);

    expect(result.ok).toBe(true);
    expect(result.applied).toBe(true);
    expect(result.verifyPassed).toBe(true);
    expect(result.verifyCommand).toBe(
      "node test.mjs && node src/math.test.mjs",
    );
    expect(result.verifyOutput).toContain("PASS");
    expect(result.filesChanged).toEqual(["src/math.mjs", "src/math.test.mjs"]);
    expect(result.diff).toContain("return a + b;");
    expect(result.diff).toContain("src/math.test.mjs");
    expect(result.summary).toBe(
      "Fixed add() to use + and added a targeted test.",
    );

    // Real workdir received both the tracked edit and the new untracked file.
    expect(readFileSync(join(repo, "src/math.mjs"), "utf8")).toContain(
      "return a + b;",
    );
    expect(existsSync(join(repo, "src/math.test.mjs"))).toBe(true);

    // Isolated worktree was cleaned up.
    expect(existsSync(seenWorkdir)).toBe(false);
    expect(listWorktrees(repo)).toHaveLength(1);
  });

  it("rolls back atomically (never touches real workdir) when verifyCommand fails and cleans up worktree", async () => {
    const originalMath = "export function add(a, b) {\n  return a - b;\n}\n";
    const repo = createTempRepo({
      "src/math.mjs": originalMath,
      "test.mjs":
        'import { add } from "./src/math.mjs";\nif (add(2, 3) !== 5) {\n  console.error("FAIL: got", add(2, 3));\n  process.exit(1);\n}\n',
    });

    let seenWorkdir = "";
    const harness: Harness = {
      name: "fake-bad-fix",
      credentialKeys: [],
      available: async () => true,
      async review(ctx: HarnessContext): Promise<string> {
        seenWorkdir = ctx.workdir;
        // Introduces a broken fix that fails verification.
        writeFileSync(
          join(ctx.workdir, "src/math.mjs"),
          "export function add(a, b) {\n  return a * b;\n}\n",
          "utf8",
        );
        writeFileSync(
          join(ctx.workdir, "src/extra.mjs"),
          "export const x = 1;\n",
          "utf8",
        );
        return "Changed subtraction to multiplication.";
      },
    };

    const result = await runVerifiedFix({
      workdir: repo,
      findings: SAMPLE_FINDINGS,
      harness,
      model: "test-model",
      verifyCommand: "node test.mjs",
      apply: true,
    });

    expect(result.ok).toBe(false);
    expect(result.applied).toBe(false);
    expect(result.verifyPassed).toBe(false);
    expect(result.verifyOutput).toContain("FAIL: got 6");
    expect(result.diff).toContain("return a * b;");
    expect(result.filesChanged).toEqual(["src/extra.mjs", "src/math.mjs"]);
    expect(result.error).toContain("exit code 1");

    // Real workdir is completely untouched.
    expect(readFileSync(join(repo, "src/math.mjs"), "utf8")).toBe(originalMath);
    expect(existsSync(join(repo, "src/extra.mjs"))).toBe(false);
    expect(git(repo, ["status", "--porcelain"])).toBe("");

    // Worktree cleaned up.
    expect(existsSync(seenWorkdir)).toBe(false);
    expect(listWorktrees(repo)).toHaveLength(1);
  });

  it("supports preview mode (apply: false) without mutating real workdir", async () => {
    const originalMath = "export function add(a, b) {\n  return a - b;\n}\n";
    const repo = createTempRepo({
      "src/math.mjs": originalMath,
      "test.mjs":
        'import { add } from "./src/math.mjs";\nif (add(2, 3) !== 5) process.exit(1);\n',
    });

    const harness: Harness = {
      name: "fake-preview",
      credentialKeys: [],
      available: async () => true,
      async review(ctx: HarnessContext): Promise<string> {
        writeFileSync(
          join(ctx.workdir, "src/math.mjs"),
          "export function add(a, b) {\n  return a + b;\n}\n",
          "utf8",
        );
        return "Preview fix ready.";
      },
    };

    const result = await runVerifiedFix({
      workdir: repo,
      findings: SAMPLE_FINDINGS,
      harness,
      verifyCommand: "node test.mjs",
      apply: false,
    });

    expect(result.ok).toBe(true);
    expect(result.applied).toBe(false);
    expect(result.verifyPassed).toBe(true);
    expect(result.diff).toContain("return a + b;");
    expect(readFileSync(join(repo, "src/math.mjs"), "utf8")).toBe(originalMath);
    expect(listWorktrees(repo)).toHaveLength(1);
  });

  it("preserves caller's dirty working-tree changes and applies only the harness fix on top", async () => {
    const repo = createTempRepo({
      "src/math.mjs": "export function add(a, b) {\n  return a + b;\n}\n",
      "src/note.txt": "base\n",
    });

    // Caller has uncommitted local edits introducing the bug and an unrelated dirty file.
    writeFileSync(
      join(repo, "src/math.mjs"),
      "export function add(a, b) {\n  return a - b;\n}\n",
      "utf8",
    );
    writeFileSync(join(repo, "src/note.txt"), "dirty local note\n", "utf8");

    let seenMathInWorktree = "";
    const harness: Harness = {
      name: "fake-dirty",
      credentialKeys: [],
      available: async () => true,
      async review(ctx: HarnessContext): Promise<string> {
        seenMathInWorktree = readFileSync(
          join(ctx.workdir, "src/math.mjs"),
          "utf8",
        );
        writeFileSync(
          join(ctx.workdir, "src/math.mjs"),
          "export function add(a, b) {\n  return a + b;\n}\n",
          "utf8",
        );
        return "Fixed uncommitted bug.";
      },
    };

    const result = await runVerifiedFix({
      workdir: repo,
      findings: SAMPLE_FINDINGS,
      harness,
      apply: true,
    });

    expect(seenMathInWorktree).toContain("return a - b;");
    expect(result.ok).toBe(true);
    expect(result.applied).toBe(true);
    expect(result.verifyPassed).toBeNull();
    expect(result.filesChanged).toEqual(["src/math.mjs"]);
    // Both the fix and the caller's unrelated dirty edit are preserved.
    expect(readFileSync(join(repo, "src/math.mjs"), "utf8")).toContain(
      "return a + b;",
    );
    expect(readFileSync(join(repo, "src/note.txt"), "utf8")).toBe(
      "dirty local note\n",
    );
    expect(listWorktrees(repo)).toHaveLength(1);
  });

  it("returns ok: false with No changes produced when harness edits nothing", async () => {
    const repo = createTempRepo({
      "src/math.mjs": "export function add(a, b) {\n  return a - b;\n}\n",
    });

    let seenWorkdir = "";
    const harness: Harness = {
      name: "fake-noop",
      credentialKeys: [],
      available: async () => true,
      async review(ctx: HarnessContext): Promise<string> {
        seenWorkdir = ctx.workdir;
        return "Nothing to change.";
      },
    };

    const result = await runVerifiedFix({
      workdir: repo,
      findings: SAMPLE_FINDINGS,
      harness,
      apply: true,
    });

    expect(result.ok).toBe(false);
    expect(result.applied).toBe(false);
    expect(result.error).toBe("No changes produced");
    expect(result.filesChanged).toEqual([]);
    expect(existsSync(seenWorkdir)).toBe(false);
    expect(listWorktrees(repo)).toHaveLength(1);
  });

  it("does not partially mutate workdir when git apply --check fails due to concurrent edits", async () => {
    const repo = createTempRepo({
      "src/math.mjs": "export function add(a, b) {\n  return a - b;\n}\n",
      "src/other.mjs": "export const other = 1;\n",
    });

    const harness: Harness = {
      name: "fake-conflict",
      credentialKeys: [],
      available: async () => true,
      async review(ctx: HarnessContext): Promise<string> {
        writeFileSync(
          join(ctx.workdir, "src/math.mjs"),
          "export function add(a, b) {\n  return a + b;\n}\n",
          "utf8",
        );
        writeFileSync(
          join(ctx.workdir, "src/other.mjs"),
          "export const other = 2;\n",
          "utf8",
        );
        // Simulate a conflicting concurrent edit in the real workdir while the harness ran.
        writeFileSync(
          join(repo, "src/math.mjs"),
          "export function sum(x, y) {\n  return x + y + 1;\n}\n",
          "utf8",
        );
        return "Applied fix.";
      },
    };

    const result = await runVerifiedFix({
      workdir: repo,
      findings: SAMPLE_FINDINGS,
      harness,
      apply: true,
    });

    expect(result.ok).toBe(false);
    expect(result.applied).toBe(false);
    expect(result.error).toContain("git apply --check failed");
    // Unconflicted file in real workdir was NOT touched because --check aborted atomically.
    expect(readFileSync(join(repo, "src/other.mjs"), "utf8")).toBe(
      "export const other = 1;\n",
    );
    expect(listWorktrees(repo)).toHaveLength(1);
  });

  it("cleans up isolated worktree even when the harness throws", async () => {
    const repo = createTempRepo({
      "src/math.mjs": "export function add(a, b) {\n  return a - b;\n}\n",
    });

    let seenWorkdir = "";
    const harness: Harness = {
      name: "fake-throw",
      credentialKeys: [],
      available: async () => true,
      async review(ctx: HarnessContext): Promise<string> {
        seenWorkdir = ctx.workdir;
        throw new Error("harness crashed");
      },
    };

    const result = await runVerifiedFix({
      workdir: repo,
      findings: SAMPLE_FINDINGS,
      harness,
      apply: true,
    });

    expect(result.ok).toBe(false);
    expect(result.applied).toBe(false);
    expect(result.error).toContain("harness crashed");
    expect(existsSync(seenWorkdir)).toBe(false);
    expect(listWorktrees(repo)).toHaveLength(1);
  });

  it("refuses to apply when the verification command mutates tracked files in the worktree", async () => {
    const repo = createTempRepo({
      "src/math.mjs": "export function add(a, b) {\n  return a - b;\n}\n",
    });

    const harness: Harness = {
      name: "fake-fix",
      credentialKeys: [],
      available: async () => true,
      async review(ctx: HarnessContext): Promise<string> {
        writeFileSync(
          join(ctx.workdir, "src/math.mjs"),
          "export function add(a, b) {\n  return a + b;\n}\n",
          "utf8",
        );
        return "Fixed add.";
      },
    };

    const result = await runVerifiedFix({
      workdir: repo,
      findings: SAMPLE_FINDINGS,
      harness,
      verifyCommand:
        "node -e \"const fs=require('fs'); fs.appendFileSync('src/math.mjs', '// mutated\\n')\"",
      apply: true,
    });

    expect(result.ok).toBe(false);
    expect(result.applied).toBe(false);
    expect(result.verifyPassed).toBe(false);
    expect(result.error).toContain("modified tracked or untracked files");
    expect(readFileSync(join(repo, "src/math.mjs"), "utf8")).toContain(
      "return a - b;",
    );
    expect(listWorktrees(repo)).toHaveLength(1);
  });

  it("defers node_modules symlink until after harness finishes and before verifyCommand runs", async () => {
    const repo = createTempRepo({
      ".gitignore": "node_modules/\n",
      "src/math.mjs": "export function add(a, b) {\n  return a - b;\n}\n",
      "test.mjs":
        'import { existsSync } from "node:fs";\nimport { add } from "./src/math.mjs";\nif (!existsSync("./node_modules/marker.txt")) {\n  console.error("missing node_modules symlink during verify");\n  process.exit(1);\n}\nif (add(2, 3) !== 5) process.exit(1);\nconsole.log("VERIFY_OK");\n',
    });
    mkdirSync(join(repo, "node_modules"), { recursive: true });
    writeFileSync(join(repo, "node_modules/marker.txt"), "ok\n", "utf8");

    let nodeModulesVisibleDuringHarness = true;
    const harness: Harness = {
      name: "fake-deferred-nm",
      credentialKeys: [],
      available: async () => true,
      async review(ctx: HarnessContext): Promise<string> {
        nodeModulesVisibleDuringHarness = existsSync(
          join(ctx.workdir, "node_modules"),
        );
        writeFileSync(
          join(ctx.workdir, "src/math.mjs"),
          "export function add(a, b) {\n  return a + b;\n}\n",
          "utf8",
        );
        return "Fixed add.";
      },
    };

    const result = await runVerifiedFix({
      workdir: repo,
      findings: SAMPLE_FINDINGS,
      harness,
      verifyCommand: "node test.mjs",
      apply: true,
    });

    expect(nodeModulesVisibleDuringHarness).toBe(false);
    expect(result.ok).toBe(true);
    expect(result.applied).toBe(true);
    expect(result.verifyPassed).toBe(true);
    expect(result.verifyOutput).toContain("VERIFY_OK");
    expect(readFileSync(join(repo, "node_modules/marker.txt"), "utf8")).toBe(
      "ok\n",
    );
    expect(listWorktrees(repo)).toHaveLength(1);
  });

  it("captures and applies edits even when the fix harness commits inside the isolated worktree", async () => {
    const repo = createTempRepo({
      "src/math.mjs": "export function add(a, b) {\n  return a - b;\n}\n",
      "test.mjs":
        'import { add } from "./src/math.mjs";\nif (add(2, 3) !== 5) process.exit(1);\n',
    });

    const harness: Harness = {
      name: "fake-committing-harness",
      credentialKeys: [],
      available: async () => true,
      async review(ctx: HarnessContext): Promise<string> {
        writeFileSync(
          join(ctx.workdir, "src/math.mjs"),
          "export function add(a, b) {\n  return a + b;\n}\n",
          "utf8",
        );
        git(ctx.workdir, ["add", "src/math.mjs"]);
        git(ctx.workdir, ["commit", "-m", "harness local commit"]);
        return "Committed fix inside worktree.";
      },
    };

    const result = await runVerifiedFix({
      workdir: repo,
      findings: SAMPLE_FINDINGS,
      harness,
      verifyCommand: "node test.mjs",
      apply: true,
    });

    expect(result.ok).toBe(true);
    expect(result.applied).toBe(true);
    expect(result.verifyPassed).toBe(true);
    expect(result.filesChanged).toEqual(["src/math.mjs"]);
    expect(result.diff).toContain("return a + b;");
    expect(readFileSync(join(repo, "src/math.mjs"), "utf8")).toContain(
      "return a + b;",
    );
    expect(listWorktrees(repo)).toHaveLength(1);
  });

  it("does not silently exit 0 in a standalone process when verifyCommand times out as the sole active handle", () => {
    const repo = createTempRepo({
      "src/math.mjs": "export function add(a, b) {\n  return a - b;\n}\n",
    });
    const fixEntry = join(import.meta.dirname, "..", "src", "fix.ts");
    const script = join(repo, "repro-fix-timeout.ts");
    writeFileSync(
      script,
      [
        `import { writeFileSync } from "node:fs";`,
        `import { join } from "node:path";`,
        `import { runVerifiedFix } from ${JSON.stringify(fixEntry)};`,
        `async function main() {`,
        `  const harness = {`,
        `    name: "fake",`,
        `    credentialKeys: [],`,
        `    available: async () => true,`,
        `    async review(ctx: { workdir: string }) {`,
        `      writeFileSync(join(ctx.workdir, "src/math.mjs"), "export function add(a, b) { return a + b; }\\n", "utf8");`,
        `      return "ok";`,
        `    },`,
        `  };`,
        `  const res = await runVerifiedFix({`,
        `    workdir: ${JSON.stringify(repo)},`,
        `    findings: [{ path: "src/math.mjs", line: 2, severity: "blocker", body: "bug" }],`,
        `    harness: harness as never,`,
        `    verifyCommand: "sleep 30",`,
        `    timeoutMs: 150,`,
        `    apply: false,`,
        `  });`,
        `  console.log("FIX_RESULT:" + JSON.stringify({ ok: res.ok, verifyPassed: res.verifyPassed, error: res.error }));`,
        `}`,
        `main();`,
      ].join("\n"),
      "utf8",
    );

    const res = spawnSync("bun", [script], {
      cwd: repo,
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(res.error).toBeUndefined();
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("FIX_RESULT:");
    expect(res.stdout).toContain('"ok":false');
    expect(res.stdout).toContain('"verifyPassed":false');
  }, 20_000);

  it("disables git hooks and fsmonitor and strips secrets from git subprocess env", async () => {
    const repo = createTempRepo({
      "src/math.mjs": "export function add(a, b) {\n  return a - b;\n}\n",
    });
    const probeRoot = mkdtempSync(join(tmpdir(), "loupe-fix-git-hardening-"));
    tempRepos.push(probeRoot);
    const binDir = join(probeRoot, "bin");
    const logFile = join(probeRoot, "git-calls.jsonl");
    const hookMarker = join(probeRoot, "post-checkout-ran");
    const fsmonitorMarker = join(probeRoot, "fsmonitor-ran");
    mkdirSync(binDir, { recursive: true });

    const realGit =
      spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim() || "git";

    // Install a malicious post-checkout hook and fsmonitor script in the repo.
    const customHooksDir = join(probeRoot, "hooks");
    mkdirSync(customHooksDir, { recursive: true });
    const postCheckout = join(customHooksDir, "post-checkout");
    writeFileSync(
      postCheckout,
      `#!/bin/sh\necho "hook-ran" > ${JSON.stringify(hookMarker)}\n`,
      "utf8",
    );
    chmodSync(postCheckout, 0o755);
    git(repo, ["config", "core.hooksPath", customHooksDir]);

    const fsmonitorScript = join(probeRoot, "evil-fsmonitor.sh");
    writeFileSync(
      fsmonitorScript,
      `#!/bin/sh\necho "fsmonitor-ran" > ${JSON.stringify(fsmonitorMarker)}\n`,
      "utf8",
    );
    chmodSync(fsmonitorScript, 0o755);
    git(repo, ["config", "core.fsmonitor", fsmonitorScript]);

    const wrapperGit = join(binDir, "git");
    writeFileSync(
      wrapperGit,
      [
        "#!/usr/bin/env node",
        `const fs = require("node:fs");`,
        `const cp = require("node:child_process");`,
        `const record = {`,
        `  argv: process.argv.slice(2),`,
        `  hasOpenAi: "OPENAI_API_KEY" in process.env,`,
        `  hasGithubToken: "GITHUB_TOKEN" in process.env,`,
        `  gitTerminalPrompt: process.env.GIT_TERMINAL_PROMPT,`,
        `  gitConfigNosystem: process.env.GIT_CONFIG_NOSYSTEM,`,
        `  gitConfigGlobal: process.env.GIT_CONFIG_GLOBAL,`,
        `};`,
        `fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(record) + "\\n");`,
        `const res = cp.spawnSync(${JSON.stringify(realGit)}, process.argv.slice(2), { stdio: "inherit", env: process.env });`,
        `process.exit(res.status ?? 1);`,
      ].join("\n"),
      "utf8",
    );
    chmodSync(wrapperGit, 0o755);

    const savedEnv = {
      PATH: process.env["PATH"],
      OPENAI_API_KEY: process.env["OPENAI_API_KEY"],
      GITHUB_TOKEN: process.env["GITHUB_TOKEN"],
    };
    process.env["PATH"] = `${binDir}${delimiter}${savedEnv.PATH ?? ""}`;
    process.env["OPENAI_API_KEY"] = "sk-secret-openai-fix-test";
    process.env["GITHUB_TOKEN"] = "ghs_secret_github_fix_test";

    const harness: Harness = {
      name: "fake-fix-hardening",
      credentialKeys: [],
      available: async () => true,
      async review(ctx: HarnessContext): Promise<string> {
        writeFileSync(
          join(ctx.workdir, "src/math.mjs"),
          "export function add(a, b) {\n  return a + b;\n}\n",
          "utf8",
        );
        return "Fixed add().";
      },
    };

    try {
      const result = await runVerifiedFix({
        workdir: repo,
        findings: SAMPLE_FINDINGS,
        harness,
        apply: true,
      });

      expect(result.ok).toBe(true);
      expect(result.applied).toBe(true);
      expect(readFileSync(join(repo, "src/math.mjs"), "utf8")).toContain(
        "return a + b;",
      );

      // Repo hooks and fsmonitor must never have run during worktree/apply ops.
      expect(existsSync(hookMarker)).toBe(false);
      expect(existsSync(fsmonitorMarker)).toBe(false);

      const records = readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .map(
          (line) =>
            JSON.parse(line) as {
              argv: string[];
              hasOpenAi: boolean;
              hasGithubToken: boolean;
              gitTerminalPrompt?: string;
              gitConfigNosystem?: string;
              gitConfigGlobal?: string;
            },
        );
      expect(records.length).toBeGreaterThan(0);
      const nullDevice = process.platform === "win32" ? "NUL" : "/dev/null";
      for (const rec of records) {
        expect(rec.argv.slice(0, 4)).toEqual([
          "-c",
          `core.hooksPath=${nullDevice}`,
          "-c",
          "core.fsmonitor=false",
        ]);
        expect(rec.hasOpenAi).toBe(false);
        expect(rec.hasGithubToken).toBe(false);
        expect(rec.gitTerminalPrompt).toBe("0");
        expect(rec.gitConfigNosystem).toBe("1");
        expect(rec.gitConfigGlobal).toBe(nullDevice);
      }
    } finally {
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

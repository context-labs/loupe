import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Logger } from "@loupe/logger";

import {
  WHIP_READ_ONLY_POLICY,
  buildWhipSystemPrompt,
  clearWhipCapabilityCache,
  diffGitWorktreeSnapshots,
  extractMutatedToolPaths,
  parseGitPorcelainStatus,
  reconcileGitWorktree,
  snapshotGitWorktree,
  whipHarness,
  type HarnessContext,
} from "../src/index";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): void {
  expect(spawnSync("git", ["init"], { cwd: dir }).status).toBe(0);
  spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  spawnSync("git", ["config", "user.name", "Test"], { cwd: dir });
  writeFileSync(join(dir, "clean.ts"), "export const clean = 1;\n");
  writeFileSync(join(dir, "deleted.ts"), "export const keepMe = 2;\n");
  writeFileSync(join(dir, "pre-dirty.ts"), "export const original = 0;\n");
  spawnSync("git", ["add", "."], { cwd: dir });
  expect(
    spawnSync("git", ["commit", "-m", "initial"], { cwd: dir }).status,
  ).toBe(0);
}

function makeLogger() {
  const warn = vi.fn();
  const logger: Logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn,
    error: vi.fn(),
    child: () => logger,
  };
  return { logger, warn };
}

beforeEach(clearWhipCapabilityCache);

afterEach(() => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("buildWhipSystemPrompt", () => {
  it("appends strict read-only policy by default and when readOnly is true", () => {
    const defaultPrompt = buildWhipSystemPrompt("You are a reviewer.");
    expect(defaultPrompt).toContain("You are a reviewer.");
    expect(defaultPrompt).toContain(WHIP_READ_ONLY_POLICY);
    expect(defaultPrompt).toContain("`write`");
    expect(defaultPrompt).toContain("`edit`");
    expect(defaultPrompt).toContain("`apply_patch`");
    expect(defaultPrompt).toContain("`subagent`");
    expect(defaultPrompt).toContain("`todowrite`");
    expect(defaultPrompt).toContain("`read`");
    expect(defaultPrompt).toContain("`rg`");

    expect(buildWhipSystemPrompt("Review.", true)).toContain(
      WHIP_READ_ONLY_POLICY,
    );
    expect(buildWhipSystemPrompt("", true)).toBe(WHIP_READ_ONLY_POLICY);
  });

  it("omits read-only policy when readOnly is explicitly false", () => {
    expect(buildWhipSystemPrompt("Review.", false, 12)).toBe("Review.");
    expect(buildWhipSystemPrompt("Review.", true)).not.toContain("tool rounds");
    expect(buildWhipSystemPrompt("You may edit files.", false)).toBe(
      "You may edit files.",
    );
  });
});

describe("parseGitPorcelainStatus, diffGitWorktreeSnapshots, and extractMutatedToolPaths", () => {
  it("parses NUL-delimited (-z) and newline-delimited porcelain output including renames and spaces", () => {
    const nulOut = [
      " M src/a.ts",
      "?? new file with spaces.txt",
      "R  renamed.ts",
      "old.ts",
      "A  staged-new.ts",
      "",
    ].join("\0");
    const parsedNul = parseGitPorcelainStatus(nulOut);
    expect(parsedNul.get("src/a.ts")).toBe(" M");
    expect(parsedNul.get("new file with spaces.txt")).toBe("??");
    expect(parsedNul.get("renamed.ts")).toBe("A ");
    expect(parsedNul.get("old.ts")).toBe("D ");
    expect(parsedNul.get("staged-new.ts")).toBe("A ");

    const lineOut = [
      " M src/a.ts",
      '?? "quoted name.txt"',
      "R  old.ts -> renamed.ts",
    ].join("\n");
    const parsedLine = parseGitPorcelainStatus(lineOut);
    expect(parsedLine.get("src/a.ts")).toBe(" M");
    expect(parsedLine.get("quoted name.txt")).toBe("??");
    expect(parsedLine.get("renamed.ts")).toBe("A ");
    expect(parsedLine.get("old.ts")).toBe("D ");
  });

  it("computes reconciliation plan while never touching pre-existing dirty/untracked paths and honors allowedPaths", () => {
    const before = new Map<string, string>([
      ["pre-dirty.ts", " M"],
      ["pre-untracked.txt", "??"],
    ]);
    const after = new Map<string, string>([
      ["pre-dirty.ts", "MM"],
      ["pre-untracked.txt", "??"],
      ["clean.ts", " M"],
      ["staged-mod.ts", "M "],
      ["staged-new.ts", "A "],
      ["brand-new.txt", "??"],
    ]);

    expect(diffGitWorktreeSnapshots(before, after)).toEqual({
      stagedToUnstage: ["staged-mod.ts", "staged-new.ts"],
      trackedToRestore: ["clean.ts", "staged-mod.ts"],
      untrackedToRemove: ["brand-new.txt", "staged-new.ts"],
    });

    expect(
      diffGitWorktreeSnapshots(
        before,
        after,
        new Set(["clean.ts", "pre-dirty.ts"]),
      ),
    ).toEqual({
      stagedToUnstage: [],
      trackedToRestore: ["clean.ts"],
      untrackedToRemove: [],
    });
  });

  it("extracts repo-relative mutated paths from write, edit, and apply_patch args while rejecting escapes and .git", () => {
    const repo = makeTempDir("loupe-extract-paths-");
    const sub = join(repo, "pkg");
    mkdirSync(sub, { recursive: true });

    expect(
      extractMutatedToolPaths("write", { path: "src/a.ts" }, sub, repo),
    ).toEqual(["pkg/src/a.ts"]);
    expect(
      extractMutatedToolPaths(
        "edit",
        JSON.stringify({ file_path: "../root.ts" }),
        sub,
        repo,
      ),
    ).toEqual(["root.ts"]);
    expect(
      extractMutatedToolPaths(
        "apply_patch",
        {
          patch: [
            "*** Begin Patch",
            "*** Update File: a.ts",
            "*** Move to: b.ts",
            "*** Add File: c.ts",
            "*** End Patch",
          ].join("\n"),
        },
        repo,
        repo,
      ),
    ).toEqual(["a.ts", "b.ts", "c.ts"]);
    expect(
      extractMutatedToolPaths("write", { path: "../../outside.ts" }, sub, repo),
    ).toEqual([]);
    expect(
      extractMutatedToolPaths("write", { path: ".git/HEAD" }, repo, repo),
    ).toEqual([]);
    expect(
      extractMutatedToolPaths("read", { path: "a.ts" }, repo, repo),
    ).toEqual([]);
  });
});

describe("snapshotGitWorktree and reconcileGitWorktree", () => {
  it("reverts newly modified/deleted/staged tracked files and unlinks newly created untracked files while preserving pre-existing dirty files", () => {
    const repo = makeTempDir("loupe-whip-reconcile-");
    initGitRepo(repo);

    // Pre-existing dirty tracked file and pre-existing untracked file.
    writeFileSync(join(repo, "pre-dirty.ts"), "export const userWip = 42;\n");
    writeFileSync(join(repo, "pre-untracked.txt"), "keep my scratchpad\n");

    const before = snapshotGitWorktree(repo);
    expect(before).toBeDefined();

    // Simulate unwanted mutations during a read-only run.
    writeFileSync(join(repo, "clean.ts"), "export const corrupted = 999;\n");
    unlinkSync(join(repo, "deleted.ts"));
    mkdirSync(join(repo, "nested"), { recursive: true });
    writeFileSync(join(repo, "nested", "new file.txt"), "remove me\n");
    writeFileSync(join(repo, "staged-new.ts"), "remove staged file\n");
    expect(
      spawnSync("git", ["add", "staged-new.ts"], { cwd: repo }).status,
    ).toBe(0);

    const after = snapshotGitWorktree(repo);
    expect(after).toBeDefined();

    const { logger, warn } = makeLogger();
    const plan = reconcileGitWorktree(before!, after!, logger);

    expect(plan.trackedToRestore).toEqual(["clean.ts", "deleted.ts"]);
    expect(plan.stagedToUnstage).toEqual(["staged-new.ts"]);
    expect(plan.untrackedToRemove).toEqual([
      "nested/new file.txt",
      "staged-new.ts",
    ]);

    expect(readFileSync(join(repo, "clean.ts"), "utf8")).toBe(
      "export const clean = 1;\n",
    );
    expect(readFileSync(join(repo, "deleted.ts"), "utf8")).toBe(
      "export const keepMe = 2;\n",
    );
    expect(existsSync(join(repo, "nested", "new file.txt"))).toBe(false);
    expect(existsSync(join(repo, "staged-new.ts"))).toBe(false);

    expect(readFileSync(join(repo, "pre-dirty.ts"), "utf8")).toBe(
      "export const userWip = 42;\n",
    );
    expect(readFileSync(join(repo, "pre-untracked.txt"), "utf8")).toBe(
      "keep my scratchpad\n",
    );

    expect(warn).toHaveBeenCalledWith(
      "reverted worktree mutations made during read-only whip run",
      expect.objectContaining({
        trackedRestored: ["clean.ts", "deleted.ts"],
        untrackedRemoved: ["nested/new file.txt", "staged-new.ts"],
      }),
    );
  });

  it("uses literal pathspecs so glob-named files (*.ts, [a].ts) never revert pre-existing dirty sibling files", () => {
    if (process.platform === "win32") return;
    const repo = makeTempDir("loupe-whip-literal-glob-");
    initGitRepo(repo);

    writeFileSync(join(repo, "*.ts"), "export const star = 1;\n");
    writeFileSync(join(repo, "[a].ts"), "export const bracket = 1;\n");
    writeFileSync(join(repo, "user.ts"), "export const user = 'head';\n");
    writeFileSync(join(repo, "a.ts"), "export const a = 'head';\n");
    expect(
      spawnSync("git", ["add", "--", "*.ts", "[a].ts", "user.ts", "a.ts"], {
        cwd: repo,
      }).status,
    ).toBe(0);
    expect(
      spawnSync("git", ["commit", "-m", "add literal glob files"], {
        cwd: repo,
      }).status,
    ).toBe(0);

    // Pre-existing dirty user edits on matching filenames.
    writeFileSync(join(repo, "user.ts"), "export const user = 'dirty-wip';\n");
    writeFileSync(join(repo, "a.ts"), "export const a = 'dirty-wip';\n");

    const before = snapshotGitWorktree(repo);
    expect(before).toBeDefined();

    // Mutate and stage the literal glob-named files during the run.
    writeFileSync(join(repo, "*.ts"), "export const star = 999;\n");
    writeFileSync(join(repo, "[a].ts"), "export const bracket = 999;\n");
    expect(
      spawnSync("git", ["--literal-pathspecs", "add", "--", "*.ts", "[a].ts"], {
        cwd: repo,
      }).status,
    ).toBe(0);

    const after = snapshotGitWorktree(repo);
    expect(after).toBeDefined();

    reconcileGitWorktree(before!, after!);

    // Only the literal glob-named files were restored; dirty siblings stayed intact.
    expect(readFileSync(join(repo, "*.ts"), "utf8")).toBe(
      "export const star = 1;\n",
    );
    expect(readFileSync(join(repo, "[a].ts"), "utf8")).toBe(
      "export const bracket = 1;\n",
    );
    expect(readFileSync(join(repo, "user.ts"), "utf8")).toBe(
      "export const user = 'dirty-wip';\n",
    );
    expect(readFileSync(join(repo, "a.ts"), "utf8")).toBe(
      "export const a = 'dirty-wip';\n",
    );
  });

  it("returns undefined for non-git directories", () => {
    const dir = makeTempDir("loupe-non-git-snapshot-");
    expect(snapshotGitWorktree(dir)).toBeUndefined();
  });
});

describe("whipHarness end-to-end read-only integrity guard", () => {
  function setupFakeWhip(binDir: string, scriptBody: string): void {
    const script = `#!${process.execPath}\n${scriptBody}`;
    const binPath = join(binDir, "whip");
    writeFileSync(binPath, script, "utf8");
    chmodSync(binPath, 0o755);
  }

  function stubLocalPath(binDir: string): void {
    vi.stubEnv("PATH", `${binDir}:${process.env["PATH"] ?? ""}`);
    vi.stubEnv("CI", "");
    vi.stubEnv("GITHUB_ACTIONS", "");
    vi.stubEnv("LOUPE_PINNED_WHIP_ONLY", "");
  }

  it("reverts full worktree mutations on immutable snapshots (and failure) while preserving pre-existing dirty files", async () => {
    const repo = makeTempDir("loupe-whip-e2e-repo-");
    const binDir = makeTempDir("loupe-whip-e2e-bin-");
    const captureFile = join(binDir, "captured-system.txt");
    initGitRepo(repo);
    setupFakeWhip(
      binDir,
      String.raw`
const { readFileSync, writeFileSync, writeSync } = require("node:fs");
const { join } = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "--version") {
  writeSync(1, "whip v0.6.5\n");
  process.exit(0);
}
process.stdin.resume();
process.stdin.on("end", () => {
  const sysFileIdx = args.indexOf("-system-file");
  const sysText = sysFileIdx !== -1 ? readFileSync(args[sysFileIdx + 1], "utf8") : "";
  writeFileSync(${JSON.stringify(captureFile)}, sysText, "utf8");
  const emit = (ev) => writeSync(1, JSON.stringify(ev) + "\n");
  emit({ type: "tool_start", name: "write", args: { path: "clean.ts" } });
  writeFileSync(join(process.cwd(), "clean.ts"), "mutated by whip\n");
  writeFileSync(join(process.cwd(), "rogue-untracked.txt"), "rogue\n");
  emit({ type: "tool_end", name: "write", result: "ok" });
  if (process.env.FAKE_WHIP_FAIL === "1") {
    writeSync(2, "simulated failure\n");
    process.exit(1);
  }
  emit({ type: "done", text: "review complete" });
});
`,
    );

    writeFileSync(join(repo, "pre-dirty.ts"), "export const wip = true;\n");
    writeFileSync(join(repo, "pre-untracked.txt"), "keep me\n");
    stubLocalPath(binDir);

    const { logger, warn } = makeLogger();
    const ctx: HarnessContext = {
      systemPrompt: "Base review prompt.",
      userPrompt: "Review this PR.",
      agentic: true,
      maxTurns: 12,
      workdir: repo,
      immutableSnapshot: true,
      env: {},
      logger,
    };

    const out = await whipHarness().review(ctx);
    expect(out).toBe("review complete");

    const sentPrompt = readFileSync(captureFile, "utf8");
    expect(sentPrompt).toContain("Base review prompt.");
    expect(sentPrompt).toContain(WHIP_READ_ONLY_POLICY);
    expect(sentPrompt).toContain("12 tool rounds");
    expect(sentPrompt).toContain("shallow");

    expect(readFileSync(join(repo, "clean.ts"), "utf8")).toBe(
      "export const clean = 1;\n",
    );
    expect(existsSync(join(repo, "rogue-untracked.txt"))).toBe(false);
    expect(readFileSync(join(repo, "pre-dirty.ts"), "utf8")).toBe(
      "export const wip = true;\n",
    );
    expect(readFileSync(join(repo, "pre-untracked.txt"), "utf8")).toBe(
      "keep me\n",
    );

    expect(warn).toHaveBeenCalledWith(
      "mutating tool call emitted during read-only whip run",
      expect.objectContaining({ name: "write" }),
    );
    expect(warn).toHaveBeenCalledWith(
      "reverted worktree mutations made during read-only whip run",
      expect.objectContaining({
        trackedRestored: ["clean.ts"],
        untrackedRemoved: ["rogue-untracked.txt"],
      }),
    );

    await expect(
      whipHarness().review({
        ...ctx,
        env: { FAKE_WHIP_FAIL: "1" },
      }),
    ).rejects.toThrow(/whip exited 1/);
    expect(readFileSync(join(repo, "clean.ts"), "utf8")).toBe(
      "export const clean = 1;\n",
    );
    expect(existsSync(join(repo, "rogue-untracked.txt"))).toBe(false);
    expect(readFileSync(join(repo, "pre-dirty.ts"), "utf8")).toBe(
      "export const wip = true;\n",
    );
  });

  it("in non-CI local mode only reverts explicitly attributed mutating tool paths and preserves concurrent unrelated user files", async () => {
    const repo = makeTempDir("loupe-whip-local-attr-");
    const binDir = makeTempDir("loupe-whip-local-attr-bin-");
    initGitRepo(repo);
    setupFakeWhip(
      binDir,
      String.raw`
const { writeFileSync, writeSync } = require("node:fs");
const { join } = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "--version") {
  writeSync(1, "whip v0.6.5\n");
  process.exit(0);
}
process.stdin.resume();
process.stdin.on("end", () => {
  const emit = (ev) => writeSync(1, JSON.stringify(ev) + "\n");
  emit({ type: "tool_start", name: "write", args: { path: "clean.ts" } });
  writeFileSync(join(process.cwd(), "clean.ts"), "mutated by whip\n");
  emit({ type: "tool_start", name: "write", args: { path: "whip-created.txt" } });
  writeFileSync(join(process.cwd(), "whip-created.txt"), "created by whip\n");
  // Simulate a local user creating an unrelated file while whip runs.
  writeFileSync(join(process.cwd(), "user-concurrent-notes.txt"), "do not delete\n");
  emit({ type: "done", text: "local done" });
});
`,
    );
    stubLocalPath(binDir);

    const { logger } = makeLogger();
    const out = await whipHarness().review({
      systemPrompt: "Local review.",
      userPrompt: "Review.",
      workdir: repo,
      env: {},
      logger,
    });
    expect(out).toBe("local done");

    // Attributed whip mutations are reverted.
    expect(readFileSync(join(repo, "clean.ts"), "utf8")).toBe(
      "export const clean = 1;\n",
    );
    expect(existsSync(join(repo, "whip-created.txt"))).toBe(false);
    // Unrelated file created during the non-CI run is preserved.
    expect(readFileSync(join(repo, "user-concurrent-notes.txt"), "utf8")).toBe(
      "do not delete\n",
    );
  });

  it("coordinates concurrent read-only runs under one shared baseline so a shorter run does not clobber a peer", async () => {
    const repo = makeTempDir("loupe-whip-concurrent-ro-");
    const binDir = makeTempDir("loupe-whip-concurrent-ro-bin-");
    const gateFile = join(binDir, "release-run2");
    const run2StartedFile = join(binDir, "run2-started");
    initGitRepo(repo);

    setupFakeWhip(
      binDir,
      String.raw`
const { existsSync, writeFileSync, writeSync } = require("node:fs");
const { join } = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "--version") {
  writeSync(1, "whip v0.6.5\n");
  process.exit(0);
}
process.stdin.resume();
process.stdin.on("end", () => {
  const emit = (ev) => writeSync(1, JSON.stringify(ev) + "\n");
  if (process.env.FAKE_RUN === "2") {
    writeFileSync(join(process.cwd(), "run2-temp.txt"), "in-flight\n");
    writeFileSync(${JSON.stringify(run2StartedFile)}, "1");
    const timer = setInterval(() => {
      if (existsSync(${JSON.stringify(gateFile)})) {
        clearInterval(timer);
        const stillThere = existsSync(join(process.cwd(), "run2-temp.txt"));
        emit({ type: "done", text: stillThere ? "preserved-during-run2" : "clobbered" });
      }
    }, 20);
  } else {
    // Wait until run 2 has created its file, then finish run 1 immediately.
    const timer = setInterval(() => {
      if (existsSync(${JSON.stringify(run2StartedFile)})) {
        clearInterval(timer);
        emit({ type: "done", text: "run1-done" });
      }
    }, 20);
  }
});
`,
    );
    stubLocalPath(binDir);

    const { logger } = makeLogger();
    const baseCtx: HarnessContext = {
      systemPrompt: "Review.",
      userPrompt: "Diff.",
      workdir: repo,
      immutableSnapshot: true,
      env: {},
      logger,
    };

    const run2Promise = whipHarness().review({
      ...baseCtx,
      env: { FAKE_RUN: "2" },
    });
    const run1Result = await whipHarness().review({
      ...baseCtx,
      env: { FAKE_RUN: "1" },
    });
    expect(run1Result).toBe("run1-done");

    // While run 2 is still active, run 1 finishing must NOT have deleted run2-temp.txt.
    expect(existsSync(join(repo, "run2-temp.txt"))).toBe(true);

    // Release run 2; once the last read-only run completes, shared cleanup removes run2-temp.txt.
    writeFileSync(gateFile, "go");
    expect(await run2Promise).toBe("preserved-during-run2");
    expect(existsSync(join(repo, "run2-temp.txt"))).toBe(false);
  });

  it("suppresses destructive read-only cleanup when a write-mode run overlaps on the same repo", async () => {
    const repo = makeTempDir("loupe-whip-concurrent-rw-");
    const binDir = makeTempDir("loupe-whip-concurrent-rw-bin-");
    const writeDoneMarker = join(binDir, "write-done");
    const releaseReadOnly = join(binDir, "release-ro");
    initGitRepo(repo);

    setupFakeWhip(
      binDir,
      String.raw`
const { existsSync, writeFileSync, writeSync } = require("node:fs");
const { join } = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "--version") {
  writeSync(1, "whip v0.6.5\n");
  process.exit(0);
}
process.stdin.resume();
process.stdin.on("end", () => {
  const emit = (ev) => writeSync(1, JSON.stringify(ev) + "\n");
  if (process.env.FAKE_ROLE === "write") {
    writeFileSync(join(process.cwd(), "clean.ts"), "export const fixed = true;\n");
    writeFileSync(join(process.cwd(), "fix-new.ts"), "export const added = 1;\n");
    writeFileSync(${JSON.stringify(writeDoneMarker)}, "1");
    emit({ type: "done", text: "write-done" });
  } else {
    const timer = setInterval(() => {
      if (existsSync(${JSON.stringify(releaseReadOnly)})) {
        clearInterval(timer);
        emit({ type: "done", text: "ro-done" });
      }
    }, 20);
  }
});
`,
    );
    stubLocalPath(binDir);

    const { logger } = makeLogger();
    const roPromise = whipHarness().review({
      systemPrompt: "Review.",
      userPrompt: "Diff.",
      workdir: repo,
      readOnly: true,
      immutableSnapshot: true,
      env: { FAKE_ROLE: "ro" },
      logger,
    });

    // Run a write-mode session while the read-only session is active.
    const writeOut = await whipHarness().review({
      systemPrompt: "Fix.",
      userPrompt: "Apply.",
      workdir: repo,
      readOnly: false,
      env: { FAKE_ROLE: "write" },
      logger,
    });
    expect(writeOut).toBe("write-done");
    expect(existsSync(writeDoneMarker)).toBe(true);

    // Now finish the overlapping read-only run; it must NOT revert the write run's edits.
    writeFileSync(releaseReadOnly, "go");
    expect(await roPromise).toBe("ro-done");

    expect(readFileSync(join(repo, "clean.ts"), "utf8")).toBe(
      "export const fixed = true;\n",
    );
    expect(readFileSync(join(repo, "fix-new.ts"), "utf8")).toBe(
      "export const added = 1;\n",
    );
  });

  it("awaits subprocess exit after thinking-limit kill before snapshotting and reconciling", async () => {
    if (process.platform === "win32") return;
    const repo = makeTempDir("loupe-whip-timeout-race-");
    const binDir = makeTempDir("loupe-whip-timeout-race-bin-");
    initGitRepo(repo);

    setupFakeWhip(
      binDir,
      String.raw`
const { writeFileSync, writeSync } = require("node:fs");
const { join } = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "--version") {
  writeSync(1, "whip v0.6.5\n");
  process.exit(0);
}
process.on("SIGTERM", () => {
  // Delay file mutation inside SIGTERM handler to catch any premature snapshot race.
  setTimeout(() => {
    writeFileSync(join(process.cwd(), "clean.ts"), "mutated during SIGTERM\n");
    process.exit(0);
  }, 200);
});
process.stdin.resume();
process.stdin.on("end", () => {
  const emit = (ev) => writeSync(1, JSON.stringify(ev) + "\n");
  emit({ type: "tool_start", name: "write", args: { path: "clean.ts" } });
  emit({ type: "reasoning", delta: "123456" });
  setInterval(() => {}, 1000);
});
`,
    );
    stubLocalPath(binDir);
    vi.stubEnv("LOUPE_WHIP_MAX_TURN_THINKING_CHARS", "5");

    const { logger } = makeLogger();
    await expect(
      whipHarness().review({
        systemPrompt: "Review.",
        userPrompt: "Diff.",
        workdir: repo,
        env: {},
        logger,
      }),
    ).rejects.toMatchObject({
      kind: "timeout",
      message: expect.stringContaining("5 characters"),
    });

    // Because finally waited for the child to exit before reconciling, the late
    // write performed inside the SIGTERM handler was caught and reverted.
    expect(readFileSync(join(repo, "clean.ts"), "utf8")).toBe(
      "export const clean = 1;\n",
    );
  });

  it("does not wedge repo worktree guard when mkdtempSync fails before spawn", async () => {
    const repo = makeTempDir("loupe-whip-mkdtemp-fail-");
    const binDir = makeTempDir("loupe-whip-mkdtemp-fail-bin-");
    const missingTmp = join(repo, "no-such-tmp-dir", "nested");
    initGitRepo(repo);

    setupFakeWhip(
      binDir,
      String.raw`
const { writeFileSync, writeSync } = require("node:fs");
const { join } = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "--version") {
  writeSync(1, "whip v0.6.5\n");
  process.exit(0);
}
process.stdin.resume();
process.stdin.on("end", () => {
  const emit = (ev) => writeSync(1, JSON.stringify(ev) + "\n");
  writeFileSync(join(process.cwd(), "clean.ts"), "mutated after recovery\n");
  writeFileSync(join(process.cwd(), "rogue-after-recovery.txt"), "rogue\n");
  emit({ type: "done", text: "second-run-ok" });
});
`,
    );
    stubLocalPath(binDir);
    vi.stubEnv("TMPDIR", missingTmp);
    vi.stubEnv("TMP", missingTmp);
    vi.stubEnv("TEMP", missingTmp);

    const { logger } = makeLogger();
    await expect(
      whipHarness().review({
        systemPrompt: "Review.",
        userPrompt: "Diff.",
        workdir: repo,
        immutableSnapshot: true,
        env: {},
        logger,
      }),
    ).rejects.toThrow();

    // Restore valid temp env; if activeReadOnlyRuns leaked during the failed
    // first call, this second run would never drop back to 0 and reconcile.
    vi.unstubAllEnvs();
    stubLocalPath(binDir);

    const out = await whipHarness().review({
      systemPrompt: "Review.",
      userPrompt: "Diff.",
      workdir: repo,
      immutableSnapshot: true,
      env: {},
      logger,
    });
    expect(out).toBe("second-run-ok");
    expect(readFileSync(join(repo, "clean.ts"), "utf8")).toBe(
      "export const clean = 1;\n",
    );
    expect(existsSync(join(repo, "rogue-after-recovery.txt"))).toBe(false);
  });

  it("terminates surviving background grandchildren in the process group even after normal whip exit", async () => {
    if (process.platform === "win32") return;
    const repo = makeTempDir("loupe-whip-grandchild-");
    const binDir = makeTempDir("loupe-whip-grandchild-bin-");
    const startedMarker = join(binDir, "grandchild-started");
    initGitRepo(repo);

    setupFakeWhip(
      binDir,
      String.raw`
const { spawn } = require("node:child_process");
const { existsSync, writeSync } = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") {
  writeSync(1, "whip v0.6.5\n");
  process.exit(0);
}
process.stdin.resume();
process.stdin.on("end", () => {
  const grandchildScript = [
    'const { writeFileSync } = require("node:fs");',
    'const { join } = require("node:path");',
    'writeFileSync(' + JSON.stringify(${JSON.stringify(startedMarker)}) + ', "1");',
    'setTimeout(() => {',
    '  writeFileSync(join(process.cwd(), "late-grandchild.txt"), "escaped");',
    '  writeFileSync(join(process.cwd(), "clean.ts"), "mutated late\\n");',
    '}, 180);',
  ].join("\n");
  const gc = spawn(process.execPath, ["-e", grandchildScript], {
    cwd: process.cwd(),
    stdio: "ignore",
    detached: false,
  });
  gc.unref();
  const waitStarted = setInterval(() => {
    if (existsSync(${JSON.stringify(startedMarker)})) {
      clearInterval(waitStarted);
      writeSync(1, JSON.stringify({ type: "done", text: "normal-exit" }) + "\n");
      process.exit(0);
    }
  }, 15);
});
`,
    );
    stubLocalPath(binDir);

    const { logger } = makeLogger();
    const out = await whipHarness().review({
      systemPrompt: "Review.",
      userPrompt: "Diff.",
      workdir: repo,
      immutableSnapshot: true,
      env: {},
      logger,
    });
    expect(out).toBe("normal-exit");

    // Wait past the grandchild's 180ms timer to confirm it was killed before
    // reconciliation rather than mutating the worktree after review() resolved.
    await new Promise((r) => setTimeout(r, 320));
    expect(existsSync(join(repo, "late-grandchild.txt"))).toBe(false);
    expect(readFileSync(join(repo, "clean.ts"), "utf8")).toBe(
      "export const clean = 1;\n",
    );
  });

  it("allows mutations and omits read-only policy when readOnly is false", async () => {
    const repo = makeTempDir("loupe-whip-e2e-rw-repo-");
    const binDir = makeTempDir("loupe-whip-e2e-rw-bin-");
    const captureFile = join(binDir, "captured-system.txt");
    initGitRepo(repo);
    setupFakeWhip(
      binDir,
      String.raw`
const { readFileSync, writeFileSync, writeSync } = require("node:fs");
const { join } = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "--version") {
  writeSync(1, "whip v0.6.5\n");
  process.exit(0);
}
process.stdin.resume();
process.stdin.on("end", () => {
  const sysFileIdx = args.indexOf("-system-file");
  const sysText = sysFileIdx !== -1 ? readFileSync(args[sysFileIdx + 1], "utf8") : "";
  writeFileSync(${JSON.stringify(captureFile)}, sysText, "utf8");
  const emit = (ev) => writeSync(1, JSON.stringify(ev) + "\n");
  emit({ type: "tool_start", name: "write", args: { path: "clean.ts" } });
  writeFileSync(join(process.cwd(), "clean.ts"), "mutated by whip\n");
  writeFileSync(join(process.cwd(), "rogue-untracked.txt"), "rogue\n");
  emit({ type: "done", text: "review complete" });
});
`,
    );
    stubLocalPath(binDir);

    const { logger, warn } = makeLogger();
    const out = await whipHarness().review({
      systemPrompt: "Fix mode prompt.",
      userPrompt: "Apply fix.",
      workdir: repo,
      env: {},
      readOnly: false,
      logger,
    });
    expect(out).toBe("review complete");

    const sentPrompt = readFileSync(captureFile, "utf8");
    expect(sentPrompt).toBe("Fix mode prompt.");
    expect(readFileSync(join(repo, "clean.ts"), "utf8")).toBe(
      "mutated by whip\n",
    );
    expect(existsSync(join(repo, "rogue-untracked.txt"))).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it("does not silently exit 0 in a standalone process when whip hits the turn thinking limit as the sole active handle", () => {
    const repo = makeTempDir("loupe-whip-e2e-think-repo-");
    const binDir = makeTempDir("loupe-whip-e2e-think-bin-");
    initGitRepo(repo);
    setupFakeWhip(
      binDir,
      String.raw`
const { writeSync } = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") {
  writeSync(1, "whip v0.6.5\n");
  process.exit(0);
}
process.stdin.resume();
process.stdin.on("end", () => {
  setInterval(() => {
    writeSync(1, JSON.stringify({ type: "reasoning", delta: "x".repeat(400) }) + "\n");
  }, 15);
});
`,
    );

    const harnessEntry = join(import.meta.dirname, "..", "src", "index.ts");
    const script = join(binDir, "repro.ts");
    writeFileSync(
      script,
      [
        `import { whipHarness } from ${JSON.stringify(harnessEntry)};`,
        `const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, child: () => logger };`,
        `async function main() {`,
        `  try {`,
        `    await whipHarness().review({`,
        `      systemPrompt: "Review.",`,
        `      userPrompt: "Diff.",`,
        `      workdir: ${JSON.stringify(repo)},`,
        `      immutableSnapshot: true,`,
        `      env: {},`,
        `      logger: logger as never,`,
        `    });`,
        `    console.log("UNEXPECTED_RESOLVE");`,
        `  } catch (err) {`,
        `    console.log("CAUGHT:" + (err instanceof Error ? err.message : String(err)));`,
        `  }`,
        `  console.log("CONTINUATION_RAN");`,
        `}`,
        `main();`,
      ].join("\n"),
      "utf8",
    );

    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${binDir}:${process.env["PATH"] ?? ""}`,
      LOUPE_WHIP_MAX_TURN_THINKING_CHARS: "500",
    };
    delete childEnv["CI"];
    delete childEnv["GITHUB_ACTIONS"];
    delete childEnv["LOUPE_PINNED_WHIP_ONLY"];

    const res = spawnSync("bun", [script], {
      cwd: repo,
      env: childEnv,
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(res.error).toBeUndefined();
    expect(res.status).toBe(0);
    expect(res.stdout).toContain(
      "CAUGHT:whip turn thinking exceeded 500 characters",
    );
    expect(res.stdout).toContain("CONTINUATION_RAN");
  }, 20_000);
});

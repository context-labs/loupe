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
    expect(buildWhipSystemPrompt("You may edit files.", false)).toBe(
      "You may edit files.",
    );
  });
});

describe("parseGitPorcelainStatus and diffGitWorktreeSnapshots", () => {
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

  it("computes reconciliation plan while never touching pre-existing dirty or untracked paths", () => {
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

    const plan = diffGitWorktreeSnapshots(before, after);
    expect(plan).toEqual({
      stagedToUnstage: ["staged-mod.ts", "staged-new.ts"],
      trackedToRestore: ["clean.ts", "staged-mod.ts"],
      untrackedToRemove: ["brand-new.txt", "staged-new.ts"],
    });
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

    // Newly mutated tracked files are restored to HEAD.
    expect(readFileSync(join(repo, "clean.ts"), "utf8")).toBe(
      "export const clean = 1;\n",
    );
    expect(readFileSync(join(repo, "deleted.ts"), "utf8")).toBe(
      "export const keepMe = 2;\n",
    );
    // Newly created untracked and staged-new files are removed.
    expect(existsSync(join(repo, "nested", "new file.txt"))).toBe(false);
    expect(existsSync(join(repo, "staged-new.ts"))).toBe(false);

    // Pre-existing dirty tracked and pre-existing untracked files are untouched.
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

  it("returns undefined for non-git directories", () => {
    const dir = makeTempDir("loupe-non-git-snapshot-");
    expect(snapshotGitWorktree(dir)).toBeUndefined();
  });
});

describe("whipHarness end-to-end read-only integrity guard", () => {
  function setupFakeWhip(binDir: string, captureFile: string): void {
    const script = String.raw`#!${process.execPath}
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
`;
    const binPath = join(binDir, "whip");
    writeFileSync(binPath, script, "utf8");
    chmodSync(binPath, 0o755);
  }

  it("injects read-only policy, warns on mutating tools, and reverts mutations on both success and failure while preserving pre-existing dirty files", async () => {
    const repo = makeTempDir("loupe-whip-e2e-repo-");
    const binDir = makeTempDir("loupe-whip-e2e-bin-");
    const captureFile = join(binDir, "captured-system.txt");
    initGitRepo(repo);
    setupFakeWhip(binDir, captureFile);

    writeFileSync(join(repo, "pre-dirty.ts"), "export const wip = true;\n");
    writeFileSync(join(repo, "pre-untracked.txt"), "keep me\n");

    vi.stubEnv("PATH", `${binDir}:${process.env["PATH"] ?? ""}`);
    vi.stubEnv("CI", "");
    vi.stubEnv("GITHUB_ACTIONS", "");
    vi.stubEnv("LOUPE_PINNED_WHIP_ONLY", "");

    const { logger, warn } = makeLogger();
    const ctx: HarnessContext = {
      systemPrompt: "Base review prompt.",
      userPrompt: "Review this PR.",
      workdir: repo,
      env: {},
      logger,
    };

    const out = await whipHarness().review(ctx);
    expect(out).toBe("review complete");

    // System prompt passed to whip includes the strict read-only policy.
    const sentPrompt = readFileSync(captureFile, "utf8");
    expect(sentPrompt).toContain("Base review prompt.");
    expect(sentPrompt).toContain(WHIP_READ_ONLY_POLICY);

    // Mutations reverted; pre-existing dirty/untracked preserved.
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

    // Also reverts mutations in finally when whip exits non-zero.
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

  it("allows mutations and omits read-only policy when readOnly is false", async () => {
    const repo = makeTempDir("loupe-whip-e2e-rw-repo-");
    const binDir = makeTempDir("loupe-whip-e2e-rw-bin-");
    const captureFile = join(binDir, "captured-system.txt");
    initGitRepo(repo);
    setupFakeWhip(binDir, captureFile);

    vi.stubEnv("PATH", `${binDir}:${process.env["PATH"] ?? ""}`);
    vi.stubEnv("CI", "");
    vi.stubEnv("GITHUB_ACTIONS", "");
    vi.stubEnv("LOUPE_PINNED_WHIP_ONLY", "");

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
});

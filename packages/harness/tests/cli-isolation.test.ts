import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { Logger } from "@loupe/logger";

import {
  buildClaudeArgs,
  claudeHarness,
  codexEnv,
  codexHarness,
  runCli,
  type HarnessContext,
} from "../src/index";

/**
 * The reviewed worktree (`ctx.workdir`) is untrusted. `claude` must not load
 * project-scoped settings/MCP config from it, and `codex` must run against a
 * throwaway HOME/CODEX_HOME instead of the operator's real home.
 */

const ISOLATION = [
  "--setting-sources",
  "user",
  "--strict-mcp-config",
  "--mcp-config",
  '{"mcpServers":{}}',
];

function silentLogger(): Logger {
  const log: Logger = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    child: () => log,
  };
  return log;
}

let binDir: string | undefined;

afterEach(() => {
  vi.unstubAllEnvs();
  if (binDir) rmSync(binDir, { recursive: true, force: true });
  binDir = undefined;
});

/** Put a fake `name` CLI (a node script) alone on PATH. */
function fakeCli(name: string, body: string): void {
  binDir = mkdtempSync(join(tmpdir(), "loupe-fake-cli-"));
  writeFileSync(
    join(binDir, name),
    `#!${process.execPath}\n` +
      `const { writeFileSync, writeSync } = require("node:fs");\n` +
      `let stdin = "";\n` +
      `process.stdin.on("data", (d) => (stdin += d));\n` +
      `process.stdin.on("end", () => {\n${body}\n});\n`,
    { mode: 0o755 },
  );
  vi.stubEnv("PATH", binDir);
}

function ctx(overrides: Partial<HarnessContext> = {}): HarnessContext {
  return {
    systemPrompt: "sys",
    userPrompt: "prompt",
    workdir: process.cwd(),
    env: {},
    logger: silentLogger(),
    ...overrides,
  };
}

function containsSeq(args: readonly string[], seq: readonly string[]) {
  return args.some((_, i) => seq.every((s, j) => args[i + j] === s));
}

describe("claude ignores project-scoped config in the reviewed worktree", () => {
  it("buildClaudeArgs always passes the isolation flags (read-only and read-write)", () => {
    const ro = buildClaudeArgs({ systemPrompt: "review" });
    const rw = buildClaudeArgs({
      systemPrompt: "fix",
      readOnly: false,
      model: "m",
      reasoning: "high",
    });
    for (const args of [ro, rw]) {
      expect(containsSeq(args, ISOLATION)).toBe(true);
      expect(args[0]).toBe("-p");
    }
  });

  it("claudeHarness invokes claude with the isolation flags", async () => {
    fakeCli("claude", `writeSync(1, JSON.stringify(process.argv.slice(2)));`);
    const out = await claudeHarness().review(ctx());
    const argv = JSON.parse(out) as string[];
    expect(containsSeq(argv, ISOLATION)).toBe(true);
    expect(argv).toContain("plan");
  });
});

describe("codex runs against a throwaway HOME/CODEX_HOME", () => {
  const KEY = "sk-test-openai-key-0123456789";
  const report =
    `writeFileSync(require("node:path").join(process.env.CODEX_HOME, "marker"), "x");\n` +
    `writeSync(1, JSON.stringify({ home: process.env.HOME, codexHome: process.env.CODEX_HOME,` +
    ` openai: process.env.OPENAI_API_KEY === ${JSON.stringify(KEY)},` +
    ` codexKey: process.env.CODEX_API_KEY === ${JSON.stringify(KEY)} }));\n` +
    `process.exit(stdin.includes("FAIL") ? 1 : 0);`;

  it("declares both OPENAI_API_KEY and CODEX_API_KEY in credentialKeys", () => {
    expect(codexHarness().credentialKeys).toEqual([
      "OPENAI_API_KEY",
      "CODEX_API_KEY",
    ]);
  });

  it("isolates HOME/CODEX_HOME, forwards the key, and removes the dir on success", async () => {
    vi.stubEnv("HOME", "/operator/home");
    fakeCli("codex", report);
    const out = await codexHarness().review(
      ctx({ env: { OPENAI_API_KEY: KEY } }),
    );
    const seen = JSON.parse(out) as {
      home: string;
      codexHome: string;
      openai: boolean;
      codexKey: boolean;
    };
    expect(seen.home).toBe(seen.codexHome);
    expect(seen.home).not.toBe("/operator/home");
    expect(seen.home).toContain("loupe-codex-");
    expect(seen.openai).toBe(true);
    expect(seen.codexKey).toBe(true);
    expect(existsSync(seen.home)).toBe(false);
  });

  it("removes the temp dir when codex fails", async () => {
    vi.stubEnv("HOME", "/operator/home");
    fakeCli(
      "codex",
      `writeFileSync(require("node:path").join(process.env.PATH, "seen-home"), process.env.CODEX_HOME);\n${report}`,
    );
    const err = (await codexHarness()
      .review(ctx({ env: { OPENAI_API_KEY: KEY }, userPrompt: "FAIL" }))
      .catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(Error);
    const home = readFileSync(join(binDir!, "seen-home"), "utf8");
    expect(home).toContain("loupe-codex-");
    expect(existsSync(home)).toBe(false);
  });

  it("codexEnv overrides a caller HOME/CODEX_HOME and keeps a nonempty explicit CODEX_API_KEY", () => {
    const env = codexEnv(
      {
        OPENAI_API_KEY: KEY,
        CODEX_API_KEY: "explicit",
        HOME: "/x",
        CODEX_HOME: "/y",
      },
      "/tmp/iso",
    );
    expect(env).toEqual({
      OPENAI_API_KEY: KEY,
      CODEX_API_KEY: "explicit",
      HOME: "/tmp/iso",
      CODEX_HOME: "/tmp/iso",
    });
    expect(
      codexEnv({ OPENAI_API_KEY: KEY, CODEX_API_KEY: "" }, "/tmp/iso"),
    ).toEqual({
      OPENAI_API_KEY: KEY,
      CODEX_API_KEY: KEY,
      HOME: "/tmp/iso",
      CODEX_HOME: "/tmp/iso",
    });
    expect(codexEnv({}, "/tmp/iso")).toEqual({
      HOME: "/tmp/iso",
      CODEX_HOME: "/tmp/iso",
    });
  });
});

describe("childEnv lets ctx.env override HOME and add CODEX_HOME", () => {
  it("passes ctx.env HOME/CODEX_HOME over the parent HOME, unredacted", async () => {
    vi.stubEnv("HOME", "/operator/home");
    const out = await runCli(
      process.execPath,
      [
        "-e",
        `process.stdin.resume();process.stdin.on("end",()=>process.stdout.write(process.env.HOME+"|"+process.env.CODEX_HOME));`,
      ],
      "",
      ctx({ env: { HOME: "/iso/home", CODEX_HOME: "/iso/codex" } }),
    );
    expect(out).toBe("/iso/home|/iso/codex");
  });
});

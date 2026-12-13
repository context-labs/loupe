import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const repoRoot = join(__dirname, "..", "..", "..");
const script = join(repoRoot, "scripts", "install-deps.sh");

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "loupe-install-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Run the install script with a fake `bun` that fails the first `failures` calls. */
function run(failures: number) {
  const log = join(dir, "calls.log");
  const counter = join(dir, "count");
  writeFileSync(counter, "0");
  writeFileSync(
    join(dir, "bun"),
    [
      "#!/usr/bin/env bash",
      `n=$(( $(cat "${counter}") + 1 ))`,
      `echo "$n" > "${counter}"`,
      `echo "$*" >> "${log}"`,
      `if [ "$n" -le ${failures} ]; then echo "error: ConnectionRefused" >&2; exit 1; fi`,
      "exit 0",
    ].join("\n"),
  );
  chmodSync(join(dir, "bun"), 0o755);
  const res = spawnSync("bash", [script], {
    env: {
      ...process.env,
      PATH: `${dir}:${process.env["PATH"] ?? ""}`,
      LOUPE_INSTALL_RETRY_DELAYS: "0 0",
    },
    encoding: "utf8",
  });
  let calls: string[] = [];
  try {
    calls = readFileSync(log, "utf8").trim().split("\n");
  } catch {
    calls = [];
  }
  return { status: res.status, stdout: res.stdout, calls };
}

describe("scripts/install-deps.sh", () => {
  it("installs once when the first attempt succeeds", () => {
    const r = run(0);
    expect(r.status).toBe(0);
    expect(r.calls).toEqual(["install --frozen-lockfile --production"]);
  });

  it("retries a transient failure with the same frozen production install", () => {
    const r = run(1);
    expect(r.status).toBe(0);
    expect(r.calls).toEqual([
      "install --frozen-lockfile --production",
      "install --frozen-lockfile --production",
    ]);
    expect(r.stdout).toContain("::warning title=loupe install::");
  });

  it("falls back to the public npm registry on the third attempt", () => {
    const r = run(2);
    expect(r.status).toBe(0);
    expect(r.calls).toEqual([
      "install --frozen-lockfile --production",
      "install --frozen-lockfile --production",
      "install --frozen-lockfile --production --registry https://registry.npmjs.org",
    ]);
    expect(r.stdout).toContain("https://registry.npmjs.org");
  });

  it("fails non-zero after three failed attempts", () => {
    const r = run(3);
    expect(r.status).not.toBe(0);
    expect(r.calls).toHaveLength(3);
  });
});

describe("action.yml", () => {
  const actionYml = readFileSync(join(repoRoot, "action.yml"), "utf8");

  it("installs dependencies through the retrying script", () => {
    expect(actionYml).toContain("run: bash ./scripts/install-deps.sh");
    expect(actionYml).not.toMatch(
      /run: bun install --frozen-lockfile --production\s*$/m,
    );
  });

  it.each(["status", "verdict", "blockers", "warnings", "nits"])(
    "exposes the %s output from the run step",
    (name) => {
      expect(actionYml).toContain(
        `value: \${{ steps.loupe-run.outputs.${name} }}`,
      );
    },
  );
});

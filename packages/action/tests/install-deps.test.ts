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
const checkBunScript = join(repoRoot, "scripts", "check-bun.sh");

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

describe("scripts/check-bun.sh", () => {
  function runCheckBun(bunVersionOutput?: string | null) {
    const binDir = mkdtempSync(join(dir, "bin-"));
    const ghOutput = join(dir, "github-output.txt");
    writeFileSync(ghOutput, "");
    if (bunVersionOutput !== null && bunVersionOutput !== undefined) {
      writeFileSync(
        join(binDir, "bun"),
        [
          "#!/usr/bin/env bash",
          `printf '%s\\n' ${JSON.stringify(bunVersionOutput)}`,
        ].join("\n"),
      );
      chmodSync(join(binDir, "bun"), 0o755);
    }
    const envPath =
      bunVersionOutput === null ? "/usr/bin:/bin" : `${binDir}:/usr/bin:/bin`;
    const res = spawnSync("bash", [checkBunScript], {
      env: {
        PATH: envPath,
        GITHUB_OUTPUT: ghOutput,
      },
      encoding: "utf8",
    });
    const outputs = Object.fromEntries(
      readFileSync(ghOutput, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const idx = line.indexOf("=");
          return [line.slice(0, idx), line.slice(idx + 1)];
        }),
    );
    return { status: res.status, stdout: res.stdout, outputs };
  }

  it.each(["1.4.0", "1.4.4", "1.4.5", "1.5.2", "1.4.5-canary.1"])(
    "sets skip=true when compatible bun %s is already on PATH",
    (ver) => {
      const r = runCheckBun(ver);
      expect(r.status).toBe(0);
      expect(r.outputs["skip"]).toBe("true");
      expect(r.outputs["version"]).toBe(ver);
    },
  );

  it.each(["1.3.9", "1.2.21", "0.8.1", "2.0.0", "not-a-version", ""])(
    "sets skip=false when preinstalled bun %j is incompatible or unparseable",
    (ver) => {
      const r = runCheckBun(ver);
      expect(r.status).toBe(0);
      expect(r.outputs["skip"]).toBe("false");
    },
  );

  it("sets skip=false when bun is missing from PATH", () => {
    const r = runCheckBun(null);
    expect(r.status).toBe(0);
    expect(r.outputs["skip"]).toBe("false");
  });
});

describe("action.yml", () => {
  const actionYml = readFileSync(join(repoRoot, "action.yml"), "utf8");

  it("checks for a compatible preinstalled bun and gates setup-bun on skip != true", () => {
    expect(actionYml).toContain("id: check-bun");
    expect(actionYml).toContain("run: bash ./scripts/check-bun.sh");
    expect(actionYml).toContain("if: steps.check-bun.outputs.skip != 'true'");
    expect(actionYml).toContain("oven-sh/setup-bun@");
  });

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

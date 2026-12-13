import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { createReviewRunCache, runTypeCheck } from "../src/index";

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: vi.fn(() => logger),
} as never;

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "loupe-tc-"));
}

describe("runTypeCheck", () => {
  it("keeps only diagnostic lines that mention a changed file", async () => {
    const cwd = tmp();
    const cmd =
      "printf 'src/a.ts(1,1): error TS2322 bad\\nsrc/other.ts(2,2): error TS1 nope\\n'";
    const r = await runTypeCheck(cwd, cmd, ["src/a.ts"], logger);
    expect(r.status).toBe("ran");
    expect(r.report).toContain("src/a.ts(1,1): error TS2322");
    expect(r.report).not.toContain("src/other.ts");
  });

  it("reports a clean result when nothing touches the changed files", async () => {
    const cwd = tmp();
    const cmd = "printf 'src/unrelated.ts(1,1): error\\n'";
    const r = await runTypeCheck(cwd, cmd, ["src/a.ts"], logger);
    expect(r.status).toBe("ran");
    expect(r.report).toMatch(/no diagnostics on the changed files/i);
  });

  it("skips (does not fail) when the command cannot be spawned", async () => {
    const r = await runTypeCheck(
      "/this/dir/does/not/exist",
      "echo hi",
      ["src/a.ts"],
      logger,
    );
    expect(r.status).toBe("skipped");
    expect(r.report).toBeUndefined();
  });

  it("memoizes per (cwd, cmd) so N reviewers trigger one run", async () => {
    const cwd = tmp();
    const marker = join(cwd, "ran.count");
    // Append a byte each invocation; a single byte proves it ran once.
    const cmd = `printf x >> ${marker}`;
    await Promise.all([
      runTypeCheck(cwd, cmd, ["src/a.ts"], logger),
      runTypeCheck(cwd, cmd, ["src/a.ts"], logger),
      runTypeCheck(cwd, cmd, ["src/a.ts"], logger),
    ]);
    expect(existsSync(marker)).toBe(true);
    expect(readFileSync(marker, "utf8")).toBe("x");
  });

  it("filters cached raw output per reviewer instead of poisoning later reviewers with the first reviewer's scope", async () => {
    const cwd = tmp();
    const marker = join(cwd, "ran.count");
    const cmd = `printf x >> ${marker}; printf 'src/a.ts(1,1): error TS2322 bad\\nsrc/b.ts(2,2): error TS2345 nope\\n'`;
    const [migrations, code] = await Promise.all([
      runTypeCheck(cwd, cmd, ["migrations/001.sql"], logger),
      runTypeCheck(cwd, cmd, ["src/a.ts"], logger),
    ]);
    expect(readFileSync(marker, "utf8")).toBe("x");
    expect(migrations.report).toMatch(/no diagnostics on the changed files/i);
    expect(code.report).toContain("src/a.ts(1,1): error TS2322 bad");
    expect(code.report).not.toContain("src/b.ts");
  });

  it("surfaces downstream errors when the type-check command exits non-zero", async () => {
    const cwd = tmp();
    const cmd =
      "printf 'src/caller.ts(9,3): error TS2554 Expected 2 arguments, but got 1.\\n'; exit 2";
    const r = await runTypeCheck(cwd, cmd, ["src/changed.ts"], logger);
    expect(r.status).toBe("ran");
    expect(r.report).toContain("exited with code 2");
    expect(r.report).toContain("src/caller.ts(9,3): error TS2554");
    expect(r.report).not.toMatch(/no diagnostics on the changed files/i);
  });

  it("strips workflow secrets and OIDC tokens from child env while preserving GOMEMLIMIT and PATH", async () => {
    const cwd = tmp();
    const saved: Record<string, string | undefined> = {
      ACTIONS_ID_TOKEN_REQUEST_TOKEN:
        process.env["ACTIONS_ID_TOKEN_REQUEST_TOKEN"],
      ACTIONS_ID_TOKEN_REQUEST_URL: process.env["ACTIONS_ID_TOKEN_REQUEST_URL"],
      GITHUB_TOKEN: process.env["GITHUB_TOKEN"],
      GITHUB_ENV: process.env["GITHUB_ENV"],
      INFERENCE_NET_API_KEY: process.env["INFERENCE_NET_API_KEY"],
      GOMEMLIMIT: process.env["GOMEMLIMIT"],
    };
    process.env["ACTIONS_ID_TOKEN_REQUEST_TOKEN"] = "oidc-secret-token";
    process.env["ACTIONS_ID_TOKEN_REQUEST_URL"] = "https://oidc.invalid/token";
    process.env["GITHUB_TOKEN"] = "ghs_secret_github_token";
    process.env["GITHUB_ENV"] = "/tmp/github_env_secret";
    process.env["INFERENCE_NET_API_KEY"] = "inf_secret_api_key";
    process.env["GOMEMLIMIT"] = "4GiB";
    try {
      const cmd = `node -e 'console.log("src/a.ts: " + JSON.stringify({ oidcTok: process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN ?? "STRIPPED", oidcUrl: process.env.ACTIONS_ID_TOKEN_REQUEST_URL ?? "STRIPPED", ghTok: process.env.GITHUB_TOKEN ?? "STRIPPED", ghEnv: process.env.GITHUB_ENV ?? "STRIPPED", apiKey: process.env.INFERENCE_NET_API_KEY ?? "STRIPPED", gomem: process.env.GOMEMLIMIT ?? "MISSING", hasPath: Boolean(process.env.PATH) }))'`;
      const r = await runTypeCheck(cwd, cmd, ["src/a.ts"], logger);
      expect(r.status).toBe("ran");
      expect(r.report).toContain('"oidcTok":"STRIPPED"');
      expect(r.report).toContain('"oidcUrl":"STRIPPED"');
      expect(r.report).toContain('"ghTok":"STRIPPED"');
      expect(r.report).toContain('"ghEnv":"STRIPPED"');
      expect(r.report).toContain('"apiKey":"STRIPPED"');
      expect(r.report).toContain('"gomem":"4GiB"');
      expect(r.report).toContain('"hasPath":true');
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("isolates per-run caches across runs and never caches skipped results", async () => {
    const cwd = tmp();
    const marker = join(cwd, "runs.log");
    const cmd = `printf x >> ${marker}; printf 'src/a.ts(1,1): error TS2322 bad\\n'`;

    const run1 = createReviewRunCache();
    await runTypeCheck(cwd, cmd, ["src/a.ts"], logger, run1.typeChecks);
    await runTypeCheck(cwd, cmd, ["src/a.ts"], logger, run1.typeChecks);
    expect(readFileSync(marker, "utf8")).toBe("x");

    // A separate run with a fresh ReviewRunCache re-executes instead of reading stale results.
    const run2 = createReviewRunCache();
    await runTypeCheck(cwd, cmd, ["src/a.ts"], logger, run2.typeChecks);
    expect(readFileSync(marker, "utf8")).toBe("xx");

    // Skipped results (missing cwd) are never cached even within the same cache.
    const missingDir = join(cwd, "does-not-exist");
    const r1 = await runTypeCheck(
      missingDir,
      "echo hi",
      ["src/a.ts"],
      logger,
      run2.typeChecks,
    );
    expect(r1.status).toBe("skipped");
    expect(run2.typeChecks?.has(`${missingDir}\0echo hi`)).toBe(false);
  });

  it("terminates grandchild processes including SIGTERM-trapping children when verifyCommand times out", async () => {
    const cwd = tmp();
    const pidFile = join(cwd, "grandchild.pid");
    // Spawn a grandchild that ignores SIGTERM and detaches stdio so the parent
    // shell exits immediately on SIGTERM (firing close), verifying that the
    // unref'd SIGKILL escalation still kills the surviving process group.
    const cmd = `(trap '' TERM; exec sleep 30 >/dev/null 2>&1 </dev/null) & echo $! > ${JSON.stringify(pidFile)}; sleep 30`;
    const started = Date.now();
    const res = await runTypeCheck(
      cwd,
      cmd,
      ["src/a.ts"],
      logger,
      undefined,
      400,
    );
    const elapsedMs = Date.now() - started;

    expect(res.status).toBe("skipped");
    expect(elapsedMs).toBeLessThan(5_000);
    expect(existsSync(pidFile)).toBe(true);

    const grandchildPid = Number(readFileSync(pidFile, "utf8").trim());
    expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true);

    let alive = true;
    const deadline = Date.now() + 4_000;
    while (Date.now() < deadline) {
      try {
        process.kill(grandchildPid, 0);
      } catch {
        alive = false;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(alive).toBe(false);
  }, 10_000);

  it("cancelling one shared waiter lets sibling waiters finish on the same process", async () => {
    const cwd = tmp();
    const marker = join(cwd, "runs.log");
    const cmd = `printf x >> ${JSON.stringify(marker)}; sleep 0.25; printf 'src/a.ts(1,1): error TS2322 bad\\n'`;
    const cache = createReviewRunCache();

    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const p1 = runTypeCheck(
      cwd,
      cmd,
      ["src/a.ts"],
      logger,
      cache.typeChecks,
      5_000,
      ac1.signal,
    );
    const p2 = runTypeCheck(
      cwd,
      cmd,
      ["src/a.ts"],
      logger,
      cache.typeChecks,
      5_000,
      ac2.signal,
    );

    setTimeout(() => ac1.abort(), 40);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe("skipped");
    expect(r2.status).toBe("ran");
    expect(r2.report).toContain("src/a.ts(1,1): error TS2322 bad");
    // Only one underlying command ran.
    expect(readFileSync(marker, "utf8")).toBe("x");
  }, 10_000);

  it("terminates underlying verifyCommand (including SIGTERM-trapping grandchild) and evicts cache when final waiter cancels", async () => {
    if (process.platform === "win32") return;
    const cwd = tmp();
    const pidFile = join(cwd, "abort-grandchild.pid");
    const cmd = `(trap '' TERM; exec sleep 30 >/dev/null 2>&1 </dev/null) & echo $! > ${JSON.stringify(pidFile)}; sleep 30`;
    const cache = createReviewRunCache();

    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const p1 = runTypeCheck(
      cwd,
      cmd,
      ["src/a.ts"],
      logger,
      cache.typeChecks,
      30_000,
      ac1.signal,
    );
    const p2 = runTypeCheck(
      cwd,
      cmd,
      ["src/a.ts"],
      logger,
      cache.typeChecks,
      30_000,
      ac2.signal,
    );

    // Wait for the grandchild PID file to appear before aborting both waiters.
    const pidDeadline = Date.now() + 3_000;
    while (!existsSync(pidFile) && Date.now() < pidDeadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(existsSync(pidFile)).toBe(true);
    const grandchildPid = Number(readFileSync(pidFile, "utf8").trim());
    expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true);

    ac1.abort();
    ac2.abort();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe("skipped");
    expect(r2.status).toBe("skipped");
    // Cache entry was removed so subsequent runs are not poisoned.
    expect(cache.typeChecks?.has(`${cwd}\0${cmd}`)).toBe(false);

    // Confirm SIGKILL escalation killed the SIGTERM-trapping grandchild.
    let alive = true;
    const killDeadline = Date.now() + 5_000;
    while (Date.now() < killDeadline) {
      try {
        process.kill(grandchildPid, 0);
      } catch {
        alive = false;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(alive).toBe(false);
  }, 15_000);

  it("does not silently exit 0 in a standalone process when runTypeCheck times out as the sole active handle", () => {
    const cwd = tmp();
    const coreEntry = join(import.meta.dirname, "..", "src", "index.ts");
    const script = join(cwd, "repro-typecheck.ts");
    writeFileSync(
      script,
      [
        `import { runTypeCheck } from ${JSON.stringify(coreEntry)};`,
        `const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, child: () => logger };`,
        `async function main() {`,
        `  const r = await runTypeCheck(${JSON.stringify(cwd)}, "sleep 30", ["src/a.ts"], logger as never, undefined, 150);`,
        `  console.log("AFTER_TIMEOUT:" + r.status);`,
        `}`,
        `main();`,
      ].join("\n"),
      "utf8",
    );

    const res = spawnSync("bun", [script], {
      cwd,
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(res.error).toBeUndefined();
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("AFTER_TIMEOUT:skipped");
  }, 15_000);
});

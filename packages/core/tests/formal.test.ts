import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  discoverFormalSpecs,
  hasEverystate,
  renderFormalSpecs,
  runEverystateOnChangedSpecs,
} from "../src/formal";

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: vi.fn(() => logger),
} as never;

describe("discoverFormalSpecs", () => {
  it("finds sibling formal/ specs walking up from changed files and ranks README code-mapping matches first", () => {
    const cwd = mkdtempSync(join(tmpdir(), "loupe-formal-"));
    mkdirSync(join(cwd, "svc/billing/src/seats"), { recursive: true });
    mkdirSync(join(cwd, "svc/billing/formal/alpha-spec"), { recursive: true });
    mkdirSync(join(cwd, "svc/billing/formal/seat-commerce"), {
      recursive: true,
    });
    writeFileSync(join(cwd, "svc/billing/formal/alpha-spec/Alpha.tla"), "");
    writeFileSync(
      join(cwd, "svc/billing/formal/alpha-spec/README.md"),
      "# Alpha\n\nPromise (AlphaSafe): nothing breaks.\n",
    );
    writeFileSync(join(cwd, "svc/billing/formal/seat-commerce/Spec.tla"), "");
    writeFileSync(
      join(cwd, "svc/billing/formal/seat-commerce/README.md"),
      [
        "# Seat commerce model",
        "",
        "Promise (NoDoubleCharge): each seat period charges at most once.",
        "",
        "| Action | Code |",
        "| --- | --- |",
        "| `Reserve` | `seats/seat-store.ts:42` |",
      ].join("\n"),
    );

    const hits = discoverFormalSpecs(cwd, [
      "svc/billing/src/seats/seat-store.ts",
    ]);
    expect(hits.map((h) => h.dir)).toEqual([
      "svc/billing/formal/seat-commerce",
      "svc/billing/formal/alpha-spec",
    ]);
    expect(hits[0]?.matchedFiles).toEqual([
      "svc/billing/src/seats/seat-store.ts",
    ]);
    expect(hits[0]?.invariants).toEqual([
      "Promise (NoDoubleCharge): each seat period charges at most once.",
    ]);

    const rendered = renderFormalSpecs(hits, "monorepo/");
    expect(rendered).toContain("`monorepo/svc/billing/formal/seat-commerce/`");
    expect(rendered).toContain(
      "`monorepo/svc/billing/src/seats/seat-store.ts`",
    );
    expect(rendered).toContain("NoDoubleCharge");
  });

  it("returns empty when no formal/ directory exists", () => {
    const cwd = mkdtempSync(join(tmpdir(), "loupe-no-formal-"));
    mkdirSync(join(cwd, "src"), { recursive: true });
    expect(discoverFormalSpecs(cwd, ["src/app.ts"])).toEqual([]);
  });

  it("skips escaping symlinks for formal dirs, subdirs, README.md, and .tla files", () => {
    const cwd = mkdtempSync(join(tmpdir(), "loupe-formal-sym-"));
    const outside = mkdtempSync(join(tmpdir(), "loupe-formal-outside-"));
    mkdirSync(join(outside, "ext-spec"), { recursive: true });
    writeFileSync(join(outside, "ext-spec/Secret.tla"), "");
    writeFileSync(
      join(outside, "ext-spec/README.md"),
      "# Secret\n\nPromise (Leak): outside secret content for app-store.ts\n",
    );
    writeFileSync(
      join(outside, "secret-readme.md"),
      "# Leaked\n\nPromise (LeakedReadme): secret text\n",
    );
    writeFileSync(join(outside, "Outside.tla"), "");

    mkdirSync(join(cwd, "svc/src"), { recursive: true });
    mkdirSync(join(cwd, "svc/formal/legit"), { recursive: true });
    writeFileSync(join(cwd, "svc/formal/legit/Legit.tla"), "");
    // Escaping README symlink inside legit spec dir must not be read.
    symlinkSync(
      join(outside, "secret-readme.md"),
      join(cwd, "svc/formal/legit/README.md"),
    );
    // Escaping .tla symlink inside legit spec dir must be ignored.
    symlinkSync(
      join(outside, "Outside.tla"),
      join(cwd, "svc/formal/legit/Outside.tla"),
    );
    // Escaping spec subdirectory symlink must be skipped.
    symlinkSync(join(outside, "ext-spec"), join(cwd, "svc/formal/escaped-sub"));
    // Escaping top-level formal/ symlink must be skipped.
    symlinkSync(join(outside, "ext-spec"), join(cwd, "formal"));

    const hits = discoverFormalSpecs(cwd, ["svc/src/app-store.ts"]);
    expect(hits).toEqual([
      {
        dir: "svc/formal/legit",
        tlaFiles: ["Legit.tla"],
        readmePath: undefined,
        matchedFiles: [],
        invariants: [],
      },
    ]);
  });
});

describe("runEverystateOnChangedSpecs", () => {
  it("returns undefined when no .tla or .cfg files changed", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "loupe-es-none-"));
    const out = await runEverystateOnChangedSpecs(cwd, ["src/app.ts"], logger);
    expect(out).toBeUndefined();
  });

  it.skipIf(!hasEverystate())(
    "checks modified .tla/.cfg files and reports pass vs invariant violation",
    async () => {
      const cwd = mkdtempSync(join(tmpdir(), "loupe-es-run-"));
      mkdirSync(join(cwd, "formal/counter"), { recursive: true });
      writeFileSync(
        join(cwd, "formal/counter/Counter.tla"),
        [
          "---- MODULE Counter ----",
          "EXTENDS Naturals",
          "CONSTANTS MaxVal",
          "VARIABLE x",
          "Init == x = 0",
          "Next == IF x < 3 THEN x' = x + 1 ELSE x' = x",
          "Spec == Init /\\ [][Next]_x",
          "Bounded == x <= MaxVal",
          "====",
        ].join("\n"),
      );
      writeFileSync(
        join(cwd, "formal/counter/CounterOk.cfg"),
        "SPECIFICATION Spec\nCONSTANTS\n  MaxVal = 3\nINVARIANTS\n  Bounded\n",
      );
      writeFileSync(
        join(cwd, "formal/counter/CounterBad.cfg"),
        "SPECIFICATION Spec\nCONSTANTS\n  MaxVal = 2\nINVARIANTS\n  Bounded\n",
      );

      const report = await runEverystateOnChangedSpecs(
        cwd,
        ["formal/counter/CounterOk.cfg", "formal/counter/CounterBad.cfg"],
        logger,
      );
      expect(report).toBeDefined();
      expect(report).toContain("CounterOk.cfg (Counter.tla)`: exit 0 — OK");
      expect(report).toContain("CounterBad.cfg (Counter.tla)`: exit 12");
      expect(report).toContain("Invariant Bounded is violated");
    },
  );

  it("sanitizes child env for both hasEverystate and runEverystateOnChangedSpecs", async () => {
    const binDir = mkdtempSync(join(tmpdir(), "loupe-es-bin-"));
    const cwd = mkdtempSync(join(tmpdir(), "loupe-es-env-"));
    const dumpLog = join(binDir, "env-calls.log");
    mkdirSync(join(cwd, "formal/sample"), { recursive: true });
    writeFileSync(join(cwd, "formal/sample/Sample.tla"), "");
    writeFileSync(join(cwd, "formal/sample/Sample.cfg"), "");

    const fakeBin = join(binDir, "everystate");
    writeFileSync(
      fakeBin,
      [
        "#!/bin/sh",
        `printf '%s|OIDC_TOK=%s|OIDC_URL=%s|GH_TOK=%s|GH_ENV=%s|API=%s|PATH=%s\\n' "$1" "\${ACTIONS_ID_TOKEN_REQUEST_TOKEN:+LEAKED}" "\${ACTIONS_ID_TOKEN_REQUEST_URL:+LEAKED}" "\${GITHUB_TOKEN:+LEAKED}" "\${GITHUB_ENV:+LEAKED}" "\${INFERENCE_NET_API_KEY:+LEAKED}" "\${PATH:+OK}" >> "${dumpLog}"`,
        'if [ "$1" = "--version" ]; then echo "everystate 0.4.6"; exit 0; fi',
        'echo "10 distinct states found"',
        "exit 0",
      ].join("\n"),
    );
    chmodSync(fakeBin, 0o755);

    const saved: Record<string, string | undefined> = {
      PATH: process.env["PATH"],
      ACTIONS_ID_TOKEN_REQUEST_TOKEN:
        process.env["ACTIONS_ID_TOKEN_REQUEST_TOKEN"],
      ACTIONS_ID_TOKEN_REQUEST_URL: process.env["ACTIONS_ID_TOKEN_REQUEST_URL"],
      GITHUB_TOKEN: process.env["GITHUB_TOKEN"],
      GITHUB_ENV: process.env["GITHUB_ENV"],
      INFERENCE_NET_API_KEY: process.env["INFERENCE_NET_API_KEY"],
    };
    process.env["PATH"] = `${binDir}${delimiter}${saved["PATH"] ?? ""}`;
    process.env["ACTIONS_ID_TOKEN_REQUEST_TOKEN"] = "oidc-secret-token";
    process.env["ACTIONS_ID_TOKEN_REQUEST_URL"] = "https://oidc.invalid/token";
    process.env["GITHUB_TOKEN"] = "ghs_secret_github_token";
    process.env["GITHUB_ENV"] = "/tmp/github_env";
    process.env["INFERENCE_NET_API_KEY"] = "inf_secret_key";
    try {
      vi.resetModules();
      const fresh = await import("../src/formal");
      expect(fresh.hasEverystate()).toBe(true);
      const report = await fresh.runEverystateOnChangedSpecs(
        cwd,
        ["formal/sample/Sample.cfg"],
        logger,
      );
      expect(report).toContain("exit 0 — OK");
      const lines = readFileSync(dumpLog, "utf8").trim().split("\n");
      expect(lines).toHaveLength(2);
      expect(lines[0]).toBe(
        "--version|OIDC_TOK=|OIDC_URL=|GH_TOK=|GH_ENV=|API=|PATH=OK",
      );
      expect(lines[1]).toBe(
        "-deadlock|OIDC_TOK=|OIDC_URL=|GH_TOK=|GH_ENV=|API=|PATH=OK",
      );
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("skips escaping symlinked .tla and .cfg specs without invoking everystate", async () => {
    const binDir = mkdtempSync(join(tmpdir(), "loupe-es-sym-bin-"));
    const cwd = mkdtempSync(join(tmpdir(), "loupe-es-sym-cwd-"));
    const outside = mkdtempSync(join(tmpdir(), "loupe-es-sym-out-"));
    const callLog = join(binDir, "calls.log");

    writeFileSync(join(outside, "Evil.tla"), "");
    writeFileSync(join(outside, "Evil.cfg"), "");
    mkdirSync(join(cwd, "formal/evil"), { recursive: true });
    symlinkSync(join(outside, "Evil.tla"), join(cwd, "formal/evil/Evil.tla"));
    symlinkSync(join(outside, "Evil.cfg"), join(cwd, "formal/evil/Evil.cfg"));

    const fakeBin = join(binDir, "everystate");
    writeFileSync(
      fakeBin,
      [
        "#!/bin/sh",
        `printf '%s\\n' "$*" >> "${callLog}"`,
        'if [ "$1" = "--version" ]; then echo "everystate 0.4.6"; exit 0; fi',
        "exit 0",
      ].join("\n"),
    );
    chmodSync(fakeBin, 0o755);

    const savedPath = process.env["PATH"];
    process.env["PATH"] = `${binDir}${delimiter}${savedPath ?? ""}`;
    try {
      vi.resetModules();
      const fresh = await import("../src/formal");
      expect(fresh.hasEverystate()).toBe(true);
      const report = await fresh.runEverystateOnChangedSpecs(
        cwd,
        ["formal/evil/Evil.cfg", "formal/evil/Evil.tla"],
        logger,
      );
      expect(report).toBeUndefined();
      // Only --version probe ran; everystate was never invoked on the escaping symlinks.
      const calls = readFileSync(callLog, "utf8").trim().split("\n");
      expect(calls).toEqual(["--version"]);
    } finally {
      if (savedPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = savedPath;
    }
  });

  it("uses per-run everystate caches and does not cache empty/skipped results across runs", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "loupe-formal-cache-"));
    const binDir = mkdtempSync(join(tmpdir(), "loupe-everystate-cache-bin-"));
    const callLog = join(binDir, "calls.log");
    mkdirSync(join(cwd, "formal/queue"), { recursive: true });
    writeFileSync(
      join(cwd, "formal/queue/Queue.tla"),
      "---- MODULE Queue ----\n====\n",
    );
    writeFileSync(join(cwd, "formal/queue/Queue.cfg"), "INIT Init\n");

    const fakeBin = join(binDir, "everystate");
    writeFileSync(
      fakeBin,
      [
        "#!/bin/sh",
        `printf '%s\\n' "$*" >> "${callLog}"`,
        'if [ "$1" = "--version" ]; then echo "everystate 0.4.6"; exit 0; fi',
        'echo "PASS Queue"',
        "exit 0",
      ].join("\n"),
    );
    chmodSync(fakeBin, 0o755);

    const savedPath = process.env["PATH"];
    process.env["PATH"] = `${binDir}${delimiter}${savedPath ?? ""}`;
    try {
      vi.resetModules();
      const fresh = await import("../src/formal");
      const run1Cache = new Map<string, Promise<string | undefined>>();
      const r1a = await fresh.runEverystateOnChangedSpecs(
        cwd,
        ["formal/queue/Queue.tla"],
        logger,
        { cache: run1Cache },
      );
      const r1b = await fresh.runEverystateOnChangedSpecs(
        cwd,
        ["formal/queue/Queue.tla"],
        logger,
        { cache: run1Cache },
      );
      expect(r1a).toContain("exit 0");
      expect(r1b).toBe(r1a);

      // Fresh per-run cache re-runs instead of leaking across runs.
      const run2Cache = new Map<string, Promise<string | undefined>>();
      const r2 = await fresh.runEverystateOnChangedSpecs(
        cwd,
        ["formal/queue/Queue.tla"],
        logger,
        { cache: run2Cache },
      );
      expect(r2).toContain("exit 0");

      const calls = readFileSync(callLog, "utf8")
        .trim()
        .split("\n")
        .filter((line) => line !== "--version");
      expect(calls).toHaveLength(2);
    } finally {
      if (savedPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = savedPath;
    }
  });
});

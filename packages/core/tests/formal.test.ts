import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
});

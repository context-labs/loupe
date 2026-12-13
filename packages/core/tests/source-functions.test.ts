import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  createEnclosingSymbolResolver,
  transitiveCallSites,
} from "../src/callsites";

describe("enclosing symbols and transitive callers", () => {
  it("follows a private Elixir macro through a public macro to its consumer", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "loupe-macros-"));
    const path = "macros.ex";
    writeFileSync(
      join(cwd, path),
      [
        "defmodule Macros do",
        "  defmacrop inner() do",
        "    changed()",
        "  end",
        "  defmacro outer() do",
        "    inner()",
        "  end",
        "end",
      ].join("\n"),
    );
    writeFileSync(join(cwd, "use.ex"), "require Macros\nMacros.outer()");
    const symbol = createEnclosingSymbolResolver(cwd, [
      { path, patch: undefined },
    ]);
    expect(symbol(path, 3)).toBe("Macros.inner:2");
    expect(symbol(path, 6)).toBe("Macros.outer:5");
    const groups = await transitiveCallSites(
      cwd,
      [{ name: "changed", file: "source.ex" }],
      new Set(),
    );
    expect(
      groups.map(({ name, sites }) => [
        name,
        sites.map((s) => [s.path, s.line]),
      ]),
    ).toEqual([
      ["changed", [[path, 3]]],
      ["inner", [[path, 6]]],
      ["outer", [["use.ex", 2]]],
    ]);
  });

  it.each([
    "fn init_array<T, const N: usize>() -> [usize; { N }]",
    "fn init_array<T: Bar<{ 1 + 1 }>>()",
    "fn init_array<const N: usize = { 1 << 2 }>()",
    "fn init_array<const N: usize = 1 << 2>()",
    "fn init_array<T: Fn() -> Bar<{ 1 + 1 }>>()\nwhere T: Baz<{ 2 > 1 }>",
    "fn init_array() -> [usize; 1 << 2]",
  ])("follows Rust callers through %s", async (signature) => {
    const cwd = mkdtempSync(join(tmpdir(), "loupe-const-"));
    const path = "wrapper.rs";
    writeFileSync(join(cwd, path), `${signature} {\n    changed()\n}\n`);
    writeFileSync(join(cwd, "use.rs"), "fn consume() { init_array(); }");
    const symbol = createEnclosingSymbolResolver(cwd, [
      { path, patch: undefined },
    ]);
    expect(symbol(path, signature.split("\n").length + 1)).toBe("init_array:1");
    const groups = await transitiveCallSites(
      cwd,
      [{ name: "changed", file: "source.rs" }],
      new Set(),
    );
    expect(groups[1]).toMatchObject({
      name: "init_array",
      via: { file: path, uses: "changed" },
      sites: [{ path: "use.rs", line: 1 }],
    });
  });
});

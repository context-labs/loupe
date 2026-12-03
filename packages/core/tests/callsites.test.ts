import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  changedExports,
  findCallSites,
  importsSymbol,
  packageRoot,
  renderCallSites,
  transitiveCallSites,
} from "../src/callsites";

describe("changedExports", () => {
  it("collects rewritten declarations, hunk-header and context declarations; skips types", () => {
    const names = changedExports([
      {
        path: "lib/auth.ts",
        patch: [
          "@@ -1,3 +1,3 @@",
          "-export function selectPrimaryProject(p: P[]): P {",
          "+export async function selectPrimaryProject(p: P[]): Promise<P> {",
          "+export type Organization = { id: string };",
          "@@ -115,7 +115,7 @@ export async function signInWithDevice(): Promise<R> {",
          " export async function loadAndPersistPrimaryProject(): Promise<P> {",
          "-  const project = selectPrimaryProject(projects);",
          "+  const project = await selectPrimaryProject(projects);",
        ].join("\n"),
      },
      { path: "img.png", patch: undefined },
    ]);
    expect(names).toEqual([
      { name: "selectPrimaryProject", file: "lib/auth.ts" },
      { name: "signInWithDevice", file: "lib/auth.ts" },
      { name: "loadAndPersistPrimaryProject", file: "lib/auth.ts" },
    ]);
  });
});

function repo(): string {
  const cwd = mkdtempSync(join(tmpdir(), "loupe-callsites-"));
  // apps/fast: the package under review. apps/other: same names, unrelated.
  for (const d of [
    "apps/fast/lib",
    "apps/fast/commands",
    "apps/other/src",
    "apps/fast/node_modules/x",
    "apps/fast/tests",
  ]) {
    mkdirSync(join(cwd, d), { recursive: true });
  }
  writeFileSync(join(cwd, "apps/fast/package.json"), "{}");
  writeFileSync(join(cwd, "apps/other/package.json"), "{}");
  writeFileSync(
    join(cwd, "apps/fast/lib/auth.ts"),
    "export async function selectProject() {}\n",
  );
  writeFileSync(
    join(cwd, "apps/fast/commands/auth.ts"),
    [
      'import { selectProject } from "../lib/auth";',
      "// selectProject is called below",
      'console.log("selectProject done");',
      "export async function login() {",
      "  await selectProject();",
      "}",
    ].join("\n"),
  );
  writeFileSync(
    join(cwd, "apps/fast/commands/harness.ts"),
    'import { login } from "./auth";\nawait withProgress("Connecting", () => login());\n',
  );
  writeFileSync(
    join(cwd, "apps/other/src/x.ts"),
    "export function selectProject() {}\nselectProject();\n",
  );
  writeFileSync(
    join(cwd, "apps/fast/node_modules/x/i.ts"),
    "selectProject();\n",
  );
  return cwd;
}

describe("findCallSites", () => {
  it("finds identifier references in the package only, skipping strings, comments, tests, vendored dirs", () => {
    const cwd = repo();
    expect(packageRoot(cwd, "apps/fast/lib/auth.ts")).toBe("apps/fast");
    const sites = findCallSites(
      cwd,
      ["selectProject"],
      new Set(["apps/fast/lib/auth.ts"]),
      "apps/fast",
    );
    expect(
      sites.get("selectProject")!.map((s) => `${s.path}:${s.line}`),
    ).toEqual(["apps/fast/commands/auth.ts:1", "apps/fast/commands/auth.ts:5"]);
  });

  it("returns nothing for no names", () => {
    expect(findCallSites("/", [], new Set()).size).toBe(0);
  });
});

describe("transitiveCallSites", () => {
  it("follows callers through enclosing functions, exported or not, with preceding context", () => {
    const cwd = repo();
    // Add a private helper in harness.ts that a spinner wraps: the 3-hop chain
    // selectProject <- login <- ensureSession <- withProgress(() => ensureSession()).
    writeFileSync(
      join(cwd, "apps/fast/commands/harness.ts"),
      [
        'import { login } from "./auth";',
        "async function ensureSession() {",
        "  await login();",
        "}",
        "const session = await withProgress(",
        '  "Checking your session",',
        "  () => ensureSession(),",
        ");",
      ].join("\n"),
    );
    const groups = transitiveCallSites(
      cwd,
      [{ name: "selectProject", file: "apps/fast/lib/auth.ts" }],
      new Set(["apps/fast/lib/auth.ts"]),
    );
    expect(groups.map((g) => g.name)).toEqual([
      "selectProject",
      "login",
      "ensureSession",
    ]);
    expect(groups[2]!.via).toEqual({
      file: "apps/fast/commands/harness.ts",
      uses: "login",
    });
    const spinner = groups[2]!.sites[0]!;
    expect(spinner.line).toBe(7);
    expect(spinner.context).toEqual([
      "await login();",
      "}",
      "const session = await withProgress(",
      '"Checking your session",',
    ]);
    const rendered = renderCallSites(groups, "svc/");
    expect(rendered).toContain(
      "`ensureSession` (svc/apps/fast/commands/harness.ts) calls `login`",
    );
    expect(rendered).toContain("      | const session = await withProgress(");
    expect(rendered).toContain(
      "- svc/apps/fast/commands/harness.ts:7  () => ensureSession(),",
    );
    expect(rendered).not.toContain("apps/other");
    expect(
      groups.flatMap((g) => g.sites).some((s) => /^import\b/.test(s.text)),
    ).toBe(false);
  });
});

describe("transitiveCallSites cross-package", () => {
  it("finds a sibling package that imports the changed export, but not an unrelated same-named function", () => {
    const cwd = mkdtempSync(join(tmpdir(), "loupe-xpkg-"));
    for (const d of ["pkg/core/src", "pkg/consumer/src", "pkg/other/src"]) {
      mkdirSync(join(cwd, d), { recursive: true });
    }
    writeFileSync(join(cwd, "pkg/core/package.json"), '{"name":"@acme/core"}');
    writeFileSync(
      join(cwd, "pkg/consumer/package.json"),
      '{"name":"@acme/consumer"}',
    );
    writeFileSync(
      join(cwd, "pkg/other/package.json"),
      '{"name":"@acme/other"}',
    );
    writeFileSync(
      join(cwd, "pkg/core/src/plan.ts"),
      "export function applyPlan() {}\n",
    );
    // Real consumer: different package, imports the symbol.
    writeFileSync(
      join(cwd, "pkg/consumer/src/use.ts"),
      [
        'import { applyPlan } from "@acme/core";',
        "export function checkout() {",
        "  applyPlan();",
        "}",
      ].join("\n"),
    );
    // Decoy: different package, same-named local function, no import of ours.
    writeFileSync(
      join(cwd, "pkg/other/src/x.ts"),
      "export function applyPlan() {}\napplyPlan();\n",
    );

    const groups = transitiveCallSites(
      cwd,
      [{ name: "applyPlan", file: "pkg/core/src/plan.ts" }],
      new Set(["pkg/core/src/plan.ts"]),
    );
    const sitePaths = groups.flatMap((g) => g.sites.map((s) => s.path));
    expect(sitePaths).toContain("pkg/consumer/src/use.ts");
    expect(sitePaths.some((p) => p.startsWith("pkg/other/"))).toBe(false);
  });

  it("finds cross-package callers that use multi-line import blocks and omits the import lines themselves", () => {
    const cwd = mkdtempSync(join(tmpdir(), "loupe-xpkg-multiline-"));
    for (const d of ["pkg/core/src", "pkg/consumer/src"]) {
      mkdirSync(join(cwd, d), { recursive: true });
    }
    writeFileSync(join(cwd, "pkg/core/package.json"), '{"name":"@acme/core"}');
    writeFileSync(
      join(cwd, "pkg/consumer/package.json"),
      '{"name":"@acme/consumer"}',
    );
    writeFileSync(
      join(cwd, "pkg/core/src/plan.ts"),
      "export function computeQuote() {}\n",
    );
    writeFileSync(
      join(cwd, "pkg/consumer/src/use.ts"),
      [
        "import {",
        "  otherHelper,",
        "  computeQuote,",
        '} from "@acme/core";',
        "export function run() {",
        "  return computeQuote();",
        "}",
      ].join("\n"),
    );

    const groups = transitiveCallSites(
      cwd,
      [{ name: "computeQuote", file: "pkg/core/src/plan.ts" }],
      new Set(["pkg/core/src/plan.ts"]),
    );
    const sites = groups.flatMap((g) => g.sites);
    expect(sites.map((s) => `${s.path}:${s.line}`)).toEqual([
      "pkg/consumer/src/use.ts:6",
    ]);
  });
});

describe("multi-language exports", () => {
  it("extracts re-exports, Rust pub fn, Go exported func, and Elixir ? functions", () => {
    const names = changedExports([
      {
        path: "src/index.ts",
        patch: [
          "@@ -1,2 +1,3 @@",
          "+export { alpha, beta as gamma, type Ignored } from './impl';",
        ].join("\n"),
      },
      {
        path: "crates/a/src/lib.rs",
        patch: ["@@ -1,1 +1,2 @@", "+pub async fn fetch_state() {}"].join("\n"),
      },
      {
        path: "pkg/srv/handler.go",
        patch: ["@@ -1,1 +1,2 @@", "+func (s *Srv) HandleReq() {}"].join("\n"),
      },
      {
        path: "lib/check.ex",
        patch: ["@@ -1,1 +1,2 @@", "+  def valid?(x), do: x > 0"].join("\n"),
      },
    ]);
    expect(names).toEqual([
      { name: "alpha", file: "src/index.ts" },
      { name: "gamma", file: "src/index.ts" },
      { name: "fetch_state", file: "crates/a/src/lib.rs" },
      { name: "HandleReq", file: "pkg/srv/handler.go" },
      { name: "valid?", file: "lib/check.ex" },
    ]);
  });
});

describe("elixir", () => {
  it("treats def/defmacro as changed exports and mix.exs as the package root", () => {
    const names = changedExports([
      {
        path: "engine/lib/router.ex",
        patch: [
          "@@ -1,3 +1,3 @@ defmodule Engine.Router do",
          "-  def resolve(deployment), do: :ok",
          "+  def resolve(deployment, timeout), do: :ok",
          "+  defp helper(x), do: x",
        ].join("\n"),
      },
    ]);
    expect(names).toEqual([{ name: "resolve", file: "engine/lib/router.ex" }]);

    const cwd = mkdtempSync(join(tmpdir(), "loupe-ex-"));
    mkdirSync(join(cwd, "engine/lib"), { recursive: true });
    writeFileSync(join(cwd, "engine/mix.exs"), "");
    writeFileSync(
      join(cwd, "engine/lib/router.ex"),
      "def resolve(d, t), do: :ok\n",
    );
    writeFileSync(
      join(cwd, "engine/lib/handler.ex"),
      "def call(conn) do\n  Router.resolve(conn.deployment)\nend\n",
    );
    expect(packageRoot(cwd, "engine/lib/router.ex")).toBe("engine");
    const sites = findCallSites(
      cwd,
      ["resolve"],
      new Set(["engine/lib/router.ex"]),
      "engine",
    );
    expect(sites.get("resolve")!.map((s) => `${s.path}:${s.line}`)).toEqual([
      "engine/lib/handler.ex:2",
    ]);
  });

  it("finds call sites for Elixir ?/! functions even after single-line `import Foo`", () => {
    const cwd = mkdtempSync(join(tmpdir(), "loupe-ex-bang-"));
    mkdirSync(join(cwd, "engine/lib"), { recursive: true });
    writeFileSync(join(cwd, "engine/mix.exs"), "");
    writeFileSync(
      join(cwd, "engine/lib/check.ex"),
      "def valid?(x), do: x > 0\ndef save!(x), do: x\n",
    );
    writeFileSync(
      join(cwd, "engine/lib/caller.ex"),
      [
        "defmodule Caller do",
        "  import Ecto.Query",
        "  def run(x) do",
        "    if Check.valid?(x), do: Check.save!(x)",
        "  end",
        "end",
      ].join("\n"),
    );

    const groups = transitiveCallSites(
      cwd,
      [
        { name: "valid?", file: "engine/lib/check.ex" },
        { name: "save!", file: "engine/lib/check.ex" },
      ],
      new Set(["engine/lib/check.ex"]),
    );
    expect(groups.map((g) => g.name)).toEqual(["valid?", "save!"]);
    expect(groups[0]?.sites.map((s) => `${s.path}:${s.line}`)).toEqual([
      "engine/lib/caller.ex:4",
    ]);
    expect(groups[1]?.sites.map((s) => `${s.path}:${s.line}`)).toEqual([
      "engine/lib/caller.ex:4",
    ]);
  });
});

describe("multi-line export blocks without from or semicolon", () => {
  it("closes the block at `}` so subsequent call sites are still found and not treated as imports", () => {
    const cwd = mkdtempSync(join(tmpdir(), "loupe-export-block-"));
    mkdirSync(join(cwd, "pkg/src"), { recursive: true });
    writeFileSync(join(cwd, "pkg/package.json"), '{"name":"@acme/pkg"}');
    writeFileSync(
      join(cwd, "pkg/src/a.ts"),
      "export function targetFn() { return 1 }\n",
    );
    writeFileSync(
      join(cwd, "pkg/src/b.ts"),
      [
        "const local = 1",
        "export {",
        "  local,",
        "}",
        "function run() {",
        "  return targetFn()",
        "}",
      ].join("\n"),
    );

    const bLines = [
      "const local = 1",
      "export {",
      "  local,",
      "}",
      "function run() {",
      "  return targetFn()",
      "}",
    ];
    expect(importsSymbol(bLines, "targetFn")).toBe(false);

    const groups = transitiveCallSites(
      cwd,
      [{ name: "targetFn", file: "pkg/src/a.ts" }],
      new Set(["pkg/src/a.ts"]),
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]?.sites.map((s) => `${s.path}:${s.line}`)).toEqual([
      "pkg/src/b.ts:6",
    ]);
  });
});

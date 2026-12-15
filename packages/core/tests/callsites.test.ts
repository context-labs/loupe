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
  changedExports,
  createCallSitesCache,
  createEnclosingSymbolResolver,
  extractTsJsExports,
  findCallSites,
  importsSymbol,
  packageRoot,
  renderCallSites,
  runSearchAsync,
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

  it("finds exported arrows and public methods from edited HEAD lines", () => {
    const workdir = mkdtempSync(join(tmpdir(), "loupe-callsites-ast-"));
    const lines = [
      "export const select = () => {",
      "  const first = 1;",
      "  const second = 2;",
      "  const third = 3;",
      "  return first + second + third;",
      "};",
      "export class Service {",
      "  public lookup() {",
      "    const first = 1;",
      "    const second = 2;",
      "    const third = 3;",
      "    return first + second + third;",
      "  }",
      "  private hidden() {",
      "    return 4;",
      "  }",
      "  untouched() {",
      "    return 5;",
      "  }",
      "}",
    ];
    writeFileSync(join(workdir, "service.ts"), lines.join("\n"));
    const files = [
      {
        path: "service.ts",
        patch: [
          "@@ -5 +5 @@",
          "-  return first + second;",
          "+" + lines[4],
          "@@ -12 +12 @@ class Service",
          "-    return first + second;",
          "+" + lines[11],
          "@@ -15,4 +15,4 @@ class Service",
          "-    return 0;",
          "+" + lines[14],
          ...lines.slice(15, 18).map((line) => " " + line),
          "@@ -21 +20,0 @@",
          "-export function removed() {}",
        ].join("\n"),
      },
    ];
    const cache = createCallSitesCache();
    expect(changedExports(files, cache)).toEqual([
      { name: "removed", file: "service.ts" },
    ]);
    const exports = changedExports(files, cache, { workdir });
    expect(exports.map((entry) => entry.name).sort()).toEqual([
      "Service",
      "Service.lookup",
      "removed",
      "select",
    ]);
    expect(cache.parsedFiles.size).toBe(1);
  });

  it.each([
    {
      kind: "deletion-only",
      source:
        "export function selectValue() {\n  const value = 1;\n  return value;\n}",
      patch:
        "@@ -2,3 +2,2 @@\n   const value = 1;\n-  trace(value);\n   return value;",
    },
    {
      kind: "blank context",
      source: "\nconst selectValue = () => 1;\nexport { selectValue };",
      patch:
        "@@ -1,2 +1,2 @@\n\n-const selectValue = () => 0;\n+const selectValue = () => 1;",
    },
  ])("identifies the changed export in a $kind hunk", ({ source, patch }) => {
    const workdir = mkdtempSync(join(tmpdir(), "loupe-callsites-hunk-"));
    writeFileSync(join(workdir, "source.ts"), source);
    expect(
      changedExports([{ path: "source.ts", patch }], undefined, { workdir }),
    ).toEqual([{ name: "selectValue", file: "source.ts" }]);
  });

  it.each([
    {
      kind: "trailing expression deletion",
      source: [
        "export const calc = () =>",
        "  step1()",
        "export function unrelated() { return 1; }",
      ],
      patch: [
        "@@ -2,3 +2,2 @@",
        "   step1()",
        "-  + step2()",
        " export function unrelated() { return 1; }",
      ],
      expected: "calc",
    },
    {
      kind: "standalone function deletion",
      source: ["export function foo() {}", "export function bar() {}"],
      patch: [
        "@@ -1,3 +1,2 @@",
        " export function foo() {}",
        "-export function removed() {}",
        " export function bar() {}",
      ],
      expected: "removed",
    },
    {
      kind: "interior block deletion",
      source: ["export function calc() {", "}"],
      patch: ["@@ -2 +1,0 @@", "-  step2();"],
      expected: "calc",
    },
  ])("attributes a $kind to its declaration", ({ source, patch, expected }) => {
    const workdir = mkdtempSync(join(tmpdir(), "loupe-callsites-deletion-"));
    const path = "source.ts";
    writeFileSync(join(workdir, path), source.join("\n") + "\n");
    expect(
      changedExports([{ path, patch: patch.join("\n") }], undefined, {
        workdir,
      }),
    ).toEqual([{ name: expected, file: path }]);
  });

  it("does not read ASTs through symlinks outside the checkout", () => {
    const workdir = mkdtempSync(join(tmpdir(), "loupe-callsites-jail-"));
    const outside = mkdtempSync(join(tmpdir(), "loupe-callsites-outside-"));
    writeFileSync(
      join(outside, "source.ts"),
      "export const outside = () => {\n  return 1;\n};",
    );
    symlinkSync(outside, join(workdir, "external"));
    const files = [
      {
        path: "external/source.ts",
        patch: "@@ -2 +2 @@\n-  return 0;\n+  return 1;",
      },
    ];
    expect(changedExports(files, undefined, { workdir })).toEqual([]);
  });

  it("finds aliased JavaScript exports and skips files above the checkout read limit", () => {
    const workdir = mkdtempSync(
      join(tmpdir(), "loupe-callsites-source-limit-"),
    );
    const source =
      "const local = function () {\n  return 1;\n};\nexport { local as publicName };\n";
    writeFileSync(join(workdir, "normal.js"), source);
    writeFileSync(
      join(workdir, "large.js"),
      source + "// " + "x".repeat(2 * 1024 * 1024),
    );
    const patch = "@@ -2 +2 @@\n-  return 0;\n+  return 1;";
    const cache = createCallSitesCache();
    expect(
      changedExports(
        [
          { path: "normal.js", patch },
          { path: "large.js", patch },
        ],
        cache,
        { workdir },
      ),
    ).toEqual([{ name: "publicName", file: "normal.js" }]);
    expect(cache.parsedFiles.size).toBe(1);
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
  it("avoids parsing substring-only hits without hiding escaped or later exact references", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "loupe-callsite-filter-"));
    const cache = createCallSitesCache();
    const unrelated = join(cwd, "unrelated.ts");
    const backslash = join(cwd, "backslash.ts");
    writeFileSync(unrelated, "rebuild(); buildPlan();");
    writeFileSync(
      backslash,
      'const msg = "line1\\nline2\\\\path"; rebuild(); buildPlan();',
    );
    writeFileSync(join(cwd, "escaped.ts"), "rebuild(); b\\u0075ild();");
    writeFileSync(join(cwd, "member.ts"), "client?.build();");
    const hits = await findCallSites(
      cwd,
      ["build", "Client.build"],
      new Set(),
      "",
      12,
      cache,
    );
    expect(hits.get("build")?.map((s) => s.path)).toEqual([
      "escaped.ts",
      "member.ts",
    ]);
    expect(hits.get("Client.build")?.map((s) => s.path)).toEqual(["member.ts"]);
    expect(cache.parsedFiles.has(unrelated)).toBe(false);
    expect(cache.parsedFiles.has(backslash)).toBe(false);
    const later = await findCallSites(
      cwd,
      ["rebuild"],
      new Set(),
      "",
      12,
      cache,
    );
    expect(later.get("rebuild")?.map((s) => s.path)).toEqual([
      "backslash.ts",
      "escaped.ts",
      "unrelated.ts",
    ]);
  });

  it("finds identifier references in the package only, skipping strings, comments, tests, vendored dirs", async () => {
    const cwd = repo();
    expect(packageRoot(cwd, "apps/fast/lib/auth.ts")).toBe("apps/fast");
    const sites = await findCallSites(
      cwd,
      ["selectProject"],
      new Set(["apps/fast/lib/auth.ts"]),
      "apps/fast",
    );
    expect(
      sites.get("selectProject")!.map((s) => `${s.path}:${s.line}`),
    ).toEqual(["apps/fast/commands/auth.ts:1", "apps/fast/commands/auth.ts:5"]);
  });

  it("returns nothing for no names", async () => {
    expect((await findCallSites("/", [], new Set())).size).toBe(0);
  });
});

describe("transitiveCallSites", () => {
  it("skips generic changed methods while retaining the same-named standalone export", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "loupe-generic-member-"));
    mkdirSync(join(cwd, "ui"));
    mkdirSync(join(cwd, "api"));
    writeFileSync(join(cwd, "ui/package.json"), "{}");
    writeFileSync(join(cwd, "api/package.json"), "{}");
    writeFileSync(
      join(cwd, "ui/widget.ts"),
      "export class Widget {\n  render() { return 1; }\n}",
    );
    writeFileSync(join(cwd, "ui/other.ts"), "other.render();\n".repeat(15));
    writeFileSync(
      join(cwd, "api/renderer.ts"),
      "export function render() { return 1; }",
    );
    writeFileSync(
      join(cwd, "api/use.ts"),
      'import { render } from "./renderer";\nrender();',
    );
    const changed = changedExports(
      [
        {
          path: "ui/widget.ts",
          patch:
            "@@ -2 +2 @@\n-  render() { return 0; }\n+  render() { return 1; }",
        },
        {
          path: "api/renderer.ts",
          patch:
            "@@ -1 +1 @@\n-export function render() { return 0; }\n+export function render() { return 1; }",
        },
      ],
      undefined,
      { workdir: cwd },
    );
    expect(changed).toEqual([
      { name: "Widget", file: "ui/widget.ts" },
      { name: "render", file: "api/renderer.ts" },
    ]);
    const groups = await transitiveCallSites(
      cwd,
      changed,
      new Set(changed.map((entry) => entry.file)),
    );
    expect(
      groups.map((group) => [
        group.name,
        group.root?.file,
        ...group.sites.map((site) => site.path),
      ]),
    ).toEqual([["render", "api/renderer.ts", "api/use.ts"]]);
  });

  it("finds qualified method calls across files and packages", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "loupe-specific-member-"));
    for (const dir of ["billing", "orders"]) {
      mkdirSync(join(cwd, dir));
      writeFileSync(join(cwd, dir, "package.json"), "{}");
    }
    const path = "billing/invoice.ts";
    writeFileSync(
      join(cwd, path),
      "export class Invoice {\n  computeInvoiceTotal() { return 1; }\n}",
    );
    writeFileSync(
      join(cwd, "billing/local.ts"),
      [
        "function computeInvoiceTotal() { return 0; }",
        "computeInvoiceTotal();",
        "invoice.computeInvoiceTotal;",
        '"invoice.computeInvoiceTotal()";',
        "function runBilling() { return invoice.computeInvoiceTotal(); }",
        "invoice?.computeInvoiceTotal?.();",
      ].join("\n"),
    );
    writeFileSync(
      join(cwd, "orders/use.ts"),
      [
        'import { Invoice as BillingInvoice } from "../billing/invoice";',
        "const invoice = new BillingInvoice();",
        "invoice.computeInvoiceTotal();",
      ].join("\n"),
    );
    writeFileSync(
      join(cwd, "orders/unrelated.ts"),
      "other.computeInvoiceTotal();",
    );
    writeFileSync(
      join(cwd, "billing/unparseable.ts"),
      "const = ;\ncomputeInvoiceTotal();\ninvoice.computeInvoiceTotal();",
    );
    const changed = changedExports(
      [
        {
          path,
          patch:
            "@@ -2 +2 @@\n-  computeInvoiceTotal() { return 0; }\n+  computeInvoiceTotal() { return 1; }",
        },
      ],
      undefined,
      { workdir: cwd },
    );
    const groups = await transitiveCallSites(cwd, changed, new Set([path]));
    const method = groups.find(
      (group) => group.name === "Invoice.computeInvoiceTotal",
    );
    expect(method?.root).toEqual({
      name: "Invoice.computeInvoiceTotal",
      file: path,
    });
    expect(method?.sites.map(({ path, line }) => [path, line])).toEqual([
      ["billing/local.ts", 5],
      ["billing/local.ts", 6],
      ["billing/unparseable.ts", 3],
      ["orders/use.ts", 3],
    ]);
  });

  it("keeps raw callers in oversized Python files without loading function spans", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "loupe-large-python-"));
    const large = join(cwd, "large.py");
    writeFileSync(
      large,
      "def call_changed():\n    return changed()\n#" +
        "x".repeat(2 * 1024 * 1024),
    );
    writeFileSync(join(cwd, "client.py"), "call_changed()\n");
    const cache = createCallSitesCache();
    const groups = await transitiveCallSites(
      cwd,
      [{ name: "changed", file: "source.py" }],
      new Set(),
      cache,
    );
    expect(groups.map((group) => group.name)).toEqual(["changed"]);
    expect(groups[0]?.sites).toEqual([
      { path: "large.py", line: 2, text: "return changed()" },
    ]);
    expect(cache.parsedFiles.get(large)?.nonTsJsFunctions).toBeUndefined();
  });

  it("follows callers through enclosing functions, exported or not, with preceding context", async () => {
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
    const groups = await transitiveCallSites(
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

describe("transitiveCallSites language scopes", () => {
  it.each([
    {
      extension: "py",
      wrappers: [
        "class Service:",
        "    async def wrapper(",
        "        self,",
        "    ):",
        "        async def rival():",
        "            return 0",
        "        return changed()",
        "    value = changed()",
      ],
      consumer: "value = Service().wrapper() + rival()",
    },
    {
      extension: "go",
      wrappers: [
        "package service",
        "func (s Service) wrapper() int {",
        '    _ = "}"',
        "    return changed()",
        "}",
        "func rival() int { return 0 }",
        "var value = changed()",
      ],
      consumer: "var result = Service{}.wrapper() + rival()",
    },
    {
      extension: "rs",
      wrappers: [
        "impl Service {",
        "    #[inline] pub(crate) default async unsafe fn wrapper() -> usize {",
        '        let _ = r#"}"#;',
        "        changed()",
        "    }",
        "    fn rival() -> usize { 0 }",
        "    const VALUE: usize = changed();",
        "}",
      ],
      consumer:
        "fn consume() { let value = Service::wrapper() + Service::rival(); }",
    },
    {
      extension: "ex",
      wrappers: [
        "defmodule Service do",
        "  def wrapper() do",
        "    if true do",
        "      changed()",
        "    end",
        "  end",
        "  defp rival(), do: 0",
        "  @value changed()",
        "end",
      ],
      consumer: "value = Service.wrapper() + Service.rival()",
    },
    {
      extension: "exs",
      wrappers: [
        "defmodule Service do",
        "  def wrapper(), do: changed()",
        "  defp rival(), do: 0",
        "  @value changed()",
        "end",
      ],
      consumer: "value = Service.wrapper() + Service.rival()",
    },
  ])(
    "follows $extension callers without matching sibling definitions",
    async ({ extension, wrappers, consumer }) => {
      const cwd = mkdtempSync(join(tmpdir(), "loupe-language-scopes-"));
      const changed = { name: "changed", file: `source.${extension}` };
      const wrapperFile = `wrapper.${extension}`;
      const consumerFile = `use.${extension}`;
      writeFileSync(join(cwd, wrapperFile), wrappers.join("\n"));
      writeFileSync(join(cwd, consumerFile), consumer);

      const groups = await transitiveCallSites(
        cwd,
        [changed],
        new Set([changed.file]),
      );

      expect(groups.map((group) => group.name)).toEqual(["changed", "wrapper"]);
      expect(groups[0]?.sites).toHaveLength(2);
      expect(groups[1]?.via).toEqual({ file: wrapperFile, uses: "changed" });
      expect(groups[1]?.sites.map((site) => [site.path, site.line])).toEqual([
        [consumerFile, 1],
      ]);
    },
  );

  it.each([
    {
      path: "source.ex",
      lines: [
        "defmodule Service do",
        "  def first() do",
        String.raw`    [~r/\(/, ?\(, ?", ?#, ?(, ~s|( |]`,
        '    "multiline string with',
        "def phantom() do [",
        'end"',
        "  end",
        "  def ready?(), do: true",
        "  def later(), do: changed()",
        "end",
      ],
      line: 9,
      symbol: "Service.later:9",
    },
    {
      path: "source.py",
      lines: [
        "def broken():",
        "    return [",
        "async def later():",
        "    return changed()",
        "class Service:",
        "    def method(self):",
        "        return changed()",
      ],
      line: 7,
      symbol: "Service.method:6",
    },
  ])("recovers enclosing scopes in $path", ({ path, lines, line, symbol }) => {
    const cwd = mkdtempSync(join(tmpdir(), "loupe-enclosing-scope-"));
    writeFileSync(join(cwd, path), lines.join("\n"));
    const resolveSymbol = createEnclosingSymbolResolver(cwd, [
      { path, patch: undefined },
    ]);
    expect(resolveSymbol(path, line)).toBe(symbol);
    if (path.endsWith(".py")) expect(resolveSymbol(path, 4)).toBe("later:3");
  });

  it.each([
    {
      kind: "Go return list on the next line",
      path: "source.go",
      lines: [
        "package service",
        "func wrapper()",
        "(int, error) {",
        "    return changed()",
        "}",
      ],
      anchors: [[4, "wrapper:2"]],
    },
    {
      kind: "Go multiline return list",
      path: "source.go",
      lines: [
        "package service",
        "func wrapper(",
        "    x int,",
        ") (",
        "    int,",
        "    error,",
        ") {",
        "    return changed(x)",
        "}",
      ],
      anchors: [[8, "wrapper:2"]],
    },
    {
      kind: "Go bodyless declarations",
      path: "source.go",
      lines: [
        "package service",
        "func external() int",
        "var value = map[string]int{",
        '    "n": changed(),',
        "}",
        "func wrapper() { changed() }",
      ],
      anchors: [
        [4, undefined],
        [6, "wrapper:6"],
      ],
    },
    {
      kind: "Elixir guard on the next line",
      path: "source.ex",
      lines: ["def wrapper(x)", "when is_integer(x) do", "  changed(x)", "end"],
      anchors: [[3, "wrapper:1"]],
    },
    {
      kind: "Elixir multiline guard",
      path: "source.ex",
      lines: [
        "def wrapper(x)",
        "when is_integer(x) and",
        "     x >= 0 do",
        "  changed(x)",
        "end",
      ],
      anchors: [[4, "wrapper:1"]],
    },
    {
      kind: "Elixir function and module blocks on the next line",
      path: "source.ex",
      lines: [
        "defmodule Service",
        "do",
        "  def wrapper()",
        "  do",
        "    changed()",
        "  end",
        "end",
      ],
      anchors: [[5, "Service.wrapper:3"]],
    },
    {
      kind: "Elixir default-argument head and implementation",
      path: "source.ex",
      lines: [
        "defmodule Service do",
        "  def wrapper(x \\\\ 1)",
        "  def wrapper(x)",
        "  do",
        "    changed(x)",
        "  end",
        "end",
      ],
      anchors: [
        [2, undefined],
        [5, "Service.wrapper:3"],
      ],
    },
    {
      kind: "Elixir default-argument head before a module-level block",
      path: "source.ex",
      lines: [
        "defmodule Service do",
        "  def wrapper(x \\\\ 1)",
        "  if true do",
        "    @value changed()",
        "  end",
        "  def wrapper(x), do: x",
        "end",
      ],
      anchors: [
        [4, undefined],
        [6, "Service.wrapper:6"],
      ],
    },
  ] satisfies {
    kind: string;
    path: string;
    lines: string[];
    anchors: [number, string | undefined][];
  }[])("resolves function spans for $kind", ({ path, lines, anchors }) => {
    const cwd = mkdtempSync(join(tmpdir(), "loupe-enclosing-scope-"));
    writeFileSync(join(cwd, path), lines.join("\n"));
    const resolveSymbol = createEnclosingSymbolResolver(cwd, [
      { path, patch: undefined },
    ]);
    for (const [line, symbol] of anchors) {
      expect(resolveSymbol(path, line), `line ${line}`).toBe(symbol);
    }
  });
});

describe("transitiveCallSites cross-package", () => {
  it("finds callers of a default class imported under different names", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "loupe-xpkg-default-class-"));
    for (const dir of ["billing", "orders"]) {
      mkdirSync(join(cwd, dir));
      writeFileSync(join(cwd, dir, "package.json"), "{}");
    }
    const path = "billing/invoice.ts";
    const method = "computeInvoiceTotal";
    writeFileSync(
      join(cwd, "billing/package.json"),
      '{"name":"billing","exports":{"import":"./dist/index.js","require":"./dist/index.cjs"}}',
    );
    mkdirSync(join(cwd, "billing/dist"));
    writeFileSync(
      join(cwd, "billing/dist/invoice.d.ts"),
      "export default class Invoice {}",
    );
    writeFileSync(
      join(cwd, "billing/dist/index.js"),
      'export { default } from "../invoice.js";',
    );
    writeFileSync(
      join(cwd, "billing/dist/index.cjs"),
      'module.exports = require("../invoice.js");',
    );
    writeFileSync(
      join(cwd, "billing/invoice.js"),
      "export default class Invoice {}",
    );
    writeFileSync(
      join(cwd, "billing/other.ts"),
      "export default class Other {}",
    );
    mkdirSync(join(cwd, "node_modules"));
    symlinkSync(join(cwd, "billing"), join(cwd, "node_modules/billing"));
    writeFileSync(
      join(cwd, path),
      `export default class Invoice {\n  ${method}() { return 1; }\n}`,
    );
    const imports = {
      "orders/declaration.ts":
        'import BillingInvoice from "../billing/dist/invoice.d.ts";',
      "orders/default.ts": 'import BillingInvoice from "../billing/invoice";',
      "orders/explicit.ts":
        'import BillingInvoice from "../billing/invoice.js";',
      "orders/package.ts": 'import BillingInvoice from "billing";',
      "orders/other-module.ts":
        'import BillingInvoice from "../billing/other";',
      "orders/specifier.ts":
        'import { default as BillingInvoice } from "../billing/invoice.ts";',
      "orders/unrelated.ts": 'import BillingInvoice from "./other";',
    };
    writeFileSync(
      join(cwd, "orders/other.ts"),
      `export default class { ${method}() {} }`,
    );
    for (const [caller, declaration] of Object.entries(imports)) {
      writeFileSync(
        join(cwd, caller),
        `${declaration}\nconst invoice = new BillingInvoice();\ninvoice.${method}();`,
      );
    }
    const changed = changedExports(
      [
        {
          path,
          patch: `@@ -2 +2 @@\n-  ${method}() { return 0; }\n+  ${method}() { return 1; }`,
        },
      ],
      undefined,
      { workdir: cwd },
    );
    const groups = await transitiveCallSites(cwd, changed, new Set([path]));
    expect(
      groups
        .find((group) => group.name === `Invoice.${method}`)
        ?.sites.map((site) => `${site.path}:${site.line}`),
    ).toEqual([
      "orders/declaration.ts:3",
      "orders/default.ts:3",
      "orders/explicit.ts:3",
      "orders/package.ts:3",
      "orders/specifier.ts:3",
    ]);
  });

  it.each(["computeTotal", "run"])(
    "tracks %s under direct, aliased and default class exports",
    async (method) => {
      const cwd = mkdtempSync(join(tmpdir(), "loupe-class-alias-"));
      for (const dir of ["billing", "orders"]) {
        mkdirSync(join(cwd, dir));
        writeFileSync(join(cwd, dir, "package.json"), "{}");
      }
      const path = "billing/invoice.ts";
      writeFileSync(
        join(cwd, path),
        `export class Foo {\n  ${method}() { return 1; }\n}\nexport { Foo as Bar, Foo as default };`,
      );
      writeFileSync(join(cwd, "billing/unrelated.ts"), "task.run();");
      writeFileSync(
        join(cwd, "orders/alias.ts"),
        `import { Bar } from "../billing/invoice";\nnew Bar().${method}();`,
      );
      writeFileSync(
        join(cwd, "orders/default.ts"),
        `import Invoice from "../billing/invoice";\nnew Invoice().${method}();`,
      );
      const changed = changedExports(
        [
          {
            path,
            patch: `@@ -2 +2 @@\n-  ${method}() { return 0; }\n+  ${method}() { return 1; }`,
          },
        ],
        undefined,
        { workdir: cwd },
      );
      const groups = await transitiveCallSites(cwd, changed, new Set([path]));
      expect(
        groups
          .filter((g) => g.name.endsWith(`.${method}`))
          .map((g) => [g.name, g.sites.map((s) => s.path)]),
      ).toEqual([
        [`Foo.${method}`, ["orders/default.ts"]],
        [`Bar.${method}`, ["orders/alias.ts"]],
      ]);
    },
  );

  it.each(["//", "/*"])(
    "keeps imports and late calls in oversized callers with %s padding",
    async (comment) => {
      const cwd = mkdtempSync(join(tmpdir(), "loupe-large-caller-"));
      for (const dir of ["billing", "orders"]) {
        mkdirSync(join(cwd, dir));
        writeFileSync(join(cwd, dir, "package.json"), "{}");
      }
      const file = "billing/invoice.ts";
      writeFileSync(
        join(cwd, file),
        "export default class Invoice { computeTotal() {} }\nexport function quote() {}",
      );
      const path = "orders/use.ts";
      writeFileSync(
        join(cwd, path),
        [
          "import Order, {",
          "  quote,",
          '} from "../billing/invoice";',
          comment + "x".repeat(2 * 1024 * 1024) + "*/",
          "quote();",
          "new Order().computeTotal();",
        ].join("\n"),
      );
      const groups = await transitiveCallSites(
        cwd,
        [
          { name: "quote", file },
          { name: "Invoice.computeTotal", file, defaultClass: true },
        ],
        new Set([file]),
        createCallSitesCache(),
      );
      expect(
        groups.map((g) => [g.name, g.sites.map((s) => [s.path, s.line])]),
      ).toEqual([
        ["quote", [[path, 5]]],
        ["Invoice.computeTotal", [[path, 6]]],
      ]);
    },
  );

  it("finds a sibling package that imports the changed export, but not an unrelated same-named function", async () => {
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

    const groups = await transitiveCallSites(
      cwd,
      [{ name: "applyPlan", file: "pkg/core/src/plan.ts" }],
      new Set(["pkg/core/src/plan.ts"]),
    );
    const sitePaths = groups.flatMap((g) => g.sites.map((s) => s.path));
    expect(sitePaths).toContain("pkg/consumer/src/use.ts");
    expect(sitePaths.some((p) => p.startsWith("pkg/other/"))).toBe(false);
  });

  it("finds cross-package callers that use multi-line import blocks and omits the import lines themselves", async () => {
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

    const groups = await transitiveCallSites(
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
  it("treats def/defmacro as changed exports and mix.exs as the package root", async () => {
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
    const sites = await findCallSites(
      cwd,
      ["resolve"],
      new Set(["engine/lib/router.ex"]),
      "engine",
    );
    expect(sites.get("resolve")!.map((s) => `${s.path}:${s.line}`)).toEqual([
      "engine/lib/handler.ex:2",
    ]);
  });

  it("finds call sites for Elixir ?/! functions even after single-line `import Foo`", async () => {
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

    const groups = await transitiveCallSites(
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
  it("closes the block at `}` so subsequent call sites are still found and not treated as imports", async () => {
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

    const groups = await transitiveCallSites(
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

describe("callsites subprocess env sanitization", () => {
  it("strips workflow secrets and OIDC tokens when invoking rg and grep", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "loupe-cs-env-"));
    const saved: Record<string, string | undefined> = {
      PATH: process.env["PATH"],
      ACTIONS_ID_TOKEN_REQUEST_TOKEN:
        process.env["ACTIONS_ID_TOKEN_REQUEST_TOKEN"],
      ACTIONS_ID_TOKEN_REQUEST_URL: process.env["ACTIONS_ID_TOKEN_REQUEST_URL"],
      GITHUB_TOKEN: process.env["GITHUB_TOKEN"],
      GITHUB_ENV: process.env["GITHUB_ENV"],
      INFERENCE_NET_API_KEY: process.env["INFERENCE_NET_API_KEY"],
    };
    process.env["ACTIONS_ID_TOKEN_REQUEST_TOKEN"] = "oidc-secret-token";
    process.env["ACTIONS_ID_TOKEN_REQUEST_URL"] = "https://oidc.invalid/token";
    process.env["GITHUB_TOKEN"] = "ghs_secret_github_token";
    process.env["GITHUB_ENV"] = "/tmp/github_env";
    process.env["INFERENCE_NET_API_KEY"] = "inf_secret_key";

    try {
      // 1) rg available path (probe + search)
      const rgBinDir = mkdtempSync(join(tmpdir(), "loupe-rg-bin-"));
      const rgLog = join(rgBinDir, "rg.log");
      const fakeRg = join(rgBinDir, "rg");
      writeFileSync(
        fakeRg,
        [
          "#!/bin/sh",
          `printf '%s|OIDC_TOK=%s|OIDC_URL=%s|GH_TOK=%s|GH_ENV=%s|API=%s|PATH=%s\\n' "$1" "\${ACTIONS_ID_TOKEN_REQUEST_TOKEN:+LEAKED}" "\${ACTIONS_ID_TOKEN_REQUEST_URL:+LEAKED}" "\${GITHUB_TOKEN:+LEAKED}" "\${GITHUB_ENV:+LEAKED}" "\${INFERENCE_NET_API_KEY:+LEAKED}" "\${PATH:+OK}" >> "${rgLog}"`,
          'if [ "$1" = "--version" ]; then echo "ripgrep 14.0.0"; exit 0; fi',
          "exit 1",
        ].join("\n"),
      );
      chmodSync(fakeRg, 0o755);
      process.env["PATH"] = `${rgBinDir}${delimiter}${saved["PATH"] ?? ""}`;

      vi.resetModules();
      const rgMod = await import("../src/callsites");
      await rgMod.findCallSites(cwd, ["targetFn"], new Set());
      const rgLines = readFileSync(rgLog, "utf8").trim().split("\n");
      expect(rgLines).toHaveLength(2);
      expect(rgLines[0]).toBe(
        "--version|OIDC_TOK=|OIDC_URL=|GH_TOK=|GH_ENV=|API=|PATH=OK",
      );
      expect(rgLines[1]).toBe(
        "--no-heading|OIDC_TOK=|OIDC_URL=|GH_TOK=|GH_ENV=|API=|PATH=OK",
      );

      // 2) grep fallback path (rg probe fails -> grep runs)
      const grepBinDir = mkdtempSync(join(tmpdir(), "loupe-grep-bin-"));
      const grepLog = join(grepBinDir, "grep.log");
      const failingRg = join(grepBinDir, "rg");
      writeFileSync(failingRg, "#!/bin/sh\nexit 127\n");
      chmodSync(failingRg, 0o755);
      const fakeGrep = join(grepBinDir, "grep");
      writeFileSync(
        fakeGrep,
        [
          "#!/bin/sh",
          `printf '%s|OIDC_TOK=%s|OIDC_URL=%s|GH_TOK=%s|GH_ENV=%s|API=%s|PATH=%s\\n' "$1" "\${ACTIONS_ID_TOKEN_REQUEST_TOKEN:+LEAKED}" "\${ACTIONS_ID_TOKEN_REQUEST_URL:+LEAKED}" "\${GITHUB_TOKEN:+LEAKED}" "\${GITHUB_ENV:+LEAKED}" "\${INFERENCE_NET_API_KEY:+LEAKED}" "\${PATH:+OK}" >> "${grepLog}"`,
          "exit 1",
        ].join("\n"),
      );
      chmodSync(fakeGrep, 0o755);
      process.env["PATH"] = `${grepBinDir}${delimiter}${saved["PATH"] ?? ""}`;

      vi.resetModules();
      const grepMod = await import("../src/callsites");
      await grepMod.findCallSites(cwd, ["targetFn"], new Set());
      const grepLines = readFileSync(grepLog, "utf8").trim().split("\n");
      expect(grepLines).toHaveLength(1);
      expect(grepLines[0]).toBe(
        "-rnE|OIDC_TOK=|OIDC_URL=|GH_TOK=|GH_ENV=|API=|PATH=OK",
      );
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

describe("changedExports test-file and Python private filtering", () => {
  it("skips test files across TS, Python, Go, Elixir, and Rust", () => {
    const names = changedExports([
      {
        path: "pkg/src/billing.test.ts",
        patch: "@@ -1,2 +1,2 @@\n+export class MockBillingStore {}\n",
      },
      {
        path: "pkg/tests/helpers.ts",
        patch: "@@ -1,2 +1,2 @@\n+export function makeFixture() {}\n",
      },
      {
        path: "scripts/test_allocator.py",
        patch: "@@ -1,2 +1,2 @@\n+def test_alloc_budget():\n+  pass\n",
      },
      {
        path: "scripts/test-allocator.py",
        patch: "@@ -1,2 +1,2 @@\n+def helper_case():\n+  pass\n",
      },
      {
        path: "crates/cli/src/client_test.rs",
        patch: "@@ -1,2 +1,2 @@\n+pub fn fake_client() {}\n",
      },
    ]);
    expect(names).toEqual([]);
  });

  it("skips Python private/dunder helpers and unittest lifecycle methods while keeping public def/defmacro", () => {
    const names = changedExports([
      {
        path: "svc/allocator.py",
        patch: [
          "@@ -1,10 +1,10 @@",
          "+def __init__(self):",
          "+def _live_instance_costs(pool):",
          "+def setUp(self):",
          "+def tearDown(self):",
          "+def compute_allocation(pool):",
        ].join("\n"),
      },
      {
        path: "engine/lib/router.ex",
        patch: [
          "@@ -1,4 +1,4 @@",
          "+defmacro route_match(x) do",
          "+def valid?(x), do: x > 0",
        ].join("\n"),
      },
    ]);
    expect(names).toEqual([
      { name: "compute_allocation", file: "svc/allocator.py" },
      { name: "route_match", file: "engine/lib/router.ex" },
      { name: "valid?", file: "engine/lib/router.ex" },
    ]);
  });
});

describe("oxc-parser AST export and call-site extraction", () => {
  it("extracts destructured object and array exports, enums, and default exports from TS/JS diffs", () => {
    const names = changedExports([
      {
        path: "src/session.ts",
        patch: [
          "@@ -1,2 +1,12 @@",
          "+export const {",
          "+  createSession,",
          "+  revokeSession: invalidateSession,",
          "+  nested: { refreshToken = fallbackRefresh },",
          "+  ...sessionRest",
          "+} = buildSessionApi();",
          "+export const [primaryClient, , secondaryClient] = makeClients();",
          "+export enum SessionState { Active, Expired }",
          "+export default async function handleSessionWebhook(req: Request) {",
          "+  return new Response();",
          "+}",
        ].join("\n"),
      },
    ]);
    expect(names).toEqual([
      { name: "createSession", file: "src/session.ts" },
      { name: "invalidateSession", file: "src/session.ts" },
      { name: "refreshToken", file: "src/session.ts" },
      { name: "sessionRest", file: "src/session.ts" },
      { name: "primaryClient", file: "src/session.ts" },
      { name: "secondaryClient", file: "src/session.ts" },
      { name: "SessionState", file: "src/session.ts" },
      { name: "handleSessionWebhook", file: "src/session.ts" },
    ]);

    expect(
      extractTsJsExports(
        "src/types.ts",
        "export type Plan = string;\nexport interface Account { id: string }\nexport enum Tier { Pro }\n",
        { includeTypes: true },
      ),
    ).toEqual(["Plan", "Account", "Tier"]);
  });

  it("extracts multi-line aliased and namespace re-exports while skipping type-only re-exports", () => {
    const names = changedExports([
      {
        path: "src/index.mts",
        patch: [
          "@@ -1,1 +1,8 @@",
          "+export {",
          "+  alpha,",
          "+  beta as gamma,",
          "+  type IgnoredType,",
          "+} from './impl';",
          "+export type { AlsoIgnored } from './types';",
          "+export * as authHelpers from './auth';",
        ].join("\n"),
      },
    ]);
    expect(names).toEqual([
      { name: "alpha", file: "src/index.mts" },
      { name: "gamma", file: "src/index.mts" },
      { name: "authHelpers", file: "src/index.mts" },
    ]);
  });

  it("handles multi-line function signatures in changedExports and transitiveCallSites", async () => {
    const names = changedExports([
      {
        path: "pkg/src/billing.ts",
        patch: [
          "@@ -10,5 +10,7 @@",
          "+export async function",
          "+  computeInvoiceTotal(",
          "+    lineItems: readonly number[],",
          "+    currency: string,",
          "+  ): Promise<number> {",
          "+  return lineItems.length;",
        ].join("\n"),
      },
    ]);
    expect(names).toEqual([
      { name: "computeInvoiceTotal", file: "pkg/src/billing.ts" },
    ]);

    const cwd = mkdtempSync(join(tmpdir(), "loupe-ast-multiline-"));
    mkdirSync(join(cwd, "pkg/src"), { recursive: true });
    writeFileSync(join(cwd, "pkg/package.json"), '{"name":"@acme/billing"}');
    writeFileSync(
      join(cwd, "pkg/src/billing.ts"),
      "export async function computeInvoiceTotal(items: number[], c: string) { return items.length; }\n",
    );
    writeFileSync(
      join(cwd, "pkg/src/checkout.ts"),
      [
        'import { computeInvoiceTotal } from "./billing";',
        "export async function",
        "  orchestrateCheckout(",
        "    items: number[],",
        "  ): Promise<number> {",
        "  return await computeInvoiceTotal(",
        "    items,",
        '    "USD",',
        "  );",
        "}",
      ].join("\n"),
    );
    writeFileSync(
      join(cwd, "pkg/src/cli.ts"),
      [
        'import { orchestrateCheckout } from "./checkout";',
        "export async function main() {",
        "  await orchestrateCheckout([1, 2]);",
        "}",
      ].join("\n"),
    );

    const groups = await transitiveCallSites(
      cwd,
      [{ name: "computeInvoiceTotal", file: "pkg/src/billing.ts" }],
      new Set(["pkg/src/billing.ts"]),
    );
    expect(groups.map((g) => g.name)).toEqual([
      "computeInvoiceTotal",
      "orchestrateCheckout",
    ]);
    expect(groups[0]?.sites.map((s) => `${s.path}:${s.line}`)).toEqual([
      "pkg/src/checkout.ts:6",
    ]);
    expect(groups[1]?.sites.map((s) => `${s.path}:${s.line}`)).toEqual([
      "pkg/src/cli.ts:3",
    ]);
  });

  it("ignores comments, multi-line template strings, property declarations, and JSX prop names", async () => {
    const exported = changedExports([
      {
        path: "src/exports.ts",
        patch: [
          "@@ -1,1 +1,8 @@",
          "+// export function commentedOut() {}",
          "+/*",
          "+ export const insideBlockComment = 1;",
          "+*/",
          '+const doc = "export function insideString() {}";',
          "+export function realExport() { return doc; }",
        ].join("\n"),
      },
    ]);
    expect(exported).toEqual([{ name: "realExport", file: "src/exports.ts" }]);

    const cwd = mkdtempSync(join(tmpdir(), "loupe-ast-noise-"));
    mkdirSync(join(cwd, "pkg/src"), { recursive: true });
    writeFileSync(join(cwd, "pkg/package.json"), '{"name":"@acme/ui"}');
    writeFileSync(
      join(cwd, "pkg/src/target.ts"),
      "export function targetSymbol(x: number) { return x; }\n",
    );
    writeFileSync(
      join(cwd, "pkg/src/consumer.tsx"),
      [
        'import { targetSymbol } from "./target";',
        "/*",
        "  Unprefixed block comment line mentioning",
        "  targetSymbol(1) should be ignored",
        "*/",
        "const banner = `",
        "  multiline template literal mentioning",
        "  targetSymbol(2)",
        "`;",
        "const config = { targetSymbol: 123 };",
        "class Holder {",
        "  targetSymbol = 456;",
        "  getVal() {",
        "    return this.targetSymbol;",
        "  }",
        "}",
        "interface Props { targetSymbol: boolean; flag: boolean }",
        "export function View(props: Props) {",
        "  const val = targetSymbol(",
        "    42,",
        "  );",
        "  return <div targetSymbol={props.flag}>{val}{banner}{config}</div>;",
        "}",
      ].join("\n"),
    );

    const sites = await findCallSites(
      cwd,
      ["targetSymbol"],
      new Set(["pkg/src/target.ts"]),
      "pkg",
    );
    // Line 1: import specifier; Line 19: real call expression.
    // Lines 4 (block comment), 8 (template literal), 10 (object prop key),
    // 12 (class field), 14 (this.targetSymbol), and 22 (JSX prop name) are ignored.
    expect(
      sites.get("targetSymbol")?.map((s) => `${s.path}:${s.line}`),
    ).toEqual(["pkg/src/consumer.tsx:1", "pkg/src/consumer.tsx:19"]);

    const groups = await transitiveCallSites(
      cwd,
      [{ name: "targetSymbol", file: "pkg/src/target.ts" }],
      new Set(["pkg/src/target.ts"]),
    );
    expect(groups[0]?.sites.map((s) => `${s.path}:${s.line}`)).toEqual([
      "pkg/src/consumer.tsx:19",
    ]);
  });

  it("falls back to regex when a TS file contains unparseable syntax", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "loupe-ast-fallback-"));
    mkdirSync(join(cwd, "pkg/src"), { recursive: true });
    writeFileSync(join(cwd, "pkg/package.json"), '{"name":"@acme/broken"}');
    writeFileSync(
      join(cwd, "pkg/src/def.ts"),
      "export function recoverMe() {}\n",
    );
    writeFileSync(
      join(cwd, "pkg/src/broken.ts"),
      "export function {{{ invalid syntax\nrecoverMe();\n",
    );

    const sites = await findCallSites(
      cwd,
      ["recoverMe"],
      new Set(["pkg/src/def.ts"]),
      "pkg",
    );
    expect(sites.get("recoverMe")?.map((s) => `${s.path}:${s.line}`)).toEqual([
      "pkg/src/broken.ts:2",
    ]);
  });

  it("tracks nested CommonJS require bindings across sibling packages and filters require lines", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "loupe-ast-nested-cjs-"));
    mkdirSync(join(cwd, "packages/core/src"), { recursive: true });
    mkdirSync(join(cwd, "packages/app/src"), { recursive: true });
    writeFileSync(
      join(cwd, "packages/core/package.json"),
      '{"name":"@acme/core"}',
    );
    writeFileSync(
      join(cwd, "packages/app/package.json"),
      '{"name":"@acme/app"}',
    );
    writeFileSync(
      join(cwd, "packages/core/src/index.ts"),
      "export function target() { return 1; }\n",
    );
    const appLines = [
      "export function run() {",
      '  const { target } = require("@acme/core");',
      "  return target();",
      "}",
    ];
    writeFileSync(
      join(cwd, "packages/app/src/index.ts"),
      `${appLines.join("\n")}\n`,
    );

    expect(importsSymbol(appLines, "target")).toBe(true);

    const groups = await transitiveCallSites(
      cwd,
      [{ name: "target", file: "packages/core/src/index.ts" }],
      new Set(["packages/core/src/index.ts"]),
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]?.sites.map((s) => `${s.path}:${s.line}`)).toEqual([
      "packages/app/src/index.ts:3",
    ]);
  });

  it("extracts exports inside declare module and namespace blocks in .d.ts and .ts files", () => {
    const dtsExports = changedExports([
      {
        path: "types/cache.d.ts",
        patch: [
          "@@ -1,4 +1,4 @@",
          ' declare module "@acme/cache" {',
          "-  export function readCache(key: string): string;",
          "+  export function readCache(key: string): string | undefined;",
          " }",
        ].join("\n"),
      },
      {
        path: "src/ns.ts",
        patch: [
          "@@ -1,4 +1,4 @@",
          " export namespace Metrics {",
          "-  export function recordTick(n: number) { return n; }",
          "+  export function recordTick(n: number, unit: string) { return `${n}${unit}`; }",
          " }",
        ].join("\n"),
      },
    ]);

    expect(dtsExports).toEqual([
      { name: "readCache", file: "types/cache.d.ts" },
      { name: "Metrics", file: "src/ns.ts" },
      { name: "recordTick", file: "src/ns.ts" },
    ]);
  });

  it("tracks TSImportEqualsDeclaration bindings across sibling packages and filters import lines", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "loupe-ast-import-equals-"));
    mkdirSync(join(cwd, "packages/core/src"), { recursive: true });
    mkdirSync(join(cwd, "packages/app/src"), { recursive: true });
    writeFileSync(
      join(cwd, "packages/core/package.json"),
      '{"name":"@acme/core"}',
    );
    writeFileSync(
      join(cwd, "packages/app/package.json"),
      '{"name":"@acme/app"}',
    );
    writeFileSync(
      join(cwd, "packages/core/src/index.ts"),
      "export function readCache() { return 'ok'; }\n",
    );
    const appLines = [
      'import readCache = require("@acme/core");',
      "export function load() {",
      "  return readCache();",
      "}",
    ];
    writeFileSync(
      join(cwd, "packages/app/src/index.ts"),
      `${appLines.join("\n")}\n`,
    );

    expect(importsSymbol(appLines, "readCache")).toBe(true);

    const groups = await transitiveCallSites(
      cwd,
      [{ name: "readCache", file: "packages/core/src/index.ts" }],
      new Set(["packages/core/src/index.ts"]),
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]?.sites.map((s) => `${s.path}:${s.line}`)).toEqual([
      "packages/app/src/index.ts:3",
    ]);
  });

  it("extracts ambient value exports (export declare function/class/const/enum) while excluding type/interface exports by default", () => {
    const exports = changedExports([
      {
        path: "types/public.d.ts",
        patch: [
          "@@ -1,6 +1,6 @@",
          "-export declare function load(id: string): void;",
          "+export declare function load(id: string, opts?: object): void;",
          "-export declare class Cache {}",
          "+export declare class Cache { clear(): void }",
          "-export declare const VERSION: string;",
          "+export declare const VERSION: number;",
          "-export declare enum Mode { A }",
          "+export declare enum Mode { A, B }",
          "-export type HiddenType = string;",
          "+export type HiddenType = number;",
          "-export interface HiddenInterface { a: string }",
          "+export interface HiddenInterface { a: number }",
        ].join("\n"),
      },
    ]);

    expect(exports.map((e) => e.name)).toEqual([
      "load",
      "Cache",
      "VERSION",
      "Mode",
    ]);
  });

  it("registers destructured and namespace awaited dynamic import() bindings for cross-package call sites", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "loupe-ast-dynamic-import-"));
    mkdirSync(join(cwd, "packages/core/src"), { recursive: true });
    mkdirSync(join(cwd, "packages/app/src"), { recursive: true });
    writeFileSync(
      join(cwd, "packages/core/package.json"),
      '{"name":"@acme/core"}',
    );
    writeFileSync(
      join(cwd, "packages/app/package.json"),
      '{"name":"@acme/app"}',
    );
    writeFileSync(
      join(cwd, "packages/core/src/index.ts"),
      "export function target() { return 1; }\n",
    );
    writeFileSync(
      join(cwd, "packages/app/src/destructured.ts"),
      [
        "export async function runDestructured() {",
        '  const { target } = await import("@acme/core");',
        "  return target();",
        "}",
      ].join("\n"),
    );
    writeFileSync(
      join(cwd, "packages/app/src/namespace.ts"),
      [
        "export async function runNamespace() {",
        '  const core = await import("@acme/core");',
        "  return core.target();",
        "}",
      ].join("\n"),
    );

    const groups = await transitiveCallSites(
      cwd,
      [{ name: "target", file: "packages/core/src/index.ts" }],
      new Set(["packages/core/src/index.ts"]),
    );
    expect(groups).toHaveLength(1);
    const locations = (groups[0]?.sites ?? [])
      .map((s) => `${s.path}:${s.line}`)
      .sort();
    expect(locations).toEqual([
      "packages/app/src/destructured.ts:3",
      "packages/app/src/namespace.ts:3",
    ]);
  });

  it("tracks aliased ESM imports, namespace ESM imports, and aliased dynamic/require bindings across packages", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "loupe-ast-aliased-esm-"));
    mkdirSync(join(cwd, "packages/core/src"), { recursive: true });
    mkdirSync(join(cwd, "packages/app/src"), { recursive: true });
    writeFileSync(
      join(cwd, "packages/core/package.json"),
      '{"name":"@acme/core"}',
    );
    writeFileSync(
      join(cwd, "packages/app/package.json"),
      '{"name":"@acme/app"}',
    );
    writeFileSync(
      join(cwd, "packages/core/src/index.ts"),
      "export function target() { return 1; }\n",
    );
    writeFileSync(
      join(cwd, "packages/app/src/aliased.ts"),
      [
        'import { target as localTarget } from "@acme/core";',
        "export function runAliased() {",
        "  const obj = { localTarget: () => 2 };",
        "  obj.localTarget();",
        "  return localTarget();",
        "}",
      ].join("\n"),
    );
    writeFileSync(
      join(cwd, "packages/app/src/ns.ts"),
      [
        'import * as core from "@acme/core";',
        "export function runNamespace() {",
        "  return core.target();",
        "}",
      ].join("\n"),
    );
    writeFileSync(
      join(cwd, "packages/app/src/ns-destructured.ts"),
      [
        'import * as core from "@acme/core";',
        "const { target: renamedTarget } = core;",
        "export function runNsDestructured() {",
        "  return renamedTarget();",
        "}",
      ].join("\n"),
    );
    writeFileSync(
      join(cwd, "packages/app/src/unrelated-ns.ts"),
      [
        'import * as core from "@acme/core";',
        "export function runUnrelated(other: { target(): number }) {",
        "  core.otherFn();",
        "  return other.target();",
        "}",
      ].join("\n"),
    );

    const groups = await transitiveCallSites(
      cwd,
      [{ name: "target", file: "packages/core/src/index.ts" }],
      new Set(["packages/core/src/index.ts"]),
    );
    expect(groups).toHaveLength(1);
    const locations = (groups[0]?.sites ?? [])
      .map((s) => `${s.path}:${s.line}`)
      .sort();
    expect(locations).toEqual([
      "packages/app/src/aliased.ts:5",
      "packages/app/src/ns-destructured.ts:4",
      "packages/app/src/ns.ts:3",
    ]);
  });

  it("ignores global augmentation marker in export declare global while keeping named namespaces", () => {
    const exports = changedExports([
      {
        path: "types/global.d.ts",
        patch: [
          "@@ -1,4 +1,8 @@",
          "+export declare global {",
          "+  export const injected: string;",
          "+}",
          "+export declare namespace RealNs {",
          "+  export function helper(): void;",
          "+}",
        ].join("\n"),
      },
    ]);

    expect(exports.map((e) => e.name)).toEqual([
      "injected",
      "RealNs",
      "helper",
    ]);
  });

  it("skips aliased references when shadowed by local parameters, declarations, catch bindings, or loops, and scopes dynamic aliases lexically", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "loupe-ast-shadowed-alias-"));
    mkdirSync(join(cwd, "packages/core/src"), { recursive: true });
    mkdirSync(join(cwd, "packages/app/src"), { recursive: true });
    writeFileSync(
      join(cwd, "packages/core/package.json"),
      '{"name":"@acme/core"}',
    );
    writeFileSync(
      join(cwd, "packages/app/package.json"),
      '{"name":"@acme/app"}',
    );
    writeFileSync(
      join(cwd, "packages/core/src/index.ts"),
      "export function target() { return 1; }\n",
    );
    writeFileSync(
      join(cwd, "packages/app/src/shadowed.ts"),
      [
        'import { target as localTarget } from "@acme/core";',
        "export function byParam(localTarget: () => number) {",
        "  return localTarget();",
        "}",
        "export function byLocalDecl() {",
        "  const localTarget = () => 2;",
        "  return localTarget();",
        "}",
        "export function byCatch() {",
        "  try {",
        "    return 0;",
        "  } catch (localTarget) {",
        "    return (localTarget as () => number)();",
        "  }",
        "}",
        "export function byLoop(items: Array<() => number>) {",
        "  for (const localTarget of items) {",
        "    localTarget();",
        "  }",
        "}",
        "export function realAfterInnerShadow() {",
        "  {",
        "    const localTarget = () => 3;",
        "    localTarget();",
        "  }",
        "  return localTarget();",
        "}",
      ].join("\n"),
    );
    writeFileSync(
      join(cwd, "packages/app/src/scoped-dynamic.ts"),
      [
        "export async function loadsAlias() {",
        '  const { target: dynAlias } = await import("@acme/core");',
        "  return dynAlias();",
        "}",
        "export function unrelated(dynAlias: () => number) {",
        "  return dynAlias();",
        "}",
      ].join("\n"),
    );

    const groups = await transitiveCallSites(
      cwd,
      [{ name: "target", file: "packages/core/src/index.ts" }],
      new Set(["packages/core/src/index.ts"]),
    );
    expect(groups).toHaveLength(1);
    const locations = (groups[0]?.sites ?? [])
      .map((s) => `${s.path}:${s.line}`)
      .sort();
    expect(locations).toEqual([
      "packages/app/src/scoped-dynamic.ts:3",
      "packages/app/src/shadowed.ts:26",
    ]);
  });
});

describe("CallSitesCache per-file and per-symbol coalescing", () => {
  it("caches changedExports per file+patch across calls", () => {
    const cache = createCallSitesCache();
    const files = [
      {
        path: "lib/auth.ts",
        patch: "@@ -1,1 +1,1 @@\n+export function selectProject() {}\n",
      },
    ];
    const first = changedExports(files, cache);
    const second = changedExports(files, cache);
    expect(first).toEqual([{ name: "selectProject", file: "lib/auth.ts" }]);
    expect(second).toEqual(first);
    expect(cache.changedExportsByFile.size).toBe(1);
  });

  it("coalesces concurrent findCallSites and reuses symbol scans across overlapping reviewers with different excludePaths", async () => {
    const cwd = repo();
    writeFileSync(
      join(cwd, "apps/fast/commands/other.ts"),
      'import { selectProject } from "../lib/auth";\nexport async function runOther() { await selectProject(); }\n',
    );
    const savedPath = process.env["PATH"];
    const rgBinDir = mkdtempSync(join(tmpdir(), "loupe-rg-coalesce-"));
    const rgCallsLog = join(rgBinDir, "calls.log");
    const fakeRg = join(rgBinDir, "rg");
    writeFileSync(
      fakeRg,
      [
        "#!/bin/sh",
        'if [ "$1" = "--version" ]; then echo "ripgrep 14.0.0"; exit 0; fi',
        `printf 'search\\n' >> "${rgCallsLog}"`,
        `printf '%s/commands/auth.ts:5:  await selectProject();\\n' "${join(cwd, "apps/fast")}"`,
        `printf '%s/commands/other.ts:2:export async function runOther() { await selectProject(); }\\n' "${join(cwd, "apps/fast")}"`,
        "exit 0",
      ].join("\n"),
    );
    chmodSync(fakeRg, 0o755);
    process.env["PATH"] = `${rgBinDir}${delimiter}${savedPath ?? ""}`;

    try {
      vi.resetModules();
      const mod = await import("../src/callsites");
      const cache = mod.createCallSitesCache();

      const [revA, revB] = await Promise.all([
        mod.findCallSites(
          cwd,
          ["selectProject"],
          new Set(["apps/fast/lib/auth.ts", "apps/fast/commands/other.ts"]),
          "apps/fast",
          8,
          cache,
        ),
        mod.findCallSites(
          cwd,
          ["selectProject"],
          new Set(["apps/fast/lib/auth.ts", "apps/fast/commands/auth.ts"]),
          "apps/fast",
          8,
          cache,
        ),
      ]);

      const revC = await mod.findCallSites(
        cwd,
        ["selectProject"],
        new Set(["apps/fast/lib/auth.ts", "apps/fast/commands/other.ts"]),
        "apps/fast",
        8,
        cache,
      );

      const searchLines = readFileSync(rgCallsLog, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean);
      expect(searchLines).toHaveLength(1);

      expect(
        revA.get("selectProject")?.map((s) => `${s.path}:${s.line}`),
      ).toEqual([
        "apps/fast/commands/auth.ts:1",
        "apps/fast/commands/auth.ts:5",
      ]);
      expect(
        revB.get("selectProject")?.map((s) => `${s.path}:${s.line}`),
      ).toEqual([
        "apps/fast/commands/other.ts:1",
        "apps/fast/commands/other.ts:2",
      ]);
      expect(
        revC.get("selectProject")?.map((s) => `${s.path}:${s.line}`),
      ).toEqual([
        "apps/fast/commands/auth.ts:1",
        "apps/fast/commands/auth.ts:5",
      ]);
    } finally {
      if (savedPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = savedPath;
    }
  });

  it("preserves distinct root file attribution in transitiveCallSites when two packages export the same symbol name", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "loupe-cs-same-name-"));
    mkdirSync(join(cwd, "packages/a/src"), { recursive: true });
    mkdirSync(join(cwd, "packages/b/src"), { recursive: true });
    writeFileSync(join(cwd, "packages/a/package.json"), '{"name":"@acme/a"}\n');
    writeFileSync(join(cwd, "packages/b/package.json"), '{"name":"@acme/b"}\n');
    writeFileSync(
      join(cwd, "packages/a/src/config.ts"),
      "export function parseConfig() { return 1; }\n",
    );
    writeFileSync(
      join(cwd, "packages/a/src/callerA.ts"),
      [
        'import { parseConfig } from "./config";',
        "export function runA() {",
        "  return parseConfig();",
        "}",
      ].join("\n"),
    );
    writeFileSync(
      join(cwd, "packages/b/src/config.ts"),
      "export function parseConfig() { return 2; }\n",
    );
    writeFileSync(
      join(cwd, "packages/b/src/callerB.ts"),
      [
        'import { parseConfig } from "./config";',
        "export function runB() {",
        "  return parseConfig();",
        "}",
      ].join("\n"),
    );

    const groups = await transitiveCallSites(
      cwd,
      [
        { name: "parseConfig", file: "packages/a/src/config.ts" },
        { name: "parseConfig", file: "packages/b/src/config.ts" },
      ],
      new Set(["packages/a/src/config.ts", "packages/b/src/config.ts"]),
    );

    const groupA = groups.find(
      (g) => !g.via && g.root?.file === "packages/a/src/config.ts",
    );
    const groupB = groups.find(
      (g) => !g.via && g.root?.file === "packages/b/src/config.ts",
    );
    expect(groupA?.root).toEqual({
      name: "parseConfig",
      file: "packages/a/src/config.ts",
    });
    expect(groupA?.sites.map((s) => s.path)).toEqual([
      "packages/a/src/callerA.ts",
    ]);
    expect(groupB?.root).toEqual({
      name: "parseConfig",
      file: "packages/b/src/config.ts",
    });
    expect(groupB?.sites.map((s) => s.path)).toEqual([
      "packages/b/src/callerB.ts",
    ]);
  });

  it("caps renderCallSites output length, excludes generated dirs, bounds hop frontier, and enforces runSearchAsync timeout/maxBytes", async () => {
    // 1. renderCallSites char cap
    const largeGroups = Array.from({ length: 40 }, (_, i) => ({
      name: `exportedSymbol${i}`,
      sites: Array.from({ length: 5 }, (_, j) => ({
        path: `packages/app/src/caller_${i}_${j}.ts`,
        line: j + 1,
        text: `return exportedSymbol${i}(${"arg,".repeat(25)});`,
      })),
    }));
    const renderedMidGroup = renderCallSites(largeGroups, "", 600);
    expect(renderedMidGroup.length).toBeLessThanOrEqual(600);
    expect(renderedMidGroup).toContain("truncated");
    const renderedBetweenGroups = renderCallSites(largeGroups, "", 1500);
    expect(renderedBetweenGroups.length).toBeLessThanOrEqual(1500);
    expect(renderedBetweenGroups).toContain("omitted");

    // 2. Excludes .next, .venv, vendor, .turbo, out, .worktrees
    const cwd = mkdtempSync(join(tmpdir(), "loupe-cs-exclude-"));
    mkdirSync(join(cwd, "src"), { recursive: true });
    writeFileSync(join(cwd, "package.json"), '{"name":"@acme/excl"}\n');
    writeFileSync(
      join(cwd, "src/def.ts"),
      "export function secretTarget() { return 1; }\n",
    );
    writeFileSync(
      join(cwd, "src/real.ts"),
      'import { secretTarget } from "./def";\nexport function useReal() { return secretTarget(); }\n',
    );
    for (const dir of [
      ".next",
      ".venv",
      "vendor",
      ".turbo",
      "out",
      ".worktrees",
    ]) {
      mkdirSync(join(cwd, dir), { recursive: true });
      writeFileSync(
        join(cwd, dir, "ignored.ts"),
        "export function noisy() { return secretTarget(); }\n",
      );
    }
    const found = await findCallSites(
      cwd,
      ["secretTarget"],
      new Set(["src/def.ts"]),
      ".",
    );
    const paths = (found.get("secretTarget") ?? []).map((s) => s.path);
    expect(paths.every((p) => p === "src/real.ts")).toBe(true);
    expect(paths.length).toBeGreaterThan(0);

    // 3. Frontier cap per hop (<= 30 next-hop symbols even if 35 callers exist)
    const hopCwd = mkdtempSync(join(tmpdir(), "loupe-cs-frontier-"));
    mkdirSync(join(hopCwd, "src"), { recursive: true });
    writeFileSync(join(hopCwd, "package.json"), '{"name":"@acme/hop"}\n');
    writeFileSync(
      join(hopCwd, "src/root.ts"),
      "export function rootFn() { return 1; }\n",
    );
    const wrappers: string[] = ['import { rootFn } from "./root";'];
    const leafCalls: string[] = [];
    for (let i = 0; i < 35; i++) {
      wrappers.push(`export function wrapFn${i}() { return rootFn(); }`);
      leafCalls.push(`wrapFn${i}();`);
    }
    writeFileSync(join(hopCwd, "src/wrappers.ts"), `${wrappers.join("\n")}\n`);
    writeFileSync(
      join(hopCwd, "src/leaf.ts"),
      `import * as w from "./wrappers";\n${leafCalls.map((c) => `export function run${c.replace(/\W+/g, "")}() { return ${c} }`).join("\n")}\n`,
    );
    const hopGroups = await transitiveCallSites(
      hopCwd,
      [{ name: "rootFn", file: "src/root.ts" }],
      new Set(["src/root.ts"]),
    );
    // Hop 0 has 1 group (rootFn), hop 1 is capped at <= 30 frontier symbols.
    const hop1Groups = hopGroups.filter((g) => g.via?.uses === "rootFn");
    expect(hop1Groups.length).toBeLessThanOrEqual(30);

    // 4. runSearchAsync timeout and early SIGTERM on maxBytes
    const timedOut = await runSearchAsync(
      "node",
      ["-e", "setTimeout(() => {}, 5000)"],
      hopCwd,
      { timeoutMs: 120 },
    );
    expect(timedOut).toEqual({ ok: false, stdout: "" });

    const truncated = await runSearchAsync(
      "node",
      [
        "-e",
        'for (let i = 0; i < 5000; i++) require("node:fs").writeSync(1, "line-" + i + "-" + "x".repeat(80) + "\\n");',
      ],
      hopCwd,
      { maxBytes: 1024, timeoutMs: 5_000 },
    );
    expect(truncated.ok).toBe(true);
    expect(truncated.stdout.length).toBeGreaterThan(0);
    expect(truncated.stdout.length).toBeLessThanOrEqual(1024);
  });

  it("filters import lines and declaring-package hits before perNameCap so hop-1 and cross-package callers are not starved", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "loupe-cs-cap-"));
    mkdirSync(join(cwd, "packages/alpha/src"), { recursive: true });
    mkdirSync(join(cwd, "packages/beta/src"), { recursive: true });
    writeFileSync(
      join(cwd, "packages/alpha/package.json"),
      '{"name":"@acme/alpha"}\n',
    );
    writeFileSync(
      join(cwd, "packages/beta/package.json"),
      '{"name":"@acme/beta"}\n',
    );
    writeFileSync(
      join(cwd, "packages/alpha/src/def.ts"),
      "export function sharedHelper(x: number) { return x + 1; }\n",
    );
    // 14 import-only files in packages/alpha that sort alphabetically before
    // z_real_caller.ts and packages/beta, verifying import lines do not consume
    // perNameCap (12) and declaring-package hits do not starve sibling packages.
    for (let i = 0; i < 14; i++) {
      const pad = String(i).padStart(2, "0");
      writeFileSync(
        join(cwd, `packages/alpha/src/a_${pad}_import_only.ts`),
        `import { sharedHelper } from "./def";\nexport const marker${pad} = ${i};\n`,
      );
    }
    writeFileSync(
      join(cwd, "packages/alpha/src/z_real_caller.ts"),
      [
        'import { sharedHelper } from "./def";',
        "export function runAlpha() {",
        "  return sharedHelper(1);",
        "}",
      ].join("\n"),
    );
    writeFileSync(
      join(cwd, "packages/beta/src/consumer.ts"),
      [
        'import { sharedHelper } from "@acme/alpha";',
        "export function runBeta() {",
        "  return sharedHelper(2);",
        "}",
      ].join("\n"),
    );

    const groups = await transitiveCallSites(
      cwd,
      [{ name: "sharedHelper", file: "packages/alpha/src/def.ts" }],
      new Set(["packages/alpha/src/def.ts"]),
    );
    const rootGroup = groups.find(
      (g) => g.name === "sharedHelper" && g.via === undefined,
    );
    const paths = (rootGroup?.sites ?? []).map((s) => s.path);
    expect(paths).toContain("packages/alpha/src/z_real_caller.ts");
    expect(paths).toContain("packages/beta/src/consumer.ts");
  });

  it("finds same-package generic-method callers and cross-package subpath barrel callers for aliased default classes", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "loupe-cs-default-alias-"));
    mkdirSync(join(cwd, "packages/a/src"), { recursive: true });
    mkdirSync(join(cwd, "packages/b/src"), { recursive: true });
    mkdirSync(join(cwd, "node_modules"), { recursive: true });
    writeFileSync(
      join(cwd, "packages/a/package.json"),
      JSON.stringify({
        name: "pkg-a",
        exports: {
          "./feature": "./src/feature.ts",
          "./other": "./src/other.ts",
        },
      }),
    );
    writeFileSync(
      join(cwd, "packages/b/package.json"),
      JSON.stringify({ name: "pkg-b" }),
    );
    writeFileSync(
      join(cwd, "packages/a/src/billing.ts"),
      [
        "export class Foo {",
        "  run() {",
        "    return 42;",
        "  }",
        "}",
        "export { Foo as default, Foo as Bar };",
      ].join("\n"),
    );
    writeFileSync(
      join(cwd, "packages/a/src/feature.ts"),
      'export { default } from "./billing";\n',
    );
    writeFileSync(
      join(cwd, "packages/a/src/other.ts"),
      "export default class Other {\n  run() {\n    return 0;\n  }\n}\n",
    );
    writeFileSync(
      join(cwd, "packages/a/src/local-caller.ts"),
      [
        'import Invoice from "./billing";',
        "export function triggerLocal() {",
        "  return new Invoice().run();",
        "}",
      ].join("\n"),
    );
    writeFileSync(
      join(cwd, "packages/b/src/subpath-caller.ts"),
      [
        'import BillingInvoice from "pkg-a/feature";',
        "export function triggerSubpath() {",
        "  return new BillingInvoice().run();",
        "}",
      ].join("\n"),
    );
    writeFileSync(
      join(cwd, "packages/b/src/unrelated-subpath-caller.ts"),
      [
        'import Other from "pkg-a/other";',
        "export function triggerOther() {",
        "  return new Other().run();",
        "}",
      ].join("\n"),
    );
    // Link packages/a under node_modules/pkg-a so createRequire resolves "pkg-a/feature" and "pkg-a/other".
    const { symlinkSync } = await import("node:fs");
    symlinkSync(
      join(cwd, "packages/a"),
      join(cwd, "node_modules/pkg-a"),
      "dir",
    );

    const exported = changedExports(
      [
        {
          path: "packages/a/src/billing.ts",
          patch: [
            "@@ -2,3 +2,3 @@",
            "   run() {",
            "-    return 1;",
            "+    return 42;",
            "   }",
          ].join("\n"),
        },
      ],
      undefined,
      { workdir: cwd },
    );
    expect(exported.some((e) => e.name === "Foo.run" && e.defaultClass)).toBe(
      true,
    );

    const groups = await transitiveCallSites(
      cwd,
      exported,
      new Set(["packages/a/src/billing.ts"]),
    );
    const locations = groups.flatMap((g) =>
      g.sites.map((s) => `${s.path}:${s.line}`),
    );
    expect(locations).toContain("packages/a/src/local-caller.ts:3");
    expect(locations).toContain("packages/b/src/subpath-caller.ts:3");
    expect(locations).not.toContain(
      "packages/b/src/unrelated-subpath-caller.ts:3",
    );
  });

  it("handles root-package default barrels, renamed re-export chains, and #imports without package-wide leakage", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "loupe-cs-root-reexport-"));
    mkdirSync(join(cwd, "src"), { recursive: true });
    writeFileSync(
      join(cwd, "package.json"),
      JSON.stringify({
        name: "root-pkg",
        imports: {
          "#other": "./src/other.ts",
        },
      }),
    );
    writeFileSync(
      join(cwd, "src/billing.ts"),
      [
        "export class Foo {",
        "  run() {",
        "    return 99;",
        "  }",
        "}",
        "export { Foo as default, Foo as Bar };",
      ].join("\n"),
    );
    writeFileSync(
      join(cwd, "src/other.ts"),
      "export default class Other {\n  run() {\n    return 0;\n  }\n}\n",
    );
    writeFileSync(
      join(cwd, "src/hop1.ts"),
      'export { default as Invoice } from "./billing";\n',
    );
    writeFileSync(
      join(cwd, "src/hop2.ts"),
      'export { Invoice as Wrapped } from "./hop1";\n',
    );
    writeFileSync(
      join(cwd, "src/hop3.ts"),
      'export { Wrapped as Renamed } from "./hop2";\n',
    );
    writeFileSync(
      join(cwd, "src/hop4.ts"),
      'export { Renamed as FinalInvoice } from "./hop3";\n',
    );
    writeFileSync(
      join(cwd, "src/hop5.ts"),
      'import { FinalInvoice } from "./hop4";\nexport default FinalInvoice;\n',
    );
    writeFileSync(
      join(cwd, "src/chain-caller.ts"),
      [
        'import Billing from "./hop5";',
        "export function triggerChain() {",
        "  return new Billing().run();",
        "}",
      ].join("\n"),
    );
    writeFileSync(
      join(cwd, "src/hash-caller.ts"),
      [
        'import Other from "#other";',
        "export function triggerHash() {",
        "  return new Other().run();",
        "}",
      ].join("\n"),
    );

    const exported = changedExports(
      [
        {
          path: "src/billing.ts",
          patch: [
            "@@ -2,3 +2,3 @@",
            "   run() {",
            "-    return 1;",
            "+    return 99;",
            "   }",
          ].join("\n"),
        },
      ],
      undefined,
      { workdir: cwd },
    );
    const groups = await transitiveCallSites(
      cwd,
      exported,
      new Set(["src/billing.ts"]),
    );
    const locations = groups.flatMap((g) =>
      g.sites.map((s) => `${s.path}:${s.line}`),
    );
    expect(locations).toContain("src/chain-caller.ts:3");
    expect(locations).not.toContain("src/hash-caller.ts:3");
  });

  it("handles hoisted imports, .js->.ts ESM specifiers, dotted dist stems, and avoids false matches on star or non-default re-exports", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "loupe-reexport-precision-"));
    mkdirSync(join(cwd, "src"), { recursive: true });
    mkdirSync(join(cwd, "dist"), { recursive: true });
    writeFileSync(
      join(cwd, "package.json"),
      JSON.stringify({
        name: "precision-pkg",
        exports: {
          "./feature": "./dist/feature.client.js",
        },
      }),
    );
    writeFileSync(
      join(cwd, "src/billing.ts"),
      [
        "export class Foo {",
        "  run() {",
        "    return 42;",
        "  }",
        "}",
        "export { Foo as default, Foo as Bar };",
        "export class Other {",
        "  run() {",
        "    return 0;",
        "  }",
        "}",
      ].join("\n"),
    );
    writeFileSync(
      join(cwd, "src/unrelated.ts"),
      "export default class Unrelated {\n  run() {\n    return 7;\n  }\n}\n",
    );
    writeFileSync(
      join(cwd, "src/hoisted-barrel.ts"),
      [
        "export default LocalBilling;",
        'import LocalBilling from "./billing.js";',
      ].join("\n"),
    );
    writeFileSync(
      join(cwd, "dist/feature.client.js"),
      "module.exports = {};\n",
    );
    writeFileSync(
      join(cwd, "src/feature.client.ts"),
      'export { default } from "./hoisted-barrel.js";\n',
    );
    writeFileSync(
      join(cwd, "src/star-mid.ts"),
      'export { default as TargetInvoice } from "./billing.js";\n',
    );
    writeFileSync(
      join(cwd, "src/star-barrel.ts"),
      [
        'export * from "./unrelated.js";',
        'export\t* from "./star-mid.js";',
      ].join("\n"),
    );
    writeFileSync(
      join(cwd, "src/star-entry.ts"),
      'export { TargetInvoice as default } from "./star-barrel.js";\n',
    );
    writeFileSync(
      join(cwd, "src/named-default-barrel.ts"),
      'export { Foo as default } from "./billing.js";\n',
    );
    writeFileSync(
      join(cwd, "src/wrong-export-barrel.ts"),
      'export { Other as default } from "./billing.js";\n',
    );
    writeFileSync(
      join(cwd, "src/caller-named-default.ts"),
      [
        'import Billing from "./named-default-barrel.js";',
        "export function callNamedDefault() {",
        "  return new Billing().run();",
        "}",
      ].join("\n"),
    );
    writeFileSync(
      join(cwd, "src/caller-dotted.ts"),
      [
        'import Billing from "precision-pkg/feature";',
        "export function callDotted() {",
        "  return new Billing().run();",
        "}",
      ].join("\n"),
    );
    writeFileSync(
      join(cwd, "src/caller-star.ts"),
      [
        'import Billing from "./star-entry.js";',
        "export function callStar() {",
        "  return new Billing().run();",
        "}",
      ].join("\n"),
    );
    writeFileSync(
      join(cwd, "src/caller-wrong.ts"),
      [
        'import OtherThing from "./wrong-export-barrel.js";',
        "export function callWrong() {",
        "  return new OtherThing().run();",
        "}",
      ].join("\n"),
    );
    writeFileSync(
      join(cwd, "src/caller-unrelated.ts"),
      [
        'import UnrelatedThing from "./unrelated.js";',
        "export function callUnrelated() {",
        "  return new UnrelatedThing().run();",
        "}",
      ].join("\n"),
    );

    const exported = changedExports(
      [
        {
          path: "src/billing.ts",
          patch: [
            "@@ -2,3 +2,3 @@",
            "   run() {",
            "-    return 1;",
            "+    return 42;",
            "   }",
          ].join("\n"),
        },
      ],
      undefined,
      { workdir: cwd },
    );
    const groups = await transitiveCallSites(
      cwd,
      exported,
      new Set(["src/billing.ts"]),
    );
    const locations = groups.flatMap((g) =>
      g.sites.map((s) => `${s.path}:${s.line}`),
    );
    expect(locations).toContain("src/caller-dotted.ts:3");
    expect(locations).toContain("src/caller-star.ts:3");
    expect(locations).toContain("src/caller-named-default.ts:3");
    expect(locations).not.toContain("src/caller-wrong.ts:3");
    expect(locations).not.toContain("src/caller-unrelated.ts:3");
  });

  it("retains enclosing export when a body deletion is immediately followed by an addition in the next declaration", () => {
    const cwd = mkdtempSync(join(tmpdir(), "loupe-mixed-hunk-del-"));
    mkdirSync(join(cwd, "src"), { recursive: true });
    writeFileSync(
      join(cwd, "src/math.ts"),
      [
        "export const computeTotal = (a: number, b: number) =>",
        "  a + b",
        "export const addedHelper = () => 1;",
        "export function trailing() {",
        "  return 2;",
        "}",
      ].join("\n"),
    );
    const patch = [
      "@@ -1,8 +1,6 @@",
      " export const computeTotal = (a: number, b: number) =>",
      "   a + b",
      "-  + 10",
      "+export const addedHelper = () => 1;",
      " export function trailing() {",
      "-  const dead = 0;",
      "   return 2;",
      " }",
    ].join("\n");
    const exported = changedExports(
      [{ path: "src/math.ts", patch }],
      undefined,
      { workdir: cwd },
    );
    expect(exported.map((e) => e.name).sort()).toEqual([
      "addedHelper",
      "computeTotal",
      "trailing",
    ]);
  });
});

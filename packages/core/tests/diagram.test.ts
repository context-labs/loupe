import { describe, expect, it } from "vitest";

import type { CallSite, ChangedExport } from "../src/callsites";
import type { DiffFile } from "../src/diff";
import type { FileHotspot } from "../src/hotspots";
import type { Finding } from "../src/types";
import { exportCallSiteKey } from "../src/prompt";
import {
  buildBlastRadiusDiagram,
  renderBlastRadiusDrawer,
  sanitizeMermaidLabel,
} from "../src/diagram";

function makeFile(path: string, addedLines = 2): DiffFile {
  const body = Array.from({ length: addedLines }, (_, i) => `+line ${i}`).join(
    "\n",
  );
  return {
    path,
    patch: `@@ -1,1 +1,${addedLines} @@\n${body}`,
  };
}

function makeFinding(
  path: string,
  severity: Finding["severity"],
  line = 10,
): Finding {
  return {
    path,
    line,
    severity,
    body: `Finding in ${path}`,
  };
}

function makeHotspot(
  path: string,
  risk: FileHotspot["risk"],
  score = 12,
): FileHotspot {
  return {
    path,
    commits: 10,
    fixCommits: risk === "high" ? 4 : risk === "elevated" ? 2 : 0,
    revertCommits: 0,
    fixRatio: risk === "high" ? 0.4 : 0.2,
    score,
    risk,
    recentFixSubjects: ["fix: edge case"],
  };
}

describe("sanitizeMermaidLabel", () => {
  it("strips unsafe Mermaid syntax delimiters, normalizes whitespace, and converts quotes", () => {
    const raw = 'app/(auth)/[id]/route.ts\n\t"foo" <script>#1`code`{a}|b;c';
    const clean = sanitizeMermaidLabel(raw);
    expect(clean).toBe("app/auth/id/route.ts 'foo' script1codeabc");
    expect(clean).not.toMatch(/["<>#`{}[\]()|;\r\n\t]/);
  });

  it("truncates cleanly when maxChars is set", () => {
    expect(sanitizeMermaidLabel("packages/core/src/diagram.ts", 15)).toBe(
      "packages/cor...",
    );
    expect(sanitizeMermaidLabel("abcde", 3)).toBe("abc");
    expect(sanitizeMermaidLabel("abcde", 0)).toBe("");
    expect(sanitizeMermaidLabel("short", 20)).toBe("short");
  });
});

describe("buildBlastRadiusDiagram", () => {
  it("returns undefined for empty or trivial PRs (<4 files, 0 callers, 0 high/elevated hotspots)", () => {
    expect(buildBlastRadiusDiagram({ files: [] })).toBeUndefined();

    expect(
      buildBlastRadiusDiagram({
        files: [
          makeFile("src/a.ts"),
          makeFile("src/b.ts"),
          makeFile("src/c.ts"),
        ],
        findings: [makeFinding("src/a.ts", "blocker")],
        hotspots: [makeHotspot("src/a.ts", "normal", 2)],
      }),
    ).toBeUndefined();
  });

  it("renders for <4 files when a downstream caller or elevated/high hotspot exists", () => {
    const withCaller = buildBlastRadiusDiagram({
      files: [makeFile("src/auth.ts")],
      changedExports: [{ name: "verifyToken", file: "src/auth.ts" }],
      callSites: new Map<string, readonly CallSite[]>([
        [
          "verifyToken",
          [{ path: "src/middleware.ts", line: 14, text: "verifyToken(req)" }],
        ],
      ]),
    });
    expect(withCaller).toBeDefined();
    expect(withCaller?.stats).toEqual({
      changedFiles: 1,
      callerFiles: 1,
      highHotspots: 0,
      blockerFiles: 0,
    });
    expect(withCaller?.shouldAutoOpen).toBe(false);
    expect(withCaller?.summaryLabel).toBe(
      "Blast radius map · 1 file · 1 caller",
    );
    expect(withCaller?.mermaid).toContain(
      'subgraph callers["Downstream callers"]',
    );
    expect(withCaller?.mermaid).toContain('f0 -->|"verifyToken"| c0');

    const withHotspot = buildBlastRadiusDiagram({
      files: [makeFile("src/hot.ts")],
      hotspots: [makeHotspot("src/hot.ts", "elevated", 9)],
    });
    expect(withHotspot).toBeDefined();
    expect(withHotspot?.stats.highHotspots).toBe(1);
    expect(withHotspot?.summaryLabel).toBe(
      "Blast radius map · 1 file · 1 hotspot",
    );
  });

  it("auto-opens only when blockerFiles > 0 AND (callerFiles > 0 || highHotspots > 0)", () => {
    const blockerOnly = buildBlastRadiusDiagram({
      files: [
        makeFile("src/a.ts"),
        makeFile("src/b.ts"),
        makeFile("src/c.ts"),
        makeFile("src/d.ts"),
      ],
      findings: [makeFinding("src/a.ts", "blocker")],
    });
    expect(blockerOnly?.shouldAutoOpen).toBe(false);

    const blockerAndHotspot = buildBlastRadiusDiagram({
      files: [makeFile("src/a.ts"), makeFile("src/b.ts")],
      findings: [makeFinding("src/a.ts", "blocker")],
      hotspots: [makeHotspot("src/b.ts", "high", 20)],
    });
    expect(blockerAndHotspot?.shouldAutoOpen).toBe(true);

    const warningAndCaller = buildBlastRadiusDiagram({
      files: [makeFile("src/a.ts")],
      findings: [makeFinding("src/a.ts", "warning")],
      changedExports: [{ name: "run", file: "src/a.ts" }],
      callSites: new Map([
        ["run", [{ path: "src/cli.ts", line: 5, text: "run()" }]],
      ]),
    });
    expect(warningAndCaller?.shouldAutoOpen).toBe(false);
  });

  it("uses opaque node IDs and keeps special path characters syntax-safe", () => {
    const diagram = buildBlastRadiusDiagram({
      files: [
        makeFile("app/(marketing)/[slug]/page.tsx"),
        makeFile('app/api/"quoted"/route.ts'),
        makeFile("app/lib/<unsafe>|pipe;semi.ts"),
        makeFile("app/lib/clean.ts"),
      ],
      findings: [makeFinding("app/(marketing)/[slug]/page.tsx", "blocker")],
      changedExports: [
        { name: "loadPage", file: "app/(marketing)/[slug]/page.tsx" },
        { name: "renderMeta", file: "app/(marketing)/[slug]/page.tsx" },
        { name: "extraFn", file: "app/(marketing)/[slug]/page.tsx" },
      ],
      callSites: new Map<string, readonly CallSite[]>([
        [
          "loadPage",
          [
            { path: "app/(admin)/[id]/view.tsx", line: 12, text: "loadPage()" },
            // Caller inside the diff must be ignored as downstream caller.
            { path: "app/lib/clean.ts", line: 3, text: "loadPage()" },
          ],
        ],
        [
          "renderMeta",
          [
            {
              path: "app/(admin)/[id]/view.tsx",
              line: 20,
              text: "renderMeta()",
            },
          ],
        ],
        [
          "extraFn",
          [{ path: "app/(admin)/[id]/view.tsx", line: 30, text: "extraFn()" }],
        ],
      ]),
    });

    expect(diagram).toBeDefined();
    const mermaid = diagram!.mermaid;
    expect(mermaid).toContain("flowchart LR");
    expect(mermaid).toContain('f0["🔴 app/marketing/slug/page.tsx"]');
    expect(mermaid).toContain('c0["app/admin/id/view.tsx"]');
    expect(mermaid).toContain('f0 -->|"loadPage, renderMeta +1"| c0');
    // Caller inside diff is excluded from downstream callers.
    expect(diagram?.stats.callerFiles).toBe(1);
    // All node IDs are opaque alphanumeric tokens.
    expect(mermaid).not.toContain("(marketing)");
    expect(mermaid).not.toContain("[slug]");
    expect(mermaid).not.toContain("<unsafe>");
    expect(mermaid).not.toContain("\u2014");
  });

  it("enforces maxNodes budget and prioritizes blockers, warnings, hotspots, callers, and line delta", () => {
    const files: DiffFile[] = [
      makeFile("src/tiny-clean.ts", 1),
      makeFile("src/big-clean.ts", 80),
      makeFile("src/with-caller.ts", 2),
      makeFile("src/hotspot.ts", 2),
      makeFile("src/warning.ts", 2),
      makeFile("src/blocker.ts", 2),
      ...Array.from({ length: 10 }, (_, i) => makeFile(`src/extra-${i}.ts`, 3)),
    ];

    const changedExports: ChangedExport[] = [
      { name: "api", file: "src/with-caller.ts" },
    ];
    const callSites = new Map<string, readonly CallSite[]>([
      [
        "api",
        Array.from({ length: 7 }, (_, i) => ({
          path: `consumers/c${i}.ts`,
          line: 10,
          text: "api()",
        })),
      ],
    ]);

    const diagram = buildBlastRadiusDiagram({
      files,
      findings: [
        makeFinding("src/blocker.ts", "blocker"),
        makeFinding("src/warning.ts", "warning"),
      ],
      hotspots: [makeHotspot("src/hotspot.ts", "high", 25)],
      changedExports,
      callSites,
      maxNodes: 14,
    });

    expect(diagram).toBeDefined();
    const m = diagram!.mermaid;

    // 8 changed files + 1 overflow (g0) + 5 callers = 14 total nodes
    const changedNodes = m.match(/^\s+f\d+\["/gm) ?? [];
    const callerNodes = m.match(/^\s+c\d+\["/gm) ?? [];
    const overflowNodes = m.match(/^\s+g0\["/gm) ?? [];
    expect(changedNodes).toHaveLength(8);
    expect(callerNodes).toHaveLength(5);
    expect(overflowNodes).toHaveLength(1);
    expect(
      changedNodes.length + callerNodes.length + overflowNodes.length,
    ).toBe(14);

    // Priority ordering: f0=blocker, f1=warning, f2=hotspot, f3=with-caller, f4=big-clean
    expect(m).toContain('f0["🔴 src/blocker.ts"]');
    expect(m).toContain('f1["🟡 src/warning.ts"]');
    expect(m).toContain('f2["🔥 src/hotspot.ts"]');
    expect(m).toContain('f3["src/with-caller.ts"]');
    expect(m).toContain('f4["src/big-clean.ts"]');
    expect(m).toContain('g0["+8 more files"]');
    expect(m).toContain("class f0 blocker");
    expect(m).toContain("class f1 warning");
    expect(m).toContain("class f2 hotspot");
    expect(m).toContain("class c0,c1,c2,c3,c4 caller");
  });

  it("groups changed files by top-level package subgraphs (max 4) when there are no callers", () => {
    const diagram = buildBlastRadiusDiagram({
      files: [
        makeFile("packages/core/src/a.ts"),
        makeFile("packages/core/src/b.ts"),
        makeFile("packages/cli/src/index.ts"),
        makeFile("apps/web/src/page.tsx"),
        makeFile("docs/guide.md"),
        makeFile("scripts/release.ts"),
      ],
    });

    expect(diagram).toBeDefined();
    const m = diagram!.mermaid;
    expect(m).not.toContain('subgraph callers["Downstream callers"]');
    expect(m).toContain('subgraph pkg0["packages/core"]');
    expect(m).toContain('subgraph pkg3["Other files"]');
    const subgraphs = m.match(/^\s+subgraph /gm) ?? [];
    expect(subgraphs).toHaveLength(4);
    expect(diagram?.fallbackLines.length).toBeGreaterThan(0);
  });

  it("renders a valid collapsible drawer with open state, HTML-escaped summary, and fallback bullets", () => {
    const diagram = buildBlastRadiusDiagram({
      files: [makeFile("src/auth.ts"), makeFile("src/session.ts")],
      findings: [makeFinding("src/auth.ts", "blocker")],
      hotspots: [makeHotspot("src/auth.ts", "high", 18)],
      changedExports: [{ name: "checkAuth", file: "src/auth.ts" }],
      callSites: new Map([
        [
          "checkAuth",
          [{ path: "src/server.ts", line: 40, text: "checkAuth()" }],
        ],
      ]),
    });

    expect(diagram).toBeDefined();
    const drawer = renderBlastRadiusDrawer(diagram!);
    expect(drawer).toMatch(
      /^<details open>\n<summary>Blast radius map · 2 files · 1 caller · 1 hotspot<\/summary>/,
    );
    expect(drawer).toContain("```mermaid\nflowchart LR");
    expect(drawer).toContain("- **Findings**: 1 blocker across 1 file");
    expect(drawer).toContain("- **Hotspots**: `src/auth.ts`");
    expect(drawer).toContain(
      "- **Downstream callers**: `src/auth.ts` -> `src/server.ts` (`checkAuth`)",
    );
    expect(drawer).toMatch(/\n<\/details>$/);
    expect(drawer).not.toContain("\u2014");

    // Verify HTML escaping on custom summaryLabel
    const escaped = renderBlastRadiusDrawer({
      ...diagram!,
      shouldAutoOpen: false,
      summaryLabel: 'Map <a & "b">',
    });
    expect(escaped).toContain(
      "<details>\n<summary>Map &lt;a &amp; &quot;b&quot;&gt;</summary>",
    );
  });

  it("renders separate caller edges when callSites uses composite exportCallSiteKey(file, name) entries", () => {
    const diagram = buildBlastRadiusDiagram({
      files: [
        makeFile("packages/a/src/config.ts"),
        makeFile("packages/b/src/config.ts"),
      ],
      changedExports: [
        { name: "parseConfig", file: "packages/a/src/config.ts" },
        { name: "parseConfig", file: "packages/b/src/config.ts" },
      ],
      callSites: new Map<string, readonly CallSite[]>([
        [
          exportCallSiteKey("packages/a/src/config.ts", "parseConfig"),
          [
            {
              path: "packages/a/src/callerA.ts",
              line: 10,
              text: "parseConfig()",
            },
          ],
        ],
        [
          exportCallSiteKey("packages/b/src/config.ts", "parseConfig"),
          [
            {
              path: "packages/b/src/callerB.ts",
              line: 20,
              text: "parseConfig()",
            },
          ],
        ],
      ]),
    });

    expect(diagram).toBeDefined();
    expect(diagram?.stats.callerFiles).toBe(2);
    expect(diagram?.mermaid).toContain(
      'subgraph callers["Downstream callers"]',
    );
    expect(diagram?.mermaid).toContain('f0 -->|"parseConfig"| c0');
    expect(diagram?.mermaid).toContain('f1 -->|"parseConfig"| c1');
    expect(diagram?.mermaid).not.toContain('f0 -->|"parseConfig"| c1');
    expect(diagram?.mermaid).not.toContain('f1 -->|"parseConfig"| c0');
    const fallbackText = (diagram?.fallbackLines ?? []).join("\n");
    expect(fallbackText).toContain(
      "`packages/a/src/config.ts` -> `packages/a/src/callerA.ts` (`parseConfig`)",
    );
    expect(fallbackText).toContain(
      "`packages/b/src/config.ts` -> `packages/b/src/callerB.ts` (`parseConfig`)",
    );
    expect(fallbackText).not.toContain(
      "`packages/a/src/config.ts` -> `packages/b/src/callerB.ts`",
    );
    expect(fallbackText).not.toContain(
      "`packages/b/src/config.ts` -> `packages/a/src/callerA.ts`",
    );
  });
});

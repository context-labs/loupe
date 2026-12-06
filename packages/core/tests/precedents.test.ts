import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  loadPrecedentsFile,
  parsePrecedents,
  selectPrecedents,
} from "../src/precedents";

const SAMPLE_PRECEDENTS = [
  "# Team Review Precedents",
  "",
  "- Preamble rule: never flag generated protobuf files for style.",
  "",
  "## global",
  "- Always allow explicit `void` on fire-and-forget telemetry promises when logged.",
  "",
  "## *",
  "- Starred global precedent applies to every PR.",
  "",
  "## inference/apps/worker-images/**",
  "- Pin base images by SHA256 digest; floating tags are intentionally rejected.",
  "",
  "## **/*.mdx, **/*.md",
  "- Docs links may use site-root paths like `/guides/start`.",
  "",
  "## packages/billing/**/*.ts",
  "- Ledger writes use integer microcents, never floats.",
].join("\n");

describe("parsePrecedents", () => {
  it("parses preamble, global, star, single-glob, and comma-separated glob sections", () => {
    const sections = parsePrecedents(SAMPLE_PRECEDENTS);
    expect(sections).toHaveLength(6);
    expect(sections[0]).toEqual({
      scope: "global",
      globs: ["*"],
      global: true,
      body: "- Preamble rule: never flag generated protobuf files for style.",
    });
    expect(sections[1]?.global).toBe(true);
    expect(sections[2]?.global).toBe(true);
    expect(sections[3]).toEqual({
      scope: "inference/apps/worker-images/**",
      globs: ["inference/apps/worker-images/**"],
      global: false,
      body: "- Pin base images by SHA256 digest; floating tags are intentionally rejected.",
    });
    expect(sections[4]).toEqual({
      scope: "**/*.mdx, **/*.md",
      globs: ["**/*.mdx", "**/*.md"],
      global: false,
      body: "- Docs links may use site-root paths like `/guides/start`.",
    });
    expect(sections[5]?.globs).toEqual(["packages/billing/**/*.ts"]);
  });

  it("ignores bare H1 title before the first ## heading and ignores ## inside code fences", () => {
    const md = [
      "# Precedents",
      "",
      "## src/**",
      "- Keep helper inline.",
      "```md",
      "## not-a-section",
      "- inside fence",
      "```",
    ].join("\n");
    const sections = parsePrecedents(md);
    expect(sections).toHaveLength(1);
    expect(sections[0]?.scope).toBe("src/**");
    expect(sections[0]?.body).toContain("## not-a-section");
  });

  it("drops empty sections and strips optional backticks around globs", () => {
    const md = [
      "## empty/**",
      "",
      "## `src/**/*.ts`, `lib/**/*.ts`",
      "- Backticked globs work.",
    ].join("\n");
    const sections = parsePrecedents(md);
    expect(sections).toHaveLength(1);
    expect(sections[0]?.globs).toEqual(["src/**/*.ts", "lib/**/*.ts"]);
  });
});

describe("selectPrecedents", () => {
  it("includes global/* sections plus only sections matching changedPaths", () => {
    const selected = selectPrecedents(SAMPLE_PRECEDENTS, [
      "docs/getting-started.mdx",
      "packages/core/src/index.ts",
    ]);
    expect(selected).toContain("Preamble rule");
    expect(selected).toContain("fire-and-forget telemetry promises");
    expect(selected).toContain("Starred global precedent");
    expect(selected).toContain("Docs links may use site-root paths");
    expect(selected).not.toContain("Pin base images by SHA256 digest");
    expect(selected).not.toContain("integer microcents");
  });

  it("matches comma-separated globs on any listed glob", () => {
    const md = [
      "## **/*.mdx, **/*.md",
      "- Markdown rule.",
      "",
      "## src/**/*.sql",
      "- SQL rule.",
    ].join("\n");
    expect(selectPrecedents(md, ["README.md"])).toContain("Markdown rule.");
    expect(selectPrecedents(md, ["README.md"])).not.toContain("SQL rule.");
    expect(selectPrecedents(md, ["docs/page.mdx"])).toContain("Markdown rule.");
    expect(selectPrecedents(md, ["src/index.ts"])).toBe("");
  });

  it("bounds output cleanly to maxChars", () => {
    const longRule = `- ${"rule ".repeat(80)}`;
    const md = [
      "## global",
      longRule,
      "",
      "## src/**",
      longRule,
      "",
      "## src/a.ts",
      longRule,
    ].join("\n");
    const bounded = selectPrecedents(md, ["src/a.ts"], 250);
    expect(bounded.length).toBeLessThanOrEqual(250);
    expect(bounded).toContain("## global");
    expect(bounded).toContain("truncated");
  });

  it("returns empty string for zero/negative maxChars or empty input", () => {
    expect(selectPrecedents(SAMPLE_PRECEDENTS, ["a.ts"], 0)).toBe("");
    expect(selectPrecedents("   \n ", ["a.ts"])).toBe("");
  });
});

describe("loadPrecedentsFile", () => {
  it("loads and filters an in-workspace precedents file", () => {
    const dir = mkdtempSync(join(tmpdir(), "loupe-prec-"));
    writeFileSync(join(dir, "precedents.md"), SAMPLE_PRECEDENTS);
    const out = loadPrecedentsFile(dir, "precedents.md", [
      "packages/billing/ledger.ts",
    ]);
    expect(out).toContain("integer microcents");
    expect(out).toContain("Preamble rule");
    expect(out).not.toContain("Pin base images");
  });

  it("returns empty string without throwing when the file is missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "loupe-prec-missing-"));
    expect(loadPrecedentsFile(dir, "does-not-exist.md", ["a.ts"])).toBe("");
  });

  it("returns empty string on absolute path, ../ traversal, and outside symlink", () => {
    const dir = mkdtempSync(join(tmpdir(), "loupe-prec-root-"));
    const outside = mkdtempSync(join(tmpdir(), "loupe-prec-out-"));
    writeFileSync(join(outside, "secret.md"), "## global\n- secret");
    symlinkSync(join(outside, "secret.md"), join(dir, "escape.md"));

    expect(loadPrecedentsFile(dir, "/etc/passwd", ["a.ts"])).toBe("");
    expect(loadPrecedentsFile(dir, "../outside/secret.md", ["a.ts"])).toBe("");
    expect(loadPrecedentsFile(dir, "escape.md", ["a.ts"])).toBe("");
  });
});

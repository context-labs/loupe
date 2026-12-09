import { describe, expect, it } from "vitest";

import {
  enrichMarkdownCitations,
  formatAggregateAiAgentPromptDrawer,
  formatAiAgentPromptDrawer,
  formatReferencedCodeDrawers,
  stripLoupeDrawers,
  type AggregatePromptFinding,
  type CrossFilePermalink,
} from "../src/markdown-enrich";

const SHA40 = "0123456789abcdef0123456789abcdef01234567";
const BASE_OPTS = {
  owner: "acme",
  repo: "widget",
  headSha: SHA40,
  knownPaths: [
    "packages/core/src/auth.ts",
    "packages/core/src/billing.ts",
    "packages/a/src/index.ts",
    "packages/b/src/index.ts",
    "packages/web/app/users/[id]/page.tsx",
    "docker/Dockerfile",
  ],
} as const;

describe("enrichMarkdownCitations", () => {
  it("links exact paths, ./ and / prefixes, and unique basenames in backticks and prose", () => {
    const md = [
      "Check `packages/core/src/auth.ts:42` and `./packages/core/src/auth.ts:10-20`.",
      "Also see /packages/core/src/billing.ts:7 and billing.ts:12-18.",
      "Unique basename in backticks: `auth.ts#L5-L9` and `auth.ts#L3`.",
      "In parens (auth.ts:88), after comma,billing.ts:9, or brackets [billing.ts:4].",
      "Exact non-extension path: docker/Dockerfile:15 and `Dockerfile:15`.",
    ].join("\n");

    const { markdown } = enrichMarkdownCitations(md, BASE_OPTS);

    expect(markdown).toContain(
      `[\`packages/core/src/auth.ts:42\`](https://github.com/acme/widget/blob/${SHA40}/packages/core/src/auth.ts#L42)`,
    );
    expect(markdown).toContain(
      `[\`./packages/core/src/auth.ts:10-20\`](https://github.com/acme/widget/blob/${SHA40}/packages/core/src/auth.ts#L10-L20)`,
    );
    expect(markdown).toContain(
      `[\`/packages/core/src/billing.ts:7\`](https://github.com/acme/widget/blob/${SHA40}/packages/core/src/billing.ts#L7)`,
    );
    expect(markdown).toContain(
      `[\`billing.ts:12-18\`](https://github.com/acme/widget/blob/${SHA40}/packages/core/src/billing.ts#L12-L18)`,
    );
    expect(markdown).toContain(
      `[\`auth.ts#L5-L9\`](https://github.com/acme/widget/blob/${SHA40}/packages/core/src/auth.ts#L5-L9)`,
    );
    expect(markdown).toContain(
      `[\`auth.ts#L3\`](https://github.com/acme/widget/blob/${SHA40}/packages/core/src/auth.ts#L3)`,
    );
    expect(markdown).toContain(
      `([\`auth.ts:88\`](https://github.com/acme/widget/blob/${SHA40}/packages/core/src/auth.ts#L88))`,
    );
    expect(markdown).toContain(
      `,[\`billing.ts:9\`](https://github.com/acme/widget/blob/${SHA40}/packages/core/src/billing.ts#L9)`,
    );
    expect(markdown).toContain(
      `[[\`billing.ts:4\`](https://github.com/acme/widget/blob/${SHA40}/packages/core/src/billing.ts#L4)]`,
    );
    expect(markdown).toContain(
      `[\`docker/Dockerfile:15\`](https://github.com/acme/widget/blob/${SHA40}/docker/Dockerfile#L15)`,
    );
    expect(markdown).toContain(
      `[\`Dockerfile:15\`](https://github.com/acme/widget/blob/${SHA40}/docker/Dockerfile#L15)`,
    );
  });

  it("encodes bracketed path segments safely in blob URLs", () => {
    const md = "See `packages/web/app/users/[id]/page.tsx:14` for the loader.";
    const { markdown } = enrichMarkdownCitations(md, BASE_OPTS);
    expect(markdown).toBe(
      `See [\`packages/web/app/users/[id]/page.tsx:14\`](https://github.com/acme/widget/blob/${SHA40}/packages/web/app/users/%5Bid%5D/page.tsx#L14) for the loader.`,
    );
  });

  it("leaves ambiguous basenames and unknown paths completely untouched", () => {
    const md =
      "Ambiguous `index.ts:10`, index.ts:10, and unknown `missing.ts:5` or missing.ts:5. Disambiguated `a/src/index.ts:10` works.";
    const { markdown, crossFilePermalinks } = enrichMarkdownCitations(
      md,
      BASE_OPTS,
    );

    expect(markdown).toContain("Ambiguous `index.ts:10`, index.ts:10");
    expect(markdown).toContain("unknown `missing.ts:5` or missing.ts:5.");
    expect(markdown).toContain(
      `Disambiguated [\`a/src/index.ts:10\`](https://github.com/acme/widget/blob/${SHA40}/packages/a/src/index.ts#L10) works.`,
    );
    expect(crossFilePermalinks).toHaveLength(1);
    expect(crossFilePermalinks[0]?.path).toBe("packages/a/src/index.ts");
  });

  it("does not modify backtick/tilde code fences, existing links, raw URLs, HTML tags, or host:port", () => {
    const md = [
      "```ts",
      "// auth.ts:42 inside backtick fence",
      "`packages/core/src/auth.ts:42`",
      "```",
      "",
      "~~~diff",
      "+ packages/core/src/billing.ts:12",
      "~~~",
      "",
      "Existing link: [see `auth.ts:42`](https://example.com/custom) and [auth.ts:42](https://example.com/plain).",
      "Raw URL: https://github.com/acme/widget/blob/main/packages/core/src/auth.ts:42 and foo://auth.ts:12.",
      "Host port: http://localhost:8080 and api.internal:443 and localhost:3000.",
      'HTML tag: <a href="https://example.com">auth.ts:42</a> and <code>auth.ts:42</code> and <span data-ref="auth.ts:42">ok</span>.',
      "Inline code snippet with args: `run auth.ts:42 --strict`.",
      "Line-column compiler output: auth.ts:42:10 stays plain.",
      "Outside prose: auth.ts:42: missing await.",
    ].join("\n");

    const { markdown } = enrichMarkdownCitations(md, BASE_OPTS);

    expect(markdown).toContain("// auth.ts:42 inside backtick fence");
    expect(markdown).toContain("\n`packages/core/src/auth.ts:42`\n```");
    expect(markdown).toContain("+ packages/core/src/billing.ts:12");
    expect(markdown).toContain(
      "[see `auth.ts:42`](https://example.com/custom)",
    );
    expect(markdown).toContain("[auth.ts:42](https://example.com/plain)");
    expect(markdown).toContain(
      "https://github.com/acme/widget/blob/main/packages/core/src/auth.ts:42",
    );
    expect(markdown).toContain("foo://auth.ts:12");
    expect(markdown).toContain("http://localhost:8080 and api.internal:443");
    expect(markdown).toContain('<a href="https://example.com">auth.ts:42</a>');
    expect(markdown).toContain("<code>auth.ts:42</code>");
    expect(markdown).toContain('<span data-ref="auth.ts:42">ok</span>');
    expect(markdown).toContain("`run auth.ts:42 --strict`");
    expect(markdown).toContain("auth.ts:42:10 stays plain.");
    expect(markdown).toContain(
      `Outside prose: [\`auth.ts:42\`](https://github.com/acme/widget/blob/${SHA40}/packages/core/src/auth.ts#L42): missing await.`,
    );
  });

  it("does not modify citations inside 4-space indented code blocks or blockquoted fences", () => {
    const md = [
      "Indented code:",
      "",
      "    // auth.ts:42 in indented code block",
      "    const x = `packages/core/src/billing.ts:12`;",
      "",
      "> Blockquoted fence:",
      "> ~~~ts",
      "> // auth.ts:99 inside blockquoted tilde fence",
      "> ~~~",
      "> Outside quote fence: auth.ts:7",
    ].join("\n");

    const { markdown } = enrichMarkdownCitations(md, BASE_OPTS);

    expect(markdown).toContain("    // auth.ts:42 in indented code block");
    expect(markdown).toContain(
      "    const x = `packages/core/src/billing.ts:12`;",
    );
    expect(markdown).toContain(
      "> // auth.ts:99 inside blockquoted tilde fence",
    );
    expect(markdown).toContain(
      `> Outside quote fence: [\`auth.ts:7\`](https://github.com/acme/widget/blob/${SHA40}/packages/core/src/auth.ts#L7)`,
    );
  });

  it("ignores invalid line numbers and reversed ranges", () => {
    const md =
      "Bad: `auth.ts:0`, auth.ts:0, `auth.ts:25-10`, auth.ts:25-10, `auth.ts#L0`, `auth.ts#L20-L5`. Good: `auth.ts:10-25` and `auth.ts:10-10`.";
    const { markdown, crossFilePermalinks } = enrichMarkdownCitations(
      md,
      BASE_OPTS,
    );

    expect(markdown).toContain("`auth.ts:0`, auth.ts:0");
    expect(markdown).toContain("`auth.ts:25-10`, auth.ts:25-10");
    expect(markdown).toContain("`auth.ts#L0`, `auth.ts#L20-L5`");
    expect(markdown).toContain(
      `[\`auth.ts:10-25\`](https://github.com/acme/widget/blob/${SHA40}/packages/core/src/auth.ts#L10-L25)`,
    );
    expect(markdown).toContain(
      `[\`auth.ts:10-10\`](https://github.com/acme/widget/blob/${SHA40}/packages/core/src/auth.ts#L10-L10)`,
    );
    expect(crossFilePermalinks).toHaveLength(2);
  });

  it("collects cross-file permalinks excluding currentPath, requiring 40-char SHA, deduping, and capping", () => {
    const md = [
      "Current file: `packages/core/src/auth.ts:5`.",
      "Other 1: `billing.ts:10-20` and duplicate `packages/core/src/billing.ts#L10-L20`.",
      "Other 2: `a/src/index.ts:3`.",
      "Other 3 (beyond cap): `b/src/index.ts:8`.",
    ].join("\n");

    const res = enrichMarkdownCitations(md, {
      ...BASE_OPTS,
      currentPath: "packages/core/src/auth.ts",
    });

    expect(res.crossFilePermalinks).toEqual([
      {
        path: "packages/core/src/billing.ts",
        startLine: 10,
        endLine: 20,
        label: "packages/core/src/billing.ts:10-20",
        permalinkUrl: `https://github.com/acme/widget/blob/${SHA40}/packages/core/src/billing.ts#L10-L20`,
      },
      {
        path: "packages/a/src/index.ts",
        startLine: 3,
        label: "packages/a/src/index.ts:3",
        permalinkUrl: `https://github.com/acme/widget/blob/${SHA40}/packages/a/src/index.ts#L3`,
      },
    ]);

    // Still rewrites inline link for the 3rd file even though cards are capped at 2.
    expect(res.markdown).toContain(
      `[\`b/src/index.ts:8\`](https://github.com/acme/widget/blob/${SHA40}/packages/b/src/index.ts#L8)`,
    );

    // Short SHA: inline links still work, but crossFilePermalinks must stay empty.
    const shortSha = enrichMarkdownCitations(md, {
      ...BASE_OPTS,
      headSha: "0123456",
      currentPath: "packages/core/src/auth.ts",
    });
    expect(shortSha.crossFilePermalinks).toEqual([]);
    expect(shortSha.markdown).toContain(
      "[`billing.ts:10-20`](https://github.com/acme/widget/blob/0123456/packages/core/src/billing.ts#L10-L20)",
    );
  });
});

describe("formatReferencedCodeDrawers", () => {
  it("returns empty string when given no permalinks", () => {
    expect(formatReferencedCodeDrawers([])).toBe("");
  });

  it("renders standalone GitHub permalink drawers and escapes HTML in labels", () => {
    const permalinks: CrossFilePermalink[] = [
      {
        path: "src/<evil>&\"'.ts",
        startLine: 12,
        endLine: 18,
        label: "src/<evil>&\"'.ts:12-18",
        permalinkUrl: `https://github.com/acme/widget/blob/${SHA40}/src/a.ts#L12-L18`,
      },
      {
        path: "src/b.ts",
        startLine: 4,
        label: "src/b.ts:4",
        permalinkUrl: `https://github.com/acme/widget/blob/${SHA40}/src/b.ts#L4`,
      },
    ];

    const rendered = formatReferencedCodeDrawers(permalinks);
    expect(rendered).toBe(
      [
        "<details>",
        "<summary>Referenced code: <code>src/&lt;evil&gt;&amp;&quot;&#39;.ts:12-18</code></summary>",
        "",
        `https://github.com/acme/widget/blob/${SHA40}/src/a.ts#L12-L18`,
        "",
        "</details>",
        "",
        "<details>",
        "<summary>Referenced code: <code>src/b.ts:4</code></summary>",
        "",
        `https://github.com/acme/widget/blob/${SHA40}/src/b.ts#L4`,
        "",
        "</details>",
      ].join("\n"),
    );
  });
});

describe("formatAiAgentPromptDrawer", () => {
  it("formats a crisp finding prompt, strips loupe markers and suggestion blocks, and uses wider fences for triple backticks", () => {
    const drawer = formatAiAgentPromptDrawer({
      severity: "blocker",
      path: "packages/core/src/auth.ts",
      startLine: 40,
      line: 45,
      reviewerName: "security",
      title: "Skip HMAC check <!-- loupe:finding:abc --> on empty header",
      body: [
        "Empty signature headers bypass verification. <!-- loupe:fp:123 -->",
        "<!-- loupe:unclosed-marker",
        "```diff",
        "- if (!sig) return true;",
        "+ if (!sig) return false;",
        "```",
        "```suggestion",
        "if (!sig) return false;",
        "```",
        "<details><summary>Proof</summary>internal</details>",
        "**Fix:** Return false when the signature header is missing.",
      ].join("\n"),
      proof: {
        command: "bun test auth.test.ts <!-- loupe:proof -->",
        output: "FAIL",
      },
    });

    expect(drawer).toContain("<summary>Prompt for AI agent</summary>");
    // Body has ```diff, so the outer fence must be 4 backticks.
    expect(drawer).toContain("````text\n");
    expect(drawer).toContain("\n````\n\n</details>");
    expect(drawer).toContain("Location: packages/core/src/auth.ts:40-45");
    expect(drawer).toContain("Severity: blocker");
    expect(drawer).toContain("Reviewer: security");
    expect(drawer).toContain("Repro: `bun test auth.test.ts`");
    expect(drawer).toContain(
      "Verify the root cause in context, apply a minimal fix with regression tests, and confirm tests pass.",
    );
    expect(drawer).not.toMatch(/<!--\s*loupe:/i);
    expect(drawer).not.toContain("```suggestion");
    expect(drawer).not.toContain("<summary>Proof</summary>");
    // Diff snippet is kept for context.
    expect(drawer).toContain("```diff");
  });

  it("caps long bodies to 1200 chars", () => {
    const longBody = "x".repeat(2000);
    const drawer = formatAiAgentPromptDrawer({
      severity: "warning",
      path: "src/a.ts",
      line: 10,
      body: longBody,
    });
    expect(drawer).toContain(`${"x".repeat(1197)}...`);
    expect(drawer).not.toContain("x".repeat(1201));
  });
});

describe("formatAggregateAiAgentPromptDrawer", () => {
  it("returns empty string for zero findings", () => {
    expect(formatAggregateAiAgentPromptDrawer([])).toBe("");
  });

  it("sorts by severity, strips loupe markers, handles wider fences, and uses singular/plural summary", () => {
    const single = formatAggregateAiAgentPromptDrawer([
      {
        severity: "warning",
        reviewer: "code",
        path: "src/a.ts",
        line: 5,
        title: "Single issue",
      },
    ]);
    expect(single).toContain(
      "<summary>Prompt for AI agent (1 open finding)</summary>",
    );

    const findings: AggregatePromptFinding[] = [
      {
        severity: "nit",
        reviewer: "style",
        path: "src/c.ts",
        line: 9,
        title: "Minor cleanup <!-- loupe:marker -->",
        bodyBrief: "Contains ```triple``` ticks and <!-- loupe:raw",
      },
      {
        severity: "blocker",
        reviewer: "security",
        path: "src/a.ts",
        startLine: 10,
        line: 14,
        title: "Auth bypass",
        bodyBrief: "Reject empty tokens.",
        hasSuggestion: true,
        hasProof: true,
      },
      {
        severity: "warning",
        reviewer: "code",
        path: "src/b.ts",
        line: 22,
        title: "Missing await",
      },
    ];

    const drawer = formatAggregateAiAgentPromptDrawer(findings);
    expect(drawer).toContain(
      "<summary>Prompt for AI agent (3 open findings)</summary>",
    );
    expect(drawer).toContain("````text\n");
    expect(drawer).not.toMatch(/<!--\s*loupe:/i);

    const blockerIdx = drawer.indexOf(
      "1. [BLOCKER] src/a.ts:10-14 (security) - Auth bypass [suggestion, repro]",
    );
    const warningIdx = drawer.indexOf(
      "2. [WARNING] src/b.ts:22 (code) - Missing await",
    );
    const nitIdx = drawer.indexOf(
      "3. [NIT] src/c.ts:9 (style) - Minor cleanup",
    );
    expect(blockerIdx).toBeGreaterThan(-1);
    expect(warningIdx).toBeGreaterThan(blockerIdx);
    expect(nitIdx).toBeGreaterThan(warningIdx);
  });

  it("enforces maxChars cleanly with an omission notice", () => {
    const findings: AggregatePromptFinding[] = Array.from(
      { length: 20 },
      (_, idx) => ({
        severity: idx % 2 === 0 ? "blocker" : "warning",
        reviewer: "code",
        path: `packages/core/src/file-${idx}.ts`,
        line: idx + 1,
        title: `Finding number ${idx} with a descriptive title`,
        bodyBrief: "Detailed context explaining the trigger and expected fix.",
      }),
    );

    const maxChars = 500;
    const drawer = formatAggregateAiAgentPromptDrawer(findings, { maxChars });
    const match = /```text\n([\s\S]*?)\n```/.exec(drawer);
    expect(match).not.toBeNull();
    const payload = match?.[1] ?? "";
    expect(payload.length).toBeLessThanOrEqual(maxChars);
    expect(payload).toContain("omitted due to length limit.");
  });
});

describe("stripLoupeDrawers", () => {
  it("strips drawers cleanly even when fenced proof output contains literal </details>", () => {
    const md = [
      "Main finding explanation.",
      "",
      "<details>",
      "<summary>Verified repro (exit 1)</summary>",
      "",
      "```text",
      "Expected HTML:",
      "</details>",
      "Actual HTML: broken",
      "```",
      "",
      "</details>",
      "",
      "<details>",
      "<summary>Prompt for AI agent</summary>",
      "",
      "```text",
      "Fix it",
      "```",
      "",
      "</details>",
      "",
      "Trailing note stays intact.",
    ].join("\n");

    const stripped = stripLoupeDrawers(md);
    expect(stripped).toBe(
      "Main finding explanation.\n\nTrailing note stays intact.",
    );
    expect(stripped).not.toContain("Actual HTML");
    expect(stripped).not.toContain("Fix it");
  });
});

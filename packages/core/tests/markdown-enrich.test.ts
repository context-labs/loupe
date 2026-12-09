import { describe, expect, it } from "vitest";

import { normalizeFindingBody } from "../src/github";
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

  it("protects 4-backtick fences containing nested 3-backtick blocks while linking text after", () => {
    const md = [
      "````md",
      "Example snippet:",
      "```ts",
      "// auth.ts:42",
      "const ref = `packages/core/src/billing.ts:12`;",
      "```",
      "Still inside 4-backtick fence: auth.ts:99 and `auth.ts:100`",
      "````",
      "",
      "Outside after 4-backtick fence: `auth.ts:7` and billing.ts:8.",
    ].join("\n");

    const { markdown, crossFilePermalinks } = enrichMarkdownCitations(
      md,
      BASE_OPTS,
    );

    expect(markdown).toContain("// auth.ts:42");
    expect(markdown).toContain(
      "const ref = `packages/core/src/billing.ts:12`;",
    );
    expect(markdown).toContain(
      "Still inside 4-backtick fence: auth.ts:99 and `auth.ts:100`",
    );
    expect(markdown).toContain(
      `Outside after 4-backtick fence: [\`auth.ts:7\`](https://github.com/acme/widget/blob/${SHA40}/packages/core/src/auth.ts#L7) and [\`billing.ts:8\`](https://github.com/acme/widget/blob/${SHA40}/packages/core/src/billing.ts#L8).`,
    );
    expect(crossFilePermalinks).toHaveLength(2);
  });

  it("handles tilde fences inside nested blockquotes and links quote continuations", () => {
    const md = [
      "> > ~~~~md",
      "> > ~~~ts",
      "> > // auth.ts:42 inside nested blockquoted 4-tilde fence",
      "> > `billing.ts:12`",
      "> > ~~~",
      "> > Still fenced: auth.ts:55",
      "> > ~~~~",
      "> > First quote line auth.ts:7",
      "> >billing.ts:9 second quote line without space",
    ].join("\n");

    const { markdown } = enrichMarkdownCitations(md, BASE_OPTS);

    expect(markdown).toContain(
      "> > // auth.ts:42 inside nested blockquoted 4-tilde fence",
    );
    expect(markdown).toContain("> > `billing.ts:12`");
    expect(markdown).toContain("> > Still fenced: auth.ts:55");
    expect(markdown).toContain(
      `> > First quote line [\`auth.ts:7\`](https://github.com/acme/widget/blob/${SHA40}/packages/core/src/auth.ts#L7)`,
    );
    expect(markdown).toContain(
      `> >[\`billing.ts:9\`](https://github.com/acme/widget/blob/${SHA40}/packages/core/src/billing.ts#L9) second quote line without space`,
    );
  });

  it("protects tab-indented and list-nested indented code blocks while linking list prose", () => {
    const md = [
      "Tab-indented block:",
      "",
      "\t// auth.ts:42 in tab-indented code",
      "\t`billing.ts:10`",
      "",
      "- List item citing auth.ts:14 and `billing.ts:20`",
      "",
      "      // 6-space indented code inside list item: auth.ts:99",
      "      const p = `packages/core/src/auth.ts:88`;",
    ].join("\n");

    const { markdown } = enrichMarkdownCitations(md, BASE_OPTS);

    expect(markdown).toContain("\t// auth.ts:42 in tab-indented code");
    expect(markdown).toContain("\t`billing.ts:10`");
    expect(markdown).toContain(
      `- List item citing [\`auth.ts:14\`](https://github.com/acme/widget/blob/${SHA40}/packages/core/src/auth.ts#L14) and [\`billing.ts:20\`](https://github.com/acme/widget/blob/${SHA40}/packages/core/src/billing.ts#L20)`,
    );
    expect(markdown).toContain(
      "      // 6-space indented code inside list item: auth.ts:99",
    );
    expect(markdown).toContain(
      "      const p = `packages/core/src/auth.ts:88`;",
    );
  });

  it("leaves GFM autolinks, angle-bracket autolinks, and images untouched", () => {
    const md = [
      "Bare https: https://github.com/acme/widget/blob/main/packages/core/src/auth.ts:42",
      "Paren https: (https://github.com/acme/widget/blob/main/packages/core/src/billing.ts#L10-L20)",
      "Bare www: www.example.com/packages/core/src/auth.ts:42",
      "Angle autolinks: <https://example.com/auth.ts:42> and <foo://billing.ts:12>.",
      "Image: ![auth.ts:42](https://example.com/billing.ts:10.png)",
      "Prose after: auth.ts:5",
    ].join("\n");

    const { markdown, crossFilePermalinks } = enrichMarkdownCitations(
      md,
      BASE_OPTS,
    );

    expect(markdown).toContain(
      "Bare https: https://github.com/acme/widget/blob/main/packages/core/src/auth.ts:42",
    );
    expect(markdown).toContain(
      "Paren https: (https://github.com/acme/widget/blob/main/packages/core/src/billing.ts#L10-L20)",
    );
    expect(markdown).toContain(
      "Bare www: www.example.com/packages/core/src/auth.ts:42",
    );
    expect(markdown).toContain(
      "Angle autolinks: <https://example.com/auth.ts:42> and <foo://billing.ts:12>.",
    );
    expect(markdown).toContain(
      "Image: ![auth.ts:42](https://example.com/billing.ts:10.png)",
    );
    expect(markdown).toContain(
      `Prose after: [\`auth.ts:5\`](https://github.com/acme/widget/blob/${SHA40}/packages/core/src/auth.ts#L5)`,
    );
    expect(crossFilePermalinks).toHaveLength(1);
  });

  it("protects full, collapsed, shortcut, and image reference links plus definitions", () => {
    const md = [
      "Full ref: [see `auth.ts:42`][r1] and [billing.ts:10][r1].",
      "Collapsed ref: [auth.ts:42][].",
      "Shortcut ref: [billing.ts:12].",
      "Image ref: ![auth.ts:42][img1].",
      "Not a defined ref: [auth.ts:7].",
      "",
      '[r1]: https://example.com/auth.ts:42 "billing.ts:10"',
      "[auth.ts:42]: https://example.com/auth",
      "[billing.ts:12]: https://example.com/billing",
      "[img1]: https://example.com/auth.ts:99.png",
    ].join("\n");

    const { markdown, crossFilePermalinks } = enrichMarkdownCitations(
      md,
      BASE_OPTS,
    );

    expect(markdown).toContain(
      "Full ref: [see `auth.ts:42`][r1] and [billing.ts:10][r1].",
    );
    expect(markdown).toContain("Collapsed ref: [auth.ts:42][].");
    expect(markdown).toContain("Shortcut ref: [billing.ts:12].");
    expect(markdown).toContain("Image ref: ![auth.ts:42][img1].");
    expect(markdown).toContain(
      '[r1]: https://example.com/auth.ts:42 "billing.ts:10"',
    );
    expect(markdown).toContain("[auth.ts:42]: https://example.com/auth");
    expect(markdown).toContain(
      `Not a defined ref: [[\`auth.ts:7\`](https://github.com/acme/widget/blob/${SHA40}/packages/core/src/auth.ts#L7)].`,
    );
    expect(crossFilePermalinks).toHaveLength(1);
  });

  it("protects HTML blocks, comments, and inline code inside skipped HTML tags", () => {
    const md = [
      "<div>",
      "auth.ts:42 inside html block",
      "</div>",
      "",
      "<pre>",
      "billing.ts:10 inside pre block",
      "</pre>",
      "",
      "<!--",
      "auth.ts:99 inside multiline comment",
      "-->",
      "",
      'Inline skipped tags: <a href="https://example.com">`auth.ts:42`</a> and <code>`billing.ts:10`</code>.',
      "Double backticks stay plain: ``auth.ts:42``.",
      "Outside: **auth.ts:5**, *billing.ts:8*, and ~~a/src/index.ts:3~~.",
    ].join("\n");

    const { markdown } = enrichMarkdownCitations(md, BASE_OPTS);

    expect(markdown).toContain("auth.ts:42 inside html block");
    expect(markdown).toContain("billing.ts:10 inside pre block");
    expect(markdown).toContain("auth.ts:99 inside multiline comment");
    expect(markdown).toContain(
      '<a href="https://example.com">`auth.ts:42`</a>',
    );
    expect(markdown).toContain("<code>`billing.ts:10`</code>");
    expect(markdown).toContain("Double backticks stay plain: ``auth.ts:42``.");
    expect(markdown).toContain(
      `Outside: **[\`auth.ts:5\`](https://github.com/acme/widget/blob/${SHA40}/packages/core/src/auth.ts#L5)**, *[\`billing.ts:8\`](https://github.com/acme/widget/blob/${SHA40}/packages/core/src/billing.ts#L8)*, and ~~[\`a/src/index.ts:3\`](https://github.com/acme/widget/blob/${SHA40}/packages/a/src/index.ts#L3)~~.`,
    );
  });

  it("enriches citations inside GFM tables while protecting links, autolinks, and code snippets", () => {
    const md = [
      "| File | Details | Existing Link | Snippet |",
      "| --- | --- | --- | --- |",
      "| `packages/core/src/auth.ts:42` | See billing.ts:10-12 | [auth.ts:5](https://example.com) | `run auth.ts:42` |",
      "|auth.ts:7|Check **Dockerfile:15** and `Dockerfile:15`|https://github.com/acme/widget/blob/main/packages/core/src/auth.ts:42|`auth.ts:0`|",
    ].join("\n");

    const { markdown, crossFilePermalinks } = enrichMarkdownCitations(md, {
      ...BASE_OPTS,
      maxPermalinkCards: 5,
    });

    expect(markdown).toContain(
      `| [\`packages/core/src/auth.ts:42\`](https://github.com/acme/widget/blob/${SHA40}/packages/core/src/auth.ts#L42) | See [\`billing.ts:10-12\`](https://github.com/acme/widget/blob/${SHA40}/packages/core/src/billing.ts#L10-L12) | [auth.ts:5](https://example.com) | \`run auth.ts:42\` |`,
    );
    expect(markdown).toContain(
      `|[\`auth.ts:7\`](https://github.com/acme/widget/blob/${SHA40}/packages/core/src/auth.ts#L7)|Check **Dockerfile:15** and [\`Dockerfile:15\`](https://github.com/acme/widget/blob/${SHA40}/docker/Dockerfile#L15)|https://github.com/acme/widget/blob/main/packages/core/src/auth.ts:42|\`auth.ts:0\`|`,
    );
    expect(crossFilePermalinks).toHaveLength(4);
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

  it("preserves <details> inside fenced diff blocks while stripping real drawers and tilde suggestion blocks", () => {
    const drawer = formatAiAgentPromptDrawer({
      severity: "warning",
      path: "src/view.tsx",
      line: 20,
      body: [
        "Escape HTML inside summary:",
        "```diff",
        "- <details><summary>Old</summary>x</details>",
        "+ <details><summary>New</summary>y</details>",
        "```",
        "~~~suggestion",
        "return <details />;",
        "~~~",
        "<details>",
        "<summary>Verified repro (exit 1)</summary>",
        "",
        "```text",
        "</details>",
        "```",
        "",
        "</details>",
      ].join("\n"),
    });

    expect(drawer).toContain("- <details><summary>Old</summary>x</details>");
    expect(drawer).toContain("+ <details><summary>New</summary>y</details>");
    expect(drawer).not.toContain("~~~suggestion");
    expect(drawer).not.toContain("return <details />;");
    expect(drawer).not.toContain("Verified repro");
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

  it("does not strip Loupe-shaped <details> drawers inside fenced, 4-backtick, tilde, or indented code blocks", () => {
    const md = [
      "Code examples showing drawer markup:",
      "",
      "```html",
      "<details>",
      "<summary>Prompt for AI agent</summary>",
      "",
      "Inside 3-backtick fence",
      "",
      "</details>",
      "```",
      "",
      "````md",
      "```html",
      "<details>",
      "<summary>Verified repro (exit 1)</summary>",
      "",
      "Inside 4-backtick fence",
      "",
      "</details>",
      "```",
      "````",
      "",
      "~~~html",
      "<details>",
      "<summary>Referenced code: <code>src/a.ts:1</code></summary>",
      "",
      "Inside tilde fence",
      "",
      "</details>",
      "~~~",
      "",
      "    <details>",
      "    <summary>Prompt for AI agent</summary>",
      "    Inside indented code block",
      "    </details>",
      "",
      "<details>",
      "<summary>Prompt for AI agent</summary>",
      "",
      "```text",
      "Real drawer to strip",
      "```",
      "",
      "</details>",
    ].join("\n");

    const stripped = stripLoupeDrawers(md);
    expect(stripped).toContain("Inside 3-backtick fence");
    expect(stripped).toContain("Inside 4-backtick fence");
    expect(stripped).toContain("Inside tilde fence");
    expect(stripped).toContain("Inside indented code block");
    expect(stripped).not.toContain("Real drawer to strip");
  });

  it("handles 4-backtick fences, indented code, nested <details>, and immediate trailing text", () => {
    const md = [
      "Intro.",
      "",
      "<details>",
      "<summary>Prompt for AI agent</summary>",
      "",
      "````text",
      "```html",
      "</details>",
      "```",
      "````",
      "",
      "    </details>",
      "",
      "<details><summary>Inner note</summary>nested</details>",
      "",
      "</details>",
      "Immediate trailing text.",
      "",
      "<details>",
      "<summary>User custom drawer</summary>",
      "",
      "Keep me.",
      "",
      "</details>",
    ].join("\n");

    const stripped = stripLoupeDrawers(md);
    expect(stripped).toBe(
      [
        "Intro.",
        "",
        "Immediate trailing text.",
        "",
        "<details>",
        "<summary>User custom drawer</summary>",
        "",
        "Keep me.",
        "",
        "</details>",
      ].join("\n"),
    );
  });

  it("strips Loupe drawers nested inside indented list continuations while keeping user drawers and code", () => {
    const md = [
      "- item one",
      "  <details>",
      "  <summary>Prompt for AI agent</summary>",
      "  secret prompt",
      "  </details>",
      "",
      "1. item two",
      "",
      "   <details>",
      "   <summary>Referenced code: <code>a.ts:1</code></summary>",
      "",
      "   https://github.com/acme/widget/blob/main/a.ts#L1",
      "",
      "   </details>",
      "",
      "   <details>",
      "   <summary>User drawer</summary>",
      "   keep me",
      "   </details>",
      "",
      "   ```html",
      "   <details>",
      "   <summary>Prompt for AI agent</summary>",
      "   keep literal fence",
      "   </details>",
      "   ```",
    ].join("\n");

    const stripped = stripLoupeDrawers(md);
    expect(stripped).toContain("- item one");
    expect(stripped).toContain("1. item two");
    expect(stripped).not.toContain("secret prompt");
    expect(stripped).not.toContain("Referenced code");
    expect(stripped).toContain("User drawer");
    expect(stripped).toContain("keep me");
    expect(stripped).toContain("keep literal fence");
  });

  it("strips blockquoted Loupe drawers and keeps normalizeFindingBody stable", () => {
    const md = [
      "Real finding body.",
      "",
      "> <details>",
      "> <summary>Prompt for AI agent</summary>",
      ">",
      "> ```text",
      "> quoted prompt payload",
      "> ```",
      ">",
      "> </details>",
      "",
      "> <details>",
      "> <summary>User quote drawer</summary>",
      "> keep quoted user text",
      "> </details>",
    ].join("\n");

    const stripped = stripLoupeDrawers(md);
    expect(stripped).toContain("Real finding body.");
    expect(stripped).not.toContain("quoted prompt payload");
    expect(stripped).not.toContain("Prompt for AI agent");
    expect(stripped).toContain("keep quoted user text");

    const baseFinding = "Missing null check before dereferencing user.id.";
    const withQuotedDrawer = [
      baseFinding,
      "",
      "> <details>",
      "> <summary>Prompt for AI agent</summary>",
      "> Fix this review finding: extra prompt text",
      "> </details>",
    ].join("\n");
    expect(normalizeFindingBody(withQuotedDrawer)).toBe(
      normalizeFindingBody(baseFinding),
    );
  });
});

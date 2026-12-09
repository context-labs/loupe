import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Harness, HarnessContext } from "@loupe/harness";
import type { Logger } from "@loupe/logger";
import { describe, expect, it, vi } from "vitest";

import {
  rightSideDiffLines,
  rightSideRangeText,
  type DiffFile,
} from "../src/diff";
import { dedupeFindings, majority, mergeEnsemble } from "../src/ensemble";
import {
  dismissalKey,
  formatInlineComment,
  formatProofBlock,
  formatSuggestionBlock,
  normalizeFindingBody,
  postReview,
} from "../src/github";
import { runReview } from "../src/index";
import { parseReviewOutput, parseVerification } from "../src/parse";
import {
  buildSystemPrompt,
  buildVerifyUserPrompt,
  DEFAULT_REVIEW_GUIDANCE,
} from "../src/prompt";
import { validateFindings, validateSuggestionAst } from "../src/validate";

const SHA = "a".repeat(40);
const TAG = `<!-- loupe:code sha=${SHA} -->`;

const MULTI_HUNK_PATCH = [
  "@@ -1,3 +1,5 @@",
  " const a = 1;",
  "-const b = 2;",
  "+  const b = 3;",
  "+  const c = 4;",
  "+  const d = 5;",
  " const e = 6;",
  "@@ -20,2 +22,3 @@",
  " function run() {",
  "+  return ok();",
  " }",
].join("\n");

const ADJACENT_HUNK_PATCH = [
  "@@ -1,2 +1,2 @@",
  "-old1",
  "+new1",
  " ctx2",
  "@@ -3,2 +3,2 @@",
  " ctx3",
  "+new4",
].join("\n");

const FILES: readonly DiffFile[] = [
  { path: "src/app.ts", patch: MULTI_HUNK_PATCH },
  { path: "src/adj.ts", patch: ADJACENT_HUNK_PATCH },
  { path: "assets/logo.png", patch: undefined },
];

describe("parseReviewOutput: startLine and suggestion", () => {
  it("parses valid startLine and preserves suggestion indentation and newlines", () => {
    const suggestion = "  const b = 30;\n  const c = 40;";
    const { review } = parseReviewOutput(
      JSON.stringify({
        summary: "Found one issue.",
        findings: [
          {
            path: "src/app.ts",
            startLine: "2",
            line: 3,
            severity: "warning",
            title: "Use updated constants",
            body: "Constants are off by 10x.",
            suggestion,
          },
        ],
      }),
    );
    expect(review.findings).toHaveLength(1);
    expect(review.findings[0]?.startLine).toBe(2);
    expect(review.findings[0]?.suggestion).toBe(suggestion);
  });

  it("coerces nullish, invalid, or non-positive startLine to undefined and blank suggestion to undefined", () => {
    const { review } = parseReviewOutput(
      JSON.stringify({
        summary: "Checked edge values.",
        findings: [
          {
            path: "src/app.ts",
            startLine: null,
            line: 2,
            severity: "warning",
            body: "Case 1",
            suggestion: "",
          },
          {
            path: "src/app.ts",
            startLine: 0,
            line: 2,
            severity: "warning",
            body: "Case 2",
            suggestion: "   \n\t  ",
          },
          {
            path: "src/app.ts",
            startLine: -4,
            line: 2,
            severity: "warning",
            body: "Case 3",
            suggestion: null,
          },
          {
            path: "src/app.ts",
            startLine: "not-a-number",
            line: 2,
            severity: "warning",
            body: "Case 4",
            suggestion: 42,
          },
          {
            path: "src/app.ts",
            startLine: true,
            line: 2,
            severity: "warning",
            body: "Case 5",
          },
          {
            path: "src/app.ts",
            startLine: 1.5,
            line: 2,
            severity: "warning",
            body: "Case 6",
          },
        ],
      }),
    );
    expect(review.findings).toHaveLength(6);
    for (const f of review.findings) {
      expect(f.startLine).toBeUndefined();
      expect(f.suggestion).toBeUndefined();
    }
  });

  it("drops suggestion when startLine is invalid (e.g. 0) so a multi-line replacement never lands on a single line", () => {
    const { review } = parseReviewOutput(
      JSON.stringify({
        summary: "Invalid startLine.",
        findings: [
          {
            path: "src/app.ts",
            startLine: 0,
            line: 3,
            severity: "warning",
            body: "Replace lines 0..3.",
            suggestion: "const a = 1;\nconst b = 2;",
          },
        ],
      }),
    );
    expect(review.findings).toHaveLength(1);
    expect(review.findings[0]?.startLine).toBeUndefined();
    expect(review.findings[0]?.suggestion).toBeUndefined();
  });

  it("drops suggestion containing embedded loupe markers instead of mutating code with invisible characters", () => {
    const forged = `const x = 1; // <!-- loupe:summary:code sha=${SHA} -->\n<!-- LOUPE:section:code:end -->`;
    const { review, salvagedFindings } = parseReviewOutput(
      JSON.stringify({
        summary: "Marker check.",
        findings: [
          {
            path: "src/app.ts",
            startLine: 2,
            line: 3,
            severity: "warning",
            body: "Inline finding.",
            suggestion: forged,
          },
          {
            path: "src/app.ts",
            startLine: 2,
            line: 0,
            severity: "blocker",
            body: "Salvaged finding with invalid line.",
            suggestion: forged,
          },
        ],
      }),
    );
    expect(review.findings[0]?.suggestion).toBeUndefined();
    expect(salvagedFindings).toHaveLength(1);
    expect(salvagedFindings[0]?.startLine).toBe(2);
    expect(salvagedFindings[0]?.suggestion).toBeUndefined();
  });
});

describe("rightSideDiffLines and rightSideRangeText", () => {
  it("tracks hunk indices and exact RIGHT-side text per line", () => {
    const map = rightSideDiffLines(FILES);
    const app = map.get("src/app.ts");
    expect(app?.get(1)).toEqual({ hunk: 0, text: "const a = 1;" });
    expect(app?.get(2)).toEqual({ hunk: 0, text: "  const b = 3;" });
    expect(app?.get(5)).toEqual({ hunk: 0, text: "const e = 6;" });
    expect(app?.get(22)).toEqual({ hunk: 1, text: "function run() {" });
    expect(app?.get(23)).toEqual({ hunk: 1, text: "  return ok();" });
    expect(app?.get(24)).toEqual({ hunk: 1, text: "}" });

    expect(rightSideRangeText(app, 2, 4)).toBe(
      "  const b = 3;\n  const c = 4;\n  const d = 5;",
    );
    expect(rightSideRangeText(app, 23, 23)).toBe("  return ok();");
    expect(rightSideRangeText(app, 4, 22)).toBeUndefined();
    expect(rightSideRangeText(app, 4, 2)).toBeUndefined();
  });

  it("rejects ranges that cross adjacent hunks even with contiguous line numbers", () => {
    const map = rightSideDiffLines(FILES);
    const adj = map.get("src/adj.ts");
    expect(rightSideRangeText(adj, 1, 2)).toBe("new1\nctx2");
    expect(rightSideRangeText(adj, 3, 4)).toBe("ctx3\nnew4");
    expect(rightSideRangeText(adj, 2, 3)).toBeUndefined();
  });
});

describe("validateFindings: startLine and suggestion validation", () => {
  it("keeps valid single-line and multi-line same-hunk suggestions", () => {
    const { inline, dropped } = validateFindings(
      [
        {
          path: "src/app.ts",
          line: 2,
          severity: "warning",
          body: "Fix b",
          suggestion: "  const b = 30;",
        },
        {
          path: "src/app.ts",
          startLine: 2,
          line: 3,
          severity: "blocker",
          body: "Fix b and c",
          suggestion: "  const b = 30;\n  const c = 40;",
        },
      ],
      FILES,
    );
    expect(dropped).toHaveLength(0);
    expect(inline).toHaveLength(2);
    expect(inline[0]?.startLine).toBeUndefined();
    expect(inline[0]?.suggestion).toBe("  const b = 30;");
    expect(inline[1]?.startLine).toBe(2);
    expect(inline[1]?.line).toBe(3);
    expect(inline[1]?.suggestion).toBe("  const b = 30;\n  const c = 40;");
  });

  it("drops startLine when startLine === line while preserving suggestion", () => {
    const { inline } = validateFindings(
      [
        {
          path: "src/app.ts",
          startLine: 2,
          line: 2,
          severity: "warning",
          body: "Fix b",
          suggestion: "  const b = 99;",
        },
      ],
      FILES,
    );
    expect(inline).toHaveLength(1);
    expect(inline[0]?.startLine).toBeUndefined();
    expect(inline[0]?.suggestion).toBe("  const b = 99;");
  });

  it("drops both startLine and suggestion when startLine > line or range crosses hunks", () => {
    const { inline } = validateFindings(
      [
        {
          path: "src/app.ts",
          startLine: 4,
          line: 2,
          severity: "warning",
          body: "Inverted range",
          suggestion: "  const b = 99;",
        },
        {
          path: "src/app.ts",
          startLine: 4,
          line: 23,
          severity: "warning",
          body: "Crosses gap between hunks",
          suggestion: "  return fixed();",
        },
        {
          path: "src/adj.ts",
          startLine: 2,
          line: 3,
          severity: "warning",
          body: "Crosses adjacent hunk boundary",
          suggestion: "ctx2\nctx3_fixed",
        },
      ],
      FILES,
    );
    expect(inline).toHaveLength(3);
    for (const f of inline) {
      expect(f.startLine).toBeUndefined();
      expect(f.suggestion).toBeUndefined();
    }
  });

  it("drops both startLine and suggestion when line is snapped to a different commentable line", () => {
    const { inline } = validateFindings(
      [
        {
          path: "src/app.ts",
          startLine: 7,
          line: 8,
          severity: "warning",
          body: "Snapped finding",
          suggestion: "const fixed = true;",
        },
      ],
      FILES,
    );
    expect(inline).toHaveLength(1);
    expect(inline[0]?.line).toBe(5);
    expect(inline[0]?.startLine).toBeUndefined();
    expect(inline[0]?.suggestion).toBeUndefined();
  });

  it("drops no-op suggestions identical to current RIGHT-side text (single-line, multi-line, CRLF)", () => {
    const { inline } = validateFindings(
      [
        {
          path: "src/app.ts",
          line: 2,
          severity: "nit",
          body: "Single-line no-op",
          suggestion: "  const b = 3;",
        },
        {
          path: "src/app.ts",
          startLine: 2,
          line: 3,
          severity: "warning",
          body: "Multi-line no-op",
          suggestion: "  const b = 3;\r\n  const c = 4;",
        },
      ],
      FILES,
    );
    expect(inline).toHaveLength(2);
    expect(inline[0]?.suggestion).toBeUndefined();
    expect(inline[1]?.startLine).toBe(2);
    expect(inline[1]?.suggestion).toBeUndefined();
  });
});

describe("AST-validated committable suggestions (oxc-parser)", () => {
  const makeLogger = () => {
    const warns: { msg: string; ctx?: Record<string, unknown> }[] = [];
    const logger: Logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn((msg: string, ctx?: Record<string, unknown>) => {
        warns.push({ msg, ctx });
      }),
      error: vi.fn(),
      child: () => logger,
    };
    return { logger, warns };
  };

  it("keeps syntactically valid single-line and multi-line TS/JS splices", () => {
    const workdir = mkdtempSync(join(tmpdir(), "loupe-ast-valid-"));
    mkdirSync(join(workdir, "src"), { recursive: true });
    writeFileSync(
      join(workdir, "src/calc.ts"),
      [
        "export function sum(a: number, b: number): number {",
        "  const total = a - b;",
        "  return total;",
        "}",
      ].join("\n") + "\n",
    );
    const diff: DiffFile[] = [
      {
        path: "src/calc.ts",
        patch: [
          "@@ -1,4 +1,4 @@",
          " export function sum(a: number, b: number): number {",
          "-  const total = a + b;",
          "+  const total = a - b;",
          "   return total;",
          " }",
        ].join("\n"),
      },
    ];
    const { logger, warns } = makeLogger();
    const res = validateFindings(
      [
        {
          path: "src/calc.ts",
          line: 2,
          severity: "blocker",
          body: "Subtracts instead of adding.\n\n**Fix:** Use `+`.",
          suggestion: "  const total = a + b;",
        },
        {
          path: "src/calc.ts",
          startLine: 2,
          line: 3,
          severity: "warning",
          body: "Inline addition.",
          suggestion: "  return a + b;",
        },
      ],
      diff,
      { workdir, logger },
    );
    expect(res.astRejectedSuggestions).toBe(0);
    expect(warns).toHaveLength(0);
    expect(res.inline).toHaveLength(2);
    expect(res.inline[0]?.suggestion).toBe("  const total = a + b;");
    expect(res.inline[1]?.suggestion).toBe("  return a + b;");
    expect(res.inline[1]?.startLine).toBe(2);
  });

  it("strips syntax-breaking TS suggestion while preserving the finding and prose fix", () => {
    const workdir = mkdtempSync(join(tmpdir(), "loupe-ast-invalid-"));
    mkdirSync(join(workdir, "src"), { recursive: true });
    writeFileSync(
      join(workdir, "src/calc.ts"),
      [
        "export function sum(a: number, b: number): number {",
        "  const total = a - b;",
        "  return total;",
        "}",
      ].join("\n") + "\n",
    );
    const diff: DiffFile[] = [
      {
        path: "src/calc.ts",
        patch: [
          "@@ -1,4 +1,4 @@",
          " export function sum(a: number, b: number): number {",
          "-  const total = a + b;",
          "+  const total = a - b;",
          "   return total;",
          " }",
        ].join("\n"),
      },
    ];
    const { logger, warns } = makeLogger();
    const res = validateFindings(
      [
        {
          path: "src/calc.ts",
          line: 2,
          severity: "blocker",
          body: "Subtracts instead of adding.\n\n**Fix:** Use `+`.",
          suggestion: "  const total = (a + b;",
        },
      ],
      diff,
      { workdir, logger },
    );
    expect(res.astRejectedSuggestions).toBe(1);
    expect(res.inline).toHaveLength(1);
    expect(res.inline[0]?.suggestion).toBeUndefined();
    expect(res.inline[0]?.body).toContain("**Fix:** Use `+`.");
    expect(res.inline[0]?.severity).toBe("blocker");
    expect(warns).toHaveLength(1);
    expect(warns[0]?.msg).toContain("AST validation");
  });

  it("handles pre-existing syntax errors via error-count delta (same count kept, more errors dropped)", () => {
    const brokenHead = [
      "const preExisting;",
      "export function okFn() {",
      "  const x = 1;",
      "  return x;",
      "}",
    ].join("\n");

    // Replacing line 3 with valid statement does NOT increase error count -> kept.
    const sameErrors = validateSuggestionAst(
      "src/broken.ts",
      brokenHead,
      3,
      3,
      "  const x = 2;",
    );
    expect(sameErrors.originalErrors).toBeGreaterThan(0);
    expect(sameErrors.patchedErrors).toBeLessThanOrEqual(
      sameErrors.originalErrors,
    );
    expect(sameErrors.ok).toBe(true);

    // Replacing line 3 with extra broken syntax increases error count -> rejected.
    const moreErrors = validateSuggestionAst(
      "src/broken.ts",
      brokenHead,
      3,
      3,
      "  const x = ((1 + ;",
    );
    expect(moreErrors.patchedErrors).toBeGreaterThan(moreErrors.originalErrors);
    expect(moreErrors.ok).toBe(false);
  });

  it("skips AST checks for non-TS/JS files and fails open when head file is absent on disk", () => {
    const workdir = mkdtempSync(join(tmpdir(), "loupe-ast-skip-"));
    mkdirSync(join(workdir, "docs"), { recursive: true });
    writeFileSync(join(workdir, "docs/guide.md"), "# Title\nold\n");
    const diff: DiffFile[] = [
      {
        path: "docs/guide.md",
        patch: "@@ -1,2 +1,2 @@\n # Title\n-old\n+new",
      },
      {
        path: "src/missing.ts",
        patch: "@@ -1,1 +1,1 @@\n-const a = 1;\n+const a = 2;",
      },
    ];
    const res = validateFindings(
      [
        {
          path: "docs/guide.md",
          line: 2,
          severity: "nit",
          body: "typo",
          suggestion: "fixed (((",
        },
        {
          path: "src/missing.ts",
          line: 1,
          severity: "warning",
          body: "bad",
          suggestion: "const a = (((",
        },
      ],
      diff,
      { workdir },
    );
    expect(res.astRejectedSuggestions).toBe(0);
    expect(res.inline[0]?.suggestion).toBe("fixed (((");
    expect(res.inline[1]?.suggestion).toBe("const a = (((");
  });
});

describe("formatInlineComment, formatSuggestionBlock, and dismissalKey stability", () => {
  it("uses 3 backticks by default and widens fence when suggestion contains triple or quadruple backticks", () => {
    expect(formatSuggestionBlock("const x = 1;")).toBe(
      "```suggestion\nconst x = 1;\n```",
    );
    expect(formatSuggestionBlock("const s = `a` + ``b``;")).toBe(
      "```suggestion\nconst s = `a` + ``b``;\n```",
    );
    const withTriple = "```ts\nconst x = 1;\n```";
    expect(formatSuggestionBlock(withTriple)).toBe(
      `\`\`\`\`suggestion\n${withTriple}\n\`\`\`\``,
    );
    const withQuad = "````md\n```ts\nx\n```\n````";
    expect(formatSuggestionBlock(withQuad)).toBe(
      `\`\`\`\`\`suggestion\n${withQuad}\n\`\`\`\`\``,
    );
  });

  it("renders suggestion blocks in formatInlineComment and preserves dismissalKey with or without suggestion", () => {
    const rawBody = "Uses wrong constant.\n\n**Fix:** Change 3 to 30.";
    const plain = formatInlineComment(
      {
        path: "src/app.ts",
        line: 2,
        severity: "warning",
        title: "Wrong constant",
        body: rawBody,
      },
      "code",
      TAG,
    );
    const withThreeTick = formatInlineComment(
      {
        path: "src/app.ts",
        line: 2,
        severity: "warning",
        title: "Wrong constant",
        body: rawBody,
        suggestion: "  const b = 30;",
      },
      "code",
      TAG,
    );
    const withFourTick = formatInlineComment(
      {
        path: "src/app.ts",
        line: 2,
        severity: "warning",
        title: "Wrong constant",
        body: rawBody,
        suggestion: "```ts\nconst b = 30;\n```",
      },
      "code",
      TAG,
    );

    expect(withThreeTick).toContain("```suggestion\n  const b = 30;\n```");
    expect(withFourTick).toContain(
      "````suggestion\n```ts\nconst b = 30;\n```\n````",
    );

    const expectedKey = dismissalKey("src/app.ts", rawBody);
    expect(dismissalKey("src/app.ts", plain)).toBe(expectedKey);
    expect(dismissalKey("src/app.ts", withThreeTick)).toBe(expectedKey);
    expect(dismissalKey("src/app.ts", withFourTick)).toBe(expectedKey);
  });

  it("keeps non-suggestion fenced code blocks in normalizeFindingBody", () => {
    const bodyWithCode = "Broken call:\n\n```ts\nfoo(bar);\n```";
    const normalized = normalizeFindingBody(bodyWithCode);
    expect(normalized).toContain("foo(bar);");
  });
});

describe("postReview multi-line start_line payload", () => {
  it("sends start_line and start_side RIGHT only when startLine < line", async () => {
    const createReview = vi.fn(async () => ({ data: { id: 101 } }));
    const octokit = {
      users: {
        getAuthenticated: vi.fn(async () => ({ data: { login: "loupe-bot" } })),
      },
      paginate: vi.fn(async () => []),
      issues: {
        listComments: vi.fn(async () => ({ data: [] })),
        createComment: vi.fn(async () => ({ data: { id: 202 } })),
        updateComment: vi.fn(async () => ({ data: {} })),
      },
      pulls: {
        createReview,
        listCommentsForReview: vi.fn(async () => ({ data: [] })),
      },
    };
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      child: vi.fn(),
    };
    logger.child.mockReturnValue(logger);

    await postReview(
      octokit as never,
      { owner: "acme", repo: "app", pull_number: 1 },
      { summary: "Two issues.", findings: [], concerns: [], highlights: [] },
      [
        {
          path: "src/app.ts",
          startLine: 2,
          line: 4,
          severity: "warning",
          title: "Multi-line fix",
          body: "Fix lines 2-4.",
          suggestion: "  const b = 30;\n  const c = 40;\n  const d = 50;",
        },
        {
          path: "src/app.ts",
          line: 23,
          severity: "nit",
          body: "Single-line fix.",
          suggestion: "  return ok(true);",
        },
      ],
      [],
      logger as never,
      {
        reviewerName: "code",
        headSha: SHA,
        fileCount: 1,
        priorComments: "keep",
      },
    );

    expect(createReview).toHaveBeenCalledTimes(1);
    const call = (
      createReview.mock.calls as unknown as Array<
        [
          {
            commit_id?: string;
            comments: Array<{
              path: string;
              line: number;
              start_line?: number;
              start_side?: string;
              body: string;
            }>;
          },
        ]
      >
    )[0]?.[0];
    expect(call?.commit_id).toBe(SHA);
    expect(call?.comments).toHaveLength(2);
    expect(call?.comments[0]).toMatchObject({
      path: "src/app.ts",
      start_line: 2,
      start_side: "RIGHT",
      line: 4,
    });
    expect(call?.comments[0]?.body).toContain("```suggestion\n  const b = 30;");

    expect(call?.comments[1]).toMatchObject({
      path: "src/app.ts",
      line: 23,
    });
    expect("start_line" in (call?.comments[1] ?? {})).toBe(false);
    expect("start_side" in (call?.comments[1] ?? {})).toBe(false);
    expect(call?.comments[1]?.body).toContain(
      "```suggestion\n  return ok(true);\n```",
    );
  });

  it("preserves nested suggestion examples inside wider markdown fences during normalizeFindingBody", () => {
    const a = [
      "Document example one:",
      "````markdown",
      "```suggestion",
      "const a = 1;",
      "```",
      "````",
    ].join("\n");
    const b = [
      "Document example one:",
      "````markdown",
      "```suggestion",
      "const b = 2;",
      "```",
      "````",
    ].join("\n");
    expect(normalizeFindingBody(a)).not.toBe(normalizeFindingBody(b));
  });
});

describe("ensemble merge, cross-reviewer dedupe, and verification preservation", () => {
  it("preserves startLine and suggestion in mergeEnsemble and adopts matching-line suggestion when strongest rep lacks one", () => {
    const m1 = [
      {
        path: "src/app.ts",
        line: 3,
        severity: "blocker" as const,
        body: "Detailed explanation of the off-by-one bug in the loop counter that skips the last element",
      },
    ];
    const m2 = [
      {
        path: "src/app.ts",
        startLine: 2,
        line: 3,
        severity: "warning" as const,
        body: "Off-by-one bug in loop counter skips last element",
        suggestion: "  const b = 30;\n  const c = 40;",
      },
    ];
    const { confirmed } = mergeEnsemble([m1, m2], majority(2));
    expect(confirmed).toHaveLength(1);
    expect(confirmed[0]?.severity).toBe("blocker");
    expect(confirmed[0]?.startLine).toBe(2);
    expect(confirmed[0]?.line).toBe(3);
    expect(confirmed[0]?.suggestion).toBe("  const b = 30;\n  const c = 40;");
  });

  it("does not copy suggestion across different end lines during ensemble merge or dedupe", () => {
    const r1 = [
      {
        path: "src/app.ts",
        line: 2,
        severity: "blocker" as const,
        body: "Missing null check before reading property on payload",
      },
    ];
    const r2 = [
      {
        path: "src/app.ts",
        line: 3,
        severity: "warning" as const,
        body: "Missing null check before reading payload property",
        suggestion: "  const c = payload?.c;",
      },
    ];
    const deduped = dedupeFindings([
      { reviewer: "a", findings: r1 },
      { reviewer: "b", findings: r2 },
    ]);
    expect(deduped[0]?.inline).toHaveLength(1);
    expect(deduped[0]?.inline[0]?.line).toBe(2);
    expect(deduped[0]?.inline[0]?.suggestion).toBeUndefined();
  });

  it("preserves startLine and suggestion through runReview verification and severity calibration", async () => {
    const calls: HarnessContext[] = [];
    const harness: Harness = {
      name: "fake",
      credentialKeys: [],
      available: async () => true,
      async review(ctx: HarnessContext): Promise<string> {
        calls.push(ctx);
        if (ctx.phase?.startsWith("verify")) {
          return JSON.stringify({
            verdicts: [
              {
                index: 0,
                real: true,
                severity: "warning",
                reason: "Real bug, non-blocking",
              },
            ],
          });
        }
        return JSON.stringify({
          summary: "One localized bug.",
          findings: [
            {
              path: "src/app.ts",
              startLine: 2,
              line: 3,
              severity: "blocker",
              title: "Wrong constants",
              body: "b and c are off by 10x.",
              suggestion: "  const b = 30;\n  const c = 40;",
            },
          ],
        });
      },
    };
    const createReview = vi.fn(async () => ({ data: { id: 1 } }));
    const octokit = {
      users: {
        getAuthenticated: vi.fn(async () => ({ data: { login: "loupe-bot" } })),
      },
      pulls: {
        get: vi.fn(async () => ({
          data: {
            title: "Update app",
            body: "",
            merged: false,
            state: "open",
            head: { sha: SHA },
          },
        })),
        listFiles: vi.fn(),
        listReviews: vi.fn(),
        createReview,
        listCommentsForReview: vi.fn(async () => ({ data: [] })),
      },
      repos: {
        getContent: vi.fn(async () => {
          throw new Error("404");
        }),
      },
      issues: {
        listComments: vi.fn(),
        createComment: vi.fn(async () => ({ data: { id: 2 } })),
        updateComment: vi.fn(async () => ({ data: {} })),
      },
      paginate: vi.fn(async (endpoint: unknown) => {
        if (endpoint === octokit.pulls.listFiles) {
          return [{ filename: "src/app.ts", patch: MULTI_HUNK_PATCH }];
        }
        return [];
      }),
      graphql: vi.fn(async () => ({
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        },
      })),
    };
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      child: vi.fn(),
    };
    logger.child.mockReturnValue(logger);

    const result = await runReview({
      octokit: octokit as never,
      ref: { owner: "acme", repo: "app", pull_number: 1 },
      harness,
      workdir: "/nonexistent-workdir-for-headless-test",
      checkoutValid: false,
      harnessEnv: {},
      conventionPaths: [],
      agentic: false,
      verify: true,
      full: true,
      priorComments: "keep",
      logger: logger as never,
    });

    expect(result.inline).toHaveLength(1);
    expect(result.inline[0]?.severity).toBe("warning");
    expect(result.inline[0]?.startLine).toBe(2);
    expect(result.inline[0]?.line).toBe(3);
    expect(result.inline[0]?.suggestion).toBe(
      "  const b = 30;\n  const c = 40;",
    );
    expect(calls.some((c) => c.phase?.startsWith("verify"))).toBe(true);
    expect(createReview).toHaveBeenCalledTimes(1);
  });
});

describe("prompt documentation for startLine and suggestion", () => {
  it("documents optional startLine and suggestion constraints in guidance and output contract", () => {
    expect(DEFAULT_REVIEW_GUIDANCE).toContain('"suggestion"');
    expect(DEFAULT_REVIEW_GUIDANCE).toContain('"startLine"');
    expect(DEFAULT_REVIEW_GUIDANCE).toContain("Never emit speculative");
    const sys = buildSystemPrompt({});
    expect(sys).toContain('"startLine":');
    expect(sys).toContain('"suggestion":');
  });

  it("includes line ranges and suggested replacements in buildVerifyUserPrompt", () => {
    const prompt = buildVerifyUserPrompt(
      [
        {
          path: "src/app.ts",
          startLine: 2,
          line: 3,
          severity: "warning",
          body: "Wrong values.",
          suggestion: "  const b = 30;\n  const c = 40;",
        },
      ],
      FILES,
    );
    expect(prompt).toContain("#0 [warning] src/app.ts:2-3");
    expect(prompt).toContain("Suggested replacement:\n  const b = 30;");
  });
});

describe("verified repro proof parsing and safe rendering", () => {
  it("parses bounded proof and drops overlong, empty, or marker-injected proof without dropping the finding", () => {
    const { review } = parseReviewOutput(
      JSON.stringify({
        summary: "Proof parsing checks.",
        findings: [
          {
            path: "src/app.ts",
            line: 2,
            severity: "blocker",
            body: "Valid proof.",
            proof: {
              command: "  bun test src/app.test.ts  ",
              output: "\nAssertionError: expected 5 to equal 3\n",
            },
          },
          {
            path: "src/app.ts",
            line: 3,
            severity: "warning",
            body: "Overlong command.",
            proof: {
              command: "a".repeat(301),
              output: "FAIL",
            },
          },
          {
            path: "src/app.ts",
            line: 4,
            severity: "warning",
            body: "Overlong output.",
            proof: {
              command: "bun test",
              output: "x".repeat(2001),
            },
          },
          {
            path: "src/app.ts",
            line: 5,
            severity: "warning",
            body: "Marker in proof output.",
            proof: {
              command: "bun test",
              output: `FAIL <!-- loupe:summary:code sha=${SHA} -->`,
            },
          },
          {
            path: "src/app.ts",
            line: 23,
            severity: "warning",
            body: "Marker in proof command.",
            proof: {
              command: "bun test <!-- LOUPE:section:code:end -->",
              output: "FAIL",
            },
          },
        ],
      }),
    );

    expect(review.findings).toHaveLength(5);
    expect(review.findings[0]?.proof).toEqual({
      command: "bun test src/app.test.ts",
      output: "AssertionError: expected 5 to equal 3",
    });
    expect(review.findings[1]?.proof).toBeUndefined();
    expect(review.findings[2]?.proof).toBeUndefined();
    expect(review.findings[3]?.proof).toBeUndefined();
    expect(review.findings[4]?.proof).toBeUndefined();
  });

  it("parses optional startLine, suggestion, and proof on kept verifier verdicts only", () => {
    const parsed = parseVerification(
      JSON.stringify({
        verdicts: [
          {
            index: 0,
            real: true,
            startLine: 2,
            suggestion: "  const b = 30;\n  const c = 40;",
            proof: {
              command: "vitest run app.test.ts",
              output: "AssertionError: expected 30",
            },
            reason: "Reproduced locally",
          },
          {
            index: 1,
            real: false,
            startLine: 2,
            suggestion: "  const b = 99;",
            proof: { command: "vitest", output: "fail" },
            reason: "False positive",
          },
          {
            index: 2,
            real: true,
            startLine: 0,
            suggestion: "  const b = 30;",
            proof: {
              command: "vitest",
              output: "<!-- loupe:row:{} -->",
            },
          },
        ],
      }),
      3,
    );

    expect(parsed.valid).toBe(true);
    if (!parsed.valid) return;
    expect(parsed.verdicts.get(0)).toEqual({
      real: true,
      reason: "Reproduced locally",
      startLine: 2,
      suggestion: "  const b = 30;\n  const c = 40;",
      proof: {
        command: "vitest run app.test.ts",
        output: "AssertionError: expected 30",
      },
    });
    expect(parsed.verdicts.get(1)).toEqual({
      real: false,
      reason: "False positive",
    });
    expect(parsed.verdicts.get(2)).toEqual({
      real: true,
      reason: undefined,
    });
  });

  it("renders proof safely after suggestion and before marker, escaping HTML, widening fences, stripping markers, and keeping dismissalKey stable", () => {
    const rawBody = "Null dereference on empty payload.";
    const formatted = formatInlineComment(
      {
        path: "src/app.ts",
        line: 2,
        severity: "blocker",
        title: "Null dereference",
        body: rawBody,
        suggestion: "  const b = payload?.b ?? 3;",
        proof: {
          command: "bun test --grep '<script>&>' <!-- loupe:summary:x -->",
          output:
            "TypeError: cannot read\n```js\nthrow new Error()\n```\n<!-- loupe:section:code:end -->",
        },
      },
      "code",
      TAG,
    );

    const sugIdx = formatted.indexOf("```suggestion");
    const proofIdx = formatted.indexOf("<details>\n<summary>Verified repro (");
    const tagIdx = formatted.indexOf(TAG);
    expect(sugIdx).toBeGreaterThan(-1);
    expect(proofIdx).toBeGreaterThan(sugIdx);
    expect(tagIdx).toBeGreaterThan(proofIdx);

    // HTML escaped in <summary>
    expect(formatted).toContain(
      "<summary>Verified repro (<code>bun test --grep '&lt;script&gt;&amp;&gt;'</code>)</summary>",
    );
    // Fence widened past triple backticks in output
    expect(formatted).toContain(
      "````text\nTypeError: cannot read\n```js\nthrow new Error()\n```\n````",
    );
    // Reserved loupe markers stripped from proof content (only trailing authentic tag remains)
    expect(formatted.match(/<!--\s*loupe:/gi)).toHaveLength(1);
    expect(formatted.endsWith(TAG)).toBe(true);

    // Dismissal key matches raw body with or without proof
    expect(dismissalKey("src/app.ts", formatted)).toBe(
      dismissalKey("src/app.ts", rawBody),
    );
    expect(
      formatProofBlock({
        command: "<!-- loupe:only-marker -->",
        output: "fail",
      }),
    ).toBe("");
  });
});

describe("verifier suggestion synthesis and proof merging in runReview", () => {
  function makeMockOctokit() {
    const createReview = vi.fn(async () => ({ data: { id: 1 } }));
    const octokit = {
      users: {
        getAuthenticated: vi.fn(async () => ({ data: { login: "loupe-bot" } })),
      },
      pulls: {
        get: vi.fn(async () => ({
          data: {
            title: "Update app",
            body: "",
            merged: false,
            state: "open",
            head: { sha: SHA },
          },
        })),
        listFiles: vi.fn(),
        listReviews: vi.fn(),
        createReview,
        listCommentsForReview: vi.fn(async () => ({ data: [] })),
      },
      repos: {
        getContent: vi.fn(async () => {
          throw new Error("404");
        }),
      },
      issues: {
        listComments: vi.fn(),
        createComment: vi.fn(async () => ({ data: { id: 2 } })),
        updateComment: vi.fn(async () => ({ data: {} })),
      },
      paginate: vi.fn(async (endpoint: unknown) => {
        if (endpoint === octokit.pulls.listFiles) {
          return [{ filename: "src/app.ts", patch: MULTI_HUNK_PATCH }];
        }
        return [];
      }),
      graphql: vi.fn(async () => ({
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        },
      })),
    };
    return { octokit, createReview };
  }

  function makeLogger() {
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      child: vi.fn(),
    };
    logger.child.mockReturnValue(logger);
    return logger;
  }

  it("merges valid verifier-synthesized suggestion and proof, while dropping invalid cross-hunk synthesized ranges", async () => {
    const harness: Harness = {
      name: "fake-synth",
      credentialKeys: [],
      available: async () => true,
      async review(ctx: HarnessContext): Promise<string> {
        if (ctx.phase?.startsWith("verify")) {
          return JSON.stringify({
            verdicts: [
              {
                index: 0,
                real: true,
                startLine: 2,
                suggestion: "  const b = 30;\n  const c = 40;",
                proof: {
                  command: "bun test src/app.test.ts",
                  output: "FAIL expected 30 received 3",
                },
                reason: "Confirmed and synthesized fix",
              },
              {
                index: 1,
                real: true,
                // Crosses from hunk 0 (line 4) to hunk 1 (line 23) -> must be dropped!
                startLine: 4,
                suggestion: "  return fixed();",
                proof: {
                  command: "bun test run",
                  output: "FAIL run() returned wrong value",
                },
                reason: "Real bug but range crosses hunks",
              },
            ],
          });
        }
        return JSON.stringify({
          summary: "Two issues without initial suggestions.",
          findings: [
            {
              path: "src/app.ts",
              line: 3,
              severity: "blocker",
              title: "Wrong constants",
              body: "b and c are off by 10x.",
            },
            {
              path: "src/app.ts",
              line: 23,
              severity: "warning",
              title: "Wrong return",
              body: "run() returns wrong value.",
            },
          ],
        });
      },
    };

    const { octokit, createReview } = makeMockOctokit();
    const result = await runReview({
      octokit: octokit as never,
      ref: { owner: "acme", repo: "app", pull_number: 1 },
      harness,
      workdir: tmpdir(),
      checkoutValid: true,
      harnessEnv: {},
      conventionPaths: [],
      agentic: false,
      verify: true,
      full: true,
      priorComments: "keep",
      logger: makeLogger() as never,
    });

    expect(result.inline).toHaveLength(2);

    // Finding 0: valid same-hunk synthesized suggestion + proof accepted
    expect(result.inline[0]?.startLine).toBe(2);
    expect(result.inline[0]?.line).toBe(3);
    expect(result.inline[0]?.suggestion).toBe(
      "  const b = 30;\n  const c = 40;",
    );
    expect(result.inline[0]?.proof).toEqual({
      command: "bun test src/app.test.ts",
      output: "FAIL expected 30 received 3",
    });

    // Finding 1: cross-hunk synthesized suggestion & invalid startLine dropped, proof kept
    expect(result.inline[1]?.line).toBe(23);
    expect(result.inline[1]?.startLine).toBeUndefined();
    expect(result.inline[1]?.suggestion).toBeUndefined();
    expect(result.inline[1]?.proof).toEqual({
      command: "bun test run",
      output: "FAIL run() returned wrong value",
    });

    // Posted review carries start_line/suggestion/proof for finding 0 and proof-only for finding 1
    const payload = (
      createReview.mock.calls as unknown as Array<
        [
          {
            comments: Array<{
              line: number;
              start_line?: number;
              start_side?: string;
              body: string;
            }>;
          },
        ]
      >
    )[0]?.[0];
    expect(payload?.comments[0]).toMatchObject({
      start_line: 2,
      start_side: "RIGHT",
      line: 3,
    });
    expect(payload?.comments[0]?.body).toContain(
      "```suggestion\n  const b = 30;\n  const c = 40;\n```",
    );
    expect(payload?.comments[0]?.body).toContain(
      "<summary>Verified repro (<code>bun test src/app.test.ts</code>)</summary>",
    );
    expect(payload?.comments[1]?.start_line).toBeUndefined();
    expect(payload?.comments[1]?.body).not.toContain("```suggestion");
    expect(payload?.comments[1]?.body).toContain(
      "<summary>Verified repro (<code>bun test run</code>)</summary>",
    );
  });

  it("clears inherited multi-line startLine when verifier synthesizes a single-line suggestion and drops headless proofs", async () => {
    const harness: Harness = {
      name: "fake-headless-guard",
      credentialKeys: [],
      available: async () => true,
      async review(ctx: HarnessContext): Promise<string> {
        if (ctx.phase?.startsWith("verify")) {
          return JSON.stringify({
            verdicts: [
              {
                index: 0,
                real: true,
                // Single-line suggestion without startLine must NOT inherit finding's startLine=2.
                suggestion: "  const c = 40;",
                proof: {
                  command: "bun test fabricated",
                  output: "FAIL fabricated in headless mode",
                },
                reason: "Confirmed single-line fix",
              },
            ],
          });
        }
        return JSON.stringify({
          summary: "Multi-line finding without suggestion.",
          findings: [
            {
              path: "src/app.ts",
              startLine: 2,
              line: 3,
              severity: "warning",
              title: "Off by 10x",
              body: "Line 3 uses 4 instead of 40.",
              proof: {
                command: "bun test primary-fabricated",
                output: "FAIL fabricated in headless primary",
              },
            },
          ],
        });
      },
    };

    const { octokit } = makeMockOctokit();
    const result = await runReview({
      octokit: octokit as never,
      ref: { owner: "acme", repo: "app", pull_number: 1 },
      harness,
      workdir: "/nonexistent-workdir-for-headless-test",
      checkoutValid: false,
      harnessEnv: {},
      conventionPaths: [],
      agentic: false,
      verify: true,
      full: true,
      priorComments: "keep",
      logger: makeLogger() as never,
    });

    expect(result.inline).toHaveLength(1);
    expect(result.inline[0]?.line).toBe(3);
    expect(result.inline[0]?.startLine).toBeUndefined();
    expect(result.inline[0]?.suggestion).toBe("  const c = 40;");
    expect(result.inline[0]?.proof).toBeUndefined();
  });
});

import { describe, expect, it } from "vitest";

import {
  commentableLines,
  diffLineRanges,
  renderDiff,
  renderFileTree,
} from "../src/diff";
import { buildVerifySystemPrompt } from "../src/prompt";
import { parseReviewOutput, parseVerification } from "../src/parse";
import { severitiesForProfile } from "../src/types";
import {
  bodySimilarity,
  dedupeFindings,
  dedupeNotes,
  findingsAgree,
  majority,
  mergeEnsemble,
  modelFamily,
  normalizeModelId,
  SIMILARITY_THRESHOLD,
  suppressPublishedDuplicates,
} from "../src/ensemble";
import { validateFindings } from "../src/validate";

const patch = [
  "@@ -1,3 +1,4 @@",
  " const a = 1;", // context -> new line 1
  "-const b = 2;", // deleted -> not commentable
  "+const b = 3;", // added   -> new line 2
  "+const c = 4;", // added   -> new line 3
  " const d = 5;", // context -> new line 4
].join("\n");

const files = [{ path: "src/x.ts", patch }];

describe("commentableLines", () => {
  it("tracks RIGHT-side line numbers for added and context lines only", () => {
    const map = commentableLines(files);
    expect([...(map.get("src/x.ts") ?? [])].sort((a, b) => a - b)).toEqual([
      1, 2, 3, 4,
    ]);
  });
});

describe("validateFindings", () => {
  it("keeps on-diff findings inline and drops off-diff ones", () => {
    const { inline, dropped } = validateFindings(
      [
        { path: "src/x.ts", line: 3, severity: "warning", body: "on diff" },
        { path: "src/x.ts", line: 99, severity: "blocker", body: "off diff" },
        { path: "other.ts", line: 1, severity: "nit", body: "unknown file" },
      ],
      files,
    );
    expect(inline.map((f) => f.line)).toEqual([3]);
    expect(dropped.map((f) => f.line)).toEqual([99, 1]);
  });
});

describe("parseReviewOutput", () => {
  it("extracts the JSON object from noisy CLI output", () => {
    const stdout =
      'Here is my review:\n```json\n{"summary":"looks ok","findings":[]}\n```\nDone.';
    const { review } = parseReviewOutput(stdout);
    expect(review.summary).toBe("looks ok");
    expect(review.findings).toEqual([]);
  });

  it("throws on missing JSON", () => {
    expect(() => parseReviewOutput("no json here")).toThrow();
  });

  it("rejects an object that is not a review instead of treating it as clean", () => {
    expect(() => parseReviewOutput("{}")).toThrow(/not a review/);
    expect(() => parseReviewOutput('{"status":"done"}')).toThrow(
      /not a review/,
    );
    expect(() =>
      parseReviewOutput('{"summary":"s","findings":"none"}'),
    ).toThrow(/not a review/);
  });

  it("accepts a clean review that omits the findings array", () => {
    const { review } = parseReviewOutput('{"summary":"No defects found."}');
    expect(review.summary).toBe("No defects found.");
    expect(review.findings).toEqual([]);
    expect(review.concerns).toEqual([]);
  });

  it("counts malformed findings it had to drop", () => {
    const { review, malformedFindings } = parseReviewOutput(
      '{"summary":"s","findings":[{"path":"a","line":1,"severity":"nit","body":"ok"},{"path":"b"}]}',
    );
    expect(review.findings).toHaveLength(1);
    expect(malformedFindings).toBe(1);
  });

  it("salvages a schema-rejected finding that still has a path and a body", () => {
    const { review, salvagedFindings, malformedFindings } = parseReviewOutput(
      JSON.stringify({
        summary: "s",
        findings: [
          { path: "a.ts", line: 1, severity: "nit", body: "ok" },
          { path: "b.ts", severity: "critical", body: "no line given" },
          { path: "c.ts", line: 0, severity: "minor", body: "line is zero" },
          { path: "d.ts", line: "42", body: "line came back as a string" },
        ],
      }),
    );
    // "42" coerces to a real line, so d.ts stays a normal inline finding.
    expect(review.findings.map((f) => f.path)).toEqual(["a.ts", "d.ts"]);
    expect(malformedFindings).toBe(0);
    // Severity is capped at `warning` on salvage: the `critical` input would
    // map to `blocker`, but an unanchored finding must not surface as 🔴.
    expect(salvagedFindings).toEqual([
      { path: "b.ts", severity: "warning", body: "no line given" },
      { path: "c.ts", severity: "nit", body: "line is zero" },
    ]);
    // None of the salvaged notes carry a line — that's the whole point.
    expect(salvagedFindings.every((f) => f.line === undefined)).toBe(true);
  });

  it("drops a finding with no usable body or path instead of salvaging it", () => {
    const { salvagedFindings, malformedFindings } = parseReviewOutput(
      JSON.stringify({
        summary: "s",
        findings: [
          { path: "a.ts", body: "   " },
          { line: 4, body: "no path" },
          { path: "b.ts", body: { note: "not a string" } },
        ],
      }),
    );
    expect(salvagedFindings).toEqual([]);
    expect(malformedFindings).toBe(3);
  });

  it("keeps multi-paragraph Markdown bodies with code fences intact", () => {
    const body =
      "First paragraph.\n\n```ts\nawait x();\n```\n\nSecond paragraph.";
    const { review } = parseReviewOutput(
      JSON.stringify({
        summary: "s",
        findings: [{ path: "a", line: 1, severity: "warning", body }],
      }),
    );
    expect(review.findings[0]!.body).toBe(body);
  });

  it("throws a clear error on empty output", () => {
    expect(() => parseReviewOutput("   \n ")).toThrow(/no output/i);
  });

  it("normalizes off-scale severities onto blocker/warning/nit", () => {
    const { review: out, malformedFindings } = parseReviewOutput(
      '{"summary":"s","findings":[' +
        '{"path":"a","line":1,"severity":"critical","body":"x"},' +
        '{"path":"b","line":2,"severity":"major","body":"y"},' +
        '{"path":"c","line":3,"severity":"MINOR","body":"z"},' +
        '{"path":"d","line":4,"severity":"whoknows","body":"w"}]}',
    );
    expect(malformedFindings).toBe(0); // normalized aliases are not malformed
    expect(out.findings.map((f) => f.severity)).toEqual([
      "blocker",
      "warning",
      "nit",
      "warning",
    ]);
  });
});

describe("parseReviewOutput concerns/diagram", () => {
  it("parses concerns and a diagram, dropping and counting malformed concerns", () => {
    const { review: out, malformedConcerns } = parseReviewOutput(
      JSON.stringify({
        summary: "s",
        findings: [],
        concerns: [
          { title: "risk", detail: "watch out", severity: "warning" },
          { title: "bad" }, // malformed (no detail) → dropped
        ],
        diagram: "sequenceDiagram\n A->>B: hi",
      }),
    );
    expect(out.concerns).toEqual([
      { title: "risk", detail: "watch out", severity: "warning" },
    ]);
    expect(malformedConcerns).toBe(1);
    expect(out.diagram).toContain("sequenceDiagram");
  });
});

describe("parseVerification", () => {
  it("maps finding index to a verdict when every index is covered once", () => {
    const r = parseVerification(
      'ok: {"verdicts":[{"index":0,"real":true},{"index":1,"real":false,"reason":"dup"}]}',
      2,
    );
    expect(r.valid).toBe(true);
    if (!r.valid) return;
    expect(r.verdicts.get(0)).toEqual({ real: true, reason: undefined });
    expect(r.verdicts.get(1)).toEqual({ real: false, reason: "dup" });
  });
  it("is invalid on junk, a bare object, or an empty verdict list", () => {
    expect(parseVerification("no json", 1).valid).toBe(false);
    expect(parseVerification("{}", 1).valid).toBe(false);
    expect(parseVerification('{"verdicts":[]}', 1).valid).toBe(false);
  });

  it("preserves confirmed finding indices independently of candidate indices", () => {
    const result = parseVerification(
      '{"verdicts":[{"index":0,"real":true,"duplicateOf":4},{"index":1,"real":true,"duplicateOf":-1}]}',
      2,
    );
    expect(result.valid).toBe(true);
    if (!result.valid) return;
    expect(result.verdicts.get(0)?.duplicateOf).toBe(4);
    expect(result.verdicts.get(1)?.duplicateOf).toBeUndefined();
  });
  it("is invalid on missing, duplicate, or out-of-range indices", () => {
    const missing = parseVerification(
      '{"verdicts":[{"index":0,"real":true}]}',
      2,
    );
    expect(missing).toEqual({
      valid: false,
      reasons: ["missing verdict for #1"],
    });
    const dup = parseVerification(
      '{"verdicts":[{"index":0,"real":true},{"index":0,"real":false}]}',
      1,
    );
    expect(dup.valid).toBe(false);
    const range = parseVerification(
      '{"verdicts":[{"index":3,"real":true}]}',
      1,
    );
    expect(range.valid).toBe(false);
  });

  it("parses optional calibrated severity and ignores unknown values", () => {
    const r = parseVerification(
      JSON.stringify({
        verdicts: [
          { index: 0, real: true, severity: "warning", reason: "downgraded" },
          { index: 1, real: true, severity: "minor" },
          { index: 2, real: true, severity: "unrecognized" },
        ],
      }),
      3,
    );
    expect(r.valid).toBe(true);
    if (!r.valid) return;
    expect(r.verdicts.get(0)).toEqual({
      real: true,
      reason: "downgraded",
      severity: "warning",
    });
    expect(r.verdicts.get(1)).toEqual({
      real: true,
      reason: undefined,
      severity: "nit",
    });
    expect(r.verdicts.get(2)).toEqual({
      real: true,
      reason: undefined,
      severity: undefined,
    });
  });
});

describe("renderDiff budgeting", () => {
  it("prioritizes core source files ahead of tests and lockfiles when over budget", () => {
    const big = "+".repeat(300);
    const rendered = renderDiff(
      [
        {
          path: "packages/app/tests/foo.test.ts",
          patch: `@@ -1 +1 @@\n${big}`,
        },
        { path: "bun.lock", patch: `@@ -1 +1 @@\n${big}` },
        {
          path: "packages/app/src/core.ts",
          patch: `@@ -1 +1 @@\n+const x = 1;`,
        },
      ],
      { maxChars: 200 },
    );
    expect(rendered).toContain("### packages/app/src/core.ts");
    expect(rendered).not.toContain("### packages/app/tests/foo.test.ts");
    expect(rendered).toContain("2 additional files omitted from inline diff");
    expect(rendered).toContain("- packages/app/tests/foo.test.ts");
    expect(rendered).toContain("- bun.lock");
  });

  it("truncates a single oversized file rather than returning an empty diff", () => {
    const huge = `+${"a".repeat(2_000)}`;
    const rendered = renderDiff([{ path: "src/huge.ts", patch: huge }], {
      maxChars: 300,
    });
    expect(rendered).toContain("### src/huge.ts");
    expect(rendered).toContain("truncated to inline diff budget");
    expect(rendered.length).toBeLessThan(400);
  });

  it("renders all files verbatim when under budget", () => {
    const rendered = renderDiff(
      [
        { path: "src/a.ts", patch: "+a" },
        { path: "src/b.test.ts", patch: "+b" },
      ],
      { maxChars: 5_000 },
    );
    expect(rendered).toContain("### src/a.ts");
    expect(rendered).toContain("### src/b.test.ts");
    expect(rendered).not.toContain("omitted from inline diff");
  });
});

describe("buildVerifySystemPrompt", () => {
  it("headless mode keeps unverifiable outside-diff claims, rejecting only diff-contradicted ones", () => {
    const prompt = buildVerifySystemPrompt();
    expect(prompt).toContain("headless with NO repository access");
    expect(prompt).toContain("ONLY when the diff itself shows");
    expect(prompt).toContain("must NOT reject it on that basis");
  });
  it("agentic mode instructs the verifier to read surrounding code", () => {
    const prompt = buildVerifySystemPrompt({ agentic: true });
    expect(prompt).toContain("repository access");
    expect(prompt).toContain("READ the surrounding code");
    expect(prompt).toContain("If the surrounding code REFUTES the claim");
  });
});

describe("severitiesForProfile", () => {
  it("scopes severities by profile", () => {
    expect(severitiesForProfile("quiet")).toEqual(["blocker"]);
    expect(severitiesForProfile("chill")).toEqual(["blocker", "warning"]);
    expect(severitiesForProfile("assertive")).toEqual([
      "blocker",
      "warning",
      "nit",
    ]);
  });
});

describe("mergeEnsemble", () => {
  const f = (path: string, line: number, severity: any = "warning") => ({
    path,
    line,
    severity,
    body: `${path}:${line}`,
  });
  it("confirms findings a majority of models agree on, others uncertain", () => {
    const a = [f("x.ts", 10, "blocker"), f("y.ts", 5)];
    const b = [f("x.ts", 11), f("z.ts", 1)]; // x.ts within 3 lines => agrees
    const { confirmed, uncertain } = mergeEnsemble([a, b], majority(2));
    expect(confirmed.map((c) => c.path)).toEqual(["x.ts"]);
    expect(confirmed[0]!.severity).toBe("blocker"); // stronger rep kept
    expect(uncertain.map((c) => c.path).sort()).toEqual(["y.ts", "z.ts"]);
  });
  it("matches agreements across an intervening dissimilar finding (Bugbot: clustering scan-back)", () => {
    // Bugbot: the single-pass clusterer only compared against the LAST
    // cluster's anchor, which held for pure line distance but not once
    // agreement gained a textual term — a dissimilar finding between two
    // agreeing ones started a new cluster and hid the match.
    const f = (
      path: string,
      line: number,
      body: string,
      severity: "blocker" | "warning" | "nit" = "warning",
    ) => ({ path, line, severity, body });
    const a = [
      f(
        "x.ts",
        10,
        "SQL injection: user input flows into the query unparameterized",
      ),
    ];
    const b = [
      // Different bug on the same lines, from the same model — splits the stream.
      f("x.ts", 11, "The file handle is never closed after parsing"),
      // Same bug as a, reworded: must match x.ts:10 despite the intervening note.
      f(
        "x.ts",
        12,
        "SQL injection risk: query built from unescaped user input",
      ),
    ];
    const { confirmed, uncertain } = mergeEnsemble([a, b], majority(2));
    expect(confirmed.map((c) => `${c.path}:${c.line}`)).toEqual(["x.ts:10"]);
    expect(uncertain.map((c) => `${c.path}:${c.line}`)).toEqual(["x.ts:11"]);
  });
  it("majority is 2 of 2 and 2 of 3", () => {
    expect(majority(2)).toBe(2);
    expect(majority(3)).toBe(2);
    expect(majority(4)).toBe(3);
  });
});

describe("bodySimilarity", () => {
  it("scores rephrased agreements well above threshold, unrelated bodies at the floor", () => {
    const rephrased = bodySimilarity(
      "SQL injection: unsanitized user input flows directly into the query string",
      "SQL injection risk: user input is concatenated into the SQL query without parameterization",
    );
    const reordered = bodySimilarity(
      "Possible SQL injection via string concatenation; input is not escaped before query execution",
      "Injection vulnerability: query built by concatenating unescaped user input",
    );
    // Calibration anchors: agreements go to the confirmed side of the
    // threshold, same-line different bugs to the floor.
    expect(reordered).toBeGreaterThan(SIMILARITY_THRESHOLD);
    expect(rephrased).toBeGreaterThan(SIMILARITY_THRESHOLD);
    const unrelated = bodySimilarity(
      "Off-by-one error in the loop bound causes the last element to be skipped",
      "The file handle is never closed, leaking a descriptor on every iteration",
    );
    expect(unrelated).toBeLessThan(SIMILARITY_THRESHOLD);
  });
  it("handles empty bodies", () => {
    expect(bodySimilarity("", "")).toBe(1);
    expect(bodySimilarity("", "type error here")).toBe(0);
  });
});

describe("findingsAgree", () => {
  const f = (path: string, line: number, body: string) => ({
    path,
    line,
    severity: "warning" as const,
    body,
  });
  it("matches the same bug rephrased across nearby lines (issue #40 regression)", () => {
    expect(
      findingsAgree(
        f(
          "auth.ts",
          42,
          "SQL injection: unsanitized user input flows into the query",
        ),
        f(
          "auth.ts",
          38,
          "SQL injection risk: input concatenated into the query unparameterized",
        ),
      ),
    ).toBe(true);
  });
  it("splits unrelated findings on the same line (issue #40 false-merge regression)", () => {
    expect(
      findingsAgree(
        f(
          "utils.ts",
          100,
          "Off-by-one error in the loop bound; last element skipped",
        ),
        f(
          "utils.ts",
          100,
          "The file handle is never closed, leaking a descriptor",
        ),
      ),
    ).toBe(false);
  });
  it("respects a smaller explicit proximity window", () => {
    const a = f(
      "a.ts",
      10,
      "Off-by-one: the loop upper bound should be items.length - 1",
    );
    const b = f(
      "a.ts",
      15,
      "Off-by-one in the loop: bound exceeds the last index of items",
    );
    // Same bug 5 lines apart: agrees with the default window (5), not with a
    // caller-supplied window of 3.
    expect(findingsAgree(a, b, 5)).toBe(true);
    expect(findingsAgree(a, b, 3)).toBe(false);
  });
  it("matches the default window's reach but not beyond it (issue #40)", () => {
    const a = f(
      "a.ts",
      10,
      "Missing null check on the parsed value before property access",
    );
    const close = f(
      "a.ts",
      14,
      "Parsed value used without a null check; may be undefined",
    );
    const far = f(
      "a.ts",
      16,
      "Null check missing on the parsed value before property access",
    );
    expect(findingsAgree(a, close)).toBe(true); // delta 4, within default 5
    expect(findingsAgree(a, far)).toBe(false); // delta 6, beyond default 5
  });
  it("falls back to position-only for degenerate bodies, but only within 3 lines", () => {
    // Tiny bodies carry < 3 trigrams: no meaningful similarity signal.
    const echoed = f("x.ts", 10, "Bug here");
    const echoFar = f("x.ts", 30, "?");
    expect(findingsAgree(echoed, f("x.ts", 12, "?"))).toBe(true);
    expect(findingsAgree(echoed, echoFar)).toBe(false);
  });
  it("rejects different files regardless of similarity", () => {
    expect(
      findingsAgree(
        f("a.ts", 10, "identical body"),
        f("b.ts", 10, "identical body"),
      ),
    ).toBe(false);
  });
});

describe("dedupeNotes", () => {
  const n = (path: string, body: string, line?: number) => ({
    path,
    severity: "warning" as const,
    body,
    ...(line !== undefined ? { line } : {}),
  });
  it("unions across models, collapsing reworded duplicates", () => {
    const merged = dedupeNotes([
      [n("cfg.ts", "config value read before initialization")],
      [],
      [
        n("cfg.ts", "config read happens before the value is initialized"),
        n("api.ts", "retry loop has no backoff"),
      ],
    ]);
    expect(merged).toHaveLength(2);
    expect(merged.map((m) => m.path).sort()).toEqual(["api.ts", "cfg.ts"]);
    expect(
      merged.some((m) => m.path === "api.ts" && m.body.includes("retry")),
    ).toBe(true);
  });
  it("collapses reworded duplicates even when another note on the path sorts between them", () => {
    // Bugbot: dedupeNotes previously sorted bodies lexicographically and only
    // compared against the last kept note, so a third note sitting between
    // two reworded copies hid the match.
    const merged = dedupeNotes([
      [n("cfg.ts", "config value read before initialization")],
      [n("cfg.ts", "api token rotation not implemented")],
      [n("cfg.ts", "config value is read before it is initialized")],
    ]);
    const cfgNotes = merged.filter((m) => m.path === "cfg.ts");
    expect(cfgNotes).toHaveLength(2); // reworded duplicate collapses
    expect(cfgNotes.some((m) => m.body.includes("rotation"))).toBe(true);
  });
  it("keeps notes whose line differs or is absent — line is not part of agreement", () => {
    const merged = dedupeNotes([
      [n("svc.ts", "identical off-diff note", 7)],
      [n("svc.ts", "identical off-diff note")],
    ]);
    expect(merged).toHaveLength(1); // path + body agree → one note
  });
});

describe("dedupeFindings", () => {
  const f = (
    path: string,
    line: number,
    severity: any = "warning",
    body = `${path}:${line}`,
  ) => ({ path, line, severity, body });

  it("suppresses a reworded duplicate raised by a second reviewer", () => {
    // Two reviewers raise the same claim on the same file/line, worded
    // differently — the exact pattern from the issue.
    const a = [
      f(
        "svc/billing.ts",
        42,
        "blocker",
        "concurrent unique index build will fail on duplicate rows",
      ),
    ];
    const b = [
      f(
        "svc/billing.ts",
        43,
        "warning",
        "the unique index on this table will fail if duplicate rows already exist",
      ),
    ];
    const res = dedupeFindings([
      { reviewer: "backend-critical", findings: a },
      { reviewer: "tests", findings: b },
    ]);
    const ra = res[0]!;
    const rb = res[1]!;
    // blocker beats warning, so backend-critical owns the survivor.
    expect(ra.inline).toHaveLength(1);
    expect(ra.inline[0]!.severity).toBe("blocker");
    expect(rb.inline).toHaveLength(0);
    expect(rb.suppressed).toBe(1);
  });

  it("keeps distinct findings on the same file untouched", () => {
    const a = [f("x.ts", 10), f("x.ts", 200)];
    const b = [f("x.ts", 50)];
    const res = dedupeFindings([
      { reviewer: "bugs", findings: a },
      { reviewer: "sec", findings: b },
    ]);
    const ra = res[0]!;
    const rb = res[1]!;
    // No two findings are within proximity, so nothing dedupes.
    expect(ra.inline).toHaveLength(2);
    expect(rb.inline).toHaveLength(1);
    expect(ra.suppressed).toBe(0);
    expect(rb.suppressed).toBe(0);
  });

  it("deduplicates a reworded copy despite an intervening dissimilar finding (Bugbot: clustering scan-back)", () => {
    const a = [
      f(
        "svc/db.ts",
        20,
        "blocker",
        "connection pool never returns connections on error paths",
      ),
    ];
    const b = [
      // Different bug in between — must not hide the reworded duplicate below.
      f(
        "svc/db.ts",
        21,
        "warning",
        "query timeout is not propagated to the caller",
      ),
      f(
        "svc/db.ts",
        22,
        "warning",
        "connection pool leaks: connections are not freed on error",
      ),
    ];
    const res = dedupeFindings([
      { reviewer: "bugs", findings: a },
      { reviewer: "sec", findings: b },
    ]);
    const ra = res[0]!;
    const rb = res[1]!;
    // The pool bug posts once (owned by bugs, the blocker); the timeout bug
    // survives untouched; sec's duplicate is suppressed.
    expect(ra.inline).toHaveLength(1);
    expect(rb.inline).toHaveLength(1);
    expect(rb.inline[0]!.body).toContain("timeout");
    expect(rb.suppressed).toBe(1);
  });
  it("attributes the survivor to the reviewer with the strongest finding", () => {
    const a = [f("y.ts", 5, "nit")];
    const b = [f("y.ts", 6, "blocker")];
    const res = dedupeFindings([
      { reviewer: "r1", findings: a },
      { reviewer: "r2", findings: b },
    ]);
    const ra = res[0]!;
    const rb = res[1]!;
    // blocker (r2) beats nit (r1); r2 keeps it, r1 is suppressed.
    expect(ra.inline).toHaveLength(0);
    expect(ra.suppressed).toBe(1);
    expect(rb.inline).toHaveLength(1);
    expect(rb.inline[0]!.severity).toBe("blocker");
  });

  it("returns every reviewer even when one has no findings", () => {
    const a = [f("z.ts", 1, "warning")];
    const res = dedupeFindings([
      { reviewer: "r1", findings: a },
      { reviewer: "r2", findings: [] },
      { reviewer: "r3", findings: [] },
    ]);
    expect(res[0]!.inline).toHaveLength(1);
    expect(res[1]!.inline).toHaveLength(0);
    expect(res[2]!.inline).toHaveLength(0);
    expect(res[1]!.suppressed).toBe(0);
  });

  it("is deterministic: the strongest finding wins regardless of reviewer order", () => {
    // r2 raises a blocker, r1 a warning on the same spot. The blocker should
    // own the survivor no matter which reviewer is listed first.
    const order1 = dedupeFindings([
      { reviewer: "r1", findings: [f("w.ts", 7, "warning", "claim")] },
      { reviewer: "r2", findings: [f("w.ts", 7, "blocker", "claim reworded")] },
    ]);
    const order2 = dedupeFindings([
      { reviewer: "r2", findings: [f("w.ts", 7, "blocker", "claim reworded")] },
      { reviewer: "r1", findings: [f("w.ts", 7, "warning", "claim")] },
    ]);
    // r2 (blocker) owns the survivor in both orderings.
    expect(order1[1]!.inline).toHaveLength(1);
    expect(order1[1]!.inline[0]!.severity).toBe("blocker");
    expect(order1[0]!.suppressed).toBe(1);
    expect(order2[0]!.inline).toHaveLength(1);
    expect(order2[0]!.inline[0]!.severity).toBe("blocker");
    expect(order2[1]!.suppressed).toBe(1);
  });

  it("does not chain: a finding beyond proximity of the anchor starts a new cluster", () => {
    // Three reviewers on the same file. Lines 10 and 16 are within +-8 of each
    // other (anchor = 10); line 20 is 4 lines from 16 but 10 lines from the
    // anchor, so it forms its own cluster instead of chaining through 16.
    const res = dedupeFindings([
      {
        reviewer: "r1",
        findings: [
          f("c.ts", 10, "warning", "missing null check before dereferencing"),
        ],
      },
      {
        reviewer: "r2",
        findings: [
          f("c.ts", 16, "blocker", "missing null check before dereferencing"),
        ],
      },
      {
        reviewer: "r3",
        findings: [
          f("c.ts", 20, "warning", "missing null check before dereferencing"),
        ],
      },
    ]);
    // Cluster 1 (anchor=10): r1's warning + r2's blocker -> r2 owns the survivor.
    expect(res[0]!.suppressed).toBe(1);
    expect(res[1]!.inline).toHaveLength(1);
    expect(res[1]!.inline[0]!.severity).toBe("blocker");
    // Cluster 2 (anchor=20): r3 is too far from anchor 10 to chain -> kept.
    expect(res[2]!.inline).toHaveLength(1);
    expect(res[2]!.suppressed).toBe(0);
  });

  it("merges findings within proximity of the anchor into one survivor", () => {
    // Three reviewers, all within proximity of the anchor (line 10).
    const res = dedupeFindings([
      { reviewer: "r1", findings: [f("c.ts", 10, "warning")] },
      { reviewer: "r2", findings: [f("c.ts", 11, "blocker")] },
      { reviewer: "r3", findings: [f("c.ts", 13, "warning")] },
    ]);
    // All within ±3 of anchor 10 → one cluster, blocker (r2) owns the survivor.
    expect(res[0]!.suppressed).toBe(1);
    expect(res[1]!.inline).toHaveLength(1);
    expect(res[1]!.inline[0]!.severity).toBe("blocker");
    expect(res[2]!.suppressed).toBe(1);
  });
});

describe("suppressPublishedDuplicates", () => {
  const f = (
    path: string,
    line: number,
    severity: "blocker" | "warning" | "nit",
    body: string,
  ) => ({ path, line, severity, body });

  it("suppresses a later higher-severity blocker when a matching warning was already published", () => {
    const published = [
      {
        reviewer: "fast-reviewer",
        findings: [
          f(
            "svc/billing.ts",
            42,
            "warning",
            "concurrent index build will fail on existing duplicate rows",
          ),
        ],
      },
    ];
    const candidate = [
      f(
        "svc/billing.ts",
        43,
        "blocker",
        "concurrent index build will fail on existing duplicate rows in production",
      ),
      f(
        "svc/billing.ts",
        120,
        "warning",
        "missing idempotency key on payment retry path",
      ),
    ];

    const res = suppressPublishedDuplicates(candidate, published);
    expect(res.suppressed).toBe(1);
    expect(res.inline).toHaveLength(1);
    expect(res.inline[0]!.line).toBe(120);
  });

  it("keeps all candidate findings when published list is empty or non-matching", () => {
    const candidate = [
      f("svc/auth.ts", 10, "blocker", "missing tenant authorization check"),
    ];
    expect(suppressPublishedDuplicates(candidate, [])).toEqual({
      inline: candidate,
      suppressed: 0,
    });
    expect(
      suppressPublishedDuplicates(candidate, [
        {
          reviewer: "other",
          findings: [
            f(
              "svc/billing.ts",
              10,
              "blocker",
              "missing tenant authorization check",
            ),
          ],
        },
      ]),
    ).toEqual({
      inline: candidate,
      suppressed: 0,
    });
  });
});

describe("parseReviewOutput resilience (jsonrepair)", () => {
  it("recovers a truncated review instead of throwing", () => {
    // Missing closing braces/brackets (model hit a token limit).
    const truncated =
      '{"summary":"looks ok","findings":[{"path":"a.ts","line":1,"severity":"blocker","body":"boom"}';
    const { review: out } = parseReviewOutput(truncated);
    expect(out.summary).toBe("looks ok");
    expect(out.findings).toHaveLength(1);
    expect(out.findings[0]!.path).toBe("a.ts");
  });
  it("recovers JSON with a trailing comma", () => {
    const { review: out } = parseReviewOutput(
      '{"summary":"s","findings":[],"walkthrough":[],}',
    );
    expect(out.summary).toBe("s");
  });
});

describe("validateFindings snapping", () => {
  const files = [{ path: "src/x.ts", patch }]; // commentable RIGHT lines: 1..4
  it("snaps an off-by-a-few finding to the nearest commentable line", () => {
    const { inline, dropped } = validateFindings(
      [{ path: "src/x.ts", line: 7, severity: "warning", body: "near" }],
      files,
    );
    expect(dropped).toHaveLength(0);
    expect(inline).toHaveLength(1);
    expect(inline[0]!.line).toBe(4); // snapped from 7 to nearest (4)
  });
  it("drops a finding with no commentable line within the window", () => {
    const { inline, dropped } = validateFindings(
      [{ path: "src/x.ts", line: 500, severity: "nit", body: "far" }],
      files,
    );
    expect(inline).toHaveLength(0);
    expect(dropped).toHaveLength(1);
  });
  it("drops a finding on a file not in the diff", () => {
    const { inline, dropped } = validateFindings(
      [{ path: "other.ts", line: 1, severity: "nit", body: "x" }],
      files,
    );
    expect(inline).toHaveLength(0);
    expect(dropped).toHaveLength(1);
  });
});

describe("ensemble v2: canonical model vote dedup, fixed denominator, clustering, consensus merge", () => {
  it("normalizes canonical provider/model strings and model families", () => {
    expect(normalizeModelId("OpenAI:GPT-5.4")).toBe("openai/gpt-5.4");
    expect(normalizeModelId("gpt-5.4")).toBe("openai/gpt-5.4");
    expect(normalizeModelId("openrouter/openai/gpt-5.4")).toBe(
      "openai/gpt-5.4",
    );
    expect(normalizeModelId("claude-opus-4-6")).toBe(
      "anthropic/claude-opus-4-6",
    );
    expect(normalizeModelId("gemini/gemini-2.5-pro")).toBe(
      "google/gemini-2.5-pro",
    );
    expect(modelFamily("openai:gpt-5.4")).toBe("openai");
    expect(modelFamily("claude-opus-4-6")).toBe("anthropic");
    expect(modelFamily("model-a")).toBe("model-a");
    // Custom gateway/proxy prefixes unwrap to the underlying model family so
    // cross-family consensus tracks true model diversity behind LiteLLM/Inference.net.
    expect(normalizeModelId("litellm:gemini-4-neon")).toBe(
      "google/gemini-4-neon",
    );
    expect(normalizeModelId("litellm/claude-opus-5-5")).toBe(
      "anthropic/claude-opus-5-5",
    );
    expect(normalizeModelId("inference-net:moonshotai/kimi-k3.1-pro")).toBe(
      "moonshotai/kimi-k3.1-pro",
    );
    expect(normalizeModelId("glm-5.3")).toBe("zhipu/glm-5.3");
    expect(modelFamily("litellm:gemini-4-neon")).toBe("google");
    expect(modelFamily("inference-net:moonshotai/kimi-k3.1-pro")).toBe(
      "moonshotai",
    );
    expect(modelFamily("glm-5.3")).toBe("zhipu");
  });

  it("prevents duplicate model entries from manufacturing a 2/2 or 2/3 majority", () => {
    const bug = {
      path: "src/auth.ts",
      line: 10,
      severity: "blocker" as const,
      body: "SQL injection: unsanitized user input concatenated into query",
    };

    // Same model listed twice via alias forms must NOT confirm 2/2.
    const dupTwo = mergeEnsemble(
      [
        { model: "openai/gpt-5.4", findings: [bug] },
        { model: "OpenAI:GPT-5.4", findings: [bug] },
      ],
      undefined,
      { panelModels: ["openai/gpt-5.4", "OpenAI:GPT-5.4"] },
    );
    expect(dupTwo.confirmed).toEqual([]);
    expect(dupTwo.uncertain).toHaveLength(1);
    expect(dupTwo.uncertain[0]?.consensus).toEqual({
      agreedModels: ["openai/gpt-5.4"],
      panelModels: ["openai/gpt-5.4"],
      agreement: 1,
    });

    // Two copies of gpt-5.4 + one silent claude must NOT confirm 2/3.
    const dupThree = mergeEnsemble(
      [
        { model: "openai/gpt-5.4", findings: [bug] },
        { model: "gpt-5.4", findings: [bug] },
        { model: "anthropic/claude-opus-4-6", findings: [] },
      ],
      undefined,
      {
        panelModels: ["openai/gpt-5.4", "gpt-5.4", "anthropic/claude-opus-4-6"],
      },
    );
    expect(dupThree.confirmed).toEqual([]);
    expect(dupThree.uncertain).toHaveLength(1);
    expect(dupThree.uncertain[0]?.consensus).toEqual({
      agreedModels: ["openai/gpt-5.4"],
      panelModels: ["openai/gpt-5.4", "anthropic/claude-opus-4-6"],
      agreement: 0.5,
    });
  });

  it("retains the configured panel denominator when a leg fails", () => {
    const bug = {
      path: "src/billing.ts",
      line: 25,
      severity: "warning" as const,
      body: "Retry loop lacks an idempotency key and can double-charge customers",
    };
    const merged = mergeEnsemble(
      [{ model: "openai/gpt-5.4", findings: [bug] }],
      undefined,
      { panelModels: ["openai/gpt-5.4", "anthropic/claude-opus-4-6"] },
    );
    expect(merged.confirmed).toEqual([]);
    expect(merged.uncertain).toHaveLength(1);
    expect(merged.uncertain[0]?.consensus).toEqual({
      agreedModels: ["openai/gpt-5.4"],
      panelModels: ["openai/gpt-5.4", "anthropic/claude-opus-4-6"],
      agreement: 0.5,
    });
  });

  it("clusters findings up to 12 lines apart on strong title match or >=2 shared backticked code identifiers while keeping general body matching at <=5 and non-transitive", () => {
    const byTitleA = {
      path: "src/webhook.ts",
      line: 10,
      severity: "blocker" as const,
      title: "Missing signature check on webhook payload",
      body: "The handler parses JSON before authenticating the incoming request.",
    };
    const byTitleB = {
      path: "src/webhook.ts",
      line: 22,
      severity: "blocker" as const,
      title: "Missing signature check on webhook payload",
      body: "Forged HTTP requests can trigger billing events without HMAC verification.",
    };
    expect(findingsAgree(byTitleA, byTitleB)).toBe(true);

    // 13 lines apart exceeds the extended 12-line window.
    expect(findingsAgree(byTitleA, { ...byTitleB, line: 23 })).toBe(false);

    // >= 2 distinctive backticked code identifiers within 12 lines cluster even when prose differs.
    const bySymA = {
      path: "src/session.ts",
      line: 40,
      severity: "warning" as const,
      body: "`verifySessionCookie` trusts `sessionCacheKey` without checking expiry.",
    };
    const bySymB = {
      path: "src/session.ts",
      line: 51,
      severity: "warning" as const,
      body: "Stale entries in `sessionCacheKey` bypass revocation inside `verifySessionCookie`.",
    };
    expect(findingsAgree(bySymA, bySymB)).toBe(true);
    expect(findingsAgree(bySymA, { ...bySymB, line: 53 })).toBe(false);

    // Generic stopword backticks (`null`, `undefined`) must NOT falsely cluster 8 lines apart.
    const genericA = {
      path: "src/session.ts",
      line: 40,
      severity: "warning" as const,
      body: "Branch returns `null` instead of `undefined` when missing.",
    };
    const genericB = {
      path: "src/session.ts",
      line: 48,
      severity: "warning" as const,
      body: "Caller checks `undefined` while timeout handler sets `null`.",
    };
    expect(findingsAgree(genericA, genericB)).toBe(false);

    // Non-transitivity: line 10 anchors line 20 (delta 10 <= 12), but line 30 (delta 20 from anchor) starts a new cluster.
    const chain = mergeEnsemble(
      [
        { model: "openai/gpt-5.4", findings: [{ ...byTitleA, line: 10 }] },
        {
          model: "anthropic/claude-opus-4-6",
          findings: [{ ...byTitleB, line: 20 }],
        },
        {
          model: "google/gemini-2.5-pro",
          findings: [{ ...byTitleB, line: 30 }],
        },
      ],
      undefined,
      {
        panelModels: [
          "openai/gpt-5.4",
          "anthropic/claude-opus-4-6",
          "google/gemini-2.5-pro",
        ],
      },
    );
    expect(chain.confirmed).toHaveLength(1);
    expect(chain.confirmed[0]?.consensus?.agreedModels).toEqual([
      "openai/gpt-5.4",
      "anthropic/claude-opus-4-6",
    ]);
    expect(chain.uncertain).toHaveLength(1);
    expect(chain.uncertain[0]?.line).toBe(30);
  });

  it("merges consensus metadata cleanly in dedupeFindings", () => {
    const f1 = {
      path: "src/auth.ts",
      line: 10,
      severity: "blocker" as const,
      title: "Unchecked signature in webhook handler",
      body: "Webhook handler skips HMAC signature verification before processing events.",
      consensus: {
        agreedModels: ["openai/gpt-5.4"],
        panelModels: ["openai/gpt-5.4", "anthropic/claude-opus-4-6"],
        agreement: 0.5,
        verifiedMinority: true,
      },
    };
    const f2 = {
      path: "src/auth.ts",
      line: 12,
      severity: "blocker" as const,
      title: "Unchecked signature in webhook handler",
      body: "Webhook handler skips HMAC signature verification before processing events.",
      consensus: {
        agreedModels: ["anthropic/claude-opus-4-6"],
        panelModels: ["anthropic/claude-opus-4-6", "google/gemini-2.5-pro"],
        agreement: 0.5,
        verifiedMinority: true,
      },
    };
    const [rCode, rSec] = dedupeFindings([
      { reviewer: "code", findings: [f1] },
      { reviewer: "security", findings: [f2] },
    ]);
    // Specialized reviewer wins representative and merges consensus across both models.
    expect(rCode?.suppressed).toBe(1);
    expect(rSec?.inline).toHaveLength(1);
    expect(rSec?.inline[0]?.consensus).toEqual({
      agreedModels: ["openai/gpt-5.4", "anthropic/claude-opus-4-6"],
      panelModels: [
        "openai/gpt-5.4",
        "anthropic/claude-opus-4-6",
        "google/gemini-2.5-pro",
      ],
      agreement: 2 / 3,
    });
    // verifiedMinority is cleared once >= 2 distinct models agreed.
    expect(rSec?.inline[0]?.consensus?.verifiedMinority).toBeUndefined();
  });

  it("does not merge unrelated findings citing `leg.harness` 10 lines apart from the same model or across two models", () => {
    const bugA = {
      path: "packages/core/src/index.ts",
      line: 100,
      severity: "warning" as const,
      title: "Missing null check before provider lookup",
      body: "Dereferencing `leg.harness` before verifying resolution throws when credentials are absent.",
    };
    const bugB = {
      path: "packages/core/src/index.ts",
      line: 110,
      severity: "warning" as const,
      title: "Telemetry logs raw object reference",
      body: "Passing `leg.harness` directly to structured logs prints an unserialized instance instead of its string label.",
    };

    expect(findingsAgree(bugA, bugB)).toBe(false);

    // Same model raising two distinct bugs 10 lines apart: neither is dropped.
    const sameModel = mergeEnsemble(
      [
        { model: "openai/gpt-5.4", findings: [bugA, bugB] },
        { model: "anthropic/claude-opus-4-6", findings: [] },
      ],
      undefined,
      { panelModels: ["openai/gpt-5.4", "anthropic/claude-opus-4-6"] },
    );
    expect(sameModel.confirmed).toEqual([]);
    expect(sameModel.uncertain).toHaveLength(2);

    // Two different models raising unrelated bugs citing `leg.harness` 10 lines apart: no false 2/2 confirmation.
    const twoModels = mergeEnsemble(
      [
        { model: "openai/gpt-5.4", findings: [bugA] },
        { model: "anthropic/claude-opus-4-6", findings: [bugB] },
      ],
      undefined,
      { panelModels: ["openai/gpt-5.4", "anthropic/claude-opus-4-6"] },
    );
    expect(twoModels.confirmed).toEqual([]);
    expect(twoModels.uncertain).toHaveLength(2);

    // Same model raising two findings 10 lines apart even with matching titles never collapses beyond the 5-line window.
    const sameModelMatchingTitle = mergeEnsemble(
      [
        {
          model: "openai/gpt-5.4",
          findings: [
            {
              path: "src/webhook.ts",
              line: 10,
              severity: "blocker" as const,
              title: "Missing signature check on webhook payload",
              body: "First endpoint parses JSON before checking signature.",
            },
            {
              path: "src/webhook.ts",
              line: 20,
              severity: "blocker" as const,
              title: "Missing signature check on webhook payload",
              body: "Second endpoint parses JSON before checking signature.",
            },
          ],
        },
        { model: "anthropic/claude-opus-4-6", findings: [] },
      ],
      undefined,
      { panelModels: ["openai/gpt-5.4", "anthropic/claude-opus-4-6"] },
    );
    expect(sameModelMatchingTitle.confirmed).toEqual([]);
    expect(sameModelMatchingTitle.uncertain).toHaveLength(2);
  });

  it("distinguishes same-model legs by differing harness or reasoning while collapsing exact duplicates", () => {
    const bug = {
      path: "src/auth.ts",
      line: 14,
      severity: "blocker" as const,
      title: "Unchecked token expiry",
      body: "Session verification accepts expired tokens without checking `exp`.",
    };

    // Mixed-harness panel on the same canonical model reaches 2/2 consensus.
    const mixedHarness = mergeEnsemble(
      [
        { model: "claude-sonnet-4-6", harness: "claude", findings: [bug] },
        {
          model: "anthropic/claude-sonnet-4-6",
          harness: "pi",
          findings: [bug],
        },
      ],
      undefined,
      {
        panelModels: [
          { model: "claude-sonnet-4-6", harness: "claude" },
          { model: "anthropic/claude-sonnet-4-6", harness: "pi" },
        ],
      },
    );
    expect(mixedHarness.confirmed).toHaveLength(1);
    expect(mixedHarness.uncertain).toEqual([]);
    expect(mixedHarness.confirmed[0]?.consensus).toEqual({
      agreedModels: [
        "anthropic/claude-sonnet-4-6@claude",
        "anthropic/claude-sonnet-4-6@pi",
      ],
      panelModels: [
        "anthropic/claude-sonnet-4-6@claude",
        "anthropic/claude-sonnet-4-6@pi",
      ],
      agreement: 1,
    });

    // Mixed-reasoning panel on the same canonical model and harness reaches 2/2 consensus.
    const mixedReasoning = mergeEnsemble(
      [
        {
          model: "openai/gpt-5.4",
          harness: "whip",
          reasoning: "low",
          findings: [bug],
        },
        {
          model: "gpt-5.4",
          harness: "whip",
          reasoning: "high",
          findings: [bug],
        },
      ],
      undefined,
      {
        panelModels: [
          { model: "openai/gpt-5.4", harness: "whip", reasoning: "low" },
          { model: "gpt-5.4", harness: "whip", reasoning: "high" },
        ],
      },
    );
    expect(mixedReasoning.confirmed).toHaveLength(1);
    expect(mixedReasoning.confirmed[0]?.consensus).toEqual({
      agreedModels: ["openai/gpt-5.4@low", "openai/gpt-5.4@high"],
      panelModels: ["openai/gpt-5.4@low", "openai/gpt-5.4@high"],
      agreement: 1,
    });

    // Identical (model, harness, reasoning) tuple still collapses to 1 voter and cannot confirm.
    const exactDup = mergeEnsemble(
      [
        { model: "claude-sonnet-4-6", harness: "claude", findings: [bug] },
        {
          model: "anthropic/claude-sonnet-4-6",
          harness: "claude",
          findings: [bug],
        },
      ],
      undefined,
      {
        panelModels: [
          { model: "claude-sonnet-4-6", harness: "claude" },
          { model: "anthropic/claude-sonnet-4-6", harness: "claude" },
        ],
      },
    );
    expect(exactDup.confirmed).toEqual([]);
    expect(exactDup.uncertain).toHaveLength(1);
    expect(exactDup.uncertain[0]?.consensus?.panelModels).toEqual([
      "anthropic/claude-sonnet-4-6",
    ]);
  });
});

describe("diffLineRanges and renderFileTree TOC", () => {
  it("computes exact 1-based inclusive line ranges matching unbounded renderDiff across trailing newlines, CRLF, binary, and duplicate paths", () => {
    const sample = [
      { path: "src/a.ts", patch: "@@ -1,1 +1,2 @@\n line1\n+line2\n" },
      { path: "assets/logo.png", patch: undefined },
      { path: "src/b.ts", patch: "@@ -1,1 +1,2 @@\r\n crlf1\r\n+crlf2" },
      { path: "src/dup.ts", patch: "@@ -1,1 +0,0 @@\n-old" },
      { path: "src/dup.ts", patch: "@@ -0,0 +1,1 @@\n+new" },
    ];
    const rendered = renderDiff(sample);
    const lines = rendered.split(/\r?\n/);
    const ranges = diffLineRanges(sample);

    expect(ranges.size).toBe(4);
    expect(ranges.get("src/dup.ts")).toHaveLength(2);
    const seen = new Map<string, number>();
    for (const file of sample) {
      const occ = seen.get(file.path) ?? 0;
      seen.set(file.path, occ + 1);
      const range = ranges.get(file.path)?.[occ];
      expect(range).toBeDefined();
      const slice = lines.slice(range!.startLine - 1, range!.endLine);
      expect(slice[0]).toBe(`### ${file.path}`);
      if (file.patch) {
        expect(slice.join("\n")).toBe(
          `### ${file.path}\n${file.patch.replace(/\r\n/g, "\n")}`,
        );
      } else {
        expect(slice).toEqual([
          `### ${file.path}`,
          "(no textual diff — binary or too large)",
        ]);
      }
    }

    const tree = renderFileTree(sample, { diffLineRanges: ranges });
    const rangeA = ranges.get("src/a.ts")![0]!;
    const rangeLogo = ranges.get("assets/logo.png")![0]!;
    const rangeB = ranges.get("src/b.ts")![0]!;
    const [rangeDup1, rangeDup2] = ranges.get("src/dup.ts")!;
    expect(tree).toContain(
      `- src/a.ts (+1 −0) [diff L${rangeA.startLine}-${rangeA.endLine}]`,
    );
    expect(tree).toContain(
      `- assets/logo.png (binary/too large) [diff L${rangeLogo.startLine}-${rangeLogo.endLine}]`,
    );
    expect(tree).toContain(
      `- src/b.ts (+1 −0) [diff L${rangeB.startLine}-${rangeB.endLine}]`,
    );
    expect(tree).toContain(
      `- src/dup.ts (+0 −1) [diff L${rangeDup1!.startLine}-${rangeDup1!.endLine}]`,
    );
    expect(tree).toContain(
      `- src/dup.ts (+1 −0) [diff L${rangeDup2!.startLine}-${rangeDup2!.endLine}]`,
    );
  });
});

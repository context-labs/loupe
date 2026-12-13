import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Finding, ReviewResult } from "@loupe/core";
import { HarnessError } from "@loupe/harness";

import {
  CombinedSummaryPublicationError,
  type ReviewerOutcome,
} from "../src/orchestrate";
import {
  annotateFailure,
  setOutput,
  statusForError,
  statusForOutcomes,
  summarizeOutputs,
} from "../src/output";

let outputDir: string;
let outputFile: string;

beforeEach(() => {
  outputDir = mkdtempSync(join(tmpdir(), "loupe-github-output-"));
  outputFile = join(outputDir, "out.txt");
  process.env["GITHUB_OUTPUT"] = outputFile;
});

afterEach(() => {
  delete process.env["GITHUB_OUTPUT"];
  rmSync(outputDir, { recursive: true, force: true });
});

describe("setOutput", () => {
  it("writes a name=value line to $GITHUB_OUTPUT", () => {
    setOutput("status", "ok");
    expect(readFileSync(outputFile, "utf8")).toBe("status=ok\n");
  });

  it("appends multiple lines", () => {
    setOutput("a", "1");
    setOutput("b", "2");
    expect(readFileSync(outputFile, "utf8")).toBe("a=1\nb=2\n");
  });

  it("is a no-op when GITHUB_OUTPUT is unset", () => {
    delete process.env["GITHUB_OUTPUT"];
    setOutput("status", "ok"); // must not throw
  });
});

describe("annotateFailure", () => {
  afterEach(() => {
    delete process.env["GITHUB_ACTIONS"];
  });

  it("writes a GitHub error-annotation command on one line under Actions", () => {
    process.env["GITHUB_ACTIONS"] = "true";
    const writes: string[] = [];
    const spy = (s: string) => (writes.push(s), true);
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = spy as typeof process.stdout.write;
    try {
      annotateFailure("code (quota)\nsecond line");
    } finally {
      process.stdout.write = orig;
    }
    expect(writes.join("")).toBe(
      "::error title=loupe review failed::code (quota)%0Asecond line\n",
    );
  });

  it("escapes %, CR, and LF before emitting workflow commands", () => {
    process.env["GITHUB_ACTIONS"] = "true";
    const writes: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((s: string) => (
      writes.push(s),
      true
    )) as typeof process.stdout.write;
    try {
      annotateFailure("100% failed%0A::set-env::bad\r\nnext");
    } finally {
      process.stdout.write = orig;
    }
    expect(writes.join("")).toBe(
      "::error title=loupe review failed::100%25 failed%250A::set-env::bad%0D%0Anext\n",
    );
  });

  it("is a no-op outside GitHub Actions", () => {
    delete process.env["GITHUB_ACTIONS"];
    const writes: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((s: string) => (
      writes.push(s),
      true
    )) as typeof process.stdout.write;
    try {
      annotateFailure("should not print");
    } finally {
      process.stdout.write = orig;
    }
    expect(writes).toHaveLength(0);
  });
});

describe("statusForError", () => {
  it("maps a quota HarnessError to 'quota'", () => {
    expect(
      statusForError(new HarnessError("insufficient balance", "quota")),
    ).toBe("quota");
  });

  it("maps a rate-limit HarnessError to 'rate-limit'", () => {
    expect(
      statusForError(new HarnessError("429 Too Many Requests", "rate-limit")),
    ).toBe("rate-limit");
  });

  it("maps an unknown HarnessError to 'failed'", () => {
    expect(statusForError(new HarnessError("exited 1: boom", "unknown"))).toBe(
      "failed",
    );
  });

  it("maps a bare Error to 'failed'", () => {
    expect(statusForError(new Error("transient"))).toBe("failed");
  });

  it("maps a non-Error value to 'failed'", () => {
    expect(statusForError("oops")).toBe("failed");
  });
});

// Helpers for building outcomes without the full ReviewResult shape.
const ok = (name: string): ReviewerOutcome => ({
  name,
  ok: true,
  result: {} as never,
});
const fail = (
  name: string,
  error: string,
  kind?: "quota" | "rate-limit" | "unknown",
): ReviewerOutcome => ({ name, ok: false, error, kind });

describe("statusForOutcomes", () => {
  it("is 'ok' when every reviewer succeeded", () => {
    expect(statusForOutcomes([ok("a"), ok("b")])).toBe("ok");
  });

  it("is 'degraded' when every reviewer succeeded but coverage was degraded", () => {
    const degradedOutcome: ReviewerOutcome = {
      name: "a",
      ok: true,
      result: {
        inlineCount: 0,
        droppedCount: 0,
        requestedChanges: false,
        summary: "s",
        inline: [],
        overflow: [],
        dropped: [],
        diagnostics: {
          verify: "failed",
        } as unknown as ReviewResult["diagnostics"],
        reviewedHeadSha: "a".repeat(40),
      },
    };
    expect(statusForOutcomes([degradedOutcome, ok("b")])).toBe("degraded");
    expect(
      statusForOutcomes([degradedOutcome, fail("b", "429", "rate-limit")]),
    ).toBe("rate-limit");
    expect(statusForOutcomes([degradedOutcome], true)).toBe("failed");
  });

  it("is 'quota' when a reviewer failed with kind 'quota'", () => {
    expect(
      statusForOutcomes([ok("a"), fail("b", "402 Payment Required", "quota")]),
    ).toBe("quota");
  });

  it("is 'rate-limit' when a reviewer failed with kind 'rate-limit'", () => {
    expect(
      statusForOutcomes([
        ok("a"),
        fail("b", "429 Too Many Requests", "rate-limit"),
      ]),
    ).toBe("rate-limit");
  });

  it("is 'failed' when a reviewer failed with no kind", () => {
    expect(statusForOutcomes([ok("a"), fail("b", "boom")])).toBe("failed");
  });

  it("ranks the most actionable kind across mixed failures (quota > rate-limit > failed)", () => {
    expect(
      statusForOutcomes([
        fail("a", "transient", "unknown"),
        fail("b", "429", "rate-limit"),
        fail("c", "402", "quota"),
      ]),
    ).toBe("quota");
    expect(
      statusForOutcomes([
        fail("a", "transient", "unknown"),
        fail("b", "429", "rate-limit"),
      ]),
    ).toBe("rate-limit");
    expect(
      statusForOutcomes([fail("a", "boom"), fail("b", "also boom", "unknown")]),
    ).toBe("failed");
  });
});

describe("CombinedSummaryPublicationError status recovery", () => {
  it("carries the reviewer outcomes so status survives a summary-post failure", () => {
    const outcomes = [ok("a"), fail("b", "402 Payment Required", "quota")];
    const err = new CombinedSummaryPublicationError(
      new Error("summary post 500"),
      outcomes,
    );
    // A caller recovers the run's real status from the carried outcomes
    // instead of the blanket "failed" the catch would otherwise derive.
    expect(err.outcomes).toBe(outcomes);
    expect(statusForOutcomes(err.outcomes)).toBe("quota");
  });
});

describe("statusForOutcomes with a failed summary post", () => {
  it("is 'failed' when every reviewer succeeded but the summary failed to post", () => {
    expect(statusForOutcomes([ok("a"), ok("b")], true)).toBe("failed");
  });

  it("is 'quota' when a reviewer hit quota even though the summary post failed", () => {
    expect(statusForOutcomes([ok("a"), fail("b", "402", "quota")], true)).toBe(
      "quota",
    );
  });

  it("is 'rate-limit' when a reviewer hit rate-limit even though the summary post failed", () => {
    expect(statusForOutcomes([fail("a", "429", "rate-limit")], true)).toBe(
      "rate-limit",
    );
  });
});

describe("summarizeOutputs", () => {
  const head = "a".repeat(40);
  const fd = (severity: Finding["severity"], line = 1): Finding => ({
    path: "x.ts",
    line,
    severity,
    body: `${severity} ${line}`,
  });
  const ran = (
    name: string,
    result: Partial<ReviewResult> = {},
  ): ReviewerOutcome => ({
    name,
    ok: true,
    result: {
      inlineCount: 0,
      droppedCount: 0,
      requestedChanges: false,
      summary: "s",
      inline: [],
      overflow: [],
      dropped: [],
      diagnostics: {} as ReviewResult["diagnostics"],
      reviewedHeadSha: head,
      ...result,
    },
  });
  const emptyScope = (name: string) =>
    ran(name, {
      reviewedHeadSha: undefined,
      summary: "No changed files in scope",
    });

  it("is clean when reviewers ran with no findings", () => {
    expect(summarizeOutputs([ran("a")])).toEqual({
      verdict: "clean",
      blockers: 0,
      warnings: 0,
      nits: 0,
    });
  });

  it("is nits / warnings by highest non-blocking severity", () => {
    expect(summarizeOutputs([ran("a", { inline: [fd("nit")] })]).verdict).toBe(
      "nits",
    );
    expect(
      summarizeOutputs([
        ran("a", { inline: [fd("nit")] }),
        ran("b", { overflow: [fd("warning")] }),
      ]),
    ).toEqual({ verdict: "warnings", blockers: 0, warnings: 1, nits: 1 });
  });

  it("is changes_requested on blockers, outranking failures", () => {
    expect(
      summarizeOutputs([
        ran("a", { inline: [fd("blocker")] }),
        fail("b", "boom"),
      ]),
    ).toEqual({
      verdict: "changes_requested",
      blockers: 1,
      warnings: 0,
      nits: 0,
    });
  });

  it("counts a REQUEST_CHANGES-only blocker once without double-counting", () => {
    expect(summarizeOutputs([ran("a", { requestedChanges: true })])).toEqual({
      verdict: "changes_requested",
      blockers: 1,
      warnings: 0,
      nits: 0,
    });
    expect(
      summarizeOutputs([
        ran("a", {
          requestedChanges: true,
          inline: [fd("blocker"), fd("blocker", 2)],
        }),
      ]).blockers,
    ).toBe(2);
  });

  it("sums inline, overflow, concerns, and demotedBy422 exactly once", () => {
    const out = summarizeOutputs([
      ran("a", {
        inline: [fd("nit", 1)],
        overflow: [fd("warning", 2)],
        concerns: [{ title: "c", detail: "d", severity: "warning" }],
        demotedBy422: [fd("blocker", 3)],
        // 422-demoted findings are also mirrored into dropped notes; those
        // must not be counted again.
        dropped: [fd("blocker", 3)],
      }),
    ]);
    expect(out).toEqual({
      verdict: "changes_requested",
      blockers: 1,
      warnings: 2,
      nits: 1,
    });
  });

  it("is failed when a reviewer failed or the summary failed without blockers", () => {
    expect(summarizeOutputs([ran("a"), fail("b", "boom")]).verdict).toBe(
      "failed",
    );
    expect(
      summarizeOutputs([ran("a", { inline: [fd("warning")] })], true),
    ).toEqual({ verdict: "failed", blockers: 0, warnings: 1, nits: 0 });
  });

  it("is skipped when nothing ran", () => {
    expect(summarizeOutputs([]).verdict).toBe("skipped");
    expect(
      summarizeOutputs([
        emptyScope("a"),
        ran("b", { reviewedHeadSha: undefined, titleSkipped: true }),
        ran("c", {
          inline: [fd("blocker")],
          skipped: { reason: "head-moved" },
        }),
      ]),
    ).toEqual({ verdict: "skipped", blockers: 0, warnings: 0, nits: 0 });
  });

  it("is changes_requested when a clean delta run carries a prior blocker", () => {
    expect(
      summarizeOutputs([
        { ...ran("a"), carried: { blockers: 1, warnings: 2, nits: 0 } },
      ]),
    ).toEqual({
      verdict: "changes_requested",
      blockers: 1,
      warnings: 2,
      nits: 0,
    });
  });

  it("keeps a failed reviewer's already-published REQUEST_CHANGES", () => {
    expect(
      summarizeOutputs([
        {
          name: "a",
          ok: false,
          error: "422",
          published: { requestedChanges: true, inline: [fd("blocker")] },
        },
      ]),
    ).toEqual({
      verdict: "changes_requested",
      blockers: 1,
      warnings: 0,
      nits: 0,
    });
  });

  it("counts an in-place upgrade's REQUEST_CHANGES once", () => {
    expect(
      summarizeOutputs([
        ran("owner", { requestedChanges: true, inline: [fd("blocker")] }),
        ran("upgrader", {
          requestedChanges: true,
          requestedChangesBacksUpgrade: true,
        }),
      ]).blockers,
    ).toBe(1);
  });

  it("reports degraded verdict instead of clean when verification fails with zero findings", () => {
    const outcome = ran("a", {
      diagnostics: {
        verify: "failed",
      } as unknown as ReviewResult["diagnostics"],
    });
    expect(statusForOutcomes([outcome])).toBe("degraded");
    expect(summarizeOutputs([outcome])).toEqual({
      verdict: "degraded",
      blockers: 0,
      warnings: 0,
      nits: 0,
    });
  });

  it("reports degraded verdict while preserving warning counts and keeping blocker precedence", () => {
    const degradedWithWarning = ran("a", {
      inline: [fd("warning")],
      diagnostics: {
        verify: "failed",
        degradedLegs: ["verify:openai/gpt-5.4"],
      } as unknown as ReviewResult["diagnostics"],
    });
    expect(statusForOutcomes([degradedWithWarning])).toBe("degraded");
    expect(summarizeOutputs([degradedWithWarning])).toEqual({
      verdict: "degraded",
      blockers: 0,
      warnings: 1,
      nits: 0,
    });

    const degradedWithBlocker = ran("a", {
      inline: [fd("blocker")],
      diagnostics: {
        fallbackLegs: ["openai/gpt-5.4"],
      } as unknown as ReviewResult["diagnostics"],
    });
    expect(statusForOutcomes([degradedWithBlocker])).toBe("degraded");
    expect(summarizeOutputs([degradedWithBlocker])).toEqual({
      verdict: "changes_requested",
      blockers: 1,
      warnings: 0,
      nits: 0,
    });
  });
});

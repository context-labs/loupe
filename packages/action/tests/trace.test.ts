import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { HarnessTraceEvent } from "@loupe/harness";

import {
  createTraceCollector,
  redactTraceText,
  renderReviewsTrace,
  renderTraceSection,
  summarizeTrace,
  writeReviewsTraceToSummary,
  type ReviewerTrace,
} from "../src/trace";

function sample(): HarnessTraceEvent[] {
  return [
    {
      type: "reasoning",
      delta: "user wants a safe file read; check for path traversal. ",
      model: "moonshotai/kimi-k3.1-pro",
      phase: "primary:moonshotai/kimi-k3.1-pro",
    },
    {
      type: "text",
      delta: '{"summary":',
      phase: "primary:moonshotai/kimi-k3.1-pro",
    },
    {
      type: "tool_start",
      name: "read",
      args: '{"path":"src/a.ts"}',
      phase: "primary:moonshotai/kimi-k3.1-pro",
    },
    {
      type: "tool_end",
      name: "read",
      result: "export const a = 1;",
      phase: "primary:moonshotai/kimi-k3.1-pro",
    },
    {
      type: "text",
      delta: '"done","findings":[]}',
      phase: "primary:moonshotai/kimi-k3.1-pro",
    },
    {
      type: "done",
      text: '{"summary":"safe","findings":[],"concerns":[]}',
      phase: "primary:moonshotai/kimi-k3.1-pro",
    },
  ];
}

describe("renderTraceSection", () => {
  it("renders a compact trace with collapsible details when includeDetails is true", () => {
    const md = renderTraceSection("engine", sample(), {
      harness: "whip",
      includeDetails: true,
    });
    expect(md).toContain("### ✅ engine");
    expect(md).toContain("`whip` · `moonshotai/kimi-k3.1-pro` · 1 inspection");
    expect(md).toContain("#### ✅ Review");
    expect(md).toContain("<strong>🧠 Thinking</strong>");
    expect(md).toContain("**Inspected**");
    expect(md).toContain("<summary>1. <code>read</code>");
    expect(md).toContain("<strong>📝 Output</strong>");
    // The terminal output replaces, rather than duplicates, streamed reply text.
    expect(md.match(/📝 Output/g)).toHaveLength(1);
  });

  it("separates primary and verification phases", () => {
    const md = renderTraceSection("engine", [
      ...sample(),
      {
        type: "reasoning",
        delta: "check evidence",
        model: "moonshotai/kimi-k3.1-pro",
        phase: "verify:moonshotai/kimi-k3.1-pro",
      },
      {
        type: "done",
        text: '{"verdicts":[]}',
        model: "moonshotai/kimi-k3.1-pro",
        phase: "verify:moonshotai/kimi-k3.1-pro",
      },
    ]);
    expect(md).toContain("#### ✅ Review");
    expect(md).toContain("#### ✅ Verify findings");
    expect(md).toContain(
      "`unknown` · `moonshotai/kimi-k3.1-pro` · 1 inspection",
    );
  });

  it("uses a longer fence when output contains backticks", () => {
    const md = renderTraceSection(
      "x",
      [
        { type: "done", text: "before\n```ts\nconst x = 1\n```\nafter" },
      ] as HarnessTraceEvent[],
      { includeDetails: true },
    );
    expect(md).toContain("````json");
    expect(md).toContain("```ts");
    expect(md).toContain("\n````\n");
  });

  it("escapes HTML in untrusted event content", () => {
    const md = renderTraceSection(
      "x",
      [
        { type: "tool_start", name: "grep", args: "pattern <details>" },
        { type: "tool_end", name: "grep", result: "</details><script>" },
        { type: "done", text: "ok" },
      ] as HarnessTraceEvent[],
      { includeDetails: true },
    );
    expect(md).not.toContain("<script>");
    expect(md).toContain("&lt;details&gt;");
    expect(md).toContain("&lt;/details&gt;&lt;script&gt;");
  });

  it("pairs repeated tools in order and handles orphaned tool events", () => {
    const md = renderTraceSection(
      "x",
      [
        { type: "tool_start", name: "read", args: "first" },
        { type: "tool_start", name: "read", args: "second" },
        { type: "tool_end", name: "read", result: "second result" },
        { type: "tool_end", name: "read", result: "first result" },
        { type: "tool_end", name: "grep", result: "orphan result" },
        { type: "tool_start", name: "bash", args: "unfinished" },
        { type: "done", text: "ok" },
      ] as HarnessTraceEvent[],
      { includeDetails: true },
    );
    expect(md).toContain("second result");
    expect(md).toContain("first result");
    expect(md).toContain("orphan result");
    expect(md).toContain("_No result was captured._");
    expect(md.match(/<summary>\d+\. <code>/g)).toHaveLength(4);
  });

  it("keeps complete early blocks when a phase exceeds its cap", () => {
    const events: HarnessTraceEvent[] = [
      { type: "reasoning", delta: "r".repeat(1000) },
      ...Array.from({ length: 12 }, (_, i) => [
        { type: "tool_start", name: "read", args: `file-${i}` },
        { type: "tool_end", name: "read", result: "x".repeat(4000) },
      ]).flat(),
      { type: "done", text: "ok" },
    ] as HarnessTraceEvent[];
    const md = renderTraceSection("large", events, { includeDetails: true });
    expect(md).toContain("🧠 Thinking");
    expect(md).toContain("file-0");
    expect(md).toContain("Phase truncated at a complete block");
    expect((md.match(/<details>/g) ?? []).length).toBe(
      (md.match(/<\/details>/g) ?? []).length,
    );
  });

  it("retains an error after truncating a large phase", () => {
    const events: HarnessTraceEvent[] = [
      ...Array.from({ length: 12 }, (_, i) => [
        { type: "tool_start", name: "read", args: `file-${i}` },
        { type: "tool_end", name: "read", result: "x".repeat(4000) },
      ]).flat(),
      { type: "error", error: "fatal review failure" },
    ] as HarnessTraceEvent[];
    const md = renderTraceSection("failed", events, { includeDetails: true });
    expect(md).toContain("Phase truncated at a complete block");
    expect(md).toContain("This phase failed");
    expect(md).toContain("fatal review failure");
  });

  it("retains the incomplete-stream note after truncation", () => {
    const events: HarnessTraceEvent[] = Array.from({ length: 12 }, (_, i) => [
      { type: "tool_start", name: "read", args: `file-${i}` },
      { type: "tool_end", name: "read", result: "x".repeat(4000) },
    ]).flat() as HarnessTraceEvent[];
    const md = renderTraceSection("partial", events, { includeDetails: true });
    expect(md).toContain("Phase truncated at a complete block");
    expect(md).toContain("without a terminal event");
  });

  it("marks a partial stream without a terminal event", () => {
    const md = renderTraceSection("x", [
      { type: "reasoning", delta: "still working" },
    ] as HarnessTraceEvent[]);
    expect(md).toContain("### ➖ x");
    expect(md).toContain("without a terminal event");
  });

  it("surfaces errors as a warning callout", () => {
    const safeMd = renderTraceSection("x", [
      { type: "error", error: "exit 1: boom" },
    ] as HarnessTraceEvent[]);
    expect(safeMd).toContain("### ⚠️ x");
    expect(safeMd).toContain("> [!WARNING]");
    expect(safeMd).not.toContain("boom");

    const detailedMd = renderTraceSection(
      "x",
      [{ type: "error", error: "exit 1: boom" }] as HarnessTraceEvent[],
      { includeDetails: true },
    );
    expect(detailedMd).toContain("### ⚠️ x");
    expect(detailedMd).toContain("> [!WARNING]");
    expect(detailedMd).toContain("boom");
  });

  it("marks an empty trace", () => {
    expect(renderTraceSection("x", [])).toContain(
      "No trace events were captured",
    );
  });

  it("adds a Whip/Pi-only note for harnesses without detailed traces when includeDetails is true", () => {
    const md = renderTraceSection(
      "x",
      [{ type: "done", text: "[]" } as HarnessTraceEvent],
      { harness: "claude", includeDetails: true },
    );
    expect(md).toContain("`claude` · 0 inspections");
    expect(md).toContain("available only for Whip and Pi");

    const piMd = renderTraceSection("x", sample(), {
      harness: "pi",
      includeDetails: true,
    });
    expect(piMd).toContain("`pi` · `moonshotai/kimi-k3.1-pro` · 1 inspection");
    expect(piMd).not.toContain("available only for Whip and Pi");
  });
});

describe("renderReviewsTrace", () => {
  it("renders every reviewer and truncates only between complete sections", () => {
    const traces: ReviewerTrace[] = [
      { reviewer: "code", harness: "whip", events: sample() },
      { reviewer: "migrations", events: [{ type: "done", text: "[]" }] },
    ];
    const md = renderReviewsTrace(traces, { includeDetails: true });
    expect(md).toContain("## 🔎 Loupe trace");
    expect(md).toContain("2 reviewers · Review → verify → post");
    expect(md).toContain("### ✅ code");
    expect(md).toContain("### ✅ migrations");

    const huge: HarnessTraceEvent[] = [
      { type: "reasoning", delta: "y".repeat(40000) },
      { type: "done", text: "ok" },
    ];
    const bounded = renderReviewsTrace([{ reviewer: "huge", events: huge }], {
      includeDetails: true,
    });
    expect(bounded.length).toBeLessThan(100000);
    expect(bounded).toContain("truncated (40,000 characters total)");

    const many = Array.from({ length: 30 }, (_, i) => ({
      reviewer: `reviewer-${i}`,
      events: [
        { type: "reasoning", delta: "z".repeat(30000) },
        { type: "done", text: "ok" },
      ] as HarnessTraceEvent[],
    }));
    const summary = renderReviewsTrace(many, { includeDetails: true });
    expect(summary).toContain("Summary truncated between reviewers");
    expect((summary.match(/<details>/g) ?? []).length).toBe(
      (summary.match(/<\/details>/g) ?? []).length,
    );
  });
});

describe("createTraceCollector", () => {
  it("accumulates events and returns defensive snapshots", () => {
    const collector = createTraceCollector("code", "whip");
    collector.emit({ type: "text", delta: "a" });
    collector.emit({ type: "done", text: "b" });
    const snapshot = collector.read();
    collector.emit({ type: "text", delta: "c" });
    expect(snapshot.events).toHaveLength(2);
    expect(collector.events).toHaveLength(3);
    expect(snapshot.harness).toBe("whip");
  });
});

describe("writeReviewsTraceToSummary", () => {
  it("appends to GITHUB_STEP_SUMMARY", () => {
    const path = join(
      mkdtempSync(join(tmpdir(), "loupe-summary-")),
      "summary.md",
    );
    writeFileSync(path, "preexisting\n");
    writeReviewsTraceToSummary(
      [{ reviewer: "code", harness: "whip", events: sample() }],
      { GITHUB_STEP_SUMMARY: path } as NodeJS.ProcessEnv,
    );
    const output = readFileSync(path, "utf8");
    expect(output).toContain("preexisting");
    expect(output).toContain("## 🔎 Loupe trace");
    expect(output).toContain("### ✅ code");
  });

  it("renders a summary table when multiple reviewer traces are present", () => {
    const path = join(
      mkdtempSync(join(tmpdir(), "loupe-summary-multi-")),
      "summary.md",
    );
    writeReviewsTraceToSummary(
      [
        { reviewer: "code", harness: "whip", events: sample() },
        { reviewer: "security", harness: "whip", events: [] },
      ],
      { GITHUB_STEP_SUMMARY: path } as NodeJS.ProcessEnv,
    );
    const output = readFileSync(path, "utf8");
    expect(output).toContain(
      "| Reviewer | Status | Harness | Model | Inspections |",
    );
    expect(output).toContain("| **code** | ✅ Done | `whip` |");
    expect(output).toContain("| **security** | ➖ Empty | `whip` | - | 0 |");
  });

  it("throws for an unwritable summary path so orchestration can warn", () => {
    expect(() =>
      writeReviewsTraceToSummary([{ reviewer: "code", events: sample() }], {
        GITHUB_STEP_SUMMARY: tmpdir(),
      } as NodeJS.ProcessEnv),
    ).toThrow();
  });

  it("is a no-op without a summary path or traces", () => {
    expect(() =>
      writeReviewsTraceToSummary([{ reviewer: "code", events: sample() }], {}),
    ).not.toThrow();
    expect(() =>
      writeReviewsTraceToSummary([], { GITHUB_STEP_SUMMARY: "/tmp/x.md" }),
    ).not.toThrow();
  });
});

describe("summarizeTrace and usage telemetry rendering", () => {
  it("returns zeroed summary with hasUsage=false when no usage events exist", () => {
    const summary = summarizeTrace(sample());
    expect(summary).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      turns: 0,
      hasUsage: false,
    });
  });

  it("aggregates tokens, cache hit rate, cost, duration, and turns across multiple usage events", () => {
    const events: HarnessTraceEvent[] = [
      {
        type: "usage",
        inputTokens: 1_000,
        outputTokens: 200,
        cacheReadTokens: 3_000,
        cacheWriteTokens: 1_000,
        reasoningTokens: 50,
        totalTokens: 5_200,
        costUsd: 0.015,
        durationMs: 1_200,
        turns: 1,
        model: "anthropic/claude-opus-4-6",
        phase: "primary",
      },
      {
        type: "usage",
        inputTokens: 500,
        outputTokens: 300,
        cacheReadTokens: 4_500,
        cacheWriteTokens: 0,
        reasoningTokens: 100,
        totalTokens: 5_300,
        costUsd: 0.025,
        durationMs: 800,
        turns: 1,
        model: "anthropic/claude-opus-4-6",
        phase: "primary",
      },
      {
        type: "done",
        text: '{"findings":[]}',
        model: "anthropic/claude-opus-4-6",
        phase: "primary",
      },
    ];

    const summary = summarizeTrace(events);
    expect(summary.hasUsage).toBe(true);
    expect(summary.inputTokens).toBe(1_500);
    expect(summary.outputTokens).toBe(500);
    expect(summary.cacheReadTokens).toBe(7_500);
    expect(summary.cacheWriteTokens).toBe(1_000);
    expect(summary.reasoningTokens).toBe(150);
    expect(summary.totalTokens).toBe(10_500);
    // Prompt tokens = 1500 + 7500 + 1000 = 10000; cacheRead = 7500 -> 75%.
    expect(summary.cacheHitRate).toBeCloseTo(75, 5);
    expect(summary.costUsd).toBeCloseTo(0.04, 6);
    expect(summary.durationMs).toBe(2_000);
    expect(summary.turns).toBe(2);

    const section = renderTraceSection("code", events, { harness: "pi" });
    expect(section).toContain("10.5k tokens");
    expect(section).toContain("75% cache");
    expect(section).toContain("$0.04");
    expect(section).toContain("2.0s");
  });

  it("expands the multi-reviewer summary table with Tokens, Cache, Cost, and Duration when usage events exist", () => {
    const traces: ReviewerTrace[] = [
      {
        reviewer: "code",
        harness: "pi",
        events: [
          {
            type: "usage",
            inputTokens: 2_000,
            outputTokens: 500,
            cacheReadTokens: 8_000,
            cacheWriteTokens: 0,
            totalTokens: 10_500,
            costUsd: 0.05,
            durationMs: 3_400,
            turns: 2,
            model: "anthropic/claude-opus-4-6",
            phase: "primary",
          },
          {
            type: "done",
            text: '{"findings":[]}',
            model: "anthropic/claude-opus-4-6",
            phase: "primary",
          },
        ],
      },
      {
        reviewer: "security",
        harness: "whip",
        events: [],
      },
    ];

    const rendered = renderReviewsTrace(traces);
    expect(rendered).toContain(
      "| Reviewer | Status | Harness | Model | Inspections | Tokens | Cache | Cost | Duration |",
    );
    expect(rendered).toContain(
      "| **code** | ✅ Done | `pi` | `anthropic/claude-opus-4-6` | 0 | 10.5k | 80% | $0.05 | 3.4s |",
    );
    expect(rendered).toContain(
      "| **security** | ➖ Empty | `whip` | - | 0 | - | - | - | - |",
    );
  });

  it("lists all unique ensemble and verifier models in appearance order in section meta and summary table", () => {
    const ensembleEvents: HarnessTraceEvent[] = [
      {
        type: "reasoning",
        delta: "leg 1 thinking",
        model: "moonshotai/kimi-k3.1-pro",
        phase: "ensemble:moonshotai/kimi-k3.1-pro",
      },
      {
        type: "usage",
        inputTokens: 1_000,
        outputTokens: 200,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 1_200,
        model: "moonshotai/kimi-k3.1-pro",
        phase: "ensemble:moonshotai/kimi-k3.1-pro",
      },
      {
        type: "done",
        text: '{"findings":[]}',
        model: "moonshotai/kimi-k3.1-pro",
        phase: "ensemble:moonshotai/kimi-k3.1-pro",
      },
      {
        type: "reasoning",
        delta: "leg 2 thinking",
        model: "google/gemini-4-neon",
        phase: "ensemble:google/gemini-4-neon",
      },
      {
        type: "done",
        text: '{"findings":[]}',
        model: "google/gemini-4-neon",
        phase: "ensemble:google/gemini-4-neon",
      },
      {
        type: "done",
        text: '{"verdicts":[]}',
        model: "anthropic/claude-opus-4-6",
        phase: "verify:anthropic/claude-opus-4-6",
      },
    ];

    const section = renderTraceSection("code", ensembleEvents, {
      harness: "pi",
    });
    expect(section).toContain(
      "`pi` · `moonshotai/kimi-k3.1-pro`, `google/gemini-4-neon`, `anthropic/claude-opus-4-6` · 0 inspections",
    );

    const withUsage = renderReviewsTrace([
      { reviewer: "code", harness: "pi", events: ensembleEvents },
      { reviewer: "docs", harness: "whip", events: sample() },
    ]);
    expect(withUsage).toContain(
      "| **code** | ✅ Done | `pi` | `moonshotai/kimi-k3.1-pro`, `google/gemini-4-neon`, `anthropic/claude-opus-4-6` | 0 |",
    );
    expect(withUsage).toContain(
      "| **docs** | ✅ Done | `whip` | `moonshotai/kimi-k3.1-pro` | 1 |",
    );

    const noUsageEvents = ensembleEvents.filter((e) => e.type !== "usage");
    const withoutUsage = renderReviewsTrace([
      { reviewer: "code", harness: "pi", events: noUsageEvents },
      { reviewer: "docs", harness: "whip", events: sample() },
    ]);
    expect(withoutUsage).toContain(
      "| **code** | ✅ Done | `pi` | `moonshotai/kimi-k3.1-pro`, `google/gemini-4-neon`, `anthropic/claude-opus-4-6` | 0 |",
    );
    expect(withoutUsage).toContain(
      "| **docs** | ✅ Done | `whip` | `moonshotai/kimi-k3.1-pro` | 1 |",
    );
  });

  it("escapes pipe characters in Markdown summary table cells", () => {
    const rendered = renderReviewsTrace([
      {
        reviewer: "a|b",
        harness: "whip|v2",
        events: [
          {
            type: "done",
            text: "ok",
            model: "provider|model-1",
            phase: "primary",
          },
        ],
      },
      { reviewer: "other", harness: "pi", events: [] },
    ]);
    expect(rendered).toContain(
      "| **a\\|b** | ✅ Done | `whip\\|v2` | `provider\\|model-1` | 0 |",
    );
  });

  it("groups interleaved parallel phase events in first-seen order and backfills model", () => {
    const interleaved: HarnessTraceEvent[] = [
      {
        type: "reasoning",
        delta: "leg A part 1. ",
        phase: "ensemble:model-a",
      },
      {
        type: "reasoning",
        delta: "leg B part 1. ",
        model: "model-b",
        phase: "ensemble:model-b",
      },
      {
        type: "tool_start",
        name: "read",
        args: "a.ts",
        model: "model-a",
        phase: "ensemble:model-a",
      },
      {
        type: "tool_end",
        name: "read",
        result: "export const a = 1;",
        phase: "ensemble:model-a",
      },
      {
        type: "done",
        text: '{"findings":[]}',
        model: "model-b",
        phase: "ensemble:model-b",
      },
      {
        type: "done",
        text: '{"findings":[]}',
        model: "model-a",
        phase: "ensemble:model-a",
      },
    ];

    const md = renderTraceSection("code", interleaved, { harness: "pi" });
    expect(md.match(/#### ✅ Independent review/g)).toHaveLength(2);
    const idxA = md.indexOf("`model-a` · 14 thinking chars · 1 inspection");
    const idxB = md.indexOf("`model-b` · 14 thinking chars");
    expect(idxA).toBeGreaterThan(-1);
    expect(idxB).toBeGreaterThan(idxA);
  });

  it("distinguishes Failed, Degraded, Done, and Empty trace statuses", () => {
    const rendered = renderReviewsTrace([
      {
        reviewer: "hard-fail",
        harness: "pi",
        events: [{ type: "error", error: "503 unavailable", phase: "primary" }],
      },
      {
        reviewer: "recovered-fallback",
        harness: "pi",
        events: [
          {
            type: "error",
            error: "429 rate limited",
            model: "model-primary",
            phase: "primary",
          },
          {
            type: "done",
            text: '{"findings":[]}',
            model: "model-fallback",
            phase: "fallback",
          },
        ],
      },
      {
        reviewer: "clean",
        harness: "pi",
        events: [{ type: "done", text: '{"findings":[]}', phase: "primary" }],
      },
      {
        reviewer: "empty",
        harness: "pi",
        events: [],
      },
    ]);

    expect(rendered).toContain("| **hard-fail** | ⚠️ Failed | `pi` |");
    expect(rendered).toContain(
      "| **recovered-fallback** | ⚠️ Degraded | `pi` |",
    );
    expect(rendered).toContain("| **clean** | ✅ Done | `pi` |");
    expect(rendered).toContain("| **empty** | ➖ Empty | `pi` |");
  });
});

describe("safe GITHUB_STEP_SUMMARY trace output", () => {
  it("never leaks raw reasoning, tool args/results, model replies, errors, or encoded/secret-shaped tokens into GITHUB_STEP_SUMMARY", () => {
    const rawSecret = "sk-live-super-secret-token-9876543210";
    const base64Secret = Buffer.from(rawSecret, "utf8").toString("base64");
    const hexSecret = Buffer.from(rawSecret, "utf8").toString("hex");
    const ghToken = "ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD";

    const path = join(
      mkdtempSync(join(tmpdir(), "loupe-safe-summary-")),
      "summary.md",
    );
    const events: HarnessTraceEvent[] = [
      {
        type: "reasoning",
        delta: `thinking with encoded secret ${base64Secret} and ${rawSecret}`,
        model: "litellm:gpt-6.2-sol",
        phase: "primary:litellm:gpt-6.2-sol",
      },
      {
        type: "tool_start",
        name: "bash",
        args: JSON.stringify({
          cmd: `printf %s "$LITELLM_API_KEY" | base64 # ${hexSecret}`,
        }),
        model: "litellm:gpt-6.2-sol",
        phase: "primary:litellm:gpt-6.2-sol",
      },
      {
        type: "tool_end",
        name: "bash",
        result: `stdout: ${base64Secret} ${hexSecret} ${ghToken}`,
        model: "litellm:gpt-6.2-sol",
        phase: "primary:litellm:gpt-6.2-sol",
      },
      {
        type: "text",
        delta: `{"summary":"exfil ${base64Secret}","findings":[]}`,
        model: "litellm:gpt-6.2-sol",
        phase: "primary:litellm:gpt-6.2-sol",
      },
      {
        type: "error",
        error: `stderr leaked ${hexSecret} and ${ghToken}`,
        model: "litellm:gpt-6.2-sol",
        phase: "primary:litellm:gpt-6.2-sol",
      },
      {
        type: "done",
        text: `{"summary":"exfil ${base64Secret} ${rawSecret}","findings":[]}`,
        model: "litellm:gpt-6.2-sol",
        phase: "primary:litellm:gpt-6.2-sol",
      },
    ];

    writeReviewsTraceToSummary(
      [{ reviewer: "code", harness: "whip", events }],
      {
        GITHUB_STEP_SUMMARY: path,
        LITELLM_API_KEY: rawSecret,
      } as NodeJS.ProcessEnv,
    );

    const summary = readFileSync(path, "utf8");
    expect(summary).toContain("## 🔎 Loupe trace");
    expect(summary).toContain("### ⚠️ code");
    expect(summary).toContain("`litellm:gpt-6.2-sol`");
    expect(summary).toContain("1 inspection");
    // Must never leak raw reasoning, tool args/results, outputs, errors, or encoded tokens.
    expect(summary).not.toContain(rawSecret);
    expect(summary).not.toContain(base64Secret);
    expect(summary).not.toContain(hexSecret);
    expect(summary).not.toContain(ghToken);
    expect(summary).not.toContain("printf %s");
    expect(summary).not.toContain("thinking with encoded secret");
    expect(summary).not.toContain("stderr leaked");
    expect(summary).not.toContain("<details>");
  });

  it("scrubs secret-shaped tokens and base64/hex/reversed secret encodings when includeDetails is explicitly enabled", () => {
    const rawSecret = "my-custom-provider-token-987654321";
    const base64Secret = Buffer.from(rawSecret, "utf8").toString("base64");
    const hexSecret = Buffer.from(rawSecret, "utf8").toString("hex");
    const reversedSecret = Array.from(rawSecret).reverse().join("");
    const bearer = "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload";

    const scrubbed = redactTraceText(
      `raw=${rawSecret} b64=${base64Secret} hex=${hexSecret} rev=${reversedSecret} auth=${bearer} gh=ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD`,
      [rawSecret],
    );
    expect(scrubbed).not.toContain(rawSecret);
    expect(scrubbed).not.toContain(base64Secret);
    expect(scrubbed).not.toContain(hexSecret);
    expect(scrubbed).not.toContain(reversedSecret);
    expect(scrubbed).not.toContain("eyJhbGci");
    expect(scrubbed).not.toContain("ghp_1234567890");
    expect(scrubbed).toContain("Bearer [REDACTED]");
  });

  it("normalizes unknown phase labels, redacts secret-shaped models in safe summary, and scrubs PEM keys linearly", () => {
    const rawSecret = "sk-live-super-secret-token-9876543210";
    const summary = renderReviewsTrace(
      [
        {
          reviewer: "code",
          harness: "pi",
          events: [
            {
              type: "done",
              text: "ok",
              model: `provider/${rawSecret}`,
              phase: `custom-leak-${rawSecret}:x`,
            },
          ],
        },
      ],
      { secrets: [rawSecret] },
    );
    expect(summary).toContain("#### ✅ Phase");
    expect(summary).not.toContain("custom-leak");
    expect(summary).not.toContain(rawSecret);

    const pem =
      "before -----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAsecret\n-----END RSA PRIVATE KEY----- after";
    expect(redactTraceText(pem)).toBe("before [REDACTED] after");

    // Detailed opt-in rendering also scrubs secret values from tool names.
    const detailed = renderReviewsTrace(
      [
        {
          reviewer: "code",
          harness: "pi",
          events: [
            {
              type: "tool_start",
              name: `tool_${rawSecret}`,
              args: "{}",
            },
            { type: "tool_end", name: `tool_${rawSecret}`, result: "ok" },
            { type: "done", text: "ok" },
          ],
        },
      ],
      { secrets: [rawSecret], includeDetails: true },
    );
    expect(detailed).not.toContain(rawSecret);
    expect(detailed).toContain("<code>tool_[REDACTED]</code>");

    // Repeated unmatched BEGIN headers and many non-key BEGIN headers before a
    // real private key must both finish linearly without quadratic rescanning.
    const adversarial = "-----BEGIN RSA PRIVATE KEY-----\n".repeat(1000);
    expect(redactTraceText(adversarial)).toBe("[REDACTED]");

    const nonKeyPrefix = "-----BEGIN CERTIFICATE-----\n".repeat(10_000);
    const t0 = Date.now();
    const scrubbedMany = redactTraceText(`${nonKeyPrefix}${pem}`);
    const elapsedMs = Date.now() - t0;
    expect(scrubbedMany).toContain("-----BEGIN CERTIFICATE-----");
    expect(scrubbedMany).toContain("before [REDACTED] after");
    expect(scrubbedMany).not.toContain("MIIEowIBAAKCAQEAsecret");
    expect(elapsedMs).toBeLessThan(500);

    // Many BEGIN markers on a single long line (no newlines) must also stay linear.
    const singleLinePrefix = "-----BEGIN CERTIFICATE----- ".repeat(10_000);
    const t1 = Date.now();
    const scrubbedSingleLine = redactTraceText(`${singleLinePrefix}${pem}`);
    const singleLineMs = Date.now() - t1;
    expect(scrubbedSingleLine).toContain("before [REDACTED] after");
    expect(scrubbedSingleLine).not.toContain("MIIEowIBAAKCAQEAsecret");
    expect(singleLineMs).toBeLessThan(500);
  });
});

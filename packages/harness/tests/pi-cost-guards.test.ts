import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  AgentMessage,
  StreamFn,
  ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  getSupportedThinkingLevels,
  type Api,
  type AssistantMessage,
  type Model,
  type SimpleStreamOptions,
  type ToolCall,
} from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_COMPACTION_KEEP_RECENT_TURNS,
  DEFAULT_COMPACTION_MAX_TOKENS,
  applyOpenRouterThinkingBudgetPayload,
  compactPiContextWithWatermark,
  estimatePiContextTokens,
  piHarness,
  resolvePiModel,
  thinkingBudgetsForCharLimit,
  thinkingLimitStepDownLevel,
  type HarnessContext,
} from "../src/index";

const tempDirs: string[] = [];

function makeTempDir(prefix = "loupe-pi-cost-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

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

function makeAssistantMessage(
  model: Model<string>,
  content: AssistantMessage["content"],
  stopReason: AssistantMessage["stopReason"],
): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: Date.now(),
  };
}

function pushDone(
  stream: ReturnType<typeof createAssistantMessageEventStream>,
  msg: AssistantMessage,
): void {
  stream.push({ type: "start", partial: msg });
  stream.push({
    type: "done",
    reason: msg.stopReason === "toolUse" ? "toolUse" : "stop",
    message: msg,
  });
}

function pushRunawayThinking(
  stream: ReturnType<typeof createAssistantMessageEventStream>,
  model: Model<string>,
): void {
  const partial = makeAssistantMessage(model, [], "stop");
  stream.push({ type: "start", partial });
  stream.push({
    type: "thinking_delta",
    contentIndex: 0,
    delta: "runaway thinking loop",
    partial,
  });
}

function makeHarnessContext(
  workdir: string,
  overrides: Partial<HarnessContext> = {},
): HarnessContext {
  return {
    systemPrompt: "You are a strict code reviewer.",
    userPrompt: "Review the changed file.",
    workdir,
    env: { ANTHROPIC_API_KEY: "sk-ant-test-key-1234567890" },
    model: "anthropic/claude-opus-4-6",
    logger: makeLogger(),
    ...overrides,
  };
}

function textOfToolResult(message: AgentMessage | undefined): string {
  if (!message || message.role !== "toolResult") return "";
  return message.content
    .map((b) => (b.type === "text" ? b.text : ""))
    .join("\n");
}

/** Small deterministic 32-bit LCG using Math.imul so property failures reproduce. */
function seededRandom(seed: number): (n: number) => number {
  let state = seed >>> 0;
  return (n: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state >>> 16) % n;
  };
}

const sampleModel = resolvePiModel("anthropic/claude-opus-4-6", {
  env: { ANTHROPIC_API_KEY: "sk-test-cost-guards" },
}).model;

function transcript(
  turns: number,
  charsPerResult: number,
  call: (i: number) => { name: string; arguments: ToolCall["arguments"] } = (
    i,
  ) => ({
    name: "read_file",
    arguments: { path: `src/file-${i}.ts`, startLine: 1, endLine: 400 },
  }),
): AgentMessage[] {
  const msgs: AgentMessage[] = [
    { role: "user", content: "INITIAL_PROMPT_WITH_DIFF", timestamp: 1 },
  ];
  for (let i = 1; i <= turns; i++) {
    const { name, arguments: args } = call(i);
    msgs.push(
      makeAssistantMessage(
        sampleModel,
        [
          { type: "text", text: `finding notes for turn ${i}` },
          { type: "toolCall", id: `call-${i}`, name, arguments: args },
        ],
        "toolUse",
      ),
      {
        role: "toolResult",
        toolCallId: `call-${i}`,
        toolName: name,
        content: [
          {
            type: "text",
            text: `BODY_${i}: ${"x".repeat(charsPerResult)}\nEND_${i}`,
          },
        ],
        isError: false,
        timestamp: 10 + i,
      },
    );
  }
  return msgs;
}

describe("pi compaction defaults", () => {
  it("defaults to a 64k-token ceiling and keeps the last 2 turns verbatim", () => {
    expect(DEFAULT_COMPACTION_MAX_TOKENS).toBe(64_000);
    expect(DEFAULT_COMPACTION_KEEP_RECENT_TURNS).toBe(2);
  });

  it("does not compact below 64k tokens and compacts just above it on a 1M window", () => {
    const below = transcript(6, 35_000);
    expect(estimatePiContextTokens(below)).toBeLessThan(64_000);
    const untouched = compactPiContextWithWatermark(below, {
      contextWindow: 1_000_000,
      maxTokensThreshold: DEFAULT_COMPACTION_MAX_TOKENS,
    });
    expect(untouched.compactedUpToIndex).toBe(0);
    expect(untouched.messages).toEqual(below);

    const above = transcript(6, 40_000);
    expect(estimatePiContextTokens(above)).toBeGreaterThan(64_000);
    // 65% of a 1M window is 650k: only the 64k ceiling can trigger here.
    const compacted = compactPiContextWithWatermark(above, {
      contextWindow: 1_000_000,
      maxTokensThreshold: DEFAULT_COMPACTION_MAX_TOKENS,
    });
    // Assistant turns sit at odd indices 1..11; the last 2 start at index 9.
    expect(compacted.compactedUpToIndex).toBe(9);
    expect(estimatePiContextTokens(compacted.messages)).toBeLessThan(64_000);
    for (const idx of [2, 4, 6, 8]) {
      const text = textOfToolResult(compacted.messages[idx]);
      const turn = idx / 2;
      expect(text).toContain(
        `[compacted tool_result read_file (src/file-${turn}.ts:1-400):`,
      );
      expect(text).toContain("Re-run the tool on this target for full output.");
      expect(text).not.toContain(`END_${turn}`);
    }
    // Initial prompt, every assistant message (findings notes), and the last
    // 2 turns stay byte-identical.
    expect(compacted.messages[0]).toEqual(above[0]);
    for (let i = 1; i < above.length; i += 2) {
      expect(compacted.messages[i]).toEqual(above[i]);
    }
    expect(compacted.messages.slice(9)).toEqual(above.slice(9));
  });

  it("keeps every read_files path and line range in the folded summary", () => {
    const msgs = transcript(3, 2_000, (i) => ({
      name: "read_files",
      arguments: {
        files: [
          { path: `src/a-${i}.ts`, startLine: 10, endLine: 60 },
          { path: `src/b-${i}.ts` },
          { path: `src/c-${i}.ts`, startLine: 5 },
          { path: `src/d-${i}.ts`, endLine: 15 },
        ] as ToolCall["arguments"][],
      },
    }));
    const compacted = compactPiContextWithWatermark(msgs, {
      contextWindow: 1_000_000,
      maxTokensThreshold: 100,
      keepRecentTurns: 1,
    });
    const folded = textOfToolResult(compacted.messages[2]);
    expect(folded).toContain(
      "[compacted tool_result read_files (src/a-1.ts:10-60, src/b-1.ts, src/c-1.ts:5+, src/d-1.ts:1-15):",
    );
  });

  it("never replaces a tool result with a larger summary", () => {
    const longPath = `${"nested/".repeat(30)}file.ts`;
    const msgs = transcript(3, 250, () => ({
      name: "read_file",
      arguments: { path: longPath, startLine: 1, endLine: 2 },
    }));
    const compacted = compactPiContextWithWatermark(msgs, {
      contextWindow: 1_000_000,
      maxTokensThreshold: 10,
      keepRecentTurns: 1,
    });
    expect(compacted.messages[2]).toEqual(msgs[2]);
  });

  it("keeps compacted prefix byte-identical when a later turn reuses an earlier toolCall.id", () => {
    const msgs: AgentMessage[] = [
      { role: "user", content: "INITIAL_PROMPT", timestamp: 1 },
      makeAssistantMessage(
        sampleModel,
        [
          {
            type: "toolCall",
            id: "reused-id",
            name: "read_files",
            arguments: {
              files: [{ path: "src/a.ts", startLine: 1, endLine: 40 }],
            } as ToolCall["arguments"],
          },
        ],
        "toolUse",
      ),
      {
        role: "toolResult",
        toolCallId: "reused-id",
        toolName: "read_files",
        content: [{ type: "text", text: `A_CONTENT: ${"a".repeat(2_000)}` }],
        isError: false,
        timestamp: 2,
      },
      makeAssistantMessage(
        sampleModel,
        [
          {
            type: "toolCall",
            id: "other-id",
            name: "read_file",
            arguments: { path: "src/b.ts" },
          },
        ],
        "toolUse",
      ),
      {
        role: "toolResult",
        toolCallId: "other-id",
        toolName: "read_file",
        content: [{ type: "text", text: `B_CONTENT: ${"b".repeat(2_000)}` }],
        isError: false,
        timestamp: 3,
      },
    ];

    const first = compactPiContextWithWatermark(msgs, {
      contextWindow: 1_000_000,
      maxTokensThreshold: 500,
      keepRecentTurns: 1,
    });
    expect(first.compactedUpToIndex).toBe(3);
    expect(textOfToolResult(first.messages[2])).toContain("src/a.ts:1-40");

    // Append a later turn that reuses toolCall.id="reused-id" for a different file.
    const extended: AgentMessage[] = [
      ...msgs,
      makeAssistantMessage(
        sampleModel,
        [
          {
            type: "toolCall",
            id: "reused-id",
            name: "read_files",
            arguments: {
              files: [{ path: "src/d.ts", startLine: 5, endLine: 20 }],
            } as ToolCall["arguments"],
          },
        ],
        "toolUse",
      ),
      {
        role: "toolResult",
        toolCallId: "reused-id",
        toolName: "read_files",
        content: [{ type: "text", text: "short" }],
        isError: false,
        timestamp: 4,
      },
    ];

    const second = compactPiContextWithWatermark(extended, {
      contextWindow: 1_000_000,
      maxTokensThreshold: 10_000,
      keepRecentTurns: 1,
      minCompactedUpToIndex: first.compactedUpToIndex,
    });
    expect(second.compactedUpToIndex).toBe(first.compactedUpToIndex);
    // Earlier compacted prefix must stay byte-identical and still reference src/a.ts.
    expect(second.messages.slice(0, first.compactedUpToIndex)).toEqual(
      first.messages.slice(0, first.compactedUpToIndex),
    );
    expect(textOfToolResult(second.messages[2])).toContain("src/a.ts:1-40");
    expect(textOfToolResult(second.messages[2])).not.toContain("src/d.ts");
  });

  it("holds compaction invariants on random transcripts (seeded property)", () => {
    const rand = seededRandom(0xc0ffee);
    for (let trial = 0; trial < 300; trial++) {
      const turns = rand(12);
      const msgs = transcript(turns, rand(6_000));
      // Mix in some tiny results that must never fold.
      for (let i = 2; i < msgs.length; i += 2) {
        if (rand(4) === 0) {
          const m = msgs[i];
          if (m?.role === "toolResult") {
            msgs[i] = { ...m, content: [{ type: "text", text: "ok" }] };
          }
        }
      }
      const keepRecentTurns = rand(5);
      const maxTokensThreshold = 1 + rand(8_000);
      const minCompactedUpToIndex = rand(3) === 0 ? rand(msgs.length + 1) : 0;
      const opts = {
        contextWindow: 1_000_000,
        maxTokensThreshold,
        keepRecentTurns,
        minCompactedUpToIndex,
      };
      const out = compactPiContextWithWatermark(msgs, opts);

      expect(out.messages).toHaveLength(msgs.length);
      expect(out.compactedUpToIndex).toBeGreaterThanOrEqual(
        Math.min(minCompactedUpToIndex, msgs.length),
      );
      const assistantIdx = msgs
        .map((m, i) => (m.role === "assistant" ? i : -1))
        .filter((i) => i >= 0);
      const protectedFrom =
        keepRecentTurns === 0
          ? msgs.length
          : (assistantIdx[assistantIdx.length - keepRecentTurns] ?? 0);
      for (let i = 0; i < msgs.length; i++) {
        const before = msgs[i];
        const after = out.messages[i];
        if (before?.role !== "toolResult") {
          expect(after).toEqual(before);
          continue;
        }
        expect(textOfToolResult(after).length).toBeLessThanOrEqual(
          textOfToolResult(before).length,
        );
        if (i >= Math.max(protectedFrom, minCompactedUpToIndex)) {
          expect(after).toEqual(before);
        }
      }
      if (
        minCompactedUpToIndex === 0 &&
        estimatePiContextTokens(msgs) <= maxTokensThreshold
      ) {
        expect(out.messages).toEqual(msgs);
      }
      // Re-running with the returned watermark is stable (cache-safe prefix).
      const again = compactPiContextWithWatermark(msgs, {
        ...opts,
        minCompactedUpToIndex: out.compactedUpToIndex,
      });
      expect(again.messages.slice(0, out.compactedUpToIndex)).toEqual(
        out.messages.slice(0, out.compactedUpToIndex),
      );
    }
  });

  it("compacts at the 64k default inside the live harness without any compaction options", async () => {
    const workdir = makeTempDir();
    // 400 lines x ~110 chars stays under the 48 KiB read cap: ~12.7k tokens per read.
    const line = "r".repeat(104);
    const body = Array.from({ length: 400 }, (_, i) => `${line}${i}`).join(
      "\n",
    );
    for (let i = 1; i <= 6; i++)
      writeFileSync(join(workdir, `big${i}.ts`), body);

    const snapshots: AgentMessage[][] = [];
    let turn = 0;
    const streamFn: StreamFn = (model, context) => {
      turn += 1;
      snapshots.push(structuredClone(context.messages as AgentMessage[]));
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        if (turn <= 6) {
          pushDone(
            stream,
            makeAssistantMessage(
              model,
              [
                {
                  type: "toolCall",
                  id: `call-${turn}`,
                  name: "read_file",
                  arguments: { path: `big${turn}.ts` },
                },
              ],
              "toolUse",
            ),
          );
          return;
        }
        pushDone(
          stream,
          makeAssistantMessage(model, [{ type: "text", text: "done" }], "stop"),
        );
      });
      return stream;
    };

    const result = await piHarness({ streamFn }).review(
      makeHarnessContext(workdir, { agentic: true, maxTurns: 10 }),
    );
    expect(result).toBe("done");
    expect(turn).toBe(7);

    const results = (snapshot: AgentMessage[] | undefined) =>
      (snapshot ?? []).filter((m) => m.role === "toolResult");
    // Turn 4 sees 3 reads (~38k tokens): nothing folded yet.
    expect(
      results(snapshots[3]).every(
        (m) => !textOfToolResult(m).startsWith("[compacted tool_result "),
      ),
    ).toBe(true);
    // Without compaction turn 7 would carry 6 reads (~76k tokens). Every
    // request stays under the 64k ceiling; the oldest reads fold while the
    // last 2 turns stay verbatim.
    for (const snapshot of snapshots) {
      expect(estimatePiContextTokens(snapshot)).toBeLessThan(64_000);
    }
    const final = results(snapshots[6]);
    expect(final).toHaveLength(6);
    expect(textOfToolResult(final[0])).toMatch(
      /^\[compacted tool_result read_file \(big1\.ts\)/,
    );
    for (const m of final.slice(4)) {
      expect(textOfToolResult(m)).toContain(`${line}399`);
    }
  });
});

describe("pi thinking-limit recovery stays on the same model", () => {
  const models: Model<Api>[] = [
    "anthropic/claude-opus-4-6",
    "openai/gpt-5.4",
    "google/gemini-2.5-pro",
  ].map(
    (spec) =>
      resolvePiModel(spec, {
        env: {
          ANTHROPIC_API_KEY: "sk-ant-test-key-1234567890",
          OPENAI_API_KEY: "sk-oai-test-key-1234567890",
          GEMINI_API_KEY: "gemini-test-key-1234567890",
        },
      }).model,
  );
  const order: readonly ThinkingLevel[] = [
    "off",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ];

  it("steps strictly down through supported levels and terminates", () => {
    const nonReasoning = { ...models[0]!, reasoning: false } as Model<Api>;
    for (const model of [...models, nonReasoning]) {
      const supported = getSupportedThinkingLevels(model);
      for (const start of order) {
        let current: ThinkingLevel = start;
        let steps = 0;
        while (true) {
          const next = thinkingLimitStepDownLevel(model, current);
          if (next === undefined) break;
          expect(supported).toContain(next);
          expect(order.indexOf(next)).toBeLessThan(order.indexOf(current));
          current = next;
          steps += 1;
          expect(steps).toBeLessThanOrEqual(order.length);
        }
      }
      expect(thinkingLimitStepDownLevel(model, "off")).toBeUndefined();
    }
    expect(thinkingLimitStepDownLevel(models[0]!, "high")).toBe("low");
    expect(thinkingLimitStepDownLevel(models[0]!, "low")).toBe("off");
    // Gemini 2.5 Pro is thinking-only: floor is "minimal" (128 tokens), never "off" (0).
    const gemini25Pro = models[2]!;
    expect(thinkingLimitStepDownLevel(gemini25Pro, "high")).toBe("low");
    expect(thinkingLimitStepDownLevel(gemini25Pro, "low")).toBe("minimal");
    expect(thinkingLimitStepDownLevel(gemini25Pro, "minimal")).toBeUndefined();

    // Tight char guard (512 chars -> 128 tokens) caps high/low/minimal identically
    // on Gemini 2.5 Pro, so step-down skips duplicate budgets and stops immediately.
    const tightGeminiBudgets = thinkingBudgetsForCharLimit(512, gemini25Pro);
    expect(
      thinkingLimitStepDownLevel(gemini25Pro, "high", tightGeminiBudgets),
    ).toBeUndefined();
    // Default 60k char guard leaves distinct budgets (15000 -> 2048 -> 128).
    const defaultGeminiBudgets = thinkingBudgetsForCharLimit(
      60_000,
      gemini25Pro,
    );
    expect(
      thinkingLimitStepDownLevel(gemini25Pro, "high", defaultGeminiBudgets),
    ).toBe("low");
    expect(
      thinkingLimitStepDownLevel(gemini25Pro, "low", defaultGeminiBudgets),
    ).toBe("minimal");

    // Non-adaptive budget-based Anthropic model skips identical 1024-token
    // low/minimal levels and jumps straight to "off" under a tight char guard.
    const budgetClaude = resolvePiModel("anthropic/claude-sonnet-4-5", {
      env: { ANTHROPIC_API_KEY: "sk-ant-test-key-1234567890" },
    }).model;
    const tightClaudeBudgets = thinkingBudgetsForCharLimit(512, budgetClaude);
    expect(
      thinkingLimitStepDownLevel(budgetClaude, "high", tightClaudeBudgets),
    ).toBe("off");
  });

  it("derives per-model provider-native thinking budgets without cutting generous guards", () => {
    const claudeModel = models[0]!;
    const gemini25Pro = models[2]!;
    expect(thinkingBudgetsForCharLimit(60_000, claudeModel)).toEqual({
      high: 15_000,
    });
    expect(thinkingBudgetsForCharLimit(60_000, gemini25Pro)).toEqual({
      high: 15_000,
    });
    // 200k chars -> 50k tokens > both Claude (16,384) and Gemini 2.5 Pro (32,768).
    expect(thinkingBudgetsForCharLimit(200_000, claudeModel)).toBeUndefined();
    expect(thinkingBudgetsForCharLimit(200_000, gemini25Pro)).toBeUndefined();
    // 80k chars -> 20k tokens: caps Gemini 2.5 Pro (32,768) but leaves Claude (16,384) native.
    expect(thinkingBudgetsForCharLimit(80_000, claudeModel)).toBeUndefined();
    expect(thinkingBudgetsForCharLimit(80_000, gemini25Pro)).toEqual({
      high: 20_000,
    });
    expect(thinkingBudgetsForCharLimit(20_000, claudeModel)).toEqual({
      high: 5_000,
      medium: 5_000,
    });
    expect(thinkingBudgetsForCharLimit(10, claudeModel)).toEqual({
      high: 1_024,
      medium: 1_024,
      low: 1_024,
    });
    expect(thinkingBudgetsForCharLimit(10, gemini25Pro)).toEqual({
      high: 128,
      medium: 128,
      low: 128,
    });
    expect(thinkingBudgetsForCharLimit(0)).toBeUndefined();
    expect(thinkingBudgetsForCharLimit(-1)).toBeUndefined();
    expect(thinkingBudgetsForCharLimit(Number.NaN)).toBeUndefined();
  });

  it("serializes valid non-zero thinkingBudget on Gemini 2.5 Pro recovery and preserves native 32768 on generous guard", async () => {
    const gemini25Pro = models[2]!;
    const catalog = builtinModels();
    const capturePayload = async (
      reasoning: Exclude<ThinkingLevel, "off">,
      maxTurnThinkingChars: number,
    ): Promise<Record<string, unknown>> => {
      let captured: Record<string, unknown> | undefined;
      const budgets = thinkingBudgetsForCharLimit(
        maxTurnThinkingChars,
        gemini25Pro,
      );
      const stream = catalog.streamSimple(
        gemini25Pro,
        {
          messages: [{ role: "user", content: "ping", timestamp: 1 }],
        },
        {
          apiKey: "gemini-test-key-1234567890",
          reasoning,
          ...(budgets ? { thinkingBudgets: budgets } : {}),
          onPayload: (payload) => {
            captured = payload as Record<string, unknown>;
            throw new Error("stop-before-network");
          },
        },
      );
      await stream.result().catch(() => undefined);
      if (!captured) throw new Error("expected payload capture");
      return captured;
    };

    // Floor step-down for Gemini 2.5 Pro is "minimal" -> thinkingBudget=128 (never 0).
    const floorLevel = thinkingLimitStepDownLevel(gemini25Pro, "low");
    expect(floorLevel).toBe("minimal");
    const floorPayload = await capturePayload(
      floorLevel as Exclude<ThinkingLevel, "off">,
      60_000,
    );
    expect(
      (
        floorPayload["config"] as {
          thinkingConfig?: { thinkingBudget?: number };
        }
      )?.thinkingConfig?.thinkingBudget,
    ).toBe(128);

    // Default 60k char guard caps Gemini 2.5 Pro high from 32,768 -> 15,000.
    const defaultHighPayload = await capturePayload("high", 60_000);
    expect(
      (
        defaultHighPayload["config"] as {
          thinkingConfig?: { thinkingBudget?: number };
        }
      )?.thinkingConfig?.thinkingBudget,
    ).toBe(15_000);

    // Generous 200k char guard preserves Gemini 2.5 Pro's native 32,768 high budget.
    const generousHighPayload = await capturePayload("high", 200_000);
    expect(
      (
        generousHighPayload["config"] as {
          thinkingConfig?: { thinkingBudget?: number };
        }
      )?.thinkingConfig?.thinkingBudget,
    ).toBe(32_768);
  });

  it("forwards thinking budgets only when reasoning is on and the guard is enabled", async () => {
    const workdir = makeTempDir();
    const seen: SimpleStreamOptions["thinkingBudgets"][] = [];
    const streamFn: StreamFn = (model, _context, options) => {
      seen.push(options?.thinkingBudgets);
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() =>
        pushDone(
          stream,
          makeAssistantMessage(model, [{ type: "text", text: "ok" }], "stop"),
        ),
      );
      return stream;
    };
    const run = (reasoning: HarnessContext["reasoning"], chars?: number) =>
      piHarness({
        streamFn,
        ...(chars !== undefined ? { maxTurnThinkingChars: chars } : {}),
      }).review(makeHarnessContext(workdir, { agentic: false, reasoning }));

    await run("high");
    await run(undefined);
    await run("high", 0);
    expect(seen).toEqual([{ high: 15_000 }, undefined, undefined]);
  });

  it("returns wrap-up JSON produced after a same-model step-down on the final turn, never touching fallbacks", async () => {
    const workdir = makeTempDir();
    writeFileSync(join(workdir, "app.ts"), "export const v = 1;\n");
    const logger = makeLogger();
    const calls: { model: string; reasoning: string | undefined }[] = [];
    let call = 0;
    const streamFn: StreamFn = (model, _context, options) => {
      call += 1;
      const current = call;
      calls.push({
        model: `${model.provider}/${model.id}`,
        reasoning: options?.reasoning,
      });
      const stream = createAssistantMessageEventStream();
      options?.signal?.addEventListener("abort", () => stream.end(), {
        once: true,
      });
      queueMicrotask(() => {
        if (current === 1) {
          pushDone(
            stream,
            makeAssistantMessage(
              model,
              [
                {
                  type: "toolCall",
                  id: "tc-1",
                  name: "read_file",
                  arguments: { path: "app.ts" },
                },
              ],
              "toolUse",
            ),
          );
          return;
        }
        if (options?.reasoning) {
          pushRunawayThinking(stream, model);
          return;
        }
        pushDone(
          stream,
          makeAssistantMessage(
            model,
            [{ type: "text", text: '{"findings":[]}' }],
            "stop",
          ),
        );
      });
      return stream;
    };

    const out = await piHarness({
      streamFn,
      maxTurnThinkingChars: 8,
      maxTurnThinkingMs: 60_000,
      fallbackModels: ["openai/gpt-5.4"],
    }).review(
      makeHarnessContext(workdir, {
        agentic: true,
        maxTurns: 2,
        expectJson: true,
        reasoning: "low",
        logger,
        env: {
          ANTHROPIC_API_KEY: "sk-ant-test-key-1234567890",
          OPENAI_API_KEY: "sk-oai-test-key-1234567890",
        },
      }),
    );

    expect(out).toBe('{"findings":[]}');
    expect(calls).toEqual([
      { model: "anthropic/claude-opus-4-6", reasoning: "low" },
      { model: "anthropic/claude-opus-4-6", reasoning: "low" },
      { model: "anthropic/claude-opus-4-6", reasoning: undefined },
    ]);
    expect(logger.warn).not.toHaveBeenCalledWith(
      "switching pi harness to fallback model",
      expect.anything(),
    );
  });

  it("bounds dynamic-default Google models across all levels so pi-ai never emits unbounded thinkingBudget=-1", async () => {
    const dynamicBudgetGoogle = resolvePiModel(
      "google/deep-research-preview-04-2026",
      {
        env: { GEMINI_API_KEY: "gemini-test-key-1234567890" },
      },
    ).model;
    const budgets = thinkingBudgetsForCharLimit(60_000, dynamicBudgetGoogle);
    expect(budgets).toEqual({
      minimal: 128,
      low: 2_048,
      medium: 8_192,
      high: 15_000,
    });
    // Generous guard (>= 32,768 tokens) preserves native dynamic thinking (-1) instead of capping lower levels.
    expect(
      thinkingBudgetsForCharLimit(200_000, dynamicBudgetGoogle),
    ).toBeUndefined();

    // Models declaring compat.thinkingConfig="level" (such as gemini-pro-latest in pi-ai 1.11+)
    // serialize discrete thinkingLevel rather than token budgets, so tight guards step levels instead.
    const geminiProLatest = resolvePiModel("google/gemini-pro-latest", {
      env: { GEMINI_API_KEY: "gemini-test-key-1234567890" },
    }).model;
    const tightGeminiProBudgets = thinkingBudgetsForCharLimit(
      4_096,
      geminiProLatest,
    );
    expect(
      thinkingLimitStepDownLevel(
        geminiProLatest,
        "high",
        tightGeminiProBudgets,
      ),
    ).toBe("low");

    // Bedrock adaptive Claude models are effort-based, not token-budget models: tight guard must still step high -> low.
    const bedrockAdaptive = {
      id: "us.anthropic.claude-opus-4-6-v1:0",
      name: "Claude Opus 4.6",
      api: "bedrock-converse-stream" as const,
      provider: "amazon-bedrock",
      baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
      reasoning: true,
      input: ["text"] as const,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200_000,
      maxTokens: 64_000,
    } as unknown as Model<Api>;
    const tightBedrockBudgets = thinkingBudgetsForCharLimit(
      4_096,
      bedrockAdaptive,
    );
    expect(
      thinkingLimitStepDownLevel(bedrockAdaptive, "high", tightBedrockBudgets),
    ).toBe("low");

    // Verify pi-ai serializes positive thinkingBudget instead of -1 on dynamic-default budget models.
    const catalog = builtinModels();
    let captured: Record<string, unknown> | undefined;
    const stream = catalog.streamSimple(
      dynamicBudgetGoogle,
      {
        messages: [{ role: "user", content: "ping", timestamp: 1 }],
      },
      {
        apiKey: "gemini-test-key-1234567890",
        reasoning: "high",
        ...(budgets ? { thinkingBudgets: budgets } : {}),
        onPayload: (payload) => {
          captured = payload as Record<string, unknown>;
          throw new Error("stop-before-network");
        },
      },
    );
    await stream.result().catch(() => undefined);
    expect(
      (
        captured?.["config"] as {
          thinkingConfig?: { thinkingBudget?: number };
        }
      )?.thinkingConfig?.thinkingBudget,
    ).toBe(15_000);

    // And verify gemini-pro-latest serializes discrete thinkingLevel (not thinkingBudget).
    let capturedLevel: Record<string, unknown> | undefined;
    const levelStream = catalog.streamSimple(
      geminiProLatest,
      {
        messages: [{ role: "user", content: "ping", timestamp: 1 }],
      },
      {
        apiKey: "gemini-test-key-1234567890",
        reasoning: "high",
        onPayload: (payload) => {
          capturedLevel = payload as Record<string, unknown>;
          throw new Error("stop-before-network");
        },
      },
    );
    await levelStream.result().catch(() => undefined);
    expect(
      (
        capturedLevel?.["config"] as {
          thinkingConfig?: { thinkingLevel?: string; thinkingBudget?: number };
        }
      )?.thinkingConfig,
    ).toMatchObject({ thinkingLevel: "HIGH" });
  });

  it("aligns OpenRouter Gemini 2.5 reasoning.max_tokens with OpenRouter effort ratios without mutating generous guards or Gemini 3+ models", async () => {
    const orGemini25 = resolvePiModel("openrouter/google/gemini-2.5-pro", {
      env: { OPENROUTER_API_KEY: "sk-or-test-key-1234567890" },
    }).model;
    // OpenRouter Gemini 2.5 Pro has maxTokens=32,768: effort medium=16,384 (>15k) and high=26,214 (>15k).
    const budgets = thinkingBudgetsForCharLimit(60_000, orGemini25);
    expect(budgets).toEqual({ high: 15_000, medium: 15_000 });

    const rewrittenHigh = applyOpenRouterThinkingBudgetPayload(
      {
        model: orGemini25.id,
        max_tokens: 65_536,
        reasoning: { effort: "high" },
      },
      orGemini25,
      "high",
      budgets,
    ) as { reasoning?: { effort?: string; max_tokens?: number } };
    expect(rewrittenHigh.reasoning).toEqual({ max_tokens: 15_000 });

    // Medium effort on OpenRouter (50% of max_tokens) also gets capped to 15,000.
    const rewrittenMedium = applyOpenRouterThinkingBudgetPayload(
      {
        model: orGemini25.id,
        max_tokens: 65_536,
        reasoning: { effort: "medium" },
      },
      orGemini25,
      "medium",
      budgets,
    ) as { reasoning?: { effort?: string; max_tokens?: number } };
    expect(rewrittenMedium.reasoning).toEqual({ max_tokens: 15_000 });

    // Low effort on flash-lite (maxTokens=65,535 -> 20% = 13,107): untouched at 60k guard, capped at 40k guard (10,000).
    const orGemini25FlashLite = resolvePiModel(
      "openrouter/google/gemini-2.5-flash-lite",
      { env: { OPENROUTER_API_KEY: "sk-or-test-key-1234567890" } },
    ).model;
    const flashLite60k = thinkingBudgetsForCharLimit(
      60_000,
      orGemini25FlashLite,
    );
    expect(flashLite60k).toEqual({ high: 15_000, medium: 15_000 });
    expect(
      applyOpenRouterThinkingBudgetPayload(
        {
          model: orGemini25FlashLite.id,
          max_tokens: 65_535,
          reasoning: { effort: "low" },
        },
        orGemini25FlashLite,
        "low",
        flashLite60k,
      ),
    ).toBeUndefined();

    const flashLite40k = thinkingBudgetsForCharLimit(
      40_000,
      orGemini25FlashLite,
    );
    expect(flashLite40k).toEqual({
      high: 10_000,
      medium: 10_000,
      low: 10_000,
    });
    const rewrittenLow = applyOpenRouterThinkingBudgetPayload(
      {
        model: orGemini25FlashLite.id,
        max_tokens: 65_535,
        reasoning: { effort: "low" },
      },
      orGemini25FlashLite,
      "low",
      flashLite40k,
    ) as { reasoning?: { effort?: string; max_tokens?: number } };
    expect(rewrittenLow.reasoning).toEqual({ max_tokens: 10_000 });

    // Tight 20k guard (5,000 tokens) also caps minimal effort (10% of 65,535 = 6,553 > 5,000).
    const flashLite20k = thinkingBudgetsForCharLimit(
      20_000,
      orGemini25FlashLite,
    );
    expect(flashLite20k).toEqual({
      high: 5_000,
      medium: 5_000,
      low: 5_000,
      minimal: 5_000,
    });
    const rewrittenMinimal = applyOpenRouterThinkingBudgetPayload(
      {
        model: orGemini25FlashLite.id,
        max_tokens: 65_535,
        reasoning: { effort: "minimal" },
      },
      orGemini25FlashLite,
      "minimal",
      flashLite20k,
    ) as { reasoning?: { effort?: string; max_tokens?: number } };
    expect(rewrittenMinimal.reasoning).toEqual({ max_tokens: 5_000 });

    // Small max_tokens (8,192 -> high effort = 6,553): untouched when 6,553 <= 15,000,
    // capped when budget is 6,000, and clamped to answer headroom when max_tokens is 2,048.
    expect(
      applyOpenRouterThinkingBudgetPayload(
        {
          model: orGemini25.id,
          max_tokens: 8_192,
          reasoning: { effort: "high" },
        },
        orGemini25,
        "high",
        budgets,
      ),
    ).toBeUndefined();

    const cappedSmallMax = applyOpenRouterThinkingBudgetPayload(
      {
        model: orGemini25.id,
        max_tokens: 8_192,
        reasoning: { effort: "high" },
      },
      orGemini25,
      "high",
      { high: 6_000 },
    ) as { reasoning?: { max_tokens?: number } };
    expect(cappedSmallMax.reasoning).toEqual({ max_tokens: 6_000 });

    const clampedHeadroom = applyOpenRouterThinkingBudgetPayload(
      {
        model: orGemini25.id,
        max_tokens: 2_048,
        reasoning: { effort: "high" },
      },
      orGemini25,
      "high",
      { high: 1_500 },
    ) as { reasoning?: { max_tokens?: number } };
    expect(clampedHeadroom.reasoning).toEqual({ max_tokens: 1_024 });

    // Skips rewriting when answer reserve cannot fit model's minimal budget (512 for flash-lite).
    expect(
      applyOpenRouterThinkingBudgetPayload(
        {
          model: orGemini25FlashLite.id,
          max_tokens: 1_200,
          reasoning: { effort: "high" },
        },
        orGemini25FlashLite,
        "high",
        { high: 600 },
      ),
    ).toBeUndefined();

    // Generous guard (undefined budgets) leaves effort untouched.
    expect(thinkingBudgetsForCharLimit(200_000, orGemini25)).toBeUndefined();
    const untouchedGenerous = applyOpenRouterThinkingBudgetPayload(
      {
        model: orGemini25.id,
        max_tokens: 65_536,
        reasoning: { effort: "high" },
      },
      orGemini25,
      "high",
      undefined,
    );
    expect(untouchedGenerous).toBeUndefined();

    // Non-2.5 OpenRouter Gemini (3.x thinkingLevel model) is untouched.
    const orGemini3 = resolvePiModel("openrouter/google/gemini-3-pro-preview", {
      env: { OPENROUTER_API_KEY: "sk-or-test-key-1234567890" },
    }).model;
    expect(
      applyOpenRouterThinkingBudgetPayload(
        {
          model: orGemini3.id,
          max_tokens: 65_536,
          reasoning: { effort: "high" },
        },
        orGemini3,
        "high",
        { high: 15_000 },
      ),
    ).toBeUndefined();

    // End-to-end: piHarness passes onPayload that rewrites OpenRouter Gemini 2.5 reasoning.
    const workdir = makeTempDir("loupe-or-gemini25-");
    let transformedPayload: unknown;
    const streamFn: StreamFn = (model, _context, options) => {
      transformedPayload = options?.onPayload?.(
        { model: model.id, reasoning: { effort: "medium" } },
        model,
      );
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() =>
        pushDone(
          stream,
          makeAssistantMessage(model, [{ type: "text", text: "ok" }], "stop"),
        ),
      );
      return stream;
    };
    await piHarness({ streamFn, maxTurnThinkingChars: 60_000 }).review(
      makeHarnessContext(workdir, {
        model: "openrouter/google/gemini-2.5-pro",
        agentic: false,
        reasoning: "medium",
        env: { OPENROUTER_API_KEY: "sk-or-test-key-1234567890" },
      }),
    );
    expect(await transformedPayload).toEqual({
      model: orGemini25.id,
      reasoning: { max_tokens: 15_000 },
    });
  });
});

describe("pi compaction accounting, actual-usage estimation, and break-even hysteresis", () => {
  it("keeps watermark, sessionCompactions, and read cache untouched on a no-op compaction (foldedCount === 0)", async () => {
    // 1. Unit check: tiny tool results never fold -> foldedCount === 0, watermark unchanged.
    const tiny = transcript(4, 20);
    const noop = compactPiContextWithWatermark(tiny, {
      contextWindow: 1_000_000,
      maxTokensThreshold: 10,
      keepRecentTurns: 2,
    });
    expect(noop.foldedCount).toBe(0);
    expect(noop.foldedToolCallIds).toEqual([]);
    expect(noop.estimatedSavedTokens).toBe(0);
    expect(noop.compactedUpToIndex).toBe(0);
    expect(noop.messages).toEqual(tiny);

    // 2. Live harness check: tiny reads that cannot fold never increment
    // sessionCompactions and never invalidate cached reads.
    const workdir = makeTempDir("loupe-pi-noop-compact-");
    writeFileSync(join(workdir, "small.ts"), "export const x = 1;\n");
    writeFileSync(join(workdir, "small2.ts"), "export const y = 2;\n");
    const logger = makeLogger();
    let turn = 0;
    let rereadText = "";
    const streamFn: StreamFn = (model, context) => {
      turn += 1;
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        if (turn === 1) {
          pushDone(
            stream,
            makeAssistantMessage(
              model,
              [
                {
                  type: "toolCall",
                  id: "s1",
                  name: "read_file",
                  arguments: { path: "small.ts" },
                },
              ],
              "toolUse",
            ),
          );
          return;
        }
        if (turn === 2) {
          pushDone(
            stream,
            makeAssistantMessage(
              model,
              [
                {
                  type: "toolCall",
                  id: "s2",
                  name: "read_file",
                  arguments: { path: "small2.ts" },
                },
              ],
              "toolUse",
            ),
          );
          return;
        }
        if (turn === 3) {
          pushDone(
            stream,
            makeAssistantMessage(
              model,
              [
                {
                  type: "toolCall",
                  id: "s3",
                  name: "read_file",
                  arguments: { path: "small.ts" },
                },
              ],
              "toolUse",
            ),
          );
          return;
        }
        const lastTool = [...context.messages]
          .reverse()
          .find((m) => m.role === "toolResult");
        rereadText = textOfToolResult(lastTool);
        pushDone(
          stream,
          makeAssistantMessage(model, [{ type: "text", text: "ok" }], "stop"),
        );
      });
      return stream;
    };

    const res = await piHarness({
      streamFn,
      compactionKeepRecentTurns: 1,
      compactionMaxTokens: 10,
    }).review(
      makeHarnessContext(workdir, { agentic: true, maxTurns: 6, logger }),
    );
    expect(res).toBe("ok");
    expect(rereadText).toContain("[unchanged; already read earlier");
    const summaryCall = logger.info.mock.calls.find(
      ([msg]) => msg === "pi session complete",
    );
    expect(summaryCall?.[1]?.compactions).toBeUndefined();
  });

  it("uses actual prompt tokens (input + cacheRead + cacheWrite + new-message delta) and avoids premature char-overestimate compaction", async () => {
    const workdir = makeTempDir("loupe-pi-actual-usage-");
    // Each file is ~40,000 chars (~11.4k char-estimated tokens). 6 files = ~69k char-est.
    const line = `export const line = "${"a".repeat(80)}"; // `;
    const bigBody = Array.from({ length: 380 }, (_, i) => `${line}${i}`).join(
      "\n",
    );
    for (let i = 1; i <= 6; i++) {
      writeFileSync(join(workdir, `f${i}.ts`), bigBody);
    }

    const snapshots: AgentMessage[][] = [];
    let turn = 0;
    const streamFn: StreamFn = (model, context) => {
      turn += 1;
      snapshots.push(context.messages.map((m) => structuredClone(m)));
      const stream = createAssistantMessageEventStream();
      // Report realistic BPE prompt tokens lower than char/3.5 overestimate
      // (about 7,500 tokens per file instead of 11,500, still well above the
      // 25% plausibility floor): 5 files = 37,500 actual tokens, well below 64k!
      const actualPrompt = Math.max(1_000, (turn - 1) * 7_500 + 1_000);
      const makeUsageMsg = (
        content: AssistantMessage["content"],
        stopReason: AssistantMessage["stopReason"],
      ): AssistantMessage => ({
        ...makeAssistantMessage(model, content, stopReason),
        usage: {
          input: Math.floor(actualPrompt * 0.4),
          output: 50,
          cacheRead: Math.floor(actualPrompt * 0.6),
          cacheWrite: 0,
          totalTokens: actualPrompt + 50,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      });
      queueMicrotask(() => {
        if (turn <= 6) {
          pushDone(
            stream,
            makeUsageMsg(
              [
                {
                  type: "toolCall",
                  id: `u-${turn}`,
                  name: "read_file",
                  arguments: { path: `f${turn}.ts` },
                },
              ],
              "toolUse",
            ),
          );
          return;
        }
        pushDone(
          stream,
          makeUsageMsg([{ type: "text", text: "done" }], "stop"),
        );
      });
      return stream;
    };

    const res = await piHarness({ streamFn }).review(
      makeHarnessContext(workdir, { agentic: true, maxTurns: 10 }),
    );
    expect(res).toBe("done");
    // Turn 7 has char estimate > 64k (~69k), yet actual observed prompt tokens
    // (~38.5k + ~11.4k delta = ~50k) are below 64k so no compaction fired.
    const finalSnap = snapshots[6]!;
    expect(estimatePiContextTokens(finalSnap)).toBeGreaterThan(64_000);
    const compactedCount = finalSnap.filter((m) =>
      textOfToolResult(m).startsWith("[compacted tool_result "),
    ).length;
    expect(compactedCount).toBe(0);
  });

  it("skips discretionary folds that fail cache break-even hysteresis, but forces mandatory folds near contextWindow ceiling", () => {
    // 4 turns of 2,000-char results (~580 tokens each). Folding turns 1..2 saves ~1,100 tokens.
    const msgs = transcript(4, 2_000);
    // Discretionary trigger (observedPromptTokens = 5,000 >= maxTokensThreshold = 4,000),
    // but large cached prefix (40,000 tokens) and only 2 remaining turns -> break-even fails!
    const skipped = compactPiContextWithWatermark(msgs, {
      contextWindow: 200_000,
      maxTokensThreshold: 4_000,
      keepRecentTurns: 2,
      observedPromptTokens: 5_000,
      cachedPrefixTokens: 40_000,
      cachedMessageCount: msgs.length,
      remainingTurns: 2,
    });
    expect(skipped.foldedCount).toBe(0);
    expect(skipped.compactedUpToIndex).toBe(0);

    // Same transcript with small cached prefix and many remaining turns -> breaks even and folds!
    const folded = compactPiContextWithWatermark(msgs, {
      contextWindow: 200_000,
      maxTokensThreshold: 4_000,
      keepRecentTurns: 2,
      observedPromptTokens: 5_000,
      cachedPrefixTokens: 500,
      cachedMessageCount: msgs.length,
      remainingTurns: 10,
    });
    expect(folded.foldedCount).toBe(2);
    expect(folded.foldedToolCallIds).toEqual(["call-1", "call-2"]);
    expect(folded.estimatedSavedTokens).toBeGreaterThan(500);
    expect(folded.compactedUpToIndex).toBe(5);

    // Mandatory safety ceiling (observedPromptTokens >= contextWindow - outputReserve - safetyMargin)
    // ALWAYS folds even when cached prefix is huge and remainingTurns is 1!
    const mandatory = compactPiContextWithWatermark(msgs, {
      contextWindow: 20_000,
      outputReserve: 4_000,
      safetyMargin: 2_000,
      maxTokensThreshold: 100_000,
      keepRecentTurns: 2,
      observedPromptTokens: 14_500,
      cachedPrefixTokens: 14_000,
      cachedMessageCount: msgs.length,
      remainingTurns: 1,
    });
    expect(mandatory.foldedCount).toBe(2);
    expect(mandatory.foldedToolCallIds).toEqual(["call-1", "call-2"]);
  });

  it("honors ctx.compactionMaxTokens and whipConfig.modelOverrides compactionMaxTokens in live piHarness", async () => {
    const workdir = makeTempDir("loupe-pi-compact-override-");
    const body = Array.from(
      { length: 40 },
      (_, i) => `export const v${i} = "${"z".repeat(45)}";`,
    ).join("\n");
    for (let i = 1; i <= 4; i++) {
      writeFileSync(join(workdir, `m${i}.ts`), body);
    }

    const runWith = async (overrides: Partial<HarnessContext>) => {
      let turn = 0;
      let sawCompacted = false;
      const streamFn: StreamFn = (model, context) => {
        turn += 1;
        sawCompacted ||= context.messages.some((m) =>
          textOfToolResult(m).startsWith("[compacted tool_result "),
        );
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (turn <= 4) {
            pushDone(
              stream,
              makeAssistantMessage(
                model,
                [
                  {
                    type: "toolCall",
                    id: `o${turn}`,
                    name: "read_file",
                    arguments: { path: `m${turn}.ts` },
                  },
                ],
                "toolUse",
              ),
            );
            return;
          }
          pushDone(
            stream,
            makeAssistantMessage(model, [{ type: "text", text: "ok" }], "stop"),
          );
        });
        return stream;
      };
      await piHarness({
        streamFn,
        compactionKeepRecentTurns: 1,
      }).review(
        makeHarnessContext(workdir, {
          agentic: true,
          maxTurns: 8,
          ...overrides,
        }),
      );
      return sawCompacted;
    };

    // High threshold via ctx.compactionMaxTokens prevents compaction; low threshold triggers it.
    expect(await runWith({ compactionMaxTokens: 50_000 })).toBe(false);
    expect(await runWith({ compactionMaxTokens: 1_500 })).toBe(true);

    // Model override triggers compaction when ctx.compactionMaxTokens is unset.
    expect(
      await runWith({
        whipConfig: {
          provider: {
            name: "p",
            baseUrl: "https://example.com/v1",
            apiKeyEnv: "TEST_KEY",
          },
          models: ["m"],
          modelOverrides: {
            "anthropic/claude-opus-4-6": { compactionMaxTokens: 1_500 },
          },
        },
      }),
    ).toBe(true);
  });

  it("re-evaluates compaction on fallback switch even when fallback model has equal contextWindow", async () => {
    const workdir = makeTempDir("loupe-pi-fallback-equal-window-");
    const body = Array.from(
      { length: 40 },
      (_, i) => `export const f${i} = "${"q".repeat(45)}";`,
    ).join("\n");
    for (let i = 1; i <= 3; i++) {
      writeFileSync(join(workdir, `f${i}.ts`), body);
    }

    let turn = 0;
    let sawCompactedOnPrimary = false;
    let sawCompactedOnFallback = false;
    const seenModels: string[] = [];

    const streamFn: StreamFn = (model, context) => {
      turn += 1;
      seenModels.push(model.id);
      const hasCompacted = context.messages.some((m) =>
        textOfToolResult(m).startsWith("[compacted tool_result "),
      );
      if (model.id === "custom/primary") {
        sawCompactedOnPrimary ||= hasCompacted;
      } else if (model.id === "custom/fallback") {
        sawCompactedOnFallback ||= hasCompacted;
      }
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        if (turn <= 3) {
          pushDone(
            stream,
            makeAssistantMessage(
              model,
              [
                {
                  type: "toolCall",
                  id: `fb${turn}`,
                  name: "read_file",
                  arguments: { path: `f${turn}.ts` },
                },
              ],
              "toolUse",
            ),
          );
          return;
        }
        if (model.id === "custom/primary") {
          const errMsg: AssistantMessage = {
            ...makeAssistantMessage(model, [], "error"),
            errorMessage: "HTTP 503 service unavailable",
          };
          stream.push({ type: "error", reason: "error", error: errMsg });
          return;
        }
        pushDone(
          stream,
          makeAssistantMessage(
            model,
            [{ type: "text", text: "done on fallback" }],
            "stop",
          ),
        );
      });
      return stream;
    };

    const reply = await piHarness({
      streamFn,
      maxTurnRetries: 0,
      compactionKeepRecentTurns: 1,
    }).review(
      makeHarnessContext(workdir, {
        agentic: true,
        maxTurns: 8,
        model: "custom/primary",
        whipConfig: {
          provider: {
            name: "gw",
            baseUrl: "https://example.com/v1",
            apiKeyEnv: "TEST_KEY",
          },
          models: ["custom/primary", "custom/fallback"],
          fallbackModels: ["custom/fallback"],
          modelOverrides: {
            "custom/primary": {
              contextWindow: 128_000,
              compactionMaxTokens: 50_000,
            },
            // Same contextWindow as primary, but stricter compactionMaxTokens.
            "custom/fallback": {
              contextWindow: 128_000,
              compactionMaxTokens: 1_500,
            },
          },
        },
        env: { TEST_KEY: "sk-test" },
      }),
    );

    expect(reply).toBe("done on fallback");
    expect(seenModels).toContain("custom/primary");
    expect(seenModels).toContain("custom/fallback");
    expect(sawCompactedOnPrimary).toBe(false);
    expect(sawCompactedOnFallback).toBe(true);
  });
});

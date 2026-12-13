import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_WHIP_MAX_TURN_THINKING_CHARS,
  DEFAULT_WHIP_MAX_TURN_THINKING_MS,
  runWhipStreaming,
  type HarnessContext,
  type HarnessTraceEvent,
} from "../src/index";

function setup() {
  const trace = vi.fn<(event: HarnessTraceEvent) => void>();
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => logger,
  };
  const ctx: HarnessContext = {
    systemPrompt: "",
    userPrompt: "",
    workdir: process.cwd(),
    env: {},
    model: "example/model",
    phase: "primary",
    logger,
    trace,
  };
  const run = (
    script: string,
    options?: { maxTurnThinkingChars?: number; maxTurnThinkingMs?: number },
  ) =>
    runWhipStreaming(
      [
        "-e",
        `const { writeSync } = require("node:fs");
         const send = (event) => writeSync(1, JSON.stringify(event) + "\\n");
         ${script}`,
      ],
      ctx,
      process.execPath,
      2_000,
      undefined,
      3_000,
      options,
    );
  return { logger, run, trace };
}

afterEach(() => vi.unstubAllEnvs());

describe("whip turn thinking guards", () => {
  it("terminates a real child on character overflow and emits one timeout", async () => {
    const { logger, run, trace } = setup();
    const dir = mkdtempSync(join(tmpdir(), "loupe-whip-signal-"));
    const statusFile = join(dir, "status");
    try {
      await expect(
        run(
          `
        process.on("SIGTERM", () => {
          require("node:fs").writeFileSync(${JSON.stringify(statusFile)}, "terminated");
          process.exit(0);
        });
        send({ type: "reasoning", delta: "123" });
        send({ type: "text", delta: "" });
        send({ type: "reasoning", delta: "456" });
        setInterval(() => {}, 1000);
      `,
          { maxTurnThinkingChars: 5 },
        ),
      ).rejects.toMatchObject({
        kind: "timeout",
        message: expect.stringContaining("5 characters"),
      });
      if (process.platform !== "win32") {
        await vi.waitFor(() =>
          expect(readFileSync(statusFile, "utf8")).toBe("terminated"),
        );
      }
      expect(
        trace.mock.calls.filter(([event]) => event.type === "error"),
      ).toHaveLength(1);
      await vi.waitFor(() =>
        expect(logger.info).toHaveBeenCalledWith(
          "whip session summary",
          expect.objectContaining({ thinkingChars: 6, sawDone: false }),
        ),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resets the character count on text, tool start, and tool end", async () => {
    const { run } = setup();
    vi.stubEnv("LOUPE_WHIP_MAX_TURN_THINKING_CHARS", "5");
    await expect(
      run(`
      const think = () => send({ type: "reasoning", delta: "12345" });
      think();
      send({ type: "text", delta: "progress" });
      think();
      send({ type: "tool_start", name: "read" });
      think();
      send({ type: "tool_end", name: "read" });
      think();
      send({ type: "done", text: "complete" });
    `),
    ).resolves.toBe("complete");
    await expect(
      run(`
      send({ type: "reasoning", delta: "123456" });
    `),
    ).rejects.toMatchObject({ kind: "timeout" });
  });

  it("times out despite continuous reasoning deltas", async () => {
    const { run, trace } = setup();
    vi.stubEnv("LOUPE_WHIP_MAX_TURN_THINKING_MS", "300");
    await expect(
      run(`
      send({ type: "reasoning", delta: "start" });
      setInterval(() => send({ type: "reasoning", delta: "." }), 20);
    `),
    ).rejects.toMatchObject({
      kind: "timeout",
      message: expect.stringContaining("300ms"),
    });
    expect(
      trace.mock.calls.filter(([event]) => event.type === "reasoning").length,
    ).toBeGreaterThan(1);
  });

  it.each(["text", "tool_start", "tool_end", "done"])(
    "clears the reasoning timer on %s",
    async (type) => {
      const { run } = setup();
      await expect(
        run(
          `
        send({ type: "reasoning", delta: "think" });
        send({ type: ${JSON.stringify(type)}, name: "read", delta: "progress", text: "ok" });
        setTimeout(() => send({ type: "done", text: "ok" }), 350);
      `,
          { maxTurnThinkingMs: 150 },
        ),
      ).resolves.toBe("ok");
    },
  );

  it("suspends the reasoning timer until the last parallel subagent completes", async () => {
    const { run, trace } = setup();
    await expect(
      run(
        `
      const think = () => send({ type: "reasoning", delta: "think" });
      think();
      send({ type: "tool_start", name: "subagent" });
      send({ type: "tool_start", name: "subagent" });
      send({ type: "tool_end", name: "subagent" });
      think();
      setTimeout(() => {
        send({ type: "tool_end", name: "subagent" });
        send({ type: "reasoning", delta: "after subagents" });
        setInterval(think, 20);
      }, 350);
    `,
        { maxTurnThinkingMs: 150 },
      ),
    ).rejects.toMatchObject({
      kind: "timeout",
      message: expect.stringContaining("150ms"),
    });
    expect(trace).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "reasoning",
        delta: "after subagents",
      }),
    );
  });
});

it("sums standalone whip usage and skips the final summary", async () => {
  const { logger, run, trace } = setup();
  await expect(
    run(`
    send({ type: "reasoning", delta: "think" });
    send({ type: "text", delta: "ok" });
    send({ type: "tool_start", name: "read" });
    send({ type: "usage", usage: {
      inputTokens: 4, output_tokens: 2, cached_tokens: 4,
      cache_creation_input_tokens: 2, reasoning_tokens: 1,
      totalTokens: 12, cost_usd: 0.01, durationMs: 5,
    } });
    send({ type: "usage", inputTokens: 0 });
    send({ type: "usage", usage: {
      prompt_tokens: 8, completion_tokens: 2,
      prompt_tokens_details: { cached_tokens: 2 },
      completion_tokens_details: { reasoning_tokens: 1 },
      costUsd: 0.02,
    } });
    writeSync(1, JSON.stringify({ type: "done", text: "ok", usage: {
      inputTokens: 10, outputTokens: 4, cacheReadTokens: 6,
      cacheWriteTokens: 2, totalTokens: 22, costUsd: 0.03,
    } }));
  `),
  ).resolves.toBe("ok");

  const usage = trace.mock.calls
    .map(([event]) => event)
    .filter((event) => event.type === "usage");
  expect(usage).toHaveLength(2);
  expect(usage).toMatchObject([
    {
      inputTokens: 4,
      totalTokens: 12,
      durationMs: 5,
      model: "example/model",
      phase: "primary",
    },
    {
      inputTokens: 6,
      totalTokens: 10,
      durationMs: undefined,
      model: "example/model",
      phase: "primary",
    },
  ]);
  expect(logger.info).toHaveBeenCalledWith("whip session summary", {
    model: "example/model",
    phase: "primary",
    durationMs: expect.any(Number),
    thinkingChars: 5,
    replyChars: 2,
    toolCalls: 1,
    sawDone: true,
    inputTokens: 10,
    outputTokens: 4,
    cacheReadTokens: 6,
    cacheWriteTokens: 2,
    reasoningTokens: 2,
    totalTokens: 22,
    costUsd: 0.03,
    cacheHitRate: (6 / 18) * 100,
  });
  expect(trace).toHaveBeenCalledWith(expect.objectContaining({ type: "done" }));
});

it("falls back to done.usage when standalone usage carries only timing metadata", async () => {
  const { logger, run, trace } = setup();
  await expect(
    run(`
    send({ type: "usage", durationMs: 50, turns: 1 });
    writeSync(1, JSON.stringify({ type: "done", text: "ok", usage: {
      inputTokens: 10, outputTokens: 4, totalTokens: 14, costUsd: 0.02,
    } }));
  `),
  ).resolves.toBe("ok");

  const usage = trace.mock.calls
    .map(([event]) => event)
    .filter((event) => event.type === "usage");
  expect(usage).toHaveLength(2);
  expect(usage[1]).toMatchObject({
    inputTokens: 10,
    outputTokens: 4,
    totalTokens: 14,
    costUsd: 0.02,
    durationMs: undefined,
  });
  expect(logger.info).toHaveBeenCalledWith(
    "whip session summary",
    expect.objectContaining({
      inputTokens: 10,
      outputTokens: 4,
      totalTokens: 14,
      costUsd: 0.02,
    }),
  );
});

it.each([undefined, 7])(
  "uses done.usage after an empty standalone report (duration: %s)",
  async (durationMs) => {
    const { run, trace } = setup();
    const done = {
      type: "done",
      text: "ok",
      usage: {
        input_tokens: 10,
        input_tokens_details: { cached_tokens: 4 },
        output_tokens: 3,
        cost: 0.02,
        durationMs,
      },
    };
    await expect(
      run(`
    send({ type: "usage", inputTokens: 0 });
    send(${JSON.stringify(done)});
  `),
    ).resolves.toBe("ok");
    expect(
      trace.mock.calls
        .map(([event]) => event)
        .filter((event) => event.type === "usage"),
    ).toMatchObject([
      {
        inputTokens: 6,
        outputTokens: 3,
        cacheReadTokens: 4,
        totalTokens: 13,
        costUsd: 0.02,
        durationMs: durationMs ?? expect.any(Number),
      },
    ]);
  },
);

it("combines cost-only standalone usage with token-bearing done.usage without double counting", async () => {
  const { logger, run, trace } = setup();
  await expect(
    run(`
    send({ type: "usage", cost_usd: 0.01, durationMs: 40, turns: 1 });
    send({ type: "done", text: "ok", usage: {
      inputTokens: 12, outputTokens: 5, totalTokens: 17, costUsd: 0.01, durationMs: 40, turns: 1,
    } });
  `),
  ).resolves.toBe("ok");

  const usage = trace.mock.calls
    .map(([event]) => event)
    .filter((event) => event.type === "usage");
  expect(usage).toHaveLength(2);
  expect(usage[0]).toMatchObject({
    totalTokens: 0,
    costUsd: 0.01,
    durationMs: 40,
    turns: 1,
  });
  expect(usage[1]).toMatchObject({
    inputTokens: 12,
    outputTokens: 5,
    totalTokens: 17,
    costUsd: undefined,
    durationMs: undefined,
    turns: 0,
  });
  expect(logger.info).toHaveBeenCalledWith(
    "whip session summary",
    expect.objectContaining({
      inputTokens: 12,
      outputTokens: 5,
      totalTokens: 17,
      costUsd: 0.01,
    }),
  );
});

it("preserves done.usage durationMs when prior standalone usage omitted duration", async () => {
  const { run, trace } = setup();
  await expect(
    run(`
    send({ type: "usage", cost_usd: 0.01 });
    send({ type: "done", text: "ok", usage: {
      inputTokens: 12, outputTokens: 5, totalTokens: 17, costUsd: 0.01, durationMs: 75, turns: 1,
    } });
  `),
  ).resolves.toBe("ok");

  const usage = trace.mock.calls
    .map(([event]) => event)
    .filter((event) => event.type === "usage");
  expect(usage).toHaveLength(2);
  expect(usage[0]).toMatchObject({
    totalTokens: 0,
    costUsd: 0.01,
    durationMs: undefined,
  });
  expect(usage[1]).toMatchObject({
    inputTokens: 12,
    outputTokens: 5,
    totalTokens: 17,
    costUsd: undefined,
    durationMs: 75,
    turns: 0,
  });
});

it("ignores trailing reasoning after done instead of failing a completed review", async () => {
  const { run } = setup();
  await expect(
    run(
      `
    send({ type: "reasoning", delta: "abcd" });
    send({ type: "done", text: "final answer" });
    send({ type: "reasoning", delta: "efghijklmnop" });
  `,
      { maxTurnThinkingChars: 8 },
    ),
  ).resolves.toBe("final answer");
});

it("tightens default whip runaway thinking limits to 60_000 chars and 90_000 ms", () => {
  expect(DEFAULT_WHIP_MAX_TURN_THINKING_CHARS).toBe(60_000);
  expect(DEFAULT_WHIP_MAX_TURN_THINKING_MS).toBe(90_000);
});

it("warns when whip emits mutating tool calls during read-only runs", async () => {
  const { logger, run } = setup();
  await expect(
    run(`
    send({ type: "tool_start", name: "read", args: { path: "a.ts" } });
    send({ type: "tool_start", name: "write", args: { path: "a.ts", content: "bad" } });
    send({ type: "tool_start", name: "edit", args: { path: "b.ts" } });
    send({ type: "tool_start", name: "apply_patch", args: { patch: "..." } });
    send({ type: "done", text: "ok" });
  `),
  ).resolves.toBe("ok");

  expect(logger.warn).toHaveBeenCalledTimes(3);
  expect(logger.warn).toHaveBeenCalledWith(
    "mutating tool call emitted during read-only whip run",
    expect.objectContaining({ name: "write" }),
  );
  expect(logger.warn).toHaveBeenCalledWith(
    "mutating tool call emitted during read-only whip run",
    expect.objectContaining({ name: "edit" }),
  );
  expect(logger.warn).toHaveBeenCalledWith(
    "mutating tool call emitted during read-only whip run",
    expect.objectContaining({ name: "apply_patch" }),
  );
});

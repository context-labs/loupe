import { describe, expect, it } from "vitest";

import {
  createStreamingRedactor,
  envSecretValues,
  redactSecrets,
  REDACTION_MARK,
  whipEventToTrace,
  type HarnessTraceEvent,
} from "../src/index";

describe("whipEventToTrace (nondestructive normalization)", () => {
  it("normalizes flat OpenAI usage with cached and reasoning token details", () => {
    expect(
      whipEventToTrace({
        type: "usage",
        prompt_tokens: 100,
        completion_tokens: 20,
        total_tokens: 120,
        prompt_tokens_details: { cached_tokens: 60 },
        completion_tokens_details: { reasoning_tokens: 8 },
      }),
    ).toEqual([
      {
        type: "usage",
        inputTokens: 40,
        outputTokens: 20,
        cacheReadTokens: 60,
        cacheWriteTokens: 0,
        reasoningTokens: 8,
        totalTokens: 120,
      },
    ]);
  });

  it("normalizes nested usage aliases and emits done once", () => {
    expect(
      whipEventToTrace({
        type: "done",
        text: "ok",
        usage: {
          input_tokens: 10,
          outputTokens: 3,
          cache_read_input_tokens: 7,
          cacheWriteTokens: 2,
          reasoningTokens: 1,
          cost: { total: 0.04 },
          duration_ms: 60,
          turns: 2,
        },
      }),
    ).toEqual([
      {
        type: "usage",
        inputTokens: 10,
        outputTokens: 3,
        cacheReadTokens: 7,
        cacheWriteTokens: 2,
        reasoningTokens: 1,
        totalTokens: 22,
        costUsd: 0.04,
        durationMs: 60,
        turns: 2,
      },
      { type: "done", text: "ok" },
    ]);
  });

  it("ignores empty, zero, and invalid usage", () => {
    expect(whipEventToTrace({ type: "usage" })).toEqual([]);
    expect(
      whipEventToTrace({
        type: "usage",
        usage: {
          inputTokens: -1,
          total_tokens: 0,
          reasoningTokens: Infinity,
          costUsd: NaN,
          outputTokens: "5",
        },
      }),
    ).toEqual([]);
    expect(
      whipEventToTrace({ type: "done", text: "ok", usage: {} }, undefined, 50),
    ).toEqual([{ type: "done", text: "ok" }]);
    expect(
      whipEventToTrace({ type: "usage", durationMs: 50, turns: 1 }),
    ).toMatchObject([{ type: "usage", durationMs: 50, turns: 1 }]);
  });

  it.each([
    [{ input_tokens: 3, input_tokens_details: { cached_tokens: 5 } }, 3, 5],
    [
      {
        input_tokens: 10,
        input_tokens_details: { cached_tokens: 5 },
        cache_read_input_tokens: 4,
      },
      10,
      4,
    ],
  ])(
    "keeps separately counted input in %j",
    (usage, inputTokens, cacheReadTokens) => {
      expect(whipEventToTrace({ type: "usage", usage })).toMatchObject([
        {
          inputTokens,
          cacheReadTokens,
          totalTokens: inputTokens + cacheReadTokens,
        },
      ]);
    },
  );

  it("translates reasoning and text deltas", () => {
    expect(whipEventToTrace({ type: "reasoning", delta: "think " })).toEqual([
      { type: "reasoning", delta: "think " },
    ]);
    expect(whipEventToTrace({ type: "text", delta: "hi" })).toEqual([
      { type: "text", delta: "hi" },
    ]);
  });

  it("normalizes tool_start/tool_end with truncated blobs", () => {
    const long = "x".repeat(5000);
    const start = whipEventToTrace({
      type: "tool_start",
      name: "read",
      args: long,
    });
    expect(start).toEqual([
      { type: "tool_start", name: "read", args: long.slice(0, 2000) },
    ]);
    const end = whipEventToTrace({
      type: "tool_end",
      name: "read",
      result: long,
    });
    expect(end).toEqual([
      { type: "tool_end", name: "read", result: long.slice(0, 2000) },
    ]);
  });

  it("serializes structured tool results", () => {
    expect(
      whipEventToTrace({
        type: "tool_end",
        name: "read",
        result: { lines: ["one", "two"], truncated: false },
      }),
    ).toEqual([
      {
        type: "tool_end",
        name: "read",
        result: '{"lines":["one","two"],"truncated":false}',
      },
    ]);
  });

  it("handles circular tool payloads without throwing", () => {
    const circular: Record<string, unknown> = {};
    circular["self"] = circular;
    expect(
      whipEventToTrace({ type: "tool_start", name: "custom", args: circular }),
    ).toEqual([
      {
        type: "tool_start",
        name: "custom",
        args: "[unserializable tool payload]",
      },
    ]);
  });

  it("defaults a missing tool name and serializes structured args", () => {
    expect(whipEventToTrace({ type: "tool_start" })).toEqual([
      { type: "tool_start", name: "tool", args: undefined },
    ]);
    expect(
      whipEventToTrace({ type: "tool_start", name: "grep", args: { x: 1 } }),
    ).toEqual([{ type: "tool_start", name: "grep", args: '{"x":1}' }]);
  });

  it("ignores non-object raw events", () => {
    expect(whipEventToTrace(null)).toEqual([]);
    expect(whipEventToTrace("reasoning")).toEqual([]);
  });

  it("normalizes done and error", () => {
    expect(whipEventToTrace({ type: "done", text: "{}" })).toEqual([
      { type: "done", text: "{}" },
    ]);
    const err = whipEventToTrace({
      type: "error",
      error: { message: "boom" },
    })[0] as HarnessTraceEvent & { type: "error" };
    expect(err.type).toBe("error");
    expect(err.error).toContain("boom");
  });

  it("ignores unknown event types and malformed payloads", () => {
    expect(whipEventToTrace({ type: "ping" })).toEqual([]);
    expect(whipEventToTrace({ type: "reasoning" })).toEqual([]);
    expect(whipEventToTrace({ type: "text", delta: 42 })).toEqual([]);
  });
});

describe("redactSecrets", () => {
  it("redacts known secret values wherever they appear", () => {
    expect(
      redactSecrets("got key sk-abcdef-super-secret here", [
        "sk-abcdef-super-secret",
      ]),
    ).toBe(`got key ${REDACTION_MARK} here`);
  });

  it("redacts multiple secrets and repeated occurrences", () => {
    const out = redactSecrets(
      "the-first-secret-key-1 and again the-first-secret-key-1, then second-secret-key-2",
      ["the-first-secret-key-1", "second-secret-key-2"],
    );
    expect(out).not.toContain("the-first-secret-key-1");
    expect(out).not.toContain("second-secret-key-2");
    expect(out.split(REDACTION_MARK).length - 1).toBe(3);
  });

  it("treats short secrets as noise and leaves them alone", () => {
    expect(redactSecrets("value is 'on'", ["on"])).toBe("value is 'on'");
    expect(redactSecrets("path a", ["a"])).toBe("path a");
  });

  it("no-ops with no secrets or a secret longer than the text", () => {
    expect(redactSecrets("hello", [])).toBe("hello");
    expect(
      redactSecrets("short", ["this-secret-is-much-longer-than-the-text"]),
    ).toBe("short");
  });

  it("sorts secrets longest-first so shorter prefixes do not leak suffixes of longer secrets", () => {
    const shortSecret = "sk-prefix-1234";
    const longSecret = "sk-prefix-1234-super-sensitive-suffix";
    const out = redactSecrets(`token=${longSecret}`, [shortSecret, longSecret]);
    expect(out).toBe(`token=${REDACTION_MARK}`);
    expect(out).not.toContain("super-sensitive-suffix");
  });

  it("redacts secrets in whipEventToTrace before truncating tool args and results", () => {
    const secret = "sk-boundary-secret-9876543210";
    const padded = "a".repeat(1990) + secret + "tail";
    const start = whipEventToTrace(
      { type: "tool_start", name: "read", args: padded },
      [secret],
    );
    const startArgs = start[0]?.type === "tool_start" ? start[0].args : "";
    expect(startArgs).toContain(REDACTION_MARK);
    expect(startArgs).not.toContain(secret.slice(0, 10));

    const end = whipEventToTrace(
      { type: "tool_end", name: "read", result: padded },
      [secret],
    );
    const endResult = end[0]?.type === "tool_end" ? end[0].result : "";
    expect(endResult).toContain(REDACTION_MARK);
    expect(endResult).not.toContain(secret.slice(0, 10));
  });

  it("createStreamingRedactor scrubs secrets split across arbitrary chunk boundaries and prefers longest match", () => {
    const shortSecret = "sk-stream-1234";
    const longSecret = "sk-stream-1234-longer-suffix";
    const redactor = createStreamingRedactor([shortSecret, longSecret]);
    const input = `head ${longSecret} mid ${shortSecret} tail`;
    let assembled = "";
    for (let i = 0; i < input.length; i += 3) {
      const piece = redactor.push(input.slice(i, i + 3));
      expect(piece).not.toContain(shortSecret);
      expect(piece).not.toContain("longer-suffix");
      assembled += piece;
    }
    assembled += redactor.flush();
    expect(assembled).toBe(`head ${REDACTION_MARK} mid ${REDACTION_MARK} tail`);
  });
});

describe("envSecretValues", () => {
  it("collects regenerable non-empty env values above the min length", () => {
    expect(
      envSecretValues({
        INFERENCE_API_KEY: "sk-long-enough-to-matter",
        OPENAI_API_KEY: "x",
        PATH: "/usr/bin:/bin",
        EMPTY: "",
      }),
    ).toEqual(["sk-long-enough-to-matter"]);
  });
});

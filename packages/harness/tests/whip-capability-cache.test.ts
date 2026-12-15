import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Logger } from "@loupe/logger";

import {
  clearWhipCapabilityCache,
  whipHarness,
  type HarnessContext,
  type WhipConfig,
} from "../src/index";

const fakeWhip = String.raw`#!${process.execPath}
const { appendFileSync, existsSync, mkdirSync, writeSync } = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") {
  writeSync(1, "whip v0.0.0\n");
} else {
  process.stdin.resume();
  process.stdin.on("end", () => {
    const emit = (event) => writeSync(1, JSON.stringify(event) + "\n");
    const done = () => emit({ type: "done", text: "review" });
    const cacheKeyIdx = args.indexOf("-cache-key");
    const cacheKey = cacheKeyIdx !== -1;
    const cacheKeyVal = cacheKey ? args[cacheKeyIdx + 1] ?? "" : "";
    const mode = process.env.FAKE_WHIP_MODE;
    appendFileSync("spawns.ndjson", JSON.stringify(args) + "\n");
    if (mode === "system-file-missing" && args.includes("-system-file")) {
      writeSync(2, "flag provided but not defined: -system-file\n");
      process.exitCode = 2;
    } else if (mode === "cache-key-missing" && cacheKey) {
      writeSync(2, "flag provided but not defined: -cache-key\n");
      process.exitCode = 2;
    } else if (mode === "max-cache-key-64" && cacheKey && cacheKeyVal.length > 64) {
      emit({ type: "error", error: "400 Bad Request: prompt_cache_key exceeds maximum length of 64" });
    } else if (mode === "reject-secret" && cacheKey) {
      emit({ type: "error", error: "400 Unrecognized request argument: prompt_cache_key for token sk-super-secret-123456" });
    } else if (mode === "reject" && cacheKey) {
      emit({ type: "error", error: "400 Unrecognized request argument: prompt_cache_key" });
    } else if (mode === "empty-reply") {
      emit({ type: "tool_start", name: "bash", args: { cmd: "git status" } });
      emit({ type: "tool_end", name: "bash", result: "clean" });
      emit({ type: "reasoning", delta: "reasoning without visible text" });
      emit({ type: "done", text: "" });
    } else if (cacheKey && mkdirSync("first-keyed-run", { recursive: true })) {
      if (mode === "accept") {
        let started = false;
        const deadline = Date.now() + 2500;
        const timer = setInterval(() => {
          if (!started && existsSync("start-probe")) {
            started = true;
            emit({ type: "reasoning", delta: "thinking" });
          }
          if (existsSync("finish-probe") || Date.now() >= deadline) {
            clearInterval(timer);
            emit({ type: "done", text: "probe" });
          }
        }, 10);
      } else if (mode === "transient" || mode === "transient-with-key") {
        const message = "503 Service Unavailable";
        emit({ type: "error", error: mode === "transient" ? message : message + " handling prompt_cache_key" });
      } else if (mode === "gateway-timeout-with-key") {
        emit({ type: "error", error: "gateway timeout looking up prompt_cache_key" });
      } else if (mode === "late-error-with-key") {
        emit({ type: "reasoning", delta: "already streaming" });
        emit({ type: "error", error: "400 invalid prompt_cache_key quoted in agent output" });
      } else if (mode === "hang") {
        setTimeout(() => done(), 5000);
      } else {
        done();
      }
    } else {
      done();
    }
  });
}
`;

let workdir: string | undefined;

beforeEach(clearWhipCapabilityCache);

afterEach(() => {
  vi.unstubAllEnvs();
  if (workdir) rmSync(workdir, { recursive: true, force: true });
});

function setup(mode: string) {
  const dir = mkdtempSync(join(tmpdir(), "loupe-fake-whip-"));
  workdir = dir;
  writeFileSync(join(dir, "whip"), fakeWhip, { mode: 0o755 });
  vi.stubEnv("PATH", dir);
  vi.stubEnv("CI", "");
  vi.stubEnv("GITHUB_ACTIONS", "");
  vi.stubEnv("LOUPE_PINNED_WHIP_ONLY", "");
  const debug = vi.fn();
  const warn = vi.fn();
  const logger: Logger = {
    debug,
    info: () => {},
    warn,
    error: () => {},
    child: () => logger,
  };
  const ctx: HarnessContext = {
    systemPrompt: "system",
    userPrompt: "user",
    workdir: dir,
    env: { FAKE_WHIP_MODE: mode },
    cacheKey: "review-key",
    logger,
    model: "test-model",
  };
  return {
    dir,
    debug,
    warn,
    review: (
      overrides: Partial<HarnessContext> = {},
      harnessOpts?: { readonly timeoutMs?: number },
    ) => whipHarness(harnessOpts).review({ ...ctx, ...overrides }),
    spawns: () =>
      readFileSync(join(dir, "spawns.ndjson"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[]),
  };
}

describe("whip capability cache", () => {
  it("coalesces three reviews into one prompt_cache_key rejection", async () => {
    const { review, spawns, warn } = setup("reject");

    expect(await Promise.all([review(), review(), review()])).toEqual([
      "review",
      "review",
      "review",
    ]);
    expect(spawns().map((args) => args.includes("-cache-key"))).toEqual([
      true,
      false,
      false,
      false,
    ]);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("prompt cache key rejected"),
      expect.objectContaining({
        error: expect.stringContaining("prompt_cache_key"),
      }),
    );
  });

  it("releases waiters on first streaming activity before the probe exits", async () => {
    const { dir, debug, review, spawns } = setup("accept");
    const onResolvedModel = vi.fn();
    const reviews = Array.from({ length: 3 }, () =>
      review({ onResolvedModel }),
    );
    try {
      await vi.waitFor(() => expect(onResolvedModel).toHaveBeenCalledTimes(3));
      expect(
        debug.mock.calls.filter(([msg]) => msg === "Spawning harness"),
      ).toHaveLength(1);
      writeFileSync(join(dir, "start-probe"), "");
      expect(await Promise.race(reviews)).toBe("review");
    } finally {
      writeFileSync(join(dir, "finish-probe"), "");
      await Promise.allSettled(reviews);
    }
    expect((await Promise.all(reviews)).sort()).toEqual([
      "probe",
      "review",
      "review",
    ]);
    expect(spawns().map((args) => args.includes("-cache-key"))).toEqual([
      true,
      true,
      true,
    ]);
  });

  it("lets a sibling proceed without a key while the first provider response stalls", async () => {
    const { dir, review, spawns } = setup("accept");
    const reviews = [review(), review()];
    try {
      // No activity until finish-probe. The sibling should finish first.
      expect(await Promise.race(reviews)).toBe("review");
      expect(spawns().map((args) => args.includes("-cache-key"))).toEqual([
        true,
        false,
      ]);
    } finally {
      writeFileSync(join(dir, "finish-probe"), "");
      await Promise.allSettled(reviews);
    }
    // A wait cap says nothing about support. The original success still counts.
    expect(await review()).toBe("review");
    expect(spawns().at(-1)).toContain("-cache-key");
  });

  it.each(["transient", "transient-with-key"])(
    "releases waiters and preserves the cache key after a 503 (%s)",
    async (mode) => {
      const { review, spawns, warn } = setup(mode);
      const results = await Promise.allSettled([review(), review(), review()]);
      const failures = results.filter((result) => result.status === "rejected");
      if (mode === "transient") {
        expect(failures).toEqual([
          expect.objectContaining({
            reason: expect.objectContaining({
              message: expect.stringContaining("503"),
            }),
          }),
        ]);
        expect(warn).not.toHaveBeenCalled();
      } else {
        expect(failures).toHaveLength(0);
        expect(warn).toHaveBeenCalledTimes(1);
      }

      expect(await review()).toBe("review");
      expect(
        spawns().filter((args) => args.includes("-cache-key")),
      ).toHaveLength(4);
      expect(spawns()).toHaveLength(mode === "transient" ? 4 : 5);
    },
  );

  it("remembers a missing -system-file flag across models", async () => {
    const { review, spawns, warn } = setup("system-file-missing");

    expect(await review()).toBe("review");
    expect(await review({ model: "another-model" })).toBe("review");
    expect(spawns().map((args) => args.includes("-system-file"))).toEqual([
      true,
      false,
      false,
    ]);
    expect(
      spawns()
        .slice(1)
        .every((args) => args.includes("-system")),
    ).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("remembers a missing -cache-key flag across models", async () => {
    const { review, spawns, warn } = setup("cache-key-missing");

    expect(await review()).toBe("review");
    expect(await review({ model: "another-model" })).toBe("review");
    expect(spawns().map((args) => args.includes("-cache-key"))).toEqual([
      true,
      false,
      false,
    ]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("shares a rejection by base URL and model across provider aliases", async () => {
    const { review, spawns } = setup("reject");
    const whipConfig: WhipConfig = {
      provider: {
        name: "primary",
        baseUrl: "https://primary.example/v1",
        apiKeyEnv: "PRIMARY_API_KEY",
      },
      providers: [
        {
          name: "secondary",
          baseUrl: "https://secondary.example/v1",
          apiKeyEnv: "SECONDARY_API_KEY",
        },
        {
          name: "alias",
          baseUrl: "https://secondary.example/v1",
          apiKeyEnv: "SECONDARY_API_KEY",
        },
      ],
      models: ["test-model"],
    };

    await review({ model: "secondary:test-model", whipConfig });
    await review({ model: "alias:test-model", whipConfig });
    await review({ whipConfig });
    await review({ model: "secondary:other-model", whipConfig });

    expect(spawns().map((args) => args.includes("-cache-key"))).toEqual([
      true,
      false,
      false,
      true,
      false,
      true,
      false,
    ]);
  });

  it("does not memoize ambiguous gateway timeouts mentioning prompt_cache_key", async () => {
    const { review, spawns } = setup("gateway-timeout-with-key");
    expect(await review()).toBe("review");
    expect(await review()).toBe("review");
    expect(spawns().map((args) => args.includes("-cache-key"))).toEqual([
      true,
      false,
      true,
    ]);
  });

  it("keys omitted model against secondary defaultModel provider URL", async () => {
    const { review, spawns } = setup("reject");
    const whipConfig: WhipConfig = {
      provider: {
        name: "primary",
        baseUrl: "https://primary.example/v1",
        apiKeyEnv: "PRIMARY_API_KEY",
      },
      providers: [
        {
          name: "secondary",
          baseUrl: "https://secondary.example/v1",
          apiKeyEnv: "SECONDARY_API_KEY",
          models: ["sec-model"],
        },
      ],
      models: ["prim-model"],
      defaultModel: "sec-model",
    };

    await review({ model: undefined, whipConfig });
    await review({ model: "secondary:sec-model", whipConfig });
    expect(spawns().map((args) => args.includes("-cache-key"))).toEqual([
      true,
      false,
      false,
    ]);
  });

  it("bounds probe waits to each caller deadline instead of serializing timeouts", async () => {
    const { review } = setup("hang");
    const startedAt = Date.now();
    const settled = await Promise.allSettled([
      review({}, { timeoutMs: 120 }),
      review({}, { timeoutMs: 120 }),
      review({}, { timeoutMs: 120 }),
    ]);
    const elapsedMs = Date.now() - startedAt;
    expect(settled.every((r) => r.status === "rejected")).toBe(true);
    // Serialized timeouts would take >= 360ms; bounded waits finish near 120ms.
    expect(elapsedMs).toBeLessThan(280);
  });

  it("does not retry or poison cache when an error arrives after streaming activity", async () => {
    const { review, spawns, warn } = setup("late-error-with-key");
    await expect(review()).rejects.toThrow(/prompt_cache_key/);
    // Must not have retried without -cache-key after streaming started.
    expect(spawns().map((args) => args.includes("-cache-key"))).toEqual([true]);
    expect(warn).not.toHaveBeenCalled();

    // Subsequent calls still treat the cache key as supported and succeed with -cache-key.
    expect(await review()).toBe("review");
    expect(spawns().map((args) => args.includes("-cache-key"))).toEqual([
      true,
      true,
    ]);
  });

  it("compacts >64-char cache keys so 64-char strict providers succeed on the first try", async () => {
    const { review, spawns, warn } = setup("max-cache-key-64");
    const longKey =
      "loupe/acme/monorepo/code/verify/minority/whip/gpt-5.6-luna:verify:0";
    expect(longKey.length).toBeGreaterThan(64);

    expect(await review({ cacheKey: longKey })).toBe("review");
    expect(spawns()).toHaveLength(1);
    const args = spawns()[0]!;
    const keyIdx = args.indexOf("-cache-key");
    expect(keyIdx).toBeGreaterThan(-1);
    expect(args[keyIdx + 1]?.length).toBe(64);
    expect(warn).not.toHaveBeenCalled();
  });

  it("redacts secrets (including WHIP_* custom apiKeyEnv) in the logged error when a provider rejects prompt_cache_key", async () => {
    const { review, warn } = setup("reject-secret");
    const whipConfig: WhipConfig = {
      provider: {
        name: "custom",
        baseUrl: "https://custom.example/v1",
        apiKeyEnv: "WHIP_PROVIDER_AUTH",
      },
      models: ["test-model"],
    };
    vi.stubEnv("WHIP_PROVIDER_AUTH", "sk-super-secret-123456");
    expect(
      await review({
        whipConfig,
        env: {
          FAKE_WHIP_MODE: "reject-secret",
        },
      }),
    ).toBe("review");
    expect(warn).toHaveBeenCalledTimes(1);
    const [, fields] = warn.mock.calls[0] as [string, { error?: string }];
    expect(fields?.error).toContain("prompt_cache_key");
    expect(fields?.error).not.toContain("sk-super-secret-123456");
    expect(fields?.error).toContain("[REDACTED]");
  });

  it("warns with reasoning and tool diagnostics when whip exits 0 with an empty reply", async () => {
    const { review, warn } = setup("empty-reply");
    expect(await review()).toBe("");
    expect(warn).toHaveBeenCalledWith("whip exited 0 with empty reply", {
      thinkingChars: "reasoning without visible text".length,
      toolCalls: 1,
      textChars: 0,
      sawDone: true,
    });
  });
});

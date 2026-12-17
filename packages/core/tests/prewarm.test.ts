import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  Harness,
  HarnessContext,
  HarnessPrewarmContext,
} from "@loupe/harness";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  buildSharedCacheKey,
  computeSharedPrefixHash,
  createPrefixPrewarmCoordinator,
  createReviewRunCache,
  prewarmSharedPrefixes,
  produceLocalReview,
  resolvePrewarmPrefix,
} from "../src/index";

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

const tempDirs: string[] = [];

function makeWorkdir(): string {
  const dir = mkdtempSync(join(tmpdir(), "loupe-prewarm-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("resolvePrewarmPrefix and buildSharedCacheKey", () => {
  it("defaults prewarmPrefix to true only when promptLayout is shared-prefix", () => {
    expect(resolvePrewarmPrefix(undefined, undefined)).toBe(false);
    expect(resolvePrewarmPrefix("legacy", undefined)).toBe(false);
    expect(resolvePrewarmPrefix("shared-prefix", undefined)).toBe(true);
    expect(resolvePrewarmPrefix("shared-prefix", false)).toBe(false);
    expect(resolvePrewarmPrefix("legacy", true)).toBe(true);
  });

  it("shares cache keys across reviewers and shards on the same (repo, headSha, model)", () => {
    const a = buildSharedCacheKey({
      repoKey: "owner/repo",
      headSha: "abcdef1234567890",
      model: "claude-opus-4-6",
    });
    const b = buildSharedCacheKey({
      repoKey: "owner/repo",
      headSha: "abcdef1234569999",
      model: "anthropic/claude-opus-4-6",
    });
    const otherModel = buildSharedCacheKey({
      repoKey: "owner/repo",
      headSha: "abcdef1234567890",
      model: "gpt-5.4",
    });
    const otherSha = buildSharedCacheKey({
      repoKey: "owner/repo",
      headSha: "1111111111112222",
      model: "claude-opus-4-6",
    });

    expect(a).toBe(b);
    expect(a).toBe("loupe/owner/repo/abcdef123456/anthropic/claude-opus-4-6");
    expect(otherModel).not.toBe(a);
    expect(otherSha).not.toBe(a);
  });

  it("computes deterministic sharedPrefixHash sensitive to system, shared user prefix, and agentic mode", () => {
    const h1 = computeSharedPrefixHash({
      systemPrompt: "sys",
      sharedUserPrefix: "shared",
      agentic: true,
    });
    const h2 = computeSharedPrefixHash({
      systemPrompt: "sys",
      sharedUserPrefix: "shared",
      agentic: true,
    });
    const hHeadless = computeSharedPrefixHash({
      systemPrompt: "sys",
      sharedUserPrefix: "shared",
      agentic: false,
    });
    const hDiff = computeSharedPrefixHash({
      systemPrompt: "sys",
      sharedUserPrefix: "shared-other",
      agentic: true,
    });

    expect(h1).toBe(h2);
    expect(h1).not.toBe(hHeadless);
    expect(h1).not.toBe(hDiff);
  });
});

describe("prewarmSharedPrefixes and PrefixPrewarmCoordinator", () => {
  it("fires at most once per unique (harness, model, sharedPrefixHash) when >= 2 sessions share it", async () => {
    const logger = makeLogger();
    const calls: string[] = [];

    await prewarmSharedPrefixes(
      [
        {
          harnessName: "pi",
          model: "claude-opus-4-6",
          sharedPrefixHash: "hash-a",
          prewarm: async () => {
            calls.push("a-1");
          },
        },
        {
          harnessName: "pi",
          model: "claude-opus-4-6",
          sharedPrefixHash: "hash-a",
          prewarm: async () => {
            calls.push("a-2");
          },
        },
        {
          harnessName: "pi",
          model: "gpt-5.4",
          sharedPrefixHash: "hash-a",
          prewarm: async () => {
            calls.push("other-model-single");
          },
        },
      ],
      { logger },
    );

    expect(calls).toEqual(["a-1"]);
  });

  it("skips pre-warm when fewer than 2 sessions share a prefix", async () => {
    const logger = makeLogger();
    const prewarm = vi.fn(async () => {});

    await prewarmSharedPrefixes(
      [
        {
          harnessName: "pi",
          model: "claude-opus-4-6",
          sharedPrefixHash: "hash-1",
          prewarm,
        },
        {
          harnessName: "pi",
          model: "claude-opus-4-6",
          sharedPrefixHash: "hash-2",
          prewarm,
        },
      ],
      { logger },
    );

    expect(prewarm).not.toHaveBeenCalled();
  });

  it("degrades gracefully when pre-warm throws or times out", async () => {
    const logger = makeLogger();
    const failPrewarm = vi.fn(async () => {
      throw new Error("provider 503");
    });
    const hangPrewarm = vi.fn(
      (signal: AbortSignal) =>
        new Promise<void>((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => reject(new Error("aborted on timeout")),
            { once: true },
          );
        }),
    );

    await expect(
      prewarmSharedPrefixes(
        [
          {
            harnessName: "pi",
            model: "model-a",
            sharedPrefixHash: "hash-fail",
            prewarm: failPrewarm,
          },
          {
            harnessName: "pi",
            model: "model-a",
            sharedPrefixHash: "hash-fail",
            prewarm: failPrewarm,
          },
          {
            harnessName: "pi",
            model: "model-b",
            sharedPrefixHash: "hash-hang",
            prewarm: hangPrewarm,
          },
          {
            harnessName: "pi",
            model: "model-b",
            sharedPrefixHash: "hash-hang",
            prewarm: hangPrewarm,
          },
        ],
        { logger, prewarmTimeoutMs: 30 },
      ),
    ).resolves.toBeUndefined();

    expect(failPrewarm).toHaveBeenCalledTimes(1);
    expect(hangPrewarm).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalled();
  });

  it("coordinates concurrent reviewers so one pre-warm finishes before either proceeds, and never deadlocks on leave()", async () => {
    const logger = makeLogger();
    const events: string[] = [];
    const coordinator = createPrefixPrewarmCoordinator(["r1", "r2", "r3"], {
      logger,
    });

    const prewarmSpy = vi.fn(async () => {
      events.push("prewarm-start");
      await new Promise((r) => setTimeout(r, 20));
      events.push("prewarm-end");
    });

    const p1 = coordinator
      .register("r1", [
        {
          harnessName: "pi",
          model: "claude-opus-4-6",
          sharedPrefixHash: "shared-pr-hash",
          prewarm: prewarmSpy,
        },
      ])
      .then(() => events.push("r1-go"));

    const p2 = coordinator
      .register("r2", [
        {
          harnessName: "pi",
          model: "claude-opus-4-6",
          sharedPrefixHash: "shared-pr-hash",
          prewarm: prewarmSpy,
        },
      ])
      .then(() => events.push("r2-go"));

    // r3 exits early (e.g. empty scope or error) without registering sessions.
    coordinator.leave("r3");

    await Promise.all([p1, p2]);

    expect(prewarmSpy).toHaveBeenCalledTimes(1);
    expect(events[0]).toBe("prewarm-start");
    expect(events[1]).toBe("prewarm-end");
    expect(events.slice(2).sort()).toEqual(["r1-go", "r2-go"]);
  });
});

describe("produceLocalReview shared-prefix and pre-warm integration", () => {
  function makeMockHarness(opts?: { readonly failPrewarm?: boolean }) {
    const reviewCalls: HarnessContext[] = [];
    const prewarmCalls: HarnessPrewarmContext[] = [];
    const order: string[] = [];

    const harness: Harness = {
      name: "pi",
      credentialKeys: [],
      available: async () => true,
      prewarm: async (ctx) => {
        prewarmCalls.push(ctx);
        order.push("prewarm");
        if (opts?.failPrewarm) {
          throw new Error("simulated prewarm outage");
        }
      },
      review: async (ctx) => {
        reviewCalls.push(ctx);
        order.push(`review:${ctx.cacheKey ?? "none"}`);
        return JSON.stringify({
          summary: "No issues found.",
          findings: [],
          concerns: [],
        });
      },
    };
    return { harness, reviewCalls, prewarmCalls, order };
  }

  it("shares cacheKey and prefix across concurrent reviewers via runCache.prewarmCoordinator and fires prewarm once", async () => {
    const workdir = makeWorkdir();
    writeFileSync(join(workdir, "a.ts"), "export const a = 1;\n");
    writeFileSync(join(workdir, "b.ts"), "export const b = 2;\n");

    const logger = makeLogger();
    const { harness, reviewCalls, prewarmCalls, order } = makeMockHarness();
    const coordinator = createPrefixPrewarmCoordinator(["0", "1"], { logger });
    const runCache = {
      ...createReviewRunCache(),
      prewarmCoordinator: coordinator,
    };

    const diff = {
      title: "local diff",
      description: "",
      baseRef: "main",
      headSha: "abcdef1234567890",
      headPaths: new Set(["a.ts", "b.ts"]),
      files: [
        { path: "a.ts", patch: "@@ -1,1 +1,2 @@\n+export const a = 1;\n" },
        { path: "b.ts", patch: "@@ -1,1 +1,2 @@\n+export const b = 2;\n" },
      ],
    };

    try {
      await Promise.all([
        produceLocalReview({
          diff,
          harness,
          harnessEnv: {},
          conventionPaths: [],
          workdir,
          model: "claude-opus-4-6",
          reviewerName: "code",
          guidance: "Check logic bugs.",
          profile: "chill",
          verify: false,
          hotspots: false,
          promptLayout: "shared-prefix",
          prewarmParticipantId: "0",
          runCache,
          logger,
        }),
        produceLocalReview({
          diff,
          harness,
          harnessEnv: {},
          conventionPaths: [],
          workdir,
          model: "claude-opus-4-6",
          reviewerName: "side-effects",
          guidance: "Check I/O and resource leaks.",
          profile: "quiet",
          verify: false,
          hotspots: false,
          promptLayout: "shared-prefix",
          prewarmParticipantId: "1",
          runCache,
          logger,
        }),
      ]);
    } finally {
      runCache.dispose?.();
    }

    expect(prewarmCalls).toHaveLength(1);
    expect(reviewCalls).toHaveLength(2);
    expect(order[0]).toBe("prewarm");

    const [callA, callB] = reviewCalls;
    expect(callA!.cacheKey).toBe(callB!.cacheKey);
    expect(callA!.sharedCacheKey).toBe(true);
    expect(callB!.sharedCacheKey).toBe(true);
    expect(callA!.systemPrompt).toBe(callB!.systemPrompt);
    expect(callA!.sharedUserPrefixLength).toBeGreaterThan(0);
    expect(callA!.sharedUserPrefixLength).toBe(callB!.sharedUserPrefixLength);
    expect(callA!.userPrompt.slice(0, callA!.sharedUserPrefixLength!)).toBe(
      callB!.userPrompt.slice(0, callB!.sharedUserPrefixLength!),
    );
    expect(prewarmCalls[0]!.systemPrompt).toBe(callA!.systemPrompt);
    expect(prewarmCalls[0]!.sharedUserPrefix).toBe(
      callA!.userPrompt.slice(0, callA!.sharedUserPrefixLength!),
    );
    expect(prewarmCalls[0]!.cacheKey).toBe(callA!.cacheKey);
  });

  it("fires prewarm once before parallel shard fan-out and still succeeds when prewarm throws", async () => {
    const workdir = makeWorkdir();
    writeFileSync(join(workdir, "f1.ts"), "export const x1 = 1;\n");
    writeFileSync(join(workdir, "f2.ts"), "export const x2 = 2;\n");

    const logger = makeLogger();
    const { harness, reviewCalls, prewarmCalls, order } = makeMockHarness({
      failPrewarm: true,
    });
    const diff = {
      title: "local sharded diff",
      description: "",
      baseRef: "main",
      headSha: "1234567890abcdef",
      headPaths: new Set(["f1.ts", "f2.ts"]),
      files: [
        { path: "f1.ts", patch: "@@ -1,1 +1,2 @@\n+export const x1 = 1;\n" },
        { path: "f2.ts", patch: "@@ -1,1 +1,2 @@\n+export const x2 = 2;\n" },
      ],
    };

    const produced = await produceLocalReview({
      diff,
      harness,
      harnessEnv: {},
      conventionPaths: [],
      workdir,
      model: "claude-opus-4-6",
      reviewerName: "code",
      verify: false,
      hotspots: false,
      promptLayout: "shared-prefix",
      sharding: { maxFiles: 1, maxDiffChars: 10_000, maxShards: 4 },
      logger,
    });

    expect(produced.inline).toHaveLength(0);
    expect(prewarmCalls).toHaveLength(1);
    expect(reviewCalls).toHaveLength(2);
    expect(order[0]).toBe("prewarm");
    expect(reviewCalls[0]!.cacheKey).toBe(reviewCalls[1]!.cacheKey);
    expect(reviewCalls[0]!.systemPrompt).toBe(reviewCalls[1]!.systemPrompt);
    expect(
      reviewCalls[0]!.userPrompt.slice(
        0,
        reviewCalls[0]!.sharedUserPrefixLength!,
      ),
    ).toBe(
      reviewCalls[1]!.userPrompt.slice(
        0,
        reviewCalls[1]!.sharedUserPrefixLength!,
      ),
    );
    expect(logger.warn).toHaveBeenCalled();
  });

  it("keeps legacy cacheKey fragmentation and skips prewarm when promptLayout is legacy", async () => {
    const workdir = makeWorkdir();
    writeFileSync(join(workdir, "f1.ts"), "export const x1 = 1;\n");
    writeFileSync(join(workdir, "f2.ts"), "export const x2 = 2;\n");

    const logger = makeLogger();
    const { harness, reviewCalls, prewarmCalls } = makeMockHarness();
    const diff = {
      title: "local sharded diff",
      description: "",
      baseRef: "main",
      headSha: "1234567890abcdef",
      headPaths: new Set(["f1.ts", "f2.ts"]),
      files: [
        { path: "f1.ts", patch: "@@ -1,1 +1,2 @@\n+export const x1 = 1;\n" },
        { path: "f2.ts", patch: "@@ -1,1 +1,2 @@\n+export const x2 = 2;\n" },
      ],
    };

    await produceLocalReview({
      diff,
      harness,
      harnessEnv: {},
      conventionPaths: [],
      workdir,
      model: "claude-opus-4-6",
      reviewerName: "code",
      verify: false,
      hotspots: false,
      promptLayout: "legacy",
      sharding: { maxFiles: 1, maxDiffChars: 10_000, maxShards: 4 },
      logger,
    });

    expect(prewarmCalls).toHaveLength(0);
    expect(reviewCalls).toHaveLength(2);
    expect(reviewCalls[0]!.cacheKey).not.toBe(reviewCalls[1]!.cacheKey);
    expect(reviewCalls[0]!.sharedCacheKey).toBeUndefined();
    expect(reviewCalls[0]!.sharedUserPrefixLength).toBeUndefined();
  });
});

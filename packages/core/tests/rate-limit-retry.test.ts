import { describe, expect, it, vi } from "vitest";

import { HarnessError } from "@loupe/harness";
import type { Logger } from "@loupe/logger";

import { makeOctokit, withRateLimitRetry } from "../src/index";

const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => silentLogger,
};

const noSleep = () => Promise.resolve();

describe("withRateLimitRetry", () => {
  it("retries a rate-limit error with exponential backoff, then succeeds", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const out = await withRateLimitRetry(
      () => {
        calls++;
        if (calls < 3)
          return Promise.reject(
            new HarnessError("429 rate limit", "rate-limit"),
          );
        return Promise.resolve("ok");
      },
      { baseMs: 1000, sleep: (ms) => (sleeps.push(ms), Promise.resolve()) },
    );
    expect(out).toBe("ok");
    expect(calls).toBe(3);
    expect(sleeps).toEqual([1000, 2000]); // 1000*2^0, 1000*2^1
  });

  it("does NOT retry a quota error", async () => {
    let calls = 0;
    await expect(
      withRateLimitRetry(
        () => {
          calls++;
          return Promise.reject(new HarnessError("402 insufficient", "quota"));
        },
        { sleep: noSleep },
      ),
    ).rejects.toThrow("402 insufficient");
    expect(calls).toBe(1);
  });

  it("gives up after the retry budget and throws the last error", async () => {
    let calls = 0;
    await expect(
      withRateLimitRetry(
        () => {
          calls++;
          return Promise.reject(new HarnessError("429", "rate-limit"));
        },
        { retries: 2, sleep: noSleep },
      ),
    ).rejects.toBeInstanceOf(HarnessError);
    expect(calls).toBe(3); // initial + 2 retries
  });

  it("honors a parseable Retry-After hint over the exponential default", async () => {
    const sleeps: number[] = [];
    let calls = 0;
    await withRateLimitRetry(
      () => {
        calls++;
        if (calls < 2)
          return Promise.reject(
            new HarnessError("rate limited, retry after 7s", "rate-limit"),
          );
        return Promise.resolve("done");
      },
      { baseMs: 1000, sleep: (ms) => (sleeps.push(ms), Promise.resolve()) },
    );
    expect(sleeps).toEqual([7000]);
  });

  it("does not retry a plain (non-HarnessError) failure", async () => {
    const spy = vi.fn(() => Promise.reject(new Error("boom")));
    await expect(withRateLimitRetry(spy, { sleep: noSleep })).rejects.toThrow(
      "boom",
    );
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("aborts immediately during backoff sleep when AbortSignal aborts", async () => {
    const controller = new AbortController();
    let calls = 0;
    const started = Date.now();
    const pending = withRateLimitRetry(
      () => {
        calls++;
        setTimeout(() => controller.abort(new Error("cancelled")), 10);
        return Promise.reject(new HarnessError("429 rate limit", "rate-limit"));
      },
      { retries: 2, baseMs: 60_000, signal: controller.signal },
    );
    await expect(pending).rejects.toThrow(/cancelled|Aborted/);
    expect(calls).toBe(1);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("rejects immediately without calling fn when AbortSignal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort(new Error("already aborted"));
    const spy = vi.fn(() => Promise.resolve("ok"));
    await expect(
      withRateLimitRetry(spy, { signal: controller.signal }),
    ).rejects.toThrow(/already aborted|Aborted/);
    expect(spy).toHaveBeenCalledTimes(0);
  });
});

describe("makeOctokit throttling + retry", () => {
  it("does not re-issue a 429 declined by plugin-throttling", async () => {
    let calls = 0;
    const octokit = makeOctokit("tok", silentLogger);
    await expect(
      octokit.request("GET /repos/{owner}/{repo}", {
        owner: "context-labs",
        repo: "loupe",
        request: {
          fetch: async () => {
            calls++;
            return new Response(
              JSON.stringify({ message: "API rate limit exceeded" }),
              {
                status: 429,
                headers: {
                  "content-type": "application/json",
                  "retry-after": "120",
                  "x-ratelimit-remaining": "0",
                  "x-ratelimit-reset": String(
                    Math.floor(Date.now() / 1000) + 120,
                  ),
                },
              },
            );
          },
        },
      }),
    ).rejects.toMatchObject({ status: 429 });
    expect(calls).toBe(1);
  });
});

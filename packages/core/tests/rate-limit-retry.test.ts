import { describe, expect, it, vi } from "vitest";

import { HarnessError } from "@loupe/harness";
import type { Logger } from "@loupe/logger";

import {
  makeOctokit,
  replyToReviewComment,
  resolveReviewThread,
  submitRequestChangesReview,
  updateReviewComment,
  upsertCombinedSummary,
  withRateLimitRetry,
} from "../src/index";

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
  it.each([
    { status: 503, message: "Service unavailable", graphql: false },
    { status: 429, message: "API rate limit exceeded", graphql: false },
    { status: 403, message: "Secondary rate limit", graphql: true },
  ])(
    "cancels a mutation during $status backoff",
    async ({ status, message, graphql }) => {
      // Octokit's shared limiter retains timestamps across clients.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const controller = new AbortController();
        const reason = new Error("review cancelled");
        const octokit = makeOctokit("tok", silentLogger);
        const fetch = vi.fn(async (_url: string, _init: RequestInit) => {
          setTimeout(() => controller.abort(reason), 50);
          return Response.json(
            { message },
            {
              status,
              headers: {
                "retry-after": "1",
                "x-ratelimit-remaining": "0",
                "x-ratelimit-reset": String(Math.ceil(Date.now() / 1000) + 1),
              },
            },
          );
        });
        octokit.hook.before("request", (options) => {
          options.request.fetch = fetch;
        });
        const write = graphql
          ? resolveReviewThread(octokit, "thread", controller.signal)
          : updateReviewComment(
              octokit,
              { owner: "acme", repo: "app", pull_number: 1 },
              2,
              "updated",
              controller.signal,
            );
        const result = write.catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(fetch.mock.calls[0]?.[1].signal).toBe(controller.signal);
        expect(await result).toBe(reason);
      } finally {
        vi.useRealTimers();
      }
    },
  );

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

  it("retries a short 429 on submitRequestChangesReview while admitMutation stays true, and blocks throttled replay if admitMutation flips false during backoff", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const ref = { owner: "acme", repo: "app", pull_number: 7 };
      const headSha = "a".repeat(40);

      // Case 1: admitMutation stays true -> 429 is retried and succeeds.
      let okAttempts = 0;
      const octokitOk = makeOctokit("tok", silentLogger);
      const fetchOk = vi.fn(async () => {
        okAttempts += 1;
        if (okAttempts === 1) {
          return Response.json(
            { message: "API rate limit exceeded" },
            {
              status: 429,
              headers: {
                "retry-after": "1",
                "x-ratelimit-remaining": "0",
                "x-ratelimit-reset": String(Math.ceil(Date.now() / 1000) + 1),
              },
            },
          );
        }
        return Response.json({ id: 901 }, { status: 200 });
      });
      octokitOk.hook.before("request", (options) => {
        options.request.fetch = fetchOk;
      });
      const createdIds: number[] = [];
      const retryPromise = submitRequestChangesReview(
        octokitOk,
        ref,
        headSha,
        "blocker body",
        silentLogger,
        (id) => createdIds.push(id),
        undefined,
        undefined,
        () => true,
      );
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await retryPromise).toBe(true);
      expect(fetchOk).toHaveBeenCalledTimes(2);
      expect(createdIds).toEqual([901]);

      // Case 2: admitMutation flips false during 429 retry-after wait while writeSignal stays live -> replay is blocked before fetch.
      let admitted = true;
      const writeController = new AbortController();
      const octokitBlocked = makeOctokit("tok", silentLogger);
      const fetchBlocked = vi.fn(async () => {
        setTimeout(() => {
          admitted = false;
        }, 50);
        return Response.json(
          { message: "API rate limit exceeded" },
          {
            status: 429,
            headers: {
              "retry-after": "1",
              "x-ratelimit-remaining": "0",
              "x-ratelimit-reset": String(Math.ceil(Date.now() / 1000) + 1),
            },
          },
        );
      });
      octokitBlocked.hook.before("request", (options) => {
        options.request.fetch = fetchBlocked;
      });
      const blockedPromise = submitRequestChangesReview(
        octokitBlocked,
        ref,
        headSha,
        "blocker body",
        silentLogger,
        undefined,
        undefined,
        writeController.signal,
        () => admitted,
      );
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await blockedPromise).toBe(false);
      expect(fetchBlocked).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("blocks throttled thread reply and combined summary retries with AbortError when admission flips false during backoff", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const ref = { owner: "acme", repo: "app", pull_number: 7 };
      const writeController = new AbortController();

      // Thread reply throttled replay throws AbortError when admitMutation flips false during backoff.
      let replyAdmitted = true;
      const octokitReply = makeOctokit("tok", silentLogger);
      const fetchReply = vi.fn(async () => {
        setTimeout(() => {
          replyAdmitted = false;
        }, 50);
        return Response.json(
          { message: "API rate limit exceeded" },
          {
            status: 429,
            headers: {
              "retry-after": "1",
              "x-ratelimit-remaining": "0",
              "x-ratelimit-reset": String(Math.ceil(Date.now() / 1000) + 1),
            },
          },
        );
      });
      octokitReply.hook.before("request", (options) => {
        options.request.fetch = fetchReply;
      });
      const replyErr = replyToReviewComment(
        octokitReply,
        ref,
        42,
        "Verified fixed",
        writeController.signal,
        { admitMutation: () => replyAdmitted },
      ).catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(60_000);
      const caughtReplyErr = await replyErr;
      expect(caughtReplyErr).toBeInstanceOf(Error);
      expect((caughtReplyErr as Error).name).toBe("AbortError");
      expect(fetchReply).toHaveBeenCalledTimes(1);

      // upsertCombinedSummary re-checks admitMutation("summary") on 429 retry and blocks replay when stale.
      let summaryAdmitted = true;
      let summaryChecks = 0;
      const octokitSummary = makeOctokit("tok", silentLogger);
      const fetchSummary = vi.fn(async (url: string, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "GET" && url.includes("/user")) {
          return Response.json({ login: "loupe[bot]" }, { status: 200 });
        }
        if (method === "GET" && url.includes("/comments")) {
          return Response.json([], { status: 200 });
        }
        setTimeout(() => {
          summaryAdmitted = false;
        }, 50);
        return Response.json(
          { message: "API rate limit exceeded" },
          {
            status: 429,
            headers: {
              "retry-after": "1",
              "x-ratelimit-remaining": "0",
              "x-ratelimit-reset": String(Math.ceil(Date.now() / 1000) + 1),
            },
          },
        );
      });
      octokitSummary.hook.before("request", (options) => {
        options.request.fetch = fetchSummary;
      });
      const summaryErr = upsertCombinedSummary(
        octokitSummary,
        ref,
        "## Summary",
        {
          signal: writeController.signal,
          admitMutation: async () => {
            summaryChecks += 1;
            return summaryAdmitted;
          },
        },
      ).catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(60_000);
      const caughtSummaryErr = await summaryErr;
      expect(caughtSummaryErr).toBeInstanceOf(Error);
      expect((caughtSummaryErr as Error).name).toBe("AbortError");
      expect(summaryChecks).toBe(2); // Once before POST, once on throttled retry.
      const summaryPosts = fetchSummary.mock.calls.filter(
        ([, init]) => (init?.method ?? "GET").toUpperCase() === "POST",
      );
      expect(summaryPosts).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

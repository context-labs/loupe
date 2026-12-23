import type { Logger } from "@loupe/logger";
import type { Octokit } from "@octokit/rest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createPrWatcher, type PrWatcherEvent } from "../src/pr-watcher";

const HEAD_1 = "1".repeat(40);
const HEAD_2 = "2".repeat(40);
const REF = { owner: "acme", repo: "app", pull_number: 42 };

function makeLogger(): Logger {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(),
  } as unknown as Logger;
}

describe("createPrWatcher", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends If-None-Match after caching ETag and treats 304 (resolved or thrown) as fresh", async () => {
    const get = vi
      .fn()
      .mockResolvedValueOnce({
        status: 200,
        headers: { etag: 'W/"abc123"' },
        data: { state: "open", merged: false, head: { sha: HEAD_1 } },
      })
      .mockResolvedValueOnce({
        status: 304,
        headers: { etag: 'W/"abc123"' },
      })
      .mockRejectedValueOnce(
        Object.assign(new Error("Not Modified"), {
          status: 304,
          response: { headers: { etag: 'W/"def456"' } },
        }),
      )
      .mockResolvedValueOnce({
        status: 200,
        headers: { etag: 'W/"def456"' },
        data: { state: "open", merged: false, head: { sha: HEAD_1 } },
      });

    const onTerminate = vi.fn();
    const watcher = createPrWatcher({
      octokit: { pulls: { get } } as unknown as Octokit,
      ref: REF,
      runHeadSha: HEAD_1,
      pollIntervalMs: 1_000,
      jitterFn: () => 0,
      logger: makeLogger(),
      onTerminate,
    });

    watcher.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(get).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0]?.[0]).not.toHaveProperty("headers");
    expect(watcher.freshness).toBe("fresh");

    await vi.advanceTimersByTimeAsync(1_000);
    expect(get).toHaveBeenCalledTimes(2);
    expect(get.mock.calls[1]?.[0]).toMatchObject({
      headers: { "If-None-Match": 'W/"abc123"' },
    });
    expect(watcher.freshness).toBe("fresh");

    await vi.advanceTimersByTimeAsync(1_000);
    expect(get).toHaveBeenCalledTimes(3);
    expect(watcher.freshness).toBe("fresh");

    await vi.advanceTimersByTimeAsync(1_000);
    expect(get).toHaveBeenCalledTimes(4);
    expect(get.mock.calls[3]?.[0]).toMatchObject({
      headers: { "If-None-Match": 'W/"def456"' },
    });
    expect(onTerminate).not.toHaveBeenCalled();

    watcher.stop();
  });

  it("requires 2 consecutive mismatched reads before irreversibly latching head-moved", async () => {
    const get = vi
      .fn()
      // 1st poll: transient glitch returns HEAD_2 -> streak=1, freshness="unknown", no latch
      .mockResolvedValueOnce({
        status: 200,
        headers: { etag: 'W/"e1"' },
        data: { state: "open", merged: false, head: { sha: HEAD_2 } },
      })
      // Confirming read 2s later returns HEAD_1 -> glitch cleared, streak reset, freshness="fresh"
      .mockResolvedValueOnce({
        status: 200,
        headers: { etag: 'W/"e2"' },
        data: { state: "open", merged: false, head: { sha: HEAD_1 } },
      })
      // Next poll sees real push to HEAD_2 -> streak=1, freshness="unknown"
      .mockResolvedValueOnce({
        status: 200,
        headers: { etag: 'W/"e3"' },
        data: { state: "open", merged: false, head: { sha: HEAD_2 } },
      })
      // Confirming read 2s later omits If-None-Match and confirms HEAD_2 -> latches head-moved
      .mockResolvedValueOnce({
        status: 200,
        headers: { etag: 'W/"e4"' },
        data: { state: "open", merged: false, head: { sha: HEAD_2 } },
      });

    const events: PrWatcherEvent[] = [];
    const watcher = createPrWatcher({
      octokit: { pulls: { get } } as unknown as Octokit,
      ref: REF,
      runHeadSha: HEAD_1,
      pollIntervalMs: 5_000,
      confirmDelayMs: 2_000,
      jitterFn: () => 0,
      logger: makeLogger(),
      onTerminate: (ev) => events.push(ev),
    });

    watcher.start();
    // 1st read: glitch
    await vi.advanceTimersByTimeAsync(5_000);
    expect(get).toHaveBeenCalledTimes(1);
    expect(events).toEqual([]);
    expect(watcher.freshness).toBe("unknown");
    expect(watcher.terminatedReason).toBeNull();

    // Confirming read (2s later): back to HEAD_1 -> resets streak, omits If-None-Match
    await vi.advanceTimersByTimeAsync(2_000);
    expect(get).toHaveBeenCalledTimes(2);
    expect(get.mock.calls[1]?.[0]).not.toHaveProperty("headers");
    expect(events).toEqual([]);
    expect(watcher.freshness).toBe("fresh");

    // Next scheduled read (5s later): real push to HEAD_2
    await vi.advanceTimersByTimeAsync(5_000);
    expect(get).toHaveBeenCalledTimes(3);
    expect(events).toEqual([]);
    expect(watcher.freshness).toBe("unknown");

    // Confirming read (2s later): confirms HEAD_2 -> irreversible latch!
    await vi.advanceTimersByTimeAsync(2_000);
    expect(get).toHaveBeenCalledTimes(4);
    expect(get.mock.calls[3]?.[0]).not.toHaveProperty("headers");
    expect(events).toEqual([
      {
        reason: "head-moved",
        observedHeadSha: HEAD_2,
        prState: "open",
        merged: false,
      },
    ]);
    expect(watcher.terminatedReason).toBe("head-moved");
    expect(watcher.freshness).toBe("head-moved");

    // No further polling occurs after latching.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(get).toHaveBeenCalledTimes(4);
  });

  it("never caches an ETag from a mismatched head read (prevents 304 on retry after confirm error)", async () => {
    const get = vi
      .fn()
      // Initial healthy poll caches H1 ETag
      .mockResolvedValueOnce({
        status: 200,
        headers: { etag: 'W/"h1"' },
        data: { state: "open", merged: false, head: { sha: HEAD_1 } },
      })
      // 1st mismatch sees HEAD_2 with a new ETag -> must NOT cache W/"h2"
      .mockResolvedValueOnce({
        status: 200,
        headers: { etag: 'W/"h2"' },
        data: { state: "open", merged: false, head: { sha: HEAD_2 } },
      })
      // Confirmation read transiently fails (502) -> streak resets to 0
      .mockRejectedValueOnce(Object.assign(new Error("502"), { status: 502 }))
      // Next scheduled poll must NOT send If-None-Match: W/"h2" (which would 304!)
      .mockResolvedValueOnce({
        status: 200,
        headers: { etag: 'W/"h2"' },
        data: { state: "open", merged: false, head: { sha: HEAD_2 } },
      })
      // Confirmation read succeeds -> latches head-moved
      .mockResolvedValueOnce({
        status: 200,
        headers: { etag: 'W/"h2"' },
        data: { state: "open", merged: false, head: { sha: HEAD_2 } },
      });

    const events: PrWatcherEvent[] = [];
    const watcher = createPrWatcher({
      octokit: { pulls: { get } } as unknown as Octokit,
      ref: REF,
      runHeadSha: HEAD_1,
      pollIntervalMs: 5_000,
      confirmDelayMs: 2_000,
      jitterFn: () => 0,
      logger: makeLogger(),
      onTerminate: (ev) => events.push(ev),
    });

    watcher.start();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(watcher.freshness).toBe("fresh");

    // 1st mismatch read sends H1 ETag and gets HEAD_2
    await vi.advanceTimersByTimeAsync(5_000);
    expect(get.mock.calls[1]?.[0]).toMatchObject({
      headers: { "If-None-Match": 'W/"h1"' },
    });
    expect(watcher.freshness).toBe("unknown");

    // Confirm read fails with 502
    await vi.advanceTimersByTimeAsync(2_000);
    expect(get.mock.calls[2]?.[0]).not.toHaveProperty("headers");
    expect(watcher.freshness).toBe("unknown");

    // Next regular poll MUST omit If-None-Match so it cannot get a stale 304 for HEAD_2!
    await vi.advanceTimersByTimeAsync(5_000);
    expect(get.mock.calls[3]?.[0]).not.toHaveProperty("headers");
    expect(events).toEqual([]);

    // Confirm read latches head-moved
    await vi.advanceTimersByTimeAsync(2_000);
    expect(events).toHaveLength(1);
    expect(events[0]?.reason).toBe("head-moved");
  });

  it("latches pr-closed immediately on the first read when state !== open or merged === true", async () => {
    for (const payload of [
      { state: "closed", merged: false, head: { sha: HEAD_1 } },
      { state: "open", merged: true, head: { sha: HEAD_1 } },
    ]) {
      const get = vi.fn().mockResolvedValueOnce({
        status: 200,
        data: payload,
      });
      const onTerminate = vi.fn();
      const watcher = createPrWatcher({
        octokit: { pulls: { get } } as unknown as Octokit,
        ref: REF,
        runHeadSha: HEAD_1,
        pollIntervalMs: 1_000,
        jitterFn: () => 0,
        logger: makeLogger(),
        onTerminate,
      });

      watcher.start();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(get).toHaveBeenCalledTimes(1);
      expect(onTerminate).toHaveBeenCalledTimes(1);
      expect(onTerminate).toHaveBeenCalledWith(
        expect.objectContaining({ reason: "pr-closed" }),
      );
      expect(watcher.terminatedReason).toBe("pr-closed");
      expect(watcher.freshness).toBe("pr-closed");
    }
  });

  it("backs off exponentially on 429/403 (honoring Retry-After) and leaves freshness unknown on errors", async () => {
    const get = vi
      .fn()
      // 1st poll: 429 with Retry-After: 4 -> waits >= 4000ms (exp backoff is 2000ms)
      .mockRejectedValueOnce(
        Object.assign(new Error("rate limited"), {
          status: 429,
          response: { headers: { "retry-after": "4" } },
        }),
      )
      // 2nd poll: 403 without Retry-After -> backoffLevel=2 -> 1000 * 2^2 = 4000ms
      .mockRejectedValueOnce(Object.assign(new Error("abuse"), { status: 403 }))
      // 3rd poll: generic 500 -> freshness stays unknown, resumes normal interval
      .mockRejectedValueOnce(Object.assign(new Error("500"), { status: 500 }))
      // 4th poll: healthy 200 -> restores freshness="fresh"
      .mockResolvedValueOnce({
        status: 200,
        data: { state: "open", merged: false, head: { sha: HEAD_1 } },
      });

    const onTerminate = vi.fn();
    const watcher = createPrWatcher({
      octokit: { pulls: { get } } as unknown as Octokit,
      ref: REF,
      runHeadSha: HEAD_1,
      pollIntervalMs: 1_000,
      jitterFn: () => 0,
      logger: makeLogger(),
      onTerminate,
    });

    watcher.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(get).toHaveBeenCalledTimes(1);
    expect(watcher.freshness).toBe("unknown");

    // 3999ms later: still waiting for 4s Retry-After
    await vi.advanceTimersByTimeAsync(3_999);
    expect(get).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(get).toHaveBeenCalledTimes(2);
    expect(watcher.freshness).toBe("unknown");

    // 4000ms exponential backoff on 403
    await vi.advanceTimersByTimeAsync(3_999);
    expect(get).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(get).toHaveBeenCalledTimes(3);
    expect(watcher.freshness).toBe("unknown");

    // Normal 1000ms retry after generic 500
    await vi.advanceTimersByTimeAsync(1_000);
    expect(get).toHaveBeenCalledTimes(4);
    expect(watcher.freshness).toBe("fresh");
    expect(onTerminate).not.toHaveBeenCalled();

    watcher.stop();
  });

  it("stop() aborts in-flight requests and cancels pending timers cleanly", async () => {
    let capturedSignal: AbortSignal | undefined;
    const get = vi.fn(
      (params: { request?: { signal?: AbortSignal } }) =>
        new Promise((_resolve, reject) => {
          capturedSignal = params.request?.signal;
          capturedSignal?.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        }),
    );
    const onTerminate = vi.fn();
    const watcher = createPrWatcher({
      octokit: { pulls: { get } } as unknown as Octokit,
      ref: REF,
      runHeadSha: HEAD_1,
      pollIntervalMs: 1_000,
      jitterFn: () => 0,
      logger: makeLogger(),
      onTerminate,
    });

    watcher.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(get).toHaveBeenCalledTimes(1);
    expect(capturedSignal?.aborted).toBe(false);

    watcher.stop();
    expect(capturedSignal?.aborted).toBe(true);
    expect(onTerminate).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(10_000);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("does not poll when pollIntervalMs <= 0", async () => {
    const get = vi.fn();
    const watcher = createPrWatcher({
      octokit: { pulls: { get } } as unknown as Octokit,
      ref: REF,
      runHeadSha: HEAD_1,
      pollIntervalMs: 0,
      logger: makeLogger(),
      onTerminate: vi.fn(),
    });
    watcher.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(get).not.toHaveBeenCalled();
  });

  it("honors Retry-After above maxBackoffMs and never backs off below pollIntervalMs", async () => {
    const get = vi
      .fn()
      // 1st poll: 429 with Retry-After: 600 (600s > default 120s maxBackoffMs)
      .mockRejectedValueOnce(
        Object.assign(new Error("rate limited"), {
          status: 429,
          response: { headers: { "retry-after": "600" } },
        }),
      )
      // 2nd poll: 403 without Retry-After when pollIntervalMs=300_000 (> maxBackoffMs=120_000)
      .mockRejectedValueOnce(Object.assign(new Error("abuse"), { status: 403 }))
      .mockResolvedValueOnce({
        status: 200,
        data: { state: "open", merged: false, head: { sha: HEAD_1 } },
      });

    const watcher = createPrWatcher({
      octokit: { pulls: { get } } as unknown as Octokit,
      ref: REF,
      runHeadSha: HEAD_1,
      pollIntervalMs: 300_000,
      maxBackoffMs: 120_000,
      jitterFn: () => 0,
      logger: makeLogger(),
      onTerminate: vi.fn(),
    });
    watcher.start();

    await vi.advanceTimersByTimeAsync(300_000);
    expect(get).toHaveBeenCalledTimes(1);

    // Must NOT retry after 120s (maxBackoffMs) or 300s; must wait full 600s Retry-After.
    await vi.advanceTimersByTimeAsync(599_999);
    expect(get).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(get).toHaveBeenCalledTimes(2);

    // Next 403 without Retry-After must wait at least pollIntervalMs (300s), not 120s.
    await vi.advanceTimersByTimeAsync(299_999);
    expect(get).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(get).toHaveBeenCalledTimes(3);
  });
});

import type { PullRef } from "@loupe/core";
import type { Logger } from "@loupe/logger";
import type { Octokit } from "@octokit/rest";

export type TerminationReason = "head-moved" | "pr-closed" | "signal";

export type WatcherTerminationReason = "head-moved" | "pr-closed";

export type WatcherFreshness = "fresh" | "unknown" | "head-moved" | "pr-closed";

export type PrWatcherEvent = {
  readonly reason: WatcherTerminationReason;
  readonly observedHeadSha?: string;
  readonly prState?: string;
  readonly merged?: boolean;
};

export type PrWatcherOptions = {
  readonly octokit: Octokit;
  readonly ref: PullRef;
  readonly runHeadSha: string;
  readonly pollIntervalMs: number;
  /** Delay between the first head-mismatch read and the confirming second read (default 2000ms). */
  readonly confirmDelayMs?: number;
  /** Maximum backoff delay on 403/429 secondary rate limits (default 120000ms). */
  readonly maxBackoffMs?: number;
  /** Injectable PRNG returning [0, 1) for deterministic jitter in tests. */
  readonly jitterFn?: () => number;
  readonly logger: Logger;
  readonly onTerminate: (event: PrWatcherEvent) => void;
};

export type PrWatcher = {
  start(): void;
  stop(): void;
  readonly freshness: WatcherFreshness;
  readonly terminatedReason: WatcherTerminationReason | null;
};

const DEFAULT_CONFIRM_DELAY_MS = 2_000;
const DEFAULT_MAX_BACKOFF_MS = 120_000;
const MAX_BACKOFF_EXPONENT = 6;

type PullGetResponse = {
  readonly status?: number;
  readonly headers?: Record<string, unknown>;
  readonly data?: {
    readonly state?: unknown;
    readonly merged?: unknown;
    readonly head?: { readonly sha?: unknown } | null;
  };
};

type PullsGetFn = (params: Record<string, unknown>) => Promise<PullGetResponse>;

function readStatus(err: unknown): number | undefined {
  if (!err || typeof err !== "object") return undefined;
  const status = (err as { status?: unknown }).status;
  return typeof status === "number" ? status : undefined;
}

function readHeader(
  headers: Record<string, unknown> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower && typeof v === "string" && v.trim() !== "") {
      return v.trim();
    }
  }
  return undefined;
}

function readErrorHeaders(err: unknown): Record<string, unknown> | undefined {
  if (!err || typeof err !== "object") return undefined;
  const response = (err as { response?: { headers?: unknown } }).response;
  if (response?.headers && typeof response.headers === "object") {
    return response.headers as Record<string, unknown>;
  }
  return undefined;
}

function parseRetryAfterMs(
  headers: Record<string, unknown> | undefined,
  maxBackoffMs: number,
): number | undefined {
  const raw = readHeader(headers, "retry-after");
  if (!raw) return undefined;
  const asSeconds = Number(raw);
  if (Number.isFinite(asSeconds) && asSeconds > 0) {
    return Math.min(maxBackoffMs, Math.ceil(asSeconds * 1_000));
  }
  const parsedDate = Date.parse(raw);
  if (Number.isFinite(parsedDate)) {
    const delta = parsedDate - Date.now();
    if (delta > 0) return Math.min(maxBackoffMs, delta);
  }
  return undefined;
}

/**
 * Proactive conditional-GET (`If-None-Match`) PR watcher anchored strictly to
 * `runHeadSha`. `304 Not Modified` responses cost zero primary GitHub API rate
 * limit.
 *
 * Rules:
 * - `state !== "open" || merged === true`: immediate irreversible `pr-closed`
 *   latch on the first read.
 * - `head.sha !== runHeadSha`: requires 2 consecutive mismatched reads
 *   (~2s apart) before irreversibly latching `head-moved`, avoiding GitHub
 *   eventual-consistency glitches while never reviving a superseded run even if
 *   the branch is later force-pushed back to `runHeadSha`.
 * - Poller errors leave freshness `"unknown"` and reset the mismatch streak so
 *   transient failures never spuriously supersede a run while allowing
 *   publication gates to fail closed when freshness is unknown.
 */
export function createPrWatcher(opts: PrWatcherOptions): PrWatcher {
  const { octokit, ref, runHeadSha, pollIntervalMs, logger, onTerminate } =
    opts;
  const confirmDelayMs = opts.confirmDelayMs ?? DEFAULT_CONFIRM_DELAY_MS;
  const maxBackoffMs = opts.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
  const jitterFn = opts.jitterFn ?? Math.random;

  let started = false;
  let stopped = false;
  let latchedReason: WatcherTerminationReason | null = null;
  let freshness: WatcherFreshness = "fresh";
  let lastEtag: string | undefined;
  let mismatchStreak = 0;
  let backoffLevel = 0;
  let pendingTimer: ReturnType<typeof setTimeout> | undefined;
  let inFlightController: AbortController | undefined;

  const clearPendingTimer = (): void => {
    if (pendingTimer !== undefined) {
      clearTimeout(pendingTimer);
      pendingTimer = undefined;
    }
  };

  const computeJitterMs = (baseMs: number): number => {
    const maxJitter = Math.min(1_000, Math.max(0, Math.floor(baseMs * 0.1)));
    if (maxJitter <= 0) return 0;
    const sample = Math.max(0, Math.min(0.999999, jitterFn()));
    return Math.floor(sample * maxJitter);
  };

  const scheduleNext = (delayMs: number, isConfirmRead: boolean): void => {
    if (stopped || latchedReason !== null) return;
    clearPendingTimer();
    const waitMs = Math.max(0, delayMs);
    pendingTimer = setTimeout(() => {
      pendingTimer = undefined;
      void pollOnce(isConfirmRead);
    }, waitMs);
    pendingTimer.unref?.();
  };

  const latch = (event: PrWatcherEvent): void => {
    if (latchedReason !== null) return;
    latchedReason = event.reason;
    freshness = event.reason;
    stopped = true;
    clearPendingTimer();
    inFlightController?.abort();
    inFlightController = undefined;
    onTerminate(event);
  };

  const getPullsGet = (): PullsGetFn | undefined => {
    const pulls = (
      octokit as unknown as { pulls?: { get?: PullsGetFn } } | undefined
    )?.pulls;
    return typeof pulls?.get === "function" ? pulls.get.bind(pulls) : undefined;
  };

  const pollOnce = async (isConfirmRead: boolean): Promise<void> => {
    if (stopped || latchedReason !== null) return;
    const pullsGet = getPullsGet();
    if (!pullsGet) return;

    const controller = new AbortController();
    inFlightController = controller;
    // Omit If-None-Match on the confirming 2nd read so GitHub returns an
    // authoritative 200 payload with current state, merged flag, and head SHA.
    const headers =
      !isConfirmRead && lastEtag ? { "If-None-Match": lastEtag } : undefined;

    try {
      const response = await pullsGet({
        owner: ref.owner,
        repo: ref.repo,
        pull_number: ref.pull_number,
        ...(headers ? { headers } : {}),
        request: { retries: 0, signal: controller.signal },
      });

      if (stopped || latchedReason !== null || controller.signal.aborted) {
        return;
      }

      if (response?.status === 304) {
        const etag = readHeader(response.headers, "etag");
        if (etag) lastEtag = etag;
        backoffLevel = 0;
        if (isConfirmRead) {
          mismatchStreak = 0;
          freshness = "unknown";
        } else {
          mismatchStreak = 0;
          freshness = "fresh";
        }
        scheduleNext(pollIntervalMs + computeJitterMs(pollIntervalMs), false);
        return;
      }

      const data = response?.data;
      const state = typeof data?.state === "string" ? data.state : undefined;
      const headSha =
        typeof data?.head?.sha === "string" ? data.head.sha : undefined;
      const merged = data?.merged === true;

      if (!state || !headSha) {
        lastEtag = undefined;
        mismatchStreak = 0;
        freshness = "unknown";
        logger.debug("PR watcher received malformed pull request payload");
        scheduleNext(pollIntervalMs + computeJitterMs(pollIntervalMs), false);
        return;
      }

      const etag = readHeader(response.headers, "etag");
      backoffLevel = 0;

      if (state !== "open" || merged) {
        lastEtag = undefined;
        logger.info("PR watcher detected closed or merged PR", {
          state,
          merged,
          observedHeadSha: headSha.slice(0, 9),
        });
        latch({
          reason: "pr-closed",
          observedHeadSha: headSha,
          prState: state,
          merged,
        });
        return;
      }

      if (headSha !== runHeadSha) {
        // Never cache a mismatched head's ETag: if the confirming read errors
        // and resets mismatchStreak, a cached H2 ETag would return 304 and
        // falsely mark the run fresh forever.
        lastEtag = undefined;
        mismatchStreak += 1;
        if (mismatchStreak >= 2) {
          logger.info("PR watcher confirmed PR head moved", {
            runHeadSha: runHeadSha.slice(0, 9),
            observedHeadSha: headSha.slice(0, 9),
          });
          latch({
            reason: "head-moved",
            observedHeadSha: headSha,
            prState: state,
            merged: false,
          });
          return;
        }
        // Hold freshness as unknown during the confirmation window so
        // concurrent publish attempts fail closed until confirmed.
        freshness = "unknown";
        logger.debug("PR watcher observed head mismatch; confirming", {
          runHeadSha: runHeadSha.slice(0, 9),
          observedHeadSha: headSha.slice(0, 9),
          confirmDelayMs,
        });
        scheduleNext(confirmDelayMs, true);
        return;
      }

      if (etag) lastEtag = etag;
      mismatchStreak = 0;
      freshness = "fresh";
      scheduleNext(pollIntervalMs + computeJitterMs(pollIntervalMs), false);
    } catch (err: unknown) {
      if (stopped || latchedReason !== null || controller.signal.aborted) {
        return;
      }
      const status = readStatus(err);
      if (status === 304) {
        const etag = readHeader(readErrorHeaders(err), "etag");
        if (etag) lastEtag = etag;
        backoffLevel = 0;
        mismatchStreak = 0;
        freshness = isConfirmRead ? "unknown" : "fresh";
        scheduleNext(pollIntervalMs + computeJitterMs(pollIntervalMs), false);
        return;
      }

      mismatchStreak = 0;
      freshness = "unknown";

      if (status === 403 || status === 429) {
        backoffLevel = Math.min(backoffLevel + 1, MAX_BACKOFF_EXPONENT);
        const expDelay = Math.max(
          pollIntervalMs,
          Math.min(maxBackoffMs, pollIntervalMs * Math.pow(2, backoffLevel)),
        );
        // Honor the server's Retry-After beyond the exponential cap (max 1h).
        const retryAfterMs = parseRetryAfterMs(
          readErrorHeaders(err),
          Math.max(maxBackoffMs, 3_600_000),
        );
        const nextDelay =
          Math.max(expDelay, retryAfterMs ?? 0) + computeJitterMs(expDelay);
        logger.warn("PR watcher hit GitHub rate limit; backing off", {
          status,
          backoffLevel,
          nextDelayMs: nextDelay,
        });
        scheduleNext(nextDelay, false);
        return;
      }

      logger.debug("PR watcher poll failed; marking freshness unknown", {
        status,
        error: err instanceof Error ? err.message : String(err),
      });
      scheduleNext(pollIntervalMs + computeJitterMs(pollIntervalMs), false);
    } finally {
      if (inFlightController === controller) {
        inFlightController = undefined;
      }
    }
  };

  return {
    start(): void {
      if (started || stopped || latchedReason !== null || pollIntervalMs <= 0) {
        return;
      }
      if (!getPullsGet()) return;
      started = true;
      scheduleNext(pollIntervalMs + computeJitterMs(pollIntervalMs), false);
    },
    stop(): void {
      if (stopped) return;
      stopped = true;
      clearPendingTimer();
      inFlightController?.abort();
      inFlightController = undefined;
    },
    get freshness(): WatcherFreshness {
      return freshness;
    },
    get terminatedReason(): WatcherTerminationReason | null {
      return latchedReason;
    },
  };
}

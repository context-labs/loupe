import { createHash } from "node:crypto";

import { HarnessError, type HarnessPrewarmResult } from "@loupe/harness";
import type { Logger } from "@loupe/logger";

const DEFAULT_BARRIER_TIMEOUT_MS = 5_000;
/**
 * Default bounded wait budget (ms) for a shared-prefix pre-warm to finish
 * writing the KV cache before parallel sibling legs/shards fan out.
 */
export const DEFAULT_PREWARM_WAIT_TIMEOUT_MS = 25_000;

/**
 * Deterministic SHA-256 digest of the cache-shared prompt prefix (`agentic`
 * tool-mode flag, effective `reasoning`, `systemPrompt`, and
 * `sharedUserPrefix`). Sessions with the same
 * `(harnessName, targetRoute, sharedPrefixHash)` can reuse a single KV prompt
 * cache write.
 */
export function computeSharedPrefixHash(parts: {
  readonly systemPrompt: string;
  readonly sharedUserPrefix: string;
  readonly agentic: boolean;
  readonly reasoning?: string;
}): string {
  return createHash("sha256")
    .update(parts.agentic ? "agentic" : "headless")
    .update("\0")
    .update(parts.reasoning?.trim() ?? "")
    .update("\0")
    .update(parts.systemPrompt)
    .update("\0")
    .update(parts.sharedUserPrefix)
    .digest("hex");
}

/**
 * Stable prompt-cache key shared across concurrent reviewers and shards under
 * `promptLayout: "shared-prefix"`, keyed by `(repo, headSha, targetRoute)`
 * instead of fragmenting by reviewer name or shard index. Preserves explicit
 * provider/gateway prefixes (or a harness-resolved `targetKey`) so direct and
 * gateway routes never collide.
 */
export function buildSharedCacheKey(opts: {
  readonly repoKey: string;
  readonly headSha: string;
  readonly model?: string;
  readonly targetKey?: string;
}): string {
  const shortSha = opts.headSha.trim().slice(0, 12) || "head";
  const route =
    opts.targetKey?.trim() || opts.model?.trim().toLowerCase() || "";
  const modelPart = route ? `/${route}` : "";
  return `loupe/${opts.repoKey}/${shortSha}${modelPart}`;
}

export type PrewarmSessionPlan = {
  readonly harnessName: string;
  readonly model: string;
  /**
   * Harness-resolved `(provider, endpoint, model)` route key when available,
   * preventing direct and gateway routes to the same canonical model ID from
   * being grouped into a single warm-up.
   */
  readonly targetKey?: string;
  readonly sharedPrefixHash: string;
  /**
   * Optional provider prompt-cache-key mode. When cache metadata is supplied,
   * only sessions with `promptCacheKeyMode === "enabled"` or an explicit
   * `cacheControlFormat` (e.g. `"anthropic"`) are warmed; unkeyed sessions
   * skip pre-warm immediately without waiting on the barrier.
   */
  readonly promptCacheKeyMode?: "auto" | "enabled" | "disabled";
  /** Optional explicit cache-control format (for example `"anthropic"`). */
  readonly cacheControlFormat?: string;
  readonly prewarm: (
    signal: AbortSignal,
  ) => Promise<HarnessPrewarmResult | void>;
};

export type PrefixPrewarmCoordinator = {
  /**
   * Register this participant's planned detector sessions and wait for a single
   * non-fatal warm-up per `(harnessName, normalizedModel, sharedPrefixHash)`
   * group shared by `>= 2` sessions. Never throws.
   */
  register(
    participantId: string,
    sessions: readonly PrewarmSessionPlan[],
    opts?: {
      readonly signal?: AbortSignal;
      readonly waitTimeoutMs?: number;
    },
  ): Promise<void>;
  /**
   * Mark a participant as finished/exited without registering (for example
   * empty scope or early error) so sibling participants never wait for it.
   */
  leave(participantId: string): void;
};

export type PrefixPrewarmCoordinatorOptions = {
  readonly logger: Logger;
  /** Max duration (ms) for a single pre-warm call (defaults to `prewarmWaitTimeoutMs`, 25_000). */
  readonly prewarmTimeoutMs?: number;
  /**
   * Bounded max duration (ms) to await a qualifying pre-warm promise before
   * launching parallel fan-out legs (default 25_000). Falls through cleanly
   * without failing if the timeout fires.
   */
  readonly prewarmWaitTimeoutMs?: number;
  /**
   * Max duration (ms) to wait for sibling participants to reach detector launch
   * after the first participant arrives (default 5_000).
   */
  readonly barrierTimeoutMs?: number;
};

function prewarmGroupKey(session: PrewarmSessionPlan): string {
  const route = session.targetKey?.trim() || session.model.trim().toLowerCase();
  return `${session.harnessName}\0${route}\0${session.sharedPrefixHash}`;
}

async function runSinglePrewarm(
  plan: PrewarmSessionPlan,
  timeoutMs: number,
  logger: Logger,
): Promise<void> {
  const startedAt = Date.now();
  const controller = new AbortController();
  const PREWARM_TIMEOUT = Symbol("prewarmTimeout");
  const { promise: timeoutPromise, resolve: resolveTimeout } =
    Promise.withResolvers<typeof PREWARM_TIMEOUT>();
  const timer = setTimeout(() => {
    controller.abort(
      new Error(`Shared-prefix pre-warm timed out after ${timeoutMs}ms`),
    );
    resolveTimeout(PREWARM_TIMEOUT);
  }, timeoutMs);

  try {
    const task = Promise.resolve().then(() => plan.prewarm(controller.signal));
    // Attach a rejection handler in case the timeout wins the race and `task`
    // rejects asynchronously afterwards.
    void task.catch(() => {});
    const outcome = await Promise.race([task, timeoutPromise]);
    if (outcome === PREWARM_TIMEOUT) {
      logger.warn(
        "Shared-prefix cache pre-warm timed out; continuing without warm cache",
        {
          harness: plan.harnessName,
          model: plan.model,
          sharedPrefixHash: plan.sharedPrefixHash.slice(0, 12),
          timeoutMs,
        },
      );
      return;
    }
    if (outcome && typeof outcome === "object" && outcome.skipped) {
      logger.debug("Skipped shared prompt prefix cache pre-warm", {
        harness: plan.harnessName,
        model: plan.model,
        sharedPrefixHash: plan.sharedPrefixHash.slice(0, 12),
        ...(outcome.reason ? { reason: outcome.reason } : {}),
      });
      return;
    }
    logger.info("Warmed shared prompt prefix cache", {
      harness: plan.harnessName,
      model: plan.model,
      sharedPrefixHash: plan.sharedPrefixHash.slice(0, 12),
      durationMs: Math.max(0, Date.now() - startedAt),
    });
  } catch (err: unknown) {
    logger.warn(
      "Shared-prefix cache pre-warm failed; continuing without warm cache",
      {
        harness: plan.harnessName,
        model: plan.model,
        sharedPrefixHash: plan.sharedPrefixHash.slice(0, 12),
        durationMs: Math.max(0, Date.now() - startedAt),
        errorName: err instanceof Error ? err.name : typeof err,
        ...(err instanceof HarnessError
          ? {
              errorKind: err.kind,
              ...(err.status !== undefined ? { errorStatus: err.status } : {}),
            }
          : {}),
      },
    );
  } finally {
    clearTimeout(timer);
  }
}

async function awaitWithSignalAndTimeout(
  promise: Promise<void>,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<boolean> {
  if (signal?.aborted) return false;
  const ABORTED = Symbol("aborted");
  const TIMED_OUT = Symbol("timedOut");
  const racers: Promise<unknown>[] = [promise];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const { promise: timeoutPromise, resolve: resolveTimeout } =
    Promise.withResolvers<typeof TIMED_OUT>();
  timer = setTimeout(() => {
    resolveTimeout(TIMED_OUT);
  }, timeoutMs);
  racers.push(timeoutPromise);

  let onAbort: (() => void) | undefined;
  if (signal) {
    const { promise: abortPromise, resolve: resolveAbort } =
      Promise.withResolvers<typeof ABORTED>();
    onAbort = () => {
      resolveAbort(ABORTED);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    racers.push(abortPromise);
  }
  try {
    const outcome = await Promise.race(racers);
    return outcome === TIMED_OUT;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (signal && onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

/**
 * Coordinate shared-prefix pre-warming across a known set of concurrent
 * participants (such as active reviewers in multi-reviewer orchestration).
 * Fires at most ONE non-fatal warm-up call per unique
 * `(harnessName, normalizedModel, sharedPrefixHash)` shared by `>= 2` sessions
 * before letting sibling legs fan out in parallel.
 */
export function isEligiblePrewarmSession(session: PrewarmSessionPlan): boolean {
  if (
    session.promptCacheKeyMode !== undefined ||
    session.cacheControlFormat !== undefined
  ) {
    return (
      session.promptCacheKeyMode === "enabled" ||
      Boolean(session.cacheControlFormat)
    );
  }
  return true;
}

export function createPrefixPrewarmCoordinator(
  participantIds: readonly string[],
  opts: PrefixPrewarmCoordinatorOptions,
): PrefixPrewarmCoordinator {
  const expected = new Set(participantIds);
  const arrived = new Map<string, readonly PrewarmSessionPlan[]>();
  const left = new Set<string>();
  const groupCounts = new Map<
    string,
    { count: number; first: PrewarmSessionPlan }
  >();
  const startedGroups = new Map<string, Promise<void>>();
  const waiters = new Set<{
    readonly keys: readonly string[];
    readonly wake: () => void;
  }>();
  const prewarmWaitTimeoutMs = Math.max(
    0,
    opts.prewarmWaitTimeoutMs ?? DEFAULT_PREWARM_WAIT_TIMEOUT_MS,
  );
  const prewarmTimeoutMs = Math.max(
    1,
    opts.prewarmTimeoutMs ??
      (prewarmWaitTimeoutMs > 0
        ? prewarmWaitTimeoutMs
        : DEFAULT_PREWARM_WAIT_TIMEOUT_MS),
  );
  const barrierTimeoutMs = Math.max(
    1,
    opts.barrierTimeoutMs ?? DEFAULT_BARRIER_TIMEOUT_MS,
  );

  let barrierOpened = expected.size === 0;
  let barrierTimer: ReturnType<typeof setTimeout> | undefined;

  const clearBarrierTimer = (): void => {
    if (barrierTimer !== undefined) {
      clearTimeout(barrierTimer);
      barrierTimer = undefined;
    }
  };

  const wakeSatisfiedWaiters = (): void => {
    for (const waiter of [...waiters]) {
      if (barrierOpened || waiter.keys.every((k) => startedGroups.has(k))) {
        waiters.delete(waiter);
        waiter.wake();
      }
    }
    if (waiters.size === 0) {
      clearBarrierTimer();
    }
  };

  const recordAndStartQualifiedGroups = (
    sessions: readonly PrewarmSessionPlan[],
  ): void => {
    for (const session of sessions) {
      const key = prewarmGroupKey(session);
      const existing = groupCounts.get(key);
      if (existing) {
        existing.count += 1;
      } else {
        groupCounts.set(key, { count: 1, first: session });
      }
      const updated = groupCounts.get(key);
      if (updated && updated.count >= 2 && !startedGroups.has(key)) {
        startedGroups.set(
          key,
          runSinglePrewarm(updated.first, prewarmTimeoutMs, opts.logger),
        );
      }
    }
    wakeSatisfiedWaiters();
  };

  const startQualifiedStandaloneGroups = (
    sessions: readonly PrewarmSessionPlan[],
  ): void => {
    const counts = new Map<
      string,
      { count: number; first: PrewarmSessionPlan }
    >();
    for (const session of sessions) {
      const key = prewarmGroupKey(session);
      const existing = counts.get(key);
      if (existing) {
        existing.count += 1;
      } else {
        counts.set(key, { count: 1, first: session });
      }
    }
    for (const [key, entry] of counts) {
      if (entry.count < 2 || startedGroups.has(key)) continue;
      startedGroups.set(
        key,
        runSinglePrewarm(entry.first, prewarmTimeoutMs, opts.logger),
      );
    }
    wakeSatisfiedWaiters();
  };

  const openBarrier = (): void => {
    if (barrierOpened) return;
    barrierOpened = true;
    clearBarrierTimer();
    for (const [key, entry] of groupCounts) {
      if (entry.count < 2 || startedGroups.has(key)) continue;
      startedGroups.set(
        key,
        runSinglePrewarm(entry.first, prewarmTimeoutMs, opts.logger),
      );
    }
    wakeSatisfiedWaiters();
  };

  const maybeOpenBarrier = (): void => {
    if (barrierOpened) return;
    if (arrived.size + left.size >= expected.size) {
      openBarrier();
    }
  };

  const armBarrierTimer = (): void => {
    if (barrierOpened || barrierTimer !== undefined) return;
    barrierTimer = setTimeout(() => {
      barrierTimer = undefined;
      openBarrier();
    }, barrierTimeoutMs);
  };

  const awaitOwnedGroups = async (
    sessions: readonly PrewarmSessionPlan[],
    signal: AbortSignal | undefined,
    waitTimeoutMsOverride?: number,
  ): Promise<void> => {
    const groupPromises = new Set<Promise<void>>();
    for (const session of sessions) {
      const p = startedGroups.get(prewarmGroupKey(session));
      if (p) groupPromises.add(p);
    }
    if (groupPromises.size === 0) return;
    const effectiveWaitTimeoutMs =
      waitTimeoutMsOverride !== undefined
        ? Math.max(0, waitTimeoutMsOverride)
        : prewarmWaitTimeoutMs;
    if (effectiveWaitTimeoutMs === 0) return;
    const allSettled = Promise.all([...groupPromises]).then(
      () => {},
      () => {},
    );
    const timedOut = await awaitWithSignalAndTimeout(
      allSettled,
      signal,
      effectiveWaitTimeoutMs,
    );
    if (timedOut) {
      opts.logger.warn(
        "Shared-prefix pre-warm wait budget elapsed; launching legs without waiting further",
        {
          prewarmWaitTimeoutMs: effectiveWaitTimeoutMs,
          groups: groupPromises.size,
        },
      );
    }
  };

  return {
    register: async (participantId, rawSessions, regOpts) => {
      const sessions = rawSessions.filter(isEligiblePrewarmSession);
      if (regOpts?.signal?.aborted) {
        if (expected.has(participantId) && !arrived.has(participantId)) {
          left.add(participantId);
          maybeOpenBarrier();
        }
        return;
      }

      const effectiveWaitTimeoutMs =
        regOpts?.waitTimeoutMs !== undefined
          ? Math.max(0, regOpts.waitTimeoutMs)
          : prewarmWaitTimeoutMs;

      if (!expected.has(participantId) || barrierOpened) {
        if (expected.has(participantId) && !arrived.has(participantId)) {
          left.delete(participantId);
          arrived.set(participantId, sessions);
        }
        startQualifiedStandaloneGroups(sessions);
        if (effectiveWaitTimeoutMs === 0) return;
        await awaitOwnedGroups(
          sessions,
          regOpts?.signal,
          effectiveWaitTimeoutMs,
        );
        return;
      }

      if (!arrived.has(participantId)) {
        left.delete(participantId);
        arrived.set(participantId, sessions);
        recordAndStartQualifiedGroups(sessions);
      }

      maybeOpenBarrier();

      if (sessions.length === 0 || effectiveWaitTimeoutMs === 0) {
        // No eligible pre-warm sessions (for example promptCacheKeyMode=disabled)
        // or caller opted out of blocking (`waitTimeoutMs: 0`): release
        // immediately without waiting on sibling participants or warm-up I/O.
        return;
      }

      const deadline = Date.now() + effectiveWaitTimeoutMs;
      const requiredKeys = [...new Set(sessions.map(prewarmGroupKey))];
      const allGroupsStarted = requiredKeys.every((k) => startedGroups.has(k));

      if (!barrierOpened && !allGroupsStarted) {
        const barrierRemaining = Math.max(0, deadline - Date.now());
        if (barrierRemaining === 0) return;
        const { promise: waitPromise, resolve: wake } =
          Promise.withResolvers<void>();
        const waiter = { keys: requiredKeys, wake };
        waiters.add(waiter);
        armBarrierTimer();
        try {
          const barrierTimedOut = await awaitWithSignalAndTimeout(
            waitPromise,
            regOpts?.signal,
            barrierRemaining,
          );
          if (barrierTimedOut) {
            opts.logger.warn(
              "Shared-prefix pre-warm wait budget elapsed while awaiting siblings; launching legs",
              { prewarmWaitTimeoutMs: effectiveWaitTimeoutMs },
            );
            return;
          }
        } finally {
          waiters.delete(waiter);
          if (waiters.size === 0) {
            clearBarrierTimer();
          }
        }
      }

      const remainingWaitMs = Math.max(0, deadline - Date.now());
      if (remainingWaitMs === 0) {
        const hasOwnedGroup = sessions.some((s) =>
          startedGroups.has(prewarmGroupKey(s)),
        );
        if (hasOwnedGroup) {
          opts.logger.warn(
            "Shared-prefix pre-warm wait budget elapsed; launching legs without waiting further",
            { prewarmWaitTimeoutMs: effectiveWaitTimeoutMs },
          );
        }
        return;
      }
      await awaitOwnedGroups(sessions, regOpts?.signal, remainingWaitMs);
    },
    leave: (participantId) => {
      if (!expected.has(participantId) || arrived.has(participantId)) return;
      left.add(participantId);
      maybeOpenBarrier();
    },
  };
}

/**
 * Pre-warm shared prefixes for a standalone set of planned sessions (for
 * example sharded passes of a single reviewer without a multi-reviewer
 * coordinator). Fires at most once per unique `(harnessName, model, sharedPrefixHash)`
 * group with `>= 2` sessions and degrades gracefully on error or timeout.
 */
export async function prewarmSharedPrefixes(
  sessions: readonly PrewarmSessionPlan[],
  opts: {
    readonly logger: Logger;
    readonly prewarmTimeoutMs?: number;
    readonly prewarmWaitTimeoutMs?: number;
    readonly signal?: AbortSignal;
  },
): Promise<void> {
  const eligible = sessions.filter(isEligiblePrewarmSession);
  if (eligible.length < 2) return;
  const coordinator = createPrefixPrewarmCoordinator(["single"], {
    logger: opts.logger,
    prewarmTimeoutMs: opts.prewarmTimeoutMs,
    prewarmWaitTimeoutMs: opts.prewarmWaitTimeoutMs,
  });
  await coordinator.register("single", eligible, { signal: opts.signal });
}

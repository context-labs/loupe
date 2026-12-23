import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type * as LoupeCore from "@loupe/core";
import type {
  Finding,
  ProducedReview,
  PullRef,
  ReviewDiagnostics,
  ReviewResult,
  UpsertCombinedSummaryOptions,
} from "@loupe/core";
import type { Logger } from "@loupe/logger";
import type { Octokit } from "@octokit/rest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Config } from "../src/config";
import type { RunInput } from "../src/run";

const HEAD_1 = "1".repeat(40);
const HEAD_2 = "2".repeat(40);

const core = await vi.importActual<typeof LoupeCore>("@loupe/core");

let produceHandler: (
  input: RunInput,
  name: string,
) => Promise<ProducedReview | undefined> = async () => undefined;
let publishHandler: (
  input: RunInput,
  name: string,
  produced: ProducedReview,
) => Promise<string | undefined> = async () => undefined;
const publishCalls: string[] = [];
const summaryCalls: Array<{
  body: string;
  opts?: UpsertCombinedSummaryOptions;
}> = [];
let mockPullHead = HEAD_1;
let mockPullState = "open";
let mockPullMerged = false;

const cleanDiagnostics: ReviewDiagnostics = {
  mode: "agentic",
  verify: "skipped",
  incremental: "full",
  malformedDropped: { findings: 0, concerns: 0 },
  outOfScopeDropped: 0,
  profileDropped: 0,
  verifyDropped: 0,
  dismissedDropped: 0,
  crossReviewerDropped: 0,
  cappedDropped: 0,
  offDiff: 0,
  salvagedFindings: 0,
  degradedLegs: [],
};

function makeProduced(name: string, findings: Finding[] = []): ProducedReview {
  return {
    reviewerName: name,
    review: {
      summary: `summary ${name}`,
      findings,
      concerns: [],
      highlights: [],
    },
    inline: findings,
    uncertain: [],
    overflow: [],
    dropped: [],
    diagnostics: cleanDiagnostics,
    headSha: HEAD_1,
    refreshPaths: new Set(["src/a.ts"]),
    headPaths: new Set(["src/a.ts"]),
    fileCount: 1,
  };
}

const mockProduce = vi.fn(async (input: RunInput): Promise<ProducedReview> => {
  const name = input.reviewerName ?? "default";
  const custom = await produceHandler(input, name);
  if (custom) return custom;
  return makeProduced(name);
});

const mockPublish = vi.fn(
  async (
    input: RunInput,
    produced: ProducedReview,
    inline: readonly Finding[],
  ): Promise<string> => {
    const name = input.reviewerName ?? "default";
    publishCalls.push(name);
    const custom = await publishHandler(input, name, produced);
    if (input.onPublishMeta) {
      input.onPublishMeta({
        postedComments: inline.map((finding, idx) => ({
          finding,
          commentId: 500 + idx,
          url: `https://github.com/acme/app/pull/7#discussion_r${500 + idx}`,
        })),
        overflow: [],
        requestedChanges: inline.some((f) => f.severity === "blocker"),
        ...(inline.some((f) => f.severity === "blocker")
          ? { createdRequestChangesReviewIds: [901] }
          : {}),
      });
    }
    return (
      custom ??
      `<!-- loupe:reviewer:${name}:sha=${HEAD_1} -->\n### ${name}\n\nReviewed ${HEAD_1.slice(0, 7)}`
    );
  },
);

vi.mock("../src/run", () => ({
  produceReviewPullRequest: mockProduce,
  publishReviewPullRequest: mockPublish,
  resultFromProduced: (
    p: ProducedReview,
    inline: readonly Finding[] = p.inline,
    d: ReviewDiagnostics = p.diagnostics,
  ): ReviewResult => ({
    inlineCount: inline.length,
    droppedCount: p.dropped.length,
    requestedChanges: [...inline].some((f) => f.severity === "blocker"),
    summary: p.review.summary,
    inline: [...inline],
    overflow: [],
    dropped: p.dropped,
    diagnostics: d,
    reviewedHeadSha: p.headSha,
  }),
  formatResult: () => "formatted",
}));

let currentOctokit: Octokit = {} as Octokit;
const mockUpsertCombinedSummary = vi.fn(
  async (
    _octokit: Octokit,
    _ref: PullRef,
    body: string,
    opts?: UpsertCombinedSummaryOptions,
  ) => {
    summaryCalls.push({ body, opts });
    return { body, truncated: false };
  },
);
const mockDismissStale = vi.fn(async () => ({
  dismissedReviewIds: [] as readonly number[],
}));
const mockPostIssueComment = vi.fn(async () => {});
const mockUpdateReviewComment = vi.fn(async () => {});
const mockSubmitRequestChanges = vi.fn(async () => true);

vi.mock("@loupe/core", () => ({
  ...core,
  makeOctokit: vi.fn(() => currentOctokit),
  fetchPullContext: vi.fn(async () => ({
    headSha: mockPullHead,
    baseSha: "0".repeat(40),
    title: "Test PR",
    body: "",
    author: "dev",
    state: mockPullState,
    merged: mockPullMerged,
    draft: false,
    files: [{ path: "src/a.ts", status: "modified", patch: "@@ -1 +1 @@" }],
    filesTruncated: false,
  })),
  fetchPullHistory: vi.fn(async () => ({
    reviews: [],
    reviewComments: [],
    issueComments: [],
    commits: [],
  })),
  fetchConventions: vi.fn(async () => ({ text: "", found: [] })),
  checkPublishable: vi.fn(async () => {
    if (mockPullMerged) {
      return { publishable: false as const, reason: "merged" as const };
    }
    if (mockPullState !== "open") {
      return { publishable: false as const, reason: "closed" as const };
    }
    if (mockPullHead !== HEAD_1) {
      return { publishable: false as const, reason: "head-moved" as const };
    }
    return { publishable: true as const };
  }),
  checkPrOpen: vi.fn(async () => {
    if (mockPullMerged) {
      return { open: false as const, reason: "merged" as const };
    }
    if (mockPullState !== "open") {
      return { open: false as const, reason: "closed" as const };
    }
    return { open: true as const };
  }),
  listResolvedLoupeFindings: vi.fn(async () => []),
  listOpenLoupeFindings: vi.fn(async () => []),
  cleanupStrandedThreads: vi.fn(async () => ({
    clearedThreadIds: [],
    sweptCount: 0,
  })),
  upsertCombinedSummary: mockUpsertCombinedSummary,
  dismissStaleLoupeRequestChanges: mockDismissStale,
  postIssueComment: mockPostIssueComment,
  updateReviewComment: mockUpdateReviewComment,
  submitRequestChangesReview: mockSubmitRequestChanges,
}));

const { ReviewSignalAbortError, ReviewSupersededError, runReviews } =
  await import("../src/orchestrate");

function makeLogger(): Logger {
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(),
  };
  logger.child.mockReturnValue(logger);
  return logger as unknown as Logger;
}

function makeOctokit(overrides?: {
  checksCreate?: ReturnType<typeof vi.fn>;
  checksUpdate?: ReturnType<typeof vi.fn>;
  checksListForRef?: ReturnType<typeof vi.fn>;
  pullsGet?: ReturnType<typeof vi.fn>;
  listCommits?: ReturnType<typeof vi.fn>;
}) {
  const checksCreate =
    overrides?.checksCreate ?? vi.fn(async () => ({ data: { id: 77 } }));
  const checksUpdate =
    overrides?.checksUpdate ?? vi.fn(async () => ({ data: { id: 77 } }));
  const checksListForRef =
    overrides?.checksListForRef ??
    vi.fn(async () => ({ data: { check_runs: [] } }));
  const pullsGet =
    overrides?.pullsGet ??
    vi.fn(async () => ({
      status: 200,
      headers: {
        etag: `W/"${mockPullHead}:${mockPullState}:${mockPullMerged}"`,
      },
      data: {
        state: mockPullState,
        merged: mockPullMerged,
        head: { sha: mockPullHead },
      },
    }));
  const listCommits =
    overrides?.listCommits ?? vi.fn(async () => ({ data: [] }));
  const octokit = {
    checks: {
      create: checksCreate,
      update: checksUpdate,
      listForRef: checksListForRef,
    },
    pulls: {
      get: pullsGet,
      listCommits,
    },
  } as unknown as Octokit;
  currentOctokit = octokit;
  return {
    octokit,
    checksCreate,
    checksUpdate,
    checksListForRef,
    pullsGet,
  };
}

let tempDirs: string[] = [];

function makeConfigPath(
  reviewers: Array<{ name: string; prompt: string }> = [
    { name: "r1", prompt: "review r1" },
    { name: "r2", prompt: "review r2" },
  ],
): string {
  const dir = mkdtempSync(join(tmpdir(), "loupe-superseded-"));
  tempDirs.push(dir);
  const cfgPath = join(dir, ".loupe.json");
  writeFileSync(cfgPath, JSON.stringify({ reviewers }), "utf8");
  return cfgPath;
}

function baseConfig(overrides: Partial<Config> = {}): Config {
  return {
    token: "ghp_test",
    owner: "acme",
    repo: "app",
    pullNumber: 7,
    workdir: process.cwd(),
    harnessName: "pi",
    model: "openai/gpt-5.4",
    conventionPaths: [],
    providers: [],
    ensembleModels: [],
    skills: [],
    timezone: "UTC",
    priorComments: "resolve",
    dirs: [],
    maxTurns: 5,
    maxComments: 10,
    dryRun: false,
    profile: "balanced",
    agentic: true,
    verify: false,
    full: false,
    crossReviewerDedup: true,
    streamingPublication: true,
    serializedPrLock: false,
    pollIntervalSeconds: 15,
    configPath: makeConfigPath(),
    ...overrides,
  } as Config;
}

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("superseded termination & graceful drain", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    publishCalls.length = 0;
    summaryCalls.length = 0;
    mockPullHead = HEAD_1;
    mockPullState = "open";
    mockPullMerged = false;
    produceHandler = async () => undefined;
    publishHandler = async () => undefined;
  });

  afterEach(() => {
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
    tempDirs = [];
  });

  it("splits llmController vs writeController: aborts r2 LLM on head-moved, lets in-flight r1 publish settle, flushes Class 1 summary ONLY when serializedPrLock=true, and cancels H1 check run", async () => {
    const r1EnteredPublish = deferred();
    const releaseR1Publish = deferred();
    let r2LlmSignal: AbortSignal | undefined;
    let r1WriteSignal: AbortSignal | undefined;

    produceHandler = async (input, name) => {
      if (name === "r1") {
        return makeProduced("r1", [
          { path: "src/a.ts", line: 1, severity: "blocker", body: "bug" },
        ]);
      }
      r2LlmSignal = input.signal;
      await new Promise<void>((_res, rej) => {
        input.signal?.addEventListener("abort", () => {
          rej(new Error("llm aborted"));
        });
      });
      return makeProduced("r2");
    };

    publishHandler = async (input, name) => {
      if (name === "r1") {
        r1WriteSignal = input.signal;
        r1EnteredPublish.resolve();
        await releaseR1Publish.promise;
      }
      return undefined;
    };

    const { checksUpdate } = makeOctokit();
    const runResult = runReviews(
      baseConfig({ serializedPrLock: true }),
      makeLogger(),
      {
        pollIntervalMs: 20,
        pollConfirmDelayMs: 20,
        pollJitterFn: () => 0,
        supersessionDrainTimeoutMs: 5_000,
      },
    ).catch((e: unknown) => e);

    await r1EnteredPublish.promise;
    // Push HEAD_2 while r1 is mid-publish and r2 is mid-LLM!
    mockPullHead = HEAD_2;

    // Wait for watcher (20ms poll + 20ms confirm) to abort llmController.
    await vi.waitFor(() => {
      expect(r2LlmSignal?.aborted).toBe(true);
    });
    // writeController is STILL alive so r1's in-flight publish can settle!
    expect(r1WriteSignal?.aborted).toBe(false);

    releaseR1Publish.resolve();

    const err = await runResult;
    expect(err).toBeInstanceOf(ReviewSupersededError);
    expect((err as InstanceType<typeof ReviewSupersededError>).reason).toBe(
      "head-moved",
    );
    expect((err as InstanceType<typeof ReviewSupersededError>).exitCode).toBe(
      0,
    );

    // Strict Option 1C: r1 published, r2 NEVER admitted to publish.
    expect(publishCalls).toEqual(["r1"]);
    expect(mockDismissStale).not.toHaveBeenCalled();

    // Gated Class 1 flush ran ONCE under serializedPrLock=true!
    expect(summaryCalls).toHaveLength(1);
    const flushed = summaryCalls[0]!;
    // Preserves r1's full section + sha=HEAD_1 + REQUEST_CHANGES review IDs.
    expect(flushed.body).toContain(`<!-- loupe:reviewer:r1:sha=${HEAD_1} -->`);
    expect(flushed.opts?.createdReviewIds).toEqual([901]);
    // Unfinished r2 rendered as skipped stub, NEVER running and NEVER advancing sha.
    expect(flushed.body).toContain("<!-- loupe:stub:skipped -->");
    expect(flushed.body).not.toContain("<!-- loupe:stub:pending -->");
    expect(flushed.body).not.toContain(
      `<!-- loupe:reviewer:r2:sha=${HEAD_1} -->`,
    );

    // Owned H1 Check Run finalized to `cancelled` (NEVER `neutral`).
    expect(checksUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        check_run_id: 77,
        status: "completed",
        conclusion: "cancelled",
      }),
    );
  });

  it("suppresses Class 1 post-supersession summary flush when serializedPrLock=false (Mode A)", async () => {
    const r1EnteredPublish = deferred();
    const releaseR1Publish = deferred();
    let r2LlmSignal: AbortSignal | undefined;

    produceHandler = async (input, name) => {
      if (name === "r1") return makeProduced("r1");
      r2LlmSignal = input.signal;
      await new Promise<void>((_res, rej) => {
        input.signal?.addEventListener("abort", () =>
          rej(new Error("aborted")),
        );
      });
      return makeProduced("r2");
    };
    publishHandler = async (_input, name) => {
      if (name === "r1") {
        r1EnteredPublish.resolve();
        await releaseR1Publish.promise;
      }
      return undefined;
    };

    const { checksUpdate } = makeOctokit();
    const runResult = runReviews(
      baseConfig({ serializedPrLock: false }),
      makeLogger(),
      {
        pollIntervalMs: 20,
        pollConfirmDelayMs: 20,
        pollJitterFn: () => 0,
      },
    ).catch((e: unknown) => e);

    await r1EnteredPublish.promise;
    mockPullHead = HEAD_2;
    await vi.waitFor(() => expect(r2LlmSignal?.aborted).toBe(true));
    releaseR1Publish.resolve();

    const err = await runResult;
    expect(err).toBeInstanceOf(ReviewSupersededError);
    expect((err as InstanceType<typeof ReviewSupersededError>).reason).toBe(
      "head-moved",
    );

    // Zero post-supersession summary writes when serializedPrLock=false!
    expect(summaryCalls).toHaveLength(0);
    expect(checksUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ conclusion: "cancelled" }),
    );
  });

  it("flushes Class 1 summary to replace running placeholder when eager progressive summary ran before head-moved under serializedPrLock=true", async () => {
    const r2Started = deferred();
    let r2LlmSignal: AbortSignal | undefined;

    produceHandler = async (input, name) => {
      if (name === "r1") return makeProduced("r1");
      r2LlmSignal = input.signal;
      r2Started.resolve();
      await new Promise<void>((_res, rej) => {
        input.signal?.addEventListener("abort", () =>
          rej(new Error("aborted")),
        );
      });
      return makeProduced("r2");
    };

    makeOctokit();
    const runResult = runReviews(
      baseConfig({ serializedPrLock: true }),
      makeLogger(),
      {
        pollIntervalMs: 25,
        pollConfirmDelayMs: 20,
        pollJitterFn: () => 0,
      },
    ).catch((e: unknown) => e);

    await r2Started.promise;
    // Wait for eager progressive summary after r1 finishes while HEAD_1 is live.
    await vi.waitFor(() => expect(summaryCalls).toHaveLength(1));
    expect(summaryCalls[0]!.body).toContain("<!-- loupe:stub:pending -->");

    // Now push HEAD_2 while r2 is still running.
    mockPullHead = HEAD_2;
    await vi.waitFor(() => expect(r2LlmSignal?.aborted).toBe(true));

    const err = await runResult;
    expect(err).toBeInstanceOf(ReviewSupersededError);

    // Second summary write replaces r2's running placeholder with skipped stub!
    expect(summaryCalls).toHaveLength(2);
    expect(summaryCalls[1]!.body).toContain(
      `<!-- loupe:reviewer:r1:sha=${HEAD_1} -->`,
    );
    expect(summaryCalls[1]!.body).toContain("<!-- loupe:stub:skipped -->");
    expect(summaryCalls[1]!.body).not.toContain("<!-- loupe:stub:pending -->");
  });

  it("writes NO summary on pr-closed even when serializedPrLock=true and r1 completed", async () => {
    const r1EnteredPublish = deferred();
    const releaseR1Publish = deferred();
    let r2LlmSignal: AbortSignal | undefined;

    produceHandler = async (input, name) => {
      if (name === "r1") return makeProduced("r1");
      r2LlmSignal = input.signal;
      await new Promise<void>((_res, rej) => {
        input.signal?.addEventListener("abort", () =>
          rej(new Error("aborted")),
        );
      });
      return makeProduced("r2");
    };
    publishHandler = async (_input, name) => {
      if (name === "r1") {
        r1EnteredPublish.resolve();
        await releaseR1Publish.promise;
      }
      return undefined;
    };

    const { checksUpdate } = makeOctokit();
    const runResult = runReviews(
      baseConfig({ serializedPrLock: true }),
      makeLogger(),
      {
        pollIntervalMs: 20,
        pollConfirmDelayMs: 20,
        pollJitterFn: () => 0,
      },
    ).catch((e: unknown) => e);

    await r1EnteredPublish.promise;
    mockPullState = "closed";
    await vi.waitFor(() => expect(r2LlmSignal?.aborted).toBe(true));
    releaseR1Publish.resolve();

    const err = await runResult;
    expect(err).toBeInstanceOf(ReviewSupersededError);
    expect((err as InstanceType<typeof ReviewSupersededError>).reason).toBe(
      "pr-closed",
    );
    expect((err as InstanceType<typeof ReviewSupersededError>).exitCode).toBe(
      0,
    );
    expect(summaryCalls).toHaveLength(0);
    expect(checksUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ conclusion: "cancelled" }),
    );
  });

  it("retries check-run finalization in finally when the first checks.update fails (checkRunFinalized race fix)", async () => {
    let r1Signal: AbortSignal | undefined;
    produceHandler = async (input) => {
      r1Signal = input.signal;
      await new Promise<void>((_res, rej) => {
        input.signal?.addEventListener("abort", () =>
          rej(new Error("aborted")),
        );
      });
      return makeProduced(input.reviewerName ?? "r1");
    };

    const checksUpdate = vi
      .fn()
      .mockRejectedValueOnce(new Error("transient 502"))
      .mockResolvedValueOnce({ data: { id: 77 } });
    makeOctokit({ checksUpdate });
    const signalTarget = new EventEmitter();
    const onSignalExit = vi.fn();

    const runResult = runReviews(baseConfig(), makeLogger(), {
      pollIntervalMs: 0,
      signalTarget,
      signalFinalizeTimeoutMs: 5_000,
      onSignalExit,
    }).catch((e: unknown) => e);

    await vi.waitFor(() => expect(r1Signal).toBeDefined());
    signalTarget.emit("SIGTERM");

    const err = await runResult;
    expect(err).toBeInstanceOf(ReviewSignalAbortError);
    expect((err as InstanceType<typeof ReviewSignalAbortError>).exitCode).toBe(
      143,
    );
    expect(onSignalExit).toHaveBeenCalledWith("SIGTERM", 143);
    // First update failed during drain -> checkRunFinalized stayed false -> retried in finally!
    expect(checksUpdate).toHaveBeenCalledTimes(2);
    expect(checksUpdate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        check_run_id: 77,
        status: "completed",
        conclusion: "cancelled",
      }),
    );
  });

  it("tightens writeController drain deadline and exits with signal code if SIGINT arrives during an ETag drain", async () => {
    const r1EnteredPublish = deferred();
    let r1WriteSignal: AbortSignal | undefined;
    let r2LlmSignal: AbortSignal | undefined;

    produceHandler = async (input, name) => {
      if (name === "r1") return makeProduced("r1");
      r2LlmSignal = input.signal;
      await new Promise<void>((_res, rej) => {
        input.signal?.addEventListener("abort", () =>
          rej(new Error("aborted")),
        );
      });
      return makeProduced("r2");
    };
    publishHandler = async (input, name) => {
      if (name === "r1") {
        r1WriteSignal = input.signal;
        r1EnteredPublish.resolve();
        // Hang indefinitely until writeController aborts.
        await new Promise<void>((_res, rej) => {
          input.signal?.addEventListener("abort", () =>
            rej(new Error("write aborted")),
          );
        });
      }
      return undefined;
    };

    makeOctokit();
    const signalTarget = new EventEmitter();
    const onSignalExit = vi.fn();

    const runResult = runReviews(
      baseConfig({ serializedPrLock: true }),
      makeLogger(),
      {
        pollIntervalMs: 20,
        pollConfirmDelayMs: 20,
        pollJitterFn: () => 0,
        supersessionDrainTimeoutMs: 25_000,
        signalFinalizeTimeoutMs: 50,
        signalTarget,
        onSignalExit,
      },
    ).catch((e: unknown) => e);

    await r1EnteredPublish.promise;
    mockPullHead = HEAD_2;
    await vi.waitFor(() => expect(r2LlmSignal?.aborted).toBe(true));
    expect(r1WriteSignal?.aborted).toBe(false);

    // SIGINT arrives mid-ETag-drain -> tightens drain deadline to 50ms.
    signalTarget.emit("SIGINT");
    const err = await runResult;
    expect(err).toBeInstanceOf(ReviewSignalAbortError);
    expect((err as InstanceType<typeof ReviewSignalAbortError>).exitCode).toBe(
      130,
    );
    expect(onSignalExit).toHaveBeenCalledWith("SIGINT", 130);
    expect(r1WriteSignal?.aborted).toBe(true);
  });

  it("flushes Class 1 summary to replace running placeholder when r1 failed before head-moved under serializedPrLock=true", async () => {
    const r2Started = deferred();
    let r2LlmSignal: AbortSignal | undefined;

    produceHandler = async (input, name) => {
      if (name === "r1") {
        throw new Error("provider 500");
      }
      r2LlmSignal = input.signal;
      r2Started.resolve();
      await new Promise<void>((_res, rej) => {
        input.signal?.addEventListener("abort", () =>
          rej(new Error("aborted")),
        );
      });
      return makeProduced("r2");
    };

    makeOctokit();
    const runResult = runReviews(
      baseConfig({ serializedPrLock: true }),
      makeLogger(),
      {
        pollIntervalMs: 25,
        pollConfirmDelayMs: 20,
        pollJitterFn: () => 0,
      },
    ).catch((e: unknown) => e);

    await r2Started.promise;
    // Progressive summary renders failed r1 + pending r2.
    await vi.waitFor(() => expect(summaryCalls).toHaveLength(1));
    expect(summaryCalls[0]!.body).toContain("<!-- loupe:stub:pending -->");

    mockPullHead = HEAD_2;
    await vi.waitFor(() => expect(r2LlmSignal?.aborted).toBe(true));

    const err = await runResult;
    expect(err).toBeInstanceOf(ReviewSupersededError);
    // Class 1 flush runs even though completedPublishedIndices.size === 0,
    // preserving r1's failure and replacing r2's running stub with skipped!
    expect(summaryCalls).toHaveLength(2);
    expect(summaryCalls[1]!.body).toContain("provider 500");
    expect(summaryCalls[1]!.body).toContain("<!-- loupe:stub:skipped -->");
    expect(summaryCalls[1]!.body).not.toContain("<!-- loupe:stub:pending -->");
  });

  it("finalizes owned H1 check run in parallel with a slow in-flight publish and flips admitMutation to false immediately on head-moved", async () => {
    const r1EnteredPublish = deferred();
    let r1AdmitMutation: (() => boolean) | undefined;
    let r1WriteSignal: AbortSignal | undefined;
    let r2LlmSignal: AbortSignal | undefined;

    produceHandler = async (input, name) => {
      if (name === "r1") return makeProduced("r1");
      r2LlmSignal = input.signal;
      await new Promise<void>((_res, rej) => {
        input.signal?.addEventListener("abort", () =>
          rej(new Error("aborted")),
        );
      });
      return makeProduced("r2");
    };
    publishHandler = async (input, name) => {
      if (name === "r1") {
        r1AdmitMutation = input.admitMutation;
        r1WriteSignal = input.signal;
        r1EnteredPublish.resolve();
        // Hang until writeController drain timeout fires.
        await new Promise<void>((_res, rej) => {
          input.signal?.addEventListener("abort", () =>
            rej(new Error("write timed out")),
          );
        });
      }
      return undefined;
    };

    const { checksUpdate } = makeOctokit();
    const runResult = runReviews(
      baseConfig({ serializedPrLock: true }),
      makeLogger(),
      {
        pollIntervalMs: 20,
        pollConfirmDelayMs: 20,
        pollJitterFn: () => 0,
        supersessionDrainTimeoutMs: 400,
      },
    ).catch((e: unknown) => e);

    await r1EnteredPublish.promise;
    expect(r1AdmitMutation?.()).toBe(true);

    mockPullHead = HEAD_2;
    await vi.waitFor(() => expect(r2LlmSignal?.aborted).toBe(true));

    // admitMutation immediately blocks further mutations inside postReview while
    // writeController is still alive, AND check-run cancel completes before the
    // 400ms publish drain timeout!
    expect(r1AdmitMutation?.()).toBe(false);
    expect(r1WriteSignal?.aborted).toBe(false);
    await vi.waitFor(() => {
      expect(checksUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          check_run_id: 77,
          status: "completed",
          conclusion: "cancelled",
        }),
      );
    });
    expect(r1WriteSignal?.aborted).toBe(false);

    const err = await runResult;
    expect(err).toBeInstanceOf(ReviewSupersededError);
  });

  it("runs orphan check-run reconciliation in background under llmSignal so a hung listCommits never blocks review start or drain cancel", async () => {
    const r1Started = deferred();
    let reconcileSignal: AbortSignal | undefined;
    let r1Signal: AbortSignal | undefined;

    produceHandler = async (input, name) => {
      if (name === "r1") {
        r1Signal = input.signal;
        r1Started.resolve();
      }
      await new Promise<void>((_res, rej) => {
        input.signal?.addEventListener("abort", () =>
          rej(new Error("aborted")),
        );
      });
      return makeProduced(name);
    };

    const listCommits = vi.fn(
      (params: { request?: { signal?: AbortSignal } }) =>
        new Promise((_res, rej) => {
          reconcileSignal = params.request?.signal;
          reconcileSignal?.addEventListener("abort", () =>
            rej(new Error("reconcile aborted")),
          );
        }),
    );

    const { checksUpdate } = makeOctokit({ listCommits });
    const runResult = runReviews(
      baseConfig({ serializedPrLock: true }),
      makeLogger(),
      {
        pollIntervalMs: 20,
        pollConfirmDelayMs: 20,
        pollJitterFn: () => 0,
      },
    ).catch((e: unknown) => e);

    // Reviewers start immediately even though listCommits is still hung!
    await r1Started.promise;
    await vi.waitFor(() => expect(reconcileSignal).toBeDefined());
    expect(reconcileSignal?.aborted).toBe(false);

    // Head move aborts BOTH reviewers and background orphan reconciliation,
    // and finalizes the owned H1 check run to cancelled without waiting.
    mockPullHead = HEAD_2;
    await vi.waitFor(() => expect(r1Signal?.aborted).toBe(true));
    expect(reconcileSignal?.aborted).toBe(true);

    const err = await runResult;
    expect(err).toBeInstanceOf(ReviewSupersededError);
    expect(checksUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        check_run_id: 77,
        status: "completed",
        conclusion: "cancelled",
      }),
    );
  });

  it("triggers Class 1 summary flush from the final freshness gate in Mode B even when polling is disabled", async () => {
    produceHandler = async (_input, name) => makeProduced(name);
    publishHandler = async (_produced, name) => {
      // Simulate head moving right after the last reviewer finishes publishing
      // before the final combined summary freshness gate runs.
      if (name === "r2") {
        mockPullHead = HEAD_2;
      }
      return undefined;
    };
    const { checksUpdate } = makeOctokit();
    const err = await runReviews(
      baseConfig({
        serializedPrLock: true,
        streamingPublication: false,
        pollIntervalSeconds: 0,
      }),
      makeLogger(),
      { pollIntervalMs: 0 },
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ReviewSupersededError);
    expect((err as InstanceType<typeof ReviewSupersededError>).reason).toBe(
      "head-moved",
    );
    // Class 1 flush captured both completed reviewers' H1 watermarks!
    expect(summaryCalls).toHaveLength(1);
    expect(summaryCalls[0]?.body).toContain(`sha=${HEAD_1}`);
    expect(checksUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        check_run_id: 77,
        status: "completed",
        conclusion: "cancelled",
      }),
    );
  });

  it("blocks normal final summary via pre-write admitMutation when head moves during comment discovery", async () => {
    produceHandler = async (_input, name) => makeProduced(name);
    publishHandler = async () => undefined;
    // Simulate head moving during upsertCombinedSummary's comment discovery
    // (after the pre-upsert freshness check passed, before the write).
    mockUpsertCombinedSummary.mockImplementationOnce(
      async (_octokit, _ref, _body, opts) => {
        mockPullHead = HEAD_2;
        if (opts?.admitMutation && !(await opts.admitMutation("summary"))) {
          throw new Error("Review superseded: mutation rejected");
        }
        summaryCalls.push({ body: _body, opts });
        return { body: _body, truncated: false };
      },
    );
    makeOctokit();
    const skippedReasons: string[] = [];
    const outcomes = await runReviews(
      baseConfig({
        serializedPrLock: false,
        streamingPublication: false,
        pollIntervalSeconds: 0,
      }),
      makeLogger(),
      {
        pollIntervalMs: 0,
        onSummarySkipped: (reason) => skippedReasons.push(reason),
      },
    );
    expect(outcomes).toHaveLength(2);
    expect(summaryCalls).toHaveLength(0);
    expect(skippedReasons).toEqual(["head-moved"]);
  });
});

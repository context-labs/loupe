import { afterEach, describe, expect, it, vi } from "vitest";

const {
  loadConfigMock,
  handleCommentMock,
  runReviewsMock,
  annotateFailureMock,
  setOutputMock,
} = vi.hoisted(() => ({
  loadConfigMock: vi.fn(),
  handleCommentMock: vi.fn(),
  runReviewsMock: vi.fn(),
  annotateFailureMock: vi.fn(),
  setOutputMock: vi.fn(),
}));

vi.mock("../src/config", () => ({
  loadConfig: loadConfigMock,
}));
vi.mock("../src/respond", () => ({
  handleComment: handleCommentMock,
}));
vi.mock("../src/orchestrate", () => ({
  runReviews: runReviewsMock,
  CombinedSummaryPublicationError: class extends Error {
    readonly outcomes: readonly unknown[];
    constructor(message: string, outcomes: readonly unknown[] = []) {
      super(message);
      this.outcomes = outcomes;
    }
  },
  ReviewSignalAbortError: class extends Error {
    readonly signal: "SIGINT" | "SIGTERM";
    readonly exitCode: number;
    constructor(signal: "SIGINT" | "SIGTERM") {
      super(`Loupe review cancelled by ${signal}`);
      this.name = "AbortError";
      this.signal = signal;
      this.exitCode = signal === "SIGINT" ? 130 : 143;
    }
  },
  ReviewSupersededError: class extends Error {
    readonly reason: "head-moved" | "pr-closed";
    readonly outcomes: readonly unknown[];
    readonly exitCode = 0;
    constructor(
      reason: "head-moved" | "pr-closed",
      outcomes: readonly unknown[] = [],
    ) {
      super(`Loupe review superseded (${reason})`);
      this.name = "AbortError";
      this.reason = reason;
      this.outcomes = outcomes;
    }
  },
}));
vi.mock("../src/output", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    annotateFailure: annotateFailureMock,
    setOutput: setOutputMock,
  };
});

import { handleMainError, runMain } from "../src/main";
import {
  CombinedSummaryPublicationError,
  ReviewSignalAbortError,
  ReviewSupersededError,
} from "../src/orchestrate";

const outputsOf = (): Record<string, string> =>
  Object.fromEntries(
    setOutputMock.mock.calls.map((c) => [c[0] as string, c[1] as string]),
  );

const okOutcome = (inline: { severity: string }[] = []) => ({
  name: "code",
  ok: true,
  result: {
    requestedChanges: false,
    inline: inline.map((x, i) => ({
      path: "a.ts",
      line: i + 1,
      body: "b",
      ...x,
    })),
    overflow: [],
    reviewedHeadSha: "a".repeat(40),
  },
});

describe("runMain comment event status output", () => {
  const originalExitCode = process.exitCode;

  afterEach(() => {
    process.exitCode = originalExitCode;
    loadConfigMock.mockReset();
    handleCommentMock.mockReset();
    runReviewsMock.mockReset();
    annotateFailureMock.mockReset();
    setOutputMock.mockReset();
  });

  it("annotates failure and sets status=failed when handleComment returns undefined with non-zero process.exitCode", async () => {
    loadConfigMock.mockReturnValue({ eventName: "issue_comment" });
    handleCommentMock.mockImplementation(async () => {
      process.exitCode = 1;
      return undefined;
    });

    process.exitCode = 0;
    await runMain();

    expect(annotateFailureMock).toHaveBeenCalledWith(
      "loupe chat command failed; see job logs for details",
    );
    expect(setOutputMock).toHaveBeenCalledWith("status", "failed");
    expect(runReviewsMock).not.toHaveBeenCalled();
  });

  it("sets status=ok without failure annotation when handleComment returns undefined with exitCode 0", async () => {
    loadConfigMock.mockReturnValue({
      eventName: "pull_request_review_comment",
    });
    handleCommentMock.mockResolvedValue(undefined);

    process.exitCode = 0;
    await runMain();

    expect(annotateFailureMock).not.toHaveBeenCalled();
    expect(setOutputMock).toHaveBeenCalledWith("status", "ok");
    expect(runReviewsMock).not.toHaveBeenCalled();
  });
});

describe("runMain structured outputs", () => {
  const originalExitCode = process.exitCode;

  afterEach(() => {
    process.exitCode = originalExitCode;
    loadConfigMock.mockReset();
    handleCommentMock.mockReset();
    runReviewsMock.mockReset();
    annotateFailureMock.mockReset();
    setOutputMock.mockReset();
  });

  it("writes status, verdict, and counts for a normal PR review", async () => {
    loadConfigMock.mockReturnValue({ eventName: "pull_request" });
    runReviewsMock.mockResolvedValue([
      okOutcome([{ severity: "warning" }, { severity: "nit" }]),
    ]);
    process.exitCode = 0;
    await runMain();
    expect(outputsOf()).toEqual({
      status: "ok",
      verdict: "warnings",
      blockers: "0",
      warnings: "1",
      nits: "1",
    });
  });

  it("writes outputs for a chat-triggered review", async () => {
    loadConfigMock.mockReturnValue({ eventName: "issue_comment" });
    handleCommentMock.mockResolvedValue([
      okOutcome([{ severity: "blocker" }]),
      { name: "docs", ok: false, error: "429", kind: "rate-limit" },
    ]);
    process.exitCode = 0;
    await runMain();
    expect(outputsOf()).toEqual({
      status: "rate-limit",
      verdict: "changes_requested",
      blockers: "1",
      warnings: "0",
      nits: "0",
    });
    expect(process.exitCode).toBe(1);
  });

  it("writes skipped for a successful non-review chat command and failed otherwise", async () => {
    loadConfigMock.mockReturnValue({ eventName: "issue_comment" });
    handleCommentMock.mockResolvedValue(undefined);
    process.exitCode = 0;
    await runMain();
    expect(outputsOf()).toEqual({
      status: "ok",
      verdict: "skipped",
      blockers: "0",
      warnings: "0",
      nits: "0",
    });

    setOutputMock.mockReset();
    handleCommentMock.mockImplementation(async () => {
      process.exitCode = 1;
      return undefined;
    });
    await runMain();
    expect(outputsOf()).toMatchObject({ status: "failed", verdict: "failed" });
  });

  it("writes outputs from carried outcomes when the combined summary fails", () => {
    process.exitCode = 0;
    handleMainError(
      new (CombinedSummaryPublicationError as unknown as new (
        m: string,
        o: unknown[],
      ) => Error)("summary 500", [okOutcome([{ severity: "nit" }])]),
    );
    expect(outputsOf()).toEqual({
      status: "failed",
      verdict: "failed",
      blockers: "0",
      warnings: "0",
      nits: "1",
    });
    expect(process.exitCode).toBe(1);
  });

  it("writes failed outputs for setup errors", () => {
    process.exitCode = 0;
    handleMainError(new Error("bad config"));
    expect(outputsOf()).toEqual({
      status: "failed",
      verdict: "failed",
      blockers: "0",
      warnings: "0",
      nits: "0",
    });
    expect(annotateFailureMock).toHaveBeenCalledWith(
      "loupe run failed: bad config",
    );
    expect(process.exitCode).toBe(1);
  });

  it("preserves signal-specific exit codes (130/143) on ReviewSignalAbortError", () => {
    process.exitCode = 0;
    handleMainError(new ReviewSignalAbortError("SIGINT"));
    expect(process.exitCode).toBe(130);
    expect(outputsOf()).toEqual({
      status: "failed",
      verdict: "failed",
      blockers: "0",
      warnings: "0",
      nits: "0",
    });
    expect(annotateFailureMock).not.toHaveBeenCalled();

    setOutputMock.mockReset();
    process.exitCode = 0;
    handleMainError(new ReviewSignalAbortError("SIGTERM"));
    expect(process.exitCode).toBe(143);
    expect(outputsOf()).toEqual({
      status: "failed",
      verdict: "failed",
      blockers: "0",
      warnings: "0",
      nits: "0",
    });
    expect(annotateFailureMock).not.toHaveBeenCalled();
  });

  it("writes status=superseded/pr-closed, verdict=skipped, and exitCode=0 on ReviewSupersededError", () => {
    process.exitCode = 1;
    handleMainError(new ReviewSupersededError("head-moved"));
    expect(process.exitCode).toBe(0);
    expect(outputsOf()).toEqual({
      status: "superseded",
      verdict: "skipped",
      blockers: "0",
      warnings: "0",
      nits: "0",
    });
    expect(annotateFailureMock).not.toHaveBeenCalled();

    setOutputMock.mockReset();
    process.exitCode = 1;
    handleMainError(new ReviewSupersededError("pr-closed"));
    expect(process.exitCode).toBe(0);
    expect(outputsOf()).toEqual({
      status: "pr-closed",
      verdict: "skipped",
      blockers: "0",
      warnings: "0",
      nits: "0",
    });
    expect(annotateFailureMock).not.toHaveBeenCalled();
  });
});

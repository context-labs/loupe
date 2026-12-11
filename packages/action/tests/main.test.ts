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
    readonly outcomes: readonly unknown[] = [];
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

import { runMain } from "../src/main";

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

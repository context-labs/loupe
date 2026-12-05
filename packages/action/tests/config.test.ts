import { describe, expect, it } from "vitest";

import { asMaxComments, resolveEventContext } from "../src/config";

describe("asMaxComments env parsing", () => {
  it("parses a valid positive integer", () => {
    expect(asMaxComments("10")).toBe(10);
    expect(asMaxComments("1")).toBe(1);
  });

  it("undefined means the input was not set, deferring to the file/default", () => {
    expect(asMaxComments(undefined)).toBeUndefined();
  });

  it("rejects non-integer, zero, negative, and empty values", () => {
    for (const bad of ["0", "-2", "2.5", "abc", "  ", "3,000"]) {
      expect(() => asMaxComments(bad)).toThrow(/Invalid max-comments/);
    }
  });
});

describe("resolveEventContext (workflow_dispatch chat runner)", () => {
  it("applies LOUPE_EVENT_NAME and LOUPE_EVENT_PATH only when triggered by workflow_dispatch", () => {
    expect(
      resolveEventContext({
        GITHUB_EVENT_NAME: "workflow_dispatch",
        GITHUB_EVENT_PATH: "/github/workflow/event.json",
        LOUPE_EVENT_NAME: "issue_comment",
        LOUPE_EVENT_PATH: "/runner/temp/loupe-chat-event.json",
      }),
    ).toEqual({
      eventName: "issue_comment",
      eventPath: "/runner/temp/loupe-chat-event.json",
    });

    expect(
      resolveEventContext({
        GITHUB_EVENT_NAME: "workflow_dispatch",
        GITHUB_EVENT_PATH: "/github/workflow/event.json",
        LOUPE_EVENT_NAME: "pull_request_review_comment",
        LOUPE_EVENT_PATH: "/runner/temp/loupe-chat-event.json",
      }),
    ).toEqual({
      eventName: "pull_request_review_comment",
      eventPath: "/runner/temp/loupe-chat-event.json",
    });
  });

  it("ignores LOUPE_EVENT_NAME/LOUPE_EVENT_PATH on pull_request_target and pull_request", () => {
    expect(
      resolveEventContext({
        GITHUB_EVENT_NAME: "pull_request_target",
        GITHUB_EVENT_PATH: "/github/workflow/event.json",
        LOUPE_EVENT_NAME: "issue_comment",
        LOUPE_EVENT_PATH: "/runner/temp/loupe-chat-event.json",
      }),
    ).toEqual({
      eventName: "pull_request_target",
      eventPath: "/github/workflow/event.json",
    });

    expect(
      resolveEventContext({
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_EVENT_PATH: "/github/workflow/event.json",
        LOUPE_EVENT_NAME: "issue_comment",
        LOUPE_EVENT_PATH: "/runner/temp/loupe-chat-event.json",
      }),
    ).toEqual({
      eventName: "pull_request",
      eventPath: "/github/workflow/event.json",
    });
  });

  it("ignores partial overrides on workflow_dispatch when either name or path is missing", () => {
    expect(
      resolveEventContext({
        GITHUB_EVENT_NAME: "workflow_dispatch",
        GITHUB_EVENT_PATH: "/github/workflow/event.json",
        LOUPE_EVENT_NAME: "issue_comment",
      }),
    ).toEqual({
      eventName: "workflow_dispatch",
      eventPath: "/github/workflow/event.json",
    });

    expect(
      resolveEventContext({
        GITHUB_EVENT_NAME: "workflow_dispatch",
        GITHUB_EVENT_PATH: "/github/workflow/event.json",
        LOUPE_EVENT_PATH: "/runner/temp/loupe-chat-event.json",
      }),
    ).toEqual({
      eventName: "workflow_dispatch",
      eventPath: "/github/workflow/event.json",
    });
  });
});

import { existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import type { Logger } from "@loupe/logger";

// Mutable PR state the tests set before calling handleComment.
const {
  postIssueComment,
  updateIssueComment,
  pullsGet,
  getCollaboratorPermissionLevel,
  listOpenLoupeFindings,
  removeDiffFile,
  harnessReview,
  runReviews,
  state,
  cleanResult,
} = vi.hoisted(() => ({
  postIssueComment: vi.fn(async () => ({ data: { id: 42 } })),
  // Default: the actor has push access. Individual tests override per case.
  getCollaboratorPermissionLevel: vi.fn(async () => ({
    data: { permission: "write" },
  })),
  updateIssueComment: vi.fn(
    async (_o: unknown, _r: unknown, _id: number, _body: string) => undefined,
  ),
  pullsGet: vi.fn(async () => ({
    data: { merged: false, state: "open", head: { sha: "h".repeat(40) } },
  })),
  listOpenLoupeFindings: vi.fn(async () => []),
  removeDiffFile: vi.fn(),
  harnessReview: vi.fn(
    async (_ctx: { readonly workdir: string }) => "Looks safe.",
  ),
  // A full ReviewResult so renderReviewCompletion's outcomeLine can read
  // inline/diagnostics without crashing.
  cleanResult: {
    inlineCount: 0,
    droppedCount: 0,
    requestedChanges: false,
    summary: "ok",
    inline: [],
    overflow: [],
    dropped: [],
    diagnostics: {
      mode: "agentic",
      verify: "skipped",
      incremental: "full",
      malformedDropped: { findings: 0, concerns: 0 },
      outOfScopeDropped: 0,
      profileDropped: 0,
      verifyDropped: 0,
      dismissedDropped: 0,
      offDiff: 0,
      salvagedFindings: 0,
    },
  },
  // runReviews returns one clean reviewer outcome by default.
  runReviews: vi.fn(async () => [
    { name: "code", ok: true, result: cleanResult },
  ]),
  state: { merged: false, closed: false },
}));

pullsGet.mockImplementation(async () => ({
  data: {
    merged: state.merged,
    state: state.closed ? "closed" : "open",
    head: { sha: "h".repeat(40) },
  },
}));

vi.mock("@loupe/core", () => ({
  makeOctokit: () => ({
    pulls: { get: pullsGet },
    repos: { getCollaboratorPermissionLevel },
  }),
  postIssueComment,
  updateIssueComment,
  fetchPullContext: vi.fn(async () => ({
    title: "t",
    description: "",
    files: [],
    headSha: "h".repeat(40),
    headPaths: new Set<string>(),
  })),
  buildChatSystemPrompt: vi.fn(() => ""),
  buildChatUserPrompt: vi.fn(() => ""),
  listOpenLoupeFindings,
  writeDiffFile: vi.fn(() => "/tmp/loupe-diff-test/pr.diff"),
  removeDiffFile,
  checkPrOpen: vi.fn(async () => ({ open: true as const })),
}));
vi.mock("@loupe/credentials", () => ({
  resolveCredentials: vi.fn(async () => ({})),
}));
vi.mock("@loupe/harness", () => ({
  getHarness: vi.fn(() => ({
    name: "fake",
    credentialKeys: [],
    available: async () => true,
    review: harnessReview,
  })),
}));
vi.mock("../src/orchestrate", () => ({
  runReviews,
  CombinedSummaryPublicationError: class extends Error {},
  skipReasonText: (r: string) => r,
}));
vi.mock("../src/reviewers", () => ({ loadReviewers: vi.fn(() => []) }));

import { handleComment, runFixVerify } from "../src/respond";
import type { Config } from "../src/config";

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: vi.fn(),
} as unknown as Logger;

function eventConfig(
  body: string,
  authorAssociation = "OWNER",
  login = "trusted-user",
): Config {
  const path = join(tmpdir(), `loupe-event-${Math.random()}.json`);
  writeFileSync(
    path,
    JSON.stringify({
      comment: { body, author_association: authorAssociation, user: { login } },
    }),
  );
  return {
    token: "t",
    owner: "acme",
    repo: "app",
    pullNumber: 7,
    harnessName: "fake",
    workdir: ".",
    conventionPaths: ["AGENTS.md"],
    providers: [],
    model: "m",
    profile: "chill",
    verify: false,
    full: false,
    ensembleModels: [],
    skills: [],
    timezone: "UTC",
    crossReviewerDedup: true,
    eventPath: path,
    eventName: "issue_comment",
  } as Config;
}

describe("handleComment re-review completion gate", () => {
  it("posts the verdict summary when the PR is still open", async () => {
    state.merged = false;
    state.closed = false;
    postIssueComment.mockClear();
    updateIssueComment.mockClear();
    runReviews.mockResolvedValueOnce([
      { name: "code", ok: true, result: cleanResult },
    ]);

    await handleComment(eventConfig("@loupe review"), logger);

    // The ack is posted, then the completion verdict replaces it.
    expect(postIssueComment).toHaveBeenCalledTimes(1);
    expect(updateIssueComment).toHaveBeenCalledTimes(1);
    const body = updateIssueComment.mock.calls[0]![3] as string;
    expect(body).toContain("Re-review of");
    expect(body).not.toContain("merged before loupe could publish");
  });

  it("posts the closure ack instead of the verdict when the PR merged mid-run", async () => {
    state.merged = true;
    state.closed = true;
    postIssueComment.mockClear();
    updateIssueComment.mockClear();
    runReviews.mockResolvedValueOnce([
      { name: "code", ok: true, result: cleanResult },
    ]);

    await handleComment(eventConfig("@loupe review"), logger);

    expect(postIssueComment).toHaveBeenCalledTimes(1);
    expect(updateIssueComment).toHaveBeenCalledTimes(1);
    const body = updateIssueComment.mock.calls[0]![3] as string;
    expect(body).toContain("merged before loupe could publish");
    expect(body).toContain("nothing was posted");
    expect(body).not.toContain("Re-review of");
  });

  it("posts the closure ack when the PR was closed but not merged", async () => {
    state.merged = false;
    state.closed = true;
    postIssueComment.mockClear();
    updateIssueComment.mockClear();
    runReviews.mockResolvedValueOnce([
      { name: "code", ok: true, result: cleanResult },
    ]);

    await handleComment(eventConfig("@loupe review"), logger);

    const body = updateIssueComment.mock.calls[0]![3] as string;
    expect(body).toContain("closed before loupe could publish");
    expect(body).not.toContain("Re-review of");
  });
});

describe("handleComment author authorization gate", () => {
  const untrusted = ["NONE", "CONTRIBUTOR", "FIRST_TIMER"];
  const commands = [
    "@loupe review",
    "@loupe fix",
    "@loupe is this safe?",
    "@loupe help",
  ];

  for (const association of untrusted) {
    for (const command of commands) {
      it(`ignores "${command}" from ${association}`, async () => {
        state.merged = false;
        state.closed = false;
        postIssueComment.mockClear();
        updateIssueComment.mockClear();
        runReviews.mockClear();

        await handleComment(eventConfig(command, association), logger);

        expect(postIssueComment).not.toHaveBeenCalled();
        expect(updateIssueComment).not.toHaveBeenCalled();
        expect(runReviews).not.toHaveBeenCalled();
      });
    }
  }

  for (const permission of ["write", "admin"]) {
    for (const association of ["OWNER", "MEMBER", "COLLABORATOR"]) {
      it(`dispatches @loupe review from ${association} with ${permission} permission`, async () => {
        state.merged = false;
        state.closed = false;
        postIssueComment.mockClear();
        updateIssueComment.mockClear();
        runReviews.mockClear();
        getCollaboratorPermissionLevel.mockResolvedValueOnce({
          data: { permission },
        });
        runReviews.mockResolvedValueOnce([
          { name: "code", ok: true, result: cleanResult },
        ]);

        await handleComment(eventConfig("@loupe review", association), logger);

        expect(runReviews).toHaveBeenCalledTimes(1);
        expect(postIssueComment).toHaveBeenCalledTimes(1);
        expect(updateIssueComment).toHaveBeenCalledTimes(1);
      });
    }
  }

  // author_association is not an authz signal: a read-only actor is denied even
  // when GitHub reports them as a MEMBER or COLLABORATOR.
  for (const association of ["MEMBER", "COLLABORATOR"]) {
    it(`denies @loupe fix from ${association} with read-only permission`, async () => {
      state.merged = false;
      state.closed = false;
      postIssueComment.mockClear();
      updateIssueComment.mockClear();
      runReviews.mockClear();
      getCollaboratorPermissionLevel.mockResolvedValueOnce({
        data: { permission: "read" },
      });

      await handleComment(eventConfig("@loupe fix", association), logger);

      expect(postIssueComment).not.toHaveBeenCalled();
      expect(updateIssueComment).not.toHaveBeenCalled();
      expect(runReviews).not.toHaveBeenCalled();
    });
  }

  it("fails closed when the permission API throws", async () => {
    state.merged = false;
    state.closed = false;
    postIssueComment.mockClear();
    updateIssueComment.mockClear();
    runReviews.mockClear();
    getCollaboratorPermissionLevel.mockRejectedValueOnce(
      new Error("API unavailable"),
    );

    await handleComment(eventConfig("@loupe review", "OWNER"), logger);

    expect(postIssueComment).not.toHaveBeenCalled();
    expect(updateIssueComment).not.toHaveBeenCalled();
    expect(runReviews).not.toHaveBeenCalled();
  });
});

describe("handleComment @loupe fix and chat guards", () => {
  it("refuses @loupe fix immediately when the PR is already merged", async () => {
    state.merged = true;
    state.closed = true;
    postIssueComment.mockClear();
    updateIssueComment.mockClear();
    listOpenLoupeFindings.mockClear();
    harnessReview.mockClear();

    await handleComment(eventConfig("@loupe fix"), logger);

    expect(postIssueComment).toHaveBeenCalledTimes(1);
    expect(updateIssueComment).toHaveBeenCalledTimes(1);
    expect(updateIssueComment.mock.calls[0]![3]).toContain(
      "PR is no longer open",
    );
    expect(listOpenLoupeFindings).not.toHaveBeenCalled();
    expect(harnessReview).not.toHaveBeenCalled();
  });

  it("refuses @loupe fix <instruction> immediately when the PR is closed", async () => {
    state.merged = false;
    state.closed = true;
    postIssueComment.mockClear();
    updateIssueComment.mockClear();
    harnessReview.mockClear();

    await handleComment(eventConfig("@loupe fix rename foo"), logger);

    expect(updateIssueComment).toHaveBeenCalledTimes(1);
    expect(updateIssueComment.mock.calls[0]![3]).toContain(
      "PR is no longer open",
    );
    expect(harnessReview).not.toHaveBeenCalled();
  });

  it("falls back to headless mode in an isolated temp workdir and cleans up for @loupe <question>", async () => {
    state.merged = false;
    state.closed = false;
    postIssueComment.mockClear();
    removeDiffFile.mockClear();
    harnessReview.mockClear();
    let seenWorkdir = "";
    harnessReview.mockImplementationOnce(async (ctx: { workdir: string }) => {
      seenWorkdir = ctx.workdir;
      expect(existsSync(seenWorkdir)).toBe(true);
      return "Yes, the retry loop is bounded.";
    });

    const cfg = {
      ...eventConfig("@loupe is the retry loop safe?"),
      workdir: "/nonexistent/loupe-chat-dir",
    };
    await handleComment(cfg, logger);

    expect(harnessReview).toHaveBeenCalledWith(
      expect.objectContaining({ agentic: false, maxTurns: 10 }),
    );
    expect(seenWorkdir).not.toBe(cfg.workdir);
    expect(existsSync(seenWorkdir)).toBe(false);
    expect(postIssueComment).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      "Yes, the retry loop is bounded.",
    );
    expect(removeDiffFile).toHaveBeenCalledTimes(1);
  });

  it("runFixVerify settles on timeout even when a shell spawns a persistent child and strips secrets from env", async () => {
    const saved: Record<string, string | undefined> = {
      GITHUB_TOKEN: process.env["GITHUB_TOKEN"],
      GITHUB_ENV: process.env["GITHUB_ENV"],
      ACTIONS_ID_TOKEN_REQUEST_TOKEN:
        process.env["ACTIONS_ID_TOKEN_REQUEST_TOKEN"],
      ACTIONS_ID_TOKEN_REQUEST_URL: process.env["ACTIONS_ID_TOKEN_REQUEST_URL"],
      INFERENCE_NET_API_KEY: process.env["INFERENCE_NET_API_KEY"],
      GOMEMLIMIT: process.env["GOMEMLIMIT"],
    };
    process.env["GITHUB_TOKEN"] = "ghs_super_secret_token_test";
    process.env["GITHUB_ENV"] = "/tmp/github_env_secret";
    process.env["ACTIONS_ID_TOKEN_REQUEST_TOKEN"] = "oidc_secret_token_test";
    process.env["ACTIONS_ID_TOKEN_REQUEST_URL"] = "https://oidc.invalid/test";
    process.env["INFERENCE_NET_API_KEY"] = "inf_secret_key_test";
    process.env["GOMEMLIMIT"] = "4GiB";
    try {
      const envCheck = await runFixVerify(
        tmpdir(),
        `node -e "console.log(JSON.stringify({ ghTok: process.env.GITHUB_TOKEN ?? 'STRIPPED', ghEnv: process.env.GITHUB_ENV ?? 'STRIPPED', oidcTok: process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN ?? 'STRIPPED', oidcUrl: process.env.ACTIONS_ID_TOKEN_REQUEST_URL ?? 'STRIPPED', apiKey: process.env.INFERENCE_NET_API_KEY ?? 'STRIPPED', gomem: process.env.GOMEMLIMIT ?? 'MISSING' }))"`,
        "ghs_super_secret_token_test",
        5_000,
      );
      expect(envCheck.ok).toBe(true);
      expect(JSON.parse(envCheck.output)).toEqual({
        ghTok: "STRIPPED",
        ghEnv: "STRIPPED",
        oidcTok: "STRIPPED",
        oidcUrl: "STRIPPED",
        apiKey: "STRIPPED",
        gomem: "4GiB",
      });

      // Shell spawns a persistent child holding stdout open; timeout must kill
      // the process group and settle promptly instead of hanging on `close`.
      const start = Date.now();
      const timed = await runFixVerify(
        tmpdir(),
        'node -e "setTimeout(() => {}, 30000)" & wait',
        "ghs_super_secret_token_test",
        250,
      );
      expect(timed.ok).toBe(false);
      expect(timed.output).toContain("timed out after 250ms");
      expect(Date.now() - start).toBeLessThan(3_000);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

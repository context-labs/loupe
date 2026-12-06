import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";

import type {
  HarvestedPrSummary,
  LocalDiffContext,
  LoupeThread,
  ReviewResult,
} from "@loupe/core";
import type { Harness } from "@loupe/harness";
import type { Octokit } from "@octokit/rest";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createLoupeMcpServer,
  createMcpStderrLogger,
  JSON_RPC_INVALID_PARAMS,
  JSON_RPC_INVALID_REQUEST,
  JSON_RPC_METHOD_NOT_FOUND,
  JSON_RPC_PARSE_ERROR,
  LOUPE_MCP_SERVER_INFO,
  MCP_PROTOCOL_VERSION,
  runLoupeMcpStdio,
  type JsonRpcResponse,
  type McpToolCallResult,
} from "../src/mcp";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function git(cwd: string, args: readonly string[]): string {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

function initRepo(): string {
  const dir = makeTempDir("loupe-mcp-git-");
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.name", "Test User"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  return dir;
}

function commitFile(
  repoDir: string,
  relPath: string,
  content: string,
  message: string,
): void {
  const abs = join(repoDir, relPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, "utf8");
  git(repoDir, ["add", "--", relPath]);
  git(repoDir, ["commit", "-m", message]);
}

function makeFakeHarness(): Harness {
  return {
    name: "fake",
    credentialKeys: [],
    available: vi.fn().mockResolvedValue(true),
    review: vi.fn().mockResolvedValue("{}"),
  } as unknown as Harness;
}

function makeCleanReviewResult(
  overrides: Partial<ReviewResult> = {},
): ReviewResult {
  return {
    inlineCount: 0,
    droppedCount: 0,
    requestedChanges: false,
    summary: "Looks clean.",
    inline: [],
    overflow: [],
    dropped: [],
    diagnostics: {
      mode: "agentic",
      verify: "passed",
      incremental: "full",
      malformedDropped: { findings: 0, concerns: 0 },
      outOfScopeDropped: 0,
      profileDropped: 0,
      verifyDropped: 0,
      dismissedDropped: 0,
      crossReviewerDropped: 0,
      offDiff: 0,
      cappedDropped: 0,
      salvagedFindings: 0,
      degradedLegs: [],
    },
    ...overrides,
  };
}

function frameContentLength(obj: unknown): string {
  const body = typeof obj === "string" ? obj : JSON.stringify(obj);
  return `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`;
}

function parseContentLengthStream(raw: string): JsonRpcResponse[] {
  const buf = Buffer.from(raw, "utf8");
  const out: JsonRpcResponse[] = [];
  let offset = 0;
  while (offset < buf.length) {
    const sep = buf.indexOf("\r\n\r\n", offset);
    if (sep < 0) {
      throw new Error(`Missing header terminator at offset ${offset}`);
    }
    const header = buf.subarray(offset, sep).toString("utf8");
    const match = /Content-Length:\s*(\d+)/i.exec(header);
    if (!match?.[1]) {
      throw new Error(`Missing Content-Length in header: ${header}`);
    }
    const len = Number.parseInt(match[1], 10);
    const bodyStart = sep + 4;
    const body = buf.subarray(bodyStart, bodyStart + len).toString("utf8");
    out.push(JSON.parse(body) as JsonRpcResponse);
    offset = bodyStart + len;
  }
  return out;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop() as string, { recursive: true, force: true });
  }
  vi.clearAllMocks();
});

describe("createLoupeMcpServer protocol", () => {
  it("handles initialize, notifications/initialized, ping, and tools/list", async () => {
    const server = createLoupeMcpServer();

    const init = await server.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {} },
    });
    expect(init).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: LOUPE_MCP_SERVER_INFO,
      },
    });

    const notif = await server.handleMessage({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    expect(notif).toBeNull();

    const ping = await server.handleMessage({
      jsonrpc: "2.0",
      id: "p-1",
      method: "ping",
    });
    expect(ping).toEqual({ jsonrpc: "2.0", id: "p-1", result: {} });

    const list = await server.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    });
    expect(list && "result" in list).toBe(true);
    const tools = (
      list as { result: { tools: Array<{ name: string; inputSchema: any }> } }
    ).result.tools;
    expect(tools.map((t) => t.name)).toEqual([
      "loupe_review_local",
      "loupe_list_threads",
      "loupe_scorecard",
      "loupe_hotspots",
    ]);
    for (const tool of tools) {
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.inputSchema.additionalProperties).toBe(false);
    }
  });

  it("returns standard JSON-RPC errors for invalid requests, unknown methods, and invalid params", async () => {
    const server = createLoupeMcpServer();

    expect(await server.handleMessage(null)).toMatchObject({
      id: null,
      error: { code: JSON_RPC_INVALID_REQUEST },
    });
    expect(await server.handleMessage([])).toMatchObject({
      id: null,
      error: { code: JSON_RPC_INVALID_REQUEST },
    });
    expect(
      await server.handleMessage({ jsonrpc: "1.0", id: 1, method: "ping" }),
    ).toMatchObject({
      id: 1,
      error: { code: JSON_RPC_INVALID_REQUEST },
    });
    expect(
      await server.handleMessage({
        jsonrpc: "2.0",
        id: { bad: true },
        method: "ping",
      }),
    ).toMatchObject({
      id: null,
      error: { code: JSON_RPC_INVALID_REQUEST },
    });

    expect(
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "unknown/method",
      }),
    ).toMatchObject({
      id: 3,
      error: { code: JSON_RPC_METHOD_NOT_FOUND },
    });

    expect(
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "does_not_exist", arguments: {} },
      }),
    ).toMatchObject({
      id: 4,
      error: { code: JSON_RPC_INVALID_PARAMS },
    });

    expect(
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "loupe_review_local",
          arguments: { staged: true, uncommitted: true },
        },
      }),
    ).toMatchObject({
      id: 5,
      error: { code: JSON_RPC_INVALID_PARAMS },
    });

    expect(
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "loupe_list_threads",
          arguments: { pr: "not-a-pr-ref" },
        },
      }),
    ).toMatchObject({
      id: 6,
      error: { code: JSON_RPC_INVALID_PARAMS },
    });

    expect(
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "loupe_scorecard",
          arguments: { repo: "owner/repo", unknownFlag: true },
        },
      }),
    ).toMatchObject({
      id: 7,
      error: { code: JSON_RPC_INVALID_PARAMS },
    });
  });
});

describe("createLoupeMcpServer tools/call", () => {
  it("runs loupe_review_local with mocked deps and returns structured JSON", async () => {
    const workdir = makeTempDir("loupe-mcp-review-");
    const fakeDiff: LocalDiffContext = {
      baseRef: "main",
      headSha: "abcdef1234567890",
      title: "Fix auth",
      description: "",
      files: [{ path: "src/auth.ts", patch: "@@ -1 +1 @@\n-a\n+b" }],
      headPaths: new Set(["src/auth.ts"]),
    };
    const collectLocalDiff = vi.fn().mockReturnValue(fakeDiff);
    const resolveHarness = vi.fn().mockResolvedValue({
      harness: makeFakeHarness(),
      harnessEnv: {},
    });
    const runLocalReview = vi.fn().mockResolvedValue(
      makeCleanReviewResult({
        inlineCount: 1,
        requestedChanges: true,
        summary: "Found one blocker.",
        inline: [
          {
            path: "src/auth.ts",
            line: 1,
            severity: "blocker",
            title: "Token not verified",
            body: "Verify signature before trusting claims.",
          },
        ],
      }),
    );

    const server = createLoupeMcpServer({
      collectLocalDiff,
      resolveHarness,
      runLocalReview,
    });

    const res = await server.handleMessage({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: {
        name: "loupe_review_local",
        arguments: {
          workdir,
          base: "main",
          model: "test-model",
          reasoning: "high",
          verify: false,
          verifyCommand: "bun tsc",
        },
      },
    });

    expect(collectLocalDiff).toHaveBeenCalledWith(workdir, {
      base: "main",
      staged: undefined,
      uncommitted: undefined,
    });
    expect(runLocalReview).toHaveBeenCalledTimes(1);
    const callArg = runLocalReview.mock.calls[0]?.[0];
    expect(callArg.model).toBe("test-model");
    expect(callArg.reasoning).toBe("high");
    expect(callArg.verify).toBe(false);
    expect(callArg.verifyCommand).toBe("bun tsc");

    const toolResult = (res as { result: McpToolCallResult }).result;
    expect(toolResult.isError).toBe(false);
    const payload = JSON.parse(toolResult.content[0]!.text);
    expect(payload.verdict).toBe("request_changes");
    expect(payload.summary).toBe("Found one blocker.");
    expect(payload.filesReviewed).toEqual(["src/auth.ts"]);
    expect(payload.findings).toHaveLength(1);
    expect(payload.counts).toEqual({
      blocker: 1,
      warning: 0,
      nit: 0,
      total: 1,
    });
  });

  it("runs loupe_list_threads and parses both shorthand and GitHub URL", async () => {
    const fakeOctokit = {} as Octokit;
    const threads: LoupeThread[] = [
      {
        threadId: "PRRT_1",
        reviewer: "bugs",
        severity: "blocker",
        title: "Null deref",
        body: "Guard undefined user.",
        path: "src/user.ts",
        line: 42,
        isResolved: false,
        isOutdated: false,
        url: "https://github.com/acme/app/pull/7#discussion_r1",
        sha: "1234567",
        replies: [],
      },
      {
        threadId: "PRRT_2",
        reviewer: "bugs",
        severity: "warning",
        title: "Unused var",
        body: "Remove unused binding.",
        path: "src/user.ts",
        line: 10,
        isResolved: true,
        isOutdated: false,
        url: "https://github.com/acme/app/pull/7#discussion_r2",
        sha: "1234567",
        replies: [],
      },
    ];
    const listLoupeThreads = vi.fn().mockResolvedValue(threads);
    const server = createLoupeMcpServer({
      resolveToken: () => "ghp_test",
      makeOctokit: () => fakeOctokit,
      listLoupeThreads,
    });

    const res = await server.handleMessage({
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: {
        name: "loupe_list_threads",
        arguments: {
          pr: "https://github.com/acme/app/pull/7",
          unresolvedOnly: false,
          reviewer: "bugs",
        },
      },
    });

    expect(listLoupeThreads).toHaveBeenCalledWith(
      fakeOctokit,
      { owner: "acme", repo: "app", pull_number: 7 },
      { unresolvedOnly: false, reviewer: "bugs" },
    );

    const toolResult = (res as { result: McpToolCallResult }).result;
    expect(toolResult.isError).toBe(false);
    const payload = JSON.parse(toolResult.content[0]!.text);
    expect(payload).toMatchObject({
      pr: "acme/app#7",
      total: 2,
      unresolved: 1,
    });
    expect(payload.threads).toHaveLength(2);
  });

  it("runs loupe_scorecard and returns scorecard JSON plus summary Markdown", async () => {
    const fakeOctokit = {} as Octokit;
    const prs: HarvestedPrSummary[] = [
      {
        number: 12,
        title: "feat: checkout",
        url: "https://github.com/acme/app/pull/12",
        state: "MERGED",
        createdAt: "2026-11-01T00:00:00Z",
        mergedAt: "2026-11-01T02:00:00Z",
        baseSha: "aaaaaaa",
        headSha: "bbbbbbb",
        files: ["src/pay.ts"],
        loupeReviewed: true,
        findings: [
          {
            prNumber: 12,
            prUrl: "https://github.com/acme/app/pull/12",
            baseSha: "aaaaaaa",
            headSha: "bbbbbbb",
            reviewer: "bugs",
            sha: "bbbbbbb",
            severity: "blocker",
            path: "src/pay.ts",
            line: 20,
            title: "Double charge",
            body: "Missing idempotency key.",
            bodySnippet: "Missing idempotency key.",
            url: "https://github.com/acme/app/pull/12#discussion_r1",
            createdAt: "2026-11-01T01:00:00Z",
            isResolved: true,
            isOutdated: true,
            replies: [],
            humanReply: null,
            outcome: "fixed",
          },
        ],
      },
    ];
    const harvestPullRequestOutcomes = vi.fn().mockResolvedValue(prs);

    const server = createLoupeMcpServer({
      resolveToken: () => "ghp_test",
      makeOctokit: () => fakeOctokit,
      harvestPullRequestOutcomes,
    });

    const res = await server.handleMessage({
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: {
        name: "loupe_scorecard",
        arguments: {
          repo: "acme/app",
          limit: 25,
          reviewer: "bugs",
        },
      },
    });

    expect(harvestPullRequestOutcomes).toHaveBeenCalledWith(fakeOctokit, {
      owner: "acme",
      repo: "app",
      limit: 25,
      reviewerFilter: "bugs",
    });

    const toolResult = (res as { result: McpToolCallResult }).result;
    expect(toolResult.isError).toBe(false);
    const payload = JSON.parse(toolResult.content[0]!.text);
    expect(payload.scorecard.repository).toBe("acme/app");
    expect(payload.scorecard.overall.fixed).toBe(1);
    expect(payload.scorecard.overall.precision).toBe(1);
    expect(payload.summaryMarkdown).toContain(
      "# Loupe Review Scorecard: acme/app",
    );
  });

  it("runs loupe_hotspots against a real git repo with explicit and auto-detected files", async () => {
    const repo = initRepo();
    commitFile(repo, "src/core.ts", "v1\n", "feat: init core");
    commitFile(repo, "src/core.ts", "v2\n", "fix: core race");
    commitFile(repo, "src/core.ts", "v3\n", "fix: core leak");
    commitFile(repo, "src/core.ts", "v4\n", 'Revert "fix: core leak"');

    const server = createLoupeMcpServer();

    // Clean working tree -> falls back to HEAD~1..HEAD automatically.
    const autoRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: 13,
      method: "tools/call",
      params: {
        name: "loupe_hotspots",
        arguments: { workdir: repo, sinceDays: 60 },
      },
    });

    const autoToolResult = (autoRes as { result: McpToolCallResult }).result;
    expect(autoToolResult.isError).toBe(false);
    const autoPayload = JSON.parse(autoToolResult.content[0]!.text);
    expect(autoPayload.filesAnalyzed).toBe(1);
    expect(autoPayload.hotspots[0]).toMatchObject({
      path: "src/core.ts",
      commits: 4,
      fixCommits: 2,
      revertCommits: 1,
      risk: "high",
    });

    // Uncommitted change detection (git diff --name-only HEAD).
    commitFile(repo, "src/other.ts", "o1\n", "feat: other");
    writeFileSync(join(repo, "src/core.ts"), "v5-dirty\n", "utf8");
    const dirtyRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: 14,
      method: "tools/call",
      params: {
        name: "loupe_hotspots",
        arguments: { workdir: repo },
      },
    });
    const dirtyPayload = JSON.parse(
      (dirtyRes as { result: McpToolCallResult }).result.content[0]!.text,
    );
    expect(dirtyPayload.hotspots.map((h: { path: string }) => h.path)).toEqual([
      "src/core.ts",
    ]);
  });

  it("returns MCP tool isError=true when a tool throws at runtime", async () => {
    const stderrChunks: string[] = [];
    const stderr = new PassThrough();
    stderr.on("data", (c) => stderrChunks.push(c.toString("utf8")));

    const server = createLoupeMcpServer({
      logger: createMcpStderrLogger(stderr),
      resolveToken: () => {
        throw new Error("Missing GITHUB_TOKEN");
      },
    });

    const res = await server.handleMessage({
      jsonrpc: "2.0",
      id: 15,
      method: "tools/call",
      params: { name: "loupe_list_threads", arguments: { pr: "acme/app#1" } },
    });

    expect(res).toEqual({
      jsonrpc: "2.0",
      id: 15,
      result: {
        content: [{ type: "text", text: "Missing GITHUB_TOKEN" }],
        isError: true,
      },
    });
  });
});

describe("runLoupeMcpStdio framing", () => {
  it("handles newline-delimited JSON messages, notifications, parse errors, and clean EOF", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const stderr = new PassThrough();

    let stdoutRaw = "";
    let stderrRaw = "";
    output.on("data", (chunk) => {
      stdoutRaw += chunk.toString("utf8");
    });
    stderr.on("data", (chunk) => {
      stderrRaw += chunk.toString("utf8");
    });

    const done = runLoupeMcpStdio({
      input,
      output,
      stderr,
      resolveToken: () => {
        throw new Error("no token in stdio test");
      },
    });

    input.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`,
    );
    input.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
    );
    input.write("\n");
    input.write("{invalid json\n");
    input.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" })}\n`,
    );
    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "loupe_list_threads", arguments: { pr: "a/b#1" } },
      })}`,
    );
    input.end();

    await done;

    const lines = stdoutRaw
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    expect(lines).toHaveLength(4);

    const responses = lines.map((l) => JSON.parse(l) as JsonRpcResponse);
    expect(responses[0]).toMatchObject({
      id: 1,
      result: { protocolVersion: MCP_PROTOCOL_VERSION },
    });
    expect(responses[1]).toMatchObject({
      id: null,
      error: { code: JSON_RPC_PARSE_ERROR },
    });
    expect(responses[2]).toEqual({ jsonrpc: "2.0", id: 2, result: {} });
    expect(responses[3]).toMatchObject({
      id: 3,
      result: { isError: true },
    });
    expect(stderrRaw).toContain("no token in stdio test");
  });

  it("handles Content-Length framing with multi-byte UTF-8, extra headers, and split chunks", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const stderr = new PassThrough();

    let stdoutRaw = "";
    output.on("data", (chunk) => {
      stdoutRaw += chunk.toString("utf8");
    });

    const done = runLoupeMcpStdio({ input, output, stderr });

    const msg1 = {
      jsonrpc: "2.0",
      id: "utf8-✨",
      method: "initialize",
      params: { clientInfo: { name: "agent-日本語" } },
    };
    const body1 = JSON.stringify(msg1);
    const framed1 =
      `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\n` +
      `Content-Length: ${Buffer.byteLength(body1, "utf8")}\r\n\r\n` +
      body1;
    const framedNotif = frameContentLength({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    const framedBadJson = frameContentLength("{not-json");
    const framedPing = frameContentLength({
      jsonrpc: "2.0",
      id: 99,
      method: "ping",
    });

    const combined = Buffer.from(
      framed1 + framedNotif + framedBadJson + framedPing,
      "utf8",
    );
    // Feed in small 7-byte chunks to exercise mid-header and mid-UTF8 splits.
    for (let i = 0; i < combined.length; i += 7) {
      input.write(combined.subarray(i, i + 7));
    }
    input.end();

    await done;

    const responses = parseContentLengthStream(stdoutRaw);
    expect(responses).toHaveLength(3);
    expect(responses[0]).toMatchObject({
      id: "utf8-✨",
      result: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        serverInfo: LOUPE_MCP_SERVER_INFO,
      },
    });
    expect(responses[1]).toMatchObject({
      id: null,
      error: { code: JSON_RPC_PARSE_ERROR },
    });
    expect(responses[2]).toEqual({ jsonrpc: "2.0", id: 99, result: {} });
  });

  it("answers ping immediately even while a slow tools/call is in flight", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const stderr = new PassThrough();

    let releaseTool!: () => void;
    const toolGate = new Promise<void>((r) => {
      releaseTool = r;
    });
    const receivedIds: unknown[] = [];
    let sawPing!: () => void;
    const pingReceived = new Promise<void>((r) => {
      sawPing = r;
    });

    output.on("data", (chunk) => {
      for (const line of chunk.toString("utf8").split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const msg = JSON.parse(trimmed) as { id?: unknown };
        receivedIds.push(msg.id);
        if (msg.id === "ping-fast") sawPing();
      }
    });

    const done = runLoupeMcpStdio({
      input,
      output,
      stderr,
      resolveToken: () => "ghp_test",
      makeOctokit: () => ({}) as Octokit,
      listLoupeThreads: async () => {
        await toolGate;
        return [];
      },
    });

    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: "slow-tool",
        method: "tools/call",
        params: { name: "loupe_list_threads", arguments: { pr: "a/b#1" } },
      })}\n`,
    );
    input.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: "ping-fast", method: "ping" })}\n`,
    );

    await pingReceived;
    expect(receivedIds).toEqual(["ping-fast"]);

    releaseTool();
    input.end();
    await done;

    expect(receivedIds).toEqual(["ping-fast", "slow-tool"]);
  });
});

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { HarvestedPrSummary, LoupeThread } from "@loupe/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Octokit } from "@octokit/rest";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createLoupeMcpServer,
  parseAllowedRepos,
  parseGitHubRemoteUrl,
  resolveMcpAllowedRepos,
  type LoupeMcpDeps,
} from "../src/mcp";

const tmpDirs: string[] = [];
const activeCleanups: Array<() => Promise<void>> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function git(cwd: string, args: readonly string[]): void {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
}

async function connectClient(deps: LoupeMcpDeps = {}): Promise<Client> {
  const server = createLoupeMcpServer(deps);
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "loupe-security-test", version: "1.0.0" });
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  activeCleanups.push(async () => {
    await client.close();
    await server.close();
  });
  return client;
}

function textContent(result: unknown): string {
  const content = (result as CallToolResult).content;
  const first = content[0];
  if (!first || first.type !== "text") {
    throw new Error(`Expected text content, got ${JSON.stringify(content)}`);
  }
  return first.text;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  while (activeCleanups.length > 0) {
    await activeCleanups.pop()!();
  }
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop() as string, { recursive: true, force: true });
  }
  vi.clearAllMocks();
});

describe("MCP repository binding", () => {
  it("rejects cross-repository loupe_list_threads calls before resolving token or invoking Octokit", async () => {
    const resolveToken = vi.fn(() => "ghp_should_not_be_resolved");
    const makeOctokit = vi.fn(() => ({}) as Octokit);
    const listLoupeThreads = vi.fn(async (): Promise<LoupeThread[]> => []);

    const client = await connectClient({
      resolveToken,
      makeOctokit,
      listLoupeThreads,
    });

    const shorthand = await client.callTool({
      name: "loupe_list_threads",
      arguments: { pr: "other-private-org/security-repo#42" },
    });
    expect(shorthand.isError).toBe(true);
    expect(textContent(shorthand)).toMatch(/not permitted|not allowed/i);

    const urlCall = await client.callTool({
      name: "loupe_list_threads",
      arguments: {
        pr: "https://github.com/other-private-org/security-repo/pull/42",
      },
    });
    expect(urlCall.isError).toBe(true);
    expect(textContent(urlCall)).toMatch(/not permitted|not allowed/i);

    expect(resolveToken).not.toHaveBeenCalled();
    expect(makeOctokit).not.toHaveBeenCalled();
    expect(listLoupeThreads).not.toHaveBeenCalled();
  });

  it("rejects cross-repository loupe_scorecard calls before resolving token or invoking Octokit", async () => {
    const resolveToken = vi.fn(() => "ghp_should_not_be_resolved");
    const makeOctokit = vi.fn(() => ({}) as Octokit);
    const harvestPullRequestOutcomes = vi.fn(
      async (): Promise<HarvestedPrSummary[]> => [],
    );

    const client = await connectClient({
      resolveToken,
      makeOctokit,
      harvestPullRequestOutcomes,
    });

    const shorthand = await client.callTool({
      name: "loupe_scorecard",
      arguments: { repo: "other-private-org/security-repo" },
    });
    expect(shorthand.isError).toBe(true);
    expect(textContent(shorthand)).toMatch(/not permitted|not allowed/i);

    const urlCall = await client.callTool({
      name: "loupe_scorecard",
      arguments: {
        repo: "https://github.com/other-private-org/security-repo",
      },
    });
    expect(urlCall.isError).toBe(true);
    expect(textContent(urlCall)).toMatch(/not permitted|not allowed/i);

    expect(resolveToken).not.toHaveBeenCalled();
    expect(makeOctokit).not.toHaveBeenCalled();
    expect(harvestPullRequestOutcomes).not.toHaveBeenCalled();
  });

  it("fails closed when started outside a GitHub git repo without an explicit allowlist", async () => {
    const nonGitDir = makeTempDir("loupe-mcp-nogit-");
    const resolveToken = vi.fn(() => "ghp_should_not_be_resolved");
    const makeOctokit = vi.fn(() => ({}) as Octokit);
    const listLoupeThreads = vi.fn(async (): Promise<LoupeThread[]> => []);
    vi.stubEnv("LOUPE_MCP_WORKDIR", nonGitDir);
    vi.stubEnv("LOUPE_MCP_ALLOWED_REPOS", "");

    const client = await connectClient({
      resolveToken,
      makeOctokit,
      listLoupeThreads,
    });

    const res = await client.callTool({
      name: "loupe_list_threads",
      arguments: { pr: "acme/app#7" },
    });
    expect(res.isError).toBe(true);
    expect(textContent(res)).toMatch(/no trusted workspace repository/i);
    expect(resolveToken).not.toHaveBeenCalled();
    expect(makeOctokit).not.toHaveBeenCalled();
    expect(listLoupeThreads).not.toHaveBeenCalled();
  });

  it("binds automatically to the startup workspace git origin remote (SSH and HTTPS, case-insensitive)", async () => {
    const repoDir = makeTempDir("loupe-mcp-origin-");
    git(repoDir, ["init", "-b", "main"]);
    git(repoDir, ["remote", "add", "origin", "git@github.com:Acme/App.git"]);

    const fakeOctokit = {} as Octokit;
    const resolveToken = vi.fn(() => "ghp_test");
    const makeOctokit = vi.fn(() => fakeOctokit);
    const listLoupeThreads = vi.fn(async (): Promise<LoupeThread[]> => []);
    const harvestPullRequestOutcomes = vi.fn(
      async (): Promise<HarvestedPrSummary[]> => [],
    );
    vi.stubEnv("LOUPE_MCP_WORKDIR", repoDir);
    vi.stubEnv("LOUPE_MCP_ALLOWED_REPOS", "");

    const client = await connectClient({
      resolveToken,
      makeOctokit,
      listLoupeThreads,
      harvestPullRequestOutcomes,
    });

    const allowedThreads = await client.callTool({
      name: "loupe_list_threads",
      arguments: { pr: "acme/app#7" },
    });
    expect(allowedThreads.isError).toBe(false);
    expect(listLoupeThreads).toHaveBeenCalledTimes(1);

    const allowedWithFragment = await client.callTool({
      name: "loupe_list_threads",
      arguments: {
        pr: "https://github.com/acme/app/pull/7/files#diff-abc",
      },
    });
    expect(allowedWithFragment.isError).toBe(false);
    expect(listLoupeThreads).toHaveBeenCalledTimes(2);

    const allowedCommitPermalink = await client.callTool({
      name: "loupe_list_threads",
      arguments: {
        pr: "https://www.GitHub.com/acme/app/pull/7/commits/0123456789abcdef",
      },
    });
    expect(allowedCommitPermalink.isError).toBe(false);
    expect(listLoupeThreads).toHaveBeenCalledTimes(3);

    const allowedChangesTab = await client.callTool({
      name: "loupe_list_threads",
      arguments: {
        pr: "https://github.com/acme/app/pull/7/changes",
      },
    });
    expect(allowedChangesTab.isError).toBe(false);
    expect(listLoupeThreads).toHaveBeenCalledTimes(4);

    const allowedScorecard = await client.callTool({
      name: "loupe_scorecard",
      arguments: { repo: "ACME/APP" },
    });
    expect(allowedScorecard.isError).toBe(false);
    expect(harvestPullRequestOutcomes).toHaveBeenCalledTimes(1);

    const blockedOther = await client.callTool({
      name: "loupe_list_threads",
      arguments: { pr: "acme/other#7" },
    });
    expect(blockedOther.isError).toBe(true);
    expect(textContent(blockedOther)).toContain("acme/app");
    expect(listLoupeThreads).toHaveBeenCalledTimes(4);
  });

  it("rejects spoofed non-GitHub URLs containing github.com in their path", async () => {
    const resolveToken = vi.fn(() => "ghp_should_not_be_resolved");
    const client = await connectClient({
      resolveToken,
      allowedRepos: ["acme/app"],
    });

    const spoofedPr = await client.callTool({
      name: "loupe_list_threads",
      arguments: { pr: "https://evil.example/github.com/acme/app/pull/7" },
    });
    expect(spoofedPr.isError).toBe(true);

    const spoofedRepo = await client.callTool({
      name: "loupe_scorecard",
      arguments: { repo: "https://evil.example/github.com/acme/app" },
    });
    expect(spoofedRepo.isError).toBe(true);

    const authoritySpoofedPr = await client.callTool({
      name: "loupe_list_threads",
      arguments: {
        pr: "https://evil.example?x=@github.com/acme/app/pull/7",
      },
    });
    expect(authoritySpoofedPr.isError).toBe(true);

    const userinfoPr = await client.callTool({
      name: "loupe_list_threads",
      arguments: {
        pr: "https://user@github.com/acme/app/pull/7",
      },
    });
    expect(userinfoPr.isError).toBe(true);

    expect(resolveToken).not.toHaveBeenCalled();
  });

  it("supports explicit operator opt-in via --allowed-repos / LOUPE_MCP_ALLOWED_REPOS and fails closed on invalid or empty entries", async () => {
    expect(
      resolveMcpAllowedRepos("Acme/App, https://github.com/Acme/Lib.git", {
        LOUPE_MCP_ALLOWED_REPOS: "other/ignored",
      }),
    ).toEqual(["acme/app", "acme/lib"]);

    expect(
      resolveMcpAllowedRepos(undefined, {
        LOUPE_MCP_ALLOWED_REPOS: "acme/app,acme/app",
      }),
    ).toEqual(["acme/app"]);

    expect(resolveMcpAllowedRepos(undefined, {})).toBeUndefined();
    expect(() => parseAllowedRepos("acme/app,not-a-repo")).toThrow(
      /Invalid repository/,
    );
    expect(() => parseAllowedRepos(",")).toThrow(/Invalid repository/);
    expect(() => parseAllowedRepos("../*")).toThrow(/Invalid repository/);
    expect(() => createLoupeMcpServer({ allowedRepos: ["bad"] })).toThrow(
      /Invalid repository/,
    );

    expect(parseGitHubRemoteUrl("https://github.com/Acme/App.git")).toEqual({
      owner: "acme",
      repo: "app",
    });
    expect(
      parseGitHubRemoteUrl("https://x-access-token@github.com/Acme/App/"),
    ).toEqual({
      owner: "acme",
      repo: "app",
    });
    expect(parseGitHubRemoteUrl("ssh://git@github.com/Acme/App.git")).toEqual({
      owner: "acme",
      repo: "app",
    });
    expect(
      parseGitHubRemoteUrl("ssh://git@ssh.github.com:443/Acme/App.git"),
    ).toEqual({
      owner: "acme",
      repo: "app",
    });
    expect(parseGitHubRemoteUrl("git@github.com:Acme/App.git")).toEqual({
      owner: "acme",
      repo: "app",
    });
    expect(parseGitHubRemoteUrl("https://GITHUB.COM/Acme/App.git")).toEqual({
      owner: "acme",
      repo: "app",
    });
    expect(parseGitHubRemoteUrl("https://gitlab.com/acme/app.git")).toBeNull();
    expect(
      parseGitHubRemoteUrl("https://evil.example/github.com/acme/app.git"),
    ).toBeNull();
    expect(
      parseGitHubRemoteUrl("https://evil.com?x=@github.com/acme/app.git"),
    ).toBeNull();
    expect(
      parseGitHubRemoteUrl("https://evil.com#x=@github.com/acme/app.git"),
    ).toBeNull();
    expect(
      parseGitHubRemoteUrl("ssh://evil.com?x=@github.com/acme/app.git"),
    ).toBeNull();
    expect(parseGitHubRemoteUrl("git@github.com:acme/app?x=1")).toBeNull();

    const fakeOctokit = {} as Octokit;
    const listLoupeThreads = vi.fn(async (): Promise<LoupeThread[]> => []);
    const client = await connectClient({
      allowedRepos: ["acme/app", "acme/lib"],
      resolveToken: () => "ghp_test",
      makeOctokit: () => fakeOctokit,
      listLoupeThreads,
    });

    const okCrossRepo = await client.callTool({
      name: "loupe_list_threads",
      arguments: { pr: "acme/lib#99" },
    });
    expect(okCrossRepo.isError).toBe(false);
    expect(listLoupeThreads).toHaveBeenCalledTimes(1);

    const blockedThird = await client.callTool({
      name: "loupe_list_threads",
      arguments: { pr: "acme/secrets#1" },
    });
    expect(blockedThird.isError).toBe(true);
    expect(listLoupeThreads).toHaveBeenCalledTimes(1);

    // Explicit allowedRepos: [] overrides ambient workspace detection and fails closed.
    const emptyAllowedClient = await connectClient({
      allowedRepos: [],
      resolveToken: () => "ghp_test",
      makeOctokit: () => fakeOctokit,
      listLoupeThreads,
    });
    const emptyBlocked = await emptyAllowedClient.callTool({
      name: "loupe_list_threads",
      arguments: { pr: "acme/app#1" },
    });
    expect(emptyBlocked.isError).toBe(true);
    expect(listLoupeThreads).toHaveBeenCalledTimes(1);
  });
});

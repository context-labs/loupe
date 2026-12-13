import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  assertLocalCheckoutMatchesPr,
  parseGitHubRepoSlug,
} from "../src/fix-guard";

const tempDirs: string[] = [];

function makeTempRepo(remoteUrl?: string): { dir: string; headSha: string } {
  const dir = mkdtempSync(join(tmpdir(), "loupe-fix-guard-"));
  tempDirs.push(dir);
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: dir,
  });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  writeFileSync(join(dir, "file.txt"), "hello\n");
  execFileSync("git", ["add", "file.txt"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  if (remoteUrl) {
    execFileSync("git", ["remote", "add", "origin", remoteUrl], { cwd: dir });
  }
  const headSha = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: dir,
    encoding: "utf8",
  }).trim();
  return { dir, headSha };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("parseGitHubRepoSlug", () => {
  it("parses SSH and HTTPS GitHub remotes", () => {
    expect(parseGitHubRepoSlug("git@github.com:Context-Labs/Loupe.git")).toBe(
      "context-labs/loupe",
    );
    expect(
      parseGitHubRepoSlug("https://github.com/context-labs/monorepo.git"),
    ).toBe("context-labs/monorepo");
    expect(
      parseGitHubRepoSlug("https://x-access-token@github.com/acme/app"),
    ).toBe("acme/app");
    expect(parseGitHubRepoSlug("ssh://git@github.com/acme/service.git")).toBe(
      "acme/service",
    );
    expect(parseGitHubRepoSlug("https://gitlab.com/acme/service.git")).toBe(
      undefined,
    );
  });
});

describe("assertLocalCheckoutMatchesPr", () => {
  it("passes when local repo remote and HEAD match the PR", () => {
    const { dir, headSha } = makeTempRepo(
      "git@github.com:context-labs/loupe.git",
    );
    expect(() =>
      assertLocalCheckoutMatchesPr({
        workdir: dir,
        owner: "context-labs",
        repo: "loupe",
        pullNumber: 91,
        expectedHeadSha: headSha,
        expectedHeadRef: "feat/v0.21.0",
      }),
    ).not.toThrow();
  });

  it("rejects when local HEAD does not match PR head SHA", () => {
    const { dir } = makeTempRepo("git@github.com:context-labs/loupe.git");
    expect(() =>
      assertLocalCheckoutMatchesPr({
        workdir: dir,
        owner: "context-labs",
        repo: "loupe",
        pullNumber: 91,
        expectedHeadSha: "0".repeat(40),
        expectedHeadRef: "feat/v0.21.0",
      }),
    ).toThrow(/does not match PR head/);
  });

  it("rejects when local remotes point to a different GitHub repository", () => {
    const { dir, headSha } = makeTempRepo(
      "https://github.com/context-labs/other-repo.git",
    );
    expect(() =>
      assertLocalCheckoutMatchesPr({
        workdir: dir,
        owner: "context-labs",
        repo: "loupe",
        pullNumber: 91,
        expectedHeadSha: headSha,
      }),
    ).toThrow(/do not match context-labs\/loupe/);
  });

  it("rejects non-git and missing directories in review mode and hints --no-agentic on HEAD mismatch", () => {
    const nonGitDir = mkdtempSync(join(tmpdir(), "loupe-review-nongit-"));
    tempDirs.push(nonGitDir);
    expect(() =>
      assertLocalCheckoutMatchesPr({
        workdir: nonGitDir,
        owner: "context-labs",
        repo: "loupe",
        pullNumber: 91,
        expectedHeadSha: "a".repeat(40),
        action: "review",
      }),
    ).toThrow(/Refusing to review.*not a valid git checkout/);

    expect(() =>
      assertLocalCheckoutMatchesPr({
        workdir: join(nonGitDir, "does-not-exist"),
        owner: "context-labs",
        repo: "loupe",
        pullNumber: 91,
        expectedHeadSha: "a".repeat(40),
        action: "review",
      }),
    ).toThrow(/Refusing to review.*not a valid git checkout/);

    const { dir } = makeTempRepo("git@github.com:context-labs/loupe.git");
    expect(() =>
      assertLocalCheckoutMatchesPr({
        workdir: dir,
        owner: "context-labs",
        repo: "loupe",
        pullNumber: 91,
        expectedHeadSha: "0".repeat(40),
        expectedHeadRef: "feat/check",
        action: "review",
      }),
    ).toThrow(/loupe review.*--no-agentic/);
  });

  it("rejects repos with no remotes or only non-GitHub remotes in review mode even when HEAD matches", () => {
    const noRemote = makeTempRepo();
    expect(() =>
      assertLocalCheckoutMatchesPr({
        workdir: noRemote.dir,
        owner: "context-labs",
        repo: "loupe",
        pullNumber: 91,
        expectedHeadSha: noRemote.headSha,
        action: "review",
      }),
    ).toThrow(/no GitHub remote matches context-labs\/loupe/);

    const gitlabOnly = makeTempRepo(
      "https://gitlab.com/context-labs/loupe.git",
    );
    expect(() =>
      assertLocalCheckoutMatchesPr({
        workdir: gitlabOnly.dir,
        owner: "context-labs",
        repo: "loupe",
        pullNumber: 91,
        expectedHeadSha: gitlabOnly.headSha,
        action: "review",
      }),
    ).toThrow(/no GitHub remote matches context-labs\/loupe/);
  });
});

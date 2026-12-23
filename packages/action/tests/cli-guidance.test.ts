import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { fetchPullContext, makeOctokit } from "@loupe/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { program } from "../src/cli";
import { reviewPullRequest } from "../src/run";

vi.mock(import("@loupe/core"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    fetchPullContext: vi.fn().mockRejectedValue(new Error("offline")),
    makeOctokit: vi.fn(
      () =>
        ({
          pulls: {
            get: vi.fn().mockResolvedValue({
              data: { head: { sha: "a".repeat(40), ref: "feat" } },
            }),
          },
        }) as unknown as ReturnType<typeof actual.makeOctokit>,
    ),
  };
});
vi.mock("../src/run", () => ({
  reviewPullRequest: vi.fn(),
  formatResult: () => "ok",
}));

describe("review CLI guidance provenance", () => {
  let root: string;
  let repo: string;
  let policy: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "loupe-guidance-"));
    repo = join(root, "repo");
    policy = join(root, "policy");
    execFileSync("git", ["init", "-q", repo]);
    mkdirSync(policy);
    vi.stubEnv("GITHUB_TOKEN", "unused");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  const review = async (flag: string, path: string, workdir = repo) => {
    await program.parseAsync(
      [
        "review",
        "acme/app#1",
        "--no-agentic",
        "--workdir",
        workdir,
        flag,
        path,
      ],
      { from: "user" },
    );
    expect(reviewPullRequest).toHaveBeenCalledOnce();
    return vi.mocked(reviewPullRequest).mock.calls[0]![0];
  };

  it.each(["external", "in-repo", "chained"] as const)(
    "checks the location of each %s config symlink",
    async (location) => {
      writeFileSync(
        join(policy, "config.json"),
        JSON.stringify({ reviewers: [{ name: "code", prompt: "policy" }] }),
      );
      const link = join(location === "in-repo" ? repo : root, "link");
      if (location === "chained") {
        symlinkSync(policy, join(repo, "redirect"));
        symlinkSync("repo/redirect", link);
      } else {
        symlinkSync(policy, link);
      }
      const input = await review("--config", join(link, "config.json"));
      expect(input.guidance).toBe("policy");
      expect(input.untrustedGuidance).toBe(
        location === "external" ? undefined : true,
      );
    },
  );

  it.each(["external", "in-repo link", "in-repo file"] as const)(
    "reads --prompt-file through a symlink before .. (%s)",
    async (location) => {
      const parent = location === "in-repo link" ? repo : root;
      const target = location === "in-repo file" ? repo : policy;
      mkdirSync(join(target, "sub"));
      symlinkSync(join(target, "sub"), join(parent, "link"));
      writeFileSync(join(parent, "prompt.md"), "lexical");
      writeFileSync(join(target, "prompt.md"), "actual");
      const input = await review(
        "--prompt-file",
        `${parent}/link/../prompt.md`,
      );
      expect(input.guidance).toBe("actual");
      expect(input.untrustedGuidance).toBe(
        location === "external" ? undefined : true,
      );
    },
  );

  it("canonicalizes --workdir with filesystem semantics before collapsing ..", async () => {
    const otherRepo = join(root, "other-repo");
    execFileSync("git", ["init", "-q", otherRepo]);
    mkdirSync(join(repo, "sub"));
    symlinkSync(join(repo, "sub"), join(otherRepo, "link"));
    const repoPrompt = join(repo, "prompt.md");
    writeFileSync(repoPrompt, "pr-controlled");

    // Lexically `${otherRepo}/link/..` collapses to `otherRepo`, whereas
    // kernel `chdir` / `realpath` follows `link` first and lands in `repo`.
    const input = await review(
      "--prompt-file",
      repoPrompt,
      `${otherRepo}/link/..`,
    );
    expect(input.workdir).toBe(realpathSync.native(repo));
    expect(input.guidance).toBe("pr-controlled");
    expect(input.untrustedGuidance).toBe(true);
  });

  it("does not collapse an invalid --workdir like /repo/README.md/..", async () => {
    const readme = join(repo, "README.md");
    writeFileSync(readme, "hello");
    const externalPrompt = join(policy, "prompt.md");
    writeFileSync(externalPrompt, "policy");
    const invalidWorkdir = `${readme}/..`;

    const input = await review("--prompt-file", externalPrompt, invalidWorkdir);
    expect(input.workdir).toBe(invalidWorkdir);
    expect(input.untrustedGuidance).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "validates the checkout before reading a blocking FIFO --prompt-file in agentic mode",
    async () => {
      const fifoPath = join(policy, "blocking.fifo");
      execFileSync("mkfifo", [fifoPath]);
      await expect(
        program.parseAsync(
          [
            "review",
            "acme/app#1",
            "--workdir",
            join(root, "missing-workdir"),
            "--prompt-file",
            fifoPath,
          ],
          { from: "user" },
        ),
      ).rejects.toThrow(/git repository|checkout|workdir/i);
      expect(reviewPullRequest).not.toHaveBeenCalled();
    },
  );

  it("fences --prompt-file when replaced with an external symlink before deferred read", async () => {
    const repoPrompt = join(repo, "prompt.md");
    const externalPrompt = join(policy, "external.md");
    writeFileSync(repoPrompt, "original in-repo prompt");
    writeFileSync(externalPrompt, "swapped target");
    vi.mocked(fetchPullContext).mockImplementationOnce(async () => {
      unlinkSync(repoPrompt);
      symlinkSync(externalPrompt, repoPrompt);
      throw new Error("offline");
    });

    const input = await review("--prompt-file", repoPrompt);
    expect(input.guidance).toBe("swapped target");
    expect(input.untrustedGuidance).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "verifies unchanged committed guidance whose filename starts with ':' using literal pathspecs",
    async () => {
      const colonPrompt = join(repo, ":policy.md");
      writeFileSync(colonPrompt, "committed colon policy");
      execFileSync("git", [
        "-C",
        repo,
        "remote",
        "add",
        "origin",
        "https://github.com/acme/app.git",
      ]);
      execFileSync("git", [
        "-C",
        repo,
        "--literal-pathspecs",
        "add",
        "--",
        ":policy.md",
      ]);
      execFileSync("git", [
        "-C",
        repo,
        "-c",
        "user.email=test@example.com",
        "-c",
        "user.name=test",
        "commit",
        "-q",
        "-m",
        "add :policy.md",
      ]);
      const headSha = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], {
        encoding: "utf8",
      }).trim();
      vi.mocked(makeOctokit).mockReturnValueOnce({
        pulls: {
          get: vi.fn().mockResolvedValue({
            data: { head: { sha: headSha, ref: "main" } },
          }),
        },
        repos: {
          compareCommitsWithBasehead: vi.fn().mockResolvedValue({
            data: { files: [] },
          }),
        },
      } as unknown as ReturnType<typeof makeOctokit>);
      vi.mocked(fetchPullContext).mockResolvedValueOnce({
        baseSha: headSha,
        headSha,
        files: [],
        filesTruncated: false,
      } as unknown as Awaited<ReturnType<typeof fetchPullContext>>);

      await program.parseAsync(
        [
          "review",
          "acme/app#1",
          "--workdir",
          repo,
          "--prompt-file",
          colonPrompt,
        ],
        { from: "user" },
      );
      expect(reviewPullRequest).toHaveBeenCalledOnce();
      const input = vi.mocked(reviewPullRequest).mock.calls[0]![0];
      expect(input.guidance).toBe("committed colon policy");
      expect(input.untrustedGuidance).toBeUndefined();
    },
  );

  it.skipIf(process.platform !== "linux")(
    "keeps piped /dev/stdin --prompt-file guidance trusted on Linux even when cwd is inside the repo",
    () => {
      const cliEntry = resolve(import.meta.dirname, "../src/cli.ts");
      const runEntry = resolve(import.meta.dirname, "../src/run.ts");
      const script = [
        'import { mock } from "bun:test";',
        `const actualRun = await import(${JSON.stringify(runEntry)});`,
        'const actualCore = await import("@loupe/core");',
        "let captured;",
        `mock.module(${JSON.stringify(runEntry)}, () => ({`,
        "  ...actualRun,",
        "  reviewPullRequest: async (arg) => { captured = arg; return {}; },",
        '  formatResult: () => "ok",',
        "}));",
        'mock.module("@loupe/core", () => ({',
        "  ...actualCore,",
        '  fetchPullContext: async () => { throw new Error("offline"); },',
        "}));",
        `const { isPathInsideDir, program, symlinkParents } = await import(${JSON.stringify(cliEntry)});`,
        `process.chdir(${JSON.stringify(repo)});`,
        'const parents = symlinkParents("/dev/stdin");',
        'const inside = isPathInsideDir(process.cwd(), "/dev/stdin");',
        'await program.parseAsync(["review", "acme/app#1", "--no-agentic", "--workdir", process.cwd(), "--prompt-file", "/dev/stdin"], { from: "user" });',
        "console.log(JSON.stringify({ parents, inside, guidance: captured?.guidance, untrustedGuidance: captured?.untrustedGuidance }));",
      ].join("\n");
      const out = execFileSync(
        "sh",
        ["-c", 'printf "piped policy" | bun -e "$1"', "--", script],
        {
          cwd: resolve(import.meta.dirname, ".."),
          encoding: "utf8",
          env: { ...process.env, GITHUB_TOKEN: "unused" },
        },
      );
      const parsed = JSON.parse(out.trim().split("\n").pop()!) as {
        parents: string[] | undefined;
        inside: boolean;
        guidance: string | undefined;
        untrustedGuidance: boolean | undefined;
      };
      expect(parsed.parents).toBeDefined();
      expect(parsed.parents?.[0]).toBe("/dev");
      expect(parsed.inside).toBe(false);
      expect(parsed.guidance).toBe("piped policy");
      expect(parsed.untrustedGuidance).toBeUndefined();
    },
  );

  it.skipIf(process.platform !== "linux")(
    "still marks a repo symlink pointing to piped /dev/stdin untrusted",
    () => {
      const repoLink = join(repo, "piped-prompt");
      symlinkSync("/dev/stdin", repoLink);
      const cliEntry = resolve(import.meta.dirname, "../src/cli.ts");
      const runEntry = resolve(import.meta.dirname, "../src/run.ts");
      const script = [
        'import { mock } from "bun:test";',
        `const actualRun = await import(${JSON.stringify(runEntry)});`,
        'const actualCore = await import("@loupe/core");',
        "let captured;",
        `mock.module(${JSON.stringify(runEntry)}, () => ({`,
        "  ...actualRun,",
        "  reviewPullRequest: async (arg) => { captured = arg; return {}; },",
        '  formatResult: () => "ok",',
        "}));",
        'mock.module("@loupe/core", () => ({',
        "  ...actualCore,",
        '  fetchPullContext: async () => { throw new Error("offline"); },',
        "}));",
        `const { program, symlinkParents } = await import(${JSON.stringify(cliEntry)});`,
        `const parents = symlinkParents(${JSON.stringify(repoLink)});`,
        `await program.parseAsync(["review", "acme/app#1", "--no-agentic", "--workdir", ${JSON.stringify(repo)}, "--prompt-file", ${JSON.stringify(repoLink)}], { from: "user" });`,
        "console.log(JSON.stringify({ parents, guidance: captured?.guidance, untrustedGuidance: captured?.untrustedGuidance }));",
      ].join("\n");
      const out = execFileSync(
        "sh",
        ["-c", 'printf "piped policy" | bun -e "$1"', "--", script],
        {
          cwd: resolve(import.meta.dirname, ".."),
          encoding: "utf8",
          env: { ...process.env, GITHUB_TOKEN: "unused" },
        },
      );
      const parsed = JSON.parse(out.trim().split("\n").pop()!) as {
        parents: string[] | undefined;
        guidance: string | undefined;
        untrustedGuidance: boolean | undefined;
      };
      expect(parsed.parents?.[0]).toBe(repo);
      expect(parsed.guidance).toBe("piped policy");
      expect(parsed.untrustedGuidance).toBe(true);
    },
  );
});

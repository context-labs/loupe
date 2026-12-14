import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import type {
  Harness,
  HarnessContext,
  HarnessTraceEvent,
} from "@loupe/harness";
import { describe, expect, it, vi } from "vitest";

import {
  DEFAULT_VERIFY_MAX_TURNS,
  MAX_SYNTHESIZED_PATCH_CHARS,
  produceReview,
  publishReview,
  runReview,
  synthesizeMissingPatches,
  type ReviewRequest,
} from "../src/index";

const ref = { owner: "acme", repo: "app", pull_number: 42 };
const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: vi.fn(),
};
logger.child.mockReturnValue(logger);

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function createTempGitRepo(): {
  dir: string;
  baseSha: string;
  priorSha: string;
  headSha: string;
} {
  const dir = mkdtempSync(join(tmpdir(), "loupe-upgrades-repo-"));
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.name", "Test User"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  mkdirSync(join(dir, "src"), { recursive: true });

  writeFileSync(
    join(dir, "src/large.ts"),
    "export function compute(x: number) {\n  return x + 1;\n}\n",
  );
  writeFileSync(
    join(dir, "src/delta.ts"),
    "export function greet(name: string) {\n  return `hi ${name}`;\n}\n",
  );
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "base"]);
  const baseSha = git(dir, ["rev-parse", "HEAD"]);
  git(dir, ["checkout", "-b", "feat/test"]);

  writeFileSync(
    join(dir, "src/large.ts"),
    "export function compute(x: number) {\n  const doubled = x * 2;\n  return doubled;\n}\n",
  );
  writeFileSync(
    join(dir, "src/delta.ts"),
    "export function greet(name: string) {\n  return `hello ${name}`;\n}\n",
  );
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "prior"]);
  const priorSha = git(dir, ["rev-parse", "HEAD"]);

  writeFileSync(
    join(dir, "src/delta.ts"),
    "export function greet(name: string) {\n  return `hey ${name.trim()}`;\n}\n",
  );
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "head"]);
  const headSha = git(dir, ["rev-parse", "HEAD"]);

  return { dir, baseSha, priorSha, headSha };
}

function makeOctokit(opts: {
  headSha: string;
  baseSha?: string;
  files: Array<{ filename: string; patch?: string; status?: string }>;
  priorSummarySha?: string;
  changedSincePrior?: string[];
}) {
  const issueComments = opts.priorSummarySha
    ? [
        {
          id: 901,
          user: { login: "bot" },
          body: `<!-- loupe:summary:code sha=${opts.priorSummarySha} -->\nprior`,
        },
      ]
    : [];
  const createComment = vi.fn(async () => ({
    data: { id: 902, html_url: "https://github.com/acme/app/pull/42#c902" },
  }));
  const updateComment = vi.fn(async () => ({
    data: { id: 901, html_url: "https://github.com/acme/app/pull/42#c901" },
  }));
  const createReview = vi.fn(async () => ({ data: { id: 903 } }));
  const listFiles = vi.fn(async () => ({ data: opts.files }));
  const listReviewComments = vi.fn(async () => ({ data: [] }));
  const listComments = vi.fn(async () => ({ data: issueComments }));

  return {
    users: {
      getAuthenticated: vi.fn(async () => ({ data: { login: "bot" } })),
    },
    paginate: vi.fn(
      async (
        fn: (...args: unknown[]) => Promise<{ data: unknown[] }>,
        params: unknown,
      ) => {
        const res = await fn(params);
        return res.data;
      },
    ),
    pulls: {
      get: vi.fn(async () => ({
        data: {
          title: "Upgrade test PR",
          body: "Testing core upgrades",
          state: "open",
          merged: false,
          head: { sha: opts.headSha },
          base: { sha: opts.baseSha ?? opts.headSha, ref: "main" },
        },
      })),
      listFiles,
      listReviewComments,
      createReview,
      deleteReviewComment: vi.fn(async () => ({})),
    },
    issues: {
      listComments,
      createComment,
      updateComment,
    },
    repos: {
      getContent: vi.fn(async () => {
        throw new Error("404");
      }),
      compareCommits: vi.fn(async () => ({
        data: {
          files: (opts.changedSincePrior ?? []).map((filename) => ({
            filename,
          })),
        },
      })),
    },
    graphql: vi.fn(async () => ({
      repository: {
        pullRequest: {
          reviewThreads: {
            nodes: [],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      },
    })),
  };
}

function makeReq(
  api: ReturnType<typeof makeOctokit>,
  harness: Harness,
  workdir: string,
  extra: Partial<ReviewRequest> = {},
): ReviewRequest {
  return {
    octokit: api as unknown as ReviewRequest["octokit"],
    ref,
    harness,
    harnessEnv: {},
    workdir,
    reviewerName: "code",
    profile: "chill",
    conventionPaths: [],
    logger: logger as unknown as ReviewRequest["logger"],
    ...extra,
  };
}

function reviewJson(
  findings: unknown[],
  extra: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    summary: "Review summary",
    findings,
    concerns: [],
    highlights: [],
    ...extra,
  });
}

describe("synthesizeMissingPatches", () => {
  it("synthesizes missing patches from a local git repo and skips binaries and oversized patches", async () => {
    const repo = createTempGitRepo();
    const files = [
      { path: "src/large.ts", patch: undefined },
      { path: "src/already.ts", patch: "@@ -1,1 +1,1 @@\n-a\n+b" },
    ];
    const result = await synthesizeMissingPatches(files, {
      workdir: repo.dir,
      baseSha: repo.baseSha,
      headSha: repo.headSha,
      logger: logger as unknown as ReviewRequest["logger"],
    });
    expect(result[0]!.patch).toContain("@@");
    expect(result[0]!.patch).toContain("+  const doubled = x * 2;");
    expect(result[1]!.patch).toBe("@@ -1,1 +1,1 @@\n-a\n+b");

    // Binary diff and NUL bytes are skipped.
    const binarySkipped = await synthesizeMissingPatches(
      [
        { path: "assets/logo.png", patch: undefined },
        { path: "assets/raw.bin", patch: undefined },
      ],
      {
        workdir: repo.dir,
        baseSha: repo.baseSha,
        headSha: repo.headSha,
        runGit: (args) => {
          if (args[0] === "merge-base") return repo.baseSha;
          const file = args[args.length - 1];
          if (file === "assets/logo.png") {
            return "diff --git a/assets/logo.png b/assets/logo.png\nBinary files a/assets/logo.png and b/assets/logo.png differ\n";
          }
          return "diff --git a/assets/raw.bin b/assets/raw.bin\n@@ -1 +1 @@\n+\0binary";
        },
      },
    );
    expect(binarySkipped[0]!.patch).toBeUndefined();
    expect(binarySkipped[1]!.patch).toBeUndefined();

    // Oversized synthesized patch beyond MAX_SYNTHESIZED_PATCH_CHARS is skipped.
    const oversized = await synthesizeMissingPatches(
      [{ path: "pnpm-lock.yaml", patch: undefined }],
      {
        workdir: repo.dir,
        baseSha: repo.baseSha,
        headSha: repo.headSha,
        runGit: (args) => {
          if (args[0] === "merge-base") return repo.baseSha;
          return `diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml\n@@ -1,1 +1,2 @@\n+${"a".repeat(MAX_SYNTHESIZED_PATCH_CHARS + 10)}`;
        },
      },
    );
    expect(oversized[0]!.patch).toBeUndefined();
  });

  it("uses git merge-base against baseSha so diverged base commits do not leak, and skips cleanly on shallow clones without guessing branches", async () => {
    const dir = mkdtempSync(join(tmpdir(), "loupe-mergebase-repo-"));
    git(dir, ["init", "-b", "main"]);
    git(dir, ["config", "user.name", "Test User"]);
    git(dir, ["config", "user.email", "test@example.com"]);
    mkdirSync(join(dir, "src"), { recursive: true });

    writeFileSync(
      join(dir, "src/shared.ts"),
      "export const a = 1;\nexport const b = 2;\n",
    );
    git(dir, ["add", "."]);
    git(dir, ["commit", "-m", "fork point"]);

    // Feature branch edits line 2.
    git(dir, ["checkout", "-b", "feat/branch"]);
    writeFileSync(
      join(dir, "src/shared.ts"),
      "export const a = 1;\nexport const b = 200;\n",
    );
    git(dir, ["add", "."]);
    git(dir, ["commit", "-m", "feat edit"]);
    const headSha = git(dir, ["rev-parse", "HEAD"]);

    // Base branch advances independently with a different edit on line 1.
    git(dir, ["checkout", "main"]);
    writeFileSync(
      join(dir, "src/shared.ts"),
      "export const a = 999;\nexport const b = 2;\n",
    );
    git(dir, ["add", "."]);
    git(dir, ["commit", "-m", "base advance"]);
    const divergedBaseSha = git(dir, ["rev-parse", "HEAD"]);
    git(dir, ["checkout", "feat/branch"]);

    const result = await synthesizeMissingPatches(
      [{ path: "src/shared.ts", patch: undefined }],
      {
        workdir: dir,
        baseSha: divergedBaseSha,
        headSha,
      },
    );
    expect(result[0]!.patch).toContain("+export const b = 200;");
    expect(result[0]!.patch).not.toContain("999");

    // When merge-base fails (e.g. shallow clone), skip cleanly without guessing origin/main or origin/development.
    const calls: (readonly string[])[] = [];
    const shallow = await synthesizeMissingPatches(
      [{ path: "src/shared.ts", patch: undefined }],
      {
        workdir: dir,
        baseSha: "deadbeef".repeat(5),
        headSha,
        runGit: (args) => {
          calls.push(args);
          return undefined;
        },
      },
    );
    expect(shallow[0]!.patch).toBeUndefined();
    expect(calls).toEqual([["merge-base", "deadbeef".repeat(5), headSha]]);

    // Without baseSha and without GITHUB_BASE_REF, never guess main/development.
    const prevBaseRef = process.env["GITHUB_BASE_REF"];
    delete process.env["GITHUB_BASE_REF"];
    try {
      const noBaseCalls: (readonly string[])[] = [];
      const skipped = await synthesizeMissingPatches(
        [{ path: "src/shared.ts", patch: undefined }],
        {
          workdir: dir,
          headSha,
          runGit: (args) => {
            noBaseCalls.push(args);
            return undefined;
          },
        },
      );
      expect(skipped[0]!.patch).toBeUndefined();
      expect(noBaseCalls).toHaveLength(0);
    } finally {
      if (prevBaseRef !== undefined) {
        process.env["GITHUB_BASE_REF"] = prevBaseRef;
      }
    }
  });

  it("uses --literal-pathspecs for glob-character paths and -M rename-aware diffs when previousPath is set", async () => {
    const dir = mkdtempSync(join(tmpdir(), "loupe-literal-rename-repo-"));
    git(dir, ["init", "-b", "main"]);
    git(dir, ["config", "user.name", "Test User"]);
    git(dir, ["config", "user.email", "test@example.com"]);
    mkdirSync(join(dir, "app/users"), { recursive: true });
    mkdirSync(join(dir, "src"), { recursive: true });

    const originalLarge = Array.from(
      { length: 40 },
      (_, i) => `export const line${i + 1} = ${i + 1};`,
    ).join("\n");
    writeFileSync(join(dir, "src/old-large.ts"), `${originalLarge}\n`);
    writeFileSync(
      join(dir, "app/users/[id].tsx"),
      "export function UserPage() {\n  return 'v1';\n}\n",
    );
    git(dir, ["add", "."]);
    git(dir, ["commit", "-m", "base"]);
    const baseSha = git(dir, ["rev-parse", "HEAD"]);

    git(dir, ["checkout", "-b", "feat/glob-rename"]);
    // Rename old-large.ts -> new-large.ts and edit only line 20.
    const editedLarge = originalLarge.replace(
      "export const line20 = 20;",
      "export const line20 = 200;",
    );
    git(dir, ["mv", "src/old-large.ts", "src/new-large.ts"]);
    writeFileSync(join(dir, "src/new-large.ts"), `${editedLarge}\n`);
    writeFileSync(
      join(dir, "app/users/[id].tsx"),
      "export function UserPage() {\n  return 'v2';\n}\n",
    );
    git(dir, ["add", "."]);
    git(dir, ["commit", "-m", "prior"]);
    const priorSha = git(dir, ["rev-parse", "HEAD"]);

    writeFileSync(
      join(dir, "app/users/[id].tsx"),
      "export function UserPage() {\n  return 'v3';\n}\n",
    );
    git(dir, ["add", "."]);
    git(dir, ["commit", "-m", "head"]);
    const headSha = git(dir, ["rev-parse", "HEAD"]);

    // Verify exact git argv passed for literal pathspecs and rename detection.
    const seenArgs: (readonly string[])[] = [];
    const synthesized = await synthesizeMissingPatches(
      [
        { path: "app/users/[id].tsx", patch: undefined },
        {
          path: "src/new-large.ts",
          previousPath: "src/old-large.ts",
          patch: undefined,
        },
      ],
      {
        workdir: dir,
        baseSha,
        headSha,
        runGit: (args, cwd) => {
          seenArgs.push(args);
          return execFileSync("git", [...args], {
            cwd,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
          });
        },
      },
    );

    expect(seenArgs[1]?.[0]).toBe("--literal-pathspecs");
    expect(seenArgs[1]?.[1]).toBe("diff");
    expect(seenArgs[2]?.slice(0, 4)).toEqual([
      "--literal-pathspecs",
      "diff",
      "--no-ext-diff",
      "-M",
    ]);
    expect(seenArgs[2]?.slice(-3)).toEqual([
      "--",
      "src/old-large.ts",
      "src/new-large.ts",
    ]);

    expect(synthesized[0]!.patch).toContain("+  return 'v3';");
    // Rename diff emits only the changed line around line 20, not all 40 lines as added.
    expect(synthesized[1]!.patch).toContain("-export const line20 = 20;");
    expect(synthesized[1]!.patch).toContain("+export const line20 = 200;");
    expect(synthesized[1]!.patch).not.toContain("+export const line1 = 1;");

    // Incremental delta diff also matches literal `[id].tsx` path via --literal-pathspecs.
    const api = makeOctokit({
      headSha,
      baseSha,
      priorSummarySha: priorSha,
      changedSincePrior: ["app/users/[id].tsx"],
      files: [{ filename: "app/users/[id].tsx", patch: synthesized[0]!.patch }],
    });
    const contexts: HarnessContext[] = [];
    const harness: Harness = {
      name: "fake",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        contexts.push(ctx);
        return reviewJson([]);
      },
    };
    await produceReview(
      makeReq(api, harness, dir, { model: "openai/gpt-5.4" }),
    );
    expect(contexts[0]!.userPrompt).toContain("Changes since prior review");
    expect(contexts[0]!.userPrompt).toContain("-  return 'v2';");
    expect(contexts[0]!.userPrompt).toContain("+  return 'v3';");
  });

  it("passes ephemeral GIT_CONFIG_* auth to git diff in synthesizeMissingPatches and incremental delta diff", async () => {
    const binDir = mkdtempSync(join(tmpdir(), "loupe-diff-auth-bin-"));
    const repoDir = mkdtempSync(join(tmpdir(), "loupe-diff-auth-repo-"));
    const callLog = join(binDir, "calls.log");
    const secretToken = "ghs_partial_clone_diff_token_999";
    const baseSha = "1".repeat(40);
    const priorSha = "2".repeat(40);
    const headSha = "3".repeat(40);

    const fakeGit = join(binDir, "git");
    writeFileSync(
      fakeGit,
      [
        "#!/bin/sh",
        `printf 'ARGV=%s|CFG_CNT=%s|CFG_K0=%s|CFG_K1=%s|CFG_V1=%s|OIDC=%s|API=%s\\n' "$*" "\${GIT_CONFIG_COUNT:-}" "\${GIT_CONFIG_KEY_0:-}" "\${GIT_CONFIG_KEY_1:-}" "\${GIT_CONFIG_VALUE_1:-}" "\${ACTIONS_ID_TOKEN_REQUEST_TOKEN:+LEAKED}" "\${OPENAI_API_KEY:+LEAKED}" >> "${callLog}"`,
        'case "$*" in',
        `  *"merge-base"*) echo "${baseSha}"; exit 0 ;;`,
        '  *"rev-parse"*) echo ".git"; exit 0 ;;',
        '  *"cat-file"*) exit 0 ;;',
        '  *"diff"*) printf "diff --git a/src/a.ts b/src/a.ts\\n--- a/src/a.ts\\n+++ b/src/a.ts\\n@@ -1 +1 @@\\n-old\\n+new\\n"; exit 0 ;;',
        "esac",
        "exit 0",
      ].join("\n"),
    );
    chmodSync(fakeGit, 0o755);

    const saved = {
      PATH: process.env["PATH"],
      ACTIONS_ID_TOKEN_REQUEST_TOKEN:
        process.env["ACTIONS_ID_TOKEN_REQUEST_TOKEN"],
      OPENAI_API_KEY: process.env["OPENAI_API_KEY"],
    };
    process.env["PATH"] = `${binDir}${delimiter}${saved.PATH ?? ""}`;
    process.env["ACTIONS_ID_TOKEN_REQUEST_TOKEN"] = "oidc-secret";
    process.env["OPENAI_API_KEY"] = "sk-secret";
    try {
      const synthesized = await synthesizeMissingPatches(
        [{ path: "src/a.ts", patch: undefined }],
        {
          workdir: repoDir,
          baseSha,
          headSha,
          token: secretToken,
        },
      );
      expect(synthesized[0]?.patch).toContain("+new");

      const api = makeOctokit({
        headSha,
        baseSha,
        priorSummarySha: priorSha,
        changedSincePrior: ["src/a.ts"],
        files: [{ filename: "src/a.ts", patch: "@@ -1 +1 @@\n-old\n+new" }],
      });
      const contexts: HarnessContext[] = [];
      const harness: Harness = {
        name: "fake",
        credentialKeys: [],
        available: async () => true,
        review: async (ctx) => {
          contexts.push(ctx);
          return reviewJson([]);
        },
      };
      await produceReview(
        makeReq(api, harness, repoDir, {
          model: "openai/gpt-5.4",
          gitToken: secretToken,
        }),
      );
      expect(contexts[0]?.userPrompt).toContain("Changes since prior review");

      const expectedB64 = Buffer.from(`x-access-token:${secretToken}`).toString(
        "base64",
      );
      const lines = readFileSync(callLog, "utf8").trim().split("\n");
      const diffLines = lines.filter((l) => l.includes("diff --no-ext-diff"));
      expect(diffLines.length).toBeGreaterThanOrEqual(2);
      for (const line of lines) {
        const argvPart = line.split("|")[0] ?? "";
        expect(argvPart).not.toContain(secretToken);
        expect(argvPart).not.toContain(expectedB64);
        expect(line).toContain("OIDC=|API=");
      }
      for (const line of diffLines) {
        expect(line).toContain("CFG_CNT=2");
        expect(line).toContain("CFG_K0=http.https://github.com/.extraheader");
        expect(line).toContain("CFG_K1=http.https://github.com/.extraheader");
        expect(line).toContain(`Authorization: Basic ${expectedB64}`);
      }
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(binDir, { recursive: true, force: true });
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("synthesizes missing patches asynchronously with bounded concurrency, per-path memoization, and byte-identical output", async () => {
    const baseSha = "a".repeat(40);
    const headSha = "b".repeat(40);
    const files = Array.from({ length: 12 }, (_, i) => ({
      path: `src/file-${i}.ts`,
      patch: undefined as string | undefined,
    }));

    // Serial reference run (concurrency: 1) for byte-identical comparison.
    const makeDiff = (path: string) =>
      `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,1 +1,2 @@\n export const id = "${path}";\n+export const updated = true;\n`;
    const serial = await synthesizeMissingPatches(files, {
      workdir: "/tmp/fake-repo",
      baseSha,
      headSha,
      concurrency: 1,
      runGit: (args) => {
        if (args[0] === "merge-base") return baseSha;
        return makeDiff(args[args.length - 1] ?? "");
      },
    });

    // Bounded concurrent run (concurrency: 4) with async delay per file.
    let inFlight = 0;
    let peakInFlight = 0;
    const diffCallCounts = new Map<string, number>();
    const started = Date.now();
    const concurrent = await synthesizeMissingPatches(files, {
      workdir: "/tmp/fake-repo",
      baseSha,
      headSha,
      concurrency: 4,
      runGit: async (args) => {
        if (args[0] === "merge-base") return baseSha;
        const target = args[args.length - 1] ?? "";
        diffCallCounts.set(target, (diffCallCounts.get(target) ?? 0) + 1);
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 40));
        inFlight -= 1;
        return makeDiff(target);
      },
    });
    const elapsedMs = Date.now() - started;

    expect(peakInFlight).toBe(4);
    expect(elapsedMs).toBeLessThan(350);
    expect(concurrent).toEqual(serial);

    // Shared cache coalesces concurrent reviewers on overlapping missing paths.
    const sharedCache = new Map<string, Promise<string | undefined>>();
    const cacheCalls = new Map<string, number>();
    const runner = async (args: readonly string[]) => {
      if (args[0] === "merge-base") return baseSha;
      const target = args[args.length - 1] ?? "";
      cacheCalls.set(target, (cacheCalls.get(target) ?? 0) + 1);
      await new Promise((r) => setTimeout(r, 15));
      return makeDiff(target);
    };
    const [r1, r2] = await Promise.all([
      synthesizeMissingPatches(files.slice(0, 6), {
        workdir: "/tmp/fake-repo",
        baseSha,
        headSha,
        cache: sharedCache,
        runGit: runner,
      }),
      synthesizeMissingPatches(files.slice(3, 9), {
        workdir: "/tmp/fake-repo",
        baseSha,
        headSha,
        cache: sharedCache,
        runGit: runner,
      }),
    ]);
    expect(r1).toEqual(serial.slice(0, 6));
    expect(r2).toEqual(serial.slice(3, 9));
    for (let i = 0; i < 9; i += 1) {
      expect(cacheCalls.get(`src/file-${i}.ts`)).toBe(1);
    }
  });
});

describe("core review upgrades (v0.26.0)", () => {
  it("synthesizes missing large-file patches in produceReview so findings anchor inline instead of off-diff", async () => {
    const repo = createTempGitRepo();
    const api = makeOctokit({
      headSha: repo.headSha,
      baseSha: repo.baseSha,
      files: [{ filename: "src/large.ts", patch: undefined }],
    });
    const contexts: HarnessContext[] = [];
    const harness: Harness = {
      name: "fake",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        contexts.push(ctx);
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          return JSON.stringify({
            verdicts: [{ index: 0, real: true, reason: "confirmed" }],
          });
        }
        return reviewJson([
          {
            path: "src/large.ts",
            line: 2,
            severity: "warning",
            title: "Doubling bug",
            body: "Multiplies by 2 instead of adding 1.",
          },
        ]);
      },
    };

    const produced = await produceReview(
      makeReq(api, harness, repo.dir, { model: "openai/gpt-5.4" }),
    );
    expect(produced.inline).toHaveLength(1);
    expect(produced.inline[0]!.path).toBe("src/large.ts");
    expect(produced.inline[0]!.line).toBe(2);
    expect(produced.dropped).toHaveLength(0);
    // Date-only environment line in primary user prompt.
    expect(contexts[0]!.userPrompt).toContain("Environment: current date is");
    expect(contexts[0]!.userPrompt).not.toContain("current date and time");
  });

  it("computes incremental delta diff from local git history and injects it into buildUserPrompt", async () => {
    const repo = createTempGitRepo();
    const api = makeOctokit({
      headSha: repo.headSha,
      baseSha: repo.baseSha,
      priorSummarySha: repo.priorSha,
      changedSincePrior: ["src/delta.ts"],
      files: [
        {
          filename: "src/delta.ts",
          patch:
            "@@ -1,3 +1,3 @@\n export function greet(name: string) {\n-  return `hi ${name}`;\n+  return `hey ${name.trim()}`;\n }",
        },
        {
          filename: "src/large.ts",
          patch:
            "@@ -1,3 +1,4 @@\n export function compute(x: number) {\n+  const doubled = x * 2;\n   return doubled;\n }",
        },
      ],
    });
    const contexts: HarnessContext[] = [];
    const harness: Harness = {
      name: "fake",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        contexts.push(ctx);
        return reviewJson([]);
      },
    };

    const produced = await produceReview(makeReq(api, harness, repo.dir));
    expect(produced.diagnostics.incremental).toBe("delta");
    const prompt = contexts[0]!.userPrompt;
    const shortPrior = repo.priorSha.slice(0, 7);
    const shortHead = repo.headSha.slice(0, 7);
    expect(prompt).toContain(
      `Changes since prior review (\`${shortPrior}..${shortHead}\`):`,
    );
    expect(prompt).toContain("-  return `hello ${name}`;");
    expect(prompt).toContain("+  return `hey ${name.trim()}`;");
    expect(prompt.indexOf("Files to reassess")).toBeLessThan(
      prompt.indexOf("Changes since prior review"),
    );
  });

  it("scopes ensemble cacheKeys per harness/model while keeping single-model cacheKey unchanged", async () => {
    const repo = createTempGitRepo();
    const api = makeOctokit({
      headSha: repo.headSha,
      baseSha: repo.baseSha,
      files: [
        {
          filename: "src/delta.ts",
          patch: "@@ -1,2 +1,2 @@\n-old\n+new",
        },
      ],
    });

    const singleContexts: HarnessContext[] = [];
    const singleHarness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        singleContexts.push(ctx);
        return reviewJson([]);
      },
    };
    await produceReview(
      makeReq(api, singleHarness, repo.dir, { model: "openai/gpt-5.4" }),
    );
    expect(singleContexts[0]!.cacheKey).toBe("loupe/acme/app/code");

    const ensembleContexts: HarnessContext[] = [];
    const ensembleHarness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        ensembleContexts.push(ctx);
        return reviewJson([]);
      },
    };
    await produceReview(
      makeReq(api, ensembleHarness, repo.dir, {
        ensembleModels: ["openai/gpt-5.4", "anthropic/claude-opus-4-6"],
      }),
    );
    expect(ensembleContexts.map((c) => c.cacheKey)).toEqual([
      "loupe/acme/app/code/whip/openai/gpt-5.4",
      "loupe/acme/app/code/whip/anthropic/claude-opus-4-6",
    ]);
  });

  it("wires full model provenance, onResolvedModel, verifiedBy, durationMs, trace usage, and drawer attribution", async () => {
    const repo = createTempGitRepo();
    const api = makeOctokit({
      headSha: repo.headSha,
      baseSha: repo.baseSha,
      files: [
        {
          filename: "src/delta.ts",
          patch:
            "@@ -1,3 +1,3 @@\n export function greet(name: string) {\n-  return `hi ${name}`;\n+  return `hey ${name.trim()}`;\n }",
        },
      ],
    });

    const seenEvents: HarnessTraceEvent[] = [];
    const singleHarness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          ctx.onResolvedModel?.("anthropic/claude-sonnet-4-6");
          ctx.trace?.({
            type: "usage",
            inputTokens: 400,
            outputTokens: 80,
            cacheReadTokens: 200,
            cacheWriteTokens: 50,
            totalTokens: 730,
            costUsd: 0.01,
            phase: ctx.phase,
          });
          return JSON.stringify({
            verdicts: [
              { index: 0, real: true, reason: "confirmed" },
              { index: 1, real: true, reason: "confirmed concern" },
            ],
          });
        }
        ctx.onResolvedModel?.("openai/gpt-5.4-mini");
        ctx.trace?.({
          type: "usage",
          inputTokens: 1000,
          outputTokens: 250,
          cacheReadTokens: 600,
          cacheWriteTokens: 100,
          totalTokens: 1950,
          costUsd: 0.02,
          phase: ctx.phase,
        });
        return reviewJson(
          [
            {
              path: "src/delta.ts",
              line: 2,
              severity: "warning",
              title: "Trim crash on null",
              body: "name may be undefined at runtime.",
            },
            {
              path: "src/delta.ts",
              line: 99,
              severity: "nit",
              title: "Off-diff note",
              body: "Not in diff.",
            },
          ],
          {
            concerns: [
              {
                title: "Missing input validation",
                detail: "API boundary does not validate name.",
                severity: "warning",
              },
            ],
          },
        );
      },
    };

    const single = await produceReview(
      makeReq(api, singleHarness, repo.dir, {
        model: "openai/gpt-5.4",
        verifyModel: "anthropic/claude-opus-4-6",
        profile: "assertive",
        trace: (e) => seenEvents.push(e),
      }),
    );

    expect(single.inline[0]!.model).toBe("openai/gpt-5.4-mini");
    expect(single.inline[0]!.verifiedBy).toBe("anthropic/claude-sonnet-4-6");
    expect(single.dropped[0]!.model).toBe("openai/gpt-5.4-mini");
    expect(single.review.concerns[0]!.model).toBe("openai/gpt-5.4-mini");
    expect(single.diagnostics.model).toBe("openai/gpt-5.4-mini");
    expect(single.diagnostics.harness).toBe("whip");
    expect(single.diagnostics.verifyModel).toBe("anthropic/claude-sonnet-4-6");
    expect(single.diagnostics.verifyHarness).toBe("whip");
    expect(single.diagnostics.durationMs).toBeGreaterThanOrEqual(0);
    expect(single.diagnostics.usage).toEqual({
      inputTokens: 1400,
      outputTokens: 330,
      cacheReadTokens: 800,
      cacheWriteTokens: 150,
      costUsd: 0.03,
    });
    expect(seenEvents.filter((e) => e.type === "usage")).toHaveLength(2);

    // Ensemble drawer attribution for Lower-confidence findings and Additional findings.
    const api2 = makeOctokit({
      headSha: repo.headSha,
      baseSha: repo.baseSha,
      files: [
        {
          filename: "src/delta.ts",
          patch:
            "@@ -1,3 +1,3 @@\n export function greet(name: string) {\n-  return `hi ${name}`;\n+  return `hey ${name.trim()}`;\n }",
        },
        {
          filename: "src/large.ts",
          patch:
            "@@ -1,3 +1,4 @@\n export function compute(x: number) {\n+  const doubled = x * 2;\n   return doubled;\n }",
        },
      ],
    });
    const ensembleHarness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          return JSON.stringify({
            verdicts: [
              { index: 0, real: true, reason: "confirmed" },
              { index: 1, real: true, reason: "confirmed" },
            ],
          });
        }
        if (ctx.model === "openai/gpt-5.4") {
          return reviewJson([
            {
              path: "src/delta.ts",
              line: 2,
              severity: "blocker",
              body: "Blocker shared",
            },
            {
              path: "src/large.ts",
              line: 2,
              severity: "nit",
              body: "Shared overflow nit",
            },
            {
              path: "src/large.ts",
              line: 3,
              severity: "nit",
              body: "Minority nit only from gpt",
            },
          ]);
        }
        return reviewJson([
          {
            path: "src/delta.ts",
            line: 2,
            severity: "blocker",
            body: "Blocker shared",
          },
          {
            path: "src/large.ts",
            line: 2,
            severity: "nit",
            body: "Shared overflow nit",
          },
        ]);
      },
    };
    const posted = await runReview(
      makeReq(api2, ensembleHarness, repo.dir, {
        ensembleModels: ["openai/gpt-5.4", "anthropic/claude-opus-4-6"],
        maxComments: 1,
        profile: "assertive",
      }),
    );
    expect(posted.diagnostics.panelModels).toEqual([
      "openai/gpt-5.4",
      "anthropic/claude-opus-4-6",
    ]);
    const commentCall = api2.issues.createComment.mock.calls[0] as
      | [{ body: string }]
      | undefined;
    const summaryBody = commentCall?.[0].body ?? "";
    expect(summaryBody).toContain("Lower-confidence findings");
    expect(summaryBody).toContain("(`gpt-5.4`) Minority nit only from gpt");
    expect(summaryBody).toContain("Additional findings");
    expect(summaryBody).toContain(
      "(`gpt-5.4`, `claude-opus-4-6`) Shared overflow nit",
    );
  });

  it("caps verifyMaxTurns to DEFAULT_VERIFY_MAX_TURNS, repairs invalid verifier JSON, and picks cross-family majority verifier", async () => {
    expect(DEFAULT_VERIFY_MAX_TURNS).toBe(6);
    const repo = createTempGitRepo();
    const api = makeOctokit({
      headSha: repo.headSha,
      baseSha: repo.baseSha,
      files: [
        {
          filename: "src/delta.ts",
          patch:
            "@@ -1,3 +1,3 @@\n export function greet(name: string) {\n-  return `hi ${name}`;\n+  return `hey ${name.trim()}`;\n }",
        },
        {
          filename: "src/large.ts",
          patch:
            "@@ -1,3 +1,4 @@\n export function compute(x: number) {\n+  const doubled = x * 2;\n   return doubled;\n }",
        },
      ],
    });

    // 1) Verify maxTurns cap (20 -> 6) + one-shot JSON repair recovers invalid verifier output.
    const verifyContexts: HarnessContext[] = [];
    const repairHarness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          verifyContexts.push(ctx);
          return "I checked both findings. #0 is real, #1 is not real.";
        }
        if (ctx.phase?.endsWith(":repair")) {
          verifyContexts.push(ctx);
          return JSON.stringify({
            verdicts: [
              { index: 0, real: true, reason: "confirmed" },
              { index: 1, real: false, reason: "false positive" },
            ],
          });
        }
        return reviewJson([
          {
            path: "src/delta.ts",
            line: 2,
            severity: "warning",
            body: "Real issue",
          },
          {
            path: "src/large.ts",
            line: 2,
            severity: "warning",
            body: "False positive",
          },
        ]);
      },
    };
    const repaired = await produceReview(
      makeReq(api, repairHarness, repo.dir, {
        model: "openai/gpt-5.4",
        maxTurns: 20,
      }),
    );
    expect(repaired.diagnostics.verify).toBe("passed");
    expect(repaired.diagnostics.verifyDropped).toBe(1);
    expect(repaired.inline).toHaveLength(1);
    expect(repaired.inline[0]!.body).toBe("Real issue");
    expect(repaired.inline[0]!.verifiedBy).toBe("openai/gpt-5.4");
    expect(verifyContexts).toHaveLength(2);
    expect(verifyContexts[0]!.maxTurns).toBe(6);
    expect(verifyContexts[1]!.agentic).toBe(false);
    expect(verifyContexts[1]!.maxTurns).toBe(1);
    expect(verifyContexts[1]!.reasoning).toBe("low");

    // 2) Lower explicit maxTurns (< 6) is preserved rather than inflated.
    let lowVerifyTurns: number | undefined;
    const lowTurnHarness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          lowVerifyTurns = ctx.maxTurns;
          return JSON.stringify({
            verdicts: [{ index: 0, real: true, reason: "confirmed" }],
          });
        }
        return reviewJson([
          {
            path: "src/delta.ts",
            line: 2,
            severity: "warning",
            body: "Real issue",
          },
        ]);
      },
    };
    await produceReview(
      makeReq(api, lowTurnHarness, repo.dir, {
        model: "openai/gpt-5.4",
        maxTurns: 3,
      }),
    );
    expect(lowVerifyTurns).toBe(3);

    // 3) Majority ensemble verification picks a cross-family surviving leg when verifyModel is unset.
    let chosenMajorityVerifyModel: string | undefined;
    const crossFamilyHarness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          chosenMajorityVerifyModel = ctx.model;
          return JSON.stringify({
            verdicts: [{ index: 0, real: true, reason: "confirmed" }],
          });
        }
        // Two OpenAI legs agree on the finding; Anthropic leg does not.
        if (ctx.model?.startsWith("openai/")) {
          return reviewJson([
            {
              path: "src/delta.ts",
              line: 2,
              severity: "warning",
              body: "Shared openai finding",
            },
          ]);
        }
        return reviewJson([]);
      },
    };
    const crossFamily = await produceReview(
      makeReq(api, crossFamilyHarness, repo.dir, {
        model: "openai/gpt-5.4",
        ensembleModels: [
          "openai/gpt-5.4",
          "openai/gpt-5.4-mini",
          "anthropic/claude-opus-4-6",
        ],
      }),
    );
    expect(chosenMajorityVerifyModel).toBe("anthropic/claude-opus-4-6");
    expect(crossFamily.diagnostics.verifyModel).toBe(
      "anthropic/claude-opus-4-6",
    );
    expect(crossFamily.inline[0]!.verifiedBy).toBe("anthropic/claude-opus-4-6");
  });

  it("skips verify JSON repair when valid JSON omits indices and preserves primary actualVerifyModel when syntax repair runs", async () => {
    const repo = createTempGitRepo();
    const api = makeOctokit({
      headSha: repo.headSha,
      baseSha: repo.baseSha,
      files: [
        {
          filename: "src/delta.ts",
          patch:
            "@@ -1,3 +1,3 @@\n export function greet(name: string) {\n-  return `hi ${name}`;\n+  return `hey ${name.trim()}`;\n }",
        },
        {
          filename: "src/large.ts",
          patch:
            "@@ -1,3 +1,4 @@\n export function compute(x: number) {\n+  const doubled = x * 2;\n   return doubled;\n }",
        },
      ],
    });

    // 1) Valid JSON that omits index #1 must NOT invoke headless JSON repair.
    let repairCalledForMissingIndex = false;
    const missingIndexHarness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (ctx.phase?.endsWith(":repair")) {
          repairCalledForMissingIndex = true;
          return JSON.stringify({
            verdicts: [
              { index: 0, real: true, reason: "kept" },
              { index: 1, real: false, reason: "invented" },
            ],
          });
        }
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          return JSON.stringify({
            verdicts: [{ index: 0, real: true, reason: "confirmed" }],
          });
        }
        return reviewJson([
          {
            path: "src/delta.ts",
            line: 2,
            severity: "warning",
            body: "Issue one",
          },
          {
            path: "src/large.ts",
            line: 2,
            severity: "warning",
            body: "Issue two",
          },
        ]);
      },
    };
    const missingIndexResult = await produceReview(
      makeReq(api, missingIndexHarness, repo.dir, {
        model: "openai/gpt-5.4",
      }),
    );
    expect(repairCalledForMissingIndex).toBe(false);
    expect(missingIndexResult.diagnostics.verify).toBe("invalid");
    expect(missingIndexResult.inline).toHaveLength(2);

    // 2) Syntax failure triggers repair and keeps primary verifier resolved model over repair's model.
    const primaryWinsHarness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (ctx.phase?.endsWith(":repair")) {
          ctx.onResolvedModel?.("google/gemini-2.5-flash");
          return JSON.stringify({
            verdicts: [{ index: 0, real: true, reason: "reformatted" }],
          });
        }
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          ctx.onResolvedModel?.("anthropic/claude-opus-4-6");
          return "Finding #0 is definitely real.";
        }
        return reviewJson([
          {
            path: "src/delta.ts",
            line: 2,
            severity: "warning",
            body: "Real issue",
          },
        ]);
      },
    };
    const primaryWins = await produceReview(
      makeReq(api, primaryWinsHarness, repo.dir, {
        model: "openai/gpt-5.4",
        verifyModel: "anthropic/claude-sonnet-4-6",
      }),
    );
    expect(primaryWins.diagnostics.verify).toBe("passed");
    expect(primaryWins.diagnostics.verifyModel).toBe(
      "anthropic/claude-opus-4-6",
    );
    expect(primaryWins.inline[0]!.verifiedBy).toBe("anthropic/claude-opus-4-6");

    // 3) When primary verifier did not report a resolved model, fall back to repair's resolved model.
    const repairFallbackHarness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (ctx.phase?.endsWith(":repair")) {
          ctx.onResolvedModel?.("anthropic/claude-sonnet-4-6");
          return JSON.stringify({
            verdicts: [{ index: 0, real: true, reason: "reformatted" }],
          });
        }
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          return "Finding #0 is real.";
        }
        return reviewJson([
          {
            path: "src/delta.ts",
            line: 2,
            severity: "warning",
            body: "Real issue",
          },
        ]);
      },
    };
    const repairFallback = await produceReview(
      makeReq(api, repairFallbackHarness, repo.dir, {
        model: "openai/gpt-5.4",
      }),
    );
    expect(repairFallback.diagnostics.verify).toBe("passed");
    expect(repairFallback.diagnostics.verifyModel).toBe(
      "anthropic/claude-sonnet-4-6",
    );
    expect(repairFallback.inline[0]!.verifiedBy).toBe(
      "anthropic/claude-sonnet-4-6",
    );
  });

  it("batches majority ensemble verification per finding using a non-author family verifier", async () => {
    const repo = createTempGitRepo();
    const api = makeOctokit({
      headSha: repo.headSha,
      baseSha: repo.baseSha,
      files: [
        {
          filename: "src/delta.ts",
          patch:
            "@@ -1,3 +1,3 @@\n export function greet(name: string) {\n-  return `hi ${name}`;\n+  return `hey ${name.trim()}`;\n }",
        },
        {
          filename: "src/large.ts",
          patch:
            "@@ -1,3 +1,4 @@\n export function compute(x: number) {\n+  const doubled = x * 2;\n   return doubled;\n }",
        },
      ],
    });

    const verifyCalls: Array<{ model: string | undefined; prompt: string }> =
      [];
    const findingOA = {
      path: "src/delta.ts",
      line: 2,
      severity: "warning" as const,
      title: "Trim crash on null name",
      body: "Calling name.trim() throws when name is undefined at runtime.",
    };
    const findingAG = {
      path: "src/large.ts",
      line: 2,
      severity: "warning" as const,
      title: "Doubling arithmetic error",
      body: "compute multiplies by two instead of adding one to the input.",
    };
    const findingOG = {
      path: "src/large.ts",
      line: 3,
      severity: "blocker" as const,
      title: "Missing overflow guard",
      body: "Returning doubled without clamping overflows safe integers.",
    };

    const threeFamilyHarness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          verifyCalls.push({ model: ctx.model, prompt: ctx.userPrompt });
          return JSON.stringify({
            verdicts: [{ index: 0, real: true, reason: "confirmed" }],
          });
        }
        if (ctx.model === "openai/gpt-5.4") {
          return reviewJson([findingOA, findingOG]);
        }
        if (ctx.model === "anthropic/claude-opus-4-6") {
          return reviewJson([findingOA, findingAG]);
        }
        if (ctx.model === "google/gemini-2.5-pro") {
          return reviewJson([findingAG, findingOG]);
        }
        return reviewJson([]);
      },
    };

    const produced = await produceReview(
      makeReq(api, threeFamilyHarness, repo.dir, {
        model: "openai/gpt-5.4",
        ensembleModels: [
          "openai/gpt-5.4",
          "anthropic/claude-opus-4-6",
          "google/gemini-2.5-pro",
        ],
      }),
    );

    expect(produced.inline).toHaveLength(3);
    expect(verifyCalls).toHaveLength(3);

    const byTitle = new Map(produced.inline.map((f) => [f.title, f]));
    // OpenAI + Anthropic finding -> verified by Google
    expect(byTitle.get("Trim crash on null name")?.verifiedBy).toBe(
      "google/gemini-2.5-pro",
    );
    // Anthropic + Google finding -> verified by OpenAI
    expect(byTitle.get("Doubling arithmetic error")?.verifiedBy).toBe(
      "openai/gpt-5.4",
    );
    // OpenAI + Google finding -> verified by Anthropic
    expect(byTitle.get("Missing overflow guard")?.verifiedBy).toBe(
      "anthropic/claude-opus-4-6",
    );

    // Run-level diagnostics retain all distinct verifier models and harnesses
    expect(produced.diagnostics.verifyModels).toEqual([
      "google/gemini-2.5-pro",
      "openai/gpt-5.4",
      "anthropic/claude-opus-4-6",
    ]);
    expect(produced.diagnostics.verifyHarnesses).toEqual(["whip"]);

    const summaryBody = await publishReview(
      api as unknown as ReviewRequest["octokit"],
      ref,
      produced,
      logger,
      { deferSummary: true },
    );
    expect(summaryBody).toContain(
      "- **Model:** `gpt-5.4` + `claude-opus-4-6` + `gemini-2.5-pro` · verifiers: `gemini-2.5-pro`, `gpt-5.4`, `claude-opus-4-6`",
    );
    expect(summaryBody).toContain(
      '"verifyModels":["gemini-2.5-pro","gpt-5.4","claude-opus-4-6"]',
    );
  });
});

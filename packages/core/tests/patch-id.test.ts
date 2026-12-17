import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Harness, HarnessContext } from "@loupe/harness";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  buildNextPersistedPatchState,
  computeFilePatchId,
  encodePatchesMarker,
  evaluatePatchIdSkip,
  formatCanonicalFileDiff,
  getLastReviewed,
  MAX_PATCH_MARKER_CHARS,
  MAX_PERSISTED_PATCH_FILES,
  MERGE_BASE_DELTA_CAP,
  parseLastPatchesMarker,
  patchIdMatches,
  postReview,
  produceReview,
  resolvePatchIdSkipMode,
  upsertCombinedSummary,
  type DiffFile,
  type PersistedPatchState,
  type ReviewRequest,
} from "../src/index";

const SHA_BASE_1 = "1".repeat(40);
const SHA_BASE_2 = "2".repeat(40);
const SHA_HEAD_1 = "a".repeat(40);
const SHA_HEAD_2 = "b".repeat(40);

function gitPatchIdStable(diffText: string): string {
  const out = execFileSync("git", ["patch-id", "--stable"], {
    input: diffText,
    encoding: "utf8",
  });
  const first = out.trim().split(/\s+/)[0];
  if (!first) {
    throw new Error(`git patch-id returned empty output for:\n${diffText}`);
  }
  return first;
}

function makeLogger() {
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(),
  };
  logger.child.mockReturnValue(logger);
  return logger;
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeRepoFile(root: string, relPath: string, content: string): void {
  const full = join(root, relPath);
  const parent = full.slice(0, full.lastIndexOf("/"));
  if (parent) mkdirSync(parent, { recursive: true });
  writeFileSync(full, content, "utf8");
}

function makeGitRepoWithRebase(): {
  dir: string;
  base1: string;
  base2: string;
  head1: string;
  head2: string;
  patchAHead1: string;
  patchAHead2: string;
  patchBHead2: string;
} {
  const dir = makeTempDir("loupe-patchid-git-");
  const git = (args: string[]) =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    }).trim();

  git(["init", "-b", "main"]);
  writeRepoFile(
    dir,
    "src/a.ts",
    [
      'import { helper } from "./helper";',
      "export function alpha(n: number) {",
      "  return helper(n);",
      "}",
      "",
    ].join("\n"),
  );
  writeRepoFile(
    dir,
    "src/b.ts",
    ["export function beta(x: number) {", "  return x * 2;", "}", ""].join(
      "\n",
    ),
  );
  writeRepoFile(
    dir,
    "src/helper.ts",
    ["export function helper(n: number) {", "  return n + 1;", "}", ""].join(
      "\n",
    ),
  );
  writeRepoFile(
    dir,
    "src/unrelated.ts",
    ["export const UNRELATED = 1;", ""].join("\n"),
  );
  git(["add", "."]);
  git(["commit", "-m", "base1"]);
  const base1 = git(["rev-parse", "HEAD"]);

  // Feature branch push 1: edits src/a.ts and src/b.ts.
  git(["checkout", "-b", "feat"]);
  writeRepoFile(
    dir,
    "src/a.ts",
    [
      'import { helper } from "./helper";',
      "export function alpha(n: number) {",
      "  const doubled = n * 2;",
      "  return helper(doubled);",
      "}",
      "",
    ].join("\n"),
  );
  writeRepoFile(
    dir,
    "src/b.ts",
    ["export function beta(x: number) {", "  return x * 3;", "}", ""].join(
      "\n",
    ),
  );
  git(["add", "."]);
  git(["commit", "-m", "feat push 1"]);
  const head1 = git(["rev-parse", "HEAD"]);

  const extractHunks = (from: string, to: string, file: string): string => {
    const raw = git(["diff", "-U3", `${from}..${to}`, "--", file]);
    const idx = raw.indexOf("@@ ");
    return idx >= 0 ? raw.slice(idx) : "";
  };
  const patchAHead1 = extractHunks(base1, head1, "src/a.ts");

  // Advance main with an unrelated file AND shift line offsets via another commit.
  git(["checkout", "main"]);
  writeRepoFile(
    dir,
    "src/unrelated.ts",
    ["export const UNRELATED = 2;", ""].join("\n"),
  );
  git(["add", "."]);
  git(["commit", "-m", "main unrelated change"]);
  const base2 = git(["rev-parse", "HEAD"]);

  // Rebase feature branch onto base2 and modify src/b.ts while keeping src/a.ts's logical patch.
  git(["checkout", "feat"]);
  git(["rebase", "main"]);
  writeRepoFile(
    dir,
    "src/b.ts",
    ["export function beta(x: number) {", "  return x * 4;", "}", ""].join(
      "\n",
    ),
  );
  git(["add", "."]);
  git(["commit", "-m", "feat push 2"]);
  const head2 = git(["rev-parse", "HEAD"]);

  const patchAHead2 = extractHunks(base2, head2, "src/a.ts");
  const patchBHead2 = extractHunks(base2, head2, "src/b.ts");

  return {
    dir,
    base1,
    base2,
    head1,
    head2,
    patchAHead1,
    patchAHead2,
    patchBHead2,
  };
}

describe("computeFilePatchId (git patch-id --stable parity)", () => {
  it("matches git patch-id --stable across line-number shifts, multi-hunk, omitted counts, CRLF, no-newline, and renames", () => {
    const cases: readonly DiffFile[] = [
      {
        path: "src/foo.ts",
        patch: [
          "@@ -10,3 +10,4 @@ export function foo() {",
          "   const a = 1;",
          "-  return a;",
          "+  const b = a + 1;",
          "+  return b;",
          " }",
        ].join("\n"),
      },
      {
        path: "src/multi.ts",
        patch: [
          "@@ -1,2 +1,3 @@",
          " line1",
          "+added1",
          " line2",
          "@@ -50 +51 @@",
          "-oldSingle",
          "+newSingle",
        ].join("\n"),
      },
      {
        path: "src/nonl.ts",
        patch: [
          "@@ -1,2 +1,2 @@",
          " keep",
          "-oldEnd",
          "\\ No newline at end of file",
          "+newEnd",
          "\\ No newline at end of file",
        ].join("\n"),
      },
      {
        path: "src/crlf.ts",
        patch: [
          "@@ -1,2 +1,3 @@\r",
          " const x = 1;\r",
          "+const y = 2;\r",
          " export { x };\r",
        ].join("\n"),
      },
      {
        path: "src/new-name.ts",
        previousPath: "src/old-name.ts",
        patch: [
          "@@ -1,2 +1,2 @@",
          " export const A = 1;",
          "-export const B = 2;",
          "+export const B = 3;",
        ].join("\n"),
      },
      {
        path: "src/empty-context.ts",
        patch: ["@@ -1,3 +1,4 @@", " a", "", "+b", " c"].join("\n"),
      },
    ];

    for (const file of cases) {
      const canonical = formatCanonicalFileDiff(file);
      expect(canonical).toBeDefined();
      const expected = gitPatchIdStable(canonical!);
      const actual = computeFilePatchId(file);
      expect(actual).toBe(expected);
    }
  });

  it("produces identical patch-id when hunk line numbers shift on rebase", () => {
    const beforeRebase: DiffFile = {
      path: "src/service.ts",
      patch: [
        "@@ -10,4 +10,5 @@ export function run() {",
        "   const x = load();",
        "-  return x;",
        "+  if (!x) throw new Error('missing');",
        "+  return x;",
        " }",
      ].join("\n"),
    };
    const afterRebase: DiffFile = {
      path: "src/service.ts",
      patch: [
        "@@ -245,4 +252,5 @@ export function run() {",
        "   const x = load();",
        "-  return x;",
        "+  if (!x) throw new Error('missing');",
        "+  return x;",
        " }",
      ].join("\n"),
    };

    const idBefore = computeFilePatchId(beforeRebase);
    const idAfter = computeFilePatchId(afterRebase);
    expect(idBefore).toBeDefined();
    expect(idAfter).toBe(idBefore);
    expect(idBefore).toBe(
      gitPatchIdStable(formatCanonicalFileDiff(beforeRebase)!),
    );
    expect(idAfter).toBe(
      gitPatchIdStable(formatCanonicalFileDiff(afterRebase)!),
    );
  });

  it("produces a different patch-id when actual patch content changes", () => {
    const v1: DiffFile = {
      path: "src/service.ts",
      patch: "@@ -1,2 +1,3 @@\n const a = 1;\n+const b = 2;\n export { a };",
    };
    const v2: DiffFile = {
      path: "src/service.ts",
      patch: "@@ -1,2 +1,3 @@\n const a = 1;\n+const b = 3;\n export { a };",
    };
    expect(computeFilePatchId(v1)).not.toBe(computeFilePatchId(v2));
  });

  it("returns undefined when patch is missing or empty", () => {
    expect(
      computeFilePatchId({ path: "bin.png", patch: undefined }),
    ).toBeUndefined();
    expect(
      computeFilePatchId({ path: "empty.ts", patch: "   " }),
    ).toBeUndefined();
  });
});

describe("patches marker persistence & parsing", () => {
  it("round-trips compact baseSha and filePatchIds and enforces caps", () => {
    const patchId = "abcdef0123456789fedcba9876543210abcdef01";
    const marker = encodePatchesMarker("code", {
      baseSha: SHA_BASE_1,
      filePatchIds: {
        "src/a.ts": patchId,
        "src/b.ts": "1234567890abcdef1234567890abcdef12345678",
      },
    });
    expect(marker).toBeDefined();
    expect(marker!.startsWith("<!-- loupe:patches:code ")).toBe(true);
    expect(marker!.endsWith(" -->")).toBe(true);

    const parsed = parseLastPatchesMarker(
      `Some body\n\n${marker}\n<!-- loupe:summary:code sha=${SHA_HEAD_1} -->`,
      "code",
    );
    expect(parsed).toEqual({
      baseSha: SHA_BASE_1,
      filePatchIds: {
        "src/a.ts": patchId.slice(0, 16),
        "src/b.ts": "1234567890abcdef",
      },
    });
    expect(patchIdMatches(parsed!.filePatchIds["src/a.ts"], patchId)).toBe(
      true,
    );
    expect(
      patchIdMatches(
        parsed!.filePatchIds["src/a.ts"],
        "0000000000000000000000000000000000000000",
      ),
    ).toBe(false);

    // Bounded size and file count caps prevent PR comment bloat.
    const many: Record<string, string> = {};
    for (let i = 0; i < MAX_PERSISTED_PATCH_FILES + 80; i += 1) {
      many[`packages/module-${i}/src/very-long-component-filename-${i}.ts`] =
        `${i.toString(16).padStart(40, "a")}`;
    }
    const capped = encodePatchesMarker("code", {
      baseSha: SHA_BASE_1,
      filePatchIds: many,
    });
    expect(capped).toBeDefined();
    expect(capped!.length).toBeLessThanOrEqual(MAX_PATCH_MARKER_CHARS);
    const parsedCapped = parseLastPatchesMarker(capped!, "code");
    expect(parsedCapped).toBeDefined();
    expect(Object.keys(parsedCapped!.filePatchIds).length).toBeLessThanOrEqual(
      MAX_PERSISTED_PATCH_FILES,
    );
  });

  it("ignores inline spoofed patches markers and degraded comments in getLastReviewed", async () => {
    const validMarker = encodePatchesMarker("code", {
      baseSha: SHA_BASE_1,
      filePatchIds: { "src/a.ts": "0123456789abcdef0123456789abcdef01234567" },
    })!;
    expect(
      parseLastPatchesMarker(`prose ${validMarker}`, "code"),
    ).toBeUndefined();

    const makeOctokit = (comments: readonly { body: string }[]) => {
      const api = {
        issues: { listComments: vi.fn() },
        pulls: { listReviews: vi.fn() },
        users: {
          getAuthenticated: vi
            .fn()
            .mockResolvedValue({ data: { login: "loupe-bot" } }),
        },
      };
      return {
        ...api,
        rest: api,
        paginate: vi
          .fn()
          .mockResolvedValueOnce(
            comments.map((c, idx) => ({
              id: idx + 1,
              body: c.body,
              user: { login: "loupe-bot" },
            })),
          )
          .mockResolvedValueOnce([]),
      } as unknown as ReviewRequest["octokit"];
    };

    const clean = await getLastReviewed(
      makeOctokit([
        {
          body: `Summary\n\n${validMarker}\n<!-- loupe:summary:code sha=${SHA_HEAD_1} -->`,
        },
      ]),
      { owner: "o", repo: "r", pull_number: 1 },
      "code",
    );
    expect(clean.unknown).toBe(false);
    if (!clean.unknown) {
      expect(clean.sha).toBe(SHA_HEAD_1);
      expect(clean.patches).toEqual({
        baseSha: SHA_BASE_1,
        filePatchIds: { "src/a.ts": "0123456789abcdef" },
      });
    }

    // Degraded comment must never expose patches (and sha-less degraded resets baseline).
    const degraded = await getLastReviewed(
      makeOctokit([
        {
          body: `Summary\n\n${validMarker}\n<!-- loupe:summary:code degraded=1 attemptedSha=${SHA_HEAD_1} -->`,
        },
      ]),
      { owner: "o", repo: "r", pull_number: 1 },
      "code",
    );
    expect(degraded).toEqual({ unknown: false });

    // Degraded comment carrying prior sha must still omit patches from that degraded comment.
    const degradedWithPrior = await getLastReviewed(
      makeOctokit([
        {
          body: `Summary\n\n${validMarker}\n<!-- loupe:summary:code sha=${SHA_HEAD_1} degraded=1 attemptedSha=${SHA_HEAD_2} -->`,
        },
      ]),
      { owner: "o", repo: "r", pull_number: 1 },
      "code",
    );
    expect(degradedWithPrior).toEqual({ unknown: false, sha: SHA_HEAD_1 });
  });

  it("persists patches marker in postReview and retains it in upsertCombinedSummary", async () => {
    const logger = makeLogger();
    const createdComments: string[] = [];
    const updatedComments: string[] = [];
    const baseOctokit = {
      issues: {
        listComments: vi.fn(),
        createComment: vi.fn().mockImplementation(async ({ body }) => {
          createdComments.push(body);
          return { data: { id: 101 } };
        }),
        updateComment: vi.fn().mockImplementation(async ({ body }) => {
          updatedComments.push(body);
          return { data: { id: 101 } };
        }),
      },
      pulls: {
        listReviews: vi.fn(),
        listReviewComments: vi.fn(),
        createReview: vi.fn().mockResolvedValue({ data: { id: 1 } }),
      },
      users: {
        getAuthenticated: vi
          .fn()
          .mockResolvedValue({ data: { login: "loupe-bot" } }),
      },
      paginate: vi.fn().mockResolvedValue([]),
      graphql: vi.fn().mockResolvedValue({
        repository: {
          pullRequest: {
            reviewThreads: {
              nodes: [],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      }),
    };
    const octokit = {
      ...baseOctokit,
      rest: baseOctokit,
    } as unknown as ReviewRequest["octokit"];

    const patchState: PersistedPatchState = {
      baseSha: SHA_BASE_1,
      filePatchIds: { "src/a.ts": "abcdef0123456789abcdef0123456789abcdef01" },
    };

    const body = await postReview(
      octokit,
      { owner: "o", repo: "r", pull_number: 1 },
      { summary: "Clean", findings: [], concerns: [], highlights: [] },
      [],
      [],
      logger,
      {
        reviewerName: "code",
        headSha: SHA_HEAD_1,
        fileCount: 1,
        deferSummary: true,
        patchState,
      },
    );
    expect(parseLastPatchesMarker(body, "code")).toEqual({
      baseSha: SHA_BASE_1,
      filePatchIds: { "src/a.ts": "abcdef0123456789" },
    });

    // Combined summary posts it first, then retains it on a later update that omits "code".
    const firstCombinedBody = `## 🔍 Loupe review\n\n${body}\n\n<!-- loupe:summary:combined -->`;
    await upsertCombinedSummary(
      octokit,
      { owner: "o", repo: "r", pull_number: 1 },
      firstCombinedBody,
    );
    expect(createdComments).toHaveLength(1);
    expect(parseLastPatchesMarker(createdComments[0]!, "code")).toEqual({
      baseSha: SHA_BASE_1,
      filePatchIds: { "src/a.ts": "abcdef0123456789" },
    });

    const existingList = [
      {
        id: 101,
        body: createdComments[0]!,
        user: { login: "loupe-bot" },
      },
    ];
    const octokitWithExisting = {
      ...baseOctokit,
      rest: baseOctokit,
      paginate: vi.fn().mockResolvedValue(existingList),
      issues: {
        ...baseOctokit.issues,
        listComments: vi.fn().mockResolvedValue({ data: existingList }),
      },
    } as unknown as ReviewRequest["octokit"];
    await upsertCombinedSummary(
      octokitWithExisting,
      { owner: "o", repo: "r", pull_number: 1 },
      "## 🔍 Loupe review\n\nUpdated other reviewer\n\n<!-- loupe:summary:docs sha=" +
        SHA_HEAD_2 +
        " -->\n<!-- loupe:summary:combined -->",
    );
    expect(updatedComments).toHaveLength(1);
    expect(parseLastPatchesMarker(updatedComments[0]!, "code")).toEqual({
      baseSha: SHA_BASE_1,
      filePatchIds: { "src/a.ts": "abcdef0123456789" },
    });
  });
});

describe("resolvePatchIdSkipMode", () => {
  it("defaults to shadow, respects config, and honors LOUPE_PATCH_ID_SKIP kill switch", () => {
    expect(resolvePatchIdSkipMode(undefined, "")).toBe("shadow");
    expect(resolvePatchIdSkipMode({ patchIdSkip: "on" }, "")).toBe("on");
    expect(resolvePatchIdSkipMode({ patchIdSkip: "off" }, "")).toBe("off");
    expect(resolvePatchIdSkipMode({ patchIdSkip: "on" }, "off")).toBe("off");
    expect(resolvePatchIdSkipMode({ patchIdSkip: "shadow" }, "OFF")).toBe(
      "off",
    );
    expect(resolvePatchIdSkipMode({ patchIdSkip: "off" }, "on")).toBe("on");
  });
});

describe("evaluatePatchIdSkip semantic-conflict guard", () => {
  const fileA: DiffFile = {
    path: "src/a.ts",
    patch:
      "@@ -1,2 +1,3 @@\n import { dep } from './dep';\n+export const x = dep();\n export {};",
  };
  const fileAPatchId = computeFilePatchId(fileA)!;
  const priorPatches: PersistedPatchState = {
    baseSha: SHA_BASE_1,
    filePatchIds: { "src/a.ts": fileAPatchId.slice(0, 16) },
  };

  it("skips when patch-id matches, base moved only unrelated files, and no open threads exist", () => {
    const dir = makeTempDir("loupe-guard-ok-");
    try {
      writeRepoFile(
        dir,
        "src/a.ts",
        'import { dep } from "./dep";\nexport const x = dep();\n',
      );
      writeRepoFile(dir, "src/dep.ts", "export function dep() { return 1; }\n");

      const res = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: [fileA],
        priorPatches,
        currentBaseSha: SHA_BASE_2,
        mergeBaseDelta: { status: "ok", files: new Set(["src/unrelated.ts"]) },
        openThreadPaths: { status: "ok", paths: new Set() },
        workdir: dir,
      });
      expect(res.wouldSkipFiles).toEqual(["src/a.ts"]);
      expect(res.keptFiles).toEqual([]);
      expect(res.guardReasons).toEqual({});
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails open when mergeBaseDelta fails, truncates, or baseSha is missing", () => {
    const failed = evaluatePatchIdSkip({
      mode: "on",
      candidateFiles: [fileA],
      priorPatches,
      currentBaseSha: SHA_BASE_2,
      mergeBaseDelta: { status: "failed" },
      openThreadPaths: { status: "ok", paths: new Set() },
    });
    expect(failed.wouldSkipFiles).toEqual([]);
    expect(failed.guardReasons["src/a.ts"]).toContain(
      "merge_base_delta_failed",
    );

    const truncated = evaluatePatchIdSkip({
      mode: "on",
      candidateFiles: [fileA],
      priorPatches,
      currentBaseSha: SHA_BASE_2,
      mergeBaseDelta: { status: "truncated" },
      openThreadPaths: { status: "ok", paths: new Set() },
    });
    expect(truncated.wouldSkipFiles).toEqual([]);
    expect(truncated.guardReasons["src/a.ts"]).toContain(
      "merge_base_delta_truncated",
    );

    const missingBase = evaluatePatchIdSkip({
      mode: "on",
      candidateFiles: [fileA],
      priorPatches,
      currentBaseSha: undefined,
      mergeBaseDelta: { status: "same_base" },
      openThreadPaths: { status: "ok", paths: new Set() },
    });
    expect(missingBase.wouldSkipFiles).toEqual([]);
    expect(missingBase.guardReasons["src/a.ts"]).toContain("missing_base_sha");
  });

  it("fails open when mergeBaseDelta touches a direct dependency, barrel re-export, call site, or manifest", () => {
    const dir = makeTempDir("loupe-guard-deps-");
    try {
      writeRepoFile(
        dir,
        "src/a.ts",
        'import { leaf } from "./barrel";\nexport const x = leaf();\n',
      );
      writeRepoFile(dir, "src/barrel.ts", 'export { leaf } from "./leaf";\n');
      writeRepoFile(
        dir,
        "src/leaf.ts",
        "export function leaf() { return 1; }\n",
      );

      // Barrel re-export transitive dependency changed on base.
      const barrelHit = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: [fileA],
        priorPatches,
        currentBaseSha: SHA_BASE_2,
        mergeBaseDelta: { status: "ok", files: new Set(["src/leaf.ts"]) },
        openThreadPaths: { status: "ok", paths: new Set() },
        workdir: dir,
      });
      expect(barrelHit.wouldSkipFiles).toEqual([]);
      expect(barrelHit.guardReasons["src/a.ts"]).toContain(
        "base_modified_dependency",
      );

      // Caller of a changed export changed on base.
      const callSiteHit = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: [fileA],
        priorPatches,
        currentBaseSha: SHA_BASE_2,
        mergeBaseDelta: { status: "ok", files: new Set(["src/consumer.ts"]) },
        openThreadPaths: { status: "ok", paths: new Set() },
        workdir: dir,
        changedExports: [{ file: "src/a.ts", name: "x" }],
        callSites: new Map([
          [
            "src/a.ts\0x",
            [{ path: "src/consumer.ts", line: 1, text: "console.log(x);" }],
          ],
        ]),
      });
      expect(callSiteHit.wouldSkipFiles).toEqual([]);
      expect(callSiteHit.guardReasons["src/a.ts"]).toContain(
        "base_modified_callsite",
      );

      // Root manifest changed on base.
      const manifestHit = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: [fileA],
        priorPatches,
        currentBaseSha: SHA_BASE_2,
        mergeBaseDelta: { status: "ok", files: new Set(["package.json"]) },
        openThreadPaths: { status: "ok", paths: new Set() },
        workdir: dir,
      });
      expect(manifestHit.wouldSkipFiles).toEqual([]);
      expect(manifestHit.guardReasons["src/a.ts"]).toContain(
        "base_modified_manifest",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails open when open Loupe threads exist on the file or thread lookup fails", () => {
    const withThread = evaluatePatchIdSkip({
      mode: "on",
      candidateFiles: [fileA],
      priorPatches,
      currentBaseSha: SHA_BASE_1,
      mergeBaseDelta: { status: "same_base" },
      openThreadPaths: { status: "ok", paths: new Set(["src/a.ts"]) },
    });
    expect(withThread.wouldSkipFiles).toEqual([]);
    expect(withThread.guardReasons["src/a.ts"]).toContain("open_loupe_thread");

    const lookupFailed = evaluatePatchIdSkip({
      mode: "on",
      candidateFiles: [fileA],
      priorPatches,
      currentBaseSha: SHA_BASE_1,
      mergeBaseDelta: { status: "same_base" },
      openThreadPaths: { status: "failed" },
    });
    expect(lookupFailed.wouldSkipFiles).toEqual([]);
    expect(lookupFailed.guardReasons["src/a.ts"]).toContain(
      "open_threads_lookup_failed",
    );
  });

  it("carries forward only non-conflicting prior patch-ids in buildNextPersistedPatchState", () => {
    const fileB: DiffFile = {
      path: "src/b.ts",
      patch: "@@ -1,1 +1,2 @@\n const b = 1;\n+export const y = 2;",
    };
    const next = buildNextPersistedPatchState({
      incremental: "delta",
      currentBaseSha: SHA_BASE_1,
      scopedFiles: [fileA, fileB],
      coveredPaths: new Set(["src/b.ts"]),
      priorPatches,
      mergeBaseDelta: { status: "same_base" },
    });
    expect(next).toEqual({
      baseSha: SHA_BASE_1,
      filePatchIds: {
        "src/a.ts": fileAPatchId,
        "src/b.ts": computeFilePatchId(fileB)!,
      },
    });
  });
});

describe("produceReview patch-id incremental skip integration", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function makeOctokitForRebase(opts: {
    base1: string;
    base2: string;
    head1: string;
    head2: string;
    priorMarkerBody: string;
    filesAtHead2: readonly { filename: string; patch: string }[];
    deltaHead1ToHead2: readonly string[];
    mergeBaseDeltaFiles: readonly string[];
    mergeBaseError?: boolean;
    openThreads?: readonly { path: string; body: string }[];
  }): ReviewRequest["octokit"] {
    const restApi = {
      pulls: {
        get: vi.fn().mockResolvedValue({
          data: {
            title: "Rebase PR",
            body: "Testing patch-id skip",
            head: { sha: opts.head2 },
            base: { sha: opts.base2 },
            state: "open",
            merged: false,
          },
        }),
        listFiles: vi.fn().mockResolvedValue({
          data: opts.filesAtHead2.map((f) => ({
            filename: f.filename,
            status: "modified",
            patch: f.patch,
          })),
        }),
        listReviews: vi.fn().mockResolvedValue({ data: [] }),
        listReviewComments: vi.fn().mockResolvedValue({ data: [] }),
      },
      issues: {
        listComments: vi.fn().mockResolvedValue({
          data: [{ id: 1, body: opts.priorMarkerBody }],
        }),
      },
      repos: {
        getContent: vi.fn().mockRejectedValue({ status: 404 }),
        compareCommits: vi
          .fn()
          .mockImplementation(
            async ({ base, head }: { base: string; head: string }) => {
              if (base === opts.head1 && head === opts.head2) {
                return {
                  data: {
                    files: opts.deltaHead1ToHead2.map((filename) => ({
                      filename,
                    })),
                  },
                };
              }
              if (base === opts.base1 && head === opts.base2) {
                if (opts.mergeBaseError) {
                  throw new Error("compare API 500");
                }
                return {
                  data: {
                    files: opts.mergeBaseDeltaFiles.map((filename) => ({
                      filename,
                    })),
                  },
                };
              }
              return { data: { files: [] } };
            },
          ),
      },
      users: {
        getAuthenticated: vi.fn().mockResolvedValue({ data: { login: "bot" } }),
      },
    };
    const paginate = vi.fn().mockImplementation(async (endpoint: unknown) => {
      if (endpoint === restApi.pulls.listFiles) {
        return opts.filesAtHead2.map((f) => ({
          filename: f.filename,
          status: "modified",
          patch: f.patch,
        }));
      }
      if (endpoint === restApi.issues.listComments) {
        return [{ id: 1, body: opts.priorMarkerBody, user: { login: "bot" } }];
      }
      return [];
    });
    const graphql = vi.fn().mockResolvedValue({
      repository: {
        pullRequest: {
          reviewThreads: {
            nodes: (opts.openThreads ?? []).map((t, i) => ({
              id: `T_${i}`,
              isResolved: false,
              path: t.path,
              line: 2,
              originalLine: 2,
              comments: {
                nodes: [
                  {
                    id: `C_${i}`,
                    databaseId: 100 + i,
                    body: t.body,
                    author: { login: "bot" },
                    createdAt: "2026-01-01T00:00:00Z",
                  },
                ],
              },
            })),
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      },
    });
    return {
      ...restApi,
      rest: restApi,
      paginate,
      graphql,
    } as unknown as ReviewRequest["octokit"];
  }

  function makeRecordingHarness(): {
    harness: Harness;
    contexts: HarnessContext[];
  } {
    const contexts: HarnessContext[] = [];
    const harness: Harness = {
      name: "fake",
      credentialKeys: [],
      available: () => Promise.resolve(true),
      review: async (ctx) => {
        contexts.push(ctx);
        return JSON.stringify({
          summary: "ok",
          findings: [],
          concerns: [],
        });
      },
    };
    return { harness, contexts };
  }

  it("logs patchIdSkipShadow telemetry in shadow mode without skipping any file", async () => {
    const repo = makeGitRepoWithRebase();
    try {
      const priorIdA = computeFilePatchId({
        path: "src/a.ts",
        patch: repo.patchAHead1,
      })!;
      const priorMarker = encodePatchesMarker("code", {
        baseSha: repo.base1,
        filePatchIds: {
          "src/a.ts": priorIdA,
          "src/b.ts": "0".repeat(40),
        },
      })!;
      const priorBody = `Prior review\n\n${priorMarker}\n<!-- loupe:summary:code sha=${repo.head1} -->`;

      const octokit = makeOctokitForRebase({
        base1: repo.base1,
        base2: repo.base2,
        head1: repo.head1,
        head2: repo.head2,
        priorMarkerBody: priorBody,
        filesAtHead2: [
          { filename: "src/a.ts", patch: repo.patchAHead2 },
          { filename: "src/b.ts", patch: repo.patchBHead2 },
        ],
        deltaHead1ToHead2: ["src/a.ts", "src/b.ts"],
        mergeBaseDeltaFiles: ["src/unrelated.ts"],
      });

      const logger = makeLogger();
      const { harness, contexts } = makeRecordingHarness();
      const produced = await produceReview({
        octokit,
        ref: { owner: "o", repo: "r", pull_number: 1 },
        harness,
        workdir: repo.dir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        verify: false,
        incremental: { patchIdSkip: "shadow" },
        logger,
      });

      expect(contexts).toHaveLength(1);
      expect(produced.fileCount).toBe(2);
      expect(produced.refreshPaths.has("src/a.ts")).toBe(true);
      expect(produced.refreshPaths.has("src/b.ts")).toBe(true);
      expect(produced.diagnostics.patchIdShadowWouldSkip).toBe(1);
      expect(produced.diagnostics.patchIdSkipped).toBeUndefined();

      const shadowCall = logger.info.mock.calls.find(
        (c) => c[0] === "Patch-id incremental skip shadow evaluation",
      );
      expect(shadowCall).toBeDefined();
      expect(shadowCall?.[1]?.patchIdSkipShadow).toMatchObject({
        mode: "shadow",
        wouldSkipFiles: ["src/a.ts"],
        keptFiles: ["src/b.ts"],
      });
    } finally {
      rmSync(repo.dir, { recursive: true, force: true });
    }
  });

  it("skips matching rebased files in 'on' mode while keeping full pr.diff on disk and excluding skipped files from refreshPaths", async () => {
    const repo = makeGitRepoWithRebase();
    try {
      const priorIdA = computeFilePatchId({
        path: "src/a.ts",
        patch: repo.patchAHead1,
      })!;
      const priorMarker = encodePatchesMarker("code", {
        baseSha: repo.base1,
        filePatchIds: {
          "src/a.ts": priorIdA,
          "src/b.ts": "0".repeat(40),
        },
      })!;
      const priorBody = `Prior review\n\n${priorMarker}\n<!-- loupe:summary:code sha=${repo.head1} -->`;

      const octokit = makeOctokitForRebase({
        base1: repo.base1,
        base2: repo.base2,
        head1: repo.head1,
        head2: repo.head2,
        priorMarkerBody: priorBody,
        filesAtHead2: [
          { filename: "src/a.ts", patch: repo.patchAHead2 },
          { filename: "src/b.ts", patch: repo.patchBHead2 },
        ],
        deltaHead1ToHead2: ["src/a.ts", "src/b.ts"],
        mergeBaseDeltaFiles: ["src/unrelated.ts"],
      });

      const logger = makeLogger();
      let diffOnDiskDuringReview = "";
      const harness: Harness = {
        name: "fake",
        credentialKeys: [],
        available: () => Promise.resolve(true),
        review: async (ctx) => {
          const diffFile = ctx.allowedReadPaths?.[0];
          if (diffFile) {
            diffOnDiskDuringReview = readFileSync(diffFile, "utf8");
          }
          return JSON.stringify({ summary: "ok", findings: [], concerns: [] });
        },
      };

      const produced = await produceReview({
        octokit,
        ref: { owner: "o", repo: "r", pull_number: 1 },
        harness,
        workdir: repo.dir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        verify: false,
        incremental: { patchIdSkip: "on" },
        logger,
      });

      expect(produced.fileCount).toBe(1);
      expect(produced.diagnostics.patchIdSkipped).toBe(1);
      // Skipped file must NEVER enter refreshPaths.
      expect(produced.refreshPaths.has("src/a.ts")).toBe(false);
      expect(produced.refreshPaths.has("src/b.ts")).toBe(true);
      // Full PR diff on disk still contains src/a.ts for cross-file context.
      expect(diffOnDiskDuringReview).toContain("src/a.ts");
      expect(diffOnDiskDuringReview).toContain("src/b.ts");
    } finally {
      rmSync(repo.dir, { recursive: true, force: true });
    }
  });

  it("skips harness when all delta files match in 'on' mode while still running verifyCommand, and fails open if verifyCommand fails", async () => {
    const repo = makeGitRepoWithRebase();
    try {
      const priorIdA = computeFilePatchId({
        path: "src/a.ts",
        patch: repo.patchAHead1,
      })!;
      const priorMarker = encodePatchesMarker("code", {
        baseSha: repo.base1,
        filePatchIds: { "src/a.ts": priorIdA },
      })!;
      const priorBody = `Prior review\n\n${priorMarker}\n<!-- loupe:summary:code sha=${repo.head1} -->`;

      // 1) Clean verifyCommand -> skips harness completely, still reports typeCheck: "ran".
      const octokitClean = makeOctokitForRebase({
        base1: repo.base1,
        base2: repo.base2,
        head1: repo.head1,
        head2: repo.head2,
        priorMarkerBody: priorBody,
        filesAtHead2: [{ filename: "src/a.ts", patch: repo.patchAHead2 }],
        deltaHead1ToHead2: ["src/a.ts"],
        mergeBaseDeltaFiles: ["src/unrelated.ts"],
      });
      const recClean = makeRecordingHarness();
      const skipped = await produceReview({
        octokit: octokitClean,
        ref: { owner: "o", repo: "r", pull_number: 1 },
        harness: recClean.harness,
        workdir: repo.dir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        verify: true,
        verifyCommand: "exit 0",
        incremental: { patchIdSkip: "on" },
        logger: makeLogger(),
      });
      expect(recClean.contexts).toHaveLength(0);
      expect(skipped.empty).toBeDefined();
      expect(skipped.diagnostics.patchIdSkipped).toBe(1);
      expect(skipped.diagnostics.typeCheck).toBe("ran");

      // 2) Failing verifyCommand -> fails open and invokes harness!
      const octokitFail = makeOctokitForRebase({
        base1: repo.base1,
        base2: repo.base2,
        head1: repo.head1,
        head2: repo.head2,
        priorMarkerBody: priorBody,
        filesAtHead2: [{ filename: "src/a.ts", patch: repo.patchAHead2 }],
        deltaHead1ToHead2: ["src/a.ts"],
        mergeBaseDeltaFiles: ["src/unrelated.ts"],
      });
      const recFail = makeRecordingHarness();
      const failedOpen = await produceReview({
        octokit: octokitFail,
        ref: { owner: "o", repo: "r", pull_number: 1 },
        harness: recFail.harness,
        workdir: repo.dir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        verify: true,
        verifyCommand:
          "echo 'src/a.ts(3,1): error TS2345: type mismatch' >&2; exit 2",
        incremental: { patchIdSkip: "on" },
        logger: makeLogger(),
      });
      expect(recFail.contexts).toHaveLength(1);
      expect(failedOpen.empty).toBeUndefined();
      expect(failedOpen.fileCount).toBe(1);
      expect(failedOpen.diagnostics.typeCheck).toBe("ran");
    } finally {
      rmSync(repo.dir, { recursive: true, force: true });
    }
  });

  it("honors LOUPE_PATCH_ID_SKIP=off kill switch to override both 'on' and 'shadow'", async () => {
    const repo = makeGitRepoWithRebase();
    try {
      vi.stubEnv("LOUPE_PATCH_ID_SKIP", "off");
      const priorIdA = computeFilePatchId({
        path: "src/a.ts",
        patch: repo.patchAHead1,
      })!;
      const priorMarker = encodePatchesMarker("code", {
        baseSha: repo.base1,
        filePatchIds: { "src/a.ts": priorIdA },
      })!;
      const priorBody = `Prior review\n\n${priorMarker}\n<!-- loupe:summary:code sha=${repo.head1} -->`;

      const octokit = makeOctokitForRebase({
        base1: repo.base1,
        base2: repo.base2,
        head1: repo.head1,
        head2: repo.head2,
        priorMarkerBody: priorBody,
        filesAtHead2: [{ filename: "src/a.ts", patch: repo.patchAHead2 }],
        deltaHead1ToHead2: ["src/a.ts"],
        mergeBaseDeltaFiles: ["src/unrelated.ts"],
      });
      const logger = makeLogger();
      const { harness, contexts } = makeRecordingHarness();
      const produced = await produceReview({
        octokit,
        ref: { owner: "o", repo: "r", pull_number: 1 },
        harness,
        workdir: repo.dir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        verify: false,
        incremental: { patchIdSkip: "on" },
        logger,
      });

      expect(contexts).toHaveLength(1);
      expect(produced.empty).toBeUndefined();
      expect(produced.diagnostics.patchIdSkipped).toBeUndefined();
      expect(produced.diagnostics.patchIdShadowWouldSkip).toBeUndefined();
      expect(
        logger.info.mock.calls.some(
          (c) => c[0] === "Patch-id incremental skip shadow evaluation",
        ),
      ).toBe(false);
    } finally {
      rmSync(repo.dir, { recursive: true, force: true });
    }
  });

  it("fails open in 'on' mode when open Loupe threads exist or mergeBaseDelta hits 300-file cap", async () => {
    const repo = makeGitRepoWithRebase();
    try {
      const priorIdA = computeFilePatchId({
        path: "src/a.ts",
        patch: repo.patchAHead1,
      })!;
      const priorMarker = encodePatchesMarker("code", {
        baseSha: repo.base1,
        filePatchIds: { "src/a.ts": priorIdA },
      })!;
      const priorBody = `Prior review\n\n${priorMarker}\n<!-- loupe:summary:code sha=${repo.head1} -->`;

      // Open Loupe thread on src/a.ts forces review even though patch-id matches.
      const octokitThread = makeOctokitForRebase({
        base1: repo.base1,
        base2: repo.base2,
        head1: repo.head1,
        head2: repo.head2,
        priorMarkerBody: priorBody,
        filesAtHead2: [{ filename: "src/a.ts", patch: repo.patchAHead2 }],
        deltaHead1ToHead2: ["src/a.ts"],
        mergeBaseDeltaFiles: ["src/unrelated.ts"],
        openThreads: [
          {
            path: "src/a.ts",
            body: `**blocker**: Fix overflow here.\n\n<!-- loupe:code sha=${repo.head1} -->`,
          },
        ],
      });
      const recThread = makeRecordingHarness();
      const producedThread = await produceReview({
        octokit: octokitThread,
        ref: { owner: "o", repo: "r", pull_number: 1 },
        harness: recThread.harness,
        workdir: repo.dir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        verify: false,
        incremental: { patchIdSkip: "on" },
        logger: makeLogger(),
      });
      expect(recThread.contexts).toHaveLength(1);
      expect(producedThread.empty).toBeUndefined();

      // 300-file mergeBaseDelta cap forces fail-open (use non-git workdir so local git doesn't override API compare).
      const plainDir = makeTempDir("loupe-patchid-cap-");
      try {
        writeRepoFile(
          plainDir,
          "src/a.ts",
          'import { helper } from "./helper";\nexport const x = helper(1);\n',
        );
        writeRepoFile(
          plainDir,
          "src/helper.ts",
          "export const helper = (n: number) => n;\n",
        );
        const manyBaseFiles = Array.from(
          { length: MERGE_BASE_DELTA_CAP },
          (_, i) => `other/file-${i}.ts`,
        );
        const octokitCap = makeOctokitForRebase({
          base1: SHA_BASE_1,
          base2: SHA_BASE_2,
          head1: SHA_HEAD_1,
          head2: SHA_HEAD_2,
          priorMarkerBody: `Prior\n\n${encodePatchesMarker("code", { baseSha: SHA_BASE_1, filePatchIds: { "src/a.ts": priorIdA } })!}\n<!-- loupe:summary:code sha=${SHA_HEAD_1} -->`,
          filesAtHead2: [{ filename: "src/a.ts", patch: repo.patchAHead2 }],
          deltaHead1ToHead2: ["src/a.ts"],
          mergeBaseDeltaFiles: manyBaseFiles,
        });
        const recCap = makeRecordingHarness();
        const producedCap = await produceReview({
          octokit: octokitCap,
          ref: { owner: "o", repo: "r", pull_number: 1 },
          harness: recCap.harness,
          workdir: plainDir,
          harnessEnv: {},
          conventionPaths: [],
          reviewerName: "code",
          verify: false,
          incremental: { patchIdSkip: "on" },
          logger: makeLogger(),
        });
        expect(recCap.contexts).toHaveLength(1);
        expect(producedCap.empty).toBeUndefined();
      } finally {
        rmSync(plainDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(repo.dir, { recursive: true, force: true });
    }
  });
});

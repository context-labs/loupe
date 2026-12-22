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

import {
  HarnessError,
  type Harness,
  type HarnessContext,
} from "@loupe/harness";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  changedFilesBetweenViaGit,
  isDegraded,
  resolveGitFileModes,
} from "../src/github";
import {
  buildNextPersistedPatchState,
  changedFilesBetweenTrees,
  computeFilePatchId,
  computeFileSkipFingerprint,
  computeFileStrictPatchId,
  encodePatchesMarker,
  evaluatePatchIdSkip,
  formatCanonicalFileDiff,
  getLastReviewed,
  listOpenLoupeFindingsDetailed,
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

  it("preserves whitespace, indentation, hunk coordinates, and headings in strict skip fingerprints", () => {
    const original: DiffFile = {
      path: "src/auth.ts",
      patch: [
        "@@ -10,3 +10,3 @@ export function role() {",
        " export function role() {",
        '-  return "guest";',
        '+  return "admin user";',
        " }",
      ].join("\n"),
    };
    const relocatedToOtherBlock: DiffFile = {
      path: "src/auth.ts",
      patch: [
        "@@ -95,3 +95,3 @@ export function fallbackRole() {",
        " export function role() {",
        '-  return "guest";',
        '+  return "admin user";',
        " }",
      ].join("\n"),
    };
    const whitespaceEdit: DiffFile = {
      path: "src/auth.ts",
      patch: [
        "@@ -10,3 +10,3 @@ export function role() {",
        " export function role() {",
        '-  return "guest";',
        '+  return "adminuser";',
        " }",
      ].join("\n"),
    };

    // git patch-id --stable intentionally ignores whitespace and hunk offsets.
    expect(computeFilePatchId(original)).toBe(
      computeFilePatchId(whitespaceEdit),
    );
    expect(computeFilePatchId(original)).toBe(
      computeFilePatchId(relocatedToOtherBlock),
    );
    // Strict fingerprint and composite skip fingerprint reject BOTH whitespace
    // edits and relocating an identical edit to another function/block.
    expect(computeFileStrictPatchId(original)).not.toBe(
      computeFileStrictPatchId(whitespaceEdit),
    );
    expect(computeFileSkipFingerprint(original)).not.toBe(
      computeFileSkipFingerprint(whitespaceEdit),
    );
    expect(
      patchIdMatches(
        computeFileSkipFingerprint(original),
        computeFileSkipFingerprint(whitespaceEdit),
      ),
    ).toBe(false);
    expect(computeFileStrictPatchId(original)).not.toBe(
      computeFileStrictPatchId(relocatedToOtherBlock),
    );
    expect(
      patchIdMatches(
        computeFileSkipFingerprint(original),
        computeFileSkipFingerprint(relocatedToOtherBlock),
      ),
    ).toBe(false);

    // Python indentation change must also produce a distinct skip fingerprint.
    const pyBefore: DiffFile = {
      path: "pkg/guard.py",
      patch: "@@ -1,2 +1,3 @@\n if ok:\n+    allow()\n     return True",
    };
    const pyAfter: DiffFile = {
      path: "pkg/guard.py",
      patch: "@@ -1,2 +1,3 @@\n if ok:\n+  allow()\n     return True",
    };
    expect(computeFileSkipFingerprint(pyBefore)).not.toBe(
      computeFileSkipFingerprint(pyAfter),
    );

    // Legacy single-hash patch IDs fail open (never match composite tokens).
    expect(
      patchIdMatches("abcdef0123456789", computeFileSkipFingerprint(original)),
    ).toBe(false);
  });
});

describe("patches marker persistence & parsing", () => {
  it("round-trips compact baseSha and filePatchIds and enforces caps", () => {
    const patchIdA =
      "abcdef0123456789fedcba9876543210abcdef01.11223344556677889900aabbccddeeff";
    const patchIdB =
      "1234567890abcdef1234567890abcdef12345678.ffeeddccbbaa99887766554433221100";
    const marker = encodePatchesMarker("code", {
      baseSha: SHA_BASE_1,
      filePatchIds: {
        "src/a.ts": patchIdA,
        "src/b.ts": patchIdB,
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
        "src/a.ts": "abcdef0123456789.1122334455667788",
        "src/b.ts": "1234567890abcdef.ffeeddccbbaa9988",
      },
    });
    expect(patchIdMatches(parsed!.filePatchIds["src/a.ts"], patchIdA)).toBe(
      true,
    );
    expect(
      patchIdMatches(
        parsed!.filePatchIds["src/a.ts"],
        "0000000000000000000000000000000000000000.11223344556677889900aabbccddeeff",
      ),
    ).toBe(false);
    expect(
      patchIdMatches(
        parsed!.filePatchIds["src/a.ts"],
        "abcdef0123456789fedcba9876543210abcdef01.00000000000000000000000000000000",
      ),
    ).toBe(false);

    // Bounded size and file count caps prevent PR comment bloat.
    const many: Record<string, string> = {};
    for (let i = 0; i < MAX_PERSISTED_PATCH_FILES + 80; i += 1) {
      const hex = i.toString(16).padStart(16, "a");
      many[`packages/module-${i}/src/very-long-component-filename-${i}.ts`] =
        `${hex}.${hex}`;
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
    const token =
      "0123456789abcdef0123456789abcdef01234567.fedcba9876543210fedcba9876543210";
    const validMarker = encodePatchesMarker("code", {
      baseSha: SHA_BASE_1,
      filePatchIds: { "src/a.ts": token },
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
        filePatchIds: { "src/a.ts": "0123456789abcdef.fedcba9876543210" },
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
      filePatchIds: {
        "src/a.ts": "abcdef0123456789.0123456789abcdef",
      },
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
      filePatchIds: { "src/a.ts": "abcdef0123456789.0123456789abcdef" },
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
      filePatchIds: { "src/a.ts": "abcdef0123456789.0123456789abcdef" },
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
      filePatchIds: { "src/a.ts": "abcdef0123456789.0123456789abcdef" },
    });
  });

  it("evicts optional patch markers before retained reviewer SHA markers when near the 65,000-char limit", async () => {
    // Construct an existing combined summary holding 20 omitted reviewers each
    // with a ~3,500-char patches marker (~70,000 chars total) plus a SHA marker.
    const retainedBlocks: string[] = [];
    const expectedReviewers: string[] = [];
    for (let i = 0; i < 20; i++) {
      const reviewer = `rev-${i}`;
      expectedReviewers.push(reviewer);
      const filePatchIds: Record<string, string> = {};
      for (let f = 0; f < 50; f++) {
        filePatchIds[`packages/pkg-${i}/src/very-long-module-name-${f}.ts`] =
          "abcdef0123456789.0123456789abcdef";
      }
      const patchMarker = encodePatchesMarker(reviewer, {
        baseSha: SHA_BASE_1,
        filePatchIds,
      })!;
      retainedBlocks.push(patchMarker);
      retainedBlocks.push(
        `<!-- loupe:summary:${reviewer} sha=${SHA_HEAD_1} -->`,
      );
    }
    const existingBody = [
      "## 🔍 Loupe review",
      "",
      retainedBlocks.join("\n\n"),
      "<!-- loupe:summary:combined -->",
    ].join("\n\n");

    const updatedComments: string[] = [];
    const restApi = {
      users: {
        getAuthenticated: vi
          .fn()
          .mockResolvedValue({ data: { login: "loupe-bot" } }),
      },
      issues: {
        listComments: vi.fn().mockResolvedValue({
          data: [{ id: 202, body: existingBody, user: { login: "loupe-bot" } }],
        }),
        createComment: vi.fn(),
        updateComment: vi.fn().mockImplementation(async ({ body }) => {
          updatedComments.push(body as string);
          return { data: { id: 202 } };
        }),
      },
    };
    const octokit = {
      ...restApi,
      rest: restApi,
      paginate: vi
        .fn()
        .mockResolvedValue([
          { id: 202, body: existingBody, user: { login: "loupe-bot" } },
        ]),
    } as unknown as ReviewRequest["octokit"];

    await upsertCombinedSummary(
      octokit,
      { owner: "o", repo: "r", pull_number: 1 },
      `## 🔍 Loupe review\n\nUpdated docs reviewer\n\n<!-- loupe:summary:docs sha=${SHA_HEAD_2} -->\n<!-- loupe:summary:combined -->`,
    );

    expect(updatedComments).toHaveLength(1);
    const finalBody = updatedComments[0]!;
    expect(finalBody.length).toBeLessThanOrEqual(65_000);
    // Every omitted reviewer's SHA checkpoint MUST survive even though optional
    // patch markers overflowed the 65,000-char cap.
    for (const reviewer of expectedReviewers) {
      expect(finalBody).toContain(
        `<!-- loupe:summary:${reviewer} sha=${SHA_HEAD_1} -->`,
      );
    }
    expect(finalBody).toContain(
      `<!-- loupe:summary:docs sha=${SHA_HEAD_2} -->`,
    );
    expect(finalBody).toContain("<!-- loupe:summary:combined -->");
  });
});

describe("resolvePatchIdSkipMode", () => {
  it("defaults to shadow, respects config and explicit envOverride without reading process.env", () => {
    vi.stubEnv("LOUPE_PATCH_ID_SKIP", "off");
    expect(resolvePatchIdSkipMode(undefined)).toBe("shadow");
    expect(resolvePatchIdSkipMode({ patchIdSkip: "on" })).toBe("on");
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
  const fileAPatchId = computeFileSkipFingerprint(fileA)!;
  const priorPatches: PersistedPatchState = {
    baseSha: SHA_BASE_1,
    filePatchIds: { "src/a.ts": fileAPatchId },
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

  it("detects Python relative sibling module imports including parenthesized lists", () => {
    const dir = makeTempDir("loupe-guard-py-");
    try {
      const pyFile: DiffFile = {
        path: "pkg/service.py",
        patch:
          "@@ -1,2 +1,3 @@\n from . import helper\n+def run(): return helper.go()\n",
      };
      writeRepoFile(
        dir,
        "pkg/service.py",
        [
          "from . import helper",
          "from . import (",
          "    utils as u,  # trailing comment",
          "    other_mod,",
          ")",
          "def run():",
          "    return helper.go() + u.val() + other_mod.x()",
          "",
        ].join("\n"),
      );
      const pyPrior: PersistedPatchState = {
        baseSha: SHA_BASE_1,
        filePatchIds: {
          "pkg/service.py": computeFileSkipFingerprint(pyFile)!,
        },
      };

      const singleHit = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: [pyFile],
        priorPatches: pyPrior,
        currentBaseSha: SHA_BASE_2,
        mergeBaseDelta: { status: "ok", files: new Set(["pkg/helper.py"]) },
        openThreadPaths: { status: "ok", paths: new Set() },
        workdir: dir,
      });
      expect(singleHit.wouldSkipFiles).toEqual([]);
      expect(singleHit.guardReasons["pkg/service.py"]).toContain(
        "base_modified_dependency",
      );

      const parenHit = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: [pyFile],
        priorPatches: pyPrior,
        currentBaseSha: SHA_BASE_2,
        mergeBaseDelta: { status: "ok", files: new Set(["pkg/utils.py"]) },
        openThreadPaths: { status: "ok", paths: new Set() },
        workdir: dir,
      });
      expect(parenHit.wouldSkipFiles).toEqual([]);
      expect(parenHit.guardReasons["pkg/service.py"]).toContain(
        "base_modified_dependency",
      );

      // Bare single-segment Python import (`import helper`) in root-level
      // `service.py` must also match local `helper.py` and `helper/__init__.py`.
      const rootPy: DiffFile = {
        path: "service.py",
        patch:
          "@@ -1,2 +1,3 @@\n import helper\n+def main(): return helper.go()\n",
      };
      writeRepoFile(
        dir,
        "service.py",
        "import helper\ndef main():\n    return helper.go()\n",
      );
      const rootPrior: PersistedPatchState = {
        baseSha: SHA_BASE_1,
        filePatchIds: { "service.py": computeFileSkipFingerprint(rootPy)! },
      };
      for (const baseFile of [
        "helper.py",
        "helper/__init__.py",
        "lib/helper.py",
      ]) {
        const bareHit = evaluatePatchIdSkip({
          mode: "on",
          candidateFiles: [rootPy],
          priorPatches: rootPrior,
          currentBaseSha: SHA_BASE_2,
          mergeBaseDelta: { status: "ok", files: new Set([baseFile]) },
          openThreadPaths: { status: "ok", paths: new Set() },
          workdir: dir,
        });
        expect(bareHit.wouldSkipFiles).toEqual([]);
        expect(bareHit.guardReasons["service.py"]).toContain(
          "base_modified_dependency",
        );
      }

      // Moving an identical edit from one function block to another on the same
      // merge base must NOT skip.
      const editInFnA: DiffFile = {
        path: "src/dup.ts",
        patch: [
          "@@ -5,3 +5,3 @@ function fnA() {",
          "   const v = read();",
          "-  return v;",
          "+  return v + 1;",
          " }",
        ].join("\n"),
      };
      const editMovedToFnB: DiffFile = {
        path: "src/dup.ts",
        patch: [
          "@@ -40,3 +40,3 @@ function fnB() {",
          "   const v = read();",
          "-  return v;",
          "+  return v + 1;",
          " }",
        ].join("\n"),
      };
      const movedEval = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: [editMovedToFnB],
        priorPatches: {
          baseSha: SHA_BASE_1,
          filePatchIds: {
            "src/dup.ts": computeFileSkipFingerprint(editInFnA)!,
          },
        },
        currentBaseSha: SHA_BASE_1,
        mergeBaseDelta: { status: "same_base" },
        openThreadPaths: { status: "ok", paths: new Set() },
      });
      expect(movedEval.wouldSkipFiles).toEqual([]);
      expect(movedEval.guardReasons["src/dup.ts"]).toContain(
        "patch_id_changed",
      );

      // Deleted CommonJS module: if base deletes `helper.js` while
      // `helper/index.js` exists in checkout, `require('./helper')` must still
      // trigger `base_modified_dependency`.
      writeRepoFile(
        dir,
        "cjs/app.js",
        'const h = require("./helper");\nmodule.exports = () => h();\n',
      );
      writeRepoFile(dir, "cjs/helper/index.js", "module.exports = () => 2;\n");
      const cjsFile: DiffFile = {
        path: "cjs/app.js",
        patch:
          '@@ -1,2 +1,2 @@\n const h = require("./helper");\n-module.exports = () => h();\n+module.exports = () => h() + 1;',
      };
      const cjsEval = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: [cjsFile],
        priorPatches: {
          baseSha: SHA_BASE_1,
          filePatchIds: { "cjs/app.js": computeFileSkipFingerprint(cjsFile)! },
        },
        currentBaseSha: SHA_BASE_2,
        mergeBaseDelta: { status: "ok", files: new Set(["cjs/helper.js"]) },
        openThreadPaths: { status: "ok", paths: new Set() },
        workdir: dir,
      });
      expect(cjsEval.wouldSkipFiles).toEqual([]);
      expect(cjsEval.guardReasons["cjs/app.js"]).toContain(
        "base_modified_dependency",
      );

      // Go module import path resolution via go.mod: base change to
      // `internal/limits/rules.go` blocks skipping `cmd/server/main.go`.
      writeRepoFile(dir, "go.mod", "module example.com/acme/app\n\ngo 1.23\n");
      writeRepoFile(
        dir,
        "cmd/server/main.go",
        [
          "package main",
          'import "example.com/acme/app/internal/limits"',
          "func main() { limits.Check() }",
          "",
        ].join("\n"),
      );
      const goFile: DiffFile = {
        path: "cmd/server/main.go",
        patch:
          '@@ -1,3 +1,3 @@\n package main\n import "example.com/acme/app/internal/limits"\n-func main() { limits.Check() }\n+func main() { limits.Check(); println("ok") }',
      };
      const goEval = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: [goFile],
        priorPatches: {
          baseSha: SHA_BASE_1,
          filePatchIds: {
            "cmd/server/main.go": computeFileSkipFingerprint(goFile)!,
          },
        },
        currentBaseSha: SHA_BASE_2,
        mergeBaseDelta: {
          status: "ok",
          files: new Set(["internal/limits/rules.go"]),
        },
        openThreadPaths: { status: "ok", paths: new Set() },
        workdir: dir,
      });
      expect(goEval.wouldSkipFiles).toEqual([]);
      expect(goEval.guardReasons["cmd/server/main.go"]).toContain(
        "base_modified_dependency",
      );

      // Base-modified callers (both in-PR and external callers omitted from the
      // bounded prompt call-site map) must trigger `base_modified_callsite`.
      writeRepoFile(
        dir,
        "src/exporter.ts",
        "export function computeLimit(n: number) { return n + 1; }\nexport function $computeLimit(n: number) { return n + 2; }\n",
      );
      writeRepoFile(
        dir,
        "src/in-pr-caller.ts",
        'import { computeLimit } from "./exporter";\nexport const v = computeLimit(5);\n',
      );
      writeRepoFile(
        dir,
        "src/capped-external-caller.ts",
        'import { computeLimit } from "./exporter";\nexport const w = computeLimit(9);\n',
      );
      writeRepoFile(
        dir,
        "src/dollar-caller.ts",
        'import { $computeLimit } from "./exporter";\nexport const d = $computeLimit(3);\n',
      );
      const expFile: DiffFile = {
        path: "src/exporter.ts",
        patch:
          "@@ -1,2 +1,2 @@\n-export function computeLimit(n: number) { return n; }\n-export function $computeLimit(n: number) { return n; }\n+export function computeLimit(n: number) { return n + 1; }\n+export function $computeLimit(n: number) { return n + 2; }",
      };
      const inPrCallerEval = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: [expFile],
        priorPatches: {
          baseSha: SHA_BASE_1,
          filePatchIds: {
            "src/exporter.ts": computeFileSkipFingerprint(expFile)!,
          },
        },
        currentBaseSha: SHA_BASE_2,
        mergeBaseDelta: {
          status: "ok",
          files: new Set(["src/in-pr-caller.ts"]),
        },
        openThreadPaths: { status: "ok", paths: new Set() },
        workdir: dir,
        changedExports: [
          {
            file: "src/exporter.ts",
            name: "computeLimit",
          },
        ],
        callSites: new Map(),
      });
      expect(inPrCallerEval.wouldSkipFiles).toEqual([]);
      expect(inPrCallerEval.guardReasons["src/exporter.ts"]).toContain(
        "base_modified_callsite",
      );

      // External caller omitted from `callSites` (e.g. beyond prompt cap) AND
      // omitted `changedExports` (auto-extracted for headless reviews).
      const cappedCallerEval = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: [expFile],
        priorPatches: {
          baseSha: SHA_BASE_1,
          filePatchIds: {
            "src/exporter.ts": computeFileSkipFingerprint(expFile)!,
          },
        },
        currentBaseSha: SHA_BASE_2,
        mergeBaseDelta: {
          status: "ok",
          files: new Set(["src/capped-external-caller.ts"]),
        },
        openThreadPaths: { status: "ok", paths: new Set() },
        workdir: dir,
        callSites: new Map(),
      });
      expect(cappedCallerEval.wouldSkipFiles).toEqual([]);
      expect(cappedCallerEval.guardReasons["src/exporter.ts"]).toContain(
        "base_modified_callsite",
      );

      // Dollar-prefixed export caller (`$computeLimit`) must not be missed by `\b`.
      const dollarCallerEval = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: [expFile],
        priorPatches: {
          baseSha: SHA_BASE_1,
          filePatchIds: {
            "src/exporter.ts": computeFileSkipFingerprint(expFile)!,
          },
        },
        currentBaseSha: SHA_BASE_2,
        mergeBaseDelta: {
          status: "ok",
          files: new Set(["src/dollar-caller.ts"]),
        },
        openThreadPaths: { status: "ok", paths: new Set() },
        workdir: dir,
        changedExports: [
          {
            file: "src/exporter.ts",
            name: "$computeLimit",
          },
        ],
        callSites: new Map(),
      });
      expect(dollarCallerEval.wouldSkipFiles).toEqual([]);
      expect(dollarCallerEval.guardReasons["src/exporter.ts"]).toContain(
        "base_modified_callsite",
      );

      // Base-modified `go.mod` must trigger `base_modified_manifest`.
      const goModEval = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: [goFile],
        priorPatches: {
          baseSha: SHA_BASE_1,
          filePatchIds: {
            "cmd/server/main.go": computeFileSkipFingerprint(goFile)!,
          },
        },
        currentBaseSha: SHA_BASE_2,
        mergeBaseDelta: {
          status: "ok",
          files: new Set(["go.mod"]),
        },
        openThreadPaths: { status: "ok", paths: new Set() },
        workdir: dir,
      });
      expect(goModEval.wouldSkipFiles).toEqual([]);
      expect(goModEval.guardReasons["cmd/server/main.go"]).toContain(
        "base_modified_manifest",
      );

      // Git tree mode changes (e.g. removing executable bit 100755 -> 100644)
      // must produce distinct fingerprints, and unknown modes fail open when
      // `requireFileMode` is enabled.
      const execScript: DiffFile = {
        path: "scripts/deploy.sh",
        patch: "@@ -1,2 +1,2 @@\n #!/bin/sh\n-echo old\n+echo new",
        mode: "100755",
      };
      const nonExecScript: DiffFile = {
        ...execScript,
        mode: "100644",
      };
      const modeChangedEval = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: [nonExecScript],
        priorPatches: {
          baseSha: SHA_BASE_1,
          filePatchIds: {
            "scripts/deploy.sh": computeFileSkipFingerprint(execScript)!,
          },
        },
        currentBaseSha: SHA_BASE_1,
        mergeBaseDelta: { status: "same_base" },
        openThreadPaths: { status: "ok", paths: new Set() },
        requireFileMode: true,
      });
      expect(modeChangedEval.wouldSkipFiles).toEqual([]);
      expect(modeChangedEval.guardReasons["scripts/deploy.sh"]).toContain(
        "patch_id_changed",
      );

      const unknownModeEval = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: [
          { path: "scripts/deploy.sh", patch: execScript.patch },
        ],
        priorPatches: {
          baseSha: SHA_BASE_1,
          filePatchIds: {
            "scripts/deploy.sh": computeFileSkipFingerprint(execScript)!,
          },
        },
        currentBaseSha: SHA_BASE_1,
        mergeBaseDelta: { status: "same_base" },
        openThreadPaths: { status: "ok", paths: new Set() },
        requireFileMode: true,
      });
      expect(unknownModeEval.wouldSkipFiles).toEqual([]);
      expect(unknownModeEval.guardReasons["scripts/deploy.sh"]).toContain(
        "file_mode_unknown",
      );

      const unrelated = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: [pyFile],
        priorPatches: pyPrior,
        currentBaseSha: SHA_BASE_2,
        mergeBaseDelta: { status: "ok", files: new Set(["pkg/unrelated.py"]) },
        openThreadPaths: { status: "ok", paths: new Set() },
        workdir: dir,
      });
      expect(unrelated.wouldSkipFiles).toEqual(["pkg/service.py"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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
        "src/b.ts": computeFileSkipFingerprint(fileB)!,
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
    mergeBaseSha?: string;
    omitMergeBase?: boolean;
    priorMarkerBody: string;
    filesAtHead2: readonly { filename: string; patch: string }[];
    deltaHead1ToHead2: readonly string[];
    mergeBaseDeltaFiles: readonly (
      | string
      | { readonly filename: string; readonly previous_filename?: string }
    )[];
    mergeBaseStatus?: "ahead" | "behind" | "diverged" | "identical";
    mergeBaseCompareAnchorSha?: string;
    mergeBaseError?: boolean;
    openThreads?: readonly { path: string; body: string }[];
    truncateOpenThreads?: boolean;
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
              if (base === opts.base2 && head === opts.head2) {
                return {
                  data: {
                    ...(opts.omitMergeBase
                      ? {}
                      : {
                          merge_base_commit: {
                            sha: opts.mergeBaseSha ?? opts.base2,
                          },
                        }),
                    files: opts.filesAtHead2.map((f) => ({
                      filename: f.filename,
                    })),
                  },
                };
              }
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
                    status: opts.mergeBaseStatus ?? "ahead",
                    merge_base_commit: {
                      sha: opts.mergeBaseCompareAnchorSha ?? opts.base1,
                    },
                    files: opts.mergeBaseDeltaFiles.map((entry) =>
                      typeof entry === "string"
                        ? { filename: entry }
                        : {
                            filename: entry.filename,
                            ...(entry.previous_filename
                              ? { previous_filename: entry.previous_filename }
                              : {}),
                          },
                    ),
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
    let gqlPage = 0;
    const graphql = vi
      .fn()
      .mockImplementation(
        async (_query: string, vars?: { after?: string | null }) => {
          gqlPage += 1;
          return {
            repository: {
              pullRequest: {
                reviewThreads: {
                  nodes:
                    vars?.after == null
                      ? (opts.openThreads ?? []).map((t, i) => ({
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
                        }))
                      : [],
                  pageInfo: opts.truncateOpenThreads
                    ? { hasNextPage: true, endCursor: `cursor_${gqlPage}` }
                    : { hasNextPage: false, endCursor: null },
                },
              },
            },
          };
        },
      );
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
      const priorIdA = computeFileSkipFingerprint({
        path: "src/a.ts",
        patch: repo.patchAHead1,
        mode: "100644",
      })!;
      const priorMarker = encodePatchesMarker("code", {
        baseSha: repo.base1,
        filePatchIds: {
          "src/a.ts": priorIdA,
          "src/b.ts": "0".repeat(16) + "." + "0".repeat(16),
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
      const priorIdA = computeFileSkipFingerprint({
        path: "src/a.ts",
        patch: repo.patchAHead1,
        mode: "100644",
      })!;
      const priorMarker = encodePatchesMarker("code", {
        baseSha: repo.base1,
        filePatchIds: {
          "src/a.ts": priorIdA,
          "src/b.ts": "0".repeat(16) + "." + "0".repeat(16),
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
      const priorIdA = computeFileSkipFingerprint({
        path: "src/a.ts",
        patch: repo.patchAHead1,
        mode: "100644",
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

  it("honors incremental.patchIdSkip='off' to disable both skipping and shadow telemetry", async () => {
    const repo = makeGitRepoWithRebase();
    try {
      const priorIdA = computeFileSkipFingerprint({
        path: "src/a.ts",
        patch: repo.patchAHead1,
        mode: "100644",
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
        incremental: { patchIdSkip: "off" },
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
      const priorIdA = computeFileSkipFingerprint({
        path: "src/a.ts",
        patch: repo.patchAHead1,
        mode: "100644",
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

  it("persists actual merge-base SHA (not base branch tip) so rebasing onto an already-advanced main runs dependency checks", async () => {
    const dir = makeTempDir("loupe-mergebase-rebase-");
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
    try {
      git(["init", "-b", "main"]);
      writeRepoFile(
        dir,
        "src/helper.ts",
        "export function helper(n: number) { return n + 1; }\n",
      );
      writeRepoFile(
        dir,
        "src/a.ts",
        'import { helper } from "./helper";\nexport const run = (n: number) => helper(n);\n',
      );
      git(["add", "."]);
      git(["commit", "-m", "base1"]);
      const base1 = git(["rev-parse", "HEAD"]);

      // PR branches from base1 and modifies src/a.ts.
      git(["checkout", "-b", "feat"]);
      writeRepoFile(
        dir,
        "src/a.ts",
        'import { helper } from "./helper";\nexport const run = (n: number) => helper(n * 2);\n',
      );
      git(["add", "."]);
      git(["commit", "-m", "feat1"]);
      const head1 = git(["rev-parse", "HEAD"]);

      // BEFORE Review #1 runs, main already advances to base2 modifying src/helper.ts!
      git(["checkout", "main"]);
      writeRepoFile(
        dir,
        "src/helper.ts",
        "export function helper(n: number) { return n === 0 ? 0 : 10 / n; }\n",
      );
      git(["add", "."]);
      git(["commit", "-m", "main changes helper"]);
      const base2 = git(["rev-parse", "HEAD"]);

      // Checkout feat (still forked from base1 while pull.base.sha is already base2).
      git(["checkout", "feat"]);
      const rawDiff1 = git([
        "diff",
        "-U3",
        `${base1}..${head1}`,
        "--",
        "src/a.ts",
      ]);
      const patchA1 = rawDiff1.slice(rawDiff1.indexOf("@@ "));

      const octokitRun1 = makeOctokitForRebase({
        base1,
        base2,
        head1: base1,
        head2: head1,
        mergeBaseSha: base1,
        priorMarkerBody: "",
        filesAtHead2: [{ filename: "src/a.ts", patch: patchA1 }],
        deltaHead1ToHead2: ["src/a.ts"],
        mergeBaseDeltaFiles: [],
      });
      const rec1 = makeRecordingHarness();
      const produced1 = await produceReview({
        octokit: octokitRun1,
        ref: { owner: "o", repo: "r", pull_number: 1 },
        harness: rec1.harness,
        workdir: dir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        verify: false,
        incremental: { patchIdSkip: "on" },
        logger: makeLogger(),
      });

      // Review #1 MUST persist merge base `base1`, NOT the base branch tip `base2`!
      expect(produced1.patchState?.baseSha).toBe(base1);

      // Now rebase feat onto base2 (bringing in main's src/helper.ts change).
      // pull.base.sha is STILL base2 on Review #2!
      git(["rebase", "main"]);
      const head2 = git(["rev-parse", "HEAD"]);
      const rawDiff2 = git([
        "diff",
        "-U3",
        `${base2}..${head2}`,
        "--",
        "src/a.ts",
      ]);
      const patchA2 = rawDiff2.slice(rawDiff2.indexOf("@@ "));
      const marker1 = encodePatchesMarker("code", produced1.patchState!)!;

      const octokitRun2 = makeOctokitForRebase({
        base1,
        base2,
        head1,
        head2,
        mergeBaseSha: base2,
        priorMarkerBody: `Prior\n\n${marker1}\n<!-- loupe:summary:code sha=${head1} -->`,
        filesAtHead2: [{ filename: "src/a.ts", patch: patchA2 }],
        deltaHead1ToHead2: ["src/a.ts"],
        mergeBaseDeltaFiles: ["src/helper.ts"],
      });
      const rec2 = makeRecordingHarness();
      const produced2 = await produceReview({
        octokit: octokitRun2,
        ref: { owner: "o", repo: "r", pull_number: 1 },
        harness: rec2.harness,
        workdir: dir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        verify: false,
        incremental: { patchIdSkip: "on" },
        logger: makeLogger(),
      });

      // Must fail open and review src/a.ts because merge base moved base1 -> base2 touching src/helper.ts!
      expect(rec2.contexts).toHaveLength(1);
      expect(produced2.empty).toBeUndefined();
      expect(produced2.diagnostics.patchIdSkipped).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails open when open-thread GraphQL scan truncates at page cap or merge base cannot be established", async () => {
    const repo = makeGitRepoWithRebase();
    try {
      const priorIdA = computeFileSkipFingerprint({
        path: "src/a.ts",
        patch: repo.patchAHead1,
        mode: "100644",
      })!;
      const priorMarker = encodePatchesMarker("code", {
        baseSha: repo.base1,
        filePatchIds: { "src/a.ts": priorIdA },
      })!;
      const priorBody = `Prior\n\n${priorMarker}\n<!-- loupe:summary:code sha=${repo.head1} -->`;

      // 1) Truncated open-thread pagination must report truncated: true and fail open.
      const octokitTrunc = makeOctokitForRebase({
        base1: repo.base1,
        base2: repo.base2,
        head1: repo.head1,
        head2: repo.head2,
        priorMarkerBody: priorBody,
        filesAtHead2: [{ filename: "src/a.ts", patch: repo.patchAHead2 }],
        deltaHead1ToHead2: ["src/a.ts"],
        mergeBaseDeltaFiles: ["src/unrelated.ts"],
        truncateOpenThreads: true,
      });
      const detailed = await listOpenLoupeFindingsDetailed(
        octokitTrunc,
        { owner: "o", repo: "r", pull_number: 1 },
        repo.head2,
      );
      expect(detailed.truncated).toBe(true);

      const recTrunc = makeRecordingHarness();
      const producedTrunc = await produceReview({
        octokit: octokitTrunc,
        ref: { owner: "o", repo: "r", pull_number: 1 },
        harness: recTrunc.harness,
        workdir: repo.dir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        verify: false,
        incremental: { patchIdSkip: "on" },
        logger: makeLogger(),
      });
      expect(recTrunc.contexts).toHaveLength(1);
      expect(producedTrunc.empty).toBeUndefined();

      // 2) Unresolvable merge-base SHA (no git checkout + compare omits merge_base_commit) fails open.
      const plainDir = makeTempDir("loupe-no-mergebase-");
      try {
        writeRepoFile(plainDir, "src/a.ts", "export const a = 1;\n");
        const octokitNoBase = makeOctokitForRebase({
          base1: SHA_BASE_1,
          base2: SHA_BASE_2,
          head1: SHA_HEAD_1,
          head2: SHA_HEAD_2,
          omitMergeBase: true,
          priorMarkerBody: `Prior\n\n${encodePatchesMarker("code", { baseSha: SHA_BASE_1, filePatchIds: { "src/a.ts": priorIdA } })!}\n<!-- loupe:summary:code sha=${SHA_HEAD_1} -->`,
          filesAtHead2: [{ filename: "src/a.ts", patch: repo.patchAHead2 }],
          deltaHead1ToHead2: ["src/a.ts"],
          mergeBaseDeltaFiles: [],
        });
        const recNoBase = makeRecordingHarness();
        const producedNoBase = await produceReview({
          octokit: octokitNoBase,
          ref: { owner: "o", repo: "r", pull_number: 1 },
          harness: recNoBase.harness,
          workdir: plainDir,
          harnessEnv: {},
          conventionPaths: [],
          reviewerName: "code",
          verify: false,
          incremental: { patchIdSkip: "on" },
          logger: makeLogger(),
        });
        expect(recNoBase.contexts).toHaveLength(1);
        expect(producedNoBase.empty).toBeUndefined();
      } finally {
        rmSync(plainDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(repo.dir, { recursive: true, force: true });
    }
  });

  it("fails open when configured verifyCommand cannot complete (e.g. headless/no-checkout skipped status)", async () => {
    const repo = makeGitRepoWithRebase();
    try {
      const priorIdA = computeFileSkipFingerprint({
        path: "src/a.ts",
        patch: repo.patchAHead1,
        mode: "100644",
      })!;
      const priorMarker = encodePatchesMarker("code", {
        baseSha: repo.base2,
        filePatchIds: { "src/a.ts": priorIdA },
      })!;
      const priorBody = `Prior\n\n${priorMarker}\n<!-- loupe:summary:code sha=${repo.head1} -->`;

      // With agentic: false (no verifyCommand execution -> status: "skipped") and
      // verifyCommand configured for TS files, skip must fail open instead of
      // treating status: "skipped" as a passing verification.
      const octokit = makeOctokitForRebase({
        base1: repo.base2,
        base2: repo.base2,
        head1: repo.head1,
        head2: repo.head2,
        mergeBaseSha: repo.base2,
        priorMarkerBody: priorBody,
        filesAtHead2: [{ filename: "src/a.ts", patch: repo.patchAHead2 }],
        deltaHead1ToHead2: ["src/a.ts"],
        mergeBaseDeltaFiles: [],
      });
      const rec = makeRecordingHarness();
      const produced = await produceReview({
        octokit,
        ref: { owner: "o", repo: "r", pull_number: 1 },
        harness: rec.harness,
        workdir: repo.dir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        agentic: false,
        verify: true,
        verifyCommand: "exit 0",
        incremental: { patchIdSkip: "on" },
        logger: makeLogger(),
      });
      expect(rec.contexts).toHaveLength(1);
      expect(produced.empty).toBeUndefined();
      expect(produced.diagnostics.patchIdSkipped).toBeUndefined();
    } finally {
      rmSync(repo.dir, { recursive: true, force: true });
    }
  });

  it("uses exact two-tree diff for rollbacks and fails open on REST behind/diverged or base-side renames", async () => {
    const repo = makeGitRepoWithRebase();
    try {
      // 1) Local git exact two-tree diff detects changes removed by rolling
      // back from base2 -> base1 (where three-dot REST compare would return []).
      const restSpy = vi.fn();
      const fakeOctokit = {
        repos: { compareCommits: restSpy },
      } as unknown as ReviewRequest["octokit"];
      const rollbackDelta = await changedFilesBetweenTrees(
        fakeOctokit,
        { owner: "o", repo: "r", pull_number: 1 },
        repo.base2,
        repo.base1,
        { workdir: repo.dir },
      );
      expect(rollbackDelta.has("src/unrelated.ts")).toBe(true);
      expect(restSpy).not.toHaveBeenCalled();

      // 2) Without local checkout, REST compare with status "behind" or
      // "diverged" must throw (so fetchMergeBaseDelta fails open).
      for (const status of ["behind", "diverged"] as const) {
        const behindOctokit = {
          repos: {
            compareCommits: vi.fn().mockResolvedValue({
              data: {
                status,
                merge_base_commit: { sha: repo.base1 },
                files: [],
              },
            }),
          },
        } as unknown as ReviewRequest["octokit"];
        await expect(
          changedFilesBetweenTrees(
            behindOctokit,
            { owner: "o", repo: "r", pull_number: 1 },
            repo.base2,
            repo.base1,
          ),
        ).rejects.toThrow(/two-tree delta/);
      }

      // 3) REST fallback with status "ahead" includes BOTH destination and
      // previous_filename on base-side renames.
      const renameOctokit = {
        repos: {
          compareCommits: vi.fn().mockResolvedValue({
            data: {
              status: "ahead",
              merge_base_commit: { sha: repo.base1 },
              files: [
                {
                  filename: "src/helper-renamed.ts",
                  previous_filename: "src/helper.ts",
                },
              ],
            },
          }),
        },
      } as unknown as ReviewRequest["octokit"];
      const renameDelta = await changedFilesBetweenTrees(
        renameOctokit,
        { owner: "o", repo: "r", pull_number: 1 },
        repo.base1,
        repo.base2,
      );
      expect(renameDelta.has("src/helper-renamed.ts")).toBe(true);
      expect(renameDelta.has("src/helper.ts")).toBe(true);

      // 4) REST fallback with omitted `data.files` must throw (fail open)
      // rather than returning an empty Set.
      const omittedFilesOctokit = {
        repos: {
          compareCommits: vi.fn().mockResolvedValue({
            data: {
              status: "ahead",
              merge_base_commit: { sha: repo.base1 },
            },
          }),
        },
      } as unknown as ReviewRequest["octokit"];
      await expect(
        changedFilesBetweenTrees(
          omittedFilesOctokit,
          { owner: "o", repo: "r", pull_number: 1 },
          repo.base1,
          repo.base2,
        ),
      ).rejects.toThrow(/omitted files list/);
    } finally {
      rmSync(repo.dir, { recursive: true, force: true });
    }
  });

  it("does not persist patchState from turn-capped (truncated) reviews", async () => {
    const repo = makeGitRepoWithRebase();
    try {
      const octokit = makeOctokitForRebase({
        base1: repo.base2,
        base2: repo.base2,
        head1: repo.head1,
        head2: repo.head2,
        mergeBaseSha: repo.base2,
        priorMarkerBody: "",
        filesAtHead2: [{ filename: "src/a.ts", patch: repo.patchAHead2 }],
        deltaHead1ToHead2: ["src/a.ts"],
        mergeBaseDeltaFiles: [],
      });
      const truncatedHarness: Harness = {
        name: "truncated-test",
        credentialKeys: [],
        available: () => Promise.resolve(true),
        review: async (ctx) => {
          ctx.trace?.({
            type: "done",
            text: "",
            wrapUpHit: true,
          });
          return JSON.stringify({
            summary: "ok",
            findings: [],
            concerns: [],
            checked: [],
          });
        },
      };
      const produced = await produceReview({
        octokit,
        ref: { owner: "o", repo: "r", pull_number: 1 },
        harness: truncatedHarness,
        workdir: repo.dir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        agentic: true,
        inlineDiffMaxChars: 0,
        verify: false,
        incremental: { patchIdSkip: "on" },
        logger: makeLogger(),
      });
      expect(produced.diagnostics.truncatedLegs?.length).toBeGreaterThan(0);
      expect(produced.patchState).toBeUndefined();
    } finally {
      rmSync(repo.dir, { recursive: true, force: true });
    }
  });

  it("defers shadow telemetry until overlapped verifyCommand settles and zeros wouldSkipFiles on verification failure", async () => {
    const repo = makeGitRepoWithRebase();
    try {
      const priorIdA = computeFileSkipFingerprint({
        path: "src/a.ts",
        patch: repo.patchAHead1,
        mode: "100644",
      })!;
      const priorMarker = encodePatchesMarker("code", {
        baseSha: repo.base2,
        filePatchIds: { "src/a.ts": priorIdA },
      })!;
      const priorBody = `Prior\n\n${priorMarker}\n<!-- loupe:summary:code sha=${repo.head1} -->`;

      // 1) Failing overlapped verifyCommand -> shadow telemetry must report 0
      // wouldSkipFiles and type_check_failed (matching `on` mode).
      const octokitFail = makeOctokitForRebase({
        base1: repo.base2,
        base2: repo.base2,
        head1: repo.head1,
        head2: repo.head2,
        mergeBaseSha: repo.base2,
        priorMarkerBody: priorBody,
        filesAtHead2: [{ filename: "src/a.ts", patch: repo.patchAHead2 }],
        deltaHead1ToHead2: ["src/a.ts"],
        mergeBaseDeltaFiles: [],
      });
      const recFail = makeRecordingHarness();
      const loggerFail = makeLogger();
      const producedFail = await produceReview({
        octokit: octokitFail,
        ref: { owner: "o", repo: "r", pull_number: 1 },
        harness: recFail.harness,
        workdir: repo.dir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        agentic: true,
        verify: false,
        verifyCommand: "echo 'src/a.ts(1,1): error TS2304: boom' && exit 1",
        incremental: { patchIdSkip: "shadow" },
        logger: loggerFail,
      });
      expect(recFail.contexts.length).toBeGreaterThanOrEqual(1);
      expect(producedFail.diagnostics.patchIdShadowWouldSkip).toBeUndefined();
      const shadowLogFail = loggerFail.info.mock.calls.find(
        ([msg]) => msg === "Patch-id incremental skip shadow evaluation",
      );
      expect(shadowLogFail).toBeDefined();
      const shadowEvalFail = (
        shadowLogFail![1] as {
          patchIdSkipShadow: {
            wouldSkipFiles: string[];
            keptFiles: string[];
            guardReasons: Record<string, string[]>;
          };
        }
      ).patchIdSkipShadow;
      expect(shadowEvalFail.wouldSkipFiles).toEqual([]);
      expect(shadowEvalFail.keptFiles).toEqual(["src/a.ts"]);
      expect(shadowEvalFail.guardReasons["src/a.ts"]).toContain(
        "type_check_failed",
      );

      // 2) Clean overlapped verifyCommand -> shadow telemetry reports wouldSkipFiles: ["src/a.ts"].
      const octokitPass = makeOctokitForRebase({
        base1: repo.base2,
        base2: repo.base2,
        head1: repo.head1,
        head2: repo.head2,
        mergeBaseSha: repo.base2,
        priorMarkerBody: priorBody,
        filesAtHead2: [{ filename: "src/a.ts", patch: repo.patchAHead2 }],
        deltaHead1ToHead2: ["src/a.ts"],
        mergeBaseDeltaFiles: [],
      });
      const recPass = makeRecordingHarness();
      const loggerPass = makeLogger();
      const producedPass = await produceReview({
        octokit: octokitPass,
        ref: { owner: "o", repo: "r", pull_number: 1 },
        harness: recPass.harness,
        workdir: repo.dir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        agentic: true,
        verify: false,
        verifyCommand: "exit 0",
        incremental: { patchIdSkip: "shadow" },
        logger: loggerPass,
      });
      expect(recPass.contexts).toHaveLength(1);
      expect(producedPass.diagnostics.patchIdShadowWouldSkip).toBe(1);
      const shadowLogPass = loggerPass.info.mock.calls.find(
        ([msg]) => msg === "Patch-id incremental skip shadow evaluation",
      );
      expect(shadowLogPass).toBeDefined();
      const shadowEvalPass = (
        shadowLogPass![1] as {
          patchIdSkipShadow: { wouldSkipFiles: string[] };
        }
      ).patchIdSkipShadow;
      expect(shadowEvalPass.wouldSkipFiles).toEqual(["src/a.ts"]);
    } finally {
      rmSync(repo.dir, { recursive: true, force: true });
    }
  });

  it("resolves repository-root-relative Git file modes from a nested checkout subdirectory", () => {
    const repo = makeGitRepoWithRebase();
    try {
      const nestedDir = join(repo.dir, "src");
      const modes = resolveGitFileModes(nestedDir, repo.head2, [
        "src/a.ts",
        "src/b.ts",
      ]);
      expect(modes.get("src/a.ts")).toBe("100644");
      expect(modes.get("src/b.ts")).toBe("100644");
    } finally {
      rmSync(repo.dir, { recursive: true, force: true });
    }
  });

  it("enforces the changed-caller guard in headless reviews (agentic: false)", async () => {
    const repo = makeGitRepoWithRebase();
    try {
      // Make the base-modified file (`src/unrelated.ts` in base1..base2) call
      // the exported `alpha` function from `src/a.ts`.
      writeRepoFile(
        repo.dir,
        "src/unrelated.ts",
        'import { alpha } from "./a";\nexport const used = alpha(1);\n',
      );
      const priorIdA = computeFileSkipFingerprint({
        path: "src/a.ts",
        patch: repo.patchAHead1,
        mode: "100644",
      })!;
      const priorMarker = encodePatchesMarker("code", {
        baseSha: repo.base1,
        filePatchIds: { "src/a.ts": priorIdA },
      })!;
      const priorBody = `Prior\n\n${priorMarker}\n<!-- loupe:summary:code sha=${repo.head1} -->`;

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
      const rec = makeRecordingHarness();
      const logger = makeLogger();
      const produced = await produceReview({
        octokit,
        ref: { owner: "o", repo: "r", pull_number: 1 },
        harness: rec.harness,
        workdir: repo.dir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        agentic: false,
        verify: false,
        incremental: { patchIdSkip: "on" },
        logger,
      });
      expect(rec.contexts).toHaveLength(1);
      expect(produced.diagnostics.patchIdSkipped).toBeUndefined();
      expect(produced.refreshPaths.has("src/a.ts")).toBe(true);
    } finally {
      rmSync(repo.dir, { recursive: true, force: true });
    }
  });

  it("preserves early verifyCommand diagnostics when an agentic leg falls back to headless review", async () => {
    const repo = makeGitRepoWithRebase();
    try {
      const priorIdA = computeFileSkipFingerprint({
        path: "src/a.ts",
        patch: repo.patchAHead1,
        mode: "100644",
      })!;
      const priorMarker = encodePatchesMarker("code", {
        baseSha: repo.base2,
        filePatchIds: { "src/a.ts": priorIdA },
      })!;
      const priorBody = `Prior\n\n${priorMarker}\n<!-- loupe:summary:code sha=${repo.head1} -->`;
      const octokit = makeOctokitForRebase({
        base1: repo.base2,
        base2: repo.base2,
        head1: repo.head1,
        head2: repo.head2,
        mergeBaseSha: repo.base2,
        priorMarkerBody: priorBody,
        filesAtHead2: [{ filename: "src/a.ts", patch: repo.patchAHead2 }],
        deltaHead1ToHead2: ["src/a.ts"],
        mergeBaseDeltaFiles: [],
      });

      const prompts: string[] = [];
      let callNum = 0;
      const fallbackHarness: Harness = {
        name: "fake",
        credentialKeys: [],
        available: () => Promise.resolve(true),
        review: async (ctx) => {
          callNum += 1;
          prompts.push(ctx.userPrompt);
          if (callNum === 1) {
            // Trigger headless fallback on the primary agentic call.
            throw new Error("simulated agentic failure");
          }
          return JSON.stringify({
            summary: "ok",
            findings: [],
            concerns: [],
          });
        },
      };

      const produced = await produceReview({
        octokit,
        ref: { owner: "o", repo: "r", pull_number: 1 },
        harness: fallbackHarness,
        workdir: repo.dir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        agentic: true,
        verify: true,
        verifyCommand:
          "echo 'src/a.ts(1,1): error TS2304: Cannot find name boom' && exit 1",
        incremental: { patchIdSkip: "on" },
        logger: makeLogger(),
      });
      expect(prompts.length).toBeGreaterThanOrEqual(2);
      expect(prompts[1]).toContain("Cannot find name boom");
      expect(produced.diagnostics.patchIdSkipped).toBeUndefined();
    } finally {
      rmSync(repo.dir, { recursive: true, force: true });
    }
  });

  it("includes root manifest changes from nested workdirs even when git diff.relative=true", () => {
    const repo = makeGitRepoWithRebase();
    try {
      const git = (args: string[]) =>
        execFileSync("git", args, {
          cwd: repo.dir,
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          },
        }).trim();
      git(["config", "diff.relative", "true"]);
      git(["checkout", "main"]);
      writeRepoFile(
        repo.dir,
        "package.json",
        '{"name":"app","version":"1.0.1"}\n',
      );
      git(["add", "package.json"]);
      git(["commit", "-m", "bump root manifest"]);
      const base3 = git(["rev-parse", "HEAD"]);

      const nestedDir = join(repo.dir, "src");
      const delta = changedFilesBetweenViaGit(nestedDir, repo.base2, base3);
      expect(delta).toBeDefined();
      expect(delta?.has("package.json")).toBe(true);
    } finally {
      rmSync(repo.dir, { recursive: true, force: true });
    }
  });

  it("fits current review summary without compaction before packing retained patch markers", async () => {
    const retainedPatchMarkers: string[] = [];
    for (let i = 0; i < 6; i++) {
      const entries: Record<string, string> = {};
      for (let j = 0; j < 80; j++) {
        entries[`packages/pkg-${i}/src/file-${j}.ts`] =
          `${"a".repeat(16)}.${"b".repeat(16)}`;
      }
      const m = encodePatchesMarker(`rev${i}`, {
        baseSha: SHA_BASE_1,
        filePatchIds: entries,
      });
      if (m) retainedPatchMarkers.push(m);
    }
    const existingBody = [
      "## 🔍 Loupe review",
      ...retainedPatchMarkers,
      "<!-- loupe:summary:rev0 sha=" + SHA_HEAD_1 + " -->",
      "<!-- loupe:summary:combined -->",
    ].join("\n\n");

    // Current review body fits comfortably under 65,000 chars on its own (~52k)
    // but would exceed 65,000 if all ~24k of retained patch markers were packed first.
    const currentMarker = encodePatchesMarker("code", {
      baseSha: SHA_BASE_2,
      filePatchIds: { "src/app.ts": `${"c".repeat(16)}.${"d".repeat(16)}` },
    })!;
    const currentDetails = "x".repeat(52_000);
    const currentBody = [
      "## Loupe Review",
      "### code",
      `<details><summary>Details</summary>\n\n${currentDetails}\n\n</details>`,
      currentMarker,
      `<!-- loupe:summary:code sha=${SHA_HEAD_2} -->`,
    ].join("\n\n");

    let postedBody = "";
    const restApi = {
      issues: {
        listComments: vi.fn().mockResolvedValue({
          data: [{ id: 10, body: existingBody, user: { login: "bot" } }],
        }),
        updateComment: vi
          .fn()
          .mockImplementation(async ({ body }: { body: string }) => {
            postedBody = body;
            return { data: { id: 10 } };
          }),
        createComment: vi.fn(),
      },
      users: {
        getAuthenticated: vi.fn().mockResolvedValue({ data: { login: "bot" } }),
      },
    };
    const paginate = vi.fn().mockImplementation(async (endpoint: unknown) => {
      if (endpoint === restApi.issues.listComments) {
        return [{ id: 10, body: existingBody, user: { login: "bot" } }];
      }
      return [];
    });
    const octokit = {
      ...restApi,
      rest: restApi,
      paginate,
    } as unknown as ReviewRequest["octokit"];

    await upsertCombinedSummary(
      octokit,
      { owner: "o", repo: "r", pull_number: 1 },
      currentBody,
    );

    expect(postedBody.length).toBeLessThanOrEqual(65_000);
    // Current run's uncompacted body and patch marker must remain intact.
    expect(postedBody).toContain(currentDetails);
    expect(postedBody).toContain(currentMarker);
    // Required SHA marker from other reviewer must also survive.
    expect(postedBody).toContain(
      `<!-- loupe:summary:rev0 sha=${SHA_HEAD_1} -->`,
    );
  });

  it("does not sweep review threads when the run is aborted during an all-matched patch-id skip", async () => {
    const repo = makeGitRepoWithRebase();
    try {
      const priorIdA = computeFileSkipFingerprint({
        path: "src/a.ts",
        patch: repo.patchAHead1,
        mode: "100644",
      })!;
      const priorMarker = encodePatchesMarker("code", {
        baseSha: repo.base2,
        filePatchIds: { "src/a.ts": priorIdA },
      })!;
      const priorBody = `Prior\n\n${priorMarker}\n<!-- loupe:summary:code sha=${repo.head1} -->`;

      const controller = new AbortController();
      const octokit = makeOctokitForRebase({
        base1: repo.base2,
        base2: repo.base2,
        head1: repo.head1,
        head2: repo.head2,
        mergeBaseSha: repo.base2,
        priorMarkerBody: priorBody,
        filesAtHead2: [{ filename: "src/a.ts", patch: repo.patchAHead2 }],
        deltaHead1ToHead2: ["src/a.ts"],
        mergeBaseDeltaFiles: [],
      });
      // Abort right when open-thread lookup runs (while merge-base/open-thread
      // lookup is in flight before the all-matched sweep).
      const origGraphql = octokit.graphql as unknown as (
        query: string,
        vars?: Record<string, unknown>,
      ) => Promise<unknown>;
      let mutatedThreads = false;
      (octokit as unknown as { graphql: ReturnType<typeof vi.fn> }).graphql = vi
        .fn()
        .mockImplementation(
          async (query: string, vars?: Record<string, unknown>) => {
            if (query.includes("resolveReviewThread")) {
              mutatedThreads = true;
            }
            controller.abort();
            return origGraphql(query, vars);
          },
        );

      const rec = makeRecordingHarness();
      await expect(
        produceReview({
          octokit,
          ref: { owner: "o", repo: "r", pull_number: 1 },
          harness: rec.harness,
          workdir: repo.dir,
          harnessEnv: {},
          conventionPaths: [],
          reviewerName: "code",
          verify: false,
          signal: controller.signal,
          incremental: { patchIdSkip: "on" },
          logger: makeLogger(),
        }),
      ).rejects.toThrow(/Review aborted/);
      expect(mutatedThreads).toBe(false);
    } finally {
      rmSync(repo.dir, { recursive: true, force: true });
    }
  });

  it("does not persist patch fingerprints for files omitted by the 180k headless diff budget", async () => {
    const repo = makeGitRepoWithRebase();
    try {
      const hugePatchLines = [
        "@@ -1,1 +1,4501 @@",
        " export const beta = 1;",
        ...Array.from(
          { length: 4500 },
          (_, i) => `+export const v${i} = "${"x".repeat(40)}";`,
        ),
      ].join("\n");
      const octokit = makeOctokitForRebase({
        base1: repo.base1,
        base2: repo.base2,
        head1: repo.head1,
        head2: repo.head2,
        priorMarkerBody: "",
        filesAtHead2: [
          { filename: "src/a.ts", patch: repo.patchAHead2 },
          { filename: "src/b.ts", patch: hugePatchLines },
        ],
        deltaHead1ToHead2: ["src/a.ts", "src/b.ts"],
        mergeBaseDeltaFiles: [],
      });
      const rec = makeRecordingHarness();
      const produced = await produceReview({
        octokit,
        ref: { owner: "o", repo: "r", pull_number: 1 },
        harness: rec.harness,
        workdir: repo.dir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        agentic: false,
        verify: false,
        incremental: { patchIdSkip: "on" },
        logger: makeLogger(),
      });
      expect(rec.contexts).toHaveLength(1);
      // Oversized file omitted from the 180k headless prompt degrades coverage,
      // stays out of refreshPaths, and prevents patch-state / baseline persistence
      // so the omitted file cannot be silently skipped on the next unrelated push.
      expect(produced.diagnostics.uncoveredFiles).toBe(1);
      expect(isDegraded(produced.diagnostics)).toBe(true);
      expect(produced.refreshPaths.has("src/a.ts")).toBe(true);
      expect(produced.refreshPaths.has("src/b.ts")).toBe(false);
      expect(produced.patchState).toBeUndefined();
    } finally {
      rmSync(repo.dir, { recursive: true, force: true });
    }
  });

  it("catches go.work manifests, Rust defining modules, and aliased default imports in headless runs", () => {
    const dir = makeTempDir("loupe-patchid-r5-");
    try {
      // 1) go.work manifest invalidates matching Go patches.
      writeRepoFile(dir, "go.work", "go 1.22\nuse ./app\n");
      writeRepoFile(
        dir,
        "app/main.go",
        'package main\nimport "example.com/lib"\nfunc main() { _ = lib.Run }\n',
      );
      const goFile: DiffFile = {
        path: "app/main.go",
        patch:
          '@@ -1,3 +1,3 @@\n package main\n-import "example.com/lib"\n+import "example.com/lib"\n func main() { _ = lib.Run }',
      };
      const goWorkEval = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: [goFile],
        priorPatches: {
          baseSha: SHA_BASE_1,
          filePatchIds: { "app/main.go": computeFileSkipFingerprint(goFile)! },
        },
        currentBaseSha: SHA_BASE_2,
        mergeBaseDelta: { status: "ok", files: new Set(["go.work"]) },
        openThreadPaths: { status: "ok", paths: new Set() },
        workdir: dir,
      });
      expect(goWorkEval.wouldSkipFiles).toEqual([]);
      expect(goWorkEval.guardReasons["app/main.go"]).toContain(
        "base_modified_manifest",
      );

      // 2) Rust `use crate::limits::check;` catches edits to `src/limits.rs`.
      writeRepoFile(
        dir,
        "crates/api/src/handler.rs",
        "use crate::limits::check;\npub fn handle() { check(); }\n",
      );
      const rsFile: DiffFile = {
        path: "crates/api/src/handler.rs",
        patch:
          "@@ -1,2 +1,2 @@\n use crate::limits::check;\n-pub fn handle() {}\n+pub fn handle() { check(); }",
      };
      const rsEval = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: [rsFile],
        priorPatches: {
          baseSha: SHA_BASE_1,
          filePatchIds: {
            "crates/api/src/handler.rs": computeFileSkipFingerprint(rsFile)!,
          },
        },
        currentBaseSha: SHA_BASE_2,
        mergeBaseDelta: {
          status: "ok",
          files: new Set(["crates/api/src/limits.rs"]),
        },
        openThreadPaths: { status: "ok", paths: new Set() },
        workdir: dir,
      });
      expect(rsEval.wouldSkipFiles).toEqual([]);
      expect(rsEval.guardReasons["crates/api/src/handler.rs"]).toContain(
        "base_modified_dependency",
      );

      // 3) Aliased default import (`import clean from "./normalize"`) in a
      // base-modified caller triggers `base_modified_callsite` even with no
      // callSites map (headless mode).
      writeRepoFile(
        dir,
        "src/normalize.ts",
        "export default function normalize(s: string) { return s.trim(); }\n",
      );
      writeRepoFile(
        dir,
        "src/consumer.ts",
        'import clean from "./normalize";\nexport const out = clean(" hi ");\n',
      );
      const normFile: DiffFile = {
        path: "src/normalize.ts",
        patch:
          "@@ -1,1 +1,1 @@\n-export default function normalize(s: string) { return s; }\n+export default function normalize(s: string) { return s.trim(); }",
      };
      const aliasedEval = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: [normFile],
        priorPatches: {
          baseSha: SHA_BASE_1,
          filePatchIds: {
            "src/normalize.ts": computeFileSkipFingerprint(normFile)!,
          },
        },
        currentBaseSha: SHA_BASE_2,
        mergeBaseDelta: {
          status: "ok",
          files: new Set(["src/consumer.ts"]),
        },
        openThreadPaths: { status: "ok", paths: new Set() },
        workdir: dir,
      });
      expect(aliasedEval.wouldSkipFiles).toEqual([]);
      expect(aliasedEval.guardReasons["src/normalize.ts"]).toContain(
        "base_modified_callsite",
      );

      // 4) Lockfile-only upgrades (`package-lock.json`) trigger `base_modified_manifest`.
      const lockfileEval = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: [normFile],
        priorPatches: {
          baseSha: SHA_BASE_1,
          filePatchIds: {
            "src/normalize.ts": computeFileSkipFingerprint(normFile)!,
          },
        },
        currentBaseSha: SHA_BASE_2,
        mergeBaseDelta: {
          status: "ok",
          files: new Set(["package-lock.json"]),
        },
        openThreadPaths: { status: "ok", paths: new Set() },
        workdir: dir,
      });
      expect(lockfileEval.wouldSkipFiles).toEqual([]);
      expect(lockfileEval.guardReasons["src/normalize.ts"]).toContain(
        "base_modified_manifest",
      );

      // 5) Grouped Rust `use crate::{limits::check, Config};` catches edits to `src/limits.rs`.
      writeRepoFile(
        dir,
        "crates/api/src/grouped.rs",
        "use crate::{limits::check, Config};\npub fn run() { check(); }\n",
      );
      const rsGroupedFile: DiffFile = {
        path: "crates/api/src/grouped.rs",
        patch:
          "@@ -1,2 +1,2 @@\n use crate::{limits::check, Config};\n-pub fn run() {}\n+pub fn run() { check(); }",
      };
      const rsGroupedEval = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: [rsGroupedFile],
        priorPatches: {
          baseSha: SHA_BASE_1,
          filePatchIds: {
            "crates/api/src/grouped.rs":
              computeFileSkipFingerprint(rsGroupedFile)!,
          },
        },
        currentBaseSha: SHA_BASE_2,
        mergeBaseDelta: {
          status: "ok",
          files: new Set(["crates/api/src/limits.rs"]),
        },
        openThreadPaths: { status: "ok", paths: new Set() },
        workdir: dir,
      });
      expect(rsGroupedEval.wouldSkipFiles).toEqual([]);
      expect(rsGroupedEval.guardReasons["crates/api/src/grouped.rs"]).toContain(
        "base_modified_dependency",
      );

      // 6) `npm-shrinkwrap.json` updates also trigger `base_modified_manifest`.
      const shrinkwrapEval = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: [normFile],
        priorPatches: {
          baseSha: SHA_BASE_1,
          filePatchIds: {
            "src/normalize.ts": computeFileSkipFingerprint(normFile)!,
          },
        },
        currentBaseSha: SHA_BASE_2,
        mergeBaseDelta: {
          status: "ok",
          files: new Set(["npm-shrinkwrap.json"]),
        },
        openThreadPaths: { status: "ok", paths: new Set() },
        workdir: dir,
      });
      expect(shrinkwrapEval.wouldSkipFiles).toEqual([]);
      expect(shrinkwrapEval.guardReasons["src/normalize.ts"]).toContain(
        "base_modified_manifest",
      );

      // 7) Rust string literals containing `"/*"` and `"*/"` must not erase real imports.
      writeRepoFile(
        dir,
        "crates/api/src/string_comment.rs",
        'const OPEN: &str = "/*";\nuse crate::limits::check;\nconst CLOSE: &str = "*/";\npub fn run() { check(); }\n',
      );
      const rsStringFile: DiffFile = {
        path: "crates/api/src/string_comment.rs",
        patch:
          '@@ -1,4 +1,4 @@\n const OPEN: &str = "/*";\n use crate::limits::check;\n const CLOSE: &str = "*/";\n-pub fn run() {}\n+pub fn run() { check(); }',
      };
      const rsStringEval = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: [rsStringFile],
        priorPatches: {
          baseSha: SHA_BASE_1,
          filePatchIds: {
            "crates/api/src/string_comment.rs":
              computeFileSkipFingerprint(rsStringFile)!,
          },
        },
        currentBaseSha: SHA_BASE_2,
        mergeBaseDelta: {
          status: "ok",
          files: new Set(["crates/api/src/limits.rs"]),
        },
        openThreadPaths: { status: "ok", paths: new Set() },
        workdir: dir,
      });
      expect(rsStringEval.wouldSkipFiles).toEqual([]);
      expect(
        rsStringEval.guardReasons["crates/api/src/string_comment.rs"],
      ).toContain("base_modified_dependency");

      // 8) Root-grouped Rust `use {crate::limits::check, crate::r#type::parse};` resolves raw identifiers
      //    and unparseable root-grouped `use` statements mentioning `crate` fail open.
      writeRepoFile(
        dir,
        "crates/api/src/root_group.rs",
        "use {crate::limits::check, crate::r#type::parse};\npub fn run() { check(); parse(); }\n",
      );
      const rsRootGroupFile: DiffFile = {
        path: "crates/api/src/root_group.rs",
        patch:
          "@@ -1,2 +1,2 @@\n use {crate::limits::check, crate::r#type::parse};\n-pub fn run() {}\n+pub fn run() { check(); parse(); }",
      };
      const rsRootGroupEval = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: [rsRootGroupFile],
        priorPatches: {
          baseSha: SHA_BASE_1,
          filePatchIds: {
            "crates/api/src/root_group.rs":
              computeFileSkipFingerprint(rsRootGroupFile)!,
          },
        },
        currentBaseSha: SHA_BASE_2,
        mergeBaseDelta: {
          status: "ok",
          files: new Set(["crates/api/src/type.rs"]),
        },
        openThreadPaths: { status: "ok", paths: new Set() },
        workdir: dir,
      });
      expect(rsRootGroupEval.wouldSkipFiles).toEqual([]);
      expect(
        rsRootGroupEval.guardReasons["crates/api/src/root_group.rs"],
      ).toContain("base_modified_dependency");

      writeRepoFile(
        dir,
        "crates/api/src/bad_root_group.rs",
        "use {crate::limits::check, 123invalid};\npub fn run() {}\n",
      );
      const rsBadGroupFile: DiffFile = {
        path: "crates/api/src/bad_root_group.rs",
        patch:
          "@@ -1,2 +1,2 @@\n use {crate::limits::check, 123invalid};\n-pub fn run() {}\n+pub fn run() { let _ = 1; }",
      };
      const rsBadGroupEval = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: [rsBadGroupFile],
        priorPatches: {
          baseSha: SHA_BASE_1,
          filePatchIds: {
            "crates/api/src/bad_root_group.rs":
              computeFileSkipFingerprint(rsBadGroupFile)!,
          },
        },
        currentBaseSha: SHA_BASE_2,
        mergeBaseDelta: {
          status: "ok",
          files: new Set(["crates/api/src/other.rs"]),
        },
        openThreadPaths: { status: "ok", paths: new Set() },
        workdir: dir,
      });
      expect(rsBadGroupEval.wouldSkipFiles).toEqual([]);
      expect(
        rsBadGroupEval.guardReasons["crates/api/src/bad_root_group.rs"],
      ).toContain("dependency_parse_failed");

      // 9) `pnpm-workspace.yaml` updates trigger `base_modified_manifest`.
      const pnpmWorkspaceEval = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: [normFile],
        priorPatches: {
          baseSha: SHA_BASE_1,
          filePatchIds: {
            "src/normalize.ts": computeFileSkipFingerprint(normFile)!,
          },
        },
        currentBaseSha: SHA_BASE_2,
        mergeBaseDelta: {
          status: "ok",
          files: new Set(["pnpm-workspace.yaml"]),
        },
        openThreadPaths: { status: "ok", paths: new Set() },
        workdir: dir,
      });
      expect(pnpmWorkspaceEval.wouldSkipFiles).toEqual([]);
      expect(pnpmWorkspaceEval.guardReasons["src/normalize.ts"]).toContain(
        "base_modified_manifest",
      );

      // 10) Rust `#[path = "impls/limits.rs"] mod policy;` fails open instead of guessing `policy.rs`.
      writeRepoFile(
        dir,
        "crates/api/src/path_attr.rs",
        '#[path = "impls/limits.rs"]\nmod policy;\npub fn run() { policy::check(); }\n',
      );
      const rsPathAttrFile: DiffFile = {
        path: "crates/api/src/path_attr.rs",
        patch:
          '@@ -1,3 +1,3 @@\n #[path = "impls/limits.rs"]\n mod policy;\n-pub fn run() {}\n+pub fn run() { policy::check(); }',
      };
      const rsPathAttrEval = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: [rsPathAttrFile],
        priorPatches: {
          baseSha: SHA_BASE_1,
          filePatchIds: {
            "crates/api/src/path_attr.rs":
              computeFileSkipFingerprint(rsPathAttrFile)!,
          },
        },
        currentBaseSha: SHA_BASE_2,
        mergeBaseDelta: {
          status: "ok",
          files: new Set(["crates/api/src/impls/limits.rs"]),
        },
        openThreadPaths: { status: "ok", paths: new Set() },
        workdir: dir,
      });
      expect(rsPathAttrEval.wouldSkipFiles).toEqual([]);
      expect(
        rsPathAttrEval.guardReasons["crates/api/src/path_attr.rs"],
      ).toContain("dependency_parse_failed");

      // 10b) Rust conditional `#[cfg_attr(unix, path = "impls/unix.rs")] mod policy;` also fails open.
      writeRepoFile(
        dir,
        "crates/api/src/cfg_path_attr.rs",
        '#[cfg_attr(unix, path = "impls/unix.rs")]\nmod policy;\npub fn run() { policy::check(); }\n',
      );
      const rsCfgPathAttrFile: DiffFile = {
        path: "crates/api/src/cfg_path_attr.rs",
        patch:
          '@@ -1,3 +1,3 @@\n #[cfg_attr(unix, path = "impls/unix.rs")]\n mod policy;\n-pub fn run() {}\n+pub fn run() { policy::check(); }',
      };
      const rsCfgPathAttrEval = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: [rsCfgPathAttrFile],
        priorPatches: {
          baseSha: SHA_BASE_1,
          filePatchIds: {
            "crates/api/src/cfg_path_attr.rs":
              computeFileSkipFingerprint(rsCfgPathAttrFile)!,
          },
        },
        currentBaseSha: SHA_BASE_2,
        mergeBaseDelta: {
          status: "ok",
          files: new Set(["crates/api/src/impls/unix.rs"]),
        },
        openThreadPaths: { status: "ok", paths: new Set() },
        workdir: dir,
      });
      expect(rsCfgPathAttrEval.wouldSkipFiles).toEqual([]);
      expect(
        rsCfgPathAttrEval.guardReasons["crates/api/src/cfg_path_attr.rs"],
      ).toContain("dependency_parse_failed");

      // 10c) Unrelated Rust attributes with `path =` inside args (e.g. tracing::instrument)
      //      must NOT trigger `dependency_parse_failed` or disable skipping.
      writeRepoFile(
        dir,
        "crates/api/src/traced.rs",
        "#[tracing::instrument(fields(path = %path))]\npub fn handle(path: &str) {}\n",
      );
      const rsTracedFile: DiffFile = {
        path: "crates/api/src/traced.rs",
        patch:
          "@@ -1,2 +1,2 @@\n #[tracing::instrument(fields(path = %path))]\n-pub fn handle(path: &str) {}\n+pub fn handle(path: &str) { let _ = path; }",
      };
      const rsTracedEval = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: [rsTracedFile],
        priorPatches: {
          baseSha: SHA_BASE_1,
          filePatchIds: {
            "crates/api/src/traced.rs":
              computeFileSkipFingerprint(rsTracedFile)!,
          },
        },
        currentBaseSha: SHA_BASE_2,
        mergeBaseDelta: {
          status: "ok",
          files: new Set(["crates/api/src/unrelated.rs"]),
        },
        openThreadPaths: { status: "ok", paths: new Set() },
        workdir: dir,
      });
      expect(rsTracedEval.wouldSkipFiles).toEqual(["crates/api/src/traced.rs"]);

      // 10d) Non-root Rust file `crates/api/src/foo.rs` with `mod limits;` resolves child
      //      modules under `crates/api/src/foo/limits.rs` and `crates/api/src/foo/limits/mod.rs`.
      writeRepoFile(
        dir,
        "crates/api/src/foo.rs",
        "mod limits;\npub fn run() { limits::check(); }\n",
      );
      const rsNestedFile: DiffFile = {
        path: "crates/api/src/foo.rs",
        patch:
          "@@ -1,2 +1,2 @@\n mod limits;\n-pub fn run() {}\n+pub fn run() { limits::check(); }",
      };
      const rsNestedChildEval = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: [rsNestedFile],
        priorPatches: {
          baseSha: SHA_BASE_1,
          filePatchIds: {
            "crates/api/src/foo.rs": computeFileSkipFingerprint(rsNestedFile)!,
          },
        },
        currentBaseSha: SHA_BASE_2,
        mergeBaseDelta: {
          status: "ok",
          files: new Set(["crates/api/src/foo/limits.rs"]),
        },
        openThreadPaths: { status: "ok", paths: new Set() },
        workdir: dir,
      });
      expect(rsNestedChildEval.wouldSkipFiles).toEqual([]);
      expect(rsNestedChildEval.guardReasons["crates/api/src/foo.rs"]).toContain(
        "base_modified_dependency",
      );

      const rsNestedModChildEval = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: [rsNestedFile],
        priorPatches: {
          baseSha: SHA_BASE_1,
          filePatchIds: {
            "crates/api/src/foo.rs": computeFileSkipFingerprint(rsNestedFile)!,
          },
        },
        currentBaseSha: SHA_BASE_2,
        mergeBaseDelta: {
          status: "ok",
          files: new Set(["crates/api/src/foo/limits/mod.rs"]),
        },
        openThreadPaths: { status: "ok", paths: new Set() },
        workdir: dir,
      });
      expect(rsNestedModChildEval.wouldSkipFiles).toEqual([]);
      expect(
        rsNestedModChildEval.guardReasons["crates/api/src/foo.rs"],
      ).toContain("base_modified_dependency");

      // Root/dir module files (`lib.rs`, `main.rs`, `mod.rs`) keep sibling resolution.
      writeRepoFile(
        dir,
        "crates/api/src/lib.rs",
        "mod limits;\npub fn boot() { limits::check(); }\n",
      );
      const rsLibFile: DiffFile = {
        path: "crates/api/src/lib.rs",
        patch:
          "@@ -1,2 +1,2 @@\n mod limits;\n-pub fn boot() {}\n+pub fn boot() { limits::check(); }",
      };
      const rsLibSiblingEval = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: [rsLibFile],
        priorPatches: {
          baseSha: SHA_BASE_1,
          filePatchIds: {
            "crates/api/src/lib.rs": computeFileSkipFingerprint(rsLibFile)!,
          },
        },
        currentBaseSha: SHA_BASE_2,
        mergeBaseDelta: {
          status: "ok",
          files: new Set(["crates/api/src/limits.rs"]),
        },
        openThreadPaths: { status: "ok", paths: new Set() },
        workdir: dir,
      });
      expect(rsLibSiblingEval.wouldSkipFiles).toEqual([]);
      expect(rsLibSiblingEval.guardReasons["crates/api/src/lib.rs"]).toContain(
        "base_modified_dependency",
      );

      // Custom Cargo target roots (e.g. examples/arithmetic/bench.rs) also keep sibling resolution.
      writeRepoFile(
        dir,
        "examples/arithmetic/bench.rs",
        "mod parser;\nfn main() { parser::run(); }\n",
      );
      const rsCustomTargetFile: DiffFile = {
        path: "examples/arithmetic/bench.rs",
        patch:
          "@@ -1,2 +1,2 @@\n mod parser;\n-fn main() {}\n+fn main() { parser::run(); }",
      };
      const rsCustomTargetEval = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: [rsCustomTargetFile],
        priorPatches: {
          baseSha: SHA_BASE_1,
          filePatchIds: {
            "examples/arithmetic/bench.rs":
              computeFileSkipFingerprint(rsCustomTargetFile)!,
          },
        },
        currentBaseSha: SHA_BASE_2,
        mergeBaseDelta: {
          status: "ok",
          files: new Set(["examples/arithmetic/parser.rs"]),
        },
        openThreadPaths: { status: "ok", paths: new Set() },
        workdir: dir,
      });
      expect(rsCustomTargetEval.wouldSkipFiles).toEqual([]);
      expect(
        rsCustomTargetEval.guardReasons["examples/arithmetic/bench.rs"],
      ).toContain("base_modified_dependency");

      // 11) Same-base force push: unchanged consumer `src/consumer.ts` must NOT skip when
      //     its dependency `src/helper.ts` changed in `headDelta` (or when `headDelta` fails).
      writeRepoFile(
        dir,
        "src/consumer.ts",
        'import { helper } from "./helper";\nexport const run = () => helper();\n',
      );
      writeRepoFile(
        dir,
        "src/helper.ts",
        "export function helper() { return 2; }\n",
      );
      const consumerFile: DiffFile = {
        path: "src/consumer.ts",
        patch:
          '@@ -1,2 +1,2 @@\n import { helper } from "./helper";\n-export const run = () => 1;\n+export const run = () => helper();',
      };
      const sameBaseDepChanged = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: [consumerFile],
        priorPatches: {
          baseSha: SHA_BASE_1,
          filePatchIds: {
            "src/consumer.ts": computeFileSkipFingerprint(consumerFile)!,
          },
        },
        currentBaseSha: SHA_BASE_1,
        mergeBaseDelta: { status: "same_base" },
        headDelta: { status: "ok", files: new Set(["src/helper.ts"]) },
        openThreadPaths: { status: "ok", paths: new Set() },
        workdir: dir,
      });
      expect(sameBaseDepChanged.wouldSkipFiles).toEqual([]);
      expect(sameBaseDepChanged.guardReasons["src/consumer.ts"]).toContain(
        "base_modified_dependency",
      );

      const sameBaseHeadDeltaFailed = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: [consumerFile],
        priorPatches: {
          baseSha: SHA_BASE_1,
          filePatchIds: {
            "src/consumer.ts": computeFileSkipFingerprint(consumerFile)!,
          },
        },
        currentBaseSha: SHA_BASE_1,
        mergeBaseDelta: { status: "same_base" },
        headDelta: { status: "failed" },
        openThreadPaths: { status: "ok", paths: new Set() },
        workdir: dir,
      });
      expect(sameBaseHeadDeltaFailed.wouldSkipFiles).toEqual([]);
      expect(sameBaseHeadDeltaFailed.guardReasons["src/consumer.ts"]).toContain(
        "head_delta_failed",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses activeFiles for shared-prefix headless ensemble legs so skipped huge patches cannot omit kept files", async () => {
    const repo = makeGitRepoWithRebase();
    try {
      const priorIdA = computeFileSkipFingerprint({
        path: "src/a.ts",
        patch: repo.patchAHead1,
        mode: "100644",
      })!;
      const priorMarker = encodePatchesMarker("code", {
        baseSha: repo.base2,
        filePatchIds: { "src/a.ts": priorIdA },
      })!;
      const priorBody = `Prior\n\n${priorMarker}\n<!-- loupe:summary:code sha=${repo.head1} -->`;

      const octokit = makeOctokitForRebase({
        base1: repo.base2,
        base2: repo.base2,
        head1: repo.head1,
        head2: repo.head2,
        mergeBaseSha: repo.base2,
        priorMarkerBody: priorBody,
        filesAtHead2: [
          { filename: "src/a.ts", patch: repo.patchAHead2 },
          { filename: "src/b.ts", patch: repo.patchBHead2 },
        ],
        deltaHead1ToHead2: ["src/a.ts", "src/b.ts"],
        mergeBaseDeltaFiles: [],
      });
      const rec = makeRecordingHarness();
      const produced = await produceReview({
        octokit,
        ref: { owner: "o", repo: "r", pull_number: 1 },
        harness: rec.harness,
        workdir: repo.dir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        agentic: false,
        verify: false,
        promptLayout: "shared-prefix",
        ensembleModels: [
          { model: "model-a", reasoning: "low" },
          { model: "model-b", reasoning: "high" },
        ],
        incremental: { patchIdSkip: "on" },
        logger: makeLogger(),
      });
      expect(rec.contexts).toHaveLength(2);
      // Both headless ensemble legs should receive only kept `src/b.ts`, NOT skipped `src/a.ts`.
      for (const ctx of rec.contexts) {
        expect(ctx.userPrompt).toContain("src/b.ts");
        expect(ctx.userPrompt).not.toContain("### src/a.ts");
      }
      expect(produced.diagnostics.patchIdSkipped).toBe(1);
    } finally {
      rmSync(repo.dir, { recursive: true, force: true });
    }
  });

  it("uses activeFiles for unsharded shared-prefix timeout fallback after high-reasoning step-down", async () => {
    const repo = makeGitRepoWithRebase();
    try {
      const priorIdA = computeFileSkipFingerprint({
        path: "src/a.ts",
        patch: repo.patchAHead1,
        mode: "100644",
      })!;
      const priorMarker = encodePatchesMarker("code", {
        baseSha: repo.base2,
        filePatchIds: { "src/a.ts": priorIdA },
      })!;
      const priorBody = `Prior\n\n${priorMarker}\n<!-- loupe:summary:code sha=${repo.head1} -->`;

      const octokit = makeOctokitForRebase({
        base1: repo.base2,
        base2: repo.base2,
        head1: repo.head1,
        head2: repo.head2,
        mergeBaseSha: repo.base2,
        priorMarkerBody: priorBody,
        filesAtHead2: [
          { filename: "src/a.ts", patch: repo.patchAHead2 },
          { filename: "src/b.ts", patch: repo.patchBHead2 },
        ],
        deltaHead1ToHead2: ["src/a.ts", "src/b.ts"],
        mergeBaseDeltaFiles: [],
      });
      const fallbackContexts: HarnessContext[] = [];
      let callCount = 0;
      const timeoutThenFallbackHarness: Harness = {
        name: "fake",
        credentialKeys: [],
        available: () => Promise.resolve(true),
        review: async (ctx) => {
          callCount += 1;
          if (callCount === 1) {
            throw new HarnessError("primary agentic pass timed out", "timeout");
          }
          fallbackContexts.push(ctx);
          return JSON.stringify({ findings: [], summary: "ok", concerns: [] });
        },
      };

      const produced = await produceReview({
        octokit,
        ref: { owner: "o", repo: "r", pull_number: 1 },
        harness: timeoutThenFallbackHarness,
        workdir: repo.dir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        agentic: true,
        reasoning: "high",
        verify: false,
        promptLayout: "shared-prefix",
        incremental: { patchIdSkip: "on" },
        logger: makeLogger(),
      });
      expect(fallbackContexts).toHaveLength(1);
      // Timeout fallback stepped down reasoning from high -> medium and must still
      // use `activeFiles` (only kept `src/b.ts`, NOT skipped `src/a.ts`).
      expect(fallbackContexts[0]!.userPrompt).toContain("src/b.ts");
      expect(fallbackContexts[0]!.userPrompt).not.toContain("### src/a.ts");
      expect(produced.diagnostics.patchIdSkipped).toBe(1);
    } finally {
      rmSync(repo.dir, { recursive: true, force: true });
    }
  });

  it("keeps unchanged consumer in review on a same-base force push when an imported helper changed", async () => {
    const dir = makeTempDir("loupe-samebase-forcepush-");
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
    try {
      git(["init", "-b", "main"]);
      writeRepoFile(
        dir,
        "src/helper.ts",
        "export function helper(n: number) { return n + 1; }\n",
      );
      writeRepoFile(
        dir,
        "src/a.ts",
        'import { helper } from "./helper";\nexport const alpha = (n: number) => helper(n);\n',
      );
      git(["add", "."]);
      git(["commit", "-m", "base"]);
      const baseSha = git(["rev-parse", "HEAD"]);

      // Push 1: edits src/a.ts.
      git(["checkout", "-b", "feat"]);
      writeRepoFile(
        dir,
        "src/a.ts",
        'import { helper } from "./helper";\nexport const alpha = (n: number) => helper(n * 2);\n',
      );
      git(["add", "."]);
      git(["commit", "-m", "push 1"]);
      const head1 = git(["rev-parse", "HEAD"]);
      const rawA1 = git([
        "diff",
        "-U3",
        `${baseSha}..${head1}`,
        "--",
        "src/a.ts",
      ]);
      const patchA1 = rawA1.slice(rawA1.indexOf("@@ "));

      // Same-base force push 2: rewrites branch on identical baseSha, keeping
      // src/a.ts's patch identical while changing imported src/helper.ts.
      git(["checkout", "--orphan", "feat2"]);
      git(["reset", "--hard", baseSha]);
      writeRepoFile(
        dir,
        "src/a.ts",
        'import { helper } from "./helper";\nexport const alpha = (n: number) => helper(n * 2);\n',
      );
      writeRepoFile(
        dir,
        "src/helper.ts",
        "export function helper(n: number) { return n + 100; }\n",
      );
      git(["add", "."]);
      git(["commit", "-m", "force push 2"]);
      const head2 = git(["rev-parse", "HEAD"]);
      const rawA2 = git([
        "diff",
        "-U3",
        `${baseSha}..${head2}`,
        "--",
        "src/a.ts",
      ]);
      const patchA2 = rawA2.slice(rawA2.indexOf("@@ "));
      const rawH2 = git([
        "diff",
        "-U3",
        `${baseSha}..${head2}`,
        "--",
        "src/helper.ts",
      ]);
      const patchH2 = rawH2.slice(rawH2.indexOf("@@ "));

      const priorIdA = computeFileSkipFingerprint({
        path: "src/a.ts",
        patch: patchA1,
        mode: "100644",
      })!;
      const priorMarker = encodePatchesMarker("code", {
        baseSha,
        filePatchIds: { "src/a.ts": priorIdA },
      })!;
      const octokit = makeOctokitForRebase({
        base1: baseSha,
        base2: baseSha,
        head1,
        head2,
        mergeBaseSha: baseSha,
        priorMarkerBody: `Prior\n\n${priorMarker}\n<!-- loupe:summary:code sha=${head1} -->`,
        filesAtHead2: [
          { filename: "src/a.ts", patch: patchA2 },
          { filename: "src/helper.ts", patch: patchH2 },
        ],
        deltaHead1ToHead2: ["src/a.ts", "src/helper.ts"],
        mergeBaseDeltaFiles: [],
      });

      const rec = makeRecordingHarness();
      const produced = await produceReview({
        octokit,
        ref: { owner: "o", repo: "r", pull_number: 1 },
        harness: rec.harness,
        workdir: dir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        verify: false,
        incremental: { patchIdSkip: "on" },
        logger: makeLogger(),
      });
      // src/a.ts MUST NOT be skipped because its dependency src/helper.ts changed
      // between head1 and head2 despite baseSha being unchanged.
      expect(produced.diagnostics.patchIdSkipped).toBeUndefined();
      expect(produced.fileCount).toBe(2);
      expect(produced.refreshPaths.has("src/a.ts")).toBe(true);
      expect(produced.refreshPaths.has("src/helper.ts")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("partitions unsharded delta-sized headless fallback into budget-sized batches so large cumulative files are not omitted", async () => {
    const dir = makeTempDir("loupe-delta-fallback-batch-");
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
    try {
      git(["init", "-b", "main"]);
      writeRepoFile(dir, "src/big1.ts", "export const init1 = 0;\n");
      writeRepoFile(dir, "src/big2.ts", "export const init2 = 0;\n");
      git(["add", "."]);
      git(["commit", "-m", "base"]);
      const baseSha = git(["rev-parse", "HEAD"]);

      // Push 1: adds ~100 KB to both src/big1.ts and src/big2.ts (>180 KB combined).
      git(["checkout", "-b", "feat"]);
      const bigBody1 = Array.from(
        { length: 2_600 },
        (_, i) => `export const a_${i} = "${"x".repeat(25)}";`,
      ).join("\n");
      const bigBody2 = Array.from(
        { length: 2_600 },
        (_, i) => `export const b_${i} = "${"y".repeat(25)}";`,
      ).join("\n");
      writeRepoFile(
        dir,
        "src/big1.ts",
        `${bigBody1}\nexport const tail1 = 1;\n`,
      );
      writeRepoFile(
        dir,
        "src/big2.ts",
        `${bigBody2}\nexport const tail2 = 1;\n`,
      );
      git(["add", "."]);
      git(["commit", "-m", "push 1"]);
      const head1 = git(["rev-parse", "HEAD"]);

      // Push 2: tiny 1-line delta edit to each file so delta sizing picks 1 agentic pass.
      writeRepoFile(
        dir,
        "src/big1.ts",
        `${bigBody1}\nexport const tail1 = 2;\n`,
      );
      writeRepoFile(
        dir,
        "src/big2.ts",
        `${bigBody2}\nexport const tail2 = 2;\n`,
      );
      git(["add", "."]);
      git(["commit", "-m", "push 2"]);
      const head2 = git(["rev-parse", "HEAD"]);

      const rawBig1 = git([
        "diff",
        "-U3",
        `${baseSha}..${head2}`,
        "--",
        "src/big1.ts",
      ]);
      const patchBig1 = rawBig1.slice(rawBig1.indexOf("@@ "));
      const rawBig2 = git([
        "diff",
        "-U3",
        `${baseSha}..${head2}`,
        "--",
        "src/big2.ts",
      ]);
      const patchBig2 = rawBig2.slice(rawBig2.indexOf("@@ "));
      expect(patchBig1.length).toBeGreaterThan(100_000);
      expect(patchBig2.length).toBeGreaterThan(100_000);

      const octokit = makeOctokitForRebase({
        base1: baseSha,
        base2: baseSha,
        head1,
        head2,
        mergeBaseSha: baseSha,
        priorMarkerBody: `Prior\n\n<!-- loupe:summary:code sha=${head1} -->`,
        filesAtHead2: [
          { filename: "src/big1.ts", patch: patchBig1 },
          { filename: "src/big2.ts", patch: patchBig2 },
        ],
        deltaHead1ToHead2: ["src/big1.ts", "src/big2.ts"],
        mergeBaseDeltaFiles: [],
      });

      const fallbackContexts: HarnessContext[] = [];
      let calls = 0;
      const timeoutThenBatchHarness: Harness = {
        name: "fake",
        credentialKeys: [],
        available: () => Promise.resolve(true),
        review: async (ctx) => {
          calls += 1;
          if (calls === 1) {
            throw new HarnessError("primary agentic pass timed out", "timeout");
          }
          fallbackContexts.push(ctx);
          return JSON.stringify({
            summary: `batch ${fallbackContexts.length} ok`,
            findings: [],
            concerns: [],
          });
        },
      };

      const produced = await produceReview({
        octokit,
        ref: { owner: "o", repo: "r", pull_number: 1 },
        harness: timeoutThenBatchHarness,
        workdir: dir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        agentic: true,
        verify: false,
        incremental: { patchIdSkip: "on" },
        logger: makeLogger(),
      });

      // Fallback splits the two ~100 KB files into 2 headless batches so neither is starved.
      expect(fallbackContexts).toHaveLength(2);
      const joinedFallbackPrompts = fallbackContexts
        .map((c) => c.userPrompt)
        .join("\n");
      expect(joinedFallbackPrompts).toContain("### src/big1.ts");
      expect(joinedFallbackPrompts).toContain("### src/big2.ts");
      for (const ctx of fallbackContexts) {
        expect(ctx.userPrompt).not.toContain(
          "omitted to stay within prompt budget",
        );
      }
      expect(produced.diagnostics.mode).toBe("fallback");
      // Fallback runs are degraded and intentionally do not advance persisted patchState.
      expect(produced.patchState).toBeUndefined();

      // Partial batch failure keeps surviving batch results and excludes the
      // failed batch's path from refreshPaths / covered coverage.
      let partialCalls = 0;
      const partialFailHarness: Harness = {
        name: "fake",
        credentialKeys: [],
        available: () => Promise.resolve(true),
        review: async (ctx) => {
          partialCalls += 1;
          if (partialCalls === 1) {
            throw new HarnessError("primary agentic pass timed out", "timeout");
          }
          if (ctx.userPrompt.includes("### src/big2.ts")) {
            return "";
          }
          return JSON.stringify({
            summary: "batch 1 survived",
            findings: [],
            concerns: [],
            highlights: ["reviewed big1"],
          });
        },
      };
      const partialProduced = await produceReview({
        octokit: makeOctokitForRebase({
          base1: baseSha,
          base2: baseSha,
          head1,
          head2,
          mergeBaseSha: baseSha,
          priorMarkerBody: `Prior\n\n<!-- loupe:summary:code sha=${head1} -->`,
          filesAtHead2: [
            { filename: "src/big1.ts", patch: patchBig1 },
            { filename: "src/big2.ts", patch: patchBig2 },
          ],
          deltaHead1ToHead2: ["src/big1.ts", "src/big2.ts"],
          mergeBaseDeltaFiles: [],
        }),
        ref: { owner: "o", repo: "r", pull_number: 1 },
        harness: partialFailHarness,
        workdir: dir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        agentic: true,
        verify: false,
        incremental: { patchIdSkip: "on" },
        logger: makeLogger(),
      });
      expect(partialProduced.review.summary).toContain("batch 1 survived");
      expect(partialProduced.diagnostics.uncoveredFiles).toBe(1);
      expect(partialProduced.refreshPaths.has("src/big1.ts")).toBe(true);
      expect(partialProduced.refreshPaths.has("src/big2.ts")).toBe(false);

      // Full-sized review of two ~100 KB generated files stays unsharded (generated
      // files are excluded from sharding), and still budget-batches on fallback.
      const fullFallbackPrompts: string[] = [];
      let fullCalls = 0;
      const fullFallbackHarness: Harness = {
        name: "fake",
        credentialKeys: [],
        available: () => Promise.resolve(true),
        review: async (ctx) => {
          fullCalls += 1;
          if (fullCalls === 1) {
            throw new HarnessError("primary agentic pass timed out", "timeout");
          }
          fullFallbackPrompts.push(ctx.userPrompt);
          return JSON.stringify({
            summary: `gen batch ${fullFallbackPrompts.length} ok`,
            findings: [],
            concerns: [],
          });
        },
      };
      const fullProduced = await produceReview({
        octokit: makeOctokitForRebase({
          base1: baseSha,
          base2: baseSha,
          head1,
          head2,
          mergeBaseSha: baseSha,
          priorMarkerBody: "",
          filesAtHead2: [
            { filename: "src/gen1.generated.ts", patch: patchBig1 },
            { filename: "src/gen2.generated.ts", patch: patchBig2 },
          ],
          deltaHead1ToHead2: ["src/gen1.generated.ts", "src/gen2.generated.ts"],
          mergeBaseDeltaFiles: [],
        }),
        ref: { owner: "o", repo: "r", pull_number: 1 },
        harness: fullFallbackHarness,
        workdir: dir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        agentic: true,
        verify: false,
        incremental: { patchIdSkip: "on" },
        logger: makeLogger(),
      });
      expect(fullFallbackPrompts).toHaveLength(2);
      const joinedFull = fullFallbackPrompts.join("\n");
      expect(joinedFull).toContain("### src/gen1.generated.ts");
      expect(joinedFull).toContain("### src/gen2.generated.ts");
      expect(fullProduced.diagnostics.uncoveredFiles).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("isolates persisted patches markers by commentScope across encode, parse, getLastReviewed, and upsertCombinedSummary", async () => {
    const apiState = {
      baseSha: SHA_BASE_1,
      filePatchIds: { "api/a.ts": "1111111111111111.2222222222222222" },
    };
    const webState = {
      baseSha: SHA_BASE_2,
      filePatchIds: { "web/b.ts": "3333333333333333.4444444444444444" },
    };

    const apiMarker = encodePatchesMarker("code", apiState, { scope: "api" })!;
    const webMarker = encodePatchesMarker("code", webState, { scope: "web" })!;
    expect(apiMarker).toContain("<!-- loupe:patches:api:code ");
    expect(webMarker).toContain("<!-- loupe:patches:web:code ");

    const combinedText = `${apiMarker}\n${webMarker}`;
    expect(parseLastPatchesMarker(combinedText, "code", "api")).toEqual(
      apiState,
    );
    expect(parseLastPatchesMarker(combinedText, "code", "web")).toEqual(
      webState,
    );
    expect(parseLastPatchesMarker(combinedText, "code")).toBeUndefined();

    const comments = [
      {
        id: 201,
        body: [
          "## 🔍 Loupe review (api)",
          apiMarker,
          `<!-- loupe:summary:api:code sha=${SHA_HEAD_1} -->`,
          "<!-- loupe:summary:combined:api -->",
        ].join("\n\n"),
        user: { login: "loupe-bot" },
      },
      {
        id: 202,
        body: [
          "## 🔍 Loupe review (web)",
          webMarker,
          `<!-- loupe:summary:web:code sha=${SHA_HEAD_2} -->`,
          "<!-- loupe:summary:combined:web -->",
        ].join("\n\n"),
        user: { login: "loupe-bot" },
      },
    ];
    const updatedComments: Array<{ id: number; body: string }> = [];
    const baseOctokit = {
      users: {
        getAuthenticated: vi
          .fn()
          .mockResolvedValue({ data: { login: "loupe-bot" } }),
      },
      issues: {
        listComments: vi.fn().mockResolvedValue({ data: comments }),
        createComment: vi.fn().mockResolvedValue({ data: { id: 300 } }),
        updateComment: vi
          .fn()
          .mockImplementation(
            ({ comment_id, body }: { comment_id: number; body: string }) => {
              updatedComments.push({ id: comment_id, body });
              return Promise.resolve({ data: { id: comment_id } });
            },
          ),
      },
      pulls: {
        listReviews: vi.fn().mockResolvedValue({ data: [] }),
      },
    };
    const octokit = {
      ...baseOctokit,
      rest: baseOctokit,
      paginate: vi.fn().mockResolvedValue(comments),
    } as unknown as ReviewRequest["octokit"];

    const lastApi = await getLastReviewed(
      octokit,
      { owner: "o", repo: "r", pull_number: 1 },
      "code",
      undefined,
      "api",
    );
    expect(lastApi).toEqual({
      unknown: false,
      sha: SHA_HEAD_1,
      patches: apiState,
    });

    const lastWeb = await getLastReviewed(
      octokit,
      { owner: "o", repo: "r", pull_number: 1 },
      "code",
      undefined,
      "web",
    );
    expect(lastWeb).toEqual({
      unknown: false,
      sha: SHA_HEAD_2,
      patches: webState,
    });

    const lastUnscoped = await getLastReviewed(
      octokit,
      { owner: "o", repo: "r", pull_number: 1 },
      "code",
    );
    expect(lastUnscoped).toEqual({ unknown: false });

    await upsertCombinedSummary(
      octokit,
      { owner: "o", repo: "r", pull_number: 1 },
      [
        "## 🔍 Loupe review (api)",
        `<!-- loupe:summary:api:docs sha=${SHA_HEAD_2} -->`,
        "<!-- loupe:summary:combined:api -->",
      ].join("\n\n"),
      { scope: "api" },
    );
    expect(updatedComments).toHaveLength(1);
    expect(updatedComments[0]!.id).toBe(201);
    expect(
      parseLastPatchesMarker(updatedComments[0]!.body, "code", "api"),
    ).toEqual(apiState);
    expect(
      parseLastPatchesMarker(updatedComments[0]!.body, "code", "web"),
    ).toBeUndefined();
  });

  it("scopes sharded headless fallback batching and coverage to the current shard so sibling shard failures are never masked", async () => {
    const dir = mkdtempSync(join(tmpdir(), "loupe-shard-fallback-scope-"));
    try {
      const makeBigBody = (prefix: string) =>
        Array.from(
          { length: 2_300 },
          (_, i) => `export const ${prefix}_${i} = "${"x".repeat(36)}";`,
        ).join("\n");
      const makeAddedPatch = (content: string) =>
        `@@ -0,0 +1,${content.split("\n").length} @@\n${content
          .split("\n")
          .map((l) => `+${l}`)
          .join("\n")}`;

      const bigFiles = [
        { filename: "pkg-a/one.ts", body: makeBigBody("a1") },
        { filename: "pkg-a/two.ts", body: makeBigBody("a2") },
        { filename: "pkg-b/one.ts", body: makeBigBody("b1") },
        { filename: "pkg-b/two.ts", body: makeBigBody("b2") },
      ];
      mkdirSync(join(dir, "pkg-a"), { recursive: true });
      mkdirSync(join(dir, "pkg-b"), { recursive: true });
      for (const f of bigFiles) {
        writeFileSync(join(dir, f.filename), f.body);
      }

      // Case 1: Every shard has two large files (>180k total). Shard 1 falls
      // back into 2 budget batches while shard 2 fails completely (quota).
      // Fallback batches must stay within shard 1 (2 files total, never all 4),
      // and shard 2's 2 files must remain uncovered.
      const fallbackPromptsCase1: string[] = [];
      const harnessCase1: Harness = {
        name: "fake",
        credentialKeys: [],
        available: () => Promise.resolve(true),
        review: async (ctx) => {
          if (ctx.phase?.includes("/s2")) {
            throw new HarnessError("quota exhausted on shard 2", "quota");
          }
          if (ctx.agentic) {
            throw new HarnessError("shard 1 timed out", "timeout");
          }
          fallbackPromptsCase1.push(ctx.userPrompt);
          return JSON.stringify({
            summary: `shard 1 fallback batch ${fallbackPromptsCase1.length}`,
            findings: [],
            concerns: [],
          });
        },
      };

      const produced1 = await produceReview({
        octokit: makeOctokitForRebase({
          base1: SHA_BASE_1,
          base2: SHA_BASE_1,
          head1: SHA_HEAD_1,
          head2: SHA_HEAD_2,
          mergeBaseSha: SHA_BASE_1,
          priorMarkerBody: "",
          filesAtHead2: bigFiles.map((f) => ({
            filename: f.filename,
            patch: makeAddedPatch(f.body),
          })),
          deltaHead1ToHead2: bigFiles.map((f) => f.filename),
          mergeBaseDeltaFiles: [],
        }),
        ref: { owner: "o", repo: "r", pull_number: 1 },
        harness: harnessCase1,
        workdir: dir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        agentic: true,
        verify: false,
        sharding: { maxFiles: 2, maxDiffChars: 10_000, maxShards: 2 },
        logger: makeLogger(),
      });

      expect(produced1.diagnostics.shardCount).toBe(2);
      expect(fallbackPromptsCase1).toHaveLength(2);
      const fallbackHeaders1 = fallbackPromptsCase1.flatMap((prompt) =>
        [...prompt.matchAll(/^### (pkg-[ab]\/(?:one|two)\.ts)$/gm)].map(
          (m) => m[1]!,
        ),
      );
      expect(new Set(fallbackHeaders1).size).toBe(2);
      expect(produced1.diagnostics.uncoveredFiles).toBe(2);
      expect(produced1.refreshPaths.size).toBe(2);
      for (const coveredPath of fallbackHeaders1) {
        expect(produced1.refreshPaths.has(coveredPath)).toBe(true);
      }

      // Case 2: Small 4-file PR (2 files per shard). Shard 2 succeeds via
      // single-batch headless fallback while shard 1 fails completely. Shard 2
      // must ONLY credit its own 2 files, never masking shard 1's 2 uncovered
      // files.
      const smallFiles = [
        { filename: "pkg-a/one.ts", body: "export const a1 = 1;\n" },
        { filename: "pkg-a/two.ts", body: "export const a2 = 2;\n" },
        { filename: "pkg-b/one.ts", body: "export const b1 = 3;\n" },
        { filename: "pkg-b/two.ts", body: "export const b2 = 4;\n" },
      ];
      for (const f of smallFiles) {
        writeFileSync(join(dir, f.filename), f.body);
      }
      const fallbackPromptsCase2: string[] = [];
      const harnessCase2: Harness = {
        name: "fake",
        credentialKeys: [],
        available: () => Promise.resolve(true),
        review: async (ctx) => {
          if (ctx.phase?.includes("/s1")) {
            throw new HarnessError("quota exhausted on shard 1", "quota");
          }
          if (ctx.agentic) {
            throw new HarnessError("shard 2 timed out", "timeout");
          }
          fallbackPromptsCase2.push(ctx.userPrompt);
          return JSON.stringify({
            summary: "shard 2 single-batch fallback ok",
            findings: [],
            concerns: [],
          });
        },
      };

      const produced2 = await produceReview({
        octokit: makeOctokitForRebase({
          base1: SHA_BASE_1,
          base2: SHA_BASE_1,
          head1: SHA_HEAD_1,
          head2: SHA_HEAD_2,
          mergeBaseSha: SHA_BASE_1,
          priorMarkerBody: "",
          filesAtHead2: smallFiles.map((f) => ({
            filename: f.filename,
            patch: makeAddedPatch(f.body),
          })),
          deltaHead1ToHead2: smallFiles.map((f) => f.filename),
          mergeBaseDeltaFiles: [],
        }),
        ref: { owner: "o", repo: "r", pull_number: 1 },
        harness: harnessCase2,
        workdir: dir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        agentic: true,
        verify: false,
        sharding: { maxFiles: 2, maxDiffChars: 10_000, maxShards: 2 },
        logger: makeLogger(),
      });

      expect(produced2.diagnostics.shardCount).toBe(2);
      expect(fallbackPromptsCase2).toHaveLength(1);
      expect(produced2.diagnostics.uncoveredFiles).toBe(2);
      expect(produced2.refreshPaths.size).toBe(2);
      const fallbackHeaders2 = [
        ...fallbackPromptsCase2[0]!.matchAll(
          /^### (pkg-[ab]\/(?:one|two)\.ts)$/gm,
        ),
      ].map((m) => m[1]!);
      expect(new Set(fallbackHeaders2).size).toBe(2);
      for (const coveredPath of fallbackHeaders2) {
        expect(produced2.refreshPaths.has(coveredPath)).toBe(true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves dotted TypeScript imports (./rules.v2 -> rules.v2.ts) and fails open on oversized barrels", () => {
    const dir = mkdtempSync(join(tmpdir(), "loupe-dotted-and-barrel-"));
    try {
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(
        join(dir, "src/rules.v2.ts"),
        "export const rules = { strict: true };\n",
      );
      writeFileSync(
        join(dir, "src/consumer.ts"),
        'import { rules } from "./rules.v2";\nexport const cfg = rules;\n',
      );
      // Oversized (>512 KiB) barrel re-exporting an underlying module.
      writeFileSync(
        join(dir, "src/big-barrel.ts"),
        `export { helper } from "./leaf";\n// ${"x".repeat(520 * 1024)}\n`,
      );
      writeFileSync(join(dir, "src/leaf.ts"), "export const helper = 1;\n");
      writeFileSync(
        join(dir, "src/barrel-user.ts"),
        'import { helper } from "./big-barrel";\nexport const value = helper;\n',
      );

      const consumerFile: DiffFile = {
        path: "src/consumer.ts",
        mode: "100644",
        patch:
          '@@ -1,2 +1,2 @@\n import { rules } from "./rules.v2";\n-export const cfg = rules;\n+export const cfg = { ...rules };',
      };
      const barrelUserFile: DiffFile = {
        path: "src/barrel-user.ts",
        mode: "100644",
        patch:
          '@@ -1,2 +1,2 @@\n import { helper } from "./big-barrel";\n-export const value = helper;\n+export const value = helper + 1;',
      };
      const priorPatchIds: Record<string, string> = {
        "src/consumer.ts": computeFileSkipFingerprint(consumerFile)!,
        "src/barrel-user.ts": computeFileSkipFingerprint(barrelUserFile)!,
      };

      const evalResult = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: [consumerFile, barrelUserFile],
        currentBaseSha: SHA_BASE_2,
        priorPatches: { baseSha: SHA_BASE_1, filePatchIds: priorPatchIds },
        mergeBaseDelta: {
          status: "ok",
          files: new Set(["src/rules.v2.ts", "src/leaf.ts"]),
        },
        openThreadPaths: { status: "ok", paths: new Set() },
        workdir: dir,
      });

      expect(evalResult.wouldSkipFiles).toEqual([]);
      expect(evalResult.guardReasons["src/consumer.ts"]).toContain(
        "base_modified_dependency",
      );
      expect(evalResult.guardReasons["src/barrel-user.ts"]).toContain(
        "dependency_parse_failed",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves tsconfig paths/baseUrl/extends and package.json #imports and fails open on malformed tsconfig or unresolvable #imports", () => {
    const dir = mkdtempSync(join(tmpdir(), "loupe-ts-aliases-"));
    try {
      mkdirSync(join(dir, "packages/app/src/settings"), { recursive: true });
      mkdirSync(join(dir, "packages/app/src/db"), { recursive: true });
      mkdirSync(join(dir, "packages/app/src/barrel"), { recursive: true });
      mkdirSync(join(dir, "packages/app/src/utils"), { recursive: true });
      mkdirSync(join(dir, "packages/broken/src"), { recursive: true });

      // Base tsconfig with JSONC comments + trailing comma + paths.
      writeFileSync(
        join(dir, "tsconfig.base.json"),
        `{
          // shared compiler options
          "compilerOptions": {
            "baseUrl": ".",
            "paths": {
              "@config/*": ["packages/app/src/settings/*"],
              "~/*": ["packages/app/src/*"],
            },
          },
        }\n`,
      );
      writeFileSync(
        join(dir, "packages/app/tsconfig.json"),
        `{
          "extends": "../../tsconfig.base.json",
          "compilerOptions": {
            /* local override */
            "baseUrl": "./src",
          }
        }\n`,
      );
      writeFileSync(
        join(dir, "packages/app/package.json"),
        JSON.stringify({
          name: "app",
          imports: {
            "#db/*": {
              types: "./src/db/*.ts",
              default: "./dist/db/*.js",
            },
          },
        }),
      );
      writeFileSync(
        join(dir, "packages/app/src/settings/limits.ts"),
        "export const MAX_ITEMS = 10;\n",
      );
      writeFileSync(
        join(dir, "packages/app/src/db/client.ts"),
        "export const query = () => 1;\n",
      );
      writeFileSync(
        join(dir, "packages/app/src/barrel/index.ts"),
        'export { secret } from "./secret";\n',
      );
      writeFileSync(
        join(dir, "packages/app/src/barrel/secret.ts"),
        "export const secret = 42;\n",
      );
      writeFileSync(
        join(dir, "packages/app/src/utils/auth.ts"),
        "export const checkAuth = () => true;\n",
      );

      // 1) @config/limits via inherited tsconfig paths (prefix does not match target dir `settings`).
      writeFileSync(
        join(dir, "packages/app/src/use-config.ts"),
        'import { MAX_ITEMS } from "@config/limits";\nexport const n = MAX_ITEMS;\n',
      );
      // 2) #db/client via package.json imports.
      writeFileSync(
        join(dir, "packages/app/src/use-subpath.ts"),
        'import { query } from "#db/client";\nexport const q = query;\n',
      );
      // 3) Barrel re-export through ~/barrel alias.
      writeFileSync(
        join(dir, "packages/app/src/use-barrel-alias.ts"),
        'import { secret } from "~/barrel";\nexport const s = secret;\n',
      );
      // 4) Unresolvable #missing subpath import must fail open.
      writeFileSync(
        join(dir, "packages/app/src/use-unknown-hash.ts"),
        'import { x } from "#missing/mod";\nexport const y = x;\n',
      );
      // 5) Malformed tsconfig.json in ancestor must fail open.
      writeFileSync(
        join(dir, "packages/broken/tsconfig.json"),
        "{ invalid json !!!",
      );
      writeFileSync(
        join(dir, "packages/broken/src/index.ts"),
        'import { a } from "@config/limits";\nexport const v = a;\n',
      );

      const mkFile = (path: string): DiffFile => ({
        path,
        mode: "100644",
        patch: `@@ -1,2 +1,2 @@\n-// old\n+// new ${path}`,
      });
      const files = [
        mkFile("packages/app/src/use-config.ts"),
        mkFile("packages/app/src/use-subpath.ts"),
        mkFile("packages/app/src/use-barrel-alias.ts"),
        mkFile("packages/app/src/use-unknown-hash.ts"),
        mkFile("packages/broken/src/index.ts"),
      ];
      const priorPatchIds: Record<string, string> = {};
      for (const f of files) {
        priorPatchIds[f.path] = computeFileSkipFingerprint(f)!;
      }

      const evalResult = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: files,
        currentBaseSha: SHA_BASE_2,
        priorPatches: { baseSha: SHA_BASE_1, filePatchIds: priorPatchIds },
        mergeBaseDelta: {
          status: "ok",
          files: new Set([
            "packages/app/src/settings/limits.ts",
            "packages/app/src/db/client.ts",
            "packages/app/src/barrel/secret.ts",
            "unrelated/other.ts",
          ]),
        },
        openThreadPaths: { status: "ok", paths: new Set() },
        workdir: dir,
      });

      expect(evalResult.wouldSkipFiles).toEqual([]);
      expect(
        evalResult.guardReasons["packages/app/src/use-config.ts"],
      ).toContain("base_modified_dependency");
      expect(
        evalResult.guardReasons["packages/app/src/use-subpath.ts"],
      ).toContain("base_modified_dependency");
      expect(
        evalResult.guardReasons["packages/app/src/use-barrel-alias.ts"],
      ).toContain("base_modified_dependency");
      expect(
        evalResult.guardReasons["packages/app/src/use-unknown-hash.ts"],
      ).toContain("dependency_parse_failed");
      expect(evalResult.guardReasons["packages/broken/src/index.ts"]).toContain(
        "dependency_parse_failed",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("treats turn-capped (truncatedLegs) reviews as degraded so baseline does not advance and patches are not persisted", async () => {
    const repo = makeGitRepoWithRebase();
    try {
      const octokit = makeOctokitForRebase({
        base1: repo.base2,
        base2: repo.base2,
        head1: repo.head1,
        head2: repo.head2,
        mergeBaseSha: repo.base2,
        priorMarkerBody: `Prior\n\n<!-- loupe:summary:code sha=${repo.head1} -->`,
        filesAtHead2: [{ filename: "src/a.ts", patch: repo.patchAHead2 }],
        deltaHead1ToHead2: ["src/a.ts"],
        mergeBaseDeltaFiles: [],
      });
      const truncatedHarness: Harness = {
        name: "truncated-baseline-test",
        credentialKeys: [],
        available: () => Promise.resolve(true),
        review: async (ctx) => {
          ctx.trace?.({ type: "done", text: "", wrapUpHit: true });
          return JSON.stringify({
            summary: "ok",
            findings: [],
            concerns: [],
            checked: [],
          });
        },
      };
      const produced = await produceReview({
        octokit,
        ref: { owner: "o", repo: "r", pull_number: 1 },
        harness: truncatedHarness,
        workdir: repo.dir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        agentic: true,
        inlineDiffMaxChars: 0,
        verify: false,
        incremental: { patchIdSkip: "on" },
        logger: makeLogger(),
      });

      expect(produced.diagnostics.truncatedLegs?.length).toBeGreaterThan(0);
      expect(isDegraded(produced.diagnostics)).toBe(true);
      expect(produced.patchState).toBeUndefined();

      let postedSummaryBody = "";
      const baseOctokit = octokit as unknown as Record<string, unknown>;
      const publishOctokit = {
        ...baseOctokit,
        issues: {
          ...octokit.issues,
          createComment: vi.fn(async (params: { body: string }) => {
            postedSummaryBody = params.body;
            return { data: { id: 99 } };
          }),
          updateComment: vi.fn(async (params: { body: string }) => {
            postedSummaryBody = params.body;
            return { data: { id: 99 } };
          }),
        },
        pulls: {
          ...octokit.pulls,
          createReview: vi.fn(async () => ({ data: { id: 100 } })),
        },
      } as unknown as ReviewRequest["octokit"];

      await postReview(
        publishOctokit,
        { owner: "o", repo: "r", pull_number: 1 },
        produced.review,
        produced.inline,
        produced.dropped,
        makeLogger(),
        {
          reviewerName: "code",
          headSha: produced.headSha,
          priorSha: produced.priorSha,
          diagnostics: produced.diagnostics,
          patchState: produced.patchState,
          fileCount: produced.fileCount,
        },
      );

      expect(postedSummaryBody).toContain(
        `<!-- loupe:summary:code sha=${repo.head1} degraded=1 attemptedSha=${repo.head2} -->`,
      );
      expect(postedSummaryBody).not.toContain(
        `<!-- loupe:summary:code sha=${repo.head2} -->`,
      );
      expect(postedSummaryBody).not.toContain("<!-- loupe:patches:");
    } finally {
      rmSync(repo.dir, { recursive: true, force: true });
    }
  });

  it("tracks omitted files in pure headless runs (>180k diff cap) as uncovered and prevents baseline advancement", async () => {
    const repo = makeGitRepoWithRebase();
    try {
      const oversizedPatch = [
        "@@ -1,1 +1,2 @@",
        " export const small = 1;",
        `+export const big = "${"x".repeat(190_000)}";`,
      ].join("\n");
      const octokit = makeOctokitForRebase({
        base1: repo.base2,
        base2: repo.base2,
        head1: repo.head1,
        head2: repo.head2,
        mergeBaseSha: repo.base2,
        priorMarkerBody: `Prior\n\n<!-- loupe:summary:code sha=${repo.head1} -->`,
        filesAtHead2: [
          { filename: "src/a.ts", patch: repo.patchAHead2 },
          { filename: "src/huge.ts", patch: oversizedPatch },
        ],
        deltaHead1ToHead2: ["src/a.ts", "src/huge.ts"],
        mergeBaseDeltaFiles: [],
      });
      const headlessHarness: Harness = {
        name: "headless-cap-test",
        credentialKeys: [],
        available: () => Promise.resolve(true),
        review: async () =>
          JSON.stringify({
            summary: "ok",
            findings: [],
            concerns: [],
            checked: [],
          }),
      };
      const produced = await produceReview({
        octokit,
        ref: { owner: "o", repo: "r", pull_number: 1 },
        harness: headlessHarness,
        workdir: repo.dir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        agentic: false,
        verify: false,
        incremental: { patchIdSkip: "on" },
        logger: makeLogger(),
      });

      expect(produced.diagnostics.uncoveredFiles).toBe(1);
      expect(isDegraded(produced.diagnostics)).toBe(true);
      expect(produced.refreshPaths.has("src/a.ts")).toBe(true);
      expect(produced.refreshPaths.has("src/huge.ts")).toBe(false);
      expect(produced.patchState).toBeUndefined();

      let postedSummaryBody = "";
      const baseOctokit = octokit as unknown as Record<string, unknown>;
      const publishOctokit = {
        ...baseOctokit,
        issues: {
          ...octokit.issues,
          createComment: vi.fn(async (params: { body: string }) => {
            postedSummaryBody = params.body;
            return { data: { id: 99 } };
          }),
          updateComment: vi.fn(async (params: { body: string }) => {
            postedSummaryBody = params.body;
            return { data: { id: 99 } };
          }),
        },
        pulls: {
          ...octokit.pulls,
          createReview: vi.fn(async () => ({ data: { id: 100 } })),
        },
      } as unknown as ReviewRequest["octokit"];

      await postReview(
        publishOctokit,
        { owner: "o", repo: "r", pull_number: 1 },
        produced.review,
        produced.inline,
        produced.dropped,
        makeLogger(),
        {
          reviewerName: "code",
          headSha: produced.headSha,
          priorSha: produced.priorSha,
          diagnostics: produced.diagnostics,
          patchState: produced.patchState,
          fileCount: produced.fileCount,
        },
      );

      expect(postedSummaryBody).toContain(
        `<!-- loupe:summary:code sha=${repo.head1} degraded=1 attemptedSha=${repo.head2} -->`,
      );
      expect(postedSummaryBody).not.toContain(
        `<!-- loupe:summary:code sha=${repo.head2} -->`,
      );
    } finally {
      rmSync(repo.dir, { recursive: true, force: true });
    }
  });

  it("does not mark isolated multi-batch fallback calls with sharedCacheKey: true under shared-prefix", async () => {
    const dir = mkdtempSync(join(tmpdir(), "loupe-fb-cache-key-"));
    try {
      const git = (...args: string[]) =>
        execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
      git("init", "-b", "main");
      git("config", "user.email", "test@example.com");
      git("config", "user.name", "Test");
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "src/big1.ts"), "export const a = 1;\n");
      writeFileSync(join(dir, "src/big2.ts"), "export const b = 1;\n");
      git("add", ".");
      git("commit", "-m", "base");
      const baseSha = git("rev-parse", "HEAD");
      writeFileSync(
        join(dir, "src/big1.ts"),
        `export const a = "${"x".repeat(110_000)}";\n`,
      );
      writeFileSync(
        join(dir, "src/big2.ts"),
        `export const b = "${"y".repeat(110_000)}";\n`,
      );
      git("add", ".");
      git("commit", "-m", "head");
      const headSha = git("rev-parse", "HEAD");

      const patchBig1 = `@@ -1,1 +1,1 @@\n-export const a = 1;\n+export const a = "${"x".repeat(110_000)}";`;
      const patchBig2 = `@@ -1,1 +1,1 @@\n-export const b = 1;\n+export const b = "${"y".repeat(110_000)}";`;

      const fallbackCalls: Array<{
        readonly cacheKey: string | undefined;
        readonly sharedCacheKey: boolean | undefined;
      }> = [];
      let calls = 0;
      const harness: Harness = {
        name: "fake-fb-cache",
        credentialKeys: [],
        available: () => Promise.resolve(true),
        review: async (ctx) => {
          calls += 1;
          if (calls === 1) {
            throw new HarnessError("primary timed out", "timeout");
          }
          fallbackCalls.push({
            cacheKey: ctx.cacheKey,
            sharedCacheKey: ctx.sharedCacheKey,
          });
          return JSON.stringify({
            summary: "ok",
            findings: [],
            concerns: [],
          });
        },
      };

      await produceReview({
        octokit: makeOctokitForRebase({
          base1: baseSha,
          base2: baseSha,
          head1: baseSha,
          head2: headSha,
          mergeBaseSha: baseSha,
          priorMarkerBody: "",
          filesAtHead2: [
            { filename: "src/big1.ts", patch: patchBig1 },
            { filename: "src/big2.ts", patch: patchBig2 },
          ],
          deltaHead1ToHead2: ["src/big1.ts", "src/big2.ts"],
          mergeBaseDeltaFiles: [],
        }),
        ref: { owner: "o", repo: "r", pull_number: 1 },
        harness,
        workdir: dir,
        harnessEnv: {},
        conventionPaths: [],
        reviewerName: "code",
        agentic: true,
        sharding: false,
        promptLayout: "shared-prefix",
        promptCache: true,
        verify: false,
        logger: makeLogger(),
      });

      expect(fallbackCalls).toHaveLength(2);
      for (const c of fallbackCalls) {
        expect(c.cacheKey).toContain("/fb:");
        expect(c.sharedCacheKey).toBeFalsy();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("invalidates matching patches when base modifies jsconfig.json or an extended alias config", () => {
    const dir = mkdtempSync(join(tmpdir(), "loupe-alias-cfg-invalidation-"));
    try {
      // 1) Non-standard extended alias config (`config/alias-paths.json`) edited on base
      writeRepoFile(
        dir,
        "config/alias-paths.json",
        JSON.stringify({
          compilerOptions: {
            paths: {
              "@shared/*": ["../src/shared/*"],
            },
          },
        }),
      );
      writeRepoFile(
        dir,
        "tsconfig.json",
        JSON.stringify({
          extends: "./config/alias-paths.json",
        }),
      );
      writeRepoFile(
        dir,
        "src/shared/auth.ts",
        "export function verifyToken() { return true; }\n",
      );
      writeRepoFile(
        dir,
        "src/app.ts",
        'import { verifyToken } from "@shared/auth";\nexport const ok = verifyToken();\n',
      );

      const appFile: DiffFile = {
        path: "src/app.ts",
        patch:
          '@@ -1,2 +1,2 @@\n import { verifyToken } from "@shared/auth";\n-export const ok = false;\n+export const ok = verifyToken();',
      };
      const extendedEval = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: [appFile],
        priorPatches: {
          baseSha: SHA_BASE_1,
          filePatchIds: {
            "src/app.ts": computeFileSkipFingerprint(appFile)!,
          },
        },
        currentBaseSha: SHA_BASE_2,
        mergeBaseDelta: {
          status: "ok",
          files: new Set(["config/alias-paths.json"]),
        },
        openThreadPaths: { status: "ok", paths: new Set() },
        workdir: dir,
      });
      expect(extendedEval.wouldSkipFiles).toEqual([]);
      expect(extendedEval.guardReasons["src/app.ts"]).toContain(
        "base_modified_dependency",
      );

      // 2) `jsconfig.json` edited on base triggers manifest invalidation
      const jsEval = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: [appFile],
        priorPatches: {
          baseSha: SHA_BASE_1,
          filePatchIds: {
            "src/app.ts": computeFileSkipFingerprint(appFile)!,
          },
        },
        currentBaseSha: SHA_BASE_2,
        mergeBaseDelta: {
          status: "ok",
          files: new Set(["jsconfig.json"]),
        },
        openThreadPaths: { status: "ok", paths: new Set() },
        workdir: dir,
      });
      expect(jsEval.wouldSkipFiles).toEqual([]);
      expect(jsEval.guardReasons["src/app.ts"]).toContain(
        "base_modified_manifest",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not let an unresolved catch-all tsconfig paths wildcard hide package #imports or external packages", () => {
    const dir = mkdtempSync(join(tmpdir(), "loupe-catchall-paths-"));
    try {
      writeRepoFile(
        dir,
        "tsconfig.json",
        JSON.stringify({
          compilerOptions: {
            paths: {
              "*": ["./vendor/*"],
            },
          },
        }),
      );
      writeRepoFile(
        dir,
        "package.json",
        JSON.stringify({
          name: "catchall-app",
          imports: {
            "#db/*": "./src/database/*",
          },
        }),
      );
      writeRepoFile(
        dir,
        "src/database/client.ts",
        "export function query() { return 1; }\n",
      );
      writeRepoFile(
        dir,
        "src/service.ts",
        'import { query } from "#db/client";\nimport { parse } from "@acme/sdk";\nexport const run = () => parse(String(query()));\n',
      );

      const svcFile: DiffFile = {
        path: "src/service.ts",
        patch:
          '@@ -1,3 +1,3 @@\n import { query } from "#db/client";\n import { parse } from "@acme/sdk";\n-export const run = () => 0;\n+export const run = () => parse(String(query()));',
      };

      // Base modifies `#db/client` target -> must invalidate even with `"*": ["./vendor/*"]`.
      const hashEval = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: [svcFile],
        priorPatches: {
          baseSha: SHA_BASE_1,
          filePatchIds: {
            "src/service.ts": computeFileSkipFingerprint(svcFile)!,
          },
        },
        currentBaseSha: SHA_BASE_2,
        mergeBaseDelta: {
          status: "ok",
          files: new Set(["src/database/client.ts"]),
        },
        openThreadPaths: { status: "ok", paths: new Set() },
        workdir: dir,
      });
      expect(hashEval.wouldSkipFiles).toEqual([]);
      expect(hashEval.guardReasons["src/service.ts"]).toContain(
        "base_modified_dependency",
      );

      // Base modifies workspace package `@acme/sdk` -> must still be tracked in nonRelativeSpecifiers.
      writeRepoFile(
        dir,
        "packages/sdk/package.json",
        JSON.stringify({ name: "@acme/sdk" }),
      );
      writeRepoFile(
        dir,
        "packages/sdk/src/index.ts",
        "export function parse(v: string) { return v.length; }\n",
      );
      const pkgEval = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: [svcFile],
        priorPatches: {
          baseSha: SHA_BASE_1,
          filePatchIds: {
            "src/service.ts": computeFileSkipFingerprint(svcFile)!,
          },
        },
        currentBaseSha: SHA_BASE_2,
        mergeBaseDelta: {
          status: "ok",
          files: new Set(["packages/sdk/src/index.ts"]),
        },
        openThreadPaths: { status: "ok", paths: new Set() },
        workdir: dir,
      });
      expect(pkgEval.wouldSkipFiles).toEqual([]);
      expect(pkgEval.guardReasons["src/service.ts"]).toContain(
        "base_modified_dependency",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("invalidates unchanged patches when base deletes a tsconfig baseUrl dependency", () => {
    const dir = mkdtempSync(join(tmpdir(), "loupe-baseurl-deleted-"));
    try {
      writeRepoFile(
        dir,
        "tsconfig.json",
        JSON.stringify({
          compilerOptions: {
            baseUrl: "./src",
          },
        }),
      );
      // `src/limits.ts` does NOT exist on disk (deleted on base) while
      // `src/handler.ts` still imports `"limits"` via baseUrl.
      writeRepoFile(
        dir,
        "src/handler.ts",
        'import { check } from "limits";\nexport const run = () => check();\n',
      );

      const handlerFile: DiffFile = {
        path: "src/handler.ts",
        patch:
          '@@ -1,2 +1,2 @@\n import { check } from "limits";\n-export const run = () => 0;\n+export const run = () => check();',
      };

      const deletedEval = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: [handlerFile],
        priorPatches: {
          baseSha: SHA_BASE_1,
          filePatchIds: {
            "src/handler.ts": computeFileSkipFingerprint(handlerFile)!,
          },
        },
        currentBaseSha: SHA_BASE_2,
        mergeBaseDelta: {
          status: "ok",
          files: new Set(["src/limits.ts"]),
        },
        openThreadPaths: { status: "ok", paths: new Set() },
        workdir: dir,
      });
      expect(deletedEval.wouldSkipFiles).toEqual([]);
      expect(deletedEval.guardReasons["src/handler.ts"]).toContain(
        "base_modified_dependency",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("treats gleam.toml and manifest.toml as manifests and tracks Gleam imports, local path deps, and @external FFI", () => {
    const dir = mkdtempSync(join(tmpdir(), "loupe-gleam-patchid-"));
    try {
      writeRepoFile(
        dir,
        "gleam.toml",
        [
          'name = "app"',
          'version = "1.0.0"',
          "",
          "[dependencies]",
          'gleam_stdlib = ">= 0.44.0 and < 2.0.0"',
          'shared_lib = { path = "../shared_lib" }',
          "",
        ].join("\n"),
      );
      writeRepoFile(
        dir,
        "packages/app/gleam.toml",
        [
          'name = "app"',
          'version = "1.0.0"',
          "",
          "[dependencies]",
          'shared = { path = "../shared" }',
          "",
        ].join("\n"),
      );
      writeRepoFile(
        dir,
        "packages/shared/gleam.toml",
        'name = "shared"\nversion = "1.0.0"\n',
      );
      writeRepoFile(
        dir,
        "packages/shared/src/shared/auth.gleam",
        "pub fn check() { True }\n",
      );
      writeRepoFile(
        dir,
        "packages/app/src/app/util.gleam",
        "pub fn helper() { 1 }\n",
      );
      writeRepoFile(
        dir,
        "packages/app/src/app_ffi.erl",
        "-module(app_ffi).\n-export([now/0]).\nnow() -> 0.\n",
      );
      writeRepoFile(
        dir,
        "packages/app/src/app/js_ffi.mjs",
        "export function now() { return 0; }\n",
      );
      const gleamSource = [
        "// import fake/commented_mod",
        '// @external(erlang, "commented_ffi", "fn")',
        "import app/util as u",
        "import shared/auth.{",
        "  check,",
        "}",
        "",
        '@external(erlang, "app_ffi", "now")',
        '@external(javascript, "./js_ffi.mjs", "now")',
        "pub fn now() -> Int",
        "",
        "pub fn label() -> String {",
        '  "import fake/in_string\\n@external(erlang, \\"str_ffi\\", \\"x\\")"',
        "}",
        "",
      ].join("\n");
      writeRepoFile(dir, "packages/app/src/app/handler.gleam", gleamSource);

      const handlerFile: DiffFile = {
        path: "packages/app/src/app/handler.gleam",
        patch:
          "@@ -1,2 +1,2 @@\n import app/util as u\n-pub fn x() { 0 }\n+pub fn x() { 1 }",
      };
      const evalDelta = (deltaFiles: string[]) =>
        evaluatePatchIdSkip({
          mode: "on",
          candidateFiles: [handlerFile],
          priorPatches: {
            baseSha: SHA_BASE_1,
            filePatchIds: {
              "packages/app/src/app/handler.gleam":
                computeFileSkipFingerprint(handlerFile)!,
            },
          },
          currentBaseSha: SHA_BASE_2,
          mergeBaseDelta: { status: "ok", files: new Set(deltaFiles) },
          openThreadPaths: { status: "ok", paths: new Set() },
          workdir: dir,
        });

      // 1. Manifest changes (gleam.toml and manifest.toml) block skipping.
      expect(evalDelta(["gleam.toml"]).wouldSkipFiles).toEqual([]);
      expect(evalDelta(["manifest.toml"]).wouldSkipFiles).toEqual([]);

      // 2. Direct Gleam import, local path dep import, Erlang FFI, and JS FFI all block skipping.
      for (const dep of [
        "packages/app/src/app/util.gleam",
        "packages/shared/src/shared/auth.gleam",
        "packages/app/src/app_ffi.erl",
        "packages/app/src/app/js_ffi.mjs",
      ]) {
        const res = evalDelta([dep]);
        expect(res.wouldSkipFiles).toEqual([]);
        expect(
          res.guardReasons["packages/app/src/app/handler.gleam"],
        ).toContain("base_modified_dependency");
      }

      // 3. Commented-out or string-literal imports/externals do NOT falsely block skipping.
      const ignored = evalDelta([
        "packages/app/src/fake/commented_mod.gleam",
        "packages/app/src/commented_ffi.erl",
        "packages/app/src/fake/in_string.gleam",
        "packages/app/src/str_ffi.erl",
      ]);
      expect(ignored.wouldSkipFiles).toEqual([
        "packages/app/src/app/handler.gleam",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails open on unclosed Gleam multiline import blocks or malformed @external attributes", () => {
    const dir = mkdtempSync(join(tmpdir(), "loupe-gleam-failopen-"));
    try {
      writeRepoFile(dir, "gleam.toml", 'name = "app"\nversion = "1.0.0"\n');
      writeRepoFile(
        dir,
        "src/broken_import.gleam",
        "import app/util.{\n  helper,\n",
      );
      writeRepoFile(
        dir,
        "src/broken_ext.gleam",
        '@external(erlang, "app_ffi"\npub fn bad() -> Int\n',
      );
      const files: DiffFile[] = [
        {
          path: "src/broken_import.gleam",
          patch: "@@ -1,1 +1,2 @@\n+import app/util.{",
        },
        {
          path: "src/broken_ext.gleam",
          patch: '@@ -1,1 +1,2 @@\n+@external(erlang, "app_ffi"',
        },
      ];
      const res = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: files,
        priorPatches: {
          baseSha: SHA_BASE_1,
          filePatchIds: Object.fromEntries(
            files.map((f) => [f.path, computeFileSkipFingerprint(f)!]),
          ),
        },
        currentBaseSha: SHA_BASE_2,
        mergeBaseDelta: { status: "ok", files: new Set(["src/other.gleam"]) },
        openThreadPaths: { status: "ok", paths: new Set() },
        workdir: dir,
      });
      expect(res.wouldSkipFiles).toEqual([]);
      expect(res.guardReasons["src/broken_import.gleam"]).toContain(
        "dependency_parse_failed",
      );
      expect(res.guardReasons["src/broken_ext.gleam"]).toContain(
        "dependency_parse_failed",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("decodes valid Gleam \\u{HEX} Unicode escapes in @external paths and fails open on invalid escapes", () => {
    const dir = mkdtempSync(join(tmpdir(), "loupe-gleam-unicode-"));
    try {
      writeRepoFile(dir, "gleam.toml", 'name = "app"\nversion = "1.0.0"\n');
      writeRepoFile(
        dir,
        "src/ffi.mjs",
        "export function run() { return 1; }\n",
      );
      writeRepoFile(
        dir,
        "src/escaped.gleam",
        '@external(javascript, "./ffi\\u{2E}mjs", "run")\npub fn run() -> Int\n',
      );
      writeRepoFile(
        dir,
        "src/bad_surrogate.gleam",
        '@external(javascript, "./ffi\\u{D800}mjs", "run")\npub fn run() -> Int\n',
      );
      writeRepoFile(
        dir,
        "src/bad_range.gleam",
        '@external(javascript, "./ffi\\u{110000}mjs", "run")\npub fn run() -> Int\n',
      );
      writeRepoFile(
        dir,
        "src/bad_empty.gleam",
        '@external(javascript, "./ffi\\u{}mjs", "run")\npub fn run() -> Int\n',
      );
      writeRepoFile(
        dir,
        "src/bad_unknown.gleam",
        '@external(javascript, "./ffi\\zmjs", "run")\npub fn run() -> Int\n',
      );

      const escapedFile: DiffFile = {
        path: "src/escaped.gleam",
        patch:
          '@@ -1,1 +1,2 @@\n+@external(javascript, "./ffi\\u{2E}mjs", "run")',
      };
      const evalEscaped = (deltaFiles: string[]) =>
        evaluatePatchIdSkip({
          mode: "on",
          candidateFiles: [escapedFile],
          priorPatches: {
            baseSha: SHA_BASE_1,
            filePatchIds: {
              "src/escaped.gleam": computeFileSkipFingerprint(escapedFile)!,
            },
          },
          currentBaseSha: SHA_BASE_2,
          mergeBaseDelta: { status: "ok", files: new Set(deltaFiles) },
          openThreadPaths: { status: "ok", paths: new Set() },
          workdir: dir,
        });

      // Valid \u{2E} decodes to "." -> resolves src/ffi.mjs and blocks skipping when it changes.
      const hit = evalEscaped(["src/ffi.mjs"]);
      expect(hit.wouldSkipFiles).toEqual([]);
      expect(hit.guardReasons["src/escaped.gleam"]).toContain(
        "base_modified_dependency",
      );

      // Unrelated file change still skips cleanly.
      const miss = evalEscaped(["src/unrelated.gleam"]);
      expect(miss.wouldSkipFiles).toEqual(["src/escaped.gleam"]);

      // Malformed / invalid escapes fail open (dependency_parse_failed).
      const badFiles: DiffFile[] = [
        { path: "src/bad_surrogate.gleam", patch: "@@ -1,1 +1,2 @@\n+x" },
        { path: "src/bad_range.gleam", patch: "@@ -1,1 +1,2 @@\n+x" },
        { path: "src/bad_empty.gleam", patch: "@@ -1,1 +1,2 @@\n+x" },
        { path: "src/bad_unknown.gleam", patch: "@@ -1,1 +1,2 @@\n+x" },
      ];
      const badRes = evaluatePatchIdSkip({
        mode: "on",
        candidateFiles: badFiles,
        priorPatches: {
          baseSha: SHA_BASE_1,
          filePatchIds: Object.fromEntries(
            badFiles.map((f) => [f.path, computeFileSkipFingerprint(f)!]),
          ),
        },
        currentBaseSha: SHA_BASE_2,
        mergeBaseDelta: {
          status: "ok",
          files: new Set(["src/unrelated.gleam"]),
        },
        openThreadPaths: { status: "ok", paths: new Set() },
        workdir: dir,
      });
      expect(badRes.wouldSkipFiles).toEqual([]);
      for (const f of badFiles) {
        expect(badRes.guardReasons[f.path]).toContain(
          "dependency_parse_failed",
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

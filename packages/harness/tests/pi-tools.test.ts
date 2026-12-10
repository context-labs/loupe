import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { afterEach, describe, expect, it } from "vitest";

import {
  MAX_READ_FILES_BATCH,
  MAX_READ_FILES_BATCH_BYTES,
  createPiTools,
  type CreatePiToolsOptions,
  type PiToolMetrics,
} from "../src/pi-tools";

const tempDirs: string[] = [];

function makeTempDir(prefix = "loupe-pi-tools-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

type ExecTool = {
  name: string;
  execute: (
    id: string,
    params: unknown,
    signal?: AbortSignal,
  ) => Promise<AgentToolResult<unknown>>;
};

function toolsFor(
  workdir: string,
  overrides: Partial<CreatePiToolsOptions> = {},
): Map<string, ExecTool> {
  const tools = createPiTools({
    workdir,
    agentic: true,
    readOnly: false,
    secrets: [],
    rgBinary: null,
    ...overrides,
  }) as unknown as ExecTool[];
  return new Map(tools.map((t) => [t.name, t]));
}

function getTool(tools: Map<string, ExecTool>, name: string): ExecTool {
  const tool = tools.get(name);
  if (!tool) throw new Error(`missing tool ${name}`);
  return tool;
}

function textOf(result: AgentToolResult<unknown>): string {
  return result.content
    .map((b) => (b.type === "text" ? b.text : ""))
    .join("\n");
}

const UNCHANGED_MARKER = "[unchanged; already read earlier in this session.";

describe("read_files batch tool", () => {
  it("is registered right after read_file with parallel execution", () => {
    const workdir = makeTempDir();
    const readOnly = createPiTools({
      workdir,
      agentic: true,
      readOnly: true,
    });
    expect(readOnly.map((t) => t.name).slice(0, 2)).toEqual([
      "read_file",
      "read_files",
    ]);
    const batch = readOnly.find((t) => t.name === "read_files") as unknown as {
      executionMode?: string;
    };
    expect(batch.executionMode).toBe("parallel");
  });

  it("reads multiple slices with the same jailing, binary, and redaction rules as read_file", async () => {
    const workdir = makeTempDir();
    const secret = "sk-live-batch-secret-123456789";
    writeFileSync(join(workdir, "a.ts"), "alpha 1\nalpha 2\nalpha 3\n");
    writeFileSync(
      join(workdir, "b.ts"),
      `export const key = "${secret}";\nexport const b = 2;\n`,
    );
    writeFileSync(join(workdir, "bin.dat"), Buffer.from([0, 1, 2, 0, 3]));
    const tools = toolsFor(workdir, { secrets: [secret] });
    const res = await getTool(tools, "read_files").execute("c1", {
      files: [
        { path: "a.ts", startLine: 2, endLine: 3 },
        { path: "b.ts" },
        { path: "../escape.ts" },
        { path: "bin.dat" },
        { path: "missing.ts" },
      ],
    });
    const text = textOf(res);
    expect(res.isError).toBeUndefined();
    expect(text).toContain("File: a.ts (lines 2-3 of 4)");
    expect(text).toContain("2: alpha 2");
    expect(text).not.toContain("1: alpha 1");
    expect(text).toContain("File: b.ts (lines 1-3 of 3)");
    expect(text).toContain("[REDACTED]");
    expect(text).not.toContain(secret);
    expect(text).toMatch(/Error reading \.\.\/escape\.ts: .*escapes/i);
    expect(text).toContain(
      "Error reading bin.dat: Refusing to read binary file",
    );
    expect(text).toContain("Error reading missing.ts: File not found");

    // Single read_file returns the identical per-file body format.
    const fresh = toolsFor(workdir, { secrets: [secret] });
    const single = await getTool(fresh, "read_file").execute("c2", {
      path: "a.ts",
      startLine: 2,
      endLine: 3,
    });
    expect(text).toContain(textOf(single));
  });

  it("rejects empty and oversized batches", async () => {
    const workdir = makeTempDir();
    writeFileSync(join(workdir, "a.ts"), "x\n");
    const tools = toolsFor(workdir);
    const empty = await getTool(tools, "read_files").execute("c1", {
      files: [],
    });
    expect(empty.isError).toBe(true);
    expect(textOf(empty)).toContain("at least one");

    const tooMany = await getTool(tools, "read_files").execute("c2", {
      files: Array.from({ length: MAX_READ_FILES_BATCH + 1 }, () => ({
        path: "a.ts",
      })),
    });
    expect(tooMany.isError).toBe(true);
    expect(textOf(tooMany)).toContain(`at most ${MAX_READ_FILES_BATCH} files`);
  });

  it("flags the batch as an error only when every entry fails", async () => {
    const workdir = makeTempDir();
    const tools = toolsFor(workdir);
    const res = await getTool(tools, "read_files").execute("c1", {
      files: [{ path: "nope1.ts" }, { path: "nope2.ts" }],
    });
    expect(res.isError).toBe(true);
  });

  it("caps total batch output and lists the files that were not read", async () => {
    const workdir = makeTempDir();
    // Each file renders ~40 KiB (under the 48 KiB per-file cap); 3 files exceed 96 KiB.
    const line = "y".repeat(97);
    const body = Array.from({ length: 400 }, () => line).join("\n");
    for (const name of ["f1.ts", "f2.ts", "f3.ts", "f4.ts"]) {
      writeFileSync(join(workdir, name), body);
    }
    const tools = toolsFor(workdir);
    const res = await getTool(tools, "read_files").execute("c1", {
      files: [
        { path: "f1.ts" },
        { path: "f2.ts" },
        { path: "f3.ts" },
        { path: "f4.ts" },
      ],
    });
    const text = textOf(res);
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(
      MAX_READ_FILES_BATCH_BYTES,
    );
    expect(text).toContain("File: f1.ts");
    expect(text).toContain("File: f2.ts");
    expect(text).not.toContain("File: f3.ts");
    expect(text).toContain(
      `batch truncated at ${MAX_READ_FILES_BATCH_BYTES} byte cap; 2 file(s) not read: f3.ts, f4.ts`,
    );

    // Truncated files must not be cached as already read; a follow-up read
    // returns full content rather than an unchanged pointer.
    const followUp = textOf(
      await getTool(tools, "read_file").execute("c2", { path: "f3.ts" }),
    );
    expect(followUp).toContain("File: f3.ts");
    expect(followUp).toContain(`1: ${line}`);
    expect(followUp).not.toContain(UNCHANGED_MARKER);
  });

  it("enforces MAX_READ_FILES_BATCH_BYTES even with very long remaining paths", async () => {
    const workdir = makeTempDir();
    const line = "z".repeat(118);
    const body = Array.from({ length: 400 }, () => line).join("\n");
    writeFileSync(join(workdir, "f1.ts"), body);
    writeFileSync(join(workdir, "f2.ts"), body);
    const longPath = `${"deep/".repeat(40)}target.ts`;
    const tools = toolsFor(workdir);
    const res = await getTool(tools, "read_files").execute("c1", {
      files: [
        { path: "f1.ts" },
        { path: "f2.ts" },
        { path: longPath },
        { path: `${longPath}.2` },
      ],
    });
    const text = textOf(res);
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(
      MAX_READ_FILES_BATCH_BYTES,
    );
    expect(text).toContain("batch truncated");
  });
});

describe("per-session identical-read dedup", () => {
  it("returns a pointer for an identical unchanged read and full content for uncovered ranges", async () => {
    const workdir = makeTempDir();
    writeFileSync(join(workdir, "a.ts"), "one\ntwo\nthree\n");
    const tools = toolsFor(workdir);
    const readFile = getTool(tools, "read_file");

    const first = textOf(
      await readFile.execute("c1", { path: "a.ts", startLine: 1, endLine: 2 }),
    );
    expect(first).toContain("1: one");

    const second = textOf(
      await readFile.execute("c2", { path: "a.ts", startLine: 1, endLine: 2 }),
    );
    expect(second).toBe(
      `File: a.ts (lines 1-2 of 4) ${UNCHANGED_MARKER} Reuse the earlier content instead of re-reading.]`,
    );

    const other = textOf(
      await readFile.execute("c3", { path: "a.ts", startLine: 2 }),
    );
    expect(other).toContain("2: two");
    expect(other).toContain("3: three");
    expect(other).not.toContain(UNCHANGED_MARKER);
  });

  it("shares the cache between read_file and read_files", async () => {
    const workdir = makeTempDir();
    writeFileSync(join(workdir, "a.ts"), "one\ntwo\n");
    writeFileSync(join(workdir, "b.ts"), "bee\n");
    const tools = toolsFor(workdir);
    await getTool(tools, "read_file").execute("c1", { path: "a.ts" });
    const batch = textOf(
      await getTool(tools, "read_files").execute("c2", {
        files: [{ path: "a.ts" }, { path: "b.ts" }],
      }),
    );
    expect(batch).toContain(`File: a.ts (lines 1-3 of 3) ${UNCHANGED_MARKER}`);
    expect(batch).toContain("1: bee");

    const again = textOf(
      await getTool(tools, "read_file").execute("c3", { path: "b.ts" }),
    );
    expect(again).toContain(UNCHANGED_MARKER);
  });

  it("re-sends content when the file changes on disk", async () => {
    const workdir = makeTempDir();
    const file = join(workdir, "a.ts");
    writeFileSync(file, "one\ntwo\n");
    const tools = toolsFor(workdir);
    const readFile = getTool(tools, "read_file");
    await readFile.execute("c1", { path: "a.ts" });

    // Same size AND same pinned mtime (coarse filesystem clock).
    const st = statSync(file);
    writeFileSync(file, "ONE\ntwo\n");
    utimesSync(file, st.atime, st.mtime);
    const after = textOf(await readFile.execute("c2", { path: "a.ts" }));
    expect(after).toContain("1: ONE");
    expect(after).not.toContain(UNCHANGED_MARKER);
  });

  it("invalidates cached reads after write_file and edit_file", async () => {
    const workdir = makeTempDir();
    const file = join(workdir, "a.ts");
    writeFileSync(file, "one\ntwo\n");
    const tools = toolsFor(workdir);
    const readFile = getTool(tools, "read_file");
    await readFile.execute("c1", { path: "a.ts" });

    // Pin mtime so only explicit invalidation (not stat drift) can force a re-read.
    const pinned = statSync(file).mtime;
    await getTool(tools, "edit_file").execute("c2", {
      path: "a.ts",
      oldText: "one",
      newText: "uno",
    });
    utimesSync(file, pinned, pinned);
    const afterEdit = textOf(await readFile.execute("c3", { path: "a.ts" }));
    expect(afterEdit).toContain("1: uno");
    expect(afterEdit).not.toContain(UNCHANGED_MARKER);

    await getTool(tools, "write_file").execute("c4", {
      path: "a.ts",
      content: "dos\ntwo\n",
    });
    utimesSync(file, pinned, pinned);
    const afterWrite = textOf(await readFile.execute("c5", { path: "a.ts" }));
    expect(afterWrite).toContain("1: dos");
    expect(afterWrite).not.toContain(UNCHANGED_MARKER);
  });

  it("clears the cache when readCacheEpoch changes", async () => {
    const workdir = makeTempDir();
    writeFileSync(join(workdir, "a.ts"), "one\n");
    let epoch = 0;
    const tools = toolsFor(workdir, { readCacheEpoch: () => epoch });
    const readFile = getTool(tools, "read_file");
    await readFile.execute("c1", { path: "a.ts" });
    expect(textOf(await readFile.execute("c2", { path: "a.ts" }))).toContain(
      UNCHANGED_MARKER,
    );

    epoch += 1;
    const refreshed = textOf(await readFile.execute("c3", { path: "a.ts" }));
    expect(refreshed).toContain("1: one");
    expect(refreshed).not.toContain(UNCHANGED_MARKER);
    expect(textOf(await readFile.execute("c4", { path: "a.ts" }))).toContain(
      UNCHANGED_MARKER,
    );
  });

  it("keeps caches isolated per createPiTools session", async () => {
    const workdir = makeTempDir();
    writeFileSync(join(workdir, "a.ts"), "one\n");
    await getTool(toolsFor(workdir), "read_file").execute("c1", {
      path: "a.ts",
    });
    const other = textOf(
      await getTool(toolsFor(workdir), "read_file").execute("c2", {
        path: "a.ts",
      }),
    );
    expect(other).toContain("1: one");
  });

  it("dedups strict sub-ranges, merges adjacent ranges, and serves partial overlaps", async () => {
    const workdir = makeTempDir();
    const lines = Array.from({ length: 120 }, (_, i) => `line-${i + 1}`);
    writeFileSync(join(workdir, "big.ts"), `${lines.join("\n")}\n`);
    const metrics: PiToolMetrics = {
      readFileCalls: 0,
      readFilesCalls: 0,
      readFilesSlices: 0,
      readDedupHits: 0,
      repoPrefixFallbacks: 0,
    };
    const readFile = getTool(toolsFor(workdir, { metrics }), "read_file");

    const first = textOf(
      await readFile.execute("r1", {
        path: "big.ts",
        startLine: 1,
        endLine: 40,
      }),
    );
    expect(first).toContain("1: line-1");
    expect(first).toContain("40: line-40");

    // Strict sub-range inside 1-40 is deduped with coverage range.
    const sub = textOf(
      await readFile.execute("r2", {
        path: "big.ts",
        startLine: 10,
        endLine: 25,
      }),
    );
    expect(sub).toContain(
      "[unchanged; already read earlier in this session (covered by lines 1-40).",
    );
    expect(sub).not.toContain("10: line-10");
    expect(metrics.readDedupHits).toBe(1);

    // Adjacent slice 41-80 is served fresh and merges with 1-40 into 1-80.
    const adj = textOf(
      await readFile.execute("r3", {
        path: "big.ts",
        startLine: 41,
        endLine: 80,
      }),
    );
    expect(adj).toContain("41: line-41");
    expect(adj).not.toContain(UNCHANGED_MARKER);

    // Cross-boundary sub-range 30-55 is now covered by merged 1-80.
    const bridged = textOf(
      await readFile.execute("r4", {
        path: "big.ts",
        startLine: 30,
        endLine: 55,
      }),
    );
    expect(bridged).toContain(
      "[unchanged; already read earlier in this session (covered by lines 1-80).",
    );
    expect(metrics.readDedupHits).toBe(2);

    // Partial overlap extending beyond 80 is served fresh and extends merged range to 1-100.
    const overlap = textOf(
      await readFile.execute("r5", {
        path: "big.ts",
        startLine: 70,
        endLine: 100,
      }),
    );
    expect(overlap).toContain("100: line-100");
    expect(overlap).not.toContain(UNCHANGED_MARKER);

    const coveredAfterExpand = textOf(
      await readFile.execute("r6", {
        path: "big.ts",
        startLine: 5,
        endLine: 95,
      }),
    );
    expect(coveredAfterExpand).toContain("(covered by lines 1-100)");
    expect(metrics.readDedupHits).toBe(3);
    expect(metrics.readFileCalls).toBe(6);
  });

  it("keeps byte-clipped single-line reads isolated from merged ranges", async () => {
    const workdir = makeTempDir();
    const hugeLine = "x".repeat(60 * 1024);
    writeFileSync(join(workdir, "wide.ts"), `line1\n${hugeLine}\nline3\n`);
    const readFile = getTool(toolsFor(workdir), "read_file");

    const clipped = textOf(
      await readFile.execute("w1", {
        path: "wide.ts",
        startLine: 2,
        endLine: 2,
      }),
    );
    expect(clipped).toContain("exceeded");

    // Exact repeat of clipped line still dedups and preserves the byte-cap truncation notice.
    const clippedAgain = textOf(
      await readFile.execute("w2", {
        path: "wide.ts",
        startLine: 2,
        endLine: 2,
      }),
    );
    expect(clippedAgain).toContain(UNCHANGED_MARKER);
    expect(clippedAgain).toContain("exceeded");

    // Reading line 1 and line 3 does not merge across clipped line 2.
    await readFile.execute("w3", {
      path: "wide.ts",
      startLine: 1,
      endLine: 1,
    });
    await readFile.execute("w4", {
      path: "wide.ts",
      startLine: 3,
      endLine: 3,
    });
    const span = textOf(
      await readFile.execute("w5", {
        path: "wide.ts",
        startLine: 1,
        endLine: 3,
      }),
    );
    // Line 1 fits, line 2 exceeds remaining bytes so slice stops at line 1 and is covered by 1-1.
    expect(span).toContain("lines 1-1 of 4");
    expect(span).toContain(UNCHANGED_MARKER);
    expect(span).toContain("3 line(s) remaining");
  });

  it("preserves truncation notice on dedup hits when the requested slice exceeds MAX_READ_LINES", async () => {
    const workdir = makeTempDir();
    const lines = Array.from({ length: 500 }, (_, i) => `l-${i + 1}`);
    writeFileSync(join(workdir, "long.ts"), lines.join("\n"));
    const readFile = getTool(toolsFor(workdir), "read_file");

    await readFile.execute("l1", {
      path: "long.ts",
      startLine: 1,
      endLine: 400,
    });
    await readFile.execute("l2", {
      path: "long.ts",
      startLine: 401,
      endLine: 500,
    });

    const cappedDedup = textOf(
      await readFile.execute("l3", {
        path: "long.ts",
        startLine: 10,
        endLine: 500,
      }),
    );
    expect(cappedDedup).toContain("File: long.ts (lines 10-409 of 500)");
    expect(cappedDedup).toContain("(covered by lines 1-500)");
    expect(cappedDedup).toContain("truncated; 91 line(s) remaining");
  });

  it("dedups duplicate sub-ranges within the same read_files batch and tracks metrics accurately", async () => {
    const workdir = makeTempDir();
    writeFileSync(
      join(workdir, "dup.ts"),
      Array.from({ length: 30 }, (_, i) => `row-${i + 1}`).join("\n") + "\n",
    );
    const metrics: PiToolMetrics = {
      readFileCalls: 0,
      readFilesCalls: 0,
      readFilesSlices: 0,
      readDedupHits: 0,
      repoPrefixFallbacks: 0,
    };
    const readFiles = getTool(toolsFor(workdir, { metrics }), "read_files");
    const out = textOf(
      await readFiles.execute("b1", {
        files: [
          { path: "dup.ts", startLine: 1, endLine: 20 },
          { path: "dup.ts", startLine: 5, endLine: 10 },
        ],
      }),
    );
    expect(out).toContain("1: row-1");
    expect(out).toContain("(covered by lines 1-20)");
    expect(metrics.readFilesCalls).toBe(1);
    expect(metrics.readFilesSlices).toBe(2);
    expect(metrics.readDedupHits).toBe(1);
  });
});

describe("subdirectory workdir repo-relative prefix fallback", () => {
  function initRepoWithSubdir(): {
    repo: string;
    subdir: string;
    outside: string;
  } {
    const parent = makeTempDir("loupe-subdir-prefix-");
    const repo = join(parent, "repo");
    const subdir = join(repo, "packages", "svc");
    const sibling = join(repo, "packages", "other");
    const outside = join(parent, "outside");
    mkdirSync(join(subdir, "src"), { recursive: true });
    mkdirSync(sibling, { recursive: true });
    mkdirSync(outside, { recursive: true });

    expect(spawnSync("git", ["init"], { cwd: repo }).status).toBe(0);
    writeFileSync(join(subdir, "src", "app.ts"), "export const answer = 42;\n");
    writeFileSync(join(sibling, "secret.ts"), "TOP_SECRET_SIBLING\n");
    writeFileSync(join(outside, "escape.txt"), "OUTSIDE_SECRET\n");
    return { repo, subdir, outside };
  }

  it("resolves repo-prefixed read_file, read_files, grep_files, and find_files paths inside the workdir jail", async () => {
    const { subdir } = initRepoWithSubdir();
    const metrics: PiToolMetrics = {
      readFileCalls: 0,
      readFilesCalls: 0,
      readFilesSlices: 0,
      readDedupHits: 0,
      repoPrefixFallbacks: 0,
    };
    const tools = toolsFor(subdir, { metrics });

    // read_file with repo-relative prefix resolves to canonical workdir path.
    const r1 = await getTool(tools, "read_file").execute("p1", {
      path: "packages/svc/src/app.ts",
    });
    expect(r1.isError).not.toBe(true);
    expect(textOf(r1)).toContain("File: src/app.ts (lines 1-2 of 2)");
    expect(textOf(r1)).toContain("1: export const answer = 42;");

    // Reading the same file with workdir-relative path hits dedup cache.
    const r2 = await getTool(tools, "read_file").execute("p2", {
      path: "src/app.ts",
    });
    expect(textOf(r2)).toContain(UNCHANGED_MARKER);
    expect(metrics.readDedupHits).toBe(1);

    // read_files with ./ prefixed repo path also works and hits dedup.
    const rf = await getTool(tools, "read_files").execute("p3", {
      files: [{ path: "./packages/svc/src/app.ts" }],
    });
    expect(rf.isError).not.toBe(true);
    expect(textOf(rf)).toContain(UNCHANGED_MARKER);

    // grep_files with exact subdir prefix or nested path works.
    const g1 = await getTool(tools, "grep_files").execute("p4", {
      pattern: "answer",
      path: "packages/svc",
    });
    expect(g1.isError).not.toBe(true);
    expect(textOf(g1)).toContain("src/app.ts:1:export const answer = 42;");

    // find_files with repo-relative subdir path works.
    const f1 = await getTool(tools, "find_files").execute("p5", {
      path: "packages/svc/src",
    });
    expect(f1.isError).not.toBe(true);
    expect(textOf(f1)).toContain("src/app.ts");
    expect(metrics.repoPrefixFallbacks).toBe(4);
  });

  it("prefers real nested directories matching the prefix and rejects sibling, traversal, and symlink escapes", async () => {
    const { subdir, outside } = initRepoWithSubdir();
    mkdirSync(join(subdir, "packages", "svc", "src"), { recursive: true });
    writeFileSync(
      join(subdir, "packages", "svc", "src", "app.ts"),
      "export const nested = true;\n",
    );
    symlinkSync(join(outside, "escape.txt"), join(subdir, "evil-link"));

    const tools = toolsFor(subdir);
    const readFile = getTool(tools, "read_file");

    // Existing nested file wins over prefix stripping.
    const nested = await readFile.execute("n1", {
      path: "packages/svc/src/app.ts",
    });
    expect(nested.isError).not.toBe(true);
    expect(textOf(nested)).toContain("nested = true");
    expect(textOf(nested)).toContain("File: packages/svc/src/app.ts");

    // Sibling repo directory is never readable.
    const siblingRes = await readFile.execute("n2", {
      path: "packages/other/secret.ts",
    });
    expect(siblingRes.isError).toBe(true);
    expect(textOf(siblingRes)).toContain("File not found");
    expect(textOf(siblingRes)).not.toContain("TOP_SECRET_SIBLING");

    // Parent traversal is blocked.
    const escapeRes = await readFile.execute("n3", {
      path: "packages/svc/../../other/secret.ts",
    });
    expect(escapeRes.isError).toBe(true);
    expect(textOf(escapeRes)).toMatch(/escapes workdir|File not found/i);
    expect(textOf(escapeRes)).not.toContain("TOP_SECRET_SIBLING");

    // Symlink escape through repo prefix is still blocked by resolveJailedPath.
    const symlinkRes = await readFile.execute("n4", {
      path: "packages/svc/evil-link",
    });
    expect(symlinkRes.isError).toBe(true);
    expect(textOf(symlinkRes)).toMatch(/escapes workdir via symlink/i);
    expect(textOf(symlinkRes)).not.toContain("OUTSIDE_SECRET");

    // edit_file stays strictly literal and does not strip repo prefix.
    const editRes = await getTool(tools, "edit_file").execute("n5", {
      path: "packages/svc/missing.ts",
      oldText: "a",
      newText: "b",
    });
    expect(editRes.isError).toBe(true);
    expect(textOf(editRes)).toContain("File not found");
  });

  it("handles ..-prefixed dir names, ignores fake .git files, and stops climbing at broken .git symlinks", async () => {
    const parent = makeTempDir("loupe-subdir-markers-");
    const repo = join(parent, "repo");
    const dotted = join(repo, "..fixtures");
    const intermediate = join(repo, "sub");
    const nested = join(intermediate, "pkg");
    const brokenParent = join(repo, "broken-parent");
    const brokenChild = join(brokenParent, "child");
    mkdirSync(dotted, { recursive: true });
    mkdirSync(nested, { recursive: true });
    mkdirSync(brokenChild, { recursive: true });

    expect(spawnSync("git", ["init"], { cwd: repo }).status).toBe(0);
    writeFileSync(join(dotted, "ok.ts"), "export const dotted = 1;\n");
    writeFileSync(join(intermediate, ".git"), "not a gitdir pointer\n");
    writeFileSync(join(nested, "ok.ts"), "export const nested = 2;\n");
    symlinkSync(join(parent, "nonexistent-git"), join(brokenParent, ".git"));
    writeFileSync(join(brokenChild, "ok.ts"), "export const child = 3;\n");

    // Directory named ..fixtures still resolves its repo-relative prefix.
    const dottedRead = await getTool(toolsFor(dotted), "read_file").execute(
      "m1",
      { path: "..fixtures/ok.ts" },
    );
    expect(dottedRead.isError).not.toBe(true);
    expect(textOf(dottedRead)).toContain("dotted = 1");

    // Fake .git file in intermediate dir is ignored so real repo root wins.
    const nestedRead = await getTool(toolsFor(nested), "read_file").execute(
      "m2",
      { path: "sub/pkg/ok.ts" },
    );
    expect(nestedRead.isError).not.toBe(true);
    expect(textOf(nestedRead)).toContain("nested = 2");

    // Broken .git symlink stops the ancestor walk so outer repo prefix is not used.
    const brokenRead = await getTool(
      toolsFor(brokenChild),
      "read_file",
    ).execute("m3", { path: "broken-parent/child/ok.ts" });
    expect(brokenRead.isError).toBe(true);
    expect(textOf(brokenRead)).toContain("File not found");
  });
});

describe("git_inspect show revision-count flags", () => {
  it("allows -n, --max-count, and numeric shorthands on git show while rejecting non-integer and -n=1 forms", async () => {
    const repo = makeTempDir("loupe-git-show-n-");
    expect(spawnSync("git", ["init"], { cwd: repo }).status).toBe(0);
    spawnSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repo,
    });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: repo });
    writeFileSync(join(repo, "hello.txt"), "hello world\n");
    spawnSync("git", ["add", "."], { cwd: repo });
    expect(
      spawnSync("git", ["commit", "-m", "initial commit"], { cwd: repo })
        .status,
    ).toBe(0);

    const gitInspect = getTool(toolsFor(repo), "git_inspect");

    for (const args of [
      ["-p", "-n", "1", "HEAD"],
      ["--stat", "--max-count=1", "HEAD"],
      ["--oneline", "-n1", "HEAD"],
      ["--oneline", "-1", "HEAD"],
    ]) {
      const res = await gitInspect.execute("show-ok", {
        subcommand: "show",
        args,
      });
      expect(res.isError).not.toBe(true);
      expect(textOf(res)).toContain("initial commit");
    }

    const bad = await gitInspect.execute("show-bad", {
      subcommand: "show",
      args: ["-n", "abc", "HEAD"],
    });
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toMatch(/Invalid value/i);

    const badShortEq = await gitInspect.execute("show-bad-eq", {
      subcommand: "show",
      args: ["-n=1", "HEAD"],
    });
    expect(badShortEq.isError).toBe(true);
    expect(textOf(badShortEq)).toMatch(/Disallowed git flag/i);

    // Shallow / missing-history errors append actionable guidance (mentioning
    // pr.diff only when allowedReadPaths includes a .diff file).
    const badRev = await gitInspect.execute("log-bad-rev", {
      subcommand: "log",
      args: ["HEAD~1..HEAD"],
    });
    expect(badRev.isError).toBe(true);
    expect(textOf(badRev)).toMatch(/bad revision|ambiguous argument/i);
    expect(textOf(badRev)).toContain("shallow or partial clone");
    expect(textOf(badRev)).not.toContain("pr.diff");

    const missingSha = await gitInspect.execute("show-missing-sha", {
      subcommand: "show",
      args: ["0000000000000000000000000000000000000000"],
    });
    expect(missingSha.isError).toBe(true);
    expect(textOf(missingSha)).toMatch(/bad object/i);
    expect(textOf(missingSha)).toContain("shallow or partial clone");

    const gitInspectWithDiff = getTool(
      toolsFor(repo, {
        readOnly: true,
        allowedReadPaths: ["/tmp/loupe-diff-test/pr.diff"],
      }),
      "git_inspect",
    );
    const badRevWithDiff = await gitInspectWithDiff.execute("log-with-diff", {
      subcommand: "log",
      args: ["HEAD~1..HEAD"],
    });
    expect(badRevWithDiff.isError).toBe(true);
    expect(textOf(badRevWithDiff)).toContain("shallow or partial clone");
    expect(textOf(badRevWithDiff)).toContain("pr.diff");

    // Ordinary missing-file path and typo ref errors must NOT falsely trigger
    // the shallow-clone hint (even though git's footer includes `[<revision>...]`).
    const missingFile = await gitInspect.execute("blame-missing-file", {
      subcommand: "blame",
      paths: ["does-not-exist.ts"],
    });
    expect(missingFile.isError).toBe(true);
    expect(textOf(missingFile)).not.toContain("shallow or partial clone");

    const typoArg = await gitInspect.execute("diff-typo-arg", {
      subcommand: "diff",
      args: ["does-not-exist.ts"],
    });
    expect(typoArg.isError).toBe(true);
    expect(textOf(typoArg)).not.toContain("shallow or partial clone");
  });
});

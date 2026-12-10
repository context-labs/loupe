import {
  mkdtempSync,
  rmSync,
  statSync,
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
  it("returns a pointer for an identical unchanged read and full content for new ranges", async () => {
    const workdir = makeTempDir();
    writeFileSync(join(workdir, "a.ts"), "one\ntwo\nthree\n");
    const tools = toolsFor(workdir);
    const readFile = getTool(tools, "read_file");

    const first = textOf(await readFile.execute("c1", { path: "a.ts" }));
    expect(first).toContain("1: one");

    const second = textOf(await readFile.execute("c2", { path: "a.ts" }));
    expect(second).toBe(
      `File: a.ts (lines 1-4 of 4) ${UNCHANGED_MARKER} Reuse the earlier content instead of re-reading.]`,
    );

    const other = textOf(
      await readFile.execute("c3", { path: "a.ts", startLine: 2 }),
    );
    expect(other).toContain("2: two");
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
});

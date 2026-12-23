import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  MAX_READ_BYTES,
  MAX_READ_FILES_BATCH,
  MAX_READ_FILES_BATCH_BYTES,
  clearGitNeutralizerCache,
  createGitTrackedLookup,
  createPiScanCache,
  createPiTools,
  isSensitivePath,
  isShallowOrBloblessRepo,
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
    // Each file renders ~40 KiB (under the 48 KiB per-file cap); 2 files exceed the 48 KiB batch cap.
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

  it("caps read_files output at 48 KiB, the same as a single read_file", () => {
    expect(MAX_READ_BYTES).toBe(48 * 1024);
    expect(MAX_READ_FILES_BATCH_BYTES).toBe(48 * 1024);
    expect(MAX_READ_FILES_BATCH_BYTES).toBe(MAX_READ_BYTES);
  });

  it("clips the slice that crosses the batch cap at a line boundary with a targeted continuation hint", async () => {
    const workdir = makeTempDir();
    const line = "y".repeat(97);
    const body = Array.from({ length: 400 }, () => line).join("\n");
    for (const name of ["f1.ts", "f2.ts", "f3.ts"]) {
      writeFileSync(join(workdir, name), body);
    }
    const tools = toolsFor(workdir);
    const text = textOf(
      await getTool(tools, "read_files").execute("c1", {
        files: [{ path: "f1.ts" }, { path: "f2.ts" }, { path: "f3.ts" }],
      }),
    );
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(
      MAX_READ_FILES_BATCH_BYTES,
    );
    // f1 is read whole; f2 is clipped, not dropped, and says where to resume.
    expect(text).toContain("File: f1.ts (lines 1-400 of 400)");
    const f2Header = /File: f2\.ts \(lines 1-(\d+) of 400\)/.exec(text);
    expect(f2Header).not.toBeNull();
    const f2End = Number(f2Header?.[1]);
    expect(f2End).toBeGreaterThan(0);
    expect(f2End).toBeLessThan(400);
    expect(text).toContain(
      `[truncated; ${400 - f2End} line(s) remaining; if needed, read a narrow range starting at startLine=${f2End + 1}]`,
    );
    expect(text).toContain("1 file(s) not read: f3.ts");

    // Only the returned f2 range is cached as read: the rest is served fresh.
    const resumed = textOf(
      await getTool(tools, "read_file").execute("c2", {
        path: "f2.ts",
        startLine: f2End + 1,
        endLine: f2End + 5,
      }),
    );
    expect(resumed).toContain(`${f2End + 1}: ${line}`);
    expect(resumed).not.toContain(UNCHANGED_MARKER);
  });

  it("never drops the first file of a batch when it alone fills the cap", async () => {
    const workdir = makeTempDir();
    // ~48 KiB+ of body: the per-file cap clips it, and the batch reserve for
    // the trailing note must not push it out entirely.
    const line = "q".repeat(130);
    const body = Array.from({ length: 400 }, () => line).join("\n");
    writeFileSync(join(workdir, "huge.ts"), body);
    writeFileSync(join(workdir, "second.ts"), "s".repeat(4_000));
    const tools = toolsFor(workdir);
    const text = textOf(
      await getTool(tools, "read_files").execute("c1", {
        files: [{ path: "huge.ts" }, { path: "second.ts" }],
      }),
    );
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(
      MAX_READ_FILES_BATCH_BYTES,
    );
    expect(text).toMatch(/File: huge\.ts \(lines 1-\d+ of 400\)/);
    expect(text).toContain(`1: ${line}`);
    expect(text).toContain("startLine=");
    expect(text).toContain("1 file(s) not read: second.ts");
  });

  it("keeps read_files output within the cap for random batches (seeded property)", async () => {
    // Small deterministic 32-bit LCG using Math.imul to avoid IEEE-754 low-bit loss.
    let seed = 0x5eed1234 >>> 0;
    const rand = (n: number): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return (seed >>> 16) % n;
    };
    const seenBatchSizes = new Set<number>();
    for (let trial = 0; trial < 48; trial++) {
      const workdir = makeTempDir();
      const count = 1 + rand(MAX_READ_FILES_BATCH);
      seenBatchSizes.add(count);
      const files: { path: string; startLine?: number; endLine?: number }[] =
        [];
      for (let f = 0; f < count; f++) {
        const name = `${"d/".repeat(rand(6))}f${f}.ts`;
        const lines = 1 + rand(600);
        const width = 1 + rand(400);
        mkdirSync(join(workdir, name, ".."), { recursive: true });
        writeFileSync(
          join(workdir, name),
          Array.from({ length: lines }, (_, i) =>
            `${i}`.padEnd(width, "w"),
          ).join("\n"),
        );
        const startLine = rand(3) === 0 ? 1 + rand(lines) : undefined;
        files.push({
          path: name,
          ...(startLine !== undefined ? { startLine } : {}),
          ...(startLine !== undefined && rand(2) === 0
            ? { endLine: startLine + rand(500) }
            : {}),
        });
      }
      const tools = toolsFor(workdir);
      const text = textOf(
        await getTool(tools, "read_files").execute(`p${trial}`, { files }),
      );
      expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(
        MAX_READ_FILES_BATCH_BYTES,
      );
      // The first file always contributes content (or its own error).
      expect(text).toContain(files[0]?.path ?? "");
    }
    expect(seenBatchSizes).toEqual(new Set([1, 2, 3, 4, 5, 6, 7, 8]));
  });

  it("does not falsely dedup a full read_file after read_files clipped a long line to a smaller budget", async () => {
    const workdir = makeTempDir();
    // f1 uses ~40 KiB of the 48 KiB batch cap, leaving ~7-8 KiB for long.ts.
    const fillerLine = "a".repeat(97);
    writeFileSync(
      join(workdir, "f1.ts"),
      Array.from({ length: 400 }, () => fillerLine).join("\n"),
    );
    const longLine = `HEAD_${"x".repeat(20_000)}_TAIL_${"y".repeat(40_000)}`;
    writeFileSync(join(workdir, "long.ts"), longLine);

    const tools = toolsFor(workdir);
    const batchText = textOf(
      await getTool(tools, "read_files").execute("c1", {
        files: [
          { path: "f1.ts" },
          { path: "long.ts", startLine: 1, endLine: 1 },
        ],
      }),
    );
    expect(Buffer.byteLength(batchText, "utf8")).toBeLessThanOrEqual(
      MAX_READ_FILES_BATCH_BYTES,
    );
    expect(batchText).toContain("HEAD_");
    expect(batchText).not.toContain("_TAIL_");

    // Follow-up read_file asks for the same line at the full 48 KiB budget:
    // must return the fuller slice (containing _TAIL_), NOT an unchanged pointer.
    const singleText = textOf(
      await getTool(tools, "read_file").execute("c2", {
        path: "long.ts",
        startLine: 1,
        endLine: 1,
      }),
    );
    expect(singleText).not.toContain(UNCHANGED_MARKER);
    expect(singleText).toContain("_TAIL_");

    // A third read_file at the same 48 KiB budget DOES dedup now.
    const singleAgain = textOf(
      await getTool(tools, "read_file").execute("c3", {
        path: "long.ts",
        startLine: 1,
        endLine: 1,
      }),
    );
    expect(singleAgain).toContain(UNCHANGED_MARKER);
  });

  it("dedups a clipped read_files entry when an earlier read_file already read that line unclipped", async () => {
    const workdir = makeTempDir();
    // f1 uses ~40 KiB of the 48 KiB batch cap, leaving ~7 KiB for med.ts.
    const fillerLine = "a".repeat(97);
    writeFileSync(
      join(workdir, "f1.ts"),
      Array.from({ length: 400 }, () => fillerLine).join("\n"),
    );
    // med.ts has one 12 KiB line (fits unclipped in read_file, clipped in the remaining batch budget).
    writeFileSync(join(workdir, "med.ts"), "m".repeat(12_000));
    writeFileSync(join(workdir, "tail.ts"), "export const tail = 'KEPT';\n");

    const tools = toolsFor(workdir);
    const full = textOf(
      await getTool(tools, "read_file").execute("c1", { path: "med.ts" }),
    );
    expect(full).toContain("m".repeat(100));

    // In the batch, med.ts should dedup to a short stub so tail.ts fits!
    const batch = textOf(
      await getTool(tools, "read_files").execute("c2", {
        files: [{ path: "f1.ts" }, { path: "med.ts" }, { path: "tail.ts" }],
      }),
    );
    expect(Buffer.byteLength(batch, "utf8")).toBeLessThanOrEqual(
      MAX_READ_FILES_BATCH_BYTES,
    );
    expect(batch).toContain("File: med.ts (lines 1-1 of 1)");
    expect(batch).toContain(UNCHANGED_MARKER);
    expect(batch).not.toContain("exceeded");
    expect(batch).toContain("File: tail.ts");
    expect(batch).toContain("KEPT");
  });

  it("redacts secrets before truncating a long line at the byte cap", async () => {
    const workdir = makeTempDir();
    const secret = "sk-boundary-secret-9876543210";
    // f1 leaves a smaller budget for secret.ts; place secret across the exact cut point.
    const fillerLine = "a".repeat(97);
    writeFileSync(
      join(workdir, "f1.ts"),
      Array.from({ length: 400 }, () => fillerLine).join("\n"),
    );
    // Repeat the secret every 500 bytes across 16 KiB so one instance is guaranteed to cross the cut.
    const segment = `${"p".repeat(471)}${secret}`;
    writeFileSync(join(workdir, "secret.ts"), segment.repeat(35));

    const tools = toolsFor(workdir, { secrets: [secret] });
    const batch = textOf(
      await getTool(tools, "read_files").execute("c1", {
        files: [
          { path: "f1.ts" },
          { path: "secret.ts", startLine: 1, endLine: 1 },
        ],
      }),
    );
    expect(batch).toContain("[REDACTED]");
    // Not even a partial prefix of the secret may survive across the truncation cut.
    expect(batch).not.toContain("sk-boundary-secret");
  });

  it("still includes a small file when less than 2 KiB remains in the batch budget", async () => {
    const workdir = makeTempDir();
    // Construct f1.ts to consume ~47 KiB (leaving ~1 KiB < 2 KiB in the 48 KiB batch cap).
    const line = "k".repeat(115);
    writeFileSync(
      join(workdir, "f1.ts"),
      Array.from({ length: 400 }, () => line).join("\n"),
    );
    writeFileSync(join(workdir, "tiny.ts"), "export const tiny = 42;\n");

    const tools = toolsFor(workdir);
    const batch = textOf(
      await getTool(tools, "read_files").execute("c1", {
        files: [{ path: "f1.ts" }, { path: "tiny.ts" }],
      }),
    );
    expect(Buffer.byteLength(batch, "utf8")).toBeLessThanOrEqual(
      MAX_READ_FILES_BATCH_BYTES,
    );
    expect(batch).toContain("File: f1.ts (lines 1-400 of 400)");
    expect(batch).toContain("File: tiny.ts");
    expect(batch).toContain("export const tiny = 42;");
    expect(batch).not.toContain("not read: tiny.ts");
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

describe("shallow and blobless clone awareness in git_inspect", () => {
  const initRepo = (dir: string): void => {
    expect(spawnSync("git", ["init"], { cwd: dir }).status).toBe(0);
    spawnSync("git", ["config", "user.email", "test@example.com"], {
      cwd: dir,
    });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: dir });
    writeFileSync(join(dir, "file.txt"), "v1\n");
    spawnSync("git", ["add", "."], { cwd: dir });
    expect(
      spawnSync("git", ["commit", "-m", "first"], { cwd: dir }).status,
    ).toBe(0);
    writeFileSync(join(dir, "file.txt"), "v2\n");
    spawnSync("git", ["add", "."], { cwd: dir });
    expect(
      spawnSync("git", ["commit", "-m", "second"], { cwd: dir }).status,
    ).toBe(0);
  };

  it("keeps default git_inspect description for full repositories and non-git directories", () => {
    clearGitNeutralizerCache();
    const fullRepo = makeTempDir("loupe-full-repo-");
    initRepo(fullRepo);

    expect(isShallowOrBloblessRepo(fullRepo)).toBe(false);
    const fullTool = createPiTools({
      workdir: fullRepo,
      agentic: true,
      readOnly: true,
    }).find((t) => t.name === "git_inspect");
    expect(fullTool?.description).not.toMatch(/shallow|blobless/i);

    const nonGit = makeTempDir("loupe-non-git-");
    expect(isShallowOrBloblessRepo(nonGit)).toBe(false);
    const nonGitTool = createPiTools({
      workdir: nonGit,
      agentic: true,
      readOnly: true,
    }).find((t) => t.name === "git_inspect");
    expect(nonGitTool?.description).not.toMatch(/shallow|blobless/i);
  });

  it("detects shallow clones (.git/shallow and linked worktrees) and appends guidance to git_inspect description", () => {
    clearGitNeutralizerCache();
    const originRepo = makeTempDir("loupe-origin-repo-");
    initRepo(originRepo);

    const shallowClone = makeTempDir("loupe-shallow-clone-");
    expect(
      spawnSync(
        "git",
        ["clone", "--depth=1", `file://${originRepo}`, shallowClone],
        { encoding: "utf8" },
      ).status,
    ).toBe(0);

    expect(isShallowOrBloblessRepo(shallowClone)).toBe(true);
    const shallowTool = createPiTools({
      workdir: shallowClone,
      agentic: true,
      readOnly: true,
    }).find((t) => t.name === "git_inspect");
    expect(shallowTool?.description).toContain("shallow or blobless clone");
    expect(shallowTool?.description).toContain("read_files/grep_files");
    expect(shallowTool?.description).toContain("PR diff");

    // Linked worktree backed by a shallow common dir is also detected.
    const linkedWt = makeTempDir("loupe-shallow-wt-");
    rmSync(linkedWt, { recursive: true, force: true });
    expect(
      spawnSync(
        "git",
        ["-C", shallowClone, "worktree", "add", "--detach", linkedWt, "HEAD"],
        { encoding: "utf8" },
      ).status,
    ).toBe(0);
    expect(isShallowOrBloblessRepo(linkedWt)).toBe(true);
    const wtTool = createPiTools({
      workdir: linkedWt,
      agentic: true,
      readOnly: true,
    }).find((t) => t.name === "git_inspect");
    expect(wtTool?.description).toContain("shallow or blobless clone");
  });

  it("detects promisor remotes and promisor metadata files, and invalidates cached status when metadata changes", () => {
    clearGitNeutralizerCache();
    const promisorConfigRepo = makeTempDir("loupe-promisor-config-");
    initRepo(promisorConfigRepo);
    expect(isShallowOrBloblessRepo(promisorConfigRepo)).toBe(false);

    // Setting remote.origin.promisor=true invalidates the fingerprinted cache.
    expect(
      spawnSync("git", ["config", "remote.origin.promisor", "true"], {
        cwd: promisorConfigRepo,
      }).status,
    ).toBe(0);
    expect(isShallowOrBloblessRepo(promisorConfigRepo)).toBe(true);
    expect(
      createPiTools({
        workdir: promisorConfigRepo,
        agentic: true,
        readOnly: true,
      }).find((t) => t.name === "git_inspect")?.description,
    ).toContain("shallow or blobless clone");

    // Explicit false does not falsely mark a full repo as blobless.
    const promisorFalseRepo = makeTempDir("loupe-promisor-false-");
    initRepo(promisorFalseRepo);
    expect(
      spawnSync("git", ["config", "remote.origin.promisor", "false"], {
        cwd: promisorFalseRepo,
      }).status,
    ).toBe(0);
    expect(isShallowOrBloblessRepo(promisorFalseRepo)).toBe(false);

    // .git/objects/info/promisor file is detected.
    const promisorInfoRepo = makeTempDir("loupe-promisor-info-");
    initRepo(promisorInfoRepo);
    mkdirSync(join(promisorInfoRepo, ".git", "objects", "info"), {
      recursive: true,
    });
    writeFileSync(
      join(promisorInfoRepo, ".git", "objects", "info", "promisor"),
      "",
    );
    expect(isShallowOrBloblessRepo(promisorInfoRepo)).toBe(true);

    // .git/objects/pack/*.promisor file is detected.
    const promisorPackRepo = makeTempDir("loupe-promisor-pack-");
    initRepo(promisorPackRepo);
    mkdirSync(join(promisorPackRepo, ".git", "objects", "pack"), {
      recursive: true,
    });
    writeFileSync(
      join(promisorPackRepo, ".git", "objects", "pack", "pack-abc.promisor"),
      "",
    );
    expect(isShallowOrBloblessRepo(promisorPackRepo)).toBe(true);
  });
});

function createMockDirectoryRg(
  binDir: string,
  name: string,
  argsLogPath: string,
  opts?: {
    readonly emitBinaryOnExplicitOperands?: boolean;
    readonly sleepOnDirMs?: number;
    readonly sleepOnExplicitOperandsMs?: number;
    readonly sleepOnGitignoreMs?: number;
    readonly failOnGitignore?: boolean;
  },
): string {
  const scriptPath = join(binDir, name);
  const emitBinaryOnExplicit = opts?.emitBinaryOnExplicitOperands === true;
  const sleepOnDirMs = opts?.sleepOnDirMs ?? 0;
  const sleepOnExplicitMs = opts?.sleepOnExplicitOperandsMs ?? 0;
  const sleepOnGitignoreMs = opts?.sleepOnGitignoreMs ?? 0;
  const failOnGitignore = opts?.failOnGitignore === true;
  writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("ripgrep 14.1.0\\n");
  process.exit(0);
}
fs.appendFileSync(${JSON.stringify(argsLogPath)}, JSON.stringify(args) + "\\n");
if (args.includes("--follow") || args.includes("-L")) {
  process.stderr.write("must never pass --follow\\n");
  process.exit(2);
}

const globs = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--glob" && i + 1 < args.length) {
    globs.push(args[i + 1]);
    i += 1;
  }
}
const positiveGlobs = globs.filter((g) => !g.startsWith("!"));
const negativeGlobs = globs.filter((g) => g.startsWith("!")).map((g) => g.slice(1));

const globToRegExp = (pattern) => {
  const escaped = pattern
    .replace(/[.+^$()|[\\]\\\\]/g, "\\\\$&")
    .replace(/\\*\\*\\//g, "(?:.*/)?")
    .replace(/\\*\\*/g, ".*")
    .replace(/\\*/g, "[^/]*")
    .replace(/\\?/g, "[^/]");
  return new RegExp("^" + escaped + "$");
};
const negativeRes = negativeGlobs.map(globToRegExp);
const isNegated = (rel) => negativeRes.some((re) => re.test(rel));

const loadSimpleGitignore = (cwd) => {
  const p = path.join(cwd, ".gitignore");
  if (!fs.existsSync(p)) return [];
  return fs
    .readFileSync(p, "utf8")
    .split(/\\r?\\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"))
    .map(globToRegExp);
};

const walkRegularFiles = (cwd, target, ignoreRes) => {
  const absTarget = path.resolve(cwd, target);
  const st = fs.lstatSync(absTarget);
  if (st.isFile()) {
    return [path.relative(cwd, absTarget)];
  }
  if (!st.isDirectory()) return [];
  const out = [];
  const walk = (dir) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const relSlash = path.relative(cwd, full).replace(/\\\\/g, "/");
      if (isNegated(relSlash) || isNegated(relSlash + "/")) continue;
      if (ignoreRes.some((re) => re.test(relSlash) || re.test(entry.name))) continue;
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        out.push(path.relative(cwd, full));
      }
    }
  };
  walk(absTarget);
  return out;
};

const sep = args.indexOf("--");
const targets = sep >= 0 ? args.slice(sep + 1) : ["."];

if (args.includes("--files")) {
  const globIdx = args.lastIndexOf("--glob");
  const globVal = globIdx >= 0 ? args[globIdx + 1] : "";
  const finishFiles = () => {
    if (globVal === "**/.gitignore" && ${JSON.stringify(failOnGitignore)}) {
      process.stderr.write("simulated gitignore scan failure\\n");
      process.exit(2);
    }
    const allFiles = targets.flatMap((t) => walkRegularFiles(process.cwd(), t, []));
    const filtered = globVal === "**/.gitignore"
      ? allFiles.filter((f) => path.basename(f) === ".gitignore")
      : allFiles;
    if (filtered.length > 0) {
      process.stdout.write(filtered.join("\\n") + "\\n");
      process.exit(0);
    }
    process.exit(1);
  };
  if (globVal === "**/.gitignore" && ${sleepOnGitignoreMs} > 0) {
    setTimeout(finishFiles, ${sleepOnGitignoreMs});
  } else {
    finishFiles();
  }
  return;
}

const runJsonSearch = () => {
  const patternIdx = args.indexOf("--regexp");
  const pattern = patternIdx >= 0 ? args[patternIdx + 1] : "";
  // Simulate Rust regex engine rejecting PCRE lookarounds and backreferences.
  if (/\\(\\?[=!<]|\\\\[1-9]/.test(pattern)) {
    process.stderr.write("regex parse error: look-around or backreference is not supported\\n");
    process.exit(2);
  }
  const caseInsensitive = args.includes("--ignore-case");
  const re = new RegExp(pattern, caseInsensitive ? "i" : "");
  // Mirror real ripgrep: positive --glob overrides .gitignore rules!
  const ignoreRes = positiveGlobs.length > 0 ? [] : loadSimpleGitignore(process.cwd());
  let matched = false;
  for (const target of targets) {
    const absTarget = path.resolve(process.cwd(), target);
    const isExplicitFile = fs.lstatSync(absTarget).isFile();
    for (const relNative of walkRegularFiles(process.cwd(), target, isExplicitFile ? [] : ignoreRes)) {
      const buf = fs.readFileSync(path.join(process.cwd(), relNative));
      let text;
      if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
        text = buf.subarray(2).toString("utf16le");
      } else if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
        const swapped = Buffer.from(buf.subarray(2));
        swapped.swap16();
        text = swapped.toString("utf16le");
      } else {
        if (buf.includes(0) && !(isExplicitFile && ${emitBinaryOnExplicit})) continue;
        text = buf.toString("utf8");
      }
      const lines = text.split("\\n");
      for (let i = 0; i < lines.length; i++) {
        if (re.test(lines[i])) {
          matched = true;
          process.stdout.write(JSON.stringify({
            type: "match",
            data: {
              path: { text: relNative },
              line_number: i + 1,
              lines: { text: lines[i] + "\\n" },
            },
          }) + "\\n");
        }
      }
    }
  }
  process.exit(matched ? 0 : 1);
};

if (args.includes("--json")) {
  const firstAbs = path.resolve(process.cwd(), targets[0] ?? ".");
  const isDirCall = fs.lstatSync(firstAbs).isDirectory();
  const delayMs = isDirCall ? ${sleepOnDirMs} : ${sleepOnExplicitMs};
  if (delayMs > 0) {
    setTimeout(runJsonSearch, delayMs);
  } else {
    runJsonSearch();
  }
  return;
}

process.exit(2);
`,
    "utf8",
  );
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

describe("grep_files native directory-mode rg", () => {
  it("runs a single directory-mode rg spawn bypassing maxGrepCandidateFiles with --no-ignore-exclude and no positive --glob", async () => {
    const workdir = makeTempDir("loupe-pi-rg-dir-bypass-");
    const binDir = makeTempDir("loupe-pi-rg-dir-bin-");
    const argsLogPath = join(binDir, "args.jsonl");
    mkdirSync(join(workdir, "src"), { recursive: true });
    for (let i = 0; i < 12; i++) {
      writeFileSync(
        join(workdir, "src", `f${String(i).padStart(2, "0")}.ts`),
        `export const x = ${i};\n`,
      );
    }
    writeFileSync(
      join(workdir, "src", "z-late.ts"),
      'export const needle = "PAST_CAP_MATCH";\n',
    );
    // Binary file containing a NUL byte must be skipped.
    writeFileSync(
      join(workdir, "src", "binary.bin"),
      Buffer.from("PAST_CAP_MATCH\0binary\n"),
    );

    const mockRg = createMockDirectoryRg(binDir, "mock-rg-bypass", argsLogPath);

    const grep = getTool(
      toolsFor(workdir, {
        rgBinary: mockRg,
        // Cap set far below the 13 files on disk to prove directory-mode rg
        // bypasses the JS candidate-file walk and truncation cap completely.
        maxGrepCandidateFiles: 2,
      }),
      "grep_files",
    );

    const res = await grep.execute("dir-bypass", {
      pattern: "PAST_CAP_MATCH",
      glob: "*.ts",
    });
    expect(res.isError).toBeFalsy();
    const out = textOf(res);
    expect(out).toContain("src/z-late.ts:1:");
    expect(out).not.toContain("binary.bin");
    expect(out).not.toContain("eligible files");

    const calls = readFileSync(argsLogPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    const jsonCalls = calls.filter((argv) => argv.includes("--json"));
    expect(jsonCalls).toHaveLength(1);
    const argv = jsonCalls[0]!;
    expect(argv).toContain("--no-ignore-exclude");
    const sep = argv.indexOf("--");
    expect(argv.slice(sep + 1)).toEqual(["."]);
    // Every --glob flag passed to rg must be a negative SKIP_DIRS exclusion (never positive "*.ts").
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === "--glob") {
        expect(argv[i + 1]?.startsWith("!")).toBe(true);
      }
    }
  });

  it("excludes gitignored files even when glob filter is set (both rg and JS fallback)", async () => {
    const workdir = makeTempDir("loupe-pi-rg-gitignore-glob-");
    const binDir = makeTempDir("loupe-pi-rg-gitignore-glob-bin-");
    const argsLogPath = join(binDir, "args.jsonl");

    mkdirSync(join(workdir, "src"), { recursive: true });
    writeFileSync(join(workdir, ".gitignore"), "src/ignored.ts\n");
    writeFileSync(
      join(workdir, "src", "ignored.ts"),
      'export const a = "GITIGNORE_GLOB_NEEDLE";\n',
    );
    writeFileSync(
      join(workdir, "src", "kept.ts"),
      'export const b = "GITIGNORE_GLOB_NEEDLE";\n',
    );
    writeFileSync(
      join(workdir, "src", "other.js"),
      'export const c = "GITIGNORE_GLOB_NEEDLE";\n',
    );

    const mockRg = createMockDirectoryRg(binDir, "mock-rg-gi", argsLogPath);

    for (const [label, rgBinary] of [
      ["mock-rg", mockRg],
      ["js-fallback", null],
    ] as const) {
      const grep = getTool(toolsFor(workdir, { rgBinary }), "grep_files");
      const res = await grep.execute(`gi-glob-${label}`, {
        pattern: "GITIGNORE_GLOB_NEEDLE",
        glob: "*.ts",
      });
      expect(res.isError).toBeFalsy();
      const out = textOf(res);
      expect(out).toContain("src/kept.ts:1:");
      expect(out).not.toContain("src/ignored.ts");
      expect(out).not.toContain("src/other.js");
    }
  });

  it("scopes SKIP_DIRS exclusions below explicit searchRoot (e.g. path='tools/build')", async () => {
    const workdir = makeTempDir("loupe-pi-rg-skipdirs-");
    const binDir = makeTempDir("loupe-pi-rg-skipdirs-bin-");
    const argsLogPath = join(binDir, "args.jsonl");

    mkdirSync(join(workdir, "tools", "build", "build"), { recursive: true });
    mkdirSync(join(workdir, "tools", "build", "dist"), { recursive: true });
    writeFileSync(
      join(workdir, "tools", "build", "app.ts"),
      'export const x = "SKIP_DIR_NEEDLE";\n',
    );
    writeFileSync(
      join(workdir, "tools", "build", "build", "nested.ts"),
      'export const y = "SKIP_DIR_NEEDLE";\n',
    );
    writeFileSync(
      join(workdir, "tools", "build", "dist", "out.ts"),
      'export const z = "SKIP_DIR_NEEDLE";\n',
    );

    const mockRg = createMockDirectoryRg(binDir, "mock-rg-skip", argsLogPath);

    for (const [label, rgBinary] of [
      ["rg", mockRg],
      ["js-fallback", null],
    ] as const) {
      const grep = getTool(toolsFor(workdir, { rgBinary }), "grep_files");
      const res = await grep.execute(`skip-${label}`, {
        path: "tools/build",
        pattern: "SKIP_DIR_NEEDLE",
      });
      expect(res.isError).toBeFalsy();
      const out = textOf(res);
      expect(out).toContain("tools/build/app.ts:1:");
      expect(out).not.toContain("tools/build/build/nested.ts");
      expect(out).not.toContain("tools/build/dist/out.ts");
    }

    const jsonCalls = readFileSync(argsLogPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[])
      .filter((argv) => argv.includes("--json"));
    expect(jsonCalls).toHaveLength(1);
    const rgGlobs: string[] = [];
    for (let i = 0; i < jsonCalls[0]!.length; i++) {
      if (jsonCalls[0]![i] === "--glob") {
        rgGlobs.push(jsonCalls[0]![i + 1]!);
      }
    }
    expect(rgGlobs).toContain("!tools/build/**/build");
    expect(rgGlobs).toContain("!tools/build/**/build/**");
    expect(rgGlobs).not.toContain("!build");
    expect(rgGlobs).not.toContain("!build/**");
  });

  it("blocks out-of-jail symlinks and scans in-jail symlinks without duplicating pass-1 matches", async () => {
    const workdir = makeTempDir("loupe-pi-rg-sym-");
    const outside = makeTempDir("loupe-pi-rg-sym-out-");
    const binDir = makeTempDir("loupe-pi-rg-sym-bin-");
    const argsLogPath = join(binDir, "args.jsonl");

    mkdirSync(join(workdir, "real"), { recursive: true });
    mkdirSync(join(workdir, "shared"), { recursive: true });
    mkdirSync(join(workdir, "sub"), { recursive: true });
    mkdirSync(join(outside, "dir"), { recursive: true });

    writeFileSync(
      join(workdir, "real", "inside.ts"),
      'export const a = "SYMLINK_NEEDLE_INSIDE";\n',
    );
    writeFileSync(
      join(workdir, "shared", "from-dir-link.ts"),
      'export const b = "SYMLINK_NEEDLE_DIR";\n',
    );
    writeFileSync(
      join(outside, "secret.ts"),
      'export const secret = "SYMLINK_NEEDLE_OUTSIDE_FILE";\n',
    );
    writeFileSync(
      join(outside, "dir", "nested.ts"),
      'export const secret = "SYMLINK_NEEDLE_OUTSIDE_DIR";\n',
    );

    // In-jail file + dir symlinks inside sub/, plus out-of-jail escapes.
    symlinkSync(
      join(workdir, "real", "inside.ts"),
      join(workdir, "sub", "link-file.ts"),
    );
    symlinkSync(join(workdir, "shared"), join(workdir, "sub", "link-dir"));
    symlinkSync(
      join(outside, "secret.ts"),
      join(workdir, "sub", "escape-file.ts"),
    );
    symlinkSync(join(outside, "dir"), join(workdir, "sub", "escape-dir"));

    const mockRg = createMockDirectoryRg(binDir, "mock-rg-sym", argsLogPath);
    const grep = getTool(toolsFor(workdir, { rgBinary: mockRg }), "grep_files");

    // Searching root finds real/inside.ts and shared/from-dir-link.ts exactly once each.
    const rootRes = await grep.execute("sym-root", {
      pattern: "SYMLINK_NEEDLE",
    });
    expect(rootRes.isError).toBeFalsy();
    const rootLines = textOf(rootRes).trim().split("\n");
    expect(
      rootLines.filter((l) => l.startsWith("real/inside.ts:1:")),
    ).toHaveLength(1);
    expect(
      rootLines.filter((l) => l.startsWith("shared/from-dir-link.ts:1:")),
    ).toHaveLength(1);
    expect(textOf(rootRes)).not.toContain("OUTSIDE_FILE");
    expect(textOf(rootRes)).not.toContain("OUTSIDE_DIR");

    // Searching sub/ (which only has symlinks) resolves both in-jail file and
    // dir symlinks while blocking out-of-jail escapes.
    const subRes = await grep.execute("sym-sub", {
      path: "sub",
      pattern: "SYMLINK_NEEDLE",
    });
    expect(subRes.isError).toBeFalsy();
    const subOut = textOf(subRes);
    expect(subOut).toContain("real/inside.ts:1:");
    expect(subOut).toContain("shared/from-dir-link.ts:1:");
    expect(subOut).not.toContain("OUTSIDE_FILE");
    expect(subOut).not.toContain("OUTSIDE_DIR");
  });

  it("preserves validated native paths for POSIX symlink targets containing literal backslashes", async () => {
    if (process.platform === "win32") return;
    const workdir = makeTempDir("loupe-pi-rg-backslash-");
    const binDir = makeTempDir("loupe-pi-rg-backslash-bin-");
    const argsLogPath = join(binDir, "args.jsonl");

    mkdirSync(join(workdir, "real", "a"), { recursive: true });
    mkdirSync(join(workdir, "sub"), { recursive: true });
    writeFileSync(
      join(workdir, "real", "a\\b.ts"),
      'export const ok = "BACKSLASH_TARGET_NEEDLE";\n',
    );
    writeFileSync(
      join(workdir, "real", "a", "b.ts"),
      'export const decoy = "DECOY_SUBDIR_NEEDLE";\n',
    );
    symlinkSync(
      join(workdir, "real", "a\\b.ts"),
      join(workdir, "sub", "link.ts"),
    );

    const mockRg = createMockDirectoryRg(binDir, "mock-rg-bs", argsLogPath);

    for (const [label, rgBinary] of [
      ["rg", mockRg],
      ["js-fallback", null],
    ] as const) {
      const grep = getTool(toolsFor(workdir, { rgBinary }), "grep_files");
      const res = await grep.execute(`bs-${label}`, {
        path: "sub",
        pattern: "NEEDLE",
      });
      expect(res.isError).toBeFalsy();
      const out = textOf(res);
      expect(out).toContain("real/a\\b.ts:1:");
      expect(out).toContain("BACKSLASH_TARGET_NEEDLE");
      expect(out).not.toContain("real/a/b.ts:");
      expect(out).not.toContain("DECOY_SUBDIR_NEEDLE");
    }
  });

  it("skips binary files before batching explicit symlink operands to rg", async () => {
    const workdir = makeTempDir("loupe-pi-rg-sym-bin-skip-");
    const binDir = makeTempDir("loupe-pi-rg-sym-bin-skip-bin-");
    const argsLogPath = join(binDir, "args.jsonl");

    mkdirSync(join(workdir, "real"), { recursive: true });
    mkdirSync(join(workdir, "sub"), { recursive: true });
    // Put matching text BEFORE the NUL byte to reproduce real rg emitting matches on explicit operands.
    writeFileSync(
      join(workdir, "real", "blob.dat"),
      Buffer.from("BINARY_SYMLINK_NEEDLE\n\0binary-payload\n"),
    );
    symlinkSync(
      join(workdir, "real", "blob.dat"),
      join(workdir, "sub", "link.dat"),
    );

    const mockRg = createMockDirectoryRg(
      binDir,
      "mock-rg-bin-explicit",
      argsLogPath,
      { emitBinaryOnExplicitOperands: true },
    );
    const grep = getTool(toolsFor(workdir, { rgBinary: mockRg }), "grep_files");

    const res = await grep.execute("sym-binary", {
      path: "sub",
      pattern: "BINARY_SYMLINK_NEEDLE",
    });
    expect(res.isError).toBeFalsy();
    expect(textOf(res)).toBe("No matches found.");

    // Verify blob.dat was never passed as an explicit operand to rg.
    const jsonCalls = readFileSync(argsLogPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[])
      .filter((argv) => argv.includes("--json"));
    expect(jsonCalls.some((argv) => argv.includes("real/blob.dat"))).toBe(
      false,
    );
  });

  it("allows BOM-marked UTF-16 LE and BE symlink targets through the binary pre-check", async () => {
    const workdir = makeTempDir("loupe-pi-rg-utf16-");
    const binDir = makeTempDir("loupe-pi-rg-utf16-bin-");
    const argsLogPath = join(binDir, "args.jsonl");

    mkdirSync(join(workdir, "real"), { recursive: true });
    mkdirSync(join(workdir, "sub"), { recursive: true });

    const leBody = Buffer.from("UTF16_LE_NEEDLE\n", "utf16le");
    const leBuf = Buffer.concat([Buffer.from([0xff, 0xfe]), leBody]);
    const beBody = Buffer.from("UTF16_BE_NEEDLE\n", "utf16le");
    beBody.swap16();
    const beBuf = Buffer.concat([Buffer.from([0xfe, 0xff]), beBody]);

    writeFileSync(join(workdir, "real", "le.txt"), leBuf);
    writeFileSync(join(workdir, "real", "be.txt"), beBuf);
    symlinkSync(
      join(workdir, "real", "le.txt"),
      join(workdir, "sub", "link-le.txt"),
    );
    symlinkSync(
      join(workdir, "real", "be.txt"),
      join(workdir, "sub", "link-be.txt"),
    );

    const mockRg = createMockDirectoryRg(binDir, "mock-rg-utf16", argsLogPath);
    const grep = getTool(toolsFor(workdir, { rgBinary: mockRg }), "grep_files");

    const res = await grep.execute("utf16-bom", {
      path: "sub",
      pattern: "UTF16_.*_NEEDLE",
    });
    expect(res.isError).toBeFalsy();
    const out = textOf(res);
    expect(out).toContain("real/le.txt:1:UTF16_LE_NEEDLE");
    expect(out).toContain("real/be.txt:1:UTF16_BE_NEEDLE");
  });

  it("applies glob filter when grepping an allowlisted external file", async () => {
    const workdir = makeTempDir("loupe-pi-rg-ext-glob-work-");
    const outside = makeTempDir("loupe-pi-rg-ext-glob-out-");
    const binDir = makeTempDir("loupe-pi-rg-ext-glob-bin-");
    const argsLogPath = join(binDir, "args.jsonl");

    const extFile = join(outside, "README.md");
    writeFileSync(extFile, "EXTERNAL_GLOB_NEEDLE\n");
    const mockRg = createMockDirectoryRg(binDir, "mock-rg-ext", argsLogPath);

    for (const [label, rgBinary] of [
      ["rg", mockRg],
      ["js-fallback", null],
    ] as const) {
      const grep = getTool(
        toolsFor(workdir, { rgBinary, allowedReadPaths: [extFile] }),
        "grep_files",
      );
      const mismatch = await grep.execute(`ext-miss-${label}`, {
        path: extFile,
        pattern: "EXTERNAL_GLOB_NEEDLE",
        glob: "*.ts",
      });
      expect(mismatch.isError).toBeFalsy();
      expect(textOf(mismatch)).toBe("No matches found.");

      const hit = await grep.execute(`ext-hit-${label}`, {
        path: extFile,
        pattern: "EXTERNAL_GLOB_NEEDLE",
        glob: "*.md",
      });
      expect(hit.isError).toBeFalsy();
      expect(textOf(hit)).toContain("EXTERNAL_GLOB_NEEDLE");
    }
  });

  it("probes remaining symlinks for accurate truncation when pass 1 hits exact maxMatches", async () => {
    const workdir = makeTempDir("loupe-pi-rg-exact-limit-");
    const binDir = makeTempDir("loupe-pi-rg-exact-limit-bin-");
    const argsLogPath = join(binDir, "args.jsonl");

    mkdirSync(join(workdir, "real"), { recursive: true });
    mkdirSync(join(workdir, "sub"), { recursive: true });
    writeFileSync(
      join(workdir, "sub", "a.ts"),
      "EXACT_LIMIT_NEEDLE line1\nEXACT_LIMIT_NEEDLE line2\n",
    );
    writeFileSync(
      join(workdir, "real", "extra.ts"),
      "EXACT_LIMIT_NEEDLE line3\n",
    );
    symlinkSync(
      join(workdir, "real", "extra.ts"),
      join(workdir, "sub", "link.ts"),
    );

    const mockRg = createMockDirectoryRg(binDir, "mock-rg-limit", argsLogPath);
    const grep = getTool(toolsFor(workdir, { rgBinary: mockRg }), "grep_files");

    // Pass 1 returns exactly 2 matches; symlink target has a 3rd -> must report truncation.
    const truncatedRes = await grep.execute("exact-limit-trunc", {
      path: "sub",
      pattern: "EXACT_LIMIT_NEEDLE",
      maxMatches: 2,
    });
    expect(truncatedRes.isError).toBeFalsy();
    const truncatedOut = textOf(truncatedRes);
    expect(truncatedOut).toContain("sub/a.ts:1:");
    expect(truncatedOut).toContain("sub/a.ts:2:");
    expect(truncatedOut).toContain("[truncated at 2 match(es)]");

    // Now make the symlink target NOT match -> exact 2 matches must NOT claim truncation.
    writeFileSync(join(workdir, "real", "extra.ts"), "no match here\n");
    const exactRes = await grep.execute("exact-limit-no-trunc", {
      path: "sub",
      pattern: "EXACT_LIMIT_NEEDLE",
      maxMatches: 2,
    });
    expect(exactRes.isError).toBeFalsy();
    const exactOut = textOf(exactRes);
    expect(exactOut).toContain("sub/a.ts:1:");
    expect(exactOut).toContain("sub/a.ts:2:");
    expect(exactOut).not.toContain("[truncated");
  });

  it("preserves pass-1 matches on symlink-pass timeout and reports configured timeout budget on full timeout", async () => {
    const workdir = makeTempDir("loupe-pi-rg-timeout-");
    const binDir = makeTempDir("loupe-pi-rg-timeout-bin-");
    const argsLogPath = join(binDir, "args.jsonl");

    mkdirSync(join(workdir, "real"), { recursive: true });
    mkdirSync(join(workdir, "sub"), { recursive: true });
    writeFileSync(join(workdir, "sub", "fast.ts"), "TIMEOUT_NEEDLE pass1\n");
    writeFileSync(join(workdir, "real", "slow.ts"), "TIMEOUT_NEEDLE pass2\n");
    symlinkSync(
      join(workdir, "real", "slow.ts"),
      join(workdir, "sub", "link.ts"),
    );

    // Case 1: pass 1 succeeds quickly, pass 2 symlink scan times out -> keep pass 1 + truncation notice.
    const slowSymlinkRg = createMockDirectoryRg(
      binDir,
      "mock-rg-slow-sym",
      argsLogPath,
      { sleepOnExplicitOperandsMs: 2_000 },
    );
    const grepPartial = getTool(
      toolsFor(workdir, { rgBinary: slowSymlinkRg, grepTimeoutMs: 250 }),
      "grep_files",
    );
    const partialRes = await grepPartial.execute("slow-sym", {
      path: "sub",
      pattern: "TIMEOUT_NEEDLE",
    });
    expect(partialRes.isError).toBeFalsy();
    const partialOut = textOf(partialRes);
    expect(partialOut).toContain("sub/fast.ts:1:TIMEOUT_NEEDLE pass1");
    expect(partialOut).toContain("[truncated at 1 match(es)]");

    // Case 2: pass 1 has 0 matches and pass 2 times out -> throws reporting configured 250ms budget (not shrunk remaining ms).
    const zeroPass1Res = await grepPartial.execute("slow-sym-zero-pass1", {
      path: "sub",
      pattern: "TIMEOUT_NEEDLE pass2",
    });
    expect(zeroPass1Res.isError).toBe(true);
    expect(textOf(zeroPass1Res)).toContain("grep_files timed out after 250ms");

    // Case 3: pass 1 itself times out -> error reports the configured 250ms budget.
    const slowDirRg = createMockDirectoryRg(
      binDir,
      "mock-rg-slow-dir",
      argsLogPath,
      { sleepOnDirMs: 2_000 },
    );
    const grepFullTimeout = getTool(
      toolsFor(workdir, { rgBinary: slowDirRg, grepTimeoutMs: 250 }),
      "grep_files",
    );
    const timeoutRes = await grepFullTimeout.execute("slow-dir", {
      path: "sub",
      pattern: "TIMEOUT_NEEDLE",
    });
    expect(timeoutRes.isError).toBe(true);
    expect(textOf(timeoutRes)).toContain("grep_files timed out after 250ms");

    // Case 4: deadline expires before/during symlink walk after pass 1 finishes.
    const fastRg = createMockDirectoryRg(
      binDir,
      "mock-rg-deadline",
      argsLogPath,
    );
    const grepDeadline = getTool(
      toolsFor(workdir, { rgBinary: fastRg, grepTimeoutMs: 250 }),
      "grep_files",
    );
    const beforeDeadlineCalls = readFileSync(argsLogPath, "utf8")
      .trim()
      .split("\n").length;
    let nowCalls = 0;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => {
      nowCalls += 1;
      // Call 1: startedAt=1000; Call 2: elapsedBeforeGrep=10 (pass 1 runs); Call 3+: 1500 >= deadlineMs (1250).
      if (nowCalls === 1) return 1_000;
      if (nowCalls === 2) return 1_010;
      return 1_500;
    });
    try {
      const walkExpiredWithPass1 = await grepDeadline.execute(
        "walk-expired-pass1",
        {
          path: "sub",
          pattern: "TIMEOUT_NEEDLE",
        },
      );
      expect(walkExpiredWithPass1.isError).toBeFalsy();
      expect(textOf(walkExpiredWithPass1)).toContain(
        "sub/fast.ts:1:TIMEOUT_NEEDLE pass1",
      );
      expect(textOf(walkExpiredWithPass1)).toContain(
        "[truncated at 1 match(es)]",
      );

      // Reset counter for 0 pass-1 matches -> must error with configured 250ms budget.
      nowCalls = 0;
      const walkExpiredZeroPass1 = await grepDeadline.execute(
        "walk-expired-zero",
        {
          path: "sub",
          pattern: "TIMEOUT_NEEDLE pass2",
        },
      );
      expect(walkExpiredZeroPass1.isError).toBe(true);
      expect(textOf(walkExpiredZeroPass1)).toContain(
        "grep_files timed out after 250ms",
      );
    } finally {
      nowSpy.mockRestore();
    }

    const deadlineJsonCalls = readFileSync(argsLogPath, "utf8")
      .trim()
      .split("\n")
      .slice(beforeDeadlineCalls)
      .map((line) => JSON.parse(line) as string[])
      .filter((argv) => argv.includes("--json"));
    // Both runs stopped at the symlink-walk deadline without spawning pass-2 rg on real/slow.ts.
    expect(deadlineJsonCalls).toHaveLength(2);
    expect(
      deadlineJsonCalls.some((argv) => argv.includes("real/slow.ts")),
    ).toBe(false);
  });

  it("falls back to JS gitignore matching on POSIX character classes and to JS worker on PCRE regexes", async () => {
    const workdir = makeTempDir("loupe-pi-rg-fallback-");
    const binDir = makeTempDir("loupe-pi-rg-fallback-bin-");
    const argsLogPath = join(binDir, "args.jsonl");

    mkdirSync(join(workdir, "src"), { recursive: true });
    writeFileSync(
      join(workdir, "src", "match.ts"),
      "const token = 'foo bar';\nconst dup = 'hello hello';\n",
    );
    writeFileSync(
      join(workdir, "src", "other.ts"),
      "const token = 'foo baz';\n",
    );

    const mockRg = createMockDirectoryRg(binDir, "mock-rg-fb", argsLogPath);
    const grep = getTool(toolsFor(workdir, { rgBinary: mockRg }), "grep_files");

    // PCRE lookahead causes rg to exit 2 -> fallback directly to JS worker without retrying batched rg.
    const pcreRes = await grep.execute("pcre-lookahead", {
      pattern: "foo(?= bar)",
    });
    expect(pcreRes.isError).toBeFalsy();
    expect(textOf(pcreRes)).toContain("src/match.ts:1:");
    expect(textOf(pcreRes)).not.toContain("src/other.ts");

    const pcreCalls = readFileSync(argsLogPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[])
      .filter((argv) => argv.includes("--json"));
    // Exactly 1 failed directory-mode rg attempt (no redundant batched rg retry).
    expect(pcreCalls).toHaveLength(1);

    // Now add a nested POSIX .gitignore ([[:digit:]]) so directory-mode rg is bypassed
    // and walkJailedFilesAsync enforces the POSIX rule before grepping.
    mkdirSync(join(workdir, "nested"), { recursive: true });
    writeFileSync(
      join(workdir, "nested", ".gitignore"),
      "gen-[[:digit:]].ts\n",
    );
    writeFileSync(join(workdir, "nested", "gen-1.ts"), "POSIX_NEEDLE\n");
    writeFileSync(join(workdir, "nested", "keep-a.ts"), "POSIX_NEEDLE\n");

    const beforePosixCount = readFileSync(argsLogPath, "utf8")
      .trim()
      .split("\n").length;
    const posixRes = await grep.execute("posix-gitignore", {
      pattern: "POSIX_NEEDLE",
    });
    expect(posixRes.isError).toBeFalsy();
    const posixOut = textOf(posixRes);
    expect(posixOut).toContain("nested/keep-a.ts:1:POSIX_NEEDLE");
    expect(posixOut).not.toContain("nested/gen-1.ts");

    const afterPosixCalls = readFileSync(argsLogPath, "utf8")
      .trim()
      .split("\n")
      .slice(beforePosixCount)
      .map((line) => JSON.parse(line) as string[])
      .filter((argv) => argv.includes("--json"));
    // Batched rg received the JS-filtered file list, not "." directory mode.
    expect(afterPosixCalls.length).toBeGreaterThanOrEqual(1);
    const firstTargets = afterPosixCalls[0]!.slice(
      afterPosixCalls[0]!.indexOf("--") + 1,
    );
    expect(firstTargets).not.toEqual(["."]);
    expect(firstTargets).not.toContain("nested/gen-1.ts");
  });

  it("never shares cached symlink scans across instances with different maxCachedSymlinkFiles caps", async () => {
    const workdir = makeTempDir("loupe-pi-shared-scan-cap-");
    const binDir = makeTempDir("loupe-pi-shared-scan-cap-bin-");
    mkdirSync(join(workdir, "src"), { recursive: true });
    writeFileSync(join(workdir, "src", "a.ts"), "export const a = 'N';\n");
    for (const name of ["l1.ts", "l2.ts", "l3.ts"]) {
      symlinkSync(join(workdir, "src", "a.ts"), join(workdir, "src", name));
    }
    const mockRg = createMockDirectoryRg(
      binDir,
      "mock-rg-cap",
      join(binDir, "args.jsonl"),
    );
    const scanCache = createPiScanCache();
    const runWithCap = async (cap: number): Promise<PiToolMetrics> => {
      const metrics: PiToolMetrics = {
        readFileCalls: 0,
        readFilesCalls: 0,
        readFilesSlices: 0,
        readDedupHits: 0,
        repoPrefixFallbacks: 0,
      };
      const tools = toolsFor(workdir, {
        rgBinary: mockRg,
        readOnly: true,
        immutableSnapshot: true,
        scanCache,
        maxCachedSymlinkFiles: cap,
        metrics,
      });
      await getTool(tools, "grep_files").execute(`cap-${cap}`, {
        pattern: "N",
      });
      return metrics;
    };
    expect((await runWithCap(100)).symlinkScanRuns).toBe(1);
    // A smaller cap must not reuse the larger cap's complete result.
    expect((await runWithCap(2)).symlinkScanRuns).toBe(1);
    // Same cap as the first instance still hits the shared cache.
    const again = await runWithCap(100);
    expect(again.symlinkScanRuns ?? 0).toBe(0);
    expect(again.symlinkScanCacheHits).toBeGreaterThanOrEqual(1);
  });

  it("shares a PiScanCache across tool instances only for immutable read-only snapshots", async () => {
    const workdir = makeTempDir("loupe-pi-shared-scan-");
    const binDir = makeTempDir("loupe-pi-shared-scan-bin-");
    const argsLogPath = join(binDir, "args.jsonl");
    mkdirSync(join(workdir, "src"), { recursive: true });
    writeFileSync(
      join(workdir, "src", "alpha.ts"),
      "export const alpha = 'NEEDLE_ONE';\n",
    );
    symlinkSync(
      join(workdir, "src", "alpha.ts"),
      join(workdir, "src", "alpha-link.ts"),
    );
    const mockRg = createMockDirectoryRg(binDir, "mock-rg-shared", argsLogPath);
    const newMetrics = (): PiToolMetrics => ({
      readFileCalls: 0,
      readFilesCalls: 0,
      readFilesSlices: 0,
      readDedupHits: 0,
      repoPrefixFallbacks: 0,
    });

    const scanCache = createPiScanCache();
    const firstMetrics = newMetrics();
    const first = toolsFor(workdir, {
      rgBinary: mockRg,
      readOnly: true,
      immutableSnapshot: true,
      scanCache,
      metrics: firstMetrics,
    });
    const r1 = await getTool(first, "grep_files").execute("a", {
      pattern: "NEEDLE_ONE",
    });
    expect(r1.isError).toBeFalsy();
    expect(firstMetrics.gitignoreScanRuns).toBe(1);
    expect(firstMetrics.symlinkScanRuns).toBe(1);

    // A second instance (another reviewer / verify pass) reuses the scans.
    const secondMetrics = newMetrics();
    const second = toolsFor(workdir, {
      rgBinary: mockRg,
      readOnly: true,
      immutableSnapshot: true,
      scanCache,
      metrics: secondMetrics,
    });
    const r2 = await getTool(second, "grep_files").execute("b", {
      pattern: "NEEDLE_ONE",
    });
    const f2 = await getTool(second, "find_files").execute("c", {
      pattern: "*.ts",
    });
    expect(r2.isError).toBeFalsy();
    expect(textOf(f2)).toContain("src/alpha.ts");
    expect(secondMetrics.gitignoreScanRuns ?? 0).toBe(0);
    expect(secondMetrics.symlinkScanRuns ?? 0).toBe(0);
    expect(secondMetrics.gitignoreScanCacheHits).toBeGreaterThanOrEqual(1);
    expect(secondMetrics.symlinkScanCacheHits).toBeGreaterThanOrEqual(1);

    // Mutable sessions ignore the shared cache entirely.
    const mutableMetrics = newMetrics();
    const mutable = toolsFor(workdir, {
      rgBinary: mockRg,
      readOnly: true,
      immutableSnapshot: false,
      scanCache,
      metrics: mutableMetrics,
    });
    await getTool(mutable, "grep_files").execute("d", {
      pattern: "NEEDLE_ONE",
    });
    expect(mutableMetrics.gitignoreScanRuns).toBe(1);
    expect(mutableMetrics.symlinkScanRuns).toBe(1);

    // clear() drops retained results so the next instance rescans.
    scanCache.clear();
    const afterClearMetrics = newMetrics();
    const afterClear = toolsFor(workdir, {
      rgBinary: mockRg,
      readOnly: true,
      immutableSnapshot: true,
      scanCache,
      metrics: afterClearMetrics,
    });
    await getTool(afterClear, "grep_files").execute("e", {
      pattern: "NEEDLE_ONE",
    });
    expect(afterClearMetrics.gitignoreScanRuns).toBe(1);
  });

  it("memoizes gitignore and symlink scans when immutableSnapshot is true, re-scans mutable/local worktrees, and invalidates on write attempts", async () => {
    const workdir = makeTempDir("loupe-pi-scan-cache-");
    const binDir = makeTempDir("loupe-pi-scan-cache-bin-");
    const argsLogPath = join(binDir, "args.jsonl");

    mkdirSync(join(workdir, "src"), { recursive: true });
    writeFileSync(
      join(workdir, "src", "alpha.ts"),
      "export const alpha = 'NEEDLE_ONE';\n",
    );
    writeFileSync(
      join(workdir, "src", "beta.ts"),
      "export const beta = 'NEEDLE_TWO';\n",
    );
    symlinkSync(
      join(workdir, "src", "alpha.ts"),
      join(workdir, "src", "alpha-link.ts"),
    );

    const mockRg = createMockDirectoryRg(binDir, "mock-rg-cache", argsLogPath);

    // 1) readOnly: true + immutableSnapshot: true retains completed scans across calls and dedupes parallel calls.
    const roMetrics: PiToolMetrics = {
      readFileCalls: 0,
      readFilesCalls: 0,
      readFilesSlices: 0,
      readDedupHits: 0,
      repoPrefixFallbacks: 0,
    };
    const roTools = toolsFor(workdir, {
      rgBinary: mockRg,
      readOnly: true,
      immutableSnapshot: true,
      metrics: roMetrics,
    });
    const roGrep = getTool(roTools, "grep_files");
    const roFind = getTool(roTools, "find_files");

    const [p1, p2] = await Promise.all([
      roGrep.execute("par-1", { pattern: "NEEDLE_ONE" }),
      roGrep.execute("par-2", { pattern: "NEEDLE_TWO" }),
    ]);
    expect(p1.isError).toBeFalsy();
    expect(p2.isError).toBeFalsy();
    expect(roMetrics.gitignoreScanRuns).toBe(1);
    expect(roMetrics.symlinkScanRuns).toBe(1);
    expect(roMetrics.gitignoreScanCacheHits).toBe(1);
    expect(roMetrics.symlinkScanCacheHits).toBe(1);

    const repGrep = await roGrep.execute("rep-grep", { pattern: "NEEDLE_ONE" });
    const repFind = await roFind.execute("rep-find", { pattern: "*.ts" });
    expect(repGrep.isError).toBeFalsy();
    expect(repFind.isError).toBeFalsy();
    expect(textOf(repFind)).toContain("src/alpha.ts");
    expect(roMetrics.gitignoreScanRuns).toBe(1);
    expect(roMetrics.symlinkScanRuns).toBe(1);
    expect(roMetrics.gitignoreScanCacheHits).toBe(3);
    expect(roMetrics.symlinkScanCacheHits).toBe(3);

    // 1b) readOnly: true with default immutableSnapshot: false (local worktree)
    //     dedupes parallel in-flight calls but does NOT retain cross-call scan
    //     caches, so newly added nested .gitignore files and nested symlinks
    //     are observed immediately on the next call.
    const localMetrics: PiToolMetrics = {
      readFileCalls: 0,
      readFilesCalls: 0,
      readFilesSlices: 0,
      readDedupHits: 0,
      repoPrefixFallbacks: 0,
    };
    const localTools = toolsFor(workdir, {
      rgBinary: mockRg,
      readOnly: true,
      metrics: localMetrics,
    });
    const localGrep = getTool(localTools, "grep_files");

    const [lp1, lp2] = await Promise.all([
      localGrep.execute("local-par-1", { pattern: "NEEDLE_ONE" }),
      localGrep.execute("local-par-2", { pattern: "NEEDLE_TWO" }),
    ]);
    expect(lp1.isError).toBeFalsy();
    expect(lp2.isError).toBeFalsy();
    expect(localMetrics.gitignoreScanRuns).toBe(1);
    expect(localMetrics.gitignoreScanCacheHits).toBe(1);

    // Externally add a nested POSIX .gitignore and a nested symlink without touching workdir root.
    mkdirSync(join(workdir, "src", "nested"), { recursive: true });
    writeFileSync(
      join(workdir, "src", "nested", ".gitignore"),
      "skip-[[:digit:]].ts\n",
    );
    writeFileSync(
      join(workdir, "src", "nested", "skip-1.ts"),
      "export const s = 'LOCAL_EXT_NEEDLE';\n",
    );
    writeFileSync(
      join(workdir, "src", "nested", "keep-a.ts"),
      "export const k = 'LOCAL_EXT_NEEDLE';\n",
    );
    mkdirSync(join(workdir, "ext-real"), { recursive: true });
    writeFileSync(
      join(workdir, "ext-real", "linked-ext.ts"),
      "export const l = 'LOCAL_LINK_NEEDLE';\n",
    );
    symlinkSync(
      join(workdir, "ext-real", "linked-ext.ts"),
      join(workdir, "src", "nested", "new-link.ts"),
    );

    const localExtGrep = await localGrep.execute("local-ext-gitignore", {
      pattern: "LOCAL_EXT_NEEDLE",
    });
    expect(localExtGrep.isError).toBeFalsy();
    expect(textOf(localExtGrep)).toContain("src/nested/keep-a.ts:1:");
    expect(textOf(localExtGrep)).not.toContain("src/nested/skip-1.ts");
    expect(localMetrics.gitignoreScanRuns).toBe(2);

    // Clean up POSIX .gitignore so directory-mode rg + symlink scan runs and sees new-link.ts.
    rmSync(join(workdir, "src", "nested", ".gitignore"));
    const localLinkGrep = await localGrep.execute("local-ext-symlink", {
      path: "src",
      pattern: "LOCAL_LINK_NEEDLE",
    });
    expect(localLinkGrep.isError).toBeFalsy();
    expect(textOf(localLinkGrep)).toContain("ext-real/linked-ext.ts:1:");

    // 2) readOnly: false (mutable worktree) dedupes parallel in-flight scans
    //    but does NOT retain completed scan caches across sequential calls,
    //    and invalidates readCache even when a write attempt throws.
    const rwMetrics: PiToolMetrics = {
      readFileCalls: 0,
      readFilesCalls: 0,
      readFilesSlices: 0,
      readDedupHits: 0,
      repoPrefixFallbacks: 0,
    };
    const rwTools = toolsFor(workdir, {
      rgBinary: mockRg,
      readOnly: false,
      metrics: rwMetrics,
    });
    const rwGrep = getTool(rwTools, "grep_files");
    const rwWrite = getTool(rwTools, "write_file");
    const rwEdit = getTool(rwTools, "edit_file");
    const rwRead = getTool(rwTools, "read_file");

    const [rwP1, rwP2] = await Promise.all([
      rwGrep.execute("rw-par-1", { pattern: "NEEDLE_ONE" }),
      rwGrep.execute("rw-par-2", { pattern: "NEEDLE_TWO" }),
    ]);
    expect(rwP1.isError).toBeFalsy();
    expect(rwP2.isError).toBeFalsy();
    expect(rwMetrics.gitignoreScanRuns).toBe(1);
    expect(rwMetrics.gitignoreScanCacheHits).toBe(1);
    const symlinkRunsAfterParallel = rwMetrics.symlinkScanRuns ?? 0;
    expect(symlinkRunsAfterParallel).toBeGreaterThanOrEqual(1);
    expect(
      symlinkRunsAfterParallel + (rwMetrics.symlinkScanCacheHits ?? 0),
    ).toBe(2);

    // Sequential call in readOnly: false must re-scan (no cross-call retention).
    await rwGrep.execute("rw-seq", { pattern: "NEEDLE_ONE" });
    expect(rwMetrics.gitignoreScanRuns).toBe(2);
    expect(rwMetrics.symlinkScanRuns).toBe(symlinkRunsAfterParallel + 1);

    // edit_file and write_file work and invalidate readCache (including on failed write attempt).
    await rwRead.execute("read-1", { path: "src/alpha.ts" });
    const okEdit = await rwEdit.execute("ok-edit", {
      path: "src/alpha.ts",
      oldText: "NEEDLE_ONE",
      newText: "NEEDLE_UPDATED",
    });
    expect(okEdit.isError).toBeFalsy();
    const afterEditRead = await rwRead.execute("read-2", {
      path: "src/alpha.ts",
    });
    expect(textOf(afterEditRead)).toContain("NEEDLE_UPDATED");

    // Failed write_file attempt (target path is an existing directory) still triggers onDiskMutation in finally.
    const failedWrite = await rwWrite.execute("fail-write-dir", {
      path: "src",
      content: "cannot overwrite directory",
    });
    expect(failedWrite.isError).toBe(true);
  });

  it("revalidates cached symlink target containment on open and rejects externally escaped targets", async () => {
    const workdir = makeTempDir("loupe-pi-sym-jail-");
    const outsideDir = makeTempDir("loupe-pi-sym-outside-");
    const binDir = makeTempDir("loupe-pi-sym-jail-bin-");
    const argsLogPath = join(binDir, "args.jsonl");

    const secretFile = join(outsideDir, "secret.txt");
    writeFileSync(secretFile, "OUTSIDE_SECRET_LEAK_TOKEN\n");

    mkdirSync(join(workdir, "real"), { recursive: true });
    mkdirSync(join(workdir, "sub"), { recursive: true });
    writeFileSync(
      join(workdir, "real", "target.ts"),
      "OUTSIDE_SECRET_LEAK_TOKEN in-jail\n",
    );
    symlinkSync(
      join(workdir, "real", "target.ts"),
      join(workdir, "sub", "linked.ts"),
    );

    const mockRg = createMockDirectoryRg(binDir, "mock-rg-jail", argsLogPath);
    const metrics: PiToolMetrics = {
      readFileCalls: 0,
      readFilesCalls: 0,
      readFilesSlices: 0,
      readDedupHits: 0,
      repoPrefixFallbacks: 0,
    };
    const tools = toolsFor(workdir, {
      rgBinary: mockRg,
      readOnly: true,
      immutableSnapshot: true,
      metrics,
    });
    const grep = getTool(tools, "grep_files");
    const find = getTool(tools, "find_files");

    // Populate symlinkCache for `sub` (records resolved target `real/target.ts`).
    const first = await grep.execute("jail-1", {
      path: "sub",
      pattern: "OUTSIDE_SECRET_LEAK_TOKEN",
    });
    expect(first.isError).toBeFalsy();
    expect(textOf(first)).toContain("real/target.ts:1:");
    expect(metrics.symlinkScanRuns).toBe(1);

    // Externally swap `real/target.ts` with a symlink escaping the workspace.
    // Note: `sub/` itself is untouched so `scanCacheKey(sub)` stays identical.
    rmSync(join(workdir, "real", "target.ts"));
    symlinkSync(secretFile, join(workdir, "real", "target.ts"));

    const second = await grep.execute("jail-2", {
      path: "sub",
      pattern: "OUTSIDE_SECRET_LEAK_TOKEN",
    });
    expect(second.isError).toBeFalsy();
    expect(textOf(second)).toBe("No matches found.");
    expect(metrics.symlinkScanCacheHits).toBe(1);

    const findRes = await find.execute("jail-find", { path: "sub" });
    expect(findRes.isError).toBeFalsy();
    expect(textOf(findRes)).not.toContain("real/target.ts");
  });

  it("does not cache symlink scans that time out mid-walk", async () => {
    const workdir = makeTempDir("loupe-pi-scan-timeout-");
    const binDir = makeTempDir("loupe-pi-scan-timeout-bin-");
    const argsLogPath = join(binDir, "args.jsonl");

    mkdirSync(join(workdir, "real"), { recursive: true });
    mkdirSync(join(workdir, "sub"), { recursive: true });
    writeFileSync(join(workdir, "sub", "fast.ts"), "SYMLINK_CACHE_HIT pass1\n");
    writeFileSync(
      join(workdir, "real", "target.ts"),
      "SYMLINK_CACHE_HIT pass2\n",
    );
    symlinkSync(
      join(workdir, "real", "target.ts"),
      join(workdir, "sub", "linked.ts"),
    );

    const mockRg = createMockDirectoryRg(binDir, "mock-rg-to", argsLogPath);
    const metrics: PiToolMetrics = {
      readFileCalls: 0,
      readFilesCalls: 0,
      readFilesSlices: 0,
      readDedupHits: 0,
      repoPrefixFallbacks: 0,
    };
    const grep = getTool(
      toolsFor(workdir, {
        rgBinary: mockRg,
        readOnly: true,
        immutableSnapshot: true,
        grepTimeoutMs: 1_000,
        metrics,
      }),
      "grep_files",
    );

    // Let pass 1 finish AND let collectInJailSymlinkFilesAsync enter the walk
    // (realStart + initial check), then expire the deadline mid-walk inside visit().
    let nowCalls = 0;
    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => {
      nowCalls += 1;
      // 1: startedAt, 2: elapsedBeforeGrep, 3: getInJailSymlinkFiles pre-check,
      // 4: collectInJailSymlinkFilesAsync entry, 5: remainingMs timer,
      // 6: post-realStart check -> 7+: mid-walk inside visit()!
      if (nowCalls <= 6) return baseNow + nowCalls;
      return baseNow + 2_000;
    });
    try {
      const timedOutRes = await grep.execute("timed-out-sym", {
        path: "sub",
        pattern: "SYMLINK_CACHE_HIT",
      });
      expect(timedOutRes.isError).toBeFalsy();
      expect(textOf(timedOutRes)).toContain("sub/fast.ts:1:SYMLINK_CACHE_HIT");
      expect(textOf(timedOutRes)).not.toContain("real/target.ts");
    } finally {
      nowSpy.mockRestore();
    }
    // Verify the symlink walk actually started (runs === 1) and did not cache.
    expect(metrics.symlinkScanRuns).toBe(1);
    expect(metrics.symlinkScanCacheHits ?? 0).toBe(0);

    // Next call with a normal clock must run a fresh symlink scan (not reuse empty/partial).
    const recoveredRes = await grep.execute("recovered-sym", {
      path: "sub",
      pattern: "SYMLINK_CACHE_HIT",
    });
    expect(recoveredRes.isError).toBeFalsy();
    expect(textOf(recoveredRes)).toContain(
      "real/target.ts:1:SYMLINK_CACHE_HIT",
    );
    expect(metrics.symlinkScanRuns).toBe(2);
    expect(metrics.symlinkScanCacheHits ?? 0).toBe(0);

    // And the completed scan IS cached for subsequent calls.
    const cachedRes = await grep.execute("cached-sym", {
      path: "sub",
      pattern: "SYMLINK_CACHE_HIT",
    });
    expect(cachedRes.isError).toBeFalsy();
    expect(textOf(cachedRes)).toContain("real/target.ts:1:SYMLINK_CACHE_HIT");
    expect(metrics.symlinkScanRuns).toBe(2);
    expect(metrics.symlinkScanCacheHits).toBe(1);
  });

  it("handles in-flight waiter aborts cleanly (sibling continues; last waiter aborts and caches nothing)", async () => {
    const workdir = makeTempDir("loupe-pi-scan-abort-");
    const binDir = makeTempDir("loupe-pi-scan-abort-bin-");
    const argsLogPath = join(binDir, "args.jsonl");

    writeFileSync(
      join(workdir, "app.ts"),
      "export const v = 'ABORT_NEEDLE';\n",
    );
    const slowRg = createMockDirectoryRg(binDir, "mock-rg-slow", argsLogPath, {
      sleepOnGitignoreMs: 250,
    });
    const waitForCondition = async (
      predicate: () => boolean,
      timeoutMs = 2_000,
    ): Promise<void> => {
      const start = Date.now();
      while (!predicate() && Date.now() - start < timeoutMs) {
        await new Promise((r) => setTimeout(r, 5));
      }
    };

    // Case A: Waiter 1 aborts while Waiter 2 continues and populates the cache.
    const metricsA: PiToolMetrics = {
      readFileCalls: 0,
      readFilesCalls: 0,
      readFilesSlices: 0,
      readDedupHits: 0,
      repoPrefixFallbacks: 0,
    };
    const grepA = getTool(
      toolsFor(workdir, {
        rgBinary: slowRg,
        readOnly: true,
        immutableSnapshot: true,
        metrics: metricsA,
      }),
      "grep_files",
    );
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const p1 = grepA.execute(
      "abort-1",
      { pattern: "ABORT_NEEDLE" },
      ac1.signal,
    );
    const p2 = grepA.execute(
      "abort-2",
      { pattern: "ABORT_NEEDLE" },
      ac2.signal,
    );
    await waitForCondition(
      () =>
        (metricsA.gitignoreScanRuns ?? 0) === 1 &&
        (metricsA.gitignoreScanCacheHits ?? 0) === 1,
    );
    ac1.abort();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.isError).toBe(true);
    expect(textOf(r1)).toContain("grep_files aborted");
    expect(textOf(r1)).not.toContain("find_files");
    expect(r2.isError).toBeFalsy();
    expect(textOf(r2)).toContain("app.ts:1:");
    expect(metricsA.gitignoreScanRuns).toBe(1);
    expect(metricsA.gitignoreScanCacheHits).toBe(1);

    // Cache was populated by the surviving waiter.
    const r3 = await grepA.execute("abort-3", { pattern: "ABORT_NEEDLE" });
    expect(r3.isError).toBeFalsy();
    expect(metricsA.gitignoreScanRuns).toBe(1);
    expect(metricsA.gitignoreScanCacheHits).toBe(2);

    // Case B: Sole waiter aborts -> underlying scan aborts and caches nothing.
    const metricsB: PiToolMetrics = {
      readFileCalls: 0,
      readFilesCalls: 0,
      readFilesSlices: 0,
      readDedupHits: 0,
      repoPrefixFallbacks: 0,
    };
    const grepB = getTool(
      toolsFor(workdir, {
        rgBinary: slowRg,
        readOnly: true,
        immutableSnapshot: true,
        metrics: metricsB,
      }),
      "grep_files",
    );
    const acSole = new AbortController();
    const solePromise = grepB.execute(
      "sole-abort",
      { pattern: "ABORT_NEEDLE" },
      acSole.signal,
    );
    await waitForCondition(() => (metricsB.gitignoreScanRuns ?? 0) === 1);
    acSole.abort();
    const soleRes = await solePromise;
    expect(soleRes.isError).toBe(true);
    expect(textOf(soleRes)).toContain("grep_files aborted");
    expect(metricsB.gitignoreScanRuns).toBe(1);

    // Next call must run a fresh scan (nothing cached from the aborted scan).
    const afterAbort = await grepB.execute("after-sole-abort", {
      pattern: "ABORT_NEEDLE",
    });
    expect(afterAbort.isError).toBeFalsy();
    expect(metricsB.gitignoreScanRuns).toBe(2);
    expect(metricsB.gitignoreScanCacheHits ?? 0).toBe(0);
  });

  it("does not cache non-cacheable gitignore scans, bounds symlink scans, and evicts oldest scan roots", async () => {
    const workdir = makeTempDir("loupe-pi-scan-bounds-");
    const binDir = makeTempDir("loupe-pi-scan-bounds-bin-");
    const argsLogPath = join(binDir, "args.jsonl");

    // 1) Non-cacheable gitignore scan (rg exits 2) is never cached.
    mkdirSync(join(workdir, "real"), { recursive: true });
    mkdirSync(join(workdir, "dirA"), { recursive: true });
    mkdirSync(join(workdir, "dirB"), { recursive: true });
    mkdirSync(join(workdir, "dirC"), { recursive: true });
    writeFileSync(join(workdir, "dirA", "a.ts"), "BOUND_NEEDLE\n");
    writeFileSync(join(workdir, "dirB", "b.ts"), "BOUND_NEEDLE\n");
    writeFileSync(join(workdir, "dirC", "c.ts"), "BOUND_NEEDLE\n");
    for (let i = 1; i <= 4; i++) {
      writeFileSync(join(workdir, "real", `t${i}.ts`), `BOUND_NEEDLE ${i}\n`);
      symlinkSync(
        join(workdir, "real", `t${i}.ts`),
        join(workdir, "dirA", `link${i}.ts`),
      );
    }

    const failRg = createMockDirectoryRg(binDir, "mock-rg-fail", argsLogPath, {
      failOnGitignore: true,
    });
    const failMetrics: PiToolMetrics = {
      readFileCalls: 0,
      readFilesCalls: 0,
      readFilesSlices: 0,
      readDedupHits: 0,
      repoPrefixFallbacks: 0,
    };
    const failGrep = getTool(
      toolsFor(workdir, {
        rgBinary: failRg,
        readOnly: true,
        immutableSnapshot: true,
        metrics: failMetrics,
      }),
      "grep_files",
    );
    await failGrep.execute("nc-1", { path: "dirB", pattern: "BOUND_NEEDLE" });
    await failGrep.execute("nc-2", { path: "dirB", pattern: "BOUND_NEEDLE" });
    expect(failMetrics.gitignoreScanRuns).toBe(2);
    expect(failMetrics.gitignoreScanCacheHits ?? 0).toBe(0);

    // 2) Bounded symlink cap stops walk, reports truncation, and does not cache.
    const okRg = createMockDirectoryRg(binDir, "mock-rg-bounds", argsLogPath);
    const capMetrics: PiToolMetrics = {
      readFileCalls: 0,
      readFilesCalls: 0,
      readFilesSlices: 0,
      readDedupHits: 0,
      repoPrefixFallbacks: 0,
    };
    const capTools = toolsFor(workdir, {
      rgBinary: okRg,
      readOnly: true,
      immutableSnapshot: true,
      maxCachedSymlinkFiles: 2,
      maxScanCacheEntries: 2,
      metrics: capMetrics,
    });
    const capGrep = getTool(capTools, "grep_files");
    const capFind = getTool(capTools, "find_files");

    const cappedGrep1 = await capGrep.execute("cap-g1", {
      path: "dirA",
      pattern: "BOUND_NEEDLE",
    });
    expect(cappedGrep1.isError).toBeFalsy();
    expect(textOf(cappedGrep1)).toContain("truncated");
    await capGrep.execute("cap-g2", { path: "dirA", pattern: "BOUND_NEEDLE" });
    // Capped scan was not cached -> ran twice.
    expect(capMetrics.symlinkScanRuns).toBe(2);
    expect(capMetrics.symlinkScanCacheHits ?? 0).toBe(0);

    // Bounded find_files early-exit does not poison symlink cache either.
    const earlyFind = await capFind.execute("early-f", {
      path: "dirA",
      maxResults: 2,
    });
    expect(earlyFind.isError).toBeFalsy();
    expect(textOf(earlyFind)).toContain("truncated");
    expect(capMetrics.symlinkScanRuns).toBe(3);

    // 3) LRU eviction with maxScanCacheEntries: 2 across dirB, dirC, and real.
    await capGrep.execute("ev-b", { path: "dirB", pattern: "BOUND_NEEDLE" });
    await capGrep.execute("ev-c", { path: "dirC", pattern: "BOUND_NEEDLE" });
    await capGrep.execute("ev-r", { path: "real", pattern: "BOUND_NEEDLE" });
    const runsBeforeEvictedHit = capMetrics.symlinkScanRuns ?? 0;
    // dirB was evicted when real was inserted (cache cap = 2: dirC, real).
    await capGrep.execute("ev-b2", { path: "dirB", pattern: "BOUND_NEEDLE" });
    expect(capMetrics.symlinkScanRuns).toBe(runsBeforeEvictedHit + 1);

    // 4) Capped symlink scans with 0 matches still emit a truncation notice
    // in both grep_files and find_files rather than a clean false negative.
    const zeroMatchGrep = await capGrep.execute("cap-g-zero", {
      path: "dirA",
      pattern: "NEVER_MATCHES_ANYTHING_XYZ",
    });
    expect(zeroMatchGrep.isError).toBeFalsy();
    expect(textOf(zeroMatchGrep)).toContain("truncated");

    const zeroMatchFind = await capFind.execute("cap-f-zero", {
      path: "dirA",
      pattern: "**/*.nonexistent",
    });
    expect(zeroMatchFind.isError).toBeFalsy();
    expect(textOf(zeroMatchFind)).toContain("truncated");
  });

  it("aborts an in-flight cold find_files symlink walk when write_file mutates disk", async () => {
    const workdir = makeTempDir("loupe-pi-cold-find-abort-");
    const binDir = makeTempDir("loupe-pi-cold-find-abort-bin-");
    const argsLogPath = join(binDir, "args.jsonl");

    mkdirSync(join(workdir, "real"), { recursive: true });
    mkdirSync(join(workdir, "links"), { recursive: true });
    for (let i = 0; i < 80; i++) {
      const target = join(workdir, "real", `f${String(i).padStart(3, "0")}.ts`);
      writeFileSync(target, `export const v = ${i};\n`);
      symlinkSync(
        target,
        join(workdir, "links", `l${String(i).padStart(3, "0")}.ts`),
      );
    }

    const mockRg = createMockDirectoryRg(binDir, "mock-rg-cold", argsLogPath);
    const tools = toolsFor(workdir, {
      rgBinary: mockRg,
      readOnly: false,
    });
    const find = getTool(tools, "find_files");
    const write = getTool(tools, "write_file");

    // Start a cold find_files walk and immediately mutate disk via write_file.
    const findPromise = find.execute("cold-find", {
      path: "links",
      pattern: "**/*.never-matches",
    });
    const writeRes = await write.execute("mutate-during-find", {
      path: "mutated.txt",
      content: "changed\n",
    });
    expect(writeRes.isError).toBeFalsy();

    const findRes = await findPromise;
    expect(findRes.isError).toBeFalsy();
    // Either find finished before write_file ran, or onDiskMutation aborted
    // the cold walk and marked the result truncated (never hanging or erroring).
    const out = textOf(findRes);
    expect(out).toMatch(/No files found/);
  });

  it("blocks reading, grepping, and listing .git metadata directly or through in-repo symlinks", async () => {
    const workdir = makeTempDir("loupe-pi-git-read-guard-");
    mkdirSync(join(workdir, ".git"), { recursive: true });
    mkdirSync(join(workdir, ".github", "workflows"), { recursive: true });
    writeFileSync(
      join(workdir, ".git", "config"),
      "[http]\n\textraheader = AUTHORIZATION: basic c2VjcmV0LXRva2Vu\n",
    );
    writeFileSync(join(workdir, ".gitignore"), "dist/\n");
    writeFileSync(
      join(workdir, ".github", "workflows", "ci.yml"),
      "name: ci\n",
    );
    symlinkSync(".git/config", join(workdir, "git-config-link.txt"));
    symlinkSync(".git", join(workdir, "git-dir-link"));

    const tools = toolsFor(workdir, { readOnly: true, rgBinary: null });
    const readFile = getTool(tools, "read_file");
    const readFiles = getTool(tools, "read_files");
    const grepFiles = getTool(tools, "grep_files");
    const findFiles = getTool(tools, "find_files");

    // Direct reads of .git/config and symlinked .git/config are rejected.
    const directRead = await readFile.execute("g1", { path: ".git/config" });
    expect(directRead.isError).toBe(true);
    expect(textOf(directRead)).toMatch(/Refusing to access \.git path/i);
    expect(textOf(directRead)).not.toContain("c2VjcmV0LXRva2Vu");

    const symlinkRead = await readFile.execute("g2", {
      path: "git-config-link.txt",
    });
    expect(symlinkRead.isError).toBe(true);
    expect(textOf(symlinkRead)).toMatch(/Refusing to access \.git path/i);
    expect(textOf(symlinkRead)).not.toContain("c2VjcmV0LXRva2Vu");

    const batchRead = await readFiles.execute("g3", {
      files: [{ path: ".git/config" }, { path: ".gitignore" }],
    });
    expect(textOf(batchRead)).toMatch(/Refusing to access \.git path/i);
    expect(textOf(batchRead)).not.toContain("c2VjcmV0LXRva2Vu");
    expect(textOf(batchRead)).toContain("dist/");

    // Direct grep/find targeting .git or symlink into .git are rejected.
    const directGrep = await grepFiles.execute("g4", {
      path: ".git/config",
      pattern: "extraheader",
    });
    expect(directGrep.isError).toBe(true);
    expect(textOf(directGrep)).toMatch(/Refusing to access \.git path/i);

    const symlinkGrep = await grepFiles.execute("g5", {
      path: "git-config-link.txt",
      pattern: "extraheader",
    });
    expect(symlinkGrep.isError).toBe(true);
    expect(textOf(symlinkGrep)).toMatch(/Refusing to access \.git path/i);

    const directFind = await findFiles.execute("g6", { path: ".git" });
    expect(directFind.isError).toBe(true);
    expect(textOf(directFind)).toMatch(/Refusing to access \.git path/i);

    const symlinkDirFind = await findFiles.execute("g7", {
      path: "git-dir-link",
    });
    expect(symlinkDirFind.isError).toBe(true);
    expect(textOf(symlinkDirFind)).toMatch(/Refusing to access \.git path/i);

    // Whole-repo walks must not follow symlinks into .git/config either.
    const rootGrep = await grepFiles.execute("g8", {
      path: ".",
      pattern: "c2VjcmV0LXRva2Vu",
    });
    expect(rootGrep.isError).toBeFalsy();
    expect(textOf(rootGrep)).toContain("No matches found.");

    const rootFind = await findFiles.execute("g9", { path: "." });
    expect(rootFind.isError).toBeFalsy();
    expect(textOf(rootFind)).not.toContain(".git/config");
    expect(textOf(rootFind)).toContain(".github/workflows/ci.yml");
    expect(textOf(rootFind)).toContain(".gitignore");
  });
});

describe("sensitive-path and gitignore hardening", () => {
  it("classifies credential/key/.git paths as sensitive while allowing safe env templates and source files", () => {
    for (const blocked of [
      ".env",
      "apps/web/.env",
      ".env.local",
      ".env.production",
      ".env.example.local",
      ".envrc",
      ".ENV",
      "certs/server.pem",
      "tls/private.key",
      "keystore/app.p12",
      "keystore/app.pfx",
      ".npmrc",
      "packages/app/.npmrc",
      ".netrc",
      ".pypirc",
      ".git/config",
      "sub/.git/HEAD",
      ".ssh/id_rsa",
      "keys/id_ed25519",
      ".aws/credentials",
      ".aws/config",
      ".kube/config",
      ".docker/config.json",
      ".config/gh/hosts.yml",
      ".config/gcloud/credentials.db",
    ]) {
      expect(isSensitivePath(blocked), `expected blocked: ${blocked}`).toBe(
        true,
      );
    }

    for (const allowed of [
      ".env.example",
      "apps/web/.env.sample",
      ".env.template",
      ".env.local.example",
      ".gitignore",
      "src/app.ts",
      "src/env.ts",
      "src/key-manager.ts",
    ]) {
      expect(isSensitivePath(allowed), `expected allowed: ${allowed}`).toBe(
        false,
      );
    }
  });

  it("blocks reading, searching, listing, and editing sensitive paths across rg and JS fallback while allowing .env.example and source files", async () => {
    const workdir = makeTempDir("loupe-pi-sensitive-");
    mkdirSync(join(workdir, "src"), { recursive: true });
    mkdirSync(join(workdir, "certs"), { recursive: true });
    mkdirSync(join(workdir, ".aws"), { recursive: true });
    mkdirSync(join(workdir, ".ssh"), { recursive: true });

    const needle = "SENSITIVE_HARDENING_MARKER";
    writeFileSync(
      join(workdir, "src", "app.ts"),
      `export const ok = "${needle}";\n`,
    );
    writeFileSync(join(workdir, ".env.example"), `API_KEY=${needle}\n`);
    writeFileSync(join(workdir, ".env"), `API_KEY=${needle}\n`);
    writeFileSync(join(workdir, ".env.local"), `LOCAL_KEY=${needle}\n`);
    writeFileSync(
      join(workdir, ".npmrc"),
      `//registry.npmjs.org/:_authToken=${needle}\n`,
    );
    writeFileSync(join(workdir, "certs", "server.pem"), `${needle}\n`);
    writeFileSync(join(workdir, "certs", "private.key"), `${needle}\n`);
    writeFileSync(
      join(workdir, ".aws", "credentials"),
      `aws_secret=${needle}\n`,
    );
    writeFileSync(join(workdir, ".ssh", "id_rsa"), `${needle}\n`);
    symlinkSync(join(workdir, ".env"), join(workdir, "src", "env-link.txt"));

    for (const [label, rgBinary] of [
      ["default-rg", undefined],
      ["js-fallback", null],
    ] as const) {
      const tools = toolsFor(workdir, { readOnly: false, rgBinary });
      const read = getTool(tools, "read_file");
      const readBatch = getTool(tools, "read_files");
      const grep = getTool(tools, "grep_files");
      const find = getTool(tools, "find_files");
      const write = getTool(tools, "write_file");
      const edit = getTool(tools, "edit_file");

      // Direct read_file refuses sensitive paths and symlinks to them.
      for (const target of [
        ".env",
        ".env.local",
        ".npmrc",
        "certs/server.pem",
        "certs/private.key",
        ".aws/credentials",
        ".ssh/id_rsa",
        "src/env-link.txt",
        ".env.does-not-exist",
      ]) {
        const res = await read.execute(`r-${label}-${target}`, {
          path: target,
        });
        expect(res.isError, `${label} read_file(${target})`).toBe(true);
        expect(textOf(res)).toMatch(/Refusing to read sensitive path/i);
      }

      // Safe files remain readable.
      const okSource = await read.execute(`r-ok-${label}`, {
        path: "src/app.ts",
      });
      expect(okSource.isError).toBeFalsy();
      expect(textOf(okSource)).toContain(needle);

      const okExample = await read.execute(`r-ex-${label}`, {
        path: ".env.example",
      });
      expect(okExample.isError).toBeFalsy();
      expect(textOf(okExample)).toContain(needle);

      // read_files blocks sensitive slice while returning allowed sibling.
      const batchRes = await readBatch.execute(`rb-${label}`, {
        files: [{ path: ".env" }, { path: "src/app.ts" }],
      });
      expect(batchRes.isError).toBeFalsy();
      const batchText = textOf(batchRes);
      expect(batchText).toMatch(/Refusing to read sensitive path/i);
      expect(batchText).toContain("src/app.ts");

      // Direct grep_files and find_files on sensitive targets refuse.
      const directGrep = await grep.execute(`dg-${label}`, {
        path: ".env",
        pattern: needle,
      });
      expect(directGrep.isError).toBe(true);
      expect(textOf(directGrep)).toMatch(/Refusing to search sensitive path/i);

      const directFind = await find.execute(`df-${label}`, {
        path: "certs/server.pem",
      });
      expect(directFind.isError).toBe(true);
      expect(textOf(directFind)).toMatch(/Refusing to list sensitive path/i);

      // Whole-repo grep_files excludes all sensitive files and symlinks to them.
      const repoGrep = await grep.execute(`rg-${label}`, { pattern: needle });
      expect(repoGrep.isError).toBeFalsy();
      const repoGrepText = textOf(repoGrep);
      expect(repoGrepText).toContain("src/app.ts:1:");
      expect(repoGrepText).toContain(".env.example:1:");
      for (const hidden of [
        ".env:",
        ".env.local",
        ".npmrc",
        "server.pem",
        "private.key",
        ".aws/credentials",
        ".ssh/id_rsa",
        "env-link.txt",
      ]) {
        expect(repoGrepText, `${label} grep leaked ${hidden}`).not.toContain(
          hidden,
        );
      }

      // Whole-repo find_files (and explicit positive glob like "*.pem" / ".env*")
      // excludes sensitive files while keeping .env.example and src/app.ts.
      const repoFind = await find.execute(`rf-${label}`, {});
      expect(repoFind.isError).toBeFalsy();
      const listed = textOf(repoFind).split("\n");
      expect(listed).toContain("src/app.ts");
      expect(listed).toContain(".env.example");
      expect(listed).not.toContain(".env");
      expect(listed).not.toContain(".env.local");
      expect(listed).not.toContain(".npmrc");
      expect(listed).not.toContain("certs/server.pem");
      expect(listed).not.toContain("certs/private.key");
      expect(listed).not.toContain(".aws/credentials");
      expect(listed).not.toContain(".ssh/id_rsa");

      const pemFind = await find.execute(`rf-pem-${label}`, {
        pattern: "**/*.pem",
      });
      expect(pemFind.isError).toBeFalsy();
      expect(textOf(pemFind)).toBe("No files found.");

      const envFind = await find.execute(`rf-env-${label}`, {
        pattern: "**/.env*",
      });
      expect(envFind.isError).toBeFalsy();
      expect(textOf(envFind).split("\n")).toEqual([".env.example"]);

      // write_file / edit_file refuse sensitive paths too.
      const writeEnv = await write.execute(`w-${label}`, {
        path: ".env.local",
        content: "X=1\n",
      });
      expect(writeEnv.isError).toBe(true);
      expect(textOf(writeEnv)).toMatch(/Refusing to modify sensitive path/i);

      const editNpmrc = await edit.execute(`e-${label}`, {
        path: ".npmrc",
        oldText: needle,
        newText: "REPLACED",
      });
      expect(editNpmrc.isError).toBe(true);
      expect(textOf(editNpmrc)).toMatch(/Refusing to modify sensitive path/i);
    }
  });

  it("blocks gitignored files across read, grep, find, and git_inspect while allowing tracked files", async () => {
    const repo = makeTempDir("loupe-pi-gitignore-hardening-");
    mkdirSync(join(repo, "src"), { recursive: true });
    mkdirSync(join(repo, "ignored-dir"), { recursive: true });

    const needle = "GITIGNORE_HARDENING_NEEDLE";
    writeFileSync(
      join(repo, ".gitignore"),
      "ignored.log\nignored-dir/\n*.secret.txt\n",
    );
    writeFileSync(
      join(repo, "src", "tracked.ts"),
      `export const v = "${needle}";\n`,
    );
    writeFileSync(
      join(repo, "tracked.secret.txt"),
      `force-tracked ${needle}\n`,
    );
    writeFileSync(join(repo, "ignored.log"), `untracked ${needle}\n`);
    writeFileSync(
      join(repo, "ignored-dir", "notes.txt"),
      `dir-ignored ${needle}\n`,
    );
    writeFileSync(
      join(repo, "untracked.secret.txt"),
      `untracked-secret ${needle}\n`,
    );
    writeFileSync(join(repo, ".env"), `SECRET=${needle}\n`);
    symlinkSync(
      join(repo, "ignored.log"),
      join(repo, "src", "link-to-ignored.txt"),
    );

    expect(spawnSync("git", ["init", "-q"], { cwd: repo }).status).toBe(0);
    spawnSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repo,
    });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: repo });
    spawnSync("git", ["add", ".gitignore", "src/tracked.ts"], { cwd: repo });
    spawnSync("git", ["add", "-f", "tracked.secret.txt"], { cwd: repo });
    spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });
    // Also test .git/info/exclude.
    writeFileSync(join(repo, ".git", "info", "exclude"), "local-only.txt\n");
    writeFileSync(join(repo, "local-only.txt"), `excluded ${needle}\n`);

    for (const [label, rgBinary] of [
      ["default-rg", undefined],
      ["js-fallback", null],
    ] as const) {
      const tools = toolsFor(repo, { rgBinary });
      const read = getTool(tools, "read_file");
      const grep = getTool(tools, "grep_files");
      const find = getTool(tools, "find_files");
      const gitTool = getTool(tools, "git_inspect");

      // Direct read_file blocks gitignored, dir-ignored, excluded, and symlinks to ignored.
      for (const target of [
        "ignored.log",
        "ignored-dir/notes.txt",
        "untracked.secret.txt",
        "local-only.txt",
        "src/link-to-ignored.txt",
      ]) {
        const res = await read.execute(`gi-r-${label}-${target}`, {
          path: target,
        });
        expect(res.isError, `${label} read_file(${target})`).toBe(true);
        expect(textOf(res)).toMatch(/Refusing to read gitignored file/i);
      }

      // .git/config is blocked as sensitive.
      const readGitConfig = await read.execute(`gi-git-${label}`, {
        path: ".git/config",
      });
      expect(readGitConfig.isError).toBe(true);
      expect(textOf(readGitConfig)).toMatch(/Refusing to access \.git path/i);

      // Normal tracked file and force-tracked file matching .gitignore remain readable.
      const readTracked = await read.execute(`gi-ok-${label}`, {
        path: "src/tracked.ts",
      });
      expect(readTracked.isError).toBeFalsy();

      const readForceTracked = await read.execute(`gi-ft-${label}`, {
        path: "tracked.secret.txt",
      });
      expect(readForceTracked.isError).toBeFalsy();
      expect(textOf(readForceTracked)).toContain("force-tracked");

      // Explicit target grep_files and find_files on gitignored files/dirs refuse.
      const grepIgnoredFile = await grep.execute(`gi-gf-${label}`, {
        path: "ignored.log",
        pattern: needle,
      });
      expect(grepIgnoredFile.isError).toBe(true);
      expect(textOf(grepIgnoredFile)).toMatch(/Refusing to search gitignored/i);

      const grepIgnoredDir = await grep.execute(`gi-gd-${label}`, {
        path: "ignored-dir",
        pattern: needle,
      });
      expect(grepIgnoredDir.isError).toBe(true);
      expect(textOf(grepIgnoredDir)).toMatch(/Refusing to search gitignored/i);

      const findIgnoredDir = await find.execute(`gi-fd-${label}`, {
        path: "ignored-dir",
      });
      expect(findIgnoredDir.isError).toBe(true);
      expect(textOf(findIgnoredDir)).toMatch(/Refusing to list gitignored/i);

      // Directory grep_files and find_files (including positive glob "*.log") omit ignored/excluded files.
      const repoGrep = await grep.execute(`gi-all-g-${label}`, {
        pattern: needle,
      });
      expect(repoGrep.isError).toBeFalsy();
      const grepOut = textOf(repoGrep);
      expect(grepOut).toContain("src/tracked.ts:1:");
      for (const hidden of [
        "ignored.log",
        "ignored-dir/notes.txt",
        "untracked.secret.txt",
        "local-only.txt",
        ".env",
      ]) {
        expect(grepOut, `${label} grep leaked ${hidden}`).not.toContain(hidden);
      }

      const findLogs = await find.execute(`gi-all-f-${label}`, {
        pattern: "*.log",
      });
      expect(findLogs.isError).toBeFalsy();
      expect(textOf(findLogs)).toBe("No files found.");

      const findAll = await find.execute(`gi-all-f2-${label}`, {});
      expect(findAll.isError).toBeFalsy();
      const foundList = textOf(findAll).split("\n");
      expect(foundList).toContain("src/tracked.ts");
      expect(foundList).not.toContain("ignored.log");
      expect(foundList).not.toContain("local-only.txt");
      expect(foundList).not.toContain(".env");

      // git_inspect refuses sensitive revision:path and path arguments.
      const gitRevEnv = await gitTool.execute(`gi-git-rev-${label}`, {
        subcommand: "show",
        args: ["HEAD:.env"],
      });
      expect(gitRevEnv.isError).toBe(true);
      expect(textOf(gitRevEnv)).toMatch(/Refusing to inspect sensitive path/i);

      const gitPathEnv = await gitTool.execute(`gi-git-path-${label}`, {
        subcommand: "log",
        paths: [".env"],
      });
      expect(gitPathEnv.isError).toBe(true);
      expect(textOf(gitPathEnv)).toMatch(/Refusing to inspect sensitive path/i);
    }
  });

  it("blocks git_inspect pathspec magic, dot-segment sensitive paths, and glob expansion", async () => {
    const repo = makeTempDir("loupe-pi-git-pathspec-");
    mkdirSync(join(repo, ".aws"), { recursive: true });
    writeFileSync(join(repo, ".env"), "TOP_SECRET=pathspec-magic-leak\n");
    writeFileSync(join(repo, ".aws", "credentials"), "AWS_KEY=dot-segment\n");
    writeFileSync(join(repo, "ok.txt"), "hello\n");

    expect(spawnSync("git", ["init", "-q"], { cwd: repo }).status).toBe(0);
    spawnSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repo,
    });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: repo });
    spawnSync("git", ["add", "-f", ".env", ".aws/credentials", "ok.txt"], {
      cwd: repo,
    });
    spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

    const tools = toolsFor(repo);
    const gitTool = getTool(tools, "git_inspect");

    // Pathspec magic in positional args must be rejected.
    for (const arg of [":(top,literal).env", ":/.env", ":!.env", ":^.env"]) {
      const res = await gitTool.execute(`ps-arg-${arg}`, {
        subcommand: "show",
        args: ["-p", arg],
      });
      expect(res.isError, `arg ${arg}`).toBe(true);
      expect(textOf(res)).toMatch(/Disallowed git pathspec magic/i);
      expect(textOf(res)).not.toContain("pathspec-magic-leak");
    }

    // Pathspec magic in `paths` must also be rejected.
    const resMagicPath = await gitTool.execute("ps-paths-magic", {
      subcommand: "show",
      args: ["-p", "HEAD"],
      paths: [":(top,literal).env"],
    });
    expect(resMagicPath.isError).toBe(true);
    expect(textOf(resMagicPath)).toMatch(/Disallowed git pathspec magic/i);

    // Dot-segment evasion in rev:path must be caught by isSensitivePath.
    const resDotSeg = await gitTool.execute("ps-dot-seg", {
      subcommand: "show",
      args: ["HEAD:.aws/./credentials"],
    });
    expect(resDotSeg.isError).toBe(true);
    expect(textOf(resDotSeg)).toMatch(/Refusing to inspect sensitive path/i);
    expect(textOf(resDotSeg)).not.toContain("AWS_KEY");

    // Wildcard pathspecs are treated literally (--literal-pathspecs) so `.e?v` cannot match `.env`.
    const resGlob = await gitTool.execute("ps-glob", {
      subcommand: "show",
      args: ["-p", "HEAD"],
      paths: [".e?v"],
    });
    expect(textOf(resGlob)).not.toContain("pathspec-magic-leak");
  });

  it("preserves force-tracked files in positive-glob find_files and .git/info/exclude searches", async () => {
    const repo = makeTempDir("loupe-pi-tracked-positive-glob-");
    writeFileSync(join(repo, ".gitignore"), "*.secret.txt\n");
    writeFileSync(join(repo, "tracked.secret.txt"), "FORCE_TRACKED_TOKEN\n");
    writeFileSync(
      join(repo, "untracked.secret.txt"),
      "UNTRACKED_IGNORED_TOKEN\n",
    );
    writeFileSync(join(repo, "tracked.excluded.txt"), "EXCLUDED_TRACKED\n");
    writeFileSync(join(repo, "untracked.excluded.txt"), "EXCLUDED_UNTRACKED\n");

    expect(spawnSync("git", ["init", "-q"], { cwd: repo }).status).toBe(0);
    spawnSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repo,
    });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: repo });
    writeFileSync(join(repo, ".git", "info", "exclude"), "*.excluded.txt\n");
    spawnSync(
      "git",
      ["add", "-f", ".gitignore", "tracked.secret.txt", "tracked.excluded.txt"],
      { cwd: repo },
    );
    spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

    for (const [label, rgBinary] of [
      ["default-rg", undefined],
      ["js-fallback", null],
    ] as const) {
      const tools = toolsFor(repo, { rgBinary });
      const find = getTool(tools, "find_files");
      const grep = getTool(tools, "grep_files");

      // Positive-glob find_files preserves force-tracked file and hides untracked sibling.
      const findSecrets = await find.execute(`pos-glob-secret-${label}`, {
        pattern: "*.secret.txt",
      });
      expect(findSecrets.isError, label).toBeFalsy();
      const secretList = textOf(findSecrets).split("\n");
      expect(secretList, label).toContain("tracked.secret.txt");
      expect(secretList, label).not.toContain("untracked.secret.txt");

      // Same for .git/info/exclude (both positive glob and unscoped grep).
      const findExcluded = await find.execute(`pos-glob-excl-${label}`, {
        pattern: "*.excluded.txt",
      });
      expect(findExcluded.isError, label).toBeFalsy();
      const exclList = textOf(findExcluded).split("\n");
      expect(exclList, label).toContain("tracked.excluded.txt");
      expect(exclList, label).not.toContain("untracked.excluded.txt");

      const grepExcluded = await grep.execute(`grep-excl-${label}`, {
        pattern: "EXCLUDED_",
      });
      expect(grepExcluded.isError, label).toBeFalsy();
      expect(textOf(grepExcluded), label).toContain("tracked.excluded.txt");
      expect(textOf(grepExcluded), label).not.toContain(
        "untracked.excluded.txt",
      );
    }
  });

  it("refuses write_file and edit_file on untracked gitignored paths while allowing tracked files", async () => {
    const repo = makeTempDir("loupe-pi-write-gitignore-");
    writeFileSync(join(repo, ".gitignore"), "ignored.log\nignored-dir/\n");
    writeFileSync(join(repo, "ignored.log"), "secret-log\n");
    writeFileSync(join(repo, "tracked.txt"), "hello world\n");

    expect(spawnSync("git", ["init", "-q"], { cwd: repo }).status).toBe(0);
    spawnSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repo,
    });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: repo });
    spawnSync("git", ["add", ".gitignore", "tracked.txt"], { cwd: repo });
    spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

    const tools = toolsFor(repo, { readOnly: false });
    const write = getTool(tools, "write_file");
    const edit = getTool(tools, "edit_file");

    const writeIgnored = await write.execute("w-gi", {
      path: "ignored-dir/new.txt",
      content: "nope\n",
    });
    expect(writeIgnored.isError).toBe(true);
    expect(textOf(writeIgnored)).toMatch(/Refusing to modify gitignored path/i);

    const editIgnored = await edit.execute("e-gi", {
      path: "ignored.log",
      oldText: "secret-log",
      newText: "changed",
    });
    expect(editIgnored.isError).toBe(true);
    expect(textOf(editIgnored)).toMatch(/Refusing to modify gitignored path/i);

    const editTracked = await edit.execute("e-ok", {
      path: "tracked.txt",
      oldText: "hello",
      newText: "hi",
    });
    expect(editTracked.isError).toBeFalsy();
    expect(textOf(editTracked)).toContain("Updated tracked.txt");
  });

  it("never leaks untracked siblings inside partially tracked ignored directories or symlinks", async () => {
    const repo = makeTempDir("loupe-pi-partial-ignored-dir-");
    mkdirSync(join(repo, "ignored-mix", "sub"), { recursive: true });
    mkdirSync(join(repo, "src"), { recursive: true });

    const needle = "PARTIAL_IGNORED_DIR_NEEDLE";
    writeFileSync(join(repo, ".gitignore"), "ignored-mix/\n");
    writeFileSync(
      join(repo, "ignored-mix", "tracked.ts"),
      `export const tracked = "${needle}";\n`,
    );
    writeFileSync(
      join(repo, "ignored-mix", "untracked.ts"),
      `export const leaked = "${needle}";\n`,
    );
    writeFileSync(
      join(repo, "ignored-mix", "sub", "untracked-nested.ts"),
      `export const leakedNested = "${needle}";\n`,
    );
    writeFileSync(
      join(repo, "src", "main.ts"),
      `export const main = "${needle}";\n`,
    );
    symlinkSync(
      join(repo, "ignored-mix", "tracked.ts"),
      join(repo, "src", "link-tracked.ts"),
    );
    symlinkSync(
      join(repo, "ignored-mix", "untracked.ts"),
      join(repo, "src", "link-untracked.ts"),
    );

    expect(spawnSync("git", ["init", "-q"], { cwd: repo }).status).toBe(0);
    spawnSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repo,
    });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: repo });
    spawnSync(
      "git",
      ["add", "-f", ".gitignore", "src/main.ts", "ignored-mix/tracked.ts"],
      { cwd: repo },
    );
    spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

    for (const [label, rgBinary] of [
      ["default-rg", undefined],
      ["js-fallback", null],
    ] as const) {
      const tools = toolsFor(repo, { rgBinary });
      const read = getTool(tools, "read_file");
      const find = getTool(tools, "find_files");
      const grep = getTool(tools, "grep_files");

      // Untracked sibling is refused on direct read; tracked file is readable.
      const readUntracked = await read.execute(`pm-ru-${label}`, {
        path: "ignored-mix/untracked.ts",
      });
      expect(readUntracked.isError, label).toBe(true);
      const readTracked = await read.execute(`pm-rt-${label}`, {
        path: "ignored-mix/tracked.ts",
      });
      expect(readTracked.isError, label).toBeFalsy();

      // Whole-repo find and grep must never leak untracked siblings (or nested untracked files).
      const findAll = await find.execute(`pm-fa-${label}`, {});
      expect(findAll.isError, label).toBeFalsy();
      const foundAll = textOf(findAll).split("\n");
      expect(foundAll, label).toContain("src/main.ts");
      expect(foundAll, label).toContain("ignored-mix/tracked.ts");
      expect(foundAll, label).not.toContain("ignored-mix/untracked.ts");
      expect(foundAll, label).not.toContain(
        "ignored-mix/sub/untracked-nested.ts",
      );

      const grepAll = await grep.execute(`pm-ga-${label}`, { pattern: needle });
      expect(grepAll.isError, label).toBeFalsy();
      const grepOut = textOf(grepAll);
      expect(grepOut, label).toContain("src/main.ts:1:");
      expect(grepOut, label).toContain("ignored-mix/tracked.ts:1:");
      expect(grepOut, label).not.toContain("untracked.ts");
      expect(grepOut, label).not.toContain("untracked-nested.ts");

      // Scoping directly to the partially tracked ignored directory also omits untracked siblings.
      const findScoped = await find.execute(`pm-fs-${label}`, {
        path: "ignored-mix",
      });
      expect(findScoped.isError, label).toBeFalsy();
      expect(textOf(findScoped).split("\n"), label).toEqual([
        "ignored-mix/tracked.ts",
      ]);

      const grepScoped = await grep.execute(`pm-gs-${label}`, {
        path: "ignored-mix",
        pattern: needle,
      });
      expect(grepScoped.isError, label).toBeFalsy();
      expect(textOf(grepScoped), label).toContain("ignored-mix/tracked.ts:1:");
      expect(textOf(grepScoped), label).not.toContain("untracked.ts");
      expect(textOf(grepScoped), label).not.toContain("untracked-nested.ts");
    }
  });

  it("classifies tracked git submodule directories as tracked in bulk lookup", () => {
    const repo = makeTempDir("loupe-pi-submodule-");
    mkdirSync(join(repo, "src"), { recursive: true });
    mkdirSync(join(repo, "ignored-sub"), { recursive: true });
    mkdirSync(join(repo, "ignored-untracked"), { recursive: true });

    writeFileSync(
      join(repo, ".gitignore"),
      "ignored-sub/\nignored-untracked/\n",
    );
    writeFileSync(join(repo, "src", "app.ts"), "export const ok = true;\n");
    writeFileSync(
      join(repo, "ignored-sub", "mod.ts"),
      "export const sub = 1;\n",
    );
    writeFileSync(
      join(repo, "ignored-untracked", "secret.ts"),
      "export const secret = 1;\n",
    );

    expect(spawnSync("git", ["init", "-q"], { cwd: repo }).status).toBe(0);
    spawnSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repo,
    });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: repo });
    spawnSync("git", ["add", ".gitignore", "src/app.ts"], { cwd: repo });
    spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });
    const headSha = spawnSync("git", ["rev-parse", "HEAD"], {
      cwd: repo,
      encoding: "utf8",
    }).stdout.trim();
    expect(
      spawnSync(
        "git",
        [
          "update-index",
          "--add",
          "--cacheinfo",
          `160000,${headSha},ignored-sub`,
        ],
        { cwd: repo },
      ).status,
    ).toBe(0);

    const lookup = createGitTrackedLookup(repo);
    expect(lookup.isTracked("src", true)).toBe(true);
    expect(lookup.isTracked("src/app.ts", false)).toBe(true);
    expect(lookup.isTracked("ignored-sub", true)).toBe(true);
    expect(lookup.isTracked("ignored-untracked", true)).toBe(false);
    expect(lookup.isTracked("ignored-sub/mod.ts", false)).toBe(false);
  });

  it("enforces repo-root .gitignore rules when workdir is a scoped subdirectory (rg and JS fallback)", async () => {
    const repo = makeTempDir("loupe-pi-scoped-root-gi-");
    const svc = join(repo, "packages", "svc");
    mkdirSync(join(svc, "ignored"), { recursive: true });
    mkdirSync(join(svc, "src"), { recursive: true });

    const needle = "SCOPED_ROOT_GITIGNORE_NEEDLE";
    writeFileSync(join(repo, ".gitignore"), "*.secret.txt\nignored/\n");
    writeFileSync(
      join(svc, "src", "ok.ts"),
      `export const ok = "${needle}";\n`,
    );
    writeFileSync(join(svc, "src", "leak.secret.txt"), `SECRET="${needle}"\n`);
    writeFileSync(
      join(svc, "ignored", "hidden.ts"),
      `export const hidden = "${needle}";\n`,
    );

    expect(spawnSync("git", ["init", "-q"], { cwd: repo }).status).toBe(0);
    spawnSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repo,
    });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: repo });
    spawnSync("git", ["add", ".gitignore", "packages/svc/src/ok.ts"], {
      cwd: repo,
    });
    spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

    for (const [label, rgBinary] of [
      ["default-rg", undefined],
      ["js-fallback", null],
    ] as const) {
      const tools = toolsFor(svc, { rgBinary });
      const find = getTool(tools, "find_files");
      const grep = getTool(tools, "grep_files");
      const read = getTool(tools, "read_file");

      const findRes = await find.execute(`sr-find-${label}`, {});
      expect(findRes.isError, label).toBeFalsy();
      const files = textOf(findRes).split("\n");
      expect(files, label).toContain("src/ok.ts");
      expect(files, label).not.toContain("src/leak.secret.txt");
      expect(files, label).not.toContain("ignored/hidden.ts");

      const grepRes = await grep.execute(`sr-grep-${label}`, {
        pattern: needle,
      });
      expect(grepRes.isError, label).toBeFalsy();
      const out = textOf(grepRes);
      expect(out, label).toContain("src/ok.ts:1:");
      expect(out, label).not.toContain("leak.secret.txt");
      expect(out, label).not.toContain("hidden.ts");

      const readRes = await read.execute(`sr-read-${label}`, {
        path: "src/leak.secret.txt",
      });
      expect(readRes.isError, label).toBe(true);
    }
  });

  it("applies target-ancestor .gitignore rules when walking symlinked directories (rg and JS fallback)", async () => {
    const repo = makeTempDir("loupe-pi-symlink-rules-");
    mkdirSync(join(repo, "z-real", "nested"), { recursive: true });
    mkdirSync(join(repo, "src"), { recursive: true });

    const needle = "SYMLINK_TARGET_GITIGNORE_NEEDLE";
    writeFileSync(join(repo, "z-real", ".gitignore"), "secret.txt\n");
    writeFileSync(
      join(repo, "z-real", "nested", "secret.txt"),
      `SECRET="${needle}"\n`,
    );
    writeFileSync(
      join(repo, "z-real", "nested", "public.ts"),
      `export const pub = "${needle}";\n`,
    );
    writeFileSync(
      join(repo, "src", "main.ts"),
      `export const main = "${needle}";\n`,
    );
    symlinkSync(join(repo, "z-real", "nested"), join(repo, "a-link"));

    expect(spawnSync("git", ["init", "-q"], { cwd: repo }).status).toBe(0);
    spawnSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repo,
    });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: repo });
    spawnSync(
      "git",
      ["add", "z-real/.gitignore", "z-real/nested/public.ts", "src/main.ts"],
      { cwd: repo },
    );
    spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

    for (const [label, rgBinary] of [
      ["default-rg", undefined],
      ["js-fallback", null],
    ] as const) {
      const tools = toolsFor(repo, { rgBinary });
      const find = getTool(tools, "find_files");
      const grep = getTool(tools, "grep_files");

      const findRes = await find.execute(`sl-find-${label}`, {});
      expect(findRes.isError, label).toBeFalsy();
      const files = textOf(findRes).split("\n");
      expect(files, label).toContain("z-real/nested/public.ts");
      expect(files, label).not.toContain("z-real/nested/secret.txt");

      const grepRes = await grep.execute(`sl-grep-${label}`, {
        pattern: needle,
      });
      expect(grepRes.isError, label).toBeFalsy();
      const out = textOf(grepRes);
      expect(out, label).toContain("z-real/nested/public.ts:1:");
      expect(out, label).not.toContain("secret.txt");
    }
  });

  it("redacts sensitive diff sections and raw entries from git_inspect log, show, and diff output", async () => {
    const repo = makeTempDir("loupe-pi-git-history-redact-");
    mkdirSync(join(repo, "src"), { recursive: true });
    mkdirSync(join(repo, "certs"), { recursive: true });

    const envSecret = "ENV_HISTORY_SECRET_VALUE_999";
    const keySecret = "KEY_HISTORY_SECRET_VALUE_888";

    expect(spawnSync("git", ["init", "-q"], { cwd: repo }).status).toBe(0);
    spawnSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repo,
    });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: repo });

    writeFileSync(join(repo, "src", "ok.txt"), "v1\n");
    spawnSync("git", ["add", "src/ok.txt"], { cwd: repo });
    spawnSync("git", ["commit", "-q", "-m", "base"], { cwd: repo });

    writeFileSync(join(repo, ".env"), `TOKEN=${envSecret}   \n`);
    writeFileSync(join(repo, "certs", "server.key"), `${keySecret}\n`);
    writeFileSync(join(repo, "src", "ok.txt"), "v2-safe-change   \n");
    spawnSync("git", ["add", "-f", ".env", "certs/server.key", "src/ok.txt"], {
      cwd: repo,
    });
    spawnSync("git", ["commit", "-q", "-m", "touch both"], { cwd: repo });

    const gitTool = getTool(toolsFor(repo), "git_inspect");

    const logPatch = await gitTool.execute("gh-log-p", {
      subcommand: "log",
      args: ["--all", "-p"],
    });
    expect(logPatch.isError).toBeFalsy();
    expect(textOf(logPatch)).toContain("v2-safe-change");
    expect(textOf(logPatch)).not.toContain(envSecret);
    expect(textOf(logPatch)).not.toContain(keySecret);
    expect(textOf(logPatch)).toContain("[redacted sensitive diff section]");

    const logGraph = await gitTool.execute("gh-log-graph", {
      subcommand: "log",
      args: ["--all", "-p", "--graph"],
    });
    expect(logGraph.isError).toBeFalsy();
    expect(textOf(logGraph)).toContain("v2-safe-change");
    expect(textOf(logGraph)).not.toContain(envSecret);
    expect(textOf(logGraph)).not.toContain(keySecret);

    const showHead = await gitTool.execute("gh-show", {
      subcommand: "show",
      args: ["HEAD"],
    });
    expect(showHead.isError).toBeFalsy();
    expect(textOf(showHead)).toContain("v2-safe-change");
    expect(textOf(showHead)).not.toContain(envSecret);
    expect(textOf(showHead)).not.toContain(keySecret);

    const showRaw = await gitTool.execute("gh-show-raw", {
      subcommand: "show",
      args: ["--raw", "HEAD"],
    });
    expect(showRaw.isError).toBeFalsy();
    expect(textOf(showRaw)).toContain("src/ok.txt");
    expect(textOf(showRaw)).not.toContain("\t.env");
    expect(textOf(showRaw)).not.toContain("certs/server.key");
    expect(textOf(showRaw)).toContain("[redacted sensitive raw entry]");

    const diffRes = await gitTool.execute("gh-diff", {
      subcommand: "diff",
      args: ["HEAD~1..HEAD"],
    });
    expect(diffRes.isError).toBeFalsy();
    expect(textOf(diffRes)).toContain("v2-safe-change");
    expect(textOf(diffRes)).not.toContain(envSecret);
    expect(textOf(diffRes)).not.toContain(keySecret);

    const diffCheck = await gitTool.execute("gh-diff-check", {
      subcommand: "diff",
      args: ["--check", "HEAD~1..HEAD"],
    });
    expect(textOf(diffCheck)).toContain("src/ok.txt:1:");
    expect(textOf(diffCheck)).toContain("v2-safe-change");
    expect(textOf(diffCheck)).not.toContain(envSecret);
    expect(textOf(diffCheck)).not.toContain(".env:1:");
    expect(textOf(diffCheck)).toContain(
      "[redacted sensitive diff check diagnostic]",
    );
  });

  it("rejects bare --color and keeps git_inspect redaction intact when repo config forces color", async () => {
    const repo = makeTempDir("loupe-pi-git-color-redact-");
    mkdirSync(join(repo, "src"), { recursive: true });
    const envSecret = "COLOR_ENV_SECRET_4242";

    expect(spawnSync("git", ["init", "-q"], { cwd: repo }).status).toBe(0);
    spawnSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repo,
    });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: repo });
    spawnSync("git", ["config", "color.ui", "always"], { cwd: repo });
    spawnSync("git", ["config", "color.diff", "always"], { cwd: repo });

    writeFileSync(join(repo, "src", "ok.txt"), "v1\n");
    spawnSync("git", ["add", "src/ok.txt"], { cwd: repo });
    spawnSync("git", ["commit", "-q", "-m", "base"], { cwd: repo });

    writeFileSync(join(repo, ".env"), `TOKEN=${envSecret}   \n`);
    writeFileSync(join(repo, "src", "ok.txt"), "v2-safe-color   \n");
    spawnSync("git", ["add", "-f", ".env", "src/ok.txt"], { cwd: repo });
    spawnSync("git", ["commit", "-q", "-m", "add env and ok"], { cwd: repo });

    const gitTool = getTool(toolsFor(repo), "git_inspect");

    for (const subcommand of ["log", "show", "diff"] as const) {
      const bareColor = await gitTool.execute(`bare-color-${subcommand}`, {
        subcommand,
        args: [
          "--color",
          ...(subcommand === "diff" ? ["HEAD~1..HEAD"] : ["HEAD"]),
        ],
      });
      expect(bareColor.isError).toBe(true);
      expect(textOf(bareColor)).not.toContain(envSecret);
    }

    const logPatch = await gitTool.execute("color-log-p", {
      subcommand: "log",
      args: ["--all", "-p", "--graph"],
    });
    expect(logPatch.isError).toBeFalsy();
    expect(textOf(logPatch)).toContain("v2-safe-color");
    expect(textOf(logPatch)).not.toContain(envSecret);
    expect(textOf(logPatch)).toContain("[redacted sensitive diff section]");

    const showHead = await gitTool.execute("color-show", {
      subcommand: "show",
      args: ["--color=auto", "HEAD"],
    });
    expect(showHead.isError).toBeFalsy();
    expect(textOf(showHead)).toContain("v2-safe-color");
    expect(textOf(showHead)).not.toContain(envSecret);
    expect(textOf(showHead)).toContain("[redacted sensitive diff section]");

    const showRaw = await gitTool.execute("color-show-raw", {
      subcommand: "show",
      args: ["--raw", "HEAD"],
    });
    expect(showRaw.isError).toBeFalsy();
    expect(textOf(showRaw)).toContain("src/ok.txt");
    expect(textOf(showRaw)).not.toContain("\t.env");
    expect(textOf(showRaw)).toContain("[redacted sensitive raw entry]");

    const diffRes = await gitTool.execute("color-diff", {
      subcommand: "diff",
      args: ["HEAD~1..HEAD"],
    });
    expect(diffRes.isError).toBeFalsy();
    expect(textOf(diffRes)).toContain("v2-safe-color");
    expect(textOf(diffRes)).not.toContain(envSecret);
    expect(textOf(diffRes)).toContain("[redacted sensitive diff section]");

    const diffCheck = await gitTool.execute("color-diff-check", {
      subcommand: "diff",
      args: ["--check", "HEAD~1..HEAD"],
    });
    expect(textOf(diffCheck)).toContain("src/ok.txt:1:");
    expect(textOf(diffCheck)).not.toContain(envSecret);
    expect(textOf(diffCheck)).toContain(
      "[redacted sensitive diff check diagnostic]",
    );
  });

  it("redacts diagnostic-shaped source lines in git_inspect diff --check", async () => {
    const repo = makeTempDir("loupe-pi-git-check-diag-shaped-");
    mkdirSync(join(repo, "src"), { recursive: true });
    const envSecret = "TOPSECRET_DIAG_LINE_777";

    expect(spawnSync("git", ["init", "-q"], { cwd: repo }).status).toBe(0);
    spawnSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repo,
    });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: repo });

    writeFileSync(join(repo, "src", "ok.txt"), "v1\n");
    spawnSync("git", ["add", "src/ok.txt"], { cwd: repo });
    spawnSync("git", ["commit", "-q", "-m", "base"], { cwd: repo });

    writeFileSync(join(repo, ".env"), `MESSAGE=foo:1: ${envSecret}   \n\n`);
    writeFileSync(join(repo, "src", "ok.txt"), "v2-safe-check   \n");
    spawnSync("git", ["add", "-f", ".env", "src/ok.txt"], { cwd: repo });
    spawnSync("git", ["commit", "-q", "-m", "diag shaped line"], { cwd: repo });

    const gitTool = getTool(toolsFor(repo), "git_inspect");
    const diffCheck = await gitTool.execute("gh-diff-check-diag-shaped", {
      subcommand: "diff",
      args: ["--check", "HEAD~1..HEAD"],
    });
    expect(textOf(diffCheck)).toContain("src/ok.txt:1:");
    expect(textOf(diffCheck)).toContain("v2-safe-check");
    expect(textOf(diffCheck)).not.toContain(envSecret);
    expect(textOf(diffCheck)).not.toContain("MESSAGE=foo:1:");
    expect(textOf(diffCheck)).not.toContain(".env:1:");
    expect(textOf(diffCheck)).toContain(
      "[redacted sensitive diff check diagnostic]",
    );
  });

  it("enforces gitignore and SKIP_DIRS on dot-dot-prefixed in-jail paths like ..cache/secret.txt", async () => {
    const repo = makeTempDir("loupe-pi-dotdot-gitignore-");
    mkdirSync(join(repo, "..cache"), { recursive: true });
    mkdirSync(join(repo, "..foo", "node_modules"), { recursive: true });

    expect(spawnSync("git", ["init", "-q"], { cwd: repo }).status).toBe(0);
    spawnSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repo,
    });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: repo });

    writeFileSync(join(repo, ".gitignore"), "..cache/\n..secret.txt\n");
    writeFileSync(join(repo, "..cache", "secret.txt"), "DOTDOT_IGNORED_111\n");
    writeFileSync(join(repo, "..secret.txt"), "DOTDOT_IGNORED_222\n");
    writeFileSync(join(repo, "..cache", "tracked.txt"), "DOTDOT_TRACKED_333\n");
    writeFileSync(
      join(repo, "..foo", "node_modules", "dep.ts"),
      "DOTDOT_NODE_MODULES_444\n",
    );
    writeFileSync(join(repo, "ok.ts"), "DOTDOT_PUBLIC_555\n");
    spawnSync(
      "git",
      ["add", "-f", ".gitignore", "..cache/tracked.txt", "ok.ts"],
      { cwd: repo },
    );
    spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

    const writableTools = toolsFor(repo, { readOnly: false });
    const readTool = getTool(writableTools, "read_file");
    const writeTool = getTool(writableTools, "write_file");
    const editTool = getTool(writableTools, "edit_file");

    const readCacheSecret = await readTool.execute("dd-read-1", {
      path: "..cache/secret.txt",
    });
    expect(readCacheSecret.isError).toBe(true);
    expect(textOf(readCacheSecret)).not.toContain("DOTDOT_IGNORED_111");

    const readDotSecret = await readTool.execute("dd-read-2", {
      path: "..secret.txt",
    });
    expect(readDotSecret.isError).toBe(true);
    expect(textOf(readDotSecret)).not.toContain("DOTDOT_IGNORED_222");

    const readTracked = await readTool.execute("dd-read-tracked", {
      path: "..cache/tracked.txt",
    });
    expect(readTracked.isError).toBeFalsy();
    expect(textOf(readTracked)).toContain("DOTDOT_TRACKED_333");

    const writeIgnored = await writeTool.execute("dd-write", {
      path: "..cache/new.txt",
      content: "nope\n",
    });
    expect(writeIgnored.isError).toBe(true);

    const editIgnored = await editTool.execute("dd-edit", {
      path: "..cache/secret.txt",
      oldText: "DOTDOT_IGNORED_111",
      newText: "changed",
    });
    expect(editIgnored.isError).toBe(true);

    for (const forceJs of [false, true]) {
      const tools = toolsFor(repo, {
        readOnly: true,
        ...(forceJs ? { _rgBinForTest: "/nonexistent-rg-bin" } : {}),
      });
      const grepTool = getTool(tools, "grep_files");
      const findTool = getTool(tools, "find_files");

      const grepRes = await grepTool.execute(`dd-grep-${forceJs}`, {
        pattern: "DOTDOT_",
      });
      expect(grepRes.isError).toBeFalsy();
      expect(textOf(grepRes)).toContain("ok.ts");
      expect(textOf(grepRes)).not.toContain("DOTDOT_IGNORED_111");
      expect(textOf(grepRes)).not.toContain("DOTDOT_IGNORED_222");
      expect(textOf(grepRes)).not.toContain("DOTDOT_NODE_MODULES_444");

      const findRes = await findTool.execute(`dd-find-${forceJs}`, {
        pattern: "*",
      });
      expect(findRes.isError).toBeFalsy();
      expect(textOf(findRes)).toContain("ok.ts");
      expect(textOf(findRes)).not.toContain("..cache/secret.txt");
      expect(textOf(findRes)).not.toContain("..secret.txt");
    }
  });
});

describe("per-range toolCallId read-dedup retention", () => {
  it("drops only folded toolCallIds while keeping unrelated cached ranges across same and different files", async () => {
    const workdir = makeTempDir("loupe-pi-tools-provenance-");
    writeFileSync(
      join(workdir, "alpha.ts"),
      Array.from(
        { length: 20 },
        (_, i) => `export const a${i + 1} = ${i + 1};`,
      ).join("\n"),
    );
    writeFileSync(
      join(workdir, "beta.ts"),
      Array.from(
        { length: 10 },
        (_, i) => `export const b${i + 1} = ${i + 1};`,
      ).join("\n"),
    );
    const pendingFolded: string[] = [];
    const tools = toolsFor(workdir, {
      drainFoldedToolCallIds: () => pendingFolded.splice(0),
    });
    const readFile = getTool(tools, "read_file");

    // Read two non-overlapping ranges of alpha.ts and one range of beta.ts.
    await readFile.execute("c1", {
      path: "alpha.ts",
      startLine: 1,
      endLine: 5,
    });
    await readFile.execute("c2", {
      path: "alpha.ts",
      startLine: 6,
      endLine: 10,
    });
    await readFile.execute("c3", { path: "beta.ts", startLine: 1, endLine: 5 });

    // Before any fold, contiguous span 1-10 on alpha.ts is covered by c1 + c2.
    const mergedHit = textOf(
      await readFile.execute("c-merged", {
        path: "alpha.ts",
        startLine: 1,
        endLine: 10,
      }),
    );
    expect(mergedHit).toContain("[unchanged; already read earlier");

    // Fold ONLY c1: alpha.ts:1-5 must be served fresh, while alpha.ts:6-10 and
    // beta.ts:1-5 remain cached!
    pendingFolded.push("c1");

    const alpha1 = textOf(
      await readFile.execute("c4", {
        path: "alpha.ts",
        startLine: 1,
        endLine: 5,
      }),
    );
    expect(alpha1).toContain("1: export const a1 = 1;");
    expect(alpha1).not.toContain("[unchanged; already read earlier");

    const alpha2 = textOf(
      await readFile.execute("c5", {
        path: "alpha.ts",
        startLine: 6,
        endLine: 10,
      }),
    );
    expect(alpha2).toContain("[unchanged; already read earlier");

    const beta1 = textOf(
      await readFile.execute("c6", {
        path: "beta.ts",
        startLine: 1,
        endLine: 5,
      }),
    );
    expect(beta1).toContain("[unchanged; already read earlier");

    // Reusing a drained toolCallId ("c1") after drain must stay cached on next read.
    const reused = textOf(
      await readFile.execute("c1", {
        path: "alpha.ts",
        startLine: 11,
        endLine: 15,
      }),
    );
    expect(reused).toContain("11: export const a11 = 11;");
    const reusedHit = textOf(
      await readFile.execute("c7", {
        path: "alpha.ts",
        startLine: 11,
        endLine: 15,
      }),
    );
    expect(reusedHit).toContain("[unchanged; already read earlier");
  });

  it("drops only the folded read_files batch ranges and preserves file-hash invalidation", async () => {
    const workdir = makeTempDir("loupe-pi-tools-batch-prov-");
    writeFileSync(join(workdir, "f1.ts"), "export const f1 = 1;\n");
    writeFileSync(join(workdir, "f2.ts"), "export const f2 = 2;\n");
    writeFileSync(join(workdir, "f3.ts"), "export const f3 = 3;\n");

    const pendingFolded: string[] = [];
    const tools = toolsFor(workdir, {
      drainFoldedToolCallIds: () => pendingFolded.splice(0),
    });
    const readFile = getTool(tools, "read_file");
    const readFiles = getTool(tools, "read_files");

    await readFiles.execute("batch-1", {
      files: [{ path: "f1.ts" }, { path: "f2.ts" }],
    });
    await readFile.execute("single-3", { path: "f3.ts" });

    // Fold batch-1 only: f1 and f2 are evicted, f3 stays cached.
    pendingFolded.push("batch-1");
    expect(
      textOf(await readFile.execute("r1", { path: "f1.ts" })),
    ).not.toContain("[unchanged; already read earlier");
    expect(
      textOf(await readFile.execute("r2", { path: "f2.ts" })),
    ).not.toContain("[unchanged; already read earlier");
    expect(textOf(await readFile.execute("r3", { path: "f3.ts" }))).toContain(
      "[unchanged; already read earlier",
    );

    // Modifying f3 on disk still invalidates its cached range even without folding.
    writeFileSync(join(workdir, "f3.ts"), "export const f3 = 300;\n");
    const afterEdit = textOf(await readFile.execute("r4", { path: "f3.ts" }));
    expect(afterEdit).toContain("export const f3 = 300;");
    expect(afterEdit).not.toContain("[unchanged; already read earlier");
  });
});

describe("pi-tools security hardening (PR-head .gitignore bypass and git_inspect rev:path)", () => {
  it("refuses untracked files in immutable PR snapshots even when PR head removes or negates .gitignore rules", async () => {
    const repo = makeTempDir("loupe-pi-gitignore-bypass-");
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, ".gitignore"), "local-ops-notes.txt\n");
    writeFileSync(
      join(repo, "src", "app.ts"),
      "export const TRACKED_MARKER = 1;\n",
    );
    const git = (args: string[]) =>
      spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
    expect(git(["init"]).status).toBe(0);
    expect(git(["config", "user.email", "test@example.com"]).status).toBe(0);
    expect(git(["config", "user.name", "Test"]).status).toBe(0);
    expect(git(["add", ".gitignore", "src/app.ts"]).status).toBe(0);
    expect(git(["commit", "-m", "init"]).status).toBe(0);

    // Attacker PR removes/negates the ignore rule in .gitignore on PR head.
    writeFileSync(join(repo, ".gitignore"), "!local-ops-notes.txt\n");
    expect(git(["add", ".gitignore"]).status).toBe(0);
    expect(git(["commit", "-m", "pr: negate gitignore"]).status).toBe(0);

    // Operator checkout contains an untracked local file not on isSensitivePath.
    writeFileSync(
      join(repo, "local-ops-notes.txt"),
      "UNTRACKED_LOCAL_SECRET_42\n",
    );

    const snapshotTools = toolsFor(repo, {
      readOnly: true,
      immutableSnapshot: true,
    });
    const readFile = getTool(snapshotTools, "read_file");
    const grepFiles = getTool(snapshotTools, "grep_files");
    const findFiles = getTool(snapshotTools, "find_files");

    // Tracked files remain readable and searchable.
    const trackedRead = await readFile.execute("t1", { path: "src/app.ts" });
    expect(trackedRead.isError).toBeFalsy();
    expect(textOf(trackedRead)).toContain("TRACKED_MARKER");

    // Untracked local file is refused by read_file, grep_files (native rg and fallback), and find_files.
    const untrackedRead = await readFile.execute("u1", {
      path: "local-ops-notes.txt",
    });
    expect(untrackedRead.isError).toBe(true);
    expect(textOf(untrackedRead)).toMatch(/untracked/i);

    const grepDir = await grepFiles.execute("u2", {
      pattern: "UNTRACKED_LOCAL_SECRET_42",
    });
    expect(textOf(grepDir)).not.toContain("UNTRACKED_LOCAL_SECRET_42");
    expect(textOf(grepDir)).not.toContain("local-ops-notes.txt");

    const grepDirect = await grepFiles.execute("u3", {
      path: "local-ops-notes.txt",
      pattern: "UNTRACKED_LOCAL_SECRET_42",
    });
    expect(grepDirect.isError).toBe(true);
    expect(textOf(grepDirect)).not.toContain("UNTRACKED_LOCAL_SECRET_42");

    const findRes = await findFiles.execute("u4", {});
    expect(textOf(findRes)).toContain("src/app.ts");
    expect(textOf(findRes)).not.toContain("local-ops-notes.txt");

    // Fallback walker (rgBinary: null) enforces the exact same tracked-only rule.
    const fallbackTools = toolsFor(repo, {
      readOnly: true,
      immutableSnapshot: true,
      rgBinary: null,
    });
    const fbGrep = await getTool(fallbackTools, "grep_files").execute("u5", {
      pattern: "UNTRACKED_LOCAL_SECRET_42",
    });
    expect(textOf(fbGrep)).not.toContain("UNTRACKED_LOCAL_SECRET_42");
    const fbFind = await getTool(fallbackTools, "find_files").execute("u6", {});
    expect(textOf(fbFind)).toContain("src/app.ts");
    expect(textOf(fbFind)).not.toContain("local-ops-notes.txt");

    // On POSIX, an untracked file containing a literal backslash (`src\app.ts`)
    // must NOT masquerade as tracked `src/app.ts`.
    if (process.platform !== "win32") {
      writeFileSync(join(repo, "src\\app.ts"), "BACKSLASH_UNTRACKED_SECRET\n");
      const bsRead = await readFile.execute("u7", { path: "src\\app.ts" });
      expect(bsRead.isError).toBe(true);
      expect(textOf(bsRead)).not.toContain("BACKSLASH_UNTRACKED_SECRET");
      const bsGrep = await grepFiles.execute("u8", {
        pattern: "BACKSLASH_UNTRACKED_SECRET",
      });
      expect(textOf(bsGrep)).not.toContain("BACKSLASH_UNTRACKED_SECRET");
    }
  });

  it("rejects git_inspect rev:path expressions with ^{...}/@{...} and bare blob OIDs targeting committed .env secrets", async () => {
    const repo = makeTempDir("loupe-pi-git-inspect-revpath-");
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(
      join(repo, ".env"),
      "SECRET_TOKEN=committed-env-secret-999\n",
    );
    writeFileSync(join(repo, "src", "ok.ts"), "export const ok = true;\n");
    const git = (args: string[]) =>
      spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
    expect(git(["init"]).status).toBe(0);
    expect(git(["config", "user.email", "test@example.com"]).status).toBe(0);
    expect(git(["config", "user.name", "Test"]).status).toBe(0);
    expect(git(["add", ".env", "src/ok.ts"]).status).toBe(0);
    expect(git(["commit", "-m", "initial commit"]).status).toBe(0);

    const blobOidRes = git(["rev-parse", "HEAD:.env"]);
    expect(blobOidRes.status).toBe(0);
    const envBlobOid = blobOidRes.stdout.trim();
    const okBlobOidRes = git(["rev-parse", "HEAD:src/ok.ts"]);
    expect(okBlobOidRes.status).toBe(0);
    const okBlobOid = okBlobOidRes.stdout.trim();
    expect(
      git([
        "tag",
        "-a",
        "secret-blob-tag",
        "-m",
        "tag pointing to blob",
        envBlobOid,
      ]).status,
    ).toBe(0);

    const tools = toolsFor(repo, { readOnly: true });
    const gitInspect = getTool(tools, "git_inspect");

    // Bypass attempts with ^{...}, @{...}, ./ prefix, bare blob OID, and annotated tag to blob must fail closed.
    for (const badArg of [
      "HEAD^{/:*}:.env",
      "HEAD@{2026-01-01 00:00:00}:.env",
      "HEAD^{tree}:.env",
      "HEAD:./.env",
      envBlobOid,
      "secret-blob-tag",
    ]) {
      const res = await gitInspect.execute(`bad-${badArg}`, {
        subcommand: "show",
        args: [badArg],
      });
      expect(res.isError).toBe(true);
      expect(textOf(res)).not.toContain("committed-env-secret-999");
    }

    // `git diff <blob1> <blob2>` and mixed `rev:path..blob` ranges must also refuse bare blob operands.
    const diffBlobRes = await gitInspect.execute("bad-diff-blob", {
      subcommand: "diff",
      args: [okBlobOid, envBlobOid],
    });
    expect(diffBlobRes.isError).toBe(true);
    expect(textOf(diffBlobRes)).not.toContain("committed-env-secret-999");

    const mixedRangeRes = await gitInspect.execute("bad-diff-mixed-range", {
      subcommand: "diff",
      args: [`HEAD:src/ok.ts..${envBlobOid}`],
    });
    expect(mixedRangeRes.isError).toBe(true);
    expect(textOf(mixedRangeRes)).not.toContain("committed-env-secret-999");

    // Pre-aborted signal cancels git_inspect before running object probes.
    const ac = new AbortController();
    ac.abort();
    const abortedRes = await gitInspect.execute(
      "aborted-inspect",
      { subcommand: "show", args: ["HEAD"] },
      ac.signal,
    );
    expect(abortedRes.isError).toBe(true);
    expect(textOf(abortedRes)).toContain("aborted");

    // Legitimate non-sensitive rev:path remains allowed.
    const okRes = await gitInspect.execute("ok-show", {
      subcommand: "show",
      args: ["HEAD:src/ok.ts"],
    });
    expect(okRes.isError).toBeFalsy();
    expect(textOf(okRes)).toContain("export const ok = true;");
  });
});

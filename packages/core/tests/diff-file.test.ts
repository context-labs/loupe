import type * as fs from "node:fs";
import { existsSync } from "node:fs";
import { dirname } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

// Fault injection: delegate to the real fs unless a failure is armed.
const faults = vi.hoisted(() => ({ write: 0, rm: 0, made: [] as string[] }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof fs>();
  return {
    ...real,
    mkdtempSync: ((...args: Parameters<typeof real.mkdtempSync>) => {
      const dir = real.mkdtempSync(...args);
      faults.made.push(String(dir));
      return dir;
    }) as typeof real.mkdtempSync,
    writeFileSync: ((...args: Parameters<typeof real.writeFileSync>) => {
      if (faults.write > 0) {
        faults.write -= 1;
        throw new Error("ENOSPC: injected write failure");
      }
      return real.writeFileSync(...args);
    }) as typeof real.writeFileSync,
    rmSync: ((...args: Parameters<typeof real.rmSync>) => {
      if (faults.rm > 0) {
        faults.rm -= 1;
        throw new Error("EBUSY: injected unlink failure");
      }
      return real.rmSync(...args);
    }) as typeof real.rmSync,
  };
});

const { acquireDiffFile, createReviewRunCache } = await import("../src/index");

const logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};
const files = [{ path: "a.ts", patch: "@@ -1 +1 @@\n-old\n+new" }];

afterEach(() => {
  faults.write = 0;
  faults.rm = 0;
});

describe("pr.diff temp dir lifecycle", () => {
  it("removes the fresh temp dir when writing pr.diff fails (shared and private)", () => {
    faults.made.length = 0;
    const runCache = createReviewRunCache();
    faults.write = 1;
    expect(() => acquireDiffFile(files, logger as never, runCache)).toThrow(
      /ENOSPC/,
    );
    expect(runCache.diffFiles!.size).toBe(0);
    faults.write = 1;
    expect(() => acquireDiffFile(files, logger as never)).toThrow(/ENOSPC/);
    expect(faults.made).toHaveLength(2);
    expect(faults.made.filter((d) => existsSync(d))).toEqual([]);
  });

  it("retries a failed release unlink in dispose() instead of forgetting the dir", () => {
    const runCache = createReviewRunCache();
    const lease = acquireDiffFile(files, logger as never, runCache);
    faults.rm = 1;
    lease.release();
    expect(existsSync(lease.path)).toBe(true);
    expect([...runCache.pendingDiffCleanup!]).toEqual([lease.path]);

    // A failing dispose keeps tracking it; the next one removes it.
    faults.rm = 1;
    runCache.dispose!();
    expect(existsSync(lease.path)).toBe(true);
    expect(runCache.pendingDiffCleanup!.size).toBe(1);
    runCache.dispose!();
    expect(existsSync(dirname(lease.path))).toBe(false);
    expect(runCache.pendingDiffCleanup!.size).toBe(0);
  });

  it("retries a failed idle-entry unlink from dispose() on the next dispose()", () => {
    const runCache = createReviewRunCache();
    const lease = acquireDiffFile(files, logger as never, runCache);
    lease.release();
    expect(existsSync(lease.path)).toBe(false);

    const next = acquireDiffFile(files, logger as never, runCache);
    // Simulate an idle entry left by a racing release path.
    const entry = [...runCache.diffFiles!.values()][0]!;
    entry.refs = 0;
    // dispose() retries pending dirs in the same pass, so fail both attempts.
    faults.rm = 2;
    runCache.dispose!();
    expect(existsSync(next.path)).toBe(true);
    expect(runCache.pendingDiffCleanup!.has(next.path)).toBe(true);
    runCache.dispose!();
    expect(existsSync(dirname(next.path))).toBe(false);
  });
});

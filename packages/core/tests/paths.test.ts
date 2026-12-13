import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { resolveWithin } from "../src/paths";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop() as string, { recursive: true, force: true });
  }
});

describe("resolveWithin", () => {
  it("resolves valid relative and in-root absolute paths", () => {
    const root = makeTempDir("loupe-paths-root-");
    mkdirSync(join(root, "sub"), { recursive: true });
    writeFileSync(join(root, "sub", "file.txt"), "ok", "utf8");

    expect(resolveWithin(root, "sub/file.txt")).toBe(
      join(root, "sub", "file.txt"),
    );
    expect(resolveWithin(root, join(root, "sub", "file.txt"))).toBe(
      join(root, "sub", "file.txt"),
    );
    expect(resolveWithin(root, "sub/new-file.txt")).toBe(
      join(root, "sub", "new-file.txt"),
    );
  });

  it("handles filesystem root without double-separator bugs", () => {
    const root = makeTempDir("loupe-paths-fsroot-");
    expect(resolveWithin("/", root)).toBe(root);
  });

  it("rejects parent traversal, outside absolute paths, and null bytes", () => {
    const root = makeTempDir("loupe-paths-root-");
    const outside = makeTempDir("loupe-paths-out-");

    expect(() => resolveWithin(root, "../escape")).toThrow(
      /escapes the workspace root/,
    );
    expect(() => resolveWithin(root, outside)).toThrow(
      /escapes the workspace root/,
    );
    expect(() => resolveWithin(root, "sub/file\0.txt")).toThrow(
      /escapes the workspace root/,
    );
    expect(() => resolveWithin(`${root}\0`, "sub/file.txt")).toThrow(
      /escapes the workspace root/,
    );
  });

  it("rejects direct symlinks, symlinked ancestor directories, and dangling symlinks pointing outside root", () => {
    const root = makeTempDir("loupe-paths-root-");
    const outside = makeTempDir("loupe-paths-out-");
    const outsideFile = join(outside, "secret.txt");
    writeFileSync(outsideFile, "secret", "utf8");

    symlinkSync(outsideFile, join(root, "direct-link.txt"));
    symlinkSync(outside, join(root, "linked-dir"));
    symlinkSync(join(outside, "missing.txt"), join(root, "dangling.txt"));

    expect(() => resolveWithin(root, "direct-link.txt")).toThrow(
      /escapes the workspace root/,
    );
    expect(() => resolveWithin(root, "linked-dir/secret.txt")).toThrow(
      /escapes the workspace root/,
    );
    expect(() =>
      resolveWithin(root, "linked-dir/nonexistent/child.txt"),
    ).toThrow(/escapes the workspace root/);
    expect(() => resolveWithin(root, "dangling.txt")).toThrow(
      /escapes the workspace root/,
    );
  });

  it("rejects dangling symlinks traversing intermediate symlinked ancestors outside root", () => {
    const root = makeTempDir("loupe-paths-root-");
    const outside = makeTempDir("loupe-paths-out-");

    symlinkSync(outside, join(root, "second"));
    symlinkSync("second/child.json", join(root, "first"));

    expect(() => resolveWithin(root, "first")).toThrow(
      /escapes the workspace root/,
    );
  });

  it("fails closed when symlink hop depth is exhausted or cyclic", () => {
    const root = makeTempDir("loupe-paths-root-");
    const outside = makeTempDir("loupe-paths-out-");

    for (let i = 0; i < 41; i += 1) {
      const target = i === 40 ? join(outside, "missing.json") : `hop${i + 1}`;
      symlinkSync(target, join(root, `hop${i}`));
    }
    symlinkSync("loop-b", join(root, "loop-a"));
    symlinkSync("loop-a", join(root, "loop-b"));

    expect(() => resolveWithin(root, "hop0")).toThrow(
      /escapes the workspace root/,
    );
    expect(() => resolveWithin(root, "loop-a")).toThrow(
      /escapes the workspace root/,
    );
  });

  it("accepts valid internal dangling symlinks when root itself is a symlink", () => {
    const parent = makeTempDir("loupe-paths-alias-");
    const realRoot = join(parent, "realRoot");
    const alias = join(parent, "alias");
    mkdirSync(realRoot, { recursive: true });
    symlinkSync(realRoot, alias);
    symlinkSync(join(alias, "new.json"), join(realRoot, "dang"));

    expect(resolveWithin(alias, "dang")).toBe(join(alias, "dang"));
  });

  it("accepts canonical absolute paths inside a symlinked root while rejecting escapes", () => {
    const parent = makeTempDir("loupe-paths-canonical-");
    const realRoot = join(parent, "realRoot");
    const sub = join(realRoot, "pkg");
    const outside = join(parent, "outside");
    const alias = join(parent, "alias");
    mkdirSync(sub, { recursive: true });
    mkdirSync(outside, { recursive: true });
    symlinkSync(realRoot, alias);
    symlinkSync(outside, join(realRoot, "escape-link"));

    expect(resolveWithin(alias, realRoot)).toBe(realpathSync(realRoot));
    expect(resolveWithin(alias, sub)).toBe(realpathSync(sub));
    expect(() => resolveWithin(alias, outside)).toThrow(
      /escapes the workspace root/,
    );
    expect(() =>
      resolveWithin(alias, join(realRoot, "escape-link", "secret.txt")),
    ).toThrow(/escapes the workspace root/);
    expect(() => resolveWithin(alias, "../realRoot/pkg")).toThrow(
      /escapes the workspace root/,
    );
  });

  it.skipIf(sep !== "/")(
    "rejects POSIX symlink filenames containing literal backslashes pointing outside root",
    () => {
      const root = makeTempDir("loupe-paths-backslash-root-");
      const outside = makeTempDir("loupe-paths-backslash-out-");
      const outsideFile = join(outside, "secret.txt");
      writeFileSync(outsideFile, "secret", "utf8");

      symlinkSync(outsideFile, join(root, "a\\b"));

      expect(() => resolveWithin(root, "a\\b")).toThrow(
        /escapes the workspace root/,
      );
    },
  );
});

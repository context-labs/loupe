import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Logger } from "@loupe/logger";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_MAX_SKILL_CHARS,
  DEFAULT_MAX_SKILLS_TOTAL_CHARS,
  loadSkills,
} from "../src/index";

const warn = vi.fn();
const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn,
  error: vi.fn(),
  child: vi.fn(),
} as unknown as Logger;

const tmpDirs: string[] = [];

function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "loupe-skills-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop() as string, { recursive: true, force: true });
  }
  vi.clearAllMocks();
});

describe("loadSkills — containment and basename guards", () => {
  it("refuses a non-SKILL.md basename and never returns its content", () => {
    const workdir = workspace();
    mkdirSync(join(workdir, ".git"));
    writeFileSync(join(workdir, ".git", "config"), "token = secret");

    const out = loadSkills(workdir, [".git/config"], logger);

    expect(out).toEqual([]);
    expect(warn).toHaveBeenCalled();
  });

  it("refuses a SKILL.md that symlinks outside the workspace", () => {
    const workdir = workspace();
    const outside = workspace();
    writeFileSync(join(outside, "secret.md"), "escaped content");
    mkdirSync(join(workdir, "skills", "evil"), { recursive: true });
    symlinkSync(
      join(outside, "secret.md"),
      join(workdir, "skills", "evil", "SKILL.md"),
    );

    const out = loadSkills(workdir, ["skills/evil"], logger);

    expect(out).toEqual([]);
    expect(warn).toHaveBeenCalled();
  });

  it("loads a legit in-tree skill directory", () => {
    const workdir = workspace();
    mkdirSync(join(workdir, "skills", "foo"), { recursive: true });
    writeFileSync(join(workdir, "skills", "foo", "SKILL.md"), "# Foo skill");

    const out = loadSkills(workdir, ["skills/foo"], logger);

    expect(out).toEqual(["# Foo skill"]);
  });

  it("caps individual skills at per-skill budget and total loaded skills at total budget", () => {
    expect(DEFAULT_MAX_SKILL_CHARS).toBe(12_000);
    expect(DEFAULT_MAX_SKILLS_TOTAL_CHARS).toBe(48_000);

    const workdir = workspace();
    for (const name of ["a", "b", "c", "d", "e"]) {
      mkdirSync(join(workdir, "skills", name), { recursive: true });
      writeFileSync(
        join(workdir, "skills", name, "SKILL.md"),
        `# Skill ${name}\n${name.repeat(20_000)}`,
      );
    }

    const out = loadSkills(
      workdir,
      ["skills/a", "skills/b", "skills/c", "skills/d", "skills/e"],
      logger,
    );

    expect(out).toHaveLength(4);
    for (const doc of out) {
      expect(doc.length).toBeLessThanOrEqual(DEFAULT_MAX_SKILL_CHARS);
      expect(doc).toContain("... (truncated to skill budget)");
    }
    const total = out.reduce((sum, doc) => sum + doc.length, 0);
    expect(total).toBeLessThanOrEqual(DEFAULT_MAX_SKILLS_TOTAL_CHARS);
    expect(warn).toHaveBeenCalled();

    // Custom tight total cap stops cleanly without exceeding maxTotalChars.
    const tight = loadSkills(workdir, ["skills/a", "skills/b"], logger, {
      maxSkillChars: 500,
      maxTotalChars: 600,
    });
    expect(tight).toHaveLength(2);
    expect(tight[0]?.length).toBeLessThanOrEqual(500);
    expect(tight.reduce((sum, doc) => sum + doc.length, 0)).toBeLessThanOrEqual(
      600,
    );
  });
});

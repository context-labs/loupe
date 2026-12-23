import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { program } from "../src/cli";
import { reviewPullRequest } from "../src/run";

vi.mock(import("@loupe/core"), async (importOriginal) => ({
  ...(await importOriginal()),
  fetchPullContext: vi.fn().mockRejectedValue(new Error("offline")),
}));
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

  const review = async (flag: string, path: string) => {
    await program.parseAsync(
      ["review", "acme/app#1", "--no-agentic", "--workdir", repo, flag, path],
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
});

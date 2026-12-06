import { spawnSync } from "node:child_process";

const GIT_TIMEOUT_MS = 15_000;

/**
 * Extract a normalized `owner/repo` slug from a GitHub HTTPS or SSH remote URL.
 * Returns `undefined` for non-GitHub URLs.
 */
export function parseGitHubRepoSlug(remoteUrl: string): string | undefined {
  const trimmed = remoteUrl.trim();
  const match =
    /^(?:https?:\/\/(?:[^/@]+@)?|ssh:\/\/git@|git@)github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(
      trimmed,
    );
  if (!match?.[1] || !match[2]) return undefined;
  return `${match[1].toLowerCase()}/${match[2].toLowerCase()}`;
}

export type LocalCheckoutCheckInput = {
  readonly workdir: string;
  readonly owner: string;
  readonly repo: string;
  readonly pullNumber: number;
  readonly expectedHeadSha: string;
  readonly expectedHeadRef?: string;
};

/**
 * Verify that `workdir` is a git checkout for `owner/repo` at `expectedHeadSha`.
 * Prevents `loupe fix owner/repo#123` from generating or applying patches against
 * an unrelated repo, branch, or stale commit.
 */
export function assertLocalCheckoutMatchesPr(
  input: LocalCheckoutCheckInput,
): void {
  const headRes = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: input.workdir,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
  });
  if (headRes.status !== 0) {
    throw new Error(
      `Refusing to fix ${input.owner}/${input.repo}#${input.pullNumber}: "${input.workdir}" is not a valid git checkout (${(headRes.stderr ?? "").trim() || "git rev-parse HEAD failed"}).`,
    );
  }
  const localHead = (headRes.stdout ?? "").trim();

  const expectedSlug = `${input.owner}/${input.repo}`.toLowerCase();
  const remoteRes = spawnSync("git", ["remote", "-v"], {
    cwd: input.workdir,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
  });
  if (remoteRes.status === 0 && remoteRes.stdout.trim().length > 0) {
    const slugs = new Set<string>();
    for (const line of remoteRes.stdout.split(/\r?\n/)) {
      const parts = line.trim().split(/\s+/);
      const url = parts[1];
      if (!url) continue;
      const slug = parseGitHubRepoSlug(url);
      if (slug) slugs.add(slug);
    }
    if (slugs.size > 0 && !slugs.has(expectedSlug)) {
      throw new Error(
        `Refusing to fix ${input.owner}/${input.repo}#${input.pullNumber} against "${input.workdir}": local git remotes (${[...slugs].join(", ")}) do not match ${input.owner}/${input.repo}.`,
      );
    }
  }

  if (localHead !== input.expectedHeadSha) {
    const refNote = input.expectedHeadRef ? ` (${input.expectedHeadRef})` : "";
    throw new Error(
      `Refusing to fix ${input.owner}/${input.repo}#${input.pullNumber}: local HEAD (${localHead.slice(0, 12)}) does not match PR head ${input.expectedHeadSha.slice(0, 12)}${refNote}. Check out the PR head revision before running loupe fix.`,
    );
  }
}

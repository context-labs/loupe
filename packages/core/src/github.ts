import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";

import { Octokit } from "@octokit/rest";
import { z } from "zod";

import type { Logger } from "@loupe/logger";

import type { DiffFile } from "./diff";
import {
  anchorLabel,
  severityRank,
  type Finding,
  type FindingProof,
  type Note,
  type ReviewOutput,
} from "./types";

export type PullRef = {
  readonly owner: string;
  readonly repo: string;
  readonly pull_number: number;
};

// Cap every paginated fetch. A fork PR can inflate files/comments/reviews
// without limit, turning each run into a self-DoS (GitHub API + inference-token
// cost scale with attacker input). 20 pages × 100 per page = 2000 items is well
// past any real PR; beyond it we stop walking.
// ponytail: hard cap, not adaptive — a 2000+ item PR is not a case worth tuning.
const MAX_PAGES = 20;

/** octokit.paginate map callback that stops after MAX_PAGES. One counter per call. */
function capPages<T>(): (response: { data: T[] }, done: () => void) => T[] {
  let pages = 0;
  return (response, done) => {
    if (++pages >= MAX_PAGES) done();
    return response.data;
  };
}

export type PullContext = {
  readonly title: string;
  readonly description: string;
  readonly files: readonly DiffFile[];
  /** The PR head commit SHA (what this review is of). */
  readonly headSha: string;
  /** Every file path that exists at `head` (the full PR file list). */
  readonly headPaths: ReadonlySet<string>;
};

/**
 * Octokit's default logger prints request warnings (like the expected 404s from
 * probing for optional convention docs) straight to the console. Route them all
 * through our logger at debug so they don't clutter info-level output.
 */
export function makeOctokit(token: string, logger: Logger): Octokit {
  return new Octokit({
    auth: token,
    log: {
      debug: (m) => logger.debug(m),
      info: (m) => logger.debug(m),
      warn: (m) => logger.debug(m),
      error: (m) => logger.debug(m),
    },
  });
}

/** Fetch PR metadata and the changed files (with patches) in one place. */
export async function fetchPullContext(
  octokit: Octokit,
  ref: PullRef,
): Promise<PullContext> {
  const { data: pr } = await octokit.pulls.get(ref);
  const files = await octokit.paginate(
    octokit.pulls.listFiles,
    { ...ref, per_page: 100 },
    capPages(),
  );
  return {
    title: pr.title,
    description: pr.body ?? "",
    files: files.map((f) => ({ path: f.filename, patch: f.patch })),
    headSha: pr.head.sha,
    headPaths: new Set(files.map((f) => f.filename)),
  };
}

/**
 * Why a pre-publish review was skipped. The PR can change state between the
 * start of a run and the moment loupe is ready to post; re-reading it right
 * before publishing catches a merge, close, or head move that happened while
 * inference was running. See issue #39.
 */
export type SkipReason = "merged" | "closed" | "head-moved";

/** A pre-publish freshness check result: either publishable, or why not. */
export type PublishCheck =
  | { readonly publishable: true }
  | { readonly publishable: false; readonly reason: SkipReason };

/**
 * Re-read the pull request right before publishing and decide whether it is
 * still safe to post findings onto it. The review runs for minutes and the PR
 * can merge, close, or receive a new push in that window; posting onto a dead
 * diff reads as the author ignoring the tool when they never had a chance.
 *
 * `reviewedHeadSha` is the head SHA the review was computed against (captured
 * at the start of the run). A different current head means the findings are
 * anchored to a commit the branch has moved past, so they are not published.
 */
export async function checkPublishable(
  octokit: Octokit,
  ref: PullRef,
  reviewedHeadSha: string,
): Promise<PublishCheck> {
  const { data: pr } = await octokit.pulls.get(ref);
  if (pr.merged) return { publishable: false, reason: "merged" };
  if (pr.state === "closed") return { publishable: false, reason: "closed" };
  if (pr.head.sha !== reviewedHeadSha) {
    return { publishable: false, reason: "head-moved" };
  }
  return { publishable: true };
}

/**
 * Re-read the pull request and report whether it is still open (not merged, not
 * closed). Used to gate writes that carry findings but are not anchored to a
 * specific head — the combined summary — where a head move is already handled
 * per reviewer (`checkPublishable`) and the only fatal state is the PR being
 * gone. Comparing heads here would need a run-start anchor that can race the
 * reviewers' own fetches and falsely skip a summary whose inline comments are
 * valid on the current head, so this check deliberately ignores the head.
 */
export async function checkPrOpen(
  octokit: Octokit,
  ref: PullRef,
): Promise<
  | { readonly open: true }
  | { readonly open: false; readonly reason: "merged" | "closed" }
> {
  const { data: pr } = await octokit.pulls.get(ref);
  if (pr.merged) return { open: false, reason: "merged" };
  if (pr.state === "closed") return { open: false, reason: "closed" };
  return { open: true };
}

/** Login the workflow token posts as when `GET /user` is unavailable to it. */
const ACTIONS_BOT_LOGIN = "github-actions[bot]";
const selfLogins = new WeakMap<Octokit, Promise<string>>();

/**
 * The login loupe's own comments and reviews carry. A PAT or app user token
 * answers `GET /user`; the default Actions token cannot, and posts as
 * github-actions[bot]. Marker text alone is not proof of authorship: a human
 * quoting loupe output carries the marker too, so every "is this mine" check
 * pairs the marker with this login.
 */
export function getSelfLogin(octokit: Octokit): Promise<string> {
  let cached = selfLogins.get(octokit);
  if (!cached) {
    cached = octokit.users
      .getAuthenticated()
      .then((r) => r.data.login)
      .catch(() => ACTIONS_BOT_LOGIN);
    selfLogins.set(octokit, cached);
  }
  return cached;
}

/**
 * Shared PR comment/review history fetched once per orchestrator run so
 * concurrent reviewers avoid N redundant paginated `listComments` /
 * `listReviews` walks during incremental `getLastReviewed` lookups.
 */
export type PullHistory = {
  readonly self: string;
  readonly issueComments: readonly {
    readonly user?: { readonly login?: string } | null;
    readonly body?: string | null;
  }[];
  /** Lazily loaded only when a reviewer has no marker in issue comments. */
  reviews?: Promise<
    readonly {
      readonly user?: { readonly login?: string } | null;
      readonly body?: string | null;
    }[]
  >;
};

export async function fetchPullHistory(
  octokit: Octokit,
  ref: PullRef,
): Promise<PullHistory> {
  const [self, issueComments] = await Promise.all([
    getSelfLogin(octokit),
    listIssueComments(octokit, ref),
  ]);
  return { self, issueComments };
}

/**
 * What we know about this reviewer's previous review of the PR. `unknown`
 * means the lookup itself failed, which is different from "no prior review":
 * the caller must then do a full review without touching prior comments.
 */
export type LastReviewed =
  | { readonly unknown: false; readonly sha?: string }
  | { readonly unknown: true; readonly reason: string };

/**
 * The head SHA this reviewer last reviewed, read from its persistent summary
 * comment. Legacy review-body markers remain a fallback for existing PRs.
 */
export async function getLastReviewed(
  octokit: Octokit,
  ref: PullRef,
  reviewerName: string | undefined,
  prefetchedHistory?: PullHistory,
): Promise<LastReviewed> {
  try {
    const self = prefetchedHistory?.self ?? (await getSelfLogin(octokit));
    const comments = prefetchedHistory
      ? [...prefetchedHistory.issueComments]
      : await listIssueComments(octokit, ref);
    for (const comment of comments.reverse()) {
      if (comment.user?.login !== self) continue;
      const sha = shaFromMarker(
        comment.body,
        summaryMarkerPrefix(reviewerName),
      );
      if (sha) return { unknown: false, sha };
    }

    let reviews: readonly {
      readonly user?: { readonly login?: string } | null;
      readonly body?: string | null;
    }[];
    if (prefetchedHistory) {
      prefetchedHistory.reviews ??= octokit.paginate(
        octokit.pulls.listReviews,
        { ...ref, per_page: 100 },
        capPages(),
      );
      reviews = [...(await prefetchedHistory.reviews)];
    } else {
      reviews = await octokit.paginate(
        octokit.pulls.listReviews,
        { ...ref, per_page: 100 },
        capPages(),
      );
    }
    for (const review of [...reviews].reverse()) {
      if (review.user?.login !== self) continue;
      const sha = shaFromMarker(review.body, markerPrefix(reviewerName));
      if (sha) return { unknown: false, sha };
    }
  } catch (err) {
    return {
      unknown: true,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
  return { unknown: false };
}

/** Post a top-level PR comment (used for chat replies). Returns the comment id. */
export async function postIssueComment(
  octokit: Octokit,
  ref: PullRef,
  body: string,
): Promise<number> {
  const { data } = await octokit.issues.createComment({
    owner: ref.owner,
    repo: ref.repo,
    issue_number: ref.pull_number,
    body,
  });
  return data.id;
}

/** Replace the body of a top-level PR comment (e.g. turn an "On it" ack into its result). */
export async function updateIssueComment(
  octokit: Octokit,
  ref: PullRef,
  commentId: number,
  body: string,
): Promise<void> {
  await octokit.issues.updateComment({
    owner: ref.owner,
    repo: ref.repo,
    comment_id: commentId,
    body,
  });
}

/** GitHub's compare endpoint lists at most this many files; at the cap the list may be incomplete. */
const COMPARE_FILE_CAP = 300;
const GIT_SHA_RE = /^[0-9a-f]{7,40}$/i;
const GIT_FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const GIT_COMPARE_TIMEOUT_MS = 30_000;

/**
 * Compute the exact set of paths whose content differs between `base` and
 * `head` using local git, bypassing GitHub's 300-file REST compare cap.
 * Fetches missing commits shallowly (`--depth=1`) when `base`/`head` are full
 * 40-char SHAs; returns `undefined` if `cwd` is not a git repo or either commit
 * cannot be resolved locally.
 */
export function changedFilesBetweenViaGit(
  cwd: string,
  base: string,
  head: string,
  pullNumber?: number,
  token?: string,
): Set<string> | undefined {
  if (!existsSync(cwd) || !GIT_SHA_RE.test(base) || !GIT_SHA_RE.test(head)) {
    return undefined;
  }
  const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  const runGit = (args: readonly string[]) =>
    spawnSync("git", args, {
      cwd,
      env: gitEnv,
      encoding: "utf8",
      timeout: GIT_COMPARE_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
    });
  if (runGit(["rev-parse", "--git-dir"]).status !== 0) return undefined;

  // Use ephemeral per-host HTTP Basic auth when `token` is provided so
  // checkouts created with `persist-credentials: false` can still fetch
  // missing commits on private repos.
  const fetchArgs = (refSpec: string): readonly string[] =>
    token
      ? [
          "-c",
          "http.https://github.com/.extraheader=",
          "-c",
          `http.https://github.com/.extraheader=Authorization: Basic ${Buffer.from(
            `x-access-token:${token}`,
          ).toString("base64")}`,
          "fetch",
          "--depth=1",
          "--no-tags",
          "origin",
          refSpec,
        ]
      : ["fetch", "--depth=1", "--no-tags", "origin", refSpec];

  const ensureCommit = (sha: string, fallbackRef?: string): boolean => {
    if (runGit(["cat-file", "-e", `${sha}^{commit}`]).status === 0) return true;
    if (GIT_FULL_SHA_RE.test(sha)) {
      runGit(fetchArgs(sha));
      if (runGit(["cat-file", "-e", `${sha}^{commit}`]).status === 0) {
        return true;
      }
    }
    if (fallbackRef) {
      runGit(fetchArgs(fallbackRef));
      if (runGit(["cat-file", "-e", `${sha}^{commit}`]).status === 0) {
        return true;
      }
    }
    return false;
  };

  if (
    !ensureCommit(base) ||
    !ensureCommit(head, pullNumber ? `pull/${pullNumber}/head` : undefined)
  ) {
    return undefined;
  }
  const diff = runGit([
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
    base,
    head,
  ]);
  if (diff.status !== 0 || diff.error) return undefined;
  return new Set(diff.stdout.split("\0").filter(Boolean));
}

/**
 * Files changed between two commits (the incremental-review delta). When
 * GitHub's REST compare hits its 300-file cap (common after merging a busy
 * base branch into a PR), falls back to local `git diff --name-only` when a
 * checkout is available. Throws if neither source can produce a complete list,
 * because a silently truncated delta would drop files from the review and
 * advance the reviewed SHA past them.
 *
 * Renamed files need no special handling here: threads stranded at a vanished
 * old path are swept by `snapshotPriorComments` (via `headPaths`), which covers
 * renames, delete+add rewrites, deletions, and full reviews alike.
 */
export async function changedFilesBetween(
  octokit: Octokit,
  ref: PullRef,
  base: string,
  head: string,
  opts?: {
    readonly workdir?: string;
    readonly token?: string;
    readonly logger?: Logger;
  },
): Promise<Set<string>> {
  let files: readonly { readonly filename: string }[] | undefined;
  let compareErr: unknown;
  try {
    const { data } = await octokit.repos.compareCommits({
      owner: ref.owner,
      repo: ref.repo,
      base,
      head,
    });
    files = data.files ?? [];
  } catch (err) {
    compareErr = err;
  }
  if (compareErr !== undefined || (files && files.length >= COMPARE_FILE_CAP)) {
    const gitDelta = opts?.workdir
      ? changedFilesBetweenViaGit(
          opts.workdir,
          base,
          head,
          ref.pull_number,
          opts.token,
        )
      : undefined;
    if (gitDelta) {
      opts?.logger?.info(
        compareErr !== undefined
          ? "GitHub compare failed; computed incremental delta via local git"
          : "GitHub compare hit 300-file cap; computed incremental delta via local git",
        {
          base: base.slice(0, 7),
          head: head.slice(0, 7),
          changedFiles: gitDelta.size,
        },
      );
      return gitDelta;
    }
    if (compareErr !== undefined) {
      throw compareErr;
    }
    throw new Error(
      `compare ${base.slice(0, 7)}..${head.slice(0, 7)} returned ${files?.length ?? COMPARE_FILE_CAP} files (GitHub cap); delta may be incomplete`,
    );
  }
  return new Set((files ?? []).map((f) => f.filename));
}

/**
 * Fetch the target repo's own convention docs at the PR head, in priority
 * order. Concatenated so the reviewer enforces the repo's actual rules rather
 * than a vendored copy. Missing files are skipped silently.
 */
export type Conventions = {
  /** Concatenated doc bodies for the prompt. */
  readonly text: string;
  /** Which requested paths actually resolved to a file at the PR head. */
  readonly found: readonly string[];
};

/**
 * Fetch convention documents (e.g. CLAUDE.md, AGENTS.md) at the PR head commit.
 * Paths are fetched in parallel while preserving input order, and duplicate
 * documents (such as `CLAUDE.md -> AGENTS.md` symlinks, which GitHub's content
 * API resolves to identical file content under distinct blob SHAs) are
 * deduplicated by trimmed content hash so the system prompt is never inflated
 * with identical copies.
 */
export async function fetchConventions(
  octokit: Octokit,
  ref: PullRef,
  paths: readonly string[],
  headSha?: string,
): Promise<Conventions> {
  const sha = headSha ?? (await octokit.pulls.get(ref)).data.head.sha;
  const fetched = await Promise.all(
    paths.map(async (path) => {
      try {
        const { data } = await octokit.repos.getContent({
          owner: ref.owner,
          repo: ref.repo,
          path,
          ref: sha,
        });
        if ("content" in data && data.type === "file") {
          const text = Buffer.from(data.content, "base64").toString("utf8");
          return { path, text };
        }
      } catch {
        // file not present at head — skip
      }
      return undefined;
    }),
  );
  const parts: string[] = [];
  const found: string[] = [];
  const seenContent = new Set<string>();
  for (const item of fetched) {
    if (!item) continue;
    const normalized = item.text.trim();
    if (!normalized) continue;
    const digest = createHash("sha256").update(normalized).digest("hex");
    if (seenContent.has(digest)) continue;
    seenContent.add(digest);
    parts.push(`# ${item.path}\n\n${item.text}`);
    found.push(item.path);
  }
  return { text: parts.join("\n\n---\n\n"), found };
}

/** Per-reviewer marker prefixes for inline findings and the persistent summary. */
function markerPrefix(reviewerName: string | undefined): string {
  return `<!-- loupe:${reviewerName ?? "default"} `;
}

/** Parse only inline-finding markers, never summary markers. */
function parseFindingMarker(
  body: string,
): { reviewer: string; sha: string } | undefined {
  const match =
    /<!-- loupe:(?!summary:)([^\s]+) sha=([0-9a-f]{7,40}) -->\s*$/.exec(body);
  const reviewer = match?.[1];
  const sha = match?.[2];
  return reviewer && sha ? { reviewer, sha } : undefined;
}
function summaryMarkerPrefix(reviewerName: string | undefined): string {
  return `<!-- loupe:summary:${reviewerName ?? "default"} `;
}
const COMBINED_SUMMARY_MARKER = "<!-- loupe:summary:combined -->";
function makeMarker(reviewerName: string | undefined, sha: string): string {
  return `${markerPrefix(reviewerName)}sha=${sha} -->`;
}
function makeSummaryMarker(
  reviewerName: string | undefined,
  sha: string,
): string {
  return `${summaryMarkerPrefix(reviewerName)}sha=${sha} -->`;
}
function shaFromMarker(
  body: string | null | undefined,
  prefix: string,
): string | undefined {
  if (!body) return undefined;
  // A comment body can carry attacker text that quotes our marker prefix (e.g.
  // laundered into a finding), so take the LAST occurrence — loupe appends its
  // authentic marker last — and require a full 40-char SHA. An abbreviation
  // would let a forged early marker win a positional parse and suppress reviews.
  const start = body.lastIndexOf(prefix);
  if (start < 0) return undefined;
  return /sha=([0-9a-f]{40})\s*-->/.exec(body.slice(start))?.[1];
}

async function listIssueComments(octokit: Octokit, ref: PullRef) {
  return octokit.paginate(
    octokit.issues.listComments,
    {
      owner: ref.owner,
      repo: ref.repo,
      issue_number: ref.pull_number,
      per_page: 100,
    },
    capPages(),
  );
}

/** What to do with this reviewer's inline comments from a previous run. */
export type PriorComments = "resolve" | "delete" | "keep";

/** Prior loupe comments selected for cleanup, captured before the new review posts. */
type PriorSnapshot = {
  readonly commentIds: readonly number[];
  readonly threadIds: readonly string[];
};

const EMPTY_SNAPSHOT: PriorSnapshot = { commentIds: [], threadIds: [] };

export type ThreadReply = {
  readonly author: string;
  readonly body: string;
};

export type OpenLoupeFinding = {
  readonly reviewer: string;
  readonly path: string;
  readonly line?: number;
  readonly body: string;
  readonly sha: string;
  readonly url?: string;
  /** Follow-up replies from other participants on this thread (captured on resolved threads). */
  readonly replies?: readonly ThreadReply[];
  /** Login of the actor who resolved the thread (present on human-resolved threads). */
  readonly resolvedBy?: string;
};

type ReviewThreadsPage = {
  repository: {
    pullRequest: {
      reviewThreads: {
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
        nodes: ReadonlyArray<{
          id: string;
          path: string;
          line: number | null;
          isResolved: boolean;
          resolvedBy?: { login: string } | null;
          viewerCanResolve: boolean;
          comments: {
            nodes: ReadonlyArray<{
              body: string;
              url: string;
              author: { login: string } | null;
              replyTo: { id: string } | null;
            } | null>;
          };
        } | null>;
      };
    };
  };
};

const REVIEW_THREADS_QUERY = `
query LoupeReviewThreads($owner: String!, $repo: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          path
          line
          isResolved
          resolvedBy { login }
          viewerCanResolve
          comments(first: 10) {
            nodes { body url author { login } replyTo { id } }
          }
        }
      }
    }
  }
}`;

function stripBotSuffix(login: string): string {
  return login.toLowerCase().replace(/\[bot\]$/, "");
}

/** True when `login` identifies the same actor as `self` (accounting for GraphQL omitting `[bot]`). */
export function isSameActor(
  login: string | null | undefined,
  self: string,
): boolean {
  if (!login) return false;
  if (login.toLowerCase() === self.toLowerCase()) return true;
  const loginIsBot = /\[bot\]$/i.test(login);
  const selfIsBot = /\[bot\]$/i.test(self);
  if (loginIsBot !== selfIsBot) {
    return stripBotSuffix(login) === stripBotSuffix(self);
  }
  return false;
}

/** True when a login belongs to a GitHub App / Actions bot rather than a human user. */
export function isBotLogin(login: string): boolean {
  const lower = login.toLowerCase();
  return lower.endsWith("[bot]") || lower === "github-actions";
}

/**
 * True when a review thread's `resolvedBy.login` represents an attributable
 * human reviewer (not null/missing, not loupe's own token `self`, and not
 * any GitHub App / Actions bot).
 */
export function isHumanResolver(
  resolvedByLogin: string | null | undefined,
  self: string,
): boolean {
  if (!resolvedByLogin) return false;
  if (isSameActor(resolvedByLogin, self)) return false;
  if (isBotLogin(resolvedByLogin)) return false;
  return true;
}

/**
 * Strip top-level GitHub committable `suggestion` fenced blocks (3+ backticks)
 * without touching nested example fences inside wider Markdown code blocks.
 */
function stripSuggestionBlocks(body: string): string {
  const lines = body.split(/\r?\n/);
  const out: string[] = [];
  let openFenceChar: "`" | "~" | null = null;
  let openFenceLen = 0;
  let skippingSuggestion = false;

  for (const line of lines) {
    if (openFenceChar === null) {
      const open = /^[ \t]{0,3}(`{3,}|~{3,})([^\r\n]*)$/.exec(line);
      if (open && open[1]) {
        const fenceChar = open[1][0] as "`" | "~";
        const fenceLen = open[1].length;
        const info = (open[2] ?? "").trim().toLowerCase();
        // CommonMark: backtick info strings cannot contain backticks.
        if (fenceChar === "`" && info.includes("`")) {
          out.push(line);
          continue;
        }
        openFenceChar = fenceChar;
        openFenceLen = fenceLen;
        if (fenceChar === "`" && info === "suggestion") {
          skippingSuggestion = true;
          continue;
        }
        out.push(line);
        continue;
      }
      out.push(line);
      continue;
    }

    const closeRe =
      openFenceChar === "`"
        ? /^[ \t]{0,3}(`{3,})[ \t]*$/
        : /^[ \t]{0,3}(~{3,})[ \t]*$/;
    const close = closeRe.exec(line);
    if (close && close[1] && close[1].length >= openFenceLen) {
      const wasSkipping = skippingSuggestion;
      openFenceChar = null;
      openFenceLen = 0;
      skippingSuggestion = false;
      if (!wasSkipping) out.push(line);
      continue;
    }

    if (!skippingSuggestion) {
      out.push(line);
    }
  }

  return out.join("\n");
}

/** Strip Loupe collapsible verified-repro proof blocks before body normalization. */
function stripProofBlocks(body: string): string {
  return body.replace(
    /<details>\s*<summary>Verified repro \(<code>[\s\S]*?<\/code>\)<\/summary>[\s\S]*?<\/details>/gi,
    "",
  );
}

/** Normalize a finding body by stripping suggestion/proof blocks, markers, severity/title header, and excess whitespace. */
export function normalizeFindingBody(body: string): string {
  return stripSuggestionBlocks(stripProofBlocks(body))
    .replace(/<!--[^]*?-->/g, " ")
    .replace(
      /^\s*####\s+\S+\s+[^\n]+\r?\n<sub>\*\*[a-z]+\*\*(?:\s*·\s*`[^`]+`)?<\/sub>\s*/i,
      "",
    )
    .replace(/^\s*\S*\s*\*\*[a-z]+\*\*(?:\s*·\s*`[^`]+`)?\s*/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * Normalized identity of a finding, for matching the same finding across runs:
 * its path plus its body with the `emoji **severity**` prefix, loupe markers,
 * and whitespace/case stripped. A new finding (`f.body`, no prefix) and the
 * posted form of the same finding (`🔴 **blocker** …`) collapse to one key.
 */
export function dismissalKey(path: string, body: string): string {
  return `${path}\0${normalizeFindingBody(body)}`;
}

/** Shared walker over this PR's loupe-authored review threads, selecting either
 * the resolved or the unresolved ones. */
async function listLoupeFindingsByResolution(
  octokit: Octokit,
  ref: PullRef,
  resolved: boolean,
  reviewers?: ReadonlySet<string>,
): Promise<OpenLoupeFinding[]> {
  const self = await getSelfLogin(octokit);
  const findings: OpenLoupeFinding[] = [];
  let after: string | null = null;
  let pages = 0;
  do {
    const page: ReviewThreadsPage = await octokit.graphql(
      REVIEW_THREADS_QUERY,
      {
        owner: ref.owner,
        repo: ref.repo,
        number: ref.pull_number,
        after,
      },
    );
    const conn = page.repository.pullRequest.reviewThreads;
    for (const thread of conn.nodes) {
      if (!thread || thread.isResolved !== resolved) continue;
      // Only human-resolved threads count as dismissals. Threads auto-resolved
      // by loupe's own cleanup (`cleanupPriorComments` / `cleanupStrandedThreads`),
      // another bot, or an unattributed actor (`resolvedBy == null`) must never
      // suppress future findings or bias reviewer prompts.
      const resolvedBy = thread.resolvedBy?.login;
      if (resolved && !isHumanResolver(resolvedBy, self)) continue;
      const root = thread.comments.nodes[0];
      const authoredBySelf = isSameActor(root?.author?.login, self);
      if (!root || root.replyTo || !authoredBySelf) continue;
      const marker = parseFindingMarker(root.body);
      if (!marker) continue;
      if (reviewers && !reviewers.has(marker.reviewer)) continue;
      const body = root.body
        .replace(
          /\n\n<!-- loupe:(?!summary:)[^\s]+ sha=[0-9a-f]{7,40} -->\s*$/,
          "",
        )
        .trim();
      const replies: ThreadReply[] = [];
      for (const c of thread.comments.nodes.slice(1)) {
        if (!c) continue;
        const author = c.author?.login ?? "unknown";
        if (isSameActor(author, self)) continue;
        const text = c.body.replace(/\s+/g, " ").trim().slice(0, 400);
        if (text) replies.push({ author, body: text });
      }
      findings.push({
        reviewer: marker.reviewer,
        path: thread.path,
        ...(thread.line === null ? {} : { line: thread.line }),
        body,
        sha: marker.sha,
        ...(root.url ? { url: root.url } : {}),
        ...(replies.length > 0 ? { replies } : {}),
        ...(resolved && resolvedBy ? { resolvedBy } : {}),
      });
    }
    after = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
  } while (after && ++pages < MAX_PAGES);
  return findings.sort(
    (a, b) =>
      a.path.localeCompare(b.path) ||
      (a.line ?? 0) - (b.line ?? 0) ||
      a.reviewer.localeCompare(b.reviewer),
  );
}

/** List unresolved findings across configured reviewers, including findings
 * retained by incremental reviews from an earlier head. */
export function listOpenLoupeFindings(
  octokit: Octokit,
  ref: PullRef,
  _headSha: string,
  reviewers?: ReadonlySet<string>,
): Promise<OpenLoupeFinding[]> {
  return listLoupeFindingsByResolution(octokit, ref, false, reviewers);
}

/** List findings whose thread a human has RESOLVED — i.e. dismissed as not-a-bug
 * or already fixed. These are the signal for not re-raising the same finding. */
export function listResolvedLoupeFindings(
  octokit: Octokit,
  ref: PullRef,
  reviewers?: ReadonlySet<string>,
): Promise<OpenLoupeFinding[]> {
  return listLoupeFindingsByResolution(octokit, ref, true, reviewers);
}

const RESOLVE_THREAD_MUTATION = `
mutation LoupeResolveThread($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) { thread { id isResolved } }
}`;

/**
 * Take a point-in-time snapshot of this reviewer's prior comments eligible for
 * cleanup, so re-reviews replace rather than duplicate. Only comments posted
 * under loupe's own login with this reviewer's marker qualify; a human quoting
 * the marker is left alone. `scope` selects which paths are eligible:
 * `undefined` = every such comment, otherwise only those paths. Runs BEFORE
 * the new review posts so the snapshot can never include the replacements.
 * Best-effort: a failed lookup selects nothing and warns.
 */
async function snapshotPriorComments(
  octokit: Octokit,
  ref: PullRef,
  reviewerName: string | undefined,
  policy: PriorComments,
  logger: Logger,
  scope?: (path: string) => boolean,
): Promise<PriorSnapshot> {
  if (policy === "keep") return EMPTY_SNAPSHOT;
  const prefix = markerPrefix(reviewerName);
  try {
    const self = await getSelfLogin(octokit);
    if (policy === "delete") {
      const comments = await octokit.paginate(
        octokit.pulls.listReviewComments,
        {
          owner: ref.owner,
          repo: ref.repo,
          pull_number: ref.pull_number,
          per_page: 100,
        },
        capPages(),
      );
      return {
        commentIds: comments
          .filter(
            (c) =>
              c.user?.login === self &&
              c.body.includes(prefix) &&
              (!scope || (c.path !== undefined && scope(c.path))),
          )
          .map((c) => c.id),
        threadIds: [],
      };
    }
    const threadIds: string[] = [];
    let after: string | null = null;
    let pages = 0;
    do {
      const page: ReviewThreadsPage = await octokit.graphql(
        REVIEW_THREADS_QUERY,
        {
          owner: ref.owner,
          repo: ref.repo,
          number: ref.pull_number,
          after,
        },
      );
      const conn = page.repository.pullRequest.reviewThreads;
      for (const t of conn.nodes) {
        if (!t || t.isResolved || (scope && !scope(t.path))) continue;
        const root = t.comments.nodes[0];
        if (!root || root.replyTo || !isSameActor(root.author?.login, self)) {
          continue;
        }
        if (!root.body.includes(prefix)) continue;
        if (!t.viewerCanResolve) {
          logger.warn("Cannot resolve a prior loupe thread; leaving it open", {
            thread: t.id,
            path: t.path,
          });
          continue;
        }
        threadIds.push(t.id);
      }
      after = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
    } while (after && ++pages < MAX_PAGES);
    return { commentIds: [], threadIds };
  } catch (err) {
    logger.warn(
      "Could not look up prior loupe comments; leaving them in place",
      {
        error: err instanceof Error ? err.message : String(err),
      },
    );
    return EMPTY_SNAPSHOT;
  }
}

/**
 * Apply the cleanup policy to a snapshot taken before posting. Each deletion
 * or resolution fails independently; a failure never blocks the others and
 * never touches anything outside the snapshot.
 */
async function cleanupPriorComments(
  octokit: Octokit,
  ref: PullRef,
  snapshot: PriorSnapshot,
  logger: Logger,
): Promise<void> {
  for (const id of snapshot.commentIds) {
    try {
      await octokit.pulls.deleteReviewComment({
        owner: ref.owner,
        repo: ref.repo,
        comment_id: id,
      });
    } catch (err) {
      logger.warn("Could not delete a prior loupe comment", {
        comment: id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  for (const threadId of snapshot.threadIds) {
    try {
      await octokit.graphql(RESOLVE_THREAD_MUTATION, { threadId });
    } catch (err) {
      logger.warn("Could not resolve a prior loupe thread", {
        thread: threadId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  const n = snapshot.commentIds.length + snapshot.threadIds.length;
  if (n > 0) logger.debug("Cleaned up prior loupe comments", { count: n });
}

const SEV_EMOJI: Record<Finding["severity"], string> = {
  blocker: "🔴",
  warning: "🟡",
  nit: "🔵",
};

const SEV_LABEL: Record<Finding["severity"], string> = {
  blocker: "Blocker",
  warning: "Warning",
  nit: "Nit",
};

function codeFence(content: string): string {
  let maxRun = 0;
  for (const match of content.matchAll(/`+/g)) {
    if (match[0].length > maxRun) maxRun = match[0].length;
  }
  return "`".repeat(Math.max(3, maxRun + 1));
}

function stripLoupeMarkers(text: string): string {
  return text
    .replace(/<!--\s*loupe:[\s\S]*?-->/gi, "")
    .replace(/<!--\s*loupe:/gi, "");
}

/** Format a GitHub committable suggestion block using a fence wider than any backtick run inside it. */
export function formatSuggestionBlock(suggestion: string): string {
  const fence = codeFence(suggestion);
  return `${fence}suggestion\n${suggestion}\n${fence}`;
}

/** Format a collapsible verified-repro proof block with escaped summary HTML, safe fences, and stripped loupe markers. */
export function formatProofBlock(proof: FindingProof): string {
  const cleanCmd = stripLoupeMarkers(proof.command)
    .replace(/\r?\n/g, " ")
    .trim();
  const cleanOut = stripLoupeMarkers(proof.output).trim();
  if (!cleanCmd || !cleanOut) return "";
  const fence = codeFence(cleanOut);
  return [
    "<details>",
    `<summary>Verified repro (<code>${escapeHtmlText(cleanCmd)}</code>)</summary>`,
    "",
    `${fence}text`,
    cleanOut,
    fence,
    "",
    "</details>",
  ].join("\n");
}

/** Format an inline PR review comment with a scannable title, severity badge, optional suggestion and proof blocks, and reviewer tag. */
export function formatInlineComment(
  finding: Finding,
  reviewerName: string | undefined,
  tag: string,
): string {
  const emoji = SEV_EMOJI[finding.severity];
  const label = SEV_LABEL[finding.severity];
  const reviewerChip = reviewerName ? ` · \`${reviewerName}\`` : "";
  const body = finding.body.trim();
  const suggestionBlock =
    finding.suggestion !== undefined
      ? `\n\n${formatSuggestionBlock(finding.suggestion)}`
      : "";
  const formattedProof =
    finding.proof !== undefined ? formatProofBlock(finding.proof) : "";
  const proofBlock = formattedProof ? `\n\n${formattedProof}` : "";
  const cleanTitle = finding.title?.replace(/\r?\n/g, " ").trim();
  if (cleanTitle) {
    return `#### ${emoji} ${cleanTitle}\n<sub>**${label}**${reviewerChip}</sub>\n\n${body}${suggestionBlock}${proofBlock}\n\n${tag}`;
  }
  return `${emoji} **${label}**${reviewerChip}\n\n${body}${suggestionBlock}${proofBlock}\n\n${tag}`;
}

/**
 * How the run went, beyond the findings themselves. Rendered into the summary
 * so a degraded review (fallback, unverified, lossy parse) is visible on the PR
 * instead of only in the Actions log.
 */
export type ReviewDiagnostics = {
  /** How the review was produced: with tools, one-shot by design, or one-shot because the agentic run failed. */
  readonly mode: "agentic" | "headless" | "fallback";
  /** passed = complete valid verdicts applied; skipped = nothing to verify or verify off. */
  readonly verify: "passed" | "skipped" | "invalid" | "failed";
  /** unknown = history lookup or compare failed, so a full review ran without cleanup. */
  readonly incremental: "full" | "delta" | "unknown";
  readonly malformedDropped: {
    readonly findings: number;
    readonly concerns: number;
  };
  /** Findings anchored outside the reassessed files on an incremental run. */
  readonly outOfScopeDropped: number;
  /** Inline findings removed by the noise profile. */
  readonly profileDropped: number;
  /** Inline findings the verification pass judged not real. */
  readonly verifyDropped: number;
  /** Present when the opt-in type-check command ran and its output was attached
   * to the review as ground truth. */
  readonly typeCheck?: "ran";
  /** Inline findings suppressed because a human already resolved the same
   * finding on this PR — loupe does not re-raise what someone dismissed/fixed. */
  readonly dismissedDropped: number;
  /** Inline findings suppressed as duplicates of a finding another reviewer owns. */
  readonly crossReviewerDropped: number;
  /** Off-diff notes actually published under "Other notes". */
  readonly offDiff: number;
  /** Inline findings demoted to the summary by the comment cap. */
  readonly cappedDropped: number;
  /** Schema-rejected findings kept as notes instead of dropped. */
  readonly salvagedFindings: number;
  /**
   * Ensemble models that failed and were dropped from the merge so the
   * surviving legs' findings still post. Empty (and undefined semantically)
   * for a non-ensemble or fully-successful run; names the failed model ids
   * otherwise, so the summary can flag the review as degraded.
   */
  readonly degradedLegs: readonly string[];
};

/** True when the run lost or skipped something the reader should know about. */
export function isDegraded(d: ReviewDiagnostics): boolean {
  return (
    d.mode === "fallback" ||
    d.verify === "invalid" ||
    d.verify === "failed" ||
    d.incremental === "unknown" ||
    d.malformedDropped.findings + d.malformedDropped.concerns > 0 ||
    d.salvagedFindings > 0 ||
    d.degradedLegs.length > 0
  );
}

function filteredDiagnosticItems(d: ReviewDiagnostics): string[] {
  const items: string[] = [];
  if (d.malformedDropped.findings > 0) {
    items.push(`${d.malformedDropped.findings} malformed finding(s)`);
  }
  if (d.malformedDropped.concerns > 0) {
    items.push(`${d.malformedDropped.concerns} malformed concern(s)`);
  }
  if (d.outOfScopeDropped > 0) {
    items.push(`${d.outOfScopeDropped} out of scope`);
  }
  if (d.profileDropped > 0) {
    items.push(`${d.profileDropped} below profile`);
  }
  if (d.verifyDropped > 0) {
    items.push(`${d.verifyDropped} rejected by verification`);
  }
  if (d.dismissedDropped > 0) {
    items.push(`${d.dismissedDropped} already resolved by a human`);
  }
  if (d.cappedDropped > 0) {
    items.push(`${d.cappedDropped} demoted by the comment cap`);
  }
  if (d.crossReviewerDropped > 0) {
    items.push(`${d.crossReviewerDropped} duplicate of another reviewer`);
  }
  return items;
}

function renderDiagnostics(
  d: ReviewDiagnostics,
  checked: readonly string[] = [],
): string {
  const rows = [
    `- **Mode:** ${
      d.mode === "fallback" ? "headless fallback (agentic run failed)" : d.mode
    }`,
    `- **Verification:** ${d.verify}${d.typeCheck === "ran" ? " (+ type-check ground truth)" : ""}`,
    `- **Scope:** ${d.incremental}${d.incremental === "unknown" ? " (history lookup failed; prior comments kept)" : ""}`,
  ];
  const filtered = filteredDiagnosticItems(d);
  if (filtered.length > 0) {
    rows.push(`- **Filtered:** ${filtered.join(", ")}`);
  }
  if (d.offDiff > 0 || d.salvagedFindings > 0) {
    rows.push(
      `- **Off-diff notes:** ${d.offDiff}${
        d.salvagedFindings > 0
          ? ` (${d.salvagedFindings} salvaged from malformed finding(s))`
          : ""
      }`,
    );
  }
  // Only surface an ensemble row when a leg was actually lost.
  if (d.degradedLegs.length > 0) {
    rows.push(
      `- **Ensemble:** ⚠️ degraded (${d.degradedLegs.length} model(s) failed and dropped: ${d.degradedLegs.join(", ")})`,
    );
  }
  const sections: string[] = [];
  if (checked.length > 0) {
    sections.push(
      `**Checked**\n${checked.map((c) => `- ${c.replace(/\s+/g, " ").trim()}`).join("\n")}`,
    );
  }
  sections.push(rows.join("\n"));
  const label =
    checked.length > 0
      ? `Run details · ${checked.length} check${checked.length === 1 ? "" : "s"}`
      : "Run details";
  return `<details><summary>${label}</summary>\n\n${sections.join("\n\n")}\n\n</details>`;
}

function renderCheckedDetails(checked: readonly string[]): string {
  return `<details><summary>Checked (${checked.length})</summary>\n\n${checked.map((c) => `- ${c.replace(/\s+/g, " ").trim()}`).join("\n")}\n\n</details>`;
}

function renderCompactMetaLine(
  d: ReviewDiagnostics | undefined,
  commitLink: string,
): string {
  const bits: string[] = [];
  if (d) {
    bits.push(`Mode: ${d.mode === "fallback" ? "headless fallback" : d.mode}`);
    bits.push(
      `Verification: ${d.verify}${d.typeCheck === "ran" ? " (+ type-check)" : ""}`,
    );
    bits.push(`Scope: ${d.incremental}`);
    const filtered = filteredDiagnosticItems(d);
    if (filtered.length > 0) bits.push(`Filtered: ${filtered.join(", ")}`);
  }
  bits.push(`Commit: ${commitLink}`);
  return `<sub>${bits.join(" · ")}</sub>`;
}

type SeverityCounts = {
  readonly blockers: number;
  readonly warnings: number;
  readonly nits: number;
};

function countSeverities(
  inline: readonly Finding[],
  review: ReviewOutput,
  overflow: readonly Finding[] = [],
): SeverityCounts {
  const all = [...inline, ...overflow, ...review.concerns];
  let blockers = 0;
  let warnings = 0;
  let nits = 0;
  for (const item of all) {
    if (item.severity === "blocker") blockers++;
    else if (item.severity === "warning") warnings++;
    else nits++;
  }
  return { blockers, warnings, nits };
}

/** Concise verdict string across inline findings, overflow, and PR-level concerns. */
function verdictLabel(
  inline: readonly Finding[],
  review: ReviewOutput,
  degraded: boolean,
  overflow: readonly Finding[] = [],
): string {
  const { blockers, warnings, nits } = countSeverities(
    inline,
    review,
    overflow,
  );
  const bits: string[] = [];
  if (blockers) bits.push(`🔴 ${blockers}`);
  if (warnings) bits.push(`🟡 ${warnings}`);
  if (nits) bits.push(`🔵 ${nits}`);
  if (bits.length === 0) bits.push("✅ No issues");
  if (degraded) bits.push("⚠️ degraded run");
  return bits.join(" · ");
}

function scopeLabel(fileCount: number): string {
  return `${fileCount} file${fileCount === 1 ? "" : "s"}`;
}

/** One-line severity tally + file count across inline findings + PR-level concerns. */
function statLine(
  inline: readonly Finding[],
  review: ReviewOutput,
  fileCount: number,
  degraded: boolean,
  overflow: readonly Finding[] = [],
): string {
  return `${verdictLabel(inline, review, degraded, overflow)} · ${scopeLabel(fileCount)}`;
}

function pluralize(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

function truncateCleanly(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const slice = text.slice(0, maxChars);
  const lastSpace = slice.lastIndexOf(" ");
  let truncated = (
    lastSpace >= Math.floor(maxChars * 0.55) ? slice.slice(0, lastSpace) : slice
  )
    .replace(/[,;:([\s]+$/, "")
    .trimEnd();
  // Never leave an unclosed inline code span in a summary line or table cell.
  const backtickCount = (truncated.match(/`/g) ?? []).length;
  if (backtickCount % 2 === 1) {
    const lastTick = truncated.lastIndexOf("`");
    if (lastTick > 0) truncated = truncated.slice(0, lastTick).trimEnd();
  }
  return `${truncated}…`;
}

const FINDING_LEAD_MAX_CHARS = 140;
const SUMMARY_TAKEAWAY_MAX_CHARS = 115;

/** Extract a scannable single-line lead from a Markdown finding body. */
function findingLead(body: string): string {
  const withoutCode = body.replace(/```[\s\S]*?```/g, " ");
  const firstPara =
    withoutCode
      .split(/\r?\n\s*\r?\n/)
      .map((p) => p.replace(/\s+/g, " ").trim())
      .find(Boolean) ?? body.replace(/\s+/g, " ").trim();
  const cleaned = firstPara.replace(/^(?:#{1,6}\s+|[-*+]\s+|>\s+)/, "").trim();
  return truncateCleanly(cleaned, FINDING_LEAD_MAX_CHARS);
}

/** Extract a crisp 1-line takeaway from a reviewer summary for the overview table. */
export function summaryTakeaway(summary: string): string | undefined {
  const withoutCode = summary.replace(/```[\s\S]*?```/g, " ");
  const firstLine = withoutCode
    .split(/\r?\n/)
    .map((line) => line.replace(/^(?:#{1,6}\s+|[-*+]\s+|>\s+)/, "").trim())
    .find(Boolean);
  if (!firstLine) return undefined;
  const collapsed = firstLine.replace(/\s+/g, " ").trim();
  if (!collapsed) return undefined;
  // Prefer the first sentence when it fits comfortably; fall back to a clean truncation.
  const sentence = collapsed.match(/^(.+?[.!?])(?:\s|$)/);
  if (sentence?.[1] && sentence[1].length <= SUMMARY_TAKEAWAY_MAX_CHARS) {
    const backticks = (sentence[1].match(/`/g) ?? []).length;
    if (backticks % 2 === 0) return sentence[1];
  }
  return truncateCleanly(collapsed, SUMMARY_TAKEAWAY_MAX_CHARS);
}

function encodeRepoPath(path: string): string {
  return path
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function blobLineUrl(
  ref: PullRef,
  headSha: string,
  path: string,
  line?: number,
): string {
  const base = `https://github.com/${ref.owner}/${ref.repo}/blob/${headSha}/${encodeRepoPath(path)}`;
  return line === undefined ? base : `${base}#L${line}`;
}

/**
 * Compute short, readable display paths (starting at `parent/file`, expanding
 * only when two distinct paths in the same table collide).
 */
export function compactPathLabels(
  paths: readonly string[],
): Map<string, string> {
  const unique = [...new Set(paths)];
  const depth = new Map<string, number>();
  for (const p of unique) depth.set(p, 2);

  const labelFor = (p: string, d: number): string => {
    const parts = p.split("/");
    return parts.length <= d ? p : parts.slice(-d).join("/");
  };

  for (;;) {
    const buckets = new Map<string, string[]>();
    for (const p of unique) {
      const label = labelFor(p, depth.get(p) ?? 2);
      const list = buckets.get(label);
      if (list) list.push(p);
      else buckets.set(label, [p]);
    }
    let expanded = false;
    for (const colliding of buckets.values()) {
      if (colliding.length < 2) continue;
      for (const p of colliding) {
        const cur = depth.get(p) ?? 2;
        if (cur < p.split("/").length) {
          depth.set(p, cur + 1);
          expanded = true;
        }
      }
    }
    if (!expanded) break;
  }

  const out = new Map<string, string>();
  for (const p of unique) out.set(p, labelFor(p, depth.get(p) ?? 2));
  return out;
}

function formatLocationLink(
  displayLabel: string,
  fullLabel: string,
  url: string,
): string {
  const safeTitle = fullLabel.replace(/"/g, "&quot;");
  return `[\`${escapeTableCell(displayLabel)}\`](${url} "${safeTitle}")`;
}

function renderFindingsTable(
  inline: readonly Finding[],
  ref: PullRef,
  headSha: string,
  inlineUrls: ReadonlyMap<Finding, string>,
): string {
  const sorted = inline
    .map((finding, index) => ({ finding, index }))
    .sort(
      (a, b) =>
        severityRank(a.finding.severity) - severityRank(b.finding.severity) ||
        a.index - b.index,
    )
    .map(({ finding }) => finding);
  const labels = compactPathLabels(sorted.map((f) => f.path));
  const lines = ["| Severity | Location | Finding |", "| --- | --- | --- |"];
  for (const f of sorted) {
    const url = inlineUrls.get(f) ?? blobLineUrl(ref, headSha, f.path, f.line);
    const shortPath = labels.get(f.path) ?? f.path;
    const location = formatLocationLink(
      `${shortPath}:${f.line}`,
      `${f.path}:${f.line}`,
      url,
    );
    const title = f.title?.trim() || findingLead(f.body);
    lines.push(
      `| ${SEV_EMOJI[f.severity]} ${SEV_LABEL[f.severity]} | ${location} | ${escapeTableCell(title)} |`,
    );
  }
  return lines.join("\n");
}

function escapeHtmlText(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** Structured row metadata stored inside each combined-summary section. */
export type CombinedSummaryRow = {
  readonly verdict: string;
  readonly scope: string;
  readonly takeaway?: string;
  readonly sha?: string;
  readonly commitUrl?: string;
  readonly blockers?: number;
  readonly warnings?: number;
  readonly nits?: number;
  readonly failed?: boolean;
  readonly degraded?: boolean;
  readonly skipped?: boolean;
  readonly notRun?: boolean;
  readonly running?: boolean;
  readonly clean?: boolean;
};

const summaryRowSchema = z.object({
  verdict: z.string(),
  scope: z.string(),
  takeaway: z.string().optional(),
  sha: z.string().optional(),
  commitUrl: z.string().optional(),
  blockers: z.number().int().nonnegative().optional(),
  warnings: z.number().int().nonnegative().optional(),
  nits: z.number().int().nonnegative().optional(),
  failed: z.boolean().optional(),
  degraded: z.boolean().optional(),
  skipped: z.boolean().optional(),
  notRun: z.boolean().optional(),
  running: z.boolean().optional(),
  clean: z.boolean().optional(),
});

/** Encode overview-table row metadata inside a hidden HTML comment. */
export function encodeSummaryRow(row: CombinedSummaryRow): string {
  const json = JSON.stringify(row).replace(/-->/g, "--\\u003e");
  return `<!-- loupe:row:${json} -->`;
}

/** Parse the last authentic `<!-- loupe:row:... -->` metadata marker in a section. */
export function parseSummaryRow(
  section: string,
): CombinedSummaryRow | undefined {
  let match: RegExpExecArray | null;
  let lastJson: string | undefined;
  const re = /<!-- loupe:row:(\{[^\n]*?\}) -->/g;
  while ((match = re.exec(section)) !== null) {
    lastJson = match[1];
  }
  if (!lastJson) return undefined;
  try {
    const parsed = summaryRowSchema.safeParse(JSON.parse(lastJson));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** Sort priority for combined-summary overview rows and sections (issues first, then running, then clean). */
export function summaryRowPriority(verdict: string): number {
  if (verdict.includes("Failed") || verdict.includes("🔴")) return 0;
  if (verdict.includes("🟡") || verdict.includes("⚠️")) return 1;
  if (verdict.includes("🔵")) return 2;
  if (verdict.includes("⏳") || /\bRunning\b/i.test(verdict)) return 3;
  if (verdict.includes("✅")) return 4;
  if (verdict.includes("⏸️")) return 5;
  if (verdict.includes("➖")) return 6;
  return 4;
}

function escapeTableCell(value: string): string {
  return value.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
}

export const COMBINED_OVERVIEW_START = "<!-- loupe:overview:start -->";
export const COMBINED_OVERVIEW_END = "<!-- loupe:overview:end -->";

export type OverviewEntry = {
  readonly reviewer: string;
  readonly row: CombinedSummaryRow;
  readonly unchanged?: boolean;
};

export type CombinedSectionEntry = OverviewEntry & {
  readonly content: string;
};

function rowCounts(row: CombinedSummaryRow): {
  blockers: number;
  warnings: number;
  nits: number;
  failed: boolean;
  degraded: boolean;
  skipped: boolean;
  notRun: boolean;
  running: boolean;
} {
  const parsedCount = (emoji: string): number => {
    const m = new RegExp(`${emoji}\\s*(\\d+)`).exec(row.verdict);
    return m?.[1] ? Number(m[1]) : 0;
  };
  return {
    blockers: row.blockers ?? parsedCount("🔴"),
    warnings: row.warnings ?? parsedCount("🟡"),
    nits: row.nits ?? parsedCount("🔵"),
    failed: row.failed ?? row.verdict.includes("Failed"),
    degraded: row.degraded ?? row.verdict.includes("degraded"),
    skipped: row.skipped ?? row.verdict.includes("⏸️"),
    notRun: row.notRun ?? row.verdict.includes("➖"),
    running:
      row.running ??
      (row.verdict.includes("⏳") || /\bRunning\b/i.test(row.verdict)),
  };
}

function aggregateVerdict(entries: readonly OverviewEntry[]): {
  readonly label: string;
  readonly hasFindings: boolean;
  readonly ranCount: number;
} {
  let blockers = 0;
  let warnings = 0;
  let nits = 0;
  let failed = 0;
  let degraded = 0;
  let skipped = 0;
  let running = 0;
  let ranCount = 0;
  for (const { row } of entries) {
    const c = rowCounts(row);
    if (c.notRun) continue;
    if (c.running) {
      running++;
      continue;
    }
    if (c.skipped) {
      skipped++;
      continue;
    }
    if (c.failed) {
      failed++;
      continue;
    }
    ranCount++;
    blockers += c.blockers;
    warnings += c.warnings;
    nits += c.nits;
    if (c.degraded) degraded++;
  }
  const bits: string[] = [];
  if (blockers > 0) bits.push(`🔴 ${pluralize(blockers, "blocker")}`);
  if (warnings > 0) bits.push(`🟡 ${pluralize(warnings, "warning")}`);
  if (nits > 0) bits.push(`🔵 ${pluralize(nits, "nit")}`);
  if (failed > 0) bits.push(`⚠️ ${failed} failed`);
  if (degraded > 0) bits.push("⚠️ degraded");
  if (running > 0) {
    bits.push(
      ranCount === 0 && bits.length === 0
        ? "⏳ Running"
        : `⏳ ${running} running`,
    );
  }
  const hasFindings = blockers + warnings + nits > 0;
  if (bits.length > 0) {
    return { label: bits.join(" · "), hasFindings, ranCount };
  }
  if (ranCount > 0) {
    return { label: "✅ No issues", hasFindings: false, ranCount };
  }
  if (skipped > 0) {
    return { label: "⏸️ Skipped", hasFindings: false, ranCount: 0 };
  }
  return { label: "➖ Nothing in scope", hasFindings: false, ranCount: 0 };
}

/** Render the top-level overview table for a combined summary comment. */
export function renderOverviewTable(
  entries: readonly OverviewEntry[],
  ref?: PullRef,
): string {
  const active = entries.filter(({ row }) => !rowCounts(row).notRun);
  const shown = active.length > 0 ? active : entries;
  const sorted = shown
    .map((entry, index) => ({ entry, index }))
    .sort(
      (a, b) =>
        summaryRowPriority(a.entry.row.verdict) -
          summaryRowPriority(b.entry.row.verdict) || a.index - b.index,
    )
    .map(({ entry }) => entry);

  const distinctShas = new Set(
    sorted.map((e) => e.row.sha).filter((s): s is string => Boolean(s)),
  );
  const showCommit = distinctShas.size > 1;
  const showSummary = sorted.some((e) => Boolean(e.row.takeaway?.trim()));

  const headers = ["Reviewer", "Verdict", "Scope"];
  if (showCommit) headers.push("Commit");
  if (showSummary) headers.push("Summary");

  const lines = [
    COMBINED_OVERVIEW_START,
    `| ${headers.join(" | ")} |`,
    `| ${headers.map(() => "---").join(" | ")} |`,
  ];
  for (const { reviewer, row, unchanged } of sorted) {
    const verdict =
      unchanged && !row.verdict.includes("(unchanged)")
        ? `${row.verdict} _(unchanged)_`
        : row.verdict;
    const cells = [
      `**${escapeTableCell(reviewer)}**`,
      escapeTableCell(verdict),
      escapeTableCell(row.scope),
    ];
    if (showCommit) {
      const shortSha = row.sha?.slice(0, 7);
      const commitUrl =
        row.commitUrl ??
        (row.sha && ref
          ? `https://github.com/${ref.owner}/${ref.repo}/commit/${row.sha}`
          : undefined);
      const commit =
        shortSha && commitUrl
          ? `[\`${shortSha}\`](${commitUrl})`
          : shortSha
            ? `\`${shortSha}\``
            : "—";
      cells.push(commit);
    }
    if (showSummary) {
      cells.push(row.takeaway ? escapeTableCell(row.takeaway) : "—");
    }
    lines.push(`| ${cells.join(" | ")} |`);
  }
  lines.push(COMBINED_OVERVIEW_END);
  return lines.join("\n");
}

function isCleanGroupableSection(entry: CombinedSectionEntry): boolean {
  const c = rowCounts(entry.row);
  if (c.notRun || c.running || c.skipped || c.failed || c.degraded) {
    return false;
  }
  if (c.blockers + c.warnings + c.nits > 0) return false;
  if (entry.row.clean === true) return true;
  if (entry.row.clean === false) return false;
  // Legacy v0.19.3 clean sections were wrapped in `<details><summary>✅ ...`.
  return (
    entry.row.verdict.includes("✅") &&
    /^<details>\s*\n<summary>✅ /.test(entry.content.trim())
  );
}

/** Unwrap a legacy v0.19.3 per-reviewer `<details>` clean block so grouping never nests `<details>`. */
function normalizeCleanSectionContent(
  reviewer: string,
  row: CombinedSummaryRow,
  content: string,
): string {
  const trimmed = content.trim();
  const match =
    /^<details>\s*\n<summary>[^\n]*<\/summary>\s*\n([\s\S]*?)\n<\/details>$/.exec(
      trimmed,
    );
  if (!match?.[1]) return trimmed;
  const inner = match[1].trim();
  const heading = `#### **${reviewer}** · ${row.scope}`;
  return inner.startsWith(`#### **${reviewer}**`)
    ? inner
    : `${heading}\n\n${inner}`;
}

function formatNotRunFooter(entries: readonly CombinedSectionEntry[]): string {
  const standard: string[] = [];
  const custom: string[] = [];
  for (const { reviewer, row } of entries) {
    const reason = row.scope.trim();
    if (
      !reason ||
      reason === "—" ||
      /^No changed files in scope\.?$/i.test(reason)
    ) {
      standard.push(`\`${reviewer}\``);
    } else {
      custom.push(`\`${reviewer}\` (${reason})`);
    }
  }
  const bits: string[] = [];
  if (standard.length > 0) {
    bits.push(`Not run (no files in scope): ${standard.join(", ")}`);
  }
  if (custom.length > 0) {
    bits.push(`Not run: ${custom.join(", ")}`);
  }
  return `<sub>${bits.join(" · ")}</sub>`;
}

/**
 * Assemble a complete, scannable combined summary from per-reviewer section entries.
 * Shared by both initial rendering and incremental preservation so layout never drifts.
 */
export function assembleCombinedSummary(
  sections: readonly CombinedSectionEntry[],
  ref?: PullRef,
): string {
  const aggregate = aggregateVerdict(sections);
  const heading = `## 🔍 Loupe review · ${aggregate.label}`;

  const sorted = sections
    .map((entry, index) => ({ entry, index }))
    .sort(
      (a, b) =>
        summaryRowPriority(a.entry.row.verdict) -
          summaryRowPriority(b.entry.row.verdict) || a.index - b.index,
    )
    .map(({ entry }) => entry);

  const notRunEntries = sorted.filter((e) => rowCounts(e.row).notRun);
  const activeEntries = sorted.filter((e) => !rowCounts(e.row).notRun);

  const wrapSection = (reviewer: string, content: string): string =>
    `<!-- loupe:section:${reviewer}:start -->\n${content.trim()}\n<!-- loupe:section:${reviewer}:end -->`;

  if (activeEntries.length === 0) {
    const names = notRunEntries.map((e) => `\`${e.reviewer}\``).join(", ");
    const blocks: string[] = [
      heading,
      names
        ? `No changed files in scope for any configured reviewer (${names}).`
        : "No reviewers ran.",
      ...notRunEntries.map((e) => wrapSection(e.reviewer, e.content)),
      "<sub>Mention `@loupe review` to run a full review.</sub>",
    ];
    return blocks.join("\n\n");
  }

  const expandedEntries = activeEntries.filter(
    (e) => !isCleanGroupableSection(e),
  );
  const cleanEntries = activeEntries.filter((e) => isCleanGroupableSection(e));

  const parts: string[] = [heading, renderOverviewTable(activeEntries, ref)];

  if (expandedEntries.length > 0) {
    parts.push(
      expandedEntries
        .map((e) => wrapSection(e.reviewer, e.content))
        .join("\n\n---\n\n"),
    );
  }

  if (cleanEntries.length > 0) {
    const labelNames = cleanEntries
      .map((e) => `<code>${escapeHtmlText(e.reviewer)}</code>`)
      .join(", ");
    const allPassed = expandedEntries.length === 0;
    const summaryLabel = allPassed
      ? cleanEntries.length === 1
        ? `Details &amp; checks (${labelNames})`
        : `Details &amp; checks (${cleanEntries.length}): ${labelNames}`
      : cleanEntries.length === 1
        ? `✅ Passed reviewer details (${labelNames})`
        : `✅ Passed reviewer details (${cleanEntries.length}): ${labelNames}`;
    const cleanBody = cleanEntries
      .map((e) =>
        wrapSection(
          e.reviewer,
          normalizeCleanSectionContent(e.reviewer, e.row, e.content),
        ),
      )
      .join("\n\n---\n\n");
    parts.push(
      `<details>\n<summary>${summaryLabel}</summary>\n\n${cleanBody}\n\n</details>`,
    );
  }

  if (notRunEntries.length > 0) {
    parts.push(
      notRunEntries.map((e) => wrapSection(e.reviewer, e.content)).join("\n\n"),
    );
    parts.push(formatNotRunFooter(notRunEntries));
  }

  const shas = [
    ...new Set(
      activeEntries
        .map((e) => e.row.sha)
        .filter((s): s is string => Boolean(s)),
    ),
  ];
  const footerBits: string[] = [];
  if (shas.length === 1 && shas[0]) {
    const sha = shas[0];
    const rowWithUrl = activeEntries.find(
      (e) => e.row.sha === sha && e.row.commitUrl,
    );
    const commitUrl =
      rowWithUrl?.row.commitUrl ??
      (ref
        ? `https://github.com/${ref.owner}/${ref.repo}/commit/${sha}`
        : undefined);
    const shortSha = sha.slice(0, 7);
    footerBits.push(
      commitUrl
        ? `Reviewed [\`${shortSha}\`](${commitUrl})`
        : `Reviewed \`${shortSha}\``,
    );
  }
  footerBits.push(
    aggregate.hasFindings
      ? "Use `@loupe fix` to address open findings, or mention `@loupe` to ask about this PR."
      : "Mention `@loupe` to ask about this PR, or `@loupe review` to re-run.",
  );
  parts.push(`<sub>${footerBits.join(" · ")}</sub>`);

  return parts.join("\n\n");
}

function inferLegacySummaryRow(
  reviewer: string,
  content: string,
  ref?: PullRef,
): CombinedSummaryRow {
  const sha = shaFromMarker(content, summaryMarkerPrefix(reviewer));
  const commitUrl =
    sha && ref
      ? `https://github.com/${ref.owner}/${ref.repo}/commit/${sha}`
      : undefined;
  const statMatch = content
    .split("\n")
    .map((l) => l.trim())
    .find((l) => /^(?:(?:🔴|🟡|🔵) \d+|✅ [Nn]o issues)(?: · .+)?$/.test(l));
  if (statMatch) {
    const parts = statMatch.split(" · ");
    const scope = parts.find((p) => /^\d+ files?$/.test(p)) ?? "—";
    const verdict = parts
      .filter((p) => !/^\d+ files?$/.test(p))
      .map((p) => (p === "✅ no issues" ? "✅ No issues" : p))
      .join(" · ");
    return {
      verdict: verdict || "✅ No issues",
      scope,
      ...(sha ? { sha } : {}),
      ...(commitUrl ? { commitUrl } : {}),
    };
  }
  if (content.includes("⏳ Running")) {
    return { verdict: "⏳ Running", scope: "-", running: true };
  }
  if (content.includes("⚠️ Reviewer failed:")) {
    return { verdict: "⚠️ Failed", scope: "—", failed: true };
  }
  if (content.includes("⏸️ Skipped:")) {
    return { verdict: "⏸️ Skipped", scope: "—", skipped: true };
  }
  if (content.includes("_Not run:")) {
    return { verdict: "➖ Not run", scope: "—", notRun: true };
  }
  return {
    verdict: "Previous review",
    scope: "—",
    ...(sha ? { sha } : {}),
    ...(commitUrl ? { commitUrl } : {}),
  };
}

/** Rebuild the combined summary layout and overview table from the final sections. */
export function refreshCombinedOverview(body: string, ref?: PullRef): string {
  const sections: CombinedSectionEntry[] = [];
  for (const match of body.matchAll(
    /<!-- loupe:section:([^\s]+):start -->\n([\s\S]*?)\n<!-- loupe:section:\1:end -->/g,
  )) {
    const reviewer = match[1];
    const content = match[2];
    if (!reviewer || content === undefined) continue;
    const row =
      parseSummaryRow(content) ?? inferLegacySummaryRow(reviewer, content, ref);
    sections.push({
      reviewer,
      row,
      content,
      unchanged: content.includes("> ℹ️ Not updated in this run."),
    });
  }
  if (sections.length === 0) return body;
  return assembleCombinedSummary(sections, ref);
}

type RenderReviewBodyInput = {
  readonly ref: PullRef;
  readonly title: string;
  readonly reviewerName: string;
  readonly verdict: string;
  readonly scope: string;
  readonly stats: string;
  readonly review: ReviewOutput;
  readonly inline: readonly Finding[];
  readonly inlineUrls: ReadonlyMap<Finding, string>;
  readonly overflow: readonly Finding[];
  readonly dropped: readonly Note[];
  readonly diagnostics: ReviewDiagnostics | undefined;
  readonly degraded: boolean;
  readonly headSha: string;
  readonly commitUrl: string;
  readonly summaryTag: string;
  /** True when rendered for the multi-reviewer combined summary comment. */
  readonly combined: boolean;
};

/** Assemble the rich Markdown review body from the structured review output. */
function renderReviewBody(input: RenderReviewBodyInput): string {
  const {
    ref,
    title,
    reviewerName,
    verdict,
    scope,
    stats,
    review,
    inline,
    inlineUrls,
    overflow,
    dropped,
    diagnostics,
    degraded,
    headSha,
    commitUrl,
    summaryTag,
    combined,
  } = input;
  const shortSha = headSha.slice(0, 7);
  const commitLink = `[\`${shortSha}\`](${commitUrl})`;
  const checked = review.checked ?? [];
  const counts = countSeverities(inline, review, overflow);
  const takeaway = summaryTakeaway(review.summary);

  // In a combined summary, clean reviewers group into one shared `<details>`
  // drawer in `assembleCombinedSummary` so findings stand out immediately.
  const isCleanCollapsible =
    combined &&
    inline.length === 0 &&
    overflow.length === 0 &&
    review.concerns.length === 0 &&
    dropped.length === 0 &&
    !degraded &&
    !review.diagram &&
    !/<\/?details\b/i.test(review.summary);

  const rowMarker = encodeSummaryRow({
    verdict,
    scope,
    ...(takeaway ? { takeaway } : {}),
    sha: headSha,
    commitUrl,
    blockers: counts.blockers,
    warnings: counts.warnings,
    nits: counts.nits,
    ...(degraded ? { degraded: true } : {}),
    clean: isCleanCollapsible,
  });

  if (isCleanCollapsible) {
    const inner: string[] = [
      `#### **${reviewerName}** · ${scope}`,
      review.summary.trim() || "No issues found.",
    ];
    if (checked.length > 0) {
      inner.push(
        `**Checked**\n${checked.map((c) => `- ${c.replace(/\s+/g, " ").trim()}`).join("\n")}`,
      );
    }
    if (review.highlights.length > 0) {
      inner.push(
        `**Highlights**\n${review.highlights.map((h) => `- ✅ ${h}`).join("\n")}`,
      );
    }
    inner.push(renderCompactMetaLine(diagnostics, commitLink));
    inner.push(`${rowMarker}\n${summaryTag}`);
    return inner.join("\n\n");
  }

  const parts: string[] = [
    combined
      ? `### ${reviewerName} · ${stats}`
      : `## 🔍 ${title} · ${verdict}\n\n<sub>${scope}</sub>`,
  ];
  if (review.summary.trim()) parts.push(review.summary.trim());

  // Concern details and note bodies are Markdown and may span paragraphs or
  // code fences, so each one is its own block rather than a bullet.
  if (review.concerns.length > 0) {
    parts.push(
      `#### PR-level concerns\n\n${review.concerns
        .map(
          (c) =>
            `##### ${SEV_EMOJI[c.severity]} ${c.title}\n\n${c.detail.trim()}`,
        )
        .join("\n\n")}`,
    );
  }
  if (inline.length > 0) {
    parts.push(renderFindingsTable(inline, ref, headSha, inlineUrls));
  }
  if (review.highlights.length > 0) {
    parts.push(
      `#### Highlights\n${review.highlights.map((h) => `- ✅ ${h}`).join("\n")}`,
    );
  }
  if (review.diagram) {
    parts.push("```mermaid\n" + review.diagram + "\n```");
  }
  if (dropped.length > 0) {
    const noteLabels = compactPathLabels(dropped.map((f) => f.path));
    parts.push(
      `<details><summary>Other notes (${dropped.length})</summary>\n\n${dropped
        .map((f) => {
          const shortPath = noteLabels.get(f.path) ?? f.path;
          const displayAnchor =
            f.line === undefined ? shortPath : `${shortPath}:${f.line}`;
          const link = formatLocationLink(
            displayAnchor,
            anchorLabel(f),
            blobLineUrl(ref, headSha, f.path, f.line),
          );
          const unanchored = f.line === undefined ? " _unanchored_" : "";
          const noteTitle = f.title ? ` · **${f.title}**` : "";
          return `${SEV_EMOJI[f.severity]} **${SEV_LABEL[f.severity]}** · ${link}${unanchored}${noteTitle}\n\n${f.body.trim()}`;
        })
        .join("\n\n---\n\n")}\n\n</details>`,
    );
  }
  if (diagnostics) {
    parts.push(renderDiagnostics(diagnostics, checked));
  } else if (checked.length > 0) {
    parts.push(renderCheckedDetails(checked));
  }
  if (combined) {
    parts.push(`<sub>Commit: ${commitLink}</sub>`);
    parts.push(`${rowMarker}\n${summaryTag}`);
  } else {
    const hasFindings = counts.blockers + counts.warnings + counts.nits > 0;
    const actionHint = hasFindings
      ? "Use `@loupe fix` to address open findings, or mention `@loupe` to ask about this PR."
      : "Mention `@loupe` to ask about this PR, or `@loupe review` to re-run.";
    parts.push(
      `<sub>Reviewed ${commitLink} · ${actionHint}</sub>\n\n${summaryTag}`,
    );
  }
  return parts.join("\n\n");
}

/**
 * The cleanup scope for prior-comment snapshotting: `undefined` = every marked
 * comment of this reviewer, otherwise only those paths — plus, always, any path
 * that no longer exists at head. A thread anchored at a vanished path (renamed
 * or deleted since it was posted) can never be superseded by a scoped refresh,
 * so it is swept regardless of scope rather than stranded forever. Threads on
 * paths that still exist stay bound to the scope filter.
 */
function scopeFor(
  refreshPaths: ReadonlySet<string> | undefined,
  headPaths: ReadonlySet<string> | undefined,
): ((path: string) => boolean) | undefined {
  // An empty refresh set means "clean up nothing"; keep that strictness.
  if (!refreshPaths) return undefined;
  if (refreshPaths.size === 0) return () => false;
  if (!headPaths) return (path) => refreshPaths.has(path);
  return (path) => refreshPaths.has(path) || !headPaths.has(path);
}

/**
 * Resolve or delete this reviewer's prior loupe comments anchored at paths that
 * no longer exist at head — stranded by a rename or deletion, where no scoped
 * refresh can ever reach them. Best-effort: failures leave threads in place.
 */
export async function cleanupStrandedThreads(
  octokit: Octokit,
  ref: PullRef,
  headPaths: ReadonlySet<string>,
  logger: Logger,
  options?: { reviewerName?: string; priorComments?: PriorComments },
): Promise<void> {
  const policy = options?.priorComments ?? "resolve";
  if (policy === "keep") return;
  const snapshot = await snapshotPriorComments(
    octokit,
    ref,
    options?.reviewerName,
    policy,
    logger,
    (path) => !headPaths.has(path),
  );
  await cleanupPriorComments(octokit, ref, snapshot, logger);
}

/**
 * Post inline findings as an empty-body review and create or update this
 * reviewer's persistent issue-comment summary. Uses REQUEST_CHANGES when any
 * finding is a blocker, otherwise COMMENT — never APPROVE (a bot shouldn't be a
 * required approver). Prior inline comments are cleared before replacements are
 * posted; off-diff findings remain in the summary.
 */
export type PostReviewOptions = {
  readonly reviewerName?: string;
  /** PR head SHA to stamp in the marker (for incremental review next time). */
  readonly headSha: string;
  /**
   * Prior-comment cleanup scope: undefined = every marked comment of this
   * reviewer, empty set = clean up nothing, otherwise only those paths.
   */
  readonly refreshPaths?: ReadonlySet<string>;
  /**
   * Paths that exist at head (the full PR file list). A prior thread anchored
   * at any other path is stranded — its file was renamed or deleted — and is
   * swept regardless of scope.
   */
  readonly headPaths?: ReadonlySet<string>;
  /** Files in scope, for the stat line. */
  readonly fileCount: number;
  /** Findings demoted by the comment cap: counted in tallies, listed collapsed. */
  readonly overflow?: readonly Finding[];
  /** What to do with prior inline comments (default resolve). */
  readonly priorComments?: PriorComments;
  /** Run diagnostics for the summary; omitted = not rendered. */
  readonly diagnostics?: ReviewDiagnostics;
  /** Let a higher-level orchestrator publish one summary for all reviewers. */
  readonly deferSummary?: boolean;
};

function priorReviewerSection(
  priorBody: string,
  reviewer: string,
): string | undefined {
  const escaped = reviewer.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const startMarker = `<!-- loupe:section:${reviewer}:start -->`;
  const endMarker = `<!-- loupe:section:${reviewer}:end -->`;
  const markedStart = priorBody.indexOf(startMarker);
  if (markedStart >= 0) {
    const markedEnd = priorBody.indexOf(endMarker, markedStart);
    if (markedEnd >= 0) {
      const extracted = priorBody
        .slice(markedStart + startMarker.length + 1, markedEnd)
        .trim();
      return isNoUpdateStub(extracted) ? undefined : extracted;
    }
  }

  // Legacy combined summaries had no section boundaries. Bound the section by
  // the next generated reviewer heading/footer; accept a SHA marker only when
  // it is actually inside those bounds, never one retained at the comment end.
  const heading = `## ${reviewer}\n\n`;
  const start = priorBody.indexOf(heading);
  if (start < 0) return undefined;
  const afterHeading = start + heading.length;
  const nextHeading = priorBody.indexOf("\n\n---\n\n## ", afterHeading);
  const footer = priorBody.indexOf("\n\n---\n\nUse `@loupe fix`", afterHeading);
  const combinedMarker = priorBody.indexOf(
    "\n\n<!-- loupe:summary:combined -->",
    afterHeading,
  );
  const candidates = [nextHeading, footer, combinedMarker].filter(
    (index) => index >= 0,
  );
  const end =
    candidates.length > 0 ? Math.min(...candidates) : priorBody.length;
  const section = priorBody.slice(start, end).trim();
  const marker = new RegExp(
    `<!-- loupe:summary:${escaped} sha=[0-9a-f]{7,40} -->`,
  ).exec(section);
  return marker ? section : undefined;
}

/**
 * True for a combined-summary section body that carries no findings and should
 * be restored from the prior summary: either the `_Not run:` stub (a reviewer
 * with nothing to reassess) or the `Skipped:` stub (a pre-publish freshness
 * skip - findings were computed but not posted, so the section has no SHA
 * marker and no content worth keeping). Both would otherwise wipe the
 * reviewer's previous findings when the combined summary is upserted, since
 * the summary gate only blocks merged/closed PRs and a head-moved PR is still
 * open (issue #39).
 */
function isPendingStub(content: string): boolean {
  return content.trim().includes("<!-- loupe:stub:pending -->");
}

function isNoUpdateStub(content: string): boolean {
  const trimmed = content.trim();
  return (
    trimmed.includes("<!-- loupe:stub:not-run -->") ||
    trimmed.includes("<!-- loupe:stub:skipped -->") ||
    trimmed.includes("<!-- loupe:stub:pending -->") ||
    /^## [^\n]+\n\n_Not run: [^\n]*_$/s.test(trimmed) ||
    /^## [^\n]+\n\n\u23F8\uFE0F Skipped: /.test(trimmed)
  );
}

function markUnchangedSection(priorSection: string): string {
  const trimmed = priorSection.trim();
  if (trimmed.includes("> ℹ️ Not updated in this run.")) return trimmed;
  if (trimmed.endsWith("</details>")) {
    const closeIdx = trimmed.lastIndexOf("</details>");
    const before = trimmed.slice(0, closeIdx).trimEnd();
    return `${before}\n\n> ℹ️ Not updated in this run.\n</details>`;
  }
  return `${trimmed}\n\n> ℹ️ Not updated in this run.`;
}

function preserveSkippedSummarySections(
  body: string,
  priorBody?: string,
): string {
  if (!priorBody) return body;

  // New combined summaries have explicit structural boundaries. Replace only
  // the content inside a skipped reviewer's own pair and retain the new pair.
  const marked = body.replace(
    /<!-- loupe:section:([^\s]+):start -->\n([\s\S]*?)\n<!-- loupe:section:\1:end -->/g,
    (section, reviewer: string, content: string) => {
      if (!isNoUpdateStub(content)) {
        return section;
      }
      const priorSection = priorReviewerSection(priorBody, reviewer);
      if (!priorSection) return section;
      // Preserve a prior completed section while a reviewer is still running on
      // a re-review so a later head-moved skip never loses prior findings.
      const preserved = isPendingStub(content)
        ? priorSection
        : markUnchangedSection(priorSection);
      return `<!-- loupe:section:${reviewer}:start -->\n${preserved}\n<!-- loupe:section:${reviewer}:end -->`;
    },
  );

  // Backward compatibility for callers/new bodies created before section
  // boundaries were introduced.
  return marked.replace(
    /## ([^\n]+)\n\n(_Not run: [^\n]*_|\u23F8\uFE0F Skipped: [^\n]*)(?=\n\n---|$)/g,
    (stub, reviewer: string) => {
      const priorSection = priorReviewerSection(priorBody, reviewer);
      return priorSection ? markUnchangedSection(priorSection) : stub;
    },
  );
}

/** Create or update the single summary assembled after parallel reviewers finish. */
export async function upsertCombinedSummary(
  octokit: Octokit,
  ref: PullRef,
  body: string,
): Promise<void> {
  const self = await getSelfLogin(octokit);
  const comments = await listIssueComments(octokit, ref);
  const prior = comments
    .reverse()
    .find(
      (comment) =>
        comment.user?.login === self &&
        comment.body?.includes(COMBINED_SUMMARY_MARKER),
    );
  const mergedBody = refreshCombinedOverview(
    preserveSkippedSummarySections(body, prior?.body),
    ref,
  );
  const currentReviewers = new Set(
    [
      ...mergedBody.matchAll(
        /<!-- loupe:summary:([^\s]+) sha=[0-9a-f]{40} -->/g,
      ),
    ].map((match) => match[1]),
  );
  const retainedMarkers = comments
    .filter((comment) => comment.user?.login === self)
    .flatMap((comment) => [
      ...(comment.body?.matchAll(
        /<!-- loupe:summary:([^\s]+) sha=[0-9a-f]{40} -->/g,
      ) ?? []),
    ])
    .filter((match) => match[1] && !currentReviewers.has(match[1]))
    .map((match) => match[0]);
  const markedBody = [
    mergedBody.trim(),
    ...new Set(retainedMarkers),
    COMBINED_SUMMARY_MARKER,
  ].join("\n\n");
  if (prior) {
    await octokit.issues.updateComment({
      owner: ref.owner,
      repo: ref.repo,
      comment_id: prior.id,
      body: markedBody,
    });
  } else {
    await octokit.issues.createComment({
      owner: ref.owner,
      repo: ref.repo,
      issue_number: ref.pull_number,
      body: markedBody,
    });
  }

  // Preserve legacy comments for history, but tag them as stale only after the
  // replacement exists. Updating is best-effort and never invalidates a review.
  for (const comment of comments) {
    if (
      comment.id !== prior?.id &&
      comment.user?.login === self &&
      comment.body?.includes("<!-- loupe:summary:") &&
      !comment.body.includes(COMBINED_SUMMARY_MARKER) &&
      !comment.body.includes("<!-- loupe:summary:stale -->")
    ) {
      try {
        await octokit.issues.updateComment({
          owner: ref.owner,
          repo: ref.repo,
          comment_id: comment.id,
          body: `${comment.body.trim()}\n\n> ℹ️ This legacy reviewer summary is stale. Loupe now publishes a single combined summary.\n\n<!-- loupe:summary:stale -->`,
        });
      } catch {
        // The combined summary is already live; a legacy-tagging failure must
        // not turn a completed review into a failed one.
      }
    }
  }
}

/** GitHub's 422 for a REQUEST_CHANGES review on a PR the caller authored. */
export function isOwnPullRequestRejection(err: unknown): boolean {
  const status = (err as { status?: unknown } | null)?.status;
  const message = err instanceof Error ? err.message : String(err);
  return (
    status === 422 && /request changes on your own pull request/i.test(message)
  );
}

export async function postReview(
  octokit: Octokit,
  ref: PullRef,
  review: ReviewOutput,
  inline: readonly Finding[],
  dropped: readonly Note[],
  logger: Logger,
  opts: PostReviewOptions,
): Promise<string> {
  // Snapshot first, post second, clean up last: a failed post must never leave
  // the PR with its old comments gone and no replacement.
  // Snapshot first, post second, clean up last: a failed post must never leave
  // the PR with its old comments gone and no replacement. An empty refresh set
  // means "clean up nothing" (unknown history) — skip the lookup entirely.
  const prior =
    opts.refreshPaths?.size === 0
      ? EMPTY_SNAPSHOT
      : await snapshotPriorComments(
          octokit,
          ref,
          opts.reviewerName,
          opts.priorComments ?? "resolve",
          logger,
          scopeFor(opts.refreshPaths, opts.headPaths),
        );

  const hasBlocker = [
    ...inline,
    ...(opts.overflow ?? []),
    ...review.concerns,
  ].some((f) => f.severity === "blocker");
  const title = opts.reviewerName
    ? `Loupe · ${opts.reviewerName}`
    : "Loupe review";
  const tag = makeMarker(opts.reviewerName, opts.headSha);
  const summaryTag = makeSummaryMarker(opts.reviewerName, opts.headSha);
  const commitUrl = `https://github.com/${ref.owner}/${ref.repo}/commit/${opts.headSha}`;
  const degraded = opts.diagnostics ? isDegraded(opts.diagnostics) : false;
  const overflow = opts.overflow ?? [];
  const verdict = verdictLabel(inline, review, degraded, overflow);
  const scope = scopeLabel(opts.fileCount);
  const stats = statLine(inline, review, opts.fileCount, degraded, overflow);

  const inlineUrls = new Map<Finding, string>();
  if (inline.length > 0 || hasBlocker) {
    const reviewPayload = {
      ...ref,
      commit_id: opts.headSha,
      // GitHub requires content when a review has no inline comments. Keep that
      // body visually empty while preserving PR-level blocker verdicts.
      body: inline.length > 0 ? "" : tag,
      comments: inline.map((f) => ({
        path: f.path,
        line: f.line,
        ...(f.startLine !== undefined && f.startLine < f.line
          ? { start_line: f.startLine, start_side: "RIGHT" as const }
          : {}),
        body: formatInlineComment(f, opts.reviewerName, tag),
      })),
    };
    let createdReviewId: number | undefined;
    try {
      const created = await octokit.pulls.createReview({
        ...reviewPayload,
        event: hasBlocker ? "REQUEST_CHANGES" : "COMMENT",
      });
      createdReviewId = created?.data?.id;
    } catch (err) {
      // GitHub rejects REQUEST_CHANGES (422) when the token's identity authored
      // the PR, e.g. bot-opened promotion PRs reviewed with the same
      // github-actions token. Still post the findings as a plain COMMENT
      // review; the blocker severity stays visible on each comment and in the
      // summary, only the changes-requested verdict is lost.
      if (!hasBlocker || !isOwnPullRequestRejection(err)) throw err;
      logger.warn(
        "cannot request changes on own pull request; posting blocker findings as a COMMENT review",
      );
      const created = await octokit.pulls.createReview({
        ...reviewPayload,
        event: "COMMENT",
      });
      createdReviewId = created?.data?.id;
    }

    if (
      inline.length > 0 &&
      typeof createdReviewId === "number" &&
      typeof octokit.paginate === "function" &&
      typeof octokit.pulls.listCommentsForReview === "function"
    ) {
      try {
        const posted = await octokit.paginate(
          octokit.pulls.listCommentsForReview,
          { ...ref, review_id: createdReviewId, per_page: 100 },
          capPages(),
        );
        const remaining = [...posted];
        for (const f of inline) {
          const idx = remaining.findIndex(
            (c) =>
              c.path === f.path &&
              (c.line === f.line || c.original_line === f.line) &&
              typeof c.html_url === "string" &&
              c.html_url.length > 0,
          );
          if (idx >= 0) {
            const [matched] = remaining.splice(idx, 1);
            if (matched?.html_url) inlineUrls.set(f, matched.html_url);
          }
        }
      } catch (err) {
        logger.debug(
          "Could not look up inline comment URLs; falling back to commit blob links",
          { error: err instanceof Error ? err.message : String(err) },
        );
      }
    }
  }

  const summaryBody = renderReviewBody({
    ref,
    title,
    reviewerName: opts.reviewerName ?? "default",
    verdict,
    scope,
    stats,
    review,
    inline,
    inlineUrls,
    overflow,
    dropped,
    diagnostics: opts.diagnostics,
    degraded,
    headSha: opts.headSha,
    commitUrl,
    summaryTag,
    combined: Boolean(opts.deferSummary),
  });

  if (!opts.deferSummary) {
    const self = await getSelfLogin(octokit);
    const comments = await listIssueComments(octokit, ref);
    const priorSummary = comments
      .reverse()
      .find(
        (comment) =>
          comment.user?.login === self &&
          comment.body?.includes(summaryMarkerPrefix(opts.reviewerName)) &&
          !comment.body.includes(COMBINED_SUMMARY_MARKER) &&
          !comment.body.includes("<!-- loupe:summary:stale -->"),
      );
    if (priorSummary) {
      await octokit.issues.updateComment({
        owner: ref.owner,
        repo: ref.repo,
        comment_id: priorSummary.id,
        body: summaryBody,
      });
    } else {
      await octokit.issues.createComment({
        owner: ref.owner,
        repo: ref.repo,
        issue_number: ref.pull_number,
        body: summaryBody,
      });
    }
  }

  await cleanupPriorComments(octokit, ref, prior, logger);
  return summaryBody;
}

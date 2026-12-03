import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";

import { Octokit } from "@octokit/rest";

import type { Logger } from "@loupe/logger";

import type { DiffFile } from "./diff";
import {
  anchorLabel,
  type Finding,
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

/** Normalize a finding body by stripping markers, severity prefix, and excess whitespace. */
export function normalizeFindingBody(body: string): string {
  return body
    .replace(/<!--[^]*?-->/g, " ")
    .replace(/^\s*\S*\s*\*\*[a-z]+\*\*\s*/i, "")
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

function renderDiagnostics(d: ReviewDiagnostics): string {
  const rows = [
    `- review: ${
      d.mode === "fallback" ? "headless fallback (agentic run failed)" : d.mode
    }`,
    `- verification: ${d.verify}${d.typeCheck === "ran" ? " (+ type-check ground truth)" : ""}`,
    `- scope: ${d.incremental}${d.incremental === "unknown" ? " (history lookup failed; prior comments kept)" : ""}`,
    `- dropped: ${d.malformedDropped.findings} malformed finding(s), ${d.malformedDropped.concerns} malformed concern(s), ${d.outOfScopeDropped} out of scope, ${d.profileDropped} below profile, ${d.verifyDropped} rejected by verification, ${d.dismissedDropped} already resolved by a human, ${d.cappedDropped} demoted by the comment cap, ${d.crossReviewerDropped} duplicate of another reviewer`,
    `- off-diff notes published: ${d.offDiff}${
      d.salvagedFindings > 0
        ? ` (${d.salvagedFindings} salvaged from malformed finding(s))`
        : ""
    }`,
    // Only surface an ensemble row when a leg was actually lost. A clean
    // ensemble has nothing to flag, and a non-ensemble run has no ensemble to
    // report on — rendering "all models completed" for either would be noise
    // (and a plain single-model review isn't an ensemble at all).
    ...(d.degradedLegs.length > 0
      ? [
          `- ensemble: ⚠️ degraded — ${d.degradedLegs.length} model(s) failed and dropped: ${d.degradedLegs.join(", ")}`,
        ]
      : []),
  ];
  return `<details><summary>Run details</summary>\n\n${rows.join("\n")}\n\n</details>`;
}

/** One-line severity tally across inline findings + PR-level concerns. */
function statLine(
  inline: readonly Finding[],
  review: ReviewOutput,
  fileCount: number,
  degraded: boolean,
  overflow: readonly Finding[] = [],
): string {
  const all = [...inline, ...overflow, ...review.concerns];
  const n = (s: Finding["severity"]): number =>
    all.filter((f) => f.severity === s).length;
  const bits: string[] = [];
  if (n("blocker")) bits.push(`🔴 ${n("blocker")}`);
  if (n("warning")) bits.push(`🟡 ${n("warning")}`);
  if (n("nit")) bits.push(`🔵 ${n("nit")}`);
  if (bits.length === 0) bits.push("✅ no issues");
  bits.push(`${fileCount} file${fileCount === 1 ? "" : "s"}`);
  if (degraded) bits.push("⚠️ degraded run");
  return bits.join(" · ");
}

/** Assemble the rich Markdown review body from the structured review output. */
function renderReviewBody(
  title: string,
  stats: string,
  review: ReviewOutput,
  inline: readonly Finding[],
  dropped: readonly Note[],
  diagnostics: ReviewDiagnostics | undefined,
  tag: string,
): string {
  const parts: string[] = [`### 🔍 ${title}\n\n${stats}`];
  if (review.summary.trim()) parts.push(review.summary.trim());

  // Concern details and note bodies are Markdown and may span paragraphs or
  // code fences, so each one is its own block rather than a bullet.
  if (review.concerns.length > 0) {
    parts.push(
      `#### Concerns\n\n${review.concerns
        .map(
          (c) =>
            `${SEV_EMOJI[c.severity]} **${c.title}**\n\n${c.detail.trim()}`,
        )
        .join("\n\n")}`,
    );
  }
  if (review.highlights.length > 0) {
    parts.push(
      `#### Highlights\n${review.highlights.map((h) => `- ✅ ${h}`).join("\n")}`,
    );
  }
  if (inline.length > 0) {
    parts.push(
      `_${inline.length} inline comment${inline.length === 1 ? "" : "s"} on the diff below._`,
    );
  }
  if (review.diagram) {
    parts.push("```mermaid\n" + review.diagram + "\n```");
  }
  if (dropped.length > 0) {
    parts.push(
      `<details><summary>Other notes (${dropped.length})</summary>\n\n${dropped
        .map(
          (f) =>
            `${SEV_EMOJI[f.severity]} \`${anchorLabel(f)}\`${
              f.line === undefined ? " _unanchored_" : ""
            }\n\n${f.body.trim()}`,
        )
        .join("\n\n")}\n\n</details>`,
    );
  }
  if (diagnostics) parts.push(renderDiagnostics(diagnostics));
  parts.push(tag);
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
      return priorBody
        .slice(markedStart + startMarker.length + 1, markedEnd)
        .trim();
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
function isNoUpdateStub(content: string): boolean {
  const trimmed = content.trim();
  return (
    /^## [^\n]+\n\n_Not run: [^\n]*_$/s.test(trimmed) ||
    /^## [^\n]+\n\n\u23F8\uFE0F Skipped: /.test(trimmed)
  );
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
      return priorSection
        ? `<!-- loupe:section:${reviewer}:start -->\n${priorSection}\n\n> ℹ️ Not updated in this run.\n<!-- loupe:section:${reviewer}:end -->`
        : section;
    },
  );

  // Backward compatibility for callers/new bodies created before section
  // boundaries were introduced.
  return marked.replace(
    /## ([^\n]+)\n\n(_Not run: [^\n]*_|\u23F8\uFE0F Skipped: [^\n]*)(?=\n\n---|$)/g,
    (stub, reviewer: string) => {
      const priorSection = priorReviewerSection(priorBody, reviewer);
      return priorSection
        ? `${priorSection}\n\n> ℹ️ Not updated in this run.`
        : stub;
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
  const mergedBody = preserveSkippedSummarySections(body, prior?.body);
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
    ? `loupe · ${opts.reviewerName}`
    : "loupe review";
  const tag = makeMarker(opts.reviewerName, opts.headSha);
  const summaryTag = makeSummaryMarker(opts.reviewerName, opts.headSha);
  const shortSha = opts.headSha.slice(0, 7);
  const lastReviewed = `Last reviewed commit: [\`${shortSha}\`](https://github.com/${ref.owner}/${ref.repo}/commit/${opts.headSha})`;
  const degraded = opts.diagnostics ? isDegraded(opts.diagnostics) : false;
  const stats = statLine(
    inline,
    review,
    opts.fileCount,
    degraded,
    opts.overflow,
  );
  const summaryBody = renderReviewBody(
    title,
    stats,
    review,
    inline,
    dropped,
    opts.diagnostics,
    `${lastReviewed}\n\n${summaryTag}`,
  );

  if (inline.length > 0 || hasBlocker) {
    const review = {
      ...ref,
      // GitHub requires content when a review has no inline comments. Keep that
      // body visually empty while preserving PR-level blocker verdicts.
      body: inline.length > 0 ? "" : tag,
      comments: inline.map((f) => ({
        path: f.path,
        line: f.line,
        body: `${SEV_EMOJI[f.severity]} **${f.severity}** ${f.body}\n\n${tag}`,
      })),
    };
    try {
      await octokit.pulls.createReview({
        ...review,
        event: hasBlocker ? "REQUEST_CHANGES" : "COMMENT",
      });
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
      await octokit.pulls.createReview({ ...review, event: "COMMENT" });
    }
  }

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

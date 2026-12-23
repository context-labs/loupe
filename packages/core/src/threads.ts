import type { Octokit } from "@octokit/rest";

import { FINDING_FP_STRIP_RE, parseFindingFingerprint } from "./fingerprint";
import {
  getSelfLogin,
  isBotLogin,
  isSameActor,
  type PullRef,
} from "./github-actor";
import { stripLoupeDrawers } from "./markdown-enrich";
import { severityRank, type Severity } from "./types";

export {
  computeFindingFingerprint,
  extractCodeContext,
  FINDING_FP_MARKER_RE,
  findingFingerprintMarker,
  parseFindingFingerprint,
  type ExtractedCodeContext,
  type FindingFingerprintInput,
} from "./fingerprint";

const MAX_PAGES = 20;

const SEVERITY_MAP: ReadonlyMap<string, Severity> = new Map<string, Severity>([
  ["blocker", "blocker"],
  ["critical", "blocker"],
  ["high", "blocker"],
  ["error", "blocker"],
  ["warning", "warning"],
  ["major", "warning"],
  ["medium", "warning"],
  ["moderate", "warning"],
  ["nit", "nit"],
  ["minor", "nit"],
  ["low", "nit"],
  ["info", "nit"],
  ["trivial", "nit"],
  ["suggestion", "nit"],
]);

const EMOJI_SEVERITY: ReadonlyMap<string, Severity> = new Map<string, Severity>(
  [
    ["🔴", "blocker"],
    ["🟡", "warning"],
    ["🔵", "nit"],
  ],
);

const SEVERITY_EMOJI: Record<Severity, string> = {
  blocker: "🔴",
  warning: "🟡",
  nit: "🔵",
};

export type LoupeThreadReply = {
  readonly id?: number;
  readonly author: string;
  readonly authorAssociation?: string;
  readonly isBot?: boolean;
  readonly authorMissing?: boolean;
  readonly body: string;
  /** True when the raw comment body began with whitespace (stripped in `body`). */
  readonly hasLeadingWhitespace?: boolean;
  readonly url?: string;
  readonly createdAt?: string;
};

export type LoupeThread = {
  readonly threadId: string;
  readonly rootCommentId?: number;
  readonly fingerprint?: string;
  readonly scope?: string;
  readonly reviewer: string;
  readonly severity: Severity | undefined;
  readonly title: string | undefined;
  readonly body: string;
  readonly path: string;
  readonly line: number | null;
  readonly isResolved: boolean;
  readonly resolvedBy?: string;
  readonly isOutdated: boolean;
  /**
   * GraphQL `viewerCanResolve` for the authenticated actor. `undefined` when
   * omitted by the payload (older/mock responses); callers must treat only an
   * explicit `false` as "cannot resolve".
   */
  readonly viewerCanResolve?: boolean;
  readonly commentsTruncated?: boolean;
  readonly url: string;
  readonly sha: string;
  readonly replies: readonly LoupeThreadReply[];
};

export type ListLoupeThreadsOptions = {
  readonly unresolvedOnly?: boolean;
  readonly reviewer?: string;
  /**
   * When true, skip replies with missing/bot authors or untrusted
   * `authorAssociation` (outside OWNER/MEMBER/COLLABORATOR) before applying
   * the per-thread reply cap. Note: under a repo-scoped `GITHUB_TOKEN`,
   * private org members may report `CONTRIBUTOR` or `NONE`, so callers that
   * verify authoritative repository push permission should leave this `false`.
   */
  readonly trustedAssociationsOnly?: boolean;
  /**
   * Maximum replies retained per thread (default 50). Set to `null` to keep all
   * fetched replies (still bounded by the GraphQL comment page cap) when the
   * caller applies its own authorization filter and cap afterward.
   */
  readonly maxRepliesPerThread?: number | null;
  /**
   * Verified authenticated login to match Loupe-authored threads against.
   * When provided, bypasses `getSelfLogin(octokit)` so callers with a strict
   * login lookup cannot be affected by any cached fallback state.
   */
  readonly selfLogin?: string;
};

const MAYBE_TRUSTED_REPLY_ASSOCIATIONS = new Set([
  "OWNER",
  "MEMBER",
  "COLLABORATOR",
]);

type ThreadsGraphqlCommentNode = {
  databaseId?: number | null;
  body: string;
  url: string;
  createdAt?: string | null;
  author: {
    __typename?: string | null;
    login?: string | null;
  } | null;
  authorAssociation?: string | null;
  replyTo: { id: string } | null;
} | null;

type ThreadsGraphqlPage = {
  repository: {
    pullRequest: {
      reviewThreads: {
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
        nodes: ReadonlyArray<{
          id: string;
          path: string;
          line: number | null;
          originalLine?: number | null;
          isResolved: boolean;
          resolvedBy?: { readonly login?: string | null } | null;
          isOutdated?: boolean;
          viewerCanResolve?: boolean | null;
          comments: {
            pageInfo?: {
              hasNextPage: boolean;
              endCursor: string | null;
            } | null;
            nodes: ReadonlyArray<ThreadsGraphqlCommentNode>;
          };
        } | null>;
      };
    };
  };
};

type ThreadCommentsGraphqlPage = {
  node: {
    comments?: {
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
      nodes: ReadonlyArray<ThreadsGraphqlCommentNode>;
    } | null;
  } | null;
};

const LIST_LOUPE_THREADS_QUERY = `
query LoupeListThreads($owner: String!, $repo: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          path
          line
          originalLine
          isResolved
          resolvedBy { login }
          isOutdated
          viewerCanResolve
          comments(first: 50) {
            pageInfo { hasNextPage endCursor }
            nodes {
              databaseId
              body
              url
              createdAt
              author { __typename login }
              authorAssociation
              replyTo { id }
            }
          }
        }
      }
    }
  }
}`;

const LIST_THREAD_COMMENTS_QUERY = `
query LoupeListThreadComments($threadId: ID!, $after: String) {
  node(id: $threadId) {
    ... on PullRequestReviewThread {
      comments(first: 50, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          databaseId
          body
          url
          createdAt
          author { __typename login }
          authorAssociation
          replyTo { id }
        }
      }
    }
  }
}`;

const MAX_COMMENT_PAGES = 5;
const MAX_REPLIES_PER_THREAD = 50;
const MAX_REPLY_BODY_CHARS = 4_000;
const REPLY_TRUNCATION_SUFFIX = "... (truncated)";

export const COMMENT_SCOPE_RE = /^[A-Za-z0-9._-]+$/;
export const RESERVED_COMMENT_SCOPES: ReadonlySet<string> = new Set([
  "combined",
  "stale",
  "summary",
  "review",
  "patches",
  "blocker-upgrade",
  "baseline-reset",
  "state",
  "row",
  "section",
  "stub",
  "fp",
  "fid",
  "model",
]);

/**
 * Validate and normalize an optional `commentScope` slug. Empty/whitespace
 * resolves to `undefined` (unscoped default). Rejects characters outside
 * `[A-Za-z0-9._-]` and reserved internal marker namespaces (such as `"combined"`,
 * `"stale"`, `"summary"`, or `"review"`).
 */
export function normalizeCommentScope(scope?: string): string | undefined {
  const trimmed = scope?.trim();
  if (!trimmed) return undefined;
  if (
    !COMMENT_SCOPE_RE.test(trimmed) ||
    RESERVED_COMMENT_SCOPES.has(trimmed.toLowerCase())
  ) {
    throw new Error(
      `Invalid commentScope "${scope}": must contain only letters, digits, '.', '_', or '-' and must not use a reserved marker keyword`,
    );
  }
  return trimmed;
}

/**
 * Parse a `<reviewer>` or `<scope>:<reviewer>` marker token while rejecting
 * exact reserved tokens (`combined`, `stale`, and reserved scope namespaces).
 */
export function parseSummaryMarkerToken(
  token: string,
): { readonly scope?: string; readonly reviewer: string } | undefined {
  if (
    !token ||
    token === "combined" ||
    token === "stale" ||
    token.startsWith("combined:") ||
    token.startsWith("stale:")
  ) {
    return undefined;
  }
  const colonIdx = token.indexOf(":");
  if (colonIdx < 0) {
    return { reviewer: token };
  }
  const scope = token.slice(0, colonIdx);
  const reviewer = token.slice(colonIdx + 1);
  if (!scope || !reviewer || reviewer.includes(":")) return undefined;
  if (
    !COMMENT_SCOPE_RE.test(scope) ||
    RESERVED_COMMENT_SCOPES.has(scope.toLowerCase())
  ) {
    return undefined;
  }
  return { scope, reviewer };
}

const FINDING_MARKER_RE =
  /<!-- loupe:(?!summary:|review:|blocker-upgrade:)([^\s]+) sha=([0-9a-f]{7,40}) -->\s*$/;

const FINDING_FID_MARKER_RE = /\n*\s*<!-- loupe:fid:[0-9a-f]+ -->\s*/gi;
const FINDING_MODEL_MARKER_RE = /\n*\s*<!-- loupe:model:[^\n]*? -->\s*/gi;

export function parseFindingMarker(body: string):
  | {
      readonly reviewer: string;
      readonly sha: string;
      readonly scope?: string;
    }
  | undefined {
  const match = FINDING_MARKER_RE.exec(body);
  const rawToken = match?.[1];
  const sha = match?.[2];
  if (!rawToken || !sha) return undefined;
  if (!rawToken.includes(":")) return { reviewer: rawToken, sha };
  const parsed = parseSummaryMarkerToken(rawToken);
  if (!parsed) return undefined;
  return {
    reviewer: parsed.reviewer,
    sha,
    ...(parsed.scope ? { scope: parsed.scope } : {}),
  };
}

function parseSeverityWord(raw: string | undefined): Severity | undefined {
  if (!raw) return undefined;
  return SEVERITY_MAP.get(raw.toLowerCase().trim());
}

function stripGeneratedDrawers(body: string): string {
  return stripLoupeDrawers(body, ["referenced-code", "ai-prompt"]);
}

/**
 * Parse a Loupe inline comment body (v0.22.0, v0.19.4 titled/untitled headers,
 * and legacy `🔴 **blocker** ...` headers) into `{ severity, title, body }`.
 */
export function parseLoupeThreadComment(rawBody: string): {
  readonly severity: Severity | undefined;
  readonly title: string | undefined;
  readonly body: string;
} {
  const withoutMarker = rawBody
    .replace(
      /\n*\s*<!-- loupe:(?!summary:|review:)[^\s]+ sha=[0-9a-f]{7,40} -->\s*$/,
      "",
    )
    .replace(FINDING_FID_MARKER_RE, "\n")
    .replace(FINDING_FP_STRIP_RE, "\n")
    .replace(FINDING_MODEL_MARKER_RE, "\n")
    .trim();

  // v0.19.4+ / v0.22.0 titled format:
  // #### 🔴 Short finding title
  // <sub>**Blocker** · `reviewer` · [View in diff](...)</sub>
  //
  // Body...
  const titledMatch =
    /^\s*####\s+(?:(🔴|🟡|🔵)\s+)?([^\r\n]+)\r?\n<sub>\*\*([a-z]+)\*\*(?:(?!<\/sub>)[^\r\n])*<\/sub>\s*/i.exec(
      withoutMarker,
    );
  if (titledMatch) {
    const emoji = titledMatch[1];
    const title = titledMatch[2]?.trim() || undefined;
    const severity =
      parseSeverityWord(titledMatch[3]) ??
      (emoji ? EMOJI_SEVERITY.get(emoji) : undefined);
    const body = stripGeneratedDrawers(
      withoutMarker.slice(titledMatch[0].length),
    );
    return { severity, title, body };
  }

  // v0.19.4+ untitled (`🟡 **Warning** · \`reviewer\`\n\nBody`) or legacy
  // (`🔴 **blocker** Body`). Keep `[:-]` separator strictly same-line so a
  // markdown bullet (`- item`) on the next line is never stripped.
  const headerMatch =
    /^\s*(?:(🔴|🟡|🔵)\s*)?\*\*([a-z]+)\*\*(?:[ \t]*·[ \t]*`[^`]+`){0,2}(?:[ \t]*·[ \t]*(?:🤝[ \t]*\d+\/\d+(?:[ \t]*\([^\r\n)]+\))?|🔎(?:[ \t]*\d+\/\d+)?(?:[ \t]*\([^\r\n)]+\))?(?:[ \t]*·)?[ \t]*verified(?:[ \t]+by[ \t]+`[^`]+`)?))?(?:[ \t]*·[ \t]*verified[ \t]+by[ \t]+`[^`]+`)?(?:[ \t]*·[ \t]*\[[^\]]+\]\([^)]+\))?(?:[ \t]*[:-][ \t]+|[ \t]*\r?\n\s*|[ \t]+|$)/i.exec(
      withoutMarker,
    );
  if (headerMatch) {
    const emoji = headerMatch[1];
    const severity =
      parseSeverityWord(headerMatch[2]) ??
      (emoji ? EMOJI_SEVERITY.get(emoji) : undefined);
    const body = stripGeneratedDrawers(
      withoutMarker.slice(headerMatch[0].length),
    );
    return { severity, title: undefined, body };
  }

  // Fallback: detect leading severity emoji without bold label.
  const emojiOnly = /^\s*(🔴|🟡|🔵)\s+/.exec(withoutMarker);
  if (emojiOnly?.[1]) {
    return {
      severity: EMOJI_SEVERITY.get(emojiOnly[1]),
      title: undefined,
      body: stripGeneratedDrawers(withoutMarker.slice(emojiOnly[0].length)),
    };
  }

  return {
    severity: undefined,
    title: undefined,
    body: stripGeneratedDrawers(withoutMarker),
  };
}

function isLoupeAuthor(
  author:
    | { readonly __typename?: string | null; readonly login?: string | null }
    | null
    | undefined,
  self: string | undefined,
): boolean {
  if (!author?.login) return false;
  if (self) return isSameActor(author.login, self);
  if (author.__typename === "Bot") return true;
  if (isBotLogin(author.login)) return true;
  return false;
}

export type ListLoupeThreadsResult = {
  readonly threads: LoupeThread[];
  readonly truncated: boolean;
};

/**
 * Fetch and parse Loupe-authored review threads on a pull request via GraphQL,
 * returning both the parsed threads and whether pagination hit its cap.
 */
export async function listLoupeThreadsWithMeta(
  octokit: Octokit,
  ref: PullRef,
  opts: ListLoupeThreadsOptions = {},
): Promise<ListLoupeThreadsResult> {
  let self: string | undefined = opts.selfLogin;
  if (
    self === undefined &&
    typeof octokit.users?.getAuthenticated === "function"
  ) {
    self = await getSelfLogin(octokit);
  }

  const threads: LoupeThread[] = [];
  let after: string | null = null;
  let pages = 0;

  do {
    const page: ThreadsGraphqlPage = await octokit.graphql(
      LIST_LOUPE_THREADS_QUERY,
      {
        owner: ref.owner,
        repo: ref.repo,
        number: ref.pull_number,
        after,
      },
    );
    const conn = page.repository.pullRequest.reviewThreads;
    for (const thread of conn.nodes) {
      if (!thread) continue;
      if (opts.unresolvedOnly && thread.isResolved) continue;
      const root = thread.comments.nodes[0];
      if (!root || root.replyTo) continue;
      if (!isLoupeAuthor(root.author, self)) continue;

      const marker = parseFindingMarker(root.body);
      if (!marker) continue;
      if (opts.reviewer && marker.reviewer !== opts.reviewer) continue;

      const parsed = parseLoupeThreadComment(root.body);
      const allComments: ThreadsGraphqlCommentNode[] = [
        ...thread.comments.nodes,
      ];
      let commentAfter = thread.comments.pageInfo?.hasNextPage
        ? (thread.comments.pageInfo.endCursor ?? null)
        : null;
      let commentPages = 0;
      while (commentAfter && commentPages < MAX_COMMENT_PAGES) {
        const commentPage: ThreadCommentsGraphqlPage = await octokit.graphql(
          LIST_THREAD_COMMENTS_QUERY,
          {
            threadId: thread.id,
            after: commentAfter,
          },
        );
        const commentConn = commentPage.node?.comments;
        if (!commentConn) break;
        allComments.push(...commentConn.nodes);
        commentAfter = commentConn.pageInfo.hasNextPage
          ? commentConn.pageInfo.endCursor
          : null;
        commentPages++;
      }

      const rawReplies = allComments.slice(1).filter((c) => Boolean(c));
      const replyCap =
        opts.maxRepliesPerThread === null
          ? Number.POSITIVE_INFINITY
          : Math.max(0, opts.maxRepliesPerThread ?? MAX_REPLIES_PER_THREAD);
      let keptTruncated = false;
      const replies: LoupeThreadReply[] = [];
      for (const comment of rawReplies) {
        if (!comment) continue;
        const trimmed = comment.body.trim();
        if (!trimmed) continue;
        const hasLeadingWhitespace = comment.body !== comment.body.trimStart();
        const rawLogin = comment.author?.login?.trim();
        const replyIsBot =
          comment.author?.__typename === "Bot" ||
          (rawLogin ? isBotLogin(rawLogin) : false);
        if (opts.trustedAssociationsOnly) {
          const assoc = comment.authorAssociation?.trim().toUpperCase();
          if (
            !rawLogin ||
            replyIsBot ||
            !assoc ||
            !MAYBE_TRUSTED_REPLY_ASSOCIATIONS.has(assoc)
          ) {
            continue;
          }
        }
        if (replies.length >= replyCap) {
          keptTruncated = true;
          break;
        }
        const body =
          trimmed.length > MAX_REPLY_BODY_CHARS
            ? `${trimmed.slice(0, MAX_REPLY_BODY_CHARS - REPLY_TRUNCATION_SUFFIX.length)}${REPLY_TRUNCATION_SUFFIX}`
            : trimmed;
        replies.push({
          ...(typeof comment.databaseId === "number"
            ? { id: comment.databaseId }
            : {}),
          author: rawLogin || "unknown",
          ...(!rawLogin ? { authorMissing: true } : {}),
          ...(replyIsBot ? { isBot: true } : {}),
          ...(comment.authorAssociation
            ? { authorAssociation: comment.authorAssociation }
            : {}),
          body,
          ...(hasLeadingWhitespace ? { hasLeadingWhitespace: true } : {}),
          ...(comment.url ? { url: comment.url } : {}),
          ...(comment.createdAt ? { createdAt: comment.createdAt } : {}),
        });
      }
      const commentsTruncated = Boolean(commentAfter) || keptTruncated;

      const fingerprint = parseFindingFingerprint(root.body);
      const resolvedByLogin = thread.resolvedBy?.login ?? undefined;
      threads.push({
        threadId: thread.id,
        ...(typeof root.databaseId === "number"
          ? { rootCommentId: root.databaseId }
          : {}),
        ...(fingerprint ? { fingerprint } : {}),
        ...(marker.scope ? { scope: marker.scope } : {}),
        reviewer: marker.reviewer,
        severity: parsed.severity,
        title: parsed.title,
        body: parsed.body,
        path: thread.path,
        line: thread.line ?? thread.originalLine ?? null,
        isResolved: thread.isResolved,
        ...(resolvedByLogin ? { resolvedBy: resolvedByLogin } : {}),
        isOutdated: Boolean(thread.isOutdated),
        ...(typeof thread.viewerCanResolve === "boolean"
          ? { viewerCanResolve: thread.viewerCanResolve }
          : {}),
        ...(commentsTruncated ? { commentsTruncated: true } : {}),
        url: root.url,
        sha: marker.sha,
        replies,
      });
    }
    after = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
  } while (after && ++pages < MAX_PAGES);

  const truncated = Boolean(after);
  threads.sort((a, b) => {
    if (a.isResolved !== b.isResolved) return a.isResolved ? 1 : -1;
    const rankA = a.severity ? severityRank(a.severity) : 99;
    const rankB = b.severity ? severityRank(b.severity) : 99;
    if (rankA !== rankB) return rankA - rankB;
    return (
      a.path.localeCompare(b.path) ||
      (a.line ?? 0) - (b.line ?? 0) ||
      a.reviewer.localeCompare(b.reviewer)
    );
  });
  return { threads, truncated };
}

/**
 * Fetch and parse Loupe-authored review threads on a pull request via GraphQL.
 * Paginates across all review threads (capped at 20 pages) without querying
 * deprecated fields.
 */
export async function listLoupeThreads(
  octokit: Octokit,
  ref: PullRef,
  opts: ListLoupeThreadsOptions = {},
): Promise<LoupeThread[]> {
  const { threads } = await listLoupeThreadsWithMeta(octokit, ref, opts);
  return threads;
}

/** Render structured Loupe threads into crisp, scannable terminal output. */
export function formatThreadsText(threads: readonly LoupeThread[]): string {
  if (threads.length === 0) return "No matching Loupe threads.";

  const unresolved = threads.filter((t) => !t.isResolved).length;
  const resolved = threads.length - unresolved;
  const lines: string[] = [
    `Found ${threads.length} Loupe thread(s) (${unresolved} open, ${resolved} resolved)`,
    "",
  ];

  for (const t of threads) {
    const status = t.isResolved ? "[RESOLVED]" : "[OPEN]";
    const outdated = t.isOutdated ? " [OUTDATED]" : "";
    const sevIcon = t.severity ? SEVERITY_EMOJI[t.severity] : "*";
    const sevLabel = t.severity ?? "unknown";
    const location = t.line === null ? t.path : `${t.path}:${t.line}`;
    const titlePart = t.title ? ` - ${t.title}` : "";
    lines.push(
      `${status}${outdated} ${sevIcon} ${sevLabel} ${location} (${t.reviewer})${titlePart}`,
    );
    lines.push(`  id: ${t.threadId}${t.url ? ` | ${t.url}` : ""}`);
    if (t.body) {
      for (const bodyLine of t.body.split(/\r?\n/)) {
        lines.push(`  ${bodyLine}`);
      }
    }
    for (const r of t.replies) {
      const compact = r.body.replace(/\s+/g, " ").trim();
      lines.push(`  Reply (@${r.author}): ${compact}`);
    }
    lines.push("");
  }

  return lines.join("\n").trimEnd();
}

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Octokit } from "@octokit/rest";
import { describe, expect, it, vi } from "vitest";

import {
  computeFindingFingerprint,
  extractCodeContext,
  findingFingerprintMarker,
  formatThreadsText,
  listLoupeThreads,
  listLoupeThreadsWithMeta,
  parseFindingFingerprint,
  parseLoupeThreadComment,
} from "../src/index";

const REF = { owner: "context-labs", repo: "loupe", pull_number: 42 };
const SHA = "a".repeat(40);

type MockThreadNode = {
  id: string;
  path: string;
  line: number | null;
  originalLine?: number | null;
  isResolved: boolean;
  resolvedBy?: { readonly login?: string | null } | null;
  isOutdated?: boolean;
  comments: {
    nodes: Array<{
      databaseId?: number | null;
      body: string;
      url: string;
      createdAt?: string | null;
      author: { __typename?: string; login: string } | null;
      authorAssociation?: string | null;
      replyTo: { id: string } | null;
    }>;
  };
};

function makeMockOctokit(
  pages: Array<{
    nodes: MockThreadNode[];
    hasNextPage: boolean;
    endCursor: string | null;
  }>,
  selfLogin = "github-actions[bot]",
) {
  const queries: Array<{ query: string; variables: Record<string, unknown> }> =
    [];
  let idx = 0;
  const graphql = vi.fn(
    async (query: string, variables: Record<string, unknown>) => {
      queries.push({ query, variables });
      const page = pages[idx++] ?? {
        nodes: [],
        hasNextPage: false,
        endCursor: null,
      };
      return {
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: {
                hasNextPage: page.hasNextPage,
                endCursor: page.endCursor,
              },
              nodes: page.nodes,
            },
          },
        },
      };
    },
  );
  const octokit = {
    graphql,
    users: {
      getAuthenticated: vi.fn(async () => ({ data: { login: selfLogin } })),
    },
  } as unknown as Octokit;
  return { octokit, graphql, queries };
}

describe("parseLoupeThreadComment", () => {
  it("parses v0.19.4 titled header with reviewer chip", () => {
    const raw = [
      "#### 🔴 Unhandled null dereference",
      "<sub>**Blocker** · `code`</sub>",
      "",
      "`user.id` throws when `user` is null.",
      "",
      `<!-- loupe:code sha=${SHA} -->`,
    ].join("\n");

    expect(parseLoupeThreadComment(raw)).toEqual({
      severity: "blocker",
      title: "Unhandled null dereference",
      body: "`user.id` throws when `user` is null.",
    });
  });

  it("parses v0.19.4 titled header without reviewer chip", () => {
    const raw = [
      "#### 🟡 Missing index on foreign key",
      "<sub>**Warning**</sub>",
      "",
      "Add an index on `team_id` to prevent full scans.",
      "",
      `<!-- loupe:default sha=${SHA} -->`,
    ].join("\n");

    expect(parseLoupeThreadComment(raw)).toEqual({
      severity: "warning",
      title: "Missing index on foreign key",
      body: "Add an index on `team_id` to prevent full scans.",
    });
  });

  it("parses v0.19.4 untitled header with reviewer chip and preserves leading markdown bullets", () => {
    const raw = [
      "🔵 **Nit** · `style`",
      "",
      "- Prefer `const` over `let` here.",
      "- Keep helper private.",
      "",
      `<!-- loupe:style sha=${SHA} -->`,
    ].join("\n");

    expect(parseLoupeThreadComment(raw)).toEqual({
      severity: "nit",
      title: undefined,
      body: "- Prefer `const` over `let` here.\n- Keep helper private.",
    });
  });

  it("parses legacy pre-v0.19.4 single-line header", () => {
    const raw = [
      "🔴 **blocker** Race condition on shared cache map.",
      "",
      `<!-- loupe:code sha=${SHA} -->`,
    ].join("\n");

    expect(parseLoupeThreadComment(raw)).toEqual({
      severity: "blocker",
      title: undefined,
      body: "Race condition on shared cache map.",
    });
  });

  it("parses v0.22.0 inline comments with View in diff link, TIP callout, generated drawers, and fid marker", () => {
    const raw = [
      "#### 🔴 Unchecked null dereference in token refresh",
      "<sub>**Blocker** · `security` · [View in diff](https://github.com/context-labs/loupe/pull/42/files#diff-abcR42)</sub>",
      "",
      "`payload.sub` throws when `refreshToken` expires.",
      "",
      "> [!TIP]",
      "> Guard `if (!payload?.sub) return null;` before reading the subject.",
      "",
      "<details>",
      "<summary>Referenced code: `src/auth.ts:40-44`</summary>",
      "",
      "```ts",
      "const sub = payload.sub;",
      "```",
      "",
      "</details>",
      "",
      "<details>",
      "<summary>Prompt for AI agent</summary>",
      "",
      "Fix null dereference in src/auth.ts:42 by guarding payload.sub.",
      "",
      "</details>",
      "",
      "<!-- loupe:fid:0123456789abcdef -->",
      `<!-- loupe:security sha=${SHA} -->`,
    ].join("\n");

    const parsed = parseLoupeThreadComment(raw);
    expect(parsed.severity).toBe("blocker");
    expect(parsed.title).toBe("Unchecked null dereference in token refresh");
    expect(parsed.body).toBe(
      [
        "`payload.sub` throws when `refreshToken` expires.",
        "",
        "> [!TIP]",
        "> Guard `if (!payload?.sub) return null;` before reading the subject.",
      ].join("\n"),
    );
    expect(parsed.body).not.toContain("Prompt for AI agent");
    expect(parsed.body).not.toContain("Referenced code");
    expect(parsed.body).not.toContain("loupe:fid:");
  });

  it("parses titled and untitled inline comments carrying consensus badges cleanly", () => {
    const titledConsensus = [
      "#### 🔴 Missing HMAC verification",
      "<sub>**Blocker** · `security` · 🤝 2/3 · [View in diff](https://github.com/context-labs/loupe/pull/42/files#diff-abcR10)</sub>",
      "",
      "Payload is parsed before signature verification.",
      "",
      `<!-- loupe:security sha=${SHA} -->`,
    ].join("\n");
    expect(parseLoupeThreadComment(titledConsensus)).toEqual({
      severity: "blocker",
      title: "Missing HMAC verification",
      body: "Payload is parsed before signature verification.",
    });

    const titledMinority = [
      "#### 🟡 Unbounded retry loop",
      "<sub>**Warning** · `code` · 🔎 1/2 · verified · [View in diff](https://github.com/context-labs/loupe/pull/42/files#diff-abcR20)</sub>",
      "",
      "Retry loop has no max attempts cap.",
      "",
      `<!-- loupe:code sha=${SHA} -->`,
    ].join("\n");
    expect(parseLoupeThreadComment(titledMinority)).toEqual({
      severity: "warning",
      title: "Unbounded retry loop",
      body: "Retry loop has no max attempts cap.",
    });

    const untitledConsensus = [
      "🔴 **Blocker** · `security` · 🤝 2/2",
      "",
      "SQL query uses raw string interpolation.",
      "",
      `<!-- loupe:security sha=${SHA} -->`,
    ].join("\n");
    expect(parseLoupeThreadComment(untitledConsensus)).toEqual({
      severity: "blocker",
      title: undefined,
      body: "SQL query uses raw string interpolation.",
    });

    const untitledMinority = [
      "🟡 **Warning** · `code` · 🔎 1/2 · verified",
      "",
      "Cache key ignores tenant id.",
      "",
      `<!-- loupe:code sha=${SHA} -->`,
    ].join("\n");
    expect(parseLoupeThreadComment(untitledMinority)).toEqual({
      severity: "warning",
      title: undefined,
      body: "Cache key ignores tenant id.",
    });
  });

  it("strips loupe:model markers and parses untitled headers with model chips and verified-by tags", () => {
    const untitledWithModels = [
      "🔴 **Blocker** · `security` · 🤝 2/2 (`gemini-4-neon`, `kimi-k3.1-pro`) · verified by `gpt-5.6-luna`",
      "",
      "Token verification skips audience check.",
      "",
      "<!-- loupe:model:flagged=gemini-4-neon,kimi-k3.1-pro;verified=gpt-5.6-luna -->",
      `<!-- loupe:security sha=${SHA} -->`,
    ].join("\n");
    expect(parseLoupeThreadComment(untitledWithModels)).toEqual({
      severity: "blocker",
      title: undefined,
      body: "Token verification skips audience check.",
    });

    const untitledSingleModel = [
      "🟡 **Warning** · `code` · `kimi-k3.1-pro` · [View in diff](https://github.com/org/repo/pull/1/files#diff-1R5)",
      "",
      "Retry loop lacks jitter.",
      "",
      "<!-- loupe:model:flagged=kimi-k3.1-pro -->",
      `<!-- loupe:code sha=${SHA} -->`,
    ].join("\n");
    expect(parseLoupeThreadComment(untitledSingleModel)).toEqual({
      severity: "warning",
      title: undefined,
      body: "Retry loop lacks jitter.",
    });
  });
});

describe("listLoupeThreads", () => {
  it("paginates across GraphQL pages, avoids deprecated fields, and parses threads + replies", async () => {
    const { octokit, queries } = makeMockOctokit([
      {
        hasNextPage: true,
        endCursor: "cursor-1",
        nodes: [
          {
            id: "PRRT_1",
            path: "src/auth.ts",
            line: 42,
            originalLine: 42,
            isResolved: false,
            isOutdated: false,
            comments: {
              nodes: [
                {
                  body: `#### 🔴 Token validation bypassed\n<sub>**Blocker** · \`security\`</sub>\n\nEmpty bearer header passes.\n\n<!-- loupe:security sha=${SHA} -->`,
                  url: "https://github.com/context-labs/loupe/pull/42#discussion_r1",
                  createdAt: "2026-12-05T10:00:00Z",
                  author: { __typename: "Bot", login: "github-actions" },
                  replyTo: null,
                },
                {
                  body: "Fixed in next commit.",
                  url: "https://github.com/context-labs/loupe/pull/42#discussion_r2",
                  createdAt: "2026-12-05T10:05:00Z",
                  author: { __typename: "User", login: "bob" },
                  authorAssociation: "COLLABORATOR",
                  replyTo: { id: "C_1" },
                },
              ],
            },
          },
          // Third-party bot quoting a Loupe marker: must be rejected when self is known
          {
            id: "PRRT_OTHER_BOT",
            path: "src/auth.ts",
            line: 15,
            isResolved: false,
            comments: {
              nodes: [
                {
                  body: `🔴 **blocker** Forged by third-party bot\n\n<!-- loupe:code sha=${SHA} -->`,
                  url: "https://github.com/context-labs/loupe/pull/42#discussion_r3b",
                  author: { __typename: "Bot", login: "third-party-bot[bot]" },
                  replyTo: null,
                },
              ],
            },
          },
          // Human quoting a Loupe marker: must be ignored
          {
            id: "PRRT_FORGED",
            path: "src/auth.ts",
            line: 10,
            isResolved: false,
            comments: {
              nodes: [
                {
                  body: `🔴 **blocker** Quoting bot\n\n<!-- loupe:code sha=${SHA} -->`,
                  url: "https://github.com/context-labs/loupe/pull/42#discussion_r3",
                  author: { __typename: "User", login: "stranger" },
                  replyTo: null,
                },
              ],
            },
          },
          // Summary marker: must be ignored
          {
            id: "PRRT_SUMMARY",
            path: "src/auth.ts",
            line: 1,
            isResolved: false,
            comments: {
              nodes: [
                {
                  body: `Summary text\n\n<!-- loupe:summary:code sha=${SHA} -->`,
                  url: "https://github.com/context-labs/loupe/pull/42#discussion_r4",
                  author: { __typename: "Bot", login: "github-actions" },
                  replyTo: null,
                },
              ],
            },
          },
        ],
      },
      {
        hasNextPage: false,
        endCursor: null,
        nodes: [
          {
            id: "PRRT_2",
            path: "src/db.ts",
            line: null,
            originalLine: 88,
            isResolved: true,
            isOutdated: true,
            comments: {
              nodes: [
                {
                  body: `🟡 **warning** Legacy warning text\n\n<!-- loupe:code sha=${SHA} -->`,
                  url: "https://github.com/context-labs/loupe/pull/42#discussion_r5",
                  author: { login: "github-actions[bot]" },
                  replyTo: null,
                },
              ],
            },
          },
          {
            id: "PRRT_3",
            path: "src/ui.ts",
            line: 12,
            isResolved: false,
            isOutdated: false,
            comments: {
              nodes: [
                {
                  body: `🔵 **Nit** · \`code\`\n\nMinor wording tweak.\n\n<!-- loupe:code sha=${SHA} -->`,
                  url: "https://github.com/context-labs/loupe/pull/42#discussion_r6",
                  author: { __typename: "Bot", login: "github-actions" },
                  replyTo: null,
                },
              ],
            },
          },
        ],
      },
    ]);

    const threads = await listLoupeThreads(octokit, REF);

    expect(queries).toHaveLength(2);
    expect(queries[0]?.variables.after).toBeNull();
    expect(queries[1]?.variables.after).toBe("cursor-1");
    expect(queries[0]?.query).not.toContain("projectCards");
    expect(queries[0]?.query).toContain("authorAssociation");

    expect(threads).toHaveLength(3);
    // Open threads sorted by severity first (blocker -> nit), then resolved
    expect(threads.map((t) => t.threadId)).toEqual([
      "PRRT_1",
      "PRRT_3",
      "PRRT_2",
    ]);

    expect(threads[0]).toEqual({
      threadId: "PRRT_1",
      reviewer: "security",
      severity: "blocker",
      title: "Token validation bypassed",
      body: "Empty bearer header passes.",
      path: "src/auth.ts",
      line: 42,
      isResolved: false,
      isOutdated: false,
      url: "https://github.com/context-labs/loupe/pull/42#discussion_r1",
      sha: SHA,
      replies: [
        {
          author: "bob",
          authorAssociation: "COLLABORATOR",
          body: "Fixed in next commit.",
          url: "https://github.com/context-labs/loupe/pull/42#discussion_r2",
          createdAt: "2026-12-05T10:05:00Z",
        },
      ],
    });

    // Outdated thread falls back to originalLine
    expect(threads[2]).toMatchObject({
      threadId: "PRRT_2",
      reviewer: "code",
      severity: "warning",
      title: undefined,
      body: "Legacy warning text",
      path: "src/db.ts",
      line: 88,
      isResolved: true,
      isOutdated: true,
    });
  });

  it("filters by unresolvedOnly and reviewer", async () => {
    const pages = [
      {
        hasNextPage: false,
        endCursor: null,
        nodes: [
          {
            id: "PRRT_OPEN_CODE",
            path: "a.ts",
            line: 1,
            isResolved: false,
            comments: {
              nodes: [
                {
                  body: `#### 🔴 Bug\n<sub>**Blocker** · \`code\`</sub>\n\nDetail.\n\n<!-- loupe:code sha=${SHA} -->`,
                  url: "https://example.test/1",
                  author: { __typename: "Bot", login: "github-actions" },
                  replyTo: null,
                },
              ],
            },
          },
          {
            id: "PRRT_RESOLVED_CODE",
            path: "b.ts",
            line: 2,
            isResolved: true,
            comments: {
              nodes: [
                {
                  body: `#### 🟡 Warn\n<sub>**Warning** · \`code\`</sub>\n\nDetail.\n\n<!-- loupe:code sha=${SHA} -->`,
                  url: "https://example.test/2",
                  author: { __typename: "Bot", login: "github-actions" },
                  replyTo: null,
                },
              ],
            },
          },
          {
            id: "PRRT_OPEN_SEC",
            path: "c.ts",
            line: 3,
            isResolved: false,
            comments: {
              nodes: [
                {
                  body: `#### 🔴 Sec\n<sub>**Blocker** · \`security\`</sub>\n\nDetail.\n\n<!-- loupe:security sha=${SHA} -->`,
                  url: "https://example.test/3",
                  author: { __typename: "Bot", login: "github-actions" },
                  replyTo: null,
                },
              ],
            },
          },
        ],
      },
    ];

    const unresolved = await listLoupeThreads(
      makeMockOctokit(pages).octokit,
      REF,
      { unresolvedOnly: true },
    );
    expect(unresolved.map((t) => t.threadId)).toEqual([
      "PRRT_OPEN_CODE",
      "PRRT_OPEN_SEC",
    ]);

    const codeOnly = await listLoupeThreads(
      makeMockOctokit(pages).octokit,
      REF,
      { reviewer: "code" },
    );
    expect(codeOnly.map((t) => t.threadId)).toEqual([
      "PRRT_OPEN_CODE",
      "PRRT_RESOLVED_CODE",
    ]);

    const both = await listLoupeThreads(makeMockOctokit(pages).octokit, REF, {
      unresolvedOnly: true,
      reviewer: "code",
    });
    expect(both.map((t) => t.threadId)).toEqual(["PRRT_OPEN_CODE"]);
  });

  it("paginates thread replies beyond the first 50 comments", async () => {
    const graphql = vi.fn(
      async (query: string, vars?: Record<string, unknown>) => {
        if (query.includes("LoupeListThreadComments")) {
          expect(vars?.threadId).toBe("PRRT_LONG");
          expect(vars?.after).toBe("c-page-1");
          return {
            node: {
              comments: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  {
                    body: "Reply on page 2",
                    url: "https://example.test/reply-2",
                    createdAt: "2026-04-02T00:00:00Z",
                    author: { __typename: "User", login: "bob" },
                    replyTo: { id: "root" },
                  },
                ],
              },
            },
          };
        }
        return {
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  {
                    id: "PRRT_LONG",
                    path: "src/a.ts",
                    line: 10,
                    originalLine: 10,
                    isResolved: false,
                    isOutdated: false,
                    comments: {
                      pageInfo: { hasNextPage: true, endCursor: "c-page-1" },
                      nodes: [
                        {
                          body: `#### 🟡 Check timeout\n<sub>**Warning** · \`code\`</sub>\n\nAdd timeout.\n\n<!-- loupe:code sha=${SHA} -->`,
                          url: "https://example.test/root",
                          author: {
                            __typename: "Bot",
                            login: "github-actions",
                          },
                          replyTo: null,
                        },
                        {
                          body: "Reply on page 1",
                          url: "https://example.test/reply-1",
                          createdAt: "2026-04-01T00:00:00Z",
                          author: { __typename: "User", login: "alice" },
                          replyTo: { id: "root" },
                        },
                      ],
                    },
                  },
                ],
              },
            },
          },
        };
      },
    );

    const result = await listLoupeThreads(
      { graphql } as unknown as Octokit,
      REF,
    );
    expect(result).toHaveLength(1);
    expect(result[0]?.replies.map((r) => r.body)).toEqual([
      "Reply on page 1",
      "Reply on page 2",
    ]);
  });

  it("requires isSameActor(author.login, self) when self is resolved and bounds reply count and body length", async () => {
    const hugeReply = "A".repeat(6_000);
    const manyReplies = Array.from({ length: 65 }, (_, idx) => ({
      databaseId: 100 + idx,
      body: idx === 0 ? hugeReply : `Reply #${idx}`,
      url: `https://example.test/r/${idx}`,
      createdAt: "2026-12-05T10:00:00Z",
      author: { __typename: "User", login: "alice" },
      authorAssociation: idx === 0 ? "OWNER" : "NONE",
      replyTo: { id: "C_ROOT" },
    }));

    const { octokit } = makeMockOctokit(
      [
        {
          hasNextPage: false,
          endCursor: null,
          nodes: [
            {
              id: "PRRT_PAT_OWN",
              path: "src/pat.ts",
              line: 5,
              isResolved: false,
              comments: {
                nodes: [
                  {
                    body: `🟡 **Warning** · \`code\`\n\nPAT finding.\n\n<!-- loupe:code sha=${SHA} -->`,
                    url: "https://example.test/pat",
                    author: { __typename: "User", login: "developer-alice" },
                    replyTo: null,
                  },
                  ...manyReplies,
                ],
              },
            },
            {
              id: "PRRT_OTHER_BOT",
              path: "src/pat.ts",
              line: 10,
              isResolved: false,
              comments: {
                nodes: [
                  {
                    body: `🔴 **Blocker** · \`code\`\n\nSpoofed by third-party bot.\n\n<!-- loupe:code sha=${SHA} -->`,
                    url: "https://example.test/spoof",
                    author: { __typename: "Bot", login: "evil-bot[bot]" },
                    replyTo: null,
                  },
                ],
              },
            },
          ],
        },
      ],
      "developer-alice",
    );

    const threads = await listLoupeThreads(octokit, REF);
    expect(threads.map((t) => t.threadId)).toEqual(["PRRT_PAT_OWN"]);
    expect(threads[0]?.replies).toHaveLength(50);
    expect(threads[0]?.replies[0]?.authorAssociation).toBe("OWNER");
    expect(threads[0]?.replies[0]?.body.length).toBeLessThanOrEqual(4_000);
    expect(threads[0]?.replies[0]?.body).toContain("... (truncated)");
    expect(threads[0]?.replies[1]?.authorAssociation).toBe("NONE");
  });

  it("marks GraphQL Bot replies without [bot] suffix as isBot and deleted authors as authorMissing", async () => {
    const { octokit } = makeMockOctokit(
      [
        {
          hasNextPage: false,
          endCursor: null,
          nodes: [
            {
              id: "PRRT_BOTS",
              path: "src/a.ts",
              line: 5,
              isResolved: false,
              comments: {
                nodes: [
                  {
                    databaseId: 10,
                    body: `🟡 **Warning** · \`code\`\n\nCheck input.\n\n<!-- loupe:code sha=${SHA} -->`,
                    url: "https://example.test/10",
                    author: { __typename: "Bot", login: "github-actions" },
                    replyTo: null,
                  },
                  {
                    databaseId: 11,
                    body: "Automated app comment",
                    url: "https://example.test/11",
                    author: { __typename: "Bot", login: "codecov" },
                    authorAssociation: "COLLABORATOR",
                    replyTo: { id: "C_10" },
                  },
                  {
                    databaseId: 12,
                    body: "Ghost account comment",
                    url: "https://example.test/12",
                    author: null,
                    authorAssociation: "NONE",
                    replyTo: { id: "C_10" },
                  },
                ],
              },
            },
          ],
        },
      ],
      "github-actions[bot]",
    );

    const threads = await listLoupeThreads(octokit, REF);
    expect(threads).toHaveLength(1);
    expect(threads[0]?.replies[0]).toMatchObject({
      author: "codecov",
      isBot: true,
      authorAssociation: "COLLABORATOR",
    });
    expect(threads[0]?.replies[1]).toMatchObject({
      author: "unknown",
      authorMissing: true,
      authorAssociation: "NONE",
    });
  });

  it("filters untrusted/bot replies before applying the 50-reply cap when trustedAssociationsOnly is enabled", async () => {
    const spamReplies = Array.from({ length: 60 }, (_, idx) => ({
      databaseId: 200 + idx,
      body: `Untrusted spam #${idx}`,
      url: `https://example.test/spam/${idx}`,
      author: { __typename: "User", login: "spammer" },
      authorAssociation: "NONE",
      replyTo: { id: "C_ROOT" },
    }));
    const maintainerReply = {
      databaseId: 999,
      body: "Maintainer decision after spam",
      url: "https://example.test/maintainer",
      author: { __typename: "User", login: "alice" },
      authorAssociation: "OWNER",
      replyTo: { id: "C_ROOT" },
    };

    const { octokit } = makeMockOctokit(
      [
        {
          hasNextPage: false,
          endCursor: null,
          nodes: [
            {
              id: "PRRT_FLOOD",
              path: "src/a.ts",
              line: 5,
              isResolved: false,
              comments: {
                nodes: [
                  {
                    databaseId: 100,
                    body: `🟡 **Warning** · \`code\`\n\nCheck input.\n\n<!-- loupe:code sha=${SHA} -->`,
                    url: "https://example.test/root",
                    author: { __typename: "Bot", login: "github-actions" },
                    replyTo: null,
                  },
                  ...spamReplies,
                  maintainerReply,
                ],
              },
            },
          ],
        },
      ],
      "github-actions[bot]",
    );

    const filtered = await listLoupeThreads(octokit, REF, {
      trustedAssociationsOnly: true,
    });
    expect(filtered[0]?.replies).toHaveLength(1);
    expect(filtered[0]?.replies[0]).toMatchObject({
      id: 999,
      author: "alice",
      authorAssociation: "OWNER",
      body: "Maintainer decision after spam",
    });
  });
});

describe("formatThreadsText", () => {
  it("renders empty state cleanly", () => {
    expect(formatThreadsText([])).toBe("No matching Loupe threads.");
  });

  it("formats open, resolved, outdated threads, metadata, and replies", () => {
    const out = formatThreadsText([
      {
        threadId: "PRRT_1",
        reviewer: "code",
        severity: "blocker",
        title: "Missing guard",
        body: "Check null before indexing.",
        path: "src/app.ts",
        line: 15,
        isResolved: false,
        isOutdated: false,
        url: "https://github.com/org/repo/pull/1#r1",
        sha: SHA,
        replies: [{ author: "alice", body: "Will fix shortly." }],
      },
      {
        threadId: "PRRT_2",
        reviewer: "migrations",
        severity: "warning",
        title: undefined,
        body: "Locking DDL detected.",
        path: "db/001.sql",
        line: null,
        isResolved: true,
        isOutdated: true,
        url: "https://github.com/org/repo/pull/1#r2",
        sha: SHA,
        replies: [],
      },
    ]);

    expect(out).toContain("Found 2 Loupe thread(s) (1 open, 1 resolved)");
    expect(out).toContain(
      "[OPEN] 🔴 blocker src/app.ts:15 (code) - Missing guard",
    );
    expect(out).toContain("id: PRRT_1 | https://github.com/org/repo/pull/1#r1");
    expect(out).toContain("Check null before indexing.");
    expect(out).toContain("Reply (@alice): Will fix shortly.");
    expect(out).toContain(
      "[RESOLVED] [OUTDATED] 🟡 warning db/001.sql (migrations)",
    );
    expect(out).not.toContain("\u2014");
  });
});

describe("stable code-context fingerprint (loupe:fp)", () => {
  it("survives a >15-line shift when lines are inserted above the defect in the same file", () => {
    const dir = mkdtempSync(join(tmpdir(), "loupe-fp-shift-"));
    try {
      const targetLines = [
        "export async function processPayment(orderId: string, amount: number) {",
        "  const existing = await db.findOrder(orderId);",
        "  if (!existing) throw new Error('missing');",
        "  await ledger.debit(existing.accountId, amount);",
        "  return existing.id;",
        "}",
      ];
      const beforeContent = targetLines.join("\n");
      const beforePath = join(dir, "src/billing.ts");
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(beforePath, beforeContent);

      const fpBefore = computeFindingFingerprint({
        path: "src/billing.ts",
        line: 4,
        fileContent: beforeContent,
      });

      // Insert 25 lines above processPayment: line 4 shifts to line 29 (>15 lines).
      const padding = Array.from(
        { length: 25 },
        (_, i) => `const pad${i} = ${i};`,
      );
      const afterContent = [...padding, ...targetLines].join("\n");
      writeFileSync(beforePath, afterContent);

      const fpAfter = computeFindingFingerprint({
        path: "src/billing.ts",
        line: 29,
        fileContent: afterContent,
      });

      expect(fpAfter).toBe(fpBefore);
      expect(fpBefore).toMatch(/^[0-9a-f]{16}$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never depends on severity, title, or body wording", () => {
    const authContent = [
      "export function verifyToken(header: string) {",
      "  const token = header.replace('Bearer ', '');",
      "  return jwt.decode(token);",
      "}",
    ].join("\n");

    // Compute with the same code location: fingerprint inputs exclude severity, title, and body.
    const ctx = extractCodeContext({
      line: 3,
      fileContent: authContent,
    });
    expect(ctx.enclosingSymbol).toBe("verifyToken");
    expect(ctx.snippet).toContain("jwt.decode(token)");

    const fp1 = computeFindingFingerprint({
      path: "./src/auth.ts",
      line: 3,
      fileContent: authContent,
    });
    const fp2 = computeFindingFingerprint({
      path: "src/auth.ts",
      line: 3,
      fileContent: authContent,
    });
    expect(fp1).toBe(fp2);
    expect(fp1).toBeDefined();
    expect(parseFindingFingerprint(findingFingerprintMarker(fp1 ?? ""))).toBe(
      fp1,
    );
  });

  it("strips loupe:fp markers in parseLoupeThreadComment and exposes rootCommentId + fingerprint in listLoupeThreads", async () => {
    const fp = "abcdef012345";
    const body = [
      "#### 🟡 Unbounded retry loop",
      "<sub>**Warning** · `code`</sub>",
      "",
      "Add a retry cap.",
      "",
      `<!-- loupe:fp:${fp} -->`,
      "<!-- loupe:fid:999988887777 -->",
      `<!-- loupe:code sha=${SHA} -->`,
    ].join("\n");

    const parsed = parseLoupeThreadComment(body);
    expect(parsed.body).toBe("Add a retry cap.");
    expect(parsed.body).not.toContain("loupe:fp:");
    expect(parsed.body).not.toContain("loupe:fid:");

    const { octokit } = makeMockOctokit([
      {
        hasNextPage: false,
        endCursor: null,
        nodes: [
          {
            id: "PRRT_FP",
            path: "src/retry.ts",
            line: 20,
            originalLine: 20,
            isResolved: false,
            isOutdated: false,
            comments: {
              nodes: [
                {
                  databaseId: 777,
                  body,
                  url: "https://github.com/context-labs/loupe/pull/42#discussion_r777",
                  createdAt: "2026-12-09T00:00:00Z",
                  author: { __typename: "Bot", login: "github-actions" },
                  replyTo: null,
                },
                {
                  databaseId: 778,
                  body: "Checking this now.",
                  url: "https://github.com/context-labs/loupe/pull/42#discussion_r778",
                  createdAt: "2026-12-09T00:05:00Z",
                  author: { __typename: "User", login: "alice" },
                  replyTo: { id: "C_777" },
                },
              ],
            },
          },
        ],
      },
    ]);

    const threads = await listLoupeThreads(octokit, REF);
    expect(threads).toHaveLength(1);
    expect(threads[0]?.rootCommentId).toBe(777);
    expect(threads[0]?.fingerprint).toBe(fp);
    expect(threads[0]?.replies[0]?.id).toBe(778);
  });

  it("never resolves Object.prototype keys like **Constructor** or **toString** as severity", () => {
    const ctorBody = `**Constructor** · \`code\`\n\nBody\n\n<!-- loupe:code sha=${SHA} -->`;
    const parsedCtor = parseLoupeThreadComment(ctorBody);
    expect(parsedCtor?.severity).toBeUndefined();

    const titledProto = `#### Prototype issue\n<sub>**toString** · \`code\`</sub>\n\nBody\n\n<!-- loupe:code sha=${SHA} -->`;
    const parsedTitled = parseLoupeThreadComment(titledProto);
    expect(parsedTitled?.severity).toBeUndefined();
  });

  it("listLoupeThreadsWithMeta returns resolvedBy and sets truncated=true at the 20-page cap", async () => {
    const pages = Array.from({ length: 20 }, (_, i) => ({
      hasNextPage: true,
      endCursor: `c-${i + 1}`,
      nodes:
        i === 0
          ? [
              {
                id: "PRRT_RES",
                path: "src/a.ts",
                line: 5,
                isResolved: true,
                resolvedBy: { login: "alice" },
                comments: {
                  nodes: [
                    {
                      body: `🔴 **Blocker**\n\nBug.\n\n<!-- loupe:code sha=${SHA} -->`,
                      url: "https://github.com/context-labs/loupe/pull/42#discussion_r1",
                      author: { __typename: "Bot", login: "github-actions" },
                      replyTo: null,
                    },
                  ],
                },
              },
            ]
          : [],
    }));
    const { octokit } = makeMockOctokit(pages);
    const res = await listLoupeThreadsWithMeta(octokit, REF);
    expect(res.truncated).toBe(true);
    expect(res.threads).toHaveLength(1);
    expect(res.threads[0]?.resolvedBy).toBe("alice");
  });

  it("does not mark commentsTruncated when trustedAssociationsOnly drops spam above 50 replies", async () => {
    const spamReplies = Array.from({ length: 55 }, (_, i) => ({
      databaseId: 1000 + i,
      body: `spam ${i}`,
      url: `https://github.com/context-labs/loupe/pull/42#discussion_r${1000 + i}`,
      author: { __typename: "User", login: `spammer-${i}` },
      authorAssociation: "NONE",
      replyTo: { id: "C_1" },
    }));
    const { octokit } = makeMockOctokit([
      {
        hasNextPage: false,
        endCursor: null,
        nodes: [
          {
            id: "PRRT_SPAM",
            path: "src/a.ts",
            line: 5,
            isResolved: false,
            comments: {
              nodes: [
                {
                  databaseId: 1,
                  body: `🔴 **Blocker**\n\nBug.\n\n<!-- loupe:code sha=${SHA} -->`,
                  url: "https://github.com/context-labs/loupe/pull/42#discussion_r1",
                  author: { __typename: "Bot", login: "github-actions" },
                  replyTo: null,
                },
                ...spamReplies,
                {
                  databaseId: 2000,
                  body: "Maintainer follow-up.",
                  url: "https://github.com/context-labs/loupe/pull/42#discussion_r2000",
                  author: { __typename: "User", login: "alice" },
                  authorAssociation: "MEMBER",
                  replyTo: { id: "C_1" },
                },
              ],
            },
          },
        ],
      },
    ]);
    const res = await listLoupeThreadsWithMeta(octokit, REF, {
      trustedAssociationsOnly: true,
    });
    expect(res.threads).toHaveLength(1);
    expect(res.threads[0]?.replies).toHaveLength(1);
    expect(res.threads[0]?.replies[0]?.author).toBe("alice");
    expect(res.threads[0]?.commentsTruncated).toBeUndefined();
  });
});

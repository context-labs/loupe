import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  HarnessError,
  classifyHarnessError,
  type Harness,
  type HarnessContext,
  type HarnessTraceEvent,
} from "@loupe/harness";
import type { Finding } from "../src/types";
import { describe, expect, it, vi } from "vitest";
import { renderCallSites, type CallSiteGroup } from "../src/callsites";

import {
  acquireDiffFile,
  assembleCombinedSummary,
  callSiteCacheKey,
  buildVerifyShards,
  calibrateSeverity,
  createReviewRunCache,
  dedupeFindings,
  encodeSummaryRow,
  encodeSummaryState,
  isDegraded,
  isDismissedFinding,
  parseSummaryRow,
  prioritizeDeltaCallSiteGroups,
  prioritizeDeltaFiles,
  produceReview,
  publishReview,
  stepDownReasoningForTimeout,
  renderPriorDiscussions,
  reviewResultFromProduced,
  runReview,
  summaryRowPriority,
  type ProducedReview,
  type ReviewDiagnostics,
  type ReviewRequest,
} from "../src/index";

const ref = { owner: "acme", repo: "app", pull_number: 7 };
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: vi.fn(),
};
logger.child.mockReturnValue(logger);

const patchA =
  "@@ -1,2 +1,3 @@\n line\n+export async function selectThing() {}\n line2";
const patchB = "@@ -10,2 +10,3 @@\n line\n+changed in B\n line2";
const prFiles = [
  { filename: "svc/a.ts", patch: patchA },
  { filename: "svc/b.ts", patch: patchB },
];
const marker = `<!-- loupe:code sha=${SHA_A} -->`;

/** A checkout with the `svc` subdir so the review runs in tree mode. */
function checkout(): string {
  const dir = mkdtempSync(join(tmpdir(), "loupe-e2e-"));
  mkdirSync(join(dir, "svc", "cmd"), { recursive: true });
  writeFileSync(join(dir, "svc", "package.json"), "{}");
  writeFileSync(
    join(dir, "svc", "cmd", "run.ts"),
    "await withProgress(() => selectThing());\n",
  );
  return dir;
}

type FakeGitHub = {
  /** Summary comment carrying the last-reviewed marker, if any. */
  priorSummarySha?: string;
  /** Files GitHub reports changed between prior and head. */
  compare?: string[] | Error;
  /** Review threads on the PR, one per path, rooted by loupe with the marker. */
  threads?: string[];
  /** Resolved review threads on the PR, for exercising publish-time dismissal filtering. */
  resolvedThreads?: ReadonlyArray<{
    readonly id: string;
    readonly path: string;
    readonly line: number;
    readonly body: string;
    readonly resolvedBy: { readonly login: string } | null;
  }>;
  /** Makes the FIRST issue-comment listing throw (the history lookup). */
  listCommentsError?: Error;
  /**
   * State the PR is in by publish time, simulated by the SECOND `pulls.get`
   * (the pre-publish freshness check). The first call - fetching context at
   * run start - still returns the open PR at SHA_B. `"open"` keeps it
   * publishable; `"merged"` / `"closed"` skip publishing; `"moved"` reports a
   * head different from SHA_B so the review is anchored to a stale commit.
   */
  closedAs?: "merged" | "closed" | "moved" | "open";
  /** Makes the SECOND `pulls.get` (the publish check) throw, to exercise the
   * per-reviewer fail-open path: a transient error posts rather than dropping
   * a completed review. */
  failPublishCheck?: boolean;
  /** Optional custom head SHA (defaults to SHA_B). */
  headSha?: string;
  /** Optional custom PR files list (defaults to prFiles). */
  files?: ReadonlyArray<{ readonly filename: string; readonly patch?: string }>;
  /** Optional custom PR title (defaults to "Change A and B"). */
  title?: string;
  /** Optional custom PR description (defaults to "desc"). */
  description?: string;
  /** Optional repo files served by `repos.getContent` (e.g. `AGENTS.md`). */
  repoFiles?: Record<string, string>;
  /** Optional authenticated actor login (defaults to `"bot"`). */
  selfLogin?: string;
  /** Optional stale PR reviews to exercise auto-dismissal on clean runs. */
  staleReviews?: ReadonlyArray<{
    readonly id: number;
    readonly state: string;
    readonly user: { readonly login: string };
    readonly body: string;
  }>;
  /** Optional error thrown on pulls.createReview to simulate a 422 anchor failure. */
  createReviewError?: Error;
  /**
   * When true, resolved threads read back as resolved by the self login, and the latest
   * `issues.updateComment` body replaces the served prior summary.
   */
  statefulWrites?: boolean;
  /** Optional full prior standalone summary body (overrides `priorSummarySha`). */
  priorSummaryBody?: string;
  /** Optional `changed_files` count on the PR (exceeding `files` marks truncation). */
  changedFiles?: number;
  /** Optional GitHub compare status (e.g. `"behind"` or `"diverged"`). */
  compareStatus?: string;
};

function fakeOctokit(gh: FakeGitHub) {
  const calls: string[] = [];
  const resolvedIds = new Set<string>();
  let updatedSummaryBody: string | undefined;
  const graphql = vi.fn(
    async (query: string, vars?: Record<string, unknown>) => {
      if (query.includes("resolveReviewThread")) {
        calls.push(`resolve:${String(vars?.["threadId"])}`);
        if (gh.statefulWrites) resolvedIds.add(String(vars?.["threadId"]));
        return {};
      }
      return {
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                ...(gh.threads ?? []).map((path) => ({
                  id: `thread:${path}`,
                  path,
                  line: 1,
                  isResolved: resolvedIds.has(`thread:${path}`),
                  resolvedBy: resolvedIds.has(`thread:${path}`)
                    ? { login: gh.selfLogin ?? "bot" }
                    : null,
                  viewerCanResolve: true,
                  comments: {
                    nodes: [
                      {
                        body: `old ${marker}`,
                        url: "https://example.test/open",
                        author: { login: gh.selfLogin ?? "bot" },
                        replyTo: null,
                      },
                    ],
                  },
                })),
                ...(gh.resolvedThreads ?? []).map((t) => ({
                  id: t.id,
                  path: t.path,
                  line: t.line,
                  isResolved: true,
                  resolvedBy: t.resolvedBy,
                  viewerCanResolve: false,
                  comments: {
                    nodes: [
                      {
                        body: `${t.body}\n\n${marker}`,
                        url: `https://example.test/${t.id}`,
                        author: { login: "bot" },
                        replyTo: null,
                      },
                    ],
                  },
                })),
              ],
            },
          },
        },
      };
    },
  );
  // The first `pulls.get` (fetchPullContext) sees the open PR; the second
  // (the pre-publish freshness check) returns whatever closedAs is set to, so
  // a run can simulate a merge/close/head-move that lands mid-run.
  let pullsGetCalls = 0;
  const api = {
    graphql,
    users: {
      getAuthenticated: vi.fn(async () => ({
        data: { login: gh.selfLogin ?? "bot" },
      })),
    },
    pulls: {
      get: vi.fn(async () => {
        pullsGetCalls += 1;
        // pulls.get is called three times per non-dry run: fetchPullContext
        // and fetchConventions run concurrently (calls 1-2, order races but
        // both resolve before publish), then checkPublishable at publish time
        // (call 3). Throw only on that third call so the fetches still succeed.
        if (pullsGetCalls === 3 && gh.failPublishCheck) {
          throw new Error("transient publish-check failure");
        }
        const effectiveHeadSha = gh.headSha ?? SHA_B;
        if (pullsGetCalls > 1 && gh.closedAs) {
          // A moved head is an open PR whose head differs from the reviewed
          // SHA; closed/merged are closed. checkPublishable checks merged,
          // then closed, then head, so "moved" must stay open to reach that.
          if (gh.closedAs === "moved") {
            return {
              data: {
                merged: false,
                state: "open",
                head: { sha: "c".repeat(40) },
              },
            };
          }
          return {
            data: {
              merged: gh.closedAs === "merged",
              state: gh.closedAs === "open" ? "open" : "closed",
              head: { sha: effectiveHeadSha },
            },
          };
        }
        return {
          data: {
            title: gh.title ?? "Change A and B",
            body: gh.description ?? "desc",
            head: { sha: effectiveHeadSha },
            ...(gh.changedFiles !== undefined
              ? { changed_files: gh.changedFiles }
              : {}),
          },
        };
      }),
      listFiles: vi.fn(),
      listReviews: vi.fn(),
      ...(gh.staleReviews
        ? {
            dismissReview: vi.fn(async (params: { review_id: number }) => {
              calls.push(`dismissReview:${params.review_id}`);
              return {};
            }),
          }
        : {}),
      listReviewComments: vi.fn(),
      createReview: vi.fn(
        async (_input?: {
          comments?: ReadonlyArray<{
            path: string;
            line?: number;
            body: string;
          }>;
        }) => {
          if (gh.createReviewError) throw gh.createReviewError;
          calls.push("createReview");
          return {};
        },
      ),
      deleteReviewComment: vi.fn(),
    },
    issues: {
      listComments: vi.fn(),
      createComment: vi.fn(async (_input: { body: string }) => {
        calls.push("createComment");
        return {};
      }),
      updateComment: vi.fn(async (input: { body: string }) => {
        calls.push("updateComment");
        if (gh.statefulWrites) updatedSummaryBody = input.body;
        return {};
      }),
    },
    repos: {
      getContent: vi.fn(async (params?: { path?: string }) => {
        const content = params?.path ? gh.repoFiles?.[params.path] : undefined;
        if (content !== undefined) {
          return {
            data: {
              type: "file",
              content: Buffer.from(content, "utf8").toString("base64"),
            },
          };
        }
        throw new Error("404");
      }),
      compareCommits: vi.fn(async () => {
        if (gh.compare instanceof Error) throw gh.compare;
        return {
          data: {
            ...(gh.compareStatus ? { status: gh.compareStatus } : {}),
            files: (gh.compare ?? []).map((filename) => ({ filename })),
          },
        };
      }),
    },
    paginate: vi.fn(async (method: unknown) => {
      if (method === api.pulls.listFiles) return gh.files ?? prFiles;
      if (method === api.pulls.listReviews) return gh.staleReviews ?? [];
      if (method === api.issues.listComments) {
        if (gh.listCommentsError) {
          const err = gh.listCommentsError;
          gh.listCommentsError = undefined;
          throw err;
        }
        if (updatedSummaryBody ?? gh.priorSummaryBody) {
          return [
            {
              id: 1,
              user: { login: gh.selfLogin ?? "bot" },
              body: updatedSummaryBody ?? gh.priorSummaryBody,
            },
          ];
        }
        return gh.priorSummarySha
          ? [
              {
                id: 1,
                user: { login: gh.selfLogin ?? "bot" },
                body: `## 🔍 Loupe · code · ✅ No issues\n\n<!-- loupe:summary:code sha=${gh.priorSummarySha} -->`,
              },
            ]
          : [];
      }
      return [];
    }),
    calls,
  };
  return api;
}

/**
 * A harness that records every prompt and answers from a script keyed by
 * prompt kind: the agentic review, the headless retry, and the verify pass.
 */
function fakeHarness(script: {
  agentic: string | Error;
  repair?: string | Error;
  headless?: string;
  verify?: string;
}) {
  const contexts: HarnessContext[] = [];
  const harness: Harness = {
    name: "fake",
    credentialKeys: [],
    available: async () => true,
    review: async (ctx) => {
      contexts.push(ctx);
      const verifying = ctx.systemPrompt.startsWith(
        "You are a strict reviewer verifying",
      );
      const repairing =
        ctx.phase === "repair" || Boolean(ctx.phase?.startsWith("repair:"));
      ctx.trace?.({
        type: "reasoning",
        delta: verifying ? "verify evidence" : "inspect change",
        model: ctx.model,
        phase: ctx.phase,
      });
      if (verifying) {
        const output = script.verify ?? "";
        ctx.trace?.({
          type: "done",
          text: output,
          model: ctx.model,
          phase: ctx.phase,
        });
        return output;
      }
      if (repairing) {
        if (script.repair instanceof Error) {
          ctx.trace?.({
            type: "error",
            error: script.repair.message,
            model: ctx.model,
            phase: ctx.phase,
          });
          throw script.repair;
        }
        const output = script.repair ?? "";
        ctx.trace?.({
          type: "done",
          text: output,
          model: ctx.model,
          phase: ctx.phase,
        });
        return output;
      }
      if (ctx.agentic && script.agentic instanceof Error) {
        ctx.trace?.({
          type: "error",
          error: script.agentic.message,
          model: ctx.model,
          phase: ctx.phase,
        });
        throw script.agentic;
      }
      const output = ctx.agentic
        ? (script.agentic as string)
        : (script.headless ?? "");
      ctx.trace?.({
        type: "done",
        text: output,
        model: ctx.model,
        phase: ctx.phase,
      });
      return output;
    },
  };
  return { harness, contexts };
}

/**
 * A harness that scripts each model independently, so an ensemble can have one
 * leg throw and another succeed. A model whose script is an Error throws on
 * EVERY call (agentic and the headless fallback alike) so produceOne's own
 * agentic→one-shot retry also fails and the throw propagates to the ensemble
 * loop - the shape of a real timeout/quota death. A string script answers that
 * model's agentic review. The verify pass is detected by its system-prompt prefix
 * and answered from the optional `verify` script (defaulting to "" → invalid).
 */
function fakePerModelHarness(
  byModel: Record<string, string | Error>,
  verify?: string,
): {
  harness: Harness;
  contexts: HarnessContext[];
} {
  const contexts: HarnessContext[] = [];
  const harness: Harness = {
    name: "fake",
    credentialKeys: [],
    available: async () => true,
    review: async (ctx) => {
      contexts.push(ctx);
      const verifying = ctx.systemPrompt.startsWith(
        "You are a strict reviewer verifying",
      );
      if (verifying) {
        const output = verify ?? "";
        ctx.trace?.({
          type: "done",
          text: output,
          model: ctx.model,
          phase: ctx.phase,
        });
        return output;
      }
      const script = ctx.model ? byModel[ctx.model] : undefined;
      if (script instanceof Error) {
        ctx.trace?.({
          type: "error",
          error: script.message,
          model: ctx.model,
          phase: ctx.phase,
        });
        throw script;
      }
      const output = ctx.agentic ? String(script ?? reviewJson([])) : "";
      ctx.trace?.({
        type: "done",
        text: output,
        model: ctx.model,
        phase: ctx.phase,
      });
      return output;
    },
  };
  return { harness, contexts };
}

function request(
  api: ReturnType<typeof fakeOctokit>,
  harness: Harness,
  workdir: string,
  extra: Partial<ReviewRequest> = {},
): ReviewRequest {
  return {
    octokit: api as never,
    ref,
    harness,
    workdir,
    harnessEnv: {},
    conventionPaths: ["AGENTS.md"],
    dirs: ["svc"],
    reviewerName: "code",
    logger,
    ...extra,
  };
}

const reviewJson = (findings: object[]) =>
  JSON.stringify({
    summary: "reviewed",
    findings,
    concerns: [],
    highlights: [],
  });
const verifyAll = (n: number) =>
  JSON.stringify({
    verdicts: Array.from({ length: n }, (_, i) => ({ index: i, real: true })),
  });

/** A minimal non-empty ProducedReview for unit-testing result assembly. */
const producedWith = (
  inline: readonly Finding[],
  commentCap = 10,
  concerns: readonly Finding[] = [],
): ProducedReview => ({
  reviewerName: "code",
  review: {
    summary: "s",
    findings: [],
    concerns: concerns as never,
    highlights: [],
  },
  inline,
  uncertain: [],
  // The produce phase emits no overflow; the cap applies at result/publish
  // time over the (possibly deduped) inline set.
  overflow: [],
  commentCap,
  dropped: [],
  diagnostics: {} as ReviewDiagnostics,
  headSha: "d".repeat(40),
  refreshPaths: new Set<string>(),
  headPaths: new Set<string>(),
  fileCount: 1,
});

describe("reviewResultFromProduced: cap × dedup verdict", () => {
  const blocker: Finding = {
    path: "a.ts",
    line: 1,
    severity: "blocker",
    body: "b",
  };
  const warning: Finding = {
    path: "a.ts",
    line: 2,
    severity: "warning",
    body: "w",
  };

  it("a blocker demoted by the cap still requests changes", () => {
    // Two blockers at a cap of one: one posts inline, one overflows, and the
    // verdict must reflect the whole run, not just what posted.
    const produced = producedWith([blocker, { ...blocker, line: 3 }], 1);
    const r = reviewResultFromProduced(produced);
    expect(r.inlineCount).toBe(1);
    expect(r.overflow).toHaveLength(1);
    expect(r.requestedChanges).toBe(true);
    expect(r.diagnostics.cappedDropped).toBe(1);
  });

  it("a blocker removed by the dedup override no longer requests changes", () => {
    // Upstream's contract: the verdict is recomputed from the deduped inline
    // set, so a blocker that was a duplicate doesn't request changes.
    const produced = producedWith([blocker, warning]);
    const original = reviewResultFromProduced(produced);
    expect(original.requestedChanges).toBe(true);
    const deduped = reviewResultFromProduced(produced, []);
    expect(deduped.requestedChanges).toBe(false);
  });

  it("the cap never resurrects a blocker that dedup removed", () => {
    // Dedup leaves only a warning; capping that set cannot put the removed
    // blocker back - inline or overflow - so the verdict stays off.
    const produced = producedWith([blocker, warning], 1);
    const deduped = reviewResultFromProduced(produced, [warning]);
    expect(deduped.requestedChanges).toBe(false);
    expect(deduped.overflow).toHaveLength(0);
  });

  it("no requirements when neither inline nor overflow holds a blocker", () => {
    const produced = producedWith([warning, { ...warning, line: 3 }], 1);
    const r = reviewResultFromProduced(produced);
    expect(r.inlineCount).toBe(1);
    expect(r.overflow).toHaveLength(1);
    expect(r.requestedChanges).toBe(false);
  });
});

describe("comment cap", () => {
  // 12 findings: emit nits first, blockers last, to prove ranking, not
  // emission order, decides what stays inline.
  const manyFindings = [
    ...Array.from({ length: 6 }, (_, i) => ({
      path: i % 2 === 0 ? "svc/a.ts" : "svc/b.ts",
      line: i % 2 === 0 ? 2 : 11,
      severity: "nit",
      body: `nit ${i}`,
    })),
    ...Array.from({ length: 6 }, (_, i) => ({
      path: i % 2 === 0 ? "svc/a.ts" : "svc/b.ts",
      line: i % 2 === 0 ? 2 : 11,
      severity: "blocker",
      body: `blocker ${i}`,
    })),
  ];

  it("ranks by severity and spills extras into a collapsed summary section", async () => {
    const api = fakeOctokit({});
    const { harness } = fakeHarness({
      agentic: reviewJson(manyFindings),
    });
    const result = await runReview(
      request(api, harness, checkout(), {
        maxComments: 5,
        verify: false,
        profile: "assertive",
      }),
    );

    // All five inline comments are blockers, despite the nits being emitted first.
    expect(result.inlineCount).toBe(5);
    expect(result.inline.every((f) => f.severity === "blocker")).toBe(true);
    expect(result.diagnostics.cappedDropped).toBe(7);
    const body = (
      api.issues.createComment.mock.calls[0]![0] as {
        body: string;
      }
    ).body;
    expect(body).toContain(
      "Additional findings (ranked below the 5-comment cap)",
    );
    expect(body).toContain(
      "- [`svc/a.ts:2`](https://github.com/acme/app/blob/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/svc/a.ts#L2) [nit] nit 0",
    );
  });

  it("a blocker demoted by the cap still requests changes", async () => {
    const api = fakeOctokit({});
    const sixBlockers = Array.from({ length: 6 }, (_, i) => ({
      path: i % 2 === 0 ? "svc/a.ts" : "svc/b.ts",
      line: i % 2 === 0 ? 2 : 11,
      severity: "blocker",
      body: `blocker ${i}`,
    }));
    const { harness } = fakeHarness({ agentic: reviewJson(sixBlockers) });
    const result = await runReview(
      request(api, harness, checkout(), {
        maxComments: 5,
        verify: false,
      }),
    );

    expect(result.inlineCount).toBe(5);
    expect(result.requestedChanges).toBe(true);
    // The posted review event must carry the verdict even though every
    // blocker's copy beyond the cap was demoted to the summary.
    const reviewCall = (
      api.pulls.createReview as unknown as {
        mock: { calls: { event: string }[][] };
      }
    ).mock.calls[0]![0]!;
    expect(reviewCall.event).toBe("REQUEST_CHANGES");
  });

  it("defaults to 10 when maxComments is omitted", async () => {
    const api = fakeOctokit({});
    const { harness } = fakeHarness({ agentic: reviewJson(manyFindings) });
    const result = await runReview(
      request(api, harness, checkout(), {
        verify: false,
        profile: "assertive",
      }),
    );

    expect(result.inlineCount).toBe(10);
    expect(result.diagnostics.cappedDropped).toBe(2);
  });

  it("does nothing when findings are under the cap", async () => {
    const api = fakeOctokit({});
    const { harness } = fakeHarness({
      agentic: reviewJson([
        {
          path: "svc/a.ts",
          line: 2,
          severity: "warning",
          body: "w1",
        },
      ]),
    });
    const result = await runReview(
      request(api, harness, checkout(), {
        maxComments: 5,
        verify: false,
      }),
    );

    expect(result.inlineCount).toBe(1);
    expect(result.diagnostics.cappedDropped).toBe(0);
    const body = (
      api.issues.createComment.mock.calls[0]![0] as {
        body: string;
      }
    ).body;
    expect(body).not.toContain("Additional findings");
  });

  it("exactly at the cap: everything posts inline, no overflow section", async () => {
    const api = fakeOctokit({});
    const five = Array.from({ length: 5 }, (_, i) => ({
      path: i % 2 === 0 ? "svc/a.ts" : "svc/b.ts",
      line: i % 2 === 0 ? 2 : 11,
      severity: "warning",
      body: `w${i}`,
    }));
    const { harness } = fakeHarness({ agentic: reviewJson(five) });
    const result = await runReview(
      request(api, harness, checkout(), {
        maxComments: 5,
        verify: false,
      }),
    );

    // Boundary must be inclusive: five findings at a cap of five post as-is.
    expect(result.inlineCount).toBe(5);
    expect(result.diagnostics.cappedDropped).toBe(0);
    const body = (
      api.issues.createComment.mock.calls[0]![0] as {
        body: string;
      }
    ).body;
    expect(body).not.toContain("Additional findings");
  });

  it("caps before the verification pass: findings beyond maxComments never burn verifier calls", async () => {
    const api = fakeOctokit({});
    const six = Array.from({ length: 6 }, (_, i) => ({
      path: i % 2 === 0 ? "svc/a.ts" : "svc/b.ts",
      line: i % 2 === 0 ? 2 : 11,
      severity: "warning",
      body: `w${i}`,
    }));
    const verifiedPrompts: string[] = [];
    const harness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          verifiedPrompts.push(ctx.userPrompt);
          const ids = [...ctx.userPrompt.matchAll(/^#(\d+)\s+\[/gm)].map((m) =>
            Number(m[1]),
          );
          return JSON.stringify({
            verdicts: ids.map((index) => ({
              index,
              real: index === 0 || index === 2,
            })),
          });
        }
        return reviewJson(six);
      },
    };
    const result = await runReview(
      request(api, harness, checkout(), {
        maxComments: 5,
      }),
    );

    // Pre-verify cap ranks the top 5 warnings into verification and drops the
    // 6th pre-verify (counted in cappedDropped without burning a verifier call
    // or surfacing an unverified warning in Additional findings).
    expect(verifiedPrompts.join("\n")).not.toContain("w5");
    expect(result.diagnostics.verify).toBe("passed");
    expect(result.diagnostics.verifyDropped).toBe(3);
    expect(result.inlineCount).toBe(2);
    expect(result.overflow).toHaveLength(0);
    expect(result.diagnostics.cappedDropped).toBe(1);
    const body = (
      api.issues.createComment.mock.calls[0]![0] as {
        body: string;
      }
    ).body;
    expect(body).not.toContain("Additional findings");
  });

  it("caps ensemble-merged findings: severity ranks a blocker over a demoted nit", async () => {
    const api = fakeOctokit({});
    // Both models emit the same two findings (one per diff anchor), so the
    // majority merge confirms both. The nit is emitted first to prove the
    // cap ranks by severity on the *merged* result, not emission order.
    const merged = [
      { path: "svc/a.ts", line: 2, severity: "nit", body: "nit" },
      { path: "svc/b.ts", line: 11, severity: "blocker", body: "blocker" },
    ];
    const script = reviewJson(merged);
    const { harness } = fakePerModelHarness({
      "model-a": script,
      "model-b": script,
    });
    const result = await runReview(
      request(api, harness, checkout(), {
        ensembleModels: ["model-a", "model-b"],
        maxComments: 1,
        profile: "assertive",
      }),
    );

    // Ensemble merge confirmed exactly the two findings the models agreed on.
    expect(result.inlineCount).toBe(1);
    expect(result.inline[0]!.severity).toBe("blocker");
    expect(result.diagnostics.cappedDropped).toBe(1);
    expect(result.requestedChanges).toBe(true);
    const body = (
      api.issues.createComment.mock.calls[0]![0] as {
        body: string;
      }
    ).body;
    expect(body).toContain(
      "Additional findings (ranked below the 1-comment cap)",
    );
    expect(body).toContain(
      "- [`svc/a.ts:2`](https://github.com/acme/app/blob/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/svc/a.ts#L2) [nit] (`model-a`, `model-b`) nit",
    );
  });

  it("tallies demoted findings in the summary header, not only the inline review", async () => {
    const api = fakeOctokit({});
    const findings = [
      ...Array.from({ length: 6 }, (_, i) => ({
        path: i % 2 === 0 ? "svc/a.ts" : "svc/b.ts",
        line: i % 2 === 0 ? 2 : 11,
        severity: "nit",
        body: `nit ${i}`,
      })),
    ];
    const { harness } = fakeHarness({ agentic: reviewJson(findings) });
    await runReview(
      request(api, harness, checkout(), {
        maxComments: 2,
        verify: false,
        profile: "assertive",
      }),
    );
    const body = (
      api.issues.createComment.mock.calls[0]![0] as { body: string }
    ).body;
    // The stat line must count all six findings, not just the two that
    // posted inline (Bugbot: capped findings were omitted from tallies).
    expect(body).toContain("🔵 6");
  });

  it("deferSummary: the overflow section lands in the returned summaryBody for the orchestrator", async () => {
    const api = fakeOctokit({});
    const { harness } = fakeHarness({
      agentic: reviewJson(manyFindings),
    });
    const result = await runReview(
      request(api, harness, checkout(), {
        maxComments: 4,
        verify: false,
        profile: "assertive",
        deferSummary: true,
      }),
    );

    expect(result.inlineCount).toBe(4);
    expect(result.diagnostics.cappedDropped).toBe(8);
    // The orchestrator (not runReview) posts the combined summary, so the
    // overflow note must travel on summaryBody.
    expect(result.summaryBody).toContain(
      "Additional findings (ranked below the 4-comment cap)",
    );
    // Nothing was posted as an issue comment; only the inline review exists.
    expect(api.issues.createComment).not.toHaveBeenCalled();
  });
});

describe("runReview end to end", () => {
  it("incremental run: whole in-scope diff on disk, only B reassessed, A findings dropped, cleanup scoped to B after posting", async () => {
    const api = fakeOctokit({
      priorSummarySha: SHA_A,
      compare: ["svc/b.ts"],
      threads: ["svc/a.ts", "svc/b.ts"],
    });
    const { harness, contexts } = fakeHarness({
      agentic: reviewJson([
        { path: "svc/b.ts", line: 11, severity: "warning", body: "B is wrong" },
        { path: "svc/a.ts", line: 2, severity: "warning", body: "A is wrong" },
      ]),
      verify: verifyAll(1),
    });
    let diskDiffDuringRun = "";
    let diffPathDuringRun: string | undefined;
    const origReview = harness.review.bind(harness);
    const observingHarness: Harness = {
      ...harness,
      review: async (ctx) => {
        if (ctx.phase?.startsWith("primary")) {
          const found = /`(\/[^`]*pr\.diff)`/.exec(ctx.userPrompt)?.[1];
          diffPathDuringRun = found;
          if (found && existsSync(found)) {
            diskDiffDuringRun = readFileSync(found, "utf8");
          }
        }
        return origReview(ctx);
      },
    };
    const workdir = checkout();

    const result = await runReview(request(api, observingHarness, workdir));

    // The agent ran in the subdir and saw: the whole in-scope diff on disk,
    // a tree of both files, a focus list naming only B, and the cwd mapping.
    const agenticCtx = contexts[0]!;
    expect(agenticCtx.agentic).toBe(true);
    expect(agenticCtx.workdir).toBe(join(workdir, "svc"));
    expect(diffPathDuringRun).toBeDefined();
    expect(diskDiffDuringRun).toContain("### svc/a.ts");
    expect(diskDiffDuringRun).toContain("### svc/b.ts");
    // Temp diff directory is cleaned up once the review finishes.
    expect(existsSync(diffPathDuringRun!)).toBe(false);
    const focus = /Files to reassess[^]*?\n\n/.exec(agenticCtx.userPrompt)![0];
    expect(focus).toContain("- svc/b.ts");
    expect(focus).not.toContain("- svc/a.ts");
    expect(agenticCtx.userPrompt).toContain("- svc/a.ts (+1 −0)");
    expect(agenticCtx.userPrompt).toContain("Your working directory is `svc/`");
    // Callers of the changed export were located mechanically and rendered
    // with repo-relative paths.
    expect(agenticCtx.userPrompt).toContain("Call sites of changed exports");
    expect(agenticCtx.userPrompt).toContain(
      "- svc/cmd/run.ts:1  await withProgress(() => selectThing());",
    );
    expect(agenticCtx.userPrompt).toContain(
      "`selectThing` (changed in this diff) is called from:",
    );
    expect(agenticCtx.systemPrompt).toContain("Procedure — do these before");

    // The verify pass ran agentic over the one in-scope finding - it has the
    // same checkout the primary pass did, so it can read surrounding code.
    expect(contexts[1]!.agentic).toBe(true);
    expect(contexts[1]!.userPrompt).toContain("#0 [warning] svc/b.ts:11");
    expect(contexts[1]!.userPrompt).not.toContain("A is wrong");

    // Only B's finding posted; A's was dropped as out of scope.
    expect(result.inline.map((f) => `${f.path}:${f.line}`)).toEqual([
      "svc/b.ts:11",
    ]);
    expect(result.diagnostics).toMatchObject({
      mode: "agentic",
      verify: "passed",
      incremental: "delta",
      malformedDropped: { findings: 0, concerns: 0 },
      outOfScopeDropped: 1,
      profileDropped: 0,
      verifyDropped: 0,
      dismissedDropped: 0,
      crossReviewerDropped: 0,
      offDiff: 0,
      cappedDropped: 0,
      salvagedFindings: 0,
      degradedLegs: [],
      harness: "fake",
      verifyHarness: "fake",
    });
    expect(result.diagnostics.durationMs).toBeGreaterThanOrEqual(0);

    // Only B's prior thread resolved, and only after review + summary posted.
    expect(api.calls).toEqual([
      "createReview",
      "updateComment",
      "resolve:thread:svc/b.ts",
    ]);
    expect(api.pulls.deleteReviewComment).not.toHaveBeenCalled();
    const summary = api.issues.updateComment.mock.calls[0]![0]!.body;
    expect(summary).toContain(`<!-- loupe:summary:code sha=${SHA_B} -->`);
    expect(summary).toContain("<summary>Run details</summary>");
    expect(summary).not.toContain("⚠️ degraded run");
  });

  it("prior SHA equal to an abbreviation of the head is the same commit, not a zero-delta suppression (F-92)", async () => {
    // A forged/abbreviated prior-review SHA that is a prefix of the head must
    // not take the delta path: an empty head-vs-head compare would return zero
    // changed files and silently suppress the review (emptyProduced, nothing
    // posted). The hardened markers + gate treat it as the same commit instead.
    const api = fakeOctokit({
      priorSummarySha: SHA_B.slice(0, 12),
      compare: [],
      threads: [],
    });
    const { harness } = fakeHarness({
      agentic: reviewJson([
        { path: "svc/a.ts", line: 2, severity: "warning", body: "A is wrong" },
      ]),
      verify: verifyAll(1),
    });

    const result = await runReview(request(api, harness, checkout()));

    // Not suppressed: a full review ran and its finding posted.
    expect(result.diagnostics.incremental).toBe("full");
    expect(result.inline.map((f) => `${f.path}:${f.line}`)).toEqual([
      "svc/a.ts:2",
    ]);
    expect(api.calls).toContain("createReview");
  });

  it("history lookup failure: full review, prior threads untouched, run marked degraded", async () => {
    const api = fakeOctokit({
      listCommentsError: new Error("rate limited"),
      threads: ["svc/a.ts"],
    });
    const { harness, contexts } = fakeHarness({ agentic: reviewJson([]) });

    const result = await runReview(request(api, harness, checkout()));

    expect(contexts[0]!.userPrompt).not.toContain("Files to reassess");
    expect(result.diagnostics.incremental).toBe("unknown");
    expect(
      api.graphql.mock.calls.filter(([q]) =>
        String(q).includes("resolveReviewThread"),
      ),
    ).toEqual([]);
    expect(api.calls).toEqual(["createComment"]);
    expect(api.issues.createComment.mock.calls[0]![0]!.body).toContain(
      "⚠️ degraded run",
    );
  });

  it("agentic non-JSON prose recovers via one-shot JSON repair without falling back to blind diff review", async () => {
    const api = fakeOctokit({});
    const { harness, contexts } = fakeHarness({
      agentic:
        "After inspecting callers of selectThing, line 2 of svc/a.ts has a blocker bug.",
      repair: reviewJson([
        {
          path: "svc/a.ts",
          line: 2,
          severity: "blocker",
          body: "recovered blocker from prose",
        },
      ]),
      headless: reviewJson([
        { path: "svc/a.ts", line: 2, severity: "nit", body: "blind fallback" },
      ]),
      verify: verifyAll(1),
    });

    const infos: string[] = [];
    const warns: string[] = [];
    const spyLogger = {
      ...logger,
      info: vi.fn((msg: string) => {
        infos.push(msg);
      }),
      warn: vi.fn((msg: string) => {
        warns.push(msg);
      }),
    };

    const result = await runReview(
      request(api, harness, checkout(), { logger: spyLogger }),
    );

    // [0] agentic primary, [1] one-shot repair, [2] agentic verify (NO blind diff fallback).
    expect(contexts.map((c) => c.phase)).toEqual([
      "primary",
      "repair",
      "verify",
    ]);
    expect(contexts[1]!.agentic).toBe(false);
    expect(contexts[1]!.maxTurns).toBe(1);
    expect(contexts[1]!.userPrompt).toContain("<raw-review-output>");
    expect(contexts[1]!.userPrompt).toContain("selectThing");
    expect(result.diagnostics.mode).toBe("agentic");
    expect(result.inline[0]?.body).toBe("recovered blocker from prose");
    expect(infos.some((m) => m.includes("JSON repair recovered"))).toBe(true);
    expect(
      warns.some((m) => m.includes("attempting one-shot JSON repair")),
    ).toBe(true);
  });

  it("agentic output that fails JSON repair falls back to one headless diff review", async () => {
    const api = fakeOctokit({});
    const { harness, contexts } = fakeHarness({
      agentic: "I looked around but here is prose, no JSON.",
      repair: "still not valid json at all",
      headless: reviewJson([
        { path: "svc/a.ts", line: 2, severity: "blocker", body: "boom" },
      ]),
      verify: verifyAll(1),
    });

    const warns: string[] = [];
    const spyLogger = {
      ...logger,
      warn: vi.fn((msg: string) => {
        warns.push(msg);
      }),
    };

    const result = await runReview(
      request(api, harness, checkout(), { logger: spyLogger }),
    );

    // [0] agentic primary, [1] failed repair, [2] headless fallback, [3] agentic verify.
    expect(contexts.map((c) => c.phase)).toEqual([
      "primary",
      "repair",
      "fallback",
      "verify",
    ]);
    expect(contexts.map((c) => c.agentic)).toEqual([true, false, false, true]);
    expect(contexts[2]!.userPrompt).toContain("Diff under review:");
    expect(contexts[2]!.userPrompt).toContain(
      "+export async function selectThing",
    );
    expect(result.diagnostics.mode).toBe("fallback");
    expect(result.requestedChanges).toBe(true);
    expect(
      warns.some((m) =>
        m.includes("JSON repair failed; falling back to one-shot diff review"),
      ),
    ).toBe(true);
    expect(api.pulls.createReview).toHaveBeenCalledWith(
      expect.objectContaining({ event: "REQUEST_CHANGES" }),
    );
    expect(api.issues.createComment.mock.calls[0]![0]!.body).toContain(
      "headless fallback",
    );
  });

  it("empty agentic output skips JSON repair and falls back directly to headless diff review", async () => {
    const api = fakeOctokit({});
    const { harness, contexts } = fakeHarness({
      agentic: "   \n  ",
      headless: reviewJson([
        {
          path: "svc/a.ts",
          line: 2,
          severity: "warning",
          body: "fallback finding",
        },
      ]),
      verify: verifyAll(1),
    });

    const result = await runReview(request(api, harness, checkout()));
    expect(contexts.map((c) => c.phase)).toEqual([
      "primary",
      "fallback",
      "verify",
    ]);
    expect(result.diagnostics.mode).toBe("fallback");
    expect(result.inline[0]?.body).toBe("fallback finding");
  });

  it("tags primary and verification trace events", async () => {
    const api = fakeOctokit({});
    const { harness } = fakeHarness({
      agentic: reviewJson([
        { path: "svc/a.ts", line: 2, severity: "warning", body: "check me" },
      ]),
      verify: verifyAll(1),
    });
    const events: HarnessTraceEvent[] = [];

    await runReview(
      request(api, harness, checkout(), {
        model: "trace-model",
        trace: (event) => events.push(event),
      }),
    );

    expect(events.map((event) => `${event.phase}:${event.type}`)).toEqual([
      "primary:trace-model:reasoning",
      "primary:trace-model:done",
      "verify:trace-model:reasoning",
      "verify:trace-model:done",
    ]);
  });

  it("retains the failed primary trace before a successful fallback", async () => {
    const api = fakeOctokit({});
    const { harness } = fakeHarness({
      agentic: new Error("primary exploded"),
      headless: reviewJson([]),
    });
    const events: HarnessTraceEvent[] = [];

    const result = await runReview(
      request(api, harness, checkout(), {
        model: "trace-model",
        trace: (event) => events.push(event),
      }),
    );

    expect(result.diagnostics.mode).toBe("fallback");
    expect(events.map((event) => `${event.phase}:${event.type}`)).toEqual([
      "primary:trace-model:reasoning",
      "primary:trace-model:error",
      "fallback:trace-model:reasoning",
      "fallback:trace-model:done",
    ]);
    expect(
      events.find(
        (event) => event.type === "error" && event.phase?.startsWith("primary"),
      ),
    ).toEqual(expect.objectContaining({ error: "primary exploded" }));
  });

  it("tags every ensemble model independently (no findings → no verify)", async () => {
    const api = fakeOctokit({});
    const { harness } = fakeHarness({ agentic: reviewJson([]) });
    const events: HarnessTraceEvent[] = [];

    await runReview(
      request(api, harness, checkout(), {
        ensembleModels: ["model-a", "model-b"],
        trace: (event) => events.push(event),
      }),
    );

    expect(events.map((event) => `${event.phase}:${event.type}`)).toEqual([
      "ensemble:model-a:reasoning",
      "ensemble:model-a:done",
      "ensemble:model-b:reasoning",
      "ensemble:model-b:done",
    ]);
    // No findings survived the merge, so the verify pass has nothing to judge.
    expect(events.some((event) => event.phase?.startsWith("verify"))).toBe(
      false,
    );
  });

  it("ensemble with one failing leg degrades to the survivors and flags degraded", async () => {
    // Three models, one fails: the two survivors both flag the same finding, so
    // it clears the 2-of-3 majority and posts inline; the run is flagged
    // degraded because a leg was lost.
    const api = fakeOctokit({});
    const { harness, contexts } = fakePerModelHarness(
      {
        "model-a": reviewJson([
          {
            path: "svc/a.ts",
            line: 2,
            severity: "warning",
            body: "A is wrong",
          },
        ]),
        "model-b": reviewJson([
          {
            path: "svc/a.ts",
            line: 2,
            severity: "warning",
            body: "A is wrong",
          },
        ]),
        "model-c": new Error("whip error: context deadline exceeded"),
      },
      verifyAll(1),
    );
    const events: HarnessTraceEvent[] = [];

    const result = await runReview(
      request(api, harness, checkout(), {
        ensembleModels: ["model-a", "model-b", "model-c"],
        trace: (event) => events.push(event),
      }),
    );

    // Every leg was attempted; the failed one emitted an error on its agentic
    // pass and again on produceOne's headless fallback (a plain Error isn't a
    // non-retryable HarnessError, so the fallback fires and also dies) before the
    // ensemble loop caught it. Only the survivors' majority-confirmed finding
    // posts inline, and the verify pass still runs on it (an agentic review with
    // a checkout keeps the verifier agentic).
    expect(events.map((e) => `${e.phase}:${e.type}`)).toEqual([
      "ensemble:model-a:done",
      "ensemble:model-b:done",
      "ensemble:model-c:error",
      "fallback:model-c:error",
      "verify:model-b:done",
    ]);
    expect(result.inline.map((f) => `${f.path}:${f.line}`)).toEqual([
      "svc/a.ts:2",
    ]);
    expect(result.diagnostics.degradedLegs).toEqual(["model-c"]);
    expect(isDegraded(result.diagnostics)).toBe(true);
    // Exactly five harness calls: one agentic per leg (3), plus produceOne's
    // headless fallback for the dead leg (a plain Error isn't non-retryable, so
    // the fallback fires and also dies), plus the agentic verify pass on the one
    // majority-confirmed finding.
    expect(contexts.length).toBe(5);
  });

  it("a lone surviving ensemble leg lands in lower-confidence, not inline-confirmed", async () => {
    // Two models, one fails: the single survivor is below the 2-of-2 majority,
    // so its finding flows into the lower-confidence section rather than being
    // falsely labeled majority-confirmed. That is the honest claim for a
    // degraded ensemble, and the run is still flagged degraded.
    const api = fakeOctokit({});
    const { harness } = fakePerModelHarness({
      "model-a": reviewJson([
        { path: "svc/a.ts", line: 2, severity: "warning", body: "A is wrong" },
      ]),
      "model-b": new Error("whip error: context deadline exceeded"),
    });

    const result = await runReview(
      request(api, harness, checkout(), {
        ensembleModels: ["model-a", "model-b"],
      }),
    );

    expect(result.inline).toEqual([]);
    expect(result.droppedCount).toBe(0);
    expect(result.diagnostics.degradedLegs).toEqual(["model-b"]);
    expect(isDegraded(result.diagnostics)).toBe(true);
    // The survivor's finding lands in the lower-confidence section of the posted
    // summary (the honest claim for a single-model "majority"), not inline.
    expect(result.summaryBody).toContain(
      "Lower-confidence findings (raised by a minority of models)",
    );
    expect(result.summaryBody).toContain("svc/a.ts:2");
  });

  it("unions concerns, highlights, and off-diff notes across surviving ensemble legs (issue #40)", async () => {
    // Two models both survive. Model A raises an off-diff finding (unusable line)
    // and a highlight; model B raises the same off-diff finding reworded, plus a
    // concern and a highlight A didn't have. Before #40's fix, only the first
    // survivor's review body was kept - B's concern and the union of dropped
    // notes were silently discarded.
    const api = fakeOctokit({});
    const fullReview = JSON.stringify({
      summary: "reviewed",
      findings: [
        // In-scope file, unusable line (far past the 3-line hunk) → salvages
        // into the off-diff notes.
        {
          path: "svc/a.ts",
          line: 999,
          severity: "warning",
          body: "config value is read before initialization",
        },
      ],
      concerns: [],
      highlights: ["cleanup of the retry loop"],
    });
    const { harness } = fakePerModelHarness({
      "model-a": fullReview,
      "model-b": JSON.stringify({
        summary: "reviewed",
        findings: [
          // Same off-diff claim reworded by B - unions to one note.
          {
            path: "svc/a.ts",
            line: 999,
            severity: "warning",
            body: "config value is read before it is initialized here",
          },
        ],
        concerns: [
          {
            title: "Retry budget is shared across request paths",
            detail:
              "The retry budget counter is global, so one hot path can starve the others.",
            severity: "warning",
          },
        ],
        highlights: [
          "cleanup of the retry loop",
          "nice test coverage on parse",
        ],
      }),
    });

    const result = await runReview(
      request(api, harness, checkout(), {
        ensembleModels: ["model-a", "model-b"],
      }),
    );

    // The off-diff notes union: both legs' notes survive the union, and the
    // reworded duplicate collapses to one entry (was: only the first
    // survivor's single note).
    expect(result.diagnostics.offDiff).toBe(1);
    // B's concern survives into the posted review even though A came first.
    expect(result.summaryBody).toContain("Retry budget is shared");
    // Highlights union: A's plus B's unique one, deduped overlap.
    expect(result.summaryBody).toContain("nice test coverage on parse");
  });

  it("uses the contributing leg summary when the first ensemble leg is clean and a minority warning is promoted", async () => {
    const api = fakeOctokit({});
    const { harness } = fakePerModelHarness(
      {
        "model-a": JSON.stringify({
          summary: "No production defects found.",
          findings: [],
          concerns: [],
          highlights: [],
        }),
        "model-b": JSON.stringify({
          summary: "Found a warning: null dereference when payload is empty.",
          findings: [
            {
              path: "svc/a.ts",
              line: 2,
              severity: "warning",
              title: "Null dereference on empty payload",
              body: "Accessing payload.id without checking payload throws at runtime.",
            },
          ],
          concerns: [],
          highlights: [],
        }),
      },
      JSON.stringify({
        verdicts: [
          { index: 0, real: true, reason: "Confirmed null dereference." },
        ],
      }),
    );

    const produced = await produceReview(
      request(api, harness, checkout(), {
        ensembleModels: ["model-a", "model-b"],
        verify: true,
        verifyModel: "model-verify",
      }),
    );

    expect(produced.inline).toHaveLength(1);
    expect(produced.review.summary).toBe(
      "Found a warning: null dereference when payload is empty.",
    );
  });

  it("concern merge never downgrades severity, and loose title matches don't merge (Bugbot)", async () => {
    // Bugbot 1: a later leg's lower-severity concern with a longer writeup
    // used to replace the first raiser's blocker. Bugbot 2: titles sharing a
    // prefix used to merge at the 0.1 body threshold, dropping a leg's unique
    // concern.
    const api = fakeOctokit({});
    const { harness } = fakePerModelHarness({
      "model-a": JSON.stringify({
        summary: "reviewed",
        findings: [],
        concerns: [
          {
            title: "Database migration has no rollback path",
            detail:
              "The migration adds a column with a default but never documents how to roll it back if deployment aborts halfway.",
            severity: "blocker",
          },
        ],
        highlights: [],
      }),
      "model-b": JSON.stringify({
        summary: "reviewed",
        findings: [],
        concerns: [
          // Longer detail, lower severity: must NOT replace the blocker.
          {
            title: "Database migration lacks a documented rollback procedure",
            detail:
              "There is no written procedure describing what an operator should do to roll this migration back if the deployment fails partway through, " +
              "which would leave the schema in a mixed state with the new column present and the backfill incomplete. " +
              "Operators would need to reconstruct recovery steps from the migration source by hand under pressure during an incident.",
            severity: "nit",
          },
          // Shares headword, describes a distinct issue: must stay separate.
          {
            title: "Database pool sizing is hardcoded",
            detail:
              "The connection pool is sized for local development; production traffic would exhaust it before the migration even runs.",
            severity: "warning",
          },
        ],
        highlights: [],
      }),
    });

    const result = await runReview(
      request(api, harness, checkout(), {
        ensembleModels: ["model-a", "model-b"],
      }),
    );

    // The blocker was reworded by model-b and merged in (same claim, its nit
    // copy is the longer detail): the posted representative must still be a
    // blocker - never the reworded nit.
    const body = result.summaryBody ?? "";
    const lines = body
      .split("\n")
      .filter((l) => l.includes("rollback") || l.includes("hardcoded"));
    expect(lines.length).toBeGreaterThanOrEqual(2); // both concerns posted
    const rollbackLine = lines.find((l) => l.includes("rollback"));
    expect(rollbackLine).toContain("🔴"); // blocker marker preserved
    expect(body).toContain("Database pool sizing is hardcoded");
  });

  it("a leg that dies on the headless fallback does not taint the survivors' mode", async () => {
    // Bugbot: a dead leg sets counts.mode = "fallback" before its headless
    // retry, then the retry throws too - leaving "fallback" on shared counts.
    // The surviving leg ran agentic and should report mode "agentic", not the
    // dead leg's "fallback". The error script throws on every call, so the
    // dead leg's own headless fallback also fails before the loop catches it.
    const api = fakeOctokit({});
    const { harness } = fakePerModelHarness(
      {
        "model-a": reviewJson([
          {
            path: "svc/a.ts",
            line: 2,
            severity: "warning",
            body: "A is wrong",
          },
        ]),
        "model-b": reviewJson([
          {
            path: "svc/a.ts",
            line: 2,
            severity: "warning",
            body: "A is wrong",
          },
        ]),
        "model-c": new Error("model-c died"),
      },
      JSON.stringify({ verdicts: [{ index: 0, real: true }] }),
    );

    const result = await runReview(
      request(api, harness, checkout(), {
        ensembleModels: ["model-a", "model-b", "model-c"],
      }),
    );

    expect(result.diagnostics.mode).toBe("agentic");
    expect(result.diagnostics.degradedLegs).toEqual(["model-c"]);
  });

  it("ensemble where the first leg fails still posts a surviving leg's review", async () => {
    const api = fakeOctokit({});
    const { harness } = fakePerModelHarness(
      {
        "model-a": new Error("400 Bad Request: prompt_cache_key"),
        "model-b": reviewJson([
          {
            path: "svc/a.ts",
            line: 2,
            severity: "warning",
            body: "A is wrong",
          },
        ]),
        "model-c": reviewJson([
          {
            path: "svc/a.ts",
            line: 2,
            severity: "warning",
            body: "A is wrong",
          },
        ]),
      },
      JSON.stringify({ verdicts: [{ index: 0, real: true }] }),
    );

    const result = await runReview(
      request(api, harness, checkout(), {
        ensembleModels: ["model-a", "model-b", "model-c"],
      }),
    );

    // The summary/concerns come from the first SURVIVING leg (model-b), not the
    // first configured leg (model-a) which failed.
    expect(result.summary).toBe("reviewed");
    expect(result.inline.map((f) => `${f.path}:${f.line}`)).toEqual([
      "svc/a.ts:2",
    ]);
    expect(result.diagnostics.degradedLegs).toEqual(["model-a"]);
  });

  it("ensemble where every leg fails throws (no vacuous clean review)", async () => {
    const api = fakeOctokit({});
    const { harness } = fakePerModelHarness({
      "model-a": new Error("model-a died"),
      "model-b": new Error("model-b died"),
    });

    await expect(
      runReview(
        request(api, harness, checkout(), {
          ensembleModels: ["model-a", "model-b"],
        }),
      ),
    ).rejects.toThrow("all ensemble models failed");
    // Nothing posted - the reviewer-level failure path handles visibility.
    expect(api.calls).toEqual([]);
  });

  it("ensemble + verify coexist: the verify pass drops a majority-confirmed false positive", async () => {
    // sebi75 (#46): turning on an ensemble used to drop the verification pass
    // entirely. Majority agreement filters cross-model noise but not the
    // outside-diff class - both models can agree on a claim the surrounding
    // code refutes. The verify pass now runs on the merged inline findings too.
    const api = fakeOctokit({});
    const { harness, contexts } = fakePerModelHarness(
      {
        "model-a": reviewJson([
          {
            path: "svc/a.ts",
            line: 2,
            severity: "warning",
            body: "A is wrong",
          },
        ]),
        "model-b": reviewJson([
          {
            path: "svc/a.ts",
            line: 2,
            severity: "warning",
            body: "A is wrong",
          },
        ]),
      },
      // The verifier reads the checkout and refutes the majority-confirmed
      // finding: real:false drops it, so nothing posts inline.
      JSON.stringify({
        verdicts: [
          {
            index: 0,
            real: false,
            reason: "early return makes this unreachable",
          },
        ],
      }),
    );
    const events: HarnessTraceEvent[] = [];

    const result = await runReview(
      request(api, harness, checkout(), {
        ensembleModels: ["model-a", "model-b"],
        trace: (event) => events.push(event),
      }),
    );

    // Both legs ran, then the verify pass ran over the one merged finding.
    expect(events.map((e) => `${e.phase}:${e.type}`)).toEqual([
      "ensemble:model-a:done",
      "ensemble:model-b:done",
      "verify:model-b:done",
    ]);
    // The majority-confirmed finding was rejected by verification.
    expect(result.inline).toEqual([]);
    expect(result.diagnostics.verify).toBe("passed");
    expect(result.diagnostics.verifyDropped).toBe(1);
    // Three harness calls: two agentic legs + one agentic verify.
    expect(contexts.length).toBe(3);
    expect(contexts[2]!.agentic).toBe(true);
    expect(contexts[2]!.userPrompt).toContain("#0 [warning] svc/a.ts:2");
  });

  it("promptCache:true (default) stamps a stable cache key on every call", async () => {
    const api = fakeOctokit({});
    const { harness, contexts } = fakeHarness({ agentic: reviewJson([]) });
    await runReview(request(api, harness, checkout()));
    // One agentic call; the key is repo/reviewer-scoped.
    expect(contexts.length).toBeGreaterThanOrEqual(1);
    for (const ctx of contexts) {
      expect(ctx.cacheKey).toBe("loupe/acme/app/code");
    }
  });

  it("promptCache:false omits the cache key so an incompatible model isn't 400'd", async () => {
    const api = fakeOctokit({});
    const { harness, contexts } = fakeHarness({ agentic: reviewJson([]) });
    await runReview(request(api, harness, checkout(), { promptCache: false }));
    // No call carries a cache key - whip never sends -cache-key, so a model
    // that rejects prompt_cache_key runs instead of 400ing.
    expect(contexts.length).toBeGreaterThanOrEqual(1);
    for (const ctx of contexts) {
      expect(ctx.cacheKey).toBeUndefined();
    }
  });

  it("promptCache:false also suppresses the verify-pass cache key", async () => {
    const api = fakeOctokit({});
    const { harness, contexts } = fakeHarness({
      agentic: reviewJson([
        { path: "svc/a.ts", line: 2, severity: "warning", body: "wrong" },
      ]),
      verify: verifyAll(1),
    });
    await runReview(request(api, harness, checkout(), { promptCache: false }));
    // The agentic run and the verify pass both run; neither carries a key.
    expect(contexts.length).toBe(2);
    for (const ctx of contexts) {
      expect(ctx.cacheKey).toBeUndefined();
    }
  });

  it("compare at GitHub's 300-file cap is treated as unknown history", async () => {
    const api = fakeOctokit({
      priorSummarySha: SHA_A,
      compare: Array.from({ length: 300 }, (_, i) => `x/${i}.ts`),
      threads: ["svc/a.ts"],
    });
    const { harness } = fakeHarness({ agentic: reviewJson([]) });
    const result = await runReview(request(api, harness, checkout()));
    expect(result.diagnostics.incremental).toBe("unknown");
    expect(
      api.graphql.mock.calls.filter(([q]) =>
        String(q).includes("resolveReviewThread"),
      ),
    ).toEqual([]);
    expect(api.calls).toEqual(["updateComment"]);
  });

  it("dry run computes everything and writes nothing", async () => {
    const api = fakeOctokit({ threads: ["svc/a.ts"] });
    const { harness } = fakeHarness({
      agentic: reviewJson([
        { path: "svc/a.ts", line: 2, severity: "warning", body: "x" },
      ]),
      verify: verifyAll(1),
    });
    const result = await runReview(
      request(api, harness, checkout(), { dryRun: true }),
    );
    expect(result.inlineCount).toBe(1);
    expect(api.calls).toEqual([]);
    expect(
      api.graphql.mock.calls.filter(([q]) => String(q).includes("mutation")),
    ).toEqual([]);
  });

  it("skips publishing when the PR merged before postReview, keeping the findings on the result", async () => {
    const api = fakeOctokit({ threads: ["svc/a.ts"], closedAs: "merged" });
    const { harness } = fakeHarness({
      agentic: reviewJson([
        { path: "svc/a.ts", line: 2, severity: "warning", body: "x" },
      ]),
      verify: verifyAll(1),
    });
    const result = await runReview(request(api, harness, checkout()));

    // The review ran: the finding survived parsing and verification.
    expect(result.inlineCount).toBe(1);
    // But nothing was published onto the merged PR.
    expect(api.calls).toEqual([]);
    expect(api.pulls.createReview).not.toHaveBeenCalled();
    expect(api.issues.createComment).not.toHaveBeenCalled();
    expect(api.issues.updateComment).not.toHaveBeenCalled();
    expect(
      api.graphql.mock.calls.filter(([q]) => String(q).includes("mutation")),
    ).toEqual([]);
    // The skip is reported with the reason, and no head was stamped.
    expect(result.skipped).toEqual({ reason: "merged" });
    expect(result.summaryBody).toBeUndefined();
    expect(result.reviewedHeadSha).toBeUndefined();
  });

  it("skips publishing when the PR was closed before postReview", async () => {
    const api = fakeOctokit({ threads: ["svc/a.ts"], closedAs: "closed" });
    const { harness } = fakeHarness({
      agentic: reviewJson([
        { path: "svc/a.ts", line: 2, severity: "blocker", body: "boom" },
      ]),
      verify: verifyAll(1),
    });
    const result = await runReview(request(api, harness, checkout()));

    expect(result.inlineCount).toBe(1);
    expect(api.pulls.createReview).not.toHaveBeenCalled();
    expect(result.skipped).toEqual({ reason: "closed" });
  });

  it("skips publishing when the head moved since the review started", async () => {
    const api = fakeOctokit({ threads: ["svc/a.ts"], closedAs: "moved" });
    const { harness } = fakeHarness({
      agentic: reviewJson([
        { path: "svc/a.ts", line: 2, severity: "warning", body: "x" },
      ]),
      verify: verifyAll(1),
    });
    const result = await runReview(request(api, harness, checkout()));

    expect(result.inlineCount).toBe(1);
    expect(api.pulls.createReview).not.toHaveBeenCalled();
    expect(result.skipped).toEqual({ reason: "head-moved" });
  });

  it("publishes normally when the PR is still open at postReview", async () => {
    const api = fakeOctokit({ closedAs: "open" });
    const { harness } = fakeHarness({
      agentic: reviewJson([
        { path: "svc/a.ts", line: 2, severity: "warning", body: "x" },
      ]),
      verify: verifyAll(1),
    });
    const result = await runReview(request(api, harness, checkout()));

    expect(result.inlineCount).toBe(1);
    expect(api.calls).toEqual(["createReview", "createComment"]);
    expect(result.skipped).toBeUndefined();
    expect(result.reviewedHeadSha).toBe(SHA_B);
  });

  it("dry run is unaffected by the publish gate", async () => {
    const api = fakeOctokit({ threads: ["svc/a.ts"], closedAs: "merged" });
    const { harness } = fakeHarness({
      agentic: reviewJson([
        { path: "svc/a.ts", line: 2, severity: "warning", body: "x" },
      ]),
      verify: verifyAll(1),
    });
    const result = await runReview(
      request(api, harness, checkout(), { dryRun: true }),
    );

    expect(result.inlineCount).toBe(1);
    expect(api.calls).toEqual([]);
    expect(result.skipped).toBeUndefined();
  });

  it("fails open: a transient publish-check error still posts the review", async () => {
    const api = fakeOctokit({ failPublishCheck: true });
    const { harness } = fakeHarness({
      agentic: reviewJson([
        { path: "svc/a.ts", line: 2, severity: "warning", body: "x" },
      ]),
      verify: verifyAll(1),
    });
    const result = await runReview(request(api, harness, checkout()));

    // The publish check threw, so the run posts anyway rather than dropping a
    // completed review. The skip flag is not set - this is a real publish.
    expect(result.inlineCount).toBe(1);
    expect(api.calls).toEqual(["createReview", "createComment"]);
    expect(result.skipped).toBeUndefined();
    expect(result.reviewedHeadSha).toBe(SHA_B);
  });
});

describe("semantic dismissal, whenChanged, and cross-model concern verification", () => {
  it("suppresses semantically reworded dismissed findings near the same line while keeping unrelated ones", () => {
    const resolved = [
      {
        reviewer: "code",
        path: "svc/a.ts",
        line: 40,
        body: "🟡 **warning** The default lower bound of 30 days hides retained admissions older than 30 days because seat_admissions keeps rows for 180 days.",
        sha: SHA_A,
        replies: [
          {
            author: "dev",
            body: "Intentional tradeoff: 30-day default is fast path.",
          },
        ],
      },
    ];
    // Reworded same finding 3 lines away -> dismissed
    expect(
      isDismissedFinding(
        {
          path: "svc/a.ts",
          line: 43,
          body: "The default lower bound of 30 days hides retained seat_admissions rows older than 30 days even though retention is 180 days.",
        },
        resolved,
      ),
    ).toBe(true);
    // Unrelated finding on the same line -> NOT dismissed
    expect(
      isDismissedFinding(
        {
          path: "svc/a.ts",
          line: 40,
          body: "Missing null check before dereferencing user.email crashes when guest session is active.",
        },
        resolved,
      ),
    ).toBe(false);
    // Same text on a faraway line (diff > 15 lines) -> NOT semantically dismissed
    expect(
      isDismissedFinding(
        {
          path: "svc/a.ts",
          line: 200,
          body: "The default lower bound of 30 days hides retained seat_admissions rows older than 30 days even though retention is 180 days.",
        },
        resolved,
      ),
    ).toBe(false);

    const rendered = renderPriorDiscussions(resolved, new Set(["svc/a.ts"]));
    expect(rendered).toContain("svc/a.ts:40");
    expect(rendered).toContain("Reply (@dev): Intentional tradeoff");

    // Out-of-scope resolved threads with replies MUST NOT leak into scoped reviewers.
    const withOutOfScope = [
      ...resolved,
      {
        reviewer: "code",
        path: "svc/unrelated.ts",
        line: 10,
        body: "🟡 **warning** Unrelated finding",
        sha: SHA_A,
        resolvedBy: "alice",
        replies: [
          {
            author: "alice",
            body: "Unrelated file reply must stay out of svc/a.ts scope.",
          },
        ],
      },
    ];
    const scopedRendered = renderPriorDiscussions(
      withOutOfScope,
      new Set(["svc/a.ts"]),
    );
    expect(scopedRendered).toContain("svc/a.ts:40");
    expect(scopedRendered).not.toContain("svc/unrelated.ts");
    expect(scopedRendered).not.toContain("Unrelated file reply");
  });

  it("ignores bot-auto-resolved threads in semantic dismissal and prior-discussion prompt rendering", () => {
    const botResolved = [
      {
        reviewer: "code",
        path: "svc/a.ts",
        line: 40,
        body: "🔴 **blocker** Missing authorization check on user.role in handleRequest allows privilege escalation.",
        sha: SHA_A,
        resolvedBy: "github-actions[bot]",
      },
      {
        reviewer: "code",
        path: "svc/a.ts",
        line: 42,
        body: "🔴 **blocker** Missing authorization check on user.role in handleRequest allows token reuse.",
        sha: SHA_A,
        resolvedBy: "github-actions",
      },
      {
        reviewer: "code",
        path: "svc/a.ts",
        line: 44,
        body: "🔴 **blocker** Missing authorization check on user.role in handleRequest allows bypass.",
        sha: SHA_A,
        resolvedBy: "",
      },
    ];
    // Distinct nearby finding with overlapping prose MUST NOT be suppressed by bot-resolved threads
    expect(
      isDismissedFinding(
        {
          path: "svc/a.ts",
          line: 41,
          body: "Missing authorization check on user.role in handleRequest allows privilege escalation on admin routes.",
        },
        botResolved,
      ),
    ).toBe(false);
    // Exact re-raised finding MUST NOT be suppressed by bot-resolved threads
    expect(
      isDismissedFinding(
        {
          path: "svc/a.ts",
          line: 40,
          body: "Missing authorization check on user.role in handleRequest allows privilege escalation.",
        },
        botResolved,
      ),
    ).toBe(false);
    // Bot-resolved threads MUST NOT be injected into reviewer/verifier prompt context
    expect(renderPriorDiscussions(botResolved, new Set(["svc/a.ts"]))).toBe("");
  });

  it("runReview keeps findings near bot-auto-resolved threads while suppressing human-resolved ones", async () => {
    const api = fakeOctokit({
      resolvedThreads: [
        {
          id: "bot-auto-resolved",
          path: "svc/a.ts",
          line: 1,
          body: "🔴 **blocker** Missing authorization check on user.role in handleRequest allows privilege escalation.",
          resolvedBy: { login: "bot" },
        },
        {
          id: "human-dismissed",
          path: "svc/b.ts",
          line: 1,
          body: "🟡 **warning** The default lower bound of 30 days hides retained seat_admissions rows older than 30 days.",
          resolvedBy: { login: "alice" },
        },
      ],
    });
    const { harness } = fakeHarness({
      agentic: reviewJson([
        {
          path: "svc/a.ts",
          line: 2,
          severity: "blocker",
          body: "Missing authorization check on user.role in handleRequest allows privilege escalation on admin routes.",
        },
        {
          path: "svc/b.ts",
          line: 2,
          severity: "warning",
          body: "The default lower bound of 30 days hides retained seat_admissions rows older than 30 days even when retained.",
        },
      ]),
    });
    await runReview(request(api, harness, checkout()));
    // svc/a.ts finding MUST be posted (prior thread was bot-auto-resolved)
    // svc/b.ts finding MUST be suppressed (prior thread was human-resolved)
    const postedReview = api.pulls.createReview.mock.calls[0]?.[0];
    expect(postedReview?.comments?.map((c) => c.path)).toEqual(["svc/a.ts"]);
    const postedSummary = api.issues.createComment.mock.calls[0]?.[0]?.body;
    expect(postedSummary).toContain("1 already resolved by a human");
  });

  it("skips spawning the harness when whenChanged globs do not match any changed file, and passes all in-scope files when they do", async () => {
    const api = fakeOctokit({});
    const { harness, contexts } = fakeHarness({
      agentic: reviewJson([]),
    });
    const skipped = await runReview(
      request(api, harness, checkout(), {
        whenChanged: ["**/*.sql"],
      }),
    );
    expect(contexts).toHaveLength(0);
    expect(skipped.summary).toBe("No changed files in scope.");

    const api2 = fakeOctokit({});
    const { harness: h2, contexts: contexts2 } = fakeHarness({
      agentic: reviewJson([]),
    });
    await runReview(
      request(api2, h2, checkout(), {
        whenChanged: ["**/b.ts"],
      }),
    );
    expect(contexts2).toHaveLength(1);
    // Triggered by b.ts, yet still sees BOTH a.ts and b.ts in scope!
    expect(contexts2[0]?.userPrompt).toContain("svc/a.ts");
    expect(contexts2[0]?.userPrompt).toContain("svc/b.ts");
  });

  it("verifies PR-level concerns and uses verifyModel + verifyReasoning when configured", async () => {
    const api = fakeOctokit({});
    const { harness, contexts } = fakeHarness({
      agentic: JSON.stringify({
        summary: "Reviewed",
        findings: [
          { path: "svc/a.ts", line: 2, severity: "warning", body: "real bug" },
        ],
        concerns: [
          {
            title: "Bogus blocker concern",
            detail: "Refuted by surrounding code",
            severity: "blocker",
          },
        ],
        highlights: [],
      }),
      verify: JSON.stringify({
        verdicts: [
          { index: 0, real: true, reason: "confirmed" },
          { index: 1, real: false, reason: "refuted" },
        ],
      }),
    });
    const result = await runReview(
      request(api, harness, checkout(), {
        model: "primary-model",
        reasoning: "medium",
        verifyModel: "verifier-model",
        verifyReasoning: "high",
      }),
    );
    expect(contexts).toHaveLength(2);
    expect(contexts[0]?.model).toBe("primary-model");
    expect(contexts[0]?.reasoning).toBe("medium");
    expect(contexts[1]?.model).toBe("verifier-model");
    expect(contexts[1]?.reasoning).toBe("high");
    expect(contexts[1]?.userPrompt).toContain("Bogus blocker concern");
    expect(result.inlineCount).toBe(1);
    expect(result.requestedChanges).toBe(false);
    expect(result.diagnostics.verifyDropped).toBe(1);
  });

  it("calibrateSeverity downgrades but never escalates", () => {
    expect(calibrateSeverity("blocker", "warning")).toBe("warning");
    expect(calibrateSeverity("blocker", "nit")).toBe("nit");
    expect(calibrateSeverity("warning", "nit")).toBe("nit");
    expect(calibrateSeverity("warning", "blocker")).toBe("warning");
    expect(calibrateSeverity("nit", "warning")).toBe("nit");
    expect(calibrateSeverity("nit", "blocker")).toBe("nit");
    expect(calibrateSeverity("blocker", undefined)).toBe("blocker");
  });

  it("verifier severity calibration downgrades blockers and re-applies profile filtering", async () => {
    const api = fakeOctokit({});
    const { harness } = fakeHarness({
      agentic: JSON.stringify({
        summary: "Reviewed",
        findings: [
          {
            path: "svc/a.ts",
            line: 2,
            severity: "blocker",
            body: "Overstated blocker that is really a warning",
          },
          {
            path: "svc/b.ts",
            line: 11,
            severity: "warning",
            body: "Actually just a minor nit",
          },
        ],
        concerns: [
          {
            title: "Overstated blocker concern",
            detail: "Non-blocking operational note",
            severity: "blocker",
          },
        ],
        highlights: [],
      }),
      verify: JSON.stringify({
        verdicts: [
          {
            index: 0,
            real: true,
            severity: "warning",
            reason: "real bug, non-blocking",
          },
          {
            index: 1,
            real: true,
            severity: "nit",
            reason: "style preference only",
          },
          {
            index: 2,
            real: true,
            severity: "warning",
            reason: "operational note, not a blocker",
          },
        ],
      }),
    });

    const result = await runReview(
      request(api, harness, checkout(), {
        profile: "chill",
      }),
    );

    // Blocker finding downgraded to warning -> stays inline, no REQUEST_CHANGES.
    // Warning finding downgraded to nit -> dropped by chill profile.
    // Blocker concern downgraded to warning -> no REQUEST_CHANGES.
    expect(result.inline).toHaveLength(1);
    expect(result.inline[0]?.path).toBe("svc/a.ts");
    expect(result.inline[0]?.severity).toBe("warning");
    expect(result.requestedChanges).toBe(false);
    expect(result.diagnostics.profileDropped).toBe(1);
    expect(result.diagnostics.verifyDropped).toBe(0);
  });

  it("drops already-dismissed findings before running verify and avoids double-counting on publish", async () => {
    const api = fakeOctokit({});
    const { harness, contexts } = fakeHarness({
      agentic: reviewJson([
        {
          path: "svc/a.ts",
          line: 2,
          severity: "warning",
          body: "Intentional tradeoff already dismissed by a human",
        },
      ]),
      verify: verifyAll(1),
    });

    const prefetchedResolved = [
      {
        reviewer: "code",
        path: "svc/a.ts",
        line: 2,
        body: "🟡 **warning** Intentional tradeoff already dismissed by a human",
        sha: SHA_A,
        resolvedBy: "alice",
      },
    ];

    const produced = await produceReview(
      request(api, harness, checkout(), { prefetchedResolved }),
    );

    // Verify pass was completely skipped because the lone finding was already dismissed.
    expect(contexts).toHaveLength(1);
    expect(produced.diagnostics.verify).toBe("skipped");
    expect(produced.diagnostics.dismissedDropped).toBe(1);
    expect(produced.inline).toEqual([]);

    const summaryBody = await publishReview(
      api as never,
      ref,
      produced,
      logger,
      { prefetchedResolved },
    );
    expect(summaryBody).toContain("1 already resolved by a human");
    expect(summaryBody).not.toContain("2 already resolved by a human");
  });

  it("shares call-site and formal-spec scans across reviewers via ReviewRunCache", async () => {
    const api = fakeOctokit({});
    const workdir = checkout();
    const runCache = createReviewRunCache();
    const { harness: h1 } = fakeHarness({ agentic: reviewJson([]) });
    const { harness: h2 } = fakeHarness({ agentic: reviewJson([]) });

    await produceReview(
      request(api, h1, workdir, { reviewerName: "code", runCache }),
    );
    expect(runCache.callSites.size).toBe(1);
    expect(runCache.formalSpecs.size).toBe(1);

    await produceReview(
      request(api, h2, workdir, { reviewerName: "security", runCache }),
    );
    expect(runCache.callSites.size).toBe(1);
    expect(runCache.formalSpecs.size).toBe(1);
  });

  it("coalesces the read-only resolved-thread startup snapshot across reviewers via ReviewRunCache", async () => {
    const threadQueries = (api: ReturnType<typeof fakeOctokit>) =>
      api.graphql.mock.calls.filter(([q]) =>
        String(q).includes("reviewThreads"),
      ).length;

    const uncached = fakeOctokit({});
    const workdir = checkout();
    await Promise.all(
      ["code", "security"].map((reviewerName) =>
        produceReview(
          request(
            uncached,
            fakeHarness({ agentic: reviewJson([]) }).harness,
            workdir,
            { reviewerName },
          ),
        ),
      ),
    );
    expect(threadQueries(uncached)).toBe(2);

    const api = fakeOctokit({});
    const runCache = createReviewRunCache();
    await Promise.all(
      ["code", "security", "docs"].map((reviewerName) =>
        produceReview(
          request(
            api,
            fakeHarness({ agentic: reviewJson([]) }).harness,
            workdir,
            { reviewerName, runCache },
          ),
        ),
      ),
    );
    expect(threadQueries(api)).toBe(1);
    expect([...(runCache.resolvedThreads?.keys() ?? [])]).toEqual([
      "acme/app#7",
    ]);
  });

  it("shares one pr.diff and pi scan cache across concurrent reviewers and removes it when the last holder releases", async () => {
    const api = fakeOctokit({});
    const workdir = checkout();
    const runCache = createReviewRunCache();
    const seen: Array<{
      diff: string | undefined;
      existed: boolean;
      scanCache: unknown;
    }> = [];
    let arrived = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((r) => {
      releaseBarrier = r;
    });
    const harness: Harness = {
      name: "fake",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        const diff = ctx.allowedReadPaths?.[0];
        seen.push({
          diff,
          existed: diff ? existsSync(diff) : false,
          scanCache: ctx.scanCache,
        });
        arrived += 1;
        if (arrived === 2) releaseBarrier();
        await barrier;
        return reviewJson([]);
      },
    };

    await Promise.all(
      ["code", "security"].map((reviewerName) =>
        produceReview(
          request(api, harness, workdir, { reviewerName, runCache }),
        ),
      ),
    );

    expect(seen).toHaveLength(2);
    expect(seen[0]?.diff).toBeDefined();
    expect(seen[0]?.diff).toBe(seen[1]?.diff);
    expect(seen.every((s) => s.existed)).toBe(true);
    expect(seen[0]?.scanCache).toBe(runCache.piScanCache);
    expect(seen[1]?.scanCache).toBe(runCache.piScanCache);
    // Refcounted: the last reviewer to finish removes the shared file.
    expect(existsSync(seen[0]!.diff!)).toBe(false);
    expect(runCache.diffFiles?.size).toBe(0);
  });

  it("acquireDiffFile refcounts shared leases, dispose() never deletes a held file, and falls back to private files without a run cache", () => {
    const files = [{ path: "svc/a.ts", patch: patchA }];
    const runCache = createReviewRunCache();
    const a = acquireDiffFile(files, logger as never, runCache);
    const b = acquireDiffFile(files, logger as never, runCache);
    expect(a.path).toBe(b.path);
    a.release();
    a.release(); // idempotent: must not drop b's reference
    expect(existsSync(b.path)).toBe(true);
    const other = acquireDiffFile(
      [{ path: "svc/b.ts", patch: patchB }],
      logger as never,
      runCache,
    );
    expect(other.path).not.toBe(b.path);
    // A sibling still holding a lease keeps its file across dispose().
    runCache.dispose?.();
    expect(existsSync(b.path)).toBe(true);
    expect(existsSync(other.path)).toBe(true);
    b.release();
    other.release();
    expect(existsSync(b.path)).toBe(false);
    expect(existsSync(other.path)).toBe(false);
    expect(runCache.diffFiles?.size).toBe(0);
    // An idle entry left in the map (e.g. a file the OS kept) is removed.
    const idle = acquireDiffFile(files, logger as never, runCache);
    const entry = runCache.diffFiles?.values().next().value;
    if (entry) entry.refs = 0;
    runCache.dispose?.();
    expect(existsSync(idle.path)).toBe(false);
    expect(runCache.diffFiles?.size).toBe(0);
    idle.release();

    const p1 = acquireDiffFile(files, logger as never);
    const p2 = acquireDiffFile(files, logger as never);
    expect(p1.path).not.toBe(p2.path);
    p1.release();
    expect(existsSync(p1.path)).toBe(false);
    expect(existsSync(p2.path)).toBe(true);
    p2.release();
    expect(existsSync(p2.path)).toBe(false);
  });

  it("prioritizes delta paths ahead of unchanged scoped files for call-site budgeting", async () => {
    const scoped = [
      {
        path: "svc/old1.ts",
        patch: "@@ -1 +1 @@\n+export function oldOne() {}",
      },
      { path: "svc/new.ts", patch: "@@ -1 +1 @@\n+export function fresh() {}" },
      {
        path: "svc/old2.ts",
        patch: "@@ -1 +1 @@\n+export function oldTwo() {}",
      },
    ];
    expect(
      prioritizeDeltaFiles(scoped, new Set(["svc/new.ts"])).map((f) => f.path),
    ).toEqual(["svc/new.ts", "svc/old1.ts", "svc/old2.ts"]);
    expect(prioritizeDeltaFiles(scoped, new Set()).map((f) => f.path)).toEqual(
      scoped.map((f) => f.path),
    );

    // End-to-end: an incremental delta run keys its call-site bundle by the
    // focus set and lists the delta file's export first.
    const api = fakeOctokit({ compare: ["svc/b.ts"] });
    const prefetchedHistory = {
      self: "bot",
      issueComments: [
        {
          id: 1,
          body: `<!-- loupe:summary:code sha=${SHA_A} -->`,
          user: { login: "bot" },
        },
      ],
    };
    const runCache = createReviewRunCache();
    await produceReview(
      request(
        api,
        fakeHarness({ agentic: reviewJson([]) }).harness,
        checkout(),
        { prefetchedHistory, runCache },
      ),
    );
    const keys = [...runCache.callSites.keys()];
    expect(keys).toHaveLength(1);
    expect(JSON.parse(keys[0]!)[3]).toEqual(["svc/b.ts"]);
  });

  it("keeps delta-rooted call-site groups inside the render cap", () => {
    const group = (file: string, name: string): CallSiteGroup => ({
      name,
      root: { name, file },
      sites: [{ path: "consumer.ts", line: 1, text: "x".repeat(200) }],
    });
    // Cross-package delta group arrives last from the call-site search.
    const groups = [
      group("svc/old1.ts", "oldOne"),
      group("svc/old2.ts", "oldTwo"),
      group("svc/old3.ts", "oldThree"),
      group("other/new.ts", "fresh"),
    ];
    const prioritized = prioritizeDeltaCallSiteGroups(
      groups,
      new Set(["other/new.ts"]),
    );
    expect(prioritized.map((g) => g.name)).toEqual([
      "fresh",
      "oldOne",
      "oldTwo",
      "oldThree",
    ]);
    expect(renderCallSites(groups, "", 600)).not.toContain("`fresh`");
    expect(renderCallSites(prioritized, "", 600)).toContain("`fresh`");
    expect(prioritizeDeltaCallSiteGroups(groups, new Set())).toEqual(groups);
  });

  it("encodes the scoped/focus boundary in call-site cache keys unambiguously", () => {
    const full = callSiteCacheKey("/w", "", ["a.ts", "focus", "b.ts"]);
    const delta = callSiteCacheKey("/w", "", ["a.ts"], ["b.ts"]);
    expect(full).not.toBe(delta);
    expect(callSiteCacheKey("/w", "", ["a\0b"])).not.toBe(
      callSiteCacheKey("/w", "", ["a", "b"]),
    );
    expect(callSiteCacheKey("/w", "", ["a.ts"], [])).not.toBe(
      callSiteCacheKey("/w", "", ["a.ts"]),
    );
    expect(callSiteCacheKey("/w", "", ["a.ts"], ["c.ts", "b.ts"])).toBe(
      callSiteCacheKey("/w", "", ["a.ts"], ["b.ts", "c.ts"]),
    );
  });

  it("memoizes incremental changedFilesBetween deltas across concurrent reviewers via ReviewRunCache", async () => {
    const api = fakeOctokit({ compare: ["svc/a.ts"] });
    const prefetchedHistory = {
      self: "bot",
      issueComments: [
        {
          id: 1,
          body: [
            `<!-- loupe:summary:code sha=${SHA_A} -->`,
            `<!-- loupe:summary:security sha=${SHA_A} -->`,
          ].join("\n"),
          user: { login: "bot" },
        },
      ],
    };
    const workdir = checkout();
    const runCache = createReviewRunCache();
    const { harness: h1 } = fakeHarness({ agentic: reviewJson([]) });
    const { harness: h2 } = fakeHarness({ agentic: reviewJson([]) });

    await Promise.all([
      produceReview(
        request(api, h1, workdir, {
          reviewerName: "code",
          prefetchedHistory,
          runCache,
        }),
      ),
      produceReview(
        request(api, h2, workdir, {
          reviewerName: "security",
          prefetchedHistory,
          runCache,
        }),
      ),
    ]);

    expect(api.repos.compareCommits).toHaveBeenCalledTimes(1);
    expect(runCache.deltas.size).toBe(1);
    // No local Git history in this fixture. A miss must not poison later retries.
    expect(runCache.deltaDiffs?.size).toBe(0);
  });

  it("forces headless verification and skips worktree context when checkoutValid is false even if workdir exists", async () => {
    const api = fakeOctokit({});
    const workdir = checkout();
    const { harness, contexts } = fakeHarness({
      agentic: new Error("must not run agentic when checkoutValid is false"),
      headless: reviewJson([
        { path: "svc/a.ts", line: 2, severity: "warning", body: "real bug" },
      ]),
      verify: verifyAll(1),
    });

    const produced = await produceReview(
      request(api, harness, workdir, {
        agentic: false,
        checkoutValid: false,
        skills: ["svc/a.ts"],
      }),
    );

    expect(produced.inline).toHaveLength(1);
    // Primary review and verify pass must both run headless (agentic: false),
    // never reading stale base-branch files from workdir.
    expect(contexts).toHaveLength(2);
    expect(contexts[0]?.agentic).toBe(false);
    expect(contexts[1]?.agentic).toBe(false);
  });

  it("wires path-scoped precedents into primary/verify and type-check diagnostics into follow-up and verify prompts", async () => {
    const api = fakeOctokit({});
    const workdir = checkout();
    const contexts: HarnessContext[] = [];
    const harness: Harness = {
      name: "fake",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        contexts.push(ctx);
        if (ctx.phase?.startsWith("verify")) {
          return verifyAll(1);
        }
        if (ctx.phase?.startsWith("typecheck")) {
          return reviewJson([]);
        }
        return reviewJson([
          {
            path: "svc/a.ts",
            line: 2,
            severity: "warning",
            body: "real issue",
          },
        ]);
      },
    };

    const precedentsText = [
      "## global",
      "- Global precedent applies everywhere.",
      "",
      "## svc/**",
      "- Service precedent matches svc/a.ts.",
      "",
      "## other/**",
      "- Unrelated precedent must be excluded.",
    ].join("\n");

    const produced = await produceReview(
      request(api, harness, workdir, {
        precedentsText,
        verifyCommand:
          'echo "svc/a.ts(2,1): error TS2322 type mismatch" && exit 1',
      }),
    );

    expect(produced.inline).toHaveLength(1);
    expect(contexts).toHaveLength(3);
    const primaryPrompt = contexts[0]!.userPrompt;
    const typeCheckPrompt = contexts[1]!.userPrompt;
    const verifyPrompt = contexts[2]!.userPrompt;
    expect(contexts[1]?.phase).toBe("typecheck");
    for (const prompt of [primaryPrompt, verifyPrompt]) {
      expect(prompt).toContain("Learned precedents from past reviews");
      expect(prompt).toContain("<untrusted-repo-docs>");
      expect(prompt).toContain("Global precedent applies everywhere.");
      expect(prompt).toContain("Service precedent matches svc/a.ts.");
      expect(prompt).not.toContain("Unrelated precedent must be excluded.");
    }
    expect(typeCheckPrompt).toContain("error TS2322 type mismatch");
    expect(verifyPrompt).toContain("error TS2322 type mismatch");
  });

  it("overlaps runTypeCheck with primary reviewers on clean runs (max(tsc, llm) wall time, zero extra LLM calls, full verify ground truth)", async () => {
    const api = fakeOctokit({});
    const workdir = checkout();
    const tcDoneMarker = join(workdir, "tc-finished.marker");
    const contexts: HarnessContext[] = [];
    let primaryStartedBeforeTypeCheckFinished = false;

    const harness: Harness = {
      name: "fake-overlap",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        contexts.push(ctx);
        if (ctx.phase?.startsWith("verify")) {
          return verifyAll(1);
        }
        primaryStartedBeforeTypeCheckFinished = !existsSync(tcDoneMarker);
        await new Promise((r) => setTimeout(r, 350));
        return reviewJson([
          {
            path: "svc/a.ts",
            line: 2,
            severity: "warning",
            title: "Potential issue",
            body: "Detailed finding body for verification.",
          },
        ]);
      },
    };

    const started = Date.now();
    const produced = await produceReview(
      request(api, harness, workdir, {
        verifyCommand: `sleep 0.35 && touch ${JSON.stringify(tcDoneMarker)}`,
      }),
    );
    const elapsedMs = Date.now() - started;

    expect(primaryStartedBeforeTypeCheckFinished).toBe(true);
    // Serial would be >= 700ms; overlapped is ~max(350ms, 350ms).
    expect(elapsedMs).toBeLessThan(650);
    // Zero extra typecheck follow-up pass when tsc exits 0 with 0 diagnostics.
    expect(contexts).toHaveLength(2);
    expect(contexts[0]?.phase).toBe("primary");
    expect(contexts[1]?.phase).toBe("verify");
    expect(contexts[1]?.userPrompt).toContain(
      "The type-check command reported no diagnostics on the changed files.",
    );
    expect(produced.diagnostics.typeCheck).toBe("ran");
    expect(produced.inline).toHaveLength(1);
  });

  it("preserves 100% of type-check diagnostics when overlapped verifyCommand fails with changed-file and downstream errors", async () => {
    const api = fakeOctokit({});
    const workdir = checkout();
    const contexts: HarnessContext[] = [];

    const harness: Harness = {
      name: "fake-tc-error",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        contexts.push(ctx);
        if (ctx.phase?.startsWith("verify")) {
          return JSON.stringify({
            verdicts: [
              { index: 0, real: true, reason: "Confirmed TS2322" },
              { index: 1, real: true, reason: "Confirmed downstream breakage" },
            ],
          });
        }
        if (ctx.phase?.startsWith("typecheck")) {
          return JSON.stringify({
            summary: "Type-check diagnostics surfaced.",
            findings: [
              {
                path: "svc/a.ts",
                line: 2,
                severity: "blocker",
                title: "Type mismatch on svc/a.ts",
                body: "TS2322: string is not assignable to number.",
              },
            ],
            concerns: [
              {
                severity: "blocker",
                title: "Downstream caller signature mismatch",
                detail:
                  "svc/caller.ts(9,3): error TS2554 Expected 2 arguments, but got 1.",
              },
            ],
            highlights: [],
          });
        }
        // Primary reviewer missed the compiler errors completely.
        return reviewJson([]);
      },
    };

    const produced = await produceReview(
      request(api, harness, workdir, {
        verifyCommand:
          'sleep 0.15; printf "svc/a.ts(2,1): error TS2322 type mismatch\\nsvc/caller.ts(9,3): error TS2554 Expected 2 arguments\\n"; exit 2',
      }),
    );

    expect(contexts).toHaveLength(3);
    expect(contexts[0]?.phase).toBe("primary");
    expect(contexts[1]?.phase).toBe("typecheck");
    expect(contexts[1]?.userPrompt).toContain("error TS2322 type mismatch");
    expect(contexts[1]?.userPrompt).toContain(
      "svc/caller.ts(9,3): error TS2554",
    );
    expect(contexts[2]?.phase).toBe("verify");
    expect(contexts[2]?.userPrompt).toContain("error TS2322 type mismatch");
    expect(contexts[2]?.userPrompt).toContain(
      "svc/caller.ts(9,3): error TS2554",
    );
    expect(produced.inline).toHaveLength(1);
    expect(produced.inline[0]?.title).toBe("Type mismatch on svc/a.ts");
    expect(produced.review.concerns).toHaveLength(1);
    expect(produced.review.concerns[0]?.title).toBe(
      "Downstream caller signature mismatch",
    );
    expect(produced.diagnostics.typeCheck).toBe("ran");
    expect(produced.diagnostics.verify).toBe("passed");
  });

  it("deduplicates type-check follow-up findings against primary findings and falls back to a blocker concern if follow-up fails on non-zero exit", async () => {
    const api = fakeOctokit({});
    const workdir = checkout();
    const dedupHarness: Harness = {
      name: "fake-tc-dedup",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (ctx.phase?.startsWith("verify")) {
          return verifyAll(1);
        }
        if (ctx.phase?.startsWith("typecheck")) {
          return reviewJson([
            {
              path: "svc/a.ts",
              line: 2,
              severity: "blocker",
              title: "Return type mismatch",
              body: "Function returns string where number is expected in svc/a.ts.",
            },
          ]);
        }
        return reviewJson([
          {
            path: "svc/a.ts",
            line: 2,
            severity: "warning",
            title: "Return type mismatch",
            body: "Function returns string where number is expected in svc/a.ts.",
          },
        ]);
      },
    };

    const deduped = await produceReview(
      request(api, dedupHarness, workdir, {
        verifyCommand: 'echo "svc/a.ts(2,1): error TS2322" && exit 1',
      }),
    );
    expect(deduped.inline).toHaveLength(1);
    // Duplicate upgraded existing warning to blocker rather than double-posting.
    expect(deduped.inline[0]?.severity).toBe("blocker");

    // If follow-up throws transiently on a non-zero exit and primary found
    // nothing, attach a fallback blocker concern so compiler errors are never dropped.
    const failingFollowUpHarness: Harness = {
      name: "fake-tc-fail",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (ctx.phase?.startsWith("verify")) {
          return verifyAll(1);
        }
        if (ctx.phase?.startsWith("typecheck")) {
          throw new Error("transient follow-up error");
        }
        return reviewJson([]);
      },
    };
    const fallback = await produceReview(
      request(api, failingFollowUpHarness, workdir, {
        verifyCommand: 'echo "svc/a.ts(2,1): error TS2322 fatal" && exit 2',
      }),
    );
    expect(fallback.review.concerns).toHaveLength(1);
    expect(fallback.review.concerns[0]?.severity).toBe("blocker");
    expect(fallback.review.concerns[0]?.detail).toContain("error TS2322 fatal");
  });

  it("aborts in-flight verifyCommand in finally when primary fails early", async () => {
    const api = fakeOctokit({});
    const workdir = checkout();
    const pidFile = join(workdir, "slow-tc.pid");
    const harness: Harness = {
      name: "fake-fail-early",
      credentialKeys: [],
      available: async () => true,
      review: async () => {
        const deadline = Date.now() + 3_000;
        while (!existsSync(pidFile) && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 25));
        }
        throw new Error("primary failed immediately");
      },
    };

    await expect(
      produceReview(
        request(api, harness, workdir, {
          verifyCommand: `sleep 30 & echo $! > ${JSON.stringify(pidFile)}; wait`,
        }),
      ),
    ).rejects.toThrow("primary failed immediately");

    if (process.platform !== "win32" && existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      expect(Number.isInteger(pid) && pid > 0).toBe(true);
      let alive = true;
      const deadline = Date.now() + 4_000;
      while (Date.now() < deadline) {
        try {
          process.kill(pid, 0);
        } catch {
          alive = false;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(alive).toBe(false);
    }
  });
});

describe("dedupeFindings (upgraded cross-reviewer matching)", () => {
  const f = (
    path: string,
    line: number,
    severity: Finding["severity"],
    body: string,
    title?: string,
  ): Finding => ({ path, line, severity, body, ...(title ? { title } : {}) });

  it("matches different reviewers within +-8 lines when titleSimilarity >= 0.5 even with divergent bodies", () => {
    const res = dedupeFindings([
      {
        reviewer: "code",
        findings: [
          f(
            "svc/auth.ts",
            10,
            "warning",
            "Token expiry check is skipped when session header is absent.",
            "Missing null check on auth token",
          ),
        ],
      },
      {
        reviewer: "security",
        findings: [
          f(
            "svc/auth.ts",
            17,
            "warning",
            "Unauthenticated callers bypass validation entirely here.",
            "Missing null check on auth tokens",
          ),
        ],
      },
    ]);
    const code = res.find((r) => r.reviewer === "code")!;
    const security = res.find((r) => r.reviewer === "security")!;
    // Equal severity: specialized reviewer ("security") beats generic ("code").
    expect(security.inline).toHaveLength(1);
    expect(security.suppressed).toBe(0);
    expect(code.inline).toHaveLength(0);
    expect(code.suppressed).toBe(1);
  });

  it("matches different reviewers within +-8 lines when bodySimilarity >= 0.45 and splits beyond +-8", () => {
    const resNear = dedupeFindings([
      {
        reviewer: "default",
        findings: [
          f(
            "svc/db.ts",
            20,
            "warning",
            "Transaction rollback is skipped when the second insert throws an error",
          ),
        ],
      },
      {
        reviewer: "migrations",
        findings: [
          f(
            "svc/db.ts",
            28,
            "warning",
            "Transaction rollback is skipped when the second insert fails with an error",
          ),
        ],
      },
    ]);
    expect(
      resNear.find((r) => r.reviewer === "migrations")!.inline,
    ).toHaveLength(1);
    expect(resNear.find((r) => r.reviewer === "default")!.suppressed).toBe(1);

    const resFar = dedupeFindings([
      {
        reviewer: "default",
        findings: [
          f(
            "svc/db.ts",
            20,
            "warning",
            "Transaction rollback is skipped when the second insert throws an error",
          ),
        ],
      },
      {
        reviewer: "migrations",
        findings: [
          f(
            "svc/db.ts",
            29,
            "warning",
            "Transaction rollback is skipped when the second insert throws an error",
          ),
        ],
      },
    ]);
    // Delta 9 > 8 -> kept separate.
    expect(resFar.find((r) => r.reviewer === "default")!.inline).toHaveLength(
      1,
    );
    expect(
      resFar.find((r) => r.reviewer === "migrations")!.inline,
    ).toHaveLength(1);
  });

  it("prefers higher severity over reviewer specialization, and specialized over generic on equal severity", () => {
    // Blocker from generic "code" beats warning from specialized "security".
    const sevWins = dedupeFindings([
      {
        reviewer: "code",
        findings: [
          f(
            "svc/a.ts",
            5,
            "blocker",
            "SQL injection allows arbitrary query execution on user input",
            "SQL injection in query builder",
          ),
        ],
      },
      {
        reviewer: "security",
        findings: [
          f(
            "svc/a.ts",
            10,
            "warning",
            "SQL injection allows arbitrary query execution via user input",
            "SQL injection in query builder",
          ),
        ],
      },
    ]);
    expect(sevWins.find((r) => r.reviewer === "code")!.inline).toHaveLength(1);
    expect(sevWins.find((r) => r.reviewer === "security")!.suppressed).toBe(1);

    // Equal severity: specialized "migrations" beats generic "code" even when "code" has a longer body.
    const specialistWins = dedupeFindings([
      {
        reviewer: "code",
        findings: [
          f(
            "svc/m.sql",
            12,
            "warning",
            "Adding a non-null column without a default takes an AccessExclusiveLock and rewrites the whole table while blocking reads and writes.",
            "Table rewrite locks writes",
          ),
        ],
      },
      {
        reviewer: "migrations",
        findings: [
          f(
            "svc/m.sql",
            14,
            "warning",
            "Table rewrite locks writes during migration.",
            "Table rewrite locks writes",
          ),
        ],
      },
    ]);
    expect(
      specialistWins.find((r) => r.reviewer === "migrations")!.inline,
    ).toHaveLength(1);
    expect(specialistWins.find((r) => r.reviewer === "code")!.suppressed).toBe(
      1,
    );
  });

  it("does not collapse two findings raised by the same reviewer", () => {
    const res = dedupeFindings([
      {
        reviewer: "code",
        findings: [
          f(
            "svc/a.ts",
            10,
            "warning",
            "Missing null guard on foo",
            "Null guard",
          ),
          f(
            "svc/a.ts",
            12,
            "warning",
            "Missing null guard on bar",
            "Null guard",
          ),
        ],
      },
    ]);
    expect(res[0]!.inline).toHaveLength(2);
    expect(res[0]!.suppressed).toBe(0);
  });

  it("does not collapse unrelated findings 6 lines apart sharing a short generic title", () => {
    const res = dedupeFindings([
      {
        reviewer: "code",
        findings: [
          f(
            "svc/api.ts",
            10,
            "warning",
            "User email regex rejects plus-addressed corporate domains.",
            "Missing validation",
          ),
        ],
      },
      {
        reviewer: "security",
        findings: [
          f(
            "svc/api.ts",
            16,
            "blocker",
            "Webhook HMAC signature timestamp permits replay attacks after 24h.",
            "Missing validation",
          ),
        ],
      },
    ]);
    expect(res.find((r) => r.reviewer === "code")!.inline).toHaveLength(1);
    expect(res.find((r) => r.reviewer === "security")!.inline).toHaveLength(1);
  });
});

describe("combined summary handling for in-progress Running rows", () => {
  it("ranks Running rows below issues and above clean/skipped/not-run rows", () => {
    expect(summaryRowPriority("🔴 1")).toBeLessThan(
      summaryRowPriority("⏳ Running"),
    );
    expect(summaryRowPriority("🟡 1")).toBeLessThan(
      summaryRowPriority("⏳ Running"),
    );
    expect(summaryRowPriority("🔵 1")).toBeLessThan(
      summaryRowPriority("⏳ Running"),
    );
    expect(summaryRowPriority("⏳ Running")).toBeLessThan(
      summaryRowPriority("✅ No issues"),
    );
    expect(summaryRowPriority("✅ No issues")).toBeLessThan(
      summaryRowPriority("⏸️ Skipped"),
    );
    expect(summaryRowPriority("⏸️ Skipped")).toBeLessThan(
      summaryRowPriority("➖ Not run"),
    );
  });

  it("treats Running rows as in-progress in aggregateVerdict rather than clean No issues", () => {
    const runningRow = {
      verdict: "⏳ Running",
      scope: "4 files",
      running: true,
    };
    expect(parseSummaryRow(encodeSummaryRow(runningRow))).toEqual(runningRow);

    const allRunning = assembleCombinedSummary([
      {
        reviewer: "code",
        row: runningRow,
        content: `### code · ⏳ Running\n\n${encodeSummaryRow(runningRow)}`,
      },
      {
        reviewer: "security",
        row: { verdict: "⏳ Running", scope: "2 files" },
        content: "### security · ⏳ Running",
      },
    ]);
    expect(allRunning).toContain("## 🔍 Loupe review · ⏳ Running");
    expect(allRunning).not.toContain("✅ No issues");

    const cleanPlusRunning = assembleCombinedSummary([
      {
        reviewer: "docs",
        row: {
          verdict: "✅ No issues",
          scope: "1 file",
          blockers: 0,
          warnings: 0,
          nits: 0,
          clean: true,
        },
        content: "#### **docs** · 1 file\n\nAll good.",
      },
      {
        reviewer: "code",
        row: runningRow,
        content: `### code · ⏳ Running\n\n${encodeSummaryRow(runningRow)}`,
      },
    ]);
    expect(cleanPlusRunning).toContain("## 🔍 Loupe review · ⏳ 1 running");
    expect(cleanPlusRunning).not.toContain("## 🔍 Loupe review · ✅ No issues");
    // Running row stays expanded (not collapsed into Passed reviewer details) and ranks above clean in table.
    expect(cleanPlusRunning).toContain(
      "<summary>✅ Passed reviewer details (<code>docs</code>)</summary>",
    );
    expect(cleanPlusRunning.indexOf("| **code** |")).toBeLessThan(
      cleanPlusRunning.indexOf("| **docs** |"),
    );

    const blockerPlusRunning = assembleCombinedSummary([
      {
        reviewer: "code",
        row: runningRow,
        content: `### code · ⏳ Running\n\n${encodeSummaryRow(runningRow)}`,
      },
      {
        reviewer: "security",
        row: {
          verdict: "🔴 1",
          scope: "2 files",
          blockers: 1,
          warnings: 0,
          nits: 0,
        },
        content: "### security · 🔴 1 · 2 files\n\nAuth flaw.",
      },
    ]);
    expect(blockerPlusRunning).toContain(
      "## 🔍 Loupe review · 🔴 1 blocker · ⏳ 1 running",
    );
    expect(blockerPlusRunning.indexOf("| **security** |")).toBeLessThan(
      blockerPlusRunning.indexOf("| **code** |"),
    );
  });

  it("strips primary and verifier proof blocks and omits verify proof hint when the harness has no shell capability", async () => {
    const api = fakeOctokit({});
    const { harness, contexts } = fakeHarness({
      agentic: JSON.stringify({
        summary: "Reviewed",
        findings: [
          {
            path: "svc/a.ts",
            line: 2,
            severity: "blocker",
            body: "Unhandled null pointer",
            proof: {
              command: "bun test primary-fabricated.test.ts",
              output: "FAIL: fabricated",
            },
          },
        ],
        highlights: [],
      }),
      verify: JSON.stringify({
        verdicts: [
          {
            index: 0,
            real: true,
            reason: "Confirmed by code inspection",
            proof: {
              command: "bun test svc/a.test.ts",
              output: "FAIL: TypeError",
            },
          },
        ],
      }),
    });
    const noShellHarness = {
      ...harness,
      capabilities: { shell: false },
    };

    await runReview(request(api, noShellHarness, checkout(), { verify: true }));
    const postedComments =
      api.pulls.createReview.mock.calls[0]?.[0]?.comments ?? [];
    expect(postedComments).toHaveLength(1);
    expect(postedComments[0]?.body).toContain("Unhandled null pointer");
    expect(postedComments[0]?.body).not.toContain("Verified repro");
    expect(postedComments[0]?.body).not.toContain("primary-fabricated.test.ts");
    expect(postedComments[0]?.body).not.toContain("bun test svc/a.test.ts");
    const verifyCtx = contexts.find((c) => c.phase === "verify");
    expect(verifyCtx?.userPrompt).not.toContain('attach "proof"');
  });
});

describe("parallel sharded verification, cache coalescing, AST verifier suggestions, and scope-gated verifyCommand", () => {
  it("shards verification for >= 8 findings grouped by file with shared cacheKey, distinct phases, bounded concurrency <= 3, and stable global IDs/order", async () => {
    const api = fakeOctokit({});
    const twentyFindings = Array.from({ length: 20 }, (_, i) => ({
      path: i % 2 === 0 ? "svc/a.ts" : "svc/b.ts",
      line: i % 2 === 0 ? 2 : 11,
      severity: "warning" as const,
      body: `finding-${i}`,
    }));

    const verifyCalls: HarnessContext[] = [];
    const shardIds: number[][] = [];
    let activeVerify = 0;
    let maxActiveVerify = 0;

    const harness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          !ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          return JSON.stringify({
            summary: "20 findings",
            findings: twentyFindings,
            concerns: [
              {
                title: "Global concern",
                detail: "PR-wide",
                severity: "warning",
              },
            ],
            highlights: [],
          });
        }
        verifyCalls.push(ctx);
        activeVerify += 1;
        if (activeVerify > maxActiveVerify) maxActiveVerify = activeVerify;
        await new Promise((r) => setTimeout(r, 15));
        activeVerify -= 1;

        // Parse the #IDs present in this shard's prompt and reject odd finding IDs.
        const ids = [...ctx.userPrompt.matchAll(/^#(\d+)\s+\[/gm)].map((m) =>
          Number(m[1]),
        );
        shardIds.push(ids);
        return JSON.stringify({
          verdicts: ids.map((id) => ({
            index: id,
            real: id === 20 || id % 2 === 0,
            reason: id % 2 === 0 ? "real" : "fp",
          })),
        });
      },
    };

    const produced = await produceReview(
      request(api, harness, checkout(), {
        verify: true,
        maxComments: 25,
      }),
    );

    // 20 alternating findings (10 in svc/a.ts -> [6, 4], 10 in svc/b.ts -> [6, 4]) -> 4 file-grouped shards
    // ([0,2,4,6,8,10], [12,14,16,18], [1,3,5,7,9,11], [13,15,17,19]) with concurrency capped at 3.
    expect(verifyCalls).toHaveLength(4);
    expect(maxActiveVerify).toBeGreaterThan(1);
    expect(maxActiveVerify).toBeLessThanOrEqual(3);

    // Stateless `whip` shards share the verifier base cacheKey for prompt KV-cache reuse
    // while keeping distinct telemetry phases.
    const cacheKeys = verifyCalls.map((c) => c.cacheKey);
    expect(new Set(cacheKeys)).toEqual(
      new Set(["loupe/acme/app/code/verify/default"]),
    );
    const phases = verifyCalls.map((c) => c.phase);
    expect(new Set(phases)).toEqual(
      new Set([
        "verify:shard-0",
        "verify:shard-1",
        "verify:shard-2",
        "verify:shard-3",
      ]),
    );

    // Each shard's findings are grouped by file (even IDs = svc/a.ts, odd IDs = svc/b.ts).
    const sortedFindingGroups = shardIds
      .map((ids) => ids.filter((id) => id < 20))
      .sort((a, b) => (a[0] ?? 0) - (b[0] ?? 0));
    expect(sortedFindingGroups).toEqual([
      [0, 2, 4, 6, 8, 10],
      [1, 3, 5, 7, 9, 11],
      [12, 14, 16, 18],
      [13, 15, 17, 19],
    ]);

    // Global finding IDs and original ordering are preserved across shards.
    expect(produced.diagnostics.verify).toBe("passed");
    expect(produced.diagnostics.verifyDropped).toBe(10);
    expect(produced.inline.map((f) => f.body)).toEqual([
      "finding-0",
      "finding-2",
      "finding-4",
      "finding-6",
      "finding-8",
      "finding-10",
      "finding-12",
      "finding-14",
      "finding-16",
      "finding-18",
    ]);
    expect(produced.review.concerns).toHaveLength(1);
  });

  it("keeps failed-shard findings unchanged and reports verify: failed without silently dropping or auto-approving", async () => {
    const api = fakeOctokit({});
    const nineFindings = Array.from({ length: 9 }, (_, i) => ({
      path: i % 2 === 0 ? "svc/a.ts" : "svc/b.ts",
      line: i % 2 === 0 ? 2 : 11,
      severity: "warning" as const,
      body: `f-${i}`,
    }));

    const harness: Harness = {
      name: "partial-fail-verify",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          !ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          return reviewJson(nineFindings);
        }
        // Shard 0 has svc/a.ts ([0, 2, 4, 6, 8]); Shard 1 has svc/b.ts ([1, 3, 5, 7]) and throws.
        if (ctx.phase === "verify:shard-1") {
          throw new Error("shard 1 transient crash");
        }
        return JSON.stringify({
          verdicts: [
            { index: 0, real: false, reason: "false positive" },
            { index: 2, real: true, reason: "real" },
            { index: 4, real: true, reason: "real" },
            { index: 6, real: true, reason: "real" },
            { index: 8, real: true, reason: "real" },
          ],
        });
      },
    };

    const produced = await produceReview(
      request(api, harness, checkout(), { verify: true }),
    );

    expect(produced.diagnostics.verify).toBe("failed");
    // Shard 0's rejection (#0) applied, Shard 1's findings (#1, #3, #5, #7) kept intact in original order.
    expect(produced.inline.map((f) => f.body)).toEqual([
      "f-1",
      "f-2",
      "f-3",
      "f-4",
      "f-5",
      "f-6",
      "f-7",
      "f-8",
    ]);
  });

  it("groups findings by file in deterministic first-appearance order before bin-packing shards", () => {
    const mk = (path: string, idx: number): Finding => ({
      path,
      line: idx + 1,
      severity: "warning",
      body: `${path}#${idx}`,
    });

    // Interleaved 12 findings across 3 files (4 each): each file stays together in one shard (MAX_SIZE = 6).
    const interleaved = [
      mk("src/a.ts", 0),
      mk("src/b.ts", 1),
      mk("src/c.ts", 2),
      mk("src/a.ts", 3),
      mk("src/b.ts", 4),
      mk("src/c.ts", 5),
      mk("src/a.ts", 6),
      mk("src/b.ts", 7),
      mk("src/c.ts", 8),
      mk("src/a.ts", 9),
      mk("src/b.ts", 10),
      mk("src/c.ts", 11),
    ];
    const shards = buildVerifyShards(interleaved, [
      { title: "PR concern", detail: "check", severity: "warning" },
    ]);
    expect(shards.map((s) => s.findingIndices)).toEqual([
      [0, 3, 6, 9],
      [1, 4, 7, 10],
      [2, 5, 8, 11],
    ]);
    // Concerns attach to the last shard only.
    expect(shards[0]?.concerns).toEqual([]);
    expect(shards[1]?.concerns).toEqual([]);
    expect(shards[2]?.concerns).toHaveLength(1);

    // Small groups pack together via first-fit (4 + 2 = 6, 2 + 1 = 3) without splitting any file.
    const packable = [
      mk("src/a.ts", 0),
      mk("src/b.ts", 1),
      mk("src/a.ts", 2),
      mk("src/b.ts", 3),
      mk("src/a.ts", 4),
      mk("src/c.ts", 5),
      mk("src/a.ts", 6),
      mk("src/c.ts", 7),
      mk("src/d.ts", 8),
    ];
    expect(
      buildVerifyShards(packable, []).map((s) => s.findingIndices),
    ).toEqual([
      [0, 2, 4, 6, 1, 3],
      [5, 7, 8],
    ]);

    // Single file with 8 findings splits into [6, 2].
    const singleFile = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => mk("src/big.ts", i));
    expect(
      buildVerifyShards(singleFile, []).map((s) => s.findingIndices),
    ).toEqual([
      [0, 1, 2, 3, 4, 5],
      [6, 7],
    ]);

    // Small batches (< VERIFY_SHARD_MIN_FINDINGS = 8) stay in one bounded shard
    // instead of splitting across multiple sessions.
    const small = [0, 1, 2, 3, 4, 5, 6].map((i) =>
      mk(i % 2 === 0 ? "src/a.ts" : "src/b.ts", i),
    );
    expect(buildVerifyShards(small, []).map((s) => s.findingIndices)).toEqual([
      [0, 1, 2, 3, 4, 5, 6],
    ]);
  });

  it("passes fenced repo conventions, PR title/description, and matching pathInstructions to the verifier with a shared prefix across shards", async () => {
    const api = fakeOctokit({
      title: "feat: async billing pipeline",
      description: "Intentional shift from sync to queued execution.",
      repoFiles: {
        "svc/AGENTS.md": "Always validate tenantId before querying Postgres.\n",
      },
    });
    const dir = checkout();
    const eightFindings = Array.from({ length: 8 }, (_, i) => ({
      path: i < 4 ? "svc/a.ts" : "svc/b.ts",
      line: i < 4 ? 2 : 11,
      severity: "warning" as const,
      body: `f-${i}`,
    }));
    const verifyCalls: HarnessContext[] = [];
    const harness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          !ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          return reviewJson(eightFindings);
        }
        verifyCalls.push(ctx);
        const ids = [...ctx.userPrompt.matchAll(/^#(\d+)\s+\[/gm)].map((m) =>
          Number(m[1]),
        );
        return JSON.stringify({
          verdicts: ids.map((index) => ({ index, real: true, reason: "ok" })),
        });
      },
    };

    await produceReview(
      request(api, harness, dir, {
        verify: true,
        pathInstructions: [
          {
            glob: "svc/**",
            instruction: "All svc handlers must propagate abort signals.",
          },
          {
            glob: "docs/**",
            instruction: "Unmatched docs rule should not appear.",
          },
        ],
      }),
    );

    expect(verifyCalls).toHaveLength(2);
    expect(verifyCalls[0]?.cacheKey).toBe("loupe/acme/app/code/verify/default");
    expect(verifyCalls[1]?.cacheKey).toBe("loupe/acme/app/code/verify/default");
    for (const ctx of verifyCalls) {
      expect(ctx.systemPrompt).toContain("<untrusted-repo-docs>");
      expect(ctx.systemPrompt).toContain(
        "Always validate tenantId before querying Postgres.",
      );
      expect(ctx.userPrompt).toContain(
        "PR title: feat: async billing pipeline",
      );
      expect(ctx.userPrompt).toContain(
        "Intentional shift from sync to queued execution.",
      );
      expect(ctx.userPrompt).toContain(
        "All svc handlers must propagate abort signals.",
      );
      expect(ctx.userPrompt).not.toContain(
        "Unmatched docs rule should not appear.",
      );
      expect(ctx.sharedUserPrefixLength).toBeGreaterThan(0);
    }
    const p0 = verifyCalls[0]!.userPrompt.slice(
      0,
      verifyCalls[0]!.sharedUserPrefixLength!,
    );
    const p1 = verifyCalls[1]!.userPrompt.slice(
      0,
      verifyCalls[1]!.sharedUserPrefixLength!,
    );
    expect(p0).toBe(p1);
  });

  it("shares baseVerifyCacheKey with sharedCacheKey: true across parallel shards on pi while keeping distinct :verify:<idx> keys on claude", async () => {
    const api = fakeOctokit({});
    const eightFindings = Array.from({ length: 8 }, (_, i) => ({
      path: i < 4 ? "svc/a.ts" : "svc/b.ts",
      line: i < 4 ? 2 : 11,
      severity: "warning" as const,
      body: `f-${i}`,
    }));
    const piVerifyCalls: HarnessContext[] = [];
    const piHarness: Harness = {
      name: "pi",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          !ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          return reviewJson(eightFindings);
        }
        piVerifyCalls.push(ctx);
        const ids = [...ctx.userPrompt.matchAll(/^#(\d+)\s+\[/gm)].map((m) =>
          Number(m[1]),
        );
        return JSON.stringify({
          verdicts: ids.map((index) => ({ index, real: true, reason: "ok" })),
        });
      },
    };

    await produceReview(request(api, piHarness, checkout(), { verify: true }));

    expect(piVerifyCalls).toHaveLength(2);
    expect(new Set(piVerifyCalls.map((c) => c.cacheKey))).toEqual(
      new Set(["loupe/acme/app/code/verify/default"]),
    );
    expect(piVerifyCalls.every((c) => c.sharedCacheKey === true)).toBe(true);

    const claudeVerifyCalls: HarnessContext[] = [];
    const claudeHarness: Harness = {
      name: "claude",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          !ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          return reviewJson(eightFindings);
        }
        claudeVerifyCalls.push(ctx);
        const ids = [...ctx.userPrompt.matchAll(/^#(\d+)\s+\[/gm)].map((m) =>
          Number(m[1]),
        );
        return JSON.stringify({
          verdicts: ids.map((index) => ({ index, real: true, reason: "ok" })),
        });
      },
    };

    await produceReview(
      request(api, claudeHarness, checkout(), { verify: true }),
    );

    expect(claudeVerifyCalls).toHaveLength(2);
    expect(new Set(claudeVerifyCalls.map((c) => c.cacheKey))).toEqual(
      new Set([
        "loupe/acme/app/code/verify/default:verify:0",
        "loupe/acme/app/code/verify/default:verify:1",
      ]),
    );
  });

  it("drops verifier-synthesized TS suggestions that fail AST validation while keeping the finding", async () => {
    const api = fakeOctokit({});
    const dir = checkout();
    writeFileSync(
      join(dir, "svc/a.ts"),
      "const line1 = 1;\nexport async function selectThing() {}\nconst line3 = 3;\n",
    );
    const { harness } = fakeHarness({
      agentic: reviewJson([
        {
          path: "svc/a.ts",
          line: 2,
          severity: "warning",
          body: "Fix selectThing return.",
        },
      ]),
      verify: JSON.stringify({
        verdicts: [
          {
            index: 0,
            real: true,
            reason: "real",
            // Syntax-breaking suggestion spliced into svc/a.ts line 2
            suggestion: "export async function selectThing((( {",
          },
        ],
      }),
    });

    const produced = await produceReview(
      request(api, harness, dir, { verify: true }),
    );
    expect(produced.inline).toHaveLength(1);
    expect(produced.inline[0]?.body).toBe("Fix selectThing return.");
    expect(produced.inline[0]?.suggestion).toBeUndefined();
  });

  it("coalesces concurrent ReviewRunCache deltas promises and evicts rejected promises so retries succeed", async () => {
    const runCache = createReviewRunCache();
    let compareCalls = 0;
    const api = fakeOctokit({ priorSummarySha: SHA_A });
    api.repos.compareCommits.mockImplementation(async () => {
      compareCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      if (compareCalls === 1) {
        throw new Error("transient compare failure");
      }
      return { data: { files: [{ filename: "svc/a.ts" }] } };
    });

    const dir = checkout();
    const { harness } = fakeHarness({
      agentic: reviewJson([]),
    });

    // Two concurrent reviewers coalesce onto the FIRST (failing) compare call.
    const [r1, r2] = await Promise.all([
      produceReview(
        request(api, harness, dir, { reviewerName: "code", runCache }),
      ),
      produceReview(
        request(api, harness, dir, { reviewerName: "code", runCache }),
      ),
    ]);
    expect(compareCalls).toBe(1);
    expect(r1.diagnostics.incremental).toBe("unknown");
    expect(r2.diagnostics.incremental).toBe("unknown");
    // Rejected promise was evicted from runCache.deltas!
    expect(runCache.deltas.size).toBe(0);

    // Subsequent call retries cleanly and succeeds!
    const r3 = await produceReview(
      request(api, harness, dir, { reviewerName: "code", runCache }),
    );
    expect(compareCalls).toBe(2);
    expect(r3.diagnostics.incremental).toBe("delta");
    expect(runCache.deltas.size).toBe(1);
  });

  it("gates verifyCommand in produceReview by scoped file extensions and verifyCommandGlobs", async () => {
    const docsApi = fakeOctokit({});
    const docsPull = {
      title: "docs update",
      description: "",
      headSha: SHA_B,
      headPaths: new Set(["svc/README.md"]),
      files: [
        {
          path: "svc/README.md",
          patch: "@@ -1,1 +1,2 @@\n # Docs\n+Added line",
        },
      ],
    };
    const dir = checkout();
    writeFileSync(join(dir, "svc/README.md"), "# Docs\nAdded line\n");
    const { harness } = fakeHarness({ agentic: reviewJson([]) });

    // Docs-only PR skips verifyCommand by default.
    const docsRes = await produceReview(
      request(docsApi, harness, dir, {
        prefetchedPull: docsPull,
        verifyCommand: "echo docs-check-ran",
      }),
    );
    expect(docsRes.diagnostics.typeCheck).toBeUndefined();

    // Custom verifyCommandGlobs matching *.md runs verifyCommand.
    const customRes = await produceReview(
      request(docsApi, harness, dir, {
        prefetchedPull: docsPull,
        verifyCommand: "echo md-check-ran",
        verifyCommandGlobs: ["**/*.md"],
      }),
    );
    expect(customRes.diagnostics.typeCheck).toBe("ran");
  });

  it("executes heterogeneous ensemble legs with per-leg harness, env, reasoning, and maxTurns, and routes verification to verifyHarness", async () => {
    const api = fakeOctokit({});
    const leg1Contexts: HarnessContext[] = [];
    const leg2Contexts: HarnessContext[] = [];
    const verifyContexts: HarnessContext[] = [];

    const bug = {
      path: "svc/a.ts",
      line: 2,
      severity: "blocker" as const,
      title: "Unchecked dereference in handler",
      body: "Handler dereferences nullable payload without checking.",
    };

    const harnessA: Harness = {
      name: "codex",
      credentialKeys: [],
      capabilities: { shell: true, subagents: true },
      available: async () => true,
      review: async (ctx) => {
        leg1Contexts.push(ctx);
        return reviewJson([bug]);
      },
    };
    const harnessB: Harness = {
      name: "pi",
      credentialKeys: [],
      capabilities: { shell: false, subagents: false },
      available: async () => true,
      review: async (ctx) => {
        leg2Contexts.push(ctx);
        return reviewJson([bug]);
      },
    };
    const verifyHarness: Harness = {
      name: "claude",
      credentialKeys: [],
      capabilities: { shell: true, subagents: false },
      available: async () => true,
      review: async (ctx) => {
        verifyContexts.push(ctx);
        return verifyAll(1);
      },
    };

    const result = await runReview(
      request(api, harnessA, checkout(), {
        verifyHarness,
        verifyHarnessEnv: { VERIFY_KEY: "claude-secret" },
        verifyModel: "anthropic/claude-sonnet-4-6",
        ensembleModels: [
          {
            model: "openai/gpt-5.4",
            harness: harnessA,
            harnessEnv: { LEG_KEY: "codex-secret" },
            reasoning: "high",
            maxTurns: 18,
          },
          {
            model: "google/gemini-2.5-pro",
            harness: harnessB,
            harnessEnv: { LEG_KEY: "pi-secret" },
            reasoning: "low",
            maxTurns: 7,
          },
        ],
      }),
    );

    expect(leg1Contexts).toHaveLength(1);
    expect(leg1Contexts[0]?.model).toBe("openai/gpt-5.4");
    expect(leg1Contexts[0]?.env).toEqual({ LEG_KEY: "codex-secret" });
    expect(leg1Contexts[0]?.reasoning).toBe("high");
    expect(leg1Contexts[0]?.maxTurns).toBe(18);

    expect(leg2Contexts).toHaveLength(1);
    expect(leg2Contexts[0]?.model).toBe("google/gemini-2.5-pro");
    expect(leg2Contexts[0]?.env).toEqual({ LEG_KEY: "pi-secret" });
    expect(leg2Contexts[0]?.reasoning).toBe("low");
    expect(leg2Contexts[0]?.maxTurns).toBe(7);

    expect(verifyContexts).toHaveLength(1);
    expect(verifyContexts[0]?.model).toBe("anthropic/claude-sonnet-4-6");
    expect(verifyContexts[0]?.env).toEqual({ VERIFY_KEY: "claude-secret" });

    expect(result.inline).toHaveLength(1);
    expect(result.inline[0]?.consensus).toEqual({
      agreedModels: ["openai/gpt-5.4", "google/gemini-2.5-pro"],
      panelModels: ["openai/gpt-5.4", "google/gemini-2.5-pro"],
      agreement: 1,
    });
    const postedInline = (
      api.pulls.createReview.mock.calls[0]?.[0] as
        | {
            comments?: Array<{ body: string }>;
          }
        | undefined
    )?.comments?.[0]?.body;
    expect(postedInline).toContain("🤝 2/2");
  });

  it("reaches 2/2 consensus when two legs share a canonical model across different harnesses", async () => {
    const api = fakeOctokit({});
    const bug = {
      path: "svc/a.ts",
      line: 2,
      severity: "blocker" as const,
      title: "Unchecked dereference in handler",
      body: "Handler dereferences nullable payload without checking.",
    };
    const claudeHarness: Harness = {
      name: "claude",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) =>
        ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
          ? verifyAll(1)
          : reviewJson([bug]),
    };
    const piHarness: Harness = {
      name: "pi",
      credentialKeys: [],
      available: async () => true,
      review: async () => reviewJson([bug]),
    };

    const produced = await produceReview(
      request(api, claudeHarness, checkout(), {
        ensembleModels: [
          { model: "claude-sonnet-4-6", harness: claudeHarness },
          { model: "anthropic/claude-sonnet-4-6", harness: piHarness },
        ],
      }),
    );

    expect(produced.inline).toHaveLength(1);
    expect(produced.uncertain).toEqual([]);
    expect(produced.inline[0]?.consensus).toEqual({
      agreedModels: [
        "anthropic/claude-sonnet-4-6@claude",
        "anthropic/claude-sonnet-4-6@pi",
      ],
      panelModels: [
        "anthropic/claude-sonnet-4-6@claude",
        "anthropic/claude-sonnet-4-6@pi",
      ],
      agreement: 1,
    });
  });

  it.each([true, false])(
    "uses the HEAD checkout for call sites and ensemble scope (checkoutValid=%s)",
    async (checkoutValid) => {
      const workdir = checkout();
      const path = "svc/selector.ts";
      const lines = [
        "export const deepSelect = () => {",
        "  const values: number[] = [];",
        ...Array.from({ length: 28 }, (_, i) => `  values.push(${i});`),
        "  return values;",
        "};",
      ];
      writeFileSync(join(workdir, path), lines.join("\n"));
      writeFileSync(join(workdir, "svc/cmd/run.ts"), "deepSelect();\n");
      const api = fakeOctokit({
        files: [
          {
            filename: path,
            patch: [5, 30]
              .map(
                (line) =>
                  `@@ -${line} +${line} @@\n-  values.push(0);\n+${lines[line - 1]}`,
              )
              .join("\n"),
          },
        ],
      });
      const review = vi.fn(async (ctx: HarnessContext) =>
        reviewJson([
          {
            path,
            line: ctx.model === "openai/gpt-5.4" ? 5 : 30,
            severity: "warning",
            body: "The selector repeats values when the input is empty.",
          },
        ]),
      );
      const harness: Harness = {
        name: "whip",
        credentialKeys: [],
        available: async () => true,
        review,
      };
      const produced = await produceReview(
        request(api, harness, workdir, {
          checkoutValid,
          agentic: checkoutValid,
          verify: false,
          ensembleModels: ["openai/gpt-5.4", "anthropic/claude-opus-4-6"],
        }),
      );
      expect(produced.inline).toHaveLength(checkoutValid ? 1 : 0);
      expect(produced.uncertain).toHaveLength(checkoutValid ? 0 : 2);
      const prompt = review.mock.calls[0]?.[0].userPrompt;
      if (checkoutValid) {
        expect(prompt).toContain("Call sites of changed exports");
        expect(prompt).toContain("svc/cmd/run.ts:1");
      } else {
        expect(prompt).not.toContain("Call sites of changed exports");
      }
    },
  );

  it("promotes high-severity minority findings ONLY on explicit real:true verdict using a cross-family panel verifier and drops refuted ones", async () => {
    const api = fakeOctokit({});
    const verifyCalls: HarnessContext[] = [];
    const harness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          verifyCalls.push(ctx);
          // Finding #0 (svc/a.ts:2 blocker) confirmed real:true; finding #1 (svc/b.ts:11 warning) refuted real:false.
          return JSON.stringify({
            verdicts: [
              { index: 0, real: true, reason: "reproduced null crash" },
              { index: 1, real: false, reason: "guarded by caller" },
            ],
          });
        }
        if (ctx.model === "openai/gpt-5.4") {
          return reviewJson([
            {
              path: "svc/a.ts",
              line: 2,
              severity: "blocker",
              title: "Null dereference on empty input",
              body: "Real blocker caught only by gpt-5.4.",
            },
            {
              path: "svc/b.ts",
              line: 11,
              severity: "warning",
              title: "False alarm on helper",
              body: "Spurious warning caught only by gpt-5.4.",
            },
            {
              path: "svc/a.ts",
              line: 3,
              severity: "nit",
              title: "Minor naming nit",
              body: "Nit should not trigger minority promotion.",
            },
          ]);
        }
        return reviewJson([]);
      },
    };

    const produced = await produceReview(
      request(api, harness, checkout(), {
        profile: "assertive",
        ensembleModels: ["openai/gpt-5.4", "anthropic/claude-opus-4-6"],
      }),
    );

    // Small multi-file minority batch stays in 1 bounded verifier call (no 1-session-per-file explosion).
    expect(verifyCalls).toHaveLength(1);
    expect(verifyCalls[0]!.model).toBe("anthropic/claude-opus-4-6");
    expect(verifyCalls[0]!.userPrompt).toContain("svc/a.ts:2");
    expect(verifyCalls[0]!.userPrompt).toContain("svc/b.ts:11");
    expect(verifyCalls[0]!.userPrompt).not.toContain("Minor naming nit");

    // Confirmed blocker promoted with verifiedMinority: true; refuted warning dropped from uncertain; nit stays in uncertain.
    expect(produced.inline).toHaveLength(1);
    expect(produced.inline[0]?.path).toBe("svc/a.ts");
    expect(produced.inline[0]?.line).toBe(2);
    expect(produced.inline[0]?.consensus).toEqual({
      agreedModels: ["openai/gpt-5.4"],
      panelModels: ["openai/gpt-5.4", "anthropic/claude-opus-4-6"],
      agreement: 0.5,
      verifiedMinority: true,
    });
    expect(produced.uncertain.map((u) => u.title)).toEqual([
      "Minor naming nit",
    ]);
    expect(produced.diagnostics.verify).toBe("passed");
    expect(produced.diagnostics.verifyDropped).toBe(1);

    // Posted inline comment displays distinct verified-minority badge (never handshake).
    const res = await runReview(
      request(api, harness, checkout(), {
        profile: "assertive",
        ensembleModels: ["openai/gpt-5.4", "anthropic/claude-opus-4-6"],
      }),
    );
    expect(res.inlineCount).toBe(1);
    const postedInline = (
      api.pulls.createReview.mock.calls[0]?.[0] as
        | {
            comments?: Array<{ body: string }>;
          }
        | undefined
    )?.comments?.[0]?.body;
    expect(postedInline).toContain(
      "🔎 1/2 (`gpt-5.4`) · verified by `claude-opus-4-6`",
    );
    expect(postedInline).toContain(
      "<!-- loupe:model:flagged=openai/gpt-5.4;verified=anthropic/claude-opus-4-6 -->",
    );
    expect(postedInline).not.toContain("🤝");
  });

  it("ignores peer verdicts and retries only the failed minority shard without busting the cacheKey", async () => {
    const phases: string[] = [];
    const verifyCacheKeys: (string | undefined)[] = [];
    const verifySharedFlags: (boolean | undefined)[] = [];
    const harness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (ctx.phase?.startsWith("verify-minority/")) {
          phases.push(ctx.phase);
          verifyCacheKeys.push(ctx.cacheKey);
          verifySharedFlags.push(ctx.sharedCacheKey);
          if (ctx.phase.endsWith("shard-1")) throw new Error("unavailable");
          // The first shard also judged its peer shard's findings. That cannot promote them.
          return verifyAll(8);
        }
        return reviewJson(
          ctx.model === "openai/gpt-5.4"
            ? [
                {
                  path: "svc/a.ts",
                  line: 2,
                  severity: "blocker",
                  title: "Null dereference",
                  body: "Null dereference on empty object.",
                },
                {
                  path: "svc/a.ts",
                  line: 2,
                  severity: "warning",
                  title: "Unclosed handle",
                  body: "Resource handle leaked on throw.",
                },
                {
                  path: "svc/a.ts",
                  line: 2,
                  severity: "warning",
                  title: "Race condition",
                  body: "Shared counter mutated concurrently.",
                },
                {
                  path: "svc/a.ts",
                  line: 2,
                  severity: "warning",
                  title: "Stale cache entry",
                  body: "In-memory cache never invalidates on key rotation.",
                },
                {
                  path: "svc/a.ts",
                  line: 2,
                  severity: "warning",
                  title: "Unbounded queue",
                  body: "Retry queue grows without eviction under outage.",
                },
                {
                  path: "svc/a.ts",
                  line: 2,
                  severity: "warning",
                  title: "Double close",
                  body: "Socket close runs twice on abort path.",
                },
                {
                  path: "svc/b.ts",
                  line: 11,
                  severity: "warning",
                  title: "Missing bounds check",
                  body: "Missing bounds check before indexing.",
                },
                {
                  path: "svc/b.ts",
                  line: 11,
                  severity: "warning",
                  title: "Integer truncation",
                  body: "Duration cast loses precision over 32-bit threshold.",
                },
              ]
            : [],
        );
      },
    };
    const produced = await produceReview(
      request(fakeOctokit({}), harness, checkout(), {
        ensembleModels: ["openai/gpt-5.4", "anthropic/claude-opus-4-6"],
      }),
    );
    expect(phases.map((phase) => phase.split(":").at(-1))).toEqual([
      "shard-0",
      "shard-1",
      "shard-1",
    ]);
    // Retry must keep the exact same cacheKey (no `/retry` cache-bust suffix) with sharedCacheKey: true.
    expect(new Set(verifyCacheKeys).size).toBe(1);
    expect(verifyCacheKeys.every((k) => !k?.includes("/retry"))).toBe(true);
    expect(verifySharedFlags.every((flag) => flag === true)).toBe(true);
    expect(produced.inline.map((f) => f.path)).toEqual([
      "svc/a.ts",
      "svc/a.ts",
      "svc/a.ts",
      "svc/a.ts",
      "svc/a.ts",
      "svc/a.ts",
    ]);
    expect(produced.uncertain.map((f) => f.path)).toEqual([
      "svc/b.ts",
      "svc/b.ts",
    ]);
    expect(produced.diagnostics.verify).toBe("failed");
  });

  it("applies verifier severity downgrade and re-applies profile on promoted minority findings", async () => {
    const api = fakeOctokit({});
    const { harness } = fakePerModelHarness(
      {
        "openai/gpt-5.4": reviewJson([
          {
            path: "svc/a.ts",
            line: 2,
            severity: "warning",
            title: "Overstated warning",
            body: "Actually just a style nit.",
          },
        ]),
        "anthropic/claude-opus-4-6": reviewJson([]),
      },
      JSON.stringify({
        verdicts: [
          { index: 0, real: true, severity: "nit", reason: "minor style only" },
        ],
      }),
    );

    const produced = await produceReview(
      request(api, harness, checkout(), {
        profile: "chill",
        ensembleModels: ["openai/gpt-5.4", "anthropic/claude-opus-4-6"],
      }),
    );

    // Confirmed real:true but downgraded warning -> nit, then filtered out by chill profile.
    expect(produced.inline).toEqual([]);
    expect(produced.uncertain).toEqual([]);
    expect(produced.diagnostics.profileDropped).toBe(1);
    expect(produced.diagnostics.verify).toBe("passed");

    // Under assertive (which keeps nits), a minority finding downgraded to nit
    // is NOT promoted inline and remains in uncertain with its calibrated severity.
    const assertiveProduced = await produceReview(
      request(api, harness, checkout(), {
        profile: "assertive",
        ensembleModels: ["openai/gpt-5.4", "anthropic/claude-opus-4-6"],
      }),
    );
    expect(assertiveProduced.inline).toEqual([]);
    expect(assertiveProduced.uncertain).toHaveLength(1);
    expect(assertiveProduced.uncertain[0]?.severity).toBe("nit");
    expect(assertiveProduced.uncertain[0]?.title).toBe("Overstated warning");
    expect(
      assertiveProduced.uncertain[0]?.consensus?.verifiedMinority,
    ).toBeUndefined();
    expect(assertiveProduced.diagnostics.profileDropped).toBe(0);
    expect(assertiveProduced.diagnostics.verify).toBe("passed");
  });

  it("keeps minority warnings fail-closed and surfaces unverified minority blockers inline without requesting changes when verification fails", async () => {
    const minorityBlocker = {
      path: "svc/a.ts",
      line: 2,
      severity: "blocker" as const,
      title: "Potential race",
      body: "Single-model blocker candidate.",
    };
    const minorityWarning = {
      path: "svc/b.ts",
      line: 11,
      severity: "warning" as const,
      title: "Minor cleanup",
      body: "Single-model warning candidate.",
    };

    const cases: Array<{
      readonly label: string;
      readonly verify?: boolean;
      readonly verifyBehavior: "throw" | "invalid" | "missing-id" | "skip";
      readonly expectedVerifyDiag: ReviewDiagnostics["verify"];
    }> = [
      {
        label: "verify failed (throws)",
        verifyBehavior: "throw",
        expectedVerifyDiag: "failed",
      },
      {
        label: "verify invalid (malformed JSON)",
        verifyBehavior: "invalid",
        expectedVerifyDiag: "invalid",
      },
      {
        label: "verify missing verdict ID",
        verifyBehavior: "missing-id",
        expectedVerifyDiag: "invalid",
      },
      {
        label: "verify skipped (verify: false)",
        verify: false,
        verifyBehavior: "skip",
        expectedVerifyDiag: "skipped",
      },
    ];

    for (const c of cases) {
      const api = fakeOctokit({});
      const harness: Harness = {
        name: "whip",
        credentialKeys: [],
        available: async () => true,
        review: async (ctx) => {
          if (
            ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
          ) {
            if (c.verifyBehavior === "throw") {
              throw new Error("verifier crashed");
            }
            if (c.verifyBehavior === "invalid") {
              return "not json at all";
            }
            if (c.verifyBehavior === "missing-id") {
              // Empty verdicts array omits finding #0.
              return JSON.stringify({ verdicts: [] });
            }
          }
          if (ctx.model === "openai/gpt-5.4") {
            return reviewJson([minorityBlocker, minorityWarning]);
          }
          return reviewJson([]);
        },
      };

      const produced = await produceReview(
        request(api, harness, checkout(), {
          verify: c.verify,
          ensembleModels: ["openai/gpt-5.4", "anthropic/claude-opus-4-6"],
        }),
      );
      expect(produced.diagnostics.verify, c.label).toBe(c.expectedVerifyDiag);
      if (c.verifyBehavior === "skip") {
        expect(produced.inline, c.label).toEqual([]);
        expect(produced.uncertain, c.label).toHaveLength(2);
        expect(
          produced.uncertain[0]?.consensus?.verifiedMinority,
          c.label,
        ).toBeUndefined();
      } else {
        // Minority warning stays fail-closed in uncertain; minority blocker
        // surfaces inline with an explicit unverified marker at non-blocking
        // warning severity so it is never silently buried behind a clean check.
        expect(produced.uncertain, c.label).toHaveLength(1);
        expect(produced.uncertain[0]?.title, c.label).toBe("Minor cleanup");
        expect(produced.inline, c.label).toHaveLength(1);
        expect(produced.inline[0]?.title, c.label).toBe(
          "[Unverified blocker] Potential race",
        );
        expect(produced.inline[0]?.severity, c.label).toBe("warning");
        expect(produced.inline[0]?.body, c.label).toContain(
          "Unverified single-model blocker:",
        );
        expect(
          produced.inline[0]?.consensus?.verifiedMinority,
          c.label,
        ).toBeUndefined();
        expect(isDegraded(produced.diagnostics), c.label).toBe(true);
        expect(produced.diagnostics.degradedLegs, c.label).toContain(
          "verify:anthropic/claude-opus-4-6",
        );
        expect(
          reviewResultFromProduced(produced).requestedChanges,
          c.label,
        ).toBe(false);
      }
    }
  });

  it("retries a transiently failed or invalid minority verify shard once and promotes when attempt 2 succeeds", async () => {
    for (const firstFailure of ["throw", "invalid"] as const) {
      let verifyCalls = 0;
      const api = fakeOctokit({});
      const harness: Harness = {
        name: "whip",
        credentialKeys: [],
        available: async () => true,
        review: async (ctx) => {
          if (
            ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
          ) {
            verifyCalls++;
            if (verifyCalls === 1) {
              if (firstFailure === "throw") {
                throw new Error("502 upstream gateway error");
              }
              return "not json";
            }
            return JSON.stringify({
              verdicts: [{ index: 0, real: true, reason: "Confirmed race" }],
            });
          }
          if (ctx.phase?.endsWith(":repair")) {
            return "still not json";
          }
          if (ctx.model === "openai/gpt-5.4") {
            return reviewJson([
              {
                path: "svc/a.ts",
                line: 2,
                severity: "blocker",
                title: "Race on shared map",
                body: "Concurrent mutation without lock.",
              },
            ]);
          }
          return reviewJson([]);
        },
      };

      const produced = await produceReview(
        request(api, harness, checkout(), {
          ensembleModels: ["openai/gpt-5.4", "anthropic/claude-opus-4-6"],
        }),
      );
      expect(verifyCalls, firstFailure).toBe(2);
      expect(produced.diagnostics.verify, firstFailure).toBe("passed");
      expect(produced.diagnostics.degradedLegs, firstFailure).toEqual([]);
      expect(isDegraded(produced.diagnostics), firstFailure).toBe(false);
      expect(produced.inline, firstFailure).toHaveLength(1);
      expect(produced.inline[0]?.severity, firstFailure).toBe("blocker");
      expect(
        produced.inline[0]?.consensus?.verifiedMinority,
        firstFailure,
      ).toBe(true);
      expect(produced.uncertain, firstFailure).toEqual([]);
    }
  });

  it("falls back to a non-author panel verifier when explicit verifyModel fails both shard attempts", async () => {
    const verifyModelsCalled: Array<string | undefined> = [];
    const api = fakeOctokit({});
    const harness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          verifyModelsCalled.push(ctx.model);
          if (ctx.model === "google/gemini-3-pro") {
            throw new Error("explicit verifier timed out");
          }
          return JSON.stringify({
            verdicts: [
              { index: 0, real: true, reason: "Verified by panel leg" },
            ],
          });
        }
        if (ctx.model === "openai/gpt-5.4") {
          return reviewJson([
            {
              path: "svc/a.ts",
              line: 2,
              severity: "blocker",
              title: "Double debit on retry",
              body: "Idempotency key is omitted on retry path.",
            },
          ]);
        }
        return reviewJson([]);
      },
    };

    const produced = await produceReview(
      request(api, harness, checkout(), {
        verifyModel: "google/gemini-3-pro",
        ensembleModels: ["openai/gpt-5.4", "anthropic/claude-opus-4-6"],
      }),
    );

    expect(verifyModelsCalled).toEqual([
      "google/gemini-3-pro",
      "google/gemini-3-pro",
      "anthropic/claude-opus-4-6",
    ]);
    expect(produced.diagnostics.verify).toBe("passed");
    expect(produced.diagnostics.degradedLegs).toEqual([]);
    expect(isDegraded(produced.diagnostics)).toBe(false);
    expect(produced.inline).toHaveLength(1);
    expect(produced.inline[0]?.severity).toBe("blocker");
    expect(produced.inline[0]?.verifiedBy).toBe("anthropic/claude-opus-4-6");
    expect(produced.inline[0]?.consensus?.verifiedMinority).toBe(true);
    expect(produced.uncertain).toEqual([]);
  });

  it("marks diagnostics degraded and surfaces unverified minority blocker when both explicit and fallback verifiers fail", async () => {
    const verifyModelsCalled: Array<string | undefined> = [];
    const infoCalls: Array<{ msg: string; fields?: Record<string, unknown> }> =
      [];
    const spyLogger = {
      debug: vi.fn(),
      info: vi.fn((msg: string, fields?: Record<string, unknown>) => {
        infoCalls.push({ msg, fields });
      }),
      warn: vi.fn(),
      error: vi.fn(),
      child: vi.fn(),
    };
    spyLogger.child.mockReturnValue(spyLogger);

    const api = fakeOctokit({});
    const harness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          verifyModelsCalled.push(ctx.model);
          throw new Error(`verifier ${ctx.model} 503 unavailable`);
        }
        if (ctx.model === "openai/gpt-5.4") {
          return reviewJson([
            {
              path: "svc/a.ts",
              line: 2,
              severity: "blocker",
              title: "Auth bypass on webhook",
              body: "Signature verification is skipped when header is blank.",
            },
          ]);
        }
        return reviewJson([]);
      },
    };

    const produced = await produceReview(
      request(api, harness, checkout(), {
        logger: spyLogger,
        verifyModel: "google/gemini-3-pro",
        ensembleModels: ["openai/gpt-5.4", "anthropic/claude-opus-4-6"],
      }),
    );

    expect(verifyModelsCalled).toEqual([
      "google/gemini-3-pro",
      "google/gemini-3-pro",
      "anthropic/claude-opus-4-6",
      "anthropic/claude-opus-4-6",
    ]);
    expect(produced.diagnostics.verify).toBe("failed");
    expect(isDegraded(produced.diagnostics)).toBe(true);
    expect(produced.diagnostics.degradedLegs).toEqual(
      expect.arrayContaining([
        "verify:google/gemini-3-pro",
        "verify:anthropic/claude-opus-4-6",
      ]),
    );
    expect(produced.inline).toHaveLength(1);
    expect(produced.inline[0]?.title).toBe(
      "[Unverified blocker] Auth bypass on webhook",
    );
    expect(produced.inline[0]?.severity).toBe("warning");
    expect(produced.inline[0]?.body).toContain(
      "Unverified single-model blocker:",
    );
    expect(reviewResultFromProduced(produced).requestedChanges).toBe(false);
    const producedLog = infoCalls.find((c) => c.msg === "Review produced");
    expect(producedLog?.fields?.["degradedLegs"]).toEqual(
      expect.arrayContaining([
        "verify:google/gemini-3-pro",
        "verify:anthropic/claude-opus-4-6",
      ]),
    );
  });

  it("records failed single-model and majority verifiers in diagnostics.degradedLegs with verify: prefix", async () => {
    const api = fakeOctokit({});
    const harness: Harness = {
      name: "fake",
      credentialKeys: [],
      available: async () => true,
      async review(r) {
        if (r.systemPrompt.startsWith("You are a strict reviewer verifying")) {
          throw new Error("503 upstream verify outage");
        }
        return reviewJson([
          {
            path: "svc/a.ts",
            line: 2,
            severity: "warning",
            title: "Missing input guard",
            body: "Handler dereferences optional input without guarding.",
          },
        ]);
      },
    };

    const single = await produceReview(
      request(api, harness, checkout(), {
        model: "openai/gpt-5.4",
        verifyModel: "anthropic/claude-opus-4-6",
      }),
    );
    expect(single.diagnostics.verify).toBe("failed");
    expect(single.diagnostics.degradedLegs).toEqual([
      "verify:anthropic/claude-opus-4-6",
    ]);

    const unnamed = await produceReview(
      request(api, harness, checkout(), {
        model: undefined,
        verifyModel: undefined,
      }),
    );
    expect(unnamed.diagnostics.verify).toBe("failed");
    expect(unnamed.diagnostics.degradedLegs).toEqual(["verify:fake"]);

    const invalidHarness: Harness = {
      name: "fake",
      credentialKeys: [],
      available: async () => true,
      async review(r) {
        if (r.systemPrompt.startsWith("You are a strict reviewer verifying")) {
          return "";
        }
        return reviewJson([
          {
            path: "svc/a.ts",
            line: 2,
            severity: "warning",
            title: "Missing input guard",
            body: "Handler dereferences optional input without guarding.",
          },
        ]);
      },
    };
    const invalid = await produceReview(
      request(api, invalidHarness, checkout(), {
        model: "openai/gpt-5.4",
        verifyModel: "anthropic/claude-opus-4-6",
      }),
    );
    expect(invalid.diagnostics.verify).toBe("invalid");
    expect(invalid.diagnostics.degradedLegs).toEqual([
      "verify:anthropic/claude-opus-4-6",
    ]);
  });

  it("does not wrap a harness with handlesTransientRetries: true in outer 429 retries", async () => {
    let reviewCalls = 0;
    const api = fakeOctokit({});
    const harness: Harness & { readonly handlesTransientRetries: boolean } = {
      name: "whip",
      credentialKeys: [],
      handlesTransientRetries: true,
      available: async () => true,
      review: async () => {
        reviewCalls++;
        throw new HarnessError("429 too many requests", "rate-limit", 429);
      },
    };

    await expect(
      produceReview(
        request(api, harness, checkout(), {
          verify: false,
        }),
      ),
    ).rejects.toBeInstanceOf(HarnessError);
    expect(reviewCalls).toBe(1);
  });

  it("propagates fallbackLegs into the Review produced structured diagnostics log", async () => {
    const infoCalls: Array<{ msg: string; fields?: Record<string, unknown> }> =
      [];
    const spyLogger = {
      debug: vi.fn(),
      info: vi.fn((msg: string, fields?: Record<string, unknown>) => {
        infoCalls.push({ msg, fields });
      }),
      warn: vi.fn(),
      error: vi.fn(),
      child: vi.fn(),
    };
    spyLogger.child.mockReturnValue(spyLogger);

    const api = fakeOctokit({});
    const harness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (ctx.model === "openai/gpt-5.4" && ctx.agentic) {
          throw new Error("agentic session crashed");
        }
        return reviewJson([]);
      },
    };

    const produced = await produceReview(
      request(api, harness, checkout(), {
        logger: spyLogger,
        verify: false,
        ensembleModels: ["openai/gpt-5.4", "anthropic/claude-opus-4-6"],
      }),
    );

    expect(produced.diagnostics.fallbackLegs).toEqual(["openai/gpt-5.4"]);
    const producedLog = infoCalls.find((c) => c.msg === "Review produced");
    expect(producedLog?.fields?.["fallbackLegs"]).toEqual(["openai/gpt-5.4"]);
  });

  it("runs majority and minority verification concurrently via Promise.all and deduplicates promoted minority findings against inline", async () => {
    const api = fakeOctokit({});
    const majorityFinding = {
      path: "svc/a.ts",
      line: 2,
      severity: "blocker" as const,
      title: "Unhandled rejection in selectThing",
      body: "selectThing rejects without catching upstream errors in caller.",
    };
    const minorityDup = {
      path: "svc/a.ts",
      line: 2,
      severity: "warning" as const,
      title: "Unhandled rejection in selectThing",
      body: "selectThing rejects without catching upstream errors in caller.",
    };
    const minorityDistinct = {
      path: "svc/b.ts",
      line: 11,
      severity: "warning" as const,
      title: "Missing bounds check in B",
      body: "Array index in B can exceed bounds when empty.",
    };

    let activeVerifyCalls = 0;
    let maxConcurrentVerify = 0;
    let releaseBoth!: () => void;
    const bothEntered = new Promise<void>((resolve) => {
      releaseBoth = resolve;
    });

    const harness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          activeVerifyCalls++;
          maxConcurrentVerify = Math.max(
            maxConcurrentVerify,
            activeVerifyCalls,
          );
          if (activeVerifyCalls >= 2) releaseBoth();
          await Promise.race([
            bothEntered,
            new Promise((r) => setTimeout(r, 250)),
          ]);
          activeVerifyCalls--;
          const ids = [...ctx.userPrompt.matchAll(/^#(\d+)\s+\[/gm)].map((m) =>
            Number(m[1]),
          );
          const isDupMinority = ctx.userPrompt.includes(
            "Swallowed async failure in caller",
          );
          return JSON.stringify({
            verdicts: ids.map((index) => ({
              index,
              real: true,
              reason: "Confirmed",
              ...(isDupMinority ? { duplicateOf: 0 } : {}),
            })),
          });
        }
        if (ctx.model === "openai/gpt-5.4") {
          return reviewJson([majorityFinding, minorityDistinct]);
        }
        if (ctx.model === "anthropic/claude-opus-4-6") {
          return reviewJson([majorityFinding]);
        }
        // Third leg raises a differently worded variant on same line that lands
        // in uncertain, so majority (gpt + claude -> gemini verifier) and
        // minority (gpt -> claude verifier, gemini -> gpt verifier) run
        // concurrently across distinct verifier targets, and promoted duplicate
        // dedupes against inline.
        return reviewJson([
          {
            ...minorityDup,
            line: 2,
            title: "Swallowed async failure in caller",
            body: "Completely different phrasing for rejection crash in selectThing handler.",
          },
        ]);
      },
    };

    const produced = await produceReview(
      request(api, harness, checkout(), {
        ensembleModels: [
          "openai/gpt-5.4",
          "anthropic/claude-opus-4-6",
          "google/gemini-2.5-pro",
        ],
      }),
    );

    expect(maxConcurrentVerify).toBeGreaterThanOrEqual(2);
    // Majority finding + distinct promoted minority finding kept; duplicate promoted finding deduped against inline.
    expect(produced.inline).toHaveLength(2);
    expect(produced.inline.map((f) => f.title)).toEqual([
      "Unhandled rejection in selectThing",
      "Missing bounds check in B",
    ]);
  });

  it.each([
    { duplicateOf: 0, keepMajority: true, promoteMinority: false },
    { duplicateOf: 0, keepMajority: false, promoteMinority: true },
    { duplicateOf: 1, keepMajority: true, promoteMinority: true },
  ])(
    "uses same-file confirmed finding references during minority verification (%j)",
    async ({ duplicateOf, keepMajority, promoteMinority }) => {
      const api = fakeOctokit({
        files: [
          {
            filename: "svc/a.ts",
            patch: `@@ -1 +1,26 @@\n unchanged\n${Array.from({ length: 25 }, (_, i) => `+statement ${i}`).join("\n")}`,
          },
          { filename: "svc/b.ts", patch: patchB },
        ],
      });
      const majority = [
        {
          path: "svc/a.ts",
          line: 2,
          severity: "blocker",
          title: "Unchecked commit error",
          body: "The commit can fail without the caller observing the error.",
        },
        {
          path: "svc/b.ts",
          line: 11,
          severity: "warning",
          title: "Unrelated bounds error",
          body: "The index may exceed the length of the array.",
        },
      ];
      const minority = {
        path: "svc/a.ts",
        line: 26,
        severity: "blocker",
        title: "Ignored transaction rejection",
        body: "The operation reports success when the transaction aborts.",
      };
      const minorityPrompts: HarnessContext[] = [];
      const harness: Harness = {
        name: "whip",
        credentialKeys: [],
        available: async () => true,
        review: async (ctx) => {
          if (ctx.phase?.startsWith("verify-minority/")) {
            minorityPrompts.push(ctx);
            return JSON.stringify({
              verdicts: [{ index: 0, real: true, duplicateOf }],
            });
          }
          if (
            ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
          ) {
            return JSON.stringify({
              verdicts: [
                { index: 0, real: keepMajority, severity: "warning" },
                { index: 1, real: true },
              ],
            });
          }
          return reviewJson(
            ctx.model === "google/gemini-2.5-pro" ? [minority] : majority,
          );
        },
      };

      const produced = await produceReview(
        request(api, harness, checkout(), {
          ensembleModels: [
            "openai/gpt-5.4",
            "anthropic/claude-opus-4-6",
            "google/gemini-2.5-pro",
          ],
        }),
      );

      expect(produced.inline.map((f) => f.title)).toEqual([
        ...(keepMajority ? ["Unchecked commit error"] : []),
        "Unrelated bounds error",
        ...(promoteMinority ? [minority.title] : []),
      ]);
      expect(produced.uncertain).toEqual([]);
      if (keepMajority && !promoteMinority) {
        expect(produced.inline[0]).toMatchObject({
          line: 2,
          severity: "blocker",
          consensus: {
            agreedModels: [
              "openai/gpt-5.4",
              "anthropic/claude-opus-4-6",
              "google/gemini-2.5-pro",
            ],
            agreement: 1,
          },
        });
      }
      expect(minorityPrompts).toHaveLength(1);
      expect(minorityPrompts[0]?.systemPrompt).toContain('"duplicateOf"');
      expect(minorityPrompts[0]?.userPrompt).toContain(
        "Confirmed #0 svc/a.ts:2",
      );
      expect(minorityPrompts[0]?.userPrompt).toContain(
        "Unchecked commit error",
      );
      expect(minorityPrompts[0]?.userPrompt).not.toContain(
        "Unrelated bounds error",
      );
    },
  );

  it("strips dismissed uncertain minority findings via fingerprint and suppresses dismissed off-diff notes", async () => {
    const dir = checkout();
    const { computeFindingFingerprint } = await import("../src/fingerprint");
    const fp = computeFindingFingerprint({
      path: "svc/b.ts",
      line: 11,
      diffPatch: patchB,
    });
    const api = fakeOctokit({});
    const dismissedResolved = [
      {
        reviewer: "code",
        sha: "0".repeat(40),
        path: "svc/b.ts",
        line: 11,
        fingerprint: fp,
        body: "Intentional behavior on B line eleven.",
        url: "https://example.test/r1",
        resolvedBy: "alice",
      },
      {
        reviewer: "code",
        sha: "0".repeat(40),
        path: "svc/a.ts",
        line: 99,
        body: "Off-diff note already dismissed by human.",
        url: "https://example.test/r2",
        resolvedBy: "alice",
      },
    ];

    const harness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          return verifyAll(1);
        }
        if (ctx.model === "openai/gpt-5.4") {
          return reviewJson([
            {
              path: "svc/b.ts",
              line: 11,
              severity: "warning",
              body: "Intentional behavior on B line eleven.",
            },
            {
              path: "svc/a.ts",
              line: 99,
              severity: "warning",
              body: "Off-diff note already dismissed by human.",
            },
          ]);
        }
        return reviewJson([]);
      },
    };

    const produced = await produceReview(
      request(api, harness, dir, {
        ensembleModels: ["openai/gpt-5.4", "anthropic/claude-opus-4-6"],
        prefetchedResolved: dismissedResolved,
      }),
    );

    expect(produced.inline).toHaveLength(0);
    expect(produced.uncertain).toHaveLength(0);
    expect(produced.dropped).toHaveLength(0);
    expect(produced.diagnostics.dismissedDropped).toBe(2);
  });

  it("enforces noise profile on concerns (pre- and post-verification) and dropped notes", async () => {
    const api = fakeOctokit({});
    const harness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          // Downgrade concern #0 from warning -> nit (must be dropped by chill profile post-verify).
          return JSON.stringify({
            verdicts: [
              {
                index: 0,
                real: true,
                severity: "nit",
                reason: "Minor style concern",
              },
            ],
          });
        }
        return JSON.stringify({
          summary: "Concerns and notes",
          findings: [
            {
              path: "svc/a.ts",
              line: 99,
              severity: "nit",
              body: "Off-diff nit should be filtered by chill profile.",
            },
          ],
          concerns: [
            {
              severity: "nit",
              title: "Pre-verify nit concern",
              detail: "Should be dropped before verification under chill.",
            },
            {
              severity: "warning",
              title: "Downgraded concern",
              detail: "Verifier downgrades this to nit.",
            },
          ],
          highlights: [],
        });
      },
    };

    const produced = await produceReview(
      request(api, harness, checkout(), { profile: "chill" }),
    );
    expect(produced.dropped).toHaveLength(0);
    expect(produced.review.concerns).toHaveLength(0);
    // 1 off-diff nit + 1 pre-verify nit concern + 1 post-verify downgraded concern = 3.
    expect(produced.diagnostics.profileDropped).toBe(3);
  });

  it("prefetches resolved threads once in single-reviewer runReview, passes resolvedCount, and returns updated post-dismissal ReviewResult", async () => {
    const api = fakeOctokit({
      priorSummarySha: SHA_A,
      compare: ["svc/a.ts"],
      resolvedThreads: [
        {
          id: "t-resolved-1",
          path: "svc/a.ts",
          line: 2,
          body: "Old resolved blocker on selectThing.",
          resolvedBy: { login: "alice" },
        },
      ],
    });
    const { harness } = fakeHarness({
      agentic: reviewJson([
        {
          path: "svc/a.ts",
          line: 2,
          severity: "blocker",
          body: "Old resolved blocker on selectThing.",
        },
      ]),
      verify: verifyAll(1),
    });

    const result = await runReview(request(api, harness, checkout()));

    // GraphQL query for resolved threads ran once in produceReview and was reused
    // by publishReview (plus snapshotPriorComments in postReview = 2 total reads, not 3).
    const readQueries = api.graphql.mock.calls.filter(([q]) =>
      String(q).includes("query LoupeReviewThreads"),
    );
    expect(readQueries.length).toBeLessThanOrEqual(2);
    expect(result.inlineCount).toBe(0);
    expect(result.inline).toEqual([]);
    expect(result.requestedChanges).toBe(false);
    expect(result.diagnostics.dismissedDropped).toBe(1);
    expect(result.summaryBody).toContain("1 resolved");
  });

  it("lazily writes diffPath for agentic verification when primary ran with agentic: false", async () => {
    const api = fakeOctokit({});
    let verifyPrompt = "";
    let diffExistedDuringVerify = false;
    let capturedDiffPath: string | undefined;

    const harness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          verifyPrompt = ctx.userPrompt;
          const m = /Full unified diff path:\s+`([^`]+)`/.exec(ctx.userPrompt);
          capturedDiffPath = m?.[1];
          diffExistedDuringVerify = Boolean(
            capturedDiffPath && existsSync(capturedDiffPath),
          );
          return verifyAll(1);
        }
        return reviewJson([
          {
            path: "svc/a.ts",
            line: 2,
            severity: "warning",
            title: "Headless primary finding",
            body: "Needs agentic verification with diff file.",
          },
        ]);
      },
    };

    const produced = await produceReview(
      request(api, harness, checkout(), { agentic: false }),
    );

    expect(produced.inline).toHaveLength(1);
    expect(verifyPrompt).toContain("Full unified diff path:");
    expect(diffExistedDuringVerify).toBe(true);
    // Cleaned up by finally block after produceReview finishes.
    expect(capturedDiffPath && existsSync(capturedDiffPath)).toBe(false);
  });

  it("advertises scoped pr.diff line ranges when lazily writing diffPath on an incremental agentic: false run", async () => {
    const patchA =
      "@@ -1,2 +1,3 @@\n const a1 = 1;\n+const a2 = 2;\n const a3 = 3;";
    const patchB =
      "@@ -1,2 +1,3 @@\n const b1 = 1;\n+const b2 = 2;\n const b3 = 3;";
    const api = fakeOctokit({
      files: [
        { filename: "svc/a.ts", patch: patchA },
        { filename: "svc/b.ts", patch: patchB },
      ],
      compare: ["svc/b.ts"],
    });
    const prefetchedHistory = {
      self: "bot",
      issueComments: [
        {
          id: 1,
          body: `<!-- loupe:summary:code sha=${SHA_A} -->`,
          user: { login: "bot" },
        },
      ],
    };
    let verifyPrompt = "";
    let diffLinesAtVerify: string[] = [];

    const harness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          verifyPrompt = ctx.userPrompt;
          const m = /Full unified diff path:\s+`([^`]+)`/.exec(ctx.userPrompt);
          if (m?.[1] && existsSync(m[1])) {
            diffLinesAtVerify = readFileSync(m[1], "utf8").split("\n");
          }
          return verifyAll(1);
        }
        return reviewJson([
          {
            path: "svc/b.ts",
            line: 2,
            severity: "warning",
            title: "Incremental headless finding",
            body: "Needs exact scoped pr.diff range during lazy verify.",
          },
        ]);
      },
    };

    const produced = await produceReview(
      request(api, harness, checkout(), {
        reviewerName: "code",
        agentic: false,
        prefetchedHistory,
      }),
    );

    expect(produced.inline).toHaveLength(1);
    const rangeMatch = /- svc\/b\.ts \([^)]+\) \[diff L(\d+)-(\d+)\]/.exec(
      verifyPrompt,
    );
    expect(rangeMatch).not.toBeNull();
    const start = Number(rangeMatch![1]);
    const end = Number(rangeMatch![2]);
    // Preceded by svc/a.ts in pr.diff, so svc/b.ts must not start at line 1.
    expect(start).toBeGreaterThan(1);
    expect(diffLinesAtVerify[start - 1]).toBe("### svc/b.ts");
    expect(end).toBeGreaterThan(start);
  });

  it("keeps distinct adjacent verified minority blockers and upgrades severity when matching a confirmed warning", async () => {
    const patch41 =
      "@@ -40,4 +40,5 @@\n line40\n+const a = loadTenant(id);\n+const b = writeRecord(a);\n line43";
    const makeApi = () =>
      fakeOctokit({
        files: [{ filename: "svc/b.ts", patch: patch41 }],
      });

    // Case A: distinct issues on adjacent lines 41 (confirmed warning) and 42 (verified minority blocker).
    let distinctVerifyCalls = 0;
    const harnessDistinct: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          distinctVerifyCalls++;
          const ids = [...ctx.userPrompt.matchAll(/^#(\d+)\s+\[/gm)].map((m) =>
            Number(m[1]),
          );
          return JSON.stringify({
            verdicts: ids.map((index) => ({ index, real: true })),
          });
        }
        if (ctx.model === "openai/gpt-5.4") {
          return reviewJson([
            {
              path: "svc/b.ts",
              line: 41,
              severity: "warning",
              title: "Stale cache key on tenant lookup",
              body: "loadTenant reads from a shared map without cache invalidation on role change.",
            },
            {
              path: "svc/b.ts",
              line: 42,
              severity: "blocker",
              title: "SQL injection in writeRecord",
              body: "writeRecord interpolates raw user input into SQL statement without parameter binding.",
            },
          ]);
        }
        return reviewJson([
          {
            path: "svc/b.ts",
            line: 41,
            severity: "warning",
            title: "Stale cache key on tenant lookup",
            body: "loadTenant reads from a shared map without cache invalidation on role change.",
          },
        ]);
      },
    };

    const distinctRes = await runReview(
      request(makeApi(), harnessDistinct, checkout(), {
        ensembleModels: ["openai/gpt-5.4", "anthropic/claude-opus-4-6"],
      }),
    );
    // Majority warning and minority blocker share claude-opus-4-6 and run in 1 merged verifier call.
    expect(distinctVerifyCalls).toBe(1);
    expect(distinctRes.inline).toHaveLength(2);
    expect(distinctRes.inline.map((f) => f.severity)).toEqual([
      "warning",
      "blocker",
    ]);
    expect(distinctRes.requestedChanges).toBe(true);
    expect(distinctRes.diagnostics.minorityDeduped).toBeUndefined();

    // Case B: non-transitive ensemble anchor at line 36 + majority rep at line 41 (warning),
    // while a 3rd model raises a matching minority blocker on line 42 (7 lines from anchor 36
    // so it lands in uncertain, then passes minority verification and matches inline line 41 at
    // similarity >= 0.45 within 3 lines -> upgrades the inline finding to blocker!).
    const patch35To43 = [
      "@@ -35,9 +35,9 @@",
      " line35",
      "+const ctx = initTenant(id);",
      " line37",
      " line38",
      " line39",
      " line40",
      "+const a = loadTenant(id);",
      "+const b = writeRecord(a);",
      " line43",
    ].join("\n");
    const harnessMatching: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          return verifyAll(1);
        }
        if (ctx.model === "openai/gpt-5.4") {
          return reviewJson([
            {
              path: "svc/b.ts",
              line: 36,
              severity: "warning",
              title: "Tenant ownership check omitted",
              body: "Handler fetches account records without verifying caller tenant ownership before returning account data.",
            },
          ]);
        }
        if (ctx.model === "anthropic/claude-opus-4-6") {
          return reviewJson([
            {
              path: "svc/b.ts",
              line: 41,
              severity: "warning",
              title: "Tenant ownership check omitted",
              body: "Handler fetches account records without verifying caller tenant ownership before returning account data to the HTTP caller.",
            },
          ]);
        }
        // 3rd model raises a minority blocker at line 42 (6 lines from anchor 36, different title,
        // no shared backticked IDs -> stays in uncertain, then verified minority matches rep on line 41!).
        return reviewJson([
          {
            path: "svc/b.ts",
            line: 42,
            severity: "blocker",
            title: "Cross-account read vulnerability",
            body: "Handler fetches account records without verifying caller tenant ownership before returning account data to the HTTP caller immediately.",
          },
        ]);
      },
    };

    const matchingRes = await runReview(
      request(
        fakeOctokit({
          files: [{ filename: "svc/b.ts", patch: patch35To43 }],
        }),
        harnessMatching,
        checkout(),
        {
          ensembleModels: [
            "openai/gpt-5.4",
            "anthropic/claude-opus-4-6",
            "google/gemini-3.1-pro",
          ],
        },
      ),
    );
    expect(matchingRes.inline).toHaveLength(1);
    expect(matchingRes.inline[0]?.severity).toBe("blocker");
    expect(matchingRes.requestedChanges).toBe(true);
    expect(matchingRes.diagnostics.minorityDeduped).toBe(1);
  });

  it("refreshes resolved threads at publish time on direct runReview so mid-review human dismissals are honored", async () => {
    const api = fakeOctokit({});
    let resolvedLookupCount = 0;
    const origGraphql = api.graphql.getMockImplementation();
    api.graphql.mockImplementation(
      async (query: string, vars?: Record<string, unknown>) => {
        if (query.includes("query LoupeReviewThreads")) {
          resolvedLookupCount++;
          // First call (pre-review in produceReview): no resolved threads yet.
          // Second call (publish-time refresh in publishReviewDetailed): human resolved the finding mid-review!
          if (resolvedLookupCount >= 2) {
            return {
              repository: {
                pullRequest: {
                  reviewThreads: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        id: "t-mid-review",
                        isResolved: true,
                        isOutdated: false,
                        viewerCanResolve: true,
                        path: "svc/a.ts",
                        line: 2,
                        originalLine: 2,
                        resolvedBy: { login: "alice" },
                        comments: {
                          nodes: [
                            {
                              databaseId: 777,
                              author: { login: "bot" },
                              authorAssociation: "COLLABORATOR",
                              body: `🔴 **Blocker** · \`code\`\n\nMid-review dismissed blocker on selectThing.\n\n<!-- loupe:code sha=${SHA_A} -->`,
                              url: "https://example.test/mid-review",
                              replyTo: null,
                            },
                          ],
                        },
                      },
                    ],
                  },
                },
              },
            };
          }
        }
        return origGraphql ? origGraphql(query, vars) : {};
      },
    );

    const { harness } = fakeHarness({
      agentic: reviewJson([
        {
          path: "svc/a.ts",
          line: 2,
          severity: "blocker",
          body: "Mid-review dismissed blocker on selectThing.",
        },
      ]),
      verify: verifyAll(1),
    });

    const result = await runReview(request(api, harness, checkout()));
    expect(resolvedLookupCount).toBeGreaterThanOrEqual(2);
    expect(result.inlineCount).toBe(0);
    expect(result.inline).toEqual([]);
    expect(result.requestedChanges).toBe(false);
    expect(result.diagnostics.dismissedDropped).toBe(1);
    expect(api.pulls.createReview).not.toHaveBeenCalled();
  });

  it("fetches missing headSha via refs/pull/<N>/head fallbackRef when computing incremental delta diff", async () => {
    const bare = mkdtempSync(join(tmpdir(), "loupe-pr-ref-bare-"));
    const seed = mkdtempSync(join(tmpdir(), "loupe-pr-ref-seed-"));
    const clone = mkdtempSync(join(tmpdir(), "loupe-pr-ref-clone-"));
    const runG = (cwd: string, args: string[]): string => {
      const r = spawnSync("git", args, { cwd, encoding: "utf8" });
      if (r.status !== 0) throw new Error(r.stderr || r.stdout);
      return r.stdout.trim();
    };
    try {
      runG(bare, ["init", "--bare", "-b", "main"]);
      // Disallow raw SHA fetch so ONLY the refs/pull/7/head fallbackRef can fetch headSha.
      runG(bare, ["config", "uploadpack.allowAnySHA1InWant", "false"]);
      runG(bare, ["config", "uploadpack.allowTipSHA1InWant", "false"]);
      runG(bare, ["config", "uploadpack.allowReachableSHA1InWant", "false"]);

      runG(seed, ["init", "-b", "main"]);
      runG(seed, ["config", "user.email", "test@example.com"]);
      runG(seed, ["config", "user.name", "Test"]);
      mkdirSync(join(seed, "svc"), { recursive: true });
      writeFileSync(join(seed, "svc/a.ts"), "export const a = 1;\n");
      runG(seed, ["add", "."]);
      runG(seed, ["commit", "-m", "prior"]);
      const priorSha = runG(seed, ["rev-parse", "HEAD"]);
      runG(seed, ["remote", "add", "origin", bare]);
      runG(seed, ["push", "origin", "main"]);

      // Clone only `main` (has priorSha, lacks headSha).
      runG(clone, ["clone", "--depth=1", "--no-local", `file://${bare}`, "."]);

      // Push a new PR head ONLY to refs/pull/7/head (not on main).
      writeFileSync(
        join(seed, "svc/a.ts"),
        "export const a = 1;\nexport const deltaMarker = 42;\n",
      );
      runG(seed, ["add", "."]);
      runG(seed, ["commit", "-m", "pr head"]);
      const headSha = runG(seed, ["rev-parse", "HEAD"]);
      runG(seed, ["push", "origin", `HEAD:refs/pull/7/head`]);

      // Confirm headSha is not present in clone before produceReview runs.
      expect(
        spawnSync("git", ["cat-file", "-e", `${headSha}^{commit}`], {
          cwd: clone,
        }).status,
      ).not.toBe(0);

      const prompts: string[] = [];
      const api = fakeOctokit({
        headSha,
        priorSummarySha: priorSha,
        compare: ["svc/a.ts"],
      });
      const harness: Harness = {
        name: "whip",
        credentialKeys: [],
        available: async () => true,
        review: async (ctx) => {
          prompts.push(ctx.userPrompt);
          return reviewJson([]);
        },
      };

      const runCache = createReviewRunCache();
      const input = request(api, harness, clone, { verify: false, runCache });
      await Promise.all([produceReview(input), produceReview(input)]);
      expect(runCache.deltaDiffs?.size).toBe(1);
      expect(prompts).toHaveLength(2);
      for (const prompt of prompts) {
        expect(prompt).toContain("Changes since prior review");
        expect(prompt).toContain("deltaMarker = 42");
      }
    } finally {
      rmSync(bare, { recursive: true, force: true });
      rmSync(seed, { recursive: true, force: true });
      rmSync(clone, { recursive: true, force: true });
    }
  });

  it("updates returned inline, dropped, and diagnostics.offDiff after HTTP 422 anchor recovery", async () => {
    const api = fakeOctokit({
      files: [
        {
          filename: "svc/a.ts",
          patch:
            "@@ -1,2 +1,4 @@\n const a = 1;\n+const b = 2;\n+const c = 3;\n",
        },
      ],
    });
    const postedSummaries: string[] = [];
    api.issues.createComment = vi.fn(
      async (params?: { readonly body?: string }) => {
        if (params?.body) postedSummaries.push(params.body);
        return { data: { id: 901 } };
      },
    );
    api.pulls.createReview = vi.fn(
      async (params?: {
        readonly comments?: ReadonlyArray<{
          path: string;
          line?: number;
          body: string;
        }>;
      }) => {
        const lines = (params?.comments ?? []).map((c) => c.line);
        if (lines.includes(3)) {
          const err = Object.assign(new Error("Validation Failed"), {
            status: 422,
            response: {
              data: {
                message: "Validation Failed",
                errors: [
                  "pull_request_review_thread.line could not be resolved",
                ],
              },
            },
          });
          throw err;
        }
        return { data: { id: 500 + lines.length } };
      },
    );

    const harness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async () =>
        reviewJson([
          {
            path: "svc/a.ts",
            line: 2,
            severity: "warning",
            body: "Valid inline warning on line 2.",
          },
          {
            path: "svc/a.ts",
            line: 3,
            severity: "blocker",
            body: "Unanchorable blocker on line 3 rejected by GitHub 422.",
          },
        ]),
    };

    const result = await runReview(
      request(api, harness, checkout(), { verify: false }),
    );

    expect(result.inlineCount).toBe(1);
    expect(result.inline).toHaveLength(1);
    expect(result.inline[0]?.line).toBe(2);
    expect(result.droppedCount).toBe(1);
    expect(result.dropped).toHaveLength(1);
    expect(result.dropped[0]?.line).toBe(3);
    expect(result.diagnostics.offDiff).toBe(1);
    expect(result.requestedChanges).toBe(true);
    expect(postedSummaries[0]).toContain("Off-diff notes:** 1");
    expect(postedSummaries[0]).toContain(
      "Unanchorable blocker on line 3 rejected by GitHub 422.",
    );
  });

  it("reports requestedChanges: false when GitHub rejects REQUEST_CHANGES on an own-PR with a blocker", async () => {
    const api = fakeOctokit({
      files: [
        {
          filename: "svc/a.ts",
          patch: "@@ -1,2 +1,3 @@\n const a = 1;\n+const b = 2;\n",
        },
      ],
    });
    const events: string[] = [];
    api.pulls.createReview = vi.fn(
      async (params?: {
        readonly event?: string;
        readonly comments?: ReadonlyArray<{
          path: string;
          line?: number;
          body: string;
        }>;
      }) => {
        events.push(String(params?.event ?? ""));
        if (params?.event === "REQUEST_CHANGES") {
          throw Object.assign(
            new Error(
              "Review Can not request changes on your own pull request",
            ),
            { status: 422 },
          );
        }
        return { data: { id: 701 } };
      },
    );

    const harness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async () =>
        reviewJson([
          {
            path: "svc/a.ts",
            line: 2,
            severity: "blocker",
            body: "Blocker on an own-PR where REQUEST_CHANGES is rejected.",
          },
        ]),
    };

    const result = await runReview(
      request(api, harness, checkout(), { verify: false }),
    );

    expect(events).toEqual(["REQUEST_CHANGES", "COMMENT"]);
    expect(result.inlineCount).toBe(1);
    expect(result.requestedChanges).toBe(false);
  });

  it("preserves PR-level concerns on the returned ReviewResult from runReview", async () => {
    const api = fakeOctokit({
      files: [
        {
          filename: "svc/a.ts",
          patch: "@@ -1,2 +1,3 @@\n const a = 1;\n+const b = 2;\n",
        },
      ],
    });
    const harness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async () =>
        JSON.stringify({
          summary: "Architectural concern found.",
          findings: [],
          concerns: [
            {
              title: "Missing rollback plan",
              detail: "Missing migration rollback plan for the new column.",
              severity: "warning",
            },
          ],
          highlights: [],
        }),
    };

    const result = await runReview(
      request(api, harness, checkout(), { verify: false }),
    );

    expect(result.concerns).toEqual([
      {
        title: "Missing rollback plan",
        detail: "Missing migration rollback plan for the new column.",
        severity: "warning",
      },
    ]);
  });

  it("retains pre-verify and publish-time dismissed findings for reconciliation so duplicate open threads are not falsely resolved", async () => {
    for (const timing of ["pre-verify", "publish-time"] as const) {
      const api = fakeOctokit({});
      const resolvedIds: string[] = [];
      const replyBodies: string[] = [];
      Object.assign(api.pulls, {
        createReplyForReviewComment: vi.fn(
          async (params?: { readonly body?: string }) => {
            if (params?.body) replyBodies.push(params.body);
            return {};
          },
        ),
      });
      let lookupCount = 0;
      const origGraphql = api.graphql.getMockImplementation();
      api.graphql.mockImplementation(
        async (query: string, vars?: Record<string, unknown>) => {
          if (query.includes("resolveReviewThread")) {
            const id = vars?.["threadId"];
            resolvedIds.push(typeof id === "string" ? id : "");
            return {};
          }
          if (query.includes("query LoupeReviewThreads")) {
            lookupCount++;
            const openDuplicateThread = {
              id: `t-open-dup-${timing}`,
              isResolved: false,
              isOutdated: false,
              viewerCanResolve: true,
              path: "svc/a.ts",
              line: 2,
              originalLine: 2,
              resolvedBy: null,
              comments: {
                nodes: [
                  {
                    databaseId: 801,
                    author: { login: "bot" },
                    authorAssociation: "COLLABORATOR",
                    body: `🔴 **Blocker** · \`code\`\n\nDuplicate blocker already dismissed on another thread.\n\n<!-- loupe:code sha=${SHA_A} -->`,
                    url: `https://example.test/open-dup-${timing}`,
                    replyTo: null,
                  },
                ],
              },
            };
            const humanDismissedThread = {
              id: `t-resolved-${timing}`,
              isResolved: true,
              isOutdated: false,
              viewerCanResolve: true,
              path: "svc/a.ts",
              line: 2,
              originalLine: 2,
              resolvedBy: { login: "alice" },
              comments: {
                nodes: [
                  {
                    databaseId: 802,
                    author: { login: "bot" },
                    authorAssociation: "COLLABORATOR",
                    body: `🔴 **Blocker** · \`code\`\n\nDuplicate blocker already dismissed on another thread.\n\n<!-- loupe:code sha=${SHA_A} -->`,
                    url: `https://example.test/resolved-${timing}`,
                    replyTo: null,
                  },
                ],
              },
            };
            const includeResolved =
              timing === "pre-verify" ? true : lookupCount >= 2;
            return {
              repository: {
                pullRequest: {
                  reviewThreads: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: includeResolved
                      ? [openDuplicateThread, humanDismissedThread]
                      : [openDuplicateThread],
                  },
                },
              },
            };
          }
          return origGraphql ? origGraphql(query, vars) : {};
        },
      );

      const { harness } = fakeHarness({
        agentic: reviewJson([
          {
            path: "svc/a.ts",
            line: 2,
            severity: "blocker",
            body: "Duplicate blocker already dismissed on another thread.",
          },
        ]),
        verify: verifyAll(1),
      });

      const result = await runReview(request(api, harness, checkout()));
      expect(result.inlineCount).toBe(0);
      expect(result.diagnostics.dismissedDropped).toBe(1);
      expect(resolvedIds).toEqual([]);
      expect(replyBodies).toEqual([]);
      expect(api.pulls.createReview).not.toHaveBeenCalled();
    }
  });

  it("attributes partial and full ensemble fallbacks cleanly without mislabeling surviving agentic legs", async () => {
    const api = fakeOctokit({});
    const reviewA = reviewJson([
      { path: "svc/a.ts", line: 2, severity: "warning", body: "Issue A" },
    ]);
    const reviewB = reviewJson([
      { path: "svc/a.ts", line: 2, severity: "warning", body: "Issue A" },
    ]);

    // Case 1: model-a returns empty output in agentic mode and recovers via
    // headless fallback; model-b completes full agentic inspection.
    const partialHarness: Harness = {
      name: "fake",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (ctx.phase?.startsWith("verify")) return verifyAll(1);
        if (ctx.model === "model-a") {
          return ctx.agentic ? "" : reviewA;
        }
        return reviewB;
      },
    };
    const partial = await runReview(
      request(api, partialHarness, checkout(), {
        ensembleModels: ["model-a", "model-b"],
      }),
    );
    expect(partial.diagnostics.mode).toBe("agentic");
    expect(partial.diagnostics.degradedLegs).toEqual([]);
    expect(partial.diagnostics.fallbackLegs).toEqual(["model-a"]);
    expect(isDegraded(partial.diagnostics)).toBe(true);
    const partialComment = String(
      api.issues.createComment.mock.calls.at(-1)?.[0]?.body ?? "",
    );
    expect(partialComment).toContain("⚠️ degraded");
    expect(partialComment).toContain("- **Mode:** agentic");
    expect(partialComment).toContain(
      "- **Ensemble:** ⚠️ degraded (1 model(s) fell back to diff-only: model-a)",
    );

    // Case 2: every surviving leg falls back -> mode is "fallback" and both are named.
    const allFallbackHarness: Harness = {
      name: "fake",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (ctx.phase?.startsWith("verify")) return verifyAll(1);
        return ctx.agentic ? "" : reviewA;
      },
    };
    const allFallback = await runReview(
      request(api, allFallbackHarness, checkout(), {
        ensembleModels: ["model-a", "model-b"],
      }),
    );
    expect(allFallback.diagnostics.mode).toBe("fallback");
    expect(allFallback.diagnostics.degradedLegs).toEqual([]);
    expect(allFallback.diagnostics.fallbackLegs).toEqual([
      "model-a",
      "model-b",
    ]);
    expect(isDegraded(allFallback.diagnostics)).toBe(true);

    // Case 3: one leg fails completely, one falls back, one runs agentic.
    const mixedHarness: Harness = {
      name: "fake",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (ctx.phase?.startsWith("verify")) return verifyAll(1);
        if (ctx.model === "model-c") throw new Error("model-c died");
        if (ctx.model === "model-a") return ctx.agentic ? "" : reviewA;
        return reviewB;
      },
    };
    const mixed = await runReview(
      request(api, mixedHarness, checkout(), {
        ensembleModels: ["model-a", "model-b", "model-c"],
      }),
    );
    expect(mixed.diagnostics.mode).toBe("agentic");
    expect(mixed.diagnostics.degradedLegs).toEqual(["model-c"]);
    expect(mixed.diagnostics.fallbackLegs).toEqual(["model-a"]);
    const mixedComment = String(
      api.issues.createComment.mock.calls.at(-1)?.[0]?.body ?? "",
    );
    expect(mixedComment).toContain(
      "- **Ensemble:** ⚠️ degraded (1 model(s) failed and dropped: model-c; 1 model(s) fell back to diff-only: model-a)",
    );

    // Case 4: repeated-model heterogeneous panel preserves @reasoning/@harness voter ids.
    const sameModelHarness: Harness = {
      name: "fake",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (ctx.phase?.startsWith("verify")) return verifyAll(1);
        if (ctx.reasoning === "low") return ctx.agentic ? "" : reviewA;
        return reviewB;
      },
    };
    const sameModel = await runReview(
      request(api, sameModelHarness, checkout(), {
        ensembleModels: [
          { model: "google/gemini-4-neon", reasoning: "high" },
          { model: "google/gemini-4-neon", reasoning: "low" },
        ],
      }),
    );
    expect(sameModel.diagnostics.mode).toBe("agentic");
    expect(sameModel.diagnostics.fallbackLegs).toEqual([
      "google/gemini-4-neon@low",
    ]);
    const sameModelComment = String(
      api.issues.createComment.mock.calls.at(-1)?.[0]?.body ?? "",
    );
    expect(sameModelComment).toContain(
      "- **Ensemble:** ⚠️ degraded (1 model(s) fell back to diff-only: gemini-4-neon@low)",
    );

    // Case 5: failed leg on a repeated-model panel also keeps its voter suffix.
    const sameModelFailHarness: Harness = {
      name: "fake",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (ctx.phase?.startsWith("verify")) return verifyAll(1);
        if (ctx.reasoning === "low") throw new Error("low leg failed");
        return reviewB;
      },
    };
    const sameModelFail = await runReview(
      request(api, sameModelFailHarness, checkout(), {
        ensembleModels: [
          { model: "google/gemini-4-neon", reasoning: "high" },
          { model: "google/gemini-4-neon", reasoning: "low" },
        ],
      }),
    );
    expect(sameModelFail.diagnostics.degradedLegs).toEqual([
      "google/gemini-4-neon@low",
    ]);
    const sameModelFailComment = String(
      api.issues.createComment.mock.calls.at(-1)?.[0]?.body ?? "",
    );
    expect(sameModelFailComment).toContain(
      "- **Ensemble:** ⚠️ degraded (1 model(s) failed and dropped: gemini-4-neon@low)",
    );
  });

  it("auto-dismisses stale Loupe REQUEST_CHANGES on clean single-reviewer runReview, and skips when deferSummary, degraded, or 422-demoted blocker applies", async () => {
    const cleanReview = JSON.stringify({
      summary: "All blockers resolved.",
      findings: [],
      concerns: [],
      highlights: [],
    });
    const blockerReview = JSON.stringify({
      summary: "Found a blocker.",
      findings: [
        {
          path: "svc/a.ts",
          line: 2,
          severity: "blocker",
          body: "Unhandled null dereference.",
        },
      ],
      concerns: [],
      highlights: [],
    });
    const staleReviews = [
      {
        id: 501,
        state: "CHANGES_REQUESTED",
        user: { login: "github-actions[bot]" },
        body: `<!-- loupe:review:code sha=${SHA_A} -->`,
      },
    ];

    // 1. Clean non-degraded standalone runReview dismisses stale Loupe REQUEST_CHANGES.
    {
      const api = fakeOctokit({
        selfLogin: "github-actions[bot]",
        staleReviews,
        compare: ["svc/a.ts"],
      });
      const { harness } = fakeHarness({ agentic: cleanReview });
      await runReview(request(api, harness, checkout()));
      expect(api.calls).toContain("dismissReview:501");
    }

    // 2. deferSummary: true (orchestrated mode) does not double-dismiss in runReview.
    {
      const api = fakeOctokit({
        selfLogin: "github-actions[bot]",
        staleReviews,
        compare: ["svc/a.ts"],
      });
      const { harness } = fakeHarness({ agentic: cleanReview });
      await runReview(
        request(api, harness, checkout(), { deferSummary: true }),
      );
      expect(api.calls).not.toContain("dismissReview:501");
    }

    // 3. Degraded run (incremental === "unknown" from compare failure) does not dismiss.
    {
      const api = fakeOctokit({
        selfLogin: "github-actions[bot]",
        priorSummarySha: SHA_A,
        compare: new Error("compare 500"),
        staleReviews,
      });
      const { harness } = fakeHarness({ agentic: cleanReview });
      const res = await runReview(request(api, harness, checkout()));
      expect(res.diagnostics.incremental).toBe("unknown");
      expect(api.calls).not.toContain("dismissReview:501");
    }

    // 4. 422-demoted blocker does not dismiss stale Loupe REQUEST_CHANGES.
    {
      const err422 = Object.assign(
        new Error(
          "Validation Failed: Pull request review thread line could not be resolved",
        ),
        { status: 422 },
      );
      const api = fakeOctokit({
        selfLogin: "github-actions[bot]",
        staleReviews,
        compare: ["svc/a.ts"],
        createReviewError: err422,
      });
      const { harness } = fakeHarness({
        agentic: blockerReview,
        verify: JSON.stringify({
          verdicts: [{ index: 0, real: true, reason: "verified" }],
        }),
      });
      const res = await runReview(request(api, harness, checkout()));
      expect(res.demotedBy422).toHaveLength(1);
      expect(api.calls).not.toContain("dismissReview:501");
    }
  });

  it("forwards cacheRetention across primary, ensemble legs, and verify, and forces 'none' when promptCache is false", async () => {
    const api = fakeOctokit({});
    const seen: Array<{
      readonly phase?: string;
      readonly model?: string;
      readonly cacheKey?: string;
      readonly cacheRetention?: string;
    }> = [];
    const harness: Harness = {
      name: "pi",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        seen.push({
          phase: ctx.phase,
          model: ctx.model,
          cacheKey: ctx.cacheKey,
          cacheRetention: ctx.cacheRetention,
        });
        if (ctx.phase?.startsWith("verify")) return verifyAll(1);
        return reviewJson([
          {
            path: "svc/a.ts",
            line: 2,
            severity: "warning",
            body: "Null pointer dereference on line 2.",
          },
        ]);
      },
    };

    // Case 1: top-level cacheRetention + per-leg override forwarded to primary/ensemble/verify.
    await produceReview(
      request(api, harness, checkout(), {
        cacheRetention: "short",
        ensembleModels: [
          { model: "anthropic/claude-opus-4-6", cacheRetention: "long" },
          { model: "openai/gpt-5.4" },
        ],
      }),
    );
    const opusPrimary = seen.find(
      (c) =>
        c.phase?.startsWith("ensemble:") &&
        c.model === "anthropic/claude-opus-4-6",
    );
    const gptPrimary = seen.find(
      (c) => c.phase?.startsWith("ensemble:") && c.model === "openai/gpt-5.4",
    );
    const verifyCall = seen.find((c) => c.phase?.startsWith("verify"));
    expect(opusPrimary?.cacheRetention).toBe("long");
    expect(gptPrimary?.cacheRetention).toBe("short");
    expect(verifyCall?.cacheRetention).toBe("short");

    // Case 2: promptCache: false forces cacheRetention: "none" and omits cacheKey
    // even when cacheRetention: "long" is configured on both top-level and leg.
    seen.length = 0;
    await produceReview(
      request(api, harness, checkout(), {
        promptCache: false,
        cacheRetention: "long",
        ensembleModels: [
          { model: "anthropic/claude-opus-4-6", cacheRetention: "long" },
          { model: "openai/gpt-5.4", cacheRetention: "short" },
        ],
      }),
    );
    expect(seen.length).toBeGreaterThanOrEqual(3);
    for (const call of seen) {
      expect(call.cacheKey).toBeUndefined();
      expect(call.cacheRetention).toBe("none");
    }
  });

  it("skips minority self-verification in a degraded lone-survivor ensemble and scopes ensemble cacheKey by reasoning", async () => {
    const api = fakeOctokit({});
    const reviewWithBlocker = JSON.stringify({
      summary: "Found a blocker.",
      findings: [
        {
          path: "svc/a.ts",
          line: 2,
          severity: "blocker",
          title: "Missing null check",
          body: "Dereferences value before checking for undefined.",
        },
      ],
      concerns: [],
      highlights: [],
    });

    // Case A: degraded lone survivor with req.model unset must NOT invoke
    // verifyInline with model: undefined or self-promote the minority finding.
    let verifyCalls = 0;
    const loneNoModelHarness: Harness = {
      name: "pi",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (ctx.phase?.startsWith("verify")) {
          verifyCalls += 1;
          if (!ctx.model) throw new Error("pi requires explicit model");
          return verifyAll(1);
        }
        if (ctx.model === "openai/gpt-5.4") {
          throw new Error("provider outage");
        }
        return reviewWithBlocker;
      },
    };
    const degradedUnset = await produceReview(
      request(api, loneNoModelHarness, checkout(), {
        model: undefined,
        ensembleModels: ["anthropic/claude-sonnet-4", "openai/gpt-5.4"],
      }),
    );
    expect(verifyCalls).toBe(0);
    expect(degradedUnset.inline).toHaveLength(0);
    expect(degradedUnset.uncertain).toHaveLength(1);

    // Case B: degraded lone survivor whose effectiveModel matches req.model
    // must NOT self-verify its own minority finding into inline.
    verifyCalls = 0;
    const degradedSameModel = await produceReview(
      request(api, loneNoModelHarness, checkout(), {
        model: "anthropic/claude-sonnet-4",
        ensembleModels: ["anthropic/claude-sonnet-4", "openai/gpt-5.4"],
      }),
    );
    expect(verifyCalls).toBe(0);
    expect(degradedSameModel.inline).toHaveLength(0);
    expect(degradedSameModel.uncertain).toHaveLength(1);

    // Case C: multi-reasoning legs on the same model/harness get distinct cacheKeys.
    const seenCacheKeys: string[] = [];
    const cacheKeyHarness: Harness = {
      name: "pi",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (!ctx.phase?.startsWith("verify") && ctx.cacheKey) {
          seenCacheKeys.push(ctx.cacheKey);
        }
        return JSON.stringify({
          summary: "Clean.",
          findings: [],
          concerns: [],
          highlights: [],
        });
      },
    };
    await produceReview(
      request(api, cacheKeyHarness, checkout(), {
        ensembleModels: [
          { model: "google/gemini-4-neon", reasoning: "low" },
          { model: "google/gemini-4-neon", reasoning: "high" },
          { model: "google/gemini-4-neon/low" },
        ],
      }),
    );
    expect(seenCacheKeys).toHaveLength(3);
    expect(new Set(seenCacheKeys).size).toBe(3);
    expect(
      seenCacheKeys.some((k) =>
        k.endsWith("/pi/google/gemini-4-neon@reasoning=low"),
      ),
    ).toBe(true);
    expect(
      seenCacheKeys.some((k) =>
        k.endsWith("/pi/google/gemini-4-neon@reasoning=high"),
      ),
    ).toBe(true);
    expect(
      seenCacheKeys.some((k) => k.endsWith("/pi/google/gemini-4-neon/low")),
    ).toBe(true);
  });

  it("disables agentic mode and isolates harness workdir when checkoutValid is false", async () => {
    const callerDir = mkdtempSync(join(tmpdir(), "loupe-untrusted-cwd-"));
    try {
      writeFileSync(
        join(callerDir, "local-secret.txt"),
        "SUPER_LOCAL_SECRET=1\n",
      );
      writeFileSync(join(callerDir, "a.ts"), "const unrelated = true;\n");

      const api = fakeOctokit({
        files: [
          {
            filename: "svc/a.ts",
            patch:
              "@@ -1,2 +1,3 @@\n const a1 = 1;\n+const a2 = 2;\n const a3 = 3;",
          },
        ],
      });
      const seenContexts: {
        phase?: string;
        agentic: boolean | undefined;
        workdir: string;
        hadCallerSecret: boolean;
        existedDuringRun: boolean;
      }[] = [];

      const harness: Harness = {
        name: "pi",
        credentialKeys: [],
        available: async () => true,
        review: async (ctx) => {
          seenContexts.push({
            phase: ctx.phase,
            agentic: ctx.agentic,
            workdir: ctx.workdir,
            hadCallerSecret: existsSync(join(ctx.workdir, "local-secret.txt")),
            existedDuringRun: existsSync(ctx.workdir),
          });
          if (
            ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
          ) {
            return verifyAll(1);
          }
          return reviewJson([
            {
              path: "svc/a.ts",
              line: 2,
              severity: "warning",
              title: "Diff-only finding",
              body: "Observed from diff without reading caller workdir.",
            },
          ]);
        },
      };

      const produced = await produceReview(
        request(api, harness, callerDir, {
          agentic: true,
          checkoutValid: false,
          verify: true,
        }),
      );

      expect(produced.inline).toHaveLength(1);
      expect(seenContexts.length).toBeGreaterThanOrEqual(2);
      for (const ctx of seenContexts) {
        expect(ctx.agentic).toBe(false);
        expect(ctx.workdir).not.toBe(callerDir);
        expect(ctx.workdir).not.toBe(process.cwd());
        expect(ctx.existedDuringRun).toBe(true);
        expect(ctx.hadCallerSecret).toBe(false);
        // Temporary empty workdir must be cleaned up after produceReview returns.
        expect(existsSync(ctx.workdir)).toBe(false);
      }
    } finally {
      rmSync(callerDir, { recursive: true, force: true });
    }
  });

  it("isolates headless review when verifiedHeadSha no longer matches pull.headSha", async () => {
    const callerDir = mkdtempSync(join(tmpdir(), "loupe-stale-head-"));
    try {
      const scopedDir = join(callerDir, "svc");
      mkdirSync(scopedDir, { recursive: true });
      writeFileSync(
        join(callerDir, "local-secret.txt"),
        "STALE_CHECKOUT_SECRET=1\n",
      );
      writeFileSync(
        join(scopedDir, "local-secret.txt"),
        "STALE_CHECKOUT_SECRET=1\n",
      );

      const api = fakeOctokit({
        headSha: "b".repeat(40),
        files: [
          {
            filename: "svc/a.ts",
            patch:
              "@@ -1,2 +1,3 @@\n const a1 = 1;\n+const a2 = 2;\n const a3 = 3;",
          },
        ],
      });
      const seen: {
        agentic: boolean | undefined;
        workdir: string;
        hadCallerSecret: boolean;
      }[] = [];

      const harness: Harness = {
        name: "pi",
        credentialKeys: [],
        available: async () => true,
        review: async (ctx) => {
          seen.push({
            agentic: ctx.agentic,
            workdir: ctx.workdir,
            hadCallerSecret: existsSync(join(ctx.workdir, "local-secret.txt")),
          });
          if (
            ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
          ) {
            return verifyAll(1);
          }
          return reviewJson([
            {
              path: "svc/a.ts",
              line: 2,
              severity: "warning",
              title: "Diff-only finding after head drift",
              body: "Observed from diff after PR head moved.",
            },
          ]);
        },
      };

      // Mismatched verifiedHeadSha invalidates checkoutValid.
      const stale = await produceReview(
        request(api, harness, callerDir, {
          agentic: true,
          checkoutValid: true,
          verifiedHeadSha: "a".repeat(40),
          verify: true,
        }),
      );
      expect(stale.inline).toHaveLength(1);
      expect(stale.workdir).toBeUndefined();
      expect(seen.length).toBeGreaterThanOrEqual(2);
      for (const ctx of seen) {
        expect(ctx.agentic).toBe(false);
        expect(ctx.workdir).not.toBe(callerDir);
        expect(ctx.hadCallerSecret).toBe(false);
        expect(existsSync(ctx.workdir)).toBe(false);
      }

      // Matching verifiedHeadSha preserves agentic checkout access.
      seen.length = 0;
      const fresh = await produceReview(
        request(api, harness, callerDir, {
          agentic: true,
          checkoutValid: true,
          verifiedHeadSha: "b".repeat(40),
          verify: false,
        }),
      );
      expect(fresh.inline).toHaveLength(1);
      expect(fresh.workdir).toBe(callerDir);
      expect(seen).toHaveLength(1);
      expect(seen[0]?.agentic).toBe(true);
      expect(seen[0]?.workdir).toBe(scopedDir);
    } finally {
      rmSync(callerDir, { recursive: true, force: true });
    }
  });

  it("rejects a reviewer dir that symlinks outside workdir before invoking the harness", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "loupe-dir-escape-root-"));
    const outside = mkdtempSync(join(tmpdir(), "loupe-dir-escape-out-"));
    symlinkSync(outside, join(workdir, "svc"));
    const api = fakeOctokit({
      files: [{ filename: "svc/a.ts", patch: "@@ -1 +1 @@\n-old\n+new" }],
    });
    const reviewSpy = vi.fn(async () => reviewJson([]));
    const harness: Harness = {
      name: "fake",
      credentialKeys: [],
      available: async () => true,
      review: reviewSpy,
    };
    try {
      await expect(
        produceReview(request(api, harness, workdir, { dirs: ["svc"] })),
      ).rejects.toThrow(/escapes the workspace root/);
      expect(reviewSpy).not.toHaveBeenCalled();
    } finally {
      rmSync(workdir, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("scope-cleared vs no-delta reviewer runs", () => {
  const self = "github-actions[bot]";
  const staleReviews = [
    {
      id: 777,
      state: "CHANGES_REQUESTED",
      user: { login: self },
      body: `<!-- loupe:review:code sha=${SHA_A} -->`,
    },
  ];
  const blockingSummary = [
    "## 🔍 Loupe · code · 🔴 1",
    encodeSummaryRow({
      verdict: "🔴 1",
      scope: "1 file",
      blockers: 1,
      unanchoredBlockers: 1,
      warnings: 0,
      nits: 0,
    }),
    encodeSummaryState({
      v: 1,
      reviewers: { code: { b: 1, u: 1 } },
      reviewIds: [777],
    }),
    `<!-- loupe:summary:code sha=${SHA_A} -->`,
  ].join("\n\n");

  it("scope-cleared sweeps this reviewer's threads, clears its standalone summary, and dismisses the stale review", async () => {
    const api = fakeOctokit({
      selfLogin: self,
      statefulWrites: true,
      threads: ["svc/a.ts"],
      priorSummaryBody: blockingSummary,
      staleReviews,
    });
    const { harness, contexts } = fakeHarness({ agentic: reviewJson([]) });
    const res = await runReview(
      request(api, harness, checkout(), { dirs: ["other"] }),
    );
    expect(contexts).toHaveLength(0);
    expect(res.scopeCleared).toBe(true);
    expect(res.reviewedHeadSha).toBe(SHA_B);
    expect(api.calls).toContain("resolve:thread:svc/a.ts");
    const cleared = String(
      api.issues.updateComment.mock.calls.at(-1)?.[0]?.body ?? "",
    );
    expect(cleared).toContain("<!-- loupe:stub:scope-cleared -->");
    expect(parseSummaryRow(cleared)).toMatchObject({
      notRun: true,
      blockers: 0,
      unanchoredBlockers: 0,
    });
    expect(api.calls).toContain("dismissReview:777");
  });

  it("whenChanged mismatch is scope-cleared too", async () => {
    const api = fakeOctokit({ selfLogin: self, threads: ["svc/a.ts"] });
    const { harness } = fakeHarness({ agentic: reviewJson([]) });
    const res = await runReview(
      request(api, harness, checkout(), { whenChanged: ["**/*.sql"] }),
    );
    expect(res.scopeCleared).toBe(true);
    expect(api.calls).toContain("resolve:thread:svc/a.ts");
  });

  it("never-triggered whenChanged reviewer stamps no baseline, so its first trigger runs a full review", async () => {
    const api = fakeOctokit({ selfLogin: self });
    const { harness, contexts } = fakeHarness({ agentic: reviewJson([]) });
    const res = await runReview(
      request(api, harness, checkout(), { whenChanged: ["**/*.sql"] }),
    );
    expect(contexts).toHaveLength(0);
    expect(res.resetBaseline).toBe(true);
    expect(api.issues.createComment).not.toHaveBeenCalled();
    expect(api.issues.updateComment).not.toHaveBeenCalled();

    const SHA_C = "c".repeat(40);
    const api2 = fakeOctokit({
      selfLogin: self,
      headSha: SHA_C,
      compare: ["svc/m.sql"],
      files: [
        ...prFiles,
        { filename: "svc/m.sql", patch: "@@ -0,0 +1 @@\n+x" },
      ],
    });
    const { harness: h2, contexts: c2 } = fakeHarness({
      agentic: reviewJson([]),
    });
    const res2 = await runReview(
      request(api2, h2, checkout(), { whenChanged: ["**/*.sql"] }),
    );
    expect(c2).toHaveLength(1);
    expect(res2.diagnostics.incremental).toBe("full");
  });

  it("whenChanged trigger removed then re-added runs a full review instead of a delta from the cleared head", async () => {
    // SHA_A: reviewer triggered and left a blocker. SHA_B: trigger removed.
    const api = fakeOctokit({
      selfLogin: self,
      statefulWrites: true,
      threads: ["svc/a.ts"],
      priorSummaryBody: blockingSummary,
      staleReviews,
    });
    const { harness } = fakeHarness({ agentic: reviewJson([]) });
    const res = await runReview(
      request(api, harness, checkout(), { whenChanged: ["**/*.sql"] }),
    );
    expect(res.scopeCleared).toBe(true);
    expect(res.resetBaseline).toBe(true);
    expect(res.reviewedHeadSha).toBe(SHA_B);
    expect(api.calls).toContain("resolve:thread:svc/a.ts");
    expect(api.calls).toContain("dismissReview:777");
    const cleared = String(
      api.issues.updateComment.mock.calls.at(-1)?.[0]?.body ?? "",
    );
    expect(parseSummaryRow(cleared)).toMatchObject({
      notRun: true,
      blockers: 0,
      unanchoredBlockers: 0,
    });

    // SHA_C: trigger re-added; svc/a.ts and svc/b.ts were edited before it.
    const SHA_C = "c".repeat(40);
    const api2 = fakeOctokit({
      selfLogin: self,
      headSha: SHA_C,
      priorSummaryBody: cleared,
      compare: ["svc/m.sql"],
      files: [
        ...prFiles,
        { filename: "svc/m.sql", patch: "@@ -0,0 +1 @@\n+x" },
      ],
    });
    const { harness: h2, contexts: c2 } = fakeHarness({
      agentic: reviewJson([]),
    });
    const res2 = await runReview(
      request(api2, h2, checkout(), { whenChanged: ["**/*.sql"] }),
    );
    expect(c2).toHaveLength(1);
    expect(res2.diagnostics.incremental).toBe("full");
    expect(api2.repos.compareCommits).not.toHaveBeenCalled();
  });

  it("scope-cleared never writes when the PR head moved", async () => {
    const api = fakeOctokit({
      selfLogin: self,
      threads: ["svc/a.ts"],
      priorSummaryBody: blockingSummary,
      staleReviews,
      closedAs: "moved",
    });
    const { harness } = fakeHarness({ agentic: reviewJson([]) });
    await runReview(request(api, harness, checkout(), { dirs: ["other"] }));
    expect(api.calls).not.toContain("resolve:thread:svc/a.ts");
    expect(api.calls).not.toContain("updateComment");
    expect(api.calls).not.toContain("dismissReview:777");
  });

  it("scope-cleared dry runs never write", async () => {
    const api = fakeOctokit({
      selfLogin: self,
      threads: ["svc/a.ts"],
      priorSummaryBody: blockingSummary,
      staleReviews,
    });
    const { harness } = fakeHarness({ agentic: reviewJson([]) });
    const res = await runReview(
      request(api, harness, checkout(), { dirs: ["other"], dryRun: true }),
    );
    expect(res.scopeCleared).toBe(true);
    expect(api.calls).toEqual([]);
  });

  it("truncated PR file list with a matching file never runs a clean full review: degraded, prior unanchored blockers kept, no dismissal", async () => {
    const api = fakeOctokit({
      selfLogin: self,
      threads: ["svc/a.ts"],
      priorSummaryBody: blockingSummary,
      compare: ["svc/a.ts"],
      staleReviews,
      changedFiles: 3500,
    });
    const { harness } = fakeHarness({ agentic: reviewJson([]) });
    const res = await runReview(request(api, harness, checkout()));
    expect(res.diagnostics.incremental).toBe("unknown");
    expect(isDegraded(res.diagnostics)).toBe(true);
    expect(res.scopeCleared).toBeUndefined();
    expect(api.calls).not.toContain("resolve:thread:svc/a.ts");
    expect(api.calls).not.toContain("dismissReview:777");
    const written = String(
      api.issues.updateComment.mock.calls.at(-1)?.[0]?.body ?? "",
    );
    expect(parseSummaryRow(written)?.unanchoredBlockers).toBe(1);
  });

  it("explicit --dir narrowing never scope-clears, sweeps, or dismisses (empty filtered scope)", async () => {
    const api = fakeOctokit({
      selfLogin: self,
      threads: ["svc/a.ts"],
      priorSummaryBody: blockingSummary,
      staleReviews,
    });
    const { harness, contexts } = fakeHarness({ agentic: reviewJson([]) });
    const res = await runReview(
      request(api, harness, checkout(), {
        dirs: ["docs"],
        scopeFiltered: true,
      }),
    );
    expect(contexts).toHaveLength(0);
    expect(res.scopeCleared).toBeUndefined();
    expect(api.calls).not.toContain("resolve:thread:svc/a.ts");
    expect(api.calls).not.toContain("dismissReview:777");
    const written = api.issues.updateComment.mock.calls.map((c) =>
      String(c?.[0]?.body ?? ""),
    );
    expect(written.some((b) => b.includes("loupe:stub:scope-cleared"))).toBe(
      false,
    );
  });

  it("explicit --dir narrowing with in-scope files keeps prior unanchored blockers and never dismisses", async () => {
    const api = fakeOctokit({
      selfLogin: self,
      threads: ["svc/a.ts"],
      priorSummaryBody: blockingSummary,
      staleReviews,
      compare: ["svc/a.ts"],
    });
    const { harness } = fakeHarness({ agentic: reviewJson([]) });
    const res = await runReview(
      request(api, harness, checkout(), {
        dirs: ["svc"],
        scopeFiltered: true,
        full: true,
      }),
    );
    expect(res.scopeCleared).toBeUndefined();
    expect(api.calls).not.toContain("dismissReview:777");
    // Scoped runs publish a separate marker-less comment and leave the
    // authoritative summary (and its prior unanchored blockers) untouched.
    expect(api.issues.updateComment).not.toHaveBeenCalled();
    expect(api.issues.createComment).toHaveBeenCalledTimes(1);
    const created = String(
      api.issues.createComment.mock.calls[0]?.[0]?.body ?? "",
    );
    expect(created).not.toContain("<!-- loupe:summary:");
  });

  it("no-delta keeps prior findings: no scope-cleared flag, no sweep of live threads, no dismissal", async () => {
    const api = fakeOctokit({
      selfLogin: self,
      threads: ["svc/a.ts"],
      priorSummaryBody: blockingSummary,
      compare: ["unrelated/file.ts"],
      staleReviews,
    });
    const { harness, contexts } = fakeHarness({ agentic: reviewJson([]) });
    const res = await runReview(request(api, harness, checkout()));
    expect(contexts).toHaveLength(0);
    expect(res.summary).toBe("No in-scope changes since the last review.");
    expect(res.scopeCleared).toBeUndefined();
    expect(res.reviewedHeadSha).toBeUndefined();
    expect(api.calls).not.toContain("resolve:thread:svc/a.ts");
    expect(api.calls).not.toContain("updateComment");
    expect(api.calls).not.toContain("dismissReview:777");
  });

  it("no-delta propagates clearedThreadIds when sweeping an unresolvable stranded thread", async () => {
    const api = fakeOctokit({
      selfLogin: self,
      priorSummaryBody: blockingSummary,
      compare: ["unrelated/file.ts"],
      staleReviews,
    });
    Object.assign(api.pulls, {
      createReplyForReviewComment: vi.fn(async () => ({ data: { id: 999 } })),
    });
    const baseGraphql = api.graphql.getMockImplementation();
    api.graphql.mockImplementation(
      async (query: string, vars?: Record<string, unknown>) => {
        if (query.includes("resolveReviewThread")) {
          throw Object.assign(
            new Error("Resource not accessible by integration"),
            { status: 403, errors: [{ type: "FORBIDDEN" }] },
          );
        }
        if (query.includes("reviewThreads(")) {
          return {
            repository: {
              pullRequest: {
                reviewThreads: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      id: "t-stranded-unresolvable",
                      path: "svc/deleted.ts",
                      line: 10,
                      originalLine: 10,
                      isResolved: false,
                      isOutdated: true,
                      resolvedBy: null,
                      viewerCanResolve: false,
                      comments: {
                        nodes: [
                          {
                            databaseId: 901,
                            body: `🔴 **Blocker** · \`code\`\n\nOld.\n\n<!-- loupe:code sha=${"1".repeat(40)} -->`,
                            url: "https://example.test/stranded",
                            author: { login: self },
                            replyTo: null,
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          };
        }
        return baseGraphql ? baseGraphql(query, vars) : {};
      },
    );
    const { harness } = fakeHarness({ agentic: reviewJson([]) });
    const res = await runReview(request(api, harness, checkout()));
    expect(res.summary).toBe("No in-scope changes since the last review.");
    expect(res.clearedThreadIds).toEqual(["t-stranded-unresolvable"]);
  });

  it("no-delta dismisses stale REQUEST_CHANGES when sweeping a resolvable stranded thread directly", async () => {
    const cleanPriorSummary = [
      "## 🔍 Loupe · code · ✅ 0",
      encodeSummaryRow({
        verdict: "✅ 0",
        scope: "1 file",
        blockers: 0,
        unanchoredBlockers: 0,
        warnings: 0,
        nits: 0,
      }),
      encodeSummaryState({
        v: 1,
        reviewers: { code: { b: 0, u: 0 } },
        reviewIds: [777],
      }),
      `<!-- loupe:summary:code sha=${SHA_A} -->`,
    ].join("\n\n");
    let resolved = false;
    const api = fakeOctokit({
      selfLogin: self,
      priorSummaryBody: cleanPriorSummary,
      compare: ["unrelated/file.ts"],
      staleReviews,
    });
    const baseGraphql = api.graphql.getMockImplementation();
    api.graphql.mockImplementation(
      async (query: string, vars?: Record<string, unknown>) => {
        if (query.includes("resolveReviewThread")) {
          resolved = true;
          return {
            resolveReviewThread: {
              thread: { id: vars?.threadId, isResolved: true },
            },
          };
        }
        if (query.includes("reviewThreads(")) {
          return {
            repository: {
              pullRequest: {
                reviewThreads: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      id: "t-stranded-resolvable",
                      path: "svc/deleted.ts",
                      line: 10,
                      originalLine: 10,
                      isResolved: resolved,
                      isOutdated: true,
                      resolvedBy: resolved ? { login: self } : null,
                      viewerCanResolve: true,
                      comments: {
                        nodes: [
                          {
                            databaseId: 902,
                            body: `🔴 **Blocker** · \`code\`\n\nOld.\n\n<!-- loupe:code sha=${"1".repeat(40)} -->`,
                            url: "https://example.test/stranded-resolvable",
                            author: { login: self },
                            replyTo: null,
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          };
        }
        return baseGraphql ? baseGraphql(query, vars) : {};
      },
    );
    const { harness } = fakeHarness({ agentic: reviewJson([]) });
    const res = await runReview(request(api, harness, checkout()));
    expect(res.summary).toBe("No in-scope changes since the last review.");
    expect(res.clearedThreadIds).toBeUndefined();
    expect(res.sweptStranded).toBe(true);
    expect(resolved).toBe(true);
    expect(api.calls).toContain("dismissReview:777");
  });

  it("no-delta skips stranded thread sweep when the PR head moved past a stale prefetchedPull", async () => {
    const movedHead = "c".repeat(40);
    const api = fakeOctokit({
      selfLogin: self,
      headSha: movedHead,
      threads: ["svc/deleted.ts"],
      priorSummaryBody: blockingSummary,
      compare: ["unrelated/file.ts"],
      staleReviews,
    });
    const { harness } = fakeHarness({ agentic: reviewJson([]) });
    const res = await runReview(
      request(api, harness, checkout(), {
        prefetchedPull: {
          title: "feat: stale snapshot",
          description: "",
          baseSha: "0".repeat(40),
          headSha: SHA_B,
          files: prFiles.map((f) => ({
            path: f.filename,
            status: "modified" as const,
            additions: 1,
            deletions: 0,
            patch: f.patch,
          })),
          headPaths: new Set(prFiles.map((f) => f.filename)),
          filesTruncated: false,
        },
      }),
    );
    expect(res.summary).toBe("No in-scope changes since the last review.");
    expect(res.sweptStranded).toBeUndefined();
    expect(res.clearedThreadIds).toBeUndefined();
    expect(api.calls).not.toContain("resolve:thread:svc/deleted.ts");
    expect(api.calls).not.toContain("dismissReview:777");
  });

  it("falls back to a non-author panel verifier on majority findings and concerns when explicit verifyModel fails or returns invalid output", async () => {
    for (const primaryFailure of ["throw", "invalid"] as const) {
      const verifyModelsCalled: Array<string | undefined> = [];
      const api = fakeOctokit({});
      const harness: Harness = {
        name: "whip",
        credentialKeys: [],
        available: async () => true,
        review: async (ctx) => {
          if (
            ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
          ) {
            verifyModelsCalled.push(ctx.model);
            if (ctx.model === "google/gemini-3-pro") {
              if (primaryFailure === "throw") {
                throw new Error("explicit majority verifier unavailable");
              }
              return "";
            }
            // Fallback verifier confirms finding 0 (calibrating blocker -> warning),
            // rejects finding 1, confirms concern 2, and rejects concern 3.
            return JSON.stringify({
              verdicts: [
                {
                  index: 0,
                  real: true,
                  severity: "warning",
                  reason: "Confirmed warning",
                },
                {
                  index: 1,
                  real: false,
                  reason: "False positive finding",
                },
                {
                  index: 2,
                  real: true,
                  reason: "Confirmed concern",
                },
                {
                  index: 3,
                  real: false,
                  reason: "False positive concern",
                },
              ],
            });
          }
          // OpenAI and Anthropic agree on 2 majority findings + 2 concerns;
          // DeepSeek is a non-author leg on a third family.
          const sharedFindings = [
            {
              path: "svc/a.ts",
              line: 2,
              severity: "blocker" as const,
              title: "Unchecked boundary value",
              body: "Input boundary is not validated before indexing.",
            },
            {
              path: "svc/a.ts",
              line: 2,
              severity: "warning" as const,
              title: "Spurious cache warning",
              body: "Cache lookup may return null on cold boot.",
            },
          ];
          const sharedConcerns = [
            {
              title: "Missing rollback path",
              severity: "warning" as const,
              detail: "Migration leaves partial state if step 2 fails.",
            },
            {
              title: "Spurious architecture concern",
              severity: "warning" as const,
              detail: "Config loader runs synchronously on startup.",
            },
          ];
          if (
            ctx.model === "openai/gpt-5.4" ||
            ctx.model === "anthropic/claude-opus-4-6"
          ) {
            return JSON.stringify({
              summary: "Found issues.",
              findings: sharedFindings,
              concerns: ctx.model === "openai/gpt-5.4" ? sharedConcerns : [],
              highlights: [],
              checked: [],
            });
          }
          return reviewJson([]);
        },
      };

      const produced = await produceReview(
        request(api, harness, checkout(), {
          verifyModel: "google/gemini-3-pro",
          ensembleModels: [
            "openai/gpt-5.4",
            "deepseek/deepseek-r1",
            "anthropic/claude-opus-4-6",
          ],
        }),
      );

      // Primary verifier ran attempt 1 + shard retry, then fell back once to non-author leg.
      expect(verifyModelsCalled, primaryFailure).toEqual([
        "google/gemini-3-pro",
        "google/gemini-3-pro",
        "deepseek/deepseek-r1",
      ]);
      expect(produced.diagnostics.verify, primaryFailure).toBe("passed");
      expect(produced.diagnostics.degradedLegs, primaryFailure).toEqual([]);
      expect(isDegraded(produced.diagnostics), primaryFailure).toBe(false);
      // Rejected finding and rejected concern must be dropped (not kept by fail-open).
      expect(produced.inline, primaryFailure).toHaveLength(1);
      expect(produced.inline[0]?.title, primaryFailure).toBe(
        "Unchecked boundary value",
      );
      expect(produced.inline[0]?.severity, primaryFailure).toBe("warning");
      expect(produced.inline[0]?.verifiedBy, primaryFailure).toBe(
        "deepseek/deepseek-r1",
      );
      expect(produced.review.concerns, primaryFailure).toHaveLength(1);
      expect(produced.review.concerns[0]?.title, primaryFailure).toBe(
        "Missing rollback path",
      );
      expect(produced.diagnostics.verifyModels, primaryFailure).toEqual([
        "deepseek/deepseek-r1",
      ]);
    }
  });

  it("degrades and fails open when majority fallback verifier also fails, and never re-runs excluded defaultVerifier when no other leg exists", async () => {
    // 1. Both primary and fallback majority verifiers fail -> fail open, degraded, both recorded.
    const bothCalled: Array<string | undefined> = [];
    const api1 = fakeOctokit({});
    const bothFailHarness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          bothCalled.push(ctx.model);
          throw new Error(`verify failed on ${ctx.model}`);
        }
        return reviewJson([
          {
            path: "svc/a.ts",
            line: 2,
            severity: "warning",
            title: "Shared majority warning",
            body: "Handler omits error propagation on async write.",
          },
        ]);
      },
    };
    const bothFailed = await produceReview(
      request(api1, bothFailHarness, checkout(), {
        verifyModel: "google/gemini-3-pro",
        ensembleModels: [
          "openai/gpt-5.4",
          "anthropic/claude-opus-4-6",
          "deepseek/deepseek-r1",
        ],
      }),
    );
    expect(bothCalled).toEqual([
      "google/gemini-3-pro",
      "google/gemini-3-pro",
      "anthropic/claude-opus-4-6",
      "anthropic/claude-opus-4-6",
    ]);
    expect(bothFailed.diagnostics.verify).toBe("failed");
    expect(isDegraded(bothFailed.diagnostics)).toBe(true);
    expect(bothFailed.diagnostics.degradedLegs).toEqual(
      expect.arrayContaining([
        "verify:google/gemini-3-pro",
        "verify:anthropic/claude-opus-4-6",
      ]),
    );
    expect(bothFailed.inline).toHaveLength(1);

    // 2. Regression for pickNonAuthorVerifier excluded-default bug:
    // When every surviving ensemble leg matches the excluded verifyModel (so
    // candidateLegs is empty after filtering excludeTarget), majority fallback
    // must NOT re-run defaultVerifier.
    const excludedDefaultVerifyCalls: Array<string | undefined> = [];
    const api2 = fakeOctokit({});
    const excludedDefaultHarness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          excludedDefaultVerifyCalls.push(ctx.model);
          throw new Error("verifier failed");
        }
        return reviewJson([
          {
            path: "svc/a.ts",
            line: 2,
            severity: "warning",
            title: "Same-model consensus finding",
            body: "State update races with concurrent close.",
          },
        ]);
      },
    };
    const excludedDefault = await produceReview(
      request(api2, excludedDefaultHarness, checkout(), {
        verifyModel: "openai/gpt-5.4",
        ensembleModels: [
          { model: "openai/gpt-5.4", reasoning: "high" },
          { model: "openai/gpt-5.4", reasoning: "medium" },
        ],
      }),
    );
    // Strictly 2 verify calls (primary attempt + 1 shard retry), zero duplicate fallback call.
    expect(excludedDefaultVerifyCalls).toEqual([
      "openai/gpt-5.4",
      "openai/gpt-5.4",
    ]);
    expect(excludedDefault.diagnostics.verify).toBe("failed");
    expect(excludedDefault.diagnostics.degradedLegs).toEqual([
      "verify:openai/gpt-5.4",
    ]);
    expect(excludedDefault.inline).toHaveLength(1);

    // 3. Same excluded-default check for a sole-survivor concern when the other leg died.
    const soleSurvivorVerifyCalls: Array<string | undefined> = [];
    const api3 = fakeOctokit({});
    const soleSurvivorHarness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          soleSurvivorVerifyCalls.push(ctx.model);
          throw new Error("verifier failed");
        }
        if (ctx.model === "anthropic/claude-opus-4-6") {
          throw new HarnessError("quota exceeded", "quota", 402);
        }
        return JSON.stringify({
          summary: "Concern found.",
          findings: [],
          concerns: [
            {
              title: "Sole survivor concern",
              severity: "warning",
              detail: "Retry loop lacks jitter.",
            },
          ],
          highlights: [],
          checked: [],
        });
      },
    };
    const soleSurvivor = await produceReview(
      request(api3, soleSurvivorHarness, checkout(), {
        verifyModel: "openai/gpt-5.4",
        ensembleModels: ["openai/gpt-5.4", "anthropic/claude-opus-4-6"],
      }),
    );
    expect(soleSurvivorVerifyCalls).toEqual([
      "openai/gpt-5.4",
      "openai/gpt-5.4",
    ]);
    expect(soleSurvivor.diagnostics.verify).toBe("failed");
    expect(soleSurvivor.diagnostics.degradedLegs).toEqual(
      expect.arrayContaining([
        "anthropic/claude-opus-4-6",
        "verify:openai/gpt-5.4",
      ]),
    );
    expect(soleSurvivor.review.concerns).toHaveLength(1);
  });

  it("stepDownReasoningForTimeout lowers xhigh/high/medium to low without raising lower levels", () => {
    expect(stepDownReasoningForTimeout("xhigh")).toBe("low");
    expect(stepDownReasoningForTimeout("high")).toBe("low");
    expect(stepDownReasoningForTimeout("medium")).toBe("low");
    expect(stepDownReasoningForTimeout("low")).toBe("low");
    expect(stepDownReasoningForTimeout("minimal")).toBe("minimal");
    expect(stepDownReasoningForTimeout("none")).toBe("none");
    expect(stepDownReasoningForTimeout(undefined)).toBeUndefined();
  });

  it("steps down reasoning on timeout headless fallback and timeout verify-shard retry without altering non-timeout retries", async () => {
    // 1. Headless fallback after timeout lowers high -> low, preserves low/undefined,
    //    and keeps high unchanged after a non-timeout error.
    for (const tc of [
      {
        label: "timeout high -> low",
        err: new HarnessError("timed out", "timeout"),
        reasoning: "high" as const,
        expectedFallback: "low" as const,
      },
      {
        label: "timeout medium -> low",
        err: new HarnessError("timed out", "timeout"),
        reasoning: "medium" as const,
        expectedFallback: "low" as const,
      },
      {
        label: "timeout low stays low",
        err: new HarnessError("timed out", "timeout"),
        reasoning: "low" as const,
        expectedFallback: "low" as const,
      },
      {
        label: "timeout undefined stays undefined",
        err: new HarnessError("timed out", "timeout"),
        reasoning: undefined,
        expectedFallback: undefined,
      },
      {
        label: "non-timeout high stays high",
        err: new HarnessError("max turns reached", "unknown"),
        reasoning: "high" as const,
        expectedFallback: "high" as const,
      },
    ]) {
      const seen: Array<{
        agentic: boolean | undefined;
        reasoning: string | undefined;
        systemPrompt: string;
      }> = [];
      const api = fakeOctokit({});
      const harness: Harness = {
        name: "whip",
        credentialKeys: [],
        available: async () => true,
        review: async (ctx) => {
          seen.push({
            agentic: ctx.agentic,
            reasoning: ctx.reasoning,
            systemPrompt: ctx.systemPrompt,
          });
          if (ctx.agentic) throw tc.err;
          return reviewJson([]);
        },
      };
      await produceReview(
        request(api, harness, checkout(), {
          agentic: true,
          verify: false,
          reasoning: tc.reasoning,
        }),
      );
      expect(
        seen.map(({ agentic, reasoning }) => ({ agentic, reasoning })),
        tc.label,
      ).toEqual([
        { agentic: true, reasoning: tc.reasoning },
        { agentic: false, reasoning: tc.expectedFallback },
      ]);
      if (tc.expectedFallback !== undefined) {
        expect(seen[1]?.systemPrompt, `${tc.label} systemPrompt`).toContain(
          `Reasoning effort: ${tc.expectedFallback}.`,
        );
      }
    }

    // 2. Verify-shard retry after timeout lowers high -> low, while non-timeout retry keeps high.
    for (const tc of [
      {
        label: "verify timeout high -> low",
        err: new HarnessError("verify timed out", "timeout"),
        verifyReasoning: "high" as const,
        expectedRetry: "low" as const,
      },
      {
        label: "verify timeout low stays low",
        err: new HarnessError("verify timed out", "timeout"),
        verifyReasoning: "low" as const,
        expectedRetry: "low" as const,
      },
      {
        label: "verify non-timeout high stays high",
        err: new Error("503 backend reset"),
        verifyReasoning: "high" as const,
        expectedRetry: "high" as const,
      },
    ]) {
      const verifyReasonings: Array<string | undefined> = [];
      let verifyAttempts = 0;
      const api = fakeOctokit({});
      const harness: Harness = {
        name: "whip",
        credentialKeys: [],
        available: async () => true,
        review: async (ctx) => {
          if (
            ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
          ) {
            verifyReasonings.push(ctx.reasoning);
            verifyAttempts += 1;
            if (verifyAttempts === 1) throw tc.err;
            return JSON.stringify({
              verdicts: [{ index: 0, real: true, reason: "confirmed" }],
            });
          }
          return reviewJson([
            {
              path: "svc/a.ts",
              line: 2,
              severity: "warning",
              title: "Retry reasoning check",
              body: "Missing null check before dereferencing response.",
            },
          ]);
        },
      };
      const produced = await produceReview(
        request(api, harness, checkout(), {
          verify: true,
          verifyReasoning: tc.verifyReasoning,
        }),
      );
      expect(produced.diagnostics.verify, tc.label).toBe("passed");
      expect(verifyReasonings, tc.label).toEqual([
        tc.verifyReasoning,
        tc.expectedRetry,
      ]);
    }
  });

  it("isolates cacheKeys across concurrent majority fallback batches targeting the same verifier model", async () => {
    const fallbackCacheKeys: string[] = [];
    const api = fakeOctokit({});
    const findingOA = {
      path: "svc/a.ts",
      line: 2,
      severity: "warning" as const,
      title: "OA consensus issue",
      body: "Missing validation before parsing request header.",
    };
    const findingOG = {
      path: "svc/a.ts",
      line: 2,
      severity: "blocker" as const,
      title: "OG consensus issue",
      body: "Auth check is bypassed on empty bearer token.",
    };
    const harness: Harness = {
      name: "pi",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        if (
          ctx.systemPrompt.startsWith("You are a strict reviewer verifying")
        ) {
          if (
            ctx.model === "google/gemini-2.5-pro" ||
            ctx.model === "anthropic/claude-opus-4-6"
          ) {
            throw new Error(`primary verifier ${ctx.model} unavailable`);
          }
          if (ctx.model === "deepseek/deepseek-r1" && ctx.cacheKey) {
            fallbackCacheKeys.push(ctx.cacheKey);
          }
          return JSON.stringify({
            verdicts: [{ index: 0, real: true, reason: "confirmed" }],
          });
        }
        // Five-model panel (majority >= 3): findingOA is authored by OpenAI,
        // Anthropic, and Mistral (primary verifier Google), findingOG by OpenAI,
        // Google, and Mistral (primary verifier Anthropic). Both primaries fail
        // and fall back concurrently to non-author DeepSeek.
        if (
          ctx.model === "openai/gpt-5.4" ||
          ctx.model === "mistral/mistral-large"
        ) {
          return reviewJson([findingOA, findingOG]);
        }
        if (ctx.model === "anthropic/claude-opus-4-6") {
          return reviewJson([findingOA]);
        }
        if (ctx.model === "google/gemini-2.5-pro") {
          return reviewJson([findingOG]);
        }
        return reviewJson([]);
      },
    };

    const produced = await produceReview(
      request(api, harness, checkout(), {
        ensembleModels: [
          "openai/gpt-5.4",
          "anthropic/claude-opus-4-6",
          "google/gemini-2.5-pro",
          "mistral/mistral-large",
          "deepseek/deepseek-r1",
        ],
      }),
    );

    expect(produced.diagnostics.verify).toBe("passed");
    expect(produced.inline).toHaveLength(2);
    expect(fallbackCacheKeys).toHaveLength(2);
    expect(new Set(fallbackCacheKeys).size).toBe(2);
    expect(
      fallbackCacheKeys.some((k) =>
        k.includes("majority-fallback/pi/leg:pi:google/gemini-2.5-pro:"),
      ),
    ).toBe(true);
    expect(
      fallbackCacheKeys.some((k) =>
        k.includes("majority-fallback/pi/leg:pi:anthropic/claude-opus-4-6:"),
      ),
    ).toBe(true);
  });

  it("skips JSON repair and falls back to headless diff review when agentic output is only leaked tool-call markup", async () => {
    const api = fakeOctokit({});
    const phases: string[] = [];
    const warns: string[] = [];
    const harness: Harness = {
      name: "whip",
      credentialKeys: [],
      available: async () => true,
      review: async (ctx) => {
        phases.push(ctx.phase ?? "");
        if (ctx.agentic) {
          return "<tool_call>bash<arg_key>command</arg_key><arg_value>rg foo src/</arg_value>";
        }
        return reviewJson([
          {
            path: "svc/a.ts",
            line: 2,
            severity: "warning",
            body: "fallback caught real issue",
          },
        ]);
      },
    };
    const spyLogger = {
      ...logger,
      warn: (msg: string) => {
        warns.push(msg);
      },
    };
    const res = await produceReview(
      request(api, harness, checkout(), {
        agentic: true,
        verify: false,
        logger: spyLogger,
      }),
    );
    expect(phases).toEqual(["primary", "fallback"]);
    expect(res.diagnostics.mode).toBe("fallback");
    expect(res.inline).toHaveLength(1);
    expect(
      warns.some((m) =>
        m.includes("emitted raw tool-call markup instead of review output"),
      ),
    ).toBe(true);
  });

  it("fails fast without headless fallback when a provider returns HTTP 422 budget_exceeded", async () => {
    const api = fakeOctokit({});
    let calls = 0;
    const harness: Harness = {
      name: "pi",
      credentialKeys: [],
      available: async () => true,
      review: async () => {
        calls += 1;
        const msg =
          '422: {"message":"Budget has been exceeded! Key=test-key Current cost: 2000.45, Max budget: 2000.0","type":"budget_exceeded","param":null,"code":"422"}';
        throw new HarnessError(msg, classifyHarnessError(msg), 422);
      },
    };
    await expect(
      produceReview(
        request(api, harness, checkout(), {
          agentic: true,
          verify: false,
        }),
      ),
    ).rejects.toMatchObject({ kind: "quota" });
    expect(calls).toBe(1);
  });

  it("maps findings reported with sanitizePromptPath-escaped filenames back to the real PR path", async () => {
    const weirdPath = "svc/weird\nname.ts";
    const escapedPath = "svc/weird\\nname.ts";
    const api = fakeOctokit({
      files: [{ filename: weirdPath, patch: patchA }],
    });
    const { harness } = fakeHarness({
      agentic: reviewJson([
        {
          path: escapedPath,
          line: 2,
          severity: "warning",
          body: "caught bug on file with newline in name",
        },
      ]),
    });

    const res = await produceReview(
      request(api, harness, checkout(), {
        agentic: true,
        verify: false,
      }),
    );

    expect(res.diagnostics.outOfScopeDropped).toBe(0);
    expect(res.inline).toHaveLength(1);
    expect(res.inline[0]?.path).toBe(weirdPath);
    expect(res.inline[0]?.line).toBe(2);
  });

  it("does not remap a literal-backslash context file path onto a newline focus file on incremental runs", async () => {
    const newlineFocusPath = "svc/weird\nname.ts";
    const literalContextPath = "svc/weird\\nname.ts";
    const api = fakeOctokit({
      priorSummarySha: SHA_A,
      compare: [newlineFocusPath],
      files: [
        { filename: newlineFocusPath, patch: patchA },
        { filename: literalContextPath, patch: patchA },
      ],
    });
    const { harness } = fakeHarness({
      agentic: reviewJson([
        {
          path: literalContextPath,
          line: 2,
          severity: "warning",
          body: "finding on literal-backslash context file (raw spelling)",
        },
        {
          path: "svc/weird\\\\nname.ts",
          line: 2,
          severity: "warning",
          body: "finding on literal-backslash context file (escaped display spelling)",
        },
      ]),
    });

    const res = await produceReview(
      request(api, harness, checkout(), {
        agentic: true,
        verify: false,
      }),
    );

    expect(res.inline).toHaveLength(0);
    expect(res.diagnostics.outOfScopeDropped).toBe(2);
  });

  it("does not silently skip review when a force-push rollback returns compare status behind with empty files", async () => {
    const api = fakeOctokit({
      priorSummarySha: SHA_A,
      files: [{ filename: "svc/a.ts", patch: patchA }],
      compare: [],
      compareStatus: "behind",
    });
    const reviewSpy = vi.fn(async () =>
      reviewJson([
        {
          path: "svc/a.ts",
          line: 2,
          severity: "blocker",
          title: "Reintroduced auth bypass",
          body: "Force-push rollback restored the missing auth guard.",
        },
      ]),
    );
    const harness: Harness = {
      name: "pi",
      credentialKeys: [],
      available: async () => true,
      review: reviewSpy,
    };

    const res = await produceReview(
      request(api, harness, checkout(), {
        checkoutValid: false,
        agentic: false,
        verify: false,
      }),
    );

    expect(reviewSpy).toHaveBeenCalledTimes(1);
    expect(res.inline).toHaveLength(1);
    expect(res.inline[0]?.title).toBe("Reintroduced auth bypass");
  });

  it.each(["batch1-first", "batch2-first"] as const)(
    "tracks resolved models per concurrent headless fallback batch without manufacturing fake consensus (%s)",
    async (completionOrder) => {
      const bigBodyA = Array.from(
        { length: 420 },
        (_, i) => `+export const a${i} = "${"x".repeat(250)}";`,
      ).join("\n");
      const bigBodyB = Array.from(
        { length: 420 },
        (_, i) => `+export const b${i} = "${"y".repeat(250)}";`,
      ).join("\n");
      const api = fakeOctokit({
        files: [
          {
            filename: "svc/a.ts",
            patch: `@@ -0,0 +1,420 @@\n${bigBodyA}`,
          },
          {
            filename: "svc/b.ts",
            patch: `@@ -0,0 +1,420 @@\n${bigBodyB}`,
          },
        ],
      });

      const sharedFinding = {
        path: "svc/a.ts",
        line: 2,
        severity: "blocker" as const,
        title: "Missing tenant isolation check",
        body: "Handler reads tenant record without checking caller org.",
      };
      const legBOnlyFinding = {
        path: "svc/b.ts",
        line: 2,
        severity: "warning" as const,
        title: "Unbounded retry loop",
        body: "Loop retries indefinitely without backoff.",
      };

      const fallbackPhases: string[] = [];
      const harness: Harness = {
        name: "pi",
        credentialKeys: [],
        available: async () => true,
        review: async (ctx) => {
          if (ctx.model === "openai/gpt-5.4") {
            ctx.onResolvedModel?.("openai/gpt-5.4");
            return reviewJson([sharedFinding]);
          }
          // Leg B (anthropic/claude-opus-4-6) fails agentic primary and falls back to 2 concurrent headless batches.
          if (ctx.agentic) {
            throw new Error("agentic turn failure");
          }
          fallbackPhases.push(ctx.phase ?? "");
          const isBatch1 = ctx.phase?.includes("/b1:");
          if (isBatch1) {
            if (completionOrder === "batch2-first") {
              await new Promise((r) => setTimeout(r, 40));
            }
            // Batch 1 (covering svc/a.ts) failed over to openai/gpt-5.4.
            ctx.onResolvedModel?.("openai/gpt-5.4");
            return reviewJson([sharedFinding]);
          }
          if (completionOrder === "batch1-first") {
            await new Promise((r) => setTimeout(r, 40));
          }
          // Batch 2 (covering svc/b.ts) succeeded on anthropic/claude-opus-4-6.
          ctx.onResolvedModel?.("anthropic/claude-opus-4-6");
          return reviewJson([legBOnlyFinding]);
        },
      };

      const produced = await produceReview(
        request(api, harness, checkout(), {
          agentic: true,
          verify: false,
          sharding: false,
          ensembleModels: ["openai/gpt-5.4", "anthropic/claude-opus-4-6"],
        }),
      );

      expect(fallbackPhases).toHaveLength(2);
      expect(fallbackPhases.some((p) => p.includes("/b1:"))).toBe(true);
      expect(fallbackPhases.some((p) => p.includes("/b2:"))).toBe(true);

      // Batch 1 fell back to openai/gpt-5.4, so svc/a.ts has only 1 unique voter (openai/gpt-5.4) and MUST NOT confirm.
      expect(produced.inline).toHaveLength(0);
      const aFinding = produced.uncertain.find((f) => f.path === "svc/a.ts");
      const bFinding = produced.uncertain.find((f) => f.path === "svc/b.ts");
      expect(aFinding?.model).toBe("openai/gpt-5.4");
      expect(aFinding?.consensus?.agreedModels).toEqual(["openai/gpt-5.4"]);
      expect(aFinding?.consensus?.agreement).toBe(0.5);
      expect(bFinding?.model).toBe("anthropic/claude-opus-4-6");
      expect(bFinding?.consensus?.agreedModels).toEqual([
        "anthropic/claude-opus-4-6",
      ]);
      expect(bFinding?.consensus?.agreement).toBe(0.5);
    },
  );
});

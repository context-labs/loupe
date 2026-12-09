import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";

import {
  buildScorecard,
  collectChurnHotspots,
  collectLocalDiff,
  DEFAULT_HOTSPOTS_SINCE_DAYS,
  harvestPullRequestOutcomes,
  listLoupeThreads,
  makeOctokit,
  renderScorecardMarkdown,
  runLocalReview,
  type CollectHotspotsOptions,
  type FileHotspot,
  type Finding,
  type HarvestOptions,
  type HarvestedPrSummary,
  type ListLoupeThreadsOptions,
  type LocalDiffContext,
  type LocalDiffOptions,
  type LocalReviewRequest,
  type LoupeThread,
  type PullRef,
  type ReviewResult,
  type ScorecardReport,
} from "@loupe/core";
import type { CredentialProvider } from "@loupe/credentials";
import type { Harness, WhipConfig } from "@loupe/harness";
import type { Logger } from "@loupe/logger";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type {
  Transport,
  TransportSendOptions,
} from "@modelcontextprotocol/sdk/shared/transport.js";
import type {
  CallToolResult,
  JSONRPCMessage,
  MessageExtraInfo,
} from "@modelcontextprotocol/sdk/types.js";
import type { Octokit } from "@octokit/rest";
import { z } from "zod";

import { resolveProviders } from "./config";
import { loadReviewers, loadSettings } from "./reviewers";
import { resolveEnsembleAndVerifyHarnesses, resolveHarness } from "./run";

function readPackageVersion(): string {
  try {
    const pkgUrl = new URL("../package.json", import.meta.url);
    const parsed = JSON.parse(readFileSync(pkgUrl, "utf8")) as {
      version?: unknown;
    };
    if (typeof parsed.version === "string" && parsed.version.length > 0) {
      return parsed.version;
    }
  } catch {
    // Fall through to default when package metadata is unavailable.
  }
  return "0.0.0";
}

export const LOUPE_MCP_SERVER_INFO = {
  name: "loupe",
  version: readPackageVersion(),
} as const;

const DEFAULT_CONVENTION_PATHS = [
  "CLAUDE.md",
  "AGENTS.md",
  ".loupe.md",
  "CONTRIBUTING.md",
] as const;
const DEFAULT_HARNESS = "whip";
const DEFAULT_MODEL = "moonshotai/kimi-k3.1-pro";
const DEFAULT_SCORECARD_LIMIT = 50;
const GIT_TIMEOUT_MS = 15_000;

export type LoupeMcpDeps = {
  readonly logger?: Logger;
  readonly resolveToken?: () => string;
  readonly makeOctokit?: (token: string, logger: Logger) => Octokit;
  readonly collectLocalDiff?: (
    workdir: string,
    opts?: LocalDiffOptions,
  ) => LocalDiffContext;
  readonly resolveHarness?: (input: {
    readonly harnessName: string;
    readonly providers: readonly CredentialProvider[];
    readonly whipConfig?: WhipConfig;
    readonly logger: Logger;
  }) => Promise<{ harness: Harness; harnessEnv: Record<string, string> }>;
  readonly runLocalReview?: (req: LocalReviewRequest) => Promise<ReviewResult>;
  readonly listLoupeThreads?: (
    octokit: Octokit,
    ref: PullRef,
    opts?: ListLoupeThreadsOptions,
  ) => Promise<LoupeThread[]>;
  readonly harvestPullRequestOutcomes?: (
    octokit: Octokit,
    opts: HarvestOptions,
  ) => Promise<HarvestedPrSummary[]>;
  readonly buildScorecard?: (
    prs: readonly HarvestedPrSummary[],
    options?: {
      readonly repository?: string;
      readonly generatedAt?: string;
    },
  ) => ScorecardReport;
  readonly renderScorecardMarkdown?: (report: ScorecardReport) => string;
  readonly collectChurnHotspots?: (
    opts: CollectHotspotsOptions,
  ) => Promise<FileHotspot[]>;
  readonly detectChangedFiles?: (workdir: string) => string[];
  /**
   * Operator-configured allow-list of GitHub repositories (`owner/repo`) that
   * `loupe_list_threads` and `loupe_scorecard` may query. When omitted, falls
   * back to `LOUPE_MCP_ALLOWED_REPOS`, and otherwise binds automatically to
   * the startup workspace's GitHub `origin` remote (failing closed when none
   * is detected).
   */
  readonly allowedRepos?: readonly string[];
  /**
   * Optional override for detecting the startup workspace repository
   * (`owner/repo`) from a local directory. Defaults to inspecting the git
   * `origin` remote.
   */
  readonly detectWorkspaceRepo?: (workdir: string) => string | undefined;
};

export type RunLoupeMcpStdioDeps = LoupeMcpDeps & {
  readonly input?: Readable;
  readonly output?: Writable;
  readonly stderr?: NodeJS.WritableStream;
};

/** Stderr-only logger so MCP stdio output never receives non-protocol text. */
export function createMcpStderrLogger(
  stderr: NodeJS.WritableStream = process.stderr,
): Logger {
  const verbose = process.env.LOG_LEVEL?.toLowerCase() === "debug";
  const write = (
    level: string,
    message: string,
    props?: Record<string, unknown>,
  ): void => {
    const extra =
      props && Object.keys(props).length > 0 ? ` ${JSON.stringify(props)}` : "";
    stderr.write(`[loupe-mcp:${level}] ${message}${extra}\n`);
  };
  const logger: Logger = {
    debug: (m, p) => {
      if (verbose) write("debug", m, p);
    },
    info: (m, p) => {
      if (verbose) write("info", m, p);
    },
    warn: (m, p) => write("warn", m, p),
    error: (m, p) => write("error", m, p),
    child: () => logger,
  };
  return logger;
}

function defaultResolveToken(): string {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  if (process.env.GH_TOKEN) return process.env.GH_TOKEN;
  const res = spawnSync("gh", ["auth", "token"], { encoding: "utf8" });
  const token = res.status === 0 ? res.stdout.trim() : "";
  if (!token) {
    throw new Error(
      "No GitHub token found: set GITHUB_TOKEN or GH_TOKEN, or run `gh auth login`.",
    );
  }
  return token;
}

const GITHUB_SEGMENT_RE = /^[A-Za-z0-9_.-]+$/;

function isValidGitHubSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment !== "." &&
    segment !== ".." &&
    GITHUB_SEGMENT_RE.test(segment)
  );
}

function tryParsePrRef(input: string): {
  readonly owner: string;
  readonly repo: string;
  readonly pullNumber: number;
} | null {
  const trimmed = input.trim();
  const match =
    /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)(?:\/(?:files|commits|checks))?\/?$/.exec(
      trimmed,
    ) ?? /^([^/\s]+)\/([^#\s]+)#(\d+)$/.exec(trimmed);
  const [, owner, repo, num] = match ?? [];
  if (
    owner &&
    repo &&
    num &&
    isValidGitHubSegment(owner) &&
    isValidGitHubSegment(repo)
  ) {
    const pullNumber = Number(num);
    if (Number.isInteger(pullNumber) && pullNumber > 0) {
      return { owner, repo, pullNumber };
    }
  }
  return null;
}

function parsePrRef(input: string): {
  readonly owner: string;
  readonly repo: string;
  readonly pullNumber: number;
} {
  const parsed = tryParsePrRef(input);
  if (!parsed) {
    throw new Error(
      `Invalid PR reference "${input}". Expected owner/repo#123 or a GitHub PR URL.`,
    );
  }
  return parsed;
}

function tryParseRepoRef(input: string): {
  readonly owner: string;
  readonly repo: string;
} | null {
  const cleaned = input
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/, "");
  const match =
    /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)$/.exec(cleaned) ??
    /^([^/\s]+)\/([^/\s]+)$/.exec(cleaned);
  const [, owner, repo] = match ?? [];
  if (
    owner &&
    repo &&
    isValidGitHubSegment(owner) &&
    isValidGitHubSegment(repo)
  ) {
    return { owner, repo };
  }
  return null;
}

function parseRepoRef(input: string): {
  readonly owner: string;
  readonly repo: string;
} {
  const parsed = tryParseRepoRef(input);
  if (!parsed) {
    throw new Error(
      `Invalid repository "${input}". Expected owner/repo or a GitHub repository URL.`,
    );
  }
  return parsed;
}

/**
 * Extract normalized `owner/repo` from a GitHub git remote URL (HTTPS,
 * `ssh://`, or SCP-style `git@github.com:owner/repo.git`). Returns `null`
 * for non-GitHub or malformed remotes.
 */
export function parseGitHubRemoteUrl(
  rawUrl: string,
): { readonly owner: string; readonly repo: string } | null {
  const cleaned = rawUrl
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/, "");
  const match =
    /^https:\/\/(?:[^/@\s]+@)?github\.com\/([^/\s]+)\/([^/\s]+)$/.exec(
      cleaned,
    ) ??
    /^ssh:\/\/(?:[^/@\s]+@)?github\.com(?::\d+)?\/([^/\s]+)\/([^/\s]+)$/.exec(
      cleaned,
    ) ??
    /^git@github\.com:([^/\s]+)\/([^/\s]+)$/.exec(cleaned);
  const [, owner, repo] = match ?? [];
  if (
    owner &&
    repo &&
    isValidGitHubSegment(owner) &&
    isValidGitHubSegment(repo)
  ) {
    return { owner: owner.toLowerCase(), repo: repo.toLowerCase() };
  }
  return null;
}

function defaultDetectWorkspaceRepo(workdir: string): string | undefined {
  const res = spawnSync("git", ["-C", workdir, "remote", "get-url", "origin"], {
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_NOSYSTEM: "1",
    },
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
  });
  if (res.status !== 0 || res.error) return undefined;
  const parsed = parseGitHubRemoteUrl(res.stdout);
  return parsed ? `${parsed.owner}/${parsed.repo}` : undefined;
}

/**
 * Parse a comma-separated list of GitHub repositories (`owner/repo` or GitHub
 * repository URLs) into normalized lowercase `owner/repo` strings. Throws on
 * malformed entries so operator allow-lists fail closed.
 */
export function parseAllowedRepos(raw?: string): readonly string[] {
  if (!raw) return [];
  const entries = raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const normalized = new Set<string>();
  for (const entry of entries) {
    const parsed = parseRepoRef(entry);
    normalized.add(
      `${parsed.owner.toLowerCase()}/${parsed.repo.toLowerCase()}`,
    );
  }
  return [...normalized];
}

/**
 * Resolve the operator-controlled repository allow-list for GitHub-backed MCP
 * tools (`--allowed-repos` first, then `LOUPE_MCP_ALLOWED_REPOS`). Returns
 * `undefined` when neither is set so the server binds to the startup workspace
 * repository automatically.
 */
export function resolveMcpAllowedRepos(
  cliFlag?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): readonly string[] | undefined {
  const fromFlag = cliFlag?.trim();
  if (fromFlag) return parseAllowedRepos(fromFlag);
  const fromEnv = env["LOUPE_MCP_ALLOWED_REPOS"]?.trim();
  if (fromEnv) return parseAllowedRepos(fromEnv);
  return undefined;
}

function defaultDetectChangedFiles(workdir: string): string[] {
  const runDiff = (args: readonly string[]): string[] => {
    const res = spawnSync(
      "git",
      ["-c", "core.quotepath=false", "diff", "--name-only", ...args],
      {
        cwd: workdir,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        encoding: "utf8",
        timeout: GIT_TIMEOUT_MS,
      },
    );
    if (res.status !== 0 || res.error) return [];
    return res.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  };

  const workingTree = runDiff(["HEAD"]);
  if (workingTree.length > 0) return workingTree;
  return runDiff(["HEAD~1..HEAD"]);
}

const reviewLocalInputSchema = z
  .object({
    workdir: z
      .string()
      .min(1)
      .optional()
      .describe("Path to the git repository checkout (defaults to cwd)."),
    base: z
      .string()
      .min(1)
      .optional()
      .describe("Base git ref for branch diff (auto-detected if omitted)."),
    staged: z
      .boolean()
      .optional()
      .describe("Review staged changes (git diff --cached)."),
    uncommitted: z
      .boolean()
      .optional()
      .describe("Review all uncommitted changes (git diff HEAD)."),
    config: z
      .string()
      .min(1)
      .optional()
      .describe("Path to .loupe.json config file."),
    reviewer: z
      .string()
      .min(1)
      .optional()
      .describe("Named reviewer profile from .loupe.json to execute."),
    harness: z
      .string()
      .min(1)
      .optional()
      .describe("Agent harness name (defaults to config or whip)."),
    model: z
      .string()
      .min(1)
      .optional()
      .describe("Model id for the review harness."),
    reasoning: z
      .enum(["low", "medium", "high"])
      .optional()
      .describe("Reasoning effort level."),
    verify: z
      .boolean()
      .optional()
      .describe("Run the second-opinion verification pass (default true)."),
    verifyCommand: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Type-check or lint command whose output is attached as ground truth.",
      ),
  })
  .strict()
  .refine((v) => !(v.staged && v.uncommitted), {
    message: "Cannot set both staged and uncommitted to true.",
  });

const listThreadsInputSchema = z
  .object({
    pr: z
      .string()
      .min(1)
      .refine((v) => tryParsePrRef(v) !== null, {
        message: "Expected owner/repo#123 or a GitHub PR URL.",
      })
      .describe(
        "Pull request reference as owner/repo#number or a GitHub PR URL.",
      ),
    unresolvedOnly: z
      .boolean()
      .optional()
      .describe("Return only unresolved review threads."),
    reviewer: z
      .string()
      .min(1)
      .optional()
      .describe("Filter to threads from a single named reviewer."),
  })
  .strict();

const scorecardInputSchema = z
  .object({
    repo: z
      .string()
      .min(1)
      .refine((v) => tryParseRepoRef(v) !== null, {
        message: "Expected owner/repo or a GitHub repository URL.",
      })
      .describe("Repository as owner/repo or GitHub repository URL."),
    limit: z
      .number()
      .int()
      .min(1)
      .max(500)
      .optional()
      .describe("Maximum number of recent PRs to harvest (default 50)."),
    reviewer: z
      .string()
      .min(1)
      .optional()
      .describe("Filter scorecard findings to one named reviewer."),
  })
  .strict();

const hotspotsInputSchema = z
  .object({
    workdir: z
      .string()
      .min(1)
      .optional()
      .describe("Path to the git repository checkout (defaults to cwd)."),
    files: z
      .array(z.string().min(1))
      .optional()
      .describe(
        "Repo-relative file paths to inspect (auto-detects changed files when omitted).",
      ),
    sinceDays: z
      .number()
      .int()
      .min(1)
      .max(3650)
      .optional()
      .describe("Lookback window in days (default 90)."),
  })
  .strict();

function toolJsonResult(payload: unknown): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    isError: false,
  };
}

function toolErrorResult(message: string): CallToolResult {
  return {
    content: [{ type: "text", text: message }],
    isError: true,
  };
}

function summarizeFindingsCounts(findings: readonly Finding[]): {
  readonly blocker: number;
  readonly warning: number;
  readonly nit: number;
  readonly total: number;
} {
  let blocker = 0;
  let warning = 0;
  let nit = 0;
  for (const f of findings) {
    if (f.severity === "blocker") blocker += 1;
    else if (f.severity === "warning") warning += 1;
    else nit += 1;
  }
  return { blocker, warning, nit, total: findings.length };
}

/**
 * Create an MCP server exposing Loupe's local review, PR thread listing,
 * scorecard, and churn hotspot tools.
 */
export function createLoupeMcpServer(deps: LoupeMcpDeps = {}): McpServer {
  const logger = deps.logger ?? createMcpStderrLogger();
  const resolveTokenFn = deps.resolveToken ?? defaultResolveToken;
  const makeOctokitFn = deps.makeOctokit ?? makeOctokit;
  const collectLocalDiffFn = deps.collectLocalDiff ?? collectLocalDiff;
  const resolveHarnessFn = deps.resolveHarness ?? resolveHarness;
  const runLocalReviewFn = deps.runLocalReview ?? runLocalReview;
  const listLoupeThreadsFn = deps.listLoupeThreads ?? listLoupeThreads;
  const harvestOutcomesFn =
    deps.harvestPullRequestOutcomes ?? harvestPullRequestOutcomes;
  const buildScorecardFn = deps.buildScorecard ?? buildScorecard;
  const renderScorecardFn =
    deps.renderScorecardMarkdown ?? renderScorecardMarkdown;
  const collectHotspotsFn = deps.collectChurnHotspots ?? collectChurnHotspots;
  const detectChangedFilesFn =
    deps.detectChangedFiles ?? defaultDetectChangedFiles;
  const detectWorkspaceRepoFn =
    deps.detectWorkspaceRepo ?? defaultDetectWorkspaceRepo;

  // Bind GitHub-backed tools (`loupe_list_threads`, `loupe_scorecard`) to an
  // operator-controlled repository allow-list established at startup (explicit
  // allow-list first, else startup workspace git `origin` remote; fail closed
  // when neither is available) so prompt-injected tool arguments cannot read
  // arbitrary repositories accessible to the operator's token (INF-9389).
  const allowedRepoSet = new Set<string>();
  const explicitAllowedRepos =
    deps.allowedRepos !== undefined
      ? deps.allowedRepos.map((entry) => {
          const parsed = parseRepoRef(entry);
          return `${parsed.owner.toLowerCase()}/${parsed.repo.toLowerCase()}`;
        })
      : resolveMcpAllowedRepos();
  if (explicitAllowedRepos !== undefined) {
    for (const repo of explicitAllowedRepos) {
      allowedRepoSet.add(repo);
    }
  } else {
    const startupWorkdir = resolve(
      process.env["LOUPE_MCP_WORKDIR"]?.trim() || process.cwd(),
    );
    const detected = detectWorkspaceRepoFn(startupWorkdir);
    if (detected) {
      const parsed = parseRepoRef(detected);
      allowedRepoSet.add(
        `${parsed.owner.toLowerCase()}/${parsed.repo.toLowerCase()}`,
      );
    }
  }

  function assertAllowedRepo(owner: string, repo: string): void {
    const normalized = `${owner.toLowerCase()}/${repo.toLowerCase()}`;
    if (allowedRepoSet.has(normalized)) return;
    if (allowedRepoSet.size === 0) {
      throw new Error(
        `Repository "${owner}/${repo}" is not allowed: no trusted workspace repository was detected at MCP startup. Run "loupe mcp" inside a GitHub git checkout or configure --allowed-repos / LOUPE_MCP_ALLOWED_REPOS.`,
      );
    }
    throw new Error(
      `Repository "${owner}/${repo}" is not permitted by this MCP server (allowed: ${[...allowedRepoSet].join(", ")}). Cross-repository GitHub reads require explicit operator opt-in via --allowed-repos or LOUPE_MCP_ALLOWED_REPOS.`,
    );
  }

  const server = new McpServer(LOUPE_MCP_SERVER_INFO, {
    capabilities: { tools: {} },
  });

  async function runTool(
    tool: string,
    fn: () => Promise<CallToolResult>,
  ): Promise<CallToolResult> {
    try {
      return await fn();
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      logger.warn("MCP tool execution failed", { tool, error: message });
      return toolErrorResult(message);
    }
  }

  server.registerTool(
    "loupe_review_local",
    {
      description:
        "Run a local Loupe code review on staged, uncommitted, or branch changes and return structured findings and verdict.",
      inputSchema: reviewLocalInputSchema,
    },
    (input) =>
      runTool("loupe_review_local", async () => {
        const workdir = input.workdir ? resolve(input.workdir) : process.cwd();
        const autoConfig = join(workdir, ".loupe.json");
        const configPath = input.config
          ? resolve(workdir, input.config)
          : existsSync(autoConfig)
            ? autoConfig
            : undefined;
        const settings = configPath ? loadSettings(configPath) : {};

        let reviewerProfile;
        if (input.reviewer) {
          if (!configPath) {
            throw new Error(
              `No .loupe.json found for reviewer "${input.reviewer}". Pass config.`,
            );
          }
          const reviewers = loadReviewers(configPath);
          reviewerProfile = reviewers.find((r) => r.name === input.reviewer);
          if (!reviewerProfile) {
            throw new Error(
              `No reviewer named "${input.reviewer}" in config "${configPath}".`,
            );
          }
        }

        const diff = collectLocalDiffFn(workdir, {
          base: input.base,
          staged: input.staged,
          uncommitted: input.uncommitted,
        });
        const filesReviewed = diff.files.map((f) => f.path);

        if (diff.files.length === 0) {
          return toolJsonResult({
            findings: [],
            summary: "No changed files to review.",
            filesReviewed: [],
            verdict: "approve",
            counts: { blocker: 0, warning: 0, nit: 0, total: 0 },
            baseRef: diff.baseRef,
            headSha: diff.headSha,
          });
        }

        const harnessName =
          input.harness ??
          reviewerProfile?.harness ??
          settings.harness ??
          DEFAULT_HARNESS;
        const providers = resolveProviders("env,dotenv");
        const verify = input.verify ?? reviewerProfile?.verify ?? true;
        const resolved = await resolveEnsembleAndVerifyHarnesses({
          defaultHarnessName: harnessName,
          verify,
          verifyHarnessName:
            reviewerProfile?.verifyHarness ?? settings.verifyHarness,
          ensembleModels:
            input.model === undefined
              ? (reviewerProfile?.ensemble ?? settings.ensemble)
              : undefined,
          resolveOne: (name) =>
            resolveHarnessFn({
              harnessName: name,
              providers,
              whipConfig: settings.whip,
              logger,
            }),
        });

        const result = await runLocalReviewFn({
          diff,
          harness: resolved.harness,
          harnessEnv: resolved.harnessEnv,
          workdir,
          whipConfig: settings.whip,
          conventionPaths: DEFAULT_CONVENTION_PATHS,
          dirs: reviewerProfile?.dirs ?? settings.dirs,
          reviewerName: reviewerProfile?.name,
          guidance: reviewerProfile?.guidance,
          include: reviewerProfile?.include,
          exclude: reviewerProfile?.exclude,
          whenChanged: reviewerProfile?.whenChanged,
          agentic: reviewerProfile?.agentic ?? true,
          model:
            input.model ??
            reviewerProfile?.model ??
            settings.model ??
            settings.whip?.defaultModel ??
            settings.whip?.models[0] ??
            DEFAULT_MODEL,
          reasoning:
            input.reasoning ?? reviewerProfile?.reasoning ?? settings.reasoning,
          profile: reviewerProfile?.profile ?? settings.profile ?? "chill",
          verify,
          verifyHarness: resolved.verifyHarness,
          verifyHarnessEnv: resolved.verifyHarnessEnv,
          verifyModel: reviewerProfile?.verifyModel ?? settings.verifyModel,
          verifyReasoning:
            reviewerProfile?.verifyReasoning ?? settings.verifyReasoning,
          verifyCommand: input.verifyCommand,
          pathInstructions: reviewerProfile?.pathInstructions,
          precedentsText:
            reviewerProfile?.precedentsText ?? settings.precedentsText,
          hotspots: reviewerProfile?.hotspots ?? settings.hotspots,
          incidentMemoryText:
            reviewerProfile?.incidentMemoryText ?? settings.incidentMemoryText,
          ensembleModels: resolved.ensembleModels,
          skills: reviewerProfile?.skills,
          timezone: settings.timezone ?? "UTC",
          maxTurns: reviewerProfile?.maxTurns ?? settings.maxTurns,
          maxComments: reviewerProfile?.maxComments ?? settings.maxComments,
          procedure: reviewerProfile?.procedure ?? settings.procedure,
          promptCache: reviewerProfile?.promptCache ?? settings.promptCache,
          logger,
        });

        const findings: readonly Finding[] = [
          ...result.inline,
          ...result.overflow,
        ];
        const verdict = result.requestedChanges
          ? "request_changes"
          : findings.length > 0
            ? "comment"
            : "approve";

        return toolJsonResult({
          findings,
          summary: result.summary,
          filesReviewed,
          verdict,
          counts: summarizeFindingsCounts(findings),
          offDiffNotes: result.dropped,
          baseRef: diff.baseRef,
          headSha: diff.headSha,
          diagnostics: result.diagnostics,
        });
      }),
  );

  server.registerTool(
    "loupe_list_threads",
    {
      description:
        "List Loupe-authored pull request review threads on GitHub with severity, file/line, resolution status, and replies.",
      inputSchema: listThreadsInputSchema,
    },
    (input) =>
      runTool("loupe_list_threads", async () => {
        const { owner, repo, pullNumber } = parsePrRef(input.pr);
        assertAllowedRepo(owner, repo);
        const token = resolveTokenFn();
        const octokit = makeOctokitFn(token, logger);
        const threads = await listLoupeThreadsFn(
          octokit,
          { owner, repo, pull_number: pullNumber },
          {
            unresolvedOnly: input.unresolvedOnly,
            reviewer: input.reviewer,
          },
        );

        return toolJsonResult({
          pr: `${owner}/${repo}#${pullNumber}`,
          total: threads.length,
          unresolved: threads.filter((t) => !t.isResolved).length,
          threads,
        });
      }),
  );

  server.registerTool(
    "loupe_scorecard",
    {
      description:
        "Harvest recent PR review outcomes for a repository and compute a Loupe precision and action-rate scorecard.",
      inputSchema: scorecardInputSchema,
    },
    (input) =>
      runTool("loupe_scorecard", async () => {
        const { owner, repo } = parseRepoRef(input.repo);
        assertAllowedRepo(owner, repo);
        const token = resolveTokenFn();
        const octokit = makeOctokitFn(token, logger);
        const prs = await harvestOutcomesFn(octokit, {
          owner,
          repo,
          limit: input.limit ?? DEFAULT_SCORECARD_LIMIT,
          reviewerFilter: input.reviewer,
        });
        const scorecard = buildScorecardFn(prs, {
          repository: `${owner}/${repo}`,
        });
        const summaryMarkdown = renderScorecardFn(scorecard);

        return toolJsonResult({
          scorecard,
          summaryMarkdown,
        });
      }),
  );

  server.registerTool(
    "loupe_hotspots",
    {
      description:
        "Compute git churn, fix, and revert hotspot scores for changed or specified files in a local git checkout.",
      inputSchema: hotspotsInputSchema,
    },
    (input) =>
      runTool("loupe_hotspots", async () => {
        const workdir = input.workdir ? resolve(input.workdir) : process.cwd();
        const sinceDays = input.sinceDays ?? DEFAULT_HOTSPOTS_SINCE_DAYS;
        const files =
          input.files !== undefined
            ? input.files
            : detectChangedFilesFn(workdir);
        const hotspots = await collectHotspotsFn({
          workdir,
          files,
          sinceDays,
        });

        return toolJsonResult({
          workdir,
          sinceDays,
          filesAnalyzed: files.length,
          hotspots,
        });
      }),
  );

  return server;
}

class DrainableTransport implements Transport {
  private readonly inner: Transport;
  private readonly onValidMessage: () => void;
  private readonly inFlightRequests = new Map<string | number, number>();
  private pendingSends = 0;
  private drainResolvers: Array<() => void> = [];

  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: <T extends JSONRPCMessage>(
    message: T,
    extra?: MessageExtraInfo,
  ) => void;

  constructor(inner: Transport, onValidMessage: () => void) {
    this.inner = inner;
    this.onValidMessage = onValidMessage;
  }

  private checkDrained(): void {
    if (this.inFlightRequests.size === 0 && this.pendingSends === 0) {
      const resolvers = this.drainResolvers;
      this.drainResolvers = [];
      for (const resolve of resolvers) {
        resolve();
      }
    }
  }

  private releaseRequestId(id: string | number): void {
    const count = this.inFlightRequests.get(id);
    if (count === undefined) return;
    if (count <= 1) {
      this.inFlightRequests.delete(id);
    } else {
      this.inFlightRequests.set(id, count - 1);
    }
    this.checkDrained();
  }

  private trackIncoming(message: JSONRPCMessage): void {
    if ("method" in message && "id" in message) {
      const id = message.id;
      this.inFlightRequests.set(id, (this.inFlightRequests.get(id) ?? 0) + 1);
      return;
    }
    if (
      "method" in message &&
      message.method === "notifications/cancelled" &&
      message.params &&
      typeof message.params === "object" &&
      "requestId" in message.params
    ) {
      const requestId = (message.params as { requestId?: unknown }).requestId;
      // MCP SDK's _oncancel ignores requestId === 0 via a falsy check, so only
      // release non-zero IDs here to avoid prematurely draining an active call.
      if (
        (typeof requestId === "string" || typeof requestId === "number") &&
        requestId !== 0
      ) {
        this.releaseRequestId(requestId);
      }
    }
  }

  async start(): Promise<void> {
    this.inner.onclose = () => {
      this.onclose?.();
    };
    this.inner.onerror = (error) => {
      this.onerror?.(error);
    };
    this.inner.onmessage = (message, extra) => {
      this.onValidMessage();
      this.trackIncoming(message);
      this.onmessage?.(message, extra);
    };
    await this.inner.start();
  }

  async send(
    message: JSONRPCMessage,
    options?: TransportSendOptions,
  ): Promise<void> {
    this.pendingSends += 1;
    try {
      await this.inner.send(message, options);
    } finally {
      this.pendingSends -= 1;
      if (
        "id" in message &&
        !("method" in message) &&
        message.id !== undefined
      ) {
        this.releaseRequestId(message.id);
      } else {
        this.checkDrained();
      }
    }
  }

  async close(): Promise<void> {
    await this.inner.close();
  }

  drain(): Promise<void> {
    if (this.inFlightRequests.size === 0 && this.pendingSends === 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.drainResolvers.push(resolve);
    });
  }

  abortDrain(): void {
    const resolvers = this.drainResolvers;
    this.drainResolvers = [];
    for (const resolve of resolvers) {
      resolve();
    }
  }
}

/**
 * Run the Loupe MCP server over stdio using the official MCP SDK transport.
 * Drains in-flight requests on stdin EOF before closing, and rejects if the
 * transport shuts down unexpectedly while stdin is still open.
 */
export async function runLoupeMcpStdio(
  deps: RunLoupeMcpStdioDeps = {},
): Promise<void> {
  const input: Readable = deps.input ?? process.stdin;
  const output: Writable = deps.output ?? process.stdout;
  const stderr: NodeJS.WritableStream = deps.stderr ?? process.stderr;
  const logger = deps.logger ?? createMcpStderrLogger(stderr);
  const server = createLoupeMcpServer({ ...deps, logger });

  let lastTransportError: Error | undefined;
  let phase: "open" | "draining" | "closing" | "settled" = "open";
  let resolveDone!: () => void;
  let rejectDone!: (err: unknown) => void;
  const done = new Promise<void>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });

  const transport = new DrainableTransport(
    new StdioServerTransport(input, output),
    () => {
      lastTransportError = undefined;
    },
  );

  const cleanupInput = (): void => {
    input.off("end", onEnd);
    input.off("close", onEnd);
    input.off("error", onError);
  };
  const cleanupOutput = (): void => {
    output.off("error", onOutputError);
    output.off("close", onOutputClose);
  };
  const cleanup = (): void => {
    cleanupInput();
    cleanupOutput();
  };
  const onError = (err: Error): void => {
    if (phase === "closing" || phase === "settled") return;
    phase = "closing";
    cleanup();
    transport.abortDrain();
    void server.close().finally(() => {
      phase = "settled";
      rejectDone(err);
    });
  };
  const onOutputError = (err: Error): void => {
    onError(err);
  };
  const onOutputClose = (): void => {
    if (phase === "closing" || phase === "settled") return;
    onError(
      lastTransportError ??
        new Error("MCP stdio output closed unexpectedly while draining"),
    );
  };
  const onEnd = (): void => {
    if (phase !== "open") return;
    phase = "draining";
    cleanupInput();
    if (output.destroyed || output.writableEnded) {
      onOutputClose();
      return;
    }
    void transport
      .drain()
      .then(() => {
        if (phase !== "draining") return;
        phase = "closing";
        cleanupOutput();
        return server.close().then(() => {
          if (phase === "closing") {
            phase = "settled";
            resolveDone();
          }
        });
      })
      .catch((err: unknown) => {
        if (phase !== "settled") {
          phase = "settled";
          cleanup();
          rejectDone(err);
        }
      });
  };

  server.server.onerror = (err: Error) => {
    lastTransportError = err;
    logger.error("MCP stdio transport error", { error: err.message });
  };

  server.server.onclose = () => {
    if (phase === "closing" || phase === "settled") return;
    phase = "settled";
    cleanup();
    transport.abortDrain();
    rejectDone(
      lastTransportError ??
        new Error("MCP stdio transport closed unexpectedly"),
    );
  };

  await server.connect(transport);

  if (phase === "open") {
    input.once("end", onEnd);
    input.once("close", onEnd);
    input.once("error", onError);
    output.once("error", onOutputError);
    output.once("close", onOutputClose);

    if (output.destroyed || output.writableEnded) {
      onOutputClose();
    } else if (input.readableEnded || input.destroyed) {
      onEnd();
    }
  }

  await done;
}

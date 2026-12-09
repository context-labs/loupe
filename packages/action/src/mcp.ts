import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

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
import type { Octokit } from "@octokit/rest";
import { z } from "zod";

import { resolveProviders } from "./config";
import { loadReviewers, loadSettings } from "./reviewers";
import { resolveHarness } from "./run";

export const MCP_PROTOCOL_VERSION = "2024-11-05";
export const LOUPE_MCP_SERVER_INFO = {
  name: "loupe",
  version: "0.21.0",
} as const;

export const JSON_RPC_PARSE_ERROR = -32700;
export const JSON_RPC_INVALID_REQUEST = -32600;
export const JSON_RPC_METHOD_NOT_FOUND = -32601;
export const JSON_RPC_INVALID_PARAMS = -32602;
export const JSON_RPC_INTERNAL_ERROR = -32603;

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
const MAX_FRAME_BYTES = 16 * 1024 * 1024;

export type JsonRpcId = string | number | null;

export type JsonRpcError = {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
};

export type JsonRpcSuccessResponse = {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId;
  readonly result: unknown;
};

export type JsonRpcErrorResponse = {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId;
  readonly error: JsonRpcError;
};

export type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;

export type McpToolDefinition = {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: {
    readonly type: "object";
    readonly properties: Record<string, unknown>;
    readonly required?: readonly string[];
    readonly additionalProperties: false;
  };
};

export type McpToolContent = {
  readonly type: "text";
  readonly text: string;
};

export type McpToolCallResult = {
  readonly content: readonly McpToolContent[];
  readonly isError?: boolean;
};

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
};

export type LoupeMcpServer = {
  readonly tools: readonly McpToolDefinition[];
  readonly handleMessage: (
    rawMessage: unknown,
  ) => Promise<JsonRpcResponse | null>;
};

export type RunLoupeMcpStdioDeps = LoupeMcpDeps & {
  readonly input?: NodeJS.ReadableStream;
  readonly output?: NodeJS.WritableStream;
  readonly stderr?: NodeJS.WritableStream;
};

class InvalidParamsError extends Error {
  readonly data?: unknown;

  constructor(message: string, data?: unknown) {
    super(message);
    this.name = "InvalidParamsError";
    this.data = data;
  }
}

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

function parsePrRef(input: string): {
  readonly owner: string;
  readonly repo: string;
  readonly pullNumber: number;
} {
  const trimmed = input.trim();
  const match =
    /github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)/.exec(trimmed) ??
    /^([^/\s]+)\/([^#\s]+)#(\d+)$/.exec(trimmed);
  const [, owner, repo, num] = match ?? [];
  if (owner && repo && num) {
    const pullNumber = Number(num);
    if (Number.isInteger(pullNumber) && pullNumber > 0) {
      return { owner, repo, pullNumber };
    }
  }
  throw new InvalidParamsError(
    `Invalid PR reference "${input}". Expected owner/repo#123 or a GitHub PR URL.`,
  );
}

function parseRepoRef(input: string): {
  readonly owner: string;
  readonly repo: string;
} {
  const cleaned = input
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/, "");
  const match =
    /github\.com\/([^/\s]+)\/([^/\s]+)$/.exec(cleaned) ??
    /^([^/\s]+)\/([^/\s]+)$/.exec(cleaned);
  const [, owner, repo] = match ?? [];
  if (owner && repo) {
    return { owner, repo };
  }
  throw new InvalidParamsError(
    `Invalid repository "${input}". Expected owner/repo or a GitHub repository URL.`,
  );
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
    workdir: z.string().min(1).optional(),
    base: z.string().min(1).optional(),
    staged: z.boolean().optional(),
    uncommitted: z.boolean().optional(),
    config: z.string().min(1).optional(),
    reviewer: z.string().min(1).optional(),
    harness: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    reasoning: z.enum(["low", "medium", "high"]).optional(),
    verify: z.boolean().optional(),
    verifyCommand: z.string().min(1).optional(),
  })
  .strict()
  .refine((v) => !(v.staged && v.uncommitted), {
    message: "Cannot set both staged and uncommitted to true.",
  });

const listThreadsInputSchema = z
  .object({
    pr: z.string().min(1),
    unresolvedOnly: z.boolean().optional(),
    reviewer: z.string().min(1).optional(),
  })
  .strict();

const scorecardInputSchema = z
  .object({
    repo: z.string().min(1),
    limit: z.number().int().positive().max(500).optional(),
    reviewer: z.string().min(1).optional(),
  })
  .strict();

const hotspotsInputSchema = z
  .object({
    workdir: z.string().min(1).optional(),
    files: z.array(z.string().min(1)).optional(),
    sinceDays: z.number().int().positive().max(3650).optional(),
  })
  .strict();

export const LOUPE_MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: "loupe_review_local",
    description:
      "Run a local Loupe code review on staged, uncommitted, or branch changes and return structured findings and verdict.",
    inputSchema: {
      type: "object",
      properties: {
        workdir: {
          type: "string",
          description: "Path to the git repository checkout (defaults to cwd).",
        },
        base: {
          type: "string",
          description:
            "Base git ref for branch diff (auto-detected if omitted).",
        },
        staged: {
          type: "boolean",
          description: "Review staged changes (git diff --cached).",
        },
        uncommitted: {
          type: "boolean",
          description: "Review all uncommitted changes (git diff HEAD).",
        },
        config: {
          type: "string",
          description: "Path to .loupe.json config file.",
        },
        reviewer: {
          type: "string",
          description: "Named reviewer profile from .loupe.json to execute.",
        },
        harness: {
          type: "string",
          description: "Agent harness name (defaults to config or whip).",
        },
        model: {
          type: "string",
          description: "Model id for the review harness.",
        },
        reasoning: {
          type: "string",
          enum: ["low", "medium", "high"],
          description: "Reasoning effort level.",
        },
        verify: {
          type: "boolean",
          description:
            "Run the second-opinion verification pass (default true).",
        },
        verifyCommand: {
          type: "string",
          description:
            "Type-check or lint command whose output is attached as ground truth.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "loupe_list_threads",
    description:
      "List Loupe-authored pull request review threads on GitHub with severity, file/line, resolution status, and replies.",
    inputSchema: {
      type: "object",
      properties: {
        pr: {
          type: "string",
          description:
            "Pull request reference as owner/repo#number or a GitHub PR URL.",
        },
        unresolvedOnly: {
          type: "boolean",
          description: "Return only unresolved review threads.",
        },
        reviewer: {
          type: "string",
          description: "Filter to threads from a single named reviewer.",
        },
      },
      required: ["pr"],
      additionalProperties: false,
    },
  },
  {
    name: "loupe_scorecard",
    description:
      "Harvest recent PR review outcomes for a repository and compute a Loupe precision and action-rate scorecard.",
    inputSchema: {
      type: "object",
      properties: {
        repo: {
          type: "string",
          description: "Repository as owner/repo or GitHub repository URL.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 500,
          description: "Maximum number of recent PRs to harvest (default 50).",
        },
        reviewer: {
          type: "string",
          description: "Filter scorecard findings to one named reviewer.",
        },
      },
      required: ["repo"],
      additionalProperties: false,
    },
  },
  {
    name: "loupe_hotspots",
    description:
      "Compute git churn, fix, and revert hotspot scores for changed or specified files in a local git checkout.",
    inputSchema: {
      type: "object",
      properties: {
        workdir: {
          type: "string",
          description: "Path to the git repository checkout (defaults to cwd).",
        },
        files: {
          type: "array",
          items: { type: "string" },
          description:
            "Repo-relative file paths to inspect (auto-detects changed files when omitted).",
        },
        sinceDays: {
          type: "integer",
          minimum: 1,
          maximum: 3650,
          description: "Lookback window in days (default 90).",
        },
      },
      additionalProperties: false,
    },
  },
];

function jsonSuccess(id: JsonRpcId, result: unknown): JsonRpcSuccessResponse {
  return { jsonrpc: "2.0", id, result };
}

function jsonError(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcErrorResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  };
}

function isValidJsonRpcId(value: unknown): value is JsonRpcId {
  return (
    value === null ||
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

function toolJsonResult(payload: unknown): McpToolCallResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    isError: false,
  };
}

function toolErrorResult(message: string): McpToolCallResult {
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

const toolCallParamsSchema = z.object({
  name: z.string().min(1),
  arguments: z.record(z.string(), z.unknown()).optional(),
});

/**
 * Create a pure JSON-RPC 2.0 MCP server handler exposing Loupe's local review,
 * PR thread listing, scorecard, and churn hotspot tools.
 */
export function createLoupeMcpServer(deps: LoupeMcpDeps = {}): LoupeMcpServer {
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

  async function callReviewLocal(
    rawArgs: Record<string, unknown>,
  ): Promise<McpToolCallResult> {
    const parsed = reviewLocalInputSchema.safeParse(rawArgs);
    if (!parsed.success) {
      throw new InvalidParamsError(
        "Invalid arguments for loupe_review_local",
        parsed.error.issues,
      );
    }
    const input = parsed.data;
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
    const { harness, harnessEnv } = await resolveHarnessFn({
      harnessName,
      providers: resolveProviders("env,dotenv"),
      whipConfig: settings.whip,
      logger,
    });

    const result = await runLocalReviewFn({
      diff,
      harness,
      harnessEnv,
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
      verify: input.verify ?? reviewerProfile?.verify ?? true,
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
      ensembleModels: reviewerProfile?.ensemble,
      skills: reviewerProfile?.skills,
      timezone: settings.timezone ?? "UTC",
      maxTurns: reviewerProfile?.maxTurns ?? settings.maxTurns,
      maxComments: reviewerProfile?.maxComments ?? settings.maxComments,
      procedure: reviewerProfile?.procedure ?? settings.procedure,
      promptCache: reviewerProfile?.promptCache ?? settings.promptCache,
      logger,
    });

    const findings: readonly Finding[] = [...result.inline, ...result.overflow];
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
  }

  async function callListThreads(
    rawArgs: Record<string, unknown>,
  ): Promise<McpToolCallResult> {
    const parsed = listThreadsInputSchema.safeParse(rawArgs);
    if (!parsed.success) {
      throw new InvalidParamsError(
        "Invalid arguments for loupe_list_threads",
        parsed.error.issues,
      );
    }
    const { owner, repo, pullNumber } = parsePrRef(parsed.data.pr);
    const token = resolveTokenFn();
    const octokit = makeOctokitFn(token, logger);
    const threads = await listLoupeThreadsFn(
      octokit,
      { owner, repo, pull_number: pullNumber },
      {
        unresolvedOnly: parsed.data.unresolvedOnly,
        reviewer: parsed.data.reviewer,
      },
    );

    return toolJsonResult({
      pr: `${owner}/${repo}#${pullNumber}`,
      total: threads.length,
      unresolved: threads.filter((t) => !t.isResolved).length,
      threads,
    });
  }

  async function callScorecard(
    rawArgs: Record<string, unknown>,
  ): Promise<McpToolCallResult> {
    const parsed = scorecardInputSchema.safeParse(rawArgs);
    if (!parsed.success) {
      throw new InvalidParamsError(
        "Invalid arguments for loupe_scorecard",
        parsed.error.issues,
      );
    }
    const { owner, repo } = parseRepoRef(parsed.data.repo);
    const token = resolveTokenFn();
    const octokit = makeOctokitFn(token, logger);
    const prs = await harvestOutcomesFn(octokit, {
      owner,
      repo,
      limit: parsed.data.limit ?? DEFAULT_SCORECARD_LIMIT,
      reviewerFilter: parsed.data.reviewer,
    });
    const scorecard = buildScorecardFn(prs, { repository: `${owner}/${repo}` });
    const summaryMarkdown = renderScorecardFn(scorecard);

    return toolJsonResult({
      scorecard,
      summaryMarkdown,
    });
  }

  async function callHotspots(
    rawArgs: Record<string, unknown>,
  ): Promise<McpToolCallResult> {
    const parsed = hotspotsInputSchema.safeParse(rawArgs);
    if (!parsed.success) {
      throw new InvalidParamsError(
        "Invalid arguments for loupe_hotspots",
        parsed.error.issues,
      );
    }
    const workdir = parsed.data.workdir
      ? resolve(parsed.data.workdir)
      : process.cwd();
    const sinceDays = parsed.data.sinceDays ?? DEFAULT_HOTSPOTS_SINCE_DAYS;
    const files =
      parsed.data.files !== undefined
        ? parsed.data.files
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
  }

  async function dispatchToolCall(params: unknown): Promise<McpToolCallResult> {
    const parsed = toolCallParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw new InvalidParamsError(
        "Invalid params for tools/call",
        parsed.error.issues,
      );
    }
    const { name } = parsed.data;
    const args = parsed.data.arguments ?? {};

    switch (name) {
      case "loupe_review_local":
        return await callReviewLocal(args);
      case "loupe_list_threads":
        return await callListThreads(args);
      case "loupe_scorecard":
        return await callScorecard(args);
      case "loupe_hotspots":
        return await callHotspots(args);
      default:
        throw new InvalidParamsError(`Unknown tool: ${name}`);
    }
  }

  async function handleMessage(
    rawMessage: unknown,
  ): Promise<JsonRpcResponse | null> {
    if (
      typeof rawMessage !== "object" ||
      rawMessage === null ||
      Array.isArray(rawMessage)
    ) {
      return jsonError(null, JSON_RPC_INVALID_REQUEST, "Invalid Request");
    }

    const msg = rawMessage as Record<string, unknown>;
    const hasId =
      Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;
    if (hasId && !isValidJsonRpcId(msg.id)) {
      return jsonError(null, JSON_RPC_INVALID_REQUEST, "Invalid Request id");
    }
    const id: JsonRpcId | undefined = hasId ? (msg.id as JsonRpcId) : undefined;

    if (
      msg.jsonrpc !== "2.0" ||
      typeof msg.method !== "string" ||
      msg.method.trim().length === 0
    ) {
      return jsonError(
        id ?? null,
        JSON_RPC_INVALID_REQUEST,
        "Invalid Request: expected jsonrpc '2.0' and non-empty string method",
      );
    }

    const method = msg.method;

    // JSON-RPC 2.0 notifications have no id and MUST NOT produce a response.
    if (id === undefined) {
      if (method === "notifications/initialized") {
        logger.debug("MCP client initialized");
      }
      return null;
    }

    try {
      switch (method) {
        case "initialize":
          return jsonSuccess(id, {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: LOUPE_MCP_SERVER_INFO,
          });
        case "notifications/initialized":
          return null;
        case "ping":
          return jsonSuccess(id, {});
        case "tools/list":
          return jsonSuccess(id, { tools: LOUPE_MCP_TOOLS });
        case "tools/call": {
          try {
            const result = await dispatchToolCall(msg.params);
            return jsonSuccess(id, result);
          } catch (err) {
            if (err instanceof InvalidParamsError) {
              return jsonError(
                id,
                JSON_RPC_INVALID_PARAMS,
                err.message,
                err.data,
              );
            }
            const message = err instanceof Error ? err.message : String(err);
            logger.warn("MCP tool execution failed", { error: message });
            return jsonSuccess(id, toolErrorResult(message));
          }
        }
        default:
          return jsonError(
            id,
            JSON_RPC_METHOD_NOT_FOUND,
            `Method not found: ${method}`,
          );
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error("Unhandled MCP protocol error", { method, error: message });
      return jsonError(id, JSON_RPC_INTERNAL_ERROR, message);
    }
  }

  return {
    tools: LOUPE_MCP_TOOLS,
    handleMessage,
  };
}

type FramingMode = "ndjson" | "content-length";

type ExtractedFrame =
  | {
      readonly kind: "frame";
      readonly raw: string;
      readonly framing: FramingMode;
      readonly rest: Buffer;
    }
  | {
      readonly kind: "error";
      readonly message: string;
      readonly framing: FramingMode;
      readonly rest: Buffer;
    }
  | {
      readonly kind: "incomplete";
      readonly rest: Buffer;
    };

function extractNextFrame(buf: Buffer, eof: boolean): ExtractedFrame {
  let cursor = buf;

  while (cursor.length > 0) {
    let start = 0;
    while (
      start < cursor.length &&
      (cursor[start] === 0x0d || cursor[start] === 0x0a)
    ) {
      start += 1;
    }
    if (start > 0) {
      cursor = cursor.subarray(start);
    }
    if (cursor.length === 0) {
      return { kind: "incomplete", rest: Buffer.alloc(0) };
    }

    const nlIdx = cursor.indexOf(0x0a);
    if (nlIdx < 0) {
      if (!eof) {
        return { kind: "incomplete", rest: cursor };
      }
      const remaining = cursor.toString("utf8").trim();
      if (!remaining) {
        return { kind: "incomplete", rest: Buffer.alloc(0) };
      }
      return {
        kind: "frame",
        raw: remaining,
        framing: "ndjson",
        rest: Buffer.alloc(0),
      };
    }

    const firstLine = cursor
      .subarray(0, nlIdx)
      .toString("utf8")
      .replace(/\r$/, "")
      .trim();

    if (/^[a-z][a-z0-9-]*\s*:/i.test(firstLine)) {
      const crlfIdx = cursor.indexOf("\r\n\r\n");
      const lfIdx = cursor.indexOf("\n\n");
      let headerEnd = -1;
      let sepLen = 0;
      if (crlfIdx >= 0 && (lfIdx < 0 || crlfIdx < lfIdx)) {
        headerEnd = crlfIdx;
        sepLen = 4;
      } else if (lfIdx >= 0) {
        headerEnd = lfIdx;
        sepLen = 2;
      }

      if (headerEnd < 0) {
        if (eof) {
          return {
            kind: "error",
            message: "Incomplete Content-Length header block",
            framing: "content-length",
            rest: Buffer.alloc(0),
          };
        }
        return { kind: "incomplete", rest: cursor };
      }

      const headerBlock = cursor.subarray(0, headerEnd).toString("utf8");
      let contentLength: number | undefined;
      for (const line of headerBlock.split(/\r?\n/)) {
        const colon = line.indexOf(":");
        if (colon < 0) continue;
        const key = line.slice(0, colon).trim().toLowerCase();
        if (key === "content-length") {
          const val = line.slice(colon + 1).trim();
          contentLength = /^\d+$/.test(val)
            ? Number.parseInt(val, 10)
            : Number.NaN;
        }
      }

      const bodyStart = headerEnd + sepLen;
      if (
        contentLength === undefined ||
        !Number.isFinite(contentLength) ||
        contentLength < 0 ||
        contentLength > MAX_FRAME_BYTES
      ) {
        return {
          kind: "error",
          message: "Invalid or missing Content-Length header",
          framing: "content-length",
          rest: cursor.subarray(bodyStart),
        };
      }

      if (cursor.length < bodyStart + contentLength) {
        if (eof) {
          return {
            kind: "error",
            message: "Truncated Content-Length message body",
            framing: "content-length",
            rest: Buffer.alloc(0),
          };
        }
        return { kind: "incomplete", rest: cursor };
      }

      const body = cursor
        .subarray(bodyStart, bodyStart + contentLength)
        .toString("utf8");
      return {
        kind: "frame",
        raw: body,
        framing: "content-length",
        rest: cursor.subarray(bodyStart + contentLength),
      };
    }

    const rest = cursor.subarray(nlIdx + 1);
    if (!firstLine) {
      cursor = rest;
      continue;
    }
    return {
      kind: "frame",
      raw: firstLine,
      framing: "ndjson",
      rest,
    };
  }

  return { kind: "incomplete", rest: Buffer.alloc(0) };
}

function formatStdioFrame(
  response: JsonRpcResponse,
  framing: FramingMode,
): string {
  const payload = JSON.stringify(response);
  if (framing === "content-length") {
    const byteLength = Buffer.byteLength(payload, "utf8");
    return `Content-Length: ${byteLength}\r\n\r\n${payload}`;
  }
  return `${payload}\n`;
}

/**
 * Run the Loupe MCP server over stdio. Reads both newline-delimited JSON and
 * Content-Length framed JSON-RPC messages from `input` (default `process.stdin`),
 * writes only valid JSON-RPC frames to `output` (default `process.stdout`), and
 * resolves cleanly after EOF once all pending requests finish.
 */
export function runLoupeMcpStdio(
  deps: RunLoupeMcpStdioDeps = {},
): Promise<void> {
  const input: NodeJS.ReadableStream = deps.input ?? process.stdin;
  const output: NodeJS.WritableStream = deps.output ?? process.stdout;
  const stderr: NodeJS.WritableStream = deps.stderr ?? process.stderr;
  const logger = deps.logger ?? createMcpStderrLogger(stderr);
  const server = createLoupeMcpServer({ ...deps, logger });

  return new Promise<void>((resolveDone, rejectDone) => {
    let buffer: Buffer = Buffer.alloc(0);
    let controlQueue: Promise<void> = Promise.resolve();
    let toolQueue: Promise<void> = Promise.resolve();
    const inFlight = new Set<Promise<void>>();
    let settled = false;

    const writeResponse = (
      response: JsonRpcResponse,
      framing: FramingMode,
    ): void => {
      output.write(formatStdioFrame(response, framing));
    };

    const isLightweightMethod = (parsed: unknown): boolean => {
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return false;
      }
      const method = (parsed as { method?: unknown }).method;
      return (
        method === "ping" ||
        method === "initialize" ||
        method === "tools/list" ||
        (typeof method === "string" && method.startsWith("notifications/"))
      );
    };

    const track = (task: Promise<void>): void => {
      inFlight.add(task);
      void task.finally(() => {
        inFlight.delete(task);
      });
    };

    const enqueueControl = (fn: () => Promise<void> | void): void => {
      const next = controlQueue.then(fn);
      controlQueue = next.catch(() => undefined);
      track(next);
    };

    const handleParsed = async (
      parsed: unknown,
      framing: FramingMode,
    ): Promise<void> => {
      try {
        const response = await server.handleMessage(parsed);
        if (response !== null) {
          writeResponse(response, framing);
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        logger.error("MCP stdio frame processing failed", { error: message });
        writeResponse(
          jsonError(null, JSON_RPC_INTERNAL_ERROR, message),
          framing,
        );
      }
    };

    const enqueueFrame = (
      frame: Extract<ExtractedFrame, { kind: "frame" | "error" }>,
    ): void => {
      if (frame.kind === "error") {
        enqueueControl(() => {
          writeResponse(
            jsonError(null, JSON_RPC_PARSE_ERROR, frame.message),
            frame.framing,
          );
        });
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(frame.raw);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        enqueueControl(() => {
          writeResponse(
            jsonError(null, JSON_RPC_PARSE_ERROR, `Parse error: ${detail}`),
            frame.framing,
          );
        });
        return;
      }
      // Dispatch lightweight control messages (ping, initialize, tools/list,
      // notifications) on controlQueue so they preserve arrival order with
      // parse errors without waiting behind a long-running tools/call.
      if (isLightweightMethod(parsed)) {
        enqueueControl(() => handleParsed(parsed, frame.framing));
        return;
      }
      const next = toolQueue.then(() => handleParsed(parsed, frame.framing));
      toolQueue = next.catch(() => undefined);
      track(next);
    };

    const drainBuffer = (eof: boolean): void => {
      while (buffer.length > 0) {
        const extracted = extractNextFrame(buffer, eof);
        buffer = extracted.rest;
        if (extracted.kind === "incomplete") {
          break;
        }
        enqueueFrame(extracted);
      }
    };

    const onData = (chunk: Buffer | string): void => {
      const next = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      buffer = buffer.length === 0 ? next : Buffer.concat([buffer, next]);
      drainBuffer(false);
    };

    const onEnd = (): void => {
      drainBuffer(true);
      Promise.all([controlQueue, toolQueue, ...inFlight]).then(
        () => {
          if (!settled) {
            settled = true;
            resolveDone();
          }
        },
        (err: unknown) => {
          if (!settled) {
            settled = true;
            rejectDone(err);
          }
        },
      );
    };

    const onError = (err: Error): void => {
      if (!settled) {
        settled = true;
        rejectDone(err);
      }
    };

    input.on("data", onData);
    input.on("end", onEnd);
    input.on("error", onError);
  });
}

#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import {
  buildReplayDatasetJsonl,
  buildScorecard,
  harvestPullRequestOutcomes,
  makeOctokit,
  renderPrecedentsMarkdown,
  renderScorecardMarkdown,
  type PriorComments,
  type Profile,
  type ReasoningEffort,
} from "@loupe/core";
import { createRootLogger, shutdownLogger } from "@loupe/logger";
import { Command } from "commander";

import { resolveProviders } from "./config";
import { asDirs, loadReviewers, loadSettings } from "./reviewers";
import { formatResult, renderReview, reviewPullRequest } from "./run";

const REASONING: readonly ReasoningEffort[] = ["low", "medium", "high"];
const PRIOR_COMMENTS: readonly PriorComments[] = ["resolve", "delete", "keep"];

function parsePriorComments(
  raw: string | undefined,
): PriorComments | undefined {
  if (raw === undefined) return undefined;
  if ((PRIOR_COMMENTS as readonly string[]).includes(raw)) {
    return raw as PriorComments;
  }
  throw new Error(
    `Invalid --prior-comments "${raw}". Use: ${PRIOR_COMMENTS.join(", ")}`,
  );
}

function parseReasoning(raw: string): ReasoningEffort {
  if ((REASONING as readonly string[]).includes(raw))
    return raw as ReasoningEffort;
  throw new Error(`Invalid --reasoning "${raw}". Use: ${REASONING.join(", ")}`);
}

const PROFILES: readonly Profile[] = ["quiet", "chill", "assertive"];

function parseProfile(raw: string): Profile {
  if ((PROFILES as readonly string[]).includes(raw)) return raw as Profile;
  throw new Error(`Invalid --profile "${raw}". Use: ${PROFILES.join(", ")}`);
}

/** Parse owner/repo/number from a GitHub PR URL or an owner/repo#N shorthand. */
function parsePr(input: string): {
  owner: string;
  repo: string;
  pullNumber: number;
} {
  const match =
    /github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(input) ??
    /^([^/]+)\/([^#]+)#(\d+)$/.exec(input);
  const [, owner, repo, number] = match ?? [];
  if (owner && repo && number) {
    return { owner, repo, pullNumber: Number(number) };
  }
  throw new Error(
    `Could not parse PR "${input}". Use a PR URL or owner/repo#123.`,
  );
}

/** Parse owner/repo from a GitHub repo URL or an owner/repo shorthand. */
function parseRepo(input: string): { owner: string; repo: string } {
  const cleaned = input
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/, "");
  const match =
    /github\.com\/([^/]+)\/([^/]+)$/.exec(cleaned) ??
    /^([^/]+)\/([^/]+)$/.exec(cleaned);
  const [, owner, repo] = match ?? [];
  if (owner && repo) {
    return { owner, repo };
  }
  throw new Error(
    `Could not parse repository "${input}". Use owner/repo or a GitHub repo URL.`,
  );
}

type ScorecardFormat = "md" | "json";
const SCORECARD_FORMATS: readonly ScorecardFormat[] = ["md", "json"];

function parseScorecardFormat(raw: string): ScorecardFormat {
  if ((SCORECARD_FORMATS as readonly string[]).includes(raw)) {
    return raw as ScorecardFormat;
  }
  throw new Error(
    `Invalid --format "${raw}". Use: ${SCORECARD_FORMATS.join(", ")}`,
  );
}

/** GITHUB_TOKEN env, else the gh CLI's token. */
function resolveToken(explicit?: string): string {
  if (explicit) return explicit;
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  const res = spawnSync("gh", ["auth", "token"], { encoding: "utf8" });
  const token = res.status === 0 ? res.stdout.trim() : "";
  if (!token) {
    throw new Error(
      "No token: set GITHUB_TOKEN, pass --token, or run `gh auth login`.",
    );
  }
  return token;
}

const program = new Command();

program
  .name("loupe")
  .description("AI PR reviewer that posts inline comments")
  .version("0.1.0");

program
  .command("review")
  .description("Review a pull request and post inline comments")
  .argument("<pr>", "PR URL (github.com/owner/repo/pull/N) or owner/repo#N")
  .option("-H, --harness <name>", "agent CLI to review with (default whip)")
  .option(
    "-m, --model <name>",
    "model id for the harness (default moonshotai/kimi-k3.1-pro)",
  )
  .option(
    "-r, --reasoning <level>",
    "reasoning effort: low|medium|high (default: harness default)",
  )
  .option(
    "--prompt-file <path>",
    "custom reviewer guidance replacing the default (output contract still enforced)",
  )
  .option("-p, --providers <spec>", "credential provider chain", "env,dotenv")
  .option("-t, --token <token>", "GitHub token (else GITHUB_TOKEN or gh)")
  .option(
    "-w, --workdir <dir>",
    "repo checkout the harness may read",
    process.cwd(),
  )
  .option(
    "-c, --conventions <paths>",
    "convention docs to enforce",
    "CLAUDE.md,AGENTS.md,.loupe.md,CONTRIBUTING.md",
  )
  .option(
    "-d, --dir <dirs>",
    "restrict review to repo directories, comma-separated (e.g. inference,elixir_engine)",
  )
  .option(
    "--config <path>",
    "reviewer-profiles config (.loupe.json) — runs each matching reviewer",
  )
  .option("--reviewer <name>", "run only this named reviewer from --config")
  .option(
    "--no-agentic",
    "review one-shot from the diff only, instead of exploring the checkout with tools",
  )
  .option(
    "--profile <name>",
    "noise profile: quiet|chill|assertive (default chill)",
  )
  .option("--timezone <tz>", "timezone label for the review environment line")
  .option(
    "--ensemble <models>",
    "comma-separated models to ensemble; keep findings a majority agree on",
  )
  .option(
    "--skills <paths>",
    "comma-separated skill paths (SKILL.md or skill dir) to fold into the reviewer",
  )
  .option("--max-turns <n>", "cap the agentic tool loop (default 10)", (v) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n <= 0)
      throw new Error(`Invalid --max-turns "${v}". Use a positive integer.`);
    return n;
  })
  .option(
    "--max-comments <n>",
    "max inline comments per review; extras go to the summary (default 10)",
    (v) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n <= 0)
        throw new Error(
          `Invalid --max-comments "${v}". Use a positive integer.`,
        );
      return n;
    },
  )
  .option("--no-verify", "skip the second-opinion verification pass")
  .option(
    "--no-prompt-cache",
    "don't send a prompt-cache key (for models that reject prompt_cache_key)",
  )
  .option(
    "--prior-comments <policy>",
    "prior inline comments on re-review: resolve (default) | delete | keep",
  )
  .option(
    "--full",
    "review the whole PR instead of the incremental delta",
    false,
  )
  .option("--dry-run", "compute and log the review without posting it", false)
  .option("--infisical-env <env>", "Infisical environment slug")
  .option("--infisical-project <id>", "Infisical project id")
  .action(
    async (
      pr: string,
      opts: {
        harness?: string;
        model?: string;
        reasoning?: string;
        promptFile?: string;
        providers: string;
        token?: string;
        workdir: string;
        conventions: string;
        dir?: string;
        config?: string;
        reviewer?: string;
        agentic: boolean;
        profile?: string;
        timezone?: string;
        maxTurns?: number;
        maxComments?: number;
        ensemble?: string;
        skills?: string;
        verify: boolean;
        promptCache: boolean;
        full: boolean;
        dryRun: boolean;
        priorComments?: string;
        infisicalEnv?: string;
        infisicalProject?: string;
      },
    ) => {
      const logger = createRootLogger("loupe-cli");
      try {
        const { owner, repo, pullNumber } = parsePr(pr);
        // Top-level review defaults from .loupe.json; a flag overrides the file,
        // the file overrides loupe's built-in default.
        const settings = opts.config ? loadSettings(opts.config) : {};
        const harnessName = opts.harness ?? settings.harness ?? "whip";
        const model =
          opts.model ?? settings.model ?? "moonshotai/kimi-k3.1-pro";
        const reasoningRaw = opts.reasoning ?? settings.reasoning;
        const reasoning = reasoningRaw
          ? parseReasoning(reasoningRaw)
          : undefined;
        const priorComments = parsePriorComments(
          opts.priorComments ?? settings.priorComments,
        );
        const profile = parseProfile(
          opts.profile ?? settings.profile ?? "chill",
        );
        const timezone = opts.timezone ?? settings.timezone ?? "UTC";
        const dirs = asDirs(opts.dir) ?? settings.dirs;
        const maxTurns = opts.maxTurns ?? settings.maxTurns;
        const maxComments = opts.maxComments ?? settings.maxComments;
        // --no-prompt-cache explicitly sets false (an override); otherwise defer
        // to the file so a top-level .loupe.json promptCache:false still wins.
        const promptCache =
          opts.promptCache === false ? false : settings.promptCache;
        const ensembleModels = opts.ensemble
          ? opts.ensemble
              .split(",")
              .map((m) => m.trim())
              .filter(Boolean)
          : undefined;
        const skills = opts.skills
          ? opts.skills
              .split(",")
              .map((m) => m.trim())
              .filter(Boolean)
          : undefined;
        const base = {
          token: resolveToken(opts.token),
          owner,
          repo,
          pullNumber,
          harnessName,
          workdir: opts.workdir,
          conventionPaths: opts.conventions
            .split(",")
            .map((p) => p.trim())
            .filter(Boolean),
          providers: resolveProviders(opts.providers, {
            env: opts.infisicalEnv,
            projectId: opts.infisicalProject,
          }),
          dirs,
          dryRun: opts.dryRun,
          verify: opts.verify,
          full: opts.full,
          promptCache,
          ensembleModels,
          skills,
          timezone,
          maxTurns,
          maxComments,
          priorComments,
          whipConfig: settings.whip,
        };

        if (opts.config) {
          let reviewers = loadReviewers(opts.config);
          if (opts.reviewer) {
            reviewers = reviewers.filter((r) => r.name === opts.reviewer);
            if (reviewers.length === 0) {
              throw new Error(`No reviewer named "${opts.reviewer}" in config`);
            }
          }
          logger.info("Running reviewers", {
            reviewers: reviewers.map((r) => r.name),
          });
          // Sequential: harnesses are heavy and may share rate limits. One
          // failed reviewer does not stop the others; the exit code reports it.
          let failed = 0;
          for (const r of reviewers) {
            try {
              const result = await reviewPullRequest({
                ...base,
                reviewerName: r.name,
                guidance: r.guidance,
                include: r.include,
                exclude: r.exclude,
                agentic: r.agentic ?? opts.agentic,
                model: r.model ?? model,
                reasoning: r.reasoning
                  ? parseReasoning(r.reasoning)
                  : reasoning,
                profile: r.profile ?? profile,
                verify: r.verify ?? opts.verify,
                pathInstructions: r.pathInstructions,
                precedentsText: r.precedentsText ?? settings.precedentsText,
                ensembleModels: r.ensemble ?? ensembleModels,
                skills: r.skills ?? skills,
                maxTurns: r.maxTurns ?? maxTurns,
                maxComments: r.maxComments ?? maxComments,
                priorComments: r.priorComments ?? priorComments,
                procedure: r.procedure ?? settings.procedure,
                promptCache: r.promptCache ?? promptCache,
                dirs: r.dirs ?? dirs,
                logger,
              });
              logger.info(`[${r.name}] ${formatResult(result)}`);
              if (opts.dryRun) console.log(renderReview(result));
            } catch (err) {
              failed++;
              logger.error(`[${r.name}] review failed`, {
                error: err instanceof Error ? err.message : String(err),
              });
            }
          }
          if (failed > 0) process.exitCode = 1;
          return;
        }

        const result = await reviewPullRequest({
          ...base,
          agentic: opts.agentic,
          model,
          reasoning,
          profile,
          guidance: opts.promptFile
            ? readFileSync(opts.promptFile, "utf8")
            : undefined,
          precedentsText: settings.precedentsText,
          logger,
        });
        logger.info(formatResult(result));
        if (opts.dryRun) console.log(renderReview(result));
      } finally {
        await shutdownLogger();
      }
    },
  );

program
  .command("scorecard")
  .description(
    "Harvest recent PR review outcomes and render a reviewer precision scorecard",
  )
  .argument("<repo>", "Repository as owner/repo or GitHub URL")
  .option("--limit <n>", "max recent PRs to harvest (default 50)", (v) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n <= 0) {
      throw new Error(`Invalid --limit "${v}". Use a positive integer.`);
    }
    return n;
  })
  .option("--format <fmt>", "output format: md|json", "md")
  .option("--reviewer <name>", "filter findings to a single named reviewer")
  .option(
    "--export-dataset <path>",
    "write labeled findings as JSONL for replay benchmarking",
  )
  .option(
    "--export-precedents <path>",
    "write distilled dismissed-finding precedents Markdown (.loupe/precedents.md)",
  )
  .option("-t, --token <token>", "GitHub token (else GITHUB_TOKEN or gh)")
  .action(
    async (
      repoArg: string,
      opts: {
        limit?: number;
        format: string;
        reviewer?: string;
        exportDataset?: string;
        exportPrecedents?: string;
        token?: string;
      },
    ) => {
      const logger = createRootLogger("loupe-cli");
      try {
        const { owner, repo } = parseRepo(repoArg);
        const format = parseScorecardFormat(opts.format);
        const octokit = makeOctokit(resolveToken(opts.token), logger);

        const prs = await harvestPullRequestOutcomes(octokit, {
          owner,
          repo,
          limit: opts.limit ?? 50,
          reviewerFilter: opts.reviewer,
        });

        const report = buildScorecard(prs, {
          repository: `${owner}/${repo}`,
        });

        if (opts.exportDataset) {
          mkdirSync(dirname(opts.exportDataset), { recursive: true });
          writeFileSync(
            opts.exportDataset,
            buildReplayDatasetJsonl(prs),
            "utf8",
          );
        }

        if (opts.exportPrecedents) {
          mkdirSync(dirname(opts.exportPrecedents), { recursive: true });
          writeFileSync(
            opts.exportPrecedents,
            renderPrecedentsMarkdown(report),
            "utf8",
          );
        }

        if (format === "json") {
          console.log(JSON.stringify(report, null, 2));
        } else {
          console.log(renderScorecardMarkdown(report));
        }
      } finally {
        await shutdownLogger();
      }
    },
  );

program.parseAsync().catch((err: unknown) => {
  console.error("loupe failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});

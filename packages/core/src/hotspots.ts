import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";

import { isShallowGitRepo, minimalGitEnv } from "./github";
import { resolveWithin } from "./paths";
import {
  DEFAULT_PRECEDENTS_MAX_CHARS,
  parsePrecedents,
  selectPrecedents,
} from "./precedents";

const execFileAsync = promisify(execFile);

const GIT_LOG_TIMEOUT_MS = 15_000;
const GIT_LOG_MAX_BUFFER = 4 * 1024 * 1024;
const MAX_COMMITS_PER_FILE = 50;
const MAX_RECENT_FIX_SUBJECTS = 3;
const MAX_SUBJECT_SNIPPET_CHARS = 60;

export const DEFAULT_HOTSPOTS_SINCE_DAYS = 90;
export const DEFAULT_HOTSPOTS_MAX_FILES = 40;
export const DEFAULT_HOTSPOTS_CONCURRENCY = 8;
export const DEFAULT_HOTSPOTS_MAX_CHARS = 2_000;

const FIX_COMMIT_RE = /^fix(?:\(|!?:)|\b(?:hotfix|bugfix|regression)\b/i;
const REVERT_COMMIT_RE = /^revert\b/i;

export type HotspotRisk = "high" | "elevated" | "normal";

export type FileHotspot = {
  readonly path: string;
  readonly commits: number;
  readonly fixCommits: number;
  readonly revertCommits: number;
  readonly fixRatio: number;
  readonly score: number;
  readonly risk: HotspotRisk;
  readonly recentFixSubjects: readonly string[];
};

export type CollectHotspotsOptions = {
  readonly workdir: string;
  readonly files: readonly string[];
  readonly sinceDays?: number;
  readonly maxFiles?: number;
  readonly concurrency?: number;
  /**
   * When `"elevated"`, callers only consume `elevated`/`high` risk hotspots
   * (requiring >= 2 defect commits or >= 6 commits). Lets shallow depth-1
   * checkouts return `[]` after a single `rev-list` probe instead of spawning
   * up to `maxFiles` `git log` subprocesses.
   */
  readonly minRisk?: "normal" | "elevated";
};

function sanitizeRepoRelativePath(
  workdir: string,
  rawPath: string,
): string | undefined {
  const trimmed = rawPath.trim();
  if (!trimmed) return undefined;
  if (
    trimmed.includes("\0") ||
    trimmed.includes("\r") ||
    trimmed.includes("\n")
  ) {
    return undefined;
  }
  if (isAbsolute(trimmed)) return undefined;
  const normalized = trimmed.replace(/^(?:\.\/)+/, "");
  if (!normalized || normalized.startsWith("-")) return undefined;
  try {
    resolveWithin(workdir, normalized);
  } catch {
    return undefined;
  }
  return normalized;
}

function classifyHotspotRisk(
  commits: number,
  fixCommits: number,
  revertCommits: number,
  fixRatio: number,
): HotspotRisk {
  const defectCommits = fixCommits + revertCommits;
  if (defectCommits >= 3 || (commits >= 8 && fixRatio >= 0.35)) {
    return "high";
  }
  if (defectCommits >= 2 || commits >= 6) {
    return "elevated";
  }
  return "normal";
}

async function inspectFileChurn(
  workdir: string,
  filePath: string,
  sinceDays: number,
): Promise<FileHotspot | undefined> {
  let stdout: string;
  try {
    const res = await execFileAsync(
      "git",
      [
        "log",
        `--since=${sinceDays} days ago`,
        "--no-merges",
        "--format=%H%x09%s",
        "-n",
        String(MAX_COMMITS_PER_FILE),
        "--",
        filePath,
      ],
      {
        cwd: workdir,
        env: minimalGitEnv(),
        encoding: "utf8",
        timeout: GIT_LOG_TIMEOUT_MS,
        maxBuffer: GIT_LOG_MAX_BUFFER,
      },
    );
    stdout = res.stdout;
  } catch {
    return undefined;
  }

  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return undefined;

  const commits = lines.length;
  let fixCommits = 0;
  let revertCommits = 0;
  const recentFixSubjects: string[] = [];

  for (const line of lines) {
    const tabIdx = line.indexOf("\t");
    const subject = tabIdx >= 0 ? line.slice(tabIdx + 1).trim() : "";
    if (!subject) continue;

    if (REVERT_COMMIT_RE.test(subject)) {
      revertCommits += 1;
      if (recentFixSubjects.length < MAX_RECENT_FIX_SUBJECTS) {
        recentFixSubjects.push(subject);
      }
    } else if (FIX_COMMIT_RE.test(subject)) {
      fixCommits += 1;
      if (recentFixSubjects.length < MAX_RECENT_FIX_SUBJECTS) {
        recentFixSubjects.push(subject);
      }
    }
  }

  const fixRatio = commits > 0 ? (fixCommits + revertCommits) / commits : 0;
  const score = commits + fixCommits * 2 + revertCommits * 3;
  const risk = classifyHotspotRisk(
    commits,
    fixCommits,
    revertCommits,
    fixRatio,
  );

  return {
    path: filePath,
    commits,
    fixCommits,
    revertCommits,
    fixRatio,
    score,
    risk,
    recentFixSubjects,
  };
}

/**
 * Collect git churn and fix/revert history for a set of repo-relative files
 * using bounded concurrency. Skips paths that escape `workdir`, start with `-`,
 * have no history (for example shallow clones), or fail `git log`.
 */
export async function collectChurnHotspots(
  opts: CollectHotspotsOptions,
): Promise<FileHotspot[]> {
  if (!existsSync(opts.workdir)) return [];
  try {
    if (!statSync(opts.workdir).isDirectory()) return [];
  } catch {
    return [];
  }

  const sinceDays =
    opts.sinceDays !== undefined &&
    Number.isFinite(opts.sinceDays) &&
    opts.sinceDays > 0
      ? Math.floor(opts.sinceDays)
      : DEFAULT_HOTSPOTS_SINCE_DAYS;
  const maxFiles =
    opts.maxFiles !== undefined && Number.isFinite(opts.maxFiles)
      ? Math.max(0, Math.floor(opts.maxFiles))
      : DEFAULT_HOTSPOTS_MAX_FILES;
  const concurrency =
    opts.concurrency !== undefined &&
    Number.isFinite(opts.concurrency) &&
    opts.concurrency > 0
      ? Math.floor(opts.concurrency)
      : DEFAULT_HOTSPOTS_CONCURRENCY;

  if (maxFiles === 0 || opts.files.length === 0) return [];

  const uniqueFiles: string[] = [];
  const seen = new Set<string>();
  for (const raw of opts.files) {
    const clean = sanitizeRepoRelativePath(opts.workdir, raw);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    uniqueFiles.push(clean);
    if (uniqueFiles.length >= maxFiles) break;
  }

  if (uniqueFiles.length === 0) return [];

  if (isShallowGitRepo(opts.workdir)) {
    try {
      const revList = await execFileAsync(
        "git",
        ["rev-list", "--count", "--max-count=2", "HEAD"],
        {
          cwd: opts.workdir,
          env: minimalGitEnv(),
          encoding: "utf8",
          timeout: GIT_LOG_TIMEOUT_MS,
          maxBuffer: 64 * 1024,
        },
      );
      const count = Number.parseInt(revList.stdout.trim(), 10);
      if (Number.isFinite(count)) {
        if (count <= 0) return [];
        if (count <= 1 && opts.minRisk === "elevated") return [];
      }
    } catch {
      // Fall through to standard per-file inspection if rev-list fails.
    }
  }

  const results: FileHotspot[] = [];
  let cursor = 0;
  const workerCount = Math.min(concurrency, uniqueFiles.length);

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < uniqueFiles.length) {
        const idx = cursor;
        cursor += 1;
        const filePath = uniqueFiles[idx];
        if (!filePath) continue;
        const hotspot = await inspectFileChurn(
          opts.workdir,
          filePath,
          sinceDays,
        );
        if (hotspot) results.push(hotspot);
      }
    }),
  );

  return results.sort(
    (a, b) =>
      b.score - a.score ||
      b.fixCommits + b.revertCommits - (a.fixCommits + a.revertCommits) ||
      b.commits - a.commits ||
      a.path.localeCompare(b.path),
  );
}

function escapeCell(value: string): string {
  return value.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
}

function truncateText(value: string, max: number): string {
  if (value.length <= max) return value;
  if (max <= 3) return value.slice(0, max);
  return `${value.slice(0, max - 3).trimEnd()}...`;
}

/**
 * Format only `high` and `elevated` churn hotspots into a compact Markdown
 * table bounded to `maxChars`. Returns `""` when no elevated/high hotspots exist.
 */
export function formatHotspotsForPrompt(
  hotspots: readonly FileHotspot[],
  maxChars = DEFAULT_HOTSPOTS_MAX_CHARS,
): string {
  if (maxChars <= 0) return "";
  const flagged = hotspots
    .filter((h) => h.risk === "high" || h.risk === "elevated")
    .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  if (flagged.length === 0) return "";

  const headerLines = [
    "| File | Risk | Commits | Fixes | Reverts | Recent Fixes |",
    "| --- | --- | ---: | ---: | ---: | --- |",
  ];
  const header = headerLines.join("\n");

  const rows = flagged.map((h) => {
    const subjects =
      h.recentFixSubjects
        .slice(0, MAX_RECENT_FIX_SUBJECTS)
        .map((s) => truncateText(escapeCell(s), MAX_SUBJECT_SNIPPET_CHARS))
        .join("; ") || "-";
    return `| \`${escapeCell(h.path)}\` | ${h.risk} | ${h.commits} | ${h.fixCommits} | ${h.revertCommits} | ${subjects} |`;
  });

  const firstRow = rows[0];
  if (!firstRow) return "";

  if (header.length + 1 + firstRow.length > maxChars) {
    // Fall back to a compact bullet list when maxChars is tighter than a table.
    const bullets: string[] = [];
    let used = 0;
    for (const h of flagged) {
      const line = `- \`${escapeCell(h.path)}\` (${h.risk}, ${h.commits}c/${h.fixCommits}f/${h.revertCommits}r)`;
      const sep = bullets.length > 0 ? 1 : 0;
      if (used + sep + line.length > maxChars) {
        if (bullets.length === 0) {
          return truncateText(line, maxChars);
        }
        break;
      }
      bullets.push(line);
      used += sep + line.length;
    }
    return bullets.join("\n");
  }

  const lines: string[] = [...headerLines];
  let used = header.length;
  let included = 0;

  for (const row of rows) {
    const nextLen = used + 1 + row.length;
    if (nextLen > maxChars) break;
    lines.push(row);
    used = nextLen;
    included += 1;
  }

  const omitted = rows.length - included;
  if (omitted > 0) {
    const suffix = `\n... (${omitted} more hotspot(s) omitted)`;
    if (used + suffix.length <= maxChars) {
      return `${lines.join("\n")}${suffix}`;
    }
  }

  return lines.join("\n");
}

/**
 * Load path-scoped incident/postmortem lessons from an in-workspace Markdown
 * file formatted with `## <glob>` sections (matching `precedents.ts`). Returns
 * `""` when the file is missing, unreadable, empty, or escapes `workdir`.
 */
export function loadIncidentMemory(
  workdir: string,
  incidentFile: string,
  changedPaths: readonly string[],
  maxChars = DEFAULT_PRECEDENTS_MAX_CHARS,
): string {
  if (!incidentFile.trim() || maxChars <= 0) return "";
  try {
    const abs = resolveWithin(workdir, incidentFile);
    if (!existsSync(abs) || !statSync(abs).isFile()) return "";
    const markdown = readFileSync(abs, "utf8");
    if (parsePrecedents(markdown).length === 0) return "";
    return selectPrecedents(markdown, changedPaths, maxChars);
  } catch {
    return "";
  }
}

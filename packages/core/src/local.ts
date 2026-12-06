import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";

import type { DiffFile } from "./diff";
import { resolveWithin } from "./paths";

const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const DEFAULT_BASE_REFS = [
  "origin/development",
  "origin/main",
  "development",
  "main",
  "HEAD~1",
] as const;

/** Hard ceiling on combined local convention docs to prevent prompt blowup. */
const DEFAULT_MAX_CONVENTIONS_CHARS = 200_000;

export type LocalDiffOptions = {
  readonly base?: string;
  readonly staged?: boolean;
  readonly uncommitted?: boolean;
};

export type LocalDiffContext = {
  readonly baseRef: string;
  readonly headSha: string;
  readonly title: string;
  readonly description: string;
  readonly files: readonly DiffFile[];
  readonly headPaths: ReadonlySet<string>;
};

/** Decode git's C-style double-quoted path escapes (octal UTF-8 and standard escapes). */
function unquoteGitPath(raw: string): string {
  const trimmed = raw.trimEnd();
  if (
    !trimmed.startsWith('"') ||
    !trimmed.endsWith('"') ||
    trimmed.length < 2
  ) {
    return trimmed;
  }
  const inner = trimmed.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch !== "\\") {
      const encoded = Buffer.from(ch ?? "", "utf8");
      for (const b of encoded) bytes.push(b);
      continue;
    }
    const next = inner[i + 1];
    if (next === undefined) {
      bytes.push(0x5c);
      break;
    }
    // Three-digit octal byte escape (e.g. \303\251 for UTF-8 e-acute).
    if (/^[0-7]{3}/.test(inner.slice(i + 1, i + 4))) {
      bytes.push(Number.parseInt(inner.slice(i + 1, i + 4), 8));
      i += 3;
      continue;
    }
    i += 1;
    switch (next) {
      case "a":
        bytes.push(0x07);
        break;
      case "b":
        bytes.push(0x08);
        break;
      case "f":
        bytes.push(0x0c);
        break;
      case "n":
        bytes.push(0x0a);
        break;
      case "r":
        bytes.push(0x0d);
        break;
      case "t":
        bytes.push(0x09);
        break;
      case "v":
        bytes.push(0x0b);
        break;
      case "\\":
        bytes.push(0x5c);
        break;
      case '"':
        bytes.push(0x22);
        break;
      default: {
        const encoded = Buffer.from(next, "utf8");
        for (const b of encoded) bytes.push(b);
        break;
      }
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function stripDiffPrefix(raw: string, prefix: "a/" | "b/"): string {
  // Strip optional tab-separated timestamp outside quotes if present.
  const withoutTab = raw.startsWith('"') ? raw : (raw.split("\t")[0] ?? raw);
  const unquoted = unquoteGitPath(withoutTab);
  return unquoted.startsWith(prefix) ? unquoted.slice(prefix.length) : unquoted;
}

/** Read one quoted or space-delimited token from `diff --git ...` header. */
function readQuotedToken(
  input: string,
  start: number,
): { token: string; end: number } | undefined {
  if (input[start] !== '"') return undefined;
  let i = start + 1;
  while (i < input.length) {
    if (input[i] === "\\") {
      i += 2;
      continue;
    }
    if (input[i] === '"') {
      return { token: input.slice(start, i + 1), end: i + 1 };
    }
    i += 1;
  }
  return undefined;
}

/** Extract `a/` and `b/` paths from a `diff --git <aPath> <bPath>` header line. */
function parseDiffGitHeader(line: string): {
  aPath?: string;
  bPath?: string;
} {
  const rest = line.slice("diff --git ".length);
  if (rest.startsWith('"')) {
    const first = readQuotedToken(rest, 0);
    if (first) {
      const remainder = rest.slice(first.end).trimStart();
      const second = remainder.startsWith('"')
        ? readQuotedToken(remainder, 0)?.token
        : remainder;
      return {
        aPath: stripDiffPrefix(first.token, "a/"),
        bPath: second ? stripDiffPrefix(second, "b/") : undefined,
      };
    }
  }

  // Exact symmetric unquoted match: `a/<path> b/<path>` (handles spaces in paths).
  if (rest.length % 2 === 1) {
    const mid = (rest.length - 1) / 2;
    if (rest[mid] === " ") {
      const left = rest.slice(0, mid);
      const right = rest.slice(mid + 1);
      if (
        left.startsWith("a/") &&
        right.startsWith("b/") &&
        left.slice(2) === right.slice(2)
      ) {
        return { aPath: left.slice(2), bPath: right.slice(2) };
      }
    }
  }

  // Second token quoted: `a/<unquoted> "b/<quoted>"`.
  const quotedSecond = rest.indexOf(' "b/');
  if (quotedSecond > 0) {
    return {
      aPath: stripDiffPrefix(rest.slice(0, quotedSecond), "a/"),
      bPath: stripDiffPrefix(rest.slice(quotedSecond + 1), "b/"),
    };
  }

  const sepIdx = rest.lastIndexOf(" b/");
  if (sepIdx > 0) {
    return {
      aPath: stripDiffPrefix(rest.slice(0, sepIdx), "a/"),
      bPath: stripDiffPrefix(rest.slice(sepIdx + 1), "b/"),
    };
  }
  return {};
}

/**
 * Parse standard `git diff --no-ext-diff -U3` output into `DiffFile[]`.
 * Handles new files, deleted files, renames (`rename to`), binary files
 * (omits patch), and `a/`/`b/` prefixes including spaces and git C-quoted paths.
 */
export function parseUnifiedDiff(rawDiff: string): DiffFile[] {
  if (!rawDiff.trim()) return [];
  const normalized = rawDiff.replace(/\r\n/g, "\n");
  const lines = normalized.endsWith("\n")
    ? normalized.slice(0, -1).split("\n")
    : normalized.split("\n");

  const blocks: string[][] = [];
  let current: string[] | undefined;
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      current = [line];
      blocks.push(current);
    } else if (current) {
      current.push(line);
    }
  }

  const files: DiffFile[] = [];
  for (const block of blocks) {
    const headerLine = block[0];
    if (!headerLine) continue;
    const { aPath, bPath } = parseDiffGitHeader(headerLine);
    let renameTo: string | undefined;
    let plusPath: string | undefined;
    let minusPath: string | undefined;
    let isBinary = false;
    let hunkStart = -1;

    for (let i = 1; i < block.length; i++) {
      const line = block[i] ?? "";
      if (line.startsWith("@@ ")) {
        hunkStart = i;
        break;
      }
      if (line.startsWith("rename to ")) {
        renameTo = unquoteGitPath(line.slice("rename to ".length));
      } else if (line.startsWith("+++ ")) {
        const raw = line.slice("+++ ".length);
        if (raw.trim() !== "/dev/null") {
          plusPath = stripDiffPrefix(raw, "b/");
        }
      } else if (line.startsWith("--- ")) {
        const raw = line.slice("--- ".length);
        if (raw.trim() !== "/dev/null") {
          minusPath = stripDiffPrefix(raw, "a/");
        }
      } else if (
        line.startsWith("Binary files ") ||
        line === "GIT binary patch"
      ) {
        isBinary = true;
      }
    }

    const path = renameTo ?? plusPath ?? minusPath ?? bPath ?? aPath;
    if (!path) continue;
    const patch =
      isBinary || hunkStart < 0 ? undefined : block.slice(hunkStart).join("\n");
    files.push({ path, patch });
  }
  return files;
}

function runGit(workdir: string, args: readonly string[]) {
  return spawnSync("git", args, {
    cwd: workdir,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER,
  });
}

/**
 * Detect the best local base ref using `git rev-parse --verify` in order:
 * `origin/development`, `origin/main`, `development`, `main`, `HEAD~1`.
 */
export function detectDefaultBaseRef(workdir: string): string {
  for (const candidate of DEFAULT_BASE_REFS) {
    const res = runGit(workdir, [
      "rev-parse",
      "--verify",
      "--quiet",
      candidate,
    ]);
    if (res.status === 0) return candidate;
  }
  throw new Error(
    `Could not detect a default base ref (tried ${DEFAULT_BASE_REFS.join(", ")}). Pass --base <ref>, --staged, or --uncommitted.`,
  );
}

const MAX_UNTRACKED_FILES = 200;
const MAX_UNTRACKED_FILE_BYTES = 256 * 1024;

function buildUntrackedDiffFiles(
  workdir: string,
  trackedPaths: ReadonlySet<string>,
): DiffFile[] {
  const lsRes = runGit(workdir, [
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
  ]);
  if (lsRes.status !== 0 || !lsRes.stdout) return [];

  const relPaths = lsRes.stdout
    .split("\0")
    .filter((p) => p.length > 0 && !trackedPaths.has(p))
    .slice(0, MAX_UNTRACKED_FILES);

  const extra: DiffFile[] = [];
  for (const relPath of relPaths) {
    const absPath = resolveWithin(workdir, relPath);
    if (!absPath) continue;
    let buf: Buffer;
    try {
      const st = statSync(absPath);
      if (!st.isFile() || st.size === 0 || st.size > MAX_UNTRACKED_FILE_BYTES) {
        continue;
      }
      buf = readFileSync(absPath);
    } catch {
      continue;
    }
    // Skip binary files containing NUL bytes.
    if (buf.includes(0)) continue;
    const content = buf.toString("utf8");
    const lines = content.replace(/\r\n/g, "\n").split("\n");
    if (lines[lines.length - 1] === "") lines.pop();
    if (lines.length === 0) continue;
    const header =
      lines.length === 1 ? "@@ -0,0 +1 @@" : `@@ -0,0 +1,${lines.length} @@`;
    const patch = [header, ...lines.map((line) => `+${line}`)].join("\n");
    extra.push({ path: relPath, patch });
  }
  return extra;
}

/**
 * Collect the local git diff and metadata from `workdir` without GitHub API access.
 * Supports `--staged`, `--uncommitted` (tracked + untracked files), and branch diff (`<merge-base>...HEAD`).
 */
export function collectLocalDiff(
  workdir: string,
  opts: LocalDiffOptions = {},
): LocalDiffContext {
  if (opts.staged && opts.uncommitted) {
    throw new Error("Cannot combine --staged and --uncommitted.");
  }
  const gitCheck = runGit(workdir, ["rev-parse", "--git-dir"]);
  if (gitCheck.status !== 0 || gitCheck.error) {
    throw new Error(
      `Not a git repository: "${workdir}"${gitCheck.stderr ? ` (${gitCheck.stderr.trim()})` : ""}`,
    );
  }

  let baseRef: string;
  let diffArgs: readonly string[];
  let workingTreeMode = false;

  if (opts.staged) {
    baseRef = "HEAD";
    diffArgs = ["diff", "--cached", "--no-ext-diff", "-U3", "--"];
    workingTreeMode = true;
  } else if (opts.uncommitted) {
    baseRef = "HEAD";
    diffArgs = ["diff", "HEAD", "--no-ext-diff", "-U3", "--"];
    workingTreeMode = true;
  } else {
    baseRef = opts.base ?? detectDefaultBaseRef(workdir);
    const resolvedBaseRes = runGit(workdir, [
      "rev-parse",
      "--verify",
      "--end-of-options",
      `${baseRef}^{commit}`,
    ]);
    const resolvedBase =
      resolvedBaseRes.status === 0 ? resolvedBaseRes.stdout.trim() : "";
    if (!resolvedBase) {
      const detail =
        resolvedBaseRes.stderr?.trim() || "not a valid commit or ref";
      throw new Error(`Invalid base ref "${baseRef}": ${detail}`);
    }
    const resolvedHeadRes = runGit(workdir, [
      "rev-parse",
      "--verify",
      "HEAD^{commit}",
    ]);
    const resolvedHead =
      resolvedHeadRes.status === 0 ? resolvedHeadRes.stdout.trim() : "";
    if (!resolvedHead) {
      throw new Error("Cannot resolve HEAD to a commit.");
    }
    const mb = runGit(workdir, [
      "merge-base",
      "--",
      resolvedBase,
      resolvedHead,
    ]);
    const mergeBase = mb.status === 0 ? mb.stdout.trim() : "";
    if (!mergeBase) {
      const detail = mb.stderr?.trim() || "histories have no common ancestor";
      throw new Error(
        `No merge base found between "${baseRef}" and HEAD: ${detail}`,
      );
    }
    diffArgs = [
      "diff",
      "--no-ext-diff",
      "-U3",
      `${mergeBase}...${resolvedHead}`,
      "--",
    ];
  }

  const diffRes = runGit(workdir, diffArgs);
  if (diffRes.status !== 0 || diffRes.error) {
    const detail =
      diffRes.stderr?.trim() || diffRes.error?.message || "git diff failed";
    throw new Error(`git ${diffArgs.join(" ")} failed: ${detail}`);
  }

  const files = parseUnifiedDiff(diffRes.stdout);
  if (opts.uncommitted) {
    const tracked = new Set(files.map((f) => f.path));
    files.push(...buildUntrackedDiffFiles(workdir, tracked));
  }
  const headPaths = new Set(files.map((f) => f.path));

  let headSha = "working-tree";
  if (!workingTreeMode) {
    const status = runGit(workdir, ["status", "--porcelain"]);
    const isDirty = status.status === 0 && status.stdout.trim().length > 0;
    if (!isDirty) {
      const rev = runGit(workdir, ["rev-parse", "HEAD"]);
      const sha = rev.status === 0 ? rev.stdout.trim() : "";
      if (sha) headSha = sha;
    }
  }

  const subjectRes = runGit(workdir, ["log", "-1", "--pretty=%s"]);
  const subject = subjectRes.status === 0 ? subjectRes.stdout.trim() : "";
  let title = subject;
  if (!title) {
    const branchRes = runGit(workdir, ["rev-parse", "--abbrev-ref", "HEAD"]);
    const branch = branchRes.status === 0 ? branchRes.stdout.trim() : "";
    title = branch && branch !== "HEAD" ? branch : "Local changes";
  }

  const bodyRes = runGit(workdir, ["log", "-1", "--pretty=%b"]);
  const description = bodyRes.status === 0 ? bodyRes.stdout.trim() : "";

  return {
    baseRef,
    headSha,
    title,
    description,
    files,
    headPaths,
  };
}

/**
 * Load convention documents (e.g. CLAUDE.md, AGENTS.md) directly from the local
 * checkout. Enforces workspace containment via {@link resolveWithin}, deduplicates
 * symlinks via `realpathSync` and identical content via SHA-256 hash, and respects
 * a combined character budget.
 */
export function loadLocalConventions(
  workdir: string,
  paths: readonly string[],
  maxChars: number = DEFAULT_MAX_CONVENTIONS_CHARS,
): { text: string; found: string[] } {
  const parts: string[] = [];
  const found: string[] = [];
  const seenRealPaths = new Set<string>();
  const seenContent = new Set<string>();
  let usedChars = 0;

  for (const relPath of paths) {
    let abs: string;
    try {
      abs = resolveWithin(workdir, relPath);
    } catch {
      // Skip paths that escape the workspace root (traversal or outside symlink).
      continue;
    }
    if (!existsSync(abs)) continue;
    let isFile = false;
    try {
      isFile = statSync(abs).isFile();
    } catch {
      continue;
    }
    if (!isFile) continue;

    let real: string;
    try {
      real = realpathSync(abs);
    } catch {
      continue;
    }
    if (seenRealPaths.has(real)) continue;
    seenRealPaths.add(real);

    let content: string;
    try {
      content = readFileSync(real, "utf8");
    } catch {
      continue;
    }
    const normalized = content.trim();
    if (!normalized) continue;
    const digest = createHash("sha256").update(normalized).digest("hex");
    if (seenContent.has(digest)) continue;
    seenContent.add(digest);

    const section = `# ${relPath}\n\n${content}`;
    const sepLen = parts.length > 0 ? "\n\n---\n\n".length : 0;
    if (maxChars > 0 && usedChars + sepLen + section.length > maxChars) {
      const remaining = maxChars - usedChars - sepLen;
      if (remaining > 200) {
        parts.push(
          `${section.slice(0, remaining - 40)}\n... (truncated to convention budget)`,
        );
        found.push(relPath);
      }
      break;
    }
    parts.push(section);
    found.push(relPath);
    usedChars += sepLen + section.length;
  }

  return { text: parts.join("\n\n---\n\n"), found };
}

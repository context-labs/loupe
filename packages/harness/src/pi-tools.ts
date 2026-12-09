import { spawn } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

import type {
  AgentInitialState,
  AgentTool,
  AgentToolResult,
} from "@earendil-works/pi-agent-core";
import {
  arr,
  bool,
  int,
  obj,
  oneOf,
  opt,
  str,
} from "@earendil-works/pi-schema";

import { redactSecrets } from "./trace";

export type PiToolList = NonNullable<AgentInitialState["tools"]>;
type PiTool = PiToolList[number];

const SKIP_DIRS = new Set([".git", "node_modules"]);

const MAX_READ_LINES = 400;
const MAX_READ_BYTES = 48 * 1024;
const MAX_GREP_MATCHES = 200;
const DEFAULT_GREP_MATCHES = 50;
const MAX_GREP_LINE_CHARS = 300;
const MAX_GREP_FILE_BYTES = 2 * 1024 * 1024;
const MAX_ALLOWED_EXTERNAL_GREP_BYTES = 16 * 1024 * 1024;
const MAX_FIND_RESULTS = 500;
const DEFAULT_FIND_RESULTS = 200;
const MAX_TOOL_OUTPUT_BYTES = 32 * 1024;
const GIT_TIMEOUT_MS = 15_000;

export const ALLOWED_GIT_SUBCOMMANDS = [
  "log",
  "show",
  "blame",
  "status",
  "diff",
] as const;

type AllowedGitSubcommand = (typeof ALLOWED_GIT_SUBCOMMANDS)[number];

type GitOptionSpec = {
  readonly kind: "bool" | "value" | "optional-value";
  readonly valuePattern?: RegExp;
};

const INT_VALUE = /^\d+$/;
const DIFF_FILTER_VALUE = /^[ACDMRTUXB*]+$/i;
const WORD_DIFF_VALUE = /^(?:color|plain|porcelain|none)$/;
const BLAME_LINE_RANGE = /^(?:\d+|[+-]\d+)(?:,(?:\d+|[+-]\d+))?$/;
const UNTRACKED_VALUE = /^(?:no|normal|all)$/;
const PORCELAIN_VERSION = /^v[12]$/;
const COLOR_VALUE = /^(?:never|auto)$/;

function boolOpts(names: readonly string[]): Record<string, GitOptionSpec> {
  const map: Record<string, GitOptionSpec> = {};
  for (const name of names) {
    map[name] = { kind: "bool" };
  }
  return map;
}

const COMMON_DIFF_BOOL_OPTS = [
  "--stat",
  "--numstat",
  "--shortstat",
  "--name-only",
  "--name-status",
  "--summary",
  "-p",
  "--patch",
  "-s",
  "--no-patch",
  "-w",
  "--ignore-all-space",
  "-b",
  "--ignore-space-change",
  "--ignore-blank-lines",
  "-M",
  "-C",
  "--raw",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
] as const;

const ALLOWED_GIT_OPTIONS: Record<
  AllowedGitSubcommand,
  Record<string, GitOptionSpec>
> = {
  log: {
    ...boolOpts([
      ...COMMON_DIFF_BOOL_OPTS,
      "--oneline",
      "--first-parent",
      "--no-merges",
      "--merges",
      "--follow",
      "--graph",
      "--decorate",
      "--no-decorate",
      "--all",
      "--reverse",
      "--date-order",
      "--topo-order",
      "--author-date-order",
      "--abbrev-commit",
      "--no-abbrev-commit",
    ]),
    "-n": { kind: "value", valuePattern: INT_VALUE },
    "--max-count": { kind: "value", valuePattern: INT_VALUE },
    "--skip": { kind: "value", valuePattern: INT_VALUE },
    "-U": { kind: "value", valuePattern: INT_VALUE },
    "--unified": { kind: "value", valuePattern: INT_VALUE },
    "--abbrev": { kind: "optional-value", valuePattern: INT_VALUE },
    "--since": { kind: "value" },
    "--after": { kind: "value" },
    "--until": { kind: "value" },
    "--before": { kind: "value" },
    "--author": { kind: "value" },
    "--committer": { kind: "value" },
    "--grep": { kind: "value" },
    "--format": { kind: "value" },
    "--pretty": { kind: "value" },
    "--date": { kind: "value" },
    "-S": { kind: "value" },
    "-G": { kind: "value" },
    "--diff-filter": { kind: "value", valuePattern: DIFF_FILTER_VALUE },
    "--color": { kind: "optional-value", valuePattern: COLOR_VALUE },
  },
  show: {
    ...boolOpts([
      ...COMMON_DIFF_BOOL_OPTS,
      "--oneline",
      "-q",
      "--quiet",
      "--abbrev-commit",
      "--no-abbrev-commit",
    ]),
    "-U": { kind: "value", valuePattern: INT_VALUE },
    "--unified": { kind: "value", valuePattern: INT_VALUE },
    "--abbrev": { kind: "optional-value", valuePattern: INT_VALUE },
    "--format": { kind: "value" },
    "--pretty": { kind: "value" },
    "--date": { kind: "value" },
    "--diff-filter": { kind: "value", valuePattern: DIFF_FILTER_VALUE },
    "--word-diff": { kind: "optional-value", valuePattern: WORD_DIFF_VALUE },
    "--color": { kind: "optional-value", valuePattern: COLOR_VALUE },
  },
  diff: {
    ...boolOpts([
      ...COMMON_DIFF_BOOL_OPTS,
      "--cached",
      "--staged",
      "--check",
      "-W",
      "--function-context",
    ]),
    "-U": { kind: "value", valuePattern: INT_VALUE },
    "--unified": { kind: "value", valuePattern: INT_VALUE },
    "--abbrev": { kind: "optional-value", valuePattern: INT_VALUE },
    "--diff-filter": { kind: "value", valuePattern: DIFF_FILTER_VALUE },
    "-S": { kind: "value" },
    "-G": { kind: "value" },
    "--word-diff": { kind: "optional-value", valuePattern: WORD_DIFF_VALUE },
    "--word-diff-regex": { kind: "value" },
    "--color": { kind: "optional-value", valuePattern: COLOR_VALUE },
  },
  blame: {
    ...boolOpts([
      "--porcelain",
      "--line-porcelain",
      "--incremental",
      "-e",
      "--show-email",
      "-f",
      "--show-name",
      "-n",
      "--show-number",
      "-s",
      "-l",
      "-t",
      "-w",
      "-M",
      "-C",
      "--first-parent",
      "--no-progress",
    ]),
    "-L": { kind: "value", valuePattern: BLAME_LINE_RANGE },
    "--since": { kind: "value" },
    "--date": { kind: "value" },
    "--abbrev": { kind: "optional-value", valuePattern: INT_VALUE },
  },
  status: {
    ...boolOpts([
      "-s",
      "--short",
      "-b",
      "--branch",
      "--ignored",
      "--no-renames",
      "--renames",
    ]),
    "--porcelain": {
      kind: "optional-value",
      valuePattern: PORCELAIN_VERSION,
    },
    "-u": { kind: "optional-value", valuePattern: UNTRACKED_VALUE },
    "--untracked-files": {
      kind: "optional-value",
      valuePattern: UNTRACKED_VALUE,
    },
  },
};

const ALLOWED_GIT_SHORTHANDS: Record<AllowedGitSubcommand, readonly RegExp[]> =
  {
    log: [/^-\d+$/, /^-n\d+$/, /^-U\d+$/, /^-[MC]\d*%?$/],
    show: [/^-U\d+$/, /^-[MC]\d*%?$/],
    diff: [/^-U\d+$/, /^-[MC]\d*%?$/],
    blame: [/^-L(?:\d+|[+-]\d+)(?:,(?:\d+|[+-]\d+))?$/, /^-[MC]\d*$/],
    status: [/^-u(?:no|normal|all)$/],
  };

function containsPath(parent: string, child: string): boolean {
  if (child === parent) return true;
  const prefix = parent.endsWith(sep) ? parent : parent + sep;
  return child.startsWith(prefix);
}

/**
 * Resolve `targetPath` against `workdir` and reject any traversal or symlink
 * that escapes `workdir`. Checks both existing targets and nearest existing
 * ancestors so write targets and dangling symlinks cannot escape either.
 */
export function resolveJailedPath(workdir: string, targetPath: string): string {
  if (!targetPath || targetPath.includes("\0")) {
    throw new Error(`Invalid path "${targetPath}"`);
  }
  const base = resolve(workdir);
  const realBase = existsSync(base) ? realpathSync(base) : base;
  const abs = resolve(base, targetPath);
  if (!containsPath(base, abs)) {
    throw new Error(`Path "${targetPath}" escapes workdir`);
  }

  // Check if the target itself exists or is a symlink (including broken links).
  let lstatEntry: Stats | undefined;
  try {
    lstatEntry = lstatSync(abs);
  } catch {
    lstatEntry = undefined;
  }

  if (lstatEntry) {
    if (!existsSync(abs)) {
      throw new Error(`Path "${targetPath}" is a broken symlink`);
    }
    const real = realpathSync(abs);
    if (!containsPath(realBase, real)) {
      throw new Error(`Path "${targetPath}" escapes workdir via symlink`);
    }
    return real;
  }

  // Target does not exist yet: walk up to the nearest existing ancestor
  // (using lstat so broken symlinks are caught instead of skipped) and confirm
  // it resolves inside `realBase`.
  let ancestor = dirname(abs);
  for (;;) {
    let ancestorStat: Stats | undefined;
    try {
      ancestorStat = lstatSync(ancestor);
    } catch {
      ancestorStat = undefined;
    }
    if (ancestorStat) {
      if (!existsSync(ancestor)) {
        throw new Error(`Path "${targetPath}" traverses a broken symlink`);
      }
      break;
    }
    const parent = dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  const realAncestor = existsSync(ancestor) ? realpathSync(ancestor) : ancestor;
  if (!containsPath(realBase, realAncestor)) {
    throw new Error(`Path "${targetPath}" escapes workdir via symlink`);
  }
  const tail = relative(ancestor, abs);
  const canonical = tail ? resolve(realAncestor, tail) : realAncestor;
  if (!containsPath(realBase, canonical)) {
    throw new Error(`Path "${targetPath}" escapes workdir`);
  }
  return canonical;
}

function assertNotGitDir(
  realBase: string,
  resolvedPath: string,
  targetPath: string,
): void {
  const rel = relative(realBase, resolvedPath).replace(/\\/g, "/");
  if (rel === ".git" || rel.startsWith(".git/")) {
    throw new Error(`Refusing to modify .git path "${targetPath}"`);
  }
}

function isBinaryBuffer(buf: Buffer): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, 8192));
  return sample.includes(0);
}

function globToRegExp(pattern: string): RegExp {
  let regex = "^";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          regex += "(?:.*/)?";
          i += 3;
          continue;
        }
        regex += ".*";
        i += 2;
        continue;
      }
      regex += "[^/]*";
      i += 1;
      continue;
    }
    if (ch === "?") {
      regex += "[^/]";
      i += 1;
      continue;
    }
    if (ch === "{") {
      const close = pattern.indexOf("}", i + 1);
      if (close !== -1) {
        const parts = pattern
          .slice(i + 1, close)
          .split(",")
          .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
        regex += `(?:${parts.join("|")})`;
        i = close + 1;
        continue;
      }
    }
    if (ch !== undefined) {
      regex += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
    i += 1;
  }
  regex += "$";
  return new RegExp(regex);
}

function matchesGlob(relPath: string, glob: string): boolean {
  const normalized = glob.replace(/\\/g, "/").replace(/^\.\//, "");
  const re = globToRegExp(normalized);
  if (normalized.includes("/")) {
    return re.test(relPath);
  }
  return re.test(basename(relPath)) || re.test(relPath);
}

function walkJailedFiles(
  realBase: string,
  startDir: string,
  onFile: (absPath: string, relPath: string) => boolean,
): void {
  const visitedDirs = new Set<string>();

  const visit = (dir: string): boolean => {
    let realDir: string;
    try {
      realDir = realpathSync(dir);
    } catch {
      return true;
    }
    if (!containsPath(realBase, realDir) || visitedDirs.has(realDir)) {
      return true;
    }
    visitedDirs.add(realDir);

    let entries;
    try {
      entries = readdirSync(realDir, { withFileTypes: true });
    } catch {
      return true;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const fullPath = join(realDir, entry.name);
      let realEntry: string;
      let st;
      try {
        realEntry = realpathSync(fullPath);
        if (!containsPath(realBase, realEntry)) continue;
        st = statSync(realEntry);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (!visit(realEntry)) return false;
      } else if (st.isFile()) {
        const rel = relative(realBase, realEntry).replace(/\\/g, "/");
        if (!onFile(realEntry, rel)) return false;
      }
    }
    return true;
  };

  visit(startDir);
}

function textResult(
  text: string,
  secrets: readonly string[],
  isError = false,
): AgentToolResult<undefined> {
  return {
    content: [{ type: "text", text: redactSecrets(text, secrets) }],
    details: undefined,
    ...(isError ? { isError: true } : {}),
  };
}

function validateGitOptionValue(
  subcommand: AllowedGitSubcommand,
  flagName: string,
  value: string,
  spec: GitOptionSpec,
): void {
  if (value.includes("\0")) {
    throw new Error("Invalid NUL byte in git argument");
  }
  if (spec.valuePattern && !spec.valuePattern.test(value)) {
    throw new Error(
      `Invalid value "${value}" for git ${subcommand} option "${flagName}"`,
    );
  }
}

function validateGitPositionalArg(
  realBase: string,
  subcommand: AllowedGitSubcommand,
  arg: string,
): void {
  if (subcommand === "status") {
    throw new Error(
      `Positional argument "${arg}" is not allowed for "git status"; pass paths via "paths"`,
    );
  }
  if (
    arg.startsWith("/") ||
    arg.startsWith("\\") ||
    arg.startsWith("~") ||
    /(?:^|[\\/])\.\.(?:$|[\\/])/.test(arg)
  ) {
    throw new Error(`Disallowed path-like git argument "${arg}"`);
  }
  // If a positional token resolves to a filesystem entry in workdir (including
  // a symlink), ensure it stays strictly inside the workdir jail.
  const candidate = resolve(realBase, arg);
  let exists = false;
  try {
    lstatSync(candidate);
    exists = true;
  } catch {
    exists = false;
  }
  if (exists) {
    resolveJailedPath(realBase, arg);
  }
}

/**
 * Validate `git_inspect` arguments against an explicit per-subcommand allowlist
 * of read-only flags and value shapes so unknown flags or git option
 * abbreviations (e.g. `--cont=...` for `--contents=...`) cannot bypass the jail.
 */
function validateGitFlagArgs(
  realBase: string,
  subcommand: AllowedGitSubcommand,
  flagArgs: readonly string[],
): void {
  const allowed = ALLOWED_GIT_OPTIONS[subcommand];
  const shorthands = ALLOWED_GIT_SHORTHANDS[subcommand];

  for (let i = 0; i < flagArgs.length; i++) {
    const arg = flagArgs[i];
    if (arg === undefined) continue;
    if (arg.includes("\0")) {
      throw new Error("Invalid NUL byte in git argument");
    }
    if (!arg.startsWith("-")) {
      validateGitPositionalArg(realBase, subcommand, arg);
      continue;
    }

    if (shorthands.some((re) => re.test(arg))) {
      continue;
    }

    const eqIdx = arg.indexOf("=");
    if (eqIdx > 0) {
      const flagName = arg.slice(0, eqIdx);
      const value = arg.slice(eqIdx + 1);
      const spec = allowed[flagName];
      if (!spec || spec.kind === "bool") {
        throw new Error(`Disallowed git flag "${arg}" for "git ${subcommand}"`);
      }
      validateGitOptionValue(subcommand, flagName, value, spec);
      continue;
    }

    const spec = allowed[arg];
    if (!spec) {
      throw new Error(`Disallowed git flag "${arg}" for "git ${subcommand}"`);
    }
    if (spec.kind === "value") {
      const next = flagArgs[i + 1];
      if (next === undefined) {
        throw new Error(`Missing value for git ${subcommand} option "${arg}"`);
      }
      validateGitOptionValue(subcommand, arg, next, spec);
      i += 1;
    }
  }
}

function runGitInspect(
  realBase: string,
  subcommand: AllowedGitSubcommand,
  rawArgs: readonly string[],
  rawPaths: readonly string[],
  signal: AbortSignal | undefined,
): Promise<{
  stdout: string;
  stderr: string;
  exitCode: number | null;
  truncated: boolean;
}> {
  if (!(ALLOWED_GIT_SUBCOMMANDS as readonly string[]).includes(subcommand)) {
    return Promise.reject(
      new Error(`Disallowed git subcommand "${subcommand}"`),
    );
  }

  const sepIdx = rawArgs.indexOf("--");
  const flagArgs = sepIdx === -1 ? rawArgs : rawArgs.slice(0, sepIdx);
  const trailingPaths = sepIdx === -1 ? [] : rawArgs.slice(sepIdx + 1);

  validateGitFlagArgs(realBase, subcommand, flagArgs);

  const combinedPaths = [...trailingPaths, ...rawPaths];
  const jailedRelPaths: string[] = [];
  for (const p of combinedPaths) {
    const resolved = resolveJailedPath(realBase, p);
    const rel = relative(realBase, resolved).replace(/\\/g, "/");
    jailedRelPaths.push(rel || ".");
  }

  const safetyFlags: string[] = [];
  if (subcommand === "diff" || subcommand === "log" || subcommand === "show") {
    safetyFlags.push("--no-ext-diff", "--no-textconv");
  } else if (subcommand === "blame") {
    safetyFlags.push("--no-textconv");
  }

  const gitArgs = [
    "-C",
    realBase,
    "--no-pager",
    "--no-lazy-fetch",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "diff.external=",
    "-c",
    "diff.textconv=",
    "-c",
    "core.pager=cat",
    "-c",
    "protocol.allow=never",
    subcommand,
    ...safetyFlags,
    ...flagArgs,
    ...(jailedRelPaths.length > 0 ? ["--", ...jailedRelPaths] : []),
  ];

  const env: Record<string, string> = {
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_NO_LAZY_FETCH: "1",
  };
  for (const key of ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR"]) {
    const val = process.env[key];
    if (val !== undefined) env[key] = val;
  }

  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(new Error("git_inspect aborted"));
      return;
    }

    const child = spawn("git", gitArgs, {
      cwd: realBase,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let totalBytes = 0;
    let truncated = false;
    let settled = false;

    const cleanup = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };

    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise({ stdout, stderr, exitCode: code, truncated });
    };

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(err);
    };

    const killChild = (): void => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already exited.
      }
    };

    const onAbort = (): void => {
      killChild();
      fail(new Error("git_inspect aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      killChild();
      fail(new Error(`git ${subcommand} timed out after ${GIT_TIMEOUT_MS}ms`));
    }, GIT_TIMEOUT_MS);
    timer.unref?.();

    const append = (chunk: Buffer, target: "stdout" | "stderr"): void => {
      if (truncated) return;
      const remaining = MAX_TOOL_OUTPUT_BYTES - totalBytes;
      if (chunk.byteLength <= remaining) {
        totalBytes += chunk.byteLength;
        const strChunk = chunk.toString("utf8");
        if (target === "stdout") stdout += strChunk;
        else stderr += strChunk;
      } else {
        const slice = chunk
          .subarray(0, Math.max(0, remaining))
          .toString("utf8");
        if (target === "stdout") stdout += slice;
        else stderr += slice;
        totalBytes = MAX_TOOL_OUTPUT_BYTES;
        truncated = true;
        killChild();
      }
    };

    child.stdout.on("data", (d: Buffer) => append(d, "stdout"));
    child.stderr.on("data", (d: Buffer) => append(d, "stderr"));
    child.on("error", (err) => fail(err));
    child.on("close", (code) => finish(code));
  });
}

const readFileSchema = obj({
  path: str({ description: "File path relative to the repository workdir." }),
  startLine: opt(
    int({
      minimum: 1,
      description: "1-based start line number (default 1).",
    }),
  ),
  endLine: opt(
    int({
      minimum: 1,
      description:
        "1-based inclusive end line number (max 400 lines per call).",
    }),
  ),
});

const grepFilesSchema = obj({
  pattern: str({ description: "Regular expression pattern to search for." }),
  path: opt(
    str({
      description: "Optional directory or file path relative to workdir.",
    }),
  ),
  glob: opt(
    str({
      description: "Optional glob filter (e.g. '*.ts' or 'src/**/*.ts').",
    }),
  ),
  caseSensitive: opt(
    bool({ description: "Case-sensitive search (default true)." }),
  ),
  maxMatches: opt(
    int({
      minimum: 1,
      maximum: MAX_GREP_MATCHES,
      description: "Maximum matching lines to return (default 50, max 200).",
    }),
  ),
});

const findFilesSchema = obj({
  pattern: opt(
    str({
      description: "Optional glob pattern (e.g. '**/*.ts', '*.sql').",
    }),
  ),
  path: opt(
    str({
      description: "Optional subdirectory relative to workdir (default '.').",
    }),
  ),
  maxResults: opt(
    int({
      minimum: 1,
      maximum: MAX_FIND_RESULTS,
      description: "Maximum file paths to return (default 200, max 500).",
    }),
  ),
});

const gitInspectSchema = obj({
  subcommand: oneOf(ALLOWED_GIT_SUBCOMMANDS, {
    description: "Read-only git subcommand: log, show, blame, status, or diff.",
  }),
  args: opt(
    arr(str(), {
      description: "Optional read-only git flags or revision arguments.",
    }),
  ),
  paths: opt(
    arr(str(), {
      description: "Optional workdir-relative paths passed after '--'.",
    }),
  ),
});

const writeFileSchema = obj({
  path: str({
    description: "File path relative to workdir to create or overwrite.",
  }),
  content: str({ description: "Full UTF-8 file content to write." }),
});

const editFileSchema = obj({
  path: str({ description: "File path relative to workdir to edit." }),
  oldText: str({ description: "Exact existing text to replace." }),
  newText: str({ description: "Replacement text." }),
  replaceAll: opt(
    bool({
      description:
        "Replace every occurrence instead of requiring a unique match.",
    }),
  ),
});

function asPiTool<TParams extends object>(
  tool: AgentTool<TParams, undefined>,
): PiTool {
  return tool as unknown as PiTool;
}

function canonicalizeAllowedReadFiles(
  paths: readonly string[] | undefined,
): ReadonlySet<string> {
  const allowed = new Set<string>();
  if (!paths || paths.length === 0) return allowed;
  for (const raw of paths) {
    if (!raw || raw.includes("\0")) continue;
    const abs = resolve(raw);
    try {
      const real = realpathSync(abs);
      if (statSync(real).isFile()) {
        allowed.add(real);
      }
    } catch {
      // Ignore missing or unreadable allowlist entries.
    }
  }
  return allowed;
}

/**
 * Resolve a path for read-only inspection: permits either a jailed path inside
 * `workdir` or an exact canonical file listed in `allowedReadPaths` (such as
 * Loupe's temporary `pr.diff` file). Never allows directories or unlisted
 * external paths.
 */
export function resolveReadablePath(
  workdir: string,
  targetPath: string,
  allowedReadPaths?: readonly string[] | ReadonlySet<string>,
): { readonly resolved: string; readonly external: boolean } {
  if (!targetPath || targetPath.includes("\0")) {
    throw new Error(`Invalid path "${targetPath}"`);
  }
  const allowedSet =
    allowedReadPaths === undefined
      ? new Set<string>()
      : Array.isArray(allowedReadPaths)
        ? canonicalizeAllowedReadFiles(allowedReadPaths)
        : (allowedReadPaths as ReadonlySet<string>);

  if (allowedSet.size > 0) {
    const abs = resolve(workdir, targetPath);
    try {
      const real = realpathSync(abs);
      if (allowedSet.has(real) && statSync(real).isFile()) {
        return { resolved: real, external: true };
      }
    } catch {
      // Fall through to standard workdir jail resolution and error reporting.
    }
  }

  return {
    resolved: resolveJailedPath(workdir, targetPath),
    external: false,
  };
}

export type CreatePiToolsOptions = {
  readonly workdir: string;
  readonly agentic: boolean;
  readonly readOnly: boolean;
  readonly secrets?: readonly string[];
  /** Explicit absolute read-only file paths outside `workdir` (e.g. `pr.diff`). */
  readonly allowedReadPaths?: readonly string[];
};

/**
 * Build the path-jailed Pi tool set for a run:
 * - non-agentic (`agentic: false`): no tools
 * - read-only agentic (`readOnly: true`): read_file, grep_files, find_files, git_inspect
 * - writable agentic (`readOnly: false`): read-only tools plus write_file and edit_file
 */
export function createPiTools(opts: CreatePiToolsOptions): PiToolList {
  if (!opts.agentic) return [];

  const base = resolve(opts.workdir);
  const realBase = existsSync(base) ? realpathSync(base) : base;
  const secrets = opts.secrets ?? [];
  const allowedReadSet = canonicalizeAllowedReadFiles(opts.allowedReadPaths);

  const readFileTool: AgentTool<typeof readFileSchema, undefined> = {
    name: "read_file",
    label: "Read file",
    description:
      "Read a line-numbered slice of a file inside the repository workdir or an explicitly allowed read-only diff file.",
    parameters: readFileSchema,
    executionMode: "parallel",
    execute: async (_id, params) => {
      try {
        const { resolved, external } = resolveReadablePath(
          realBase,
          params.path,
          allowedReadSet,
        );
        if (!existsSync(resolved)) {
          return textResult(`File not found: ${params.path}`, secrets, true);
        }
        const st = statSync(resolved);
        if (!st.isFile()) {
          return textResult(
            `Not a regular file: ${params.path}`,
            secrets,
            true,
          );
        }
        const maxFileBytes = external
          ? MAX_ALLOWED_EXTERNAL_GREP_BYTES
          : MAX_GREP_FILE_BYTES;
        if (st.size > maxFileBytes) {
          return textResult(
            `File too large to read: ${params.path} (${st.size} bytes; max ${maxFileBytes} bytes)`,
            secrets,
            true,
          );
        }
        const buf = readFileSync(resolved);
        if (isBinaryBuffer(buf)) {
          return textResult(
            `Refusing to read binary file: ${params.path} (${buf.byteLength} bytes)`,
            secrets,
            true,
          );
        }
        const lines = buf.toString("utf8").split(/\r?\n/);
        const totalLines = lines.length;
        const start = Math.max(1, params.startLine ?? 1);
        const requestedEnd =
          params.endLine !== undefined
            ? Math.max(start, params.endLine)
            : start + MAX_READ_LINES - 1;
        const cappedEnd = Math.min(
          totalLines,
          requestedEnd,
          start + MAX_READ_LINES - 1,
        );

        if (start > totalLines) {
          return textResult(
            `startLine ${start} is past end of ${params.path} (${totalLines} lines)`,
            secrets,
            true,
          );
        }

        const out: string[] = [];
        let bytes = 0;
        let lastLine = start - 1;
        let clippedByBytes = false;
        for (let lineNum = start; lineNum <= cappedEnd; lineNum++) {
          const formatted = `${lineNum}: ${lines[lineNum - 1] ?? ""}`;
          const nextBytes = Buffer.byteLength(formatted, "utf8") + 1;
          if (bytes + nextBytes > MAX_READ_BYTES && out.length > 0) {
            clippedByBytes = true;
            break;
          }
          out.push(formatted);
          bytes += nextBytes;
          lastLine = lineNum;
        }

        const displayPath = external
          ? basename(resolved)
          : relative(realBase, resolved).replace(/\\/g, "/");
        const header = `File: ${displayPath} (lines ${start}-${lastLine} of ${totalLines})`;
        const footer =
          clippedByBytes || lastLine < totalLines
            ? `\n... [truncated; ${totalLines - lastLine} line(s) remaining]`
            : "";
        return textResult(`${header}\n${out.join("\n")}${footer}`, secrets);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return textResult(msg, secrets, true);
      }
    },
  };

  const grepFilesTool: AgentTool<typeof grepFilesSchema, undefined> = {
    name: "grep_files",
    label: "Grep files",
    description:
      "Search files inside the repository workdir (or an explicitly allowed read-only diff file) with a bounded regular expression.",
    parameters: grepFilesSchema,
    executionMode: "parallel",
    execute: async (_id, params, signal) => {
      try {
        const { resolved: searchRoot, external } = resolveReadablePath(
          realBase,
          params.path ?? ".",
          allowedReadSet,
        );
        if (!existsSync(searchRoot)) {
          return textResult(
            `Search path not found: ${params.path ?? "."}`,
            secrets,
            true,
          );
        }
        let regex: RegExp;
        try {
          regex = new RegExp(
            params.pattern,
            params.caseSensitive === false ? "i" : "",
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return textResult(`Invalid regex pattern: ${msg}`, secrets, true);
        }

        const limit = Math.min(
          MAX_GREP_MATCHES,
          Math.max(1, params.maxMatches ?? DEFAULT_GREP_MATCHES),
        );
        const matches: string[] = [];
        let bytes = 0;
        let truncated = false;

        const maxFileBytes = external
          ? MAX_ALLOWED_EXTERNAL_GREP_BYTES
          : MAX_GREP_FILE_BYTES;
        const searchFile = (absPath: string, relPath: string): boolean => {
          if (signal?.aborted) return false;
          if (params.glob && !matchesGlob(relPath, params.glob)) return true;
          let st;
          try {
            st = statSync(absPath);
          } catch {
            return true;
          }
          if (!st.isFile() || st.size > maxFileBytes) return true;
          let buf: Buffer;
          try {
            buf = readFileSync(absPath);
          } catch {
            return true;
          }
          if (isBinaryBuffer(buf)) return true;

          const lines = buf.toString("utf8").split(/\r?\n/);
          for (let idx = 0; idx < lines.length; idx++) {
            const line = lines[idx] ?? "";
            if (!regex.test(line)) continue;
            const clipped =
              line.length > MAX_GREP_LINE_CHARS
                ? `${line.slice(0, MAX_GREP_LINE_CHARS)}...`
                : line;
            const entry = `${relPath}:${idx + 1}:${clipped}`;
            const entryBytes = Buffer.byteLength(entry, "utf8") + 1;
            if (
              matches.length >= limit ||
              bytes + entryBytes > MAX_TOOL_OUTPUT_BYTES
            ) {
              truncated = true;
              return false;
            }
            matches.push(entry);
            bytes += entryBytes;
          }
          return true;
        };

        const rootStat = statSync(searchRoot);
        if (rootStat.isFile()) {
          const rel = external
            ? basename(searchRoot)
            : relative(realBase, searchRoot).replace(/\\/g, "/");
          searchFile(searchRoot, rel);
        } else {
          walkJailedFiles(realBase, searchRoot, searchFile);
        }

        if (matches.length === 0) {
          return textResult("No matches found.", secrets);
        }
        const suffix = truncated
          ? `\n... [truncated at ${matches.length} match(es)]`
          : "";
        return textResult(`${matches.join("\n")}${suffix}`, secrets);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return textResult(msg, secrets, true);
      }
    },
  };

  const findFilesTool: AgentTool<typeof findFilesSchema, undefined> = {
    name: "find_files",
    label: "Find files",
    description:
      "List files inside the repository workdir, optionally filtered by a glob pattern.",
    parameters: findFilesSchema,
    executionMode: "parallel",
    execute: async (_id, params, signal) => {
      try {
        const searchRoot = resolveJailedPath(realBase, params.path ?? ".");
        if (!existsSync(searchRoot)) {
          return textResult(
            `Search path not found: ${params.path ?? "."}`,
            secrets,
            true,
          );
        }
        const limit = Math.min(
          MAX_FIND_RESULTS,
          Math.max(1, params.maxResults ?? DEFAULT_FIND_RESULTS),
        );
        const found: string[] = [];
        let bytes = 0;
        let truncated = false;

        const rootStat = statSync(searchRoot);
        if (rootStat.isFile()) {
          const rel = relative(realBase, searchRoot).replace(/\\/g, "/");
          if (!params.pattern || matchesGlob(rel, params.pattern)) {
            found.push(rel);
          }
        } else {
          walkJailedFiles(realBase, searchRoot, (_absPath, relPath) => {
            if (signal?.aborted) return false;
            if (params.pattern && !matchesGlob(relPath, params.pattern)) {
              return true;
            }
            const entryBytes = Buffer.byteLength(relPath, "utf8") + 1;
            if (
              found.length >= limit ||
              bytes + entryBytes > MAX_TOOL_OUTPUT_BYTES
            ) {
              truncated = true;
              return false;
            }
            found.push(relPath);
            bytes += entryBytes;
            return true;
          });
        }

        if (found.length === 0) {
          return textResult("No files found.", secrets);
        }
        const suffix = truncated
          ? `\n... [truncated at ${found.length} file(s)]`
          : "";
        return textResult(`${found.join("\n")}${suffix}`, secrets);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return textResult(msg, secrets, true);
      }
    },
  };

  const gitInspectTool: AgentTool<typeof gitInspectSchema, undefined> = {
    name: "git_inspect",
    label: "Git inspect",
    description:
      "Run read-only git inspection (log, show, blame, status, diff) inside the repository workdir.",
    parameters: gitInspectSchema,
    executionMode: "parallel",
    execute: async (_id, params, signal) => {
      try {
        const res = await runGitInspect(
          realBase,
          params.subcommand,
          params.args ?? [],
          params.paths ?? [],
          signal,
        );
        const suffix = res.truncated ? "\n... [output truncated]" : "";
        if (res.exitCode !== 0 && !res.truncated) {
          const errOut = (
            res.stderr ||
            res.stdout ||
            `git exited ${res.exitCode}`
          ).trim();
          return textResult(errOut, secrets, true);
        }
        const combined = res.stdout || res.stderr || "(no output)";
        return textResult(`${combined.trimEnd()}${suffix}`, secrets);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return textResult(msg, secrets, true);
      }
    },
  };

  const tools: PiTool[] = [
    asPiTool(readFileTool),
    asPiTool(grepFilesTool),
    asPiTool(findFilesTool),
    asPiTool(gitInspectTool),
  ];

  if (opts.readOnly) {
    return tools;
  }

  const writeFileTool: AgentTool<typeof writeFileSchema, undefined> = {
    name: "write_file",
    label: "Write file",
    description:
      "Create or overwrite a UTF-8 file inside the repository workdir.",
    parameters: writeFileSchema,
    executionMode: "sequential",
    execute: async (_id, params) => {
      try {
        const resolved = resolveJailedPath(realBase, params.path);
        assertNotGitDir(realBase, resolved, params.path);
        mkdirSync(dirname(resolved), { recursive: true });
        writeFileSync(resolved, params.content, "utf8");
        const rel = relative(realBase, resolved).replace(/\\/g, "/");
        const lines = params.content.split(/\r?\n/).length;
        const bytes = Buffer.byteLength(params.content, "utf8");
        return textResult(
          `Wrote ${lines} line(s) (${bytes} bytes) to ${rel}`,
          secrets,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return textResult(msg, secrets, true);
      }
    },
  };

  const editFileTool: AgentTool<typeof editFileSchema, undefined> = {
    name: "edit_file",
    label: "Edit file",
    description: "Replace exact text in a file inside the repository workdir.",
    parameters: editFileSchema,
    executionMode: "sequential",
    execute: async (_id, params) => {
      try {
        const resolved = resolveJailedPath(realBase, params.path);
        assertNotGitDir(realBase, resolved, params.path);
        if (!existsSync(resolved)) {
          return textResult(`File not found: ${params.path}`, secrets, true);
        }
        const st = statSync(resolved);
        if (!st.isFile()) {
          return textResult(
            `Not a regular file: ${params.path}`,
            secrets,
            true,
          );
        }
        if (params.oldText.length === 0) {
          return textResult("oldText must not be empty", secrets, true);
        }
        const original = readFileSync(resolved, "utf8");
        const occurrences = original.split(params.oldText).length - 1;
        if (occurrences === 0) {
          return textResult(
            `oldText not found in ${params.path}`,
            secrets,
            true,
          );
        }
        if (occurrences > 1 && !params.replaceAll) {
          return textResult(
            `Found ${occurrences} occurrences of oldText in ${params.path}; provide more context or set replaceAll: true`,
            secrets,
            true,
          );
        }
        const updated = params.replaceAll
          ? original.split(params.oldText).join(params.newText)
          : original.replace(params.oldText, params.newText);
        writeFileSync(resolved, updated, "utf8");
        const rel = relative(realBase, resolved).replace(/\\/g, "/");
        const replaced = params.replaceAll ? occurrences : 1;
        return textResult(
          `Updated ${rel} (${replaced} replacement${replaced === 1 ? "" : "s"})`,
          secrets,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return textResult(msg, secrets, true);
      }
    },
  };

  tools.push(asPiTool(writeFileTool), asPiTool(editFileTool));
  return tools;
}

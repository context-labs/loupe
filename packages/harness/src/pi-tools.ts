import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
  type Dirent,
  type Stats,
} from "node:fs";
import {
  mkdtemp as mkdtempAsync,
  open as openAsync,
  readdir as readdirAsync,
  readFile as readFileAsync,
  realpath as realpathAsync,
  rm as rmAsync,
  stat as statAsync,
  writeFile as writeFileAsync,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { StringDecoder } from "node:string_decoder";
import { Worker } from "node:worker_threads";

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

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "_build",
  "deps",
  ".turbo",
  "target",
  ".next",
  "coverage",
]);

const SKIP_DIR_RG_GLOBS: readonly string[] = [...SKIP_DIRS].flatMap((dir) => [
  "--glob",
  `!${dir}`,
  "--glob",
  `!${dir}/**`,
]);

const SENSITIVE_DIR_SEGMENTS = new Set([".git", ".ssh", ".gnupg"]);

const SENSITIVE_SUBPATH_SEGMENTS: readonly (readonly string[])[] = [
  [".aws", "credentials"],
  [".aws", "config"],
  [".kube", "config"],
  [".docker", "config.json"],
  [".config", "gh", "hosts.yml"],
  [".config", "gcloud"],
];

const SENSITIVE_BASENAMES = new Set([
  ".env",
  ".envrc",
  ".npmrc",
  ".netrc",
  "_netrc",
  ".pypirc",
  ".pgpass",
  ".my.cnf",
  ".htpasswd",
  ".git-credentials",
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "id_ecdsa_sk",
  "id_ed25519_sk",
]);

const SAFE_ENV_TEMPLATE_RE =
  /^\.env(?:rc)?(?:\.[^.]+)*\.(?:example|sample|template|schema|dist|defaults)$/;

const SENSITIVE_EXT_RE = /\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk|ovpn)$/;

// Negative-only ripgrep globs for high-signal credential paths and directories
// so `rg` skips traversing them. Never include `!.env.*` here because safe
// template files like `.env.example` must remain visible; the full
// `isSensitivePath` check runs on every emitted path in `handleLine`.
const SENSITIVE_RG_GLOBS: readonly string[] = [
  "!.env",
  "!.envrc",
  "!.env.local",
  "!.npmrc",
  "!.netrc",
  "!.ssh",
  "!.ssh/**",
  "!.gnupg",
  "!.gnupg/**",
  "!*.pem",
  "!*.key",
  "!**/.aws/credentials",
  "!**/.kube/config",
].flatMap((glob) => ["--glob", glob]);

function containsSegmentSequence(
  segments: readonly string[],
  needle: readonly string[],
): boolean {
  if (needle.length === 0 || segments.length < needle.length) return false;
  outer: for (let i = 0; i <= segments.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (segments[i + j] !== needle[j]) continue outer;
    }
    return true;
  }
  return false;
}

/**
 * Return true if `relPath` points to a credential, private key, secret config,
 * or `.git` metadata path that agentic review tools must never read or expose.
 * Safe template files such as `.env.example`, `.env.sample`, and `.env.template`
 * remain allowed.
 */
export function isSensitivePath(relPath: string): boolean {
  const normalized = relPath
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+|\/+$/g, "");
  if (!normalized || normalized === ".") return false;
  const segments = normalized
    .split("/")
    .filter((segment) => segment.length > 0 && segment !== ".")
    .map((segment) => segment.toLowerCase());
  if (segments.length === 0) return false;

  for (const segment of segments) {
    if (SENSITIVE_DIR_SEGMENTS.has(segment)) {
      return true;
    }
  }
  for (const subpath of SENSITIVE_SUBPATH_SEGMENTS) {
    if (containsSegmentSequence(segments, subpath)) {
      return true;
    }
  }

  const last = segments[segments.length - 1];
  if (!last) return false;
  if (SENSITIVE_BASENAMES.has(last)) return true;
  if (
    (last.startsWith(".env.") || last.startsWith(".envrc.")) &&
    !SAFE_ENV_TEMPLATE_RE.test(last)
  ) {
    return true;
  }
  return SENSITIVE_EXT_RE.test(last);
}

function buildSkipDirRgGlobs(searchRootRel: string): readonly string[] {
  if (!searchRootRel || searchRootRel === ".") {
    return SKIP_DIR_RG_GLOBS;
  }
  const rootSegments = new Set(searchRootRel.split("/"));
  let hasOverlap = false;
  for (const seg of rootSegments) {
    if (SKIP_DIRS.has(seg)) {
      hasOverlap = true;
      break;
    }
  }
  if (!hasOverlap) {
    return SKIP_DIR_RG_GLOBS;
  }
  const escapedRoot = searchRootRel.replace(/([\\*?[\]{}])/g, "\\$1");
  const args: string[] = [];
  for (const dir of SKIP_DIRS) {
    if (rootSegments.has(dir)) {
      args.push(
        "--glob",
        `!${escapedRoot}/**/${dir}`,
        "--glob",
        `!${escapedRoot}/**/${dir}/**`,
      );
    } else {
      args.push("--glob", `!${dir}`, "--glob", `!${dir}/**`);
    }
  }
  return args;
}

const BINARY_SNIFF_BYTES = 8192;

function toDisplayRelPath(baseDir: string, targetPath: string): string {
  const rel = relative(baseDir, targetPath);
  return sep === "/" ? rel : rel.split(sep).join("/");
}

function isBinaryPrefix(buf: Buffer, bytesRead: number): boolean {
  // Recognize UTF-16 LE / BE BOM-marked text files so explicit-operand rg
  // matches directory-mode rg instead of rejecting them on embedded NUL bytes.
  if (
    bytesRead >= 2 &&
    ((buf[0] === 0xff && buf[1] === 0xfe) ||
      (buf[0] === 0xfe && buf[1] === 0xff))
  ) {
    return false;
  }
  return buf.subarray(0, bytesRead).includes(0);
}

async function isBinaryFileAsync(absPath: string): Promise<boolean> {
  let fh;
  try {
    fh = await openAsync(absPath, "r");
    const buf = Buffer.allocUnsafe(BINARY_SNIFF_BYTES);
    const { bytesRead } = await fh.read(buf, 0, BINARY_SNIFF_BYTES, 0);
    return isBinaryPrefix(buf, bytesRead);
  } catch {
    return true;
  } finally {
    await fh?.close().catch(() => {});
  }
}

async function inspectTextFileHandleAsync(
  absPath: string,
  maxFileBytes: number,
  noFollow: boolean,
): Promise<boolean> {
  const openFlags =
    noFollow && typeof fsConstants.O_NOFOLLOW === "number"
      ? fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW
      : fsConstants.O_RDONLY;
  let fh;
  try {
    fh = await openAsync(absPath, openFlags);
    const st = await fh.stat();
    if (!st.isFile() || st.size > maxFileBytes) return false;
    const buf = Buffer.allocUnsafe(BINARY_SNIFF_BYTES);
    const { bytesRead } = await fh.read(buf, 0, BINARY_SNIFF_BYTES, 0);
    return !isBinaryPrefix(buf, bytesRead);
  } catch {
    return false;
  } finally {
    await fh?.close().catch(() => {});
  }
}

const MAX_READ_LINES = 400;
export const MAX_READ_BYTES = 48 * 1024;
export const MAX_READ_FILES_BATCH = 8;
/**
 * Total `read_files` output cap. Equal to the single-file cap: every tool
 * result is re-sent on each later turn until compaction folds it, so a batch
 * must not dump several whole files at once.
 */
export const MAX_READ_FILES_BATCH_BYTES = MAX_READ_BYTES;
/**
 * Bytes reserved per batch entry for the `File: ...` header and truncation
 * footer when clipping a slice to the remaining batch budget.
 */
const READ_FILES_ENTRY_OVERHEAD_BYTES = 512;
/** Smallest remaining batch body budget worth spending on another file. */
const MIN_READ_FILES_ENTRY_BODY_BYTES = 2 * 1024;
const MAX_GREP_MATCHES = 200;
const DEFAULT_GREP_MATCHES = 50;
const MAX_GREP_LINE_CHARS = 300;
const MAX_GREP_FILE_BYTES = 2 * 1024 * 1024;
const MAX_ALLOWED_EXTERNAL_GREP_BYTES = 16 * 1024 * 1024;
const MAX_FIND_RESULTS = 500;
const DEFAULT_FIND_RESULTS = 200;
const MAX_TOOL_OUTPUT_BYTES = 32 * 1024;
const GIT_TIMEOUT_MS = 15_000;
const GREP_TIMEOUT_MS = 5_000;
const MAX_GREP_CANDIDATE_FILES = 5_000;
const RG_FILE_BATCH_SIZE = 500;

const GREP_WORKER_SOURCE = `
const { readFileSync } = require("node:fs");
const { parentPort, workerData } = require("node:worker_threads");

const { files, pattern, flags, limit, maxLineChars, maxOutputBytes } = workerData;
const regex = new RegExp(pattern, flags);
const matches = [];
let bytes = 0;
let truncated = false;

function isBinary(buf) {
  const sample = buf.subarray(0, Math.min(buf.length, 8192));
  return sample.includes(0);
}

outer: for (const file of files) {
  let buf;
  try {
    buf = readFileSync(file.absPath);
  } catch {
    continue;
  }
  if (isBinary(buf)) continue;
  const lines = buf.toString("utf8").split(/\\r?\\n/);
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx] ?? "";
    if (!regex.test(line)) continue;
    const clipped =
      line.length > maxLineChars
        ? line.slice(0, maxLineChars) + "..."
        : line;
    const entry = file.relPath + ":" + (idx + 1) + ":" + clipped;
    const entryBytes = Buffer.byteLength(entry, "utf8") + 1;
    if (matches.length >= limit || bytes + entryBytes > maxOutputBytes) {
      truncated = true;
      break outer;
    }
    matches.push(entry);
    bytes += entryBytes;
  }
}

parentPort.postMessage({ matches, truncated });
`;

export const ALLOWED_GIT_SUBCOMMANDS = [
  "log",
  "show",
  "blame",
  "status",
  "diff",
] as const;

type AllowedGitSubcommand = (typeof ALLOWED_GIT_SUBCOMMANDS)[number];

type GitOptionSpec = {
  readonly kind: "bool" | "value" | "optional-value" | "equals-value";
  readonly valuePattern?: RegExp;
};

const INT_VALUE = /^\d+$/;
const DIFF_FILTER_VALUE = /^[ACDMRTUXB*]+$/i;
const WORD_DIFF_VALUE = /^(?:color|plain|porcelain|none)$/;
const BLAME_LINE_RANGE = /^(?:\d+|[+-]\d+)(?:,(?:\d+|[+-]\d+))?$/;
const UNTRACKED_VALUE = /^(?:no|normal|all)$/;
const PORCELAIN_VERSION = /^v[12]$/;
const COLOR_VALUE = /^(?:never|auto)$/;
// Reject %G... GPG signature placeholders which invoke gpg.program on signed commits.
const SAFE_GIT_FORMAT_VALUE = /^(?!.*%G)[\s\S]*$/;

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
    "--format": { kind: "value", valuePattern: SAFE_GIT_FORMAT_VALUE },
    "--pretty": { kind: "value", valuePattern: SAFE_GIT_FORMAT_VALUE },
    "--date": { kind: "value" },
    "-S": { kind: "value" },
    "-G": { kind: "value" },
    "--diff-filter": { kind: "value", valuePattern: DIFF_FILTER_VALUE },
    "--color": { kind: "equals-value", valuePattern: COLOR_VALUE },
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
    "-n": { kind: "value", valuePattern: INT_VALUE },
    "--max-count": { kind: "value", valuePattern: INT_VALUE },
    "-U": { kind: "value", valuePattern: INT_VALUE },
    "--unified": { kind: "value", valuePattern: INT_VALUE },
    "--abbrev": { kind: "optional-value", valuePattern: INT_VALUE },
    "--format": { kind: "value", valuePattern: SAFE_GIT_FORMAT_VALUE },
    "--pretty": { kind: "value", valuePattern: SAFE_GIT_FORMAT_VALUE },
    "--date": { kind: "value" },
    "--diff-filter": { kind: "value", valuePattern: DIFF_FILTER_VALUE },
    "--word-diff": { kind: "optional-value", valuePattern: WORD_DIFF_VALUE },
    "--color": { kind: "equals-value", valuePattern: COLOR_VALUE },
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
    "--color": { kind: "equals-value", valuePattern: COLOR_VALUE },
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
    show: [/^-\d+$/, /^-n\d+$/, /^-U\d+$/, /^-[MC]\d*%?$/],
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

function isGitDirPath(realBase: string, resolvedPath: string): boolean {
  const rel = relative(realBase, resolvedPath).replace(/\\/g, "/");
  return rel.split("/").some((segment) => segment.toLowerCase() === ".git");
}

function assertNotGitDir(
  realBase: string,
  resolvedPath: string,
  targetPath: string,
  action: "modify" | "access" = "modify",
): void {
  if (isGitDirPath(realBase, resolvedPath)) {
    throw new Error(`Refusing to ${action} .git path "${targetPath}"`);
  }
}

function isBinaryBuffer(buf: Buffer): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, 8192));
  return sample.includes(0);
}

type GlobToken =
  | { readonly kind: "globstar-dir" }
  | { readonly kind: "globstar" }
  | { readonly kind: "star" }
  | { readonly kind: "any-non-slash" }
  | { readonly kind: "alt"; readonly options: readonly string[] }
  | {
      readonly kind: "char-class";
      readonly negated: boolean;
      readonly chars: ReadonlySet<string>;
      readonly ranges: readonly (readonly [number, number])[];
    }
  | { readonly kind: "lit"; readonly char: string };

const MAX_GLOB_LENGTH = 512;

type TokenizeGlobOptions = {
  readonly supportCharClass?: boolean;
};

const POSIX_CHAR_CLASSES: Readonly<
  Record<
    string,
    {
      readonly ranges?: readonly (readonly [number, number])[];
      readonly chars?: string;
    }
  >
> = {
  alnum: {
    ranges: [
      [0x30, 0x39],
      [0x41, 0x5a],
      [0x61, 0x7a],
    ],
  },
  alpha: {
    ranges: [
      [0x41, 0x5a],
      [0x61, 0x7a],
    ],
  },
  ascii: { ranges: [[0x00, 0x7f]] },
  blank: { chars: " \t" },
  cntrl: { ranges: [[0x00, 0x1f]], chars: "\x7f" },
  digit: { ranges: [[0x30, 0x39]] },
  graph: { ranges: [[0x21, 0x7e]] },
  lower: { ranges: [[0x61, 0x7a]] },
  print: { ranges: [[0x20, 0x7e]] },
  punct: {
    ranges: [
      [0x21, 0x2f],
      [0x3a, 0x40],
      [0x5b, 0x60],
      [0x7b, 0x7e],
    ],
  },
  space: { chars: " \t\n\r\v\f" },
  upper: { ranges: [[0x41, 0x5a]] },
  word: {
    ranges: [
      [0x30, 0x39],
      [0x41, 0x5a],
      [0x61, 0x7a],
    ],
    chars: "_",
  },
  xdigit: {
    ranges: [
      [0x30, 0x39],
      [0x41, 0x46],
      [0x61, 0x66],
    ],
  },
};

function parseCharClassToken(
  pattern: string,
  startIndex: number,
): { readonly token: GlobToken; readonly nextIndex: number } | undefined {
  let j = startIndex + 1;
  if (j >= pattern.length) return undefined;
  let negated = false;
  if (pattern[j] === "!" || pattern[j] === "^") {
    negated = true;
    j += 1;
  }
  const chars = new Set<string>();
  const ranges: Array<readonly [number, number]> = [];
  let first = true;
  while (j < pattern.length) {
    let ch = pattern[j];
    if (ch === undefined) break;
    if (ch === "]" && !first) {
      return {
        token: { kind: "char-class", negated, chars, ranges },
        nextIndex: j + 1,
      };
    }
    first = false;
    if (ch === "[" && pattern[j + 1] === ":") {
      const closeColon = pattern.indexOf(":]", j + 2);
      if (closeColon !== -1) {
        const className = pattern.slice(j + 2, closeColon);
        const posixClass = POSIX_CHAR_CLASSES[className];
        if (posixClass) {
          if (posixClass.ranges) {
            for (const range of posixClass.ranges) ranges.push(range);
          }
          if (posixClass.chars) {
            for (const c of posixClass.chars) chars.add(c);
          }
          j = closeColon + 2;
          continue;
        }
      }
    }
    if (ch === "\\" && j + 1 < pattern.length) {
      j += 1;
      const escaped = pattern[j];
      if (escaped === undefined) break;
      ch = escaped;
    }
    // Check for character range `a-z` where the right-hand side is not the closing `]`.
    if (
      j + 2 < pattern.length &&
      pattern[j + 1] === "-" &&
      pattern[j + 2] !== "]"
    ) {
      let endIdx = j + 2;
      let endCh = pattern[endIdx];
      if (endCh === "\\" && endIdx + 1 < pattern.length) {
        endIdx += 1;
        endCh = pattern[endIdx];
      }
      if (endCh !== undefined) {
        const lo = ch.charCodeAt(0);
        const hi = endCh.charCodeAt(0);
        if (lo <= hi) {
          ranges.push([lo, hi]);
        } else {
          chars.add(ch);
          chars.add("-");
          chars.add(endCh);
        }
        j = endIdx + 1;
        continue;
      }
    }
    chars.add(ch);
    j += 1;
  }
  return undefined;
}

function tokenizeGlob(
  pattern: string,
  opts?: TokenizeGlobOptions,
): GlobToken[] {
  if (pattern.length > MAX_GLOB_LENGTH) {
    throw new Error(
      `Glob pattern exceeds ${MAX_GLOB_LENGTH} character limit (${pattern.length})`,
    );
  }
  const supportCharClass = opts?.supportCharClass === true;
  const tokens: GlobToken[] = [];
  const pushToken = (tok: GlobToken): void => {
    const prev = tokens[tokens.length - 1];
    if (
      prev &&
      ((prev.kind === "globstar" &&
        (tok.kind === "globstar" || tok.kind === "star")) ||
        (prev.kind === "globstar-dir" && tok.kind === "globstar-dir") ||
        (prev.kind === "star" && tok.kind === "star"))
    ) {
      return;
    }
    tokens.push(tok);
  };

  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (supportCharClass && ch === "\\" && i + 1 < pattern.length) {
      const nextCh = pattern[i + 1];
      if (nextCh !== undefined) {
        pushToken({ kind: "lit", char: nextCh });
        i += 2;
        continue;
      }
    }
    if (ch === "*") {
      let starEnd = i;
      while (pattern[starEnd + 1] === "*") starEnd++;
      if (starEnd > i) {
        if (pattern[starEnd + 1] === "/") {
          pushToken({ kind: "globstar-dir" });
          i = starEnd + 2;
          continue;
        }
        pushToken({ kind: "globstar" });
        i = starEnd + 1;
        continue;
      }
      pushToken({ kind: "star" });
      i += 1;
      continue;
    }
    if (ch === "?") {
      pushToken({ kind: "any-non-slash" });
      i += 1;
      continue;
    }
    if (supportCharClass && ch === "[") {
      const parsed = parseCharClassToken(pattern, i);
      if (parsed) {
        pushToken(parsed.token);
        i = parsed.nextIndex;
        continue;
      }
    }
    if (!supportCharClass && ch === "{") {
      const close = pattern.indexOf("}", i + 1);
      if (close !== -1) {
        const options = pattern.slice(i + 1, close).split(",");
        pushToken({ kind: "alt", options });
        i = close + 1;
        continue;
      }
    }
    if (ch !== undefined) {
      pushToken({ kind: "lit", char: ch });
    }
    i += 1;
  }
  return tokens;
}

// Non-backtracking O(tokens * input.length) DP matcher so hostile globs never stall the event loop.
function matchGlobTokens(tokens: readonly GlobToken[], input: string): boolean {
  const n = input.length;
  let prev = new Uint8Array(n + 1);
  prev[0] = 1;

  for (const tok of tokens) {
    const next = new Uint8Array(n + 1);
    let any = false;
    switch (tok.kind) {
      case "lit": {
        for (let j = 0; j < n; j++) {
          if (prev[j] && input[j] === tok.char) {
            next[j + 1] = 1;
            any = true;
          }
        }
        break;
      }
      case "any-non-slash": {
        for (let j = 0; j < n; j++) {
          if (prev[j] && input[j] !== "/") {
            next[j + 1] = 1;
            any = true;
          }
        }
        break;
      }
      case "alt": {
        for (let j = 0; j <= n; j++) {
          if (!prev[j]) continue;
          for (const opt of tok.options) {
            if (input.startsWith(opt, j)) {
              next[j + opt.length] = 1;
              any = true;
            }
          }
        }
        break;
      }
      case "char-class": {
        for (let j = 0; j < n; j++) {
          if (!prev[j]) continue;
          const ch = input[j];
          if (ch === undefined || ch === "/") continue;
          let matched = tok.chars.has(ch);
          if (!matched && tok.ranges.length > 0) {
            const code = ch.charCodeAt(0);
            for (const [lo, hi] of tok.ranges) {
              if (code >= lo && code <= hi) {
                matched = true;
                break;
              }
            }
          }
          if (tok.negated ? !matched : matched) {
            next[j + 1] = 1;
            any = true;
          }
        }
        break;
      }
      case "star": {
        let active = false;
        for (let j = 0; j <= n; j++) {
          if (prev[j]) active = true;
          if (active) {
            next[j] = 1;
            any = true;
          }
          if (j < n && input[j] === "/") active = false;
        }
        break;
      }
      case "globstar": {
        let active = false;
        for (let j = 0; j <= n; j++) {
          if (prev[j]) active = true;
          if (active) {
            next[j] = 1;
            any = true;
          }
        }
        break;
      }
      case "globstar-dir": {
        let seen = false;
        for (let j = 0; j <= n; j++) {
          if (prev[j]) {
            next[j] = 1;
            any = true;
            seen = true;
          }
          if (seen && j < n && input[j] === "/") {
            next[j + 1] = 1;
            any = true;
          }
        }
        break;
      }
    }
    if (!any) return false;
    prev = next;
  }

  return prev[n] === 1;
}

function normalizeGlobPattern(glob: string): string {
  return glob.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
}

function compileGlobMatcher(glob: string): (relPath: string) => boolean {
  const normalized = normalizeGlobPattern(glob);
  const tokens = tokenizeGlob(normalized);
  if (normalized.includes("/")) {
    return (relPath) => matchGlobTokens(tokens, relPath);
  }
  return (relPath) =>
    matchGlobTokens(tokens, basename(relPath)) ||
    matchGlobTokens(tokens, relPath);
}

type GitignoreRule = {
  readonly baseRelDir: string;
  readonly negated: boolean;
  readonly dirOnly: boolean;
  readonly anchored: boolean;
  readonly tokens: readonly GlobToken[];
};

function parseGitignoreContent(
  content: string,
  baseRelDir: string,
): GitignoreRule[] {
  const rules: GitignoreRule[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    // Trim trailing unescaped spaces while keeping escaped trailing spaces.
    const line = rawLine.replace(/(?<!\\)[ \t]+$/, "");
    if (!line || line.startsWith("#")) continue;

    // Check for negation BEFORE unescaping leading `\!` or `\#` so `\!literal`
    // matches a literal leading `!` instead of acting as a negation rule.
    let pattern = line;
    let negated = false;
    if (pattern.startsWith("!")) {
      negated = true;
      pattern = pattern.slice(1);
    } else if (pattern.startsWith("\\!") || pattern.startsWith("\\#")) {
      pattern = pattern.slice(1);
    }
    if (!pattern) continue;

    let dirOnly = false;
    if (pattern.endsWith("/")) {
      dirOnly = true;
      pattern = pattern.slice(0, -1);
    }
    if (!pattern) continue;

    let anchored = false;
    if (pattern.startsWith("/")) {
      anchored = true;
      pattern = pattern.slice(1);
    }
    if (!pattern || pattern.length > MAX_GLOB_LENGTH) continue;
    if (pattern.includes("/")) {
      anchored = true;
    }

    try {
      rules.push({
        baseRelDir,
        negated,
        dirOnly,
        anchored,
        tokens: tokenizeGlob(pattern, { supportCharClass: true }),
      });
    } catch {
      // Ignore invalid or oversized patterns in repository .gitignore files.
    }
  }
  return rules;
}

function isGitignored(
  relPath: string,
  isDir: boolean,
  rules: readonly GitignoreRule[],
): boolean {
  let ignored = false;
  for (const rule of rules) {
    let relToBase: string;
    if (rule.baseRelDir === "") {
      relToBase = relPath;
    } else if (relPath.startsWith(`${rule.baseRelDir}/`)) {
      relToBase = relPath.slice(rule.baseRelDir.length + 1);
    } else {
      continue;
    }
    if (rule.dirOnly && !isDir) continue;
    const matched = rule.anchored
      ? matchGlobTokens(rule.tokens, relToBase)
      : matchGlobTokens(rule.tokens, basename(relToBase)) ||
        matchGlobTokens(rule.tokens, relToBase);
    if (matched) {
      ignored = !rule.negated;
    }
  }
  return ignored;
}

async function readGitignoreRulesForDir(
  dir: string,
  baseRelDir: string,
): Promise<GitignoreRule[]> {
  try {
    const content = await readFileAsync(join(dir, ".gitignore"), "utf8");
    return parseGitignoreContent(content, baseRelDir);
  } catch {
    return [];
  }
}

type GitWorktreeInfo = {
  readonly realGitRoot: string;
  readonly excludeFile: string | undefined;
};

type GitTrackedLookup = {
  isTracked(relFromGitRoot: string, isDir: boolean): boolean;
};

type GitignoreCheckOptions = {
  readonly checkTracked?: boolean;
  readonly dirRuleCache?: Map<string, readonly GitignoreRule[]>;
  readonly excludeRules?: readonly GitignoreRule[];
  readonly trackedCache?: Map<string, boolean>;
  readonly trackedLookup?: GitTrackedLookup;
};

function readGitignoreRulesForDirSync(
  dir: string,
  baseRelDir: string,
  cache?: Map<string, readonly GitignoreRule[]>,
): readonly GitignoreRule[] {
  const cacheKey = `${dir}\0${baseRelDir}`;
  const cached = cache?.get(cacheKey);
  if (cached !== undefined) return cached;
  let rules: readonly GitignoreRule[] = [];
  try {
    const content = readFileSync(join(dir, ".gitignore"), "utf8");
    rules = parseGitignoreContent(content, baseRelDir);
  } catch {
    rules = [];
  }
  cache?.set(cacheKey, rules);
  return rules;
}

function readGitExcludeRulesSync(
  gitInfo: GitWorktreeInfo | undefined,
): readonly GitignoreRule[] {
  if (!gitInfo?.excludeFile) return [];
  try {
    const content = readFileSync(gitInfo.excludeFile, "utf8");
    return parseGitignoreContent(content, "");
  } catch {
    return [];
  }
}

function isPathExcludedByRules(
  relPath: string,
  isDir: boolean,
  rules: readonly GitignoreRule[],
): boolean {
  if (rules.length === 0 || !relPath || relPath === ".") return false;
  const parts = relPath.split("/").filter(Boolean);
  let cur = "";
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    cur = cur ? `${cur}/${part}` : part;
    const partIsDir = i < parts.length - 1 ? true : isDir;
    if (isGitignored(cur, partIsDir, rules)) {
      return true;
    }
  }
  return false;
}

const MAX_TRACKED_INDEX_BYTES = 16 * 1024 * 1024;

function buildGitTrackedEnv(realGitRoot: string): Record<string, string> {
  const env: Record<string, string> = {
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_NO_LAZY_FETCH: "1",
    GIT_CEILING_DIRECTORIES: dirname(realGitRoot),
  };
  for (const key of ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR"]) {
    const val = process.env[key];
    if (val !== undefined) env[key] = val;
  }
  return env;
}

function isTrackedInGitSync(
  realGitRoot: string,
  relFromGitRoot: string,
  trackedCache?: Map<string, boolean>,
  isDir = false,
): boolean {
  if (!relFromGitRoot || relFromGitRoot === ".") return true;
  const cacheKey = `${isDir ? "d" : "f"}\0${relFromGitRoot}`;
  const cached = trackedCache?.get(cacheKey);
  if (cached !== undefined) return cached;
  const env = buildGitTrackedEnv(realGitRoot);
  const res = spawnSync(
    "git",
    [
      "-C",
      realGitRoot,
      "--literal-pathspecs",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.untrackedCache=false",
      "-c",
      "core.hooksPath=/dev/null",
      "ls-files",
      "-z",
      "--error-unmatch",
      "--",
      relFromGitRoot,
    ],
    {
      cwd: realGitRoot,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2_000,
    },
  );
  let tracked = false;
  if (!res.error && res.status === 0) {
    if (isDir) {
      tracked = true;
    } else {
      const entries = (res.stdout ?? "").split("\0").filter(Boolean);
      tracked = entries.includes(relFromGitRoot);
    }
  }
  trackedCache?.set(cacheKey, tracked);
  return tracked;
}

/**
 * Lazy per-scan lookup of Git-tracked files and ancestor directories.
 * Loads the tracked index in a single `git ls-files -z` call only when at least
 * one candidate matches an ignore/exclude rule, falling back to memoized
 * single-path checks if the bulk output exceeds `MAX_TRACKED_INDEX_BYTES`.
 */
export function createGitTrackedLookup(realGitRoot: string): GitTrackedLookup {
  let loaded = false;
  let trackedFiles: Set<string> | undefined;
  let trackedDirs: Set<string> | undefined;
  const fallbackCache = new Map<string, boolean>();

  const loadBulk = (): void => {
    loaded = true;
    const res = spawnSync(
      "git",
      [
        "-C",
        realGitRoot,
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.untrackedCache=false",
        "-c",
        "core.hooksPath=/dev/null",
        "ls-files",
        "-z",
      ],
      {
        cwd: realGitRoot,
        env: buildGitTrackedEnv(realGitRoot),
        encoding: "utf8",
        timeout: 3_000,
        maxBuffer: MAX_TRACKED_INDEX_BYTES,
      },
    );
    if (res.error || res.status !== 0) {
      return;
    }
    const files = new Set<string>();
    const dirs = new Set<string>();
    for (const rawEntry of res.stdout.split("\0")) {
      if (!rawEntry) continue;
      // Preserve literal backslashes on POSIX so distinct filenames like
      // `a\b.txt` and `a/b.txt` never collide in the tracked-file index.
      const entry =
        process.platform === "win32" ? rawEntry.replace(/\\/g, "/") : rawEntry;
      files.add(entry);
      let slashIdx = entry.indexOf("/");
      while (slashIdx !== -1) {
        dirs.add(entry.slice(0, slashIdx));
        slashIdx = entry.indexOf("/", slashIdx + 1);
      }
    }
    trackedFiles = files;
    trackedDirs = dirs;
  };

  return {
    isTracked(relFromGitRoot: string, isDir: boolean): boolean {
      const sepNormalized =
        process.platform === "win32"
          ? relFromGitRoot.replace(/\\/g, "/")
          : relFromGitRoot;
      const normalized = sepNormalized.replace(/^\/+|\/+$/g, "");
      if (!normalized || normalized === ".") return true;
      if (!loaded) loadBulk();
      if (trackedFiles && trackedDirs) {
        return isDir
          ? trackedDirs.has(normalized) || trackedFiles.has(normalized)
          : trackedFiles.has(normalized);
      }
      return isTrackedInGitSync(realGitRoot, normalized, fallbackCache, isDir);
    },
  };
}

function isPathGitignoredSync(
  realBase: string,
  resolvedPath: string,
  isDir: boolean,
  gitInfo: GitWorktreeInfo | undefined,
  opts?: GitignoreCheckOptions,
): boolean {
  if (!containsPath(realBase, resolvedPath)) {
    return false;
  }
  const relFromBase = toDisplayRelPath(realBase, resolvedPath);
  if (!relFromBase || relFromBase === ".") {
    return false;
  }
  const ruleRoot = gitInfo?.realGitRoot ?? realBase;
  if (!containsPath(ruleRoot, resolvedPath)) {
    return false;
  }
  const relFromRoot = toDisplayRelPath(ruleRoot, resolvedPath);
  if (!relFromRoot || relFromRoot === ".") {
    return false;
  }

  const parts = relFromRoot.split("/").filter(Boolean);
  if (parts.length === 0) return false;

  const excludeRules = opts?.excludeRules ?? readGitExcludeRulesSync(gitInfo);
  const rules: GitignoreRule[] = [
    ...excludeRules,
    ...readGitignoreRulesForDirSync(ruleRoot, "", opts?.dirRuleCache),
  ];

  let curRel = "";
  let matchedIgnore = false;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    curRel = curRel ? `${curRel}/${part}` : part;
    const partIsDir = i < parts.length - 1 ? true : isDir;
    if (rules.length > 0 && isGitignored(curRel, partIsDir, rules)) {
      matchedIgnore = true;
      break;
    }
    if (i < parts.length - 1) {
      const nested = readGitignoreRulesForDirSync(
        join(ruleRoot, curRel),
        curRel,
        opts?.dirRuleCache,
      );
      if (nested.length > 0) {
        rules.push(...nested);
      }
    }
  }

  if (!matchedIgnore) return false;
  if (opts?.checkTracked && gitInfo) {
    const tracked = opts.trackedLookup
      ? opts.trackedLookup.isTracked(relFromRoot, isDir)
      : isTrackedInGitSync(
          gitInfo.realGitRoot,
          relFromRoot,
          opts.trackedCache,
          isDir,
        );
    if (tracked) {
      return false;
    }
  }
  return true;
}

async function collectAncestorGitignoreRules(
  realBase: string,
  realStartDir: string,
): Promise<GitignoreRule[]> {
  const rel = relative(realBase, realStartDir).replace(/\\/g, "/");
  const rules: GitignoreRule[] = [];
  rules.push(...(await readGitignoreRulesForDir(realBase, "")));
  if (!rel || rel === ".") return rules;
  const parts = rel.split("/").filter(Boolean);
  let curRel = "";
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i];
    if (!part) continue;
    curRel = curRel ? `${curRel}/${part}` : part;
    rules.push(
      ...(await readGitignoreRulesForDir(join(realBase, curRel), curRel)),
    );
  }
  return rules;
}

const POSIX_CHAR_CLASS_RE =
  /\[:(?:alnum|alpha|ascii|blank|cntrl|digit|graph|lower|print|punct|space|upper|word|xdigit):\]/;

const MAX_GITIGNORE_SCAN_FILES = 512;

function scopeGitignoreContentForRg(
  content: string,
  baseRelDir: string,
): string[] {
  const escapedBase = baseRelDir.replace(/([\\*?[\]{}])/g, "\\$1");
  const out: string[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.replace(/(?<!\\)[ \t]+$/, "");
    if (!line || line.startsWith("#")) continue;
    let negated = false;
    let pat = line;
    if (pat.startsWith("!")) {
      negated = true;
      pat = pat.slice(1);
    } else if (pat.startsWith("\\!") || pat.startsWith("\\#")) {
      pat = pat.slice(1);
    }
    if (!pat) continue;
    const dirSuffix = pat.endsWith("/") ? "/" : "";
    if (dirSuffix) pat = pat.slice(0, -1);
    if (!pat) continue;
    const prefix = negated ? "!" : "";
    if (pat.startsWith("/") || pat.includes("/")) {
      out.push(
        `${prefix}/${escapedBase}/${pat.replace(/^\/+/, "")}${dirSuffix}`,
      );
    } else {
      out.push(`${prefix}/${escapedBase}/${pat}${dirSuffix}`);
      out.push(`${prefix}/${escapedBase}/**/${pat}${dirSuffix}`);
    }
  }
  return out;
}

async function collectInJailAncestorIgnoreFiles(
  realBase: string,
  realSearchRoot: string,
): Promise<{
  readonly args: readonly string[];
  readonly cleanup: () => Promise<void>;
}> {
  const rel = relative(realBase, realSearchRoot).replace(/\\/g, "/");
  if (!rel || rel === ".") {
    return { args: [], cleanup: async () => {} };
  }

  const args: string[] = [];
  const rootGitignore = join(realBase, ".gitignore");
  try {
    const st = await statAsync(rootGitignore);
    if (st.isFile()) {
      args.push("--ignore-file", rootGitignore);
    }
  } catch {
    // No root .gitignore.
  }

  const parts = rel.split("/").filter(Boolean);
  const intermediateLines: string[] = [];
  let curRel = "";
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i];
    if (!part) continue;
    curRel = curRel ? `${curRel}/${part}` : part;
    try {
      const content = await readFileAsync(
        join(realBase, curRel, ".gitignore"),
        "utf8",
      );
      intermediateLines.push(...scopeGitignoreContentForRg(content, curRel));
    } catch {
      // No .gitignore in this intermediate directory.
    }
  }

  if (intermediateLines.length === 0) {
    return { args, cleanup: async () => {} };
  }

  const tempDir = await mkdtempAsync(join(tmpdir(), "loupe-rg-ignore-"));
  const tempFile = join(tempDir, "ancestors.ignore");
  await writeFileAsync(tempFile, `${intermediateLines.join("\n")}\n`, "utf8");
  args.push("--ignore-file", tempFile);
  return {
    args,
    cleanup: async () => {
      await rmAsync(tempDir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

function hasPosixGitignoreRule(content: string): boolean {
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (POSIX_CHAR_CLASS_RE.test(line)) return true;
  }
  return false;
}

async function dirHasPosixGitignore(dir: string): Promise<boolean> {
  try {
    const content = await readFileAsync(join(dir, ".gitignore"), "utf8");
    return hasPosixGitignoreRule(content);
  } catch {
    return false;
  }
}

async function hasPosixGitignoreInAncestors(
  realBase: string,
  realStartDir: string,
): Promise<boolean> {
  if (await dirHasPosixGitignore(realBase)) return true;
  const rel = relative(realBase, realStartDir).replace(/\\/g, "/");
  if (!rel || rel === ".") return false;
  const parts = rel.split("/").filter(Boolean);
  let curRel = "";
  for (const part of parts) {
    curRel = curRel ? `${curRel}/${part}` : part;
    if (await dirHasPosixGitignore(join(realBase, curRel))) return true;
  }
  return false;
}

async function walkJailedFilesAsync(
  realBase: string,
  startDir: string,
  signal: AbortSignal | undefined,
  onFile: (absPath: string, relPath: string, st: Stats) => boolean,
  globMatcher?: (relPath: string) => boolean,
  gitInfo?: GitWorktreeInfo,
  requireTracked = false,
  sharedTrackedLookup?: GitTrackedLookup,
): Promise<void> {
  const visitedDirs = new Set<string>();
  const emittedFiles = new Set<string>();
  const dirRuleCache = new Map<string, readonly GitignoreRule[]>();
  const excludeRules = readGitExcludeRulesSync(gitInfo);
  let realStart: string;
  try {
    realStart = await realpathAsync(startDir);
  } catch {
    return;
  }
  if (!containsPath(realBase, realStart)) return;

  const ruleRoot =
    gitInfo && containsPath(gitInfo.realGitRoot, realBase)
      ? gitInfo.realGitRoot
      : realBase;
  const initialRules = await collectAncestorGitignoreRules(ruleRoot, realStart);

  const trackedLookup =
    sharedTrackedLookup ??
    (gitInfo ? createGitTrackedLookup(gitInfo.realGitRoot) : undefined);
  const isTracked = (fullPath: string, isDir: boolean): boolean => {
    if (!gitInfo || !trackedLookup) return false;
    const relFromGitRoot = toDisplayRelPath(gitInfo.realGitRoot, fullPath);
    return trackedLookup.isTracked(relFromGitRoot, isDir);
  };
  const isExcludedByRepoRaw = (fullPath: string, isDir: boolean): boolean => {
    if (!gitInfo || excludeRules.length === 0) return false;
    const relFromGitRoot = toDisplayRelPath(gitInfo.realGitRoot, fullPath);
    return isPathExcludedByRules(relFromGitRoot, isDir, excludeRules);
  };

  const startIgnored = isPathGitignoredSync(
    realBase,
    realStart,
    true,
    gitInfo,
    {
      dirRuleCache,
      excludeRules,
    },
  );

  const visit = async (
    realDir: string,
    inheritedRules: readonly GitignoreRule[],
    insideIgnoredDir: boolean,
  ): Promise<boolean> => {
    if (signal?.aborted) return false;
    if (
      !containsPath(realBase, realDir) ||
      isGitDirPath(realBase, realDir) ||
      visitedDirs.has(realDir)
    ) {
      return true;
    }
    visitedDirs.add(realDir);

    const relDir = toDisplayRelPath(ruleRoot, realDir);
    const localRules =
      relDir === ""
        ? []
        : await readGitignoreRulesForDir(realDir, relDir === "." ? "" : relDir);
    const rules =
      localRules.length > 0
        ? [...inheritedRules, ...localRules]
        : inheritedRules;

    let entries: Dirent[];
    try {
      entries = await readdirAsync(realDir, { withFileTypes: true });
    } catch {
      return true;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (signal?.aborted) return false;
      if (SKIP_DIRS.has(entry.name)) continue;
      const fullPath = join(realDir, entry.name);

      if (entry.isDirectory()) {
        const rel = toDisplayRelPath(realBase, fullPath);
        if (isSensitivePath(rel)) continue;
        const relFromRuleRoot = toDisplayRelPath(ruleRoot, fullPath);
        const dirIgnored =
          insideIgnoredDir ||
          (rules.length > 0 && isGitignored(relFromRuleRoot, true, rules)) ||
          isExcludedByRepoRaw(fullPath, true);
        if ((requireTracked || dirIgnored) && !isTracked(fullPath, true)) {
          continue;
        }
        if (!(await visit(fullPath, rules, dirIgnored))) return false;
        continue;
      }

      if (entry.isFile()) {
        const rel = toDisplayRelPath(realBase, fullPath);
        if (isSensitivePath(rel)) continue;
        const relFromRuleRoot = toDisplayRelPath(ruleRoot, fullPath);
        const fileIgnored =
          insideIgnoredDir ||
          (rules.length > 0 && isGitignored(relFromRuleRoot, false, rules)) ||
          isExcludedByRepoRaw(fullPath, false);
        if ((requireTracked || fileIgnored) && !isTracked(fullPath, false)) {
          continue;
        }
        if (globMatcher && !globMatcher(rel)) continue;
        if (emittedFiles.has(fullPath)) continue;
        let st: Stats;
        try {
          st = await statAsync(fullPath);
        } catch {
          continue;
        }
        emittedFiles.add(fullPath);
        if (!onFile(fullPath, rel, st)) return false;
        continue;
      }

      if (entry.isSymbolicLink()) {
        let realEntry: string;
        let st: Stats;
        try {
          realEntry = await realpathAsync(fullPath);
          if (!containsPath(realBase, realEntry)) continue;
          if (isGitDirPath(realBase, realEntry)) continue;
          st = await statAsync(realEntry);
        } catch {
          continue;
        }
        const rel = toDisplayRelPath(realBase, realEntry);
        if (isSensitivePath(rel)) continue;
        if (st.isDirectory()) {
          const targetIgnored = isPathGitignoredSync(
            realBase,
            realEntry,
            true,
            gitInfo,
            {
              dirRuleCache,
              excludeRules,
            },
          );
          if (
            (requireTracked || targetIgnored) &&
            !isTracked(realEntry, true)
          ) {
            continue;
          }
          const targetRules = await collectAncestorGitignoreRules(
            ruleRoot,
            realEntry,
          );
          if (!(await visit(realEntry, targetRules, targetIgnored))) {
            return false;
          }
        } else if (st.isFile()) {
          if (requireTracked && gitInfo && !isTracked(realEntry, false)) {
            continue;
          }
          if (
            isPathGitignoredSync(realBase, realEntry, false, gitInfo, {
              checkTracked: true,
              dirRuleCache,
              excludeRules,
              trackedLookup,
            })
          ) {
            continue;
          }
          if (globMatcher && !globMatcher(rel)) continue;
          if (emittedFiles.has(realEntry)) continue;
          emittedFiles.add(realEntry);
          if (!onFile(realEntry, rel, st)) return false;
        }
      }
    }
    return true;
  };

  await visit(realStart, initialRules, startIgnored);
}

/**
 * Scan for symlink entries inside `startDir` whose resolved realpath stays
 * inside `realBase` (without using unrestricted `rg --follow`, which could
 * follow directory symlinks outside the workspace). Emits resolved in-jail
 * relative file paths via `onFile`.
 */
async function collectInJailSymlinkFilesAsync(
  realBase: string,
  startDir: string,
  signal: AbortSignal | undefined,
  onFile: (relPath: string, absPath: string) => boolean,
  deadlineMs?: number | (() => number | undefined),
  gitInfo?: GitWorktreeInfo,
): Promise<boolean> {
  let timedOut = false;
  const isExpired = (): boolean => {
    const activeDeadline =
      typeof deadlineMs === "function" ? deadlineMs() : deadlineMs;
    if (activeDeadline !== undefined && Date.now() >= activeDeadline) {
      timedOut = true;
      return true;
    }
    return false;
  };
  if (isExpired()) return true;

  const visitedDirs = new Set<string>();
  const emittedFiles = new Set<string>();
  const dirRuleCache = new Map<string, readonly GitignoreRule[]>();
  const excludeRules = readGitExcludeRulesSync(gitInfo);
  let realStart: string;
  try {
    realStart = await realpathAsync(startDir);
  } catch {
    return false;
  }
  if (!containsPath(realBase, realStart)) return false;
  if (isExpired()) return true;

  const ruleRoot =
    gitInfo && containsPath(gitInfo.realGitRoot, realBase)
      ? gitInfo.realGitRoot
      : realBase;
  const initialRules = await collectAncestorGitignoreRules(ruleRoot, realStart);

  const trackedLookup = gitInfo
    ? createGitTrackedLookup(gitInfo.realGitRoot)
    : undefined;
  const isTracked = (fullPath: string, isDir: boolean): boolean => {
    if (!gitInfo || !trackedLookup) return false;
    const relFromGitRoot = toDisplayRelPath(gitInfo.realGitRoot, fullPath);
    return trackedLookup.isTracked(relFromGitRoot, isDir);
  };
  const isExcludedByRepoRaw = (fullPath: string, isDir: boolean): boolean => {
    if (!gitInfo || excludeRules.length === 0) return false;
    const relFromGitRoot = toDisplayRelPath(gitInfo.realGitRoot, fullPath);
    return isPathExcludedByRules(relFromGitRoot, isDir, excludeRules);
  };

  const startIgnored = isPathGitignoredSync(
    realBase,
    realStart,
    true,
    gitInfo,
    {
      dirRuleCache,
      excludeRules,
    },
  );

  const visit = async (
    realDir: string,
    inheritedRules: readonly GitignoreRule[],
    insideSymlinkDir: boolean,
    insideIgnoredDir: boolean,
  ): Promise<boolean> => {
    if (signal?.aborted || isExpired()) return false;
    if (
      !containsPath(realBase, realDir) ||
      isGitDirPath(realBase, realDir) ||
      visitedDirs.has(realDir)
    ) {
      return true;
    }
    visitedDirs.add(realDir);

    const relDir = toDisplayRelPath(ruleRoot, realDir);
    const localRules =
      relDir === ""
        ? []
        : await readGitignoreRulesForDir(realDir, relDir === "." ? "" : relDir);
    const rules =
      localRules.length > 0
        ? [...inheritedRules, ...localRules]
        : inheritedRules;

    let entries: Dirent[];
    try {
      entries = await readdirAsync(realDir, { withFileTypes: true });
    } catch {
      return true;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (signal?.aborted || isExpired()) return false;
      if (SKIP_DIRS.has(entry.name)) continue;
      const fullPath = join(realDir, entry.name);

      if (entry.isDirectory()) {
        const rel = toDisplayRelPath(realBase, fullPath);
        if (isSensitivePath(rel)) continue;
        const relFromRuleRoot = toDisplayRelPath(ruleRoot, fullPath);
        const dirIgnored =
          insideIgnoredDir ||
          (rules.length > 0 && isGitignored(relFromRuleRoot, true, rules)) ||
          isExcludedByRepoRaw(fullPath, true);
        if (dirIgnored && !isTracked(fullPath, true)) {
          continue;
        }
        if (!(await visit(fullPath, rules, insideSymlinkDir, dirIgnored))) {
          return false;
        }
        continue;
      }

      if (entry.isFile()) {
        if (!insideSymlinkDir) continue;
        const rel = toDisplayRelPath(realBase, fullPath);
        if (isSensitivePath(rel)) continue;
        const relFromRuleRoot = toDisplayRelPath(ruleRoot, fullPath);
        const fileIgnored =
          insideIgnoredDir ||
          (rules.length > 0 && isGitignored(relFromRuleRoot, false, rules)) ||
          isExcludedByRepoRaw(fullPath, false);
        if (fileIgnored && !isTracked(fullPath, false)) {
          continue;
        }
        if (emittedFiles.has(fullPath)) continue;
        emittedFiles.add(fullPath);
        if (!onFile(rel, fullPath)) return false;
        continue;
      }

      if (entry.isSymbolicLink()) {
        let realEntry: string;
        let st: Stats;
        try {
          realEntry = await realpathAsync(fullPath);
          if (isExpired()) return false;
          if (!containsPath(realBase, realEntry)) continue;
          if (isGitDirPath(realBase, realEntry)) continue;
          st = await statAsync(realEntry);
          if (isExpired()) return false;
        } catch {
          continue;
        }
        const rel = toDisplayRelPath(realBase, realEntry);
        if (isSensitivePath(rel)) continue;
        if (st.isDirectory()) {
          const targetIgnored = isPathGitignoredSync(
            realBase,
            realEntry,
            true,
            gitInfo,
            {
              dirRuleCache,
              excludeRules,
            },
          );
          if (targetIgnored && !isTracked(realEntry, true)) {
            continue;
          }
          const targetRules = await collectAncestorGitignoreRules(
            ruleRoot,
            realEntry,
          );
          if (isExpired()) return false;
          if (!(await visit(realEntry, targetRules, true, targetIgnored))) {
            return false;
          }
        } else if (st.isFile()) {
          if (
            isPathGitignoredSync(realBase, realEntry, false, gitInfo, {
              checkTracked: true,
              dirRuleCache,
              excludeRules,
              trackedLookup,
            })
          ) {
            continue;
          }
          if (emittedFiles.has(realEntry)) continue;
          emittedFiles.add(realEntry);
          if (!onFile(rel, realEntry)) return false;
        }
      }
    }
    return true;
  };

  await visit(realStart, initialRules, false, startIgnored);
  return timedOut;
}

const rgAvailabilityCache = new Map<string, Promise<boolean>>();

function isRgAvailable(binary: string): Promise<boolean> {
  const cached = rgAvailabilityCache.get(binary);
  if (cached) return cached;
  const probe = new Promise<boolean>((resolvePromise) => {
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(ok);
    };
    const child = spawn(binary, ["--version"], {
      stdio: "ignore",
    });
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already exited.
      }
      finish(false);
    }, 2_000);
    timer.unref?.();
    child.on("error", () => finish(false));
    child.on("close", (code) => finish(code === 0));
  });
  rgAvailabilityCache.set(binary, probe);
  return probe;
}

function rgChildEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR"]) {
    const val = process.env[key];
    if (val !== undefined) env[key] = val;
  }
  return env;
}

function canPassGlobToRg(glob: string): boolean {
  return (
    glob.length > 0 &&
    glob.length <= MAX_GLOB_LENGTH &&
    !glob.includes("{") &&
    !glob.includes("}") &&
    !glob.includes("[") &&
    !glob.includes("]") &&
    !glob.includes("\0") &&
    !glob.startsWith("!")
  );
}

type RgGrepOutcome =
  | {
      readonly kind: "ok";
      readonly matches: string[];
      readonly bytes: number;
      readonly truncated: boolean;
      readonly matchedFiles: ReadonlySet<string>;
    }
  | { readonly kind: "fallback" };

async function runRgGrep(opts: {
  readonly rgBinary: string;
  readonly realBase: string;
  readonly searchRoot: string;
  readonly external: boolean;
  readonly files?: readonly string[];
  readonly pattern: string;
  readonly caseSensitive: boolean;
  readonly globMatcher?: (relPath: string) => boolean;
  readonly maxFileBytes: number;
  readonly limit: number;
  readonly maxBytes?: number;
  readonly timeoutMs: number;
  readonly reportedTimeoutMs?: number;
  readonly signal: AbortSignal | undefined;
  readonly ancestorIgnoreArgs?: readonly string[];
  readonly gitWorktreeInfo?: GitWorktreeInfo;
  readonly repoExcludeRules?: readonly GitignoreRule[];
  readonly requireTracked?: boolean;
  readonly trackedLookup?: GitTrackedLookup;
}): Promise<RgGrepOutcome> {
  if (opts.signal?.aborted) {
    throw new Error("grep_files aborted");
  }

  const realSearchRoot = opts.external
    ? opts.searchRoot
    : await realpathAsync(opts.searchRoot).catch(() => opts.searchRoot);
  let ancestorIgnoreArgs = opts.ancestorIgnoreArgs;
  let ownedCleanup: (() => Promise<void>) | undefined;
  if (!ancestorIgnoreArgs && !opts.external && !opts.files) {
    const collected = await collectInJailAncestorIgnoreFiles(
      opts.realBase,
      realSearchRoot,
    );
    ancestorIgnoreArgs = collected.args;
    ownedCleanup = collected.cleanup;
  }

  try {
    return await new Promise<RgGrepOutcome>((resolvePromise, rejectPromise) => {
      if (opts.signal?.aborted) {
        rejectPromise(new Error("grep_files aborted"));
        return;
      }

      const cwd = opts.external ? dirname(opts.searchRoot) : opts.realBase;
      const target = opts.external
        ? opts.searchRoot
        : relative(opts.realBase, opts.searchRoot) || ".";
      const searchRootRel = opts.external
        ? ""
        : relative(opts.realBase, realSearchRoot).replace(/\\/g, "/");
      const maxBytes = opts.maxBytes ?? MAX_TOOL_OUTPUT_BYTES;
      const reportedTimeoutMs = opts.reportedTimeoutMs ?? opts.timeoutMs;

      // Never pass positive user `--glob` flags to `rg` in grep mode because
      // ripgrep lets positive `--glob` override `.gitignore` exclusions. Rely
      // on `globMatcher` post-filtering in `handleLine` instead.
      const args = [
        "--json",
        "--hidden",
        "--with-filename",
        "--no-heading",
        "--no-messages",
        "--color",
        "never",
        "--no-require-git",
        "--no-ignore-global",
        "--no-ignore-dot",
        "--no-ignore-exclude",
        ...(!opts.external
          ? ["--no-ignore-parent", ...(ancestorIgnoreArgs ?? [])]
          : []),
        "--max-filesize",
        String(opts.maxFileBytes),
        opts.caseSensitive ? "--case-sensitive" : "--ignore-case",
        ...(!opts.external && !opts.files
          ? [...buildSkipDirRgGlobs(searchRootRel), ...SENSITIVE_RG_GLOBS]
          : []),
        "--regexp",
        opts.pattern,
        "--",
        ...(opts.files ?? [target]),
      ];

      const child = spawn(opts.rgBinary, args, {
        cwd,
        env: rgChildEnv(),
        stdio: ["ignore", "pipe", "pipe"],
      });

      const matches: string[] = [];
      const matchedFiles = new Set<string>();
      const dirRuleCache = new Map<string, readonly GitignoreRule[]>();
      const trackedLookup =
        opts.trackedLookup ??
        (opts.gitWorktreeInfo
          ? createGitTrackedLookup(opts.gitWorktreeInfo.realGitRoot)
          : undefined);
      const hasRepoRootOutsideBase = Boolean(
        opts.gitWorktreeInfo &&
        opts.gitWorktreeInfo.realGitRoot !== opts.realBase &&
        containsPath(opts.gitWorktreeInfo.realGitRoot, opts.realBase),
      );
      const searchRootIsIgnored =
        !opts.external &&
        !opts.files &&
        isPathGitignoredSync(
          opts.realBase,
          realSearchRoot,
          true,
          opts.gitWorktreeInfo,
          {
            dirRuleCache,
            excludeRules: opts.repoExcludeRules,
          },
        );
      let bytes = 0;
      let truncated = false;
      let settled = false;
      let buffer = "";

      const cleanup = (): void => {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
      };

      const killChild = (): void => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already exited.
        }
      };

      const finish = (outcome: RgGrepOutcome): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolvePromise(outcome);
      };

      const fail = (err: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        killChild();
        rejectPromise(err);
      };

      const onAbort = (): void => {
        fail(new Error("grep_files aborted"));
      };
      opts.signal?.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        fail(
          new Error(
            `grep_files timed out after ${reportedTimeoutMs}ms (pattern backtracking or oversized search)`,
          ),
        );
      }, opts.timeoutMs);
      timer.unref?.();

      const handleLine = (line: string): void => {
        if (truncated || !line.trim()) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          return;
        }
        if (!parsed || typeof parsed !== "object") return;
        const ev = parsed as {
          type?: unknown;
          data?: {
            path?: { text?: unknown };
            line_number?: unknown;
            lines?: { text?: unknown };
          };
        };
        if (ev.type !== "match" || !ev.data) return;
        const rawPath = ev.data.path?.text;
        const lineNum = ev.data.line_number;
        const rawLine = ev.data.lines?.text;
        if (
          typeof rawPath !== "string" ||
          typeof lineNum !== "number" ||
          typeof rawLine !== "string"
        ) {
          return;
        }

        let relPath: string;
        let matchedKey: string;
        if (opts.external) {
          relPath = basename(opts.searchRoot);
          matchedKey = opts.searchRoot;
          if (opts.globMatcher && !opts.globMatcher(relPath)) return;
        } else {
          const absCandidate = resolve(opts.realBase, rawPath);
          if (!containsPath(opts.realBase, absCandidate)) return;
          relPath = toDisplayRelPath(opts.realBase, absCandidate);
          if (isSensitivePath(relPath)) return;
          if (opts.requireTracked && opts.gitWorktreeInfo) {
            if (!trackedLookup) return;
            const relFromGitRoot = toDisplayRelPath(
              opts.gitWorktreeInfo.realGitRoot,
              absCandidate,
            );
            if (!trackedLookup.isTracked(relFromGitRoot, false)) {
              return;
            }
          }
          if (searchRootIsIgnored) {
            if (!opts.gitWorktreeInfo || !trackedLookup) return;
            const relFromGitRoot = toDisplayRelPath(
              opts.gitWorktreeInfo.realGitRoot,
              absCandidate,
            );
            if (!trackedLookup.isTracked(relFromGitRoot, false)) {
              return;
            }
          } else if (hasRepoRootOutsideBase) {
            if (
              isPathGitignoredSync(
                opts.realBase,
                absCandidate,
                false,
                opts.gitWorktreeInfo,
                {
                  checkTracked: true,
                  dirRuleCache,
                  excludeRules: opts.repoExcludeRules,
                  trackedLookup,
                },
              )
            ) {
              return;
            }
          } else if (
            opts.gitWorktreeInfo &&
            opts.repoExcludeRules &&
            opts.repoExcludeRules.length > 0
          ) {
            const relFromGitRoot = toDisplayRelPath(
              opts.gitWorktreeInfo.realGitRoot,
              absCandidate,
            );
            if (
              isPathExcludedByRules(
                relFromGitRoot,
                false,
                opts.repoExcludeRules,
              ) &&
              !(trackedLookup?.isTracked(relFromGitRoot, false) ?? false)
            ) {
              return;
            }
          }
          matchedKey = absCandidate;
          if (!opts.files && containsPath(realSearchRoot, absCandidate)) {
            const relFromRoot = toDisplayRelPath(realSearchRoot, absCandidate);
            if (
              relFromRoot &&
              relFromRoot !== "." &&
              relFromRoot.split("/").some((seg) => SKIP_DIRS.has(seg))
            ) {
              return;
            }
          }
          if (opts.globMatcher && !opts.globMatcher(relPath)) return;
        }

        const trimmedLine = rawLine.replace(/\r?\n$/, "");
        const clipped =
          trimmedLine.length > MAX_GREP_LINE_CHARS
            ? `${trimmedLine.slice(0, MAX_GREP_LINE_CHARS)}...`
            : trimmedLine;
        const entry = `${relPath}:${lineNum}:${clipped}`;
        const entryBytes = Buffer.byteLength(entry, "utf8") + 1;
        if (matches.length >= opts.limit || bytes + entryBytes > maxBytes) {
          truncated = true;
          killChild();
          return;
        }
        matches.push(entry);
        matchedFiles.add(matchedKey);
        bytes += entryBytes;
      };

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        if (truncated || settled) return;
        buffer += chunk;
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) handleLine(line);
      });
      child.stderr.on("data", () => {
        // Drain stderr so child never blocks on a full pipe.
      });
      child.on("error", () => finish({ kind: "fallback" }));
      child.on("close", (code) => {
        if (settled) return;
        if (!truncated && buffer.trim()) handleLine(buffer);
        if (truncated) {
          finish({
            kind: "ok",
            matches,
            bytes,
            truncated: true,
            matchedFiles,
          });
          return;
        }
        if (code === 0 || code === 1) {
          finish({
            kind: "ok",
            matches,
            bytes,
            truncated: false,
            matchedFiles,
          });
          return;
        }
        finish({ kind: "fallback" });
      });
    });
  } finally {
    await ownedCleanup?.();
  }
}

type RgFindOutcome =
  | {
      readonly kind: "ok";
      readonly found: string[];
      readonly bytes: number;
      readonly truncated: boolean;
    }
  | { readonly kind: "fallback" };

async function runRgFind(opts: {
  readonly rgBinary: string;
  readonly realBase: string;
  readonly searchRoot: string;
  readonly glob?: string;
  readonly globMatcher?: (relPath: string) => boolean;
  readonly limit: number;
  readonly timeoutMs: number;
  readonly signal: AbortSignal | undefined;
  readonly ancestorIgnoreArgs?: readonly string[];
  readonly gitWorktreeInfo?: GitWorktreeInfo;
  readonly repoExcludeRules?: readonly GitignoreRule[];
  readonly skipGitignoreFilter?: boolean;
  readonly requireTracked?: boolean;
  readonly trackedLookup?: GitTrackedLookup;
}): Promise<RgFindOutcome> {
  if (opts.signal?.aborted) {
    throw new Error("find_files aborted");
  }

  let ownedCleanup: (() => Promise<void>) | undefined;
  let ancestorIgnoreArgs = opts.ancestorIgnoreArgs;
  if (ancestorIgnoreArgs === undefined) {
    const realSearchRoot = await realpathAsync(opts.searchRoot).catch(
      () => opts.searchRoot,
    );
    const collected = await collectInJailAncestorIgnoreFiles(
      opts.realBase,
      realSearchRoot,
    );
    ancestorIgnoreArgs = collected.args;
    ownedCleanup = collected.cleanup;
  }

  try {
    return await new Promise<RgFindOutcome>((resolvePromise, rejectPromise) => {
      if (opts.signal?.aborted) {
        rejectPromise(new Error("find_files aborted"));
        return;
      }

      const relRoot =
        relative(opts.realBase, opts.searchRoot).replace(/\\/g, "/") || ".";
      const normalizedGlob = opts.glob
        ? normalizeGlobPattern(opts.glob)
        : undefined;
      const passedPositiveGlob = Boolean(
        normalizedGlob && canPassGlobToRg(normalizedGlob),
      );
      const dirRuleCache = new Map<string, readonly GitignoreRule[]>();
      const trackedLookup =
        opts.trackedLookup ??
        (opts.gitWorktreeInfo
          ? createGitTrackedLookup(opts.gitWorktreeInfo.realGitRoot)
          : undefined);
      const hasRepoRootOutsideBase = Boolean(
        opts.gitWorktreeInfo &&
        opts.gitWorktreeInfo.realGitRoot !== opts.realBase &&
        containsPath(opts.gitWorktreeInfo.realGitRoot, opts.realBase),
      );
      const searchRootIsIgnored =
        !opts.skipGitignoreFilter &&
        isPathGitignoredSync(
          opts.realBase,
          opts.searchRoot,
          true,
          opts.gitWorktreeInfo,
          {
            dirRuleCache,
            excludeRules: opts.repoExcludeRules,
          },
        );
      const args = [
        "--files",
        "--hidden",
        "--no-messages",
        "--color",
        "never",
        "--no-require-git",
        "--no-ignore-global",
        "--no-ignore-dot",
        "--no-ignore-parent",
        ...ancestorIgnoreArgs,
        ...buildSkipDirRgGlobs(relRoot),
        ...(!opts.skipGitignoreFilter ? SENSITIVE_RG_GLOBS : []),
        ...(passedPositiveGlob && normalizedGlob
          ? ["--glob", normalizedGlob]
          : []),
        "--",
        relRoot,
      ];

      const child = spawn(opts.rgBinary, args, {
        cwd: opts.realBase,
        env: rgChildEnv(),
        stdio: ["ignore", "pipe", "pipe"],
      });

      const found: string[] = [];
      let bytes = 0;
      let truncated = false;
      let settled = false;
      let buffer = "";

      const cleanup = (): void => {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
      };

      const killChild = (): void => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already exited.
        }
      };

      const finish = (outcome: RgFindOutcome): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolvePromise(outcome);
      };

      const fail = (err: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        killChild();
        rejectPromise(err);
      };

      const onAbort = (): void => {
        fail(new Error("find_files aborted"));
      };
      opts.signal?.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        fail(new Error(`find_files timed out after ${opts.timeoutMs}ms`));
      }, opts.timeoutMs);
      timer.unref?.();

      const handleLine = (line: string): void => {
        if (truncated) return;
        const trimmed = line.replace(/\r$/, "");
        if (!trimmed) return;
        const absCandidate = resolve(opts.realBase, trimmed);
        if (!containsPath(opts.realBase, absCandidate)) return;
        const relPath = relative(opts.realBase, absCandidate).replace(
          /\\/g,
          "/",
        );
        if (isSensitivePath(relPath)) return;
        if (opts.requireTracked && opts.gitWorktreeInfo) {
          if (!trackedLookup) return;
          const relFromGitRoot = toDisplayRelPath(
            opts.gitWorktreeInfo.realGitRoot,
            absCandidate,
          );
          if (!trackedLookup.isTracked(relFromGitRoot, false)) {
            return;
          }
        }
        if (!opts.skipGitignoreFilter) {
          if (searchRootIsIgnored) {
            if (!opts.gitWorktreeInfo || !trackedLookup) return;
            const relFromGitRoot = toDisplayRelPath(
              opts.gitWorktreeInfo.realGitRoot,
              absCandidate,
            );
            if (!trackedLookup.isTracked(relFromGitRoot, false)) {
              return;
            }
          } else if (passedPositiveGlob || hasRepoRootOutsideBase) {
            if (
              isPathGitignoredSync(
                opts.realBase,
                absCandidate,
                false,
                opts.gitWorktreeInfo,
                {
                  checkTracked: true,
                  dirRuleCache,
                  excludeRules: opts.repoExcludeRules,
                  trackedLookup,
                },
              )
            ) {
              return;
            }
          } else if (
            opts.gitWorktreeInfo &&
            opts.repoExcludeRules &&
            opts.repoExcludeRules.length > 0
          ) {
            const relFromGitRoot = toDisplayRelPath(
              opts.gitWorktreeInfo.realGitRoot,
              absCandidate,
            );
            if (
              isPathExcludedByRules(
                relFromGitRoot,
                false,
                opts.repoExcludeRules,
              ) &&
              !(trackedLookup?.isTracked(relFromGitRoot, false) ?? false)
            ) {
              return;
            }
          }
        }
        if (opts.globMatcher && !opts.globMatcher(relPath)) return;
        const entryBytes = Buffer.byteLength(relPath, "utf8") + 1;
        if (
          found.length >= opts.limit ||
          bytes + entryBytes > MAX_TOOL_OUTPUT_BYTES
        ) {
          truncated = true;
          killChild();
          return;
        }
        found.push(relPath);
        bytes += entryBytes;
      };

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        if (truncated || settled) return;
        buffer += chunk;
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) handleLine(line);
      });
      child.stderr.on("data", () => {
        // Drain stderr.
      });
      child.on("error", () => finish({ kind: "fallback" }));
      child.on("close", (code) => {
        if (settled) return;
        if (!truncated && buffer.replace(/\r$/, "").length > 0) {
          handleLine(buffer);
        }
        if (truncated) {
          finish({ kind: "ok", found, bytes, truncated: true });
          return;
        }
        if (code === 0 || code === 1) {
          finish({ kind: "ok", found, bytes, truncated: false });
          return;
        }
        finish({ kind: "fallback" });
      });
    });
  } finally {
    await ownedCleanup?.();
  }
}

type PosixGitignoreScanResult = {
  readonly hasPosix: boolean;
  readonly cacheable: boolean;
};

const MAX_SCAN_CACHE_ENTRIES = 64;
const MAX_CACHED_SYMLINK_FILES = 5_000;

type InJailSymlinkEntry = {
  readonly relPath: string;
  readonly absPath: string;
};

type InFlightScan<T> = {
  readonly controller: AbortController;
  waiters: number;
  maxDeadlineMs: number | undefined;
  readonly promise: Promise<T>;
};

type SymlinkScanResult = {
  readonly entries: readonly InJailSymlinkEntry[];
  readonly complete: boolean;
  readonly truncated: boolean;
};

type ScanStores = {
  readonly gitignore: Map<string, boolean>;
  readonly gitignoreInFlight: Map<
    string,
    InFlightScan<PosixGitignoreScanResult>
  >;
  readonly symlinks: Map<string, readonly InJailSymlinkEntry[]>;
  readonly symlinkInFlight: Map<string, InFlightScan<SymlinkScanResult>>;
};

function newScanStores(): ScanStores {
  return {
    gitignore: new Map(),
    gitignoreInFlight: new Map(),
    symlinks: new Map(),
    symlinkInFlight: new Map(),
  };
}

const piScanStores = new WeakMap<PiScanCache, ScanStores>();

/**
 * Read-only `.gitignore` and in-jail symlink scan cache shareable across
 * multiple `createPiTools` instances (reviewers, ensemble legs, verify passes)
 * over the same immutable checkout. Only consulted when a tool instance runs
 * with `readOnly: true` and `immutableSnapshot: true`; entries are keyed by the
 * canonical workdir and search root.
 */
export class PiScanCache {
  constructor() {
    piScanStores.set(this, newScanStores());
  }

  /**
   * Drop retained scan results. In-flight scans are left to their waiters
   * (they evict themselves on settle), so clearing never aborts a scan a
   * still-running session depends on.
   */
  clear(): void {
    const stores = piScanStores.get(this);
    if (!stores) return;
    stores.gitignore.clear();
    stores.symlinks.clear();
  }
}

/** Create a {@link PiScanCache} for sharing across tool instances in one run. */
export function createPiScanCache(): PiScanCache {
  return new PiScanCache();
}

function setBoundedCacheEntry<K, V>(
  cache: Map<K, V>,
  key: K,
  value: V,
  maxEntries: number,
): void {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= maxEntries) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

async function hasPosixGitignoreInSubtree(opts: {
  readonly rgBinary: string;
  readonly realBase: string;
  readonly searchRoot: string;
  readonly ancestorIgnoreArgs?: readonly string[];
  readonly timeoutMs: number;
  readonly signal: AbortSignal | undefined;
}): Promise<PosixGitignoreScanResult> {
  const scan = await runRgFind({
    rgBinary: opts.rgBinary,
    realBase: opts.realBase,
    searchRoot: opts.searchRoot,
    glob: "**/.gitignore",
    limit: MAX_GITIGNORE_SCAN_FILES,
    timeoutMs: opts.timeoutMs,
    signal: opts.signal,
    ancestorIgnoreArgs: opts.ancestorIgnoreArgs,
    skipGitignoreFilter: true,
  });
  if (scan.kind !== "ok") {
    return { hasPosix: true, cacheable: false };
  }
  if (scan.truncated) {
    return { hasPosix: true, cacheable: true };
  }
  for (const relPath of scan.found) {
    if (basename(relPath) !== ".gitignore") continue;
    try {
      const content = await readFileAsync(join(opts.realBase, relPath), "utf8");
      if (hasPosixGitignoreRule(content)) {
        return { hasPosix: true, cacheable: true };
      }
    } catch {
      return { hasPosix: true, cacheable: false };
    }
  }
  return { hasPosix: false, cacheable: true };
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

function truncateUtf8Bytes(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) {
    end--;
  }
  return buf.subarray(0, end).toString("utf8");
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

/**
 * Extract the path component of a git `rev:path` (or `:N:path`) expression
 * while tracking balanced `{...}` delimiters so colons inside revision syntax
 * like `HEAD^{/:*}:.env` or `HEAD@{00:00}:.env` cannot hide a sensitive path.
 */
function extractGitRevPath(arg: string): {
  readonly hasRevPath: boolean;
  readonly revPath: string;
} {
  if (/^:[0-3]:/.test(arg)) {
    return { hasRevPath: true, revPath: arg.slice(3) };
  }
  let braceDepth = 0;
  for (let i = 0; i < arg.length; i++) {
    const ch = arg[i];
    if (ch === "{") {
      braceDepth += 1;
    } else if (ch === "}") {
      if (braceDepth === 0) {
        throw new Error(`Disallowed revision/path expression "${arg}"`);
      }
      braceDepth -= 1;
    } else if (ch === ":" && braceDepth === 0) {
      return { hasRevPath: true, revPath: arg.slice(i + 1) };
    }
  }
  if (braceDepth !== 0) {
    throw new Error(`Disallowed revision/path expression "${arg}"`);
  }
  return { hasRevPath: false, revPath: "" };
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
    /(?:^|[\\/:])\.\.(?:$|[\\/])/.test(arg)
  ) {
    throw new Error(`Disallowed path-like git argument "${arg}"`);
  }
  if (/^:(?:\(|[!/^])/.test(arg) || arg.startsWith(":/")) {
    throw new Error(`Disallowed git pathspec magic "${arg}"`);
  }
  // Reject revision expressions combining `:` with `^{` or `@{` (e.g.
  // `HEAD^{/:*}:.env` or `HEAD@{12:00}:.env`) so git's rev-parse grammar
  // cannot smuggle a sensitive path past path validation.
  if (arg.includes(":") && (arg.includes("^{") || arg.includes("@{"))) {
    throw new Error(`Disallowed revision/path expression "${arg}"`);
  }
  const { hasRevPath, revPath } = extractGitRevPath(arg);
  if (hasRevPath) {
    const normalizedRevPath = revPath.replace(/^\.\//, "");
    if (
      revPath.startsWith("/") ||
      revPath.startsWith("\\") ||
      revPath.startsWith("~") ||
      /(?:^|[\\/])\.\.(?:$|[\\/])/.test(revPath) ||
      /(?:^|[\\/])\.git(?:$|[\\/])/i.test(normalizedRevPath)
    ) {
      throw new Error(`Disallowed path-like git argument "${arg}"`);
    }
    if (
      (revPath && isSensitivePath(revPath)) ||
      (normalizedRevPath && isSensitivePath(normalizedRevPath))
    ) {
      throw new Error(`Refusing to inspect sensitive path "${arg}"`);
    }
  } else if (isSensitivePath(arg)) {
    throw new Error(`Refusing to inspect sensitive path "${arg}"`);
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
    const resolved = resolveJailedPath(realBase, arg);
    const rel = toDisplayRelPath(realBase, resolved);
    if (isSensitivePath(rel)) {
      throw new Error(`Refusing to inspect sensitive path "${arg}"`);
    }
  }
}

/**
 * Extract validated positional tokens from `flagArgs` (skipping flags and their
 * separate value tokens).
 */
function collectGitPositionalArgs(
  subcommand: AllowedGitSubcommand,
  flagArgs: readonly string[],
): string[] {
  const allowed = ALLOWED_GIT_OPTIONS[subcommand];
  const shorthands = ALLOWED_GIT_SHORTHANDS[subcommand];
  const positionals: string[] = [];
  for (let i = 0; i < flagArgs.length; i++) {
    const arg = flagArgs[i];
    if (arg === undefined) continue;
    if (!arg.startsWith("-")) {
      positionals.push(arg);
      continue;
    }
    if (shorthands.some((re) => re.test(arg)) || arg.includes("=")) {
      continue;
    }
    const spec = allowed[arg];
    if (spec?.kind === "value") {
      i += 1;
    }
  }
  return positionals;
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
      const spec = flagName.startsWith("--") ? allowed[flagName] : undefined;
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
    if (spec.kind === "equals-value") {
      throw new Error(
        `Git ${subcommand} option "${arg}" requires an explicit "=value"`,
      );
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

type GitConfigOverride = readonly [key: string, value: string];

const STATIC_GIT_CONFIG_OVERRIDES: readonly GitConfigOverride[] = [
  ["core.fsmonitor", "false"],
  ["core.pager", "cat"],
  ["core.hooksPath", "/dev/null"],
  ["core.sshCommand", "/bin/false"],
  ["core.askPass", "/bin/false"],
  ["core.editor", "/bin/false"],
  ["core.gitProxy", ""],
  ["core.attributesFile", "/dev/null"],
  ["core.excludesFile", "/dev/null"],
  ["core.quotePath", "false"],
  ["color.ui", "never"],
  ["color.diff", "never"],
  ["color.status", "never"],
  ["color.branch", "never"],
  ["color.interactive", "never"],
  ["diff.noprefix", "false"],
  ["diff.mnemonicPrefix", "false"],
  ["diff.srcPrefix", "a/"],
  ["diff.dstPrefix", "b/"],
  ["diff.submodule", "short"],
  ["diff.ignoreSubmodules", "all"],
  ["diff.external", ""],
  ["diff.textconv", ""],
  ["diff.orderFile", "/dev/null"],
  ["status.submoduleSummary", "false"],
  ["submodule.recurse", "false"],
  ["log.showSignature", "false"],
  ["protocol.allow", "never"],
  ["gpg.program", "/bin/false"],
  ["gpg.openpgp.program", "/bin/false"],
  ["gpg.x509.program", "/bin/false"],
  ["gpg.ssh.program", "/bin/false"],
  ["credential.helper", ""],
  ["mailmap.file", ""],
  ["mailmap.blob", ""],
];

type CachedGitNeutralizers = {
  readonly fingerprint: string;
  readonly overrides: readonly GitConfigOverride[];
  readonly blameIgnoreRevsFiles: readonly string[];
};

const gitNeutralizerCache = new Map<string, CachedGitNeutralizers>();
let gitNeutralizerProbeCount = 0;

type CachedShallowRepoCheck = {
  readonly fingerprint: string;
  readonly isShallowOrBlobless: boolean;
};

const MAX_SHALLOW_REPO_CACHE_ENTRIES = 256;
const shallowRepoCache = new Map<string, CachedShallowRepoCheck>();

/** Clear the per-repository git config neutralizer and shallow-clone caches (for testing or reset). */
export function clearGitNeutralizerCache(): void {
  gitNeutralizerCache.clear();
  gitNeutralizerProbeCount = 0;
  shallowRepoCache.clear();
}

/** Return the number of `git config --list` probes executed since process start or last cache clear. */
export function getGitNeutralizerProbeCount(): number {
  return gitNeutralizerProbeCount;
}

function statFingerprint(filePath: string): string {
  try {
    const st = statSync(filePath);
    return `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  } catch {
    return "missing";
  }
}

function canonicalConfigPath(baseDir: string, filePath: string): string {
  const resolved = resolve(baseDir, filePath);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

type GitConfigFingerprint = {
  readonly fingerprint: string;
  readonly fingerprintedFiles: ReadonlySet<string>;
};

function computeGitConfigFingerprint(realBase: string): GitConfigFingerprint {
  const dotGit = join(realBase, ".git");
  const fingerprintedFiles = new Set<string>();
  const addTrackedFile = (filePath: string): string => {
    fingerprintedFiles.add(canonicalConfigPath(realBase, filePath));
    return statFingerprint(filePath);
  };
  try {
    const st = statSync(dotGit);
    if (st.isDirectory()) {
      const fingerprint = `dir|${addTrackedFile(join(dotGit, "config"))}|${addTrackedFile(join(dotGit, "config.worktree"))}`;
      return { fingerprint, fingerprintedFiles };
    }
    if (st.isFile()) {
      const text = readFileSync(dotGit, "utf8");
      const match = /^gitdir:\s*(.+)$/m.exec(text);
      if (!match?.[1]) return { fingerprint: "", fingerprintedFiles };
      const gitDir = resolve(realBase, match[1].trim());
      const parts = [
        `file|${statFingerprint(dotGit)}`,
        addTrackedFile(join(gitDir, "config")),
        addTrackedFile(join(gitDir, "config.worktree")),
      ];
      const commonDirFile = join(gitDir, "commondir");
      if (existsSync(commonDirFile)) {
        const commonRel = readFileSync(commonDirFile, "utf8").trim();
        if (commonRel) {
          const commonDir = resolve(gitDir, commonRel);
          parts.push(addTrackedFile(join(commonDir, "config")));
        }
      }
      return { fingerprint: parts.join("|"), fingerprintedFiles };
    }
  } catch {
    return { fingerprint: "", fingerprintedFiles };
  }
  return { fingerprint: "", fingerprintedFiles };
}

function validateBlameIgnoreRevsFiles(
  realBase: string,
  values: readonly string[],
): void {
  for (const value of values) {
    if (!value) continue;
    if (value.startsWith("~")) {
      throw new Error(
        'Disallowed repository "blame.ignoreRevsFile" outside workdir',
      );
    }
    try {
      resolveJailedPath(realBase, value);
    } catch {
      throw new Error(
        'Disallowed repository "blame.ignoreRevsFile" outside workdir',
      );
    }
  }
}

function collectRepoGitNeutralizers(
  realBase: string,
  subcommand: AllowedGitSubcommand,
  env: Record<string, string>,
): readonly GitConfigOverride[] {
  const { fingerprint, fingerprintedFiles } =
    computeGitConfigFingerprint(realBase);
  let cached = fingerprint ? gitNeutralizerCache.get(realBase) : undefined;

  if (!cached || cached.fingerprint !== fingerprint) {
    gitNeutralizerProbeCount += 1;
    const res = spawnSync(
      "git",
      [
        "-C",
        realBase,
        "--work-tree",
        realBase,
        "--no-pager",
        "config",
        "--list",
        "--show-origin",
        "--includes",
        "-z",
      ],
      {
        cwd: realBase,
        env,
        encoding: "utf8",
        timeout: 3_000,
        maxBuffer: 1024 * 1024,
      },
    );
    if (res.error || res.status !== 0) {
      throw new Error(
        `Failed to inspect repository git config before git_inspect: ${res.error?.message ?? (res.stderr.trim() || `exit ${res.status}`)}`,
      );
    }

    const overrides: GitConfigOverride[] = [];
    const blameIgnoreRevsFiles: string[] = [];
    const seen = new Set<string>();
    const addOverride = (key: string, value: string): void => {
      const id = `${key}\0${value}`;
      if (seen.has(id)) return;
      seen.add(id);
      overrides.push([key, value]);
    };

    // Only cache when every observed config entry originates strictly from
    // fingerprinted repo/worktree config files and no include.path / includeIf
    // directives are present (otherwise external included files could be
    // created or mutated without changing the fingerprinted files).
    let cacheable = Boolean(fingerprint);
    const tokens = res.stdout.split("\0");
    // Trailing NUL produces a final empty string element.
    const usableCount =
      tokens.length > 0 && tokens[tokens.length - 1] === ""
        ? tokens.length - 1
        : tokens.length;
    if (usableCount % 2 !== 0) {
      cacheable = false;
    }

    for (let i = 0; i + 1 < usableCount; i += 2) {
      const origin = tokens[i] ?? "";
      const entry = tokens[i + 1] ?? "";
      if (!entry) continue;

      if (!origin.startsWith("file:")) {
        cacheable = false;
      } else {
        const originPath = canonicalConfigPath(
          realBase,
          origin.slice("file:".length),
        );
        if (!fingerprintedFiles.has(originPath)) {
          cacheable = false;
        }
      }

      const nl = entry.indexOf("\n");
      const rawKey = nl === -1 ? entry : entry.slice(0, nl);
      const value = nl === -1 ? "" : entry.slice(nl + 1);
      if (!rawKey) continue;
      if (rawKey.includes("\r")) {
        throw new Error(
          "Disallowed control character in repository git config key before git_inspect",
        );
      }

      const lowerKey = rawKey.toLowerCase();
      if (
        lowerKey === "include.path" ||
        /^includeif\..+\.path$/.test(lowerKey)
      ) {
        cacheable = false;
      }

      if (lowerKey === "blame.ignorerevsfile" && value.length > 0) {
        blameIgnoreRevsFiles.push(value);
        continue;
      }

      const filterMatch =
        /^filter\.(.+)\.(?:clean|smudge|process|required)$/i.exec(rawKey);
      if (filterMatch?.[1]) {
        const driver = filterMatch[1];
        addOverride(`filter.${driver}.clean`, "");
        addOverride(`filter.${driver}.smudge`, "");
        addOverride(`filter.${driver}.process`, "");
        addOverride(`filter.${driver}.required`, "false");
        continue;
      }

      const diffMatch = /^diff\.(.+)\.(?:command|textconv)$/i.exec(rawKey);
      if (diffMatch?.[1]) {
        const driver = diffMatch[1];
        addOverride(`diff.${driver}.command`, "");
        addOverride(`diff.${driver}.textconv`, "");
        continue;
      }

      const remoteMatch =
        /^remote\.(.+)\.(?:uploadpack|receivepack|proxy)$/i.exec(rawKey);
      if (remoteMatch?.[1]) {
        const remote = remoteMatch[1];
        addOverride(`remote.${remote}.uploadpack`, "");
        addOverride(`remote.${remote}.receivepack`, "");
        addOverride(`remote.${remote}.proxy`, "");
        continue;
      }

      if (/^gpg\.(?:.+\.)?program$/i.test(rawKey)) {
        addOverride(rawKey, "/bin/false");
        continue;
      }

      if (/^credential\.(?:.+\.)?helper$/i.test(rawKey)) {
        addOverride(rawKey, "");
        continue;
      }

      const protocolAllowMatch = /^protocol\.(.+)\.allow$/i.exec(rawKey);
      if (protocolAllowMatch?.[1]) {
        addOverride(`protocol.${protocolAllowMatch[1]}.allow`, "never");
        continue;
      }

      const submoduleIgnoreMatch = /^submodule\.(.+)\.ignore$/i.exec(rawKey);
      if (submoduleIgnoreMatch?.[1]) {
        addOverride(`submodule.${submoduleIgnoreMatch[1]}.ignore`, "all");
      }
    }

    cached = { fingerprint, overrides, blameIgnoreRevsFiles };
    if (cacheable) {
      gitNeutralizerCache.set(realBase, cached);
    } else {
      gitNeutralizerCache.delete(realBase);
    }
  }

  if (subcommand === "blame") {
    validateBlameIgnoreRevsFiles(realBase, cached.blameIgnoreRevsFiles);
  }

  return cached.overrides;
}

function applyGitConfigOverrides(
  env: Record<string, string>,
  overrides: readonly GitConfigOverride[],
): void {
  env.GIT_CONFIG_COUNT = String(overrides.length);
  for (const [i, [key, value]] of overrides.entries()) {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  }
}

function runGrepInWorker(opts: {
  readonly files: readonly {
    readonly absPath: string;
    readonly relPath: string;
  }[];
  readonly pattern: string;
  readonly flags: string;
  readonly limit: number;
  readonly timeoutMs: number;
  readonly reportedTimeoutMs?: number;
  readonly signal: AbortSignal | undefined;
}): Promise<{ readonly matches: string[]; readonly truncated: boolean }> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (opts.signal?.aborted) {
      rejectPromise(new Error("grep_files aborted"));
      return;
    }

    let settled = false;
    const reportedTimeoutMs = opts.reportedTimeoutMs ?? opts.timeoutMs;
    const worker = new Worker(GREP_WORKER_SOURCE, {
      eval: true,
      workerData: {
        files: opts.files,
        pattern: opts.pattern,
        flags: opts.flags,
        limit: opts.limit,
        maxLineChars: MAX_GREP_LINE_CHARS,
        maxOutputBytes: MAX_TOOL_OUTPUT_BYTES,
      },
    });

    const cleanup = (): void => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    };

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      void worker.terminate();
      rejectPromise(err);
    };

    const onAbort = (): void => {
      fail(new Error("grep_files aborted"));
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      fail(
        new Error(
          `grep_files timed out after ${reportedTimeoutMs}ms (pattern backtracking or oversized search)`,
        ),
      );
    }, opts.timeoutMs);
    timer.unref?.();

    worker.on(
      "message",
      (result: { readonly matches: string[]; readonly truncated: boolean }) => {
        if (settled) return;
        settled = true;
        cleanup();
        void worker.terminate();
        resolvePromise(result);
      },
    );

    worker.on("error", (err) => {
      fail(err instanceof Error ? err : new Error(String(err)));
    });

    worker.on("exit", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(
        new Error(`grep_files worker exited unexpectedly (${code})`),
      );
    });
  });
}

function unquoteGitDiffPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  return trimmed;
}

function extractDiffHeaderPaths(headerBody: string): string[] {
  const paths: string[] = [];
  if (headerBody.startsWith("diff --git ")) {
    const rest = headerBody.slice("diff --git ".length).trim();
    if (
      rest.startsWith("a/") &&
      rest.length % 2 === 1 &&
      rest[(rest.length - 1) / 2] === " "
    ) {
      const mid = (rest.length - 1) / 2;
      const left = rest.slice(0, mid);
      const right = rest.slice(mid + 1);
      if (right.startsWith("b/") && left.slice(2) === right.slice(2)) {
        paths.push(unquoteGitDiffPath(left.slice(2)));
        return paths;
      }
    }
    let idx = rest.indexOf(" b/");
    while (idx !== -1) {
      const left = unquoteGitDiffPath(rest.slice(0, idx));
      const right = unquoteGitDiffPath(rest.slice(idx + 1));
      if (left.startsWith("a/")) paths.push(left.slice(2));
      else paths.push(left);
      if (right.startsWith("b/")) paths.push(right.slice(2));
      else paths.push(right);
      idx = rest.indexOf(" b/", idx + 3);
    }
    if (paths.length === 0) {
      for (const token of rest.split(/\s+/)) {
        const unquoted = unquoteGitDiffPath(token);
        paths.push(unquoted.replace(/^[ab]\//, ""));
      }
    }
    return paths;
  }
  if (headerBody.startsWith("diff --cc ")) {
    paths.push(unquoteGitDiffPath(headerBody.slice("diff --cc ".length)));
    return paths;
  }
  if (headerBody.startsWith("diff --combined ")) {
    paths.push(unquoteGitDiffPath(headerBody.slice("diff --combined ".length)));
    return paths;
  }
  return paths;
}

function extractDiffMetaPaths(metaBody: string): string[] {
  if (metaBody.startsWith("--- ")) {
    const raw = metaBody.slice(4).split("\t", 1)[0] ?? "";
    if (raw && raw !== "/dev/null") {
      return [unquoteGitDiffPath(raw).replace(/^a\//, "")];
    }
  } else if (metaBody.startsWith("+++ ")) {
    const raw = metaBody.slice(4).split("\t", 1)[0] ?? "";
    if (raw && raw !== "/dev/null") {
      return [unquoteGitDiffPath(raw).replace(/^b\//, "")];
    }
  } else if (
    metaBody.startsWith("rename from ") ||
    metaBody.startsWith("rename to ") ||
    metaBody.startsWith("copy from ") ||
    metaBody.startsWith("copy to ")
  ) {
    const idx = metaBody.indexOf(" ", metaBody.indexOf(" ") + 1);
    if (idx >= 0) {
      return [unquoteGitDiffPath(metaBody.slice(idx + 1))];
    }
  } else if (metaBody.startsWith("Binary files ")) {
    const match = /^Binary files (.+) and (.+) differ$/.exec(metaBody);
    if (match?.[1] && match[2]) {
      const out: string[] = [];
      if (match[1] !== "/dev/null") {
        out.push(unquoteGitDiffPath(match[1]).replace(/^a\//, ""));
      }
      if (match[2] !== "/dev/null") {
        out.push(unquoteGitDiffPath(match[2]).replace(/^b\//, ""));
      }
      return out;
    }
  }
  return [];
}

function isDiffMetadataLine(body: string): boolean {
  return (
    body.startsWith("old mode ") ||
    body.startsWith("new mode ") ||
    body.startsWith("deleted file mode ") ||
    body.startsWith("new file mode ") ||
    body.startsWith("copy from ") ||
    body.startsWith("copy to ") ||
    body.startsWith("rename from ") ||
    body.startsWith("rename to ") ||
    body.startsWith("similarity index ") ||
    body.startsWith("dissimilarity index ") ||
    body.startsWith("index ") ||
    body.startsWith("--- ") ||
    body.startsWith("+++ ") ||
    body.startsWith("Binary files ")
  );
}

const RAW_DIFF_TREE_LINE_RE =
  /^:\d{6} \d{6} [0-9a-f]+ [0-9a-f]+ [ACDMRTUXB]\d*\t(.+)$/i;
const DIFF_CHECK_DIAG_RE = /^(.+?):(\d+): /;
const COMMIT_HEADER_LINE_RE = /^commit [0-9a-f]{7,64}(?:\s|$)/;
const GRAPH_PREFIX_RE = /^([|/\\* ]*[|/\\*][|/\\* ]* )(.*)$/;
const ANSI_ESCAPE_RE = new RegExp(
  `${String.fromCharCode(0x1b)}\\[[0-9;?]*[ -/]*[@-~]`,
  "g",
);

function stripAnsiEscapes(line: string): string {
  return line.includes("\x1b") ? line.replace(ANSI_ESCAPE_RE, "") : line;
}

/**
 * Strip sensitive diff sections (`.env`, private keys, credentials, `.git`),
 * `--raw` tree entries, and `diff --check` diagnostics from `git log`,
 * `git show`, and `git diff` output so unrestricted history/patch inspection
 * cannot leak secrets.
 */
function redactSensitiveGitOutput(
  subcommand: AllowedGitSubcommand,
  flagArgs: readonly string[],
  stdout: string,
): string {
  if (
    !stdout ||
    (subcommand !== "log" && subcommand !== "show" && subcommand !== "diff")
  ) {
    return stdout;
  }
  const hasGraph = flagArgs.includes("--graph");
  const isCheckMode = subcommand === "diff" && flagArgs.includes("--check");
  const lines = stdout.split(/\r?\n/);
  const trailingNewline = stdout.endsWith("\n");
  if (trailingNewline && lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }

  const stripGraphPrefix = (
    line: string,
  ): { readonly prefix: string; readonly body: string } => {
    if (!hasGraph) return { prefix: "", body: line };
    const match = GRAPH_PREFIX_RE.exec(line);
    if (match?.[1] !== undefined && match[2] !== undefined) {
      return { prefix: match[1], body: match[2] };
    }
    return { prefix: "", body: line };
  };

  const out: string[] = [];
  let pendingHeader: string[] | undefined;
  let pendingPaths: string[] = [];
  let pendingPrefix = "";
  let redactingDiff = false;
  let skipCheckContentLine = false;

  const flushPendingHeader = (): void => {
    if (!pendingHeader) return;
    if (pendingPaths.some((p) => isSensitivePath(p))) {
      out.push(`${pendingPrefix}[redacted sensitive diff section]`);
      redactingDiff = true;
    } else {
      out.push(...pendingHeader);
      redactingDiff = false;
    }
    pendingHeader = undefined;
    pendingPaths = [];
    pendingPrefix = "";
  };

  for (const line of lines) {
    const { prefix, body } = stripGraphPrefix(stripAnsiEscapes(line));
    const isDiffStart =
      body.startsWith("diff --git ") ||
      body.startsWith("diff --cc ") ||
      body.startsWith("diff --combined ");

    if (isDiffStart) {
      skipCheckContentLine = false;
      flushPendingHeader();
      redactingDiff = false;
      pendingHeader = [line];
      pendingPaths = extractDiffHeaderPaths(body);
      pendingPrefix = prefix;
      continue;
    }

    if (pendingHeader) {
      if (isDiffMetadataLine(body)) {
        pendingHeader.push(line);
        pendingPaths.push(...extractDiffMetaPaths(body));
        continue;
      }
      flushPendingHeader();
    }

    if (redactingDiff) {
      if (subcommand !== "diff" && COMMIT_HEADER_LINE_RE.test(body)) {
        redactingDiff = false;
      } else {
        continue;
      }
    }

    if (isCheckMode) {
      if (skipCheckContentLine && /^[ ]*[+-]/.test(body)) {
        skipCheckContentLine = false;
        continue;
      }
      const checkMatch = DIFF_CHECK_DIAG_RE.exec(body);
      if (checkMatch?.[1]) {
        skipCheckContentLine = false;
        if (isSensitivePath(unquoteGitDiffPath(checkMatch[1]))) {
          out.push(`${prefix}[redacted sensitive diff check diagnostic]`);
          skipCheckContentLine = true;
          continue;
        }
      } else if (skipCheckContentLine) {
        skipCheckContentLine = false;
        continue;
      }
    }

    const rawMatch = RAW_DIFF_TREE_LINE_RE.exec(body);
    if (rawMatch?.[1]) {
      const rawPaths = rawMatch[1]
        .split("\t")
        .map((p) => unquoteGitDiffPath(p));
      if (rawPaths.some((p) => isSensitivePath(p))) {
        out.push(`${prefix}[redacted sensitive raw entry]`);
        continue;
      }
    }

    out.push(line);
  }

  flushPendingHeader();
  return out.join("\n") + (trailingNewline ? "\n" : "");
}

async function runGitInspect(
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
    throw new Error(`Disallowed git subcommand "${subcommand}"`);
  }

  const sepIdx = rawArgs.indexOf("--");
  const flagArgs = sepIdx === -1 ? rawArgs : rawArgs.slice(0, sepIdx);
  const trailingPaths = sepIdx === -1 ? [] : rawArgs.slice(sepIdx + 1);

  validateGitFlagArgs(realBase, subcommand, flagArgs);

  const combinedPaths = [...trailingPaths, ...rawPaths];
  const jailedRelPaths: string[] = [];
  for (const p of combinedPaths) {
    if (/^:(?:\(|[!/^])/.test(p)) {
      throw new Error(`Disallowed git pathspec magic "${p}"`);
    }
    const resolved = resolveJailedPath(realBase, p);
    const lexicalAbs = resolve(realBase, p);
    if (!containsPath(realBase, lexicalAbs)) {
      throw new Error(`Path "${p}" escapes workdir`);
    }
    const rel = relative(realBase, lexicalAbs).replace(/\\/g, "/");
    const realRel = toDisplayRelPath(realBase, resolved);
    if (
      isSensitivePath(p) ||
      isSensitivePath(rel) ||
      isSensitivePath(realRel)
    ) {
      throw new Error(`Refusing to inspect sensitive path "${p}"`);
    }
    jailedRelPaths.push(rel || ".");
  }

  if (!existsSync(join(realBase, ".git"))) {
    throw new Error("git_inspect requires workdir to be a repository root");
  }

  if (signal?.aborted) {
    throw new Error("git_inspect aborted");
  }

  const env: Record<string, string> = {
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_NO_LAZY_FETCH: "1",
    GIT_CEILING_DIRECTORIES: dirname(realBase),
  };
  for (const key of ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR"]) {
    const val = process.env[key];
    if (val !== undefined) env[key] = val;
  }

  const dynamicNeutralizers = collectRepoGitNeutralizers(
    realBase,
    subcommand,
    env,
  );

  applyGitConfigOverrides(env, [
    ...STATIC_GIT_CONFIG_OVERRIDES,
    ...dynamicNeutralizers,
  ]);

  const deadlineMs = Date.now() + GIT_TIMEOUT_MS;
  const runGitProbeAsync = (
    probeArgs: readonly string[],
  ): Promise<{ readonly status: number | null; readonly stdout: string }> =>
    new Promise((resolveProbe, rejectProbe) => {
      if (signal?.aborted) {
        rejectProbe(new Error("git_inspect aborted"));
        return;
      }
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) {
        rejectProbe(
          new Error(`git ${subcommand} timed out after ${GIT_TIMEOUT_MS}ms`),
        );
        return;
      }
      const probe = spawn("git", ["-C", realBase, ...probeArgs], {
        cwd: realBase,
        env,
        stdio: ["ignore", "pipe", "ignore"],
      });
      let out = "";
      let settled = false;
      const killProbe = (): void => {
        try {
          probe.kill("SIGKILL");
        } catch {
          // Already exited.
        }
      };
      const cleanup = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = (): void => {
        killProbe();
        if (settled) return;
        settled = true;
        cleanup();
        rejectProbe(new Error("git_inspect aborted"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => {
        killProbe();
        if (settled) return;
        settled = true;
        cleanup();
        rejectProbe(
          new Error(`git ${subcommand} timed out after ${GIT_TIMEOUT_MS}ms`),
        );
      }, remainingMs);
      timer.unref?.();
      probe.stdout.on("data", (chunk: Buffer) => {
        if (out.length < 4096) out += chunk.toString("utf8");
      });
      probe.on("error", (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectProbe(err);
      });
      probe.on("close", (code) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolveProbe({ status: code, stdout: out });
      });
    });

  // Refuse mixed `rev:path..blob` ranges, bare blob OIDs, annotated tags
  // peeling to blobs, and range endpoints resolving to blobs on `git show` and
  // `git diff` (which lack a validated `rev:path` checked against
  // `isSensitivePath`). All probes share the inspection deadline and abort
  // signal and fail closed whenever a resolved object's peeled type cannot be
  // verified as non-blob.
  if (subcommand === "show" || subcommand === "diff") {
    for (const posArg of collectGitPositionalArgs(subcommand, flagArgs)) {
      if (posArg.includes(":") && /\.\./.test(posArg)) {
        throw new Error(
          `Disallowed revision/range expression "${posArg}"; pass separate rev:path arguments instead`,
        );
      }
      const { hasRevPath } = extractGitRevPath(posArg);
      if (hasRevPath) continue;
      const rangeOperands = posArg
        .split(/\.\.\.?/)
        .map((part) => part.replace(/^\^/, ""))
        .filter(Boolean);
      const operands = rangeOperands.length > 0 ? rangeOperands : [posArg];
      for (const operand of operands) {
        const peeled = await runGitProbeAsync([
          "rev-parse",
          "--verify",
          "--quiet",
          `${operand}^{}`,
        ]);
        if (peeled.status !== 0) {
          // Could be a working-tree path (already validated by validateGitPositionalArg)
          // or an invalid revision (git will reject it directly).
          continue;
        }
        const peeledOid = peeled.stdout.trim();
        if (!peeledOid) {
          throw new Error(
            `Refusing to inspect unverified git object "${posArg}"; specify a commit or rev:path instead`,
          );
        }
        const typeCheck = await runGitProbeAsync([
          "cat-file",
          "-t",
          "--",
          peeledOid,
        ]);
        const objType = typeCheck.status === 0 ? typeCheck.stdout.trim() : "";
        if (typeCheck.status !== 0 || objType === "blob" || !objType) {
          throw new Error(
            `Refusing to inspect bare git blob object "${posArg}"; specify a commit or rev:path instead`,
          );
        }
      }
    }
  }

  const safetyFlags: string[] = [];
  if (subcommand === "diff" || subcommand === "log" || subcommand === "show") {
    safetyFlags.push(
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--ignore-submodules=all",
    );
  } else if (subcommand === "status") {
    safetyFlags.push("--ignore-submodules=all");
  } else if (subcommand === "blame") {
    safetyFlags.push("--no-textconv");
  }

  const gitArgs = [
    "-C",
    realBase,
    "--work-tree",
    realBase,
    "--no-pager",
    "--literal-pathspecs",
    subcommand,
    ...safetyFlags,
    ...flagArgs,
    ...(jailedRelPaths.length > 0 ? ["--", ...jailedRelPaths] : []),
  ];

  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(new Error("git_inspect aborted"));
      return;
    }
    if (deadlineMs - Date.now() <= 0) {
      rejectPromise(
        new Error(`git ${subcommand} timed out after ${GIT_TIMEOUT_MS}ms`),
      );
      return;
    }

    const child = spawn("git", gitArgs, {
      cwd: realBase,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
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
      if (!truncated) {
        stdout += stdoutDecoder.end();
        stderr += stderrDecoder.end();
      }
      stdout = redactSensitiveGitOutput(subcommand, flagArgs, stdout);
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

    const remainingInspectMs = Math.max(1, deadlineMs - Date.now());
    const timer = setTimeout(() => {
      killChild();
      fail(new Error(`git ${subcommand} timed out after ${GIT_TIMEOUT_MS}ms`));
    }, remainingInspectMs);
    timer.unref?.();

    const append = (chunk: Buffer, target: "stdout" | "stderr"): void => {
      if (truncated) return;
      const remaining = MAX_TOOL_OUTPUT_BYTES - totalBytes;
      const decoder = target === "stdout" ? stdoutDecoder : stderrDecoder;
      if (chunk.byteLength <= remaining) {
        totalBytes += chunk.byteLength;
        const strChunk = decoder.write(chunk);
        if (target === "stdout") stdout += strChunk;
        else stderr += strChunk;
      } else {
        const slice = decoder.write(chunk.subarray(0, Math.max(0, remaining)));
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

const readFilesSchema = obj({
  files: arr(
    obj({
      path: str({
        description: "File path relative to the repository workdir.",
      }),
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
            "1-based inclusive end line number (max 400 lines per file).",
        }),
      ),
    }),
    {
      description: `Files (or line ranges) to read in one call (1-${MAX_READ_FILES_BATCH} entries).`,
    },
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

export type PiToolMetrics = {
  readFileCalls: number;
  readFilesCalls: number;
  readFilesSlices: number;
  readDedupHits: number;
  repoPrefixFallbacks: number;
  gitignoreScanRuns?: number;
  gitignoreScanCacheHits?: number;
  symlinkScanRuns?: number;
  symlinkScanCacheHits?: number;
};

export type CreatePiToolsOptions = {
  readonly workdir: string;
  readonly agentic: boolean;
  readonly readOnly: boolean;
  /**
   * When true alongside `readOnly: true`, completed `.gitignore` and symlink
   * subtree scans are retained across tool calls (safe for immutable commit
   * snapshots such as CI PR checkouts). Defaults to false so mutable local
   * worktrees observe external edits on the next call while still deduplicating
   * parallel in-flight scans within a turn.
   */
  readonly immutableSnapshot?: boolean;
  readonly secrets?: readonly string[];
  /** Explicit absolute read-only file paths outside `workdir` (e.g. `pr.diff`). */
  readonly allowedReadPaths?: readonly string[];
  /** Override per-call grep worker timeout in ms (defaults to 5000ms). */
  readonly grepTimeoutMs?: number;
  /** Override maximum eligible files scanned per grep_files call (defaults to 5000). */
  readonly maxGrepCandidateFiles?: number;
  /** Override maximum symlink targets collected per cached scan (defaults to 5000). */
  readonly maxCachedSymlinkFiles?: number;
  /** Override maximum cached scan roots per tool instance (defaults to 64). */
  readonly maxScanCacheEntries?: number;
  /** Override ripgrep binary path; pass `null` to force the async JS fallback. */
  readonly rgBinary?: string | null;
  /**
   * Monotonic epoch from the harness. When it changes (for example after
   * context compaction drops earlier reads), the read dedup cache is cleared
   * so files can be fetched fresh.
   */
  readonly readCacheEpoch?: () => number;
  /**
   * Optional getter returning toolCallIds whose toolResult messages have been
   * folded by compaction. Cached read ranges backed by those ids are dropped
   * without invalidating unrelated cached ranges.
   */
  readonly foldedToolCallIds?: () => ReadonlySet<string>;
  /**
   * Optional queue drainer returning newly folded toolCallIds since the last
   * check. Draining per fold event preserves newer reads if a provider reuses
   * an earlier toolCallId on a later turn.
   */
  readonly drainFoldedToolCallIds?: () => readonly string[];
  /** Optional mutable counters incremented during tool execution for session telemetry. */
  readonly metrics?: PiToolMetrics;
  /**
   * Optional run-scoped scan cache shared across tool instances. Honored only
   * when `readOnly` and `immutableSnapshot` are both true; ignored otherwise.
   */
  readonly scanCache?: PiScanCache;
};

type ReadRange = {
  readonly start: number;
  readonly end: number;
  readonly clipped: boolean;
  /** UTF-8 byte count returned when `clipped` is true (line exceeded `maxBytes`). */
  readonly clippedBytes?: number;
  /** Tool call id that delivered this range into the conversation context. */
  readonly toolCallId?: string;
};

type FileReadCacheEntry = {
  readonly fileHash: string;
  readonly displayPath: string;
  readonly totalLines: number;
  /**
   * Individual read ranges retaining their originating `toolCallId` so context
   * compaction can evict only ranges whose tool results were actually folded.
   */
  readonly ranges: ReadRange[];
};

const MAX_CACHED_RANGES_PER_FILE = 64;

function inspectGitMarker(dotGitPath: string): "valid" | "stop" | "none" {
  let lst: Stats;
  try {
    lst = lstatSync(dotGitPath);
  } catch {
    return "none";
  }
  let st: Stats;
  try {
    st = lst.isSymbolicLink() ? statSync(dotGitPath) : lst;
  } catch {
    // Broken .git symlink: stop climbing rather than matching an outer repo.
    return "stop";
  }
  if (st.isDirectory()) {
    return existsSync(join(dotGitPath, "HEAD")) ? "valid" : "none";
  }
  if (st.isFile()) {
    try {
      const text = readFileSync(dotGitPath, "utf8");
      return /^gitdir:\s*\S+/m.test(text) ? "valid" : "none";
    } catch {
      return "none";
    }
  }
  return "none";
}

function computeWorkdirRepoPrefix(realBase: string): string | undefined {
  if (inspectGitMarker(join(realBase, ".git")) !== "none") {
    return undefined;
  }
  let realHome: string | undefined;
  try {
    const home = homedir();
    if (home) {
      realHome = existsSync(home) ? realpathSync(home) : resolve(home);
    }
  } catch {
    realHome = undefined;
  }
  let dir = dirname(realBase);
  for (let depth = 0; depth < 64; depth++) {
    // Never treat a home-directory dotfiles repo ($HOME/.git) as an enclosing project repo.
    if (realHome && dir === realHome) {
      return undefined;
    }
    const marker = inspectGitMarker(join(dir, ".git"));
    if (marker === "stop") {
      return undefined;
    }
    if (marker === "valid") {
      try {
        const realRoot = realpathSync(dir);
        if (!containsPath(realRoot, realBase)) return undefined;
        const rel = relative(realRoot, realBase).replace(/\\/g, "/");
        if (rel && rel !== ".") {
          return rel;
        }
      } catch {
        return undefined;
      }
      return undefined;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

function resolveWithRepoPrefixFallback(
  realBase: string,
  targetPath: string,
  workdirRepoPrefix: string | undefined,
  allowedReadSet?: ReadonlySet<string>,
): {
  readonly resolved: string;
  readonly external: boolean;
  readonly repoPrefixStripped: boolean;
} {
  const initial =
    allowedReadSet !== undefined
      ? resolveReadablePath(realBase, targetPath, allowedReadSet)
      : { resolved: resolveJailedPath(realBase, targetPath), external: false };
  if (
    initial.external ||
    !workdirRepoPrefix ||
    isAbsolute(targetPath) ||
    existsSync(initial.resolved)
  ) {
    return { ...initial, repoPrefixStripped: false };
  }
  const rel = relative(realBase, initial.resolved).replace(/\\/g, "/");
  let stripped: string | undefined;
  if (rel === workdirRepoPrefix) {
    stripped = ".";
  } else if (rel.startsWith(`${workdirRepoPrefix}/`)) {
    stripped = rel.slice(workdirRepoPrefix.length + 1);
  }
  if (!stripped) {
    return { ...initial, repoPrefixStripped: false };
  }
  const candidate = resolveJailedPath(realBase, stripped);
  if (existsSync(candidate)) {
    return { resolved: candidate, external: false, repoPrefixStripped: true };
  }
  return { ...initial, repoPrefixStripped: false };
}

function findCoveringReadRange(
  ranges: readonly ReadRange[],
  start: number,
  end: number,
  clipped: boolean,
  clippedBytes?: number,
): ReadRange | undefined {
  for (const r of ranges) {
    if (r.clipped) {
      if (
        clipped &&
        r.start === start &&
        r.end === end &&
        r.clippedBytes !== undefined &&
        clippedBytes !== undefined &&
        r.clippedBytes >= clippedBytes
      ) {
        return r;
      }
      continue;
    }
    if (r.start <= start && end <= r.end) {
      return r;
    }
  }
  return undefined;
}

function mergeActiveReadRanges(ranges: readonly ReadRange[]): ReadRange[] {
  const unclipped: ReadRange[] = [];
  const clipped: ReadRange[] = [];
  for (const r of ranges) {
    if (r.clipped) {
      const existingIdx = clipped.findIndex(
        (c) => c.start === r.start && c.end === r.end,
      );
      if (existingIdx === -1) {
        clipped.push(r);
      } else {
        const existing = clipped[existingIdx];
        if (existing && (r.clippedBytes ?? 0) > (existing.clippedBytes ?? 0)) {
          clipped[existingIdx] = r;
        }
      }
    } else {
      unclipped.push(r);
    }
  }
  unclipped.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: ReadRange[] = [];
  for (const r of unclipped) {
    const prev = merged[merged.length - 1];
    if (prev && r.start <= prev.end + 1) {
      merged[merged.length - 1] = {
        start: prev.start,
        end: Math.max(prev.end, r.end),
        clipped: false,
      };
    } else {
      merged.push(r);
    }
  }
  return [...merged, ...clipped];
}

function recordProvenanceReadRange(
  ranges: readonly ReadRange[],
  next: ReadRange,
): ReadRange[] {
  const nextList = ranges.filter((r) => {
    if (r.toolCallId !== next.toolCallId) return true;
    if (r.clipped !== next.clipped) return true;
    if (r.clipped) {
      return (
        r.start !== next.start ||
        r.end !== next.end ||
        (r.clippedBytes ?? 0) > (next.clippedBytes ?? 0)
      );
    }
    return !(next.start <= r.start && r.end <= next.end);
  });
  nextList.push(next);
  while (nextList.length > MAX_CACHED_RANGES_PER_FILE) {
    let evictIdx = -1;
    let smallestSpan = Number.POSITIVE_INFINITY;
    for (let i = 0; i < nextList.length; i++) {
      const r = nextList[i];
      if (!r || r === next) continue;
      const span = r.end - r.start;
      if (span < smallestSpan) {
        smallestSpan = span;
        evictIdx = i;
      }
    }
    if (evictIdx === -1) break;
    nextList.splice(evictIdx, 1);
  }
  return nextList;
}

const MIN_BATCH_TRUNCATION_NOTE_BYTES = 128;

function formatBatchTruncationNote(
  remainingPaths: readonly string[],
  budgetBytes: number,
): string {
  if (budgetBytes <= 0) return "";
  const count = remainingPaths.length;
  const suffix = "; request them in a follow-up call]";
  const shortNote = `... [batch truncated at ${MAX_READ_FILES_BATCH_BYTES} byte cap; ${count} file(s) not read${suffix}`;
  if (Buffer.byteLength(shortNote, "utf8") > budgetBytes) {
    return truncateUtf8Bytes(shortNote, budgetBytes);
  }
  const fullNote = `... [batch truncated at ${MAX_READ_FILES_BATCH_BYTES} byte cap; ${count} file(s) not read: ${remainingPaths.join(", ")}${suffix}`;
  if (Buffer.byteLength(fullNote, "utf8") <= budgetBytes) {
    return fullNote;
  }
  const prefix = `... [batch truncated at ${MAX_READ_FILES_BATCH_BYTES} byte cap; ${count} file(s) not read: `;
  const listed: string[] = [];
  for (const path of remainingPaths) {
    const candidate = `${prefix}${[...listed, path].join(", ")}, ...${suffix}`;
    if (Buffer.byteLength(candidate, "utf8") > budgetBytes) break;
    listed.push(path);
  }
  if (listed.length > 0) {
    return `${prefix}${listed.join(", ")}, ...${suffix}`;
  }
  return shortNote;
}

type ReadSliceResult = {
  readonly text: string;
  readonly isError: boolean;
  readonly dedupHit?: boolean;
  readonly repoPrefixStripped?: boolean;
  readonly commitCache?: () => void;
};

/**
 * Build the path-jailed Pi tool set for a run:
 * - non-agentic (`agentic: false`): no tools
 * - read-only agentic (`readOnly: true`): read_file, read_files, grep_files, find_files, git_inspect
 * - writable agentic (`readOnly: false`): read-only tools plus write_file and edit_file
 */
function resolveGitDirs(
  realGitRoot: string,
): { readonly gitDir: string; readonly commonDir: string } | undefined {
  const dotGit = join(realGitRoot, ".git");
  try {
    const st = statSync(dotGit);
    if (st.isDirectory()) {
      return { gitDir: dotGit, commonDir: dotGit };
    }
    if (st.isFile()) {
      const text = readFileSync(dotGit, "utf8");
      const match = /^gitdir:\s*(.+)$/m.exec(text);
      if (!match?.[1]) return undefined;
      const gitDir = resolve(realGitRoot, match[1].trim());
      const commonDirFile = join(gitDir, "commondir");
      if (existsSync(commonDirFile)) {
        const commonRel = readFileSync(commonDirFile, "utf8").trim();
        if (commonRel) {
          return { gitDir, commonDir: resolve(gitDir, commonRel) };
        }
      }
      return { gitDir, commonDir: gitDir };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function hasPromisorPackFile(packDir: string): boolean {
  try {
    return readdirSync(packDir).some((entry) => entry.endsWith(".promisor"));
  } catch {
    return false;
  }
}

function hasPromisorRemoteConfig(realRoot: string): boolean {
  const env: Record<string, string> = {
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_NO_LAZY_FETCH: "1",
    GIT_CEILING_DIRECTORIES: dirname(realRoot),
  };
  for (const key of ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR"]) {
    const val = process.env[key];
    if (val !== undefined) env[key] = val;
  }
  const res = spawnSync(
    "git",
    [
      "-C",
      realRoot,
      "--no-pager",
      "config",
      "--no-includes",
      "--local",
      "--get-regexp",
      "^(remote\\..+\\.(promisor|partialclonefilter)|extensions\\.partialclone)$",
    ],
    {
      cwd: realRoot,
      env,
      encoding: "utf8",
      timeout: 2_000,
      maxBuffer: 64 * 1024,
    },
  );
  if (res.error || res.status !== 0 || !res.stdout) {
    return false;
  }
  for (const rawLine of res.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const spaceIdx = line.search(/\s/);
    const key = (
      spaceIdx === -1 ? line : line.slice(0, spaceIdx)
    ).toLowerCase();
    const val = (spaceIdx === -1 ? "" : line.slice(spaceIdx + 1))
      .trim()
      .toLowerCase();
    if (key.endsWith(".promisor")) {
      if (
        val === "" ||
        val === "true" ||
        val === "yes" ||
        val === "on" ||
        val === "1"
      ) {
        return true;
      }
      continue;
    }
    if (
      (key.endsWith(".partialclonefilter") ||
        key === "extensions.partialclone") &&
      val.length > 0
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Detect whether `workdir` (or its enclosing git checkout) is a shallow or
 * blobless/partial clone where parent commits or historical objects are
 * unavailable locally. Results are fingerprinted and cached per repository root.
 */
export function isShallowOrBloblessRepo(workdir: string): boolean {
  const base = resolve(workdir);
  const realBase = existsSync(base) ? realpathSync(base) : base;
  const repoPrefix = computeWorkdirRepoPrefix(realBase);
  const realRoot =
    resolveGitWorktreeInfo(realBase, repoPrefix)?.realGitRoot ?? realBase;
  const gitDirs = resolveGitDirs(realRoot);
  if (!gitDirs) return false;

  const { gitDir, commonDir } = gitDirs;
  const dotGit = join(realRoot, ".git");
  const gitShallowPath = join(gitDir, "shallow");
  const commonShallowPath = join(commonDir, "shallow");
  const promisorInfoPath = join(commonDir, "objects", "info", "promisor");
  const packDirPath = join(commonDir, "objects", "pack");
  const commonConfigPath = join(commonDir, "config");
  const gitConfigPath = join(gitDir, "config");

  const fingerprintParts = [
    statFingerprint(dotGit),
    statFingerprint(gitShallowPath),
    statFingerprint(commonShallowPath),
    statFingerprint(promisorInfoPath),
    statFingerprint(packDirPath),
    statFingerprint(commonConfigPath),
  ];
  if (gitDir !== commonDir) {
    fingerprintParts.push(statFingerprint(gitConfigPath));
  }
  const fingerprint = fingerprintParts.join("|");

  const cached = shallowRepoCache.get(realRoot);
  if (cached && cached.fingerprint === fingerprint) {
    return cached.isShallowOrBlobless;
  }

  const isShallowOrBlobless =
    existsSync(gitShallowPath) ||
    existsSync(commonShallowPath) ||
    existsSync(promisorInfoPath) ||
    hasPromisorPackFile(packDirPath) ||
    hasPromisorRemoteConfig(realRoot);

  if (shallowRepoCache.size >= MAX_SHALLOW_REPO_CACHE_ENTRIES) {
    const oldest = shallowRepoCache.keys().next().value;
    if (oldest !== undefined) shallowRepoCache.delete(oldest);
  }
  shallowRepoCache.set(realRoot, { fingerprint, isShallowOrBlobless });
  return isShallowOrBlobless;
}

function resolveGitExcludeFile(realGitRoot: string): string | undefined {
  const gitDirs = resolveGitDirs(realGitRoot);
  if (!gitDirs) return undefined;
  const commonCandidate = join(gitDirs.commonDir, "info", "exclude");
  if (existsSync(commonCandidate)) return commonCandidate;
  if (gitDirs.gitDir !== gitDirs.commonDir) {
    const directCandidate = join(gitDirs.gitDir, "info", "exclude");
    if (existsSync(directCandidate)) return directCandidate;
  }
  return undefined;
}

function resolveGitWorktreeInfo(
  realBase: string,
  workdirRepoPrefix: string | undefined,
): GitWorktreeInfo | undefined {
  if (inspectGitMarker(join(realBase, ".git")) === "valid") {
    return {
      realGitRoot: realBase,
      excludeFile: resolveGitExcludeFile(realBase),
    };
  }
  if (!workdirRepoPrefix) {
    return undefined;
  }
  const depth = workdirRepoPrefix.split("/").filter(Boolean).length;
  let dir = realBase;
  for (let i = 0; i < depth; i++) {
    dir = dirname(dir);
  }
  if (inspectGitMarker(join(dir, ".git")) !== "valid") {
    return undefined;
  }
  try {
    const realGitRoot = realpathSync(dir);
    if (!containsPath(realGitRoot, realBase)) return undefined;
    return {
      realGitRoot,
      excludeFile: resolveGitExcludeFile(realGitRoot),
    };
  } catch {
    return undefined;
  }
}

export function createPiTools(opts: CreatePiToolsOptions): PiToolList {
  if (!opts.agentic) return [];

  const base = resolve(opts.workdir);
  const realBase = existsSync(base) ? realpathSync(base) : base;
  const workdirRepoPrefix = computeWorkdirRepoPrefix(realBase);
  const gitWorktreeInfo = resolveGitWorktreeInfo(realBase, workdirRepoPrefix);
  const shallowOrBloblessRepo = isShallowOrBloblessRepo(
    gitWorktreeInfo?.realGitRoot ?? realBase,
  );
  const secrets = opts.secrets ?? [];
  const allowedReadSet = canonicalizeAllowedReadFiles(opts.allowedReadPaths);
  const metrics = opts.metrics;

  // Session-local read dedup cache shared by read_file and read_files,
  // keyed by canonical file path with per-toolCallId range provenance and full-file SHA-256.
  const readCache = new Map<string, FileReadCacheEntry>();
  let lastReadCacheEpoch = opts.readCacheEpoch?.();
  const pruneFoldedIds = (foldedIds: ReadonlySet<string>): void => {
    if (foldedIds.size === 0) return;
    for (const [key, entry] of readCache.entries()) {
      const retained = entry.ranges.filter(
        (r) => r.toolCallId === undefined || !foldedIds.has(r.toolCallId),
      );
      if (retained.length === 0) {
        readCache.delete(key);
      } else if (retained.length !== entry.ranges.length) {
        readCache.set(key, { ...entry, ranges: retained });
      }
    }
  };
  const syncReadCacheEpoch = (): void => {
    if (opts.readCacheEpoch) {
      const epoch = opts.readCacheEpoch();
      if (epoch !== lastReadCacheEpoch) {
        readCache.clear();
        lastReadCacheEpoch = epoch;
      }
    }
    if (opts.drainFoldedToolCallIds) {
      const drained = opts.drainFoldedToolCallIds();
      if (drained.length > 0) {
        pruneFoldedIds(new Set(drained));
      }
    }
    if (opts.foldedToolCallIds) {
      const folded = opts.foldedToolCallIds();
      if (folded.size > 0) {
        pruneFoldedIds(folded);
      }
    }
  };
  const invalidateReadCache = (resolved: string): void => {
    readCache.delete(resolved);
  };

  // Per-instance write epoch and bounded memo caches for full-subtree
  // .gitignore and in-jail symlink scans. Completed scans are retained across
  // calls only when both `readOnly` and `immutableSnapshot` are true; mutable
  // or local worktrees still share in-flight scans for parallel reads and
  // abort + clear on any disk write attempt.
  const retainCrossCallScanCache =
    opts.readOnly && opts.immutableSnapshot === true;
  // During read-only agentic PR reviews over an immutable git checkout, require
  // files to be tracked in the git index so a PR-modified `.gitignore` (removing
  // or negating ignore rules) can never expose untracked local files on disk.
  const requireTrackedInGit = Boolean(
    opts.readOnly && opts.immutableSnapshot === true && gitWorktreeInfo,
  );
  const snapshotTrackedLookup =
    requireTrackedInGit && gitWorktreeInfo
      ? createGitTrackedLookup(gitWorktreeInfo.realGitRoot)
      : undefined;
  const isUntrackedInSnapshot = (
    resolvedPath: string,
    isDir: boolean,
  ): boolean => {
    if (!snapshotTrackedLookup || !gitWorktreeInfo) return false;
    if (!containsPath(gitWorktreeInfo.realGitRoot, resolvedPath)) return false;
    const relFromGitRoot = toDisplayRelPath(
      gitWorktreeInfo.realGitRoot,
      resolvedPath,
    );
    if (!relFromGitRoot || relFromGitRoot === ".") return false;
    return !snapshotTrackedLookup.isTracked(relFromGitRoot, isDir);
  };
  // A caller-supplied shared cache is used only for immutable read-only
  // snapshots; mutable sessions always get private, write-invalidated stores.
  const sharedStores =
    retainCrossCallScanCache && opts.scanCache
      ? piScanStores.get(opts.scanCache)
      : undefined;
  const scanStores = sharedStores ?? newScanStores();

  const maxScanCacheEntries = Math.max(
    1,
    opts.maxScanCacheEntries ?? MAX_SCAN_CACHE_ENTRIES,
  );
  const maxCachedSymlinks = Math.max(
    1,
    opts.maxCachedSymlinkFiles ?? MAX_CACHED_SYMLINK_FILES,
  );
  let writeEpoch = 0;
  const gitignoreCache = scanStores.gitignore;
  const gitignoreInFlight = scanStores.gitignoreInFlight;
  const symlinkCache = scanStores.symlinks;
  const symlinkInFlight = scanStores.symlinkInFlight;
  const coldSymlinkControllers = new Set<AbortController>();

  // Keyed by canonical workdir too: scan results (jail checks, relative
  // paths, ancestor ignore files) depend on `realBase` when stores are shared.
  const scanCacheKey = (realSearchRoot: string): string =>
    `${realBase}\0${realSearchRoot}\0${writeEpoch}`;
  // Symlink results depend on the per-instance cap (capped scans are never
  // retained, but a complete scan under a larger cap can exceed a smaller
  // one), so sessions with different caps never share symlink entries.
  const symlinkScanCacheKey = (realSearchRoot: string): string =>
    `${scanCacheKey(realSearchRoot)}\0${maxCachedSymlinks}`;

  const onDiskMutation = (resolved: string): void => {
    invalidateReadCache(resolved);
    writeEpoch += 1;
    gitignoreCache.clear();
    for (const entry of gitignoreInFlight.values()) {
      entry.controller.abort();
    }
    gitignoreInFlight.clear();
    symlinkCache.clear();
    for (const entry of symlinkInFlight.values()) {
      entry.controller.abort();
    }
    symlinkInFlight.clear();
    for (const controller of coldSymlinkControllers) {
      controller.abort();
    }
    coldSymlinkControllers.clear();
  };

  const formatScanError = (
    toolName: "grep_files" | "find_files",
    err: unknown,
  ): Error => {
    if (err instanceof Error) {
      if (toolName === "grep_files" && err.message.startsWith("find_files ")) {
        return new Error(err.message.replace(/^find_files /, "grep_files "));
      }
      return err;
    }
    return new Error(String(err));
  };

  const getPosixGitignoreInSubtree = async (
    rgBinary: string,
    realSearchRoot: string,
    signal: AbortSignal | undefined,
    timeoutMs: number,
    toolName: "grep_files" | "find_files",
  ): Promise<boolean> => {
    if (signal?.aborted) {
      throw new Error(`${toolName} aborted`);
    }
    const cacheKey = scanCacheKey(realSearchRoot);
    if (retainCrossCallScanCache) {
      const cached = gitignoreCache.get(cacheKey);
      if (cached !== undefined) {
        if (metrics) {
          metrics.gitignoreScanCacheHits =
            (metrics.gitignoreScanCacheHits ?? 0) + 1;
        }
        return cached;
      }
    }

    const epochAtStart = writeEpoch;
    let entry = gitignoreInFlight.get(cacheKey);
    if (entry) {
      if (metrics) {
        metrics.gitignoreScanCacheHits =
          (metrics.gitignoreScanCacheHits ?? 0) + 1;
      }
    } else {
      if (metrics) {
        metrics.gitignoreScanRuns = (metrics.gitignoreScanRuns ?? 0) + 1;
      }
      const controller = new AbortController();
      const created: InFlightScan<PosixGitignoreScanResult> = {
        controller,
        waiters: 0,
        maxDeadlineMs: undefined,
        promise: (async () => {
          const collected = await collectInJailAncestorIgnoreFiles(
            realBase,
            realSearchRoot,
          );
          try {
            const result = await hasPosixGitignoreInSubtree({
              rgBinary,
              realBase,
              searchRoot: realSearchRoot,
              ancestorIgnoreArgs: collected.args,
              timeoutMs,
              signal: controller.signal,
            });
            if (
              retainCrossCallScanCache &&
              result.cacheable &&
              !controller.signal.aborted &&
              writeEpoch === epochAtStart
            ) {
              setBoundedCacheEntry(
                gitignoreCache,
                cacheKey,
                result.hasPosix,
                maxScanCacheEntries,
              );
            }
            return result;
          } finally {
            await collected.cleanup();
          }
        })().finally(() => {
          if (gitignoreInFlight.get(cacheKey) === created) {
            gitignoreInFlight.delete(cacheKey);
          }
        }),
      };
      // Prevent unhandled rejection if all waiters leave early on abort/timeout.
      void created.promise.catch(() => {});
      gitignoreInFlight.set(cacheKey, created);
      entry = created;
    }

    entry.waiters += 1;
    let released = false;
    const release = (abortIfIdle: boolean): void => {
      if (released) return;
      released = true;
      entry.waiters = Math.max(0, entry.waiters - 1);
      if (abortIfIdle && entry.waiters === 0) {
        if (gitignoreInFlight.get(cacheKey) === entry) {
          gitignoreInFlight.delete(cacheKey);
        }
        entry.controller.abort();
      }
    };

    const result = await new Promise<PosixGitignoreScanResult>(
      (resolvePromise, rejectPromise) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const cleanupWaiter = (): void => {
          if (timer !== undefined) clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
        };
        const onAbort = (): void => {
          if (settled) return;
          settled = true;
          cleanupWaiter();
          release(true);
          rejectPromise(new Error(`${toolName} aborted`));
        };
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener("abort", onAbort, { once: true });
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanupWaiter();
          release(true);
          rejectPromise(
            new Error(`${toolName} timed out after ${timeoutMs}ms`),
          );
        }, timeoutMs);
        timer.unref?.();

        entry.promise.then(
          (val) => {
            if (settled) return;
            settled = true;
            cleanupWaiter();
            release(false);
            resolvePromise(val);
          },
          (err) => {
            if (settled) return;
            settled = true;
            cleanupWaiter();
            release(false);
            rejectPromise(formatScanError(toolName, err));
          },
        );
      },
    );
    return result.hasPosix;
  };

  const getInJailSymlinkFiles = async (
    realSearchRoot: string,
    signal: AbortSignal | undefined,
    deadlineMs?: number,
  ): Promise<{
    readonly entries: readonly InJailSymlinkEntry[];
    readonly timedOut: boolean;
    readonly truncated: boolean;
  }> => {
    if (signal?.aborted) {
      return { entries: [], timedOut: false, truncated: false };
    }
    if (deadlineMs !== undefined && Date.now() >= deadlineMs) {
      return { entries: [], timedOut: true, truncated: false };
    }
    const cacheKey = symlinkScanCacheKey(realSearchRoot);
    if (retainCrossCallScanCache) {
      const cached = symlinkCache.get(cacheKey);
      if (cached !== undefined) {
        if (metrics) {
          metrics.symlinkScanCacheHits =
            (metrics.symlinkScanCacheHits ?? 0) + 1;
        }
        return { entries: cached, timedOut: false, truncated: false };
      }
    }

    const epochAtStart = writeEpoch;
    let entry = symlinkInFlight.get(cacheKey);
    if (entry) {
      if (metrics) {
        metrics.symlinkScanCacheHits = (metrics.symlinkScanCacheHits ?? 0) + 1;
      }
      if (
        deadlineMs === undefined ||
        (entry.maxDeadlineMs !== undefined && deadlineMs > entry.maxDeadlineMs)
      ) {
        entry.maxDeadlineMs = deadlineMs;
      }
    } else {
      if (metrics) {
        metrics.symlinkScanRuns = (metrics.symlinkScanRuns ?? 0) + 1;
      }
      const controller = new AbortController();
      const deadlineState: { maxDeadlineMs: number | undefined } = {
        maxDeadlineMs: deadlineMs,
      };
      const created: InFlightScan<SymlinkScanResult> = {
        controller,
        waiters: 0,
        get maxDeadlineMs() {
          return deadlineState.maxDeadlineMs;
        },
        set maxDeadlineMs(v: number | undefined) {
          deadlineState.maxDeadlineMs = v;
        },
        promise: (async () => {
          const collected: InJailSymlinkEntry[] = [];
          let capExceeded = false;
          const walkTimedOut = await collectInJailSymlinkFilesAsync(
            realBase,
            realSearchRoot,
            controller.signal,
            (relPath, absPath) => {
              if (controller.signal.aborted) return false;
              if (collected.length >= maxCachedSymlinks) {
                capExceeded = true;
                return false;
              }
              collected.push({ relPath, absPath });
              return true;
            },
            () => deadlineState.maxDeadlineMs,
            gitWorktreeInfo,
          );
          const complete =
            !walkTimedOut && !capExceeded && !controller.signal.aborted;
          if (
            retainCrossCallScanCache &&
            complete &&
            writeEpoch === epochAtStart
          ) {
            setBoundedCacheEntry(
              symlinkCache,
              cacheKey,
              collected,
              maxScanCacheEntries,
            );
          }
          return { entries: collected, complete, truncated: capExceeded };
        })().finally(() => {
          if (symlinkInFlight.get(cacheKey) === created) {
            symlinkInFlight.delete(cacheKey);
          }
        }),
      };
      void created.promise.catch(() => {});
      symlinkInFlight.set(cacheKey, created);
      entry = created;
    }

    entry.waiters += 1;
    let released = false;
    const release = (abortIfIdle: boolean): void => {
      if (released) return;
      released = true;
      entry.waiters = Math.max(0, entry.waiters - 1);
      if (abortIfIdle && entry.waiters === 0) {
        if (symlinkInFlight.get(cacheKey) === entry) {
          symlinkInFlight.delete(cacheKey);
        }
        entry.controller.abort();
      }
    };

    return new Promise((resolvePromise) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanupWaiter = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        cleanupWaiter();
        release(true);
        resolvePromise({ entries: [], timedOut: false, truncated: false });
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      if (deadlineMs !== undefined) {
        const remainingMs = deadlineMs - Date.now();
        if (remainingMs <= 0) {
          settled = true;
          cleanupWaiter();
          release(true);
          resolvePromise({ entries: [], timedOut: true, truncated: false });
          return;
        }
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanupWaiter();
          release(true);
          resolvePromise({ entries: [], timedOut: true, truncated: false });
        }, remainingMs);
        timer.unref?.();
      }

      entry.promise.then(
        (res) => {
          if (settled) return;
          settled = true;
          cleanupWaiter();
          release(false);
          resolvePromise({
            entries: res.entries,
            timedOut: !res.complete && !res.truncated,
            truncated: res.truncated,
          });
        },
        () => {
          if (settled) return;
          settled = true;
          cleanupWaiter();
          release(false);
          resolvePromise({ entries: [], timedOut: true, truncated: false });
        },
      );
    });
  };

  /**
   * Shared single-file slice reader. Enforces path jailing (or exact
   * allowlist), regular-file, max-size, and binary guards, clamps the line
   * window to MAX_READ_LINES and MAX_READ_BYTES, dedups identical and
   * covered sub-range reads, and redacts secrets in the returned text.
   */
  const readSingleFileSlice = (
    path: string,
    startLine: number | undefined,
    endLine: number | undefined,
    maxBytes: number = MAX_READ_BYTES,
    toolCallId?: string,
  ): ReadSliceResult => {
    const fail = (text: string): ReadSliceResult => ({
      text: redactSecrets(text, secrets),
      isError: true,
    });
    try {
      const { resolved, external, repoPrefixStripped } =
        resolveWithRepoPrefixFallback(
          realBase,
          path,
          workdirRepoPrefix,
          allowedReadSet,
        );
      if (!external) {
        assertNotGitDir(realBase, resolved, path, "access");
        const relPath = toDisplayRelPath(realBase, resolved);
        if (isSensitivePath(relPath)) {
          return fail(`Refusing to read sensitive path: ${path}`);
        }
      }
      if (!existsSync(resolved)) {
        return fail(`File not found: ${path}`);
      }
      const st = statSync(resolved);
      if (!st.isFile()) {
        return fail(`Not a regular file: ${path}`);
      }
      if (!external && isUntrackedInSnapshot(resolved, false)) {
        return fail(`Refusing to read untracked file in PR snapshot: ${path}`);
      }
      if (
        !external &&
        isPathGitignoredSync(realBase, resolved, false, gitWorktreeInfo, {
          checkTracked: true,
        })
      ) {
        return fail(`Refusing to read gitignored file: ${path}`);
      }
      const maxFileBytes = external
        ? MAX_ALLOWED_EXTERNAL_GREP_BYTES
        : MAX_GREP_FILE_BYTES;
      if (st.size > maxFileBytes) {
        return fail(
          `File too large to read: ${path} (${st.size} bytes; max ${maxFileBytes} bytes)`,
        );
      }
      const buf = readFileSync(resolved);
      if (isBinaryBuffer(buf)) {
        return fail(
          `Refusing to read binary file: ${path} (${buf.byteLength} bytes)`,
        );
      }
      const lines = buf.toString("utf8").split(/\r?\n/);
      const totalLines = lines.length;
      const start = Math.max(1, startLine ?? 1);
      const requestedEnd =
        endLine !== undefined
          ? Math.max(start, endLine)
          : start + MAX_READ_LINES - 1;
      const cappedEnd = Math.min(
        totalLines,
        requestedEnd,
        start + MAX_READ_LINES - 1,
      );

      if (start > totalLines) {
        return fail(
          `startLine ${start} is past end of ${path} (${totalLines} lines)`,
        );
      }

      const out: string[] = [];
      let bytes = 0;
      let lastLine = start - 1;
      let clippedByBytes = false;
      let lineClipped = false;
      let clippedBytes: number | undefined;
      for (let lineNum = start; lineNum <= cappedEnd; lineNum++) {
        // Redact secrets before measuring or truncating so a secret crossing
        // `maxBytes` can never leak a partial prefix.
        const formatted = redactSecrets(
          `${lineNum}: ${lines[lineNum - 1] ?? ""}`,
          secrets,
        );
        const nextBytes = Buffer.byteLength(formatted, "utf8") + 1;
        if (bytes + nextBytes > maxBytes) {
          if (out.length === 0) {
            const truncated = truncateUtf8Bytes(formatted, maxBytes);
            out.push(truncated);
            clippedBytes = Buffer.byteLength(truncated, "utf8");
            lastLine = lineNum;
            lineClipped = true;
          }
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

      const remaining = totalLines - lastLine;
      const clippedBeforeRequestedEnd =
        Math.min(totalLines, requestedEnd) > lastLine;
      let footer = "";
      if (lineClipped) {
        footer =
          remaining > 0
            ? `\n... [truncated; line ${lastLine} exceeded ${maxBytes} byte cap; ${remaining} line(s) remaining]`
            : `\n... [truncated; line ${lastLine} exceeded ${maxBytes} byte cap]`;
      } else if (clippedByBytes || remaining > 0) {
        // When a cap clipped the requested window, point the model at a
        // targeted follow-up slice instead of a whole-file re-read.
        footer = clippedBeforeRequestedEnd
          ? `\n... [truncated; ${remaining} line(s) remaining; if needed, read a narrow range starting at startLine=${lastLine + 1}]`
          : `\n... [truncated; ${remaining} line(s) remaining]`;
      }
      const dedupFooter =
        lineClipped || clippedByBytes || clippedBeforeRequestedEnd
          ? footer
          : "";

      syncReadCacheEpoch();
      const fileHash = createHash("sha256").update(buf).digest("hex");
      const cached = readCache.get(resolved);
      if (
        cached &&
        cached.fileHash === fileHash &&
        cached.totalLines === totalLines
      ) {
        const covering = findCoveringReadRange(
          mergeActiveReadRanges(cached.ranges),
          start,
          lastLine,
          lineClipped,
          clippedBytes,
        );
        if (covering) {
          const isExact = covering.start === start && covering.end === lastLine;
          const coverageNote = isExact
            ? "[unchanged; already read earlier in this session. Reuse the earlier content instead of re-reading.]"
            : `[unchanged; already read earlier in this session (covered by lines ${covering.start}-${covering.end}). Reuse the earlier content instead of re-reading.]`;
          // If an earlier unclipped read already delivered the entire line,
          // do not claim the line was clipped at this batch's smaller cap;
          // only keep the remaining-lines notice when more lines were requested.
          const effectiveDedupFooter =
            !covering.clipped && lineClipped
              ? clippedBeforeRequestedEnd
                ? `\n... [truncated; ${remaining} line(s) remaining; if needed, read a narrow range starting at startLine=${lastLine + 1}]`
                : ""
              : dedupFooter;
          return {
            text: redactSecrets(
              `File: ${cached.displayPath} (lines ${start}-${lastLine} of ${cached.totalLines}) ${coverageNote}${effectiveDedupFooter}`,
              secrets,
            ),
            isError: false,
            dedupHit: true,
            repoPrefixStripped,
          };
        }
      }
      const nextRange: ReadRange = {
        start,
        end: lastLine,
        clipped: lineClipped,
        ...(clippedBytes !== undefined ? { clippedBytes } : {}),
        ...(toolCallId ? { toolCallId } : {}),
      };
      const commitCache = (): void => {
        const current = readCache.get(resolved);
        const existingRanges =
          current &&
          current.fileHash === fileHash &&
          current.totalLines === totalLines
            ? current.ranges
            : [];
        readCache.set(resolved, {
          fileHash,
          displayPath,
          totalLines,
          ranges: recordProvenanceReadRange(existingRanges, nextRange),
        });
      };

      const sliceBody = out.join("\n");
      return {
        text: redactSecrets(`${header}\n${sliceBody}${footer}`, secrets),
        isError: false,
        repoPrefixStripped,
        commitCache,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return fail(msg);
    }
  };

  const readFileTool: AgentTool<typeof readFileSchema, undefined> = {
    name: "read_file",
    label: "Read file",
    description:
      "Read a line-numbered slice of a file inside the repository workdir or an explicitly allowed read-only diff file.",
    parameters: readFileSchema,
    executionMode: "parallel",
    execute: async (toolCallId, params) => {
      if (metrics) metrics.readFileCalls += 1;
      const res = readSingleFileSlice(
        params.path,
        params.startLine,
        params.endLine,
        MAX_READ_BYTES,
        toolCallId,
      );
      res.commitCache?.();
      if (metrics && !res.isError) {
        if (res.dedupHit) metrics.readDedupHits += 1;
        if (res.repoPrefixStripped) metrics.repoPrefixFallbacks += 1;
      }
      return textResult(res.text, secrets, res.isError);
    },
  };

  const readFilesTool: AgentTool<typeof readFilesSchema, undefined> = {
    name: "read_files",
    label: "Read files",
    description: `Read line-numbered slices of up to ${MAX_READ_FILES_BATCH} files in one call (same rules and per-file caps as read_file; total output capped at ${MAX_READ_FILES_BATCH_BYTES / 1024} KiB, so later slices are clipped). Request targeted startLine/endLine ranges instead of whole files. Prefer this over many sequential read_file calls.`,
    parameters: readFilesSchema,
    executionMode: "parallel",
    execute: async (toolCallId, params) => {
      const files = params.files ?? [];
      if (files.length === 0) {
        return textResult(
          "read_files requires at least one file entry",
          secrets,
          true,
        );
      }
      if (files.length > MAX_READ_FILES_BATCH) {
        return textResult(
          `read_files accepts at most ${MAX_READ_FILES_BATCH} files per call (got ${files.length}); split the batch`,
          secrets,
          true,
        );
      }
      if (metrics) metrics.readFilesCalls += 1;
      const parts: string[] = [];
      let bytes = 0;
      let errors = 0;
      for (let i = 0; i < files.length; i++) {
        const entry = files[i];
        if (!entry) continue;
        const sepBytes = parts.length > 0 ? 2 : 0;
        const hasMore = i + 1 < files.length;
        const reserveForNote = hasMore ? MIN_BATCH_TRUNCATION_NOTE_BYTES : 0;
        // Clip this slice to what is left of the batch budget so a large
        // file is cut at a line boundary (with a continuation hint) instead
        // of being dropped whole.
        const bodyBudget = Math.min(
          MAX_READ_BYTES,
          MAX_READ_FILES_BATCH_BYTES -
            bytes -
            sepBytes -
            reserveForNote -
            READ_FILES_ENTRY_OVERHEAD_BYTES -
            Buffer.byteLength(entry.path, "utf8") * 2,
        );
        const remainingPaths = (): string[] =>
          files
            .slice(i)
            .map((f) => f?.path)
            .filter((p): p is string => typeof p === "string");
        // When at least MIN_READ_FILES_ENTRY_BODY_BYTES remains, clip large
        // slices to `bodyBudget` at a line boundary; when less remains, still
        // read unclipped so small files and dedup stubs can fit in the tail,
        // letting the final byte check below omit slices that do not fit.
        const sliceCapBytes =
          bodyBudget >= MIN_READ_FILES_ENTRY_BODY_BYTES
            ? bodyBudget
            : parts.length === 0
              ? MIN_READ_FILES_ENTRY_BODY_BYTES
              : MAX_READ_BYTES;
        const res = readSingleFileSlice(
          entry.path,
          entry.startLine,
          entry.endLine,
          sliceCapBytes,
          toolCallId,
        );
        const part = res.isError
          ? `Error reading ${entry.path}: ${res.text}`
          : res.text;
        const partBytes = Buffer.byteLength(part, "utf8") + sepBytes;
        if (bytes + partBytes + reserveForNote > MAX_READ_FILES_BATCH_BYTES) {
          const budget = MAX_READ_FILES_BATCH_BYTES - bytes - sepBytes;
          const note = formatBatchTruncationNote(remainingPaths(), budget);
          if (note) parts.push(note);
          break;
        }
        if (res.isError) errors++;
        res.commitCache?.();
        if (metrics) {
          metrics.readFilesSlices += 1;
          if (!res.isError) {
            if (res.dedupHit) metrics.readDedupHits += 1;
            if (res.repoPrefixStripped) metrics.repoPrefixFallbacks += 1;
          }
        }
        parts.push(part);
        bytes += partBytes;
      }
      return textResult(
        parts.join("\n\n"),
        secrets,
        errors > 0 && errors === files.length,
      );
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
        const {
          resolved: searchRoot,
          external,
          repoPrefixStripped,
        } = resolveWithRepoPrefixFallback(
          realBase,
          params.path ?? ".",
          workdirRepoPrefix,
          allowedReadSet,
        );
        if (!external) {
          assertNotGitDir(realBase, searchRoot, params.path ?? ".", "access");
        }
        if (repoPrefixStripped && metrics) {
          metrics.repoPrefixFallbacks += 1;
        }
        const rootRel = external ? "" : toDisplayRelPath(realBase, searchRoot);
        if (
          !external &&
          rootRel &&
          rootRel !== "." &&
          isSensitivePath(rootRel)
        ) {
          return textResult(
            `Refusing to search sensitive path: ${params.path ?? "."}`,
            secrets,
            true,
          );
        }
        if (!existsSync(searchRoot)) {
          return textResult(
            `Search path not found: ${params.path ?? "."}`,
            secrets,
            true,
          );
        }
        const flags = params.caseSensitive === false ? "i" : "";
        try {
          // Validate syntax up front before spawning the search worker.
          new RegExp(params.pattern, flags);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return textResult(`Invalid regex pattern: ${msg}`, secrets, true);
        }

        const limit = Math.min(
          MAX_GREP_MATCHES,
          Math.max(1, params.maxMatches ?? DEFAULT_GREP_MATCHES),
        );
        const maxFileBytes = external
          ? MAX_ALLOWED_EXTERNAL_GREP_BYTES
          : MAX_GREP_FILE_BYTES;
        const globMatcher = params.glob
          ? compileGlobMatcher(params.glob)
          : undefined;
        const grepTimeoutMs = opts.grepTimeoutMs ?? GREP_TIMEOUT_MS;
        const rgBinary = opts.rgBinary === undefined ? "rg" : opts.rgBinary;
        const rgAvailable =
          rgBinary !== null && (await isRgAvailable(rgBinary));
        const maxCandidateFiles = Math.max(
          1,
          opts.maxGrepCandidateFiles ?? MAX_GREP_CANDIDATE_FILES,
        );

        let matches: string[] | undefined;
        let truncated = false;
        let candidateCapReached = false;
        let candidateFilesCount = 0;

        const rootStat = await statAsync(searchRoot);
        if (
          !external &&
          rootRel &&
          rootRel !== "." &&
          isUntrackedInSnapshot(searchRoot, rootStat.isDirectory())
        ) {
          return textResult(
            `Refusing to search untracked path in PR snapshot: ${params.path ?? "."}`,
            secrets,
            true,
          );
        }
        if (
          !external &&
          rootRel &&
          rootRel !== "." &&
          isPathGitignoredSync(
            realBase,
            searchRoot,
            rootStat.isDirectory(),
            gitWorktreeInfo,
            { checkTracked: true },
          )
        ) {
          return textResult(
            `Refusing to search gitignored path: ${params.path ?? "."}`,
            secrets,
            true,
          );
        }
        const repoExcludeRules = external
          ? []
          : readGitExcludeRulesSync(gitWorktreeInfo);
        if (rootStat.isFile()) {
          const rel = external
            ? basename(searchRoot)
            : toDisplayRelPath(realBase, searchRoot);
          if (
            (globMatcher && !globMatcher(rel)) ||
            rootStat.size > maxFileBytes
          ) {
            return textResult("No matches found.", secrets);
          }
          if (await isBinaryFileAsync(searchRoot)) {
            return textResult("No matches found.", secrets);
          }

          if (rgAvailable && rgBinary !== null) {
            const nativeFileArg = external
              ? undefined
              : [relative(realBase, searchRoot)];
            const rgOutcome = await runRgGrep({
              rgBinary,
              realBase,
              searchRoot,
              external,
              ...(nativeFileArg ? { files: nativeFileArg } : {}),
              pattern: params.pattern,
              caseSensitive: params.caseSensitive !== false,
              globMatcher,
              maxFileBytes,
              limit,
              timeoutMs: grepTimeoutMs,
              reportedTimeoutMs: grepTimeoutMs,
              signal,
            });
            if (rgOutcome.kind === "ok") {
              matches = rgOutcome.matches;
              truncated = rgOutcome.truncated;
            }
          }

          if (matches === undefined) {
            const workerOutcome = await runGrepInWorker({
              files: [{ absPath: searchRoot, relPath: rel }],
              pattern: params.pattern,
              flags,
              limit,
              timeoutMs: grepTimeoutMs,
              reportedTimeoutMs: grepTimeoutMs,
              signal,
            });
            matches = workerOutcome.matches;
            truncated = workerOutcome.truncated;
          }
        } else {
          let rgReturnedFallback = false;

          if (!external && rgAvailable && rgBinary !== null) {
            const realSearchRoot = await realpathAsync(searchRoot).catch(
              () => searchRoot,
            );
            const posixRuleRoot =
              gitWorktreeInfo &&
              containsPath(gitWorktreeInfo.realGitRoot, realBase)
                ? gitWorktreeInfo.realGitRoot
                : realBase;
            if (
              !(await hasPosixGitignoreInAncestors(
                posixRuleRoot,
                realSearchRoot,
              ))
            ) {
              const ancestorIgnore = await collectInJailAncestorIgnoreFiles(
                realBase,
                realSearchRoot,
              );
              try {
                const startedAt = Date.now();
                const nestedPosixGitignore = await getPosixGitignoreInSubtree(
                  rgBinary,
                  realSearchRoot,
                  signal,
                  grepTimeoutMs,
                  "grep_files",
                );
                if (!nestedPosixGitignore) {
                  const elapsedBeforeGrep = Date.now() - startedAt;
                  if (elapsedBeforeGrep >= grepTimeoutMs) {
                    throw new Error(
                      `grep_files timed out after ${grepTimeoutMs}ms (pattern backtracking or oversized search)`,
                    );
                  }
                  const rgOutcome = await runRgGrep({
                    rgBinary,
                    realBase,
                    searchRoot,
                    external: false,
                    pattern: params.pattern,
                    caseSensitive: params.caseSensitive !== false,
                    globMatcher,
                    maxFileBytes,
                    limit,
                    maxBytes: MAX_TOOL_OUTPUT_BYTES,
                    timeoutMs: Math.max(1, grepTimeoutMs - elapsedBeforeGrep),
                    reportedTimeoutMs: grepTimeoutMs,
                    signal,
                    ancestorIgnoreArgs: ancestorIgnore.args,
                    gitWorktreeInfo,
                    repoExcludeRules,
                    requireTracked: requireTrackedInGit,
                    trackedLookup: snapshotTrackedLookup,
                  });
                  if (rgOutcome.kind === "fallback") {
                    rgReturnedFallback = true;
                  } else {
                    const collectedMatches = [...rgOutcome.matches];
                    let collectedBytes = rgOutcome.bytes;
                    let rgTruncated = rgOutcome.truncated;
                    const matchedFiles = rgOutcome.matchedFiles;

                    // Even when pass 1 filled exactly `limit` matches with
                    // `truncated: false`, probe in-jail symlinks so additional
                    // matches accurately report truncation rather than dropping
                    // silently.
                    if (!rgTruncated) {
                      const deadlineMs = startedAt + grepTimeoutMs;
                      const seenSymlinkAbsPaths = new Set<string>();
                      const rawSymlinkTargets: {
                        readonly absPath: string;
                        readonly relPath: string;
                      }[] = [];
                      const {
                        entries: symlinkEntries,
                        timedOut: symlinkWalkTimedOut,
                        truncated: symlinkWalkTruncated,
                      } = await getInJailSymlinkFiles(
                        realSearchRoot,
                        signal,
                        deadlineMs,
                      );
                      if (symlinkWalkTruncated) {
                        rgTruncated = true;
                      }
                      if (!symlinkWalkTimedOut) {
                        for (const { relPath, absPath } of symlinkEntries) {
                          if (signal?.aborted) break;
                          if (
                            seenSymlinkAbsPaths.has(absPath) ||
                            matchedFiles.has(absPath)
                          ) {
                            continue;
                          }
                          if (globMatcher && !globMatcher(relPath)) {
                            continue;
                          }
                          seenSymlinkAbsPaths.add(absPath);
                          rawSymlinkTargets.push({ absPath, relPath });
                        }
                      }

                      let symlinkPassTimedOut = symlinkWalkTimedOut;
                      const symlinkCandidates: {
                        readonly absPath: string;
                        readonly relPath: string;
                        readonly nativeRelPath: string;
                      }[] = [];
                      if (!symlinkPassTimedOut) {
                        const seenRealTargets = new Set<string>();
                        const symlinkRuleCache = new Map<
                          string,
                          readonly GitignoreRule[]
                        >();
                        const symlinkTrackedLookup = gitWorktreeInfo
                          ? createGitTrackedLookup(gitWorktreeInfo.realGitRoot)
                          : undefined;
                        for (const target of rawSymlinkTargets) {
                          if (signal?.aborted) {
                            throw new Error("grep_files aborted");
                          }
                          if (Date.now() >= deadlineMs) {
                            symlinkPassTimedOut = true;
                            break;
                          }
                          // Revalidate jail containment and inspect via one
                          // O_NOFOLLOW handle so a cached target swapped for
                          // an escaping symlink can never be read outside the
                          // workspace.
                          let realTarget: string;
                          try {
                            realTarget = await realpathAsync(target.absPath);
                          } catch {
                            continue;
                          }
                          if (!containsPath(realBase, realTarget)) continue;
                          if (
                            matchedFiles.has(realTarget) ||
                            seenRealTargets.has(realTarget)
                          ) {
                            continue;
                          }
                          const displayRelPath = toDisplayRelPath(
                            realBase,
                            realTarget,
                          );
                          if (isSensitivePath(displayRelPath)) continue;
                          if (isUntrackedInSnapshot(realTarget, false)) {
                            continue;
                          }
                          if (
                            isPathGitignoredSync(
                              realBase,
                              realTarget,
                              false,
                              gitWorktreeInfo,
                              {
                                checkTracked: true,
                                dirRuleCache: symlinkRuleCache,
                                excludeRules: repoExcludeRules,
                                trackedLookup: symlinkTrackedLookup,
                              },
                            )
                          ) {
                            continue;
                          }
                          if (globMatcher && !globMatcher(displayRelPath)) {
                            continue;
                          }
                          if (Date.now() >= deadlineMs) {
                            symlinkPassTimedOut = true;
                            break;
                          }
                          if (
                            !(await inspectTextFileHandleAsync(
                              realTarget,
                              maxFileBytes,
                              true,
                            ))
                          ) {
                            continue;
                          }
                          seenRealTargets.add(realTarget);
                          symlinkCandidates.push({
                            absPath: realTarget,
                            relPath: displayRelPath,
                            nativeRelPath: relative(realBase, realTarget),
                          });
                        }
                      }

                      if (symlinkPassTimedOut) {
                        if (collectedMatches.length > 0) {
                          rgTruncated = true;
                        } else {
                          throw new Error(
                            `grep_files timed out after ${grepTimeoutMs}ms (pattern backtracking or oversized search)`,
                          );
                        }
                      }

                      for (
                        let offset = 0;
                        !symlinkPassTimedOut &&
                        offset < symlinkCandidates.length;
                        offset += RG_FILE_BATCH_SIZE
                      ) {
                        const remainingLimit = Math.max(
                          0,
                          limit - collectedMatches.length,
                        );
                        const remainingBytes = Math.max(
                          0,
                          MAX_TOOL_OUTPUT_BYTES - collectedBytes,
                        );
                        const probeOnly =
                          remainingLimit === 0 || remainingBytes === 0;
                        const elapsed = Date.now() - startedAt;
                        if (elapsed >= grepTimeoutMs) {
                          if (collectedMatches.length > 0) {
                            rgTruncated = true;
                            break;
                          }
                          throw new Error(
                            `grep_files timed out after ${grepTimeoutMs}ms (pattern backtracking or oversized search)`,
                          );
                        }
                        const remainingTimeoutMs = Math.max(
                          1,
                          grepTimeoutMs - elapsed,
                        );
                        const chunk = symlinkCandidates
                          .slice(offset, offset + RG_FILE_BATCH_SIZE)
                          .map((f) => f.nativeRelPath);
                        let symlinkOutcome: RgGrepOutcome;
                        try {
                          symlinkOutcome = await runRgGrep({
                            rgBinary,
                            realBase,
                            searchRoot,
                            external: false,
                            files: chunk,
                            pattern: params.pattern,
                            caseSensitive: params.caseSensitive !== false,
                            globMatcher,
                            maxFileBytes,
                            limit: probeOnly ? 0 : remainingLimit,
                            maxBytes: probeOnly ? 0 : remainingBytes,
                            timeoutMs: remainingTimeoutMs,
                            reportedTimeoutMs: grepTimeoutMs,
                            signal,
                          });
                        } catch (err) {
                          if (
                            !signal?.aborted &&
                            collectedMatches.length > 0 &&
                            err instanceof Error &&
                            /timed out/i.test(err.message)
                          ) {
                            rgTruncated = true;
                            break;
                          }
                          throw err;
                        }
                        if (symlinkOutcome.kind !== "ok") {
                          let workerOutcome: {
                            readonly matches: string[];
                            readonly truncated: boolean;
                          };
                          try {
                            workerOutcome = await runGrepInWorker({
                              files: symlinkCandidates.slice(offset),
                              pattern: params.pattern,
                              flags,
                              limit: probeOnly ? 1 : remainingLimit,
                              timeoutMs: remainingTimeoutMs,
                              reportedTimeoutMs: grepTimeoutMs,
                              signal,
                            });
                          } catch (err) {
                            if (
                              !signal?.aborted &&
                              collectedMatches.length > 0 &&
                              err instanceof Error &&
                              /timed out/i.test(err.message)
                            ) {
                              rgTruncated = true;
                              break;
                            }
                            throw err;
                          }
                          if (probeOnly) {
                            if (
                              workerOutcome.matches.length > 0 ||
                              workerOutcome.truncated
                            ) {
                              rgTruncated = true;
                            }
                            break;
                          }
                          for (const entry of workerOutcome.matches) {
                            const entryBytes =
                              Buffer.byteLength(entry, "utf8") + 1;
                            if (
                              collectedMatches.length >= limit ||
                              collectedBytes + entryBytes >
                                MAX_TOOL_OUTPUT_BYTES
                            ) {
                              rgTruncated = true;
                              break;
                            }
                            collectedMatches.push(entry);
                            collectedBytes += entryBytes;
                          }
                          if (workerOutcome.truncated) {
                            rgTruncated = true;
                          }
                          break;
                        }
                        if (probeOnly) {
                          if (symlinkOutcome.truncated) {
                            rgTruncated = true;
                            break;
                          }
                          continue;
                        }
                        collectedMatches.push(...symlinkOutcome.matches);
                        collectedBytes += symlinkOutcome.bytes;
                        if (symlinkOutcome.truncated) {
                          rgTruncated = true;
                          break;
                        }
                      }
                    }

                    matches = collectedMatches;
                    truncated = rgTruncated;
                  }
                }
              } finally {
                await ancestorIgnore.cleanup();
              }
            }
          }

          if (matches === undefined) {
            const candidateFiles: { absPath: string; relPath: string }[] = [];
            const collectCandidate = (
              absPath: string,
              relPath: string,
              st: Stats,
            ): boolean => {
              if (signal?.aborted) return false;
              if (globMatcher && !globMatcher(relPath)) return true;
              if (!st.isFile() || st.size > maxFileBytes) return true;
              if (candidateFiles.length >= maxCandidateFiles) {
                candidateCapReached = true;
                return false;
              }
              candidateFiles.push({ absPath, relPath });
              return true;
            };

            await walkJailedFilesAsync(
              realBase,
              searchRoot,
              signal,
              collectCandidate,
              globMatcher,
              gitWorktreeInfo,
              requireTrackedInGit,
              snapshotTrackedLookup,
            );
            candidateFilesCount = candidateFiles.length;

            if (candidateFiles.length === 0) {
              return textResult("No matches found.", secrets);
            }

            if (rgAvailable && rgBinary !== null && !rgReturnedFallback) {
              const collectedMatches: string[] = [];
              let collectedBytes = 0;
              let rgTruncated = false;
              let rgSucceeded = true;
              const startedAt = Date.now();

              for (
                let offset = 0;
                offset < candidateFiles.length;
                offset += RG_FILE_BATCH_SIZE
              ) {
                const remainingLimit = Math.max(
                  0,
                  limit - collectedMatches.length,
                );
                const remainingBytes = Math.max(
                  0,
                  MAX_TOOL_OUTPUT_BYTES - collectedBytes,
                );
                const probeOnly = remainingLimit === 0 || remainingBytes === 0;
                const elapsed = Date.now() - startedAt;
                const remainingTimeoutMs = Math.max(1, grepTimeoutMs - elapsed);
                if (elapsed >= grepTimeoutMs) {
                  throw new Error(
                    `grep_files timed out after ${grepTimeoutMs}ms (pattern backtracking or oversized search)`,
                  );
                }
                const chunkEntries = candidateFiles.slice(
                  offset,
                  offset + RG_FILE_BATCH_SIZE,
                );
                const chunk: string[] = [];
                for (const entry of chunkEntries) {
                  if (signal?.aborted) {
                    throw new Error("grep_files aborted");
                  }
                  if (Date.now() - startedAt >= grepTimeoutMs) {
                    throw new Error(
                      `grep_files timed out after ${grepTimeoutMs}ms (pattern backtracking or oversized search)`,
                    );
                  }
                  if (await isBinaryFileAsync(entry.absPath)) continue;
                  chunk.push(relative(realBase, entry.absPath));
                }
                if (chunk.length === 0) continue;
                const rgOutcome = await runRgGrep({
                  rgBinary,
                  realBase,
                  searchRoot,
                  external: false,
                  files: chunk,
                  pattern: params.pattern,
                  caseSensitive: params.caseSensitive !== false,
                  globMatcher,
                  maxFileBytes,
                  limit: probeOnly ? 0 : remainingLimit,
                  maxBytes: probeOnly ? 0 : remainingBytes,
                  timeoutMs: remainingTimeoutMs,
                  reportedTimeoutMs: grepTimeoutMs,
                  signal,
                });
                if (rgOutcome.kind !== "ok") {
                  rgSucceeded = false;
                  break;
                }
                if (probeOnly) {
                  if (rgOutcome.truncated) {
                    rgTruncated = true;
                    break;
                  }
                  continue;
                }
                collectedMatches.push(...rgOutcome.matches);
                collectedBytes += rgOutcome.bytes;
                if (rgOutcome.truncated) {
                  rgTruncated = true;
                  break;
                }
              }

              if (rgSucceeded) {
                matches = collectedMatches;
                truncated = rgTruncated;
              }
            }

            if (matches === undefined) {
              const workerOutcome = await runGrepInWorker({
                files: candidateFiles,
                pattern: params.pattern,
                flags,
                limit,
                timeoutMs: grepTimeoutMs,
                reportedTimeoutMs: grepTimeoutMs,
                signal,
              });
              matches = workerOutcome.matches;
              truncated = workerOutcome.truncated;
            }
          }
        }

        if (matches.length === 0) {
          if (candidateCapReached) {
            return textResult(
              `No matches found in the first ${candidateFilesCount} eligible files (truncated; narrow path or glob to search remaining files).`,
              secrets,
            );
          }
          if (truncated) {
            return textResult(
              "No matches found (truncated; search hit symlink cap or limit; narrow path or glob to search remaining files).",
              secrets,
            );
          }
          return textResult("No matches found.", secrets);
        }
        let suffix = "";
        if (truncated && candidateCapReached) {
          suffix = `\n... [truncated at ${matches.length} match(es); search also stopped after ${candidateFilesCount} eligible files]`;
        } else if (truncated) {
          suffix = `\n... [truncated at ${matches.length} match(es)]`;
        } else if (candidateCapReached) {
          suffix = `\n... [truncated: searched only the first ${candidateFilesCount} eligible files; narrow path or glob to search remaining files]`;
        }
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
        const { resolved: searchRoot, repoPrefixStripped } =
          resolveWithRepoPrefixFallback(
            realBase,
            params.path ?? ".",
            workdirRepoPrefix,
          );
        assertNotGitDir(realBase, searchRoot, params.path ?? ".", "access");
        if (repoPrefixStripped && metrics) {
          metrics.repoPrefixFallbacks += 1;
        }
        const rootRel = toDisplayRelPath(realBase, searchRoot);
        if (rootRel && rootRel !== "." && isSensitivePath(rootRel)) {
          return textResult(
            `Refusing to list sensitive path: ${params.path ?? "."}`,
            secrets,
            true,
          );
        }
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

        const globMatcher = params.pattern
          ? compileGlobMatcher(params.pattern)
          : undefined;
        const rootStat = await statAsync(searchRoot);
        if (
          rootRel &&
          rootRel !== "." &&
          isUntrackedInSnapshot(searchRoot, rootStat.isDirectory())
        ) {
          return textResult(
            `Refusing to list untracked path in PR snapshot: ${params.path ?? "."}`,
            secrets,
            true,
          );
        }
        if (
          rootRel &&
          rootRel !== "." &&
          isPathGitignoredSync(
            realBase,
            searchRoot,
            rootStat.isDirectory(),
            gitWorktreeInfo,
            { checkTracked: true },
          )
        ) {
          return textResult(
            `Refusing to list gitignored path: ${params.path ?? "."}`,
            secrets,
            true,
          );
        }
        const repoExcludeRules = readGitExcludeRulesSync(gitWorktreeInfo);
        if (rootStat.isFile()) {
          const rel = relative(realBase, searchRoot).replace(/\\/g, "/");
          if (!globMatcher || globMatcher(rel)) {
            found.push(rel);
          }
        } else {
          const rgBinary = opts.rgBinary === undefined ? "rg" : opts.rgBinary;
          let usedRg = false;
          const realSearchRoot = await realpathAsync(searchRoot).catch(
            () => searchRoot,
          );
          const posixRuleRoot =
            gitWorktreeInfo &&
            containsPath(gitWorktreeInfo.realGitRoot, realBase)
              ? gitWorktreeInfo.realGitRoot
              : realBase;
          if (
            rgBinary !== null &&
            (await isRgAvailable(rgBinary)) &&
            !(await hasPosixGitignoreInAncestors(posixRuleRoot, realSearchRoot))
          ) {
            const startedAt = Date.now();
            const timeoutMs = opts.grepTimeoutMs ?? GREP_TIMEOUT_MS;
            const ancestorIgnore = await collectInJailAncestorIgnoreFiles(
              realBase,
              realSearchRoot,
            );
            try {
              const nestedPosixGitignore = await getPosixGitignoreInSubtree(
                rgBinary,
                realSearchRoot,
                signal,
                timeoutMs,
                "find_files",
              );
              if (!nestedPosixGitignore) {
                const elapsedBeforeFind = Date.now() - startedAt;
                if (elapsedBeforeFind >= timeoutMs) {
                  throw new Error(`find_files timed out after ${timeoutMs}ms`);
                }
                const rgOutcome = await runRgFind({
                  rgBinary,
                  realBase,
                  searchRoot,
                  glob: params.pattern,
                  globMatcher,
                  limit,
                  timeoutMs: Math.max(1, timeoutMs - elapsedBeforeFind),
                  signal,
                  ancestorIgnoreArgs: ancestorIgnore.args,
                  gitWorktreeInfo,
                  repoExcludeRules,
                  requireTracked: requireTrackedInGit,
                  trackedLookup: snapshotTrackedLookup,
                });
                if (rgOutcome.kind === "ok") {
                  found.push(...rgOutcome.found);
                  bytes = rgOutcome.bytes;
                  truncated = rgOutcome.truncated;
                  usedRg = true;
                  if (!truncated) {
                    const seen = new Set(found);
                    const deadlineMs = startedAt + timeoutMs;
                    const symCacheKey = symlinkScanCacheKey(realSearchRoot);
                    const symlinkRuleCache = new Map<
                      string,
                      readonly GitignoreRule[]
                    >();
                    const symlinkTrackedLookup = gitWorktreeInfo
                      ? createGitTrackedLookup(gitWorktreeInfo.realGitRoot)
                      : undefined;
                    const cachedSymlinks = retainCrossCallScanCache
                      ? symlinkCache.get(symCacheKey)
                      : undefined;
                    if (cachedSymlinks !== undefined) {
                      if (metrics) {
                        metrics.symlinkScanCacheHits =
                          (metrics.symlinkScanCacheHits ?? 0) + 1;
                      }
                      for (const { absPath } of cachedSymlinks) {
                        if (signal?.aborted) break;
                        if (Date.now() >= deadlineMs) {
                          truncated = true;
                          break;
                        }
                        let realTarget: string;
                        try {
                          realTarget = await realpathAsync(absPath);
                        } catch {
                          continue;
                        }
                        if (!containsPath(realBase, realTarget)) continue;
                        const displayRelPath = toDisplayRelPath(
                          realBase,
                          realTarget,
                        );
                        if (isSensitivePath(displayRelPath)) continue;
                        if (isUntrackedInSnapshot(realTarget, false)) continue;
                        if (
                          isPathGitignoredSync(
                            realBase,
                            realTarget,
                            false,
                            gitWorktreeInfo,
                            {
                              checkTracked: true,
                              dirRuleCache: symlinkRuleCache,
                              excludeRules: repoExcludeRules,
                              trackedLookup: symlinkTrackedLookup,
                            },
                          )
                        ) {
                          continue;
                        }
                        if (seen.has(displayRelPath)) continue;
                        if (globMatcher && !globMatcher(displayRelPath)) {
                          continue;
                        }
                        const entryBytes =
                          Buffer.byteLength(displayRelPath, "utf8") + 1;
                        if (
                          found.length >= limit ||
                          bytes + entryBytes > MAX_TOOL_OUTPUT_BYTES
                        ) {
                          truncated = true;
                          break;
                        }
                        seen.add(displayRelPath);
                        found.push(displayRelPath);
                        bytes += entryBytes;
                      }
                    } else if (
                      opts.readOnly &&
                      symlinkInFlight.has(symCacheKey)
                    ) {
                      const {
                        entries: symlinkEntries,
                        timedOut: symlinkWalkTimedOut,
                        truncated: symlinkWalkTruncated,
                      } = await getInJailSymlinkFiles(
                        realSearchRoot,
                        signal,
                        deadlineMs,
                      );
                      if (symlinkWalkTimedOut) {
                        if (found.length > 0) {
                          truncated = true;
                        } else {
                          throw new Error(
                            `find_files timed out after ${timeoutMs}ms`,
                          );
                        }
                      } else if (symlinkWalkTruncated) {
                        truncated = true;
                      }
                      for (const { absPath } of symlinkEntries) {
                        if (signal?.aborted) break;
                        let realTarget: string;
                        try {
                          realTarget = await realpathAsync(absPath);
                        } catch {
                          continue;
                        }
                        if (!containsPath(realBase, realTarget)) continue;
                        const displayRelPath = toDisplayRelPath(
                          realBase,
                          realTarget,
                        );
                        if (isSensitivePath(displayRelPath)) continue;
                        if (isUntrackedInSnapshot(realTarget, false)) continue;
                        if (
                          isPathGitignoredSync(
                            realBase,
                            realTarget,
                            false,
                            gitWorktreeInfo,
                            {
                              checkTracked: true,
                              dirRuleCache: symlinkRuleCache,
                              excludeRules: repoExcludeRules,
                              trackedLookup: symlinkTrackedLookup,
                            },
                          )
                        ) {
                          continue;
                        }
                        if (seen.has(displayRelPath)) continue;
                        if (globMatcher && !globMatcher(displayRelPath)) {
                          continue;
                        }
                        const entryBytes =
                          Buffer.byteLength(displayRelPath, "utf8") + 1;
                        if (
                          found.length >= limit ||
                          bytes + entryBytes > MAX_TOOL_OUTPUT_BYTES
                        ) {
                          truncated = true;
                          break;
                        }
                        seen.add(displayRelPath);
                        found.push(displayRelPath);
                        bytes += entryBytes;
                      }
                    } else {
                      if (metrics) {
                        metrics.symlinkScanRuns =
                          (metrics.symlinkScanRuns ?? 0) + 1;
                      }
                      const epochAtStart = writeEpoch;
                      const collected: InJailSymlinkEntry[] = [];
                      let stoppedEarly = false;
                      const mutationController = new AbortController();
                      coldSymlinkControllers.add(mutationController);
                      const walkSignal = signal
                        ? AbortSignal.any([signal, mutationController.signal])
                        : mutationController.signal;
                      let walkTimedOut = false;
                      try {
                        walkTimedOut = await collectInJailSymlinkFilesAsync(
                          realBase,
                          realSearchRoot,
                          walkSignal,
                          (relPath, absPath) => {
                            if (walkSignal.aborted) return false;
                            if (collected.length >= maxCachedSymlinks) {
                              stoppedEarly = true;
                              truncated = true;
                              return false;
                            }
                            collected.push({ relPath, absPath });
                            if (isUntrackedInSnapshot(absPath, false)) {
                              return true;
                            }
                            if (seen.has(relPath)) return true;
                            if (globMatcher && !globMatcher(relPath))
                              return true;
                            const entryBytes =
                              Buffer.byteLength(relPath, "utf8") + 1;
                            if (
                              found.length >= limit ||
                              bytes + entryBytes > MAX_TOOL_OUTPUT_BYTES
                            ) {
                              stoppedEarly = true;
                              truncated = true;
                              return false;
                            }
                            seen.add(relPath);
                            found.push(relPath);
                            bytes += entryBytes;
                            return true;
                          },
                          deadlineMs,
                          gitWorktreeInfo,
                        );
                      } finally {
                        coldSymlinkControllers.delete(mutationController);
                      }
                      if (signal?.aborted) {
                        throw new Error("find_files aborted");
                      }
                      if (mutationController.signal.aborted) {
                        truncated = true;
                      } else if (walkTimedOut) {
                        if (found.length > 0) {
                          truncated = true;
                        } else {
                          throw new Error(
                            `find_files timed out after ${timeoutMs}ms`,
                          );
                        }
                      } else if (
                        retainCrossCallScanCache &&
                        !stoppedEarly &&
                        !signal?.aborted &&
                        writeEpoch === epochAtStart
                      ) {
                        setBoundedCacheEntry(
                          symlinkCache,
                          symCacheKey,
                          collected,
                          maxScanCacheEntries,
                        );
                      }
                    }
                  }
                }
              }
            } finally {
              await ancestorIgnore.cleanup();
            }
          }
          if (!usedRg) {
            await walkJailedFilesAsync(
              realBase,
              searchRoot,
              signal,
              (_absPath, relPath) => {
                if (signal?.aborted) return false;
                if (globMatcher && !globMatcher(relPath)) {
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
              },
              globMatcher,
              gitWorktreeInfo,
              requireTrackedInGit,
              snapshotTrackedLookup,
            );
          }
        }

        if (found.length === 0) {
          if (truncated) {
            return textResult(
              "No files found (truncated; search hit symlink cap or limit; narrow path or pattern to search remaining files).",
              secrets,
            );
          }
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
    description: shallowOrBloblessRepo
      ? "Run read-only git inspection (log, show, blame, status, diff) inside the repository workdir. Note: this checkout is a shallow or blobless clone, so parent commits and historical git objects are unavailable; use the provided PR diff and read_files/grep_files instead of git_inspect history lookups."
      : "Run read-only git inspection (log, show, blame, status, diff) inside the repository workdir.",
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
          const firstLine = errOut.split(/\r?\n/, 1)[0] ?? errOut;
          const isShallowOrMissingHistory =
            /lazy fetching disabled|promisor remote|bad revision|bad object|invalid revision range|invalid object name|not a valid (?:object|commit) name|does not have any commits yet|no merge base/i.test(
              errOut,
            ) ||
            (/unknown revision or path not in the working tree|ambiguous argument/i.test(
              firstLine,
            ) &&
              /(?:HEAD[~^]|\.\.|origin\/|FETCH_HEAD)/i.test(
                `${firstLine} ${(params.args ?? []).join(" ")}`,
              ));
          const hasDiffFile = (opts.allowedReadPaths ?? []).some((p) =>
            p.endsWith(".diff"),
          );
          const hint = isShallowOrMissingHistory
            ? hasDiffFile
              ? "\n[hint: this checkout may be a shallow or partial clone without full git history. Read PR changes from pr.diff and inspect working-tree files with read_files, read_file, or grep_files instead of retrying git history commands.]"
              : "\n[hint: this checkout may be a shallow or partial clone without full git history. Inspect working-tree files with read_files, read_file, or grep_files instead of retrying git history commands.]"
            : "";
          return textResult(`${errOut}${hint}`, secrets, true);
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
    asPiTool(readFilesTool),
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
        if (isSensitivePath(toDisplayRelPath(realBase, resolved))) {
          throw new Error(`Refusing to modify sensitive path "${params.path}"`);
        }
        if (
          isPathGitignoredSync(realBase, resolved, false, gitWorktreeInfo, {
            checkTracked: true,
          })
        ) {
          throw new Error(
            `Refusing to modify gitignored path "${params.path}"`,
          );
        }
        try {
          mkdirSync(dirname(resolved), { recursive: true });
          writeFileSync(resolved, params.content, "utf8");
        } finally {
          onDiskMutation(resolved);
        }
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
        if (isSensitivePath(toDisplayRelPath(realBase, resolved))) {
          throw new Error(`Refusing to modify sensitive path "${params.path}"`);
        }
        if (
          isPathGitignoredSync(realBase, resolved, false, gitWorktreeInfo, {
            checkTracked: true,
          })
        ) {
          throw new Error(
            `Refusing to modify gitignored path "${params.path}"`,
          );
        }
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
        if (st.size > MAX_GREP_FILE_BYTES) {
          return textResult(
            `File too large to edit: ${params.path} (${st.size} bytes; max ${MAX_GREP_FILE_BYTES} bytes)`,
            secrets,
            true,
          );
        }
        if (params.oldText.length === 0) {
          return textResult("oldText must not be empty", secrets, true);
        }
        const buf = readFileSync(resolved);
        if (isBinaryBuffer(buf)) {
          return textResult(
            `Refusing to edit binary file: ${params.path} (${buf.byteLength} bytes)`,
            secrets,
            true,
          );
        }
        const original = buf.toString("utf8");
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
          : original.replace(params.oldText, () => params.newText);
        try {
          writeFileSync(resolved, updated, "utf8");
        } finally {
          onDiskMutation(resolved);
        }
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

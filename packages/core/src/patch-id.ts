import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, posix, resolve } from "node:path";

import { parseSync, visitorKeys } from "oxc-parser";
import { z } from "zod";

import { changedExports, type CallSite, type ChangedExport } from "./callsites";
import type { DiffFile } from "./diff";
import { normalizeCommentScope } from "./threads";

/** Mode for rebase-immune `git patch-id --stable` incremental file skipping. */
export type PatchIdSkipMode = "off" | "shadow" | "on";

/** Incremental review configuration under `.loupe.json` `incremental`. */
export type IncrementalConfig = {
  readonly patchIdSkip?: PatchIdSkipMode;
};

/** Persisted per-reviewer patch-id snapshot embedded in summary HTML comments. */
export type PersistedPatchState = {
  readonly baseSha?: string;
  readonly filePatchIds: Readonly<Record<string, string>>;
};

/** Explicit fail-open guard reasons preventing a file from being skipped. */
export type PatchIdGuardReason =
  | "file_mode_unknown"
  | "patch_id_missing"
  | "patch_id_changed"
  | "missing_base_sha"
  | "merge_base_delta_failed"
  | "merge_base_delta_truncated"
  | "head_delta_failed"
  | "head_delta_truncated"
  | "no_checkout_for_dependency_check"
  | "dependency_parse_failed"
  | "base_modified_file"
  | "base_modified_dependency"
  | "base_modified_manifest"
  | "base_modified_callsite"
  | "open_threads_lookup_failed"
  | "open_loupe_thread"
  | "type_check_failed";

export type MergeBaseDeltaResult =
  | { readonly status: "same_base" }
  | { readonly status: "ok"; readonly files: ReadonlySet<string> }
  | { readonly status: "failed" }
  | { readonly status: "truncated" };

export type OpenThreadsLookupResult =
  | { readonly status: "ok"; readonly paths: ReadonlySet<string> }
  | { readonly status: "failed" };

export type PatchIdSkipEvaluation = {
  readonly mode: PatchIdSkipMode;
  readonly oldBaseSha?: string;
  readonly currentBaseSha?: string;
  readonly baseMoved: boolean;
  readonly mergeBaseDeltaCount?: number;
  readonly wouldSkipFiles: readonly string[];
  readonly keptFiles: readonly string[];
  readonly guardReasons: Readonly<
    Record<string, readonly PatchIdGuardReason[]>
  >;
};

export const PATCH_ID_PREFIX_LEN = 16;
export const MAX_PATCH_MARKER_CHARS = 4_096;
export const MAX_PERSISTED_PATCH_FILES = 100;
export const MERGE_BASE_DELTA_CAP = 300;

const C_ISSPACE_RE = /[ \t\n\r\v\f]+/g;
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const COMPOSITE_PATCH_TOKEN_RE = /^([0-9a-f]{16,40})\.([0-9a-f]{16,64})$/i;
const PERSISTED_PATCH_VALUE_RE =
  /^(?:[0-9a-f]{16,40}|[0-9a-f]{16,40}\.[0-9a-f]{16,64})$/i;
const TS_JS_EXT_RE = /\.(?:[cm]?[jt]sx?)$/i;
const MAX_DEPENDENCY_FILE_BYTES = 512 * 1024;
const MAX_REEXPORT_DEPTH = 2;
const MAX_REEXPORT_VISITED = 50;

const TS_JS_RESOLVE_EXTS = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".d.ts",
  ".json",
] as const;

const ESM_JS_TO_TS_EXTS: Readonly<Record<string, readonly string[]>> = {
  ".js": [".ts", ".tsx", ".d.ts", ".js", ".jsx"],
  ".jsx": [".tsx", ".ts", ".jsx", ".js"],
  ".mjs": [".mts", ".d.mts", ".mjs"],
  ".cjs": [".cts", ".d.cts", ".cjs"],
};

const MANIFEST_BASENAME_RE =
  /^(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-(?:lock|workspace)\.yaml|bun\.lockb?|yarn\.lock|[tj]sconfig(?:\.[^/]+)?\.json|go\.(?:mod|work|sum)|Cargo\.(?:toml|lock)|pyproject\.toml|(?:poetry|uv|pdm|Pipfile)\.lock|mix\.(?:exs|lock)|gleam\.toml|manifest\.toml)$/i;
const NON_SOURCE_CALLER_RE =
  /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|bun\.lock|yarn\.lock|mix\.lock|Cargo\.lock|manifest\.toml)$|\.(?:lock|png|jpe?g|gif|webp|ico|pdf|woff2?|ttf|eot|zip|tar|gz|mp4|webm|wasm)$/i;

/**
 * Resolve the effective `patchIdSkip` mode, honoring an explicit override (such
 * as `LOUPE_PATCH_ID_SKIP=off` passed from the Action/CLI config layer) as an
 * unconditional kill switch that overrides `"on"` and `"shadow"`.
 */
export function resolvePatchIdSkipMode(
  config?: IncrementalConfig,
  envOverride?: string,
): PatchIdSkipMode {
  const rawEnv = envOverride?.trim().toLowerCase();
  if (rawEnv === "off" || rawEnv === "shadow" || rawEnv === "on") {
    return rawEnv;
  }
  return config?.patchIdSkip ?? "shadow";
}

/**
 * Render a canonical single-file unified diff matching the format hashed by
 * `git patch-id --stable`. Returns `undefined` when `file.patch` is absent.
 */
export function formatCanonicalFileDiff(file: DiffFile): string | undefined {
  if (!file.patch) return undefined;
  const oldPath = file.previousPath ?? file.path;
  return `diff --git a/${oldPath} b/${file.path}\n--- a/${oldPath}\n+++ b/${file.path}\n${file.patch}\n`;
}

/**
 * Compute a deterministic 40-char SHA-1 patch ID for a single changed file,
 * matching `git patch-id --stable` semantics on {@link formatCanonicalFileDiff}.
 *
 * Line-number offsets in `@@ -old,count +new,count @@` hunk headers, index
 * headers, and `\ No newline at end of file` markers are ignored, so rebasing
 * a file cleanly onto a moved base produces the exact same patch ID while any
 * real content edit produces a different patch ID.
 *
 * Returns `undefined` when the file has no textual patch or no valid hunk
 * headers (fail open).
 */
export function computeFilePatchId(file: DiffFile): string | undefined {
  if (!file.patch) return undefined;
  const oldPath = file.previousPath ?? file.path;
  const hash = createHash("sha1");
  const feed = (line: string): void => {
    const stripped = line.replace(C_ISSPACE_RE, "");
    if (stripped.length > 0) hash.update(stripped, "utf8");
  };

  feed(`diff --git a/${oldPath} b/${file.path}`);
  feed(`--- a/${oldPath}`);
  feed(`+++ b/${file.path}`);

  let before = 0;
  let after = 0;
  let sawHunk = false;
  for (const rawLine of file.patch.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (before === 0 && after === 0) {
      const m = HUNK_HEADER_RE.exec(line);
      if (m) {
        before = m[2] !== undefined ? Number(m[2]) : 1;
        after = m[4] !== undefined ? Number(m[4]) : 1;
        sawHunk = true;
        continue;
      }
      if (line.startsWith("\\ ")) continue;
      if (!sawHunk) continue;
    } else {
      if (line.startsWith("\\ ")) continue;
      if (line.startsWith("+")) {
        if (after > 0) after -= 1;
      } else if (line.startsWith("-")) {
        if (before > 0) before -= 1;
      } else if (line.startsWith(" ") || line === "") {
        if (before > 0) before -= 1;
        if (after > 0) after -= 1;
      } else {
        const m = HUNK_HEADER_RE.exec(line);
        if (m) {
          before = m[2] !== undefined ? Number(m[2]) : 1;
          after = m[4] !== undefined ? Number(m[4]) : 1;
          sawHunk = true;
          continue;
        }
      }
    }
    feed(line);
  }
  return sawHunk ? hash.digest("hex") : undefined;
}

/**
 * Compute a whitespace- and hunk-location-preserving SHA-256 fingerprint for a
 * single changed file.
 *
 * Unlike `git patch-id --stable`, every character of hunk headers
 * (`@@ -oldStart,oldCount +newStart,newCount @@ <heading>`) and hunk content
 * (spaces, indentation, string-literal whitespace, blank lines, line
 * boundaries, hunk boundaries, and `\ No newline at end of file`) is preserved
 * verbatim. Because the skip guard already blocks skipping whenever the merge
 * base modified the file itself, an untouched base blob keeps identical hunk
 * coordinates across clean rebases while rejecting both whitespace edits
 * (`"admin user"` -> `"adminuser"`, Python indentation) and moving an edit
 * between identical code blocks or functions.
 */
export function computeFileStrictPatchId(file: DiffFile): string | undefined {
  if (!file.patch) return undefined;
  const oldPath = file.previousPath ?? file.path;
  const hash = createHash("sha256");
  hash.update(`diff --git a/${oldPath} b/${file.path}\n`, "utf8");
  if (file.mode) {
    hash.update(`mode ${file.mode}\n`, "utf8");
  }
  hash.update(`--- a/${oldPath}\n`, "utf8");
  hash.update(`+++ b/${file.path}\n`, "utf8");

  let before = 0;
  let after = 0;
  let sawHunk = false;
  for (const rawLine of file.patch.split("\n")) {
    const headerLine = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (before === 0 && after === 0) {
      const m = HUNK_HEADER_RE.exec(headerLine);
      if (m) {
        before = m[2] !== undefined ? Number(m[2]) : 1;
        after = m[4] !== undefined ? Number(m[4]) : 1;
        sawHunk = true;
        hash.update(`\0@@\0${rawLine}\n`, "utf8");
        continue;
      }
      if (!sawHunk) continue;
      if (headerLine.startsWith("\\ ")) {
        hash.update(`${rawLine}\n`, "utf8");
        continue;
      }
    } else {
      if (headerLine.startsWith("\\ ")) {
        hash.update(`${rawLine}\n`, "utf8");
        continue;
      }
      if (rawLine.startsWith("+")) {
        if (after > 0) after -= 1;
      } else if (rawLine.startsWith("-")) {
        if (before > 0) before -= 1;
      } else if (rawLine.startsWith(" ") || rawLine === "") {
        if (before > 0) before -= 1;
        if (after > 0) after -= 1;
      } else {
        const m = HUNK_HEADER_RE.exec(headerLine);
        if (m) {
          before = m[2] !== undefined ? Number(m[2]) : 1;
          after = m[4] !== undefined ? Number(m[4]) : 1;
          sawHunk = true;
          hash.update(`\0@@\0${rawLine}\n`, "utf8");
          continue;
        }
      }
    }
    hash.update(`${rawLine}\n`, "utf8");
  }
  return sawHunk ? hash.digest("hex") : undefined;
}

/**
 * Compute the composite rebase-immune skip fingerprint combining the
 * `git patch-id --stable` prefix with the whitespace-preserving strict
 * fingerprint (`<16-hex-git>.<16-hex-strict>`).
 */
export function computeFileSkipFingerprint(file: DiffFile): string | undefined {
  const gitPatchId = computeFilePatchId(file);
  const strictPatchId = computeFileStrictPatchId(file);
  if (!gitPatchId || !strictPatchId) return undefined;
  return `${gitPatchId.slice(0, PATCH_ID_PREFIX_LEN)}.${strictPatchId.slice(0, PATCH_ID_PREFIX_LEN)}`;
}

/** Compute composite rebase-immune skip fingerprints for all files with patches. */
export function computeFilesPatchIds(
  files: readonly DiffFile[],
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const file of files) {
    const id = computeFileSkipFingerprint(file);
    if (id) out[file.path] = id;
  }
  return out;
}

function compactPatchToken(token: string): string | undefined {
  const m = COMPOSITE_PATCH_TOKEN_RE.exec(token);
  if (!m?.[1] || !m[2]) return undefined;
  return `${m[1].toLowerCase().slice(0, PATCH_ID_PREFIX_LEN)}.${m[2].toLowerCase().slice(0, PATCH_ID_PREFIX_LEN)}`;
}

/**
 * Compare two composite patch fingerprints (`<gitPatchId>.<strictPatchId>`).
 * Both the Git-compatible patch ID and the whitespace-preserving strict
 * fingerprint must match; legacy single-hash values fail open (return `false`).
 */
export function patchIdMatches(
  priorId: string | undefined,
  currentId: string | undefined,
): boolean {
  if (!priorId || !currentId) return false;
  const a = COMPOSITE_PATCH_TOKEN_RE.exec(priorId);
  const b = COMPOSITE_PATCH_TOKEN_RE.exec(currentId);
  if (!a?.[1] || !a[2] || !b?.[1] || !b[2]) {
    return false;
  }
  const gitA = a[1].toLowerCase();
  const gitB = b[1].toLowerCase();
  const gitLen = Math.min(gitA.length, gitB.length);
  if (
    gitLen < PATCH_ID_PREFIX_LEN ||
    gitA.slice(0, gitLen) !== gitB.slice(0, gitLen)
  ) {
    return false;
  }
  const strictA = a[2].toLowerCase();
  const strictB = b[2].toLowerCase();
  const strictLen = Math.min(strictA.length, strictB.length);
  return (
    strictLen >= PATCH_ID_PREFIX_LEN &&
    strictA.slice(0, strictLen) === strictB.slice(0, strictLen)
  );
}

/** Prefix of the per-reviewer persisted patch-id HTML comment marker. */
export function patchesMarkerPrefix(
  reviewerName: string | undefined,
  scope?: string,
  kind: "patches" | "partial-patches" = "patches",
): string {
  const normalizedScope = normalizeCommentScope(scope);
  const key = reviewerName ?? "default";
  const token = normalizedScope ? `${normalizedScope}:${key}` : key;
  return `<!-- loupe:${kind}:${token} `;
}

const persistedPatchPayloadSchema = z
  .object({
    v: z.literal(1),
    b: z
      .string()
      .regex(FULL_SHA_RE)
      .transform((s) => s.toLowerCase())
      .optional(),
    p: z
      .record(
        z.string().min(1),
        z
          .string()
          .regex(PERSISTED_PATCH_VALUE_RE)
          .transform((s) => s.toLowerCase()),
      )
      .refine((rec) => Object.keys(rec).length <= MAX_PERSISTED_PATCH_FILES),
  })
  .strict();

/**
 * Encode a compact, size-bounded `<!-- loupe:patches:<reviewer> ... -->` marker.
 *
 * Entries are sorted deterministically by path and stored as compact
 * `<16-hex-git>.<16-hex-strict>` fingerprints. Any entries that would exceed
 * `maxChars` (default 4,096) or `maxFiles` (default 100) are omitted so
 * comments never bloat; omitted files fail open and are reviewed normally on
 * the next push.
 */
function encodePatchesMarkerWithKind(
  reviewerName: string | undefined,
  state: PersistedPatchState,
  kind: "patches" | "partial-patches",
  opts?: {
    readonly maxChars?: number;
    readonly maxFiles?: number;
    readonly scope?: string;
  },
): string | undefined {
  const maxChars = opts?.maxChars ?? MAX_PATCH_MARKER_CHARS;
  const maxFiles = opts?.maxFiles ?? MAX_PERSISTED_PATCH_FILES;
  const baseSha =
    state.baseSha && FULL_SHA_RE.test(state.baseSha)
      ? state.baseSha.toLowerCase()
      : undefined;
  const entries = Object.entries(state.filePatchIds)
    .map(([path, id]) => {
      const compact = compactPatchToken(id);
      return compact && path.length > 0 ? ([path, compact] as const) : null;
    })
    .filter((entry): entry is readonly [string, string] => entry !== null)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (entries.length === 0) return undefined;

  const prefix = patchesMarkerPrefix(reviewerName, opts?.scope, kind);
  const suffix = " -->";
  const packed: Record<string, string> = {};
  let count = 0;
  let lastValidMarker: string | undefined;

  for (const [path, compactId] of entries) {
    if (count >= maxFiles) break;
    packed[path] = compactId;
    const payload = {
      v: 1 as const,
      ...(baseSha ? { b: baseSha } : {}),
      p: packed,
    };
    const serialized = `${prefix}${JSON.stringify(payload).replace(/-->/g, "--\\u003e")}${suffix}`;
    if (serialized.length > maxChars) {
      delete packed[path];
      break;
    }
    lastValidMarker = serialized;
    count += 1;
  }

  return lastValidMarker;
}

export function encodePatchesMarker(
  reviewerName: string | undefined,
  state: PersistedPatchState,
  opts?: {
    readonly maxChars?: number;
    readonly maxFiles?: number;
    readonly scope?: string;
  },
): string | undefined {
  return encodePatchesMarkerWithKind(reviewerName, state, "patches", opts);
}

/**
 * Encode a compact, size-bounded `<!-- loupe:partial-patches:<reviewer> ... -->`
 * marker recording ONLY the non-truncated, cleanly-covered files from a
 * turn-capped (`truncatedLegs`) review so the next push can skip already-covered
 * shards while retrying truncated files. Kept distinct from `loupe:patches:` so
 * generic degraded comments never leak full-baseline patch markers.
 */
export function encodePartialPatchesMarker(
  reviewerName: string | undefined,
  state: PersistedPatchState,
  opts?: {
    readonly maxChars?: number;
    readonly maxFiles?: number;
    readonly scope?: string;
  },
): string | undefined {
  return encodePatchesMarkerWithKind(
    reviewerName,
    state,
    "partial-patches",
    opts,
  );
}

function parseLastPatchesMarkerWithKind(
  body: string | null | undefined,
  reviewerName: string | undefined,
  kind: "patches" | "partial-patches",
  scope?: string,
): PersistedPatchState | undefined {
  if (!body) return undefined;
  const prefix = patchesMarkerPrefix(reviewerName, scope, kind);
  const suffix = " -->";
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = (lines[i] ?? "").trim();
    if (!trimmed.startsWith(prefix) || !trimmed.endsWith(suffix)) continue;
    const rawJson = trimmed.slice(
      prefix.length,
      trimmed.length - suffix.length,
    );
    try {
      const parsed = persistedPatchPayloadSchema.safeParse(JSON.parse(rawJson));
      if (!parsed.success) continue;
      return {
        ...(parsed.data.b ? { baseSha: parsed.data.b } : {}),
        filePatchIds: parsed.data.p,
      };
    } catch {
      continue;
    }
  }
  return undefined;
}

/**
 * Parse the last standalone `<!-- loupe:patches:<reviewer> ... -->` marker
 * line from a comment body. Ignores inline quotes and malformed payloads.
 */
export function parseLastPatchesMarker(
  body: string | null | undefined,
  reviewerName: string | undefined,
  scope?: string,
): PersistedPatchState | undefined {
  return parseLastPatchesMarkerWithKind(body, reviewerName, "patches", scope);
}

/**
 * Parse the last standalone `<!-- loupe:partial-patches:<reviewer> ... -->`
 * marker line from a turn-capped degraded summary comment.
 */
export function parseLastPartialPatchesMarker(
  body: string | null | undefined,
  reviewerName: string | undefined,
  scope?: string,
): PersistedPatchState | undefined {
  return parseLastPatchesMarkerWithKind(
    body,
    reviewerName,
    "partial-patches",
    scope,
  );
}

type AstNode = {
  readonly type: string;
  readonly [key: string]: unknown;
};

function isAstNode(value: unknown): value is AstNode {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { type?: unknown }).type === "string"
  );
}

function stringLiteralValue(node: unknown): string | undefined {
  if (!isAstNode(node)) return undefined;
  if (node.type === "Literal" && typeof node["value"] === "string") {
    return node["value"];
  }
  if (
    node.type === "TemplateLiteral" &&
    Array.isArray(node["expressions"]) &&
    node["expressions"].length === 0 &&
    Array.isArray(node["quasis"]) &&
    node["quasis"].length === 1
  ) {
    const quasi = node["quasis"][0] as AstNode | undefined;
    const val = quasi?.["value"] as { cooked?: unknown } | undefined;
    if (typeof val?.cooked === "string") return val.cooked;
  }
  return undefined;
}

type WorkdirReadResult =
  | { readonly status: "ok"; readonly text: string }
  | { readonly status: "missing" }
  | { readonly status: "unreadable" };

function readWorkdirFileStatus(
  workdir: string,
  repoPath: string,
): WorkdirReadResult {
  const root = resolve(workdir);
  const abs = resolve(root, repoPath);
  if (
    abs !== root &&
    !abs.startsWith(`${root}/`) &&
    !abs.startsWith(`${root}\\`)
  ) {
    return { status: "unreadable" };
  }
  try {
    const st = statSync(abs);
    if (!st.isFile() || st.size > MAX_DEPENDENCY_FILE_BYTES) {
      return { status: "unreadable" };
    }
    return { status: "ok", text: readFileSync(abs, "utf8") };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { status: "missing" };
    }
    return { status: "unreadable" };
  }
}

function readWorkdirFile(workdir: string, repoPath: string): string | null {
  const res = readWorkdirFileStatus(workdir, repoPath);
  return res.status === "ok" ? res.text : null;
}

function joinRepoPath(baseDir: string, rel: string): string | undefined {
  const cleanRel = rel.replace(/\\/g, "/");
  if (!cleanRel || cleanRel.startsWith("/")) return undefined;
  const normalizedBase =
    !baseDir || baseDir === "." ? "" : baseDir.replace(/\\/g, "/");
  const joined = posix.normalize(
    normalizedBase ? posix.join(normalizedBase, cleanRel) : cleanRel,
  );
  if (joined === "." || joined === "") return "";
  if (joined.startsWith("..") || joined.startsWith("/")) return undefined;
  return joined.replace(/^\.\//, "");
}

function expandTsJsRepoTarget(
  workdir: string,
  repoTarget: string,
): {
  readonly existing: readonly string[];
  readonly candidates: readonly string[];
} {
  const joined = posix.normalize(repoTarget.replace(/\\/g, "/"));
  if (
    !joined ||
    joined === "." ||
    joined.startsWith("..") ||
    joined.startsWith("/")
  ) {
    return { existing: [], candidates: [] };
  }

  const candidates: string[] = [];
  const seen = new Set<string>();
  const add = (p: string): void => {
    const clean = p.replace(/^\.\//, "");
    if (!clean || clean.startsWith("..") || seen.has(clean)) return;
    seen.add(clean);
    candidates.push(clean);
  };

  const ext = posix.extname(joined).toLowerCase();
  const mappedExts = ESM_JS_TO_TS_EXTS[ext];
  if (mappedExts) {
    const stem = joined.slice(0, -ext.length);
    for (const replacement of mappedExts) {
      add(`${stem}${replacement}`);
    }
    add(joined);
  } else if (ext && (TS_JS_RESOLVE_EXTS as readonly string[]).includes(ext)) {
    add(joined);
  } else {
    if (ext) add(joined);
    for (const candidateExt of TS_JS_RESOLVE_EXTS) {
      add(`${joined}${candidateExt}`);
    }
    for (const candidateExt of TS_JS_RESOLVE_EXTS) {
      add(`${joined}/index${candidateExt}`);
    }
  }

  const root = resolve(workdir);
  const existing: string[] = [];
  for (const candidate of candidates) {
    const abs = resolve(root, candidate);
    if (
      abs !== root &&
      !abs.startsWith(`${root}/`) &&
      !abs.startsWith(`${root}\\`)
    ) {
      continue;
    }
    if (existsSync(abs)) {
      try {
        if (statSync(abs).isFile()) existing.push(candidate);
      } catch {
        // Ignore transient stat error.
      }
    }
  }
  return { existing, candidates };
}

function resolveRelativeTsJsSpecifiers(
  workdir: string,
  fromRepoPath: string,
  specifier: string,
): {
  readonly existing: readonly string[];
  readonly candidates: readonly string[];
} {
  const fromDir = posix.dirname(fromRepoPath);
  const joined = joinRepoPath(fromDir === "." ? "" : fromDir, specifier);
  if (!joined) return { existing: [], candidates: [] };
  return expandTsJsRepoTarget(workdir, joined);
}

const MAX_TSCONFIG_EXTENDS_DEPTH = 16;

type TsConfigPathTarget = {
  readonly template: string;
  readonly configDirAnchored: boolean;
};

type TsConfigPathRule = {
  readonly pattern: string;
  readonly targets: readonly TsConfigPathTarget[];
  readonly pathsBaseDir: string;
  readonly leafConfigDir: string;
};

type ResolvedTsConfig =
  | { readonly status: "none" }
  | { readonly status: "invalid" }
  | {
      readonly status: "ok";
      readonly baseUrlDir?: string;
      readonly paths: readonly TsConfigPathRule[];
      readonly configFiles: readonly string[];
    };

type ResolvedPackageImports =
  | { readonly status: "none" }
  | { readonly status: "invalid" }
  | {
      readonly status: "ok";
      readonly pkgDir: string;
      readonly configFile: string;
      readonly imports: Readonly<Record<string, unknown>>;
    };

type TsJsResolutionCache = {
  readonly tsconfigByDir: Map<string, ResolvedTsConfig>;
  readonly pkgImportsByDir: Map<string, ResolvedPackageImports>;
};

function createTsJsResolutionCache(): TsJsResolutionCache {
  return {
    tsconfigByDir: new Map(),
    pkgImportsByDir: new Map(),
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Strip JSONC `//` line comments, `/* * /` block comments, and trailing commas
 * outside string literals. Returns `null` on unclosed strings or block comments
 * so malformed `tsconfig.json` files fail open instead of parsing loosely.
 */
function stripJsoncCommentsAndTrailingCommas(raw: string): string | null {
  const src = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  const noComments: string[] = [];
  const n = src.length;
  let i = 0;
  while (i < n) {
    const ch = src.charAt(i);
    const next = src.charAt(i + 1);
    if (ch === '"') {
      noComments.push(ch);
      i += 1;
      let closed = false;
      while (i < n) {
        const c = src.charAt(i);
        noComments.push(c);
        if (c === "\\") {
          if (i + 1 >= n) return null;
          noComments.push(src.charAt(i + 1));
          i += 2;
          continue;
        }
        i += 1;
        if (c === '"') {
          closed = true;
          break;
        }
      }
      if (!closed) return null;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && src.charAt(i) !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      let closed = false;
      while (i < n) {
        if (src.charAt(i) === "*" && src.charAt(i + 1) === "/") {
          i += 2;
          closed = true;
          break;
        }
        if (src.charAt(i) === "\n") noComments.push("\n");
        i += 1;
      }
      if (!closed) return null;
      continue;
    }
    noComments.push(ch);
    i += 1;
  }

  const stripped = noComments.join("");
  const out: string[] = [];
  const m = stripped.length;
  let j = 0;
  while (j < m) {
    const ch = stripped.charAt(j);
    if (ch === '"') {
      out.push(ch);
      j += 1;
      while (j < m) {
        const c = stripped.charAt(j);
        out.push(c);
        if (c === "\\" && j + 1 < m) {
          out.push(stripped.charAt(j + 1));
          j += 2;
          continue;
        }
        j += 1;
        if (c === '"') break;
      }
      continue;
    }
    if (ch === ",") {
      let k = j + 1;
      while (k < m && /\s/.test(stripped.charAt(k))) k += 1;
      if (k < m && (stripped.charAt(k) === "}" || stripped.charAt(k) === "]")) {
        j += 1;
        continue;
      }
    }
    out.push(ch);
    j += 1;
  }
  return out.join("");
}

function resolveConfigDirPath(
  configDir: string,
  leafConfigDir: string,
  rawPath: string,
): string | undefined {
  const clean = rawPath.replace(/\\/g, "/");
  if (clean === "${configDir}") return leafConfigDir;
  if (clean.startsWith("${configDir}/")) {
    return joinRepoPath(leafConfigDir, clean.slice("${configDir}/".length));
  }
  return joinRepoPath(configDir, clean);
}

function resolveExistingTsConfigExtends(
  workdir: string,
  configDir: string,
  leafConfigDir: string,
  rawExtends: string,
):
  | { readonly status: "found"; readonly repoPath: string }
  | { readonly status: "external" }
  | { readonly status: "invalid" } {
  const clean = rawExtends.replace(/\\/g, "/").trim();
  if (!clean) return { status: "invalid" };
  const isLocal =
    clean.startsWith("./") ||
    clean.startsWith("../") ||
    clean === "." ||
    clean === ".." ||
    clean.startsWith("${configDir}");
  if (!isLocal) {
    return { status: "external" };
  }
  const base = resolveConfigDirPath(configDir, leafConfigDir, clean);
  if (base === undefined) return { status: "invalid" };
  const candidates = base.endsWith(".json")
    ? [base]
    : base === ""
      ? ["tsconfig.json"]
      : [`${base}.json`, `${base}/tsconfig.json`, base];
  for (const cand of candidates) {
    const res = readWorkdirFileStatus(workdir, cand);
    if (res.status === "ok") return { status: "found", repoPath: cand };
    if (res.status === "unreadable") return { status: "invalid" };
  }
  return { status: "invalid" };
}

function loadTsConfigFile(
  workdir: string,
  configRepoPath: string,
  leafConfigDir: string,
  visited: ReadonlySet<string>,
  depth: number,
  includeReferences: boolean,
): ResolvedTsConfig {
  if (depth > MAX_TSCONFIG_EXTENDS_DEPTH || visited.has(configRepoPath)) {
    return { status: "invalid" };
  }
  const readRes = readWorkdirFileStatus(workdir, configRepoPath);
  if (readRes.status !== "ok") return { status: "invalid" };

  const jsonText = stripJsoncCommentsAndTrailingCommas(readRes.text);
  if (jsonText === null) return { status: "invalid" };

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return { status: "invalid" };
  }
  if (!isPlainRecord(parsed)) return { status: "invalid" };

  const rawDir = posix.dirname(configRepoPath);
  const configDir = rawDir === "." ? "" : rawDir;
  const nextVisited = new Set(visited);
  nextVisited.add(configRepoPath);

  let inheritedBaseUrlDir: string | undefined;
  let inheritedPaths: readonly TsConfigPathRule[] = [];
  const loadedConfigFiles = new Set<string>([configRepoPath]);

  if (parsed["extends"] !== undefined) {
    const extList =
      typeof parsed["extends"] === "string"
        ? [parsed["extends"]]
        : Array.isArray(parsed["extends"])
          ? parsed["extends"]
          : null;
    if (extList === null) return { status: "invalid" };
    for (const entry of extList) {
      if (typeof entry !== "string") return { status: "invalid" };
      const target = resolveExistingTsConfigExtends(
        workdir,
        configDir,
        leafConfigDir,
        entry,
      );
      if (target.status === "invalid") return { status: "invalid" };
      if (target.status === "external") continue;
      const parent = loadTsConfigFile(
        workdir,
        target.repoPath,
        leafConfigDir,
        nextVisited,
        depth + 1,
        false,
      );
      if (parent.status === "invalid") return { status: "invalid" };
      if (parent.status === "ok") {
        for (const cfg of parent.configFiles) loadedConfigFiles.add(cfg);
        if (parent.baseUrlDir !== undefined) {
          inheritedBaseUrlDir = parent.baseUrlDir;
        }
        if (parent.paths.length > 0) {
          inheritedPaths = parent.paths;
        }
      }
    }
  }

  let ownBaseUrlDir: string | undefined;
  let ownPaths: TsConfigPathRule[] | undefined;

  if (parsed["compilerOptions"] !== undefined) {
    if (!isPlainRecord(parsed["compilerOptions"])) {
      return { status: "invalid" };
    }
    const co = parsed["compilerOptions"];
    if (co["baseUrl"] !== undefined) {
      if (typeof co["baseUrl"] !== "string") return { status: "invalid" };
      const resolvedBaseUrl = resolveConfigDirPath(
        configDir,
        leafConfigDir,
        co["baseUrl"],
      );
      if (resolvedBaseUrl === undefined) return { status: "invalid" };
      ownBaseUrlDir = resolvedBaseUrl;
    }
    if (co["paths"] !== undefined) {
      if (!isPlainRecord(co["paths"])) return { status: "invalid" };
      ownPaths = [];
      for (const [pattern, rawTargets] of Object.entries(co["paths"])) {
        if (!Array.isArray(rawTargets)) return { status: "invalid" };
        const targets: TsConfigPathTarget[] = [];
        for (const t of rawTargets) {
          if (typeof t !== "string") return { status: "invalid" };
          const clean = t.replace(/\\/g, "/");
          if (clean === "${configDir}") {
            targets.push({ template: ".", configDirAnchored: true });
          } else if (clean.startsWith("${configDir}/")) {
            targets.push({
              template: clean.slice("${configDir}/".length),
              configDirAnchored: true,
            });
          } else {
            targets.push({ template: clean, configDirAnchored: false });
          }
        }
        ownPaths.push({
          pattern,
          targets,
          pathsBaseDir: configDir,
          leafConfigDir,
        });
      }
    }
  }

  let effectiveBaseUrlDir = ownBaseUrlDir ?? inheritedBaseUrlDir;
  let effectivePaths: readonly TsConfigPathRule[] = ownPaths ?? inheritedPaths;

  // Solution-style root tsconfig (`"files": [], "references": [{ "path": "./tsconfig.app.json" }]`)
  if (
    includeReferences &&
    effectivePaths.length === 0 &&
    effectiveBaseUrlDir === undefined &&
    Array.isArray(parsed["references"]) &&
    parsed["references"].length > 0
  ) {
    const refPaths: TsConfigPathRule[] = [];
    for (const refEntry of parsed["references"]) {
      if (!isPlainRecord(refEntry) || typeof refEntry["path"] !== "string") {
        continue;
      }
      const refTarget = resolveExistingTsConfigExtends(
        workdir,
        configDir,
        leafConfigDir,
        refEntry["path"].startsWith(".") ||
          refEntry["path"].startsWith("${configDir}")
          ? refEntry["path"]
          : `./${refEntry["path"]}`,
      );
      if (refTarget.status !== "found") continue;
      const refDirRaw = posix.dirname(refTarget.repoPath);
      const refDir = refDirRaw === "." ? "" : refDirRaw;
      const refLoaded = loadTsConfigFile(
        workdir,
        refTarget.repoPath,
        refDir,
        nextVisited,
        depth + 1,
        false,
      );
      if (refLoaded.status === "invalid") return { status: "invalid" };
      if (refLoaded.status === "ok") {
        for (const cfg of refLoaded.configFiles) loadedConfigFiles.add(cfg);
        if (
          effectiveBaseUrlDir === undefined &&
          refLoaded.baseUrlDir !== undefined
        ) {
          effectiveBaseUrlDir = refLoaded.baseUrlDir;
        }
        refPaths.push(...refLoaded.paths);
      }
    }
    if (refPaths.length > 0) {
      effectivePaths = refPaths;
    }
  }

  return {
    status: "ok",
    ...(effectiveBaseUrlDir !== undefined
      ? { baseUrlDir: effectiveBaseUrlDir }
      : {}),
    paths: effectivePaths,
    configFiles: [...loadedConfigFiles],
  };
}

function ancestorDirs(filePath: string): readonly string[] {
  const dirs: string[] = [];
  let cur = posix.dirname(filePath.replace(/\\/g, "/"));
  if (cur === ".") cur = "";
  for (;;) {
    dirs.push(cur);
    if (!cur) break;
    const parent = posix.dirname(cur);
    cur = parent === "." || parent === cur ? "" : parent;
  }
  return dirs;
}

function loadTsConfigForFile(
  workdir: string,
  filePath: string,
  cache: TsJsResolutionCache,
): ResolvedTsConfig {
  const startDirRaw = posix.dirname(filePath.replace(/\\/g, "/"));
  const startDir = startDirRaw === "." ? "" : startDirRaw;
  const cached = cache.tsconfigByDir.get(startDir);
  if (cached) return cached;

  const dirs = ancestorDirs(filePath);
  for (const dir of dirs) {
    for (const filename of ["tsconfig.json", "jsconfig.json"]) {
      const candidate = dir ? `${dir}/${filename}` : filename;
      const st = readWorkdirFileStatus(workdir, candidate);
      if (st.status === "missing") continue;
      const loaded =
        st.status === "unreadable"
          ? ({ status: "invalid" } as const)
          : loadTsConfigFile(workdir, candidate, dir, new Set(), 0, true);
      cache.tsconfigByDir.set(startDir, loaded);
      return loaded;
    }
  }

  const none: ResolvedTsConfig = { status: "none" };
  cache.tsconfigByDir.set(startDir, none);
  return none;
}

function loadNearestPackageImportsForFile(
  workdir: string,
  filePath: string,
  cache: TsJsResolutionCache,
): ResolvedPackageImports {
  const startDirRaw = posix.dirname(filePath.replace(/\\/g, "/"));
  const startDir = startDirRaw === "." ? "" : startDirRaw;
  const cached = cache.pkgImportsByDir.get(startDir);
  if (cached) return cached;

  const dirs = ancestorDirs(filePath);
  for (const dir of dirs) {
    const candidate = dir ? `${dir}/package.json` : "package.json";
    const st = readWorkdirFileStatus(workdir, candidate);
    if (st.status === "missing") continue;
    if (st.status === "unreadable") {
      const invalid: ResolvedPackageImports = { status: "invalid" };
      cache.pkgImportsByDir.set(startDir, invalid);
      return invalid;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(st.text);
    } catch {
      const invalid: ResolvedPackageImports = { status: "invalid" };
      cache.pkgImportsByDir.set(startDir, invalid);
      return invalid;
    }
    if (!isPlainRecord(parsed)) {
      const invalid: ResolvedPackageImports = { status: "invalid" };
      cache.pkgImportsByDir.set(startDir, invalid);
      return invalid;
    }
    const rawImports = parsed["imports"];
    if (rawImports !== undefined && !isPlainRecord(rawImports)) {
      const invalid: ResolvedPackageImports = { status: "invalid" };
      cache.pkgImportsByDir.set(startDir, invalid);
      return invalid;
    }
    const ok: ResolvedPackageImports = {
      status: "ok",
      pkgDir: dir,
      configFile: candidate,
      imports: rawImports ?? {},
    };
    cache.pkgImportsByDir.set(startDir, ok);
    return ok;
  }

  const none: ResolvedPackageImports = { status: "none" };
  cache.pkgImportsByDir.set(startDir, none);
  return none;
}

function matchWildcardPattern(
  pattern: string,
  specifier: string,
):
  | {
      readonly matched: true;
      readonly star: string;
      readonly prefixLen: number;
    }
  | { readonly matched: false } {
  const starIdx = pattern.indexOf("*");
  if (starIdx < 0) {
    return pattern === specifier
      ? { matched: true, star: "", prefixLen: pattern.length }
      : { matched: false };
  }
  if (pattern.indexOf("*", starIdx + 1) >= 0) {
    return { matched: false };
  }
  const prefix = pattern.slice(0, starIdx);
  const suffix = pattern.slice(starIdx + 1);
  if (
    specifier.length >= prefix.length + suffix.length &&
    specifier.startsWith(prefix) &&
    specifier.endsWith(suffix)
  ) {
    const star = specifier.slice(
      prefix.length,
      suffix.length > 0 ? specifier.length - suffix.length : undefined,
    );
    return { matched: true, star, prefixLen: prefix.length };
  }
  return { matched: false };
}

function resolveTsConfigPathAlias(
  workdir: string,
  config: Extract<ResolvedTsConfig, { readonly status: "ok" }>,
  specifier: string,
): {
  readonly matched: boolean;
  readonly existing: readonly string[];
  readonly candidates: readonly string[];
} {
  if (config.paths.length === 0) {
    return { matched: false, existing: [], candidates: [] };
  }

  const exactMatches: Array<{
    readonly rule: TsConfigPathRule;
    readonly star: string;
  }> = [];
  const wildcardMatches: Array<{
    readonly rule: TsConfigPathRule;
    readonly star: string;
    readonly prefixLen: number;
  }> = [];

  for (const rule of config.paths) {
    const m = matchWildcardPattern(rule.pattern, specifier);
    if (!m.matched) continue;
    if (!rule.pattern.includes("*")) {
      exactMatches.push({ rule, star: "" });
    } else {
      wildcardMatches.push({ rule, star: m.star, prefixLen: m.prefixLen });
    }
  }

  let selected: Array<{
    readonly rule: TsConfigPathRule;
    readonly star: string;
  }>;
  if (exactMatches.length > 0) {
    selected = exactMatches;
  } else if (wildcardMatches.length > 0) {
    let bestPrefixLen = -1;
    for (const m of wildcardMatches) {
      if (m.prefixLen > bestPrefixLen) bestPrefixLen = m.prefixLen;
    }
    selected = wildcardMatches
      .filter((m) => m.prefixLen === bestPrefixLen)
      .map(({ rule, star }) => ({ rule, star }));
  } else {
    return { matched: false, existing: [], candidates: [] };
  }

  const existing: string[] = [];
  const candidates: string[] = [];
  const seenExisting = new Set<string>();
  const seenCandidates = new Set<string>();

  for (const { rule, star } of selected) {
    const hasWildcard = rule.pattern.includes("*");
    for (const target of rule.targets) {
      const substituted = hasWildcard
        ? target.template.replace("*", star)
        : target.template;
      const baseDirs = target.configDirAnchored
        ? [rule.leafConfigDir]
        : config.baseUrlDir !== undefined &&
            config.baseUrlDir !== rule.pathsBaseDir
          ? [config.baseUrlDir, rule.pathsBaseDir]
          : [config.baseUrlDir ?? rule.pathsBaseDir];
      for (const baseDir of baseDirs) {
        const repoPath = joinRepoPath(baseDir, substituted);
        if (!repoPath) continue;
        const expanded = expandTsJsRepoTarget(workdir, repoPath);
        for (const c of expanded.candidates) {
          if (!seenCandidates.has(c)) {
            seenCandidates.add(c);
            candidates.push(c);
          }
        }
        for (const e of expanded.existing) {
          if (!seenExisting.has(e)) {
            seenExisting.add(e);
            existing.push(e);
          }
        }
      }
    }
  }

  return { matched: true, existing, candidates };
}

function collectPackageImportStrings(value: unknown, out: string[]): void {
  if (typeof value === "string") {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectPackageImportStrings(item, out);
    }
    return;
  }
  if (isPlainRecord(value)) {
    for (const nested of Object.values(value)) {
      collectPackageImportStrings(nested, out);
    }
  }
}

function resolvePackageSubpathImport(
  pkgImports: Readonly<Record<string, unknown>>,
  specifier: string,
): { readonly matched: boolean; readonly targets: readonly string[] } {
  const exact = Object.prototype.hasOwnProperty.call(pkgImports, specifier)
    ? pkgImports[specifier]
    : undefined;
  if (exact !== undefined) {
    const rawTargets: string[] = [];
    collectPackageImportStrings(exact, rawTargets);
    return { matched: rawTargets.length > 0, targets: rawTargets };
  }

  let bestPrefixLen = -1;
  let bestMatches: Array<{ readonly value: unknown; readonly star: string }> =
    [];
  for (const [pattern, value] of Object.entries(pkgImports)) {
    if (!pattern.includes("*")) continue;
    const m = matchWildcardPattern(pattern, specifier);
    if (!m.matched) continue;
    if (m.prefixLen > bestPrefixLen) {
      bestPrefixLen = m.prefixLen;
      bestMatches = [{ value, star: m.star }];
    } else if (m.prefixLen === bestPrefixLen) {
      bestMatches.push({ value, star: m.star });
    }
  }
  if (bestMatches.length === 0) {
    return { matched: false, targets: [] };
  }

  const targets: string[] = [];
  const seen = new Set<string>();
  for (const { value, star } of bestMatches) {
    const rawTargets: string[] = [];
    collectPackageImportStrings(value, rawTargets);
    for (const raw of rawTargets) {
      const substituted = raw.replaceAll("*", star);
      if (!seen.has(substituted)) {
        seen.add(substituted);
        targets.push(substituted);
      }
    }
  }
  return { matched: targets.length > 0, targets };
}

function collectTsJsSpecifiers(
  filePath: string,
  source: string,
  reexportsOnly = false,
): { readonly ok: boolean; readonly specifiers: readonly string[] } {
  const parsed = parseSync(filePath, source);
  if (parsed.errors.length > 0) {
    return { ok: false, specifiers: [] };
  }
  const specifiers: string[] = [];
  const seen = new Set<string>();
  const record = (spec: string | undefined): void => {
    if (!spec || seen.has(spec)) return;
    seen.add(spec);
    specifiers.push(spec);
  };

  for (const stmt of parsed.program.body) {
    if (stmt.type === "ExportNamedDeclaration" && stmt.source?.value) {
      record(stmt.source.value);
    } else if (stmt.type === "ExportAllDeclaration" && stmt.source?.value) {
      record(stmt.source.value);
    } else if (!reexportsOnly && stmt.type === "ImportDeclaration") {
      record(stmt.source.value);
    } else if (!reexportsOnly && stmt.type === "TSImportEqualsDeclaration") {
      const ref = (stmt as unknown as AstNode)["moduleReference"];
      if (isAstNode(ref) && ref.type === "TSExternalModuleReference") {
        record(stringLiteralValue(ref["expression"]));
      }
    }
  }

  if (!reexportsOnly) {
    const visit = (node: AstNode): void => {
      if (node.type === "ImportExpression") {
        record(stringLiteralValue(node["source"]));
      } else if (node.type === "CallExpression") {
        const callee = node["callee"];
        const args = node["arguments"];
        if (
          isAstNode(callee) &&
          callee.type === "Identifier" &&
          callee["name"] === "require" &&
          Array.isArray(args) &&
          args.length === 1
        ) {
          record(stringLiteralValue(args[0]));
        }
      }
      const keys = visitorKeys[node.type];
      if (!keys) return;
      for (const key of keys) {
        const child = node[key];
        if (Array.isArray(child)) {
          for (const elem of child) {
            if (isAstNode(elem)) visit(elem);
          }
        } else if (isAstNode(child)) {
          visit(child);
        }
      }
    };
    visit(parsed.program as unknown as AstNode);
  }

  return { ok: true, specifiers };
}

export type ExtractedDependencies = {
  readonly ok: boolean;
  readonly resolvedPaths: ReadonlySet<string>;
  readonly nonRelativeSpecifiers: readonly string[];
  readonly resolvedDirs?: ReadonlySet<string>;
  readonly sameDirCoupled?: boolean;
};

function findGoModule(
  workdir: string,
  filePath: string,
): { readonly modulePath: string; readonly moduleDir: string } | undefined {
  let dir = posix.dirname(filePath);
  for (let depth = 0; depth < 32; depth += 1) {
    const modFile = dir === "." ? "go.mod" : `${dir}/go.mod`;
    const content = readWorkdirFile(workdir, modFile);
    if (content !== null) {
      const lineMatch = /^\s*module\s+(.+)$/m.exec(content);
      const rawModule = lineMatch?.[1]?.replace(/\/\/.*$/, "").trim() ?? "";
      const modulePath = rawModule
        .replace(/^"(.+)"$/, "$1")
        .replace(/\/+$/, "");
      if (modulePath) {
        return {
          modulePath,
          moduleDir: dir === "." ? "" : dir,
        };
      }
      return undefined;
    }
    if (dir === "." || dir === "/" || dir === "") break;
    const parent = posix.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

/**
 * Replace Rust comments and string/byte/char literals with spaces while
 * preserving newlines and handling nested block comments and raw strings
 * (`r#"..."#`, `br#"..."#`, `cr#"..."#`). Returns `null` on an unclosed comment
 * or string literal so callers can fail open.
 */
function stripRustCommentsAndStrings(source: string): string | null {
  const out: string[] = [];
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    if (ch === undefined) break;
    const next = source[i + 1];
    // Line comment `//...`
    if (ch === "/" && next === "/") {
      out.push(" ");
      i += 2;
      while (i < n && source[i] !== "\n") i += 1;
      continue;
    }
    // Nested block comment `/* ... */`
    if (ch === "/" && next === "*") {
      let depth = 1;
      out.push(" ");
      i += 2;
      while (i < n && depth > 0) {
        if (source[i] === "/" && source[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (source[i] === "*" && source[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          if (source[i] === "\n") out.push("\n");
          i += 1;
        }
      }
      if (depth !== 0) return null;
      continue;
    }
    // Raw string (`r"..."`, `r#"..."#`, `br#"..."#`, `cr#"..."#`) or byte/C string (`b"..."`, `c"..."`).
    const prev = i > 0 ? source[i - 1] : undefined;
    const atWordBoundary = !prev || !/[A-Za-z0-9_]/.test(prev);
    if (atWordBoundary) {
      let rIdx = -1;
      if (ch === "r") {
        rIdx = i;
      } else if ((ch === "b" || ch === "c") && next === "r") {
        rIdx = i + 1;
      }
      if (rIdx >= 0) {
        let hashes = 0;
        let j = rIdx + 1;
        while (j < n && source[j] === "#") {
          hashes += 1;
          j += 1;
        }
        if (j < n && source[j] === '"') {
          out.push(" ");
          j += 1;
          let closed = false;
          while (j < n) {
            if (source[j] === '"') {
              let k = j + 1;
              let matched = 0;
              while (matched < hashes && k < n && source[k] === "#") {
                matched += 1;
                k += 1;
              }
              if (matched === hashes) {
                j = k;
                closed = true;
                break;
              }
            }
            if (source[j] === "\n") out.push("\n");
            j += 1;
          }
          if (!closed) return null;
          i = j;
          continue;
        }
      }
      if ((ch === "b" || ch === "c") && next === '"') {
        out.push(" ");
        i += 2;
        let closed = false;
        while (i < n) {
          if (source[i] === "\\") {
            i += 2;
            continue;
          }
          if (source[i] === '"') {
            i += 1;
            closed = true;
            break;
          }
          if (source[i] === "\n") out.push("\n");
          i += 1;
        }
        if (!closed) return null;
        continue;
      }
    }
    // Normal string literal `"..."`
    if (ch === '"') {
      out.push(" ");
      i += 1;
      let closed = false;
      while (i < n) {
        if (source[i] === "\\") {
          i += 2;
          continue;
        }
        if (source[i] === '"') {
          i += 1;
          closed = true;
          break;
        }
        if (source[i] === "\n") out.push("\n");
        i += 1;
      }
      if (!closed) return null;
      continue;
    }
    // Char literal `'x'` or `'\''` (do not consume Rust lifetimes like `'a`).
    if (ch === "'") {
      if (next === "\\") {
        let j = i + 3;
        while (j < n && source[j] !== "'" && source[j] !== "\n") j += 1;
        if (j < n && source[j] === "'") {
          out.push(" ");
          i = j + 1;
          continue;
        }
      } else if (next && next !== "\n" && source[i + 2] === "'") {
        out.push(" ");
        i += 3;
        continue;
      }
    }
    out.push(ch);
    i += 1;
  }
  return out.join("");
}

type GleamExternalDep = {
  readonly target: "erlang" | "javascript";
  readonly specifier: string;
};

type ParsedGleamSource =
  | {
      readonly ok: true;
      readonly imports: readonly string[];
      readonly externals: readonly GleamExternalDep[];
    }
  | { readonly ok: false };

const GLEAM_MODULE_PATH_RE = /^[a-z][a-z0-9_]*(?:\/[a-z][a-z0-9_]*)*$/;
const GLEAM_IDENT_RE = /^[a-z_][a-z0-9_]*$/;

function parseGleamSourceDependencies(source: string): ParsedGleamSource {
  const n = source.length;
  const strippedChars: string[] = [];
  const externals: GleamExternalDep[] = [];

  const skipWsAndComments = (start: number): number => {
    let idx = start;
    while (idx < n) {
      const ch = source[idx];
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
        idx += 1;
        continue;
      }
      if (ch === "/" && source[idx + 1] === "/") {
        idx += 2;
        while (idx < n && source[idx] !== "\n") idx += 1;
        continue;
      }
      break;
    }
    return idx;
  };

  const readGleamString = (
    start: number,
  ): { readonly value: string; readonly end: number } | null => {
    if (source[start] !== '"') return null;
    let idx = start + 1;
    let out = "";
    while (idx < n) {
      const ch = source[idx];
      if (ch === "\\") {
        if (idx + 1 >= n) return null;
        const escaped = source[idx + 1] ?? "";
        if (escaped === "n") {
          out += "\n";
          idx += 2;
          continue;
        }
        if (escaped === "r") {
          out += "\r";
          idx += 2;
          continue;
        }
        if (escaped === "t") {
          out += "\t";
          idx += 2;
          continue;
        }
        if (escaped === "f") {
          out += "\f";
          idx += 2;
          continue;
        }
        if (escaped === "\\" || escaped === '"') {
          out += escaped;
          idx += 2;
          continue;
        }
        if (escaped === "u" && source[idx + 2] === "{") {
          const hexStart = idx + 3;
          let hexEnd = hexStart;
          while (
            hexEnd < n &&
            hexEnd - hexStart < 6 &&
            /[0-9a-fA-F]/.test(source[hexEnd] ?? "")
          ) {
            hexEnd += 1;
          }
          const hexLen = hexEnd - hexStart;
          if (hexLen < 1 || hexLen > 6 || source[hexEnd] !== "}") {
            return null;
          }
          const cp = Number.parseInt(source.slice(hexStart, hexEnd), 16);
          if (
            !Number.isFinite(cp) ||
            cp < 0 ||
            cp > 0x10ffff ||
            (cp >= 0xd800 && cp <= 0xdfff)
          ) {
            return null;
          }
          out += String.fromCodePoint(cp);
          idx = hexEnd + 1;
          continue;
        }
        return null;
      }
      if (ch === '"') {
        return { value: out, end: idx + 1 };
      }
      out += ch;
      idx += 1;
    }
    return null;
  };

  // Single-pass scan: strip `//` comments and string literals into `stripped`
  // while extracting `@external(...)` attributes outside comments and strings.
  let i = 0;
  while (i < n) {
    const ch = source[i] ?? "";
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      strippedChars.push(" ", " ");
      i += 2;
      while (i < n && source[i] !== "\n") {
        strippedChars.push(" ");
        i += 1;
      }
      continue;
    }
    if (ch === '"') {
      const parsedStr = readGleamString(i);
      if (!parsedStr) return { ok: false };
      for (let k = i; k < parsedStr.end; k += 1) {
        strippedChars.push(source[k] === "\n" ? "\n" : " ");
      }
      i = parsedStr.end;
      continue;
    }
    if (
      ch === "@" &&
      source.startsWith("@external", i) &&
      !/[A-Za-z0-9_]/.test(source[i + 9] ?? "")
    ) {
      let cursor = skipWsAndComments(i + 9);
      if (source[cursor] !== "(") {
        return { ok: false };
      }
      cursor = skipWsAndComments(cursor + 1);
      const targetStart = cursor;
      while (cursor < n && /[a-z0-9_]/.test(source[cursor] ?? "")) {
        cursor += 1;
      }
      const target = source.slice(targetStart, cursor);
      if (target !== "erlang" && target !== "javascript") {
        return { ok: false };
      }
      cursor = skipWsAndComments(cursor);
      if (source[cursor] !== ",") return { ok: false };
      cursor = skipWsAndComments(cursor + 1);
      const modStr = readGleamString(cursor);
      if (!modStr) return { ok: false };
      cursor = skipWsAndComments(modStr.end);
      if (source[cursor] !== ",") return { ok: false };
      cursor = skipWsAndComments(cursor + 1);
      const fnStr = readGleamString(cursor);
      if (!fnStr) return { ok: false };
      cursor = skipWsAndComments(fnStr.end);
      if (source[cursor] === ",") {
        cursor = skipWsAndComments(cursor + 1);
      }
      if (source[cursor] !== ")") return { ok: false };
      cursor += 1;
      externals.push({ target, specifier: modStr.value });
      for (let k = i; k < cursor; k += 1) {
        strippedChars.push(source[k] === "\n" ? "\n" : " ");
      }
      i = cursor;
      continue;
    }
    strippedChars.push(ch);
    i += 1;
  }

  const stripped = strippedChars.join("");
  const imports: string[] = [];
  const importHeadRe = /(?:^|\n)[ \t]*import(?![A-Za-z0-9_])/g;
  for (const match of stripped.matchAll(importHeadRe)) {
    const matchIndex = match.index;
    if (matchIndex === undefined) continue;
    let cursor = matchIndex + match[0].length;
    while (
      cursor < stripped.length &&
      (stripped[cursor] === " " || stripped[cursor] === "\t")
    ) {
      cursor += 1;
    }
    const modStart = cursor;
    while (
      cursor < stripped.length &&
      /[a-zA-Z0-9_/]/.test(stripped[cursor] ?? "")
    ) {
      cursor += 1;
    }
    const modPath = stripped.slice(modStart, cursor);
    if (!modPath || !GLEAM_MODULE_PATH_RE.test(modPath)) {
      return { ok: false };
    }

    const skipInlineWs = (): void => {
      while (
        cursor < stripped.length &&
        (stripped[cursor] === " " || stripped[cursor] === "\t")
      ) {
        cursor += 1;
      }
    };

    const consumeBraceList = (): boolean => {
      skipInlineWs();
      if (stripped[cursor] !== ".") return false;
      cursor += 1;
      skipInlineWs();
      if (stripped[cursor] !== "{") {
        cursor = -1;
        return false;
      }
      let depth = 1;
      cursor += 1;
      while (cursor < stripped.length && depth > 0) {
        const ch = stripped[cursor];
        if (ch === "{") depth += 1;
        else if (ch === "}") depth -= 1;
        cursor += 1;
      }
      if (depth !== 0) {
        cursor = -1;
        return false;
      }
      return true;
    };

    const consumeAlias = (): boolean => {
      skipInlineWs();
      if (
        stripped.startsWith("as", cursor) &&
        !/[A-Za-z0-9_]/.test(stripped[cursor + 2] ?? "")
      ) {
        cursor += 2;
        skipInlineWs();
        const aliasStart = cursor;
        while (
          cursor < stripped.length &&
          /[a-zA-Z0-9_]/.test(stripped[cursor] ?? "")
        ) {
          cursor += 1;
        }
        const alias = stripped.slice(aliasStart, cursor);
        if (!alias || !GLEAM_IDENT_RE.test(alias)) {
          cursor = -1;
          return false;
        }
        return true;
      }
      return false;
    };

    // Gleam supports `import foo/bar`, `import foo/bar as baz`,
    // `import foo/bar.{a, b}`, `import foo/bar.{a, b} as baz`, and
    // `import foo/bar as baz.{a, b}`.
    const sawAliasFirst = consumeAlias();
    if (cursor < 0) return { ok: false };
    consumeBraceList();
    if (cursor < 0) return { ok: false };
    if (!sawAliasFirst) {
      consumeAlias();
      if (cursor < 0) return { ok: false };
    }
    skipInlineWs();
    const tailChar = stripped[cursor];
    if (tailChar !== undefined && tailChar !== "\n" && tailChar !== "\r") {
      return { ok: false };
    }
    imports.push(modPath);
  }

  return { ok: true, imports, externals };
}

function parseGleamTomlLocalDeps(
  pkgRoot: string,
  tomlText: string,
):
  | { readonly ok: true; readonly depRoots: readonly string[] }
  | { readonly ok: false } {
  const depRoots: string[] = [];
  const seen = new Set<string>();
  let section = "";

  const addDepPath = (rawPath: string): boolean => {
    const joined = joinRepoPath(pkgRoot, rawPath);
    if (joined === undefined) return false;
    if (!seen.has(joined)) {
      seen.add(joined);
      depRoots.push(joined);
    }
    return true;
  };

  for (const rawLine of tomlText.split(/\r?\n/)) {
    // Strip `#` comments outside double-quoted strings.
    let line = "";
    let inQuotes = false;
    for (let i = 0; i < rawLine.length; i += 1) {
      const ch = rawLine[i] ?? "";
      if (ch === "\\" && inQuotes) {
        line += ch + (rawLine[i + 1] ?? "");
        i += 1;
        continue;
      }
      if (ch === '"') {
        inQuotes = !inQuotes;
        line += ch;
        continue;
      }
      if (ch === "#" && !inQuotes) break;
      line += ch;
    }
    const trimmed = line.trim();
    if (!trimmed) continue;
    const sectionMatch = trimmed.match(/^\[([^\]]+)\]$/);
    if (sectionMatch?.[1]) {
      section = sectionMatch[1].trim();
      continue;
    }
    if (section === "dependencies" || section === "dev-dependencies") {
      const inlinePathMatch = trimmed.match(
        /^[A-Za-z0-9_-]+\s*=\s*\{[^}]*\bpath\s*=\s*"([^"]+)"/,
      );
      if (inlinePathMatch?.[1]) {
        if (!addDepPath(inlinePathMatch[1])) return { ok: false };
      }
    } else if (
      section.startsWith("dependencies.") ||
      section.startsWith("dev-dependencies.")
    ) {
      const tablePathMatch = trimmed.match(/^path\s*=\s*"([^"]+)"/);
      if (tablePathMatch?.[1]) {
        if (!addDepPath(tablePathMatch[1])) return { ok: false };
      }
    }
  }
  return { ok: true, depRoots };
}

/**
 * Extract repo-relative dependency paths and non-relative import specifiers
 * for a file in `workdir`, following barrel re-exports up to 2 hops for TS/JS
 * files so base-branch changes behind barrel modules still fail open.
 */
export function extractFileDependencies(
  workdir: string,
  filePath: string,
  resolutionCache?: TsJsResolutionCache,
): ExtractedDependencies {
  const source = readWorkdirFile(workdir, filePath);
  if (source === null) {
    return { ok: false, resolvedPaths: new Set(), nonRelativeSpecifiers: [] };
  }

  const resolvedPaths = new Set<string>();
  const nonRelativeSpecifiers: string[] = [];
  const seenNonRel = new Set<string>();
  const addNonRel = (spec: string): void => {
    if (!spec || seenNonRel.has(spec)) return;
    seenNonRel.add(spec);
    nonRelativeSpecifiers.push(spec);
  };

  if (TS_JS_EXT_RE.test(filePath)) {
    const cache = resolutionCache ?? createTsJsResolutionCache();
    const rootParsed = collectTsJsSpecifiers(filePath, source, false);
    if (!rootParsed.ok) {
      return { ok: false, resolvedPaths: new Set(), nonRelativeSpecifiers: [] };
    }

    const queue: Array<{ readonly path: string; readonly depth: number }> = [];
    const visited = new Set<string>([filePath]);

    const recordTsJsTargets = (
      existing: readonly string[],
      candidates: readonly string[],
      depth: number,
    ): void => {
      for (const target of candidates) {
        resolvedPaths.add(target);
        if (
          depth < MAX_REEXPORT_DEPTH &&
          existing.includes(target) &&
          TS_JS_EXT_RE.test(target) &&
          !visited.has(target) &&
          visited.size < MAX_REEXPORT_VISITED
        ) {
          visited.add(target);
          queue.push({ path: target, depth: depth + 1 });
        }
      }
    };

    const handleSpecifiers = (
      fromPath: string,
      specs: readonly string[],
      depth: number,
    ): boolean => {
      const tsConfig = loadTsConfigForFile(workdir, fromPath, cache);
      if (tsConfig.status === "invalid") {
        return false;
      }
      if (tsConfig.status === "ok") {
        for (const cfg of tsConfig.configFiles) {
          resolvedPaths.add(cfg);
        }
      }

      for (const spec of specs) {
        if (spec.startsWith("./") || spec.startsWith("../")) {
          const { existing, candidates } = resolveRelativeTsJsSpecifiers(
            workdir,
            fromPath,
            spec,
          );
          recordTsJsTargets(existing, candidates, depth);
          continue;
        }

        if (tsConfig.status === "ok") {
          const pathMatch = resolveTsConfigPathAlias(workdir, tsConfig, spec);
          if (pathMatch.matched) {
            recordTsJsTargets(pathMatch.existing, pathMatch.candidates, depth);
            if (pathMatch.existing.length > 0) {
              continue;
            }
          }
        }

        if (spec.startsWith("#")) {
          const pkg = loadNearestPackageImportsForFile(
            workdir,
            fromPath,
            cache,
          );
          if (pkg.status !== "ok") {
            return false;
          }
          resolvedPaths.add(pkg.configFile);
          const subMatch = resolvePackageSubpathImport(pkg.imports, spec);
          if (!subMatch.matched) {
            return false;
          }
          for (const target of subMatch.targets) {
            if (target.startsWith("./") || target.startsWith("../")) {
              const repoPath = joinRepoPath(pkg.pkgDir, target);
              if (!repoPath) return false;
              const { existing, candidates } = expandTsJsRepoTarget(
                workdir,
                repoPath,
              );
              recordTsJsTargets(existing, candidates, depth);
            } else {
              addNonRel(target);
            }
          }
          continue;
        }

        if (
          tsConfig.status === "ok" &&
          tsConfig.baseUrlDir !== undefined &&
          !spec.startsWith("node:")
        ) {
          const baseUrlTarget = joinRepoPath(tsConfig.baseUrlDir, spec);
          if (baseUrlTarget) {
            const { existing, candidates } = expandTsJsRepoTarget(
              workdir,
              baseUrlTarget,
            );
            recordTsJsTargets(existing, candidates, depth);
            if (existing.length > 0) {
              continue;
            }
          }
        }

        addNonRel(spec);
      }
      return true;
    };

    if (!handleSpecifiers(filePath, rootParsed.specifiers, 0)) {
      return { ok: false, resolvedPaths, nonRelativeSpecifiers };
    }

    while (queue.length > 0) {
      const next = queue.shift();
      if (!next) break;
      const depSource = readWorkdirFile(workdir, next.path);
      if (depSource === null) {
        return { ok: false, resolvedPaths, nonRelativeSpecifiers };
      }
      const reexports = collectTsJsSpecifiers(next.path, depSource, true);
      if (!reexports.ok) {
        return { ok: false, resolvedPaths, nonRelativeSpecifiers };
      }
      if (!handleSpecifiers(next.path, reexports.specifiers, next.depth)) {
        return { ok: false, resolvedPaths, nonRelativeSpecifiers };
      }
    }

    return { ok: true, resolvedPaths, nonRelativeSpecifiers };
  }

  const ext = extname(filePath).toLowerCase();
  if (ext === ".py") {
    const dir = posix.dirname(filePath);
    const joinedLines = source.replace(/\\\r?\n/g, " ").split("\n");
    for (let i = 0; i < joinedLines.length; i += 1) {
      const rawLine = (joinedLines[i] ?? "").replace(/#.*$/, "");
      const fromMatch =
        /^\s*from\s+(\.+)?([A-Za-z0-9_.]*)\s+import\s+(.*)$/.exec(rawLine);
      if (fromMatch) {
        const dots = fromMatch[1] ?? "";
        const mod = fromMatch[2] ?? "";
        let clause = fromMatch[3] ?? "";
        if (clause.includes("(") && !clause.includes(")")) {
          while (i + 1 < joinedLines.length) {
            i += 1;
            const nextLine = (joinedLines[i] ?? "").replace(/#.*$/, "");
            clause += ` ${nextLine}`;
            if (nextLine.includes(")")) break;
          }
        }
        const importedNames: string[] = [];
        const cleanedClause = clause.replace(/[()]/g, " ");
        for (const rawItem of cleanedClause.split(",")) {
          const symMatch = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(rawItem.trim());
          if (symMatch?.[1]) importedNames.push(symMatch[1]);
        }
        if (dots) {
          const ups = dots.length > 1 ? "../".repeat(dots.length - 1) : "./";
          const rel = mod ? `${ups}${mod.replace(/\./g, "/")}` : ups;
          const normalized = posix
            .normalize(dir === "." ? rel : posix.join(dir, rel))
            .replace(/\/+$/, "");
          const base = normalized === "" ? "." : normalized;
          if (!base.startsWith("..")) {
            if (mod && base !== ".") {
              resolvedPaths.add(`${base}.py`);
            }
            resolvedPaths.add(
              base === "." ? "__init__.py" : `${base}/__init__.py`,
            );
            for (const sym of importedNames) {
              const subBase = base === "." ? sym : `${base}/${sym}`;
              resolvedPaths.add(`${subBase}.py`);
              resolvedPaths.add(`${subBase}/__init__.py`);
            }
          }
        } else if (mod) {
          const modPath = mod.replace(/\./g, "/");
          addNonRel(modPath);
          for (const sym of importedNames) {
            addNonRel(`${modPath}/${sym}`);
          }
        }
        continue;
      }
      const impMatch = /^\s*import\s+([A-Za-z0-9_.,\s]+)/.exec(rawLine);
      if (impMatch?.[1]) {
        for (const item of impMatch[1].split(",")) {
          const mod = item.trim().split(/\s+/)[0];
          if (mod) addNonRel(mod.replace(/\./g, "/"));
        }
      }
    }
    return { ok: true, resolvedPaths, nonRelativeSpecifiers };
  }

  if (ext === ".go") {
    const goMod = findGoModule(workdir, filePath);
    const resolvedDirs = new Set<string>();
    for (const match of source.matchAll(/"([^"\n]+)"/g)) {
      const imp = match[1];
      if (!imp) continue;
      if (
        goMod &&
        (imp === goMod.modulePath || imp.startsWith(`${goMod.modulePath}/`))
      ) {
        const subPkg =
          imp === goMod.modulePath
            ? ""
            : imp.slice(goMod.modulePath.length + 1);
        const pkgDir = goMod.moduleDir
          ? subPkg
            ? `${goMod.moduleDir}/${subPkg}`
            : goMod.moduleDir
          : subPkg;
        resolvedDirs.add(pkgDir);
      } else if (imp.includes("/")) {
        addNonRel(imp);
      }
    }
    // Go files in the same directory share one package namespace implicitly.
    return {
      ok: true,
      resolvedPaths,
      nonRelativeSpecifiers,
      ...(resolvedDirs.size > 0 ? { resolvedDirs } : {}),
      sameDirCoupled: true,
    };
  }

  if (ext === ".rs") {
    const dir = posix.dirname(filePath);
    const crateSrcDir = filePath.startsWith("src/")
      ? "src"
      : filePath.includes("/src/")
        ? filePath.slice(0, filePath.indexOf("/src/") + 4)
        : undefined;
    const strippedSource = stripRustCommentsAndStrings(source);
    if (strippedSource === null) {
      return { ok: false, resolvedPaths, nonRelativeSpecifiers };
    }
    // Fail open when `#[path = "..."]`, `#![path = "..."]`, or `#[cfg_attr(..., path = "...")]`
    // overrides module file lookup without matching unrelated attributes such as
    // `#[tracing::instrument(fields(path = %path))]`.
    if (
      /#\s*!?\s*\[\s*(?:path\s*=|cfg_attr\s*\([^\]]*,\s*path\s*=)/.test(
        strippedSource,
      )
    ) {
      return { ok: false, resolvedPaths, nonRelativeSpecifiers };
    }
    const baseName = posix.basename(filePath);
    const stem = baseName.slice(0, -ext.length);
    const isSiblingModRoot =
      baseName === "lib.rs" || baseName === "main.rs" || baseName === "mod.rs";
    const modChildDir = dir === "." ? stem : `${dir}/${stem}`;
    for (const match of strippedSource.matchAll(
      /\bmod\s+(?:r#)?([A-Za-z_][A-Za-z0-9_]*)\s*;/g,
    )) {
      const name = match[1];
      if (!name) continue;
      // Always track sibling modules (covers lib.rs/main.rs/mod.rs plus any
      // custom Cargo target root declared in Cargo.toml, e.g. examples/foo/bench.rs).
      const siblingBase = dir === "." ? name : `${dir}/${name}`;
      resolvedPaths.add(`${siblingBase}.rs`);
      resolvedPaths.add(`${siblingBase}/mod.rs`);
      // Non-root files (e.g. src/foo.rs) resolve `mod child;` under src/foo/.
      if (!isSiblingModRoot) {
        const nestedBase = `${modChildDir}/${name}`;
        resolvedPaths.add(`${nestedBase}.rs`);
        resolvedPaths.add(`${nestedBase}/mod.rs`);
      }
    }
    const RUST_IDENT_RE = /^(?:r#)?[A-Za-z_][A-Za-z0-9_]*$/;
    const normalizeRustIdent = (seg: string): string =>
      seg.startsWith("r#") ? seg.slice(2) : seg;
    const expandRustUseTree = (
      expr: string,
      prefix: readonly string[],
    ): string[][] | null => {
      const trimmed = expr.trim();
      if (!trimmed) return [];
      // Split on top-level commas (outside `{...}`).
      const items: string[] = [];
      let depth = 0;
      let start = 0;
      for (let i = 0; i < trimmed.length; i += 1) {
        const ch = trimmed[i];
        if (ch === "{") depth += 1;
        else if (ch === "}") {
          depth -= 1;
          if (depth < 0) return null;
        } else if (ch === "," && depth === 0) {
          items.push(trimmed.slice(start, i));
          start = i + 1;
        }
      }
      if (depth !== 0) return null;
      if (items.length > 0) {
        items.push(trimmed.slice(start));
        const all: string[][] = [];
        for (const item of items) {
          const part = item.trim();
          if (!part) continue;
          const expanded = expandRustUseTree(part, prefix);
          if (!expanded) return null;
          all.push(...expanded);
        }
        return all;
      }

      const openIdx = trimmed.indexOf("{");
      if (openIdx < 0) {
        if (trimmed.includes("}")) return null;
        const withoutAlias = trimmed
          .replace(/\s+as\s+(?:r#)?[A-Za-z_][A-Za-z0-9_]*$/, "")
          .trim();
        const segs = withoutAlias
          .replace(/^::/, "")
          .split("::")
          .map((s) => s.trim())
          .filter(Boolean);
        if (segs.length === 0) return null;
        if (segs.length === 1 && (segs[0] === "self" || segs[0] === "*")) {
          return [[...prefix]];
        }
        const cleaned =
          segs[segs.length - 1] === "*" ? segs.slice(0, -1) : segs;
        if (cleaned.some((s) => !RUST_IDENT_RE.test(s))) {
          return null;
        }
        return [[...prefix, ...cleaned.map(normalizeRustIdent)]];
      }

      if (!trimmed.endsWith("}")) return null;
      const headRaw = trimmed
        .slice(0, openIdx)
        .trim()
        .replace(/::\s*$/, "");
      const headSegs = headRaw
        ? headRaw
            .replace(/^::/, "")
            .split("::")
            .map((s) => s.trim())
            .filter(Boolean)
        : [];
      if (headSegs.some((s) => !RUST_IDENT_RE.test(s))) {
        return null;
      }
      const inner = trimmed.slice(openIdx + 1, -1);
      return expandRustUseTree(inner, [
        ...prefix,
        ...headSegs.map(normalizeRustIdent),
      ]);
    };

    for (const match of strippedSource.matchAll(/\buse\s+([^;]+);/g)) {
      const rawTree = match[1]?.trim();
      if (!rawTree) continue;
      const expanded = expandRustUseTree(rawTree, []);
      if (!expanded) {
        // Fail open when any local Rust `use` tree (including root-grouped
        // `use {crate::..., ...};`) cannot be parsed safely.
        if (/(?:^|[{,\s])(?:::)?(?:crate|super|self)\b/.test(rawTree)) {
          return { ok: false, resolvedPaths, nonRelativeSpecifiers };
        }
        continue;
      }
      for (const fullSegs of expanded) {
        const rootKw = fullSegs[0];
        if (rootKw !== "crate" && rootKw !== "super" && rootKw !== "self") {
          continue;
        }
        const segs = fullSegs.slice(1);
        if (rootKw === "crate" && crateSrcDir) {
          resolvedPaths.add(`${crateSrcDir}/lib.rs`);
          resolvedPaths.add(`${crateSrcDir}/main.rs`);
        }
        // Record every module prefix (e.g. `crate::{limits::check, Config}` ->
        // `limits`, `limits/check`, `Config`) so edits to defining modules like
        // `src/limits.rs` or `src/limits/mod.rs` are caught.
        for (let i = 1; i <= segs.length; i += 1) {
          const prefix = segs.slice(0, i).join("/");
          addNonRel(prefix);
          if (rootKw === "crate" && crateSrcDir) {
            resolvedPaths.add(`${crateSrcDir}/${prefix}.rs`);
            resolvedPaths.add(`${crateSrcDir}/${prefix}/mod.rs`);
          }
        }
      }
    }
    return { ok: true, resolvedPaths, nonRelativeSpecifiers };
  }

  if (ext === ".ex" || ext === ".exs") {
    for (const match of source.matchAll(
      /\b(?:alias|import|use|require)\s+([A-Z][A-Za-z0-9_.]+)/g,
    )) {
      const mod = match[1];
      if (mod) {
        const snake = mod
          .split(".")
          .map((seg) =>
            seg.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase(),
          )
          .join("/");
        addNonRel(snake);
      }
    }
    return { ok: true, resolvedPaths, nonRelativeSpecifiers };
  }

  if (ext === ".gleam") {
    const parsed = parseGleamSourceDependencies(source);
    if (!parsed.ok) {
      return { ok: false, resolvedPaths: new Set(), nonRelativeSpecifiers: [] };
    }

    let pkgRoot: string | undefined;
    const localDepRoots: string[] = [];
    for (const ancestor of ancestorDirs(filePath)) {
      const manifestPath = ancestor ? `${ancestor}/gleam.toml` : "gleam.toml";
      const manifest = readWorkdirFileStatus(workdir, manifestPath);
      if (manifest.status === "unreadable") {
        return {
          ok: false,
          resolvedPaths: new Set(),
          nonRelativeSpecifiers: [],
        };
      }
      if (manifest.status === "ok") {
        pkgRoot = ancestor;
        resolvedPaths.add(manifestPath);
        const parsedDeps = parseGleamTomlLocalDeps(ancestor, manifest.text);
        if (!parsedDeps.ok) {
          return {
            ok: false,
            resolvedPaths: new Set(),
            nonRelativeSpecifiers: [],
          };
        }
        for (const depRoot of parsedDeps.depRoots) {
          localDepRoots.push(depRoot);
          resolvedPaths.add(depRoot ? `${depRoot}/gleam.toml` : "gleam.toml");
        }
        break;
      }
    }

    const searchRoots = [pkgRoot ?? "", ...localDepRoots];
    const joinRootSubpath = (root: string, sub: string): string =>
      root ? `${root}/${sub}` : sub;

    for (const modPath of parsed.imports) {
      addNonRel(modPath);
      for (const root of searchRoots) {
        resolvedPaths.add(joinRootSubpath(root, `src/${modPath}.gleam`));
        resolvedPaths.add(joinRootSubpath(root, `test/${modPath}.gleam`));
      }
    }

    for (const extDep of parsed.externals) {
      if (extDep.target === "erlang") {
        const erlMod = extDep.specifier.trim();
        if (!erlMod) continue;
        addNonRel(erlMod);
        for (const root of searchRoots) {
          resolvedPaths.add(joinRootSubpath(root, `src/${erlMod}.erl`));
          resolvedPaths.add(joinRootSubpath(root, `src/${erlMod}.hrl`));
          resolvedPaths.add(joinRootSubpath(root, `test/${erlMod}.erl`));
          resolvedPaths.add(joinRootSubpath(root, `test/${erlMod}.hrl`));
        }
      } else {
        const jsSpec = extDep.specifier.trim();
        if (!jsSpec) continue;
        if (jsSpec.startsWith("./") || jsSpec.startsWith("../")) {
          const { candidates } = resolveRelativeTsJsSpecifiers(
            workdir,
            filePath,
            jsSpec,
          );
          for (const target of candidates) {
            resolvedPaths.add(target);
          }
          const fileDir = posix.dirname(filePath);
          const direct = joinRepoPath(fileDir === "." ? "" : fileDir, jsSpec);
          if (direct) {
            resolvedPaths.add(direct);
          }
        } else {
          addNonRel(jsSpec);
        }
      }
    }

    return { ok: true, resolvedPaths, nonRelativeSpecifiers };
  }

  return { ok: true, resolvedPaths, nonRelativeSpecifiers };
}

function nonRelativeSpecifierMatchesDelta(
  specifier: string,
  mergeBaseDelta: ReadonlySet<string>,
): boolean {
  const clean = specifier.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!clean) return false;

  // Path aliases (`~/foo/bar`, `@/foo/bar`, `#foo/bar`) or module paths (`a/b/c`).
  const aliasStripped = clean.startsWith("~/")
    ? clean.slice(2)
    : clean.startsWith("@/")
      ? clean.slice(2)
      : clean.startsWith("#")
        ? clean.slice(1)
        : undefined;

  const suffixTargets: string[] = [];
  if (aliasStripped) {
    const ext = posix.extname(aliasStripped).toLowerCase();
    const stem = ESM_JS_TO_TS_EXTS[ext]
      ? aliasStripped.slice(0, -ext.length)
      : aliasStripped;
    suffixTargets.push(stem);
  } else if (clean.startsWith("@")) {
    // Workspace package import like `@scope/pkg` or `@scope/pkg/subpath`.
    const parts = clean.split("/");
    const pkg = parts[1];
    const sub = parts.slice(2).join("/");
    if (pkg) {
      for (const deltaPath of mergeBaseDelta) {
        const pkgMarkers = [
          `packages/${pkg}/`,
          `apps/${pkg}/`,
          `libs/${pkg}/`,
          `/${pkg}/`,
        ];
        const inPkg =
          deltaPath.startsWith(`${pkg}/`) ||
          pkgMarkers.some(
            (m) => deltaPath.startsWith(m) || deltaPath.includes(m),
          );
        if (!inPkg) continue;
        if (!sub) return true;
        const subStem = sub.replace(/\.[a-z]+$/i, "");
        if (
          deltaPath.includes(`/${subStem}.`) ||
          deltaPath.includes(`/${subStem}/`) ||
          deltaPath.endsWith(`/${sub}`)
        ) {
          return true;
        }
      }
    }
    // Also fall through to suffix matching with leading `@` stripped so
    // bundler aliases (e.g. `@config/limits` without a tsconfig.json) still
    // fail open when a matching path changed on base.
    const strippedAt = clean.slice(1);
    if (strippedAt) {
      const ext = posix.extname(strippedAt).toLowerCase();
      suffixTargets.push(
        ESM_JS_TO_TS_EXTS[ext] ? strippedAt.slice(0, -ext.length) : strippedAt,
      );
    }
  } else if (clean.includes("/")) {
    suffixTargets.push(clean.replace(/\.[a-z]+$/i, ""));
  } else {
    // Bare single-segment import (e.g. `vitest`, `zod`, `react`, Python `import helper`,
    // or Rust `use crate::limits::check` prefix `limits`):
    // check workspace package dirs and local Python/Rust/Elixir module paths.
    for (const deltaPath of mergeBaseDelta) {
      if (
        deltaPath.startsWith(`packages/${clean}/`) ||
        deltaPath.startsWith(`libs/${clean}/`) ||
        deltaPath === `${clean}.py` ||
        deltaPath === `${clean}/__init__.py` ||
        deltaPath.endsWith(`/${clean}.py`) ||
        deltaPath.endsWith(`/${clean}/__init__.py`) ||
        deltaPath === `${clean}.rs` ||
        deltaPath === `${clean}/mod.rs` ||
        deltaPath.endsWith(`/${clean}.rs`) ||
        deltaPath.endsWith(`/${clean}/mod.rs`) ||
        deltaPath === `${clean}.ex` ||
        deltaPath.endsWith(`/${clean}.ex`) ||
        deltaPath === `${clean}.gleam` ||
        deltaPath.endsWith(`/${clean}.gleam`) ||
        deltaPath === `${clean}.erl` ||
        deltaPath.endsWith(`/${clean}.erl`) ||
        deltaPath === `${clean}.hrl` ||
        deltaPath.endsWith(`/${clean}.hrl`)
      ) {
        return true;
      }
    }
    return false;
  }

  for (const target of suffixTargets) {
    if (!target) continue;
    for (const deltaPath of mergeBaseDelta) {
      const noExt = deltaPath.replace(/\.(?:d\.ts|[a-z0-9]+)$/i, "");
      if (
        noExt === target ||
        noExt.endsWith(`/${target}`) ||
        noExt === `${target}/index` ||
        noExt.endsWith(`/${target}/index`) ||
        noExt === `${target}/__init__` ||
        noExt.endsWith(`/${target}/__init__`) ||
        noExt === `${target}/mod` ||
        noExt.endsWith(`/${target}/mod`)
      ) {
        return true;
      }
    }
  }
  return false;
}

function manifestAffectsFile(
  filePath: string,
  mergeBaseDelta: ReadonlySet<string>,
): boolean {
  for (const deltaPath of mergeBaseDelta) {
    const base = posix.basename(deltaPath);
    if (!MANIFEST_BASENAME_RE.test(base)) continue;
    const manifestDir = posix.dirname(deltaPath);
    if (manifestDir === ".") return true;
    if (filePath.startsWith(`${manifestDir}/`)) return true;
  }
  return false;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function makeIdentifierRegex(name: string): RegExp {
  const dotIdx = name.lastIndexOf(".");
  const token = dotIdx >= 0 ? name.slice(dotIdx + 1) : name;
  return new RegExp(
    `(?<![A-Za-z0-9_$])${escapeRegExp(token)}(?![A-Za-z0-9_$])`,
  );
}

function depsIntersectPaths(
  deps: ExtractedDependencies,
  targetPaths: ReadonlySet<string>,
  ownerPath: string,
): boolean {
  for (const depPath of deps.resolvedPaths) {
    if (targetPaths.has(depPath)) return true;
  }
  if (deps.resolvedDirs && deps.resolvedDirs.size > 0) {
    for (const targetPath of targetPaths) {
      const targetDir = posix.dirname(targetPath);
      const normalizedDir = targetDir === "." ? "" : targetDir;
      if (deps.resolvedDirs.has(normalizedDir)) return true;
    }
  }
  if (deps.sameDirCoupled) {
    const ownerDir = posix.dirname(ownerPath);
    for (const targetPath of targetPaths) {
      if (posix.dirname(targetPath) === ownerDir) return true;
    }
  }
  for (const spec of deps.nonRelativeSpecifiers) {
    if (nonRelativeSpecifierMatchesDelta(spec, targetPaths)) return true;
  }
  return false;
}

function callSitesIntersectDelta(
  filePath: string,
  mergeBaseDelta: ReadonlySet<string>,
  changedExportsList: readonly ChangedExport[] | undefined,
  callSites: ReadonlyMap<string, readonly CallSite[]> | undefined,
  workdir?: string,
  fileContentCache?: Map<string, WorkdirReadResult>,
  getDeps?: (relPath: string) => ExtractedDependencies,
): boolean {
  const readCached = (relPath: string): WorkdirReadResult => {
    if (!workdir) return { status: "unreadable" };
    const cached = fileContentCache?.get(relPath);
    if (cached) return cached;
    const res = readWorkdirFileStatus(workdir, relPath);
    fileContentCache?.set(relPath, res);
    return res;
  };
  // Reverse-dependency check: if any base-modified source file imports
  // `filePath` (including aliased default imports like `import clean from
  // "./normalize"`, aliased named imports, namespace imports, or barrel
  // re-exports), treat it as a base-modified caller even in headless mode or
  // when the export is anonymous.
  if (workdir && getDeps) {
    const selfSet = new Set([filePath]);
    for (const deltaPath of mergeBaseDelta) {
      if (deltaPath === filePath || NON_SOURCE_CALLER_RE.test(deltaPath)) {
        continue;
      }
      const res = readCached(deltaPath);
      if (res.status === "missing") continue;
      if (res.status === "unreadable") return true;
      const deltaDeps = getDeps(deltaPath);
      if (!deltaDeps.ok || depsIntersectPaths(deltaDeps, selfSet, deltaPath)) {
        return true;
      }
    }
  }
  if (!changedExportsList || changedExportsList.length === 0) {
    return false;
  }
  for (const exp of changedExportsList) {
    const keyed = `${exp.file}\0${exp.name}`;
    const sites = callSites?.get(keyed) ?? callSites?.get(exp.name) ?? [];
    const symRe = makeIdentifierRegex(exp.name);
    // Direction 1: `filePath` defines a changed export whose caller changed on base.
    if (exp.file === filePath) {
      for (const site of sites) {
        if (mergeBaseDelta.has(site.path)) return true;
      }
      // Scan every base-modified file directly on disk so callers beyond the
      // prompt call-site cap (and in-PR callers excluded from prompt scans)
      // are never missed.
      if (workdir) {
        for (const deltaPath of mergeBaseDelta) {
          if (deltaPath === filePath || NON_SOURCE_CALLER_RE.test(deltaPath)) {
            continue;
          }
          const res = readCached(deltaPath);
          if (res.status === "missing") continue;
          if (res.status === "unreadable" || symRe.test(res.text)) return true;
        }
      }
    }
    // Direction 2: a base-modified file defines an export called by `filePath`.
    if (exp.file !== filePath && mergeBaseDelta.has(exp.file)) {
      for (const site of sites) {
        if (site.path === filePath) return true;
      }
      if (workdir) {
        const res = readCached(filePath);
        if (res.status !== "ok" || symRe.test(res.text)) return true;
      }
    }
  }
  return false;
}

export type EvaluatePatchIdSkipInput = {
  readonly mode: PatchIdSkipMode;
  readonly candidateFiles: readonly DiffFile[];
  readonly priorPatches: PersistedPatchState | undefined;
  readonly currentBaseSha: string | undefined;
  readonly mergeBaseDelta: MergeBaseDeltaResult;
  /**
   * Optional exact two-dot tree delta between the prior reviewed HEAD and
   * current HEAD. When provided, its changed files are merged into the
   * semantic-conflict checks even on same-base force pushes, and failures or
   * truncation fail open.
   */
  readonly headDelta?: MergeBaseDeltaResult;
  readonly openThreadPaths: OpenThreadsLookupResult;
  readonly workdir?: string;
  readonly changedExports?: readonly ChangedExport[];
  readonly callSites?: ReadonlyMap<string, readonly CallSite[]>;
  /** Require a known Git tree mode on each candidate file (fail open if absent). */
  readonly requireFileMode?: boolean;
  readonly typeCheckFailed?: boolean;
};

/**
 * Evaluate which candidate delta files are eligible to skip via rebase-immune
 * `git patch-id --stable` matching, enforcing all fail-open semantic-conflict
 * and open-thread guards.
 */
export function evaluatePatchIdSkip(
  input: EvaluatePatchIdSkipInput,
): PatchIdSkipEvaluation {
  const oldBaseSha = input.priorPatches?.baseSha?.toLowerCase();
  const currentBaseSha = input.currentBaseSha?.toLowerCase();
  const baseMoved = Boolean(
    oldBaseSha && currentBaseSha && oldBaseSha !== currentBaseSha,
  );
  const wouldSkipFiles: string[] = [];
  const keptFiles: string[] = [];
  const guardReasons: Record<string, PatchIdGuardReason[]> = {};

  const mergeBaseDeltaUnavailable =
    baseMoved &&
    (input.mergeBaseDelta.status === "failed" ||
      input.mergeBaseDelta.status === "truncated");
  const headDeltaUnavailable =
    input.headDelta?.status === "failed" ||
    input.headDelta?.status === "truncated";
  const combinedDeltaFiles = new Set<string>();
  if (!mergeBaseDeltaUnavailable && !headDeltaUnavailable) {
    if (baseMoved && input.mergeBaseDelta.status === "ok") {
      for (const p of input.mergeBaseDelta.files) combinedDeltaFiles.add(p);
    }
    if (input.headDelta?.status === "ok") {
      for (const p of input.headDelta.files) combinedDeltaFiles.add(p);
    }
  }

  const depCache = new Map<string, ExtractedDependencies>();
  const resolutionCache = createTsJsResolutionCache();
  const fileContentCache = new Map<string, WorkdirReadResult>();
  const effectiveChangedExports =
    input.changedExports ??
    (combinedDeltaFiles.size > 0
      ? changedExports(input.candidateFiles, undefined, {
          workdir: input.workdir,
        })
      : undefined);
  const getDeps = (filePath: string): ExtractedDependencies => {
    const cached = depCache.get(filePath);
    if (cached) return cached;
    const computed = input.workdir
      ? extractFileDependencies(input.workdir, filePath, resolutionCache)
      : {
          ok: false,
          resolvedPaths: new Set<string>(),
          nonRelativeSpecifiers: [],
        };
    depCache.set(filePath, computed);
    return computed;
  };

  for (const file of input.candidateFiles) {
    const reasons: PatchIdGuardReason[] = [];
    const currentId = computeFileSkipFingerprint(file);
    const priorId = input.priorPatches?.filePatchIds[file.path];

    if (input.requireFileMode && !file.mode) {
      reasons.push("file_mode_unknown");
    } else if (!currentId) {
      reasons.push("patch_id_missing");
    } else if (!patchIdMatches(priorId, currentId)) {
      reasons.push("patch_id_changed");
    } else {
      // Patch ID matches: enforce all fail-open semantic-conflict guards.
      if (!oldBaseSha || !currentBaseSha) {
        reasons.push("missing_base_sha");
      } else {
        if (baseMoved) {
          if (input.mergeBaseDelta.status === "failed") {
            reasons.push("merge_base_delta_failed");
          } else if (input.mergeBaseDelta.status === "truncated") {
            reasons.push("merge_base_delta_truncated");
          }
        }
        if (input.headDelta?.status === "failed") {
          reasons.push("head_delta_failed");
        } else if (input.headDelta?.status === "truncated") {
          reasons.push("head_delta_truncated");
        }
        if (
          !mergeBaseDeltaUnavailable &&
          !headDeltaUnavailable &&
          combinedDeltaFiles.size > 0
        ) {
          if (
            combinedDeltaFiles.has(file.path) ||
            (file.previousPath && combinedDeltaFiles.has(file.previousPath))
          ) {
            reasons.push("base_modified_file");
          }
          if (manifestAffectsFile(file.path, combinedDeltaFiles)) {
            reasons.push("base_modified_manifest");
          }
          if (
            callSitesIntersectDelta(
              file.path,
              combinedDeltaFiles,
              effectiveChangedExports,
              input.callSites,
              input.workdir,
              fileContentCache,
              getDeps,
            )
          ) {
            reasons.push("base_modified_callsite");
          }
          if (!input.workdir) {
            reasons.push("no_checkout_for_dependency_check");
          } else {
            const deps = getDeps(file.path);
            if (!deps.ok) {
              reasons.push("dependency_parse_failed");
            } else if (
              depsIntersectPaths(deps, combinedDeltaFiles, file.path)
            ) {
              reasons.push("base_modified_dependency");
            }
          }
        }
      }

      // Guard 3: never skip a file with open/unresolved Loupe review threads.
      if (input.openThreadPaths.status === "failed") {
        reasons.push("open_threads_lookup_failed");
      } else if (
        input.openThreadPaths.paths.has(file.path) ||
        (file.previousPath &&
          input.openThreadPaths.paths.has(file.previousPath))
      ) {
        reasons.push("open_loupe_thread");
      }

      if (input.typeCheckFailed) {
        reasons.push("type_check_failed");
      }
    }

    if (reasons.length === 0) {
      wouldSkipFiles.push(file.path);
    } else {
      keptFiles.push(file.path);
      guardReasons[file.path] = reasons;
    }
  }

  return {
    mode: input.mode,
    ...(oldBaseSha ? { oldBaseSha } : {}),
    ...(currentBaseSha ? { currentBaseSha } : {}),
    baseMoved,
    ...(input.mergeBaseDelta.status === "ok"
      ? { mergeBaseDeltaCount: input.mergeBaseDelta.files.size }
      : {}),
    wouldSkipFiles,
    keptFiles,
    guardReasons,
  };
}

/**
 * Apply an unclean `verifyCommand` outcome (failed exit, timeout, skipped, or
 * diagnostics) to an already-computed shadow evaluation so shadow telemetry
 * reports the exact same skip count as `on` mode after overlapped verification
 * settles.
 */
export function applyTypeCheckFailureToShadowEvaluation(
  evaluation: PatchIdSkipEvaluation,
  candidateOrder: readonly string[],
): PatchIdSkipEvaluation {
  const nextGuardReasons: Record<string, PatchIdGuardReason[]> = {};
  for (const [path, reasons] of Object.entries(evaluation.guardReasons)) {
    const patchMatched =
      !reasons.includes("file_mode_unknown") &&
      !reasons.includes("patch_id_missing") &&
      !reasons.includes("patch_id_changed");
    nextGuardReasons[path] =
      patchMatched && !reasons.includes("type_check_failed")
        ? [...reasons, "type_check_failed"]
        : [...reasons];
  }
  for (const path of evaluation.wouldSkipFiles) {
    nextGuardReasons[path] = ["type_check_failed"];
  }
  return {
    ...evaluation,
    wouldSkipFiles: [],
    keptFiles: [...candidateOrder],
    guardReasons: nextGuardReasons,
  };
}

/**
 * Build the next persisted patch-id state after a clean, non-degraded review.
 *
 * Inductively guarantees every recorded `(path -> patchId)` is valid against
 * `currentBaseSha`:
 * - On `"full"` runs, every covered scoped file is recorded at `currentBaseSha`.
 * - On `"delta"` runs:
 *   - Every file reviewed and covered in this run is recorded at `currentBaseSha`.
 *   - Unreviewed files (either not in `delta` or legitimately skipped by
 *     patch-id) are carried forward ONLY when their prior patch-id matches AND
 *     either `baseSha` did not move or `mergeBaseDelta` succeeded without
 *     semantically conflicting with that file.
 */
export function buildNextPersistedPatchState(input: {
  readonly incremental: "full" | "delta" | "unknown";
  readonly currentBaseSha: string | undefined;
  readonly scopedFiles: readonly DiffFile[];
  readonly coveredPaths: ReadonlySet<string>;
  /** Focus files whose complete patches were omitted (e.g. headless 180k diff cap); never persisted or carried forward. */
  readonly omittedPaths?: ReadonlySet<string>;
  readonly priorPatches?: PersistedPatchState;
  readonly mergeBaseDelta?: MergeBaseDeltaResult;
  readonly headDelta?: MergeBaseDeltaResult;
  readonly workdir?: string;
  readonly changedExports?: readonly ChangedExport[];
  readonly callSites?: ReadonlyMap<string, readonly CallSite[]>;
  readonly requireFileMode?: boolean;
}): PersistedPatchState | undefined {
  if (
    input.incremental === "unknown" ||
    !input.currentBaseSha ||
    !FULL_SHA_RE.test(input.currentBaseSha)
  ) {
    return undefined;
  }

  const nextPatchIds: Record<string, string> = {};
  const carryCandidates: DiffFile[] = [];

  for (const file of input.scopedFiles) {
    if (input.omittedPaths?.has(file.path)) continue;
    if (input.requireFileMode && !file.mode) continue;
    const id = computeFileSkipFingerprint(file);
    if (!id) continue;
    if (input.incremental === "full") {
      if (input.coveredPaths.has(file.path)) {
        nextPatchIds[file.path] = id;
      }
    } else if (input.coveredPaths.has(file.path)) {
      nextPatchIds[file.path] = id;
    } else if (
      patchIdMatches(input.priorPatches?.filePatchIds[file.path], id)
    ) {
      carryCandidates.push(file);
    }
  }

  if (input.incremental === "delta" && carryCandidates.length > 0) {
    const mergeBaseDelta: MergeBaseDeltaResult =
      input.mergeBaseDelta ??
      (input.priorPatches?.baseSha === input.currentBaseSha
        ? { status: "same_base" }
        : { status: "failed" });
    const carried = evaluatePatchIdSkip({
      mode: "shadow",
      candidateFiles: carryCandidates,
      priorPatches: input.priorPatches,
      currentBaseSha: input.currentBaseSha,
      mergeBaseDelta,
      headDelta: input.headDelta,
      // Open threads do not invalidate the stored patch-id of a file that
      // wasn't modified in this push; open threads are re-checked live on any
      // future skip attempt.
      openThreadPaths: { status: "ok", paths: new Set() },
      workdir: input.workdir,
      changedExports: input.changedExports,
      callSites: input.callSites,
      requireFileMode: input.requireFileMode,
    });
    const carriedSet = new Set(carried.wouldSkipFiles);
    for (const file of carryCandidates) {
      if (!carriedSet.has(file.path)) continue;
      const id = computeFileSkipFingerprint(file);
      if (id) nextPatchIds[file.path] = id;
    }
  }

  if (Object.keys(nextPatchIds).length === 0) return undefined;
  return {
    baseSha: input.currentBaseSha.toLowerCase(),
    filePatchIds: nextPatchIds,
  };
}

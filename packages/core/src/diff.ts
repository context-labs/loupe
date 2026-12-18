/**
 * A changed file in the PR: its path and the unified-diff patch GitHub gives us.
 * `patch` can be undefined for binary or too-large files.
 */
export type DiffFile = {
  readonly path: string;
  readonly patch: string | undefined;
  /** Prior path for renamed or copied files (from GitHub `previous_filename`). */
  readonly previousPath?: string;
  /** Git tree mode at the PR head (e.g. `"100644"`, `"100755"`, `"120000"`). */
  readonly mode?: string;
};

/**
 * Metadata for one commentable RIGHT-side line inside a unified diff hunk.
 */
export type RightSideLine = {
  /** Zero-based index of the diff hunk containing this line within the file. */
  readonly hunk: number;
  /** Exact RIGHT-side text of the line (leading `+` or ` ` stripped). */
  readonly text: string;
};

/** Map from RIGHT-side 1-based line number to its hunk index and line text. */
export type FileDiffRightSide = ReadonlyMap<number, RightSideLine>;

/**
 * Inspect contiguous RIGHT-side diff hunks per file: every added (`+`) and
 * context (` `) line mapped to its hunk index and exact RIGHT-side text.
 * Lines before the first `@@` header and deleted (`-`) lines are skipped.
 */
export function rightSideDiffLines(
  files: readonly DiffFile[],
): Map<string, FileDiffRightSide> {
  const map = new Map<string, FileDiffRightSide>();
  for (const file of files) {
    if (!file.patch) continue;
    const lines = new Map<number, RightSideLine>();
    let newLine = 0;
    let hunk = -1;
    for (const raw of file.patch.split("\n")) {
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (header) {
        newLine = Number(header[1]);
        hunk += 1;
        continue;
      }
      if (hunk < 0) continue;
      if (line.startsWith("-")) continue; // deleted line (not on RIGHT side)
      if (line.startsWith("+") || line.startsWith(" ")) {
        lines.set(newLine, { hunk, text: line.slice(1) });
        newLine += 1;
      }
      // "\ No newline at end of file" and empty lines don't advance the counter
    }
    map.set(file.path, lines);
  }
  return map;
}

/**
 * Return the exact RIGHT-side text joined with `\n` for `[startLine..endLine]`
 * when every line in the inclusive range belongs to the same contiguous diff
 * hunk. Returns `undefined` when `startLine > endLine`, any line is missing,
 * or the range crosses a hunk boundary.
 */
export function rightSideRangeText(
  fileLines: FileDiffRightSide | undefined,
  startLine: number,
  endLine: number,
): string | undefined {
  if (!fileLines || startLine > endLine) return undefined;
  const first = fileLines.get(startLine);
  if (!first) return undefined;
  const out: string[] = [first.text];
  for (let line = startLine + 1; line <= endLine; line++) {
    const entry = fileLines.get(line);
    if (!entry || entry.hunk !== first.hunk) return undefined;
    out.push(entry.text);
  }
  return out.join("\n");
}

/**
 * The RIGHT-side line numbers in each file that GitHub will accept an inline
 * comment on: added (`+`) and context (` `) lines within a hunk. A comment on
 * any other line makes the whole createReview call 422, so we use this to drop
 * off-diff findings before posting.
 */
export function commentableLines(
  files: readonly DiffFile[],
): Map<string, Set<number>> {
  const map = new Map<string, Set<number>>();
  for (const [path, fileLines] of rightSideDiffLines(files)) {
    map.set(path, new Set(fileLines.keys()));
  }
  return map;
}

/** Count added / removed lines in a patch (diff `+`/`-` lines, not hunk headers). */
function patchStats(patch: string | undefined): {
  added: number;
  removed: number;
} {
  let added = 0;
  let removed = 0;
  if (!patch) return { added, removed };
  for (const line of patch.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) added += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) removed += 1;
  }
  return { added, removed };
}

/** 1-based inclusive line range of a file's section inside the unbounded `renderDiff(files)` output (`pr.diff`). */
export type DiffLineRange = {
  readonly startLine: number;
  readonly endLine: number;
};

/**
 * Per-path `pr.diff` line ranges. Accepts either a single range or an ordered
 * list of ranges for duplicate paths (such as git typechanges that emit both
 * deletion and addition sections for the same path).
 */
export type DiffLineRangeMap = ReadonlyMap<
  string,
  DiffLineRange | readonly DiffLineRange[]
>;

function formatDiffFile(f: DiffFile): string {
  return f.patch
    ? `### ${f.path}\n${f.patch}`
    : `### ${f.path}\n(no textual diff — binary or too large)`;
}

/**
 * Compute the exact 1-based inclusive `[startLine, endLine]` range(s) of each
 * file's `### <path>` section in the unbounded `renderDiff(files)` output
 * written to `pr.diff`. Returns an ordered array per path so duplicate paths
 * (such as typechange deletion + addition blocks) keep distinct ranges.
 */
export function diffLineRanges(
  files: readonly DiffFile[],
): Map<string, readonly DiffLineRange[]> {
  const ranges = new Map<string, DiffLineRange[]>();
  let lineCursor = 1;
  for (const file of files) {
    const block = formatDiffFile(file);
    const lineCount = block.split(/\r?\n/).length;
    const startLine = lineCursor;
    const endLine = startLine + lineCount - 1;
    const existing = ranges.get(file.path);
    if (existing) existing.push({ startLine, endLine });
    else ranges.set(file.path, [{ startLine, endLine }]);
    // Unbounded `renderDiff` joins blocks with "\n\n", leaving one blank line
    // between sections so the next section begins at `endLine + 2`.
    lineCursor = endLine + 2;
  }
  return ranges;
}

/**
 * Sanitize a repository file path before interpolating it into single-line
 * prompt lists (file trees, focus lists, omitted-file summaries) so embedded
 * newlines or control characters cannot inject lines outside untrusted fences.
 */
export function sanitizePromptPath(path: string): string {
  let out: string | undefined;
  let lastClean = 0;
  for (let i = 0; i < path.length; i += 1) {
    const code = path.charCodeAt(i);
    if (
      code === 0x5c ||
      code <= 0x1f ||
      code === 0x7f ||
      code === 0x2028 ||
      code === 0x2029
    ) {
      if (out === undefined) out = "";
      out += path.slice(lastClean, i);
      if (code === 0x5c) out += "\\\\";
      else if (code === 0x0a) out += "\\n";
      else if (code === 0x0d) out += "\\r";
      else if (code === 0x09) out += "\\t";
      else out += `\\u${code.toString(16).padStart(4, "0")}`;
      lastClean = i + 1;
    }
  }
  if (out === undefined) return path;
  return out + path.slice(lastClean);
}

/**
 * A compact tree of just the changed files with their line counts (and optional
 * `pr.diff` line ranges): what an AGENTIC reviewer gets instead of the full
 * inline diff. The agent then reads each file's hunks (and the surrounding
 * code) with its own tools, so a large PR's diff isn't re-sent in every turn's
 * prompt.
 */
export function renderFileTree(
  files: readonly DiffFile[],
  opts?: { readonly diffLineRanges?: DiffLineRangeMap },
): string {
  const seenByPath = new Map<string, number>();
  return files
    .map((f) => {
      const { added, removed } = patchStats(f.patch);
      const counts = f.patch
        ? ` (+${added} −${removed})`
        : " (binary/too large)";
      const occurrence = seenByPath.get(f.path) ?? 0;
      seenByPath.set(f.path, occurrence + 1);
      const entry = opts?.diffLineRanges?.get(f.path);
      const range = Array.isArray(entry)
        ? entry[occurrence]
        : (entry as DiffLineRange | undefined);
      const rangeSuffix = range
        ? ` [diff L${range.startLine}-${range.endLine}]`
        : "";
      return `- ${sanitizePromptPath(f.path)}${counts}${rangeSuffix}`;
    })
    .join("\n");
}

/** Test / generated / lockfile paths are lower-priority when an inline diff must be budgeted. */
const LOW_PRIORITY_DIFF_PATH =
  /(^|\/)(tests?|__tests__|__snapshots__|fixtures?|mocks?|e2e)\/|\.(test|spec|snap|lock|generated\.[a-z]+)\b|\.d\.ts$|\b(package-lock\.json|pnpm-lock\.yaml|bun\.lock|yarn\.lock|mix\.lock)$/i;

/** Max rendered diff length (chars) included in headless/fallback prompts. */
export const HEADLESS_DIFF_MAX_CHARS = 180_000;

/**
 * Return the set of file paths whose complete patch fits inside
 * `renderDiff(files, { maxChars })` without truncation or omission.
 */
export function diffFilesIncludedInBudget(
  files: readonly DiffFile[],
  maxChars: number,
): ReadonlySet<string> {
  if (maxChars <= 0) return new Set(files.map((f) => f.path));
  const ordered = [
    ...files.filter((f) => !LOW_PRIORITY_DIFF_PATH.test(f.path)),
    ...files.filter((f) => LOW_PRIORITY_DIFF_PATH.test(f.path)),
  ];
  const complete = new Set<string>();
  let includedCount = 0;
  let used = 0;
  for (const f of ordered) {
    const block = formatDiffFile(f);
    const sepLen = includedCount > 0 ? 2 : 0;
    if (used + sepLen + block.length <= maxChars) {
      complete.add(f.path);
      includedCount += 1;
      used += sepLen + block.length;
    } else if (includedCount === 0) {
      // Single oversized file is truncated to a prefix, not completely shown.
      includedCount += 1;
      used = maxChars;
    }
  }
  return complete;
}

/**
 * Partition `files` into headless diff batches that each fit inside
 * `maxChars` when rendered via `renderDiff(batch, { maxChars })`. Files that
 * individually exceed `maxChars` get their own single-file batch.
 */
export function partitionFilesForDiffBudget(
  files: readonly DiffFile[],
  maxChars: number,
): readonly (readonly DiffFile[])[] {
  if (files.length <= 1 || maxChars <= 0) {
    return files.length === 0 ? [] : [files];
  }
  const ordered = [
    ...files.filter((f) => !LOW_PRIORITY_DIFF_PATH.test(f.path)),
    ...files.filter((f) => LOW_PRIORITY_DIFF_PATH.test(f.path)),
  ];
  const batches: DiffFile[][] = [];
  let current: DiffFile[] = [];
  let used = 0;
  for (const f of ordered) {
    const blockLen = formatDiffFile(f).length;
    const sepLen = current.length > 0 ? 2 : 0;
    if (current.length > 0 && used + sepLen + blockLen > maxChars) {
      batches.push(current);
      current = [f];
      used = blockLen;
    } else {
      current.push(f);
      used += sepLen + blockLen;
    }
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/** Compact text of the diff for the prompt: path headers + patches.
 * When `opts.maxChars` is supplied (inline/fallback prompts), prioritizes
 * non-test, non-generated files first and appends a concise list of omitted
 * files instead of blowing the model's context window on huge PRs. */
export function renderDiff(
  files: readonly DiffFile[],
  opts?: { readonly maxChars?: number },
): string {
  const maxChars = opts?.maxChars;
  if (maxChars === undefined || maxChars <= 0) {
    return files.map(formatDiffFile).join("\n\n");
  }

  // Keep relative order within each priority tier so small/medium PRs render
  // identically while huge PRs drop tests/generated files before core source.
  const ordered = [
    ...files.filter((f) => !LOW_PRIORITY_DIFF_PATH.test(f.path)),
    ...files.filter((f) => LOW_PRIORITY_DIFF_PATH.test(f.path)),
  ];

  const included: string[] = [];
  const omitted: DiffFile[] = [];
  let used = 0;

  for (const f of ordered) {
    const block = formatDiffFile(f);
    const sepLen = included.length > 0 ? 2 : 0;
    if (used + sepLen + block.length <= maxChars) {
      included.push(block);
      used += sepLen + block.length;
    } else if (included.length === 0) {
      // Single giant file: include a truncated prefix so the model still sees
      // the start of the diff rather than an empty prompt.
      included.push(
        `${block.slice(0, Math.max(200, maxChars - 80))}\n... (truncated to inline diff budget)`,
      );
      used = maxChars;
    } else {
      omitted.push(f);
    }
  }

  if (omitted.length === 0) return included.join("\n\n");

  const summary = omitted
    .slice(0, 40)
    .map((f) => {
      const { added, removed } = patchStats(f.patch);
      return `- ${sanitizePromptPath(f.path)}${f.patch ? ` (+${added} −${removed})` : " (binary/too large)"}`;
    })
    .join("\n");
  const more =
    omitted.length > 40 ? `\n- ... and ${omitted.length - 40} more` : "";
  included.push(
    `(${omitted.length} additional file${omitted.length === 1 ? "" : "s"} omitted from inline diff due to size budget:\n${summary}${more})`,
  );
  return included.join("\n\n");
}

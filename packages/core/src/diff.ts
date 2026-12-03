/**
 * A changed file in the PR: its path and the unified-diff patch GitHub gives us.
 * `patch` can be undefined for binary or too-large files.
 */
export type DiffFile = {
  readonly path: string;
  readonly patch: string | undefined;
};

/**
 * The RIGHT-side line numbers in each file that GitHub will accept an inline
 * comment on — i.e. added (`+`) and context (` `) lines within a hunk. A
 * comment on any other line makes the whole createReview call 422, so we use
 * this to drop off-diff findings before posting.
 */
export function commentableLines(
  files: readonly DiffFile[],
): Map<string, Set<number>> {
  const map = new Map<string, Set<number>>();
  for (const file of files) {
    if (!file.patch) continue;
    const lines = new Set<number>();
    let newLine = 0;
    for (const raw of file.patch.split("\n")) {
      const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
      if (header) {
        newLine = Number(header[1]);
        continue;
      }
      if (raw.startsWith("-")) continue; // deleted line — not on RIGHT side
      if (raw.startsWith("+") || raw.startsWith(" ")) {
        lines.add(newLine);
        newLine += 1;
      }
      // "\ No newline at end of file" and empty lines don't advance the counter
    }
    map.set(file.path, lines);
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

/**
 * A compact tree of just the changed files with their line counts — what an
 * AGENTIC reviewer gets instead of the full inline diff. The agent then reads
 * each file's hunks (and the surrounding code) with its own tools, so a large
 * PR's diff isn't re-sent in every turn's prompt.
 */
export function renderFileTree(files: readonly DiffFile[]): string {
  return files
    .map((f) => {
      const { added, removed } = patchStats(f.patch);
      const counts = f.patch
        ? ` (+${added} −${removed})`
        : " (binary/too large)";
      return `- ${f.path}${counts}`;
    })
    .join("\n");
}

/** Test / generated / lockfile paths are lower-priority when an inline diff must be budgeted. */
const LOW_PRIORITY_DIFF_PATH =
  /(^|\/)(tests?|__tests__|__snapshots__|fixtures?|mocks?|e2e)\/|\.(test|spec|snap|lock|generated\.[a-z]+)\b|\.d\.ts$|\b(package-lock\.json|pnpm-lock\.yaml|bun\.lock|yarn\.lock|mix\.lock)$/i;

/** Compact text of the diff for the prompt: path headers + patches.
 * When `opts.maxChars` is supplied (inline/fallback prompts), prioritizes
 * non-test, non-generated files first and appends a concise list of omitted
 * files instead of blowing the model's context window on huge PRs. */
export function renderDiff(
  files: readonly DiffFile[],
  opts?: { readonly maxChars?: number },
): string {
  const formatFile = (f: DiffFile): string =>
    f.patch
      ? `### ${f.path}\n${f.patch}`
      : `### ${f.path}\n(no textual diff — binary or too large)`;

  const maxChars = opts?.maxChars;
  if (maxChars === undefined || maxChars <= 0) {
    return files.map(formatFile).join("\n\n");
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
    const block = formatFile(f);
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
      return `- ${f.path}${f.patch ? ` (+${added} −${removed})` : " (binary/too large)"}`;
    })
    .join("\n");
  const more =
    omitted.length > 40 ? `\n- ... and ${omitted.length - 40} more` : "";
  included.push(
    `(${omitted.length} additional file${omitted.length === 1 ? "" : "s"} omitted from inline diff due to size budget:\n${summary}${more})`,
  );
  return included.join("\n\n");
}

import { readFileSync } from "node:fs";

import type { Logger } from "@loupe/logger";
import { parseSync } from "oxc-parser";

import { rightSideDiffLines, rightSideRangeText, type DiffFile } from "./diff";
import { resolveWithin } from "./paths";
import type { Finding } from "./types";

export type ValidationResult = {
  /** Findings whose (path, line) is inline-commentable on the PR. */
  readonly inline: readonly Finding[];
  /** Findings pointing off-diff, surfaced in the summary body instead. */
  readonly dropped: readonly Finding[];
  /** Count of committable suggestions stripped because AST parsing regressed. */
  readonly astRejectedSuggestions: number;
};

export type ValidateFindingsOptions = {
  /** Repository root on disk; when set, TS/JS suggestions are AST-validated against head files. */
  readonly workdir?: string;
  readonly logger?: Logger;
};

export type AstSuggestionValidation = {
  readonly ok: boolean;
  readonly originalErrors: number;
  readonly patchedErrors: number;
  readonly reason?: string;
};

const TS_JS_FILE_RE = /\.(?:[cm]?[jt]sx?)$/i;

/**
 * Splice `suggestion` into `originalSource` over the inclusive 1-based line
 * range `[startLine..endLine]` and compare `oxc-parser` syntax error counts
 * between the full original head file and the full patched file.
 *
 * Parsing both full files (never a bare snippet) handles pre-existing syntax
 * errors cleanly: a suggestion is rejected only when the patched file has
 * strictly more syntax errors than the original head file, or when the line
 * range is out of bounds.
 */
export function validateSuggestionAst(
  filePath: string,
  originalSource: string,
  startLine: number,
  endLine: number,
  suggestion: string,
): AstSuggestionValidation {
  const normalizedOriginal = originalSource.replace(/\r\n/g, "\n");
  const hasTrailingNewline = normalizedOriginal.endsWith("\n");
  const rawLines = normalizedOriginal.split("\n");
  const lines = hasTrailingNewline ? rawLines.slice(0, -1) : rawLines;

  if (startLine < 1 || endLine < startLine || endLine > lines.length) {
    return {
      ok: false,
      originalErrors: 0,
      patchedErrors: 0,
      reason: `line range ${startLine}..${endLine} out of bounds for ${lines.length}-line file`,
    };
  }

  const replacementLines = suggestion.replace(/\r\n/g, "\n").split("\n");
  const patchedLines = [
    ...lines.slice(0, startLine - 1),
    ...replacementLines,
    ...lines.slice(endLine),
  ];
  const patchedSource =
    patchedLines.join("\n") + (hasTrailingNewline ? "\n" : "");

  const originalParsed = parseSync(filePath, normalizedOriginal, {
    sourceType: "unambiguous",
  });
  const patchedParsed = parseSync(filePath, patchedSource, {
    sourceType: "unambiguous",
  });
  const originalErrors = originalParsed.errors.length;
  const patchedErrors = patchedParsed.errors.length;

  if (patchedErrors > originalErrors) {
    const firstMsg = patchedParsed.errors[0]?.message;
    return {
      ok: false,
      originalErrors,
      patchedErrors,
      reason: firstMsg
        ? `introduced syntax error (${originalErrors} -> ${patchedErrors}): ${firstMsg}`
        : `introduced syntax errors (${originalErrors} -> ${patchedErrors})`,
    };
  }

  return { ok: true, originalErrors, patchedErrors };
}

/**
 * How far a finding's line may be snapped to the nearest commentable line before
 * we give up and demote it to a note. Models (especially agentic ones reading
 * whole files) routinely land a few lines off the exact diff line; snapping keeps
 * those as real inline comments instead of losing them to the summary.
 */
const SNAP_WINDOW = 10;

function withoutStartLine(f: Finding): Finding {
  const { startLine: _startLine, ...rest } = f;
  return rest;
}

function withoutSuggestion(f: Finding): Finding {
  const { suggestion: _suggestion, ...rest } = f;
  return rest;
}

function withoutRangeAndSuggestion(f: Finding): Finding {
  const { startLine: _startLine, suggestion: _suggestion, ...rest } = f;
  return rest;
}

/**
 * Split findings into inline review comments and off-diff notes. GitHub only
 * accepts comments on lines in the diff (an off-diff comment 422s the whole
 * review), so a finding whose exact line isn't commentable is snapped to the
 * nearest commentable line in the same file within SNAP_WINDOW; only findings
 * with no nearby anchor (or on an unchanged file) degrade to a summary note.
 *
 * Also sanitizes multi-line anchors (`startLine`..`line`) and committable
 * `suggestion` payloads against the diff hunks:
 * - Snapped findings drop both `startLine` and `suggestion` so a committable
 *   suggestion is never posted against the wrong line.
 * - `startLine === line` drops `startLine` while keeping `suggestion`.
 * - `startLine > line` or any range crossing/escaping a contiguous RIGHT-side
 *   diff hunk drops both `startLine` and `suggestion`.
 * - No-op suggestions identical to the current RIGHT-side text are dropped.
 * - For TS/JS files when `opts.workdir` is set and the head file is readable
 *   on disk, suggestions are spliced into the full head file and parsed with
 *   `oxc-parser`; any suggestion that increases syntax error count is dropped
 *   while preserving the finding and its prose fix.
 */
export function validateFindings(
  findings: readonly Finding[],
  files: readonly DiffFile[],
  opts?: ValidateFindingsOptions,
): ValidationResult {
  const rightLines = rightSideDiffLines(files);
  const sorted = new Map<string, number[]>();
  for (const [path, fileLines] of rightLines) {
    sorted.set(
      path,
      [...fileLines.keys()].sort((a, b) => a - b),
    );
  }

  const headFileCache = new Map<string, string | null>();
  const readHeadFile = (relPath: string): string | null => {
    if (!opts?.workdir) return null;
    if (headFileCache.has(relPath)) {
      return headFileCache.get(relPath) ?? null;
    }
    let content: string | null = null;
    try {
      const absPath = resolveWithin(opts.workdir, relPath);
      content = readFileSync(absPath, "utf8");
    } catch {
      content = null;
    }
    headFileCache.set(relPath, content);
    return content;
  };

  const inline: Finding[] = [];
  const dropped: Finding[] = [];
  let astRejectedSuggestions = 0;
  for (const f of findings) {
    const fileLines = rightLines.get(f.path);
    if (fileLines?.has(f.line)) {
      let validated: Finding = f;
      if (validated.startLine !== undefined) {
        if (validated.startLine === validated.line) {
          validated = withoutStartLine(validated);
        } else if (
          validated.startLine > validated.line ||
          rightSideRangeText(fileLines, validated.startLine, validated.line) ===
            undefined
        ) {
          validated = withoutRangeAndSuggestion(validated);
        }
      }
      if (validated.suggestion !== undefined) {
        const rangeStart = validated.startLine ?? validated.line;
        const currentText = rightSideRangeText(
          fileLines,
          rangeStart,
          validated.line,
        );
        if (
          currentText === undefined ||
          validated.suggestion.replace(/\r\n/g, "\n") === currentText
        ) {
          validated = withoutSuggestion(validated);
        } else if (opts?.workdir && TS_JS_FILE_RE.test(validated.path)) {
          const headSource = readHeadFile(validated.path);
          if (headSource !== null) {
            try {
              const astCheck = validateSuggestionAst(
                validated.path,
                headSource,
                rangeStart,
                validated.line,
                validated.suggestion,
              );
              if (!astCheck.ok) {
                astRejectedSuggestions += 1;
                opts.logger?.warn(
                  "Dropped committable suggestion that failed AST validation",
                  {
                    path: validated.path,
                    startLine: rangeStart,
                    line: validated.line,
                    originalErrors: astCheck.originalErrors,
                    patchedErrors: astCheck.patchedErrors,
                    reason: astCheck.reason,
                  },
                );
                validated = withoutSuggestion(validated);
              }
            } catch (err) {
              opts.logger?.warn("AST suggestion validation threw; skipping", {
                path: validated.path,
                line: validated.line,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          }
        }
      }
      inline.push(validated);
      continue;
    }
    const near = fileLines
      ? nearestLine(sorted.get(f.path) ?? [], f.line)
      : undefined;
    if (near !== undefined && Math.abs(near - f.line) <= SNAP_WINDOW) {
      inline.push({ ...withoutRangeAndSuggestion(f), line: near });
    } else {
      dropped.push(f);
    }
  }
  return { inline, dropped, astRejectedSuggestions };
}

function nearestLine(
  lines: readonly number[],
  target: number,
): number | undefined {
  let best: number | undefined;
  let bestDist = Infinity;
  for (const l of lines) {
    const d = Math.abs(l - target);
    if (d < bestDist) {
      bestDist = d;
      best = l;
    }
  }
  return best;
}

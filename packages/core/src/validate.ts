import { rightSideDiffLines, rightSideRangeText, type DiffFile } from "./diff";
import type { Finding } from "./types";

export type ValidationResult = {
  /** Findings whose (path, line) is inline-commentable on the PR. */
  readonly inline: readonly Finding[];
  /** Findings pointing off-diff, surfaced in the summary body instead. */
  readonly dropped: readonly Finding[];
};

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
 */
export function validateFindings(
  findings: readonly Finding[],
  files: readonly DiffFile[],
): ValidationResult {
  const rightLines = rightSideDiffLines(files);
  const sorted = new Map<string, number[]>();
  for (const [path, fileLines] of rightLines) {
    sorted.set(
      path,
      [...fileLines.keys()].sort((a, b) => a - b),
    );
  }

  const inline: Finding[] = [];
  const dropped: Finding[] = [];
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
  return { inline, dropped };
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

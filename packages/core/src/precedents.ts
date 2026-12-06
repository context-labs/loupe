import { existsSync, readFileSync, statSync } from "node:fs";

import picomatch from "picomatch";

import { resolveWithin } from "./paths";

export const DEFAULT_PRECEDENTS_MAX_CHARS = 6_000;

const TRUNCATION_SUFFIX = "\n... (truncated)";

export type PrecedentSection = {
  /** Raw heading text after `## ` (or `"global"` for preamble text). */
  readonly scope: string;
  // Parsed scope globs (for example ["**/*.mdx", "**/*.md"] or ["*"] for global).
  readonly globs: readonly string[];
  /** True when the section applies to every PR (`global`, `*`, or preamble). */
  readonly global: boolean;
  /** Trimmed Markdown body of the section. */
  readonly body: string;
};

function parseScopeTokens(rawScope: string): {
  readonly globs: readonly string[];
  readonly global: boolean;
} {
  const tokens = rawScope
    .split(",")
    .map((part) =>
      part
        .trim()
        .replace(/^`+|`+$/g, "")
        .trim(),
    )
    .filter(Boolean);
  const isGlobal = tokens.some(
    (token) => token.toLowerCase() === "global" || token === "*",
  );
  return {
    globs: isGlobal ? ["*"] : tokens,
    global: isGlobal,
  };
}

/**
 * Strip leading H1 document title lines (e.g. `# Learned Precedents`) from a
 * preamble block before the first `## <scope>` heading so a bare file title
 * does not produce a vacuous global section.
 */
function cleanPreamble(lines: readonly string[]): string {
  const remaining = [...lines];
  while (remaining.length > 0) {
    const first = remaining[0]?.trim() ?? "";
    if (first === "" || /^#\s+/.test(first)) {
      remaining.shift();
    } else {
      break;
    }
  }
  return remaining.join("\n").trim();
}

// Parse a Markdown precedents file into scoped sections headed by `## <scope>`.
// `<scope>` may be `global`, `*`, or one or more comma-separated globs
// (for example `## inference/apps/worker-images/**` or `## **/*.mdx, **/*.md`).
// Non-empty bullets or prose before the first `##` heading are treated as `global`.
export function parsePrecedents(markdown: string): PrecedentSection[] {
  const lines = markdown.split(/\r?\n/);
  const sections: PrecedentSection[] = [];
  let currentScope: string | undefined;
  let currentLines: string[] = [];
  let inFence = false;
  let fenceChar = "";

  const flush = (): void => {
    if (currentScope === undefined) {
      const preamble = cleanPreamble(currentLines);
      if (preamble) {
        sections.push({
          scope: "global",
          globs: ["*"],
          global: true,
          body: preamble,
        });
      }
      return;
    }
    const body = currentLines.join("\n").trim();
    if (!body) return;
    const { globs, global } = parseScopeTokens(currentScope);
    if (globs.length === 0) return;
    sections.push({
      scope: currentScope,
      globs,
      global,
      body,
    });
  };

  for (const line of lines) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]?.[0] ?? "";
      if (!inFence) {
        inFence = true;
        fenceChar = marker;
      } else if (marker === fenceChar) {
        inFence = false;
        fenceChar = "";
      }
      currentLines.push(line);
      continue;
    }

    if (!inFence) {
      const headingMatch = /^##\s+(.+?)\s*$/.exec(line);
      if (headingMatch?.[1]) {
        flush();
        currentScope = headingMatch[1].trim();
        currentLines = [];
        continue;
      }
    }

    currentLines.push(line);
  }

  flush();
  return sections;
}

function sectionMatchesPaths(
  section: PrecedentSection,
  changedPaths: readonly string[],
): boolean {
  if (section.global) return true;
  if (changedPaths.length === 0 || section.globs.length === 0) return false;
  try {
    const match = picomatch([...section.globs], { dot: true });
    return changedPaths.some((p) => match(p));
  } catch {
    return false;
  }
}

function truncateCleanly(text: string, budget: number): string {
  if (budget <= 0) return "";
  if (text.length <= budget) return text;
  if (budget <= TRUNCATION_SUFFIX.length) {
    return text.slice(0, budget);
  }
  const usable = budget - TRUNCATION_SUFFIX.length;
  const slice = text.slice(0, usable);
  const lastNewline = slice.lastIndexOf("\n");
  const base = lastNewline > 0 ? slice.slice(0, lastNewline) : slice;
  return `${base.trimEnd()}${TRUNCATION_SUFFIX}`;
}

/**
 * Filter a precedents Markdown document to only `global`/`*` sections plus
 * sections whose globs match at least one path in `changedPaths`, bounded
 * cleanly to `maxChars`.
 */
export function selectPrecedents(
  markdown: string,
  changedPaths: readonly string[],
  maxChars = DEFAULT_PRECEDENTS_MAX_CHARS,
): string {
  if (maxChars <= 0 || !markdown.trim()) return "";
  const matched = parsePrecedents(markdown).filter((section) =>
    sectionMatchesPaths(section, changedPaths),
  );
  if (matched.length === 0) return "";

  const rendered = matched.map(
    (section) => `## ${section.scope}\n${section.body}`,
  );
  const parts: string[] = [];
  let used = 0;

  for (const block of rendered) {
    const sep = parts.length > 0 ? "\n\n" : "";
    if (used + sep.length + block.length <= maxChars) {
      parts.push(block);
      used += sep.length + block.length;
      continue;
    }

    const remaining = maxChars - used - sep.length;
    if (parts.length === 0) {
      return truncateCleanly(block, maxChars);
    }
    if (remaining > TRUNCATION_SUFFIX.length + 20) {
      const partial = truncateCleanly(block, remaining);
      if (partial.includes("\n")) {
        parts.push(partial);
      }
    } else if (used + TRUNCATION_SUFFIX.length <= maxChars) {
      return `${parts.join("\n\n")}${TRUNCATION_SUFFIX}`;
    } else {
      return truncateCleanly(parts.join("\n\n"), maxChars);
    }
    break;
  }

  return parts.join("\n\n");
}

/**
 * Safely read and filter a precedents Markdown file within `workdir`.
 * Returns `""` when the file is missing, unreadable, or outside `workdir`
 * (never throws on a missing optional file or path traversal).
 */
export function loadPrecedentsFile(
  workdir: string,
  filePath: string,
  changedPaths: readonly string[],
  maxChars = DEFAULT_PRECEDENTS_MAX_CHARS,
): string {
  try {
    const abs = resolveWithin(workdir, filePath);
    if (!existsSync(abs) || !statSync(abs).isFile()) return "";
    const markdown = readFileSync(abs, "utf8");
    return selectPrecedents(markdown, changedPaths, maxChars);
  } catch {
    return "";
  }
}

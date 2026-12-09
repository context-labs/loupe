import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

import { severityRank, type FindingProof, type Severity } from "./types";

export type CrossFilePermalink = {
  readonly path: string;
  readonly startLine: number;
  readonly endLine?: number;
  readonly label: string;
  readonly permalinkUrl: string;
};

export type EnrichCitationsOptions = {
  readonly owner: string;
  readonly repo: string;
  readonly headSha: string;
  readonly knownPaths: readonly string[];
  readonly currentPath?: string;
  readonly maxPermalinkCards?: number;
};

export type AiAgentPromptInput = {
  readonly severity: Severity;
  readonly path: string;
  readonly line: number;
  readonly startLine?: number;
  readonly title?: string;
  readonly body: string;
  readonly proof?: FindingProof;
  readonly reviewerName?: string;
};

export type AggregatePromptFinding = {
  readonly severity: Severity;
  readonly reviewer: string;
  readonly path: string;
  readonly line: number;
  readonly startLine?: number;
  readonly title: string;
  readonly bodyBrief?: string;
  readonly hasSuggestion?: boolean;
  readonly hasProof?: boolean;
};

export type LoupeDrawerKind =
  | "verified-repro"
  | "referenced-code"
  | "ai-prompt";

type MdastPosition = {
  readonly start: { readonly offset?: number };
  readonly end: { readonly offset?: number };
};

type MdastNode = {
  readonly type: string;
  readonly value?: string;
  readonly lang?: string | null;
  readonly position?: MdastPosition;
  readonly children?: readonly MdastNode[];
};

type OffsetRange = {
  readonly start: number;
  readonly end: number;
};

type TextEdit = {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
};

const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const DEFAULT_MAX_PERMALINK_CARDS = 2;
const DEFAULT_FINDING_BODY_MAX_CHARS = 1200;
const DEFAULT_AGGREGATE_MAX_CHARS = 6000;
const AGGREGATE_BRIEF_MAX_CHARS = 240;

const KNOWN_EXTENSIONS: ReadonlySet<string> = new Set([
  "ts",
  "tsx",
  "mts",
  "cts",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "py",
  "rs",
  "go",
  "ex",
  "exs",
  "rb",
  "java",
  "kt",
  "swift",
  "c",
  "cc",
  "cpp",
  "h",
  "hpp",
  "cs",
  "php",
  "sql",
  "yaml",
  "yml",
  "json",
  "jsonc",
  "toml",
  "md",
  "mdx",
  "sh",
  "css",
  "scss",
  "html",
  "vue",
  "svelte",
  "tf",
  "proto",
  "graphql",
  "prisma",
  "dockerfile",
  "tla",
  "cfg",
]);

const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s<>()[\]"'`]+/;
const BACKTICK_CITATION_RE =
  /^([^\s`]+?)(?::(\d+)(?:-(\d+))?|#L(\d+)(?:-L(\d+))?)$/;
const PROSE_CITATION_RE =
  /^((?:\.\/|\/)?[A-Za-z0-9_@][A-Za-z0-9_./@+-]*?)(?::(\d+)(?:-(\d+))?|#L(\d+)(?:-L(\d+))?)(?=$|[\s),.;!?\]'"`>]|:(?![\d/]))/;
const BLOCKQUOTE_CONT_RE = /^(?:[ ]{0,3}>[ ]?)+/;

const HTML_TOKEN_RE =
  /<!--(?:[\s\S]*?-->|[\s\S]*$)|<(\/?)([a-zA-Z][a-zA-Z0-9-]*)(?:\s[^<>]*?)?(\/?)>/g;
const DETAILS_HTML_TOKEN_RE =
  /<!--(?:[\s\S]*?-->|[\s\S]*$)|<(\/?)details(?:\s[^>]*)?>/gi;
const SUMMARY_TAG_RE = /^<summary>[\s\S]*?<\/summary>/i;

const SKIP_HTML_TAGS: ReadonlySet<string> = new Set(["a", "code", "pre"]);
const PROTECTED_NODE_TYPES: ReadonlySet<string> = new Set([
  "code",
  "link",
  "linkReference",
  "image",
  "imageReference",
  "definition",
  "footnoteReference",
]);

function parseGfmAst(markdown: string): MdastNode {
  return fromMarkdown(markdown, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  });
}

function nodeOffsets(node: MdastNode): OffsetRange | null {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start === undefined || end === undefined || end < start) return null;
  return { start, end };
}

function applyEdits(source: string, edits: readonly TextEdit[]): string {
  if (edits.length === 0) return source;
  const sorted = [...edits].sort((a, b) => a.start - b.start);
  let out = "";
  let cursor = 0;
  for (const edit of sorted) {
    if (edit.start < cursor || edit.end < edit.start) continue;
    out += source.slice(cursor, edit.start);
    out += edit.replacement;
    cursor = edit.end;
  }
  out += source.slice(cursor);
  return out;
}

function expandBlockRemovalRange(
  markdown: string,
  range: OffsetRange,
): OffsetRange {
  let start = range.start;
  let end = range.end;

  let lineStart = start;
  while (lineStart > 0 && markdown[lineStart - 1] !== "\n") {
    lineStart--;
  }
  const linePrefix = markdown.slice(lineStart, start);
  const atLineStart = /^[ \t]*(?:>[ \t]*)*$/.test(linePrefix);

  let lineEnd = end;
  while (
    lineEnd < markdown.length &&
    (markdown[lineEnd] === " " || markdown[lineEnd] === "\t")
  ) {
    lineEnd++;
  }
  const hasCrlf = markdown.slice(lineEnd, lineEnd + 2) === "\r\n";
  const hasLf = !hasCrlf && markdown[lineEnd] === "\n";
  const atLineEnd = lineEnd === markdown.length || hasCrlf || hasLf;

  if (atLineStart && atLineEnd) {
    start = lineStart;
    end = hasCrlf ? lineEnd + 2 : hasLf ? lineEnd + 1 : lineEnd;
  }

  return { start, end };
}

function normalizeRepoPath(raw: string): string {
  return raw.replace(/^(?:\.\/|\/)+/, "");
}

function encodeRepoPath(repoPath: string): string {
  return repoPath
    .split("/")
    .map((segment) =>
      encodeURIComponent(segment).replace(/\(/g, "%28").replace(/\)/g, "%29"),
    )
    .join("/");
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function hasKnownExtension(repoPath: string): boolean {
  const slashIdx = repoPath.lastIndexOf("/");
  const base = slashIdx === -1 ? repoPath : repoPath.slice(slashIdx + 1);
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === base.length - 1) return false;
  return KNOWN_EXTENSIONS.has(base.slice(dotIdx + 1).toLowerCase());
}

type PathIndex = {
  readonly exact: ReadonlySet<string>;
  readonly all: readonly string[];
};

function buildPathIndex(knownPaths: readonly string[]): PathIndex {
  const exact = new Set<string>();
  for (const raw of knownPaths) {
    const normalized = normalizeRepoPath(raw.trim());
    if (normalized.length > 0) exact.add(normalized);
  }
  return { exact, all: [...exact] };
}

function resolveKnownPath(
  candidate: string,
  index: PathIndex,
  requireExtensionOrExact: boolean,
): string | null {
  const normalized = normalizeRepoPath(candidate);
  if (normalized.length === 0 || normalized === "." || normalized === "..") {
    return null;
  }
  if (index.exact.has(normalized)) return normalized;
  if (requireExtensionOrExact && !hasKnownExtension(normalized)) return null;

  const suffix = `/${normalized}`;
  let match: string | null = null;
  for (const path of index.all) {
    if (path.endsWith(suffix)) {
      if (match !== null) return null;
      match = path;
    }
  }
  return match;
}

type ParsedLineRange = {
  readonly startLine: number;
  readonly endLine?: number;
};

function parseLineRange(
  startRaw: string | undefined,
  endRaw: string | undefined,
): ParsedLineRange | null {
  if (startRaw === undefined) return null;
  const startLine = Number(startRaw);
  if (!Number.isSafeInteger(startLine) || startLine < 1) return null;
  if (endRaw === undefined) return { startLine };
  const endLine = Number(endRaw);
  if (!Number.isSafeInteger(endLine) || endLine < startLine) return null;
  return { startLine, endLine };
}

function buildBlobUrl(
  owner: string,
  repo: string,
  headSha: string,
  resolvedPath: string,
  range: ParsedLineRange,
): string {
  const anchor =
    range.endLine !== undefined
      ? `#L${range.startLine}-L${range.endLine}`
      : `#L${range.startLine}`;
  return `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/blob/${encodeURIComponent(headSha)}/${encodeRepoPath(resolvedPath)}${anchor}`;
}

function formatLocation(
  path: string,
  line: number,
  startLine?: number,
): string {
  return startLine !== undefined && startLine < line
    ? `${path}:${startLine}-${line}`
    : `${path}:${line}`;
}

function matchesLoupeDrawerSummary(
  summaryLine: string,
  kinds: ReadonlySet<LoupeDrawerKind>,
): boolean {
  if (
    kinds.has("verified-repro") &&
    /^<summary>Verified repro\b[\s\S]*<\/summary>$/i.test(summaryLine)
  ) {
    return true;
  }
  if (
    kinds.has("referenced-code") &&
    /^<summary>Referenced code:\s*[\s\S]+<\/summary>$/i.test(summaryLine)
  ) {
    return true;
  }
  if (
    kinds.has("ai-prompt") &&
    /^<summary>Prompt for AI agent(?:\s*\([^)]*\))?<\/summary>$/i.test(
      summaryLine,
    )
  ) {
    return true;
  }
  return false;
}

function stripLeadingQuotePrefixes(text: string): string {
  return text.replace(/^[ \t]*(?:>[ \t]?)+/gm, "").trimStart();
}

function extractImmediateSummary(
  siblings: readonly MdastNode[],
  nodeIdx: number,
  markdown: string,
  afterOpenOffset: number,
  currentNodeEnd: number,
): string | null {
  const restInCurrent = stripLeadingQuotePrefixes(
    markdown.slice(afterOpenOffset, currentNodeEnd),
  );
  if (restInCurrent.length > 0) {
    const m = SUMMARY_TAG_RE.exec(restInCurrent);
    return m !== null ? m[0].trim() : null;
  }
  const next = siblings[nodeIdx + 1];
  if (next === undefined || next.type !== "html") return null;
  const nextPos = nodeOffsets(next);
  if (nextPos === null) return null;
  const nextTrimmed = stripLeadingQuotePrefixes(
    markdown.slice(nextPos.start, nextPos.end),
  );
  const m = SUMMARY_TAG_RE.exec(nextTrimmed);
  return m !== null ? m[0].trim() : null;
}

function findDetailsRangesInSiblings(
  siblings: readonly MdastNode[],
  markdown: string,
  matchSummary: ((summaryTag: string) => boolean) | null,
  ranges: OffsetRange[],
): void {
  let openStart: number | null = null;
  let depth = 0;

  for (let idx = 0; idx < siblings.length; idx++) {
    const node = siblings[idx];
    if (node === undefined || node.type !== "html") continue;
    const pos = nodeOffsets(node);
    if (pos === null) continue;
    const raw = markdown.slice(pos.start, pos.end);

    DETAILS_HTML_TOKEN_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = DETAILS_HTML_TOKEN_RE.exec(raw)) !== null) {
      const closingSlash = match[1];
      if (closingSlash === undefined) continue;
      const isClosing = closingSlash === "/";
      const tokenStart = pos.start + match.index;
      const tokenEnd = tokenStart + match[0].length;

      if (openStart === null) {
        if (isClosing) continue;
        if (matchSummary !== null) {
          const summary = extractImmediateSummary(
            siblings,
            idx,
            markdown,
            tokenEnd,
            pos.end,
          );
          if (summary === null || !matchSummary(summary)) continue;
        }
        openStart = tokenStart;
        depth = 1;
      } else if (!isClosing) {
        depth++;
      } else {
        depth--;
        if (depth === 0) {
          ranges.push({ start: openStart, end: tokenEnd });
          openStart = null;
        }
      }
    }
  }
}

/**
 * Strip Loupe-generated `<details>` drawers (Verified repro, Referenced code,
 * Prompt for AI agent) using GFM AST HTML nodes so literal `<details>` or
 * `</details>` inside fenced/indented code blocks are ignored.
 */
export function stripLoupeDrawers(
  markdown: string,
  kinds: readonly LoupeDrawerKind[] = [
    "verified-repro",
    "referenced-code",
    "ai-prompt",
  ],
): string {
  const kindSet = new Set<LoupeDrawerKind>(kinds);
  const tree = parseGfmAst(markdown);
  const ranges: OffsetRange[] = [];

  if (kindSet.size > 0) {
    const matchSummary = (summary: string): boolean =>
      matchesLoupeDrawerSummary(summary, kindSet);
    const collect = (node: MdastNode): void => {
      if (node.type === "code" || node.type === "inlineCode") return;
      if (node.children === undefined) return;
      findDetailsRangesInSiblings(
        node.children,
        markdown,
        matchSummary,
        ranges,
      );
      for (const child of node.children) {
        collect(child);
      }
    };
    collect(tree);
  }

  const edits: TextEdit[] = ranges.map((range) => {
    const expanded = expandBlockRemovalRange(markdown, range);
    return { start: expanded.start, end: expanded.end, replacement: "" };
  });

  return applyEdits(markdown, edits)
    .replace(/\r?\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function updateSkippedHtmlTagDepth(
  htmlValue: string,
  tagDepth: Record<string, number>,
): void {
  HTML_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = HTML_TOKEN_RE.exec(htmlValue)) !== null) {
    const tagName = match[2]?.toLowerCase();
    if (tagName === undefined || !SKIP_HTML_TAGS.has(tagName)) continue;
    if (match[3] === "/") continue;
    const isClosing = match[1] === "/";
    const cur = tagDepth[tagName] ?? 0;
    tagDepth[tagName] = isClosing ? Math.max(0, cur - 1) : cur + 1;
  }
}

function isProseBoundaryBefore(
  markdown: string,
  raw: string,
  localIndex: number,
  baseOffset: number,
): boolean {
  if (localIndex === 0) {
    if (baseOffset === 0) return true;
    const prevInDoc = markdown[baseOffset - 1];
    return prevInDoc !== undefined && /[\s*_~>|([,]/.test(prevInDoc);
  }
  const prev = raw[localIndex - 1];
  return (
    prev !== undefined &&
    (prev === "(" || prev === "," || prev === "[" || /\s/.test(prev))
  );
}

/**
 * Deterministically links file:line citations in Markdown against known repo
 * paths while leaving code blocks, existing links, autolinks, reference links,
 * images, raw URLs, HTML tags, and ambiguous basenames untouched.
 */
export function enrichMarkdownCitations(
  markdown: string,
  opts: EnrichCitationsOptions,
): {
  readonly markdown: string;
  readonly crossFilePermalinks: readonly CrossFilePermalink[];
} {
  if (
    markdown.length === 0 ||
    opts.knownPaths.length === 0 ||
    opts.owner.trim().length === 0 ||
    opts.repo.trim().length === 0 ||
    opts.headSha.trim().length === 0
  ) {
    return { markdown, crossFilePermalinks: [] };
  }

  const index = buildPathIndex(opts.knownPaths);
  if (index.all.length === 0) {
    return { markdown, crossFilePermalinks: [] };
  }

  const normalizedCurrentPath =
    opts.currentPath !== undefined
      ? normalizeRepoPath(opts.currentPath.trim())
      : undefined;
  const canCollectPermalinks = FULL_SHA_RE.test(opts.headSha);
  const maxPermalinks = opts.maxPermalinkCards ?? DEFAULT_MAX_PERMALINK_CARDS;
  const seenPermalinks = new Set<string>();
  const crossFilePermalinks: CrossFilePermalink[] = [];

  const recordCitation = (
    resolvedPath: string,
    range: ParsedLineRange,
  ): string => {
    const permalinkUrl = buildBlobUrl(
      opts.owner,
      opts.repo,
      opts.headSha,
      resolvedPath,
      range,
    );
    if (
      canCollectPermalinks &&
      crossFilePermalinks.length < maxPermalinks &&
      resolvedPath !== normalizedCurrentPath
    ) {
      const dedupeKey = `${resolvedPath}:${range.startLine}:${range.endLine ?? ""}`;
      if (!seenPermalinks.has(dedupeKey)) {
        seenPermalinks.add(dedupeKey);
        const label =
          range.endLine !== undefined
            ? `${resolvedPath}:${range.startLine}-${range.endLine}`
            : `${resolvedPath}:${range.startLine}`;
        crossFilePermalinks.push({
          path: resolvedPath,
          startLine: range.startLine,
          ...(range.endLine !== undefined ? { endLine: range.endLine } : {}),
          label,
          permalinkUrl,
        });
      }
    }
    return permalinkUrl;
  };

  const tagDepth: Record<string, number> = { a: 0, code: 0, pre: 0 };
  const insideSkippedTag = (): boolean =>
    (tagDepth.a ?? 0) > 0 ||
    (tagDepth.code ?? 0) > 0 ||
    (tagDepth.pre ?? 0) > 0;

  const edits: TextEdit[] = [];

  const scanProseNode = (pos: OffsetRange): void => {
    const raw = markdown.slice(pos.start, pos.end);
    let i = 0;
    let atQuoteLineStart = false;

    while (i < raw.length) {
      const ch = raw[i];

      if (ch === "\n") {
        i++;
        const quoteCont = BLOCKQUOTE_CONT_RE.exec(raw.slice(i));
        if (quoteCont !== null) {
          i += quoteCont[0].length;
          atQuoteLineStart = true;
        } else {
          atQuoteLineStart = false;
        }
        continue;
      }

      if (
        ch !== undefined &&
        /[a-zA-Z]/.test(ch) &&
        (i === 0 || !/[A-Za-z0-9+.-]/.test(raw[i - 1] ?? ""))
      ) {
        const urlMatch = URL_SCHEME_RE.exec(raw.slice(i));
        if (urlMatch !== null) {
          i += urlMatch[0].length;
          atQuoteLineStart = false;
          continue;
        }
      }

      const boundary =
        atQuoteLineStart || isProseBoundaryBefore(markdown, raw, i, pos.start);
      atQuoteLineStart = false;

      if (boundary) {
        const proseMatch = PROSE_CITATION_RE.exec(raw.slice(i));
        if (proseMatch !== null) {
          const matchedText = proseMatch[0];
          const rawPath = proseMatch[1];
          const range = parseLineRange(
            proseMatch[2] ?? proseMatch[4],
            proseMatch[3] ?? proseMatch[5],
          );
          if (rawPath !== undefined && range !== null) {
            const resolved = resolveKnownPath(rawPath, index, true);
            if (resolved !== null) {
              const url = recordCitation(resolved, range);
              edits.push({
                start: pos.start + i,
                end: pos.start + i + matchedText.length,
                replacement: `[\`${matchedText}\`](${url})`,
              });
              i += matchedText.length;
              continue;
            }
          }
        }
      }

      i++;
    }
  };

  const visit = (node: MdastNode): void => {
    if (PROTECTED_NODE_TYPES.has(node.type)) return;

    if (node.type === "html") {
      if (node.value !== undefined) {
        updateSkippedHtmlTagDepth(node.value, tagDepth);
      }
      return;
    }

    if (node.type === "inlineCode") {
      if (insideSkippedTag()) return;
      const pos = nodeOffsets(node);
      if (pos === null) return;
      const raw = markdown.slice(pos.start, pos.end);
      if (
        raw.length < 2 ||
        !raw.startsWith("`") ||
        raw.startsWith("``") ||
        !raw.endsWith("`") ||
        raw.endsWith("``")
      ) {
        return;
      }
      const inner = raw.slice(1, -1);
      if (inner.includes("\n")) return;
      const m = BACKTICK_CITATION_RE.exec(inner);
      if (m === null) return;
      const rawPath = m[1];
      const range = parseLineRange(m[2] ?? m[4], m[3] ?? m[5]);
      if (rawPath === undefined || range === null) return;
      const resolved = resolveKnownPath(rawPath, index, false);
      if (resolved === null) return;
      const url = recordCitation(resolved, range);
      edits.push({
        start: pos.start,
        end: pos.end,
        replacement: `[\`${inner}\`](${url})`,
      });
      return;
    }

    if (node.type === "text") {
      if (insideSkippedTag()) return;
      const pos = nodeOffsets(node);
      if (pos !== null) scanProseNode(pos);
      return;
    }

    if (node.children !== undefined) {
      for (const child of node.children) {
        visit(child);
      }
    }
  };

  visit(parseGfmAst(markdown));

  return {
    markdown: applyEdits(markdown, edits),
    crossFilePermalinks,
  };
}

/**
 * Renders collapsible drawers containing standalone GitHub permalink URLs so
 * GitHub expands native code embed cards on demand.
 */
export function formatReferencedCodeDrawers(
  permalinks: readonly CrossFilePermalink[],
): string {
  if (permalinks.length === 0) return "";
  return permalinks
    .map(
      (p) =>
        `<details>\n<summary>Referenced code: <code>${escapeHtml(p.label)}</code></summary>\n\n${p.permalinkUrl}\n\n</details>`,
    )
    .join("\n\n");
}

function stripLoupeMarkers(text: string): string {
  let cleaned = text;
  while (/<!--\s*loupe:/i.test(cleaned)) {
    cleaned = cleaned
      .replace(/<!--\s*loupe:[\s\S]*?-->/gi, "")
      .replace(/<!--\s*loupe:[^\s>]*/gi, "");
  }
  return cleaned;
}

function chooseBacktickFence(content: string): string {
  let maxRun = 2;
  const runs = content.match(/`+/g);
  if (runs !== null) {
    for (const run of runs) {
      if (run.length > maxRun) maxRun = run.length;
    }
  }
  return "`".repeat(maxRun + 1);
}

function stripEmbeddedBlocksFromBody(body: string): string {
  const tree = parseGfmAst(body);
  const ranges: OffsetRange[] = [];

  const collect = (node: MdastNode): void => {
    if (node.type === "code") {
      if (node.lang?.toLowerCase() === "suggestion") {
        const pos = nodeOffsets(node);
        if (pos !== null) ranges.push(expandBlockRemovalRange(body, pos));
      }
      return;
    }
    if (node.type === "inlineCode" || node.children === undefined) return;

    const detailsRanges: OffsetRange[] = [];
    findDetailsRangesInSiblings(node.children, body, null, detailsRanges);
    for (const range of detailsRanges) {
      ranges.push(expandBlockRemovalRange(body, range));
    }
    for (const child of node.children) {
      collect(child);
    }
  };

  collect(tree);
  const edits: TextEdit[] = ranges.map((range) => ({
    start: range.start,
    end: range.end,
    replacement: "",
  }));

  return applyEdits(body, edits)
    .replace(/\r?\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function truncateText(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars <= 3) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - 3).trimEnd()}...`;
}

/**
 * Formats a copy-ready prompt drawer for a single finding so a developer can
 * hand the issue directly to an AI coding agent.
 */
export function formatAiAgentPromptDrawer(input: AiAgentPromptInput): string {
  const location = stripLoupeMarkers(
    formatLocation(input.path, input.line, input.startLine),
  ).trim();
  const headerLines = [
    "Fix this review finding:",
    `Location: ${location}`,
    `Severity: ${input.severity}`,
  ];
  const reviewer = input.reviewerName
    ? stripLoupeMarkers(input.reviewerName).replace(/\s+/g, " ").trim()
    : "";
  if (reviewer.length > 0) headerLines.push(`Reviewer: ${reviewer}`);
  const title = input.title
    ? stripLoupeMarkers(input.title).replace(/\s+/g, " ").trim()
    : "";
  if (title.length > 0) headerLines.push(`Issue: ${title}`);

  const cleanedBody = truncateText(
    stripLoupeMarkers(
      stripEmbeddedBlocksFromBody(stripLoupeMarkers(input.body)),
    )
      .replace(/[ \t]+$/gm, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim(),
    DEFAULT_FINDING_BODY_MAX_CHARS,
  );

  const sections = [headerLines.join("\n")];
  if (cleanedBody.length > 0) sections.push(cleanedBody);
  const reproCommand = input.proof
    ? stripLoupeMarkers(input.proof.command).replace(/\s+/g, " ").trim()
    : "";
  if (reproCommand.length > 0) {
    sections.push(`Repro: \`${reproCommand}\``);
  }
  sections.push(
    "Verify the root cause in context, apply a minimal fix with regression tests, and confirm tests pass.",
  );

  const payload = stripLoupeMarkers(sections.join("\n\n")).trim();
  const fence = chooseBacktickFence(payload);
  return `<details>\n<summary>Prompt for AI agent</summary>\n\n${fence}text\n${payload}\n${fence}\n\n</details>`;
}

/**
 * Formats an aggregate copy-ready prompt drawer listing open findings sorted by
 * severity and safely bounded to `maxChars`.
 */
export function formatAggregateAiAgentPromptDrawer(
  findings: readonly AggregatePromptFinding[],
  opts?: { readonly maxChars?: number },
): string {
  if (findings.length === 0) return "";

  const maxChars = Math.max(1, opts?.maxChars ?? DEFAULT_AGGREGATE_MAX_CHARS);
  const sorted = [...findings].sort(
    (a, b) => severityRank(a.severity) - severityRank(b.severity),
  );

  const intro = "Address the open review findings below in severity order:";
  const footer =
    "For each finding, verify the root cause in context, apply a minimal fix with regression tests, and confirm tests pass.";

  const formattedItems = sorted.map((f, idx) => {
    const loc = formatLocation(f.path, f.line, f.startLine);
    const reviewer = stripLoupeMarkers(f.reviewer).replace(/\s+/g, " ").trim();
    const title = stripLoupeMarkers(f.title).replace(/\s+/g, " ").trim();
    const flags: string[] = [];
    if (f.hasSuggestion) flags.push("suggestion");
    if (f.hasProof) flags.push("repro");
    const flagSuffix = flags.length > 0 ? ` [${flags.join(", ")}]` : "";
    const headline = `${idx + 1}. [${f.severity.toUpperCase()}] ${loc} (${reviewer}) - ${title}${flagSuffix}`;
    const brief = f.bodyBrief
      ? truncateText(
          stripLoupeMarkers(f.bodyBrief).replace(/\s+/g, " ").trim(),
          AGGREGATE_BRIEF_MAX_CHARS,
        )
      : "";
    return brief.length > 0 ? `${headline}\n   ${brief}` : headline;
  });

  const included: string[] = [];
  const assemble = (items: readonly string[], omittedCount: number): string => {
    const parts = [intro];
    if (items.length > 0) parts.push(items.join("\n"));
    if (omittedCount > 0) {
      parts.push(
        `... and ${omittedCount} more finding${omittedCount === 1 ? "" : "s"} omitted due to length limit.`,
      );
    }
    parts.push(footer);
    return parts.join("\n\n");
  };

  for (let idx = 0; idx < formattedItems.length; idx++) {
    const item = formattedItems[idx];
    if (item === undefined) continue;
    const remaining = formattedItems.length - (idx + 1);
    const candidate = assemble([...included, item], remaining);
    if (candidate.length <= maxChars) {
      included.push(item);
    } else {
      break;
    }
  }

  const omitted = formattedItems.length - included.length;
  const rawPayload = stripLoupeMarkers(assemble(included, omitted));
  const payload = truncateText(rawPayload, maxChars);
  const fence = chooseBacktickFence(payload);
  const plural = findings.length === 1 ? "" : "s";

  return `<details>\n<summary>Prompt for AI agent (${findings.length} open finding${plural})</summary>\n\n${fence}text\n${payload}\n${fence}\n\n</details>`;
}

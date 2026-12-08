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
const HTML_TAG_RE = /^<(\/?)([a-zA-Z][a-zA-Z0-9-]*)(?:\s[^<>]*?)?(\/?)>/;
const HTML_AUTOLINK_RE = /^<[a-zA-Z][a-zA-Z0-9+.-]*:[^>\s]+>/;
const BACKTICK_CITATION_RE =
  /^([^\s`]+?)(?::(\d+)(?:-(\d+))?|#L(\d+)(?:-L(\d+))?)$/;
const PROSE_CITATION_RE =
  /^((?:\.\/|\/)?[A-Za-z0-9_@][A-Za-z0-9_./@+-]*?)(?::(\d+)(?:-(\d+))?|#L(\d+)(?:-L(\d+))?)(?=$|[\s),.;!?\]'"`>]|:(?![\d/]))/;

const SKIP_HTML_TAGS: ReadonlySet<string> = new Set(["a", "code", "pre"]);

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

function findClosingBackticks(
  text: string,
  from: number,
  tickCount: number,
): number {
  let i = from;
  while (i < text.length) {
    if (text[i] === "`") {
      let run = 0;
      while (i + run < text.length && text[i + run] === "`") run++;
      if (run === tickCount) return i;
      i += run;
    } else {
      i++;
    }
  }
  return -1;
}

function matchMarkdownLink(text: string, start: number): number {
  let i = start;
  if (text[i] === "!") i++;
  if (text[i] !== "[") return -1;
  i++;

  let bracketDepth = 1;
  while (i < text.length && bracketDepth > 0) {
    const ch = text[i];
    if (ch === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === "`") {
      let ticks = 0;
      while (i + ticks < text.length && text[i + ticks] === "`") ticks++;
      const close = findClosingBackticks(text, i + ticks, ticks);
      if (close !== -1) {
        i = close + ticks;
        continue;
      }
      i += ticks;
      continue;
    }
    if (ch === "[") {
      bracketDepth++;
    } else if (ch === "]") {
      bracketDepth--;
    }
    i++;
  }
  if (bracketDepth !== 0) return -1;

  if (text[i] === "(") {
    i++;
    let parenDepth = 1;
    while (i < text.length && parenDepth > 0) {
      const ch = text[i];
      if (ch === "\\" && i + 1 < text.length) {
        i += 2;
        continue;
      }
      if (ch === "\n" && text[i + 1] === "\n") return -1;
      if (ch === "(") {
        parenDepth++;
      } else if (ch === ")") {
        parenDepth--;
      }
      i++;
    }
    return parenDepth === 0 ? i : -1;
  }

  if (text[i] === "[") {
    i++;
    while (i < text.length) {
      const ch = text[i];
      if (ch === "\\" && i + 1 < text.length) {
        i += 2;
        continue;
      }
      if (ch === "\n") return -1;
      if (ch === "]") return i + 1;
      i++;
    }
    return -1;
  }

  return -1;
}

type Segment = {
  readonly fenced: boolean;
  readonly text: string;
};

function splitFencedCodeBlocks(markdown: string): readonly Segment[] {
  const segments: Segment[] = [];
  let inFence: {
    readonly char: "`" | "~";
    readonly length: number;
    readonly quoteDepth: number;
  } | null = null;
  let inIndentedCode = false;
  let prevBlankOrStart = true;
  let buffer = "";
  let bufferFenced = false;

  const flush = (): void => {
    if (buffer.length > 0) {
      segments.push({ fenced: bufferFenced, text: buffer });
      buffer = "";
    }
  };

  let pos = 0;
  while (pos < markdown.length) {
    const nlIdx = markdown.indexOf("\n", pos);
    const lineEnd = nlIdx === -1 ? markdown.length : nlIdx + 1;
    const rawLine = markdown.slice(pos, lineEnd);
    const lineBody = rawLine.replace(/\r?\n$/, "");
    pos = lineEnd;

    // Strip optional blockquote prefix(es) when checking for fences inside quotes/alerts.
    const quoteMatch = /^((?:[ ]{0,3}>[ ]?)*)(.*)$/.exec(lineBody);
    const quotePrefix = quoteMatch?.[1] ?? "";
    const quoteDepth = (quotePrefix.match(/>/g) ?? []).length;
    const innerLine = quoteMatch?.[2] ?? lineBody;

    if (inFence === null) {
      const isBlank = innerLine.trim().length === 0;
      const isIndented =
        quoteDepth === 0 && !isBlank && /^(?: {4}|\t)/.test(lineBody);

      if (inIndentedCode) {
        if (isIndented || isBlank) {
          buffer += rawLine;
          continue;
        }
        flush();
        inIndentedCode = false;
      }

      if (prevBlankOrStart && isIndented) {
        flush();
        inIndentedCode = true;
        bufferFenced = true;
        buffer += rawLine;
        prevBlankOrStart = false;
        continue;
      }

      const openMatch = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/.exec(innerLine);
      const marker = openMatch?.[1];
      const info = openMatch?.[2] ?? "";
      const isBacktick = marker?.startsWith("`") ?? false;
      if (marker !== undefined && (!isBacktick || !info.includes("`"))) {
        flush();
        inFence = {
          char: isBacktick ? "`" : "~",
          length: marker.length,
          quoteDepth,
        };
        bufferFenced = true;
        buffer += rawLine;
        prevBlankOrStart = false;
        continue;
      }
      if (buffer.length === 0) bufferFenced = false;
      buffer += rawLine;
      prevBlankOrStart = isBlank;
    } else {
      // A blockquoted fence ends immediately if the blockquote depth drops.
      if (quoteDepth < inFence.quoteDepth) {
        flush();
        inFence = null;
        bufferFenced = false;
        buffer += rawLine;
        prevBlankOrStart = innerLine.trim().length === 0;
        continue;
      }
      buffer += rawLine;
      const closeMatch = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(innerLine);
      const closeMarker = closeMatch?.[1];
      if (
        closeMarker !== undefined &&
        closeMarker[0] === inFence.char &&
        closeMarker.length >= inFence.length
      ) {
        flush();
        inFence = null;
        prevBlankOrStart = false;
      }
    }
  }
  flush();
  return segments;
}

export type LoupeDrawerKind =
  | "verified-repro"
  | "referenced-code"
  | "ai-prompt";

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

/**
 * Strip Loupe-generated `<details>` drawers (Verified repro, Referenced code,
 * Prompt for AI agent) with fence-awareness so a literal `</details>` inside
 * fenced proof/code output cannot terminate the drawer early.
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
  const lines = markdown.split(/\r?\n/);
  const out: string[] = [];

  let i = 0;
  while (i < lines.length) {
    const trimmed = (lines[i] ?? "").trim();
    const inlineDetailsMatch =
      /^<details(?:\s[^>]*)?>\s*(<summary>[\s\S]*<\/summary>)\s*$/i.exec(
        trimmed,
      );
    const isStandaloneDetails = /^<details(?:\s[^>]*)?>$/i.test(trimmed);
    if (isStandaloneDetails || inlineDetailsMatch) {
      let summaryIdx = i;
      let summaryLine = inlineDetailsMatch?.[1]?.trim() ?? "";
      if (isStandaloneDetails) {
        summaryIdx = i + 1;
        while (summaryIdx < lines.length && !(lines[summaryIdx] ?? "").trim()) {
          summaryIdx++;
        }
        summaryLine = (lines[summaryIdx] ?? "").trim();
      }
      if (matchesLoupeDrawerSummary(summaryLine, kindSet)) {
        // Scan forward tracking fenced code blocks until the matching `</details>`.
        let j = summaryIdx + 1;
        let openFence: { char: "`" | "~"; len: number } | null = null;
        let closed = false;
        while (j < lines.length) {
          const cur = lines[j] ?? "";
          if (openFence === null) {
            const fenceOpen = /^[ ]{0,3}(`{3,}|~{3,})([^\r\n]*)$/.exec(cur);
            if (fenceOpen?.[1]) {
              const ch = fenceOpen[1][0] as "`" | "~";
              const info = fenceOpen[2] ?? "";
              if (ch !== "`" || !info.includes("`")) {
                openFence = { char: ch, len: fenceOpen[1].length };
                j++;
                continue;
              }
            }
            if (/^<\/details>\s*$/i.test(cur.trim())) {
              closed = true;
              j++;
              break;
            }
          } else {
            const fenceClose = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(cur);
            if (
              fenceClose?.[1] &&
              fenceClose[1][0] === openFence.char &&
              fenceClose[1].length >= openFence.len
            ) {
              openFence = null;
            }
          }
          j++;
        }
        if (closed) {
          i = j;
          continue;
        }
      }
    }
    out.push(lines[i] ?? "");
    i++;
  }

  return out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function isProseBoundaryBefore(text: string, index: number): boolean {
  if (index === 0) return true;
  const prev = text[index - 1];
  return (
    prev !== undefined &&
    (prev === "(" || prev === "," || prev === "[" || /\s/.test(prev))
  );
}

/**
 * Deterministically links file:line citations in Markdown against known repo
 * paths while leaving fenced code blocks, existing links, raw URLs, HTML tags,
 * and ambiguous basenames untouched.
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

  const enrichSegment = (text: string): string => {
    let out = "";
    let i = 0;
    const tagDepth: Record<string, number> = { a: 0, code: 0, pre: 0 };

    const insideSkippedTag = (): boolean =>
      (tagDepth.a ?? 0) > 0 ||
      (tagDepth.code ?? 0) > 0 ||
      (tagDepth.pre ?? 0) > 0;

    while (i < text.length) {
      const ch = text[i];

      if (ch === "<") {
        if (text.startsWith("<!--", i)) {
          const endComment = text.indexOf("-->", i + 4);
          const next = endComment === -1 ? text.length : endComment + 3;
          out += text.slice(i, next);
          i = next;
          continue;
        }
        const rest = text.slice(i);
        const autolink = HTML_AUTOLINK_RE.exec(rest);
        if (autolink !== null) {
          out += autolink[0];
          i += autolink[0].length;
          continue;
        }
        const tagMatch = HTML_TAG_RE.exec(rest);
        if (tagMatch !== null) {
          const isClosing = tagMatch[1] === "/";
          const tagName = (tagMatch[2] ?? "").toLowerCase();
          const isSelfClosing = tagMatch[3] === "/";
          if (SKIP_HTML_TAGS.has(tagName) && !isSelfClosing) {
            const cur = tagDepth[tagName] ?? 0;
            tagDepth[tagName] = isClosing ? Math.max(0, cur - 1) : cur + 1;
          }
          out += tagMatch[0];
          i += tagMatch[0].length;
          continue;
        }
      }

      if (ch === "[" || (ch === "!" && text[i + 1] === "[")) {
        const linkEnd = matchMarkdownLink(text, i);
        if (linkEnd !== -1) {
          out += text.slice(i, linkEnd);
          i = linkEnd;
          continue;
        }
      }

      if (ch === "`") {
        let ticks = 0;
        while (i + ticks < text.length && text[i + ticks] === "`") ticks++;
        const close = findClosingBackticks(text, i + ticks, ticks);
        if (close === -1) {
          out += text.slice(i, i + ticks);
          i += ticks;
          continue;
        }
        const spanEnd = close + ticks;
        const inner = text.slice(i + ticks, close);
        if (ticks === 1 && !insideSkippedTag() && !inner.includes("\n")) {
          const m = BACKTICK_CITATION_RE.exec(inner);
          if (m !== null) {
            const rawPath = m[1];
            const range = parseLineRange(m[2] ?? m[4], m[3] ?? m[5]);
            if (rawPath !== undefined && range !== null) {
              const resolved = resolveKnownPath(rawPath, index, false);
              if (resolved !== null) {
                const url = recordCitation(resolved, range);
                out += `[\`${inner}\`](${url})`;
                i = spanEnd;
                continue;
              }
            }
          }
        }
        out += text.slice(i, spanEnd);
        i = spanEnd;
        continue;
      }

      if (
        ch !== undefined &&
        /[a-zA-Z]/.test(ch) &&
        (i === 0 || !/[A-Za-z0-9+.-]/.test(text[i - 1] ?? ""))
      ) {
        const urlMatch = URL_SCHEME_RE.exec(text.slice(i));
        if (urlMatch !== null) {
          out += urlMatch[0];
          i += urlMatch[0].length;
          continue;
        }
      }

      if (!insideSkippedTag() && isProseBoundaryBefore(text, i)) {
        const proseMatch = PROSE_CITATION_RE.exec(text.slice(i));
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
              out += `[\`${matchedText}\`](${url})`;
              i += matchedText.length;
              continue;
            }
          }
        }
      }

      out += ch ?? "";
      i++;
    }

    return out;
  };

  const segments = splitFencedCodeBlocks(markdown);
  const enriched = segments
    .map((seg) => (seg.fenced ? seg.text : enrichSegment(seg.text)))
    .join("");

  return { markdown: enriched, crossFilePermalinks };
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
  const withoutDetails = body.replace(/<details>[\s\S]*?<\/details>/gi, "");
  const segments = splitFencedCodeBlocks(withoutDetails);
  const kept: string[] = [];
  for (const seg of segments) {
    if (seg.fenced) {
      const firstLine = seg.text.split(/\r?\n/, 1)[0] ?? "";
      if (/^[ ]{0,3}(?:`{3,}|~{3,})\s*suggestion\b/i.test(firstLine)) {
        continue;
      }
    }
    kept.push(seg.text);
  }
  return kept
    .join("")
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
    stripLoupeMarkers(stripEmbeddedBlocksFromBody(input.body))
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

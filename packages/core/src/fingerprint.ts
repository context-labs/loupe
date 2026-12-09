import { createHash } from "node:crypto";

export const FINDING_FP_MARKER_RE =
  /\n*\s*<!-- loupe:fp:([0-9a-f]{8,64}) -->\s*/i;

export const FINDING_FP_STRIP_RE =
  /\n*\s*<!-- loupe:fp:[0-9a-f]{8,64} -->\s*/gi;

const CODE_KEYWORDS = new Set([
  "async",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "def",
  "default",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "fn",
  "for",
  "from",
  "func",
  "function",
  "if",
  "impl",
  "import",
  "in",
  "interface",
  "let",
  "new",
  "nil",
  "none",
  "null",
  "private",
  "protected",
  "pub",
  "public",
  "readonly",
  "return",
  "self",
  "static",
  "struct",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "type",
  "typeof",
  "undefined",
  "var",
  "void",
  "while",
]);

const SYMBOL_PATTERNS: readonly RegExp[] = [
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)\s*\(/,
  /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)\b/,
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/,
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?function\b/,
  /^\s*(?:public|private|protected|static|readonly|async|override|\s)*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::\s*[^={]+)?\{/,
  /^\s*(?:async\s+)?def\s+([A-Za-z_][\w]*)\s*\(/,
  /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_][\w]*)\s*\(/,
  /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_][\w]*)\s*[<(]/,
  /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|impl)\s+(?:<[^>]+>\s*)?([A-Za-z_][\w]*)\b/,
];

export type FindingFingerprintInput = {
  readonly path: string;
  readonly line?: number | null;
  readonly startLine?: number | null;
  /** Full file content at HEAD (preferred when readable). */
  readonly fileContent?: string;
  /** Unified diff patch fallback when HEAD file content is unavailable. */
  readonly diffPatch?: string;
  /** Explicit enclosing symbol name override. */
  readonly enclosingSymbol?: string;
  /** Optional stable rule/category identifier (never severity, title, or body). */
  readonly category?: string;
  /** Optional stable code anchor tokens. */
  readonly anchorTokens?: readonly string[];
};

export type ExtractedCodeContext = {
  readonly enclosingSymbol?: string;
  readonly snippet?: string;
  readonly anchorTokens: readonly string[];
};

function normalizePathForFingerprint(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "").trim();
}

function normalizeCodeLine(line: string): string {
  return line.trim().replace(/\s+/g, " ");
}

function matchSymbolDeclaration(line: string): string | undefined {
  const trimmed = line.trim();
  if (
    !trimmed ||
    /^(?:if|for|while|switch|catch|return|else)\b/.test(trimmed)
  ) {
    return undefined;
  }
  for (const re of SYMBOL_PATTERNS) {
    const m = re.exec(line);
    if (m?.[1] && !CODE_KEYWORDS.has(m[1])) return m[1];
  }
  return undefined;
}

function extractAnchorTokensFromCode(code: string): readonly string[] {
  const tokens = code.match(/[A-Za-z_$][\w$]{2,}/g) ?? [];
  const unique = new Set<string>();
  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (CODE_KEYWORDS.has(lower)) continue;
    unique.add(token);
    if (unique.size >= 8) break;
  }
  return [...unique].sort();
}

function parsePatchRightLines(patch: string): {
  readonly lines: Map<number, string>;
  readonly hunkSymbols: Map<number, string>;
} {
  const lines = new Map<number, string>();
  const hunkSymbols = new Map<number, string>();
  let rightLine = 0;
  let currentHunkSymbol: string | undefined;

  for (const raw of patch.split(/\r?\n/)) {
    const hunk =
      /^@@\s+-\d+(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@(?:\s*(.*))?$/.exec(raw);
    if (hunk) {
      rightLine = Number(hunk[1]);
      const headerContext = hunk[2]?.trim();
      currentHunkSymbol = headerContext
        ? (matchSymbolDeclaration(headerContext) ??
          normalizeCodeLine(headerContext).slice(0, 80))
        : undefined;
      continue;
    }
    if (rightLine <= 0) continue;
    if (raw.startsWith("-") || raw.startsWith("\\")) continue;
    if (raw.startsWith("+") || raw.startsWith(" ")) {
      lines.set(rightLine, raw.slice(1));
      if (currentHunkSymbol) hunkSymbols.set(rightLine, currentHunkSymbol);
      rightLine++;
    }
  }

  return { lines, hunkSymbols };
}

/**
 * Extract enclosing symbol, normalized 3-line code snippet, and code anchor
 * tokens around `line` from HEAD file content or a unified diff patch.
 */
export function extractCodeContext(input: {
  readonly line?: number | null;
  readonly fileContent?: string;
  readonly diffPatch?: string;
}): ExtractedCodeContext {
  const line = input.line ?? undefined;
  if (!line || line <= 0) return { anchorTokens: [] };

  if (input.fileContent !== undefined) {
    const fileLines = input.fileContent.split(/\r?\n/);
    if (line <= fileLines.length) {
      const startIdx = Math.max(0, line - 2);
      const endIdx = Math.min(fileLines.length, line + 1);
      const windowLines = fileLines
        .slice(startIdx, endIdx)
        .map(normalizeCodeLine)
        .filter((l) => l.length > 0);
      const snippet =
        windowLines.length > 0 ? windowLines.join("\n") : undefined;

      let enclosingSymbol: string | undefined;
      const scanFloor = Math.max(0, line - 200);
      for (let i = line - 1; i >= scanFloor; i--) {
        const matched = matchSymbolDeclaration(fileLines[i] ?? "");
        if (matched) {
          enclosingSymbol = matched;
          break;
        }
      }

      const anchorLine = fileLines[line - 1] ?? "";
      return {
        ...(enclosingSymbol ? { enclosingSymbol } : {}),
        ...(snippet ? { snippet } : {}),
        anchorTokens: extractAnchorTokensFromCode(
          anchorLine || (snippet ?? ""),
        ),
      };
    }
  }

  if (input.diffPatch) {
    const parsed = parsePatchRightLines(input.diffPatch);
    const windowLines: string[] = [];
    for (const ln of [line - 1, line, line + 1]) {
      const text = parsed.lines.get(ln);
      if (text !== undefined) {
        const norm = normalizeCodeLine(text);
        if (norm.length > 0) windowLines.push(norm);
      }
    }
    const snippet = windowLines.length > 0 ? windowLines.join("\n") : undefined;
    let enclosingSymbol: string | undefined;
    for (let ln = line; ln >= Math.max(1, line - 50); ln--) {
      const text = parsed.lines.get(ln);
      if (text !== undefined) {
        const matched = matchSymbolDeclaration(text);
        if (matched) {
          enclosingSymbol = matched;
          break;
        }
      }
    }
    enclosingSymbol ??= parsed.hunkSymbols.get(line);
    const anchorLine = parsed.lines.get(line) ?? "";
    return {
      ...(enclosingSymbol ? { enclosingSymbol } : {}),
      ...(snippet ? { snippet } : {}),
      anchorTokens: extractAnchorTokensFromCode(anchorLine || (snippet ?? "")),
    };
  }

  return { anchorTokens: [] };
}

/**
 * Compute a stable code-context fingerprint for a finding.
 *
 * Derived ONLY from normalized path, enclosing symbol / normalized 3-line code
 * snippet, and stable rule/category/anchor tokens. NEVER hashes severity,
 * title, or prose body so severity upgrades and minor rewordings match the same
 * thread without churn, and line shifts (>15 lines) above the defect preserve
 * identity.
 */
export function computeFindingFingerprint(
  input: FindingFingerprintInput,
): string | undefined {
  const normPath = normalizePathForFingerprint(input.path);
  if (!normPath) return undefined;

  const ctx = extractCodeContext({
    line: input.line,
    fileContent: input.fileContent,
    diffPatch: input.diffPatch,
  });
  const symbol = input.enclosingSymbol?.trim() || ctx.enclosingSymbol || "";
  const snippet = ctx.snippet || "";
  const category = input.category?.trim().toLowerCase() || "";
  const tokens = [
    ...new Set(
      [...(input.anchorTokens ?? []), ...ctx.anchorTokens]
        .map((t) => t.trim())
        .filter((t) => t.length > 0),
    ),
  ].sort();

  // Require at least one structural/code anchor so unrelated findings without
  // file/diff context do not collide onto a path-only hash.
  if (!symbol && !snippet && !category && tokens.length === 0) {
    return undefined;
  }

  const payload = [normPath, symbol, snippet, category, tokens.join(",")].join(
    "\0",
  );
  return createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

/** HTML comment marker carrying the stable code-context fingerprint. */
export function findingFingerprintMarker(fp: string): string {
  return `<!-- loupe:fp:${fp} -->`;
}

/** Extract the stable code-context fingerprint from a Loupe comment body, if present. */
export function parseFindingFingerprint(body: string): string | undefined {
  const match = FINDING_FP_MARKER_RE.exec(body);
  return match?.[1]?.toLowerCase();
}

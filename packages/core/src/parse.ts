import { jsonrepair } from "jsonrepair";

import {
  concernSchema,
  findingSchema,
  reviewOutputSchema,
  salvagedFindingSchema,
  verificationSchema,
  type Finding,
  type FindingProof,
  type Note,
  type ReviewOutput,
  type Severity,
} from "./types";

/**
 * Neutralize any loupe control marker the model echoed into its own output.
 * loupe re-parses `<!-- loupe:... -->` markers out of posted comment bodies to
 * decide what has already been reviewed (summary SHA) and which combined-summary
 * sections to preserve. Attacker-influenced diff/content can induce the model to
 * emit a forged marker in its review text; placed in a posted body it can win a
 * positional parse (suppressing incremental review, N7) or mis-close a section
 * boundary (wiping a sibling reviewer's findings, N10). Breaking the `loupe:`
 * token with a zero-width space keeps the text a hidden HTML comment but stops it
 * matching the parsers, so loupe's own trailing markers stay authoritative.
 */
export function neutralizeMarkers(s: string): string {
  return s.replace(/<!--(\s*)loupe:/gi, "<!--$1loupe\u200B:");
}

function sanitizeSuggestion(
  suggestion: string | undefined,
): string | undefined {
  if (suggestion === undefined) return undefined;
  // Never inject invisible characters into committable code; drop any
  // suggestion containing a reserved loupe HTML marker instead.
  return neutralizeMarkers(suggestion) === suggestion ? suggestion : undefined;
}

function sanitizeProof(
  proof: FindingProof | undefined,
): FindingProof | undefined {
  if (proof === undefined) return undefined;
  if (
    neutralizeMarkers(proof.command) !== proof.command ||
    neutralizeMarkers(proof.output) !== proof.output
  ) {
    return undefined;
  }
  return proof;
}

/**
 * Parse JSON, repairing LLM-malformed output (truncation, unescaped chars in
 * freeform strings, trailing commas) rather than throwing. Models routinely emit
 * *almost* valid JSON; a strict parse would drop the whole review.
 */
function parseLenient(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return JSON.parse(jsonrepair(text));
  }
}

/** A parsed review plus what the parser had to discard to produce it. */
export type ParsedReview = {
  readonly review: ReviewOutput;
  /**
   * Findings that failed the per-item schema but still carry a path and body,
   * kept as off-diff notes instead of being discarded.
   */
  readonly salvagedFindings: readonly Note[];
  /** Findings that failed the per-item schema and were dropped. */
  readonly malformedFindings: number;
  /** Concerns that failed the per-item schema and were dropped. */
  readonly malformedConcerns: number;
};

/**
 * Pull the review JSON out of a harness's raw stdout. CLIs wrap output in prose
 * or code fences, so we grab the last balanced {...} block and validate it.
 * Throws if no recognizable review object is found — a malformed review is a
 * hard failure, not a silent empty review. "Recognizable" means the object
 * carries at least one review key (`summary`/`findings`/`concerns`/
 * `highlights`/`diagram`); `summary` may be omitted (a model with nothing to
 * report sometimes emits only `{"highlights":[],"diagram":""}` — that is an
 * empty clean review), but when present it must be a string and
 * `findings`/`concerns` must be arrays. An unrelated object like
 * `{"status":"done"}` carries no review key and must not parse as a review.
 */
export function parseReviewOutput(stdout: string): ParsedReview {
  if (stdout.trim().length === 0) {
    throw new Error(
      "Harness produced no output. It may have failed to authenticate, hit a " +
        "turn/timeout limit, or exited without emitting a review. Re-run with " +
        "LOG_LEVEL=debug to see the harness stdout/stderr.",
    );
  }
  // Prefer the last balanced {...} matching a recognizable review object; if
  // none matches and an unclosed tail exists (truncated output), repair that
  // tail; otherwise fall back to the last balanced object or first "{" so the
  // error message surfaces what the harness actually emitted.
  const start = stdout.indexOf("{");
  if (start === -1) {
    throw new Error(
      `No JSON object found in harness output:\n${stdout.slice(0, 1000)}`,
    );
  }
  const { unclosedTail } = scanJsonObjects(stdout);
  const candidate =
    extractLastJsonObject(stdout, isReviewShape) ??
    (unclosedTail
      ? (extractTruncatedJsonObject(unclosedTail, isReviewShape) ??
        unclosedTail)
      : undefined) ??
    extractLastJsonObject(stdout) ??
    stdout.slice(start);
  const parsed: unknown = parseLenient(candidate);
  if (!isReviewShape(parsed)) {
    throw new Error(
      `Harness output is not a review (expected an object with a "summary"/"findings"/"concerns"/"highlights"/"checked"/"diagram" key; "summary" a string and "findings"/"concerns"/"checked" arrays when present):\n${candidate.slice(0, 1000)}`,
    );
  }
  const { summary, findings, concerns, highlights, checked, diagram } =
    reviewOutputSchema.parse(parsed);
  // Validate each item independently; drop malformed ones rather than rejecting
  // the entire review.
  const pick = <T>(
    items: unknown[],
    schema: { safeParse: (x: unknown) => { success: boolean; data?: T } },
  ): T[] =>
    items.flatMap((i) => {
      const r = schema.safeParse(i);
      return r.success && r.data !== undefined ? [r.data] : [];
    });
  const keptFindings: Finding[] = [];
  const salvagedFindings: Note[] = [];
  let malformedFindings = 0;
  for (const item of findings) {
    const kept = findingSchema.safeParse(item);
    if (kept.success) {
      const { suggestion: rawSuggestion, proof: rawProof, ...rest } = kept.data;
      const safeSuggestion = sanitizeSuggestion(rawSuggestion);
      const safeProof = sanitizeProof(rawProof);
      keptFindings.push({
        ...rest,
        ...(rest.title ? { title: neutralizeMarkers(rest.title) } : {}),
        body: neutralizeMarkers(rest.body),
        ...(safeSuggestion !== undefined ? { suggestion: safeSuggestion } : {}),
        ...(safeProof !== undefined ? { proof: safeProof } : {}),
      });
      continue;
    }
    // A rejected finding is usually just a bad line number. Keep it as a note
    // when the path and body still read — the model's work is otherwise lost
    // with nothing but a count to show for it.
    const salvaged = salvagedFindingSchema.safeParse(item);
    if (salvaged.success) {
      const {
        suggestion: rawSuggestion,
        proof: rawProof,
        ...rest
      } = salvaged.data;
      const safeSuggestion = sanitizeSuggestion(rawSuggestion);
      const safeProof = sanitizeProof(rawProof);
      salvagedFindings.push({
        ...rest,
        ...(rest.title ? { title: neutralizeMarkers(rest.title) } : {}),
        body: neutralizeMarkers(rest.body),
        ...(safeSuggestion !== undefined ? { suggestion: safeSuggestion } : {}),
        ...(safeProof !== undefined ? { proof: safeProof } : {}),
      });
    } else malformedFindings++;
  }
  const keptConcerns = pick(concerns, concernSchema).map((c) => ({
    ...c,
    title: neutralizeMarkers(c.title),
    detail: neutralizeMarkers(c.detail),
  }));
  return {
    review: {
      summary: neutralizeMarkers(summary),
      findings: keptFindings,
      concerns: keptConcerns,
      highlights: highlights
        .map((h) => neutralizeMarkers(h.trim()))
        .filter(Boolean),
      checked: checked.map((c) => neutralizeMarkers(c.trim())).filter(Boolean),
      diagram: diagram?.trim() ? neutralizeMarkers(diagram.trim()) : undefined,
    },
    salvagedFindings,
    malformedFindings,
    malformedConcerns: concerns.length - keptConcerns.length,
  };
}

export type Verdict = {
  readonly real: boolean;
  readonly duplicateOf?: number;
  readonly reason?: string;
  readonly severity?: Severity;
  readonly startLine?: number;
  readonly suggestion?: string;
  readonly proof?: FindingProof;
};

/**
 * The verification pass result. `valid` is true only when the output carries
 * exactly one verdict for every expected finding index; anything less (no JSON,
 * schema failure, missing, duplicate, or out-of-range indices) is `invalid` and
 * the caller keeps every finding.
 */
export type VerificationResult =
  | { readonly valid: true; readonly verdicts: ReadonlyMap<number, Verdict> }
  | { readonly valid: false; readonly reasons: readonly string[] };

export function parseVerification(
  stdout: string,
  expectedCount: number,
): VerificationResult {
  const candidate =
    extractLastJsonObject(stdout, hasVerdictsShape) ??
    extractLastJsonObject(stdout);
  if (!candidate) return { valid: false, reasons: ["no JSON object"] };
  let parsed: unknown;
  try {
    parsed = parseLenient(candidate);
  } catch (err) {
    return {
      valid: false,
      reasons: [
        `unparseable JSON: ${err instanceof Error ? err.message : String(err)}`,
      ],
    };
  }
  if (!hasVerdictsShape(parsed)) {
    return { valid: false, reasons: ["schema mismatch"] };
  }
  const result = verificationSchema.safeParse(parsed);
  if (!result.success) return { valid: false, reasons: ["schema mismatch"] };
  const verdicts = new Map<number, Verdict>();
  const reasons: string[] = [];
  for (const v of result.data.verdicts) {
    if (v.index >= expectedCount) reasons.push(`index ${v.index} out of range`);
    else if (verdicts.has(v.index)) reasons.push(`duplicate index ${v.index}`);
    else {
      const safeSuggestion = v.real
        ? sanitizeSuggestion(v.suggestion)
        : undefined;
      const suggestionRejected =
        v.suggestion !== undefined && safeSuggestion === undefined;
      const safeStartLine =
        v.real && !suggestionRejected ? v.startLine : undefined;
      const safeProof = v.real ? sanitizeProof(v.proof) : undefined;
      verdicts.set(v.index, {
        real: v.real,
        reason: v.reason,
        ...(v.duplicateOf !== undefined ? { duplicateOf: v.duplicateOf } : {}),
        ...(v.severity ? { severity: v.severity } : {}),
        ...(safeStartLine !== undefined ? { startLine: safeStartLine } : {}),
        ...(safeSuggestion !== undefined ? { suggestion: safeSuggestion } : {}),
        ...(safeProof !== undefined ? { proof: safeProof } : {}),
      });
    }
  }
  for (let i = 0; i < expectedCount; i++) {
    if (!verdicts.has(i)) reasons.push(`missing verdict for #${i}`);
  }
  return reasons.length > 0
    ? { valid: false, reasons }
    : { valid: true, verdicts };
}

const REVIEW_KEYS = [
  "summary",
  "findings",
  "concerns",
  "highlights",
  "checked",
  "diagram",
] as const;

function isArrayOrAbsent(v: unknown): boolean {
  return v === undefined || v === null || Array.isArray(v);
}

/**
 * Recognizable review object: carries at least one review key, with string
 * `summary` and array `findings`/`concerns`/`checked` when present.
 */
function isReviewShape(parsed: unknown): boolean {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return false;
  }
  const shape = parsed as {
    summary?: unknown;
    findings?: unknown;
    concerns?: unknown;
    highlights?: unknown;
    checked?: unknown;
    diagram?: unknown;
  };
  return (
    REVIEW_KEYS.some((k) => k in shape) &&
    (shape.summary === undefined ||
      shape.summary === null ||
      typeof shape.summary === "string") &&
    isArrayOrAbsent(shape.findings) &&
    isArrayOrAbsent(shape.concerns) &&
    isArrayOrAbsent(shape.highlights) &&
    isArrayOrAbsent(shape.checked) &&
    (shape.diagram === undefined ||
      shape.diagram === null ||
      typeof shape.diagram === "string")
  );
}

/** True when `parsed` is an object carrying a `verdicts` array. */
export function hasVerdictsShape(parsed: unknown): boolean {
  return (
    typeof parsed === "object" &&
    parsed !== null &&
    !Array.isArray(parsed) &&
    "verdicts" in parsed &&
    Array.isArray((parsed as { verdicts?: unknown }).verdicts)
  );
}

/**
 * Collect all balanced top-level `{...}` spans plus any trailing unclosed `{`
 * tail. String tracking is active only inside an object (`depth > 0`) and stray
 * `}` at `depth === 0` are ignored so leading prose with unmatched quotes or
 * closing braces cannot corrupt scanning.
 */
function scanJsonObjects(text: string): {
  readonly spans: readonly string[];
  readonly unclosedTail?: string;
} {
  const spans: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}") {
      if (depth === 0) continue;
      depth--;
      if (depth === 0 && start !== -1) {
        spans.push(text.slice(start, i + 1));
        start = -1;
      }
    } else if (ch === '"' && depth > 0) {
      inString = true;
    }
  }
  const unclosedTail =
    depth > 0 && start !== -1 ? text.slice(start) : undefined;
  return unclosedTail !== undefined ? { spans, unclosedTail } : { spans };
}

/**
 * Find the matching closing `}` for an opening `{` at `start`, tracking JSON
 * string literals and escape sequences from `start`. Returns `-1` when
 * unclosed or when `maxChars` is exceeded.
 */
function findBalancedJsonEnd(
  text: string,
  start: number,
  maxChars: number,
): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  const limit = Math.min(text.length, start + maxChars);
  for (let i = start; i < limit; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) return i;
    } else if (ch === '"') {
      inString = true;
    }
  }
  return -1;
}

const MAX_FALLBACK_SCAN_CHARS = 2_000_000;
const MAX_UNCLOSED_ATTEMPTS = 64;

/**
 * Return true when `text.slice(start, end)` is a syntactically valid
 * JSON/JSON5 prefix that leaves at least one open object or array expecting a
 * value right at `end`. Used to detect whether a `{` at `end` is nested inside
 * an earlier malformed outer JSON object (including array items, JSON5 unquoted
 * keys, single-quoted strings, and comments) rather than starting a new
 * top-level review object after prose.
 */
function isJsonContainerPrefix(
  text: string,
  start: number,
  end: number,
): boolean {
  type State =
    | "OBJ_KEY_OR_END"
    | "OBJ_KEY"
    | "OBJ_COLON"
    | "VALUE"
    | "ARR_VAL_OR_END"
    | "AFTER_VALUE";

  const stack: ("{" | "[")[] = [];
  let state: State = "VALUE";
  let i = start;

  const skipTrivia = (): "ok" | "unclosed-comment" => {
    while (i < end) {
      const ch = text[i];
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
        i++;
        continue;
      }
      if (ch === "/" && text[i + 1] === "/") {
        i += 2;
        while (i < end && text[i] !== "\n" && text[i] !== "\r") i++;
        if (i >= end) return "unclosed-comment";
        continue;
      }
      if (ch === "/" && text[i + 1] === "*") {
        const close = text.indexOf("*/", i + 2);
        if (close === -1 || close + 2 > end) return "unclosed-comment";
        i = close + 2;
        continue;
      }
      break;
    }
    return "ok";
  };

  const readString = (quote: '"' | "'"): "closed" | "unclosed" | "invalid" => {
    i++; // opening quote
    while (i < end) {
      const ch = text[i];
      if (ch === "\\") {
        i += 2;
        if (i >= end) return "unclosed";
        continue;
      }
      if (ch === quote) {
        i++;
        return "closed";
      }
      if (ch === "\n" || ch === "\r") return "invalid";
      i++;
    }
    return "unclosed";
  };

  const readIdent = (): string | undefined => {
    const first = text[i];
    if (!first || !/[A-Za-z_$]/.test(first)) return undefined;
    const from = i;
    i++;
    while (i < end && /[A-Za-z0-9_$]/.test(text[i] ?? "")) i++;
    return text.slice(from, i);
  };

  // Any unquoted primitive value token (numbers, incomplete numbers like `1e` /
  // `-` / `.` / `0x`, booleans, null/None/NaN/Infinity) that jsonrepair may
  // repair as a scalar value; AFTER_VALUE still requires `,`, `}`, or `]` next,
  // so multi-word prose never passes.
  const readBareValue = (): boolean => {
    const from = i;
    while (i < end) {
      const ch = text[i] ?? "";
      if (
        ch === " " ||
        ch === "\t" ||
        ch === "\r" ||
        ch === "\n" ||
        ch === "," ||
        ch === "]" ||
        ch === "}" ||
        ch === "[" ||
        ch === "{" ||
        ch === ":" ||
        ch === '"' ||
        ch === "'" ||
        ch === "/"
      ) {
        break;
      }
      i++;
    }
    return i > from;
  };

  while (true) {
    const trivia = skipTrivia();
    if (trivia === "unclosed-comment") return stack.length > 0;
    if (i >= end) break;
    const ch = text[i];
    if (state === "OBJ_KEY_OR_END" || state === "OBJ_KEY") {
      if (ch === "}") {
        if (stack.pop() !== "{") return false;
        i++;
        state = "AFTER_VALUE";
        if (stack.length === 0) return false;
        continue;
      }
      if (ch === '"' || ch === "'") {
        if (readString(ch) !== "closed") return false;
        state = "OBJ_COLON";
        continue;
      }
      if (readIdent() !== undefined) {
        state = "OBJ_COLON";
        continue;
      }
      return false;
    }
    if (state === "OBJ_COLON") {
      if (ch !== ":") return false;
      i++;
      state = "VALUE";
      continue;
    }
    if (state === "ARR_VAL_OR_END" && ch === "]") {
      if (stack.pop() !== "[") return false;
      i++;
      state = "AFTER_VALUE";
      if (stack.length === 0) return false;
      continue;
    }
    if (state === "VALUE" || state === "ARR_VAL_OR_END") {
      if (ch === "{") {
        stack.push("{");
        i++;
        state = "OBJ_KEY_OR_END";
        continue;
      }
      if (ch === "[") {
        stack.push("[");
        i++;
        state = "ARR_VAL_OR_END";
        continue;
      }
      if (ch === '"' || ch === "'") {
        const str = readString(ch);
        if (str === "invalid") return false;
        if (str === "unclosed") return stack.length > 0;
        state = "AFTER_VALUE";
        continue;
      }
      if (readBareValue()) {
        state = "AFTER_VALUE";
        continue;
      }
      return false;
    }
    // state === "AFTER_VALUE"
    if (ch === ",") {
      const top = stack[stack.length - 1];
      if (!top) return false;
      i++;
      state = top === "{" ? "OBJ_KEY" : "VALUE";
      continue;
    }
    if (ch === "}") {
      if (stack.pop() !== "{") return false;
      i++;
      if (stack.length === 0) return false;
      continue;
    }
    if (ch === "]") {
      if (stack.pop() !== "[") return false;
      i++;
      if (stack.length === 0) return false;
      continue;
    }
    return false;
  }

  return stack.length > 0 && (state === "VALUE" || state === "ARR_VAL_OR_END");
}

/**
 * Recover a truncated trailing JSON object when leading prose contained a stray
 * `{` that started `unclosedTail` too early. Walks `{` offsets left-to-right
 * (bounded), skipping offsets that are structurally nested inside an earlier
 * valid JSON/JSON5 container prefix, and returns the first top-level slice that
 * repairs to an object matching `predicate`.
 */
function extractTruncatedJsonObject(
  unclosedTail: string,
  predicate: (parsed: unknown) => boolean,
): string | undefined {
  let attempts = 0;
  let activeOuterStarts: number[] = [];
  let idx = unclosedTail.indexOf("{");
  while (idx !== -1 && attempts < MAX_UNCLOSED_ATTEMPTS) {
    attempts++;
    // Keep only earlier `{` offsets that remain syntactically valid JSON/JSON5
    // container prefixes up to `idx`; if any does, `idx` is a nested value and
    // must not be extracted as a standalone review object.
    let nested = false;
    const nextActive: number[] = [];
    for (const outerStart of activeOuterStarts) {
      if (isJsonContainerPrefix(unclosedTail, outerStart, idx)) {
        nextActive.push(outerStart);
        nested = true;
      }
    }
    activeOuterStarts = nextActive;
    if (!nested) {
      const slice = unclosedTail.slice(idx);
      if (slice.length <= MAX_FALLBACK_SCAN_CHARS) {
        try {
          const parsed: unknown = parseLenient(slice);
          if (predicate(parsed)) return slice;
        } catch {
          // Not a repairable JSON object from this offset; try the next `{`.
        }
      }
      activeOuterStarts.push(idx);
    }
    idx = unclosedTail.indexOf("{", idx + 1);
  }
  return undefined;
}

/**
 * Scan for top-level `{...}` spans and return the last valid JSON object
 * (optionally matching `predicate`). Testing from last to first prevents
 * trailing prose braces (e.g. `{note}`) from hijacking valid JSON output.
 * When leading prose contains a quoted or stray `{` (such as `the "{" token`)
 * that prevents the fast top-level scan from closing on the real JSON object,
 * falls back to a bounded left-to-right candidate scan that skips non-JSON `{`
 * tokens without descending into inner nested objects of matched spans.
 */
export function extractLastJsonObject(
  text: string,
  predicate?: (parsed: unknown) => boolean,
): string | undefined {
  const matches = (candidate: string): boolean => {
    try {
      const parsed: unknown = parseLenient(candidate);
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed)
      ) {
        return false;
      }
      return !predicate || predicate(parsed);
    } catch {
      return false;
    }
  };

  const { spans } = scanJsonObjects(text);
  for (let i = spans.length - 1; i >= 0; i--) {
    const span = spans[i];
    if (span && matches(span)) {
      return span;
    }
  }

  let pos = 0;
  let remainingBudget = MAX_FALLBACK_SCAN_CHARS;
  let lastMatch: string | undefined;
  while (pos < text.length && remainingBudget > 0) {
    const start = text.indexOf("{", pos);
    if (start === -1) break;
    // Skip `{` not plausibly starting a JSON object (whitespace then `"`, `}`,
    // or lenient key identifier character) to keep adversarial inputs fast.
    let probe = start + 1;
    while (probe < text.length && /\s/.test(text[probe] ?? "")) probe++;
    const nextCh = text[probe];
    if (
      nextCh === undefined ||
      (nextCh !== '"' &&
        nextCh !== "}" &&
        nextCh !== "'" &&
        !/[A-Za-z0-9_$]/.test(nextCh))
    ) {
      pos = start + 1;
      continue;
    }
    const end = findBalancedJsonEnd(text, start, remainingBudget);
    const scanned =
      end === -1
        ? Math.min(text.length - start, remainingBudget)
        : end - start + 1;
    remainingBudget -= scanned;
    if (end !== -1) {
      const candidate = text.slice(start, end + 1);
      if (matches(candidate)) {
        lastMatch = candidate;
        pos = end + 1;
        continue;
      }
    }
    pos = start + 1;
  }
  if (lastMatch !== undefined) return lastMatch;
  return predicate ? undefined : spans[spans.length - 1];
}

const TOOL_CALL_OPEN_RE =
  /<(?:[a-z0-9_-]+:)?(?:tool_call|function_calls?|invoke)\b|<\|tool_calls?_section_begin\|>|<\|tool_call_begin\|>/i;
const CLOSED_TOOL_CALL_TAG_RE =
  /<(?:[a-z0-9_-]+:)?(tool_call|function_calls?|invoke)\b[^>]*>[\s\S]*?<\/(?:[a-z0-9_-]+:)?\1\s*>/gi;
const CLOSED_SPECIAL_TOOL_CALL_RE =
  /<\|tool_calls?_section_begin\|>[\s\S]*?(?:<\|tool_calls?_section_end\|>|$)|<\|tool_call_begin\|>[\s\S]*?(?:<\|tool_call_end\|>|$)/gi;
const UNCLOSED_TOOL_CALL_TAIL_RE =
  /<(?:[a-z0-9_-]+:)?(?:tool_call|function_calls?|invoke)\b[^>]*>[\s\S]*$/i;

/**
 * True when raw harness output consists solely of leaked model tool-call
 * markup (closed or truncated) with no substantive review text outside it.
 * Passing such output to headless JSON repair (which never sees the diff)
 * would fabricate an empty clean review instead of falling back to diff-only
 * review.
 */
export function isLeakedToolCallOnlyOutput(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || !TOOL_CALL_OPEN_RE.test(trimmed)) return false;
  const unwrapped = trimmed
    .replace(/^```[^\n]*\n?/, "")
    .replace(/\n?```$/, "")
    .trim();
  const stripped = unwrapped
    .replace(CLOSED_SPECIAL_TOOL_CALL_RE, "")
    .replace(CLOSED_TOOL_CALL_TAG_RE, "")
    .replace(UNCLOSED_TOOL_CALL_TAIL_RE, "")
    .trim();
  return stripped.length === 0;
}

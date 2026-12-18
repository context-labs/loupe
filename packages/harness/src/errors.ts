/**
 * Categorical failure kinds for harness subprocesses. The classifier maps a
 * raw provider message (and optional HTTP status) onto one of these so callers
 * can decide retry policy and surface a machine-readable result without
 * pattern-matching strings themselves.
 *
 * - "quota":      402 Payment Required / insufficient balance / billing — the
 *                  account is out of money. Retrying the call (in any mode)
 *                  cannot help; the agentic→one-shot fallback must not fire.
 * - "rate-limit": 429 / rate limit exceeded / too many requests — the provider
 *                  throttled us. A mode-switch retry hits the same provider so
 *                  it is also doomed; suppress it (a backoff retry is a future
 *                  concern).
 * - "timeout":    the harness subprocess exceeded its wall-clock or stream-idle
 *                  ceiling and was terminated. Still retryable via the
 *                  agentic→one-shot fallback.
 * - "unknown":    anything we cannot classify (a crash, a parse failure, a
 *                  transient network blip). Preserves today's behavior: the
 *                  agentic→one-shot fallback still runs.
 */
export type HarnessErrorKind = "quota" | "rate-limit" | "timeout" | "unknown";

/**
 * Every failure from a harness subprocess is wrapped in `HarnessError` so a
 * caller can distinguish "the harness CLI failed" from unrelated errors (an
 * Octokit call, a config parse) with a single `instanceof` check, and branch on
 * `kind`. `kind: "unknown"` preserves today's behavior for unclassified errors.
 */
export class HarnessError extends Error {
  readonly kind: HarnessErrorKind;
  readonly status?: number;
  constructor(
    message: string,
    kind: HarnessErrorKind = "unknown",
    status?: number,
  ) {
    super(message);
    this.name = "HarnessError";
    this.kind = kind;
    this.status = status;
  }
}

/**
 * Map a raw harness message (stderr, NDJSON error payload, etc.) and an optional
 * HTTP status onto an error kind. Best-effort: the harnesses surface provider
 * errors as human-readable text rather than structured fields, so we match on
 * common substrings. Anything unmatched falls back to "unknown".
 */
const HARD_QUOTA_RE =
  /(?<![a-z0-9_-])402(?![a-z0-9_-])|\b(?:payment required|insufficient balance|insufficient_quota|budget_exceeded|budgetexceedederror|max[_ ]budget|monthly[_ ]budget|spend(?:ing)?[_ ]limit(?:_exceeded|\s+exceeded)?|credit[_ ]limit(?:_exceeded|\s+exceeded)?|billing)\b|(?<!\b(?:turn|token|context|time|char|character|byte|memory|prompt|thinking)\s+)\bbudget(?: has been)? exceeded\b/;
const TRANSIENT_RATE_WINDOW_RE =
  /\b(?:per\s+(?:minute|second|min|sec)|requests?\s+per\s+(?:minute|second)|tokens?\s+per\s+(?:minute|second)|rpm|tpm|qpm|qps)\b/;
const QUOTA_TEXT_RE = /\b(?:quota|quota_exceeded)\b/;
const RATE_LIMIT_RE =
  /(?<![a-z0-9_-])429(?![a-z0-9_-])|\b(?:rate limit|rate_limit_exceeded|too many requests)\b/;
const TIMEOUT_RE =
  /\b(?:timed?\s+out|deadline exceeded|etimedout|client\.timeout|exceeded while awaiting headers|(?:gateway|request|read|write|connect|connection|socket|idle|stream|http|response|execution|operation)\s+timeout)\b/;
const HTTP_GATEWAY_TIMEOUT_RE =
  /\b(?:http(?:\/\d(?:\.\d)?)?|status(?: code)?|gateway)\s*[:=]?\s*504(?![a-z0-9_-]|[:.]\d|[ \t]+bytes?\b)|(?<![a-z0-9_-])504\s+gateway\b/;

export function classifyHarnessError(
  message: string,
  status?: number,
): HarnessErrorKind {
  const text = (
    status != null ? `${message} ${status}` : message
  ).toLowerCase();
  if (HARD_QUOTA_RE.test(text)) {
    return "quota";
  }
  if (
    TRANSIENT_RATE_WINDOW_RE.test(text) &&
    (QUOTA_TEXT_RE.test(text) || RATE_LIMIT_RE.test(text))
  ) {
    return "rate-limit";
  }
  if (QUOTA_TEXT_RE.test(text)) {
    return "quota";
  }
  if (RATE_LIMIT_RE.test(text)) {
    return "rate-limit";
  }
  if (
    status === 504 ||
    TIMEOUT_RE.test(text) ||
    HTTP_GATEWAY_TIMEOUT_RE.test(text)
  ) {
    return "timeout";
  }
  return "unknown";
}

/** Kinds where the agentic→one-shot fallback must NOT fire. */
const NON_RETRYABLE: readonly HarnessErrorKind[] = ["quota", "rate-limit"];

/**
 * True only for a `HarnessError` whose kind is one we must not retry by switching
 * modes (quota, rate-limit). Bare `Error`s and `HarnessError` with kind
 * "unknown" return false, preserving the existing fallback for unclassified
 * failures.
 */
export function isNonRetryableHarnessError(err: unknown): boolean {
  return err instanceof HarnessError && NON_RETRYABLE.includes(err.kind);
}

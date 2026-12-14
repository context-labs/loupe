import { describe, expect, it } from "vitest";

import {
  HarnessError,
  classifyHarnessError,
  isNonRetryableHarnessError,
} from "../src/errors";

describe("classifyHarnessError", () => {
  it("maps billing/quota/budget-cap messages to 'quota'", () => {
    expect(classifyHarnessError("402 Payment Required")).toBe("quota");
    expect(classifyHarnessError("insufficient balance")).toBe("quota");
    expect(classifyHarnessError("quota exceeded")).toBe("quota");
    expect(classifyHarnessError("billing: account suspended")).toBe("quota");
    expect(classifyHarnessError("error", 402)).toBe("quota");
    expect(
      classifyHarnessError(
        '422: {"message":"Budget has been exceeded! Key=test-key Current cost: 2000.45, Max budget: 2000.0","type":"budget_exceeded","param":null,"code":"422"}',
      ),
    ).toBe("quota");
    expect(classifyHarnessError("Monthly budget exceeded for key")).toBe(
      "quota",
    );
    expect(classifyHarnessError("spend limit exceeded")).toBe("quota");
    expect(classifyHarnessError("credit_limit_exceeded")).toBe("quota");
  });

  it("does not misclassify non-billing turn/token/context budgets or generic 422s as 'quota'", () => {
    expect(classifyHarnessError("turn budget exceeded")).toBe("unknown");
    expect(classifyHarnessError("token budget exceeded")).toBe("unknown");
    expect(classifyHarnessError("context budget exceeded")).toBe("unknown");
    expect(classifyHarnessError("thinking budget exceeded")).toBe("unknown");
    expect(classifyHarnessError("422 Unprocessable Entity: bad schema")).toBe(
      "unknown",
    );
  });

  it("maps throttle messages (including transient per-minute quota limits) to 'rate-limit'", () => {
    expect(classifyHarnessError("429 Too Many Requests")).toBe("rate-limit");
    expect(classifyHarnessError("rate limit exceeded")).toBe("rate-limit");
    expect(classifyHarnessError("error", 429)).toBe("rate-limit");
    expect(
      classifyHarnessError(
        "429 Quota exceeded for quota metric 'Generate Content API requests per minute'",
      ),
    ).toBe("rate-limit");
    expect(
      classifyHarnessError("Quota exceeded for tokens per minute (TPM)"),
    ).toBe("rate-limit");
  });

  it("maps unclassified messages to 'unknown' and ignores status digits inside hyphenated IDs", () => {
    expect(classifyHarnessError("exited 1: syntax error")).toBe("unknown");
    expect(classifyHarnessError("whip error: boom")).toBe("unknown");
    expect(classifyHarnessError("Error: connection reset")).toBe("unknown");
    expect(classifyHarnessError("error", 500)).toBe("unknown");
    expect(
      classifyHarnessError("HTTP 503 unavailable (request id: req-402-abc)"),
    ).toBe("unknown");
    expect(
      classifyHarnessError("HTTP 503 unavailable (request id: req-429-abc)"),
    ).toBe("unknown");
    expect(classifyHarnessError("request id: req-504-abc")).toBe("unknown");
  });

  it.each([
    "Client.Timeout exceeded while awaiting headers",
    "context deadline exceeded",
    "deadline exceeded",
    "exceeded while awaiting headers",
    "connect ETIMEDOUT",
    "run timed out after 15m0s",
    "upstream request may time out",
    "Gateway Timeout",
    "socket timeout",
    "HTTP 504",
    "HTTP/2 504",
    "status code: 504",
    "504 Gateway Error",
  ])("classifies %s as a timeout", (message) => {
    expect(classifyHarnessError(message)).toBe("timeout");
  });

  it.each([
    "index.js:504:17",
    "main.go:504 +0x1f",
    "error at main.go:504 +0x1f",
    "read 504 bytes then EOF",
    "error: read 504 bytes then EOF",
    "10:00:01.504 fatal",
    "usage: whip run [-timeout dur]",
    "whip error: error at line 504",
    "whip error: req-504-abc failed",
  ])("ignores incidental timeout evidence in %s", (message) => {
    expect(classifyHarnessError(message)).toBe("unknown");
  });

  it("gives quota and rate limits precedence over timeout evidence", () => {
    expect(classifyHarnessError("provider failure", 504)).toBe("timeout");
    expect(classifyHarnessError("billing timeout", 504)).toBe("quota");
    expect(
      classifyHarnessError("rate limit exceeded during timeout window", 504),
    ).toBe("rate-limit");
    expect(
      classifyHarnessError("Quota per minute exceeded; deadline exceeded"),
    ).toBe("rate-limit");
  });
});

describe("HarnessError", () => {
  it("carries kind and status, and defaults kind to 'unknown'", () => {
    const quota = new HarnessError("insufficient balance", "quota", 402);
    expect(quota.kind).toBe("quota");
    expect(quota.status).toBe(402);
    expect(quota.name).toBe("HarnessError");
    expect(quota.message).toBe("insufficient balance");
    expect(quota).toBeInstanceOf(Error);

    const bare = new HarnessError("boom");
    expect(bare.kind).toBe("unknown");
    expect(bare.status).toBeUndefined();
  });
});

describe("isNonRetryableHarnessError", () => {
  it("is true for quota and rate-limit HarnessErrors", () => {
    expect(isNonRetryableHarnessError(new HarnessError("q", "quota"))).toBe(
      true,
    );
    expect(
      isNonRetryableHarnessError(new HarnessError("r", "rate-limit")),
    ).toBe(true);
  });

  it("is false for timeout and unknown HarnessErrors, bare Errors, and other values", () => {
    expect(isNonRetryableHarnessError(new HarnessError("t", "timeout"))).toBe(
      false,
    );
    expect(isNonRetryableHarnessError(new HarnessError("u", "unknown"))).toBe(
      false,
    );
    expect(isNonRetryableHarnessError(new Error("insufficient balance"))).toBe(
      false,
    );
    expect(isNonRetryableHarnessError("402")).toBe(false);
    expect(isNonRetryableHarnessError(null)).toBe(false);
  });
});

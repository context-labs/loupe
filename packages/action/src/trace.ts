import { appendFileSync } from "node:fs";

import {
  envSecretValues,
  REDACTION_MARK,
  redactSecrets,
  type HarnessTraceEvent,
} from "@loupe/harness";

/** Bounds keep the Actions summary readable and below GitHub's limits. */
export const SECTION_MAX_CHARS = 30000;
export const SUMMARY_MAX_CHARS = 100000;
export const BLOB_CHARS = 4000;
export const REASONING_CHARS = 6000;
const PHASE_MAX_CHARS = 24000;

/**
 * Common secret-shaped token patterns scrubbed as defense-in-depth.
 * All patterns are strictly linear (no nested quantifiers or wildcard scans).
 */
const SECRET_TOKEN_PATTERNS: readonly RegExp[] = [
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g,
  /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/gi,
];

const PEM_BEGIN_PREFIX = "-----BEGIN ";
const PEM_END_PREFIX = "-----END ";
const PEM_KEY_SUFFIX = "PRIVATE KEY-----";
const MAX_PEM_LABEL_LEN = 64;

/**
 * Single-pass linear O(N) scanner for PEM private key blocks. Each opening
 * `-----BEGIN ` marker is validated strictly within its own line (bounded by
 * `MAX_PEM_LABEL_LEN`), so repeated non-key headers preceding a private key
 * never trigger quadratic forward rescanning.
 */
function scrubPemPrivateKeys(value: string): string {
  if (!value.includes(PEM_KEY_SUFFIX)) return value;
  let out = "";
  let cursor = 0;
  while (cursor < value.length) {
    const start = value.indexOf(PEM_BEGIN_PREFIX, cursor);
    if (start === -1) {
      out += value.slice(cursor);
      break;
    }
    const labelStart = start + PEM_BEGIN_PREFIX.length;
    const maxWindowEnd = Math.min(
      value.length,
      labelStart + MAX_PEM_LABEL_LEN + PEM_KEY_SUFFIX.length,
    );
    const rawHeader = value.slice(labelStart, maxWindowEnd);
    const nlIdx = rawHeader.indexOf("\n");
    const headerWindow = nlIdx === -1 ? rawHeader : rawHeader.slice(0, nlIdx);
    const relSuffixIdx = headerWindow.indexOf(PEM_KEY_SUFFIX);
    if (relSuffixIdx === -1) {
      out += value.slice(cursor, labelStart);
      cursor = labelStart;
      continue;
    }
    const label = headerWindow.slice(0, relSuffixIdx);
    if (!/^[A-Z0-9 ]*$/.test(label)) {
      out += value.slice(cursor, labelStart);
      cursor = labelStart;
      continue;
    }
    const bodyStart = labelStart + relSuffixIdx + PEM_KEY_SUFFIX.length;
    const footer = `${PEM_END_PREFIX}${label}${PEM_KEY_SUFFIX}`;
    const footerStart = value.indexOf(footer, bodyStart);
    if (footerStart === -1) {
      // Unterminated private key block: scrub from header onward rather than
      // rescanning or leaving key material exposed.
      out += value.slice(cursor, start) + REDACTION_MARK;
      break;
    }
    out += value.slice(cursor, start) + REDACTION_MARK;
    cursor = footerStart + footer.length;
  }
  return out;
}

function encodedVariants(secrets: readonly string[]): string[] {
  const out: string[] = [];
  for (const secret of secrets) {
    out.push(secret);
    const buf = Buffer.from(secret, "utf8");
    const b64 = buf.toString("base64");
    out.push(b64);
    out.push(b64.replace(/=+$/, ""));
    out.push(buf.toString("base64url"));
    const hex = buf.toString("hex");
    out.push(hex);
    out.push(hex.toUpperCase());
    const uri = encodeURIComponent(secret);
    if (uri !== secret) out.push(uri);
    const reversed = Array.from(secret).reverse().join("");
    if (reversed !== secret) out.push(reversed);
  }
  return out;
}

/**
 * Defense-in-depth redactor for trace text. Scrubs raw secret env values,
 * common encodings (base64, base64url, hex, URL-encoded, reversed), PEM private
 * key blocks, and well-known API token shapes in linear time.
 */
export function redactTraceText(
  value: string,
  secrets: readonly string[] = [],
): string {
  let out =
    secrets.length > 0 ? redactSecrets(value, encodedVariants(secrets)) : value;
  out = scrubPemPrivateKeys(out);
  for (const pattern of SECRET_TOKEN_PATTERNS) {
    out = out.replace(pattern, (_match, scheme: string | undefined) =>
      scheme ? `${scheme} ${REDACTION_MARK}` : REDACTION_MARK,
    );
  }
  return out;
}

export type TraceRenderOptions = {
  /**
   * Include raw reasoning, tool inputs/results, model replies, and error
   * payloads in rendered output. Defaults to `false` so untrusted or encoded
   * secrets never leak into public GitHub Actions step summaries.
   */
  readonly includeDetails?: boolean;
  /** Optional known secret values to scrub (raw + encoded) when `includeDetails` is true. */
  readonly secrets?: readonly string[];
};

export type ReviewerTrace = {
  readonly reviewer: string;
  readonly harness?: string;
  readonly events: readonly HarnessTraceEvent[];
};

/** Aggregated token, cache, cost, and duration metrics across trace events. */
export type TraceSummary = {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly reasoningTokens: number;
  readonly totalTokens: number;
  /** Percentage (0-100) of prompt tokens served from cache, when prompt tokens > 0. */
  readonly cacheHitRate?: number;
  /** Total USD cost across usage events when any event reported costUsd. */
  readonly costUsd?: number;
  /** Total duration in ms across usage events when any event reported durationMs. */
  readonly durationMs?: number;
  /** Total turn count reported across usage events. */
  readonly turns: number;
  /** True when at least one `usage` trace event was observed. */
  readonly hasUsage: boolean;
};

/**
 * Aggregate token, prompt-cache hit rate, cost, and duration telemetry from a
 * normalized sequence of harness trace events.
 */
export function summarizeTrace(
  events: readonly HarnessTraceEvent[],
): TraceSummary {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let reasoningTokens = 0;
  let totalTokens = 0;
  let costUsd = 0;
  let hasCost = false;
  let durationMs = 0;
  let hasDuration = false;
  let turns = 0;
  let hasUsage = false;

  for (const event of events) {
    if (event.type !== "usage") continue;
    hasUsage = true;
    inputTokens += event.inputTokens;
    outputTokens += event.outputTokens;
    cacheReadTokens += event.cacheReadTokens;
    cacheWriteTokens += event.cacheWriteTokens;
    if (event.reasoningTokens !== undefined) {
      reasoningTokens += event.reasoningTokens;
    }
    totalTokens += event.totalTokens;
    if (event.costUsd !== undefined) {
      costUsd += event.costUsd;
      hasCost = true;
    }
    if (event.durationMs !== undefined) {
      durationMs += event.durationMs;
      hasDuration = true;
    }
    turns += event.turns ?? 1;
  }

  const promptTokens = inputTokens + cacheReadTokens + cacheWriteTokens;
  const cacheHitRate =
    hasUsage && promptTokens > 0
      ? (cacheReadTokens / promptTokens) * 100
      : undefined;

  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    totalTokens,
    ...(cacheHitRate !== undefined ? { cacheHitRate } : {}),
    ...(hasCost ? { costUsd } : {}),
    ...(hasDuration ? { durationMs } : {}),
    turns,
    hasUsage,
  };
}

function formatTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(2)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return String(Math.round(count));
}

function formatCacheHitRate(rate: number): string {
  return `${Math.round(rate)}%`;
}

function formatCostUsd(cost: number): string {
  return `$${cost < 0.01 ? cost.toFixed(4) : cost.toFixed(2)}`;
}

function formatDurationMs(ms: number): string {
  if (ms >= 60_000) return `${(ms / 60_000).toFixed(1)}m`;
  if (ms >= 1_000) return `${(ms / 1_000).toFixed(1)}s`;
  return `${Math.round(ms)}ms`;
}

function formatUsageInlineStats(summary: TraceSummary): string[] {
  if (!summary.hasUsage) return [];
  const parts: string[] = [];
  if (summary.totalTokens > 0) {
    parts.push(`${formatTokens(summary.totalTokens)} tokens`);
  }
  if (summary.cacheHitRate !== undefined && summary.cacheReadTokens > 0) {
    parts.push(`${formatCacheHitRate(summary.cacheHitRate)} cache`);
  }
  if (summary.costUsd !== undefined) {
    parts.push(formatCostUsd(summary.costUsd));
  }
  if (summary.durationMs !== undefined) {
    parts.push(formatDurationMs(summary.durationMs));
  }
  return parts;
}

export function createTraceCollector(
  reviewer: string,
  harness?: string,
): {
  readonly events: HarnessTraceEvent[];
  readonly emit: (e: HarnessTraceEvent) => void;
  readonly read: () => ReviewerTrace;
} {
  const events: HarnessTraceEvent[] = [];
  return {
    events,
    emit: (e) => events.push(e),
    read: () => ({ reviewer, harness, events: [...events] }),
  };
}

function inline(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/`/g, "\\`")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ");
}

function blob(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function fenceFor(value: string): string {
  const longest = Math.max(
    0,
    ...Array.from(value.matchAll(/`+/g), (m) => m[0].length),
  );
  return "`".repeat(Math.max(3, longest + 1));
}

function truncate(value: string, max = BLOB_CHARS): string {
  if (value.length <= max) return value;
  const cut = value.slice(0, max);
  const newline = cut.lastIndexOf("\n");
  const space = cut.lastIndexOf(" ");
  const boundary = Math.max(newline, space);
  return `${boundary > max / 2 ? cut.slice(0, boundary) : cut}\n… truncated (${value.length.toLocaleString()} characters total)`;
}

function pretty(value: string): string {
  try {
    return JSON.stringify(JSON.parse(value) as unknown, null, 2);
  } catch {
    return value;
  }
}

function code(value: string, language = "text", max = BLOB_CHARS): string {
  const content = blob(truncate(pretty(value), max));
  const fence = fenceFor(content);
  return `${fence}${language}\n${content}\n${fence}`;
}

type PhaseTrace = {
  readonly name: string;
  model?: string;
  readonly events: HarnessTraceEvent[];
};

function splitPhases(events: readonly HarnessTraceEvent[]): PhaseTrace[] {
  const byName = new Map<string, PhaseTrace>();
  let lastPhaseName: string | undefined;
  for (const event of events) {
    const name = event.phase ?? lastPhaseName ?? "review";
    let phase = byName.get(name);
    if (!phase) {
      phase = { name, model: event.model, events: [] };
      byName.set(name, phase);
    } else if (!phase.model && event.model) {
      phase.model = event.model;
    }
    phase.events.push(event);
    lastPhaseName = name;
  }
  return [...byName.values()];
}

function phaseKind(phase: PhaseTrace): string {
  return phase.name.split(":")[0] ?? phase.name;
}

function phaseTitle(phase: PhaseTrace): string {
  const labels: Record<string, string> = {
    primary: "Review",
    fallback: "Retry",
    ensemble: "Independent review",
    verify: "Verify findings",
    review: "Review",
  };
  const kind = phaseKind(phase);
  // Only emit fixed phase labels so arbitrary untrusted phase strings cannot
  // smuggle content into the step summary.
  return labels[kind] ?? "Phase";
}

function renderPhase(phase: PhaseTrace, opts: TraceRenderOptions = {}): string {
  const includeDetails = opts.includeDetails === true;
  const secrets = opts.secrets ?? [];
  const scrub = (text: string): string => redactTraceText(text, secrets);

  let reasoning = "";
  let reply = "";
  const tools: { name: string; args?: string; result?: string }[] = [];
  let outcome: { status: "done" | "error"; text: string } | undefined;

  for (const event of phase.events) {
    switch (event.type) {
      case "reasoning":
        reasoning += event.delta;
        break;
      case "text":
        reply += event.delta;
        break;
      case "tool_start":
        tools.push({ name: event.name, args: event.args });
        break;
      case "tool_end": {
        const match = [...tools]
          .reverse()
          .find(
            (tool) => tool.result === undefined && tool.name === event.name,
          );
        if (match) match.result = event.result;
        else tools.push({ name: event.name, result: event.result });
        break;
      }
      case "done":
        outcome = { status: "done", text: event.text };
        break;
      case "error":
        outcome = { status: "error", text: event.error };
        break;
    }
  }

  const phaseSummary = summarizeTrace(phase.events);
  const status = outcome?.status === "error" ? "⚠️" : outcome ? "✅" : "⏳";
  const stats = [
    phase.model ? `\`${inline(scrub(phase.model))}\`` : undefined,
    reasoning
      ? `${reasoning.length.toLocaleString()} thinking chars`
      : undefined,
    tools.length
      ? `${tools.length} inspection${tools.length === 1 ? "" : "s"}`
      : undefined,
    ...formatUsageInlineStats(phaseSummary),
  ].filter(Boolean);
  const out = [`#### ${status} ${phaseTitle(phase)}`, stats.join(" · ")];

  if (!includeDetails) {
    if (outcome?.status === "error") {
      out.push(
        "> [!WARNING]\n> This phase failed. See the job log for details.",
      );
    } else if (!outcome) {
      out.push(
        "> [!NOTE]\n> This phase ended without a terminal event. See the job log for details.",
      );
    }
    return out.filter(Boolean).join("\n\n");
  }

  const terminal =
    outcome?.status === "error"
      ? `> [!WARNING]\n> This phase failed.\n\n${code(scrub(outcome.text))}`
      : !outcome
        ? "> [!NOTE]\n> This phase ended without a terminal event. See the job log for details."
        : undefined;
  const reserved = terminal ? terminal.length + 2 : 0;
  let truncated = false;

  const pushBlock = (block: string): boolean => {
    if ([...out, block].join("\n\n").length + reserved > PHASE_MAX_CHARS) {
      out.push(
        "> [!NOTE]\n> Phase truncated at a complete block. Additional detail remains in the job log.",
      );
      truncated = true;
      return false;
    }
    out.push(block);
    return true;
  };
  const finish = (): string => {
    if (terminal) out.push(terminal);
    return out.filter(Boolean).join("\n\n");
  };

  if (
    reasoning &&
    !pushBlock(
      `<details>\n<summary><strong>🧠 Thinking</strong> · ${reasoning.length.toLocaleString()} chars</summary>\n\n${code(scrub(reasoning), "text", REASONING_CHARS)}\n\n</details>`,
    )
  ) {
    return finish();
  }

  if (tools.length) {
    out.push("**Inspected**");
    for (const [index, tool] of tools.entries()) {
      const scrubbedArgs = tool.args ? scrub(tool.args) : undefined;
      const scrubbedResult = tool.result ? scrub(tool.result) : undefined;
      const summary = `${index + 1}. <code>${inline(scrub(tool.name))}</code>${scrubbedArgs ? ` · ${inline(truncate(scrubbedArgs, 180))}` : ""}`;
      const body = [
        scrubbedArgs ? `**Input**\n\n${code(scrubbedArgs, "json")}` : undefined,
        scrubbedResult
          ? `**Result**\n\n${code(scrubbedResult)}`
          : "_No result was captured._",
      ]
        .filter(Boolean)
        .join("\n\n");
      if (
        !pushBlock(
          `<details>\n<summary>${summary}</summary>\n\n${body}\n\n</details>`,
        )
      ) {
        return finish();
      }
    }
  }

  // The final done payload normally repeats the streamed reply. Show one copy.
  const final = outcome?.status === "done" ? outcome.text : reply;
  if (
    final &&
    !pushBlock(
      `<details>\n<summary><strong>📝 Output</strong> · ${final.length.toLocaleString()} chars</summary>\n\n${code(scrub(final), "json")}\n\n</details>`,
    )
  ) {
    return finish();
  }

  // Successful phases need no terminal callout; failures and incomplete streams
  // always retain theirs, even when earlier detail hit the phase cap.
  if (!truncated || terminal) return finish();
  return out.filter(Boolean).join("\n\n");
}

function collectTraceModels(events: readonly HarnessTraceEvent[]): string[] {
  return [
    ...new Set(
      events
        .map((event) => event.model?.trim())
        .filter((model): model is string => Boolean(model)),
    ),
  ];
}

function formatTraceModels(
  models: readonly string[],
  secrets: readonly string[] = [],
): string | undefined {
  if (models.length === 0) return undefined;
  return models
    .map((model) => `\`${inline(redactTraceText(model, secrets))}\``)
    .join(", ");
}

function traceStatus(events: readonly HarnessTraceEvent[]): {
  readonly icon: string;
  readonly label: string;
} {
  const hasError = events.some((event) => event.type === "error");
  const hasDone = events.some((event) => event.type === "done");
  if (hasError && !hasDone) return { icon: "⚠️", label: "⚠️ Failed" };
  if (hasError && hasDone) return { icon: "⚠️", label: "⚠️ Degraded" };
  if (hasDone) return { icon: "✅", label: "✅ Done" };
  return { icon: "➖", label: "➖ Empty" };
}

export function renderTraceSection(
  name: string,
  events: readonly HarnessTraceEvent[],
  opts: { harness?: string } & TraceRenderOptions = {},
): string {
  const secrets = opts.secrets ?? [];
  const safeName = inline(redactTraceText(name, secrets));
  const safeHarness = inline(
    redactTraceText(opts.harness ?? "unknown", secrets),
  );
  const phases = splitPhases(events);
  const models = collectTraceModels(events);
  const modelMeta = formatTraceModels(models, secrets);
  const tools = events.filter((event) => event.type === "tool_start").length;
  const status = traceStatus(events);

  const traceSummary = summarizeTrace(events);
  const meta = [
    `\`${safeHarness}\``,
    modelMeta,
    `${tools} inspection${tools === 1 ? "" : "s"}`,
    ...formatUsageInlineStats(traceSummary),
  ]
    .filter(Boolean)
    .join(" · ");
  const out = [`### ${status.icon} ${safeName}`, meta];

  if (
    opts.includeDetails &&
    opts.harness &&
    opts.harness !== "whip" &&
    opts.harness !== "pi"
  ) {
    out.push(
      `> [!NOTE]\n> Detailed reasoning and tool traces are currently available only for Whip and Pi. This reviewer used \`${safeHarness}\`.`,
    );
  }

  if (!events.length) out.push("_No trace events were captured._");
  else phases.forEach((phase) => out.push("---", renderPhase(phase, opts)));

  const kept: string[] = [];
  for (const block of out) {
    const next = [...kept, block].join("\n\n");
    if (Buffer.byteLength(next, "utf8") > SECTION_MAX_CHARS) {
      kept.push(
        `> [!NOTE]\n> Trace truncated at a complete block. Additional detail remains in the job log.`,
      );
      break;
    }
    kept.push(block);
  }
  return kept.join("\n\n");
}

export function renderReviewsTrace(
  traces: readonly ReviewerTrace[],
  opts: TraceRenderOptions = {},
): string {
  const secrets = opts.secrets ?? [];
  const summaries = traces.map((trace) => summarizeTrace(trace.events));
  const anyUsage = summaries.some((s) => s.hasUsage);
  const overallSummary = anyUsage
    ? summarizeTrace(traces.flatMap((t) => t.events))
    : undefined;
  const headerMeta = [
    `${traces.length} reviewer${traces.length === 1 ? "" : "s"}`,
    "Review → verify → post",
    ...(overallSummary ? formatUsageInlineStats(overallSummary) : []),
  ].join(" · ");
  const parts = [`## 🔎 Loupe trace`, headerMeta];
  if (!opts.includeDetails) {
    parts.push(
      "",
      "> [!NOTE]\n> Raw reasoning, tool inputs/results, and model outputs are omitted from the step summary by default.",
    );
  }
  let tableTruncated = false;
  if (traces.length > 1) {
    const rows = anyUsage
      ? [
          "| Reviewer | Status | Harness | Model | Inspections | Tokens | Cache | Cost | Duration |",
          "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
        ]
      : [
          "| Reviewer | Status | Harness | Model | Inspections |",
          "| --- | --- | --- | --- | --- |",
        ];
    for (const [index, trace] of traces.entries()) {
      const status = traceStatus(trace.events).label;
      const models = collectTraceModels(trace.events);
      const modelCell = formatTraceModels(models, secrets);
      const tools = trace.events.filter((e) => e.type === "tool_start").length;
      const safeReviewer = inline(redactTraceText(trace.reviewer, secrets));
      const safeHarness = inline(
        redactTraceText(trace.harness ?? "unknown", secrets),
      );
      const row = anyUsage
        ? (() => {
            const s = summaries[index] ?? summarizeTrace(trace.events);
            const tokensCell =
              s.hasUsage && s.totalTokens > 0
                ? formatTokens(s.totalTokens)
                : "-";
            const cacheCell =
              s.hasUsage && s.cacheHitRate !== undefined
                ? formatCacheHitRate(s.cacheHitRate)
                : "-";
            const costCell =
              s.hasUsage && s.costUsd !== undefined
                ? formatCostUsd(s.costUsd)
                : "-";
            const durationCell =
              s.hasUsage && s.durationMs !== undefined
                ? formatDurationMs(s.durationMs)
                : "-";
            return `| **${safeReviewer}** | ${status} | \`${safeHarness}\` | ${modelCell ?? "-"} | ${tools} | ${tokensCell} | ${cacheCell} | ${costCell} | ${durationCell} |`;
          })()
        : `| **${safeReviewer}** | ${status} | \`${safeHarness}\` | ${modelCell ?? "-"} | ${tools} |`;
      const candidate = [...parts, "", [...rows, row].join("\n")].join("\n");
      if (Buffer.byteLength(candidate, "utf8") > SUMMARY_MAX_CHARS) {
        tableTruncated = true;
        break;
      }
      rows.push(row);
    }
    parts.push("", rows.join("\n"));
    if (tableTruncated) {
      parts.push(
        "",
        "> [!NOTE]\n> Summary truncated between reviewers. Additional detail remains in the job log.",
      );
      return parts.join("\n");
    }
  }
  for (const trace of traces) {
    const section = renderTraceSection(trace.reviewer, trace.events, {
      harness: trace.harness,
      includeDetails: opts.includeDetails,
      secrets,
    });
    const next = [...parts, "", section].join("\n");
    if (Buffer.byteLength(next, "utf8") > SUMMARY_MAX_CHARS) {
      parts.push(
        "",
        "> [!NOTE]\n> Summary truncated between reviewers. Additional detail remains in the job log.",
      );
      break;
    }
    parts.push("", section);
  }
  return parts.join("\n");
}

export function writeReviewsTraceToSummary(
  traces: readonly ReviewerTrace[],
  env: NodeJS.ProcessEnv = process.env,
  opts: TraceRenderOptions = {},
): void {
  const path = env.GITHUB_STEP_SUMMARY;
  if (!path || traces.length === 0) return;
  const secrets = [
    ...new Set([...(opts.secrets ?? []), ...envSecretValues(env)]),
  ];
  appendFileSync(
    path,
    `\n${renderReviewsTrace(traces, {
      includeDetails: opts.includeDetails === true,
      secrets,
    })}\n`,
  );
}

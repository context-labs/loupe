import { appendFileSync } from "node:fs";

import type { HarnessTraceEvent } from "@loupe/harness";

/** Bounds keep the Actions summary readable and below GitHub's limits. */
export const SECTION_MAX_CHARS = 30000;
export const SUMMARY_MAX_CHARS = 100000;
export const BLOB_CHARS = 4000;
export const REASONING_CHARS = 6000;
const PHASE_MAX_CHARS = 24000;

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
  return labels[kind] ?? kind;
}

function renderPhase(phase: PhaseTrace): string {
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
    phase.model ? `\`${inline(phase.model)}\`` : undefined,
    reasoning
      ? `${reasoning.length.toLocaleString()} thinking chars`
      : undefined,
    tools.length
      ? `${tools.length} inspection${tools.length === 1 ? "" : "s"}`
      : undefined,
    ...formatUsageInlineStats(phaseSummary),
  ].filter(Boolean);
  const out = [`#### ${status} ${phaseTitle(phase)}`, stats.join(" · ")];
  const terminal =
    outcome?.status === "error"
      ? `> [!WARNING]\n> This phase failed.\n\n${code(outcome.text)}`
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
      `<details>\n<summary><strong>🧠 Thinking</strong> · ${reasoning.length.toLocaleString()} chars</summary>\n\n${code(reasoning, "text", REASONING_CHARS)}\n\n</details>`,
    )
  ) {
    return finish();
  }

  if (tools.length) {
    out.push("**Inspected**");
    for (const [index, tool] of tools.entries()) {
      const summary = `${index + 1}. <code>${inline(tool.name)}</code>${tool.args ? ` · ${inline(truncate(tool.args, 180))}` : ""}`;
      const body = [
        tool.args ? `**Input**\n\n${code(tool.args, "json")}` : undefined,
        tool.result
          ? `**Result**\n\n${code(tool.result)}`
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
      `<details>\n<summary><strong>📝 Output</strong> · ${final.length.toLocaleString()} chars</summary>\n\n${code(final, "json")}\n\n</details>`,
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

function formatTraceModels(models: readonly string[]): string | undefined {
  if (models.length === 0) return undefined;
  return models.map((model) => `\`${inline(model)}\``).join(", ");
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
  opts: { harness?: string } = {},
): string {
  const phases = splitPhases(events);
  const models = collectTraceModels(events);
  const modelMeta = formatTraceModels(models);
  const tools = events.filter((event) => event.type === "tool_start").length;
  const status = traceStatus(events);

  const traceSummary = summarizeTrace(events);
  const meta = [
    `\`${inline(opts.harness ?? "unknown")}\``,
    modelMeta,
    `${tools} inspection${tools === 1 ? "" : "s"}`,
    ...formatUsageInlineStats(traceSummary),
  ]
    .filter(Boolean)
    .join(" · ");
  const out = [`### ${status.icon} ${inline(name)}`, meta];

  if (opts.harness && opts.harness !== "whip" && opts.harness !== "pi") {
    out.push(
      `> [!NOTE]\n> Detailed reasoning and tool traces are currently available only for Whip and Pi. This reviewer used \`${inline(opts.harness)}\`.`,
    );
  }

  if (!events.length) out.push("_No trace events were captured._");
  else phases.forEach((phase) => out.push("---", renderPhase(phase)));

  const kept: string[] = [];
  for (const block of out) {
    const next = [...kept, block].join("\n\n");
    if (next.length > SECTION_MAX_CHARS) {
      kept.push(
        `> [!NOTE]\n> Trace truncated at a complete block. Additional detail remains in the job log.`,
      );
      break;
    }
    kept.push(block);
  }
  return kept.join("\n\n");
}

export function renderReviewsTrace(traces: readonly ReviewerTrace[]): string {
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
      const modelCell = formatTraceModels(models);
      const tools = trace.events.filter((e) => e.type === "tool_start").length;
      if (anyUsage) {
        const s = summaries[index] ?? summarizeTrace(trace.events);
        const tokensCell =
          s.hasUsage && s.totalTokens > 0 ? formatTokens(s.totalTokens) : "-";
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
        rows.push(
          `| **${inline(trace.reviewer)}** | ${status} | \`${inline(trace.harness ?? "unknown")}\` | ${modelCell ?? "-"} | ${tools} | ${tokensCell} | ${cacheCell} | ${costCell} | ${durationCell} |`,
        );
      } else {
        rows.push(
          `| **${inline(trace.reviewer)}** | ${status} | \`${inline(trace.harness ?? "unknown")}\` | ${modelCell ?? "—"} | ${tools} |`,
        );
      }
    }
    parts.push("", rows.join("\n"));
  }
  for (const trace of traces) {
    const section = renderTraceSection(trace.reviewer, trace.events, {
      harness: trace.harness,
    });
    const next = [...parts, "", section].join("\n");
    if (next.length > SUMMARY_MAX_CHARS) {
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
): void {
  const path = env.GITHUB_STEP_SUMMARY;
  if (!path || traces.length === 0) return;
  appendFileSync(path, `\n${renderReviewsTrace(traces)}\n`);
}

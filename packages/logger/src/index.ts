export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVELS: readonly LogLevel[] = ["debug", "info", "warn", "error"];
const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

// OpenTelemetry SeverityNumber values per OTLP specification.
const OTEL_SEVERITY: Record<LogLevel, { number: number; text: string }> = {
  debug: { number: 5, text: "DEBUG" },
  info: { number: 9, text: "INFO" },
  warn: { number: 13, text: "WARN" },
  error: { number: 17, text: "ERROR" },
};

const ANSI_LEVEL: Record<LogLevel, string> = {
  debug: "\x1b[34mdebug\x1b[0m",
  info: "\x1b[32minfo\x1b[0m",
  warn: "\x1b[33mwarn\x1b[0m",
  error: "\x1b[31merror\x1b[0m",
};

const MAX_OTLP_QUEUE = 1024;
const OTLP_BATCH_SIZE = 64;
const OTLP_FLUSH_INTERVAL_MS = 5_000;
const OTLP_TIMEOUT_MS = 5_000;

export type LogProps = Record<string, unknown>;

/** Structured logger: `logger.info("msg", { field })`, mirrors the monorepo shape. */
export type Logger = {
  debug(message: string, props?: LogProps): void;
  info(message: string, props?: LogProps): void;
  warn(message: string, props?: LogProps): void;
  error(message: string, props?: LogProps): void;
  child(name: string, props?: LogProps): Logger;
};

type OtlpAnyValue =
  | { stringValue: string }
  | { intValue: string }
  | { doubleValue: number }
  | { boolValue: boolean };

type OtlpKeyValue = {
  key: string;
  value: OtlpAnyValue;
};

type OtlpLogRecord = {
  timeUnixNano: string;
  severityNumber: number;
  severityText: string;
  body: { stringValue: string };
  attributes: OtlpKeyValue[];
};

function parseLevel(raw: string | undefined): LogLevel {
  if (!raw) return "info";
  const lower = raw.toLowerCase();
  if ((LEVELS as readonly string[]).includes(lower)) return lower as LogLevel;
  throw new Error(`Invalid LOG_LEVEL "${raw}". Use: ${LEVELS.join(", ")}`);
}

function safeJsonStringify(value: unknown): string {
  const seen = new WeakSet<object>();
  return JSON.stringify(value, (_key, v: unknown) => {
    if (typeof v === "bigint") return v.toString();
    if (v instanceof Error) {
      return { name: v.name, message: v.message, stack: v.stack };
    }
    if (typeof v === "object" && v !== null) {
      if (seen.has(v)) return "[Circular]";
      seen.add(v);
    }
    return v;
  });
}

function formatLocalTime(now: Date): string {
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  const ss = String(now.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function toOtlpValue(value: unknown): OtlpAnyValue {
  if (typeof value === "boolean") return { boolValue: value };
  if (typeof value === "number" && Number.isFinite(value)) {
    return Number.isInteger(value)
      ? { intValue: String(value) }
      : { doubleValue: value };
  }
  if (typeof value === "string") return { stringValue: value };
  return { stringValue: safeJsonStringify(value) };
}

function parseOtlpHeaders(raw: string | undefined): Record<string, string> {
  if (!raw) return {};
  const headers: Record<string, string> = {};
  for (const part of raw.split(",")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key && val) headers[key] = decodeURIComponent(val);
  }
  return headers;
}

class OtlpJsonExporter {
  private readonly queue: OtlpLogRecord[] = [];
  private readonly timer: ReturnType<typeof setInterval>;
  private inflight: Promise<void> = Promise.resolve();

  constructor(
    private readonly endpoint: string,
    private readonly serviceName: string,
    private readonly headers: Record<string, string>,
  ) {
    this.timer = setInterval(() => {
      void this.flush();
    }, OTLP_FLUSH_INTERVAL_MS);
    this.timer.unref();
  }

  enqueue(level: LogLevel, message: string, fields: LogProps, now: Date): void {
    if (this.queue.length >= MAX_OTLP_QUEUE) {
      this.queue.shift();
    }
    const sev = OTEL_SEVERITY[level];
    const attributes: OtlpKeyValue[] = [];
    for (const [key, value] of Object.entries(fields)) {
      if (value === undefined) continue;
      attributes.push({ key, value: toOtlpValue(value) });
    }
    this.queue.push({
      timeUnixNano: `${BigInt(now.getTime()) * 1_000_000n}`,
      severityNumber: sev.number,
      severityText: sev.text,
      body: { stringValue: message },
      attributes,
    });
    if (this.queue.length >= OTLP_BATCH_SIZE) {
      void this.flush();
    }
  }

  flush(): Promise<void> {
    if (this.queue.length === 0) return this.inflight;
    const batch = this.queue.splice(0, this.queue.length);
    const payload = {
      resourceLogs: [
        {
          resource: {
            attributes: [
              {
                key: "service.name",
                value: { stringValue: this.serviceName },
              },
            ],
          },
          scopeLogs: [
            {
              scope: { name: "@loupe/logger" },
              logRecords: batch,
            },
          ],
        },
      ],
    };
    const next = this.inflight.then(async () => {
      try {
        await fetch(this.endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...this.headers,
          },
          body: safeJsonStringify(payload),
          signal: AbortSignal.timeout(OTLP_TIMEOUT_MS),
        });
      } catch {
        // OTLP telemetry export is best-effort and must never crash the caller.
      }
    });
    this.inflight = next;
    return next;
  }

  async shutdown(): Promise<void> {
    clearInterval(this.timer);
    await this.flush();
  }
}

let activeExporter: OtlpJsonExporter | undefined;

export type LoggerOptions = {
  readonly level?: LogLevel;
  readonly json?: boolean;
  readonly writeLine?: (line: string) => void;
  readonly otlpEndpoint?: string;
  readonly otlpHeaders?: string;
};

/**
 * Create a structured logger. Pretty ANSI output locally, JSON lines in CI.
 * When `OTEL_EXPORTER_OTLP_ENDPOINT` is set, also batches records to OTLP/HTTP
 * JSON over native `fetch` with no third-party logging or OTel dependencies.
 */
export function createRootLogger(
  serviceName: string,
  options: LoggerOptions = {},
): Logger {
  const minRank =
    LEVEL_RANK[options.level ?? parseLevel(process.env.LOG_LEVEL)];
  const useJson =
    options.json ??
    (process.env.CI === "true" || process.env.IS_DEPLOYED === "true");
  const writeLine =
    options.writeLine ??
    ((line: string) => void process.stdout.write(`${line}\n`));

  const endpoint =
    options.otlpEndpoint ?? process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  let exporter: OtlpJsonExporter | undefined;
  if (endpoint) {
    exporter = new OtlpJsonExporter(
      endpoint,
      serviceName,
      parseOtlpHeaders(
        options.otlpHeaders ?? process.env.OTEL_EXPORTER_OTLP_HEADERS,
      ),
    );
    activeExporter = exporter;
  }

  const build = (baseFields: LogProps): Logger => {
    const emit = (level: LogLevel, message: string, props?: LogProps): void => {
      if (LEVEL_RANK[level] < minRank) return;
      const now = new Date();
      const merged: LogProps = props
        ? { ...baseFields, ...props }
        : { ...baseFields };
      if (useJson) {
        writeLine(
          safeJsonStringify({
            level,
            message,
            ...merged,
            timestamp: now.toISOString(),
          }),
        );
      } else {
        const extra =
          Object.keys(merged).length > 0 ? ` ${safeJsonStringify(merged)}` : "";
        writeLine(
          `${formatLocalTime(now)} ${ANSI_LEVEL[level]} ${message}${extra}`,
        );
      }
      exporter?.enqueue(level, message, merged, now);
    };

    return {
      debug: (m, p) => emit("debug", m, p),
      info: (m, p) => emit("info", m, p),
      warn: (m, p) => emit("warn", m, p),
      error: (m, p) => emit("error", m, p),
      child: (name, p) => build({ ...baseFields, component: name, ...p }),
    };
  };

  return build({});
}

/** Flush and close the OTLP exporter, if one was configured. Call at exit. */
export async function shutdownLogger(): Promise<void> {
  const exporter = activeExporter;
  activeExporter = undefined;
  if (exporter) await exporter.shutdown();
}

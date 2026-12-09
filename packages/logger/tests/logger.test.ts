import { afterEach, describe, expect, it, vi } from "vitest";

import { createRootLogger, shutdownLogger } from "../src/index";

describe("@loupe/logger", () => {
  afterEach(async () => {
    await shutdownLogger();
    vi.restoreAllMocks();
  });

  it("emits JSON lines with child context and filters by level", () => {
    const lines: string[] = [];
    const root = createRootLogger("loupe-test", {
      level: "info",
      json: true,
      writeLine: (line) => lines.push(line),
      otlpEndpoint: "",
    });
    const child = root.child("github", { repo: "context-labs/loupe" });

    child.debug("hidden");
    child.info("published", { count: 3 });

    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
    expect(parsed.level).toBe("info");
    expect(parsed.message).toBe("published");
    expect(parsed.component).toBe("github");
    expect(parsed.repo).toBe("context-labs/loupe");
    expect(parsed.count).toBe(3);
    expect(typeof parsed.timestamp).toBe("string");
  });

  it("handles circular references and errors without throwing", () => {
    const lines: string[] = [];
    const logger = createRootLogger("loupe-test", {
      level: "debug",
      json: true,
      writeLine: (line) => lines.push(line),
      otlpEndpoint: "",
    });
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    logger.error("boom", { circular, err: new Error("bad") });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("[Circular]");
    expect(lines[0]).toContain("bad");
  });

  it("exports batched OTLP JSON records on shutdown", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 200 }));
    const logger = createRootLogger("loupe-action", {
      level: "info",
      json: true,
      writeLine: () => {},
      otlpEndpoint: "https://otlp.example.com/v1/logs",
      otlpHeaders: "Authorization=Bearer%20tok",
    });

    logger.warn("rate limited", { retries: 2, ok: false });
    await shutdownLogger();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe("https://otlp.example.com/v1/logs");
    expect(init?.method).toBe("POST");
    const headers = init?.headers as Record<string, string>;
    expect(headers["Authorization"]).toBe("Bearer tok");
    expect(typeof init?.body).toBe("string");
    const body = JSON.parse(init?.body as string) as {
      resourceLogs: {
        resource: {
          attributes: { key: string; value: { stringValue: string } }[];
        };
        scopeLogs: {
          logRecords: {
            severityText: string;
            body: { stringValue: string };
            attributes: { key: string; value: Record<string, unknown> }[];
          }[];
        }[];
      }[];
    };
    expect(
      body.resourceLogs[0]?.resource.attributes[0]?.value.stringValue,
    ).toBe("loupe-action");
    const record = body.resourceLogs[0]?.scopeLogs[0]?.logRecords[0];
    expect(record?.severityText).toBe("WARN");
    expect(record?.body.stringValue).toBe("rate limited");
    expect(record?.attributes).toEqual([
      { key: "retries", value: { intValue: "2" } },
      { key: "ok", value: { boolValue: false } },
    ]);
  });
});

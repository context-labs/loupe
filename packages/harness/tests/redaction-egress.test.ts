import { describe, expect, it } from "vitest";

import type { Logger } from "@loupe/logger";

import {
  HarnessError,
  REDACTION_MARK,
  runCli,
  runWhipStreaming,
  type HarnessContext,
} from "../src/index";

/**
 * These tests pin the F-93 fix: known secrets must be scrubbed from the value
 * the harness RETURNS (what every publisher posts to GitHub), not only from the
 * trace copy. We drive the real adapters against a throwaway `node` subprocess
 * so the resolved reply / thrown error is exercised end to end, no spawn mock.
 */

const SECRET = "sk-planted-secret-abc123def456";

function silentLogger(): Logger {
  const log: Logger = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    child: () => log,
  };
  return log;
}

function ctx(overrides: Partial<HarnessContext> = {}): HarnessContext {
  return {
    systemPrompt: "",
    userPrompt: "prompt",
    workdir: process.cwd(),
    env: { TEST_API_KEY: SECRET },
    logger: silentLogger(),
    ...overrides,
  };
}

/** A node script that drains stdin (so the parent's write never EPIPEs). */
function node(body: string): { bin: string; args: string[] } {
  return {
    bin: process.execPath,
    args: [
      "-e",
      `let _="";process.stdin.on("data",d=>_+=d);process.stdin.on("end",()=>{${body}});`,
    ],
  };
}

describe("runWhipStreaming redacts secrets from the returned reply", () => {
  it("scrubs the secret out of a done event's final text", async () => {
    const script = node(
      `process.stdout.write(JSON.stringify({type:"done",text:"final has ${SECRET} inside"})+"\\n");process.exit(0);`,
    );
    const out = await runWhipStreaming(script.args, ctx(), script.bin);
    expect(out).not.toContain(SECRET);
    expect(out).toContain(REDACTION_MARK);
  });

  it("scrubs the secret out of accumulated text deltas (no done event)", async () => {
    const script = node(
      `process.stdout.write(JSON.stringify({type:"text",delta:"key is ${SECRET} ok"})+"\\n");process.exit(0);`,
    );
    const out = await runWhipStreaming(script.args, ctx(), script.bin);
    expect(out).not.toContain(SECRET);
    expect(out).toContain(REDACTION_MARK);
  });

  it("scrubs the secret out of stderr embedded in the thrown error", async () => {
    const script = node(
      `process.stderr.write("boom ${SECRET} boom");process.exit(2);`,
    );
    await expect(
      runWhipStreaming(script.args, ctx(), script.bin),
    ).rejects.toSatisfy(
      (e: unknown) =>
        e instanceof HarnessError &&
        !e.message.includes(SECRET) &&
        e.message.includes(REDACTION_MARK),
    );
  });

  it("scrubs the secret out of a whip error event's thrown message", async () => {
    const script = node(
      `process.stdout.write(JSON.stringify({type:"error",error:"provider said ${SECRET}"})+"\\n");process.exit(0);`,
    );
    await expect(
      runWhipStreaming(script.args, ctx(), script.bin),
    ).rejects.toSatisfy(
      (e: unknown) =>
        e instanceof HarnessError &&
        !e.message.includes(SECRET) &&
        e.message.includes(REDACTION_MARK),
    );
  });
});

describe("runCli redacts secrets from the resolved reply", () => {
  it("scrubs the secret out of stdout", async () => {
    const script = node(
      `process.stdout.write("reply with ${SECRET} inside");process.exit(0);`,
    );
    const out = await runCli(script.bin, script.args, "stdin", ctx());
    expect(out).not.toContain(SECRET);
    expect(out).toContain(REDACTION_MARK);
  });

  it("scrubs the secret out of stderr embedded in the thrown error", async () => {
    const script = node(
      `process.stderr.write("fatal ${SECRET} fatal");process.exit(3);`,
    );
    await expect(
      runCli(script.bin, script.args, "stdin", ctx()),
    ).rejects.toSatisfy(
      (e: unknown) =>
        e instanceof HarnessError &&
        !e.message.includes(SECRET) &&
        e.message.includes(REDACTION_MARK),
    );
  });

  it("redacts stderr secrets straddling the 2000-char truncation boundary, scrubs debug logs, and handles EPIPE on early exit", async () => {
    const debugLogs: string[] = [];
    const capturingLogger: Logger = {
      debug(msg, props) {
        debugLogs.push(msg, JSON.stringify(props ?? {}));
      },
      info() {},
      warn() {},
      error() {},
      child: () => capturingLogger,
    };

    const boundaryScript = node(
      `process.stderr.write("a".repeat(1990) + ${JSON.stringify(SECRET)} + "tail");process.exit(2);`,
    );
    await expect(
      runCli(
        boundaryScript.bin,
        boundaryScript.args,
        "stdin",
        ctx({ logger: capturingLogger }),
      ),
    ).rejects.toSatisfy(
      (e: unknown) =>
        e instanceof HarnessError &&
        !e.message.includes(SECRET.slice(0, 10)) &&
        e.message.includes(REDACTION_MARK),
    );
    expect(debugLogs.join("\n")).not.toContain(SECRET);

    // Split secret across multiple whip text deltas must be scrubbed in the assembled reply.
    const splitScript = node(
      `process.stdout.write(JSON.stringify({type:"text",delta:${JSON.stringify(`pre ${SECRET.slice(0, 10)}`)}})+"\\n");` +
        `process.stdout.write(JSON.stringify({type:"text",delta:${JSON.stringify(`${SECRET.slice(10)} post`)}})+"\\n");` +
        `process.exit(0);`,
    );
    const assembled = await runWhipStreaming(
      splitScript.args,
      ctx({ logger: capturingLogger }),
      splitScript.bin,
    );
    expect(assembled).toBe(`pre ${REDACTION_MARK} post`);
    expect(assembled).not.toContain(SECRET);

    // Early child exit without reading stdin must not throw uncaught EPIPE.
    const earlyExit = {
      bin: process.execPath,
      args: ["-e", `process.stdout.write("fast-ok");process.exit(0);`],
    };
    const bigStdin = "x".repeat(512 * 1024);
    await expect(
      runCli(earlyExit.bin, earlyExit.args, bigStdin, ctx()),
    ).resolves.toBe("fast-ok");
  });
});

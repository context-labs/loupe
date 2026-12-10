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

  it("does not leak secrets split across stdout or stderr chunks into live debug logs", async () => {
    const cliDebugLogs: string[] = [];
    const cliLogger: Logger = {
      debug(msg, props) {
        cliDebugLogs.push(msg, JSON.stringify(props ?? {}));
      },
      info() {},
      warn() {},
      error() {},
      child: () => cliLogger,
    };

    const partA = SECRET.slice(0, 12);
    const partB = SECRET.slice(12);
    const splitCliScript = node(
      `const s = process.env.TEST_API_KEY || "";` +
        `process.stdout.write("out-pre " + s.slice(0, 12));` +
        `process.stderr.write("err-pre " + s.slice(0, 12));` +
        `setTimeout(() => {` +
        `process.stdout.write(s.slice(12) + " out-post\\n");` +
        `process.stderr.write(s.slice(12) + " err-post\\n");` +
        `process.exit(0);` +
        `}, 40);`,
    );
    const cliOut = await runCli(
      splitCliScript.bin,
      splitCliScript.args,
      "stdin",
      ctx({ logger: cliLogger }),
    );
    expect(cliOut).toContain(`out-pre ${REDACTION_MARK} out-post`);
    const cliJoined = cliDebugLogs.join("\n");
    expect(cliJoined).not.toContain(SECRET);
    expect(cliJoined).not.toContain(partA);
    expect(cliJoined).not.toContain(partB);
    expect(cliJoined).toContain(REDACTION_MARK);

    const whipDebugLogs: string[] = [];
    const whipLogger: Logger = {
      debug(msg, props) {
        whipDebugLogs.push(msg, JSON.stringify(props ?? {}));
      },
      info() {},
      warn() {},
      error() {},
      child: () => whipLogger,
    };
    const splitWhipScript = node(
      `const s = process.env.TEST_API_KEY || "";` +
        `process.stderr.write("whip-err " + s.slice(0, 12));` +
        `setTimeout(() => {` +
        `process.stderr.write(s.slice(12) + " tail\\n");` +
        `process.stdout.write(JSON.stringify({type:"done",text:"ok"}) + "\\n");` +
        `process.exit(0);` +
        `}, 40);`,
    );
    const whipOut = await runWhipStreaming(
      splitWhipScript.args,
      ctx({ logger: whipLogger }),
      splitWhipScript.bin,
    );
    expect(whipOut).toBe("ok");
    const whipJoined = whipDebugLogs.join("\n");
    expect(whipJoined).not.toContain(SECRET);
    expect(whipJoined).not.toContain(partA);
    expect(whipJoined).not.toContain(partB);
    expect(whipJoined).toContain(REDACTION_MARK);
  });
});

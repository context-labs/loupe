import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  armIdleTimeout,
  armTimeout,
  HarnessError,
  killProcessTree,
  runCli,
  runWhipStreaming,
} from "../src/index";

describe("armTimeout", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("kills the child and rejects once the timeout elapses", () => {
    vi.useFakeTimers();
    const kill = vi.fn();
    const reject = vi.fn();
    armTimeout({ kill }, "whip", reject);

    // Well past the 15-minute default ceiling.
    vi.advanceTimersByTime(16 * 60_000);

    expect(kill).toHaveBeenCalledWith("SIGKILL");
    expect(reject).toHaveBeenCalledTimes(1);
    const err = reject.mock.calls[0]![0] as HarnessError;
    expect(err).toBeInstanceOf(HarnessError);
    expect(err.kind).toBe("timeout");
    expect(err.message).toContain("timed out");
  });

  it("does nothing once cleared (normal completion)", () => {
    vi.useFakeTimers();
    const kill = vi.fn();
    const reject = vi.fn();
    const clear = armTimeout({ kill }, "whip", reject);

    clear();
    vi.advanceTimersByTime(16 * 60_000);

    expect(kill).not.toHaveBeenCalled();
    expect(reject).not.toHaveBeenCalled();
  });
});

describe("armIdleTimeout", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("kills the child and rejects after idleMs of complete silence", () => {
    vi.useFakeTimers();
    const kill = vi.fn();
    const reject = vi.fn();
    armIdleTimeout({ kill }, "whip", reject, 30_000);

    vi.advanceTimersByTime(30_000);

    expect(kill).toHaveBeenCalledWith("SIGKILL");
    expect(reject).toHaveBeenCalledTimes(1);
    const err = reject.mock.calls[0]![0] as HarnessError;
    expect(err).toBeInstanceOf(HarnessError);
    expect(err.kind).toBe("timeout");
    expect(err.message).toContain("stalled with no output");
  });

  it("resets the deadline on touch() so active streaming is not killed", () => {
    vi.useFakeTimers();
    const kill = vi.fn();
    const reject = vi.fn();
    const idle = armIdleTimeout({ kill }, "whip", reject, 30_000);

    vi.advanceTimersByTime(20_000);
    idle.touch();
    vi.advanceTimersByTime(20_000);
    idle.touch();
    vi.advanceTimersByTime(20_000);

    expect(kill).not.toHaveBeenCalled();
    expect(reject).not.toHaveBeenCalled();

    // Once silent for the full idle window, it fires.
    vi.advanceTimersByTime(10_000);
    expect(kill).toHaveBeenCalledWith("SIGKILL");
    expect(reject).toHaveBeenCalledTimes(1);
  });

  it("does nothing once cleared", () => {
    vi.useFakeTimers();
    const kill = vi.fn();
    const reject = vi.fn();
    const idle = armIdleTimeout({ kill }, "whip", reject, 30_000);

    idle.clear();
    vi.advanceTimersByTime(60_000);

    expect(kill).not.toHaveBeenCalled();
    expect(reject).not.toHaveBeenCalled();
  });

  it("ignores late touch() calls after clear() so settled runs cannot re-arm the idle timer", () => {
    vi.useFakeTimers();
    const kill = vi.fn();
    const reject = vi.fn();
    const idle = armIdleTimeout({ kill }, "whip", reject, 30_000);

    idle.clear();
    idle.touch();
    vi.advanceTimersByTime(60_000);

    expect(kill).not.toHaveBeenCalled();
    expect(reject).not.toHaveBeenCalled();
  });

  it("suspends firing while paused (ignoring touch()) and re-arms a fresh window on resume()", () => {
    vi.useFakeTimers();
    const kill = vi.fn();
    const reject = vi.fn();
    const idle = armIdleTimeout({ kill }, "whip", reject, 30_000);

    vi.advanceTimersByTime(20_000);
    idle.pause();
    // Touch while paused must not re-arm the timer.
    idle.touch();
    vi.advanceTimersByTime(120_000);

    expect(kill).not.toHaveBeenCalled();
    expect(reject).not.toHaveBeenCalled();

    // Resuming arms a full fresh 30s window.
    idle.resume();
    vi.advanceTimersByTime(29_999);
    expect(kill).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(kill).toHaveBeenCalledWith("SIGKILL");
    expect(reject).toHaveBeenCalledTimes(1);
    expect((reject.mock.calls[0]![0] as HarnessError).kind).toBe("timeout");
  });

  it("ignores resume() after clear()", () => {
    vi.useFakeTimers();
    const kill = vi.fn();
    const reject = vi.fn();
    const idle = armIdleTimeout({ kill }, "whip", reject, 30_000);

    idle.pause();
    idle.clear();
    idle.resume();
    vi.advanceTimersByTime(60_000);

    expect(kill).not.toHaveBeenCalled();
    expect(reject).not.toHaveBeenCalled();
  });
});

describe("runWhipStreaming subagent idle pause", () => {
  const noopLogger = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    child: () => noopLogger,
  };

  it("does not idle-kill while parallel subagent calls are in flight, and resumes once all finish", async () => {
    // Emit two parallel subagent tool_starts, finish #1 immediately, stay silent
    // for 350ms (> 150ms idle timeout) while #2 runs, then finish #2 and emit done.
    const script = [
      `console.log(JSON.stringify({ type: "tool_start", name: "subagent", args: "a" }));`,
      `console.log(JSON.stringify({ type: "tool_start", name: "subagent", args: "b" }));`,
      `console.log(JSON.stringify({ type: "tool_end", name: "subagent", result: "a-done" }));`,
      `setTimeout(() => {`,
      `  console.log(JSON.stringify({ type: "tool_end", name: "subagent", result: "b-done" }));`,
      `  console.log(JSON.stringify({ type: "done", text: "ok-after-subagents" }));`,
      `}, 350);`,
    ].join("\n");

    const result = await runWhipStreaming(
      ["-e", script],
      {
        systemPrompt: "",
        userPrompt: "",
        workdir: process.cwd(),
        env: {},
        logger: noopLogger,
      },
      process.execPath,
      150,
    );
    expect(result).toBe("ok-after-subagents");
  });

  it("re-arms the idle timeout after the last subagent completes", async () => {
    // Subagent finishes cleanly, then the process stalls silently past 150ms.
    const script = [
      `console.log(JSON.stringify({ type: "tool_start", name: "subagent", args: "a" }));`,
      `setTimeout(() => {`,
      `  console.log(JSON.stringify({ type: "tool_end", name: "subagent", result: "a-done" }));`,
      `  setTimeout(() => {}, 10000);`,
      `}, 50);`,
    ].join("\n");

    await expect(
      runWhipStreaming(
        ["-e", script],
        {
          systemPrompt: "",
          userPrompt: "",
          workdir: process.cwd(),
          env: {},
          logger: noopLogger,
        },
        process.execPath,
        150,
      ),
    ).rejects.toMatchObject({
      name: "HarnessError",
      kind: "timeout",
    });
  });
});

describe("killProcessTree", () => {
  it("terminates a detached child and its grandchild holding stdout open without leaving orphans", async () => {
    if (process.platform === "win32") return;
    const child = spawn(
      "sh",
      [
        "-c",
        'node -e "console.log(process.pid); setTimeout(() => {}, 30000)" & wait',
      ],
      { detached: true },
    );

    const grandchildPid = await new Promise<number>((resolve, reject) => {
      let buf = "";
      child.stdout.on("data", (d: Buffer) => {
        buf += d.toString("utf8");
        const m = buf.match(/\d+/);
        if (m) resolve(Number(m[0]));
      });
      child.on("error", reject);
    });

    // Confirm grandchild is alive before tearing down the process group.
    expect(() => process.kill(grandchildPid, 0)).not.toThrow();

    killProcessTree(child, "SIGKILL", true);

    // Poll briefly for the OS to reap the SIGKILLed grandchild.
    const deadline = Date.now() + 3_000;
    let alive = true;
    while (Date.now() < deadline) {
      try {
        process.kill(grandchildPid, 0);
        await new Promise((r) => setTimeout(r, 25));
      } catch {
        alive = false;
        break;
      }
    }
    expect(alive).toBe(false);
  });
});

describe("subprocess ctx.signal abort wiring", () => {
  const noopLogger = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    child: () => noopLogger,
  };

  it("runCli rejects immediately when ctx.signal is already aborted and kills active subprocess on abort", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      runCli(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], "", {
        systemPrompt: "",
        userPrompt: "",
        workdir: process.cwd(),
        env: {},
        signal: preAborted.signal,
        logger: noopLogger,
      }),
    ).rejects.toMatchObject({
      name: "HarnessError",
      message: expect.stringContaining("aborted"),
    });

    const ac = new AbortController();
    const startedAt = Date.now();
    const runPromise = runCli(
      process.execPath,
      ["-e", "setTimeout(() => {}, 30000)"],
      "",
      {
        systemPrompt: "",
        userPrompt: "",
        workdir: process.cwd(),
        env: {},
        signal: ac.signal,
        logger: noopLogger,
      },
    );
    setTimeout(() => ac.abort(), 60);
    await expect(runPromise).rejects.toMatchObject({
      name: "HarnessError",
      message: expect.stringContaining("aborted"),
    });
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  it("runWhipStreaming rejects immediately when ctx.signal is already aborted and kills active subprocess on abort", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      runWhipStreaming(
        ["-e", "setTimeout(() => {}, 30000)"],
        {
          systemPrompt: "",
          userPrompt: "",
          workdir: process.cwd(),
          env: {},
          signal: preAborted.signal,
          logger: noopLogger,
        },
        process.execPath,
        10_000,
      ),
    ).rejects.toMatchObject({
      name: "HarnessError",
      message: "whip aborted",
    });

    const ac = new AbortController();
    const startedAt = Date.now();
    const runPromise = runWhipStreaming(
      ["-e", "setTimeout(() => {}, 30000)"],
      {
        systemPrompt: "",
        userPrompt: "",
        workdir: process.cwd(),
        env: {},
        signal: ac.signal,
        logger: noopLogger,
      },
      process.execPath,
      10_000,
    );
    setTimeout(() => ac.abort(), 60);
    await expect(runPromise).rejects.toMatchObject({
      name: "HarnessError",
      message: "whip aborted",
    });
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  it("escalates SIGTERM to SIGKILL on ctx.signal abort for SIGTERM-ignoring children in runCli and runWhipStreaming", async () => {
    if (process.platform === "win32") return;
    const dir = mkdtempSync(join(tmpdir(), "loupe-abort-sigkill-"));
    try {
      const waitForPidFile = async (pidFile: string): Promise<number> => {
        const deadline = Date.now() + 3_000;
        while (Date.now() < deadline) {
          if (existsSync(pidFile)) {
            const raw = readFileSync(pidFile, "utf8").trim();
            const parsed = Number(raw);
            if (Number.isInteger(parsed) && parsed > 0) return parsed;
          }
          await new Promise((r) => setTimeout(r, 20));
        }
        throw new Error(`Timed out waiting for pid file ${pidFile}`);
      };

      const waitForProcessExit = async (pid: number): Promise<boolean> => {
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          try {
            process.kill(pid, 0);
          } catch {
            return true;
          }
          await new Promise((r) => setTimeout(r, 50));
        }
        return false;
      };

      // 1) runCli SIGKILL escalation
      const cliPidFile = join(dir, "cli.pid");
      const cliScript = [
        `const fs = require("node:fs");`,
        `process.on("SIGTERM", () => {});`,
        `fs.writeFileSync(${JSON.stringify(cliPidFile)}, String(process.pid));`,
        `setTimeout(() => {}, 30000);`,
      ].join("\n");
      const cliAc = new AbortController();
      const cliPromise = runCli(process.execPath, ["-e", cliScript], "", {
        systemPrompt: "",
        userPrompt: "",
        workdir: process.cwd(),
        env: {},
        signal: cliAc.signal,
        logger: noopLogger,
      });
      const cliPid = await waitForPidFile(cliPidFile);
      cliAc.abort();
      await expect(cliPromise).rejects.toMatchObject({
        name: "HarnessError",
        message: expect.stringContaining("aborted"),
      });
      expect(await waitForProcessExit(cliPid)).toBe(true);

      // 2) runWhipStreaming SIGKILL escalation
      const whipPidFile = join(dir, "whip.pid");
      const whipScript = [
        `const fs = require("node:fs");`,
        `process.on("SIGTERM", () => {});`,
        `fs.writeFileSync(${JSON.stringify(whipPidFile)}, String(process.pid));`,
        `setTimeout(() => {}, 30000);`,
      ].join("\n");
      const whipAc = new AbortController();
      const whipPromise = runWhipStreaming(
        ["-e", whipScript],
        {
          systemPrompt: "",
          userPrompt: "",
          workdir: process.cwd(),
          env: {},
          signal: whipAc.signal,
          logger: noopLogger,
        },
        process.execPath,
        10_000,
      );
      const whipPid = await waitForPidFile(whipPidFile);
      whipAc.abort();
      await expect(whipPromise).rejects.toMatchObject({
        name: "HarnessError",
        message: "whip aborted",
      });
      expect(await waitForProcessExit(whipPid)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});

import { spawn } from "node:child_process";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  armIdleTimeout,
  armTimeout,
  HarnessError,
  killProcessTree,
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

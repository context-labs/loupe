import { afterEach, describe, expect, it, vi } from "vitest";

import { armIdleTimeout, armTimeout, HarnessError } from "../src/index";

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
});

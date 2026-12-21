import { afterEach, describe, expect, it, vi } from "vitest";
import { startOperationsRequestTimer } from "./operations-request-timer";

/**
 * D3-3c: the one request timer of the operations listeners. The monotonic
 * clock is either injected (`now`), so a callback can run later or earlier
 * than the time it was armed for, or the global `performance` that the
 * vitest clock replaces together with `setTimeout`.
 */
afterEach(() => { vi.useRealTimers(); });

/** Fake `setTimeout` with an injected clock the test moves on its own. */
function manual(deadlineMs = 10_000) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let at = 0;
  const expire = vi.fn();
  const timer = startOperationsRequestTimer({ deadlineMs, expire, now: () => at });
  return { timer, expire, set(ms: number) { at = ms; } };
}

describe("startOperationsRequestTimer (D3-3c)", () => {
  it("expires once at the ordinary deadline and arms one unref'd timer", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const scheduled = vi.spyOn(globalThis, "setTimeout");
    const expire = vi.fn();
    startOperationsRequestTimer({ deadlineMs: 10_000, expire });
    expect(vi.getTimerCount()).toBe(1);
    expect(scheduled).toHaveBeenCalledTimes(1);
    expect((scheduled.mock.results[0].value as unknown as { hasRef(): boolean }).hasRef()).toBe(false);
    vi.advanceTimersByTime(9_999);
    expect(expire).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(expire).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60_000);
    expect(expire).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("measures an extension from the start on the sampled clock, never resetting the elapsed time", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const expire = vi.fn();
    const timer = startOperationsRequestTimer({ deadlineMs: 10_000, expire });
    vi.advanceTimersByTime(4_000);
    expect(timer.extend(20_000)).toBe(20_000);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(26_000 - 1);
    expect(expire).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(expire).toHaveBeenCalledTimes(1);
  });

  it("extends at most once and only by a positive safe integer", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const expire = vi.fn();
    const timer = startOperationsRequestTimer({ deadlineMs: 10_000, expire });
    for (const ms of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) expect(timer.extend(ms), String(ms)).toBe(0);
    expect(timer.extend(5_000)).toBe(5_000);
    expect(timer.extend(5_000)).toBe(0);
    vi.advanceTimersByTime(15_000 - 1);
    expect(expire).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(expire).toHaveBeenCalledTimes(1);
  });

  it("refuses an extension once the original deadline elapsed, before its callback ran, and expires now", () => {
    const { timer, expire, set } = manual();
    // The event loop was busy: the clock passed 10 s, the 10 s callback has not run.
    set(10_000);
    expect(timer.extend(20_000)).toBe(0);
    expect(expire).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(60_000);
    expect(expire).toHaveBeenCalledTimes(1);
    expect(timer.extend(1)).toBe(0);
  });

  it("still extends just before the original deadline, for exactly the time that remains of the total", () => {
    const { timer, expire, set } = manual();
    set(9_999);
    expect(timer.extend(1)).toBe(1);
    expect(expire).not.toHaveBeenCalled();
    // Armed for the 2 ms that remain of 10 001; its callback finds 1 ms left and re-arms for it.
    set(10_000);
    vi.advanceTimersByTime(2);
    expect(expire).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    set(10_001);
    vi.advanceTimersByTime(1);
    expect(expire).toHaveBeenCalledTimes(1);
  });

  it("expires at once when a delayed callback runs past the total, and never adds time", () => {
    const { timer, expire, set } = manual();
    set(1_000);
    expect(timer.extend(20_000)).toBe(20_000);
    // The callback armed for 30 s runs when the clock already reads 30.5 s.
    set(30_500);
    vi.advanceTimersByTime(29_000);
    expect(expire).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("expires a delayed first callback without an extension at once", () => {
    const { expire, set } = manual();
    set(10_400);
    vi.advanceTimersByTime(10_000);
    expect(expire).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("re-arms only for the remainder when a callback runs before the sampled clock reached the total", () => {
    const { expire, set } = manual();
    set(9_000);
    vi.advanceTimersByTime(10_000);
    expect(expire).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(999);
    expect(expire).not.toHaveBeenCalled();
    set(10_000);
    vi.advanceTimersByTime(1);
    expect(expire).toHaveBeenCalledTimes(1);
  });

  it("stops idempotently: nothing expires or extends afterwards", () => {
    const { timer, expire } = manual();
    timer.stop(); timer.stop();
    expect(vi.getTimerCount()).toBe(0);
    expect(timer.extend(5_000)).toBe(0);
    vi.advanceTimersByTime(60_000);
    expect(expire).not.toHaveBeenCalled();
  });
});

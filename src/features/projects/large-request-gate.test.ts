import { describe, expect, it } from "vitest";

import { LargeRequestGate, PAGE_LARGE_REQUESTS } from "./large-request-gate";

/** A request that settles only when the test says so. */
function deferred() {
  let settle!: () => void;
  let fail!: (cause: unknown) => void;
  const promise = new Promise<string>((resolve, reject) => { settle = () => resolve("done"); fail = reject; });
  return { promise, settle, fail };
}
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

describe("LargeRequestGate", () => {
  it("matches the controller's two large slots", () => {
    expect(PAGE_LARGE_REQUESTS).toBe(2);
    expect(() => new LargeRequestGate(0)).toThrow(RangeError);
  });

  it("runs at most `capacity` requests at once and starts the next when one settles", async () => {
    const gate = new LargeRequestGate(2);
    const started: number[] = [];
    const work = [deferred(), deferred(), deferred()];
    const runs = work.map((entry, index) => gate.run("low", undefined, () => { started.push(index); return entry.promise; }));
    await tick();
    expect(started).toEqual([0, 1]);
    expect(gate.state).toEqual({ held: 2, waiting: 1 });
    work[0]!.settle();
    await tick();
    expect(started).toEqual([0, 1, 2]);
    work[1]!.settle();
    work[2]!.settle();
    await expect(Promise.all(runs)).resolves.toEqual(["done", "done", "done"]);
    expect(gate.state).toEqual({ held: 0, waiting: 0 });
  });

  it("serves a waiting high request before earlier low ones", async () => {
    const gate = new LargeRequestGate(1);
    const order: string[] = [];
    const first = deferred();
    const running = gate.run("low", undefined, () => { order.push("first"); return first.promise; });
    const low = gate.run("low", undefined, async () => { order.push("low"); return "low"; });
    const high = gate.run("high", undefined, async () => { order.push("high"); return "high"; });
    await tick();
    first.settle();
    await Promise.all([running, low, high]);
    expect(order).toEqual(["first", "high", "low"]);
  });

  it("gives the slot back when the request fails", async () => {
    const gate = new LargeRequestGate(1);
    await expect(gate.run("high", undefined, async () => { throw new Error("refused"); })).rejects.toThrow("refused");
    expect(gate.state).toEqual({ held: 0, waiting: 0 });
    await expect(gate.run("high", undefined, async () => "next")).resolves.toBe("next");
  });

  it("drops a waiting request whose signal aborts, without running it", async () => {
    const gate = new LargeRequestGate(1);
    const first = deferred();
    const running = gate.run("high", undefined, () => first.promise);
    const controller = new AbortController();
    let ran = false;
    const waiting = gate.run("high", controller.signal, async () => { ran = true; return "late"; });
    await tick();
    controller.abort();
    await expect(waiting).rejects.toBeDefined();
    expect(gate.state).toEqual({ held: 1, waiting: 0 });
    first.settle();
    await running;
    expect(ran).toBe(false);
    expect(gate.state).toEqual({ held: 0, waiting: 0 });
  });

  it("refuses at once a request whose signal already aborted", async () => {
    const gate = new LargeRequestGate(1);
    const controller = new AbortController();
    controller.abort();
    let ran = false;
    await expect(gate.run("high", controller.signal, async () => { ran = true; return "never"; })).rejects.toBeDefined();
    expect(ran).toBe(false);
    expect(gate.state).toEqual({ held: 0, waiting: 0 });
  });
});

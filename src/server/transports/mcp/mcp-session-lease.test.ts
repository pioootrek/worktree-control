import { afterEach, describe, expect, it, vi } from "vitest";
import { McpClaimRenewals } from "../mcp-claim-renewals";
import type { OperationsHttpRuntime } from "../operations-http";

const MINUTE = 60_000;
const lease = { sessionId: "session-a", generation: 1 };
const claimId = "11111111-2222-4333-8444-555555555555";
const input = { registrationId: "reg", worktreePath: "/checkout" };
const context = Object.freeze({}) as Parameters<McpClaimRenewals["receipt"]>[1];
type Release = { deadline: number; signal: AbortSignal; eligible(): boolean; connected(): boolean; commit(value: object): void; refuse(): void };

function fixture() {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-22T12:00:00Z"));
  const at = Date.now();
  const held = (expiry: number) => ({ ...input, claimId, expiresAt: new Date(expiry).toISOString() });
  const operation = { id: "claim.renew", kind: "mutation" };
  let authorized = true;
  const mutationRelease = vi.fn(async (_operation: object, _context: unknown, _input: unknown, release: Release) => {
    if (authorized) release.commit(held(Date.now() + 30 * MINUTE));
    else release.refuse();
    return { status: "committed" };
  });
  const scheduler = new McpClaimRenewals({
    runtime: { now: () => Date.now() }, eligible: () => true,
    registry: { get: (name: string) => name === "claim.renew" ? operation : undefined },
    runner: { mutationRelease },
  } as unknown as Extract<OperationsHttpRuntime, { supported: true }>);
  scheduler.receipt(lease, context, "claim.acquire", input, held(at + 30 * MINUTE), at);
  return { scheduler, at, operation, mutationRelease, revoke: () => { authorized = false; } };
}

afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

describe("MCP session claims on the operations listener", () => {
  it("uses the original bound context and a deadline checked inside admission, without renewing its own activity", async () => {
    const { scheduler, at, operation, mutationRelease } = fixture();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(mutationRelease).toHaveBeenCalledOnce();
    const [target, origin, request, release] = mutationRelease.mock.calls[0]!;
    expect(target).toBe(operation);
    expect(origin).toBe(context);
    expect(request).toEqual({ registrationId: "reg", claimId, ttlSeconds: 1800 });
    expect(release.deadline).toBe(at + 15 * MINUTE + 1);
    expect(release.eligible() && release.connected()).toBe(true);
    scheduler.activity({ ...lease, generation: 2 }, Date.now());
    await vi.advanceTimersByTimeAsync(45 * MINUTE);
    expect(mutationRelease).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("renews after new activity only in this generation and stops on a fresh authority refusal", async () => {
    const { scheduler, at, mutationRelease, revoke } = fixture();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    scheduler.activity(lease, Date.now());
    revoke();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(mutationRelease.mock.calls[1]?.[3].deadline).toBe(at + 25 * MINUTE + 1);
    scheduler.activity(lease, Date.now());
    await vi.advanceTimersByTimeAsync(45 * MINUTE);
    expect(mutationRelease).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["close", "release", "shutdown"])("cancels the timer on %s and performs no implicit release or stop", async action => {
    const { scheduler, mutationRelease } = fixture();
    scheduler.close({ ...lease, generation: 2 });
    expect(vi.getTimerCount()).toBe(1);
    if (action === "close") scheduler.close(lease);
    if (action === "release") {
      const request = { registrationId: "reg", claimId };
      scheduler.receipt(lease, context, "claim.release", request, { ...request, released: true }, Date.now());
    }
    if (action === "shutdown") { scheduler.stop(); await scheduler.drain(); }
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(45 * MINUTE);
    expect(mutationRelease).not.toHaveBeenCalled();
  });

  it("aborts pending renewal and waits for actual settlement on shutdown", async () => {
    const { scheduler, mutationRelease } = fixture();
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    mutationRelease.mockImplementationOnce(async () => { await pending; return { status: "committed" }; });
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    scheduler.stop();
    const settled = vi.fn();
    const drained = scheduler.drain().then(settled);
    await Promise.resolve();
    expect(mutationRelease.mock.calls[0]![3].signal.aborted).toBe(true);
    expect(settled).not.toHaveBeenCalled();
    finish();
    await drained;
    expect(vi.getTimerCount()).toBe(0);
  });
});

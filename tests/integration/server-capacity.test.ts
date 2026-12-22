import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import type { ClaimHeldResult } from "../../src/shared/contracts/claims";
import type { RuntimeReceipt } from "../../src/shared/contracts/runtime-results";
import { closeFixtureChild, endpointIdentity, endpointUnavailable, startControllerFixture, waitFor, type ControllerFixture, type FixtureMcpClient, type FixtureProject } from "../support/controller-fixture";

interface Capacity { enabled: boolean; limit: number; used: number; available: number | null; holders: Array<{ projectId: string; phase: string }> }
interface Dashboard { capacity: Capacity; projects: Array<{ project: { id: string }; runtime: { phase: string } }> }
type Action = "start" | "restart" | "stop" | "switch";

/**
 * One runtime operation of the installation on `/api/operations` (D3-5; the legacy project operation route is
 * retired). Start and switch name a worktree; restart and stop act on the server's own. Unclaimed, so the
 * permission alone decides. A launch that failed is a `failed` receipt with 200, so callers check `completed`.
 */
const operation = (fixture: ControllerFixture, project: FixtureProject, action: Action, worktreePath = project.main) =>
  fixture.operation<RuntimeReceipt>(`runtime.${action}`, action === "start" || action === "switch" ? { registrationId: project.id, worktreePath } : { registrationId: project.id });
const completed = (result: { ok: boolean; body: Partial<RuntimeReceipt> }) => result.ok && result.body.outcome === "completed";
/** The refusal of a start for want of a free slot: nothing begun, retryable. */
const exhausted = { status: 503, body: { error: { category: "busy", reason: "capacity_exhausted", retry: "retry" } } };
/** The same runtime tool on `/mcp/operations`; a refusal throws with its public error as JSON. */
const mcpStart = (mcp: FixtureMcpClient, project: FixtureProject, idempotencyKey: string) =>
  mcp.call<RuntimeReceipt>("runtime_start", { registrationId: project.id, worktreePath: project.main, idempotencyKey });
const capacity = (fixture: ControllerFixture) => fixture.request<Dashboard>("/api/dashboard").then((value) => value.capacity);
const configure = (fixture: ControllerFixture, enabled: boolean, limit: number) => fixture.request<{ capacity: Capacity }>("/api/settings/capacity", { method: "POST", body: JSON.stringify({ enabled, limit }) });

describe("real server capacity", () => {
  let fixture: ControllerFixture | undefined;
  afterEach(async () => { await fixture?.close(); fixture = undefined; });

  it("C1: reports HTTP and MCP exhaustion apart from a session claim, which never starts or occupies a slot", async () => {
    fixture = await startControllerFixture(); const [a, b, c] = fixture.projects;
    await configure(fixture, true, 2);
    expect(completed(await operation(fixture, a!, "start"))).toBe(true); expect(completed(await operation(fixture, b!, "start"))).toBe(true);
    const before = await Promise.all([endpointIdentity(a!), endpointIdentity(b!)]);
    expect(await operation(fixture, c!, "start")).toMatchObject(exhausted);
    const mcp = await fixture.mcp(undefined, "/mcp/operations");
    try {
      // A claim is protection, not a start: it is granted with every slot taken and leaves the capacity as it was.
      const claim = await mcp.call<ClaimHeldResult>("claim_acquire", { registrationId: c!.id, worktreePath: c!.main, reason: "capacity C1", idempotencyKey: "c1" });
      expect(claim).toMatchObject({ registrationId: c!.id, worktreePath: c!.main, claimId: expect.any(String) });
      expect(await capacity(fixture)).toMatchObject({ used: 2, available: 0 });
      await expect(mcpStart(mcp, c!, "c1-start")).rejects.toThrow(/capacity_exhausted/);
      // The holder's session decides on the claimed registration: the installation's HTTP call without it is refused before capacity.
      expect((await operation(fixture, c!, "start")).ok).toBe(false);
      expect(await Promise.all([endpointIdentity(a!), endpointIdentity(b!)])).toEqual(before);
      await endpointUnavailable(c!);
      expect(await mcp.call("claim_release", { registrationId: c!.id, claimId: claim.claimId, idempotencyKey: "c1-release" })).toMatchObject({ registrationId: c!.id, claimId: claim.claimId });
    } finally { await mcp.close(); }
  });

  it.each(["http", "mcp"] as const)("C2: grants the last slot once when %s arrives first", async (first) => {
    fixture = await startControllerFixture(); const [a, b, c] = fixture.projects; await configure(fixture, true, 2);
    expect(completed(await operation(fixture, a!, "start"))).toBe(true);
    const mcp = await fixture.mcp(undefined, "/mcp/operations"); const admitted = first === "http" ? b! : c!, rejected = first === "http" ? c! : b!;
    await fixture.setMode(admitted, "gate");
    try {
      const pending = first === "http" ? operation(fixture, admitted, "start").then(result => result.body) : mcpStart(mcp, admitted, `c2-${first}`);
      await waitFor(async () => (await capacity(fixture!)).holders.some((holder) => holder.projectId === admitted.id && holder.phase === "starting") || null, 10_000, () => "admitted start never occupied capacity");
      if (first === "http") await expect(mcpStart(mcp, rejected, "c2-rejected")).rejects.toThrow(/capacity_exhausted/);
      else expect(await operation(fixture, rejected, "start")).toMatchObject(exhausted);
      expect((await capacity(fixture)).used).toBe(2); await fixture.releaseGate(admitted);
      expect(await pending).toMatchObject({ registrationId: admitted.id, outcome: "completed", occupiesCapacity: true });
      await endpointIdentity(admitted); await endpointUnavailable(rejected);
    } finally { await mcp.close(); }
  });

  it("C3: retains a slot across switch and restart", async () => {
    fixture = await startControllerFixture(); const [a, b, c] = fixture.projects; await configure(fixture, true, 2);
    expect(completed(await operation(fixture, a!, "start"))).toBe(true); expect(completed(await operation(fixture, b!, "start"))).toBe(true);
    const bIdentity = await endpointIdentity(b!); await fixture.setMode(a!, "gate", a!.alternate); const switching = operation(fixture, a!, "switch", a!.alternate);
    await waitFor(async () => (await capacity(fixture!)).holders.some((holder) => holder.projectId === a!.id && holder.phase === "starting") || null, 10_000, () => "switch did not reach gated start");
    expect(await operation(fixture, c!, "start")).toMatchObject(exhausted); await fixture.releaseGate(a!, a!.alternate); expect(completed(await switching)).toBe(true);
    const switched = await endpointIdentity(a!, `${a!.name}:alternate`); expect(switched.identity).toContain("alternate"); expect(await endpointIdentity(b!)).toEqual(bIdentity);
    await fixture.setMode(a!, "gate", a!.alternate); const restarting = operation(fixture, a!, "restart");
    await waitFor(async () => (await capacity(fixture!)).holders.some((holder) => holder.projectId === a!.id && holder.phase === "starting") || null, 10_000, () => "restart did not reach gated start");
    expect(await operation(fixture, c!, "start")).toMatchObject(exhausted); await fixture.releaseGate(a!, a!.alternate); expect(completed(await restarting)).toBe(true);
    const restarted = await endpointIdentity(a!, `${a!.name}:alternate`); expect(restarted.boot).not.toBe(switched.boot); expect((await capacity(fixture)).used).toBe(2);
  });

  it("C4: releases capacity after early exit and readiness timeout cleanup", async () => {
    fixture = await startControllerFixture(); const [a, b] = fixture.projects; await configure(fixture, true, 1);
    await fixture.setMode(a!, "early-exit"); expect(completed(await operation(fixture, a!, "start"))).toBe(false); await endpointUnavailable(a!); expect((await capacity(fixture)).used).toBe(0);
    await fixture.setMode(a!, "timeout"); expect(completed(await operation(fixture, a!, "start"))).toBe(false); await endpointUnavailable(a!); expect((await capacity(fixture)).used).toBe(0);
    expect(completed(await operation(fixture, b!, "start"))).toBe(true); await endpointIdentity(b!);
  }, 110_000);

  it("C5: preserves survivors when lowering and persists settings across restart", async () => {
    fixture = await startControllerFixture(); const [a, b] = fixture.projects; await configure(fixture, true, 2);
    expect(completed(await operation(fixture, a!, "start"))).toBe(true); expect(completed(await operation(fixture, b!, "start"))).toBe(true);
    const identities = await Promise.all([endpointIdentity(a!), endpointIdentity(b!)]); await configure(fixture, true, 1); expect(await Promise.all([endpointIdentity(a!), endpointIdentity(b!)])).toEqual(identities); expect(await capacity(fixture)).toMatchObject({ limit: 1, used: 2, available: 0 });
    await fixture.restart(); expect(await capacity(fixture)).toMatchObject({ enabled: true, limit: 1, used: 0, available: 1 }); await configure(fixture, false, 1); expect((await capacity(fixture)).available).toBeNull(); await configure(fixture, true, 2);
  });

  it("C6: refuses an unrelated port owner without consuming capacity", async () => {
    fixture = await startControllerFixture(); const c = fixture.projects[2]!; const unrelated = createServer((_, response) => response.end("unrelated"));
    await new Promise<void>((resolve, reject) => unrelated.listen(c.port, "127.0.0.1", resolve).once("error", reject));
    try { expect(await operation(fixture, c, "start")).toMatchObject({ status: 409, body: { error: { category: "conflict", reason: "port_in_use" } } }); expect(await (await fetch(`http://127.0.0.1:${c.port}`)).text()).toBe("unrelated"); expect((await capacity(fixture)).used).toBe(0); }
    finally { await new Promise<void>((resolve, reject) => unrelated.close((error) => error ? reject(error) : resolve())); }
  });

  it("C7: graceful controller shutdown closes every owned listener", async () => {
    fixture = await startControllerFixture(); const [a, b] = fixture.projects; await fixture.setMode(a!, "stubborn-descendant");
    expect(completed(await operation(fixture, a!, "start"))).toBe(true); expect(completed(await operation(fixture, b!, "start"))).toBe(true); await Promise.all([endpointIdentity(a!), endpointIdentity(b!)]);
    const ownedPids = [...await fixture.ownedPids(a!), ...await fixture.ownedPids(b!)]; expect(ownedPids.length).toBeGreaterThanOrEqual(3);
    await fixture.stop(); await Promise.all([endpointUnavailable(a!), endpointUnavailable(b!)]);
    await waitFor(() => ownedPids.every((pid) => { try { process.kill(pid, 0); return false; } catch { return true; } }) || null, 5_000, () => `Owned fixture processes survived shutdown: ${ownedPids.join(", ")}`);
  });

  it("rejects teardown when the controller already crashed", async () => {
    const crashed = spawn(process.execPath, ["-e", "process.exit(7)"], { stdio: "ignore" });
    await new Promise<void>((resolveExit) => crashed.once("exit", () => resolveExit()));
    await expect(closeFixtureChild(crashed)).rejects.toThrow("exited uncleanly (7)");
  });

  it("does not mistake an unresponsive live listener for a closed endpoint", async () => {
    const hanging = createServer(() => undefined);
    await new Promise<void>((resolve, reject) => hanging.listen(0, "127.0.0.1", resolve).once("error", reject));
    const address = hanging.address();
    if (!address || typeof address === "string") throw new Error("Hanging fixture has no TCP address");
    const project = { name: "probe", port: address.port };
    try { await expect(endpointUnavailable(project, 700)).rejects.toThrow("closure remained unconfirmed"); }
    finally { await new Promise<void>((resolve, reject) => hanging.close((error) => error ? reject(error) : resolve())); }
  });
});

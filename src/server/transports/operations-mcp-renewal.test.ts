// test-tier: heavy (durable SQLite stores and MCP SDK)
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthenticationRequestBudget } from "../bootstrap/authentication-request-budget";
import { activateCoordinationSessions } from "../bootstrap/coordination-activation";
import { initializeOperationRetention } from "../bootstrap/operation-retention";
import { buildOperationsRuntime } from "../bootstrap/operations-runtime";
import { ControlService } from "../control-service";
import { SystemGitWorktreeReader } from "../git-worktrees";
import { AuthenticationService } from "../modules/authentication";
import { resolveAppPaths } from "../paths";
import { ProcessManager } from "../process-manager";
import { SqliteStateStore } from "../sqlite-store";
import { createOperationsMcp } from "./operations-mcp";

const MINUTE = 60_000;
const start = Date.parse("2026-12-22T12:00:00Z");
const registrationId = "registration-a";
const worktreePath = "/code/main";
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  try { for (const close of cleanup.splice(0).reverse()) await close(); }
  finally { vi.restoreAllMocks(); vi.useRealTimers(); }
});

/** The actual adapter and SDK, fed in memory. Resolves only after the adapter has given back its request lease. */
async function exchange(adapter: ReturnType<typeof createOperationsMcp>, token: string, handle?: string, message?: object) {
  const headers: Record<string, string> = { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream", "content-type": "application/json" };
  if (handle) headers["mcp-session-id"] = handle;
  const request = Object.assign(Readable.from(message ? [Buffer.from(JSON.stringify(message))] : []), {
    method: message ? "POST" : "DELETE", url: "/mcp/operations", headers, rawHeaders: Object.entries(headers).flat(),
  });
  const reply = new Headers();
  let status = 0, text = "";
  const response = Object.assign(new Writable({ write(chunk, _encoding, done) { text += chunk.toString(); done(); } }), {
    setHeader(name: string, value: string) { reply.set(name, value); },
    writeHead(code: number) { status = code; },
  });
  await adapter.handle(request as unknown as IncomingMessage, response as unknown as ServerResponse);
  const body = text ? JSON.parse(text) : null;
  expect(status, text).toBe(200);
  expect(text.includes(token) || (!!handle && text.includes(handle))).toBe(false);
  return { body, handle: reply.get("Mcp-Session-Id") };
}

/** A sole synthetic store owner and controller. Only Git discovery and the passage of time are simulated. */
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "mcp-claim-renewal-"));
  const paths = resolveAppPaths(join(root, "data"), join(root, "state"));
  const store = new SqliteStateStore(paths.databasePath, undefined, { admission: "strict" });
  const git = new SystemGitWorktreeReader();
  const processes = new ProcessManager();
  const service = new ControlService(store, git, processes);
  cleanup.push(async () => { await service.shutdown(); rmSync(root, { force: true, recursive: true }); });
  const list = vi.spyOn(git, "listTrees").mockResolvedValue([{ path: worktreePath, head: "0".repeat(40),
    shortHead: "0000000", branch: null, detached: true, locked: false, prunable: false }]);
  let time = start;
  const now = () => time;
  const iso = () => new Date(now()).toISOString();
  const token = await store.admission.run(() => {
    const auth = new AuthenticationService(store, iso);
    const issued = auth.generateToken("fixture");
    auth.setMode("token", "fixture");
    store.saveKnowledgeProject({ id: "project-a", name: "A", status: "active", revision: 1, createdAt: iso(), updatedAt: iso() }, "fixture");
    store.projectCreationWriter().attach("project-a", {
      id: registrationId, name: "A", repositoryPath: worktreePath, selectedWorktreePath: worktreePath, port: 4100,
      launchPreset: "node", godotWeb: null, executable: "node", args: ["server.js"],
    }, "fixture", iso());
    return issued.token;
  });
  await activateCoordinationSessions(store, "token", now);
  const logs = { controller: vi.fn() };
  const retention = await initializeOperationRetention({ store, now, logs });
  expect(retention).not.toBeNull();
  const changed = vi.fn();
  const built = buildOperationsRuntime({
    store, activeMode: "token", now, logs, retention, provider: null,
    listeners: { api: () => true, mcp: () => true, worker: () => true, unix: () => true },
    eligibility: { controllerEligible: () => true, providerSessionEligible: () => false },
    requestBudget: new AuthenticationRequestBudget(16, 4), projectReads: { placement: processes, git },
    runtimeLifecycle: { service, git, processes, changed, portInUse: async () => false },
  });
  if (!built.supported) throw new Error("expected token mode");
  const mutations = vi.spyOn(built.runner, "mutationRelease");
  const renewals = () => mutations.mock.calls.filter(([operation]) => operation.id === "claim.renew");
  let mints = 0, releases = 0;
  const adapter = createOperationsMcp({ runtime: {
    ...built,
    async mint(...args: Parameters<typeof built.mint>) {
      mints++;
      const minted = await built.mint(...args);
      if (!minted.ok || !minted.coordination) return minted;
      const lease = minted.coordination;
      return { ...minted, coordination: { ...lease, release() { lease.release(); releases++; } } };
    },
  } });
  cleanup.push(async () => { adapter.stop(); await adapter.drain(); vi.useRealTimers(); });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  // A step moves the controller clock before the callback runs, so a delayed timer sees the actual admission time.
  const advance = async (ms: number) => {
    time += ms;
    await vi.advanceTimersByTimeAsync(ms);
  };
  let id = 0;
  const send = async (handle: string | undefined, method: string, params: object = {}) =>
    exchange(adapter, token, handle, { jsonrpc: "2.0", id: ++id, method, params });
  const open = async () => {
    const { handle } = await send(undefined, "initialize", {
      protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "synthetic", version: "1" },
    });
    if (!handle) throw new Error("no session");
    return handle;
  };
  const call = async (handle: string, name: string, args: object) =>
    (await send(handle, "tools/call", { name, arguments: args })).body;
  const acquire = async (handle: string, idempotencyKey: string) => {
    const body = await call(handle, "claim_acquire", { registrationId, worktreePath, idempotencyKey });
    expect(body).toMatchObject({ result: { structuredContent: { registrationId, worktreePath, claimId: expect.any(String), expiresAt: expect.any(String) } } });
    return body.result.structuredContent as { claimId: string; expiresAt: string };
  };
  const current = () => store.admission.run(() => store.claimSlots().readSlot(registrationId, now())!.claim);
  const rotate = () => store.admission.run(() => { new AuthenticationService(store, iso).rotateToken("fixture"); });
  // Same credential ID, policy generation and durable session. A change to
  // one other credential fact must invalidate the original full binding.
  const replaceCredentialFacts = (sessionId: string) => store.admission.run(() => {
    const policy = store.getAuthenticationPolicy();
    const row = store.coordinationSessions().read(sessionId);
    expect(row).toBeTruthy();
    store.saveAuthenticationPolicy({ ...policy, token: { ...policy.token!, createdAt: iso() } }, "fixture", "fixture");
    expect(store.coordinationSessions().read(sessionId)).toEqual(row);
  });
  const authority = (context: Parameters<typeof built.runner.mutationRelease>[1]) => store.admission.run(() => {
    const value = context.revalidate();
    expect(JSON.stringify(value).includes(token)).toBe(false);
    return value;
  });
  const close = async (handle: string) => { expect((await exchange(adapter, token, handle)).body).toBeNull(); };
  return { adapter, current, open, close, call, acquire, send, changed, list, service, advance, rotate, renewals, mutations,
    authority, replaceCredentialFacts, requests: () => ({ mints, releases }), credentialId: token.slice(4, 40) };
}

describe("MCP automatic claim renewal through the mounted operations", () => {
  it("uses the settled request's full binding, preserves the first timer across exact replay and follows accepted activity", async () => {
    const f = await fixture();
    const handle = await f.open();
    const receipt = await f.acquire(handle, "first");
    const initial = await f.current();
    expect(initial).toMatchObject({ claimId: receipt.claimId, expiresAt: start + 30 * MINUTE,
      holder: { id: handle.slice(4, 40), generation: expect.any(Number), binding: {
        kind: "credential", path: "installation_token", credentialId: f.credentialId, generation: expect.any(Number),
      } } });
    const first = f.mutations.mock.calls.find(([operation]) => operation.id === "claim.acquire")![1];
    expect(Object.keys(first).sort()).toEqual(["listener", "mode"]);
    expect(() => JSON.stringify(first)).toThrow();
    await f.advance(9 * MINUTE);
    expect(await f.acquire(handle, "first")).toEqual(receipt);
    expect(f.changed).toHaveBeenCalledOnce();
    expect(f.list).toHaveBeenCalledOnce();
    expect(f.requests()).toEqual({ mints: 3, releases: 3 });
    await f.advance(MINUTE);
    expect(f.requests()).toEqual({ mints: 3, releases: 3 });
    expect(f.renewals()).toHaveLength(1);
    const [, context, input] = f.renewals()[0]!;
    expect(context).toBe(first);
    const authority = await f.authority(context);
    expect(authority.coordinationSession).toEqual(initial!.holder);
    expect(JSON.stringify(authority).includes(handle)).toBe(false);
    expect(input).toEqual({ registrationId, claimId: receipt.claimId, ttlSeconds: 1800 });
    expect(await f.current()).toEqual({ ...initial, expiresAt: start + 40 * MINUTE });
    await f.advance(9 * MINUTE);
    // Retention returns the original expiry. The newer watch must remain in force.
    expect(await f.acquire(handle, "first")).toEqual(receipt);
    expect((await f.current())?.expiresAt).toBe(start + 40 * MINUTE);
    await f.advance(MINUTE);
    expect((await f.current())?.expiresAt).toBe(start + 50 * MINUTE);
    await f.advance(8 * MINUTE);
    expect(await f.call(handle, "session_describe", {})).toMatchObject({ result: { structuredContent: { fullAuthority: true } } });
    await f.advance(2 * MINUTE);
    expect((await f.current())?.expiresAt).toBe(start + 60 * MINUTE);
    await f.advance(9 * MINUTE);
    expect((await f.send(handle, "resources/read", { uri: "worktree-switcher://projects/project-a/status" })).body)
      .toMatchObject({ result: { contents: expect.any(Array) } });
    await f.advance(MINUTE);
    expect((await f.current())?.expiresAt).toBe(start + 70 * MINUTE);
    await f.advance(10 * MINUTE);
    expect((await f.current())?.expiresAt).toBe(start + 80 * MINUTE);
  });

  it("excludes force tools even for an installation, ignores discovery and ping, and frees the slot by 45 minutes", async () => {
    const f = await fixture();
    const handle = await f.open();
    const listing = await f.send(handle, "tools/list");
    const names = listing.body.result.tools.map((tool: { name: string }) => tool.name);
    for (const name of ["claim_force_release", "runtime_force_stop"]) {
      expect(names).not.toContain(name);
      expect(await f.call(handle, name, { registrationId })).toMatchObject({ result: {
        isError: true, structuredContent: { error: { reason: "operation_not_found" } },
      } });
    }
    const receipt = await f.acquire(handle, "first");
    // Run the first timer late, exactly at the inclusive admission boundary.
    await f.advance(15 * MINUTE);
    expect((await f.current())?.expiresAt).toBe(start + 45 * MINUTE);
    await f.advance(4 * MINUTE);
    for (const method of ["ping", "tools/list", "resources/list"]) {
      expect((await f.send(handle, method)).body).toHaveProperty("result");
    }
    const sibling = await f.open();
    expect(await f.call(sibling, "session_describe", {})).toHaveProperty("result");
    await f.advance(MINUTE);
    expect(f.renewals()).toHaveLength(1);
    await f.advance(25 * MINUTE);
    expect(f.renewals()).toHaveLength(1);
    expect(await f.current()).toBeNull();
    const successor = await f.acquire(sibling, "second");
    expect(successor.claimId).not.toBe(receipt.claimId);
    expect((await f.current())?.claimId).toBe(successor.claimId);
  });

  it.each(["close", "rotate", "credential change"] as const)("stops renewing after %s, leaving the recorded expiry intact", async action => {
    const f = await fixture();
    const handle = await f.open();
    await f.acquire(handle, "first");
    await f.advance(10 * MINUTE);
    const renewed = await f.current();
    expect(renewed?.expiresAt).toBe(start + 40 * MINUTE);
    // Keep this watch eligible through the next tick. The fresh
    // authority check or close must stop it before inactivity could.
    expect(await f.call(handle, "session_describe", {})).toHaveProperty("result");
    if (action === "close") await f.close(handle);
    else if (action === "rotate") await f.rotate();
    else await f.replaceCredentialFacts(renewed!.holder.id);
    await f.advance(10 * MINUTE);
    expect(f.renewals()).toHaveLength(action === "close" ? 1 : 2);
    expect(await f.current()).toEqual(renewed);
    await f.advance(10 * MINUTE);
    expect(f.renewals()).toHaveLength(action === "close" ? 1 : 2);
    expect(f.changed).toHaveBeenCalledTimes(2);
  });

  it.each(["activity deadline", "session close", "credential rotation", "adapter shutdown"] as const)(
    "revalidates a queued timer after %s before the SQLite write", async cause => {
      const f = await fixture();
      const handle = await f.open();
      await f.acquire(handle, "first");
      const held = await f.service.holdRegistration(registrationId);
      const queued = vi.spyOn(f.service, "holdRegistration");
      let renewal: unknown;
      try {
        await f.advance(10 * MINUTE);
        expect(f.renewals()).toHaveLength(1);
        expect(queued).toHaveBeenCalledOnce();
        renewal = f.mutations.mock.results.at(-1)!.value;
        if (cause === "activity deadline") await f.advance(5 * MINUTE + 1);
        if (cause === "session close") await f.close(handle);
        if (cause === "credential rotation") await f.rotate();
        if (cause === "adapter shutdown") {
          const aborts = vi.spyOn(AbortController.prototype, "abort");
          f.adapter.stop();
          const count = aborts.mock.calls.length;
          f.adapter.stop();
          expect(aborts).toHaveBeenCalledTimes(count);
          expect(queued.mock.calls[0]![1]?.aborted).toBe(true);
          await f.adapter.drain();
        }
      } finally { held.release(); }
      await renewal;
      expect((await f.current())?.expiresAt).toBe(start + 30 * MINUTE);
      expect(f.changed).toHaveBeenCalledOnce();
    },
  );

  it("never renews the successor from an old timer or an old acquisition key", async () => {
    const f = await fixture();
    const original = await f.open();
    const first = await f.acquire(original, "first");
    await f.advance(5 * MINUTE);
    expect(await f.call(original, "claim_release", { registrationId, claimId: first.claimId }))
      .toMatchObject({ result: { structuredContent: { released: true } } });
    const second = await f.acquire(await f.open(), "second");
    await f.advance(5 * MINUTE);
    expect(f.renewals()).toHaveLength(0);
    expect(await f.call(original, "claim_acquire", { registrationId, worktreePath, idempotencyKey: "first" }))
      .toMatchObject({ error: { data: { reason: "resource_changed" } } });
    await f.advance(5 * MINUTE);
    expect(f.renewals().map(([, , input]) => input)).toEqual([{ registrationId, claimId: second.claimId, ttlSeconds: 1800 }]);
    expect(await f.current()).toMatchObject({ claimId: second.claimId, expiresAt: start + 45 * MINUTE });
  });
});

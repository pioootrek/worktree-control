import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { COORDINATION_OPERATION_IDS, type AuthenticationMode, type ListenerKind } from "@/shared/contracts/operations";
import { createListenerBoundary, mintOfflineContext, type AuthenticationContext } from "./authentication-context";
import type { CoordinationPresentation, CoordinationRow, CoordinationStore } from "./coordination-authority";
import { createCoordinationOperations } from "./coordination";
import * as operations from "./index";
import { claimCoordinationBranding, coordinationTrustOf, OperationRegistry, type MutationOperation } from "./operation";
import { createWorld, FIXTURE_INSTALLATION_ID, MemoryIdempotency, presented } from "./operations-fixture";
import { answer, recordingDelivery } from "./runner-fixture";
import { OperationRunner } from "./runner";
import { sessionDescribe } from "./session-describe";

/**
 * D1c-1: the three trusted coordination mutations and their runner
 * integration, over an in-memory store that mirrors the SQLite port's
 * semantics. Definitions, trust, purposes, strict input, listener controls and
 * the basic open/renew/close cycle; real SQLite with a manual clock and
 * `mutationRelease` races are covered separately.
 */

const FIRST_USE = 120_000, IDLE = 3_600_000, LIFETIME = 28_800_000, RECEIPT = 120_000;
const SECRET = /^wcs_([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})_[0-9a-f]{64}$/;
const iso = (time: number) => new Date(time).toISOString();
const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

/** The SQLite port's lifecycle semantics in memory: exact rows, policy binding, deadlines, clock reversal, receipts. */
class MemoryCoordinationStore implements CoordinationStore {
  readonly rows = new Map<string, CoordinationRow>();
  readonly calls: string[] = [];
  room = true;
  current = { installationId: FIXTURE_INSTALLATION_ID, policyGeneration: 0 };
  afterCreate: ((row: CoordinationRow) => void) | null = null;
  policy() { return { ...this.current }; }
  read(id: string): CoordinationRow | null { this.calls.push("read"); const row = this.rows.get(id); return row ? { ...row } : null; }
  capacity(): boolean { this.calls.push("capacity"); return this.room; }
  create(row: CoordinationRow, now: number): void {
    this.calls.push("create");
    if (row.createdAt !== now || this.rows.has(row.id) || !this.room) throw new Error("refused");
    this.rows.set(row.id, { ...row });
    this.afterCreate?.(this.rows.get(row.id)!);
  }
  #exact(row: CoordinationRow, now: number): CoordinationRow {
    const stored = this.rows.get(row.id);
    if (!stored || JSON.stringify(stored) !== JSON.stringify({ ...stored, ...row })) throw new Error("stale_row");
    if (now < Math.max(stored.createdAt, stored.firstUsedAt ?? 0, stored.lastActivityAt ?? 0, stored.closedAt ?? 0)) throw new Error("clock_reversal");
    return stored;
  }
  #extended = (row: CoordinationRow, now: number) => Math.max(row.expiresAt, Math.min(now + IDLE, row.createdAt + LIFETIME));
  renew(row: CoordinationRow, now: number): CoordinationRow {
    this.calls.push("renew");
    const stored = this.#exact(row, now);
    if (stored.closedAt !== null || now >= stored.expiresAt) throw new Error("not_live");
    if (stored.firstUsedAt !== null) stored.expiresAt = this.#extended(stored, now);
    return { ...stored };
  }
  use(row: CoordinationRow, now: number): CoordinationRow {
    this.calls.push("use");
    const stored = this.#exact(row, now);
    if (stored.closedAt !== null || now >= stored.expiresAt) throw new Error("not_live");
    stored.expiresAt = this.#extended(stored, now);
    stored.firstUsedAt ??= now;
    stored.lastActivityAt = now;
    return { ...stored };
  }
  close(row: CoordinationRow, now: number): CoordinationRow {
    this.calls.push("close");
    const stored = this.#exact(row, now);
    if (stored.closedAt !== null) {
      if (now >= stored.retainUntil!) throw new Error("receipt_expired");
      return { ...stored };
    }
    if (now >= stored.expiresAt) throw new Error("not_live");
    stored.closedAt = now;
    stored.retainUntil = now + RECEIPT;
    return { ...stored };
  }
  expire(row: CoordinationRow, now: number): void {
    this.calls.push("expire");
    const stored = this.#exact(row, now);
    if (now < (stored.closedAt === null ? stored.expiresAt : stored.retainUntil!)) throw new Error("not_expired");
    this.rows.delete(row.id);
  }
}

function coordinationWorld() {
  const world = createWorld();
  const store = new MemoryCoordinationStore();
  const idempotency = new MemoryIdempotency();
  const runner = new OperationRunner(world.runtime({ idempotency }));
  const ops = createCoordinationOperations();
  /** How far the boundary's clock samples behind the runner's: an expiry first observed at the runner's later sample. */
  const lag = { boundary: 0 };
  const boundary = (mode: AuthenticationMode, listener: Exclude<ListenerKind, "offline">) =>
    createListenerBoundary({ mode, listener, verifier: world.verifier, open: () => world.listenerOpen.value,
      coordination: { store, now: () => world.clock.now - lag.boundary } });
  /** One installation token in token mode, presented on MCP; `mint` adds a presentation. */
  const token = (credentialId: string) => {
    const secret = `wsi-${credentialId}`;
    world.verifier.register(secret, "installation_token", credentialId, { kind: "installation" });
    const credentials = presented({ bearers: [{ class: "installation_token", secret }] });
    return {
      credentialId,
      mint: (presentation?: CoordinationPresentation): AuthenticationContext => boundary("token", "mcp").mint(credentials, presentation),
    };
  };
  const operator = (presentation?: CoordinationPresentation) => boundary("better-auth", "unix").mint(presented(), presentation);
  const value = async (operation: MutationOperation<any, any, any>, context: AuthenticationContext, raw: unknown = {}, key?: string) => { // eslint-disable-line @typescript-eslint/no-explicit-any
    const result = await runner.run(operation, context, raw, key === undefined ? {} : { idempotencyKey: key });
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    return result;
  };
  return { world, store, idempotency, runner, ops, boundary, token, operator, value, lag };
}

/** The reason a synchronous call refuses with; `"ok"` when it returns. */
const reasonOf = (call: () => unknown): unknown => {
  try { call(); } catch (error) { return (error as { reason?: unknown }).reason; }
  return "ok";
};

const before = (category: string, status: number, reason: string, retry = "none") => ({ ok: false, error: answer(category, status, reason, retry, "not_started") });
const mismatch = before("unauthenticated", 401, "coordination_purpose_mismatch", "reauthenticate");

describe("coordination operations: definitions and trust", () => {
  it("are frozen, authenticated, resource-free admitted mutations off the worker and offline listeners; only open retains a secret receipt", () => {
    const ops = createCoordinationOperations();
    expect(COORDINATION_OPERATION_IDS).toEqual(["coordination.close", "coordination.open", "coordination.renew"]);
    expect(operations.createCoordinationOperations).toBe(createCoordinationOperations);
    const ids = { open: "coordination.open", renew: "coordination.renew", close: "coordination.close" } as const;
    for (const name of ["open", "renew", "close"] as const) {
      const operation = ops[name];
      expect(Object.isFrozen(operation) && Object.isFrozen(operation.effect) && Object.isFrozen(operation.requirement)).toBe(true);
      expect(operation).toMatchObject({ id: ids[name], kind: "mutation", excludedListeners: ["worker", "offline"], effect: { mode: "admitted" } });
      expect(operation.requirement).toEqual({ require: { kind: "authenticated" } });
      expect(operation.resources(operation.parse({}))).toEqual({});
      expect(operation.acquire ?? operation.finalize ?? operation.transitions ?? operation.requiresAccounts).toBeUndefined();
      expect(coordinationTrustOf(operation)?.purpose).toBe(name);
    }
    expect(ops.open.effect.commitPoint).toBe("declared");
    expect(ops.renew.effect.commitPoint).toBe("declared");
    expect(ops.close.effect.commitPoint).toBeUndefined();
    expect([ops.open.retain, ops.renew.retain, ops.close.retain]).toEqual([true, undefined, undefined]);
    expect([!!ops.open.secret, !!ops.renew.secret, !!ops.close.secret]).toEqual([true, false, false]);
    expect(ops.open.publicKeys).toEqual(["sessionId", "secret", "expiresAt"]);
    expect(ops.renew.publicKeys).toEqual(["sessionId", "expiresAt"]);
    expect(ops.close.publicKeys).toEqual(["sessionId", "closedAt"]);
  });

  it("keeps trust in a registry's sealed copy only; copies, derived objects, proxies and look-alikes have none", () => {
    const ops = createCoordinationOperations();
    const registry = new OperationRegistry();
    const registered = registry.register(ops.close);
    expect(registered).not.toBe(ops.close);
    expect(coordinationTrustOf(registered)).toBe(coordinationTrustOf(ops.close));
    expect(coordinationTrustOf({ ...ops.close })).toBeUndefined();
    expect(coordinationTrustOf(Object.create(ops.close))).toBeUndefined();
    expect(coordinationTrustOf(new Proxy(ops.close, {}))).toBeUndefined();
    expect(coordinationTrustOf(registry.register({ ...ops.open, id: "coordination.copy" }))).toBeUndefined();
    expect(coordinationTrustOf(undefined)).toBeUndefined();
    expect(coordinationTrustOf("coordination.close")).toBeUndefined();
    // The branding capability was claimed by the operations module; nobody claims it again.
    expect(() => claimCoordinationBranding()).toThrow(/already claimed/);
  });

  it("brands only a well-formed definition of its own purpose", async () => {
    vi.resetModules();
    const fresh = await import("./operation");
    const brand = fresh.claimCoordinationBranding();
    expect(() => fresh.claimCoordinationBranding()).toThrow(/already claimed/);
    const ops = createCoordinationOperations();
    const confirm = () => undefined;
    const admission = () => "{}";
    const plain = <O extends object>(operation: O, change: Record<string, unknown> = {}): O => ({ ...operation, ...change });
    const branded = brand(plain(ops.close), { purpose: "close", confirm });
    expect(fresh.coordinationTrustOf(branded)?.purpose).toBe("close");
    expect(fresh.coordinationTrustOf(brand(plain(ops.open), { purpose: "open", admission, confirm }))?.purpose).toBe("open");
    expect(fresh.coordinationTrustOf(brand(plain(ops.renew), { purpose: "renew", confirm }))?.purpose).toBe("renew");
    const malformed: Array<[string, () => unknown]> = [
      ["unknown purpose", () => brand(plain(ops.close), { purpose: "delete" as "close", confirm })],
      ["purpose of another operation", () => brand(plain(ops.renew), { purpose: "close", confirm })],
      ["spoofed ID", () => brand(plain(ops.close, { id: "coordination.close_all" }), { purpose: "close", confirm })],
      ["missing confirmation", () => brand(plain(ops.close), { purpose: "close" } as never)],
      ["admission binding outside open", () => brand(plain(ops.close), { purpose: "close", admission, confirm })],
      ["open without admission binding", () => brand(plain(ops.open), { purpose: "open", confirm })],
      ["declared close", () => brand(plain(ops.close, { effect: { ...ops.close.effect, commitPoint: "declared" } }), { purpose: "close", confirm })],
      ["renew at entry", () => brand(plain(ops.renew, { effect: { mode: "admitted", run: ops.renew.effect.run } }), { purpose: "renew", confirm })],
      ["idle effect", () => brand(plain(ops.renew, { effect: { mode: "idle", commitPoint: "declared", run: async () => undefined } }), { purpose: "renew", confirm })],
      ["acquire", () => brand(plain(ops.renew, { acquire: async () => ({ release() {} }) }), { purpose: "renew", confirm })],
      ["finalize", () => brand(plain(ops.close, { finalize: () => undefined }), { purpose: "close", confirm })],
      ["account gate", () => brand(plain(ops.close, { requiresAccounts: true }), { purpose: "close", confirm })],
      ["another requirement", () => brand(plain(ops.close, { requirement: { require: { kind: "installation", permission: "accounts:manage" } } }), { purpose: "close", confirm })],
      ["fresh-login flag", () => brand(plain(ops.close, { requirement: { require: { kind: "authenticated" }, freshLogin: true } }), { purpose: "close", confirm })],
      ["worker listener", () => brand(plain(ops.close, { excludedListeners: ["offline"] }), { purpose: "close", confirm })],
      ["offline listener", () => brand(plain(ops.close, { excludedListeners: ["worker"] }), { purpose: "close", confirm })],
      ["retained renew", () => brand(plain(ops.renew, { retain: true }), { purpose: "renew", confirm })],
      ["open without secret receipt", () => brand(plain(ops.open, { secret: undefined }), { purpose: "open", admission, confirm })],
    ];
    for (const [name, attempt] of malformed) expect(attempt, name).toThrow(TypeError);
    vi.resetModules();
  });
});

describe("coordination operations: purposes, input and listeners", () => {
  it("refuses a context whose presentation does not fit, before input is parsed and in every direction", async () => {
    const { ops, runner, token } = coordinationWorld();
    const credential = token("inst-1");
    const ordinary = credential.mint();
    const opening = credential.mint({ kind: "open" });
    // An ordinary context reaches no coordination operation, whatever its input.
    expect(await runner.run(ops.open, ordinary, { unexpected: true })).toEqual(mismatch);
    expect(await runner.run(ops.renew, ordinary, { unexpected: true })).toEqual(mismatch);
    expect(await runner.run(ops.close, ordinary, { unexpected: true })).toEqual(mismatch);
    // A dedicated open context reaches open alone: never an ordinary read, renewal or close.
    expect(await runner.run(sessionDescribe, opening, {})).toEqual({ ok: false, error: answer("unauthenticated", 401, "coordination_purpose_mismatch", "reauthenticate", null) });
    expect(await runner.run(ops.renew, opening, {})).toEqual(mismatch);
    expect(await runner.run(ops.close, opening, {})).toEqual(mismatch);
    const opened = (await runner.run(ops.open, opening, {})) as unknown as { ok: true; value: { secret: string } };
    expect(opened.ok).toBe(true);
    const active = credential.mint({ kind: "active", secret: opened.value.secret });
    const closing = credential.mint({ kind: "close", secret: opened.value.secret });
    // An active context serves ordinary work and renewal, never open or close.
    expect((await runner.run(sessionDescribe, active, {})).ok).toBe(true);
    expect(await runner.run(ops.open, active, {})).toEqual(mismatch);
    expect(await runner.run(ops.close, active, {})).toEqual(mismatch);
    // A close context reaches the genuine close alone: no read, renewal, or copy of close.
    expect((await runner.run(sessionDescribe, closing, {})).ok).toBe(false);
    expect(await runner.run(ops.renew, closing, {})).toEqual(mismatch);
    expect(await runner.run({ ...ops.close }, closing, {})).toEqual(mismatch);
    expect(await runner.run(Object.create(ops.close), closing, {})).toEqual(mismatch);
  });

  it("revalidates a buffered early refusal with the purpose: the open context's input refusal is written, a mismatch is refused", async () => {
    const { world, ops, runner, token } = coordinationWorld();
    const credential = token("inst-1");
    const input = recordingDelivery(world);
    expect(await runner.mutationRelease(ops.open, credential.mint({ kind: "open" }), { extra: 1 }, input.options)).toEqual({ status: "committed" });
    expect(input.writes).toMatchObject([{ kind: "refuse", value: answer("invalid_request", 400, "unexpected_input", "none", "not_started"), admitted: true }]);
    const wrong = recordingDelivery(world);
    expect(await runner.mutationRelease(ops.open, credential.mint(), {}, wrong.options)).toEqual({ status: "committed" });
    expect(wrong.writes).toMatchObject([{ kind: "refuse", value: answer("unauthenticated", 401, "coordination_purpose_mismatch", "reauthenticate", "not_started") }]);
  });

  it("takes exactly {} and accepts no idempotency key on renew or close", async () => {
    const { ops, runner, token, store } = coordinationWorld();
    const credential = token("inst-1");
    const invalidInput = before("invalid_request", 400, "invalid_input");
    for (const raw of [undefined, null, [], "x", 1, Object.create({ inherited: 1 }), new Date(0)]) {
      expect(await runner.run(ops.open, credential.mint({ kind: "open" }), raw), String(raw)).toEqual(invalidInput);
    }
    expect(await runner.run(ops.open, credential.mint({ kind: "open" }), { sessionId: "x" })).toEqual(before("invalid_request", 400, "unexpected_input"));
    expect(await runner.run(ops.open, credential.mint({ kind: "open" }), Object.create(null))).toMatchObject({ ok: true });
    const opened = (await runner.run(ops.open, credential.mint({ kind: "open" }), {})) as unknown as { ok: true; value: { secret: string } };
    const { secret } = opened.value;
    for (const raw of [undefined, null, [], { owner: "someone" }, { [Symbol("x")]: 1 }]) {
      expect((await runner.run(ops.renew, credential.mint({ kind: "active", secret }), raw)).ok).toBe(false);
      expect((await runner.run(ops.close, credential.mint({ kind: "close", secret }), raw)).ok).toBe(false);
    }
    expect(await runner.run(ops.renew, credential.mint({ kind: "active", secret }), {}, { idempotencyKey: "k" }))
      .toEqual(before("invalid_request", 400, "idempotency_not_supported"));
    expect(await runner.run(ops.close, credential.mint({ kind: "close", secret }), {}, { idempotencyKey: "k" }))
      .toEqual(before("invalid_request", 400, "idempotency_not_supported"));
    expect(store.calls.filter(call => call === "renew" || call === "close")).toEqual([]);
  });

  it("is not registered on the worker or offline listener", async () => {
    const { world, ops, runner, boundary } = coordinationWorld();
    world.verifier.register("wsi-worker", "installation_token", "inst-worker", { kind: "installation" });
    const worker = boundary("token", "worker").mint(presented({ bearers: [{ class: "installation_token", secret: "wsi-worker" }] }));
    const offline = mintOfflineContext({ mode: "token", lockHeld: () => true });
    const unregistered = before("not_found", 404, "operation_not_registered");
    for (const context of [worker, offline]) {
      expect(await runner.run(ops.open, context, {})).toEqual(unregistered);
      expect(await runner.run(ops.renew, context, {})).toEqual(unregistered);
      expect(await runner.run(ops.close, context, {})).toEqual(unregistered);
    }
    const registry = new OperationRegistry();
    for (const operation of [ops.open, ops.renew, ops.close]) registry.register(operation);
    expect([registry.idsOn("worker"), registry.idsOn("offline"), registry.idsOn("unix")])
      .toEqual([[], [], ["coordination.close", "coordination.open", "coordination.renew"]]);
  });
});

describe("coordination operations: open, renew and close", () => {
  it("opens a session bound to the credential, stores only the secret's verifier and delivers the secret once", async () => {
    const { world, store, ops, token, value } = coordinationWorld();
    const now = world.clock.now;
    const result = await value(ops.open, token("inst-1").mint({ kind: "open" }));
    const released = result.value as { sessionId: string; secret: string; expiresAt: string };
    expect(Object.keys(released)).toEqual(["sessionId", "secret", "expiresAt"]);
    expect(SECRET.exec(released.secret)?.[1]).toBe(released.sessionId);
    expect(released.expiresAt).toBe(iso(now + FIRST_USE));
    expect(store.calls).toEqual(["read", "capacity", "create", "read"]);
    expect(store.rows.get(released.sessionId)).toEqual({
      id: released.sessionId, generation: 1, verifier: sha256(released.secret), installationId: FIXTURE_INSTALLATION_ID, mode: "token",
      policyGeneration: 0, listener: "mcp", actorKind: "installation", accountId: null, path: "installation_token", credentialId: "inst-1",
      credentialGeneration: 1, createdAt: now, firstUsedAt: null, lastActivityAt: null, expiresAt: now + FIRST_USE, closedAt: null, retainUntil: null,
    });
    expect(JSON.stringify([...store.rows.values()])).not.toContain(released.secret);
  });

  it("binds the online unix operator through a local-operator binding", async () => {
    const { store, ops, operator, value } = coordinationWorld();
    const released = (await value(ops.open, operator({ kind: "open" }))).value as { sessionId: string };
    expect(store.rows.get(released.sessionId)).toMatchObject({
      mode: "better-auth", listener: "unix", actorKind: "operator", accountId: null, path: "operator_unix", credentialId: null, credentialGeneration: null,
    });
  });

  it("replays a keyed open as its receipt alone, also after expiry, and refuses the key under another binding", async () => {
    const { world, store, idempotency, ops, runner, token, value } = coordinationWorld();
    const first = token("inst-1"), second = token("inst-2");
    const opened = await value(ops.open, first.mint({ kind: "open" }), {}, "open-1");
    const { sessionId, secret } = opened.value as { sessionId: string; secret: string };
    expect(opened.replayed).toBe(false);
    expect(await runner.run(ops.open, first.mint({ kind: "open" }), {}, { idempotencyKey: "open-1" })).toEqual({ ok: true, value: { sessionId }, replayed: true });
    world.clock.now += FIRST_USE + 1;
    expect(await runner.run(ops.open, first.mint({ kind: "open" }), {}, { idempotencyKey: "open-1" })).toEqual({ ok: true, value: { sessionId }, replayed: true });
    // The same principal namespace (`installation`), another credential: the key is not reused across bindings.
    expect(await runner.run(ops.open, second.mint({ kind: "open" }), {}, { idempotencyKey: "open-1" })).toEqual(before("conflict", 409, "idempotency_conflict"));
    expect(store.rows.size).toBe(1);
    const retained = JSON.stringify([...idempotency.entries.values()]);
    expect(retained).toContain(sessionId);
    expect(retained).not.toContain(secret);
    expect(retained).not.toContain(sha256(secret));
  });

  it("refuses an open without capacity before its commit point", async () => {
    const { store, ops, runner, token } = coordinationWorld();
    store.room = false;
    expect(await runner.run(ops.open, token("inst-1").mint({ kind: "open" }), {})).toEqual(before("busy", 503, "coordination_capacity", "retry"));
    expect(store.calls).toEqual(["read", "capacity"]);
    expect(store.rows.size).toBe(0);
  });

  it("withholds the secret when the new row no longer confirms it, a staged final phase included, and burns the attempt", async () => {
    const { world, store, ops, runner, token } = coordinationWorld();
    const credential = token("inst-1");
    // Removed after the write (an activation sweep): the first release cannot confirm it.
    store.afterCreate = row => { store.rows.delete(row.id); };
    const lost = await runner.run(ops.open, credential.mint({ kind: "open" }), {}, { idempotencyKey: "open-lost" });
    expect(lost).toEqual({ ok: false, error: answer("conflict", 409, "coordination_release_unconfirmed", "none", "committed") });
    expect(JSON.stringify(lost)).not.toContain("wcs_");
    // The attempt is burned: its key replays the receipt alone, never the secret.
    const replay = await runner.run(ops.open, credential.mint({ kind: "open" }), {}, { idempotencyKey: "open-lost" });
    expect(replay).toMatchObject({ ok: true, replayed: true });
    expect(Object.keys((replay as unknown as { value: object }).value)).toEqual(["sessionId"]);
    store.afterCreate = null;
    // Staged: the first release phase confirms, the clock then runs back before the row's creation; the final phase withholds it.
    const created = world.clock.now;
    const staged = recordingDelivery(world, { stage: async () => { world.clock.now = created - 1; } });
    expect(await runner.mutationRelease(ops.open, credential.mint({ kind: "open" }), {}, staged.options)).toEqual({ status: "committed" });
    expect(staged.writes).toMatchObject([{ kind: "refuse", value: answer("conflict", 409, "coordination_release_unconfirmed", "none", "committed") }]);
    expect(JSON.stringify(staged.writes)).not.toContain("wcs_");
    // Back at its own time, the same staged path delivers once.
    world.clock.now = created;
    const delivered = recordingDelivery(world, { stage: async () => undefined });
    await runner.mutationRelease(ops.open, credential.mint({ kind: "open" }), {}, delivered.options);
    expect(delivered.writes).toHaveLength(1);
    expect(delivered.writes[0]).toMatchObject({ kind: "commit" });
    expect((delivered.writes[0]!.value as { secret: string }).secret).toMatch(SECRET);
  });

  it("renews an active session within its limits without changing its identity", async () => {
    const { world, store, ops, token, value } = coordinationWorld();
    const credential = token("inst-1");
    const created = world.clock.now;
    const { sessionId, secret } = (await value(ops.open, credential.mint({ kind: "open" }))).value as { sessionId: string; secret: string };
    // Renewal before the first use keeps the first-use deadline.
    expect((await value(ops.renew, credential.mint({ kind: "active", secret }))).value).toEqual({ sessionId, expiresAt: iso(created + FIRST_USE) });
    world.clock.now += 1_000;
    store.use(store.rows.get(sessionId)!, world.clock.now);
    world.clock.now += 1_000;
    const renewed = await value(ops.renew, credential.mint({ kind: "active", secret }));
    expect(renewed).toEqual({ ok: true, value: { sessionId, expiresAt: iso(world.clock.now + IDLE) }, replayed: false });
    expect(store.rows.get(sessionId)).toMatchObject({ id: sessionId, generation: 1, verifier: sha256(secret), createdAt: created, closedAt: null });
    expect(store.calls).not.toContain("expire");
  });

  it("refuses renewal under a reversed clock before its commit point", async () => {
    const { world, store, ops, runner, token, value } = coordinationWorld();
    const credential = token("inst-1");
    const { sessionId, secret } = (await value(ops.open, credential.mint({ kind: "open" }))).value as { sessionId: string; secret: string };
    world.clock.now += 2_000;
    store.use(store.rows.get(sessionId)!, world.clock.now);
    const active = credential.mint({ kind: "active", secret });
    world.clock.now -= 1;
    const result = await runner.run(ops.renew, active, {});
    expect(result.ok).toBe(false);
    expect((result as unknown as { error: { effect: string } }).error.effect).toBe("not_started");
    expect(store.calls).not.toContain("renew");
    expect(store.calls).not.toContain("expire");
    expect(store.rows.has(sessionId)).toBe(true);
  });

  it("closes once, repeats the original terminal result, and leaves the closed binding usable for nothing else", async () => {
    const { world, store, ops, runner, token, value } = coordinationWorld();
    const credential = token("inst-1");
    const { sessionId, secret } = (await value(ops.open, credential.mint({ kind: "open" }))).value as { sessionId: string; secret: string };
    const active = credential.mint({ kind: "active", secret });
    world.clock.now += 5_000;
    const closedAt = iso(world.clock.now);
    expect((await value(ops.close, credential.mint({ kind: "close", secret }))).value).toEqual({ sessionId, closedAt });
    world.clock.now += 1_000;
    // A repeat close authenticates against the retained receipt and returns the original result; nothing is written again.
    const staged = recordingDelivery(world, { stage: async () => undefined });
    expect(await runner.mutationRelease(ops.close, credential.mint({ kind: "close", secret }), {}, staged.options)).toEqual({ status: "committed" });
    expect(staged.writes).toMatchObject([{ kind: "commit", value: { sessionId, closedAt } }]);
    expect(store.rows.get(sessionId)).toMatchObject({ closedAt: Date.parse(closedAt), retainUntil: Date.parse(closedAt) + RECEIPT });
    expect(store.calls).not.toContain("expire");
    // The binding confers nothing after its close: neither its earlier active context nor a new active presentation.
    expect((await runner.run(ops.renew, active, {})).ok).toBe(false);
    expect((await runner.run(sessionDescribe, active, {})).ok).toBe(false);
    expect(() => credential.mint({ kind: "active", secret })).toThrow();
    // After the receipt's retention a close presentation authenticates nothing.
    world.clock.now = Date.parse(closedAt) + RECEIPT;
    expect(() => credential.mint({ kind: "close", secret })).toThrow();
  });

  it("refuses a close release whose receipt changed after the close committed", async () => {
    const { world, store, ops, runner, token, value } = coordinationWorld();
    const credential = token("inst-1");
    const { sessionId, secret } = (await value(ops.open, credential.mint({ kind: "open" }))).value as { sessionId: string; secret: string };
    const closing = credential.mint({ kind: "close", secret });
    world.clock.now += 1_000;
    const staged = recordingDelivery(world, { stage: async () => { store.rows.delete(sessionId); } });
    expect(await runner.mutationRelease(ops.close, closing, {}, staged.options)).toEqual({ status: "committed" });
    expect(staged.writes).toHaveLength(1);
    expect(staged.writes[0]).toMatchObject({ kind: "refuse", value: { status: expect.any(Number), effect: "committed" } });
    expect(JSON.stringify(staged.writes)).not.toContain(secret);
  });
});

describe("coordination operations: expiry observed at the runner's clock", () => {
  const unconfirmedRelease = answer("conflict", 409, "coordination_release_unconfirmed", "none", "committed");
  type Opened = { sessionId: string; secret: string };

  it("removes an unused or used session that renewal observes expired after the boundary's earlier sample; T−1 revives nothing", async () => {
    for (const used of [false, true]) {
      const { world, store, ops, runner, token, value, lag } = coordinationWorld();
      const credential = token("inst-1");
      const { sessionId, secret } = (await value(ops.open, credential.mint({ kind: "open" }))).value as Opened;
      let deadline = world.clock.now + FIRST_USE;
      if (used) {
        world.clock.now += 1_000;
        deadline = store.use(store.rows.get(sessionId)!, world.clock.now).expiresAt;
      }
      const active = credential.mint({ kind: "active", secret });
      world.clock.now = deadline;
      lag.boundary = 1;
      store.calls.length = 0;
      const late = await runner.run(ops.renew, active, {});
      expect(late, String(used)).toMatchObject({ ok: false, error: { category: "unauthenticated", reason: "coordination_session_not_live", effect: "not_started" } });
      expect(store.calls, String(used)).toContain("expire");
      expect(store.calls, String(used)).not.toContain("renew");
      expect(store.rows.has(sessionId), String(used)).toBe(false);
      world.clock.now = deadline - 1;
      lag.boundary = 0;
      expect(await runner.run(ops.renew, active, {}), String(used))
        .toMatchObject({ ok: false, error: { reason: "coordination_session_changed", effect: "not_started" } });
      expect(reasonOf(() => credential.mint({ kind: "active", secret })), String(used)).toBe("invalid_coordination_session");
      expect(store.calls.filter(call => call === "renew"), String(used)).toEqual([]);
    }
  });

  it("removes a renewed session that the final release phase observes expired, and withholds the release", async () => {
    const { world, store, ops, runner, token, value, lag } = coordinationWorld();
    const credential = token("inst-1");
    const deadline = world.clock.now + FIRST_USE;
    const { sessionId, secret } = (await value(ops.open, credential.mint({ kind: "open" }))).value as Opened;
    world.clock.now += 1_000;
    const staged = recordingDelivery(world, { stage: async () => { world.clock.now = deadline; lag.boundary = 1; } });
    expect(await runner.mutationRelease(ops.renew, credential.mint({ kind: "active", secret }), {}, staged.options)).toEqual({ status: "committed" });
    expect(staged.writes).toMatchObject([{ kind: "refuse", value: unconfirmedRelease }]);
    expect(store.calls).toContain("expire");
    expect(store.rows.has(sessionId)).toBe(false);
    world.clock.now = deadline - 1;
    lag.boundary = 0;
    expect(reasonOf(() => credential.mint({ kind: "active", secret }))).toBe("invalid_coordination_session");
  });

  it("removes the new row of an open whose final release phase observes its first-use deadline, and never releases the secret", async () => {
    const { world, store, ops, runner, token } = coordinationWorld();
    const credential = token("inst-1");
    const created = world.clock.now;
    const staged = recordingDelivery(world, { stage: async () => { world.clock.now = created + FIRST_USE; } });
    expect(await runner.mutationRelease(ops.open, credential.mint({ kind: "open" }), {}, staged.options)).toEqual({ status: "committed" });
    expect(staged.writes).toMatchObject([{ kind: "refuse", value: unconfirmedRelease }]);
    expect(JSON.stringify(staged.writes)).not.toContain("wcs_");
    expect(store.calls).toContain("expire");
    expect(store.rows.size).toBe(0);
  });

  it("removes a session or a close receipt that close observes past its deadline at entry; T−1 revives nothing", async () => {
    for (const receipt of [false, true]) {
      const { world, store, ops, runner, token, value, lag } = coordinationWorld();
      const credential = token("inst-1");
      const { sessionId, secret } = (await value(ops.open, credential.mint({ kind: "open" }))).value as Opened;
      world.clock.now += 1_000;
      let deadline = store.use(store.rows.get(sessionId)!, world.clock.now).expiresAt;
      if (receipt) {
        world.clock.now += 1_000;
        deadline = Date.parse(((await value(ops.close, credential.mint({ kind: "close", secret }))).value as { closedAt: string }).closedAt) + RECEIPT;
      }
      const closing = credential.mint({ kind: "close", secret });
      world.clock.now = deadline;
      lag.boundary = 1;
      store.calls.length = 0;
      expect((await runner.run(ops.close, closing, {})).ok, String(receipt)).toBe(false);
      expect(store.calls, String(receipt)).toContain("expire");
      expect(store.calls, String(receipt)).not.toContain("close");
      expect(store.rows.has(sessionId), String(receipt)).toBe(false);
      world.clock.now = deadline - 1;
      lag.boundary = 0;
      expect(await runner.run(ops.close, closing, {}), String(receipt))
        .toMatchObject({ ok: false, error: { reason: "coordination_session_changed", effect: "not_started" } });
      expect(reasonOf(() => credential.mint({ kind: "close", secret })), String(receipt)).toBe("invalid_coordination_session");
    }
  });

  it("removes a close receipt that the final release phase observes past its retention, and withholds the release", async () => {
    const { world, store, ops, runner, token, value, lag } = coordinationWorld();
    const credential = token("inst-1");
    const { sessionId, secret } = (await value(ops.open, credential.mint({ kind: "open" }))).value as Opened;
    world.clock.now += 1_000;
    const closedAt = world.clock.now;
    const staged = recordingDelivery(world, { stage: async () => { world.clock.now = closedAt + RECEIPT; lag.boundary = 1; } });
    expect(await runner.mutationRelease(ops.close, credential.mint({ kind: "close", secret }), {}, staged.options)).toEqual({ status: "committed" });
    expect(staged.writes).toMatchObject([{ kind: "refuse", value: unconfirmedRelease }]);
    expect(store.calls).toContain("expire");
    expect(store.rows.has(sessionId)).toBe(false);
    world.clock.now = closedAt + RECEIPT - 1;
    lag.boundary = 0;
    expect(reasonOf(() => credential.mint({ kind: "close", secret }))).toBe("invalid_coordination_session");
  });

  it("writes nothing and refuses when the cleanup throws or answers a thenable", async () => {
    const failures: Array<(store: MemoryCoordinationStore) => void> = [
      store => { store.expire = () => { throw new Error("disk"); }; },
      store => { store.expire = (() => Promise.reject(new Error("late"))) as never; },
      store => { store.expire = (() => 1) as never; },
    ];
    for (const fail of failures) {
      const { world, store, ops, runner, token, value, lag } = coordinationWorld();
      const credential = token("inst-1");
      const deadline = world.clock.now + FIRST_USE;
      const { sessionId, secret } = (await value(ops.open, credential.mint({ kind: "open" }))).value as Opened;
      const active = credential.mint({ kind: "active", secret });
      fail(store);
      world.clock.now = deadline;
      lag.boundary = 1;
      const late = await runner.run(ops.renew, active, {});
      expect(late).toMatchObject({ ok: false, error: { effect: "not_started" } });
      expect(store.calls).not.toContain("renew");
      expect(store.rows.has(sessionId)).toBe(true);
      // The open's final confirmation refuses as well, and keeps the secret.
      world.clock.now = deadline;
      lag.boundary = 0;
      const created = world.clock.now;
      const staged = recordingDelivery(world, { stage: async () => { world.clock.now = created + FIRST_USE; } });
      await runner.mutationRelease(ops.open, credential.mint({ kind: "open" }), {}, staged.options);
      expect(staged.writes).toMatchObject([{ kind: "refuse", value: unconfirmedRelease }]);
      expect(JSON.stringify(staged.writes)).not.toContain("wcs_");
      expect(store.rows.size).toBe(2);
    }
  });
});

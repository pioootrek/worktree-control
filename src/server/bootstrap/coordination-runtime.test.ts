// test-tier: heavy (durable SQLite stores)
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthenticationRequestBudget } from "@/server/bootstrap/authentication-request-budget";
import { activateCoordinationSessions } from "@/server/bootstrap/coordination-activation";
import { CoordinationBudget, type CoordinationLegacyDecision } from "@/server/bootstrap/coordination-budget";
import {
  COORDINATION_RETRY_AFTER_LIMIT, createCoordinationRevocation, initializeRefusal, operatorBindingOf, presentationKind, retryAfterSeconds,
} from "@/server/bootstrap/coordination-runtime";
import { buildOperationsRuntime, COORDINATION_DIAGNOSTICS_ADMISSION_MS, type CoordinationLease, type OperationsRuntimeOptions } from "@/server/bootstrap/operations-runtime";
import { COORDINATION_FIRST_USE_MS, COORDINATION_LIMITS } from "@/server/infrastructure/sqlite";
import { SqliteStateStore } from "@/server/infrastructure/sqlite/sqlite-state-store";
import { ProviderSessionVerifier, type AuthenticationContext, type CoordinationRow, type MutationReleaseOptions, type PresentedCredentials } from "@/server/modules/operations";
import { hash, iso, none, presentedBearer, token, NOW } from "@/server/modules/operations/adapters/credential-verifier-fixture";
import { resolveAppPaths } from "@/server/paths";
import type { McpCoordinationDiagnostics } from "@/shared/contracts/mcp-diagnostics";
import type { PublicOperationError } from "@/shared/contracts/operations";

/**
 * D1c-2 runtime coordination (`buildOperationsRuntime`): the presented mint,
 * its lease (ticket, pin, activity, release), the unix operator binding, the
 * MCP initialize decision and the revocation callbacks of the shared budget,
 * over one real SQLite store under strict admission, the real budget and the
 * real coordination operations on one manual clock. No transport is mounted.
 * The D1c-3 diagnostics read is observed on the same store, including after
 * a restart on the same database file.
 */

const FIRST_USE_MS = 120_000;
const IDLE_MS = 3_600_000;
const SECRET = /^wcs_([0-9a-f-]{36})_[0-9a-f]{64}$/;
const HEX = "a".repeat(64);

const roots: string[] = [], stores: SqliteStateStore[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Wraps every ticket the budget hands out, recording its pins, initialize calls and releases. */
function observeTickets(answer?: (accountId: string | null) => unknown) {
  const request = CoordinationBudget.prototype.request;
  const tickets: Array<{ pins: string[]; initialized: Array<string | null>; releases: number }> = [];
  vi.spyOn(CoordinationBudget.prototype, "request").mockImplementation(function (this: CoordinationBudget) {
    const ticket = request.call(this);
    const record = { pins: [] as string[], initialized: [] as Array<string | null>, releases: 0 };
    tickets.push(record);
    return Object.freeze({
      store: ticket.store,
      initialize: (accountId: string | null) => {
        record.initialized.push(accountId);
        return answer ? answer(accountId) as ReturnType<typeof ticket.initialize> : ticket.initialize(accountId);
      },
      pin: (row: Parameters<typeof ticket.pin>[0]) => { record.pins.push(row.id); ticket.pin(row); },
      release: () => { record.releases += 1; ticket.release(); },
    });
  });
  return tickets;
}

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "coordination-runtime-")); roots.push(root);
  const databasePath = resolveAppPaths(join(root, "data")).databasePath;
  const store = new SqliteStateStore(databasePath, undefined, { admission: "strict" }); stores.push(store);
  const clock = { now: NOW };
  /** The runtime clock; a test may replace it to sample another instant at a chosen point. */
  const time = { read: () => clock.now };
  const state = { controller: true };
  await store.admission.run(() => {
    const policy = store.getAuthenticationPolicy();
    store.saveAuthenticationPolicy({ ...policy, mode: "better-auth" }, "fixture", "fixture");
  });
  await activateCoordinationSessions(store, "better-auth", () => clock.now);
  /**
   * The store's session port as the budget receives it on its first presented
   * mint, with a hook after every row read: the boundary's phase reads its
   * clock, then the row, so a hook there runs between the phase and the
   * activity's own clock sample.
   */
  const real = store.coordinationSessions();
  const hooks: { afterRead: (() => void) | null } = { afterRead: null };
  const expired: Array<{ id: string; now: number }> = [];
  vi.spyOn(store, "coordinationSessions").mockImplementation(() => ({ ...real,
    read: (id: string) => {
      const row = real.read(id);
      const hook = hooks.afterRead;
      hooks.afterRead = null;
      hook?.();
      return row;
    },
    expire: (row: Parameters<typeof real.expire>[0], now: number) => { expired.push({ id: row.id, now }); real.expire(row, now); },
  }));
  /** An agent account (created once, then reused) with one new active agent token. */
  const agent = async (id: string) => {
    const credentialId = randomUUID(), secret = token("wts", credentialId);
    await store.admission.run(() => {
      store.savePrincipal({ id, kind: "agent", status: "active" }, "fixture");
      store.saveCredential({ id: credentialId, principalId: id, kind: "agent_token", label: "fixture", tokenPrefix: `wts_${credentialId}`,
        verifierHash: hash(secret), status: "active", expiresAt: null, createdAt: iso(clock.now), revokedAt: null, lastUsedAt: null }, "fixture");
    });
    return { accountId: id, credentialId, secret, presented: presentedBearer(secret) };
  };
  const options: OperationsRuntimeOptions = {
    store, activeMode: "better-auth", now: () => time.read(), logs: { controller: vi.fn() },
    listeners: { api: () => true, mcp: () => true, worker: () => true, unix: () => true },
    eligibility: { controllerEligible: () => state.controller, providerSessionEligible: () => false },
    provider: null, requestBudget: new AuthenticationRequestBudget(16, 4),
    projectReads: { placement: { statusSummary: () => ({ phase: "stopped", worktreePath: null, startedAt: null }) },
      git: { listTrees: async () => [], worktreeDirty: async () => false } },
  };
  const built = buildOperationsRuntime(options);
  if (!built.supported) throw new Error("expected a supported runtime");
  const op = (id: string) => built.registry.get(id)!;
  const row = (id: string) => store.admission.run(() => real.read(id));
  const policy = () => store.admission.run(() => real.policy());
  /** Makes every runtime clock read after the next stored row read answer `at`, until `restore`. */
  const trap = (at: number) => {
    hooks.afterRead = () => { time.read = () => at; };
    return { restore() { hooks.afterRead = null; time.read = () => clock.now; } };
  };

  /** One `mutationRelease` on a minted context; answers what was written. */
  const release = async (operationId: string, context: AuthenticationContext) => {
    const commits: unknown[] = [], refusals: PublicOperationError[] = [];
    const releaseOptions: MutationReleaseOptions<object> = {
      eligible: () => true, connected: () => true, deadline: Number.MAX_SAFE_INTEGER,
      commit(value) { commits.push(structuredClone(value)); }, refuse(error) { refusals.push(structuredClone(error)); },
    };
    const result = await built.runner.mutationRelease(op(operationId), context, {}, releaseOptions);
    return { result, commits, refusals };
  };
  /** Mint with an `open` presentation, run `coordination.open`, then release the lease as a transport does after settlement. */
  const open = async (presented: PresentedCredentials, listener: "api" | "mcp" | "unix" = "api") => {
    const minted = await built.mint(listener, presented, null, {}, { kind: "open" });
    if (!minted.ok) return { minted, opened: null, refusal: null };
    const written = await release("coordination.open", minted.context);
    minted.coordination!.release();
    const opened = written.commits[0] as { sessionId: string; secret: string; expiresAt: string } | undefined;
    return { minted, opened: opened ?? null, refusal: written.refusals[0] ?? null };
  };
  /**
   * A controller restart on the same database file: the store closes, a new
   * strict store opens it, startup activation runs at the current clock, and a
   * new runtime is composed on it. Nothing on the new store has been asked yet.
   */
  const restart = async () => {
    stores.splice(stores.indexOf(store), 1);
    store.close();
    const next = new SqliteStateStore(databasePath, undefined, { admission: "strict" }); stores.push(next);
    await activateCoordinationSessions(next, "better-auth", () => clock.now);
    const rebuilt = buildOperationsRuntime({ ...options, store: next });
    if (!rebuilt.supported) throw new Error("expected a supported runtime");
    return { store: next, built: rebuilt };
  };
  return { store, clock, time, state, agent, options, built, op, row, policy, release, open, trap, expired, restart };
}

const refusal = (reason: string, category = "unauthenticated") => ({ ok: false, error: expect.objectContaining({ category, reason }) });

describe("bootstrap coordination helpers", () => {
  it("formats the operator binding from the policy answer and refuses a malformed one", () => {
    expect(operatorBindingOf({ installationId: HEX, policyGeneration: 7 }, "token")).toBe(`${HEX}.token.7`);
    expect(operatorBindingOf({ installationId: HEX, policyGeneration: 0 }, "open")).toBe(`${HEX}.open.0`);
    for (const policy of [null, {}, { installationId: "A".repeat(64), policyGeneration: 1 }, { installationId: HEX, policyGeneration: -1 },
      { installationId: HEX, policyGeneration: 1.5 }, { installationId: HEX, policyGeneration: "1" }]) {
      expect(() => operatorBindingOf(policy, "token")).toThrow(TypeError);
    }
    expect(() => operatorBindingOf({ installationId: HEX, policyGeneration: 1 }, "legacy" as never)).toThrow(TypeError);
    const getter = Object.defineProperty({ policyGeneration: 1 }, "installationId", { get: () => HEX, enumerable: true });
    expect(() => operatorBindingOf(getter, "token")).toThrow(TypeError);
  });

  it("bounds retry guidance and maps initialize decisions to busy refusals", () => {
    expect([retryAfterSeconds(0), retryAfterSeconds(0.2), retryAfterSeconds(7), retryAfterSeconds(1e9), retryAfterSeconds(Number.NaN), retryAfterSeconds("3")])
      .toEqual([1, 1, 7, COORDINATION_RETRY_AFTER_LIMIT, undefined, undefined]);
    expect(initializeRefusal({ allowed: true })).toBeNull();
    const rate = initializeRefusal({ allowed: false, scope: "rate", retryAfterSeconds: 9 })!;
    expect([rate.error.category, rate.error.reason, rate.retryAfterSeconds]).toEqual(["busy", "coordination_initialize_rate", 9]);
    for (const scope of ["global", "credential"]) {
      const capacity = initializeRefusal({ allowed: false, scope, retryAfterSeconds: 60 })!;
      expect([capacity.error.category, capacity.error.reason, capacity.retryAfterSeconds]).toEqual(["busy", "coordination_capacity", 60]);
    }
    expect(initializeRefusal({ allowed: false, scope: "rate" })).toEqual({ error: expect.objectContaining({ reason: "coordination_initialize_rate" }) });
    for (const decision of [undefined, null, {}, { allowed: "true" }, { allowed: false, scope: "other" }, Promise.resolve({ allowed: true })]) {
      expect(initializeRefusal(decision)!.error).toMatchObject({ category: "internal", reason: "coordination_budget_failed" });
    }
  });

  it("accepts exactly the presentations the boundary accepts, before anything is staged", () => {
    const secret = `wcs_${randomUUID()}_${"b".repeat(64)}`;
    const bearer = (value: string) => presentedBearer(value);
    expect(presentationKind({ kind: "open" }, none())).toBe("open");
    expect(presentationKind({ kind: "active", secret }, none())).toBe("active");
    expect(presentationKind({ kind: "close", secret }, none())).toBe("close");
    expect(presentationKind(Object.assign(Object.create(null), { kind: "open" }), none())).toBe("open");
    for (const value of [undefined, null, [], "open", { kind: "open", secret }, { kind: "active" }, { kind: "renew", secret },
      { kind: "active", secret: secret.toUpperCase() }, { kind: "active", secret: `${secret}\n` }, { kind: "active", secret: secret.slice(1) },
      Object.defineProperty({ kind: "active" }, "secret", { get: () => secret, enumerable: true }), new (class { kind = "open"; })()]) {
      expect(presentationKind(value, none())).toBeUndefined();
    }
    // The secret repeated as a bearer, or any other coordination secret beside it, is duplicate evidence.
    expect(presentationKind({ kind: "active", secret }, bearer(secret))).toBeUndefined();
    expect(presentationKind({ kind: "open" }, bearer(`wcs_${randomUUID()}_${"c".repeat(64)}`))).toBeUndefined();
    const unreadable = { ...none(), get bearers(): never { throw new Error("gone"); } } as unknown as PresentedCredentials;
    expect(presentationKind({ kind: "open" }, unreadable)).toBeUndefined();
  });
});

describe("revocation callbacks", () => {
  const ACCOUNT = "agent-a", CREDENTIAL = randomUUID(), AT = NOW;
  const record = (overrides: Record<string, unknown> = {}) => ({ id: CREDENTIAL, principalId: ACCOUNT, kind: "agent_token", status: "active",
    revokedAt: null, expiresAt: null, principal: { id: ACCOUNT, kind: "agent", status: "active" }, ...overrides });
  const agentRow = (overrides: Partial<CoordinationRow> = {}): CoordinationRow => ({
    id: randomUUID(), generation: 1, verifier: HEX, installationId: HEX, mode: "better-auth", policyGeneration: 1, listener: "api", actorKind: "agent",
    accountId: ACCOUNT, path: "agent_token", credentialId: CREDENTIAL, credentialGeneration: 42, createdAt: AT, firstUsedAt: null, lastActivityAt: null,
    expiresAt: AT + FIRST_USE_MS, closedAt: null, retainUntil: null, ...overrides,
  });
  const providerRow = (overrides: Partial<CoordinationRow> = {}) => agentRow({ actorKind: "human", path: "provider_session", credentialId: "session-1", ...overrides });
  function world(answer: () => unknown, options: { generation?: unknown; eligible?: unknown; session?: () => unknown; clock?: () => unknown } = {}) {
    const credential = vi.fn<(id: string) => unknown>(() => answer());
    const current = vi.fn(() => options.generation === undefined ? null : { identity: { path: "agent_token", credentialId: CREDENTIAL, generation: options.generation } });
    const currentSession = vi.fn<(provider: string, session: string) => unknown>(() => options.session ? options.session() : null);
    // A malformed eligibility answer is deliberate: the type only describes the port.
    const providerEligible = vi.fn<() => boolean>(() => (options.eligible === undefined ? true : options.eligible) as boolean);
    const revocation = createCoordinationRevocation({
      credentials: () => ({ credential }), agent: { current } as never,
      provider: { providerId: "better-auth", reader: { currentSession } }, providerEligible,
      now: (options.clock ?? (() => AT)) as () => number,
    });
    return { revocation, credential, current, currentSession, providerEligible };
  }

  it("revokes an agent row only for a proven permanent end of its credential", () => {
    const proven = [null, record({ status: "revoked" }), record({ revokedAt: iso(AT) }), record({ principal: { id: ACCOUNT, kind: "agent", status: "revoked" } }),
      record({ expiresAt: iso(AT) }), record({ expiresAt: iso(AT - 1) }), record({ principalId: "agent-b", principal: { id: "agent-b", kind: "agent", status: "active" } })];
    for (const answer of proven) expect(world(() => answer).revocation.revoked(agentRow())).toBe(true);
    // A same-ID replacement: the stored facts still authorize, the recomputed generation differs.
    expect(world(() => record(), { generation: 43 }).revocation.revoked(agentRow())).toBe(true);
    expect(world(() => record(), { generation: 42 }).revocation.revoked(agentRow())).toBe(false);
    // The verifier's null alone proves nothing.
    expect(world(() => record()).revocation.revoked(agentRow())).toBe(false);
    expect(world(() => record({ expiresAt: iso(AT + 1) })).revocation.revoked(agentRow())).toBe(false);
  });

  it("never revokes on a transient failure, a malformed answer, an unreadable clock or a row that holds no credential", () => {
    const failures: Array<() => unknown> = [
      () => { throw new Error("SQLITE_BUSY"); }, () => Promise.resolve(null), () => "row", () => record({ id: randomUUID() }),
      () => record({ status: "disabled" }), () => record({ expiresAt: "tomorrow" }), () => record({ kind: "worker_token" }),
      () => record({ principal: { id: "other", kind: "agent", status: "active" } }), () => record({ principal: null }),
    ];
    for (const answer of failures) expect(world(answer).revocation.revoked(agentRow())).toBe(false);
    for (const clock of [() => Number.NaN, () => { throw new Error("clock"); }, () => Promise.resolve(AT)]) {
      expect(world(() => null, { clock }).revocation.revoked(agentRow())).toBe(false);
    }
    const quiet = world(() => null);
    for (const row of [agentRow({ closedAt: AT, retainUntil: AT + 1 }), agentRow({ path: "installation_token", actorKind: "installation", accountId: null }),
      agentRow({ path: "anonymous_installation", actorKind: "installation", accountId: null }),
      agentRow({ path: "operator_unix", actorKind: "operator", accountId: null, credentialId: null, credentialGeneration: null, listener: "unix" }),
      agentRow({ credentialGeneration: null }), null, "row"]) {
      expect(quiet.revocation.revoked(row as CoordinationRow)).toBe(false);
    }
    expect(quiet.credential).not.toHaveBeenCalled();
    const broken = createCoordinationRevocation({ credentials: () => { throw new Error("closed"); }, agent: null, provider: null, providerEligible: () => true, now: () => AT });
    expect(broken.revoked(agentRow())).toBe(false);
  });

  it("reads a provider session only while the provider is eligible and revokes removal, another principal and expiry", () => {
    const live = { principalId: ACCOUNT, expiresAt: iso(AT + 1), evidence: { originalDeadline: iso(AT + 1) } };
    for (const eligible of [false, undefined as unknown as boolean, "true", Promise.resolve(true)]) {
      const w = world(() => null, { eligible: eligible === undefined ? false : eligible });
      expect(w.revocation.revoked(providerRow())).toBe(false);
      expect(w.currentSession).not.toHaveBeenCalled();
    }
    expect(world(() => null, { session: () => null }).revocation.revoked(providerRow())).toBe(true);
    expect(world(() => null, { session: () => ({ ...live, principalId: "human-b" }) }).revocation.revoked(providerRow())).toBe(true);
    expect(world(() => null, { session: () => ({ ...live, expiresAt: iso(AT) }) }).revocation.revoked(providerRow())).toBe(true);
    expect(world(() => null, { session: () => ({ ...live, evidence: { originalDeadline: iso(AT) } }) }).revocation.revoked(providerRow())).toBe(true);
    expect(world(() => null, { session: () => live }).revocation.revoked(providerRow())).toBe(false);
    for (const session of [() => { throw new Error("provider"); }, () => Promise.resolve(null), () => 7]) {
      expect(world(() => null, { session }).revocation.revoked(providerRow())).toBe(false);
    }
    const w = world(() => null, { session: () => null });
    expect(w.revocation.revoked(providerRow())).toBe(true);
    expect(w.currentSession).toHaveBeenCalledWith("better-auth", "session-1");
    expect(w.credential).not.toHaveBeenCalled();
    const providerless = createCoordinationRevocation({ credentials: () => ({ credential: () => null }), agent: null, provider: null, providerEligible: () => true, now: () => AT });
    expect(providerless.revoked(providerRow())).toBe(false);
  });

  it("checks a legacy machine credential of an account and never reads for the installation", () => {
    const w = world(() => record({ kind: "owner_session", status: "revoked" }));
    expect(w.revocation.legacyRevoked(ACCOUNT, CREDENTIAL)).toBe(true);
    expect(w.current).not.toHaveBeenCalled();
    expect(world(() => record({ kind: "worker_token" })).revocation.legacyRevoked(ACCOUNT, CREDENTIAL)).toBe(false);
    expect(world(() => null).revocation.legacyRevoked(ACCOUNT, CREDENTIAL)).toBe(true);
    const quiet = world(() => null);
    expect([quiet.revocation.legacyRevoked(null, "installation-token-id"), quiet.revocation.legacyRevoked(null, CREDENTIAL),
      quiet.revocation.legacyRevoked("", CREDENTIAL), quiet.revocation.legacyRevoked(ACCOUNT, "")]).toEqual([false, false, false, false]);
    // The reader answers null for an ID outside its grammar without a lookup; that null proves nothing.
    expect([quiet.revocation.legacyRevoked(ACCOUNT, "legacy-installation-secret"), quiet.revocation.legacyRevoked(ACCOUNT, CREDENTIAL.toUpperCase()),
      quiet.revocation.revoked(agentRow({ credentialId: "installation-credential" }))]).toEqual([false, false, false]);
    expect(quiet.credential).not.toHaveBeenCalled();
    expect(world(() => { throw new Error("busy"); }).revocation.legacyRevoked(ACCOUNT, CREDENTIAL)).toBe(false);
  });
});

describe("presented mint and its lease under real admission", () => {
  it("opens on the API, then records qualifying use of the exact row at start and settlement until release", async () => {
    const f = await fixture(), a = await f.agent("agent-a");
    const tickets = observeTickets();
    const first = await f.open(a.presented);
    expect(first.minted).toMatchObject({ ok: true, coordination: { sessionId: null, generation: null, operatorBinding: null } });
    const opened = first.opened!;
    expect(SECRET.exec(opened.secret)?.[1]).toBe(opened.sessionId);
    // An API open never asks for an MCP initialize; the budget pins the created row itself.
    expect(tickets[0]).toEqual({ pins: [], initialized: [], releases: 1 });
    // Activity of an open lease reads and writes nothing.
    await (first.minted as { coordination: CoordinationLease }).coordination.activity();
    expect(await f.row(opened.sessionId)).toMatchObject({ firstUsedAt: null, lastActivityAt: null, expiresAt: NOW + FIRST_USE_MS });

    f.clock.now = NOW + 1000;
    const minted = await f.built.mint("api", a.presented, null, {}, { kind: "active", secret: opened.secret });
    expect(minted).toMatchObject({ ok: true, coordination: { sessionId: opened.sessionId, generation: 1, operatorBinding: null } });
    const lease = (minted as { coordination: CoordinationLease }).coordination;
    expect(tickets[1]!.pins).toEqual([opened.sessionId]);
    await lease.activity();
    expect(await f.row(opened.sessionId)).toMatchObject({ firstUsedAt: NOW + 1000, lastActivityAt: NOW + 1000, expiresAt: NOW + 1000 + IDLE_MS });
    f.clock.now = NOW + 5000;
    await lease.activity(new AbortController().signal);
    expect(await f.row(opened.sessionId)).toMatchObject({ firstUsedAt: NOW + 1000, lastActivityAt: NOW + 5000, expiresAt: NOW + 5000 + IDLE_MS });
    lease.release();
    lease.release();
    expect(tickets[1]!.releases).toBe(1);
    await expect(lease.activity()).rejects.toMatchObject({ category: "unauthenticated", reason: "coordination_lease_released" });
    expect(await f.row(opened.sessionId)).toMatchObject({ lastActivityAt: NOW + 5000 });
  });

  it("refuses an aborted activity admission as cancelled and records nothing", async () => {
    const f = await fixture(), a = await f.agent("agent-a");
    const { opened } = await f.open(a.presented);
    const minted = await f.built.mint("api", a.presented, null, {}, { kind: "active", secret: opened!.secret });
    const controller = new AbortController();
    controller.abort();
    await expect((minted as { coordination: CoordinationLease }).coordination.activity(controller.signal))
      .rejects.toMatchObject({ category: "unavailable", reason: "request_cancelled" });
    expect(await f.row(opened!.sessionId)).toMatchObject({ firstUsedAt: null });
  });

  it("refuses activity once the context no longer authenticates, without writing", async () => {
    const f = await fixture(), a = await f.agent("agent-a");
    const { opened } = await f.open(a.presented);
    const minted = await f.built.mint("api", a.presented, null, {}, { kind: "active", secret: opened!.secret });
    const lease = (minted as { coordination: CoordinationLease }).coordination;
    f.state.controller = false;
    await expect(lease.activity()).rejects.toMatchObject({ category: "unauthenticated", reason: "listener_closed" });
    f.state.controller = true;
    await f.store.admission.run(() => f.store.revokeCredential(a.credentialId, iso(f.clock.now), "fixture"));
    await expect(lease.activity()).rejects.toMatchObject({ category: "unauthenticated", reason: "credential_no_longer_valid" });
    expect(await f.row(opened!.sessionId)).toMatchObject({ firstUsedAt: null, lastActivityAt: null });
    lease.release();
  });

  it("removes exactly the matched row when the activity clock reaches its expiry after revalidation, and writes nothing on a reversed clock", async () => {
    const f = await fixture(), a = await f.agent("agent-a");
    const { opened } = await f.open(a.presented);
    const minted = await f.built.mint("api", a.presented, null, {}, { kind: "active", secret: opened!.secret });
    const lease = (minted as { coordination: CoordinationLease }).coordination;
    f.clock.now = NOW + 10;
    // A reversed sample: earlier than the row's creation, so nothing is written.
    const reversed = f.trap(NOW - 1);
    await expect(lease.activity()).rejects.toMatchObject({ category: "unauthenticated", reason: "coordination_session_not_live" });
    reversed.restore();
    expect(await f.row(opened!.sessionId)).toMatchObject({ firstUsedAt: null, expiresAt: NOW + FIRST_USE_MS });
    expect(f.expired).toEqual([]);
    // A sample at the expiry after a phase that still saw the row live: exactly that row is removed, the use refused.
    const edge = f.trap(NOW + FIRST_USE_MS);
    await expect(lease.activity()).rejects.toMatchObject({ category: "unauthenticated", reason: "coordination_session_not_live" });
    edge.restore();
    expect(f.expired).toEqual([{ id: opened!.sessionId, now: NOW + FIRST_USE_MS }]);
    expect(await f.row(opened!.sessionId)).toBeNull();
    // Nothing revives it.
    f.clock.now = NOW + 20;
    await expect(lease.activity()).rejects.toMatchObject({ category: "unauthenticated" });
    expect(await f.row(opened!.sessionId)).toBeNull();
    lease.release();
  });

  it("refuses activity under an unreadable clock without writing", async () => {
    const f = await fixture(), a = await f.agent("agent-a");
    const { opened } = await f.open(a.presented);
    const minted = await f.built.mint("api", a.presented, null, {}, { kind: "active", secret: opened!.secret });
    const lease = (minted as { coordination: CoordinationLease }).coordination;
    const broken = f.trap(Number.NaN);
    await expect(lease.activity()).rejects.toMatchObject({ category: "unauthenticated", reason: "coordination_unavailable" });
    broken.restore();
    expect(await f.row(opened!.sessionId)).toMatchObject({ firstUsedAt: null, lastActivityAt: null });
    expect(f.expired).toEqual([]);
    lease.release();
  });

  it("pins a close of a still-open row until release, but not a repeat close of its receipt", async () => {
    const f = await fixture(), a = await f.agent("agent-a");
    const { opened } = await f.open(a.presented);
    const tickets = observeTickets();
    const closing = await f.built.mint("api", a.presented, null, {}, { kind: "close", secret: opened!.secret });
    expect(closing).toMatchObject({ ok: true, coordination: { sessionId: opened!.sessionId, generation: 1, operatorBinding: null } });
    const context = (closing as { context: AuthenticationContext }).context;
    const lease = (closing as { coordination: CoordinationLease }).coordination;
    expect(tickets[0]!.pins).toEqual([opened!.sessionId]);
    // A close context is never an ordinary one: no qualifying use, and its revalidation is the close purpose alone.
    await lease.activity();
    expect((await f.release("coordination.close", context)).commits).toEqual([{ sessionId: opened!.sessionId, closedAt: iso(NOW) }]);
    lease.release();
    expect(tickets[0]!.releases).toBe(1);
    const repeat = await f.built.mint("api", a.presented, null, {}, { kind: "close", secret: opened!.secret });
    expect(repeat).toMatchObject({ ok: true });
    expect(tickets[1]!.pins).toEqual([]);
    (repeat as { coordination: CoordinationLease }).coordination.release();
    expect(await f.row(opened!.sessionId)).toMatchObject({ closedAt: NOW, firstUsedAt: null });
  });

  it("releases the ticket of every refused presented mint and keeps the lease of a successful one", async () => {
    const f = await fixture(), a = await f.agent("agent-a"), b = await f.agent("agent-b");
    const { opened } = await f.open(a.presented);
    const tickets = observeTickets();
    const wrong = `wcs_${opened!.sessionId}_${"0".repeat(64)}`;
    expect(await f.built.mint("api", a.presented, null, {}, { kind: "active", secret: wrong })).toMatchObject(refusal("invalid_coordination_session"));
    // Another account cannot use the session.
    expect(await f.built.mint("api", b.presented, null, {}, { kind: "active", secret: opened!.secret })).toMatchObject(refusal("invalid_coordination_session"));
    // A session opened on the API is not the MCP listener's.
    expect(await f.built.mint("mcp", a.presented, null, {}, { kind: "active", secret: opened!.secret })).toMatchObject(refusal("invalid_coordination_session"));
    f.state.controller = false;
    expect(await f.built.mint("api", a.presented, null, {}, { kind: "active", secret: opened!.secret })).toMatchObject(refusal("listener_closed"));
    f.state.controller = true;
    expect(tickets.map(ticket => [ticket.pins.length, ticket.releases])).toEqual([[0, 1], [0, 1], [0, 1], [0, 1]]);
    const kept = await f.built.mint("api", a.presented, null, {}, { kind: "active", secret: opened!.secret });
    expect(kept).toMatchObject({ ok: true });
    expect(tickets[4]).toEqual({ pins: [opened!.sessionId], initialized: [], releases: 0 });
    (kept as { coordination: CoordinationLease }).coordination.release();
    expect(tickets[4]!.releases).toBe(1);
  });

  it("refuses malformed presentations, worker presentations and stray operator bindings before any ticket", async () => {
    const f = await fixture(), a = await f.agent("agent-a");
    const tickets = observeTickets();
    expect(await f.built.mint("worker", a.presented, null, {}, { kind: "open" })).toMatchObject(refusal("coordination_listener_excluded"));
    expect(await f.built.mint("api", a.presented, null, {}, { kind: "active", secret: "nope" })).toMatchObject(refusal("invalid_coordination_presentation"));
    expect(await f.built.mint("api", a.presented, null, {}, { kind: "open", extra: 1 } as never)).toMatchObject(refusal("invalid_coordination_presentation"));
    expect(await f.built.mint("unix", none(), null, {}, { kind: "open" }, 7 as never)).toMatchObject(refusal("invalid_coordination_operator"));
    expect(await f.built.mint("unix", none(), null, {}, { kind: "open" }, "x".repeat(129))).toMatchObject(refusal("invalid_coordination_operator"));
    expect(tickets).toEqual([]);
    // Without a presentation an operator binding is refused and the mint is otherwise unchanged.
    expect(await f.built.mint("unix", none(), null, {}, undefined, "anything")).toMatchObject(refusal("unexpected_coordination_operator"));
    expect(await f.built.mint("api", a.presented, null, {})).toMatchObject({ ok: true });
    expect(await f.built.mint("api", a.presented, null, {})).not.toHaveProperty("coordination");
    expect(tickets).toEqual([]);
  });

  it("touches no coordination storage at composition, for an unbound mint, or offline", async () => {
    const f = await fixture(), a = await f.agent("agent-a");
    // The fixture's spy on the session port; nothing has asked for it yet.
    const ports = vi.mocked(f.store.coordinationSessions);
    ports.mockClear();
    const tickets = observeTickets();
    const built = buildOperationsRuntime(f.options);
    if (!built.supported) throw new Error("expected a supported runtime");
    expect(await built.mint("api", a.presented, null, {})).toMatchObject({ ok: true });
    expect(await built.mintOffline(() => true, {})).toMatchObject({ ok: true });
    expect(ports).not.toHaveBeenCalled();
    expect(tickets).toEqual([]);
    // The coordination operations are registered, and excluded from the worker and offline listeners.
    expect(["coordination.open", "coordination.renew", "coordination.close"].every(id => built.registry.get(id) !== undefined)).toBe(true);
    expect(built.registry.idsOn("worker").some(id => id.startsWith("coordination."))).toBe(false);
    expect(built.registry.idsOn("offline").some(id => id.startsWith("coordination."))).toBe(false);
  });
});

describe("unix operator binding", () => {
  it("returns the binding on a fresh open and requires exactly it on bound requests", async () => {
    const f = await fixture();
    const { installationId, policyGeneration } = await f.policy();
    const binding = `${installationId}.better-auth.${policyGeneration}`;
    expect(await f.built.mint("unix", none(), null, {}, { kind: "open" }, binding)).toMatchObject(refusal("unexpected_coordination_operator"));
    const first = await f.open(none(), "unix");
    expect(first.minted).toMatchObject({ ok: true, coordination: { sessionId: null, operatorBinding: binding } });
    const { secret, sessionId } = first.opened!;
    for (const supplied of [undefined, `${installationId}.token.${policyGeneration}`, `${installationId}.better-auth.${policyGeneration + 1}`, `${binding} `]) {
      expect(await f.built.mint("unix", none(), null, {}, { kind: "active", secret }, supplied)).toMatchObject(refusal("coordination_operator_mismatch"));
    }
    const minted = await f.built.mint("unix", none(), null, {}, { kind: "active", secret }, binding);
    expect(minted).toMatchObject({ ok: true, coordination: { sessionId, generation: 1, operatorBinding: binding } });
    (minted as { coordination: CoordinationLease }).coordination.release();
    // Never on another listener, with or without a session.
    const a = await f.agent("agent-a");
    expect(await f.built.mint("api", a.presented, null, {}, { kind: "open" }, binding)).toMatchObject(refusal("unexpected_coordination_operator"));
    expect(await f.built.mint("mcp", a.presented, null, {}, { kind: "open" }, binding)).toMatchObject(refusal("unexpected_coordination_operator"));
  });

  it("compares the binding with the admitted policy before a wrongly bound presentation can clean up its row", async () => {
    const f = await fixture();
    const { installationId, policyGeneration } = await f.policy();
    const binding = `${installationId}.better-auth.${policyGeneration}`;
    const { opened } = await f.open(none(), "unix");
    f.clock.now = NOW + FIRST_USE_MS;
    const wrong = `${installationId}.better-auth.${policyGeneration + 1}`;
    expect(await f.built.mint("unix", none(), null, {}, { kind: "active", secret: opened!.secret }, wrong)).toMatchObject(refusal("coordination_operator_mismatch"));
    expect(await f.row(opened!.sessionId)).not.toBeNull();
    expect(await f.built.mint("unix", none(), null, {}, { kind: "active", secret: opened!.secret }, binding)).toMatchObject(refusal("coordination_session_not_live"));
    expect(await f.row(opened!.sessionId)).toBeNull();
  });
});

describe("MCP initialize", () => {
  it("asks the ticket's initialize for the authenticated account after authentication, and refuses with bounded retry guidance", async () => {
    const f = await fixture(), a = await f.agent("agent-a");
    const decisions = [{ allowed: false, scope: "rate", retryAfterSeconds: 7 }, { allowed: false, scope: "credential", retryAfterSeconds: 60 },
      { allowed: false, scope: "global", retryAfterSeconds: 1e9 }, { allowed: "maybe" }];
    const tickets = observeTickets(() => decisions.shift());
    expect(await f.built.mint("mcp", a.presented, null, {}, { kind: "open" })).toEqual({ ok: false, retryAfterSeconds: 7,
      error: expect.objectContaining({ category: "busy", reason: "coordination_initialize_rate", retry: "retry" }) });
    expect(await f.built.mint("mcp", a.presented, null, {}, { kind: "open" })).toEqual({ ok: false, retryAfterSeconds: 60,
      error: expect.objectContaining({ category: "busy", reason: "coordination_capacity" }) });
    expect(await f.built.mint("mcp", a.presented, null, {}, { kind: "open" })).toEqual({ ok: false, retryAfterSeconds: COORDINATION_RETRY_AFTER_LIMIT,
      error: expect.objectContaining({ category: "busy", reason: "coordination_capacity" }) });
    expect(await f.built.mint("mcp", a.presented, null, {}, { kind: "open" })).toEqual({ ok: false,
      error: expect.objectContaining({ category: "internal", reason: "coordination_budget_failed" }) });
    // A failed credential never reaches initialize.
    expect(await f.built.mint("mcp", presentedBearer(token("wts")), null, {}, { kind: "open" })).toMatchObject(refusal("invalid_credential"));
    expect(tickets.map(ticket => [ticket.initialized, ticket.releases])).toEqual([[["agent-a"], 1], [["agent-a"], 1], [["agent-a"], 1], [["agent-a"], 1], [[], 1]]);
  });

  it("rate-limits real initializes of one account and opens on the MCP listener while admitted", async () => {
    const f = await fixture(), a = await f.agent("agent-a"), b = await f.agent("agent-b");
    const tickets = observeTickets();
    const first = await f.open(a.presented, "mcp");
    expect(first.opened?.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(tickets[0]).toEqual({ initialized: ["agent-a"], pins: [], releases: 1 });
    // Burst 8 per account: every admitted attempt is charged, even when released unused.
    for (let attempt = 1; attempt < 8; attempt += 1) {
      const minted = await f.built.mint("mcp", a.presented, null, {}, { kind: "open" });
      expect(minted).toMatchObject({ ok: true });
      (minted as { coordination: CoordinationLease }).coordination.release();
    }
    const limited = await f.built.mint("mcp", a.presented, null, {}, { kind: "open" });
    expect(limited).toMatchObject(refusal("coordination_initialize_rate", "busy"));
    expect((limited as { retryAfterSeconds?: number }).retryAfterSeconds).toBeGreaterThanOrEqual(1);
    // Another account is the control.
    expect((await f.open(b.presented, "mcp")).opened).not.toBeNull();
    // An MCP active presentation never initializes.
    const active = await f.built.mint("mcp", a.presented, null, {}, { kind: "active", secret: first.opened!.secret });
    expect(active).toMatchObject({ ok: true, coordination: { sessionId: first.opened!.sessionId } });
    expect(tickets.at(-1)!.initialized).toEqual([]);
    (active as { coordination: CoordinationLease }).coordination.release();
  });
});

describe("revocation in the shared budget", () => {
  it("gives a replacement credential its owner's slots after revocation, keeps pinned accepted work counted, and leaves a control account alone", async () => {
    const f = await fixture(), a = await f.agent("agent-a"), b = await f.agent("agent-b");
    const control = await f.open(b.presented);
    const old: Array<{ sessionId: string; secret: string }> = [];
    for (let index = 0; index < 16; index += 1) {
      f.clock.now = NOW + index;
      const { opened } = await f.open(a.presented);
      old.push({ sessionId: opened!.sessionId, secret: opened!.secret });
    }
    const full = await f.open(a.presented);
    expect(full.opened).toBeNull();
    expect(full.refusal).toMatchObject({ category: "busy", reason: "coordination_capacity" });
    // Accepted work on one of the old sessions is still running: its lease pins the row.
    const working = await f.built.mint("api", a.presented, null, {}, { kind: "active", secret: old[0]!.secret });
    expect(working).toMatchObject({ ok: true });
    await f.store.admission.run(() => f.store.revokeCredential(a.credentialId, iso(f.clock.now), "fixture"));
    // The revoked token itself no longer authenticates, so it cannot renew or use its sessions.
    expect(await f.built.mint("api", a.presented, null, {}, { kind: "active", secret: old[1]!.secret })).toMatchObject(refusal("invalid_credential"));
    const replacement = await f.agent("agent-a");
    const regained: string[] = [];
    for (let index = 0; index < 16; index += 1) {
      const { opened, refusal: refused } = await f.open(replacement.presented);
      if (opened) regained.push(opened.sessionId);
      else expect(refused).toMatchObject({ category: "busy", reason: "coordination_capacity" });
    }
    // Every old row was invalidated; the pinned one still holds its owner's slot until its work settles.
    expect(regained).toHaveLength(15);
    for (const { sessionId } of old) expect(await f.row(sessionId)).toBeNull();
    (working as { coordination: CoordinationLease }).coordination.release();
    expect((await f.open(replacement.presented)).opened).not.toBeNull();
    // The control account's session and room are untouched.
    expect(await f.row(control.opened!.sessionId)).toMatchObject({ accountId: "agent-b", closedAt: null });
    expect((await f.open(b.presented)).opened).not.toBeNull();
  });

  it("keeps every slot when a credential read fails transiently, and frees them once the revocation is readable", async () => {
    const f = await fixture();
    // Taken by the revocation callbacks on their first read; the verifiers kept the store's reader from composition.
    const readable = f.store.machineCredentialReader();
    const failing = { on: false };
    vi.spyOn(f.store, "machineCredentialReader").mockReturnValue({ credential: (id: string) => {
      if (failing.on) throw new Error("SQLITE_BUSY");
      return readable.credential(id);
    } } as ReturnType<SqliteStateStore["machineCredentialReader"]>);
    const a = await f.agent("agent-a");
    for (let index = 0; index < 16; index += 1) {
      f.clock.now = NOW + index;
      expect((await f.open(a.presented)).opened).not.toBeNull();
    }
    await f.store.admission.run(() => f.store.revokeCredential(a.credentialId, iso(f.clock.now), "fixture"));
    const replacement = await f.agent("agent-a");
    failing.on = true;
    expect((await f.open(replacement.presented)).refusal).toMatchObject({ category: "busy", reason: "coordination_capacity" });
    failing.on = false;
    expect((await f.open(replacement.presented)).opened).not.toBeNull();
  });
});

const noop = () => undefined;

describe("legacy MCP sessions in the shared budget under real admission", () => {
  const capacity = { allowed: false, scope: "credential", retryAfterSeconds: 60 };
  type Decision = CoordinationLegacyDecision;
  /** The store's machine reader as the revocation callbacks take it on first use, recording every ID and failing on demand. */
  function observeReads(store: SqliteStateStore) {
    const readable = store.machineCredentialReader();
    const reads: string[] = [];
    const failing = { on: false };
    vi.spyOn(store, "machineCredentialReader").mockReturnValue({ credential: (id: string) => {
      reads.push(id);
      if (failing.on) throw new Error("SQLITE_BUSY");
      return readable.credential(id);
    } } as ReturnType<SqliteStateStore["machineCredentialReader"]>);
    return { reads, failing };
  }
  /** One legacy admission inside core admission, ten seconds after the previous one so the initialize limiter never refuses. */
  function legacyOf(f: Awaited<ReturnType<typeof fixture>>) {
    return (accountId: string | null, credentialId: string, onRevoked: () => void, principalId?: string | null): Promise<Decision> => {
      f.clock.now += 10_000;
      return f.store.admission.run(() => f.built.legacyCoordination(accountId, credentialId, onRevoked, principalId));
    };
  }
  const releaseOf = (decision: Decision): (() => void) => {
    if (!decision.allowed) throw new Error(`legacy lease refused: ${decision.scope}`);
    return decision.release;
  };

  it("drains a revoked token-scoped credential that counts against the installation, holds its slot until release, and never looks up installation or open identities", async () => {
    const f = await fixture();
    const observed = observeReads(f.store);
    const scoped = await f.agent("agent-scoped");
    // A real machine credential whose ID an installation lease carries: it must still never be looked up.
    const lost = await f.agent("agent-lost");
    const legacy = legacyOf(f);
    const signals = new Map<string, number>();
    const signal = (name: string) => () => { signals.set(name, (signals.get(name) ?? 0) + 1); };
    // Token mode, scoped credential: the installation's allowance, its own verified machine principal.
    const scopedRelease = releaseOf(await legacy(null, scoped.credentialId, signal("scoped"), "agent-scoped"));
    // An installation token, the open mode's anonymous identity and the pre-mode secret: no machine principal.
    const quiet = [lost.credentialId, "installation-credential", "anonymous-credential", "legacy-installation-secret"];
    for (const credentialId of quiet) releaseOf(await legacy(null, credentialId, signal(credentialId), null));
    for (let index = 0; index < 32 - 1 - quiet.length; index += 1) releaseOf(await legacy(null, "installation-credential", signal("filler")));
    expect(await legacy(null, "installation-credential", signal("probe"))).toEqual(capacity);
    await f.store.admission.run(() => {
      f.store.revokeCredential(scoped.credentialId, iso(f.clock.now), "fixture");
      f.store.revokeCredential(lost.credentialId, iso(f.clock.now), "fixture");
    });
    // A transient read failure frees nothing and signals nothing.
    observed.failing.on = true;
    expect(await legacy(null, "installation-credential", signal("probe"))).toEqual(capacity);
    expect(signals.size).toBe(0);
    observed.failing.on = false;
    // Proven revocation: signalled once, its slot held until its own release.
    expect(await legacy(null, "installation-credential", signal("probe"))).toEqual(capacity);
    expect(await legacy(null, "installation-credential", signal("probe"))).toEqual(capacity);
    expect([...signals]).toEqual([["scoped", 1]]);
    expect(new Set(observed.reads)).toEqual(new Set([scoped.credentialId]));
    scopedRelease();
    releaseOf(await legacy(null, "installation-credential", signal("successor")));
    expect(await legacy(null, "installation-credential", signal("probe"))).toEqual(capacity);
    expect([...signals]).toEqual([["scoped", 1]]);
  });

  it("drains a better-auth account's revoked credential and disabled principal, gives the replacement a slot only after release, and leaves a control account alone", async () => {
    const f = await fixture();
    const observed = observeReads(f.store);
    const a = await f.agent("agent-a"), c = await f.agent("agent-c"), d = await f.agent("agent-d");
    const legacy = legacyOf(f);
    let signalsA = 0, signalsC = 0, signalsD = 0;
    const old: Array<() => void> = [];
    for (let index = 0; index < 32; index += 1) old.push(releaseOf(await legacy("agent-a", a.credentialId, () => { signalsA += 1; })));
    const control = releaseOf(await legacy("agent-c", c.credentialId, () => { signalsC += 1; }));
    const disabled = releaseOf(await legacy("agent-d", d.credentialId, () => { signalsD += 1; }, "agent-d"));
    await f.store.admission.run(() => {
      f.store.revokeCredential(a.credentialId, iso(f.clock.now), "fixture");
      f.store.savePrincipal({ id: "agent-d", kind: "agent", status: "revoked" }, "fixture");
    });
    const replacement = await f.agent("agent-a");
    // Every old lease is signalled once and still counted while it drains.
    expect(await legacy("agent-a", replacement.credentialId, noop)).toEqual(capacity);
    expect([signalsA, signalsD, signalsC]).toEqual([32, 1, 0]);
    expect(await legacy("agent-a", replacement.credentialId, noop)).toEqual(capacity);
    old.pop()!();
    const successor = releaseOf(await legacy("agent-a", replacement.credentialId, noop));
    expect(await legacy("agent-a", replacement.credentialId, noop)).toEqual(capacity);
    expect([signalsA, signalsD, signalsC]).toEqual([32, 1, 0]);
    // The control account keeps its lease and its room; its credential was read and found current.
    expect(observed.reads).toContain(c.credentialId);
    releaseOf(await legacy("agent-c", c.credentialId, noop));
    expect(signalsC).toBe(0);
    for (const release of [...old, successor, control, disabled]) release();
  });
});

describe("provider sessions", () => {
  it("stages a provider session only for a presentation the boundary will parse", async () => {
    const f = await fixture();
    const stage = vi.spyOn(ProviderSessionVerifier.prototype, "stage");
    const built = buildOperationsRuntime({ ...f.options,
      eligibility: { controllerEligible: () => true, providerSessionEligible: () => true },
      provider: { providerId: "better-auth", reader: { currentSession: () => null }, isSessionAuthorityEligible: () => true,
        resolveRequest: () => ({ result: Promise.resolve(null), settled: Promise.resolve() }) } as unknown as OperationsRuntimeOptions["provider"] });
    if (!built.supported) throw new Error("expected a supported runtime");
    const cookie: PresentedCredentials = { ...none(), browserHeaders: true, providerSession: { secret: "synthetic-cookie" } };
    const resolved = { providerId: "better-auth", sessionId: "session-1", subject: "subject-1", createdAt: iso(NOW - 1000), expiresAt: iso(NOW + 60_000),
      authentication: { method: "password", factors: 1 } } as never;
    expect(await built.mint("api", cookie, resolved, {}, { kind: "active", secret: "not-a-session" })).toMatchObject(refusal("invalid_coordination_presentation"));
    expect(await built.mint("api", cookie, resolved, {}, { kind: "close" } as never)).toMatchObject(refusal("invalid_coordination_presentation"));
    expect(stage).not.toHaveBeenCalled();
    // A well-formed presentation is staged once and consumed by the boundary's single verify (here a missing session).
    expect(await built.mint("api", cookie, resolved, {}, { kind: "open" })).toMatchObject(refusal("invalid_credential"));
    expect(stage).toHaveBeenCalledTimes(1);
  });
});

describe("coordination diagnostics (D1c-3)", () => {
  const empty = { slots: 0, live: 0, unused: 0, pending: 0, legacy: 0, draining: 0, largestOwnerSlots: 0, oldestUnusedSeconds: null };
  const bounds = { limit: COORDINATION_LIMITS.mcpGlobal, ownerLimit: COORDINATION_LIMITS.mcpOwner, firstUseSeconds: COORDINATION_FIRST_USE_MS / 1000 };

  it("takes the budget on its first read, before any mint, and observes live rows stored before a restart", async () => {
    const f = await fixture(), a = await f.agent("agent-a");
    const ports = vi.mocked(f.store.coordinationSessions);
    ports.mockClear();
    expect(await f.built.coordinationDiagnostics()).toMatchObject({ ...empty, ...bounds, observedAt: iso(NOW) });
    expect(ports).toHaveBeenCalledTimes(1);
    const { opened } = await f.open(a.presented, "mcp");
    f.clock.now = NOW + 30_000;
    expect(await f.built.coordinationDiagnostics()).toMatchObject({ ...bounds, slots: 1, live: 1, unused: 1, pending: 0, legacy: 0, draining: 0,
      largestOwnerSlots: 1, oldestUnusedSeconds: 30, observedAt: iso(NOW + 30_000) });
    // Requests and reads share the one budget taken by the first read.
    expect(ports).toHaveBeenCalledTimes(1);

    f.clock.now = NOW + 45_000;
    const restarted = await f.restart();
    // Before any request to the new controller: the stored live row, read under strict admission.
    expect(await restarted.built.coordinationDiagnostics()).toMatchObject({ ...bounds, slots: 1, live: 1, unused: 1, pending: 0, legacy: 0,
      largestOwnerSlots: 1, oldestUnusedSeconds: 45, observedAt: iso(NOW + 45_000) });
    expect(await restarted.store.admission.run(() => restarted.store.coordinationSessions().read(opened!.sessionId))).toMatchObject({ closedAt: null });
  });

  it("counts reservations, pins and legacy leases, and observes without callbacks, limiter charges, expiry or invalidation", async () => {
    const f = await fixture();
    // Every revocation read goes through this reader, taken on the first admission.
    const readable = f.store.machineCredentialReader();
    const reads: string[] = [];
    vi.spyOn(f.store, "machineCredentialReader").mockReturnValue({ credential: (id: string) => { reads.push(id); return readable.credential(id); } } as
      ReturnType<SqliteStateStore["machineCredentialReader"]>);
    const a = await f.agent("agent-a"), b = await f.agent("agent-b");
    const { opened } = await f.open(a.presented, "mcp");
    // agent-b's initialize is admitted and reserved, its row not yet created.
    const pending = await f.built.mint("mcp", b.presented, null, {}, { kind: "open" });
    expect(pending).toMatchObject({ ok: true });
    // Accepted work on agent-a's row pins it; the pin and the live row are one slot.
    const working = await f.built.mint("mcp", a.presented, null, {}, { kind: "active", secret: opened!.secret });
    expect(working).toMatchObject({ ok: true });
    const legacy = await f.store.admission.run(() => f.built.legacyCoordination(null, "installation-credential", noop, null));
    if (!legacy.allowed) throw new Error("legacy lease refused");

    const first = await f.built.coordinationDiagnostics();
    expect(first).toMatchObject({ ...bounds, slots: 3, live: 1, unused: 1, pending: 1, legacy: 1, draining: 0, largestOwnerSlots: 1, oldestUnusedSeconds: 0 });
    // A read changes nothing a second read could see, the limiter's and attempt aggregates included.
    expect(await f.built.coordinationDiagnostics()).toEqual(first);

    // A revoked credential's row stays stored and counted: only an admission may invalidate it.
    await f.store.admission.run(() => f.store.revokeCredential(a.credentialId, iso(f.clock.now), "fixture"));
    const asked = reads.length;
    expect(await f.built.coordinationDiagnostics()).toMatchObject({ slots: 3, live: 1, unused: 1 });
    expect(reads.length).toBe(asked);
    expect(await f.row(opened!.sessionId)).toMatchObject({ closedAt: null });

    // Past first use the row is no longer live, but its pin keeps the slot while the work drains; nothing is expired.
    f.clock.now = NOW + COORDINATION_FIRST_USE_MS + 1000;
    expect(await f.built.coordinationDiagnostics()).toMatchObject({ slots: 3, live: 0, unused: 0, pending: 1, legacy: 1, draining: 1, oldestUnusedSeconds: null });
    (working as { coordination: CoordinationLease }).coordination.release();
    (pending as { coordination: CoordinationLease }).coordination.release();
    legacy.release();
    expect(await f.built.coordinationDiagnostics()).toMatchObject({ ...empty, ...bounds });
    expect(reads.length).toBe(asked);
    expect(f.expired).toEqual([]);
    expect(await f.row(opened!.sessionId)).not.toBeNull();
  });

  it("answers null in maintenance, past its admission bound, after the store closes and for a failed or malformed budget answer, and never rejects", async () => {
    const f = await fixture();
    f.state.controller = false;
    expect(await f.built.coordinationDiagnostics()).toBeNull();
    f.state.controller = true;
    expect(await f.built.coordinationDiagnostics()).toMatchObject(empty);

    // A provider holds the connection: the read waits no longer than its own bound.
    const storage = f.store.authenticationProviderStorage();
    let entered!: () => void, leave!: () => void;
    const inside = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<void>(resolve => { leave = resolve; });
    const borrowed = storage.borrow(async () => { entered(); await held; });
    await inside;
    const started = Date.now();
    expect(await f.built.coordinationDiagnostics()).toBeNull();
    expect(Date.now() - started).toBeLessThan(COORDINATION_DIAGNOSTICS_ADMISSION_MS + 2_000);
    expect(f.options.logs.controller).toHaveBeenCalledWith("operations.coordination_diagnostics_failed", {});
    leave();
    await borrowed;
    expect(await f.built.coordinationDiagnostics()).toMatchObject(empty);

    const read = vi.spyOn(CoordinationBudget.prototype, "diagnostics");
    read.mockImplementationOnce(() => { throw new Error("diagnostics failed"); });
    expect(await f.built.coordinationDiagnostics()).toBeNull();
    read.mockImplementationOnce(() => Promise.reject(new Error("asynchronous")) as never);
    expect(await f.built.coordinationDiagnostics()).toBeNull();
    read.mockImplementationOnce(() => 7 as never);
    expect(await f.built.coordinationDiagnostics()).toBeNull();
    read.mockRestore();

    // An unsupported runtime offers no read at all.
    expect(buildOperationsRuntime({ ...f.options, activeMode: "legacy" })).not.toHaveProperty("coordinationDiagnostics");

    stores.splice(stores.indexOf(f.store), 1);
    f.store.close();
    expect(await f.built.coordinationDiagnostics()).toBeNull();
  });

  it("answers a fresh copy of the budget's reading, null for a reading of any other shape, and the next reading again", async () => {
    const f = await fixture(), a = await f.agent("agent-a");
    await f.open(a.presented, "mcp");
    const diagnostics = CoordinationBudget.prototype.diagnostics;
    const read = vi.spyOn(CoordinationBudget.prototype, "diagnostics");
    let answered: McpCoordinationDiagnostics | undefined;
    read.mockImplementationOnce(function (this: CoordinationBudget) { const reading = diagnostics.call(this); answered = reading; return reading; });
    const fresh = await f.built.coordinationDiagnostics();
    expect(fresh).toEqual(answered);
    expect(fresh).toMatchObject({ ...bounds, slots: 1, live: 1, unused: 1, largestOwnerSlots: 1 });
    expect(fresh).not.toBe(answered);
    expect(fresh!.limiter).not.toBe(answered!.limiter);
    expect(fresh!.attempts).not.toBe(answered!.attempts);

    const real = fresh!;
    let getterReads = 0;
    const throwing = Object.defineProperty({ ...real }, "live", { enumerable: true, get: () => { getterReads += 1; throw new Error("getter-sentinel"); } });
    const malformed: unknown[] = [
      { ...real, credentialId: "credential-sentinel" },
      { ...real, toJSON: () => ({ sentinel: "tojson-sentinel" }) },
      { ...real, slots: real.slots + 1 },
      { ...real, largestOwnerSlots: real.slots + 1 },
      { ...real, unused: real.live + 1 },
      { ...real, oldestUnusedSeconds: null },
      { ...real, observedAt: "2026-12-20T12:00:00Z" },
      { ...real, limit: 0 },
      { ...real, attempts: { ...real.attempts, admitted: -1 } },
      { ...real, limiter: { ...real.limiter, trackedOwners: real.limiter.maxOwners + 1 } },
      { ...real, limiter: { ...real.limiter, accountId: "account-sentinel" } },
      { ...real, attempts: null },
      throwing,
      [real],
    ];
    for (const answer of malformed) {
      read.mockImplementationOnce(() => answer as never);
      expect(await f.built.coordinationDiagnostics()).toBeNull();
    }
    expect(getterReads).toBe(0);
    expect(read).toHaveBeenCalledTimes(malformed.length + 1);
    read.mockRestore();
    // A malformed reading is not remembered: the next one is read and answered again.
    expect(await f.built.coordinationDiagnostics()).toMatchObject({ ...bounds, slots: 1, live: 1, unused: 1 });
  });

  it("joins an admitted caller and takes a fresh admission inside idle, so a provider queued behind the caller never deadlocks the read", async () => {
    const f = await fixture();
    const storage = f.store.authenticationProviderStorage();
    let provider: Promise<unknown> = Promise.resolve();
    // The owner socket's handler may run inside an admitted operation: the read joins it instead of queueing behind the provider.
    const joined = await f.store.admission.run(async () => {
      provider = f.store.admission.outside(() => storage.borrow(async () => undefined));
      return await f.built.coordinationDiagnostics();
    });
    expect(joined).toMatchObject(empty);
    await provider;
    // The dashboard route reads inside admission.idle: the suspended caller releases admission, the provider runs, then the read.
    const idled = await f.store.admission.run(async () => {
      provider = f.store.admission.outside(() => storage.borrow(async () => undefined));
      return await f.store.admission.idle(() => f.built.coordinationDiagnostics());
    });
    expect(idled).toMatchObject(empty);
    await provider;
  });
});

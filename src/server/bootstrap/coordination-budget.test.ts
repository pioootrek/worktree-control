import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { COORDINATION_FIRST_USE_MS, COORDINATION_LIMITS } from "../infrastructure/sqlite/coordination-session-queries";
import { defaultMcpInitializeLimits, McpInitializeLimiter } from "../modules/mcp-sessions";
import {
  COORDINATION_BUDGET_FIRST_USE_SECONDS, COORDINATION_BUDGET_LIMITS, COORDINATION_BUDGET_RETRY_SECONDS, CoordinationBudget,
  CoordinationBudgetDiagnosticsUnavailable, CoordinationBudgetExhausted,
  type CoordinationBudgetDecision, type CoordinationBudgetPort, type CoordinationBudgetRow, type CoordinationTicket,
} from "./coordination-budget";

/*
 * The shared logical session budget (D1c-2) over an in-memory coordination
 * port with the store's liveness rule (open and `now < expiresAt`): a live
 * row survives a new budget, as a stored row survives a restart. Clocks are
 * manual. Unless a test checks the rate limit, the budget gets a limiter
 * large enough never to refuse, so the capacity bounds are exact.
 */
type Port = CoordinationBudgetPort;
type Row = CoordinationBudgetRow;
type Listener = "mcp" | "api" | "unix";

const T0 = Date.parse("2026-12-19T12:00:00.000Z");
const FIRST_USE_MS = 120_000;
const INSTALLATION = "b".repeat(64);
const CREDENTIAL = randomUUID();
const noop = () => undefined;
const full = (scope: "global" | "credential"): CoordinationBudgetDecision => ({ allowed: false, scope, retryAfterSeconds: 60 });

class FakeSessions {
  readonly rows = new Map<string, Row>();
  readonly invalidated: string[] = [];
  storeRoom = true;
  inventoryFails = false;
  capacityCalls = 0;
  inventoryCalls = 0;
  readonly port: Port = {
    policy: () => ({ installationId: INSTALLATION, policyGeneration: 0 }),
    read: id => this.copy(this.rows.get(id)),
    capacity: () => { this.capacityCalls += 1; return this.storeRoom; },
    create: row => {
      if (!this.storeRoom) throw new Error("store capacity");
      if (this.rows.has(row.id)) throw new Error("duplicate");
      this.rows.set(row.id, { ...row });
    },
    renew: row => ({ ...this.stored(row) }),
    use: (row, now) => this.write(row, stored => ({
      ...stored, firstUsedAt: stored.firstUsedAt ?? now, lastActivityAt: now, expiresAt: now + 3_600_000,
    })),
    close: (row, now) => this.write(row, stored => ({ ...stored, closedAt: now, retainUntil: now + 120_000 })),
    expire: row => { this.rows.delete(row.id); },
    activate: noop,
    sweep: () => 0,
    counts: () => ({ mcp: 0, other: 0 }),
    inventory: now => {
      this.inventoryCalls += 1;
      if (this.inventoryFails) throw new Error("disk detail /var/lib/secret account-a");
      return [...this.rows.values()].filter(row => row.closedAt === null && now < row.expiresAt).map(row => ({ ...row }));
    },
    invalidate: rows => {
      for (const row of rows) {
        if (!this.rows.delete(row.id)) throw new Error("stale_row");
        this.invalidated.push(row.id);
      }
    },
  };

  private copy(row: Row | undefined): Row | null { return row ? { ...row } : null; }
  private stored(row: Row): Row {
    const stored = this.rows.get(row.id);
    if (!stored) throw new Error("stale_row");
    return stored;
  }
  private write(row: Row, change: (stored: Row) => Row): Row {
    const next = change(this.stored(row));
    this.rows.set(row.id, next);
    return { ...next };
  }
}

/** A fresh row as the open operation builds it: the installation, an agent account, or the unix operator. */
function session(listener: Listener, accountId: string | null, at: number, credentialId = CREDENTIAL): Row {
  const operator = listener === "unix";
  const account = !operator && accountId !== null;
  return {
    id: randomUUID(), generation: 1, verifier: "a".repeat(64), installationId: INSTALLATION,
    mode: account ? "better-auth" : "token", policyGeneration: 0, listener,
    actorKind: operator ? "operator" : account ? "agent" : "installation",
    accountId: account ? accountId : null,
    path: operator ? "operator_unix" : account ? "agent_token" : "installation_token",
    credentialId: operator ? null : credentialId, credentialGeneration: operator ? null : 0,
    createdAt: at, firstUsedAt: null, lastActivityAt: null, expiresAt: at + FIRST_USE_MS, closedAt: null, retainUntil: null,
  };
}

const permissive = () => new McpInitializeLimiter({
  owner: { burst: 100_000, refillMs: 1 }, global: { burst: 100_000, refillMs: 1 }, maxOwners: 256,
});

function harness(options: { fake?: FakeSessions; limiter?: McpInitializeLimiter } = {}) {
  const fake = options.fake ?? new FakeSessions();
  const clock = { time: T0 };
  const revokedCredentials = new Set<string>();
  const hooks = {
    revoked: (row: Row): boolean => row.credentialId !== null && revokedCredentials.has(row.credentialId),
  };
  const budget = new CoordinationBudget(fake.port, () => clock.time, row => hooks.revoked(row), options.limiter ?? permissive());
  return { fake, clock, budget, hooks, revokedCredentials };
}
type Harness = ReturnType<typeof harness>;

/** A new MCP initialize and, when admitted, its durable row through the ticket store. */
function openMcp(h: Harness, accountId: string | null, credentialId = CREDENTIAL): {
  decision: CoordinationBudgetDecision; ticket?: CoordinationTicket; row?: Row;
} {
  const ticket = h.budget.request();
  const decision = ticket.initialize(accountId);
  if (!decision.allowed) {
    ticket.release();
    return { decision };
  }
  const row = session("mcp", accountId, h.clock.time, credentialId);
  expect(ticket.store.capacity(row, h.clock.time)).toBe(true);
  ticket.store.create(row, h.clock.time);
  return { decision, ticket, row };
}
/** `count` live durable MCP rows whose tickets have settled. */
function durable(h: Harness, accountId: string | null, count: number, credentialId = CREDENTIAL): Row[] {
  const rows: Row[] = [];
  for (let index = 0; index < count; index += 1) {
    const opened = openMcp(h, accountId, credentialId);
    expect(opened.decision).toEqual({ allowed: true });
    opened.ticket!.release();
    rows.push(opened.row!);
  }
  return rows;
}
/** A settled API or unix open of a fresh row. */
function openOther(h: Harness, listener: "api" | "unix", accountId: string | null): boolean {
  const ticket = h.budget.request();
  const row = session(listener, accountId, h.clock.time);
  const room = ticket.store.capacity(row, h.clock.time);
  if (room) ticket.store.create(row, h.clock.time);
  else expect(() => ticket.store.create(row, h.clock.time)).toThrow();
  ticket.release();
  return room;
}
/** `count` admitted initializes whose rows are not created; returns their releases. */
function reserve(h: Harness, accountId: string | null, count: number): Array<() => void> {
  const releases: Array<() => void> = [];
  for (let index = 0; index < count; index += 1) {
    const ticket = h.budget.request(), decision = ticket.initialize(accountId);
    if (!decision.allowed) throw new Error(`reservation ${index} refused: ${decision.scope}`);
    releases.push(() => ticket.release());
  }
  return releases;
}
/** Free MCP slots of an owner right now (the smaller of its own and the global remainder), and the refusal that ends them. */
function available(h: Harness, accountId: string | null) {
  const releases: Array<() => void> = [];
  let refusal: CoordinationBudgetDecision = { allowed: true };
  for (;;) {
    const ticket = h.budget.request(), decision = ticket.initialize(accountId);
    if (!decision.allowed) { ticket.release(); refusal = decision; break; }
    releases.push(() => ticket.release());
    if (releases.length > 64) throw new Error("budget is unbounded");
  }
  for (const release of releases) release();
  return { free: releases.length, refusal };
}

describe("coordination budget", () => {
  it("uses the store's live bounds for each pool and refuses capacity with a 60 s retry", () => {
    expect(COORDINATION_BUDGET_LIMITS).toEqual({
      mcp: { global: COORDINATION_LIMITS.mcpGlobal, owner: COORDINATION_LIMITS.mcpOwner },
      other: { global: COORDINATION_LIMITS.otherGlobal, owner: COORDINATION_LIMITS.otherOwner },
    });
    expect(COORDINATION_BUDGET_LIMITS).toEqual({ mcp: { global: 64, owner: 32 }, other: { global: 64, owner: 16 } });
    expect(COORDINATION_BUDGET_RETRY_SECONDS).toBe(60);
  });

  it("counts reservations and durable rows together at the exact owner and global bounds", () => {
    const h = harness();
    durable(h, null, 12);
    reserve(h, null, 20);
    expect(h.budget.request().initialize(null)).toEqual(full("credential"));
    // A second owner is not affected by the first owner's bound, up to the global bound, which is checked first.
    durable(h, "account-a", 16);
    reserve(h, "account-a", 16);
    expect(h.budget.request().initialize("account-a")).toEqual(full("global"));
    expect(h.budget.request().initialize("account-b")).toEqual(full("global"));
    // The API and unix pool is separate.
    expect(openOther(h, "unix", null)).toBe(true);
    expect(openOther(h, "api", "account-b")).toBe(true);
  });

  it("frees a reserved slot once, and the slot of a row when it is closed and its ticket settled", () => {
    const h = harness();
    const releases = reserve(h, null, 32);
    expect(h.budget.request().initialize(null)).toEqual(full("credential"));
    releases[0]!();
    releases[0]!(); // idempotent: frees one slot only
    const opened = openMcp(h, null);
    expect(opened.decision).toEqual({ allowed: true });
    expect(available(h, null)).toEqual({ free: 0, refusal: full("credential") });
    opened.ticket!.store.close(opened.row!, h.clock.time);
    expect(available(h, null).free).toBe(0);
    opened.ticket!.release();
    expect(available(h, null).free).toBe(1);
    reserve(h, null, 1);
    expect(h.budget.request().initialize(null)).toEqual(full("credential"));
  });

  it("counts a pending reservation until its row exists, then the row once", () => {
    const h = harness();
    reserve(h, null, 31);
    const ticket = h.budget.request();
    expect(ticket.initialize(null)).toEqual({ allowed: true });
    expect(available(h, null)).toEqual({ free: 0, refusal: full("credential") });
    // The ticket's own reservation does not refuse its own row.
    const row = session("mcp", null, h.clock.time);
    expect(ticket.store.capacity(row, h.clock.time)).toBe(true);
    ticket.store.create(row, h.clock.time);
    expect(h.fake.rows.has(row.id)).toBe(true);
    // Live and pinned: still one slot.
    expect(available(h, null).free).toBe(0);
    ticket.release();
    expect(available(h, null).free).toBe(0);
    // A reservation released without a row frees its slot.
    h.fake.port.close(row, h.clock.time);
    const second = h.budget.request();
    expect(second.initialize(null)).toEqual({ allowed: true });
    expect(available(h, null).free).toBe(0);
    second.release();
    expect(available(h, null).free).toBe(1);
  });

  it("never creates an MCP row without the ticket's own reservation", () => {
    const h = harness();
    const at = h.clock.time;
    const unreserved = h.budget.request();
    const row = session("mcp", null, at);
    expect(unreserved.store.capacity(row, at)).toBe(false);
    expect(() => unreserved.store.create(row, at)).toThrow(CoordinationBudgetExhausted);

    const other = h.budget.request();
    expect(other.initialize("account-a")).toEqual({ allowed: true });
    const foreign = session("mcp", "account-b", at);
    expect(other.store.capacity(foreign, at)).toBe(false);
    expect(() => other.store.create(foreign, at)).toThrow(CoordinationBudgetExhausted);
    expect(() => other.initialize("account-a")).toThrow(/already initialized/);

    const released = h.budget.request();
    expect(released.initialize(null)).toEqual({ allowed: true });
    released.release();
    released.release();
    expect(released.store.capacity(row, at)).toBe(false);
    expect(() => released.store.create(row, at)).toThrow(CoordinationBudgetExhausted);
    expect(() => released.initialize(null)).toThrow(/released/);
    expect(() => released.pin(row)).toThrow(/released/);

    const once = openMcp(h, null);
    const again = session("mcp", null, at);
    expect(once.ticket!.store.capacity(again, at)).toBe(false);
    expect(() => once.ticket!.store.create(again, at)).toThrow(CoordinationBudgetExhausted);

    expect([...h.fake.rows.keys()]).toEqual([once.row!.id]);
    expect(() => once.ticket!.store.activate("token", at)).toThrow();
    expect(() => once.ticket!.store.invalidate([once.row!])).toThrow();
    expect(h.fake.rows.has(once.row!.id)).toBe(true);
  });

  it("keeps the store's own bounds after the budget and the reservation after a failed create", () => {
    const h = harness();
    const ticket = h.budget.request();
    expect(ticket.initialize(null)).toEqual({ allowed: true });
    h.fake.storeRoom = false;
    const row = session("mcp", null, h.clock.time);
    expect(ticket.store.capacity(row, h.clock.time)).toBe(false);
    expect(() => ticket.store.create(row, h.clock.time)).toThrow("store capacity");
    expect(h.fake.rows.size).toBe(0);
    reserve(h, null, 31);
    expect(available(h, null).free).toBe(0);
    ticket.release();
    expect(available(h, null).free).toBe(1);
    expect(openOther(h, "unix", null)).toBe(false);
  });

  it("bounds API and unix bindings in their own pool, the operator as an owner of its own", () => {
    const h = harness();
    for (let index = 0; index < 16; index += 1) expect(openOther(h, "unix", null)).toBe(true);
    expect(openOther(h, "unix", null)).toBe(false);
    for (let index = 0; index < 16; index += 1) expect(openOther(h, "api", null)).toBe(true);
    expect(openOther(h, "api", null)).toBe(false);
    for (const account of ["account-a", "account-b"]) {
      for (let index = 0; index < 16; index += 1) expect(openOther(h, "api", account)).toBe(true);
    }
    // 64 in the pool: the global bound refuses a fresh owner.
    expect(openOther(h, "api", "account-c")).toBe(false);
    const refused = h.budget.request();
    expect(() => refused.store.create(session("api", "account-c", h.clock.time), h.clock.time)).toThrow(CoordinationBudgetExhausted);
    expect(h.fake.rows.size).toBe(64);
    // The MCP pool is untouched.
    expect(openMcp(h, "account-c").decision).toEqual({ allowed: true });
    expect(available(h, null).free).toBe(32);
  });

  it("serves keyed replays and bound requests at saturation without a capacity check or storage work", () => {
    const h = harness();
    for (let index = 0; index < 16; index += 1) expect(openOther(h, "unix", null)).toBe(true);
    const [row] = [...h.fake.rows.values()];
    const { capacityCalls, inventoryCalls } = h.fake;
    const ticket = h.budget.request();
    ticket.pin(row!);
    ticket.pin(row!);
    expect(ticket.store.read(row!.id)).toEqual(row);
    expect(ticket.store.use(row!, h.clock.time)).toMatchObject({ id: row!.id, firstUsedAt: h.clock.time });
    ticket.release();
    expect(h.fake.capacityCalls).toBe(capacityCalls);
    expect(h.fake.inventoryCalls).toBe(inventoryCalls);
    expect(openOther(h, "unix", null)).toBe(false);
  });

  it("deletes only revoked rows at admission, so the rotated owner regains its slots and a second owner keeps its own", () => {
    const h = harness();
    const old = randomUUID(), control = randomUUID(), replacement = randomUUID();
    const revoked = durable(h, "account-a", 32, old);
    const kept = durable(h, "account-b", 32, control);
    expect(h.budget.request().initialize("account-a")).toEqual(full("global"));
    h.revokedCredentials.add(old);
    const rotated = openMcp(h, "account-a", replacement);
    expect(rotated.decision).toEqual({ allowed: true });
    expect([...h.fake.invalidated].sort()).toEqual(revoked.map(row => row.id).sort());
    for (const row of kept) expect(h.fake.rows.has(row.id)).toBe(true);
    expect(h.budget.request().initialize("account-b")).toEqual(full("credential"));
    expect(available(h, "account-a").free).toBe(31);
    // Nothing more is deleted at later admissions.
    expect(h.fake.invalidated).toHaveLength(32);
  });

  it("keeps revoked, closed and expired rows counted while pinned, until their tickets settle", () => {
    const h = harness();
    const old = randomUUID();
    const pinned = [openMcp(h, "account-a", old), openMcp(h, "account-a", old), openMcp(h, "account-a", old)];
    const [revoked, closed, expired] = pinned.map(entry => entry.row!);
    h.fake.port.use(revoked!, T0);
    h.fake.port.use(closed!, T0);
    h.fake.port.close(closed!, T0);
    reserve(h, "account-a", 29);
    h.revokedCredentials.add(old);
    h.clock.time = expired!.expiresAt;
    expect(available(h, "account-a")).toEqual({ free: 0, refusal: full("credential") });
    expect(h.fake.invalidated).toEqual([revoked!.id]);
    pinned[0]!.ticket!.release();
    expect(available(h, "account-a").free).toBe(1);
    pinned[1]!.ticket!.release();
    expect(available(h, "account-a").free).toBe(2);
    pinned[2]!.ticket!.release();
    expect(available(h, "account-a").free).toBe(3);
  });

  it("counts a row pinned by several tickets once, until the last one settles", () => {
    const h = harness();
    const opened = openMcp(h, "account-a");
    opened.ticket!.release();
    const tickets: CoordinationTicket[] = [h.budget.request(), h.budget.request()];
    for (const ticket of tickets) ticket.pin(opened.row!);
    reserve(h, "account-a", 31);
    expect(available(h, "account-a").free).toBe(0);
    h.clock.time = opened.row!.expiresAt;
    expect(available(h, "account-a").free).toBe(0);
    tickets[0]!.release();
    expect(available(h, "account-a").free).toBe(0);
    tickets[1]!.release();
    expect(available(h, "account-a").free).toBe(1);
  });

  it("fails closed when a revocation check throws or answers no boolean", () => {
    const h = harness();
    const rows = durable(h, "account-a", 2);
    let calls = 0;
    h.hooks.revoked = () => {
      calls += 1;
      if (calls === 1) return true;
      throw new Error("provider detail that must not leak");
    };
    const ticket = h.budget.request();
    expect(() => ticket.initialize("account-a")).toThrow("Coordination budget could not verify a session credential.");
    expect(h.fake.invalidated).toEqual([]);
    for (const row of rows) expect(h.fake.rows.has(row.id)).toBe(true);
    const api = h.budget.request();
    expect(() => api.store.capacity(session("api", "account-a", h.clock.time), h.clock.time)).toThrow(/could not verify/);
    h.hooks.revoked = () => "yes" as unknown as boolean;
    expect(() => h.budget.request().initialize("account-a")).toThrow(/could not verify/);
    h.hooks.revoked = () => false;
    // The failed initialize reserved nothing.
    expect(available(h, "account-a").free).toBe(30);
    expect(h.fake.invalidated).toEqual([]);
  });

  it("counts live rows after a restart and frees them only at their expiry", () => {
    const first = harness();
    durable(first, null, 20);
    for (let index = 0; index < 16; index += 1) expect(openOther(first, "unix", null)).toBe(true);
    const restarted = harness({ fake: first.fake });
    expect(available(restarted, null).free).toBe(12);
    expect(openOther(restarted, "unix", null)).toBe(false);
    restarted.clock.time = T0 + FIRST_USE_MS - 1;
    expect(available(restarted, null).free).toBe(12);
    restarted.clock.time = T0 + FIRST_USE_MS;
    expect(available(restarted, null).free).toBe(32);
    expect(openOther(restarted, "unix", null)).toBe(true);
  });

  it("rate-limits initializes before admission work, charging attempts that capacity refuses", () => {
    const fake = new FakeSessions();
    for (let index = 0; index < 32; index += 1) {
      const row = session("mcp", null, T0);
      fake.rows.set(row.id, row);
    }
    const h = harness({ fake, limiter: new McpInitializeLimiter() });
    for (let index = 0; index < 8; index += 1) expect(h.budget.request().initialize(null)).toEqual(full("credential"));
    const inventoryCalls = fake.inventoryCalls;
    expect(h.budget.request().initialize(null)).toEqual({ allowed: false, scope: "rate", retryAfterSeconds: 10 });
    expect(fake.inventoryCalls).toBe(inventoryCalls);
    // Another owner's burst of 8 empties the global bucket of 16.
    for (let index = 0; index < 8; index += 1) expect(h.budget.request().initialize("account-a")).toEqual({ allowed: true });
    expect(h.budget.request().initialize("account-b")).toEqual({ allowed: false, scope: "rate", retryAfterSeconds: 5 });
    // After a refill, the capacity decision applies again.
    h.clock.time = T0 + 10_000;
    expect(h.budget.request().initialize(null)).toEqual(full("credential"));
  });

  it("keeps the state of each budget instance to itself", () => {
    const first = harness();
    reserve(first, null, 32);
    const second = harness();
    expect(available(first, null).free).toBe(0);
    expect(available(second, null).free).toBe(32);
  });
});

describe("coordination budget diagnostics", () => {
  const ATTEMPTS_NONE = { admitted: 0, rateRefused: 0, ownerRefused: 0, globalRefused: 0 };
  const PERMISSIVE = { ownerBurst: 100_000, ownerRefillMs: 1, globalBurst: 100_000, globalRefillMs: 1 };

  it("reports an empty pool with the store's first-use deadline, the actual limits and no attempts", () => {
    const h = harness({ limiter: new McpInitializeLimiter() });
    expect(COORDINATION_BUDGET_FIRST_USE_SECONDS * 1000).toBe(COORDINATION_FIRST_USE_MS);
    const { owner, global, maxOwners } = defaultMcpInitializeLimits;
    expect(h.budget.diagnostics()).toEqual({
      observedAt: new Date(T0).toISOString(),
      slots: 0, limit: 64, ownerLimit: 32, largestOwnerSlots: 0,
      pending: 0, live: 0, unused: 0, draining: 0, oldestUnusedSeconds: null, firstUseSeconds: 120,
      limiter: { trackedOwners: 0, maxOwners, ownerBurst: owner.burst, ownerRefillMs: owner.refillMs, globalBurst: global.burst, globalRefillMs: global.refillMs },
      attempts: ATTEMPTS_NONE,
    });
    expect(h.fake.inventoryCalls).toBe(1);
  });

  it("counts each MCP slot once by its holder, the largest owner across credentials, as admission does", () => {
    const h = harness();
    // Pending: three admitted initializes of the installation without rows.
    const reserved = reserve(h, null, 3);
    // Live: account-a holds six rows over two credentials, one of them used.
    const rowsA = [...durable(h, "account-a", 4, randomUUID()), ...durable(h, "account-a", 2, randomUUID())];
    h.fake.port.use(rowsA[0]!, T0);
    // And two of account-b.
    const pendingTickets = [h.budget.request(), h.budget.request()];
    for (const ticket of pendingTickets) expect(ticket.initialize("account-b")).toEqual({ allowed: true });
    // A live row held by its ticket counts once, as live.
    const heldLive = openMcp(h, null);
    // A closed row pinned by two tickets counts once, as draining.
    const drained = openMcp(h, null);
    const second = h.budget.request();
    second.pin(drained.row!);
    h.fake.port.close(drained.row!, T0);
    // API and unix bindings, live or draining, are outside the MCP pool.
    expect(openOther(h, "unix", null)).toBe(true);
    expect(openOther(h, "unix", null)).toBe(true);
    expect(openOther(h, "api", "account-a")).toBe(true);
    const apiTicket = h.budget.request();
    const apiRow = session("api", "account-a", T0);
    apiTicket.store.create(apiRow, T0);
    h.fake.port.close(apiRow, T0);

    h.clock.time = T0 + COORDINATION_FIRST_USE_MS - 1;
    expect(h.budget.diagnostics()).toEqual({
      observedAt: new Date(T0 + COORDINATION_FIRST_USE_MS - 1).toISOString(),
      slots: 13, limit: 64, ownerLimit: 32, largestOwnerSlots: 6,
      pending: 5, live: 7, unused: 6, draining: 1, oldestUnusedSeconds: 119, firstUseSeconds: 120,
      limiter: { trackedOwners: 2, maxOwners: 256, ...PERMISSIVE },
      // Thirteen initial decisions; the eight capacity and create rechecks and the API and unix opens count nothing.
      attempts: { ...ATTEMPTS_NONE, admitted: 13 },
    });
    // Admission counts the same slots: account-a has 6 of 32, the installation 5, the pool 13 of 64.
    expect(available(h, "account-a")).toEqual({ free: 26, refusal: full("credential") });
    expect(available(h, null)).toEqual({ free: 27, refusal: full("credential") });
    expect(h.budget.diagnostics().attempts).toEqual({ ...ATTEMPTS_NONE, admitted: 13 + 26 + 27, ownerRefused: 2 });

    // At the first-use deadline the unused rows expire; the held one is draining until its ticket settles.
    h.clock.time = T0 + COORDINATION_FIRST_USE_MS;
    expect(h.budget.diagnostics()).toMatchObject({
      slots: 8, largestOwnerSlots: 5, pending: 5, live: 1, unused: 0, draining: 2, oldestUnusedSeconds: null,
    });
    second.release();
    expect(h.budget.diagnostics()).toMatchObject({ slots: 8, draining: 2 });
    drained.ticket!.release();
    heldLive.ticket!.release();
    for (const ticket of pendingTickets) ticket.release();
    reserved[0]!();
    expect(h.budget.diagnostics()).toMatchObject({ slots: 3, largestOwnerSlots: 2, pending: 2, live: 1, unused: 0, draining: 0 });
    expect(available(h, null).free).toBe(30);
    apiTicket.release();
  });

  it("observes without admitting: no revocation check, deletion, limiter charge or clock mark", () => {
    const run = (observe: boolean) => {
      const h = harness({ limiter: new McpInitializeLimiter() });
      let revokedCalls = 0;
      const revoked = h.hooks.revoked;
      h.hooks.revoked = row => { revokedCalls += 1; return revoked(row); };
      const old = randomUUID();
      durable(h, "account-a", 2, old);
      reserve(h, null, 8); // the installation's burst of 8 is spent at T0
      h.revokedCredentials.add(old);
      if (observe) {
        const calls = { inventory: h.fake.inventoryCalls, revoked: revokedCalls };
        for (const at of [T0 + 50_000, T0 + 5_000, T0 + 50_000]) {
          h.clock.time = at;
          // The revoked rows stay counted until an admission deletes them.
          expect(h.budget.diagnostics()).toMatchObject({ slots: 10, live: 2, unused: 2, pending: 8, oldestUnusedSeconds: (at - T0) / 1000 });
        }
        expect(h.fake.inventoryCalls).toBe(calls.inventory + 3);
        expect(revokedCalls).toBe(calls.revoked);
        expect(h.fake.invalidated).toEqual([]);
        expect(h.fake.rows.size).toBe(2);
      }
      h.clock.time = T0 + 1_000;
      // Had a read moved the limiter's clock mark to T0 + 50 s, this would be admitted.
      const decisions = [h.budget.request().initialize(null), h.budget.request().initialize("account-b")];
      return { decisions, diagnostics: h.budget.diagnostics(), invalidated: h.fake.invalidated.length };
    };
    const observed = run(true);
    expect(observed).toEqual(run(false));
    expect(observed.decisions).toEqual([{ allowed: false, scope: "rate", retryAfterSeconds: 9 }, { allowed: true }]);
    expect(observed.invalidated).toBe(2);
    expect(observed.diagnostics).toMatchObject({
      slots: 9, live: 0, pending: 9, limiter: { trackedOwners: 2 }, attempts: { ...ATTEMPTS_NONE, admitted: 11, rateRefused: 1 },
    });
  });

  it("fails with a fixed error when the clock, the inventory or a row cannot be read, changing nothing", () => {
    const h = harness();
    durable(h, "account-a", 1);
    const before = h.budget.diagnostics();
    const unavailable = () => {
      let caught: unknown;
      try { h.budget.diagnostics(); } catch (error) { caught = error; }
      expect(caught).toBeInstanceOf(CoordinationBudgetDiagnosticsUnavailable);
      const error = caught as Error;
      expect(error.message).toBe("Coordination budget diagnostics are unavailable.");
      expect(error.cause).toBeUndefined();
      expect(String(error)).not.toMatch(/disk|secret|account|ftp/);
    };
    h.fake.inventoryFails = true;
    unavailable();
    h.fake.inventoryFails = false;
    h.clock.time = Number.NaN;
    unavailable();
    h.clock.time = T0;
    const bad = { ...session("mcp", null, T0), listener: "ftp" };
    h.fake.rows.set(bad.id, bad);
    unavailable();
    h.fake.rows.delete(bad.id);
    expect(h.budget.diagnostics()).toEqual(before);
    expect(h.fake.invalidated).toEqual([]);
    expect(openMcp(h, "account-a").decision).toEqual({ allowed: true });
  });

  it("carries no identifier and keeps a fixed bounded shape for many owners", () => {
    const h = harness();
    const credential = randomUUID();
    const accounts = Array.from({ length: 40 }, () => `account-${randomUUID()}`);
    const rows = accounts.flatMap(account => durable(h, account, 1, credential));
    reserve(h, null, 1);
    const diagnostics = h.budget.diagnostics();
    expect(diagnostics).toMatchObject({ slots: 41, largestOwnerSlots: 1, live: 40, pending: 1, limiter: { trackedOwners: 40 } });
    const json = JSON.stringify(diagnostics);
    for (const value of [...rows.map(row => row.id), ...accounts, credential, INSTALLATION, "a".repeat(64), "account", "installation"]) {
      expect(json).not.toContain(value);
    }
    expect(json.length).toBeLessThan(1024);
    expect(Object.keys(diagnostics).sort()).toEqual([
      "attempts", "draining", "firstUseSeconds", "largestOwnerSlots", "limit", "limiter", "live", "observedAt",
      "oldestUnusedSeconds", "ownerLimit", "pending", "slots", "unused",
    ]);
    expect(Object.keys(diagnostics.limiter).sort()).toEqual(["globalBurst", "globalRefillMs", "maxOwners", "ownerBurst", "ownerRefillMs", "trackedOwners"]);
    expect(Object.keys(diagnostics.attempts).sort()).toEqual(["admitted", "globalRefused", "ownerRefused", "rateRefused"]);
    const { observedAt, oldestUnusedSeconds, limiter, attempts, ...counts } = diagnostics;
    expect(Number.isNaN(Date.parse(observedAt))).toBe(false);
    expect(oldestUnusedSeconds).toBe(0);
    for (const value of [...Object.values(counts), ...Object.values(limiter), ...Object.values(attempts)]) expect(Number.isSafeInteger(value)).toBe(true);
  });

  it("counts each initial decision once by its outcome, never a capacity or create recheck or a failed admission", () => {
    const fake = new FakeSessions();
    for (let index = 0; index < 32; index += 1) {
      const row = session("mcp", null, T0);
      fake.rows.set(row.id, row);
    }
    const r = harness({ fake, limiter: new McpInitializeLimiter() });
    for (let index = 0; index < 8; index += 1) expect(r.budget.request().initialize(null)).toEqual(full("credential"));
    expect(r.budget.request().initialize(null)).toMatchObject({ allowed: false, scope: "rate" });
    expect(r.budget.request().initialize(null)).toMatchObject({ allowed: false, scope: "rate" });
    expect(r.budget.diagnostics().attempts).toEqual({ ...ATTEMPTS_NONE, rateRefused: 2, ownerRefused: 8 });

    const g = harness();
    durable(g, "account-a", 32);
    durable(g, "account-b", 32);
    expect(g.budget.diagnostics().attempts).toEqual({ ...ATTEMPTS_NONE, admitted: 64 });
    const unreserved = g.budget.request();
    expect(unreserved.store.capacity(session("mcp", "account-c", g.clock.time), g.clock.time)).toBe(false);
    expect(openOther(g, "unix", null)).toBe(true);
    expect(g.budget.request().initialize("account-c")).toEqual(full("global"));
    expect(g.budget.request().initialize("account-a")).toEqual(full("global"));
    g.hooks.revoked = () => { throw new Error("provider detail"); };
    expect(() => g.budget.request().initialize("account-c")).toThrow(/could not verify/);
    g.hooks.revoked = () => false;
    expect(g.budget.diagnostics().attempts).toEqual({ ...ATTEMPTS_NONE, admitted: 64, globalRefused: 2 });
  });

  it("starts from the stored live rows after a restart, with no reservations or attempts", () => {
    const first = harness();
    durable(first, null, 3);
    reserve(first, null, 2);
    expect(first.budget.request().initialize(null)).toEqual({ allowed: true });
    const restarted = harness({ fake: first.fake });
    expect(restarted.budget.diagnostics()).toMatchObject({
      slots: 3, largestOwnerSlots: 3, pending: 0, live: 3, unused: 3, draining: 0, oldestUnusedSeconds: 0,
      limiter: { trackedOwners: 0 }, attempts: ATTEMPTS_NONE,
    });
    expect(first.budget.diagnostics()).toMatchObject({ slots: 6, pending: 3, attempts: { ...ATTEMPTS_NONE, admitted: 6 } });
  });

  it("reports the limiter's actual configuration and its bounded owner cap", () => {
    const limiter = new McpInitializeLimiter({ owner: { burst: 1, refillMs: 1_000 }, global: { burst: 100, refillMs: 1 }, maxOwners: 2 });
    const h = harness({ limiter });
    expect(h.budget.request().initialize("account-a")).toEqual({ allowed: true });
    expect(h.budget.request().initialize("account-b")).toEqual({ allowed: true });
    expect(h.budget.request().initialize("account-c")).toMatchObject({ allowed: false, scope: "rate" });
    expect(h.budget.request().initialize(null)).toEqual({ allowed: true });
    expect(h.budget.diagnostics()).toMatchObject({
      pending: 3, slots: 3,
      limiter: { trackedOwners: 2, maxOwners: 2, ownerBurst: 1, ownerRefillMs: 1_000, globalBurst: 100, globalRefillMs: 1 },
      attempts: { ...ATTEMPTS_NONE, admitted: 3, rateRefused: 1 },
    });
    expect(limiter.diagnostics()).toEqual({ trackedOwners: 2, maxOwners: 2 });
  });
});

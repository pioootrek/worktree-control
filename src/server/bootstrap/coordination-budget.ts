import type { SqliteStateStore } from "../infrastructure/sqlite/sqlite-state-store";
import { McpInitializeLimiter } from "../modules/mcp-sessions";

/**
 * The controller's shared logical session budget (D1c-2,
 * docs/auth-phase-p-sessions-plan.md, "Capacity proposal" and "D1c-2 wire and
 * admission decisions"). Bootstrap creates one per controller lifetime and
 * passes it to the transports; there is no module-level instance.
 *
 * Two pools, each with a global and a per-owner bound
 * ({@link COORDINATION_BUDGET_LIMITS}): the MCP pool (64/32) counts the legacy
 * `/mcp` SDK sessions and the durable `/mcp/operations` bindings together, so
 * two endpoints cannot double the intended protection; the other pool (64/16)
 * counts API and unix bindings. The owner is the account when there is one,
 * otherwise the shared installation; the unix operator is an owner of its own
 * in the other pool. A slot is counted, deduplicated by session ID, while any
 * of these holds it:
 *
 * - a live stored row of the current binding (`inventory`), so live rows
 *   survive a controller restart;
 * - a pending MCP initialize reservation of an unreleased ticket;
 * - a legacy lease, until its `release`;
 * - a pin of an unreleased ticket on a row that is no longer live (expired,
 *   closed or invalidated while accepted work still runs).
 *
 * Every method is synchronous. The caller invokes `initialize`, `legacy` and
 * the ticket store's `capacity` and `create` only inside the already held core
 * database admission: they read the inventory and may delete revoked rows.
 * `request`, `pin` and `release` touch no storage.
 *
 * At each of those admissions, after the rate limit, the budget asks the
 * `revoked` callback about every live row and deletes exactly the rows it
 * names (`invalidate`); then it asks `legacyRevoked` about every lease not yet
 * signalled that carries a verified machine principal and calls that lease's
 * `onRevoked` once, so the legacy runtime drains it. A signalled lease keeps
 * its slot until its own release. A callback that throws or answers anything
 * but a boolean fails the admission closed: nothing is invalidated and
 * nothing is admitted.
 *
 * A legacy lease separates its owner from the identity checked for
 * revocation. The owner (`accountId`) decides which allowance it uses: a
 * scoped credential in token or legacy mode belongs to the installation
 * (`null`). The machine principal (`principalId`) and credential are the
 * verified facts `legacyRevoked` checks, so a revoked scoped credential is
 * drained even though it counts against the installation. A lease without a
 * machine principal (the pre-mode secret, an installation token, the open
 * mode's anonymous identity) is never asked about: those identities have no
 * machine credential to look up, and policy saves end them.
 *
 * MCP admission (both paths) is rate-limited first by one
 * {@link McpInitializeLimiter}: an admitted attempt is charged without refund,
 * even when capacity then refuses it. The legacy governor keeps its own
 * per-credential limit; the SQLite store keeps its own live, retained and
 * physical bounds, which the ticket store checks after this budget.
 *
 * A refusal at a per-owner bound has the scope `credential`, the legacy
 * admission's name for its per-caller bound; `global` is the pool's bound and
 * `rate` the limiter's.
 */

type Port = ReturnType<SqliteStateStore["coordinationSessions"]>;
type Row = NonNullable<ReturnType<Port["read"]>>;
export type CoordinationBudgetPort = Port;
export type CoordinationBudgetRow = Row;

export type CoordinationBudgetScope = "global" | "credential" | "rate";
export type CoordinationBudgetDecision =
  | { allowed: true }
  | { allowed: false; scope: CoordinationBudgetScope; retryAfterSeconds: number };
type Refusal = Extract<CoordinationBudgetDecision, { allowed: false }>;
/** A legacy admission: on success, the idempotent release of its lease. */
export type CoordinationLegacyDecision = { allowed: true; release: () => void } | Refusal;

/**
 * One request's hold on the budget, from before its admission until its
 * actual settlement. `store` is the coordination port with capacity and
 * creation routed through the budget. `initialize` reserves an MCP slot (new
 * `/mcp/operations` initialize only, after credential authentication and
 * before SDK construction). `pin` keeps a bound row counted until `release`,
 * which is idempotent and ends everything the ticket holds.
 */
export interface CoordinationTicket {
  readonly store: Port;
  initialize(accountId: string | null): CoordinationBudgetDecision;
  pin(row: Row): void;
  release(): void;
}

/** Live bounds of each pool; equal to the store's live bounds for the same pools. */
export const COORDINATION_BUDGET_LIMITS = Object.freeze({
  mcp: Object.freeze({ global: 64, owner: 32 }),
  other: Object.freeze({ global: 64, owner: 16 }),
});
/** Retry guidance for a capacity refusal, as the legacy admission's 503 gives it. */
export const COORDINATION_BUDGET_RETRY_SECONDS = 60;

/** A refusal of the ticket store's `create` for this budget's bounds; nothing was written. */
export class CoordinationBudgetExhausted extends Error {
  readonly code = "capacity";
  constructor() {
    super("Coordination session budget refused: capacity.");
    this.name = "CoordinationBudgetExhausted";
  }
}

type Pool = keyof typeof COORDINATION_BUDGET_LIMITS;
type Owner = string;

interface TicketState {
  released: boolean;
  initialized: boolean;
  /** Owner of the pending MCP reservation, or null. */
  reserved: Owner | null;
  /** IDs this ticket pins. */
  readonly pins: Set<string>;
}

interface Pin { readonly pool: Pool; readonly owner: Owner; refs: number }

interface Lease {
  readonly owner: Owner;
  /** The verified machine principal, or null when the session has no machine credential. */
  readonly principalId: string | null;
  readonly credentialId: string;
  readonly onRevoked: () => void;
  signaled: boolean;
}

const MAX_ACCOUNT_ID_LENGTH = 256;

function poolOf(listener: unknown): Pool {
  if (listener === "mcp") return "mcp";
  if (listener === "api" || listener === "unix") return "other";
  throw new TypeError("Coordination budget requires a known listener.");
}
function accountOwner(accountId: string | null): Owner {
  if (accountId === null) return "installation";
  if (typeof accountId !== "string" || accountId.length === 0 || accountId.length > MAX_ACCOUNT_ID_LENGTH) {
    throw new TypeError("Coordination budget requires a non-empty bounded account ID or null.");
  }
  return `account:${accountId}`;
}
/**
 * A legacy lease's verified machine principal: null, or a non-empty bounded
 * string that equals the account when the owner is one. An account's legacy
 * session is always its own principal's, so an account lease can never be
 * exempted from revocation by omitting it.
 */
function machinePrincipal(accountId: string | null, principalId: unknown): string | null {
  if (principalId === null) {
    if (accountId === null) return null;
  } else if (typeof principalId === "string" && principalId.length > 0 && principalId.length <= MAX_ACCOUNT_ID_LENGTH
    && (accountId === null || principalId === accountId)) {
    return principalId;
  }
  throw new TypeError("Coordination budget requires null or the verified bounded machine principal of the legacy owner.");
}
function ownerOf(row: Row): Owner {
  if (row.actorKind === "operator") return "operator";
  return accountOwner(row.accountId);
}
function identity(row: Row): { id: string; pool: Pool; owner: Owner } {
  if (typeof row !== "object" || row === null || typeof row.id !== "string" || row.id.length === 0) {
    throw new TypeError("Coordination budget requires a session row.");
  }
  return { id: row.id, pool: poolOf(row.listener), owner: ownerOf(row) };
}
const refused = (scope: CoordinationBudgetScope, retryAfterSeconds = COORDINATION_BUDGET_RETRY_SECONDS): Refusal =>
  ({ allowed: false, scope, retryAfterSeconds });
const unverifiable = () => new Error("Coordination budget could not verify a session credential.");

export class CoordinationBudget {
  private readonly pending = new Map<TicketState, Owner>();
  private readonly pins = new Map<string, Pin>();
  private readonly leases = new Set<Lease>();

  constructor(
    private readonly sessions: Port,
    private readonly now: () => number,
    private readonly revoked: (row: Row) => boolean,
    /** Asked only for a lease with a verified machine principal; never for the installation or an anonymous identity. */
    private readonly legacyRevoked: (principalId: string, credentialId: string) => boolean,
    private readonly limiter: McpInitializeLimiter = new McpInitializeLimiter(),
  ) {}

  /** A new ticket; holds nothing until `initialize`, `pin` or a successful `store.create`. */
  request(): CoordinationTicket {
    const state: TicketState = { released: false, initialized: false, reserved: null, pins: new Set() };
    const sessions = this.sessions;
    const store: Port = {
      policy: () => sessions.policy(),
      read: (id: string) => sessions.read(id),
      capacity: (row: Row, now: number) => this.room(state, row, now),
      create: (row: Row, now: number) => this.create(state, row, now),
      renew: (row: Row, now: number) => sessions.renew(row, now),
      use: (row: Row, now: number) => sessions.use(row, now),
      close: (row: Row, now: number) => sessions.close(row, now),
      expire: (row: Row, now: number) => sessions.expire(row, now),
      activate: () => { throw new Error("Coordination activation is not a request operation."); },
      sweep: (now: number) => sessions.sweep(now),
      counts: (now: number) => sessions.counts(now),
      inventory: (now: number) => sessions.inventory(now),
      invalidate: () => { throw new Error("Coordination invalidation belongs to the budget."); },
    };
    return Object.freeze({
      store: Object.freeze(store),
      initialize: (accountId: string | null) => this.initialize(state, accountId),
      pin: (row: Row) => this.pin(state, row),
      release: () => this.release(state),
    });
  }

  /**
   * Admission of one legacy `/mcp` session for its owner: rate limit, then
   * the shared MCP pool. `principalId` is the verified machine principal
   * whose `credentialId` is checked for revocation; it defaults to the
   * account and is `null` for a session without a machine credential.
   * `onRevoked` is called at most once, at a later admission that finds the
   * credential revoked; the lease keeps its slot until the returned
   * `release`, which is idempotent.
   */
  legacy(accountId: string | null, credentialId: string, onRevoked: () => void, principalId: string | null = accountId): CoordinationLegacyDecision {
    const owner = accountOwner(accountId);
    const machine = machinePrincipal(accountId, principalId);
    if (typeof credentialId !== "string" || credentialId.length === 0) throw new TypeError("Coordination budget requires a credential ID.");
    if (typeof onRevoked !== "function") throw new TypeError("Coordination budget requires a revocation signal.");
    const now = this.time();
    const rate = this.limiter.take(accountId, now);
    if (!rate.allowed) return refused("rate", rate.retryAfterSeconds);
    const decision = this.decide("mcp", owner, this.admit(now), null);
    if (!decision.allowed) return decision;
    const lease: Lease = { owner, principalId: machine, credentialId, onRevoked, signaled: false };
    this.leases.add(lease);
    let released = false;
    return {
      allowed: true,
      release: () => {
        if (released) return;
        released = true;
        this.leases.delete(lease);
      },
    };
  }

  private initialize(state: TicketState, accountId: string | null): CoordinationBudgetDecision {
    if (state.released) throw new Error("Coordination ticket was released.");
    if (state.initialized) throw new Error("Coordination ticket was already initialized.");
    const owner = accountOwner(accountId);
    state.initialized = true;
    const now = this.time();
    const rate = this.limiter.take(accountId, now);
    if (!rate.allowed) return refused("rate", rate.retryAfterSeconds);
    const decision = this.decide("mcp", owner, this.admit(now), null);
    if (decision.allowed) {
      state.reserved = owner;
      this.pending.set(state, owner);
    }
    return decision;
  }

  private pin(state: TicketState, row: Row): void {
    if (state.released) throw new Error("Coordination ticket was released.");
    const { id, pool, owner } = identity(row);
    if (state.pins.has(id)) return;
    state.pins.add(id);
    const pin = this.pins.get(id);
    if (pin) pin.refs += 1;
    else this.pins.set(id, { pool, owner, refs: 1 });
  }

  private release(state: TicketState): void {
    if (state.released) return;
    state.released = true;
    state.reserved = null;
    this.pending.delete(state);
    for (const id of state.pins) {
      const pin = this.pins.get(id);
      if (!pin) continue;
      pin.refs -= 1;
      if (pin.refs <= 0) this.pins.delete(id);
    }
    state.pins.clear();
  }

  /** The ticket store's capacity: this budget, then the store's own bounds. */
  private room(state: TicketState, row: Row, now: number): boolean {
    if (!this.fits(state, row, now)) return false;
    return this.sessions.capacity(row, now);
  }

  /** The ticket store's create: this budget, the store's atomic create, then the pending MCP reservation becomes a pin. */
  private create(state: TicketState, row: Row, now: number): void {
    if (!this.fits(state, row, now)) throw new CoordinationBudgetExhausted();
    const { pool } = identity(row);
    this.sessions.create(row, now);
    if (pool === "mcp") {
      state.reserved = null;
      this.pending.delete(state);
    }
    this.pin(state, row);
  }

  /**
   * Whether `row` fits this budget for `state`: never for a released ticket,
   * never an MCP row without this ticket's reservation for the row's owner;
   * the union is counted without the ticket's own reservation, which the row
   * replaces.
   */
  private fits(state: TicketState, row: Row, now: number): boolean {
    if (state.released) return false;
    const { pool, owner } = identity(row);
    if (pool === "mcp" && state.reserved !== owner) return false;
    return this.decide(pool, owner, this.admit(now), pool === "mcp" ? state : null).allowed;
  }

  /**
   * Admission work at `now`: the live inventory with revoked rows removed
   * (and deleted), after signalling revoked legacy leases. Fails closed.
   */
  private admit(now: number): readonly Row[] {
    const live = this.sessions.inventory(now);
    const revoked: Row[] = [];
    for (const row of live) {
      let verdict: unknown;
      try { verdict = this.revoked(row); } catch { throw unverifiable(); }
      if (verdict === true) revoked.push(row);
      else if (verdict !== false) throw unverifiable();
    }
    const drained: Lease[] = [];
    for (const lease of this.leases) {
      if (lease.signaled || lease.principalId === null) continue;
      let verdict: unknown;
      try { verdict = this.legacyRevoked(lease.principalId, lease.credentialId); } catch { throw unverifiable(); }
      if (verdict === true) drained.push(lease);
      else if (verdict !== false) throw unverifiable();
    }
    if (revoked.length > 0) this.sessions.invalidate(revoked);
    let failed = false;
    for (const lease of drained) {
      lease.signaled = true;
      try { lease.onRevoked(); } catch { failed = true; }
    }
    if (failed) throw new Error("Coordination budget could not signal a revoked legacy session.");
    if (revoked.length === 0) return live;
    const gone = new Set(revoked.map(row => row.id));
    return live.filter(row => !gone.has(row.id));
  }

  private decide(pool: Pool, owner: Owner, live: readonly Row[], exclude: TicketState | null): CoordinationBudgetDecision {
    let global = 0, mine = 0;
    const count = (holder: Owner) => { global += 1; if (holder === owner) mine += 1; };
    const counted = new Set<string>();
    for (const row of live) {
      const held = identity(row);
      if (held.pool !== pool) continue;
      counted.add(held.id);
      count(held.owner);
    }
    for (const [id, pin] of this.pins) if (pin.pool === pool && !counted.has(id)) count(pin.owner);
    if (pool === "mcp") {
      for (const [state, holder] of this.pending) if (state !== exclude) count(holder);
      for (const lease of this.leases) count(lease.owner);
    }
    const limits = COORDINATION_BUDGET_LIMITS[pool];
    if (global >= limits.global) return refused("global");
    if (mine >= limits.owner) return refused("credential");
    return { allowed: true };
  }

  private time(): number {
    const value = this.now();
    if (!Number.isSafeInteger(value) || value < 0) throw new TypeError("Coordination budget requires a non-negative integer time in milliseconds.");
    return value;
  }
}

import type Database from "better-sqlite3";
import { AuthenticationQueries } from "./authentication-queries";
import {
  ANONYMOUS_INSTALLATION_CREDENTIAL_ID, COORDINATION_SESSION_BINDINGS, COORDINATION_SESSION_VERSION, PROVIDER_SESSION_ID_LIMIT,
} from "./coordination-session-migration";
import { schemaTarget } from "./migration-registry";

/**
 * The storage side of coordination sessions (D1c-1: `coordination.open`,
 * `coordination.renew`, `coordination.close`), exposed by the store as a
 * structural port on its owned core connection, over the step-59
 * `coordination_sessions` table. It opens no connection, runs no
 * authorization, verifies no secret and imports no operations code: it
 * answers stored rows and performs the lifecycle writes. The operation
 * validates the presentation and the binding and decides every refusal before
 * its commit point; each write re-checks, in its own immediate transaction,
 * the exact stored row, the installation and authentication-policy generation
 * and the row's deadlines, and throws {@link CoordinationSessionConflict}
 * instead of writing. A write never starts inside an open transaction. It
 * changes no claim, job or audit row.
 *
 * Times are integer milliseconds since the epoch, chosen by the caller (one
 * clock per phase). A session is live at `now` while it is not closed and
 * `now < expiresAt`: at equality it has expired, and nothing revives it. An
 * unused session expires {@link COORDINATION_FIRST_USE_MS} after creation;
 * renewal alone never counts as its first use. Qualifying use records
 * `firstUsedAt` (once) and `lastActivityAt`; after the first use, use and
 * renewal set the deadline to `min(now + idle, createdAt + lifetime)`.
 * Renewal does not record activity. Close is terminal and keeps the row as a
 * close receipt for {@link COORDINATION_RECEIPT_MS}. A write whose `now` is
 * earlier than a time the row already records is refused (clock reversal).
 *
 * Capacity is counted atomically with the insert. Live rows count against
 * the live budgets: the MCP listener has its own (global, per stable owner,
 * per credential), the API and unix listeners share another (global, per
 * owner). The stable owner is the account when there is one, otherwise the
 * installation or the local operator (`actorKind`). Every row that is not yet
 * sweepable (live rows and retained close receipts) counts against the
 * physical bound and against its owner's retained bound in its pool, so one
 * owner's open-and-close churn cannot hold the physical bound; expired rows
 * and elapsed receipts are sweepable and count against nothing. No unexpired
 * receipt is evicted to make room, and close is never refused for capacity.
 * The controller's coordination budget is not part of this store.
 *
 * Deletion is the end of a row: {@link CoordinationSessionPort.expire}
 * deletes one exact expired row or elapsed receipt as soon as an operation
 * has verified its expiry, `sweep` deletes them in bounded batches and
 * `activate` deletes them all at controller start, so a clock set back after
 * a refusal at expiry revives nothing.
 *
 * Credential revocation (D1c-2): a revoked token, a removed provider session
 * or a disabled account already fails authentication, but its rows would hold
 * their slots until expiry. Bootstrap reads `inventory` (the live rows of the
 * current binding), verifies each row's credential itself, and passes the
 * rows it found invalid to `invalidate`, which deletes exactly those open
 * rows. Close receipts are not credentials and stay until their retention
 * elapses. The store decides no validity: it only refuses a batch that no
 * longer matches storage.
 */
export { COORDINATION_SESSION_VERSION };
/** Deadline of a session that has never been used, from its creation. */
export const COORDINATION_FIRST_USE_MS = 120_000;
/** Idle extension granted by a use or a renewal after the first use. */
export const COORDINATION_IDLE_MS = 3_600_000;
/** Absolute lifetime from creation; no deadline passes it. */
export const COORDINATION_LIFETIME_MS = 28_800_000;
/** Retention of a close receipt from the close. */
export const COORDINATION_RECEIPT_MS = 120_000;
export const COORDINATION_LIMITS = Object.freeze({
  /** Live MCP sessions in all. */
  mcpGlobal: 64,
  /** Live MCP sessions of one stable owner (account, or the installation). */
  mcpOwner: 32,
  /** Live MCP sessions of one credential (path and credential ID). */
  mcpCredential: 32,
  /** Live API and unix sessions in all. */
  otherGlobal: 64,
  /** Live API and unix sessions of one owner (account, operator or installation). */
  otherOwner: 16,
  /** MCP rows of one stable owner, across its credentials, that are not yet sweepable: live sessions and retained receipts. */
  mcpOwnerRetained: 64,
  /** API and unix rows of one owner that are not yet sweepable: live sessions and retained receipts. */
  otherOwnerRetained: 32,
  /** Stored rows of every state that are not yet sweepable. */
  physical: 512,
});
/** Most rows one sweep deletes. */
export const COORDINATION_SWEEP_LIMIT = COORDINATION_LIMITS.physical;
/** Most rows one `inventory` answers and one `invalidate` deletes: the physical bound. */
export const COORDINATION_INVENTORY_LIMIT = COORDINATION_LIMITS.physical;

/** One stored coordination session; the table's columns are the snake_case of these fields. */
export interface CoordinationRow {
  id: string;
  generation: number;
  verifier: string;
  installationId: string;
  mode: string;
  policyGeneration: number;
  listener: string;
  actorKind: string;
  accountId: string | null;
  path: string;
  credentialId: string | null;
  credentialGeneration: number | null;
  createdAt: number;
  firstUsedAt: number | null;
  lastActivityAt: number | null;
  expiresAt: number;
  closedAt: number | null;
  retainUntil: number | null;
}
/** The server facts every row is bound to. */
export interface CoordinationPolicy { installationId: string; policyGeneration: number }
export interface CoordinationCounts { mcp: number; other: number }
/** The store's port (`SqliteStateStore.coordinationSessions()`). */
export interface CoordinationSessionPort {
  policy(): CoordinationPolicy;
  read(id: string): CoordinationRow | null;
  capacity(row: CoordinationRow, now: number): boolean;
  create(row: CoordinationRow, now: number): void;
  renew(row: CoordinationRow, now: number): CoordinationRow;
  use(row: CoordinationRow, now: number): CoordinationRow;
  close(row: CoordinationRow, now: number): CoordinationRow;
  expire(row: CoordinationRow, now: number): void;
  activate(mode: string, now: number): void;
  sweep(now: number): number;
  counts(now: number): CoordinationCounts;
  inventory(now: number): readonly CoordinationRow[];
  invalidate(rows: readonly CoordinationRow[]): void;
}

export type CoordinationSessionRefusal =
  /** No stored row, or the stored row differs from the one presented in any field. */
  | "stale_row"
  /** The row's installation or policy generation is no longer the server's. */
  | "policy_mismatch"
  /** Closed or expired at `now`. */
  | "not_live"
  /** `now` is earlier than a time the row records. */
  | "clock_reversal"
  /** A live or physical bound would be exceeded. */
  | "capacity"
  /** A new row's ID is already stored. */
  | "duplicate"
  /** The close receipt's retention has elapsed. */
  | "receipt_expired"
  /** Deletion of a row that is still live at `now`, or of a close receipt still retained. */
  | "not_expired"
  /** Invalidation of a closed row: a receipt is no credential and stays until its retention elapses. */
  | "closed";

/** Thrown by a write whose preconditions no longer hold inside its transaction; nothing was written. */
export class CoordinationSessionConflict extends Error {
  constructor(readonly code: CoordinationSessionRefusal) {
    super(`Coordination session refused: ${code}.`);
    this.name = "CoordinationSessionConflict";
  }
}

const FIELDS = [
  "id", "generation", "verifier", "installationId", "mode", "policyGeneration", "listener", "actorKind", "accountId", "path",
  "credentialId", "credentialGeneration", "createdAt", "firstUsedAt", "lastActivityAt", "expiresAt", "closedAt", "retainUntil",
] as const satisfies ReadonlyArray<keyof CoordinationRow>;
const column = (field: string) => field.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`);
/** Static SQL text from the literal field list. */
const SELECT = `SELECT ${FIELDS.map(field => `${column(field)} AS ${field}`).join(",")} FROM coordination_sessions`;
const INSERT = `INSERT INTO coordination_sessions(${FIELDS.map(column).join(",")}) VALUES(${FIELDS.map(() => "?").join(",")})`;
const LIVE = "closed_at IS NULL AND expires_at > ?";
const SWEEPABLE = "((closed_at IS NULL AND expires_at <= ?) OR (closed_at IS NOT NULL AND retain_until <= ?))";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const MODES = new Set(["open", "token", "better-auth"]);
/** Activated modes the controller may start in; `legacy` keeps no coordination session. */
const ACTIVATED_MODES = new Set(["legacy", ...MODES]);
const LISTENERS = new Set(["api", "mcp", "unix"]);
const ACTORS = new Set(["human", "agent", "installation", "operator"]);
/** Each accepted path with its modes, listeners, actor, account and credential, as step 59's binding CHECK accepts them. */
const BINDINGS: ReadonlyMap<string, typeof COORDINATION_SESSION_BINDINGS[number]> = new Map(COORDINATION_SESSION_BINDINGS.map(binding => [binding.path, binding]));
/** An account ID of the operations contracts: 1 to 160 ASCII characters, a letter or digit first. */
const ACCOUNT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
/** The agent token verifier's credential ID. */
const AGENT_TOKEN_ID = /^[0-9a-f-]{36}$/;
/** A UTF-16 surrogate without its pair: SQLite could not store the text as given. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
/** Each credential path's credential ID grammar, as its verifier issues it and step 59 accepts it. */
const CREDENTIAL_IDS: Readonly<Record<string, (value: string) => boolean>> = Object.freeze({
  anonymous_installation: (value: string) => value === ANONYMOUS_INSTALLATION_CREDENTIAL_ID,
  installation_token: (value: string) => UUID.test(value),
  // Up to 512 UTF-16 code units, as the provider session verifier accepts them; no NUL.
  provider_session: (value: string) => value.length >= 1 && value.length <= PROVIDER_SESSION_ID_LIMIT && !value.includes("\0") && !LONE_SURROGATE.test(value),
  agent_token: (value: string) => AGENT_TOKEN_ID.test(value),
});

const invalid = (what: string): never => { throw new TypeError(`Invalid coordination session ${what}.`); };
const time = (value: unknown, what = "time"): number =>
  Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) + COORDINATION_LIFETIME_MS <= Number.MAX_SAFE_INTEGER ? value as number : invalid(what);
const optionalTime = (value: unknown, what: string): number | null => value === null ? null : time(value, what);
const member = (set: ReadonlySet<string>, value: unknown, what: string): string =>
  typeof value === "string" && set.has(value) ? value : invalid(what);

/**
 * A validated, detached copy of a row: every field read once, then checked
 * for type, grammar, binding coherence and temporal coherence. Throws a
 * `TypeError` for anything a correctly stored row cannot be.
 */
function shape(value: unknown): CoordinationRow {
  if (typeof value !== "object" || value === null) invalid("row");
  const source = value as Record<string, unknown>;
  const raw = Object.fromEntries(FIELDS.map(field => [field, source[field]])) as Record<string, unknown>;
  const row: CoordinationRow = {
    id: typeof raw.id === "string" && UUID.test(raw.id) ? raw.id : invalid("id"),
    generation: Number.isSafeInteger(raw.generation) && (raw.generation as number) >= 1 ? raw.generation as number : invalid("generation"),
    verifier: typeof raw.verifier === "string" && HEX64.test(raw.verifier) ? raw.verifier : invalid("verifier"),
    installationId: typeof raw.installationId === "string" && HEX64.test(raw.installationId) ? raw.installationId : invalid("installation"),
    mode: member(MODES, raw.mode, "mode"),
    policyGeneration: Number.isSafeInteger(raw.policyGeneration) && (raw.policyGeneration as number) >= 0 ? raw.policyGeneration as number : invalid("policy generation"),
    listener: member(LISTENERS, raw.listener, "listener"),
    actorKind: member(ACTORS, raw.actorKind, "actor kind"),
    accountId: raw.accountId === null ? null : typeof raw.accountId === "string" && ACCOUNT_ID.test(raw.accountId) ? raw.accountId : invalid("account"),
    path: typeof raw.path === "string" && BINDINGS.has(raw.path) ? raw.path : invalid("path"),
    credentialId: raw.credentialId === null ? null : typeof raw.credentialId === "string" ? raw.credentialId : invalid("credential"),
    credentialGeneration: raw.credentialGeneration === null ? null
      : Number.isSafeInteger(raw.credentialGeneration) && (raw.credentialGeneration as number) >= 0 ? raw.credentialGeneration as number : invalid("credential generation"),
    createdAt: time(raw.createdAt, "creation"),
    firstUsedAt: optionalTime(raw.firstUsedAt, "first use"),
    lastActivityAt: optionalTime(raw.lastActivityAt, "activity"),
    expiresAt: time(raw.expiresAt, "expiry"),
    closedAt: optionalTime(raw.closedAt, "close"),
    retainUntil: optionalTime(raw.retainUntil, "retention"),
  };
  // The binding, exactly one accepted combination: the path fixes its modes, listeners and actor
  // (installation_token only in token mode, agent_token and provider_session only in better-auth,
  // provider_session only on the API listener, the unix listener if and only if the operator);
  // accounts have IDs, the installation and the operator none; every path but the operator's
  // records its credential, in its verifier's grammar, and the credential's generation.
  const binding = BINDINGS.get(row.path)!;
  if (!(binding.modes as readonly string[]).includes(row.mode)) invalid("mode");
  if (!(binding.listeners as readonly string[]).includes(row.listener)) invalid("listener");
  if (binding.actor !== row.actorKind) invalid("actor kind");
  if (binding.account !== (row.accountId !== null)) invalid("account");
  if (binding.credential) {
    if (row.credentialId === null || row.credentialGeneration === null || !CREDENTIAL_IDS[row.path]!(row.credentialId)) invalid("credential");
  } else if (row.credentialId !== null || row.credentialGeneration !== null) invalid("credential");
  // Deadlines: unused rows keep the first-use deadline; used rows were first used before it,
  // and never pass the absolute lifetime; a closed row was closed while live and keeps its receipt.
  const absolute = row.createdAt + COORDINATION_LIFETIME_MS;
  if ((row.firstUsedAt === null) !== (row.lastActivityAt === null)) invalid("activity");
  if (row.firstUsedAt === null) {
    if (row.expiresAt !== row.createdAt + COORDINATION_FIRST_USE_MS) invalid("expiry");
  } else {
    if (row.firstUsedAt < row.createdAt || row.firstUsedAt >= row.createdAt + COORDINATION_FIRST_USE_MS) invalid("first use");
    if (row.lastActivityAt! < row.firstUsedAt || row.lastActivityAt! >= row.expiresAt) invalid("activity");
    if (row.expiresAt > absolute) invalid("expiry");
  }
  if ((row.closedAt === null) !== (row.retainUntil === null)) invalid("close");
  if (row.closedAt !== null) {
    if (row.closedAt < Math.max(row.createdAt, row.lastActivityAt ?? 0) || row.closedAt >= row.expiresAt) invalid("close");
    if (row.retainUntil !== row.closedAt + COORDINATION_RECEIPT_MS) invalid("retention");
  }
  return row;
}

const same = (left: CoordinationRow, right: CoordinationRow): boolean => FIELDS.every(field => left[field] === right[field]);
/** Latest time a row records; a write at an earlier `now` is a clock reversal. */
const latest = (row: CoordinationRow): number => Math.max(row.createdAt, row.firstUsedAt ?? 0, row.lastActivityAt ?? 0, row.closedAt ?? 0);
const live = (row: CoordinationRow, now: number): boolean => row.closedAt === null && now < row.expiresAt;
/** The deadline a use or a renewal after the first use sets at `now`, never earlier than the current one. */
const extended = (row: CoordinationRow, now: number): number =>
  Math.max(row.expiresAt, Math.min(now + COORDINATION_IDLE_MS, row.createdAt + COORDINATION_LIFETIME_MS));

export class CoordinationSessionQueries implements CoordinationSessionPort {
  constructor(private readonly database: Database.Database) {
    schemaTarget(COORDINATION_SESSION_VERSION);
  }

  /** The security checkpoint's installation and the stored authentication policy's generation; throws when either is missing or malformed. */
  policy(): CoordinationPolicy {
    const row = this.database.prepare("SELECT installation FROM security_checkpoint WHERE singleton=1").get() as { installation: unknown } | undefined;
    if (!row || typeof row.installation !== "string" || !HEX64.test(row.installation)) throw new Error("Missing or malformed security checkpoint installation.");
    const { generation } = new AuthenticationQueries(this.database).getAuthenticationPolicy();
    if (!Number.isSafeInteger(generation) || generation < 0) throw new Error("Malformed authentication policy generation.");
    return { installationId: row.installation, policyGeneration: generation };
  }

  /** The stored row, a fresh copy, or null; an ID outside the canonical grammar is never stored. Throws on a malformed stored row. */
  read(id: string): CoordinationRow | null {
    if (typeof id !== "string") invalid("id");
    if (!UUID.test(id)) return null;
    return this.#stored(id);
  }

  /**
   * Whether `row`, created at `now`, fits every live bound, its owner's
   * retained bound in its pool and the physical bound (sweepable rows
   * excluded, as `create` removes them first). Read-only; `create` checks
   * again atomically.
   */
  capacity(row: CoordinationRow, now: number): boolean {
    return this.#room(shape(row), time(now));
  }

  /**
   * Stores a new row created at `now` in one immediate transaction: the row
   * must be fresh (created at `now`, unused, open, first-use deadline), bound
   * to the current installation and policy generation, with an unused ID and
   * room under every bound. Sweepable rows are then deleted (bounded) before
   * the insert, in the same transaction; a refusal deletes nothing.
   */
  create(row: CoordinationRow, now: number): void {
    this.#outside();
    const candidate = shape(row), at = time(now);
    if (candidate.createdAt !== at || candidate.firstUsedAt !== null || candidate.closedAt !== null) invalid("new row");
    this.database.transaction(() => {
      this.#bound(candidate);
      if (this.#stored(candidate.id)) throw new CoordinationSessionConflict("duplicate");
      if (!this.#room(candidate, at)) throw new CoordinationSessionConflict("capacity");
      this.#sweep(at);
      this.database.prepare(INSERT).run(...FIELDS.map(field => candidate[field]));
      const stored = this.#stored(candidate.id);
      if (!stored || !same(stored, candidate)) throw new Error("Coordination session was not stored as given.");
    }).immediate();
  }

  /**
   * Renews the exact live row at `now`. Before its first use the row is
   * returned unchanged: renewal alone never uses a session or moves its
   * first-use deadline. After it, the deadline becomes
   * `min(now + idle, createdAt + lifetime)`; activity is not recorded.
   */
  renew(row: CoordinationRow, now: number): CoordinationRow {
    return this.#live(row, now, (current, at) => {
      if (current.firstUsedAt === null) return;
      this.#update("UPDATE coordination_sessions SET expires_at=? WHERE id=?", extended(current, at), current.id);
    });
  }

  /**
   * Records one qualifying use of the exact live row at `now`: the first use
   * (once), the last activity, and the deadline
   * `min(now + idle, createdAt + lifetime)`.
   */
  use(row: CoordinationRow, now: number): CoordinationRow {
    return this.#live(row, now, (current, at) => {
      this.#update("UPDATE coordination_sessions SET first_used_at=?,last_activity_at=?,expires_at=? WHERE id=?",
        current.firstUsedAt ?? at, at, extended(current, at), current.id);
    });
  }

  /**
   * Closes the exact live row at `now`, keeping its receipt until
   * `now + receipt`. Idempotent for the exact closed row while its receipt is
   * retained: that returns the original terminal row and writes nothing. An
   * expired, missing or different row, or an elapsed receipt, is refused.
   */
  close(row: CoordinationRow, now: number): CoordinationRow {
    this.#outside();
    const presented = shape(row), at = time(now);
    return this.database.transaction((): CoordinationRow => {
      const current = this.#current(presented, at);
      if (current.closedAt !== null) {
        if (at >= current.retainUntil!) throw new CoordinationSessionConflict("receipt_expired");
        return current;
      }
      if (!live(current, at)) throw new CoordinationSessionConflict("not_live");
      this.#update("UPDATE coordination_sessions SET closed_at=?,retain_until=? WHERE id=?", at, at + COORDINATION_RECEIPT_MS, current.id);
      return this.#after(current.id);
    }).immediate();
  }

  /**
   * Deletes the exact `row` once an operation has verified at `now` that it
   * can no longer be used: an open row whose deadline has passed
   * (`now >= expiresAt`) or a close receipt whose retention has elapsed
   * (`now >= retainUntil`). One immediate transaction re-checks that the
   * stored row equals the presented one in every field and is bound to the
   * current installation and policy generation, and the conditional delete
   * matches every stored field, so it removes that row or nothing. A live
   * row, a retained receipt, a missing, changed or newer row, another
   * installation or policy generation, a clock reversal and malformed input
   * are refused without a write. The caller's refusal stands either way; a
   * `stale_row` here may mean a sweep or another expiry deleted it first.
   */
  expire(row: CoordinationRow, now: number): void {
    this.#outside();
    const presented = shape(row), at = time(now);
    this.database.transaction(() => {
      const current = this.#current(presented, at);
      if (current.closedAt === null ? live(current, at) : at < current.retainUntil!) throw new CoordinationSessionConflict("not_expired");
      const exact = FIELDS.map(field => `${column(field)} IS ?`).join(" AND ");
      const deleted = this.database.prepare(`DELETE FROM coordination_sessions WHERE ${exact}`).run(...FIELDS.map(field => current[field])).changes;
      if (deleted !== 1) throw new Error("Coordination session expiry changed an unexpected number of rows.");
    }).immediate();
  }

  /**
   * Startup activation at `now`, in one immediate transaction: durably
   * deletes every row the activated `mode` cannot use (another mode, another
   * installation or another policy generation; all of them for `legacy`),
   * then every expired row and elapsed close receipt. The controller's
   * activated mode, never a pending selection. Deleted rows never return, so
   * a change A→B→A, or a clock set back after the start, revives nothing.
   * Live rows and retained receipts of the activated binding stay.
   */
  activate(mode: string, now: number): void {
    this.#outside();
    const activated = member(ACTIVATED_MODES, mode, "activated mode"), at = time(now);
    this.database.transaction(() => {
      const { installationId, policyGeneration } = this.policy();
      const incompatible = "mode<>? OR installation_id<>? OR policy_generation<>?";
      this.database.prepare(`DELETE FROM coordination_sessions WHERE ${incompatible}`).run(activated, installationId, policyGeneration);
      // Every sweepable row in one statement; validation from step 59 bounds the table to the physical limit.
      this.database.prepare(`DELETE FROM coordination_sessions WHERE ${SWEEPABLE}`).run(at, at);
      const { n } = this.database.prepare(`SELECT count(*) AS n FROM coordination_sessions WHERE (${incompatible}) OR ${SWEEPABLE}`)
        .get(activated, installationId, policyGeneration, at, at) as { n: number };
      if (n !== 0) throw new Error("Incompatible or sweepable coordination sessions remain after activation.");
    }).immediate();
  }

  /**
   * Deletes up to {@link COORDINATION_SWEEP_LIMIT} expired rows and elapsed
   * close receipts at `now`, oldest first; unexpired receipts and live rows
   * stay. Returns how many it deleted.
   */
  sweep(now: number): number {
    this.#outside();
    const at = time(now);
    return this.database.transaction(() => this.#sweep(at)).immediate();
  }

  /**
   * Every live row at `now` (open, `now < expiresAt`) bound to the current
   * installation and policy generation, across both pools: validated fresh
   * copies, oldest first (`createdAt`, then ID), in one read. Rows of another
   * binding never authorize and are activation's to delete, so they are not
   * listed. Read-only; call under the same admission as the decisions made
   * from it. Throws when the policy is missing or malformed, on a malformed
   * stored row, and if more than {@link COORDINATION_INVENTORY_LIMIT} rows
   * would be listed, which step 59's physical bound excludes.
   */
  inventory(now: number): readonly CoordinationRow[] {
    const at = time(now);
    const { installationId, policyGeneration } = this.policy();
    const stored = this.database.prepare(`${SELECT} WHERE ${LIVE} AND installation_id=? AND policy_generation=?
      ORDER BY created_at, id LIMIT ?`).all(at, installationId, policyGeneration, COORDINATION_INVENTORY_LIMIT + 1) as Array<Record<string, unknown>>;
    if (stored.length > COORDINATION_INVENTORY_LIMIT) throw new Error("Coordination session inventory exceeds its bound.");
    return stored.map(row => {
      try {
        return shape(row);
      } catch {
        throw new Error("Malformed stored coordination session.");
      }
    });
  }

  /**
   * Deletes exactly the presented open rows, which bootstrap has found to
   * hold invalid credentials (a revoked token, a removed provider session, a
   * disabled account), so their slots return to their owners' budgets. At
   * most {@link COORDINATION_INVENTORY_LIMIT} distinct, well-formed rows;
   * otherwise a `TypeError` before any transaction. Empty input writes
   * nothing and opens no transaction. Otherwise one immediate transaction
   * checks, for every row, that the stored row equals the presented one in
   * every field (`stale_row`), is bound to the current installation and
   * policy generation (`policy_mismatch`) and is not closed (`closed`), and
   * deletes it with a statement matching every stored field; any refusal
   * rolls the whole batch back. No deadline is checked: an open row is
   * deleted whether still live or already expired. It changes no claim, job
   * or audit row; running work keeps its slot in bootstrap's memory.
   */
  invalidate(rows: readonly CoordinationRow[]): void {
    this.#outside();
    if (!Array.isArray(rows)) invalid("invalidation");
    const length = rows.length;
    if (length > COORDINATION_INVENTORY_LIMIT) invalid("invalidation size");
    const presented: CoordinationRow[] = [];
    const ids = new Set<string>();
    for (let index = 0; index < length; index += 1) {
      const row = shape(rows[index]);
      if (ids.has(row.id)) invalid("invalidation duplicate");
      ids.add(row.id);
      presented.push(row);
    }
    if (presented.length === 0) return;
    const exact = `DELETE FROM coordination_sessions WHERE ${FIELDS.map(field => `${column(field)} IS ?`).join(" AND ")}`;
    this.database.transaction(() => {
      const policy = this.policy();
      const remove = this.database.prepare(exact);
      for (const row of presented) {
        const current = this.#stored(row.id);
        if (!current || !same(current, row)) throw new CoordinationSessionConflict("stale_row");
        if (current.installationId !== policy.installationId || current.policyGeneration !== policy.policyGeneration) {
          throw new CoordinationSessionConflict("policy_mismatch");
        }
        if (current.closedAt !== null) throw new CoordinationSessionConflict("closed");
        if (remove.run(...FIELDS.map(field => current[field])).changes !== 1) {
          throw new Error("Coordination session invalidation changed an unexpected number of rows.");
        }
      }
    }).immediate();
  }

  /** Live rows at `now`: the MCP listener's, and the API and unix listeners' together. */
  counts(now: number): CoordinationCounts {
    const at = time(now);
    const { mcp, other } = this.database.prepare(`SELECT
      coalesce(sum(listener='mcp'),0) AS mcp, coalesce(sum(listener<>'mcp'),0) AS other
      FROM coordination_sessions WHERE ${LIVE}`).get(at) as { mcp: number; other: number };
    return { mcp, other };
  }

  /** Writes start outside every transaction: they own theirs. */
  #outside(): void {
    if (this.database.inTransaction) throw new Error("Coordination session writes start outside a transaction.");
  }

  #stored(id: string): CoordinationRow | null {
    const row = this.database.prepare(`${SELECT} WHERE id=?`).get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    try {
      return shape(row);
    } catch {
      throw new Error("Malformed stored coordination session.");
    }
  }

  #after(id: string): CoordinationRow {
    const row = this.#stored(id);
    if (!row) throw new Error("Coordination session vanished during its write.");
    return row;
  }

  /** The row is bound to the current installation and policy generation. */
  #bound(row: CoordinationRow): void {
    const policy = this.policy();
    if (row.installationId !== policy.installationId || row.policyGeneration !== policy.policyGeneration) {
      throw new CoordinationSessionConflict("policy_mismatch");
    }
  }

  /** The stored row, exactly equal to the presented one, current policy, and `now` not before any time it records. */
  #current(presented: CoordinationRow, at: number): CoordinationRow {
    const current = this.#stored(presented.id);
    if (!current || !same(current, presented)) throw new CoordinationSessionConflict("stale_row");
    this.#bound(current);
    if (at < latest(current)) throw new CoordinationSessionConflict("clock_reversal");
    return current;
  }

  #live(row: CoordinationRow, now: number, write: (current: CoordinationRow, at: number) => void): CoordinationRow {
    this.#outside();
    const presented = shape(row), at = time(now);
    return this.database.transaction((): CoordinationRow => {
      const current = this.#current(presented, at);
      if (!live(current, at)) throw new CoordinationSessionConflict("not_live");
      write(current, at);
      return this.#after(current.id);
    }).immediate();
  }

  #update(sql: string, ...values: Array<string | number>): void {
    if (this.database.prepare(sql).run(...values).changes !== 1) throw new Error("Coordination session write changed an unexpected number of rows.");
  }

  #sweep(at: number): number {
    return this.database.prepare(`DELETE FROM coordination_sessions WHERE id IN (
      SELECT id FROM coordination_sessions WHERE ${SWEEPABLE} ORDER BY coalesce(retain_until, expires_at), id LIMIT ?)`)
      .run(at, at, COORDINATION_SWEEP_LIMIT).changes;
  }

  #room(row: CoordinationRow, at: number): boolean {
    const count = (sql: string, ...values: Array<string | number | null>): number =>
      (this.database.prepare(`SELECT count(*) AS n FROM coordination_sessions WHERE ${sql}`).get(...values) as { n: number }).n;
    if (count(`NOT ${SWEEPABLE}`, at, at) >= COORDINATION_LIMITS.physical) return false;
    const owner = "installation_id=? AND actor_kind=? AND account_id IS ?";
    const ownerValues = [row.installationId, row.actorKind, row.accountId] as const;
    // The owner's retained bound in its pool: live sessions and unexpired receipts together.
    const retained = (pool: string) => count(`NOT ${SWEEPABLE} AND ${pool} AND ${owner}`, at, at, ...ownerValues);
    if (row.listener === "mcp") {
      if (count(`${LIVE} AND listener='mcp'`, at) >= COORDINATION_LIMITS.mcpGlobal) return false;
      if (count(`${LIVE} AND listener='mcp' AND ${owner}`, at, ...ownerValues) >= COORDINATION_LIMITS.mcpOwner) return false;
      if (retained("listener='mcp'") >= COORDINATION_LIMITS.mcpOwnerRetained) return false;
      return count(`${LIVE} AND listener='mcp' AND path=? AND credential_id IS ?`, at, row.path, row.credentialId) < COORDINATION_LIMITS.mcpCredential;
    }
    if (count(`${LIVE} AND listener<>'mcp'`, at) >= COORDINATION_LIMITS.otherGlobal) return false;
    if (count(`${LIVE} AND listener<>'mcp' AND ${owner}`, at, ...ownerValues) >= COORDINATION_LIMITS.otherOwner) return false;
    return retained("listener<>'mcp'") < COORDINATION_LIMITS.otherOwnerRetained;
  }
}

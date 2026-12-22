import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { schemaTarget } from "./migration-registry";
import { epochFenceTriggers } from "./fence-epoch-migration";

/**
 * Step 59 (D1c-1): the bounded store of coordination sessions. It is
 * provisional until the release candidate; a database migrated by an
 * unreleased build is disposable.
 *
 * DDL only. The step creates the empty `coordination_sessions` table, its
 * fence triggers and its guards, and writes no row but its `schema_migrations`
 * entry. No reservation, MCP connection, test job or other owner is adopted:
 * there are no migrated legacy owners, and no other table refers to a session
 * (no foreign key either way), so deleting a row never touches another table.
 *
 * One row is one server-issued session:
 *
 * - `id`: a canonical lower-case UUID, the key; `generation`: a positive safe
 *   integer, fixed for that identity (renewal never changes it).
 * - `verifier`: the SHA-256 of the random secret, 64 lower-case hex digits.
 *   The secret itself is never stored.
 * - `installation_id`: `security_checkpoint.installation` when the session
 *   was opened, 64 lower-case hex digits.
 * - The binding, server-resolved at open and never changed: the active `mode`,
 *   the installation's authentication-policy generation (`policy_generation`),
 *   the issuing `listener`, the actor (`actor_kind`, `account_id`) and the
 *   accepted `path` with, for a credential path, the verifier's credential ID
 *   and generation. Every combination the table accepts is one of
 *   {@link COORDINATION_SESSION_BINDINGS}; a CHECK refuses every other one,
 *   with an explicit NULL test for every nullable column.
 * - Deadlines, as safe non-negative integer epoch milliseconds: `created_at`,
 *   `expires_at`, the pair `first_used_at`/`last_activity_at` (both NULL until
 *   the first qualifying use, both set from it) and the pair
 *   `closed_at`/`retain_until` (both NULL until close).
 *
 * The deadlines the CHECK enforces ({@link COORDINATION_SESSION_LIMITS}), as
 * the session queries read a row back: an unused session expires exactly 120
 * seconds after its creation; its first use happens strictly before then, its
 * last activity no earlier than the first use and strictly before expiry, and
 * no expiry passes 8 hours after creation; a close happens no earlier than the
 * creation and the last activity, strictly before expiry, and keeps its
 * receipt exactly 120 seconds. Every time leaves room for the lifetime below
 * the largest safe integer.
 *
 * Invalidation is deletion: a deleted session is gone and nothing revives it.
 * The guards refuse a second row with the same ID (so `INSERT OR REPLACE`
 * cannot rewrite one), any change of the identity, binding or creation time,
 * a second first use and any change of a closed row. Like the other guards,
 * they hold against application defects, not against a raw rewrite of the
 * file, `DROP TRIGGER` or a restore of an older database. The physical limit
 * of {@link COORDINATION_SESSION_CAPACITY} rows (terminal receipts included)
 * is enforced by the session queries inside their write transaction, and
 * validated from step 59.
 *
 * The table is fenced from its first migration (the step-54 epoch body, as
 * steps 55, 57 and 58 add it): every insert, update and deletion advances the
 * checkpoint. The quarantine deletes every row ({@link clearCoordinationSessions}).
 */
export const COORDINATION_SESSION_VERSION = 59;
/** The physical row limit, terminal receipts included; enforced by the session queries and validated from step 59. */
export const COORDINATION_SESSION_CAPACITY = 512;
/** The deadlines of a session, in milliseconds, as the table's CHECK enforces them. */
export const COORDINATION_SESSION_LIMITS = Object.freeze({
  /** An unused session expires exactly this long after its creation, and its first use happens strictly before then. */
  firstUse: 120_000,
  /** No session expires later than this long after its creation. */
  lifetime: 28_800_000,
  /** A close receipt is retained exactly this long after the close. */
  closeRetention: 120_000,
});
/** The largest stored time: every time plus the lifetime stays a safe integer, as the session queries require. */
export const COORDINATION_SESSION_MAX_TIME = Number.MAX_SAFE_INTEGER - COORDINATION_SESSION_LIMITS.lifetime;
/** The fixed credential ID of the anonymous installation verifier (open mode), as `installation-verifier.ts` defines it. */
export const ANONYMOUS_INSTALLATION_CREDENTIAL_ID = "anonymous-installation";
/**
 * The longest provider session ID: the provider session verifier accepts and
 * the session queries read back up to this many UTF-16 code units. The table
 * bounds a stored credential ID by this many code points and
 * {@link CREDENTIAL_ID_BYTES} UTF-8 bytes, so it admits up to 384 astral
 * characters (768 UTF-16 units). The exact UTF-16 count and well-formed UTF-8
 * are the application's checks: the session queries' before any write, and
 * {@link coordinationSessionViolation}'s on every stored row.
 */
export const PROVIDER_SESSION_ID_LIMIT = 512;
/** The most UTF-8 bytes of a stored credential ID: three per code point of {@link PROVIDER_SESSION_ID_LIMIT} (every BMP character). */
export const CREDENTIAL_ID_BYTES = 3 * PROVIDER_SESSION_ID_LIMIT;
/** A canonical session ID: a lower-case UUID. */
export const COORDINATION_SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The binding combinations the table accepts, one per accepted path: the
 * modes and listeners that accept the path (`acceptance.ts`, without the
 * worker and offline listeners, which never hold a session), its actor, and
 * whether an account and a credential are recorded. The online unix operator
 * has no credential and no account; it binds the installation, the active
 * mode and the policy generation.
 */
export const COORDINATION_SESSION_BINDINGS = Object.freeze([
  { path: "anonymous_installation", modes: ["open"], listeners: ["api", "mcp"], actor: "installation", account: false, credential: true },
  { path: "installation_token", modes: ["token"], listeners: ["api", "mcp"], actor: "installation", account: false, credential: true },
  { path: "provider_session", modes: ["better-auth"], listeners: ["api"], actor: "human", account: true, credential: true },
  { path: "agent_token", modes: ["better-auth"], listeners: ["api", "mcp"], actor: "agent", account: true, credential: true },
  { path: "operator_unix", modes: ["open", "token", "better-auth"], listeners: ["unix"], actor: "operator", account: false, credential: false },
] as const);
export type CoordinationSessionPath = typeof COORDINATION_SESSION_BINDINGS[number]["path"];

/** Fence coverage added by step 59. The frozen schema-49 list is not extended. */
export const COORDINATION_SESSION_SECURITY_TABLES: readonly string[] = Object.freeze(["coordination_sessions"]);
/** The fence triggers the step adds, one per event, with the transaction-epoch body of step 54. */
export const coordinationSessionFenceTriggers: ReadonlyArray<{ name: string; sql: string }> = epochFenceTriggers(COORDINATION_SESSION_SECURITY_TABLES);

const MAX_SAFE = String(Number.MAX_SAFE_INTEGER);
const list = (values: readonly string[]) => values.map(value => `'${value}'`).join(",");
/** An integer stored as an integer (never a real or text) from `minimum` to `maximum` (the largest safe integer by default). */
export const integerCheck = (column: string, minimum: number, maximum = MAX_SAFE) => `typeof(${column})='integer' AND ${column} BETWEEN ${minimum} AND ${maximum}`;
/** A time: integer epoch milliseconds from 0 to {@link COORDINATION_SESSION_MAX_TIME}. */
const timeCheck = (column: string) => integerCheck(column, 0, String(COORDINATION_SESSION_MAX_TIME));
/** A NULL, or the check of `column`. */
const nullable = (column: string, check: string) => `${column} IS NULL OR (${check})`;
/**
 * Text of `bytes` bytes without NUL, whose character count equals its byte
 * count. SQLite's text `length` and `GLOB` stop at the first NUL character, so
 * the bytes are counted and searched for NUL as a BLOB, where neither stops;
 * with no NUL, the following `GLOB` or equality reads the whole value.
 *
 * This alone does not prove ASCII. Equal counts exclude only a lead byte
 * followed by continuation bytes: SQLite counts a stray continuation byte
 * (0x80-0xBF) or a lead byte without one (such as 0xFF) as one character each.
 * Every caller refuses such a byte by its own `GLOB`, which reads it as a
 * character outside every ASCII class the caller accepts (the byte's value or
 * U+FFFD), or by equality with a fixed ASCII value.
 */
const asciiText = (column: string, bytes: string) => `typeof(${column})='text' AND length(CAST(${column} AS BLOB)) ${bytes} AND instr(CAST(${column} AS BLOB),X'00')=0 AND length(${column})=length(CAST(${column} AS BLOB))`;
/** Exactly 64 lower-case hex digits (a SHA-256 or the installation ID). */
export const hex64Check = (column: string) => `${asciiText(column, "=64")} AND NOT ${column} GLOB '*[^0-9a-f]*'`;
const HEX = "[0-9a-f]";
const UUID_GLOB = [8, 4, 4, 4, 12].map(count => HEX.repeat(count)).join("-");
/** A canonical lower-case UUID: 8-4-4-4-12 lower-case hex digits. */
export const uuidCheck = (column: string) => `${asciiText(column, "=36")} AND ${column} GLOB '${UUID_GLOB}'`;
/** An account ID as the operations contracts define it: 1 to 160 ASCII characters, a letter or digit first, then letters, digits, '.', '_', ':' or '-'. */
const accountIdCheck = (column: string) => `${asciiText(column, "BETWEEN 1 AND 160")} AND ${column} GLOB '[A-Za-z0-9]*' AND NOT ${column} GLOB '*[^A-Za-z0-9._:-]*'`;
/** The agent token verifier's credential ID: 36 characters from lower-case hex and '-'. */
const agentTokenIdCheck = (column: string) => `${asciiText(column, "=36")} AND NOT ${column} GLOB '*[^0-9a-f-]*'`;
/** The anonymous installation verifier's fixed credential ID. */
const anonymousIdCheck = (column: string) => `${asciiText(column, `=${ANONYMOUS_INSTALLATION_CREDENTIAL_ID.length}`)} AND ${column}='${ANONYMOUS_INSTALLATION_CREDENTIAL_ID}'`;
/**
 * Non-empty text without NUL of 1 to {@link PROVIDER_SESSION_ID_LIMIT} code
 * points and at most {@link CREDENTIAL_ID_BYTES} UTF-8 bytes: a provider
 * session ID, and the bound of every credential ID. The NUL is searched for in
 * the bytes, before the character count, which stops at the first NUL.
 */
export const providerSessionIdCheck = (column: string) => `typeof(${column})='text' AND length(CAST(${column} AS BLOB)) BETWEEN 1 AND ${CREDENTIAL_ID_BYTES} AND instr(CAST(${column} AS BLOB),X'00')=0 AND length(${column}) BETWEEN 1 AND ${PROVIDER_SESSION_ID_LIMIT}`;
/** Each path's credential ID CHECK, as its verifier issues the ID; none for the operator, who presents no credential. */
export const credentialIdChecks: Readonly<Record<CoordinationSessionPath, ((column: string) => string) | null>> = Object.freeze({
  anonymous_installation: anonymousIdCheck, installation_token: uuidCheck, provider_session: providerSessionIdCheck, agent_token: agentTokenIdCheck, operator_unix: null,
});

/** The column CHECKs, by column. */
const columnChecks: Readonly<Record<string, string>> = Object.freeze({
  id: uuidCheck("id"),
  generation: integerCheck("generation", 1),
  verifier: hex64Check("verifier"),
  installation_id: hex64Check("installation_id"),
  mode: `typeof(mode)='text' AND mode IN ('open','token','better-auth')`,
  policy_generation: integerCheck("policy_generation", 0),
  listener: `typeof(listener)='text' AND listener IN ('api','mcp','unix')`,
  actor_kind: `typeof(actor_kind)='text' AND actor_kind IN ('human','agent','installation','operator')`,
  account_id: nullable("account_id", accountIdCheck("account_id")),
  path: `typeof(path)='text' AND path IN (${list(COORDINATION_SESSION_BINDINGS.map(binding => binding.path))})`,
  credential_id: nullable("credential_id", providerSessionIdCheck("credential_id")),
  credential_generation: nullable("credential_generation", integerCheck("credential_generation", 0)),
  created_at: timeCheck("created_at"),
  first_used_at: nullable("first_used_at", timeCheck("first_used_at")),
  last_activity_at: nullable("last_activity_at", timeCheck("last_activity_at")),
  expires_at: timeCheck("expires_at"),
  closed_at: nullable("closed_at", timeCheck("closed_at")),
  retain_until: nullable("retain_until", timeCheck("retain_until")),
});

/** One branch of the binding CHECK: every column of the binding for one path, with an explicit NULL test for each nullable one. */
const bindingBranch = (binding: typeof COORDINATION_SESSION_BINDINGS[number]) => {
  const credential = credentialIdChecks[binding.path];
  return [
    `path='${binding.path}'`,
    `mode IN (${list(binding.modes)})`,
    `listener IN (${list(binding.listeners)})`,
    `actor_kind='${binding.actor}'`,
    binding.account ? "account_id IS NOT NULL" : "account_id IS NULL",
    credential ? `credential_id IS NOT NULL AND ${credential("credential_id")} AND credential_generation IS NOT NULL` : "credential_id IS NULL AND credential_generation IS NULL",
  ].join(" AND ");
};
/** The binding CHECK: exactly one accepted combination of path, mode, listener, actor, account and credential. */
const bindingCheck = COORDINATION_SESSION_BINDINGS.map(binding => `(${bindingBranch(binding)})`).join(" OR ");
const L = COORDINATION_SESSION_LIMITS;
/**
 * The deadline CHECK, with an explicit NULL test for every nullable column,
 * exactly what the session queries read back: expiry after creation and
 * within the lifetime; unused, both use columns NULL and expiry exactly at the
 * first-use deadline; used, both set, the first use from creation and strictly
 * before the first-use deadline, the last activity from the first use and
 * strictly before expiry; open, both close columns NULL; closed, both set, the
 * close from creation and from the last activity (if any) and strictly before
 * expiry, the receipt retained exactly the retention.
 */
const deadlineCheck = [
  `created_at<expires_at AND expires_at<=created_at+${L.lifetime}`,
  `((first_used_at IS NULL AND last_activity_at IS NULL AND expires_at=created_at+${L.firstUse})`
    + ` OR (first_used_at IS NOT NULL AND last_activity_at IS NOT NULL AND created_at<=first_used_at AND first_used_at<created_at+${L.firstUse}`
    + ` AND first_used_at<=last_activity_at AND last_activity_at<expires_at))`,
  `((closed_at IS NULL AND retain_until IS NULL)`
    + ` OR (closed_at IS NOT NULL AND retain_until IS NOT NULL AND created_at<=closed_at AND (last_activity_at IS NULL OR last_activity_at<=closed_at)`
    + ` AND closed_at<expires_at AND retain_until=closed_at+${L.closeRetention}))`,
].join(" AND ");

const COLUMNS = Object.freeze([
  ["id", "TEXT NOT NULL"], ["generation", "INTEGER NOT NULL"], ["verifier", "TEXT NOT NULL"], ["installation_id", "TEXT NOT NULL"],
  ["mode", "TEXT NOT NULL"], ["policy_generation", "INTEGER NOT NULL"], ["listener", "TEXT NOT NULL"], ["actor_kind", "TEXT NOT NULL"],
  ["account_id", "TEXT"], ["path", "TEXT NOT NULL"], ["credential_id", "TEXT"], ["credential_generation", "INTEGER"],
  ["created_at", "INTEGER NOT NULL"], ["first_used_at", "INTEGER"], ["last_activity_at", "INTEGER"], ["expires_at", "INTEGER NOT NULL"],
  ["closed_at", "INTEGER"], ["retain_until", "INTEGER"],
] as const);
/** Every column of the table, in order. */
export const COORDINATION_SESSION_COLUMNS: readonly string[] = Object.freeze(COLUMNS.map(([name]) => name));
/** The columns a session never changes after its insertion: its identity, verifier, binding and creation time. */
export const COORDINATION_SESSION_IMMUTABLE_COLUMNS: readonly string[] = Object.freeze([
  "id", "generation", "verifier", "installation_id", "mode", "policy_generation", "listener", "actor_kind",
  "account_id", "path", "credential_id", "credential_generation", "created_at",
]);

/** Keyed by session ID, without a rowid, so no statement can address a row other than by its ID. */
const table = `CREATE TABLE coordination_sessions (
${COLUMNS.map(([name, type]) => `  ${name} ${type} CHECK(${columnChecks[name]}),`).join("\n")}
  CHECK(${bindingCheck}),
  CHECK(${deadlineCheck}),
  PRIMARY KEY(id)
) WITHOUT ROWID`;

/** The refusals of the guard triggers, as SQLite reports them. */
export const COORDINATION_SESSION_GUARD_MESSAGES = Object.freeze({
  insert: "a coordination session is inserted once",
  binding: "a coordination session keeps its identity and binding",
  firstUse: "a coordination session records its first use once",
  closed: "a closed coordination session is terminal",
});
const M = COORDINATION_SESSION_GUARD_MESSAGES;

/**
 * The step's own triggers, in the order it creates them. Each refusal is
 * RAISE(ABORT), which no conflict clause can turn into IGNORE or REPLACE.
 *
 * - `coordination_sessions_insert`: a second row with an ID is refused before
 *   any conflict resolution, so `INSERT OR REPLACE` or an upsert cannot
 *   rewrite a session.
 * - `coordination_sessions_update`: a closed row changes no more; the
 *   identity, verifier, binding and creation time never change; a recorded
 *   first use never changes. Deletion (invalidation) stays allowed.
 */
export const coordinationSessionTriggers: ReadonlyArray<{ name: string; sql: string }> = Object.freeze([
  { name: "coordination_sessions_insert", sql: `CREATE TRIGGER coordination_sessions_insert BEFORE INSERT ON coordination_sessions BEGIN SELECT RAISE(ABORT,'${M.insert}') WHERE EXISTS(SELECT 1 FROM coordination_sessions WHERE id=NEW.id); END` },
  { name: "coordination_sessions_update", sql: `CREATE TRIGGER coordination_sessions_update BEFORE UPDATE ON coordination_sessions BEGIN SELECT RAISE(ABORT,'${M.closed}') WHERE OLD.closed_at IS NOT NULL; SELECT RAISE(ABORT,'${M.binding}') WHERE ${COORDINATION_SESSION_IMMUTABLE_COLUMNS.map(column => `NEW.${column} IS NOT OLD.${column}`).join(" OR ")}; SELECT RAISE(ABORT,'${M.firstUse}') WHERE OLD.first_used_at IS NOT NULL AND NEW.first_used_at IS NOT OLD.first_used_at; END` },
]);

/** Every statement of the step, in the order it runs: the table, then the fence triggers and the step's own. */
const statements = [table, ...coordinationSessionFenceTriggers.map(trigger => trigger.sql), ...coordinationSessionTriggers.map(trigger => trigger.sql)];
/** `sql` is the complete text the step executes, in order, and the checksum covers it. */
export const coordinationSessionMigration = {
  version: COORDINATION_SESSION_VERSION, name: "coordination-sessions",
  sql: statements.map(statement => `${statement};`).join("\n"),
};
export const coordinationSessionChecksum = createHash("sha256")
  .update(`${coordinationSessionMigration.version}\0${coordinationSessionMigration.name}\0${coordinationSessionMigration.sql}`).digest("hex");

/**
 * Applies step 59 inside the ordered schema transaction. DDL only: safe in
 * ordinary startup, before the fence registers its epoch function, and inside
 * the maintenance and upgrade transactions, whose acts run after it.
 */
export function applyCoordinationSessionMigration(database: Database.Database): void {
  // A direct call checks the step against the supported version, as initializeSchema's target does.
  schemaTarget(COORDINATION_SESSION_VERSION);
  if (database.prepare("SELECT 1 FROM schema_migrations WHERE version=59").get()) return;
  if (!database.inTransaction) throw new Error("Migration 59 requires the ordered schema transaction.");
  const present = database.prepare("SELECT 1 FROM sqlite_master WHERE name=?");
  if (present.get("coordination_sessions") || [...coordinationSessionFenceTriggers, ...coordinationSessionTriggers].some(trigger => present.get(trigger.name))) {
    throw new Error("Migration 59 found its own table or trigger before the step.");
  }
  for (const statement of statements) database.exec(statement);
  database.prepare("INSERT INTO schema_migrations(version,applied_at,name,checksum) VALUES(59,?,?,?)")
    .run(new Date().toISOString(), coordinationSessionMigration.name, coordinationSessionChecksum);
}

/**
 * The quarantine's act from step 59: every session goes, a local operator's
 * included. No other table refers to a session, so the order among the
 * quarantine's statements does not matter. Each deleted row advances the
 * fence through the table's trigger, so it runs only under an epoch owner.
 */
export function clearCoordinationSessions(database: Database.Database): void {
  schemaTarget(COORDINATION_SESSION_VERSION);
  database.prepare("DELETE FROM coordination_sessions").run();
}

/**
 * Validation from step 59 (see `validateDatabase`): the name of the first rule
 * a database breaks, or null.
 *
 * - `coordination session shape`: a row that the table's CHECKs would refuse
 *   (written with the checks ignored), every check evaluated with a NULL
 *   result counted as a failure.
 * - `coordination session capacity`: more rows than
 *   {@link COORDINATION_SESSION_CAPACITY}.
 * - `coordination session shape` again: a stored credential ID that the
 *   session queries cannot read back although the CHECK admits it. The CHECK
 *   bounds code points and bytes; here the raw bytes of every credential ID
 *   (at most the capacity of rows, each at most {@link CREDENTIAL_ID_BYTES}
 *   bytes, both already checked) must be well-formed UTF-8 that round-trips,
 *   of 1 to {@link PROVIDER_SESSION_ID_LIMIT} UTF-16 code units, as the
 *   provider session verifier and the session queries count them. 256 astral
 *   characters pass (512 units); 257 do not, nor do malformed bytes.
 *
 * Expired and closed rows are ordinary: expiry is enforced at admission, and
 * a sweep removes them.
 */
export function coordinationSessionViolation(database: Database.Database): string | null {
  schemaTarget(COORDINATION_SESSION_VERSION);
  const not = (check: string) => `NOT ifnull(${check},0)`;
  const checks = [...Object.values(columnChecks), bindingCheck, deadlineCheck].map(check => not(`(${check})`)).join(" OR ");
  if (database.prepare(`SELECT 1 FROM coordination_sessions WHERE ${checks} LIMIT 1`).get()) return "coordination session shape";
  const rows = database.prepare(`SELECT count(*) FROM (SELECT 1 FROM coordination_sessions LIMIT ${COORDINATION_SESSION_CAPACITY + 1})`).pluck().get() as number;
  if (rows > COORDINATION_SESSION_CAPACITY) return "coordination session capacity";
  const credentials = database.prepare(`SELECT CAST(credential_id AS BLOB) FROM coordination_sessions WHERE credential_id IS NOT NULL LIMIT ${COORDINATION_SESSION_CAPACITY}`)
    .pluck().all() as Buffer[];
  if (!credentials.every(readableCredentialId)) return "coordination session shape";
  return null;
}

/** Decodes only well-formed UTF-8 and keeps a leading byte-order mark, so a decoded value re-encodes to its bytes or the bytes are refused. */
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
/**
 * Whether the stored bytes of a credential ID are one the session queries can
 * read back: well-formed UTF-8 (no truncated, overlong, surrogate or
 * out-of-range sequence) that re-encodes to the same bytes, without NUL, of 1
 * to {@link PROVIDER_SESSION_ID_LIMIT} UTF-16 code units.
 */
function readableCredentialId(bytes: Buffer): boolean {
  let text: string;
  try { text = utf8.decode(bytes); } catch { return false; }
  return text.length >= 1 && text.length <= PROVIDER_SESSION_ID_LIMIT && !text.includes("\0") && Buffer.from(text, "utf8").equals(bytes);
}

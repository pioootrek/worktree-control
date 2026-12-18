import type Database from "better-sqlite3";
import { z } from "zod";
import { accountId as operationsAccountId } from "@/shared/contracts/operations";
import { schemaTarget } from "./migration-registry";
import { OWNER_CONTINUITY_LIMIT, OWNER_CONTINUITY_VERSION, OwnerContinuityError, ownerIdentityOf, readOwnerIdentity } from "./owner-continuity-migration";
import {
  canonicalJson, escapeDisplay, FindingList, UNSUPPORTED_ACCOUNT_ID_NEXT_STEP, UPGRADE_FINDINGS_LIMIT, UpgradeError,
  type UpgradeAct, type UpgradeActContext, type UpgradeActDomain, type UpgradeActKind, type UpgradeProposalContext, type UpgradeState,
} from "./upgrade-contract";

/**
 * The account act of the explicit offline upgrade (from target 57 on, not
 * registered anywhere outside the upgrade): owner accounts become ordinary
 * human accounts, once, with the security fence's owner identity carried by
 * the continuity record of step 57 (`owner-continuity-migration.ts`).
 *
 * The domain takes no decision. Its proposal first refuses, as
 * `upgrade_account_id_unsupported`, every account (a principal of kind
 * `owner`, `human` or `agent`) whose ID the account operations cannot
 * represent ({@link unsupportedAccountIds}): after the upgrade such an account
 * could not be listed, read, disabled or signed in, and one row would make
 * every `account.list` page fail. Nothing is renamed, dropped or changed; the
 * refusal comes before any plan is written and, through the whole-plan
 * validation, before the backup. Only a bounded prefix of such an ID is read.
 * It then reads the principals of kind `owner` in SQLite's `ORDER BY id`
 * order (the order the fence's identity has always used), each ID only when
 * it is representable, so at most 160 bytes, and, from 57, the continuity
 * record:
 * - no record: one act, `convert_owners`, whose payload binds every owner by
 *   ID and status and the installation admin decision of the authority domain
 *   (exactly one owner in total, and it active; otherwise none). It runs last,
 *   after `grant_admin`, inside the upgrade's fenced schema transaction, and
 *   checks all of it again: the same owners, no record or member yet, every
 *   owner session revoked, and the stored grants exactly the decision (one
 *   installation `admin` grant for that account, or none). It then changes
 *   only the kind of those principals (IDs, statuses, history, provider
 *   mappings, passwords and factors stay), records them as members and writes
 *   the record with their identity, this plan's hash and the run's time;
 * - the record already present (a converted database whose marker a
 *   quarantine set to pending): no act. Nothing is converted again and no
 *   admin grant is derived from the record: after a quarantine deleted every
 *   grant, the next upgrade grants none, because no owner exists any more.
 *   The review tells an earlier conversion (`recorded`) from the empty
 *   record of an installation created at 57 or later (`fresh`), which never
 *   had an owner. From target 58 its lines tell the operator how to appoint
 *   the first admin by an explicit grant; nothing is granted from the record;
 * - any owner principal beside the record, a member without one, or a record
 *   that does not match its members: `upgrade_authority_malformed` before any
 *   plan is written.
 * The proposal gives the same result at the source and inside the schema
 * transaction before the first act: step 57 writes the record only on a fresh
 * installation, which never reaches the upgrade.
 */

function gate(): void {
  try { schemaTarget(OWNER_CONTINUITY_VERSION); } catch { throw new UpgradeError("upgrade_unsupported", "none"); }
}
/** The account ID of the account operations (`shared/contracts/operations.ts`). */
export function representableAccountId(value: unknown): value is string {
  try { operationsAccountId(value); return true; } catch { return false; }
}

/** The principal kinds the account operations list and read: `owner` rows become `human` at the conversion. */
export const ACCOUNT_KINDS = Object.freeze(["owner", "human", "agent"] as const);
/**
 * {@link representableAccountId} in SQL, over a column (`id` here): stored as
 * text, 1 to 160 bytes, no NUL byte, a first character in [A-Za-z0-9] and no
 * character outside [A-Za-z0-9._:-]. Without a NUL byte GLOB reads the whole
 * value, and a value of those ASCII characters has as many characters as
 * bytes, so a row passes here exactly when its ID passes the operations'
 * pattern. SQLite reads a byte of 0x80 or above, or a sequence it cannot
 * decode, as a character outside the class, so a value that is not valid
 * UTF-8 never passes. {@link unsupportedAccountIds} checks both directions on
 * every account; `account-id-grammar` tests pin the edge cases.
 */
const representableSql = (column: string) => `typeof(${column})='text' AND length(CAST(${column} AS BLOB)) BETWEEN 1 AND 160 AND instr(CAST(${column} AS BLOB),X'00')=0`
  + ` AND ${column} GLOB '[A-Za-z0-9]*' AND NOT ${column} GLOB '*[^A-Za-z0-9._:-]*'`;
const REPRESENTABLE_SQL = representableSql("id");
const ACCOUNT_WHERE = `kind IN (${ACCOUNT_KINDS.map(kind => `'${kind}'`).join(",")})`;
const UNSUPPORTED_WHERE = `${ACCOUNT_WHERE} AND NOT (${REPRESENTABLE_SQL})`;
const KIND_TEXT: Readonly<Record<string, string>> = { owner: "owner account, a human account after the upgrade,", human: "human account", agent: "agent account" };
/** The code points of an ID a finding shows: the cut of `boundedFindings`, which escapes the ID once and marks a longer one with `…`. */
const SHOWN_CODE_POINTS = 200;
/** The most bytes of one unsupported ID read into memory: the shown code points plus one, at four bytes each (as `upgrade-project-ids.ts`). */
const ID_HEAD_BYTES = (SHOWN_CODE_POINTS + 1) * 4;
const UNCHANGED = "it is never renamed, dropped or changed";

/** The rule of the upgrade and the operations' own function differ: nothing is reported as decided. */
function disagreement(): never { throw new Error("The account ID rule of the upgrade disagrees with the account operations."); }
/**
 * The text of `bytes` when they are exactly its UTF-8 encoding (`stored-text.ts`'s
 * rule). A cut prefix may end inside a character: up to three trailing bytes are
 * dropped to find the longest such prefix. Otherwise null.
 */
function readable(bytes: Buffer, whole: boolean): string | null {
  for (let drop = 0; drop <= (whole ? 0 : 3) && drop < bytes.length; drop++) {
    const part = bytes.subarray(0, bytes.length - drop), text = part.toString("utf8");
    if (Buffer.from(text, "utf8").equals(part)) return text;
  }
  return bytes.length === 0 ? "" : null;
}

/**
 * Every account whose ID the account operations cannot represent, as
 * findings: the first {@link UPGRADE_FINDINGS_LIMIT} in `ORDER BY id, rowid`
 * order, all counted. One pass in SQLite selects them; of each only its storage
 * class, its byte length and its first {@link ID_HEAD_BYTES} bytes reach
 * JavaScript, so no stored value is read whole however long it is. Each
 * finding names the row's rowid in its problem. Its `id` is the stored text,
 * raw (`boundedFindings` escapes it once and cuts it), when those bytes are
 * valid UTF-8, and `rowid N` when the value is not text or not valid UTF-8.
 * JavaScript checks every bounded value against the operations' own function
 * in both directions, the reported ones and every account ID SQLite accepts
 * (at most 160 bytes each, read row by row), and fails closed on a
 * disagreement. Read-only.
 */
export function unsupportedAccountIds(database: Database.Database): FindingList {
  const found = new FindingList();
  const rows = database.prepare(`SELECT CAST(rowid AS TEXT),kind,typeof(id),CASE WHEN typeof(id)='text' THEN length(CAST(id AS BLOB)) END,
      CASE WHEN typeof(id)='text' THEN substr(CAST(id AS BLOB),1,${ID_HEAD_BYTES}) END
    FROM remote_principals WHERE ${UNSUPPORTED_WHERE} ORDER BY id,rowid LIMIT ${UPGRADE_FINDINGS_LIMIT}`).raw().all() as Array<[string, string, string, number | null, Buffer | null]>;
  for (const [rowid, kind, type, size, prefix] of rows) {
    const account = `the ${KIND_TEXT[kind] ?? "account"} at rowid ${rowid}`;
    if (type !== "text" || size === null) {
      found.add("remote_principals", `rowid ${rowid}`, `${account} has an ID stored as ${type}, not as text, shown by its rowid; ${UNCHANGED}`);
      continue;
    }
    // SQLite hands back an empty prefix as NULL.
    const head = prefix ?? Buffer.alloc(0), whole = head.length === size;
    // A whole value is bounded: the operations' own function must refuse it, valid UTF-8 or not. A cut one is longer than 160 bytes.
    if (whole ? representableAccountId(head.toString("utf8")) : size <= 160) disagreement();
    const text = readable(head, whole);
    if (text === null) {
      found.add("remote_principals", `rowid ${rowid}`, `${account} has an ID of ${size} bytes that is not valid UTF-8 text, shown by its rowid; ${UNCHANGED}`);
    } else if (size > 160) {
      found.add("remote_principals", text, `${account} has an ID of ${size} bytes, longer than the account operations accept; ${UNCHANGED}`);
    } else {
      found.add("remote_principals", text, `${account} has an ID the account operations cannot use; ${UNCHANGED}`);
    }
  }
  if (rows.length === UPGRADE_FINDINGS_LIMIT) {
    const count = database.prepare(`SELECT count(*) FROM remote_principals WHERE ${UNSUPPORTED_WHERE}`).pluck().get() as number;
    if (count < rows.length) disagreement();
    found.more(count - rows.length);
  }
  // The other direction: every ID SQLite passes is one the operations accept, and reads back as stored.
  for (const [id, bytes] of database.prepare(`SELECT id,CAST(id AS BLOB) FROM remote_principals WHERE ${ACCOUNT_WHERE} AND (${REPRESENTABLE_SQL})`).raw().iterate() as Iterable<[unknown, unknown]>) {
    if (!representableAccountId(id) || !Buffer.isBuffer(bytes) || !Buffer.from(id, "utf8").equals(bytes)) disagreement();
  }
  return found;
}
/**
 * Refuses, before any plan, backup or write, every account ID the account
 * operations cannot represent, as `upgrade_account_id_unsupported` with the
 * accounts named (bounded) and {@link UNSUPPORTED_ACCOUNT_ID_NEXT_STEP}. The
 * upgrade's inspect and apply call it at targets from 57 before the plan; the
 * proposal calls it again, so a plan never validates over such an account.
 */
export function refuseUnsupportedAccountIds(database: Database.Database, state?: UpgradeState): void {
  const found = unsupportedAccountIds(database);
  if (found.count > 0) throw new UpgradeError("upgrade_account_id_unsupported", UNSUPPORTED_ACCOUNT_ID_NEXT_STEP, false, state, found.details());
}

const decisionsSchema = z.object({}).strict();
export type AccountDecisions = Record<string, never>;
/** The domain takes no decision: any key is refused as `upgrade_decisions_invalid`. */
export function normaliseAccountDecisions(input: Record<string, unknown>): AccountDecisions {
  gate();
  const refused = new FindingList();
  for (const key of Object.keys(input ?? {})) refused.add("decisions", key, "the account act takes no decision");
  refused.raise("upgrade_decisions_invalid");
  if (!decisionsSchema.safeParse(input ?? {}).success) throw new UpgradeError("upgrade_decisions_invalid", "upgrade inspect");
  return {};
}

export const CONVERT_OWNERS = "convert_owners";
const owner = z.object({ id: z.string().refine(representableAccountId), status: z.enum(["active", "revoked"]) }).strict();
const convertPayload = z.object({ owners: z.array(owner).max(OWNER_CONTINUITY_LIMIT), admin: z.string().refine(representableAccountId).nullable() }).strict();
export type ConvertOwnersPayload = z.infer<typeof convertPayload>;
const sessions = z.object({ active: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), revoked: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER) }).strict();
const reviewSchema = z.object({
  /**
   * `convert`: this plan converts the owners listed; `recorded`: an earlier
   * upgrade converted the members listed; `fresh`: the installation was
   * created at 57 or later and its record names no owner.
   */
  conversion: z.enum(["convert", "recorded", "fresh"]),
  /** The owners converted (their status now), or the recorded members (their status when converted), in `ORDER BY id` order; none when fresh. */
  owners: z.array(owner).max(OWNER_CONTINUITY_LIMIT),
  admin: z.union([
    z.object({ decision: z.literal("grant"), accountId: z.string().refine(representableAccountId) }).strict(),
    z.object({ decision: z.literal("none"), reason: z.enum(["no_owner", "owner_not_active", "several_owners", "already_converted"]) }).strict(),
  ]),
  /**
   * Owner-session credentials as stored before the plan: the authority reset
   * revokes the active ones; every one stays as revoked history and none is
   * accepted or issued again.
   */
  ownerSessions: sessions,
}).strict();
export type AccountReview = z.infer<typeof reviewSchema>;

/** A precondition or postcondition of the act that does not hold: the transaction aborts. The message carries no value. */
function actFailed(): never { throw new Error(`Upgrade act ${CONVERT_OWNERS} found the database other than its plan requires.`); }
const present = (database: Database.Database, sql: string, ...parameters: unknown[]) => Boolean(database.prepare(sql).get(...parameters));

/**
 * A stored owner or converted member as the act compares it: its ID only when
 * the account operations can represent it (so at most 160 bytes reach
 * JavaScript), its status only when it is `active` or `revoked`, otherwise
 * null; and its rowid, which names the row when either is null.
 */
interface StoredOwner { id: string | null; status: "active" | "revoked" | null; rowid: string }
/** Every principal of kind `owner`, in `ORDER BY id` order (at most one more than the limit). */
function owners(database: Database.Database): StoredOwner[] {
  return database.prepare(`SELECT CASE WHEN ${REPRESENTABLE_SQL} THEN id END AS account,CASE WHEN status IN ('active','revoked') THEN status END AS state,CAST(rowid AS TEXT) AS position
    FROM remote_principals WHERE kind='owner' ORDER BY id,rowid LIMIT ${OWNER_CONTINUITY_LIMIT + 1}`).all()
    .map(row => { const { account, state, position } = row as { account: string | null; state: "active" | "revoked" | null; position: string }; return { id: account, status: state, rowid: position }; });
}
/** The recorded members of the step-57 conversion, in `ORDER BY principal_id` order, bounded as {@link owners}. */
function recordedMembers(database: Database.Database): StoredOwner[] {
  return database.prepare(`SELECT CASE WHEN ${representableSql("principal_id")} THEN principal_id END AS account,CASE WHEN source_status IN ('active','revoked') THEN source_status END AS state,
    CAST(rowid AS TEXT) AS position FROM owner_continuity_members ORDER BY principal_id,rowid LIMIT ${UPGRADE_FINDINGS_LIMIT}`).all()
    .map(row => { const { account, state, position } = row as { account: string | null; state: "active" | "revoked" | null; position: string }; return { id: account, status: state, rowid: position }; });
}
/** The ID and status alone, as the plan binds them. */
function bound<I, S>(rows: ReadonlyArray<{ id: I; status: S }>): Array<{ id: I; status: S }> { return rows.map(row => ({ id: row.id, status: row.status })); }
/** The installation admin decision, exactly the authority domain's rule. */
function adminRule(rows: ReadonlyArray<{ id: string; status: string }>): AccountReview["admin"] {
  if (rows.length === 0) return { decision: "none", reason: "no_owner" };
  if (rows.length > 1) return { decision: "none", reason: "several_owners" };
  return rows[0].status === "active" ? { decision: "grant", accountId: rows[0].id } : { decision: "none", reason: "owner_not_active" };
}
function ownerSessions(database: Database.Database): AccountReview["ownerSessions"] {
  const [active, revoked] = database.prepare("SELECT count(CASE WHEN status='active' THEN 1 END),count(CASE WHEN status='revoked' THEN 1 END) FROM principal_credentials WHERE kind='owner_session'").raw().get() as number[];
  return { active, revoked };
}
const tables = (database: Database.Database) => new Set(database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('owner_continuity','owner_continuity_members')").pluck().all() as string[]);

/** The single proposal pass; see the module comment. */
export function proposeAccounts(database: Database.Database, context: UpgradeProposalContext, decisions: AccountDecisions,
  _prior: readonly UpgradeAct[] | null, _fresh: boolean): { acts: UpgradeAct[]; review: AccountReview } {
  gate();
  void decisions; void _prior; void _fresh;
  // Every account, not only the owners: a human or agent ID outside the operations' grammar blocks the listing as well.
  // First, as the upgrade's inspect and apply do before the proposal: every owner read below then has a representable ID.
  refuseUnsupportedAccountIds(database);
  const rows = owners(database);
  if (rows.length > OWNER_CONTINUITY_LIMIT) {
    const bounds = new FindingList();
    bounds.add("remote_principals", "owner", `more than ${OWNER_CONTINUITY_LIMIT} principals of kind owner`);
    bounds.raise("upgrade_plan_bounds");
  }
  const malformed = new FindingList();
  for (const row of rows) {
    if (row.id === null) disagreement();
    if (row.status === null) malformed.add("remote_principals", row.id, `the owner at rowid ${row.rowid} has a status other than active or revoked, which a human account cannot keep`);
  }
  malformed.raise("upgrade_authority_malformed");
  const list = rows as Array<{ id: string; status: "active" | "revoked"; rowid: string }>;
  const stored = ownerSessions(database);
  // Below step 57 neither table exists; from 57 (inside the schema transaction, or a pending database already at 57) both do.
  const structure = context.schemaVersion >= OWNER_CONTINUITY_VERSION ? tables(database) : new Set<string>();
  if (context.schemaVersion >= OWNER_CONTINUITY_VERSION && structure.size !== 2) {
    const missing = new FindingList();
    missing.add("owner_continuity", "structure", "the step-57 owner conversion tables are missing");
    missing.raise("upgrade_authority_malformed");
  }
  const recorded = structure.size === 2 && present(database, "SELECT 1 FROM owner_continuity");
  const storedMembers = structure.size === 2 ? recordedMembers(database) : [];
  const unusable = new FindingList();
  for (const row of storedMembers) {
    if (row.id === null || row.status === null) {
      unusable.add("owner_continuity_members", `rowid ${row.rowid}`, "a converted owner is recorded with an ID the account operations cannot use or an unknown status, shown by its rowid");
    }
  }
  unusable.raise("upgrade_authority_malformed");
  const members = storedMembers as Array<{ id: string; status: "active" | "revoked"; rowid: string }>;
  if (recorded) {
    const refused = new FindingList();
    for (const row of list) refused.add("remote_principals", row.id, "a principal of kind owner exists beside the recorded owner conversion");
    let consistent = true;
    try { readOwnerIdentity(database); } catch (error) { if (!(error instanceof OwnerContinuityError)) throw error; consistent = false; }
    if (!consistent && list.length === 0) refused.add("owner_continuity", "1", "the recorded owner conversion does not match its converted accounts");
    refused.raise("upgrade_authority_malformed");
    // Consistent: a fresh record names no member, an upgrade's record its members.
    if (database.prepare("SELECT origin FROM owner_continuity").pluck().get() === "fresh") {
      return { acts: [], review: { conversion: "fresh", owners: [], admin: { decision: "none", reason: "no_owner" }, ownerSessions: stored } };
    }
    return { acts: [], review: { conversion: "recorded", owners: bound(members), admin: { decision: "none", reason: "already_converted" }, ownerSessions: stored } };
  }
  if (members.length > 0) {
    const refused = new FindingList();
    refused.add("owner_continuity_members", members[0].id, "a converted owner is recorded without the owner conversion");
    refused.raise("upgrade_authority_malformed");
  }
  const admin = adminRule(list);
  return {
    acts: [{ kind: CONVERT_OWNERS, payload: { owners: bound(list), admin: admin.decision === "grant" ? admin.accountId : null } }],
    review: { conversion: "convert", owners: bound(list), admin, ownerSessions: stored },
  };
}

/**
 * `convert_owners`: re-checks at execution, after every earlier act of the
 * plan, then converts and records. See the module comment.
 */
function executeConvert(database: Database.Database, payload: ConvertOwnersPayload, context: UpgradeActContext): void {
  gate();
  // An owner whose ID or status the act cannot use reads as null here, so it never matches the plan.
  if (canonicalJson(bound(owners(database))) !== canonicalJson(payload.owners)) actFailed();
  const admin = adminRule(payload.owners);
  if ((admin.decision === "grant" ? admin.accountId : null) !== payload.admin) actFailed();
  if (present(database, "SELECT 1 FROM owner_continuity") || present(database, "SELECT 1 FROM owner_continuity_members")) actFailed();
  // The authority acts ran first: every owner session is revoked with a time, and the stored grants are exactly the decision.
  if (present(database, "SELECT 1 FROM principal_credentials WHERE kind='owner_session' AND (status IS NOT 'revoked' OR revoked_at IS NULL) LIMIT 1")) actFailed();
  const grants = database.prepare("SELECT account_id,role,scope_kind,project_id FROM account_grants ORDER BY rowid LIMIT 2").all();
  const expected = payload.admin === null ? [] : [{ account_id: payload.admin, role: "admin", scope_kind: "installation", project_id: null }];
  if (canonicalJson(grants) !== canonicalJson(expected)) actFailed();
  const ids = payload.owners.map(entry => entry.id);
  if (database.prepare("UPDATE remote_principals SET kind='human' WHERE kind='owner'").run().changes !== ids.length) actFailed();
  const member = database.prepare("INSERT INTO owner_continuity_members(principal_id,source_status) VALUES(?,?)");
  for (const entry of payload.owners) if (member.run(entry.id, entry.status).changes !== 1) actFailed();
  const identity = ownerIdentityOf(ids);
  if (database.prepare("INSERT INTO owner_continuity(singleton,format,origin,owners,identity,plan_hash,recorded_at) VALUES(1,1,'upgrade',?,?,?,?)")
    .run(ids.length, identity, context.planHash, context.at).changes !== 1) actFailed();
  // The fence's reader now gives, from the record, the identity it read from the owner rows.
  let read: string | null;
  try { read = readOwnerIdentity(database); } catch { actFailed(); }
  if (read !== identity) actFailed();
}

const kinds: ReadonlyArray<UpgradeActKind> = Object.freeze([
  { kind: CONVERT_OWNERS, payload: convertPayload, execute: (database, payload, context) => executeConvert(database, payload as ConvertOwnersPayload, context) },
] as UpgradeActKind[]);

const ident = (value: string) => escapeDisplay(value) ?? "";
const list = (entries: AccountReview["owners"]) => entries.length === 0 ? "none" : entries.map(entry => `${ident(entry.id)} (${entry.status})`).join(", ");
const NO_ADMIN: Readonly<Record<string, string>> = {
  no_owner: "no owner principal exists", owner_not_active: "the only owner principal is not active", several_owners: "more than one owner principal exists",
};
/**
 * The first target whose release has the role administration (step 58,
 * `role-revision-migration.ts`), so that the local operator can appoint the
 * first admin. Written out, not imported: this module imports only the step
 * modules `schema-entry-points.test.ts` lists for it, and the tests pin the
 * value to the step's version.
 */
export const ACCOUNT_ROLE_GRANTS_TARGET = 58;
/**
 * What an installation without an admin can do after an upgrade to 57: no
 * operation of that release grants a role, so it promises no first admin. In
 * better-auth mode the local operator manages accounts.
 */
const ACCOUNT_NO_ADMIN_GRANT = "No operation of this release grants admin: in better-auth mode the local operator can list, create and disable accounts, and an installation without an admin keeps none until a later release adds admin grants.";
/**
 * From {@link ACCOUNT_ROLE_GRANTS_TARGET}: the local operator appoints the
 * first admin through the role administration, reading the account's admin
 * revision and granting with it. Nothing here is automatic.
 */
export const ACCOUNT_FIRST_ADMIN_BY_OPERATOR = "In better-auth mode the local operator can list, create and disable accounts and appoints the first admin: "
  + "read the human account with worktree-control account get HUMAN_ID, then run worktree-control admin-role grant HUMAN_ID --expected-revision REV "
  + "with that response's account.adminRevision as REV.";
/** The record never grants: stated at 57 for every database that already holds one. */
export const ACCOUNT_RECORD_GRANTS_NOTHING = `No admin grant is derived from that record. ${ACCOUNT_NO_ADMIN_GRANT}`;
/**
 * The record never grants, from {@link ACCOUNT_ROLE_GRANTS_TARGET}: neither this
 * upgrade nor a later one or a quarantine derives an admin from it; only the
 * operator's explicit grant makes one.
 */
export const ACCOUNT_RECORD_GRANTS_NOTHING_OPERATOR_ADMIN = "No admin grant is derived from that record, now or by any later upgrade or quarantine. "
  + ACCOUNT_FIRST_ADMIN_BY_OPERATOR;
/** The fresh record at 57, where only an installation created at 57 has one. */
export const ACCOUNT_FRESH_RECORD = "This installation was created at schema 57 with an empty owner-continuity record: it never had an owner account, and nothing is converted.";
/** The fresh record from {@link ACCOUNT_ROLE_GRANTS_TARGET}: every installation created at 57 or later writes one. */
export const ACCOUNT_FRESH_RECORD_FROM_57 = "This installation was created at schema 57 or later with an empty owner-continuity record: it never had an owner account, and nothing is converted.";
/**
 * The operator's lines for the act and its review, at the plan's `target`.
 * At 57 (and without a target) the lines are unchanged. From
 * {@link ACCOUNT_ROLE_GRANTS_TARGET} an installation without an admin is told
 * how the local operator appoints the first one, and a fresh record may come
 * from any installation created at 57 or later.
 */
export function describeAccounts(_acts: readonly UpgradeAct[], review: AccountReview, target: number = OWNER_CONTINUITY_VERSION): string[] {
  const operatorAdmin = target >= ACCOUNT_ROLE_GRANTS_TARGET;
  const recordGrantsNothing = operatorAdmin ? ACCOUNT_RECORD_GRANTS_NOTHING_OPERATOR_ADMIN : ACCOUNT_RECORD_GRANTS_NOTHING;
  const sessions = review.ownerSessions;
  if (review.conversion === "fresh") return [operatorAdmin ? ACCOUNT_FRESH_RECORD_FROM_57 : ACCOUNT_FRESH_RECORD, recordGrantsNothing];
  if (review.conversion === "recorded") {
    return [
      `Owner accounts were converted to human accounts by an earlier upgrade: ${list(review.owners)}. Nothing is converted again.`,
      sessions.active === 0
        ? `Owner-session credentials: ${sessions.revoked} stored, every one revoked and kept as history; none is accepted or issued again.`
        : `Owner-session credentials: ${sessions.active} active and ${sessions.revoked} revoked before the plan. The authority reset revokes the active ones; every one stays as revoked history, and none is accepted or issued again.`,
      recordGrantsNothing,
    ];
  }
  return [
    `Convert every owner principal to an ordinary human account, keeping its ID, status, history, provider mapping, password and factors: ${list(review.owners)}.`,
    `Owner-session credentials: ${sessions.active} active and ${sessions.revoked} revoked before the plan. The authority reset revokes the active ones; every one stays as revoked history, and none is accepted or issued again: a former owner signs in as a human account through the authentication provider. No principal of kind owner remains.`,
    review.admin.decision === "grant"
      ? `The single active former owner ${ident(review.admin.accountId)} holds the installation admin grant this plan writes.`
      : `No former owner holds admin after the upgrade (${review.admin.reason === "already_converted" ? "already converted" : NO_ADMIN[review.admin.reason]}). ${operatorAdmin ? ACCOUNT_FIRST_ADMIN_BY_OPERATOR : ACCOUNT_NO_ADMIN_GRANT}`,
    "The security fence's owner identity is recorded once from these IDs. The record never grants a right, and no later upgrade or quarantine grants one from it.",
  ];
}

/** The account domain of the upgrade: from target 57 on, after the operator domain, with no decision keys. */
export const ACCOUNT_ACT_DOMAIN: UpgradeActDomain<AccountDecisions, AccountReview> = Object.freeze({
  name: "accounts",
  minimumTarget: OWNER_CONTINUITY_VERSION,
  decisionKeys: Object.freeze([] as string[]),
  decisions: decisionsSchema as unknown as z.ZodType<AccountDecisions>,
  review: reviewSchema as unknown as z.ZodType<AccountReview>,
  kinds,
  normalise: normaliseAccountDecisions,
  propose: proposeAccounts,
  describe: describeAccounts,
});

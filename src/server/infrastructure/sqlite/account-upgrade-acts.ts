import type Database from "better-sqlite3";
import { z } from "zod";
import { schemaTarget } from "./migration-registry";
import { OWNER_CONTINUITY_LIMIT, OWNER_CONTINUITY_VERSION, OwnerContinuityError, ownerIdentityOf, readOwnerIdentity } from "./owner-continuity-migration";
import {
  canonicalJson, escapeDisplay, FindingList, UPGRADE_FINDINGS_LIMIT, UpgradeError,
  type UpgradeAct, type UpgradeActContext, type UpgradeActDomain, type UpgradeActKind, type UpgradeProposalContext,
} from "./upgrade-contract";

/**
 * The account act of the explicit offline upgrade (from target 57 on, not
 * registered anywhere outside the upgrade): owner accounts become ordinary
 * human accounts, once, with the security fence's owner identity carried by
 * the continuity record of step 57 (`owner-continuity-migration.ts`).
 *
 * The domain takes no decision. Its proposal reads the principals of kind
 * `owner` in SQLite's `ORDER BY id` order (the order the fence's identity has
 * always used) and, from 57, the continuity record:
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
 *   grant, the next upgrade grants none, because no owner exists any more;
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
/** The ID rule of a member and of `account_grants.account_id`. */
function accountId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !value.includes("\u0000") && Buffer.byteLength(value, "utf8") <= 640 && [...value].length <= 160;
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
const owner = z.object({ id: z.string().refine(accountId), status: z.enum(["active", "revoked"]) }).strict();
const convertPayload = z.object({ owners: z.array(owner).max(OWNER_CONTINUITY_LIMIT), admin: z.string().refine(accountId).nullable() }).strict();
export type ConvertOwnersPayload = z.infer<typeof convertPayload>;
const sessions = z.object({ active: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), revoked: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER) }).strict();
const reviewSchema = z.object({
  /** `convert`: this plan converts the owners listed; `recorded`: an earlier upgrade converted the members listed. */
  conversion: z.enum(["convert", "recorded"]),
  /** The owners converted (their status now), or the recorded members (their status when converted), in `ORDER BY id` order. */
  owners: z.array(owner).max(OWNER_CONTINUITY_LIMIT),
  admin: z.union([
    z.object({ decision: z.literal("grant"), accountId: z.string().refine(accountId) }).strict(),
    z.object({ decision: z.literal("none"), reason: z.enum(["no_owner", "owner_not_active", "several_owners", "already_converted"]) }).strict(),
  ]),
  /** Owner sessions as stored before the plan: every one ends revoked and stays as history. */
  ownerSessions: sessions,
}).strict();
export type AccountReview = z.infer<typeof reviewSchema>;

/** A precondition or postcondition of the act that does not hold: the transaction aborts. The message carries no value. */
function actFailed(): never { throw new Error(`Upgrade act ${CONVERT_OWNERS} found the database other than its plan requires.`); }
const present = (database: Database.Database, sql: string, ...parameters: unknown[]) => Boolean(database.prepare(sql).get(...parameters));

/** Every principal of kind `owner`, in `ORDER BY id` order (at most one more than the limit). */
function owners(database: Database.Database): Array<{ id: unknown; status: unknown }> {
  return database.prepare(`SELECT id,status FROM remote_principals WHERE kind='owner' ORDER BY id LIMIT ${OWNER_CONTINUITY_LIMIT + 1}`).all() as Array<{ id: unknown; status: unknown }>;
}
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
  const rows = owners(database);
  if (rows.length > OWNER_CONTINUITY_LIMIT) {
    const bounds = new FindingList();
    bounds.add("remote_principals", "owner", `more than ${OWNER_CONTINUITY_LIMIT} principals of kind owner`);
    bounds.raise("upgrade_plan_bounds");
  }
  const malformed = new FindingList();
  for (const row of rows) {
    if (!accountId(row.id) || (row.status !== "active" && row.status !== "revoked")) {
      malformed.add("remote_principals", escapeDisplay(row.id) ?? `<${typeof row.id}>`, "an owner's ID or status cannot be kept by a human account");
    }
  }
  malformed.raise("upgrade_authority_malformed");
  const list = rows as Array<{ id: string; status: "active" | "revoked" }>;
  const stored = ownerSessions(database);
  // Below step 57 neither table exists; from 57 (inside the schema transaction, or a pending database already at 57) both do.
  const structure = context.schemaVersion >= OWNER_CONTINUITY_VERSION ? tables(database) : new Set<string>();
  if (context.schemaVersion >= OWNER_CONTINUITY_VERSION && structure.size !== 2) {
    const missing = new FindingList();
    missing.add("owner_continuity", "structure", "the step-57 owner conversion tables are missing");
    missing.raise("upgrade_authority_malformed");
  }
  const recorded = structure.size === 2 && present(database, "SELECT 1 FROM owner_continuity");
  const members = structure.size === 2 ? database.prepare(`SELECT principal_id AS id,source_status AS status FROM owner_continuity_members ORDER BY principal_id LIMIT ${UPGRADE_FINDINGS_LIMIT}`).all() as Array<{ id: string; status: "active" | "revoked" }> : [];
  if (recorded) {
    const refused = new FindingList();
    for (const row of list) refused.add("remote_principals", escapeDisplay(row.id) ?? "", "a principal of kind owner exists beside the recorded owner conversion");
    let consistent = true;
    try { readOwnerIdentity(database); } catch (error) { if (!(error instanceof OwnerContinuityError)) throw error; consistent = false; }
    if (!consistent && list.length === 0) refused.add("owner_continuity", "1", "the recorded owner conversion does not match its converted accounts");
    refused.raise("upgrade_authority_malformed");
    return { acts: [], review: { conversion: "recorded", owners: members, admin: { decision: "none", reason: "already_converted" }, ownerSessions: stored } };
  }
  if (members.length > 0) {
    const refused = new FindingList();
    refused.add("owner_continuity_members", escapeDisplay(members[0].id) ?? "", "a converted owner is recorded without the owner conversion");
    refused.raise("upgrade_authority_malformed");
  }
  const admin = adminRule(list);
  return {
    acts: [{ kind: CONVERT_OWNERS, payload: { owners: list.map(row => ({ id: row.id, status: row.status })), admin: admin.decision === "grant" ? admin.accountId : null } }],
    review: { conversion: "convert", owners: list.map(row => ({ id: row.id, status: row.status })), admin, ownerSessions: stored },
  };
}

/**
 * `convert_owners`: re-checks at execution, after every earlier act of the
 * plan, then converts and records. See the module comment.
 */
function executeConvert(database: Database.Database, payload: ConvertOwnersPayload, context: UpgradeActContext): void {
  gate();
  const rows = owners(database);
  if (canonicalJson(rows) !== canonicalJson(payload.owners)) actFailed();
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
/** The operator's lines for the act and its review. */
export function describeAccounts(_acts: readonly UpgradeAct[], review: AccountReview): string[] {
  if (review.conversion === "recorded") {
    return [
      `Owner accounts were converted to human accounts by an earlier upgrade: ${list(review.owners)}. Nothing is converted again.`,
      "No admin grant is derived from that record: an installation without an admin gets its first admin from the local operator.",
    ];
  }
  return [
    `Convert every owner principal to an ordinary human account, keeping its ID, status, history, provider mapping, password and factors: ${list(review.owners)}.`,
    `Owner sessions: ${review.ownerSessions.active} active and ${review.ownerSessions.revoked} revoked before the plan; all end revoked and stay readable as history. No owner principal or owner session exists afterwards.`,
    review.admin.decision === "grant"
      ? `The single active former owner ${ident(review.admin.accountId)} keeps the installation admin grant written by this plan.`
      : "No former owner holds admin after the upgrade; the local operator creates the first admin.",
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

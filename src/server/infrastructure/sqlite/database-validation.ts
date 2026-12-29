import { claimCutoverViolation } from "./claim-cutover-migration";
import { validateHumanConfigurationHistory } from "./human-configuration-queries";
import { humanRuntimePermissionsSchema, runtimeMembershipSetSchema } from "@/shared/contracts/runtime-memberships";
import type Database from "better-sqlite3";
import { TestRunQueries } from "./test-run-queries";
import { readStoredPolicy } from "./authentication-policy-record";
import { projectMappingViolation } from "./mapping-structure-migration";
import { accountGrantsViolation } from "./account-grants-migration";
import { operatorPrincipalViolation } from "./operator-principal-migration";
import { ownerContinuityViolation } from "./owner-continuity-migration";
import { roleRevisionViolation } from "./role-revision-migration";
import { coordinationSessionViolation } from "./coordination-session-migration";
import { claimSlotViolation } from "./registration-claim-slot-migration";
import { knowledgeImportOriginViolation } from "./knowledge-import-origin-migration";

/** The text of every application invariant refusal; the rule is a fixed name, never a stored value. */
const invariantMessage = (rule: string) => `SQLite application invariant failed (${rule}); startup stopped.`;
/** Step 57's two owner rules, as `ownerContinuityViolation` names them. */
export type OwnerContinuityInvariantRule = "owner continuity" | "owner session";
/**
 * The refusal of one of step 57's owner rules, `owner continuity` or `owner
 * session` (and only of those): the same text and behaviour as every other
 * invariant refusal, typed so that the explicit offline commands can
 * recognise it when their own opening of the database throws it, before the
 * requested action's plan, backup, witness or commit (`upgrade-maintenance.ts`,
 * `security-maintenance.ts`). Every other caller of {@link validateDatabase}
 * receives it as the plain refusal it was.
 */
export class OwnerContinuityInvariantError extends Error {
  constructor(rule: OwnerContinuityInvariantRule) { super(invariantMessage(rule)); }
}

export function validateDatabase(database: Database.Database, version: number): void {
  const integrity = database.pragma("integrity_check(1)") as Array<{ integrity_check: string }>;
  if (integrity.length !== 1 || integrity[0].integrity_check !== "ok") throw new Error("SQLite integrity check failed; startup stopped.");
  if (database.prepare("PRAGMA foreign_key_check").get()) throw new Error("SQLite foreign key check failed; startup stopped.");
  const fail = (rule: string) => { throw new Error(invariantMessage(rule)); };
  if (version >= 49) {
    const rows = database.prepare("SELECT singleton,installation,epoch FROM security_checkpoint LIMIT 2").all() as Array<{singleton:number;installation:string;epoch:string}>;
    if (rows.length !== 1 || rows[0].singleton !== 1 || !/^[0-9a-f]{64}$/.test(rows[0].installation) || !/^[0-9a-f]{64}$/.test(rows[0].epoch)) fail("security checkpoint");
  }
  // Step 50: exactly one marker row, a known state and a canonical timestamp.
  // `pending` records no plan; `complete` records the applied plan's hash, or none
  // on a fresh installation (which never needed one). The timestamp must be a real
  // instant: SQLite's parser accepts hour 24 and `%H` prints it back, so the value is
  // compared with the formatting of its own Julian day, which normalises it.
  if (version >= 50) {
    const rows = database.prepare(`SELECT singleton,state,plan_hash,changed_at IS strftime('%Y-%m-%dT%H:%M:%fZ',julianday(changed_at)) AS canonical
      FROM upgrade_marker LIMIT 2`).all() as Array<{singleton:unknown;state:unknown;plan_hash:unknown;canonical:number}>;
    const plan = rows[0]?.plan_hash;
    if (rows.length !== 1 || rows[0].singleton !== 1 || (rows[0].state !== "pending" && rows[0].state !== "complete") || rows[0].canonical !== 1
      || (rows[0].state === "pending" ? plan !== null : plan !== null && !(typeof plan === "string" && /^[0-9a-f]{64}$/.test(plan)))) fail("upgrade marker");
  }
  // Step 51: the mapping clock, the stamps and parents of registrations
  // and remote identities, and the decision journal (see mapping-structure-migration.ts).
  if (version >= 51) {
    const rule = projectMappingViolation(database);
    if (rule) fail(rule);
  }
  // Step 52: the shape of every stored grant (see account-grants-migration.ts).
  // An existing account and project are the foreign-key check's above. Who may hold a
  // role is not checked here: the contract re-validates each grant on every evaluation,
  // so one inconsistent row refuses only itself instead of stopping the installation.
  if (version >= 52) {
    const rule = accountGrantsViolation(database);
    if (rule) fail(rule);
  }
  // Step 56: the reserved operator author exists exactly once, as written, whenever the
  // upgrade marker is complete (a pending marker awaits the upgrade's act), and no
  // authority row names it (see operator-principal-migration.ts). Nothing creates it here.
  if (version >= 56) {
    const marker = database.prepare("SELECT state FROM upgrade_marker WHERE singleton=1").pluck().get();
    const rule = operatorPrincipalViolation(database, marker, version);
    if (rule) fail(rule);
  }
  // Step 57: owners are human accounts. A complete marker needs the continuity record; with it no
  // principal of kind owner and no usable owner session exists, and the recorded identity matches
  // the converted accounts (see owner-continuity-migration.ts). A pending marker without the record
  // leaves the old rows for the explicit upgrade. Nothing is converted or granted here.
  if (version >= 57) {
    const marker = database.prepare("SELECT state FROM upgrade_marker WHERE singleton=1").pluck().get();
    const rule = ownerContinuityViolation(database, marker);
    if (rule === "owner continuity" || rule === "owner session") throw new OwnerContinuityInvariantError(rule);
    if (rule) fail(rule);
  }
  // Step 58: every role-set revision has its shape, and every subject that holds a grant has
  // one, so that the absent revision '0' always means an empty set (see role-revision-migration.ts).
  // Nothing is written or repaired here.
  if (version >= 58) {
    const rule = roleRevisionViolation(database);
    if (rule) fail(rule);
  }
  // Step 59: every coordination session has its shape (binding and deadlines included) and the
  // table holds at most its physical capacity (see coordination-session-migration.ts). Expired
  // and closed rows are ordinary. Nothing is deleted or repaired here.
  if (version >= 59) {
    const rule = coordinationSessionViolation(database);
    if (rule) fail(rule);
  }
  if (version >= 61) {
    const rule = claimCutoverViolation(database);
    if (rule) fail(rule);
  }
  // Step 60: the claim slot floor has its one row, and every claim slot has its shape (active or
  // inactive, the holder's binding, the expiry after the acquisition, the revision bounds; see
  // registration-claim-slot-migration.ts). Elapsed active slots are ordinary. Nothing is repaired here.
  if (version >= 60) {
    const rule = claimSlotViolation(database);
    if (rule) fail(rule);
  }
  // Step 64: every import origin has IDs a release could have written, and a project has one old ID
  // for all of them (see knowledge-import-origin-migration.ts). An absent origin is ordinary.
  if (version >= 64) {
    const rule = knowledgeImportOriginViolation(database);
    if (rule) fail(rule);
  }
  if (version >= 4 && database.prepare(`SELECT 1 FROM reservations WHERE released_at IS NULL AND NOT (
    (kind='human' AND expires_at IS NULL AND maximum_expires_at IS NULL AND token_hash IS NULL)
    OR (kind='agent' AND expires_at IS NOT NULL AND maximum_expires_at IS NOT NULL AND token_hash IS NOT NULL AND idempotency_key IS NOT NULL)) LIMIT 1`).get()) fail("active lease");
  // Scoped leases bind both principal and credential; older and human leases bind neither.
  if (version >= 36 && database.prepare(`SELECT 1 FROM reservations WHERE (principal_id IS NULL) <> (credential_id IS NULL)
    OR (principal_id IS NOT NULL AND kind <> 'agent') LIMIT 1`).get()) fail("lease binding");
  if (version >= 37 && database.prepare("SELECT 1 FROM projects WHERE typeof(configuration_revision) <> 'integer' OR configuration_revision < 0 LIMIT 1").get()) fail("configuration revision");
  // Historical provider mappings remain owner-only; ordinary humans begin at schema 42.
  if (version >= 38 && database.prepare(`SELECT 1 FROM authentication_provider_subjects s
    JOIN remote_principals p ON p.id=s.principal_id WHERE ${version >= 42 ? "p.kind NOT IN ('owner','human')" : "p.kind<>'owner'"} LIMIT 1`).get()) fail("provider subject principal");
  // From step 57 an owner session may also belong to a converted owner, now a human account; it stays revoked history.
  if (version >= 42 && database.prepare(`SELECT 1 FROM principal_credentials c JOIN remote_principals p ON p.id=c.principal_id
    WHERE (c.kind='owner_session' AND p.kind<>'owner' AND ${version >= 57 ? "NOT (p.kind='human' AND EXISTS(SELECT 1 FROM owner_continuity_members m WHERE m.principal_id=p.id))" : "1"})
      OR (c.kind='agent_token' AND p.kind<>'agent')
      OR (c.kind='worker_token' AND p.kind<>'worker') LIMIT 1`).get()) fail("credential principal kind");
  if (version >= 45 && database.prepare(`SELECT 1 FROM runtime_human_memberships m
    JOIN remote_principals p ON p.id=m.principal_id WHERE p.kind NOT IN ('owner','human') LIMIT 1`).get()) fail("runtime membership principal");
  if (version >= 46) {
    // Expanded schema48 permissions must never legitimize previously invalid stored grants.
    const supportedPermissions = (value: unknown) => {
      const parsed = humanRuntimePermissionsSchema.safeParse(value);
      return parsed.success && (version >= 48 || parsed.data.every(action => action !== "profiles:select" && action !== "config:write"));
    };
    for (const m of database.prepare("SELECT * FROM runtime_human_memberships").all() as Array<{principal_id:string;project_id:string;role:string;permissions_json:string}>) {
      let permissions: unknown;
      try { permissions = JSON.parse(m.permissions_json); } catch { fail("runtime membership permissions"); }
      if (!supportedPermissions(permissions) || !runtimeMembershipSetSchema.safeParse({ principalId: m.principal_id, scope: {kind:"runtime-project",id:m.project_id}, role:m.role,permissions,expectedRevision:0 }).success) fail("runtime membership permissions");
    }
    for (const lease of database.prepare("SELECT permissions_json FROM human_runtime_leases").all() as Array<{permissions_json:string}>) {
      let permissions: unknown;
      try { permissions=JSON.parse(lease.permissions_json); } catch { fail("human lease permissions"); }
      if (!supportedPermissions(permissions)) fail("human lease permissions");
    }
    if (database.prepare(`SELECT 1 FROM human_runtime_leases h JOIN reservations r ON r.id=h.reservation_id
      JOIN remote_principals p ON p.id=h.principal_id WHERE r.provider_bound<>1 OR r.kind<>'human'
      OR p.kind NOT IN ('human','owner') OR h.fingerprint<>r.request_fingerprint OR r.owner<>('human:'||h.principal_id) OR h.expires_at<=r.created_at OR h.maximum_expires_at>h.session_deadline
      OR h.expires_at IS NOT strftime('%Y-%m-%dT%H:%M:%fZ',h.expires_at)
      OR h.maximum_expires_at IS NOT strftime('%Y-%m-%dT%H:%M:%fZ',h.maximum_expires_at)
      OR h.session_deadline IS NOT strftime('%Y-%m-%dT%H:%M:%fZ',h.session_deadline)
      OR h.maximum_expires_at>strftime('%Y-%m-%dT%H:%M:%fZ',r.created_at,'+8 hours') LIMIT 1`).get()) fail("human lease binding");
    if (database.prepare(`SELECT 1 FROM reservations WHERE provider_bound=1 AND (kind<>'human' OR token_hash IS NOT NULL
      OR principal_id IS NOT NULL OR credential_id IS NOT NULL OR request_fingerprint IS NULL) LIMIT 1`).get()) fail("human lease marker");
  }
  if (version >= 48) {
    try { validateHumanConfigurationHistory(database); } catch { fail("human configuration context"); }
  }
  if (version >= 47) {
    const runs = new TestRunQueries(database);
    for (const row of database.prepare("SELECT id FROM test_runs WHERE provider_bound=1 UNION SELECT run_id AS id FROM human_test_run_requesters").iterate() as Iterable<{id:string}>) {
      try { runs.getHumanTestRunRequester(row.id); } catch { fail("human test attribution"); }
    }
  }
  // Evidence and trust describe one provider account. Selected-protection flags are
  // checked per account at every decision, so one inconsistent row refuses only itself.
  if (version >= 40 && database.prepare(`SELECT 1 FROM authentication_session_evidence e
    JOIN "authentication_ba_session" s ON s."id"=e.session_id WHERE s."userId"<>e.subject LIMIT 1`).get()) fail("session evidence subject");
  if (version >= 40 && database.prepare(`SELECT 1 FROM authentication_passkey_trust t
    JOIN "authentication_ba_passkey" c ON c."id"=t.native_id WHERE c."userId"<>t.subject OR c."credentialID"<>t.credential_id LIMIT 1`).get()) fail("passkey trust subject");
  // A marker never authorizes, but malformed state must not reach destructive recovery. A native
  // row without a marker is unclassified and valid; only a marker makes a claim to check here.
  if (version >= 41 && database.prepare(`SELECT 1 FROM authentication_session_issuance i
    LEFT JOIN authentication_session_evidence e ON e.session_id=i.session_id
    LEFT JOIN "authentication_ba_session" s ON s."id"=i.session_id
    WHERE i.state NOT IN ('pending','may_publish') OR e.session_id IS NULL OR s."id" IS NULL OR e.original_deadline<>i.original_deadline
      OR i.original_deadline IS NOT strftime('%Y-%m-%dT%H:%M:%fZ',i.original_deadline) LIMIT 1`).get()) fail("session issuance");
  if (version >= 44 && database.prepare(`SELECT 1 FROM test_run_requesters b
    JOIN test_runs r ON r.id=b.run_id JOIN principal_credentials c ON c.id=b.credential_id
    JOIN remote_principals p ON p.id=b.principal_id
    WHERE r.project_id<>b.project_id OR r.actor<>b.session_owner OR c.principal_id<>b.principal_id
      OR c.kind<>'agent_token' OR p.kind<>'agent' LIMIT 1`).get()) fail("test requester binding");
  if (version >= 25) {
    // The historical reader: a released database may hold the retired legacy mode, which only ordinary admission refuses.
    try { readStoredPolicy(database); } catch { fail("authentication policy"); }
    if (!database.prepare("SELECT 1 FROM remote_principals WHERE id='installation' AND kind='installation' AND status='active'").get()) fail("installation principal");
  }
  if (version >= 19) {
    if (database.prepare(`SELECT 1 FROM knowledge_replies r JOIN knowledge_threads t ON t.id=r.thread_id
      WHERE r.project_id<>t.project_id LIMIT 1`).get()) fail("reply project");
    const records = `SELECT 'thread' kind,id,project_id FROM knowledge_threads
      UNION ALL SELECT 'reply',id,project_id FROM knowledge_replies
      UNION ALL SELECT 'task',id,project_id FROM knowledge_tasks`;
    // Relation readers deliberately retain unavailable/foreign endpoints and hide their data.
    if (version >= 21 && database.prepare(`WITH records AS (${records} UNION ALL SELECT 'memory',id,project_id FROM knowledge_memories)
      SELECT 1 FROM knowledge_attachments a WHERE NOT EXISTS(SELECT 1 FROM records r
        WHERE r.kind=a.record_kind AND r.id=a.record_id AND r.project_id=a.project_id) LIMIT 1`).get()) fail("attachment target");
  }
  if (version >= 22 && database.prepare(`SELECT 1 FROM knowledge_import_batches WHERE cursor>total_items
    OR (status='published' AND (cursor<>total_items OR published_at IS NULL)) LIMIT 1`).get()) fail("import progress");
}

export function configureDurability(database: Database.Database): void {
  database.pragma("journal_mode = WAL");
  database.pragma("synchronous = FULL");
  database.pragma("foreign_keys = ON");
  database.pragma("busy_timeout = 3000");
  assertDurability(database);
}
export function assertDurability(database: Database.Database): void {
  if (database.pragma("journal_mode", { simple: true }) !== "wal"
    || database.pragma("synchronous", { simple: true }) !== 2
    || database.pragma("foreign_keys", { simple: true }) !== 1
    || database.pragma("busy_timeout", { simple: true }) !== 3000) {
    throw new Error("SQLite effective durability settings differ from WAL/FULL/FK/3000ms; startup stopped.");
  }
}

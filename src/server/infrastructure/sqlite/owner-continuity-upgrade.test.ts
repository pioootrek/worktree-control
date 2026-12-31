// test-tier: heavy (file fixtures and full upgrade cycles)
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveAppPaths, type AppPaths } from "../../paths";
import { acquireControllerLock } from "../../controller-lock";
import { ownedFixtureDatabase, unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { createControllerBackup, restoreControllerBackup } from "../../controller-backup";
import { acknowledgeRecoveredBackupHandoff, preflightSecurityRecoveryHandoff } from "../../modules/backups";
import { SqliteStateStore } from "./sqlite-state-store";
import { OWNER_CONTINUITY_GUIDANCE, SecurityFence, SecurityFenceError, SecurityFenceOwnerContinuityError, SecurityFenceOwnerContinuityOpeningError, securityFenceRoot } from "./security-fence";
import { OwnedSqliteDatabase } from "./owned-database";
import { OwnerContinuityInvariantError, validateDatabase } from "./database-validation";
import { inspectSchema } from "./schema-inspection";
import { establishSqliteSecurityFence, maintainSqliteSecurityFence } from "./security-maintenance";
import { applySqliteUpgrade, inspectSqliteUpgrade, type UpgradeBackup, type UpgradeInspection } from "./upgrade-maintenance";
import { upgradePlanHash, upgradePlanPath, type UpgradePlan } from "./upgrade-plan";
import {
  ACCOUNT_FIRST_ADMIN_BY_OPERATOR, ACCOUNT_FRESH_RECORD, ACCOUNT_FRESH_RECORD_FROM_57, ACCOUNT_RECORD_GRANTS_NOTHING, ACCOUNT_RECORD_GRANTS_NOTHING_OPERATOR_ADMIN, ACCOUNT_ROLE_GRANTS_TARGET,
  CONVERT_OWNERS, describeAccounts, type AccountReview,
} from "./account-upgrade-acts";
import { ROLE_REVISION_VERSION } from "./role-revision-migration";
import { GRANT_ADMIN, REISSUE_CREDENTIALS, REISSUE_CREDENTIALS_RETIRED_OWNER } from "./authority-upgrade-acts";
import { OWNER_CONTINUITY_NEXT_STEP, OWNER_CONTINUITY_OPENING_GUIDANCE, UNSUPPORTED_ACCOUNT_ID_NEXT_STEP, UpgradeOwnerContinuityOpeningError } from "./upgrade-contract";
import { hash } from "./security-fence-record";
import { ownerContinuityFailure, ownerContinuityTriggers, readOwnerIdentity } from "./owner-continuity-migration";
import { createFencedAt49, createFencedDatabase } from "./fixtures/released-schema";
import { resumeFixtureSecurity } from "./fixtures/protected-security";
import { runSecurityFenceCommand } from "../../../cli/security-fence";
import { runUpgradeCommand, UPGRADE_FAILED, upgradeErrorBody } from "../../../cli/upgrade";
import { providerAdminErrorBody } from "../../modules/authentication";

/**
 * Step 57 (D3-1a) through the offline maintenance: the explicit upgrade's
 * `convert_owners` act turns every owner into a human account once, keeping
 * IDs, statuses, history and provider mappings, revoking owner sessions as
 * history, and granting admin only to exactly one owner in total that is
 * active (the authority domain's rule, bound in the plan and checked again at
 * apply). The fence's owner identity is the same in the witness before and
 * after the converting COMMIT, across ordinary writes (disabling a converted
 * account included), startup, a prepared write's recovery, quarantine, a
 * restore and interrupted upgrades. Nothing is converted by `auth fence
 * resume`, and nothing is granted again from the record after a quarantine.
 * Synthetic fixtures only.
 */
const CYCLE = 60_000;
const AT = "2026-12-01T00:00:00.000Z";
const HANDOFF = { preflight: (database: string) => { preflightSecurityRecoveryHandoff(database); }, acknowledge: acknowledgeRecoveredBackupHandoff };
const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const installation = (): AppPaths => { const root = mkdtempSync(join(tmpdir(), "owner-continuity-")); roots.push(root); return resolveAppPaths(join(root, "data")); };
const canonical = (paths: AppPaths) => join(realpathSync(paths.dataDirectory), "state.sqlite3");
const witnessFile = (paths: AppPaths) => join(securityFenceRoot(canonical(paths)), "witness.json");
const witness = (paths: AppPaths) => (JSON.parse(readFileSync(witnessFile(paths), "utf8")) as { payload: { format: number; state: string; owner: string | null; upgrade?: { plan: string } } }).payload;
const backups = (paths: AppPaths, calls = { count: 0 }, schemaCeiling?: number): UpgradeBackup => async source => {
  calls.count++;
  const destination = join(paths.dataDirectory, "..", `backup-${randomUUID()}`);
  return { root: destination, manifest: await createControllerBackup(source, destination, { applicationVersion: "test", attachmentDirectory: paths.knowledgeAttachmentDirectory, schemaCeiling }) };
};
const raw = <T,>(paths: AppPaths, read: (database: Database.Database) => T): T => {
  const database = new Database(paths.databasePath, { readonly: true, fileMustExist: true });
  try { return read(database); } finally { database.close(); }
};
/** The review's act lines: an inspection without them fails here instead of passing a negative match vacuously. */
const requireActs = (inspection: UpgradeInspection): string[] => {
  if (!inspection.acts) throw new Error("expected the upgrade review to state its acts");
  return inspection.acts;
};
async function failure<T = { code: string; committed?: boolean }>(operation: () => unknown): Promise<T> {
  try { await operation(); } catch (error) { return error as T; }
  throw new Error("expected a refusal");
}
const code = (operation: () => unknown) => { try { operation(); } catch (error) { return (error as { code?: unknown }).code; } return "admitted"; };
/**
 * Whether `database` is open on the installation's own file, by device and inode. The upgrade first runs its whole
 * transaction on a private copy of the backup, so a fault meant for after the pending witness names its file.
 */
const onSource = (paths: AppPaths, database: Database.Database) => {
  if (database.memory) return false;
  const source = statSync(paths.databasePath), opened = statSync(database.name, { throwIfNoEntry: false });
  return opened !== undefined && opened.dev === source.dev && opened.ino === source.ino;
};
/** Writes outside the owner, then confirms the fence over the result, as a fixture of an older build would leave it. */
function write(paths: AppPaths, sql: string): void {
  const database = unmanagedFixtureDatabase(paths.databasePath);
  try { database.exec(sql); SecurityFence.attach(canonical(paths), database, true); } finally { database.close(); }
}
/** `auth fence resume` at the supported target (or `target`) of a trusted database, after removing its witness. */
function resumeAt(paths: AppPaths, target?: number) {
  rmSync(witnessFile(paths));
  const status = maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF, target);
  return maintainSqliteSecurityFence(paths, { action: "resume", expect: status.preflight, mode: "token" }, HANDOFF, target);
}
/** Inspect and apply at the supported target (or an explicit lower `target`). */
async function upgrade(paths: AppPaths, calls = { count: 0 }, target?: number) {
  const inspection = inspectSqliteUpgrade(paths, target);
  expect(inspection).toMatchObject({ state: "upgrade_needed", target: target ?? 64 });
  return { inspection, result: await applySqliteUpgrade(paths, { expect: inspection.planHash! }, backups(paths, calls, target), target) };
}

type Owner = { id: string; status: "active" | "revoked" };
/** Owners with history, a provider mapping and an active and a revoked owner session for the first; a human and an agent beside them. */
function seed(owners: readonly Owner[]): string {
  const rows = owners.map(owner => `('${owner.id}','owner','${owner.status}')`);
  const first = owners[0]?.id;
  return `INSERT OR IGNORE INTO remote_principals(id,kind,status) VALUES('installation','installation','active');
    INSERT INTO remote_principals(id,kind,status) VALUES ${[...rows, "('human-1','human','active')", "('agent-1','agent','active')"].join(",")};
    ${first ? `INSERT INTO principal_credentials(id,principal_id,kind,label,token_prefix,verifier_hash,status,created_at,revoked_at) VALUES
      ('session-active','${first}','owner_session','Owner','wts_a','${"a".repeat(64)}','active','${AT}',NULL),
      ('session-revoked','${first}','owner_session','Owner','wts_b','${"b".repeat(64)}','revoked','${AT}','${AT}');
    INSERT INTO authentication_ba_user(id,name,email,emailVerified,createdAt,updatedAt,twoFactorEnabled) VALUES('subject-1','Owner','owner@fixture.invalid',0,'now','now',1);
    INSERT INTO authentication_ba_account(id,accountId,providerId,userId,password,accessToken,createdAt,updatedAt) VALUES('account-1','subject-1','credential','subject-1','password-hash','access','now','now');
    INSERT INTO authentication_ba_two_factor(id,secret,backupCodes,userId,verified) VALUES('factor-1','ciphertext','codes','subject-1',1);
    INSERT INTO authentication_provider_subjects(provider_id,subject,principal_id,status,linked_at,revoked_at) VALUES('better-auth','subject-1','${first}','active','${AT}',NULL);
    INSERT INTO knowledge_projects(id,name,status,revision,created_at,updated_at) VALUES('project-a','A','active',1,'${AT}','${AT}');
    INSERT INTO knowledge_history(id,project_id,record_kind,record_id,operation,previous_json,principal_id,authentication_method,revision,created_at) VALUES
      (4,'project-a','project','project-a','created',NULL,'${first}','owner_session',1,'${AT}');` : ""}`;
}
const principals = (paths: AppPaths) => raw(paths, database => database.prepare("SELECT rowid AS position,id,kind,status FROM remote_principals WHERE id<>'operator' ORDER BY rowid").all() as Array<{ id: string; kind: string }>);
const converted = (rows: Array<{ kind: string }>) => rows.map(row => row.kind === "owner" ? { ...row, kind: "human" } : row);
const grants = (paths: AppPaths) => raw(paths, database => database.prepare("SELECT account_id,role,scope_kind,project_id FROM account_grants ORDER BY rowid").all());
const continuity = (paths: AppPaths) => raw(paths, database => ({
  record: database.prepare("SELECT format,origin,owners,identity,plan_hash FROM owner_continuity").all(),
  members: database.prepare("SELECT principal_id,source_status FROM owner_continuity_members ORDER BY principal_id").all(),
}));
const sessions = (paths: AppPaths) => raw(paths, database => database.prepare("SELECT id,principal_id,status,revoked_at IS NOT NULL AS revoked FROM principal_credentials WHERE kind='owner_session' ORDER BY id").all());
/** The provider mapping with the password and the second factor of its user, which the conversion keeps. */
const mappings = (paths: AppPaths) => raw(paths, database => database.prepare(`SELECT s.provider_id,s.subject,s.principal_id,a.password,f.secret FROM authentication_provider_subjects s
  LEFT JOIN authentication_ba_account a ON a.userId=s.subject LEFT JOIN authentication_ba_two_factor f ON f.userId=s.subject ORDER BY s.subject`).all());
const ownerHistory = (paths: AppPaths) => raw(paths, database => database.prepare("SELECT id,principal_id,authentication_method FROM knowledge_history WHERE authentication_method='owner_session' ORDER BY id").all());
/** Step 57's tables present in the database, by name: none below 57. */
const continuityTables = (paths: AppPaths) => raw(paths, database =>
  database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('owner_continuity','owner_continuity_members') ORDER BY name").pluck().all());
const markerState = (paths: AppPaths) => raw(paths, database => database.prepare("SELECT state FROM upgrade_marker").pluck().get());
const identity = (paths: AppPaths) => raw(paths, readOwnerIdentity);
/** `auth fence <args>` through the command, as the operator runs it, and its JSON output. */
async function fenceCommand(paths: AppPaths, ...args: string[]): Promise<Record<string, unknown>> {
  const lines: string[] = [];
  await runSecurityFenceCommand(["fence", ...args], paths, line => { lines.push(line); });
  return JSON.parse(lines.join("\n")) as Record<string, unknown>;
}
/** The public body of a refused `auth fence <args>`, as the CLI prints it. */
async function fenceRefusal(paths: AppPaths, ...args: string[]) {
  return providerAdminErrorBody(await failure<unknown>(() => runSecurityFenceCommand(["fence", ...args], paths, () => undefined)));
}
/** The upgrade's state-refusal message with the owner continuity next step. */
const WRONG_STATE_OWNER_CONTINUITY = "upgrade_wrong_state: The database is not in the state this command needs. Next step: resolve the owner continuity failure.";

const CASES: Array<[string, Owner[], string | null, { decision: "grant"; accountId: string } | { decision: "none"; reason: string }]> = [
  ["no owner", [], null, { decision: "none", reason: "no_owner" }],
  ["one active owner", [{ id: "owner-1", status: "active" }], "owner-1", { decision: "grant", accountId: "owner-1" }],
  ["one revoked owner", [{ id: "owner-1", status: "revoked" }], "owner-1", { decision: "none", reason: "owner_not_active" }],
  ["several owners, one active", [{ id: "owner-b", status: "active" }, { id: "owner-a", status: "revoked" }], hash(["owner-a", "owner-b"]), { decision: "none", reason: "several_owners" }],
];
const sorted = (owners: Owner[]) => [...owners].sort((a, b) => a.id < b.id ? -1 : 1);
const NO_ADMIN_REASON: Readonly<Record<string, string>> = {
  no_owner: "no owner principal exists", owner_not_active: "the only owner principal is not active", several_owners: "more than one owner principal exists",
};
/** The account lines' guidance without an admin, written out: at 57 (and without a target), and from 58, where the role administration exists. */
const HISTORICAL_NO_ADMIN = "No operation of this release grants admin: in better-auth mode the local operator can list, create and disable accounts, "
  + "and an installation without an admin keeps none until a later release adds admin grants.";
const FIRST_ADMIN = "In better-auth mode the local operator can list, create and disable accounts and appoints the first admin: "
  + "read the human account with worktree-control account get HUMAN_ID, then run worktree-control admin-role grant HUMAN_ID --expected-revision REV "
  + "with that response's account.adminRevision as REV.";
const HISTORICAL_RECORD = `No admin grant is derived from that record. ${HISTORICAL_NO_ADMIN}`;
const RECORD = `No admin grant is derived from that record, now or by any later upgrade or quarantine. ${FIRST_ADMIN}`;
const HISTORICAL_FRESH = "This installation was created at schema 57 with an empty owner-continuity record: it never had an owner account, and nothing is converted.";
const FRESH = "This installation was created at schema 57 or later with an empty owner-continuity record: it never had an owner account, and nothing is converted.";

describe("owner conversion through the explicit upgrade from the released 49", () => {
  it.each(CASES)("%s: converts every owner once, keeps the fence's identity and grants admin only to a single active owner", async (_name, owners, expected, admin) => {
    const paths = installation(), calls = { count: 0 };
    createFencedAt49(paths.databasePath);
    write(paths, seed(owners));
    const before = { principals: principals(paths), mappings: mappings(paths), history: ownerHistory(paths) };
    expect(witness(paths).owner).toBe(expected);
    expect(identity(paths)).toBe(expected);
    const { inspection, result } = await upgrade(paths, calls);
    expect(inspection.review).toMatchObject({ accounts: { conversion: "convert", owners: sorted(owners), admin, ownerSessions: owners.length ? { active: 1, revoked: 1 } : { active: 0, revoked: 0 } } });
    expect(inspection.plan!.acts.at(-1)).toEqual({ kind: CONVERT_OWNERS, payload: { owners: sorted(owners), admin: admin.decision === "grant" ? admin.accountId : null } });
    expect(inspection.plan!.acts.filter(act => act.kind === GRANT_ADMIN)).toEqual(admin.decision === "grant" ? [{ kind: GRANT_ADMIN, payload: { accountId: admin.accountId } }] : []);
    // Without a single active owner nothing is granted: the review names the local operator's explicit grant, never an automatic one.
    if (admin.decision === "none") {
      expect(inspection.acts).toContain(`No former owner holds admin after the upgrade (${NO_ADMIN_REASON[admin.reason]}). ${FIRST_ADMIN}`);
      expect(requireActs(inspection).join("\n")).not.toMatch(/later release adds admin grants|the local operator creates the first admin|admin grant this plan writes/);
    } else {
      expect(requireActs(inspection).join("\n")).not.toMatch(/admin-role|adminRevision|appoints the first admin/);
    }
    expect(result).toMatchObject({ state: "current", schemaVersion: 64 });
    expect(calls.count).toBe(1);
    // IDs, rowids, statuses, mappings and history kept; only the kind changed.
    expect(principals(paths)).toEqual(converted(before.principals));
    expect(mappings(paths)).toEqual(before.mappings);
    if (owners.length) expect(before.mappings).toEqual([{ provider_id: "better-auth", subject: "subject-1", principal_id: owners[0].id, password: "password-hash", secret: "ciphertext" }]);
    expect(ownerHistory(paths)).toEqual(before.history);
    expect(sessions(paths)).toEqual(owners.length ? [
      { id: "session-active", principal_id: owners[0].id, status: "revoked", revoked: 1 }, { id: "session-revoked", principal_id: owners[0].id, status: "revoked", revoked: 1 }] : []);
    expect(grants(paths)).toEqual(admin.decision === "grant" ? [{ account_id: admin.accountId, role: "admin", scope_kind: "installation", project_id: null }] : []);
    expect(continuity(paths)).toEqual({
      record: [{ format: 1, origin: "upgrade", owners: owners.length, identity: expected, plan_hash: inspection.planHash }],
      members: sorted(owners).map(owner => ({ principal_id: owner.id, source_status: owner.status })),
    });
    expect(raw(paths, database => database.prepare("SELECT count(*) FROM remote_principals WHERE kind='owner'").pluck().get())).toBe(0);
    // The same identity in the witness and from the record.
    expect(witness(paths)).toMatchObject({ state: "confirmed", owner: expected });
    expect(identity(paths)).toBe(expected);
    expect(markerState(paths)).toBe("complete");
    // Nothing more to do: a second inspect finds the database current.
    expect(inspectSqliteUpgrade(paths)).toMatchObject({ state: "current" });
    // Startup admits it; an ordinary write disables a converted account and the identity stays.
    const store = new SqliteStateStore(paths.databasePath);
    try {
      if (owners.length) {
        expect(store.getPrincipal(owners[0].id)).toMatchObject({ id: owners[0].id, kind: "human" });
        ownedFixtureDatabase(store).prepare("UPDATE remote_principals SET status='revoked' WHERE id=?").run(owners[0].id);
      }
    } finally { store.close(); }
    new SqliteStateStore(paths.databasePath).close();
    expect(witness(paths)).toMatchObject({ state: "confirmed", owner: expected });
    expect(identity(paths)).toBe(expected);
  }, CYCLE);

  it("after a quarantine of a converted database: no second conversion, no admin grant again, the record and identity kept", async () => {
    const paths = installation();
    createFencedAt49(paths.databasePath);
    write(paths, seed([{ id: "owner-1", status: "active" }]));
    const first = (await upgrade(paths)).inspection.planHash;
    expect(grants(paths)).toEqual([{ account_id: "owner-1", role: "admin", scope_kind: "installation", project_id: null }]);
    const recorded = continuity(paths);
    // The resume quarantines: grants deleted, marker pending, nothing converted or decided.
    expect(resumeAt(paths)).toMatchObject({ trusted: true, quarantined: true, schemaVersion: 64 });
    expect(markerState(paths)).toBe("pending");
    expect(grants(paths)).toEqual([]);
    expect(continuity(paths)).toEqual(recorded);
    expect(witness(paths).owner).toBe("owner-1");
    expect(code(() => new SqliteStateStore(paths.databasePath))).toBe("upgrade_required");
    for (let round = 0; round < 2; round++) {
      const { inspection, result } = await upgrade(paths);
      expect(inspection.planHash).not.toBe(first);
      expect(inspection.review).toMatchObject({ accounts: { conversion: "recorded", owners: [{ id: "owner-1", status: "active" }], admin: { decision: "none", reason: "already_converted" } } });
      expect(inspection.plan!.acts.map(act => act.kind)).not.toContain(CONVERT_OWNERS);
      expect(inspection.plan!.acts.map(act => act.kind)).not.toContain(GRANT_ADMIN);
      expect(inspection.acts).toContain(RECORD);
      expect(requireActs(inspection).join("\n")).not.toMatch(/later release adds admin grants|admin grant this plan writes|Grant admin on the installation/);
      expect(result).toMatchObject({ state: "current", schemaVersion: 64 });
      expect(grants(paths)).toEqual([]);
      expect(continuity(paths)).toEqual(recorded);
      expect(principals(paths).find(row => row.id === "owner-1")).toMatchObject({ kind: "human", status: "active" });
      expect(witness(paths)).toMatchObject({ state: "confirmed", owner: "owner-1" });
      new SqliteStateStore(paths.databasePath).close();
      // A further quarantine, then the same again.
      if (round === 0) resumeAt(paths);
    }
  }, CYCLE);

  it("refuses a plan whose conversion was altered, and one whose owners changed after inspect, before any backup or write", async () => {
    const paths = installation(), calls = { count: 0 };
    createFencedAt49(paths.databasePath);
    write(paths, seed([{ id: "owner-1", status: "active" }, { id: "owner-2", status: "revoked" }]));
    const planFile = upgradePlanPath(canonical(paths));
    const writePlan = (payload: UpgradePlan) => { const planHash = upgradePlanHash(payload); writeFileSync(planFile, JSON.stringify({ payload, sha256: planHash }), { mode: 0o600 }); return planHash; };
    const genuine = inspectSqliteUpgrade(paths).plan!;
    const index = genuine.acts.findIndex(act => act.kind === CONVERT_OWNERS);
    const alterations: Array<(plan: UpgradePlan) => void> = [
      plan => { plan.acts[index] = { kind: CONVERT_OWNERS, payload: { owners: [{ id: "owner-1", status: "active" }, { id: "owner-2", status: "revoked" }], admin: "owner-1" } }; },
      plan => { plan.acts[index] = { kind: CONVERT_OWNERS, payload: { owners: [{ id: "owner-1", status: "active" }], admin: null } }; },
      plan => { plan.acts.splice(index, 1); },
      plan => { plan.acts.push(structuredClone(plan.acts[index])); },
      plan => { (plan.review.accounts as { admin: unknown }).admin = { decision: "grant", accountId: "owner-1" }; },
    ];
    const unchanged = { principals: principals(paths), continuity: raw(paths, database => database.prepare("SELECT count(*) FROM schema_migrations WHERE version=57").pluck().get()) };
    for (const alter of alterations) {
      const altered = structuredClone(genuine);
      alter(altered);
      const planHash = writePlan(altered);
      expect(await failure(() => applySqliteUpgrade(paths, { expect: planHash }, backups(paths, calls)))).toMatchObject({ code: "upgrade_plan_unproposed", committed: false });
    }
    // The owners change after inspect; the plan, rebased on the changed database, still names the old ones.
    write(paths, "UPDATE remote_principals SET status='revoked' WHERE id='owner-1'");
    const base = maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF).preflight;
    const stale = writePlan({ ...genuine, base });
    expect(await failure(() => applySqliteUpgrade(paths, { expect: stale }, backups(paths, calls)))).toMatchObject({ code: "upgrade_plan_unproposed", committed: false });
    expect(calls.count).toBe(0);
    expect(principals(paths)).toEqual(unchanged.principals.map(row => row.id === "owner-1" ? { ...row, status: "revoked" } : row));
    expect(raw(paths, database => database.prepare("SELECT max(version) FROM schema_migrations").pluck().get())).toBe(49);
    expect(unchanged.continuity).toBe(0);
    // A fresh inspect proposes the changed decision.
    const { inspection } = await upgrade(paths);
    expect(inspection.review).toMatchObject({ accounts: { owners: [{ id: "owner-1", status: "revoked" }, { id: "owner-2", status: "revoked" }], admin: { decision: "none", reason: "several_owners" } } });
    expect(grants(paths)).toEqual([]);
  }, CYCLE);

  /** [the source with owners, the target of the resumes and the upgrade: undefined is the supported 64] */
  const RESUMED: Array<[number, number | undefined]> = [[49, undefined], [56, 57]];
  it.each(RESUMED)("never converts or decides at `auth fence resume`: a fenced %i crosses step 57 with its owners (explicit target: %s), and only the upgrade converts them", async (source, target) => {
    const paths = installation(), reached = target ?? 64;
    createFencedDatabase(paths.databasePath, source);
    write(paths, seed([{ id: "owner-1", status: "active" }]));
    const before = principals(paths);
    expect(resumeAt(paths, target)).toMatchObject({ trusted: true, quarantined: true, schemaVersion: reached });
    expect(markerState(paths)).toBe("pending");
    expect(principals(paths)).toEqual(before);
    expect(continuity(paths)).toEqual({ record: [], members: [] });
    expect(grants(paths)).toEqual([]);
    expect(witness(paths).owner).toBe("owner-1");
    expect(identity(paths)).toBe("owner-1");
    // A second resume of the structure-current, pending database changes nothing about owners either.
    expect(resumeAt(paths, target)).toMatchObject({ trusted: true, quarantined: true, schemaVersion: reached });
    expect(principals(paths)).toEqual(before);
    const { inspection, result } = await upgrade(paths, { count: 0 }, target);
    expect(inspection.plan!.steps).toEqual([]);
    expect(inspection.review).toMatchObject({ accounts: { conversion: "convert", admin: { decision: "grant", accountId: "owner-1" } } });
    expect(result).toMatchObject({ state: "current", schemaVersion: reached });
    expect(principals(paths)).toEqual(converted(before));
    expect(grants(paths)).toEqual([{ account_id: "owner-1", role: "admin", scope_kind: "installation", project_id: null }]);
    expect(witness(paths).owner).toBe("owner-1");
  }, CYCLE);

  it("refuses an intermediate 56 or a pending 57 with owners at the supported target before any fence state, conversion or grant", async () => {
    const paths = installation(), calls = { count: 0 };
    createFencedDatabase(paths.databasePath, 56);
    write(paths, seed([{ id: "owner-1", status: "active" }]));
    for (const schema of [56, 57]) {
      if (schema === 57) expect(resumeAt(paths, 57)).toMatchObject({ trusted: true, quarantined: true, schemaVersion: 57 });
      const before = { evidence: evidence(paths, calls), principals: principals(paths), sessions: sessions(paths), grants: grants(paths) };
      const refused = [() => inspectSqliteUpgrade(paths), () => applySqliteUpgrade(paths, { expect: "0".repeat(64) }, backups(paths, calls)),
        () => maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF),
        () => maintainSqliteSecurityFence(paths, { action: "resume", expect: "0".repeat(64), mode: "token" }, HANDOFF), () => new SqliteStateStore(paths.databasePath)];
      for (const operation of refused) expect(await failure(operation), `${schema}`).toMatchObject({ name: "UpgradeError", code: "upgrade_intermediate_schema", committed: false });
      expect({ evidence: evidence(paths, calls), principals: principals(paths), sessions: sessions(paths), grants: grants(paths) }, `${schema}`).toEqual(before);
      expect(before.principals.find(row => row.id === "owner-1"), `${schema}`).toMatchObject({ kind: "owner" });
      expect(before.grants, `${schema}`).toEqual([]);
      expect(before.evidence, `${schema}`).toMatchObject({ plan: false, backups: 0 });
    }
  }, CYCLE);
});

describe("an interrupted conversion", () => {
  /** Where a fault strikes: the installation's own file, after the pending witness, or the copy the upgrade rehearses on, before it. */
  type Where = "source" | "rehearsal";
  const strikes = (paths: AppPaths, where: Where, database: Database.Database) => !database.memory && onSource(paths, database) === (where === "source");
  /** A fault inside the upgrade's transaction (its audit event), or after its COMMIT (initializeSchema's finally). */
  const auditFault = (paths: AppPaths, where: Where) => {
    let injected = false;
    const prepare = Database.prototype.prepare;
    vi.spyOn(Database.prototype, "prepare").mockImplementation(function (this: Database.Database, source: string) {
      if (source.startsWith("INSERT INTO controller_audit_events") && source.includes("'authentication.upgrade_applied'") && strikes(paths, where, this)) { injected = true; throw new Error("fixture audit fault"); }
      return prepare.call(this, source);
    } as typeof prepare);
    return () => injected;
  };
  const postCommitFault = (paths: AppPaths, where: Where) => {
    let injected = false;
    const pragma = Database.prototype.pragma;
    vi.spyOn(Database.prototype, "pragma").mockImplementation(function (this: Database.Database, source, options) {
      const result = pragma.call(this, source, options);
      if (!injected && source === "foreign_keys = ON" && !this.inTransaction && strikes(paths, where, this) && this.prepare("SELECT 1 FROM controller_audit_events WHERE event_type='authentication.upgrade_applied'").get()) {
        injected = true; throw new Error("fixture post-commit fault");
      }
      return result;
    });
    return () => injected;
  };

  it.each([["before", auditFault, false], ["after", postCommitFault, true]] as const)("%s the COMMIT: the pending witness compares equal on resume, and the outcome converts once with one admin grant at most", async (_name, fault, committed) => {
    const paths = installation();
    createFencedAt49(paths.databasePath);
    write(paths, seed([{ id: "owner-1", status: "active" }]));
    const before = principals(paths);
    const inspection = inspectSqliteUpgrade(paths);
    const injected = fault(paths, "source");
    expect(await failure(() => applySqliteUpgrade(paths, { expect: inspection.planHash! }, backups(paths)))).toMatchObject({ code: "upgrade_outcome_uncertain", nextStep: "auth fence resume", committed });
    expect(injected()).toBe(true); vi.restoreAllMocks();
    // The pending witness binds the owner identity, which the database gives on either side of the COMMIT.
    expect(witness(paths)).toMatchObject({ format: 2, state: "pending", owner: "owner-1", upgrade: { plan: inspection.planHash } });
    expect(identity(paths)).toBe("owner-1");
    expect(principals(paths)).toEqual(committed ? converted(before) : before);
    // Rolled back, the database is still the released 49, without the step-57 tables; committed, it holds the record.
    expect(raw(paths, database => database.prepare("SELECT max(version) FROM schema_migrations").pluck().get())).toBe(committed ? 64 : 49);
    if (committed) expect(continuity(paths).record).toHaveLength(1);
    expect(code(() => new SqliteStateStore(paths.databasePath))).toBe("security_fence_recovery_required");
    // The resume accepts the pending witness against the database and quarantines.
    const status = maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF);
    expect(maintainSqliteSecurityFence(paths, { action: "resume", expect: status.preflight, mode: "token" }, HANDOFF)).toMatchObject({ trusted: true, quarantined: true });
    expect(witness(paths).owner).toBe("owner-1");
    expect(grants(paths)).toEqual([]);
    const { inspection: next, result } = await upgrade(paths);
    expect(next.review).toMatchObject({ accounts: committed
      ? { conversion: "recorded", admin: { decision: "none", reason: "already_converted" } }
      : { conversion: "convert", admin: { decision: "grant", accountId: "owner-1" } } });
    expect(result).toMatchObject({ state: "current", schemaVersion: 64 });
    expect(principals(paths)).toEqual(converted(before));
    // Rolled back: the retry is the first conversion and grants; committed: the recorded conversion is never granted again.
    expect(grants(paths)).toEqual(committed ? [] : [{ account_id: "owner-1", role: "admin", scope_kind: "installation", project_id: null }]);
    expect(continuity(paths).record).toEqual([expect.objectContaining({ origin: "upgrade", owners: 1, identity: "owner-1", plan_hash: committed ? inspection.planHash : next.planHash })]);
    expect(witness(paths)).toMatchObject({ state: "confirmed", owner: "owner-1" });
    new SqliteStateStore(paths.databasePath).close();
  }, CYCLE);

  it.each([["before", auditFault], ["after", postCommitFault]] as const)("%s the rehearsal's own COMMIT: nothing is reported committed, every owner and the witness stay, and the same plan converts once", async (_name, fault) => {
    const paths = installation(), calls = { count: 0 };
    createFencedAt49(paths.databasePath);
    write(paths, seed([{ id: "owner-1", status: "active" }]));
    const before = { principals: principals(paths), sessions: sessions(paths), mappings: mappings(paths) };
    const inspection = inspectSqliteUpgrade(paths);
    const files = { ...evidence(paths, calls), backups: undefined };
    const injected = fault(paths, "rehearsal");
    // The copy may hold the committed upgrade; the installation does not.
    expect(await failure(() => applySqliteUpgrade(paths, { expect: inspection.planHash! }, backups(paths, calls))))
      .toMatchObject({ code: "upgrade_rehearsal_failed", nextStep: "upgrade inspect", committed: false, state: "upgrade_needed",
        details: { count: 1, truncated: false, findings: [{ table: "rehearsal", id: "transaction" }] } });
    expect(injected()).toBe(true); vi.restoreAllMocks();
    expect({ ...evidence(paths, calls), backups: undefined }).toEqual(files);
    expect(calls.count).toBe(1);
    expect(witness(paths)).toMatchObject({ state: "confirmed", owner: "owner-1" });
    expect(witness(paths).upgrade).toBeUndefined();
    expect({ principals: principals(paths), sessions: sessions(paths), mappings: mappings(paths) }).toEqual(before);
    expect(before.sessions).toContainEqual({ id: "session-active", principal_id: "owner-1", status: "active", revoked: 0 });
    expect(continuityTables(paths)).toEqual([]);
    expect(raw(paths, database => database.prepare("SELECT max(version) FROM schema_migrations").pluck().get())).toBe(49);
    // The same plan, without a quarantine: another inspect gives the same hash.
    expect(inspectSqliteUpgrade(paths)).toMatchObject({ state: "upgrade_needed", planHash: inspection.planHash });
    expect(await applySqliteUpgrade(paths, { expect: inspection.planHash! }, backups(paths, calls))).toMatchObject({ state: "current", alreadyApplied: false, schemaVersion: 64 });
    expect(principals(paths)).toEqual(converted(before.principals));
    expect(mappings(paths)).toEqual(before.mappings);
    expect(grants(paths)).toEqual([{ account_id: "owner-1", role: "admin", scope_kind: "installation", project_id: null }]);
    expect(continuity(paths).record).toEqual([expect.objectContaining({ origin: "upgrade", owners: 1, identity: "owner-1", plan_hash: inspection.planHash })]);
    expect(raw(paths, database => database.prepare("SELECT count(*) FROM controller_audit_events WHERE event_type='authentication.upgrade_applied'").pluck().get())).toBe(1);
    expect(witness(paths)).toMatchObject({ state: "confirmed", owner: "owner-1" });
    new SqliteStateStore(paths.databasePath).close();
  }, CYCLE);

  it("a prepared write disabling a converted account is confirmed at startup with the same owner identity", async () => {
    const paths = installation();
    createFencedAt49(paths.databasePath);
    write(paths, seed([{ id: "owner-b", status: "active" }, { id: "owner-a", status: "active" }]));
    await upgrade(paths);
    const expected = hash(["owner-a", "owner-b"]);
    const store = new SqliteStateStore(paths.databasePath);
    const database = (store as unknown as { database: Database.Database }).database;
    const probe = new Database(":memory:");
    const prototype = Object.getPrototypeOf(probe.prepare("SELECT 1")) as Database.Statement;
    probe.close();
    const run = prototype.run as (...parameters: unknown[]) => unknown;
    let armed = true;
    vi.spyOn(prototype, "run").mockImplementation(function (this: Database.Statement, ...parameters: unknown[]) {
      if (armed && this.source === "COMMIT") { armed = false; run.apply(this, parameters); throw new Error("fixture commit outcome lost"); }
      return run.apply(this, parameters);
    } as never);
    expect(() => database.transaction(() => database.prepare("UPDATE remote_principals SET status='revoked' WHERE id='owner-a'").run())())
      .toThrowError(expect.objectContaining({ code: "security_fence_pending" }));
    vi.restoreAllMocks();
    try { store.close(); } catch { /* A latched fence may refuse its own close. */ }
    expect(witness(paths)).toMatchObject({ format: 3, state: "prepared", owner: expected });
    // E0 → E1: startup confirms the committed preparation; the converted account stays disabled and human.
    const lock = acquireControllerLock(paths.controllerLockPath);
    try { SqliteStateStore.open(paths.databasePath, lock).close(); } finally { lock.release(); }
    expect(witness(paths)).toMatchObject({ state: "confirmed", owner: expected });
    expect(principals(paths).find(row => row.id === "owner-a")).toMatchObject({ kind: "human", status: "revoked" });
    expect(identity(paths)).toBe(expected);
  }, CYCLE);
});

describe("a converted database restored from its backup", () => {
  it("keeps the record and the converted accounts, and the restore's resume and upgrade grant nothing again", async () => {
    const paths = installation();
    createFencedAt49(paths.databasePath);
    write(paths, seed([{ id: "owner-1", status: "active" }]));
    const { inspection } = await upgrade(paths);
    const recorded = continuity(paths), after = principals(paths);
    const backup = join(paths.dataDirectory, "..", "manual-backup");
    const store = new SqliteStateStore(paths.databasePath);
    try { await createControllerBackup(store, backup, { applicationVersion: "test", attachmentDirectory: paths.knowledgeAttachmentDirectory }); } finally { store.close(); }
    const restored = installation();
    restoreControllerBackup(backup, restored.databasePath);
    expect(existsSync(restored.databasePath)).toBe(true);
    expect(identity(restored)).toBe("owner-1");
    await resumeFixtureSecurity(restored.databasePath);
    expect(continuity(restored)).toEqual(recorded);
    expect(recorded.record).toEqual([expect.objectContaining({ plan_hash: inspection.planHash })]);
    expect(principals(restored)).toEqual(after);
    expect(grants(restored)).toEqual([]);
    expect(identity(restored)).toBe("owner-1");
    new SqliteStateStore(restored.databasePath).close();
  }, CYCLE);
});

/** The database (and a non-empty WAL) and the witness, byte for byte, the plan file's presence and the backups taken. */
const evidence = (paths: AppPaths, calls: { count: number }) => ({
  database: [paths.databasePath, `${paths.databasePath}-wal`].map(file => existsSync(file) && statSync(file).size > 0 ? readFileSync(file).toString("base64") : "empty"),
  witness: readFileSync(witnessFile(paths), "utf8"), plan: existsSync(upgradePlanPath(canonical(paths))), backups: calls.count,
});
/** The rowid of the principal whose ID is exactly `expression` (an SQL expression, `?` binding `value`), as text. */
const rowidOf = (paths: AppPaths, value: unknown, expression = "?") => raw(paths, database =>
  database.prepare(`SELECT CAST(rowid AS TEXT) FROM remote_principals WHERE id IS ${expression}`).pluck().get(...(expression.includes("?") ? [value] : [])) as string);
const reported = (id: string, kind: string, rowid: string, what = "an ID the account operations cannot use") =>
  ({ table: "remote_principals", id, problem: `the ${kind} at rowid ${rowid} has ${what}; it is never renamed, dropped or changed` });
const unsupported = (paths: AppPaths, id: string, kind: string) => reported(id, kind, rowidOf(paths, id));
const OWNER_TEXT = "owner account, a human account after the upgrade,";

describe("account IDs the account operations cannot use", () => {
  const CASES_ID: Array<[string, Owner[], string, string, string]> = [
    // The released authority accepted this owner (a bounded UTF-8 ID), but `account.list` and `account.get` would refuse it after the conversion.
    ["the single active owner with U+FFFD", [{ id: "o\uFFFD", status: "active" }], "", "o\uFFFD", OWNER_TEXT],
    ["a human beside a usable owner", [{ id: "owner-1", status: "active" }], "INSERT INTO remote_principals(id,kind,status) VALUES('human 2','human','active');", "human 2", "human account"],
    ["a revoked agent beside a usable owner", [{ id: "owner-1", status: "active" }], "INSERT INTO remote_principals(id,kind,status) VALUES('.agent','agent','revoked');", ".agent", "agent account"],
  ];

  it.each(CASES_ID)("%s: inspect refuses before any plan, backup or write, and nothing is renamed, dropped or changed", async (_name, owners, extra, id, kind) => {
    const paths = installation(), calls = { count: 0 };
    createFencedAt49(paths.databasePath);
    write(paths, seed(owners) + extra);
    // A read-only open may leave an empty WAL; the evidence is taken after one.
    maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF);
    const before = { evidence: evidence(paths, calls), principals: principals(paths), sessions: sessions(paths) };
    const finding = unsupported(paths, id, kind);
    const refused = await failure<{ name: string; code: string; nextStep: string; committed: boolean; details: unknown; message: string }>(() => inspectSqliteUpgrade(paths));
    expect(refused).toMatchObject({ name: "UpgradeError", code: "upgrade_account_id_unsupported", nextStep: UNSUPPORTED_ACCOUNT_ID_NEXT_STEP, state: "upgrade_needed", committed: false,
      details: { findings: [finding], count: 1, truncated: false } });
    expect(refused.message).toBe("upgrade_account_id_unsupported: An account's ID cannot be used by the account operations, which accept 1 to 160 characters of ASCII letters, digits, '.', '_', ':' and '-', "
      + "beginning with a letter or digit. No account was renamed, dropped or changed, and no plan was written. Keep the database, its witness and backups; resolve those accounts through a "
      + "reviewed migration before the upgrade can continue. Next step: resolve the unsupported account IDs.");
    expect({ evidence: evidence(paths, calls), principals: principals(paths), sessions: sessions(paths) }).toEqual(before);
    expect(before.evidence.plan).toBe(false);
    expect(raw(paths, database => database.prepare("SELECT max(version) FROM schema_migrations").pluck().get())).toBe(49);
    // Below 57 the account operations' rule is not the upgrade's: the authority target 52 still plans the same database.
    expect(inspectSqliteUpgrade(paths, 52)).toMatchObject({ state: "upgrade_needed", target: 52 });
  }, CYCLE);

  it("refuses at apply, before reading the plan or taking the backup, a plan made before an unusable ID appeared", async () => {
    const paths = installation(), calls = { count: 0 };
    createFencedAt49(paths.databasePath);
    write(paths, seed([{ id: "owner-1", status: "active" }]));
    const genuine = inspectSqliteUpgrade(paths).plan!;
    write(paths, "INSERT INTO remote_principals(id,kind,status) VALUES('agent/2','agent','active')");
    const base = maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF).preflight;
    const payload = { ...genuine, base }, planHash = upgradePlanHash(payload);
    writeFileSync(upgradePlanPath(canonical(paths)), JSON.stringify({ payload, sha256: planHash }), { mode: 0o600 });
    const before = { evidence: evidence(paths, calls), principals: principals(paths) };
    expect(await failure(() => applySqliteUpgrade(paths, { expect: planHash }, backups(paths, calls))))
      .toMatchObject({ code: "upgrade_account_id_unsupported", nextStep: UNSUPPORTED_ACCOUNT_ID_NEXT_STEP, state: "upgrade_needed", committed: false,
        details: { findings: [unsupported(paths, "agent/2", "agent account")], count: 1, truncated: false } });
    expect(calls.count).toBe(0);
    expect({ evidence: evidence(paths, calls), principals: principals(paths) }).toEqual(before);
    expect(raw(paths, database => database.prepare("SELECT max(version) FROM schema_migrations").pluck().get())).toBe(49);
    // Still at 49: step 57's tables do not exist, so nothing was recorded.
    expect(continuityTables(paths)).toEqual([]);
  }, CYCLE);

  it("reports control characters, a backslash, a NUL, invalid UTF-8, a blob and a long ID exactly, escaped once, before any plan, backup or write; below 57 the rule does not apply", async () => {
    const paths = installation(), calls = { count: 0 };
    createFencedAt49(paths.databasePath);
    // SQL expressions, so the stored bytes are exactly these: the newline, the backslash and the NUL as written, an unpaired 0x80, a blob, 200,000 bytes.
    const IDS = {
      newline: "'a' || char(10) || 'b'", backslash: "'back\\slash'", nul: "CAST(X'6E756C00696400' AS TEXT)", invalid: "CAST(X'62616480' AS TEXT)", blob: "X'626C6F62'",
      long: "replace(hex(zeroblob(100000)),'0','x')",
    } as const;
    write(paths, seed([{ id: "owner-1", status: "active" }]) + `INSERT INTO remote_principals(id,kind,status) VALUES
      (${IDS.newline},'human','active'),(${IDS.backslash},'agent','active'),(${IDS.nul},'agent','revoked'),(${IDS.invalid},'human','active'),
      (${IDS.blob},'human','active'),(${IDS.long},'agent','active');`);
    maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF);
    const before = { evidence: evidence(paths, calls), principals: principals(paths), sessions: sessions(paths) };
    const at = (expression: string) => rowidOf(paths, undefined, expression);
    const refused = await failure<{ code: string; nextStep: string; state: string; committed: boolean; details: unknown }>(() => inspectSqliteUpgrade(paths));
    // In SQLite's order: text by its bytes (0x61, 0x62 0x61 0x63, 0x62 0x61 0x64, 0x6E, 0x78), then the blob.
    expect(refused).toMatchObject({ code: "upgrade_account_id_unsupported", nextStep: UNSUPPORTED_ACCOUNT_ID_NEXT_STEP, state: "upgrade_needed", committed: false });
    expect(refused.details).toEqual({
      findings: [
        reported("a\\u{a}b", "human account", at(IDS.newline)),
        reported("back\\\\slash", "agent account", at(IDS.backslash)),
        reported(`rowid ${at(IDS.invalid)}`, "human account", at(IDS.invalid), "an ID of 4 bytes that is not valid UTF-8 text, shown by its rowid"),
        // The literal ends with a second NUL (X'...6964 00'): both are shown, escaped once.
        reported("nul\\u{0}id\\u{0}", "agent account", at(IDS.nul)),
        reported(`${"x".repeat(200)}…`, "agent account", at(IDS.long), "an ID of 200000 bytes, longer than the account operations accept"),
        reported(`rowid ${at(IDS.blob)}`, "human account", at(IDS.blob), "an ID stored as blob, not as text, shown by its rowid"),
      ],
      count: 6, truncated: false,
    });
    expect({ evidence: evidence(paths, calls), principals: principals(paths), sessions: sessions(paths) }).toEqual(before);
    expect(before.evidence.plan).toBe(false);
    expect(raw(paths, database => database.prepare("SELECT max(version) FROM schema_migrations").pluck().get())).toBe(49);
    // Below 57 the account operations' rule is not the upgrade's: no check runs before the domains, and at 52 the first domain,
    // the mapping, refuses the blob ID by its storage class before the authority domain reads a principal. Nothing is written.
    expect(await failure(() => inspectSqliteUpgrade(paths, 52))).toMatchObject({ name: "UpgradeError", code: "upgrade_mapping_malformed", nextStep: "upgrade inspect", committed: false,
      state: undefined, details: { findings: [{ table: "remote_principals", id: "<blob>", problem: "id is blob, expected text" }], count: 1, truncated: false } });
    expect({ evidence: evidence(paths, calls), principals: principals(paths), sessions: sessions(paths) }).toEqual(before);
  }, CYCLE);
});

/** A write outside the owner that leaves the witness as it was: the database no longer matches it. */
function rawWrite(paths: AppPaths, sql: string): void {
  const database = unmanagedFixtureDatabase(paths.databasePath);
  try { database.exec(sql); } finally { database.close(); }
}
/**
 * The owner IDs as the released reader (schema 49 to step 56) queried them: as better-sqlite3 hands them back, in
 * `ORDER BY id` order, with no byte bound. Unlike that reader (`LIMIT 65`, refused above 64), it stops at no count.
 */
const historicalOwners = (database: Database.Database) => database.prepare("SELECT id FROM remote_principals WHERE kind='owner' ORDER BY id").pluck().all() as string[];
/**
 * The identity the released reader bound for up to 64 owners: the ID of one, the digest of more. For 65 it is only
 * the digest a hand-written witness can carry: the released reader refused that count and never confirmed one.
 */
const historicalIdentity = (ids: readonly string[]) => ids.length > 1 ? hash(ids) : ids[0] ?? null;
/**
 * The format-1 witness rewritten for the database's current checkpoint and
 * `owner`: for up to 64 owners as a build with the released reader would have
 * confirmed it; for more, written by hand, since no released build confirms one.
 */
function rewitness(paths: AppPaths, owner: string | null): void {
  const { payload } = JSON.parse(readFileSync(witnessFile(paths), "utf8")) as { payload: { format: number } & Record<string, unknown> };
  if (payload.format !== 1) throw new Error("expected a format-1 witness");
  const point = raw(paths, database => database.prepare("SELECT installation,epoch FROM security_checkpoint WHERE singleton=1").get() as { installation: string; epoch: string });
  // The same keys in the same order: the digest covers the serialised payload.
  const next = { ...payload, installation: point.installation, epoch: point.epoch, owner };
  writeFileSync(witnessFile(paths), JSON.stringify({ payload: next, sha256: hash(next) }));
}
/** The methods through which a better-sqlite3 statement hands values to JavaScript. */
type Read = (this: unknown, ...parameters: unknown[]) => unknown;
const statements = (() => {
  const probe = new Database(":memory:");
  try { return Object.getPrototypeOf(probe.prepare("SELECT 1")) as Record<"get" | "all" | "iterate", Read>; } finally { probe.close(); }
})();
/** The most bytes of one string or Buffer inside `value`. */
function sizeOf(value: unknown): number {
  if (typeof value === "string") return Buffer.byteLength(value, "utf8");
  if (Buffer.isBuffer(value)) return value.length;
  if (value === null || typeof value !== "object") return 0;
  let largest = 0;
  for (const entry of Object.values(value)) largest = Math.max(largest, sizeOf(entry));
  return largest;
}
/** The largest value any statement hands JavaScript while `operation` runs (every row of `get`, `all` and `iterate`), and its result or error. */
async function largestRead(operation: () => unknown): Promise<{ largest: number; outcome: unknown }> {
  let largest = 0;
  const note = (value: unknown) => { largest = Math.max(largest, sizeOf(value)); return value; };
  const { get, all, iterate } = statements;
  const spies = [
    vi.spyOn(statements, "get").mockImplementation(function (this: unknown, ...parameters: unknown[]) { return note(get.apply(this, parameters)); }),
    vi.spyOn(statements, "all").mockImplementation(function (this: unknown, ...parameters: unknown[]) { return note(all.apply(this, parameters)); }),
    vi.spyOn(statements, "iterate").mockImplementation(function* (this: unknown, ...parameters: unknown[]) { for (const row of iterate.apply(this, parameters) as Iterable<unknown>) yield note(row); }),
  ];
  try {
    let outcome: unknown;
    try { outcome = await operation(); } catch (error) { outcome = error; }
    return { largest, outcome };
  } finally { for (const spy of spies) spy.mockRestore(); }
}

describe("owner IDs the fence's identity cannot read exactly", () => {
  const MEGABYTE = "replace(hex(zeroblob(500000)),'0','x')";
  const SIXTY_FOUR: Owner[] = Array.from({ length: 64 }, (_, index) => ({ id: `owner-${String(index).padStart(2, "0")}`, status: "active" }));
  /** [name, the owners seeded, the SQL expression of the owner written outside the owner, the IDs the unbounded historical query returns afterwards, the reader's bounded category] */
  const CASES_OWNER: Array<[string, Owner[], string, string[], string]> = [
    ["an owner stored as the bytes 6f 80 beside owner-1", [{ id: "owner-1", status: "active" }], "CAST(X'6F80' AS TEXT)", ["owner-1", "o\uFFFD"], "owner_id"],
    ["the only owner, stored as the bytes 6f 80", [], "CAST(X'6F80' AS TEXT)", ["o\uFFFD"], "owner_id"],
    ["an owner ID of a megabyte beside owner-1", [{ id: "owner-1", status: "active" }], MEGABYTE, ["owner-1", "x".repeat(1_000_000)], "owner_id"],
    ["a sixty-fifth owner", SIXTY_FOUR, "'owner-64'", [...SIXTY_FOUR.map(owner => owner.id), "owner-64"], "owner_count"],
  ];

  it.each(CASES_OWNER)("%s: the fence trusts nothing; inspect, apply, auth fence inspect and a real resume name the owner continuity failure, bounded, with no plan change, backup or write", async (_name, owners, expression, read, reason) => {
    const paths = installation(), calls = { count: 0 };
    createFencedAt49(paths.databasePath);
    write(paths, seed(owners));
    // The control: a write outside the owner, with the witness rewritten as below, is trusted and planned.
    rawWrite(paths, "INSERT INTO remote_principals(id,kind,status) VALUES('agent-2','agent','active')");
    rewitness(paths, raw(paths, database => historicalIdentity(historicalOwners(database))));
    const genuine = inspectSqliteUpgrade(paths);
    expect(genuine).toMatchObject({ state: "upgrade_needed", target: 64 });
    expect(maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF)).not.toHaveProperty("ownerContinuity");
    const planFile = upgradePlanPath(canonical(paths)), plan = readFileSync(planFile, "utf8");

    // The owner written outside the owner, and a witness naming it: the one a released build would have confirmed, or, for
    // the sixty-fifth owner, which the released reader refused, a hand-written one no released build ever confirmed.
    rawWrite(paths, `INSERT INTO remote_principals(id,kind,status) VALUES(${expression},'owner','active')`);
    expect(raw(paths, historicalOwners)).toEqual(read);
    rewitness(paths, historicalIdentity(read));
    expect(witness(paths).owner).toBe(historicalIdentity(read));
    // The measurement's positive control: the historical query hands JavaScript every ID whole.
    expect((await largestRead(() => raw(paths, historicalOwners))).largest).toBe(Math.max(...read.map(id => Buffer.byteLength(id, "utf8"))));
    const before = { evidence: evidence(paths, calls), principals: principals(paths) };
    /** No ID the reader refused, nor any other, reaches an answer. */
    const noIds = (outcome: unknown) => { const text = JSON.stringify(outcome); for (const id of new Set(read)) expect(text.includes(id), "an owner ID in an answer").toBe(false); };

    // Inspect: the fence's verdict comes first and the state stays `fenced`. The owner identity cannot be read exactly, so no
    // resume can succeed: the next step is the owner continuity failure, and no account check, plan or review follows.
    const inspected = await largestRead(() => inspectSqliteUpgrade(paths));
    expect(inspected.outcome).toMatchObject({ state: "fenced", nextStep: OWNER_CONTINUITY_NEXT_STEP, schemaVersion: 49, target: 64 });
    for (const key of ["plan", "planHash", "acts", "review", "decisions", "projectIds"]) expect(inspected.outcome).not.toHaveProperty(key);
    // Apply with the genuine plan: refused at recognition, before the plan is read or a backup is taken.
    const applied = await largestRead(() => applySqliteUpgrade(paths, { expect: genuine.planHash! }, backups(paths, calls)));
    expect(applied.outcome).toMatchObject({ name: "UpgradeError", code: "upgrade_wrong_state", nextStep: OWNER_CONTINUITY_NEXT_STEP, state: "fenced", committed: false, details: undefined });
    expect((applied.outcome as Error).message).toBe(WRONG_STATE_OWNER_CONTINUITY);
    // auth fence inspect: the public status as it was (untrusted, recovery required), with the reader's bounded category.
    const fence = await largestRead(() => maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF));
    expect(fence.outcome).toMatchObject({ code: "security_fence_recovery_required", trusted: false, establishmentAllowed: false, schemaVersion: 49, ownerContinuity: { reason } });
    expect((fence.outcome as { ownerContinuity: object }).ownerContinuity).toEqual({ reason });
    expect(fence.outcome).not.toHaveProperty("operatorCollision");
    const command = await fenceCommand(paths, "inspect");
    expect(command).toMatchObject({ ownerContinuity: { reason }, nextStep: OWNER_CONTINUITY_NEXT_STEP });
    // The preflight token is still checked first: a stale one is refused as before.
    expect(code(() => maintainSqliteSecurityFence(paths, { action: "resume", expect: "0".repeat(64), mode: "token" }, HANDOFF))).toBe("security_fence_preflight_changed");
    // A real resume with the current preflight: refused before any witness or write, with the reviewed-migration guidance.
    const preflight = maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF).preflight;
    const resumed = await largestRead(() => maintainSqliteSecurityFence(paths, { action: "resume", expect: preflight, mode: "token" }, HANDOFF));
    expect(resumed.outcome).toBeInstanceOf(SecurityFenceOwnerContinuityError);
    expect(resumed.outcome).toMatchObject({ code: "security_fence_recovery_required", ownerContinuity: reason, message: `security_fence_recovery_required: ${OWNER_CONTINUITY_GUIDANCE}` });
    expect((resumed.outcome as { committed?: boolean }).committed).toBeFalsy();
    expect(await fenceRefusal(paths, "resume", "--expect", preflight, "--mode", "token")).toEqual({ code: "security_fence_recovery_required", error: OWNER_CONTINUITY_GUIDANCE });
    // The guidance names the refused action only: the ordinary ownership that opened the database first may have finished an earlier restore.
    expect(OWNER_CONTINUITY_GUIDANCE).toContain("The requested establish or resume was refused before any backup, witness or write of its own.");
    expect(OWNER_CONTINUITY_GUIDANCE).not.toMatch(/nothing was changed|nothing changed/i);
    for (const outcome of [inspected.outcome, applied.outcome, fence.outcome, command, resumed.outcome, (resumed.outcome as Error).message]) noIds(outcome);
    // Bounded: nothing near the megabyte ID reaches JavaScript (the largest values read are the schema's own text).
    for (const measured of [inspected, applied, fence, resumed]) expect(measured.largest).toBeLessThan(100_000);
    // Below 57 nothing changes: the old next step, no category, and resume refuses as it did.
    expect(inspectSqliteUpgrade(paths, 52)).toMatchObject({ state: "fenced", nextStep: "auth fence resume", target: 52 });
    const lower = maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF, 52);
    expect(lower).toMatchObject({ code: "security_fence_recovery_required", trusted: false });
    expect(lower).not.toHaveProperty("ownerContinuity");
    const lowerResume = await failure<Error & { code: string }>(() => maintainSqliteSecurityFence(paths, { action: "resume", expect: preflight, mode: "token" }, HANDOFF, 52));
    expect(lowerResume).toMatchObject({ name: "SecurityFenceError", code: "security_fence_recovery_required" });
    expect(lowerResume).not.toBeInstanceOf(SecurityFenceOwnerContinuityError);
    // Nothing written: the database, its WAL, the witness, the principals and the plan file as they were, no backup.
    expect(calls.count).toBe(0);
    expect({ evidence: evidence(paths, calls), principals: principals(paths) }).toEqual(before);
    expect(before.evidence.plan).toBe(true);
    expect(readFileSync(planFile, "utf8")).toBe(plan);
    expect(raw(paths, database => database.prepare("SELECT max(version) FROM schema_migrations").pluck().get())).toBe(49);
    expect(continuityTables(paths)).toEqual([]);
    // The reader itself refuses, with no stored value in its message.
    expect(code(() => identity(paths))).toBe("owner_continuity_unavailable");
  }, CYCLE);

  it("keeps the reserved-operator collision first: it outranks the owner continuity failure in every next step and refusal", async () => {
    const paths = installation(), calls = { count: 0 };
    createFencedAt49(paths.databasePath);
    write(paths, seed([{ id: "owner-1", status: "active" }]) + "INSERT INTO remote_principals(id,kind,status) VALUES('operator','human','active');");
    rawWrite(paths, "INSERT INTO remote_principals(id,kind,status) VALUES(CAST(X'6F80' AS TEXT),'owner','active')");
    const before = { evidence: evidence(paths, calls), principals: principals(paths) };
    expect(await failure(() => inspectSqliteUpgrade(paths))).toMatchObject({ code: "upgrade_operator_collision", state: "fenced" });
    // Apply keeps the fence's own step, whose resume then refuses the collision first.
    expect(await failure(() => applySqliteUpgrade(paths, { expect: "0".repeat(64) }, backups(paths, calls)))).toMatchObject({ code: "upgrade_wrong_state", nextStep: "auth fence resume", state: "fenced" });
    const status = maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF);
    expect(status).toMatchObject({ trusted: false, ownerContinuity: { reason: "owner_id" }, operatorCollision: { count: 1 } });
    expect(await fenceCommand(paths, "inspect")).toMatchObject({ nextStep: "resolve the operator ID collision" });
    expect(await failure(() => maintainSqliteSecurityFence(paths, { action: "resume", expect: status.preflight, mode: "token" }, HANDOFF))).toMatchObject({ code: "security_fence_operator_collision" });
    expect(calls.count).toBe(0);
    expect({ evidence: evidence(paths, calls), principals: principals(paths) }).toEqual(before);
  }, CYCLE);
});

describe("a converted 57 whose continuity members no longer match the record, or whose retired owner session's stored revocation is missing or incomplete", () => {
  /** The refusal of the opening's own validation (`validateDatabase`), not a classification by either inspection. */
  const INVARIANT = "SQLite application invariant failed (owner continuity); startup stopped.";
  /** The same refusal for an owner session whose stored revocation is missing or incomplete, which validation checks before the members, so it also names a combined fault. */
  const SESSION_INVARIANT = "SQLite application invariant failed (owner session); startup stopped.";
  /** What the CLI prints for the upgrade when that invariant refuses its opening: the generic code, the reviewed-migration guidance. */
  const UPGRADE_OPENING = { code: "upgrade_failed", error: OWNER_CONTINUITY_OPENING_GUIDANCE, nextStep: "resolve the owner continuity failure" };
  /** What the CLI prints for every fence command when that invariant refuses its opening. */
  const FENCE_OPENING = { code: "security_fence_pending", error: OWNER_CONTINUITY_OPENING_GUIDANCE };
  /** The generic pending body, which sends the operator to `auth fence inspect`. */
  const FENCE_PENDING = { code: "security_fence_pending", error: "Security checkpoint publication is unconfirmed; use protected offline auth fence inspect." };
  const triggers = (paths: AppPaths) => raw(paths, database => database.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger' ORDER BY name").all());
  const thrown = (operation: () => unknown): unknown => { try { operation(); } catch (error) { return error; } return "admitted"; };
  /** The public body of a refused `upgrade <args>` through the command, as the CLI prints it. */
  async function upgradeRefusal(paths: AppPaths, ...args: string[]) {
    return upgradeErrorBody(await failure<unknown>(() => runUpgradeCommand(["upgrade", ...args], paths, () => undefined, { applicationVersion: "test" })));
  }

  it("names the opening's owner continuity invariant with reviewed-migration guidance in every offline command, and changes nothing", async () => {
    const paths = installation(), calls = { count: 0 };
    createFencedAt49(paths.databasePath);
    write(paths, seed([{ id: "owner-1", status: "active" }, { id: "owner-2", status: "revoked" }]));
    await upgrade(paths);
    // The valid control: the converted database is current, its fence trusted, with no owner continuity category.
    expect(inspectSqliteUpgrade(paths)).toMatchObject({ state: "current" });
    const trusted = maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF);
    expect(trusted).toMatchObject({ trusted: true, schemaVersion: 64 });
    expect(trusted).not.toHaveProperty("ownerContinuity");
    expect(identity(paths)).toBe(hash(["owner-1", "owner-2"]));
    const schema = triggers(paths);

    // One member removed past its guard, which is then recreated exactly: the record still counts two owners.
    const guard = ownerContinuityTriggers.find(trigger => trigger.name === "owner_continuity_member_delete")!;
    rawWrite(paths, `DROP TRIGGER ${guard.name}; DELETE FROM owner_continuity_members WHERE principal_id='owner-2'; ${guard.sql};`);
    expect(continuity(paths)).toEqual({
      record: [expect.objectContaining({ origin: "upgrade", owners: 2, identity: hash(["owner-1", "owner-2"]) })],
      members: [{ principal_id: "owner-1", source_status: "active" }],
    });
    // Only the application invariant breaks: the triggers as the schema has them, the step recognised, the file intact, every foreign key valid.
    expect(triggers(paths)).toEqual(schema);
    expect(raw(paths, database => inspectSchema(database).version)).toBe(64);
    expect(raw(paths, database => database.pragma("integrity_check", { simple: true }))).toBe("ok");
    expect(raw(paths, database => database.prepare("PRAGMA foreign_key_check").all())).toEqual([]);
    // The reader's classification would be `record`; validation refuses first, with the exact invariant, now typed.
    expect(raw(paths, ownerContinuityFailure)).toBe("record");
    const validated = raw(paths, database => thrown(() => validateDatabase(database, 64))) as Error;
    expect(validated).toBeInstanceOf(OwnerContinuityInvariantError);
    expect(validated.name).toBe("Error");
    expect(validated.message).toBe(INVARIANT);
    // Both openings refuse with it: the upgrade's (inspection-only) and the fence maintenance's.
    for (const options of [{ inspectOnly: true }, undefined]) {
      const opened = await failure<Error>(() => new OwnedSqliteDatabase(paths.databasePath, false, 64, options));
      expect(opened).toBeInstanceOf(OwnerContinuityInvariantError);
      expect(opened.message).toBe(INVARIANT);
    }
    // Taken after those read-only openings, which may leave an empty WAL.
    const before = { evidence: evidence(paths, calls), principals: principals(paths), continuity: continuity(paths), triggers: triggers(paths) };

    // upgrade inspect: the opening's refusal, typed, with the invariant's exact text and the invariant as its cause; no state, plan or code.
    const inspected = await failure<Error>(() => inspectSqliteUpgrade(paths));
    expect(inspected).toBeInstanceOf(UpgradeOwnerContinuityOpeningError);
    expect(inspected.message).toBe(INVARIANT);
    expect((inspected as { cause?: unknown }).cause).toBeInstanceOf(OwnerContinuityInvariantError);
    for (const key of ["code", "state", "nextStep", "committed", "plan", "planHash"]) expect(inspected).not.toHaveProperty(key);
    expect(upgradeErrorBody(inspected)).toEqual(UPGRADE_OPENING);
    // auth fence inspect: still `security_fence_pending`, uncommitted, with the opening's guidance; no status, witness phase or category.
    const fenced = await failure<SecurityFenceError>(() => maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF));
    expect(fenced).toBeInstanceOf(SecurityFenceOwnerContinuityOpeningError);
    expect(fenced).not.toBeInstanceOf(SecurityFenceOwnerContinuityError);
    expect(fenced).toMatchObject({ name: "SecurityFenceOwnerContinuityOpeningError", code: "security_fence_pending", committed: false,
      message: `security_fence_pending: ${OWNER_CONTINUITY_OPENING_GUIDANCE}` });
    expect((fenced as { cause?: unknown }).cause).toBeInstanceOf(OwnerContinuityInvariantError);
    for (const key of ["ownerContinuity", "trusted", "preflight", "witness"]) expect(fenced).not.toHaveProperty(key);

    // The bodies the CLI prints, through the real runners: inspect, apply, establish and resume alike.
    const directory = join(paths.dataDirectory, "..", "cli-backups");
    expect(await upgradeRefusal(paths, "inspect")).toEqual(UPGRADE_OPENING);
    expect(await upgradeRefusal(paths, "apply", "--expect", "a".repeat(64), "--backup-dir", directory)).toEqual(UPGRADE_OPENING);
    expect(await fenceRefusal(paths, "inspect")).toEqual(FENCE_OPENING);
    expect(await fenceRefusal(paths, "establish", "--expect", "a".repeat(64), "--backup-dir", directory)).toEqual(FENCE_OPENING);
    expect(await fenceRefusal(paths, "resume", "--expect", "a".repeat(64), "--mode", "token")).toEqual(FENCE_OPENING);
    // The guidance keeps the evidence and names no command to run again: each opens the database and is refused the same way.
    expect(OWNER_CONTINUITY_OPENING_GUIDANCE).toContain("Keep the database, its witness and backups");
    expect(OWNER_CONTINUITY_OPENING_GUIDANCE).toContain("reviewed migration");
    expect(OWNER_CONTINUITY_OPENING_GUIDANCE).not.toMatch(/inspect|establish|resume|apply|owner-[12]/);

    // Controls. An error with the invariant's text that no opening typed, and the invariant itself outside an opening, keep the generic bodies.
    expect(upgradeErrorBody(new Error(INVARIANT))).toEqual(UPGRADE_FAILED);
    expect(upgradeErrorBody(new OwnerContinuityInvariantError("owner continuity"))).toEqual(UPGRADE_FAILED);
    expect(providerAdminErrorBody(new Error(INVARIANT))).toEqual({ code: "provider_failed", error: expect.any(String) });
    expect(providerAdminErrorBody(new SecurityFenceError("security_fence_pending"))).toEqual(FENCE_PENDING);
    expect(providerAdminErrorBody(new SecurityFenceError("security_fence_pending", true))).toEqual({ ...FENCE_PENDING, committed: true });
    // An unrelated refusal of the same openings (a target below the database's schema, refused by recognition) stays generic.
    const lower = await failure<Error>(() => inspectSqliteUpgrade(paths, 56));
    expect(lower).not.toBeInstanceOf(UpgradeOwnerContinuityOpeningError);
    expect(upgradeErrorBody(lower)).toEqual(UPGRADE_FAILED);
    const lowerFence = await failure<SecurityFenceError>(() => maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF, 56));
    expect(lowerFence).not.toBeInstanceOf(SecurityFenceOwnerContinuityOpeningError);
    expect(providerAdminErrorBody(lowerFence)).toEqual(FENCE_PENDING);

    // Nothing written: the database, its WAL, the witness, the plan file's absence, the rows and the triggers as they were, no backup.
    expect(calls.count).toBe(0);
    expect(existsSync(directory)).toBe(false);
    expect({ evidence: evidence(paths, calls), principals: principals(paths), continuity: continuity(paths), triggers: triggers(paths) }).toEqual(before);
  }, CYCLE);

  /** Rewrites past one guard trigger of step 57, which is then recreated exactly. */
  const pastGuard = (paths: AppPaths, name: string, sql: string) => {
    const guard = ownerContinuityTriggers.find(trigger => trigger.name === name)!;
    rawWrite(paths, `DROP TRIGGER ${guard.name}; ${sql}; ${guard.sql};`);
  };
  /** [name, the rewrite of the retired session past its guard, its stored status afterwards, whether a member is also removed, the reader's category] */
  it.each([
    ["with its revocation missing (active, no time)", "status='active',revoked_at=NULL", "active", false, null],
    ["with its revocation incomplete (revoked, no time)", "revoked_at=NULL", "revoked", false, null],
    ["with its revocation missing, beside continuity members that no longer match the record", "status='active',revoked_at=NULL", "active", true, "record"],
  ] as const)("a retired owner session %s: every offline command gives the reviewed-migration guidance, with no backup or write", async (_name, rewrite, status, mismatch, reader) => {
    const paths = installation(), calls = { count: 0 };
    createFencedAt49(paths.databasePath);
    write(paths, seed([{ id: "owner-1", status: "active" }, { id: "owner-2", status: "revoked" }]));
    await upgrade(paths);
    // The valid control: current, trusted, every converted owner session revoked with a time.
    expect(inspectSqliteUpgrade(paths)).toMatchObject({ state: "current" });
    expect(maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF)).toMatchObject({ trusted: true, schemaVersion: 64 });
    expect(sessions(paths)).toEqual([
      { id: "session-active", principal_id: "owner-1", status: "revoked", revoked: 1 },
      { id: "session-revoked", principal_id: "owner-1", status: "revoked", revoked: 1 },
    ]);
    expect(raw(paths, database => thrown(() => validateDatabase(database, 64)))).toBe("admitted");
    const schema = triggers(paths);

    // The retired session's stored revocation removed or left without its time, past its guard; for the combined fault, one
    // member removed past its own. D3-1a authenticates neither: the rule refuses the opening, it promises no login.
    pastGuard(paths, "owner_continuity_credential_update", `UPDATE principal_credentials SET ${rewrite} WHERE id='session-active'`);
    if (mismatch) pastGuard(paths, "owner_continuity_member_delete", "DELETE FROM owner_continuity_members WHERE principal_id='owner-2'");
    expect(sessions(paths)[0]).toEqual({ id: "session-active", principal_id: "owner-1", status, revoked: 0 });
    expect(continuity(paths).members).toEqual(mismatch ? [{ principal_id: "owner-1", source_status: "active" }]
      : [{ principal_id: "owner-1", source_status: "active" }, { principal_id: "owner-2", source_status: "revoked" }]);
    expect(triggers(paths)).toEqual(schema);
    expect(raw(paths, database => inspectSchema(database).version)).toBe(64);
    expect(raw(paths, database => database.pragma("integrity_check", { simple: true }))).toBe("ok");
    expect(raw(paths, database => database.prepare("PRAGMA foreign_key_check").all())).toEqual([]);
    // The reader sees only the members; validation names the owner session first, with its exact text, typed.
    expect(raw(paths, ownerContinuityFailure)).toBe(reader);
    const validated = raw(paths, database => thrown(() => validateDatabase(database, 64))) as Error;
    expect(validated).toBeInstanceOf(OwnerContinuityInvariantError);
    expect(validated.name).toBe("Error");
    expect(validated.message).toBe(SESSION_INVARIANT);
    for (const options of [{ inspectOnly: true }, undefined]) {
      const opened = await failure<Error>(() => new OwnedSqliteDatabase(paths.databasePath, false, 64, options));
      expect(opened).toBeInstanceOf(OwnerContinuityInvariantError);
      expect(opened.message).toBe(SESSION_INVARIANT);
    }
    const before = { evidence: evidence(paths, calls), principals: principals(paths), continuity: continuity(paths), sessions: sessions(paths), triggers: triggers(paths) };

    const inspected = await failure<Error>(() => inspectSqliteUpgrade(paths));
    expect(inspected).toBeInstanceOf(UpgradeOwnerContinuityOpeningError);
    expect(inspected.message).toBe(SESSION_INVARIANT);
    expect((inspected as { cause?: unknown }).cause).toBeInstanceOf(OwnerContinuityInvariantError);
    for (const key of ["code", "state", "nextStep", "committed", "plan", "planHash"]) expect(inspected).not.toHaveProperty(key);
    const fenced = await failure<SecurityFenceError>(() => maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF));
    expect(fenced).toBeInstanceOf(SecurityFenceOwnerContinuityOpeningError);
    expect(fenced).toMatchObject({ code: "security_fence_pending", committed: false, message: `security_fence_pending: ${OWNER_CONTINUITY_OPENING_GUIDANCE}` });
    expect((fenced as { cause?: unknown }).cause).toBeInstanceOf(OwnerContinuityInvariantError);
    for (const key of ["ownerContinuity", "trusted", "preflight", "witness"]) expect(fenced).not.toHaveProperty(key);

    // The public bodies through the real runners, the same as for the record alone.
    const directory = join(paths.dataDirectory, "..", "cli-backups");
    expect(await upgradeRefusal(paths, "inspect")).toEqual(UPGRADE_OPENING);
    expect(await upgradeRefusal(paths, "apply", "--expect", "a".repeat(64), "--backup-dir", directory)).toEqual(UPGRADE_OPENING);
    expect(await fenceRefusal(paths, "inspect")).toEqual(FENCE_OPENING);
    expect(await fenceRefusal(paths, "establish", "--expect", "a".repeat(64), "--backup-dir", directory)).toEqual(FENCE_OPENING);
    expect(await fenceRefusal(paths, "resume", "--expect", "a".repeat(64), "--mode", "token")).toEqual(FENCE_OPENING);
    for (const body of [UPGRADE_OPENING, FENCE_OPENING]) expect(JSON.stringify(body)).not.toMatch(/session-active|owner-[12]|wts_|SQLite/);
    // The guidance names the stored revocation as missing or incomplete, and never suggests that the session could sign in or be used.
    expect(OWNER_CONTINUITY_OPENING_GUIDANCE).toContain("the stored revocation of a retired owner session is missing or incomplete");
    expect(OWNER_CONTINUITY_OPENING_GUIDANCE).not.toMatch(/usable|reus|log ?in|sign in|authenticat/i);

    // Controls: the text untyped, the typed invariant outside an opening, and a lower target's refusal stay generic.
    expect(upgradeErrorBody(new Error(SESSION_INVARIANT))).toEqual(UPGRADE_FAILED);
    expect(upgradeErrorBody(new OwnerContinuityInvariantError("owner session"))).toEqual(UPGRADE_FAILED);
    expect(providerAdminErrorBody(new Error(SESSION_INVARIANT))).toEqual({ code: "provider_failed", error: expect.any(String) });
    expect(upgradeErrorBody(await failure<Error>(() => inspectSqliteUpgrade(paths, 56)))).toEqual(UPGRADE_FAILED);
    expect(providerAdminErrorBody(await failure<SecurityFenceError>(() => maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF, 56)))).toEqual(FENCE_PENDING);

    expect(calls.count).toBe(0);
    expect(existsSync(directory)).toBe(false);
    expect({ evidence: evidence(paths, calls), principals: principals(paths), continuity: continuity(paths), sessions: sessions(paths), triggers: triggers(paths) }).toEqual(before);
  }, CYCLE);
});

describe("the upgrade review's wording about owners", () => {
  it("states the retired owner sessions from target 57, the old reissue below it, and the recorded conversion after a quarantine", async () => {
    const paths = installation();
    createFencedAt49(paths.databasePath);
    write(paths, seed([{ id: "owner-1", status: "active" }]));
    // The historical authority target keeps its line, which still names owner sessions.
    const lower = inspectSqliteUpgrade(paths, 52);
    expect(lower.acts).toContain(REISSUE_CREDENTIALS);
    expect(lower.acts).not.toContain(REISSUE_CREDENTIALS_RETIRED_OWNER);
    const { inspection } = await upgrade(paths);
    expect(inspection.acts).toContain(REISSUE_CREDENTIALS_RETIRED_OWNER);
    expect(inspection.acts).not.toContain(REISSUE_CREDENTIALS);
    expect(inspection.acts).toEqual(expect.arrayContaining([
      "Convert every owner principal to an ordinary human account, keeping its ID, status, history, provider mapping, password and factors: owner-1 (active).",
      "Owner-session credentials: 1 active and 1 revoked before the plan. The authority reset revokes the active ones; every one stays as revoked history, and none is accepted or issued again: "
        + "a former owner signs in as a human account through the authentication provider. No principal of kind owner remains.",
      "The single active former owner owner-1 holds the installation admin grant this plan writes.",
    ]));
    expect(requireActs(inspection).join("\n")).not.toMatch(/owner sessions must be issued/i);
    resumeAt(paths);
    const { inspection: recorded } = await upgrade(paths);
    expect(recorded.review).toMatchObject({ accounts: { conversion: "recorded", ownerSessions: { active: 0, revoked: 2 } } });
    expect(recorded.acts).toEqual(expect.arrayContaining([
      "Owner accounts were converted to human accounts by an earlier upgrade: owner-1 (active). Nothing is converted again.",
      "Owner-session credentials: 2 stored, every one revoked and kept as history; none is accepted or issued again.",
      RECORD,
    ]));
    expect(requireActs(recorded).join("\n")).not.toMatch(/^Convert every owner|admin grant this plan writes|owner sessions must be issued/im);
  }, CYCLE);

  it("calls a quarantined installation created at 64 fresh, as one created at 57 or later: it never had an owner, nothing is converted or granted", async () => {
    const paths = installation();
    mkdirSync(paths.dataDirectory, { recursive: true, mode: 0o700 });
    new SqliteStateStore(paths.databasePath).close();
    const recorded = continuity(paths);
    expect(recorded).toEqual({ record: [expect.objectContaining({ origin: "fresh", owners: 0 })], members: [] });
    expect(resumeAt(paths)).toMatchObject({ trusted: true, quarantined: true, schemaVersion: 64 });
    expect(markerState(paths)).toBe("pending");
    const { inspection, result } = await upgrade(paths);
    expect(inspection.review).toMatchObject({ accounts: { conversion: "fresh", owners: [], admin: { decision: "none", reason: "no_owner" }, ownerSessions: { active: 0, revoked: 0 } } });
    expect(inspection.acts).toEqual(expect.arrayContaining([FRESH, RECORD]));
    expect(requireActs(inspection).join("\n")).not.toMatch(/created at schema 57 with|later release adds admin grants/);
    expect(requireActs(inspection).join("\n")).not.toMatch(/converted to human accounts by an earlier upgrade|^Convert every owner/m);
    expect(inspection.plan!.acts.map(act => act.kind)).not.toContain(CONVERT_OWNERS);
    expect(inspection.plan!.acts.map(act => act.kind)).not.toContain(GRANT_ADMIN);
    expect(result).toMatchObject({ state: "current", schemaVersion: 64 });
    expect(grants(paths)).toEqual([]);
    expect(continuity(paths)).toEqual(recorded);
    expect(witness(paths)).toMatchObject({ state: "confirmed", owner: null });
  }, CYCLE);
});

describe("the account lines at each target", () => {
  const review = (patch: Partial<AccountReview>): AccountReview => ({
    conversion: "convert", owners: [], admin: { decision: "none", reason: "no_owner" }, ownerSessions: { active: 0, revoked: 0 }, ...patch,
  });
  const CONVERT = (owners: string, sessions: string, admin: string) => [
    `Convert every owner principal to an ordinary human account, keeping its ID, status, history, provider mapping, password and factors: ${owners}.`,
    `Owner-session credentials: ${sessions} before the plan. The authority reset revokes the active ones; every one stays as revoked history, and none is accepted or issued again: `
      + "a former owner signs in as a human account through the authentication provider. No principal of kind owner remains.",
    admin,
    "The security fence's owner identity is recorded once from these IDs. The record never grants a right, and no later upgrade or quarantine grants one from it.",
  ];
  const RECORDED = (record: string) => [
    "Owner accounts were converted to human accounts by an earlier upgrade: owner-1 (active), owner-2 (revoked). Nothing is converted again.",
    "Owner-session credentials: 1 active and 2 revoked before the plan. The authority reset revokes the active ones; every one stays as revoked history, and none is accepted or issued again.",
    record,
  ];
  const recorded = review({ conversion: "recorded", owners: [{ id: "owner-1", status: "active" }, { id: "owner-2", status: "revoked" }], admin: { decision: "none", reason: "already_converted" },
    ownerSessions: { active: 1, revoked: 2 } });
  const fresh = review({ conversion: "fresh" });
  const granted = review({ owners: [{ id: "owner-1", status: "active" }], admin: { decision: "grant", accountId: "owner-1" }, ownerSessions: { active: 1, revoked: 1 } });
  const GRANTED = CONVERT("owner-1 (active)", "1 active and 1 revoked", "The single active former owner owner-1 holds the installation admin grant this plan writes.");
  const NONE_CASES = [
    ["no_owner", [], "no owner principal exists"],
    ["owner_not_active", [{ id: "owner-1", status: "revoked" }], "the only owner principal is not active"],
    ["several_owners", [{ id: "owner-1", status: "revoked" }, { id: "owner-2", status: "active" }], "more than one owner principal exists"],
  ] as const;
  const shown = (owners: ReadonlyArray<{ id: string; status: string }>) => owners.length === 0 ? "none" : owners.map(owner => `${owner.id} (${owner.status})`).join(", ");

  it.each([[57], [undefined]] as const)("at target %s keeps the historical lines exactly", target => {
    const lines = (value: AccountReview) => target === undefined ? describeAccounts([], value) : describeAccounts([], value, target);
    expect(lines(fresh)).toEqual([HISTORICAL_FRESH, HISTORICAL_RECORD]);
    expect(lines(recorded)).toEqual(RECORDED(HISTORICAL_RECORD));
    expect(lines(granted)).toEqual(GRANTED);
    for (const [reason, owners, text] of NONE_CASES) {
      expect(lines(review({ owners: [...owners], admin: { decision: "none", reason } }))).toEqual(
        CONVERT(shown(owners), "0 active and 0 revoked", `No former owner holds admin after the upgrade (${text}). ${HISTORICAL_NO_ADMIN}`));
    }
  });

  it.each([[58], [59], [60], [61], [62], [63], [64]] as const)("at target %s names the local operator's explicit first admin grant and never a grant from the record", target => {
    expect(describeAccounts([], fresh, target)).toEqual([FRESH, RECORD]);
    expect(describeAccounts([], recorded, target)).toEqual(RECORDED(RECORD));
    // A single active owner: the plan's own grant, with no operator step.
    expect(describeAccounts([], granted, target)).toEqual(GRANTED);
    for (const [reason, owners, text] of NONE_CASES) {
      expect(describeAccounts([], review({ owners: [...owners], admin: { decision: "none", reason } }), target)).toEqual(
        CONVERT(shown(owners), "0 active and 0 revoked", `No former owner holds admin after the upgrade (${text}). ${FIRST_ADMIN}`));
    }
    for (const value of [fresh, recorded]) expect(describeAccounts([], value, target).join("\n")).not.toMatch(/later release|grants admin to|holds the installation admin grant/);
  });

  it("keeps the exported constants equal to the written-out lines and the role-grants target at step 58", () => {
    expect([ACCOUNT_RECORD_GRANTS_NOTHING, ACCOUNT_RECORD_GRANTS_NOTHING_OPERATOR_ADMIN, ACCOUNT_FIRST_ADMIN_BY_OPERATOR, ACCOUNT_FRESH_RECORD, ACCOUNT_FRESH_RECORD_FROM_57])
      .toEqual([HISTORICAL_RECORD, RECORD, FIRST_ADMIN, HISTORICAL_FRESH, FRESH]);
    expect(ACCOUNT_ROLE_GRANTS_TARGET).toBe(ROLE_REVISION_VERSION);
  });

  it("passes the plan's target to the account lines: an inspect at 57 keeps the historical guidance, one at 58 the operator's grant", () => {
    const paths = installation();
    createFencedAt49(paths.databasePath);
    write(paths, seed([{ id: "owner-1", status: "revoked" }]));
    const line = (guidance: string) => `No former owner holds admin after the upgrade (the only owner principal is not active). ${guidance}`;
    const lower = inspectSqliteUpgrade(paths, 57);
    expect(lower).toMatchObject({ state: "upgrade_needed", target: 57 });
    expect(lower.acts).toContain(line(HISTORICAL_NO_ADMIN));
    expect(requireActs(lower).join("\n")).not.toMatch(/admin-role|adminRevision/);
    const current = inspectSqliteUpgrade(paths, 58);
    expect(current).toMatchObject({ state: "upgrade_needed", target: 58 });
    expect(current.acts).toContain(line(FIRST_ADMIN));
    expect(requireActs(current).join("\n")).not.toMatch(/later release adds admin grants/);
    // The wording is not part of the plan: the same database gives the same account review and conversion at both targets, and no admin grant.
    const accountActs = (inspection: UpgradeInspection) => inspection.plan!.acts.filter(act => act.kind === CONVERT_OWNERS || act.kind === GRANT_ADMIN);
    expect(current.review!.accounts).toEqual(lower.review!.accounts);
    expect(accountActs(current)).toEqual(accountActs(lower));
    expect(accountActs(current)).toEqual([{ kind: CONVERT_OWNERS, payload: { owners: [{ id: "owner-1", status: "revoked" }], admin: null } }]);
  }, CYCLE);
});

describe("a pre-fence installation with owners", () => {
  it("establishes to a pending 57 keeping its owners and identity, and only the upgrade converts them", async () => {
    const paths = installation(), calls = { count: 0 };
    mkdirSync(paths.dataDirectory, { recursive: true, mode: 0o700 });
    const database = unmanagedFixtureDatabase(paths.databasePath);
    try {
      database.exec(readFileSync(new URL("./fixtures/schema-v40.sql", import.meta.url), "utf8"));
      database.exec(`INSERT INTO remote_principals(id,kind,status) VALUES('owner-1','owner','active'),('agent-1','agent','active');
        INSERT INTO principal_credentials(id,principal_id,kind,label,token_prefix,verifier_hash,status,created_at,revoked_at) VALUES
          ('session-active','owner-1','owner_session','Owner','wts_a','${"a".repeat(64)}','active','${AT}',NULL)`);
    } finally { database.close(); }
    chmodSync(paths.databasePath, 0o600);
    expect(inspectSqliteUpgrade(paths)).toMatchObject({ state: "pre_fence", nextStep: "auth fence establish", schemaVersion: 40 });
    const before = principals(paths);
    const status = maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF);
    expect(status).toMatchObject({ trusted: false, establishmentAllowed: true });
    expect(maintainSqliteSecurityFence(paths, { action: "establish", expect: status.preflight }, HANDOFF)).toMatchObject({ trusted: true, schemaVersion: 64 });
    expect(markerState(paths)).toBe("pending");
    // Establishment converts nothing: the owner rows give the identity, in the witness and from the database.
    expect(principals(paths)).toEqual(before);
    expect(continuity(paths)).toEqual({ record: [], members: [] });
    expect(witness(paths).owner).toBe("owner-1");
    expect(identity(paths)).toBe("owner-1");
    const { inspection, result } = await upgrade(paths, calls);
    expect(inspection.review).toMatchObject({ accounts: { conversion: "convert", owners: [{ id: "owner-1", status: "active" }], admin: { decision: "grant", accountId: "owner-1" }, ownerSessions: { active: 1, revoked: 0 } } });
    expect(result).toMatchObject({ state: "current", schemaVersion: 64 });
    expect(calls.count).toBe(1);
    expect(principals(paths)).toEqual(converted(before));
    expect(sessions(paths)).toEqual([{ id: "session-active", principal_id: "owner-1", status: "revoked", revoked: 1 }]);
    expect(grants(paths)).toEqual([{ account_id: "owner-1", role: "admin", scope_kind: "installation", project_id: null }]);
    expect(continuity(paths).record).toEqual([expect.objectContaining({ origin: "upgrade", owners: 1, identity: "owner-1", plan_hash: inspection.planHash })]);
    expect(witness(paths)).toMatchObject({ state: "confirmed", owner: "owner-1" });
    new SqliteStateStore(paths.databasePath).close();
  }, CYCLE);

  it("refuses to establish one whose owner ID cannot be read exactly: every command names the owner continuity failure, with no backup, witness or write", async () => {
    const paths = installation(), calls = { count: 0 };
    mkdirSync(paths.dataDirectory, { recursive: true, mode: 0o700 });
    const database = unmanagedFixtureDatabase(paths.databasePath);
    try {
      database.exec(readFileSync(new URL("./fixtures/schema-v40.sql", import.meta.url), "utf8"));
      database.exec("INSERT INTO remote_principals(id,kind,status) VALUES('owner-1','owner','active'),('agent-1','agent','active')");
    } finally { database.close(); }
    chmodSync(paths.databasePath, 0o600);
    // The positive control: with readable owners the next step is establishment, and no category is named.
    expect(inspectSqliteUpgrade(paths)).toMatchObject({ state: "pre_fence", nextStep: "auth fence establish", schemaVersion: 40 });
    expect(maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF)).not.toHaveProperty("ownerContinuity");
    rawWrite(paths, "INSERT INTO remote_principals(id,kind,status) VALUES(CAST(X'6F80' AS TEXT),'owner','active')");
    const directory = join(paths.dataDirectory, "..", "establish-backups");
    const image = () => ({
      database: [paths.databasePath, `${paths.databasePath}-wal`].map(file => existsSync(file) && statSync(file).size > 0 ? readFileSync(file).toString("base64") : "empty"),
      fence: existsSync(securityFenceRoot(canonical(paths))), plan: existsSync(upgradePlanPath(canonical(paths))), directory: existsSync(directory), backups: calls.count,
    });
    const before = { image: image(), principals: principals(paths) };

    expect(inspectSqliteUpgrade(paths)).toMatchObject({ state: "pre_fence", nextStep: OWNER_CONTINUITY_NEXT_STEP, schemaVersion: 40, target: 64 });
    const applied = await failure<Error>(() => applySqliteUpgrade(paths, { expect: "0".repeat(64) }, backups(paths, calls)));
    expect(applied).toMatchObject({ name: "UpgradeError", code: "upgrade_wrong_state", nextStep: OWNER_CONTINUITY_NEXT_STEP, state: "pre_fence", committed: false });
    expect(applied.message).toBe(WRONG_STATE_OWNER_CONTINUITY);
    const status = maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF);
    expect(status).toMatchObject({ code: "security_fence_establishment_required", trusted: false, establishmentAllowed: true, schemaVersion: 40, ownerContinuity: { reason: "owner_id" } });
    expect(await fenceCommand(paths, "inspect")).toMatchObject({ ownerContinuity: { reason: "owner_id" }, nextStep: OWNER_CONTINUITY_NEXT_STEP });
    // Establishment, without and with its backup, and through the command: refused after the preflight, before any backup.
    const guidance = { code: "security_fence_recovery_required", ownerContinuity: "owner_id", message: `security_fence_recovery_required: ${OWNER_CONTINUITY_GUIDANCE}` };
    const plain = await failure(() => maintainSqliteSecurityFence(paths, { action: "establish", expect: status.preflight }, HANDOFF));
    expect(plain).toBeInstanceOf(SecurityFenceOwnerContinuityError);
    expect(plain).toMatchObject(guidance);
    const backed = await failure(() => establishSqliteSecurityFence(paths, { action: "establish", expect: status.preflight }, HANDOFF, backups(paths, calls)));
    expect(backed).toBeInstanceOf(SecurityFenceOwnerContinuityError);
    expect(backed).toMatchObject(guidance);
    expect(await fenceRefusal(paths, "establish", "--expect", status.preflight, "--backup-dir", directory)).toEqual({ code: "security_fence_recovery_required", error: OWNER_CONTINUITY_GUIDANCE });
    // A stale preflight is still refused first.
    expect(code(() => maintainSqliteSecurityFence(paths, { action: "establish", expect: "0".repeat(64) }, HANDOFF))).toBe("security_fence_preflight_changed");
    // Below 57 nothing changes: establishment stays the next step and its refusal is the plain one.
    expect(inspectSqliteUpgrade(paths, 52)).toMatchObject({ state: "pre_fence", nextStep: "auth fence establish", target: 52 });
    expect(maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF, 52)).not.toHaveProperty("ownerContinuity");
    const lower = await failure(() => maintainSqliteSecurityFence(paths, { action: "establish", expect: status.preflight }, HANDOFF, 52));
    expect(lower).toMatchObject({ name: "SecurityFenceError", code: "security_fence_recovery_required" });
    expect(lower).not.toBeInstanceOf(SecurityFenceOwnerContinuityError);
    // Nothing written: the database and its WAL, no witness, plan, backup or backup directory, the principals as they were.
    expect({ image: image(), principals: principals(paths) }).toEqual(before);
    expect(before.image).toMatchObject({ fence: false, plan: false, directory: false, backups: 0 });
    expect(raw(paths, database => database.prepare("SELECT max(version) FROM schema_migrations").pluck().get())).toBe(40);
  }, CYCLE);
});

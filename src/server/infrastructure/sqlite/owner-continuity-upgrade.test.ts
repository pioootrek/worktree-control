// test-tier: heavy (file fixtures and full upgrade cycles)
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
import { SecurityFence, securityFenceRoot } from "./security-fence";
import { maintainSqliteSecurityFence } from "./security-maintenance";
import { applySqliteUpgrade, inspectSqliteUpgrade, type UpgradeBackup } from "./upgrade-maintenance";
import { upgradePlanHash, upgradePlanPath, type UpgradePlan } from "./upgrade-plan";
import { CONVERT_OWNERS } from "./account-upgrade-acts";
import { GRANT_ADMIN } from "./authority-upgrade-acts";
import { hash } from "./security-fence-record";
import { readOwnerIdentity } from "./owner-continuity-migration";
import { createFencedAt49, createFencedDatabase } from "./fixtures/released-schema";
import { resumeFixtureSecurity } from "./fixtures/protected-security";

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
const backups = (paths: AppPaths, calls = { count: 0 }): UpgradeBackup => async source => {
  calls.count++;
  const destination = join(paths.dataDirectory, "..", `backup-${randomUUID()}`);
  return { root: destination, manifest: await createControllerBackup(source, destination, { applicationVersion: "test", attachmentDirectory: paths.knowledgeAttachmentDirectory }) };
};
const raw = <T,>(paths: AppPaths, read: (database: Database.Database) => T): T => {
  const database = new Database(paths.databasePath, { readonly: true, fileMustExist: true });
  try { return read(database); } finally { database.close(); }
};
async function failure<T = { code: string; committed?: boolean }>(operation: () => unknown): Promise<T> {
  try { await operation(); } catch (error) { return error as T; }
  throw new Error("expected a refusal");
}
const code = (operation: () => unknown) => { try { operation(); } catch (error) { return (error as { code?: unknown }).code; } return "admitted"; };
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
async function upgrade(paths: AppPaths, calls = { count: 0 }) {
  const inspection = inspectSqliteUpgrade(paths);
  expect(inspection).toMatchObject({ state: "upgrade_needed", target: 57 });
  return { inspection, result: await applySqliteUpgrade(paths, { expect: inspection.planHash! }, backups(paths, calls)) };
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
const markerState = (paths: AppPaths) => raw(paths, database => database.prepare("SELECT state FROM upgrade_marker").pluck().get());
const identity = (paths: AppPaths) => raw(paths, readOwnerIdentity);

const CASES: Array<[string, Owner[], string | null, { decision: "grant"; accountId: string } | { decision: "none"; reason: string }]> = [
  ["no owner", [], null, { decision: "none", reason: "no_owner" }],
  ["one active owner", [{ id: "owner-1", status: "active" }], "owner-1", { decision: "grant", accountId: "owner-1" }],
  ["one revoked owner", [{ id: "owner-1", status: "revoked" }], "owner-1", { decision: "none", reason: "owner_not_active" }],
  ["several owners, one active", [{ id: "owner-b", status: "active" }, { id: "owner-a", status: "revoked" }], hash(["owner-a", "owner-b"]), { decision: "none", reason: "several_owners" }],
];
const sorted = (owners: Owner[]) => [...owners].sort((a, b) => a.id < b.id ? -1 : 1);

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
    expect(result).toMatchObject({ state: "current", schemaVersion: 57 });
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
    expect(resumeAt(paths)).toMatchObject({ trusted: true, quarantined: true, schemaVersion: 57 });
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
      expect(inspection.acts).toContain("No admin grant is derived from that record: an installation without an admin gets its first admin from the local operator.");
      expect(result).toMatchObject({ state: "current", schemaVersion: 57 });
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

  it("never converts or decides at `auth fence resume`: a pending 56 reaches 57 with its owners, and only the upgrade converts them", async () => {
    const paths = installation();
    createFencedDatabase(paths.databasePath, 56);
    write(paths, seed([{ id: "owner-1", status: "active" }]));
    const before = principals(paths);
    expect(resumeAt(paths)).toMatchObject({ trusted: true, quarantined: true, schemaVersion: 57 });
    expect(markerState(paths)).toBe("pending");
    expect(principals(paths)).toEqual(before);
    expect(continuity(paths)).toEqual({ record: [], members: [] });
    expect(grants(paths)).toEqual([]);
    expect(witness(paths).owner).toBe("owner-1");
    expect(identity(paths)).toBe("owner-1");
    // A second resume of the structure-current, pending database changes nothing about owners either.
    expect(resumeAt(paths)).toMatchObject({ trusted: true, quarantined: true, schemaVersion: 57 });
    expect(principals(paths)).toEqual(before);
    const { inspection, result } = await upgrade(paths);
    expect(inspection.plan!.steps).toEqual([]);
    expect(inspection.review).toMatchObject({ accounts: { conversion: "convert", admin: { decision: "grant", accountId: "owner-1" } } });
    expect(result).toMatchObject({ state: "current", schemaVersion: 57 });
    expect(principals(paths)).toEqual(converted(before));
    expect(witness(paths).owner).toBe("owner-1");
  }, CYCLE);
});

describe("an interrupted conversion", () => {
  /** A fault inside the upgrade's transaction (its audit event), or after its COMMIT (initializeSchema's finally). */
  const auditFault = () => {
    let injected = false;
    const prepare = Database.prototype.prepare;
    vi.spyOn(Database.prototype, "prepare").mockImplementation(function (this: Database.Database, source: string) {
      if (source.startsWith("INSERT INTO controller_audit_events") && source.includes("'authentication.upgrade_applied'")) { injected = true; throw new Error("fixture audit fault"); }
      return prepare.call(this, source);
    } as typeof prepare);
    return () => injected;
  };
  const postCommitFault = () => {
    let injected = false;
    const pragma = Database.prototype.pragma;
    vi.spyOn(Database.prototype, "pragma").mockImplementation(function (this: Database.Database, source, options) {
      const result = pragma.call(this, source, options);
      if (!injected && source === "foreign_keys = ON" && !this.inTransaction && this.prepare("SELECT 1 FROM controller_audit_events WHERE event_type='authentication.upgrade_applied'").get()) {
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
    const injected = fault();
    expect(await failure(() => applySqliteUpgrade(paths, { expect: inspection.planHash! }, backups(paths)))).toMatchObject({ code: "upgrade_outcome_uncertain", nextStep: "auth fence resume", committed });
    expect(injected()).toBe(true); vi.restoreAllMocks();
    // The pending witness binds the owner identity, which the database gives on either side of the COMMIT.
    expect(witness(paths)).toMatchObject({ format: 2, state: "pending", owner: "owner-1", upgrade: { plan: inspection.planHash } });
    expect(identity(paths)).toBe("owner-1");
    expect(principals(paths)).toEqual(committed ? converted(before) : before);
    // Rolled back, the database is still the released 49, without the step-57 tables; committed, it holds the record.
    expect(raw(paths, database => database.prepare("SELECT max(version) FROM schema_migrations").pluck().get())).toBe(committed ? 57 : 49);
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
    expect(result).toMatchObject({ state: "current", schemaVersion: 57 });
    expect(principals(paths)).toEqual(converted(before));
    // Rolled back: the retry is the first conversion and grants; committed: the recorded conversion is never granted again.
    expect(grants(paths)).toEqual(committed ? [] : [{ account_id: "owner-1", role: "admin", scope_kind: "installation", project_id: null }]);
    expect(continuity(paths).record).toEqual([expect.objectContaining({ origin: "upgrade", owners: 1, identity: "owner-1", plan_hash: committed ? inspection.planHash : next.planHash })]);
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

// test-tier: heavy (file fixtures and full upgrade cycles)
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { resolveAppPaths, type AppPaths } from "../../paths";
import { unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { createControllerBackup } from "../../controller-backup";
import { acknowledgeRecoveredBackupHandoff, preflightSecurityRecoveryHandoff } from "../../modules/backups";
import { SqliteStateStore } from "./sqlite-state-store";
import { SecurityFence, securityFenceRoot } from "./security-fence";
import { establishSqliteSecurityFence, maintainSqliteSecurityFence } from "./security-maintenance";
import type { MaintenanceBackup } from "./backup-binding";
import { applySqliteUpgrade, inspectSqliteUpgrade, type UpgradeBackup } from "./upgrade-maintenance";
import { upgradePlanPath } from "./upgrade-plan";
import type { UpgradeError } from "./upgrade-contract";
import { CREATE_OPERATOR_PRINCIPAL } from "./operator-upgrade-acts";
import { CONVERT_OWNERS } from "./account-upgrade-acts";
import { providerAdminErrorBody } from "../../modules/authentication";
import { runSecurityFenceCommand } from "@/cli/security-fence";
import { createFencedAt49, createFencedDatabase, openStoreAt } from "./fixtures/released-schema";
import { addRegistration } from "../../../../tests/support/stored-state";

/**
 * Step 56 (S2-1) through the offline maintenance: the explicit upgrade's
 * operator act creates the reserved author once, after every older row; a
 * principal already holding the reserved ID is refused by the upgrade's
 * inspect and apply and by the fence's establishment and resume before any
 * plan, backup, witness or write; a quarantine keeps the reserved author and
 * its history, and the next upgrade finds it present. Idempotency records
 * that survive the recovery answer unknown, as before. Since step 61 the
 * upgrade runs at the supported target 64: the operator act still follows
 * every mapping and authority act, and only the account act follows it.
 * Its sources there are the released 49 and a pending 64; a database at an
 * intermediate schema is refused by its opening, so the step's behaviour from
 * a 55 or a 57 is exercised at explicit lower targets.
 */
const CYCLE = 30_000;
const AT = "2026-12-01T00:00:00.000Z";
const OPERATOR_ROW = { id: "operator", kind: "operator", status: "active" };
const HANDOFF = { preflight: (database: string) => { preflightSecurityRecoveryHandoff(database); }, acknowledge: acknowledgeRecoveredBackupHandoff };
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const installation = (): AppPaths => { const root = mkdtempSync(join(tmpdir(), "operator-upgrade-")); roots.push(root); return resolveAppPaths(join(root, "data")); };
const canonical = (paths: AppPaths) => join(realpathSync(paths.dataDirectory), "state.sqlite3");
const backups = (paths: AppPaths, calls: { count: number }, schemaCeiling?: number): UpgradeBackup => async source => {
  calls.count++;
  const destination = join(paths.dataDirectory, "..", `backup-${randomUUID()}`);
  return { root: destination, manifest: await createControllerBackup(source, destination, { applicationVersion: "test", attachmentDirectory: paths.knowledgeAttachmentDirectory, schemaCeiling }) };
};
/** The database and its WAL; a missing and an empty WAL are the same state. */
const bytes = (paths: AppPaths) => [paths.databasePath, `${paths.databasePath}-wal`].map(file => existsSync(file) && statSync(file).size > 0 ? readFileSync(file).toString("base64") : "empty");
const raw = <T,>(paths: AppPaths, read: (database: Database.Database) => T): T => {
  const database = new Database(paths.databasePath, { readonly: true, fileMustExist: true });
  try { return read(database); } finally { database.close(); }
};
const principals = (paths: AppPaths) => raw(paths, database => database.prepare("SELECT id,kind,status FROM remote_principals ORDER BY rowid").all());
const history = (paths: AppPaths) => raw(paths, database => database.prepare("SELECT * FROM knowledge_history ORDER BY id").all());
const watermark = (paths: AppPaths) => raw(paths, database => database.prepare("SELECT seq FROM sqlite_sequence WHERE name='knowledge_history'").pluck().get());
const version = (paths: AppPaths) => raw(paths, database => database.prepare("SELECT max(version) FROM schema_migrations").pluck().get());
/** The ordinary store at an explicit lower `target`, or at the supported version. */
const openStore = (paths: AppPaths, target?: number) => target === undefined ? new SqliteStateStore(paths.databasePath) : openStoreAt(paths.databasePath, target);
const markerState = (paths: AppPaths) => raw(paths, database => database.prepare("SELECT state FROM upgrade_marker").pluck().get());
async function failure<T = UpgradeError>(operation: () => unknown): Promise<T> {
  try { await operation(); } catch (error) { return error as T; }
  throw new Error("expected a refusal");
}
/** Writes outside the owner, then confirms the fence over the result, as a fixture of an older build would leave it. */
function write(paths: AppPaths, sql: string): void {
  const database = unmanagedFixtureDatabase(paths.databasePath);
  try { database.exec(sql); SecurityFence.attach(canonical(paths), database, true); } finally { database.close(); }
}
/** `auth fence resume` at `target` of a trusted database, after removing its witness (it becomes untrusted). */
function resumeAt(paths: AppPaths, target?: number) {
  rmSync(join(securityFenceRoot(canonical(paths)), "witness.json"));
  const status = maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF, target);
  return maintainSqliteSecurityFence(paths, { action: "resume", expect: status.preflight, mode: "token" }, HANDOFF, target);
}
/** The bounded finding every collision report carries, for a conflicting row of `kind` and `status`. */
const COLLISION = (kind: string, status: string) => ({ count: 1, truncated: false,
  findings: [{ table: "remote_principals", id: "operator", problem: `the reserved operator ID names a principal of kind ${kind} and status ${status}; it is never converted or replaced` }] });
const RESOLVE = "resolve the operator ID collision";
/** `auth fence inspect` as the CLI prints it, at the supported target. */
async function cliInspect(paths: AppPaths): Promise<Record<string, unknown>> {
  const lines: string[] = [];
  await runSecurityFenceCommand(["fence", "inspect"], paths, line => { lines.push(line); });
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0]!) as Record<string, unknown>;
}
/** Counts the calls of the backup handed to the establishment's in-process form by {@link trustedAttempts}. */
const backupCalls = { count: 0 };
type Attempt = { refused: false; result: Record<string, unknown> } | { refused: true; error: Record<string, unknown> };
async function attempt(operation: () => unknown): Promise<Attempt> {
  try { return { refused: false, result: await operation() as Record<string, unknown> }; } catch (error) { return { refused: true, error: error as Record<string, unknown> }; }
}
/** An `auth fence` command as the CLI prints its one result line. */
async function cliFence(paths: AppPaths, args: string[]): Promise<Record<string, unknown>> {
  const lines: string[] = [];
  await runSecurityFenceCommand(["fence", ...args], paths, line => { lines.push(line); });
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0]!) as Record<string, unknown>;
}
/** Every form of establish and resume in process at `target`, each with the current preflight; at the supported target (omitted) through the CLI too, which takes no other. */
async function trustedAttempts(paths: AppPaths, backupDirectory: string, target?: number): Promise<Record<string, Attempt>> {
  backupCalls.count = 0;
  const preflight = () => maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF, target).preflight;
  const backup: MaintenanceBackup = async () => { backupCalls.count++; throw new Error("no backup is expected"); };
  const results: Record<string, Attempt> = {
    establish: await attempt(() => maintainSqliteSecurityFence(paths, { action: "establish", expect: preflight() }, HANDOFF, target)),
    backupEstablish: await attempt(() => establishSqliteSecurityFence(paths, { action: "establish", expect: preflight() }, HANDOFF, backup, target)),
    resume: await attempt(() => maintainSqliteSecurityFence(paths, { action: "resume", expect: preflight(), mode: "token" }, HANDOFF, target)),
  };
  if (target === undefined) {
    results.cliEstablish = await attempt(() => cliFence(paths, ["establish", "--expect", preflight(), "--backup-dir", backupDirectory]));
    results.cliResume = await attempt(() => cliFence(paths, ["resume", "--expect", preflight(), "--mode", "token"]));
  }
  return results;
}
const SEED = `INSERT OR IGNORE INTO remote_principals(id,kind,status) VALUES('installation','installation','active');
  INSERT INTO remote_principals(id,kind,status) VALUES('agent-1','agent','revoked');
  INSERT INTO knowledge_projects(id,name,status,revision,created_at,updated_at) VALUES('project-a','A','active',1,'${AT}','${AT}');
  INSERT INTO knowledge_history(id,project_id,record_kind,record_id,operation,previous_json,principal_id,authentication_method,revision,created_at) VALUES
    (3,'project-a','project','project-a','created',NULL,'installation','installation_token',1,'${AT}'),
    (8,'project-a','project','project-a','updated','{"name":"A"}','installation','none',2,'${AT}');
  UPDATE sqlite_sequence SET seq=20 WHERE name='knowledge_history';`;

describe("the reserved operator author through the explicit upgrade", () => {
  it("creates it once from the released 49, after every older row, with the history, its labels and watermark kept", async () => {
    const paths = installation(), calls = { count: 0 };
    createFencedAt49(paths.databasePath);
    write(paths, SEED);
    const before = { principals: principals(paths), history: history(paths), watermark: watermark(paths) };
    expect(before.watermark).toBe(20);
    const inspection = inspectSqliteUpgrade(paths);
    expect(inspection).toMatchObject({ state: "upgrade_needed", schemaVersion: 49, target: 64, marker: "absent" });
    // The operator's act follows every mapping and authority act, with its review and lines; only the account act (step 57, no owner here) follows it.
    expect(inspection.plan!.acts.slice(-2)).toEqual([{ kind: CREATE_OPERATOR_PRINCIPAL, payload: { principalId: "operator" } }, { kind: CONVERT_OWNERS, payload: { owners: [], admin: null } }]);
    expect(inspection.plan!.acts.filter(act => act.kind === CREATE_OPERATOR_PRINCIPAL)).toHaveLength(1);
    expect(inspection.review).toMatchObject({ operator: { principal: "create" } });
    expect(inspection.acts).toEqual(expect.arrayContaining([
      "Create the reserved local operator author operator: it records local socket and offline lock writes from now on.",
      "It is provenance only: it cannot sign in, receive a token, hold a role or grant, or own a worker. Earlier installation / none history keeps its labels.",
    ]));
    // Inspect writes the plan, not the row.
    expect(principals(paths)).toEqual(before.principals);
    expect(await applySqliteUpgrade(paths, { expect: inspection.planHash! }, backups(paths, calls))).toMatchObject({ state: "current", schemaVersion: 64 });
    expect(calls.count).toBe(1);
    expect(principals(paths)).toEqual([...before.principals, OPERATOR_ROW]);
    expect(history(paths)).toEqual(before.history);
    expect(watermark(paths)).toBe(20);
    expect(markerState(paths)).toBe("complete");
    // The ordinary store opens it, never returns it as an account, and commits a fenced write.
    const store = new SqliteStateStore(paths.databasePath);
    try {
      expect(store.getPrincipal("operator")).toBeNull();
      expect(store.listPrincipals().map(principal => principal.id)).not.toContain("operator");
      addRegistration(store, { name: "After", repositoryPath: join(paths.dataDirectory, "..", "repo"), port: 3456, executable: "pnpm", args: ["dev"] });
    } finally { store.close(); }
    new SqliteStateStore(paths.databasePath).close();
  }, CYCLE);

  it.each([[56, [56]], [63, [56, 57, 58, 59, 60, 61, 62, 63]]] as const)("creates it for a pending 55 reached by resume, as the only act of the operator domain, at the explicit lower target %i", async (target, steps) => {
    const paths = installation(), calls = { count: 0 };
    createFencedDatabase(paths.databasePath, 55);
    write(paths, SEED);
    expect(resumeAt(paths, 55)).toMatchObject({ trusted: true, quarantined: true, schemaVersion: 55 });
    const before = { principals: principals(paths), history: history(paths) };
    const inspection = inspectSqliteUpgrade(paths, target);
    expect(inspection).toMatchObject({ state: "upgrade_needed", schemaVersion: 55, target, marker: "pending" });
    expect(inspection.plan!.steps.map(step => step.version)).toEqual(steps);
    expect(inspection.plan!.acts.filter(act => act.kind === CREATE_OPERATOR_PRINCIPAL)).toEqual([{ kind: CREATE_OPERATOR_PRINCIPAL, payload: { principalId: "operator" } }]);
    expect(await applySqliteUpgrade(paths, { expect: inspection.planHash! }, backups(paths, calls, target), target)).toMatchObject({ state: "current", schemaVersion: target });
    expect(calls.count).toBe(1);
    expect(principals(paths)).toEqual([...before.principals, OPERATOR_ROW]);
    expect(history(paths)).toEqual(before.history);
    openStoreAt(paths.databasePath, target).close();
  }, CYCLE);

  /** [the schema the reserved author and its history are written at, the target of the resume and the upgrade: undefined is the supported 64] */
  const PRESENT: Array<[number, number | undefined]> = [[64, undefined], [57, 63]];
  it.each(PRESENT)("keeps it and its history through a quarantine of %i (explicit target: %s); the next upgrade finds it present and writes no second row", async (source, target) => {
    const paths = installation(), calls = { count: 0 }, reached = target ?? 64;
    createFencedDatabase(paths.databasePath, source);
    write(paths, `INSERT INTO knowledge_projects(id,name,status,revision,created_at,updated_at) VALUES('project-a','A','active',1,'${AT}','${AT}');
      INSERT INTO knowledge_history(project_id,record_kind,record_id,operation,previous_json,principal_id,authentication_method,revision,created_at) VALUES
        ('project-a','project','project-a','created',NULL,'operator','local_lock',1,'${AT}'),('project-a','project','project-a','updated','{}','operator','local_socket',2,'${AT}');`);
    const before = { principals: principals(paths), history: history(paths) };
    expect(before.principals.filter(row => (row as { kind: string }).kind === "operator")).toEqual([OPERATOR_ROW]);
    expect(resumeAt(paths, target)).toMatchObject({ trusted: true, quarantined: true, schemaVersion: reached });
    expect(markerState(paths)).toBe("pending");
    expect({ principals: principals(paths), history: history(paths) }).toEqual(before);
    expect(() => openStore(paths, target)).toThrowError(expect.objectContaining({ code: "upgrade_required" }));
    const inspection = inspectSqliteUpgrade(paths, target);
    expect(inspection).toMatchObject({ state: "upgrade_needed", schemaVersion: reached, target: reached, marker: "pending" });
    expect(inspection.plan!.acts.map(act => act.kind)).not.toContain(CREATE_OPERATOR_PRINCIPAL);
    expect(inspection.review).toMatchObject({ operator: { principal: "present" } });
    expect(inspection.acts).toContain("The reserved local operator author operator exists and stays as it is.");
    expect(await applySqliteUpgrade(paths, { expect: inspection.planHash! }, backups(paths, calls, target), target)).toMatchObject({ state: "current", schemaVersion: reached });
    expect({ principals: principals(paths), history: history(paths) }).toEqual(before);
    openStore(paths, target).close();
  }, CYCLE);

  it.each(PRESENT)("answers unknown for an idempotency record written at %i that survives the recovery and the upgrade (explicit target: %s)", async (source, target) => {
    const paths = installation(), calls = { count: 0 };
    createFencedDatabase(paths.databasePath, source);
    write(paths, `INSERT INTO operation_idempotency(operation_id,principal,idempotency_key,attempt,key_id,fingerprint,state,resources_json,result_json,transitions_json,
      charged_bytes,created_at,updated_at,expires_at) VALUES('fixture.write','operator','k-1','attempt-1','${"0".repeat(32)}','hmac-sha256:v1:${"e".repeat(64)}','completed','{}','1',NULL,2,1,1,${Date.now() + 3_600_000})`);
    expect(raw(paths, database => database.prepare("SELECT state,result_json FROM operation_idempotency").all())).toEqual([{ state: "completed", result_json: "1" }]);
    resumeAt(paths, target);
    const inspection = inspectSqliteUpgrade(paths, target);
    expect(await applySqliteUpgrade(paths, { expect: inspection.planHash! }, backups(paths, calls, target), target)).toMatchObject({ state: "current", schemaVersion: target ?? 64 });
    expect(raw(paths, database => database.prepare("SELECT idempotency_key,state,result_json FROM operation_idempotency").all()))
      .toEqual([{ idempotency_key: "k-1", state: "unknown", result_json: null }]);
    expect(principals(paths).filter(row => (row as { kind: string }).kind === "operator")).toEqual([OPERATOR_ROW]);
  }, CYCLE);
});

describe("a principal already holding the reserved operator ID", () => {
  it("is refused in the released 49 by the fence resume at 64, and by the upgrade's inspect and apply, before any plan, backup or write", async () => {
    const paths = installation(), calls = { count: 0 };
    createFencedAt49(paths.databasePath);
    write(paths, `${SEED} INSERT INTO remote_principals(id,kind,status) VALUES('operator','agent','active');`);
    const before = { principals: principals(paths), history: history(paths) };
    // A witness readable by others: the inspection keeps its own diagnosis beside the collision.
    const witnessFile = join(securityFenceRoot(canonical(paths)), "witness.json");
    chmodSync(witnessFile, 0o644);
    expect(maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF)).toMatchObject({ trusted: false, witness: { phase: "unsafe", recovery: "explicit" }, operatorCollision: COLLISION("agent", "active") });
    chmodSync(witnessFile, 0o600);
    // The resume at the supported target refuses before its backup, witness or quarantine.
    rmSync(witnessFile);
    const status = maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF);
    const unchanged = bytes(paths);
    // Inspection already names the conflicting row and the migration it needs, not the resume.
    expect(status).toMatchObject({ code: "security_fence_recovery_required", trusted: false, establishmentAllowed: false, witness: { phase: "missing", recovery: "explicit" }, operatorCollision: COLLISION("agent", "active") });
    expect(await cliInspect(paths)).toMatchObject({ trusted: false, operatorCollision: COLLISION("agent", "active"), nextStep: RESOLVE });
    const fenced = await failure(() => inspectSqliteUpgrade(paths));
    expect(fenced).toMatchObject({ code: "upgrade_operator_collision", nextStep: RESOLVE, state: "fenced", committed: false, details: COLLISION("agent", "active") });
    // At an explicit target below 56 the reserved ID means nothing: the status keeps its shape and the resume step.
    const lower = maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF, 55);
    expect(lower).not.toHaveProperty("operatorCollision");
    expect(inspectSqliteUpgrade(paths, 55)).toMatchObject({ state: "fenced", nextStep: "auth fence resume" });
    expect(bytes(paths)).toEqual(unchanged);
    // The resume with the current preflight (a read-only open above may have left an empty WAL, which the preflight binds).
    const current = maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF).preflight;
    const resumed = await failure<{ code: string; committed?: boolean; message: string }>(() => maintainSqliteSecurityFence(paths, { action: "resume", expect: current, mode: "token" }, HANDOFF));
    expect(resumed).toMatchObject({ name: "SecurityFenceError", code: "security_fence_operator_collision" });
    expect(resumed.message).not.toMatch(/auth fence inspect/);
    expect(providerAdminErrorBody(resumed)).toEqual({ code: "security_fence_operator_collision",
      error: "A principal already holds the reserved operator ID; it is never converted or replaced. Nothing was changed. Keep the database, its witness and backups; resolve the conflict through a reviewed migration of that principal before establishing or resuming." });
    expect(resumed.committed).not.toBe(true);
    expect(bytes(paths)).toEqual(unchanged);
    expect(existsSync(witnessFile)).toBe(false);
    // At the released 49 the resume knows no reserved ID; the upgrade to 64 then refuses it.
    expect(maintainSqliteSecurityFence(paths, { action: "resume", expect: maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF, 49).preflight, mode: "token" }, HANDOFF, 49))
      .toMatchObject({ trusted: true, quarantined: true, schemaVersion: 49 });
    const quarantined = bytes(paths);
    const inspected = await failure(() => inspectSqliteUpgrade(paths));
    expect(inspected).toMatchObject({ name: "UpgradeError", code: "upgrade_operator_collision", nextStep: RESOLVE, state: "upgrade_needed", committed: false, details: COLLISION("agent", "active") });
    expect(inspected.message).toBe("upgrade_operator_collision: A principal already holds the reserved operator ID; it is never converted or replaced. Nothing was written. "
      + "Keep the database, its witness and backups; resolve the conflict through a reviewed migration of that principal before the fence or the upgrade can continue. Next step: resolve the operator ID collision.");
    expect(JSON.stringify(inspected)).not.toContain("agent-1");
    expect(existsSync(upgradePlanPath(canonical(paths)))).toBe(false);
    const applied = await failure(() => applySqliteUpgrade(paths, { expect: "0".repeat(64) }, backups(paths, calls)));
    expect(applied).toMatchObject({ code: "upgrade_operator_collision", nextStep: RESOLVE, state: "upgrade_needed", committed: false, details: COLLISION("agent", "active") });
    expect(calls.count).toBe(0);
    expect(bytes(paths)).toEqual(quarantined);
    expect(principals(paths).filter(row => (row as { id: string }).id === "operator")).toEqual([{ id: "operator", kind: "agent", status: "active" }]);
    expect({ principals: principals(paths).filter(row => (row as { id: string }).id !== "operator"), history: history(paths) })
      .toEqual({ principals: before.principals.filter(row => (row as { id: string }).id !== "operator"), history: before.history });
    expect(version(paths)).toBe(49);
  }, CYCLE);

  it("is refused in a pending 55 by the upgrade and the resume at the explicit lower targets 56 and 63; at 64 the intermediate schema is refused first and the collision is not named", async () => {
    const paths = installation(), calls = { count: 0 };
    createFencedDatabase(paths.databasePath, 55);
    write(paths, `${SEED} INSERT INTO remote_principals(id,kind,status) VALUES('operator','agent','active');`);
    const before = { principals: principals(paths), history: history(paths) };
    // At 55 the resume knows no reserved ID.
    expect(resumeAt(paths, 55)).toMatchObject({ trusted: true, quarantined: true, schemaVersion: 55 });
    const quarantined = bytes(paths);
    const COLLIDES = { name: "UpgradeError", code: "upgrade_operator_collision", nextStep: RESOLVE, state: "upgrade_needed", committed: false, details: COLLISION("agent", "active") };
    for (const target of [56, 63]) {
      expect(await failure(() => inspectSqliteUpgrade(paths, target)), `${target}`).toMatchObject(COLLIDES);
      expect(await failure(() => applySqliteUpgrade(paths, { expect: "0".repeat(64) }, backups(paths, calls, target), target)), `${target}`).toMatchObject(COLLIDES);
    }
    const intermediate = [() => inspectSqliteUpgrade(paths), () => applySqliteUpgrade(paths, { expect: "0".repeat(64) }, backups(paths, calls)),
      () => maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF), () => cliInspect(paths)];
    for (const operation of intermediate) {
      const refused = await failure(operation);
      expect(refused).toMatchObject({ name: "UpgradeError", code: "upgrade_intermediate_schema", nextStep: "none", committed: false });
      expect(refused.details).toBeUndefined();
    }
    // Untrusted, the resume across step 56 refuses it before its witness or quarantine.
    const witnessFile = join(securityFenceRoot(canonical(paths)), "witness.json");
    rmSync(witnessFile);
    for (const target of [56, 63]) {
      const status = maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF, target);
      expect(status, `${target}`).toMatchObject({ code: "security_fence_recovery_required", trusted: false, operatorCollision: COLLISION("agent", "active") });
      expect(await failure(() => inspectSqliteUpgrade(paths, target)), `${target}`).toMatchObject({ ...COLLIDES, state: "fenced" });
      // The current preflight: a read-only open above may have left an empty WAL, which the preflight binds.
      const { preflight } = maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF, target);
      expect(await failure(() => maintainSqliteSecurityFence(paths, { action: "resume", expect: preflight, mode: "token" }, HANDOFF, target)), `${target}`)
        .toMatchObject({ name: "SecurityFenceError", code: "security_fence_operator_collision" });
    }
    expect(calls.count).toBe(0);
    expect(existsSync(witnessFile)).toBe(false);
    expect(existsSync(upgradePlanPath(canonical(paths)))).toBe(false);
    expect(bytes(paths)).toEqual(quarantined);
    expect({ principals: principals(paths), history: history(paths) }).toEqual(before);
    expect(version(paths)).toBe(55);
  }, CYCLE);

  /** [the trusted source below 56, the target: undefined is the supported 64, with the CLI forms] */
  const BELOW: Array<[number, number | undefined]> = [[49, undefined], [55, 63]];
  it.each(BELOW)("is refused by establish (with and without its backup) and resume of a trusted %i (explicit target: %s), at the supported target through the CLI too, instead of the no-op", async (source, target) => {
    const paths = installation();
    createFencedDatabase(paths.databasePath, source);
    write(paths, `${SEED} INSERT INTO remote_principals(id,kind,status) VALUES('operator','agent','active');`);
    const witnessFile = join(securityFenceRoot(canonical(paths)), "witness.json");
    const status = maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF, target);
    expect(status).toMatchObject({ trusted: true, schemaVersion: source, operatorCollision: COLLISION("agent", "active") });
    if (target === undefined) expect(await cliInspect(paths)).toMatchObject({ trusted: true, operatorCollision: COLLISION("agent", "active"), nextStep: RESOLVE });
    const unchanged = { database: bytes(paths), witness: readFileSync(witnessFile), principals: principals(paths) };
    const backupDirectory = join(paths.dataDirectory, "..", "fence-backups");
    const results = await trustedAttempts(paths, backupDirectory, target);
    expect(Object.keys(results)).toHaveLength(target === undefined ? 5 : 3);
    for (const [name, outcome] of Object.entries(results)) {
      expect(outcome, name).toMatchObject({ refused: true, error: { name: "SecurityFenceError", code: "security_fence_operator_collision" } });
      expect((outcome as { error: { committed?: boolean } }).error.committed, name).not.toBe(true);
    }
    expect(backupCalls.count).toBe(0);
    expect(existsSync(backupDirectory)).toBe(false);
    expect({ database: bytes(paths), witness: readFileSync(witnessFile), principals: principals(paths) }).toEqual(unchanged);
    expect(existsSync(upgradePlanPath(canonical(paths)))).toBe(false);
    expect(version(paths)).toBe(source);
    // At an explicit target below 56 the reserved ID means nothing: the trusted no-op stands.
    expect(maintainSqliteSecurityFence(paths, { action: "establish", expect: status.preflight }, HANDOFF, 55)).toMatchObject({ trusted: true, changed: false });
    expect(bytes(paths)).toEqual(unchanged.database);
  }, CYCLE);

  it("leaves the trusted no-op of establish and resume as it was without a collision, below 56 and with the reserved author at 56 and above", async () => {
    // The released 49 and the current 64 at the supported target, with the CLI forms; the steps around 56 at an explicit lower target.
    for (const [version, target] of [[49, undefined], [64, undefined], [55, 63], [56, 63], [57, 63]] as const) {
      const paths = installation();
      createFencedDatabase(paths.databasePath, version);
      write(paths, SEED);
      const witnessFile = join(securityFenceRoot(canonical(paths)), "witness.json");
      const status = maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF, target);
      expect(status, `${version}`).toMatchObject({ trusted: true, schemaVersion: version });
      expect(status, `${version}`).not.toHaveProperty("operatorCollision");
      const unchanged = { database: bytes(paths), witness: readFileSync(witnessFile), principals: principals(paths) };
      const backupDirectory = join(paths.dataDirectory, "..", "fence-backups");
      const results = await trustedAttempts(paths, backupDirectory, target);
      expect(Object.keys(results), `${version}`).toHaveLength(target === undefined ? 5 : 3);
      for (const [name, outcome] of Object.entries(results)) expect(outcome, `${version} ${name}`).toMatchObject({ refused: false, result: { trusted: true, changed: false } });
      expect(results.backupEstablish, `${version}`).toMatchObject({ result: { backup: null } });
      if (target === undefined) {
        expect(results.cliEstablish, `${version}`).toMatchObject({ result: { backup: null, nextStep: "upgrade inspect" } });
        expect(results.cliResume, `${version}`).toMatchObject({ result: { nextStep: "upgrade inspect" } });
      }
      expect(backupCalls.count).toBe(0);
      expect(existsSync(backupDirectory)).toBe(false);
      expect({ database: bytes(paths), witness: readFileSync(witnessFile), principals: principals(paths) }, `${version}`).toEqual(unchanged);
    }
  }, CYCLE);

  it("is named by every inspection of a pre-fence installation and refused by its establishment before its backup, witness or migration", async () => {
    const paths = installation();
    mkdirSync(paths.dataDirectory, { recursive: true, mode: 0o700 });
    const database = unmanagedFixtureDatabase(paths.databasePath);
    try {
      database.exec(readFileSync(new URL("./fixtures/schema-v40.sql", import.meta.url), "utf8"));
      database.exec("INSERT INTO remote_principals(id,kind,status) VALUES('operator','owner','active')");
    } finally { database.close(); }
    chmodSync(paths.databasePath, 0o600);
    // `upgrade inspect` on the pre-fence source names the collision instead of the establishment, before any plan.
    const preFence = await failure(() => inspectSqliteUpgrade(paths));
    expect(preFence).toMatchObject({ code: "upgrade_operator_collision", nextStep: RESOLVE, state: "pre_fence", committed: false, details: COLLISION("owner", "active") });
    expect(existsSync(upgradePlanPath(canonical(paths)))).toBe(false);
    const status = maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF);
    expect(status).toMatchObject({ code: "security_fence_establishment_required", trusted: false, establishmentAllowed: true, operatorCollision: COLLISION("owner", "active") });
    const before = bytes(paths);
    expect(await cliInspect(paths)).toMatchObject({ establishmentAllowed: true, operatorCollision: COLLISION("owner", "active"), nextStep: RESOLVE });
    // An explicit target below 56 establishes as before: no reserved ID, the status without the field.
    const lower = maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF, 55);
    expect(lower).toMatchObject({ trusted: false, establishmentAllowed: true });
    expect(lower).not.toHaveProperty("operatorCollision");
    expect(inspectSqliteUpgrade(paths, 55)).toMatchObject({ state: "pre_fence", nextStep: "auth fence establish" });
    let thrown: unknown;
    const current = maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF).preflight;
    try { maintainSqliteSecurityFence(paths, { action: "establish", expect: current }, HANDOFF); } catch (error) { thrown = error; }
    expect(thrown).toMatchObject({ name: "SecurityFenceError", code: "security_fence_operator_collision" });
    expect(bytes(paths)).toEqual(before);
    expect(existsSync(join(securityFenceRoot(canonical(paths)), "witness.json"))).toBe(false);
    expect(raw(paths, current => current.prepare("SELECT max(version) FROM schema_migrations").pluck().get())).toBe(40);
  });
});

describe("a pre-fence installation recorded below step 14, which has no principals table", () => {
  it("has no collision: inspection keeps its status, establishment reaches 64 and the upgrade creates the reserved author", async () => {
    const paths = installation(), calls = { count: 0 };
    mkdirSync(paths.dataDirectory, { recursive: true, mode: 0o700 });
    const database = unmanagedFixtureDatabase(paths.databasePath);
    try { database.exec(readFileSync(new URL("./fixtures/schema-v12.sql", import.meta.url), "utf8")); } finally { database.close(); }
    chmodSync(paths.databasePath, 0o600);
    expect(raw(paths, current => current.prepare("SELECT 1 FROM sqlite_master WHERE name='remote_principals'").get())).toBeUndefined();
    expect(inspectSqliteUpgrade(paths)).toMatchObject({ state: "pre_fence", nextStep: "auth fence establish", schemaVersion: 12 });
    const status = maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF);
    expect(status).toMatchObject({ code: "security_fence_establishment_required", trusted: false, establishmentAllowed: true });
    expect(status).not.toHaveProperty("operatorCollision");
    expect(maintainSqliteSecurityFence(paths, { action: "establish", expect: status.preflight }, HANDOFF)).toMatchObject({ trusted: true, changed: true, schemaVersion: 64 });
    expect(markerState(paths)).toBe("pending");
    // Step 25 wrote the legacy authentication mode, whose conversion the operator confirms.
    const inspection = inspectSqliteUpgrade(paths, undefined, { convertLegacyTo: "token" });
    expect(inspection).toMatchObject({ state: "upgrade_needed", schemaVersion: 64, target: 64, review: { operator: { principal: "create" }, authentication: { policy: "convert" } } });
    expect(await applySqliteUpgrade(paths, { expect: inspection.planHash! }, backups(paths, calls))).toMatchObject({ state: "current", schemaVersion: 64 });
    expect(principals(paths).filter(row => (row as { id: string }).id === "operator")).toEqual([OPERATOR_ROW]);
  }, CYCLE);
});

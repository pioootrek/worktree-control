// test-tier: heavy (file fixtures and offline maintenance)
import * as fs from "node:fs";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { providerAdminErrorBody } from "../../modules/authentication";
import { acknowledgeRecoveredBackupHandoff, preflightSecurityRecoveryHandoff } from "../../modules/backups";
import { resolveAppPaths, type AppPaths } from "../../paths";
import { unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { addRegistration } from "../../../../tests/support/stored-state";
import { createFencedDatabase, openStoreAt, RELEASED_SCHEMA_VERSION } from "./fixtures/released-schema";
import { inspectSqliteProjectIds } from "./index";
import { SUPPORTED_SCHEMA_VERSION } from "./migration-registry";
import { OwnedSqliteDatabase } from "./owned-database";
import { SecurityFenceError, securityFenceRoot, SecurityFenceSpaceError } from "./security-fence";
import { maintainSqliteSecurityFence } from "./security-maintenance";
import { applySqliteUpgrade, inspectSqliteUpgrade } from "./upgrade-maintenance";
import { upgradePlanRoot } from "./upgrade-plan";

// The publication faults fail one rename of the witness.
vi.mock("node:fs", async original => ({ ...await original<typeof import("node:fs")>() }));

/*
 * Knowledge project IDs outside the contract grammar do not stop the fence's
 * establishment or its quarantine: both must still reach a trusted database at
 * the supported schema with the upgrade marker pending, where the IDs can be
 * listed. Only the upgrade refuses them, so no mapping act ever runs on one.
 */
const CYCLE = 30_000;
const AT = "2026-12-01T00:00:00.000Z";
const HANDOFF = { preflight: (database: string) => { preflightSecurityRecoveryHandoff(database); }, acknowledge: acknowledgeRecoveredBackupHandoff };
const INVALID = [{ id: "has space", status: "active" }, { id: "nul\u0000suffix", status: "archived" }] as const;
const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const newPaths = (): AppPaths => { const root = mkdtempSync(join(tmpdir(), "fence-project-ids-")); roots.push(root); return resolveAppPaths(join(root, "data"), join(root, "state")); };
const canonical = (paths: AppPaths) => join(realpathSync(paths.dataDirectory), "state.sqlite3");
const witnessFile = (paths: AppPaths) => join(securityFenceRoot(canonical(paths)), "witness.json");
const read = <T,>(paths: AppPaths, operation: (database: Database.Database) => T): T => {
  const database = unmanagedFixtureDatabase(paths.databasePath, { readonly: true, fileMustExist: true });
  try { return operation(database); } finally { database.close(); }
};
const projects = (paths: AppPaths) => read(paths, database => database.prepare("SELECT * FROM knowledge_projects ORDER BY rowid").all());
const preflight = (paths: AppPaths) => maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF).preflight;

/** A schema-40 database that never had a fence, brought to the supported schema by the establishment. */
function established() {
  const paths = newPaths(); mkdirSync(paths.dataDirectory, { mode: 0o700 });
  const database = unmanagedFixtureDatabase(paths.databasePath);
  try {
    database.exec(readFileSync(new URL("./fixtures/schema-v40.sql", import.meta.url), "utf8"));
    for (const { id, status } of INVALID) database.prepare("INSERT INTO knowledge_projects(id,name,status,revision,created_at,updated_at) VALUES(?,'Fixture',?,1,?,?)").run(id, status, AT, AT);
  } finally { database.close(); }
  chmodSync(paths.databasePath, 0o600);
  const before = projects(paths);
  return { paths, before, result: maintainSqliteSecurityFence(paths, { action: "establish", expect: preflight(paths) }, HANDOFF) };
}
/** A schema-49 installation with a registration, whose witness is lost, so that it needs the quarantine. */
function lostWitness() {
  const paths = newPaths();
  createFencedDatabase(paths.databasePath, RELEASED_SCHEMA_VERSION);
  const store = openStoreAt(paths.databasePath, RELEASED_SCHEMA_VERSION);
  try {
    for (const { id, status } of INVALID) store.saveKnowledgeProject({ id, name: "Fixture", status, revision: 1, createdAt: AT, updatedAt: AT }, "fixture");
    addRegistration(store, { name: "app", repositoryPath: "/code/app", port: 4998, executable: "node", args: [] });
  } finally { store.close(); }
  rmSync(witnessFile(paths));
  return paths;
}
const resume = (paths: AppPaths, handoff = HANDOFF) => maintainSqliteSecurityFence(paths, { action: "resume", expect: preflight(paths), mode: "token" }, handoff);
/** The same, brought to the supported schema by the quarantine. */
function quarantined() {
  const paths = lostWitness(), before = projects(paths);
  return { paths, before, result: resume(paths) };
}

describe("fence maintenance of a database with Knowledge project IDs outside the grammar", () => {
  it.each([["establishment", established, false], ["quarantine", quarantined, true]] as const)("%s reaches a trusted pending target where the IDs are listed and the upgrade refuses them", async (_name, build, isQuarantine) => {
    const { paths, before, result } = build();
    expect(result).toMatchObject({ trusted: true, changed: true, quarantined: isQuarantine, schemaVersion: SUPPORTED_SCHEMA_VERSION });
    expect(projects(paths)).toEqual(before);

    const status = inspectSqliteUpgrade(paths);
    expect(status).toMatchObject({ state: "upgrade_needed", nextStep: "project-ids inspect", schemaVersion: SUPPORTED_SCHEMA_VERSION, marker: "pending", projectIds: { count: 2, projects: INVALID } });
    expect(status).not.toHaveProperty("planHash");
    expect(inspectSqliteProjectIds(paths, {})).toMatchObject({ state: "upgrade_needed", schemaVersion: SUPPORTED_SCHEMA_VERSION, target: SUPPORTED_SCHEMA_VERSION,
      preflight: status.preflight, totalProjects: 2, nextOffset: null, projectIds: { count: 2, truncated: false, projects: INVALID } });

    const witness = readFileSync(witnessFile(paths), "utf8");
    let backups = 0;
    await expect(applySqliteUpgrade(paths, { expect: "a".repeat(64) }, async () => { backups++; throw new Error("no backup is expected"); }))
      .rejects.toMatchObject({ code: "upgrade_project_ids_invalid", nextStep: "project-ids inspect", state: "upgrade_needed", committed: false });
    expect(backups).toBe(0);
    expect(existsSync(upgradePlanRoot(canonical(paths)))).toBe(false);
    expect(readFileSync(witnessFile(paths), "utf8")).toBe(witness);
    expect(projects(paths)).toEqual(before);
    // Structure only: the marker is still pending and the append-only journal holds nothing, not even for the registration.
    read(paths, database => {
      expect(database.prepare("SELECT state,plan_hash FROM upgrade_marker").all()).toEqual([{ state: "pending", plan_hash: null }]);
      expect(database.prepare("SELECT count(*) FROM project_mapping_journal").pluck().get()).toBe(0);
      expect(database.prepare("SELECT parent_project_id FROM projects").pluck().all()).toEqual(isQuarantine ? [null] : []);
    });
  }, CYCLE);
});

/*
 * What an establish or resume reports when it fails after its own pending
 * witness: the stage, the first cause and what it proved about its COMMIT.
 */
describe("a failed resume or establishment", () => {
  type Failure = SecurityFenceError & { cause?: unknown };
  const failed = (operation: () => unknown): Failure => {
    try { operation(); } catch (error) { expect(error).toBeInstanceOf(SecurityFenceError); return error as Failure; }
    throw new Error("expected a refusal");
  };
  /** The body the operator gets, which repeats nothing of the installation or the injected failure. */
  const bodyOf = (paths: AppPaths, error: Failure) => {
    const body = providerAdminErrorBody(error);
    for (const secret of [paths.dataDirectory, "fixture fault"]) expect(`${JSON.stringify(body)}${JSON.stringify(error)}`, secret).not.toContain(secret);
    return body;
  };
  const stateOf = (file: string) => (JSON.parse(readFileSync(file, "utf8")) as { payload: { state: string } }).payload.state;
  /** Fails the witness renames whose number (from 1) `faults` names, with its code, and records the state each would have published. */
  function failPublication(paths: AppPaths, faults: Readonly<Record<number, string>>) {
    const rename = fs.renameSync, file = witnessFile(paths), states: string[] = [];
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(to) !== file) return rename(from, to);
      const code = faults[states.push(stateOf(String(from)))];
      if (code) throw Object.assign(new Error(`fixture fault ${states.length} at ${file}`), { code });
      return rename(from, to);
    });
    return states;
  }
  /** Fails the end of the schema transaction's function after its COMMIT, and from then on every read of the commit evidence. */
  function losePostCommitEvidence() {
    const pragma = Database.prototype.pragma, prepare = Database.prototype.prepare;
    let lost = false, reads = 0;
    vi.spyOn(Database.prototype, "pragma").mockImplementation(function (this: Database.Database, source, options) {
      const result = pragma.call(this, source, options);
      if (source === "foreign_keys = ON" && !this.inTransaction && prepare.call(this, "SELECT max(version) FROM schema_migrations").pluck().get() === SUPPORTED_SCHEMA_VERSION) { lost = true; throw new Error("fixture fault after COMMIT"); }
      return result;
    });
    vi.spyOn(Database.prototype, "prepare").mockImplementation(function (this: Database.Database, source: string) {
      if (lost && /^SELECT (?:max\(version\) AS version FROM schema_migrations|1 FROM controller_audit_events)/.test(source)) { reads++; throw new Error("fixture fault of the evidence"); }
      return prepare.call(this, source);
    } as typeof prepare);
    return () => reads;
  }

  it.each([
    ["its own pending witness", { 1: "EIO" }, ["pending"], "EIO", "publication", "none"],
    ["its own pending witness for lack of space", { 1: "ENOSPC" }, ["pending"], "ENOSPC", "capacity", "none"],
    ["the pending receipt after the COMMIT", { 2: "EIO" }, ["pending", "pending"], "EIO", "publication", "committed"],
    ["the confirmed receipt, whose pending replacement fails too", { 3: "EIO", 4: "ENOSPC" }, ["pending", "pending", "confirmed", "pending"], "EIO", "publication", "committed"],
    ["the confirmed receipt for lack of space", { 3: "ENOSPC" }, ["pending", "pending", "confirmed", "pending"], "ENOSPC", "capacity", "committed"],
  ] as const)("names a failed publication of %s, keeps its first cause and what is known of the commit, and stays recoverable", (_name, faults, published, code, category, commit) => {
    const paths = lostWitness(), committed = commit === "committed", states = failPublication(paths, faults);
    const error = failed(() => resume(paths));
    vi.restoreAllMocks();
    expect(states).toEqual(published);
    expect(error).toMatchObject({ name: "SecurityFenceError", code: "security_fence_pending", committed, maintenanceCategory: category, maintenanceCommit: commit });
    expect(error.cause).toMatchObject({ code, message: expect.stringContaining(`fixture fault ${Object.keys(faults)[0]} `) });
    expect(bodyOf(paths, error)).toEqual({ code: "security_fence_pending", error: expect.any(String), ...(committed ? { committed: true } : {}), maintenanceCategory: category });
    expect(read(paths, database => database.prepare("SELECT max(version) FROM schema_migrations").pluck().get())).toBe(committed ? SUPPORTED_SCHEMA_VERSION : RELEASED_SCHEMA_VERSION);
    expect(resume(paths)).toMatchObject({ trusted: true, quarantined: true });
  }, CYCLE);

  it("reports a COMMIT it can no longer prove as unknown, never as committed or as undone", () => {
    const paths = lostWitness(), reads = losePostCommitEvidence();
    const error = failed(() => resume(paths));
    vi.restoreAllMocks();
    expect(reads()).toBe(2);
    expect(error).toMatchObject({ code: "security_fence_pending", committed: false, maintenanceCategory: "transaction", maintenanceCommit: "unknown", cause: { message: "fixture fault after COMMIT" } });
    expect(bodyOf(paths, error)).toEqual({ code: "security_fence_pending", error: expect.any(String), maintenanceCategory: "transaction" });
    expect(resume(paths)).toMatchObject({ trusted: true, quarantined: true });
  }, CYCLE);

  it("gives a host fault inside the transaction as io, with nothing committed", () => {
    const paths = lostWitness(), prepare = Database.prototype.prepare;
    vi.spyOn(Database.prototype, "prepare").mockImplementation(function (this: Database.Database, source: string) {
      if (source.startsWith("INSERT INTO controller_audit_events") && source.includes("'authentication.security_quarantined'")) throw Object.assign(new Error("fixture fault"), { code: "SQLITE_IOERR_WRITE" });
      return prepare.call(this, source);
    } as typeof prepare);
    const error = failed(() => resume(paths));
    vi.restoreAllMocks();
    expect(error).toMatchObject({ committed: false, maintenanceCategory: "io", maintenanceCommit: "not_committed", cause: { code: "SQLITE_IOERR_WRITE" } });
    expect(bodyOf(paths, error)).toEqual({ code: "security_fence_pending", error: expect.any(String), maintenanceCategory: "io" });
    expect(resume(paths)).toMatchObject({ trusted: true, quarantined: true });
  }, CYCLE);

  it("throws a fence refusal of a later step as the same object, now with the proved commit", () => {
    const paths = lostWitness(), cause = Object.assign(new Error("fixture fault"), { code: "ENOSPC" }), diagnostic = { phase: "confirm", reason: "publication", commit: "unknown" } as const;
    const refusal = new SecurityFenceSpaceError(undefined, diagnostic, cause), { message } = refusal;
    const error = failed(() => resume(paths, { ...HANDOFF, acknowledge: () => { throw refusal; } }));
    expect(error).toBe(refusal);
    expect(error).toMatchObject({ committed: true, waitsForSpace: true, message, diagnostic, maintenanceCategory: "capacity", maintenanceCommit: "committed" });
    expect(error.cause).toBe(cause);
    expect(resume(paths)).toMatchObject({ trusted: true, quarantined: true });
  }, CYCLE);

  it("reports the run's own failure when the database cannot be closed after it, and keeps the controller lock", () => {
    const paths = lostWitness(), expected = preflight(paths);
    const owners: OwnedSqliteDatabase[] = [];
    vi.spyOn(OwnedSqliteDatabase.prototype, "close").mockImplementation(function (this: OwnedSqliteDatabase) { owners.push(this); throw new Error("fixture close fault"); });
    try {
      const error = failed(() => maintainSqliteSecurityFence(paths, { action: "resume", expect: expected, mode: "token" }, { ...HANDOFF, acknowledge: () => { throw new Error("fixture fault"); } }));
      vi.restoreAllMocks();
      expect(error).toMatchObject({ code: "security_fence_pending", committed: true, maintenanceCategory: "handoff", maintenanceCommit: "committed", cause: { message: "fixture fault" } });
      expect(owners.at(-1)?.database.open).toBe(true);
      expect(failed(() => maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF)).code).toBe("security_fence_owner_running");
    } finally {
      vi.restoreAllMocks();
      for (const owner of owners) owner.close();
    }
  }, CYCLE);
});

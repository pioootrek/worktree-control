// test-tier: heavy (durable SQLite files and restore journals)
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { establishSecurityFenceWithBackup, maintainSecurityFence } from "../../bootstrap/security-maintenance";
import { applyProjectIdRepair, applyUpgrade, inspectProjectIdImports, inspectProjectIdRepair, inspectUpgrade, inspectUpgradeProjectIds } from "../../bootstrap/upgrade-maintenance";
import { createControllerBackup, restoreControllerBackup } from "../../controller-backup";
import { resolveAppPaths, type AppPaths } from "../../paths";
import { requestControllerRestore } from "../../restore-requests";
import { unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { hashFile } from "./backup-validation";
import { createFencedDatabase, RELEASED_SCHEMA_VERSION } from "./fixtures/released-schema";
import { SUPPORTED_SCHEMA_VERSION } from "./migration-registry";
import { acquireDatabaseOwnership, OwnedSqliteDatabase, UnfinishedRestoreError } from "./owned-database";
import { projectIdRepairPlanPath, projectIdRepairPlanRoot } from "./project-id-repair-plan";
import { openRemoteRecoveryInspection } from "./remote-connection-inspection";
import { getOwnedRestoreStatus, prepareOwnedRestore, restoreRoot } from "./restore-recovery";
import { SecurityFence, SecurityFenceError, securityFenceRoot } from "./security-fence";
import { SqliteStateStore } from "./sqlite-state-store";
import { UpgradeError } from "./upgrade-contract";
import { upgradeMarkerChecksum } from "./upgrade-marker-migration";
import { upgradePlanPath, upgradePlanRoot } from "./upgrade-plan";
import { verifyBackupSnapshot } from "./verify-backup-snapshot";

// One restore fault fails the rename that installs the staged database.
vi.mock("node:fs", async original => ({ ...await original<typeof import("node:fs")>() }));

/*
 * The upgrade from the released 49 to the supported version is one transition.
 * Two kinds of database are therefore no source of anything, whatever their
 * marker or witness says: one whose step 50 carries the checksum from before
 * the freeze, and one that stopped at 50 to 63. Every way into an installation
 * refuses both by name and leaves every file as it was: the ordinary openings,
 * the upgrade, the project ID commands, the fence, and a backup or an
 * unfinished restore that holds such a database.
 *
 * Each fixture is otherwise sound (a valid schema, a witness that matches), so
 * the refusal can only be the one under test; the controls prove that.
 */
const CYCLE = 60_000;
const AT = "2026-12-31T12:00:00.000Z";
const HASH = "0".repeat(64);
/** The recorded checksum of step 50 before the transition was frozen. Nothing in the product knows it. */
const UNFROZEN_CHECKSUM = "d720c5eef040ff328401426cc18fefb560a6be7460cc355a789f169d5d07315c";
const HISTORY = /Unsupported or unrecognized database schema \(migration checksum or name\)/;
/** A refusal never advises the operator to give the data up. */
const DISCARD = /disposab|delet|remov|discard/i;
const APPLICATION = "0.0.0-fixture";

/** `unfrozen`: recorded with the checksum above. `frozen`: with this release's. */
interface State { version: number; marker: "complete" | "pending"; history: "frozen" | "unfrozen" }
const CURRENT: State = { version: SUPPORTED_SCHEMA_VERSION, marker: "complete", history: "frozen" };
const title = ({ version, marker, history }: State) => `${history} ${version} ${marker}`;
const named = (states: readonly State[]) => states.map(state => [title(state), state] as const);

interface Installation { root: string; paths: AppPaths; backups: string; mapping: string }
const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const witnessFile = (f: Installation) => join(securityFenceRoot(f.paths.databasePath), "witness.json");

/**
 * Changes the database outside its owner and leaves the change in a WAL that no
 * checkpoint reached, as a killed process does: what a refusal must recognise is
 * not in the main file yet, and a checkpoint by a refused opening shows. With
 * `confirm` the witness is confirmed over the result.
 */
function edit(f: Installation, confirm: boolean, change: (database: Database.Database) => void): void {
  const file = f.paths.databasePath, database = unmanagedFixtureDatabase(file);
  let main: Buffer, wal: Buffer;
  try {
    database.pragma("wal_autocheckpoint = 0");
    change(database);
    if (confirm) SecurityFence.attach(file, database, true);
    main = readFileSync(file); wal = readFileSync(`${file}-wal`);
  } finally { database.close(); }
  // In place: the witness names the file's inode.
  writeFileSync(file, main); writeFileSync(`${file}-wal`, wal, { mode: 0o600 });
  expect(wal.length).toBeGreaterThan(0);
}
function setMarker(database: Database.Database, marker: State["marker"], plan: string | null = null): void {
  expect(database.prepare("UPDATE upgrade_marker SET state=?,plan_hash=? WHERE singleton=1").run(marker, plan).changes).toBe(1);
}
function unfreeze(database: Database.Database): void {
  expect(database.prepare("UPDATE schema_migrations SET checksum=? WHERE version=50 AND checksum<>?").run(UNFROZEN_CHECKSUM, UNFROZEN_CHECKSUM).changes, "step 50 has a new checksum").toBe(1);
}
/** A stopped, trusted installation with a project, an attachment object and both plan files of earlier runs. */
function installation({ version, marker, history }: State): Installation {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "schema-freeze-"))); roots.push(root);
  const paths = resolveAppPaths(join(root, "data"), join(root, "state")), f = { root, paths, backups: join(root, "maintenance"), mapping: join(root, "mapping.json") };
  createFencedDatabase(paths.databasePath, version);
  edit(f, true, database => {
    database.prepare("INSERT INTO knowledge_projects(id,name,status,revision,created_at,updated_at) VALUES('kept','Kept','active',1,?,?)").run(AT, AT);
    if (version >= 50) setMarker(database, marker);
    if (history === "unfrozen") unfreeze(database);
  });
  for (const directory of [paths.knowledgeAttachmentDirectory, upgradePlanRoot(paths.databasePath), projectIdRepairPlanRoot(paths.databasePath)]) mkdirSync(directory, { mode: 0o700 });
  writeFileSync(join(paths.knowledgeAttachmentDirectory, "kept"), "attachment", { mode: 0o600 });
  for (const plan of [upgradePlanPath(paths.databasePath), projectIdRepairPlanPath(paths.databasePath)]) writeFileSync(plan, "the plan of an earlier run", { mode: 0o600 });
  writeFileSync(f.mapping, JSON.stringify({ format: 1, projects: [{ from: "has space", to: "has-space" }] }), { mode: 0o600 });
  return f;
}
/**
 * Every file below `root` with its digest: the database, its WAL, witness,
 * plans, attachments, backups and restore journal. Left out is what a read-only
 * opening may create beside a database: its shared memory and an empty WAL.
 */
function files(root: string): Record<string, string> {
  const found: Record<string, string> = {};
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (!path.endsWith("-shm") && !(path.endsWith("-wal") && statSync(path).size === 0)) found[relative(root, path)] = sha(readFileSync(path));
    }
  };
  walk(root);
  return found;
}
/** The preflight `auth fence inspect` would print, for a database no command opens. */
function preflight(f: Installation, version: number): string {
  const database = new Database(f.paths.databasePath, { readonly: true, fileMustExist: true });
  try { return SecurityFence.preflight(f.paths.databasePath, database, version).preflight; } finally { database.close(); }
}

type Opening = readonly [name: string, open: (f: Installation, preflight: string) => unknown];
const options = (f: Installation) => ({ directory: f.backups, applicationVersion: APPLICATION });
const ORDINARY: Opening = ["ordinary start", f => new SqliteStateStore(f.paths.databasePath)];
const BACKUP_SOURCE: Opening = ["source of an offline backup", f => new OwnedSqliteDatabase(f.paths.databasePath)];
const REMOTE_INSPECTION: Opening = ["remote recovery inspection", f => openRemoteRecoveryInspection(f.paths.databasePath)];
const UPGRADE_INSPECT: Opening = ["upgrade inspect", f => inspectUpgrade(f.paths)];
const PROJECT_IDS_INSPECT: Opening = ["project-ids inspect", f => inspectUpgradeProjectIds(f.paths, {})];
const FENCE_INSPECT: Opening = ["auth fence inspect", f => maintainSecurityFence(f.paths, { action: "inspect" })];
const OPENINGS: readonly Opening[] = [
  ORDINARY, BACKUP_SOURCE, REMOTE_INSPECTION, UPGRADE_INSPECT,
  ["upgrade apply", f => applyUpgrade(f.paths, { expect: HASH }, options(f))],
  PROJECT_IDS_INSPECT,
  ["project-ids inspect --mapping", f => inspectProjectIdRepair(f.paths, { mappingFile: f.mapping })],
  ["project-ids apply", f => applyProjectIdRepair(f.paths, { expect: HASH }, options(f))],
  ["project-ids imports", f => inspectProjectIdImports(f.paths, {})],
];
/** Establish and resume get the exact preflight, so nothing but the opening stops them. */
const FENCE: readonly Opening[] = [
  FENCE_INSPECT,
  ["auth fence establish", (f, expect) => maintainSecurityFence(f.paths, { action: "establish", expect })],
  ["auth fence establish --backup-dir", (f, expect) => establishSecurityFenceWithBackup(f.paths, { action: "establish", expect }, options(f))],
  ["auth fence resume", (f, expect) => maintainSecurityFence(f.paths, { action: "resume", expect, mode: "token" })],
];

async function refusal(name: string, operation: () => unknown): Promise<Error> {
  let result: unknown;
  try { result = await operation(); } catch (error) { expect(error, name).toBeInstanceOf(Error); return error as Error; }
  (result as { close?: () => void } | undefined)?.close?.();
  throw new Error(`${name}: expected a refusal`);
}
/** The plain refusal behind the fence's own error, which must come from before its pending witness. */
function behindFence(name: string, error: Error): Error {
  expect(error, name).toBeInstanceOf(SecurityFenceError);
  const { code, committed, maintenanceCommit, maintenanceCategory, cause } = error as SecurityFenceError & { cause?: unknown };
  expect({ code, committed, maintenanceCommit, maintenanceCategory }, name).toEqual({ code: "security_fence_pending", committed: false, maintenanceCommit: undefined, maintenanceCategory: undefined });
  expect(cause, name).toBeInstanceOf(Error);
  return cause as Error;
}
function expectOpeningRefused(name: string, error: Error, { history }: State): void {
  expect(error.message, name).not.toMatch(DISCARD);
  // The fence commands give the same refusals: any code of their own would advise another fence command.
  expect(error, name).toBeInstanceOf(UpgradeError);
  const { code, nextStep, committed, state } = error as UpgradeError;
  // An unrecognised history says nothing about the state of the installation, so none is named.
  expect({ code, nextStep, committed, state }, name).toEqual(history === "frozen"
    ? { code: "upgrade_intermediate_schema", nextStep: "none", committed: false, state: "upgrade_needed" }
    : { code: "upgrade_history_unrecognized", nextStep: "none", committed: false, state: undefined });
  if (history === "unfrozen") expect(error.message, name).toMatch(HISTORY);
}
async function expectAllRefused(f: Installation, state: State, openings: readonly Opening[]): Promise<void> {
  const expected = preflight(f, state.version), before = files(f.root);
  for (const [name, open] of openings) {
    expectOpeningRefused(name, await refusal(name, () => open(f, expected)), state);
    expect(files(f.root), name).toEqual(before);
  }
  expect(existsSync(f.backups)).toBe(false);
}

describe("a trusted database that is no source of the frozen transition", { timeout: CYCLE }, () => {
  it.each(named([
    { version: 64, marker: "complete", history: "unfrozen" },
    { version: 64, marker: "pending", history: "unfrozen" },
    { version: 57, marker: "complete", history: "unfrozen" },
    { version: 50, marker: "pending", history: "frozen" },
    { version: 56, marker: "complete", history: "frozen" },
    { version: 63, marker: "pending", history: "frozen" },
  ]))("%s: every opening refuses it and changes nothing", async (_name, state) => {
    await expectAllRefused(installation(state), state, [...OPENINGS, ...FENCE]);
  });

  it.each(Array.from({ length: SUPPORTED_SCHEMA_VERSION - RELEASED_SCHEMA_VERSION - 1 }, (_, index) => RELEASED_SCHEMA_VERSION + 1 + index))("schema %i is refused with either marker and either checksum", async version => {
    const f = installation({ version, marker: "complete", history: "frozen" }), openings = [ORDINARY, UPGRADE_INSPECT];
    for (const marker of ["complete", "pending"] as const) {
      if (marker === "pending") edit(f, true, database => setMarker(database, marker));
      // At its own explicit target the same file is recognised, valid and trusted.
      expect(maintainSecurityFence(f.paths, { action: "inspect" }, version)).toMatchObject({ trusted: true, schemaVersion: version });
      await expectAllRefused(f, { version, marker, history: "frozen" }, openings);
    }
    edit(f, true, unfreeze);
    await expectAllRefused(f, { version, marker: "pending", history: "unfrozen" }, openings);
  });

  it("the same installations at 64 with the frozen checksum are admitted, and at 49 plan the whole transition", () => {
    const current = installation(CURRENT);
    new SqliteStateStore(current.paths.databasePath).close();

    const pending = installation({ ...CURRENT, marker: "pending" }), before = files(pending.root);
    expect(inspectUpgradeProjectIds(pending.paths, {})).toMatchObject({ state: "upgrade_needed", schemaVersion: SUPPORTED_SCHEMA_VERSION, totalProjects: 1 });
    expect(inspectProjectIdImports(pending.paths, {})).toMatchObject({ state: "upgrade_needed", repair: "none" });
    expect(files(pending.root)).toEqual(before);
    const plan = relative(pending.root, upgradePlanPath(pending.paths.databasePath));
    expect(inspectUpgrade(pending.paths)).toMatchObject({ state: "upgrade_needed", marker: "pending", plan: { source: SUPPORTED_SCHEMA_VERSION, target: SUPPORTED_SCHEMA_VERSION, steps: [] } });
    // The comparison above sees a plan that a command writes.
    const after = files(pending.root);
    expect(after[plan]).not.toBe(before[plan]);
    expect({ ...after, [plan]: before[plan] }).toEqual(before);

    const steps = inspectUpgrade(installation({ version: RELEASED_SCHEMA_VERSION, marker: "pending", history: "frozen" }).paths).plan!.steps;
    expect(steps.map(step => step.version)).toEqual(Array.from({ length: 15 }, (_, index) => 50 + index));
    expect(steps[0]).toMatchObject({ checksum: upgradeMarkerChecksum });
    expect(upgradeMarkerChecksum).not.toBe(UNFROZEN_CHECKSUM);
  });
});

/** What makes a pending, trusted installation untrusted. */
const WITNESSES: ReadonlyArray<readonly [string, (f: Installation) => void]> = [
  ["without a witness", f => { rmSync(witnessFile(f)); }],
  ["with the witness of an earlier epoch", f => { edit(f, false, database => { database.exec("UPDATE upgrade_marker SET changed_at=changed_at"); }); }],
  ["with the pending witness of an upgrade that committed", f => {
    SecurityFence.beginUpgrade(f.paths.databasePath, { receipt: randomUUID(), plan: "a".repeat(64), at: AT });
    edit(f, false, database => { setMarker(database, "complete", "a".repeat(64)); });
  }],
];

describe.each(WITNESSES)("the fence commands on a database %s", (_name, distrust) => {
  it.each(named([
    { version: 64, marker: "pending", history: "unfrozen" },
    { version: 57, marker: "pending", history: "frozen" },
  ]))("%s: refused before a status, a backup or a witness", async (_state, state) => {
    const f = installation(state);
    distrust(f);
    await expectAllRefused(f, state, FENCE);
  }, CYCLE);

  it("frozen 64: the recovery it needs is reported", () => {
    const f = installation({ ...CURRENT, marker: "pending" });
    distrust(f);
    const expected = preflight(f, SUPPORTED_SCHEMA_VERSION), before = files(f.root);
    expect(maintainSecurityFence(f.paths, { action: "inspect" })).toMatchObject({ code: "security_fence_recovery_required", trusted: false, preflight: expected });
    expect(files(f.root)).toEqual(before);
  }, CYCLE);
});

/** A complete backup tree of a database in `state`. Its manifest matches its files, as the build that made it left them. */
async function backupTree(state: State): Promise<string> {
  const f = installation({ ...state, history: "frozen" }), tree = join(f.root, "tree"), file = join(tree, "state.sqlite3");
  const database = new Database(f.paths.databasePath, { readonly: true, fileMustExist: true });
  try {
    await createControllerBackup({ backup: (destination, settings) => database.backup(destination, settings).then(() => undefined) }, tree,
      { applicationVersion: APPLICATION, attachmentDirectory: f.paths.knowledgeAttachmentDirectory, schemaCeiling: state.version });
  } finally { database.close(); }
  if (state.history === "unfrozen") {
    const copy = unmanagedFixtureDatabase(file), manifestFile = join(tree, "manifest.json");
    try { unfreeze(copy); } finally { copy.close(); }
    const manifest = JSON.parse(readFileSync(manifestFile, "utf8")) as { database: object };
    Object.assign(manifest.database, hashFile(file));
    writeFileSync(manifestFile, JSON.stringify(manifest));
  }
  return tree;
}
/** The refusal of a snapshot is a plain error about the copy, not a state of the installation. */
function expectSnapshotRefused(name: string, error: Error, { version, history }: State): void {
  expect(error, name).not.toBeInstanceOf(UpgradeError);
  expect(error.message, name).toMatch(history === "frozen" ? new RegExp(`schema ${version} is an unreleased intermediate schema`) : HISTORY);
  expect(error.message, name).not.toMatch(DISCARD);
}
/** Backup verification on a disposable clone, as the bounded verifier process runs it. */
function verify(tree: string) {
  const scratch = mkdtempSync(join(tree, "..", "scratch-"));
  return verifyBackupSnapshot(tree, scratch, mkdtempSync(join(scratch, "clone-")));
}
const request = (f: Installation, tree: string) => requestControllerRestore(f.paths.databasePath, "operator", { backupId: "copy", idempotencyKey: "request", confirmation: "replace-entire-installation" },
  { authorize() { /* The operator of the fixture. */ }, resolveBackup: () => tree });
const restore = (f: Installation, tree: string) => restoreControllerBackup(tree, f.paths.databasePath, f.paths.knowledgeAttachmentDirectory);

describe("a backup of a database that is no source of the frozen transition", { timeout: CYCLE }, () => {
  it.each(named([
    { version: 64, marker: "complete", history: "unfrozen" },
    { version: 64, marker: "pending", history: "unfrozen" },
    { version: 56, marker: "complete", history: "frozen" },
    { version: 63, marker: "pending", history: "frozen" },
  ]))("%s: neither verified, requested nor restored, and the live installation stays", async (_name, state) => {
    const f = installation(CURRENT), tree = await backupTree(state), live = files(f.root), copy = files(tree);
    expectSnapshotRefused("verification", await refusal("verification", () => verify(tree)), state);
    // The request hides why a copy fails its checks; the verification above and the control below say which check.
    expect(await refusal("request", () => request(f, tree))).toMatchObject({ name: "RestoreRequestError", code: "invalid" });
    expectSnapshotRefused("restore", await refusal("restore", () => restore(f, tree)), state);
    expect(files(f.root)).toEqual(live);
    expect(files(tree)).toEqual(copy);
    expect(existsSync(restoreRoot(f.paths.databasePath))).toBe(false);
    expect(readdirSync(f.paths.dataDirectory).filter(name => name.includes("restore-stage"))).toEqual([]);
    new SqliteStateStore(f.paths.databasePath).close();
  });

  it("the same tree with the frozen checksum passes the same checks", async () => {
    const f = installation(CURRENT), tree = await backupTree(CURRENT);
    expect(verify(tree)).toMatchObject({ database: { schemaVersion: SUPPORTED_SCHEMA_VERSION } });
    expect(await request(f, tree)).toMatchObject({ backupId: "copy", state: "requested" });
  });
});

/** Stops a restore of `tree` before its first move, or before the staged database replaces the secured one. */
function interruptRestore(f: Installation, tree: string, state: "prepared" | "previous_secured"): void {
  const { databasePath, knowledgeAttachmentDirectory } = f.paths;
  if (state === "prepared") {
    const ownership = acquireDatabaseOwnership(databasePath);
    try { prepareOwnedRestore(tree, ownership.path, knowledgeAttachmentDirectory, { actorId: "operator", backupId: "copy", idempotencyKey: "restore" }); } finally { ownership.lock.release(); }
  } else {
    const rename = fs.renameSync;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(from) === join(restoreRoot(databasePath), "new", "state.sqlite3")) throw new Error("fixture fault");
      return rename(from, to);
    });
    expect(() => restore(f, tree)).toThrow("fixture fault");
    vi.restoreAllMocks();
  }
  expect(getOwnedRestoreStatus(databasePath)).toMatchObject({ state });
}
/** Puts the database of `tree` into the unfinished restore, with the journal its own build would have written for it. */
function plant(f: Installation, tree: string, { version }: State): void {
  const root = restoreRoot(f.paths.databasePath), staged = join(root, "new", "state.sqlite3"), journalFile = join(root, "journal.json");
  writeFileSync(staged, readFileSync(join(tree, "state.sqlite3")));
  const journal = (JSON.parse(readFileSync(journalFile, "utf8")) as { payload: { staged: object[]; manifest: { database: object } } }).payload;
  Object.assign(journal.staged[0]!, hashFile(staged));
  Object.assign(journal.manifest.database, hashFile(staged), { schemaVersion: version });
  writeFileSync(join(root, "new", "manifest.json"), JSON.stringify(journal.manifest));
  writeFileSync(journalFile, JSON.stringify({ payload: journal, sha256: sha(JSON.stringify(journal)) }));
}

describe.each(["prepared", "previous_secured"] as const)("an unfinished restore (%s) of a database that is no source of the frozen transition", phase => {
  it.each(named([
    { version: 64, marker: "complete", history: "unfrozen" },
    { version: 56, marker: "complete", history: "frozen" },
  ]))("%s: stops before its next move and keeps both generations", async (_name, state) => {
    const f = installation(CURRENT), { databasePath } = f.paths, sound = await backupTree(CURRENT), tree = await backupTree(state);
    const previous = [databasePath, `${databasePath}-wal`].map(file => sha(readFileSync(file)));
    interruptRestore(f, sound, phase);
    plant(f, tree, state);
    const before = files(f.root), kept = phase === "prepared" ? [databasePath, `${databasePath}-wal`] : ["0", "1"].map(name => join(restoreRoot(databasePath), "previous", name));
    expect(kept.map(file => sha(readFileSync(file)))).toEqual(previous);

    // These recover a restore before they open the database.
    const recovering: readonly Opening[] = [ORDINARY, BACKUP_SOURCE, FENCE_INSPECT, ["another restore", () => restore(f, sound)]];
    for (const [name, open] of recovering) {
      const error = await refusal(name, () => open(f, HASH));
      expectSnapshotRefused(name, name === FENCE_INSPECT[0] ? behindFence(name, error) : error, state);
      expect(files(f.root), name).toEqual(before);
    }
    // These never do, and say so before they look at any schema.
    for (const [name, open] of [UPGRADE_INSPECT, PROJECT_IDS_INSPECT]) {
      expect(await refusal(name, () => open(f, HASH)), name).toMatchObject({ code: "upgrade_restore_unfinished", nextStep: "auth fence inspect", committed: false, state: "fenced" });
    }
    expect(await refusal(REMOTE_INSPECTION[0], () => REMOTE_INSPECTION[1](f, HASH))).toBeInstanceOf(UnfinishedRestoreError);
    expect(files(f.root)).toEqual(before);
    expect(getOwnedRestoreStatus(databasePath)).toMatchObject({ state: phase });
  }, CYCLE);

  it("the same journal with the database it was made for completes", async () => {
    const f = installation(CURRENT), sound = await backupTree(CURRENT);
    interruptRestore(f, sound, phase);
    plant(f, sound, CURRENT);
    expect(maintainSecurityFence(f.paths, { action: "inspect" })).toMatchObject({ code: "security_fence_recovery_required", schemaVersion: SUPPORTED_SCHEMA_VERSION });
    expect(getOwnedRestoreStatus(f.paths.databasePath)).toMatchObject({ state: "verified" });
  }, CYCLE);
});

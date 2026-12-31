// test-tier: heavy (durable SQLite upgrades and restores)
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { addRegistration } from "../../../../tests/support/stored-state";
import { maintainSecurityFence } from "../../bootstrap/security-maintenance";
import { applyUpgrade, inspectUpgrade } from "../../bootstrap/upgrade-maintenance";
import { restoreControllerBackup } from "../../controller-backup";
import { AuthenticationService } from "../../modules/authentication";
import { resolveAppPaths, type AppPaths } from "../../paths";
import { unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { exact } from "./fixtures/exact-rows";
import { resumeFixtureSecurity, upgradeFixture } from "./fixtures/protected-security";
import { openStoreAt49 } from "./fixtures/released-schema";
import { SecurityFence, securityFenceRoot } from "./security-fence";
import { SqliteStateStore } from "./sqlite-state-store";
import { upgradeMarkerChecksum } from "./upgrade-marker-migration";
import { readUpgradePlan, structuralSteps, upgradePlanPath, writeUpgradePlan } from "./upgrade-plan";

/**
 * The way back to the frozen transition from what an unreleased build of it
 * may have left beside a released schema-49 installation: an upgraded
 * database, a plan, or a pending witness. The provisional builds ran the same
 * text of step 50 and recorded this checksum for it, before the transition's
 * identity was folded in. The plan and the witness here are written by the
 * current writers and carry that checksum; only a packaged provisional build
 * could show its own bytes.
 */
const PROVISIONAL_STEP_50 = "d720c5eef040ff328401426cc18fefb560a6be7460cc355a789f169d5d07315c";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function installation(): AppPaths {
  const root = mkdtempSync(join(tmpdir(), "freeze-recovery-")); roots.push(root);
  return resolveAppPaths(join(root, "data"));
}
/** A released schema-49 installation with a registration and an installation token. */
function released(): AppPaths {
  const paths = installation(), store = openStoreAt49(paths.databasePath);
  try {
    addRegistration(store, { name: "Kept", repositoryPath: "/fixture/kept", port: 4310, executable: "pnpm", args: ["dev"] });
    new AuthenticationService(store).generateToken("local-cli");
  } finally { store.close(); }
  return paths;
}
/** The canonical database path the owner, the fence and the plan use. */
const canonical = (paths: AppPaths) => join(realpathSync(paths.dataDirectory), basename(paths.databasePath));
const read = <T,>(paths: AppPaths, operation: (database: Database.Database) => T): T => {
  const database = unmanagedFixtureDatabase(paths.databasePath, { readonly: true });
  try { return operation(database); } finally { database.close(); }
};
const version = (database: Database.Database) => database.prepare("SELECT max(version) FROM schema_migrations").pluck().get();
const step50 = (database: Database.Database) => database.prepare("SELECT checksum FROM schema_migrations WHERE version=50").pluck().get();
const marker = (database: Database.Database) => database.prepare("SELECT state,plan_hash FROM upgrade_marker").all();
const witness = (paths: AppPaths) => (JSON.parse(readFileSync(join(securityFenceRoot(canonical(paths)), "witness.json"), "utf8")) as { payload: Record<string, unknown> }).payload;
/** The digests of every file an upgrade may change. A read-only opening may create an empty WAL, which is the same state as none. */
function files(paths: AppPaths) {
  const path = canonical(paths);
  const digest = (file: string) => createHash("sha256").update(existsSync(file) ? readFileSync(file) : "").digest("hex");
  return { database: digest(path), wal: digest(`${path}-wal`), witness: digest(join(securityFenceRoot(path), "witness.json")), plan: digest(upgradePlanPath(path)) };
}
/** Inspects a trusted schema-49 installation and replaces its plan with the same one naming the provisional step 50. */
function provisionalPlan(paths: AppPaths): string {
  const { plan, planHash } = inspectUpgrade(paths);
  const [first, ...rest] = plan!.steps;
  expect(first).toEqual({ version: 50, name: "explicit-upgrade-marker", checksum: upgradeMarkerChecksum });
  const hash = writeUpgradePlan(canonical(paths), { ...plan!, steps: [{ ...first, checksum: PROVISIONAL_STEP_50 }, ...rest] });
  expect(hash).not.toBe(planHash);
  return hash;
}
const backups = (paths: AppPaths) => ({ directory: `${paths.databasePath}.upgrade-backups`, applicationVersion: "fixture" });
/** The current installation at the supported schema, opened as the controller opens it. */
function assertUpgraded(paths: AppPaths, planHash: string): void {
  expect(read(paths, database => ({ version: version(database), step50: step50(database), marker: marker(database) })))
    .toEqual({ version: 64, step50: upgradeMarkerChecksum, marker: [{ state: "complete", plan_hash: planHash }] });
  expect(witness(paths)).toMatchObject({ format: 2, state: "confirmed", upgrade: { plan: planHash } });
  const store = new SqliteStateStore(paths.databasePath);
  try { expect(store.listProjects().map(project => project.name)).toEqual(["Kept"]); } finally { store.close(); }
}

describe("recovery to the frozen transition", () => {
  it.each([["over a provisionally upgraded installation", true], ["into an empty installation", false]] as const)("restores the schema-49 backup taken before the upgrade %s, which then upgrades", async (_name, inPlace) => {
    const source = released(), original = read(source, exact);
    const { backup } = await applyUpgrade(source, { expect: inspectUpgrade(source).planHash! }, backups(source));
    expect(basename(backup!)).toMatch(/^pre-upgrade-v49-/);
    // What a provisional build leaves: the same rows, with its own checksum of step 50.
    const provisional = unmanagedFixtureDatabase(source.databasePath);
    try { provisional.prepare("UPDATE schema_migrations SET checksum=? WHERE version=50").run(PROVISIONAL_STEP_50); } finally { provisional.close(); }
    expect(() => new SqliteStateStore(source.databasePath)).toThrow(/migration checksum or name/);
    expect(() => inspectUpgrade(source)).toThrow(/migration checksum or name/);

    const target = inPlace ? source : installation();
    restoreControllerBackup(backup!, target.databasePath);
    expect(read(target, version)).toBe(49);
    expect(read(target, exact)).toEqual(original);
    // A restored copy is never adopted: it needs the resume before any upgrade.
    expect(inspectUpgrade(target)).toMatchObject({ state: "fenced", nextStep: "auth fence resume", schemaVersion: 49 });
    await resumeFixtureSecurity(target.databasePath, "token", { upgrade: false });
    expect(read(target, database => ({ version: version(database), step50: step50(database), marker: marker(database) })))
      .toEqual({ version: 64, step50: upgradeMarkerChecksum, marker: [{ state: "pending", plan_hash: null }] });
    assertUpgraded(target, (await upgradeFixture(target.databasePath))!);
  }, 30_000);

  it("refuses a plan of the provisional step 50 before any backup or write, and a new inspection replaces it", async () => {
    const paths = released(), stale = provisionalPlan(paths), before = files(paths);
    await expect(applyUpgrade(paths, { expect: stale }, backups(paths))).rejects
      .toMatchObject({ name: "UpgradeError", code: "upgrade_step_mismatch", nextStep: "upgrade inspect", committed: false });
    expect(files(paths)).toEqual(before);
    expect(existsSync(backups(paths).directory)).toBe(false);

    const { planHash } = inspectUpgrade(paths);
    expect(planHash).not.toBe(stale);
    const stored = readUpgradePlan(canonical(paths));
    expect(stored.hash).toBe(planHash);
    expect(stored.plan.steps).toEqual(structuralSteps(49, 64));
    // The operator's old approval names no plan any more.
    await expect(applyUpgrade(paths, { expect: stale }, backups(paths))).rejects.toMatchObject({ code: "upgrade_plan_mismatch" });
    expect(await applyUpgrade(paths, { expect: planHash! }, backups(paths))).toMatchObject({ state: "current", alreadyApplied: false, schemaVersion: 64, planRemoved: true });
    assertUpgraded(paths, planHash!);
  }, 30_000);

  it("resumes an unchanged schema 49 behind the pending witness of a provisional upgrade that never committed", async () => {
    const paths = released(), stale = provisionalPlan(paths), original = read(paths, exact);
    // A provisional apply that stopped after this publication and before its transaction committed.
    SecurityFence.beginUpgrade(canonical(paths), { receipt: randomUUID(), plan: stale, at: new Date().toISOString() });
    expect(witness(paths)).toMatchObject({ format: 2, state: "pending", upgrade: { plan: stale } });
    expect(() => new SqliteStateStore(paths.databasePath)).toThrow(expect.objectContaining({ code: "security_fence_recovery_required" }));
    await expect(applyUpgrade(paths, { expect: stale }, backups(paths))).rejects
      .toMatchObject({ code: "upgrade_wrong_state", nextStep: "auth fence resume", state: "fenced", committed: false });
    expect(read(paths, exact)).toEqual(original);

    const { preflight } = maintainSecurityFence(paths, { action: "inspect" });
    expect(maintainSecurityFence(paths, { action: "resume", expect: preflight, mode: "token" })).toMatchObject({ trusted: true, quarantined: true, schemaVersion: 64 });
    expect(read(paths, database => ({ version: version(database), step50: step50(database), marker: marker(database) })))
      .toEqual({ version: 64, step50: upgradeMarkerChecksum, marker: [{ state: "pending", plan_hash: null }] });
    // The provisional plan is still on disk, but describes another base.
    await expect(applyUpgrade(paths, { expect: stale }, backups(paths))).rejects.toMatchObject({ code: "upgrade_base_changed", nextStep: "upgrade inspect" });
    expect(existsSync(backups(paths).directory)).toBe(false);

    const inspection = inspectUpgrade(paths);
    expect(inspection).toMatchObject({ state: "upgrade_needed", schemaVersion: 64, plan: { source: 64, target: 64, steps: [] } });
    await applyUpgrade(paths, { expect: inspection.planHash! }, backups(paths));
    assertUpgraded(paths, inspection.planHash!);
  }, 30_000);
});

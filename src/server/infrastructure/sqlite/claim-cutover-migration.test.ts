// test-tier: heavy (file fixtures and full upgrade cycles)
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createControllerBackup } from "../../controller-backup";
import { resolveAppPaths, type AppPaths } from "../../paths";
import { addLegacyReservation, addRegistration, releaseLegacyReservation } from "../../../../tests/support/stored-state";
import type { AuthorityReview } from "./authority-upgrade-acts";
import { CLAIM_CUTOVER_VERSION } from "./claim-cutover-migration";
import { openStoreAt49, RELEASED_SCHEMA_VERSION } from "./fixtures/released-schema";
import { SUPPORTED_SCHEMA_VERSION } from "./migration-registry";
import { SecurityFence } from "./security-fence";
import { applySqliteUpgrade, inspectSqliteUpgrade, type UpgradeBackup } from "./upgrade-maintenance";

/**
 * Step 61 (the claim cutover) through the explicit upgrade, which runs its
 * transaction twice: on a private copy of the backup, then on the
 * installation. Each run releases what was active at its own time, and time
 * passes between them, so a claim's deadline may too. Active means not
 * released: a claim past its deadline still holds its registration and is
 * released and counted like any other. Synthetic fixtures only.
 */
const CUTOVER = "system:claim-cutover";
const MINUTE = 60_000;
const roots: string[] = [];
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const reading = <T,>(file: string, read: (database: Database.Database) => T): T => {
  const database = new Database(file, { readonly: true, fileMustExist: true });
  try { return read(database); } finally { database.close(); }
};
/** Every reservation by its registration's name, oldest first. */
const reservations = (file: string) => reading(file, database => database.prepare(`SELECT p.name,r.id,r.owner,r.created_at,r.expires_at,r.released_at,r.released_by
  FROM reservations r JOIN projects p ON p.id=r.project_id ORDER BY p.name,r.created_at`).all() as Array<{ name: string; id: string; owner: string; created_at: string; expires_at: string | null; released_at: string | null; released_by: string | null }>);
const history = (file: string) => reading(file, database => database.prepare("SELECT id,project_id,event_type,actor,details_json,created_at FROM audit_events WHERE event_type GLOB 'reservation.*' ORDER BY id").all());
const applied = (file: string) => reading(file, database => database.prepare("SELECT details_json FROM controller_audit_events WHERE event_type='authentication.upgrade_applied'").pluck().all() as string[]).map(details => JSON.parse(details) as unknown);
const backups = (paths: AppPaths): UpgradeBackup => async source => {
  const root = join(paths.dataDirectory, "..", `backup-${randomUUID()}`);
  return { root, manifest: await createControllerBackup(source, root, { applicationVersion: "test", attachmentDirectory: paths.knowledgeAttachmentDirectory }) };
};

describe("the claim cutover between the rehearsal and the installation's transaction", () => {
  it("releases a claim whose deadline passes between them once, with an elapsed one, and keeps earlier releases, one under the step's own name included", async () => {
    const root = mkdtempSync(join(tmpdir(), "claim-cutover-"));
    roots.push(root);
    const paths = resolveAppPaths(join(root, "data"));
    const planned = Date.now(), earlier = planned - 60 * MINUTE, live = planned + 11 * MINUTE;
    const instant = (time: number) => new Date(time).toISOString();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(earlier);
    const store = openStoreAt49(paths.databasePath);
    const ids: Record<string, string> = {};
    try {
      for (const [index, name] of ["expiring", "elapsed", "unlimited", "released"].entries()) {
        ids[name] = addRegistration(store, { name, repositoryPath: `/code/${name}`, port: 4801 + index, executable: "node", args: [] }).id;
      }
      const lease = (name: string) => addLegacyReservation(store, { projectId: ids[name], worktreePath: `/code/${name}`, kind: "agent", owner: `agent:mcp:${name}`,
        ttlSeconds: 600, maximumLifetimeSeconds: 3600, leaseTokenHash: "b".repeat(64), idempotencyKey: `key-${name}` });
      const manual = (name: string, owner: string) => addLegacyReservation(store, { projectId: ids[name], worktreePath: `/code/${name}`, kind: "human", owner });
      // Released an hour ago: by an owner who happens to bear the step's name, on a registration claimed again since, and by an ordinary one.
      manual("expiring", CUTOVER); releaseLegacyReservation(store, ids.expiring, CUTOVER);
      manual("released", "fixture"); releaseLegacyReservation(store, ids.released, "fixture");
      // Its deadline passed 50 minutes ago and nobody released it.
      lease("elapsed");
      vi.setSystemTime(planned);
      lease("expiring"); manual("unlimited", "fixture");
    } finally { store.close(); }

    const before = reservations(paths.databasePath), audited = history(paths.databasePath);
    expect(before.map(row => [row.name, row.expires_at, row.released_at, row.released_by])).toEqual([
      ["elapsed", instant(earlier + 10 * MINUTE), null, null], ["expiring", null, instant(earlier), CUTOVER], ["expiring", instant(planned + 10 * MINUTE), null, null],
      ["released", null, instant(earlier), "fixture"], ["unlimited", null, null, null]]);
    const inspection = inspectSqliteUpgrade(paths, SUPPORTED_SCHEMA_VERSION);
    expect((inspection.review!.authority as AuthorityReview).reservations).toEqual({ active: 3, released: 2, releases: 3 });
    const { registrations } = inspection.review!.mapping as { registrations: Array<{ id: string; inventory: { reservations: number; activeReservations: number } }> };
    const inventory = (name: string) => registrations.find(entry => entry.id === ids[name])!.inventory;
    expect(inventory("expiring")).toMatchObject({ reservations: 2, activeReservations: 1 });
    expect(inventory("elapsed")).toMatchObject({ reservations: 1, activeReservations: 1 });
    expect(inventory("released")).toMatchObject({ reservations: 1, activeReservations: 0 });

    // The deadline passes when the pending witness is published: after the rehearsal, before the installation's transaction.
    const begin = SecurityFence.beginUpgrade;
    vi.spyOn(SecurityFence, "beginUpgrade").mockImplementation((...args) => { vi.setSystemTime(live); begin.apply(SecurityFence, args); });
    const releases: Array<{ installation: boolean; at: string }> = [];
    const source = statSync(paths.databasePath), prepare = Database.prototype.prepare;
    vi.spyOn(Database.prototype, "prepare").mockImplementation(function (this: Database.Database, sql: string) {
      if (sql.startsWith("UPDATE reservations SET released_at=?") && sql.includes(CUTOVER)) {
        const opened = statSync(this.name);
        releases.push({ installation: opened.dev === source.dev && opened.ino === source.ino, at: new Date().toISOString() });
      }
      return prepare.call(this, sql);
    } as typeof prepare);
    const result = await applySqliteUpgrade(paths, { expect: inspection.planHash! }, backups(paths), SUPPORTED_SCHEMA_VERSION);
    expect(result).toMatchObject({ state: "current", alreadyApplied: false, planHash: inspection.planHash, schemaVersion: SUPPORTED_SCHEMA_VERSION });
    // One release on the copy while the claim was live, one on the installation after its deadline.
    expect(releases).toEqual([{ installation: false, at: instant(planned) }, { installation: true, at: instant(live) }]);

    // Exactly the three unreleased rows changed, by the installation's own run: nothing carries the rehearsal's time.
    const released = before.map(row => row.released_at === null ? { ...row, released_at: instant(live), released_by: CUTOVER } : row);
    expect(reservations(paths.databasePath)).toEqual(released);
    expect(reading(paths.databasePath, database => database.prepare("SELECT applied_at FROM schema_migrations WHERE version=?").pluck().all(CLAIM_CUTOVER_VERSION))).toEqual([instant(live)]);
    expect(reading(paths.databasePath, database => database.prepare("SELECT count(*) FROM registration_claim_slots WHERE claim_id IS NOT NULL").pluck().get())).toBe(0);
    expect(history(paths.databasePath)).toEqual(audited);
    // One upgrade recorded, this run's; the rehearsal left no trace in the installation or the backup.
    const evidence = [{ receipt: result.receipt, plan: inspection.planHash, source: RELEASED_SCHEMA_VERSION, target: SUPPORTED_SCHEMA_VERSION }];
    expect(applied(paths.databasePath)).toEqual(evidence);
    const backup = join(result.backup!, "state.sqlite3");
    expect(reservations(backup)).toEqual(before);
    expect(applied(backup)).toEqual([]);

    // Reported again as applied, without another run anywhere.
    await expect(applySqliteUpgrade(paths, { expect: inspection.planHash! }, backups(paths), SUPPORTED_SCHEMA_VERSION)).resolves.toMatchObject({ state: "current", alreadyApplied: true, receipt: null });
    expect(releases).toHaveLength(2);
    expect(reservations(paths.databasePath)).toEqual(released);
    expect(applied(paths.databasePath)).toEqual(evidence);
  }, 60_000);
});

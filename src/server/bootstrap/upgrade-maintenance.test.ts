import { createHash } from "node:crypto";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveAppPaths, type AppPaths } from "../paths";
import { acknowledgeRecoveredBackupHandoff, preflightSecurityRecoveryHandoff } from "../modules/backups";
import { createFencedAt49 } from "../infrastructure/sqlite/fixtures/released-schema";
import { maintainSqliteSecurityFence } from "../infrastructure/sqlite/security-maintenance";
import { securityFenceRoot } from "../infrastructure/sqlite/security-fence";
import { inspectSchema } from "../infrastructure/sqlite/schema-inspection";
import { parseManifest, readBoundedJson, validateBackup, BACKUP_LIMITS } from "../infrastructure/sqlite/backup-validation";
import { upgradePlanPath } from "../infrastructure/sqlite/upgrade-plan";
import { UpgradeError } from "../infrastructure/sqlite/upgrade-contract";
import { rehearsalRoot } from "../infrastructure/sqlite/maintenance-scratch";
import { applyUpgrade, inspectUpgrade } from "./upgrade-maintenance";

// The collision case fixes the backup's UUID; every other test uses the real one.
vi.mock("node:crypto", async original => ({ ...await original<typeof import("node:crypto")>() }));
// The host fault cases fail one call on the backup's own path.
vi.mock("node:fs", async original => ({ ...await original<typeof import("node:fs")>() }));

/*
 * The upgrade through its bootstrap composition: the real createControllerBackup
 * writes the pre-upgrade backup into the operator's directory, at the
 * supported target 63 (named explicitly, as the composition's tests do). A full
 * upgrade cycle flushes files several times: each such test has an explicit
 * 30 s timeout, since the hosted runner is about twice as slow as a workstation.
 */
const TARGET = 63;
const CYCLE = 30_000;
const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const temporary = () => { const root = mkdtempSync(join(tmpdir(), "bootstrap-upgrade-")); roots.push(root); return root; };

const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const canonical = (paths: AppPaths) => join(realpathSync(paths.dataDirectory), "state.sqlite3");
const witnessFile = (paths: AppPaths) => join(securityFenceRoot(canonical(paths)), "witness.json");
/** What a refused apply must leave as it was: database and WAL bytes, the witness and the plan file. A missing and an empty WAL are the same state. */
const files = (paths: AppPaths) => {
  const wal = `${paths.databasePath}-wal`;
  return { database: sha(readFileSync(paths.databasePath)), wal: !existsSync(wal) || lstatSync(wal).size === 0 ? "empty" : sha(readFileSync(wal)),
    witness: existsSync(witnessFile(paths)) ? readFileSync(witnessFile(paths), "utf8") : "missing",
    plan: existsSync(upgradePlanPath(canonical(paths))) ? readFileSync(upgradePlanPath(canonical(paths)), "utf8") : "missing" };
};
const HANDOFF = { preflight: (database: string) => { preflightSecurityRecoveryHandoff(database); }, acknowledge: acknowledgeRecoveredBackupHandoff };
const OPTIONS = (directory: string) => ({ directory, applicationVersion: "0.0.0-fixture" });
async function failure(operation: () => Promise<unknown>) {
  try { await operation(); } catch (error) {
    const { name, code, nextStep, committed, state, message, backupCategory } = error as UpgradeError;
    // The first failure stays internal: not enumerable, so in no serialised form.
    expect(Object.keys(error as object)).not.toContain("cause");
    return { name, code, nextStep, committed, state, message, backupCategory };
  }
  throw new Error("expected a refusal");
}

/** A fenced schema-49 installation (trusted witness): upgrade needed. */
function installation() {
  const paths = resolveAppPaths(join(temporary(), "data"));
  createFencedAt49(paths.databasePath);
  return paths;
}
/** Schema 63 with the marker pending, as an operator reaches it: `auth fence resume` at target 63. */
function pendingAtTarget() {
  const paths = installation();
  rmSync(witnessFile(paths));
  const preflight = maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF, TARGET).preflight;
  expect(maintainSqliteSecurityFence(paths, { action: "resume", expect: preflight, mode: "token" }, HANDOFF, TARGET)).toMatchObject({ trusted: true, quarantined: true, schemaVersion: 63 });
  return paths;
}
/** The tree is a valid private backup at the target ceiling holding `schemaVersion`; returns its manifest. */
function validTree(root: string, schemaVersion: number) {
  const manifest = parseManifest(readBoundedJson(join(root, "manifest.json"), BACKUP_LIMITS.manifestBytes, true), TARGET);
  validateBackup(root, manifest, true, TARGET);
  expect(manifest).toMatchObject({ applicationVersion: "0.0.0-fixture", database: { schemaVersion } });
  const copy = new Database(join(root, "state.sqlite3"), { readonly: true, fileMustExist: true });
  try { expect(inspectSchema(copy, TARGET).version).toBe(schemaVersion); } finally { copy.close(); }
  return manifest;
}

describe("upgrade bootstrap composition", () => {
  it("upgrades a fenced schema-49 database with a validated pre-upgrade-v49 backup in the given directory, and answers already applied without a second one", async () => {
    const paths = installation(), directory = join(temporary(), "operator", "backups");
    const inspection = inspectUpgrade(paths, undefined, TARGET);
    expect(inspection).toMatchObject({ state: "upgrade_needed", nextStep: "upgrade apply", schemaVersion: 49, target: TARGET, marker: "absent", planHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const result = await applyUpgrade(paths, { expect: inspection.planHash! }, OPTIONS(directory), TARGET);
    expect(result).toMatchObject({ state: "current", alreadyApplied: false, planHash: inspection.planHash, receipt: expect.any(String), planRemoved: true, schemaVersion: TARGET });
    // The directory did not exist: the backup created it privately, and the tree is the result's.
    expect(lstatSync(directory).mode & 0o777).toBe(0o700);
    const entries = readdirSync(directory);
    expect(entries).toEqual([expect.stringMatching(/^pre-upgrade-v49-[0-9a-f-]{36}$/)]);
    expect(result.backup).toBe(join(directory, entries[0]!));
    validTree(result.backup!, 49);
    expect(inspectUpgrade(paths, undefined, TARGET)).toMatchObject({ state: "current", schemaVersion: TARGET, marker: "complete", appliedPlan: inspection.planHash });
    // Applying the same plan again changes nothing and writes no backup.
    const before = files(paths);
    expect(await applyUpgrade(paths, { expect: inspection.planHash! }, OPTIONS(directory), TARGET))
      .toEqual({ state: "current", alreadyApplied: true, planHash: inspection.planHash, receipt: null, backup: null, planRemoved: true, schemaVersion: TARGET });
    expect(readdirSync(directory)).toEqual(entries);
    expect(files(paths)).toEqual(before);
  }, CYCLE);

  it("backs up a schema-63 source whose marker a resume set to pending, at the target ceiling", async () => {
    const paths = pendingAtTarget(), directory = join(temporary(), "backups");
    const inspection = inspectUpgrade(paths, undefined, TARGET);
    expect(inspection).toMatchObject({ state: "upgrade_needed", schemaVersion: 63, marker: "pending", planHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const result = await applyUpgrade(paths, { expect: inspection.planHash! }, OPTIONS(directory), TARGET);
    expect(result).toMatchObject({ state: "current", alreadyApplied: false, schemaVersion: 63 });
    expect(readdirSync(directory)).toEqual([expect.stringMatching(/^pre-upgrade-v63-[0-9a-f-]{36}$/)]);
    validTree(result.backup!, 63);
  }, CYCLE);

  describe("a failed pre-upgrade backup", () => {
    const refused = { name: "UpgradeError", code: "upgrade_backup_failed", nextStep: "upgrade apply", committed: false, state: undefined };
    /** Inspect, a refused apply with `directory`, then the checks every case shares; returns the plan hash. */
    async function refusedApply(paths: AppPaths, directory: string, backupCategory: string) {
      const { planHash } = inspectUpgrade(paths, undefined, TARGET);
      const before = files(paths);
      const error = await failure(() => applyUpgrade(paths, { expect: planHash! }, OPTIONS(directory), TARGET));
      vi.restoreAllMocks();
      expect(error).toMatchObject({ ...refused, backupCategory });
      // The message is the code's fixed text: no path.
      expect(error.message).not.toContain(directory);
      expect(error.message).not.toContain(paths.dataDirectory);
      // Database, WAL, witness and plan are as they were; the fence is still trusted.
      expect(files(paths)).toEqual(before);
      expect(inspectUpgrade(paths, undefined, TARGET)).toMatchObject({ state: "upgrade_needed", planHash });
      return planHash!;
    }

    it("is refused when the directory cannot be created, leaving nothing behind, and apply succeeds again with a usable one", async () => {
      const paths = installation(), root = temporary(), file = join(root, "not-a-directory");
      writeFileSync(file, "operator file", { mode: 0o600 });
      const planHash = await refusedApply(paths, join(file, "backups"), "destination");
      expect(readdirSync(root)).toEqual(["not-a-directory"]);
      expect(readFileSync(file, "utf8")).toBe("operator file");
      // Nothing is pending: the same plan applies with a usable directory.
      expect(await applyUpgrade(paths, { expect: planHash }, OPTIONS(join(root, "backups")), TARGET)).toMatchObject({ state: "current", alreadyApplied: false });
    }, CYCLE);

    it("is refused when the backup directory is a file, leaving the file as it was", async () => {
      const paths = installation(), root = temporary(), file = join(root, "backups");
      writeFileSync(file, "operator file", { mode: 0o600 });
      await refusedApply(paths, file, "destination");
      expect(readdirSync(root)).toEqual(["backups"]);
      expect(readFileSync(file, "utf8")).toBe("operator file");
    }, CYCLE);

    it("is refused when the destination already exists, leaving the existing entry and no partial tree", async () => {
      const paths = installation(), directory = join(temporary(), "backups"), uuid = "00000000-0000-4000-8000-00000000c011";
      const existing = join(directory, `pre-upgrade-v49-${uuid}`);
      mkdirSync(existing, { recursive: true, mode: 0o700 });
      writeFileSync(join(existing, "operator.txt"), "kept");
      // The refusal comes before the run's receipt, so the fixed UUID names only the destination.
      vi.spyOn(crypto, "randomUUID").mockReturnValue(uuid);
      await refusedApply(paths, directory, "destination");
      expect(readdirSync(directory)).toEqual([`pre-upgrade-v49-${uuid}`]);
      expect(readdirSync(existing)).toEqual(["operator.txt"]);
    }, CYCLE);

    it("is refused when the existing directory is open to others, names the mode it needs, and neither repairs nor uses it", async () => {
      const paths = installation(), directory = join(temporary(), "backups");
      mkdirSync(directory, { mode: 0o700 }); chmodSync(directory, 0o755);
      const planHash = await refusedApply(paths, directory, "destination");
      const error = await failure(() => applyUpgrade(paths, { expect: planHash }, OPTIONS(directory), TARGET));
      expect(error).toMatchObject({ code: "upgrade_backup_failed", backupCategory: "destination", message: expect.stringContaining("0700") });
      expect(lstatSync(directory).mode & 0o777).toBe(0o755);
      expect(readdirSync(directory)).toEqual([]);
      // What the message asks for is enough.
      chmodSync(directory, 0o700);
      expect(await applyUpgrade(paths, { expect: planHash }, OPTIONS(directory), TARGET)).toMatchObject({ state: "current", alreadyApplied: false });
    }, 2 * CYCLE);

    it.each([
      { category: "capacity", call: "mkdtempSync", code: "ENOSPC", reason: "the staging directory cannot be created for lack of space" },
      { category: "io", call: "renameSync", code: "EIO", reason: "the finished tree cannot be published" },
      { category: "destination", call: "mkdtempSync", code: "EACCES", reason: "the staging directory may not be created" },
    ] as const)("reports $category when $call fails with $code ($reason), leaves no partial tree, and the same plan applies afterwards", async ({ category, call, code }) => {
      const paths = installation(), directory = join(temporary(), "backups"), hits: string[] = [];
      const spied = fs as unknown as Record<string, (...args: unknown[]) => unknown>, original = spied[call]!;
      vi.spyOn(spied, call).mockImplementation((...args: unknown[]) => {
        // The staging prefix, or the destination of the rename: only the backup's own path.
        const target = basename(String(args.at(call === "renameSync" ? 1 : 0)));
        if (!/^\.?pre-upgrade-v49-/.test(target)) return original(...args);
        hits.push(target); throw Object.assign(new Error(`${code}: ${directory}`), { code });
      });
      const planHash = await refusedApply(paths, directory, category);
      expect(hits).toHaveLength(1);
      expect(readdirSync(directory)).toEqual([]);
      expect(await applyUpgrade(paths, { expect: planHash }, OPTIONS(directory), TARGET)).toMatchObject({ state: "current", alreadyApplied: false, planHash });
      expect(readdirSync(directory)).toEqual([expect.stringMatching(/^pre-upgrade-v49-[0-9a-f-]{36}$/)]);
    }, 2 * CYCLE);
  });

  it.each([["the released schema 49", installation, 49], ["schema 63 with a pending marker", pendingAtTarget, 63]] as const)
  ("a transaction refused for %s stops at its rehearsal: the refusal names the kept backup, everything is as it was, and the same plan applies", async (_name, build, source) => {
    const paths = build(), directory = join(temporary(), "backups"), scratch = rehearsalRoot(canonical(paths));
    const planHash = inspectUpgrade(paths, undefined, TARGET).planHash!, before = files(paths), prepare = Database.prototype.prepare, refusedOn: string[] = [];
    // The last act of the schema transaction, refused on every connection: without a rehearsal it would fail after the pending witness.
    vi.spyOn(Database.prototype, "prepare").mockImplementation(function (this: Database.Database, statement: string) {
      if (statement.startsWith("INSERT INTO controller_audit_events") && statement.includes("'authentication.upgrade_applied'")) {
        refusedOn.push(this.name); throw new UpgradeError("upgrade_plan_unproposed", "upgrade inspect");
      }
      return prepare.call(this, statement);
    } as typeof prepare);
    const error = await applyUpgrade(paths, { expect: planHash }, OPTIONS(directory), TARGET).then(() => undefined, (thrown: unknown) => thrown);
    vi.restoreAllMocks();
    expect(refusedOn).toEqual([join(scratch, "state.sqlite3")]);
    const kept = readdirSync(directory);
    expect(kept).toEqual([expect.stringMatching(new RegExp(`^pre-upgrade-v${source}-[0-9a-f-]{36}$`))]);
    expect(error).toBeInstanceOf(UpgradeError);
    const { code, nextStep, committed, state, details, message } = error as UpgradeError;
    expect({ code, nextStep, committed, state }).toEqual({ code: "upgrade_rehearsal_failed", nextStep: "upgrade inspect", committed: false, state: "upgrade_needed" });
    expect(details).toMatchObject({ count: 3, truncated: false });
    expect(details!.findings.map(finding => [finding.table, finding.id])).toEqual([["rehearsal", "transaction"], ["backup", kept[0]], ["upgrade", "upgrade_plan_unproposed"]]);
    // The backup's generated name, and no path to it or to the installation.
    for (const path of [directory, paths.dataDirectory]) expect(`${message} ${JSON.stringify(details)}`).not.toContain(path);
    // Database, WAL, witness and plan are as they were, the copy is gone, and the backup is valid at the source's schema.
    expect(files(paths)).toEqual(before);
    expect(existsSync(scratch)).toBe(false);
    const manifest = validTree(join(directory, kept[0]!), source);
    expect(inspectUpgrade(paths, undefined, TARGET)).toMatchObject({ state: "upgrade_needed", schemaVersion: source, planHash });
    const result = await applyUpgrade(paths, { expect: planHash }, OPTIONS(directory), TARGET);
    expect(result).toMatchObject({ state: "current", alreadyApplied: false, planHash, schemaVersion: TARGET });
    // The retry wrote its own backup beside the first, which stays as it was.
    expect(readdirSync(directory).map(name => join(directory, name)).sort()).toEqual([join(directory, kept[0]!), result.backup!].sort());
    expect(validTree(join(directory, kept[0]!), source)).toEqual(manifest);
  }, 2 * CYCLE);
});

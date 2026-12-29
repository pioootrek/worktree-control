import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { resolveAppPaths } from "../../paths";
import { schemaTarget, SECURITY_FENCE_SCHEMA_VERSION, SUPPORTED_SCHEMA_VERSION } from "./migration-registry";
import { initializeSchema } from "./migrations";
import { inspectSchema } from "./schema-inspection";
import { ProjectDirectoryQueries } from "./project-directory-queries";
import { normaliseMappingDecisions } from "./mapping-upgrade-acts";
import { normaliseAuthorityDecisions } from "./authority-upgrade-acts";
import { normaliseOperatorDecisions } from "./operator-upgrade-acts";
import { normaliseAccountDecisions } from "./account-upgrade-acts";
import { structuralSteps, upgradeTarget } from "./upgrade-plan";
import { OwnedSqliteDatabase } from "./owned-database";
import { SecurityFence } from "./security-fence";
import { inspectSqliteUpgrade } from "./upgrade-maintenance";
import { createFencedAt49, schemaAt49 } from "./fixtures/released-schema";

/**
 * The fence base (49, a released fact) and the supported version (64, what this
 * release creates and runs) are separate constants. These tests run against the
 * real ones: every use that means "the fence's base" accepts 49 to 64, and every
 * default is the supported version.
 */
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const UNSUPPORTED = "Unsupported schema target.";
const installationPaths = () => { const root = mkdtempSync(join(tmpdir(), "schema-separation-")); roots.push(root); return resolveAppPaths(join(root, "data")); };
const message = (operation: () => unknown) => { try { operation(); } catch (error) { return (error as Error).message; } return "accepted"; };
const at = (target: number) => (database: Database.Database) => { inspectSchema(database, target); };
const freshAt = (target?: number) => {
  const database = new Database(":memory:");
  initializeSchema(database, true, target === undefined ? inspectSchema : at(target), { target });
  return database;
};

describe("the schema target with the supported version at 64", () => {
  it("keeps the fence base at 49, accepts the explicit targets 49 to 64, defaults to 64 and refuses outside them", () => {
    expect(SECURITY_FENCE_SCHEMA_VERSION).toBe(49);
    expect(SUPPORTED_SCHEMA_VERSION).toBe(64);
    expect(schemaTarget()).toBe(64);
    for (const target of [49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64]) expect(schemaTarget(target)).toBe(target);
    for (const invalid of [47, 48, 65, 49.5, Number.NaN, Number.POSITIVE_INFINITY, null as unknown as number]) expect(message(() => schemaTarget(invalid)), String(invalid)).toBe(UNSUPPORTED);
  });

  it("plans the structural steps from the fence base 49 and from 50 to 64, not only from the supported version", () => {
    expect(structuralSteps(49, 64).map(step => step.version)).toEqual([50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64]);
    expect(structuralSteps(63, 64).map(step => step.version)).toEqual([64]);
    expect(structuralSteps(64, 64)).toEqual([]);
    expect(structuralSteps(49, 63).map(step => step.version)).toEqual([50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63]);
    expect(structuralSteps(62, 63).map(step => step.version)).toEqual([63]);
    expect(structuralSteps(49, 61).map(step => step.version)).toEqual([50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61]);
    expect(structuralSteps(60, 61).map(step => step.version)).toEqual([61]);
    expect(structuralSteps(61, 61)).toEqual([]);
    expect(structuralSteps(63, 63)).toEqual([]);
    expect(structuralSteps(49, 60).map(step => step.version)).toEqual([50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60]);
    expect(structuralSteps(59, 60).map(step => step.version)).toEqual([60]);
    expect(structuralSteps(60, 60)).toEqual([]);
    expect(structuralSteps(49, 59).map(step => step.version)).toEqual([50, 51, 52, 53, 54, 55, 56, 57, 58, 59]);
    expect(structuralSteps(58, 59).map(step => step.version)).toEqual([59]);
    expect(structuralSteps(59, 59)).toEqual([]);
    expect(structuralSteps(49, 58).map(step => step.version)).toEqual([50, 51, 52, 53, 54, 55, 56, 57, 58]);
    expect(structuralSteps(57, 58).map(step => step.version)).toEqual([58]);
    expect(structuralSteps(58, 58)).toEqual([]);
    expect(structuralSteps(49, 57).map(step => step.version)).toEqual([50, 51, 52, 53, 54, 55, 56, 57]);
    expect(structuralSteps(56, 57).map(step => step.version)).toEqual([57]);
    expect(structuralSteps(57, 57)).toEqual([]);
    expect(structuralSteps(49, 56).map(step => step.version)).toEqual([50, 51, 52, 53, 54, 55, 56]);
    expect(structuralSteps(55, 56).map(step => step.version)).toEqual([56]);
    expect(structuralSteps(56, 56)).toEqual([]);
    expect(structuralSteps(49, 55).map(step => step.version)).toEqual([50, 51, 52, 53, 54, 55]);
    expect(structuralSteps(50, 55).map(step => step.version)).toEqual([51, 52, 53, 54, 55]);
    expect(structuralSteps(51, 55).map(step => step.version)).toEqual([52, 53, 54, 55]);
    expect(structuralSteps(52, 55).map(step => step.version)).toEqual([53, 54, 55]);
    expect(structuralSteps(53, 55).map(step => step.version)).toEqual([54, 55]);
    expect(structuralSteps(54, 55).map(step => step.version)).toEqual([55]);
    expect(structuralSteps(55, 55)).toEqual([]);
    expect(structuralSteps(49, 54).map(step => step.version)).toEqual([50, 51, 52, 53, 54]);
    expect(structuralSteps(49, 53).map(step => step.version)).toEqual([50, 51, 52, 53]);
    expect(structuralSteps(49, 50).map(step => step.version)).toEqual([50]);
    expect(() => structuralSteps(48, 55)).toThrowError(expect.objectContaining({ code: "upgrade_step_mismatch" }));
  });

  it("defaults the upgrade to 64, accepts the explicit targets 50 to 64, refuses 49 and 65, and keeps the step domains available", () => {
    expect(upgradeTarget()).toBe(64);
    for (const target of [50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64]) expect(upgradeTarget(target)).toBe(target);
    // Below the marker step the upgrade has nothing to do; above the supported version nothing is known.
    for (const target of [49, 65]) expect(() => upgradeTarget(target)).toThrowError(expect.objectContaining({ code: "upgrade_unsupported" }));
    // Each step's availability check passes the step's own version through schemaTarget.
    expect(normaliseMappingDecisions({})).toEqual(expect.any(Object));
    expect(normaliseAuthorityDecisions({})).toEqual(expect.any(Object));
    expect(normaliseOperatorDecisions({})).toEqual({});
    expect(normaliseAccountDecisions({})).toEqual({});
    const database = freshAt(51);
    try { expect(() => new ProjectDirectoryQueries(database)).not.toThrow(); } finally { database.close(); }
  });

  it("creates and recognises a database at each explicit target 49 to 63, and at 64 by default", () => {
    for (const target of [49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, undefined]) {
      const database = freshAt(target);
      try {
        expect(inspectSchema(database, target ?? 64), String(target)).toEqual({ version: target ?? 64, fresh: false });
        // Every lower database is recognised at the default ceiling.
        expect(inspectSchema(database)).toEqual({ version: target ?? 64, fresh: false });
        if (target !== undefined && target < 64) expect(message(() => inspectSchema(database, target + 1))).toBe("accepted");
      } finally { database.close(); }
    }
  });
});

describe("the released schema-49 fixtures", () => {
  it("build schema 49 on a raw connection and as a fenced database the fence trusts", () => {
    const database = schemaAt49(new Database(":memory:"));
    try { expect(inspectSchema(database)).toEqual({ version: 49, fresh: false }); } finally { database.close(); }
    const paths = installationPaths();
    createFencedAt49(paths.databasePath);
    const owner = new OwnedSqliteDatabase(paths.databasePath, false, undefined, { inspectOnly: true });
    try {
      expect(owner.inspection).toEqual({ version: 49, fresh: false });
      expect(() => SecurityFence.inspect(owner.canonicalPath, owner.database, false)).not.toThrow();
    } finally { owner.close(); }
  });

  it("upgrades a fenced schema-49 fixture at the default target 64 through every step from the fence base", () => {
    const paths = installationPaths();
    createFencedAt49(paths.databasePath);
    const status = inspectSqliteUpgrade(paths);
    expect(status).toMatchObject({ state: "upgrade_needed", schemaVersion: 49, target: 64, marker: "absent" });
    expect(status.plan!.steps.map(step => step.version)).toEqual([50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64]);
  }, 30_000);
});

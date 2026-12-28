// test-tier: heavy (durable SQLite migrations)
import { ownedFixtureDatabase, unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { LEGACY_INSTALLATION_ACTOR, seedLegacyAgent, seedLegacyOwner } from "./fixtures/legacy-identity";
import { resumeFixtureSecurity } from "./fixtures/protected-security";
import { rewindHumanRuntime } from "./fixtures/schema-rewind";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { createControllerBackup, restoreControllerBackup } from "@/server/controller-backup";
import { syntheticRuntimeAuthority } from "@/server/scoped-runtime-authority-fixture";
import { legacySourceEvidence } from "@/server/test-source-attribution";
import type { TestRun } from "@/shared/contracts";
import { RuntimeAccessQueries } from "./fixtures/runtime-access-queries";
import { SqliteStateStore } from "./sqlite-state-store";
import { initializeSchema } from "./migrations";
import { inspectSchema } from "./schema-inspection";
import { testRunRequesterChecksum, testRunRequesterMigration } from "./test-run-requester-migration";
import { addRegistration } from "../../../../tests/support/stored-state";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
/** A store at the current schema with an agent (seeded as the retired writer left it), a registration and an unsaved run. */
function base() {
  const root = mkdtempSync(join(tmpdir(), "test-requester-migration-")); roots.push(root);
  const path = join(root, "state.sqlite3");
  const store = new SqliteStateStore(path);
  const agent = { id: seedLegacyAgent(ownedFixtureDatabase(store), LEGACY_INSTALLATION_ACTOR.principalId) };
  const project = addRegistration(store, { name: "Kept", repositoryPath: "/code/kept", port: 3700, executable: "pnpm", args: [] });
  const run: TestRun = { id: "run", projectId: project.id, worktreePath: "/code/kept", worktreeHead: "a", worktreeBranch: "main", worktreeDirty: false,
    presetId: "node:test", presetName: "test", adapter: "node", actor: "agent:mcp:original", phase: "passed", queuePosition: null,
    executable: "pnpm", args: ["test"], cwd: "/code/kept", queuedAt: new Date().toISOString(), startedAt: null, finishedAt: null,
    exitCode: 0, signal: null, error: null, logs: [], environmentMode: "clean", environmentProfile: "unit", inheritedServerProfile: null,
    environmentVariableNames: [], source: legacySourceEvidence() };
  return { root, path, store, agent, project, run };
}

/**
 * At the current schema, the agent's delegation and scoped credential, and the
 * test requester bound to that credential. No product path issues them since
 * D3-1a (the runtime administration refuses every caller, the installation
 * included) and no owner can exist from step 57, so they are synthetic rows
 * written through the store's compare-and-swap and scoped issuance writers,
 * sponsored by an active human account.
 */
function fixture() {
  const f = base(), authority = syntheticRuntimeAuthority(f.store);
  authority.delegate({ principalId: f.agent.id, projectId: f.project.id, actions: ["projects:read"], expectedRevision: 0 });
  const issued = authority.issue({ principalId: f.agent.id, label: "old", projects: [{ projectId: f.project.id, actions: ["projects:read"] }] });
  const requester = { principalId: f.agent.id, credentialId: issued.credential.id, projectId: f.project.id, sessionOwner: f.run.actor, reservationId: null, leaseTokenHash: null };
  return { ...f, issued, requester };
}

/**
 * On an image rewound below step 57: the owner and its session (the test-only
 * legacy seed), then the delegation the owner sponsored and the scoped
 * credential it issued, through the store's own runtime writers on the
 * fixture's connection, with the owner as sponsor and author, as the builds
 * before step 44 wrote them.
 */
function ownerSponsoredRuntime(database: ReturnType<typeof unmanagedFixtureDatabase>, agentId: string, projectId: string): void {
  const owner = seedLegacyOwner(database), runtime = new RuntimeAccessQueries(database), at = new Date().toISOString();
  expect(runtime.saveRuntimeDelegation({ principalId: agentId, projectId, sponsorId: owner.principalId, actions: ["projects:read"], revision: 1, expiresAt: null, updatedAt: at, revokedAt: null },
    0, owner.principalId)).toBe(true);
  const credentialId = randomUUID(), token = `wts_${credentialId}_${randomBytes(32).toString("hex")}`;
  runtime.issueScopedCredential({ id: credentialId, principalId: agentId, kind: "agent_token", label: "old", tokenPrefix: `wts_${credentialId}`,
    verifierHash: createHash("sha256").update(token, "utf8").digest("hex"), status: "active", expiresAt: null, createdAt: at, revokedAt: null, lastUsedAt: null },
    [{ credentialId, projectId, actions: ["projects:read"], createdAt: at }], owner.principalId);
}

describe("test requester migration 44", () => {
  it("adds only an empty table after schema 43, rolls back together, and never backfills old jobs or ceilings", () => {
    const f = base(); f.store.saveTestRun(f.run, "kept"); f.store.close();
    const db = unmanagedFixtureDatabase(f.path);
    try {
      rewindHumanRuntime(db);
      db.exec("DROP TABLE runtime_human_memberships; DELETE FROM schema_migrations WHERE version=45; DROP TABLE test_run_requesters; DELETE FROM schema_migrations WHERE version=44");
      expect(inspectSchema(db).version).toBe(43);
      ownerSponsoredRuntime(db, f.agent.id, f.project.id);
      const run = db.prepare("SELECT * FROM test_runs").all();
      const scopes = db.prepare("SELECT * FROM runtime_credential_scopes").all();
      expect(scopes).toHaveLength(1);
      const registry = db.prepare("SELECT * FROM schema_migrations").all();
      expect(() => initializeSchema(db, false, () => { throw new Error("rollback"); })).toThrow("rollback");
      expect(inspectSchema(db).version).toBe(43);
      initializeSchema(db, false, inspectSchema, { target: 49 });
      expect(inspectSchema(db).version).toBe(49);
      expect(db.prepare("SELECT * FROM test_runs").all()).toEqual(run.map(row => ({ ...(row as object), provider_bound: 0 })));
      expect(db.prepare("SELECT * FROM runtime_credential_scopes").all()).toEqual(scopes);
      expect(db.prepare("SELECT * FROM schema_migrations WHERE version<=43").all()).toEqual(registry);
      expect(db.prepare("SELECT * FROM test_run_requesters").all()).toEqual([]);
      expect(db.prepare("SELECT name,checksum FROM schema_migrations WHERE version=44").get()).toEqual({ name: testRunRequesterMigration.name, checksum: testRunRequesterChecksum });
    } finally { db.close(); }
  });

  it("atomically persists immutable bindings, preserves them across updates, backup, restore and retention cascade", async () => {
    const f = fixture();
    expect(() => f.store.saveTestRun(f.run, "key", { ...f.requester, projectId: "missing" })).toThrow();
    expect(f.store.getTestRun(f.run.id)).toBeNull();
    f.store.saveTestRun(f.run, "key", f.requester);
    expect(() => f.store.saveTestRun(f.run, "key", f.requester)).toThrow(/immutable/);
    f.store.saveTestRun({ ...f.run, exitCode: 42 });
    expect(f.store.getTestRunRequester("run")).toEqual(f.requester);
    const backup = join(f.root, "backup");
    await createControllerBackup(f.store, backup, { applicationVersion: "test", attachmentDirectory: join(f.root, "attachments") }); f.store.close();
    const path = join(f.root, "restored.sqlite3"); restoreControllerBackup(backup, path);
    await resumeFixtureSecurity(path);
    const restored = new SqliteStateStore(path);
    try { expect(restored.getTestRunRequester("run")).toEqual(f.requester); expect(restored.getTestRun("run")?.exitCode).toBe(42); }
    finally { restored.close(); }
    const db = unmanagedFixtureDatabase(path);
    try {
      db.pragma("foreign_keys=ON"); db.prepare("DELETE FROM test_runs WHERE id='run'").run();
      expect(db.prepare("SELECT * FROM test_run_requesters").all()).toEqual([]);
    } finally { db.close(); }
  });

  it.each(["checksum", "binding", "premature-table"])("strictly refuses malformed %s without migration writes", mode => {
    const f = fixture(); f.store.saveTestRun(f.run, "key", f.requester); f.store.close();
    const db = unmanagedFixtureDatabase(f.path);
    if (mode === "checksum") db.exec("UPDATE schema_migrations SET checksum='wrong' WHERE version=44");
    if (mode === "binding") db.exec("UPDATE test_run_requesters SET session_owner='agent:mcp:forged'");
    if (mode === "premature-table") db.exec("DELETE FROM schema_migrations WHERE version=44");
    db.close();
    const before = readFileSync(f.path);
    expect(() => new SqliteStateStore(f.path)).toThrow(/schema|test requester binding/);
    expect(readFileSync(f.path)).toEqual(before);
  });
});

// test-tier: heavy (durable SQLite migrations)
import { resumeFixtureSecurity } from "./fixtures/protected-security";
import { ownedFixtureDatabase, unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";

import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { createControllerBackup, restoreControllerBackup } from "@/server/controller-backup";
import { applyHumanPrincipalMigration } from "./human-principal-migration";
import { applyGodotWebMigration } from "./godot-web-migration";
import { applyTestRunRequesterMigration } from "./test-run-requester-migration";
import { applyRuntimeMembershipMigration } from "./runtime-membership-migration";
import { applyHumanRuntimeMigration } from "./human-runtime-migration";
import { applyHumanTestRunMigration } from "./human-test-run-migration";
import { humanConfigurationChecksum, humanConfigurationMigration } from "./human-configuration-migration";
import { initializeSchema } from "./migrations";
import { inspectSchema } from "./schema-inspection";
import { SqliteStateStore } from "./sqlite-state-store";
import { addRegistration, humanAccounts, runtimeMemberships } from "../../../../tests/support/stored-state";

function genuine47(db: Database.Database) {
  db.exec(readFileSync(new URL("./fixtures/schema-v41.sql", import.meta.url), "utf8"));
  db.pragma("foreign_keys=OFF");
  db.transaction(() => {
    applyHumanPrincipalMigration(db); applyGodotWebMigration(db); applyTestRunRequesterMigration(db);
    applyRuntimeMembershipMigration(db); applyHumanRuntimeMigration(db); applyHumanTestRunMigration(db);
  }).immediate();
  db.exec(`INSERT INTO remote_principals VALUES('human','human','active');
    INSERT INTO projects(id,name,repository_path,port,executable,args_json,healthcheck_path,startup_timeout_ms,created_at,updated_at)
    VALUES('p','Runtime','/code/runtime',3601,'node','[]','/',45000,'now','now');
    INSERT INTO runtime_human_memberships VALUES('human','p','runtime-project','operator','["claims:manage"]',1,'now',NULL);`);
}
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "human-configuration-")), path = join(root, "state.sqlite3");
  const store = new SqliteStateStore(path);
  humanAccounts(store).createHumanPrincipal({ id: "human", kind: "human", status: "active" }, "local-cli");
  const project = addRegistration(store, { name: "P", repositoryPath: root, port: 3700, executable: "node", args: [] });
  runtimeMemberships(store).saveRuntimeMembership({ principalId: "human", scope: { kind: "runtime-project", id: project.id }, role: "operator", permissions: ["config:write"], expectedRevision: 0 }, "local-cli", new Date().toISOString());
  const authority = { principalId: "human", sessionKey: "a".repeat(64), evidenceKey: "b".repeat(64), generation: 1,
    deadline: new Date(Date.now() + 3600000).toISOString(), membershipRevision: 1, permissions: ["config:write" as const] };
  const request = { projectId: project.id, worktreePath: root, presetId: "node:test", timeoutMs: 1234, expectedRevision: 0,
    idempotencyKey: "timeout", operation: "set_test_preset_timeout" as const };
  // The retired provider writer used this exact field order when fingerprinting requests.
  const fingerprint = createHash("sha256").update(JSON.stringify(["human-configuration", request, null, root])).digest("hex");
  const intent = { authority, request, projectId: project.id, key: request.idempotencyKey,
    fingerprint, reservationId: null, worktreePath: root };
  const receipt = { schemaVersion: 1, operationId: randomUUID(), projectId: project.id, configurationRevision: 1,
    outcome: "completed", replayed: false, observedAt: new Date().toISOString(), operation: request.operation,
    presetId: request.presetId, timeoutMs: request.timeoutMs };
  const db = ownedFixtureDatabase(store);
  db.prepare(`INSERT INTO human_runtime_intents(session_key,idempotency_key,principal_id,project_id,membership_revision,
    fingerprint,state,result_json,retain_until,configuration_bound,configuration_context_json)
    VALUES(?,?,?,?,1,?,'complete',?,?,1,?)`).run(authority.sessionKey, intent.key, authority.principalId, project.id,
      fingerprint, JSON.stringify(receipt), authority.deadline, JSON.stringify(intent));
  return { root, path, store, receipt, remove: () => rmSync(root, { recursive: true, force: true }) };
}
describe("human configuration schema48 and atomic ledger", () => {
  it("upgrades genuine47 without changing history, identities, grants or memberships and rolls back a failed upgrade", () => {
    const db = unmanagedFixtureDatabase(":memory:");
    try {
      genuine47(db); expect(inspectSchema(db).version).toBe(47);
      const tables = ["schema_migrations", "remote_principals", "principal_credentials", "runtime_human_memberships", "reservations", "knowledge_history", "runtime_credential_scopes", "test_runs"];
      const before = tables.map(t => db.prepare(`SELECT * FROM ${t}`).all());
      expect(() => initializeSchema(db, false, () => { throw new Error("rollback48"); })).toThrow("rollback48");
      expect(inspectSchema(db).version).toBe(47); expect(tables.map(t => db.prepare(`SELECT * FROM ${t}`).all())).toEqual(before);
      initializeSchema(db, false, inspectSchema, { target: 49 }); expect(inspectSchema(db).version).toBe(49);
      expect(db.prepare("SELECT * FROM schema_migrations WHERE version<=47").all()).toEqual(before[0]);
      expect(tables.slice(1).map(t => db.prepare(`SELECT * FROM ${t}`).all())).toEqual(before.slice(1));
      expect(db.prepare("SELECT name,checksum FROM schema_migrations WHERE version=48").get()).toEqual({ name: humanConfigurationMigration.name, checksum: humanConfigurationChecksum });
      db.prepare("UPDATE runtime_human_memberships SET permissions_json=?").run('["projects:read","claims:manage","runtime:control","tests:run","profiles:select","config:write"]');
    } finally { db.close(); }
  });
  it.each(["profiles:select", "config:write"])("refuses a premature %s grant in a genuine47 file before any upgrade writes", permission => {
    const root = mkdtempSync(join(tmpdir(), "premature-configuration-")), path = join(root, "state.sqlite3");
    try {
      const db = unmanagedFixtureDatabase(path); genuine47(db);
      db.prepare("UPDATE runtime_human_memberships SET permissions_json=?").run(JSON.stringify([permission])); db.close();
      const before = readFileSync(path);
      expect(() => new SqliteStateStore(path)).toThrow(/runtime membership permissions/);
      expect(readFileSync(path)).toEqual(before);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("preserves historical provider evidence through reopen and backup without enabling replay", async () => {
    const f = fixture();
    let reopened: SqliteStateStore | undefined;
    try {
      const backup = join(f.root, "backup");
      await createControllerBackup(f.store, backup, { applicationVersion: "test", attachmentDirectory: join(f.root, "attachments") });
      f.store.close();
      reopened = new SqliteStateStore(f.path);
      expect(reopened).not.toHaveProperty("beginHumanConfiguration");
      reopened.close();
      const restored = join(f.root, "restored.sqlite3");
      restoreControllerBackup(backup, restored);
      await resumeFixtureSecurity(restored);
      reopened = new SqliteStateStore(restored);
      const db = ownedFixtureDatabase(reopened);
      const evidence = db.prepare("SELECT result_json FROM human_runtime_intents WHERE configuration_bound=1").pluck().get();
      expect(JSON.parse(String(evidence))).toEqual(f.receipt);
    } finally { reopened?.close(); f.store.close(); f.remove(); }
  });
  it.each(["context", "marker", "checksum", "premature"])("refuses corrupted %s on reopen without repairing the database", mode => {
    const f = fixture();
    try {
      f.store.close();
      const db = unmanagedFixtureDatabase(f.path);
      if (mode === "context") db.exec("UPDATE human_runtime_intents SET configuration_context_json=NULL");
      if (mode === "marker") db.exec("UPDATE human_runtime_intents SET configuration_bound=0");
      if (mode === "checksum") db.exec("UPDATE schema_migrations SET checksum='wrong' WHERE version=48");
      if (mode === "premature") db.exec("DELETE FROM schema_migrations WHERE version=48");
      db.close(); const before = readFileSync(f.path);
      expect(() => new SqliteStateStore(f.path)).toThrow(/schema|human configuration/); expect(readFileSync(f.path)).toEqual(before);
    } finally { f.store.close(); f.remove(); }
  });
});

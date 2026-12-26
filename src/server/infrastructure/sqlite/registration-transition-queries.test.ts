import { ClaimSlotQueries } from "./claim-slot-queries";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { KnowledgeProject } from "@/shared/contracts/knowledge";
import { KNOWLEDGE_PROJECT_ID_GRAMMAR } from "@/server/modules/identity";
import { resolveAppPaths } from "@/server/paths";
import { ownedFixtureDatabase, unmanagedFixtureDatabase } from "@/server/unmanaged-sqlite-fixture";
import { ExclusiveConnectionError } from "./exclusive-connection";
import { MAPPING_CLOCK_MAX, PROJECT_MAPPING_VERSION } from "./mapping-structure-migration";
import { SUPPORTED_SCHEMA_VERSION } from "./migration-registry";
import { initializeSchema } from "./migrations";
import { PROJECT_DIRECTORY_LIMIT, ProjectCatalogQueries, ProjectDirectoryQueries, type ProjectId, type RegistrationId } from "./project-directory-queries";
import { PROJECT_CREATION_PARENT_REGISTRATION_LIMIT, ProjectCreationQueries, type NewRegistration } from "./project-creation-queries";
import {
  REGISTRATION_TRANSITION_CLOCK_MAX, REGISTRATION_TRANSITION_MAPPING_VERSION, REGISTRATION_TRANSITION_PARENT_REGISTRATION_LIMIT,
  RegistrationTransitionQueries, type RegistrationRemoval, type RegistrationTransitionRefusal,
} from "./registration-transition-queries";
import { inspectSchema } from "./schema-inspection";
import { SqliteStateStore } from "./sqlite-state-store";

/**
 * D3-3a storage: moving a registration to another project and detaching it,
 * over fresh databases at the supported schema with the no-op fence observer
 * (covered writes pass every trigger, and each covered row still moves the
 * checkpoint), with the store's own `removeProject` run on the fixture
 * connection, and one real store under strict admission for the port and the
 * epoch fence. Synthetic IDs and paths only.
 */
const AT = "2026-12-21T00:00:00.000Z";
const LATER = "2026-12-21T01:00:00.000Z";
const EARLIER = "2026-12-20T00:00:00.000Z";
const ACTOR = "admin-account-1";

const fresh = () => {
  const database = unmanagedFixtureDatabase();
  initializeSchema(database, undefined, candidate => { inspectSchema(candidate, SUPPORTED_SCHEMA_VERSION); });
  database.pragma("foreign_keys = ON");
  return database;
};
const projectOf = (id: string): KnowledgeProject => ({ id, name: `Project ${id}`, status: "active", revision: 1, createdAt: AT, updatedAt: AT });
const registrationOf = (id: string, port: number): NewRegistration => ({
  id, name: `Registration ${id}`, repositoryPath: `/synthetic/${id}`, selectedWorktreePath: `/synthetic/${id}-worktree`, port,
  launchPreset: "node", godotWeb: null, executable: "/usr/bin/node", args: ["server.js"],
});

/**
 * The store's own `removeProject` over the fixture connection: the code the
 * detach reuses, run without opening a store (its connection is the only
 * state the method and its two helpers read).
 */
const storeRemoval = (database: Database.Database): RegistrationRemoval => {
  const host = Object.create(SqliteStateStore.prototype) as SqliteStateStore;
  (host as unknown as { database: Database.Database }).database = database;
  return (registrationId, actor, now) => host.removeProject(registrationId, actor, now);
};

const clock = (database: Database.Database) => database.prepare("SELECT value FROM project_mapping_clock WHERE singleton=1").pluck().get() as number;
const epoch = (database: Database.Database) => database.prepare("SELECT epoch FROM security_checkpoint WHERE singleton=1").pluck().get();
const stamp = (database: Database.Database, id: string) =>
  database.prepare("SELECT parent_project_id AS parent,incarnation,mapping_version AS version FROM projects WHERE id=?").get(id) as
    { parent: string | null; incarnation: number; version: number } | undefined;
const audits = (database: Database.Database) => (database.prepare("SELECT event_type,actor,details_json,created_at FROM controller_audit_events ORDER BY id").all() as
  Array<{ event_type: string; actor: string; details_json: string; created_at: string }>).map(row => ({ ...row, details_json: JSON.parse(row.details_json) as unknown }));
/** Project-level authority the transitions must never touch. */
const PROJECT_AUTHORITY_TABLES = ["account_grants", "knowledge_project_grants", "knowledge_role_bindings", "remote_principal_project_grants"] as const;
/** Every table a transition reads, writes or must leave alone. */
const TABLES = [
  "knowledge_projects", "projects", "controller_audit_events", "audit_events", "project_mapping_journal", "knowledge_project_runtime_links",
  ...PROJECT_AUTHORITY_TABLES, "runtime_delegations", "runtime_human_memberships", "runtime_credential_scopes", "remote_worker_project_grants",
  "remote_verification_requests", "remote_verification_attempts", "reservations", "test_runs", "dev_environment_vaults",
] as const;
const snapshot = (database: Database.Database) => ({
  tables: Object.fromEntries(TABLES.map(table => [table, database.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()])),
  clock: clock(database), epoch: epoch(database),
});
const projectAuthority = (database: Database.Database) =>
  Object.fromEntries(PROJECT_AUTHORITY_TABLES.map(table => [table, database.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]));
const conflict = (code: RegistrationTransitionRefusal) => expect.objectContaining({ name: "RegistrationTransitionConflict", code });

/** Raw registrations as another writer or a legacy path left them, through every table trigger. */
const rawRegistrations = (database: Database.Database, count: number, parent: string | null, prefix = "raw-registration") => {
  const insert = database.prepare(`INSERT INTO projects(id,name,repository_path,port,launch_preset,executable,args_json,healthcheck_path,startup_timeout_ms,created_at,updated_at,parent_project_id)
    VALUES(?,?,?,?,'node','node','[]','/',45000,?,?,?)`);
  database.transaction(() => {
    for (let index = 0; index < count; index++) insert.run(`${prefix}-${index}`, `Raw ${index}`, `/raw/${prefix}/${index}`, 20000 + index, AT, AT, parent);
  })();
};

/** Principals, a credential, a worker and a remote identity the authority and remote rows refer to. */
function people(database: Database.Database, credential: { status?: "active" | "revoked"; expiresAt?: string | null } = {}) {
  database.exec(`INSERT INTO remote_principals(id,kind,status) VALUES('agent-1','agent','active'),('human-1','human','active'),('worker-principal','worker','active');
    INSERT INTO remote_workers(id,principal_id,name,status,last_contact_at) VALUES('worker-1','worker-principal','Worker','active',NULL);
    INSERT INTO remote_project_identities(id,name,source_remote,status) VALUES('remote-1','Remote','git@example.invalid:x.git','active');`);
  const status = credential.status ?? "active";
  database.prepare(`INSERT INTO principal_credentials(id,principal_id,kind,label,token_prefix,verifier_hash,status,expires_at,created_at,revoked_at,last_used_at)
    VALUES('cred-1','agent-1','agent_token','fixture','fixture',?,?,?,?,?,NULL)`)
    .run("b".repeat(64), status, credential.expiresAt ?? null, EARLIER, status === "revoked" ? AT : null);
}

/** Two projects, `reg-1` under alpha (stamped by the creation writer) and an empty beta. */
function world() {
  const database = fresh();
  const creation = new ProjectCreationQueries(database);
  const writer = new RegistrationTransitionQueries(database, storeRemoval(database));
  const version = creation.create(projectOf("alpha"), registrationOf("reg-1", 4100), ACTOR)!;
  creation.create(projectOf("beta"), null, ACTOR);
  return { database, creation, writer, version };
}

const claim = (database: Database.Database, now = Date.parse(AT)) => {
  const slots = new ClaimSlotQueries(database);
  const input = {
    registrationId: "reg-1", claimId: "addddddd-0000-4000-8000-000000000001", worktreePath: "/synthetic/reg-1-worktree", reason: null,
    holder: { id: "addddddd-0000-4000-8000-000000000002", generation: 1,
      binding: { kind: "credential", path: "provider_session", credentialId: "provider-session", generation: 2 } } as const,
    ttlMs: 30_000, now,
  };
  expect(slots.acquire(input).outcome).toBe("acquired");
  return () => expect(slots.release({ ...input, now: Date.parse(AT), by: ACTOR }).outcome).toBe("released");
};
const testRun = (database: Database.Database, id: string, phase: string) =>
  database.prepare(`INSERT INTO test_runs(id,project_id,worktree_path,worktree_head,worktree_dirty,preset_id,preset_name,adapter,actor,phase,executable,args_json,cwd,queued_at,idempotency_key)
    VALUES(?,'reg-1','/synthetic/reg-1-worktree','head',0,'node:test','test','node','local-cli',?,'pnpm','["test"]','/synthetic/reg-1-worktree',?,?)`).run(id, phase, EARLIER, `key-${id}`);
const vault = (database: Database.Database) => database.prepare("INSERT INTO dev_environment_vaults VALUES('reg-1',1,?)").run("FAKE_CIPHERTEXT_".repeat(4));
const workerGrant = (database: Database.Database, revokedAt: string | null) =>
  database.prepare("INSERT INTO remote_worker_project_grants(worker_id,project_id,local_project_id,preset_ids_json,revoked_at) VALUES('worker-1','remote-1','reg-1','[]',?)").run(revokedAt);
const remoteRequest = (database: Database.Database, phase: string) =>
  database.prepare(`INSERT INTO remote_verification_requests(id,identity_project_id,worker_id,requested_by,commit_sha,preset_id,idempotency_key,phase,created_at,updated_at)
    VALUES('request-1','remote-1','worker-1','agent-1',?,'node:test','request-key',?,?,?)`).run("a".repeat(40), phase, EARLIER, EARLIER);
const remoteAttempt = (database: Database.Database, phase: string) =>
  database.prepare(`INSERT INTO remote_verification_attempts(id,request_id,worker_id,sequence,phase,version,accepted_at,last_reported_at) VALUES('attempt-1','request-1','worker-1',1,?,1,?,?)`)
    .run(phase, EARLIER, EARLIER);

/** Expects the refusal from the preflight and the write, with nothing written. */
function refusesMove(database: Database.Database, writer: RegistrationTransitionQueries, code: RegistrationTransitionRefusal, version: number, destination = "beta", id = "reg-1") {
  const before = snapshot(database);
  expect(writer.preflight(id, version, destination, AT)).toBe(code);
  expect(() => writer.move(id, version, destination, ACTOR, AT)).toThrowError(conflict(code));
  expect(snapshot(database)).toEqual(before);
  expect(database.inTransaction).toBe(false);
}
function refusesDetach(database: Database.Database, writer: RegistrationTransitionQueries, code: RegistrationTransitionRefusal, version: number, id = "reg-1") {
  const before = snapshot(database);
  expect(writer.preflight(id, version, null, AT)).toBe(code);
  expect(() => writer.detach(id, version, ACTOR, AT)).toThrowError(conflict(code));
  expect(snapshot(database)).toEqual(before);
  expect(database.inTransaction).toBe(false);
}

describe("registration transition storage: constants and input", () => {
  it("pins its gate, bound and clock limit to the step, the creation writer and the directory reader", () => {
    expect(REGISTRATION_TRANSITION_MAPPING_VERSION).toBe(PROJECT_MAPPING_VERSION);
    expect(REGISTRATION_TRANSITION_PARENT_REGISTRATION_LIMIT).toBe(PROJECT_CREATION_PARENT_REGISTRATION_LIMIT);
    expect(REGISTRATION_TRANSITION_PARENT_REGISTRATION_LIMIT).toBe(PROJECT_DIRECTORY_LIMIT);
    expect(REGISTRATION_TRANSITION_CLOCK_MAX).toBe(MAPPING_CLOCK_MAX);
  });

  it("refuses malformed input before reading or writing", () => {
    const { database, writer, version } = world();
    try {
      const before = snapshot(database);
      for (const candidate of ["", "-a", "A".repeat(161), "a b", "ą"]) {
        expect(KNOWLEDGE_PROJECT_ID_GRAMMAR.test(candidate)).toBe(false);
        expect(() => writer.preflight(candidate, version, "beta", AT)).toThrow(TypeError);
        expect(() => writer.preflight("reg-1", version, candidate, AT)).toThrow(TypeError);
        expect(() => writer.move(candidate, version, "beta", ACTOR, AT)).toThrow(TypeError);
        expect(() => writer.move("reg-1", version, candidate, ACTOR, AT)).toThrow(TypeError);
        expect(() => writer.detach(candidate, version, ACTOR, AT)).toThrow(TypeError);
      }
      for (const observed of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1, "1" as unknown as number]) {
        expect(() => writer.preflight("reg-1", observed, "beta", AT)).toThrow(TypeError);
        expect(() => writer.move("reg-1", observed, "beta", ACTOR, AT)).toThrow(TypeError);
        expect(() => writer.detach("reg-1", observed, ACTOR, AT)).toThrow(TypeError);
      }
      for (const now of ["2026-12-21T00:00:00Z", "2026-12-21T24:00:00.000Z", "not an instant"]) {
        expect(() => writer.preflight("reg-1", version, "beta", now)).toThrow(TypeError);
        expect(() => writer.move("reg-1", version, "beta", ACTOR, now)).toThrow(TypeError);
        expect(() => writer.detach("reg-1", version, ACTOR, now)).toThrow(TypeError);
      }
      expect(() => writer.move("reg-1", version, "beta", "", AT)).toThrow(TypeError);
      expect(() => writer.detach("reg-1", version, "bad\0actor", AT)).toThrow(TypeError);
      expect(snapshot(database)).toEqual(before);
    } finally { database.close(); }
  });
});

describe("registration transition storage: move", () => {
  it("moves to another active project with the next clock version, unchanged identity, settings and Vault, and one audit row", () => {
    const { database, writer, version } = world();
    try {
      vault(database);
      database.prepare("INSERT INTO remote_principals(id,kind,status) VALUES('human-1','human','active')").run();
      database.prepare("INSERT INTO knowledge_project_grants(principal_id,project_id,permissions_json,revoked_at) VALUES('human-1','alpha','[\"knowledge:read\"]',NULL)").run();
      const before = snapshot(database), row = database.prepare("SELECT * FROM projects WHERE id='reg-1'").get() as Record<string, unknown>;
      const authority = projectAuthority(database);
      expect(writer.preflight("reg-1", version, "beta", LATER)).toBeNull();
      expect(snapshot(database)).toEqual(before);

      const moved = writer.move("reg-1", version, "beta", ACTOR, LATER);
      expect(moved).toBe(before.clock + 1);
      expect(clock(database)).toBe(moved);
      // Only the parent and the mapping version change; the incarnation is the registration's identity and stays.
      expect(database.prepare("SELECT * FROM projects WHERE id='reg-1'").get()).toEqual({ ...row, parent_project_id: "beta", mapping_version: moved });
      expect(new ProjectDirectoryQueries(database).registration("reg-1" as RegistrationId))
        .toEqual({ id: "reg-1", projectId: "beta", incarnation: version, mappingVersion: moved });
      expect(new ProjectDirectoryQueries(database).projectRegistrations("alpha" as ProjectId)).toEqual([]);
      expect(new ProjectCatalogQueries(database).registrations(LATER, "beta").map(entry => [entry.id, entry.mappingVersion])).toEqual([["reg-1", moved]]);

      const after = snapshot(database);
      expect(after.tables.knowledge_projects).toEqual(before.tables.knowledge_projects);
      expect(after.tables.dev_environment_vaults).toEqual(before.tables.dev_environment_vaults);
      expect(after.tables.project_mapping_journal).toEqual([]);
      expect(after.tables.audit_events).toEqual(before.tables.audit_events);
      expect(projectAuthority(database)).toEqual(authority);
      expect(audits(database).at(-1)).toEqual({
        event_type: "registration.moved", actor: ACTOR, created_at: LATER,
        details_json: { registrationId: "reg-1", fromProjectId: "alpha", toProjectId: "beta", previousMappingVersion: version, mappingVersion: moved, unlinkedRuntimeLinks: 0 },
      });
      expect(audits(database)).toHaveLength(before.tables.controller_audit_events.length + 1);
    } finally { database.close(); }
  });

  it("never reuses a version: moving back and recreating under the same ID make every earlier version a conflict", () => {
    const { database, creation, writer, version: first } = world();
    try {
      const second = writer.move("reg-1", first, "beta", ACTOR, AT);
      const third = writer.move("reg-1", second, "alpha", ACTOR, LATER);
      expect(first < second && second < third).toBe(true);
      expect(stamp(database, "reg-1")).toEqual({ parent: "alpha", incarnation: first, version: third });
      for (const stale of [first, second]) {
        refusesMove(database, writer, "mapping_version_conflict", stale);
        refusesDetach(database, writer, "mapping_version_conflict", stale);
      }

      writer.detach("reg-1", third, ACTOR, LATER);
      expect(stamp(database, "reg-1")).toBeUndefined();
      refusesMove(database, writer, "registration_not_found", third);
      refusesDetach(database, writer, "registration_not_found", third);

      // A new registration under the same ID is a new incarnation; no earlier version matches it.
      const recreated = creation.attach("alpha", registrationOf("reg-1", 4100), ACTOR, LATER);
      expect(recreated).toBeGreaterThan(third);
      expect(stamp(database, "reg-1")).toEqual({ parent: "alpha", incarnation: recreated, version: recreated });
      for (const stale of [first, second, third]) {
        refusesMove(database, writer, "mapping_version_conflict", stale);
        refusesDetach(database, writer, "mapping_version_conflict", stale);
      }
      expect(writer.move("reg-1", recreated, "beta", ACTOR, LATER)).toBe(recreated + 1);
    } finally { database.close(); }
  });

  it("moves a parentless registration and from an archived source, and refuses the same, a missing or an archived destination", () => {
    const { database, writer, version } = world();
    try {
      rawRegistrations(database, 1, null);
      const parentless = stamp(database, "raw-registration-0")!;
      expect(parentless.parent).toBeNull();
      expect(parentless.incarnation).toBeGreaterThan(0);
      const adopted = writer.move("raw-registration-0", parentless.version, "alpha", ACTOR, AT);
      expect(stamp(database, "raw-registration-0")).toEqual({ parent: "alpha", incarnation: parentless.incarnation, version: adopted });
      expect(audits(database).at(-1)?.details_json).toMatchObject({ registrationId: "raw-registration-0", fromProjectId: null, toProjectId: "alpha" });

      refusesMove(database, writer, "same_project", version, "alpha");
      refusesMove(database, writer, "project_not_found", version, "absent");
      refusesMove(database, writer, "project_not_found", version, "reg-1");
      database.prepare("UPDATE knowledge_projects SET status='archived',revision=2,updated_at=? WHERE id='beta'").run(LATER);
      refusesMove(database, writer, "project_archived", version, "beta");
      // The source may be archived: moving out of it is how its registrations find an active home.
      database.prepare("UPDATE knowledge_projects SET status='active',revision=3 WHERE id='beta'").run();
      database.prepare("UPDATE knowledge_projects SET status='archived',revision=2,updated_at=? WHERE id='alpha'").run(LATER);
      const archivedSource = database.prepare("SELECT * FROM knowledge_projects WHERE id='alpha'").get();
      expect(writer.move("reg-1", version, "beta", ACTOR, LATER)).toBeGreaterThan(adopted);
      expect(database.prepare("SELECT * FROM knowledge_projects WHERE id='alpha'").get()).toEqual(archivedSource);
    } finally { database.close(); }
  });

  it("refuses a registration the quarantine has not stamped", () => {
    const database = fresh();
    try {
      // A row that predates step 51: the stamp trigger is removed from this disposable fixture only.
      database.exec("DROP TRIGGER project_mapping_projects_stamp");
      rawRegistrations(database, 1, null, "legacy");
      new ProjectCreationQueries(database).create(projectOf("beta"), null, ACTOR);
      const writer = new RegistrationTransitionQueries(database, storeRemoval(database));
      expect(stamp(database, "legacy-0")).toEqual({ parent: null, incarnation: 0, version: 0 });
      refusesMove(database, writer, "registration_unstamped", 1, "beta", "legacy-0");
      refusesDetach(database, writer, "registration_unstamped", 1, "legacy-0");
    } finally { database.close(); }
  });

  it("refuses past the destination's listing bound and leaves other destinations free", () => {
    const { database, creation, writer, version } = world();
    try {
      rawRegistrations(database, PROJECT_CREATION_PARENT_REGISTRATION_LIMIT, "beta");
      expect(new ProjectDirectoryQueries(database).projectRegistrations("beta" as ProjectId)).toHaveLength(PROJECT_DIRECTORY_LIMIT);
      refusesMove(database, writer, "project_registration_limit", version, "beta");
      creation.create(projectOf("gamma"), null, ACTOR);
      expect(writer.move("reg-1", version, "gamma", ACTOR, AT)).toBeGreaterThan(version);
    } finally { database.close(); }
  });

  it("refuses at an exhausted clock, while a detach, which issues no value, still proceeds", () => {
    const { database, writer, version } = world();
    try {
      database.prepare("UPDATE project_mapping_clock SET value=? WHERE singleton=1").run(MAPPING_CLOCK_MAX);
      refusesMove(database, writer, "mapping_clock_exhausted", version);
      writer.detach("reg-1", version, ACTOR, AT);
      expect(stamp(database, "reg-1")).toBeUndefined();
      expect(clock(database)).toBe(MAPPING_CLOCK_MAX);
    } finally { database.close(); }
  });

  it("unlinks a runtime link of the source and keeps the destination's own", () => {
    const { database, writer, version } = world();
    try {
      database.prepare("INSERT INTO knowledge_project_runtime_links(knowledge_project_id,runtime_project_id,linked_at,unlinked_at) VALUES('alpha','reg-1',?,NULL)").run(EARLIER);
      const moved = writer.move("reg-1", version, "beta", ACTOR, AT);
      expect(database.prepare("SELECT * FROM knowledge_project_runtime_links").all())
        .toEqual([{ knowledge_project_id: "alpha", runtime_project_id: null, linked_at: EARLIER, unlinked_at: AT }]);
      expect(audits(database).at(-1)?.details_json).toMatchObject({ unlinkedRuntimeLinks: 1, mappingVersion: moved });

      // A link the destination already holds stays current.
      database.prepare("DELETE FROM knowledge_project_runtime_links").run();
      database.prepare("INSERT INTO knowledge_project_runtime_links(knowledge_project_id,runtime_project_id,linked_at,unlinked_at) VALUES('alpha','reg-1',?,NULL)").run(EARLIER);
      expect(writer.move("reg-1", moved, "alpha", ACTOR, LATER)).toBe(moved + 1);
      expect(database.prepare("SELECT * FROM knowledge_project_runtime_links").all())
        .toEqual([{ knowledge_project_id: "alpha", runtime_project_id: "reg-1", linked_at: EARLIER, unlinked_at: null }]);
      expect(audits(database).at(-1)?.details_json).toMatchObject({ unlinkedRuntimeLinks: 0 });
    } finally { database.close(); }
  });
});

describe("registration transition storage: lifecycle and authority blockers", () => {
  it.each([true, false])("shares the catalog boundary for both move and detach (live %s)", active => {
    const { database, writer, version } = world();
    try {
      const release = claim(database, Date.parse(AT) - (active ? 29_999 : 30_000));
      expect(new ProjectCatalogQueries(database).registrations(AT, "alpha")[0].claim !== null).toBe(active);
      if (active) {
        refusesMove(database, writer, "registration_claimed", version);
        refusesDetach(database, writer, "registration_claimed", version);
        expect(() => database.exec("UPDATE projects SET parent_project_id='beta' WHERE id='reg-1'")).toThrow("registration claimed");
        expect(() => database.exec("DELETE FROM projects WHERE id='reg-1'")).toThrow("registration claimed");
        release();
      }
      expect(writer.preflight("reg-1", version, "beta", AT)).toBeNull();
      expect(writer.preflight("reg-1", version, null, AT)).toBeNull();
      writer.detach("reg-1", version, ACTOR, AT);
      expect(stamp(database, "reg-1")).toBeUndefined();
    } finally { database.close(); }
  });

  it("refuses queued and running test runs and ignores finished ones", () => {
    const { database, writer, version } = world();
    try {
      for (const [index, phase] of ["passed", "failed", "cancelled", "timed_out", "interrupted"].entries()) testRun(database, `finished-${index}`, phase);
      expect(writer.preflight("reg-1", version, "beta", AT)).toBeNull();
      for (const phase of ["queued", "running"]) {
        testRun(database, phase, phase);
        refusesMove(database, writer, "tests_pending", version);
        refusesDetach(database, writer, "tests_pending", version);
        database.prepare("UPDATE test_runs SET phase='passed' WHERE id=?").run(phase);
      }
      expect(writer.preflight("reg-1", version, null, AT)).toBeNull();
    } finally { database.close(); }
  });

  it("refuses a detach with a Vault and moves the Vault with the registration", () => {
    const { database, writer, version } = world();
    try {
      vault(database);
      refusesDetach(database, writer, "vault_present", version);
      const stored = database.prepare("SELECT * FROM dev_environment_vaults").all();
      expect(writer.move("reg-1", version, "beta", ACTOR, AT)).toBeGreaterThan(version);
      expect(database.prepare("SELECT * FROM dev_environment_vaults").all()).toEqual(stored);
    } finally { database.close(); }
  });

  it("refuses a move with active legacy runtime authority and ignores revoked or expired rows", () => {
    const { database, writer, version } = world();
    try {
      people(database);
      const steps: Array<[RegistrationTransitionRefusal, string, string]> = [
        ["membership_active", "INSERT INTO runtime_human_memberships VALUES('human-1','reg-1','runtime-project','reader','[\"projects:read\"]',1,'" + EARLIER + "',NULL)",
          "UPDATE runtime_human_memberships SET revoked_at='" + AT + "'"],
        ["delegation_active", "INSERT INTO runtime_delegations VALUES('agent-1','reg-1','human-1','[\"runtime:read\"]',1,NULL,'" + EARLIER + "',NULL)",
          "UPDATE runtime_delegations SET revoked_at='" + AT + "'"],
        ["credential_scope_active", "INSERT INTO runtime_credential_scopes VALUES('cred-1','reg-1','[\"runtime:read\"]','" + EARLIER + "')",
          "UPDATE principal_credentials SET status='revoked',revoked_at='" + AT + "' WHERE id='cred-1'"],
        ["worker_grant_active", "INSERT INTO remote_worker_project_grants VALUES('worker-1','remote-1','reg-1','[]',NULL)",
          "UPDATE remote_worker_project_grants SET revoked_at='" + AT + "'"],
      ];
      for (const [code, grant, revoke] of steps) {
        database.exec(grant);
        refusesMove(database, writer, code, version);
        // The detach removes the registration's own legacy rows with it, as the store's removal always has.
        expect(writer.preflight("reg-1", version, null, AT)).toBeNull();
        database.exec(revoke);
      }
      expect(writer.preflight("reg-1", version, "beta", AT)).toBeNull();
    } finally { database.close(); }
  });

  it("ignores an expired delegation and an expired credential, and counts an unexpired one", () => {
    const { database, writer, version } = world();
    try {
      people(database, { expiresAt: AT });
      database.prepare("INSERT INTO runtime_delegations VALUES('agent-1','reg-1','human-1','[\"runtime:read\"]',1,?,?,NULL)").run(AT, EARLIER);
      database.prepare("INSERT INTO runtime_credential_scopes VALUES('cred-1','reg-1','[\"runtime:read\"]',?)").run(EARLIER);
      // Both expire at AT: at AT they are expired, just before it they are not.
      expect(writer.preflight("reg-1", version, "beta", AT)).toBeNull();
      expect(writer.preflight("reg-1", version, "beta", EARLIER)).toBe("delegation_active");
      database.prepare("UPDATE runtime_delegations SET revoked_at=?").run(EARLIER);
      expect(writer.preflight("reg-1", version, "beta", EARLIER)).toBe("credential_scope_active");
      expect(writer.move("reg-1", version, "beta", ACTOR, AT)).toBeGreaterThan(version);
    } finally { database.close(); }
  });

  it("refuses a move with unfinished remote work through a revoked grant and ignores finished work", () => {
    for (const [request, attempt, pending] of [
      ["pending", null, true], ["assigned", null, true], ["completed", "running", true], ["completed", "cancel_requested", true],
      ["completed", "succeeded", false], ["cancelled", "cancelled", false], ["completed", null, false],
    ] as Array<[string, string | null, boolean]>) {
      const { database, writer, version } = world();
      try {
        people(database);
        workerGrant(database, AT);
        remoteRequest(database, request);
        if (attempt !== null) remoteAttempt(database, attempt);
        if (pending) refusesMove(database, writer, "remote_work_pending", version);
        else expect(writer.preflight("reg-1", version, "beta", AT)).toBeNull();
      } finally { database.close(); }
    }
  });
});

describe("registration transition storage: detach", () => {
  it("removes only the registration through the store's removal and keeps the project, its grants and Knowledge", () => {
    const { database, creation, writer, version } = world();
    try {
      creation.attach("alpha", registrationOf("reg-2", 4101), ACTOR, AT);
      people(database);
      database.prepare("INSERT INTO knowledge_project_grants(principal_id,project_id,permissions_json,revoked_at) VALUES('human-1','alpha','[\"knowledge:read\"]',NULL)").run();
      database.prepare("INSERT INTO knowledge_project_runtime_links(knowledge_project_id,runtime_project_id,linked_at,unlinked_at) VALUES('alpha','reg-1',?,NULL)").run(EARLIER);
      // Legacy rows of the registration itself, and pending remote work, which the existing removal handles.
      database.prepare("INSERT INTO runtime_human_memberships VALUES('human-1','reg-1','runtime-project','reader','[\"projects:read\"]',1,?,NULL)").run(EARLIER);
      workerGrant(database, null);
      remoteRequest(database, "pending");
      testRun(database, "finished", "passed");
      const before = snapshot(database), authority = projectAuthority(database);

      expect(writer.preflight("reg-1", version, null, LATER)).toBeNull();
      writer.detach("reg-1", version, ACTOR, LATER);

      expect(stamp(database, "reg-1")).toBeUndefined();
      expect(new ProjectDirectoryQueries(database).registration("reg-1" as RegistrationId)).toBeNull();
      expect(new ProjectDirectoryQueries(database).projectRegistrations("alpha" as ProjectId).map(entry => entry.id)).toEqual(["reg-2"]);
      const after = snapshot(database);
      expect(after.tables.knowledge_projects).toEqual(before.tables.knowledge_projects);
      expect(projectAuthority(database)).toEqual(authority);
      expect(after.tables.project_mapping_journal).toEqual([]);
      expect(after.clock).toBe(before.clock);
      expect(after.tables.knowledge_project_runtime_links).toEqual([{ knowledge_project_id: "alpha", runtime_project_id: null, linked_at: EARLIER, unlinked_at: LATER }]);
      expect(after.tables.runtime_human_memberships).toEqual([]);
      expect(after.tables.remote_worker_project_grants).toEqual([]);
      expect(after.tables.test_runs).toEqual([]);
      expect(database.prepare("SELECT phase,updated_at FROM remote_verification_requests").all()).toEqual([{ phase: "cancelled", updated_at: LATER }]);
      expect(audits(database).at(-1)).toEqual({
        event_type: "project.removed", actor: ACTOR, created_at: LATER,
        details_json: { projectId: "reg-1", name: "Registration reg-1", repositoryPath: "/synthetic/reg-1", port: 4100, cancelledRemoteRequests: 1, cancellationRequestedAttempts: 0 },
      });
      expect(audits(database)).toHaveLength(before.tables.controller_audit_events.length + 1);
    } finally { database.close(); }
  });

  it("detaches a parentless registration and one of an archived project", () => {
    const { database, writer, version } = world();
    try {
      rawRegistrations(database, 1, null);
      writer.detach("raw-registration-0", stamp(database, "raw-registration-0")!.version, ACTOR, AT);
      expect(stamp(database, "raw-registration-0")).toBeUndefined();
      database.prepare("UPDATE knowledge_projects SET status='archived',revision=2,updated_at=? WHERE id='alpha'").run(LATER);
      writer.detach("reg-1", version, ACTOR, LATER);
      expect(stamp(database, "reg-1")).toBeUndefined();
      expect(database.prepare("SELECT status FROM knowledge_projects WHERE id='alpha'").pluck().get()).toBe("archived");
    } finally { database.close(); }
  });
});

describe("registration transition storage: recheck and rollback", () => {
  it("rechecks inside the write: a change after the preflight makes the write refuse and write nothing", () => {
    const { database, creation, writer, version } = world();
    try {
      expect(writer.preflight("reg-1", version, "beta", AT)).toBeNull();
      const release = claim(database);
      refusesMove(database, writer, "registration_claimed", version);
      release();

      // Another writer moves it first: the later write with the observed version conflicts.
      creation.create(projectOf("gamma"), null, ACTOR);
      expect(writer.preflight("reg-1", version, "beta", AT)).toBeNull();
      const moved = writer.move("reg-1", version, "gamma", ACTOR, AT);
      refusesMove(database, writer, "mapping_version_conflict", version);
      refusesDetach(database, writer, "mapping_version_conflict", version);
      expect(stamp(database, "reg-1")).toMatchObject({ parent: "gamma", version: moved });
    } finally { database.close(); }
  });

  it("rolls back the parent, version, clock, link, audit and fence checkpoint when a move fails after its updates", () => {
    const { database, writer, version } = world();
    try {
      database.prepare("INSERT INTO knowledge_project_runtime_links(knowledge_project_id,runtime_project_id,linked_at,unlinked_at) VALUES('alpha','reg-1',?,NULL)").run(EARLIER);
      const before = snapshot(database);
      // The audit is the move's last statement; this connection-only trigger fails it.
      database.exec("CREATE TEMP TRIGGER synthetic_audit_failure BEFORE INSERT ON controller_audit_events BEGIN SELECT RAISE(ABORT,'synthetic audit failure'); END");
      expect(() => writer.move("reg-1", version, "beta", ACTOR, AT)).toThrow("synthetic audit failure");
      expect(snapshot(database)).toEqual(before);
      expect(database.inTransaction).toBe(false);
      database.exec("DROP TRIGGER temp.synthetic_audit_failure");
      // The failed move issued no value: the next stamp is the next one.
      expect(writer.move("reg-1", version, "beta", ACTOR, AT)).toBe(before.clock + 1);
    } finally { database.close(); }
  });

  it("rolls back the whole removal when a detach fails inside the store's removal", () => {
    const { database, writer, version } = world();
    try {
      people(database);
      workerGrant(database, null);
      remoteRequest(database, "pending");
      database.prepare("INSERT INTO knowledge_project_runtime_links(knowledge_project_id,runtime_project_id,linked_at,unlinked_at) VALUES('alpha','reg-1',?,NULL)").run(EARLIER);
      const before = snapshot(database);
      // The removal's cancellations and audit run before its delete; failing the delete must undo them.
      database.exec("CREATE TEMP TRIGGER synthetic_delete_failure BEFORE DELETE ON projects BEGIN SELECT RAISE(ABORT,'synthetic delete failure'); END");
      expect(() => writer.detach("reg-1", version, ACTOR, AT)).toThrow("synthetic delete failure");
      expect(snapshot(database)).toEqual(before);
      expect(database.inTransaction).toBe(false);
      database.exec("DROP TRIGGER temp.synthetic_delete_failure");
      writer.detach("reg-1", version, ACTOR, AT);
      expect(stamp(database, "reg-1")).toBeUndefined();
    } finally { database.close(); }
  });
});

/** Product variables that would otherwise choose directories or credentials from the caller's environment. */
const PRODUCT_VARIABLES = ["DATA_DIR", "STATE_DIR", "TOKEN", "OWNER_TOKEN", "KNOWLEDGE_TOKEN"]
  .flatMap(name => [`WORKTREE_CONTROL_${name}`, `WORKTREE_SWITCHER_${name}`]);
describe("registration transition storage: the store port under strict admission", () => {
  const roots: string[] = [];
  const stores: SqliteStateStore[] = [];
  beforeEach(() => { for (const name of PRODUCT_VARIABLES) vi.stubEnv(name, undefined); });
  afterEach(() => {
    for (const store of stores.splice(0)) { try { store.close(); } catch { /* already closed */ } }
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it("writes one expiry batch under admission, and never revives a claim after reopening with an earlier clock", async () => {
    const root = mkdtempSync(join(tmpdir(), "claim-clock-store-")); roots.push(root);
    const path = resolveAppPaths(join(root, "data"), join(root, "data", "state"), { environment: {}, homeDirectory: root }).databasePath;
    const store = new SqliteStateStore(path, undefined, { admission: "strict" }); stores.push(store);
    const now = Date.parse(AT), expiry = now + 30_000;
    const creation = store.projectCreationWriter(), catalog = store.projectCatalogReader(), database = ownedFixtureDatabase(store);
    const holder = { id: "addddddd-0000-4000-8000-000000000003", generation: 1,
      binding: { kind: "credential", path: "provider_session", credentialId: "provider-session", generation: 2 } } as const;
    const read = (at: number) => catalog.registrations(new Date(at).toISOString());
    await store.admission.run(() => {
      for (const n of [1, 2]) {
        const registrationId = `reg-${n}`;
        creation.create(projectOf(`project-${n}`), registrationOf(registrationId, 4100 + n), ACTOR);
        expect(store.claimSlots().acquire({ registrationId, claimId: `addddddd-0000-4000-8000-00000000000${n}`,
          worktreePath: `/synthetic/${registrationId}-worktree`, reason: "private", holder, now, ttlMs: 30_000 }).outcome).toBe("acquired");
      }
      const mark = epoch(database);
      expect(read(now + 1)[0].claim).toEqual({ kind: "human", principalId: null, holder, claimId: "addddddd-0000-4000-8000-000000000001",
        worktreePath: "/synthetic/reg-1-worktree", expiresAt: expiry });
      expect(read(expiry - 1).every(row => row.claim)).toBe(true);
      expect(epoch(database)).toBe(mark);
    });
    await store.authenticationProviderStorage().borrow(async () => {
      expect(() => read(expiry)).toThrow(ExclusiveConnectionError);
    });
    await store.admission.run(() => {
      const before = epoch(database);
      expect(read(expiry).every(row => row.claim === null)).toBe(true);
      const after = epoch(database);
      expect(after).not.toBe(before);
      expect(read(expiry + 123).every(row => row.claim === null)).toBe(true);
      expect(epoch(database)).toBe(after);
    });
    store.close();
    const reopened = new SqliteStateStore(path, undefined, { admission: "strict" }); stores.push(reopened);
    await reopened.admission.run(() => {
      expect(() => reopened.projectCatalogReader().registrations(AT)).toThrow("clock reversal");
      expect(() => reopened.claimSlots().readSlot("reg-2", expiry - 1)).toThrow("clock reversal");
      expect(reopened.claimSlots().readSlot("reg-2", expiry)).toMatchObject({ version: 2, claim: null });
    });
  });

  it("moves and detaches through store.registrationTransitionWriter(), moving the epoch fence only for actual writes", async () => {
    const root = mkdtempSync(join(tmpdir(), "registration-transition-store-")); roots.push(root);
    const path = resolveAppPaths(join(root, "data"), join(root, "data", "state"), { environment: {}, homeDirectory: root }).databasePath;
    const store = new SqliteStateStore(path, undefined, { admission: "strict" }); stores.push(store);
    const database = ownedFixtureDatabase(store), creation = store.projectCreationWriter(), port = store.registrationTransitionWriter();
    const directory = store.projectDirectoryReader();

    // Outside an admitted phase the port refuses before reading or writing.
    expect(() => port.preflight("reg-1", 1, "beta", AT)).toThrow(ExclusiveConnectionError);
    expect(() => port.move("reg-1", 1, "beta", ACTOR, AT)).toThrow(ExclusiveConnectionError);
    expect(() => port.detach("reg-1", 1, ACTOR, AT)).toThrow(ExclusiveConnectionError);

    await store.admission.run(() => {
      const version = creation.create(projectOf("alpha"), registrationOf("reg-1", 4100), ACTOR)!;
      creation.create(projectOf("beta"), null, ACTOR);
      const projects = database.prepare("SELECT * FROM knowledge_projects ORDER BY id").all();
      let mark = epoch(database);
      expect(port.preflight("reg-1", version, "beta", AT)).toBeNull();
      expect(port.preflight("reg-1", version + 1, "beta", AT)).toBe("mapping_version_conflict");
      expect(() => port.move("reg-1", version, "alpha", ACTOR, AT)).toThrowError(conflict("same_project"));
      expect(epoch(database)).toBe(mark);

      const moved = port.move("reg-1", version, "beta", ACTOR, AT);
      expect(moved).toBe(version + 1);
      expect(epoch(database)).not.toBe(mark);
      expect(directory.registration("reg-1")).toEqual({ id: "reg-1", projectId: "beta", incarnation: version, mappingVersion: moved });
      expect(store.getProject("reg-1")).toMatchObject({ selectedWorktreePath: "/synthetic/reg-1-worktree", port: 4100 });

      mark = epoch(database);
      expect(() => port.detach("reg-1", version, ACTOR, LATER)).toThrowError(conflict("mapping_version_conflict"));
      expect(epoch(database)).toBe(mark);
      port.detach("reg-1", moved, ACTOR, LATER);
      expect(epoch(database)).not.toBe(mark);
      expect(directory.registration("reg-1")).toBeNull();
      expect(store.getProject("reg-1")).toBeNull();
      expect(database.prepare("SELECT * FROM knowledge_projects ORDER BY id").all()).toEqual(projects);
      expect(audits(database).filter(row => row.event_type === "registration.moved" || row.event_type === "project.removed")
        .map(row => [row.event_type, row.actor, row.created_at])).toEqual([["registration.moved", ACTOR, AT], ["project.removed", ACTOR, LATER]]);
    });
  });
});

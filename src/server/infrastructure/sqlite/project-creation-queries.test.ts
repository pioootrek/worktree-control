import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_GODOT_WEB_CONFIG } from "@/shared/contracts/godot-web";
import type { KnowledgeProject } from "@/shared/contracts/knowledge";
import { KNOWLEDGE_PROJECT_ID_GRAMMAR } from "@/server/modules/identity";
import { resolveAppPaths } from "@/server/paths";
import { ownedFixtureDatabase, unmanagedFixtureDatabase } from "@/server/unmanaged-sqlite-fixture";
import { ExclusiveConnectionError } from "./exclusive-connection";
import { MAPPING_CLOCK_MAX, PROJECT_MAPPING_VERSION } from "./mapping-structure-migration";
import { SUPPORTED_SCHEMA_VERSION } from "./migration-registry";
import { initializeSchema } from "./migrations";
import {
  PROJECT_CATALOG_REGISTRATION_LIMIT, PROJECT_DIRECTORY_LIMIT, PROJECT_LIST_LIMIT, ProjectCatalogQueries, ProjectDirectoryQueries,
  type ProjectId, type RegistrationId,
} from "./project-directory-queries";
import {
  PROJECT_CREATION_MAPPING_VERSION, PROJECT_CREATION_PARENT_REGISTRATION_LIMIT, PROJECT_CREATION_PROJECT_LIMIT, PROJECT_CREATION_REGISTRATION_LIMIT,
  ProjectCreationQueries, type NewRegistration, type ProjectCreationRefusal,
} from "./project-creation-queries";
import { mapProject, type ProjectRow } from "./project-mapping";
import { inspectSchema } from "./schema-inspection";
import { SqliteStateStore } from "./sqlite-state-store";

/**
 * D3-3a storage: project creation with or without a registration and
 * attachment of a registration, over fresh databases at the supported schema
 * with the no-op fence observer (covered writes pass every trigger, and each
 * covered row still moves the checkpoint), and one real store under strict
 * admission for the port and the epoch fence. Synthetic IDs and paths only.
 */
const AT = "2026-12-21T00:00:00.000Z";
const LATER = "2026-12-21T01:00:00.000Z";
const ACTOR = "admin-account-1";

const fresh = () => {
  const database = unmanagedFixtureDatabase();
  initializeSchema(database, undefined, candidate => { inspectSchema(candidate, SUPPORTED_SCHEMA_VERSION); });
  database.pragma("foreign_keys = ON");
  return database;
};
const projectOf = (id: string, overrides: Partial<KnowledgeProject> = {}): KnowledgeProject =>
  ({ id, name: `Project ${id}`, status: "active", revision: 1, createdAt: AT, updatedAt: AT, ...overrides });
const registrationOf = (id: string, port: number, overrides: Partial<NewRegistration> = {}): NewRegistration => ({
  id, name: `Registration ${id}`, repositoryPath: `/synthetic/${id}`, selectedWorktreePath: `/synthetic/${id}-worktree`, port,
  launchPreset: "node", godotWeb: null, executable: "/usr/bin/node", args: ["server.js", "--port", String(port)], ...overrides,
});

const clock = (database: Database.Database) => database.prepare("SELECT value FROM project_mapping_clock WHERE singleton=1").pluck().get();
const epoch = (database: Database.Database) => database.prepare("SELECT epoch FROM security_checkpoint WHERE singleton=1").pluck().get();
const audits = (database: Database.Database) => (database.prepare("SELECT event_type,actor,details_json,created_at FROM controller_audit_events ORDER BY id").all() as
  Array<{ event_type: string; actor: string; details_json: string; created_at: string }>).map(row => ({ ...row, details_json: JSON.parse(row.details_json) as unknown }));
/** Every table a user grant, role, delegation, membership or runtime link could land in. */
const AUTHORITY_TABLES = ["account_grants", "knowledge_project_grants", "knowledge_role_bindings", "runtime_delegations",
  "runtime_human_memberships", "remote_principal_project_grants", "knowledge_project_runtime_links"] as const;
const authority = (database: Database.Database) =>
  Object.fromEntries(AUTHORITY_TABLES.map(table => [table, database.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]));
const snapshot = (database: Database.Database) => ({
  projects: database.prepare("SELECT * FROM knowledge_projects ORDER BY id").all(),
  registrations: database.prepare("SELECT * FROM projects ORDER BY id").all(),
  controllerAudits: database.prepare("SELECT * FROM controller_audit_events ORDER BY id").all(),
  registrationAudits: database.prepare("SELECT * FROM audit_events ORDER BY id").all(),
  journal: database.prepare("SELECT * FROM project_mapping_journal ORDER BY sequence").all(),
  clock: clock(database), epoch: epoch(database), authority: authority(database),
});
const registrationRow = (database: Database.Database, id: string) => database.prepare("SELECT * FROM projects WHERE id=?").get(id) as ProjectRow & Record<string, unknown>;
const conflict = (code: ProjectCreationRefusal) => expect.objectContaining({ name: "ProjectCreationConflict", code });

/** Raw rows as another writer or a legacy path left them, through every table trigger. */
const rawProjects = (database: Database.Database, count: number, prefix = "raw-project") => {
  const insert = database.prepare("INSERT INTO knowledge_projects(id,name,status,revision,created_at,updated_at) VALUES(?,?,'active',1,?,?)");
  database.transaction(() => { for (let index = 0; index < count; index++) insert.run(`${prefix}-${index}`, `Raw ${index}`, AT, AT); })();
};
const rawRegistrations = (database: Database.Database, count: number, parent: string | null, offset = 0) => {
  const insert = database.prepare(`INSERT INTO projects(id,name,repository_path,port,launch_preset,executable,args_json,healthcheck_path,startup_timeout_ms,created_at,updated_at,parent_project_id)
    VALUES(?,?,?,?,'node','node','[]','/',45000,?,?,?)`);
  database.transaction(() => {
    for (let index = offset; index < offset + count; index++) insert.run(`raw-registration-${index}`, `Raw ${index}`, `/raw/${index}`, 20000 + index, AT, AT, parent);
  })();
};

function world() {
  const database = fresh();
  return { database, writer: new ProjectCreationQueries(database) };
}

describe("project creation storage: create", () => {
  it("pins its gate and limits to the step and to the bounds the project and registration readers refuse past", () => {
    expect(PROJECT_CREATION_MAPPING_VERSION).toBe(PROJECT_MAPPING_VERSION);
    expect(PROJECT_CREATION_PROJECT_LIMIT).toBe(PROJECT_LIST_LIMIT);
    expect(PROJECT_CREATION_PARENT_REGISTRATION_LIMIT).toBe(PROJECT_DIRECTORY_LIMIT);
    expect(PROJECT_CREATION_REGISTRATION_LIMIT).toBe(PROJECT_CATALOG_REGISTRATION_LIMIT);
    // The writer's ID grammar is the project ID grammar: its boundary cases pass and fail together.
    const { database, writer } = world();
    try {
      for (const candidate of ["a", "A".repeat(160), "a._:-9"]) {
        expect(KNOWLEDGE_PROJECT_ID_GRAMMAR.test(candidate)).toBe(true);
        expect(writer.preflightCreate(projectOf(candidate, { name: "Boundary" }), null)).toBeNull();
      }
      for (const candidate of ["", "-a", ".a", "A".repeat(161), "a b", "a/b", "ą"]) {
        expect(KNOWLEDGE_PROJECT_ID_GRAMMAR.test(candidate)).toBe(false);
        expect(() => writer.preflightCreate(projectOf(candidate, { name: "Boundary" }), null)).toThrow(TypeError);
      }
    } finally { database.close(); }
  });

  it("creates a project alone at revision 1, active, with one audit row as the actor, no clock advance and no authority", () => {
    const { database, writer } = world();
    try {
      const before = snapshot(database);
      expect(writer.preflightCreate(projectOf("alpha"), null)).toBeNull();
      expect(snapshot(database)).toEqual(before);
      expect(writer.create(projectOf("alpha", { name: "Alpha" }), null, ACTOR)).toBeNull();
      expect(database.prepare("SELECT * FROM knowledge_projects").all()).toEqual([
        { id: "alpha", name: "Alpha", status: "active", revision: 1, created_at: AT, updated_at: AT },
      ]);
      expect(audits(database)).toEqual([{
        event_type: "project.created", actor: ACTOR, created_at: AT,
        details_json: { projectId: "alpha", revision: 1, status: "active", registration: null },
      }]);
      const after = snapshot(database);
      expect(after.registrations).toEqual([]);
      expect(after.registrationAudits).toEqual([]);
      expect(after.journal).toEqual([]);
      expect(after.clock).toBe(before.clock);
      expect(after.authority).toEqual(before.authority);
      expect(new ProjectDirectoryQueries(database).project("alpha" as ProjectId)).toEqual({ id: "alpha", status: "active" });
    } finally { database.close(); }
  });

  it("creates the project and its registration in one transaction: parent set at insert, stamped by the clock, selected worktree and final launch stored", () => {
    const { database, writer } = world();
    try {
      const before = snapshot(database);
      const registration = registrationOf("reg-1", 4100);
      const version = writer.create(projectOf("alpha"), registration, ACTOR);
      expect(version).toBe((before.clock as number) + 1);
      expect(clock(database)).toBe(version);
      const row = registrationRow(database, "reg-1");
      expect(row).toMatchObject({
        id: "reg-1", name: "Registration reg-1", repository_path: "/synthetic/reg-1", port: 4100, launch_preset: "node",
        executable: "/usr/bin/node", args_json: JSON.stringify(["server.js", "--port", "4100"]), selected_worktree_path: "/synthetic/reg-1-worktree",
        godot_web_json: null, tls_mode: "off", tls_key_path: null, tls_cert_path: null, tls_ca_path: null, environment_json: "{}",
        healthcheck_path: "/", startup_timeout_ms: 45000, configuration_revision: 0, created_at: AT, updated_at: AT,
        parent_project_id: "alpha", incarnation: version, mapping_version: version,
      });
      expect(mapProject(row)).toMatchObject({ id: "reg-1", selectedWorktreePath: "/synthetic/reg-1-worktree", args: ["server.js", "--port", "4100"], godotWeb: null });

      // The mapping resolves through both readers the operations adapters use.
      expect(new ProjectDirectoryQueries(database).registration("reg-1" as RegistrationId))
        .toEqual({ id: "reg-1", projectId: "alpha", incarnation: version, mappingVersion: version });
      expect(new ProjectDirectoryQueries(database).projectRegistrations("alpha" as ProjectId).map(entry => entry.id)).toEqual(["reg-1"]);
      expect(new ProjectCatalogQueries(database).registrations(AT, "alpha")).toEqual([expect.objectContaining({
        id: "reg-1", projectId: "alpha", mappingVersion: version, port: 4100, selectedWorktreePath: "/synthetic/reg-1-worktree", claim: null,
      })]);

      expect(audits(database)).toEqual([{
        event_type: "project.created", actor: ACTOR, created_at: AT,
        details_json: { projectId: "alpha", revision: 1, status: "active",
          registration: { registrationId: "reg-1", repositoryPath: "/synthetic/reg-1", port: 4100, launchPreset: "node", mappingVersion: version } },
      }]);
      // The audit names no launch command or argument; the registration has no audit row of its own.
      const audit = JSON.stringify(snapshot(database).controllerAudits);
      for (const forbidden of ["server.js", "/usr/bin/node", "reg-1-worktree"]) expect(audit).not.toContain(forbidden);
      const after = snapshot(database);
      expect(after.registrationAudits).toEqual([]);
      expect(after.journal).toEqual([]);
      expect(after.authority).toEqual(before.authority);
    } finally { database.close(); }
  });

  it("stores a Godot Web registration exactly when its preset is godot-web and reads it back", () => {
    const { database, writer } = world();
    try {
      writer.create(projectOf("alpha"), registrationOf("reg-godot", 4100, { launchPreset: "godot-web", godotWeb: DEFAULT_GODOT_WEB_CONFIG }), ACTOR);
      expect(mapProject(registrationRow(database, "reg-godot"))).toMatchObject({ launchPreset: "godot-web", godotWeb: DEFAULT_GODOT_WEB_CONFIG });
      const before = snapshot(database);
      expect(() => writer.create(projectOf("beta"), registrationOf("reg-2", 4101, { launchPreset: "godot-web" }), ACTOR)).toThrow(TypeError);
      expect(() => writer.create(projectOf("beta"), registrationOf("reg-2", 4101, { godotWeb: DEFAULT_GODOT_WEB_CONFIG }), ACTOR)).toThrow(TypeError);
      expect(snapshot(database)).toEqual(before);
    } finally { database.close(); }
  });

  it("stores the none preset with the resolver's empty command, on create and on attach, and reads it back", () => {
    const { database, writer } = world();
    try {
      const none = (id: string, port: number) => registrationOf(id, port, { launchPreset: "none", executable: "", args: [] });
      expect(writer.preflightCreate(projectOf("alpha"), none("reg-none-1", 4100))).toBeNull();
      const created = writer.create(projectOf("alpha"), none("reg-none-1", 4100), ACTOR);
      expect(writer.preflightAttach("alpha", none("reg-none-2", 4101))).toBeNull();
      const attached = writer.attach("alpha", none("reg-none-2", 4101), ACTOR, LATER);
      expect(attached).toBe(created! + 1);
      for (const [id, port, version] of [["reg-none-1", 4100, created], ["reg-none-2", 4101, attached]] as const) {
        const row = registrationRow(database, id);
        expect(row).toMatchObject({ launch_preset: "none", executable: "", args_json: "[]", godot_web_json: null, port, parent_project_id: "alpha", mapping_version: version });
        expect(mapProject(row)).toMatchObject({ id, launchPreset: "none", executable: "", args: [], godotWeb: null, port });
      }
      expect(audits(database).map(row => (row.details_json as { registration: { launchPreset: string } }).registration.launchPreset)).toEqual(["none", "none"]);
    } finally { database.close(); }
  });

  it("guards the command per preset: none takes no command, a managed preset a nonempty executable, and auto is never stored", () => {
    const { database, writer } = world();
    try {
      writer.create(projectOf("alpha"), null, ACTOR);
      const before = snapshot(database);
      for (const registration of [
        registrationOf("reg-1", 4100, { launchPreset: "none", executable: "/usr/bin/node", args: [] }),
        registrationOf("reg-1", 4100, { launchPreset: "none", executable: "", args: ["server.js"] }),
        registrationOf("reg-1", 4100, { launchPreset: "none", executable: "", args: [""] }),
        registrationOf("reg-1", 4100, { launchPreset: "none", executable: " ", args: [] }),
        registrationOf("reg-1", 4100, { launchPreset: "none", executable: "", args: [], godotWeb: DEFAULT_GODOT_WEB_CONFIG }),
        registrationOf("reg-1", 4100, { launchPreset: "none", executable: null as unknown as string, args: [] }),
        registrationOf("reg-1", 4100, { launchPreset: "node", executable: "", args: [] }),
        registrationOf("reg-1", 4100, { launchPreset: "django", executable: "", args: ["manage.py"] }),
        registrationOf("reg-1", 4100, { launchPreset: "godot-web", godotWeb: DEFAULT_GODOT_WEB_CONFIG, executable: "" }),
        registrationOf("reg-1", 4100, { launchPreset: "auto" as NewRegistration["launchPreset"] }),
      ]) {
        expect(() => writer.preflightCreate(projectOf("beta"), registration)).toThrow(TypeError);
        expect(() => writer.create(projectOf("beta"), registration, ACTOR)).toThrow(TypeError);
        expect(() => writer.preflightAttach("alpha", registration)).toThrow(TypeError);
        expect(() => writer.attach("alpha", registration, ACTOR, LATER)).toThrow(TypeError);
      }
      expect(snapshot(database)).toEqual(before);
      // Every managed preset with a nonempty executable is accepted, empty arguments included.
      for (const [index, preset] of (["node", "django"] as const).entries()) {
        expect(writer.attach("alpha", registrationOf(`reg-${preset}`, 4200 + index, { launchPreset: preset, executable: "python3", args: [] }), ACTOR, LATER)).toBeGreaterThan(0);
      }
      expect(writer.attach("alpha", registrationOf("reg-godot", 4300, { launchPreset: "godot-web", godotWeb: DEFAULT_GODOT_WEB_CONFIG }), ACTOR, LATER)).toBeGreaterThan(0);
    } finally { database.close(); }
  });

  it("bounds a registration name at 80 code units, the registration input bound, and a project name at 120", () => {
    const { database, writer } = world();
    try {
      writer.create(projectOf("alpha"), null, ACTOR);
      const before = snapshot(database);
      for (const name of ["n".repeat(81), "ż".repeat(81), " padded", ""]) {
        const registration = registrationOf("reg-1", 4100, { name });
        expect(() => writer.preflightCreate(projectOf("beta"), registration)).toThrow(TypeError);
        expect(() => writer.create(projectOf("beta"), registration, ACTOR)).toThrow(TypeError);
        expect(() => writer.preflightAttach("alpha", registration)).toThrow(TypeError);
        expect(() => writer.attach("alpha", registration, ACTOR, LATER)).toThrow(TypeError);
      }
      expect(snapshot(database)).toEqual(before);
      // The project and its first registration share one name of at most 80; a project alone takes 120.
      const shared = "n".repeat(80);
      writer.create(projectOf("beta", { name: shared }), registrationOf("reg-1", 4100, { name: shared }), ACTOR);
      expect(registrationRow(database, "reg-1").name).toBe(shared);
      writer.attach("alpha", registrationOf("reg-2", 4101, { name: "ż".repeat(80) }), ACTOR, LATER);
      expect(registrationRow(database, "reg-2").name).toBe("ż".repeat(80));
      expect(writer.create(projectOf("gamma", { name: "n".repeat(120) }), null, ACTOR)).toBeNull();
    } finally { database.close(); }
  });

  it("refuses malformed input before its transaction and writes nothing", () => {
    const { database, writer } = world();
    try {
      const before = snapshot(database);
      for (const project of [
        projectOf("alpha", { revision: 2 }), projectOf("alpha", { status: "archived" }), projectOf("alpha", { updatedAt: LATER }),
        projectOf("alpha", { createdAt: "2026-12-21T00:00:00Z", updatedAt: "2026-12-21T00:00:00Z" }), projectOf("alpha", { name: " padded" }),
        projectOf("alpha", { name: "" }), projectOf("alpha", { name: "n".repeat(121) }),
      ]) expect(() => writer.create(project, null, ACTOR)).toThrow(TypeError);
      for (const registration of [
        registrationOf("reg-1", 80), registrationOf("reg-1", 65536), registrationOf("reg-1", 4100.5),
        registrationOf("reg-1", 4100, { repositoryPath: "relative/path" }), registrationOf("reg-1", 4100, { repositoryPath: "/synthetic/trailing/" }),
        registrationOf("reg-1", 4100, { repositoryPath: "/synthetic/../escape" }), registrationOf("reg-1", 4100, { selectedWorktreePath: "/synthetic/./tree" }),
        registrationOf("reg-1", 4100, { launchPreset: "unknown" as NewRegistration["launchPreset"] }), registrationOf("reg-1", 4100, { executable: "" }),
        registrationOf("reg-1", 4100, { args: ["bad\0argument"] }), registrationOf("-reg", 4100),
      ]) expect(() => writer.create(projectOf("alpha"), registration, ACTOR)).toThrow(TypeError);
      expect(() => writer.create(projectOf("alpha"), null, "")).toThrow(TypeError);
      expect(() => writer.attach("alpha", registrationOf("reg-1", 4100), ACTOR, "not an instant")).toThrow(TypeError);
      expect(snapshot(database)).toEqual(before);
    } finally { database.close(); }
  });

  it("never upserts: an ID held by any project, registration or remote identity is refused in the preflight and the write", () => {
    const { database, writer } = world();
    try {
      writer.create(projectOf("alpha"), registrationOf("reg-1", 4100), ACTOR);
      database.prepare("INSERT INTO remote_project_identities(id,name,source_remote,status) VALUES('remote-1','Remote','git@example.invalid:x.git','active')").run();
      const before = snapshot(database);
      const cases: Array<[KnowledgeProject, NewRegistration | null, ProjectCreationRefusal]> = [
        // A changed name and a later instant would be an update; the stored row stays as it was.
        [projectOf("alpha", { name: "Renamed", createdAt: LATER, updatedAt: LATER }), null, "project_exists"],
        [projectOf("reg-1"), null, "project_exists"],
        [projectOf("remote-1"), null, "project_exists"],
        [projectOf("beta"), registrationOf("alpha", 4200), "registration_exists"],
        [projectOf("beta"), registrationOf("reg-1", 4200, { repositoryPath: "/synthetic/other" }), "registration_exists"],
        [projectOf("beta"), registrationOf("remote-1", 4200), "registration_exists"],
        [projectOf("beta"), registrationOf("beta", 4200), "registration_exists"],
      ];
      for (const [project, registration, code] of cases) {
        expect(writer.preflightCreate(project, registration)).toBe(code);
        expect(() => writer.create(project, registration, ACTOR)).toThrowError(conflict(code));
      }
      for (const id of ["alpha", "reg-1", "remote-1"]) {
        expect(writer.preflightAttach("alpha", registrationOf(id, 4200))).toBe("registration_exists");
        expect(() => writer.attach("alpha", registrationOf(id, 4200), ACTOR, LATER)).toThrowError(conflict("registration_exists"));
      }
      expect(snapshot(database)).toEqual(before);
    } finally { database.close(); }
  });

  it("refuses a stored repository path or port, a parentless legacy registration's included, and accepts free ones", () => {
    const { database, writer } = world();
    try {
      writer.create(projectOf("alpha"), registrationOf("reg-1", 4100), ACTOR);
      rawRegistrations(database, 1, null);
      const before = snapshot(database);
      const cases: Array<[NewRegistration, ProjectCreationRefusal]> = [
        [registrationOf("reg-2", 4200, { repositoryPath: "/synthetic/reg-1" }), "repository_registered"],
        [registrationOf("reg-2", 4200, { repositoryPath: "/raw/0" }), "repository_registered"],
        [registrationOf("reg-2", 4100), "port_registered"],
        [registrationOf("reg-2", 20000), "port_registered"],
        // The repository is checked first.
        [registrationOf("reg-2", 4100, { repositoryPath: "/synthetic/reg-1" }), "repository_registered"],
      ];
      for (const [registration, code] of cases) {
        expect(writer.preflightCreate(projectOf("beta"), registration)).toBe(code);
        expect(() => writer.create(projectOf("beta"), registration, ACTOR)).toThrowError(conflict(code));
        expect(writer.preflightAttach("alpha", registration)).toBe(code);
        expect(() => writer.attach("alpha", registration, ACTOR, LATER)).toThrowError(conflict(code));
      }
      expect(snapshot(database)).toEqual(before);
      // Paths are compared exactly as stored, never by prefix.
      expect(writer.preflightCreate(projectOf("beta"), registrationOf("reg-2", 4200, { repositoryPath: "/synthetic/reg-1/nested" }))).toBeNull();
      expect(writer.create(projectOf("beta"), registrationOf("reg-2", 4200, { repositoryPath: "/synthetic/reg-1/nested" }), ACTOR)).toBe((before.clock as number) + 1);
    } finally { database.close(); }
  });

  it("rechecks inside the write: a conflicting write after the preflight makes the write refuse and write nothing", () => {
    const { database, writer } = world();
    try {
      writer.create(projectOf("alpha"), null, ACTOR);
      const port = registrationOf("reg-1", 4100), project = projectOf("beta");
      expect(writer.preflightCreate(project, port)).toBeNull();
      expect(writer.preflightAttach("alpha", port)).toBeNull();
      // Another writer takes the port between the preflight and the write.
      database.prepare(`INSERT INTO projects(id,name,repository_path,port,launch_preset,executable,args_json,healthcheck_path,startup_timeout_ms,created_at,updated_at)
        VALUES('legacy','Legacy','/legacy',4100,'node','node','[]','/',45000,?,?)`).run(AT, AT);
      let before = snapshot(database);
      expect(() => writer.create(project, port, ACTOR)).toThrowError(conflict("port_registered"));
      expect(() => writer.attach("alpha", port, ACTOR, LATER)).toThrowError(conflict("port_registered"));
      expect(snapshot(database)).toEqual(before);

      // The parent is archived between the preflight and the attach.
      const free = registrationOf("reg-2", 4200);
      expect(writer.preflightAttach("alpha", free)).toBeNull();
      database.prepare("UPDATE knowledge_projects SET status='archived',revision=2,updated_at=? WHERE id='alpha'").run(LATER);
      before = snapshot(database);
      expect(writer.preflightAttach("alpha", free)).toBe("project_archived");
      expect(() => writer.attach("alpha", free, ACTOR, LATER)).toThrowError(conflict("project_archived"));
      expect(snapshot(database)).toEqual(before);
    } finally { database.close(); }
  });

  it("rolls back the project, the registration, the audit, the clock and the fence checkpoint when the transaction fails after its inserts", () => {
    const { database, writer } = world();
    try {
      writer.create(projectOf("alpha"), null, ACTOR);
      const before = snapshot(database);
      // The audit is the last statement of both writes; this connection-only trigger fails it.
      database.exec("CREATE TEMP TRIGGER synthetic_audit_failure BEFORE INSERT ON controller_audit_events BEGIN SELECT RAISE(ABORT,'synthetic audit failure'); END");
      expect(() => writer.create(projectOf("beta"), registrationOf("reg-1", 4100), ACTOR)).toThrow("synthetic audit failure");
      expect(snapshot(database)).toEqual(before);
      expect(() => writer.attach("alpha", registrationOf("reg-1", 4100), ACTOR, LATER)).toThrow("synthetic audit failure");
      expect(snapshot(database)).toEqual(before);
      expect(database.inTransaction).toBe(false);
      database.exec("DROP TRIGGER temp.synthetic_audit_failure");
      // Neither failed write advanced the clock: the next stamp is the next value.
      expect(writer.attach("alpha", registrationOf("reg-1", 4100), ACTOR, LATER)).toBe((before.clock as number) + 1);
      expect(audits(database).map(row => [row.event_type, row.created_at])).toEqual([["project.created", AT], ["registration.attached", LATER]]);
    } finally { database.close(); }
  });
});

describe("project creation storage: attach", () => {
  it("attaches a registration to an existing active project and refuses a missing or archived parent", () => {
    const { database, writer } = world();
    try {
      writer.create(projectOf("alpha"), registrationOf("reg-1", 4100), ACTOR);
      const before = snapshot(database);
      const version = writer.attach("alpha", registrationOf("reg-2", 4101), ACTOR, LATER);
      expect(version).toBe((before.clock as number) + 1);
      expect(registrationRow(database, "reg-2")).toMatchObject({ parent_project_id: "alpha", incarnation: version, mapping_version: version, created_at: LATER, updated_at: LATER });
      // The project itself is unchanged: attaching is not a project revision.
      expect(snapshot(database).projects).toEqual(before.projects);
      expect(new ProjectDirectoryQueries(database).projectRegistrations("alpha" as ProjectId).map(entry => entry.id)).toEqual(["reg-1", "reg-2"]);
      expect(audits(database).at(-1)).toEqual({
        event_type: "registration.attached", actor: ACTOR, created_at: LATER,
        details_json: { projectId: "alpha", registration: { registrationId: "reg-2", repositoryPath: "/synthetic/reg-2", port: 4101, launchPreset: "node", mappingVersion: version } },
      });
      expect(snapshot(database).authority).toEqual(before.authority);

      const missing = snapshot(database);
      expect(writer.preflightAttach("absent", registrationOf("reg-3", 4102))).toBe("project_not_found");
      expect(() => writer.attach("absent", registrationOf("reg-3", 4102), ACTOR, LATER)).toThrowError(conflict("project_not_found"));
      database.prepare("UPDATE knowledge_projects SET status='archived',revision=2,updated_at=? WHERE id='alpha'").run(LATER);
      const archived = snapshot(database);
      expect(writer.preflightAttach("alpha", registrationOf("reg-3", 4102))).toBe("project_archived");
      expect(() => writer.attach("alpha", registrationOf("reg-3", 4102), ACTOR, LATER)).toThrowError(conflict("project_archived"));
      expect(snapshot(database)).toEqual(archived);
      expect(archived.registrations).toEqual(missing.registrations);
    } finally { database.close(); }
  });
});

describe("project creation storage: limits and inventory", () => {
  it("refuses the project past the listing bound, archived projects counted, and the listing still reads at the bound", () => {
    const { database, writer } = world();
    try {
      rawProjects(database, PROJECT_CREATION_PROJECT_LIMIT - 1);
      database.prepare("UPDATE knowledge_projects SET status='archived',revision=2 WHERE id='raw-project-0'").run();
      expect(writer.create(projectOf("last"), null, ACTOR)).toBeNull();
      expect(new ProjectDirectoryQueries(database).projects()).toHaveLength(PROJECT_LIST_LIMIT);
      const before = snapshot(database);
      expect(writer.preflightCreate(projectOf("over"), null)).toBe("project_limit");
      expect(() => writer.create(projectOf("over"), registrationOf("reg-1", 4100), ACTOR)).toThrowError(conflict("project_limit"));
      expect(snapshot(database)).toEqual(before);
      // Attaching to an existing project is not bounded by the project count.
      expect(writer.attach("last", registrationOf("reg-1", 4100), ACTOR, LATER)).toBeGreaterThan(0);
    } finally { database.close(); }
  });

  it("refuses a registration past one project's listing bound and leaves other projects free", () => {
    const { database, writer } = world();
    try {
      writer.create(projectOf("alpha"), null, ACTOR);
      writer.create(projectOf("beta"), null, ACTOR);
      rawRegistrations(database, PROJECT_CREATION_PARENT_REGISTRATION_LIMIT - 1, "alpha");
      expect(writer.attach("alpha", registrationOf("reg-last", 4100), ACTOR, LATER)).toBeGreaterThan(0);
      expect(new ProjectDirectoryQueries(database).projectRegistrations("alpha" as ProjectId)).toHaveLength(PROJECT_DIRECTORY_LIMIT);
      const before = snapshot(database);
      expect(writer.preflightAttach("alpha", registrationOf("reg-over", 4101))).toBe("project_registration_limit");
      expect(() => writer.attach("alpha", registrationOf("reg-over", 4101), ACTOR, LATER)).toThrowError(conflict("project_registration_limit"));
      expect(snapshot(database)).toEqual(before);
      expect(writer.attach("beta", registrationOf("reg-over", 4101), ACTOR, LATER)).toBeGreaterThan(0);
    } finally { database.close(); }
  });

  it("refuses a registration past the catalog bound, parentless ones counted, and the inventory is complete to the bound and refuses past it", () => {
    const { database, writer } = world();
    try {
      writer.create(projectOf("alpha"), null, ACTOR);
      rawRegistrations(database, PROJECT_CREATION_REGISTRATION_LIMIT - 1, null);
      expect(writer.create(projectOf("beta"), registrationOf("reg-last", 4100), ACTOR)).toBeGreaterThan(0);
      expect(new ProjectCatalogQueries(database).registrations(AT)).toHaveLength(PROJECT_CATALOG_REGISTRATION_LIMIT);

      const inventory = writer.inventory();
      expect(inventory).toHaveLength(PROJECT_CREATION_REGISTRATION_LIMIT);
      expect(inventory[0]).toEqual({ port: 4100, repositoryPath: "/synthetic/reg-last" });
      expect(inventory[1]).toEqual({ port: 20000, repositoryPath: "/raw/0" });
      expect(inventory.map(entry => entry.port)).toEqual([...inventory.map(entry => entry.port)].sort((a, b) => a - b));
      expect(Object.isFrozen(inventory) && Object.isFrozen(inventory[0])).toBe(true);

      const before = snapshot(database);
      expect(writer.preflightCreate(projectOf("gamma"), registrationOf("reg-over", 4101))).toBe("registration_limit");
      expect(() => writer.create(projectOf("gamma"), registrationOf("reg-over", 4101), ACTOR)).toThrowError(conflict("registration_limit"));
      expect(writer.preflightAttach("alpha", registrationOf("reg-over", 4101))).toBe("registration_limit");
      expect(() => writer.attach("alpha", registrationOf("reg-over", 4101), ACTOR, LATER)).toThrowError(conflict("registration_limit"));
      expect(snapshot(database)).toEqual(before);
      // A project alone is still allowed.
      expect(writer.create(projectOf("gamma"), null, ACTOR)).toBeNull();

      // A row written past the bound by another path makes the inventory refuse instead of truncating.
      rawRegistrations(database, 1, null, PROJECT_CREATION_REGISTRATION_LIMIT);
      expect(() => writer.inventory()).toThrow("Registration inventory exceeds its limit.");
    } finally { database.close(); }
  });
});

describe("project creation storage: the mapping clock", () => {
  const setClock = (database: Database.Database, value: number) =>
    database.prepare("UPDATE project_mapping_clock SET value=? WHERE singleton=1").run(value);

  it("issues the clock's last stamp on create and on attach, then refuses every registration write as exhausted and writes nothing", () => {
    for (const write of ["create", "attach"] as const) {
      const { database, writer } = world();
      try {
        writer.create(projectOf("alpha"), null, ACTOR);
        setClock(database, MAPPING_CLOCK_MAX - 1);
        const last = registrationOf("reg-last", 4100);
        expect(write === "create" ? writer.preflightCreate(projectOf("beta"), last) : writer.preflightAttach("alpha", last)).toBeNull();
        const version = write === "create" ? writer.create(projectOf("beta"), last, ACTOR) : writer.attach("alpha", last, ACTOR, LATER);
        expect(version).toBe(MAPPING_CLOCK_MAX);
        expect(clock(database)).toBe(MAPPING_CLOCK_MAX);
        expect(registrationRow(database, "reg-last")).toMatchObject({ incarnation: MAPPING_CLOCK_MAX, mapping_version: MAPPING_CLOCK_MAX });
        expect(new ProjectDirectoryQueries(database).registration("reg-last" as RegistrationId))
          .toEqual({ id: "reg-last", projectId: write === "create" ? "beta" : "alpha", incarnation: MAPPING_CLOCK_MAX, mappingVersion: MAPPING_CLOCK_MAX });

        const before = snapshot(database);
        const over = registrationOf("reg-over", 4101);
        expect(writer.preflightCreate(projectOf("gamma"), over)).toBe("mapping_clock_exhausted");
        expect(() => writer.create(projectOf("gamma"), over, ACTOR)).toThrowError(conflict("mapping_clock_exhausted"));
        expect(writer.preflightAttach("alpha", over)).toBe("mapping_clock_exhausted");
        expect(() => writer.attach("alpha", over, ACTOR, LATER)).toThrowError(conflict("mapping_clock_exhausted"));
        // The step's own stamp trigger refuses at the same value: the bound is the step's.
        expect(() => rawRegistrations(database, 1, null)).toThrow("project mapping clock exhausted");
        expect(snapshot(database)).toEqual(before);
        expect(database.inTransaction).toBe(false);

        // ID and parent refusals still come first; the registration count, path and port after.
        expect(writer.preflightCreate(projectOf("alpha"), over)).toBe("project_exists");
        expect(writer.preflightCreate(projectOf("gamma"), registrationOf("reg-last", 4101))).toBe("registration_exists");
        expect(writer.preflightAttach("absent", over)).toBe("project_not_found");
        expect(writer.preflightAttach("alpha", registrationOf("reg-over", 4100, { repositoryPath: "/synthetic/reg-last" }))).toBe("mapping_clock_exhausted");

        // A project alone does not touch the clock and stays allowed.
        expect(writer.preflightCreate(projectOf("gamma"), null)).toBeNull();
        expect(writer.create(projectOf("gamma"), null, ACTOR)).toBeNull();
        expect(clock(database)).toBe(MAPPING_CLOCK_MAX);
        expect(snapshot(database).registrations).toEqual(before.registrations);
      } finally { database.close(); }
    }
  });

  it("treats a missing or malformed clock as a fault, not a refusal, and writes nothing", () => {
    const corruptions: Array<[string, string]> = [
      ["a missing row", "DROP TRIGGER project_mapping_clock_delete; DELETE FROM project_mapping_clock"],
      ["a real value", "DROP TRIGGER project_mapping_clock_advance; PRAGMA ignore_check_constraints=ON; UPDATE project_mapping_clock SET value=1.5; PRAGMA ignore_check_constraints=OFF"],
      ["a text value", "DROP TRIGGER project_mapping_clock_advance; PRAGMA ignore_check_constraints=ON; UPDATE project_mapping_clock SET value='x'; PRAGMA ignore_check_constraints=OFF"],
      ["a negative value", "DROP TRIGGER project_mapping_clock_advance; PRAGMA ignore_check_constraints=ON; UPDATE project_mapping_clock SET value=-1; PRAGMA ignore_check_constraints=OFF"],
    ];
    for (const [label, sql] of corruptions) {
      const { database, writer } = world();
      try {
        writer.create(projectOf("alpha"), null, ACTOR);
        database.exec(sql);
        const before = snapshot(database);
        const registration = registrationOf("reg-1", 4100);
        for (const attempt of [
          () => writer.preflightCreate(projectOf("beta"), registration), () => writer.create(projectOf("beta"), registration, ACTOR),
          () => writer.preflightAttach("alpha", registration), () => writer.attach("alpha", registration, ACTOR, LATER),
        ]) {
          let thrown: unknown;
          try { attempt(); } catch (error) { thrown = error; }
          expect(thrown, label).toBeInstanceOf(Error);
          expect(thrown, label).not.toBeInstanceOf(TypeError);
          expect((thrown as Error).name, label).not.toBe("ProjectCreationConflict");
          expect((thrown as Error).message, label).toBe("Malformed stored mapping clock.");
        }
        expect(snapshot(database), label).toEqual(before);
        expect(database.inTransaction, label).toBe(false);
        // A project alone never reads the clock.
        expect(writer.preflightCreate(projectOf("beta"), null), label).toBeNull();
      } finally { database.close(); }
    }
  });
});

/** Product variables that would otherwise choose directories or credentials from the caller's environment. */
const PRODUCT_VARIABLES = ["DATA_DIR", "STATE_DIR", "TOKEN", "OWNER_TOKEN", "KNOWLEDGE_TOKEN"]
  .flatMap(name => [`WORKTREE_CONTROL_${name}`, `WORKTREE_SWITCHER_${name}`]);
describe("project creation storage: the store port under strict admission", () => {
  const roots: string[] = [];
  const stores: SqliteStateStore[] = [];
  beforeEach(() => { for (const name of PRODUCT_VARIABLES) vi.stubEnv(name, undefined); });
  afterEach(() => {
    for (const store of stores.splice(0)) { try { store.close(); } catch { /* already closed */ } }
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it("creates and attaches through store.projectCreationWriter(), moving the epoch fence only for actual writes", async () => {
    const root = mkdtempSync(join(tmpdir(), "project-creation-store-")); roots.push(root);
    const path = resolveAppPaths(join(root, "data"), join(root, "data", "state"), { environment: {}, homeDirectory: root }).databasePath;
    const store = new SqliteStateStore(path, undefined, { admission: "strict" }); stores.push(store);
    const database = ownedFixtureDatabase(store), port = store.projectCreationWriter(), directory = store.projectDirectoryReader();

    // Outside an admitted phase the port refuses before reading or writing.
    expect(() => port.inventory()).toThrow(ExclusiveConnectionError);
    expect(() => port.preflightCreate(projectOf("alpha"), null)).toThrow(ExclusiveConnectionError);
    expect(() => port.create(projectOf("alpha"), null, ACTOR)).toThrow(ExclusiveConnectionError);
    expect(() => port.attach("alpha", registrationOf("reg-1", 4100), ACTOR, LATER)).toThrow(ExclusiveConnectionError);

    await store.admission.run(() => {
      const authorityBefore = authority(database);
      let mark = epoch(database);
      expect(port.inventory()).toEqual([]);
      expect(port.preflightCreate(projectOf("alpha"), registrationOf("reg-1", 4100))).toBeNull();
      expect(epoch(database)).toBe(mark);

      const version = port.create(projectOf("alpha"), registrationOf("reg-1", 4100), ACTOR);
      expect(epoch(database)).not.toBe(mark);
      expect(directory.registration("reg-1")).toEqual({ id: "reg-1", projectId: "alpha", incarnation: version, mappingVersion: version });
      expect(directory.project("alpha")).toEqual({ id: "alpha", status: "active" });
      expect(store.getProject("reg-1")).toMatchObject({ selectedWorktreePath: "/synthetic/reg-1-worktree", executable: "/usr/bin/node", port: 4100 });
      expect(store.getKnowledgeProject("alpha")).toEqual(projectOf("alpha"));
      expect(port.inventory()).toEqual([{ port: 4100, repositoryPath: "/synthetic/reg-1" }]);

      // Refusals leave the fence where it was.
      mark = epoch(database);
      expect(port.preflightCreate(projectOf("alpha"), null)).toBe("project_exists");
      expect(() => port.create(projectOf("alpha"), null, ACTOR)).toThrowError(conflict("project_exists"));
      expect(() => port.attach("alpha", registrationOf("reg-2", 4100), ACTOR, LATER)).toThrowError(conflict("port_registered"));
      expect(epoch(database)).toBe(mark);

      const attached = port.attach("alpha", registrationOf("reg-2", 4101), ACTOR, LATER);
      expect(attached).toBe(version! + 1);
      expect(epoch(database)).not.toBe(mark);
      expect(directory.registration("reg-2")).toEqual({ id: "reg-2", projectId: "alpha", incarnation: attached, mappingVersion: attached });
      expect(store.projectCatalogReader().registrations(LATER, "alpha").map(row => row.id)).toEqual(["reg-1", "reg-2"]);
      expect(audits(database).filter(row => row.event_type === "project.created" || row.event_type === "registration.attached").map(row => [row.event_type, row.actor]))
        .toEqual([["project.created", ACTOR], ["registration.attached", ACTOR]]);
      // No grant, role, delegation, membership or runtime link was written for anyone.
      expect(authority(database)).toEqual(authorityBefore);
    });
  });
});

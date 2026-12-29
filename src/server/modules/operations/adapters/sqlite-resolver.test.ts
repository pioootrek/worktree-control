import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, relative, sep } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { ownedFixtureDatabase, unmanagedFixtureDatabase } from "@/server/unmanaged-sqlite-fixture";
import { resolveAppPaths } from "@/server/paths";
import { SqliteStateStore } from "@/server/infrastructure/sqlite/sqlite-state-store";
import { PROJECT_LIST_LIMIT, ProjectDirectoryQueries } from "@/server/infrastructure/sqlite/project-directory-queries";
import { initializeSchema } from "@/server/infrastructure/sqlite/migrations";
import { inspectSchema } from "@/server/infrastructure/sqlite/schema-inspection";
import { SUPPORTED_SCHEMA_VERSION } from "@/server/infrastructure/sqlite/migration-registry";
import { schemaAt49 } from "@/server/infrastructure/sqlite/fixtures/released-schema";
import { tokenModeIdentity } from "@/server/infrastructure/sqlite/fixtures/token-mode-identity";
import { calculateHubImportPlanHash, type HubImportMapping, type HubImportPlan } from "@/server/modules/knowledge";
import { executeHubImport } from "@/server/modules/knowledge/hub-import-history-fixture";
import { resourceKinds, type ResourceKind, type ResourceRef } from "../requirements";
import { registrationId } from "@/shared/contracts/operations";
import { canonicalJson } from "../release";
import { resolveAll, sameResolution } from "../resolver";
import { scheduleExecutionRef, scheduleRef, vacantScheduleRef } from "../schedule-address";
import type { RemoteResolutionPorts } from "../remote-ports";
import type { TestRunResolutionPorts } from "../test-run-ports";
import type { UserBackupResolutionPorts } from "../user-backup-ports";
import { KNOWLEDGE_RECORD_KINDS, knowledgeRecordRef, type KnowledgeRecordRefKind } from "../knowledge-record";
import { KNOWLEDGE_RECORD_VERSION, MAX_LISTED_PROJECTS, PROJECT_VERSION, SqliteResourceResolver, type ProjectDirectoryReader } from "./sqlite-resolver";
import { addRegistration } from "../../../../../tests/support/stored-state";

/**
 * C4 of slice 3: the `ResourceResolver` adapter for `project` and
 * `registration` over the step-51 project directory. A fresh install at the
 * supported schema, opened by the store as the product opens it; covered rows
 * are written on the store's own guarded handle, so every fence and mapping
 * trigger runs (stamps come from the mapping clock, never from the test).
 */
const roots: string[] = [];
const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const AT = "2026-11-16T00:00:00.000Z";
let ports = 5400;

function freshInstall() {
  const root = mkdtempSync(join(tmpdir(), "sqlite-resolver-")); roots.push(root);
  const store = new SqliteStateStore(resolveAppPaths(join(root, "data")).databasePath);
  closers.push(() => store.close());
  const database = ownedFixtureDatabase(store);
  const directory = new ProjectDirectoryQueries(database);
  const project = (id: string, status: "active" | "archived" = "active") => {
    const existing = store.getKnowledgeProject(id);
    store.saveKnowledgeProject({ id, name: `Project ${id}`, status, revision: existing ? existing.revision + 1 : 1, createdAt: AT, updatedAt: AT }, "fixture");
    return id;
  };
  const register = (name: string) => addRegistration(store, { name, repositoryPath: `/code/${name}`, port: ports++, executable: "node", args: [] }).id;
  return { store, database, directory, project, register, resolver: new SqliteResourceResolver(directory) };
}
/** A parent change as the mapping acts make it: advance the clock, then stamp the new parent with the clock's value. */
function reparent(database: Database.Database, registration: string, parent: string | null): void {
  database.transaction(() => {
    database.prepare("UPDATE project_mapping_clock SET value=value+1 WHERE singleton=1").run();
    database.prepare("UPDATE projects SET parent_project_id=?,mapping_version=(SELECT value FROM project_mapping_clock WHERE singleton=1) WHERE id=?").run(parent, registration);
  })();
}
const registration = (id: string): ResourceRef => ({ kind: "registration", id });
const project = (id: string): ResourceRef => ({ kind: "project", id });
const internal = (reason: string) => expect.objectContaining({ category: "internal", reason });

describe("SQLite resolver: registrations", () => {
  it("resolves a registration to its parent project with its mapping version, a parentless one to null, and a missing one to null", () => {
    const { resolver, register, project: create, database } = freshInstall();
    const parentA = create("project-a");
    const loose = register("loose"), bound = register("bound");
    reparent(database, bound, parentA);
    const stamped = (id: string) => database.prepare("SELECT mapping_version FROM projects WHERE id=?").pluck().get(id) as number;
    expect(resolver.resolve(registration(loose))).toEqual({ ref: { kind: "registration", id: loose }, projectId: null, version: stamped(loose), relation: null });
    expect(resolver.resolve(registration(bound))).toEqual({ ref: { kind: "registration", id: bound }, projectId: parentA, version: stamped(bound), relation: null });
    expect(stamped(loose)).toBeGreaterThan(0);
    expect(resolver.resolve(registration("missing"))).toBeNull();
    expect(Object.isFrozen(resolver.resolve(registration(bound)))).toBe(true);
  });

  it("gives a version never seen before for that ID on every reparent, back to an earlier parent too, and after delete and recreate", () => {
    const { resolver, register, project: create, database, store } = freshInstall();
    const p1 = create("project-1"), p2 = create("project-2");
    const id = register("moving");
    const seen: number[] = [];
    const record = (expected: string | null) => {
      const resolved = resolver.resolve(registration(id))!;
      expect(resolved.projectId).toBe(expected);
      expect(seen).not.toContain(resolved.version);
      seen.push(resolved.version);
    };
    record(null);
    reparent(database, id, p1); record(p1);
    reparent(database, id, p2); record(p2);
    reparent(database, id, p1); record(p1);
    // Delete through the product's removal, then a new row under the same ID: the clock stamps it anew.
    const row = database.prepare("SELECT name,repository_path,port,executable,args_json,healthcheck_path,startup_timeout_ms,created_at,updated_at FROM projects WHERE id=?").get(id) as Record<string, unknown>;
    store.removeProject(id, "fixture");
    expect(resolver.resolve(registration(id))).toBeNull();
    database.prepare(`INSERT INTO projects(id,name,repository_path,port,executable,args_json,healthcheck_path,startup_timeout_ms,created_at,updated_at,parent_project_id)
      VALUES(@id,@name,@repository_path,@port,@executable,@args_json,@healthcheck_path,@startup_timeout_ms,@created_at,@updated_at,@parent)`).run({ ...row, id, parent: p1 });
    record(p1);
    expect([...seen].sort((left, right) => left - right)).toEqual(seen);
  });

  it("refuses an unstamped row (from before step 51) as internal, never as version 0 or not found", () => {
    // Schema 49 with a registration, then the structural steps to the supported schema: the row keeps 0 in both stamps.
    const database = schemaAt49(unmanagedFixtureDatabase());
    try {
      database.prepare(`INSERT INTO projects(id,name,repository_path,port,executable,args_json,healthcheck_path,startup_timeout_ms,created_at,updated_at)
        VALUES('legacy','legacy','/code/legacy',5399,'node','[]','/',45000,?,?)`).run(AT, AT);
      initializeSchema(database, false, candidate => { inspectSchema(candidate, SUPPORTED_SCHEMA_VERSION); });
      expect(database.prepare("SELECT incarnation,mapping_version FROM projects WHERE id='legacy'").get()).toEqual({ incarnation: 0, mapping_version: 0 });
      const resolver = new SqliteResourceResolver(new ProjectDirectoryQueries(database));
      expect(() => resolver.resolve(registration("legacy"))).toThrowError(internal("registration_unstamped"));
      // Through `resolveAll` the failure wins over a missing slot.
      expect(() => resolveAll(resolver, { a: registration("legacy"), b: registration("missing") })).toThrowError(internal("registration_unstamped"));
    } finally { database.close(); }
  });
});

describe("SQLite resolver: projects", () => {
  it("resolves a project to itself with the constant project version, archived ones included, and lists every project", () => {
    const { resolver, project: create } = freshInstall();
    const active = create("project-a"), archived = create("project-b");
    create(archived, "archived");
    expect(resolver.resolve(project(active))).toEqual({ ref: { kind: "project", id: active }, projectId: active, version: PROJECT_VERSION, relation: null });
    expect(resolver.resolve(project(archived))).toEqual({ ref: { kind: "project", id: archived }, projectId: archived, version: PROJECT_VERSION, relation: null });
    // Archiving and restoring change neither the mapping nor the version.
    create(archived, "active");
    expect(resolver.resolve(project(archived))?.version).toBe(PROJECT_VERSION);
    expect(resolver.resolve(project("missing"))).toBeNull();
    expect(resolver.listProjects()).toEqual([active, archived]);
    expect(Object.isFrozen(resolver.listProjects())).toBe(true);
  });

  it("leaves out of the listing a project whose Knowledge ID the contract cannot carry, and refuses only that project on lookup", () => {
    const { resolver, database, project: create } = freshInstall();
    const valid = create("project-a");
    // IDs that Knowledge and the Hub import accept (trimmed, at most 160 characters) but the contract grammar does not.
    for (const id of ["team notes", "_inbox"]) {
      database.prepare("INSERT INTO knowledge_projects(id,name,status,revision,created_at,updated_at) VALUES(?,?,'active',1,?,?)").run(id, "p", AT, AT);
    }
    expect(resolver.listProjects()).toEqual([valid]);
    expect(() => resolver.resolve(project("team notes"))).toThrowError(internal("invalid_stored_project"));
    expect(resolver.resolve(project(valid))?.projectId).toBe(valid);
  });

  it("refuses a listing above its bound as internal, never truncated; the bound equals the SQLite reader's", () => {
    expect(MAX_LISTED_PROJECTS).toBe(PROJECT_LIST_LIMIT);
    const { resolver, database } = freshInstall();
    database.transaction(() => {
      for (let index = 0; index < PROJECT_LIST_LIMIT; index++) {
        database.prepare("INSERT INTO knowledge_projects(id,name,status,revision,created_at,updated_at) VALUES(?,?,'active',1,?,?)").run(`p-${String(index).padStart(4, "0")}`, "p", AT, AT);
      }
    })();
    expect(resolver.listProjects()).toHaveLength(PROJECT_LIST_LIMIT);
    database.prepare("INSERT INTO knowledge_projects(id,name,status,revision,created_at,updated_at) VALUES('p-last','p','active',1,?,?)").run(AT, AT);
    expect(() => resolver.listProjects()).toThrowError(internal("project_list_read_failed"));
  });

  /**
   * The constant project version relies on this: no production path deletes,
   * replaces or renames a `knowledge_projects` row, so a project ID is never
   * recreated within one linear history. Test fixtures under `fixtures/`
   * directories are not production paths.
   *
   * One statement is allowed: the offline repair renames a project whose ID is
   * outside the contract grammar, before the installation admits any operation.
   * No resolution ever returned such an ID, and the new one must be unused, so
   * no version of a project the resolver has named changes its meaning.
   * `project-id-repair-links.test.ts` proves both conditions and that the
   * supported schema with a complete upgrade is refused.
   */
  it("finds no production path that deletes, replaces or renames a knowledge project", () => {
    // The table name, optionally schema-qualified (`main.`, `"main".`, `[main].`) and quoted in any SQLite style.
    const table = String.raw`(?:["\x60\[]?\w+["\x60\]]?\s*\.\s*)?["\x60\[]?knowledge_projects\b["\x60\]]?`;
    const patterns = [
      new RegExp(String.raw`DELETE\s+FROM\s+${table}`, "i"), new RegExp(String.raw`REPLACE\s+INTO\s+${table}`, "i"),
      new RegExp(String.raw`DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?${table}`, "i"), new RegExp(String.raw`ALTER\s+TABLE\s+${table}\s+RENAME`, "i"),
      new RegExp(String.raw`UPDATE\s+(?:OR\s+\w+\s+)?${table}\s+SET\s+(?:(?!WHERE)[^;])*\bid\s*=`, "i"),
    ];
    const files: string[] = [];
    const walk = (directory: string) => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) walk(path);
        else if ([".ts", ".tsx", ".mts", ".js", ".mjs", ".sql"].includes(extname(entry.name)) && !/\.test\.[cm]?[jt]sx?$/.test(entry.name)) files.push(path);
      }
    };
    walk(join(process.cwd(), "src"));
    const hits = files.filter(file => patterns.some(pattern => pattern.test(readFileSync(file, "utf8")))).map(file => relative(process.cwd(), file).split(sep).join("/"));
    const repair = "src/server/infrastructure/sqlite/project-id-repair-links.ts", rename = "UPDATE knowledge_projects SET id=? WHERE id=?";
    expect(hits.filter(file => !file.split("/").includes("fixtures"))).toEqual([repair]);
    // Exactly that statement, once, and nothing else in its file.
    const [head, tail, ...more] = readFileSync(join(process.cwd(), repair), "utf8").split(`"${rename}"`);
    expect(more).toEqual([]);
    expect(patterns.some(pattern => pattern.test(`${head}""${tail}`))).toBe(false);
    // The scan sees the fixture that does delete projects (a crash-test worker), so it reads what it should.
    expect(hits).toContain("src/server/infrastructure/sqlite/fixtures/attachment-crash-worker.ts");
    // The patterns would catch each form, schema-qualified and quoted ones included.
    for (const text of ["DELETE FROM knowledge_projects WHERE id=?", "INSERT OR REPLACE INTO knowledge_projects VALUES(1)", "UPDATE knowledge_projects SET id=? WHERE id=?",
      "ALTER TABLE knowledge_projects RENAME TO old", "DROP TABLE IF EXISTS knowledge_projects", "DELETE FROM main.knowledge_projects WHERE id=?",
      'DELETE FROM "main"."knowledge_projects"', "DELETE FROM [knowledge_projects]", "REPLACE INTO main . `knowledge_projects` VALUES(1)",
      "DROP TABLE IF EXISTS temp.knowledge_projects", 'ALTER TABLE "knowledge_projects" RENAME TO old', "UPDATE OR IGNORE main.knowledge_projects SET id=?"]) {
      expect(patterns.some(pattern => pattern.test(text)), text).toBe(true);
    }
    expect(patterns.some(pattern => pattern.test("UPDATE knowledge_projects SET name = ?, status = ? WHERE id = ?"))).toBe(false);
  });

  /**
   * A form the patterns above miss (a dynamically built table name, a new SQL
   * spelling) can only appear in a file that names the table. The production
   * files that do are pinned, so a new one needs a reviewer to confirm it
   * neither deletes nor recreates a project before it joins this list.
   */
  it("pins the production files that name the knowledge projects table", () => {
    const files: string[] = [];
    const walk = (directory: string) => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) { if (entry.name !== "fixtures") walk(path); }
        else if ([".ts", ".tsx", ".mts", ".js", ".mjs", ".sql"].includes(extname(entry.name)) && !/\.test\.[cm]?[jt]sx?$/.test(entry.name)
          && /knowledge_projects\b/.test(readFileSync(path, "utf8"))) files.push(relative(process.cwd(), path).split(sep).join("/"));
      }
    };
    walk(join(process.cwd(), "src"));
    expect(files.sort()).toEqual([
      "src/server/infrastructure/sqlite/account-grants-migration.ts",
      "src/server/infrastructure/sqlite/identity-queries.ts",
      // Step 64: a foreign key of the new origins table points at it; the step never writes, rebuilds or renames a project.
      "src/server/infrastructure/sqlite/knowledge-import-origin-migration.ts",
      "src/server/infrastructure/sqlite/knowledge-queries.ts",
      "src/server/infrastructure/sqlite/knowledge-role-migration.ts",
      // D2b-2: reads a project's status before the thread write; it never writes the table.
      "src/server/infrastructure/sqlite/knowledge-thread-writer.ts",
      "src/server/infrastructure/sqlite/mapping-structure-migration.ts",
      "src/server/infrastructure/sqlite/mapping-upgrade-acts.ts",
      "src/server/infrastructure/sqlite/migrations.ts",
      // S2-1: step 56 rebuilds knowledge_history with its foreign key to the table, copying rows; it never writes a project.
      "src/server/infrastructure/sqlite/operator-principal-migration.ts",
      // D3-3a: creates a project with one plain INSERT of a new ID (refused when any project, registration or remote identity holds it)
      // and reads ids, count and status for its refusals; it never deletes, replaces or renames a project.
      "src/server/infrastructure/sqlite/project-creation-queries.ts",
      "src/server/infrastructure/sqlite/project-directory-queries.ts",
      // F-ID3: the evidence of a repair looks a project up by ID (`SELECT 1`); it writes only the receipt setting and audit events.
      "src/server/infrastructure/sqlite/project-id-repair-evidence.ts",
      // F-ID3: the listing of recorded imports reads project IDs (`SELECT`) to find those outside the grammar; it writes nothing.
      "src/server/infrastructure/sqlite/project-id-repair-imports.ts",
      // F-ID3: the inventory names every table's columns as text and runs no statement on a project.
      "src/server/infrastructure/sqlite/project-id-repair-links-inventory.ts",
      // F-ID3: the offline repair, with the one rename the test above allows.
      "src/server/infrastructure/sqlite/project-id-repair-links.ts",
      // F-ID3: the repair's protocol names the table only as the position of a refusal; it runs no statement on a project.
      "src/server/infrastructure/sqlite/project-id-repair-maintenance.ts",
      // D3-10b: an import creates a project with one plain INSERT of a new ID (refused when any project, registration or remote identity
      // holds it) or advances the revision of the active one it adds to; it never deletes, replaces or renames a project.
      "src/server/infrastructure/sqlite/project-transfer-queries.ts",
      // D3-3a: reads the destination project's status (`SELECT status`) before a move; it writes only registrations, the mapping clock,
      // runtime links and audit events, and detach goes through the store's existing registration removal.
      "src/server/infrastructure/sqlite/registration-transition-queries.ts",
      "src/server/infrastructure/sqlite/remote-registration-migration.ts",
      // D3-1b: reads a project's status (`SELECT status`) for the stored facts of a project-scoped role change; it writes only account_grants and audit events.
      "src/server/infrastructure/sqlite/role-administration-queries.ts",
      "src/server/infrastructure/sqlite/schema-inspection.ts",
      "src/server/infrastructure/sqlite/security-fence-migration.ts",
      "src/server/infrastructure/sqlite/security-maintenance.ts",
      "src/server/infrastructure/sqlite/sqlite-state-store.ts",
      "src/server/infrastructure/sqlite/upgrade-project-ids.ts",
      "src/server/modules/operations/adapters/sqlite-resolver.ts",
    ]);
  });
});

describe("SQLite resolver: namespaces and refusals", () => {
  it("looks each kind up only in its own table", () => {
    const { resolver, register, project: create } = freshInstall();
    const knowledge = create("project-a"), local = register("local");
    expect(resolver.resolve(registration(knowledge))).toBeNull();
    expect(resolver.resolve(project(local))).toBeNull();
  });

  it("fails closed with internal for every other kind, never not found, whatever exists", () => {
    const { resolver, project: create } = freshInstall();
    const id = create("project-a");
    const unsupported = resourceKinds.filter(kind => kind !== "project" && kind !== "registration" && kind !== "knowledge_record");
    expect(unsupported).toHaveLength(8);
    for (const kind of unsupported) {
      expect(() => resolver.resolve({ kind, id }), kind).toThrowError(internal("resource_kind_unsupported"));
      expect(() => resolver.resolve({ kind, id: "missing" }), kind).toThrowError(internal("resource_kind_unsupported"));
      expect(() => resolveAll(resolver, { a: { kind, id }, b: registration("missing") }), kind).toThrowError(internal("resource_kind_unsupported"));
    }
    expect(() => resolver.resolve({ kind: "other" as ResourceKind, id })).toThrowError(internal("resource_kind_unsupported"));
    expect(() => resolver.resolve(null as unknown as ResourceRef)).toThrowError(internal("invalid_resource_reference"));
    expect(() => resolver.resolve({ kind: "project", id: "" })).toThrowError(internal("invalid_resource_reference"));
    // A Knowledge record ID that is not the helper's encoding is malformed, never a lookup of an existing project or record.
    expect(() => resolver.resolve({ kind: "knowledge_record", id })).toThrowError(internal("invalid_resource_reference"));
    expect(() => resolveAll(resolver, { a: { kind: "knowledge_record", id }, b: registration("missing") })).toThrowError(internal("invalid_resource_reference"));
  });

  it("reads a remote request and a worker attempt through the remote ports, and refuses each malformed row as internal", () => {
    const base: ProjectDirectoryReader = { registration: () => null, project: () => null, projects: () => [] };
    const with_ = (ports: Partial<Record<keyof RemoteResolutionPorts, () => unknown>>) =>
      new SqliteResourceResolver(base, undefined, null, null, { resolveRequest: () => null, resolveAttempt: () => null, ...ports } as RemoteResolutionPorts);
    const request = { kind: "remote_request", id: "request-1" } as const, attempt = { kind: "worker_attempt", id: "attempt-1" } as const;
    expect(with_({}).resolve(request)).toBeNull(); expect(with_({}).resolve(attempt)).toBeNull();
    const stored = { projectId: "project-a", submitter: { kind: "account", accountId: "sam" } }, assigned = { projectId: "project-a", version: 3, assignee: { accountId: "exe" } };
    expect(with_({ resolveRequest: () => stored }).resolve(request)).toEqual({ ref: request, projectId: "project-a", version: 1, relation: { kind: "remote_request", submitter: stored.submitter } });
    expect(with_({ resolveAttempt: () => assigned }).resolve(attempt)).toEqual({ ref: attempt, projectId: "project-a", version: 3, relation: { kind: "worker_attempt", assignee: { accountId: "exe" } } });
    // The attempt of a registration that ended: known, and nobody's.
    expect(with_({ resolveAttempt: () => ({ ...assigned, assignee: null }) }).resolve(attempt)).toMatchObject({ relation: { kind: "worker_attempt", assignee: null } });
    // Of a project never mapped: parentless, for full authority alone.
    expect(with_({ resolveRequest: () => ({ ...stored, projectId: null }) }).resolve(request)).toMatchObject({ projectId: null });
    expect(with_({ resolveAttempt: () => ({ ...assigned, projectId: null }) }).resolve(attempt)).toMatchObject({ projectId: null });
    for (const bad of [{ ...stored, submitter: "sam" }, { ...stored, submitter: undefined }, { ...stored, projectId: "" }, { ...stored, projectId: "../x" }, { submitter: stored.submitter }, "row"]) {
      expect(() => with_({ resolveRequest: () => bad }).resolve(request), JSON.stringify(bad)).toThrowError(internal("invalid_stored_remote_request"));
    }
    for (const bad of [{ ...assigned, assignee: "exe" }, { ...assigned, assignee: {} }, { ...assigned, assignee: undefined }, { ...assigned, version: -1 }, { ...assigned, version: 1.5 },
      { ...assigned, version: undefined }, { ...assigned, projectId: "" }, { ...assigned, projectId: "../x" }, "row"]) {
      expect(() => with_({ resolveAttempt: () => bad }).resolve(attempt), JSON.stringify(bad)).toThrowError(internal("invalid_stored_worker_attempt"));
    }
    const failing = () => { throw new Error("disk /secret"); };
    expect(() => with_({ resolveRequest: failing }).resolve(request)).toThrowError(internal("remote_request_read_failed"));
    expect(() => with_({ resolveAttempt: failing }).resolve(attempt)).toThrowError(internal("worker_attempt_read_failed"));
  });

  it("is structurally the SQLite directory, and refuses every reader fault and malformed row as internal", () => {
    const { directory } = freshInstall();
    const port: ProjectDirectoryReader = directory;
    expect(port).toBe(directory);
    const base: ProjectDirectoryReader = { registration: () => null, project: () => null, projects: () => [] };
    const with_ = (change: Partial<Record<keyof ProjectDirectoryReader, () => unknown>>) => new SqliteResourceResolver({ ...base, ...change } as ProjectDirectoryReader);
    const row = { id: "reg", projectId: "project-a", incarnation: 3, mappingVersion: 5 };
    expect(with_({ registration: () => row }).resolve(registration("reg"))).toMatchObject({ projectId: "project-a", version: 5 });
    expect(() => with_({ registration: () => { throw new Error("disk /secret"); } }).resolve(registration("reg"))).toThrowError(internal("registration_read_failed"));
    expect(() => with_({ project: () => { throw new Error("disk"); } }).resolve(project("p"))).toThrowError(internal("project_read_failed"));
    expect(() => with_({ projects: () => { throw new Error("disk"); } }).listProjects()).toThrowError(internal("project_list_read_failed"));
    expect(() => with_({ registration: () => Promise.resolve(row) }).resolve(registration("reg"))).toThrowError(internal("resolver_not_synchronous"));
    for (const bad of [{ ...row, id: "other" }, { ...row, incarnation: -1 }, { ...row, mappingVersion: 1.5 }, { ...row, mappingVersion: 2 }, { ...row, projectId: "" },
      { ...row, projectId: "../x" }, { ...row, projectId: undefined }, "row"]) {
      expect(() => with_({ registration: () => bad }).resolve(registration("reg")), JSON.stringify(bad)).toThrowError(internal("invalid_stored_registration"));
    }
    // A stored ID outside the registration ID grammar is refused even when it matches the request exactly.
    for (const id of ["../reg", "-reg", "reg/x", "a".repeat(161)]) {
      expect(() => with_({ registration: () => ({ ...row, id }) }).resolve(registration(id)), id).toThrowError(internal("invalid_stored_registration"));
    }
    for (const stamps of [{ incarnation: 0, mappingVersion: 0 }, { incarnation: 0, mappingVersion: 4 }, { incarnation: 3, mappingVersion: 0 }]) {
      expect(() => with_({ registration: () => ({ ...row, ...stamps }) }).resolve(registration("reg")), JSON.stringify(stamps)).toThrowError(internal("registration_unstamped"));
    }
    for (const bad of [{ id: "p", status: "deleted" }, { id: "other", status: "active" }, { id: "../p", status: "active" }, "p"]) {
      expect(() => with_({ project: () => bad }).resolve(project("p")), JSON.stringify(bad)).toThrowError(internal("invalid_stored_project"));
    }
    for (const bad of [null, [{ id: "p", status: "gone" }], [{ id: "p", status: "active" }, { id: "p", status: "active" }], [{ id: 7, status: "active" }], [{ id: "", status: "active" }], ["p"]]) {
      expect(() => with_({ projects: () => bad }).listProjects(), JSON.stringify(bad)).toThrowError(internal("invalid_stored_project"));
    }
    expect(() => with_({ projects: () => Array.from({ length: MAX_LISTED_PROJECTS + 1 }, (_, index) => ({ id: `p${index}`, status: "active" })) }).listProjects())
      .toThrowError(internal("project_list_limit_exceeded"));
    expect(() => new SqliteResourceResolver({} as ProjectDirectoryReader)).toThrow(TypeError);
  });
});

describe("SQLite resolver: export schedules (D3-10)", () => {
  const ID = "00000000-0000-4000-8000-000000000001", owner = { kind: "account" as const, accountId: "alice" };
  const row = { projectId: "project-a", owner, version: 3 };
  const withPorts = (change: { resolveSchedule?: (id: string) => unknown; resolveExecution?: (id: string) => unknown } | null) => {
    const f = freshInstall(); f.project("project-a");
    return new SqliteResourceResolver(f.directory, undefined, undefined, change && { resolveSchedule: () => null, resolveExecution: () => null, ...change } as UserBackupResolutionPorts);
  };

  it("resolves a schedule at its version, a run at a fixed one, and a vacant place without an owner in its project", () => {
    const asked: string[] = [];
    const resolver = withPorts({ resolveSchedule: id => { asked.push(`schedule ${id}`); return row; }, resolveExecution: id => { asked.push(`execution ${id}`); return row; } });
    expect(resolver.resolve(scheduleRef(ID))).toEqual({ ref: scheduleRef(ID), projectId: "project-a", version: 3, relation: { kind: "schedule", owner } });
    expect(resolver.resolve(scheduleExecutionRef(ID))).toEqual({ ref: scheduleExecutionRef(ID), projectId: "project-a", version: 1, relation: { kind: "schedule", owner } });
    expect(resolver.resolve(vacantScheduleRef("project-a"))).toMatchObject({ ref: vacantScheduleRef("project-a"), projectId: "project-a", relation: { kind: "schedule", owner: null } });
    expect(asked).toEqual([`schedule ${ID}`, `execution ${ID}`]);
  });

  it("answers null for a missing schedule, run and project, and refuses an ID outside the encoding", () => {
    const resolver = withPorts({});
    for (const ref of [scheduleRef(ID), scheduleExecutionRef(ID), vacantScheduleRef("missing")]) expect(resolver.resolve(ref), ref.id).toBeNull();
    for (const id of [ID, "schedule:", "other:x"]) expect(() => resolver.resolve({ kind: "schedule", id }), id).toThrowError(internal("invalid_resource_reference"));
  });

  it("is unavailable without configured exports, and fails closed on a faulty port or stored row", () => {
    expect(() => withPorts(null).resolve(scheduleRef(ID))).toThrowError(expect.objectContaining({ category: "unavailable", reason: "user_backups_unavailable" }));
    expect(() => withPorts({ resolveSchedule: () => { throw new Error("disk /secret"); } }).resolve(scheduleRef(ID))).toThrowError(internal("schedule_read_failed"));
    expect(() => withPorts({ resolveSchedule: () => Promise.resolve(row) }).resolve(scheduleRef(ID))).toThrowError(internal("resolver_not_synchronous"));
    for (const bad of ["row", { ...row, projectId: "" }, { ...row, version: 0 }, { ...row, version: 1.5 }, { ...row, owner: null }, { ...row, owner: { kind: "account" } }, { ...row, owner: { kind: "agent", accountId: "x" } }]) {
      expect(() => withPorts({ resolveSchedule: () => bad }).resolve(scheduleRef(ID)), JSON.stringify(bad)).toThrowError(internal("invalid_stored_schedule"));
    }
  });
});

/**
 * D3-2: `knowledge_record` over the Knowledge content tables, through the
 * product's own reader (`ProjectDirectoryQueries`, and the store's port).
 * Rows are written on the store's guarded handle like the rows above.
 */
function knowledgeInstall() {
  const f = freshInstall();
  const a = f.project("project-a"), b = f.project("project-b");
  f.store.savePrincipal({ id: "author", kind: "agent", status: "active" }, "fixture");
  const db = f.database;
  const thread = (id: string, project: string) => db.prepare(`INSERT INTO knowledge_threads(id,project_id,title,body,revision,created_by,created_at,updated_at)
    VALUES(?,?,'Title','Secret body',1,'author',?,?)`).run(id, project, AT, AT);
  const task = (id: string, project: string, status = "open") => db.prepare(`INSERT INTO knowledge_tasks(id,project_id,title,description,status,priority,revision,created_by,created_at,updated_at)
    VALUES(?,?,'Task','Secret description',?,'next',1,'author',?,?)`).run(id, project, status, AT, AT);
  thread("t-1", a); thread("shared", a); thread("t-b", b);
  task("k-1", a); task("shared", a); task("k-archived", a, "archived");
  db.prepare(`INSERT INTO knowledge_replies(id,project_id,thread_id,body,revision,created_by,created_at,updated_at) VALUES('r-1',?,'t-1','Secret reply',1,'author',?,?)`).run(a, AT, AT);
  const memory = (id: string, status: string) => db.prepare(`INSERT INTO knowledge_memories(id,project_id,title,body,category,tags_json,legacy_id,sources_json,status,superseded_by_json,approval_json,revision,created_by,created_at,updated_at)
    VALUES(?,?,'Memory','Secret memory','note','[]',NULL,'[]',?,NULL,NULL,1,'author',?,?)`).run(id, a, status, AT, AT);
  memory("m-1", "active"); memory("m-archived", "archived");
  db.prepare(`INSERT INTO knowledge_relations(id,project_id,type,source_kind,source_id,target_kind,target_id,revision,created_by,created_at)
    VALUES('rel-1',?,'relates_to','thread','t-1','task','k-1',1,'author',?)`).run(a, AT);
  db.prepare(`INSERT INTO knowledge_attachments(id,project_id,record_kind,record_id,filename,media_type,size,sha256,created_by,created_at)
    VALUES('att-1',?,'task','k-1','file.txt','text/plain',3,?,'author',?)`).run(a, "0".repeat(64), AT);
  return { ...f, a, b };
}
const record = (project: string, kind: KnowledgeRecordRefKind, id: string) => knowledgeRecordRef(project, kind, id);
const resolvedRecord = (project: string, kind: KnowledgeRecordRefKind, id: string, version = KNOWLEDGE_RECORD_VERSION) => ({
  ref: { kind: "knowledge_record", id: JSON.stringify([project, kind, id]) }, projectId: project, version, relation: null,
});
const revisionOf = (database: Database.Database, project: string) => database.prepare("SELECT revision FROM knowledge_projects WHERE id=?").pluck().get(project) as number;

describe("SQLite resolver: test runs and enqueue intents", () => {
  const RUN = "0d5e7a7c-5e8b-4b9e-8f3a-2b7c6d5e4f30";
  const origin = { id: "session-1", generation: 1, binding: { kind: "credential" as const, path: "agent_token" as const, credentialId: "agent-1", generation: 1 } };
  const caller = { principal: { kind: "installation" as const }, credential: { credentialId: "agent-1", generation: 1 } };
  function world(tests: Partial<TestRunResolutionPorts>) {
    const install = freshInstall(), id = install.register("bound"), parent = install.project("project-a");
    reparent(install.database, id, parent);
    const version = () => install.directory.registration(registrationId(id) as never)!.mappingVersion as number;
    const resolver = new SqliteResourceResolver(install.directory, undefined, { resolveRun: () => null, resolveIntent: () => null, ...tests });
    return { ...install, id, parent, version, resolver };
  }
  const run: ResourceRef = { kind: "test_run", id: RUN };

  it("resolves a run to the current project and version of its registration, with the stored session", () => {
    const row = { runId: RUN, registrationId: "", origin };
    const f = world({ resolveRun: () => row });
    row.registrationId = f.id;
    expect(f.resolver.resolve(run)).toEqual({ ref: run, projectId: f.parent, version: f.version(), relation: { kind: "test_run", origin } });
    // The run follows its registration: a move changes the project that decides about it.
    reparent(f.database, f.id, f.project("project-b"));
    expect(f.resolver.resolve(run)).toMatchObject({ projectId: "project-b", version: f.version() });
  });

  it("answers null for an unknown run and for a run whose registration is gone", () => {
    expect(world({}).resolver.resolve(run)).toBeNull();
    expect(world({ resolveRun: () => ({ runId: RUN, registrationId: "gone", origin: null }) }).resolver.resolve(run)).toBeNull();
  });

  it("refuses a row for another run, a malformed registration or session and a failed read as internal", () => {
    for (const row of [{ runId: "another", registrationId: "reg", origin: null }, { runId: RUN, registrationId: "not valid", origin: null },
      { runId: RUN, registrationId: "reg", origin: { id: 7 } }]) {
      expect(() => world({ resolveRun: () => row as never }).resolver.resolve(run), JSON.stringify(row)).toThrow(internal("invalid_stored_test_run"));
    }
    expect(() => world({ resolveRun: () => { throw new Error("/private"); } }).resolver.resolve(run)).toThrow(internal("test_run_read_failed"));
  });

  it("resolves an intent only for a caller, for the exact request and at the mapping version it was accepted under", () => {
    const stored = { mappingVersion: 0, worktree: "/repo/a" };
    const f = world({ resolveIntent: address => ({
      mappingVersion: stored.mappingVersion, result: { outcome: "unavailable", releaseSafe: false },
      origin: { principal: address.principal, credentialId: address.credential.credentialId, credentialGeneration: address.credential.generation, projectId: null,
        worktree: stored.worktree, preset: address.presetId, key: address.originalKey, digest: "a".repeat(64), digestVersion: 1 },
    }) });
    stored.mappingVersion = f.version();
    const input = { registrationId: f.id, worktreePath: "/repo/a", presetId: "node:test", originalKey: "key-1" };
    const intent: ResourceRef = { kind: "test_intent", id: canonicalJson(input) };
    const at = { now: 1, intentCaller: caller };
    expect(f.resolver.resolve(intent, at)).toMatchObject({ ref: intent, projectId: f.parent, version: f.version(), relation: { kind: "test_intent", origin: { key: "key-1" } } });
    expect(f.resolver.resolve(intent, { now: 1 })).toBeNull();
    stored.worktree = "/repo/other";
    expect(f.resolver.resolve(intent, at)).toBeNull();
    stored.worktree = "/repo/a"; stored.mappingVersion++;
    expect(f.resolver.resolve(intent, at)).toBeNull();
    expect(() => f.resolver.resolve({ kind: "test_intent", id: "{}" }, at)).toThrow(internal("invalid_resource_reference"));
  });

  it("answers unavailable, never not found, when the composition has no job queue", () => {
    const resolver = new SqliteResourceResolver(freshInstall().directory, undefined, null);
    for (const kind of ["test_run", "test_intent"] as const) {
      expect(() => resolver.resolve({ kind, id: RUN })).toThrow(expect.objectContaining({ category: "unavailable", reason: "test_runs_unavailable" }));
    }
  });
});

describe("SQLite resolver: Knowledge records", () => {
  it("resolves every kind in its own table to the named project, with the constant version and a relation with its project's revision", () => {
    const { resolver, a, database, project: create } = knowledgeInstall();
    // A revision other than the constant, so the relation's version is visibly read from its project.
    create(a); create(a);
    expect(revisionOf(database, a)).toBe(3);
    const present: Array<[KnowledgeRecordRefKind, string]> = [
      ["thread", "t-1"], ["reply", "r-1"], ["task", "k-1"], ["memory", "m-1"], ["relation", "rel-1"], ["attachment", "att-1"], ["project", a],
    ];
    expect(present.map(([kind]) => kind).sort()).toEqual([...KNOWLEDGE_RECORD_KINDS].sort());
    for (const [kind, id] of present) {
      const resolved = resolver.resolve(record(a, kind, id));
      expect(resolved, kind).toEqual(resolvedRecord(a, kind, id, kind === "relation" ? 3 : KNOWLEDGE_RECORD_VERSION));
      expect(Object.isFrozen(resolved) && Object.isFrozen(resolved?.ref), kind).toBe(true);
    }
  });

  it("keeps kinds apart: an ID of one kind is not found as any other, and one ID in two tables resolves twice, separately", () => {
    const { resolver, a } = knowledgeInstall();
    const owners: Record<string, KnowledgeRecordRefKind> = { "t-1": "thread", "r-1": "reply", "k-1": "task", "m-1": "memory", "rel-1": "relation", "att-1": "attachment" };
    for (const [id, owner] of Object.entries(owners)) {
      for (const kind of KNOWLEDGE_RECORD_KINDS) {
        if (kind !== owner) expect(resolver.resolve(record(a, kind, id)), `${id} as ${kind}`).toBeNull();
      }
    }
    expect(resolver.resolve(record(a, "thread", "shared"))).toEqual(resolvedRecord(a, "thread", "shared"));
    expect(resolver.resolve(record(a, "task", "shared"))).toEqual(resolvedRecord(a, "task", "shared"));
    expect(resolver.resolve(record(a, "memory", "shared"))).toBeNull();
    // Through `resolveAll`, both slots stay distinct references.
    const both = resolveAll(resolver, { thread: record(a, "thread", "shared"), task: record(a, "task", "shared") });
    expect(both.thread.ref.id).not.toBe(both.task.ref.id);
    // The record namespace is not the project or registration namespace.
    expect(resolver.resolve(project("t-1"))).toBeNull();
    expect(resolver.resolve(registration("t-1"))).toBeNull();
  });

  it("answers null for another project's record and for a missing one, so resolveAll gives not_found to every caller", () => {
    const { resolver, a, b, project: create } = knowledgeInstall();
    const c = create("project-c");
    for (const ref of [record(b, "thread", "t-1"), record(c, "attachment", "att-1"), record(a, "thread", "t-b"), record(a, "thread", "missing"),
      record("project-missing", "thread", "t-1"), record(b, "reply", "r-1"), record(b, "relation", "rel-1"), record(b, "memory", "m-1")]) {
      expect(resolver.resolve(ref), ref.id).toBeNull();
      // The resolver has no caller: full authority gets the same `not_found` as any account.
      expect(() => resolveAll(resolver, { record: ref }), ref.id).toThrowError(expect.objectContaining({ category: "not_found", reason: "resource_not_found" }));
    }
    expect(resolver.resolve(record(b, "thread", "t-b"))).toEqual(resolvedRecord(b, "thread", "t-b"));
  });

  it("resolves a project's own history only when the record ID is that project, archived ones included", () => {
    const { resolver, a, b, project: create } = knowledgeInstall();
    expect(resolver.resolve(record(a, "project", a))).toEqual(resolvedRecord(a, "project", a));
    // Another existing project as the record, and a missing one: not found, never the other project.
    expect(resolver.resolve(record(a, "project", b))).toBeNull();
    expect(resolver.resolve(record(b, "project", a))).toBeNull();
    expect(resolver.resolve(record("project-missing", "project", "project-missing"))).toBeNull();
    create(b, "archived");
    expect(resolver.resolve(record(b, "project", b))).toEqual(resolvedRecord(b, "project", b));
  });

  it("resolves archived records and the records of an archived project", () => {
    const { resolver, a, project: create } = knowledgeInstall();
    expect(resolver.resolve(record(a, "task", "k-archived"))).toEqual(resolvedRecord(a, "task", "k-archived"));
    expect(resolver.resolve(record(a, "memory", "m-archived"))).toEqual(resolvedRecord(a, "memory", "m-archived"));
    create(a, "archived");
    for (const [kind, id] of [["thread", "t-1"], ["attachment", "att-1"], ["memory", "m-1"]] as Array<[KnowledgeRecordRefKind, string]>) {
      expect(resolver.resolve(record(a, kind, id)), kind).toEqual(resolvedRecord(a, kind, id));
    }
  });

  it("keeps the version across content, status and approval writes, so a write never invalidates its own resolution", () => {
    const { resolver, a, b, database } = knowledgeInstall();
    const refs = { thread: record(a, "thread", "t-1"), task: record(a, "task", "k-1"), memory: record(a, "memory", "m-1"), project: record(a, "project", a),
      edge: record(a, "relation", "rel-1") };
    const before = resolveAll(resolver, refs);
    database.prepare("UPDATE knowledge_threads SET body='Edited',revision=revision+1 WHERE id='t-1'").run();
    database.prepare("UPDATE knowledge_tasks SET status='done',description='Edited',revision=revision+5 WHERE id='k-1'").run();
    database.prepare("UPDATE knowledge_memories SET status='superseded',approval_json='{}',revision=revision+1 WHERE id='m-1'").run();
    database.prepare("UPDATE knowledge_replies SET body='Edited',revision=revision+1 WHERE id='r-1'").run();
    // Another project's revision is not this relation's.
    database.prepare("UPDATE knowledge_projects SET name='Renamed',revision=revision+1 WHERE id=?").run(b);
    const edited = resolveAll(resolver, refs);
    expect(sameResolution(before, edited)).toBe(true);
    expect(edited.edge.version).toBe(revisionOf(database, a));
    // The owning project's revision moves only the relation, and to a value it never had: conservative, never reused.
    database.prepare("UPDATE knowledge_projects SET name='Renamed',revision=revision+1 WHERE id=?").run(a);
    const after = resolveAll(resolver, refs);
    expect(sameResolution(before, after)).toBe(false);
    expect(after.edge.version).toBe(revisionOf(database, a));
    expect(after.edge.version).toBeGreaterThan(before.edge.version);
    const others = { thread: refs.thread, task: refs.task, memory: refs.memory, project: refs.project };
    expect(sameResolution(resolveAll(resolver, others), { thread: before.thread, task: before.task, memory: before.memory, project: before.project })).toBe(true);
    expect(after.task.version).toBe(KNOWLEDGE_RECORD_VERSION);
    expect(after.project.version).toBe(KNOWLEDGE_RECORD_VERSION);
  });

  it("answers null once a relation is gone, and gives one recreated under its ID a version it never had, as each import publication advances the project", () => {
    const { resolver, a, database } = knowledgeInstall();
    const ref = record(a, "relation", "rel-1");
    const seen = [resolveAll(resolver, { ref }).ref.version];
    // As `publishHubImport` does: the project's revision and the relation's deletion or insertion in one transaction.
    const publish = (change: () => void) => database.transaction(() => {
      database.prepare("UPDATE knowledge_projects SET revision=revision+1 WHERE id=?").run(a);
      change();
    })();
    publish(() => database.prepare("DELETE FROM knowledge_relations WHERE id='rel-1' AND project_id=?").run(a));
    expect(resolver.resolve(ref)).toBeNull();
    expect(() => resolveAll(resolver, { ref })).toThrowError(expect.objectContaining({ category: "not_found", reason: "resource_not_found" }));
    publish(() => database.prepare(`INSERT INTO knowledge_relations(id,project_id,type,source_kind,source_id,target_kind,target_id,revision,created_by,created_at)
      VALUES('rel-1',?,'relates_to','thread','t-1','task','k-1',1,'author',?)`).run(a, AT));
    const recreated = resolveAll(resolver, { ref }).ref;
    expect(recreated).toEqual(resolvedRecord(a, "relation", "rel-1", revisionOf(database, a)));
    expect(seen).not.toContain(recreated.version);
    expect(recreated.version).toBeGreaterThan(seen[0]!);
  });

  it("refuses a relation whose project revision SQLite holds as no positive safe integer, and still resolves the other kinds", () => {
    const { resolver, a, database } = knowledgeInstall();
    // The schema checks only `revision > 0`: a fraction and text that is no number (which SQLite orders above every number) pass it.
    for (const stored of [1.5, "x"]) {
      database.prepare("UPDATE knowledge_projects SET revision=? WHERE id=?").run(stored, a);
      expect(() => resolver.resolve(record(a, "relation", "rel-1")), String(stored)).toThrowError(internal("knowledge_record_read_failed"));
      expect(resolver.resolve(record(a, "thread", "t-1")), String(stored)).toEqual(resolvedRecord(a, "thread", "t-1"));
    }
    database.prepare("UPDATE knowledge_projects SET revision=4 WHERE id=?").run(a);
    expect(resolver.resolve(record(a, "relation", "rel-1"))).toEqual(resolvedRecord(a, "relation", "rel-1", 4));
  });

  it("reads only identity columns (and a relation's project revision), by primary key and project, from one fixed statement per kind", () => {
    const { database, a } = knowledgeInstall();
    const statements: string[] = [];
    const spy = { prepare: (sql: string) => { statements.push(sql); return database.prepare(sql); } } as unknown as Database.Database;
    const resolver = new SqliteResourceResolver(new ProjectDirectoryQueries(spy));
    for (const kind of KNOWLEDGE_RECORD_KINDS) resolver.resolve(record(a, kind, kind === "project" ? a : "t-1"));
    expect(statements).toHaveLength(KNOWLEDGE_RECORD_KINDS.length);
    for (const sql of statements.filter(each => !each.includes("knowledge_relations"))) {
      expect(sql).toMatch(/^SELECT id,(?:id AS )?project_id FROM knowledge_(?:threads|replies|tasks|memories|attachments|projects) WHERE (?:project_)?id=\? AND id=\?$/);
    }
    // The relation's one statement: the relation by ID in its project, joined to that project for its revision only.
    expect(statements.filter(each => each.includes("knowledge_relations"))).toEqual([
      "SELECT r.id,r.project_id,p.revision AS mapping_version FROM knowledge_relations r JOIN knowledge_projects p ON p.id=r.project_id WHERE r.project_id=? AND r.id=?",
    ]);
    // A mismatched project record never reaches storage.
    statements.length = 0;
    expect(resolver.resolve(record(a, "project", "project-b"))).toBeNull();
    expect(statements).toEqual([]);
    expect(() => new ProjectDirectoryQueries(database).knowledgeRecord(a as never, "registration" as never, "t-1")).toThrow("Unknown Knowledge record kind.");
    expect(() => new ProjectDirectoryQueries(database).knowledgeRecord(a as never, "__proto__" as never, "t-1")).toThrow("Unknown Knowledge record kind.");
  });

  it("serves the same answers through the store's project directory port", () => {
    const { store, a, b, database } = knowledgeInstall();
    const resolver = new SqliteResourceResolver(store.projectDirectoryReader());
    expect(resolver.resolve(record(a, "attachment", "att-1"))).toEqual(resolvedRecord(a, "attachment", "att-1"));
    expect(resolver.resolve(record(a, "relation", "rel-1"))).toEqual(resolvedRecord(a, "relation", "rel-1", revisionOf(database, a)));
    expect(resolver.resolve(record(b, "relation", "rel-1"))).toBeNull();
    expect(resolver.resolve(record(b, "attachment", "att-1"))).toBeNull();
    expect(resolver.resolve(record(a, "project", a))).toEqual(resolvedRecord(a, "project", a));
  });

  it("refuses a malformed reference, a missing port, every reader fault and every answer that does not repeat the request, as internal", () => {
    const base: ProjectDirectoryReader = { registration: () => null, project: () => null, projects: () => [] };
    const calls: unknown[][] = [];
    const answering = (answer: () => unknown) => new SqliteResourceResolver({ ...base, knowledgeRecord: (...args: unknown[]) => { calls.push(args); return answer(); } } as ProjectDirectoryReader);
    const ref = record("project-a", "thread", "t-1");
    const row = { projectId: "project-a", kind: "thread", id: "t-1" };
    expect(answering(() => row).resolve(ref)).toEqual(resolvedRecord("project-a", "thread", "t-1"));
    expect(calls).toEqual([["project-a", "thread", "t-1"]]);
    expect(answering(() => null).resolve(ref)).toBeNull();
    // Malformed references never reach the reader.
    calls.length = 0;
    for (const id of ["t-1", '["project-a", "thread", "t-1"]', '["project-a","thread"]', '["project-a","thread","t-1",""]', '["../p","thread","t-1"]',
      '["project-a","registration","t-1"]', '["project-a","thr\\u0065ad","t-1"]', '{"0":"project-a"}']) {
      expect(() => answering(() => row).resolve({ kind: "knowledge_record", id }), id).toThrowError(internal("invalid_resource_reference"));
    }
    expect(calls).toEqual([]);
    // No port: the reader serves no Knowledge record, so the kind fails closed rather than answering not found.
    expect(() => new SqliteResourceResolver(base).resolve(ref)).toThrowError(internal("knowledge_record_reader_missing"));
    expect(() => new SqliteResourceResolver(base).resolve(record("project-a", "project", "project-b"))).toThrowError(internal("knowledge_record_reader_missing"));
    expect(() => new SqliteResourceResolver({ ...base, knowledgeRecord: "no" } as unknown as ProjectDirectoryReader).resolve(ref)).toThrowError(internal("knowledge_record_reader_missing"));
    const trap = Object.defineProperty({ ...base }, "knowledgeRecord", { get() { throw new Error("/secret"); } }) as ProjectDirectoryReader;
    expect(() => new SqliteResourceResolver(trap).resolve(ref)).toThrowError(internal("knowledge_record_read_failed"));
    // Storage faults and asynchronous answers.
    expect(() => answering(() => { throw new Error("disk /secret"); }).resolve(ref)).toThrowError(internal("knowledge_record_read_failed"));
    expect(() => answering(() => Promise.resolve(row)).resolve(ref)).toThrowError(internal("resolver_not_synchronous"));
    expect(() => resolveAll(answering(() => { throw new Error("disk"); }), { a: ref, b: registration("missing") })).toThrowError(internal("knowledge_record_read_failed"));
    // Every answer that is not exactly the requested record.
    const accessor = Object.defineProperty({ kind: "thread", id: "t-1" }, "projectId", { get: () => "project-a", enumerable: true });
    for (const bad of [undefined, "row", 7, { ...row, projectId: "project-b" }, { ...row, kind: "task" }, { ...row, id: "t-2" }, { ...row, id: "T-1" },
      { kind: "thread", id: "t-1" }, { projectId: "project-a", id: "t-1" }, accessor, Object.create(row)]) {
      expect(() => answering(() => bad).resolve(ref), String(JSON.stringify(bad))).toThrowError(internal("invalid_stored_knowledge_record"));
    }
    // Only a relation carries a mapping version; any other kind's answer with the key, even undefined, is not the stored record.
    for (const extra of [{ mappingVersion: 7 }, { mappingVersion: 1 }, { mappingVersion: undefined }]) {
      expect(() => answering(() => ({ ...row, ...extra })).resolve(ref), JSON.stringify(extra)).toThrowError(internal("invalid_stored_knowledge_record"));
    }
  });

  it("takes a relation's version from its stored mapping version, exactly a positive safe integer, and refuses every other value as internal", () => {
    const base: ProjectDirectoryReader = { registration: () => null, project: () => null, projects: () => [] };
    const answering = (answer: () => unknown) => new SqliteResourceResolver({ ...base, knowledgeRecord: () => answer() } as ProjectDirectoryReader);
    const ref = record("project-a", "relation", "rel-1");
    const row = { projectId: "project-a", kind: "relation", id: "rel-1" };
    for (const version of [1, 2, 41, Number.MAX_SAFE_INTEGER]) {
      expect(answering(() => ({ ...row, mappingVersion: version })).resolve(ref), String(version)).toEqual(resolvedRecord("project-a", "relation", "rel-1", version));
    }
    const accessor = Object.defineProperty({ ...row }, "mappingVersion", { get: () => 5, enumerable: true });
    const inherited = Object.assign(Object.create({ mappingVersion: 5 }), row);
    const bad: unknown[] = [row, { ...row, mappingVersion: undefined }, { ...row, mappingVersion: null }, { ...row, mappingVersion: 0 }, { ...row, mappingVersion: -1 },
      { ...row, mappingVersion: 1.5 }, { ...row, mappingVersion: "7" }, { ...row, mappingVersion: Number.NaN }, { ...row, mappingVersion: Number.POSITIVE_INFINITY },
      { ...row, mappingVersion: Number.MAX_SAFE_INTEGER + 1 }, { ...row, mappingVersion: 7n }, { ...row, mappingVersion: [7] }, accessor, inherited];
    bad.forEach((answer, index) => {
      expect(() => answering(() => answer).resolve(ref), `bad answer ${index}`).toThrowError(internal("invalid_stored_knowledge_record"));
    });
    // The identity checks still come first: another relation with a valid version is not this one.
    expect(() => answering(() => ({ ...row, id: "rel-2", mappingVersion: 3 })).resolve(ref)).toThrowError(internal("invalid_stored_knowledge_record"));
  });
});

/** A plan of two Hub tasks, the first related to the second or not, at one source commit (as `hub-import-execution.test.ts` builds them). */
function hubPlan(related: boolean, commit: string): HubImportPlan {
  const mapping = (path: string, payload: Record<string, unknown>): HubImportMapping => ({ sourcePath: path, sourceKind: "task", targetKind: "task", legacyId: String(payload.id),
    disposition: "mapped", sourceSha256: "a".repeat(64), size: 10, mappedFields: Object.keys(payload), sourceOnlyFields: [], originalPayload: payload });
  const mappings = [mapping("docs/backlog/feature/one.json", { id: "one", title: "One", ...(related ? { links: { related_ids: ["two"] } } : {}) }),
    mapping("docs/backlog/feature/two.json", { id: "two", title: "Two" })];
  const value: HubImportPlan = { formatVersion: 1, mappingVersion: 2, planId: "", planHash: "",
    source: { sourceId: "fixture", repository: "/source", commit, backlogPath: "docs/backlog" },
    validator: { repository: "/validator", commit: "e".repeat(40), command: ["validate"], valid: true, diagnostics: [] },
    counts: { files: 2, bytes: 20, tasks: 2, embeddedNotes: 0, done: 0, notes: 0, attachments: 0, documents: 0, configurations: 0, schemas: 0, derived: 0, unclassified: 0,
      mapped: 2, sourceOnly: 0, skipped: 0, missing: 0, conflicts: 0, unresolvedRelations: 0 },
    mappings, missing: [], conflicts: [], unresolvedRelations: [], guarantees: { dataWritten: false, sourceReadFromCommit: true, importedRepositoryScriptsExecuted: false } };
  value.planHash = calculateHubImportPlanHash(value);
  value.planId = `hub:fixture:${commit}:${value.planHash.slice(0, 16)}`;
  return value;
}

describe("SQLite resolver: a Hub import relation deleted and recreated", () => {
  it("resolves the relation recreated under the same project, kind and ID with a version it never had, through the product's import", () => {
    const root = mkdtempSync(join(tmpdir(), "sqlite-resolver-hub-")); roots.push(root);
    const store = new SqliteStateStore(join(root, "state.sqlite3")); closers.push(() => store.close());
    const { installation } = tokenModeIdentity(store);
    const target = "hub-relations";
    const revision = () => store.getKnowledgeProject(target)!.revision;
    const publish = (plan: HubImportPlan, first = false) => executeHubImport(store, installation,
      { plan, targetProjectId: target, targetProjectName: "Hub relations", ...(first ? {} : { expectedTargetRevision: revision() }) }, () => AT, value => value);
    publish(hubPlan(true, "d".repeat(40)), true);
    const one = store.listTasks(target, 25, 0).items.find(task => task.title === "One")!;
    const relations = () => store.listRelations(target, "task", one.id, 25, 0).items.map(relation => relation.id);
    const [id] = relations();
    expect(relations()).toEqual([id]);
    const resolver = new SqliteResourceResolver(store.projectDirectoryReader());
    const ref = record(target, "relation", id!);
    const created = resolveAll(resolver, { edge: ref });
    expect(created.edge).toEqual(resolvedRecord(target, "relation", id!, revision()));
    // A later source commit without the link: the import deletes the relation.
    publish(hubPlan(false, "f".repeat(40)));
    expect(relations()).toEqual([]);
    expect(resolver.resolve(ref)).toBeNull();
    // The link again: the same deterministic ID in the same project.
    publish(hubPlan(true, "c".repeat(40)));
    expect(relations()).toEqual([id]);
    const recreated = resolveAll(resolver, { edge: ref });
    expect(recreated.edge).toEqual(resolvedRecord(target, "relation", id!, revision()));
    expect(recreated.edge.version).toBeGreaterThan(created.edge.version);
    expect(sameResolution(created, recreated)).toBe(false);
    // Negative control: the tasks, never deleted, keep the constant version across all three publications.
    expect(resolver.resolve(record(target, "task", one.id))?.version).toBe(KNOWLEDGE_RECORD_VERSION);
  });
});

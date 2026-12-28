// test-tier: heavy (durable SQLite stores)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthenticationPolicy } from "@/server/modules/authentication";
import { RemoteVerificationService, type RemoteRequestSearch, type RemoteVerificationAttempt, type RemoteVerificationRequest, type RemoteWorkerRegistration } from "@/server/modules/remote-verification";
import { ownedFixtureDatabase, unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { AuthenticationQueries } from "./authentication-queries";
import { establishFixtureSecurity } from "./fixtures/protected-security";
import { stripMigrationProvenance } from "./fixtures/legacy-registry";
import { legacyRemote } from "./fixtures/legacy-remote";
import { openStoreAt49 } from "./fixtures/released-schema";
import { SqliteStateStore } from "./index";
import { initializeSchema } from "./migrations";
import { RemoteConnectionQueries, requestHistorySql, requestSelectionSql } from "./remote-connection-queries";
import { RemoteVerificationQueries } from "./remote-verification-queries";
import { inspectSchema } from "./schema-inspection";
import { quarantineAuthority } from "./security-maintenance";
import { addRegistration } from "../../../../tests/support/stored-state";

/**
 * The broker's records: registrations with their projects and generations,
 * requests, attempts, what a changed authentication generation cancels, and
 * the worker connection's writes and pages. The rules that decide these writes
 * are the broker's and are tested with it.
 */
const SHA = "0123456789abcdef0123456789abcdef01234567";
const T0 = "2026-12-20T10:00:00.000Z", T1 = "2026-12-20T10:01:00.000Z", T2 = "2026-12-20T10:02:00.000Z";
const directories: string[] = [], databases: Database.Database[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});
function databasePath(): string {
  const directory = mkdtempSync(join(tmpdir(), "worktree-control-remote-verification-"));
  directories.push(directory);
  return join(directory, "state.sqlite3");
}

/** Two projects and two agent accounts in a current database. */
function world() {
  const database = unmanagedFixtureDatabase(":memory:");
  databases.push(database);
  initializeSchema(database, true);
  seed(database);
  return { database, store: new RemoteVerificationQueries(database), connection: new RemoteConnectionQueries(database), authentication: new AuthenticationQueries(database) };
}
function seed(database: Database.Database): void {
  database.exec(`INSERT INTO remote_principals(id,kind,status) VALUES('agent-1','agent','active'),('agent-2','agent','active');
    INSERT INTO knowledge_projects(id,name,status,revision,created_at,updated_at) VALUES('project-a','A','active',1,'${T0}','${T0}'),('project-b','B','active',1,'${T0}','${T0}');`);
}
const worker = (overrides: Partial<RemoteWorkerRegistration> = {}): RemoteWorkerRegistration => ({
  id: "worker-1", name: "Worker", status: "active", accountId: "agent-1", generation: 1, registeredAt: T0, registeredBy: "installation", lastContactAt: null, ...overrides,
});
const project = (overrides: Partial<{ workerId: string; projectId: string; presetIds: string[] }> = {}) => ({ workerId: "worker-1", projectId: "project-a", presetIds: ["node:test"], ...overrides });
const request = (id: string, overrides: Partial<RemoteVerificationRequest> = {}): RemoteVerificationRequest => ({
  id, projectId: "project-a", workerId: "worker-1", requestedBy: "agent-1", commitSha: SHA, presetId: "node:test", phase: "pending", createdAt: T0, updatedAt: T0, ...overrides,
});
const attempt = (requestId: string, overrides: Partial<RemoteVerificationAttempt> = {}): RemoteVerificationAttempt => ({
  id: `attempt-${requestId}`, requestId, workerId: "worker-1", workerGeneration: 1, sequence: 1, phase: "assigned", version: 1, localRunId: null, executedCommitSha: null,
  failureKind: null, errorCode: null, acceptedAt: T1, lastReportedAt: T1, finishedAt: null, ...overrides,
});
/** The broker over these records, for a controller whose workers have accounts. */
const broker = ({ store, connection }: Pick<ReturnType<typeof world>, "store" | "connection">) =>
  new RemoteVerificationService(store, connection, { projectActive: () => true, workersHaveAccounts: true, agentAccount: () => true }, () => T2);
const phases = (database: Database.Database) => Object.fromEntries((database.prepare("SELECT id,phase FROM remote_verification_requests ORDER BY id").all() as Array<{ id: string; phase: string }>).map(row => [row.id, row.phase]));
const audits = (database: Database.Database, type: string) => (database.prepare("SELECT actor,details_json FROM controller_audit_events WHERE event_type=? ORDER BY id").all(type) as Array<{ actor: string; details_json: string }>)
  .map(row => ({ actor: row.actor, details: JSON.parse(row.details_json) as unknown }));

describe("remote worker registrations", () => {
  it("keeps a registration and its projects through a restart, with one audit event for each write", () => {
    const path = databasePath();
    const first = new SqliteStateStore(path);
    try {
      seed(ownedFixtureDatabase(first));
      expect(first.countRemoteWorkers()).toBe(0);
      first.saveRemoteWorkerRegistration(worker(), project(), "installation");
      first.saveRemoteWorkerRegistration(worker(), project({ projectId: "project-b", presetIds: ["node:lint", "node:test"] }), "installation");
      expect(audits(ownedFixtureDatabase(first), "remote.worker_registered")).toEqual([
        { actor: "installation", details: { workerId: "worker-1", name: "Worker", accountId: "agent-1", generation: 1, projectId: "project-a", presetIds: ["node:test"], closedAttempts: 0 } },
        { actor: "installation", details: { workerId: "worker-1", name: "Worker", accountId: "agent-1", generation: 1, projectId: "project-b", presetIds: ["node:lint", "node:test"], closedAttempts: 0 } },
      ]);
    } finally { first.close(); }
    const reopened = new SqliteStateStore(path);
    try {
      expect(reopened.getRemoteWorker("worker-1")).toEqual(worker());
      expect(reopened.getRemoteWorker("worker-2")).toBeNull();
      expect(reopened.countRemoteWorkers()).toBe(1);
      expect(reopened.listRemoteWorkerProjects({ workerId: "worker-1" })).toEqual([project(), project({ projectId: "project-b", presetIds: ["node:lint", "node:test"] })]);
      reopened.saveRemoteWorkerRegistration(worker(), project({ presetIds: [] }), "installation");
      expect(reopened.listRemoteWorkerProjects({ projectId: "project-a" })).toEqual([]);
      expect(reopened.listRemoteWorkerProjects({ projectId: "project-b" })).toHaveLength(1);
    } finally { reopened.close(); }
  });

  it("lists a project's workers by worker ID and only that project's", () => {
    const { store } = world();
    for (const id of ["worker-c", "worker-a", "worker-b"]) store.saveRemoteWorkerRegistration(worker({ id }), project({ workerId: id, projectId: id === "worker-b" ? "project-b" : "project-a" }), "installation");
    expect(store.listRemoteWorkerProjects({ projectId: "project-a" }).map(entry => entry.workerId)).toEqual(["worker-a", "worker-c"]);
  });

  it("counts the workers that are registered now and have a project", () => {
    const { database, store } = world(), old = legacyRemote(database);
    database.exec("INSERT INTO remote_principals(id,kind,status) VALUES('old-principal','worker','active')");
    old.worker("old", "old-principal");
    expect(store.countRemoteWorkers()).toBe(0);
    for (const id of ["one", "two", "three"]) for (const projectId of ["project-a", "project-b"]) store.saveRemoteWorkerRegistration(worker({ id }), project({ workerId: id, projectId }), "installation");
    expect(store.countRemoteWorkers()).toBe(3);
    store.saveRemoteWorkerRegistration(worker({ id: "two" }), project({ workerId: "two", presetIds: [] }), "installation");
    expect(store.countRemoteWorkers()).toBe(3);
    store.saveRemoteWorkerRegistration(worker({ id: "two" }), project({ workerId: "two", projectId: "project-b", presetIds: [] }), "installation");
    expect(store.countRemoteWorkers()).toBe(2);
    store.saveRemoteWorkerRegistration(worker({ id: "three", status: "revoked" }), project({ workerId: "three" }), "installation");
    expect(store.countRemoteWorkers()).toBe(1);
    expect(database.prepare("SELECT count(*) FROM remote_workers").pluck().get()).toBe(4);
  });

  it("changes the name, presets, status and projects without a new generation, and refuses another executor or a returning worker without one", () => {
    const { database, store } = world();
    store.saveRemoteWorkerRegistration(worker(), project(), "installation");
    store.createRemoteVerificationRequest(request("r"));
    store.createRemoteVerificationAttempt(attempt("r"));
    store.saveRemoteWorkerRegistration(worker({ name: "Renamed", registeredAt: T1 }), project({ presetIds: ["node:lint"] }), "agent-2");
    expect(store.getRemoteWorker("worker-1")).toEqual(worker({ name: "Renamed", registeredAt: T1 }));
    expect(store.getRemoteVerificationAttempt("attempt-r")).toEqual(attempt("r"));
    const before = database.prepare("SELECT * FROM remote_workers").all();
    expect(() => store.saveRemoteWorkerRegistration(worker({ accountId: "agent-2" }), project(), "installation")).toThrow("needs a new generation");
    expect(() => store.saveRemoteWorkerRegistration(worker({ generation: 0 }), project(), "installation")).toThrow("A registration needs a generation");
    expect(() => store.saveRemoteWorkerRegistration(worker(), project({ workerId: "worker-2" }), "installation")).toThrow("belongs to another worker");
    expect(database.prepare("SELECT * FROM remote_workers").all()).toEqual(before);
    store.saveRemoteWorkerRegistration(worker({ status: "revoked" }), project(), "installation");
    expect(() => store.saveRemoteWorkerRegistration(worker(), project(), "installation")).toThrow("needs a new generation");
    store.saveRemoteWorkerRegistration(worker({ generation: 2 }), project(), "installation");
    expect(() => store.saveRemoteWorkerRegistration(worker(), project(), "installation")).toThrow("needs a new generation");
    expect(store.getRemoteWorker("worker-1")).toMatchObject({ status: "active", generation: 2 });
  });

  it("closes the unfinished attempts of earlier generations as uncertain and their requests as completed, and nothing else", () => {
    const { database, store } = world();
    store.saveRemoteWorkerRegistration(worker(), project(), "installation");
    store.saveRemoteWorkerRegistration(worker({ id: "worker-2" }), project({ workerId: "worker-2" }), "installation");
    const open = ["assigned", "preparing", "running", "cancel_requested"] as const, finished = ["succeeded", "failed", "cancelled"] as const;
    for (const phase of [...open, "uncertain", ...finished] as const) {
      store.createRemoteVerificationRequest(request(phase));
      expect(store.createRemoteVerificationAttempt(attempt(phase))).toBe(true);
      const ended = (finished as readonly string[]).includes(phase);
      if (phase !== "assigned") expect(store.updateRemoteVerificationAttempt(attempt(phase, { phase, version: 2, lastReportedAt: T2, finishedAt: ended ? T2 : null }), 1, ended ? phase === "cancelled" ? "cancelled" : "completed" : "assigned")).toBe(true);
    }
    store.createRemoteVerificationRequest(request("waiting"));
    store.createRemoteVerificationRequest(request("other", { workerId: "worker-2" }));
    store.createRemoteVerificationAttempt(attempt("other", { workerId: "worker-2" }));
    const other = store.getRemoteVerificationAttempt("attempt-other"), ended = finished.map(phase => store.getRemoteVerificationAttempt(`attempt-${phase}`)), uncertain = store.getRemoteVerificationAttempt("attempt-uncertain");

    store.saveRemoteWorkerRegistration(worker({ accountId: "agent-2", generation: 2 }), project(), "installation");

    for (const phase of open) expect(store.getRemoteVerificationAttempt(`attempt-${phase}`), phase).toMatchObject({ phase: "uncertain", version: phase === "assigned" ? 2 : 3, workerGeneration: 1, finishedAt: null });
    expect(store.getRemoteVerificationAttempt("attempt-uncertain")).toEqual(uncertain);
    expect(finished.map(phase => store.getRemoteVerificationAttempt(`attempt-${phase}`))).toEqual(ended);
    expect(store.getRemoteVerificationAttempt("attempt-other")).toEqual(other);
    expect(phases(database)).toEqual({ assigned: "completed", preparing: "completed", running: "completed", cancel_requested: "completed", uncertain: "completed",
      succeeded: "completed", failed: "completed", cancelled: "cancelled", waiting: "pending", other: "assigned" });
    expect(audits(database, "remote.worker_registered").at(-1)!.details).toMatchObject({ generation: 2, accountId: "agent-2", closedAttempts: 4 });
    // An attempt of the new generation stays open when the registration is written again.
    store.createRemoteVerificationAttempt(attempt("waiting", { workerGeneration: 2 }));
    store.saveRemoteWorkerRegistration(worker({ accountId: "agent-2", generation: 2, name: "Renamed" }), project(), "installation");
    expect(store.getRemoteVerificationAttempt("attempt-waiting")).toMatchObject({ phase: "assigned", version: 1 });
  });

  it("gives a worker a quarantine revoked only the project it is registered for again, and keeps the projects of a replaced executor", () => {
    const w = world(), { database, store } = w, service = broker(w), commit = () => {};
    database.exec(`INSERT INTO knowledge_projects(id,name,status,revision,created_at,updated_at) VALUES('project-c','C','active',1,'${T0}','${T0}')`);
    const register = (projectId: string, accountId = "agent-1") => service.register({ projectId, workerId: "worker-1", name: "Worker", presetIds: ["node:test"], accountId, replaceExecutor: true }, "installation", commit);
    const live = () => store.listRemoteWorkerProjects({ workerId: "worker-1" }).map(entry => entry.projectId);
    const submit = (projectId: string) => service.submit({ projectId, workerId: "worker-1", commitSha: SHA, presetId: "node:test" }, "agent-1", commit);
    for (const id of ["project-a", "project-b", "project-c"]) register(id);
    register("project-a", "agent-2");
    expect(live()).toEqual(["project-a", "project-b", "project-c"]);
    store.createRemoteVerificationRequest(request("before", { projectId: "project-b" }));
    expect(service.candidates("worker-1")).toEqual([{ requestId: "before", projectId: "project-b" }]);

    initializeSchema(database, false, current => { inspectSchema(current); }, { acts: current => { quarantineAuthority(current, "00000000-0000-4000-8000-000000000000", "better-auth"); } });
    expect(store.getRemoteWorker("worker-1")).toMatchObject({ status: "revoked", generation: 3 });
    // The quarantine cancels what waited; another kind of revocation may leave a request behind.
    expect(phases(database)).toEqual({ before: "cancelled" });
    store.createRemoteVerificationRequest(request("left", { projectId: "project-b" }));

    expect(register("project-a")).toMatchObject({ generation: 4 });
    expect(live()).toEqual(["project-a"]);
    expect(() => submit("project-b")).toThrowError(expect.objectContaining({ code: "worker_unavailable" }));
    for (let poll = 0; poll < 2; poll++) expect(service.candidates("worker-1")).toEqual([]);
    const { id } = submit("project-a");
    expect([service.candidates("worker-1"), service.candidates("worker-1")].flat()).toContainEqual({ requestId: id, projectId: "project-a" });
    register("project-b");
    expect(live()).toEqual(["project-a", "project-b"]);
  });

  it("rolls the whole registration back when a part of it cannot be written", () => {
    const { database, store } = world();
    store.saveRemoteWorkerRegistration(worker(), project(), "installation");
    store.createRemoteVerificationRequest(request("r"));
    store.createRemoteVerificationAttempt(attempt("r"));
    const state = () => ["remote_workers", "remote_worker_projects", "remote_verification_requests", "remote_verification_attempts", "controller_audit_events"].map(table => database.prepare(`SELECT * FROM ${table}`).all());
    const before = state();
    expect(() => store.saveRemoteWorkerRegistration(worker({ generation: 2 }), project({ projectId: "no-project" }), "installation")).toThrow(/FOREIGN KEY/);
    database.exec("CREATE TEMP TRIGGER late BEFORE INSERT ON controller_audit_events BEGIN SELECT RAISE(ABORT,'late failure'); END");
    expect(() => store.saveRemoteWorkerRegistration(worker({ generation: 2 }), project(), "installation")).toThrow("late failure");
    expect(state()).toEqual(before);
  });

  it("reports a worker of an old release as revoked at generation 0, and registers the same ID over it, closing its old attempts", () => {
    const { database, store } = world(), old = legacyRemote(database);
    database.exec("INSERT INTO remote_principals(id,kind,status) VALUES('old-principal','worker','active')");
    old.identity("remote-a");
    old.worker("worker-1", "old-principal", "Old");
    old.request({ id: "old", identity: "remote-a", workerId: "worker-1", requestedBy: "agent-1", at: T0, phase: "assigned" });
    old.attempt({ id: "attempt-old", requestId: "old", workerId: "worker-1", phase: "running", at: T0 });
    expect(store.getRemoteWorker("worker-1")).toEqual({ id: "worker-1", name: "Old", status: "revoked", accountId: null, generation: 0, registeredAt: null, registeredBy: null, lastContactAt: null });
    expect(store.getRemoteVerificationAttempt("attempt-old")).toMatchObject({ workerGeneration: null, phase: "running" });
    store.saveRemoteWorkerRegistration(worker(), project(), "installation");
    expect(store.getRemoteWorker("worker-1")).toEqual(worker());
    expect(store.getRemoteVerificationAttempt("attempt-old")).toMatchObject({ workerGeneration: null, phase: "uncertain", version: 2 });
    expect(phases(database)).toEqual({ old: "completed" });
  });
});

describe("remote verification requests and attempts", () => {
  it("names the project of a new request, the mapped project of an old one and none for an unmapped one", () => {
    const { database, store } = world(), old = legacyRemote(database);
    store.saveRemoteWorkerRegistration(worker(), project(), "installation");
    old.identity("mapped"); old.identity("unmapped");
    database.exec(`UPDATE project_mapping_clock SET value=value+1 WHERE singleton=1;
      UPDATE remote_project_identities SET parent_project_id='project-b',mapping_version=(SELECT value FROM project_mapping_clock WHERE singleton=1) WHERE id='mapped'`);
    for (const identity of ["mapped", "unmapped"]) old.request({ id: `old-${identity}`, identity, workerId: "worker-1", requestedBy: "agent-1", at: T0, commitSha: SHA });
    for (const requestedBy of ["agent-1", "installation", "operator"]) store.createRemoteVerificationRequest(request(requestedBy, { requestedBy }));
    expect(store.getRemoteVerificationRequest("old-mapped")).toEqual(request("old-mapped", { projectId: "project-b" }));
    expect(store.getRemoteVerificationRequest("old-unmapped")).toEqual(request("old-unmapped", { projectId: null }));
    for (const requestedBy of ["agent-1", "installation", "operator"]) expect(store.getRemoteVerificationRequest(requestedBy)).toEqual(request(requestedBy, { requestedBy }));
    expect(store.getRemoteVerificationRequest("missing")).toBeNull();
    expect(() => store.createRemoteVerificationRequest(request("none", { projectId: null }))).toThrow("A new request needs a project.");
    expect(() => store.createRemoteVerificationRequest(request("identity", { projectId: "mapped" }))).toThrow(/FOREIGN KEY/);
  });

  it("creates one attempt for a pending request of its worker and assigns the request with it", () => {
    const { store } = world();
    store.saveRemoteWorkerRegistration(worker(), project(), "installation");
    store.createRemoteVerificationRequest(request("r"));
    store.createRemoteVerificationRequest(request("cancelled", { phase: "cancelled" }));
    expect(store.findRemoteVerificationAttemptForRequest("r")).toBeNull();
    expect(store.createRemoteVerificationAttempt(attempt("r", { workerId: "worker-2" }))).toBe(false);
    expect(store.createRemoteVerificationAttempt(attempt("cancelled"))).toBe(false);
    expect(store.createRemoteVerificationAttempt(attempt("missing"))).toBe(false);
    expect(store.getRemoteVerificationRequest("r")).toEqual(request("r"));
    expect(store.createRemoteVerificationAttempt(attempt("r"))).toBe(true);
    expect(store.createRemoteVerificationAttempt(attempt("r", { id: "second", sequence: 2 }))).toBe(false);
    expect(store.getRemoteVerificationRequest("r")).toEqual(request("r", { phase: "assigned", updatedAt: T1 }));
    expect(store.findRemoteVerificationAttemptForRequest("r")).toEqual(attempt("r"));
    expect(store.getRemoteVerificationAttempt("second")).toBeNull();
  });

  it("applies an attempt update only at the expected version, with the request's phase", () => {
    const { store } = world();
    store.saveRemoteWorkerRegistration(worker(), project(), "installation");
    store.createRemoteVerificationRequest(request("r"));
    store.createRemoteVerificationAttempt(attempt("r"));
    const failed = attempt("r", { phase: "failed", version: 2, localRunId: "run", executedCommitSha: SHA, failureKind: "execution", errorCode: "tests_failed", lastReportedAt: T2, finishedAt: T2 });
    expect(store.updateRemoteVerificationAttempt(failed, 2, "completed")).toBe(false);
    expect(store.getRemoteVerificationAttempt("attempt-r")).toEqual(attempt("r"));
    expect(store.getRemoteVerificationRequest("r")?.phase).toBe("assigned");
    expect(store.updateRemoteVerificationAttempt(failed, 1, "completed")).toBe(true);
    expect(store.getRemoteVerificationAttempt("attempt-r")).toEqual(failed);
    expect(store.getRemoteVerificationRequest("r")).toEqual(request("r", { phase: "completed", updatedAt: T2 }));
  });

  it("marks interrupted executions uncertain after a restart, and leaves an undelivered assignment, a requested cancellation and finished work", () => {
    const { database, store, connection } = world();
    store.saveRemoteWorkerRegistration(worker(), project(), "installation");
    for (const phase of ["assigned", "running", "cancel_requested", "succeeded"] as const) {
      store.createRemoteVerificationRequest(request(phase));
      store.createRemoteVerificationAttempt(attempt(phase));
      if (phase !== "assigned") store.updateRemoteVerificationAttempt(attempt(phase, { phase, version: 2 }), 1, phase === "succeeded" ? "completed" : "assigned");
    }
    // An old release's assignment has no generation, so no registration can receive it.
    const old = legacyRemote(database);
    old.identity("remote-a");
    old.request({ id: "legacy", identity: "remote-a", workerId: "worker-1", requestedBy: "agent-1", at: T0, phase: "assigned" });
    old.attempt({ id: "attempt-legacy", requestId: "legacy", workerId: "worker-1", phase: "assigned", at: T0 });
    expect(store.markRemoteVerificationAttemptsUncertain(T2)).toBe(2);
    expect(store.markRemoteVerificationAttemptsUncertain(T2)).toBe(0);
    expect(["running", "cancel_requested", "succeeded", "legacy"].map(phase => store.getRemoteVerificationAttempt(`attempt-${phase}`)?.phase)).toEqual(["uncertain", "cancel_requested", "succeeded", "uncertain"]);
    expect(store.getRemoteVerificationAttempt("attempt-assigned")).toEqual(attempt("assigned"));
    expect(connection.pendingRequests("worker-1")).toEqual(["assigned"]);
    expect(phases(database)).toEqual({ assigned: "assigned", running: "assigned", cancel_requested: "assigned", succeeded: "completed", legacy: "assigned" });
  });

  it("cancels an old release's work bound to a removed registration, and leaves requests for projects", () => {
    const store = new SqliteStateStore(databasePath());
    try {
      const database = ownedFixtureDatabase(store), old = legacyRemote(database);
      seed(database);
      const registration = addRegistration(store, { name: "App", repositoryPath: "/synthetic/app", port: 3210, executable: "node", args: [] }).id;
      const other = addRegistration(store, { name: "Other", repositoryPath: "/synthetic/other", port: 3211, executable: "node", args: [] }).id;
      store.saveRemoteWorkerRegistration(worker(), project(), "installation");
      store.createRemoteVerificationRequest(request("new"));
      old.identity("remote-a"); old.identity("remote-b");
      old.workerGrant("worker-1", "remote-a", registration, ["node:test"], T0);
      for (const identity of ["remote-a", "remote-b"]) old.request({ id: `pending-${identity}`, identity, workerId: "worker-1", requestedBy: "agent-1", at: T0 });
      old.request({ id: "running", identity: "remote-a", workerId: "worker-1", requestedBy: "agent-1", at: T0, phase: "assigned" });
      old.attempt({ id: "attempt-running", requestId: "running", workerId: "worker-1", phase: "running", at: T0 });
      store.removeProject(other, "local-user");
      expect(phases(database)).toEqual({ new: "pending", "pending-remote-a": "pending", "pending-remote-b": "pending", running: "assigned" });
      store.removeProject(registration, "local-user");
      expect(phases(database)).toEqual({ new: "pending", "pending-remote-a": "cancelled", "pending-remote-b": "pending", running: "assigned" });
      expect(store.getRemoteVerificationAttempt("attempt-running")).toMatchObject({ phase: "cancel_requested", version: 2 });
      expect(audits(database, "project.removed").map(event => event.details)).toEqual([
        expect.objectContaining({ cancelledRemoteRequests: 0, cancellationRequestedAttempts: 0 }), expect.objectContaining({ cancelledRemoteRequests: 1, cancellationRequestedAttempts: 1 })]);
    } finally { store.close(); }
  });
});

describe("a changed authentication generation", () => {
  const policy = (generation: number): AuthenticationPolicy => ({ mode: "token", token: null, generation });
  function submitted() {
    const w = world();
    w.authentication.saveAuthenticationPolicy(policy(1), "authentication.fixture", "fixture");
    w.store.saveRemoteWorkerRegistration(worker(), project(), "installation");
    for (const by of ["installation", "operator", "agent-1"]) for (const phase of ["pending", "assigned", "running", "finished"]) {
      const id = `${by}-${phase}`;
      w.store.createRemoteVerificationRequest(request(id, { requestedBy: by }));
      if (phase === "pending") continue;
      w.store.createRemoteVerificationAttempt(attempt(id));
      if (phase !== "assigned") w.store.updateRemoteVerificationAttempt(attempt(id, { phase: phase === "running" ? "running" : "succeeded", version: 2 }), 1, phase === "running" ? "assigned" : "completed");
    }
    return w;
  }
  const cancellations = (database: Database.Database) => database.prepare("SELECT request_id FROM remote_verification_cancellations ORDER BY request_id").pluck().all();

  it("cancels what the installation submitted and no worker confirmed, and leaves accounts, the local operator and running work", () => {
    const { database, store, connection, authentication } = submitted(), before = phases(database);
    // The same mode and generation once more take nothing back; the choice of another mode does (`authentication-queries.test.ts`).
    authentication.saveAuthenticationPolicy(policy(1), "authentication.fixture", "fixture");
    expect([phases(database), cancellations(database)]).toEqual([before, []]);
    authentication.saveAuthenticationPolicy(policy(2), "authentication.fixture", "fixture");
    expect(phases(database)).toEqual({ ...before, "installation-pending": "cancelled" });
    expect(cancellations(database)).toEqual(["installation-assigned", "installation-pending"]);
    // The assigned one ends when its worker receives the cancellation.
    expect(store.getRemoteVerificationAttempt("attempt-installation-assigned")).toMatchObject({ phase: "assigned", version: 1 });
    expect(connection.cancellationAttempts("worker-1")).toEqual(["attempt-installation-assigned"]);
    authentication.saveAuthenticationPolicy(policy(3), "authentication.fixture", "fixture");
    expect(cancellations(database)).toEqual(["installation-assigned", "installation-pending"]);
  });

  it("rolls the cancellations back with a policy that could not be saved", () => {
    const { database, authentication } = submitted(), before = phases(database);
    database.exec("CREATE TEMP TRIGGER late BEFORE INSERT ON controller_audit_events BEGIN SELECT RAISE(ABORT,'late failure'); END");
    expect(() => authentication.saveAuthenticationPolicy(policy(2), "authentication.fixture", "fixture")).toThrow("late failure");
    expect([phases(database), cancellations(database)]).toEqual([before, []]);
    expect(JSON.parse(database.prepare("SELECT value_json FROM controller_settings WHERE key='authentication'").pluck().get() as string)).toMatchObject({ generation: 1 });
  });
});

describe("the worker connection", () => {
  it("writes a contact time only when the stored one is older than 10 seconds or in the future", () => {
    const { database, store, connection } = world();
    store.saveRemoteWorkerRegistration(worker(), project(), "installation");
    const epoch = () => database.prepare("SELECT epoch FROM security_checkpoint WHERE singleton=1").pluck().get();
    const contact = (at: string) => { const before = epoch(); connection.contact("worker-1", at); return { written: epoch() !== before, stored: store.getRemoteWorker("worker-1")!.lastContactAt }; };
    expect(contact("2026-12-20T10:00:00.000Z")).toEqual({ written: true, stored: "2026-12-20T10:00:00.000Z" });
    expect(contact("2026-12-20T10:00:01.000Z")).toEqual({ written: false, stored: "2026-12-20T10:00:00.000Z" });
    expect(contact("2026-12-20T10:00:10.000Z")).toEqual({ written: false, stored: "2026-12-20T10:00:00.000Z" });
    expect(contact("2026-12-20T10:00:10.001Z")).toEqual({ written: true, stored: "2026-12-20T10:00:10.001Z" });
    expect(contact("2026-12-20T09:00:00.000Z")).toEqual({ written: true, stored: "2026-12-20T09:00:00.000Z" });
  });

  it("shows a worker each of its waiting requests once a round, however many wait", () => {
    const { store, connection } = world();
    store.saveRemoteWorkerRegistration(worker(), project(), "installation");
    // Pairs share a time, so a page also ends between two requests of one instant.
    const ids = Array.from({ length: 251 }, (_, index) => `waiting-${String(index).padStart(3, "0")}`);
    ids.forEach((id, index) => { const at = new Date(Date.parse(T0) + Math.ceil(index / 2) * 1000).toISOString(); store.createRemoteVerificationRequest(request(id, { createdAt: at, updatedAt: at })); });
    for (let round = 0; round < 2; round++) {
      const pages = Array.from({ length: 3 }, () => connection.pendingRequests("worker-1"));
      expect(pages.map(page => page.length)).toEqual([100, 100, 51]);
      expect(pages.flat()).toEqual(ids);
    }
  });

  it("pages pending requests and cancellations in bounds, so another worker's history never hides a worker's work", () => {
    const { store, connection } = world();
    for (const id of ["worker-1", "worker-2"]) store.saveRemoteWorkerRegistration(worker({ id }), project({ workerId: id }), "installation");
    const at = (index: number) => new Date(Date.parse(T0) + index * 1000).toISOString();
    for (let index = 0; index < 150; index++) store.createRemoteVerificationRequest(request(`other-${index}`, { workerId: "worker-2", createdAt: at(index), updatedAt: at(index) }));
    store.createRemoteVerificationRequest(request("mine", { createdAt: at(200), updatedAt: at(200) }));
    store.createRemoteVerificationRequest(request("assigned", { createdAt: at(201), updatedAt: at(201) }));
    store.createRemoteVerificationAttempt(attempt("assigned"));
    connection.requestCancellation("assigned", T2);
    expect(connection.pendingRequests("worker-1")).toEqual([]);
    expect(connection.pendingRequests("worker-1")).toEqual(["mine", "assigned"]);
    expect(connection.pendingRequests("worker-1")).toEqual([]);
    expect(connection.cancellationAttempts("worker-1")).toEqual(["attempt-assigned"]);
    expect(() => connection.cancellationAttempts("worker-1", 101)).toThrow(RangeError);
  });

  /** Requests of one worker in a row, each assigned, cancelled and with an execution whose end nobody knows. */
  function staleCancellations({ store, connection }: ReturnType<typeof world>, count: number, at: (index: number) => string) {
    return Array.from({ length: count }, (_, index) => {
      const id = `stale-${String(index).padStart(3, "0")}`;
      store.createRemoteVerificationRequest(request(id, { createdAt: at(index), updatedAt: at(index) }));
      store.createRemoteVerificationAttempt(attempt(id));
      store.updateRemoteVerificationAttempt(attempt(id, { phase: "uncertain", version: 2 }), 1, "assigned");
      connection.requestCancellation(id, T2);
      return `attempt-${id}`;
    });
  }

  it("pages cancellations round and round, and reaches a live one behind any number of stale ones", () => {
    const w = world(), { database, store, connection } = w;
    store.saveRemoteWorkerRegistration(worker(), project(), "installation");
    // Pairs share a time, so a page also ends between two requests of one instant.
    const at = (index: number) => new Date(Date.parse(T0) + Math.ceil(index / 2) * 1000).toISOString();
    const stale = staleCancellations(w, 150, at);
    store.createRemoteVerificationRequest(request("live", { createdAt: at(152), updatedAt: at(152) }));
    store.createRemoteVerificationAttempt(attempt("live"));
    store.updateRemoteVerificationAttempt(attempt("live", { phase: "running", version: 2 }), 1, "assigned");
    connection.requestCancellation("live", T2);
    const first = stale.slice(0, 100), second = [...stale.slice(100), "attempt-live"];
    for (let round = 0; round < 2; round++) {
      expect(connection.cancellationAttempts("worker-1"), `round ${round}`).toEqual(first);
      expect(connection.cancellationAttempts("worker-1"), `round ${round}`).toEqual(second);
    }
    expect(connection.cancellationAttempts("worker-2")).toEqual([]);
    // The cursor is the connection's own: a restarted controller begins with the first page.
    expect(connection.cancellationAttempts("worker-1")).toEqual(first);
    expect(new RemoteConnectionQueries(database).cancellationAttempts("worker-1")).toEqual(first);
  });

  it("sends the cancellation of an assignment with it when its attempt lies outside the page of cancellations", () => {
    const w = world(), { store, connection } = w, service = broker(w);
    for (const id of ["worker-1", "worker-2"]) store.saveRemoteWorkerRegistration(worker({ id }), project({ workerId: id }), "installation");
    const at = (index: number) => new Date(Date.parse(T0) + index * 1000).toISOString();
    // Another worker's waiting requests lie in the pages of requests and not in those of cancellations, so the two part.
    for (let index = 0; index < 110; index++) store.createRemoteVerificationRequest(request(`other-${index}`, { workerId: "worker-2", createdAt: at(index), updatedAt: at(index) }));
    const stale = staleCancellations(w, 120, index => at(200 + index));
    store.createRemoteVerificationRequest(request("target", { createdAt: at(400), updatedAt: at(400) }));
    store.createRemoteVerificationAttempt(attempt("target"));
    connection.requestCancellation("target", T2);
    const pages = vi.spyOn(connection, "cancellationAttempts");
    const poll = () => service.poll("worker-1", service.candidates("worker-1")[0]?.requestId ?? null, () => {});
    for (let turn = 0; turn < 2; turn++) expect(poll().assignments).toEqual([]);

    const { assignments, cancellations } = poll();
    expect(assignments).toMatchObject([{ requestId: "target", attemptId: "attempt-target" }]);
    expect(pages.mock.results.at(-1)!.value).toEqual(stale.slice(0, 99));
    expect(cancellations).toEqual(["attempt-target", ...stale.slice(0, 99)]);
    // The page gave up one place for it, and what stood there comes next.
    expect(poll()).toMatchObject({ assignments: [], cancellations: [...stale.slice(99), "attempt-target"] });
  });
});

describe("a project's requests, newest first", () => {
  const at = (index: number) => new Date(Date.parse(T0) + index * 1000).toISOString();
  const inA = { projectId: "project-a" };
  type World = ReturnType<typeof world>;
  function finish({ store }: Pick<World, "store">, id: string, phase: "succeeded" | "failed", change: Partial<RemoteVerificationAttempt> = {}) {
    const first = attempt(id, change);
    expect(store.createRemoteVerificationAttempt(first)).toBe(true);
    expect(store.updateRemoteVerificationAttempt({ ...first, phase, version: 2, finishedAt: T2 }, 1, "completed")).toBe(true);
  }
  function registered() {
    const w = world();
    for (const id of ["worker-1", "worker-2"]) for (const projectId of ["project-a", "project-b"]) w.store.saveRemoteWorkerRegistration(worker({ id }), project({ workerId: id, projectId }), "installation");
    return w;
  }
  /** Maps old remote identities to projects, as an upgrade act does. */
  function map(database: Database.Database, parents: ReadonlyArray<readonly [identity: string, parent: string]>) {
    database.exec("UPDATE project_mapping_clock SET value=value+1 WHERE singleton=1");
    const update = database.prepare("UPDATE remote_project_identities SET parent_project_id=?,mapping_version=(SELECT value FROM project_mapping_clock WHERE singleton=1) WHERE id=?");
    for (const [identity, parent] of parents) update.run(parent, identity);
  }
  /** Every page of a search, one after the other. */
  function pages(connection: RemoteConnectionQueries, search: RemoteRequestSearch, size: number): string[][] {
    const result: string[][] = [];
    for (let cursor: string | null = null;;) {
      const found = connection.projectRequests(search, cursor, size);
      if (!found) throw new Error("the cursor of the previous page was refused");
      if (found.length === 0) return result;
      result.push(found);
      cursor = found.at(-1)!;
    }
  }

  it("finds its own and its mapped identities' requests, under every filter and on every page, and nobody else's", () => {
    const w = registered(), { database, store, connection } = w, old = legacyRemote(database);
    for (const id of ["mapped-1", "mapped-2", "elsewhere", "unmapped"]) old.identity(id);
    map(database, [["mapped-1", "project-a"], ["mapped-2", "project-a"], ["elsewhere", "project-b"]]);
    const all: Array<{ id: string; at: string; project: string | null; by: string; worker: string; succeeded: boolean }> = [];
    const homes = [["project-a", null], ["project-b", null], ["project-a", "mapped-1"], ["project-a", "mapped-2"], ["project-b", "elsewhere"], [null, "unmapped"]] as const;
    for (let index = 0; index < 72; index++) {
      const [home, identity] = homes[index % homes.length], round = Math.floor(index / homes.length);
      // Three requests in a row share an instant, and an ID says nothing about the time.
      const row = { id: `r-${String((index * 29) % 72).padStart(2, "0")}`, at: at(Math.floor(index / 3)), project: home, by: round % 2 ? "agent-1" : "agent-2", worker: round % 3 ? "worker-1" : "worker-2", succeeded: false };
      if (identity) old.request({ id: row.id, identity, workerId: row.worker, requestedBy: row.by, at: row.at });
      else {
        store.createRemoteVerificationRequest(request(row.id, { projectId: home!, workerId: row.worker, requestedBy: row.by, createdAt: row.at, updatedAt: row.at }));
        if (round % 4 !== 3) { row.succeeded = round % 4 !== 0; finish(w, row.id, row.succeeded ? "succeeded" : "failed", { workerId: row.worker }); }
      }
      all.push(row);
    }
    for (const projectId of ["project-a", "project-b", "project-c"]) for (const requestedBy of [undefined, "agent-1", "operator"]) for (const workerId of [undefined, "worker-1", "missing"]) for (const succeeded of [undefined, true]) {
      const expected = all.filter(row => row.project === projectId && (!requestedBy || row.by === requestedBy) && (!workerId || row.worker === workerId) && (!succeeded || row.succeeded))
        .sort((left, right) => left.at === right.at ? left.id < right.id ? 1 : -1 : left.at < right.at ? 1 : -1).map(row => row.id);
      const search = { projectId, requestedBy, workerId, succeeded }, name = JSON.stringify(search);
      const found = pages(connection, search, 5);
      expect(found.flat(), name).toEqual(expected);
      expect(found.slice(0, -1).every(ids => ids.length === 5), name).toBe(true);
    }
    expect(connection.projectRequests(inA, null, 100)).toHaveLength(36);
  });

  it("continues only from a request of the same search", () => {
    const w = registered(), { store, connection } = w;
    store.createRemoteVerificationRequest(request("older"));
    store.createRemoteVerificationRequest(request("anchor", { createdAt: at(1) }));
    store.createRemoteVerificationRequest(request("foreign", { projectId: "project-b", createdAt: at(1) }));
    const searches: RemoteRequestSearch[] = [inA, { ...inA, requestedBy: "agent-1" }, { ...inA, workerId: "worker-1" }];
    for (const search of searches) expect(connection.projectRequests(search, "anchor", 21)).toEqual(["older"]);
    for (const [cursor, search] of [["missing", inA], ["foreign", inA], ["anchor", { projectId: "project-b" }], ["anchor", { ...inA, requestedBy: "agent-2" }],
      ["anchor", { ...inA, workerId: "worker-2" }], ["anchor", { ...inA, succeeded: true }]] as const) {
      expect(connection.projectRequests(search, cursor, 21), JSON.stringify([cursor, search])).toBeNull();
    }
    // The last one of all has an empty page after it.
    expect(connection.projectRequests(inA, "older", 21)).toEqual([]);
  });

  it("calls a request successful only by its latest attempt and under its worker's current registration", () => {
    const w = registered(), { database, store, connection } = w;
    const successes = () => connection.projectRequests({ ...inA, succeeded: true }, null, 21);
    for (const [index, id] of ["good", "failed", "repeated", "open"].entries()) store.createRemoteVerificationRequest(request(id, { createdAt: at(index) }));
    finish(w, "good", "succeeded"); finish(w, "failed", "failed"); finish(w, "repeated", "succeeded");
    expect(successes()).toEqual(["repeated", "good"]);
    database.prepare(`INSERT INTO remote_verification_attempts(id,request_id,worker_id,worker_generation,sequence,phase,version,accepted_at,last_reported_at)
      VALUES('again','repeated','worker-1',1,2,'failed',1,?,?)`).run(T2, T2);
    expect(successes()).toEqual(["good"]);
    // Another project or preset leaves the registration as it is; another executor does not.
    store.saveRemoteWorkerRegistration(worker(), project({ presetIds: ["node:lint"] }), "installation");
    expect(successes()).toEqual(["good"]);
    store.saveRemoteWorkerRegistration(worker({ generation: 2, accountId: "agent-2" }), project(), "installation");
    expect(successes()).toEqual([]);
    store.createRemoteVerificationAttempt(attempt("open", { workerGeneration: 2 }));
    store.updateRemoteVerificationAttempt(attempt("open", { workerGeneration: 2, phase: "succeeded", version: 2, finishedAt: T2 }), 1, "completed");
    expect(successes()).toEqual(["open"]);
    store.saveRemoteWorkerRegistration(worker({ generation: 2, accountId: "agent-2", status: "revoked" }), project(), "installation");
    expect(successes()).toEqual([]);
    expect(connection.projectRequests(inA, null, 21)).toEqual(["open", "repeated", "failed", "good"]);
  });

  it("merges any number of mapped identities in order, with two statements a page", () => {
    const { database, store, connection } = registered(), old = legacyRemote(database), identities = 300, all: Array<{ id: string; at: string }> = [];
    const name = (index: number) => `many-${String(index).padStart(3, "0")}`;
    const add = (id: string, second: number, identity?: string) => {
      const row = { id, at: at(second) };
      if (identity) old.request({ id, identity, workerId: "worker-1", requestedBy: "agent-1", at: row.at });
      else store.createRemoteVerificationRequest(request(id, { createdAt: row.at, updatedAt: row.at }));
      all.push(row);
    };
    for (let index = 0; index < identities; index++) old.identity(name(index));
    old.identity("empty");
    map(database, [...Array.from({ length: identities }, (_, index) => [name(index), "project-a"] as const), ["empty", "project-a"]]);
    // Each identity is in every round, in another order than its ID, and two of them share an instant.
    for (let round = 0; round < 2; round++) for (let index = 0; index < identities; index++) add(`${round}-${String((index * 7) % identities).padStart(3, "0")}`, round * identities + Math.floor(index / 2), name((index * 7) % identities));
    // One identity alone has the newest page, and the project a request between the rounds and the oldest one.
    for (let index = 0; index < 30; index++) add(`burst-${String(index).padStart(2, "0")}`, 1000 + index, name(150));
    add("project-middle", 200); add("project-oldest", -1);
    const expected = all.sort((left, right) => left.at === right.at ? left.id < right.id ? 1 : -1 : left.at < right.at ? 1 : -1).map(row => row.id);
    expect(pages(connection, inA, 50).flat()).toEqual(expected);
    expect(pages(connection, { ...inA, workerId: "worker-1", requestedBy: "agent-1" }, 200).flat()).toEqual(expected);

    const prepare = vi.spyOn(database, "prepare");
    expect(connection.projectRequests(inA, null, 21)).toEqual(expected.slice(0, 21));
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(connection.projectRequests(inA, expected[20]!, 21)).toEqual(expected.slice(21, 42));
    expect(prepare).toHaveBeenCalledTimes(3);
  });

  it("looks for successes among the 200 newest requests of the search after the cursor, of all sources together", () => {
    const w = registered(), { database, store, connection } = w, old = legacyRemote(database);
    old.identity("mapped-1"); old.identity("mapped-2");
    map(database, [["mapped-1", "project-a"], ["mapped-2", "project-a"]]);
    // By position from the newest: successes at 0, 200 and 201. Between them old requests of two identities, and failures of the project by another worker.
    const own = (id: string, position: number, phase: "succeeded" | "failed", workerId = "worker-1") => {
      store.createRemoteVerificationRequest(request(id, { workerId, createdAt: at(1000 - position) }));
      finish(w, id, phase, { workerId });
    };
    own("first", 0, "succeeded");
    for (let position = 1; position < 200; position++) {
      if (position % 2) old.request({ id: `old-${position}`, identity: position % 4 === 1 ? "mapped-1" : "mapped-2", workerId: "worker-1", requestedBy: "agent-1", at: at(1000 - position), phase: "completed" });
      else own(`failed-${position}`, position, "failed", "worker-2");
    }
    own("edge", 200, "succeeded"); own("beyond", 201, "succeeded");
    const successes = (cursor: string | null, change: Partial<RemoteRequestSearch> = {}) => connection.projectRequests({ ...inA, succeeded: true, ...change }, cursor, 21);
    expect(successes(null)).toEqual(["first"]);
    expect(successes("first")).toEqual(["edge"]);
    expect(successes("edge")).toEqual(["beyond"]);
    expect(successes("beyond")).toEqual([]);
    // Requests of another worker do not use up the window of this one's.
    expect(successes(null, { workerId: "worker-1" })).toEqual(["first", "edge", "beyond"]);
    expect(successes(null, { workerId: "worker-2" })).toEqual([]);
    // A cursor is still one of the search's own successes, wherever it lies.
    expect(successes("failed-2")).toBeNull();
    expect(successes("edge", { workerId: "worker-2" })).toBeNull();
    // The complete history has no such window.
    expect(pages(connection, inA, 21).flat()).toHaveLength(202);
  });

  it("finds a project's rare success whatever succeeded elsewhere, and pages many of them", () => {
    const w = registered(), { store, connection } = w;
    store.createRemoteVerificationRequest(request("here"));
    finish(w, "here", "succeeded");
    for (let index = 0; index < 201; index++) {
      const id = `there-${String(index).padStart(3, "0")}`;
      store.createRemoteVerificationRequest(request(id, { projectId: "project-b", createdAt: at(index) }));
      finish(w, id, "succeeded");
    }
    for (const search of [inA, { ...inA, workerId: "worker-1" }]) {
      expect(connection.projectRequests({ ...search, succeeded: true }, null, 21)).toEqual(["here"]);
      expect(connection.projectRequests({ ...search, succeeded: true }, "here", 21)).toEqual([]);
    }
    const inB = { projectId: "project-b", succeeded: true };
    expect(pages(connection, inB, 21).flat()).toEqual(Array.from({ length: 201 }, (_, index) => `there-${String(200 - index).padStart(3, "0")}`));
    const page = broker(w).list(inB, undefined);
    expect([page.items.length, page.nextCursor]).toEqual([20, "there-181"]);
  });

  it("reads one page of requests and no report, also for a success that is not there", () => {
    const w = registered(), { database, store, connection } = w;
    for (let index = 0; index < 25; index++) { store.createRemoteVerificationRequest(request(`r-${String(index).padStart(2, "0")}`, { createdAt: at(index) })); finish(w, `r-${String(index).padStart(2, "0")}`, "failed"); }
    connection.requestCancellation("r-24", T2);
    const prepare = vi.spyOn(database, "prepare"), requests = vi.spyOn(store, "getRemoteVerificationRequest");
    const page = broker(w).list(inA, undefined);
    expect(page.items.map(item => item.request.id)).toEqual(Array.from({ length: 20 }, (_, index) => `r-${String(24 - index).padStart(2, "0")}`));
    expect(page.nextCursor).toBe("r-05");
    expect(page.items[0]).toMatchObject({ cancellationRequested: true, attempt: { phase: "failed" }, executionUncertain: false });
    expect(page.items[1]!.cancellationRequested).toBe(false);
    expect(requests).toHaveBeenCalledTimes(20);
    expect(broker(w).list({ ...inA, cursor: "r-05" }, undefined)).toMatchObject({ items: [4, 3, 2, 1, 0].map(index => ({ request: { id: `r-0${index}` } })), nextCursor: null });
    expect(() => broker(w).list({ ...inA, cursor: "missing" }, undefined)).toThrowError(expect.objectContaining({ code: "invalid_cursor" }));
    const statements = () => prepare.mock.calls.map(([sql]) => String(sql));
    expect(statements().some(sql => sql.includes("remote_verification_requests_history"))).toBe(true);
    expect(statements().join()).not.toContain("remote_verification_reports");
    prepare.mockClear();
    expect(connection.projectRequests({ ...inA, workerId: "worker-1", succeeded: true }, null, 21)).toEqual([]);
    expect(statements()).toHaveLength(2);
    expect(statements().join()).not.toContain("remote_verification_reports");
  });

  it("seeks each source by the index of the filters, in order, without a scan or a sort of its history", () => {
    const { database } = registered();
    const values = { projectId: "project-a", requestedBy: "agent-1", workerId: "worker-1", ids: "[]", at: T0, id: "r", limit: 21, window: 21 };
    const plan = (sql: string) => database.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(values) as Array<{ id: number; parent: number; detail: string }>;
    const tables = /^SCAN (?:h|r|i|a|w|remote_\w+)\b/;
    for (const requestedBy of [undefined, "agent-1"]) for (const workerId of [undefined, "worker-1"]) {
      const index = `remote_verification_requests_history${workerId ? "_worker" : ""}${requestedBy ? "_submitter" : ""}`;
      const equal = ["project_id=?", "identity_project_id=?", ...(workerId ? ["worker_id=?"] : []), ...(requestedBy ? ["requested_by=?"] : [])], before = "(created_at,id)<(?,?)";
      const seek = (...columns: string[]) => `SEARCH h USING COVERING INDEX ${index} (${columns.join(" AND ")})`;
      for (const continued of [false, true]) {
        const rows = plan(requestHistorySql({ projectId: "project-a", requestedBy, workerId }, continued)), name = rows.map(row => row.detail).join("\n");
        const seeks = rows.filter(row => row.detail.startsWith("SEARCH h "));
        // The project's newest, an identity's newest, and the next one of either.
        const first = continued ? seek(...equal, before) : seek(...equal);
        expect(seeks.map(row => row.detail).sort(), name).toEqual([first, first, seek(...equal, before)].sort());
        // Nothing beside a seek, such as a sort, inside its subquery.
        for (const each of seeks) expect(rows.filter(row => row.parent === each.parent), name).toEqual([each]);
        expect(rows.filter(row => row.detail.startsWith("SEARCH r ")).map(row => row.detail), name).toEqual(Array(3).fill("SEARCH r USING INTEGER PRIMARY KEY (rowid=?)"));
        expect(rows.filter(row => row.detail.startsWith("SEARCH i ")).map(row => row.detail), name).toEqual(["SEARCH i USING COVERING INDEX remote_project_identities_parent (parent_project_id=?)"]);
        expect(rows.filter(row => tables.test(row.detail)), name).toEqual([]);
      }
      for (const succeeded of [undefined, true]) {
        // The given requests are looked up by ID; only they are sorted.
        const selection = plan(requestSelectionSql({ projectId: "project-a", requestedBy, workerId, succeeded })).map(row => row.detail), name = selection.join("\n");
        expect(selection.some(detail => /^SEARCH r USING .*INDEX \S+ \(id=\?\)/.test(detail)), name).toBe(true);
        expect(selection, name).toContain("SEARCH i USING COVERING INDEX remote_project_identities_parent (parent_project_id=? AND id=?)");
        expect(selection.filter(detail => tables.test(detail)), name).toEqual([]);
      }
    }
  });
});

describe("the historical migrations of remote verification", () => {
  it("repairs the launch preset when upgrading a database from the pre-merge remote branch", () => {
    const path = databasePath();
    const store = new SqliteStateStore(path);
    const projectId = addRegistration(store, { name: "Local checkout", repositoryPath: "/code/project", port: 3210, executable: "pnpm", args: ["run", "dev"] }).id;
    store.close();

    const branchDatabase = unmanagedFixtureDatabase(path);
    stripMigrationProvenance(branchDatabase);
    branchDatabase.exec(`
      DELETE FROM schema_migrations WHERE version >= 15;
      INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (13, 'now'), (14, 'now');
      ALTER TABLE projects DROP COLUMN launch_preset;
    `);
    branchDatabase.close();

    establishFixtureSecurity(path);
    const upgraded = openStoreAt49(path);
    expect(upgraded.getProject(projectId)?.launchPreset).toBe("auto");
    upgraded.close();

    const inspected = unmanagedFixtureDatabase(path, { readonly: true });
    expect(inspected.prepare("SELECT 1 FROM schema_migrations WHERE version = 15").get()).toBeTruthy();
    inspected.close();
  });

  it("records and safely replays remote verification migrations", () => {
    const path = databasePath();
    new SqliteStateStore(path).close();
    const first = unmanagedFixtureDatabase(path);
    expect(first.prepare("SELECT 1 FROM schema_migrations WHERE version = 13").get()).toBeTruthy();
    expect(first.prepare("SELECT 1 FROM schema_migrations WHERE version = 14").get()).toBeTruthy();
    expect(first.prepare("SELECT 1 FROM schema_migrations WHERE version = 15").get()).toBeTruthy();
    stripMigrationProvenance(first);
    first.prepare("DELETE FROM schema_migrations WHERE version >= 14").run();
    first.close();

    establishFixtureSecurity(path);
    openStoreAt49(path).close();
    const replayed = unmanagedFixtureDatabase(path, { readonly: true });
    expect(replayed.prepare("SELECT version FROM schema_migrations WHERE version IN (14, 15) ORDER BY version").all())
      .toEqual([{ version: 14 }, { version: 15 }]);
    expect(replayed.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'remote_verification_requests'").get())
      .toEqual({ name: "remote_verification_requests" });
    expect(replayed.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'remote_verification_attempts'").get())
      .toEqual({ name: "remote_verification_attempts" });
    replayed.close();
  });
});

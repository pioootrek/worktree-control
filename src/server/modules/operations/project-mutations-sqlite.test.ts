// test-tier: heavy (durable SQLite stores)
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import { projectMutationPorts } from "@/server/bootstrap/project-mutations";
import { ProjectLaunchCommandResolver } from "@/server/launch-command";
import { EXPECTED_PROJECT_TRANSFER_IDS } from "@/server/transports/project-transfer-expectations-fixture";
import type { Worktree } from "@/shared/contracts";
import type { PublicOperationError } from "@/shared/contracts/operations";
import { projectMutationIds, type ProjectMutationId, type ProjectMutationResults } from "@/shared/contracts/project-mutations";
import { none, NOW } from "./adapters/credential-verifier-fixture";
import type { AuthenticationContext } from "./authentication-context";
import { answer, knowledgeFixture, type GrantRows, type KnowledgeFixture } from "./knowledge-writes-fixture";
import type { AnyOperation } from "./operation";
import { createProjectMutations, type ProjectMutationPorts } from "./project-mutations";

/**
 * D3-3a end to end: the six project and registration mutation definitions
 * (`createProjectMutations`), built here directly over bootstrap's real ports
 * (`projectMutationPorts`) on the real SQLite store under strict admission,
 * released by the real composition's runner (`buildOperationsRuntime`) with
 * its grants, verifiers, resolver and retention. Writes go through
 * `mutationRelease`; replays by key through `mutationRelease` and `run`.
 * Since D3-3b the composition registers its own six definitions; this suite's
 * runtime has no project mutation options, so those answer unavailable and
 * the definitions under test stay this suite's own.
 *
 * Focus: `project.create` with and without its first registration,
 * `registration.attach`, `project.archive` and `project.restore`; move and
 * detach are another suite's. Everything is synthetic: temporary data, state
 * and key paths, synthetic accounts and grants, repositories that are empty
 * directories with a `package.json`, a Git double that canonicalizes a path
 * to itself and can be held, and a port probe over a set of busy ports. No
 * process is started and no host port is bound.
 *
 * Every Git call and port probe records the gate's count of admitted core
 * participants at that moment; each test ends by showing it was always zero
 * (preparation holds no database admission), that every lease the ports
 * handed out was released, that no registration hold was taken and that no
 * legacy Knowledge idempotency row exists.
 */

const P = "project-a", Q = "project-b";
const iso = (ms: number) => new Date(ms).toISOString();
/** Project grants rows, written directly: no release command grants a project role yet. */
const grants: GrantRows = {
  insert: (database, account, role, projectId) => database.prepare(
    "INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,?,'project',?,?)").run(account, role, projectId, iso(NOW)),
  remove: (database, account, role) => {
    if (role) database.prepare("DELETE FROM account_grants WHERE account_id=? AND role=?").run(account, role);
    else database.prepare("DELETE FROM account_grants WHERE account_id=?").run(account);
  },
};
const fixtures: KnowledgeFixture[] = [];
afterEach(() => { for (const f of fixtures.splice(0)) f.cleanup(); });

type Composition = Extract<ReturnType<typeof buildOperationsRuntime>, { supported: true }>;
type Row = Record<string, unknown>;
type Sent = Awaited<ReturnType<KnowledgeFixture["release"]>>;
const notStarted = (category: string, status: number, reason: string) => answer(category, status, reason, "none", "not_started");
const FORBIDDEN = notStarted("forbidden", 403, "permission_denied");
const NOT_FOUND = notStarted("not_found", 404, "resource_not_found");
const conflict = (reason: string) => notStarted("conflict", 409, reason);
const refusedWith = (error: PublicOperationError): Sent => ({ result: { status: "committed" }, writes: [{ kind: "refuse", value: error, admitted: 1 }] });

async function world() {
  const f = await knowledgeFixture("better-auth", { humans: true, grants }); fixtures.push(f);
  const built = buildOperationsRuntime(f.runtimeOptions());
  if (!built.supported) throw new Error("expected a supported mode");
  const c: Composition = built;
  const mint = async (listener: "api" | "mcp" | "unix", presented = none(), session: Parameters<Composition["mint"]>[2] = null) => {
    const minted = await c.mint(listener, presented, session, {});
    if (!minted.ok) throw new Error(`mint refused: ${minted.error.reason}`);
    return minted.context;
  };
  const offline = async () => {
    const minted = await c.mintOffline(() => true, {});
    if (!minted.ok) throw new Error(`offline mint refused: ${minted.error.reason}`);
    return minted.context;
  };
  const all = (statement: string, ...values: unknown[]) => f.admitted(() => f.database.prepare(statement).all(...values) as Row[]);
  /** A human with a fresh provider session and optional project grants; `admin` adds the installation role. */
  const person = async (id: string, roles: ReadonlyArray<[role: string, projectId: string]> = [], admin = false) => {
    const h = await f.human(id, roles);
    if (admin) await f.admitted(() => f.database.prepare(
      "INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,'admin','installation',NULL,?)").run(id, iso(NOW)));
    return mint("api", h.presented, h.session);
  };
  /** An agent over MCP; `admin` stores the installation role, which an agent can never hold. */
  const agent = async (id: string, roles: ReadonlyArray<[role: string, projectId: string]> = [], admin = false) => {
    const presented = await f.agent(id, roles);
    if (admin) await f.admitted(() => f.database.prepare(
      "INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,'admin','installation',NULL,?)").run(id, iso(NOW)));
    return mint("mcp", presented);
  };

  /** A synthetic repository: an empty directory with the `package.json` the launch resolver reads. */
  const repo = (name: string) => {
    const path = join(f.root, "repos", name);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "package.json"), JSON.stringify({ scripts: { dev: "next dev" } }));
    return path;
  };

  // Host work: every call records the admitted core participants it ran beside.
  const gitCalls: string[] = [];
  const admittedDuringHostWork: number[] = [];
  const held = new Map<string, { reached: () => void; wait: Promise<void> }>();
  /** Holds the next Git discovery of `path` until `release()`; `reached` settles when it started. */
  const hold = (path: string) => {
    let reached!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { reached = resolve; });
    const wait = new Promise<void>(resolve => { release = resolve; });
    held.set(path, { reached, wait });
    return { reached: started, release };
  };
  const git = {
    canonicalRepositoryPath: async (path: string) => {
      gitCalls.push(path);
      admittedDuringHostWork.push(f.store.admissionSnapshot().coreActive);
      const gate = held.get(path);
      if (gate) {
        held.delete(path);
        gate.reached();
        await gate.wait;
        admittedDuringHostWork.push(f.store.admissionSnapshot().coreActive);
      }
      return path;
    },
    list: async (path: string): Promise<Worktree[]> =>
      [{ path, head: "0".repeat(40), shortHead: "0000000", branch: "main", detached: false, locked: false, prunable: false, dirty: false }],
  };
  const busy = new Set<number>();
  const probed: number[] = [];
  const isPortAvailable = async (port: number) => {
    probed.push(port);
    admittedDuringHostWork.push(f.store.admissionSnapshot().coreActive);
    return !busy.has(port);
  };
  const notified: string[] = [];
  const registrationHolds: string[] = [];
  let sequence = 0;
  const ports = projectMutationPorts(f.store, {
    git, commands: new ProjectLaunchCommandResolver(), isPortAvailable,
    id: () => `gen-${++sequence}`,
    acquireRegistration: async id => { registrationHolds.push(id); return { release() { /* never taken by these four */ } }; },
    changed: (projectId, registrationId, operationId) => { notified.push(`${operationId} ${projectId} ${registrationId}`); },
  });
  // Observes the leases the real ports hand to the runner; every call is passed through unchanged.
  const leases = { opened: 0, released: 0 };
  const observed: ProjectMutationPorts = {
    principal: id => ports.principal(id),
    prepare: async (request, signal) => {
      const lease = await ports.prepare(request, signal);
      leases.opened += 1;
      return { release() { leases.released += 1; lease.release(); } };
    },
    execute: (request, scope) => ports.execute(request, scope),
    changed: (request, result, resources) => ports.changed(request, result, resources),
  };
  const ops = createProjectMutations(observed);

  const send = (id: ProjectMutationId, context: AuthenticationContext, raw: unknown, key?: string): Promise<Sent> =>
    f.release(c.runner, ops[id] as unknown as AnyOperation, context, raw, key === undefined ? {} : { idempotencyKey: key });

  const audits = () => all("SELECT event_type,actor,details_json,created_at FROM controller_audit_events WHERE event_type IN ('project.created','registration.attached') ORDER BY id")
    .then(rows => rows.map(row => ({ event: row.event_type, actor: row.actor, at: row.created_at, details: JSON.parse(String(row.details_json)) as Row })));
  const history = () => all("SELECT project_id,record_kind,record_id,operation,principal_id,authentication_method,revision,created_at FROM knowledge_history WHERE record_kind='project' ORDER BY id");
  const projects = () => all("SELECT id,name,status,revision,created_at,updated_at FROM knowledge_projects ORDER BY id");
  const registrations = () => all(`SELECT id,name,repository_path,port,launch_preset,executable,args_json,selected_worktree_path,parent_project_id,mapping_version
    FROM projects ORDER BY id`);
  const grantRows = () => all("SELECT account_id,role,scope_kind,project_id FROM account_grants ORDER BY rowid");
  const keyed = async (key: string) => (await f.records()).filter(record => record.startsWith(`${key} `));
  /** Every durable effect these operations can have, and the notifications. */
  const durable = async () => ({
    projects: await projects(), registrations: await registrations(), audits: await audits(), history: await history(), grants: await grantRows(),
    notified: [...notified],
  });
  /** `durable` and the host work, the leases and the retained records: what a replay must leave alone. */
  const evidence = async () => ({ ...await durable(), git: [...gitCalls], probed: [...probed], leases: { ...leases }, records: await f.records() });

  /**
   * One fresh keyed success, committed once inside admission. Then, after the
   * clock moved, the same key through `mutationRelease` and `run` gives the
   * identical receipt with no Git work, probe, preparation, write, history
   * row or notification. Returns the receipt.
   */
  const succeed = async <N extends ProjectMutationId>(id: N, context: AuthenticationContext, raw: unknown, key: string, principal: string) => {
    const first = await send(id, context, raw, key);
    expect(first.result, id).toEqual({ status: "committed" });
    expect(first.writes, id).toEqual([{ kind: "commit", value: expect.anything(), admitted: 1 }]);
    const value = first.writes[0].value as ProjectMutationResults[N];
    expect(await keyed(key), id).toEqual([`${key} ${principal} completed`]);
    const after = await evidence();
    f.clock.now += 1_000;
    expect(await send(id, context, raw, key), id).toEqual(first);
    expect(await c.runner.run(ops[id] as never, context, raw, { idempotencyKey: key }), id).toEqual({ ok: true, value, replayed: true });
    expect(await evidence(), id).toEqual(after);
    return value;
  };
  /** One refusal written inside admission, with no durable effect and no retained record of its key. */
  const refuse = async (id: ProjectMutationId, context: AuthenticationContext, raw: unknown, key: string | undefined, error: PublicOperationError) => {
    const before = await durable();
    expect(await send(id, context, raw, key), `${id} ${error.reason}`).toEqual(refusedWith(error));
    expect(await durable(), `${id} ${error.reason}`).toEqual(before);
    if (key !== undefined) expect(await keyed(key)).toEqual([]);
  };
  /** The invariants every test ends with. */
  const settled = async () => {
    expect(admittedDuringHostWork.length).toBeGreaterThan(0);
    expect(admittedDuringHostWork.every(count => count === 0)).toBe(true);
    expect(leases.released).toBe(leases.opened);
    expect(registrationHolds).toEqual([]);
    expect(await f.legacyIdempotency()).toBe(0);
  };

  return {
    f, c, ops, mint, offline, person, agent, repo, hold, gitCalls, busy, probed, notified, leases, admittedDuringHostWork,
    send, succeed, refuse, settled, durable, keyed, audits, history, projects, registrations, grantRows,
  };
}

const create = (name: string, registration?: Row) => registration === undefined ? { name } : { name, registration };
const node = (repositoryPath: string, extra: Row = {}) => ({ repositoryPath, launchPreset: "node", ...extra });
const npm = JSON.stringify(["run", "dev"]);

describe("project mutations over the real store, ports, runner and composition", () => {
  it("builds six definitions over the real ports beside the six the composition registers as its own", async () => {
    const w = await world();
    expect(Object.keys(w.ops)).toEqual([...projectMutationIds]);
    for (const id of projectMutationIds) {
      const operation = w.ops[id];
      expect(operation.id, id).toBe(id);
      expect(operation.kind, id).toBe("mutation");
      expect(operation.retain, id).toBe(true);
      expect(operation.excludedListeners, id).toEqual(["worker"]);
      expect(typeof operation.acquire, id).toBe(id === "project.archive" || id === "project.restore" ? "undefined" : "function");
      // D3-3b: the composition registers the same declaration, but never this suite's instance.
      const registered = w.c.registry.get(id);
      expect(registered, id).toBeDefined();
      expect(registered, id).not.toBe(operation);
      expect(registered?.kind, id).toBe("mutation");
      expect(registered?.excludedListeners, id).toEqual(["worker"]);
      expect(w.c.registry.availableOn(id, "worker"), id).toBe(false);
    }
    // Exactly these six and the create from a bundle (D3-10b): no other project write and no other registration operation is registered.
    const projectWrites = w.c.registry.ids().filter(id => id.startsWith("registration.") || (id.startsWith("project.") && w.c.registry.get(id)?.kind === "mutation"));
    expect(projectWrites).toEqual([...projectMutationIds, ...EXPECTED_PROJECT_TRANSFER_IDS.filter(id => id.startsWith("project."))].sort());
    // The composed six run over the runtime's unavailable ports here: each refuses before any effect.
    const before = await w.durable();
    const operator = await w.mint("unix");
    expect(await w.c.runner.run(w.c.registry.get("project.create") as never, operator, create("Alpha", node(w.repo("composed")))))
      .toEqual({ ok: false, error: { category: "unavailable", status: 503, reason: "project_mutations_unavailable", retry: "none", effect: "not_started" } });
    expect(await w.durable()).toEqual(before);
    expect(w.gitCalls).toEqual([]);
    expect(w.probed).toEqual([]);
  });

  it("creates a project with its first registration, alone through the socket and alone under the offline lock, granting nothing", async () => {
    const w = await world();
    const { f } = w;
    const ada = await w.person("ada", [], true);
    const alpha = w.repo("alpha");
    const grantsBefore = await w.grantRows();

    // An installation admin with no project grant; the name is trimmed and shared by the registration.
    const at = iso(f.clock.now);
    const first = await w.succeed("project.create", ada, create("  Alpha  ", node(alpha)), "k-create-1", "account:ada");
    const PID = first.project.projectId, RID = first.registration!.registrationId, version = first.registration!.mappingVersion;
    expect([PID, RID]).toEqual(["gen-1", "gen-2"]);
    expect(first).toEqual({
      project: { projectId: PID, name: "Alpha", status: "active", revision: 1 },
      registration: { registrationId: RID, projectId: PID, name: "Alpha", port: 3000, mappingVersion: version },
    });
    expect(Number.isSafeInteger(version) && version > 0).toBe(true);
    expect((await w.projects()).find(row => row.id === PID)).toEqual({ id: PID, name: "Alpha", status: "active", revision: 1, created_at: at, updated_at: at });
    // The parent is set in the registration's insert; the receipt's version is the stored stamp.
    expect(await w.registrations()).toEqual([{ id: RID, name: "Alpha", repository_path: alpha, port: 3000, launch_preset: "node", executable: "npm", args_json: npm,
      selected_worktree_path: alpha, parent_project_id: PID, mapping_version: version }]);
    expect(await w.audits()).toEqual([{ event: "project.created", actor: "ada", at, details: { projectId: PID, revision: 1, status: "active",
      registration: { registrationId: RID, repositoryPath: alpha, port: 3000, launchPreset: "node", mappingVersion: version } } }]);
    expect(w.notified).toEqual([`project.create ${PID} ${RID}`]);
    expect(w.gitCalls).toEqual([alpha]);
    expect(w.probed).toEqual([3000]);
    expect(w.leases).toEqual({ opened: 1, released: 1 });

    // The local operator over the private socket: a bare project, still prepared once, with no Git work.
    const operator = await w.mint("unix");
    const atBeta = iso(f.clock.now);
    const beta = await w.succeed("project.create", operator, create("Beta"), "k-create-2", "operator");
    expect(beta).toEqual({ project: { projectId: "gen-3", name: "Beta", status: "active", revision: 1 }, registration: null });
    expect((await w.audits()).at(-1)).toEqual({ event: "project.created", actor: "operator", at: atBeta,
      details: { projectId: "gen-3", revision: 1, status: "active", registration: null } });
    expect(w.notified.at(-1)).toBe("project.create gen-3 null");

    // Under the offline controller lock: the same author, its own key.
    const lock = await w.offline();
    const atGamma = iso(f.clock.now);
    const gamma = await w.succeed("project.create", lock, create("Gamma"), "k-create-3", "operator");
    expect(gamma).toEqual({ project: { projectId: "gen-4", name: "Gamma", status: "active", revision: 1 }, registration: null });
    expect((await w.audits()).at(-1)).toEqual({ event: "project.created", actor: "operator", at: atGamma,
      details: { projectId: "gen-4", revision: 1, status: "active", registration: null } });
    expect(w.notified).toEqual([`project.create ${PID} ${RID}`, "project.create gen-3 null", "project.create gen-4 null"]);
    expect(w.gitCalls).toEqual([alpha]);
    expect(w.leases).toEqual({ opened: 3, released: 3 });

    // No project grant is created for anyone; the admin manages the new project through its installation role.
    expect(await w.grantRows()).toEqual(grantsBefore);
    const archived = await w.succeed("project.archive", ada, { projectId: PID, expectedRevision: 1 }, "k-archive-new", "account:ada");
    expect(archived).toEqual({ project: { projectId: PID, name: "Alpha", status: "archived", revision: 2 } });
    expect(await w.grantRows()).toEqual(grantsBefore);
    await w.settled();
  });

  it("attaches a registration under its parent for a maintainer, and refuses agents, other projects and grants that confer nothing", async () => {
    const w = await world();
    const { f } = w;
    const bob = await w.person("bob", [["maintainer", P]]);
    const web = w.repo("web");

    const at = iso(f.clock.now);
    const attached = await w.succeed("registration.attach", bob, { projectId: P, name: " Web ", ...node(web) }, "k-attach-1", "account:bob");
    const version = attached.registration.mappingVersion;
    expect(attached).toEqual({ registration: { registrationId: "gen-1", projectId: P, name: "Web", port: 3000, mappingVersion: version } });
    expect(await w.registrations()).toEqual([{ id: "gen-1", name: "Web", repository_path: web, port: 3000, launch_preset: "node", executable: "npm", args_json: npm,
      selected_worktree_path: web, parent_project_id: P, mapping_version: version }]);
    expect(await w.audits()).toEqual([{ event: "registration.attached", actor: "bob", at,
      details: { projectId: P, registration: { registrationId: "gen-1", repositoryPath: web, port: 3000, launchPreset: "node", mappingVersion: version } } }]);
    expect(w.notified).toEqual([`registration.attach ${P} gen-1`]);
    // Attaching changes neither the project's revision nor its grants.
    expect((await w.projects()).find(row => row.id === P)).toMatchObject({ status: "active", revision: 1 });

    const other = w.repo("other");
    const raw = (projectId: string) => ({ projectId, name: "Other", ...node(other) });
    const git = w.gitCalls.length, leases = { ...w.leases };
    // An agent with the operator role sees the project but cannot manage it.
    const bot = await w.agent("bot", [["operator", P]]);
    await w.refuse("registration.attach", bot, raw(P), "k-bot", FORBIDDEN);
    // On a project it holds nothing on, the project is invisible.
    await w.refuse("registration.attach", bot, raw(Q), "k-bot", NOT_FOUND);
    // A maintainer of another project, and a grant on a project that does not exist.
    const carol = await w.person("carol", [["maintainer", Q]]);
    await w.refuse("registration.attach", carol, raw(P), "k-carol", NOT_FOUND);
    await w.refuse("registration.attach", bob, raw("project-missing"), "k-missing", NOT_FOUND);
    // project.create needs the installation permission: a plain human, a maintainer and an agent whose stored admin role it can never hold.
    const dave = await w.person("dave");
    await w.refuse("project.create", dave, create("Nope", node(other)), "k-dave", FORBIDDEN);
    await w.refuse("project.create", bob, create("Nope"), "k-bob-create", FORBIDDEN);
    const eve = await w.agent("eve", [], true);
    await w.refuse("project.create", eve, create("Nope", node(other)), "k-eve", FORBIDDEN);
    // Every refusal came from the decision before preparation: no Git work, no lease.
    expect(w.gitCalls.length).toBe(git);
    expect(w.leases).toEqual(leases);
    await w.settled();
  });

  it("archives and restores with the expected revision, records history and author, and refuses stale, repeated and archived writes", async () => {
    const w = await world();
    const { f } = w;
    const bob = await w.person("bob", [["maintainer", P]]);
    const operator = await w.mint("unix");
    const baseline = (await w.history()).length;
    const web = w.repo("web");

    // No preparation: archive and restore take no lease.
    const atArchive = iso(f.clock.now);
    const archived = await w.succeed("project.archive", bob, { projectId: P, expectedRevision: 1 }, "k-archive", "account:bob");
    expect(archived).toEqual({ project: { projectId: P, name: P, status: "archived", revision: 2 } });
    expect((await w.projects()).find(row => row.id === P)).toMatchObject({ status: "archived", revision: 2, updated_at: atArchive });
    expect(w.notified).toEqual([`project.archive ${P} null`]);
    expect(w.leases).toEqual({ opened: 0, released: 0 });

    await w.refuse("project.archive", bob, { projectId: P, expectedRevision: 2 }, "k-again", conflict("project_already_archived"));
    // A registration is never attached to an archived project; refused in preparation's own snapshot, before any Git work.
    await w.refuse("registration.attach", bob, { projectId: P, name: "Web", ...node(web) }, "k-attach", conflict("project_archived"));
    expect(w.gitCalls).toEqual([]);
    // A stale revision, then the same key with the current one: a refused key is free again.
    await w.refuse("project.restore", operator, { projectId: P, expectedRevision: 1 }, "k-restore", conflict("revision_conflict"));
    const atRestore = iso(f.clock.now);
    const restored = await w.succeed("project.restore", operator, { projectId: P, expectedRevision: 2 }, "k-restore", "operator");
    expect(restored).toEqual({ project: { projectId: P, name: P, status: "active", revision: 3 } });
    await w.refuse("project.restore", operator, { projectId: P, expectedRevision: 3 }, "k-restore-again", conflict("project_already_active"));
    await w.refuse("project.archive", bob, { projectId: P, expectedRevision: 2 }, "k-stale", conflict("revision_conflict"));

    // The history rows name the trusted author and method of each write, never input.
    expect((await w.history()).slice(baseline)).toEqual([
      { project_id: P, record_kind: "project", record_id: P, operation: "archived", principal_id: "bob", authentication_method: "provider_session", revision: 2, created_at: atArchive },
      { project_id: P, record_kind: "project", record_id: P, operation: "updated", principal_id: "operator", authentication_method: "local_socket", revision: 3, created_at: atRestore },
    ]);
    expect(w.notified).toEqual([`project.archive ${P} null`, `project.restore ${P} null`]);
    // The archive receipt stays what it was, though the project is active again.
    expect(await w.send("project.archive", bob, { projectId: P, expectedRevision: 1 }, "k-archive"))
      .toEqual({ result: { status: "committed" }, writes: [{ kind: "commit", value: archived, admitted: 1 }] });
    // An agent with the operator role cannot archive.
    const bot = await w.agent("bot", [["operator", P]]);
    await w.refuse("project.archive", bot, { projectId: P, expectedRevision: 3 }, "k-bot", FORBIDDEN);
    // Active again, the refused attach key is free: one attach gives the closing check a sample of host work.
    await w.succeed("registration.attach", bob, { projectId: P, name: "Web", ...node(web) }, "k-attach", "account:bob");
    await w.settled();
  });

  it("without a key each request is a fresh effect and nothing is retained", async () => {
    const w = await world();
    const ada = await w.person("ada", [], true);
    const dave = await w.person("dave");
    const records = await w.f.records();
    const one = await w.send("project.create", ada, create("Solo"));
    const two = await w.send("project.create", ada, create("Solo"));
    expect(one.writes).toEqual([{ kind: "commit", value: { project: { projectId: "gen-1", name: "Solo", status: "active", revision: 1 }, registration: null }, admitted: 1 }]);
    expect(two.writes).toEqual([{ kind: "commit", value: { project: { projectId: "gen-2", name: "Solo", status: "active", revision: 1 }, registration: null }, admitted: 1 }]);
    expect((await w.audits()).map(row => row.details.projectId)).toEqual(["gen-1", "gen-2"]);
    expect(w.notified).toEqual(["project.create gen-1 null", "project.create gen-2 null"]);
    await w.refuse("project.create", dave, create("Solo"), undefined, FORBIDDEN);
    const web = w.repo("web");
    expect((await w.send("registration.attach", ada, { projectId: P, name: "Web", ...node(web) })).writes.map(write => write.kind)).toEqual(["commit"]);
    expect(await w.f.records()).toEqual(records);
    expect(w.leases).toEqual({ opened: 3, released: 3 });
    await w.settled();
  });

  it("selects ports from the snapshot and the probe, never probes for the none preset and refuses taken ports and paths", async () => {
    const w = await world();
    const ada = await w.person("ada", [], true);
    const [a, b, c, d, e, g] = ["a", "b", "c", "d", "e", "g"].map(name => w.repo(name));
    w.busy.add(3000).add(3001);

    // Managed: the first configured-free port the probe finds free.
    const first = await w.succeed("project.create", ada, create("A", node(a)), "k-a", "account:ada");
    expect(first.registration?.port).toBe(3002);
    expect(w.probed).toEqual([3000, 3001, 3002]);
    // None: the first unconfigured port, in use on the host or not, with no probe and no command.
    const unmanaged = await w.succeed("project.create", ada, create("B", { repositoryPath: b, launchPreset: "none" }), "k-b", "account:ada");
    expect(unmanaged.registration?.port).toBe(3000);
    expect(w.probed).toEqual([3000, 3001, 3002]);
    expect((await w.registrations()).find(row => row.id === unmanaged.registration?.registrationId))
      .toMatchObject({ port: 3000, launch_preset: "none", executable: "", args_json: "[]", repository_path: b });

    // An explicit port already configured is refused from the snapshot, before any Git work.
    const git = w.gitCalls.length;
    await w.refuse("project.create", ada, create("C", node(c, { port: 3000 })), "k-c", conflict("port_assigned"));
    expect(w.gitCalls.length).toBe(git);
    // An explicit managed port in use on the host.
    w.busy.add(4100);
    await w.refuse("project.create", ada, create("D", node(d, { port: 4100 })), "k-d", conflict("port_unavailable"));
    expect(w.probed.at(-1)).toBe(4100);
    // The same port for the none preset: allowed, never probed.
    const probes = w.probed.length;
    const explicit = await w.succeed("project.create", ada, create("E", { repositoryPath: e, launchPreset: "none", port: 4100 }), "k-e", "account:ada");
    expect(explicit.registration?.port).toBe(4100);
    expect(w.probed.length).toBe(probes);
    // Configured ports are skipped without a probe; busy ones are probed and passed over.
    const next = await w.succeed("project.create", ada, create("G", node(g)), "k-g", "account:ada");
    expect(next.registration?.port).toBe(3003);
    expect(w.probed.slice(probes)).toEqual([3001, 3003]);
    // A repository registered once is refused for a second registration, and the refused key is free again.
    await w.refuse("registration.attach", ada, { projectId: P, name: "Again", ...node(a) }, "k-c", conflict("repository_registered"));
    const attached = await w.succeed("registration.attach", ada, { projectId: P, name: "C", ...node(c) }, "k-c", "account:ada");
    expect(attached.registration).toMatchObject({ projectId: P, name: "C", port: 3004 });
    expect((await w.registrations()).map(row => row.port).sort()).toEqual([3000, 3002, 3003, 3004, 4100]);
    await w.settled();
  });

  it("holds no admission during a held Git discovery, and a revoke during it is refused at the recheck with no effect and a reusable key", async () => {
    const w = await world();
    const { f } = w;
    const bob = await w.person("bob", [["maintainer", P]]);
    const web = w.repo("web");
    const raw = { projectId: P, name: "Web", ...node(web) };

    const gate = w.hold(web);
    const pending = w.send("registration.attach", bob, raw, "k-held");
    await gate.reached;
    // Authorized and reserved before preparation; the discovery runs with no admitted participant.
    expect(await w.keyed("k-held")).toEqual(["k-held account:bob reserved"]);
    expect(f.store.admissionSnapshot().coreActive).toBe(0);
    // Read and written while the discovery is held: the revoke, then every durable row the attempt could change.
    await f.revoke("bob");
    const before = await w.durable();
    gate.release();
    expect(await pending).toEqual(refusedWith(NOT_FOUND));
    expect(await w.durable()).toEqual(before);
    expect(await w.keyed("k-held")).toEqual([]);
    expect(w.leases).toEqual({ opened: 1, released: 1 });
    expect(w.gitCalls).toEqual([web]);

    // Granted again, the same key runs a fresh attempt.
    await f.grant("bob", "maintainer", P);
    const attached = await w.succeed("registration.attach", bob, raw, "k-held", "account:bob");
    expect(attached.registration).toMatchObject({ projectId: P, name: "Web", port: 3000 });
    expect(w.gitCalls).toEqual([web, web]);
    await w.settled();
  });

  it("refuses a port taken and a parent archived after the snapshot before the commit point, with no partial effect and a reusable key", async () => {
    const w = await world();
    const { f } = w;
    const ada = await w.person("ada", [], true);
    const bob = await w.person("bob", [["maintainer", P]]);
    const [gamma, delta, web] = ["gamma", "delta", "web"].map(name => w.repo(name));

    // Gamma's snapshot is taken with no registration; while its Git work is held, Delta completes and takes port 3000.
    const gate = w.hold(gamma);
    const pending = w.send("project.create", ada, create("Gamma", node(gamma)), "k-gamma");
    await gate.reached;
    const delta3000 = await w.succeed("project.create", ada, create("Delta", node(delta)), "k-delta", "account:ada");
    expect(delta3000.registration?.port).toBe(3000);
    const before = await w.durable();
    gate.release();
    // The writer's preflight sees the stored port: refused before the commit point; no project, registration or audit row.
    expect(await pending).toEqual(refusedWith(conflict("port_assigned")));
    expect(await w.durable()).toEqual(before);
    expect((await w.projects()).some(row => row.name === "Gamma")).toBe(false);
    expect(await w.keyed("k-gamma")).toEqual([]);
    // The same key again: a fresh snapshot, the next port.
    const retried = await w.succeed("project.create", ada, create("Gamma", node(gamma)), "k-gamma", "account:ada");
    expect(retried).toMatchObject({ project: { name: "Gamma" }, registration: { name: "Gamma", port: 3001 } });

    // The parent is archived while the attach's Git work is held.
    const attachGate = w.hold(web);
    const raw = { projectId: P, name: "Web", ...node(web) };
    const attaching = w.send("registration.attach", bob, raw, "k-web");
    await attachGate.reached;
    await f.setProjectStatus(P, "archived");
    const registrations = await w.registrations(), audits = await w.audits(), notified = [...w.notified];
    attachGate.release();
    expect(await attaching).toEqual(refusedWith(conflict("project_archived")));
    expect(await w.registrations()).toEqual(registrations);
    expect(await w.audits()).toEqual(audits);
    expect(w.notified).toEqual(notified);
    expect(await w.keyed("k-web")).toEqual([]);
    await f.setProjectStatus(P, "active");
    const attached = await w.succeed("registration.attach", bob, raw, "k-web", "account:bob");
    expect(attached.registration).toMatchObject({ projectId: P, name: "Web", port: 3002 });
    expect(w.leases).toEqual({ opened: 5, released: 5 });
    await w.settled();
  });
});

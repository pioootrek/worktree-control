// test-tier: heavy (durable SQLite stores)
import { afterEach, describe, expect, it } from "vitest";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import { projectMutationPorts, type ProjectMutationOptions } from "@/server/bootstrap/project-mutations";
import type { NewRegistration } from "@/server/infrastructure/sqlite/project-creation-queries";
import type { PublicOperationError } from "@/shared/contracts/operations";
import { OPERATOR_PRINCIPAL_ID } from "@/shared/contracts/operator-provenance";
import type { ProjectMutationRequest } from "@/shared/contracts/project-mutations";
import { none, NOW, presentedBearer } from "./adapters/credential-verifier-fixture";
import type { AuthenticationContext } from "./authentication-context";
import { answer, knowledgeFixture, type GrantRows, type KnowledgeFixture, type Mode, type Written } from "./knowledge-writes-fixture";
import { createProjectMutations, type ProjectMutationPorts, type ProjectMutationScope } from "./project-mutations";

/**
 * D3-3a: `registration.move` and `registration.detach` end to end over the
 * real SQLite store, resolver, grants, verifiers and retention, released
 * through `mutationRelease` as the transports will call it. The definitions
 * are unmounted, so each world builds them here from the bootstrap ports
 * (`createProjectMutations(projectMutationPorts(store, options))`); a case
 * that changes access after the commit point wraps only `execute`, as the
 * `knowledge.approve_memory` suite does. Registrations are synthetic rows
 * stamped by the real mapping clock (the creation writer, or a raw insert for
 * a parentless one); no Git, launch resolution or project process runs. The
 * registration hold and the change notification are recording fakes of the
 * two bootstrap options. Every answer is compared with its five public fields;
 * mappings, audits, grants, Knowledge projects and the operations
 * idempotency records are read through the real gate.
 */
/** Project grants rows, written directly, as in the Knowledge suites. */
const grants: GrantRows = {
  insert: (database, account, role, projectId) => database.prepare(
    "INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,?,'project',?,?)").run(account, role, projectId, new Date(NOW).toISOString()),
  remove: (database, account, role) => {
    if (role) database.prepare("DELETE FROM account_grants WHERE account_id=? AND role=?").run(account, role);
    else database.prepare("DELETE FROM account_grants WHERE account_id=?").run(account);
  },
};
const fixtures: KnowledgeFixture[] = [];
afterEach(() => { for (const f of fixtures.splice(0)) f.cleanup(); });

type Composition = Extract<ReturnType<typeof buildOperationsRuntime>, { supported: true }>;
type Row = Record<string, unknown>;
type Released = { result: unknown; writes: Written[] };
type Roles = Array<[role: string, projectId: string]>;
type Transition = "registration.move" | "registration.detach";
type Execute = (base: ProjectMutationPorts, request: ProjectMutationRequest, scope: ProjectMutationScope) => ReturnType<ProjectMutationPorts["execute"]>;
interface Mapping { parent: string | null; incarnation: number; version: number; port: number }

const iso = (time: number) => new Date(time).toISOString();
const committed = { status: "committed" };
const notStarted = (category: string, status: number, reason: string, retry = "none") => answer(category, status, reason, retry, "not_started");
const afterCommit = (category: string, status: number, reason: string) => answer(category, status, reason, "none", "committed");
const refused = (value: PublicOperationError) => [{ kind: "refuse", value, admitted: 1 }];
/** `mutationRelease` hands `commit` the projected public DTO itself, as the transports deliver it. */
const released = (value: unknown) => [{ kind: "commit", value, admitted: 1 }];
const MASKED = notStarted("not_found", 404, "resource_not_found");
const DENIED = notStarted("forbidden", 403, "permission_denied");
const CHANGED = notStarted("conflict", 409, "resource_changed");
const VERSION_CONFLICT = notStarted("conflict", 409, "mapping_version_conflict");

const moveInput = (registrationId: string, expectedMappingVersion: number, destinationProjectId: string) => ({ registrationId, expectedMappingVersion, destinationProjectId });
const detachInput = (registrationId: string, expectedMappingVersion: number) => ({ registrationId, expectedMappingVersion });
const name = (registrationId: string) => `Registration ${registrationId}`;
const movedTo = (registrationId: string, projectId: string, port: number, mappingVersion: number) =>
  ({ registration: { registrationId, projectId, name: name(registrationId), port, mappingVersion } });
const detachedFrom = (registrationId: string, projectId: string | null) => ({ registrationId, projectId, detached: true });

/** Move and detach prepare no registration: any Git or launch call is a defect of the ports. */
const NO_GIT = {
  canonicalRepositoryPath: () => { throw new Error("no Git discovery in this suite"); },
  list: () => { throw new Error("no Git discovery in this suite"); },
} as unknown as ProjectMutationOptions["git"];
const NO_COMMANDS: ProjectMutationOptions["commands"] = { resolve: () => { throw new Error("no launch resolution in this suite"); } };

async function world(mode: Mode = "better-auth") {
  const f = await knowledgeFixture(mode, { humans: mode === "better-auth", grants }); fixtures.push(f);
  const built = buildOperationsRuntime(f.runtimeOptions());
  if (!built.supported) throw new Error("expected a supported mode");
  const c: Composition = built;
  const mint = async (listener: "api" | "mcp" | "unix", presented = none(), session: Parameters<Composition["mint"]>[2] = null) => {
    const minted = await c.mint(listener, presented, session, {});
    if (!minted.ok) throw new Error(`mint refused: ${minted.error.reason}`);
    return minted.context;
  };

  /** The registration hold: every acquisition and every release call, in order, and the holds currently live. */
  const holds = { acquired: [] as string[], released: [] as string[], active: new Set<string>(), busy: new Set<string>() };
  /** Runs inside the hold's acquisition, outside admission, before it answers. */
  const hooks: { acquiring: ((registrationId: string) => Promise<void>) | null } = { acquiring: null };
  /** `operationId projectId registrationId` per notification of the ports. */
  const notified: string[] = [];
  const options: ProjectMutationOptions = {
    git: NO_GIT, commands: NO_COMMANDS,
    id: () => { throw new Error("move and detach generate no IDs"); },
    async acquireRegistration(registrationId) {
      holds.acquired.push(registrationId);
      if (hooks.acquiring) await hooks.acquiring(registrationId);
      if (holds.busy.has(registrationId)) return null;
      holds.active.add(registrationId);
      // Every call is recorded, so a second release would show.
      return { release: () => { holds.active.delete(registrationId); holds.released.push(registrationId); } };
    },
    changed: (projectId, registrationId, operationId) => { notified.push(`${operationId} ${String(projectId)} ${String(registrationId)}`); },
  };
  /** The six definitions over fresh bootstrap ports; `execute` optionally wrapped around the real one. */
  const ops = (execute?: Execute) => {
    const base = projectMutationPorts(f.store, options);
    return createProjectMutations(execute ? { ...base, execute: (request, scope) => execute(base, request, scope) } : base);
  };
  const standard = ops();
  const call = (id: Transition, context: AuthenticationContext, raw: unknown, key?: string, operations = standard): Promise<Released> =>
    f.release(c.runner, operations[id], context, raw, key === undefined ? {} : { idempotencyKey: key });
  const move = (context: AuthenticationContext, raw: unknown, key?: string, operations = standard) => call("registration.move", context, raw, key, operations);
  const detach = (context: AuthenticationContext, raw: unknown, key?: string, operations = standard) => call("registration.detach", context, raw, key, operations);

  /** A human account with project roles and a provider session. */
  const person = async (id: string, roles: Roles) => {
    const h = await f.human(id, roles);
    return mint("api", h.presented, h.session);
  };
  /** An agent with an active token and project roles, over MCP. */
  const bot = async (id: string, roles: Roles) => mint("mcp", await f.agent(id, roles));
  /** Deletes one account's grants on one project. Must run inside an admitted phase. */
  const cut = (account: string, projectId: string) => {
    f.database.prepare("DELETE FROM account_grants WHERE account_id=? AND project_id=?").run(account, projectId);
  };

  const readMapping = (id: string): Mapping | null =>
    (f.database.prepare("SELECT parent_project_id AS parent,incarnation,mapping_version AS version,port FROM projects WHERE id=?").get(id) as Mapping | undefined) ?? null;
  const mapping = (id: string) => f.admitted(() => readMapping(id));
  let nextPort = 41_000;
  /** A synthetic registration stamped by the mapping clock, under `parent` or parentless; returns its mapping version. */
  const register = (id: string, parent: string | null) => f.admitted((): number => {
    const port = nextPort++;
    const row: NewRegistration = {
      id, name: name(id), repositoryPath: `/synthetic/${id}`, selectedWorktreePath: `/synthetic/${id}-worktree`, port,
      launchPreset: "node", godotWeb: null, executable: "/usr/bin/node", args: ["server.js", "--port", String(port)],
    };
    if (parent !== null) return f.store.projectCreationWriter().attach(parent, row, "fixture", iso(NOW));
    f.database.prepare(`INSERT INTO projects(id,name,repository_path,port,launch_preset,executable,args_json,healthcheck_path,startup_timeout_ms,
        selected_worktree_path,created_at,updated_at,parent_project_id) VALUES(?,?,?,?,'node',?,?,'/',45000,?,?,?,NULL)`)
      .run(row.id, row.name, row.repositoryPath, row.port, row.executable, JSON.stringify(row.args), row.selectedWorktreePath, iso(NOW), iso(NOW));
    const stamped = readMapping(id);
    if (!stamped || stamped.parent !== null || stamped.version < 1) throw new Error("parentless registration not stamped");
    return stamped.version;
  });
  /** A Knowledge project written through the store. */
  const project = (id: string, status: "active" | "archived") => f.admitted(() => {
    f.store.saveKnowledgeProject({ id, name: id, status, revision: 1, createdAt: iso(NOW), updatedAt: iso(NOW) }, "fixture");
  });

  /** The registration transitions' audit rows. */
  const audits = () => f.admitted(() => (f.database.prepare(
    "SELECT event_type,actor,details_json,created_at FROM controller_audit_events WHERE event_type IN ('registration.moved','project.removed') ORDER BY id").all() as
    Array<{ event_type: string; actor: string; details_json: string; created_at: string }>)
    .map(row => ({ event: row.event_type, actor: row.actor, details: JSON.parse(row.details_json) as Row, at: row.created_at })));
  /** Everything a move or detach could write, and the records. */
  const snapshot = () => f.admitted(() => ({
    registrations: f.database.prepare("SELECT * FROM projects ORDER BY id").all(),
    projects: f.database.prepare("SELECT * FROM knowledge_projects ORDER BY id").all(),
    grants: f.database.prepare("SELECT * FROM account_grants ORDER BY account_id,role,project_id").all(),
    clock: (f.database.prepare("SELECT value FROM project_mapping_clock WHERE singleton=1").get() as { value: number }).value,
    audits: f.database.prepare("SELECT * FROM controller_audit_events WHERE event_type IN ('registration.moved','project.removed') ORDER BY id").all(),
    records: f.database.prepare("SELECT * FROM operation_idempotency ORDER BY operation_id,principal,idempotency_key").all(),
  }));
  /** The retained record of a key: its state, result and confirmed transitions, as stored. */
  const retained = (key: string) => f.admitted(() => (f.database.prepare(
    "SELECT operation_id,state,result_json,transitions_json FROM operation_idempotency WHERE idempotency_key=? ORDER BY principal").all(key) as
    Array<{ operation_id: string; state: string; result_json: string | null; transitions_json: string | null }>)
    .map(row => ({
      operation: row.operation_id, state: row.state,
      result: row.result_json === null ? null : JSON.parse(row.result_json) as unknown,
      transitions: row.transitions_json === null ? null : JSON.parse(row.transitions_json) as unknown,
    })));
  return { f, c, mint, holds, hooks, notified, ops, move, detach, person, bot, cut, mapping, register, project, audits, snapshot, retained };
}

const notices = (operation: Transition, registrationId: string, ...projects: Array<string | null>) =>
  projects.map(projectId => `${operation} ${String(projectId)} ${registrationId}`);

describe("registration.move over SQLite and real grants", () => {
  it("a maintainer of both projects moves it once under one hold: new parent and stamp, one audit, grants untouched, one notice per parent; the replay repeats it without work", async () => {
    const w = await world();
    const v1 = await w.register("reg-1", "project-a");
    const ada = await w.person("ada", [["maintainer", "project-a"], ["maintainer", "project-b"]]);
    const before = await w.snapshot();
    let heldDuringEffect: boolean | null = null;
    const observed = w.ops((base, request, scope) => {
      heldDuringEffect = w.holds.active.has((request.input as { registrationId: string }).registrationId);
      return base.execute(request, scope);
    });
    const first = await w.move(ada, moveInput("reg-1", v1, "project-b"), "k", observed);
    expect(first.result).toEqual(committed);
    expect(heldDuringEffect).toBe(true);
    const after = await w.mapping("reg-1");
    expect(after).toEqual({ parent: "project-b", incarnation: v1, version: expect.any(Number), port: 41_000 });
    const v2 = after!.version;
    expect(v2).toBeGreaterThan(v1);
    expect(first.writes).toEqual(released(movedTo("reg-1", "project-b", 41_000, v2)));
    expect(await w.audits()).toEqual([{ event: "registration.moved", actor: "ada", at: iso(NOW), details: {
      registrationId: "reg-1", fromProjectId: "project-a", toProjectId: "project-b", previousMappingVersion: v1, mappingVersion: v2, unlinkedRuntimeLinks: 0,
    } }]);
    const now = await w.snapshot();
    // No grant, Knowledge project or revision changes; the clock issued exactly the new stamp.
    expect(now.grants).toEqual(before.grants);
    expect(now.projects).toEqual(before.projects);
    expect(now.clock).toBe(v2);
    // The retained result is the released one, retained once, with the confirmed resulting resolution of the source.
    expect(await w.f.records()).toEqual(["k account:ada completed"]);
    expect(await w.retained("k")).toEqual([{ operation: "registration.move", state: "completed", result: movedTo("reg-1", "project-b", 41_000, v2),
      transitions: { source: expect.objectContaining({ projectId: "project-b", version: v2 }) } }]);
    expect(w.notified).toEqual(notices("registration.move", "reg-1", "project-a", "project-b"));
    expect(w.holds).toMatchObject({ acquired: ["reg-1"], released: ["reg-1"] });
    expect(w.holds.active.size).toBe(0);

    // The replay: the same answer from the record; no hold, write, audit or notice.
    expect(await w.move(ada, moveInput("reg-1", v1, "project-b"), "k")).toEqual(first);
    expect(await w.mapping("reg-1")).toEqual(after);
    expect(await w.audits()).toHaveLength(1);
    expect(w.notified).toHaveLength(2);
    expect(w.holds).toMatchObject({ acquired: ["reg-1"], released: ["reg-1"] });
    // An unkeyed repeat runs fresh: the observed version is gone, refused before the commit point.
    expect((await w.move(ada, moveInput("reg-1", v1, "project-b"))).writes).toEqual(refused(VERSION_CONFLICT));
    expect(await w.mapping("reg-1")).toEqual(after);
    expect(await w.audits()).toHaveLength(1);
    expect(w.notified).toHaveLength(2);
    expect(w.holds).toMatchObject({ acquired: ["reg-1", "reg-1"], released: ["reg-1", "reg-1"] });
    expect(await w.f.records()).toEqual(["k account:ada completed"]);
  });

  it("refuses before any hold or write without manage on both sides: masked where one side is invisible, denied for readers, operators and agents", async () => {
    const w = await world();
    const v = await w.register("reg-1", "project-a");
    const cases: Array<[string, () => Promise<AuthenticationContext>, PublicOperationError]> = [
      ["maintainer of the source only", () => w.person("src", [["maintainer", "project-a"]]), MASKED],
      ["maintainer of the destination only", () => w.person("dst", [["maintainer", "project-b"]]), MASKED],
      ["maintainer of the source, reader of the destination", () => w.person("half", [["maintainer", "project-a"], ["reader", "project-b"]]), DENIED],
      ["reader of the source, maintainer of the destination", () => w.person("flip", [["reader", "project-a"], ["maintainer", "project-b"]]), DENIED],
      ["reader of both", () => w.person("rea", [["reader", "project-a"], ["reader", "project-b"]]), DENIED],
      ["operator of both", () => w.person("ope", [["operator", "project-a"], ["operator", "project-b"]]), DENIED],
      ["agent operator of both", () => w.bot("bot-both", [["operator", "project-a"], ["operator", "project-b"]]), DENIED],
      ["agent operator of the source only", () => w.bot("bot-src", [["operator", "project-a"]]), MASKED],
      ["agent without grants", () => w.bot("bot-none", []), MASKED],
    ];
    const contexts: Array<[string, AuthenticationContext, PublicOperationError]> = [];
    for (const [label, context, expected] of cases) contexts.push([label, await context(), expected]);
    const before = await w.snapshot();
    for (const [label, context, expected] of contexts) {
      expect((await w.move(context, moveInput("reg-1", v, "project-b"), "k")).writes, label).toEqual(refused(expected));
    }
    // Decided before the wait: no hold was ever requested, nothing was written or notified, no record kept.
    expect(await w.snapshot()).toEqual(before);
    expect(w.holds.acquired).toEqual([]);
    expect(w.notified).toEqual([]);
    expect(await w.f.records()).toEqual([]);
  });

  it("access lost after the commit point and before the release: one durable move refused as committed, the replay refused, a regrant replays the original answer", async () => {
    const w = await world();
    const downgrade = (account: string) => { w.cut(account, "project-b"); grants.insert(w.f.database, account, "reader", "project-b"); };
    const cases: Array<{ account: string; change: (account: string) => void; first: PublicOperationError; replay: PublicOperationError; regrant: Roles }> = [
      { account: "cut-src", change: account => w.cut(account, "project-a"),
        first: afterCommit("not_found", 404, "resource_not_found"), replay: MASKED, regrant: [["maintainer", "project-a"]] },
      { account: "cut-dst", change: account => w.cut(account, "project-b"),
        first: afterCommit("not_found", 404, "resource_not_found"), replay: MASKED, regrant: [["maintainer", "project-b"]] },
      { account: "down-dst", change: downgrade,
        first: afterCommit("forbidden", 403, "permission_denied"), replay: DENIED, regrant: [["maintainer", "project-b"]] },
    ];
    for (const { account, change, first, replay, regrant } of cases) {
      const id = `reg-${account}`;
      const v = await w.register(id, "project-a");
      const context = await w.person(account, [["maintainer", "project-a"], ["maintainer", "project-b"]]);
      let changes = 0;
      // The access changes inside the admitted effect, after the store's transaction returned.
      const changing = w.ops((base, request, scope) => { const result = base.execute(request, scope); change(account); changes++; return result; });
      expect((await w.move(context, moveInput(id, v, "project-b"), "k", changing)).writes, account).toEqual(refused(first));
      expect(changes).toBe(1);
      const moved = await w.mapping(id);
      expect(moved, account).toMatchObject({ parent: "project-b", incarnation: v });
      const original = released(movedTo(id, "project-b", moved!.port, moved!.version));
      expect(await w.f.records()).toContain(`k account:${account} completed`);
      // The notices of the fresh effect went out once, before the release's decision.
      expect(w.notified.filter(notice => notice.endsWith(` ${id}`)), account).toEqual(notices("registration.move", id, "project-a", "project-b"));
      // The replay takes a fresh decision on current grants against the commit point.
      expect((await w.move(context, moveInput(id, v, "project-b"), "k")).writes, account).toEqual(refused(replay));
      for (const [role, projectId] of regrant) await w.f.grant(account, role, projectId);
      const again = await w.move(context, moveInput(id, v, "project-b"), "k");
      expect(again.writes, account).toEqual(original);
      expect(await w.move(context, moveInput(id, v, "project-b"), "k")).toEqual(again);
      expect((await w.audits()).filter(row => row.details.registrationId === id), account).toHaveLength(1);
      expect(w.notified.filter(notice => notice.endsWith(` ${id}`)), account).toHaveLength(2);
      expect(w.holds.acquired.filter(held => held === id), account).toEqual([id]);
      expect(w.holds.released.filter(held => held === id), account).toEqual([id]);
    }
  });

  it("a replay needs manage on both projects of its commit point: one regrant is not enough, both replay the original answer", async () => {
    const w = await world();
    const v = await w.register("reg-1", "project-a");
    const eve = await w.person("eve", [["maintainer", "project-a"], ["maintainer", "project-b"]]);
    const both = w.ops((base, request, scope) => { const result = base.execute(request, scope); w.cut("eve", "project-a"); w.cut("eve", "project-b"); return result; });
    expect((await w.move(eve, moveInput("reg-1", v, "project-b"), "k", both)).writes).toEqual(refused(afterCommit("not_found", 404, "resource_not_found")));
    const moved = (await w.mapping("reg-1"))!;
    const original = released(movedTo("reg-1", "project-b", moved.port, moved.version));
    expect((await w.move(eve, moveInput("reg-1", v, "project-b"), "k")).writes).toEqual(refused(MASKED));
    // Only the source again: the destination of the commit point stays invisible.
    await w.f.grant("eve", "maintainer", "project-a");
    expect((await w.move(eve, moveInput("reg-1", v, "project-b"), "k")).writes).toEqual(refused(MASKED));
    // Visible but read-only: still not the original answer.
    await w.f.grant("eve", "reader", "project-b");
    expect((await w.move(eve, moveInput("reg-1", v, "project-b"), "k")).writes).toEqual(refused(DENIED));
    await w.f.grant("eve", "maintainer", "project-b");
    expect((await w.move(eve, moveInput("reg-1", v, "project-b"), "k")).writes).toEqual(original);
    // And the other way round: only the destination left.
    await w.f.admitted(() => { w.cut("eve", "project-a"); });
    expect((await w.move(eve, moveInput("reg-1", v, "project-b"), "k")).writes).toEqual(refused(MASKED));
    await w.f.grant("eve", "maintainer", "project-a");
    expect((await w.move(eve, moveInput("reg-1", v, "project-b"), "k")).writes).toEqual(original);
    expect(await w.audits()).toHaveLength(1);
    expect(w.notified).toEqual(notices("registration.move", "reg-1", "project-a", "project-b"));
    expect(w.holds).toMatchObject({ acquired: ["reg-1"], released: ["reg-1"] });
    expect(await w.f.records()).toEqual(["k account:eve completed"]);
  });

  it("A to B to A never reuses a stamp: the old key's commit point and result are both gone (resource_changed), the newer key replays", async () => {
    const w = await world();
    const v1 = await w.register("reg-1", "project-a");
    const ada = await w.person("ada", [["maintainer", "project-a"], ["maintainer", "project-b"]]);
    const there = await w.move(ada, moveInput("reg-1", v1, "project-b"), "k1");
    const v2 = (await w.mapping("reg-1"))!.version;
    expect(there.writes).toEqual(released(movedTo("reg-1", "project-b", 41_000, v2)));
    const back = await w.move(ada, moveInput("reg-1", v2, "project-a"), "k2");
    const final = await w.mapping("reg-1");
    const v3 = final!.version;
    expect(final).toEqual({ parent: "project-a", incarnation: v1, version: v3, port: 41_000 });
    expect(back.writes).toEqual(released(movedTo("reg-1", "project-a", 41_000, v3)));
    expect(v1).toBeLessThan(v2);
    expect(v2).toBeLessThan(v3);
    // Back under its first parent with a version it never had: the resolution of the first commit point does not return.
    expect((await w.move(ada, moveInput("reg-1", v1, "project-b"), "k1")).writes).toEqual(refused(CHANGED));
    expect(await w.move(ada, moveInput("reg-1", v2, "project-a"), "k2")).toEqual(back);
    // A fresh request with the first version is a version conflict, not a move.
    expect((await w.move(ada, moveInput("reg-1", v1, "project-b"))).writes).toEqual(refused(VERSION_CONFLICT));
    expect(await w.mapping("reg-1")).toEqual(final);
    expect((await w.audits()).map(row => [row.details.fromProjectId, row.details.toProjectId, row.details.previousMappingVersion, row.details.mappingVersion]))
      .toEqual([["project-a", "project-b", v1, v2], ["project-b", "project-a", v2, v3]]);
    expect(await w.f.records()).toEqual(["k1 account:ada completed", "k2 account:ada completed"]);
    expect(w.notified).toEqual([...notices("registration.move", "reg-1", "project-a", "project-b"), ...notices("registration.move", "reg-1", "project-b", "project-a")]);
    expect(w.holds.acquired).toEqual(["reg-1", "reg-1", "reg-1"]);
    expect(w.holds.released).toEqual(["reg-1", "reg-1", "reg-1"]);
  });

  it("refuses a stale version, the same project, an archived destination and a busy hold before the commit point, with no write, notice or record", async () => {
    const w = await world();
    const v = await w.register("reg-1", "project-a");
    await w.project("project-c", "archived");
    const ada = await w.person("ada", [["maintainer", "project-a"], ["maintainer", "project-b"], ["maintainer", "project-c"]]);
    const before = await w.snapshot();
    expect((await w.move(ada, moveInput("reg-1", v + 1, "project-b"), "k-stale")).writes).toEqual(refused(VERSION_CONFLICT));
    expect((await w.move(ada, moveInput("reg-1", v, "project-a"), "k-same")).writes).toEqual(refused(notStarted("invalid_request", 400, "same_project")));
    expect((await w.move(ada, moveInput("reg-1", v, "project-c"), "k-archived")).writes).toEqual(refused(notStarted("conflict", 409, "project_archived")));
    w.holds.busy.add("reg-1");
    expect((await w.move(ada, moveInput("reg-1", v, "project-b"), "k-busy")).writes).toEqual(refused(notStarted("conflict", 409, "registration_busy")));
    w.holds.busy.delete("reg-1");
    expect(await w.snapshot()).toEqual(before);
    expect(w.notified).toEqual([]);
    expect(await w.f.records()).toEqual([]);
    // Each wait took one hold and gave it back; the busy one never had a hold to give.
    expect(w.holds.acquired).toEqual(["reg-1", "reg-1", "reg-1", "reg-1"]);
    expect(w.holds.released).toEqual(["reg-1", "reg-1", "reg-1"]);
    expect(w.holds.active.size).toBe(0);
    // No refusal kept a record: the same key now runs fresh.
    const fresh = await w.move(ada, moveInput("reg-1", v, "project-b"), "k-stale");
    const moved = (await w.mapping("reg-1"))!;
    expect(fresh.writes).toEqual(released(movedTo("reg-1", "project-b", moved.port, moved.version)));
    expect(await w.f.records()).toEqual(["k-stale account:ada completed"]);
  });
});

describe("registration.detach over SQLite and real grants", () => {
  it("a maintainer detaches it: the row goes, Knowledge and grants stay; the replay succeeds after the removal, a fresh request finds nothing, a recreation under the same ID conflicts with the old key", async () => {
    const w = await world();
    const v1 = await w.register("reg-1", "project-a");
    const ada = await w.person("ada", [["maintainer", "project-a"]]);
    const before = await w.snapshot();
    const first = await w.detach(ada, detachInput("reg-1", v1), "k");
    expect(first.result).toEqual(committed);
    expect(first.writes).toEqual(released(detachedFrom("reg-1", "project-a")));
    expect(await w.mapping("reg-1")).toBeNull();
    const after = await w.snapshot();
    expect(after.projects).toEqual(before.projects);
    expect(after.grants).toEqual(before.grants);
    expect(after.clock).toBe(before.clock);
    expect(await w.audits()).toEqual([{ event: "project.removed", actor: "ada", at: iso(NOW),
      details: expect.objectContaining({ projectId: "reg-1", name: name("reg-1"), port: 41_000 }) }]);
    expect(await w.retained("k")).toEqual([{ operation: "registration.detach", state: "completed", result: detachedFrom("reg-1", "project-a"),
      transitions: { registration: null } }]);
    expect(w.notified).toEqual(notices("registration.detach", "reg-1", "project-a"));
    expect(w.holds).toMatchObject({ acquired: ["reg-1"], released: ["reg-1"] });

    // The replay: the removal is the confirmed resulting state, so the record answers without a resolution of the registration.
    expect(await w.detach(ada, detachInput("reg-1", v1), "k")).toEqual(first);
    // A fresh request: the registration is unknown.
    expect((await w.detach(ada, detachInput("reg-1", v1), "k-2")).writes).toEqual(refused(MASKED));
    expect(w.holds.acquired).toEqual(["reg-1"]);
    expect(w.notified).toHaveLength(1);

    // Recreated under the same ID: a new incarnation and stamp, never the one the old key recorded.
    const v2 = await w.register("reg-1", "project-a");
    expect(v2).toBeGreaterThan(v1);
    expect(await w.mapping("reg-1")).toMatchObject({ parent: "project-a", incarnation: v2, version: v2 });
    expect((await w.detach(ada, detachInput("reg-1", v1), "k")).writes).toEqual(refused(CHANGED));
    expect((await w.detach(ada, detachInput("reg-1", v1))).writes).toEqual(refused(VERSION_CONFLICT));
    expect(await w.mapping("reg-1")).toMatchObject({ incarnation: v2, version: v2 });
    // The new incarnation detaches under a new key.
    expect((await w.detach(ada, detachInput("reg-1", v2), "k-3")).writes).toEqual(released(detachedFrom("reg-1", "project-a")));
    expect(await w.mapping("reg-1")).toBeNull();
    expect((await w.audits()).map(row => [row.event, row.actor])).toEqual([["project.removed", "ada"], ["project.removed", "ada"]]);
    expect(await w.f.records()).toEqual(["k account:ada completed", "k-3 account:ada completed"]);
    expect(w.notified).toEqual([...notices("registration.detach", "reg-1", "project-a"), ...notices("registration.detach", "reg-1", "project-a")]);
    expect(w.holds.acquired).toEqual(["reg-1", "reg-1", "reg-1"]);
    expect(w.holds.released).toEqual(["reg-1", "reg-1", "reg-1"]);
    expect((await w.snapshot()).projects).toEqual(before.projects);
  });

  it("access lost after the commit point: the removal stands, the release and the replay are refused, a regrant replays the original answer", async () => {
    const w = await world();
    const downgrade = (account: string) => { w.cut(account, "project-a"); grants.insert(w.f.database, account, "reader", "project-a"); };
    const cases: Array<{ account: string; change: (account: string) => void; first: PublicOperationError; replay: PublicOperationError }> = [
      { account: "cut", change: account => w.cut(account, "project-a"), first: afterCommit("not_found", 404, "resource_not_found"), replay: MASKED },
      { account: "down", change: downgrade, first: afterCommit("forbidden", 403, "permission_denied"), replay: DENIED },
    ];
    for (const { account, change, first, replay } of cases) {
      const id = `reg-${account}`;
      const v = await w.register(id, "project-a");
      const context = await w.person(account, [["maintainer", "project-a"]]);
      const changing = w.ops((base, request, scope) => { const result = base.execute(request, scope); change(account); return result; });
      expect((await w.detach(context, detachInput(id, v), "k", changing)).writes, account).toEqual(refused(first));
      expect(await w.mapping(id), account).toBeNull();
      expect(await w.f.records()).toContain(`k account:${account} completed`);
      expect((await w.detach(context, detachInput(id, v), "k")).writes, account).toEqual(refused(replay));
      await w.f.grant(account, "maintainer", "project-a");
      const again = await w.detach(context, detachInput(id, v), "k");
      expect(again.writes, account).toEqual(released(detachedFrom(id, "project-a")));
      expect(await w.detach(context, detachInput(id, v), "k")).toEqual(again);
      expect(w.notified.filter(notice => notice.endsWith(` ${id}`)), account).toEqual(notices("registration.detach", id, "project-a"));
      expect(w.holds.acquired.filter(held => held === id), account).toEqual([id]);
      expect(w.holds.released.filter(held => held === id), account).toEqual([id]);
    }
    expect((await w.audits()).map(row => [row.event, row.actor])).toEqual([["project.removed", "cut"], ["project.removed", "down"]]);
  });

  it("refuses readers, operators, agents and the invisible before any hold, and a stale version after it, with no write", async () => {
    const w = await world();
    const v = await w.register("reg-1", "project-a");
    const cases: Array<[string, () => Promise<AuthenticationContext>, PublicOperationError]> = [
      ["reader", () => w.person("rea", [["reader", "project-a"]]), DENIED],
      ["operator", () => w.person("ope", [["operator", "project-a"]]), DENIED],
      ["maintainer of another project", () => w.person("other", [["maintainer", "project-b"]]), MASKED],
      ["agent operator", () => w.bot("bot-op", [["operator", "project-a"]]), DENIED],
      ["agent without grants", () => w.bot("bot-none", []), MASKED],
    ];
    const contexts: Array<[string, AuthenticationContext, PublicOperationError]> = [];
    for (const [label, context, expected] of cases) contexts.push([label, await context(), expected]);
    const ada = await w.person("ada", [["maintainer", "project-a"]]);
    const before = await w.snapshot();
    for (const [label, context, expected] of contexts) {
      expect((await w.detach(context, detachInput("reg-1", v), "k")).writes, label).toEqual(refused(expected));
    }
    expect(w.holds.acquired).toEqual([]);
    expect((await w.detach(ada, detachInput("reg-1", v + 1), "k")).writes).toEqual(refused(VERSION_CONFLICT));
    expect(w.holds).toMatchObject({ acquired: ["reg-1"], released: ["reg-1"] });
    expect(await w.snapshot()).toEqual(before);
    expect(w.notified).toEqual([]);
    expect(await w.f.records()).toEqual([]);
  });
});

describe("a mapping changed while the hold is acquired", () => {
  it("move and detach: the fresh decision after the wait sees the change (resource_changed), nothing of theirs is written, and the same keys later run fresh", async () => {
    const w = await world();
    const v1 = await w.register("reg-1", "project-a");
    const ada = await w.person("ada", [["maintainer", "project-a"], ["maintainer", "project-b"]]);
    /** Another writer reparents the registration during the wait, outside the attempt's admission. */
    const reparent = (from: number, to: string) => {
      w.hooks.acquiring = async registrationId => {
        w.hooks.acquiring = null;
        await w.f.store.admission.detached(() => { w.f.store.registrationTransitionWriter().move(registrationId, from, to, "fixture", iso(NOW)); });
      };
    };
    reparent(v1, "project-b");
    expect((await w.move(ada, moveInput("reg-1", v1, "project-b"), "k-move")).writes).toEqual(refused(CHANGED));
    const v2 = (await w.mapping("reg-1"))!.version;
    expect(await w.mapping("reg-1")).toMatchObject({ parent: "project-b", incarnation: v1 });
    reparent(v2, "project-a");
    expect((await w.detach(ada, detachInput("reg-1", v2), "k-detach")).writes).toEqual(refused(CHANGED));
    const v3 = (await w.mapping("reg-1"))!.version;
    expect(await w.mapping("reg-1")).toMatchObject({ parent: "project-a", incarnation: v1 });
    expect(v3).toBeGreaterThan(v2);
    // Only the other writer's moves; no removal, notice or record of the refused attempts.
    expect((await w.audits()).map(row => [row.event, row.actor])).toEqual([["registration.moved", "fixture"], ["registration.moved", "fixture"]]);
    expect(w.notified).toEqual([]);
    expect(await w.f.records()).toEqual([]);
    expect(w.holds).toMatchObject({ acquired: ["reg-1", "reg-1"], released: ["reg-1", "reg-1"] });
    expect(w.holds.active.size).toBe(0);
    // Positive control: with the current version the same keys run fresh.
    const moved = await w.move(ada, moveInput("reg-1", v3, "project-b"), "k-move");
    const v4 = (await w.mapping("reg-1"))!.version;
    expect(moved.writes).toEqual(released(movedTo("reg-1", "project-b", 41_000, v4)));
    expect((await w.detach(ada, detachInput("reg-1", v4), "k-detach")).writes).toEqual(released(detachedFrom("reg-1", "project-b")));
    expect(await w.f.records()).toEqual(["k-detach account:ada completed", "k-move account:ada completed"]);
  });
});

describe("parentless registrations: full authority only", () => {
  it("an account never reaches one; the local operator moves one under a project and detaches another", async () => {
    const w = await world();
    const vMove = await w.register("loose-1", null), vDetach = await w.register("loose-2", null);
    const ada = await w.person("ada", [["maintainer", "project-a"], ["maintainer", "project-b"]]);
    const before = await w.snapshot();
    expect((await w.move(ada, moveInput("loose-1", vMove, "project-a"), "k")).writes).toEqual(refused(MASKED));
    expect((await w.detach(ada, detachInput("loose-2", vDetach), "k-2")).writes).toEqual(refused(MASKED));
    expect(await w.snapshot()).toEqual(before);
    expect(w.holds.acquired).toEqual([]);

    const operator = await w.mint("unix");
    const moved = await w.move(operator, moveInput("loose-1", vMove, "project-a"), "k");
    const mapped = (await w.mapping("loose-1"))!;
    expect(mapped).toMatchObject({ parent: "project-a", incarnation: vMove });
    expect(mapped.version).toBeGreaterThan(vMove);
    expect(moved.writes).toEqual(released(movedTo("loose-1", "project-a", mapped.port, mapped.version)));
    expect(await w.move(operator, moveInput("loose-1", vMove, "project-a"), "k")).toEqual(moved);
    const detached = await w.detach(operator, detachInput("loose-2", vDetach), "k-2");
    expect(detached.writes).toEqual(released(detachedFrom("loose-2", null)));
    expect(await w.detach(operator, detachInput("loose-2", vDetach), "k-2")).toEqual(detached);
    expect(await w.mapping("loose-2")).toBeNull();
    expect((await w.audits()).map(row => [row.event, row.actor, row.details.fromProjectId ?? null]))
      .toEqual([["registration.moved", OPERATOR_PRINCIPAL_ID, null], ["project.removed", OPERATOR_PRINCIPAL_ID, null]]);
    expect(w.notified).toEqual([...notices("registration.move", "loose-1", null, "project-a"), ...notices("registration.detach", "loose-2", null)]);
    expect(await w.f.records()).toEqual(["k operator completed", "k-2 operator completed"]);

    // Under a project now, the maintainer of both reaches it like any other registration.
    const onward = await w.move(ada, moveInput("loose-1", mapped.version, "project-b"), "k");
    const next = (await w.mapping("loose-1"))!;
    expect(onward.writes).toEqual(released(movedTo("loose-1", "project-b", next.port, next.version)));
    expect((await w.f.records()).sort()).toEqual(["k account:ada completed", "k operator completed", "k-2 operator completed"]);
  });

  it("the installation (token mode) detaches and moves parentless registrations as itself", async () => {
    const w = await world("token");
    const vDetach = await w.register("loose-3", null), vMove = await w.register("loose-4", null);
    const installation = await w.mint("api", presentedBearer(w.f.installationSecret));
    const detached = await w.detach(installation, detachInput("loose-3", vDetach), "k");
    expect(detached.writes).toEqual(released(detachedFrom("loose-3", null)));
    expect(await w.detach(installation, detachInput("loose-3", vDetach), "k")).toEqual(detached);
    const moved = await w.move(installation, moveInput("loose-4", vMove, "project-b"), "k-2");
    const mapped = (await w.mapping("loose-4"))!;
    expect(moved.writes).toEqual(released(movedTo("loose-4", "project-b", mapped.port, mapped.version)));
    expect((await w.audits()).map(row => [row.event, row.actor])).toEqual([["project.removed", "installation"], ["registration.moved", "installation"]]);
    expect(w.notified).toEqual([...notices("registration.detach", "loose-3", null), ...notices("registration.move", "loose-4", null, "project-b")]);
    expect(w.holds).toMatchObject({ acquired: ["loose-3", "loose-4"], released: ["loose-3", "loose-4"] });
    expect(await w.f.records()).toEqual(["k installation completed", "k-2 installation completed"]);
  });
});

describe("a detach receipt across a recreation under another project", () => {
  it("the retained removal (null) answers resource_changed while the ID is under B, never reaches B for the A maintainer, and after B's own detach replays only A's receipt to A and only B's to B", async () => {
    const w = await world();
    const ada = await w.person("ada", [["maintainer", "project-a"]]);
    const bob = await w.person("bob", [["maintainer", "project-b"]]);
    const v1 = await w.register("reg-x", "project-a");
    const receiptA = released(detachedFrom("reg-x", "project-a"));
    const first = await w.detach(ada, detachInput("reg-x", v1), "k");
    expect(first.result).toEqual(committed);
    expect(first.writes).toEqual(receiptA);
    expect(await w.mapping("reg-x")).toBeNull();
    const removal = [{ operation: "registration.detach", state: "completed", result: detachedFrom("reg-x", "project-a"), transitions: { registration: null } }];
    expect(await w.retained("k")).toEqual(removal);

    // Recreated under B by the fixture: a new incarnation and stamp, a new port.
    const v2 = await w.register("reg-x", "project-b");
    expect(v2).toBeGreaterThan(v1);
    expect(await w.mapping("reg-x")).toEqual({ parent: "project-b", incarnation: v2, version: v2, port: 41_001 });
    const present = await w.snapshot();
    // Ada still holds A, so the historical decision passes; the confirmed removal no longer matches the present ID.
    expect((await w.detach(ada, detachInput("reg-x", v1), "k")).writes).toEqual(refused(CHANGED));
    // Fresh requests from Ada resolve the registration under B, which she cannot see.
    expect((await w.detach(ada, detachInput("reg-x", v2))).writes).toEqual(refused(MASKED));
    expect((await w.detach(ada, detachInput("reg-x", v2), "k-ada-2")).writes).toEqual(refused(MASKED));
    expect((await w.move(ada, moveInput("reg-x", v2, "project-a"), "k-ada-3")).writes).toEqual(refused(MASKED));
    expect(await w.snapshot()).toEqual(present);
    expect(await w.retained("k")).toEqual(removal);
    expect(w.holds.acquired).toEqual(["reg-x"]);
    expect(w.notified).toEqual(notices("registration.detach", "reg-x", "project-a"));

    // Bob detaches the recreation from B under his own key.
    const receiptB = released(detachedFrom("reg-x", "project-b"));
    const second = await w.detach(bob, detachInput("reg-x", v2), "k-bob");
    expect(second.result).toEqual(committed);
    expect(second.writes).toEqual(receiptB);
    expect(await w.mapping("reg-x")).toBeNull();
    expect(await w.retained("k-bob")).toEqual([{ operation: "registration.detach", state: "completed", result: detachedFrom("reg-x", "project-b"), transitions: { registration: null } }]);
    const gone = await w.snapshot();

    // The ID is absent again: Ada's original key and version replay the original A receipt, and nothing of B.
    const replayA = await w.detach(ada, detachInput("reg-x", v1), "k");
    expect(replayA).toEqual(first);
    expect(JSON.stringify(replayA.writes)).not.toContain("project-b");
    // Bob replays only his own B receipt; Ada's key under Bob's principal is a fresh request for an absent ID.
    const replayB = await w.detach(bob, detachInput("reg-x", v2), "k-bob");
    expect(replayB).toEqual(second);
    expect(JSON.stringify(replayB.writes)).not.toContain("project-a");
    expect((await w.detach(bob, detachInput("reg-x", v1), "k")).writes).toEqual(refused(MASKED));
    // The replay is still decided on the original commit point: without A, Ada's key reveals nothing.
    await w.f.admitted(() => { w.cut("ada", "project-a"); });
    expect((await w.detach(ada, detachInput("reg-x", v1), "k")).writes).toEqual(refused(MASKED));
    expect(await w.detach(bob, detachInput("reg-x", v2), "k-bob")).toEqual(second);

    // No write, hold, notice, audit or record beyond the two removals.
    const end = await w.snapshot();
    expect({ ...end, grants: gone.grants }).toEqual(gone);
    expect(end.grants).toEqual((gone.grants as Row[]).filter(row => !(row.account_id === "ada" && row.project_id === "project-a")));
    expect((await w.audits()).map(row => [row.event, row.actor, row.details.projectId, row.details.port]))
      .toEqual([["project.removed", "ada", "reg-x", 41_000], ["project.removed", "bob", "reg-x", 41_001]]);
    expect(w.notified).toEqual([...notices("registration.detach", "reg-x", "project-a"), ...notices("registration.detach", "reg-x", "project-b")]);
    expect(w.holds).toMatchObject({ acquired: ["reg-x", "reg-x"], released: ["reg-x", "reg-x"] });
    expect(w.holds.active.size).toBe(0);
    expect(await w.f.records()).toEqual(["k account:ada completed", "k-bob account:bob completed"]);
  });
});

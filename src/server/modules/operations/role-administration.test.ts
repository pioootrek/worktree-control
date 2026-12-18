// test-tier: heavy (durable SQLite stores)
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import { ROLE_ADMINISTRATION_GRANT_CAP } from "@/server/infrastructure/sqlite/role-administration-queries";
import { FRESH_LOGIN_WINDOW_MS, isRoleRevision, projectRoles, ROLE_LIST_LIMIT } from "@/shared/contracts/operations";
import { iso, none, NOW } from "./adapters/credential-verifier-fixture";
import { ACCOUNT_GET_GRANTS_LIMIT } from "./accounts";
import type { AuthenticationContext } from "./authentication-context";
import { knowledgeFixture, type GrantRows, type KnowledgeFixture, type Mode } from "./knowledge-writes-fixture";
import type { Operation } from "./operation";
import {
  createRoleOperations, isReleasedRoleResult, ROLE_GRANTS_LIMIT, ROLE_OPERATION_IDS, type RoleAdministrationStore, type RoleOperationId,
} from "./role-administration";

/**
 * D3-1b: `role.list`, `role.grant`, `role.revoke`, `admin_role.grant` and
 * `admin_role.revoke` over the real store, the real composition (registry,
 * runner, grants, verifiers and retention) and synthetic accounts in isolated
 * temporary paths. Durable rows are read through the real gate.
 */
const grantRows: GrantRows = {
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
type Id = RoleOperationId | "account.get" | "account.disable" | "account.list" | "knowledge.create_thread";
type Ok = { ok: true; replayed: boolean; value: Record<string, unknown> };

async function world(mode: Mode = "better-auth", setup: { retention?: boolean } = {}) {
  const f = await knowledgeFixture(mode, { humans: mode === "better-auth", ...setup, grants: grantRows }); fixtures.push(f);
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
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const op = (id: Id): Operation<any, any, any> => {
    const operation = c.registry.get(id);
    if (!operation || operation.kind === "stream" || operation.kind === "query") throw new Error(`${id} is not a registered read or mutation`);
    return operation;
  };
  const run = (id: Id, context: AuthenticationContext, raw: unknown, key?: string) =>
    c.runner.run(op(id), context, raw, key === undefined ? {} : { idempotencyKey: key });
  const ok = async (id: Id, context: AuthenticationContext, raw: unknown, key?: string): Promise<Ok> => {
    const result = await run(id, context, raw, key);
    if (!result.ok) throw new Error(`${id} refused: ${JSON.stringify(result.error)}`);
    return result as unknown as Ok;
  };
  const sql = (statement: string, ...values: unknown[]) => f.admitted(() => f.database.prepare(statement).run(...values));
  const all = (statement: string, ...values: unknown[]) => f.admitted(() => f.database.prepare(statement).all(...values) as Row[]);
  const admin = (id: string) => sql("INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,'admin','installation',NULL,?)", id, iso(NOW));
  /** A human with a fresh provider session, optionally an installation admin; returns its context. */
  const person = async (id: string, options: { admin?: boolean; roles?: ReadonlyArray<[string, string]> } = {}) => {
    const h = await f.human(id, options.roles ?? []);
    if (options.admin) await admin(id);
    return { ...h, context: () => mint("api", h.presented, h.session) };
  };
  const unix = () => mint("unix");
  /** The project's role revision, as an operator reads it. */
  const revision = async (projectId: string) => String((await ok("role.list", await unix(), { projectId })).value.revision);
  /** The account's admin revision, as an operator reads it. */
  const adminRevision = async (accountId: string) => String(((await ok("account.get", await unix(), { accountId })).value.account as Row).adminRevision);
  const grantsOf = (account: string) => all("SELECT role,scope_kind,project_id FROM account_grants WHERE account_id=? ORDER BY role,project_id", account);
  const audits = () => all("SELECT event_type,actor,details_json FROM controller_audit_events WHERE event_type LIKE 'role.%' OR event_type LIKE 'admin_role.%' ORDER BY id")
    .then(rows => rows.map(row => [row.event_type, row.actor, JSON.parse(String(row.details_json)) as Row]));
  const activeAdmins = () => all(`SELECT p.id FROM remote_principals p JOIN account_grants g ON g.account_id=p.id
    WHERE g.role='admin' AND g.scope_kind='installation' AND p.kind='human' AND p.status='active' ORDER BY p.id`).then(rows => rows.map(row => row.id));
  return { f, c, mint, offline, unix, op, run, ok, sql, all, admin, person, revision, adminRevision, grantsOf, audits, activeAdmins };
}

const refusal = (category: string, status: number, reason: string, retry: string, effect: string | null) => ({ ok: false, error: { category, status, reason, retry, effect } });
const before = (category: string, status: number, reason: string, retry = "none") => refusal(category, status, reason, retry, "not_started");
const reasonOf = (result: unknown) => (result as { error?: { category: string; reason: string; effect: string | null } }).error;
const notEnabled = (effect: string | null) => refusal("unavailable", 503, "accounts_not_enabled", "none", effect);
const ZERO = "0";
const STALE = "f".repeat(32);
const inputs: Record<RoleOperationId, unknown> = {
  "role.list": { projectId: "project-a" },
  "role.grant": { projectId: "project-a", accountId: "someone", role: "reader", expectedRevision: ZERO },
  "role.revoke": { projectId: "project-a", accountId: "someone", role: "reader", expectedRevision: ZERO },
  "admin_role.grant": { accountId: "someone", expectedRevision: ZERO },
  "admin_role.revoke": { accountId: "someone", expectedRevision: ZERO },
};
const MUTATIONS = ROLE_OPERATION_IDS.filter(id => id !== "role.list");
const PROJECT_OPERATIONS = ["role.grant", "role.list", "role.revoke"] as const;

describe("role operations: definitions", () => {
  it("are mounted, human-only, better-auth operations; mutations are declared, retained and need a fresh login", async () => {
    const { op } = await world();
    for (const id of ROLE_OPERATION_IDS) {
      const operation = op(id);
      expect(operation).toMatchObject({ id, requiresAccounts: true, excludedListeners: ["worker"] });
      const mutation = id !== "role.list";
      const require = id.startsWith("admin_role.") ? { kind: "installation", permission: "accounts:manage" } : { kind: "project", permission: "roles:manage", resource: "project" };
      expect(operation.requirement).toEqual({ require, agents: false, ...(mutation ? { freshLogin: true } : {}) });
      expect(operation.kind).toBe(mutation ? "mutation" : "read");
      if (operation.kind === "mutation") expect(operation).toMatchObject({ retain: true, effect: { mode: "admitted", commitPoint: "declared" } });
      expect(operation.resources(operation.parse(inputs[id]))).toEqual(id.startsWith("admin_role.") ? {} : { project: { kind: "project", id: "project-a" } });
    }
  });

  it("keeps every bound equal to the one it relies on", () => {
    expect(ROLE_GRANTS_LIMIT).toBe(ACCOUNT_GET_GRANTS_LIMIT);
    expect(ROLE_GRANTS_LIMIT).toBe(ROLE_ADMINISTRATION_GRANT_CAP);
    expect(ROLE_LIST_LIMIT).toBe(20);
    expect(projectRoles).toEqual(["reader", "operator", "maintainer", "secrets", "executor"]);
    expect(Object.isFrozen(projectRoles)).toBe(true);
    for (const value of ["0", "0123456789abcdef0123456789abcdef"]) expect(isRoleRevision(value), value).toBe(true);
    for (const value of ["", "00", "1", "0123456789ABCDEF0123456789abcdef", "0123456789abcdef0123456789abcde", `${"a".repeat(32)}\n`, 0, null]) {
      expect(isRoleRevision(value), String(value)).toBe(false);
    }
  });

  it("parses strict input: unknown and inherited keys, wrong types, roles, revisions and bounds are refused", async () => {
    const { op } = await world();
    const reason = (id: RoleOperationId, raw: unknown) => {
      try { op(id).parse(raw); return "accepted"; } catch (error) { return `${(error as { category: string }).category}:${(error as { reason: string }).reason}`; }
    };
    expect(op("role.list").parse({ projectId: "project-a" })).toEqual({ projectId: "project-a", limit: 20, cursor: null });
    expect(op("role.list").parse({ projectId: "p", limit: 1, cursor: "abc" })).toEqual({ projectId: "p", limit: 1, cursor: "abc" });
    for (const limit of [0, 21, 1.5, "5", null, -1]) expect(reason("role.list", { projectId: "p", limit }), String(limit)).toBe("invalid_request:invalid_limit");
    for (const cursor of ["", "../x", 7, {}, "x".repeat(161)]) expect(reason("role.list", { projectId: "p", cursor }), String(cursor)).toBe("invalid_request:invalid_cursor");
    expect(op("role.grant").parse(inputs["role.grant"])).toEqual(inputs["role.grant"]);
    expect(op("admin_role.revoke").parse(inputs["admin_role.revoke"])).toEqual(inputs["admin_role.revoke"]);
    for (const id of ROLE_OPERATION_IDS) {
      expect(reason(id, { ...(inputs[id] as object), extra: 1 }), id).toBe("invalid_request:unexpected_input");
      expect(reason(id, { ...(inputs[id] as object), idempotencyKey: "k" }), id).toBe("invalid_request:unexpected_input");
      for (const raw of [null, [], "x", 1, Object.create(inputs[id] as object)]) expect(reason(id, raw), `${id} ${JSON.stringify(raw)}`).toMatch(/^invalid_request:/);
      expect(reason(id, Object.defineProperty({ ...(inputs[id] as object) }, "accountId", { get: () => "a", enumerable: true })), id).toMatch(/^invalid_request:/);
    }
    for (const id of PROJECT_OPERATIONS) {
      for (const projectId of ["", "../a", 1, null, undefined, "a b", "x".repeat(161)]) {
        expect(reason(id, { ...(inputs[id] as object), projectId }), `${id} ${String(projectId)}`).toBe("invalid_request:invalid_project_id");
      }
    }
    for (const id of MUTATIONS) {
      for (const accountId of ["", "../a", 1, null, undefined, "a b", "x".repeat(161)]) {
        expect(reason(id, { ...(inputs[id] as object), accountId }), `${id} ${String(accountId)}`).toBe("invalid_request:invalid_account_id");
      }
      for (const expectedRevision of [undefined, null, 0, "", "1", "00", "A".repeat(32), "a".repeat(31), "a".repeat(33), "g".repeat(32)]) {
        expect(reason(id, { ...(inputs[id] as object), expectedRevision }), `${id} ${String(expectedRevision)}`).toBe("invalid_request:invalid_revision");
      }
    }
    // Project operations take the five project roles only; admin is admin_role.*, and admin_role takes no role at all.
    for (const id of ["role.grant", "role.revoke"] as const) {
      for (const role of ["admin", "owner", "Reader", "", null, undefined, 1]) expect(reason(id, { ...(inputs[id] as object), role }), `${id} ${String(role)}`).toBe("invalid_request:invalid_role");
      for (const role of projectRoles) expect(reason(id, { ...(inputs[id] as object), role }), role).toBe("accepted");
    }
    for (const id of ["admin_role.grant", "admin_role.revoke"] as const) {
      for (const extra of ["role", "projectId"]) expect(reason(id, { ...(inputs[id] as object), [extra]: "admin" }), `${id} ${extra}`).toBe("invalid_request:unexpected_input");
    }
  });
});

describe("role operations: better-auth only (OPEN-19)", () => {
  it.each(["open", "token"] as const)("%s: every caller, the operator included, gets accounts_not_enabled before any record or write", async mode => {
    const { f, mint, offline, run, all } = await world(mode);
    const stored = await all("SELECT * FROM account_grants ORDER BY account_id,role,project_id");
    for (const context of [await mint("unix"), await offline()]) {
      for (const id of ROLE_OPERATION_IDS) {
        expect(await run(id, context, inputs[id]), id).toEqual(notEnabled(id === "role.list" ? null : "not_started"));
        if (id !== "role.list") expect(await run(id, context, inputs[id], `k-${id}`), id).toEqual(notEnabled("not_started"));
      }
    }
    expect(await f.records()).toEqual([]);
    expect(await all("SELECT * FROM account_grants ORDER BY account_id,role,project_id")).toEqual(stored);
  });

  it("is never registered on the worker listener; on MCP it is M†, which the request adapter filters, so the registry keeps it", async () => {
    const { f, c, run } = await world();
    for (const id of ROLE_OPERATION_IDS) {
      expect(c.registry.availableOn(id, "worker"), id).toBe(false);
      for (const listener of ["api", "unix", "mcp", "offline"] as const) expect(c.registry.availableOn(id, listener), `${id} ${listener}`).toBe(true);
    }
    const minted = await c.mint("worker", await f.agent("worker-agent"), null, {});
    if (!minted.ok) throw new Error(minted.error.reason);
    for (const id of ROLE_OPERATION_IDS) expect(reasonOf(await run(id, minted.context, inputs[id])), id).toMatchObject({ category: "not_found", reason: "operation_not_registered" });
    expect(await f.records()).toEqual([]);
  });
});

describe("role operations: authority", () => {
  it("refuses agents (human_only) whatever they hold, and humans without the permission; a project role never authorizes admin_role", async () => {
    const { f, mint, run, admin, person } = await world();
    const bot = await mint("api", await f.agent("bot", [["operator", "project-a"]]));
    await admin("bot");
    for (const id of ROLE_OPERATION_IDS) expect(reasonOf(await run(id, bot, inputs[id])), id).toMatchObject({ category: "forbidden", reason: "human_only" });
    const reader = await (await person("rae", { roles: [["reader", "project-a"], ["operator", "project-a"], ["secrets", "project-a"]] })).context();
    for (const id of ROLE_OPERATION_IDS) expect(reasonOf(await run(id, reader, inputs[id])), id).toMatchObject({ category: "forbidden", reason: "permission_denied" });
    const maintainer = await (await person("mia", { roles: [["maintainer", "project-a"]] })).context();
    for (const id of ["admin_role.grant", "admin_role.revoke"] as const) {
      expect(reasonOf(await run(id, maintainer, inputs[id])), id).toMatchObject({ category: "forbidden", reason: "permission_denied" });
    }
  });

  it("scopes roles:manage to the maintainer's own project: another project is not visible; an admin manages every project", async () => {
    const { ok, run, person, revision } = await world();
    const mia = await (await person("mia", { roles: [["maintainer", "project-a"]] })).context();
    const ada = await (await person("ada", { admin: true })).context();
    await person("pat");
    expect(await ok("role.list", mia, { projectId: "project-a" })).toMatchObject({ value: { projectId: "project-a" } });
    for (const id of PROJECT_OPERATIONS) {
      const raw = { ...(inputs[id] as object), projectId: "project-b", ...(id === "role.list" ? {} : { accountId: "pat" }) };
      expect(reasonOf(await run(id, mia, raw)), id).toMatchObject({ category: "not_found" });
    }
    // A maintainer grants and revokes all five project roles on its own project, maintainer and secrets included.
    await ok("role.grant", mia, { projectId: "project-a", accountId: "pat", role: "maintainer", expectedRevision: await revision("project-a") });
    await ok("role.grant", mia, { projectId: "project-a", accountId: "pat", role: "secrets", expectedRevision: await revision("project-a") });
    await ok("role.grant", ada, { projectId: "project-b", accountId: "pat", role: "reader", expectedRevision: await revision("project-b") });
    // No such project: not_found from the resolver, before anything is read.
    for (const id of PROJECT_OPERATIONS) {
      expect(reasonOf(await run(id, ada, { ...(inputs[id] as object), projectId: "nowhere" })), id).toMatchObject({ category: "not_found" });
    }
  });

  it("requires a fresh login for every mutation but not for role.list; the operator is exempt", async () => {
    const { f, ok, run, unix, person, revision } = await world();
    await person("pat");
    const ada = await (await person("ada", { admin: true })).context();
    const current = await revision("project-a");
    f.clock.now += FRESH_LOGIN_WINDOW_MS + 1;
    const raw: Record<string, unknown> = {
      "role.grant": { projectId: "project-a", accountId: "pat", role: "reader", expectedRevision: current },
      "role.revoke": { projectId: "project-a", accountId: "pat", role: "reader", expectedRevision: current },
      "admin_role.grant": { accountId: "pat", expectedRevision: ZERO },
      "admin_role.revoke": { accountId: "pat", expectedRevision: ZERO },
    };
    for (const id of MUTATIONS) expect(await run(id, ada, raw[id]), id).toEqual(before("login_stale", 403, "fresh_login_required", "reauthenticate"));
    expect(await run("role.list", ada, { projectId: "project-a" })).toMatchObject({ ok: true });
    await ok("role.grant", await unix(), raw["role.grant"]);
  });
});

describe("role.list", () => {
  it("lists every account holding a role on the project, in ID order with roles in contract order, 20 per page, disabled ones included", async () => {
    const { f, ok, unix, sql, person } = await world();
    await person("ada", { admin: true, roles: [["secrets", "project-a"], ["reader", "project-a"]] });
    for (let index = 0; index < 22; index++) {
      const id = `acct-${String(index).padStart(2, "0")}`;
      await sql("INSERT INTO remote_principals(id,kind,status) VALUES(?,?,?)", id, index % 2 ? "agent" : "human", index % 5 ? "active" : "revoked");
      await f.grant(id, index % 2 ? "executor" : "operator", "project-a");
    }
    await sql("INSERT INTO remote_principals(id,kind,status) VALUES('elsewhere','agent','active')");
    await f.grant("elsewhere", "reader", "project-b");
    const operator = await unix();
    const first = await ok("role.list", operator, { projectId: "project-a" });
    const page = first.value as { projectId: string; revision: string; items: Array<Row>; nextCursor: string | null };
    expect(page.projectId).toBe("project-a");
    expect(isRoleRevision(page.revision) && page.revision !== ZERO).toBe(true);
    expect(page.items).toHaveLength(ROLE_LIST_LIMIT);
    expect(page.items[0]).toEqual({ accountId: "acct-00", kind: "human", status: "disabled", roles: ["operator"] });
    expect(page.items[1]).toEqual({ accountId: "acct-01", kind: "agent", status: "active", roles: ["executor"] });
    expect(page.nextCursor).toBe("acct-19");
    const second = await ok("role.list", operator, { projectId: "project-a", cursor: page.nextCursor });
    expect(second.value).toEqual({ projectId: "project-a", revision: page.revision, nextCursor: null, items: [
      { accountId: "acct-20", kind: "human", status: "disabled", roles: ["operator"] },
      { accountId: "acct-21", kind: "agent", status: "active", roles: ["executor"] },
      { accountId: "ada", kind: "human", status: "active", roles: ["reader", "secrets"] },
    ] });
    expect(await ok("role.list", operator, { projectId: "project-a", limit: 2, cursor: "acct-19" })).toMatchObject({ value: { nextCursor: "acct-21" } });
    expect(JSON.stringify([first, second])).not.toMatch(/elsewhere|admin/);
    // Another project lists only its own grantees, and none once they are revoked.
    const empty = await ok("role.list", operator, { projectId: "project-b" });
    expect(empty.value).toMatchObject({ items: [{ accountId: "elsewhere" }] });
    await f.revoke("elsewhere");
    expect((await ok("role.list", operator, { projectId: "project-b" })).value).toMatchObject({ items: [], nextCursor: null });
  });

  it("reads an archived project and writes nothing", async () => {
    const { f, ok, unix, all } = await world();
    await f.setProjectStatus("project-a", "archived");
    const stored = await all("SELECT * FROM role_revisions ORDER BY scope_kind,subject_id");
    expect(await ok("role.list", await unix(), { projectId: "project-a" })).toMatchObject({ value: { items: [], nextCursor: null } });
    expect(await all("SELECT * FROM role_revisions ORDER BY scope_kind,subject_id")).toEqual(stored);
  });
});

describe("role.grant and role.revoke", () => {
  it("grants and revokes under the project revision; a redundant write changes nothing and keeps it; audits name the author", async () => {
    const { f, ok, run, unix, person, revision, grantsOf, audits } = await world();
    await f.agent("bot");
    const ada = await (await person("ada", { admin: true })).context();
    const r0 = await revision("project-a");
    const granted = await ok("role.grant", ada, { projectId: "project-a", accountId: "bot", role: "operator", expectedRevision: r0 });
    const r1 = String(granted.value.revision);
    expect(granted.value).toEqual({ projectId: "project-a", accountId: "bot", role: "operator", granted: true, changed: true, revision: r1 });
    expect(r1).not.toBe(r0);
    expect(await revision("project-a")).toBe(r1);
    expect(await grantsOf("bot")).toEqual([{ role: "operator", scope_kind: "project", project_id: "project-a" }]);
    // Redundant with the current revision: no change, same revision.
    expect((await ok("role.grant", ada, { projectId: "project-a", accountId: "bot", role: "operator", expectedRevision: r1 })).value)
      .toEqual({ projectId: "project-a", accountId: "bot", role: "operator", granted: true, changed: false, revision: r1 });
    // Redundant but decided on a stale revision: refused before the commit point.
    expect(await run("role.grant", ada, { projectId: "project-a", accountId: "bot", role: "operator", expectedRevision: r0 }, "stale"))
      .toEqual(before("conflict", 409, "role_revision_conflict"));
    expect(await f.records()).toEqual([]);
    const operator = await unix();
    const revoked = await ok("role.revoke", operator, { projectId: "project-a", accountId: "bot", role: "operator", expectedRevision: r1 });
    const r2 = String(revoked.value.revision);
    expect(revoked.value).toEqual({ projectId: "project-a", accountId: "bot", role: "operator", granted: false, changed: true, revision: r2 });
    expect(r2).not.toBe(r1);
    expect((await ok("role.revoke", operator, { projectId: "project-a", accountId: "bot", role: "operator", expectedRevision: r2 })).value)
      .toMatchObject({ changed: false, revision: r2 });
    expect(await run("role.revoke", operator, { projectId: "project-a", accountId: "bot", role: "operator", expectedRevision: r1 })).toEqual(before("conflict", 409, "role_revision_conflict"));
    expect(await grantsOf("bot")).toEqual([]);
    expect(await audits()).toEqual([
      ["role.granted", "ada", { accountId: "bot", kind: "agent", role: "operator", projectId: "project-a", authenticationMethod: "provider_session" }],
      ["role.revoked", "operator", { accountId: "bot", kind: "agent", role: "operator", projectId: "project-a", authenticationMethod: "local_socket" }],
    ]);
  });

  it("a granted project role lets an agent write through knowledge.create_thread; the revocation denies it at once", async () => {
    const { f, mint, ok, run, person, revision } = await world();
    const presented = await f.agent("bot");
    const ada = await (await person("ada", { admin: true })).context();
    const bot = await mint("api", presented);
    const thread = { projectId: "project-a", title: "Role proof", body: "Written under a granted role." };
    expect(reasonOf(await run("knowledge.create_thread", bot, thread, "write-1"))).toMatchObject({ category: "not_found" });
    await ok("role.grant", ada, { projectId: "project-a", accountId: "bot", role: "operator", expectedRevision: await revision("project-a") });
    const written = await ok("knowledge.create_thread", bot, thread, "write-2");
    expect(written.value).toMatchObject({ thread: { projectId: "project-a", createdBy: "bot" } });
    await ok("role.revoke", ada, { projectId: "project-a", accountId: "bot", role: "operator", expectedRevision: await revision("project-a") });
    // The same context loses it on the next decision: no fresh write and no replay of the retained one.
    expect(reasonOf(await run("knowledge.create_thread", bot, thread, "write-3"))).toMatchObject({ category: "not_found" });
    expect(reasonOf(await run("knowledge.create_thread", bot, thread, "write-2"))).toMatchObject({ category: "not_found" });
    expect(await f.threads()).toHaveLength(1);
  });

  it("checks the recipient kind when granting: maintainer is human-only, executor agent-only; revoking does not", async () => {
    const { f, ok, run, unix, person, revision } = await world();
    await f.agent("bot");
    await person("pat");
    const operator = await unix();
    const r = await revision("project-a");
    expect(await run("role.grant", operator, { projectId: "project-a", accountId: "bot", role: "maintainer", expectedRevision: r }))
      .toEqual(before("invalid_request", 400, "invalid_role_recipient"));
    expect(await run("role.grant", operator, { projectId: "project-a", accountId: "pat", role: "executor", expectedRevision: r }))
      .toEqual(before("invalid_request", 400, "invalid_role_recipient"));
    for (const role of ["reader", "operator", "secrets"]) {
      await ok("role.grant", operator, { projectId: "project-a", accountId: "bot", role, expectedRevision: await revision("project-a") });
      await ok("role.grant", operator, { projectId: "project-a", accountId: "pat", role, expectedRevision: await revision("project-a") });
    }
    await ok("role.grant", operator, { projectId: "project-a", accountId: "bot", role: "executor", expectedRevision: await revision("project-a") });
    await ok("role.grant", operator, { projectId: "project-a", accountId: "pat", role: "maintainer", expectedRevision: await revision("project-a") });
    // A role the account's kind cannot hold is a redundant revoke, never a refusal.
    expect((await ok("role.revoke", operator, { projectId: "project-a", accountId: "bot", role: "maintainer", expectedRevision: await revision("project-a") })).value)
      .toMatchObject({ changed: false });
  });

  it("needs an active account and an active project to grant, also redundantly; revoking works on a disabled account and an archived project", async () => {
    const { f, ok, run, unix, sql, person, revision, grantsOf } = await world();
    await person("pat", { roles: [["reader", "project-a"], ["reader", "project-b"]] });
    const operator = await unix();
    await sql("UPDATE remote_principals SET status='revoked' WHERE id='pat'");
    for (const role of ["operator", "reader"]) {
      expect(await run("role.grant", operator, { projectId: "project-a", accountId: "pat", role, expectedRevision: await revision("project-a") }), role)
        .toEqual(before("conflict", 409, "account_disabled"));
    }
    await ok("role.revoke", operator, { projectId: "project-a", accountId: "pat", role: "reader", expectedRevision: await revision("project-a") });
    await sql("UPDATE remote_principals SET status='active' WHERE id='pat'");
    await f.setProjectStatus("project-b", "archived");
    for (const role of ["operator", "reader"]) {
      expect(await run("role.grant", operator, { projectId: "project-b", accountId: "pat", role, expectedRevision: await revision("project-b") }), role)
        .toEqual(before("conflict", 409, "project_archived"));
    }
    await ok("role.revoke", operator, { projectId: "project-b", accountId: "pat", role: "reader", expectedRevision: await revision("project-b") });
    expect(await grantsOf("pat")).toEqual([]);
  });

  it("refuses an unknown ID or a principal that is no account as not_found before the commit point", async () => {
    const { f, run, unix, revision } = await world();
    await f.admitted(() => { f.store.saveRemotePrincipal({ id: "worker-1", kind: "worker", status: "active" }, "fixture"); });
    const operator = await unix();
    for (const accountId of ["nobody", "worker-1", "installation", "operator"]) {
      for (const id of MUTATIONS) {
        const raw = id.startsWith("admin_role.") ? { accountId, expectedRevision: ZERO } : { projectId: "project-a", accountId, role: "reader", expectedRevision: await revision("project-a") };
        expect(await run(id, operator, raw, `k-${id}-${accountId}`), `${id} ${accountId}`).toEqual(before("not_found", 404, "account_not_found"));
      }
    }
    expect(await f.records()).toEqual([]);
  });

  it("caps the grants of one account at the bound account.get releases whole; a redundant grant and a revoke still work", async () => {
    const { f, ok, run, unix, person, revision, sql } = await world();
    await person("pat");
    // 1000 projects times the five project roles, plus one: exactly the bound.
    await f.admitted(() => {
      f.database.prepare(`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<1000)
        INSERT INTO knowledge_projects(id,name,status,revision,created_at,updated_at) SELECT printf('bulk-%04d',n),'bulk','active',1,?,? FROM ids`).run(iso(NOW), iso(NOW));
      f.database.prepare(`INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at)
        SELECT 'pat',role,'project',id,? FROM knowledge_projects CROSS JOIN
          (SELECT 'reader' AS role UNION ALL SELECT 'operator' UNION ALL SELECT 'maintainer' UNION ALL SELECT 'secrets' UNION ALL SELECT 'executor')
        WHERE id LIKE 'bulk-%'`).run(iso(NOW));
    });
    await sql("INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES('pat','reader','project','project-b',?)", iso(NOW));
    expect(await f.admitted(() => f.database.prepare("SELECT count(*) AS n FROM account_grants WHERE account_id='pat'").get())).toEqual({ n: ROLE_GRANTS_LIMIT });
    const operator = await unix();
    expect(await run("role.grant", operator, { projectId: "project-b", accountId: "pat", role: "operator", expectedRevision: await revision("project-b") }))
      .toEqual(before("conflict", 409, "role_limit_reached"));
    expect(await run("admin_role.grant", operator, { accountId: "pat", expectedRevision: ZERO })).toEqual(before("conflict", 409, "role_limit_reached"));
    expect((await ok("role.grant", operator, { projectId: "project-b", accountId: "pat", role: "reader", expectedRevision: await revision("project-b") })).value)
      .toMatchObject({ changed: false });
    await ok("role.revoke", operator, { projectId: "project-b", accountId: "pat", role: "reader", expectedRevision: await revision("project-b") });
    await ok("role.grant", operator, { projectId: "project-b", accountId: "pat", role: "operator", expectedRevision: await revision("project-b") });
    // The account at the bound stays readable whole.
    expect(await ok("account.get", operator, { accountId: "pat" })).toMatchObject({ value: { account: { accountId: "pat" } } });
  });

  it("lets one of two writes decided on the same revision through, the other is a revision conflict", async () => {
    const { f, run, unix, revision, grantsOf } = await world();
    await f.agent("bot");
    const operator = await unix();
    const r = await revision("project-a");
    const results = await Promise.all(["reader", "operator"].map(role => run("role.grant", operator, { projectId: "project-a", accountId: "bot", role, expectedRevision: r })));
    expect(results.filter(result => result.ok)).toHaveLength(1);
    expect(results.filter(result => !result.ok)).toEqual([before("conflict", 409, "role_revision_conflict")]);
    expect(await grantsOf("bot")).toHaveLength(1);
  });

  it("self-demotion commits; its release is refused afterwards and no replay reaches the caller", async () => {
    const { f, c, op, run, person, revision, grantsOf } = await world();
    const mia = await (await person("mia", { roles: [["reader", "project-a"], ["maintainer", "project-a"]] })).context();
    const raw = { projectId: "project-a", accountId: "mia", role: "maintainer", expectedRevision: await revision("project-a") };
    const released = await f.release(c.runner, op("role.revoke"), mia, raw, { idempotencyKey: "self" });
    expect(released.result).toEqual({ status: "committed" });
    expect(released.writes).toEqual([{ kind: "refuse", admitted: expect.any(Number), value: expect.objectContaining({ category: "forbidden", effect: "committed" }) }]);
    expect(await grantsOf("mia")).toEqual([{ role: "reader", scope_kind: "project", project_id: "project-a" }]);
    expect(await f.records()).toEqual(["self account:mia completed"]);
    expect(reasonOf(await run("role.revoke", mia, raw, "self"))).toMatchObject({ category: "forbidden" });
    expect(reasonOf(await run("role.list", mia, { projectId: "project-a" }))).toMatchObject({ category: "forbidden" });
  });

  it("replays a keyed change from its record, also after the revision moved, and refuses it once the caller lost the permission or session", async () => {
    const { f, ok, run, person, revision, sql } = await world();
    await f.agent("bot");
    const miaPerson = await person("mia", { roles: [["maintainer", "project-a"]] });
    const mia = await miaPerson.context();
    const raw = { projectId: "project-a", accountId: "bot", role: "reader", expectedRevision: await revision("project-a") };
    const first = await ok("role.grant", mia, raw, "grant-1");
    expect(first.replayed).toBe(false);
    await ok("role.grant", mia, { ...raw, role: "operator", expectedRevision: await revision("project-a") });
    expect(await run("role.grant", mia, raw, "grant-1")).toEqual({ ...first, replayed: true });
    // A different input under the same key is a conflict, not a second write.
    expect(reasonOf(await run("role.grant", mia, { ...raw, role: "secrets" }, "grant-1"))).toMatchObject({ category: "conflict" });
    await sql("DELETE FROM account_grants WHERE account_id='mia'");
    expect(reasonOf(await run("role.grant", mia, raw, "grant-1"))).toMatchObject({ category: "not_found" });
    await f.grant("mia", "maintainer", "project-a");
    expect(await run("role.grant", mia, raw, "grant-1")).toEqual({ ...first, replayed: true });
    f.provider.store.sessions.delete(miaPerson.session.sessionId);
    expect(reasonOf(await run("role.grant", mia, raw, "grant-1"))).toMatchObject({ category: "unauthenticated" });
  });
});

describe("admin_role.grant and admin_role.revoke", () => {
  it("grants admin to an active human under its admin revision, visible in account.get; refuses agents and disabled accounts", async () => {
    const { f, ok, run, unix, sql, person, adminRevision, audits } = await world();
    const ada = await (await person("ada", { admin: true })).context();
    const bea = await person("bea");
    await f.agent("bot");
    const a0 = await adminRevision("bea");
    expect(a0).toBe(ZERO);
    const granted = await ok("admin_role.grant", ada, { accountId: "bea", expectedRevision: a0 });
    const a1 = String(granted.value.revision);
    expect(granted.value).toEqual({ projectId: null, accountId: "bea", role: "admin", granted: true, changed: true, revision: a1 });
    expect(isRoleRevision(a1) && a1 !== a0).toBe(true);
    expect(await ok("account.get", await unix(), { accountId: "bea" })).toMatchObject({ value: { account: { roles: { installation: ["admin"] }, adminRevision: a1 } } });
    // The new admin holds accounts:manage at once.
    expect(await run("account.list", await bea.context(), {})).toMatchObject({ ok: true });
    expect((await ok("admin_role.grant", ada, { accountId: "bea", expectedRevision: a1 })).value).toMatchObject({ changed: false, revision: a1 });
    expect(await run("admin_role.grant", ada, { accountId: "bea", expectedRevision: a0 })).toEqual(before("conflict", 409, "role_revision_conflict"));
    expect(await run("admin_role.grant", ada, { accountId: "bot", expectedRevision: await adminRevision("bot") })).toEqual(before("invalid_request", 400, "invalid_role_recipient"));
    await person("cal");
    await sql("UPDATE remote_principals SET status='revoked' WHERE id='cal'");
    expect(await run("admin_role.grant", ada, { accountId: "cal", expectedRevision: await adminRevision("cal") })).toEqual(before("conflict", 409, "account_disabled"));
    expect(await audits()).toEqual([["admin_role.granted", "ada", { accountId: "bea", kind: "human", role: "admin", authenticationMethod: "provider_session" }]]);
  });

  it("refuses revoking the last active admin for every human, self included, and lets the live operator do it", async () => {
    const { f, ok, run, unix, offline, admin, person, adminRevision, activeAdmins } = await world();
    const ada = await (await person("ada", { admin: true })).context();
    const last = before("conflict", 409, "last_admin");
    expect(await run("admin_role.revoke", ada, { accountId: "ada", expectedRevision: await adminRevision("ada") })).toEqual(last);
    expect(await run("admin_role.revoke", ada, { accountId: "ada", expectedRevision: await adminRevision("ada") }, "self")).toEqual(last);
    expect(await f.records()).toEqual([]);
    // A disabled admin and an agent holding the admin row do not count as another active admin.
    await f.admitted(() => { f.database.prepare("INSERT INTO remote_principals(id,kind,status) VALUES('old-admin','human','revoked'),('bot-admin','agent','active')").run(); });
    await admin("old-admin"); await admin("bot-admin");
    expect(await run("admin_role.revoke", ada, { accountId: "ada", expectedRevision: await adminRevision("ada") })).toEqual(last);
    // Revoking a disabled admin's role is no last-admin case, and a project role named operator is not the operator.
    await ok("admin_role.revoke", ada, { accountId: "old-admin", expectedRevision: await adminRevision("old-admin") });
    const olga = await (await person("olga", { admin: true, roles: [["operator", "project-a"]] })).context();
    await ok("admin_role.revoke", olga, { accountId: "ada", expectedRevision: await adminRevision("ada") });
    expect(await run("admin_role.revoke", olga, { accountId: "olga", expectedRevision: await adminRevision("olga") })).toEqual(last);
    expect(await activeAdmins()).toEqual(["olga"]);
    // The trusted live operator, through its socket or its lock, may.
    await ok("admin_role.revoke", await unix(), { accountId: "olga", expectedRevision: await adminRevision("olga") });
    expect(await activeAdmins()).toEqual([]);
    await ok("admin_role.grant", await offline(), { accountId: "olga", expectedRevision: await adminRevision("olga") });
    await ok("admin_role.revoke", await offline(), { accountId: "olga", expectedRevision: await adminRevision("olga") });
    expect(await activeAdmins()).toEqual([]);
  });

  it("the operator sets up the first admin: create, then grant, with no existing admin", async () => {
    const { ok, unix, adminRevision, activeAdmins } = await world();
    const created = await ok("account.create", await unix(), { kind: "human" });
    const id = String((created.value.account as Row).accountId);
    await ok("admin_role.grant", await unix(), { accountId: id, expectedRevision: await adminRevision(id) });
    expect(await activeAdmins()).toEqual([id]);
  });

  it("self-revoke with another admin commits; its release is refused and the caller has no authority left", async () => {
    const { f, c, op, run, person, adminRevision, activeAdmins } = await world();
    await person("ada", { admin: true });
    const bea = await (await person("bea", { admin: true })).context();
    const raw = { accountId: "bea", expectedRevision: await adminRevision("bea") };
    const released = await f.release(c.runner, op("admin_role.revoke"), bea, raw, { idempotencyKey: "self" });
    expect(released.result).toEqual({ status: "committed" });
    expect(released.writes).toEqual([{ kind: "refuse", admitted: expect.any(Number), value: expect.objectContaining({ category: "forbidden", effect: "committed" }) }]);
    expect(await activeAdmins()).toEqual(["ada"]);
    expect(reasonOf(await run("admin_role.revoke", bea, raw, "self"))).toMatchObject({ category: "forbidden" });
    expect(reasonOf(await run("account.list", bea, {}))).toMatchObject({ category: "forbidden" });
  });

  it("leaves exactly one active admin when two admins race to revoke each other, or to disable and revoke each other", async () => {
    for (const [left, right] of [["admin_role.revoke", "admin_role.revoke"], ["account.disable", "admin_role.revoke"], ["admin_role.revoke", "account.disable"]] as const) {
      const { run, person, adminRevision, activeAdmins } = await world();
      const ada = await (await person("ada", { admin: true })).context();
      const bea = await (await person("bea", { admin: true })).context();
      const input = async (id: typeof left, target: string) => id === "account.disable" ? { accountId: target } : { accountId: target, expectedRevision: await adminRevision(target) };
      const results = await Promise.all([run(left, ada, await input(left, "bea")), run(right, bea, await input(right, "ada"))]);
      expect(results.filter(result => result.ok), `${left} ${right}`).toHaveLength(1);
      expect(results.filter(result => !result.ok).map(result => reasonOf(result)?.effect), `${left} ${right}`).toEqual(["not_started"]);
      expect(await activeAdmins(), `${left} ${right}`).toHaveLength(1);
    }
    // One admin disabling the other while revoking itself also keeps one.
    const { run, person, adminRevision, activeAdmins } = await world();
    const cid = await (await person("cid", { admin: true })).context();
    await person("dot", { admin: true });
    const both = await Promise.all([run("account.disable", cid, { accountId: "dot" }), run("admin_role.revoke", cid, { accountId: "cid", expectedRevision: await adminRevision("cid") })]);
    expect(both.filter(result => result.ok)).toHaveLength(1);
    expect(await activeAdmins()).toHaveLength(1);
  });
});

describe("role operations: stored answers are validated", () => {
  const facts = { kind: "agent", status: "active", projectStatus: "active", revision: ZERO, held: false, otherActiveAdmin: false, grantCount: 0 };

  it("refuses a stored owner, unknown kinds, statuses, revisions and malformed pages as internal, never releasing them", async () => {
    const { f, c, unix } = await world();
    const operator = await unix();
    const real = f.store.roleAdministration();
    const grantee = { accountId: "legacy", kind: "agent", status: "active", roles: ["reader"] };
    const cases: Array<[string, Partial<RoleAdministrationStore>, "list" | "grant", string]> = [
      ["owner row in a page", { page: () => ({ revision: ZERO, items: [{ ...grantee, kind: "owner" }] }) }, "list", "invalid_stored_account"],
      ["worker row in a page", { page: () => ({ revision: ZERO, items: [{ ...grantee, kind: "worker" }] }) }, "list", "invalid_stored_account"],
      ["unknown status", { page: () => ({ revision: ZERO, items: [{ ...grantee, status: "disabled" }] }) }, "list", "invalid_stored_account"],
      ["operator ID", { page: () => ({ revision: ZERO, items: [{ ...grantee, accountId: "operator" }] }) }, "list", "invalid_stored_account"],
      ["admin in a page", { page: () => ({ revision: ZERO, items: [{ ...grantee, roles: ["admin"] }] }) }, "list", "invalid_stored_grant"],
      ["unordered roles", { page: () => ({ revision: ZERO, items: [{ ...grantee, roles: ["operator", "reader"] }] }) }, "list", "invalid_stored_grant"],
      ["no roles", { page: () => ({ revision: ZERO, items: [{ ...grantee, roles: [] }] }) }, "list", "invalid_stored_grant"],
      ["unordered page", { page: () => ({ revision: ZERO, items: [{ ...grantee, accountId: "b" }, { ...grantee, accountId: "a" }] }) }, "list", "invalid_stored_grant"],
      ["too many rows", { page: () => ({ revision: ZERO, items: Array.from({ length: 22 }, (_, index) => ({ ...grantee, accountId: `a${String(index).padStart(2, "0")}` })) }) }, "list", "invalid_stored_grant"],
      ["bad page revision", { page: () => ({ revision: "1", items: [] }) }, "list", "invalid_stored_grant"],
      ["thrown page", { page: () => { throw new Error("/secret/path"); } }, "list", "role_read_failed"],
      ["thenable page", { page: () => Promise.resolve({ revision: ZERO, items: [] }) as never }, "list", "role_read_failed"],
      ["owner facts", { facts: () => ({ ...facts, kind: "owner" }) }, "grant", "invalid_stored_account"],
      ["unknown kind", { facts: () => ({ ...facts, kind: "root" }) }, "grant", "invalid_stored_account"],
      ["status without kind", { facts: () => ({ ...facts, kind: null }) }, "grant", "invalid_stored_account"],
      ["bad facts revision", { facts: () => ({ ...facts, revision: "A".repeat(32) }) }, "grant", "invalid_stored_grant"],
      ["bad project status", { facts: () => ({ ...facts, projectStatus: "deleted" }) }, "grant", "invalid_stored_grant"],
      ["held without grants", { facts: () => ({ ...facts, held: true, grantCount: 0 }) }, "grant", "invalid_stored_grant"],
      ["negative count", { facts: () => ({ ...facts, grantCount: -1 }) }, "grant", "invalid_stored_grant"],
      ["thrown facts", { facts: () => { throw new Error("/secret/path"); } }, "grant", "role_read_failed"],
    ];
    for (const [name, patch, kind, reason] of cases) {
      const ops = createRoleOperations({ store: { ...real, ...patch }, principals: f.store.accountAdministration() });
      const result = kind === "list"
        ? await c.runner.run(ops.list, operator, { projectId: "project-a" })
        : await c.runner.run(ops.grant, operator, { projectId: "project-a", accountId: "legacy", role: "reader", expectedRevision: ZERO }, { idempotencyKey: `k-${randomUUID()}` });
      expect(reasonOf(result), name).toMatchObject({ category: "internal", reason });
      expect(JSON.stringify(result), name).not.toMatch(/secret|legacy/);
    }
    expect(await f.records()).toEqual([]);
  });

  it("never counts an inconsistent or asynchronous change as done: an unknown outcome kept by the key", async () => {
    const { f, c, unix, grantsOf } = await world();
    await f.agent("bot");
    const operator = await unix();
    const real = f.store.roleAdministration();
    const settled: string[] = [];
    const late = (name: string, value: unknown, reject = false) => () => {
      const pending = reject ? Promise.reject(new Error(`/secret ${name}`)) : Promise.resolve(value);
      void pending.then(() => settled.push(name), () => settled.push(name));
      return pending as never;
    };
    const cases: Array<[string, Partial<RoleAdministrationStore>, string]> = [
      ["resolving", { change: late("resolving", { changed: true, revision: "a".repeat(32) }) }, "role_write_not_synchronous"],
      ["rejecting", { change: late("rejecting", undefined, true) }, "role_write_not_synchronous"],
      ["unchanged though not held", { change: () => ({ changed: false, revision: ZERO }) }, "invalid_role_outcome"],
      ["changed without a new revision", { change: () => ({ changed: true, revision: ZERO }) }, "invalid_role_outcome"],
      ["malformed revision", { change: () => ({ changed: true, revision: "x" }) }, "invalid_role_outcome"],
      ["nothing", { change: () => undefined }, "invalid_role_outcome"],
    ];
    for (const [index, [name, patch, reason]] of cases.entries()) {
      const ops = createRoleOperations({ store: { ...real, ...patch }, principals: f.store.accountAdministration() });
      // Every stub writes nothing, so the absent revision of the project stays current.
      const raw = { projectId: "project-b", accountId: "bot", role: "reader", expectedRevision: ZERO };
      const result = await c.runner.run(ops.grant, operator, raw, { idempotencyKey: `async-${index}` });
      expect(result, name).toEqual(refusal("outcome_unknown", 409, reason, "inspect_first", "unknown"));
      expect(JSON.stringify(result), name).not.toContain("secret");
      expect(reasonOf(await c.runner.run(ops.grant, operator, raw, { idempotencyKey: `async-${index}` })), name)
        .toMatchObject({ category: "outcome_unknown", reason: "previous_attempt_outcome_unknown" });
    }
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(settled.sort()).toEqual(["rejecting", "resolving"]);
    expect(await grantsOf("bot")).toEqual([]);
    expect(await f.records()).toEqual(cases.map((_, index) => `async-${index} operator unknown`));
  });

  it("validates released and retained DTOs exactly (isReleasedRoleResult)", async () => {
    const { f } = await world();
    const ops = createRoleOperations({ store: f.store.roleAdministration(), principals: f.store.accountAdministration() });
    const rev = "0123456789abcdef0123456789abcdef";
    const change = { projectId: "project-a", accountId: "bot", role: "reader", granted: true, changed: true, revision: rev };
    const admin = { projectId: null, accountId: "ada", role: "admin", granted: false, changed: false, revision: ZERO };
    const list = { projectId: "project-a", revision: rev, items: [{ accountId: "a", kind: "agent", status: "disabled", roles: ["reader", "executor"] }], nextCursor: null };
    expect(ops.grant.project(change as never, { now: NOW } as never)).toEqual(change);
    expect(isReleasedRoleResult("role.grant", change)).toBe(true);
    expect(isReleasedRoleResult("role.revoke", { ...change, granted: false })).toBe(true);
    expect(isReleasedRoleResult("admin_role.revoke", admin)).toBe(true);
    expect(isReleasedRoleResult("admin_role.grant", { ...admin, granted: true })).toBe(true);
    expect(isReleasedRoleResult("role.list", list)).toBe(true);
    expect(isReleasedRoleResult("role.list", { ...list, items: [...list.items, { ...list.items[0], accountId: "b" }], nextCursor: "b" })).toBe(true);
    const broken: Array<[string, unknown]> = [
      ["role.grant", { ...change, granted: false }], ["role.grant", { ...change, role: "admin" }], ["role.grant", { ...change, projectId: null }],
      ["role.grant", { ...change, extra: 1 }], ["role.grant", { ...change, revision: "1" }], ["role.grant", { ...change, accountId: "operator" }],
      ["role.revoke", change], ["admin_role.revoke", { ...admin, projectId: "project-a" }], ["admin_role.revoke", { ...admin, role: "reader" }],
      ["admin_role.grant", admin], ["admin_role.grant", { ...admin, granted: true, changed: "yes" }],
      ["role.list", { ...list, nextCursor: "zzz" }], ["role.list", { ...list, items: [{ ...list.items[0], roles: [] }] }],
      ["role.list", { ...list, items: [{ ...list.items[0], status: "revoked" }] }], ["role.list", { ...list, items: [{ ...list.items[0], secret: "x" }] }],
      ["role.list", { ...list, items: [list.items[0], list.items[0]] }], ["role.list", { ...list, revision: "A".repeat(32) }],
      ["account.get", change], ["role.unknown", change], ["__proto__", change], ["toString", change],
    ];
    for (const [id, value] of broken) expect(isReleasedRoleResult(id, value), `${id} ${JSON.stringify(value)}`).toBe(false);
    for (const value of [{ ...change, granted: false }, { ...change, extra: 1 }]) {
      expect(() => ops.grant.project(value as never, { now: NOW } as never), JSON.stringify(value)).toThrowError(expect.objectContaining({ category: "internal" }));
    }
  });

  it("refuses ports that are not the role store", () => {
    const principals = { principal: () => null };
    expect(() => createRoleOperations({ store: {} as RoleAdministrationStore, principals })).toThrow(TypeError);
    expect(() => createRoleOperations({ store: null as unknown as RoleAdministrationStore, principals })).toThrow(TypeError);
    expect(() => createRoleOperations({ store: { facts: () => null, page: () => null, change: () => null }, principals: {} as typeof principals })).toThrow(TypeError);
  });
});

describe("account.get releases the admin revision", () => {
  it("is the absent revision before any admin grant and moves with each change of the admin role only", async () => {
    const { ok, unix, person, revision, adminRevision } = await world();
    await person("pat");
    expect(await adminRevision("pat")).toBe(ZERO);
    await ok("role.grant", await unix(), { projectId: "project-a", accountId: "pat", role: "reader", expectedRevision: await revision("project-a") });
    expect(await adminRevision("pat")).toBe(ZERO);
    await ok("admin_role.grant", await unix(), { accountId: "pat", expectedRevision: ZERO });
    const a1 = await adminRevision("pat");
    expect(isRoleRevision(a1) && a1 !== ZERO).toBe(true);
    await ok("admin_role.revoke", await unix(), { accountId: "pat", expectedRevision: a1 });
    const a2 = await adminRevision("pat");
    expect(a2).not.toBe(a1);
    expect(a2).not.toBe(ZERO);
  });
});

// test-tier: heavy (network listeners, durable SQLite stores)
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildOperationsRuntime, type ConfiguredProjectMutationOptions } from "@/server/bootstrap/operations-runtime";
import { ProjectLaunchCommandResolver } from "@/server/launch-command";
import { SESSION_COOKIE } from "@/server/transports/authentication-http-boundary";
import { createOperationsHttp, type OperationsHttpRuntime } from "@/server/transports/operations-http";
import { createOperationsMcp, OPERATIONS_MCP_TOOLS } from "@/server/transports/operations-mcp";
import type { Worktree } from "@/shared/contracts";
import type { PublicOperationError } from "@/shared/contracts/operations";
import { projectMutationIds, type ProjectMutationId } from "@/shared/contracts/project-mutations";
import type { VerifiedProviderSession } from "../authentication";
import { iso, NOW } from "./adapters/credential-verifier-fixture";
import { answer, knowledgeFixture, type GrantRows, type KnowledgeFixture, type Mode } from "./knowledge-writes-fixture";

/**
 * D3-3b on the mounted transports: the six project and registration
 * mutations through the real composition (registry, runner, verifiers,
 * grants, resolver, retention and the bootstrap's project mutation ports
 * over the real SQLite store), on the API listener (bearer and provider
 * cookie), the unix and worker listeners and `/mcp/operations`. The
 * controller's host work is fixture ports: a Git double that canonicalizes a
 * path to itself, the real launch resolver over synthetic repositories (an
 * empty directory with a `package.json`), a port probe that finds every
 * fixed synthetic port free (none is bound), a recording registration hold,
 * settlement and detach cleanup, and a recording change publisher.
 *
 * Covered elsewhere and not repeated: the runner's decisions, commit points,
 * receipts and races (`project-mutations-*.test.ts`), the adapters' size
 * classes and key carriage (`operations-http.test.ts`,
 * `operations-mcp-projects.test.ts`), the token-mode installation and the
 * zero-role agent on the installed package (`scripts/package-rbac.mjs`) and
 * the token-mode archive and restore (`knowledge-transports.test.ts`). Here:
 * one key replayed across transports in open mode, the better-auth role
 * matrix with API and MCP parity and the worker exclusion, and authority
 * issued and revoked through the real account, token and role operations.
 */
const grants: GrantRows = {
  insert: (database, account, role, projectId) => database.prepare(
    "INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,?,'project',?,?)").run(account, role, projectId, iso(NOW)),
  remove: (database, account, role) => {
    if (role) database.prepare("DELETE FROM account_grants WHERE account_id=? AND role=?").run(account, role);
    else database.prepare("DELETE FROM account_grants WHERE account_id=?").run(account);
  },
};
const fixtures: KnowledgeFixture[] = [];
const cleanups: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
  for (const f of fixtures.splice(0)) f.cleanup();
});

const ORIGIN = "https://controller.test";
const A = "project-a", B = "project-b";
type Reply = { status: number; body: Record<string, unknown> };
type Answer = { status: number; body: unknown };
type Listener = "api" | "unix" | "worker";
type Row = Record<string, unknown>;
const refusal = (category: string, status: number, reason: string, effect: string | null = "not_started", retry = "none") =>
  ({ status, body: { error: answer(category, status, reason, retry, effect) } });
const MASKED = refusal("not_found", 404, "resource_not_found");
const DENIED = refusal("forbidden", 403, "permission_denied");
const NOT_SERVED = refusal("not_found", 404, "operation_not_found", null);
const toolOf = (id: string) => OPERATIONS_MCP_TOOLS.find(tool => tool.operation === id)!.name;

/** A tool reply as `{ status, body }` of the HTTP adapter: the HTTP refusal before dispatch, the JSON-RPC error's data, or the released value. */
function answerOf(reply: Reply): Answer {
  if (reply.status !== 200) return reply;
  const body = reply.body as { error?: { data?: PublicOperationError }; result?: { isError?: boolean; structuredContent?: unknown } };
  if (body.error) return { status: body.error.data!.status, body: { error: body.error.data } };
  const content = body.result!.structuredContent as { error?: PublicOperationError };
  return body.result!.isError ? { status: content.error!.status, body: content } : { status: 200, body: content };
}

async function world(mode: Mode) {
  const f = await knowledgeFixture(mode, { humans: mode === "better-auth", grants }); fixtures.push(f);

  /** A synthetic repository: an empty directory with the `package.json` the launch resolver reads. */
  const repo = (name: string) => {
    const path = join(f.root, "repos", name);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "package.json"), JSON.stringify({ scripts: { dev: "next dev" } }));
    return path;
  };
  const host = {
    canonical: [] as string[],
    holds: { acquired: [] as string[], released: [] as string[], active: new Set<string>() },
    settled: [] as string[],
    detached: [] as Array<[registrationId: string, repositoryPath: string]>,
    notified: [] as string[],
  };
  const projectMutations: ConfiguredProjectMutationOptions = {
    git: {
      canonicalRepositoryPath: async (path: string) => { host.canonical.push(path); return path; },
      list: async (path: string): Promise<Worktree[]> =>
        [{ path, head: "0".repeat(40), shortHead: "0000000", branch: "main", detached: false, locked: false, prunable: false, dirty: false }],
    },
    commands: new ProjectLaunchCommandResolver(),
    isPortAvailable: async () => true,
    acquireRegistration: async id => {
      host.holds.acquired.push(id); host.holds.active.add(id);
      return { release: () => { host.holds.active.delete(id); host.holds.released.push(id); } };
    },
    registrationSettled: id => { host.settled.push(id); return true; },
    registrationDetached: (id, repositoryPath) => { host.detached.push([id, repositoryPath]); },
    changed: (projectId, registrationId, operationId) => { host.notified.push(`${operationId} ${String(projectId)} ${String(registrationId)}`); },
  };
  const composed = buildOperationsRuntime({ ...f.runtimeOptions(), projectMutations });
  if (!composed.supported) throw new Error("expected a supported mode");
  const sessions = new Map<string, VerifiedProviderSession>();
  const runtime: OperationsHttpRuntime = {
    ...composed,
    resolveSession: headers => {
      const cookie = headers.get("cookie") ?? "", prefix = `${SESSION_COOKIE}=`;
      const session = cookie.startsWith(prefix) ? sessions.get(cookie.slice(prefix.length)) : undefined;
      return { result: Promise.resolve(session ? { session } : null), settled: Promise.resolve() } as unknown as ReturnType<typeof composed.resolveSession>;
    },
  };
  const servers = {} as Record<Listener | "mcp", HttpServer>;
  const listen = async (name: Listener | "mcp", handler: (request: IncomingMessage, response: ServerResponse) => void, stop: () => Promise<void>) => {
    const server = createServer(handler);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => { await stop(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
    servers[name] = server;
  };
  for (const listener of ["api", "unix", "worker"] as const) {
    const adapter = createOperationsHttp({ runtime, listener, ...(listener === "api" ? { cookieBoundary: { origin: ORIGIN, cookieBytes: 8192 } } : {}) });
    await listen(listener, (request, response) => { void adapter.handle(request, response); }, async () => { adapter.stop(); await adapter.drain(); });
  }
  const mcp = createOperationsMcp({ runtime });
  await listen("mcp", (request, response) => { void mcp.handle(request, response); }, async () => { mcp.stop(); await mcp.drain(); });

  const send = (name: Listener | "mcp", path: string, body: string, headers: Record<string, string>) => new Promise<Reply>((resolve, reject) => {
    const call = httpRequest({ host: "127.0.0.1", port: (servers[name].address() as AddressInfo).port, path, method: "POST", headers }, response => {
      const chunks: Buffer[] = []; response.on("data", chunk => chunks.push(chunk)); response.on("error", reject);
      response.on("end", () => {
        try { resolve({ status: response.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "null") }); } catch (cause) { reject(cause); }
      });
    });
    call.on("error", reject); call.end(body);
  });
  /** One operation on an HTTP listener: a bearer `secret` or a provider `cookie` (API only), and the `Idempotency-Key` header. */
  const post = async (listener: Listener, operation: string, input: unknown, options: { secret?: string; cookie?: string; key?: string } = {}): Promise<Answer> => {
    const reply = await send(listener, `/api/operations/${operation}`, JSON.stringify(input), {
      "Content-Type": "application/json",
      ...(options.secret ? { Authorization: `Bearer ${options.secret}` } : {}),
      ...(options.cookie ? { Host: "controller.test", Origin: ORIGIN, Cookie: `${SESSION_COOKIE}=${options.cookie}` } : {}),
      ...(options.key !== undefined ? { "Idempotency-Key": options.key } : {}),
    });
    return { status: reply.status, body: reply.body };
  };
  /** One raw, unbound tool call on `/mcp/operations`; `key` is the reserved `idempotencyKey` argument. */
  const tool = async (operation: string, input: Record<string, unknown>, options: { secret?: string; key?: string } = {}) => answerOf(await send("mcp", "/mcp/operations",
    JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: toolOf(operation), arguments: { ...input, ...(options.key !== undefined ? { idempotencyKey: options.key } : {}) } } }),
    { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(options.secret ? { Authorization: `Bearer ${options.secret}` } : {}) }));
  /** A human with a fresh provider session behind cookie `c-<id>`: an installation admin, or holding the given project roles. */
  const person = async (id: string, options: { admin?: boolean; roles?: ReadonlyArray<[role: string, projectId: string]> } = {}) => {
    const h = await f.human(id, options.roles ?? []);
    if (options.admin) await f.admitted(() => { f.database.prepare("INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,'admin','installation',NULL,?)").run(id, iso(NOW)); });
    sessions.set(`c-${id}`, h.session);
    return `c-${id}`;
  };
  const all = (statement: string, ...values: unknown[]) => f.admitted(() => f.database.prepare(statement).all(...values) as Row[]);
  /** Everything a project mutation could write: Knowledge projects, registration mappings, grants, audits and retained records. */
  const durable = async () => ({
    projects: await all("SELECT id,name,status,revision FROM knowledge_projects ORDER BY id"),
    registrations: await all("SELECT id,name,repository_path,port,parent_project_id,mapping_version FROM projects ORDER BY id"),
    grants: await all("SELECT account_id,role,scope_kind,project_id FROM account_grants ORDER BY account_id,role,project_id"),
    audits: await all("SELECT id,event_type,actor FROM controller_audit_events ORDER BY id"),
    records: await f.records(),
  });
  return { f, host, repo, post, tool, person, all, durable, sessions };
}
type World = Awaited<ReturnType<typeof world>>;

/** Valid inputs of the six on `project` and `registration`, for refusal sweeps. */
const sweep = (project: string, registration: string, destination: string): Readonly<Record<ProjectMutationId, Record<string, unknown>>> => ({
  "project.create": { name: "Never created" },
  "project.archive": { projectId: project, expectedRevision: 1 },
  "project.restore": { projectId: project, expectedRevision: 1 },
  "registration.attach": { projectId: project, name: "never-attached", repositoryPath: "/nonexistent/never-attached", port: 41_999, launchPreset: "none" },
  "registration.detach": { registrationId: registration, expectedMappingVersion: 1 },
  "registration.move": { registrationId: registration, expectedMappingVersion: 1, destinationProjectId: destination },
});

/** No hold is live, and every one taken was released once. */
function holdsSettled(w: World) {
  expect(w.host.holds.active.size).toBe(0);
  expect([...w.host.holds.released].sort()).toEqual([...w.host.holds.acquired].sort());
}

describe("project and registration mutations on the mounted transports (D3-3b)", () => {
  it("open: each of the six commits once on MCP with its key and replays on the API; the unix operator runs the same key fresh as itself; the worker listener serves none", async () => {
    const w = await world("open");
    const alpha = w.repo("alpha"), web = w.repo("web");
    /** The fresh write on MCP, then the API replay of the same key: the same answer, and nothing else written. */
    const once = async (operation: ProjectMutationId, input: Record<string, unknown>, key: string) => {
      const fresh = await w.tool(operation, input, { key });
      expect(fresh.status, operation).toBe(200);
      const after = await w.durable(), notified = w.host.notified.length, acquired = w.host.holds.acquired.length;
      expect(await w.post("api", operation, input, { key }), operation).toEqual(fresh);
      expect(await w.durable(), operation).toEqual(after);
      expect(w.host.notified, operation).toHaveLength(notified);
      expect(w.host.holds.acquired, operation).toHaveLength(acquired);
      return fresh.body as Record<string, Record<string, unknown>>;
    };

    const created = await once("project.create", { name: "Gamma", registration: { repositoryPath: alpha, port: 41_001, launchPreset: "node" } }, "k-create");
    const P = created.project.projectId as string, R1 = created.registration.registrationId as string, v1 = created.registration.mappingVersion as number;
    expect(created).toEqual({ project: { projectId: P, name: "Gamma", status: "active", revision: 1 }, registration: { registrationId: R1, projectId: P, name: "Gamma", port: 41_001, mappingVersion: v1 } });
    expect(P).not.toBe(R1);
    const attached = await once("registration.attach", { projectId: P, name: "web", repositoryPath: web, port: 41_002, launchPreset: "node" }, "k-attach");
    const R2 = attached.registration.registrationId as string, v2 = attached.registration.mappingVersion as number;
    expect(attached).toEqual({ registration: { registrationId: R2, projectId: P, name: "web", port: 41_002, mappingVersion: v2 } });
    const moved = await once("registration.move", { registrationId: R2, expectedMappingVersion: v2, destinationProjectId: A }, "k-move");
    const v3 = moved.registration.mappingVersion as number;
    expect(moved).toEqual({ registration: { registrationId: R2, projectId: A, name: "web", port: 41_002, mappingVersion: v3 } });
    expect(v3).toBeGreaterThan(v2);
    expect(await once("project.archive", { projectId: P, expectedRevision: 1 }, "k-archive")).toEqual({ project: { projectId: P, name: "Gamma", status: "archived", revision: 2 } });
    expect(await once("project.restore", { projectId: P, expectedRevision: 2 }, "k-restore")).toEqual({ project: { projectId: P, name: "Gamma", status: "active", revision: 3 } });
    expect(await once("registration.detach", { registrationId: R1, expectedMappingVersion: v1 }, "k-detach")).toEqual({ registrationId: R1, projectId: P, detached: true });

    // The project outlives its detached registration; the moved one stays under its new parent.
    const state = await w.durable();
    expect(state.projects.find(row => row.id === P)).toEqual({ id: P, name: "Gamma", status: "active", revision: 3 });
    expect(state.registrations).toEqual([{ id: R2, name: "web", repository_path: web, port: 41_002, parent_project_id: A, mapping_version: v3 }]);
    expect(w.host.canonical).toEqual([alpha, web]);
    expect(w.host.detached).toEqual([[R1, alpha]]);
    // Settlement is asked only for the move and the detach, under their holds.
    expect([...new Set(w.host.settled)].sort()).toEqual([R1, R2].sort());
    expect(w.host.notified).toEqual([`project.create ${P} ${R1}`, `registration.attach ${P} ${R2}`, `registration.move ${P} ${R2}`, `registration.move ${A} ${R2}`,
      `project.archive ${P} null`, `project.restore ${P} null`, `registration.detach ${P} ${R1}`]);
    holdsSettled(w);

    // The operator is its own principal: the installation's key runs fresh on unix and replays there.
    const operator = await w.post("unix", "project.create", { name: "Operator" }, { key: "k-create" });
    expect(operator).toEqual({ status: 200, body: { project: { projectId: expect.any(String), name: "Operator", status: "active", revision: 1 }, registration: null } });
    expect(await w.post("unix", "project.create", { name: "Operator" }, { key: "k-create" })).toEqual(operator);
    expect([...await w.f.records()].sort()).toEqual([
      "k-archive installation completed", "k-attach installation completed", "k-create installation completed", "k-create operator completed",
      "k-detach installation completed", "k-move installation completed", "k-restore installation completed",
    ]);

    // The worker listener is excluded from all six, keyed or not, before any work.
    const before = await w.durable();
    for (const [operation, input] of Object.entries(sweep(P, R2, B))) {
      expect(await w.post("worker", operation, input), operation).toEqual(NOT_SERVED);
      expect(await w.post("worker", operation, input, { key: `w-${operation}` }), operation).toEqual(NOT_SERVED);
    }
    expect(await w.durable()).toEqual(before);
  }, 30_000);

  it("better-auth: an admin creates and a maintainer of both projects attaches, archives, restores, moves and detaches over the cookie API, each keyed and replayed; a stale mapping and a project the maintainer does not manage are refused", async () => {
    const w = await world("better-auth");
    const ada = await w.person("ada", { admin: true }), bob = await w.person("bob", { roles: [["maintainer", A], ["maintainer", B]] });
    const alpha = w.repo("alpha"), web = w.repo("web");
    const grantsBefore = (await w.durable()).grants;
    /** A fresh keyed write and its replay: the same answer and nothing else written. */
    const once = async (cookie: string, operation: ProjectMutationId, input: Record<string, unknown>, key: string) => {
      const fresh = await w.post("api", operation, input, { cookie, key });
      expect(fresh.status, `${operation} ${JSON.stringify(fresh.body)}`).toBe(200);
      const after = await w.durable();
      expect(await w.post("api", operation, input, { cookie, key }), operation).toEqual(fresh);
      expect(await w.durable(), operation).toEqual(after);
      return fresh.body as Record<string, Record<string, unknown>>;
    };

    // projects:create is an installation permission: the admin holds it, a maintainer of every project does not.
    const created = await once(ada, "project.create", { name: "Delta", registration: { repositoryPath: alpha, port: 41_011, launchPreset: "node" } }, "ada-create");
    const P = created.project.projectId as string, R1 = created.registration.registrationId as string, v1 = created.registration.mappingVersion as number;
    expect(created).toEqual({ project: { projectId: P, name: "Delta", status: "active", revision: 1 }, registration: { registrationId: R1, projectId: P, name: "Delta", port: 41_011, mappingVersion: v1 } });
    let before = await w.durable();
    expect(await w.post("api", "project.create", { name: "Not allowed" }, { cookie: bob, key: "bob-create" })).toEqual(DENIED);
    expect(await w.durable()).toEqual(before);
    // Creation grants nobody a project role.
    expect(before.grants).toEqual(grantsBefore);

    expect(await once(bob, "project.archive", { projectId: A, expectedRevision: 1 }, "bob-archive")).toEqual({ project: { projectId: A, name: A, status: "archived", revision: 2 } });
    expect(await once(bob, "project.restore", { projectId: A, expectedRevision: 2 }, "bob-restore")).toEqual({ project: { projectId: A, name: A, status: "active", revision: 3 } });
    const attached = await once(bob, "registration.attach", { projectId: A, name: "web", repositoryPath: web, port: 41_012, launchPreset: "node" }, "bob-attach");
    const R2 = attached.registration.registrationId as string, v2 = attached.registration.mappingVersion as number;
    expect(attached).toEqual({ registration: { registrationId: R2, projectId: A, name: "web", port: 41_012, mappingVersion: v2 } });
    const moved = await once(bob, "registration.move", { registrationId: R2, expectedMappingVersion: v2, destinationProjectId: B }, "bob-move");
    const v3 = moved.registration.mappingVersion as number;
    expect(moved).toEqual({ registration: { registrationId: R2, projectId: B, name: "web", port: 41_012, mappingVersion: v3 } });

    // The observed version is gone after the move: a fresh move or detach at it is a conflict and writes nothing.
    before = await w.durable();
    for (const [operation, input] of [
      ["registration.move", { registrationId: R2, expectedMappingVersion: v2, destinationProjectId: A }],
      ["registration.detach", { registrationId: R2, expectedMappingVersion: v2 }],
    ] as const) {
      expect(await w.post("api", operation, input, { cookie: bob, key: `stale-${operation}` }), operation).toEqual(refusal("conflict", 409, "mapping_version_conflict"));
    }
    expect(await w.durable()).toEqual(before);
    expect(await once(bob, "registration.detach", { registrationId: R2, expectedMappingVersion: v3 }, "bob-detach")).toEqual({ registrationId: R2, projectId: B, detached: true });
    expect(w.host.detached).toEqual([[R2, web]]);

    // The admin's new project is invisible to the maintainer of the other two: refused exactly as a missing one.
    before = await w.durable();
    for (const [operation, input] of Object.entries(sweep(P, R1, A)).filter(([operation]) => operation !== "project.create")) {
      const missing = { ...input, ...("projectId" in input ? { projectId: "missing-project" } : { registrationId: "missing-registration" }) };
      expect(await w.post("api", operation, input, { cookie: bob }), operation).toEqual(MASKED);
      expect(await w.post("api", operation, missing, { cookie: bob }), operation).toEqual(MASKED);
    }
    expect(await w.durable()).toEqual(before);
    expect((await w.durable()).registrations.map(row => [row.id, row.parent_project_id])).toEqual([[R1, P]]);
    expect([...await w.f.records()].sort()).toEqual(["ada-create account:ada completed", "bob-archive account:bob completed", "bob-attach account:bob completed",
      "bob-detach account:bob completed", "bob-move account:bob completed", "bob-restore account:bob completed"]);
    holdsSettled(w);
  }, 30_000);

  it("better-auth: manage on both sides of a move, project:manage for the rest, agents never; API and MCP refuse an agent alike, and the worker listener serves none", async () => {
    const w = await world("better-auth");
    const bob = await w.person("bob", { roles: [["maintainer", A]] });
    const attached = await w.post("api", "registration.attach", { projectId: A, name: "api", repositoryPath: w.repo("api"), port: 41_021, launchPreset: "node" }, { cookie: bob });
    expect(attached.status).toBe(200);
    const R = (attached.body as { registration: { registrationId: string; mappingVersion: number } }).registration;
    const move = { registrationId: R.registrationId, expectedMappingVersion: R.mappingVersion, destinationProjectId: B };
    const detach = { registrationId: R.registrationId, expectedMappingVersion: R.mappingVersion };
    const people: Array<[label: string, roles: ReadonlyArray<[string, string]>, Array<[ProjectMutationId, Record<string, unknown>, Answer]>]> = [
      ["maintainer of the source, reader of the destination", [["maintainer", A], ["reader", B]], [["registration.move", move, DENIED]]],
      ["maintainer of the source only", [["maintainer", A]], [["registration.move", move, MASKED]]],
      ["reader of the source, maintainer of the destination", [["reader", A], ["maintainer", B]], [["registration.move", move, DENIED]]],
      ["reader", [["reader", A]], [["project.archive", { projectId: A, expectedRevision: 1 }, DENIED], ["registration.detach", detach, DENIED],
        ["registration.attach", sweep(A, "", B)["registration.attach"], DENIED]]],
      ["operator of both", [["operator", A], ["operator", B]], [["project.archive", { projectId: A, expectedRevision: 1 }, DENIED], ["registration.move", move, DENIED]]],
      ["zero roles", [], [["project.create", { name: "No" }, DENIED], ["project.restore", { projectId: A, expectedRevision: 1 }, MASKED], ["registration.detach", detach, MASKED]]],
    ];
    const cookies: string[] = [];
    for (const [index, [, roles]] of people.entries()) cookies.push(await w.person(`human-${index}`, { roles }));
    // An agent with an operator grant on B and two stored grants no agent may hold: maintainer of A and the installation admin.
    await w.f.agent("bot", [["maintainer", A], ["operator", B]]);
    await w.f.admitted(() => { w.f.database.prepare("INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES('bot','admin','installation',NULL,?)").run(iso(NOW)); });
    const bot = w.f.agents.get("bot")!;
    const agentCases: Array<[ProjectMutationId, Record<string, unknown>, Answer]> = [
      ["project.create", { name: "Bot" }, DENIED],
      ["project.archive", { projectId: A, expectedRevision: 1 }, MASKED],
      ["project.archive", { projectId: B, expectedRevision: 1 }, DENIED],
      ["registration.attach", sweep(B, "", A)["registration.attach"], DENIED],
      ["registration.move", move, MASKED],
      ["registration.detach", detach, MASKED],
    ];
    const before = await w.durable(), acquired = w.host.holds.acquired.length;
    for (const [index, [label, , cases]] of people.entries()) {
      for (const [operation, input, expected] of cases) {
        expect(await w.post("api", operation, input, { cookie: cookies[index], key: `h-${index}-${operation}` }), `${label} ${operation}`).toEqual(expected);
      }
    }
    for (const [index, [operation, input, expected]] of agentCases.entries()) {
      const key = `bot-${index}`;
      const viaApi = await w.post("api", operation, input, { secret: bot, key });
      expect(viaApi, `api ${operation}`).toEqual(expected);
      expect(await w.tool(operation, input, { secret: bot, key }), `mcp ${operation}`).toEqual(viaApi);
      expect(await w.tool(operation, input, { secret: bot }), `mcp unkeyed ${operation}`).toEqual(viaApi);
    }
    // The worker listener accepts the agent and serves none of the six.
    expect((await w.post("worker", "session.describe", {}, { secret: bot })).status).toBe(200);
    for (const [operation, input] of Object.entries(sweep(A, R.registrationId, B))) {
      expect(await w.post("worker", operation, input, { secret: bot, key: `w-${operation}` }), operation).toEqual(NOT_SERVED);
    }
    // Decided before any hold: nothing written, held, notified or retained.
    expect(await w.durable()).toEqual(before);
    expect(w.host.holds.acquired).toHaveLength(acquired);
    expect(await w.f.records()).toEqual([]);
    holdsSettled(w);
  }, 30_000);

  it("better-auth: authority is what an admin issued: roles from role.grant and a token from account.token_issue; each revocation stops the next write on API and MCP, a committed key replays only while its grant stands, and no role is granted on an archived project", async () => {
    const w = await world("better-auth");
    const ada = await w.person("ada", { admin: true }), bob = await w.person("bob");
    await w.f.agent("bot");
    /** An admin role change on B at the current revision, as answered. */
    const roleChange = async (operation: "role.grant" | "role.revoke", accountId: string, name: string) => {
      const listed = await w.post("api", "role.list", { projectId: B }, { cookie: ada });
      expect(listed.status).toBe(200);
      return w.post("api", operation, { projectId: B, accountId, role: name, expectedRevision: (listed.body as { revision: string }).revision }, { cookie: ada });
    };
    /** An admin role change on B at the current revision, answered 200. */
    const role = async (operation: "role.grant" | "role.revoke", accountId: string, name: string) => {
      expect(await roleChange(operation, accountId, name), `${operation} ${accountId} ${name}`).toMatchObject({ status: 200, body: { changed: true } });
    };
    /** The admin's own archive or restore of B: the installation role holds the maintainer permissions on every project. */
    const adaProject = async (operation: "project.archive" | "project.restore", expectedRevision: number, key: string) => {
      const status = operation === "project.archive" ? "archived" : "active";
      expect(await w.post("api", operation, { projectId: B, expectedRevision }, { cookie: ada, key }), `${operation} ${expectedRevision}`)
        .toEqual({ status: 200, body: { project: { projectId: B, name: B, status, revision: expectedRevision + 1 } } });
    };
    const issued = await w.post("api", "account.token_issue", { accountId: "bot" }, { cookie: ada });
    expect(issued.status).toBe(200);
    const { token, tokenId } = issued.body as { token: string; tokenId: string };
    const archiveB = { projectId: B, expectedRevision: 1 };
    /** The agent's archive of B on the API and MCP: the same answer on both. */
    const agentArchive = async () => {
      const viaApi = await w.post("api", "project.archive", archiveB, { secret: token, key: "bot-archive" });
      expect(await w.tool("project.archive", archiveB, { secret: token, key: "bot-archive" })).toEqual(viaApi);
      return viaApi;
    };

    // The issued token authenticates; without a role B is invisible, with operator it is visible and still not manageable.
    expect(await agentArchive()).toEqual(MASKED);
    await role("role.grant", "bot", "operator");
    expect(await agentArchive()).toEqual(DENIED);

    // The maintainer role is the human's authority for B; nothing is written before it exists.
    expect(await w.post("api", "project.archive", archiveB, { cookie: bob, key: "bob-archive" })).toEqual(MASKED);
    await role("role.grant", "bob", "maintainer");
    const archived = await w.post("api", "project.archive", archiveB, { cookie: bob, key: "bob-archive" });
    expect(archived).toEqual({ status: 200, body: { project: { projectId: B, name: B, status: "archived", revision: 2 } } });

    // Revoked: the committed key's replay and a fresh restore are refused as for a missing project, with no write.
    await role("role.revoke", "bob", "maintainer");
    let before = await w.durable();
    expect(await w.post("api", "project.archive", archiveB, { cookie: bob, key: "bob-archive" })).toEqual(MASKED);
    expect(await w.post("api", "project.restore", { projectId: B, expectedRevision: 2 }, { cookie: bob, key: "bob-restore" })).toEqual(MASKED);
    expect(await w.durable()).toEqual(before);
    // No role is granted on an archived project: the admin's grant is refused before any effect, with no write.
    expect(await roleChange("role.grant", "bob", "maintainer")).toEqual(refusal("conflict", 409, "project_archived"));
    expect(await w.durable()).toEqual(before);
    // The admin restores B herself, and only then grants the role again.
    await adaProject("project.restore", 2, "ada-restore");
    await role("role.grant", "bob", "maintainer");
    // Granted again: the same key replays the original archive answer and changes nothing; B stays active.
    before = await w.durable();
    expect(before.projects.find(row => row.id === B)).toEqual({ id: B, name: B, status: "active", revision: 3 });
    expect(await w.post("api", "project.archive", archiveB, { cookie: bob, key: "bob-archive" })).toEqual(archived);
    expect(await w.durable()).toEqual(before);
    // Archived again by the admin, B is restored by the maintainer at its current revision under the once refused key.
    await adaProject("project.archive", 3, "ada-archive");
    expect(await w.post("api", "project.restore", { projectId: B, expectedRevision: 4 }, { cookie: bob, key: "bob-restore" }))
      .toEqual({ status: 200, body: { project: { projectId: B, name: B, status: "active", revision: 5 } } });

    // The revoked token and the ended provider session are no credential: refused before any operation, on every transport.
    expect(await w.post("api", "account.token_revoke", { accountId: "bot", tokenId }, { cookie: ada })).toMatchObject({ status: 200, body: { changed: true } });
    const session = w.sessions.get(bob)!;
    w.f.provider.store.sessions.delete(session.sessionId);
    w.f.provider.store.evidenceRows.delete(session.sessionId);
    before = await w.durable();
    const unauthenticated = { status: 401, body: { error: { category: "unauthenticated" } } };
    expect(await w.post("api", "project.archive", { projectId: B, expectedRevision: 5 }, { secret: token, key: "bot-late" })).toMatchObject(unauthenticated);
    expect(await w.tool("project.archive", { projectId: B, expectedRevision: 5 }, { secret: token, key: "bot-late" })).toMatchObject(unauthenticated);
    expect(await w.post("api", "project.archive", { projectId: B, expectedRevision: 5 }, { cookie: bob, key: "bob-late" }))
      .toEqual(refusal("unauthenticated", 401, "invalid_credential", null, "reauthenticate"));
    expect(await w.durable()).toEqual(before);
    expect(await w.all("SELECT id,status,revision FROM knowledge_projects WHERE id=?", B)).toEqual([{ id: B, status: "active", revision: 5 }]);
    expect((await w.f.records()).filter(record => !record.includes("account:ada"))).toEqual(["bob-archive account:bob completed", "bob-restore account:bob completed"]);
    expect((await w.f.records()).filter(record => record.startsWith("ada-"))).toEqual(["ada-archive account:ada completed", "ada-restore account:ada completed"]);
  }, 30_000);
});

// Every mutation the sweeps name is one of the six.
it("names exactly the six project and registration mutations in its refusal sweeps", () => {
  expect(Object.keys(sweep(A, "r", B)).sort()).toEqual([...projectMutationIds].sort());
});

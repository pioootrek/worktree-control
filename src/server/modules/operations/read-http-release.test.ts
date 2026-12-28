// test-tier: heavy (network listeners, strict SQLite admission)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, request as httpRequest, type Server as HttpServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import { createControllerOperationEligibility } from "@/server/bootstrap/authentication-provider-lifetime";
import { AuthenticationRequestBudget } from "@/server/bootstrap/authentication-request-budget";
import { SqliteStateStore } from "@/server/sqlite-store";
import { ownedFixtureDatabase } from "@/server/unmanaged-sqlite-fixture";
import { resolveAppPaths } from "@/server/paths";
import { createOperationsHttp } from "@/server/transports/operations-http";
import { hash, iso, NOW, token } from "./adapters/credential-verifier-fixture";
import { addRegistration, storedCredentials } from "../../../../tests/support/stored-state";

/**
 * D3-1e: the direct HTTP adapter (API and unix) delivers a read's or query's
 * value AND the operation's own refusal (authorization, input, a query step)
 * inside the admitted phase that established it, through the production
 * composition with strict SQLite admission. Each response has exactly one
 * write attempt: a write that throws, before its headers or after part of its
 * output, terminates the response and is never replaced, on the release path
 * and on the transport's own fallback refusals alike.
 */
const cleanups: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); vi.restoreAllMocks(); });
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; };
let ports = 0;
const tree = (path: string) => ({ path, branch: "main", head: "b".repeat(40), shortHead: "bbbbbbbb", detached: false, locked: false, prunable: false, dirty: false, statusError: "private" });
const refusal = (category: string, status: number, reason: string, retry = "none") => ({ error: { category, status, reason, retry, effect: null } });

/** A write fault applied to the next server response: its writeHead throws, or its end writes part of the body and then throws. */
type Fault = "head" | "partial";
/**
 * What the server did with one response: each writeHead with the real gate's
 * admitted count, each end and destroy call, and whether it had finished when
 * it closed. (Node marks every closed response `destroyed`, so the destroy calls are counted instead.)
 */
interface Observed { heads: { status: number; admitted: number }[]; ends: number; destroys: number; closed?: { finished: boolean } }
/** What the client received: no response at all (`status: null`), or a status and body that may be incomplete. */
interface Received { status: number | null; text: string; complete: boolean }

async function fixture(mode: "open" | "better-auth", setup: { limits?: { responseBytes?: number } } = {}) {
  const root = mkdtempSync(join(tmpdir(), "read-http-release-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const store = new SqliteStateStore(resolveAppPaths(join(root, "data")).databasePath, undefined, { admission: "strict" });
  cleanups.push(() => store.close());
  const admission = store.admission;
  vi.spyOn(store, "admission", "get").mockReturnValue(admission);
  const db = ownedFixtureDatabase(store), installation = token("wsi"), agent = token("wts");
  const ids = await admission.run(() => {
    const policy = store.getAuthenticationPolicy();
    store.saveAuthenticationPolicy({ ...policy, mode, token: { id: installation.slice(4, 40), prefix: installation.slice(0, 40), verifierHash: hash(installation), createdAt: iso(NOW) } }, "fixture", "fixture");
    store.savePrincipal({ id: "agent", kind: "agent", status: "active" }, "fixture");
    storedCredentials(store).saveCredential({ id: agent.slice(4, 40), principalId: "agent", kind: "agent_token", label: "fixture", tokenPrefix: agent.slice(0, 40), verifierHash: hash(agent), status: "active", expiresAt: null, createdAt: iso(NOW), revokedAt: null, lastUsedAt: null }, "fixture");
    for (const id of ["project-a", "project-b"]) store.saveKnowledgeProject({ id, name: id, status: "active", revision: 1, createdAt: iso(NOW), updatedAt: iso(NOW) }, "fixture");
    const register = (name: string, parent: string) => {
      const id = addRegistration(store, { name, repositoryPath: `/repo/${name}`, port: 7600 + ports++, executable: "node", args: ["server.js"] }).id;
      db.prepare("UPDATE project_mapping_clock SET value=value+1 WHERE singleton=1").run();
      db.prepare("UPDATE projects SET parent_project_id=?,mapping_version=(SELECT value FROM project_mapping_clock WHERE singleton=1) WHERE id=?").run(parent, id);
      return id;
    };
    return { a: register("alpha", "project-a"), b: register("beta-repo", "project-b") };
  });
  const gates = new Map<string, ReturnType<typeof deferred<unknown[]>>>();
  const git = {
    listTrees: vi.fn((path: string): Promise<readonly unknown[]> => gates.get(path)?.promise ?? Promise.resolve([tree(path)])),
    worktreeDirty: vi.fn(async () => false),
  };
  const placement = { statusSummary: vi.fn(() => ({ phase: "stopped", worktreePath: null, startedAt: null })) };
  const eligibility = createControllerOperationEligibility({ maintenance: () => false, stopping: () => false, configurationRestartRequired: () => false, runtime: () => undefined });
  const built = buildOperationsRuntime({ store, activeMode: mode, now: Date.now, logs: { controller() {} }, provider: null, eligibility,
    projectReads: { placement, git },
    requestBudget: new AuthenticationRequestBudget(16, 4), listeners: { api: () => true, unix: () => true, worker: () => true, mcp: () => true } });
  if (!built.supported) throw new Error("unsupported");
  const observed: Observed[] = [];
  const faults: Fault[] = [];
  /** Wraps one server response: records every writeHead (with the admitted count) and end, and applies a queued fault once. */
  const observe = (response: ServerResponse) => {
    const entry: Observed = { heads: [], ends: 0, destroys: 0 };
    observed.push(entry);
    const fault = faults.shift();
    const head = response.writeHead.bind(response) as (...args: unknown[]) => ServerResponse;
    const end = response.end.bind(response) as (...args: unknown[]) => ServerResponse;
    response.writeHead = ((...args: unknown[]) => {
      entry.heads.push({ status: args[0] as number, admitted: store.admissionSnapshot().coreActive });
      if (fault === "head") throw new Error("network write failed before headers");
      return head(...args);
    }) as ServerResponse["writeHead"];
    response.end = ((...args: unknown[]) => {
      entry.ends++;
      if (fault === "partial") {
        // Headers and part of the body reach the socket, then the write fails.
        response.write(String(args[0]).slice(0, 8));
        throw new Error("network write failed after partial output");
      }
      return end(...args);
    }) as ServerResponse["end"];
    const destroy = response.destroy.bind(response) as (...args: unknown[]) => ServerResponse;
    response.destroy = ((...args: unknown[]) => { entry.destroys++; return destroy(...args); }) as ServerResponse["destroy"];
    response.once("close", () => { entry.closed = { finished: response.writableFinished }; });
  };
  const servers = {} as Record<"api" | "unix", HttpServer>;
  for (const listener of ["api", "unix"] as const) {
    const adapter = createOperationsHttp({ runtime: built, listener, limits: setup.limits });
    const server = createServer((request, response) => { observe(response); void adapter.handle(request, response); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => { adapter.stop(); await adapter.drain(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
    servers[listener] = server;
  }
  const secret = mode === "better-auth" ? agent : undefined;
  /** One raw request; settles once, whether the response completed, was cut off, or never came. */
  const send = (listener: "api" | "unix", path: string, body: string, method = "POST") => new Promise<Received>(resolve => {
    let settled = false;
    const settle = (value: Received) => { if (!settled) { settled = true; resolve(value); } };
    const credential = listener === "unix" ? undefined : secret;
    const call = httpRequest({ host: "127.0.0.1", port: (servers[listener].address() as AddressInfo).port, path, method, agent: false,
      headers: { "Content-Type": "application/json", ...(credential ? { Authorization: `Bearer ${credential}` } : {}) } }, response => {
      const chunks: Buffer[] = [];
      response.on("data", chunk => chunks.push(chunk));
      response.on("error", () => undefined);
      response.on("close", () => settle({ status: response.statusCode ?? null, text: Buffer.concat(chunks).toString("utf8"), complete: response.complete }));
    });
    call.on("error", () => settle({ status: null, text: "", complete: false }));
    call.end(body);
  });
  const post = (listener: "api" | "unix", operation: string, input: unknown) => send(listener, `/api/operations/${operation}`, JSON.stringify(input));
  /** A completed JSON response, or a failure naming what arrived instead. */
  const json = async (pending: Promise<Received>) => {
    const received = await pending;
    if (!received.complete || received.status === null) throw new Error(`incomplete response: ${JSON.stringify(received)}`);
    return { status: received.status, body: JSON.parse(received.text) as unknown };
  };
  /** The observation of the `index`th server response, once its close was recorded. */
  const settled = async (index: number) => { await vi.waitFor(() => expect(observed[index]?.closed).toBeDefined()); return observed[index]!; };
  const grant = (role: string, projectId: string) => admission.run(() => db.prepare("INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES('agent',?,'project',?,?)").run(role, projectId, iso(NOW)));
  const revoke = () => admission.run(() => db.prepare("DELETE FROM account_grants WHERE account_id='agent'").run());
  const reparent = (id: string, parent: string) => admission.run(() => {
    db.prepare("UPDATE project_mapping_clock SET value=value+1 WHERE singleton=1").run();
    db.prepare("UPDATE projects SET parent_project_id=?,mapping_version=(SELECT value FROM project_mapping_clock WHERE singleton=1) WHERE id=?").run(parent, id);
  });
  const discoveries = (path: string) => git.listTrees.mock.calls.filter(([each]) => each === path).length;
  return { built, store, ids, git, gates, observed, faults, send, post, json, settled, grant, revoke, reparent, discoveries };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

/** Runs one request and returns the client's view with the server's one observation of it. */
async function exchange(f: Fixture, pending: () => Promise<Received>) {
  const index = f.observed.length;
  const received = await pending();
  return { received, observed: await f.settled(index) };
}

/** Exactly one write, made inside an admitted phase of the real gate, and a normally finished response. */
function committedInside(observed: Observed, status: number) {
  expect(observed.heads).toEqual([{ status, admitted: 1 }]);
  expect(observed.ends).toBe(1);
  expect(observed.destroys).toBe(0);
  expect(observed.closed).toEqual({ finished: true });
}

/** One failed write attempt, terminated: no second writeHead or end, the response destroyed and the client given no complete answer. */
function terminatedOnce(received: Received, observed: Observed, fault: Fault) {
  expect(observed.heads).toHaveLength(1);
  expect(observed.ends).toBe(fault === "head" ? 0 : 1);
  expect(observed.destroys).toBeGreaterThanOrEqual(1);
  expect(observed.closed).toEqual({ finished: false });
  expect(received.complete).toBe(false);
  if (fault === "head") expect(received.status).toBeNull();
  else expect(received.text.length).toBeLessThanOrEqual(8);
}

describe("read and query delivery on API and unix commits inside admission (D3-1e)", () => {
  it("better-auth: the operation's own authorization, input and query refusals are each written once inside the admitted phase, with no discovery", async () => {
    const f = await fixture("better-auth");
    await f.grant("reader", "project-a"); await f.grant("secrets", "project-b");
    const cases: ["api" | "unix", string, Record<string, unknown>, number, unknown?][] = [
      // Authorization: a missing project, and a secrets-only project the reader may not read.
      ["api", "project.status", { projectId: "nope" }, 404, refusal("not_found", 404, "resource_not_found")],
      ["api", "project.status", { projectId: "project-b" }, 403, refusal("forbidden", 403, "permission_denied")],
      ["api", "project.worktrees", { projectId: "nope" }, 404, refusal("not_found", 404, "resource_not_found")],
      ["api", "project.worktrees", { projectId: "project-b" }, 403, refusal("forbidden", 403, "permission_denied")],
      // Input: refused before any admitted phase ran the operation, still written inside a fresh one.
      ["api", "project.status", { projectId: "project-a", extra: 1 }, 400, refusal("invalid_request", 400, "unexpected_input")],
      ["api", "project.status", { projectId: "a b" }, 400],
      ["api", "project.list", { limit: 0 }, 400, refusal("invalid_request", 400, "invalid_limit")],
      ["api", "project.worktrees", { projectId: "project-a", extra: 1 }, 400, refusal("invalid_request", 400, "unexpected_input")],
      // Unix is the local operator: no authorization refusal, the same input and missing-project refusals.
      ["unix", "project.status", { projectId: "nope" }, 404, refusal("not_found", 404, "resource_not_found")],
      ["unix", "project.worktrees", { projectId: "nope" }, 404, refusal("not_found", 404, "resource_not_found")],
      ["unix", "project.status", { projectId: "project-a", extra: 1 }, 400, refusal("invalid_request", 400, "unexpected_input")],
      ["unix", "project.list", { limit: 0 }, 400, refusal("invalid_request", 400, "invalid_limit")],
    ];
    for (const [listener, operation, input, status, body] of cases) {
      const label = `${listener} ${operation} ${JSON.stringify(input)}`;
      const { received, observed } = await exchange(f, () => f.post(listener, operation, input));
      expect(received.status, label).toBe(status);
      expect(received.complete, label).toBe(true);
      const parsed = JSON.parse(received.text) as { error: { category: string; status: number } };
      expect(parsed.error.status, label).toBe(status);
      if (body !== undefined) expect(parsed, label).toEqual(body);
      committedInside(observed, status);
    }
    // No refusal above discovered a repository.
    expect(f.git.listTrees).not.toHaveBeenCalled();
    // Positive controls: the values are committed inside admission too, and the query discovers once per call.
    for (const listener of ["api", "unix"] as const) {
      for (const operation of ["project.list", "project.status", "project.worktrees"]) {
        const { received, observed } = await exchange(f, () => f.post(listener, operation, operation === "project.list" ? {} : { projectId: "project-a" }));
        expect(received.status, `${listener} ${operation}`).toBe(200);
        committedInside(observed, 200);
      }
    }
    expect(f.discoveries("/repo/alpha")).toBe(2);
    expect(f.discoveries("/repo/beta-repo")).toBe(0);
  });

  it("better-auth API: a revocation while discovery waits is refused inside admission, once, without discovering again", async () => {
    const f = await fixture("better-auth");
    await f.grant("reader", "project-b");
    const gate = deferred<unknown[]>(); f.gates.set("/repo/beta-repo", gate);
    const index = f.observed.length;
    const pending = f.post("api", "project.worktrees", { projectId: "project-b" });
    await vi.waitFor(() => expect(f.discoveries("/repo/beta-repo")).toBe(1));
    await f.revoke();
    gate.resolve([tree("/repo/beta-repo")]);
    expect(await f.json(pending)).toEqual({ status: 404, body: refusal("not_found", 404, "resource_not_found") });
    committedInside(await f.settled(index), 404);
    // The refusal was reproduced in a fresh admitted phase on the same work result: one discovery.
    expect(f.discoveries("/repo/beta-repo")).toBe(1);
  });

  it("open unix: a registration moved during discovery is a conflict written inside admission, once, without discovering again", async () => {
    const f = await fixture("open");
    const moved = deferred<unknown[]>(); f.gates.set("/repo/beta-repo", moved);
    const index = f.observed.length;
    const pending = f.post("unix", "project.worktrees", { projectId: "project-b" });
    await vi.waitFor(() => expect(f.discoveries("/repo/beta-repo")).toBe(1));
    await f.reparent(f.ids.b, "project-a");
    moved.resolve([tree("/repo/beta-repo")]);
    expect(await f.json(pending)).toEqual({ status: 409, body: refusal("conflict", 409, "resource_changed") });
    committedInside(await f.settled(index), 409);
    expect(f.discoveries("/repo/beta-repo")).toBe(1);
  });

  it("open: an oversized read or query value is one 413 written inside admission on API and unix, after one discovery", async () => {
    const f = await fixture("open", { limits: { responseBytes: 16 } });
    const tooLarge = refusal("payload_too_large", 413, "response_too_large");
    for (const listener of ["api", "unix"] as const) {
      for (const operation of ["project.list", "project.status", "project.worktrees"]) {
        const { received, observed } = await exchange(f, () => f.post(listener, operation, operation === "project.list" ? {} : { projectId: "project-a" }));
        expect({ status: received.status, body: JSON.parse(received.text) as unknown }, `${listener} ${operation}`).toEqual({ status: 413, body: tooLarge });
        committedInside(observed, 413);
      }
    }
    expect(f.discoveries("/repo/alpha")).toBe(2);
  });

  it.each(["head", "partial"] as const)("open: a success write that fails (%s) is terminated, never replaced, and its query is not discovered again", async fault => {
    const f = await fixture("open");
    for (const listener of ["api", "unix"] as const) {
      for (const operation of ["project.status", "project.worktrees"]) {
        const before = f.discoveries("/repo/alpha");
        f.faults.push(fault);
        const { received, observed } = await exchange(f, () => f.post(listener, operation, { projectId: "project-a" }));
        expect(observed.heads, `${listener} ${operation}`).toEqual([{ status: 200, admitted: 1 }]);
        terminatedOnce(received, observed, fault);
        // Part of the output may or may not have left the socket before it was destroyed.
        if (fault === "partial") expect([null, 200]).toContain(received.status);
        expect(f.discoveries("/repo/alpha") - before, `${listener} ${operation}`).toBe(operation === "project.worktrees" ? 1 : 0);
        // The adapter serves the next request normally.
        expect((await f.json(f.post(listener, operation, { projectId: "project-a" }))).status).toBe(200);
      }
    }
  });

  it.each(["head", "partial"] as const)("better-auth: a refusal write that fails (%s) inside admission is terminated, never replaced", async fault => {
    const f = await fixture("better-auth");
    await f.grant("secrets", "project-b");
    const cases: ["api" | "unix", string, Record<string, unknown>, number][] = [
      ["api", "project.status", { projectId: "nope" }, 404],
      ["api", "project.worktrees", { projectId: "project-b" }, 403],
      ["api", "project.status", { projectId: "project-a", extra: 1 }, 400],
      ["unix", "project.worktrees", { projectId: "nope" }, 404],
      ["unix", "project.list", { limit: 0 }, 400],
    ];
    for (const [listener, operation, input, status] of cases) {
      f.faults.push(fault);
      const { received, observed } = await exchange(f, () => f.post(listener, operation, input));
      expect(observed.heads, `${listener} ${operation} ${JSON.stringify(input)}`).toEqual([{ status, admitted: 1 }]);
      terminatedOnce(received, observed, fault);
      if (fault === "partial") expect([null, status]).toContain(received.status);
    }
    expect(f.git.listTrees).not.toHaveBeenCalled();
  });

  it.each(["head", "partial"] as const)("open: the transport's own fallback refusals outside admission are terminated when their write fails (%s), never written twice", async fault => {
    const f = await fixture("open");
    const cases: [string, () => Promise<Received>, number][] = [
      ["unknown operation", () => f.send("api", "/api/operations/project.nope", "{}"), 404],
      ["wrong method", () => f.send("unix", "/api/operations/project.status", "", "PUT"), 400],
      // Raised past the body read and written from the adapter's outer catch.
      ["malformed body", () => f.send("api", "/api/operations/project.status", "{"), 400],
    ];
    for (const [label, pending, status] of cases) {
      f.faults.push(fault);
      const { received, observed } = await exchange(f, pending);
      // Outside admission, and the one attempt.
      expect(observed.heads, label).toEqual([{ status, admitted: 0 }]);
      terminatedOnce(received, observed, fault);
      // Without the fault, the same request is one ordinary refusal.
      const { received: again, observed: control } = await exchange(f, pending);
      expect(again.status, label).toBe(status);
      expect(control.heads, label).toEqual([{ status, admitted: 0 }]);
      expect(control.destroys, label).toBe(0);
      expect(control.closed, label).toEqual({ finished: true });
    }
    expect(f.git.listTrees).not.toHaveBeenCalled();
  });
});

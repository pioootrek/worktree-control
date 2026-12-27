import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { type OperationCredential, OperationError } from "@/features/operations/operation-client";
import {
  describeSession, isKnowledgeOperationName, isKnowledgeWrite, isProjectMutationId, knowledgeOperation, listAllProjects, projectMutation,
  projectHeader, projectRegistrations, projectStatus, projectWorktrees, registrationWorktrees, type ProjectMutationId,
} from "./project-reads-client";

const INSTALLATION_TOKEN = `wsi_${"0123abcd-".repeat(4)}_${"a".repeat(64)}`;
const AGENT_TOKEN = `wts_${"4567cdef-".repeat(4)}_${"b".repeat(64)}`;
const installation: OperationCredential = { kind: "installation", token: INSTALLATION_TOKEN };
const agent: OperationCredential = { kind: "agent", token: AGENT_TOKEN };
const session: OperationCredential = { kind: "session" };
const open: OperationCredential = { kind: "open" };

// The contract's closed permission lists, in contract order (pinned here, not imported).
const PROJECT_PERMISSIONS = [
  "project:read", "project:manage", "logs:read", "storage:read", "storage:manage", "config:read", "config:write", "profiles:select",
  "claims:manage", "runtime:control", "runtime:administer", "tests:run", "tests:read", "knowledge:read", "knowledge:write", "knowledge:approve",
  "knowledge:export", "knowledge:import", "attachments:read", "attachments:write", "secrets:read", "secrets:write", "roles:manage", "worker:execute",
];
const INSTALLATION_PERMISSIONS = [
  "accounts:manage", "projects:create", "capacity:read", "capacity:write", "settings:write", "backups:manage", "workers:manage",
  "diagnostics:read", "vault:recover",
];

const json = (status: number, body: unknown, type = "application/json; charset=utf-8") =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": type } });
const refusal = (category: string, status: number, reason: string, retry = "none") =>
  json(status, { error: { category, status, reason, retry, effect: null } });

type Handler = (body: Record<string, unknown>, init: RequestInit, index: number) => Response | Promise<Response>;
let reusedAnswer = false;
/**
 * A fixed answer is handed over once, as it is, never a clone: a clone tees the body, and cancelling one tee
 * branch settles only once the other branch is cancelled too, so the client's awaited cancel would never
 * finish. A read that needs more than one answer gets a handler, which builds a fresh answer per request.
 */
function stub(handler: Handler | Response) {
  let index = 0;
  const fetch = vi.fn((_path: string, init: RequestInit) => {
    const call = index++;
    if (typeof handler === "function") return Promise.resolve(handler(JSON.parse(String(init.body)) as Record<string, unknown>, init, call));
    if (call === 0) return Promise.resolve(handler);
    // The client reports any fetch rejection as a transport failure, so the reuse is also failed after the test.
    reusedAnswer = true;
    return Promise.reject(new Error("A fixed answer was requested twice."));
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}
const sent = (fetch: ReturnType<typeof stub>, index = 0) => {
  const [path, init] = fetch.mock.calls[index]!;
  return { path, init, headers: new Headers(init.headers), body: JSON.parse(String(init.body)) as unknown };
};
afterEach(() => {
  vi.unstubAllGlobals();
  const reused = reusedAnswer;
  reusedAnswer = false;
  expect(reused, "a fixed answer was requested twice; stub a handler that builds a fresh answer").toBe(false);
});

/**
 * A response body that serves `text` in 64 KiB chunks only when a read asks for one (no read-ahead), and
 * reports its end only to a read past the last chunk. A client that stops reading early must cancel it, and
 * only that cancellation reaches the source. With `settleCancel: false` the source never settles it.
 */
function probedBody(text: string, { settleCancel = true } = {}) {
  const bytes = new TextEncoder().encode(text);
  const seen = { cancelled: 0, ended: false };
  let offset = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) { seen.ended = true; controller.close(); return; }
      controller.enqueue(bytes.slice(offset, offset + 64 * 1024));
      offset += 64 * 1024;
    },
    cancel() { seen.cancelled++; return settleCancel ? undefined : new Promise<void>(() => undefined); },
  }, { highWaterMark: 0 });
  return Object.assign(seen, { stream });
}

/** A response body that serves `text` whole and then breaks off instead of ending, as a torn connection does. */
function tornBody(text: string) {
  let served = false;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (served) { controller.error(new TypeError("terminated")); return; }
      served = true;
      controller.enqueue(new TextEncoder().encode(text));
    },
  }, { highWaterMark: 0 });
}

/**
 * A response body that serves each `[delay, text]` step once a read asks for it, `delay` ms of timer time
 * after the read, and then ends when `end` is set or otherwise never answers again. Its source never settles
 * a cancellation. A step due after the client cancelled is offered anyway and counted in `late`, since the
 * cancelled stream refuses it.
 */
function scheduledBody(steps: readonly (readonly [number, string])[], { end = false } = {}) {
  const seen = { cancelled: 0, late: 0, controller: null as ReadableStreamDefaultController<Uint8Array> | null };
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { seen.controller = controller; },
    pull(controller) {
      const step = steps[index++];
      if (!step) {
        if (end) { controller.close(); return; }
        return new Promise<void>(() => undefined);
      }
      return new Promise<void>(resolve => setTimeout(() => {
        try { controller.enqueue(new TextEncoder().encode(step[1])); } catch { seen.late++; }
        resolve();
      }, step[0]));
    },
    cancel() { seen.cancelled++; return new Promise<void>(() => undefined); },
  }, { highWaterMark: 0 });
  return Object.assign(seen, { stream });
}

/** Observes whether a read has settled without leaving its rejection unhandled. */
function settles(promise: Promise<unknown>) {
  const state = { settled: false };
  promise.then(() => { state.settled = true; }, () => { state.settled = true; });
  return state;
}

async function failure(promise: Promise<unknown>): Promise<OperationError> {
  try { await promise; } catch (error) {
    expect(error).toBeInstanceOf(OperationError);
    return error as OperationError;
  }
  throw new Error("Expected the read to fail.");
}
async function refused(promise: Promise<unknown>, status: number, reason: string) {
  const error = await failure(promise);
  expect({ status: error.status, reason: error.reason }).toEqual({ status, reason });
  return error;
}

// Fixtures -------------------------------------------------------------------

const fullDescription = (mode: string) => ({
  actor: { kind: "installation", accountId: null }, mode, listener: "api", fullAuthority: true,
  installationPermissions: [...INSTALLATION_PERMISSIONS],
  projects: [{ projectId: "alpha", permissions: [...PROJECT_PERMISSIONS] }, { projectId: "beta", permissions: [...PROJECT_PERMISSIONS] }],
  projectsTruncated: false, freshLogin: { state: "exempt", validUntil: null },
});
const humanDescription = () => ({
  actor: { kind: "human", accountId: "ada" }, mode: "better-auth", listener: "api", fullAuthority: false, installationPermissions: [],
  projects: [{ projectId: "alpha", permissions: ["project:read", "logs:read", "knowledge:read"] }],
  projectsTruncated: true, freshLogin: { state: "satisfied", validUntil: "2030-01-01T00:10:00.000Z" },
});
const agentDescription = () => ({
  actor: { kind: "agent", accountId: "bot" }, mode: "better-auth", listener: "api", fullAuthority: false, installationPermissions: [],
  projects: [{ projectId: "alpha", permissions: ["worker:execute"] }], projectsTruncated: false, freshLogin: { state: "unavailable", validUntil: null },
});

const summary = (registrationId: string, extra: Record<string, unknown> = {}) => ({
  registrationId, name: `${registrationId} app`, port: 3000, phase: "running", worktreePath: "/work/main", claim: "none", mappingVersion: 1, ...extra,
});
const item = (projectId: string, registrations: unknown[] = [], extra: Record<string, unknown> = {}) => ({
  projectId, name: `${projectId} project`, status: "active", registrations, registrationsTruncated: false, ...extra,
});
const placement = { selectedWorktreePath: "/work/main", startedAt: "2030-01-01T00:00:00.000Z", managedServer: true, failure: null, repositoryPath: "/work" };
const parentless = (registrationId: string, extra: Record<string, unknown> = {}) => ({
  projectId: null, name: `${registrationId} app`, status: null, registrations: [{ ...summary(registrationId), ...placement, ...extra }], registrationsTruncated: false,
});
const page = (items: unknown[], nextCursor: string | null = null) => json(200, { items, nextCursor });
const ids = (count: number, prefix: string) => Array.from({ length: count }, (_, index) => `${prefix}${String(index).padStart(4, "0")}`);

const detail = (registrationId: string, extra: Record<string, unknown> = {}) => ({
  ...summary(registrationId), ...placement,
  launch: { executable: "pnpm", args: ["dev"] }, ...extra,
});
const status = (extra: Record<string, unknown> = {}) => ({
  projectId: "alpha", name: "Alpha", status: "active", revision: 3, writable: true, compact: false,
  registrations: [detail("reg-a", { claim: "other", claimHolder: { kind: "agent", accountId: "bot" } }), detail("reg-b")],
  registrationsTruncated: false, ...extra,
});
const tree = (path: string, extra: Record<string, unknown> = {}) => ({
  path, branch: "main", head: "0123456789abcdef0123456789abcdef01234567", shortHead: "01234567", detached: false, locked: false, prunable: false, dirty: false, ...extra,
});
const worktrees = (registrations: unknown[], extra: Record<string, unknown> = {}) => ({ projectId: "alpha", registrations, registrationsTruncated: false, ...extra });
const discovered = (registrationId: string, trees: unknown[], extra: Record<string, unknown> = {}) => ({
  registrationId, discovery: "complete", worktrees: trees, worktreesTruncated: false, ...extra,
});

// Credentials ----------------------------------------------------------------

describe("project reads client: credentials", () => {
  it("a session sends the same-origin cookie and no credential header", async () => {
    const fetch = stub(json(200, humanDescription()));
    await describeSession(session);
    const { path, init, headers, body } = sent(fetch);
    expect(path).toBe("/api/operations/session.describe");
    expect(init).toMatchObject({ method: "POST", mode: "same-origin", credentials: "same-origin", cache: "no-store", redirect: "error" });
    // "no-referrer" may turn a same-origin POST's Origin into `null`, which the cookie boundary refuses.
    expect(init.referrerPolicy).toBe("strict-origin");
    expect(headers.get("authorization")).toBeNull();
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("idempotency-key")).toBeNull();
    expect(body).toEqual({});
  });

  it("bearer credentials send exactly their own bearer and never an ambient cookie", async () => {
    for (const [credential, token, description] of [[installation, INSTALLATION_TOKEN, fullDescription("token")], [agent, AGENT_TOKEN, agentDescription()]] as const) {
      const fetch = stub(json(200, description));
      await describeSession(credential);
      const { init, headers } = sent(fetch);
      expect(init.credentials).toBe("omit");
      expect(init.redirect).toBe("error");
      expect(init.referrerPolicy).toBe("strict-origin");
      expect(headers.get("authorization")).toBe(`Bearer ${token}`);
      expect([...headers.keys()].sort()).toEqual(["accept", "authorization", "content-type"]);
    }
  });

  it("open mode sends no credential and no cookie", async () => {
    const fetch = stub(json(200, fullDescription("open")));
    await describeSession(open);
    const { init, headers } = sent(fetch);
    expect(init.credentials).toBe("omit");
    expect(init.referrerPolicy).toBe("strict-origin");
    expect(headers.get("authorization")).toBeNull();
  });

  it("each call uses only its own credential: a session call after a bearer call carries no bearer", async () => {
    const fetch = stub((_body, init) => json(200, new Headers(init.headers).has("authorization") ? fullDescription("token") : humanDescription()));
    await describeSession(installation);
    await describeSession(session);
    expect(sent(fetch, 0).headers.get("authorization")).toBe(`Bearer ${INSTALLATION_TOKEN}`);
    expect(sent(fetch, 1).headers.get("authorization")).toBeNull();
    expect(sent(fetch, 1).init.credentials).toBe("same-origin");
  });

  it("never sends a bearer outside its kind's exact grammar, nor an unknown credential kind", async () => {
    const fetch = stub(json(200, fullDescription("token")));
    const bad: unknown[] = [
      { kind: "installation", token: AGENT_TOKEN }, { kind: "agent", token: INSTALLATION_TOKEN },
      { kind: "installation", token: "wsi_fixture" }, { kind: "installation", token: `${INSTALLATION_TOKEN}\n` },
      { kind: "installation", token: INSTALLATION_TOKEN.toUpperCase().replace("WSI_", "wsi_") },
      { kind: "installation", token: `${INSTALLATION_TOKEN.slice(0, -1)}\r` }, { kind: "agent", token: "" }, { kind: "agent" },
      { kind: "owner", token: INSTALLATION_TOKEN }, { kind: "knowledge" }, null, undefined, "session",
    ];
    for (const credential of bad) {
      const error = await refused(describeSession(credential as OperationCredential), 0, "invalid_credential");
      expect(error.message).not.toContain("wsi_");
      expect(error.message).not.toContain("wts_");
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("a refusal carries no body, token or cause", async () => {
    stub(json(401, { error: { category: "unauthenticated" }, echoed: INSTALLATION_TOKEN }));
    const error = await refused(describeSession(installation), 401, "malformed_error");
    expect(error.category).toBe("unauthenticated");
    expect(error.retry).toBe("reauthenticate");
    expect(error.cause).toBeUndefined();
    expect(JSON.stringify({ ...error, message: error.message })).not.toContain(INSTALLATION_TOKEN);
  });
});

// session.describe -----------------------------------------------------------

describe("project reads client: session.describe", () => {
  it("returns a field-copied description for every credential", async () => {
    for (const [credential, description] of [
      [installation, fullDescription("token")], [open, fullDescription("open")], [session, humanDescription()], [agent, agentDescription()],
    ] as const) {
      stub(json(200, description));
      const result = await describeSession(credential);
      expect(result).toEqual(description);
    }
  });

  it("accepts a stale human login and an admin human with every installation permission", async () => {
    stub(json(200, { ...humanDescription(), installationPermissions: [...INSTALLATION_PERMISSIONS], freshLogin: { state: "stale", validUntil: null } }));
    expect((await describeSession(session)).freshLogin).toEqual({ state: "stale", validUntil: null });
  });

  it("refuses an authority the credential cannot produce", async () => {
    const cases: [OperationCredential, unknown][] = [
      [installation, fullDescription("open")],
      [installation, fullDescription("better-auth")],
      [open, fullDescription("token")],
      [installation, { ...fullDescription("token"), listener: "mcp" }],
      [installation, { ...fullDescription("token"), listener: "unix", actor: { kind: "operator", accountId: null } }],
      [installation, { ...humanDescription(), mode: "token" }],
      [installation, { ...fullDescription("token"), actor: { kind: "installation", accountId: "ada" } }],
      [installation, { ...fullDescription("token"), fullAuthority: false }],
      [installation, { ...fullDescription("token"), installationPermissions: INSTALLATION_PERMISSIONS.slice(1) }],
      [installation, { ...fullDescription("token"), projects: [{ projectId: "alpha", permissions: ["project:read"] }] }],
      [installation, { ...fullDescription("token"), freshLogin: { state: "satisfied", validUntil: "2030-01-01T00:10:00.000Z" } }],
      [session, { ...humanDescription(), fullAuthority: true }],
      [session, fullDescription("better-auth")],
      [session, agentDescription()],
      [session, { ...humanDescription(), freshLogin: { state: "exempt", validUntil: null } }],
      [agent, humanDescription()],
      [agent, { ...agentDescription(), installationPermissions: ["accounts:manage"] }],
      [agent, { ...agentDescription(), freshLogin: { state: "stale", validUntil: null } }],
    ];
    for (const [credential, description] of cases) {
      stub(json(200, description));
      await refused(describeSession(credential), 0, "mismatched_response");
    }
  });

  it("refuses unknown fields, unordered or duplicate entries, and bounds", async () => {
    const human = humanDescription();
    const cases: unknown[] = [
      { ...human, extra: true },
      { ...human, actor: { ...human.actor, email: "ada@example.test" } },
      { ...human, projects: [{ projectId: "alpha", permissions: ["project:read"], roles: ["reader"] }] },
      { ...human, projects: [{ projectId: "beta", permissions: [] }, { projectId: "alpha", permissions: [] }] },
      { ...human, projects: [{ projectId: "alpha", permissions: [] }, { projectId: "alpha", permissions: [] }] },
      { ...human, projects: ids(501, "p").map(projectId => ({ projectId, permissions: [] })) },
      { ...human, projects: [{ projectId: "alpha", permissions: ["logs:read", "project:read"] }] },
      { ...human, projects: [{ projectId: "alpha", permissions: ["project:read", "project:read"] }] },
      { ...human, projects: [{ projectId: "alpha", permissions: ["project:*"] }] },
      { ...human, projects: [{ projectId: "-bad", permissions: [] }] },
      { ...human, installationPermissions: ["projects:create", "accounts:manage"] },
      { ...human, freshLogin: { state: "satisfied", validUntil: "2030-01-01T00:10:00Z" } },
      { ...human, freshLogin: { state: "satisfied", validUntil: null } },
      { ...human, freshLogin: { state: "stale", validUntil: "2030-01-01T00:10:00.000Z" } },
      { ...human, projectsTruncated: "no" },
      { ...human, actor: { kind: "human", accountId: null } },
      [human],
    ];
    for (const description of cases) {
      stub(json(200, description));
      const error = await failure(describeSession(session));
      expect(error.status).toBe(0);
      expect(["malformed_response", "mismatched_response"]).toContain(error.reason);
    }
  });

  it("lists exactly 500 described projects", async () => {
    stub(json(200, { ...humanDescription(), projects: ids(500, "p").map(projectId => ({ projectId, permissions: ["project:read"] })) }));
    expect((await describeSession(session)).projects).toHaveLength(500);
  });
});

// project.list ---------------------------------------------------------------

describe("project reads client: project.list", () => {
  it("follows every page with the cursor it was given", async () => {
    const fetch = stub((_body, _init, index) => {
      if (index === 0) return page(ids(100, "a").map(projectId => item(projectId, [summary(`${projectId}-r`)])), "cursor-1");
      return page([item("b0000"), parentless("loose")]);
    });
    const result = await listAllProjects(installation);
    expect(result).toHaveLength(102);
    expect(result.at(-1)).toEqual(parentless("loose"));
    expect(sent(fetch, 0).body).toEqual({ limit: 100 });
    expect(sent(fetch, 1).body).toEqual({ limit: 100, cursor: "cursor-1" });
    expect(sent(fetch, 1).path).toBe("/api/operations/project.list");
  });

  it("releases parentless registrations to full authority only", async () => {
    for (const credential of [installation, open]) {
      stub(page([item("alpha"), parentless("loose")]));
      expect(await listAllProjects(credential)).toHaveLength(2);
    }
    for (const credential of [session, agent]) {
      stub(page([item("alpha"), parentless("loose")]));
      await refused(listAllProjects(credential), 0, "mismatched_response");
    }
  });

  it("refuses malformed items and registrations", async () => {
    const cases: unknown[][] = [
      [{ ...parentless("loose"), status: "active" }],
      [{ ...parentless("loose"), registrations: [...parentless("loose").registrations, ...parentless("loose-2").registrations] }],
      [{ ...parentless("loose"), name: "another name" }],
      [{ ...parentless("loose"), registrationsTruncated: true }],
      [item("alpha", [], { status: null })],
      [item("alpha", [], { status: "deleted" })],
      [item("alpha", [], { owner: "ada" })],
      [item("alpha", [summary("reg-b"), summary("reg-a")])],
      [item("alpha", [summary("reg-a"), summary("reg-a")])],
      [item("alpha", [summary("reg-a")], { registrationsTruncated: true })],
      [item("alpha", ids(17, "r").map(id => summary(id)))],
      [item("alpha", [summary("reg-a", { phase: "paused" })])],
      [item("alpha", [summary("reg-a", { claim: "mine" })])],
      [item("alpha", [summary("reg-a", { port: 70_000 })])],
      [item("alpha", [summary("reg-a", { port: 3000.5 })])],
      [item("alpha", [summary("reg-a", { claimHolder: { kind: "agent", accountId: "bot" } })])],
      [item("alpha", [summary("reg-a", { launch: { executable: "pnpm", args: [] } })])],
      [item("alpha", [summary("reg-a")]), item("beta", [summary("reg-a")])],
      [item("beta"), item("alpha")],
      [item("alpha"), item("alpha")],
      [parentless("loose"), item("alpha")],
    ];
    for (const items of cases) {
      stub(page(items));
      const error = await failure(listAllProjects(installation));
      expect(error.status).toBe(0);
      expect(error.reason).toBe("malformed_response");
    }
  });

  it("accepts a full truncated registration list", async () => {
    stub(page([item("alpha", ids(16, "r").map(id => summary(id)), { registrationsTruncated: true })]));
    expect((await listAllProjects(session))[0]!.registrationsTruncated).toBe(true);
  });

  it("refuses repeated cursors, repeated or reordered items across pages, and a cursor after a short page", async () => {
    const full = (prefix: string) => ids(100, prefix).map(projectId => item(projectId));
    const scenarios: Handler[] = [
      (_body, _init, index) => page(full(`c${index}`), "same-cursor"),
      (_body, _init, index) => (index === 0 ? page(full("a"), "c1") : page(full("a"), "c2")),
      (_body, _init, index) => (index === 0 ? page(full("b"), "c1") : page([item("a0000")])),
      () => page([item("alpha")], "c1"),
      () => page([], "c1"),
      () => page([item("alpha")], ""),
      () => page([item("alpha")], "c".repeat(513)),
      () => json(200, { items: [], nextCursor: null, total: 0 }),
      () => page(Array.from({ length: 101 }, (_, index) => item(`p${String(index).padStart(4, "0")}`))),
    ];
    for (const handler of scenarios) {
      stub(handler);
      await refused(listAllProjects(installation), 0, "malformed_response");
    }
  });

  it("stops at the catalogue's project bound instead of paging forever", async () => {
    const fetch = stub((_body, _init, index) => page(ids(100, `p${String(index).padStart(3, "0")}-`).map(projectId => item(projectId)), `cursor-${index}`));
    await refused(listAllProjects(installation), 0, "too_many_projects");
    expect(fetch).toHaveBeenCalledTimes(11);
  });

  it("halves a page the transport refuses as too large, at the same cursor", async () => {
    const fetch = stub((body, _init, index) => {
      if (index === 0) return page(ids(100, "a").map(projectId => item(projectId)), "c1");
      if (body.limit === 100 || body.limit === 50) return refusal("payload_too_large", 413, "response_too_large");
      return page([item("b0000")]);
    });
    expect(await listAllProjects(installation)).toHaveLength(101);
    expect(fetch.mock.calls.map((_call, index) => sent(fetch, index).body)).toEqual([
      { limit: 100 }, { limit: 100, cursor: "c1" }, { limit: 50, cursor: "c1" }, { limit: 25, cursor: "c1" },
    ]);
  });

  it("gives up when even a single item is too large", async () => {
    const fetch = stub(() => refusal("payload_too_large", 413, "response_too_large"));
    await refused(listAllProjects(installation), 413, "response_too_large");
    expect(fetch.mock.calls.map((_call, index) => (sent(fetch, index).body as { limit: number }).limit)).toEqual([100, 50, 25, 12, 6, 3, 1]);
  });

  it("does not halve for any other refusal", async () => {
    const fetch = stub(refusal("payload_too_large", 413, "request_too_large"));
    await refused(listAllProjects(installation), 413, "request_too_large");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("stops paging when cancelled while a page is answered", async () => {
    const controller = new AbortController();
    const reason = new Error("left the page");
    const fetch = stub((_body, _init, index) => {
      if (index === 0) controller.abort(reason);
      return page(ids(100, "a").map(projectId => item(projectId)), `c${index}`);
    });
    await expect(listAllProjects(installation, controller.signal)).rejects.toBe(reason);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

// project.status -------------------------------------------------------------

describe("project reads client: project.status", () => {
  it("asks for the detailed status of the requested project", async () => {
    const fetch = stub(json(200, status()));
    expect(await projectStatus(installation, "alpha")).toEqual(status());
    expect(sent(fetch).path).toBe("/api/operations/project.status");
    expect(sent(fetch).body).toEqual({ projectId: "alpha", compact: false });
  });

  it("lets a reader receive the status without gated fields", async () => {
    const reader = status({ writable: false, registrations: [detail("reg-a", { claim: "other", launch: undefined, repositoryPath: undefined }), detail("reg-b", { launch: undefined, repositoryPath: undefined })] });
    stub(json(200, reader));
    const result = await projectStatus(session, "alpha");
    expect(result.registrations.map(registration => "launch" in registration || "claimHolder" in registration || "repositoryPath" in registration)).toEqual([false, false]);
    expect(result.writable).toBe(false);
  });

  it("refuses an answer about another project, a compact answer or a closed field full authority must receive", async () => {
    const cases: [OperationCredential, unknown][] = [
      [installation, status({ projectId: "beta" })],
      [session, status({ projectId: "beta" })],
      [installation, status({ compact: true })],
      [installation, status({ writable: false })],
      [installation, status({ registrations: [detail("reg-a", { launch: undefined })] })],
      [installation, status({ registrations: [detail("reg-a", { repositoryPath: undefined })] })],
      [open, status({ registrations: [detail("reg-a", { claim: "other" })] })],
    ];
    for (const [credential, body] of cases) {
      stub(json(200, body));
      await refused(projectStatus(credential, "alpha"), 0, "mismatched_response");
    }
  });

  it("refuses malformed details", async () => {
    const cases: unknown[] = [
      status({ registrations: [summary("reg-a")] }),
      status({ registrations: [detail("reg-a", { claimHolder: { kind: "agent", accountId: "bot" } })] }),
      status({ registrations: [detail("reg-a", { claim: "other", claimHolder: { kind: "agent", accountId: "bot", reason: "deploy" } })] }),
      status({ registrations: [detail("reg-a", { claim: "other", claimHolder: { kind: "robot", accountId: null } })] }),
      status({ registrations: [detail("reg-a", { launch: { executable: "pnpm", args: ["dev"], env: { SECRET: "x" } } })] }),
      status({ registrations: [detail("reg-a", { launch: { executable: "pnpm", args: [1] } })] }),
      status({ registrations: [detail("reg-a", { launch: null })] }),
      status({ registrations: [detail("reg-a", { startedAt: "yesterday" })] }),
      status({ registrations: [detail("reg-a", { phase: "failed" })] }),
      status({ registrations: [detail("reg-a", { failure: { code: "port_in_use" } })] }),
      status({ registrations: [detail("reg-a", { phase: "failed", failure: { code: "Address in use" } })] }),
      status({ registrations: [detail("reg-a", { phase: "failed", failure: { code: "unknown", message: "raw output" } })] }),
      status({ registrations: [detail("reg-b"), detail("reg-a")] }),
      status({ registrations: [detail("reg-a")], registrationsTruncated: true }),
      status({ revision: 0 }),
      status({ revision: "3" }),
      status({ logs: [] }),
      status({ status: "deleted" }),
      { ...status(), registrations: undefined },
    ];
    for (const body of cases) {
      stub(json(200, body));
      await refused(projectStatus(installation, "alpha"), 0, "malformed_response");
    }
  });

  it("releases why a registration failed, with its output only when the controller released it", async () => {
    for (const failure of [{ code: "missing_dependency" }, { code: "unknown", details: "exit 1" }]) {
      stub(json(200, status({ registrations: [detail("reg-a", { phase: "failed", failure })] })));
      expect((await projectStatus(installation, "alpha")).registrations[0]).toMatchObject({ phase: "failed", failure });
      stub(page([parentless("loose", { phase: "failed", failure })]));
      expect((await listAllProjects(installation))[0]!.registrations[0]).toMatchObject({ failure, repositoryPath: "/work" });
    }
  });

  it("refuses an input project ID outside the contract grammar without a request", async () => {
    const fetch = stub(json(200, status()));
    for (const projectId of ["", " alpha", "alpha/../beta", "-alpha", "a".repeat(161)]) {
      await refused(projectStatus(installation, projectId), 0, "invalid_project_id");
      await refused(projectWorktrees(installation, projectId), 0, "invalid_project_id");
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("passes on a released refusal of a hidden project", async () => {
    stub(refusal("not_found", 404, "resource_not_found"));
    const error = await refused(projectStatus(session, "alpha"), 404, "resource_not_found");
    expect(error.category).toBe("not_found");
  });
});

// project.worktrees ----------------------------------------------------------

describe("project reads client: project.worktrees", () => {
  it("returns the discovered trees of the requested project", async () => {
    const body = worktrees([
      discovered("reg-a", [tree("/work/a"), tree("/work/b", { branch: null, detached: true })]),
      discovered("reg-b", [tree("/work/c", { dirty: null })], { discovery: "partial", worktreesTruncated: true }),
      discovered("reg-c", [], { discovery: "unavailable" }),
    ]);
    const fetch = stub(json(200, body));
    expect(await projectWorktrees(agent, "alpha")).toEqual(body);
    expect(sent(fetch).path).toBe("/api/operations/project.worktrees");
    expect(sent(fetch).body).toEqual({ projectId: "alpha" });
  });

  it("refuses an answer about another project", async () => {
    stub(json(200, worktrees([], { projectId: "beta" })));
    await refused(projectWorktrees(installation, "alpha"), 0, "mismatched_response");
  });

  it("refuses malformed discoveries and the call's worktree bound", async () => {
    const forty = (prefix: string) => Array.from({ length: 40 }, (_, index) => tree(`/work/${prefix}${index}`));
    const cases: unknown[] = [
      worktrees([discovered("reg-a", [tree("/work/a")], { discovery: "unavailable" })]),
      worktrees([discovered("reg-a", [], { discovery: "unavailable", worktreesTruncated: true })]),
      worktrees([discovered("reg-a", [tree("/work/a", { dirty: null })])]),
      worktrees([discovered("reg-a", [tree("/work/a"), tree("/work/a")])]),
      worktrees([discovered("reg-a", [tree("/work/a", { shortHead: "fedcba98" })])]),
      worktrees([discovered("reg-a", [tree("")])]),
      worktrees([discovered("reg-a", [tree("/work/a", { statusError: "permission denied" })])]),
      worktrees([discovered("reg-a", [tree("/work/a")], { discovery: "failed" })]),
      worktrees([discovered("reg-a", forty("a")), discovered("reg-b", forty("b"))]),
      worktrees([discovered("reg-b", []), discovered("reg-a", [])]),
      worktrees([discovered("reg-a", [])], { registrationsTruncated: true }),
      worktrees([], { errors: [] }),
    ];
    for (const body of cases) {
      stub(json(200, body));
      await refused(projectWorktrees(installation, "alpha"), 0, "malformed_response");
    }
  });

  it("accepts exactly the call's 64 worktrees", async () => {
    const trees = Array.from({ length: 64 }, (_, index) => tree(`/work/${index}`));
    stub(json(200, worktrees([discovered("reg-a", trees.slice(0, 32)), discovered("reg-b", trees.slice(32), { worktreesTruncated: true })])));
    const result = await projectWorktrees(installation, "alpha");
    expect(result.registrations.flatMap(registration => registration.worktrees)).toHaveLength(64);
  });
});

describe("project reads client: one registration's worktrees", () => {
  const insights = { lastCommitAt: "2030-01-01T00:00:00+02:00", merged: false, mergedInto: "main", isDefaultBranch: false, lastLaunchedAt: null };
  const unknown = { lastCommitAt: null, merged: null, mergedInto: null, isDefaultBranch: null, lastLaunchedAt: null };

  it("asks for insights and continues after a tree, for a parentless registration too", async () => {
    const entry = discovered("reg-a", [tree("/work/z", { insights }), tree("/work/a", { insights: unknown })], { worktreesTruncated: true });
    const fetch = stub(() => json(200, worktrees([entry], { projectId: null })));
    expect(await registrationWorktrees(installation, "reg-a")).toEqual(entry);
    await registrationWorktrees(installation, "reg-a", { after: "/work/a" });
    expect([sent(fetch).body, sent(fetch, 1).body]).toEqual([
      { registrationId: "reg-a", insights: true }, { registrationId: "reg-a", insights: true, afterWorktreePath: "/work/a" },
    ]);
  });

  it("refuses missing or malformed insights, and insights nobody asked for", async () => {
    for (const extra of [{}, { insights: null }, { insights: { ...insights, merged: "no" } }, { insights: { ...insights, statusError: "x" } }]) {
      stub(json(200, worktrees([discovered("reg-a", [tree("/work/a", extra)])])));
      await refused(registrationWorktrees(installation, "reg-a"), 0, "malformed_response");
    }
    stub(json(200, worktrees([discovered("reg-a", [tree("/work/a", { insights })])])));
    await refused(projectWorktrees(installation, "alpha"), 0, "malformed_response");
  });

  it("refuses an answer about another registration and keeps the refusal of a vanished tree", async () => {
    for (const body of [worktrees([discovered("reg-b", [])]), worktrees([])]) {
      stub(json(200, body));
      await refused(registrationWorktrees(installation, "reg-a"), 0, "mismatched_response");
    }
    stub(refusal("conflict", 409, "resource_changed"));
    await refused(registrationWorktrees(installation, "reg-a", { after: "/work/gone" }), 409, "resource_changed");
  });
});

// Transport ------------------------------------------------------------------

describe("project reads client: transport and failures", () => {
  it("keeps a released error and its retry disposition", async () => {
    stub(refusal("busy", 503, "discovery_capacity", "retry"));
    const error = await refused(projectWorktrees(installation, "alpha"), 503, "discovery_capacity");
    expect({ category: error.category, retry: error.retry }).toEqual({ category: "busy", retry: "retry" });
  });

  it("does not believe an error the controller cannot release for a read", async () => {
    const cases: [Response, number, string | null][] = [
      [json(403, { error: { category: "forbidden", status: 404, reason: "missing", retry: "none", effect: null } }), 403, "forbidden"],
      [json(403, { error: { category: "forbidden", status: 403, reason: "Missing", retry: "none", effect: null } }), 403, "forbidden"],
      [json(409, { error: { category: "conflict", status: 409, reason: "resource_changed", retry: "none", effect: "committed" } }), 409, null],
      [json(503, { error: { category: "busy", status: 503, reason: "busy", retry: "none", effect: null, detail: "x" } }), 503, "unavailable"],
      [json(403, { error: { category: "forbidden", status: 403, reason: "denied", retry: "none", effect: null } }, "text/html"), 403, "forbidden"],
      [new Response("<html>Bad gateway</html>", { status: 502, headers: { "Content-Type": "text/html" } }), 502, "unavailable"],
      [new Response(null, { status: 401 }), 401, "unauthenticated"],
    ];
    for (const [response, httpStatus, category] of cases) {
      stub(response);
      const error = await refused(describeSession(session), httpStatus, "malformed_error");
      expect(error.category).toBe(category);
      expect(error.message).not.toMatch(/html|missing|denied/i);
    }
  });

  it("refuses malformed successful answers with status 0", async () => {
    // A success other than 200 is refused unread, and its body is cancelled rather than left open.
    const created = probedBody(JSON.stringify(humanDescription()));
    const cases: Response[] = [
      new Response("not json", { status: 200, headers: { "Content-Type": "application/json" } }),
      new Response(JSON.stringify(humanDescription()), { status: 200, headers: { "Content-Type": "text/html" } }),
      new Response(JSON.stringify(humanDescription()), { status: 200 }),
      new Response(`\ufeff${JSON.stringify(humanDescription())}`, { status: 200, headers: { "Content-Type": "application/json" } }),
      new Response(new Uint8Array([0x7b, 0xff, 0x7d]), { status: 200, headers: { "Content-Type": "application/json" } }),
      new Response(null, { status: 204 }),
      new Response(created.stream, { status: 201, headers: { "Content-Type": "application/json; charset=utf-8" } }),
      json(200, null),
    ];
    for (const response of cases) {
      stub(response);
      await refused(describeSession(session), 0, "malformed_response");
    }
    expect({ cancelled: created.cancelled, ended: created.ended }).toEqual({ cancelled: 1, ended: false });
  });

  it("refuses an answer above the transport's response ceiling", async () => {
    // Valid JSON of about 270 KB: only its size is wrong. The client stops at the ceiling and cancels the rest.
    const oversized = probedBody(JSON.stringify({ items: [item("alpha", [], { name: "x".repeat(270_000) })], nextCursor: null }));
    stub(new Response(oversized.stream, { status: 200, headers: { "Content-Type": "application/json; charset=utf-8" } }));
    await refused(listAllProjects(session), 0, "malformed_response");
    expect({ cancelled: oversized.cancelled, ended: oversized.ended }).toEqual({ cancelled: 1, ended: false });
    stub(page([item("alpha", [], { name: "x".repeat(200_000) })]));
    expect(await listAllProjects(session)).toHaveLength(1);
  });

  it("never follows a redirect", async () => {
    const redirected = json(200, humanDescription());
    Object.defineProperty(redirected, "redirected", { value: true });
    for (const response of [redirected, new Response(null, { status: 302, headers: { Location: "https://elsewhere.test/" } })]) {
      vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(response)));
      await refused(describeSession(session), 0, "redirected");
    }
  });

  it("reports a transport failure as status 0", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new TypeError(`fetch failed for ${INSTALLATION_TOKEN}`))));
    const error = await refused(listAllProjects(installation), 0, "transport_failed");
    expect(error.cause).toBeUndefined();
    expect(error.message).not.toContain(INSTALLATION_TOKEN);
  });

  it("keeps a 401 whose body breaks off as the controller's refusal, never trusting what arrived of it", async () => {
    // A whole released refusal, then a prefix of one: neither is read, since the body never ended.
    const whole = JSON.stringify({ error: { category: "unauthenticated", status: 401, reason: "credential_in_open_mode", retry: "reauthenticate", effect: null } });
    const calls: [OperationCredential, (credential: OperationCredential) => Promise<unknown>][] = [
      [installation, credential => listAllProjects(credential)],
      [session, credential => describeSession(credential)],
      [session, credential => listAllProjects(credential)],
      [agent, credential => projectStatus(credential, "alpha")],
      [installation, credential => projectWorktrees(credential, "alpha")],
    ];
    for (const [credential, call] of calls) {
      for (const sentText of [whole, whole.slice(0, 40)]) {
        const fetch = stub(new Response(tornBody(sentText), { status: 401, headers: { "Content-Type": "application/json; charset=utf-8" } }));
        const error = await refused(call(credential), 401, "malformed_error");
        expect({ category: error.category, retry: error.retry }).toEqual({ category: "unauthenticated", retry: "reauthenticate" });
        expect(fetch).toHaveBeenCalledTimes(1);
      }
    }
  });

  it("still reports any other answer whose body breaks off as a transport failure", async () => {
    for (const [httpStatus, sentText] of [[200, JSON.stringify(humanDescription())], [403, JSON.stringify({ error: {} })]] as const) {
      stub(new Response(tornBody(sentText), { status: httpStatus, headers: { "Content-Type": "application/json; charset=utf-8" } }));
      await refused(describeSession(session), 0, "transport_failed");
    }
  });

  it("rejects with the signal's reason when cancelled while a 401's body is read", async () => {
    for (const reason of [new Error("left the page"), { left: true }]) {
      const controller = new AbortController();
      let served = false;
      const body = new ReadableStream<Uint8Array>({
        pull(stream) {
          if (!served) { served = true; stream.enqueue(new TextEncoder().encode('{"error":')); return; }
          controller.abort(reason);
          stream.error(new TypeError("terminated"));
        },
      }, { highWaterMark: 0 });
      stub(new Response(body, { status: 401, headers: { "Content-Type": "application/json" } }));
      await expect(describeSession(session, controller.signal)).rejects.toBe(reason);
    }
  });

  it("answers an oversized 401 without waiting for its source to settle the cancellation", async () => {
    const oversized = probedBody(JSON.stringify({ error: { category: "unauthenticated", padding: "x".repeat(270_000) } }), { settleCancel: false });
    stub(new Response(oversized.stream, { status: 401, headers: { "Content-Type": "application/json; charset=utf-8" } }));
    const error = await refused(listAllProjects(installation), 401, "malformed_error");
    expect(error.category).toBe("unauthenticated");
    expect({ cancelled: oversized.cancelled, ended: oversized.ended }).toEqual({ cancelled: 1, ended: false });
  });

  it("does not start a request on an aborted signal", async () => {
    const fetch = stub(json(200, humanDescription()));
    const controller = new AbortController();
    const reason = new Error("gone");
    controller.abort(reason);
    await expect(describeSession(session, controller.signal)).rejects.toBe(reason);
    await expect(projectStatus(session, "alpha", controller.signal)).rejects.toBe(reason);
    await expect(projectWorktrees(session, "alpha", controller.signal)).rejects.toBe(reason);
    await expect(listAllProjects(session, controller.signal)).rejects.toBe(reason);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("passes the signal to the request and rejects with its reason when cancelled in flight", async () => {
    const controller = new AbortController();
    const reason = new Error("navigated away");
    const fetch = vi.fn((_path: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    }));
    vi.stubGlobal("fetch", fetch);
    const pending = projectWorktrees(installation, "alpha", controller.signal);
    expect(fetch.mock.calls[0]?.[1].signal).toBe(controller.signal);
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
  });

  it("rejects with the signal's reason when cancelled after the answer arrived", async () => {
    const controller = new AbortController();
    const reason = new Error("late");
    vi.stubGlobal("fetch", vi.fn(() => { controller.abort(reason); return Promise.resolve(json(200, status())); }));
    await expect(projectStatus(installation, "alpha", controller.signal)).rejects.toBe(reason);
  });
});

// The 401 body budget ----------------------------------------------------------

describe("project reads client: a 401 body is awaited for one second at most", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
  afterEach(() => { vi.useRealTimers(); });

  const openModeRefusal = JSON.stringify({ error: { category: "unauthenticated", status: 401, reason: "credential_in_open_mode", retry: "reauthenticate", effect: null } });
  // The installation dashboard's bearer and the account dashboard's cookie both meet a 401 this way.
  const calls: [string, OperationCredential, (credential: OperationCredential, signal?: AbortSignal) => Promise<unknown>][] = [
    ["installation", installation, (credential, signal) => listAllProjects(credential, signal)],
    ["cookie", session, (credential, signal) => describeSession(credential, signal)],
  ];
  const unauthorized = (stream: ReadableStream<Uint8Array>) =>
    new Response(stream, { status: 401, headers: { "Content-Type": "application/json; charset=utf-8" } });

  it.each(calls)("refuses a %s session whose 401 body never settles, one second after the headers", async (_name, credential, call) => {
    const body = scheduledBody([]);
    const fetch = stub(unauthorized(body.stream));
    const pending = call(credential);
    const state = settles(pending);
    await vi.advanceTimersByTimeAsync(999);
    expect(state.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const error = await refused(pending, 401, "malformed_error");
    expect({ category: error.category, retry: error.retry }).toEqual({ category: "unauthenticated", retry: "reauthenticate" });
    // The source never settles the cancellation, and nothing waits for it, retries or reads on.
    expect(body.cancelled).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each(calls)("counts one budget across a %s 401 body's chunks and ignores what arrives after it", async (_name, credential, call) => {
    // Chunks at 400 ms and 800 ms would keep a per-chunk timer alive forever; the third is due after the budget.
    const body = scheduledBody([[400, '{"error":'], [400, " "], [400, openModeRefusal.slice(9)]], { end: true });
    stub(unauthorized(body.stream));
    const pending = call(credential);
    const state = settles(pending);
    await vi.advanceTimersByTimeAsync(999);
    expect(state.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.settled).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    // The rest of a valid open-mode refusal came too late: it is never read, so it cannot discard the credential.
    expect(body.late).toBe(1);
    await refused(pending, 401, "malformed_error");
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(calls)("ignores a whole open-mode refusal that completes just after the %s budget", async (_name, credential, call) => {
    const body = scheduledBody([[1001, openModeRefusal]], { end: true });
    stub(unauthorized(body.stream));
    const pending = call(credential);
    settles(pending);
    await vi.advanceTimersByTimeAsync(1001);
    expect(body.late).toBe(1);
    await refused(pending, 401, "malformed_error");
    expect(body.cancelled).toBe(1);
  });

  it.each(calls)("reads a timely, validated open-mode refusal to a %s session", async (_name, credential, call) => {
    const body = scheduledBody([[900, openModeRefusal]], { end: true });
    const fetch = stub(unauthorized(body.stream));
    const pending = call(credential);
    settles(pending);
    await vi.advanceTimersByTimeAsync(900);
    const error = await refused(pending, 401, "credential_in_open_mode");
    expect({ category: error.category, retry: error.retry }).toEqual({ category: "unauthenticated", retry: "reauthenticate" });
    // The budget's timer is released once the body has ended.
    expect({ cancelled: body.cancelled, late: body.late, timers: vi.getTimerCount() }).toEqual({ cancelled: 0, late: 0, timers: 0 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each(calls)("rejects with the signal's reason when cancelled while a %s 401 body is awaited", async (_name, credential, call) => {
    const controller = new AbortController();
    const reason = new Error("left the page");
    const body = scheduledBody([]);
    stub(unauthorized(body.stream));
    const pending = call(credential, controller.signal);
    const state = settles(pending);
    await vi.advanceTimersByTimeAsync(500);
    expect(state.settled).toBe(false);
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(body.cancelled).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("puts no time limit on any other answer's body", async () => {
    for (const httpStatus of [200, 403]) {
      const body = scheduledBody([]);
      stub(new Response(body.stream, { status: httpStatus, headers: { "Content-Type": "application/json; charset=utf-8" } }));
      const pending = describeSession(session);
      const state = settles(pending);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(state.settled).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
      body.controller!.error(new TypeError("terminated"));
      await refused(pending, 0, "transport_failed");
    }
  });
});

describe("project reads client: Knowledge attachment operations (D3-2c)", () => {
  const HELLO = "aGVsbG8=";
  const HELLO_SHA = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
  const KEY = "upload-1";
  const row = (extra: Record<string, unknown> = {}) => ({
    id: "a1", projectId: "alpha", recordKind: "task", recordId: "t1", filename: "hello.txt", mediaType: "text/plain",
    size: 5, sha256: HELLO_SHA, createdBy: "installation", createdAt: "2030-01-01T00:00:00.000Z", ...extra,
  });
  const upload = { projectId: "alpha", recordKind: "task", recordId: "t1", filename: "hello.txt", mediaType: "text/plain", dataBase64: HELLO };
  /** Valid JSON padded with whitespace to `bytes`: only a size bound can refuse it. */
  const padded = (body: unknown, bytes: number) => {
    const text = JSON.stringify(body);
    return new Response(text + " ".repeat(Math.max(0, bytes - text.length)), { status: 200, headers: { "Content-Type": "application/json" } });
  };

  it("names the five operations, of which only the upload is a write", () => {
    const names = ["attachments", "attachment_policy", "check_attachment_batch", "attachment", "create_attachment"] as const;
    expect(names.every(name => isKnowledgeOperationName(name))).toBe(true);
    expect(names.filter(name => isKnowledgeWrite(name))).toEqual(["create_attachment"]);
    for (const name of ["archive_project", "restore_project", "link_runtime", "attachment_download"]) expect(isKnowledgeOperationName(name)).toBe(false);
  });

  it("sends an unbound upload once, with its key in the header alone, and returns the confirmed copy", async () => {
    const fetch = stub(() => json(200, { value: row() }));
    await expect(knowledgeOperation(installation, "create_attachment", upload, { idempotencyKey: KEY })).resolves.toEqual({ value: row() });
    const call = sent(fetch);
    expect(call.path).toBe("/api/operations/knowledge.create_attachment");
    expect(call.body).toEqual(upload);
    expect(call.headers.get("idempotency-key")).toBe(KEY);
    expect(call.headers.get("coordination-session")).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("gives an upload whose answer does not confirm it the effect unknown", async () => {
    stub(() => json(200, { value: row({ size: 6 }) }));
    const error = await refused(knowledgeOperation(installation, "create_attachment", upload, { idempotencyKey: KEY }), 0, "mismatched_response");
    expect(error.effect).toBe("unknown");
  });

  it("refuses an input outside the shared contract or above the operation's own request bound before sending", async () => {
    const fetch = stub(() => json(200, {}));
    await refused(knowledgeOperation(installation, "create_attachment", { ...upload, dataBase64: "YR==" }, { idempotencyKey: KEY }), 0, "invalid_input");
    await refused(knowledgeOperation(installation, "create_attachment", upload), 0, "invalid_idempotency_key");
    await refused(knowledgeOperation(installation, "attachment", { projectId: "alpha", attachmentId: "a1" }, { idempotencyKey: KEY }), 0, "invalid_idempotency_key");
    await refused(knowledgeOperation(installation, "attachment_policy", { projectId: "alpha", pad: "x".repeat(65_536) }), 0, "request_too_large");
    await refused(knowledgeOperation(installation, "check_attachment_batch", {
      projectId: "alpha", recordKind: "task", recordId: "t1", files: [{ filename: "a.txt", size: 1, sha256: HELLO_SHA }], pad: "x".repeat(4 * 1024 * 1024),
    }), 0, "request_too_large");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reads a listing up to 2 MiB and a policy up to 256 KiB", async () => {
    const listing = { projectId: "alpha", recordKind: "task", recordId: "t1" };
    stub(() => padded({ items: [], nextOffset: null }, 1024 * 1024));
    await expect(knowledgeOperation(installation, "attachments", listing)).resolves.toEqual({ items: [], nextOffset: null });
    stub(() => padded({ items: [], nextOffset: null }, 2 * 1024 * 1024 + 1));
    await refused(knowledgeOperation(installation, "attachments", listing), 0, "malformed_response");
    const policy = {
      projectId: "alpha", limits: { fileBytes: 10, projectBytes: 100, projectFiles: 5 }, used: { bytes: 0, files: 0 }, largestFileBytes: 0,
      remaining: { bytes: 100, files: 5 }, exceeded: [], accounting: "logical_attachment_records", physicalDiskUsage: null,
    };
    stub(() => padded(policy, 200 * 1024));
    await expect(knowledgeOperation(installation, "attachment_policy", { projectId: "alpha" })).resolves.toEqual(policy);
    stub(() => padded(policy, 256 * 1024 + 1));
    await refused(knowledgeOperation(installation, "attachment_policy", { projectId: "alpha" }), 0, "malformed_response");
  });
});

// Registration summaries -------------------------------------------------------

describe("project reads client: observed mapping versions", () => {
  it("accepts a positive mapping version or null for an unstamped row", async () => {
    stub(page([item("alpha", [summary("reg-a", { mappingVersion: 7 }), summary("reg-b", { mappingVersion: null })])]));
    const [alpha] = await listAllProjects(installation);
    expect(alpha!.registrations.map(registration => registration.mappingVersion)).toEqual([7, null]);
  });

  it("refuses a missing or invalid mapping version in a list, a detail and a compact entry", async () => {
    const missing = (registrationId: string) => { const value: Record<string, unknown> = summary(registrationId); delete value.mappingVersion; return value; };
    for (const bad of [0, -1, 1.5, "1", Number.MAX_SAFE_INTEGER + 1, undefined]) {
      const entry = bad === undefined ? missing("reg-a") : summary("reg-a", { mappingVersion: bad });
      stub(page([item("alpha", [entry])]));
      await refused(listAllProjects(installation), 0, "malformed_response");
      // An undefined field is left out of the JSON body.
      stub(json(200, status({ registrations: [{ ...detail("reg-a"), mappingVersion: entry.mappingVersion }] })));
      await refused(projectStatus(installation, "alpha"), 0, "malformed_response");
      stub(json(200, status({ compact: true, registrations: [entry] })));
      await refused(projectRegistrations(installation, "alpha", { compact: true }), 0, "malformed_response");
    }
  });
});

// project.status pages ---------------------------------------------------------

describe("project reads client: every registration through project.status pages", () => {
  const pageOf = (registrations: unknown[], truncated: boolean, extra: Record<string, unknown> = {}) =>
    json(200, status({ registrations, registrationsTruncated: truncated, ...extra }));
  const detailPage = (prefix: string, count: number, truncated: boolean, extra: Record<string, unknown> = {}) =>
    pageOf(ids(count, prefix).map(id => detail(id)), truncated, extra);

  it("follows each truncated page strictly after its last registration", async () => {
    const fetch = stub((_body, _init, index) => (index === 0 ? detailPage("a", 16, true) : detailPage("b", 3, false)));
    const result = await projectStatus(installation, "alpha");
    expect(result.registrations).toHaveLength(19);
    expect(result.registrationsTruncated).toBe(false);
    expect(result.compact).toBe(false);
    expect(fetch.mock.calls.map((_call, index) => sent(fetch, index).body)).toEqual([
      { projectId: "alpha", compact: false }, { projectId: "alpha", compact: false, afterRegistrationId: "a0015" },
    ]);
  });

  it("accepts an empty last page", async () => {
    stub((_body, _init, index) => (index === 0 ? detailPage("a", 16, true) : pageOf([], false)));
    expect((await projectRegistrations(installation, "alpha")).registrations).toHaveLength(16);
  });

  it("reads compact summaries when asked", async () => {
    const fetch = stub((_body, _init, index) => index === 0
      ? pageOf(ids(16, "a").map(id => summary(id)), true, { compact: true })
      : pageOf([summary("b0000")], false, { compact: true }));
    const result = await projectRegistrations(session, "alpha", { compact: true });
    expect(result.compact).toBe(true);
    expect(result.registrations.at(-1)).toEqual(summary("b0000"));
    expect(sent(fetch, 1).body).toEqual({ projectId: "alpha", compact: true, afterRegistrationId: "a0015" });
  });

  it("keeps the workers of a detailed answer, and takes them in no other form", async () => {
    const worker = { workerId: "office", name: "Office", presetIds: ["node:test"], lastContactAt: null, connected: false, ready: false, accountId: null };
    for (const workers of [[], [worker]]) {
      stub(() => detailPage("a", 1, false, { workers }));
      expect((await projectStatus(installation, "alpha")).workers).toEqual(workers);
    }
    stub(() => detailPage("a", 1, false));
    expect(await projectStatus(installation, "alpha")).not.toHaveProperty("workers");
    stub(() => detailPage("a", 1, false, { workers: [{ ...worker, path: "/srv/hidden" }] }));
    await expect(projectStatus(installation, "alpha")).rejects.toMatchObject({ reason: "malformed_response" });
    stub(() => pageOf([summary("a")], false, { compact: true, workers: [] }));
    await expect(projectRegistrations(session, "alpha", { compact: true })).rejects.toMatchObject({ reason: "mismatched_response" });
  });

  it("refuses a page of the other form, about another project or with a detail among summaries", async () => {
    const cases: [boolean, Handler, string][] = [
      [true, () => pageOf([summary("a")], false), "mismatched_response"],
      [false, () => pageOf([detail("a")], false, { compact: true }), "mismatched_response"],
      [true, () => pageOf([detail("a")], false, { compact: true }), "malformed_response"],
      [false, (_body, _init, index) => (index === 0 ? detailPage("a", 16, true) : detailPage("b", 1, false, { projectId: "beta" })), "mismatched_response"],
      [false, (_body, _init, index) => (index === 0 ? detailPage("a", 16, true) : detailPage("b", 1, false, { compact: true })), "mismatched_response"],
    ];
    for (const [compact, handler, reason] of cases) {
      stub(handler);
      await refused(projectRegistrations(installation, "alpha", { compact }), 0, reason);
    }
  });

  it("refuses pages that repeat, reorder or go back, and a short truncated page", async () => {
    const scenarios: Handler[] = [
      (_body, _init, index) => (index === 0 ? detailPage("a", 16, true) : detailPage("a", 1, false)),
      (_body, _init, index) => (index === 0 ? detailPage("b", 16, true) : detailPage("a", 1, false)),
      (_body, _init, index) => (index === 0 ? detailPage("a", 16, true) : pageOf([detail("a0015")], false)),
      (_body, _init, index) => (index === 0 ? detailPage("a", 16, true) : pageOf([detail("b2"), detail("b1")], false)),
      () => detailPage("a", 15, true),
      () => pageOf([], true),
      () => detailPage("a", 17, false),
    ];
    for (const handler of scenarios) {
      stub(handler);
      await refused(projectRegistrations(installation, "alpha"), 0, "malformed_response");
    }
  });

  it("refuses a project whose name, status, revision or authority changed between pages", async () => {
    for (const change of [{ name: "Renamed" }, { status: "archived" }, { revision: 4 }, { writable: false }]) {
      const fetch = stub((_body, _init, index) => (index === 0 ? detailPage("a", 16, true) : detailPage("b", 1, false, change)));
      await refused(projectRegistrations(session, "alpha"), 0, "project_changed");
      expect(fetch).toHaveBeenCalledTimes(2);
    }
  });

  it("stops at the catalogue's registration bound instead of paging forever", async () => {
    const fetch = stub((_body, _init, index) => detailPage(`p${String(index).padStart(3, "0")}-`, 16, true));
    await refused(projectRegistrations(installation, "alpha"), 0, "too_many_registrations");
    // 312 full pages hold 4992 registrations; the 313th passes the 5000 bound.
    expect(fetch).toHaveBeenCalledTimes(313);
  });

  it("stops paging when cancelled while a page is answered", async () => {
    const controller = new AbortController();
    const reason = new Error("left the page");
    const fetch = stub((_body, _init, index) => {
      if (index === 0) controller.abort(reason);
      return detailPage(`a${index}`, 16, true);
    });
    await expect(projectRegistrations(installation, "alpha", { signal: controller.signal })).rejects.toBe(reason);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("reads a header from the first detail page alone, with the header fields only", async () => {
    const fetch = stub((_body, _init, index) => (index === 0 ? detailPage("a", 16, true) : detailPage("b", 1, false)));
    expect(await projectHeader(installation, "alpha")).toEqual({ projectId: "alpha", name: "Alpha", status: "active", revision: 3, writable: true });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sent(fetch).path).toBe("/api/operations/project.status");
    expect(sent(fetch).body).toEqual({ projectId: "alpha", compact: false });
  });

  it("checks a header's one page as the first page of the paged read", async () => {
    const cases: [OperationCredential, unknown, string][] = [
      [installation, status({ projectId: "beta" }), "mismatched_response"],
      [installation, status({ compact: true }), "mismatched_response"],
      [installation, status({ writable: false }), "mismatched_response"],
      [installation, status({ registrations: [detail("reg-a")], registrationsTruncated: true }), "malformed_response"],
      [installation, status({ registrations: [detail("reg-b"), detail("reg-a")] }), "malformed_response"],
      [session, status({ revision: 0 }), "malformed_response"],
    ];
    for (const [credential, body, reason] of cases) {
      const fetch = stub(json(200, body));
      await refused(projectHeader(credential, "alpha"), 0, reason);
      expect(fetch).toHaveBeenCalledTimes(1);
    }
    stub(refusal("not_found", 404, "resource_not_found"));
    await refused(projectHeader(session, "alpha"), 404, "resource_not_found");
  });

  it("refuses an invalid form or project ID without a request", async () => {
    const fetch = stub(json(200, status()));
    await refused(projectHeader(installation, "-alpha"), 0, "invalid_project_id");
    await refused(projectRegistrations(installation, "alpha", { compact: "yes" as unknown as boolean }), 0, "invalid_input");
    await refused(projectRegistrations(installation, "-alpha"), 0, "invalid_project_id");
    expect(fetch).not.toHaveBeenCalled();
  });
});

// Project mutations ------------------------------------------------------------

describe("project reads client: project mutations", () => {
  const KEY = "create-1";
  const createInput = () => ({ name: "Project", registration: { repositoryPath: "/work/repo", port: 3000 } });
  const created = (extra: Record<string, unknown> = {}) => ({
    project: { projectId: "p-new", name: "Project", status: "active", revision: 1 },
    registration: { registrationId: "r-new", projectId: "p-new", name: "Project", port: 3000, mappingVersion: 1, ...extra },
  });
  const moveInput = () => ({ registrationId: "reg-a", expectedMappingVersion: 3, destinationProjectId: "beta" });
  const movedAnswer = (extra: Record<string, unknown> = {}) => ({
    registration: { registrationId: "reg-a", projectId: "beta", name: "reg-a app", port: 3000, mappingVersion: 4, ...extra },
  });
  const mutationRefusal = (category: string, status: number, reason: string, retry: string, effect: string | null) =>
    json(status, { error: { category, status, reason, retry, effect } });

  it("knows the six mutations only", () => {
    expect(["project.create", "project.archive", "project.restore", "registration.attach", "registration.detach", "registration.move"].every(isProjectMutationId)).toBe(true);
    for (const name of ["project.delete", "project.status", "constructor", "", 1, null]) expect(isProjectMutationId(name)).toBe(false);
  });

  it("sends the input once with its key in the header and delivers the checked result", async () => {
    const fetch = stub(json(200, created()));
    const result = await projectMutation(installation, "project.create", createInput(), { idempotencyKey: KEY });
    expect(result).toEqual(created());
    expect(fetch).toHaveBeenCalledTimes(1);
    const request = sent(fetch);
    expect(request.path).toBe("/api/operations/project.create");
    expect(request.body).toEqual(createInput());
    expect(request.headers.get("Idempotency-Key")).toBe(KEY);
    expect(request.init.redirect).toBe("error");
  });

  it("sends no key header without a key", async () => {
    const fetch = stub(json(200, movedAnswer()));
    expect(await projectMutation(session, "registration.move", moveInput())).toEqual(movedAnswer());
    expect(sent(fetch).headers.has("Idempotency-Key")).toBe(false);
    expect(sent(fetch).init.credentials).toBe("same-origin");
  });

  /**
   * One request and success of each of the six mutations, as the controller's projection releases them, and an
   * answer that disagrees with the request in one field.
   */
  const SIX: readonly (readonly [ProjectMutationId, Record<string, unknown>, () => unknown, () => unknown])[] = [
    ["project.create", { name: "Solo" },
      () => ({ project: { projectId: "p-solo", name: "Solo", status: "active", revision: 1 }, registration: null }),
      () => ({ project: { projectId: "p-solo", name: "Other", status: "active", revision: 1 }, registration: null })],
    ["project.archive", { projectId: "alpha", expectedRevision: 3 },
      () => ({ project: { projectId: "alpha", name: "Alpha", status: "archived", revision: 4 } }),
      () => ({ project: { projectId: "alpha", name: "Alpha", status: "archived", revision: 5 } })],
    ["project.restore", { projectId: "alpha", expectedRevision: 3 },
      () => ({ project: { projectId: "alpha", name: "Alpha", status: "active", revision: 4 } }),
      () => ({ project: { projectId: "alpha", name: "Alpha", status: "archived", revision: 4 } })],
    ["registration.attach", { projectId: "alpha", name: "Web", repositoryPath: "/work/web", port: 3100 },
      () => ({ registration: { registrationId: "r-web", projectId: "alpha", name: "Web", port: 3100, mappingVersion: 1 } }),
      () => ({ registration: { registrationId: "r-web", projectId: "alpha", name: "Web", port: 3101, mappingVersion: 1 } })],
    ["registration.detach", { registrationId: "reg-a", expectedMappingVersion: 3 },
      () => ({ registrationId: "reg-a", projectId: null, detached: true }),
      () => ({ registrationId: "reg-b", projectId: null, detached: true })],
    ["registration.move", moveInput(), () => movedAnswer(), () => movedAnswer({ projectId: "alpha" })],
  ];

  it("sends each of the six mutations to its own operation once, with the raw input and its key, and delivers the checked result", async () => {
    expect(SIX.map(([operation]) => operation)).toEqual(["project.create", "project.archive", "project.restore", "registration.attach", "registration.detach", "registration.move"]);
    for (const credential of [installation, session, open]) {
      for (const [operation, input, answer] of SIX) {
        const fetch = stub(json(200, answer()));
        await expect(projectMutation(credential, operation, input, { idempotencyKey: KEY }), operation).resolves.toEqual(answer());
        expect(fetch).toHaveBeenCalledTimes(1);
        const request = sent(fetch);
        expect(request.path).toBe(`/api/operations/${operation}`);
        expect(request.init.body).toBe(JSON.stringify(input));
        expect(request.headers.get("Idempotency-Key")).toBe(KEY);
        expect(request.headers.has("Coordination-Session")).toBe(false);
        expect(request.headers.get("Authorization")).toBe(credential === installation ? `Bearer ${INSTALLATION_TOKEN}` : null);
        expect(request.init).toMatchObject({ method: "POST", mode: "same-origin", cache: "no-store", redirect: "error",
          credentials: credential === session ? "same-origin" : "omit" });
      }
    }
  });

  it("delivers no success of any mutation that disagrees with its request, after one request and with the effect unknown", async () => {
    for (const [operation, input, , disagreeing] of SIX) {
      const fetch = stub(json(200, disagreeing()));
      const error = await refused(projectMutation(installation, operation, input, { idempotencyKey: KEY }), 0, "mismatched_response");
      expect(error.effect, operation).toBe("unknown");
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  });

  it("keeps each mutation's released conflict definite and never repeats it", async () => {
    for (const [operation, input] of SIX) {
      const fetch = stub(mutationRefusal("conflict", 409, "revision_conflict", "none", "not_started"));
      const error = await refused(projectMutation(installation, operation, input, { idempotencyKey: KEY }), 409, "revision_conflict");
      expect([error.category, error.retry, error.effect]).toEqual(["conflict", "none", "not_started"]);
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  });

  it("allows create and attach a Godot Web configuration above the listener's 64 KiB default", async () => {
    const godotWeb = {
      exporter: { kind: "command", command: ["godot", ...Array.from({ length: 31 }, () => "\u20ac".repeat(512))], outputDirectory: "build" },
      watch: { paths: Array.from({ length: 16 }, () => "a".repeat(240)), ignore: Array.from({ length: 64 }, () => "b".repeat(240)) },
    };
    const registration = { repositoryPath: `/${"\u20ac".repeat(4095)}`, launchPreset: "godot-web", godotWeb };
    const cases: readonly (readonly [ProjectMutationId, Record<string, unknown>, unknown])[] = [
      ["project.create", { name: "Game", registration },
        { project: { projectId: "p-game", name: "Game", status: "active", revision: 1 }, registration: { registrationId: "r-game", projectId: "p-game", name: "Game", port: 3000, mappingVersion: 1 } }],
      ["registration.attach", { projectId: "alpha", name: "Game", ...registration },
        { registration: { registrationId: "r-game", projectId: "alpha", name: "Game", port: 3000, mappingVersion: 1 } }],
    ];
    for (const [operation, input, answer] of cases) {
      const fetch = stub(json(200, answer));
      await expect(projectMutation(installation, operation, input, { idempotencyKey: KEY }), operation).resolves.toEqual(answer);
      expect(new TextEncoder().encode(String(sent(fetch).init.body)).byteLength).toBeGreaterThan(64 * 1024);
    }
  });

  it("refuses an input or key it will not send, without a request", async () => {
    const fetch = stub(json(200, created()));
    await refused(projectMutation(installation, "project.delete" as "project.create", createInput()), 0, "unknown_operation");
    await refused(projectMutation(installation, "project.create", { ...createInput(), idempotencyKey: KEY }), 0, "invalid_input");
    await refused(projectMutation(installation, "project.create", { name: "" }), 0, "invalid_input");
    await refused(projectMutation(installation, "registration.move", { registrationId: "reg-a", expectedMappingVersion: 3 }), 0, "invalid_input");
    await refused(projectMutation(installation, "project.create", [] as unknown as object), 0, "invalid_input");
    await refused(projectMutation(installation, "project.create", createInput(), { idempotencyKey: "has space" }), 0, "invalid_idempotency_key");
    await refused(projectMutation(installation, "project.create", createInput(), { idempotencyKey: "" }), 0, "invalid_idempotency_key");
    await refused(projectMutation({ kind: "installation", token: "wsi_short" }, "project.create", createInput()), 0, "invalid_credential");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("confirms the result against the body sent, not the caller's object", async () => {
    const input = createInput();
    stub(() => { input.name = "Changed"; return json(200, created()); });
    expect(await projectMutation(installation, "project.create", input, { idempotencyKey: KEY })).toEqual(created());
  });

  it("delivers a malformed or mismatched success as an unknown effect", async () => {
    const cases: [unknown, string][] = [
      [created({ port: 3001 }), "mismatched_response"],
      [{ ...created(), registration: null }, "mismatched_response"],
      [created({ repositoryPath: "/work/repo" }), "malformed_response"],
      [created({ mappingVersion: null }), "malformed_response"],
      [[], "malformed_response"],
    ];
    for (const [body, reason] of cases) {
      const fetch = stub(json(200, body));
      const error = await refused(projectMutation(installation, "project.create", createInput(), { idempotencyKey: KEY }), 0, reason);
      expect(error.effect).toBe("unknown");
      expect(fetch).toHaveBeenCalledTimes(1);
    }
    for (const body of [movedAnswer({ mappingVersion: 3 }), movedAnswer({ projectId: "alpha" }), movedAnswer({ registrationId: "reg-b" })]) {
      stub(json(200, body));
      expect((await refused(projectMutation(installation, "registration.move", moveInput()), 0, "mismatched_response")).effect).toBe("unknown");
    }
  });

  it("never resends: a transport failure, a torn answer or a redirect is an unknown effect after one request", async () => {
    const answers: [() => Response | Promise<Response>, number, string][] = [
      [() => Promise.reject(new TypeError("network")), 0, "transport_failed"],
      [() => new Response(tornBody('{"project":'), { status: 200, headers: { "Content-Type": "application/json" } }), 0, "transport_failed"],
      [() => new Response("<html>", { status: 502, headers: { "Content-Type": "text/html" } }), 502, "malformed_error"],
      [() => new Response("{}", { status: 409, headers: { "Content-Type": "application/json" } }), 409, "malformed_error"],
      [() => new Response(null, { status: 302, headers: { Location: "/login" } }), 0, "redirected"],
    ];
    for (const [answer, status, reason] of answers) {
      const fetch = vi.fn(() => Promise.resolve().then(answer));
      vi.stubGlobal("fetch", fetch);
      const error = await refused(projectMutation(installation, "project.create", createInput(), { idempotencyKey: KEY }), status, reason);
      expect(error.effect).toBe("unknown");
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  });

  it("keeps a released refusal's own effect and never repeats the request", async () => {
    const refusals: [Response, number, string, string | null][] = [
      [mutationRefusal("conflict", 409, "mapping_version_conflict", "none", "not_started"), 409, "mapping_version_conflict", "not_started"],
      [mutationRefusal("outcome_unknown", 409, "inconsistent_result", "inspect_first", "unknown"), 409, "inconsistent_result", "unknown"],
      [mutationRefusal("busy", 503, "registration_busy", "retry", "not_started"), 503, "registration_busy", "not_started"],
      [mutationRefusal("conflict", 409, "revision_conflict", "none", null), 409, "revision_conflict", null],
    ];
    for (const [answer, status, reason, effect] of refusals) {
      const fetch = stub(answer);
      const error = await refused(projectMutation(installation, "registration.move", moveInput()), status, reason);
      expect(error.effect).toBe(effect);
      expect(fetch).toHaveBeenCalledTimes(1);
    }
    // `outcome_unknown` is released only with the unknown effect.
    stub(mutationRefusal("outcome_unknown", 409, "inconsistent_result", "inspect_first", "committed"));
    expect((await refused(projectMutation(installation, "registration.move", moveInput()), 409, "malformed_error")).effect).toBe("unknown");
  });

  it("rejects with the signal's reason when cancelled after sending, after one request", async () => {
    const controller = new AbortController();
    const reason = new Error("left the page");
    const fetch = stub(() => { controller.abort(reason); return json(200, created()); });
    await expect(projectMutation(installation, "project.create", createInput(), { signal: controller.signal })).rejects.toBe(reason);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("project reads client: claim fields (D3-4)", () => {
  const CLAIM = "0a1b2c3d-0000-4000-8000-000000000001";
  const own = { claimId: CLAIM, worktreePath: "/work/main", expiresAt: "2030-01-01T00:10:00.000Z" };
  const holder = { kind: "operator", accountId: null };

  it("reads the pin of a claimed registration from a list entry and nothing for an unclaimed one", async () => {
    stub(page([item("alpha", [summary("a", { claim: "other", claimWorktreePath: "/work/x" }), summary("b", { claim: "own" }), summary("c")])]));
    const [listed] = await listAllProjects(session);
    expect(listed!.registrations.map(registration => (registration as { claimWorktreePath?: string }).claimWorktreePath)).toEqual(["/work/x", undefined, undefined]);
    for (const entry of [summary("a", { claimWorktreePath: "/work/x" }), summary("a", { claim: "other", claimWorktreePath: "relative" }), summary("a", { claim: "other", claimWorktreePath: 3 })]) {
      stub(page([item("alpha", [entry])]));
      await refused(listAllProjects(session), 0, "malformed_response");
    }
  });

  it("reads the own claim and the force target of a detail only for the relation that owns them", async () => {
    stub(json(200, status({ registrations: [
      detail("reg-a", { claim: "own", ownClaim: own, claimWorktreePath: "/work/main", claimHolder: { kind: "human", accountId: null } }),
      detail("reg-b", { claim: "other", forceReleaseClaimId: CLAIM, claimHolder: holder }),
      detail("reg-c", { claim: "other", claimHolder: holder }),
    ] })));
    const result = await projectStatus(installation, "alpha");
    expect(result.registrations[0]).toMatchObject({ ownClaim: own, claimWorktreePath: "/work/main" });
    expect(result.registrations[1]).toMatchObject({ forceReleaseClaimId: CLAIM, claimHolder: holder });
    expect("ownClaim" in result.registrations[1]!).toBe(false);
    expect("forceReleaseClaimId" in result.registrations[2]!).toBe(false);
  });

  it("refuses a claim field on the wrong relation or in a malformed form", async () => {
    const holderOf = (claim: string) => ({ claim, claimHolder: { kind: "agent", accountId: null } });
    const cases: Record<string, unknown>[] = [
      { claim: "none", ownClaim: own },
      { ...holderOf("other"), ownClaim: own },
      { ...holderOf("own"), forceReleaseClaimId: CLAIM },
      { claim: "none", forceReleaseClaimId: CLAIM },
      { ...holderOf("other"), forceReleaseClaimId: "not-a-claim" },
      { ...holderOf("own"), ownClaim: { ...own, claimId: "x" } },
      { ...holderOf("own"), ownClaim: { ...own, worktreePath: "relative" } },
      { ...holderOf("own"), ownClaim: { ...own, expiresAt: "tomorrow" } },
      { ...holderOf("own"), ownClaim: { ...own, owner: "me" } },
    ];
    for (const extra of cases) {
      stub(json(200, status({ registrations: [detail("reg-a", extra)] })));
      await refused(projectStatus(installation, "alpha"), 0, "malformed_response");
    }
  });

  it("accepts every holder kind the controller names", async () => {
    for (const kind of ["human", "agent", "installation", "operator"]) {
      stub(json(200, status({ registrations: [detail("reg-a", { claim: "other", claimHolder: { kind, accountId: null } })] })));
      expect((await projectStatus(installation, "alpha")).registrations[0]).toMatchObject({ claimHolder: { kind } });
    }
  });

  it("releases the claim fields on a parentless list entry alone, never on a compact or a project entry", async () => {
    stub(page([item("alpha"), parentless("loose-a", { claim: "own", ownClaim: own }), parentless("loose-b", { claim: "other", forceReleaseClaimId: CLAIM })]));
    const result = await listAllProjects(installation);
    expect(result[1]!.registrations[0]).toMatchObject({ ownClaim: own });
    expect(result[2]!.registrations[0]).toMatchObject({ forceReleaseClaimId: CLAIM });
    stub(page([item("alpha", [summary("a", { claim: "own", ownClaim: own })])]));
    await refused(listAllProjects(installation), 0, "malformed_response");
    stub(page([parentless("loose-c", { claim: "none", ownClaim: own })]));
    await refused(listAllProjects(installation), 0, "malformed_response");
    stub(json(200, status({ compact: true, registrations: [summary("reg-a", { claim: "own", ownClaim: own })] })));
    await refused(projectRegistrations(installation, "alpha", { compact: true }), 0, "malformed_response");
  });
});

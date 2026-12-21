import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as adminSocket from "../server/admin-socket";
import * as backups from "../server/modules/backups";
import * as locks from "../server/controller-lock";
import * as offline from "../server/bootstrap/offline-operations-runtime";
import * as ownership from "../server/bootstrap/authentication-administration";
import * as stores from "../server/sqlite-store";
import { resolveAppPaths } from "../server/paths";
import type { ProjectWaitInput } from "../shared/contracts/project-wait";
import * as coordinationFile from "./coordination-file";
import { answersWaitRequest, isProjectsWaitCommand, parseProjectsCommand, parseProjectsWaitArguments, PROJECT_WAIT_SOCKET_TIMEOUT_MS, OPERATIONS_RESPONSE_BYTES,
  runProjectsCommand } from "./session-describe";

// `projects wait` (D3-3c): parsing, the shared contract before any lock, the
// online-only path and the strict decoder of the private socket's answer.

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); });

const failure = (reason: string, category = "unavailable", retry = "none", status = 503) => ({ category, status, reason, retry, effect: null });
const EPOCH = "0f8fad5b-d9cb-469f-a165-70867728950e";
const CURSOR = createHash("sha256").update("first").digest("base64url");
const NEXT = createHash("sha256").update("second").digest("base64url");
const registration = (id: string) => ({ registrationId: id, name: id, port: 7000, phase: "stopped", worktreePath: null, claim: "none", mappingVersion: 1 });
const page = (extra: Record<string, unknown> = {}) => ({ projectId: "project-a", name: "Alpha", status: "active", revision: 1, writable: true, compact: true,
  registrations: [registration("reg-a")], registrationsTruncated: false, ...extra });
const changed = (extra: Record<string, unknown> = {}) => ({ projectId: "project-a", epoch: EPOCH, cursor: NEXT, retryAfterMs: 1000, changed: true, status: page(), ...extra });
const unchanged = (extra: Record<string, unknown> = {}) => ({ projectId: "project-a", epoch: EPOCH, cursor: CURSOR, retryAfterMs: 2000, changed: false, ...extra });
const without = (value: Record<string, unknown>, key: string) => Object.fromEntries(Object.entries(value).filter(([name]) => name !== key));
const sent = (cursor = CURSOR): ProjectWaitInput => ({ projectId: "project-a", cursor, timeoutMs: 10_000 } as ProjectWaitInput);

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "cli-project-wait-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolveAppPaths(join(root, "data"), join(root, "state"));
  const lines: string[] = [], write = (line: string) => { lines.push(line); };
  return { root, paths, lines, write, run: (args: string[]) => runProjectsCommand(["wait", ...args], paths, write) };
}
/** The running controller's side of the lock: the command must take the socket path. */
function owner(f: ReturnType<typeof fixture>) {
  const lock = locks.acquireControllerLock(f.paths.controllerLockPath);
  cleanup.push(() => lock.release());
}
interface Seen { path?: string; method?: string; headers?: IncomingHttpHeaders; body?: unknown }
/** A fake controller socket that answers every request with `reply` and records the last request. */
async function controller(f: ReturnType<typeof fixture>, reply: () => { status?: number; body: string; headers?: Record<string, string> }) {
  const seen: Seen = {};
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      Object.assign(seen, { path: request.url, method: request.method, headers: request.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
      const { status = 200, body, headers = {} } = reply();
      response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...headers }); response.end(body);
    });
  });
  await new Promise<void>(resolve => server.listen(f.paths.adminSocketPath, resolve));
  cleanup.push(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  return seen;
}
function observe() {
  return {
    acquire: vi.spyOn(locks, "acquireControllerLock"), request: vi.spyOn(adminSocket, "requestAdminSocket"),
    open: vi.spyOn(stores.SqliteStateStore, "open"), handoff: vi.spyOn(backups, "assertBackupHandoffCompleted"),
    build: vi.spyOn(offline, "buildOfflineOperationsRuntime"),
  };
}

describe("projects wait parsing (D3-3c)", () => {
  it("parses only the documented form, with the cursor taken verbatim", () => {
    expect(parseProjectsCommand(["wait", "project-a", "--cursor", "unobserved"])).toEqual({ operation: "project.wait", input: { projectId: "project-a", cursor: "unobserved" } });
    expect(parseProjectsCommand(["wait", "project-a", "--timeout-ms", "20000", "--cursor", CURSOR]))
      .toEqual({ operation: "project.wait", input: { projectId: "project-a", cursor: CURSOR, timeoutMs: 20_000 } });
    // An issued cursor is base64url and may begin with dashes.
    expect(parseProjectsCommand(["wait", "project-a", "--cursor", "--abc"])).toEqual({ operation: "project.wait", input: { projectId: "project-a", cursor: "--abc" } });
    for (const args of [["wait"], ["wait", "project-a"], ["wait", "--cursor", "c"], ["wait", "project-a", "--cursor"], ["wait", "project-a", "--timeout-ms", "5"],
      ["wait", "project-a", "--cursor", "a", "--cursor", "b"], ["wait", "project-a", "--cursor", "a", "--timeout-ms", "1", "--timeout-ms", "2"],
      ["wait", "project-a", "--cursor", "a", "--timeout-ms", "-1"], ["wait", "project-a", "--cursor", "a", "--timeout-ms", "1e3"],
      ["wait", "project-a", "--cursor", "a", "--timeout-ms", "100000"], ["wait", "project-a", "--cursor", "a", "--timeout-ms", " 5"],
      ["wait", "project-a", "--cursor", "a", "--compact"], ["wait", "project-a", "--cursor", "a", "--idempotency-key", "k"], ["wait", "project-a", "extra", "--cursor", "a"]]) {
      expect(() => parseProjectsCommand(args), args.join(" ")).toThrow(/Usage: projects .*projects wait PROJECT_ID --cursor CURSOR \[--timeout-ms N\]/);
    }
  });

  it("routes exactly the commands whose verb is wait after leading path options, never another project command", () => {
    for (const args of [["wait"], ["wait", "project-a", "--cursor", "c"], ["--data-dir", "d", "wait"], ["--state-dir", "s", "--data-dir", "d", "wait", "p"],
      ["--data-dir", "--state-dir", "wait"], ["--data-dir", "create", "wait"]]) expect(isProjectsWaitCommand(args), args.join(" ")).toBe(true);
    for (const args of [[], ["list"], ["status", "wait"], ["worktrees", "wait"], ["create", "--name", "wait"], ["--data-dir"], ["--data-dir", "wait"],
      ["--data-dir", "wait", "list"], ["--cursor", "c", "wait"], ["--timeout-ms", "5", "wait"], ["--compact", "wait"], ["Wait"], ["wait-for"]]) {
      expect(isProjectsWaitCommand(args), args.join(" ")).toBe(false);
    }
  });

  it("takes every flag-like cursor verbatim, never as an option", () => {
    for (const cursor of ["--data-dir", "--state-dir", "--remote-verification-config", "--cursor", "--timeout-ms", "--backup-dir", "--mcp-port", "--service-mode",
      "--help", "-v", "-", "--", "wait"]) {
      expect(parseProjectsWaitArguments(["wait", "project-a", "--cursor", cursor]), cursor).toEqual({ input: { projectId: "project-a", cursor } });
      expect(parseProjectsWaitArguments(["wait", "project-a", "--cursor", cursor, "--data-dir", "/d", "--state-dir", "/s"]), cursor)
        .toEqual({ input: { projectId: "project-a", cursor }, dataDir: "/d", stateDir: "/s" });
      expect(parseProjectsCommand(["wait", "project-a", "--cursor", cursor]), cursor).toEqual({ operation: "project.wait", input: { projectId: "project-a", cursor } });
    }
    // A path option's value is verbatim too, and a cursor after it stays the cursor.
    expect(parseProjectsWaitArguments(["wait", "project-a", "--data-dir", "--cursor", "--cursor", "--data-dir"]))
      .toEqual({ input: { projectId: "project-a", cursor: "--data-dir" }, dataDir: "--cursor" });
  });

  it("keeps the path options before the verb, before the project ID and after it, each at most once", () => {
    const expected = { input: { projectId: "project-a", cursor: "c", timeoutMs: 5 }, dataDir: "/d", stateDir: "/s" };
    for (const args of [["--data-dir", "/d", "--state-dir", "/s", "wait", "project-a", "--cursor", "c", "--timeout-ms", "5"],
      ["--state-dir", "/s", "wait", "--data-dir", "/d", "project-a", "--timeout-ms", "5", "--cursor", "c"],
      ["wait", "project-a", "--cursor", "c", "--state-dir", "/s", "--timeout-ms", "5", "--data-dir", "/d"]]) {
      expect(parseProjectsWaitArguments(args), args.join(" ")).toEqual(expected);
    }
    expect(parseProjectsWaitArguments(["wait", "project-a", "--cursor", "c"])).toEqual({ input: { projectId: "project-a", cursor: "c" } });
  });

  it("rejects malformed and duplicate wait arguments as usage, and path options once they are resolved", () => {
    for (const args of [["--data-dir", "/a", "wait", "p", "--cursor", "c", "--data-dir", "/b"], ["--state-dir", "/a", "--state-dir", "/b", "wait", "p", "--cursor", "c"],
      ["wait", "p", "--cursor", "c", "--state-dir", "/a", "--state-dir", "/a"], ["wait", "p", "--cursor", "c", "--data-dir"], ["wait", "p", "--cursor", "c", "--data-dir", ""],
      ["--state-dir", "", "wait", "p", "--cursor", "c"], ["--cursor", "c", "wait", "p"], ["wait", "--cursor", "c", "p"], ["wait", "--timeout-ms", "5", "p", "--cursor", "c"],
      ["wait", "p", "--cursor", "a", "--cursor", "b"], ["wait", "p", "--cursor", "c", "--remote-verification-config", "f"], ["wait", "p", "--cursor", "c", "extra"],
      ["wait", "--data-dir", "/d"], ["wait", "p", "--data-dir", "/d"], ["wait", "wait", "p", "--cursor", "c"], ["wait", "wait"], ["list", "wait", "p", "--cursor", "c"],
      ["wait", "p", "--cursor", "c", "--timeout-ms", "1e3"], ["wait", "--compact", "--cursor", "c"]]) {
      expect(() => parseProjectsWaitArguments(args), args.join(" ")).toThrow(/Usage: projects .*projects wait PROJECT_ID --cursor CURSOR \[--timeout-ms N\]/);
    }
    for (const args of [["wait", "p", "--cursor", "c", "--data-dir", "/d"], ["wait", "--state-dir", "/s", "p", "--cursor", "c"]]) {
      expect(() => parseProjectsCommand(args), args.join(" ")).toThrow(/Usage: projects /);
    }
  });

  it("existing project read forms keep their parse", () => {
    expect(parseProjectsCommand(["list"])).toEqual({ operation: "project.list", input: {} });
    expect(parseProjectsCommand(["status", "project-a", "--compact"])).toEqual({ operation: "project.status", input: { projectId: "project-a", compact: true } });
    expect(parseProjectsCommand(["worktrees", "project-a"])).toEqual({ operation: "project.worktrees", input: { projectId: "project-a" } });
  });

  it.each([["--timeout-ms", "0"], ["--timeout-ms", "20001"], ["--timeout-ms", "99999"], ["--cursor", ""]])(
    "refuses %s '%s' through the shared contract before any lock, socket or store", async (flag, value) => {
      const f = fixture(), seen = observe();
      const args = flag === "--cursor" ? ["project-a", "--cursor", value] : ["project-a", "--cursor", "unobserved", flag, value];
      await expect(f.run(args)).rejects.toMatchObject({ error: failure("invalid_project_wait", "invalid_request", "none", 400) });
      expect(seen.acquire).not.toHaveBeenCalled(); expect(seen.request).not.toHaveBeenCalled(); expect(seen.open).not.toHaveBeenCalled();
      expect(f.lines).toEqual([]); expect(existsSync(f.paths.stateDirectory)).toBe(false);
    });

  it("refuses a cursor or project ID outside the contract's grammar before any lock", async () => {
    for (const args of [["project-a", "--cursor", "a\u0001b"], ["project-a", "--cursor", "x".repeat(129)], ["project-a", "--cursor", "\uD800"], ["-bad", "--cursor", "a"],
      ["bad id", "--cursor", "a"]]) {
      const f = fixture(), seen = observe();
      await expect(f.run(args), args.join(" ")).rejects.toMatchObject({ error: failure("invalid_project_wait", "invalid_request", "none", 400) });
      expect(seen.acquire).not.toHaveBeenCalled(); expect(seen.request).not.toHaveBeenCalled();
      vi.restoreAllMocks();
    }
  });
});

describe("projects wait is online only (D3-3c)", () => {
  it("with no controller, releases the lock at once and opens no handoff check, store, runtime or socket", async () => {
    const f = fixture(), seen = observe();
    await expect(f.run(["project-a", "--cursor", "unobserved"])).rejects.toMatchObject({ error: failure("controller_unavailable") });
    expect(seen.acquire.mock.calls.filter(([path]) => path === f.paths.controllerLockPath)).toHaveLength(1);
    expect(seen.handoff).not.toHaveBeenCalled(); expect(seen.open).not.toHaveBeenCalled(); expect(seen.build).not.toHaveBeenCalled();
    expect(seen.request).not.toHaveBeenCalled(); expect(f.lines).toEqual([]);
    // The lock was released: another owner can take it.
    expect(existsSync(f.paths.controllerLockPath)).toBe(false);
    locks.acquireControllerLock(f.paths.controllerLockPath).release();
  });

  it("negative control: the same observers detect an offline read's store opening", async () => {
    const f = fixture(), store = new stores.SqliteStateStore(f.paths.databasePath);
    store.saveAuthenticationPolicy({ ...store.getAuthenticationPolicy(), mode: "token" }, "fixture", "fixture"); store.close();
    const seen = observe();
    await runProjectsCommand(["list"], f.paths, f.write);
    expect(seen.handoff).toHaveBeenCalledTimes(1); expect(seen.open).toHaveBeenCalledTimes(1); expect(seen.build).toHaveBeenCalledTimes(1);
    expect(() => expect(seen.open, "offline wait store openings").not.toHaveBeenCalled()).toThrow();
    // With a real installation present, the wait still opens nothing.
    vi.restoreAllMocks();
    const again = observe();
    await expect(f.run(["project-a", "--cursor", "unobserved"])).rejects.toMatchObject({ error: failure("controller_unavailable") });
    expect(again.open).not.toHaveBeenCalled(); expect(again.handoff).not.toHaveBeenCalled(); expect(again.build).not.toHaveBeenCalled();
  });

  it("a malformed lock refuses offline_lock_unavailable before any socket", async () => {
    const f = fixture(), seen = observe();
    seen.acquire.mockImplementation(() => { throw new Error("private lock failure"); });
    await expect(f.run(["project-a", "--cursor", "unobserved"])).rejects.toMatchObject({ error: failure("offline_lock_unavailable") });
    expect(seen.request).not.toHaveBeenCalled(); expect(seen.open).not.toHaveBeenCalled();
  });

  it("an unconfirmed lock release retains the owner and reports disposal_unconfirmed", async () => {
    const f = fixture(), acquire = locks.acquireControllerLock;
    const retain = vi.spyOn(ownership, "retainAuthenticationOwnership").mockImplementation(() => {});
    let real: locks.ControllerLock | undefined;
    vi.spyOn(locks, "acquireControllerLock").mockImplementation(path => {
      real = acquire(path);
      return { held: () => real!.held(), release: () => { throw new Error("private release failure"); } };
    });
    await expect(f.run(["project-a", "--cursor", "unobserved"])).rejects.toMatchObject({ code: "disposal_unconfirmed", cleanupConfirmed: false });
    expect(retain).toHaveBeenCalledTimes(1); expect(retain.mock.calls[0]?.[0]).toMatchObject({ store: null });
    expect(existsSync(f.paths.controllerLockPath)).toBe(true);
    real!.release();
  });
});

describe("projects wait through the private socket (D3-3c)", () => {
  it("sends the contract's copy with the default, no key or session, on a 35 s socket deadline", async () => {
    const f = fixture(); owner(f);
    const seen = await controller(f, () => ({ body: JSON.stringify(changed({ cursor: NEXT })) }));
    const request = vi.spyOn(adminSocket, "requestAdminSocket"), open = vi.spyOn(stores.SqliteStateStore, "open");
    await f.run(["project-a", "--cursor", "unobserved"]);
    expect(seen).toMatchObject({ path: "/api/operations/project.wait", method: "POST", body: { projectId: "project-a", cursor: "unobserved", timeoutMs: 10_000 } });
    expect(Object.keys(seen.body as object)).toEqual(["projectId", "cursor", "timeoutMs"]);
    for (const header of ["idempotency-key", "coordination-session", "coordination-operator", "authorization", "cookie"]) expect(seen.headers?.[header], header).toBeUndefined();
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]?.[2]).toBe(PROJECT_WAIT_SOCKET_TIMEOUT_MS); expect(PROJECT_WAIT_SOCKET_TIMEOUT_MS).toBe(35_000);
    expect(request.mock.calls[0]?.[3]).toBe(OPERATIONS_RESPONSE_BYTES);
    expect(f.lines).toEqual([JSON.stringify(changed({ cursor: NEXT }), null, 2)]);
    expect(open).not.toHaveBeenCalled();
  });

  it("negative control: the other project reads keep their 15 s socket deadline", async () => {
    const f = fixture(); owner(f);
    await controller(f, () => ({ body: JSON.stringify(page({ compact: false, registrations: [] })) }));
    const request = vi.spyOn(adminSocket, "requestAdminSocket");
    await runProjectsCommand(["status", "project-a"], f.paths, f.write);
    expect(request.mock.calls[0]?.[2]).toBe(15_000);
    expect(() => expect(request.mock.calls[0]?.[2]).toBe(PROJECT_WAIT_SOCKET_TIMEOUT_MS)).toThrow();
  });

  it("prints an unchanged answer for the cursor it sent, with an explicit timeout", async () => {
    const f = fixture(); owner(f);
    const seen = await controller(f, () => ({ body: JSON.stringify(unchanged()) }));
    await f.run(["project-a", "--cursor", CURSOR, "--timeout-ms", "1"]);
    expect(seen.body).toEqual({ projectId: "project-a", cursor: CURSOR, timeoutMs: 1 });
    expect(f.lines).toEqual([JSON.stringify(unchanged(), null, 2)]);
  });

  it("presents the saved operator session, and refuses an answer that carries coordination headers", async () => {
    const session = { sessionId: "8a3c2d1e-0f4b-4c5d-9e6f-7a8b9c0d1e2f", secret: `wcs_8a3c2d1e-0f4b-4c5d-9e6f-7a8b9c0d1e2f_${"a".repeat(64)}`,
      installationId: "b".repeat(64), mode: "token" as const, policyGeneration: 3 };
    vi.spyOn(coordinationFile, "readOperatorSession").mockReturnValue(session);
    vi.spyOn(adminSocket, "assertPrivateAdminSocket").mockImplementation(() => {});
    const f = fixture(); owner(f);
    let headers: Record<string, string> = {};
    const seen = await controller(f, () => ({ body: JSON.stringify(unchanged()), headers }));
    await f.run(["project-a", "--cursor", CURSOR]);
    expect(seen.headers?.["coordination-session"]).toBe(session.secret);
    expect(seen.headers?.["coordination-operator"]).toBe(`${"b".repeat(64)}.token.3`);
    expect(f.lines).toEqual([JSON.stringify(unchanged(), null, 2)]);
    headers = { "Coordination-Operator": `${"b".repeat(64)}.token.3` };
    await expect(f.run(["project-a", "--cursor", CURSOR])).rejects.toMatchObject({ error: failure("admin_invalid_response") });
    expect(f.lines).toHaveLength(1);
  });

  it("keeps a valid operations refusal exactly, and prints nothing", async () => {
    const f = fixture(); owner(f);
    let error = failure("too_many_waiters", "busy", "retry", 503);
    await controller(f, () => ({ status: error.status, body: JSON.stringify({ error }) }));
    await expect(f.run(["project-a", "--cursor", CURSOR])).rejects.toMatchObject({ error });
    error = failure("not_found", "not_found", "none", 404);
    await expect(f.run(["project-a", "--cursor", CURSOR])).rejects.toMatchObject({ error });
    expect(f.lines).toEqual([]);
  });

  it.each([
    ["changed reusing the sent cursor", () => JSON.stringify(changed({ cursor: CURSOR }))],
    ["unchanged with another cursor", () => JSON.stringify(unchanged({ cursor: NEXT }))],
    ["unchanged with a status", () => JSON.stringify(unchanged({ status: page() }))],
    ["another project", () => JSON.stringify(unchanged({ projectId: "project-b" }))],
    ["an extra field", () => JSON.stringify(unchanged({ registrations: [] }))],
    ["a duplicate key", () => JSON.stringify(unchanged()).replace(/}$/, ',"changed":false}')],
    ["a status-only body", () => JSON.stringify(page())],
  ])("refuses %s as admin_invalid_response and prints nothing", async (name, body) => {
    const f = fixture(); owner(f);
    await controller(f, () => ({ body: body() }));
    await expect(f.run(["project-a", "--cursor", CURSOR]), name).rejects.toMatchObject({ error: failure("admin_invalid_response") });
    expect(f.lines).toEqual([]);
  });
});

describe("projects wait answer decoder (D3-3c)", () => {
  it("accepts exactly a change with the first compact page, or an unchanged answer for the sent cursor", () => {
    expect(answersWaitRequest(sent(), changed())).toBe(true);
    expect(answersWaitRequest(sent("unobserved"), changed({ cursor: CURSOR }))).toBe(true);
    expect(answersWaitRequest(sent(), changed({ status: page({ registrations: [] }) }))).toBe(true);
    const full = Array.from({ length: 16 }, (_, index) => registration(`reg-${String(index).padStart(2, "0")}`));
    expect(answersWaitRequest(sent(), changed({ status: page({ registrations: full, registrationsTruncated: true }) }))).toBe(true);
    expect(answersWaitRequest(sent(), unchanged())).toBe(true);
  });

  it.each([
    ["changed with the sent cursor", changed({ cursor: CURSOR })],
    ["changed without status", without(changed(), "status")],
    ["changed with an undefined status", { ...changed(), status: undefined }],
    ["changed with 2 s advice", changed({ retryAfterMs: 2000 })],
    ["changed as a string", changed({ changed: "true" })],
    ["changed with another project's page", changed({ status: page({ projectId: "project-b" }) })],
    ["changed of another project", changed({ projectId: "project-b", status: page({ projectId: "project-b" }) })],
    ["changed with a detail page", changed({ status: page({ compact: false }) })],
    ["changed with a detail entry in a compact page", changed({ status: page({ registrations: [{ ...registration("reg-a"), managedServer: true, selectedWorktreePath: null, startedAt: null }] }) })],
    ["changed with a short truncated page", changed({ status: page({ registrationsTruncated: true }) })],
    ["changed with unordered registrations", changed({ status: page({ registrations: [registration("reg-b"), registration("reg-a")] }) })],
    ["changed with an extra status field", changed({ status: { ...page(), launch: { executable: "node", args: [] } } })],
    ["unchanged with another cursor", unchanged({ cursor: NEXT })],
    ["unchanged with a status", unchanged({ status: page() })],
    ["unchanged with an undefined status key", { ...unchanged(), status: undefined }],
    ["unchanged with 1 s advice", unchanged({ retryAfterMs: 1000 })],
    ["unchanged of another project", unchanged({ projectId: "project-b" })],
    ["an uppercase epoch", unchanged({ epoch: EPOCH.toUpperCase() })],
    ["a version-1 epoch", unchanged({ epoch: "0f8fad5b-d9cb-169f-a165-70867728950e" })],
    ["a non-UUID epoch", unchanged({ epoch: "epoch-1" })],
    ["a padded cursor", changed({ cursor: `${NEXT}=` })],
    ["a 42-character cursor", changed({ cursor: NEXT.slice(0, 42) })],
    ["a non-canonical last cursor character", changed({ cursor: `${NEXT.slice(0, 42)}B` })],
    ["a base64 (not url) cursor", changed({ cursor: `+${NEXT.slice(1)}` })],
    ["an extra field", unchanged({ revision: 1 })],
    ["a missing epoch", without(unchanged(), "epoch")],
    ["an array", [unchanged()]],
    ["null", null],
  ])("refuses %s", (name, value) => {
    expect(answersWaitRequest(sent(), value), name).toBe(false);
  });

  it("negative control: an unchanged answer can never seed a cursor that was not issued", () => {
    // The sent seed is not a digest, so the matching unchanged answer fails the cursor grammar.
    expect(answersWaitRequest(sent("unobserved"), unchanged({ cursor: "unobserved" }))).toBe(false);
    expect(answersWaitRequest(sent(), unchanged({ cursor: CURSOR }))).toBe(true);
  });
});

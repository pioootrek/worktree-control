import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as adminSocket from "../server/admin-socket";
import { acquireControllerLock } from "../server/controller-lock";
import { resolveAppPaths } from "../server/paths";
import { systemMutationIds, systemOperationIds, type SystemOperationId } from "../shared/contracts/system-operations";
import { decodeSystemResult } from "../shared/contracts/system-results";
import { saveOperatorSession } from "./coordination-file";
import { parseSystemCommand, readServerCapacity, runSystemCommand, systemWrite } from "./system-commands";

const KEY = "retry-1", AT = "2026-12-24T10:00:00.000Z";
const SESSION_ID = "11111111-2222-4333-8444-555555555555", SECRET_HEX = "0123456789abcdef".repeat(4);
const SESSION = Object.freeze({ sessionId: SESSION_ID, secret: `wcs_${SESSION_ID}_${SECRET_HEX}`, installationId: "c".repeat(64), mode: "token" as const, policyGeneration: 3 });

const target = { registrationId: "reg", worktreePath: "/tree" };
const snapshot = (worktreePath: string) => ({ worktreePath, status: "available", measuredAt: AT, totalBytes: 10, nextBytes: 4, nextCacheBytes: 2, nodeModulesBytes: 3, otherBytes: 3, scanFailed: false });
const storage = (worktreePath = "/tree", registrationId = "reg") => ({ registrationId, snapshots: [snapshot(worktreePath)], detail: { worktreePath, history: [], topDirectories: [] } });
const capacity = { enabled: true, limit: 2, used: 0, available: 2 };
const refreshed = { ...target, outcome: "queued" }, deleted = { ...target, cache: "next", removed: true };
const logs = { registrationId: "reg", lines: ["one"], truncated: true };
const directory = { root: "/srv", current: "/srv", parent: null, directories: [], files: [], truncated: false };
const configured = { registrationId: "reg", configured: false }, rebuilt = { registrationId: "reg", outcome: "requested" };
const status = { registrationId: "reg", configured: true, export: null };
const diagnostics = {
  server: { phase: "running", endpoint: null, transport: "streamable-http", network: "loopback", authentication: "bearer", activeSessions: 0 },
  listen: "127.0.0.1:4569", status: "disabled", mcp: null, statusWaits: { waiters: 0, waiterTimers: 0 },
};

interface Case { input: Record<string, unknown>; answer: object; wrong: Array<[string, object]> }
/** Per operation: a request, its answer, and valid answers of the same operation to some other request. */
const cases: Record<SystemOperationId, Case> = {
  "storage.read": { input: { registrationId: "reg", worktreePaths: ["/tree"] }, answer: storage(),
    wrong: [["another registration", storage("/tree", "other")], ["another worktree", storage("/other")]] },
  "storage.refresh": { input: target, answer: refreshed, wrong: [["another registration", { ...refreshed, registrationId: "other" }], ["another worktree", { ...refreshed, worktreePath: "/other" }]] },
  "storage.cache_delete": { input: { ...target, cache: "next" }, answer: deleted, wrong: [["another worktree", { ...deleted, worktreePath: "/other" }]] },
  "capacity.read": { input: {}, answer: { ...capacity, holders: [] }, wrong: [] },
  "capacity.detail_read": { input: {}, answer: { ...capacity, holders: [], holdersTruncated: false }, wrong: [] },
  "capacity.set": { input: { enabled: true, limit: 2 }, answer: capacity, wrong: [["another limit", { ...capacity, limit: 3 }], ["another state", { ...capacity, enabled: false }]] },
  "runtime_logs.read": { input: { registrationId: "reg", limit: 1 }, answer: logs, wrong: [["another registration", { ...logs, registrationId: "other" }], ["more lines than asked", { ...logs, lines: ["one", "two"] }]] },
  "diagnostics.mcp": { input: {}, answer: diagnostics, wrong: [] },
  "directory.browse": { input: { path: "/srv" }, answer: directory, wrong: [["files nobody asked for", { ...directory, files: [{ name: "a.pem", path: "/srv/a.pem" }] }]] },
  "godot_web.configure": { input: { registrationId: "reg", config: null }, answer: configured, wrong: [["another registration", { ...configured, registrationId: "other" }], ["the opposite state", { ...configured, configured: true }]] },
  "godot_web.status": { input: { registrationId: "reg" }, answer: status, wrong: [["another registration", { ...status, registrationId: "other" }]] },
  "godot_web.rebuild": { input: { registrationId: "reg" }, answer: rebuilt, wrong: [["another registration", { ...rebuilt, registrationId: "other" }]] },
};
const ids = systemOperationIds;
const keyed: readonly SystemOperationId[] = ["storage.refresh", "storage.cache_delete", "godot_web.configure", "godot_web.rebuild"];

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); });

const stdin = (input: unknown) => (async function* () { yield typeof input === "string" ? input : JSON.stringify(input); })();
function fixture(online = true) {
  const root = mkdtempSync(join(tmpdir(), "cli-system-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolveAppPaths(join(root, "data"), join(root, "state"));
  if (online) {
    const lock = acquireControllerLock(paths.controllerLockPath);
    cleanup.push(() => lock.release());
    mkdirSync(paths.stateDirectory, { recursive: true, mode: 0o700 }); chmodSync(paths.stateDirectory, 0o700);
  }
  const lines: string[] = [];
  const output = { write(line: string) { lines.push(line); }, reportError() {} };
  const run = (operation: string, input: unknown, ...flags: string[]) => runSystemCommand([operation, "--input-stdin", ...flags,
    "--data-dir", paths.dataDirectory, "--state-dir", paths.stateDirectory], output, stdin(input));
  return { paths, lines, output, run };
}
type Fixture = ReturnType<typeof fixture>;
interface Seen { path: string; headers: Record<string, string | string[] | undefined>; body: unknown }
/** A fake controller on the private socket. `null` drops the connection after the request was received. */
async function controller(f: Fixture, reply: (seen: Seen) => { status?: number; body: unknown } | null) {
  const seen: Seen[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => { chunks.push(chunk); });
    request.on("end", () => {
      const entry = { path: request.url!, headers: request.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown };
      seen.push(entry);
      const answer = reply(entry);
      if (!answer) { request.socket.destroy(); return; }
      response.writeHead(answer.status ?? 200, { "Content-Type": "application/json; charset=utf-8" }); response.end(JSON.stringify(answer.body));
    });
  });
  await new Promise<void>(resolve => server.listen(f.paths.adminSocketPath, resolve));
  chmodSync(f.paths.adminSocketPath, 0o600);
  cleanup.push(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  return seen;
}
const answerAll = (f: Fixture) => controller(f, ({ path }) => ({ body: cases[path.slice("/api/operations/".length) as SystemOperationId].answer }));
async function refusal(promise: Promise<unknown>) {
  const error = await promise.then(() => { throw new Error("expected a refusal"); }, (cause: unknown) => cause as Error & { error?: unknown });
  expect(`${JSON.stringify(error.error)}${error.message}${error.stack}`).not.toContain(SECRET_HEX);
  return error.error;
}

describe("system arguments and bounded input", () => {
  it("takes exactly the twelve operation IDs, as given, and has no alias", async () => {
    expect(Object.keys(cases).sort()).toEqual([...ids].sort());
    for (const id of ids) {
      const parsed = await parseSystemCommand([id, "--input-stdin"], stdin(cases[id].input));
      // The input is sent as given, so the controller's defaults and its key fingerprint stay the only ones.
      expect(parsed, id).toMatchObject({ operation: id, input: cases[id].input, key: undefined });
      expect(decodeSystemResult(id, cases[id].answer), id).toEqual(cases[id].answer);
    }
    expect((await parseSystemCommand(["runtime_logs.read", "--input-stdin"], stdin({ registrationId: "reg" }))).input).toEqual({ registrationId: "reg" });
    const f = fixture(false);
    for (const args of [[], ["diagnostics"], ["godot-web", "reg", "--disable"], ["rebuild-web", "--input-stdin"], ["events.subscribe", "--input-stdin"],
      ["test_queue.read", "--input-stdin"], ["__proto__", "--input-stdin"]]) {
      expect(await refusal(runSystemCommand(args, f.output, stdin({}))), args.join(" ")).toMatchObject({ category: "invalid_request", reason: "invalid_system_input", effect: null });
    }
    expect(existsSync(f.paths.dataDirectory)).toBe(false);
  });

  it("accepts a key only for the four retained writes", async () => {
    for (const id of ids) {
      const parse = (key: string) => parseSystemCommand([id, "--input-stdin", "--idempotency-key", key], stdin(cases[id].input));
      if (keyed.includes(id)) {
        for (const key of ["k", "A._:-9", "x".repeat(128)]) expect((await parse(key)).key, id).toBe(key);
        for (const key of ["", "x".repeat(129), "with space", "--data-dir"]) expect(await refusal(parse(key)), `${id} ${key}`).toMatchObject({ reason: "invalid_system_input", effect: "not_started" });
      } else {
        expect(await refusal(parse(KEY)), id).toMatchObject({ category: "invalid_request", reason: "invalid_system_input", effect: systemWrite(id) ? "not_started" : null });
      }
    }
  });

  it("refuses literal JSON, a terminal, malformed JSON and foreign fields before any lock or socket", async () => {
    const f = fixture(), seen = await answerAll(f), request = vi.spyOn(adminSocket, "requestAdminSocket");
    const id = "storage.cache_delete", valid = cases[id].input, invalid = { category: "invalid_request", reason: "invalid_system_input", effect: "not_started" };
    for (const args of [[id], [id, "--input-stdin", "--json", JSON.stringify(valid)], [id, "--input-stdin", "--input-stdin"], [id, "--input-stdin", "reg"]]) {
      expect(await refusal(runSystemCommand(args, f.output, stdin(valid))), args.join(" ")).toMatchObject(invalid);
    }
    expect(await refusal(runSystemCommand([id, "--input-stdin"], f.output, Object.assign(stdin(valid), { isTTY: true })))).toMatchObject(invalid);
    for (const input of ["", "{", "[]", '{"registrationId":"other","registrationId":"reg","worktreePath":"/tree","cache":"next"}', { ...valid, cache: "node_modules" },
      { ...valid, worktreePath: "tree" }, ...["claimId", "sessionId", "projectId", "token", "idempotencyKey"].map(name => ({ ...valid, [name]: "x" }))]) {
      expect(await refusal(f.run(id, input)), JSON.stringify(input)).toMatchObject(invalid);
    }
    expect(seen).toEqual([]); expect(request).not.toHaveBeenCalled(); expect(f.lines).toEqual([]);
  });

  it("bounds standard input at 256 KiB for worktree lists and Godot Web configurations and 16 KiB otherwise", async () => {
    for (const id of ids) {
      const limit = id === "storage.read" || id === "godot_web.configure" ? 256 * 1024 : 16 * 1024;
      let chunks = 0;
      const endless = Object.assign((async function* () { for (;;) { chunks++; yield Buffer.alloc(1024, 0x20); } })(), { destroy: vi.fn() });
      expect(await refusal(parseSystemCommand([id, "--input-stdin"], endless)), id)
        .toMatchObject({ category: "payload_too_large", reason: "request_too_large", effect: systemWrite(id) ? "not_started" : null });
      expect(chunks, id).toBe(limit / 1024 + 1);
    }
  });
});

describe("system on the private operator socket", () => {
  it("sends every operation once to its own path with the exact input, the key and the saved session, and prints the DTO", async () => {
    const f = fixture(), seen = await answerAll(f);
    saveOperatorSession(f.paths.stateDirectory, SESSION);
    for (const id of ids) {
      const hasKey = keyed.includes(id);
      await f.run(id, cases[id].input, ...(hasKey ? ["--idempotency-key", KEY] : []));
      const { path, body, headers } = seen.at(-1)!;
      expect({ path, body }, id).toEqual({ path: `/api/operations/${id}`, body: cases[id].input });
      expect(headers["idempotency-key"], id).toBe(hasKey ? KEY : undefined);
      expect(headers["coordination-session"], id).toBe(SESSION.secret);
      expect(headers.authorization, id).toBeUndefined();
      expect(JSON.parse(f.lines.at(-1)!), id).toEqual(cases[id].answer);
    }
    expect(seen).toHaveLength(12);
    expect(f.lines.join()).not.toContain(SECRET_HEX);
  });

  it("needs no saved session", async () => {
    const f = fixture(), seen = await answerAll(f);
    for (const id of ids) await f.run(id, cases[id].input);
    expect(seen.map(({ path, headers }) => [path, headers["coordination-session"]])).toEqual(ids.map(id => [`/api/operations/${id}`, undefined]));
  });

  const wrong = ids.flatMap(id => cases[id].wrong.map(([name, answer]): [SystemOperationId, string, object] => [id, name, answer]));
  it.each(wrong)("%s refuses a valid answer for %s", async (id, _name, answer) => {
    // The fixture must be a DTO the contract accepts, or the target check is not what refuses it.
    expect(() => decodeSystemResult(id, answer)).not.toThrow();
    const f = fixture();
    await controller(f, () => ({ body: answer }));
    expect(await refusal(f.run(id, cases[id].input))).toMatchObject(systemWrite(id)
      ? { category: "outcome_unknown", reason: "admin_outcome_unknown", effect: "unknown" } : { reason: "admin_invalid_response", effect: null });
    expect(f.lines).toEqual([]);
  });

  it("passes a typed refusal through and reports a lost write as unknown, never repeating either", async () => {
    const f = fixture(), error = { category: "conflict", status: 409, reason: "tests_pending", retry: "none", effect: "not_started" };
    const seen = await controller(f, ({ path }) => path.endsWith("cache_delete") ? { status: 409, body: { error } } : null);
    expect(await refusal(f.run("storage.cache_delete", cases["storage.cache_delete"].input))).toEqual(error);
    expect(await refusal(f.run("godot_web.rebuild", { registrationId: "reg" }))).toMatchObject({ category: "outcome_unknown", reason: "admin_outcome_unknown", effect: "unknown" });
    expect(seen).toHaveLength(2); expect(f.lines).toEqual([]);
  });

  it("waits a minute longer for a cache deletion only", async () => {
    const f = fixture(); await answerAll(f);
    const request = vi.spyOn(adminSocket, "requestAdminSocket");
    for (const id of ids) {
      await f.run(id, cases[id].input);
      expect(request.mock.lastCall![2], id).toBe(id === "storage.cache_delete" ? 75_000 : 15_000);
    }
  });

  it("without a controller refuses every operation, and opens no database and leaves no lock", async () => {
    const f = fixture(false);
    for (const id of ids) {
      expect(await refusal(f.run(id, cases[id].input)), id).toMatchObject({ category: "unavailable", reason: "controller_unavailable", effect: systemWrite(id) ? "not_started" : null });
      expect(existsSync(f.paths.databasePath), id).toBe(false);
      expect(existsSync(f.paths.controllerLockPath), id).toBe(false);
    }
  });
});

it("names exactly the five writes", () => {
  expect(ids.filter(systemWrite).sort()).toEqual([...systemMutationIds].sort());
  expect([...systemMutationIds].sort()).toEqual([...keyed, "capacity.set"].sort());
});

describe("the capacity of service status", () => {
  it("reads the detail over the socket without a credential or a saved session", async () => {
    const f = fixture();
    saveOperatorSession(f.paths.stateDirectory, SESSION);
    const answer = { ...capacity, used: 1, available: 1, holders: [{ registrationId: "reg", registrationName: "App", phase: "running" }], holdersTruncated: false };
    const seen = await controller(f, () => ({ body: answer }));
    expect(await readServerCapacity(f.paths)).toEqual(answer);
    expect(seen.map(({ path, body }) => ({ path, body }))).toEqual([{ path: "/api/operations/capacity.detail_read", body: {} }]);
    expect(seen[0].headers).not.toHaveProperty("authorization");
    expect(seen[0].headers).not.toHaveProperty("coordination-session");
  });

  it("refuses without a reachable controller", async () => {
    expect(await refusal(readServerCapacity(fixture(false).paths))).toMatchObject({ category: "unavailable", reason: "admin_socket_missing" });
  });
});

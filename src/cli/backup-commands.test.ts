// test-tier: heavy (child processes)
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as adminSocket from "../server/admin-socket";
import { acquireControllerLock } from "../server/controller-lock";
import { resolveAppPaths } from "../server/paths";
import { SqliteStateStore } from "../server/sqlite-store";
import { BACKUP_VERIFICATION_EXTENSION_MS } from "../server/transports/runtime-limits";
import { backupMutationIds, type BackupOperationId } from "../shared/contracts/backup-operations";
import { decodeBackupResult } from "../shared/contracts/backup-results";
import { backupWrite, parseBackupCommand, runBackupCommand } from "./backup-commands";
import { saveOperatorSession } from "./coordination-file";

const KEY = "nightly-1", AT = "2026-12-24T10:00:00.000Z", CONFIRM = "replace-entire-installation";
const COPY = "backup-0c4ed01e-0000-4000-8000-000000000001", OTHER_COPY = "backup-0c4ed01e-0000-4000-8000-000000000002";
const REQUEST = "e8ec0000-0000-4000-8000-000000000001", OTHER_REQUEST = "e8ec0000-0000-4000-8000-000000000002";
const DIGEST = "d".repeat(64), UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SESSION_ID = "11111111-2222-4333-8444-555555555555", SECRET_HEX = "0123456789abcdef".repeat(4);
const SESSION = Object.freeze({ sessionId: SESSION_ID, secret: `wcs_${SESSION_ID}_${SECRET_HEX}`, installationId: "c".repeat(64), mode: "token" as const, policyGeneration: 3 });

const job = { operationId: REQUEST, backupId: COPY, state: "queued", createdAt: AT, finishedAt: null, error: null };
const restore = { operationId: REQUEST, backupId: COPY, state: "requested", createdAt: AT };
const copy = { id: COPY, createdAt: AT, sizeBytes: 10, compatibility: "supported", verification: "verified", protected: false };
const preview = { backup: copy, scope: "entire-installation", applicationVersion: "0.2.0", schemaVersion: 62, attachments: 0, invalidatesCredentials: true, stopsManagedProcessesAndTests: true, needsOperatorOnHost: true };
const overview = {
  policy: { destinations: [{ id: "default" }], intervalSeconds: null, retainCount: 1, retainDays: 1, maxBytes: 1, timeoutSeconds: 1, queueLimit: 1, networkActions: [] },
  schedule: { nextAt: null, lastOperation: null, error: null, retention: "idle" }, copies: [copy], operations: [],
};
const remote = { enabled: false, pending: 0, error: null, lastConfirmed: null, recovery: "not-measured", destinationId: null, rebindGeneration: 0, archives: [], transfers: [] };
const transfer = { backupId: COPY, state: "pending", retryGeneration: 2 };

interface Case { args: string[]; operation: Exclude<BackupOperationId, "backup.monitor" | "backup.remote_rebind">; input: object; answer: object; wrong: Array<[string, object]>; long?: true }
/** Every command of the help that a running controller serves: its request, its answer, and valid answers to some other request. */
const cases: Case[] = [
  { args: ["overview"], operation: "backup.overview", input: {}, answer: overview, wrong: [] },
  { args: ["preview", COPY], operation: "backup.preview", input: { backupId: COPY }, answer: preview, wrong: [["another copy", { ...preview, backup: { ...copy, id: OTHER_COPY } }]], long: true },
  { args: ["status", REQUEST], operation: "backup.status", input: { operationId: REQUEST }, answer: { kind: "create", ...job }, wrong: [["another request", { kind: "create", ...job, operationId: OTHER_REQUEST }]] },
  { args: ["status", "--idempotency-key", KEY, "--request", "restore"], operation: "backup.status", input: { idempotencyKey: KEY, request: "restore" }, answer: { kind: "restore", ...restore }, wrong: [["the other kind", { kind: "create", ...job }]] },
  { args: ["remote", "status"], operation: "backup.remote_status", input: {}, answer: remote, wrong: [] },
  { args: ["create"], operation: "backup.create", input: {}, answer: job, wrong: [] },
  { args: ["restore", COPY, "--confirm", CONFIRM], operation: "backup.restore", input: { backupId: COPY, confirmation: CONFIRM }, answer: restore, wrong: [["another copy", { ...restore, backupId: OTHER_COPY }], ["a copy named by its path", { ...restore, backupId: null }]], long: true },
  { args: ["remote", "reupload", COPY], operation: "backup.remote_reupload", input: { backupId: COPY }, answer: transfer, wrong: [["another copy", { ...transfer, backupId: OTHER_COPY }]] },
  { args: ["remote", "retry", COPY, "--generation", "2"], operation: "backup.remote_retry", input: { backupId: COPY, generation: 2 }, answer: transfer, wrong: [["another copy", { ...transfer, backupId: OTHER_COPY }]] },
];
const writes = (operation: string) => (backupMutationIds as readonly string[]).includes(operation);
const REBIND = ["remote", "rebind", "--from", DIGEST, "--target-config", "/FAKE_CONFIG", "--generation", "1"];

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); });

function fixture(online = true) {
  const root = mkdtempSync(join(tmpdir(), "cli-backup-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolveAppPaths(join(root, "data"), join(root, "state"));
  if (online) {
    const lock = acquireControllerLock(paths.controllerLockPath);
    cleanup.push(() => lock.release());
    mkdirSync(paths.stateDirectory, { recursive: true, mode: 0o700 }); chmodSync(paths.stateDirectory, 0o700);
  }
  const lines: string[] = [], notes: string[] = [];
  const directories = ["--data-dir", paths.dataDirectory, "--state-dir", paths.stateDirectory];
  const run = (args: readonly string[]) => runBackupCommand([...args, ...directories], { write(line) { lines.push(line); }, reportError() {} }, line => { notes.push(line); });
  return { root, paths, lines, notes, directories, run };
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
  await new Promise<void>(done => server.listen(f.paths.adminSocketPath, done));
  chmodSync(f.paths.adminSocketPath, 0o600);
  cleanup.push(() => { server.closeAllConnections(); return new Promise<void>(done => server.close(() => done())); });
  return seen;
}
/** The refusal's public error. No refusal of this command may repeat an argument, a path or the session secret. */
async function refusal(promise: Promise<unknown>) {
  const error = await promise.then(() => { throw new Error("expected a refusal"); }, (cause: unknown) => cause as Error & { error?: unknown });
  const text = `${JSON.stringify(error.error)}${error.message}`;
  expect(text).not.toContain(SECRET_HEX); expect(text).not.toContain("FAKE_"); expect(text).not.toContain(tmpdir());
  return error.error;
}
const parsed = (args: string[]) => { try { return parseBackupCommand(args); } catch (error) { return (error as { error: unknown }).error; } };

describe("backup arguments", () => {
  it("maps every command of the help to one operation and its exact input", () => {
    for (const { args, operation, input, answer } of cases) {
      expect(parsed(args), args.join(" ")).toMatchObject({ request: { operation, input } });
      expect(backupWrite(args), args.join(" ")).toBe(writes(operation));
      expect(decodeBackupResult(operation, answer), args.join(" ")).toEqual(answer);
    }
    expect(parsed(REBIND)).toMatchObject({ request: { operation: "backup.remote_rebind", input: { from: DIGEST, targetConfigPath: "/FAKE_CONFIG", generation: 1 } } });
    expect(backupWrite(REBIND)).toBe(true);
  });

  it("resolves a relative directory where the operator typed it", () => {
    expect(parsed(["create", "copies/today"])).toMatchObject({ request: { input: { path: resolve("copies/today") } } });
    expect(parsed(["restore", "./copies/today", "--confirm", CONFIRM])).toMatchObject({ request: { input: { path: resolve("copies/today"), confirmation: CONFIRM } } });
    expect(parsed(["restore", COPY, "--confirm", CONFIRM])).toMatchObject({ request: { input: { backupId: COPY } } });
  });

  it("refuses unknown commands, foreign flags, surplus values and incomplete input before any path is opened", async () => {
    const invalid = (args: string[]) => ({ category: "invalid_request", reason: "invalid_backup_input", effect: backupWrite(args) ? "not_started" : null });
    const f = fixture(false), request = vi.spyOn(adminSocket, "requestAdminSocket");
    for (const args of [
      [], ["now"], ["list"], ["user-cleanup"], ["__proto__"], ["constructor"], ["remote"], ["remote", "delete"], ["--confirm", CONFIRM],
      ["overview", "extra"], ["overview", "--idempotency-key", KEY], ["preview"], ["preview", "FAKE_COPY"], ["preview", COPY, "--idempotency-key", KEY],
      ["status"], ["status", "FAKE_REQUEST"], ["status", REQUEST, "--idempotency-key", KEY, "--request", "create"], ["status", "--idempotency-key", KEY], ["status", "--request", "create"], ["status", "--idempotency-key", KEY, "--request", "preview"],
      ["create", "/FAKE_A", "/FAKE_B"], ["create", "--confirm", CONFIRM], ["create", "--idempotency-key"], ["create", "--idempotency-key", "FAKE KEY"], ["create", "--idempotency-key", "x".repeat(129)], ["create", "--idempotency-key", KEY, "--idempotency-key", KEY],
      ["restore"], ["restore", COPY], ["restore", COPY, "--confirm", "FAKE_YES"], ["restore", "--confirm", CONFIRM],
      ["remote", "status", COPY], ["remote", "reupload"], ["remote", "retry", COPY], ["remote", "retry", COPY, "--generation", "0"], ["remote", "retry", COPY, "--generation", "2e1"], ["remote", "retry", COPY, "--generation", "99999999999999999"],
      ["remote", "rebind", "--from", DIGEST, "--generation", "1"], ["remote", "rebind", "--from", "FAKE_ADDRESS", "--target-config", "/FAKE_CONFIG", "--generation", "1"], [...REBIND, "--idempotency-key", KEY],
    ]) expect(await refusal(f.run(args)), args.join(" ")).toMatchObject(invalid(args));
    expect(request).not.toHaveBeenCalled(); expect(existsSync(f.paths.dataDirectory)).toBe(false); expect(existsSync(f.paths.stateDirectory)).toBe(false);
    expect([...f.lines, ...f.notes]).toEqual([]);
  });
});

describe("backup on the private operator socket", () => {
  it("sends every command once to its own operation, without the saved session, and prints the DTO", async () => {
    const f = fixture(), seen = await controller(f, ({ path, body }) => ({ body: cases.find(entry => path === `/api/operations/${entry.operation}` && JSON.stringify(entry.input) === JSON.stringify(body))!.answer }));
    saveOperatorSession(f.paths.stateDirectory, SESSION);
    for (const { args, operation, input, answer } of cases) {
      const name = args.join(" "), keyed = writes(operation) ? ["--idempotency-key", KEY] : [];
      await f.run([...args, ...keyed]);
      const { path, body, headers } = seen.at(-1)!;
      expect({ path, body }, name).toEqual({ path: `/api/operations/${operation}`, body: input });
      expect(headers["idempotency-key"], name).toBe(writes(operation) ? KEY : undefined);
      // The operator needs no session, so a stale one cannot keep it from its backups.
      expect(headers["coordination-session"], name).toBeUndefined(); expect(headers.authorization, name).toBeUndefined();
      expect(JSON.parse(f.lines.at(-1)!), name).toEqual(answer);
    }
    expect(seen).toHaveLength(cases.length); expect(f.lines).toHaveLength(cases.length); expect(f.notes).toEqual([]);
  });

  it("makes a key for a copy and a restore and names it beside the output, before the request leaves", async () => {
    const f = fixture(), before: number[] = [];
    const seen = await controller(f, ({ path }) => { before.push(f.notes.length); return { body: path.endsWith("restore") ? restore : path.endsWith("create") ? job : transfer }; });
    await f.run(["create"]); await f.run(["restore", COPY, "--confirm", CONFIRM]);
    const keys = seen.map(({ headers }) => String(headers["idempotency-key"]));
    for (const key of keys) expect(key).toMatch(UUID);
    expect(new Set(keys).size).toBe(2);
    expect(f.notes).toEqual(keys.map(key => `Idempotency key: ${key}`)); expect(before).toEqual([1, 2]);
    for (const key of keys) expect(f.lines.join()).not.toContain(key);
    // The remote writes repeat safely by their target or generation.
    await f.run(["remote", "reupload", COPY]);
    expect(seen.at(-1)!.headers["idempotency-key"]).toBeUndefined(); expect(f.notes).toHaveLength(2);
  });

  it("gives a check of a whole copy the time the controller allows it, and the others the ordinary deadline", async () => {
    const f = fixture(), request = vi.spyOn(adminSocket, "requestAdminSocket").mockRejectedValue(Object.assign(new Error("FAKE"), { code: "ENOENT" }));
    for (const { args, long } of cases) {
      expect(await refusal(f.run(args)), args.join(" ")).toMatchObject({ category: "unavailable", reason: "admin_socket_missing" });
      expect(request.mock.lastCall![2], args.join(" ")).toBe(15_000 + (long ? BACKUP_VERIFICATION_EXTENSION_MS : 0));
    }
  });

  it("offers the host path of the operator to the controller, which alone decides on it", async () => {
    const f = fixture(), error = { category: "conflict", status: 409, reason: "backup_offline_required", retry: "none", effect: "not_started" };
    const seen = await controller(f, ({ path }) => path.endsWith("restore") ? { status: 409, body: { error } } : { body: job });
    await f.run(["create", "/FAKE_COPIES", "--idempotency-key", KEY]);
    expect(await refusal(f.run(["restore", "/FAKE_COPIES", "--confirm", CONFIRM]))).toEqual(error);
    expect(seen.map(({ body }) => body)).toEqual([{ path: "/FAKE_COPIES" }, { path: "/FAKE_COPIES", confirmation: CONFIRM }]);
  });

  const wrong = cases.flatMap(entry => entry.wrong.map(([name, answer]): [string, string, Case, object] => [entry.args.join(" "), name, entry, answer]));
  it.each(wrong)("%s refuses a valid answer about %s", async (_args, _name, { args, operation }, answer) => {
    // The fixture must be a DTO the contract accepts, or the target check is not what refuses it.
    expect(() => decodeBackupResult(operation, answer)).not.toThrow();
    const f = fixture();
    await controller(f, () => ({ body: answer }));
    expect(await refusal(f.run(args))).toMatchObject(writes(operation) ? { category: "outcome_unknown", reason: "admin_outcome_unknown", effect: "unknown" } : { reason: "admin_invalid_response", effect: null });
    expect(f.lines).toEqual([]);
  });

  it("reports a lost answer as unknown and falls back to nothing while a controller holds the lock", async () => {
    const f = fixture(), seen = await controller(f, () => null);
    const directory = join(f.root, "copy");
    for (const args of [["create", directory], ["restore", COPY, "--confirm", CONFIRM], ["remote", "reupload", COPY]]) {
      expect(await refusal(f.run(args)), args[0]).toMatchObject({ category: "outcome_unknown", reason: "admin_outcome_unknown", effect: "unknown" });
    }
    expect(seen).toHaveLength(3); expect(f.lines).toEqual([]);
    expect(existsSync(directory)).toBe(false); expect(existsSync(f.paths.databasePath)).toBe(false);
  });

  it("without a listening socket refuses, also offline-capable commands, and sends a rebind nowhere", async () => {
    const f = fixture(), directory = join(f.root, "copy"), request = vi.spyOn(adminSocket, "requestAdminSocket");
    expect(await refusal(f.run(REBIND))).toMatchObject({ category: "conflict", reason: "backup_offline_required", effect: "not_started" });
    expect(request).not.toHaveBeenCalled();
    for (const args of [["create", directory], ["restore", directory, "--confirm", CONFIRM]]) expect(await refusal(f.run(args)), args[0]).toMatchObject({ category: "unavailable", reason: "admin_socket_missing", effect: "not_started" });
    expect(existsSync(directory)).toBe(false); expect(existsSync(f.paths.databasePath)).toBe(false);
  });
});

describe("backup with a stopped controller", () => {
  it("refuses the commands of a running controller and opens nothing", async () => {
    const f = fixture(false);
    for (const { args, operation } of cases) {
      if (operation === "backup.create" || operation === "backup.restore") continue;
      expect(await refusal(f.run(args)), args.join(" ")).toMatchObject({ category: "unavailable", reason: "controller_unavailable", effect: writes(operation) ? "not_started" : null });
    }
    // Only the running controller knows its --backup-dir.
    for (const args of [["create"], ["restore", COPY, "--confirm", CONFIRM]]) expect(await refusal(f.run(args)), args[0]).toMatchObject({ category: "conflict", reason: "backup_destination_not_configured", effect: "not_started" });
    expect(existsSync(f.paths.databasePath)).toBe(false); expect(existsSync(f.paths.controllerLockPath)).toBe(false);
  });

  it("creates a copy, restores it and repeats the restore under its key", async () => {
    const f = fixture(false), directory = join(f.root, "copy");
    new SqliteStateStore(f.paths.databasePath).close();
    await f.run(["create", directory]);
    expect(decodeBackupResult("backup.create", JSON.parse(f.lines[0]!))).toMatchObject({ state: "succeeded", error: null });
    expect(readdirSync(directory).length).toBeGreaterThan(0);
    const args = ["restore", directory, "--confirm", CONFIRM, "--idempotency-key", KEY];
    await f.run(args); await f.run(args);
    expect(decodeBackupResult("backup.restore", JSON.parse(f.lines[1]!))).toMatchObject({ state: "verified", backupId: null });
    expect(JSON.parse(f.lines[2]!)).toEqual(JSON.parse(f.lines[1]!));
    expect(f.notes).toEqual([expect.stringMatching(/^Idempotency key: [0-9a-f-]{36}$/)]);
    expect(f.lines.join()).not.toContain(f.root);
    expect(existsSync(f.paths.controllerLockPath)).toBe(false);
  });
});

it("reports a copy that was not made as a failure of the command (D3-11)", async () => {
  const f = fixture(false), file = join(f.root, "file"), directory = join(file, "copy");
  mkdirSync(f.paths.dataDirectory, { recursive: true, mode: 0o700 });
  new SqliteStateStore(f.paths.databasePath).close();
  // No directory can be made inside a file.
  writeFileSync(file, "FAKE_FILE");
  expect(await refusal(f.run(["create", directory]))).toMatchObject({ category: "unavailable", reason: "backup_failed" });
  expect(f.lines).toEqual([]); expect(existsSync(directory)).toBe(false);
});

describe("backup as a process", () => {
  const cli = (f: Fixture, args: string[]) => new Promise<{ code: number; stdout: string; stderr: string }>(done => {
    execFile(process.execPath, ["--import", "tsx", resolve(import.meta.dirname, "index.ts"), "backup", ...args, ...f.directories], { env: { ...process.env, HOME: f.root }, timeout: 30_000 },
      (error, stdout, stderr) => { done({ code: error ? Number(error.code ?? -1) : 0, stdout, stderr }); });
  });

  it("prints JSON alone on standard output, the key and refusals on standard error, and exits with 1 for a refusal", async () => {
    const f = fixture(), seen = await controller(f, ({ path }) => path.endsWith("create") ? { body: job } : { status: 404, body: { error: { category: "not_found", status: 404, reason: "backup_not_found", retry: "none", effect: null } } });
    const created = await cli(f, ["create"]);
    expect({ code: created.code, value: JSON.parse(created.stdout) as unknown }).toEqual({ code: 0, value: job });
    expect(created.stderr).toBe(`Idempotency key: ${String(seen[0]!.headers["idempotency-key"])}\n`);
    const missing = await cli(f, ["status", REQUEST]);
    expect({ code: missing.code, stdout: missing.stdout }).toEqual({ code: 1, stdout: "" });
    expect(JSON.parse(missing.stderr)).toMatchObject({ error: { reason: "backup_not_found" } });
  }, 60_000);

  it("refuses a retired command with its fixed text, before any path is opened", async () => {
    const f = fixture(false), retired = await cli(f, ["now", "--idempotency-key", KEY]);
    expect(retired.code).toBe(1); expect(retired.stdout).toBe("");
    expect(retired.stderr).toContain("backup now was removed. Use: backup create"); expect(retired.stderr).not.toContain(f.root);
    expect(existsSync(f.paths.dataDirectory)).toBe(false); expect(existsSync(f.paths.stateDirectory)).toBe(false);
  }, 60_000);
});

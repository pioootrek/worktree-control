import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as adminSocket from "../server/admin-socket";
import { acquireControllerLock } from "../server/controller-lock";
import { resolveAppPaths } from "../server/paths";
import { userBackupMutationIds, userBackupOperationIds, type UserBackupOperationId } from "../shared/contracts/user-backup-operations";
import { decodeUserBackupResult } from "../shared/contracts/user-backup-results";
import { saveOperatorSession } from "./coordination-file";
import { parseUserBackupCommand, runUserBackupCommand, userBackupWrite } from "./user-backup-commands";

const KEY = "retry-1", AT = "2026-12-24T10:00:00.000Z", CONTENT = "FAKE_DISCUSSION_CONTENT";
const SESSION_ID = "11111111-2222-4333-8444-555555555555", SECRET_HEX = "0123456789abcdef".repeat(4);
const SESSION = Object.freeze({ sessionId: SESSION_ID, secret: `wcs_${SESSION_ID}_${SECRET_HEX}`, installationId: "c".repeat(64), mode: "token" as const, policyGeneration: 3 });
const SCHEDULE = "22222222-0000-4000-8000-000000000001", EXECUTION = "33333333-0000-4000-8000-000000000001", OTHER = "99999999-0000-4000-8000-000000000001";

const settings = { projectId: "project-a", scope: "knowledge-discussions", targetId: "local", enabled: true, intervalSeconds: 3600, retainCount: 2, retainDays: 30 };
const result = { executionId: EXECUTION, scheduleId: SCHEDULE, projectId: "project-a", version: 1, dueAt: AT, finishedAt: AT, state: "succeeded", reason: null, available: true };
const recoverable = { executionId: EXECUTION, state: "succeeded", recoveryState: "publication", dueAt: AT, finishedAt: AT };
const artifact = { executionId: EXECUTION, scheduleId: SCHEDULE, projectId: "project-a", scope: "knowledge-discussions", version: 1, dueAt: AT,
  data: { project: { id: "project-a", name: "Alpha" }, threads: [{ id: "thread", title: CONTENT, body: CONTENT, revision: 1, createdAt: AT, updatedAt: AT }], replies: [] } };
const overview = {
  policy: { enabled: true, minIntervalSeconds: 60, maxSchedules: 4, maxBytes: 1, timeoutSeconds: 30, queueLimit: 2, retainCount: 10, retainDays: 30 },
  projects: [{ projectId: "project-a", name: "Alpha" }], targets: ["local"], remainingSchedules: 3, busy: false,
  schedules: [{ ...settings, scheduleId: SCHEDULE, version: 1, owner: { kind: "operator" }, own: true, nextAt: AT, suspended: null, reason: null, retention: "idle", lastResult: result }],
};
const saved = { scheduleId: SCHEDULE, projectId: "project-a", version: 2 };
const preview = { ...recoverable, bytes: 10, staging: false, eligible: true, confirmation: "a".repeat(64) };

interface Case { input: Record<string, unknown>; answer: object; wrong: Array<[string, object]> }
/** Per operation: a request, its answer, and valid answers of the same operation to some other request. */
const cases: Record<UserBackupOperationId, Case> = {
  "user_backup.overview": { input: {}, answer: overview, wrong: [] },
  "user_backup.save": { input: { ...settings, scheduleId: SCHEDULE, expectedVersion: 1 }, answer: saved, wrong: [["another schedule", { ...saved, scheduleId: OTHER }], ["another project", { ...saved, projectId: "project-b" }]] },
  "user_backup.status": { input: { scheduleId: SCHEDULE, limit: 5 }, answer: { results: [result], nextCursor: null }, wrong: [["another schedule", { results: [{ ...result, scheduleId: OTHER }], nextCursor: null }]] },
  "user_backup.artifact": { input: { executionId: EXECUTION }, answer: artifact, wrong: [["another export", { ...artifact, executionId: OTHER }]] },
  "user_export.recovery_list": { input: {}, answer: { items: [{ ...recoverable, bytes: 10 }], nextCursor: null }, wrong: [] },
  "user_export.recovery_preview": { input: { executionId: EXECUTION }, answer: preview, wrong: [["another export", { ...preview, executionId: OTHER }]] },
  "user_export.recovery_cleanup": { input: { executionId: EXECUTION, confirmation: "a".repeat(64) }, answer: { executionId: EXECUTION, bytes: 10 }, wrong: [["another export", { executionId: OTHER, bytes: 10 }]] },
};
const ids = userBackupOperationIds;

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); });

const stdin = (input: unknown) => (async function* () { yield typeof input === "string" ? input : JSON.stringify(input); })();
function fixture(online = true) {
  const root = mkdtempSync(join(tmpdir(), "cli-user-backup-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolveAppPaths(join(root, "data"), join(root, "state"));
  if (online) {
    const lock = acquireControllerLock(paths.controllerLockPath);
    cleanup.push(() => lock.release());
    mkdirSync(paths.stateDirectory, { recursive: true, mode: 0o700 }); chmodSync(paths.stateDirectory, 0o700);
  }
  const lines: string[] = [];
  const output = { write(line: string) { lines.push(line); }, reportError() {} };
  const run = (operation: string, input: unknown, ...flags: string[]) => runUserBackupCommand([operation, "--input-stdin", ...flags,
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
const answerAll = (f: Fixture) => controller(f, ({ path }) => ({ body: cases[path.slice("/api/operations/".length) as UserBackupOperationId].answer }));
/** The refusal's public error. No refusal of this command may repeat content or the session secret. */
async function refusal(promise: Promise<unknown>) {
  const error = await promise.then(() => { throw new Error("expected a refusal"); }, (cause: unknown) => cause as Error & { error?: unknown });
  const text = `${JSON.stringify(error.error)}${error.message}${error.stack}`;
  expect(text).not.toContain(SECRET_HEX); expect(text).not.toContain("FAKE_");
  return error.error;
}

describe("user-backup arguments and bounded input", () => {
  it("takes exactly the seven operation IDs, as given, and has no alias", async () => {
    expect(Object.keys(cases)).toEqual([...ids]);
    for (const id of ids) {
      expect(await parseUserBackupCommand([id, "--input-stdin"], stdin(cases[id].input)), id).toMatchObject({ operation: id, input: cases[id].input, key: undefined });
      expect(decodeUserBackupResult(id, cases[id].answer), id).toEqual(cases[id].answer);
    }
    const f = fixture(false);
    // The actions of the retired `backup user-cleanup` and other commands' operations are no operation here.
    for (const args of [[], ["list"], ["preview", EXECUTION], ["cleanup", EXECUTION, "a".repeat(64)], ["user_backup.delete", "--input-stdin"], ["vault.list", "--input-stdin"], ["__proto__", "--input-stdin"]]) {
      expect(await refusal(runUserBackupCommand(args, f.output, stdin({}))), args.join(" ")).toMatchObject({ category: "invalid_request", reason: "invalid_user_backup_input", effect: null });
    }
    expect(existsSync(f.paths.dataDirectory)).toBe(false);
  });

  it("accepts a key only for the two writes", async () => {
    expect(ids.filter(userBackupWrite)).toEqual([...userBackupMutationIds]);
    for (const id of ids) {
      const parse = (key: string) => parseUserBackupCommand([id, "--input-stdin", "--idempotency-key", key], stdin(cases[id].input));
      if (userBackupWrite(id)) {
        for (const key of ["k", "A._:-9", "x".repeat(128)]) expect((await parse(key)).key, id).toBe(key);
        for (const key of ["", "x".repeat(129), "with space", "--data-dir"]) expect(await refusal(parse(key)), `${id} ${key}`).toMatchObject({ reason: "invalid_user_backup_input", effect: "not_started" });
      } else expect(await refusal(parse(KEY)), id).toMatchObject({ category: "invalid_request", reason: "invalid_user_backup_input", effect: null });
    }
  });

  it("refuses literal JSON, a terminal, malformed JSON, foreign fields and inexact IDs before any lock or socket", async () => {
    const f = fixture(), seen = await answerAll(f), request = vi.spyOn(adminSocket, "requestAdminSocket");
    const id = "user_backup.save", valid = cases[id].input, invalid = { category: "invalid_request", reason: "invalid_user_backup_input", effect: "not_started" };
    for (const args of [[id], [id, "--input-stdin", "--json", JSON.stringify(valid)], [id, "--input-stdin", "--input-stdin"], [id, "--input-stdin", SCHEDULE]]) {
      expect(await refusal(runUserBackupCommand(args, f.output, stdin(valid))), args.length.toString()).toMatchObject(invalid);
    }
    expect(await refusal(runUserBackupCommand([id, "--input-stdin"], f.output, Object.assign(stdin(valid), { isTTY: true })))).toMatchObject(invalid);
    for (const input of ["", "{", "[]", { ...valid, scheduleId: undefined }, { ...valid, expectedVersion: 0 }, { ...valid, scheduleId: "schedule" }, { ...valid, targetId: "/FAKE_PATH" },
      ...["owner", "ownerId", "directory", "token", "idempotencyKey"].map(name => ({ ...valid, [name]: "FAKE_VALUE" }))]) {
      expect(await refusal(f.run(id, input))).toMatchObject(invalid);
    }
    // A cleanup names one export and the confirmation of its preview, both complete.
    for (const input of [{}, { executionId: EXECUTION }, { executionId: "execution-id", confirmation: "a".repeat(64) }, { executionId: EXECUTION, confirmation: "a".repeat(63) },
      { executionId: EXECUTION, confirmation: "a".repeat(64), directory: "/FAKE_PATH" }]) {
      expect(await refusal(f.run("user_export.recovery_cleanup", input))).toMatchObject(invalid);
    }
    expect(seen).toEqual([]); expect(request).not.toHaveBeenCalled(); expect(f.lines).toEqual([]);
  });

  it("bounds standard input at 16 KiB", async () => {
    for (const id of ids) {
      let chunks = 0;
      const endless = Object.assign((async function* () { for (;;) { chunks++; yield Buffer.alloc(1024, 0x20); } })(), { destroy: vi.fn() });
      expect(await refusal(parseUserBackupCommand([id, "--input-stdin"], endless)), id)
        .toMatchObject({ category: "payload_too_large", reason: "request_too_large", effect: userBackupWrite(id) ? "not_started" : null });
      expect(chunks, id).toBe(17);
    }
  });
});

describe("user-backup on the private operator socket", () => {
  it("sends every operation once to its own path with the exact input, the key and the saved session, and prints the DTO", async () => {
    const f = fixture(), seen = await answerAll(f);
    saveOperatorSession(f.paths.stateDirectory, SESSION);
    for (const id of ids) {
      await f.run(id, cases[id].input, ...(userBackupWrite(id) ? ["--idempotency-key", KEY] : []));
      const { path, body, headers } = seen.at(-1)!;
      expect({ path, body }, id).toEqual({ path: `/api/operations/${id}`, body: cases[id].input });
      expect(headers["idempotency-key"], id).toBe(userBackupWrite(id) ? KEY : undefined);
      expect(headers["coordination-session"], id).toBe(SESSION.secret);
      expect(headers.authorization, id).toBeUndefined();
      expect(JSON.parse(f.lines.at(-1)!), id).toEqual(cases[id].answer);
    }
    expect(seen).toHaveLength(ids.length);
    expect(f.lines.join()).not.toContain(SECRET_HEX);
    // user_backup.artifact alone prints discussion content.
    expect(f.lines.filter(line => line.includes(CONTENT))).toEqual([f.lines[ids.indexOf("user_backup.artifact")]]);
  });

  it("prints an export far above the ordinary response, and creates a schedule without an ID of its own", async () => {
    const f = fixture(), body = "x".repeat(3 * 1024 ** 2);
    const large = { ...artifact, data: { ...artifact.data, threads: [{ ...artifact.data.threads[0], body }] } };
    const seen = await controller(f, ({ path }) => ({ body: path.endsWith("artifact") ? large : { ...saved, version: 1 } }));
    await f.run("user_backup.artifact", { executionId: EXECUTION });
    expect(JSON.parse(f.lines[0]!)).toEqual(large);
    await f.run("user_backup.save", settings);
    expect(JSON.parse(f.lines[1]!)).toEqual({ scheduleId: SCHEDULE, projectId: "project-a", version: 1 });
    expect(seen.map(({ headers }) => headers["coordination-session"])).toEqual([undefined, undefined]);
  });

  const wrong = ids.flatMap(id => cases[id].wrong.map(([name, answer]): [UserBackupOperationId, string, object] => [id, name, answer]));
  it.each(wrong)("%s refuses a valid answer for %s", async (id, _name, answer) => {
    // The fixture must be a DTO the contract accepts, or the target check is not what refuses it.
    expect(() => decodeUserBackupResult(id, answer)).not.toThrow();
    const f = fixture();
    await controller(f, () => ({ body: answer }));
    expect(await refusal(f.run(id, cases[id].input))).toMatchObject(userBackupWrite(id)
      ? { category: "outcome_unknown", reason: "admin_outcome_unknown", effect: "unknown" } : { reason: "admin_invalid_response", effect: null });
    expect(f.lines).toEqual([]);
  });

  it("passes a typed refusal through and reports a lost write as unknown, never repeating either", async () => {
    const f = fixture(), error = { category: "conflict", status: 409, reason: "user_backup_changed", retry: "none", effect: "not_started" };
    const seen = await controller(f, ({ path }) => path.endsWith("user_backup.save") ? { status: 409, body: { error } } : null);
    expect(await refusal(f.run("user_backup.save", cases["user_backup.save"].input))).toEqual(error);
    expect(await refusal(f.run("user_export.recovery_cleanup", cases["user_export.recovery_cleanup"].input))).toMatchObject({ category: "outcome_unknown", reason: "admin_outcome_unknown", effect: "unknown" });
    expect(seen).toHaveLength(2); expect(f.lines).toEqual([]);
  });

  it("without a controller refuses every operation, and opens no database and leaves no lock", async () => {
    const f = fixture(false);
    for (const id of ids) {
      expect(await refusal(f.run(id, cases[id].input)), id).toMatchObject({ category: "unavailable", reason: "controller_unavailable", effect: userBackupWrite(id) ? "not_started" : null });
      expect(existsSync(f.paths.databasePath), id).toBe(false);
      expect(existsSync(f.paths.controllerLockPath), id).toBe(false);
    }
  });
});

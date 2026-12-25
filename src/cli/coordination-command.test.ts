import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  assertPrivateAdminSocket, formatCoordinationOperator, parseCoordinationOperator, requestAdminSocket,
} from "../server/admin-socket";
import { acquireControllerLock } from "../server/controller-lock";
import { OperationError, publicError } from "../server/modules/operations";
import { resolveAppPaths, type AppPaths } from "../server/paths";
import { SqliteStateStore } from "../server/sqlite-store";
import { runCoordinationCommand } from "./coordination-command";
import { runRuntimeCommand } from "./runtime-commands";
import { runConfigurationCommand } from "./configuration-commands";
import {
  OPERATOR_SESSION_FILE_NAME, OPERATOR_SESSION_GUARD_NAME, readOperatorSession, saveOperatorSession, type OperatorSessionFile,
} from "./coordination-file";
import { runProjectsCommand, runSessionDescribe } from "./session-describe";

const SESSION_ID = "11111111-2222-4333-8444-555555555555";
const OTHER_ID = "99999999-8888-4777-a666-555555555555";
/** Distinctive, so that any leak of the secret is found in output and errors. */
const SECRET_HEX = "0123456789abcdef".repeat(4);
const SECRET = `wcs_${SESSION_ID}_${SECRET_HEX}`;
const INSTALLATION = "c".repeat(64);
const OPERATOR = `${INSTALLATION}.token.3`;
const EXPIRES = "2026-12-19T10:02:00.000Z";
const RENEWED = "2026-12-19T11:00:00.000Z";
const CLOSED = "2026-12-19T10:30:00.000Z";
const KEY = "00000000-0000-4000-8000-0000000000aa";
const SAVED: OperatorSessionFile = Object.freeze({ sessionId: SESSION_ID, secret: SECRET, installationId: INSTALLATION, mode: "token", policyGeneration: 3 });

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

interface Seen { method: string | undefined; url: string | undefined; headers: string[]; body: string }
type Answer = { status: number; body: unknown; headers?: Record<string, string[]> } | "hang" | "destroy";

const headerValues = (seen: Seen, name: string) => {
  const values: string[] = [];
  for (let index = 0; index + 1 < seen.headers.length; index += 2) if (seen.headers[index]!.toLowerCase() === name.toLowerCase()) values.push(seen.headers[index + 1]!);
  return values;
};
const refusal = (category: ConstructorParameters<typeof OperationError>[0], reason: string, effect: "not_started" | "committed" | null = null) =>
  publicError(new OperationError(category, reason, effect === null ? {} : { effect }));

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "cli-coordination-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolveAppPaths(join(root, "data"), join(root, "state"));
  mkdirSync(paths.stateDirectory, { mode: 0o700 }); chmodSync(paths.stateDirectory, 0o700);
  const lines: string[] = [], errors: string[] = [];
  const output = { write(line: string) { lines.push(line); }, reportError(line: string) { errors.push(line); } };
  const run = (verb: "open" | "renew" | "close", options: Parameters<typeof runCoordinationCommand>[2] = { idempotencyKey: () => KEY, timeoutMs: 2_000 }) =>
    runCoordinationCommand([verb, "--data-dir", paths.dataDirectory, "--state-dir", paths.stateDirectory], output, options);
  return { root, paths, lines, errors, output, run };
}

/** A fake controller on the private socket: it records each request and answers as `respond` says. */
async function controller(paths: AppPaths, respond: (seen: Seen) => Answer) {
  const seen: Seen[] = [];
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => { chunks.push(chunk); });
    request.on("end", () => {
      const entry = { method: request.method, url: request.url, headers: [...request.rawHeaders], body: Buffer.concat(chunks).toString("utf8") };
      seen.push(entry);
      const answer = respond(entry);
      if (answer === "hang") return;
      if (answer === "destroy") { request.socket.destroy(); return; }
      response.setHeader("Content-Type", "application/json; charset=utf-8");
      for (const [name, values] of Object.entries(answer.headers ?? {})) response.setHeader(name, values);
      response.writeHead(answer.status);
      response.end(typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(paths.adminSocketPath, () => { server.off("error", reject); resolve(); }); });
  chmodSync(paths.adminSocketPath, 0o600);
  cleanup.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return seen;
}

const opened = { status: 200, body: { sessionId: SESSION_ID, secret: SECRET, expiresAt: EXPIRES }, headers: { "Coordination-Operator": [OPERATOR] } };

/** The rejection, checked to carry no part of the secret in its message, public error or stack. */
async function rejection(promise: Promise<unknown>): Promise<{ error: unknown }> {
  const error = await promise.then(() => { throw new Error("expected a refusal"); }, (cause: unknown) => cause);
  const text = JSON.stringify({ message: (error as Error).message, error: (error as { error?: unknown }).error, stack: (error as Error).stack });
  expect(text).not.toContain(SECRET_HEX);
  return error as { error: unknown };
}

const assertNoSecret = (f: ReturnType<typeof fixture>) => {
  expect(JSON.stringify([f.lines, f.errors])).not.toContain(SECRET_HEX);
};

describe("session open (D1c-2)", () => {
  it("sends exactly {} with a fresh key and no presentation, saves the delivered session and prints only its ID and deadline", async () => {
    const f = fixture(), seen = await controller(f.paths, () => opened);
    await f.run("open");
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: "POST", url: "/api/operations/coordination.open", body: "{}" });
    expect(headerValues(seen[0]!, "Idempotency-Key")).toEqual([KEY]);
    expect(headerValues(seen[0]!, "Coordination-Session")).toEqual([]);
    expect(headerValues(seen[0]!, "Coordination-Operator")).toEqual([]);
    expect(f.lines).toEqual([JSON.stringify({ sessionId: SESSION_ID, expiresAt: EXPIRES }, null, 2)]);
    expect(f.errors).toEqual([]);
    expect(readOperatorSession(f.paths.stateDirectory)).toEqual(SAVED);
    assertNoSecret(f);
  });

  it("generates a new random Idempotency-Key for every explicit open", async () => {
    const f = fixture(), seen = await controller(f.paths, () => opened);
    await f.run("open", { timeoutMs: 2_000 });
    unlinkSync(join(f.paths.stateDirectory, OPERATOR_SESSION_FILE_NAME));
    await f.run("open", { timeoutMs: 2_000 });
    const keys = seen.map(entry => headerValues(entry, "Idempotency-Key"));
    expect(keys.map(values => values.length)).toEqual([1, 1]);
    for (const [key] of keys) expect(key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(keys[0]![0]).not.toBe(keys[1]![0]);
  });

  it.each(["valid", "malformed", "other session"])("refuses before any request while a %s file exists, and never overwrites it", async kind => {
    const f = fixture(), seen = await controller(f.paths, () => opened), file = join(f.paths.stateDirectory, OPERATOR_SESSION_FILE_NAME);
    if (kind === "malformed") writeFileSync(file, "{\"format\":", { mode: 0o600 });
    else saveOperatorSession(f.paths.stateDirectory, kind === "valid" ? SAVED : { ...SAVED, sessionId: OTHER_ID, secret: `wcs_${OTHER_ID}_${"e".repeat(64)}` });
    const before = readFileSync(file);
    const error = await rejection(f.run("open"));
    expect(error).toMatchObject({ error: kind === "malformed"
      ? { category: "unavailable", reason: "operator_session_malformed", effect: "not_started" }
      : { category: "conflict", reason: "operator_session_exists", effect: "not_started" } });
    expect(seen).toEqual([]);
    expect(readFileSync(file).equals(before)).toBe(true);
    expect(f.lines).toEqual([]);
  });

  it("a receipt without the secret is a committed open that writes no file", async () => {
    const f = fixture(); await controller(f.paths, () => ({ status: 200, body: { sessionId: SESSION_ID } }));
    expect(await rejection(f.run("open"))).toMatchObject({ error: { category: "unavailable", reason: "coordination_secret_not_delivered", effect: "committed" } });
    expect(readOperatorSession(f.paths.stateDirectory)).toBeNull();
    expect(f.lines).toEqual([]);
  });

  it.each<[string, Answer]>([
    ["no operator header", { status: 200, body: opened.body }],
    ["a duplicate operator header", { ...opened, headers: { "Coordination-Operator": [OPERATOR, OPERATOR] } }],
    ["an unknown mode", { ...opened, headers: { "Coordination-Operator": [`${INSTALLATION}.admin.3`] } }],
    ["a noncanonical generation", { ...opened, headers: { "Coordination-Operator": [`${INSTALLATION}.token.03`] } }],
    ["an uppercase installation", { ...opened, headers: { "Coordination-Operator": [`${"C".repeat(64)}.token.3`] } }],
    ["an extra operator part", { ...opened, headers: { "Coordination-Operator": [`${OPERATOR}.1`] } }],
    ["a secret header", { ...opened, headers: { ...opened.headers, "Coordination-Session": [SECRET] } }],
    ["an extra field", { ...opened, body: { ...opened.body, owner: "operator" } }],
    ["a secret of another session", { ...opened, body: { ...opened.body, secret: `wcs_${OTHER_ID}_${SECRET_HEX}` } }],
    ["a short secret", { ...opened, body: { ...opened.body, secret: SECRET.slice(0, -1) } }],
    ["a noncanonical deadline", { ...opened, body: { ...opened.body, expiresAt: "2026-12-19T10:02:00Z" } }],
    ["an impossible deadline", { ...opened, body: { ...opened.body, expiresAt: "2026-02-30T10:02:00.000Z" } }],
    ["a receipt with an operator header", { ...opened, body: { sessionId: SESSION_ID } }],
    ["a body that is no JSON", { ...opened, body: `{"sessionId":"${SESSION_ID}","secret":"${SECRET}"` }],
    ["an oversized body", { ...opened, body: JSON.stringify({ ...opened.body, padding: "x".repeat(20_000) }) }],
    ["an untyped failure", { status: 500, body: { error: "boom" } }],
    ["a typed failure with an operator header", { status: 503, body: { error: refusal("busy", "coordination_capacity", "not_started") }, headers: { "Coordination-Operator": [OPERATOR] } }],
    ["a dropped connection", "destroy"],
    ["no answer", "hang"],
  ])("%s is an unknown outcome that writes no file and shows no secret", async (_name, answer) => {
    const f = fixture(); await controller(f.paths, () => answer);
    expect(await rejection(f.run("open", { idempotencyKey: () => KEY, timeoutMs: 300 })))
      .toMatchObject({ error: { category: "outcome_unknown", reason: "admin_outcome_unknown", retry: "inspect_first", effect: "unknown" } });
    expect(readOperatorSession(f.paths.stateDirectory)).toBeNull();
    expect(f.lines).toEqual([]);
  });

  it("a typed refusal of the controller passes through unchanged and writes no file", async () => {
    const f = fixture(), error = refusal("busy", "coordination_capacity", "not_started");
    await controller(f.paths, () => ({ status: 503, body: { error } }));
    expect(await rejection(f.run("open"))).toMatchObject({ error });
    expect(readOperatorSession(f.paths.stateDirectory)).toBeNull();
  });

  it("a file that cannot be saved after the answer is a committed open; the secret is dropped", async () => {
    const f = fixture();
    await controller(f.paths, () => { mkdirSync(join(f.paths.stateDirectory, OPERATOR_SESSION_GUARD_NAME)); return opened; });
    expect(await rejection(f.run("open"))).toMatchObject({ error: { category: "unavailable", reason: "operator_session_not_saved", effect: "committed" } });
    rmdirSync(join(f.paths.stateDirectory, OPERATOR_SESSION_GUARD_NAME));
    expect(readOperatorSession(f.paths.stateDirectory)).toBeNull();
    expect(f.lines).toEqual([]);
  });

  it("a failed standard output after the save reports the committed effect and keeps the file", async () => {
    const f = fixture(); await controller(f.paths, () => opened);
    const output = { write() { throw new Error("EPIPE"); }, reportError() {} };
    expect(await rejection(runCoordinationCommand(["open", "--data-dir", f.paths.dataDirectory, "--state-dir", f.paths.stateDirectory], output, { idempotencyKey: () => KEY })))
      .toMatchObject({ error: { category: "unavailable", reason: "output_unavailable", effect: "committed" } });
    expect(readOperatorSession(f.paths.stateDirectory)).toEqual(SAVED);
  });
});

describe("session renew and close (D1c-2)", () => {
  it("renew presents exactly one secret and one operator header, without a key, and keeps the file", async () => {
    const f = fixture(); saveOperatorSession(f.paths.stateDirectory, SAVED);
    const seen = await controller(f.paths, () => ({ status: 200, body: { sessionId: SESSION_ID, expiresAt: RENEWED } }));
    await f.run("renew");
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: "POST", url: "/api/operations/coordination.renew", body: "{}" });
    expect(headerValues(seen[0]!, "Coordination-Session")).toEqual([SECRET]);
    expect(headerValues(seen[0]!, "Coordination-Operator")).toEqual([OPERATOR]);
    expect(headerValues(seen[0]!, "Idempotency-Key")).toEqual([]);
    expect(f.lines).toEqual([JSON.stringify({ sessionId: SESSION_ID, expiresAt: RENEWED }, null, 2)]);
    expect(readOperatorSession(f.paths.stateDirectory)).toEqual(SAVED);
    assertNoSecret(f);
  });

  it("close presents the session and removes the file only after the confirmed close", async () => {
    const f = fixture(); saveOperatorSession(f.paths.stateDirectory, SAVED);
    const seen = await controller(f.paths, () => {
      // The file is still there while the controller answers.
      expect(readOperatorSession(f.paths.stateDirectory)).toEqual(SAVED);
      return { status: 200, body: { sessionId: SESSION_ID, closedAt: CLOSED } };
    });
    await f.run("close");
    expect(seen[0]).toMatchObject({ url: "/api/operations/coordination.close", body: "{}" });
    expect(headerValues(seen[0]!, "Coordination-Session")).toEqual([SECRET]);
    expect(headerValues(seen[0]!, "Coordination-Operator")).toEqual([OPERATOR]);
    expect(headerValues(seen[0]!, "Idempotency-Key")).toEqual([]);
    expect(f.lines).toEqual([JSON.stringify({ sessionId: SESSION_ID, closedAt: CLOSED }, null, 2)]);
    expect(existsSync(join(f.paths.stateDirectory, OPERATOR_SESSION_FILE_NAME))).toBe(false);
    assertNoSecret(f);
  });

  it("a confirmed close never removes a replacement saved meanwhile", async () => {
    const f = fixture(); saveOperatorSession(f.paths.stateDirectory, SAVED);
    const replacement = { ...SAVED, sessionId: OTHER_ID, secret: `wcs_${OTHER_ID}_${"e".repeat(64)}` };
    await controller(f.paths, () => {
      unlinkSync(join(f.paths.stateDirectory, OPERATOR_SESSION_FILE_NAME));
      saveOperatorSession(f.paths.stateDirectory, replacement);
      return { status: 200, body: { sessionId: SESSION_ID, closedAt: CLOSED } };
    });
    await f.run("close");
    expect(readOperatorSession(f.paths.stateDirectory)).toEqual(replacement);
  });

  it("a confirmed close whose file cannot be removed reports the committed close and keeps the file", async () => {
    const f = fixture(); saveOperatorSession(f.paths.stateDirectory, SAVED);
    await controller(f.paths, () => { mkdirSync(join(f.paths.stateDirectory, OPERATOR_SESSION_GUARD_NAME)); return { status: 200, body: { sessionId: SESSION_ID, closedAt: CLOSED } }; });
    expect(await rejection(f.run("close"))).toMatchObject({ error: { category: "unavailable", reason: "operator_session_retained", effect: "committed" } });
    rmdirSync(join(f.paths.stateDirectory, OPERATOR_SESSION_GUARD_NAME));
    expect(readOperatorSession(f.paths.stateDirectory)).toEqual(SAVED);
    expect(f.lines).toEqual([]);
  });

  it.each(["renew", "close"] as const)("%s refuses a missing file before any request", async verb => {
    const f = fixture(), seen = await controller(f.paths, () => ({ status: 200, body: {} }));
    expect(await rejection(f.run(verb))).toMatchObject({ error: { category: "not_found", reason: "operator_session_missing", effect: "not_started" } });
    expect(seen).toEqual([]);
  });

  it.each(["renew", "close"] as const)("%s refuses a malformed or unsafe file before any request and keeps it", async verb => {
    const f = fixture(), seen = await controller(f.paths, () => ({ status: 200, body: {} })), file = join(f.paths.stateDirectory, OPERATOR_SESSION_FILE_NAME);
    writeFileSync(file, `${JSON.stringify({ sessionId: SESSION_ID, secret: SECRET })}\n`, { mode: 0o600 });
    expect(await rejection(f.run(verb))).toMatchObject({ error: { reason: "operator_session_malformed", effect: "not_started" } });
    unlinkSync(file);
    saveOperatorSession(f.paths.stateDirectory, SAVED); chmodSync(file, 0o644);
    expect(await rejection(f.run(verb))).toMatchObject({ error: { reason: "operator_session_unsafe", effect: "not_started" } });
    expect(seen).toEqual([]);
    expect(existsSync(file)).toBe(true);
  });

  it.each(["renew", "close"] as const)("%s keeps the file after a typed refusal of the controller (expired, closed or another installation)", async verb => {
    const f = fixture(); saveOperatorSession(f.paths.stateDirectory, SAVED);
    const error = refusal("unauthenticated", "coordination_session_not_live");
    await controller(f.paths, () => ({ status: 401, body: { error } }));
    expect(await rejection(f.run(verb))).toMatchObject({ error });
    expect(readOperatorSession(f.paths.stateDirectory)).toEqual(SAVED);
    expect(f.lines).toEqual([]);
  });

  it.each((["renew", "close"] as const).flatMap((verb): ["renew" | "close", string, Answer][] => { const cases: [string, Answer][] = [
    ["another session ID", { status: 200, body: verb === "renew" ? { sessionId: OTHER_ID, expiresAt: RENEWED } : { sessionId: OTHER_ID, closedAt: CLOSED } }],
    ["the other verb's answer", { status: 200, body: verb === "renew" ? { sessionId: SESSION_ID, closedAt: CLOSED } : { sessionId: SESSION_ID, expiresAt: RENEWED } }],
    ["an echoed secret header", { status: 200, body: verb === "renew" ? { sessionId: SESSION_ID, expiresAt: RENEWED } : { sessionId: SESSION_ID, closedAt: CLOSED },
      headers: { "Coordination-Session": [SECRET] } }],
    ["an operator header", { status: 200, body: verb === "renew" ? { sessionId: SESSION_ID, expiresAt: RENEWED } : { sessionId: SESSION_ID, closedAt: CLOSED },
      headers: { "Coordination-Operator": [OPERATOR] } }],
    ["a secret in the answer", { status: 200, body: { sessionId: SESSION_ID, secret: SECRET, expiresAt: RENEWED } }],
    ["a malformed failure", { status: 401, body: { error: { ...refusal("unauthenticated", "coordination_session_not_live"), status: 403 } } }],
    ["a dropped connection", "destroy"],
    ["no answer", "hang"],
  ]; return cases.map(([name, answer]): ["renew" | "close", string, Answer] => [verb, name, answer]); }))("%s with %s is an unknown outcome that keeps the file", async (verb, _name, answer) => {
    const f = fixture(); saveOperatorSession(f.paths.stateDirectory, SAVED);
    await controller(f.paths, () => answer);
    expect(await rejection(f.run(verb, { timeoutMs: 300 }))).toMatchObject({ error: { category: "outcome_unknown", reason: "admin_outcome_unknown", effect: "unknown" } });
    expect(readOperatorSession(f.paths.stateDirectory)).toEqual(SAVED);
    expect(f.lines).toEqual([]);
  });
});

describe("session lifecycle without a private controller socket (D1c-2)", () => {
  it.each(["open", "renew", "close"] as const)("%s without a controller is refused, never run offline, and keeps the file", async verb => {
    const f = fixture();
    if (verb !== "open") saveOperatorSession(f.paths.stateDirectory, SAVED);
    expect(await rejection(f.run(verb))).toMatchObject({ error: { category: "unavailable", reason: "admin_socket_missing", effect: "not_started" } });
    // No lock, store or database was created: the lifecycle never runs offline.
    expect(existsSync(f.paths.controllerLockPath)).toBe(false);
    expect(existsSync(f.paths.databasePath)).toBe(false);
    expect(readOperatorSession(f.paths.stateDirectory)).toEqual(verb === "open" ? null : SAVED);
  });

  it.each(["open", "renew", "close"] as const)("%s refuses a socket open to others or a non-socket before sending anything", async verb => {
    const f = fixture(), seen = await controller(f.paths, () => opened);
    if (verb !== "open") saveOperatorSession(f.paths.stateDirectory, SAVED);
    chmodSync(f.paths.adminSocketPath, 0o666);
    expect(await rejection(f.run(verb))).toMatchObject({ error: { reason: "admin_socket_unsafe", effect: "not_started" } });
    expect(seen).toEqual([]);
    expect(readOperatorSession(f.paths.stateDirectory)).toEqual(verb === "open" ? null : SAVED);
  });

  it("a regular file in place of the socket is unsafe", () => {
    const f = fixture();
    writeFileSync(f.paths.adminSocketPath, "", { mode: 0o600 });
    expect(() => assertPrivateAdminSocket(f.paths.adminSocketPath)).toThrow(expect.objectContaining({ code: "admin_socket_unsafe" }));
    unlinkSync(f.paths.adminSocketPath);
    expect(() => assertPrivateAdminSocket(f.paths.adminSocketPath)).toThrow(expect.objectContaining({ code: "admin_socket_missing" }));
  });

  it("a state directory open to others refuses before any request", async () => {
    const f = fixture(), seen = await controller(f.paths, () => opened);
    chmodSync(f.paths.stateDirectory, 0o755);
    expect(await rejection(f.run("open"))).toMatchObject({ error: { reason: "operator_session_unsafe", effect: "not_started" } });
    expect(seen).toEqual([]);
  });

  it("an invalid presentation is refused before connecting, with no value in the error", async () => {
    const f = fixture(), seen = await controller(f.paths, () => opened);
    for (const coordination of [{ secret: `${SECRET}\r\nX-Injected: 1`, operator: SAVED }, { secret: SECRET, operator: { ...SAVED, mode: "admin" as "token" } },
      { secret: SECRET, operator: { ...SAVED, policyGeneration: -1 } }]) {
      const error = await rejection(requestAdminSocket(f.paths.adminSocketPath, {}, 1_000, 1_024,
        { path: "/api/operations/coordination.renew", coordination, decode: () => null }));
      expect(error).toMatchObject({ code: "admin_invalid_request" });
    }
    expect(seen).toEqual([]);
  });
});

describe("Coordination-Operator header (D1c-2)", () => {
  it("formats and parses only the canonical value", () => {
    expect(formatCoordinationOperator(SAVED)).toBe(OPERATOR);
    expect(parseCoordinationOperator(OPERATOR)).toEqual({ installationId: INSTALLATION, mode: "token", policyGeneration: 3 });
    expect(parseCoordinationOperator(`${INSTALLATION}.better-auth.0`)).toEqual({ installationId: INSTALLATION, mode: "better-auth", policyGeneration: 0 });
    for (const value of [`${INSTALLATION}.token.`, `${INSTALLATION}.token.+3`, `${INSTALLATION}.token.3e0`, `${INSTALLATION}.token.9007199254740993`,
      `${INSTALLATION} .token.3`, `${INSTALLATION.slice(1)}.open.3`, `${INSTALLATION}.Token.3`, "", 3]) {
      expect(parseCoordinationOperator(value), String(value)).toBeUndefined();
    }
    expect(formatCoordinationOperator({ ...SAVED, policyGeneration: 1.5 })).toBeUndefined();
  });
});

describe("projects and session describe beside the operator session file (D1c-2)", () => {
  const list = { items: [], nextCursor: null };
  const description = { actor: { kind: "operator", accountId: null }, mode: "token", listener: "unix", fullAuthority: true, installationPermissions: [],
    projects: [], projectsTruncated: false, freshLogin: { state: "exempt", validUntil: null } };
  function online(f: ReturnType<typeof fixture>) {
    const lock = acquireControllerLock(f.paths.controllerLockPath);
    cleanup.push(() => lock.release());
  }

  it("an online project read without a file stays unbound", async () => {
    const f = fixture(); online(f);
    const seen = await controller(f.paths, () => ({ status: 200, body: list }));
    await runProjectsCommand(["list"], f.paths, f.output.write);
    expect(headerValues(seen[0]!, "Coordination-Session")).toEqual([]);
    expect(headerValues(seen[0]!, "Coordination-Operator")).toEqual([]);
    expect(f.lines.map(line => JSON.parse(line))).toEqual([list]);
  });

  it("an online project read presents a saved file exactly once and does not change it", async () => {
    const f = fixture(); online(f); saveOperatorSession(f.paths.stateDirectory, SAVED);
    const seen = await controller(f.paths, () => ({ status: 200, body: list }));
    await runProjectsCommand(["list"], f.paths, f.output.write);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ url: "/api/operations/project.list" });
    expect(headerValues(seen[0]!, "Coordination-Session")).toEqual([SECRET]);
    expect(headerValues(seen[0]!, "Coordination-Operator")).toEqual([OPERATOR]);
    expect(f.lines.map(line => JSON.parse(line))).toEqual([list]);
    expect(readOperatorSession(f.paths.stateDirectory)).toEqual(SAVED);
    assertNoSecret(f);
  });

  it("a refused bound read is reported, never repeated unbound, and keeps the file", async () => {
    const f = fixture(); online(f); saveOperatorSession(f.paths.stateDirectory, SAVED);
    const error = refusal("unauthenticated", "coordination_session_not_live");
    const seen = await controller(f.paths, () => ({ status: 401, body: { error } }));
    expect(await rejection(runProjectsCommand(["list"], f.paths, f.output.write))).toMatchObject({ error });
    expect(seen).toHaveLength(1);
    expect(f.lines).toEqual([]);
    expect(readOperatorSession(f.paths.stateDirectory)).toEqual(SAVED);
  });

  it("a bound read answered with a coordination header is an invalid answer", async () => {
    const f = fixture(); online(f); saveOperatorSession(f.paths.stateDirectory, SAVED);
    await controller(f.paths, () => ({ status: 200, body: list, headers: { "Coordination-Session": [SECRET] } }));
    expect(await rejection(runProjectsCommand(["list"], f.paths, f.output.write))).toMatchObject({ error: { reason: "admin_invalid_response", effect: null } });
    expect(f.lines).toEqual([]);
  });

  it("an online project read fails closed on a malformed file or an unsafe socket, before any request", async () => {
    const f = fixture(); online(f);
    const seen = await controller(f.paths, () => ({ status: 200, body: list })), file = join(f.paths.stateDirectory, OPERATOR_SESSION_FILE_NAME);
    writeFileSync(file, "not a session\n", { mode: 0o600 });
    expect(await rejection(runProjectsCommand(["list"], f.paths, f.output.write))).toMatchObject({ error: { reason: "operator_session_malformed", effect: null } });
    unlinkSync(file); saveOperatorSession(f.paths.stateDirectory, SAVED); chmodSync(f.paths.adminSocketPath, 0o660);
    expect(await rejection(runProjectsCommand(["list"], f.paths, f.output.write))).toMatchObject({ error: { reason: "admin_socket_unsafe", effect: null } });
    expect(seen).toEqual([]);
    expect(f.lines).toEqual([]);
  });

  it("online session describe ignores even a malformed file and presents nothing", async () => {
    const f = fixture(); online(f);
    writeFileSync(join(f.paths.stateDirectory, OPERATOR_SESSION_FILE_NAME), "not a session\n", { mode: 0o600 });
    const seen = await controller(f.paths, () => ({ status: 200, body: description }));
    await runSessionDescribe(["describe"], f.paths, f.output.write);
    expect(headerValues(seen[0]!, "Coordination-Session")).toEqual([]);
    expect(headerValues(seen[0]!, "Coordination-Operator")).toEqual([]);
    expect(f.lines.map(line => JSON.parse(line))).toEqual([description]);
  });

  it("the lock-held offline project read ignores a malformed file", async () => {
    const f = fixture();
    const store = new SqliteStateStore(f.paths.databasePath);
    store.saveAuthenticationPolicy({ ...store.getAuthenticationPolicy(), mode: "token" }, "fixture", "fixture");
    store.close();
    writeFileSync(join(f.paths.stateDirectory, OPERATOR_SESSION_FILE_NAME), "not a session\n", { mode: 0o600 });
    await runProjectsCommand(["list"], f.paths, f.output.write);
    expect(f.lines.map(line => JSON.parse(line))).toEqual([list]);
    expect(existsSync(f.paths.adminSocketPath)).toBe(false);
  });
});

describe("online claim and runtime commands", () => {
  const paths = (f: ReturnType<typeof fixture>) => ["--data-dir", f.paths.dataDirectory, "--state-dir", f.paths.stateDirectory];
  const claim = { registrationId: "reg", claimId: OTHER_ID };
  const acquired = { ...claim, worktreePath: "/tree", expiresAt: EXPIRES };
  const stopped = { registrationId: "reg", action: "stop", outcome: "noop", error: null,
    runtime: { phase: "stopped", worktreePath: null, startedAt: null },
    occupiesCapacity: false, capacity: { enabled: false, limit: null, used: 0, available: null } };

  it("requires a saved session for claims and uses it on ordinary lifecycle calls, keeping it off force requests", async () => {
    const f = fixture();
    const lock = acquireControllerLock(f.paths.controllerLockPath);
    cleanup.push(() => lock.release());
    const seen = await controller(f.paths, ({ url }) => ({ status: 200, body: url?.endsWith("force_release")
      ? { ...claim, released: true } : url?.endsWith(".stop") ? stopped : acquired }));
    const acquire = () => runRuntimeCommand("claim", ["acquire", "reg", "--worktree", "/tree", "--idempotency-key", KEY, ...paths(f)], f.output);
    expect(await rejection(acquire())).toMatchObject({ error: { reason: "operator_session_missing", effect: "not_started" } });
    expect(seen).toHaveLength(0);
    await runRuntimeCommand("runtime", ["stop", "reg", ...paths(f)], f.output);
    saveOperatorSession(f.paths.stateDirectory, SAVED);
    await acquire();
    await runRuntimeCommand("runtime", ["stop", "reg", ...paths(f)], f.output);
    await runRuntimeCommand("claim", ["force-release", "reg", "--claim-id", OTHER_ID, ...paths(f)], f.output);
    expect(seen.map(request => request.url)).toEqual(["/api/operations/runtime.stop", "/api/operations/claim.acquire",
      "/api/operations/runtime.stop", "/api/operations/claim.force_release"]);
    expect(seen.map(request => headerValues(request, "Coordination-Session"))).toEqual([[], [SECRET], [SECRET], []]);
    expect(seen.map(request => headerValues(request, "Coordination-Operator"))).toEqual([[], [OPERATOR], [OPERATOR], []]);
    expect(headerValues(seen[1]!, "Idempotency-Key")).toEqual([KEY]);
    expect(JSON.parse(seen[1]!.body)).toEqual({ registrationId: "reg", worktreePath: "/tree", ttlSeconds: 1800 });
    expect(readOperatorSession(f.paths.stateDirectory)).toEqual(SAVED);
    assertNoSecret(f);
  });

  it("sends one operation per verb with the bound operator, exact worktree and claim-specific inputs", async () => {
    const f = fixture();
    const lock = acquireControllerLock(f.paths.controllerLockPath);
    cleanup.push(() => lock.release());
    saveOperatorSession(f.paths.stateDirectory, SAVED);
    const running = (action: string, worktreePath: string) => ({
      ...stopped, action, outcome: "completed", runtime: { phase: "running", worktreePath, startedAt: EXPIRES },
      occupiesCapacity: true, capacity: { enabled: true, limit: 1, used: 1, available: 0 },
    });
    const target = { registrationId: "reg", expectedMappingVersion: 3 };
    const commands = [
      ["claim", ["acquire", "reg", "--worktree", "/tree", "--ttl-seconds", "300", "--reason", "build", "--expected-mapping-version", "3"],
        "claim.acquire", { ...target, worktreePath: "/tree", ttlSeconds: 300, reason: "build" }, acquired],
      ["runtime", ["start", "reg", "--worktree", "/tree", "--expected-mapping-version", "3"],
        "runtime.start", { ...target, worktreePath: "/tree" }, running("start", "/tree")],
      ["runtime", ["restart", "reg", "--expected-mapping-version", "3"], "runtime.restart", target, running("restart", "/tree")],
      ["runtime", ["switch", "reg", "--worktree", "/other", "--expected-mapping-version", "3"],
        "runtime.switch", { ...target, worktreePath: "/other" }, running("switch", "/other")],
      ["claim", ["renew", "reg", "--claim-id", OTHER_ID, "--ttl-seconds", "600"],
        "claim.renew", { ...claim, ttlSeconds: 600 }, { ...acquired, worktreePath: "/other", expiresAt: RENEWED }],
      ["runtime", ["stop", "reg", "--expected-mapping-version", "3"], "runtime.stop", target, stopped],
      ["claim", ["release", "reg", "--claim-id", OTHER_ID], "claim.release", claim, { ...claim, released: true }],
    ] as const;
    let index = 0;
    const seen = await controller(f.paths, () => ({ status: 200, body: commands[index++]?.[4] ?? {} }));
    for (const [family, args, operation, input, receipt] of commands) {
      const key = "test." + operation;
      await runRuntimeCommand(family, [...args, "--idempotency-key", key, ...paths(f)], f.output);
      const request = seen.at(-1)!;
      expect(request.url).toBe("/api/operations/" + operation);
      expect(JSON.parse(request.body)).toEqual(input);
      expect(headerValues(request, "Coordination-Session")).toEqual([SECRET]);
      expect(headerValues(request, "Coordination-Operator")).toEqual([OPERATOR]);
      expect(headerValues(request, "Idempotency-Key")).toEqual([key]);
      expect(JSON.parse(f.lines.at(-1)!)).toEqual(receipt);
    }
    expect(seen).toHaveLength(commands.length);
    expect(readOperatorSession(f.paths.stateDirectory)).toEqual(SAVED);
    assertNoSecret(f);
  });

  it.each(["force-stop", "force-release"] as const)("sends %s alone as an unbound online operator even with a malformed session file", async verb => {
    const f = fixture();
    const lock = acquireControllerLock(f.paths.controllerLockPath);
    cleanup.push(() => lock.release());
    const file = join(f.paths.stateDirectory, OPERATOR_SESSION_FILE_NAME);
    writeFileSync(file, "invalid session", { mode: 0o600 });
    const stop = verb === "force-stop";
    const receipt = stop ? { ...stopped, action: "force_stop" } : { ...claim, released: true };
    const seen = await controller(f.paths, () => ({ status: 200, body: receipt }));
    const flags = stop ? ["--expected-mapping-version", "7"] : ["--claim-id", OTHER_ID];
    await runRuntimeCommand(stop ? "runtime" : "claim", [verb, "reg", ...flags, "--idempotency-key", KEY, ...paths(f)], f.output);
    expect(seen).toHaveLength(1);
    const request = seen[0]!;
    expect(request.url).toBe("/api/operations/" + (stop ? "runtime.force_stop" : "claim.force_release"));
    expect(JSON.parse(request.body)).toEqual(stop ? { registrationId: "reg", expectedMappingVersion: 7 } : claim);
    for (const name of ["Coordination-Session", "Coordination-Operator"]) expect(headerValues(request, name)).toEqual([]);
    expect(headerValues(request, "Idempotency-Key")).toEqual([KEY]);
    expect(f.lines.map(line => JSON.parse(line))).toEqual([receipt]);
    expect(readFileSync(file, "utf8")).toBe("invalid session");
  });

  it("never opens an offline database for claims, force actions or metrics", async () => {
    const f = fixture();
    for (const [family, args] of [
      ["claim", ["renew", "reg", "--claim-id", OTHER_ID]], ["claim", ["force-release", "reg", "--claim-id", OTHER_ID]],
      ["runtime", ["start", "reg", "--worktree", "/tree"]], ["runtime", ["force-stop", "reg"]], ["runtime", ["metrics"]],
    ] as const) {
      expect(await rejection(runRuntimeCommand(family, [...args, ...paths(f)], f.output))).toMatchObject({ error: { reason: "controller_unavailable" } });
      expect(existsSync(f.paths.databasePath)).toBe(false);
      expect(existsSync(f.paths.controllerLockPath)).toBe(false);
    }
  });
});

describe("configuration on the private operator socket", () => {
  const target = { registrationId: "reg", name: "dev" };
  const patch = { ...target, values: { API_KEY: SECRET_HEX } };
  const receipt = { ...target, revision: 3, variableNames: ["API_KEY"] };
  const invoke = (f: ReturnType<typeof fixture>, operation: string, input: unknown, ...extra: string[]) =>
    runConfigurationCommand([operation, "--input-stdin", "--data-dir", f.paths.dataDirectory, "--state-dir", f.paths.stateDirectory, ...extra],
      f.output, (async function* () { yield typeof input === "string" ? input : JSON.stringify(input); })());

  it("binds the session and key to the write, and prints only its receipt", async () => {
    const f = fixture();
    const lock = acquireControllerLock(f.paths.controllerLockPath);
    cleanup.push(() => lock.release());
    saveOperatorSession(f.paths.stateDirectory, SAVED);
    const seen = await controller(f.paths, () => ({ status: 200, body: receipt }));
    await invoke(f, "profile.values_set", patch, "--idempotency-key", KEY);
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe("/api/operations/profile.values_set");
    expect(JSON.parse(seen[0].body)).toEqual(patch);
    expect(headerValues(seen[0], "Idempotency-Key")).toEqual([KEY]);
    expect(headerValues(seen[0], "Coordination-Session")).toEqual([SECRET]);
    expect(headerValues(seen[0], "Coordination-Operator")).toEqual([OPERATOR]);
    expect(JSON.parse(f.lines[0])).toEqual(receipt);
    assertNoSecret(f);
  });

  it("refuses a response for another target or a structure containing a literal", async () => {
    const f = fixture();
    const lock = acquireControllerLock(f.paths.controllerLockPath);
    cleanup.push(() => lock.release());
    await controller(f.paths, ({ url }) => ({ status: 200, body: url?.endsWith(".list")
      ? { registrationId: "reg", selectedEnvironmentProfile: "dev", revision: 3,
        environmentProfiles: [{ name: "dev", variableNames: ["API_KEY"], values: patch.values }] }
      : { ...patch, revision: 3, name: "other" } }));
    await rejection(invoke(f, "profile.list", { registrationId: "reg" }));
    await rejection(invoke(f, "profile.values_read", target));
    expect(f.lines).toEqual([]);
    assertNoSecret(f);
  });

  it("lists the presets of one worktree and refuses an answer about any other", async () => {
    const f = fixture();
    const lock = acquireControllerLock(f.paths.controllerLockPath);
    cleanup.push(() => lock.release());
    const tree = (worktreePath: string) => ({ worktreePath, presets: [{ id: "node:test", timeoutMs: 1000, enqueueable: true }] });
    let worktrees = [tree("/repo/a")];
    const seen = await controller(f.paths, () => ({ status: 200, body: { registrationId: "reg", worktrees } }));
    const input = { registrationId: "reg", worktreePath: "/repo/a" };
    await invoke(f, "test_preset.list", input);
    expect(seen[0].url).toBe("/api/operations/test_preset.list");
    expect(JSON.parse(seen[0].body)).toEqual(input);
    expect(JSON.parse(f.lines[0])).toEqual({ registrationId: "reg", worktrees });
    for (const wrong of [[], [tree("/repo/b")], [tree("/repo/a"), tree("/repo/b")]]) {
      worktrees = wrong;
      await rejection(invoke(f, "test_preset.list", input));
    }
    expect(f.lines).toHaveLength(1);
    expect(await rejection(invoke(f, "test_preset.list", { ...input, worktreePath: "repo/a" }))).toMatchObject({ error: { category: "invalid_request" } });
  });

  it("rejects duplicate JSON keys, extra flags, legacy fields and read keys before delivery", async () => {
    const f = fixture();
    for (const promise of [
      () => invoke(f, "profile.values_set", JSON.stringify(patch).replace("{", '{"name":"dev",')),
      () => invoke(f, "profile.values_set", patch, "--json", JSON.stringify(patch)),
      () => invoke(f, "profile.values_set", { ...patch, restart: true }),
      () => invoke(f, "profile.values_read", target, "--idempotency-key", KEY),
    ]) expect(await rejection(promise())).toMatchObject({ error: { category: "invalid_request" } });
    assertNoSecret(f);
  });

  it("leaves an offline installation unopened for both reads and writes", async () => {
    const f = fixture();
    for (const [operation, input] of [["profile.values_set", patch], ["profile.values_read", target]] as const) {
      expect(await rejection(invoke(f, operation, input))).toMatchObject({ error: { reason: "controller_unavailable" } });
      expect(existsSync(f.paths.databasePath)).toBe(false);
      expect(existsSync(f.paths.controllerLockPath)).toBe(false);
    }
  });
});

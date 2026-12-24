import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as adminSocket from "../server/admin-socket";
import { acquireControllerLock } from "../server/controller-lock";
import { resolveAppPaths } from "../server/paths";
import { vaultMutationIds, vaultOperationIds, type VaultOperationId } from "../shared/contracts/vault-operations";
import { decodeVaultResult } from "../shared/contracts/vault-results";
import { saveOperatorSession } from "./coordination-file";
import { parseVaultCommand, runVaultCommand, vaultWrite } from "./vault-commands";

const KEY = "retry-1", AT = "2026-12-24T10:00:00.000Z", VALUE = "FAKE_DEV_ONLY_VALUE_1";
const SESSION_ID = "11111111-2222-4333-8444-555555555555", SECRET_HEX = "0123456789abcdef".repeat(4);
const SESSION = Object.freeze({ sessionId: SESSION_ID, secret: `wcs_${SESSION_ID}_${SECRET_HEX}`, installationId: "c".repeat(64), mode: "token" as const, policyGeneration: 3 });

const target = { registrationId: "reg", entryId: "entry" };
const receipt = { ...target, name: "app", revision: 1 };
const read = { ...receipt, createdAt: AT, updatedAt: AT, values: { FAKE_NAME: VALUE } };
const list = { registrationId: "reg", entries: [{ entryId: "entry", name: "app", revision: 1, createdAt: AT, updatedAt: AT, variableNames: ["FAKE_NAME"] }] };
const audit = { registrationId: "reg", events: [{ at: AT, operation: "vault.import", actor: { kind: "operator" }, entryId: "entry" }] };

interface Case { input: Record<string, unknown>; answer: object; wrong: Array<[string, object]> }
/** Per operation: a request, its answer, and valid answers of the same operation to some other request. */
const cases: Record<VaultOperationId, Case> = {
  "vault.import": { input: { registrationId: "reg", name: "app", dotenv: `FAKE_NAME=${VALUE}` }, answer: receipt, wrong: [["another registration", { ...receipt, registrationId: "other" }]] },
  "vault.update": { input: { ...target, expectedRevision: 1, values: { FAKE_NAME: VALUE, FAKE_OLD: null } }, answer: { ...receipt, revision: 2 },
    wrong: [["another registration", { ...receipt, registrationId: "other" }], ["another entry", { ...receipt, entryId: "other" }]] },
  "vault.list": { input: { registrationId: "reg" }, answer: list, wrong: [["another registration", { ...list, registrationId: "other" }]] },
  "vault.read": { input: target, answer: read, wrong: [["another registration", { ...read, registrationId: "other" }], ["another entry", { ...read, entryId: "other" }]] },
  "vault.audit": { input: { registrationId: "reg" }, answer: audit, wrong: [["another registration", { ...audit, registrationId: "other" }]] },
  "vault.recover_key": { input: {}, answer: { recovered: 1, current: 0, unreadable: 0 }, wrong: [] },
};
const ids = vaultOperationIds;

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); });

const stdin = (input: unknown) => (async function* () { yield typeof input === "string" ? input : JSON.stringify(input); })();
function fixture(online = true) {
  const root = mkdtempSync(join(tmpdir(), "cli-vault-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolveAppPaths(join(root, "data"), join(root, "state"));
  if (online) {
    const lock = acquireControllerLock(paths.controllerLockPath);
    cleanup.push(() => lock.release());
    mkdirSync(paths.stateDirectory, { recursive: true, mode: 0o700 }); chmodSync(paths.stateDirectory, 0o700);
  }
  const lines: string[] = [];
  const output = { write(line: string) { lines.push(line); }, reportError() {} };
  const run = (operation: string, input: unknown, ...flags: string[]) => runVaultCommand([operation, "--input-stdin", ...flags,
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
const answerAll = (f: Fixture) => controller(f, ({ path }) => ({ body: cases[path.slice("/api/operations/".length) as VaultOperationId].answer }));
/** The refusal's public error. No refusal of this command may repeat a value or the session secret. */
async function refusal(promise: Promise<unknown>) {
  const error = await promise.then(() => { throw new Error("expected a refusal"); }, (cause: unknown) => cause as Error & { error?: unknown });
  const text = `${JSON.stringify(error.error)}${error.message}${error.stack}`;
  expect(text).not.toContain(SECRET_HEX); expect(text).not.toContain("FAKE_");
  return error.error;
}

describe("vault arguments and bounded input", () => {
  it("takes exactly the six operation IDs, as given, and has no alias", async () => {
    expect(Object.keys(cases)).toEqual([...ids]);
    for (const id of ids) {
      expect(await parseVaultCommand([id, "--input-stdin"], stdin(cases[id].input)), id).toMatchObject({ operation: id, input: cases[id].input, key: undefined });
      expect(decodeVaultResult(id, cases[id].answer), id).toEqual(cases[id].answer);
    }
    const f = fixture(false);
    // The retired command took an endpoint and one JSON envelope.
    for (const args of [[], ["list"], ["--endpoint", "http://127.0.0.1:4300"], ["vault.delete", "--input-stdin"], ["vault.request", "--input-stdin"], ["storage.read", "--input-stdin"], ["__proto__", "--input-stdin"]]) {
      expect(await refusal(runVaultCommand(args, f.output, stdin({}))), args.join(" ")).toMatchObject({ category: "invalid_request", reason: "invalid_vault_input", effect: null });
    }
    expect(existsSync(f.paths.dataDirectory)).toBe(false);
  });

  it("accepts a key only for the three writes", async () => {
    expect(ids.filter(vaultWrite)).toEqual([...vaultMutationIds]);
    for (const id of ids) {
      const parse = (key: string) => parseVaultCommand([id, "--input-stdin", "--idempotency-key", key], stdin(cases[id].input));
      if (vaultWrite(id)) {
        for (const key of ["k", "A._:-9", "x".repeat(128)]) expect((await parse(key)).key, id).toBe(key);
        for (const key of ["", "x".repeat(129), "with space", "--data-dir"]) expect(await refusal(parse(key)), `${id} ${key}`).toMatchObject({ reason: "invalid_vault_input", effect: "not_started" });
      } else expect(await refusal(parse(KEY)), id).toMatchObject({ category: "invalid_request", reason: "invalid_vault_input", effect: null });
    }
  });

  it("refuses literal JSON, a terminal, malformed JSON, foreign fields and bad dotenv text before any lock or socket", async () => {
    const f = fixture(), seen = await answerAll(f), request = vi.spyOn(adminSocket, "requestAdminSocket");
    const id = "vault.import", valid = cases[id].input, invalid = { category: "invalid_request", reason: "invalid_vault_input", effect: "not_started" };
    for (const args of [[id], [id, "--input-stdin", "--json", JSON.stringify(valid)], [id, "--input-stdin", "--input-stdin"], [id, "--input-stdin", "reg"]]) {
      expect(await refusal(runVaultCommand(args, f.output, stdin(valid))), args.length.toString()).toMatchObject(invalid);
    }
    expect(await refusal(runVaultCommand([id, "--input-stdin"], f.output, Object.assign(stdin(valid), { isTTY: true })))).toMatchObject(invalid);
    for (const input of ["", "{", "[]", { ...valid, values: { FAKE_NAME: VALUE } }, { registrationId: "reg", name: "app" }, { ...valid, dotenv: undefined, values: { "FAKE-NAME": VALUE } },
      ...["projectId", "grantId", "proof", "token", "idempotencyKey"].map(name => ({ ...valid, [name]: "x" }))]) {
      expect(await refusal(f.run(id, input))).toMatchObject(invalid);
    }
    expect(await refusal(f.run(id, { ...valid, dotenv: `FAKE_NAME=${VALUE}\nFAKE_NAME=${VALUE}` }))).toMatchObject({ ...invalid, reason: "invalid_vault_dotenv" });
    expect(seen).toEqual([]); expect(request).not.toHaveBeenCalled(); expect(f.lines).toEqual([]);
  });

  it("bounds standard input at 256 KiB for the two value writes and 16 KiB otherwise", async () => {
    for (const id of ids) {
      const limit = id === "vault.import" || id === "vault.update" ? 256 * 1024 : 16 * 1024;
      let chunks = 0;
      const endless = Object.assign((async function* () { for (;;) { chunks++; yield Buffer.alloc(1024, 0x20); } })(), { destroy: vi.fn() });
      expect(await refusal(parseVaultCommand([id, "--input-stdin"], endless)), id)
        .toMatchObject({ category: "payload_too_large", reason: "request_too_large", effect: vaultWrite(id) ? "not_started" : null });
      expect(chunks, id).toBe(limit / 1024 + 1);
    }
  });
});

describe("vault on the private operator socket", () => {
  it("sends every operation once to its own path with the exact input, the key and the saved session, and prints the DTO", async () => {
    const f = fixture(), seen = await answerAll(f);
    saveOperatorSession(f.paths.stateDirectory, SESSION);
    for (const id of ids) {
      await f.run(id, cases[id].input, ...(vaultWrite(id) ? ["--idempotency-key", KEY] : []));
      const { path, body, headers } = seen.at(-1)!;
      expect({ path, body }, id).toEqual({ path: `/api/operations/${id}`, body: cases[id].input });
      expect(headers["idempotency-key"], id).toBe(vaultWrite(id) ? KEY : undefined);
      expect(headers["coordination-session"], id).toBe(SESSION.secret);
      expect(headers.authorization, id).toBeUndefined();
      expect(JSON.parse(f.lines.at(-1)!), id).toEqual(cases[id].answer);
    }
    expect(seen).toHaveLength(ids.length);
    expect(f.lines.join()).not.toContain(SECRET_HEX);
    // vault.read alone prints a value.
    expect(f.lines.filter(line => line.includes(VALUE))).toEqual([f.lines[ids.indexOf("vault.read")]]);
  });

  it("needs no saved session", async () => {
    const f = fixture(), seen = await answerAll(f);
    for (const id of ids) await f.run(id, cases[id].input);
    expect(seen.map(({ path, headers }) => [path, headers["coordination-session"]])).toEqual(ids.map(id => [`/api/operations/${id}`, undefined]));
  });

  const wrong = ids.flatMap(id => cases[id].wrong.map(([name, answer]): [VaultOperationId, string, object] => [id, name, answer]));
  it.each(wrong)("%s refuses a valid answer for %s", async (id, _name, answer) => {
    // The fixture must be a DTO the contract accepts, or the target check is not what refuses it.
    expect(() => decodeVaultResult(id, answer)).not.toThrow();
    const f = fixture();
    await controller(f, () => ({ body: answer }));
    expect(await refusal(f.run(id, cases[id].input))).toMatchObject(vaultWrite(id)
      ? { category: "outcome_unknown", reason: "admin_outcome_unknown", effect: "unknown" } : { reason: "admin_invalid_response", effect: null });
    expect(f.lines).toEqual([]);
  });

  it("passes a typed refusal through and reports a lost write as unknown, never repeating either", async () => {
    const f = fixture(), error = { category: "conflict", status: 409, reason: "vault_revision_conflict", retry: "none", effect: "not_started" };
    const seen = await controller(f, ({ path }) => path.endsWith("vault.update") ? { status: 409, body: { error } } : null);
    expect(await refusal(f.run("vault.update", cases["vault.update"].input))).toEqual(error);
    expect(await refusal(f.run("vault.import", cases["vault.import"].input))).toMatchObject({ category: "outcome_unknown", reason: "admin_outcome_unknown", effect: "unknown" });
    expect(seen).toHaveLength(2); expect(f.lines).toEqual([]);
  });

  it("without a controller refuses every operation, and opens no database and leaves no lock", async () => {
    const f = fixture(false);
    for (const id of ids) {
      expect(await refusal(f.run(id, cases[id].input)), id).toMatchObject({ category: "unavailable", reason: "controller_unavailable", effect: vaultWrite(id) ? "not_started" : null });
      expect(existsSync(f.paths.databasePath), id).toBe(false);
      expect(existsSync(f.paths.controllerLockPath), id).toBe(false);
    }
  });
});

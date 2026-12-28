// test-tier: heavy (network listeners, durable SQLite stores)
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request as httpRequest, type ClientRequest, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listenAdminSocket } from "@/server/admin-socket";
import { AuthenticationRequestBudget } from "@/server/bootstrap/authentication-request-budget";
import { initializeOperationRetention } from "@/server/bootstrap/operation-retention";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import { acquireControllerLock } from "@/server/controller-lock";
import { DEFAULT_ATTACHMENT_LIMITS } from "@/server/modules/knowledge";
import { resolveAppPaths } from "@/server/paths";
import { SqliteStateStore } from "@/server/sqlite-store";
import { createOperationsHttp } from "@/server/transports/operations-http";
import { acquireLargeOperation, OPERATIONS_LARGE_BODY_BYTES, OPERATIONS_LARGE_REQUESTS } from "@/server/transports/operations-large-body";
import { createOperationsMcp } from "@/server/transports/operations-mcp";
import { ownedFixtureDatabase } from "@/server/unmanaged-sqlite-fixture";
import { storedCredentials } from "../../../../tests/support/stored-state";

/**
 * D3-2c: the shared budget of large operations requests on real listeners.
 * One runtime object of the real composition (`buildOperationsRuntime`) over
 * a real SQLite store under strict admission, with attachment storage in its
 * own temporary paths, is served by the real operations HTTP adapter (API),
 * the real admin socket (unix) and the real operations MCP adapter, as
 * bootstrap passes one value to every listener.
 *
 * Covered: two large requests held across the three listeners, a third
 * refused as `busy`/`listener_capacity` on each, before mint and with no
 * effect; the small `attachment_policy` read unaffected meanwhile; each slot
 * given back only after its accepted work settled and its response finished
 * or closed, also when the client left during the body or during the work;
 * each listener reusing a returned slot; MCP's late classification, which
 * takes the slot from the body past the threshold, by declared length or by
 * streamed count, before mint, and keeps that one slot for the classified
 * call. Before any slot, API and MCP check the credential (unix has none to
 * check): a missing or invalid one is refused with its ordinary 401 before
 * either slot, also by declared length before any data and at MCP's crossing
 * chunk, while the private socket keeps listing; a credential revoked after
 * its slot was taken is still refused by the ordinary mint after the body.
 *
 * Observation without timing: `acquireLargeOperation` is wrapped (below) to
 * record each acquisition, refusal and first release beside the real budget,
 * which it calls unchanged; the runner's read release is held on a promise
 * the test settles. Nothing sleeps or polls. Unit controls of the budget and
 * of the reader are `src/server/transports/operations-large-body.test.ts`;
 * the 10 MiB boundary and the attachment flows are
 * `src/server/knowledge-transports.test.ts`.
 */

/**
 * The ordered events of this file's requests: `acquired`, `refused` and
 * `released` from the large budget; `check` (the credential-only check before
 * a slot) and `mint` from the runtime; `finish` when a listener's response
 * finished, and `close` when it closed unfinished.
 */
const probe = vi.hoisted(() => {
  const log: string[] = [];
  let waiters: Array<{ kind: string; total: number; resolve: () => void }> = [];
  const count = (kind: string) => log.filter(entry => entry === kind).length;
  return {
    log,
    count,
    /** Large slots this file's requests hold now. */
    held: () => count("acquired") - count("released"),
    record(kind: string) {
      log.push(kind);
      const ready = waiters.filter(waiter => count(waiter.kind) >= waiter.total);
      waiters = waiters.filter(waiter => count(waiter.kind) < waiter.total);
      for (const waiter of ready) waiter.resolve();
    },
    /** Settles once `kind` has been recorded `total` times in all. */
    reach(kind: string, total: number): Promise<void> {
      return count(kind) >= total ? Promise.resolve() : new Promise<void>(resolve => { waiters.push({ kind, total, resolve: () => { resolve(); } }); });
    },
    reset() { log.length = 0; waiters = []; },
  };
});

vi.mock("@/server/transports/operations-large-body", async importOriginal => {
  const real = await importOriginal<typeof import("@/server/transports/operations-large-body")>();
  return {
    ...real,
    // The real budget, unchanged; only its answers are recorded. A release is recorded once, after the slot is back.
    acquireLargeOperation(runtime: object) {
      const release = real.acquireLargeOperation(runtime);
      probe.record(release ? "acquired" : "refused");
      if (!release) return null;
      let given = false;
      return () => { release(); if (!given) { given = true; probe.record("released"); } };
    },
  };
});

const P = "project-a";
const NOW = Date.parse("2026-12-01T12:00:00.000Z");
const AT = new Date(NOW).toISOString();
const KIB = 1024;
const THRESHOLD = OPERATIONS_LARGE_BODY_BYTES;
const sha = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
type Row = Record<string, unknown>;
type Listener = "api" | "unix" | "mcp";
/** One transport's answer: the released DTO, or the five public fields of its refusal. */
type Answer = { ok: true; value: unknown } | { ok: false; error: unknown };
type Wire = { status: number; headers: IncomingHttpHeaders; body: Row };
/** A request ready to send: where, which headers, and its exact body bytes. */
type Spec = { target: { port: number } | { socketPath: string }; path: string; headers: Record<string, string>; body: Buffer };

const busy: Answer = { ok: false, error: { category: "busy", status: 503, reason: "listener_capacity", retry: "retry", effect: null } };
const LISTENERS: readonly Listener[] = ["api", "unix", "mcp"];

const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
  vi.restoreAllMocks();
});

/** A promise and its settlement, held by the test. */
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(settle => { resolve = settle; });
  return { promise, resolve };
}
const aborted = (signal: AbortSignal) => signal.aborted ? Promise.resolve()
  : new Promise<void>(resolve => { signal.addEventListener("abort", () => { resolve(); }, { once: true }); });

/** Records `finish`, or `close` without a finish, of a listener's response; registered before the adapter's own listeners. */
function observeResponse(response: ServerResponse): void {
  response.once("finish", () => { probe.record("finish"); });
  response.once("close", () => { if (!response.writableFinished) probe.record("close"); });
}

/**
 * The real composition in better-auth mode with attachment storage, one
 * Knowledge project and an agent `bot` holding the operator role there, and
 * one task of it to attach to. Its single runtime object is mounted on the
 * operations API, the admin socket and the operations MCP listener.
 */
async function world() {
  // The probe is hoisted and shared by every case: nothing of the previous one still holds a slot, and its log is cleared before any setup.
  expect(probe.held(), "a large slot left held by the previous case").toBe(0);
  probe.reset();
  const root = mkdtempSync(join(tmpdir(), "knowledge-attachment-slots-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolveAppPaths(join(root, "data"), join(root, "state"));
  const objects = join(root, "objects");
  const logs = { lines: [] as Array<{ message: string; details: unknown }>, controller(message: string, details?: unknown) { logs.lines.push({ message, details }); } };
  const store = new SqliteStateStore(paths.databasePath);
  cleanups.push(() => { try { store.close(); } catch { /* already closed */ } });
  const retention = await initializeOperationRetention({ store, now: () => NOW, logs, excludedRoots: [objects] });
  if (!retention) throw new Error("retention unavailable");
  // From here every statement needs an admitted operation of the real gate, as in the controller.
  store.requireAdmission();
  const admitted = <T>(work: () => T) => store.admission.run(work);
  const database = ownedFixtureDatabase(store);
  const installationToken = `wsi_${randomUUID()}_${randomBytes(32).toString("hex")}`;
  const agentToken = (id: string) => `wts_${id}_${randomBytes(32).toString("hex")}`;
  const credentialId = randomUUID(), bot = agentToken(credentialId);
  await admitted(() => {
    const policy = store.getAuthenticationPolicy();
    store.saveAuthenticationPolicy({ ...policy, mode: "better-auth",
      token: { id: installationToken.slice(4, 40), prefix: installationToken.slice(0, 40), verifierHash: sha(installationToken), createdAt: AT } }, "fixture", "fixture");
    store.saveKnowledgeProject({ id: P, name: P, status: "active", revision: 1, createdAt: AT, updatedAt: AT }, "fixture");
    store.savePrincipal({ id: "bot", kind: "agent", status: "active" }, "fixture");
    storedCredentials(store).saveCredential({ id: credentialId, principalId: "bot", kind: "agent_token", label: "fixture", tokenPrefix: `wts_${credentialId}`,
      verifierHash: sha(bot), status: "active", expiresAt: null, createdAt: AT, revokedAt: null, lastUsedAt: null }, "fixture");
    // A project grant row, written directly: no release command grants a project role yet.
    database.prepare("INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,?,'project',?,?)").run("bot", "operator", P, AT);
  });

  const published: string[] = [];
  const composed = buildOperationsRuntime({
    store, activeMode: "better-auth", now: () => NOW, logs,
    listeners: { api: () => true, mcp: () => true, worker: () => true, unix: () => true },
    eligibility: { controllerEligible: () => true, providerSessionEligible: () => false },
    requestBudget: new AuthenticationRequestBudget(16, 4),
    projectReads: { placement: { statusSummary: () => ({ phase: "stopped" as const, worktreePath: null, startedAt: null }) }, git: { listTrees: async () => [], worktreeDirty: async () => false } },
    provider: null, retention,
    knowledge: { changed: (projectId: string) => { published.push(projectId); } },
    attachments: { objectDirectory: objects, limits: DEFAULT_ATTACHMENT_LIMITS },
  } as Parameters<typeof buildOperationsRuntime>[0]);
  if (!composed.supported) throw new Error("expected better-auth to be supported");
  // The one runtime value every listener receives, as bootstrap passes it: the key of the large budget.
  const runtime = { ...composed };
  const realMint = runtime.mint;
  const mint = vi.spyOn(runtime, "mint").mockImplementation((...args) => { probe.record("mint"); return Reflect.apply(realMint, runtime, args) as ReturnType<typeof realMint>; });
  // The credential-only check a large API or MCP request passes before its slot: recorded, then run unchanged.
  const realCheck = runtime.largeRequestCredentials;
  vi.spyOn(runtime, "largeRequestCredentials").mockImplementation((...args) => {
    probe.record("check");
    return Reflect.apply(realCheck, runtime, args) as ReturnType<typeof realCheck>;
  });
  /** A further active agent credential of `bot`, with the same project role, and its revocation. */
  const agentCredential = async () => {
    const id = randomUUID(), secret = agentToken(id);
    const row = { id, principalId: "bot", kind: "agent_token" as const, label: "fixture", tokenPrefix: `wts_${id}`,
      verifierHash: sha(secret), status: "active" as const, expiresAt: null, createdAt: AT, revokedAt: null, lastUsedAt: null };
    await admitted(() => { storedCredentials(store).saveCredential(row, "fixture"); });
    // Revoked through the store's own revocation, which must find the credential active.
    const revoke = async () => { expect(await admitted(() => storedCredentials(store).revokeCredential(id, AT, "fixture")), `revocation of ${id}`).toBe(true); };
    return { secret, revoke };
  };

  // Read releases held by the test, matched by operation ID, one hold per call; every other call runs unchanged.
  const runner = runtime.runner, realRead = runner.readRelease.bind(runner);
  const holds: Array<{ operation: string; entered: ReturnType<typeof deferred<AbortSignal>>; release: ReturnType<typeof deferred<void>> }> = [];
  vi.spyOn(runner, "readRelease").mockImplementation(async (operation, context, raw, options) => {
    const index = holds.findIndex(each => each.operation === operation.id);
    if (index >= 0) {
      const [held] = holds.splice(index, 1);
      held.entered.resolve(options.signal!);
      await held.release.promise;
    }
    return realRead(operation, context, raw, options);
  });
  const releasers: Array<() => void> = [];
  /** Holds the next read release of `operation` until `release`; `entered` gives its request's signal. */
  const hold = (operation: string) => {
    const held = { operation, entered: deferred<AbortSignal>(), release: deferred() };
    holds.push(held); releasers.push(() => { held.release.resolve(); });
    return { entered: held.entered.promise, release: () => { held.release.resolve(); } };
  };

  const ports = {} as Record<"api" | "mcp", number>;
  const listen = async (name: keyof typeof ports, handler: (request: IncomingMessage, response: ServerResponse) => void) => {
    const server = createServer((request, response) => { observeResponse(response); handler(request, response); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
    ports[name] = (server.address() as AddressInfo).port;
  };
  const httpAdapter = createOperationsHttp({ runtime, listener: "api" });
  await listen("api", (request, response) => { void httpAdapter.handle(request, response); });
  cleanups.push(async () => { httpAdapter.stop(); await httpAdapter.drain(); });
  const mcpAdapter = createOperationsMcp({ runtime });
  await listen("mcp", (request, response) => { void mcpAdapter.handle(request, response); });
  cleanups.push(async () => { mcpAdapter.stop(); await mcpAdapter.drain(); });
  // The controller's lock and private socket at the installation's own paths, with the same runtime value.
  const lock = acquireControllerLock(paths.controllerLockPath);
  cleanups.push(() => lock.release());
  const adminSocket = await listenAdminSocket(paths.adminSocketPath, vi.fn(), runtime);
  cleanups.push(() => adminSocket.close());
  adminSocket.server.prependListener("request", (_request: IncomingMessage, response: ServerResponse) => { observeResponse(response); });
  // A failed assertion must not leave a held release behind the drains above.
  cleanups.push(() => { for (const release of releasers.splice(0)) release(); });

  let rpcId = 0;
  /** `knowledge.<name>` on a listener: as `bot` on API and MCP, as the local operator on unix; `key` is the transport's idempotency key. */
  const spec = (listener: Listener, name: string, input: Row, key?: string): Spec => {
    if (listener === "mcp") {
      const message = { jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name: `knowledge_${name}`, arguments: key === undefined ? input : { ...input, idempotencyKey: key } } };
      return { target: { port: ports.mcp }, path: "/mcp/operations", body: Buffer.from(JSON.stringify(message)),
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${bot}` } };
    }
    return { target: listener === "api" ? { port: ports.api } : { socketPath: paths.adminSocketPath }, path: `/api/operations/knowledge.${name}`,
      body: Buffer.from(JSON.stringify(input)),
      headers: { "Content-Type": "application/json", ...(listener === "api" ? { Authorization: `Bearer ${bot}` } : {}), ...(key === undefined ? {} : { "Idempotency-Key": key }) } };
  };
  /**
   * Opens `request` on its own connection, `declared` with its exact Content-Length or `chunked` without one, and
   * writes nothing yet. `reply` settles with the response; an error after a response began is ignored.
   */
  const open = (request: Spec, framing: "declared" | "chunked" = "declared"): { call: ClientRequest; reply: Promise<Wire> } => {
    const call = httpRequest({ ...("socketPath" in request.target ? { socketPath: request.target.socketPath } : { host: "127.0.0.1", port: request.target.port }),
      agent: false, path: request.path, method: "POST",
      headers: { ...request.headers, ...(framing === "declared" ? { "Content-Length": String(request.body.length) } : { "Transfer-Encoding": "chunked" }) } });
    let answered = false;
    const reply = new Promise<Wire>((resolve, reject) => {
      call.on("response", response => {
        answered = true;
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk)); response.on("error", reject);
        response.on("end", () => {
          try { resolve({ status: response.statusCode!, headers: response.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Row }); }
          catch (cause) { reject(cause as Error); }
        });
      });
      call.on("error", error => { if (!answered) reject(error); });
    });
    void reply.catch(() => undefined);
    cleanups.push(() => { call.destroy(); });
    return { call, reply };
  };
  const decode = (listener: Listener, wire: Wire): Answer => {
    if (listener === "mcp" && wire.status === 200) {
      const body = wire.body as { error?: { data?: unknown }; result?: { isError?: boolean; structuredContent?: Row } };
      if (body.error) return { ok: false, error: body.error.data };
      if (body.result?.isError) return { ok: false, error: body.result.structuredContent?.error };
      return { ok: true, value: body.result?.structuredContent };
    }
    if (wire.status === 200) return { ok: true, value: wire.body };
    expect((wire.body.error as Row | undefined)?.status).toBe(wire.status);
    return { ok: false, error: wire.body.error };
  };
  /** Sends the whole body and answers with the decoded reply and its wire form. */
  const send = async (listener: Listener, request: Spec, framing: "declared" | "chunked" = "declared") => {
    const { call, reply } = open(request, framing);
    call.end(request.body);
    const wire = await reply;
    return { answer: decode(listener, wire), wire };
  };
  const call = async (listener: Listener, name: string, input: Row, key?: string) => (await send(listener, spec(listener, name, input, key))).answer;

  const created = await call("api", "create_task", { projectId: P, title: "Collect evidence", description: "Attach the proof." });
  if (!created.ok) throw new Error(`task creation failed: ${JSON.stringify(created.error)}`);
  const T = ((created.value as Row).value as Row).id as string;
  const count = (sql: string) => admitted(() => (database.prepare(sql).get() as { n: number }).n);
  const attachmentRows = () => count("SELECT count(*) AS n FROM knowledge_attachments");
  const records = () => admitted(() => (database.prepare("SELECT idempotency_key,principal,state FROM operation_idempotency ORDER BY idempotency_key").all() as Row[])
    .map(row => `${String(row.idempotency_key)} ${String(row.principal)} ${String(row.state)}`));
  // Setup took no large slot; every recorded event from here is the test's.
  expect(probe.count("acquired")).toBe(0);
  probe.reset(); published.length = 0; mint.mockClear();
  return { runtime, mint, hold, spec, open, send, call, decode, T, attachmentRows, records, published, credentialId, agentToken, agentCredential };
}

type World = Awaited<ReturnType<typeof world>>;
/** The small list of the task's attachments: a large operation by its response allowance. */
const listing = (w: World) => ({ projectId: P, recordKind: "task", recordId: w.T });
/** A text upload to the task: a large operation, with a small body. */
const upload = (w: World, filename: string) => ({ projectId: P, recordKind: "task", recordId: w.T, filename, mediaType: "text/plain", dataBase64: Buffer.from(filename).toString("base64") });
/** An upload whose request exceeds the listeners' large-body threshold: 200 KiB of data, about 267 KiB of base64. */
const largeUpload = (w: World, filename: string) => ({ ...upload(w, filename), mediaType: "application/octet-stream", dataBase64: Buffer.alloc(200 * KIB, 7).toString("base64") });
/** `request` presenting `bearer` as its only credential, or none at all. */
const presenting = (request: Spec, bearer: string | undefined): Spec => {
  const headers = Object.fromEntries(Object.entries(request.headers).filter(([name]) => name !== "Authorization"));
  return { ...request, headers: bearer === undefined ? headers : { ...headers, Authorization: `Bearer ${bearer}` } };
};
/** The whole body, declared. */
const whole = (w: World, request: Spec) => { const { call, reply } = w.open(request); call.end(request.body); return reply; };
/** Only the headers, with the full length declared: an answer comes before any byte of the body. */
const headersOnly = (w: World, request: Spec) => { const { call, reply } = w.open(request, "declared"); call.flushHeaders(); return reply; };
/** Streamed without a length, exactly one byte past the threshold, the body left open. */
const crossing = (w: World, request: Spec) => {
  const { call, reply } = w.open(request, "chunked");
  call.write(request.body.subarray(0, THRESHOLD));
  call.write(request.body.subarray(THRESHOLD, THRESHOLD + 1));
  return reply;
};
/** The events of one request, sequential and alone, once its response finished and every slot it took came back. */
async function alone<T>(run: () => Promise<T>, expected: string[]): Promise<T> {
  const mark = probe.log.length, finished = probe.count("finish") + 1, released = probe.count("released") + expected.filter(entry => entry === "released").length;
  const answer = await run();
  await probe.reach("finish", finished);
  await probe.reach("released", released);
  expect(probe.log.slice(mark)).toEqual(expected);
  return answer;
}
/** The 401 of the ordinary mint after the body for `bearer` on `listener`: a small read, which takes no slot and runs no check. */
async function ordinaryRefusal(w: World, listener: "api" | "mcp", bearer: string | undefined, reason: string): Promise<Answer> {
  const answer = await alone(async () => w.decode(listener, await whole(w, presenting(w.spec(listener, "attachment_policy", { projectId: P }), bearer))), ["mint", "finish"]);
  expect(answer, `${listener} ${reason}`).toEqual({ ok: false, error: expect.objectContaining({ category: "unauthenticated", status: 401, reason, effect: null }) });
  return answer;
}

describe("Knowledge attachment large-request slots across API, unix and MCP (D3-2c)", () => {
  it("shares two slots on one runtime: a third large request is busy on every listener with no effect, a small read is unaffected, and slots are reused", async () => {
    expect(OPERATIONS_LARGE_REQUESTS).toBe(2);
    const w = await world();
    // Two accepted lists, on API and on unix, held inside their read release: each holds one slot.
    const first = w.hold("knowledge.attachments"), second = w.hold("knowledge.attachments");
    const viaApi = w.send("api", w.spec("api", "attachments", listing(w)));
    await first.entered;
    const viaUnix = w.send("unix", w.spec("unix", "attachments", listing(w)));
    await second.entered;
    expect(probe.held()).toBe(2);

    // A third large request on each listener: an upload or the small list, refused before mint, retryable.
    const thirds: Array<[Listener, string, Row, string | undefined]> = [
      ["api", "create_attachment", upload(w, "api.txt"), "third-api"],
      ["unix", "create_attachment", upload(w, "unix.txt"), "third-unix"],
      ["mcp", "create_attachment", upload(w, "mcp.txt"), "third-mcp"],
      ["api", "attachment", { projectId: P, attachmentId: "missing-attachment" }, undefined],
      ["unix", "check_attachment_batch", { ...listing(w), files: [{ filename: "proof.txt", size: 1, sha256: "a".repeat(64) }] }, undefined],
      ["mcp", "attachments", listing(w), undefined],
    ];
    for (const [index, [listener, name, input, key]] of thirds.entries()) {
      const minted = w.mint.mock.calls.length;
      const { answer, wire } = await w.send(listener, w.spec(listener, name, input, key));
      expect(answer, `${name} on ${listener}`).toEqual(busy);
      expect(wire.status).toBe(503);
      expect(wire.headers["retry-after"]).toBe("1");
      expect(wire.headers.connection).toBe("close");
      expect(w.mint.mock.calls.length, `${name} on ${listener}`).toBe(minted);
      expect(probe.count("refused")).toBe(index + 1);
    }
    expect(probe.held()).toBe(2);
    expect(probe.count("acquired")).toBe(2);

    // The small policy read takes no slot: answered alike on all three listeners while both slots are held.
    const policies: Answer[] = [];
    for (const listener of LISTENERS) policies.push(await w.call(listener, "attachment_policy", { projectId: P }));
    expect(policies[0]).toMatchObject({ ok: true, value: { projectId: P, used: { bytes: 0, files: 0 } } });
    expect(policies.slice(1)).toEqual([policies[0], policies[0]]);
    expect(probe.count("acquired")).toBe(2);
    expect(probe.count("refused")).toBe(thirds.length);
    // No refused request wrote, retained or published anything.
    expect(await w.attachmentRows()).toBe(0);
    expect(await w.records()).toEqual([]);
    expect(w.published).toEqual([]);

    // The held API list settles: its slot comes back only after its response finished, and MCP reuses it.
    expect(probe.count("released")).toBe(0);
    first.release();
    expect((await viaApi).answer).toMatchObject({ ok: true, value: { items: [] } });
    await probe.reach("released", 1);
    expect(probe.held()).toBe(1);
    expect((await w.call("mcp", "create_attachment", upload(w, "reuse-mcp.txt"), "reuse-mcp")).ok).toBe(true);
    await probe.reach("released", 2);
    // A held MCP list takes the free slot again; the budget is full once more, and nothing more leaked.
    const third = w.hold("knowledge.attachments");
    const viaMcp = w.send("mcp", w.spec("mcp", "attachments", listing(w)));
    await third.entered;
    expect(probe.held()).toBe(2);
    expect(await w.call("api", "create_attachment", upload(w, "refused.txt"), "refused")).toEqual(busy);
    third.release(); second.release();
    expect((await viaMcp).answer).toMatchObject({ ok: true, value: { items: [expect.objectContaining({ filename: "reuse-mcp.txt" })] } });
    expect((await viaUnix).answer).toMatchObject({ ok: true });
    await probe.reach("released", 4);
    expect(probe.held()).toBe(0);
    // API and unix reuse returned slots as well.
    expect((await w.call("api", "create_attachment", upload(w, "reuse-api.txt"), "reuse-api")).ok).toBe(true);
    expect((await w.call("unix", "create_attachment", upload(w, "reuse-unix.txt"), "reuse-unix")).ok).toBe(true);
    await probe.reach("released", 6);
    expect(probe.held()).toBe(0);
    expect(await w.attachmentRows()).toBe(3);
    expect(await w.records()).toEqual(["reuse-api account:bot completed", "reuse-mcp account:bot completed", "reuse-unix operator completed"]);
    expect(w.published).toEqual([P, P, P]);
    // The real budget of this runtime is empty: it admits exactly two again.
    const again = [acquireLargeOperation(w.runtime), acquireLargeOperation(w.runtime)];
    expect(again.every(release => typeof release === "function")).toBe(true);
    expect(acquireLargeOperation(w.runtime)).toBeNull();
    for (const release of again) release!();
  }, 30_000);

  it("gives a slot back when the client leaves during the body, on API, unix and MCP by declared length or streamed count, with no effect", async () => {
    const w = await world();
    const cases: Array<[Listener, "declared" | "chunked", number]> = [
      // API and unix take the slot from the path, before the body: one written KiB is enough.
      ["api", "declared", KIB], ["unix", "declared", KIB],
      // MCP takes it from a declared length before any data, or from the streamed count past the threshold.
      ["mcp", "declared", KIB], ["mcp", "chunked", THRESHOLD + KIB],
    ];
    for (const [index, [listener, framing, written]] of cases.entries()) {
      const request = w.spec(listener, "create_attachment", largeUpload(w, `left-${index}.bin`), `left-${index}`);
      expect(request.body.length).toBeGreaterThan(THRESHOLD + KIB);
      const mark = probe.log.length;
      const { call } = w.open(request, framing);
      call.flushHeaders();
      call.write(request.body.subarray(0, written));
      await probe.reach("acquired", index + 1);
      // The client leaves with most of its body unsent.
      call.destroy();
      await probe.reach("released", index + 1);
      // Checked (API and MCP; unix has no credential to check), taken, then closed unfinished, then given back: no mint, nothing written.
      expect(probe.log.slice(mark), `${listener} ${framing}`).toEqual([...(listener === "unix" ? [] : ["check"]), "acquired", "close", "released"]);
    }
    expect(probe.held()).toBe(0);
    expect(w.mint).not.toHaveBeenCalled();
    expect(await w.attachmentRows()).toBe(0);
    expect(await w.records()).toEqual([]);
    // Every listener has both slots again.
    for (const [index, listener] of LISTENERS.entries()) {
      const first = w.hold("knowledge.attachments"), second = w.hold("knowledge.attachments");
      const replies = [w.send(listener, w.spec(listener, "attachments", listing(w))), w.send(listener, w.spec(listener, "attachments", listing(w)))];
      await first.entered; await second.entered;
      expect(probe.held(), listener).toBe(2);
      expect(await w.call(listener, "attachments", listing(w)), listener).toEqual(busy);
      first.release(); second.release();
      for (const reply of replies) expect((await reply).answer, listener).toMatchObject({ ok: true, value: { items: [] } });
      // A reply can arrive before its listener gives the slot back: wait for both before the next listener's pair.
      await probe.reach("released", cases.length + 2 * (index + 1));
    }
    expect(probe.held()).toBe(0);
  }, 30_000);

  it("keeps a slot through accepted work after its client left, and gives it back once that work settled", async () => {
    const w = await world();
    for (const listener of LISTENERS) {
      const held = w.hold("knowledge.attachments");
      const request = w.spec(listener, "attachments", listing(w));
      const { call } = w.open(request);
      call.end(request.body);
      const signal = await held.entered;
      expect(probe.held(), listener).toBe(1);
      const mark = probe.log.length;
      call.destroy();
      // The listener saw the client leave and cancelled the request; the work it accepted still runs and keeps the slot.
      await aborted(signal);
      expect(probe.log.slice(mark), listener).not.toContain("released");
      expect(probe.held(), listener).toBe(1);
      held.release();
      await probe.reach("released", 1);
      expect(probe.log.slice(mark).filter(entry => entry !== "close"), listener).toEqual(["released"]);
      expect(probe.held(), listener).toBe(0);
      // The returned slot is reused on the same listener.
      expect(await w.call(listener, "attachments", listing(w)), listener).toMatchObject({ ok: true, value: { items: [] } });
      await probe.reach("released", 2);
      // Each listener starts from an empty log.
      probe.reset();
    }
  }, 30_000);

  it("orders take, mint, finish and give-back on every listener, and MCP classifies late: one slot from the body past the threshold, before mint", async () => {
    const w = await world();
    const taken = ["acquired", "mint", "finish", "released"];
    // API and MCP check the credential once, before the slot; the private socket has no credential to check.
    const checked = ["check", ...taken];
    // An ordinary-sized large request on API and unix: the slot from the path, before mint, back after the finish.
    expect((await alone(() => w.call("api", "create_attachment", upload(w, "api.txt"), "order-api"), checked)).ok).toBe(true);
    expect((await alone(() => w.call("unix", "attachments", listing(w)), taken)).ok).toBe(true);
    // MCP cannot name the operation before the body. A small classified call takes its slot after the body, before mint.
    expect((await alone(() => w.call("mcp", "attachments", listing(w)), checked)).ok).toBe(true);
    // A body past the threshold takes it by its declared length, or by its streamed count, and the classified call keeps that
    // one slot without a second check.
    const declared = w.spec("mcp", "create_attachment", largeUpload(w, "declared.bin"), "late-declared");
    const streamed = w.spec("mcp", "create_attachment", largeUpload(w, "streamed.bin"), "late-streamed");
    expect(declared.body.length).toBeGreaterThan(THRESHOLD);
    expect((await alone(async () => (await w.send("mcp", declared, "declared")).answer, checked)).ok).toBe(true);
    expect((await alone(async () => (await w.send("mcp", streamed, "chunked")).answer, checked)).ok).toBe(true);
    // A small read that is no large operation takes no slot on any listener.
    for (const listener of LISTENERS) expect((await alone(() => w.call(listener, "attachment_policy", { projectId: P }), ["mint", "finish"])).ok).toBe(true);

    // Both slots held: MCP refuses a large body before mint, by declared length before any data and by streamed count at the crossing chunk.
    // Holds match FIFO by operation ID: API enters the first before unix is sent, so `first` is API's and `second` unix's.
    const first = w.hold("knowledge.attachments"), second = w.hold("knowledge.attachments");
    const viaApi = w.send("api", w.spec("api", "attachments", listing(w)));
    await first.entered;
    const viaUnix = w.send("unix", w.spec("unix", "attachments", listing(w)));
    await second.entered;
    const held = [viaApi, viaUnix];
    expect(probe.held()).toBe(2);
    const refused = ["check", "refused", "finish"];
    const byLength = w.spec("mcp", "create_attachment", largeUpload(w, "busy-declared.bin"), "busy-declared");
    expect(await alone(async () => {
      const { call, reply } = w.open(byLength, "declared");
      // Only the headers: the refusal answers before any byte of the body is sent.
      call.flushHeaders();
      return w.decode("mcp", await reply);
    }, refused)).toEqual(busy);
    const byCount = w.spec("mcp", "create_attachment", largeUpload(w, "busy-streamed.bin"), "busy-streamed");
    expect(await alone(async () => {
      const { call, reply } = w.open(byCount, "chunked");
      // Exactly one byte past the threshold, and the body left open: the crossing chunk is refused, not retained.
      call.write(byCount.body.subarray(0, THRESHOLD));
      call.write(byCount.body.subarray(THRESHOLD, THRESHOLD + 1));
      return w.decode("mcp", await reply);
    }, refused)).toEqual(busy);
    // A small classified call is refused after its body, still before mint.
    expect(await alone(() => w.call("mcp", "create_attachment", upload(w, "busy.txt"), "busy-small"), refused)).toEqual(busy);

    // One slot free: a streamed large body takes it at the threshold and the classified upload uses it, never a second.
    const returned = probe.count("released");
    first.release();
    expect((await held[0]).answer).toMatchObject({ ok: true });
    await probe.reach("released", returned + 1);
    const oneFree = w.spec("mcp", "create_attachment", largeUpload(w, "one-free.bin"), "one-free");
    expect((await alone(async () => (await w.send("mcp", oneFree, "chunked")).answer, checked)).ok).toBe(true);
    second.release();
    expect((await held[1]).answer).toMatchObject({ ok: true });
    await probe.reach("released", returned + 3);
    expect(probe.held()).toBe(0);
    expect(await w.attachmentRows()).toBe(4);
    expect(await w.records()).toEqual(["late-declared account:bot completed", "late-streamed account:bot completed", "one-free account:bot completed", "order-api account:bot completed"]);
  }, 30_000);

  it("refuses a missing or invalid credential on API and MCP before either slot, with its ordinary 401 and no effect, while the private socket lists", async () => {
    const w = await world();
    /** The large requests a credential must pass before a slot: by path on API, by declared length, streamed count or classification on MCP. */
    const large: Array<[string, "api" | "mcp", (bearer: string | undefined, key: string) => Promise<Wire>]> = [
      ["API upload, declared length, no data", "api", (bearer, key) => headersOnly(w, presenting(w.spec("api", "create_attachment", largeUpload(w, `${key}.bin`), key), bearer))],
      ["API list, small body", "api", bearer => whole(w, presenting(w.spec("api", "attachments", listing(w)), bearer))],
      ["MCP upload, declared length, no data", "mcp", (bearer, key) => headersOnly(w, presenting(w.spec("mcp", "create_attachment", largeUpload(w, `${key}.bin`), key), bearer))],
      ["MCP upload, crossing chunk", "mcp", (bearer, key) => crossing(w, presenting(w.spec("mcp", "create_attachment", largeUpload(w, `${key}.bin`), key), bearer))],
      ["MCP list, classified after a small body", "mcp", bearer => whole(w, presenting(w.spec("mcp", "attachments", listing(w)), bearer))],
    ];
    const credentials: Array<[string, string | undefined, string]> = [
      ["missing", undefined, "credential_required"],
      ["unknown", w.agentToken(randomUUID()), "invalid_credential"],
      ["wrong secret", w.agentToken(w.credentialId), "invalid_credential"],
    ];
    /** One large request refused at its check: the ordinary answer, a closed connection, no slot taken or refused, no mint. */
    const refusedAtCheck = async ([shape, listener, run]: (typeof large)[number], bearer: string | undefined, key: string, expected: Answer) => {
      const wire = await alone(() => run(bearer, key), ["check", "finish"]);
      expect(w.decode(listener, wire), `${shape} ${key}`).toEqual(expected);
      expect(wire.status, `${shape} ${key}`).toBe(401);
      expect(wire.headers.connection, `${shape} ${key}`).toBe("close");
    };

    // A legitimate local list holds one slot throughout; the other stays free, so a request that skipped the check would take it.
    const local = w.hold("knowledge.attachments");
    const viaUnix = w.send("unix", w.spec("unix", "attachments", listing(w)));
    await local.entered;
    expect(probe.held()).toBe(1);
    for (const [label, bearer, reason] of credentials) {
      const expected = { api: await ordinaryRefusal(w, "api", bearer, reason), mcp: await ordinaryRefusal(w, "mcp", bearer, reason) };
      for (const [index, shape] of large.entries()) await refusedAtCheck(shape, bearer, `${label.replace(" ", "-")}-${index}`, expected[shape[1]]);
    }
    expect(probe.count("acquired")).toBe(1);
    expect(probe.count("refused")).toBe(0);

    // Both slots held by local lists: the credential still decides first, a 401 and never `listener_capacity`.
    const second = w.hold("knowledge.attachments");
    const againViaUnix = w.send("unix", w.spec("unix", "attachments", listing(w)));
    await second.entered;
    expect(probe.held()).toBe(2);
    for (const [label, bearer, reason] of credentials.slice(0, 2)) {
      const expected = { api: await ordinaryRefusal(w, "api", bearer, reason), mcp: await ordinaryRefusal(w, "mcp", bearer, reason) };
      for (const [index, shape] of large.entries()) await refusedAtCheck(shape, bearer, `full-${label}-${index}`, expected[shape[1]]);
    }
    expect(probe.count("refused")).toBe(0);
    // Positive control: the valid agent passes its check and meets the full budget.
    expect(await alone(async () => w.decode("mcp", await crossing(w, w.spec("mcp", "create_attachment", largeUpload(w, "full.bin"), "full-valid"))),
      ["check", "refused", "finish"])).toEqual(busy);

    // The private socket's lists, accepted meanwhile, complete; nothing anyone was refused wrote, retained or published anything.
    local.release(); second.release();
    for (const reply of [viaUnix, againViaUnix]) expect((await reply).answer).toMatchObject({ ok: true, value: { items: [] } });
    await probe.reach("released", 2);
    expect(probe.held()).toBe(0);
    expect(await w.attachmentRows()).toBe(0);
    expect(await w.records()).toEqual([]);
    expect(w.published).toEqual([]);

    // Positive controls with free slots: the valid agent is checked once, takes one slot and mints after the body, on API and MCP.
    const checked = ["check", "acquired", "mint", "finish", "released"];
    expect(await alone(async () => w.decode("api", await whole(w, w.spec("api", "create_attachment", largeUpload(w, "valid-api.bin"), "valid-api"))), checked))
      .toMatchObject({ ok: true });
    expect(await alone(async () => (await w.send("mcp", w.spec("mcp", "create_attachment", largeUpload(w, "valid-mcp.bin"), "valid-mcp"), "chunked")).answer, checked))
      .toMatchObject({ ok: true });
    expect(await alone(async () => (await w.send("unix", w.spec("unix", "attachments", listing(w)))).answer, ["acquired", "mint", "finish", "released"]))
      .toMatchObject({ ok: true, value: { items: expect.arrayContaining([expect.objectContaining({ filename: "valid-api.bin" }), expect.objectContaining({ filename: "valid-mcp.bin" })]) } });
    expect(await w.attachmentRows()).toBe(2);
    expect(await w.records()).toEqual(["valid-api account:bot completed", "valid-mcp account:bot completed"]);
    expect(w.published).toEqual([P, P]);
  }, 30_000);

  it("refuses at the ordinary mint after the body a credential revoked after its slot was taken, on API and MCP, with no effect", async () => {
    const w = await world();
    /** A large request whose slot is taken before the rest of its body: `written` bytes first, then the rest after the revocation. */
    const cases: Array<[string, "api" | "mcp", (key: string) => Spec, "declared" | "chunked", number]> = [
      ["API upload", "api", key => w.spec("api", "create_attachment", largeUpload(w, `${key}.bin`), key), "declared", 0],
      ["API list", "api", () => w.spec("api", "attachments", listing(w)), "declared", 0],
      ["MCP upload by declared length", "mcp", key => w.spec("mcp", "create_attachment", largeUpload(w, `${key}.bin`), key), "declared", 0],
      ["MCP upload by streamed count", "mcp", key => w.spec("mcp", "create_attachment", largeUpload(w, `${key}.bin`), key), "chunked", THRESHOLD + KIB],
    ];
    for (const [index, [label, listener, make, framing, written]] of cases.entries()) {
      const agent = await w.agentCredential();
      const request = presenting(make(`revoked-${index}`), agent.secret);
      const answer = await alone(async () => {
        const { call, reply } = w.open(request, framing);
        call.flushHeaders();
        if (written > 0) call.write(request.body.subarray(0, written));
        // The credential passed its check and the request holds a slot; it is revoked before the rest of the body.
        await probe.reach("acquired", index + 1);
        await agent.revoke();
        call.end(request.body.subarray(written));
        return w.decode(listener, await reply);
      }, ["check", "acquired", "mint", "finish", "released"]);
      // The same refusal as the ordinary path gives the revoked credential on a small read.
      expect(answer, label).toEqual(await ordinaryRefusal(w, listener, agent.secret, "invalid_credential"));
      // From now on its large requests are refused at the check, before either slot.
      const again = presenting(make(`revoked-again-${index}`), agent.secret);
      expect(await alone(async () => w.decode(listener, await headersOnly(w, again)), ["check", "finish"]), label).toEqual(answer);
    }
    expect(probe.count("refused")).toBe(0);
    expect(probe.held()).toBe(0);
    expect(await w.attachmentRows()).toBe(0);
    expect(await w.records()).toEqual([]);
    expect(w.published).toEqual([]);
  }, 30_000);
});

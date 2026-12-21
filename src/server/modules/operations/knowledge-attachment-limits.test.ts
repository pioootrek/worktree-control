// test-tier: heavy (network listeners, SQLite stores, 10 MiB transfers)
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { listenAdminSocket } from "@/server/admin-socket";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import { acquireControllerLock } from "@/server/controller-lock";
import { DEFAULT_ATTACHMENT_LIMITS } from "@/server/modules/knowledge";
import { createOperationsHttp, OPERATIONS_HTTP_LIMITS } from "@/server/transports/operations-http";
import { createOperationsMcp, OPERATIONS_MCP_REQUEST_ENVELOPE_BYTES, operationsMcpEnvelopeLimit } from "@/server/transports/operations-mcp";
import {
  KNOWLEDGE_ATTACHMENT_BATCH_BYTES, KNOWLEDGE_ATTACHMENT_MANIFEST_FILES, KNOWLEDGE_ATTACHMENT_UPLOAD_BYTES, knowledgeAttachmentResponseBytes,
} from "@/shared/contracts/knowledge-attachment-operations";
import type { KnowledgeAttachmentLimits } from "@/shared/contracts/knowledge-attachments";
import { OPERATOR_PRINCIPAL_ID } from "@/shared/contracts/operator-provenance";
import { iso, NOW } from "./adapters/credential-verifier-fixture";
import { knowledgeFixture, type GrantRows, type KnowledgeFixture } from "./knowledge-writes-fixture";

/**
 * D3-2c upper limits of the Knowledge attachment operations on the real
 * transports: the real composition (`buildOperationsRuntime`) with attachment
 * storage over the real SQLite store under strict admission and retention,
 * served by the real operations HTTP adapter (API, bearer agent), the real
 * admin socket behind the held controller lock (unix, local operator) and the
 * real operations MCP adapter (raw JSON-RPC and the SDK client). Synthetic
 * data only, in each case's own temporary data, state, key and object paths.
 *
 * Each case is its own world and runs alone, so its name measures its cost:
 *
 * - `file:` a 10 MiB upload and download on each transport (content, metadata,
 *   size, digest, no payload in retention, and on MCP both the text copy and
 *   structuredContent); 10 MiB + 1 refused before publication with no row;
 *   an upload request one byte over its 14,100,000-byte allowance refused by
 *   size on each transport.
 * - `manifest:` 10,000 entries with all five fields accepted under the
 *   largest record policy; a 10,000-file violation report above the default
 *   256 KiB response ceiling; 10,001 entries refused; a batch request one
 *   byte over 4 MiB refused by size.
 * - `ordinary:` operations without a request allowance, the download among
 *   them, keep the ordinary ceilings beside the attachment allowances.
 *
 * Large values are compared by size and SHA-256, never diffed whole. A
 * multi-megabyte body that the listener refuses by length is only declared,
 * never sent, so the refusal cannot race a connection reset; MCP reads its
 * whole message first, so its argument overflows are sent.
 *
 * Not covered here: small-request authorization, the concurrent lifetime of
 * the shared large slots, the operator CLI and the HTTP boundary
 * conformance, which have their own suites. Response overflows of the attachment operations are unreachable
 * with valid data (a filename has at most 255 characters and a listing page
 * 100 items), so only their released upper sizes are checked.
 */

const P = "project-a";
const AT = iso(NOW);
const KIB = 1024, MIB = 1024 * KIB;
/** The default and largest supported file limit. */
const FILE = 10 * MIB;
/** Base64 characters of 10 MiB, and also of 10 MiB + 1: that refusal is by decoded size, not by the transport. */
const FILE_BASE64 = 13_981_016;
const UPLOAD = KNOWLEDGE_ATTACHMENT_UPLOAD_BYTES;
const BATCH = KNOWLEDGE_ATTACHMENT_BATCH_BYTES;
const MANIFEST = KNOWLEDGE_ATTACHMENT_MANIFEST_FILES;
const OCTETS = "application/octet-stream";

/** Project grants rows, written directly: no release command grants a project role yet. */
const grants: GrantRows = {
  insert: (database, account, role, projectId) => database.prepare(
    "INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,?,'project',?,?)").run(account, role, projectId, AT),
  remove: (database, account, role) => {
    if (role) database.prepare("DELETE FROM account_grants WHERE account_id=? AND role=?").run(account, role);
    else database.prepare("DELETE FROM account_grants WHERE account_id=?").run(account);
  },
};
const fixtures: KnowledgeFixture[] = [];
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
  for (const f of fixtures.splice(0)) f.cleanup();
  vi.restoreAllMocks();
});

type Row = Record<string, unknown>;
/** One HTTP reply: its status and body, with the body's byte count. */
type Reply = { status: number; bytes: number; text: string };
/** One transport's answer: the released DTO, or the public fields of its refusal. */
type Answer = { ok: true; value: unknown } | { ok: false; error: unknown };
type Target = "api" | "unix" | "mcp";

const sha = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
/** SHA-256 of a value's JSON text: how large DTOs are compared. */
const digest = (value: unknown) => sha(JSON.stringify(value));
/** The value's JSON text, padded with trailing whitespace to exactly `bytes`. */
const padded = (value: unknown, bytes: number) => {
  const text = JSON.stringify(value);
  const missing = bytes - Buffer.byteLength(text);
  if (missing < 0) throw new Error("value larger than the padded size");
  return text + " ".repeat(missing);
};
const name = (index: number) => `evidence-${String(index).padStart(5, "0")}.bin`;
const tooLarge = { category: "payload_too_large", status: 413, reason: "request_too_large" };

/** The released DTO of a success; anything else fails with the (small) refusal. */
function value(answer: Answer): Row {
  if (!answer.ok) throw new Error(`expected a release, got ${JSON.stringify(answer.error)}`);
  return answer.value as Row;
}
/** The retained value of a released upload: exactly `{ value }`. */
function written(answer: Answer): Row {
  const body = value(answer);
  expect(Object.keys(body)).toEqual(["value"]);
  return body.value as Row;
}
const decodeHttp = (reply: Reply): Answer => {
  const body = JSON.parse(reply.text) as Row;
  if (reply.status === 200) return { ok: true, value: body };
  expect((body.error as Row | undefined)?.status).toBe(reply.status);
  return { ok: false, error: body.error };
};
const decodeMcp = (reply: Reply): Answer => {
  const body = JSON.parse(reply.text) as Row & { error?: { data?: unknown }; result?: { isError?: boolean; structuredContent?: Row } };
  if (reply.status !== 200) return { ok: false, error: (body.error as Row | undefined) };
  if (body.error) return { ok: false, error: body.error.data };
  if (body.result?.isError) return { ok: false, error: body.result.structuredContent?.error };
  return { ok: true, value: body.result?.structuredContent };
};
/** A refusal by size before the body is used: 413 `payload_too_large` / `request_too_large`. */
function refusedBySize(reply: Reply, label: string) {
  expect(reply.status, label).toBe(413);
  expect(JSON.parse(reply.text), label).toMatchObject({ error: tooLarge });
}

const upload = (recordId: string, filename: string, data: Buffer) =>
  ({ projectId: P, recordKind: "task", recordId, filename, mediaType: OCTETS, dataBase64: data.toString("base64"), sha256: sha(data) });
const metadata = (recordId: string, filename: string, size: number, sha256: string, createdBy: string) =>
  ({ id: expect.any(String), projectId: P, recordKind: "task", recordId, filename, mediaType: OCTETS, size, sha256, createdBy, createdAt: AT });
const manifest = (recordId: string, files: Row[]) => ({ projectId: P, recordKind: "task", recordId, files });

/** A download's DTO, checked by its keys, metadata, base64 length and decoded digest; never compared whole. */
function expectDownload(dto: Row, attachment: Row, data: Buffer) {
  expect(Object.keys(dto).sort()).toEqual(["attachment", "dataBase64", "disposition"]);
  expect(dto.attachment).toEqual(attachment);
  expect(dto.disposition).toBe("attachment");
  expect(typeof dto.dataBase64).toBe("string");
  const text = dto.dataBase64 as string;
  expect(text.length).toBe(FILE_BASE64);
  const bytes = Buffer.from(text, "base64");
  expect(bytes.byteLength).toBe(data.byteLength);
  expect(sha(bytes)).toBe(sha(data));
}

/** The 10,000-file report under the default policy: every file once in manifest order, then both project totals. */
function expectViolationReport(report: Row) {
  const { violations, ...rest } = report as Row & { violations: Row[] };
  expect(rest).toEqual({ policy: expect.objectContaining({ projectId: P, limits: DEFAULT_ATTACHMENT_LIMITS, used: { bytes: 0, files: 0 } }),
    accepted: false, incoming: { bytes: MANIFEST * (FILE + 1), files: MANIFEST }, replayedFiles: [], reservesCapacity: false, atomicUpload: false });
  expect(Array.isArray(violations)).toBe(true);
  expect(violations.length).toBe(MANIFEST + 2);
  // Counted, never diffed: each file violation has exactly its seven fields.
  const wrong = violations.slice(0, MANIFEST).filter((violation, index) => !(Object.keys(violation).length === 7
    && violation.constraint === "fileBytes" && violation.unit === "bytes" && violation.used === 0 && violation.limit === FILE
    && violation.incoming === FILE + 1 && violation.remaining === FILE && violation.filename === name(index))).length;
  expect(wrong).toBe(0);
  expect(violations.slice(MANIFEST)).toEqual([
    { constraint: "projectBytes", unit: "bytes", used: 0, limit: DEFAULT_ATTACHMENT_LIMITS.projectBytes, incoming: MANIFEST * (FILE + 1), remaining: DEFAULT_ATTACHMENT_LIMITS.projectBytes },
    { constraint: "projectFiles", unit: "records", used: 0, limit: DEFAULT_ATTACHMENT_LIMITS.projectFiles, incoming: MANIFEST, remaining: DEFAULT_ATTACHMENT_LIMITS.projectFiles },
  ]);
}

/**
 * One case's world: the real composition with attachment storage under
 * `limits` (the installation defaults unless given), two Knowledge projects
 * and nothing else, mounted on the operations API, the operations MCP
 * listener and the admin socket behind the held controller lock.
 */
async function world(limits: KnowledgeAttachmentLimits = DEFAULT_ATTACHMENT_LIMITS) {
  const f = await knowledgeFixture("better-auth", { grants }); fixtures.push(f);
  const objects = join(f.root, "objects");
  const published: string[] = [];
  const composed = buildOperationsRuntime({ ...f.runtimeOptions(), knowledge: { changed: (projectId: string) => { published.push(projectId); } },
    attachments: { objectDirectory: objects, limits } });
  if (!composed.supported) throw new Error("expected a supported mode");
  const ports = {} as Record<"api" | "mcp", number>;
  const listen = async (listener: keyof typeof ports, handler: (request: IncomingMessage, response: ServerResponse) => void) => {
    const server = createServer(handler);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
    ports[listener] = (server.address() as AddressInfo).port;
  };
  const httpAdapter = createOperationsHttp({ runtime: composed, listener: "api" });
  await listen("api", (request, response) => { void httpAdapter.handle(request, response); });
  cleanups.push(async () => { httpAdapter.stop(); await httpAdapter.drain(); });
  const mcpAdapter = createOperationsMcp({ runtime: composed });
  await listen("mcp", (request, response) => { void mcpAdapter.handle(request, response); });
  cleanups.push(async () => { mcpAdapter.stop(); await mcpAdapter.drain(); });
  // The controller's lock and private socket at the installation's own paths, as for a running controller.
  const lock = acquireControllerLock(f.paths.controllerLockPath);
  cleanups.push(() => lock.release());
  const adminSocket = await listenAdminSocket(f.paths.adminSocketPath, vi.fn(), composed);
  cleanups.push(() => adminSocket.close());

  const where = (target: Target) => target === "unix" ? { socketPath: f.paths.adminSocketPath } : { host: "127.0.0.1", port: ports[target] };
  const pathOf = (target: Target, operation: string) => target === "mcp" ? "/mcp/operations" : `/api/operations/${operation}`;
  const headersOf = (target: Target, secret?: string, key?: string): Record<string, string> => ({
    "Content-Type": "application/json",
    ...(target === "mcp" ? { Accept: "application/json, text/event-stream" } : {}),
    ...(secret === undefined ? {} : { Authorization: `Bearer ${secret}` }),
    ...(key === undefined ? {} : { "Idempotency-Key": key }),
  });
  /**
   * One POST. `body` is sent whole; `{ declared }` sends only the headers with
   * that Content-Length and closes the request once the refusal arrived.
   */
  const send = (target: Target, path: string, body: string | { declared: number }, headers: Record<string, string>) => new Promise<Reply>((resolve, reject) => {
    const declared = typeof body === "string" ? undefined : body.declared;
    const outgoing = httpRequest({ ...where(target), path, method: "POST", headers: declared === undefined ? headers : { ...headers, "Content-Length": String(declared) } }, response => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk)); response.on("error", reject);
      response.on("end", () => {
        const buffer = Buffer.concat(chunks);
        resolve({ status: response.statusCode!, bytes: buffer.byteLength, text: buffer.toString("utf8") });
        if (declared !== undefined) outgoing.destroy();
      });
    });
    // After the reply, closing a request whose body was never sent is no failure of this one (the promise is settled).
    outgoing.on("error", reject);
    if (typeof body === "string") outgoing.end(body); else outgoing.flushHeaders();
  });
  const text = (input: Row | string) => typeof input === "string" ? input : JSON.stringify(input);
  /** One operation on the API listener as bearer `secret`; `key` is the Idempotency-Key header. */
  const api = (operation: string, input: Row | string, secret: string, key?: string) => send("api", pathOf("api", operation), text(input), headersOf("api", secret, key));
  /** One raw request on the private socket: the local operator, no credential. */
  const unix = (operation: string, input: Row | string, key?: string) => send("unix", pathOf("unix", operation), text(input), headersOf("unix", undefined, key));
  /** Headers only, declaring `bytes` of body: the listener decides by the declared length. */
  const declared = (target: Target, operation: string, bytes: number, secret?: string) => send(target, pathOf(target, operation), { declared: bytes }, headersOf(target, secret));
  let rpcId = 0;
  /** A `tools/call` message of `tool` with `args`, under a fresh numeric ID. */
  const call = (tool: string, args: Row) => ({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name: tool, arguments: args } });
  /** One raw JSON-RPC message on the operations MCP listener as bearer `secret`. */
  const rpc = (message: Row | string, secret: string) => send("mcp", pathOf("mcp", ""), text(message), headersOf("mcp", secret));
  /** One stateless `tools/call` of `knowledge_<name>`; `key` is the reserved idempotencyKey argument. */
  const mcp = async (toolName: string, input: Row, secret: string, key?: string) =>
    decodeMcp(await rpc(call(`knowledge_${toolName}`, key === undefined ? input : { ...input, idempotencyKey: key }), secret));
  /** An SDK client of the operations MCP listener as bearer `secret`. */
  const client = async (secret: string) => {
    const c = new Client({ name: "knowledge-attachment-limits", version: "1" }); cleanups.push(() => c.close());
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${ports.mcp}/mcp/operations`), { requestInit: { headers: { Authorization: `Bearer ${secret}` } } }));
    return c;
  };
  /** One SDK `callTool` of `knowledge_<name>` that must succeed: its one text copy and its structuredContent. */
  const tool = async (c: Client, toolName: string, args: Row): Promise<{ text: string; structured: Row }> => {
    const result = await c.callTool({ name: `knowledge_${toolName}`, arguments: args });
    if (result.isError) throw new Error(`knowledge_${toolName} refused: ${JSON.stringify(result.structuredContent)}`);
    const content = result.content as Array<{ type: string; text: string }>;
    expect(content.map(each => each.type)).toEqual(["text"]);
    return { text: content[0]!.text, structured: result.structuredContent as Row };
  };
  /** An agent account with an active token and the operator role on project A; returns its bearer secret. */
  const agent = async (id: string) => { await f.agent(id, [["operator", P]]); return f.agents.get(id)!; };
  /** A task of project A, through the mounted content operation on the API, unkeyed (no retained record). */
  const task = async (secret: string) =>
    written(decodeHttp(await api("knowledge.create_task", { projectId: P, title: "Collect evidence", description: "Attach the proof." }, secret))).id as string;
  /** The same task through the private socket, as the local operator. */
  const operatorTask = async () =>
    written(decodeHttp(await unix("knowledge.create_task", { projectId: P, title: "Collect evidence", description: "Attach the proof." }))).id as string;
  /** Sizes of the published objects, in no particular order. */
  const objectSizes = () => existsSync(objects)
    ? (readdirSync(objects, { recursive: true }) as string[]).map(entry => join(objects, entry)).filter(path => statSync(path).isFile()).map(path => statSync(path).size)
    : [];
  const attachmentRows = () => f.admitted(() => (f.database.prepare("SELECT count(*) AS n FROM knowledge_attachments").get() as { n: number }).n);
  /**
   * The retained records of `key`, reduced to what matters: the state, whether
   * all its JSON fits 4 KiB, whether any of three slices of the payload's
   * base64 appears in it, and whether it names the payload's digest.
   */
  const retained = async (key: string, data: Buffer) => {
    const base64 = data.toString("base64"), middle = base64.length >> 1;
    const probes = [base64.slice(0, 64), base64.slice(middle, middle + 64), base64.slice(-64)];
    const rows = await f.admitted(() => f.database.prepare(
      "SELECT state, resources_json AS resources, result_json AS result, transitions_json AS transitions FROM operation_idempotency WHERE idempotency_key=?")
      .all(key) as Array<{ state: string; resources: string; result: string | null; transitions: string | null }>);
    return rows.map(row => {
      const json = `${row.resources}${row.result ?? ""}${row.transitions ?? ""}`;
      return { state: row.state, small: Buffer.byteLength(json) < 4 * KIB, payload: probes.some(probe => json.includes(probe)), digest: json.includes(sha(data)) };
    });
  };
  return { f, published, api, unix, declared, call, rpc, mcp, client, tool, agent, task, operatorTask, objectSizes, attachmentRows, retained };
}

describe("Knowledge attachment file bounds on real transports (D3-2c)", () => {
  it("file: the API stores a 10 MiB upload sent as a body of exactly 14,100,000 bytes, returns the same bytes and retains metadata only", async () => {
    const w = await world();
    const bot = await w.agent("bot");
    const T = await w.task(bot);
    w.published.length = 0;
    const data = randomBytes(FILE);
    const input = upload(T, "upper-api.bin", data);
    expect(input.dataBase64.length).toBe(FILE_BASE64);
    const body = padded(input, UPLOAD);
    expect(Buffer.byteLength(body)).toBe(14_100_000);

    const first = decodeHttp(await w.api("knowledge.create_attachment", body, bot, "upper-api"));
    const saved = written(first);
    expect(saved).toEqual(metadata(T, "upper-api.bin", FILE, sha(data), "bot"));
    expect(w.objectSizes()).toEqual([FILE]);
    expect(await w.retained("upper-api", data)).toEqual([{ state: "completed", small: true, payload: false, digest: true }]);

    // The download: one reply above the default ceiling and within the operation's own, the same bytes back.
    const downloaded = await w.api("knowledge.attachment", { projectId: P, attachmentId: saved.id as string }, bot);
    expect(downloaded.status).toBe(200);
    expect(downloaded.bytes).toBeGreaterThan(FILE_BASE64);
    expect(downloaded.bytes).toBeLessThanOrEqual(knowledgeAttachmentResponseBytes("attachment"));
    expectDownload(value(decodeHttp(downloaded)), saved, data);
    expect(value(decodeHttp(await w.api("knowledge.attachments", { projectId: P, recordKind: "task", recordId: T }, bot)))).toEqual({ items: [saved], nextOffset: null });
    expect(value(decodeHttp(await w.api("knowledge.attachment_policy", { projectId: P }, bot))))
      .toMatchObject({ projectId: P, limits: DEFAULT_ATTACHMENT_LIMITS, used: { bytes: FILE, files: 1 }, largestFileBytes: FILE, exceeded: [] });

    // The same key replays the retained metadata: no second object, row or notification.
    expect(decodeHttp(await w.api("knowledge.create_attachment", body, bot, "upper-api"))).toEqual(first);
    expect(w.objectSizes()).toEqual([FILE]);
    expect(await w.attachmentRows()).toBe(1);
    expect(await w.f.records()).toEqual(["upper-api account:bot completed"]);
    expect(w.published).toEqual([P]);
    expect(await w.f.legacyIdempotency()).toBe(0);
  }, 60_000);

  it("file: the private socket stores a 10 MiB upload of exactly 14,100,000 bytes for the local operator and returns the same bytes", async () => {
    const w = await world();
    const T = await w.operatorTask();
    w.published.length = 0;
    const data = randomBytes(FILE);
    const body = padded(upload(T, "upper-unix.bin", data), UPLOAD);
    expect(Buffer.byteLength(body)).toBe(14_100_000);

    const saved = written(decodeHttp(await w.unix("knowledge.create_attachment", body, "upper-unix")));
    expect(saved).toEqual(metadata(T, "upper-unix.bin", FILE, sha(data), OPERATOR_PRINCIPAL_ID));
    expect(w.objectSizes()).toEqual([FILE]);
    expect(await w.retained("upper-unix", data)).toEqual([{ state: "completed", small: true, payload: false, digest: true }]);

    const downloaded = await w.unix("knowledge.attachment", { projectId: P, attachmentId: saved.id as string });
    expect(downloaded.status).toBe(200);
    expect(downloaded.bytes).toBeGreaterThan(FILE_BASE64);
    expect(downloaded.bytes).toBeLessThanOrEqual(knowledgeAttachmentResponseBytes("attachment"));
    expectDownload(value(decodeHttp(downloaded)), saved, data);
    expect(await w.attachmentRows()).toBe(1);
    expect(await w.f.records()).toEqual(["upper-unix operator completed"]);
    expect(w.published).toEqual([P]);
  }, 60_000);

  it("file: MCP stores a 10 MiB upload through the SDK and returns it as both the text copy and structuredContent, within the SDK envelope", async () => {
    const w = await world();
    const bot = await w.agent("bot");
    const T = await w.task(bot);
    w.published.length = 0;
    const c = await w.client(bot);
    const data = randomBytes(FILE);

    const stored = await w.tool(c, "create_attachment", { ...upload(T, "upper-mcp.bin", data), idempotencyKey: "upper-mcp" });
    expect(Object.keys(stored.structured)).toEqual(["value"]);
    expect(JSON.parse(stored.text)).toEqual(stored.structured);
    const saved = stored.structured.value as Row;
    expect(saved).toEqual(metadata(T, "upper-mcp.bin", FILE, sha(data), "bot"));
    expect(w.objectSizes()).toEqual([FILE]);
    expect(await w.retained("upper-mcp", data)).toEqual([{ state: "completed", small: true, payload: false, digest: true }]);

    // Both copies of the download, each by size and digest; the text is the released DTO within the operation's ceiling.
    const downloaded = await w.tool(c, "attachment", { projectId: P, attachmentId: saved.id as string });
    expect(Buffer.byteLength(downloaded.text)).toBeGreaterThan(FILE_BASE64);
    expect(Buffer.byteLength(downloaded.text)).toBeLessThanOrEqual(knowledgeAttachmentResponseBytes("attachment"));
    expectDownload(JSON.parse(downloaded.text) as Row, saved, data);
    expectDownload(downloaded.structured, saved, data);
    // On the wire one JSON-RPC answer carries both copies: past twice the base64, within the SDK envelope budget of the call.
    const message = w.call("knowledge_attachment", { projectId: P, attachmentId: saved.id as string });
    const raw = await w.rpc(message, bot);
    expect(raw.status).toBe(200);
    expect(raw.bytes).toBeGreaterThan(2 * FILE_BASE64);
    expect(raw.bytes).toBeLessThanOrEqual(operationsMcpEnvelopeLimit(knowledgeAttachmentResponseBytes("attachment"), message.id));
    expectDownload(value(decodeMcp(raw)), saved, data);

    expect(await w.attachmentRows()).toBe(1);
    expect(await w.f.records()).toEqual(["upper-mcp account:bot completed"]);
    expect(w.published).toEqual([P]);
  }, 60_000);

  it("file: 10 MiB plus one byte is refused on the API, the socket and MCP before any object, row or retained record exists", async () => {
    const w = await world();
    const bot = await w.agent("bot");
    const T = await w.task(bot);
    w.published.length = 0;
    const over = upload(T, "over.bin", Buffer.alloc(FILE + 1, 1));
    expect(over.dataBase64.length).toBe(FILE_BASE64);

    const viaApi = decodeHttp(await w.api("knowledge.create_attachment", over, bot, "over-api"));
    expect(viaApi).toMatchObject({ ok: false, error: { category: "payload_too_large", status: 413, reason: "limit_exceeded", effect: "not_started" } });
    expect(JSON.stringify(viaApi)).not.toMatch(/violations|recovery|over\.bin/);
    expect(decodeHttp(await w.unix("knowledge.create_attachment", over, "over-unix"))).toEqual(viaApi);
    expect(await w.mcp("create_attachment", over, bot, "over-mcp")).toEqual(viaApi);

    expect(w.objectSizes()).toEqual([]);
    expect(await w.attachmentRows()).toBe(0);
    expect(await w.f.records()).toEqual([]);
    expect(w.published).toEqual([]);
    expect(value(decodeHttp(await w.api("knowledge.attachment_policy", { projectId: P }, bot)))).toMatchObject({ used: { bytes: 0, files: 0 } });
  }, 60_000);

  it("file: an upload request one byte over 14,100,000 is refused by size on the API, the socket and MCP, and MCP passes exactly that many argument bytes", async () => {
    const w = await world();
    const bot = await w.agent("bot");
    // API and socket: the declared length alone decides, before any body byte is read.
    refusedBySize(await w.declared("api", "knowledge.create_attachment", UPLOAD + 1, bot), "API");
    refusedBySize(await w.declared("unix", "knowledge.create_attachment", UPLOAD + 1), "socket");
    // MCP: the listener reads at most the upload allowance plus the 4 KiB envelope.
    refusedBySize(await w.declared("mcp", "", UPLOAD + OPERATIONS_MCP_REQUEST_ENVELOPE_BYTES + 1, bot), "MCP listener");
    // MCP then measures the compact arguments: exactly the allowance reaches the operation, whose parser refuses
    // base64 above 14,000,000 characters; one byte more is refused by size.
    const args = (bytes: number) => {
      const base = { projectId: P, recordKind: "task", recordId: "task-1", filename: "size.bin", mediaType: OCTETS, idempotencyKey: "size-mcp", dataBase64: "" };
      return { ...base, dataBase64: "A".repeat(bytes - Buffer.byteLength(JSON.stringify(base))) };
    };
    for (const bytes of [UPLOAD, UPLOAD + 1]) expect(Buffer.byteLength(JSON.stringify(args(bytes)))).toBe(bytes);
    const atLimit = await w.rpc(w.call("knowledge_create_attachment", args(UPLOAD)), bot);
    expect(atLimit.status).toBe(200);
    expect(decodeMcp(atLimit)).toMatchObject({ ok: false, error: { category: "invalid_request", status: 400, reason: "invalid_input", effect: "not_started" } });
    refusedBySize(await w.rpc(w.call("knowledge_create_attachment", args(UPLOAD + 1)), bot), "MCP arguments");

    expect(w.objectSizes()).toEqual([]);
    expect(await w.attachmentRows()).toBe(0);
    expect(await w.f.records()).toEqual([]);
  }, 60_000);
});

describe("Knowledge attachment manifest bounds on real transports (D3-2c)", () => {
  it("manifest: 10,000 entries with all five fields are accepted whole on the API, the socket and MCP under the largest record policy", async () => {
    const limits = { fileBytes: FILE, projectBytes: 1024 * MIB, projectFiles: MANIFEST };
    const w = await world(limits);
    const bot = await w.agent("bot");
    const T = await w.task(bot);
    w.published.length = 0;
    // Every entry declares a retry key and media type: each key is looked up, and none names a committed upload.
    const files = Array.from({ length: MANIFEST }, (_, index) =>
      ({ filename: name(index), size: 1, sha256: sha(name(index)), mediaType: OCTETS, idempotencyKey: `retry-${index}` }));
    const input = manifest(T, files);
    const bytes = Buffer.byteLength(JSON.stringify(input));
    expect(bytes).toBeGreaterThan(MIB);
    expect(bytes).toBeLessThanOrEqual(BATCH);

    const checked = value(decodeHttp(await w.api("knowledge.check_attachment_batch", input, bot)));
    expect(checked).toEqual({ policy: expect.objectContaining({ projectId: P, limits, used: { bytes: 0, files: 0 }, exceeded: [] }),
      accepted: true, incoming: { bytes: MANIFEST, files: MANIFEST }, violations: [], replayedFiles: [], reservesCapacity: false, atomicUpload: false });
    expect(value(decodeHttp(await w.unix("knowledge.check_attachment_batch", input)))).toEqual(checked);
    const viaSdk = await w.tool(await w.client(bot), "check_attachment_batch", input);
    expect(viaSdk.structured).toEqual(checked);
    expect(JSON.parse(viaSdk.text)).toEqual(checked);

    // A check reserves and retains nothing.
    expect(w.objectSizes()).toEqual([]);
    expect(await w.attachmentRows()).toBe(0);
    expect(await w.f.records()).toEqual([]);
    expect(w.published).toEqual([]);
  }, 60_000);

  it("manifest: a 10,000-file violation report beyond the default 256 KiB response ceiling is released whole on the API, the socket and MCP", async () => {
    const w = await world();
    const bot = await w.agent("bot");
    const T = await w.task(bot);
    w.published.length = 0;
    const input = manifest(T, Array.from({ length: MANIFEST }, (_, index) => ({ filename: name(index), size: FILE + 1, sha256: sha(name(index)) })));

    const viaApi = await w.api("knowledge.check_attachment_batch", input, bot);
    expect(viaApi.status).toBe(200);
    expect(viaApi.bytes).toBeGreaterThan(OPERATIONS_HTTP_LIMITS.responseBytes);
    expect(viaApi.bytes).toBeLessThanOrEqual(knowledgeAttachmentResponseBytes("check_attachment_batch"));
    const report = value(decodeHttp(viaApi));
    expectViolationReport(report);
    const viaSocket = await w.unix("knowledge.check_attachment_batch", input);
    expect(viaSocket.status).toBe(200);
    expect(digest(value(decodeHttp(viaSocket)))).toBe(digest(report));
    // The SDK result: the text copy and structuredContent are each the whole report.
    const viaSdk = await w.tool(await w.client(bot), "check_attachment_batch", input);
    expect(Buffer.byteLength(viaSdk.text)).toBeGreaterThan(OPERATIONS_HTTP_LIMITS.responseBytes);
    expect(digest(viaSdk.structured)).toBe(digest(report));
    expect(digest(JSON.parse(viaSdk.text))).toBe(digest(report));

    expect(await w.attachmentRows()).toBe(0);
    expect(await w.f.records()).toEqual([]);
    expect(w.published).toEqual([]);
  }, 60_000);

  it("manifest: 10,001 entries are one invalid-input refusal on the API, the socket and MCP", async () => {
    const w = await world();
    const bot = await w.agent("bot");
    const T = await w.task(bot);
    const input = manifest(T, Array.from({ length: MANIFEST + 1 }, (_, index) => ({ filename: name(index), size: 1, sha256: sha(name(index)) })));
    expect(Buffer.byteLength(JSON.stringify(input))).toBeLessThanOrEqual(BATCH);

    const viaApi = decodeHttp(await w.api("knowledge.check_attachment_batch", input, bot));
    expect(viaApi).toMatchObject({ ok: false, error: { category: "invalid_request", status: 400, reason: "invalid_input", effect: null } });
    expect(decodeHttp(await w.unix("knowledge.check_attachment_batch", input))).toEqual(viaApi);
    expect(await w.mcp("check_attachment_batch", input, bot)).toEqual(viaApi);
    expect(await w.f.records()).toEqual([]);
  }, 60_000);

  it("manifest: a batch request one byte over 4 MiB is refused by size on the API, the socket and MCP, and exactly 4 MiB reaches the check", async () => {
    const w = await world();
    const bot = await w.agent("bot");
    const T = await w.task(bot);
    const input = manifest(T, [{ filename: "proof.bin", size: 1, sha256: sha("proof") }]);
    const accepted = { accepted: true, incoming: { bytes: 1, files: 1 }, violations: [] };
    // At the ceiling: a valid manifest padded with whitespace to exactly 4 MiB is checked on API and socket.
    expect(value(decodeHttp(await w.api("knowledge.check_attachment_batch", padded(input, BATCH), bot)))).toMatchObject(accepted);
    expect(value(decodeHttp(await w.unix("knowledge.check_attachment_batch", padded(input, BATCH))))).toMatchObject(accepted);
    // One byte more: the declared length is refused before any body byte is read.
    refusedBySize(await w.declared("api", "knowledge.check_attachment_batch", BATCH + 1, bot), "API");
    refusedBySize(await w.declared("unix", "knowledge.check_attachment_batch", BATCH + 1), "socket");
    // MCP measures the compact arguments: exactly 4 MiB reaches the operation, whose parser refuses the oversized
    // filename; one byte more is refused by size.
    const args = (bytes: number) => {
      const base = manifest(T, [{ filename: "", size: 1, sha256: sha("proof") }]);
      return manifest(T, [{ filename: "f".repeat(bytes - Buffer.byteLength(JSON.stringify(base))), size: 1, sha256: sha("proof") }]);
    };
    for (const bytes of [BATCH, BATCH + 1]) expect(Buffer.byteLength(JSON.stringify(args(bytes)))).toBe(bytes);
    const atLimit = await w.rpc(w.call("knowledge_check_attachment_batch", args(BATCH)), bot);
    expect(atLimit.status).toBe(200);
    expect(decodeMcp(atLimit)).toMatchObject({ ok: false, error: { category: "invalid_request", status: 400, reason: "invalid_input", effect: null } });
    refusedBySize(await w.rpc(w.call("knowledge_check_attachment_batch", args(BATCH + 1)), bot), "MCP arguments");
    expect(await w.f.records()).toEqual([]);
  }, 60_000);
});

describe("Ordinary request ceilings beside the attachment allowances (D3-2c)", () => {
  it("ordinary: the policy read, the download request, a content write and a project read keep their own ceilings on the API, the socket and MCP", async () => {
    const w = await world();
    const bot = await w.agent("bot");
    const ordinary = OPERATIONS_HTTP_LIMITS.bodyBytes, socket = Math.min(OPERATIONS_HTTP_LIMITS.bodyBytes, OPERATIONS_HTTP_LIMITS.unixBodyBytes);
    expect([ordinary, socket]).toEqual([64 * KIB, 16 * KIB]);
    const policyInput = { projectId: P };

    // At its ceiling the policy read answers with one DTO on every listener.
    const policy = value(decodeHttp(await w.api("knowledge.attachment_policy", padded(policyInput, ordinary), bot)));
    expect(policy).toMatchObject({ projectId: P, limits: DEFAULT_ATTACHMENT_LIMITS, used: { bytes: 0, files: 0 } });
    expect(value(decodeHttp(await w.unix("knowledge.attachment_policy", padded(policyInput, socket))))).toEqual(policy);
    expect(value(decodeMcp(await w.rpc(padded(w.call("knowledge_attachment_policy", policyInput), ordinary), bot)))).toEqual(policy);
    // One byte more is refused by size.
    refusedBySize(await w.api("knowledge.attachment_policy", padded(policyInput, ordinary + 1), bot), "policy on API");
    refusedBySize(await w.unix("knowledge.attachment_policy", padded(policyInput, socket + 1)), "policy on the socket");
    refusedBySize(await w.rpc(padded(w.call("knowledge_attachment_policy", policyInput), ordinary + 1), bot), "policy on MCP");

    // The download's 14,100,000-byte response allowance does not widen its request.
    const download = { projectId: P, attachmentId: "missing" };
    refusedBySize(await w.api("knowledge.attachment", padded(download, ordinary + 1), bot), "download on API");
    refusedBySize(await w.unix("knowledge.attachment", padded(download, socket + 1)), "download on the socket");
    refusedBySize(await w.rpc(padded(w.call("knowledge_attachment", download), ordinary + 1), bot), "download on MCP");
    // Neither a content write (256 KiB) nor a project read (the default) borrows the upload's allowance.
    refusedBySize(await w.api("knowledge.create_task", padded({ projectId: P, title: "Large", description: "Too large." }, 256 * KIB + 1), bot), "content write on API");
    refusedBySize(await w.api("project.status", padded({ projectId: P }, ordinary + 1), bot), "project read on API");
    refusedBySize(await w.rpc(padded(w.call("project_status", { projectId: P }), ordinary + 1), bot), "project read on MCP");

    expect(await w.attachmentRows()).toBe(0);
    expect(await w.f.records()).toEqual([]);
    expect(w.published).toEqual([]);
  }, 60_000);
});

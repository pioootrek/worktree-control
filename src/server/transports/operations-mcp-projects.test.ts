// test-tier: heavy (network listeners)
import { createServer, request as httpRequest, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { OperationError, publicError } from "../modules/operations";
import { STORED_REGISTRATION_NAME_JSON_BYTES, STORED_REGISTRATION_NAME_MAX_LENGTH } from "../bootstrap/project-mutations";
import { AUTOMATIC_PORT_RANGE, EXPLICIT_PORT_RANGE } from "../prepare-project-registration";
import { parseProjectMutation, projectMutationIds, REGISTRATION_PORT_MAX, REGISTRATION_PORT_MIN, type ProjectMutationId } from "@/shared/contracts/project-mutations";
import { OPERATIONS_HTTP_LIMITS, type OperationsHttpRuntime } from "./operations-http";
import { createOperationsMcp, MCP_IDEMPOTENCY_ARGUMENT, OPERATIONS_MCP_ENVELOPE_OVERHEAD, OPERATIONS_MCP_REQUEST_ENVELOPE_BYTES, OPERATIONS_MCP_TOOLS } from "./operations-mcp";
import { isLargeOperation, OPERATIONS_LARGE_BODY_BYTES } from "./operations-large-body";

/**
 * D3-3b on `/mcp/operations`: the six project and registration mutations and
 * `project_status`'s `afterRegistrationId`, through the real adapter over a
 * stub composition. The stub's mutation release stands for the runner: it
 * parses with the real contract parser, records the input and the key it was
 * handed separately, stages and commits. Every call is logged in order, so a
 * test can show what ran before the release (the runner's own authorization,
 * preparation and commit order are covered by its suites).
 *
 * Sizes: `project_create` and `registration_attach` carry a Godot Web
 * configuration and take the shared 256 KiB allowance of
 * `OPERATIONS_HTTP_LIMITS.operationBodyBytes` plus the MCP envelope, keyed by
 * the exact tool classification and without a large slot. The other four
 * mutations, and every message that is not a classified call of those two,
 * keep the default 64 KiB request ceiling. A move's answer with the widest
 * stored name (224 KiB as a JSON string) fits the default response ceiling
 * and the fixed MCP envelope bound.
 */
const KIB = 1024;
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

type Reply = { status: number; bytes: number; body: Record<string, unknown> };
type Released = { operation: string; input: unknown; key: unknown };
type MutationOptions = { idempotencyKey?: unknown; stage?: (value: object) => Promise<void>; commit: (value: object) => void };
type ReadOptions = { commit: (dto: object) => void };

const toolOf = (operation: string) => {
  const tool = OPERATIONS_MCP_TOOLS.find(each => each.operation === operation);
  if (!tool) throw new Error(`no tool for ${operation}`);
  return tool;
};
const isMutation = (id: string): id is ProjectMutationId => (projectMutationIds as readonly string[]).includes(id);

/**
 * A stub composition. `mint` succeeds unless `refuseMint`; the describe witness releases `{ fullAuthority }`;
 * `project.status` releases a fixed DTO and records its raw input; a project mutation parses with the real
 * contract, records `{ operation, input, key }` and releases `answerOf(id)` (default `{ operation }`; not `valueOf`, which every object inherits).
 */
async function adapter(options: { fullAuthority?: boolean; refuseMint?: boolean; answerOf?: (id: ProjectMutationId) => object } = {}) {
  const ids = ["session.describe", "project.status", ...projectMutationIds];
  const events: string[] = [];
  const released: Released[] = [];
  const statusInputs: unknown[] = [];
  // Each large-request credential check: asked only before a large slot is taken.
  const largeChecks = { count: 0 };
  const operationOf = (id: string) => ({ id, kind: isMutation(id) ? "mutation" : "read",
    parse: (raw: unknown) => isMutation(id) ? parseProjectMutation(id, raw) : raw });
  const invalid = publicError(new OperationError("invalid_request", "invalid_input"));
  const runtime = {
    supported: true,
    mint: async () => {
      events.push("mint");
      return options.refuseMint ? { ok: false, error: publicError(new OperationError("unauthenticated", "invalid_credential")) } : { ok: true, context: {} };
    },
    largeRequestCredentials: () => { largeChecks.count++; return { ok: true }; },
    eligible: () => true,
    providerSessionEligibility: () => "eligible",
    runtime: { now: () => Date.now() },
    registry: { get: (id: string) => ids.includes(id) ? operationOf(id) : undefined, idsOn: () => ids },
    runner: {
      readRelease: async (operation: ReturnType<typeof operationOf>, _context: unknown, input: unknown, release: ReadOptions) => {
        events.push(`read:${operation.id}`);
        if (operation.id === "session.describe") release.commit({ fullAuthority: options.fullAuthority === true });
        else if (operation.id === "project.status") {
          statusInputs.push(input);
          release.commit({ projectId: "project-a", name: "Alpha", status: "active", revision: 3, writable: true, compact: false, registrations: [], registrationsTruncated: false });
        } else return { status: "refused", error: invalid };
        return { status: "committed" };
      },
      queryRelease: async () => ({ status: "refused", error: invalid }),
      mutationRelease: async (operation: ReturnType<typeof operationOf>, _context: unknown, input: unknown, release: MutationOptions) => {
        events.push(`mutation:${operation.id}`);
        try { operation.parse(input); } catch { return { status: "refused", error: invalid }; }
        released.push({ operation: operation.id, input, key: release.idempotencyKey });
        const value = options.answerOf?.(operation.id as ProjectMutationId) ?? { operation: operation.id };
        try { await release.stage?.(value); } catch (error) { return { status: "refused", error: publicError(error) }; }
        release.commit(value);
        return { status: "committed" };
      },
    },
  } as unknown as OperationsHttpRuntime;
  const mcp = createOperationsMcp({ runtime });
  const server: HttpServer = createServer((request, response) => { void mcp.handle(request, response); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => { mcp.stop(); await mcp.drain(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  // A refusal before the body is not drained and closes its connection, so an error after a response began is ignored.
  const send = (text: string) => new Promise<Reply>((resolve, reject) => {
    let answered = false;
    const call = httpRequest({ host: "127.0.0.1", port: (server.address() as AddressInfo).port, path: "/mcp/operations", method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" } }, response => {
      answered = true;
      const chunks: Buffer[] = []; response.on("data", chunk => chunks.push(chunk)); response.on("error", reject);
      response.on("end", () => {
        const buffer = Buffer.concat(chunks);
        try { resolve({ status: response.statusCode!, bytes: buffer.byteLength, body: JSON.parse(buffer.toString("utf8")) as Record<string, unknown> }); } catch (error) { reject(error); }
      });
    });
    call.on("error", error => { if (!answered) reject(error); }); call.end(text);
  });
  return { events, released, statusInputs, largeChecks, send };
}

const call = (name: string, args: unknown, id: number | string = 1, params: Record<string, unknown> = {}) =>
  ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args, ...params } });
/** The message's JSON text, padded with trailing whitespace to exactly `bytes`. */
const padded = (message: unknown, bytes: number) => {
  const text = JSON.stringify(message);
  const missing = bytes - Buffer.byteLength(text);
  if (missing < 0) throw new Error("message larger than the padded size");
  return text + " ".repeat(missing);
};

/** One valid input per mutation, as the contract parses it (no defaults left to add). */
const VALID: Readonly<Record<ProjectMutationId, Record<string, unknown>>> = {
  "project.create": { name: "Alpha" },
  "project.archive": { projectId: "project-a", expectedRevision: 3 },
  "project.restore": { projectId: "project-a", expectedRevision: 4 },
  "registration.attach": { projectId: "project-a", name: "alpha-2", repositoryPath: "/srv/alpha-2", port: 3002, launchPreset: "node" },
  "registration.detach": { registrationId: "reg-1", expectedMappingVersion: 7 },
  "registration.move": { registrationId: "reg-1", expectedMappingVersion: 7, destinationProjectId: "project-b" },
};

/**
 * The largest Godot Web configuration's shape, as in `operations-http.test.ts`: 32 command arguments of 512
 * characters (non-ASCII), 16 watched and 64 ignored paths of 220.
 */
function largestGodotWeb() {
  return {
    version: 1,
    exporter: { kind: "command", command: ["godot", ...Array.from({ length: 31 }, (_, index) => `${index}`.padEnd(512, "€"))], outputDirectory: "build/web" },
    watch: {
      paths: Array.from({ length: 16 }, (_, index) => `src/${index}`.padEnd(220, "p")),
      ignore: Array.from({ length: 64 }, (_, index) => `tmp/${index}`.padEnd(220, "i")),
      debounceMs: 750,
    },
    liveReload: true, crossOriginIsolation: true,
  };
}
const LARGE_REGISTRATION = { repositoryPath: "/srv/godot", port: 3010, launchPreset: "godot-web", godotWeb: largestGodotWeb() };
/** The two registration writes with the largest Godot Web configuration: valid inputs, as the contract parses them. */
const LARGE: Readonly<Record<"project.create" | "registration.attach", Record<string, unknown>>> = {
  "project.create": { name: "Godot", registration: LARGE_REGISTRATION },
  "registration.attach": { projectId: "project-a", name: "Godot", ...LARGE_REGISTRATION },
};
const REGISTRATION_WRITES = ["project.create", "registration.attach"] as const;
const OTHER_MUTATIONS = projectMutationIds.filter(id => !(REGISTRATION_WRITES as readonly string[]).includes(id));
/** The message's JSON text as a client that escapes every non-ASCII character sends it: six bytes per `€`. */
const escapedText = (message: unknown) => JSON.stringify(message).replace(/[\u0080-\uffff]/g, character => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
/** `escapedText`, padded with trailing whitespace to exactly `bytes`. */
const escapedPadded = (message: unknown, bytes: number) => {
  const text = escapedText(message);
  const missing = bytes - Buffer.byteLength(text);
  if (missing < 0) throw new Error("message larger than the padded size");
  return text + " ".repeat(missing);
};
const tooLarge = { status: 413, body: { error: { category: "payload_too_large", reason: "request_too_large" } } };

/** A move answer under the destination with `name`, as the projection releases a stored registration. */
const moved = (name: string) => ({ registration: { registrationId: "reg-1", projectId: "project-b", name, port: 3001, mappingVersion: 8 } });

describe("operations MCP project and registration mutations (D3-3b)", () => {
  it("lists the six mutations and project_status's afterRegistrationId for an agent and for full authority alike", async () => {
    for (const fullAuthority of [false, true]) {
      const t = await adapter({ fullAuthority });
      const reply = await t.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
      expect(reply.status, String(fullAuthority)).toBe(200);
      const tools = (reply.body.result as { tools: { name: string; inputSchema: { properties: Record<string, unknown> } }[] }).tools;
      const names = tools.map(tool => tool.name);
      for (const id of projectMutationIds) expect(names, `${fullAuthority} ${id}`).toContain(toolOf(id).name);
      expect(names.includes("account_create"), String(fullAuthority)).toBe(fullAuthority);
      const status = tools.find(tool => tool.name === "project_status")!;
      expect(Object.keys(status.inputSchema.properties).sort()).toEqual(["afterRegistrationId", "compact", "projectId"]);
      // The listing is witnessed; no project operation ran.
      expect(t.events).toEqual(["mint", "read:session.describe", "read:session.describe"]);
    }
  });

  it("releases each mutation as an agent with the key beside the input, never inside it, and no witness before the release", async () => {
    const t = await adapter({ fullAuthority: false });
    for (const [index, id] of projectMutationIds.entries()) {
      const reply = await t.send(JSON.stringify(call(toolOf(id).name, { ...VALID[id], [MCP_IDEMPOTENCY_ARGUMENT]: `key-${index}` }, index + 1)));
      expect(reply.status, id).toBe(200);
      expect(reply.body, id).toMatchObject({ jsonrpc: "2.0", id: index + 1, result: { structuredContent: { operation: id } } });
      expect((reply.body.result as { isError?: unknown }).isError, id).toBeUndefined();
    }
    expect(t.released).toEqual(projectMutationIds.map((id, index) => ({ operation: id, input: VALID[id], key: `key-${index}` })));
    for (const each of t.released) expect(Object.prototype.hasOwnProperty.call(each.input, MCP_IDEMPOTENCY_ARGUMENT), each.operation).toBe(false);
    // Only the mint precedes each release: the adapter runs no describe witness and no project work of its own.
    expect(t.events).toEqual(projectMutationIds.flatMap(id => ["mint", `mutation:${id}`]));
  });

  it("releases a call without a key with no key, and refuses a key inside the input as the operation's invalid input", async () => {
    const t = await adapter();
    const reply = await t.send(JSON.stringify(call(toolOf("registration.detach").name, VALID["registration.detach"])));
    expect(reply.body).toMatchObject({ result: { structuredContent: { operation: "registration.detach" } } });
    expect(t.released).toEqual([{ operation: "registration.detach", input: VALID["registration.detach"], key: undefined }]);
    // Nested: the reserved key is only the top-level argument, so the strict contract refuses it in the registration.
    const nested = { name: "Alpha", registration: { repositoryPath: "/srv/alpha", [MCP_IDEMPOTENCY_ARGUMENT]: "k-1" } };
    const refused = await t.send(JSON.stringify(call(toolOf("project.create").name, nested, 2)));
    expect(refused.status).toBe(200);
    expect(refused.body).toMatchObject({ jsonrpc: "2.0", id: 2, error: { code: -32000, data: { reason: "invalid_input" } } });
    expect(t.released).toHaveLength(1);
  });

  it("starts nothing for a refused credential or a call the SDK refuses: no release, no project operation", async () => {
    const refused = await adapter({ refuseMint: true });
    const reply = await refused.send(JSON.stringify(call(toolOf("registration.move").name, VALID["registration.move"])));
    expect(reply).toMatchObject({ status: 401, body: { error: { reason: "invalid_credential" } } });
    expect(refused.events).toEqual(["mint"]);
    expect(refused.released).toEqual([]);
    const t = await adapter();
    const tool = toolOf("project.create").name;
    for (const message of [
      call(tool, [VALID["project.create"]]),
      call(tool, VALID["project.create"], 1, { task: {} }),
      call("project_creates", VALID["project.create"]),
    ]) {
      const answer = await t.send(JSON.stringify(message));
      expect(answer.status, JSON.stringify(message).slice(0, 80)).toBeLessThan(500);
    }
    expect(t.released).toEqual([]);
    expect(t.events.filter(event => event.startsWith("mutation:"))).toEqual([]);
  });

  it("admits the largest valid Godot Web create and attach above 64 KiB, up to 256 KiB plus the envelope, without a large slot", async () => {
    const t = await adapter();
    const outer = 256 * KIB + OPERATIONS_MCP_REQUEST_ENVELOPE_BYTES;
    // The outer allowance is exactly the large-body threshold: reaching it asks for no large slot.
    expect(outer).toBe(OPERATIONS_LARGE_BODY_BYTES);
    for (const [index, id] of REGISTRATION_WRITES.entries()) {
      expect(OPERATIONS_HTTP_LIMITS.operationBodyBytes[id], id).toBe(256 * KIB);
      expect(isLargeOperation(id), id).toBe(false);
      // The contract accepts it as given, defaults included, and it fits the default JSON shape.
      expect(parseProjectMutation(id, LARGE[id]), id).toEqual(LARGE[id]);
      const message = call(toolOf(id).name, { ...LARGE[id], [MCP_IDEMPOTENCY_ARGUMENT]: `godot-${index}` }, index + 1);
      const sent = escapedText(message);
      // A genuinely large input: past the default ceiling without any padding.
      expect(Buffer.byteLength(sent), id).toBeGreaterThan(OPERATIONS_HTTP_LIMITS.bodyBytes);
      expect(JSON.parse(sent), id).toEqual(message);
      expect((await t.send(sent)).body, id).toMatchObject({ jsonrpc: "2.0", id: index + 1, result: { structuredContent: { operation: id } } });
      expect((await t.send(escapedPadded(message, outer))).body, id).toMatchObject({ jsonrpc: "2.0", id: index + 1, result: { structuredContent: { operation: id } } });
    }
    expect(t.released).toEqual(REGISTRATION_WRITES.flatMap((id, index) => [0, 1].map(() => ({ operation: id, input: LARGE[id], key: `godot-${index}` }))));
    expect(t.largeChecks.count).toBe(0);
    // One byte past the outer allowance: refused before mint, for either write.
    const mints = t.events.filter(event => event === "mint").length;
    for (const [index, id] of REGISTRATION_WRITES.entries()) {
      const message = call(toolOf(id).name, { ...LARGE[id], [MCP_IDEMPOTENCY_ARGUMENT]: `godot-${index}` }, index + 1);
      expect(await t.send(escapedPadded(message, outer + 1)), id).toMatchObject(tooLarge);
    }
    expect(t.events.filter(event => event === "mint")).toHaveLength(mints);
    expect(t.released).toHaveLength(4);
  });

  it("keeps the default 64 KiB ceiling for the other four mutations and every message that is not a classified create or attach call", async () => {
    const t = await adapter();
    for (const id of OTHER_MUTATIONS) {
      expect(Object.prototype.hasOwnProperty.call(OPERATIONS_HTTP_LIMITS.operationBodyBytes, id), id).toBe(false);
      const message = call(toolOf(id).name, VALID[id]);
      expect((await t.send(padded(message, OPERATIONS_HTTP_LIMITS.bodyBytes))).body, id).toMatchObject({ result: { structuredContent: { operation: id } } });
    }
    expect(t.released.map(each => each.operation)).toEqual(OTHER_MUTATIONS);
    const mints = t.events.filter(event => event === "mint").length;
    const create = toolOf("project.create").name;
    const refused: ReadonlyArray<[string, unknown]> = [
      ...OTHER_MUTATIONS.map((id): [string, unknown] => [id, call(toolOf(id).name, VALID[id])]),
      // The allowance is keyed by the exact classification alone: a listing, another tool, a task call or an unknown name has none.
      ["tools/list", { jsonrpc: "2.0", id: 1, method: "tools/list" }],
      ["project_status", call("project_status", { projectId: "project-a" })],
      ["task call", call(create, VALID["project.create"], 1, { task: {} })],
      ["unknown tool", call("project_creates", VALID["project.create"])],
      ["notification", { jsonrpc: "2.0", method: "tools/call", params: { name: create, arguments: VALID["project.create"] } }],
    ];
    for (const [label, message] of refused) expect(await t.send(padded(message, OPERATIONS_HTTP_LIMITS.bodyBytes + 1)), label).toMatchObject(tooLarge);
    expect(t.events.filter(event => event === "mint")).toHaveLength(mints);
    expect(t.released).toHaveLength(OTHER_MUTATIONS.length);
    expect(t.largeChecks.count).toBe(0);
    // The other per-operation maps declare nothing for any project mutation.
    for (const id of projectMutationIds) {
      expect(Object.prototype.hasOwnProperty.call(OPERATIONS_HTTP_LIMITS.operationJson, id), id).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(OPERATIONS_HTTP_LIMITS.operationResponseBytes, id), id).toBe(false);
    }
  });

  it("delivers a move answer whose stored name is 224 KiB as a JSON string, for every escape class, within the default ceilings", async () => {
    const json = STORED_REGISTRATION_NAME_JSON_BYTES;
    expect(json).toBe(224 * KIB);
    const names: ReadonlyArray<[string, string]> = [
      ["ASCII at the stored length", "n".repeat(STORED_REGISTRATION_NAME_MAX_LENGTH)],
      ["quotes", "\"".repeat((json - 2) / 2)],
      ["backslashes", "\\".repeat((json - 2) / 2)],
      ["control characters", "\u0001".repeat(Math.floor((json - 2) / 6))],
      ["three-byte characters", "\u4e00".repeat(Math.floor((json - 2) / 3))],
    ];
    const envelope = 3 * OPERATIONS_HTTP_LIMITS.responseBytes + OPERATIONS_MCP_ENVELOPE_OVERHEAD;
    for (const [label, name] of names) {
      // A name the adapter would release: within the stored length and its JSON bound.
      expect(name.length, label).toBeLessThanOrEqual(STORED_REGISTRATION_NAME_MAX_LENGTH);
      expect(Buffer.byteLength(JSON.stringify(name)), label).toBeLessThanOrEqual(json);
      expect(Buffer.byteLength(JSON.stringify(moved(name))), label).toBeLessThanOrEqual(OPERATIONS_HTTP_LIMITS.responseBytes);
      const t = await adapter({ answerOf: () => moved(name) });
      const reply = await t.send(JSON.stringify(call(toolOf("registration.move").name, { ...VALID["registration.move"], [MCP_IDEMPOTENCY_ARGUMENT]: "move-1" }, "x".repeat(128))));
      expect(reply.status, label).toBe(200);
      const result = reply.body.result as { isError?: unknown; structuredContent: unknown; content: { type: string; text: string }[] };
      expect(result.isError, label).toBeUndefined();
      expect(result.structuredContent, label).toEqual(moved(name));
      expect(JSON.parse(result.content[0].text), label).toEqual(moved(name));
      expect(reply.bytes, label).toBeLessThanOrEqual(envelope);
    }
  });

  it("refuses a move answer past the response ceiling as response_too_large instead of truncating it", async () => {
    const t = await adapter({ answerOf: () => moved("n".repeat(OPERATIONS_HTTP_LIMITS.responseBytes)) });
    const reply = await t.send(JSON.stringify(call(toolOf("registration.move").name, VALID["registration.move"])));
    expect(reply).toMatchObject({ status: 200, body: { jsonrpc: "2.0", id: 1, error: { code: -32000, data: { category: "payload_too_large", reason: "response_too_large" } } } });
  });

  it("hands project_status's afterRegistrationId to the operation unchanged, with compact and with detail", async () => {
    const t = await adapter();
    const inputs = [
      { projectId: "project-a", afterRegistrationId: "reg-16" },
      { projectId: "project-a", compact: true, afterRegistrationId: "reg-16" },
      { projectId: "project-a", compact: false, afterRegistrationId: null },
    ];
    for (const [index, input] of inputs.entries()) {
      const reply = await t.send(JSON.stringify(call("project_status", input, index + 1)));
      expect(reply.body, JSON.stringify(input)).toMatchObject({ jsonrpc: "2.0", id: index + 1, result: { structuredContent: { projectId: "project-a" } } });
    }
    // Two releases per read (the value, then the fresh reproduction), each with the raw arguments.
    expect(t.statusInputs).toEqual(inputs.flatMap(input => [input, input]));
  });

  it("names the automatic and explicit port ranges of the registration preparation in the create and attach descriptions", () => {
    expect([EXPLICIT_PORT_RANGE.first, EXPLICIT_PORT_RANGE.last]).toEqual([REGISTRATION_PORT_MIN, REGISTRATION_PORT_MAX]);
    for (const id of ["project.create", "registration.attach"] as const) {
      const description = toolOf(id).description;
      expect(description, id).toContain(`from ${AUTOMATIC_PORT_RANGE.first} to ${AUTOMATIC_PORT_RANGE.last}`);
      expect(description, id).toContain(`port: ${REGISTRATION_PORT_MIN} to ${REGISTRATION_PORT_MAX}`);
    }
  });
});

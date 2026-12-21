// test-tier: heavy (network listeners)
import { createServer, request as httpRequest, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { OperationError, publicError } from "../modules/operations";
import { parseProjectMutation, projectMutationIds, type ProjectMutationId } from "@/shared/contracts/project-mutations";
import { createOperationsHttp, OPERATIONS_HTTP_LIMITS, operationsBodyLimit, operationsJsonLimit, type OperationsHttpRuntime } from "./operations-http";
import { isLargeOperation, OPERATIONS_LARGE_BODY_BYTES } from "./operations-large-body";

/**
 * D3-3b: `project.create` and `registration.attach` carry a registration and
 * so a bounded Godot Web configuration. They alone have a 256 KiB raw request
 * allowance in the shared `operationBodyBytes` map, chosen on API and unix
 * from the validated path before the body is read (the MCP adapter reads the
 * same entries; `operations-mcp-projects.test.ts`). The worker listener, which
 * serves no project mutation, and the other four project mutations keep their
 * default ceilings. The runtime is a stub whose mutation release runs the real
 * project mutation contract.
 */
const KIB = 1024;
const REGISTRATION_WRITES = ["project.create", "registration.attach"] as const;
const OTHER_MUTATIONS = projectMutationIds.filter(id => !(REGISTRATION_WRITES as readonly string[]).includes(id));
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

type Reply = { status: number; body: Record<string, unknown> };
type Listener = "api" | "unix" | "worker";

async function adapters() {
  const ids: string[] = ["session.describe", ...projectMutationIds];
  const minted = { count: 0 };
  const released: { operation: string; input: unknown; key: unknown }[] = [];
  const operationOf = (id: string) => ({ id, kind: id === "session.describe" ? "read" : "mutation",
    parse: (raw: unknown) => id === "session.describe" ? raw : parseProjectMutation(id as ProjectMutationId, raw) });
  const invalid = publicError(new OperationError("invalid_request", "invalid_input"));
  const runtime = {
    supported: true,
    mint: async () => { minted.count++; return { ok: true, context: {} }; },
    eligible: () => true,
    providerSessionEligibility: () => "eligible",
    runtime: { now: () => Date.now() },
    registry: { get: (id: string) => ids.includes(id) ? operationOf(id) : undefined, idsOn: () => ids },
    runner: {
      readRelease: async () => ({ status: "refused", error: invalid }),
      queryRelease: async () => ({ status: "refused", error: invalid }),
      mutationRelease: async (operation: ReturnType<typeof operationOf>, _context: unknown, input: unknown,
        options: { idempotencyKey?: unknown; commit: (value: object) => void }) => {
        try { operation.parse(input); } catch { return { status: "refused", error: invalid }; }
        released.push({ operation: operation.id, input, key: options.idempotencyKey });
        options.commit({ ok: true });
        return { status: "committed" };
      },
    },
  } as unknown as OperationsHttpRuntime;
  const servers = {} as Record<Listener, HttpServer>;
  for (const listener of ["api", "unix", "worker"] as const) {
    const adapter = createOperationsHttp({ runtime, listener });
    const server = createServer((request, response) => { void adapter.handle(request, response); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => { adapter.stop(); await adapter.drain(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
    servers[listener] = server;
  }
  const post = (listener: Listener, operation: string, text: string, key?: string) => new Promise<Reply>((resolve, reject) => {
    const call = httpRequest({ host: "127.0.0.1", port: (servers[listener].address() as AddressInfo).port, path: `/api/operations/${operation}`, method: "POST",
      headers: { "Content-Type": "application/json", ...(key === undefined ? {} : { "Idempotency-Key": key }) } }, response => {
      const chunks: Buffer[] = []; response.on("data", chunk => chunks.push(chunk)); response.on("error", reject);
      response.on("end", () => {
        try { resolve({ status: response.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown> }); } catch (error) { reject(error); }
      });
    });
    call.on("error", reject); call.end(text);
  });
  return { minted, released, post };
}

/** `text` followed by insignificant whitespace up to exactly `bytes`. */
const padded = (text: string, bytes: number) => {
  const missing = bytes - Buffer.byteLength(text);
  if (missing < 0) throw new Error("value larger than the padded size");
  return text + " ".repeat(missing);
};
const tooLarge = { status: 413, body: { error: { category: "payload_too_large", reason: "request_too_large", status: 413 } } };
const committed = { status: 200, body: { ok: true } };

/** The largest Godot Web configuration's shape: 32 command arguments, 16 watched and 64 ignored paths. Non-ASCII arguments. */
function godotWeb() {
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
const registrationFields = { repositoryPath: "/srv/godot", port: 3010, launchPreset: "godot-web", godotWeb: godotWeb() };
const inputs = {
  "project.create": { name: "Godot", registration: registrationFields },
  "registration.attach": { projectId: "project-a", name: "Godot", ...registrationFields },
} as const;
const smallInputs: Record<string, unknown> = {
  "project.archive": { projectId: "project-a", expectedRevision: 1 },
  "project.restore": { projectId: "project-a", expectedRevision: 2 },
  "registration.detach": { registrationId: "reg-1", expectedMappingVersion: 3 },
  "registration.move": { registrationId: "reg-1", expectedMappingVersion: 3, destinationProjectId: "project-b" },
};
/** The JSON text of `value` as a client that escapes every non-ASCII character sends it: six bytes per `€`. */
const escaped = (value: unknown) => JSON.stringify(value).replace(/[\u0080-\uffff]/g, character => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);

describe("operations HTTP project registration request allowances (D3-3b)", () => {
  it("declares 256 KiB for project.create and registration.attach in the shared allowance map, taken on API and unix, not on worker", () => {
    expect(Object.isFrozen(OPERATIONS_HTTP_LIMITS.operationBodyBytes)).toBe(true);
    expect(Object.keys(OPERATIONS_HTTP_LIMITS).includes("localOperationBodyBytes")).toBe(false);
    expect(OTHER_MUTATIONS).toEqual(["project.archive", "project.restore", "registration.detach", "registration.move"]);
    // Exactly the two registration writes are listed; no other project mutation is.
    expect(projectMutationIds.filter(id => Object.prototype.hasOwnProperty.call(OPERATIONS_HTTP_LIMITS.operationBodyBytes, id))).toEqual([...REGISTRATION_WRITES]);
    for (const id of projectMutationIds) {
      expect(Object.prototype.hasOwnProperty.call(OPERATIONS_HTTP_LIMITS.operationJson, id), id).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(OPERATIONS_HTTP_LIMITS.operationResponseBytes, id), id).toBe(false);
      expect(operationsJsonLimit(OPERATIONS_HTTP_LIMITS, id), id).toBe(OPERATIONS_HTTP_LIMITS.json);
      expect(isLargeOperation(id), id).toBe(false);
    }
    for (const id of REGISTRATION_WRITES) {
      expect(OPERATIONS_HTTP_LIMITS.operationBodyBytes[id], id).toBe(256 * KIB);
      expect(operationsBodyLimit(OPERATIONS_HTTP_LIMITS, "api", id), id).toBe(256 * KIB);
      expect(operationsBodyLimit(OPERATIONS_HTTP_LIMITS, "unix", id), id).toBe(256 * KIB);
      expect(operationsBodyLimit(OPERATIONS_HTTP_LIMITS, "worker", id), id).toBe(64 * KIB);
      // Within the ordinary allowance: no large slot.
      expect(OPERATIONS_HTTP_LIMITS.operationBodyBytes[id]).toBeLessThan(OPERATIONS_LARGE_BODY_BYTES);
    }
    for (const id of OTHER_MUTATIONS) {
      expect(operationsBodyLimit(OPERATIONS_HTTP_LIMITS, "api", id), id).toBe(64 * KIB);
      expect(operationsBodyLimit(OPERATIONS_HTTP_LIMITS, "unix", id), id).toBe(16 * KIB);
      expect(operationsBodyLimit(OPERATIONS_HTTP_LIMITS, "worker", id), id).toBe(64 * KIB);
    }
    // The global and listener defaults are unchanged.
    expect(OPERATIONS_HTTP_LIMITS.bodyBytes).toBe(64 * KIB);
    expect(OPERATIONS_HTTP_LIMITS.unixBodyBytes).toBe(16 * KIB);
    // Inherited names are never allowances, and a map without the entries gives the defaults.
    for (const name of ["toString", "__proto__", "constructor", "hasOwnProperty"]) {
      expect(operationsBodyLimit(OPERATIONS_HTTP_LIMITS, "api", name), name).toBe(64 * KIB);
      expect(operationsBodyLimit(OPERATIONS_HTTP_LIMITS, "unix", name), name).toBe(16 * KIB);
    }
    expect(operationsBodyLimit({ ...OPERATIONS_HTTP_LIMITS, operationBodyBytes: {} }, "api", "project.create")).toBe(64 * KIB);
    // The worker exception is the two registration writes alone: a Knowledge write keeps its allowance there.
    expect(operationsBodyLimit(OPERATIONS_HTTP_LIMITS, "worker", "knowledge.create_thread")).toBe(256 * KIB);
  });

  it("the largest Godot Web registration is a valid input above the API and unix defaults and within 256 KiB", () => {
    for (const id of REGISTRATION_WRITES) {
      expect(parseProjectMutation(id, inputs[id]), id).toEqual(inputs[id]);
      const bytes = Buffer.byteLength(escaped(inputs[id]));
      expect(bytes, id).toBeGreaterThan(OPERATIONS_HTTP_LIMITS.bodyBytes);
      expect(bytes, id).toBeLessThan(256 * KIB);
      expect(JSON.parse(escaped(inputs[id])), id).toEqual(inputs[id]);
    }
  });

  it.each(["api", "unix"] as const)("%s: releases the largest Godot Web registration, at the 256 KiB ceiling, and refuses one byte more before mint", async listener => {
    const t = await adapters();
    for (const id of REGISTRATION_WRITES) {
      expect(await t.post(listener, id, escaped(inputs[id]), `${id}-1`), id).toEqual(committed);
      expect(await t.post(listener, id, padded(escaped(inputs[id]), 256 * KIB), `${id}-2`), id).toEqual(committed);
    }
    expect(t.released).toEqual(REGISTRATION_WRITES.flatMap(id => [1, 2].map(n => ({ operation: id, input: inputs[id], key: `${id}-${n}` }))));
    expect(t.minted.count).toBe(4);
    for (const id of REGISTRATION_WRITES) {
      expect(await t.post(listener, id, padded(escaped(inputs[id]), 256 * KIB + 1), `${id}-3`), id).toMatchObject(tooLarge);
    }
    expect(t.minted.count).toBe(4);
    expect(t.released).toHaveLength(4);
  });

  it.each(["api", "unix"] as const)("%s: keeps the listener default for the other four project mutations", async listener => {
    const t = await adapters();
    const ceiling = listener === "api" ? 64 * KIB : 16 * KIB;
    for (const id of OTHER_MUTATIONS) {
      expect(await t.post(listener, id, padded(JSON.stringify(smallInputs[id]), ceiling), `${id}-1`), id).toEqual(committed);
    }
    expect(t.minted.count).toBe(OTHER_MUTATIONS.length);
    for (const id of OTHER_MUTATIONS) {
      expect(await t.post(listener, id, padded(JSON.stringify(smallInputs[id]), ceiling + 1), `${id}-2`), id).toMatchObject(tooLarge);
    }
    expect(t.minted.count).toBe(OTHER_MUTATIONS.length);
    expect(t.released.map(each => each.operation)).toEqual(OTHER_MUTATIONS);
  });

  it("worker: keeps the 64 KiB default for project.create and registration.attach, refused before mint", async () => {
    const t = await adapters();
    for (const id of REGISTRATION_WRITES) {
      expect(await t.post("worker", id, escaped(inputs[id]), `${id}-1`), id).toMatchObject(tooLarge);
      expect(await t.post("worker", id, padded(JSON.stringify({ ...inputs[id], registration: undefined, godotWeb: undefined }), 64 * KIB + 1), `${id}-2`), id)
        .toMatchObject(tooLarge);
    }
    expect(t.minted.count).toBe(0);
    expect(t.released).toEqual([]);
    // Within the default the request still reaches the stubbed release.
    expect(await t.post("worker", "project.create", padded(JSON.stringify({ name: "Plain" }), 64 * KIB), "plain-1")).toEqual(committed);
    expect(t.released).toEqual([{ operation: "project.create", input: { name: "Plain" }, key: "plain-1" }]);
  });
});

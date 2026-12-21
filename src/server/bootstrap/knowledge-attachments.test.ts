// test-tier: heavy (durable SQLite stores)
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdtempSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { KnowledgeAttachmentFault, KnowledgeError, type KnowledgeAttachmentFaultKind, type KnowledgeAttachmentScope } from "@/server/modules/knowledge";
import { resolveAppPaths } from "@/server/paths";
import { SqliteStateStore } from "@/server/sqlite-store";
import { ownedFixtureDatabase } from "@/server/unmanaged-sqlite-fixture";
import { knowledgeAttachmentNames, parseKnowledgeAttachment } from "@/shared/contracts/knowledge-attachment-operations";
import type { KnowledgeAttachment, KnowledgeAttachmentLimits } from "@/shared/contracts/knowledge-attachments";
import { AuthenticationRequestBudget } from "./authentication-request-budget";
import { knowledgeAttachmentPorts, knowledgeContentPorts, type KnowledgeAttachmentConfiguration } from "./knowledge-content";
import { initializeOperationRetention } from "./operation-retention";
import { buildOperationsRuntime } from "./operations-runtime";

/**
 * D3-2c bootstrap wiring: `knowledgeAttachmentPorts` over the store owner's
 * connection, and the five attachment definitions as the real composition
 * (`buildOperationsRuntime`) registers them, with and without configured
 * attachment storage, on a real SQLite store under strict admission with the
 * controller's retention. Synthetic data in its own temporary data, state,
 * key and object paths only.
 *
 * It reaches the operations module only through the composition's values,
 * never by import, so the module's importer guard keeps its exact list.
 */

const P = "project-a";
const NOW = Date.parse("2026-12-01T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const sha = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const LIMITS: KnowledgeAttachmentLimits = Object.freeze({ fileBytes: 16, projectBytes: 32, projectFiles: 4 });
const roots: string[] = [];
const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0).reverse()) { try { close(); } catch { /* already closed */ } }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Built = ReturnType<typeof buildOperationsRuntime>;
type Composition = Extract<Built, { supported: true }>;
type Presented = Parameters<Composition["mint"]>[1];
type Context = Extract<Awaited<ReturnType<Composition["mint"]>>, { ok: true }>["context"];
type Row = Record<string, unknown>;
const none = (): Presented => ({ bearers: [], providerSession: null, legacySecret: false, browserHeaders: false }) as Presented;

/** A real store under strict admission with retention, an open-mode policy, two Knowledge projects and nothing else. */
async function storeFixture() {
  const root = mkdtempSync(join(tmpdir(), "knowledge-attachments-bootstrap-")); roots.push(root);
  const paths = resolveAppPaths(join(root, "data"), join(root, "state"));
  const clock = { now: NOW };
  const logs = { lines: [] as Array<{ message: string; details: unknown }>, controller(message: string, details?: unknown) { logs.lines.push({ message, details }); } };
  const store = new SqliteStateStore(paths.databasePath);
  closers.push(() => store.close());
  const retention = await initializeOperationRetention({ store, now: () => clock.now, logs, excludedRoots: [paths.knowledgeAttachmentDirectory] });
  if (!retention) throw new Error("retention unavailable");
  store.requireAdmission();
  const admitted = <T>(work: () => T) => store.admission.run(work);
  const secret = `wsi_${randomUUID()}_${randomBytes(32).toString("hex")}`;
  await admitted(() => {
    const policy = store.getAuthenticationPolicy();
    store.saveAuthenticationPolicy({ ...policy, mode: "open",
      token: { id: secret.slice(4, 40), prefix: secret.slice(0, 40), verifierHash: sha(secret), createdAt: iso(NOW) } }, "fixture", "fixture");
    for (const id of [P, "project-b"]) store.saveKnowledgeProject({ id, name: id, status: "active", revision: 1, createdAt: iso(NOW), updatedAt: iso(NOW) }, "fixture");
  });
  const notifications: string[] = [];
  const runtimeOptions = (mode = "open") => ({
    store, activeMode: mode, now: () => clock.now, logs,
    listeners: { api: () => true, mcp: () => true, worker: () => true, unix: () => true },
    eligibility: { controllerEligible: () => true, providerSessionEligible: () => false },
    requestBudget: new AuthenticationRequestBudget(16, 4),
    projectReads: { placement: { statusSummary: () => ({ phase: "stopped" as const, worktreePath: null, startedAt: null }) }, git: { listTrees: async () => [], worktreeDirty: async () => false } },
    provider: null, retention,
    knowledge: { changed: (projectId: string) => { notifications.push(projectId); } },
  });
  const objects = join(root, "objects");
  const objectFiles = () => existsSync(objects)
    ? readdirSync(objects, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).length : 0;
  const attachmentRows = () => admitted(() => (ownedFixtureDatabase(store).prepare("SELECT count(*) AS n FROM knowledge_attachments").get() as { n: number }).n);
  const legacyIdempotency = () => admitted(() => (ownedFixtureDatabase(store).prepare("SELECT count(*) AS n FROM knowledge_idempotency").get() as { n: number }).n);
  return { root, paths, clock, logs, store, admitted, notifications, runtimeOptions, objects, objectFiles, attachmentRows, legacyIdempotency };
}
type StoreFixture = Awaited<ReturnType<typeof storeFixture>>;

function compose(f: StoreFixture, attachments?: KnowledgeAttachmentConfiguration, mode = "open"): Composition {
  const built = buildOperationsRuntime({ ...f.runtimeOptions(mode), ...(attachments ? { attachments } : {}) } as Parameters<typeof buildOperationsRuntime>[0]);
  if (!built.supported) throw new Error(`expected ${mode} to be supported`);
  return built;
}

async function installation(c: Composition): Promise<Context> {
  const minted = await c.mint("api", none(), null, {});
  if (!minted.ok) throw new Error(`mint refused: ${minted.error.reason}`);
  return minted.context;
}

/** One `run` of a registered operation by ID. */
const run = (c: Composition, id: string, context: Context, raw: Row, idempotencyKey?: string) => {
  const operation = c.registry.get(id);
  if (!operation) throw new Error(`${id} is not registered`);
  return c.runner.run(operation as never, context, raw, idempotencyKey === undefined ? {} : { idempotencyKey });
};

/** A task to attach to, through the mounted content operation. */
async function task(c: Composition, context: Context): Promise<string> {
  const created = await run(c, "knowledge.create_task", context, { projectId: P, title: "Collect evidence", description: "Attach the proof." });
  if (!created.ok) throw new Error(`create_task refused: ${created.error.reason}`);
  return ((created.value as { value: { id: string } }).value).id;
}

/** A store that records every property read and fails on use: construction and fail-closed paths must not reach it. */
function untouchable() {
  const touched: string[] = [];
  const store = new Proxy({}, { get(_target, key) { touched.push(String(key)); throw new Error("store touched"); } }) as SqliteStateStore;
  return { store, touched };
}

const readScope: KnowledgeAttachmentScope = Object.freeze({
  now: iso(NOW),
  id(): string { throw new Error("no id"); },
  commit(): void { throw new Error("no commit"); },
  recheck(): void { throw new Error("no recheck"); },
  retry(): KnowledgeAttachment | null { throw new Error("no retry"); },
});
const download = (attachmentId = "a-1") => parseKnowledgeAttachment("attachment", { projectId: P, attachmentId });
const caught = (call: () => unknown): unknown => { try { call(); } catch (error) { return error; } throw new Error("expected a throw"); };

describe("knowledgeAttachmentPorts (D3-2c)", () => {
  it("touches neither the store nor the filesystem at construction, with or without storage", () => {
    const { store, touched } = untouchable();
    const directory = join(tmpdir(), `knowledge-attachments-never-${randomUUID()}`);
    const ports = knowledgeAttachmentPorts(store, () => undefined, { objectDirectory: directory, limits: LIMITS });
    const absent = knowledgeAttachmentPorts(store, () => undefined);
    expect(Object.isFrozen(ports) && Object.isFrozen(absent)).toBe(true);
    expect(Object.keys(ports).sort()).toEqual(["changed", "execute", "id", "principal", "projectStatus"]);
    expect(touched).toEqual([]);
    expect(existsSync(directory)).toBe(false);
  });

  it("fails closed without storage: every operation is unavailable/attachments_unavailable before any store or filesystem use", () => {
    const { store, touched } = untouchable();
    const ports = knowledgeAttachmentPorts(store, () => undefined);
    const requests = [
      parseKnowledgeAttachment("attachments", { projectId: P, recordKind: "task", recordId: "t-1" }),
      parseKnowledgeAttachment("attachment_policy", { projectId: P }),
      parseKnowledgeAttachment("check_attachment_batch", { projectId: P, recordKind: "task", recordId: "t-1", files: [{ filename: "a.txt", size: 1, sha256: sha("a") }] }),
      download(),
      parseKnowledgeAttachment("create_attachment", { projectId: P, recordKind: "task", recordId: "t-1", filename: "a.txt", mediaType: "text/plain", dataBase64: "YQ==" }),
    ];
    expect(requests.map(request => request.operation)).toEqual([...knowledgeAttachmentNames]);
    for (const request of requests) {
      const error = caught(() => ports.execute(request, readScope));
      expect(error, request.operation).toMatchObject({ name: "OperationError", category: "unavailable", reason: "attachments_unavailable" });
    }
    expect(touched).toEqual([]);
  });

  it("refuses an unusable configuration and a non-function publisher with a TypeError", () => {
    const { store } = untouchable();
    const changed = () => undefined;
    const invalid = [
      { objectDirectory: "relative/objects", limits: LIMITS },
      { objectDirectory: "", limits: LIMITS },
      { objectDirectory: "/tmp/with\0nul", limits: LIMITS },
      { objectDirectory: 7, limits: LIMITS },
      { objectDirectory: "/tmp/objects", limits: null },
      { objectDirectory: "/tmp/objects", limits: { fileBytes: 64, projectBytes: 32, projectFiles: 4 } },
      { objectDirectory: "/tmp/objects", limits: { fileBytes: 0, projectBytes: 32, projectFiles: 4 } },
      { objectDirectory: "/tmp/objects", limits: { fileBytes: 16, projectBytes: 32, projectFiles: 20_000 } },
      null,
    ];
    for (const attachments of invalid) {
      expect(() => knowledgeAttachmentPorts(store, changed, attachments as never), JSON.stringify(attachments)).toThrow(TypeError);
    }
    expect(() => knowledgeAttachmentPorts(store, "nope" as never, { objectDirectory: "/tmp/objects", limits: LIMITS })).toThrow(TypeError);
  });

  it("translates only a KnowledgeError, to a fixed category and reason without its message, revision or details", () => {
    const table: Array<[code: string, category: string, reason: string]> = [
      ["not_found", "not_found", "resource_not_found"],
      ["revision_conflict", "conflict", "revision_conflict"],
      ["idempotency_conflict", "conflict", "idempotency_conflict"],
      ["invalid_request", "invalid_request", "invalid_input"],
      ["limit_exceeded", "payload_too_large", "limit_exceeded"],
      ["something_new", "internal", "unexpected_knowledge_error"],
      ["toString", "internal", "unexpected_knowledge_error"],
    ];
    for (const [code, category, reason] of table) {
      const thrown = new KnowledgeError(code as never, "secret message /private/path", 7,
        { violations: [{ constraint: "fileBytes", unit: "bytes", used: 1, limit: 2, incoming: 3, remaining: 0, filename: "secret.txt" }], recovery: "secret recovery" });
      const store = { getAttachment() { throw thrown; } } as unknown as SqliteStateStore;
      const ports = knowledgeAttachmentPorts(store, () => undefined, { objectDirectory: "/tmp/objects", limits: LIMITS });
      const error = caught(() => ports.execute(download(), readScope)) as Error & Row;
      expect(error, code).toMatchObject({ name: "OperationError", category, reason });
      expect(error, code).not.toBe(thrown);
      expect(error.cause, code).toBeUndefined();
      const visible = JSON.stringify({ message: error.message, ...Object.fromEntries(Object.entries(error)) });
      expect(visible, code).not.toMatch(/secret|private|currentRevision|violations/);
    }
    // A code that is not an own data property is never read.
    const accessor = new KnowledgeError("not_found", "secret");
    Object.defineProperty(accessor, "code", { get() { throw new Error("read"); } });
    const store = { getAttachment() { throw accessor; } } as unknown as SqliteStateStore;
    expect(caught(() => knowledgeAttachmentPorts(store, () => undefined, { objectDirectory: "/tmp/objects", limits: LIMITS }).execute(download(), readScope)))
      .toMatchObject({ category: "internal", reason: "unexpected_knowledge_error" });
    // Every other throw passes unchanged.
    for (const other of [new TypeError("module"), Object.assign(new Error("op"), { name: "OperationError" }), "text"]) {
      const passing = { getAttachment() { throw other; } } as unknown as SqliteStateStore;
      expect(caught(() => knowledgeAttachmentPorts(passing, () => undefined, { objectDirectory: "/tmp/objects", limits: LIMITS }).execute(download(), readScope))).toBe(other);
    }
  });

  it("translates a KnowledgeAttachmentFault by its own kind to a fixed category and reason, without its message or a cause", () => {
    const table: Array<[kind: KnowledgeAttachmentFaultKind, category: string, reason: string]> = [
      ["project_archived", "conflict", "project_archived"],
      ["storage_unsafe", "unavailable", "attachment_storage_unsafe"],
      ["integrity", "internal", "attachment_integrity"],
    ];
    const through = (thrown: unknown) => {
      const store = { getAttachment() { throw thrown; } } as unknown as SqliteStateStore;
      return caught(() => knowledgeAttachmentPorts(store, () => undefined, { objectDirectory: "/tmp/objects", limits: LIMITS }).execute(download(), readScope)) as Error & Row;
    };
    for (const [kind, category, reason] of table) {
      const thrown = new KnowledgeAttachmentFault(kind);
      const error = through(thrown);
      expect(error, kind).toMatchObject({ name: "OperationError", category, reason, effect: null, retry: "none" });
      expect(error, kind).not.toBe(thrown);
      expect(error.cause, kind).toBeUndefined();
      const visible = JSON.stringify({ message: error.message, ...Object.fromEntries(Object.entries(error)) });
      expect(visible, kind).not.toMatch(/zarchiwizowany|Unsafe|integrity check|objects/);
    }
    // A kind outside the table, or one that is not an own data property, is never trusted.
    const forged = (descriptor: PropertyDescriptor) => Object.defineProperty(Object.create(KnowledgeAttachmentFault.prototype), "kind", descriptor) as unknown;
    for (const fault of [forged({ value: "toString" }), forged({ value: "invalid_request" }), forged({ get() { throw new Error("read"); } }), Object.create(KnowledgeAttachmentFault.prototype)]) {
      expect(through(fault)).toMatchObject({ name: "OperationError", category: "internal", reason: "unexpected_knowledge_error" });
    }
    // An inherited kind is not an own property either.
    const inherited = Object.create(Object.assign(Object.create(KnowledgeAttachmentFault.prototype), { kind: "integrity" })) as unknown;
    expect(through(inherited)).toMatchObject({ category: "internal", reason: "unexpected_knowledge_error" });
  });

  it("keeps the content family's table unchanged: idempotency_conflict there is still internal", () => {
    const thrown = new KnowledgeError("idempotency_conflict", "secret");
    const store = { getTask() { throw thrown; } } as unknown as SqliteStateStore;
    const ports = knowledgeContentPorts(store, () => undefined);
    const request = { operation: "task", input: { projectId: P, taskId: "t-1" } } as Parameters<typeof ports.execute>[0];
    const scope = { now: iso(NOW), id: () => "x", commit: () => undefined } as unknown as Parameters<typeof ports.execute>[1];
    expect(caught(() => ports.execute(request, scope))).toMatchObject({ category: "internal", reason: "unexpected_knowledge_error" });
  });

  it("forwards a change once and stays total: a throw and a rejection stay inside the adapter", async () => {
    const { store } = untouchable();
    const seen: Array<[string, string]> = [];
    knowledgeAttachmentPorts(store, (projectId, operationId) => { seen.push([projectId, operationId]); }).changed(P as never, "knowledge.create_attachment");
    expect(seen).toEqual([[P, "knowledge.create_attachment"]]);
    expect(() => knowledgeAttachmentPorts(store, () => { throw new Error("gone"); }).changed(P as never, "knowledge.create_attachment")).not.toThrow();
    expect(() => knowledgeAttachmentPorts(store, () => Promise.reject(new Error("later"))).changed(P as never, "knowledge.create_attachment")).not.toThrow();
    await new Promise(resolve => setTimeout(resolve, 0));
  });
});

describe("Knowledge attachment operations in the production composition (D3-2c)", () => {
  const ids = knowledgeAttachmentNames.map(name => `knowledge.${name}`);

  it("registers all five in every supported mode, with or without storage, on every listener but the worker", async () => {
    const f = await storeFixture();
    for (const mode of ["open", "token", "better-auth"]) {
      for (const attachments of [undefined, { objectDirectory: f.objects, limits: LIMITS }]) {
        const c = compose(f, attachments, mode);
        const label = `${mode} ${attachments ? "configured" : "absent"}`;
        expect(c.registry.ids().filter(id => ids.includes(id)), label).toEqual([...ids].sort());
        for (const id of ids) {
          expect(c.registry.get(id), `${label} ${id}`).toMatchObject({ id, kind: id === "knowledge.create_attachment" ? "mutation" : "read", excludedListeners: ["worker"] });
          for (const listener of ["api", "mcp", "unix", "offline"] as const) expect(c.registry.availableOn(id, listener), `${label} ${id} ${listener}`).toBe(true);
          expect(c.registry.availableOn(id, "worker"), `${label} ${id} worker`).toBe(false);
        }
        expect(c.registry.get("knowledge.create_attachment"), label).toMatchObject({ retain: true, effect: { mode: "admitted", commitPoint: "declared" } });
      }
    }
    expect(buildOperationsRuntime({ ...f.runtimeOptions("legacy"), attachments: { objectDirectory: f.objects, limits: LIMITS } }).supported).toBe(false);
    // Composition alone creates no directory.
    expect(existsSync(f.objects)).toBe(false);
  });

  it("refuses a relative object directory at composition", async () => {
    const f = await storeFixture();
    expect(() => compose(f, { objectDirectory: "objects", limits: LIMITS })).toThrow(TypeError);
  });

  it("without storage answers unavailable/attachments_unavailable for every operation and writes, creates and publishes nothing", async () => {
    const f = await storeFixture();
    const c = compose(f);
    const context = await installation(c);
    const T = await task(c, context);
    f.notifications.length = 0;
    const raws: Record<string, Row> = {
      "knowledge.attachments": { projectId: P, recordKind: "task", recordId: T },
      "knowledge.attachment_policy": { projectId: P },
      "knowledge.check_attachment_batch": { projectId: P, recordKind: "task", recordId: T, files: [{ filename: "a.txt", size: 5, sha256: sha("hello") }] },
      "knowledge.create_attachment": { projectId: P, recordKind: "task", recordId: T, filename: "a.txt", mediaType: "text/plain", dataBase64: Buffer.from("hello").toString("base64") },
    };
    for (const [id, raw] of Object.entries(raws)) {
      const result = await run(c, id, context, raw, id === "knowledge.create_attachment" ? "x-1" : undefined);
      expect(result, id).toMatchObject({ ok: false, error: { category: "unavailable", reason: "attachments_unavailable" } });
      if (id === "knowledge.create_attachment") expect(result, id).toMatchObject({ error: { effect: "not_started" } });
    }
    expect(await f.attachmentRows()).toBe(0);
    expect(f.notifications).toEqual([]);
    expect(existsSync(f.paths.knowledgeAttachmentDirectory)).toBe(false);
    expect(await f.legacyIdempotency()).toBe(0);
  });

  it("uploads, replays, lists, reports policy, checks a manifest and downloads on the explicit directory, translating real refusals", async () => {
    const f = await storeFixture();
    const c = compose(f, { objectDirectory: f.objects, limits: LIMITS });
    const context = await installation(c);
    const T = await task(c, context);
    f.notifications.length = 0;
    const bytes = Buffer.from("hello");
    const upload = { projectId: P, recordKind: "task", recordId: T, filename: "proof.txt", mediaType: "text/plain", dataBase64: bytes.toString("base64"), sha256: sha(bytes) };

    // A fresh keyed upload: one record, one object in the configured directory, one notification.
    const first = await run(c, "knowledge.create_attachment", context, upload, "u-1");
    expect(first).toMatchObject({ ok: true, replayed: false });
    if (!first.ok) throw new Error("upload refused");
    const attachment = (first.value as { value: KnowledgeAttachment }).value;
    expect(attachment).toMatchObject({ projectId: P, recordKind: "task", recordId: T, filename: "proof.txt", mediaType: "text/plain",
      size: 5, sha256: sha(bytes), createdBy: "installation", createdAt: iso(NOW) });
    expect(await f.attachmentRows()).toBe(1);
    expect(f.objectFiles()).toBe(1);
    expect(existsSync(f.paths.knowledgeAttachmentDirectory)).toBe(false);
    expect(f.notifications).toEqual([P]);

    // The same key replays the retained answer with no second record, object or notification.
    f.clock.now += 1_000;
    expect(await run(c, "knowledge.create_attachment", context, upload, "u-1")).toEqual({ ok: true, value: first.value, replayed: true });
    expect(await f.attachmentRows()).toBe(1);
    expect(f.objectFiles()).toBe(1);
    expect(f.notifications).toEqual([P]);

    // Reads over the same store and directory.
    expect(await run(c, "knowledge.attachments", context, { projectId: P, recordKind: "task", recordId: T }))
      .toMatchObject({ ok: true, value: { items: [attachment], nextOffset: null } });
    expect(await run(c, "knowledge.attachment_policy", context, { projectId: P }))
      .toMatchObject({ ok: true, value: { projectId: P, limits: LIMITS, used: { bytes: 5, files: 1 }, remaining: { bytes: 27, files: 3 }, exceeded: [] } });
    expect(await run(c, "knowledge.attachment", context, { projectId: P, attachmentId: attachment.id }))
      .toMatchObject({ ok: true, value: { attachment, dataBase64: bytes.toString("base64") } });

    // The manifest: the committed retry is excluded from incoming usage; a changed digest under its key is idempotency_conflict.
    const entry = { filename: "proof.txt", size: 5, sha256: sha(bytes), mediaType: "text/plain", idempotencyKey: "u-1" };
    expect(await run(c, "knowledge.check_attachment_batch", context, { projectId: P, recordKind: "task", recordId: T, files: [entry, { filename: "next.txt", size: 3, sha256: sha("abc") }] }))
      .toMatchObject({ ok: true, value: { accepted: true, incoming: { bytes: 3, files: 1 }, replayedFiles: ["proof.txt"], violations: [] } });
    expect(await run(c, "knowledge.check_attachment_batch", context, { projectId: P, recordKind: "task", recordId: T, files: [{ ...entry, sha256: "f".repeat(64) }] }))
      .toMatchObject({ ok: false, error: { category: "conflict", reason: "idempotency_conflict" } });

    // Real refusals of the domain, translated without details and before anything is written.
    const over = Buffer.alloc(LIMITS.fileBytes + 1, 1);
    const tooLarge = await run(c, "knowledge.create_attachment", context, { ...upload, filename: "big.bin", dataBase64: over.toString("base64"), sha256: sha(over) }, "u-2");
    expect(tooLarge).toMatchObject({ ok: false, error: { category: "payload_too_large", reason: "limit_exceeded", effect: "not_started" } });
    expect(JSON.stringify(tooLarge)).not.toMatch(/violations|recovery|big\.bin/);
    const mismatch = await run(c, "knowledge.create_attachment", context, { ...upload, filename: "other.txt", sha256: "0".repeat(64) }, "u-3");
    expect(mismatch).toMatchObject({ ok: false, error: { category: "invalid_request", reason: "invalid_input", effect: "not_started" } });
    expect(await run(c, "knowledge.attachment", context, { projectId: P, attachmentId: "missing" }))
      .toMatchObject({ ok: false, error: { category: "not_found", reason: "resource_not_found" } });
    expect(await f.attachmentRows()).toBe(1);
    expect(f.objectFiles()).toBe(1);
    expect(f.notifications).toEqual([P]);
    expect(await f.legacyIdempotency()).toBe(0);
  });
});

describe("Knowledge attachment download and late archival faults in the production composition (D3-2c)", () => {
  const bytes = Buffer.from("hello");
  /** One stored attachment on the configured directory, through the registered upload. */
  async function stored() {
    const f = await storeFixture();
    const c = compose(f, { objectDirectory: f.objects, limits: LIMITS });
    const context = await installation(c);
    const T = await task(c, context);
    const created = await run(c, "knowledge.create_attachment", context,
      { projectId: P, recordKind: "task", recordId: T, filename: "proof.txt", mediaType: "text/plain", dataBase64: bytes.toString("base64"), sha256: sha(bytes) }, "u-1");
    if (!created.ok) throw new Error(`upload refused: ${created.error.reason}`);
    const attachment = (created.value as { value: KnowledgeAttachment }).value;
    const shard = join(f.objects, attachment.sha256.slice(0, 2));
    const path = join(shard, attachment.sha256);
    const update = (sql: string, value: unknown) => f.admitted(() => ownedFixtureDatabase(f.store).prepare(sql).run(value, attachment.id));
    f.notifications.length = 0;
    return { f, c, context, attachment, shard, path, update, download: () => run(c, "knowledge.attachment", context, { projectId: P, attachmentId: attachment.id }) };
  }
  type Stored = Awaited<ReturnType<typeof stored>>;
  const UNSAFE = { ok: false, error: { category: "unavailable", status: 503, reason: "attachment_storage_unsafe", retry: "none", effect: null } };
  const INTEGRITY = { ok: false, error: { category: "internal", status: 500, reason: "attachment_integrity", retry: "none", effect: null } };
  /** The whole answer, and that it names neither a storage path nor the digest. */
  const answered = async (s: Stored, expected: unknown) => {
    const result = await s.download();
    expect(result).toEqual(expected);
    expect(JSON.stringify(result)).not.toMatch(new RegExp(`${s.f.root}|${s.attachment.sha256.slice(0, 12)}|objects`));
  };

  it.each<[string, (s: Stored) => void | Promise<void>]>([
    ["a group-writable object root", s => chmodSync(s.f.objects, 0o775)],
    ["a group-writable shard", s => chmodSync(s.shard, 0o775)],
    ["an object replaced by a symbolic link", s => { const other = join(s.f.objects, "other"); writeFileSync(other, bytes); unlinkSync(s.path); symlinkSync(other, s.path); }],
  ])("answers a download over %s with unavailable/attachment_storage_unsafe, read-only", async (_name, damage) => {
    const s = await stored();
    await damage(s);
    const modes = () => [s.f.objects, s.shard].map(directory => lstatSync(directory).mode & 0o7777);
    const before = modes();
    await answered(s, UNSAFE);
    await answered(s, UNSAFE);
    // Nothing narrowed, created or written; no second record and no notification.
    expect(modes()).toEqual(before);
    expect(existsSync(s.f.paths.knowledgeAttachmentDirectory)).toBe(false);
    expect(await s.f.attachmentRows()).toBe(1);
    expect(s.f.notifications).toEqual([]);
  });

  it.each<[string, (s: Stored) => void | Promise<unknown>]>([
    ["a missing object", s => unlinkSync(s.path)],
    ["a missing shard", s => rmSync(s.shard, { recursive: true })],
    ["changed content of the same size", s => { unlinkSync(s.path); writeFileSync(s.path, "HELLO", { mode: 0o600 }); }],
    ["a truncated object", s => { unlinkSync(s.path); writeFileSync(s.path, "hell", { mode: 0o600 }); }],
    ["an invalid stored digest", s => s.update("UPDATE knowledge_attachments SET sha256=? WHERE id=?", s.attachment.sha256.toUpperCase())],
    ["a stored size that differs from the object", s => s.update("UPDATE knowledge_attachments SET size=? WHERE id=?", 4)],
  ])("answers a download of %s with internal/attachment_integrity, creating nothing", async (_name, damage) => {
    const s = await stored();
    await damage(s);
    const files = s.f.objectFiles();
    await answered(s, INTEGRITY);
    await answered(s, INTEGRITY);
    expect(s.f.objectFiles()).toBe(files);
    expect(existsSync(s.f.paths.knowledgeAttachmentDirectory)).toBe(false);
    expect(await s.f.attachmentRows()).toBe(1);
    expect(s.f.notifications).toEqual([]);
  });

  it("keeps a valid download and the earlier refusals unchanged", async () => {
    const s = await stored();
    expect(await s.download()).toMatchObject({ ok: true, value: { attachment: s.attachment, dataBase64: bytes.toString("base64") } });
    expect(await run(s.c, "knowledge.attachment", s.context, { projectId: P, attachmentId: "missing" }))
      .toEqual({ ok: false, error: { category: "not_found", status: 404, reason: "resource_not_found", retry: "none", effect: null } });
    expect(await run(s.c, "knowledge.attachment", s.context, { projectId: "project-b", attachmentId: s.attachment.id }))
      .toEqual({ ok: false, error: { category: "not_found", status: 404, reason: "resource_not_found", retry: "none", effect: null } });
  });
});

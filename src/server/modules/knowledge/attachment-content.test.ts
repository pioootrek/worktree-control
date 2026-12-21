// test-tier: heavy (durable SQLite stores and attachment objects)
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { attachmentObjectPath } from "@/server/attachment-objects";
import { tokenModeIdentity } from "@/server/infrastructure/sqlite/fixtures/token-mode-identity";
import { SqliteStateStore } from "@/server/infrastructure/sqlite/sqlite-state-store";
import { ownedFixtureDatabase } from "@/server/unmanaged-sqlite-fixture";
import type { KnowledgeAttachmentRequest } from "@/shared/contracts/knowledge-attachment-operations";
import type { KnowledgeAttachment, KnowledgeAttachmentLimits, KnowledgeAttachmentManifestEntry } from "@/shared/contracts/knowledge-attachments";
import type { AuthenticatedPrincipal } from "@/server/modules/identity";
import { KnowledgeAttachmentFault, runKnowledgeAttachment, type KnowledgeAttachmentFaultKind, type KnowledgeAttachmentScope } from "./attachment-content";
import { publishKnowledgeAttachment } from "./durable-attachments";
import { KnowledgeAttachmentService } from "./legacy-attachment-fixture";
import type { KnowledgeOperationsMutationContext, KnowledgeTask, KnowledgeThread } from "./contracts";
import { KnowledgeError } from "./knowledge-error";

/**
 * D3-2c: the five attachment operations as the operations runner calls them
 * (`runKnowledgeAttachment`), over the real SQLite store and object
 * directory. The runner's authorization, retention, replay and notifications
 * are out of scope; this file covers what it relies on: refusals before any
 * filesystem write, the recheck after publication and inside the metadata
 * transaction, the commit point, verified retries in preflight, safe
 * downloads and the legacy DTOs.
 */

const NOW = "2026-12-21T10:00:00.000Z";
const A = "project-a";
const B = "project-b";
const TASK = "task-a";
const LIMITS: KnowledgeAttachmentLimits = { fileBytes: 16, projectBytes: 64, projectFiles: 4 };
type Actor = KnowledgeOperationsMutationContext["actor"];
const AGENT: Actor = { principalId: "agent-1", authenticationMethod: "agent_token" };

vi.mock("node:fs", async importOriginal => ({ ...await importOriginal<typeof import("node:fs")>() }));
const stores: SqliteStateStore[] = [];
const directories: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const b64 = (data: string) => Buffer.from(data).toString("base64");
const task = (id: string, projectId: string): KnowledgeTask => ({ id, projectId, title: "Task", description: "Deliver it", status: "open", priority: "next", revision: 1, createdBy: "agent-1", createdAt: NOW, updatedAt: NOW });
const thread = (id: string, projectId: string): KnowledgeThread => ({ id, projectId, title: "Decision", body: "Body", revision: 1, createdBy: "agent-1", createdAt: NOW, updatedAt: NOW });
const request = (operation: string, input: Record<string, unknown>) => ({ operation, input }) as unknown as KnowledgeAttachmentRequest;
const upload = (input: Record<string, unknown> = {}) => request("create_attachment",
  { projectId: A, recordKind: "task", recordId: TASK, filename: "proof.txt", mediaType: "text/plain", dataBase64: b64("evidence"), ...input });

/** Two active projects, each with a task and a thread; objects live under a directory nothing has created yet. */
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "worktree-control-attachment-content-"));
  directories.push(directory);
  const store = new SqliteStateStore(join(directory, "state.sqlite3"));
  stores.push(store);
  tokenModeIdentity(store);
  store.savePrincipal({ id: "agent-1", kind: "agent", status: "active" }, "test");
  const context = (projectId: string, actor: Actor = AGENT): KnowledgeOperationsMutationContext => ({ via: "operations", projectId, actor });
  for (const id of [A, B]) {
    store.saveKnowledgeProject({ id, name: id, status: "active", revision: 1, createdAt: NOW, updatedAt: NOW }, "test");
    const suffix = id === A ? "a" : "b";
    store.createTask(task(`task-${suffix}`, id), context(id));
    store.createThread(thread(`thread-${suffix}`, id), context(id));
  }
  const objects = join(directory, "attachments");
  const database = ownedFixtureDatabase(store);
  const rows = (projectId = A) => database.prepare("SELECT * FROM knowledge_attachments WHERE project_id=? ORDER BY id").all(projectId);
  const idempotency = () => database.prepare("SELECT count(*) total FROM knowledge_idempotency").get() as { total: number };
  /** A metadata row without an object, to charge quota. */
  const seed = (id: string, size: number, projectId = A) => store.saveAttachment({ id, projectId, recordKind: "task", recordId: projectId === A ? TASK : "task-b",
    filename: `${id}.bin`, mediaType: "application/octet-stream", size, sha256: "c".repeat(64), createdBy: "agent-1", createdAt: NOW }, context(projectId));
  const archive = (projectId = A) => {
    const current = store.getKnowledgeProject(projectId)!;
    store.updateKnowledgeProject({ ...current, status: "archived", revision: current.revision + 1, updatedAt: NOW }, current.revision, context(projectId));
  };
  const legacy = new KnowledgeAttachmentService(store, { authorizeKnowledge: () => undefined }, objects, LIMITS);
  return { store, database, objects, rows, idempotency, seed, archive, legacy, context };
}

/** A runner scope recording its calls in order, with optional hooks. */
function scope(options: { actor?: Actor | null; id?: () => string; now?: string; recheck?: (call: number) => void; retries?: Map<string, KnowledgeAttachment>; events?: string[] } = {}) {
  const events = options.events ?? [];
  const commits: object[] = [];
  let rechecks = 0, ids = 0;
  const retried: string[] = [];
  const value: KnowledgeAttachmentScope = {
    now: options.now ?? NOW,
    id: options.id ?? (() => `attachment-${++ids}`),
    ...(options.actor === null ? {} : { actor: options.actor ?? AGENT }),
    commit: candidate => { events.push("commit"); commits.push(structuredClone(candidate)); },
    recheck: () => { rechecks++; events.push(`recheck:${rechecks}`); options.recheck?.(rechecks); },
    retry: key => { retried.push(key); return options.retries?.get(key) ?? null; },
  };
  return { scope: value, events, commits, retried, rechecks: () => rechecks };
}

function refusal(call: () => unknown): Error {
  try { call(); } catch (error) { return error as Error; }
  throw new Error("Expected a refusal.");
}

function knowledgeRefusal(call: () => unknown, code: string): KnowledgeError {
  const error = refusal(call);
  expect(error).toBeInstanceOf(KnowledgeError);
  expect((error as KnowledgeError).code).toBe(code);
  return error as KnowledgeError;
}

/** A typed fault of the given kind, with its fixed message and no cause. */
function faultRefusal(call: () => unknown, kind: KnowledgeAttachmentFaultKind): KnowledgeAttachmentFault {
  const error = refusal(call);
  expectFault(error, kind);
  return error as KnowledgeAttachmentFault;
}
const FAULT_MESSAGES: Record<KnowledgeAttachmentFaultKind, string> = {
  project_archived: "Projekt wiedzy jest zarchiwizowany.",
  storage_unsafe: "Unsafe attachment object path.",
  integrity: "Attachment integrity check failed.",
};
function expectFault(error: unknown, kind: KnowledgeAttachmentFaultKind): void {
  expect(error).toBeInstanceOf(KnowledgeAttachmentFault);
  expect(error).not.toBeInstanceOf(KnowledgeError);
  expect(error).toMatchObject({ name: "KnowledgeAttachmentFault", kind, message: FAULT_MESSAGES[kind] });
  expect((error as Error).cause).toBeUndefined();
}

const run = (f: ReturnType<typeof fixture>, value: KnowledgeAttachmentRequest, s: ReturnType<typeof scope>) => runKnowledgeAttachment(f.store, f.objects, LIMITS, value, s.scope);

describe("knowledge.create_attachment", () => {
  it("publishes, rechecks, commits and writes once with the operations context", () => {
    const f = fixture();
    const events: string[] = [];
    const save = f.store.saveAttachment.bind(f.store);
    f.store.saveAttachment = (value, context, admit) => {
      events.push("save");
      expect(context).toEqual({ via: "operations", projectId: A, actor: AGENT });
      return save(value, context, admit);
    };
    const observed: Array<{ object: boolean; transaction: boolean }> = [];
    const s = scope({ events, recheck: () => observed.push({ object: existsSync(join(f.objects, sha("evidence").slice(0, 2), sha("evidence"))), transaction: f.database.inTransaction }) });

    const result = run(f, upload({ sha256: sha("evidence") }), s);

    const expected: KnowledgeAttachment = { id: "attachment-1", projectId: A, recordKind: "task", recordId: TASK, filename: "proof.txt", mediaType: "text/plain",
      size: 8, sha256: sha("evidence"), createdBy: "agent-1", createdAt: NOW };
    expect(result).toEqual({ value: expected });
    expect(Object.keys(result)).toEqual(["value"]);
    expect(s.commits).toEqual([{ value: expected }]);
    expect(events).toEqual(["recheck:1", "commit", "save", "recheck:2"]);
    expect(observed).toEqual([{ object: true, transaction: false }, { object: true, transaction: true }]);
    expect(f.store.getAttachment(A, "attachment-1")).toEqual(expected);
    expect(readFileSync(join(f.objects, expected.sha256.slice(0, 2), expected.sha256), "utf8")).toBe("evidence");
    expect(f.idempotency().total).toBe(0);
    expect(s.retried).toEqual([]);
  });

  it("records the verified author and the phase clock, normalized", () => {
    const f = fixture();
    const actor: Actor = { principalId: "agent-1", authenticationMethod: "provider_session" };
    const s = scope({ actor, now: "2026-12-21T12:00:00+02:00" });
    const { value } = run(f, upload(), s) as { value: KnowledgeAttachment };
    expect(value).toMatchObject({ createdBy: "agent-1", createdAt: "2026-12-21T10:00:00.000Z" });
  });

  it("returns the same attachment fields as the legacy upload", () => {
    const f = fixture();
    const legacy = f.legacy.upload(A, "task", TASK, { filename: "legacy.txt", mediaType: "text/plain", data: Buffer.from("legacy"), idempotencyKey: "legacy" },
      { principalId: "agent-1" } as AuthenticatedPrincipal);
    const { value } = run(f, upload(), scope()) as { value: KnowledgeAttachment };
    expect(Object.keys(value).sort()).toEqual(Object.keys(legacy.value).sort());
  });

  const before: Array<[string, Record<string, unknown>, string]> = [
    ["missing padding", { dataBase64: "ZXZpZGVuY2U" }, "invalid_request"],
    ["whitespace", { dataBase64: "ZXZp ZGVuY2U=" }, "invalid_request"],
    ["a data URL", { dataBase64: "data:text/plain;base64,ZXZpZGVuY2U=" }, "invalid_request"],
    ["non-zero trailing bits", { dataBase64: "ZXZpZGVuY2V=" }, "invalid_request"],
    ["an empty payload", { dataBase64: "" }, "invalid_request"],
    ["a hash that differs from the content", { sha256: "a".repeat(64) }, "invalid_request"],
    ["a path in the filename", { filename: "../proof.txt" }, "invalid_request"],
    ["a control character in the filename", { filename: "proof\u0000.txt" }, "invalid_request"],
    ["an empty media type", { mediaType: "" }, "invalid_request"],
    ["a file above fileBytes", { dataBase64: b64("x".repeat(17)) }, "limit_exceeded"],
    ["a missing target", { recordId: "task-missing" }, "not_found"],
    ["a target of another kind", { recordKind: "thread" }, "not_found"],
    ["a target in another project", { recordId: "task-b" }, "not_found"],
  ];
  it.each(before)("refuses %s before any filesystem write", (_name, input, code) => {
    const f = fixture();
    const s = scope();
    knowledgeRefusal(() => run(f, upload(input), s), code);
    expect(existsSync(f.objects)).toBe(false);
    expect(s.commits).toEqual([]);
    expect(s.rechecks()).toBe(0);
    expect(f.rows()).toEqual([]);
  });

  it("refuses an archived project before any filesystem write", () => {
    const f = fixture();
    f.archive();
    const s = scope();
    faultRefusal(() => run(f, upload(), s), "project_archived");
    expect(existsSync(f.objects)).toBe(false);
    expect(s.commits).toEqual([]);
  });

  it.each<[string, (f: ReturnType<typeof fixture>) => void]>([
    ["projectFiles", f => { for (let index = 0; index < 4; index++) f.seed(`seed-${index}`, 1); }],
    ["projectBytes", f => { f.seed("seed-0", 16); f.seed("seed-1", 16); f.seed("seed-2", 30); }],
  ])("refuses a %s overage before any filesystem write, with violations and recovery", (constraint, fill) => {
    const f = fixture();
    fill(f);
    const s = scope();
    const error = knowledgeRefusal(() => run(f, upload(), s), "limit_exceeded");
    expect(error.details?.violations.map(violation => violation.constraint)).toEqual([constraint]);
    expect(error.details?.recovery).toEqual(expect.any(String));
    expect(existsSync(f.objects)).toBe(false);
    expect(s.commits).toEqual([]);
  });

  it("charges only its own project", () => {
    const f = fixture();
    for (let index = 0; index < 4; index++) f.seed(`seed-b-${index}`, 1, B);
    expect(run(f, upload(), scope())).toMatchObject({ value: { projectId: A } });
  });

  it.each([
    ["no author", { actor: null }],
    ["an author without a method", { actor: { principalId: "agent-1" } as unknown as Actor }],
    ["an invalid generated ID", { id: () => " bad id" }],
    ["an unusable clock", { now: "not a time" }],
  ])("treats %s as a wiring fault before any filesystem write", (_name, options) => {
    const f = fixture();
    const s = scope(options as Parameters<typeof scope>[0]);
    const error = refusal(() => run(f, upload(), s));
    expect(error).not.toBeInstanceOf(KnowledgeError);
    expect(existsSync(f.objects)).toBe(false);
    expect(s.commits).toEqual([]);
  });

  it("refuses invalid installed limits as a wiring fault", () => {
    const f = fixture();
    const error = refusal(() => runKnowledgeAttachment(f.store, f.objects, { fileBytes: 0, projectBytes: 1, projectFiles: 1 }, upload(), scope().scope));
    expect(error).toBeInstanceOf(TypeError);
    expect(existsSync(f.objects)).toBe(false);
  });

  it("stops at an authority change after publication without a commit or a row", () => {
    const f = fixture();
    const revoked = new Error("authority changed");
    const s = scope({ recheck: () => { throw revoked; } });
    expect(refusal(() => run(f, upload(), s))).toBe(revoked);
    expect(existsSync(join(f.objects, sha("evidence").slice(0, 2), sha("evidence")))).toBe(true);
    expect(s.commits).toEqual([]);
    expect(f.rows()).toEqual([]);
  });

  it("rolls back the metadata when authority changes inside the transaction", () => {
    const f = fixture();
    const revoked = new Error("authority changed");
    const s = scope({ recheck: call => { if (call === 2) throw revoked; } });
    expect(refusal(() => run(f, upload(), s))).toBe(revoked);
    expect(s.commits).toHaveLength(1);
    expect(f.rows()).toEqual([]);
  });

  it("checks capacity again after publication", () => {
    const f = fixture();
    const s = scope({ recheck: call => { if (call === 1) for (let index = 0; index < 4; index++) f.seed(`late-${index}`, 1); } });
    const error = knowledgeRefusal(() => run(f, upload(), s), "limit_exceeded");
    expect(error.details?.violations.map(violation => violation.constraint)).toEqual(["projectFiles"]);
    expect(s.commits).toEqual([]);
    expect(f.rows().length).toBe(4);
  });

  it("checks capacity, the project and the target again inside the transaction", () => {
    const capacity = fixture();
    const filled = scope({ recheck: call => { if (call === 2) for (let index = 0; index < 4; index++) capacity.seed(`late-${index}`, 1); } });
    knowledgeRefusal(() => run(capacity, upload(), filled), "limit_exceeded");
    expect(capacity.rows()).toEqual([]);

    const archived = fixture();
    const archiving = scope({ recheck: call => { if (call === 2) archived.archive(); } });
    faultRefusal(() => run(archived, upload(), archiving), "project_archived");
    expect(archiving.commits).toHaveLength(1);
    expect(archived.rows()).toEqual([]);
    expect(archived.store.getKnowledgeProject(A)?.status).toBe("active");
  });

  it("checks the project and target again after publication", () => {
    const f = fixture();
    const s = scope({ recheck: call => { if (call === 1) f.archive(); } });
    faultRefusal(() => run(f, upload(), s), "project_archived");
    expect(existsSync(join(f.objects, sha("evidence").slice(0, 2), sha("evidence")))).toBe(true);
    expect(s.commits).toEqual([]);
    expect(f.rows()).toEqual([]);
  });
});

describe("knowledge.check_attachment_batch", () => {
  const entry = (filename: string, data: string, extra: Partial<KnowledgeAttachmentManifestEntry> = {}): KnowledgeAttachmentManifestEntry =>
    ({ filename, size: Buffer.byteLength(data), sha256: sha(data), ...extra });
  const batch = (files: KnowledgeAttachmentManifestEntry[], input: Record<string, unknown> = {}) =>
    request("check_attachment_batch", { projectId: A, recordKind: "task", recordId: TASK, files, ...input });
  const legacyActor = { principalId: "agent-1" } as AuthenticatedPrincipal;

  /** A committed upload and the retained attachment the runner would lend for its key. */
  const committed = (f: ReturnType<typeof fixture>) => {
    const { value } = run(f, upload(), scope({ id: () => "committed-1" })) as { value: KnowledgeAttachment };
    return { value, retries: new Map([["key-1", value]]) };
  };

  it("returns the legacy preflight for new files without touching retention or the commit point", () => {
    const f = fixture();
    const files = [entry("a.txt", "first"), entry("b.txt", "second")];
    const s = scope();
    const result = run(f, batch(files), s);
    expect(result).toEqual(f.legacy.checkBatch(A, "task", TASK, files, legacyActor));
    expect(result).toMatchObject({ accepted: true, incoming: { bytes: 11, files: 2 }, replayedFiles: [], reservesCapacity: false, atomicUpload: false });
    expect(s.commits).toEqual([]);
    expect(s.rechecks()).toBe(0);
    expect(s.retried).toEqual([]);
    expect(existsSync(f.objects)).toBe(false);
  });

  it("reports every violation of the combined set and returns evidence", () => {
    const f = fixture();
    const evidence = { setId: "set-1", taskId: TASK, commit: "d".repeat(40), command: "pnpm test", result: "passed", executedAt: NOW, scope: "unit" };
    const files = [entry("big.bin", "x".repeat(17)), ...["1", "2", "3", "4"].map(name => entry(`${name}.txt`, name))];
    const result = run(f, batch(files, { evidence }), scope());
    expect(result).toEqual(f.legacy.checkBatch(A, "task", TASK, files, legacyActor, evidence as never));
    expect(result).toMatchObject({ accepted: false, evidence });
    expect((result as { violations: Array<{ constraint: string }> }).violations.map(violation => violation.constraint)).toEqual(["fileBytes", "projectFiles"]);
  });

  it("excludes a confirmed retry and accepts an entirely confirmed set above the current quota", () => {
    const f = fixture();
    const { retries } = committed(f);
    for (let index = 0; index < 3; index++) f.seed(`seed-${index}`, 1);
    const s = scope({ retries });
    const result = run(f, batch([entry("proof.txt", "evidence", { mediaType: "text/plain", idempotencyKey: "key-1" })]), s);
    expect(result).toMatchObject({ accepted: true, incoming: { bytes: 0, files: 0 }, violations: [], replayedFiles: ["proof.txt"] });
    expect(s.retried).toEqual(["key-1"]);
  });

  it("counts an unconfirmed key as incoming and still refuses a mixed set above the quota", () => {
    const f = fixture();
    const { retries } = committed(f);
    for (let index = 0; index < 3; index++) f.seed(`seed-${index}`, 1);
    const result = run(f, batch([
      entry("proof.txt", "evidence", { mediaType: "text/plain", idempotencyKey: "key-1" }),
      entry("new.txt", "new", { mediaType: "text/plain", idempotencyKey: "key-2" }),
    ]), scope({ retries }));
    expect(result).toMatchObject({ accepted: false, incoming: { bytes: 3, files: 1 }, replayedFiles: ["proof.txt"] });
  });

  it.each<[string, (value: KnowledgeAttachment) => Partial<KnowledgeAttachment>]>([
    ["project", () => ({ projectId: B })],
    ["record kind", () => ({ recordKind: "thread" })],
    ["record", () => ({ recordId: "task-other" })],
    ["filename", () => ({ filename: "other.txt" })],
    ["media type", () => ({ mediaType: "application/json" })],
    ["hash", () => ({ sha256: "e".repeat(64) })],
  ])("refuses a retained upload with another %s as idempotency_conflict", (_field, change) => {
    const f = fixture();
    const { value } = committed(f);
    const retries = new Map([["key-1", { ...value, ...change(value) }]]);
    knowledgeRefusal(() => run(f, batch([entry("proof.txt", "evidence", { mediaType: "text/plain", idempotencyKey: "key-1" })]), scope({ retries })), "idempotency_conflict");
  });

  it("refuses a retry whose declared size differs from the committed content", () => {
    const f = fixture();
    const { retries } = committed(f);
    knowledgeRefusal(() => run(f, batch([{ ...entry("proof.txt", "evidence", { mediaType: "text/plain", idempotencyKey: "key-1" }), size: 9 }]), scope({ retries })), "invalid_request");
  });

  it.each<[string, KnowledgeAttachmentManifestEntry[], Record<string, unknown>, string]>([
    ["an empty manifest", [], {}, "invalid_request"],
    ["duplicate filenames", [entry("a.txt", "1"), entry("a.txt", "2")], {}, "invalid_request"],
    ["an uppercase hash", [{ ...entry("a.txt", "1"), sha256: sha("1").toUpperCase() }], {}, "invalid_request"],
    ["a zero size", [{ ...entry("a.txt", "1"), size: 0 }], {}, "invalid_request"],
    ["a key without a media type", [entry("a.txt", "1", { idempotencyKey: "key-1" })], {}, "invalid_request"],
    ["a key outside the runner grammar", [entry("a.txt", "1", { mediaType: "text/plain", idempotencyKey: "key 1" })], {}, "invalid_request"],
    ["a key above 128 characters", [entry("a.txt", "1", { mediaType: "text/plain", idempotencyKey: "k".repeat(129) })], {}, "invalid_request"],
    ["a repeated key", [entry("a.txt", "1", { mediaType: "text/plain", idempotencyKey: "key-1" }), entry("b.txt", "2", { mediaType: "text/plain", idempotencyKey: "key-1" })], {}, "invalid_request"],
    ["evidence for another task", [entry("a.txt", "1")], { evidence: { setId: "s", taskId: "task-other", commit: "d".repeat(40), command: "c", result: "passed", executedAt: NOW, scope: "s" } }, "invalid_request"],
    ["a missing target", [entry("a.txt", "1")], { recordId: "task-missing" }, "not_found"],
    ["a target in another project", [entry("a.txt", "1")], { recordId: "task-b" }, "not_found"],
  ])("refuses %s", (_name, files, input, code) => {
    const f = fixture();
    knowledgeRefusal(() => run(f, batch(files, input), scope()), code);
  });

  it("refuses an archived project, even for an entirely confirmed set", () => {
    const f = fixture();
    const { retries } = committed(f);
    f.archive();
    faultRefusal(() => run(f, batch([entry("proof.txt", "evidence", { mediaType: "text/plain", idempotencyKey: "key-1" })]), scope({ retries })), "project_archived");
  });
});

describe("knowledge.attachments, knowledge.attachment_policy and knowledge.attachment", () => {
  const download = (attachmentId = "attachment-1", projectId = A) => request("attachment", { projectId, attachmentId });
  const stored = (f: ReturnType<typeof fixture>, data = "evidence") => {
    const { value } = run(f, upload({ dataBase64: b64(data) }), scope()) as { value: KnowledgeAttachment };
    return { value, path: join(f.objects, value.sha256.slice(0, 2), value.sha256) };
  };
  const legacyActor = { principalId: "agent-1" } as AuthenticatedPrincipal;

  it("returns the legacy list, policy and download on an archived project above its policy", () => {
    const f = fixture();
    const { value } = stored(f);
    for (let index = 0; index < 4; index++) f.seed(`seed-${index}`, 20);
    f.archive();
    const list = run(f, request("attachments", { projectId: A, recordKind: "task", recordId: TASK, limit: 2 }), scope());
    expect(list).toEqual(f.legacy.list(A, "task", TASK, legacyActor, 2, 0));
    expect(Object.keys(list)).toEqual(["items", "nextOffset"]);
    expect(list).toMatchObject({ nextOffset: 2 });
    const policy = run(f, request("attachment_policy", { projectId: A }), scope());
    expect(policy).toEqual(f.legacy.policy(A, legacyActor));
    expect(policy).toMatchObject({ exceeded: [{ constraint: "projectBytes" }, { constraint: "projectFiles" }, { constraint: "fileBytes" }] });
    const legacy = f.legacy.download(A, value.id, legacyActor);
    const result = run(f, download(), scope());
    expect(result).toEqual({ attachment: legacy.attachment, disposition: legacy.disposition, dataBase64: Buffer.from(legacy.data).toString("base64") });
    expect(Object.keys(result)).toEqual(["attachment", "disposition", "dataBase64"]);
    expect((result as { dataBase64: string }).dataBase64).toBe(b64("evidence"));
  });

  it("reads a zero-byte attachment stored by Hub import", () => {
    const f = fixture();
    const empty: KnowledgeAttachment = { id: "imported-empty", projectId: A, recordKind: "task", recordId: TASK, filename: "empty.txt", mediaType: "application/octet-stream",
      size: 0, sha256: sha(""), createdBy: "agent-1", createdAt: NOW };
    publishKnowledgeAttachment(f.objects, { sha256: empty.sha256, size: 0 }, Buffer.alloc(0));
    f.store.saveAttachment(empty, f.context(A));
    expect(run(f, request("attachments", { projectId: A, recordKind: "task", recordId: TASK }), scope())).toEqual({ items: [empty], nextOffset: null });
    const result = run(f, download(empty.id), scope());
    expect(result).toEqual({ attachment: empty, disposition: "attachment", dataBase64: "" });
    const legacy = f.legacy.download(A, empty.id, legacyActor);
    expect(result).toEqual({ attachment: legacy.attachment, disposition: legacy.disposition, dataBase64: Buffer.from(legacy.data).toString("base64") });
    expect(run(f, request("attachment_policy", { projectId: A }), scope())).toMatchObject({ used: { bytes: 0, files: 1 }, largestFileBytes: 0, exceeded: [] });
  });

  it("refuses a zero-byte object whose stored hash is not the empty hash", () => {
    const f = fixture();
    publishKnowledgeAttachment(f.objects, { sha256: sha(""), size: 0 }, Buffer.alloc(0));
    f.store.saveAttachment({ id: "imported-empty", projectId: A, recordKind: "task", recordId: TASK, filename: "empty.txt", mediaType: "text/plain",
      size: 0, sha256: sha(""), createdBy: "agent-1", createdAt: NOW }, f.context(A));
    f.database.prepare("UPDATE knowledge_attachments SET sha256=? WHERE id=?").run(sha("x"), "imported-empty");
    faultRefusal(() => run(f, download("imported-empty"), scope()), "integrity");
  });

  it("lists an empty page for a missing target and refuses an unknown or foreign attachment", () => {
    const f = fixture();
    stored(f);
    expect(run(f, request("attachments", { projectId: A, recordKind: "task", recordId: "task-missing" }), scope())).toEqual({ items: [], nextOffset: null });
    knowledgeRefusal(() => run(f, download("attachment-missing"), scope()), "not_found");
    knowledgeRefusal(() => run(f, download("attachment-1", B), scope()), "not_found");
  });

  it.each<[string, (f: ReturnType<typeof fixture>, path: string, value: KnowledgeAttachment) => void, KnowledgeAttachmentFaultKind]>([
    ["a missing object", (_f, path) => unlinkSync(path), "integrity"],
    ["changed content of the same size", (_f, path) => { rmSync(path); writeFileSync(path, "Evidence"); }, "integrity"],
    ["a truncated object", (_f, path) => { rmSync(path); writeFileSync(path, "evid"); }, "integrity"],
    ["a grown object", (_f, path) => { rmSync(path); writeFileSync(path, "evidence!"); }, "integrity"],
    ["an object replaced by a symbolic link", (f, path) => { const other = join(f.objects, "other"); writeFileSync(other, "evidence"); rmSync(path); symlinkSync(other, path); }, "storage_unsafe"],
    ["an object replaced by a directory", (_f, path) => { rmSync(path); mkdirSync(path); }, "storage_unsafe"],
    ["a shard replaced by a symbolic link", (f, path, value) => {
      const shard = join(f.objects, value.sha256.slice(0, 2)), moved = join(f.objects, "moved");
      renameSync(shard, moved); symlinkSync(moved, shard); void path;
    }, "storage_unsafe"],
    ["a corrupt stored hash", (f, _path, value) => { f.database.prepare("UPDATE knowledge_attachments SET sha256=? WHERE id=?").run(`../../${"0".repeat(58)}`, value.id); }, "integrity"],
    ["an uppercase stored hash", (f, _path, value) => { f.database.prepare("UPDATE knowledge_attachments SET sha256=? WHERE id=?").run(value.sha256.toUpperCase(), value.id); }, "integrity"],
    ["a stored size above 10 MiB", (f, _path, value) => { f.database.prepare("UPDATE knowledge_attachments SET size=? WHERE id=?").run(10 * 1024 * 1024 + 1, value.id); }, "integrity"],
    ["a stored size that differs from the object", (f, _path, value) => { f.database.prepare("UPDATE knowledge_attachments SET size=? WHERE id=?").run(9, value.id); }, "integrity"],
  ])("refuses to download %s", (_name, damage, kind) => {
    const f = fixture();
    const { value, path } = stored(f);
    damage(f, path, value);
    const error = faultRefusal(() => run(f, download(value.id), scope()), kind);
    // The fault names no storage path, digest or record.
    expect(JSON.stringify({ ...error, message: error.message })).not.toMatch(new RegExp(`${value.sha256.slice(0, 8)}|${value.id}|attachments/`, "i"));
  });

  /** The object directory and everything under it as lstat sees it (without atime), never following a link. */
  function tree(root: string, name = ".", entries: object[] = []): object[] {
    let info;
    try { info = lstatSync(join(root, name)); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return entries; throw error; }
    entries.push({ name, mode: info.mode, ino: info.ino, nlink: info.nlink, size: info.size, mtime: info.mtimeMs, ctime: info.ctimeMs });
    if (info.isDirectory()) for (const child of readdirSync(join(root, name)).sort()) tree(root, join(name, child), entries);
    return entries;
  }
  /**
   * Downloads twice, as the runner's read and release phases call it, and
   * proves neither created, narrowed, linked, wrote or synced anything.
   */
  function observed(f: ReturnType<typeof fixture>, id: string) {
    const spied = fs as unknown as Record<string, (...args: unknown[]) => unknown>;
    const before = tree(f.objects), outcomes: unknown[] = [];
    const spies = ["mkdirSync", "mkdtempSync", "chmodSync", "fchmodSync", "fsyncSync", "linkSync", "writeSync", "rmSync", "renameSync", "unlinkSync", "symlinkSync"]
      .map(name => vi.spyOn(spied, name));
    for (let phase = 0; phase < 2; phase++) {
      try { outcomes.push(run(f, download(id), scope())); } catch (error) { outcomes.push(error); }
    }
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    expect(tree(f.objects)).toEqual(before);
    return outcomes;
  }
  const unsafePath = (outcome: unknown) => expectFault(outcome, "storage_unsafe");

  it("downloads repeatedly without changing the object directory", () => {
    const f = fixture();
    const { value } = stored(f);
    const outcomes = observed(f, value.id);
    expect(outcomes).toEqual([0, 1].map(() => ({ attachment: value, disposition: "attachment", dataBase64: b64("evidence") })));
  });

  it("downloads an empty imported object repeatedly without changing it", () => {
    const f = fixture();
    const empty: KnowledgeAttachment = { id: "imported-empty", projectId: A, recordKind: "task", recordId: TASK, filename: "empty.txt", mediaType: "application/octet-stream",
      size: 0, sha256: sha(""), createdBy: "agent-1", createdAt: NOW };
    publishKnowledgeAttachment(f.objects, { sha256: empty.sha256, size: 0 }, Buffer.alloc(0));
    f.store.saveAttachment(empty, f.context(A));
    expect(observed(f, empty.id)).toEqual([0, 1].map(() => ({ attachment: empty, disposition: "attachment", dataBase64: "" })));
  });

  it.each<[string, number, number]>([
    ["a 0775 object root", 0o775, 0o700],
    ["a 0775 shard", 0o700, 0o775],
    ["a 0775 root and shard", 0o775, 0o775],
    ["a sticky 01777 root", 0o1777, 0o700],
  ])("refuses %s as an unsafe path without narrowing it", (_name, rootMode, shardMode) => {
    const f = fixture();
    const { value, path } = stored(f);
    chmodSync(f.objects, rootMode); chmodSync(dirname(path), shardMode);
    for (const outcome of observed(f, value.id)) unsafePath(outcome);
    expect(lstatSync(f.objects).mode & 0o7777).toBe(rootMode);
    expect(lstatSync(dirname(path)).mode & 0o7777).toBe(shardMode);
  });

  it("refuses an object root replaced by a symbolic link without touching its target", () => {
    const f = fixture();
    const { value } = stored(f);
    const moved = `${f.objects}-moved`;
    renameSync(f.objects, moved); chmodSync(moved, 0o775); symlinkSync(moved, f.objects);
    for (const outcome of observed(f, value.id)) unsafePath(outcome);
    expect(lstatSync(moved).mode & 0o777).toBe(0o775);
  });

  it.each<[string, (f: ReturnType<typeof fixture>, path: string) => void]>([
    ["object directory", f => rmSync(f.objects, { recursive: true })],
    ["shard", (_f, path) => rmSync(dirname(path), { recursive: true })],
  ])("reports a missing %s as an integrity failure without creating it", (_name, remove) => {
    const f = fixture();
    const { value, path } = stored(f);
    remove(f, path);
    for (const outcome of observed(f, value.id)) expectFault(outcome, "integrity");
    expect(existsSync(dirname(path))).toBe(false);
  });

  it("reads a legacy 0775 root and shard after a backup source lookup narrowed them", () => {
    const f = fixture();
    const { value, path } = stored(f);
    chmodSync(f.objects, 0o775); chmodSync(dirname(path), 0o775);
    for (const outcome of observed(f, value.id)) unsafePath(outcome);
    expect(attachmentObjectPath(f.objects, { sha256: value.sha256, size: value.size })).toBe(path);
    for (const directory of [f.objects, dirname(path)]) expect(lstatSync(directory).mode & 0o777).toBe(0o700);
    expect(observed(f, value.id)).toEqual([0, 1].map(() => ({ attachment: value, disposition: "attachment", dataBase64: b64("evidence") })));
  });
});

describe("KnowledgeAttachmentFault", () => {
  it("carries only its own read-only kind and a fixed message, and refuses an unknown kind", () => {
    for (const kind of Object.keys(FAULT_MESSAGES) as KnowledgeAttachmentFaultKind[]) {
      const fault = new KnowledgeAttachmentFault(kind);
      expectFault(fault, kind);
      expect(Object.getOwnPropertyDescriptor(fault, "kind")).toEqual({ value: kind, enumerable: true, writable: false, configurable: false });
      expect(() => { (fault as { kind: string }).kind = "integrity"; }).toThrow(TypeError);
      expect(Object.keys(fault).sort()).toEqual(["kind", "name"]);
    }
    for (const kind of ["toString", "invalid_request", "", undefined]) expect(() => new KnowledgeAttachmentFault(kind as never)).toThrow(TypeError);
  });

  it("leaves a missing project, which is not archived, as the earlier invalid_request", () => {
    const f = fixture();
    const missing = vi.spyOn(f.store, "getKnowledgeProject").mockReturnValue(null);
    const s = scope();
    knowledgeRefusal(() => run(f, upload(), s), "invalid_request");
    expect(missing).toHaveBeenCalled();
    expect(existsSync(f.objects)).toBe(false);
  });
});

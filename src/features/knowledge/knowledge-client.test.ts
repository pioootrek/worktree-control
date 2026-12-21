import { afterEach, describe, expect, it, vi } from "vitest";

import { isKnowledgeContentWrite, knowledgeContentNames } from "@/shared/contracts/knowledge-content";
import { legacyKnowledgeSchemas, knowledgeSchemas, type LegacyKnowledgeOperation } from "@/shared/contracts/knowledge";
import { knowledgeAttachmentNames } from "@/shared/contracts/knowledge-attachment-operations";
import { decodeKnowledgeBase64, knowledgeSha256Hex } from "./knowledge-attachment-answers";

type Client = typeof import("./knowledge-client");
type Tabs = typeof import("@/features/coordination/tab-coordination");
type Reads = typeof import("@/features/projects/project-reads-client");
type Credential = import("@/features/projects/project-reads-client").ProjectReadCredential;

const INSTALLATION_TOKEN = `wsi_${"0123abcd-".repeat(4)}_${"a".repeat(64)}`;
const AGENT_TOKEN = `wts_${"4567cdef-".repeat(4)}_${"b".repeat(64)}`;
const installation: Credential = { kind: "installation", token: INSTALLATION_TOKEN };
const session: Credential = { kind: "session" };
const open: Credential = { kind: "open" };
const KEY = "a".repeat(48);

const PROJECT_PERMISSIONS = [
  "project:read", "project:manage", "logs:read", "storage:read", "storage:manage", "config:read", "config:write", "profiles:select",
  "claims:manage", "runtime:control", "runtime:administer", "tests:run", "tests:read", "knowledge:read", "knowledge:write", "knowledge:approve",
  "knowledge:export", "knowledge:import", "attachments:read", "attachments:write", "secrets:read", "secrets:write", "roles:manage", "worker:execute",
];
const INSTALLATION_PERMISSIONS = [
  "accounts:manage", "projects:create", "capacity:read", "capacity:write", "settings:write", "backups:manage", "workers:manage",
  "diagnostics:read", "vault:recover",
];

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8" } });
const refusal = (category: string, status: number, reason: string, retry: string, effect: string | null = null) =>
  json(status, { error: { category, status, reason, retry, effect } });
/**
 * A stale-binding refusal as the controller releases it: a write or a lifecycle request reports the effect
 * `not_started`, a read reports none (read errors have effect `null`, and the client refuses a read's refusal
 * that carries one as malformed).
 */
const stale = (effect: "not_started" | null) => refusal("unauthenticated", 401, "invalid_coordination_session", "reauthenticate", effect);
const lostLogin = (effect: string | null = null) => refusal("unauthenticated", 401, "invalid_credential", "reauthenticate", effect);

const fullDescription = (mode: string) => ({
  actor: { kind: "installation", accountId: null }, mode, listener: "api", fullAuthority: true, installationPermissions: [...INSTALLATION_PERMISSIONS],
  projects: [{ projectId: "alpha", permissions: [...PROJECT_PERMISSIONS] }], projectsTruncated: false, freshLogin: { state: "exempt", validUntil: null },
});
const humanDescription = (accountId: string) => ({
  actor: { kind: "human", accountId }, mode: "better-auth", listener: "api", fullAuthority: false, installationPermissions: [],
  projects: [{ projectId: "alpha", permissions: ["project:read", "knowledge:read"] }], projectsTruncated: false,
  freshLogin: { state: "satisfied", validUntil: "2030-01-01T00:10:00.000Z" },
});
const project = (projectId: string, name: string, status = "active") => ({ projectId, name, status, registrations: [], registrationsTruncated: false });
const parentless = (registrationId: string) => ({
  projectId: null, name: "loose", status: null, registrationsTruncated: false,
  registrations: [{ registrationId, name: "loose", port: 3000, phase: "stopped", worktreePath: null, claim: "none" }],
});
const statusBody = { projectId: "alpha", name: "Alpha", status: "active", revision: 7, writable: true, compact: false, registrations: [], registrationsTruncated: false };
const thread = { id: "t1", projectId: "alpha", title: "Title", body: "Body", revision: 1, createdBy: "installation", createdAt: "2030-01-01T00:00:00.000Z", updatedAt: "2030-01-01T00:00:00.000Z" };

type Input = Record<string, unknown>;
const AT = "2030-01-01T00:00:00.000Z";
const LATER = "2030-01-02T00:00:00.000Z";
const SOURCE = { kind: "external", label: "Spec", url: "https://example.invalid/spec" };
/** The eleven retained content writes, as the contract lists them. */
const CONTENT_WRITES: readonly string[] = knowledgeContentNames.filter(name => isKnowledgeContentWrite(name));
const nextRevision = (input: Input) => Number(input.expectedRevision) + 1;
/**
 * The content the controller stores from an input, as its services do: trimmed texts and each tag once. A field
 * the input does not carry (an approval, archive or task state write) keeps the record's own, from `kept`.
 */
const stored = (input: Input, kept: Input): Input => Object.fromEntries(Object.entries(kept).map(([key, own]) => {
  const value = input[key];
  if (value === undefined) return [key, own];
  if (typeof value === "string") return [key, value.trim()];
  return [key, key === "tags" && Array.isArray(value) ? [...new Set(value.map(tag => String(tag).trim()))] : value];
}));
const memoryOf = (input: Input, patch: Input = {}) => ({
  id: "m1", projectId: input.projectId, ...stored(input, memoryContent),
  status: "active", supersededBy: null, approval: null, revision: 1, createdBy: "installation", createdAt: AT, updatedAt: AT, ...patch,
});
const changedMemory = (input: Input, patch: Input = {}) => memoryOf(input, { id: input.memoryId, revision: nextRevision(input), updatedAt: LATER, ...patch });
const taskOf = (input: Input, patch: Input = {}) => ({
  id: "k1", projectId: input.projectId, ...stored(input, taskContent), status: "open", priority: input.priority ?? "later",
  revision: 1, createdBy: "installation", createdAt: AT, updatedAt: AT, ...patch,
});
const changedTask = (input: Input, patch: Input = {}) => taskOf(input, { id: input.taskId, revision: nextRevision(input), updatedAt: LATER, ...patch });
const replyOf = (input: Input) => ({ id: "r1", projectId: input.projectId, threadId: input.threadId, ...stored(input, { body: "Body" }), revision: 1, createdBy: "installation", createdAt: AT, updatedAt: AT });

/** The `value` the controller releases for a content write's input (without its key), as its services build it. */
function confirmation(name: string, input: Input): Input {
  switch (name) {
    case "create_memory": return memoryOf(input);
    case "update_memory": case "restore_memory": return changedMemory(input);
    case "archive_memory": return changedMemory(input, { status: "archived" });
    case "approve_memory": return changedMemory(input, { approval: { revision: nextRevision(input), principalId: "installation", approvedAt: LATER } });
    case "supersede_memory": return changedMemory(input, { status: "superseded", supersededBy: { id: input.replacementId, revision: input.replacementRevision } });
    case "create_reply": return replyOf(input);
    case "create_task": return taskOf(input);
    case "task_from_thread": return {
      task: taskOf(input),
      relation: { id: "l1", projectId: input.projectId, type: "derived_from", sourceKind: "task", sourceId: "k1", targetKind: "thread", targetId: input.threadId, revision: 1, createdBy: "installation", createdAt: AT },
    };
    case "update_task": return changedTask(input, { status: input.status, priority: input.priority });
    case "update_task_state": {
      const task = changedTask(input, input.status === undefined ? {} : { status: input.status });
      return { task, state: { ...(input.state as Input), formatVersion: 1, taskRevision: task.revision, statusAtWrite: task.status, writtenAt: task.updatedAt,
        writtenBy: { principalId: "installation", authenticationMethod: "installation_token" } } };
    }
  }
  throw new Error(`No confirmation for ${name}.`);
}

const TASK_STATE = {
  changeNote: "Recorded", outcome: { known: false }, blockers: { known: false }, nextStep: { known: false }, ownerDecision: { state: "unknown" },
  delivery: { merge: { known: false }, ci: { known: false }, review: { known: false }, evidence: { known: false }, deploy: { known: false } },
};
const memoryContent = { title: "Title", body: "Body", category: "decision", tags: ["tag"], legacyId: null, sources: [SOURCE] };
const memoryChange = { projectId: "alpha", idempotencyKey: KEY, memoryId: "m1", expectedRevision: 2 };
const taskContent = { title: "Title", description: "Description" };
/** One realistic input of each content write, with its key. */
const WRITE_INPUTS: Readonly<Record<string, Input>> = {
  create_memory: { projectId: "alpha", idempotencyKey: KEY, ...memoryContent },
  update_memory: { ...memoryChange, ...memoryContent },
  approve_memory: memoryChange,
  archive_memory: memoryChange,
  restore_memory: memoryChange,
  supersede_memory: { ...memoryChange, replacementId: "m2", replacementRevision: 4 },
  create_reply: { projectId: "alpha", idempotencyKey: KEY, threadId: "t1", body: "Body" },
  create_task: { projectId: "alpha", idempotencyKey: KEY, ...taskContent, priority: "now" },
  task_from_thread: { projectId: "alpha", idempotencyKey: KEY, threadId: "t1", ...taskContent },
  update_task: { projectId: "alpha", idempotencyKey: KEY, taskId: "k1", expectedRevision: 3, ...taskContent, priority: "next", status: "in_progress" },
  update_task_state: { projectId: "alpha", idempotencyKey: KEY, taskId: "k1", expectedRevision: 3, state: TASK_STATE, status: "blocked" },
};
const unkeyed = (input: Input): Input => { const copy = { ...input }; delete copy.idempotencyKey; return copy; };

/** Attachment answers as the controller releases them. */
const HELLO = "aGVsbG8=";
const HELLO_SHA = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
const EMPTY_SHA = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const attachmentRow = (patch: Input = {}): Input => ({
  id: "a1", projectId: "alpha", recordKind: "task", recordId: "t1", filename: "hello.txt", mediaType: "text/plain",
  size: 5, sha256: HELLO_SHA, createdBy: "installation", createdAt: AT, ...patch,
});
const policyBody = {
  projectId: "alpha", limits: { fileBytes: 10 * 1024 * 1024, projectBytes: 1024 * 1024 * 1024, projectFiles: 10_000 },
  used: { bytes: 0, files: 0 }, largestFileBytes: 0, remaining: { bytes: 1024 * 1024 * 1024, files: 10_000 }, exceeded: [],
  accounting: "logical_attachment_records", physicalDiskUsage: null,
};
/** The stored record of an upload: its target, filename, media type and the size and digest of its bytes. */
function storedUpload(input: Input): Input {
  const bytes = decodeKnowledgeBase64(String(input.dataBase64))!;
  return attachmentRow({ recordKind: input.recordKind, recordId: input.recordId, filename: input.filename, mediaType: input.mediaType, size: bytes.length, sha256: knowledgeSha256Hex(bytes) });
}
/** The report of a manifest without retries, under `policyBody`. */
function manifestReport(input: Input): Input {
  const files = input.files as { size: number }[];
  return {
    policy: policyBody, accepted: true, incoming: { bytes: files.reduce((total, file) => total + file.size, 0), files: files.length }, violations: [], replayedFiles: [],
    reservesCapacity: false, atomicUpload: false,
  };
}

const sessionId = (n: number) => `${String(n).padStart(8, "0")}-0000-4000-8000-${String(n).padStart(12, "0")}`;
const secretOf = (n: number) => `wcs_${sessionId(n)}_${n.toString(16).padStart(64, "0")}`;
const EXPIRES = "2030-01-01T00:02:00.000Z";

/** The operations-surface requests that release an effect with a refusal: lifecycle requests and Knowledge writes. */
const mutates = (op: string) => op.startsWith("coordination.") || op === "knowledge.create_thread" || op === "knowledge.create_attachment"
  || (op.startsWith("knowledge.") && CONTENT_WRITES.includes(op.slice("knowledge.".length)));

interface Call { path: string; op: string; headers: Headers; init: RequestInit; body: string }
type Override = (call: Call) => Response | Promise<Response> | undefined;

/** A controller double for the operations surface and the legacy route. */
class Server {
  account = "ada";
  capacity = true;
  items: unknown[] = [project("alpha", "Alpha")];
  next = 1;
  readonly sessions = new Map<string, { id: string; live: boolean }>();
  readonly calls: Call[] = [];
  readonly overrides: Override[] = [];
  readonly fetch = vi.fn((path: string, init: RequestInit) => this.handle(path, init));
  constructor(readonly mode: "account" | "token" | "open") {}

  ops() { return this.calls.map(call => call.op); }
  presented() { return this.calls.map(call => [call.op, call.headers.get("coordination-session")] as const); }
  invalidate() { for (const entry of this.sessions.values()) entry.live = false; }
  writes(op: string) { return this.calls.filter(call => call.op === op).length; }

  private async handle(path: string, init: RequestInit): Promise<Response> {
    const call: Call = { path, op: path === "/api/knowledge" ? "legacy" : path.replace("/api/operations/", ""), headers: new Headers(init.headers), init, body: String(init.body) };
    this.calls.push(call);
    for (const override of this.overrides) {
      const answer = override(call);
      if (answer !== undefined) return answer;
    }
    if (call.op === "legacy") return json(200, { limits: { fileBytes: 1, projectBytes: 1, projectFiles: 1 } });
    const presented = call.headers.get("coordination-session");
    const entry = presented === null ? undefined : this.sessions.get(presented);
    if (call.op === "coordination.open") {
      if (!this.capacity) return refusal("busy", 503, "coordination_capacity", "retry", "not_started");
      const n = this.next++;
      this.sessions.set(secretOf(n), { id: sessionId(n), live: true });
      return json(200, { sessionId: sessionId(n), secret: secretOf(n), expiresAt: EXPIRES });
    }
    if (presented !== null && !entry?.live) return stale(mutates(call.op) ? "not_started" : null);
    if (call.op === "session.describe") return json(200, this.mode === "account" ? humanDescription(this.account) : fullDescription(this.mode));
    if (call.op === "project.list") return json(200, { items: this.items, nextCursor: null });
    if (call.op === "project.status") return json(200, statusBody);
    if (call.op === "knowledge.create_thread") return json(200, { thread: { ...thread, ...stored(JSON.parse(call.body) as Input, { title: thread.title, body: thread.body }) } });
    const name = call.op.slice("knowledge.".length);
    if (call.op.startsWith("knowledge.") && CONTENT_WRITES.includes(name)) return json(200, { value: confirmation(name, JSON.parse(call.body) as Input) });
    if (call.op === "knowledge.attachment_policy") return json(200, policyBody);
    if (call.op === "knowledge.attachment") return json(200, { attachment: attachmentRow({ id: (JSON.parse(call.body) as Input).attachmentId }), dataBase64: HELLO, disposition: "attachment" });
    if (call.op === "knowledge.check_attachment_batch") return json(200, manifestReport(JSON.parse(call.body) as Input));
    if (call.op === "knowledge.create_attachment") return json(200, { value: storedUpload(JSON.parse(call.body) as Input) });
    if (call.op.startsWith("knowledge.")) return json(200, { items: [], nextOffset: null });
    return json(404, {});
  }
}

async function setup(mode: "account" | "token" | "open") {
  const server = new Server(mode);
  vi.stubGlobal("fetch", server.fetch);
  vi.stubGlobal("sessionStorage", undefined);
  vi.stubGlobal("navigator", {});
  vi.spyOn(performance, "getEntriesByType").mockReturnValue([{ type: "navigate" }] as unknown as PerformanceEntryList);
  vi.resetModules();
  const tabs: Tabs = await import("@/features/coordination/tab-coordination");
  const reads: Reads = await import("@/features/projects/project-reads-client");
  const client: Client = await import("./knowledge-client");
  const scope = mode === "account" ? "account" : mode === "token" ? "token" : "open";
  const credential = mode === "account" ? session : mode === "token" ? installation : open;
  const tab = tabs.beginTabCoordination(scope, "ada");
  const lost = vi.fn();
  const handle = client.createKnowledgeSession(credential, tab, lost);
  const deactivate = handle.activate();
  return { server, tabs, reads, client, tab, lost, token: handle.credential, deactivate, credential };
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try { await promise; } catch (error) { return error; }
  throw new Error("Expected a rejection.");
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("knowledge client: routing", () => {
  it("covers exactly the 26 content operations, thread creation, the five attachment operations and the three deferred legacy writes", async () => {
    const { reads } = await setup("token");
    expect(Object.keys(legacyKnowledgeSchemas).sort()).toEqual(["archive_project", "link_runtime", "restore_project"]);
    const routed = [...knowledgeContentNames, "create_thread", ...knowledgeAttachmentNames, ...Object.keys(legacyKnowledgeSchemas)].sort();
    const rest = Object.keys(knowledgeSchemas).filter(name => !routed.includes(name)).sort();
    expect(rest).toEqual(["project", "projects"]);
    expect([...knowledgeContentNames, ...knowledgeAttachmentNames].every(name => reads.isKnowledgeOperationName(name))).toBe(true);
    expect(reads.isKnowledgeOperationName("create_thread")).toBe(true);
    expect(knowledgeAttachmentNames.filter(name => reads.isKnowledgeWrite(name))).toEqual(["create_attachment"]);
    for (const name of [...Object.keys(legacyKnowledgeSchemas), "project", "projects", "constructor", "__proto__"]) expect(reads.isKnowledgeOperationName(name)).toBe(false);
  });

  it("sends a content read to its own operation with the raw input, the bearer alone and the tab's binding", async () => {
    const { server, client, token } = await setup("token");
    const input = { projectId: "alpha", offset: 0, query: "q" };
    await expect(client.knowledgeRequest(token, "tasks", input)).resolves.toEqual({ items: [], nextOffset: null });
    expect(server.presented()).toEqual([["coordination.open", null], ["knowledge.tasks", secretOf(1)]]);
    const call = server.calls[1]!;
    expect(call.path).toBe("/api/operations/knowledge.tasks");
    expect(call.body).toBe(JSON.stringify(input));
    expect(call.headers.get("authorization")).toBe(`Bearer ${INSTALLATION_TOKEN}`);
    expect(call.headers.get("idempotency-key")).toBeNull();
    expect(call.init).toMatchObject({ method: "POST", credentials: "omit", redirect: "error", mode: "same-origin", cache: "no-store" });
  });

  it("sends the cookie alone in account scope and nothing in open mode", async () => {
    for (const mode of ["account", "open"] as const) {
      const { server, client, token } = await setup(mode);
      await client.knowledgeRequest(token, "threads", { projectId: "alpha" });
      for (const call of server.calls) {
        expect(call.headers.get("authorization")).toBeNull();
        expect(call.init.credentials).toBe(mode === "account" ? "same-origin" : "omit");
      }
      expect(server.ops()).toEqual(mode === "account" ? ["coordination.open", "session.describe", "knowledge.threads"] : ["coordination.open", "knowledge.threads"]);
    }
  });

  it("moves a write's idempotency key to the Idempotency-Key header only", async () => {
    const { server, client, token } = await setup("token");
    const result = await client.knowledgeRequest<{ value: { id: string } }>(token, "create_task", { projectId: "alpha", idempotencyKey: KEY, title: "T", description: "D", priority: "now" });
    expect(result).toEqual({ value: confirmation("create_task", { projectId: "alpha", title: "T", description: "D", priority: "now" }) });
    const call = server.calls.find(entry => entry.op === "knowledge.create_task")!;
    expect(call.headers.get("idempotency-key")).toBe(KEY);
    expect(JSON.parse(call.body)).toEqual({ projectId: "alpha", title: "T", description: "D", priority: "now" });
  });

  it("returns a created thread as { value: thread } and refuses one about another project as an uncertain write", async () => {
    const { server, client, token } = await setup("token");
    const input = { projectId: "alpha", idempotencyKey: KEY, title: "Title", body: "Body" };
    await expect(client.knowledgeRequest(token, "create_thread", input)).resolves.toEqual({ value: thread });
    expect(JSON.parse(server.calls.at(-1)!.body)).toEqual({ projectId: "alpha", title: "Title", body: "Body" });
    server.overrides.push(call => call.op === "knowledge.create_thread" ? json(200, { thread: { ...thread, projectId: "beta" } }) : undefined);
    const error = await rejection(client.knowledgeRequest(token, "create_thread", input));
    expect(error).toBeInstanceOf(client.KnowledgeWriteOutcomeError);
    expect(error).toMatchObject({ effect: "unknown", reason: "mismatched_response" });
  });

  it("refuses a write without a key or with one outside the grammar, and a read with a key, before any request", async () => {
    const { server, client, token } = await setup("token");
    const write = (key: unknown) => client.knowledgeRequest(token, "create_reply", { projectId: "alpha", threadId: "t1", body: "B", ...(key === undefined ? {} : { idempotencyKey: key }) } as never);
    for (const key of [undefined, "", "x".repeat(129), "has space", "zażółć", 7]) {
      expect(await rejection(write(key))).toMatchObject({ status: 0, failure: { code: "invalid_idempotency_key" } });
    }
    await expect(write("k".repeat(128))).resolves.toEqual({ value: replyOf({ projectId: "alpha", threadId: "t1", body: "B" }) });
    expect(await rejection(client.knowledgeRequest(token, "task", { projectId: "alpha", taskId: "t", idempotencyKey: KEY } as never)))
      .toMatchObject({ status: 0, failure: { code: "invalid_idempotency_key" } });
    expect(server.ops().filter(op => op.startsWith("knowledge."))).toEqual(["knowledge.create_reply"]);
  });

  it("refuses project and projects, which have their own functions, and an invalid project ID without a request", async () => {
    const { server, client, token } = await setup("token");
    for (const operation of ["project", "projects"] as const) {
      expect(await rejection(client.knowledgeRequest(token, operation, { projectId: "alpha" } as never))).toMatchObject({ status: 0, failure: { code: "unsupported_operation" } });
    }
    expect(await rejection(client.knowledgeRequest(token, "task", { projectId: "-bad", taskId: "t" }))).toMatchObject({ status: 0, failure: { code: "invalid_project_id" } });
    expect(await rejection(client.knowledgeRequest(token, "search", { projectId: "alpha", query: "x".repeat(70_000) } as never))).toMatchObject({ status: 0, failure: { code: "request_too_large" } });
    expect(server.fetch).not.toHaveBeenCalled();
  });

  it("sends only the deferred operations to the legacy route, as before, with the session's credential alone and no binding", async () => {
    const { server, client, token } = await setup("account");
    await client.knowledgeRequest(token, "link_runtime", { projectId: "alpha", idempotencyKey: KEY, expectedRevision: 1, runtimeProjectId: null });
    await client.knowledgeRequest(token, "archive_project", { projectId: "alpha", idempotencyKey: KEY, expectedRevision: 1 });
    expect(server.ops()).toEqual(["legacy", "legacy"]);
    for (const call of server.calls) {
      expect(call.headers.get("authorization")).toBeNull();
      expect(call.headers.get("coordination-session")).toBeNull();
      expect(call.headers.get("idempotency-key")).toBeNull();
      expect(call.init.credentials).toBe("same-origin");
    }
    expect(JSON.parse(server.calls[1]!.body)).toEqual({ operation: "archive_project", input: { projectId: "alpha", idempotencyKey: KEY, expectedRevision: 1 } });
  });

  it("uses the installation bearer alone on the legacy route and no cookie", async () => {
    const { server, client, token } = await setup("token");
    await client.knowledgeRequest(token, "restore_project", { projectId: "alpha", idempotencyKey: KEY, expectedRevision: 1 });
    expect(server.calls[0]!.headers.get("authorization")).toBe(`Bearer ${INSTALLATION_TOKEN}`);
    expect(server.calls[0]!.init.credentials).toBe("omit");
  });
});

describe("knowledge client: refusals", () => {
  it("keeps the released reason and status, revision conflicts included, and never falls back to another route", async () => {
    const { server, client, token } = await setup("token");
    server.overrides.push(call => call.op === "knowledge.update_task" ? refusal("conflict", 409, "revision_conflict", "none", "not_started") : undefined);
    server.overrides.push(call => call.op === "knowledge.task" ? refusal("not_found", 404, "record_not_found", "none") : undefined);
    const conflict = await rejection(client.knowledgeRequest(token, "update_task", { projectId: "alpha", idempotencyKey: KEY, expectedRevision: 1, taskId: "t", title: "T", description: "D", priority: "now", status: "open" }));
    expect(conflict).toBeInstanceOf(client.KnowledgeClientError);
    expect(conflict).toMatchObject({ status: 409, failure: { code: "revision_conflict" } });
    expect(await rejection(client.knowledgeRequest(token, "task", { projectId: "alpha", taskId: "t" }))).toMatchObject({ status: 404, failure: { code: "record_not_found" } });
    expect(server.ops()).toEqual(["coordination.open", "knowledge.update_task", "knowledge.task"]);
  });

  it("does not believe a refusal the controller cannot release", async () => {
    const { server, client, token } = await setup("token");
    const answers = [
      json(404, { error: { category: "not_found", status: 404, reason: "x", retry: "none", effect: null, extra: 1 } }),
      json(404, { error: { category: "conflict", status: 409, reason: "revision_conflict", retry: "none", effect: null } }),
      json(404, { error: { category: "not_found", status: 404, reason: "Has Upper", retry: "none", effect: null } }),
      json(404, { error: { category: "not_found", status: 404, reason: "x", retry: "none", effect: "unknown" } }),
    ];
    for (const answer of answers) {
      server.overrides.splice(0, server.overrides.length, call => call.op === "knowledge.task" ? answer : undefined);
      expect(await rejection(client.knowledgeRequest(token, "task", { projectId: "alpha", taskId: "t" }))).toMatchObject({ status: 404, failure: { code: "malformed_error" } });
    }
  });

  it("keeps the key of a write whose outcome is unknown, committed, or held by an earlier attempt", async () => {
    const { server, client, token } = await setup("token");
    const input = { projectId: "alpha", memoryId: "m", expectedRevision: 1, idempotencyKey: KEY };
    const cases: [Response | (() => never), string, string][] = [
      [refusal("outcome_unknown", 409, "previous_attempt_outcome_unknown", "inspect_first", "unknown"), "unknown", "previous_attempt_outcome_unknown"],
      [refusal("conflict", 409, "request_in_progress", "none", "not_started"), "unknown", "request_in_progress"],
      [refusal("internal", 500, "commit_failed", "inspect_first", "committed"), "committed", "commit_failed"],
      [json(502, { gateway: true }), "unknown", "malformed_error"],
      [json(200, { value: changedMemory(input, { status: "archived" }), extra: true }), "unknown", "malformed_response"],
      [json(200, { value: {} }), "unknown", "malformed_response"],
      [json(200, { value: changedMemory({ ...input, memoryId: "other" }, { status: "archived" }) }), "unknown", "mismatched_response"],
      [new Response("x".repeat(256 * 1024 + 1), { status: 200, headers: { "Content-Type": "application/json" } }), "unknown", "malformed_response"],
      [() => { throw new TypeError("network"); }, "unknown", "transport_failed"],
    ];
    for (const [answer, effect, reason] of cases) {
      server.overrides.splice(0, server.overrides.length, call => call.op === "knowledge.archive_memory" ? (typeof answer === "function" ? answer() : answer) : undefined);
      const error = await rejection(client.knowledgeRequest(token, "archive_memory", input));
      expect(error).toBeInstanceOf(client.KnowledgeWriteOutcomeError);
      expect(error).not.toBeInstanceOf(client.KnowledgeClientError);
      expect(error).toMatchObject({ effect, reason });
    }
    expect(server.writes("knowledge.archive_memory")).toBe(cases.length);
  });

  it("reports a read's transport failure and an oversized answer as status 0 failures", async () => {
    const { server, client, token } = await setup("token");
    server.overrides.push(call => call.op === "knowledge.task" ? new Response("x".repeat(256 * 1024 + 1), { status: 200, headers: { "Content-Type": "application/json" } }) : undefined);
    expect(await rejection(client.knowledgeRequest(token, "task", { projectId: "alpha", taskId: "t" }))).toMatchObject({ status: 0, failure: { code: "malformed_response" } });
    server.overrides.splice(0, 1, call => { if (call.op === "knowledge.task") throw new TypeError("network"); return undefined; });
    expect(await rejection(client.knowledgeRequest(token, "task", { projectId: "alpha", taskId: "t" }))).toMatchObject({ status: 0, failure: { code: "transport_failed" } });
  });

  it("copies only the checked fields of a legacy refusal", async () => {
    const { server, client, token } = await setup("token");
    server.overrides.push(() => json(409, { code: "revision_conflict", error: "Changed", currentRevision: 3, secret: "s", details: { violations: [{ constraint: "fileBytes" }], recovery: "Reload" } }));
    const error = await rejection(client.knowledgeRequest(token, "archive_project", { projectId: "alpha", idempotencyKey: KEY, expectedRevision: 1 }));
    expect(error).toBeInstanceOf(client.KnowledgeClientError);
    expect(error).toMatchObject({ status: 409 });
    expect((error as InstanceType<Client["KnowledgeClientError"]>).failure).toEqual({ code: "revision_conflict", error: "Changed", currentRevision: 3, details: { violations: [{ constraint: "fileBytes" }], recovery: "Reload" } });
    server.overrides.splice(0, 1, () => json(500, {}));
    expect(await rejection(client.knowledgeRequest(token, "archive_project", { projectId: "alpha", idempotencyKey: KEY, expectedRevision: 1 }))).toBeInstanceOf(client.KnowledgeWriteOutcomeError);
  });
});

describe("knowledge client: tab coordination", () => {
  it("submits a write once: a stale binding is coordination_lost, never a second submission or a lost login", async () => {
    const { server, client, token, lost } = await setup("token");
    await client.knowledgeRequest(token, "task", { projectId: "alpha", taskId: "t" });
    server.invalidate();
    const input = { projectId: "alpha", idempotencyKey: KEY, title: "Title", body: "Body" };
    const error = await rejection(client.knowledgeRequest(token, "create_thread", input));
    expect(error).toMatchObject({ status: 0, failure: { code: "coordination_lost" } });
    expect(client.isKnowledgeSessionLoss(error)).toBe(false);
    expect(client.isKnowledgeAccessError(error)).toBe(false);
    expect(lost).not.toHaveBeenCalled();
    expect(server.writes("knowledge.create_thread")).toBe(1);
    // The next submission, by the person, opens a new binding.
    await expect(client.knowledgeRequest(token, "create_thread", input)).resolves.toEqual({ value: thread });
    expect(server.presented().slice(-2)).toEqual([["coordination.open", null], ["knowledge.create_thread", secretOf(2)]]);
  });

  it("repeats a read once with a fresh binding after a stale refusal", async () => {
    const { server, client, token } = await setup("token");
    await client.knowledgeRequest(token, "task", { projectId: "alpha", taskId: "t" });
    server.invalidate();
    await expect(client.knowledgeRequest(token, "task", { projectId: "alpha", taskId: "t" })).resolves.toEqual({ items: [], nextOffset: null });
    expect(server.presented()).toEqual([
      ["coordination.open", null], ["knowledge.task", secretOf(1)], ["knowledge.task", secretOf(1)], ["coordination.open", null], ["knowledge.task", secretOf(2)],
    ]);
  });

  it("never repeats a read whose stale refusal carries an effect: no controller releases one for a read", async () => {
    const { server, client, token, lost } = await setup("token");
    // Only the first binding is answered this way, so a repeat with a fresh binding would succeed.
    server.overrides.push(call => call.op === "knowledge.task" && call.headers.get("coordination-session") === secretOf(1) ? stale("not_started") : undefined);
    const error = await rejection(client.knowledgeRequest(token, "task", { projectId: "alpha", taskId: "t" }));
    expect(error).toMatchObject({ status: 401, reason: "malformed_error", failure: { code: "invalid_credential" } });
    expect(client.isKnowledgeSessionLoss(error)).toBe(true);
    expect(lost).toHaveBeenCalledTimes(1);
    expect(server.presented()).toEqual([["coordination.open", null], ["knowledge.task", secretOf(1)]]);
  });

  it("never reads or writes unbound in account scope when no binding can be opened", async () => {
    const { server, client, token } = await setup("account");
    server.capacity = false;
    expect(await rejection(client.knowledgeRequest(token, "create_task", { projectId: "alpha", idempotencyKey: KEY, title: "T", description: "D" })))
      .toMatchObject({ status: 0, failure: { code: "coordination_capacity" } });
    expect(server.ops()).toEqual(["coordination.open"]);
  });

  it("shares the tab's one binding between content reads, writes and project reads", async () => {
    const { server, client, token } = await setup("token");
    await Promise.all([
      client.knowledgeRequest(token, "tasks", { projectId: "alpha" }),
      client.knowledgeProject(token, "alpha"),
      client.knowledgeProjects(token, 0),
    ]);
    await client.knowledgeRequest(token, "create_memory", { projectId: "alpha", idempotencyKey: KEY, title: "T", body: "B", category: "decision", tags: [], legacyId: null, sources: [SOURCE] } as never);
    expect(server.ops().filter(op => op === "coordination.open")).toHaveLength(1);
    for (const call of server.calls.slice(1)) expect(call.headers.get("coordination-session")).toBe(secretOf(1));
  });

  it("refuses every request through an ended tab handle and a credential of another scope, without sending", async () => {
    const { server, client, tabs, token } = await setup("token");
    tabs.endTabCoordination();
    expect(await rejection(client.knowledgeRequest(token, "task", { projectId: "alpha", taskId: "t" }))).toMatchObject({ status: 0, failure: { code: "coordination_ended" } });
    expect(await rejection(client.knowledgeRequest(token, "attachment_policy", { projectId: "alpha" }))).toMatchObject({ status: 0, failure: { code: "coordination_ended" } });
    expect(await rejection(client.knowledgeProjects(token, 0))).toMatchObject({ status: 0, failure: { code: "coordination_ended" } });
    const mismatched = client.createKnowledgeSession(session, tabs.beginTabCoordination("token"));
    expect(await rejection(client.knowledgeRequest(mismatched.credential, "task", { projectId: "alpha", taskId: "t" }))).toMatchObject({ status: 0, failure: { code: "coordination_scope_mismatch" } });
    expect(server.fetch).not.toHaveBeenCalled();
  });

  it("keeps a write that succeeded after its tab handle ended as committed, never as a refusal", async () => {
    const { server, client, tabs, token } = await setup("token");
    server.overrides.push(call => {
      if (call.op !== "knowledge.create_reply") return undefined;
      tabs.endTabCoordination();
      return json(200, { value: replyOf({ projectId: "alpha", threadId: "t", body: "B" }) });
    });
    const error = await rejection(client.knowledgeRequest(token, "create_reply", { projectId: "alpha", threadId: "t", body: "B", idempotencyKey: KEY }));
    expect(error).toBeInstanceOf(client.KnowledgeWriteOutcomeError);
    expect(error).toMatchObject({ effect: "committed", reason: "coordination_ended" });
  });
});

describe("knowledge client: session loss", () => {
  it("reports a lost login once, also for concurrent failures, and keeps the code the views map", async () => {
    const { server, client, token, lost } = await setup("token");
    server.overrides.push(call => call.op.startsWith("knowledge.") || call.op === "legacy" ? lostLogin("not_started") : undefined);
    const results = await Promise.all([
      rejection(client.knowledgeRequest(token, "tasks", { projectId: "alpha" })),
      rejection(client.knowledgeRequest(token, "create_task", { projectId: "alpha", idempotencyKey: KEY, title: "T", description: "D" })),
      rejection(client.knowledgeRequest(token, "attachment_policy", { projectId: "alpha" })),
    ]);
    for (const error of results) {
      expect(error).toMatchObject({ status: 401, failure: { code: "invalid_credential" } });
      expect(client.isKnowledgeSessionLoss(error)).toBe(true);
    }
    expect(lost).toHaveBeenCalledTimes(1);
  });

  it("reports nothing for a deactivated session, a cancelled request or another session", async () => {
    const { server, client, tab, token, lost, deactivate, credential } = await setup("token");
    server.overrides.push(call => call.op.startsWith("knowledge.") ? lostLogin() : undefined);
    const otherLost = vi.fn();
    const other = client.createKnowledgeSession(credential, tab, otherLost);
    other.activate();
    deactivate();
    await rejection(client.knowledgeRequest(token, "tasks", { projectId: "alpha" }));
    expect(lost).not.toHaveBeenCalled();
    expect(otherLost).not.toHaveBeenCalled();
    const abort = new AbortController();
    server.overrides.unshift(call => {
      if (call.op !== "knowledge.task") return undefined;
      abort.abort();
      return lostLogin();
    });
    const again = client.createKnowledgeSession(credential, tab, otherLost);
    again.activate();
    await rejection(client.knowledgeRequest(again.credential, "task", { projectId: "alpha", taskId: "t" }, abort.signal));
    expect(otherLost).not.toHaveBeenCalled();
  });

  it("refuses a forged credential and an agent credential locally", async () => {
    const { server, client, tab } = await setup("token");
    expect(await rejection(client.knowledgeRequest({ access: "installation" }, "tasks", { projectId: "alpha" }))).toMatchObject({ status: 401 });
    const agent = client.createKnowledgeSession({ kind: "agent", token: AGENT_TOKEN }, tab);
    expect(agent.credential.access).toBeNull();
    expect(await rejection(client.knowledgeRequest(agent.credential, "tasks", { projectId: "alpha" }))).toMatchObject({ status: 401 });
    expect(server.fetch).not.toHaveBeenCalled();
  });
});

describe("knowledge client: identity", () => {
  it("derives the actor and authority from session.describe with the session's credential", async () => {
    for (const [mode, access, id, kind, authority] of [
      ["open", "open", "installation", "installation", true], ["token", "installation", "installation", "installation", true], ["account", "account", "ada", "human", false],
    ] as const) {
      const { server, client, token } = await setup(mode);
      const identity = await client.knowledgeIdentity(token, access);
      expect(identity.principal).toEqual({ id, kind });
      expect(identity.installationAuthority).toBe(authority);
      expect(identity.description.mode).toBe(mode === "account" ? "better-auth" : mode);
      expect(server.ops()).toEqual(["session.describe"]);
      expect(server.calls[0]!.headers.get("coordination-session")).toBeNull();
    }
  });

  it("refuses an access that does not name the session's view, without a request", async () => {
    const { server, client, token } = await setup("token");
    expect(await rejection(client.knowledgeIdentity(token, "account"))).toMatchObject({ status: 401 });
    expect(server.fetch).not.toHaveBeenCalled();
  });

  it("treats another described account as a lost login", async () => {
    const { server, client, token, lost } = await setup("account");
    server.account = "bob";
    const error = await rejection(client.knowledgeIdentity(token, "account"));
    expect(error).toMatchObject({ status: 401, reason: "account_changed" });
    expect(lost).toHaveBeenCalledTimes(1);
  });

  it("maps a refused description to an access error and an untrustworthy one to a load failure", async () => {
    const { server, client, token, lost } = await setup("token");
    server.overrides.push(() => refusal("forbidden", 403, "forbidden", "none"));
    expect(await rejection(client.knowledgeIdentity(token, "installation"))).toMatchObject({ status: 403, failure: { code: "invalid_credential" } });
    server.overrides.splice(0, 1, () => json(200, { ...fullDescription("open") }));
    expect(await rejection(client.knowledgeIdentity(token, "installation"))).toMatchObject({ status: 0, failure: { code: "load_failed" } });
    expect(lost).not.toHaveBeenCalled();
  });
});

describe("knowledge client: project discovery", () => {
  it("lists projects without parentless registrations, by name and ID, 25 to a page", async () => {
    const { server, client, token } = await setup("token");
    const many = Array.from({ length: 30 }, (_, index) => project(`p${String(index).padStart(2, "0")}`, index % 2 ? "Beta" : "Alpha"));
    server.items = [...many, parentless("11111111-1111-4111-8111-111111111111")].sort((a, b) => {
      const key = (item: { projectId: string | null; registrations: { registrationId: string }[] }) => item.projectId === null ? `r:${item.registrations[0]!.registrationId}` : `p:${item.projectId}`;
      return key(a as never) < key(b as never) ? -1 : 1;
    });
    const first = await client.knowledgeProjects(token, 0);
    expect(first.items).toHaveLength(25);
    expect(first.nextOffset).toBe(25);
    expect(first.items[0]).toEqual({ id: "p00", name: "Alpha", status: "active" });
    expect(first.items.slice(0, 15).every(item => item.name === "Alpha")).toBe(true);
    const second = await client.knowledgeProjects(token, 25);
    expect(second.items.map(item => item.id)).toEqual(["p21", "p23", "p25", "p27", "p29"]);
    expect(second.nextOffset).toBeNull();
    await expect(client.knowledgeProjects(token, 100)).resolves.toEqual({ items: [], nextOffset: null });
    expect(await rejection(client.knowledgeProjects(token, -1))).toMatchObject({ status: 0, failure: { code: "invalid_offset" } });
    for (const call of server.calls.filter(entry => entry.op === "project.list")) expect(call.headers.get("coordination-session")).toBe(secretOf(1));
  });

  it("reads the project header from project.status without inventing fields", async () => {
    const { server, client, token } = await setup("token");
    await expect(client.knowledgeProject(token, "alpha")).resolves.toEqual({ id: "alpha", name: "Alpha", status: "active", revision: 7, writable: true });
    expect(JSON.parse(server.calls.at(-1)!.body)).toEqual({ projectId: "alpha", compact: false });
    expect(await rejection(client.knowledgeProject(token, "-bad"))).toMatchObject({ status: 0, failure: { code: "invalid_project_id" } });
    server.overrides.push(call => call.op === "project.status" ? refusal("not_found", 404, "project_not_found", "none") : undefined);
    expect(await rejection(client.knowledgeProject(token, "alpha"))).toMatchObject({ status: 404, failure: { code: "project_not_found" } });
  });

  it("reports a lost login of discovery to the session", async () => {
    const { server, client, token, lost } = await setup("token");
    server.overrides.push(call => call.op === "project.list" ? lostLogin() : undefined);
    const error = await rejection(client.knowledgeProjects(token, 0));
    expect(client.isKnowledgeAccessError(error)).toBe(true);
    expect(lost).toHaveBeenCalledTimes(1);
  });
});

describe("knowledge client: effects of a submitted write", () => {
  const JSON_HEADERS = { "Content-Type": "application/json; charset=utf-8" };
  const threadInput = { projectId: "alpha", idempotencyKey: KEY, title: "Title", body: "Body" };
  /** Answers the first matching request only; later ones reach the controller double. */
  const first = (server: Server, op: string, answer: () => Response) => {
    let used = false;
    server.overrides.push(call => {
      if (call.op !== op || used) return undefined;
      used = true;
      return answer();
    });
  };

  it("keeps the effect of a write refused as stale at its final reply, discards the binding and sends it again only on the person's retry", async () => {
    for (const [reason, effect] of [
      ["coordination_session_not_live", "committed"], ["coordination_session_changed", "cleanup_unconfirmed"], ["invalid_coordination_session", "committed"],
    ] as const) {
      const { server, client, token, lost } = await setup("token");
      // The binding closed while the write was staged: the effect stands, the final phase refuses under the closed binding.
      first(server, "knowledge.create_thread", () => { server.invalidate(); return refusal("unauthenticated", 401, reason, "none", effect); });
      const error = await rejection(client.knowledgeRequest(token, "create_thread", threadInput));
      expect(error).toBeInstanceOf(client.KnowledgeWriteOutcomeError);
      expect(error).not.toBeInstanceOf(client.KnowledgeClientError);
      expect(error).toMatchObject({ effect, reason: "coordination_lost", status: 0 });
      expect(client.isKnowledgeSessionLoss(error)).toBe(false);
      expect(client.isKnowledgeAccessError(error)).toBe(false);
      expect(lost).not.toHaveBeenCalled();
      expect(server.ops()).toEqual(["coordination.open", "knowledge.create_thread"]);
      // The person's retry: the same key and body under a new binding, never the discarded one.
      await expect(client.knowledgeRequest(token, "create_thread", threadInput)).resolves.toEqual({ value: thread });
      expect(server.presented()).toEqual([
        ["coordination.open", null], ["knowledge.create_thread", secretOf(1)], ["coordination.open", null], ["knowledge.create_thread", secretOf(2)],
      ]);
      const writes = server.calls.filter(call => call.op === "knowledge.create_thread");
      expect(writes.map(call => call.headers.get("idempotency-key"))).toEqual([KEY, KEY]);
      expect(writes[1]!.body).toBe(writes[0]!.body);
      expect(lost).not.toHaveBeenCalled();
    }
  });

  it("keeps a stale refusal before the effect a definite coordination_lost, sent once", async () => {
    for (const effect of ["not_started", null] as const) {
      const { server, client, token, lost } = await setup("token");
      first(server, "knowledge.create_reply", () => { server.invalidate(); return refusal("unauthenticated", 401, "coordination_session_not_live", "reauthenticate", effect); });
      const error = await rejection(client.knowledgeRequest(token, "create_reply", { projectId: "alpha", threadId: "t", body: "B", idempotencyKey: KEY }));
      expect(error).toBeInstanceOf(client.KnowledgeClientError);
      expect(error).toMatchObject({ status: 0, failure: { code: "coordination_lost" } });
      expect(lost).not.toHaveBeenCalled();
      expect(server.writes("knowledge.create_reply")).toBe(1);
    }
  });

  it("keeps the effect when the tab handle ended with the stale refusal, and through another coordination refusal", async () => {
    const { server, client, tabs, token, lost } = await setup("token");
    first(server, "knowledge.create_reply", () => { tabs.endTabCoordination(); return refusal("unauthenticated", 401, "coordination_session_not_live", "none", "committed"); });
    const ended = await rejection(client.knowledgeRequest(token, "create_reply", { projectId: "alpha", threadId: "t", body: "B", idempotencyKey: KEY }));
    expect(ended).toBeInstanceOf(client.KnowledgeWriteOutcomeError);
    expect(ended).toMatchObject({ effect: "committed", reason: "coordination_ended", status: 0 });

    const other = await setup("token");
    first(other.server, "knowledge.create_task", () => refusal("unauthenticated", 401, "coordination_unavailable", "retry", "committed"));
    const refused = await rejection(other.client.knowledgeRequest(other.token, "create_task", { projectId: "alpha", idempotencyKey: KEY, title: "T", description: "D" }));
    expect(refused).toBeInstanceOf(other.client.KnowledgeWriteOutcomeError);
    expect(refused).toMatchObject({ effect: "committed", reason: "coordination_unavailable", status: 0 });
    expect(other.server.writes("knowledge.create_task")).toBe(1);
    expect(lost).not.toHaveBeenCalled();
    expect(other.lost).not.toHaveBeenCalled();
  });

  it("keeps the key of a write whose refusal is torn or not released, whatever its status, but not of a read", async () => {
    const { server, client, token, lost } = await setup("token");
    const cut = (status: number) => new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode('{"error":{')); controller.error(new TypeError("connection reset")); },
    }), { status, headers: JSON_HEADERS });
    const cases: [() => Response, string, number][] = [
      [() => new Response('{"error":{"category":"conflict","status":409', { status: 409, headers: JSON_HEADERS }), "malformed_error", 409],
      [() => new Response("<html>Forbidden</html>", { status: 403, headers: { "Content-Type": "text/html" } }), "malformed_error", 403],
      [() => json(403, { error: { category: "forbidden", status: 403, reason: "denied", retry: "none", effect: "committed", extra: 1 } }), "malformed_error", 403],
      [() => json(404, {}), "malformed_error", 404],
      [() => json(413, { error: "too large" }), "malformed_error", 413],
      [() => cut(409), "transport_failed", 0],
    ];
    const input = { projectId: "alpha", memoryId: "m", expectedRevision: 1, idempotencyKey: KEY };
    for (const [answer, reason, status] of cases) {
      server.overrides.splice(0, server.overrides.length, call => call.op === "knowledge.archive_memory" || call.op === "knowledge.memory" ? answer() : undefined);
      const error = await rejection(client.knowledgeRequest(token, "archive_memory", input));
      expect(error).toBeInstanceOf(client.KnowledgeWriteOutcomeError);
      expect(error).toMatchObject({ effect: "unknown", reason, status });
      const read = await rejection(client.knowledgeRequest(token, "memory", { projectId: "alpha", memoryId: "m" }));
      expect(read).toBeInstanceOf(client.KnowledgeClientError);
      expect(read).toMatchObject({ status, failure: { code: reason } });
    }
    expect(server.writes("knowledge.archive_memory")).toBe(cases.length);
    expect(lost).not.toHaveBeenCalled();
  });

  it("reports the lost login of a torn 401 to a sent write once, and keeps its key", async () => {
    const { server, client, token, lost } = await setup("token");
    const answers = [
      () => new Response('{"error":{"category":"unauthenticated"', { status: 401, headers: JSON_HEADERS }),
      () => new Response("Unauthorized", { status: 401, headers: { "Content-Type": "text/plain" } }),
    ];
    for (const answer of answers) {
      server.overrides.splice(0, server.overrides.length, call => call.op === "knowledge.create_task" ? answer() : undefined);
      const error = await rejection(client.knowledgeRequest(token, "create_task", { projectId: "alpha", idempotencyKey: KEY, title: "T", description: "D" }));
      expect(error).toBeInstanceOf(client.KnowledgeWriteOutcomeError);
      expect(error).toMatchObject({ effect: "unknown", reason: "malformed_error", status: 401 });
    }
    expect(lost).toHaveBeenCalledTimes(1);
    expect(server.writes("knowledge.create_task")).toBe(answers.length);
    // A released 401 before any work stays a definite lost login.
    server.overrides.splice(0, server.overrides.length, call => call.op === "knowledge.create_task" ? lostLogin("not_started") : undefined);
    const released = await rejection(client.knowledgeRequest(token, "create_task", { projectId: "alpha", idempotencyKey: KEY, title: "T", description: "D" }));
    expect(released).toBeInstanceOf(client.KnowledgeClientError);
    expect(client.isKnowledgeSessionLoss(released)).toBe(true);
  });

  it("keeps the key of a legacy write whose refusal is torn, and not of a released legacy refusal", async () => {
    const { server, client, token } = await setup("token");
    const archive = () => client.knowledgeRequest(token, "archive_project", { projectId: "alpha", idempotencyKey: KEY, expectedRevision: 1 });
    server.overrides.push(() => new Response("<html>Conflict</html>", { status: 409, headers: { "Content-Type": "text/html" } }));
    const torn = await rejection(archive());
    expect(torn).toBeInstanceOf(client.KnowledgeWriteOutcomeError);
    expect(torn).toMatchObject({ effect: "unknown", reason: "malformed_error", status: 409 });
    server.overrides.splice(0, 1, () => json(409, { code: "revision_conflict", error: "Changed.", currentRevision: 2 }));
    const released = await rejection(archive());
    expect(released).toBeInstanceOf(client.KnowledgeClientError);
    expect(released).toMatchObject({ status: 409, failure: { code: "revision_conflict", currentRevision: 2 } });
    expect(server.ops()).toEqual(["legacy", "legacy"]);
  });

  /** One input of each legacy write, with its key: every deferred operation is a write. */
  const LEGACY_WRITES: readonly [LegacyKnowledgeOperation, Input][] = [
    ["archive_project", { projectId: "alpha", idempotencyKey: KEY, expectedRevision: 1 }],
    ["restore_project", { projectId: "alpha", idempotencyKey: KEY, expectedRevision: 1 }],
    ["link_runtime", { projectId: "alpha", idempotencyKey: KEY, expectedRevision: 1, runtimeProjectId: null }],
  ];
  const textual = (status: number, body: string) => () => new Response(body, { status, headers: { "Content-Type": "text/plain" } });

  it("keeps the effect of a legacy write open after a torn or foreign 401, and reports the lost login once", async () => {
    const { server, client, token, lost } = await setup("token");
    const answers = [
      textual(401, "Unauthorized"),
      // The route's own body in another media type is not the route's answer.
      textual(401, JSON.stringify({ code: "invalid_credential", error: "Denied." })),
      () => new Response('{"code":"invalid_cred', { status: 401, headers: JSON_HEADERS }),
      // The operations envelope is not a legacy refusal.
      () => lostLogin("not_started"),
    ];
    for (const answer of answers) {
      server.overrides.splice(0, server.overrides.length, answer);
      for (const [operation, input] of LEGACY_WRITES) {
        const error = await rejection(client.knowledgeRequest(token, operation, input as never));
        expect(error).toBeInstanceOf(client.KnowledgeWriteOutcomeError);
        expect(error).toMatchObject({ effect: "unknown", reason: "malformed_error", status: 401 });
        expect(client.isKnowledgeSessionLoss(error)).toBe(false);
      }
    }
    expect(lost).toHaveBeenCalledTimes(1);
    expect(server.ops()).toEqual(Array.from({ length: answers.length * LEGACY_WRITES.length }, () => "legacy"));
    // A foreign refusal of another status keeps the effect open as well.
    server.overrides.splice(0, server.overrides.length, textual(409, JSON.stringify({ code: "revision_conflict", error: "Changed." })));
    expect(await rejection(client.knowledgeRequest(token, "archive_project", LEGACY_WRITES[0]![1] as never)))
      .toMatchObject({ effect: "unknown", reason: "malformed_error", status: 409 });
  });

  it("keeps a released legacy 401 a definite lost login", async () => {
    const { server, client, token, lost } = await setup("token");
    server.overrides.push(() => json(401, { code: "invalid_credential", error: "An active knowledge credential is required." }));
    for (const [operation, input] of LEGACY_WRITES) {
      const error = await rejection(client.knowledgeRequest(token, operation, input as never));
      expect(error).toBeInstanceOf(client.KnowledgeClientError);
      expect(error).toMatchObject({ status: 401, failure: { code: "invalid_credential" } });
      expect(client.isKnowledgeSessionLoss(error)).toBe(true);
    }
    expect(lost).toHaveBeenCalledTimes(1);
    expect(server.ops()).toEqual(Array.from({ length: LEGACY_WRITES.length }, () => "legacy"));
  });

  it("delivers nothing of a legacy answer after the tab handle ended, and keeps a sent write's possible effect", async () => {
    const [archive, archiveInput] = LEGACY_WRITES[0]!;
    const [link, linkInput] = LEGACY_WRITES[2]!;
    const cases: readonly [LegacyKnowledgeOperation, Input, () => Response, "committed" | "unknown" | null][] = [
      [archive, archiveInput, () => json(200, { project: { id: "alpha", revision: 2 } }), "committed"],
      [link, linkInput, () => json(200, { project: { id: "alpha", revision: 2 } }), "committed"],
      [archive, archiveInput, () => json(200, [1]), "unknown"],
      [archive, archiveInput, textual(200, "OK"), "unknown"],
      [archive, archiveInput, () => json(500, { code: "internal_error", error: "Failed." }), "unknown"],
      [link, linkInput, () => json(503, {}), "unknown"],
      [archive, archiveInput, textual(401, "Unauthorized"), "unknown"],
      [link, linkInput, () => new Response("<html>Conflict</html>", { status: 409, headers: { "Content-Type": "text/html" } }), "unknown"],
      // A definite refusal stays a refusal, without its body or a lost login.
      [archive, archiveInput, () => json(401, { code: "invalid_credential", error: "Denied." }), null],
      [archive, archiveInput, () => json(409, { code: "revision_conflict", error: "Changed.", currentRevision: 2 }), null],
    ];
    for (const [operation, input, answer, effect] of cases) {
      const { server, client, tabs, token, lost } = await setup("token");
      server.overrides.push(() => { tabs.endTabCoordination(); return answer(); });
      const error = await rejection(client.knowledgeRequest(token, operation, input as never));
      if (effect === null) {
        expect(error).toBeInstanceOf(client.KnowledgeClientError);
        expect(error).not.toBeInstanceOf(client.KnowledgeWriteOutcomeError);
        expect(error).toMatchObject({ status: 0, reason: "coordination_ended" });
        expect((error as InstanceType<Client["KnowledgeClientError"]>).failure).toEqual({ code: "coordination_ended", error: "Knowledge request refused." });
      } else {
        expect(error).toBeInstanceOf(client.KnowledgeWriteOutcomeError);
        expect(error).toMatchObject({ effect, reason: "coordination_ended", status: 0 });
      }
      expect(client.isKnowledgeSessionLoss(error)).toBe(false);
      expect(lost).not.toHaveBeenCalled();
      expect(server.ops()).toEqual(["legacy"]);
    }
  });

  it("keeps a live legacy write's answers as before", async () => {
    const { server, client, token, lost } = await setup("token");
    const [archive, archiveInput] = LEGACY_WRITES[0]!;
    server.overrides.push(() => json(200, { project: { id: "alpha", revision: 2 } }));
    await expect(client.knowledgeRequest(token, archive, archiveInput as never)).resolves.toEqual({ project: { id: "alpha", revision: 2 } });
    server.overrides.splice(0, 1, () => json(500, { code: "internal_error", error: "Failed." }));
    const failed = await rejection(client.knowledgeRequest(token, archive, archiveInput as never));
    expect(failed).toBeInstanceOf(client.KnowledgeWriteOutcomeError);
    expect(failed).toMatchObject({ effect: "unknown", reason: "internal_error", status: 500 });
    server.overrides.splice(0, 1, () => json(200, [1]));
    expect(await rejection(client.knowledgeRequest(token, archive, archiveInput as never))).toMatchObject({ effect: "unknown", reason: "malformed_response", status: 0 });
    expect(lost).not.toHaveBeenCalled();
    expect(server.ops()).toEqual(["legacy", "legacy", "legacy"]);
  });

  it("never gives an unsent write the effect of its failed binding establishment", async () => {
    const { server, client, token, lost } = await setup("token");
    first(server, "coordination.open", () => refusal("outcome_unknown", 409, "coordination_outcome_unknown", "inspect_first", "unknown"));
    const error = await rejection(client.knowledgeRequest(token, "create_task", { projectId: "alpha", idempotencyKey: KEY, title: "T", description: "D" }));
    expect(error).toBeInstanceOf(client.KnowledgeClientError);
    expect(error).not.toBeInstanceOf(client.KnowledgeWriteOutcomeError);
    expect(error).toMatchObject({ status: 409, failure: { code: "coordination_outcome_unknown" } });
    expect(server.ops()).toEqual(["coordination.open"]);
    expect(lost).not.toHaveBeenCalled();
  });
});

describe("knowledge client: write confirmations", () => {
  type Change = (value: Input) => Input;
  const without = (field: string): Change => value => { const copy = { ...value }; delete copy[field]; return copy; };
  const patch = (fields: Input): Change => value => ({ ...value, ...fields });
  const nested = (key: "task" | "relation" | "state", change: Change): Change => value => ({ ...value, [key]: change(value[key] as Input) });
  const BETA = { projectId: "beta" };
  /** Answers each write in a well-formed but untrustworthy way: another project, record, revision or state, or a missing field. */
  const NEGATIVE: Readonly<Record<string, readonly [string, Change, "malformed_response" | "mismatched_response"][]>> = {
    create_memory: [
      ["another project", patch(BETA), "mismatched_response"], ["a later revision", patch({ revision: 2 }), "mismatched_response"],
      ["an archived memory", patch({ status: "archived" }), "mismatched_response"], ["an approval", patch({ approval: { revision: 1, principalId: "p", approvedAt: AT } }), "mismatched_response"],
      ["no ID", without("id"), "malformed_response"], ["no sources", without("sources"), "malformed_response"],
      ["another title", patch({ title: "Other" }), "mismatched_response"], ["another category", patch({ category: "note" }), "mismatched_response"],
      ["other tags", patch({ tags: ["other"] }), "mismatched_response"], ["a legacy ID", patch({ legacyId: "L-1" }), "mismatched_response"],
      ["another source", patch({ sources: [{ ...SOURCE, label: "Other" }] }), "mismatched_response"], ["no source", patch({ sources: [] }), "mismatched_response"],
    ],
    update_memory: [
      ["another memory", patch({ id: "m9" }), "mismatched_response"], ["the expected revision", patch({ revision: 2 }), "mismatched_response"],
      ["another project", patch(BETA), "mismatched_response"], ["no update time", without("updatedAt"), "malformed_response"],
      ["another body", patch({ body: "Other" }), "mismatched_response"], ["no tags", patch({ tags: [] }), "mismatched_response"],
      ["a source with another field", patch({ sources: [{ ...SOURCE, extra: 1 }] }), "mismatched_response"],
    ],
    approve_memory: [
      ["no approval", patch({ approval: null }), "mismatched_response"],
      ["an approval of the old revision", patch({ approval: { revision: 2, principalId: "installation", approvedAt: AT } }), "mismatched_response"],
      ["another memory", patch({ id: "m9" }), "mismatched_response"], ["an approval without its author", patch({ approval: { revision: 3, approvedAt: AT } }), "malformed_response"],
    ],
    archive_memory: [["an active memory", patch({ status: "active" }), "mismatched_response"], ["another project", patch(BETA), "mismatched_response"]],
    restore_memory: [["an archived memory", patch({ status: "archived" }), "mismatched_response"], ["an unknown status", patch({ status: "deleted" }), "malformed_response"]],
    supersede_memory: [
      ["another replacement", patch({ supersededBy: { id: "m3", revision: 4 } }), "mismatched_response"],
      ["another replacement revision", patch({ supersededBy: { id: "m2", revision: 3 } }), "mismatched_response"],
      ["no replacement", patch({ supersededBy: null }), "mismatched_response"], ["an active memory", patch({ status: "active" }), "mismatched_response"],
    ],
    create_reply: [
      ["another thread", patch({ threadId: "t9" }), "mismatched_response"], ["another project", patch(BETA), "mismatched_response"],
      ["no project", without("projectId"), "malformed_response"], ["no thread", without("threadId"), "malformed_response"],
      ["a later revision", patch({ revision: 2 }), "mismatched_response"], ["another body", patch({ body: "Other" }), "mismatched_response"],
      ["an untrimmed body", patch({ body: " Body " }), "mismatched_response"],
    ],
    create_task: [
      ["another priority", patch({ priority: "later" }), "mismatched_response"], ["a done task", patch({ status: "done" }), "mismatched_response"],
      ["another project", patch(BETA), "mismatched_response"], ["a title of another type", patch({ title: 7 }), "malformed_response"],
      ["another title", patch({ title: "Other" }), "mismatched_response"], ["another description", patch({ description: "Other" }), "mismatched_response"],
    ],
    task_from_thread: [
      ["a relation of the target alone", value => ({ ...value, relation: { targetId: "t1" } }), "malformed_response"],
      ["no relation", without("relation"), "malformed_response"],
      ["a relation to another thread", nested("relation", patch({ targetId: "t9" })), "mismatched_response"],
      ["a relation from another task", nested("relation", patch({ sourceId: "k9" })), "mismatched_response"],
      ["another relation type", nested("relation", patch({ type: "relates_to" })), "mismatched_response"],
      ["a relation in another project", nested("relation", patch(BETA)), "mismatched_response"],
      ["a task in another project", nested("task", patch(BETA)), "mismatched_response"],
      ["a task with another title", nested("task", patch({ title: "Other" })), "mismatched_response"],
      ["a task with another description", nested("task", patch({ description: "Other" })), "mismatched_response"],
    ],
    update_task: [
      ["another task", patch({ id: "k9" }), "mismatched_response"], ["the expected revision", patch({ revision: 3 }), "mismatched_response"],
      ["another status", patch({ status: "open" }), "mismatched_response"], ["another project", patch(BETA), "mismatched_response"],
      ["the old title", patch({ title: "Old" }), "mismatched_response"], ["the old description", patch({ description: "Old" }), "mismatched_response"],
    ],
    update_task_state: [
      ["a state of the old revision", nested("state", patch({ taskRevision: 3 })), "mismatched_response"],
      ["a task of another revision", nested("task", patch({ revision: 5 })), "mismatched_response"],
      ["another write time", nested("state", patch({ writtenAt: AT })), "mismatched_response"],
      ["another status", value => nested("state", patch({ statusAtWrite: "open" }))(nested("task", patch({ status: "open" }))(value)), "mismatched_response"],
      ["another task", nested("task", patch({ id: "k9" })), "mismatched_response"],
      ["no state", without("state"), "malformed_response"], ["a state without its note", nested("state", without("changeNote")), "malformed_response"],
      ["another note", nested("state", patch({ changeNote: "Other" })), "mismatched_response"],
      ["a known blocker list", nested("state", patch({ blockers: [] })), "mismatched_response"],
      ["another declarant", nested("state", patch({ declaredBy: "someone" })), "mismatched_response"],
    ],
  };

  it("covers each of the eleven content writes", () => {
    expect(Object.keys(WRITE_INPUTS).sort()).toEqual([...CONTENT_WRITES].sort());
    expect(Object.keys(NEGATIVE).sort()).toEqual([...CONTENT_WRITES].sort());
  });

  it("delivers a write's confirmation unchanged when it confirms the request", async () => {
    const { server, client, token } = await setup("token");
    for (const name of CONTENT_WRITES) {
      const input = WRITE_INPUTS[name]!;
      await expect(client.knowledgeRequest(token, name as never, input as never)).resolves.toEqual({ value: confirmation(name, unkeyed(input)) });
      expect(server.writes(`knowledge.${name}`)).toBe(1);
    }
    // A task state write without a status keeps the task's own.
    await expect(client.knowledgeRequest(token, "update_task_state", without("status")(WRITE_INPUTS.update_task_state!) as never)).resolves.toMatchObject({ value: { task: { status: "open", revision: 4 } } });
  });

  it("confirms the content as the controller stores it: trimmed, each tag once, the default priority, keys in any order", async () => {
    const { server, client, token } = await setup("token");
    const reversed = (value: Input): Input => Object.fromEntries(Object.entries(value).reverse());
    // The answer lists the keys of a memory, its sources and a task state in another order than the request.
    server.overrides.push(call => {
      if (call.op !== "knowledge.create_memory" && call.op !== "knowledge.update_task_state") return undefined;
      const name = call.op.slice("knowledge.".length);
      const value = confirmation(name, JSON.parse(call.body) as Input);
      return json(200, { value: name === "create_memory"
        ? reversed({ ...value, sources: (value.sources as Input[]).map(reversed) })
        : { ...value, state: reversed(value.state as Input) } });
    });
    const memory = { ...WRITE_INPUTS.create_memory, title: "  Title ", body: "\nBody\n", tags: [" tag", "tag ", "other", "tag"] };
    await expect(client.knowledgeRequest(token, "create_memory", memory as never)).resolves.toMatchObject({ value: { title: "Title", body: "Body", tags: ["tag", "other"] } });
    await expect(client.knowledgeRequest(token, "update_task_state", WRITE_INPUTS.update_task_state as never)).resolves.toMatchObject({ value: { state: { changeNote: "Recorded" } } });
    await expect(client.knowledgeRequest(token, "task_from_thread", { ...WRITE_INPUTS.task_from_thread, title: " Title\t", description: " Description " } as never))
      .resolves.toMatchObject({ value: { task: { title: "Title", description: "Description", priority: "later" } } });
    await expect(client.knowledgeRequest(token, "create_reply", { ...WRITE_INPUTS.create_reply, body: " Body " } as never)).resolves.toMatchObject({ value: { body: "Body" } });
    await expect(client.knowledgeRequest(token, "create_thread", { projectId: "alpha", idempotencyKey: KEY, title: " Title ", body: "Body\n" })).resolves.toEqual({ value: thread });
  });

  it("confirms against the body sent, not the caller's input changed while the write was answered", async () => {
    const { server, client, token } = await setup("token");
    const input = structuredClone(WRITE_INPUTS.update_task_state!) as Input & { state: Input };
    server.overrides.push(call => {
      if (call.op !== "knowledge.update_task_state") return undefined;
      const answer = json(200, { value: confirmation("update_task_state", JSON.parse(call.body) as Input) });
      input.state.changeNote = "Changed";
      return answer;
    });
    await expect(client.knowledgeRequest(token, "update_task_state", input as never)).resolves.toMatchObject({ value: { state: { changeNote: "Recorded" } } });
  });

  it("never confirms prose the write did not send: another title or body of a thread, or a request the contract refuses", async () => {
    const { server, client, token } = await setup("token");
    const threadInput = { projectId: "alpha", idempotencyKey: KEY, title: "T", body: "B" };
    for (const answered of [{ title: "Title" }, { body: "Body" }]) {
      server.overrides.splice(0, server.overrides.length, call => call.op === "knowledge.create_thread"
        ? json(200, { thread: { ...thread, title: "T", body: "B", ...answered } }) : undefined);
      const error = await rejection(client.knowledgeRequest(token, "create_thread", threadInput));
      expect(error).toBeInstanceOf(client.KnowledgeWriteOutcomeError);
      expect(error).toMatchObject({ effect: "unknown", reason: "mismatched_response", status: 0 });
    }
    server.overrides.length = 0;
    await expect(client.knowledgeRequest(token, "create_thread", threadInput)).resolves.toEqual({ value: { ...thread, title: "T", body: "B" } });
    // The double answers a memory without sources, which the contract refuses: its answer echoes the request but confirms nothing.
    const refused = await rejection(client.knowledgeRequest(token, "create_memory", { ...WRITE_INPUTS.create_memory, sources: [] } as never));
    expect(refused).toMatchObject({ effect: "unknown", reason: "mismatched_response", status: 0 });
    expect(server.writes("knowledge.create_memory")).toBe(1);
  });

  it("keeps the key of a 200 answer that does not confirm the write, sends it once and lets the person's retry reuse the key", async () => {
    const { server, client, token, lost } = await setup("token");
    for (const name of CONTENT_WRITES) {
      const input = WRITE_INPUTS[name]!;
      const valid = confirmation(name, unkeyed(input));
      const cases: [string, unknown, string][] = [
        ["an empty value", {}, "malformed_response"], ["an array", [], "malformed_response"], ["a null value", null, "malformed_response"],
        ...NEGATIVE[name]!.map(([label, change, reason]) => [label, change(valid), reason] as [string, unknown, string]),
      ];
      for (const [label, value, reason] of cases) {
        const start = server.calls.length;
        const sent = () => server.calls.slice(start).filter(call => call.op === `knowledge.${name}`);
        let answered = false;
        server.overrides.push(call => {
          if (call.op !== `knowledge.${name}` || answered) return undefined;
          answered = true;
          return json(200, { value });
        });
        const error = await rejection(client.knowledgeRequest(token, name as never, input as never));
        expect(error, `${name}: ${label}`).toBeInstanceOf(client.KnowledgeWriteOutcomeError);
        expect(error, `${name}: ${label}`).not.toBeInstanceOf(client.KnowledgeClientError);
        expect(error, `${name}: ${label}`).toMatchObject({ effect: "unknown", reason, status: 0 });
        expect(sent(), `${name}: ${label}`).toHaveLength(1);
        // Only the person's retry sends it again, with the same key and body; the controller replays the confirmation.
        await expect(client.knowledgeRequest(token, name as never, input as never)).resolves.toEqual({ value: valid });
        const writes = sent();
        expect(writes.map(call => call.headers.get("idempotency-key"))).toEqual([KEY, KEY]);
        expect(writes[1]!.body).toBe(writes[0]!.body);
      }
    }
    // One binding throughout: a confirmation fault is not a coordination or session failure.
    expect(server.ops().filter(op => op === "coordination.open")).toHaveLength(1);
    expect(lost).not.toHaveBeenCalled();
  });

  it("keeps a released refusal of the write a definite failure", async () => {
    const { server, client, token } = await setup("token");
    server.overrides.push(call => call.op === "knowledge.update_task_state" ? refusal("conflict", 409, "revision_conflict", "none", "not_started") : undefined);
    const error = await rejection(client.knowledgeRequest(token, "update_task_state", WRITE_INPUTS.update_task_state as never));
    expect(error).toBeInstanceOf(client.KnowledgeClientError);
    expect(error).toMatchObject({ status: 409, failure: { code: "revision_conflict" } });
  });
});

describe("knowledge client: account reads take turns", () => {
  /** Lets every answer that is not held arrive: an observation window, never part of the client. */
  const flush = async () => { for (let round = 0; round < 5; round++) await new Promise(resolve => setTimeout(resolve, 0)); };
  /**
   * Holds the first request of `op` until `answer` is called; later ones reach the controller double. An
   * abort of the held request's own signal rejects it, as `fetch` does.
   */
  const hold = (server: Server, op: string) => {
    let answer: (response: Response) => void = () => { throw new Error(`${op} was not sent.`); };
    let reached: () => void = () => undefined;
    const arrived = new Promise<void>(resolve => { reached = resolve; });
    let used = false;
    server.overrides.unshift(call => {
      if (used || call.op !== op) return undefined;
      used = true;
      reached();
      return new Promise<Response>((resolve, reject) => {
        answer = resolve;
        const signal = call.init.signal;
        if (signal) signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    });
    return { arrived, answer: (response: Response) => answer(response) };
  };
  const listed = () => json(200, { items: [project("alpha", "Alpha")], nextCursor: null });
  const tasks = { projectId: "alpha" };
  /** The value of a promise that settled within the observation window, while every held request is unanswered. */
  const settledNow = async <T>(promise: Promise<T>): Promise<T> => {
    let done = false;
    let value: unknown;
    void promise.then(result => { done = true; value = result; }, (error: unknown) => { done = true; value = error; });
    await flush();
    expect(done).toBe(true);
    return value as T;
  };
  /** Counts the listeners the client adds to and removes from the tab handle's end signal. */
  const endListeners = (reads: Reads, tab: ReturnType<Tabs["beginTabCoordination"]>) => {
    const signal = reads.tabCoordinationEnd(tab)!;
    expect(signal).toBeInstanceOf(AbortSignal);
    const added = vi.spyOn(signal, "addEventListener");
    const removed = vi.spyOn(signal, "removeEventListener");
    return { added: () => added.mock.calls.length, removed: () => removed.mock.calls.filter(([type]) => type === "abort").length };
  };

  it("sends the identity, discovery, header and selection reads of an account session one at a time, in the order made", async () => {
    const { server, client, token } = await setup("account");
    const held = hold(server, "session.describe");
    const identity = client.knowledgeIdentity(token, "account");
    const page = client.knowledgeProjects(token, 0);
    const header = client.knowledgeProject(token, "alpha");
    const rows = client.knowledgeRequest(token, "tasks", tasks);
    await held.arrived;
    await flush();
    expect(server.ops()).toEqual(["session.describe"]);
    held.answer(json(200, humanDescription("ada")));
    await expect(identity).resolves.toMatchObject({ principal: { id: "ada", kind: "human" } });
    await expect(page).resolves.toEqual({ items: [{ id: "alpha", name: "Alpha", status: "active" }], nextOffset: null });
    await expect(header).resolves.toMatchObject({ id: "alpha", revision: 7 });
    await expect(rows).resolves.toEqual({ items: [], nextOffset: null });
    expect(server.ops()).toEqual(["session.describe", "coordination.open", "session.describe", "project.list", "project.status", "knowledge.tasks"]);
    // Each read keeps its own binding check: the bound ones present the tab's one binding.
    expect(server.presented().slice(2)).toEqual([
      ["session.describe", secretOf(1)], ["project.list", secretOf(1)], ["project.status", secretOf(1)], ["knowledge.tasks", secretOf(1)],
    ]);
  });

  it("passes the turn on after a refused or locally refused read: the header still follows a tasks 404", async () => {
    const { server, client, token } = await setup("account");
    server.overrides.push(call => call.op === "knowledge.tasks" ? refusal("not_found", 404, "project_not_found", "none") : undefined);
    const held = hold(server, "project.list");
    const page = client.knowledgeProjects(token, 0);
    const rows = rejection(client.knowledgeRequest(token, "tasks", tasks));
    const invalid = rejection(client.knowledgeProject(token, "-bad"));
    const header = client.knowledgeProject(token, "alpha");
    await held.arrived;
    held.answer(listed());
    await page;
    expect(await rows).toMatchObject({ status: 404, failure: { code: "project_not_found" } });
    expect(await invalid).toMatchObject({ status: 0, failure: { code: "invalid_project_id" } });
    await expect(header).resolves.toMatchObject({ id: "alpha", name: "Alpha" });
    expect(server.ops()).toEqual(["coordination.open", "session.describe", "project.list", "knowledge.tasks", "project.status"]);
    // A manual refresh reads again, in turn.
    await expect(client.knowledgeProject(token, "alpha")).resolves.toMatchObject({ id: "alpha" });
    expect(server.ops().at(-1)).toBe("project.status");
  });

  it("never sends a read aborted before or while it waits, and rejects it at once with its reason", async () => {
    const { server, client, token } = await setup("account");
    const held = hold(server, "project.list");
    const page = client.knowledgeProjects(token, 0);
    const waiting = new AbortController();
    const header = client.knowledgeProject(token, "alpha", waiting.signal);
    const rows = client.knowledgeRequest(token, "tasks", tasks);
    const before = new AbortController();
    before.abort(new Error("left before"));
    await held.arrived;
    const reason = new Error("left while waiting");
    waiting.abort(reason);
    // Both settle while the read holding the turn is still unanswered.
    expect(await rejection(header)).toBe(reason);
    expect(await rejection(client.knowledgeIdentity(token, "account", before.signal))).toBe(before.signal.reason);
    await flush();
    expect(server.ops()).toEqual(["coordination.open", "session.describe", "project.list"]);
    held.answer(listed());
    await page;
    await rows;
    // A free turn does not send an aborted read either.
    expect(await rejection(client.knowledgeRequest(token, "threads", tasks, before.signal))).toBe(before.signal.reason);
    expect(server.ops()).toEqual(["coordination.open", "session.describe", "project.list", "knowledge.tasks"]);
  });

  it("frees the turn when the read holding it is cancelled", async () => {
    const { server, client, token, lost } = await setup("account");
    const held = hold(server, "project.list");
    const cancel = new AbortController();
    const page = rejection(client.knowledgeProjects(token, 0, cancel.signal));
    const header = client.knowledgeProject(token, "alpha");
    await held.arrived;
    const reason = new Error("view left");
    cancel.abort(reason);
    expect(await page).toBe(reason);
    await expect(header).resolves.toMatchObject({ id: "alpha" });
    expect(server.ops()).toEqual(["coordination.open", "session.describe", "project.list", "project.status"]);
    expect(lost).not.toHaveBeenCalled();
  });

  it("refuses the reads that waited through a lost login without sending them, and sends a later refresh", async () => {
    const { server, client, token, lost } = await setup("account");
    const held = hold(server, "project.list");
    const page = rejection(client.knowledgeProjects(token, 0));
    const rows = rejection(client.knowledgeRequest(token, "tasks", tasks));
    const identity = rejection(client.knowledgeIdentity(token, "account"));
    await held.arrived;
    held.answer(lostLogin());
    expect(await page).toMatchObject({ status: 401, failure: { code: "invalid_credential" } });
    for (const error of [await rows, await identity]) {
      expect(error).toMatchObject({ status: 401, reason: "session_lost", failure: { code: "invalid_credential" } });
      expect(client.isKnowledgeSessionLoss(error)).toBe(true);
    }
    expect(lost).toHaveBeenCalledTimes(1);
    expect(server.ops()).toEqual(["coordination.open", "session.describe", "project.list"]);
    await expect(client.knowledgeIdentity(token, "account")).resolves.toMatchObject({ principal: { id: "ada" } });
    expect(server.ops().at(-1)).toBe("session.describe");
  });

  it("never sends a waiting read after the identity read found another account", async () => {
    const { server, client, token, lost } = await setup("account");
    const held = hold(server, "session.describe");
    const identity = rejection(client.knowledgeIdentity(token, "account"));
    const page = rejection(client.knowledgeProjects(token, 0));
    await held.arrived;
    held.answer(json(200, humanDescription("bob")));
    expect(await identity).toMatchObject({ status: 401, reason: "account_changed" });
    expect(await page).toMatchObject({ status: 401, reason: "session_lost" });
    expect(lost).toHaveBeenCalledTimes(1);
    expect(server.ops()).toEqual(["session.describe"]);
  });

  it("refuses the reads waiting at a lost login of an overlapping write at once, reports it once, and sends a refresh made afterwards", async () => {
    const { server, client, reads, tab, token, lost } = await setup("account");
    const listeners = endListeners(reads, tab);
    server.overrides.push(call => call.op === "knowledge.create_task" ? lostLogin("not_started") : undefined);
    const held = hold(server, "project.list");
    const page = client.knowledgeProjects(token, 0);
    const rows = rejection(client.knowledgeRequest(token, "tasks", tasks));
    const identity = rejection(client.knowledgeIdentity(token, "account"));
    await held.arrived;
    expect(listeners.added()).toBe(1);
    const input = { projectId: "alpha", idempotencyKey: KEY, title: "T", description: "D", priority: "now" as const };
    expect(client.isKnowledgeSessionLoss(await rejection(client.knowledgeRequest(token, "create_task", input)))).toBe(true);
    // Both waiting reads are refused while project.list is still unanswered, and the loss is reported once.
    for (const error of [await settledNow(rows), await settledNow(identity)]) {
      expect(error).toMatchObject({ status: 401, reason: "session_lost", failure: { code: "invalid_credential" } });
    }
    expect(lost).toHaveBeenCalledTimes(1);
    expect(listeners.removed()).toBe(1);
    expect(server.ops()).toEqual(["coordination.open", "session.describe", "project.list", "knowledge.create_task"]);
    // A refresh made after the loss waits behind the held read and is not refused by the loss before it.
    const refresh = client.knowledgeRequest(token, "tasks", tasks);
    await flush();
    expect(server.ops()).not.toContain("knowledge.tasks");
    held.answer(listed());
    await expect(page).resolves.toMatchObject({ items: [{ id: "alpha" }] });
    await expect(refresh).resolves.toEqual({ items: [], nextOffset: null });
    expect(server.ops().slice(-1)).toEqual(["knowledge.tasks"]);
    expect(lost).toHaveBeenCalledTimes(1);
    // The queue emptied each time: the session keeps no listener on the tab handle's end.
    expect(listeners.added()).toBe(2);
    expect(listeners.removed()).toBeGreaterThanOrEqual(listeners.added());
  });

  it("refuses the reads waiting at the end of the tab handle at once, before the read holding the turn is answered", async () => {
    const { server, client, reads, tabs, tab, token, lost } = await setup("account");
    const listeners = endListeners(reads, tab);
    const held = hold(server, "session.describe");
    const identity = rejection(client.knowledgeIdentity(token, "account"));
    const page = rejection(client.knowledgeProjects(token, 0));
    const again = rejection(client.knowledgeIdentity(token, "account"));
    await held.arrived;
    tabs.endTabCoordination();
    expect(await settledNow(page)).toMatchObject({ status: 0, failure: { code: "coordination_ended" } });
    // A waiting identity read is refused as the identity read itself meets an ended handle.
    expect(await settledNow(again)).toMatchObject({ status: 0, reason: "coordination_ended", failure: { code: "load_failed" } });
    // A read made after the end while the turn is still held is refused at once as well.
    expect(await settledNow(rejection(client.knowledgeProject(token, "alpha")))).toMatchObject({ status: 0, failure: { code: "coordination_ended" } });
    expect(server.ops()).toEqual(["session.describe"]);
    held.answer(json(200, humanDescription("ada")));
    expect(await identity).toMatchObject({ status: 0, reason: "coordination_ended" });
    expect(server.ops()).toEqual(["session.describe"]);
    expect(lost).not.toHaveBeenCalled();
    expect(listeners.added()).toBe(1);
  });

  it("refuses a read that waited past the end of its tab handle without sending it", async () => {
    const { server, client, tabs, token } = await setup("account");
    const held = hold(server, "project.list");
    const page = rejection(client.knowledgeProjects(token, 0));
    const rows = rejection(client.knowledgeRequest(token, "tasks", tasks));
    await held.arrived;
    tabs.endTabCoordination();
    held.answer(listed());
    expect(await page).toMatchObject({ status: 0, failure: { code: "coordination_ended" } });
    expect(await rows).toMatchObject({ status: 0, failure: { code: "coordination_ended" } });
    expect(server.ops()).not.toContain("knowledge.tasks");
  });

  it("queues neither writes, nor another session's reads, nor installation reads", async () => {
    const { server, client, tab, token, credential } = await setup("account");
    const held = hold(server, "project.list");
    const page = client.knowledgeProjects(token, 0);
    await held.arrived;
    const input = { projectId: "alpha", idempotencyKey: KEY, title: "T", description: "D", priority: "now" as const };
    await expect(client.knowledgeRequest(token, "create_task", input)).resolves.toMatchObject({ value: { id: "k1" } });
    await expect(client.knowledgeRequest(token, "archive_project", { projectId: "alpha", idempotencyKey: KEY, expectedRevision: 1 })).resolves.toBeDefined();
    const other = client.createKnowledgeSession(credential, tab);
    other.activate();
    await expect(client.knowledgeIdentity(other.credential, "account")).resolves.toMatchObject({ principal: { id: "ada" } });
    expect(server.ops()).toEqual(["coordination.open", "session.describe", "project.list", "knowledge.create_task", "legacy", "session.describe"]);
    held.answer(listed());
    await page;

    const installed = await setup("token");
    const blocked = hold(installed.server, "project.list");
    const listing = installed.client.knowledgeProjects(installed.token, 0);
    await blocked.arrived;
    await expect(installed.client.knowledgeProject(installed.token, "alpha")).resolves.toMatchObject({ id: "alpha" });
    blocked.answer(listed());
    await listing;
  });

  it("refuses a read beyond the bound of waiting reads locally", async () => {
    const { server, client, token } = await setup("account");
    const held = hold(server, "project.list");
    const page = client.knowledgeProjects(token, 0);
    await held.arrived;
    const leave = new AbortController();
    const waiting = Array.from({ length: client.MAX_WAITING_KNOWLEDGE_READS }, () => rejection(client.knowledgeRequest(token, "tasks", tasks, leave.signal)));
    expect(await rejection(client.knowledgeRequest(token, "tasks", tasks))).toMatchObject({ status: 0, failure: { code: "too_many_reads" } });
    leave.abort(new Error("left"));
    for (const error of await Promise.all(waiting)) expect(error).toBe(leave.signal.reason);
    held.answer(listed());
    await page;
    expect(server.ops()).toEqual(["coordination.open", "session.describe", "project.list"]);
  });

  it("sends an account session's attachment reads in turn and an upload at once", async () => {
    const { server, client, token, lost } = await setup("account");
    const held = hold(server, "project.list");
    const page = client.knowledgeProjects(token, 0);
    await held.arrived;
    const policy = client.knowledgeRequest(token, "attachment_policy", { projectId: "alpha" });
    const download = client.knowledgeRequest(token, "attachment", { projectId: "alpha", attachmentId: "a1" });
    await flush();
    expect(server.ops()).toEqual(["coordination.open", "session.describe", "project.list"]);
    const upload = { projectId: "alpha", recordKind: "task", recordId: "t1", filename: "hello.txt", mediaType: "text/plain", dataBase64: HELLO, idempotencyKey: KEY };
    await expect(client.knowledgeRequest(token, "create_attachment", upload as never)).resolves.toEqual({ value: attachmentRow() });
    expect(server.ops().at(-1)).toBe("knowledge.create_attachment");
    held.answer(listed());
    await page;
    await expect(policy).resolves.toEqual(policyBody);
    await expect(download).resolves.toEqual({ attachment: attachmentRow(), dataBase64: HELLO, disposition: "attachment" });
    expect(server.ops().slice(-2)).toEqual(["knowledge.attachment_policy", "knowledge.attachment"]);
    for (const call of server.calls.slice(1)) expect(call.init.credentials).toBe("same-origin");
    expect(lost).not.toHaveBeenCalled();
  });
});

describe("knowledge client: attachments (D3-2c)", () => {
  const target = { projectId: "alpha", recordKind: "task", recordId: "t1" };
  const upload: Input = { ...target, filename: "hello.txt", mediaType: "text/plain", dataBase64: HELLO };
  const keyed = (input: Input): Input => ({ ...input, idempotencyKey: KEY });
  const manifest: Input = { ...target, files: [{ filename: "a.txt", size: 3, sha256: HELLO_SHA }] };
  const READS: readonly [string, Input, unknown][] = [
    ["attachments", { ...target, offset: 0, limit: 100 }, { items: [], nextOffset: null }],
    ["attachment_policy", { projectId: "alpha" }, policyBody],
    ["check_attachment_batch", manifest, manifestReport(manifest)],
    ["attachment", { projectId: "alpha", attachmentId: "a1" }, { attachment: attachmentRow(), dataBase64: HELLO, disposition: "attachment" }],
  ];
  const request = (client: Client, token: ReturnType<Client["createKnowledgeSession"]>["credential"], name: string, input: Input) =>
    client.knowledgeRequest(token, name as never, input as never);
  /** A 200 answer of valid JSON padded with whitespace to `bytes`: only the size bound can refuse it. */
  const padded = (body: unknown, bytes: number) => {
    const text = JSON.stringify(body);
    return new Response(text + " ".repeat(Math.max(0, bytes - text.length)), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  /** Canonical base64 of `count` times three bytes of `a`. */
  const letters = (count: number) => "YWFh".repeat(count);

  it("sends the five operations to their own operations with the raw input, the bearer alone and the tab's binding, never the legacy route", async () => {
    const { server, client, token } = await setup("token");
    for (const [name, input, answer] of READS) {
      await expect(request(client, token, name, input), name).resolves.toEqual(answer);
      const call = server.calls.at(-1)!;
      expect(call.path).toBe(`/api/operations/knowledge.${name}`);
      expect(call.body).toBe(JSON.stringify(input));
      expect(call.headers.get("idempotency-key")).toBeNull();
      expect(call.headers.get("coordination-session")).toBe(secretOf(1));
      expect(call.headers.get("authorization")).toBe(`Bearer ${INSTALLATION_TOKEN}`);
      expect(call.init).toMatchObject({ method: "POST", credentials: "omit", redirect: "error", mode: "same-origin", cache: "no-store" });
    }
    await expect(request(client, token, "create_attachment", keyed(upload))).resolves.toEqual({ value: attachmentRow() });
    const write = server.calls.at(-1)!;
    expect(write.path).toBe("/api/operations/knowledge.create_attachment");
    expect(write.headers.get("idempotency-key")).toBe(KEY);
    expect(JSON.parse(write.body)).toEqual(upload);
    expect(server.ops()).toEqual(["coordination.open", ...READS.map(([name]) => `knowledge.${name}`), "knowledge.create_attachment"]);
  });

  it("refuses an input the shared contract refuses, an upload without a key and a read with one, without a request", async () => {
    const { server, client, token } = await setup("token");
    const cases: [string, Input, string][] = [
      ["attachments", { ...target, recordKind: "file" }, "invalid_input"],
      ["attachments", { ...target, limit: 101 }, "invalid_input"],
      ["attachments", { ...target, recordId: " " }, "invalid_input"],
      ["attachment", { projectId: "alpha", attachmentId: "" }, "invalid_input"],
      ["attachment", { projectId: "alpha", attachmentId: "a1", extra: 1 }, "invalid_input"],
      ["attachment_policy", { projectId: "alpha", recordId: "t1" }, "invalid_input"],
      ["create_attachment", keyed({ ...upload, dataBase64: "YR==" }), "invalid_input"],
      ["create_attachment", keyed({ ...upload, dataBase64: "" }), "invalid_input"],
      ["create_attachment", keyed({ ...upload, filename: "../a.txt" }), "invalid_input"],
      ["create_attachment", keyed({ ...upload, sha256: "A".repeat(64) }), "invalid_input"],
      ["check_attachment_batch", { ...target, files: [] }, "invalid_input"],
      ["check_attachment_batch", { ...target, files: [{ filename: "a.txt", size: 1, sha256: HELLO_SHA }, { filename: "a.txt", size: 2, sha256: HELLO_SHA }] }, "invalid_input"],
      ["check_attachment_batch", { ...target, files: [{ filename: "a.txt", size: 1, sha256: HELLO_SHA, idempotencyKey: "retry-a" }] }, "invalid_input"],
      ["check_attachment_batch", { ...target, files: [{ filename: "a.txt", size: 1, sha256: HELLO_SHA, mediaType: "text/plain", idempotencyKey: "has space" }] }, "invalid_input"],
      ["check_attachment_batch", { ...manifest, evidence: { setId: "s", taskId: "t2", commit: "a".repeat(40), command: "c", result: "passed", executedAt: "2030-01-01T00:00:00Z", scope: "s" } }, "invalid_input"],
      ["create_attachment", upload, "invalid_idempotency_key"],
      ["create_attachment", { ...upload, idempotencyKey: "has space" }, "invalid_idempotency_key"],
      ["attachment_policy", { projectId: "alpha", idempotencyKey: KEY }, "invalid_idempotency_key"],
      ["attachments", { ...target, projectId: "-bad" }, "invalid_project_id"],
    ];
    for (const [name, input, code] of cases) {
      const error = await rejection(request(client, token, name, input));
      expect(error, `${name} ${JSON.stringify(input)}`).toBeInstanceOf(client.KnowledgeClientError);
      expect(error, `${name} ${JSON.stringify(input)}`).toMatchObject({ status: 0, failure: { code } });
    }
    expect(server.fetch).not.toHaveBeenCalled();
  });

  it("allows each operation its own request bound and no more, and keeps the bound of every other operation", async () => {
    const { server, client, token } = await setup("token");
    // An upload above the 256 KiB ceiling of a content write, and a manifest above the ordinary 64 KiB.
    const large = keyed({ ...upload, filename: "a.bin", mediaType: "application/octet-stream", dataBase64: letters(250_000) });
    await expect(request(client, token, "create_attachment", large)).resolves.toMatchObject({ value: { size: 750_000, filename: "a.bin" } });
    const files = Array.from({ length: 2000 }, (_, index) => ({ filename: `file-${String(index).padStart(4, "0")}.txt`, size: 1, sha256: HELLO_SHA }));
    await expect(request(client, token, "check_attachment_batch", { ...target, files })).resolves.toMatchObject({ incoming: { bytes: 2000, files: 2000 } });
    expect(server.ops()).toEqual(["coordination.open", "knowledge.create_attachment", "knowledge.check_attachment_batch"]);
    const refused: [string, Input][] = [
      // 14,100,000 base64 characters and the other fields: just above the upload bound.
      ["create_attachment", keyed({ ...upload, dataBase64: letters(3_525_000) })],
      ["check_attachment_batch", { ...manifest, pad: "x".repeat(4 * 1024 * 1024) }],
      ["attachment_policy", { projectId: "alpha", pad: "x".repeat(65_536) }],
      ["attachment", { projectId: "alpha", attachmentId: "a1", pad: "x".repeat(65_536) }],
      ["search", { projectId: "alpha", query: "x".repeat(70_000) }],
    ];
    for (const [name, input] of refused) {
      expect(await rejection(request(client, token, name, input)), name).toMatchObject({ status: 0, failure: { code: "request_too_large" } });
    }
    expect(server.calls).toHaveLength(3);
  });

  it("reads each answer up to its own bound: a listing, report or download above the transport ceiling, never a policy or a content read", async () => {
    const { server, client, token } = await setup("token");
    const answer = (op: string, response: () => Response) => server.overrides.splice(0, server.overrides.length, call => call.op === op ? response() : undefined);
    const listing = { ...target, recordKind: "memory", recordId: "m1", limit: 100 };
    const rows = Array.from({ length: 100 }, (_, index) => attachmentRow({
      id: `a${index}`, recordKind: "memory", recordId: "m1", relativePath: `${"d/".repeat(1900)}hello.txt`,
    }));
    answer("knowledge.attachments", () => json(200, { items: rows, nextOffset: null }));
    await expect(request(client, token, "attachments", listing)).resolves.toEqual({ items: rows, nextOffset: null });
    answer("knowledge.attachments", () => padded({ items: [], nextOffset: null }, 2 * 1024 * 1024 - 64));
    await expect(request(client, token, "attachments", listing)).resolves.toEqual({ items: [], nextOffset: null });
    answer("knowledge.attachments", () => padded({ items: [], nextOffset: null }, 2 * 1024 * 1024 + 1));
    expect(await rejection(request(client, token, "attachments", listing))).toMatchObject({ status: 0, failure: { code: "malformed_response" } });
    answer("knowledge.check_attachment_batch", () => padded(manifestReport(manifest), 3 * 1024 * 1024));
    await expect(request(client, token, "check_attachment_batch", manifest)).resolves.toEqual(manifestReport(manifest));
    answer("knowledge.check_attachment_batch", () => padded(manifestReport(manifest), 8 * 1024 * 1024 + 1));
    expect(await rejection(request(client, token, "check_attachment_batch", manifest))).toMatchObject({ status: 0, failure: { code: "malformed_response" } });
    const content = new Uint8Array(300_000).fill(0x61);
    const download = { attachment: attachmentRow({ size: content.length, sha256: knowledgeSha256Hex(content) }), dataBase64: letters(100_000), disposition: "attachment" };
    answer("knowledge.attachment", () => json(200, download));
    await expect(request(client, token, "attachment", { projectId: "alpha", attachmentId: "a1" })).resolves.toEqual(download);
    answer("knowledge.attachment_policy", () => padded(policyBody, 256 * 1024 + 1));
    expect(await rejection(request(client, token, "attachment_policy", { projectId: "alpha" }))).toMatchObject({ status: 0, failure: { code: "malformed_response" } });
    answer("knowledge.tasks", () => padded({ items: [], nextOffset: null }, 256 * 1024 + 1));
    expect(await rejection(request(client, token, "tasks", { projectId: "alpha" }))).toMatchObject({ status: 0, failure: { code: "malformed_response" } });
  });

  it("delivers no answer that does not match the request, and an empty imported file as it is", async () => {
    const { server, client, token } = await setup("token");
    const answer = (op: string, body: unknown) => server.overrides.splice(0, server.overrides.length, call => call.op === op ? json(200, body) : undefined);
    const cases: [string, Input, unknown, string][] = [
      ["attachments", target, { items: [attachmentRow({ projectId: "beta" })], nextOffset: null }, "mismatched_response"],
      ["attachments", target, { items: [attachmentRow({ recordId: "t2" })], nextOffset: null }, "mismatched_response"],
      ["attachments", target, { items: [attachmentRow({ secret: "s" })], nextOffset: null }, "malformed_response"],
      ["attachment", { projectId: "alpha", attachmentId: "a2" }, { attachment: attachmentRow(), dataBase64: HELLO, disposition: "attachment" }, "mismatched_response"],
      ["attachment", { projectId: "alpha", attachmentId: "a1" }, { attachment: attachmentRow({ sha256: EMPTY_SHA }), dataBase64: HELLO, disposition: "attachment" }, "malformed_response"],
      ["attachment", { projectId: "alpha", attachmentId: "a1" }, { attachment: attachmentRow({ size: 4 }), dataBase64: HELLO, disposition: "attachment" }, "malformed_response"],
      ["attachment_policy", { projectId: "alpha" }, { ...policyBody, projectId: "beta" }, "mismatched_response"],
      ["attachment_policy", { projectId: "alpha" }, { ...policyBody, remaining: { bytes: 1, files: 10_000 } }, "malformed_response"],
      ["check_attachment_batch", manifest, { ...manifestReport(manifest), incoming: { bytes: 2, files: 1 } }, "mismatched_response"],
      ["check_attachment_batch", manifest, { ...manifestReport(manifest), replayedFiles: ["a.txt"], incoming: { bytes: 0, files: 0 } }, "mismatched_response"],
    ];
    for (const [name, input, body, code] of cases) {
      answer(`knowledge.${name}`, body);
      const error = await rejection(request(client, token, name, input));
      expect(error, `${name} ${JSON.stringify(body)}`).toBeInstanceOf(client.KnowledgeClientError);
      expect(error, `${name} ${JSON.stringify(body)}`).toMatchObject({ status: 0, failure: { code } });
    }
    const empty = { attachment: attachmentRow({ size: 0, sha256: EMPTY_SHA, filename: "empty.txt" }), dataBase64: "", disposition: "attachment" };
    answer("knowledge.attachment", empty);
    await expect(request(client, token, "attachment", { projectId: "alpha", attachmentId: "a1" })).resolves.toEqual(empty);
    // A malformed answer is not a coordination or session failure: one binding throughout.
    expect(server.ops().filter(op => op === "coordination.open")).toHaveLength(1);
  });

  it("keeps the key of an upload whose answer does not confirm it or whose outcome is open, sends it once and lets the person's retry reuse it", async () => {
    const { server, client, token, lost } = await setup("token");
    const cases: [() => Response, string, string, number][] = [
      [() => json(200, { value: attachmentRow({ filename: "other.txt" }) }), "unknown", "mismatched_response", 0],
      [() => json(200, { value: attachmentRow({ sha256: EMPTY_SHA }) }), "unknown", "mismatched_response", 0],
      [() => json(200, { value: attachmentRow({ recordId: "t2" }) }), "unknown", "mismatched_response", 0],
      [() => json(200, { value: attachmentRow(), replayed: true }), "unknown", "malformed_response", 0],
      [() => json(200, attachmentRow()), "unknown", "malformed_response", 0],
      [() => padded({ value: attachmentRow() }, 256 * 1024 + 1), "unknown", "malformed_response", 0],
      [() => refusal("outcome_unknown", 409, "previous_attempt_outcome_unknown", "inspect_first", "unknown"), "unknown", "previous_attempt_outcome_unknown", 409],
      [() => refusal("conflict", 409, "request_in_progress", "none", "not_started"), "unknown", "request_in_progress", 409],
      [() => refusal("internal", 500, "commit_failed", "inspect_first", "committed"), "committed", "commit_failed", 500],
      [() => json(502, { gateway: true }), "unknown", "malformed_error", 502],
      [() => { throw new TypeError("network"); }, "unknown", "transport_failed", 0],
    ];
    // The tab's binding is open before the first upload, so each attempt below is one request.
    await request(client, token, "attachment_policy", { projectId: "alpha" });
    for (const [answer, effect, reason, status] of cases) {
      let answered = false;
      server.overrides.splice(0, server.overrides.length, call => {
        if (call.op !== "knowledge.create_attachment" || answered) return undefined;
        answered = true;
        return answer();
      });
      const start = server.calls.length;
      const error = await rejection(request(client, token, "create_attachment", keyed(upload)));
      expect(error, reason).toBeInstanceOf(client.KnowledgeWriteOutcomeError);
      expect(error, reason).not.toBeInstanceOf(client.KnowledgeClientError);
      expect(error, reason).toMatchObject({ effect, reason, status });
      expect(server.calls.slice(start).map(call => call.op)).toEqual(["knowledge.create_attachment"]);
      await expect(request(client, token, "create_attachment", keyed(upload))).resolves.toEqual({ value: attachmentRow() });
      const writes = server.calls.slice(start);
      expect(writes.map(call => call.headers.get("idempotency-key"))).toEqual([KEY, KEY]);
      expect(writes[1]!.body).toBe(writes[0]!.body);
    }
    expect(lost).not.toHaveBeenCalled();
  });

  it("keeps a released refusal of an upload before its effect definite, and reports a torn 401 of a sent upload as a lost login with an open effect", async () => {
    const { server, client, token, lost } = await setup("token");
    const definite: [Response, number, string][] = [
      [refusal("payload_too_large", 413, "payload_too_large", "none", "not_started"), 413, "payload_too_large"],
      [refusal("busy", 503, "listener_capacity", "retry", null), 503, "listener_capacity"],
      [refusal("not_found", 404, "record_not_found", "none", "not_started"), 404, "record_not_found"],
      [refusal("forbidden", 403, "forbidden", "none", "not_started"), 403, "forbidden"],
    ];
    for (const [answer, status, code] of definite) {
      server.overrides.splice(0, server.overrides.length, call => call.op === "knowledge.create_attachment" ? answer : undefined);
      const error = await rejection(request(client, token, "create_attachment", keyed(upload)));
      expect(error, code).toBeInstanceOf(client.KnowledgeClientError);
      expect(error, code).toMatchObject({ status, failure: { code } });
    }
    expect(lost).not.toHaveBeenCalled();
    server.overrides.splice(0, server.overrides.length, call => call.op === "knowledge.create_attachment"
      ? new Response("Unauthorized", { status: 401, headers: { "Content-Type": "text/plain" } }) : undefined);
    const torn = await rejection(request(client, token, "create_attachment", keyed(upload)));
    expect(torn).toBeInstanceOf(client.KnowledgeWriteOutcomeError);
    expect(torn).toMatchObject({ effect: "unknown", reason: "malformed_error", status: 401 });
    expect(lost).toHaveBeenCalledTimes(1);
    expect(server.writes("knowledge.create_attachment")).toBe(definite.length + 1);
  });

  it("sends an upload refused as stale once, as coordination_lost, and keeps a read's refusal a read's", async () => {
    const { server, client, token, lost } = await setup("token");
    await request(client, token, "attachment_policy", { projectId: "alpha" });
    server.invalidate();
    const error = await rejection(request(client, token, "create_attachment", keyed(upload)));
    expect(error).toBeInstanceOf(client.KnowledgeClientError);
    expect(error).toMatchObject({ status: 0, failure: { code: "coordination_lost" } });
    expect(server.writes("knowledge.create_attachment")).toBe(1);
    // A read is repeated once with a fresh binding, as every read.
    server.invalidate();
    await expect(request(client, token, "attachment_policy", { projectId: "alpha" })).resolves.toEqual(policyBody);
    server.overrides.push(call => call.op === "knowledge.attachment" ? refusal("payload_too_large", 413, "result_too_large", "none") : undefined);
    expect(await rejection(request(client, token, "attachment", { projectId: "alpha", attachmentId: "a1" }))).toMatchObject({ status: 413, failure: { code: "result_too_large" } });
    expect(lost).not.toHaveBeenCalled();
  });
});

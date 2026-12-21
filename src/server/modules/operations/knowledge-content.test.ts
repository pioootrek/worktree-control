import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { KnowledgeContentScope } from "@/server/modules/knowledge";
import { isKnowledgeContentWrite, knowledgeContentNames, type KnowledgeContentName, type KnowledgeContentRequest } from "@/shared/contracts/knowledge-content";
import type { ListenerKind, ProjectId } from "@/shared/contracts/operations";
import { IDEMPOTENCY_RECORD_BYTES } from "./adapters/sqlite-idempotency";
import type { CurrentAuthority } from "./authentication-context";
import { OperationError } from "./errors";
import {
  createKnowledgeContentOperations, isReleasedKnowledgeContentResult, KNOWLEDGE_CONTENT_RELEASED_BYTES, KNOWLEDGE_CONTENT_RETAINED_BYTES,
  type KnowledgeContentPorts,
} from "./knowledge-content";
import { knowledgeRecordRef } from "./knowledge-record";
import { OperationRegistry, type AdmittedCommitScope, type AnyOperation, type MutationOperation, type PhaseScope, type ReadOperation } from "./operation";
import type { ReleaseContext } from "./release";
import type { ResolvedResources } from "./requirements";

/**
 * D3-2a: the definitions of the 26 Knowledge content operations, their
 * requirements and guard rails, the candidate check before the commit point
 * and their one production construction (the composition, D3-2b). The projections are doubles here
 * (their own suites check the DTOs), and so are the ports: real SQLite and
 * runner suites cover the composed path separately.
 */

// The two projection modules are replaced by an echo that records its calls and can be overridden per test.
const projection = vi.hoisted(() => ({
  calls: [] as Array<{ family: "memory" | "record"; name: string; value: unknown; resources: unknown }>,
  override: null as null | ((name: string, value: unknown) => Record<string, unknown>),
}));
vi.mock("./knowledge-memory-projection", () => ({
  memoryPublicKeys: () => ["echo"],
  projectMemoryResult: (name: string, value: unknown, resources: unknown) => {
    projection.calls.push({ family: "memory", name, value, resources });
    return projection.override ? projection.override(name, value) : { echo: value };
  },
}));
vi.mock("./knowledge-record-projection", () => ({
  recordPublicKeys: () => ["echo"],
  projectRecordResult: (name: string, value: unknown, resources: unknown) => {
    projection.calls.push({ family: "record", name, value, resources });
    return projection.override ? projection.override(name, value) : { echo: value };
  },
}));

const P = "project-a";
const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);
const memoryFields = { title: "Title", body: "Body", category: "note", tags: ["tag"], legacyId: null, sources: [{ kind: "thread", id: "t1", revision: 1 }] };
const baseState = () => ({
  changeNote: "Recorded the review.",
  outcome: { known: false },
  blockers: [],
  nextStep: { known: false },
  ownerDecision: { state: "not_needed" },
  delivery: { merge: { applies: false }, ci: { known: false }, review: { applies: false }, evidence: { known: false }, deploy: { applies: false } },
});
/** One valid input per operation, as the shared contract's own suite. */
const samples = (): Record<KnowledgeContentName, Record<string, unknown>> => ({
  memories: { projectId: P },
  memory: { projectId: P, memoryId: "m1" },
  create_memory: { projectId: P, ...memoryFields },
  update_memory: { projectId: P, memoryId: "m1", expectedRevision: 1, ...memoryFields },
  approve_memory: { projectId: P, memoryId: "m1", expectedRevision: 1 },
  archive_memory: { projectId: P, memoryId: "m1", expectedRevision: 2 },
  restore_memory: { projectId: P, memoryId: "m1", expectedRevision: 3 },
  supersede_memory: { projectId: P, memoryId: "m1", expectedRevision: 1, replacementId: "m2", replacementRevision: 4 },
  search: { projectId: P, query: "q" },
  task_context: { projectId: P, taskId: "t1" },
  check_context_export: { projectId: P, taskId: "t1", fingerprint: "a".repeat(64) },
  export_context: { projectId: P, taskId: "t1", format: "markdown" },
  threads: { projectId: P },
  reply: { projectId: P, replyId: "r1" },
  thread: { projectId: P, threadId: "th1" },
  replies: { projectId: P, threadId: "th1", targetReplyId: "r1" },
  tasks: { projectId: P },
  task: { projectId: P, taskId: "t1" },
  relations: { projectId: P, recordId: "r1", recordKind: "reply" },
  history: { projectId: P, recordId: P, recordKind: "project" },
  create_reply: { projectId: P, threadId: "th1", body: "Body" },
  create_task: { projectId: P, title: "Title", description: "Description" },
  task_from_thread: { projectId: P, threadId: "th1", title: "Title", description: "Description" },
  update_task: { projectId: P, taskId: "t1", expectedRevision: 1, title: "Title", description: "Description", priority: "now", status: "done" },
  task_state: { projectId: P, taskId: "t1" },
  update_task_state: { projectId: P, taskId: "t1", expectedRevision: 1, state: baseState() },
});

const WRITES: readonly KnowledgeContentName[] = [
  "create_memory", "update_memory", "approve_memory", "archive_memory", "restore_memory", "supersede_memory",
  "create_reply", "create_task", "task_from_thread", "update_task", "update_task_state",
];
const MEMORY_FAMILY: readonly KnowledgeContentName[] = [
  "memories", "memory", "create_memory", "update_memory", "approve_memory", "archive_memory", "restore_memory", "supersede_memory",
  "search", "task_context", "check_context_export", "export_context",
];

// Requirements -----------------------------------------------------------------
const on = (permission: string) => ({ kind: "project", permission, resource: "project" });
const same = (...slots: string[]) => ({ kind: "same_project", resources: ["project", ...slots] });
const all = (...of: unknown[]) => ({ kind: "all", of });
const READ = on("knowledge:read");
const WRITE = on("knowledge:write");
/** Section 3.8 with the explicit `same_project` of section 3.8's preamble, written out per operation. */
const REQUIREMENTS: Readonly<Record<KnowledgeContentName, unknown>> = {
  memories: { require: READ },
  memory: { require: all(READ, same("record")) },
  create_memory: { require: all(WRITE, READ) },
  update_memory: { require: all(WRITE, READ, same("record")) },
  approve_memory: { require: all(on("knowledge:approve"), READ, same("record")), agents: false, freshLogin: true },
  archive_memory: { require: all(WRITE, READ, same("record")) },
  restore_memory: { require: all(WRITE, READ, same("record")) },
  supersede_memory: { require: all(WRITE, READ, same("record", "replacement")) },
  search: { require: READ },
  task_context: { require: all(READ, same("record")) },
  check_context_export: { require: all(READ, same("record")) },
  export_context: { require: all(on("knowledge:export"), READ, same("record")) },
  threads: { require: READ },
  reply: { require: all(READ, same("record")) },
  thread: { require: all(READ, same("record")) },
  replies: { require: all(READ, same("record")) },
  tasks: { require: READ },
  task: { require: all(READ, same("record")) },
  relations: { require: all(READ, same("record")) },
  history: { require: all(READ, same("record")) },
  create_reply: { require: all(WRITE, READ, same("record")) },
  create_task: { require: all(WRITE, READ) },
  task_from_thread: { require: all(WRITE, READ, same("record")) },
  update_task: { require: all(WRITE, READ, same("record")) },
  task_state: { require: all(READ, same("record")) },
  update_task_state: { require: all(WRITE, READ, same("record")) },
};

/** The record slot each operation names, or none. */
const RECORDS: Readonly<Record<KnowledgeContentName, [string, string] | null>> = {
  memories: null, memory: ["memory", "m1"], create_memory: null, update_memory: ["memory", "m1"], approve_memory: ["memory", "m1"],
  archive_memory: ["memory", "m1"], restore_memory: ["memory", "m1"], supersede_memory: ["memory", "m1"], search: null,
  task_context: ["task", "t1"], check_context_export: ["task", "t1"], export_context: ["task", "t1"], threads: null, reply: ["reply", "r1"],
  thread: ["thread", "th1"], replies: ["thread", "th1"], tasks: null, task: ["task", "t1"], relations: ["reply", "r1"], history: ["project", P],
  create_reply: ["thread", "th1"], create_task: null, task_from_thread: ["thread", "th1"], update_task: ["task", "t1"], task_state: ["task", "t1"],
  update_task_state: ["task", "t1"],
};

// Doubles ----------------------------------------------------------------------
type Read = ReadOperation<KnowledgeContentRequest, object, Record<string, unknown>>;
type Write = MutationOperation<KnowledgeContentRequest, object, Record<string, unknown>>;
type Execute = (request: KnowledgeContentRequest, scope: KnowledgeContentScope) => object;

interface Harness {
  ports: KnowledgeContentPorts;
  operations: Readonly<Record<KnowledgeContentName, AnyOperation>>;
  calls: string[];
  changed: ProjectId[];
  /** The operation ID each notification named, in order. */
  notifiedBy: string[];
  status: unknown;
  principalRow: unknown;
  nextId: () => unknown;
  execute: Execute;
}

function harness(execute: Execute = () => ({})): Harness {
  const h = {
    calls: [] as string[], changed: [] as ProjectId[], notifiedBy: [] as string[], status: "active" as unknown, principalRow: { kind: "human", status: "active" } as unknown,
    nextId: (() => "new-1") as () => unknown, execute,
  } as Harness;
  h.ports = {
    projectStatus: id => { h.calls.push(`status:${id}`); return h.status; },
    principal: id => { h.calls.push(`principal:${id}`); return h.principalRow; },
    id: () => { h.calls.push("id"); return h.nextId() as string; },
    changed: (id, operationId) => { h.calls.push(`changed:${id}`); h.changed.push(id); h.notifiedBy.push(operationId); },
    execute: (request, scope) => { h.calls.push(`execute:${request.operation}`); return h.execute(request, scope); },
  };
  h.operations = createKnowledgeContentOperations(h.ports);
  return h;
}

const human = { kind: "human", accountId: "acc-1" };
function authority(actor: unknown = human, listener: ListenerKind = "api", mode = "better-auth"): CurrentAuthority {
  return Object.freeze({ actor, mode, listener, evidence: null, coordinationSession: null }) as unknown as CurrentAuthority;
}
function resolvedFor(name: KnowledgeContentName): ResolvedResources {
  const op = harness().operations[name] as Read;
  const refs = op.resources(op.parse(samples()[name]));
  const resolved = Object.create(null) as Record<string, unknown>;
  for (const [slot, ref] of Object.entries(refs)) resolved[slot] = Object.freeze({ ref, projectId: P, version: 1, relation: null });
  return Object.freeze(resolved) as ResolvedResources;
}
function phase(name: KnowledgeContentName, extra: { authority?: CurrentAuthority; now?: number; signal?: AbortSignal; resources?: ResolvedResources } = {}): PhaseScope {
  const resources = extra.resources ?? resolvedFor(name);
  return {
    authority: extra.authority ?? authority(), resources, release: { resources } as unknown as ReleaseContext,
    resolver: {} as PhaseScope["resolver"], now: extra.now ?? NOW, signal: extra.signal,
    authorizePrincipal: () => { throw new Error("unused"); },
  };
}
function commitScope(name: KnowledgeContentName, extra: Parameters<typeof phase>[1] = {}): AdmittedCommitScope & { commits: number } {
  const scope: AdmittedCommitScope & { commits: number } = {
    ...phase(name, extra),
    commits: 0,
    transition: () => { throw new Error("no transitions"); },
    commit: () => { scope.commits++; },
  };
  return scope;
}
const request = (name: KnowledgeContentName, overrides: Record<string, unknown> = {}) =>
  (harness().operations[name] as Read).parse({ ...samples()[name], ...overrides });

function refusal(run: () => unknown): OperationError {
  try { run(); } catch (error) {
    expect(error).toBeInstanceOf(OperationError);
    return error as OperationError;
  }
  throw new Error("expected a refusal");
}

beforeEach(() => { projection.calls.length = 0; projection.override = null; });

// -------------------------------------------------------------------------------

describe("knowledge content: definitions", () => {
  it("defines exactly the 26 allowlisted operations, keyed by suffix, frozen", () => {
    const { operations } = harness();
    expect(Object.keys(operations)).toEqual([...knowledgeContentNames]);
    expect(Object.keys(operations)).toHaveLength(26);
    expect(Object.isFrozen(operations)).toBe(true);
    for (const name of knowledgeContentNames) {
      expect(operations[name].id).toBe(`knowledge.${name}`);
      expect(Object.isFrozen(operations[name])).toBe(true);
    }
    expect("create_thread" in operations).toBe(false);
  });

  it("makes the eleven writes admitted, retained mutations with a declared commit point and no transition", () => {
    const { operations } = harness();
    expect(knowledgeContentNames.filter(isKnowledgeContentWrite)).toEqual(WRITES);
    for (const name of knowledgeContentNames) {
      const op = operations[name];
      expect(op.excludedListeners).toEqual(["worker"]);
      if (WRITES.includes(name)) {
        const write = op as Write;
        expect(write.kind).toBe("mutation");
        expect(write.retain).toBe(true);
        expect(write.effect).toMatchObject({ mode: "admitted", commitPoint: "declared" });
        expect(write.transitions).toBeUndefined();
        expect(write.acquire).toBeUndefined();
        expect(write.secret).toBeUndefined();
        expect(typeof write.finalize).toBe("function");
      } else {
        expect(op.kind).toBe("read");
        expect("retain" in op).toBe(false);
      }
    }
  });

  it("states the requirement of section 3.8 for every operation, with same_project over every record slot", () => {
    const { operations } = harness();
    for (const name of knowledgeContentNames) expect([name, operations[name].requirement]).toEqual([name, REQUIREMENTS[name]]);
  });

  it("makes approval human-only with a fresh login, and nothing else", () => {
    const { operations } = harness();
    for (const name of knowledgeContentNames) {
      const flagged = name === "approve_memory";
      expect(operations[name].requirement.agents).toBe(flagged ? false : undefined);
      expect(operations[name].requirement.freshLogin).toBe(flagged ? true : undefined);
    }
  });

  it("registers every definition in a registry, which accepts the requirements and allowlists", () => {
    const registry = new OperationRegistry();
    for (const op of Object.values(harness().operations)) registry.register(op);
    expect(registry.ids()).toEqual([...knowledgeContentNames].map(name => `knowledge.${name}`).sort());
    expect(registry.availableOn("knowledge.memory", "worker")).toBe(false);
    for (const listener of ["api", "mcp", "unix", "offline"] as const) expect(registry.availableOn("knowledge.approve_memory", listener)).toBe(true);
  });

  it("refuses incomplete ports", () => {
    const { ports } = harness();
    for (const key of ["projectStatus", "principal", "id", "changed", "execute"] as const) {
      expect(() => createKnowledgeContentOperations({ ...ports, [key]: undefined } as unknown as KnowledgeContentPorts)).toThrow(TypeError);
    }
    expect(() => createKnowledgeContentOperations(null as unknown as KnowledgeContentPorts)).toThrow(TypeError);
  });

  it("keeps its bounds in step with the idempotency record", () => {
    expect(KNOWLEDGE_CONTENT_RETAINED_BYTES).toBe(IDEMPOTENCY_RECORD_BYTES);
    expect(KNOWLEDGE_CONTENT_RELEASED_BYTES).toBe(256 * 1024);
  });
});

describe("knowledge content: input and resources", () => {
  it("parses through the shared contract into the request of its own operation", () => {
    const { operations } = harness();
    for (const name of knowledgeContentNames) {
      const parsed = (operations[name] as Read).parse(samples()[name]);
      expect(parsed.operation).toBe(name);
      expect(parsed.input).toMatchObject({ projectId: P });
    }
  });

  it("refuses invalid input by throwing (the runner's invalid_request)", () => {
    const { operations } = harness();
    for (const name of knowledgeContentNames) {
      const op = operations[name] as Read;
      expect(() => op.parse({ ...samples()[name], unexpected: true })).toThrow();
      expect(() => op.parse({ ...samples()[name], projectId: " project-a" })).toThrow();
      expect(() => op.parse(null)).toThrow();
    }
  });

  it("names the project and each record of its own kind in the input's project", () => {
    const { operations } = harness();
    for (const name of knowledgeContentNames) {
      const op = operations[name] as Read;
      const refs = op.resources(op.parse(samples()[name]));
      const expected: Record<string, unknown> = { project: { kind: "project", id: P } };
      const record = RECORDS[name];
      if (record) expected.record = knowledgeRecordRef(P, record[0] as "memory", record[1]);
      if (name === "supersede_memory") expected.replacement = knowledgeRecordRef(P, "memory", "m2");
      expect([name, refs]).toEqual([name, expected]);
    }
  });

  it("takes the record kind of relations and history from the input", () => {
    const { operations } = harness();
    const relations = operations.relations as Read, history = operations.history as Read;
    for (const kind of ["thread", "reply", "task", "memory"]) {
      expect(relations.resources(relations.parse({ projectId: P, recordKind: kind, recordId: "x1" })).record).toEqual(knowledgeRecordRef(P, kind as "task", "x1"));
    }
    for (const kind of ["thread", "reply", "task", "memory", "relation", "project"]) {
      expect(history.resources(history.parse({ projectId: P, recordKind: kind, recordId: "x1" })).record).toEqual(knowledgeRecordRef(P, kind as "task", "x1"));
    }
  });

  it("does not name a reply that only positions the replies page", () => {
    const op = harness().operations.replies as Read;
    expect(Object.keys(op.resources(op.parse({ projectId: P, threadId: "th1", targetReplyId: "r9" })))).toEqual(["project", "record"]);
  });
});

describe("knowledge content: reads", () => {
  it("hands the parsed request to execute with the phase time and no author, and releases through the projection", () => {
    for (const name of knowledgeContentNames.filter(each => !WRITES.includes(each))) {
      projection.calls.length = 0;
      let seen: KnowledgeContentScope | undefined;
      const h = harness((_, scope) => { seen = scope; return { dto: name }; });
      const op = h.operations[name] as Read;
      const parsed = op.parse(samples()[name]);
      const scope = phase(name);
      const result = op.read(parsed, scope);
      expect(result).toEqual({ dto: name });
      expect(h.calls).toEqual([`execute:${name}`]);
      expect(seen?.now).toBe(new Date(NOW).toISOString());
      expect(seen?.actor).toBeUndefined();
      expect(refusal(() => seen!.commit({})).reason).toBe("read_committed");
      expect(refusal(() => seen!.id()).reason).toBe("read_requested_id");
      expect(op.project(result, scope.release)).toEqual({ echo: { dto: name } });
      expect(projection.calls).toEqual([{ family: MEMORY_FAMILY.includes(name) ? "memory" : "record", name, value: { dto: name }, resources: scope.resources }]);
      expect(op.publicKeys).toEqual(["echo"]);
    }
  });

  it("reads an archived project: the archived state limits writes only", () => {
    const h = harness(() => ({ items: [] }));
    h.status = "archived";
    const op = h.operations.threads as Read;
    expect(op.read(op.parse(samples().threads), phase("threads"))).toEqual({ items: [] });
    expect(h.calls).toEqual(["execute:threads"]);
  });

  it("passes the domain's refusals and the runner's exceptions unchanged", () => {
    const refused = new OperationError("not_found", "resource_not_found");
    const fault = new Error("runner fault");
    for (const thrown of [refused, fault]) {
      const op = harness(() => { throw thrown; }).operations.task as Read;
      expect(() => op.read(op.parse(samples().task), phase("task"))).toThrow(thrown);
    }
  });

  it("refuses an asynchronous or non-object answer", () => {
    const rejected = Promise.reject(new Error("late"));
    for (const [answer, reason] of [[rejected, "knowledge_not_synchronous"], [null, "invalid_knowledge_result"], [[1], "invalid_knowledge_result"],
      ["text", "invalid_knowledge_result"]] as const) {
      const op = harness(() => answer as unknown as object).operations.memory as Read;
      expect(refusal(() => op.read(op.parse(samples().memory), phase("memory")))).toMatchObject({ category: "internal", reason });
    }
  });
});

describe("knowledge content: a context's display time on MCP", () => {
  const CONTEXTS = ["task_context", "check_context_export", "export_context"] as const;
  const timeOf = (h: Harness, name: KnowledgeContentName, extra: Parameters<typeof phase>[1]) => {
    let now: string | undefined;
    h.execute = (_, scope) => { now = scope.now; return {}; };
    const op = h.operations[name] as Read;
    op.read(op.parse(samples()[name]), phase(name, extra));
    return now;
  };
  const LATER = NOW + 1500;

  it("holds the first phase's time for every phase of one MCP request", () => {
    for (const name of CONTEXTS) {
      const h = harness();
      const signal = new AbortController().signal;
      const mcp = authority(human, "mcp");
      expect(timeOf(h, name, { authority: mcp, signal, now: NOW })).toBe(new Date(NOW).toISOString());
      expect(timeOf(h, name, { authority: mcp, signal, now: LATER })).toBe(new Date(NOW).toISOString());
      // Another request (another signal) reads its own time.
      expect(timeOf(h, name, { authority: mcp, signal: new AbortController().signal, now: LATER })).toBe(new Date(LATER).toISOString());
    }
  });

  it("uses the fresh phase time on other listeners, without a signal and for every other read", () => {
    const signal = new AbortController().signal;
    for (const name of CONTEXTS) {
      for (const listener of ["api", "unix", "offline"] as const) {
        const h = harness();
        expect(timeOf(h, name, { authority: authority(human, listener), signal, now: NOW })).toBe(new Date(NOW).toISOString());
        expect(timeOf(h, name, { authority: authority(human, listener), signal, now: LATER })).toBe(new Date(LATER).toISOString());
      }
      const h = harness();
      expect(timeOf(h, name, { authority: authority(human, "mcp"), now: NOW })).toBe(new Date(NOW).toISOString());
      expect(timeOf(h, name, { authority: authority(human, "mcp"), now: LATER })).toBe(new Date(LATER).toISOString());
    }
    const h = harness();
    expect(timeOf(h, "search", { authority: authority(human, "mcp"), signal, now: NOW })).toBe(new Date(NOW).toISOString());
    expect(timeOf(h, "search", { authority: authority(human, "mcp"), signal, now: LATER })).toBe(new Date(LATER).toISOString());
  });

  it("keeps one operation's held time out of another's", () => {
    const h = harness();
    const signal = new AbortController().signal;
    const mcp = authority(human, "mcp");
    timeOf(h, "task_context", { authority: mcp, signal, now: NOW });
    expect(timeOf(h, "export_context", { authority: mcp, signal, now: LATER })).toBe(new Date(LATER).toISOString());
  });
});

describe("knowledge content: write guard rails", () => {
  /** A store double that commits its candidate and answers it, as `runKnowledgeContent` does. */
  const committing = (candidate: object = { value: { id: "new-1", revision: 1 } }): Execute => (_, scope) => { scope.commit(candidate); return structuredClone(candidate); };

  it("refuses a write to an archived project before the author, the domain and the commit point", () => {
    for (const name of WRITES) {
      const h = harness(committing());
      h.status = "archived";
      const scope = commitScope(name);
      const error = refusal(() => (h.operations[name] as Write).effect.run(request(name), scope as never));
      expect(error).toMatchObject({ category: "conflict", reason: "project_archived" });
      expect(h.calls).toEqual([`status:${P}`]);
      expect(scope.commits).toBe(0);
    }
  });

  it("treats a missing or malformed project status as a server fault", () => {
    for (const status of [null, undefined, "deleted", { status: "active" }]) {
      const h = harness(committing());
      h.status = status;
      expect(refusal(() => (h.operations.create_task as Write).effect.run(request("create_task"), commitScope("create_task") as never)))
        .toMatchObject({ category: "internal", reason: "invalid_stored_project" });
    }
    const h = harness(committing());
    h.ports.projectStatus = () => { throw new Error("read"); };
    const op = createKnowledgeContentOperations(h.ports).create_task as Write;
    expect(refusal(() => op.effect.run(request("create_task"), commitScope("create_task") as never))).toMatchObject({ category: "internal", reason: "project_read_failed" });
  });

  it("records the phase's trusted author, verified against its stored row before execute", () => {
    for (const name of WRITES) {
      let actor: unknown;
      const h = harness((req, scope) => { actor = scope.actor; return committing()(req, scope); });
      const scope = commitScope(name);
      (h.operations[name] as Write).effect.run(request(name), scope as never);
      expect(actor).toEqual({ principalId: "acc-1", authenticationMethod: "provider_session" });
      expect(h.calls.slice(0, 3)).toEqual([`status:${P}`, "principal:acc-1", `execute:${name}`]);
      expect(scope.commits).toBe(1);
    }
    let actor: unknown;
    const h = harness((req, scope) => { actor = scope.actor; return committing()(req, scope); });
    h.principalRow = { kind: "installation", status: "active" };
    (h.operations.create_task as Write).effect.run(request("create_task"), commitScope("create_task", { authority: authority({ kind: "installation" }, "api", "token") }) as never);
    expect(actor).toEqual({ principalId: "installation", authenticationMethod: "installation_token" });
  });

  it("refuses an unverified author before execute and the commit point", () => {
    for (const row of [null, { kind: "agent", status: "active" }, { kind: "human", status: "revoked" }]) {
      const h = harness(committing());
      h.principalRow = row;
      const scope = commitScope("update_memory");
      expect(refusal(() => (h.operations.update_memory as Write).effect.run(request("update_memory"), scope as never)))
        .toMatchObject({ category: "internal", reason: "author_unverified" });
      expect(h.calls).toEqual([`status:${P}`, "principal:acc-1"]);
      expect(scope.commits).toBe(0);
    }
    const h = harness(committing());
    const scope = commitScope("create_reply", { authority: authority({ kind: "operator", via: "unix" }, "api") });
    expect(refusal(() => (h.operations.create_reply as Write).effect.run(request("create_reply"), scope as never)))
      .toMatchObject({ category: "internal", reason: "author_unavailable" });
    expect(h.calls).toEqual([`status:${P}`]);
  });

  it("hands out validated new IDs only through the port", () => {
    const h = harness((_, scope) => { const id = scope.id(); const candidate = { value: { id } }; scope.commit(candidate); return candidate; });
    expect((h.operations.create_task as Write).effect.run(request("create_task"), commitScope("create_task") as never)).toEqual({ value: { id: "new-1" } });
    for (const bad of ["", " x", "a/b", 7, null, "x".repeat(161)]) {
      h.nextId = () => bad;
      const scope = commitScope("create_task");
      expect(refusal(() => (h.operations.create_task as Write).effect.run(request("create_task"), scope as never))).toMatchObject({ reason: "record_id_failed" });
      expect(scope.commits).toBe(0);
    }
  });

  it("passes the domain's refusals and the runner's exceptions unchanged", () => {
    const conflict = new OperationError("conflict", "revision_conflict");
    const fault = new Error("fault");
    for (const thrown of [conflict, fault]) {
      const h = harness(() => { throw thrown; });
      const scope = commitScope("update_task");
      expect(() => (h.operations.update_task as Write).effect.run(request("update_task"), scope as never)).toThrow(thrown);
      expect(scope.commits).toBe(0);
    }
    // A throw from the store after the commit point is the runner's unknown outcome: it passes unchanged too.
    const h = harness((_, scope) => { scope.commit({ value: {} }); throw fault; });
    const scope = commitScope("update_task");
    expect(() => (h.operations.update_task as Write).effect.run(request("update_task"), scope as never)).toThrow(fault);
    expect(scope.commits).toBe(1);
  });

  it("notifies once after a fresh success, naming the writing operation", () => {
    for (const name of WRITES) {
      const h = harness();
      const op = h.operations[name] as Write;
      op.finalize!(request(name), { ok: false, error: new Error("x") }, { resources: resolvedFor(name) });
      expect(h.changed).toEqual([]);
      op.finalize!(request(name), { ok: true, value: {} }, { resources: resolvedFor(name) });
      expect(h.changed).toEqual([P]);
      expect(h.notifiedBy).toEqual([`knowledge.${name}`]);
    }
    // Reads have no finalize: they never notify.
    for (const name of knowledgeContentNames.filter(name => !isKnowledgeContentWrite(name))) expect(harness().operations[name], name).not.toHaveProperty("finalize");
  });
});

describe("knowledge content: the candidate before the commit point", () => {
  const run = (h: Harness, name: KnowledgeContentName, scope = commitScope(name)) => (h.operations[name] as Write).effect.run(request(name), scope as never);

  it("projects the strict copy of the candidate with the phase's resources, commits once and returns the store's equal answer", () => {
    const candidate = { value: { id: "new-1", title: "T", nested: { b: 1, a: [1, 2] } } };
    const h = harness((_, scope) => { scope.commit(candidate); return { value: { nested: { a: [1, 2], b: 1 }, title: "T", id: "new-1" } }; });
    const scope = commitScope("create_task");
    expect(run(h, "create_task", scope)).toEqual(candidate);
    expect(scope.commits).toBe(1);
    expect(projection.calls).toEqual([{ family: "record", name: "create_task", value: candidate, resources: scope.resources }]);
    expect(projection.calls[0]!.value).not.toBe(candidate);
  });

  it("routes memory writes to the memory projection", () => {
    const h = harness((_, scope) => { scope.commit({ value: {} }); return { value: {} }; });
    run(h, "approve_memory");
    expect(projection.calls.map(call => call.family)).toEqual(["memory"]);
  });

  it("refuses a candidate the projection rejects, or one with an unlisted field, before the commit point", () => {
    for (const override of [() => { throw new TypeError("not a task"); }, () => ({ echo: 1, extra: 2 })]) {
      projection.override = override;
      const h = harness((_, scope) => { scope.commit({ value: {} }); return { value: {} }; });
      const scope = commitScope("update_task");
      expect(() => run(h, "update_task", scope)).toThrow();
      expect(scope.commits).toBe(0);
    }
  });

  it("refuses a candidate outside the release domain before the commit point", () => {
    for (const candidate of [{ value: new Date(0) }, { value: undefined }, { value: Number.NaN }, [], null, { toJSON: () => ({}) }]) {
      const h = harness((_, scope) => { scope.commit(candidate as object); return {}; });
      const scope = commitScope("create_reply");
      expect(refusal(() => run(h, "create_reply", scope))).toMatchObject({ category: "internal", reason: "invalid_knowledge_candidate" });
      expect(scope.commits).toBe(0);
    }
  });

  it("refuses with payload_too_large when the candidate and resources exceed the retained bound, nothing started", () => {
    const resources = resolvedFor("update_task");
    const resourceBytes = Buffer.byteLength(JSON.stringify(JSON.parse(JSON.stringify(resources))), "utf8");
    const envelope = Buffer.byteLength(JSON.stringify({ value: "" }), "utf8");
    const fits = { value: "x".repeat(KNOWLEDGE_CONTENT_RETAINED_BYTES - resourceBytes - envelope) };
    const over = { value: "x".repeat(KNOWLEDGE_CONTENT_RETAINED_BYTES - resourceBytes - envelope + 1) };
    // The projection releases a small summary, so only the retained bound applies.
    projection.override = () => ({ echo: 1 });
    const fitting = harness((_, scope) => { scope.commit(fits); return fits; });
    const at = commitScope("update_task", { resources });
    expect(run(fitting, "update_task", at)).toEqual(fits);
    expect(at.commits).toBe(1);
    const oversized = harness((_, scope) => { scope.commit(over); return over; });
    const scope = commitScope("update_task", { resources });
    expect(refusal(() => run(oversized, "update_task", scope))).toMatchObject({ category: "payload_too_large", reason: "result_too_large" });
    expect(scope.commits).toBe(0);
  });

  it("counts escaped characters as stored", () => {
    const candidate = { value: "\u0001".repeat(Math.ceil(KNOWLEDGE_CONTENT_RETAINED_BYTES / 6) + 1) };
    projection.override = () => ({ echo: 1 });
    const h = harness((_, scope) => { scope.commit(candidate); return candidate; });
    const scope = commitScope("create_reply");
    expect(refusal(() => run(h, "create_reply", scope))).toMatchObject({ category: "payload_too_large", reason: "result_too_large" });
    expect(scope.commits).toBe(0);
  });

  it("refuses with payload_too_large when the released result exceeds the response bound, nothing started", () => {
    projection.override = () => ({ echo: "y".repeat(KNOWLEDGE_CONTENT_RELEASED_BYTES) });
    const h = harness((_, scope) => { scope.commit({ value: 1 }); return { value: 1 }; });
    const scope = commitScope("create_task");
    expect(refusal(() => run(h, "create_task", scope))).toMatchObject({ category: "payload_too_large", reason: "response_too_large" });
    expect(scope.commits).toBe(0);
  });

  it("refuses a second commit, a write without one and an answer that differs from the candidate", () => {
    const twice = harness((_, scope) => { scope.commit({ value: 1 }); scope.commit({ value: 1 }); return { value: 1 }; });
    const once = commitScope("create_task");
    expect(refusal(() => run(twice, "create_task", once))).toMatchObject({ category: "internal", reason: "commit_repeated" });
    expect(once.commits).toBe(1);

    const none = harness(() => ({ value: 1 }));
    expect(refusal(() => run(none, "create_task"))).toMatchObject({ category: "internal", reason: "commit_point_not_declared" });

    for (const answer of [{ value: 2 }, { value: 1, replayed: false }, {}]) {
      const differs = harness((_, scope) => { scope.commit({ value: 1 }); return answer; });
      const scope = commitScope("create_task");
      expect(refusal(() => run(differs, "create_task", scope))).toMatchObject({ category: "internal", reason: "knowledge_result_mismatch" });
      expect(scope.commits).toBe(1);
    }
    const unserializable = harness((_, scope) => { scope.commit({ value: 1 }); return { value: new Date(0) }; });
    expect(refusal(() => run(unserializable, "create_task"))).toMatchObject({ category: "internal", reason: "invalid_knowledge_result" });
  });

  it("refuses an asynchronous store answer", () => {
    const h = harness((_, scope) => { scope.commit({ value: 1 }); return Promise.resolve({ value: 1 }); });
    expect(refusal(() => run(h, "create_task"))).toMatchObject({ category: "internal", reason: "knowledge_not_synchronous" });
  });

  it("releases a write's result through the same projection as its candidate", () => {
    const op = harness().operations.update_task_state as Write;
    const resources = resolvedFor("update_task_state");
    expect(op.project({ value: { task: 1 } }, { resources } as unknown as ReleaseContext)).toEqual({ echo: { value: { task: 1 } } });
    expect(projection.calls).toEqual([{ family: "record", name: "update_task_state", value: { value: { task: 1 } }, resources }]);
  });
});

describe("knowledge content: the released-result check of the operator CLI", () => {
  /** The projection reproduces its input: the check then accepts exactly what passes the allowlist and equality. */
  const identity = () => { projection.override = (_, value) => value as Record<string, unknown>; };

  it("accepts the released result of every operation, projected over its slots resolved in the input's project", () => {
    identity();
    for (const name of knowledgeContentNames) {
      projection.calls.length = 0;
      expect(isReleasedKnowledgeContentResult(name, samples()[name], { echo: { name } }), name).toBe(true);
      expect(projection.calls, name).toHaveLength(1);
      const [call] = projection.calls;
      expect(call!.family, name).toBe(MEMORY_FAMILY.includes(name) ? "memory" : "record");
      // The same slots the definition names, each resolved in the input's project, nothing else.
      const op = harness().operations[name] as Read;
      const refs = op.resources(op.parse(samples()[name]));
      const resources = call!.resources as ResolvedResources;
      expect(Object.keys(resources).sort(), name).toEqual(Object.keys(refs).sort());
      for (const [slot, ref] of Object.entries(refs)) expect(resources[slot], `${name}.${slot}`).toMatchObject({ ref, projectId: P, relation: null });
      expect(Object.isFrozen(resources)).toBe(true);
    }
  });

  it("resolves the slots in the request's project and record, so an answer about another is the projection's to refuse", () => {
    identity();
    expect(isReleasedKnowledgeContentResult("supersede_memory", { ...samples().supersede_memory, projectId: "project-b", memoryId: "m9" }, { echo: 1 })).toBe(true);
    const resources = projection.calls[0]!.resources as ResolvedResources;
    expect(resources.project).toMatchObject({ ref: { kind: "project", id: "project-b" }, projectId: "project-b" });
    expect(resources.record).toMatchObject({ ref: knowledgeRecordRef("project-b" as ProjectId, "memory", "m9"), projectId: "project-b" });
    expect(resources.replacement).toMatchObject({ ref: knowledgeRecordRef("project-b" as ProjectId, "memory", "m2"), projectId: "project-b" });
    // The record of `relations` and `history` is of the input's own kind.
    projection.calls.length = 0;
    expect(isReleasedKnowledgeContentResult("relations", { projectId: P, recordId: "t7", recordKind: "task" }, { echo: 1 })).toBe(true);
    expect((projection.calls[0]!.resources as ResolvedResources).record!.ref).toEqual(knowledgeRecordRef(P as ProjectId, "task", "t7"));
    // A projection that refuses the answer for these resources is a refusal here, never a throw.
    projection.override = () => { throw new OperationError("internal", "invalid_projection"); };
    expect(isReleasedKnowledgeContentResult("memory", samples().memory, { echo: 1 })).toBe(false);
  });

  it("refuses an input the operation's parse refuses, before any projection", () => {
    identity();
    const refused: Array<[KnowledgeContentName, unknown]> = [
      ["create_task", { ...samples().create_task, idempotencyKey: "k" }],
      ["task", { ...samples().task, unknown: 1 }],
      ["task", { taskId: "t1" }],
      ["task", { ...samples().task, projectId: " project-a" }],
      ["relations", { ...samples().relations, recordKind: "attachment" }],
      ["memories", null],
      ["memories", [samples().memories]],
    ];
    for (const [name, input] of refused) expect(isReleasedKnowledgeContentResult(name, input, { echo: 1 }), JSON.stringify(input)).toBe(false);
    expect(projection.calls).toEqual([]);
  });

  it("refuses names outside the 26 without projecting", () => {
    identity();
    for (const name of ["create_thread", "attachments", "archive_project", "project", "constructor", "__proto__", "hasOwnProperty", "", 1, null]) {
      expect(isReleasedKnowledgeContentResult(name as KnowledgeContentName, { projectId: P }, { echo: 1 }), String(name)).toBe(false);
    }
    expect(projection.calls).toEqual([]);
  });

  it("refuses a value the projection changes, a field outside the allowlist and a value outside the release domain", () => {
    projection.override = (_, value) => ({ echo: (value as { echo: unknown }).echo === "tampered" ? "projected" : (value as { echo: unknown }).echo });
    expect(isReleasedKnowledgeContentResult("task", samples().task, { echo: "kept" })).toBe(true);
    expect(isReleasedKnowledgeContentResult("task", samples().task, { echo: "tampered" })).toBe(false);
    identity();
    expect(isReleasedKnowledgeContentResult("task", samples().task, { echo: 1, extra: 2 })).toBe(false);
    for (const value of [{ echo: new Date(0) }, { echo: () => 1 }, null, "text", [{ echo: 1 }]]) {
      expect(isReleasedKnowledgeContentResult("task", samples().task, value), String(value)).toBe(false);
    }
    // Key order does not matter: the comparison is canonical.
    projection.override = () => ({ echo: { b: 2, a: 1 } });
    expect(isReleasedKnowledgeContentResult("task", samples().task, { echo: { a: 1, b: 2 } })).toBe(true);
  });

  it("calls no port: the check needs no definition, store or authority", () => {
    identity();
    const h = harness();
    for (const name of knowledgeContentNames) isReleasedKnowledgeContentResult(name, samples()[name], { echo: 1 });
    expect(h.calls).toEqual([]);
  });
});

/**
 * Production files (no test or fixture) under `root` whose text names the
 * definitions' constructor, relative to `root` with `/` separators. Build and
 * dependency trees are skipped.
 */
function constructors(root: string): string[] {
  const found: string[] = [];
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) { if (entry.name !== "node_modules") walk(path); continue; }
      if (!/\.(ts|tsx|mjs|js)$/.test(entry.name) || /\.test\.|fixture/.test(entry.name)) continue;
      if (readFileSync(path, "utf8").includes("createKnowledgeContentOperations")) found.push(relative(root, path).split(sep).join("/"));
    }
  };
  walk(root);
  return found.sort();
}

describe("knowledge content: one production construction", () => {
  const temporary: string[] = [];
  afterEach(() => { for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true }); });

  it("is constructed by the composition alone, besides its own module and the public index", () => {
    const root = join(import.meta.dirname, "..", "..", "..");
    expect(constructors(root)).toEqual([
      "server/bootstrap/operations-runtime.ts", "server/modules/operations/index.ts", "server/modules/operations/knowledge-content.ts",
    ]);
  });

  it("would catch a second production construction and ignore tests and fixtures", () => {
    const root = mkdtempSync(join(tmpdir(), "knowledge-content-constructors-")); temporary.push(root);
    const write = (path: string, text: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
    const call = "createKnowledgeContentOperations(ports);\n";
    write("server/bootstrap/operations-runtime.ts", call);
    write("server/modules/operations/knowledge-content-sqlite.test.ts", call);
    write("server/modules/operations/knowledge-writes-fixture.ts", call);
    write("server/modules/operations/node_modules/copy.ts", call);
    expect(constructors(root)).toEqual(["server/bootstrap/operations-runtime.ts"]);
    for (const extra of ["server/http-server.ts", "server/transports/operations-mcp.ts", "cli/index.ts", "server/bootstrap/offline-operations-runtime.ts"]) {
      write(extra, call);
      expect(constructors(root), extra).toContain(extra);
      rmSync(join(root, extra));
    }
    expect(constructors(root)).toEqual(["server/bootstrap/operations-runtime.ts"]);
  });
});

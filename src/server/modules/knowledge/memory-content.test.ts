import { describe, expect, it, vi } from "vitest";

import { knowledgeMarkdownId } from "@/shared/contracts/knowledge-markdown";
import type { KnowledgeExport, KnowledgeMemory, KnowledgeSearchHit, KnowledgeSource, KnowledgeTaskContext } from "@/shared/contracts/knowledge-memory";
import { OPERATOR_PRINCIPAL_ID } from "@/shared/contracts/operator-provenance";
import type { KnowledgeMutationContext, KnowledgeReply, KnowledgeStore, KnowledgeTask, KnowledgeThread } from "./contracts";
import { KnowledgeError } from "./knowledge-error";
import * as memoryModule from "./knowledge-memory-service";

const { runMemoryContent } = memoryModule;

const NOW = "2026-12-20T10:00:00.000Z";
const LATER = "2026-12-20T11:00:00.000Z";
const PROJECT = "project-1";
const OTHER = "project-2";
const ARCHIVED = "project-archived";

type Actor = { principalId: string; authenticationMethod: string };
const agent: Actor = { principalId: "agent-1", authenticationMethod: "agent_token" };
const human: Actor = { principalId: "account-1", authenticationMethod: "provider_session" };
const operator: Actor = { principalId: OPERATOR_PRINCIPAL_ID, authenticationMethod: "local_socket" };

const memory = (id: string, projectId = PROJECT, overrides: Partial<KnowledgeMemory> = {}): KnowledgeMemory => ({
  id, projectId, title: "Memory", body: "Fact", category: "note", tags: [], legacyId: null,
  sources: [{ kind: "external", label: "Doc", url: "https://example.com/doc" }], status: "active", supersededBy: null, approval: null,
  revision: 1, createdBy: "seed", createdAt: NOW, updatedAt: NOW, ...overrides,
});
const thread = (id: string, projectId = PROJECT): KnowledgeThread => ({ id, projectId, title: "Thread", body: "Body", revision: 1, createdBy: "seed", createdAt: NOW, updatedAt: NOW });
const reply = (id: string, projectId = PROJECT): KnowledgeReply => ({ id, projectId, threadId: "thread-1", body: "Reply", revision: 1, createdBy: "seed", createdAt: NOW, updatedAt: NOW });
const task = (id: string, projectId = PROJECT): KnowledgeTask => ({ id, projectId, title: "Task", description: "Scope of the task", status: "open", priority: "next", revision: 2, createdBy: "seed", createdAt: NOW, updatedAt: NOW });

/** An in-memory store over the methods the memory paths use; every lookup is scoped by project like SQLite's. */
function fixture() {
  const events: string[] = [];
  const projects = new Map([[PROJECT, "active"], [OTHER, "active"], [ARCHIVED, "archived"]] as const);
  const memories = new Map<string, KnowledgeMemory>();
  const threads = new Map<string, KnowledgeThread>();
  const replies = new Map<string, KnowledgeReply>();
  const tasks = new Map<string, KnowledgeTask>();
  const key = (projectId: string, id: string) => `${projectId}\u0000${id}`;
  const put = <T extends { id: string; projectId: string }>(map: Map<string, T>, value: T) => map.set(key(value.projectId, value.id), value);
  for (const value of [memory("memory-1"), memory("memory-2"), memory("memory-archived", PROJECT, { status: "archived" }),
    memory("memory-superseded", PROJECT, { status: "superseded", supersededBy: { id: "memory-2", revision: 1 } }),
    memory("memory-foreign", OTHER), memory("memory-task", PROJECT, { category: "decision", sources: [{ kind: "task", id: "task-1", revision: 2 }], approval: { revision: 1, principalId: "account-1", approvedAt: NOW } })]) put(memories, value);
  put(threads, thread("thread-1")); put(threads, thread("thread-foreign", OTHER));
  put(replies, reply("reply-1"));
  put(tasks, task("task-1")); put(tasks, task("task-foreign", OTHER));
  const saves: Array<{ memory: KnowledgeMemory; expectedRevision: number | null; operation: string; context: KnowledgeMutationContext }> = [];
  const searches: unknown[][] = [];
  const hit: KnowledgeSearchHit = { id: "memory-1", projectId: PROJECT, kind: "memory", title: "Memory", excerpt: "Fact", revision: 1, status: "active", updatedAt: NOW, threadId: null };
  const store = {
    getKnowledgeProject: (id: string) => projects.has(id as never) ? { id, name: id, status: projects.get(id as never)!, revision: 1, createdAt: NOW, updatedAt: NOW } : null,
    getMemory: (projectId: string, id: string) => memories.get(key(projectId, id)) ?? null,
    getThread: (projectId: string, id: string) => threads.get(key(projectId, id)) ?? null,
    getReply: (projectId: string, id: string) => replies.get(key(projectId, id)) ?? null,
    getTask: (projectId: string, id: string) => tasks.get(key(projectId, id)) ?? null,
    taskChangedOnlyByState: () => false,
    findIdempotentResult: vi.fn(() => null),
    listMemories: (projectId: string, limit: number, offset: number, _query: string, includeInactive: boolean, taskId?: string) => {
      const items = [...memories.values()].filter(value => value.projectId === projectId && (includeInactive || value.status === "active")
        && (!taskId || value.sources.some(source => source.kind === "task" && source.id === taskId)));
      return { items: items.slice(offset, offset + limit), nextOffset: items.length > offset + limit ? offset + limit : null };
    },
    listSupersededPredecessors: (projectId: string, replacementId: string, limit: number) => {
      const items = [...memories.values()].filter(value => value.projectId === projectId && value.status === "superseded" && value.supersededBy?.id === replacementId);
      return { items: items.slice(0, limit), nextOffset: items.length > limit ? limit : null };
    },
    listRelations: () => ({ items: [], nextOffset: null }),
    searchKnowledge: (...args: unknown[]) => { searches.push(args); return { items: [hit], nextOffset: null }; },
    saveMemory: vi.fn((value: KnowledgeMemory, expectedRevision: number | null, operation: string, context: KnowledgeMutationContext) => {
      events.push("save");
      saves.push({ memory: structuredClone(value), expectedRevision, operation, context });
      const { reading: _reading, ...stored } = value;
      void _reading;
      put(memories, stored);
      return { value: stored, replayed: false };
    }),
  };
  const ids = ["memory-new", "memory-new-2"];
  const commits: object[] = [];
  const scope = {
    now: LATER,
    id: vi.fn(() => ids.shift()!),
    actor: agent as unknown,
    commit: vi.fn((candidate: object) => { events.push("commit"); commits.push(structuredClone(candidate)); }),
  };
  const run = (operation: string, input: object) => runMemoryContent(store as unknown as KnowledgeStore, { operation, input } as never, scope as never);
  return { store, scope, run, events, saves, commits, searches, memories, tasks, put, hit };
}

const external: KnowledgeSource = { kind: "external", label: "Doc", url: "https://example.com/doc" };
const created = { projectId: PROJECT, title: "Title", body: "Body", category: "note", tags: ["a", "a", "b"], legacyId: null, sources: [external] } as const;
const change = (memoryId: string, expectedRevision = 1) => ({ projectId: PROJECT, memoryId, expectedRevision });

function failure(call: () => unknown): unknown {
  try { call(); } catch (error) { return error; }
  throw new Error("Expected a failure.");
}
function refused(f: ReturnType<typeof fixture>, call: () => unknown) {
  const error = failure(call);
  expect(f.scope.commit).not.toHaveBeenCalled();
  expect(f.store.saveMemory).not.toHaveBeenCalled();
  return error;
}
const knowledgeError = (code: string, message?: string) => expect.objectContaining({ name: "KnowledgeError", code, ...(message ? { message } : {}) });

describe("runMemoryContent writes", () => {
  it("commits the complete candidate before the store and returns the stored value without a replay flag", () => {
    const f = fixture();
    const result = f.run("create_memory", created) as { value: KnowledgeMemory };
    expect(f.events).toEqual(["commit", "save"]);
    expect(f.commits).toEqual([{ value: result.value }]);
    expect(Object.keys(result)).toEqual(["value"]);
    expect(result.value).toEqual({ id: "memory-new", projectId: PROJECT, title: "Title", body: "Body", category: "note", tags: ["a", "b"], legacyId: null,
      sources: [external], status: "active", approval: null, supersededBy: null, revision: 1, createdBy: "agent-1", createdAt: LATER, updatedAt: LATER });
    expect(f.saves).toEqual([{ memory: result.value, expectedRevision: null, operation: "create_memory",
      context: { via: "operations", projectId: PROJECT, actor: { principalId: "agent-1", authenticationMethod: "agent_token" } } }]);
    expect(f.saves[0]!.context).not.toHaveProperty("idempotencyKey");
    expect(f.store.findIdempotentResult).not.toHaveBeenCalled();
  });

  it("records the reserved operator author verbatim and uses scope.now for every timestamp", () => {
    const f = fixture();
    f.scope.actor = operator;
    const value = (f.run("create_memory", created) as { value: KnowledgeMemory }).value;
    expect(value).toMatchObject({ createdBy: OPERATOR_PRINCIPAL_ID, createdAt: LATER, updatedAt: LATER });
    expect(f.saves[0]!.context).toEqual({ via: "operations", projectId: PROJECT, actor: operator });
  });

  it("takes approval provenance only from the trusted actor", () => {
    const f = fixture();
    f.scope.actor = human;
    const value = (f.run("approve_memory", change("memory-1")) as { value: KnowledgeMemory }).value;
    expect(value).toMatchObject({ revision: 2, updatedAt: LATER, approval: { revision: 2, principalId: "account-1", approvedAt: LATER } });
    expect(f.commits).toEqual([{ value }]);
    // Input cannot carry approval or authorship: the strict schema refuses them before the commit.
    for (const extra of [{ approval: { revision: 2, principalId: "someone", approvedAt: NOW } }, { principalId: "someone" }, { createdBy: "someone" }]) {
      const g = fixture();
      expect(refused(g, () => g.run("approve_memory", { ...change("memory-1"), ...extra }))).toEqual(knowledgeError("invalid_request"));
    }
  });

  it("updates, archives, restores and supersedes with legacy semantics", () => {
    const f = fixture();
    const updated = (f.run("update_memory", { ...change("memory-1"), title: "New", body: "New body", category: "decision", tags: ["x", "x"], legacyId: "L-1",
      sources: [{ kind: "thread", id: "thread-1", revision: 1 }, { kind: "reply", id: "reply-1", revision: 1 }] }) as { value: KnowledgeMemory }).value;
    expect(updated).toMatchObject({ id: "memory-1", title: "New", tags: ["x"], legacyId: "L-1", revision: 2, approval: null, createdBy: "seed" });
    expect((f.run("archive_memory", change("memory-1", 2)) as { value: KnowledgeMemory }).value.status).toBe("archived");
    expect((f.run("restore_memory", change("memory-1", 3)) as { value: KnowledgeMemory }).value.status).toBe("active");
    const superseded = (f.run("supersede_memory", { ...change("memory-task"), replacementId: "memory-2", replacementRevision: 1 }) as { value: KnowledgeMemory }).value;
    // Supersession keeps the previous approval and links the replacement.
    expect(superseded).toMatchObject({ status: "superseded", supersededBy: { id: "memory-2", revision: 1 }, approval: { revision: 1, principalId: "account-1", approvedAt: NOW } });
    expect(f.saves.map(save => [save.operation, save.expectedRevision])).toEqual([["update_memory", 1], ["archive_memory", 2], ["restore_memory", 3], ["supersede_memory", 1]]);
    expect(f.commits).toEqual(f.saves.map(save => ({ value: save.memory })));
  });

  it("requires a well-formed trusted actor before the commit point", () => {
    for (const actor of [undefined, null, {}, { principalId: "", authenticationMethod: "agent_token" }, { principalId: "agent-1", authenticationMethod: "password" },
      { principalId: "agent-1", authenticationMethod: "local_socket" }, { principalId: OPERATOR_PRINCIPAL_ID, authenticationMethod: "agent_token" }]) {
      const f = fixture();
      f.scope.actor = actor;
      expect(refused(f, () => f.run("create_memory", created))).toBeInstanceOf(TypeError);
      expect(f.scope.id).not.toHaveBeenCalled();
    }
    // Reads need no actor.
    const f = fixture();
    f.scope.actor = undefined;
    expect(f.run("memory", { projectId: PROJECT, memoryId: "memory-1" })).toMatchObject({ id: "memory-1" });
  });

  it("refuses a legacy idempotency key, unknown operations and inputs over the legacy limits", () => {
    const f = fixture();
    expect(refused(f, () => f.run("create_memory", { ...created, idempotencyKey: "key-1" }))).toEqual(knowledgeError("invalid_request"));
    expect(refused(f, () => f.run("create_thread", created))).toEqual(knowledgeError("invalid_request"));
    expect(refused(f, () => f.run("toString", {}))).toEqual(knowledgeError("invalid_request"));
    const tooMany = (count: number) => Array.from({ length: count }, (_, index) => ({ ...external, label: `Doc ${index}` }));
    for (const input of [{ ...created, title: "t".repeat(201) }, { ...created, body: " " }, { ...created, body: "b".repeat(65537) },
      { ...created, tags: Array.from({ length: 21 }, (_, index) => `tag-${index}`) }, { ...created, sources: [] }, { ...created, sources: tooMany(21) },
      { ...created, category: "fact" }, { ...created, sources: [{ kind: "thread", id: "thread-1", revision: 0 }] }, { ...created, projectId: "p".repeat(161) }]) {
      expect(refused(f, () => f.run("create_memory", input))).toEqual(knowledgeError("invalid_request"));
    }
    expect(refused(f, () => f.run("memories", { projectId: PROJECT, limit: 101 }))).toEqual(knowledgeError("invalid_request"));
    // The limits themselves are accepted.
    const at = fixture();
    expect(() => at.run("create_memory", { ...created, title: "t".repeat(200), body: "b".repeat(65536), tags: Array.from({ length: 20 }, (_, index) => `tag-${index}`), sources: tooMany(20) })).not.toThrow();
    expect(at.events).toEqual(["commit", "save"]);
  });

  it("refuses an archived or missing project before the commit", () => {
    const f = fixture();
    expect(refused(f, () => f.run("create_memory", { ...created, projectId: ARCHIVED }))).toEqual(knowledgeError("invalid_request", "Restore the project before changing memory."));
    expect(refused(f, () => f.run("create_memory", { ...created, projectId: "project-missing" }))).toEqual(knowledgeError("invalid_request", "Restore the project before changing memory."));
  });

  it("treats a record of another project exactly like a missing one", () => {
    const same = (operation: string, foreign: object, missing: object) => {
      const f = fixture();
      const a = refused(f, () => f.run(operation, foreign));
      const b = refused(f, () => f.run(operation, missing));
      expect(a).toBeInstanceOf(KnowledgeError);
      expect({ ...(a as KnowledgeError), message: (a as Error).message }).toEqual({ ...(b as KnowledgeError), message: (b as Error).message });
      return a;
    };
    // The target memory.
    for (const operation of ["approve_memory", "archive_memory", "restore_memory"]) {
      expect(same(operation, change("memory-foreign"), change("memory-none"))).toEqual(knowledgeError("not_found", "Memory not found."));
    }
    // Every cited source kind on create, update and approve.
    for (const [foreign, missing] of [[{ kind: "thread", id: "thread-foreign", revision: 1 }, { kind: "thread", id: "thread-none", revision: 1 }],
      [{ kind: "task", id: "task-foreign", revision: 2 }, { kind: "task", id: "task-none", revision: 2 }],
      [{ kind: "memory", id: "memory-foreign", revision: 1 }, { kind: "memory", id: "memory-none", revision: 1 }],
      [{ kind: "reply", id: "reply-foreign", revision: 1 }, { kind: "reply", id: "reply-none", revision: 1 }]] as const) {
      const sources = (source: object) => [external, source];
      expect(same("create_memory", { ...created, sources: sources(foreign) }, { ...created, sources: sources(missing) })).toEqual(knowledgeError("not_found", "Source not found in this project."));
      const update = { ...change("memory-1"), title: "T", body: "B", category: "note", tags: [], legacyId: null };
      expect(same("update_memory", { ...update, sources: sources(foreign) }, { ...update, sources: sources(missing) })).toEqual(knowledgeError("not_found", "Source not found in this project."));
    }
    // The replacement.
    const supersede = (replacementId: string) => ({ ...change("memory-1"), replacementId, replacementRevision: 1 });
    expect(same("supersede_memory", supersede("memory-foreign"), supersede("memory-none"))).toEqual(knowledgeError("not_found", "Memory not found."));
    // Reads too.
    const read = fixture();
    expect(failure(() => read.run("memory", { projectId: PROJECT, memoryId: "memory-foreign" }))).toEqual(knowledgeError("not_found", "Memory not found."));
    expect(failure(() => read.run("task_context", { projectId: PROJECT, taskId: "task-foreign" }))).toEqual(knowledgeError("not_found", "Task not found."));
  });

  it("refuses revision conflicts, immutable or inactive targets and self-citation before the commit", () => {
    const f = fixture();
    expect(refused(f, () => f.run("update_memory", { ...change("memory-1", 3), title: "T", body: "B", category: "note", tags: [], legacyId: null, sources: [external] })))
      .toEqual(expect.objectContaining({ code: "revision_conflict", currentRevision: 1 }));
    expect(refused(f, () => f.run("supersede_memory", { ...change("memory-1"), replacementId: "memory-2", replacementRevision: 4 })))
      .toEqual(expect.objectContaining({ code: "revision_conflict", message: "Replacement revision changed.", currentRevision: 1 }));
    expect(refused(f, () => f.run("create_memory", { ...created, sources: [{ kind: "thread", id: "thread-1", revision: 2 }] })))
      .toEqual(expect.objectContaining({ code: "revision_conflict", message: "Source revision changed.", currentRevision: 1 }));
    expect(refused(f, () => f.run("archive_memory", change("memory-superseded")))).toEqual(knowledgeError("invalid_request", "Superseded memory is immutable; open its replacement."));
    expect(refused(f, () => f.run("approve_memory", change("memory-archived")))).toEqual(knowledgeError("invalid_request", "Restore archived memory first."));
    expect(refused(f, () => f.run("restore_memory", change("memory-1")))).toEqual(knowledgeError("invalid_request", "Memory is not archived."));
    expect(refused(f, () => f.run("supersede_memory", { ...change("memory-1"), replacementId: "memory-1", replacementRevision: 1 }))).toEqual(knowledgeError("invalid_request", "Choose a different active replacement."));
    expect(refused(f, () => f.run("supersede_memory", { ...change("memory-1"), replacementId: "memory-archived", replacementRevision: 1 }))).toEqual(knowledgeError("invalid_request", "Choose a different active replacement."));
    expect(refused(f, () => f.run("update_memory", { ...change("memory-1"), title: "T", body: "B", category: "note", tags: [], legacyId: null, sources: [{ kind: "memory", id: "memory-1", revision: 1 }] })))
      .toEqual(knowledgeError("invalid_request", "Memory cannot cite itself."));
  });

  it("uses record IDs exactly as the contract parsed them and normalizes the phase clock", () => {
    const f = fixture();
    expect(refused(f, () => f.run("approve_memory", change(" memory-1")))).toEqual(knowledgeError("not_found", "Memory not found."));
    expect(failure(() => f.run("memory", { projectId: PROJECT, memoryId: "memory-1 " }))).toEqual(knowledgeError("not_found", "Memory not found."));
    f.scope.now = "2026-12-20T12:00:00+01:00";
    const value = (f.run("create_memory", created) as { value: KnowledgeMemory }).value;
    expect(value).toMatchObject({ createdAt: LATER, updatedAt: LATER });
  });

  it("refuses an unusable clock or record ID before the commit and stores nothing when the commit fails", () => {
    for (const id of ["", " padded", "-leading", "has space", "x".repeat(161), 7]) {
      const f = fixture();
      f.scope.id.mockImplementation(() => id as never);
      expect(refused(f, () => f.run("create_memory", created))).toBeInstanceOf(TypeError);
    }
    const clock = fixture();
    clock.scope.now = "not a time";
    expect(refused(clock, () => clock.run("create_memory", created))).toBeInstanceOf(TypeError);
    const f = fixture();
    const failed = new Error("commit failed");
    f.scope.commit.mockImplementation(() => { throw failed; });
    expect(failure(() => f.run("create_memory", created))).toBe(failed);
    expect(f.store.saveMemory).not.toHaveBeenCalled();
  });
});

describe("runMemoryContent reads", () => {
  const reads: Array<[string, object]> = [
    ["memory", { projectId: PROJECT, memoryId: "memory-1" }],
    ["memories", { projectId: PROJECT, limit: 2, offset: 1, includeInactive: true }],
    ["search", { projectId: PROJECT, query: "fact", kind: "memory", limit: 5 }],
    ["task_context", { projectId: PROJECT, taskId: "task-1", includeSuperseded: true }],
    ["export_context", { projectId: PROJECT, taskId: "task-1", format: "markdown" }],
    ["export_context", { projectId: PROJECT, taskId: "task-1", format: "json" }],
  ];

  it("returns the legacy DTOs with scope.now as generatedAt and never commits", () => {
    // The legacy memory service (retired in D3-2b) returned these same DTOs from the same reads.
    const summary = (value: KnowledgeMemory) => { const { body: _body, sources: _sources, ...rest } = value; void _body; void _sources; return rest; };
    const expected: Record<string, (f: ReturnType<typeof fixture>, input: object) => void> = {
      memory: (f, input) => expect(f.run("memory", input)).toEqual(memory("memory-1")),
      memories: (f, input) => expect(f.run("memories", input)).toEqual({ items: [summary(memory("memory-2")), summary(memory("memory-archived", PROJECT, { status: "archived" }))], nextOffset: 3 }),
      search: (f, input) => {
        expect(f.run("search", input)).toEqual({ items: [f.hit], nextOffset: null });
        expect(f.searches).toEqual([[PROJECT, 5, 0, input]]);
      },
      task_context: (f, input) => {
        const context = f.run("task_context", input) as KnowledgeTaskContext;
        expect(context).toMatchObject({ formatVersion: 1, generatedAt: LATER, projectId: PROJECT, page: { limit: 25, offset: 0 }, scope: "Scope of the task", scopeTruncated: false,
          proposals: [], openQuestions: [], evidence: [], nextOffset: null,
          supersessionHistory: { maxDepth: 8, maxItems: 50, maxBytes: 32768, truncated: false, chains: [{ decisionId: "memory-task", predecessors: [], truncated: false }] } });
        expect(context.task).toEqual((({ description: _description, ...rest }) => { void _description; return rest; })(task("task-1")));
        expect(context.decisions.map(item => item.id)).toEqual(["memory-task"]);
        expect(context.fingerprint).toMatch(/^[a-f0-9]{64}$/);
      },
      export_context: (f, input) => {
        const exported = f.run("export_context", input) as KnowledgeExport;
        const context = f.run("task_context", { projectId: PROJECT, taskId: "task-1" }) as KnowledgeTaskContext;
        const format = (input as { format: "json" | "markdown" }).format;
        expect(exported).toMatchObject({ formatVersion: 1, generatedAt: LATER, projectId: PROJECT, taskId: "task-1", fingerprint: context.fingerprint, format, nextOffset: null });
        if (format === "json") expect(exported.content).toBe(JSON.stringify(context, null, 2));
        else expect(exported.content.split("\n\n").slice(0, 9)).toEqual(["# Task context", "Format: 1", `Generated: ${LATER}`, `Project: ${PROJECT}`,
          "[Open task](?view=knowledge&knowledgeProject=project-1&knowledgeTab=backlog&record=task-1)", "Page: 0; limit: 25", "Task: task-1 (revision 2)", `Fingerprint: ${context.fingerprint}`, "Next offset: none"]);
      },
    };
    for (const [operation, input] of reads) {
      const f = fixture();
      expected[operation]!(f, input);
      expect(f.scope.commit).not.toHaveBeenCalled();
      expect(f.store.saveMemory).not.toHaveBeenCalled();
    }
    const f = fixture();
    const context = f.run("task_context", { projectId: PROJECT, taskId: "task-1" }) as { generatedAt: string; fingerprint: string; decisions: Array<{ id: string }> };
    expect(context.generatedAt).toBe(LATER);
    expect(context.decisions.map(item => item.id)).toEqual(["memory-task"]);
    expect(f.run("check_context_export", { projectId: PROJECT, taskId: "task-1", fingerprint: context.fingerprint })).toEqual({ current: true, fingerprint: context.fingerprint, generatedAt: LATER });
  });
});

describe("retired legacy memory service (D3-2b)", () => {
  it("leaves only the operations entry point in the module", () => {
    expect(memoryModule).not.toHaveProperty("KnowledgeMemoryService");
    expect(Object.keys(memoryModule).filter(name => name !== "runMemoryContent")).toEqual([]);
    expect(typeof memoryModule.runMemoryContent).toBe("function");
  });

  it("builds an approval from the trusted actor alone, as the legacy service did for the same input and actor", () => {
    const f = fixture();
    f.scope.actor = { principalId: "agent-1", authenticationMethod: "agent_token" };
    const value = (f.run("approve_memory", change("memory-1")) as { value: KnowledgeMemory }).value;
    expect(value).toEqual({ ...memory("memory-1"), revision: 2, updatedAt: LATER, approval: { revision: 2, principalId: "agent-1", approvedAt: LATER } });
    expect(f.saves).toEqual([{ memory: value, expectedRevision: 1, operation: "approve_memory", context: { via: "operations", projectId: PROJECT, actor: f.scope.actor } }]);
  });
});

describe("Markdown export of imported record IDs", () => {
  // Imported IDs: a line break with a heading, a link into another project and HTML;
  // parentheses, `&knowledgeProject=` and `%`; non-ASCII with markup; CR line breaks; a bare `www.` host.
  const TASK = "Imported task (1)\n# Heading [x](?view=knowledge&knowledgeProject=project-2&knowledgeTab=backlog&record=t) <b>x</b>";
  const DECISION = "a b(c)\n&knowledgeProject=x%;";
  const PROPOSAL = "zażółć 🙂*_~`|";
  const OLD = "old\r\n[y]: ?knowledgeProject=project-2\r(";
  const OLDER = "www.example.com";

  function imported() {
    const f = fixture();
    f.put(f.tasks, task(TASK));
    const cites: KnowledgeSource[] = [{ kind: "task", id: TASK, revision: 2 }];
    const approval = { revision: 1, principalId: "account-1", approvedAt: NOW };
    f.put(f.memories, memory(DECISION, PROJECT, { category: "decision", approval, sources: cites }));
    f.put(f.memories, memory(PROPOSAL, PROJECT, { sources: cites }));
    f.put(f.memories, memory(OLD, PROJECT, { category: "decision", status: "superseded", supersededBy: { id: DECISION, revision: 1 }, approval, sources: cites }));
    f.put(f.memories, memory(OLDER, PROJECT, { category: "decision", status: "superseded", supersededBy: { id: OLD, revision: 1 }, sources: [external] }));
    return f;
  }
  const input = { projectId: PROJECT, taskId: TASK, includeSuperseded: true };
  const markdown = (f = imported()) => (f.run("export_context", { ...input, format: "markdown" }) as KnowledgeExport).content;

  it("spells ordinary IDs exactly and percent-encodes everything else reversibly", () => {
    for (const id of ["memory-1", "task-1", "3f2a9c1e-0b7d-4c2e-9a5f-1d2e3f4a5b6c", "snake_case.v2:x-1", "Imported1"]) expect(knowledgeMarkdownId(id)).toBe(id);
    expect(knowledgeMarkdownId(DECISION)).toBe("a%20b%28c%29%0A%26knowledgeProject%3Dx%25%3B");
    expect(knowledgeMarkdownId(PROPOSAL)).toBe("za%C5%BC%C3%B3%C5%82%C4%87%20%F0%9F%99%82%2A%5F%7E%60%7C");
    expect(knowledgeMarkdownId(OLDER)).toBe("www%2Eexample.com");
    // A `_` that could open or close emphasis, and an encoded `%`, so no spelling is ambiguous.
    expect(["_lead", "a._x_", "a__b", "a%41"].map(knowledgeMarkdownId)).toEqual(["%5Flead", "a.%5Fx%5F", "a%5F%5Fb", "a%2541"]);
    for (const id of [TASK, DECISION, PROPOSAL, OLD, OLDER, "a%41", "a._x_"]) {
      const spelled = knowledgeMarkdownId(id);
      expect(spelled).toMatch(/^[A-Za-z0-9._:%-]+$/);
      expect(decodeURIComponent(spelled)).toBe(id);
    }
  });

  it("writes task, memory and superseded IDs inert, and links that route to the exact project and record", () => {
    const content = markdown();
    expect(content).toContain(`Task: ${knowledgeMarkdownId(TASK)} (revision 2)`);
    expect(content).toContain("ID: a%20b%28c%29%0A%26knowledgeProject%3Dx%25%3B; revision: 1; truncated: false");
    expect(content).toContain(`ID: ${knowledgeMarkdownId(PROPOSAL)}; revision: 1; truncated: false`);
    // Superseded history: inside quotes, the encoded ID with the quote's backslash escapes.
    expect(content).toContain("> Current decision: a%20b%28c%29%0A%26knowledgeProject%3Dx%25%3B; history truncated: false");
    expect(content).toContain("> Status: superseded; ID: old%0D%0A%5By%5D:%20%3FknowledgeProject%3Dproject\\-2%0D%28; revision: 1;");
    expect(content).toContain("> Status: superseded; ID: www%2Eexample\\.com; revision: 1;");
    // Every link is a line of its own, its target without parentheses or spaces, and decodes to the exact record of this project.
    const links = content.split("\n").filter(line => line.startsWith("[Open "));
    expect(links).toHaveLength(5);
    const routes = links.map(line => {
      const match = /^\[Open (task|memory|superseded memory)\]\(\?([A-Za-z0-9._~%&=-]+)\)$/.exec(line);
      expect(match).not.toBeNull();
      const query = new URLSearchParams(match![2]);
      return [match![1], query.get("view"), query.get("knowledgeProject"), query.get("knowledgeTab"), query.get("record"), query.getAll("knowledgeProject").length];
    });
    expect(routes).toEqual([
      ["task", "knowledge", PROJECT, "backlog", TASK, 1],
      ["memory", "knowledge", PROJECT, "memory", DECISION, 1],
      ["memory", "knowledge", PROJECT, "memory", PROPOSAL, 1],
      ["superseded memory", "knowledge", PROJECT, "memory", OLD, 1],
      ["superseded memory", "knowledge", PROJECT, "memory", OLDER, 1],
    ]);
    expect(content).toContain("[Open memory](?view=knowledge&knowledgeProject=project-1&knowledgeTab=memory&record=a%20b%28c%29%0A%26knowledgeProject%3Dx%25%3B)");
  });

  it("leaves no markup, HTML, foreign project parameter or extra line from an imported ID", () => {
    const content = markdown();
    expect(content).not.toMatch(/[<]/);
    expect(content).not.toMatch(/\r(?!\n)/);
    expect(content).not.toContain("[x](");
    expect(content).not.toContain("knowledgeProject=project-2&");
    const marker = /&knowledgeProject=/g;
    for (let match = marker.exec(content); match; match = marker.exec(content)) expect(content.startsWith(`&knowledgeProject=${PROJECT}&`, match.index)).toBe(true);
    // Each line is quoted, empty or one the export generates.
    const generated = /^(?:# Task context|Format: 1|Generated: |Project: |\[Open (?:task|memory|superseded memory)\]\(|Page: |Task: |Fingerprint: |Next offset: |## |Scope truncated: |ID: |Limits: |History truncated )/;
    for (const line of content.split(/\r\n|\r|\n/)) expect(line === "" || line.startsWith("> ") || generated.test(line)).toBe(true);
  });

  it("quotes a lone CR in prose as a line of its own and keeps CRLF prose byte-identical", () => {
    const f = imported();
    f.put(f.memories, memory(PROPOSAL, PROJECT, { title: "One\rTwo\r\nThree", body: "Body", sources: [{ kind: "task", id: TASK, revision: 2 }] }));
    expect(markdown(f)).toContain("> One\n> Two\r\n> Three");
  });

  it("keeps the JSON export, the fingerprint and the check unchanged", () => {
    const f = imported();
    const context = f.run("task_context", input) as KnowledgeTaskContext;
    const json = f.run("export_context", { ...input, format: "json" }) as KnowledgeExport;
    expect(json.content).toBe(JSON.stringify(context, null, 2));
    expect(context.task.id).toBe(TASK);
    expect(context.decisions.map(item => item.id)).toEqual([DECISION]);
    expect(context.proposals.map(item => item.id)).toEqual([PROPOSAL]);
    expect(context.supersessionHistory?.chains).toEqual([expect.objectContaining({ decisionId: DECISION, truncated: false })]);
    expect(context.supersessionHistory?.chains[0]!.predecessors.map(item => item.id)).toEqual([OLD, OLDER]);
    const exported = f.run("export_context", { ...input, format: "markdown" }) as KnowledgeExport;
    expect(exported).toMatchObject({ taskId: TASK, fingerprint: context.fingerprint, generatedAt: LATER });
    expect(f.run("check_context_export", { ...input, fingerprint: exported.fingerprint })).toEqual({ current: true, fingerprint: context.fingerprint, generatedAt: LATER });
  });
});

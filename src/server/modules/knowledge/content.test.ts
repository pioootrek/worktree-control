import { beforeEach, describe, expect, it, vi } from "vitest";

import type { KnowledgeContentRequest } from "@/shared/contracts/knowledge-content";
import type {
  KnowledgeHistoryEntry,
  KnowledgeMutationContext,
  KnowledgeRelation,
  KnowledgeReply,
  KnowledgeStore,
  KnowledgeTask,
  KnowledgeThread,
} from "./contracts";
import { runKnowledgeContent } from "./content";
import type { KnowledgeContentScope } from "./content-scope";
import { KnowledgeError } from "./knowledge-error";

const delegates = vi.hoisted(() => ({
  memory: vi.fn<(...args: unknown[]) => object>(() => ({ delegated: "memory" })),
  taskState: vi.fn<(...args: unknown[]) => object>(() => ({ delegated: "task_state" })),
}));
vi.mock("./knowledge-memory-service", () => ({ runMemoryContent: delegates.memory }));
vi.mock("./task-state-service", () => ({ runTaskStateContent: delegates.taskState }));

const PROJECT = "project-1";
const NOW = "2026-12-20T10:00:00.000Z";
const CREATED = "2026-12-19T09:00:00.000Z";
const ACTOR = { principalId: "agent-1", authenticationMethod: "agent_token" } as const;

const storedThread = (id: string, extra: Partial<KnowledgeThread> = {}): KnowledgeThread => ({
  id, projectId: PROJECT, title: "Decision", body: "Body", revision: 1, createdBy: "author-0", createdAt: CREATED, updatedAt: CREATED, ...extra,
});
const storedTask = (id: string, extra: Partial<KnowledgeTask> = {}): KnowledgeTask => ({
  id, projectId: PROJECT, title: "Task", description: "Details", status: "open", priority: "next", revision: 3, createdBy: "author-0", createdAt: CREATED, updatedAt: CREATED, ...extra,
});
const storedReply = (id: string, threadId: string): KnowledgeReply => ({
  id, projectId: PROJECT, threadId, body: "Reply", revision: 1, createdBy: "author-0", createdAt: CREATED, updatedAt: CREATED,
});

const request = (operation: string, input: Record<string, unknown>) => ({ operation, input }) as unknown as KnowledgeContentRequest;

/** An in-memory store with only the methods this module may call, recording reads, writes and their contexts. */
function fixture(options: { projectStatus?: "active" | "archived" | null; replayed?: boolean; failWrite?: Error } = {}) {
  const events: string[] = [];
  const contexts: KnowledgeMutationContext[] = [];
  const threads = new Map<string, KnowledgeThread>([["thread-1", storedThread("thread-1", { presentation: { displayTitle: "Shown", preview: "Prev", imported: true, replyCount: 2 } })]]);
  const tasks = new Map<string, KnowledgeTask>([["task-1", storedTask("task-1")]]);
  const replies = new Map<string, KnowledgeReply>([["reply-1", storedReply("reply-1", "thread-1")]]);
  const relations: KnowledgeRelation[] = [
    { id: "relation-1", projectId: PROJECT, type: "derived_from", sourceKind: "task", sourceId: "task-1", targetKind: "thread", targetId: "thread-1", revision: 1, createdBy: "author-0", createdAt: CREATED },
    { id: "relation-2", projectId: PROJECT, type: "blocks", sourceKind: "task", sourceId: "task-9", targetKind: "task", targetId: "task-1", revision: 1, createdBy: "author-0", createdAt: CREATED },
  ];
  const status = options.projectStatus === undefined ? "active" : options.projectStatus;
  const write = <T>(name: string, context: KnowledgeMutationContext, value: T) => {
    events.push(`write:${name}`);
    contexts.push(context);
    if (options.failWrite) throw options.failWrite;
    return { value, replayed: options.replayed ?? false };
  };
  const store = {
    getKnowledgeProject: (id: string) => { events.push("read:project"); return id === PROJECT && status ? { id, name: "Knowledge", status, revision: 1, createdAt: CREATED, updatedAt: CREATED } : null; },
    getThread: (projectId: string, id: string) => { events.push("read:thread"); return projectId === PROJECT ? threads.get(id) ?? null : null; },
    getReply: (projectId: string, id: string) => { events.push("read:reply"); return projectId === PROJECT ? replies.get(id) ?? null : null; },
    getTask: (projectId: string, id: string) => { events.push("read:task"); return projectId === PROJECT ? tasks.get(id) ?? null : null; },
    listThreads: vi.fn((_projectId: string, limit: number, offset: number) => ({ items: [...threads.values()], nextOffset: limit + offset })),
    listReplies: vi.fn((_projectId: string, _threadId: string, _limit: number, offset: number, targetReplyId?: string) => ({ items: [...replies.values()], nextOffset: null, offset, ...(targetReplyId ? { targetFound: true } : {}) })),
    listTasks: vi.fn(() => ({ items: [...tasks.values()], nextOffset: null, counts: { active: 1, now: 0, next: 1, blocked: 0, done: 0, all: 1 }, total: 1 })),
    listRelations: vi.fn(() => ({ items: relations, nextOffset: null })),
    relationDestinations: vi.fn((_projectId: string, endpoints: Array<{ kind: string; id: string }>) => endpoints.map(endpoint => endpoint.id === "thread-1" ? { kind: "thread", id: "thread-1", title: "Decision" } : null)),
    listHistory: vi.fn((): { items: KnowledgeHistoryEntry[]; nextOffset: null } => ({ items: [], nextOffset: null })),
    createReply: (value: KnowledgeReply, context: KnowledgeMutationContext) => write("createReply", context, value),
    createTask: (value: KnowledgeTask, context: KnowledgeMutationContext) => write("createTask", context, value),
    createTaskFromThread: (task: KnowledgeTask, relation: KnowledgeRelation, context: KnowledgeMutationContext) => write("createTaskFromThread", context, { task, relation }),
    updateTask: vi.fn((value: KnowledgeTask, _expected: number, context: KnowledgeMutationContext) => write("updateTask", context, value)),
  };
  let next = 0;
  const commits: object[] = [];
  const scope: KnowledgeContentScope = {
    now: NOW,
    id: vi.fn(() => `new-${++next}`),
    actor: { ...ACTOR },
    commit: vi.fn((candidate: object) => { events.push("commit"); commits.push(structuredClone(candidate)); }),
  };
  return { store: store as unknown as KnowledgeStore, raw: store, scope, events, contexts, commits };
}

function refusal(call: () => unknown): KnowledgeError {
  try { call(); } catch (error) {
    expect(error).toBeInstanceOf(KnowledgeError);
    return error as KnowledgeError;
  }
  throw new Error("Expected a Knowledge refusal.");
}

const noEffect = (f: ReturnType<typeof fixture>) => {
  expect(f.scope.commit).not.toHaveBeenCalled();
  expect(f.events.filter(event => event.startsWith("write:"))).toEqual([]);
};

beforeEach(() => {
  delegates.memory.mockClear();
  delegates.taskState.mockClear();
});

describe("runKnowledgeContent delegation", () => {
  const memory = ["memories", "memory", "create_memory", "update_memory", "approve_memory", "archive_memory", "restore_memory", "supersede_memory",
    "search", "task_context", "check_context_export", "export_context"];

  it.each(memory)("forwards %s to the memory module with the same store, request and scope", operation => {
    const f = fixture();
    const value = request(operation, { projectId: PROJECT });
    expect(runKnowledgeContent(f.store, value, f.scope)).toEqual({ delegated: "memory" });
    expect(delegates.memory).toHaveBeenCalledTimes(1);
    const [store, forwarded, scope] = delegates.memory.mock.calls[0]!;
    expect(store).toBe(f.store);
    expect(forwarded).toBe(value);
    expect(scope).toBe(f.scope);
    expect(delegates.taskState).not.toHaveBeenCalled();
    expect(f.events).toEqual([]);
  });

  it.each(["task_state", "update_task_state"])("forwards %s to the task-state module", operation => {
    const f = fixture();
    const value = request(operation, { projectId: PROJECT, taskId: "task-1" });
    expect(runKnowledgeContent(f.store, value, f.scope)).toEqual({ delegated: "task_state" });
    expect(delegates.taskState).toHaveBeenCalledWith(f.store, value, f.scope);
    expect(delegates.memory).not.toHaveBeenCalled();
    expect(f.events).toEqual([]);
  });

  it.each(["create_thread", "project", "projects", "archive_project", "restore_project", "link_runtime", "attachments", "create_attachment", "unknown"])(
    "refuses %s, which is not a content operation, without any read or effect", operation => {
      const f = fixture();
      expect(refusal(() => runKnowledgeContent(f.store, request(operation, { projectId: PROJECT, title: "T", body: "B" }), f.scope)).code).toBe("invalid_request");
      expect(f.events).toEqual([]);
      noEffect(f);
      expect(delegates.memory).not.toHaveBeenCalled();
      expect(delegates.taskState).not.toHaveBeenCalled();
    });
});

describe("runKnowledgeContent reads", () => {
  it("returns thread summaries without bodies and keeps navigation presentation and paging", () => {
    const f = fixture();
    const result = runKnowledgeContent(f.store, request("threads", { projectId: PROJECT, limit: 10, offset: 5, query: "x" }), f.scope);
    expect(result).toEqual({ items: [{ id: "thread-1", projectId: PROJECT, title: "Decision", revision: 1, createdBy: "author-0", createdAt: CREATED, updatedAt: CREATED,
      presentation: { displayTitle: "Shown", preview: "Prev", imported: true, replyCount: 2 } }], nextOffset: 15 });
    expect(f.raw.listThreads).toHaveBeenCalledWith(PROJECT, 10, 5, expect.objectContaining({ query: "x" }));
    expect(f.scope.commit).not.toHaveBeenCalled();
  });

  it("returns task summaries with status and priority, counts and total, without descriptions", () => {
    const f = fixture();
    const result = runKnowledgeContent(f.store, request("tasks", { projectId: PROJECT, activeOnly: true }), f.scope);
    expect(result).toEqual({ items: [{ id: "task-1", projectId: PROJECT, title: "Task", revision: 3, createdBy: "author-0", createdAt: CREATED, updatedAt: CREATED, status: "open", priority: "next" }],
      nextOffset: null, counts: { active: 1, now: 0, next: 1, blocked: 0, done: 0, all: 1 }, total: 1 });
    expect(f.raw.listTasks).toHaveBeenCalledWith(PROJECT, 25, 0, expect.objectContaining({ activeOnly: true }));
  });

  it("returns whole records and refuses missing ones as not_found", () => {
    const f = fixture();
    expect(runKnowledgeContent(f.store, request("thread", { projectId: PROJECT, threadId: "thread-1" }), f.scope)).toMatchObject({ id: "thread-1", body: "Body" });
    expect(runKnowledgeContent(f.store, request("task", { projectId: PROJECT, taskId: "task-1" }), f.scope)).toEqual(storedTask("task-1"));
    expect(runKnowledgeContent(f.store, request("reply", { projectId: PROJECT, replyId: "reply-1" }), f.scope)).toEqual(storedReply("reply-1", "thread-1"));
    expect(refusal(() => runKnowledgeContent(f.store, request("thread", { projectId: PROJECT, threadId: "missing" }), f.scope)).code).toBe("not_found");
    expect(refusal(() => runKnowledgeContent(f.store, request("task", { projectId: PROJECT, taskId: "missing" }), f.scope)).code).toBe("not_found");
    expect(refusal(() => runKnowledgeContent(f.store, request("reply", { projectId: PROJECT, replyId: "missing" }), f.scope)).code).toBe("not_found");
    noEffect(f);
  });

  it("lists replies only for an existing thread and passes the target reply", () => {
    const f = fixture();
    expect(runKnowledgeContent(f.store, request("replies", { projectId: PROJECT, threadId: "thread-1", offset: 2, targetReplyId: "reply-1" }), f.scope))
      .toEqual({ items: [storedReply("reply-1", "thread-1")], nextOffset: null, offset: 2, targetFound: true });
    expect(f.raw.listReplies).toHaveBeenCalledWith(PROJECT, "thread-1", 25, 2, "reply-1");
    expect(refusal(() => runKnowledgeContent(f.store, request("replies", { projectId: PROJECT, threadId: "missing" }), f.scope)).code).toBe("not_found");
    expect(f.raw.listReplies).toHaveBeenCalledTimes(1);
  });

  it("adds the far endpoint's destination to each relation in either direction", () => {
    const f = fixture();
    const result = runKnowledgeContent(f.store, request("relations", { projectId: PROJECT, recordKind: "task", recordId: "task-1" }), f.scope) as { items: Array<{ id: string; destination: unknown }> };
    expect(f.raw.relationDestinations).toHaveBeenCalledWith(PROJECT, [{ kind: "thread", id: "thread-1" }, { kind: "task", id: "task-9" }]);
    expect(result.items.map(item => [item.id, item.destination])).toEqual([["relation-1", { kind: "thread", id: "thread-1", title: "Decision" }], ["relation-2", null]]);
  });

  it("requests history comparison only for an explicit true", () => {
    const f = fixture();
    runKnowledgeContent(f.store, request("history", { projectId: PROJECT, recordKind: "memory", recordId: "m-1", includeComparison: true }), f.scope);
    runKnowledgeContent(f.store, request("history", { projectId: PROJECT, recordKind: "project", recordId: PROJECT }), f.scope);
    expect(f.raw.listHistory.mock.calls).toEqual([[PROJECT, "memory", "m-1", 25, 0, true], [PROJECT, "project", PROJECT, 25, 0, false]]);
  });

  it.each([{ limit: 0 }, { limit: 101 }, { limit: 1.5 }, { offset: -1 }])("refuses page %o", bounds => {
    const f = fixture();
    expect(refusal(() => runKnowledgeContent(f.store, request("threads", { projectId: PROJECT, ...bounds }), f.scope)).code).toBe("invalid_request");
    expect(f.raw.listThreads).not.toHaveBeenCalled();
  });
});

describe("runKnowledgeContent writes", () => {
  it("creates a reply: commits the exact candidate once before the one store call and returns only the value", () => {
    const f = fixture();
    const result = runKnowledgeContent(f.store, request("create_reply", { projectId: PROJECT, threadId: "thread-1", body: "  Answer  " }), f.scope);
    const expected: KnowledgeReply = { id: "new-1", projectId: PROJECT, threadId: "thread-1", body: "Answer", revision: 1, createdBy: ACTOR.principalId, createdAt: NOW, updatedAt: NOW };
    expect(result).toEqual({ value: expected });
    expect(Object.keys(result)).toEqual(["value"]);
    expect(f.commits).toEqual([{ value: expected }]);
    expect(f.events.slice(-2)).toEqual(["commit", "write:createReply"]);
    expect(f.contexts).toEqual([{ via: "operations", projectId: PROJECT, actor: ACTOR }]);
    expect(f.contexts[0]!.actor).not.toBe(f.scope.actor);
  });

  it("creates a task with the default priority and open status", () => {
    const f = fixture();
    const result = runKnowledgeContent(f.store, request("create_task", { projectId: PROJECT, title: " Ship ", description: "Steps" }), f.scope);
    const expected: KnowledgeTask = { id: "new-1", projectId: PROJECT, title: "Ship", description: "Steps", status: "open", priority: "later", revision: 1, createdBy: ACTOR.principalId, createdAt: NOW, updatedAt: NOW };
    expect(result).toEqual({ value: expected });
    expect(f.commits).toEqual([{ value: expected }]);
    expect(f.events.slice(-2)).toEqual(["commit", "write:createTask"]);
  });

  it("creates a task from a thread with a derived_from relation by the same author", () => {
    const f = fixture();
    const result = runKnowledgeContent(f.store, request("task_from_thread", { projectId: PROJECT, threadId: "thread-1", title: "Follow up", description: "Do it", priority: "now" }), f.scope);
    const value = {
      task: { id: "new-1", projectId: PROJECT, title: "Follow up", description: "Do it", status: "open", priority: "now", revision: 1, createdBy: ACTOR.principalId, createdAt: NOW, updatedAt: NOW },
      relation: { id: "new-2", projectId: PROJECT, type: "derived_from", sourceKind: "task", sourceId: "new-1", targetKind: "thread", targetId: "thread-1", revision: 1, createdBy: ACTOR.principalId, createdAt: NOW },
    };
    expect(result).toEqual({ value });
    expect(f.commits).toEqual([{ value }]);
    expect(f.events.slice(-2)).toEqual(["commit", "write:createTaskFromThread"]);
  });

  it("updates a task at the expected revision and keeps its original author", () => {
    const f = fixture();
    const result = runKnowledgeContent(f.store, request("update_task", { projectId: PROJECT, taskId: "task-1", expectedRevision: 3, title: "Renamed", description: "New", status: "archived", priority: "now" }), f.scope);
    const expected: KnowledgeTask = { id: "task-1", projectId: PROJECT, title: "Renamed", description: "New", status: "archived", priority: "now", revision: 4, createdBy: "author-0", createdAt: CREATED, updatedAt: NOW };
    expect(result).toEqual({ value: expected });
    expect(f.commits).toEqual([{ value: expected }]);
    expect(f.raw.updateTask).toHaveBeenCalledWith(expected, 3, { via: "operations", projectId: PROJECT, actor: ACTOR });
    expect(f.events.slice(-2)).toEqual(["commit", "write:updateTask"]);
  });

  it("records the operator author verbatim", () => {
    const f = fixture();
    const operator = { principalId: "operator", authenticationMethod: "local_socket" } as const;
    const scope = { ...f.scope, actor: operator };
    const result = runKnowledgeContent(f.store, request("create_task", { projectId: PROJECT, title: "T", description: "D" }), scope) as { value: KnowledgeTask };
    expect(result.value.createdBy).toBe("operator");
    expect(f.contexts).toEqual([{ via: "operations", projectId: PROJECT, actor: operator }]);
  });

  describe("refuses before the commit point with no write", () => {
    const writes: Array<[string, Record<string, unknown>]> = [
      ["create_reply", { projectId: PROJECT, threadId: "thread-1", body: "B" }],
      ["create_task", { projectId: PROJECT, title: "T", description: "D" }],
      ["task_from_thread", { projectId: PROJECT, threadId: "thread-1", title: "T", description: "D" }],
      ["update_task", { projectId: PROJECT, taskId: "task-1", expectedRevision: 3, title: "T", description: "D", status: "open", priority: "now" }],
    ];

    it.each(writes)("%s without a verified author", (operation, input) => {
      const f = fixture();
      const scope = { ...f.scope, actor: undefined };
      expect(() => runKnowledgeContent(f.store, request(operation, input), scope)).toThrow(TypeError);
      noEffect(f);
    });

    it.each(writes)("%s on an archived project", (operation, input) => {
      const f = fixture({ projectStatus: "archived" });
      const error = refusal(() => runKnowledgeContent(f.store, request(operation, input), f.scope));
      expect(error.code).toBe("invalid_request");
      noEffect(f);
    });

    it.each(writes)("%s on a project without a row", (operation, input) => {
      const f = fixture({ projectStatus: null });
      expect(refusal(() => runKnowledgeContent(f.store, request(operation, input), f.scope)).code).toBe("invalid_request");
      noEffect(f);
    });

    it.each(writes)("%s with an unusable phase clock", (operation, input) => {
      const f = fixture();
      const scope = { ...f.scope, now: "not a time" };
      expect(() => runKnowledgeContent(f.store, request(operation, input), scope)).toThrow(RangeError);
      noEffect(f);
    });

    it.each([
      ["create_reply", { projectId: PROJECT, threadId: "missing", body: "B" }],
      ["task_from_thread", { projectId: PROJECT, threadId: "missing", title: "T", description: "D" }],
      ["update_task", { projectId: PROJECT, taskId: "missing", expectedRevision: 3, title: "T", description: "D", status: "open", priority: "now" }],
    ] as Array<[string, Record<string, unknown>]>)("%s with a missing foreign record", (operation, input) => {
      const f = fixture();
      expect(refusal(() => runKnowledgeContent(f.store, request(operation, input), f.scope)).code).toBe("not_found");
      noEffect(f);
    });

    it("update_task at a stale revision, reporting the current revision", () => {
      const f = fixture();
      const error = refusal(() => runKnowledgeContent(f.store, request("update_task", { projectId: PROJECT, taskId: "task-1", expectedRevision: 2, title: "T", description: "D", status: "open", priority: "now" }), f.scope));
      expect([error.code, error.currentRevision]).toEqual(["revision_conflict", 3]);
      noEffect(f);
    });

    it.each([
      ["create_reply", { projectId: PROJECT, threadId: "thread-1", body: "   " }],
      ["create_reply", { projectId: PROJECT, threadId: "thread-1", body: "x".repeat(65_537) }],
      ["create_reply", { projectId: PROJECT, threadId: "thread-1", body: "ok \uD800 broken" }],
      ["create_task", { projectId: PROJECT, title: "é".repeat(101), description: "D" }],
      ["create_task", { projectId: PROJECT, title: "T", description: "\u0001".repeat(40_000) }],
      ["create_task", { projectId: PROJECT, title: "T", description: "D", priority: "soon" }],
      ["task_from_thread", { projectId: PROJECT, threadId: "thread-1", title: "", description: "D" }],
      ["update_task", { projectId: PROJECT, taskId: "task-1", expectedRevision: 0, title: "T", description: "D", status: "open", priority: "now" }],
      ["update_task", { projectId: PROJECT, taskId: "task-1", expectedRevision: 3, title: "T", description: "D", status: "closed", priority: "now" }],
      ["update_task", { projectId: PROJECT, taskId: "task-1", expectedRevision: 3, title: "T", description: "D", status: "open", priority: "soon" }],
    ] as Array<[string, Record<string, unknown>]>)("%s with invalid input %#", (operation, input) => {
      const f = fixture();
      expect(refusal(() => runKnowledgeContent(f.store, request(operation, input), f.scope)).code).toBe("invalid_request");
      noEffect(f);
    });

    it("a malformed or colliding generated ID", () => {
      const malformed = fixture();
      const scope = { ...malformed.scope, id: () => "../bad" };
      expect(() => runKnowledgeContent(malformed.store, request("create_task", { projectId: PROJECT, title: "T", description: "D" }), scope)).toThrow(TypeError);
      noEffect(malformed);

      const colliding = fixture();
      const same = { ...colliding.scope, id: () => "same-id" };
      expect(() => runKnowledgeContent(colliding.store, request("task_from_thread", { projectId: PROJECT, threadId: "thread-1", title: "T", description: "D" }), same)).toThrow(TypeError);
      noEffect(colliding);
    });
  });

  it("propagates a store failure after the commit point unchanged", () => {
    const failure = new KnowledgeError("revision_conflict", "Rewizja zadania uległa zmianie.", 4);
    const f = fixture({ failWrite: failure });
    expect(() => runKnowledgeContent(f.store, request("update_task", { projectId: PROJECT, taskId: "task-1", expectedRevision: 3, title: "T", description: "D", status: "open", priority: "now" }), f.scope)).toThrow(failure);
    expect(f.scope.commit).toHaveBeenCalledTimes(1);
    expect(f.events.slice(-2)).toEqual(["commit", "write:updateTask"]);
  });

  it("treats a replayed store answer as a fault, never as a result", () => {
    const f = fixture({ replayed: true });
    expect(() => runKnowledgeContent(f.store, request("create_reply", { projectId: PROJECT, threadId: "thread-1", body: "B" }), f.scope)).toThrow(TypeError);
    expect(f.scope.commit).toHaveBeenCalledTimes(1);
  });
});

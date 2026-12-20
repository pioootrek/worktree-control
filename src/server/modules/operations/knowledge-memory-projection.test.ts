import { describe, expect, it } from "vitest";

import { runKnowledgeContent, type KnowledgeStore } from "@/server/modules/knowledge";
import type { KnowledgeContentName } from "@/shared/contracts/knowledge-content";
import { knowledgeSourceHref } from "@/shared/contracts/knowledge-links";
import { knowledgeMarkdownId, knowledgeMarkdownLinkTarget } from "@/shared/contracts/knowledge-markdown";
import type { KnowledgeContextMemory, KnowledgeExport, KnowledgeMemory, KnowledgeSearchHit, KnowledgeSource, KnowledgeTaskContext } from "@/shared/contracts/knowledge-memory";
import { projectId } from "@/shared/contracts/operations";
import { OperationError } from "./errors";
import {
  KNOWLEDGE_CONTEXT_MAX_BYTES, KNOWLEDGE_HISTORY_MAX_BYTES, memoryPublicKeys, projectMemoryResult,
} from "./knowledge-memory-projection";
import { knowledgeRecordRef, type KnowledgeRecordRefKind } from "./knowledge-record";
import type { ResolvedResource, ResolvedResources } from "./requirements";

const NOW = "2026-12-20T10:00:00.000Z";
const P = "project-1";
const OTHER = "project-2";
const invalid = expect.objectContaining({ category: "internal", reason: "invalid_projection" });

// ---------------------------------------------------------------------------
// Resources as the runner resolves them: a frozen null-prototype record.
// ---------------------------------------------------------------------------

const projectSlot = (id = P) => ({ ref: { kind: "project", id }, projectId: id, version: 1, relation: null });
const recordSlot = (kind: KnowledgeRecordRefKind, id: string, project = P): ResolvedResource =>
  ({ ref: knowledgeRecordRef(project, kind, id), projectId: projectId(project), version: 1, relation: null });
/** Exactly the given well-typed slots, frozen and without a prototype, as the runner builds them. */
function exactly(slots: Readonly<Record<string, ResolvedResource>>): ResolvedResources {
  const record: Record<string, ResolvedResource> = Object.create(null);
  return Object.freeze(Object.assign(record, slots));
}
const resources = (slots: Record<string, unknown> = {}): ResolvedResources =>
  Object.freeze(Object.assign(Object.create(null) as Record<string, unknown>, { project: projectSlot(), ...slots })) as ResolvedResources;
const forMemory = (id = "memory-1", extra: Record<string, unknown> = {}) => resources({ record: recordSlot("memory", id), ...extra });
const forTask = (id = "task-1") => resources({ record: recordSlot("task", id) });

const project = (name: string, value: unknown, slots: ResolvedResources) => projectMemoryResult(name as KnowledgeContentName, value, slots);
function refused(name: string, value: unknown, slots: ResolvedResources) {
  let error: unknown;
  try { project(name, value, slots); } catch (caught) { error = caught; }
  expect(error).toBeInstanceOf(OperationError);
  expect(error).toEqual(invalid);
  expect((error as Error).message).toBe("internal: invalid_projection");
}
const clone = <T>(value: T): T => structuredClone(value);

// ---------------------------------------------------------------------------
// Rows.
// ---------------------------------------------------------------------------

const external: KnowledgeSource = { kind: "external", label: "Doc", url: "https://example.com/doc" };
const repository: KnowledgeSource = { kind: "repository", sourceId: "source-1", repository: "git@example.com:team/repo.git", commit: "a".repeat(40), path: "docs/note.md" };
const taskSource: KnowledgeSource = { kind: "task", id: "task-1", revision: 2 };

const memory = (id: string, overrides: Partial<KnowledgeMemory> = {}): KnowledgeMemory => ({
  id, projectId: P, title: "Memory", body: "Fact", category: "note", tags: ["a"], legacyId: null, sources: [external],
  status: "active", supersededBy: null, approval: null, revision: 1, createdBy: "agent-1", createdAt: NOW, updatedAt: NOW, ...overrides,
});
/** An imported note: a reading, a repository citation, empty and long tags, an empty legacy ID and a non-grammar ID. */
const imported = (id = "Imported note 1"): KnowledgeMemory => memory(id, {
  title: "T".repeat(200), body: "B".repeat(65_536), tags: ["", "x".repeat(100), ...Array.from({ length: 98 }, (_, index) => `tag-${index}`)],
  legacyId: "", sources: [repository], createdBy: "hub-importer",
  reading: { kind: "imported-note", bodyFormat: "metadata", summary: "S".repeat(2000) },
});
const summary = (value: KnowledgeMemory) => {
  const { body: _body, sources: _sources, ...rest } = value;
  void _body; void _sources;
  return rest;
};

// ---------------------------------------------------------------------------
// Task contexts and exports from the real memory service over a small store.
// ---------------------------------------------------------------------------

function contextStore(extra: KnowledgeMemory[] = []): KnowledgeStore {
  const task = { id: "task-1", projectId: P, title: "Task", description: "Scope of the task", status: "open", priority: "next", revision: 2, createdBy: "seed", createdAt: NOW, updatedAt: NOW };
  const thread = { id: "thread-1", projectId: P, title: "Thread", body: "Body", revision: 1, createdBy: "seed", createdAt: NOW, updatedAt: NOW };
  const reply = { id: "reply-1", projectId: P, threadId: "thread-1", body: "Reply", revision: 1, createdBy: "seed", createdAt: NOW, updatedAt: NOW };
  const relation = { id: "relation-1", projectId: P, type: "derived_from", sourceKind: "task", sourceId: "task-1", targetKind: "thread", targetId: "thread-1", revision: 1, createdBy: "seed", createdAt: NOW };
  const memories: KnowledgeMemory[] = [
    memory("decision-1", { category: "decision", approval: { revision: 1, principalId: "account-1", approvedAt: NOW },
      sources: [taskSource, external, { kind: "reply", id: "reply-1", revision: 1 }, repository, { kind: "thread", id: "thread-1", revision: 1 }] }),
    // User text that looks like a link into another project stays inert prose.
    memory("proposal-1", { category: "decision", body: "See [x](?view=knowledge&knowledgeProject=project-2&knowledgeTab=memory&record=m)", sources: [taskSource] }),
    memory("question-1", { category: "question", sources: [taskSource, { kind: "memory", id: "decision-1", revision: 1 }, { kind: "reply", id: "reply-gone", revision: 1 }] }),
    memory("old-1", { category: "decision", status: "superseded", supersededBy: { id: "decision-1", revision: 1 }, approval: { revision: 1, principalId: "account-1", approvedAt: NOW }, sources: [taskSource] }),
    memory("old-2", { category: "decision", status: "superseded", supersededBy: { id: "old-1", revision: 1 }, sources: [external] }),
    memory("foreign-1", { projectId: OTHER, category: "decision", sources: [taskSource] }),
    ...extra,
  ];
  const store = {
    getTask: (projectId: string, id: string) => (projectId === P && id === "task-1" ? task : null),
    getMemory: (projectId: string, id: string) => memories.find(value => value.projectId === projectId && value.id === id) ?? null,
    getThread: (projectId: string, id: string) => (projectId === P && id === "thread-1" ? thread : null),
    getReply: (projectId: string, id: string) => (projectId === P && id === "reply-1" ? reply : null),
    taskChangedOnlyByState: () => false,
    listMemories: (projectId: string, limit: number, offset: number, _query: string, includeInactive: boolean, taskId?: string) => {
      const items = memories.filter(value => value.projectId === projectId && (includeInactive || value.status === "active")
        && (!taskId || value.sources.some(source => source.kind === "task" && source.id === taskId)));
      return { items: items.slice(offset, offset + limit), nextOffset: items.length > offset + limit ? offset + limit : null };
    },
    listSupersededPredecessors: (projectId: string, replacementId: string, limit: number) => {
      const items = memories.filter(value => value.projectId === projectId && value.status === "superseded" && value.supersededBy?.id === replacementId);
      return { items: items.slice(0, limit), nextOffset: items.length > limit ? limit : null };
    },
    listRelations: (projectId: string, kind: string, id: string) =>
      ({ items: projectId === P && kind === "task" && id === "task-1" ? [relation] : [], nextOffset: null }),
  };
  return store as unknown as KnowledgeStore;
}

const scope = { now: NOW, id: () => "unused", commit: () => { throw new Error("A read never commits."); } };
const read = <T>(operation: string, input: object, extra: KnowledgeMemory[] = []): T =>
  runKnowledgeContent(contextStore(extra), { operation, input } as never, scope) as unknown as T;
const context = (includeSuperseded = true, extra: KnowledgeMemory[] = []) =>
  read<KnowledgeTaskContext>("task_context", { projectId: P, taskId: "task-1", includeSuperseded }, extra);
const exported = (format: "json" | "markdown", extra: KnowledgeMemory[] = []) =>
  read<KnowledgeExport>("export_context", { projectId: P, taskId: "task-1", includeSuperseded: true, format }, extra);

/** A superseded predecessor in the shape of the service's context memory. */
const predecessor = (id: string, parent: string, excerpt = "Old"): KnowledgeContextMemory => ({
  ...summary(memory(id, { category: "decision", status: "superseded", supersededBy: { id: parent, revision: 1 } })),
  href: knowledgeSourceHref(P, { kind: "memory", id, revision: 1 }), excerpt, bodyTruncated: false, sourceStates: [],
});
const withChain = (value: KnowledgeTaskContext, predecessors: KnowledgeContextMemory[]): KnowledgeTaskContext => {
  const result = clone(value);
  result.supersessionHistory = { maxDepth: 8, maxItems: 50, maxBytes: 32_768, truncated: false, chains: [{ decisionId: "decision-1", predecessors, truncated: false }] };
  return result;
};

// ---------------------------------------------------------------------------

describe("memoryPublicKeys", () => {
  it("lists the exact top-level keys of each of the twelve results", () => {
    const memoryKeys = ["id", "projectId", "title", "body", "reading", "category", "tags", "legacyId", "sources", "status", "supersededBy", "approval", "revision", "createdBy", "createdAt", "updatedAt"];
    const contextKeys = ["formatVersion", "generatedAt", "projectId", "task", "taskHref", "page", "scope", "scopeTruncated", "decisions", "proposals", "openQuestions", "evidence", "supersessionHistory", "nextOffset", "fingerprint"];
    const expected: Record<string, string[]> = {
      memories: ["items", "nextOffset"], memory: memoryKeys,
      create_memory: ["value"], update_memory: ["value"], approve_memory: ["value"], archive_memory: ["value"], restore_memory: ["value"], supersede_memory: ["value"],
      search: ["items", "nextOffset"], task_context: contextKeys, check_context_export: ["current", "fingerprint", "generatedAt"],
      export_context: ["formatVersion", "generatedAt", "projectId", "taskId", "fingerprint", "format", "content", "nextOffset"],
    };
    for (const [name, keys] of Object.entries(expected)) {
      expect(memoryPublicKeys(name as KnowledgeContentName)).toEqual(keys);
      expect(Object.isFrozen(memoryPublicKeys(name as KnowledgeContentName))).toBe(true);
    }
  });

  it("refuses every other name", () => {
    for (const name of ["threads", "task_state", "update_task_state", "create_thread", "__proto__", "toString", ""]) {
      expect(() => memoryPublicKeys(name as KnowledgeContentName)).toThrowError(invalid);
      refused(name, memory("memory-1"), forMemory());
    }
  });
});

describe("memory", () => {
  it("releases a fresh plain copy of the resolved memory, unchanged", () => {
    const value = memory("memory-1", { body: "  Spaced\n\tprose  ", tags: [" padded "], approval: { revision: 1, principalId: "account-1", approvedAt: NOW } });
    const released = project("memory", value, forMemory());
    expect(released).toEqual(value);
    expect(released).not.toBe(value);
    expect(released.tags).not.toBe(value.tags);
    expect(Object.keys(released)).toEqual(Object.keys(value));
  });

  it("keeps an imported note's reading and its widest stored fields", () => {
    const value = imported();
    expect(project("memory", value, forMemory("Imported note 1"))).toEqual(value);
    for (const bodyFormat of ["text", "manifest"] as const) {
      const other = { ...value, reading: { kind: "imported-note" as const, bodyFormat, summary: null } };
      expect(project("memory", other, forMemory("Imported note 1"))).toEqual(other);
    }
  });

  it("refuses a row of another project or another record than the resolved one", () => {
    refused("memory", memory("memory-1", { projectId: OTHER }), forMemory());
    refused("memory", memory("memory-2"), forMemory("memory-1"));
    // The record slot of another kind, another project, or with a project that disagrees with its address.
    refused("memory", memory("memory-1"), resources({ record: recordSlot("task", "memory-1") }));
    refused("memory", memory("memory-1"), resources({ record: recordSlot("memory", "memory-1", OTHER) }));
    refused("memory", memory("memory-1", { projectId: OTHER }), resources({ project: projectSlot(OTHER), record: recordSlot("memory", "memory-1") }));
    refused("memory", memory("memory-1"), resources({ record: { ...recordSlot("memory", "memory-1"), projectId: OTHER } }));
  });

  it("refuses missing, extra and malformed resource slots", () => {
    refused("memory", memory("memory-1"), resources());
    refused("memory", memory("memory-1"), forMemory("memory-1", { replacement: recordSlot("memory", "memory-2") }));
    refused("memory", memory("memory-1"), forMemory("memory-1", { other: projectSlot() }));
    refused("memory", memory("memory-1"), exactly({ record: recordSlot("memory", "memory-1") }));
    refused("memory", memory("memory-1"), forMemory("memory-1", { project: { ...projectSlot(), ref: { kind: "registration", id: P } } }));
    refused("memory", memory("memory-1"), forMemory("memory-1", { project: { ...projectSlot(), projectId: OTHER } }));
    refused("memory", memory("memory-1"), forMemory("memory-1", { project: projectSlot(" project-1") }));
    refused("memory", memory("memory-1"), forMemory("memory-1", { record: { ...recordSlot("memory", "memory-1"), ref: { kind: "knowledge_record", id: `[ "${P}","memory","memory-1"]` } } }));
    refused("memory", memory("memory-1"), new Proxy(forMemory(), {}));
    const getter = Object.create(null) as Record<string, unknown>;
    Object.defineProperty(getter, "project", { get: () => projectSlot(), enumerable: true });
    Object.defineProperty(getter, "record", { value: recordSlot("memory", "memory-1"), enumerable: true });
    refused("memory", memory("memory-1"), getter as ResolvedResources);
  });

  it("refuses forged fields at every level", () => {
    const base = memory("memory-1", { approval: { revision: 1, principalId: "account-1", approvedAt: NOW }, supersededBy: null });
    refused("memory", { ...base, secret: "x" }, forMemory());
    refused("memory", { ...base, sources: [{ ...external, token: "x" }] }, forMemory());
    refused("memory", { ...base, sources: [{ ...taskSource, projectId: OTHER }] }, forMemory());
    refused("memory", { ...base, approval: { ...base.approval, method: "x" } }, forMemory());
    refused("memory", { ...memory("memory-1", { status: "superseded" }), supersededBy: { id: "memory-2", revision: 1, projectId: OTHER } }, forMemory());
    refused("memory", { ...imported("memory-1"), reading: { kind: "imported-note", bodyFormat: "text", summary: null, payload: "{}" } }, forMemory());
  });

  it("refuses malformed nested data", () => {
    const base = memory("memory-1");
    for (const forged of [
      { tags: "a" }, { tags: [1] }, { tags: Array.from({ length: 101 }, () => "a") }, { tags: ["x".repeat(101)] },
      { revision: 0 }, { revision: 1.5 }, { revision: "1" }, { title: "" }, { title: "x".repeat(201) }, { body: "" }, { body: "x".repeat(65_537) },
      { category: "secret" }, { status: "deleted" }, { legacyId: "x".repeat(161) }, { createdAt: "yesterday" }, { createdBy: "" }, { id: "x".repeat(161) },
      { approval: { revision: 1, principalId: "account-1", approvedAt: "not a date" } }, { approval: { revision: 1 } }, { supersededBy: "memory-2" },
      { sources: Array.from({ length: 101 }, () => external) }, { sources: [{ kind: "external", label: "Doc", url: "javascript:alert(1)" }] },
      { sources: [{ kind: "repository", sourceId: "s", repository: "r", commit: "A".repeat(40), path: "p" }] }, { sources: [{ kind: "memory", id: "", revision: 1 }] },
      { sources: [{ kind: "attachment", id: "a", revision: 1 }] }, { reading: { kind: "other", bodyFormat: "text", summary: null } },
      { reading: { kind: "imported-note", bodyFormat: "text", summary: "s".repeat(4001) } }, { reading: null },
    ]) refused("memory", { ...base, ...forged }, forMemory());
    const missing: Partial<KnowledgeMemory> = { ...base };
    delete missing.approval;
    refused("memory", missing, forMemory());
  });

  it("refuses accessors, proxies, toJSON, class instances and non-JSON data", () => {
    const base = memory("memory-1");
    const getter = { ...base };
    Object.defineProperty(getter, "title", { get: () => "Memory", enumerable: true });
    refused("memory", getter, forMemory());
    const nestedGetter = { ...external };
    Object.defineProperty(nestedGetter, "url", { get: () => external.url, enumerable: true });
    refused("memory", { ...base, sources: [nestedGetter] }, forMemory());
    refused("memory", new Proxy(base, {}), forMemory());
    refused("memory", { ...base, sources: [new Proxy({ ...external }, {})] }, forMemory());
    refused("memory", { ...base, toJSON: () => base }, forMemory());
    refused("memory", { ...base, approval: { revision: 1, principalId: "account-1", approvedAt: NOW, toJSON: () => null } }, forMemory());
    refused("memory", { ...base, createdAt: new Date(NOW) }, forMemory());
    refused("memory", Object.assign(new (class Memory {})(), base), forMemory());
    refused("memory", { ...base, revision: Number.NaN }, forMemory());
    refused("memory", { ...base, revision: 1n }, forMemory());
    refused("memory", { ...base, legacyId: undefined }, forMemory());
    refused("memory", { ...base, [Symbol("hidden")]: "x" }, forMemory());
    const hidden = { ...base };
    Object.defineProperty(hidden, "secret", { value: "x", enumerable: false });
    refused("memory", hidden, forMemory());
    const cyclic: Record<string, unknown> = { ...base };
    cyclic.approval = cyclic;
    refused("memory", cyclic, forMemory());
    refused("memory", null, forMemory());
    refused("memory", [base], forMemory());
    refused("memory", "memory", forMemory());
  });
});

describe("memories", () => {
  const items = [summary(memory("memory-1")), summary(imported("memory-2"))];

  it("releases a page of summaries, readings included", () => {
    const value = { items, nextOffset: 25 };
    expect(project("memories", value, resources())).toEqual(value);
    expect(project("memories", { items: [], nextOffset: null }, resources())).toEqual({ items: [], nextOffset: null });
  });

  it("refuses mixed-project pages and anything outside the summary", () => {
    refused("memories", { items: [...items, summary(memory("memory-3", { projectId: OTHER }))], nextOffset: null }, resources());
    refused("memories", { items: [memory("memory-1")], nextOffset: null }, resources());
    refused("memories", { items: [items[0], items[0]], nextOffset: null }, resources());
    refused("memories", { items: Array.from({ length: 101 }, (_, index) => summary(memory(`memory-${index}`))), nextOffset: null }, resources());
    refused("memories", { items, nextOffset: -1 }, resources());
    refused("memories", { items, nextOffset: null, total: 2 }, resources());
    refused("memories", { items }, resources());
    refused("memories", { items, nextOffset: null }, forMemory());
  });
});

describe("memory writes", () => {
  const approval = { revision: 2, principalId: "account-1", approvedAt: NOW };
  const writes: Array<[string, KnowledgeMemory, ResolvedResources]> = [
    ["create_memory", memory("memory-new"), resources()],
    ["update_memory", memory("memory-1", { revision: 2, title: "Changed" }), forMemory()],
    ["approve_memory", memory("memory-1", { revision: 2, approval }), forMemory()],
    ["archive_memory", memory("memory-1", { revision: 2, status: "archived" }), forMemory()],
    ["restore_memory", memory("memory-1", { revision: 3 }), forMemory()],
    ["supersede_memory", memory("memory-1", { revision: 2, status: "superseded", supersededBy: { id: "memory-2", revision: 4 }, approval: { ...approval, revision: 1 } }),
      forMemory("memory-1", { replacement: recordSlot("memory", "memory-2") })],
  ];

  it("releases the complete candidate of each write as { value }", () => {
    for (const [name, value, slots] of writes) expect(project(name, { value }, slots)).toEqual({ value });
    // An imported note keeps its stored fields when approved; its reading is never part of a write.
    const { reading: _reading, ...stored } = imported("memory-1");
    void _reading;
    const value = { ...stored, revision: 2, approval };
    expect(project("approve_memory", { value }, forMemory())).toEqual({ value });
  });

  it("refuses a result that is not exactly { value } with a written memory", () => {
    for (const [name, value, slots] of writes) {
      refused(name, value, slots);
      refused(name, { value, replayed: false }, slots);
      refused(name, { value: { ...value, reading: { kind: "imported-note", bodyFormat: "text", summary: null } } }, slots);
      refused(name, { value: { ...value, projectId: OTHER } }, slots);
      refused(name, { value: { ...value, extra: true } }, slots);
    }
  });

  it("refuses a write that does not match its operation", () => {
    refused("create_memory", { value: memory("memory-new") }, forMemory("memory-new"));
    refused("create_memory", { value: memory("memory-new", { revision: 2 }) }, resources());
    refused("create_memory", { value: memory("memory-new", { approval: { ...approval, revision: 1 } }) }, resources());
    refused("update_memory", { value: memory("memory-2", { revision: 2 }) }, forMemory("memory-1"));
    refused("update_memory", { value: memory("memory-1", { revision: 1 }) }, forMemory("memory-1"));
    refused("update_memory", { value: memory("memory-1", { revision: 2 }) }, resources());
    refused("update_memory", { value: memory("memory-1", { revision: 2, approval }) }, forMemory());
    refused("approve_memory", { value: memory("memory-1", { revision: 2 }) }, forMemory());
    refused("approve_memory", { value: memory("memory-1", { revision: 2, approval: { ...approval, revision: 1 } }) }, forMemory());
    refused("archive_memory", { value: memory("memory-1", { revision: 2 }) }, forMemory());
    refused("restore_memory", { value: memory("memory-1", { revision: 2, status: "archived" }) }, forMemory());
    refused("approve_memory", { value: memory("memory-1", { revision: 2, approval }) }, resources({ record: recordSlot("task", "memory-1") }));
  });

  it("checks both memories of a replacement", () => {
    const value = memory("memory-1", { revision: 2, status: "superseded", supersededBy: { id: "memory-2", revision: 4 } });
    const replacement = (slot: unknown) => forMemory("memory-1", { replacement: slot });
    expect(project("supersede_memory", { value }, replacement(recordSlot("memory", "memory-2")))).toEqual({ value });
    refused("supersede_memory", { value }, forMemory("memory-1"));
    refused("supersede_memory", { value }, replacement(recordSlot("memory", "memory-3")));
    refused("supersede_memory", { value }, replacement(recordSlot("memory", "memory-2", OTHER)));
    refused("supersede_memory", { value }, replacement({ ...recordSlot("memory", "memory-2"), projectId: OTHER }));
    refused("supersede_memory", { value }, replacement(recordSlot("task", "memory-2")));
    refused("supersede_memory", { value: { ...value, supersededBy: { id: "memory-1", revision: 2 } } }, replacement(recordSlot("memory", "memory-1")));
    refused("supersede_memory", { value: { ...value, status: "active" } }, replacement(recordSlot("memory", "memory-2")));
    refused("supersede_memory", { value: { ...value, supersededBy: null } }, replacement(recordSlot("memory", "memory-2")));
    refused("supersede_memory", { value }, resources({ record: recordSlot("memory", "memory-3"), replacement: recordSlot("memory", "memory-2") }));
  });
});

describe("search", () => {
  const hits: KnowledgeSearchHit[] = [
    { id: "thread-1", projectId: P, kind: "thread", title: "Thread", excerpt: "…body…", matchSource: "body", revision: 1, status: "active", updatedAt: NOW, threadId: null },
    { id: "reply-1", projectId: P, kind: "reply", title: "Thread", excerpt: "Reply", matchSource: "metadata", revision: 1, status: "active", updatedAt: NOW, threadId: "thread-1" },
    { id: "task-1", projectId: P, kind: "task", title: "Task", excerpt: "", matchSource: "title", revision: 2, status: "in_progress", updatedAt: NOW, threadId: null },
    { id: "Imported note 1", projectId: P, kind: "memory", title: "Note", excerpt: "Fact", revision: 1, status: "superseded", updatedAt: NOW, threadId: null,
      reading: { kind: "imported-note", bodyFormat: "manifest", summary: "Summary" } },
    { id: "memory-1", projectId: P, kind: "memory", title: "Memory", excerpt: "Fact", revision: 1, status: "active", updatedAt: NOW, threadId: null },
  ];

  it("releases a page of hits of every kind, readings included", () => {
    const value = { items: hits, nextOffset: null };
    expect(project("search", value, resources())).toEqual(value);
  });

  it("refuses mixed-project results and hits that do not fit their kind", () => {
    const page = (items: unknown[]) => ({ items, nextOffset: null });
    refused("search", page([...hits, { ...hits[4], id: "memory-9", projectId: OTHER }]), resources());
    refused("search", page([{ ...hits[0], reading: { kind: "imported-note", bodyFormat: "text", summary: null } }]), resources());
    refused("search", page([{ ...hits[1], threadId: null }]), resources());
    refused("search", page([{ ...hits[2], threadId: "thread-1" }]), resources());
    refused("search", page([{ ...hits[0], status: "open" }]), resources());
    refused("search", page([{ ...hits[2], status: "active" }]), resources());
    refused("search", page([{ ...hits[4], status: "open" }]), resources());
    refused("search", page([{ ...hits[4], kind: "attachment" }]), resources());
    refused("search", page([{ ...hits[4], body: "Fact" }]), resources());
    refused("search", page([{ ...hits[4], matchSource: "secret" }]), resources());
    refused("search", page([hits[4], hits[4]]), resources());
    refused("search", page(hits), forMemory());
  });
});

describe("task_context", () => {
  it("releases the service's context with every group, evidence and a supersession history", () => {
    const value = context();
    expect(value.decisions.map(item => item.id)).toEqual(["decision-1"]);
    expect(value.proposals.map(item => item.id)).toEqual(["proposal-1"]);
    expect(value.openQuestions.map(item => item.id)).toEqual(["question-1"]);
    expect(value.evidence).toHaveLength(1);
    expect(value.supersessionHistory?.chains[0]?.predecessors.map(item => item.id)).toEqual(["old-1", "old-2"]);
    expect(project("task_context", value, forTask())).toEqual(value);
    const plain = context(false);
    expect(plain.supersessionHistory).toBeUndefined();
    expect(project("task_context", plain, forTask())).toEqual(plain);
  });

  it("accepts a chain at the depth bound", () => {
    const chain = Array.from({ length: 8 }, (_, index) => predecessor(`p-${index + 1}`, index === 0 ? "decision-1" : `p-${index}`));
    const value = withChain(context(), chain);
    expect(project("task_context", value, forTask())).toEqual(value);
  });

  it("refuses a context of another project or another task", () => {
    const value = context();
    refused("task_context", value, resources());
    refused("task_context", value, forTask("task-2"));
    refused("task_context", value, resources({ record: recordSlot("memory", "task-1") }));
    refused("task_context", value, resources({ record: recordSlot("task", "task-1", OTHER) }));
    refused("task_context", { ...value, projectId: OTHER }, forTask());
    refused("task_context", { ...value, task: { ...value.task, projectId: OTHER } }, forTask());
    refused("task_context", { ...value, taskHref: knowledgeSourceHref(OTHER, { kind: "task", id: "task-1", revision: 2 }) }, forTask());
  });

  it("refuses rows and links of another project anywhere in the context", () => {
    const value = context();
    const forged = (change: (copy: KnowledgeTaskContext) => void) => { const copy = clone(value); change(copy); return copy; };
    refused("task_context", forged(copy => { copy.decisions[0]!.projectId = OTHER; }), forTask());
    refused("task_context", forged(copy => { copy.proposals[0]!.href = knowledgeSourceHref(OTHER, { kind: "memory", id: "proposal-1", revision: 1 }); }), forTask());
    refused("task_context", forged(copy => { copy.openQuestions.push({ ...copy.openQuestions[0]!, id: "foreign-1", projectId: OTHER }); }), forTask());
    refused("task_context", forged(copy => {
      const state = copy.decisions[0]!.sourceStates.find(item => item.source.kind === "reply")!;
      state.href = knowledgeSourceHref(OTHER, state.source, "thread-1");
    }), forTask());
    refused("task_context", forged(copy => { copy.evidence[0]!.href = knowledgeSourceHref(OTHER, copy.evidence[0]!.source); }), forTask());
    refused("task_context", forged(copy => { copy.supersessionHistory!.chains[0]!.predecessors[0]!.projectId = OTHER; }), forTask());
    refused("task_context", forged(copy => {
      const state = copy.decisions[0]!.sourceStates.find(item => item.source.kind === "external")!;
      state.href = "https://example.com/other";
    }), forTask());
    refused("task_context", forged(copy => {
      const state = copy.decisions[0]!.sourceStates.find(item => item.source.kind === "repository")!;
      state.currentRevision = 1;
    }), forTask());
  });

  it("refuses groups, readings and forged fields that the service never produces", () => {
    const value = context();
    const forged = (change: (copy: KnowledgeTaskContext) => void) => { const copy = clone(value); change(copy); return copy; };
    refused("task_context", forged(copy => { copy.decisions.push(copy.proposals[0]!); }), forTask());
    refused("task_context", forged(copy => { copy.proposals.push(copy.openQuestions[0]!); }), forTask());
    refused("task_context", forged(copy => { copy.openQuestions.push(copy.decisions[0]!); }), forTask());
    refused("task_context", forged(copy => { Object.assign(copy.decisions[0]!, { reading: { kind: "imported-note", bodyFormat: "text", summary: null } }); }), forTask());
    refused("task_context", forged(copy => { Object.assign(copy.decisions[0]!, { body: "Full body" }); }), forTask());
    refused("task_context", forged(copy => { Object.assign(copy.task, { description: "Full description" }); }), forTask());
    refused("task_context", forged(copy => { Object.assign(copy.page, { total: 3 }); }), forTask());
    refused("task_context", forged(copy => { Object.assign(copy.supersessionHistory!.chains[0]!, { secret: true }); }), forTask());
    refused("task_context", forged(copy => { Object.assign(copy, { secret: true }); }), forTask());
    refused("task_context", forged(copy => { copy.fingerprint = copy.fingerprint.toUpperCase(); }), forTask());
    refused("task_context", forged(copy => { copy.page.limit = 2; }), forTask());
    refused("task_context", forged(copy => { copy.nextOffset = 0; }), forTask());
    refused("task_context", forged(copy => { copy.decisions[0]!.excerpt = "x".repeat(2401); }), forTask());
    refused("task_context", forged(copy => { copy.scope = "x".repeat(8001); }), forTask());
  });

  it("refuses a supersession history that breaks its bounds or its chain", () => {
    const value = context();
    const forged = (change: (copy: KnowledgeTaskContext) => void) => { const copy = clone(value); change(copy); return copy; };
    refused("task_context", forged(copy => { copy.supersessionHistory!.maxDepth = 9; }), forTask());
    refused("task_context", forged(copy => { copy.supersessionHistory!.maxItems = 51; }), forTask());
    refused("task_context", forged(copy => { copy.supersessionHistory!.maxBytes = 65_536; }), forTask());
    refused("task_context", forged(copy => { copy.supersessionHistory!.chains[0]!.decisionId = "proposal-1"; }), forTask());
    refused("task_context", forged(copy => { copy.supersessionHistory!.chains.push(clone(copy.supersessionHistory!.chains[0]!)); }), forTask());
    refused("task_context", forged(copy => { copy.supersessionHistory!.chains[0]!.predecessors.reverse(); }), forTask());
    refused("task_context", forged(copy => { copy.supersessionHistory!.chains[0]!.predecessors[0]!.status = "active"; }), forTask());
    refused("task_context", withChain(value, [predecessor("p-1", "elsewhere")]), forTask());
    refused("task_context", withChain(value, [predecessor("p-1", "decision-1"), predecessor("p-1", "decision-1")]), forTask());
    const tooDeep = Array.from({ length: 9 }, (_, index) => predecessor(`p-${index + 1}`, index === 0 ? "decision-1" : `p-${index}`));
    refused("task_context", withChain(value, tooDeep), forTask());
    refused("task_context", withChain(value, Array.from({ length: 51 }, (_, index) => predecessor(`p-${index}`, "decision-1"))), forTask());
    const wide = Array.from({ length: 20 }, (_, index) => predecessor(`p-${index}`, "decision-1", "x".repeat(2000)));
    expect(Buffer.byteLength(JSON.stringify(withChain(value, wide).supersessionHistory))).toBeGreaterThan(KNOWLEDGE_HISTORY_MAX_BYTES);
    refused("task_context", withChain(value, wide), forTask());
  });

  it("refuses a context above 256 KiB", () => {
    const value = clone(context(false));
    const url = `https://example.com/${"x".repeat(1900)}`;
    const states = Array.from({ length: 100 }, () => ({ href: url, source: { kind: "external" as const, label: "Doc", url }, currentRevision: null, stale: false, inactive: false }));
    value.proposals[0]!.sourceStates = states;
    value.openQuestions[0]!.sourceStates = states;
    expect(Buffer.byteLength(JSON.stringify(value))).toBeGreaterThan(KNOWLEDGE_CONTEXT_MAX_BYTES);
    refused("task_context", value, forTask());
  });
});

describe("check_context_export", () => {
  const value = { current: true, fingerprint: "f".repeat(64), generatedAt: NOW };

  it("releases the check of the named task", () => {
    const real = read<typeof value>("check_context_export", { projectId: P, taskId: "task-1", fingerprint: "0".repeat(64) });
    expect(real.current).toBe(false);
    expect(project("check_context_export", real, forTask())).toEqual(real);
    expect(project("check_context_export", value, forTask())).toEqual(value);
  });

  it("refuses a check without the resolved task", () => {
    refused("check_context_export", value, resources());
  });

  it("refuses forged fields and a task of another kind or project", () => {
    refused("check_context_export", { ...value, projectId: P }, forTask());
    refused("check_context_export", { ...value, fingerprint: "F".repeat(64) }, forTask());
    refused("check_context_export", { ...value, current: "true" }, forTask());
    refused("check_context_export", { current: true, fingerprint: value.fingerprint }, forTask());
    refused("check_context_export", value, resources({ record: recordSlot("memory", "task-1") }));
    refused("check_context_export", value, resources({ record: recordSlot("task", "task-1", OTHER) }));
    refused("check_context_export", value, resources({ record: recordSlot("task", "task-1"), replacement: recordSlot("task", "task-2") }));
  });
});

describe("export_context", () => {
  it("releases a JSON export whose content is the projected context", () => {
    const value = exported("json");
    expect(JSON.parse(value.content)).toEqual(context());
    expect(project("export_context", value, forTask())).toEqual(value);
  });

  it("releases a Markdown export, inert prose that mentions another project included", () => {
    const value = exported("markdown");
    expect(value.content).toContain("&amp;knowledgeProject=project\\-2");
    expect(project("export_context", value, forTask())).toEqual(value);
  });

  it("refuses an export of another project or task, or without the resolved task", () => {
    for (const format of ["json", "markdown"] as const) {
      const value = exported(format);
      refused("export_context", value, resources());
      refused("export_context", value, forTask("task-2"));
      refused("export_context", { ...value, projectId: OTHER }, forTask());
      refused("export_context", value, resources({ project: projectSlot(OTHER), record: recordSlot("task", "task-1", OTHER) }));
      refused("export_context", value, resources({ record: recordSlot("memory", "task-1") }));
      refused("export_context", { ...value, secret: true }, forTask());
      refused("export_context", { ...value, formatVersion: 2 }, forTask());
    }
  });

  it("projects the serialized JSON context too", () => {
    const value = exported("json");
    const inner = JSON.parse(value.content) as KnowledgeTaskContext;
    const withContent = (change: (copy: KnowledgeTaskContext) => void) => {
      const copy = clone(inner);
      change(copy);
      return { ...value, content: JSON.stringify(copy, null, 2) };
    };
    expect(project("export_context", withContent(() => undefined), forTask())).toEqual(value);
    refused("export_context", withContent(copy => { copy.projectId = OTHER; }), forTask());
    refused("export_context", withContent(copy => { copy.decisions[0]!.projectId = OTHER; }), forTask());
    refused("export_context", withContent(copy => { copy.evidence[0]!.href = knowledgeSourceHref(OTHER, copy.evidence[0]!.source); }), forTask());
    refused("export_context", withContent(copy => { Object.assign(copy.decisions[0]!, { body: "Full body" }); }), forTask());
    refused("export_context", withContent(copy => { copy.task.id = "task-2"; }), forTask());
    refused("export_context", withContent(copy => { copy.generatedAt = "2026-12-21T10:00:00.000Z"; }), forTask());
    refused("export_context", withContent(copy => { copy.nextOffset = 5; }), forTask());
    refused("export_context", { ...value, fingerprint: "0".repeat(64) }, forTask());
    // Only the exact two-space spelling: no compact form, duplicate keys or a `__proto__` key.
    refused("export_context", { ...value, content: JSON.stringify(inner) }, forTask());
    refused("export_context", { ...value, content: value.content.replace("{\n", `{\n  "projectId": "${OTHER}",\n`) }, forTask());
    refused("export_context", { ...value, content: value.content.replace("{\n", `{\n  "__proto__": {},\n`) }, forTask());
    refused("export_context", { ...value, content: "not json" }, forTask());
  });

  it("checks the Markdown header and every generated link", () => {
    const value = exported("markdown");
    const content = (text: string) => ({ ...value, content: text });
    refused("export_context", content(value.content.replace(`Project: ${P}`, `Project: ${OTHER}`)), forTask());
    refused("export_context", content(value.content.replace("Task: task-1 (revision 2)", "Task: task-2 (revision 2)")), forTask());
    refused("export_context", content(value.content.replace(`Fingerprint: ${value.fingerprint}`, `Fingerprint: ${"0".repeat(64)}`)), forTask());
    refused("export_context", content(value.content.replace("Next offset: none", "Next offset: 25")), forTask());
    refused("export_context", content(value.content.replace(`Generated: ${NOW}`, "Generated: 2026-12-21T10:00:00.000Z")), forTask());
    refused("export_context", content(`Preamble\n\n${value.content}`), forTask());
    const foreign = knowledgeSourceHref(OTHER, { kind: "memory", id: "foreign-1", revision: 1 });
    refused("export_context", content(`${value.content}\n\n[Open memory](${foreign})`), forTask());
    refused("export_context", content(value.content.replace(/\[Open memory\]\([^)]*\)/, `[Open memory](${foreign})`)), forTask());
  });

  it("refuses an export above 256 KiB", () => {
    const value = exported("markdown");
    const large = { ...value, content: `${value.content}\n\n${"> x\n".repeat(70_000)}` };
    expect(Buffer.byteLength(JSON.stringify(large))).toBeGreaterThan(KNOWLEDGE_CONTEXT_MAX_BYTES);
    refused("export_context", large, forTask());
  });
});

describe("export_context with imported record IDs", () => {
  // Imported IDs: a line break, a heading, a link into another project and HTML; parentheses and
  // `&knowledgeProject=`; non-ASCII with markup; CR line breaks with a reference definition; a bare `www.` host.
  const TASK = "Imported task (1)\n# Heading [x](?view=knowledge&knowledgeProject=project-2&knowledgeTab=backlog&record=t) <b>x</b>";
  const DECISION = "a b(c)\n&knowledgeProject=project-2&knowledgeTab=memory&record=m";
  const PROPOSAL = "zażółć 🙂*_~`|";
  const OLD = "old\r\n[y]: ?knowledgeProject=project-2\r(";
  const OLDER = "www.example.com";

  /** `proposals` adds active notes, citing the task, after the imported proposal. */
  function importedStore(proposals: readonly string[] = []): KnowledgeStore {
    const task = { id: TASK, projectId: P, title: "Task", description: "Scope", status: "open", priority: "next", revision: 2, createdBy: "hub-importer", createdAt: NOW, updatedAt: NOW };
    const cites: KnowledgeSource[] = [{ kind: "task", id: TASK, revision: 2 }];
    const approval = { revision: 1, principalId: "account-1", approvedAt: NOW };
    const memories: KnowledgeMemory[] = [
      memory(DECISION, { category: "decision", approval, sources: cites }),
      memory(PROPOSAL, { sources: cites }),
      ...proposals.map(id => memory(id, { sources: cites })),
      memory(OLD, { category: "decision", status: "superseded", supersededBy: { id: DECISION, revision: 1 }, approval, sources: cites }),
      memory(OLDER, { category: "decision", status: "superseded", supersededBy: { id: OLD, revision: 1 }, sources: [external] }),
    ];
    const store = {
      getTask: (projectId: string, id: string) => (projectId === P && id === TASK ? task : null),
      getMemory: (projectId: string, id: string) => memories.find(value => value.projectId === projectId && value.id === id) ?? null,
      getThread: () => null, getReply: () => null,
      taskChangedOnlyByState: () => false,
      listMemories: (projectId: string, limit: number, offset: number, _query: string, includeInactive: boolean, taskId?: string) => {
        const items = memories.filter(value => value.projectId === projectId && (includeInactive || value.status === "active")
          && (!taskId || value.sources.some(source => source.kind === "task" && source.id === taskId)));
        return { items: items.slice(offset, offset + limit), nextOffset: items.length > offset + limit ? offset + limit : null };
      },
      listSupersededPredecessors: (projectId: string, replacementId: string, limit: number) => {
        const items = memories.filter(value => value.projectId === projectId && value.status === "superseded" && value.supersededBy?.id === replacementId);
        return { items: items.slice(0, limit), nextOffset: items.length > limit ? limit : null };
      },
      listRelations: () => ({ items: [], nextOffset: null }),
    };
    return store as unknown as KnowledgeStore;
  }
  const input = { projectId: P, taskId: TASK, includeSuperseded: true };
  const importedExport = (format: "json" | "markdown", proposals: readonly string[] = []) =>
    runKnowledgeContent(importedStore(proposals), { operation: "export_context", input: { ...input, format } } as never, scope) as unknown as KnowledgeExport;
  const forImported = () => forTask(TASK);
  const memoryLink = (id: string, projectName = P) => knowledgeMarkdownLinkTarget(knowledgeSourceHref(projectName, { kind: "memory", id, revision: 1 }));

  it("releases the Markdown export of every imported ID unchanged, with links that decode to this project", () => {
    const value = importedExport("markdown");
    expect(project("export_context", value, forImported())).toEqual(value);
    expect(value.content).toContain(`Task: ${knowledgeMarkdownId(TASK)} (revision 2)`);
    for (const id of [DECISION, PROPOSAL]) expect(value.content).toContain(`\n\nID: ${knowledgeMarkdownId(id)}; revision: 1; truncated: false\n\n[Open memory](${memoryLink(id)})\n\n`);
    for (const id of [OLD, OLDER]) expect(value.content).toContain(`\n\n[Open superseded memory](${memoryLink(id)})\n\n`);
    const records = [...value.content.matchAll(/^\[Open [a-z ]+\]\(\?([^()\s]+)\)$/gm)].map(match => {
      const query = new URLSearchParams(match[1]);
      expect(query.getAll("knowledgeProject")).toEqual([P]);
      return query.get("record");
    });
    expect(records).toEqual([TASK, DECISION, PROPOSAL, OLD, OLDER]);
  });

  it("releases the JSON export with the raw IDs and the unchanged in-app links", () => {
    const value = importedExport("json");
    expect(project("export_context", value, forImported())).toEqual(value);
    const inner = JSON.parse(value.content) as KnowledgeTaskContext;
    expect(inner.task.id).toBe(TASK);
    expect(inner.taskHref).toBe(knowledgeSourceHref(P, { kind: "task", id: TASK, revision: 2 }));
    expect(inner.decisions.map(item => [item.id, item.href])).toEqual([[DECISION, knowledgeSourceHref(P, { kind: "memory", id: DECISION, revision: 1 })]]);
    expect(inner.supersessionHistory?.chains[0]!.predecessors.map(item => item.id)).toEqual([OLD, OLDER]);
  });

  it("refuses a raw or non-canonical ID spelling", () => {
    const value = importedExport("markdown");
    const content = (text: string) => ({ ...value, content: text });
    const swap = (from: string, to: string) => { expect(value.content).toContain(from); return content(value.content.replace(from, to)); };
    // The raw IDs the export used to write.
    refused("export_context", swap(`Task: ${knowledgeMarkdownId(TASK)} (`, `Task: ${TASK} (`), forImported());
    refused("export_context", swap(`ID: ${knowledgeMarkdownId(DECISION)};`, `ID: ${DECISION};`), forImported());
    refused("export_context", swap(`ID: ${knowledgeMarkdownId(PROPOSAL)};`, `ID: ${OLDER};`), forImported());
    // Another spelling of the same ID, or an ID that does not decode.
    refused("export_context", swap(`ID: ${knowledgeMarkdownId(PROPOSAL)};`, `ID: ${encodeURIComponent(PROPOSAL)};`), forImported());
    refused("export_context", swap(`ID: ${knowledgeMarkdownId(DECISION)};`, "ID: a%2;"), forImported());
    const ordinary = exported("markdown");
    expect(ordinary.content).toContain("ID: decision-1;");
    refused("export_context", { ...ordinary, content: ordinary.content.replace("ID: decision-1;", "ID: decision%2D1;") }, forTask());
  });

  it("refuses a link whose target keeps a parenthesis, is spelled differently or leaves the project", () => {
    const value = importedExport("markdown");
    const swap = (from: string, to: string) => { expect(value.content).toContain(from); return { ...value, content: value.content.replace(from, to) }; };
    const raw = knowledgeSourceHref(P, { kind: "memory", id: DECISION, revision: 1 });
    expect(raw).toContain("(");
    refused("export_context", swap(`(${memoryLink(DECISION)})`, `(${raw})`), forImported());
    // `%2528` decodes to another valid ID, with a literal `%28`, than the one the ID line shows.
    refused("export_context", swap(`(${memoryLink(DECISION)})`, `(${memoryLink(DECISION).replace("%28", "%2528")})`), forImported());
    refused("export_context", swap(`(${memoryLink(DECISION)})`, `(${memoryLink(DECISION, OTHER)})`), forImported());
    refused("export_context", swap(`(${memoryLink(OLD)})`, `(${memoryLink(OLD, OTHER)})`), forImported());
    refused("export_context", swap(`(${memoryLink(OLD)})`, `(${memoryLink(OLD)}&knowledgeProject=${OTHER})`), forImported());
    // The task link belongs to the header only.
    refused("export_context", swap(`[Open memory](${memoryLink(DECISION)})`, `[Open task](${knowledgeMarkdownLinkTarget(knowledgeSourceHref(P, { kind: "task", id: TASK, revision: 2 }))})`), forImported());
  });

  it("binds each memory link to the ID its preceding line shows", () => {
    const value = importedExport("markdown");
    const swap = (from: string, to: string) => { expect(value.content).toContain(from); return { ...value, content: value.content.replace(from, to) }; };
    // A link to another memory of the project, current or superseded, after the line of the listed one.
    refused("export_context", swap(`[Open memory](${memoryLink(DECISION)})`, `[Open memory](${memoryLink(PROPOSAL)})`), forImported());
    refused("export_context", swap(`[Open superseded memory](${memoryLink(OLD)})`, `[Open superseded memory](${memoryLink(OLDER)})`), forImported());
    // A label of the other section, or a link without its ID line before it.
    refused("export_context", swap(`[Open memory](${memoryLink(PROPOSAL)})`, `[Open superseded memory](${memoryLink(PROPOSAL)})`), forImported());
    refused("export_context", swap(`[Open superseded memory](${memoryLink(OLD)})`, `[Open memory](${memoryLink(OLD)})`), forImported());
    refused("export_context", { ...value, content: `${value.content}\n\n[Open memory](${memoryLink(PROPOSAL)})` }, forImported());
    // Quoted prose spelling the status line does not bind a link that follows the prose.
    const status = value.content.split("\n\n").find(line => line.startsWith("> Status: superseded; ID: "))!;
    expect(status).toContain(`ID: ${knowledgeMarkdownId(OLD).replace(/[._-]/g, "\\$&")}; revision: 1;`);
    refused("export_context", { ...value, content: `${value.content}\n\n${status}\n\n> Prose\n\n[Open superseded memory](${memoryLink(OLD)})` }, forImported());
  });

  it("releases an ID that holds a literal %28 with the link that decodes to it", () => {
    const LITERAL = "literal%28(x)";
    const value = importedExport("markdown", [LITERAL]);
    expect(memoryLink(LITERAL)).toContain("%2528");
    expect(value.content).toContain(`\n\nID: ${knowledgeMarkdownId(LITERAL)}; revision: 1; truncated: false\n\n[Open memory](${memoryLink(LITERAL)})\n\n`);
    expect(project("export_context", value, forImported())).toEqual(value);
    // The decoded link names exactly that ID.
    const link = value.content.split("\n").find(line => line.startsWith("[Open memory]") && line.includes("%2528"))!;
    expect(new URLSearchParams(link.slice("[Open memory](?".length, -1)).get("record")).toBe(LITERAL);
    // The link of the ID with `(` for its literal `%28` is canonical too, but names another record than the listed one.
    refused("export_context", { ...value, content: value.content.replace(`[Open memory](${memoryLink(LITERAL)})`, `[Open memory](${memoryLink("literal((x)")})`) }, forImported());
  });

  it("refuses markup, HTML or a line outside the quotes, whatever project it names", () => {
    const value = importedExport("markdown");
    const own = memoryLink(DECISION);
    const appended = (text: string) => ({ ...value, content: `${value.content}\n\n${text}` });
    for (const text of [
      `> [x](${own})`, `> <a href="?knowledgeProject=${OTHER}">x</a>`, `> [y]: ?knowledgeProject=${OTHER}`, "> \\", "> a & b", "> *x*",
      `[x](${own})`, "# Heading", "Task: other", `<a href="?knowledgeProject=${OTHER}">x</a>`, `Prose\r[Open memory](${own})x`, " > indented",
    ]) refused("export_context", appended(text), forImported());
    // A lone CR inside a quoted line starts an unquoted one.
    refused("export_context", { ...value, content: value.content.replace("\n\n> Memory\n\n", "\n\n> Memory\r# Heading\n\n") }, forImported());
    // Quoted text exactly as the export escapes it is released.
    const quoted = appended("> \\[x\\]\\(y\\) &amp; &lt;b&gt; \\\\ \\_ plain");
    expect(project("export_context", quoted, forImported())).toEqual(quoted);
  });
});

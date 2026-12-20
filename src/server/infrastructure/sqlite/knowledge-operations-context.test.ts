// test-tier: heavy (durable SQLite stores)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ownedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { SqliteStateStore } from "./sqlite-state-store";
import type { AuthenticatedPrincipal } from "@/server/modules/identity";
import {
  KnowledgeError,
  type KnowledgeLegacyMutationContext,
  type KnowledgeMutationContext,
  type KnowledgeOperationsMutationContext,
  type KnowledgeRelation,
  type KnowledgeReply,
  type KnowledgeTask,
  type KnowledgeThread,
} from "@/server/modules/knowledge";
import type { KnowledgeMemory } from "@/shared/contracts/knowledge-memory";
import type { KnowledgeAttachment } from "@/shared/contracts/knowledge-attachments";
import type { TaskCurrentState } from "@/shared/contracts/knowledge-task-state";
import { OPERATOR_PRINCIPAL_ID } from "@/shared/contracts/operator-provenance";

const NOW = "2026-12-20T10:00:00.000Z";
const LATER = "2026-12-20T11:00:00.000Z";
const PROJECT = "project-1";
const stores: SqliteStateStore[] = [];
const directories: string[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** A fresh synthetic installation: the reserved operator row from step 56, one agent and one active project. */
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "worktree-control-knowledge-operations-"));
  directories.push(directory);
  const store = new SqliteStateStore(join(directory, "state.sqlite3"));
  stores.push(store);
  store.savePrincipal({ id: "agent-1", kind: "agent", status: "active" }, "test");
  store.saveKnowledgeProject({ id: PROJECT, name: "Knowledge", status: "active", revision: 1, createdAt: NOW, updatedAt: NOW }, "test");
  const database = ownedFixtureDatabase(store);
  const idempotency = () => database.prepare(`SELECT principal_id, project_id, operation, idempotency_key, request_hash, result_json, created_at
    FROM knowledge_idempotency ORDER BY rowid`).all();
  const history = () => database.prepare(`SELECT record_kind kind, record_id id, operation, principal_id principal, authentication_method method, revision
    FROM knowledge_history history WHERE project_id=? ORDER BY history.id`).all(PROJECT) as Array<{ kind: string; id: string; operation: string; principal: string; method: string; revision: number }>;
  const count = (table: string, id: string) => (database.prepare(`SELECT count(*) total FROM ${table} WHERE id=?`).get(id) as { total: number }).total;
  return { store, idempotency, history, count };
}

const operator: KnowledgeOperationsMutationContext = { via: "operations", projectId: PROJECT, actor: { principalId: OPERATOR_PRINCIPAL_ID, authenticationMethod: "local_socket" } };
const agentOperations: KnowledgeOperationsMutationContext = { via: "operations", projectId: PROJECT, actor: { principalId: "agent-1", authenticationMethod: "agent_token" } };
const agentActor: AuthenticatedPrincipal = { principalId: "agent-1", principalKind: "agent", credentialId: "credential-1", authenticationMethod: "agent_token" };
const legacy = (idempotencyKey: string, hash = "a"): KnowledgeLegacyMutationContext => ({ actor: agentActor, projectId: PROJECT, idempotencyKey, requestHash: hash.repeat(64) });

const thread = (id: string, createdBy: string, title = "Decision"): KnowledgeThread => ({ id, projectId: PROJECT, title, body: "Body", revision: 1, createdBy, createdAt: NOW, updatedAt: NOW });
const reply = (id: string, threadId: string, createdBy: string): KnowledgeReply => ({ id, projectId: PROJECT, threadId, body: "Reply", revision: 1, createdBy, createdAt: NOW, updatedAt: NOW });
const task = (id: string, createdBy: string): KnowledgeTask => ({ id, projectId: PROJECT, title: "Task", description: "", status: "open", priority: "next", revision: 1, createdBy, createdAt: NOW, updatedAt: NOW });
const relation = (id: string, taskId: string, threadId: string, createdBy: string): KnowledgeRelation => ({ id, projectId: PROJECT, type: "derived_from", sourceKind: "task", sourceId: taskId, targetKind: "thread", targetId: threadId, revision: 1, createdBy, createdAt: NOW });
const memory = (id: string, createdBy: string): KnowledgeMemory => ({ id, projectId: PROJECT, title: "Memory", body: "Fact", category: "note", tags: [], legacyId: null, sources: [], status: "active", supersededBy: null, approval: null, revision: 1, createdBy, createdAt: NOW, updatedAt: NOW });
const attachment = (id: string, recordId: string, createdBy: string): KnowledgeAttachment => ({ id, projectId: PROJECT, recordKind: "thread", recordId, filename: "proof.txt", mediaType: "text/plain", size: 8, sha256: "b".repeat(64), createdBy, createdAt: NOW });

describe("Knowledge store operations context", () => {
  it("runs every mutation in its transaction with operator provenance and never touches knowledge_idempotency", () => {
    const f = fixture();
    expect(f.idempotency()).toEqual([]);
    const before = f.history().length;

    expect(f.store.findIdempotentResult("thread.create", operator)).toBeNull();
    expect(f.store.createThread(thread("thread-1", OPERATOR_PRINCIPAL_ID), operator)).toEqual({ value: thread("thread-1", OPERATOR_PRINCIPAL_ID), replayed: false });
    expect(f.store.createReply(reply("reply-1", "thread-1", OPERATOR_PRINCIPAL_ID), operator).replayed).toBe(false);
    expect(f.store.createTask(task("task-1", OPERATOR_PRINCIPAL_ID), operator).replayed).toBe(false);
    const derived = f.store.createTaskFromThread(task("task-2", OPERATOR_PRINCIPAL_ID), relation("relation-1", "task-2", "thread-1", OPERATOR_PRINCIPAL_ID), operator);
    expect(derived.replayed).toBe(false);
    expect(f.store.updateTask({ ...task("task-1", OPERATOR_PRINCIPAL_ID), title: "Renamed", revision: 2, updatedAt: LATER }, 1, operator).replayed).toBe(false);
    const state = { formatVersion: 1 } as unknown as TaskCurrentState;
    expect(f.store.updateTaskState({ ...task("task-2", OPERATOR_PRINCIPAL_ID), status: "in_progress", revision: 2, updatedAt: LATER }, state, 1, operator).replayed).toBe(false);
    expect(f.store.saveMemory(memory("memory-1", OPERATOR_PRINCIPAL_ID), null, "create_memory", operator).replayed).toBe(false);
    expect(f.store.saveMemory({ ...memory("memory-1", OPERATOR_PRINCIPAL_ID), title: "Revised", revision: 2, updatedAt: LATER }, 1, "update_memory", operator).replayed).toBe(false);
    let admitted = 0;
    expect(f.store.saveAttachment(attachment("attachment-1", "thread-1", OPERATOR_PRINCIPAL_ID), operator, () => { admitted += 1; })).toEqual({ value: attachment("attachment-1", "thread-1", OPERATOR_PRINCIPAL_ID), replayed: false });
    expect(admitted).toBe(1);
    const project = f.store.getKnowledgeProject(PROJECT)!;
    expect(f.store.updateKnowledgeProject({ ...project, status: "archived", revision: 2, updatedAt: LATER }, 1, operator).replayed).toBe(false);
    expect(f.store.setKnowledgeProjectRuntimeLink({ projectId: PROJECT, runtimeProjectId: null, linkedAt: LATER, unlinkedAt: LATER }, 2, operator).value.project.revision).toBe(3);

    expect(f.idempotency()).toEqual([]);
    expect(f.history().slice(before).map(row => [row.kind, row.id, row.operation, row.revision, row.principal, row.method])).toEqual([
      ["thread", "thread-1", "created", 1, OPERATOR_PRINCIPAL_ID, "local_socket"],
      ["reply", "reply-1", "created", 1, OPERATOR_PRINCIPAL_ID, "local_socket"],
      ["task", "task-1", "created", 1, OPERATOR_PRINCIPAL_ID, "local_socket"],
      ["task", "task-2", "created", 1, OPERATOR_PRINCIPAL_ID, "local_socket"],
      ["relation", "relation-1", "linked", 1, OPERATOR_PRINCIPAL_ID, "local_socket"],
      ["task", "task-1", "updated", 2, OPERATOR_PRINCIPAL_ID, "local_socket"],
      ["task", "task-2", "updated", 2, OPERATOR_PRINCIPAL_ID, "local_socket"],
      ["memory", "memory-1", "created", 1, OPERATOR_PRINCIPAL_ID, "local_socket"],
      ["memory", "memory-1", "updated", 2, OPERATOR_PRINCIPAL_ID, "local_socket"],
      ["project", PROJECT, "archived", 2, OPERATOR_PRINCIPAL_ID, "local_socket"],
      ["project", PROJECT, "unlinked", 3, OPERATOR_PRINCIPAL_ID, "local_socket"],
    ]);
    // History readers expose the stored author verbatim.
    expect(f.store.listHistory(PROJECT, "thread", "thread-1", 10, 0).items.map(entry => [entry.principalId, entry.authenticationMethod])).toEqual([[OPERATOR_PRINCIPAL_ID, "local_socket"]]);
    expect(f.store.getTask(PROJECT, "task-1")).toMatchObject({ title: "Renamed", revision: 2 });
    expect(JSON.parse(f.store.getTaskStateJson(PROJECT, "task-2")!)).toEqual({ formatVersion: 1 });
    expect(f.store.getMemory(PROJECT, "memory-1")).toMatchObject({ title: "Revised", revision: 2 });
    expect(f.store.getAttachment(PROJECT, "attachment-1")).toMatchObject({ id: "attachment-1", createdBy: OPERATOR_PRINCIPAL_ID });
    expect(f.store.getKnowledgeProject(PROJECT)).toMatchObject({ status: "archived", revision: 3 });
  });

  it("records the offline operator method and an ordinary account verbatim", () => {
    const f = fixture();
    const offline: KnowledgeOperationsMutationContext = { via: "operations", projectId: PROJECT, actor: { principalId: OPERATOR_PRINCIPAL_ID, authenticationMethod: "local_lock" } };
    f.store.createThread(thread("thread-lock", OPERATOR_PRINCIPAL_ID), offline);
    f.store.createThread(thread("thread-agent", "agent-1"), agentOperations);
    expect(f.history().filter(row => row.kind === "thread").map(row => [row.id, row.principal, row.method])).toEqual([
      ["thread-lock", OPERATOR_PRINCIPAL_ID, "local_lock"],
      ["thread-agent", "agent-1", "agent_token"],
    ]);
    expect(f.idempotency()).toEqual([]);
  });

  it("is never a replay and is not influenced by a legacy row of the same principal, project and operation", () => {
    const f = fixture();
    expect(f.store.createThread(thread("thread-legacy", "agent-1"), legacy("same-key")).replayed).toBe(false);
    const retained = f.idempotency();
    expect(retained).toHaveLength(1);

    expect(f.store.findIdempotentResult("thread.create", agentOperations)).toBeNull();
    expect(f.store.createThread(thread("thread-ops-1", "agent-1"), agentOperations)).toEqual({ value: thread("thread-ops-1", "agent-1"), replayed: false });
    // The same operations context again is a new write, not a replay of the previous result.
    expect(f.store.createThread(thread("thread-ops-2", "agent-1"), agentOperations)).toEqual({ value: thread("thread-ops-2", "agent-1"), replayed: false });
    expect(f.count("knowledge_threads", "thread-ops-1")).toBe(1);
    expect(f.count("knowledge_threads", "thread-ops-2")).toBe(1);
    expect(f.idempotency()).toEqual(retained);

    // The legacy row still replays its own result for its own key.
    expect(f.store.createThread(thread("thread-ignored", "agent-1"), legacy("same-key"))).toEqual({ value: thread("thread-legacy", "agent-1"), replayed: true });
    expect(f.count("knowledge_threads", "thread-ignored")).toBe(0);
    expect(f.history().filter(row => row.kind === "thread").map(row => row.id)).toEqual(["thread-legacy", "thread-ops-1", "thread-ops-2"]);
  });

  it("rolls back the record and its history together when any step fails", () => {
    const f = fixture();
    f.store.createThread(thread("thread-1", OPERATOR_PRINCIPAL_ID), operator);
    f.store.createTaskFromThread(task("task-1", OPERATOR_PRINCIPAL_ID), relation("relation-1", "task-1", "thread-1", OPERATOR_PRINCIPAL_ID), operator);
    const before = f.history();

    // Duplicate record ID: the insert fails and no second history row exists.
    expect(() => f.store.createThread(thread("thread-1", OPERATOR_PRINCIPAL_ID, "Other"), operator)).toThrow();
    expect(f.store.getThread(PROJECT, "thread-1")?.title).toBe("Decision");
    // The task insert succeeds, the relation insert fails: the task is rolled back.
    expect(() => f.store.createTaskFromThread(task("task-2", OPERATOR_PRINCIPAL_ID), relation("relation-1", "task-2", "thread-1", OPERATOR_PRINCIPAL_ID), operator)).toThrow();
    expect(f.count("knowledge_tasks", "task-2")).toBe(0);
    // The thread insert succeeds, the history insert fails its author foreign key: the thread is rolled back.
    const unknownAuthor: KnowledgeOperationsMutationContext = { via: "operations", projectId: PROJECT, actor: { principalId: "missing-principal", authenticationMethod: "agent_token" } };
    expect(() => f.store.createThread(thread("thread-2", OPERATOR_PRINCIPAL_ID), unknownAuthor)).toThrow();
    expect(f.count("knowledge_threads", "thread-2")).toBe(0);
    // A refused admission writes no attachment.
    expect(() => f.store.saveAttachment(attachment("attachment-1", "thread-1", OPERATOR_PRINCIPAL_ID), operator, () => { throw new Error("capacity"); })).toThrow("capacity");
    expect(f.store.getAttachment(PROJECT, "attachment-1")).toBeNull();
    // A stale revision changes nothing.
    let conflict: unknown;
    try { f.store.updateTask({ ...task("task-1", OPERATOR_PRINCIPAL_ID), title: "Stale", revision: 3, updatedAt: LATER }, 2, operator); } catch (error) { conflict = error; }
    expect(conflict).toBeInstanceOf(KnowledgeError);
    expect((conflict as KnowledgeError).code).toBe("revision_conflict");
    expect(f.store.getTask(PROJECT, "task-1")).toMatchObject({ title: "Task", revision: 1 });

    expect(f.history()).toEqual(before);
    expect(f.idempotency()).toEqual([]);
  });

  it("refuses a mixed, unknown or inconsistent marker before any read or write", () => {
    const f = fixture();
    f.store.createThread(thread("thread-legacy", "agent-1"), legacy("key"));
    const retained = f.idempotency();
    const before = f.history();
    const refused = [
      { ...operator, idempotencyKey: "key", requestHash: "a".repeat(64) },
      { ...operator, requestHash: "a".repeat(64) },
      { ...legacy("key"), via: "legacy" },
      { ...legacy("key"), via: "operations" },
      { via: "operations", projectId: PROJECT, actor: { principalId: OPERATOR_PRINCIPAL_ID, authenticationMethod: "agent_token" } },
      { via: "operations", projectId: PROJECT, actor: { principalId: "agent-1", authenticationMethod: "local_socket" } },
      { via: "operations", projectId: PROJECT, actor: { principalId: "agent-1", authenticationMethod: "bearer" } },
      { via: "operations", projectId: PROJECT, actor: { principalId: "", authenticationMethod: "agent_token" } },
      { via: "operations", projectId: "", actor: { principalId: "agent-1", authenticationMethod: "agent_token" } },
      { via: "operations", projectId: PROJECT, actor: null },
    ] as unknown as KnowledgeMutationContext[];
    for (const context of refused) {
      expect(() => f.store.findIdempotentResult("thread.create", context)).toThrow(TypeError);
      expect(() => f.store.createThread(thread("thread-refused", "agent-1"), context)).toThrow(TypeError);
    }
    expect(f.count("knowledge_threads", "thread-refused")).toBe(0);
    expect(f.history()).toEqual(before);
    expect(f.idempotency()).toEqual(retained);
  });

  it("keeps the legacy context's idempotency record, replay and conflict unchanged", () => {
    const f = fixture();
    const first = f.store.createThread(thread("thread-1", "agent-1"), legacy("key-1"));
    expect(first).toEqual({ value: thread("thread-1", "agent-1"), replayed: false });
    expect(f.idempotency()).toEqual([expect.objectContaining({
      principal_id: "agent-1", project_id: PROJECT, operation: "thread.create", idempotency_key: "key-1",
      request_hash: "a".repeat(64), result_json: JSON.stringify(thread("thread-1", "agent-1")),
    })]);
    expect(f.store.findIdempotentResult("thread.create", legacy("key-1"))).toEqual({ value: thread("thread-1", "agent-1"), replayed: true });
    expect(f.store.createThread(thread("thread-2", "agent-1"), legacy("key-1"))).toEqual({ value: thread("thread-1", "agent-1"), replayed: true });
    let conflict: unknown;
    try { f.store.createThread(thread("thread-3", "agent-1"), legacy("key-1", "c")); } catch (error) { conflict = error; }
    expect(conflict).toBeInstanceOf(KnowledgeError);
    expect((conflict as KnowledgeError).code).toBe("idempotency_conflict");
    expect(f.count("knowledge_threads", "thread-2") + f.count("knowledge_threads", "thread-3")).toBe(0);
    expect(f.idempotency()).toHaveLength(1);
    expect(f.history().filter(row => row.kind === "thread").map(row => [row.id, row.principal, row.method])).toEqual([["thread-1", "agent-1", "agent_token"]]);
  });
});

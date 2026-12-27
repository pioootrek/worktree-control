// test-tier: heavy (durable SQLite stores)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { tokenModeIdentity } from "@/server/infrastructure/sqlite/fixtures/token-mode-identity";
import { SqliteStateStore } from "@/server/infrastructure/sqlite/sqlite-state-store";
import { ownedFixtureDatabase } from "@/server/unmanaged-sqlite-fixture";
import type { KnowledgeAttachment } from "@/shared/contracts/knowledge-attachments";
import type { KnowledgeMemory } from "@/shared/contracts/knowledge-memory";
import { TASK_STATE_MAX_BYTES, type KnowledgeContentTaskStateView, type TaskCurrentState, type TaskStateInput } from "@/shared/contracts/knowledge-task-state";
import { OPERATOR_PRINCIPAL_ID, type KnowledgeProvenanceMethod } from "@/shared/contracts/operator-provenance";
import type { KnowledgeContentScope } from "./content-scope";
import type { KnowledgeOperationsMutationContext, KnowledgeReply, KnowledgeTask, KnowledgeThread } from "./contracts";
import { KnowledgeError } from "./knowledge-error";
import { OWNER_CONSENT_METHODS } from "./task-state-assessment";
import * as taskStateModule from "./task-state-service";
import type { TaskStateContentRequest } from "./task-state-service";
import { humanAccounts } from "../../../../tests/support/stored-state";

const { readTaskStateView, runTaskStateContent } = taskStateModule;

/**
 * D3-2a: `knowledge.task_state` and `knowledge.update_task_state` as the
 * operations runner calls them (`runTaskStateContent`), over the real SQLite
 * store. The runner's authorization, replay and notifications are out of
 * scope; this file covers the service invariants it relies on: project-scoped
 * references, the complete candidate before the single write, server
 * attribution, and consent that a state write never confers.
 */

const NOW = "2026-12-20T10:00:00.000Z";
const LATER = "2026-12-20T11:00:00.000Z";
const A = "project-a";
const B = "project-b";
const TASK = "task-a";
type Actor = KnowledgeOperationsMutationContext["actor"];

const stores: SqliteStateStore[] = [];
const directories: string[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const thread = (id: string, projectId: string): KnowledgeThread => ({ id, projectId, title: "Decision", body: "Body", revision: 1, createdBy: "agent-1", createdAt: NOW, updatedAt: NOW });
const reply = (id: string, projectId: string, threadId: string): KnowledgeReply => ({ id, projectId, threadId, body: "Reply", revision: 1, createdBy: "agent-1", createdAt: NOW, updatedAt: NOW });
const task = (id: string, projectId: string): KnowledgeTask => ({ id, projectId, title: "Task", description: "Deliver it", status: "open", priority: "next", revision: 1, createdBy: "agent-1", createdAt: NOW, updatedAt: NOW });
const memory = (id: string, projectId: string, category: KnowledgeMemory["category"]): KnowledgeMemory => ({ id, projectId, title: "Memory", body: "Fact", category, tags: [], legacyId: null, sources: [], status: "active", supersededBy: null, approval: null, revision: 1, createdBy: "agent-1", createdAt: NOW, updatedAt: NOW });
const attachment = (id: string, projectId: string, recordKind: KnowledgeAttachment["recordKind"], recordId: string): KnowledgeAttachment => ({ id, projectId, recordKind, recordId, filename: "proof.txt", mediaType: "text/plain", size: 8, sha256: "b".repeat(64), createdBy: "agent-1", createdAt: NOW });

/**
 * Two active projects with parallel records. Project A holds the task under
 * test and every record it may cite; project B holds a record of each kind
 * that A must treat as absent.
 */
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "worktree-control-task-state-content-"));
  directories.push(directory);
  const store = new SqliteStateStore(join(directory, "state.sqlite3"));
  stores.push(store);
  const installation = tokenModeIdentity(store).installation.principalId;
  store.savePrincipal({ id: "agent-1", kind: "agent", status: "active" }, "test");
  humanAccounts(store).createHumanPrincipal({ id: "human-1", kind: "human", status: "active" }, "fixture");
  const actors = {
    human: { principalId: "human-1", authenticationMethod: "provider_session" },
    agent: { principalId: "agent-1", authenticationMethod: "agent_token" },
    installation: { principalId: installation, authenticationMethod: "installation_token" },
    socket: { principalId: OPERATOR_PRINCIPAL_ID, authenticationMethod: "local_socket" },
    lock: { principalId: OPERATOR_PRINCIPAL_ID, authenticationMethod: "local_lock" },
  } satisfies Record<string, Actor>;
  const context = (projectId: string, actor: Actor = actors.agent): KnowledgeOperationsMutationContext => ({ via: "operations", projectId, actor });
  for (const id of [A, B]) {
    store.saveKnowledgeProject({ id, name: id, status: "active", revision: 1, createdAt: NOW, updatedAt: NOW }, "test");
    const suffix = id === A ? "a" : "b";
    store.createThread(thread(`thread-${suffix}`, id), context(id));
    store.createReply(reply(`reply-${suffix}`, id, `thread-${suffix}`), context(id));
    store.createTask(task(`task-${suffix}`, id), context(id));
    store.createTask(task(`other-${suffix}`, id), context(id));
    store.saveMemory(memory(`decision-${suffix}`, id, "decision"), null, "create_memory", context(id));
    store.saveMemory(memory(`note-${suffix}`, id, "note"), null, "create_memory", context(id));
    store.saveAttachment(attachment(`evidence-${suffix}`, id, "task", `task-${suffix}`), context(id));
    store.saveAttachment(attachment(`thread-file-${suffix}`, id, "thread", `thread-${suffix}`), context(id));
  }
  const database = ownedFixtureDatabase(store);
  const history = (projectId = A) => database.prepare(`SELECT record_kind kind, record_id id, operation, principal_id principal, authentication_method method, revision
    FROM knowledge_history history WHERE project_id=? ORDER BY history.id`).all(projectId) as Array<{ kind: string; id: string; operation: string; principal: string; method: string; revision: number }>;
  const idempotency = () => database.prepare("SELECT * FROM knowledge_idempotency").all();
  const snapshot = () => ({ task: store.getTask(A, TASK), state: store.getTaskStateJson(A, TASK), history: history(), other: history(B), idempotency: idempotency() });
  /** Approves a decision memory with the given provenance, as `approve_memory` stores it. */
  const approve = (id: string, actor: Actor) => {
    const current = store.getMemory(A, id)!;
    const revision = current.revision + 1;
    return store.saveMemory({ ...current, approval: { revision, principalId: actor.principalId, approvedAt: LATER }, revision, updatedAt: LATER }, current.revision, "approve_memory", context(A, actor)).value;
  };
  return { store, actors, context, history, idempotency, snapshot, approve };
}

/** A runner scope that records each candidate it is asked to commit. */
function scope(actor?: Actor, commit?: (candidate: object) => void) {
  const commits: object[] = [];
  const value: KnowledgeContentScope = {
    now: LATER,
    id: () => { throw new Error("A task-state call never creates a record ID."); },
    ...(actor ? { actor } : {}),
    commit: candidate => { commits.push(structuredClone(candidate)); commit?.(candidate); },
  };
  return { commits, scope: value };
}

/** Requests are built from loose inputs so that malformed ones reach the function as the runner would pass them. */
const request = (operation: "task_state" | "update_task_state", input: Record<string, unknown>) => ({ operation, input }) as unknown as TaskStateContentRequest;
const read = (projectId = A, taskId = TASK) => request("task_state", { projectId, taskId });
const update = (state: unknown, extra: Record<string, unknown> = {}) => request("update_task_state", { projectId: A, taskId: TASK, expectedRevision: 1, state, ...extra });

const pr = { kind: "external" as const, label: "PR #1", url: "https://example.invalid/pr/1" };
function baseState(): TaskStateInput {
  return {
    changeNote: "Merged; deployment pending",
    outcome: { known: true, text: "Merged to main", sources: [{ kind: "thread", id: "thread-a", revision: 1 }, { kind: "reply", id: "reply-a", revision: 1 }, pr] },
    blockers: [],
    nextStep: { known: true, action: "Schedule deployment", actor: "owner", sources: [{ kind: "task", id: "other-a", revision: 1 }] },
    ownerDecision: { state: "needed", question: "Deploy this week?", proposalRef: { id: "note-a", revision: 1 } },
    delivery: {
      merge: { known: false },
      ci: { known: false },
      review: { known: false },
      evidence: { applies: true, state: "stored", attachments: ["evidence-a"], observedAt: NOW, sources: [{ kind: "attachment", id: "evidence-a" }] },
      deploy: { applies: false },
    },
  };
}

/** A valid state whose JSON is exactly `target` UTF-8 bytes, padded with external sources (at most 20, URLs at most 2048 characters). */
function stateOfBytes(target: number): TaskStateInput {
  const sources: Array<{ kind: "external"; label: string; url: string }> = [];
  const make = (): TaskStateInput => ({ ...baseState(), outcome: { known: true, text: "x", sources } });
  const size = () => Buffer.byteLength(JSON.stringify(make()), "utf8");
  while (size() + 2000 < target) sources.push({ kind: "external", label: `Log ${sources.length}`, url: `https://example.invalid/${sources.length}/${"a".repeat(1500)}` });
  const last = { kind: "external" as const, label: `Log ${sources.length}`, url: `https://example.invalid/${sources.length}/` };
  sources.push(last);
  last.url += "a".repeat(target - size());
  return make();
}

function failure(call: () => unknown): unknown {
  try { call(); } catch (error) { return error; }
  throw new Error("expected a refusal");
}
/** Everything a caller could observe of a refusal. */
const observed = (error: unknown) => error instanceof KnowledgeError
  ? { name: error.name, code: error.code, message: error.message, currentRevision: error.currentRevision, details: error.details }
  : { name: (error as Error).name, message: (error as Error).message };

describe("runTaskStateContent: update_task_state", () => {
  it.each(["human", "agent", "installation", "socket", "lock"] as const)("commits the complete candidate, writes once with the trusted author (%s) and returns the stored value", who => {
    const f = fixture();
    const actor = f.actors[who];
    const { commits, scope: s } = scope(actor);
    const before = f.history().length;

    const result = runTaskStateContent(f.store, update(baseState(), { status: "in_progress" }), s) as { value: { task: KnowledgeTask; state: TaskCurrentState } };

    expect(Object.keys(result)).toEqual(["value"]);
    expect(commits).toEqual([{ value: result.value }]);
    expect(result.value.task).toEqual({ ...task(TASK, A), status: "in_progress", revision: 2, updatedAt: LATER });
    expect(result.value.state).toEqual({ ...baseState(), formatVersion: 1, taskRevision: 2, statusAtWrite: "in_progress", writtenAt: LATER, writtenBy: actor });
    expect(f.store.getTask(A, TASK)).toEqual(result.value.task);
    expect(JSON.parse(f.store.getTaskStateJson(A, TASK)!)).toEqual(result.value.state);
    // One history row with the author verbatim, no legacy idempotency record, nothing in the other project.
    expect(f.history().slice(before)).toEqual([{ kind: "task", id: TASK, operation: "updated", principal: actor.principalId, method: actor.authenticationMethod, revision: 2 }]);
    expect(f.idempotency()).toEqual([]);
    // The stored state reads back with its attribution.
    const view = runTaskStateContent(f.store, read(), scope().scope) as KnowledgeContentTaskStateView;
    expect(view.stateUnreadable).toBe(false);
    expect(view.state?.writtenBy).toEqual(actor);
  });

  it("is a new write each time, never a replay of an earlier call", () => {
    const f = fixture();
    const first = runTaskStateContent(f.store, update(baseState()), scope(f.actors.agent).scope) as { value: { task: KnowledgeTask } };
    const again = scope(f.actors.agent);
    // The same body at the old revision is a conflict, not the earlier answer.
    expect(observed(failure(() => runTaskStateContent(f.store, update(baseState()), again.scope))))
      .toMatchObject({ code: "revision_conflict", currentRevision: 2 });
    expect(again.commits).toEqual([]);
    const second = runTaskStateContent(f.store, update(baseState(), { expectedRevision: 2 }), scope(f.actors.agent).scope) as { value: { task: KnowledgeTask } };
    expect([first.value.task.revision, second.value.task.revision]).toEqual([2, 3]);
    expect(f.idempotency()).toEqual([]);
  });

  it("takes the author from the scope only: input cannot name a writer, a key or server-owned fields", () => {
    const f = fixture();
    const before = f.snapshot();
    const smuggled: Array<[string, () => TaskStateContentRequest]> = [
      ["writtenBy in the state", () => update({ ...baseState(), writtenBy: f.actors.installation })],
      ["formatVersion in the state", () => update({ ...baseState(), formatVersion: 1, taskRevision: 9 })],
      ["a legacy idempotency key", () => update(baseState(), { idempotencyKey: "key-1" })],
      ["an author field on the input", () => update(baseState(), { actor: f.actors.installation })],
      ["an archived status", () => update(baseState(), { status: "archived" })],
      ["a non-integer revision", () => update(baseState(), { expectedRevision: 1.5 })],
    ];
    for (const [label, build] of smuggled) {
      const { commits, scope: s } = scope(f.actors.agent);
      expect(observed(failure(() => runTaskStateContent(f.store, build(), s))), label).toMatchObject({ code: "invalid_request" });
      expect(commits, label).toEqual([]);
    }
    expect(f.snapshot()).toEqual(before);
  });

  it("refuses a write without a verified author, or with an inconsistent one, before any read or commit", () => {
    const f = fixture();
    const before = f.snapshot();
    const authors: Array<Actor | undefined> = [
      undefined,
      { principalId: "agent-1", authenticationMethod: "local_socket" },
      { principalId: OPERATOR_PRINCIPAL_ID, authenticationMethod: "agent_token" },
      { principalId: "", authenticationMethod: "agent_token" },
      { principalId: "agent-1", authenticationMethod: "bearer" as KnowledgeProvenanceMethod },
    ];
    for (const actor of authors) {
      const { commits, scope: s } = scope(actor);
      expect(failure(() => runTaskStateContent(f.store, update(baseState()), s))).toBeInstanceOf(TypeError);
      expect(commits).toEqual([]);
    }
    expect(f.snapshot()).toEqual(before);
  });

  it("refuses every invalid write before the commit point and changes nothing", () => {
    const f = fixture();
    const before = f.snapshot();
    const big = Array.from({ length: 20 }, (_, index) => ({ kind: "external" as const, label: `Log ${index}`, url: `https://example.invalid/${"a".repeat(1900)}/${index}` }));
    // Exactly the bound as input; the server-owned fields push the stored form over it.
    const atBound = stateOfBytes(TASK_STATE_MAX_BYTES);
    expect(Buffer.byteLength(JSON.stringify(atBound), "utf8")).toBe(TASK_STATE_MAX_BYTES);
    const many = Array.from({ length: 20 }, (_, index) => ({ kind: "external" as const, label: `Link ${index}`, url: `https://example.invalid/${index}` }));
    const cases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      ["stale task revision", { expectedRevision: 2 }, { code: "revision_conflict", currentRevision: 1 }],
      ["missing task", { taskId: "task-missing" }, { code: "not_found" }],
      ["self-citation", { state: { ...baseState(), outcome: { known: true, text: "x", sources: [{ kind: "task", id: TASK, revision: 1 }] } } }, { code: "invalid_request" }],
      ["stale source revision", { state: { ...baseState(), outcome: { known: true, text: "x", sources: [{ kind: "thread", id: "thread-a", revision: 2 }] } } }, { code: "revision_conflict", currentRevision: 1 }],
      ["too many sources", { state: { ...baseState(), outcome: { known: true, text: "x", sources: many },
        nextStep: { known: true, action: "y", actor: "agent", sources: many.map(source => ({ ...source, label: `${source.label} next` })) },
        // 20 + 20 + 20 external sources and the evidence attachment: 61 unique, one over the bound.
        delivery: { ...baseState().delivery, deploy: { applies: true, state: "pending", observedAt: NOW, sources: many.map(source => ({ ...source, label: `${source.label} deploy` })) } } } }, { code: "invalid_request" }],
      ["oversized input state", { state: { ...baseState(), outcome: { known: true, text: "x", sources: big } } }, { code: "invalid_request" }],
      ["oversized stored state", { state: atBound }, { code: "limit_exceeded" }],
      ["evidence of another record in this project", { state: { ...baseState(), delivery: { ...baseState().delivery, evidence: { applies: true, state: "stored", attachments: ["thread-file-a"], observedAt: NOW, sources: [] } } } }, { code: "invalid_request" }],
      ["evidence on the wrong stage", { state: { ...baseState(), delivery: { ...baseState().delivery, deploy: { applies: true, state: "pending", attachments: ["evidence-a"], observedAt: NOW, sources: [] } } } }, { code: "invalid_request" }],
      ["a recorded decision that is a note", { state: { ...baseState(), ownerDecision: { state: "recorded", decisionRef: { id: "note-a", revision: 1 } } } }, { code: "invalid_request" }],
      ["an invalid state", { state: { ...baseState(), changeNote: "" } }, { code: "invalid_request" }],
    ];
    for (const [label, change, expected] of cases) {
      const { commits, scope: s } = scope(f.actors.human);
      const { state, ...extra } = change;
      expect(observed(failure(() => runTaskStateContent(f.store, update(state ?? baseState(), extra), s))), label).toMatchObject(expected);
      expect(commits, label).toEqual([]);
    }
    expect(f.snapshot()).toEqual(before);
  });

  it("refuses an archived project before the commit point", () => {
    const f = fixture();
    const project = f.store.getKnowledgeProject(A)!;
    f.store.updateKnowledgeProject({ ...project, status: "archived", revision: 2, updatedAt: LATER }, 1, f.context(A));
    const before = f.snapshot();
    const { commits, scope: s } = scope(f.actors.human);
    expect(observed(failure(() => runTaskStateContent(f.store, update(baseState()), s)))).toMatchObject({ code: "invalid_request" });
    expect(commits).toEqual([]);
    expect(f.snapshot()).toEqual(before);
  });

  it("writes nothing when the commit point refuses", () => {
    const f = fixture();
    const before = f.snapshot();
    const { commits, scope: s } = scope(f.actors.human, () => { throw new Error("commit refused"); });
    expect(() => runTaskStateContent(f.store, update(baseState()), s)).toThrow("commit refused");
    expect(commits).toHaveLength(1);
    expect(f.snapshot()).toEqual(before);
  });

  it("treats another project's record exactly as a missing one, whatever revision is cited", () => {
    const f = fixture();
    const before = f.snapshot();
    const withOutcome = (source: unknown) => ({ ...baseState(), outcome: { known: true, text: "x", sources: [source] } });
    const withEvidence = (id: string) => ({ ...baseState(), delivery: { ...baseState().delivery, evidence: { applies: true, state: "stored", attachments: [id], observedAt: NOW, sources: [] } } });
    const pairs: Array<[string, unknown, unknown]> = [
      ["thread", withOutcome({ kind: "thread", id: "thread-b", revision: 1 }), withOutcome({ kind: "thread", id: "thread-missing", revision: 1 })],
      // A wrong revision on a foreign record must not reveal its revision through a conflict.
      ["thread revision", withOutcome({ kind: "thread", id: "thread-b", revision: 7 }), withOutcome({ kind: "thread", id: "thread-missing", revision: 7 })],
      ["reply", withOutcome({ kind: "reply", id: "reply-b", revision: 1 }), withOutcome({ kind: "reply", id: "reply-missing", revision: 1 })],
      ["task", withOutcome({ kind: "task", id: "task-b", revision: 3 }), withOutcome({ kind: "task", id: "task-missing", revision: 3 })],
      ["memory", withOutcome({ kind: "memory", id: "decision-b", revision: 1 }), withOutcome({ kind: "memory", id: "memory-missing", revision: 1 })],
      ["attachment source", withOutcome({ kind: "attachment", id: "evidence-b" }), withOutcome({ kind: "attachment", id: "attachment-missing" })],
      ["evidence attachment", withEvidence("evidence-b"), withEvidence("attachment-missing")],
      ["recorded decision", { ...baseState(), ownerDecision: { state: "recorded", decisionRef: { id: "decision-b", revision: 1 } } },
        { ...baseState(), ownerDecision: { state: "recorded", decisionRef: { id: "memory-missing", revision: 1 } } }],
      ["proposal", { ...baseState(), ownerDecision: { state: "needed", question: "q", proposalRef: { id: "note-b", revision: 9 } } },
        { ...baseState(), ownerDecision: { state: "needed", question: "q", proposalRef: { id: "memory-missing", revision: 9 } } }],
    ];
    for (const [label, foreign, missing] of pairs) {
      const first = scope(f.actors.agent), second = scope(f.actors.agent);
      const foreignError = observed(failure(() => runTaskStateContent(f.store, update(foreign), first.scope)));
      const missingError = observed(failure(() => runTaskStateContent(f.store, update(missing), second.scope)));
      expect(foreignError, label).toEqual(missingError);
      expect(foreignError, label).not.toMatchObject({ code: "revision_conflict" });
      expect([...first.commits, ...second.commits], label).toEqual([]);
    }
    // The task itself: another project's task is not found under this project, as a missing one.
    const foreignTask = scope(f.actors.agent), missingTask = scope(f.actors.agent);
    expect(observed(failure(() => runTaskStateContent(f.store, update(baseState(), { taskId: "task-b", expectedRevision: 5 }), foreignTask.scope))))
      .toEqual(observed(failure(() => runTaskStateContent(f.store, update(baseState(), { taskId: "task-missing", expectedRevision: 5 }), missingTask.scope))));
    expect([...foreignTask.commits, ...missingTask.commits]).toEqual([]);
    expect(f.snapshot()).toEqual(before);
  });
});

describe("runTaskStateContent: task_state", () => {
  it("returns the legacy view with reply parents as a list, never commits and discloses nothing of another project", () => {
    const f = fixture();
    // Project B: an approved decision and a state on its own task.
    const decisionB = f.store.getMemory(B, "decision-b")!;
    f.store.saveMemory({ ...decisionB, approval: { revision: 2, principalId: f.actors.installation.principalId, approvedAt: LATER }, revision: 2, updatedAt: LATER }, 1, "approve_memory", f.context(B, f.actors.installation));
    runTaskStateContent(f.store, request("update_task_state", { projectId: B, taskId: "task-b", expectedRevision: 1,
      state: { ...baseState(), outcome: { known: true, text: "B", sources: [{ kind: "reply", id: "reply-b", revision: 1 }] }, nextStep: { known: true, none: true },
        ownerDecision: { state: "recorded", decisionRef: { id: "decision-b", revision: 2 } }, delivery: { ...baseState().delivery, evidence: { applies: true, state: "stored", attachments: ["evidence-b"], observedAt: NOW, sources: [] } } } }),
    scope(f.actors.agent).scope);
    runTaskStateContent(f.store, update(baseState()), scope(f.actors.agent).scope);

    const { commits, scope: s } = scope(f.actors.agent);
    const view = runTaskStateContent(f.store, read(), s) as KnowledgeContentTaskStateView;
    expect(commits).toEqual([]);
    // Every field but the reply parents is the legacy value; the parents are the legacy map as entries.
    // `readTaskStateView` is what the retired legacy read returned after its authorization (D3-2b).
    const legacyView = readTaskStateView(f.store, A, TASK);
    const { replyThreadIds: legacyParents, ...legacyRest } = legacyView;
    const { replyThreadIds, ...rest } = view;
    expect(rest).toEqual(legacyRest);
    expect(Object.keys(view)).toEqual(Object.keys(legacyView));
    expect(legacyParents).toEqual({ "reply-a": "thread-a" });
    expect(replyThreadIds).toEqual([{ replyId: "reply-a", threadId: "thread-a" }]);
    expect(view.task).not.toHaveProperty("description");
    // No memory cites this task; one attachment belongs to it.
    expect(view.systemFacts).toEqual({ approvedDecisions: 0, proposals: 0, openQuestions: 0, attachments: 1 });
    expect(view.assessment).toMatchObject({ ownerConsent: "needed", evidence: { listed: 1, present: 1, missing: [] } });
    expect(JSON.stringify(view)).not.toMatch(/project-b|thread-b|reply-b|decision-b|evidence-b|task-b/);

    // A task of another project reads as a missing one.
    expect(observed(failure(() => runTaskStateContent(f.store, read(A, "task-b"), scope().scope))))
      .toEqual(observed(failure(() => runTaskStateContent(f.store, read(A, "task-missing"), scope().scope))));
    expect(observed(failure(() => runTaskStateContent(f.store, read(B, TASK), scope().scope)))).toMatchObject({ code: "not_found" });
  });

  it("lists each cited reply once, in citation order, where the legacy map orders integer-like IDs first", () => {
    const f = fixture();
    for (const id of ["z-reply", "12", "3"]) f.store.createReply(reply(id, A, "thread-a"), f.context(A));
    const cite = (id: string) => ({ kind: "reply" as const, id, revision: 1 });
    runTaskStateContent(f.store, update({ ...baseState(),
      outcome: { known: true, text: "x", sources: [cite("z-reply"), cite("12")] },
      nextStep: { known: true, action: "y", actor: "agent", sources: [cite("3"), cite("z-reply")] } }), scope(f.actors.agent).scope);
    const view = runTaskStateContent(f.store, read(), scope().scope) as KnowledgeContentTaskStateView;
    expect(view.replyThreadIds).toEqual(["z-reply", "12", "3"].map(replyId => ({ replyId, threadId: "thread-a" })));
    const legacy = readTaskStateView(f.store, A, TASK);
    expect(Object.keys(legacy.replyThreadIds)).toEqual(["3", "12", "z-reply"]);
  });

  it("reports a stored state that fails validation as unreadable, as the legacy read does", () => {
    const f = fixture();
    const database = ownedFixtureDatabase(f.store);
    database.prepare("UPDATE knowledge_tasks SET current_state_json=? WHERE id=?").run(JSON.stringify({ formatVersion: 1 }), TASK);
    const view = runTaskStateContent(f.store, read(), scope().scope) as KnowledgeContentTaskStateView;
    expect(view).toMatchObject({ state: null, stateUnreadable: true, assessment: { freshness: "missing" } });
  });
});

describe("retired legacy task-state service (D3-2b)", () => {
  it("leaves the shared view, the write preparation and the operations entry point, and no service class", () => {
    expect(taskStateModule).not.toHaveProperty("KnowledgeTaskStateService");
    const kept = ["prepareTaskStateWrite", "readContentTaskStateView", "readTaskStateView", "runTaskStateContent"];
    expect(Object.keys(taskStateModule).filter(name => !kept.includes(name))).toEqual([]);
    for (const name of kept) expect(typeof (taskStateModule as unknown as Record<string, unknown>)[name], name).toBe("function");
  });
});

describe("owner consent through the operations path", () => {
  it("keeps the accepted approval methods unchanged", () => {
    expect([...OWNER_CONSENT_METHODS].sort()).toEqual(["installation_token", "owner_session"]);
  });

  /**
   * The approval's recorded method decides the tier, not the state's writer.
   * `owner_session` is written here with the installation principal's ID as
   * synthetic historical provenance: no owner account can be created at the
   * current schema, and only the method is read.
   */
  it.each([
    ["provider_session", "human", "approved_method_not_accepted"],
    ["none", "installation", "approved_method_not_accepted"],
    ["local_socket", "socket", "approved_method_not_accepted"],
    ["local_lock", "lock", "approved_method_not_accepted"],
    ["agent_token", "agent", "approved_method_not_accepted"],
    ["installation_token", "installation", "approved"],
    ["owner_session", "installation", "approved"],
  ] as const)("an approval with %s gives %s", (method, who, tier) => {
    const f = fixture();
    const approved = f.approve("decision-a", { principalId: f.actors[who].principalId, authenticationMethod: method });
    // A person with write access records the decision; their own method plays no part in consent.
    runTaskStateContent(f.store, update({ ...baseState(), ownerDecision: { state: "recorded", decisionRef: { id: "decision-a", revision: approved.revision } } }), scope(f.actors.human).scope);
    const view = runTaskStateContent(f.store, read(), scope().scope) as KnowledgeContentTaskStateView;
    expect(view.assessment).toMatchObject({ ownerConsent: tier, approvalMethod: method });
    const codes = view.assessment.findings.map(finding => finding.code);
    if (tier === "approved") expect(codes).not.toContain("consent_method_not_accepted");
    else expect(codes).toContain("consent_method_not_accepted");
  });

  it("records a state write as task history only: it never approves the decision it cites", () => {
    const f = fixture();
    const before = f.history();
    for (const actor of [f.actors.human, f.actors.installation, f.actors.socket]) {
      const revision = f.store.getTask(A, TASK)!.revision;
      runTaskStateContent(f.store, update({ ...baseState(), changeNote: "Owner agreed in chat (agent report)",
        ownerDecision: { state: "recorded", decisionRef: { id: "decision-a", revision: 1 } } }, { expectedRevision: revision }), scope(actor).scope);
      const view = runTaskStateContent(f.store, read(), scope().scope) as KnowledgeContentTaskStateView;
      expect(view.assessment).toMatchObject({ ownerConsent: "proposal_only", approvalMethod: null });
      expect(view.assessment.findings.map(finding => finding.code)).toContain("consent_missing");
    }
    const added = f.history().slice(before.length);
    expect(added.map(row => [row.kind, row.id, row.operation, row.principal, row.method])).toEqual([
      ["task", TASK, "updated", "human-1", "provider_session"],
      ["task", TASK, "updated", f.actors.installation.principalId, "installation_token"],
      ["task", TASK, "updated", OPERATOR_PRINCIPAL_ID, "local_socket"],
    ]);
    expect(f.store.getMemory(A, "decision-a")).toMatchObject({ approval: null, revision: 1 });
  });
});

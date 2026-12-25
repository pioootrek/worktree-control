// test-tier: heavy (durable SQLite stores)
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import { OWNER_CONSENT_METHODS, runKnowledgeContent, type KnowledgeOperationsMutationContext } from "@/server/modules/knowledge";
import { EXPECTED_PROJECT_TRANSFER_IDS } from "@/server/transports/project-transfer-expectations-fixture";
import type {
  KnowledgeHistoryEntry, KnowledgePage, KnowledgeRelation, KnowledgeRelationView, KnowledgeReply, KnowledgeReplyPage, KnowledgeTask,
  KnowledgeTaskPage, KnowledgeTaskSummary, KnowledgeThread, KnowledgeThreadSummary,
} from "@/shared/contracts/knowledge";
import type { KnowledgeAttachment } from "@/shared/contracts/knowledge-attachments";
import { isKnowledgeContentWrite, knowledgeContentNames, parseKnowledgeContent, type KnowledgeContentName } from "@/shared/contracts/knowledge-content";
import type { KnowledgeMemory, KnowledgeMemorySummary, KnowledgeSearchHit, KnowledgeTaskContext } from "@/shared/contracts/knowledge-memory";
import type { KnowledgeContentTaskStateView, TaskCurrentState, TaskStateInput } from "@/shared/contracts/knowledge-task-state";
import { OPERATOR_PRINCIPAL_ID } from "@/shared/contracts/operator-provenance";
import { none, NOW } from "./adapters/credential-verifier-fixture";
import type { AuthenticationContext } from "./authentication-context";
import { EXPECTED_KNOWLEDGE_ATTACHMENT_IDS, EXPECTED_KNOWLEDGE_ATTACHMENT_WRITES } from "./knowledge-expectations-fixture";
import { answer, knowledgeFixture, type GrantRows, type KnowledgeFixture, type Mode } from "./knowledge-writes-fixture";
import type { AnyOperation } from "./operation";
import { canonicalJson } from "./release";
import type { ReadReleaseOptions } from "./runner";

/**
 * D3-2a and D3-2b end to end: the 26 Knowledge content operations as the real
 * composition (`buildOperationsRuntime`) registers them over bootstrap's
 * ports and its own change publisher, on the real SQLite store under strict
 * admission, released by its runner with its grants, verifiers, resolver and
 * retention. Writes go through `mutationRelease` and replay by key through
 * `mutationRelease` and `run`; reads through `readRelease`, as the transports
 * call them. Each read's released DTO is compared with the domain's own
 * answer (`runKnowledgeContent`) at the same phase clock.
 *
 * Mostly positive paths: the mount suite at the end adds the registration,
 * lazy store use, an authorization refusal and the publisher's failure
 * modes. Other refusals and negative controls are another suite's.
 */

const P = "project-a";
const iso = (ms: number) => new Date(ms).toISOString();
/** Project grants rows, written directly: no release command grants a project role yet. */
const grants: GrantRows = {
  insert: (database, account, role, projectId) => database.prepare(
    "INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,?,'project',?,?)").run(account, role, projectId, iso(NOW)),
  remove: (database, account, role) => {
    if (role) database.prepare("DELETE FROM account_grants WHERE account_id=? AND role=?").run(account, role);
    else database.prepare("DELETE FROM account_grants WHERE account_id=?").run(account);
  },
};
const fixtures: KnowledgeFixture[] = [];
afterEach(() => { for (const f of fixtures.splice(0)) f.cleanup(); });

type Composition = Extract<ReturnType<typeof buildOperationsRuntime>, { supported: true }>;
type Row = Record<string, unknown>;
/** A caller: its minted context, its retention principal and the author its writes record. */
interface Actor { context: AuthenticationContext; principal: string; author: readonly [principalId: string, method: string] }
interface Logged { name: KnowledgeContentName; actor: Actor; raw: Row; key: string; first: unknown }

async function world(mode: Mode, humans = false) {
  const f = await knowledgeFixture(mode, { humans, grants }); fixtures.push(f);
  // The controller's publisher: every fresh Knowledge write reaches it once, in order.
  const built = buildOperationsRuntime({ ...f.runtimeOptions(), knowledge: { changed: (projectId: string) => { f.notifications.push(projectId); } } });
  if (!built.supported) throw new Error("expected a supported mode");
  const c: Composition = built;
  const mint = async (listener: "api" | "mcp" | "unix", presented = none(), session: Parameters<Composition["mint"]>[2] = null) => {
    const minted = await c.mint(listener, presented, session, {});
    if (!minted.ok) throw new Error(`mint refused: ${minted.error.reason}`);
    return minted.context;
  };
  // The operations exactly as the composition registered them.
  const operations = registered(c);
  const exercised = new Set<KnowledgeContentName>();
  const retained: string[] = [];
  const log: Logged[] = [];

  const history = () => f.admitted(() => f.database.prepare(
    "SELECT record_kind,record_id,operation,previous_json,principal_id,authentication_method,revision,created_at FROM knowledge_history WHERE project_id=? ORDER BY id").all(P) as Row[]);

  /** One direct `readRelease`: committed exactly once; returns the released DTO. */
  const read = async <T = Row>(name: KnowledgeContentName, context: AuthenticationContext, raw: Row,
    extra: Partial<Pick<ReadReleaseOptions<object>, "signal" | "expectedCanonical">> = {}): Promise<T> => {
    exercised.add(name);
    const values: object[] = [];
    const result = await c.runner.readRelease(operations[name] as never, context, raw, {
      eligible: () => true, connected: () => true, deadline: Number.MAX_SAFE_INTEGER, ...extra,
      commit(value: object) { values.push(structuredClone(value)); },
    });
    expect(result, name).toEqual({ status: "committed" });
    expect(values, name).toHaveLength(1);
    return values[0] as T;
  };

  /** The domain's own answer to the same parsed input at the current phase clock, inside admission. */
  const oracle = (name: KnowledgeContentName, raw: Row) => f.admitted(() => runKnowledgeContent(f.store, parseKnowledgeContent(name, raw), Object.freeze({
    now: iso(f.clock.now),
    id(): string { throw new Error("a read creates no record"); },
    commit(): void { throw new Error("a read never commits"); },
  })));

  /**
   * One keyed write: committed once inside admission with one notification
   * and new history rows; then, after the clock moved, the same key through
   * `mutationRelease` and `run` gives the identical retained DTO with no
   * second effect, history row or notification.
   */
  const write = async <T>(name: KnowledgeContentName, actor: Actor, raw: Row, key: string): Promise<{ value: T; at: string }> => {
    exercised.add(name);
    const notified = f.notifications.length, rows = (await history()).length, at = iso(f.clock.now);
    const first = await f.release(c.runner, operations[name], actor.context, raw, { idempotencyKey: key });
    expect(first.result, name).toEqual({ status: "committed" });
    expect(first.writes, name).toEqual([{ kind: "commit", value: { value: expect.anything() }, admitted: 1 }]);
    expect(f.notifications.slice(notified), name).toEqual([P]);
    const written = (await history()).length;
    expect(written, name).toBeGreaterThan(rows);
    f.clock.now += 1_000;
    expect(await f.release(c.runner, operations[name], actor.context, raw, { idempotencyKey: key }), name).toEqual(first);
    expect(await c.runner.run(operations[name] as never, actor.context, raw, { idempotencyKey: key }), name)
      .toEqual({ ok: true, value: first.writes[0].value, replayed: true });
    expect(f.notifications.length, name).toBe(notified + 1);
    expect((await history()).length, name).toBe(written);
    retained.push(`${key} ${actor.principal} completed`);
    log.push({ name, actor, raw, key, first });
    return { value: (first.writes[0].value as { value: T }).value, at };
  };

  return { f, c, mint, operations, exercised, retained, log, history, read, oracle, write };
}

/** The 26 content operations of a composition's registry, keyed by suffix; a missing one fails. */
function registered(c: Pick<Composition, "registry">): Readonly<Record<KnowledgeContentName, AnyOperation>> {
  return Object.freeze(Object.fromEntries(knowledgeContentNames.map(name => {
    const operation = c.registry.get(`knowledge.${name}`);
    if (!operation) throw new Error(`knowledge.${name} is not registered`);
    return [name, operation];
  })) as Record<KnowledgeContentName, AnyOperation>);
}

/** The expected form of one history row. */
const entry = (kind: string, id: string, operation: string, actor: Actor, revision: number, at: string, previous: boolean) =>
  ({ kind, id, operation, principal: actor.author[0], method: actor.author[1], revision, at, previous });
const observed = (row: Row) => ({ kind: row.record_kind, id: row.record_id, operation: row.operation, principal: row.principal_id,
  method: row.authentication_method, revision: row.revision, at: row.created_at, previous: row.previous_json !== null });

describe("Knowledge content operations over the real store, runner and composition", () => {
  it("definitions: the 26 suffix-keyed operations, as the composition registered them", async () => {
    const w = await world("better-auth", true);
    expect(Object.keys(w.operations)).toEqual([...knowledgeContentNames]);
    for (const name of knowledgeContentNames) {
      expect(w.operations[name].id).toBe(`knowledge.${name}`);
      // The registry hands out the same sealed copy each time.
      expect(w.c.registry.get(`knowledge.${name}`), name).toBe(w.operations[name]);
    }
  });

  it("writes all eleven with history, provenance, retention and notifications, then releases all fifteen reads", async () => {
    const w = await world("better-auth", true);
    const { f } = w;
    const human = await f.human("ada", [["maintainer", P]]);
    const ada: Actor = { context: await w.mint("api", human.presented, human.session), principal: "account:ada", author: ["ada", "provider_session"] };
    const bot: Actor = { context: await w.mint("mcp", await f.agent("bot", [["operator", P]])), principal: "account:bot", author: ["bot", "agent_token"] };
    const operator: Actor = { context: await w.mint("unix"), principal: "operator", author: [OPERATOR_PRINCIPAL_ID, "local_socket"] };
    const seeding: KnowledgeOperationsMutationContext = { via: "operations", projectId: P, actor: { principalId: "ada", authenticationMethod: "provider_session" } };

    // Seed: the discussion every write below hangs from (create_thread is the mounted operation, not this family).
    const thread: KnowledgeThread = { id: "thread-1", projectId: P, title: "Release plan", body: "Ship the release.", revision: 1, createdBy: "ada",
      createdAt: iso(NOW), updatedAt: iso(NOW) };
    await f.admitted(() => f.store.createThread(thread, seeding));
    const baseline = (await w.history()).length;
    const expected: Array<ReturnType<typeof entry>> = [];

    // create_reply: the body is trimmed by the contract; the author is the trusted human.
    const reply = await w.write<KnowledgeReply>("create_reply", ada, { projectId: P, threadId: "thread-1", body: "  Looks ready.  " }, "k-01");
    const R = reply.value.id;
    expect(reply.value).toEqual({ id: R, projectId: P, threadId: "thread-1", body: "Looks ready.", revision: 1, createdBy: "ada", createdAt: reply.at, updatedAt: reply.at });
    expected.push(entry("reply", R, "created", ada, 1, reply.at, false));

    // create_task: an agent over MCP.
    const task = await w.write<KnowledgeTask>("create_task", bot, { projectId: P, title: "Ship the release", description: "Deliver version 2.", priority: "next" }, "k-02");
    const T = task.value.id;
    expect(task.value).toEqual({ id: T, projectId: P, title: "Ship the release", description: "Deliver version 2.", status: "open", priority: "next", revision: 1,
      createdBy: "bot", createdAt: task.at, updatedAt: task.at });
    expected.push(entry("task", T, "created", bot, 1, task.at, false));

    // Evidence the task state cites: an attachment of the task (attachment operations are D3-2c).
    const evidence: KnowledgeAttachment = { id: "evidence-1", projectId: P, recordKind: "task", recordId: T, filename: "proof.txt", mediaType: "text/plain",
      size: 8, sha256: "b".repeat(64), createdBy: "ada", createdAt: iso(f.clock.now) };
    await f.admitted(() => f.store.saveAttachment(evidence, seeding));

    // task_from_thread: a task and its one derived_from relation, both new.
    const derived = await w.write<{ task: KnowledgeTask; relation: KnowledgeRelation }>("task_from_thread", ada,
      { projectId: P, threadId: "thread-1", title: "Write the notes", description: "Summarize the thread." }, "k-03");
    const T2 = derived.value.task.id, L = derived.value.relation.id;
    expect(T2).not.toBe(L);
    expect(derived.value).toEqual({
      task: { id: T2, projectId: P, title: "Write the notes", description: "Summarize the thread.", status: "open", priority: "later", revision: 1,
        createdBy: "ada", createdAt: derived.at, updatedAt: derived.at },
      relation: { id: L, projectId: P, type: "derived_from", sourceKind: "task", sourceId: T2, targetKind: "thread", targetId: "thread-1", revision: 1,
        createdBy: "ada", createdAt: derived.at },
    });
    expected.push(entry("task", T2, "created", ada, 1, derived.at, false), entry("relation", L, "linked", ada, 1, derived.at, false));

    // update_task: the creator stays the agent; the history row names the human.
    const updated = await w.write<KnowledgeTask>("update_task", ada, { projectId: P, taskId: T, expectedRevision: 1, title: "Ship the release",
      description: "Deliver version 2 today.", priority: "now", status: "in_progress" }, "k-04");
    expect(updated.value).toEqual({ ...task.value, description: "Deliver version 2 today.", priority: "now", status: "in_progress", revision: 2, updatedAt: updated.at });
    expected.push(entry("task", T, "updated", ada, 2, updated.at, true));

    // Memories cite the task at revision 2, the discussion, a reply, a repository and an external page.
    const cite = { kind: "task", id: T, revision: 2 } as const;
    const external = { kind: "external", label: "Release checklist", url: "https://example.invalid/checklist" } as const;
    const repository = { kind: "repository", sourceId: "repo-1", repository: "example/release", commit: "c".repeat(40), path: "docs/notes.md" } as const;
    const d1 = await w.write<KnowledgeMemory>("create_memory", ada, { projectId: P, title: "Release on Friday", body: "We release on Friday.", category: "decision",
      tags: ["release", "release", "schedule"], legacyId: null, sources: [cite, { kind: "thread", id: "thread-1", revision: 1 }, { kind: "reply", id: R, revision: 1 }, external] }, "k-05");
    const D1 = d1.value.id;
    expect(d1.value).toEqual({ id: D1, projectId: P, title: "Release on Friday", body: "We release on Friday.", category: "decision", tags: ["release", "schedule"],
      legacyId: null, sources: [cite, { kind: "thread", id: "thread-1", revision: 1 }, { kind: "reply", id: R, revision: 1 }, external],
      status: "active", supersededBy: null, approval: null, revision: 1, createdBy: "ada", createdAt: d1.at, updatedAt: d1.at });
    expected.push(entry("memory", D1, "created", ada, 1, d1.at, false));

    // approve_memory: approval provenance is the fresh human session, never input.
    const approved1 = await w.write<KnowledgeMemory>("approve_memory", ada, { projectId: P, memoryId: D1, expectedRevision: 1 }, "k-06");
    expect(approved1.value).toEqual({ ...d1.value, revision: 2, updatedAt: approved1.at, approval: { revision: 2, principalId: "ada", approvedAt: approved1.at } });
    expected.push(entry("memory", D1, "approved", ada, 2, approved1.at, true));

    const n1 = await w.write<KnowledgeMemory>("create_memory", ada, { projectId: P, title: "Rollback notes", body: "Keep the previous build.", category: "note",
      tags: [], legacyId: "L-7", sources: [cite, repository] }, "k-07");
    const N1 = n1.value.id;
    expect(n1.value).toMatchObject({ id: N1, category: "note", legacyId: "L-7", sources: [cite, repository], revision: 1, createdBy: "ada" });
    expected.push(entry("memory", N1, "created", ada, 1, n1.at, false));

    // update_memory by the local operator: the reserved author and its trusted local method.
    const n1u = await w.write<KnowledgeMemory>("update_memory", operator, { projectId: P, memoryId: N1, expectedRevision: 1, title: "Rollback notes",
      body: "Keep the previous build for a day.", category: "note", tags: ["rollback"], legacyId: "L-7", sources: [cite, repository] }, "k-08");
    expect(n1u.value).toEqual({ ...n1.value, body: "Keep the previous build for a day.", tags: ["rollback"], revision: 2, updatedAt: n1u.at });
    expected.push(entry("memory", N1, "updated", operator, 2, n1u.at, true));

    const archived = await w.write<KnowledgeMemory>("archive_memory", ada, { projectId: P, memoryId: N1, expectedRevision: 2 }, "k-09");
    expect(archived.value).toEqual({ ...n1u.value, status: "archived", revision: 3, updatedAt: archived.at });
    expected.push(entry("memory", N1, "archived", ada, 3, archived.at, true));

    const restored = await w.write<KnowledgeMemory>("restore_memory", bot, { projectId: P, memoryId: N1, expectedRevision: 3 }, "k-10");
    expect(restored.value).toEqual({ ...n1u.value, status: "active", revision: 4, updatedAt: restored.at });
    expected.push(entry("memory", N1, "updated", bot, 4, restored.at, true));

    const d2 = await w.write<KnowledgeMemory>("create_memory", ada, { projectId: P, title: "Release on Monday", body: "We move the rollout to Monday.", category: "decision",
      tags: ["release"], legacyId: null, sources: [cite, { kind: "memory", id: D1, revision: 2 }] }, "k-11");
    const D2 = d2.value.id;
    expected.push(entry("memory", D2, "created", ada, 1, d2.at, false));
    const approved2 = await w.write<KnowledgeMemory>("approve_memory", ada, { projectId: P, memoryId: D2, expectedRevision: 1 }, "k-12");
    expect(approved2.value).toEqual({ ...d2.value, revision: 2, updatedAt: approved2.at, approval: { revision: 2, principalId: "ada", approvedAt: approved2.at } });
    expected.push(entry("memory", D2, "approved", ada, 2, approved2.at, true));

    // supersede_memory: both memories resolved in the project; the superseded approval is kept.
    const superseded = await w.write<KnowledgeMemory>("supersede_memory", ada, { projectId: P, memoryId: D1, expectedRevision: 2, replacementId: D2, replacementRevision: 2 }, "k-13");
    expect(superseded.value).toEqual({ ...approved1.value, status: "superseded", supersededBy: { id: D2, revision: 2 }, revision: 3, updatedAt: superseded.at });
    expected.push(entry("memory", D1, "superseded", ada, 3, superseded.at, true));

    // update_task_state: a nested state citing every source kind, the decision and the task's evidence.
    const observedAt = iso(NOW);
    const state: TaskStateInput = {
      declaredBy: "Ada",
      changeNote: "Merged; deployment pending",
      outcome: { known: true, text: "Merged to main", sources: [{ kind: "thread", id: "thread-1", revision: 1 }, { kind: "reply", id: R, revision: 1 },
        { kind: "external", label: "PR #1", url: "https://example.invalid/pr/1" }] },
      blockers: [{ key: "deploy-window", text: "Waiting for the window", unblockedBy: "owner", condition: "The window opens", since: observedAt, state: "open",
        sources: [{ kind: "task", id: T2, revision: 1 }] }],
      nextStep: { known: true, action: "Schedule deployment", actor: "owner", sources: [{ kind: "memory", id: N1, revision: 4 }] },
      ownerDecision: { state: "recorded", decisionRef: { id: D2, revision: 2 } },
      delivery: {
        merge: { applies: true, state: "merged", commit: "a".repeat(40), resultCommit: "b".repeat(40), observedAt,
          sources: [{ kind: "repository", sourceId: "repo-1", repository: "example/release", commit: "c".repeat(40), path: "docs/notes.md" }] },
        ci: { known: false, reason: "Not recorded" },
        review: { applies: true, state: "findings_closed", openFindings: 0, observedAt, sources: [] },
        evidence: { applies: true, state: "stored", attachments: ["evidence-1"], observedAt, sources: [{ kind: "attachment", id: "evidence-1" }] },
        deploy: { applies: false },
      },
    };
    const stateWrite = await w.write<{ task: KnowledgeTask; state: TaskCurrentState }>("update_task_state", ada,
      { projectId: P, taskId: T, expectedRevision: 2, state }, "k-14");
    const writtenTask = { ...updated.value, revision: 3, updatedAt: stateWrite.at };
    expect(stateWrite.value).toEqual({ task: writtenTask, state: { ...state, formatVersion: 1, taskRevision: 3, statusAtWrite: "in_progress",
      writtenAt: stateWrite.at, writtenBy: { principalId: "ada", authenticationMethod: "provider_session" } } });
    expected.push(entry("task", T, "updated", ada, 3, stateWrite.at, true));
    expect(JSON.parse(String(await f.admitted(() => f.store.getTaskStateJson(P, T))))).toEqual(stateWrite.value.state);

    // History and provenance of every effect, in order; nothing in the legacy key table; one notification per write.
    expect((await w.history()).slice(baseline).filter(row => row.record_kind !== "attachment").map(observed)).toEqual(expected);
    expect(await f.records()).toEqual([...w.retained].sort());
    expect(await f.legacyIdempotency()).toBe(0);
    expect(f.notifications).toEqual(Array.from({ length: 14 }, () => P));

    // The fifteen reads: each released DTO equals the domain's answer at the same clock.
    const released = async <V = Row>(name: KnowledgeContentName, raw: Row): Promise<V> => {
      const value = await w.read<V>(name, ada.context, raw);
      expect(value, name).toEqual(await w.oracle(name, raw));
      return value;
    };
    const summaryT = { id: T, projectId: P, title: "Ship the release", status: "in_progress", priority: "now", revision: 3, createdBy: "bot", createdAt: task.at, updatedAt: stateWrite.at };

    // The store derives the thread's presentation; it is released as derived.
    const presentation = { displayTitle: "Release plan", imported: false, replyCount: 1 };
    expect(await released("thread", { projectId: P, threadId: "thread-1" })).toEqual({ ...thread, presentation: expect.objectContaining(presentation) });
    const threads = await released<KnowledgePage<KnowledgeThreadSummary>>("threads", { projectId: P, query: "Release" });
    expect(threads.items.map(item => item.id)).toEqual(["thread-1"]);
    expect(threads.items[0]).not.toHaveProperty("body");
    expect(threads.items[0]?.presentation).toMatchObject(presentation);
    expect(await released("reply", { projectId: P, replyId: R })).toEqual(reply.value);
    expect(await released<KnowledgeReplyPage>("replies", { projectId: P, threadId: "thread-1", targetReplyId: R }))
      .toMatchObject({ items: [reply.value], nextOffset: null, targetFound: true });
    expect(await released("task", { projectId: P, taskId: T })).toEqual(writtenTask);
    const tasks = await released<KnowledgeTaskPage<KnowledgeTaskSummary>>("tasks", { projectId: P, query: "Ship", status: "in_progress", priority: "now", activeOnly: true });
    expect(tasks.items).toEqual([summaryT]);
    expect(tasks).toHaveProperty("counts");
    const relations = await released<KnowledgePage<KnowledgeRelationView>>("relations", { projectId: P, recordKind: "thread", recordId: "thread-1" });
    expect(relations.items).toEqual([{ ...derived.value.relation, destination: expect.objectContaining({ kind: "task", id: T2, title: "Write the notes", status: "open" }) }]);

    // History, with and without the optional memory comparison, of a memory, a task, a relation and the project.
    const compared = await released<KnowledgePage<KnowledgeHistoryEntry>>("history", { projectId: P, recordKind: "memory", recordId: D1, includeComparison: true });
    expect(compared.items.map(item => item.operation).sort()).toEqual(["approved", "created", "superseded"]);
    expect(compared.items.every(item => item.comparison !== undefined)).toBe(true);
    expect(compared.items.find(item => item.operation === "superseded")?.comparison)
      .toMatchObject({ after: { status: "superseded", supersededBy: { id: D2, revision: 2 }, approval: { revision: 2, principalId: "ada", approvedAt: approved1.at } } });
    const plain = await released<KnowledgePage<KnowledgeHistoryEntry>>("history", { projectId: P, recordKind: "memory", recordId: D1 });
    expect(plain.items).toHaveLength(3);
    expect(plain.items.every(item => item.comparison === undefined)).toBe(true);
    const taskHistory = await released<KnowledgePage<KnowledgeHistoryEntry>>("history", { projectId: P, recordKind: "task", recordId: T });
    expect(taskHistory.items.map(item => [item.revision, item.operation, item.principalId, item.authenticationMethod]).sort())
      .toEqual([[1, "created", "bot", "agent_token"], [2, "updated", "ada", "provider_session"], [3, "updated", "ada", "provider_session"]]);
    const relationHistory = await released<KnowledgePage<KnowledgeHistoryEntry>>("history", { projectId: P, recordKind: "relation", recordId: L });
    expect(relationHistory.items.map(item => item.operation)).toEqual(["linked"]);
    await released("history", { projectId: P, recordKind: "project", recordId: P });

    // Memories, one memory, search.
    const active = await released<KnowledgePage<KnowledgeMemorySummary>>("memories", { projectId: P });
    expect(active.items.map(item => item.id).sort()).toEqual([N1, D2].sort());
    const inactive = await released<KnowledgePage<KnowledgeMemorySummary>>("memories", { projectId: P, includeInactive: true, limit: 2 });
    expect(inactive).toMatchObject({ nextOffset: 2 });
    expect(inactive.items).toHaveLength(2);
    expect(await released("memory", { projectId: P, memoryId: D1 })).toEqual(superseded.value);
    expect(await released("memory", { projectId: P, memoryId: D2 })).toEqual(approved2.value);
    const search = await released<KnowledgePage<KnowledgeSearchHit>>("search", { projectId: P, query: "Monday", kind: "memory", status: "active", tag: "release",
      includeInactive: true, limit: 10 });
    expect(search.items.map(hit => hit.id)).toEqual([D2]);

    // Task contexts: the approved decision, the restored note as a proposal, the superseded chain and a derived thread as evidence.
    const scope = { projectId: P, taskId: T, includeSuperseded: true, limit: 10 };
    const context = await released<KnowledgeTaskContext>("task_context", scope);
    expect(context).toMatchObject({ generatedAt: iso(f.clock.now), projectId: P, task: summaryT, page: { limit: 10, offset: 0 }, nextOffset: null, openQuestions: [] });
    expect(context.decisions.map(item => item.id)).toEqual([D2]);
    expect(context.proposals.map(item => item.id)).toEqual([N1]);
    expect(context.supersessionHistory?.chains).toEqual([{ decisionId: D2, predecessors: [expect.objectContaining({ id: D1, status: "superseded" })], truncated: false }]);
    const derivedContext = await released<KnowledgeTaskContext>("task_context", { projectId: P, taskId: T2 });
    expect(derivedContext.evidence).toEqual([expect.objectContaining({ source: { kind: "thread", id: "thread-1", revision: 1 }, stale: false, inactive: false })]);
    expect(await released("check_context_export", { ...scope, fingerprint: context.fingerprint }))
      .toEqual({ current: true, fingerprint: context.fingerprint, generatedAt: context.generatedAt });
    const json = await released<{ content: string; fingerprint: string; format: string }>("export_context", { ...scope, format: "json" });
    expect(JSON.parse(json.content)).toEqual(context);
    const markdown = await released<{ content: string; fingerprint: string; format: string; taskId: string }>("export_context", { ...scope, format: "markdown" });
    expect(markdown).toMatchObject({ format: "markdown", taskId: T, fingerprint: context.fingerprint });
    expect(markdown.content).toContain("## Superseded history");

    // The task state: the nested state as written, the cited reply's thread, the evidence present, and an approval
    // by a provider session that does not establish owner consent.
    const view = await released<KnowledgeContentTaskStateView>("task_state", { projectId: P, taskId: T });
    expect(view).toMatchObject({ task: summaryT, state: stateWrite.value.state, stateUnreadable: false });
    expect(view.replyThreadIds).toEqual([{ replyId: R, threadId: "thread-1" }]);
    expect(OWNER_CONSENT_METHODS.has("provider_session")).toBe(false);
    expect(view.assessment).toMatchObject({ ownerConsent: "approved_method_not_accepted", approvalMethod: "provider_session", evidence: { listed: 1, present: 1, missing: [] } });

    // Every key again after later changes: the retained DTO of its first release, still without a second effect.
    const rows = (await w.history()).length;
    for (const item of w.log) {
      expect(await f.release(w.c.runner, w.operations[item.name], item.actor.context, item.raw, { idempotencyKey: item.key }), item.key).toEqual(item.first);
    }
    expect((await w.history()).length).toBe(rows);
    expect(f.notifications).toHaveLength(14);
    expect(await f.legacyIdempotency()).toBe(0);
    expect([...w.exercised].sort()).toEqual([...knowledgeContentNames].sort());
  });

  it("holds a task context's display time for one MCP request signal while the phase clock advances", async () => {
    const w = await world("open");
    const { f } = w;
    const api = await w.mint("api"), mcp = await w.mint("mcp");
    const installation: Actor = { context: api, principal: "installation", author: ["installation", "none"] };
    const T = (await w.write<KnowledgeTask>("create_task", installation, { projectId: P, title: "Ship", description: "Deliver it." }, "m-1")).value.id;
    const M = (await w.write<KnowledgeMemory>("create_memory", installation, { projectId: P, title: "Ship on Monday", body: "Monday.", category: "decision", tags: [],
      legacyId: null, sources: [{ kind: "task", id: T, revision: 1 }] }, "m-2")).value.id;
    await w.write("approve_memory", installation, { projectId: P, memoryId: M, expectedRevision: 1 }, "m-3");
    const fingerprint = (await w.read<KnowledgeTaskContext>("task_context", api, { projectId: P, taskId: T })).fingerprint;

    const reads: Array<[KnowledgeContentName, Row]> = [
      ["task_context", { projectId: P, taskId: T }],
      ["export_context", { projectId: P, taskId: T, format: "json" }],
      ["export_context", { projectId: P, taskId: T, format: "markdown" }],
      ["check_context_export", { projectId: P, taskId: T, fingerprint }],
    ];
    for (const [name, raw] of reads) {
      const label = `${name} ${JSON.stringify(raw)}`;
      const signal = new AbortController().signal;
      const started = f.clock.now;
      // The staged read of one MCP request, then its fresh confirming read under the same signal seconds later.
      const first = await w.read<{ generatedAt: string; fingerprint: string; content?: string }>(name, mcp, raw, { signal });
      expect(first, label).toEqual(await w.oracle(name, raw));
      expect(first.generatedAt, label).toBe(iso(started));
      expect(first.fingerprint, label).toBe(fingerprint);
      if (raw.format === "json") expect(JSON.parse(first.content!).generatedAt, label).toBe(iso(started));
      f.clock.now += 7_000;
      expect(await w.read(name, mcp, raw, { signal, expectedCanonical: canonicalJson(first) }), label).toEqual(first);
      f.clock.now += 7_000;
      expect(await w.read(name, mcp, raw, { signal, expectedCanonical: canonicalJson(first) }), label).toEqual(first);
      // Another MCP request, and the API listener even with this signal, read the moved clock with the same fingerprint.
      for (const [context, via] of [[mcp, new AbortController().signal], [api, signal]] as const) {
        const fresh = await w.read<{ generatedAt: string; fingerprint: string }>(name, context, raw, { signal: via });
        expect(fresh, label).toEqual(await w.oracle(name, raw));
        expect(fresh.generatedAt, label).toBe(iso(f.clock.now));
        expect(fresh.fingerprint, label).toBe(fingerprint);
      }
    }
    expect(f.notifications).toEqual([P, P, P]);
    expect(await f.legacyIdempotency()).toBe(0);
  });
});

describe("Knowledge content operations mounted in the production composition (D3-2b)", () => {
  const ids = knowledgeContentNames.map(name => `knowledge.${name}`);
  /** One direct `readRelease` with both delivery callbacks, recording what it wrote. */
  const readOnce = async (c: Composition, operation: AnyOperation, context: AuthenticationContext, raw: Row) => {
    const writes: Array<{ kind: "commit" | "refuse"; value: unknown }> = [];
    const result = await c.runner.readRelease(operation as never, context, raw, {
      eligible: () => true, connected: () => true, deadline: Number.MAX_SAFE_INTEGER,
      commit(value: object) { writes.push({ kind: "commit", value: structuredClone(value) }); },
      refuse(error) { writes.push({ kind: "refuse", value: error }); },
    });
    return { result, writes };
  };

  it("registers all 26 beside knowledge.create_thread and the five attachment operations in every supported mode, on every listener but the worker, and nothing when unsupported", async () => {
    for (const mode of ["open", "token", "better-auth"] as const) {
      const f = await knowledgeFixture(mode, { grants }); fixtures.push(f);
      const built = buildOperationsRuntime(f.runtimeOptions());
      if (!built.supported) throw new Error(`expected ${mode} to be supported`);
      // D3-2c: the five attachment operations, from the independent fixture, and the two Knowledge transfers (D3-10b) are the only other Knowledge registrations.
      expect(built.registry.ids().filter(id => id.startsWith("knowledge.")), mode).toEqual([...ids, "knowledge.create_thread", ...EXPECTED_KNOWLEDGE_ATTACHMENT_IDS,
        ...EXPECTED_PROJECT_TRANSFER_IDS.filter(id => id.startsWith("knowledge."))].sort());
      for (const id of EXPECTED_KNOWLEDGE_ATTACHMENT_IDS) {
        const kind = EXPECTED_KNOWLEDGE_ATTACHMENT_WRITES.includes(id) ? "mutation" : "read";
        expect(built.registry.get(id), id).toMatchObject({ id, kind, excludedListeners: ["worker"] });
        for (const listener of ["api", "mcp", "unix", "offline"] as const) expect(built.registry.availableOn(id, listener), `${mode} ${id} ${listener}`).toBe(true);
        expect(built.registry.availableOn(id, "worker"), `${mode} ${id} worker`).toBe(false);
      }
      for (const name of knowledgeContentNames) {
        const id = `knowledge.${name}`, operation = built.registry.get(id);
        expect(operation, id).toMatchObject({ id, kind: isKnowledgeContentWrite(name) ? "mutation" : "read", excludedListeners: ["worker"] });
        if (isKnowledgeContentWrite(name)) expect(operation, id).toMatchObject({ retain: true, effect: { mode: "admitted", commitPoint: "declared" } });
        for (const listener of ["api", "mcp", "unix", "offline"] as const) expect(built.registry.availableOn(id, listener), `${mode} ${id} ${listener}`).toBe(true);
        expect(built.registry.availableOn(id, "worker"), `${mode} ${id} worker`).toBe(false);
      }
      expect(built.registry.idsOn("worker").filter(id => id.startsWith("knowledge.")), mode).toEqual([]);
      // Approval stays human-only with a fresh login on the mounted copy.
      expect(built.registry.get("knowledge.approve_memory")!.requirement, mode).toMatchObject({ agents: false, freshLogin: true });
    }
    const legacy = await knowledgeFixture("legacy", { grants }); fixtures.push(legacy);
    const unsupported = buildOperationsRuntime(legacy.runtimeOptions());
    expect(unsupported.supported).toBe(false);
    expect(unsupported).not.toHaveProperty("registry");
    expect(unsupported).not.toHaveProperty("runner");
  });

  it("takes the store's thread writer for the family on its first write, inside admission, and only once", async () => {
    const f = await knowledgeFixture("open", { grants }); fixtures.push(f);
    const writer = vi.spyOn(f.store, "knowledgeThreadWriter");
    const built = buildOperationsRuntime(f.runtimeOptions());
    if (!built.supported) throw new Error("expected a supported mode");
    // Composition: create_thread's own writer only; the content family touched nothing.
    expect(writer).toHaveBeenCalledTimes(1);
    const minted = await built.mint("api", none(), null, {});
    if (!minted.ok) throw new Error("mint");
    const operations = registered(built);
    // A read needs no writer.
    expect(await readOnce(built, operations.tasks, minted.context, { projectId: P })).toMatchObject({ result: { status: "committed" }, writes: [{ kind: "commit" }] });
    expect(writer).toHaveBeenCalledTimes(1);
    const first = await f.release(built.runner, operations.create_task, minted.context, { projectId: P, title: "First", description: "One." });
    expect(first.writes).toEqual([{ kind: "commit", value: { value: expect.objectContaining({ title: "First" }) }, admitted: 1 }]);
    expect(writer).toHaveBeenCalledTimes(2);
    await f.release(built.runner, operations.create_task, minted.context, { projectId: P, title: "Second", description: "Two." });
    expect(writer).toHaveBeenCalledTimes(2);
    writer.mockRestore();
  });

  it("authorizes a read and a write by grant, replays without a second effect or notification, and publishes nothing on a refusal", async () => {
    const w = await world("better-auth");
    const { f } = w;
    const writer = await w.mint("mcp", await f.agent("bot", [["operator", P]]));
    const reader = await w.mint("api", await f.agent("reader", [["reader", P]]));
    const stranger = await w.mint("api", await f.agent("stranger", [["operator", "project-b"]]));
    const raw = { projectId: P, title: "Ship", description: "Deliver it." };
    const written = await f.release(w.c.runner, w.operations.create_task, writer, raw, { idempotencyKey: "a-1" });
    expect(written.result).toEqual({ status: "committed" });
    const T = (written.writes[0].value as { value: KnowledgeTask }).value.id;
    expect(f.notifications).toEqual([P]);
    // The replay answers the retained DTO; nothing is written or published again.
    expect(await f.release(w.c.runner, w.operations.create_task, writer, raw, { idempotencyKey: "a-1" })).toEqual(written);
    expect(f.notifications).toEqual([P]);
    // A reader reads it, but may not write; a caller without a grant on the project does not see it.
    expect(await w.read<KnowledgeTask>("task", reader, { projectId: P, taskId: T })).toMatchObject({ id: T, createdBy: "bot" });
    expect(await f.release(w.c.runner, w.operations.create_task, reader, raw, { idempotencyKey: "a-2" })).toEqual({ result: { status: "committed" },
      writes: [{ kind: "refuse", value: answer("forbidden", 403, "permission_denied", "none", "not_started"), admitted: 1 }] });
    expect(await readOnce(w.c, w.operations.task, stranger, { projectId: P, taskId: T })).toEqual({ result: { status: "committed" },
      writes: [{ kind: "refuse", value: answer("not_found", 404, "resource_not_found", "none", null) }] });
    expect(f.notifications).toEqual([P]);
    expect(await f.records()).toEqual(["a-1 account:bot completed"]);
  });

  it("keeps the shared publisher total: a throw is logged by operation ID without its value, a rejection is absorbed, and offline publishes nothing", async () => {
    const f = await knowledgeFixture("open", { grants }); fixtures.push(f);
    const published: string[] = [];
    const throwing = buildOperationsRuntime({ ...f.runtimeOptions(), knowledge: { changed: (projectId: string) => { published.push(projectId); throw new Error("subscriber gone /secret"); } } });
    if (!throwing.supported) throw new Error("expected a supported mode");
    const minted = await throwing.mint("api", none(), null, {});
    if (!minted.ok) throw new Error("mint");
    const raw = { projectId: P, title: "Ship", description: "Deliver it." };
    const first = await f.release(throwing.runner, registered(throwing).create_task, minted.context, raw, { idempotencyKey: "p-1" });
    expect(first.result).toEqual({ status: "committed" });
    expect(published).toEqual([P]);
    expect(await f.records()).toEqual(["p-1 installation completed"]);
    expect(f.logs.lines).toEqual(expect.arrayContaining([{ message: "operations.knowledge_notification_failed", details: { operationId: "knowledge.create_task" } }]));
    expect(JSON.stringify(f.logs.lines)).not.toContain("secret");
    // A rejected promise is absorbed the same way; the replay publishes nothing.
    const rejecting = buildOperationsRuntime({ ...f.runtimeOptions(), knowledge: { changed: (projectId: string) => { published.push(projectId); return Promise.reject(new Error("later")); } } });
    if (!rejecting.supported) throw new Error("expected a supported mode");
    const again = await rejecting.mint("api", none(), null, {});
    if (!again.ok) throw new Error("mint");
    expect((await f.release(rejecting.runner, registered(rejecting).create_task, again.context, raw, { idempotencyKey: "p-1" })).writes).toEqual(first.writes);
    expect((await f.release(rejecting.runner, registered(rejecting).create_task, again.context, { ...raw, title: "Again" }, { idempotencyKey: "p-2" })).result)
      .toEqual({ status: "committed" });
    expect(published).toEqual([P, P]);
    // Let the absorbed rejection settle inside this test: an unhandled one fails the run.
    await new Promise(resolve => setTimeout(resolve, 0));
    // Without a publisher (offline callers) the write completes and nothing is published.
    const offline = buildOperationsRuntime(f.runtimeOptions());
    if (!offline.supported) throw new Error("expected a supported mode");
    const local = await offline.mintOffline(() => true, {});
    if (!local.ok) throw new Error("mint");
    expect((await f.release(offline.runner, registered(offline).create_task, local.context, { ...raw, title: "Offline" })).result).toEqual({ status: "committed" });
    expect(published).toEqual([P, P]);
  });
});

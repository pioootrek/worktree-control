// test-tier: heavy (durable SQLite stores)
import { afterEach, describe, expect, it } from "vitest";
import { knowledgeContentPorts } from "@/server/bootstrap/knowledge-content";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import type { KnowledgeMemory } from "@/shared/contracts/knowledge-memory";
import { memorySchemas } from "@/shared/contracts/knowledge-memory-schemas";
import { isKnowledgeContentWrite, type KnowledgeContentName } from "@/shared/contracts/knowledge-content";
import { KnowledgeError, KnowledgeService, type KnowledgeOperationsMutationContext } from "@/server/modules/knowledge";
import { none, NOW, presentedBearer } from "./adapters/credential-verifier-fixture";
import type { AuthenticationContext } from "./authentication-context";
import { createKnowledgeContentOperations, type KnowledgeContentPorts } from "./knowledge-content";
import { answer, knowledgeFixture, type GrantRows, type KnowledgeFixture, type Mode } from "./knowledge-writes-fixture";
import { RETIRED_LEGACY_KNOWLEDGE_OPERATIONS } from "./knowledge-expectations-fixture";
import type { AnyOperation } from "./operation";

/**
 * D3-2a boundaries of the 26 Knowledge content operations over the real
 * composition: the SQLite store and resolver, grants, verifiers, retention and
 * the bootstrap ports, released exactly as the transports release them. The
 * definitions are built here over the same ports the composition mounts
 * (D3-2b), so a port can be observed; the reply-parent case also reads
 * through the composition's registered operation and checks that the retired
 * legacy envelope refuses every content name.
 *
 * Covered: every primary record slot refused identically for a foreign, a
 * wrong-kind and a missing record, even for full authority and for a caller
 * authorized on both projects; masking before permissions, the human-only flag
 * and the archived state; stale revisions; the same key; a revoked grant at
 * release and at replay; the retained-size refusal of a stored legacy memory;
 * a record at the last safe revision; reply parents of imported reply IDs
 * such as `__proto__` and `toJSON`; the original `previousJson` of a legacy
 * memory longer than one Mi of UTF-16 units.
 * Every refusal is compared with its five public fields, and a refusal before
 * the commit point leaves no row, history, retained record or notification,
 * and its key free. Positive round trips and the approval cases have their own
 * suites.
 */

const A = "project-a", B = "project-b";
const AT = new Date(NOW).toISOString();

/** Project grants rows, written directly: no release command grants a project role yet. */
const grants: GrantRows = {
  insert: (database, account, role, projectId) => database.prepare(
    "INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,?,'project',?,?)").run(account, role, projectId, AT),
  remove: (database, account, role) => {
    if (role) database.prepare("DELETE FROM account_grants WHERE account_id=? AND role=?").run(account, role);
    else database.prepare("DELETE FROM account_grants WHERE account_id=?").run(account);
  },
};
const fixtures: KnowledgeFixture[] = [];
afterEach(() => { for (const f of fixtures.splice(0)) f.cleanup(); });

// Seeded records -----------------------------------------------------------------
// Each project holds one record of every kind; the suffix names its project.
// A record of project B is "foreign" to a request on project A.

type Kind = "thread" | "reply" | "task" | "memory" | "relation" | "project";
const OWN: Readonly<Record<Kind, string>> = { thread: "th-a", reply: "re-a", task: "tk-a", memory: "m-a", relation: "rel-a", project: A };
const FOREIGN: Readonly<Record<Kind, string>> = { thread: "th-b", reply: "re-b", task: "tk-b", memory: "m-b", relation: "rel-b", project: B };
/** A record of project A of another kind, under the ID the slot names. */
const WRONG_KIND: Readonly<Record<Kind, string>> = { thread: "tk-a", reply: "th-a", task: "th-a", memory: "tk-a", relation: "tk-a", project: "th-a" };
const MISSING = "missing-1";

const seedContext = (projectId: string): KnowledgeOperationsMutationContext =>
  ({ via: "operations", projectId, actor: { principalId: "seed", authenticationMethod: "agent_token" } });
const memoryRow = (projectId: string, id: string, extra: Partial<KnowledgeMemory> = {}): KnowledgeMemory => ({
  id, projectId, title: "Memory", body: "Body.", category: "decision", tags: [], legacyId: null,
  sources: [{ kind: "thread", id: projectId === A ? "th-a" : "th-b", revision: 1 }],
  status: "active", approval: null, supersededBy: null, revision: 1, createdBy: "seed", createdAt: AT, updatedAt: AT, ...extra,
});

/** One record of every kind in both projects, written by a seeding agent through the store's own writes. */
async function seed(f: KnowledgeFixture): Promise<void> {
  await f.agent("seed");
  await f.admitted(() => {
    for (const [projectId, s] of [[A, "a"], [B, "b"]] as const) {
      const context = seedContext(projectId);
      f.store.createThread({ id: `th-${s}`, projectId, title: "Thread", body: "Body.", revision: 1, createdBy: "seed", createdAt: AT, updatedAt: AT }, context);
      f.store.createReply({ id: `re-${s}`, projectId, threadId: `th-${s}`, body: "Reply.", revision: 1, createdBy: "seed", createdAt: AT, updatedAt: AT }, context);
      f.store.createTaskFromThread(
        { id: `tk-${s}`, projectId, title: "Task", description: "Scope.", status: "open", priority: "now", revision: 1, createdBy: "seed", createdAt: AT, updatedAt: AT },
        { id: `rel-${s}`, projectId, type: "derived_from", sourceKind: "task", sourceId: `tk-${s}`, targetKind: "thread", targetId: `th-${s}`, revision: 1, createdBy: "seed", createdAt: AT },
        context);
      for (const id of [`m-${s}`, `m2-${s}`]) f.store.saveMemory(memoryRow(projectId, id), null, "create_memory", context);
    }
  });
}

// Inputs -------------------------------------------------------------------------

const memoryFields = { title: "Memory", body: "Updated.", category: "note", tags: ["tag"], legacyId: null, sources: [{ kind: "thread", id: "th-a", revision: 1 }] };
const baseState = () => ({
  changeNote: "Recorded the review.",
  outcome: { known: false },
  blockers: [],
  nextStep: { known: false },
  ownerDecision: { state: "not_needed" },
  delivery: { merge: { applies: false }, ci: { known: false }, review: { applies: false }, evidence: { known: false }, deploy: { applies: false } },
});
/** A valid input of every operation on project A, naming its own records at their seeded revisions. */
const BASE: Readonly<Record<KnowledgeContentName, Record<string, unknown>>> = {
  memories: { projectId: A },
  memory: { projectId: A, memoryId: "m-a" },
  create_memory: { projectId: A, ...memoryFields },
  update_memory: { projectId: A, memoryId: "m-a", expectedRevision: 1, ...memoryFields },
  approve_memory: { projectId: A, memoryId: "m-a", expectedRevision: 1 },
  archive_memory: { projectId: A, memoryId: "m-a", expectedRevision: 1 },
  restore_memory: { projectId: A, memoryId: "m-a", expectedRevision: 1 },
  supersede_memory: { projectId: A, memoryId: "m-a", expectedRevision: 1, replacementId: "m2-a", replacementRevision: 1 },
  search: { projectId: A, query: "Body" },
  task_context: { projectId: A, taskId: "tk-a" },
  check_context_export: { projectId: A, taskId: "tk-a", fingerprint: "a".repeat(64) },
  export_context: { projectId: A, taskId: "tk-a", format: "markdown" },
  threads: { projectId: A },
  reply: { projectId: A, replyId: "re-a" },
  thread: { projectId: A, threadId: "th-a" },
  replies: { projectId: A, threadId: "th-a" },
  tasks: { projectId: A },
  task: { projectId: A, taskId: "tk-a" },
  relations: { projectId: A, recordId: "tk-a", recordKind: "task" },
  history: { projectId: A, recordId: "th-a", recordKind: "thread" },
  create_reply: { projectId: A, threadId: "th-a", body: "Reply." },
  create_task: { projectId: A, title: "Task", description: "Scope." },
  task_from_thread: { projectId: A, threadId: "th-a", title: "Task", description: "Scope." },
  update_task: { projectId: A, taskId: "tk-a", expectedRevision: 1, title: "Task", description: "Scope.", priority: "now", status: "in_progress" },
  task_state: { projectId: A, taskId: "tk-a" },
  update_task_state: { projectId: A, taskId: "tk-a", expectedRevision: 1, state: baseState() },
};
const input = (name: KnowledgeContentName, extra: Record<string, unknown> = {}) => ({ ...structuredClone(BASE[name]), ...extra });

/** Every primary record slot of section 3.8: the operation, the input field, the kind it names, and input that selects the kind. */
interface SlotCase { name: KnowledgeContentName; field: string; kind: Kind; own?: string; extra?: Record<string, unknown> }
const SLOTS: readonly SlotCase[] = [
  { name: "memory", field: "memoryId", kind: "memory" },
  { name: "update_memory", field: "memoryId", kind: "memory" },
  { name: "approve_memory", field: "memoryId", kind: "memory" },
  { name: "archive_memory", field: "memoryId", kind: "memory" },
  { name: "restore_memory", field: "memoryId", kind: "memory" },
  { name: "supersede_memory", field: "memoryId", kind: "memory" },
  { name: "supersede_memory", field: "replacementId", kind: "memory", own: "m2-a" },
  { name: "task_context", field: "taskId", kind: "task" },
  { name: "check_context_export", field: "taskId", kind: "task" },
  { name: "export_context", field: "taskId", kind: "task" },
  { name: "reply", field: "replyId", kind: "reply" },
  { name: "thread", field: "threadId", kind: "thread" },
  { name: "replies", field: "threadId", kind: "thread" },
  { name: "task", field: "taskId", kind: "task" },
  { name: "relations", field: "recordId", kind: "task" },
  { name: "relations", field: "recordId", kind: "memory", extra: { recordKind: "memory" } },
  { name: "history", field: "recordId", kind: "thread" },
  { name: "history", field: "recordId", kind: "relation", extra: { recordKind: "relation" } },
  { name: "history", field: "recordId", kind: "project", extra: { recordKind: "project" } },
  { name: "create_reply", field: "threadId", kind: "thread" },
  { name: "task_from_thread", field: "threadId", kind: "thread" },
  { name: "update_task", field: "taskId", kind: "task" },
  { name: "task_state", field: "taskId", kind: "task" },
  { name: "update_task_state", field: "taskId", kind: "task" },
];
const slotLabel = (slot: SlotCase) => `${slot.name}.${slot.field}${slot.extra ? `(${String(slot.extra.recordKind)})` : ""}`;
const VARIANTS = ["own", "foreign", "wrong_kind", "missing"] as const;
const idOf = (slot: SlotCase, variant: typeof VARIANTS[number]) =>
  variant === "own" ? slot.own ?? OWN[slot.kind] : variant === "foreign" ? FOREIGN[slot.kind] : variant === "wrong_kind" ? WRONG_KIND[slot.kind] : MISSING;

// Answers ------------------------------------------------------------------------

interface Outcome { kind: "commit" | "refuse"; value: unknown }
const refused = (category: string, status: number, reason: string, effect: "not_started" | "committed" | null, retry = "none"): Outcome =>
  ({ kind: "refuse", value: answer(category, status, reason, retry, effect) });
const effectOf = (name: KnowledgeContentName) => isKnowledgeContentWrite(name) ? "not_started" as const : null;
const notFound = (name: KnowledgeContentName) => refused("not_found", 404, "resource_not_found", effectOf(name));
const forbidden = (name: KnowledgeContentName, reason: string) => refused("forbidden", 403, reason, effectOf(name));
const archived = refused("conflict", 409, "project_archived", "not_started");
const stale = refused("conflict", 409, "revision_conflict", "not_started");
const invalid = refused("invalid_request", 400, "invalid_input", "not_started");

// World --------------------------------------------------------------------------

async function world(mode: Mode = "better-auth") {
  const f = await knowledgeFixture(mode, { grants, humans: mode === "better-auth" }); fixtures.push(f);
  const built = buildOperationsRuntime(f.runtimeOptions());
  if (!built.supported) throw new Error("expected a supported mode");
  const c = built;
  const mint = async (listener: "api" | "mcp" | "unix", presented = none(), session: Parameters<typeof c.mint>[2] = null) => {
    const minted = await c.mint(listener, presented, session, {});
    if (!minted.ok) throw new Error(`mint refused: ${minted.error.reason}`);
    return minted.context;
  };
  await seed(f);
  const ports = knowledgeContentPorts(f.store, projectId => { f.notifications.push(projectId); });
  const operations = createKnowledgeContentOperations(ports);
  /**
   * One request, released as HTTP releases it: a mutation through
   * `mutationRelease`, a read through `readRelease`, each with a direct
   * `commit` and `refuse`. Returns the one write that reached the caller.
   */
  const call = async (context: AuthenticationContext, name: KnowledgeContentName, raw: unknown, key?: string,
    definitions: Readonly<Record<KnowledgeContentName, AnyOperation>> = operations): Promise<Outcome> => {
    const op = definitions[name];
    if (op.kind === "read") {
      const writes: Outcome[] = [];
      const result = await c.runner.readRelease(op, context, raw, {
        eligible: () => true, connected: () => true, deadline: Number.MAX_SAFE_INTEGER,
        commit(value) { writes.push({ kind: "commit", value: structuredClone(value) }); },
        refuse(error) { writes.push({ kind: "refuse", value: error }); },
      });
      expect(result).toEqual({ status: "committed" });
      expect(writes).toHaveLength(1);
      return writes[0];
    }
    const released = await f.release(c.runner, op, context, raw, key === undefined ? {} : { idempotencyKey: key });
    expect(released.result).toEqual({ status: "committed" });
    expect(released.writes).toHaveLength(1);
    const [write] = released.writes;
    expect(write.admitted).toBe(1);
    return { kind: write.kind, value: write.value };
  };
  /** Every durable row a content write or a keyed request could leave. */
  const TABLES = ["knowledge_projects", "knowledge_threads", "knowledge_replies", "knowledge_tasks", "knowledge_memories", "knowledge_relations",
    "knowledge_history", "knowledge_idempotency", "operation_idempotency"] as const;
  const snapshot = () => f.admitted(() => Object.fromEntries(TABLES.map(table => [table, f.database.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all()])));
  const agent = async (id: string, roles: ReadonlyArray<[role: string, projectId: string]>) => mint("api", await f.agent(id, roles));
  const human = async (id: string, roles: ReadonlyArray<[role: string, projectId: string]>) => {
    const h = await f.human(id, roles);
    return mint("api", h.presented, h.session);
  };
  return { f, c, mint, ports, operations, call, snapshot, agent, human };
}
type World = Awaited<ReturnType<typeof world>>;

// Tests --------------------------------------------------------------------------

interface Caller { label: string; mode: Mode; agent: boolean; context(w: World): Promise<AuthenticationContext> }
const CALLERS: readonly Caller[] = [
  { label: "the operator on the unix socket (full authority)", mode: "better-auth", agent: false, context: w => w.mint("unix") },
  { label: "the installation in token mode (full authority)", mode: "token", agent: false, context: w => w.mint("api", presentedBearer(w.f.installationSecret)) },
  { label: "a human maintainer of both projects", mode: "better-auth", agent: false, context: w => w.human("hana", [["maintainer", A], ["maintainer", B]]) },
  { label: "an agent operator of both projects", mode: "better-auth", agent: true, context: w => w.agent("bot", [["operator", A], ["operator", B]]) },
];

describe("knowledge content: every primary record slot", () => {
  it.each(CALLERS)("refuses a foreign, a wrong-kind and a missing record identically for $label", async caller => {
    const w = await world(caller.mode);
    const context = await caller.context(w);
    // Archived, so the own record proves the slot resolves: a read releases, a write reaches the archived state.
    await w.f.setProjectStatus(A, "archived");
    const before = await w.snapshot();
    const seen: Record<string, unknown> = {}, expected: Record<string, unknown> = {};
    for (const slot of SLOTS) {
      for (const variant of VARIANTS) {
        const label = `${slotLabel(slot)} ${variant}`;
        const raw = input(slot.name, { ...slot.extra, [slot.field]: idOf(slot, variant) });
        seen[label] = await w.call(context, slot.name, raw, `${slot.name}.${variant}`);
        const write = isKnowledgeContentWrite(slot.name);
        expected[label] = variant !== "own" ? notFound(slot.name)
          : caller.agent && slot.name === "approve_memory" ? forbidden(slot.name, "human_only")
            : caller.agent && slot.name === "export_context" ? forbidden(slot.name, "permission_denied")
              : write ? archived : { kind: "commit", value: expect.anything() };
      }
    }
    expect(seen).toEqual(expected);
    // Nothing was written, retained or announced; every key stays free.
    expect(await w.snapshot()).toEqual(before);
    expect(await w.f.records()).toEqual([]);
    expect(w.f.notifications).toEqual([]);
  });

  it("masks before permissions, the human-only flag and fresh login: a record the caller may not act on is told apart only when it exists", async () => {
    const w = await world();
    const stranger = await w.agent("stranger", [["operator", B]]);
    const reader = await w.agent("reader", [["reader", A]]);
    const bot = await w.agent("bot", [["operator", A]]);
    const rita = await w.human("rita", [["reader", A]]);
    const before = await w.snapshot();
    const names = Object.keys(BASE) as KnowledgeContentName[];
    // A caller who cannot see project A learns nothing about any operation on it.
    for (const name of names) expect(await w.call(stranger, name, input(name), `s.${name}`), name).toEqual(notFound(name));
    // A reader may read, but no write: the existing record is forbidden, a missing one not_found. For an
    // agent the human-only flag of approval answers before the permission does.
    const slotWrites = SLOTS.filter(slot => isKnowledgeContentWrite(slot.name));
    for (const name of names.filter(name => isKnowledgeContentWrite(name))) {
      expect(await w.call(reader, name, input(name), `r.${name}`), name).toEqual(forbidden(name, name === "approve_memory" ? "human_only" : "permission_denied"));
    }
    for (const slot of slotWrites) {
      expect(await w.call(reader, slot.name, input(slot.name, { [slot.field]: MISSING }), `r.${slot.name}`), slotLabel(slot)).toEqual(notFound(slot.name));
    }
    expect(await w.call(reader, "export_context", input("export_context"))).toEqual(forbidden("export_context", "permission_denied"));
    expect(await w.call(reader, "export_context", input("export_context", { taskId: FOREIGN.task }))).toEqual(notFound("export_context"));
    // Approval: an agent meets the human-only flag, a human reader the permission, only once the memory resolves.
    for (const [context, reason] of [[bot, "human_only"], [rita, "permission_denied"]] as const) {
      expect(await w.call(context, "approve_memory", input("approve_memory"), "approve")).toEqual(forbidden("approve_memory", reason));
      for (const id of [FOREIGN.memory, WRONG_KIND.memory, MISSING]) {
        expect(await w.call(context, "approve_memory", input("approve_memory", { memoryId: id }), "approve"), id).toEqual(notFound("approve_memory"));
      }
    }
    // A replacement: either slot foreign, of another kind or missing is not_found; two own slots reach the domain.
    for (const id of [FOREIGN.memory, WRONG_KIND.memory, MISSING]) {
      expect(await w.call(bot, "supersede_memory", input("supersede_memory", { replacementId: id }), "supersede"), id).toEqual(notFound("supersede_memory"));
      expect(await w.call(bot, "supersede_memory", input("supersede_memory", { memoryId: id }), "supersede"), id).toEqual(notFound("supersede_memory"));
    }
    expect(await w.call(bot, "supersede_memory", input("supersede_memory", { replacementId: "m-a" }), "supersede")).toEqual(invalid);
    expect(await w.snapshot()).toEqual(before);
    expect(w.f.notifications).toEqual([]);
  });
});

describe("knowledge content: domain refusals before the commit point", () => {
  it("answers fixed public reasons without the domain's message, revision or details, and writes nothing", async () => {
    const w = await world();
    const bot = await w.agent("bot", [["operator", A], ["operator", B]]);
    const before = await w.snapshot();
    // Nested citations are not slots: the domain checks them in the input's project, with the slot's answer.
    for (const source of [{ kind: "thread", id: FOREIGN.thread, revision: 1 }, { kind: "task", id: "th-a", revision: 1 }, { kind: "memory", id: MISSING, revision: 1 }]) {
      expect(await w.call(bot, "create_memory", input("create_memory", { sources: [source] }), "cite"), source.id).toEqual(notFound("create_memory"));
      expect(await w.call(bot, "update_memory", input("update_memory", { sources: [source] }), "cite"), source.id).toEqual(notFound("update_memory"));
    }
    for (const id of [FOREIGN.memory, WRONG_KIND.memory, MISSING]) {
      const state = { ...baseState(), ownerDecision: { state: "recorded", decisionRef: { id, revision: 1 } } };
      expect(await w.call(bot, "update_task_state", input("update_task_state", { state }), "decision"), id).toEqual(notFound("update_task_state"));
    }
    // Invariants of the domain: a memory cannot replace itself, and only an archived memory can be restored.
    expect(await w.call(bot, "supersede_memory", input("supersede_memory", { replacementId: "m-a" }), "self")).toEqual(invalid);
    expect(await w.call(bot, "restore_memory", input("restore_memory"), "restore")).toEqual(invalid);
    expect(await w.snapshot()).toEqual(before);
    expect(w.f.notifications).toEqual([]);
  });

  it("refuses a stale revision as revision_conflict with nothing started, and the same key then runs fresh", async () => {
    const w = await world();
    const bot = await w.agent("bot", [["operator", A]]);
    const hana = await w.human("hana", [["maintainer", A]]);
    const before = await w.snapshot();
    const cases: ReadonlyArray<[AuthenticationContext, KnowledgeContentName, Record<string, unknown>]> = [
      [bot, "update_memory", { expectedRevision: 2 }],
      [bot, "archive_memory", { expectedRevision: 2 }],
      [bot, "restore_memory", { expectedRevision: 2 }],
      [bot, "supersede_memory", { expectedRevision: 2 }],
      [bot, "supersede_memory", { replacementRevision: 2 }],
      [bot, "update_task", { expectedRevision: 2 }],
      [bot, "update_task_state", { expectedRevision: 2 }],
      [hana, "approve_memory", { expectedRevision: 2 }],
    ];
    for (const [index, [context, name, extra]] of cases.entries()) {
      expect(await w.call(context, name, input(name, extra), `stale-${index}`), `${name} ${JSON.stringify(extra)}`).toEqual(stale);
    }
    expect(await w.snapshot()).toEqual(before);
    expect(w.f.notifications).toEqual([]);
    // The refusal gave its reservation back: the key carries a corrected request, which commits and then replays.
    const fresh = await w.call(bot, "update_task", input("update_task"), "stale-5");
    expect(fresh).toEqual({ kind: "commit", value: { value: expect.objectContaining({ id: "tk-a", revision: 2, status: "in_progress", createdBy: "seed" }) } });
    expect(await w.call(bot, "update_task", input("update_task"), "stale-5")).toEqual(fresh);
    expect(await w.f.records()).toEqual(["stale-5 account:bot completed"]);
    expect(w.f.notifications).toEqual([A]);
  });

  it("an archived project: reads release, a write is refused before its revision and domain checks, and its key is free after a restore", async () => {
    const w = await world();
    const bot = await w.agent("bot", [["operator", A]]);
    await w.f.setProjectStatus(A, "archived");
    const before = await w.snapshot();
    expect((await w.call(bot, "memory", input("memory"))).kind).toBe("commit");
    expect(await w.call(bot, "update_memory", input("update_memory", { expectedRevision: 9 }), "w1")).toEqual(archived);
    expect(await w.call(bot, "supersede_memory", input("supersede_memory", { replacementId: "m-a" }), "w2")).toEqual(archived);
    expect(await w.call(bot, "create_task", input("create_task"), "w3")).toEqual(archived);
    // A missing record is still masked first.
    expect(await w.call(bot, "update_memory", input("update_memory", { memoryId: MISSING }), "w1")).toEqual(notFound("update_memory"));
    expect(await w.snapshot()).toEqual(before);
    expect(w.f.notifications).toEqual([]);
    await w.f.setProjectStatus(A, "active");
    expect(await w.call(bot, "update_memory", input("update_memory", { expectedRevision: 9 }), "w1")).toEqual(stale);
    expect(await w.call(bot, "update_memory", input("update_memory"), "w1"))
      .toEqual({ kind: "commit", value: { value: expect.objectContaining({ id: "m-a", revision: 2, body: "Updated.", createdBy: "seed" }) } });
    expect(await w.call(bot, "create_task", input("create_task"), "w3"))
      .toEqual({ kind: "commit", value: { value: expect.objectContaining({ title: "Task", revision: 1, createdBy: "bot" }) } });
    expect(await w.f.records()).toEqual(["w1 account:bot completed", "w3 account:bot completed"]);
    expect(w.f.notifications).toEqual([A, A]);
  });
});

describe("knowledge content: keys and replay", () => {
  it("replays the retained result under the same key, refuses another input as a conflict, and masks a foreign record before the key", async () => {
    const w = await world();
    const bot = await w.agent("bot", [["operator", A], ["operator", B]]);
    const archivedOnce = await w.call(bot, "archive_memory", input("archive_memory"), "k");
    expect(archivedOnce).toEqual({ kind: "commit", value: { value: expect.objectContaining({ id: "m-a", status: "archived", revision: 2 }) } });
    const history = () => w.f.admitted(() => (w.f.database.prepare("SELECT count(*) AS n FROM knowledge_history WHERE record_id='m-a'").get() as { n: number }).n);
    expect(await history()).toBe(2);
    expect(w.f.notifications).toEqual([A]);
    // The same request: the retained result, no second effect or notification.
    expect(await w.call(bot, "archive_memory", input("archive_memory"), "k")).toEqual(archivedOnce);
    // Another authorized input under the key: a conflict. A foreign or missing record: not_found, before the key is read.
    expect(await w.call(bot, "archive_memory", input("archive_memory", { memoryId: "m2-a" }), "k")).toEqual(refused("conflict", 409, "idempotency_conflict", "not_started"));
    for (const id of [FOREIGN.memory, WRONG_KIND.memory, MISSING]) {
      expect(await w.call(bot, "archive_memory", input("archive_memory", { memoryId: id }), "k"), id).toEqual(notFound("archive_memory"));
    }
    expect(await history()).toBe(2);
    expect(w.f.notifications).toEqual([A]);
    // The key namespace is per operation: the same key on restore runs fresh.
    expect(await w.call(bot, "restore_memory", input("restore_memory", { expectedRevision: 2 }), "k"))
      .toEqual({ kind: "commit", value: { value: expect.objectContaining({ id: "m-a", status: "active", revision: 3 }) } });
    // The runner owns replay: the archive key still answers its retained result, not the current memory.
    expect(await w.call(bot, "archive_memory", input("archive_memory"), "k")).toEqual(archivedOnce);
    expect(await history()).toBe(3);
    expect(await w.f.records()).toEqual(["k account:bot completed", "k account:bot completed"]);
    expect(w.f.notifications).toEqual([A, A]);
  });

  it("decides the release and every replay on current grants: revoked during the effect, revoked, reduced and restored", async () => {
    const w = await world();
    const bot = await w.agent("bot", [["operator", A]]);
    // The grants go while the effect runs, after the store write: the effect stands, its release is denied.
    const revoking: KnowledgeContentPorts = { ...w.ports, execute: (request, scope) => {
      const value = w.ports.execute(request, scope);
      grants.remove(w.f.database, "bot");
      return value;
    } };
    const definitions = createKnowledgeContentOperations(revoking);
    expect(await w.call(bot, "update_task", input("update_task"), "rel", definitions)).toEqual(refused("not_found", 404, "resource_not_found", "committed"));
    expect(await w.f.admitted(() => w.f.store.getTask(A, "tk-a"))).toMatchObject({ revision: 2, status: "in_progress" });
    expect(await w.f.admitted(() => w.f.database.prepare("SELECT operation,principal_id,authentication_method,revision FROM knowledge_history WHERE record_id='tk-a' ORDER BY id").all()))
      .toEqual([{ operation: "created", principal_id: "seed", authentication_method: "agent_token", revision: 1 },
        { operation: "updated", principal_id: "bot", authentication_method: "agent_token", revision: 2 }]);
    expect(await w.f.records()).toEqual(["rel account:bot completed"]);
    const settled = await w.snapshot();
    // Revoked: the replay and a read are not_found; a reader may read but not replay a write.
    expect(await w.call(bot, "update_task", input("update_task"), "rel")).toEqual(notFound("update_task"));
    expect(await w.call(bot, "task", input("task"))).toEqual(notFound("task"));
    await w.f.grant("bot", "reader", A);
    expect(await w.call(bot, "update_task", input("update_task"), "rel")).toEqual(forbidden("update_task", "permission_denied"));
    expect(await w.snapshot()).toEqual(settled);
    // Restored: the retained result, with no second effect.
    await w.f.grant("bot", "operator", A);
    expect(await w.call(bot, "update_task", input("update_task"), "rel"))
      .toEqual({ kind: "commit", value: { value: expect.objectContaining({ id: "tk-a", revision: 2, status: "in_progress", createdBy: "seed" }) } });
    expect(await w.snapshot()).toEqual(settled);
  });
});

describe("knowledge content: retained size of stored legacy content", () => {
  it("refuses a write whose candidate carries an oversized legacy memory before the commit point, and frees its key", async () => {
    const w = await world();
    const bot = await w.agent("bot", [["operator", A]]);
    const hana = await w.human("hana", [["maintainer", A]]);
    // Valid for the legacy schema (65536 characters, untrimmed), never for this surface: each character escapes to six JSON bytes.
    const body = "\u0001".repeat(65_536);
    await w.f.admitted(() => { w.f.store.saveMemory(memoryRow(A, "m-big", { body }), null, "create_memory", seedContext(A)); });
    const before = await w.snapshot();
    const tooLarge = refused("payload_too_large", 413, "result_too_large", "not_started");
    expect(await w.call(bot, "archive_memory", input("archive_memory", { memoryId: "m-big" }), "big")).toEqual(tooLarge);
    expect(await w.call(hana, "approve_memory", input("approve_memory", { memoryId: "m-big" }), "big")).toEqual(tooLarge);
    expect(await w.snapshot()).toEqual(before);
    expect(w.f.notifications).toEqual([]);
    // A write that replaces the body fits; the refused key then carries the archive.
    expect(await w.call(bot, "update_memory", input("update_memory", { memoryId: "m-big" })))
      .toEqual({ kind: "commit", value: { value: expect.objectContaining({ id: "m-big", body: "Updated.", revision: 2 }) } });
    expect(await w.call(bot, "archive_memory", input("archive_memory", { memoryId: "m-big", expectedRevision: 2 }), "big"))
      .toEqual({ kind: "commit", value: { value: expect.objectContaining({ id: "m-big", status: "archived", revision: 3 }) } });
    expect(await w.f.records()).toEqual(["big account:bot completed"]);
    expect(w.f.notifications).toEqual([A, A]);
  });
});

describe("knowledge content: a record at the last safe revision", () => {
  const MAX = Number.MAX_SAFE_INTEGER;

  it("refuses every write of it as invalid_input before the commit point, still reads and cites it, and writes up to it", async () => {
    const w = await world();
    const bot = await w.agent("bot", [["operator", A]]);
    const hana = await w.human("hana", [["maintainer", A]]);
    // Seeded through the store's own writes, which store the given revision.
    await w.f.admitted(() => {
      const context = seedContext(A);
      for (const [id, revision, status] of [["m-max", MAX, "active"], ["m-max-archived", MAX, "archived"], ["m-near", MAX - 1, "active"]] as const) {
        w.f.store.saveMemory(memoryRow(A, id, { revision, status }), null, "create_memory", context);
      }
      for (const [id, revision] of [["tk-max", MAX], ["tk-near", MAX - 1]] as const) {
        w.f.store.createTask({ id, projectId: A, title: "Task", description: "Scope.", status: "open", priority: "now", revision, createdBy: "seed", createdAt: AT, updatedAt: AT }, context);
      }
    });
    const before = await w.snapshot();
    const atMax: ReadonlyArray<[AuthenticationContext, KnowledgeContentName, Record<string, unknown>]> = [
      [bot, "update_memory", { memoryId: "m-max", expectedRevision: MAX }],
      [hana, "approve_memory", { memoryId: "m-max", expectedRevision: MAX }],
      [bot, "archive_memory", { memoryId: "m-max", expectedRevision: MAX }],
      [bot, "restore_memory", { memoryId: "m-max-archived", expectedRevision: MAX }],
      [bot, "supersede_memory", { memoryId: "m-max", expectedRevision: MAX }],
      [bot, "update_task", { taskId: "tk-max", expectedRevision: MAX }],
      [bot, "update_task_state", { taskId: "tk-max", expectedRevision: MAX }],
    ];
    for (const [context, name, extra] of atMax) {
      expect(await w.call(context, name, input(name, extra), `max-${name}`), `${name} ${JSON.stringify(extra)}`).toEqual(invalid);
    }
    // A stale revision is still a conflict, never the limit.
    for (const [name, extra] of [["update_memory", { memoryId: "m-max", expectedRevision: MAX - 1 }], ["update_task", { taskId: "tk-max", expectedRevision: 1 }],
      ["update_task_state", { taskId: "tk-max", expectedRevision: MAX - 1 }]] as const) {
      expect(await w.call(bot, name, input(name, extra), `stale-${name}`), name).toEqual(stale);
    }
    // Nothing was written, retained or announced.
    expect(await w.snapshot()).toEqual(before);
    expect(await w.f.records()).toEqual([]);
    expect(w.f.notifications).toEqual([]);

    // Reads of it release with its revision.
    expect(await w.call(bot, "memory", input("memory", { memoryId: "m-max" }))).toEqual({ kind: "commit", value: expect.objectContaining({ id: "m-max", revision: MAX }) });
    expect(await w.call(bot, "task", input("task", { taskId: "tk-max" }))).toEqual({ kind: "commit", value: expect.objectContaining({ id: "tk-max", revision: MAX }) });
    expect(await w.call(bot, "task_state", input("task_state", { taskId: "tk-max" })))
      .toEqual({ kind: "commit", value: expect.objectContaining({ task: expect.objectContaining({ id: "tk-max", revision: MAX }) }) });
    // A citation or a replacement at that revision does not change it.
    expect(await w.call(bot, "create_memory", input("create_memory", { sources: [{ kind: "memory", id: "m-max", revision: MAX }] }), "cite-memory"))
      .toEqual({ kind: "commit", value: { value: expect.objectContaining({ revision: 1, sources: [{ kind: "memory", id: "m-max", revision: MAX }] }) } });
    const recorded = { ...baseState(), ownerDecision: { state: "recorded", decisionRef: { id: "m-max", revision: MAX } } };
    expect(await w.call(bot, "update_task_state", input("update_task_state", { state: recorded }), "cite-state"))
      .toEqual({ kind: "commit", value: { value: expect.objectContaining({ task: expect.objectContaining({ id: "tk-a", revision: 2 }) }) } });
    expect(await w.call(bot, "supersede_memory", input("supersede_memory", { replacementId: "m-max", replacementRevision: MAX }), "replace"))
      .toEqual({ kind: "commit", value: { value: expect.objectContaining({ id: "m-a", status: "superseded", supersededBy: { id: "m-max", revision: MAX } }) } });

    // From one below, a write reaches it under a key a refusal gave back, and replays.
    const reached = await w.call(bot, "update_memory", input("update_memory", { memoryId: "m-near", expectedRevision: MAX - 1 }), "max-update_memory");
    expect(reached).toEqual({ kind: "commit", value: { value: expect.objectContaining({ id: "m-near", revision: MAX, body: "Updated." }) } });
    expect(await w.call(bot, "update_memory", input("update_memory", { memoryId: "m-near", expectedRevision: MAX - 1 }), "max-update_memory")).toEqual(reached);
    expect(await w.call(bot, "update_task_state", input("update_task_state", { taskId: "tk-near", expectedRevision: MAX - 1 }), "max-update_task_state"))
      .toEqual({ kind: "commit", value: { value: { task: expect.objectContaining({ id: "tk-near", revision: MAX }), state: expect.objectContaining({ taskRevision: MAX }) } } });
    // Reached, it is at the limit too.
    const settled = await w.snapshot();
    expect(await w.call(bot, "update_task", input("update_task", { taskId: "tk-near", expectedRevision: MAX }), "max-update_task")).toEqual(invalid);
    expect(await w.call(bot, "update_memory", input("update_memory", { memoryId: "m-near", expectedRevision: MAX }), "near-limit")).toEqual(invalid);
    expect(await w.snapshot()).toEqual(settled);
    expect(await w.f.records()).toEqual(["cite-memory account:bot completed", "cite-state account:bot completed", "max-update_memory account:bot completed",
      "max-update_task_state account:bot completed", "replace account:bot completed"]);
    expect(w.f.notifications).toEqual([A, A, A, A, A]);
  });
});

describe("knowledge content: reply parents of imported reply IDs", () => {
  it("cites replies named __proto__, toJSON and constructor, replays the write once, and reads every parent as a list entry", async () => {
    const w = await world();
    const bot = await w.agent("bot", [["operator", A]]);
    // A Hub import or project transfer stores any reply ID; a second thread proves each parent is the reply's own.
    const PARENTS: ReadonlyArray<[replyId: string, threadId: string]> = [["__proto__", "th-a"], ["toJSON", "th-a2"], ["constructor", "th-a"], ["re-plain", "th-a2"]];
    await w.f.admitted(() => {
      const a = seedContext(A), b = seedContext(B);
      w.f.store.createThread({ id: "th-a2", projectId: A, title: "Thread", body: "Body.", revision: 1, createdBy: "seed", createdAt: AT, updatedAt: AT }, a);
      for (const [id, threadId] of PARENTS) w.f.store.createReply({ id, projectId: A, threadId, body: "Reply.", revision: 1, createdBy: "seed", createdAt: AT, updatedAt: AT }, a);
      // Another prototype name, stored only in project B.
      w.f.store.createReply({ id: "valueOf", projectId: B, threadId: "th-b", body: "Reply.", revision: 1, createdBy: "seed", createdAt: AT, updatedAt: AT }, b);
    });
    const cite = (id: string) => ({ kind: "reply", id, revision: 1 });
    const outcome = (ids: readonly string[]) => ({ known: true, text: "Reviewed.", sources: ids.map(cite) });
    // `toJSON` is cited twice and a thread once more: each reply appears once, in citation order.
    const state = { ...baseState(), outcome: outcome(PARENTS.map(([id]) => id)),
      nextStep: { known: true, action: "Merge.", actor: "owner", sources: [cite("toJSON"), { kind: "thread", id: "th-a", revision: 1 }] } };
    const before = await w.snapshot();
    // A foreign or missing cited reply is not_found before the commit point, whatever its name.
    for (const id of ["valueOf", "re-b", MISSING]) {
      expect(await w.call(bot, "update_task_state", input("update_task_state", { state: { ...baseState(), outcome: outcome([id]) } }), "replies"), id)
        .toEqual(notFound("update_task_state"));
    }
    expect(await w.snapshot()).toEqual(before);
    expect(await w.f.records()).toEqual([]);
    expect(w.f.notifications).toEqual([]);

    // The write: its key is free after the refusals, the citations stand as given, and the same key replays with no second effect.
    const written = await w.call(bot, "update_task_state", input("update_task_state", { state }), "replies");
    expect(written).toEqual({ kind: "commit", value: { value: {
      task: expect.objectContaining({ id: "tk-a", revision: 2 }),
      state: expect.objectContaining({ outcome: state.outcome, nextStep: state.nextStep, taskRevision: 2 }),
    } } });
    const settled = await w.snapshot();
    expect(await w.call(bot, "update_task_state", input("update_task_state", { state }), "replies")).toEqual(written);
    expect(await w.snapshot()).toEqual(settled);
    expect(await w.f.records()).toEqual(["replies account:bot completed"]);
    expect(w.f.notifications).toEqual([A]);

    // The read: every parent as a { replyId, threadId } entry, none lost to an object key, and nothing written.
    const read = await w.call(bot, "task_state", input("task_state"));
    expect(read).toEqual({ kind: "commit", value: expect.objectContaining({
      task: expect.objectContaining({ id: "tk-a", revision: 2 }),
      state: expect.objectContaining({ outcome: state.outcome, nextStep: state.nextStep }),
      stateUnreadable: false,
    }) });
    expect((read.value as { replyThreadIds: unknown }).replyThreadIds).toEqual(PARENTS.map(([replyId, threadId]) => ({ replyId, threadId })));
    expect(await w.call(bot, "task_state", input("task_state"))).toEqual(read);
    expect(await w.call(bot, "task_state", input("task_state", { taskId: FOREIGN.task }))).toEqual(notFound("task_state"));
    expect(await w.snapshot()).toEqual(settled);
    expect(w.f.notifications).toEqual([A]);

    // The composition's registered task_state (D3-2b) answers the same list, entry for entry.
    const mounted = { task_state: w.c.registry.get("knowledge.task_state")! } as unknown as Readonly<Record<KnowledgeContentName, AnyOperation>>;
    expect(mounted.task_state.kind).toBe("read");
    expect(await w.call(bot, "task_state", input("task_state"), undefined, mounted)).toEqual(read);
    expect(await w.call(bot, "task_state", input("task_state", { taskId: FOREIGN.task }), undefined, mounted)).toEqual(notFound("task_state"));
    expect(await w.snapshot()).toEqual(settled);

    // D3-2b retired the legacy envelope of every content name, thread creation and the two project reads, and D3-2c the five
    // attachment names: the service refuses each as invalid_request before it parses input, authorizes or touches the store,
    // so its object map is never served again.
    let touched = 0, authorized = 0;
    const untouchable = new Proxy({}, { get() { touched++; throw new Error("store reached"); } });
    const legacyService = new KnowledgeService(untouchable as never, { authorizeKnowledge: () => { authorized++; } } as never);
    const refusal = (operation: string, raw: unknown): unknown => {
      try { legacyService.execute({ operation, input: raw }, {} as never); } catch (error) { return error; }
      return "answered";
    };
    // Sibling control: a name the legacy envelope still serves (archive_project, until D3-3) reaches its input parse and is
    // refused there, with another message.
    const parsed = refusal("archive_project", {});
    expect(parsed).toBeInstanceOf(KnowledgeError);
    expect(parsed).toMatchObject({ code: "invalid_request" });
    for (const operation of RETIRED_LEGACY_KNOWLEDGE_OPERATIONS) {
      const error = refusal(operation, { projectId: A, taskId: "tk-a" });
      expect(error, operation).toBeInstanceOf(KnowledgeError);
      expect(error, operation).toMatchObject({ code: "invalid_request", currentRevision: undefined, details: undefined });
      expect((error as Error).message, operation).not.toBe((parsed as Error).message);
    }
    expect(touched).toBe(0); expect(authorized).toBe(0);
    expect(await w.snapshot()).toEqual(settled);
    expect(w.f.notifications).toEqual([A]);
  });
});

describe("knowledge content: the original previousJson of a legacy memory", () => {
  it("releases a stored snapshot past one Mi of UTF-16 units byte for byte, without a comparison", async () => {
    const w = await world();
    const bot = await w.agent("bot", [["operator", A]]);
    // The legacy maxima, of a non-whitespace control character that trimming keeps and JSON escapes to six characters.
    const controls = (length: number) => "\u0001".repeat(length);
    const sources = Array.from({ length: 20 }, (_, index) => ({
      kind: "repository" as const, sourceId: `source-${index}`, repository: controls(4096), commit: "a".repeat(40), path: controls(4096),
    }));
    const fields = { title: "Memory", body: controls(65_536), category: "decision" as const, tags: [], legacyId: null, sources };
    const legacy = memorySchemas.create_memory.safeParse({ projectId: A, idempotencyKey: "legacy", ...fields });
    expect(legacy.success).toBe(true);
    expect(legacy.data).toEqual({ projectId: A, idempotencyKey: "legacy", ...fields });
    await w.f.admitted(() => { w.f.store.saveMemory(memoryRow(A, "m-legacy", fields), null, "create_memory", seedContext(A)); });

    // A smaller value through the new operation; its retained result is the new memory only.
    expect(await w.call(bot, "update_memory", input("update_memory", { memoryId: "m-legacy" }), "shrink"))
      .toEqual({ kind: "commit", value: { value: expect.objectContaining({ id: "m-legacy", revision: 2, body: "Updated.", sources: memoryFields.sources }) } });
    const rows = await w.f.admitted(() => w.f.database.prepare(
      "SELECT operation, revision, previous_json AS previousJson FROM knowledge_history WHERE record_kind='memory' AND record_id='m-legacy' ORDER BY id").all() as
      Array<{ operation: string; revision: number; previousJson: string | null }>);
    expect(rows.map(({ operation, revision, previousJson }) => [operation, revision, previousJson === null])).toEqual([["created", 1, true], ["updated", 2, false]]);
    const stored = rows[1].previousJson as string;
    expect(stored.length).toBeGreaterThan(1024 * 1024);
    expect(JSON.parse(stored)).toMatchObject({ id: "m-legacy", revision: 1, body: fields.body, sources });
    const settled = await w.snapshot();

    // The history read releases the stored text unchanged, and no comparison when none is asked for.
    const history = await w.call(bot, "history", input("history", { recordKind: "memory", recordId: "m-legacy", includeComparison: false }));
    expect(history.kind).toBe("commit");
    const { items, nextOffset } = history.value as { items: Array<Record<string, unknown>>; nextOffset: unknown };
    expect(nextOffset).toBeNull();
    expect(items.map(item => [item.operation, item.revision, item.recordId, item.projectId, "comparison" in item]))
      .toEqual([["created", 1, "m-legacy", A, false], ["updated", 2, "m-legacy", A, false]]);
    expect(items[0].previousJson).toBeNull();
    // Compared as a boolean, so a failure does not print a million characters.
    expect(typeof items[1].previousJson === "string" && items[1].previousJson === stored).toBe(true);
    // A foreign or missing memory is still not_found, and the read wrote nothing.
    for (const id of [FOREIGN.memory, WRONG_KIND.memory, MISSING]) {
      expect(await w.call(bot, "history", input("history", { recordKind: "memory", recordId: id, includeComparison: false })), id).toEqual(notFound("history"));
    }
    expect(await w.snapshot()).toEqual(settled);
    expect(await w.f.records()).toEqual(["shrink account:bot completed"]);
    expect(w.f.notifications).toEqual([A]);
  });
});

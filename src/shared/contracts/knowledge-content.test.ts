import { describe, expect, it } from "vitest";
import { knowledgeSchemas } from "./knowledge";
import {
  KNOWLEDGE_CONTENT_BODY_JSON_BYTES, KNOWLEDGE_CONTENT_INVALID_INPUT, KNOWLEDGE_CONTENT_MAX_DEPTH, KNOWLEDGE_CONTENT_MAX_NODES,
  KNOWLEDGE_CONTENT_WRITE_JSON_BYTES, isKnowledgeContentWrite, knowledgeContentNames, knowledgeContentSchemas, parseKnowledgeContent,
  type KnowledgeContentName,
} from "./knowledge-content";
import { TASK_STATE_MAX_BYTES } from "./knowledge-task-state";

const P = "k7a-project";
const memoryFields = { title: "Title", body: "Body", category: "note", tags: ["tag"], legacyId: null, sources: [{ kind: "thread", id: "t1", revision: 1 }] };
const baseState = () => ({
  changeNote: "Recorded the review.",
  outcome: { known: false },
  blockers: [],
  nextStep: { known: false },
  ownerDecision: { state: "not_needed" },
  delivery: { merge: { applies: false }, ci: { known: false }, review: { applies: false }, evidence: { known: false }, deploy: { applies: false } },
});

/** One valid input per operation; each is also valid for the legacy schema (plus a key on writes). */
const samples = (): Record<KnowledgeContentName, Record<string, unknown>> => ({
  memories: { projectId: P, limit: 10, offset: 0, query: "q", includeInactive: true },
  memory: { projectId: P, memoryId: "m1" },
  create_memory: { projectId: P, ...memoryFields },
  update_memory: { projectId: P, memoryId: "m1", expectedRevision: 1, ...memoryFields },
  approve_memory: { projectId: P, memoryId: "m1", expectedRevision: 1 },
  archive_memory: { projectId: P, memoryId: "m1", expectedRevision: 2 },
  restore_memory: { projectId: P, memoryId: "m1", expectedRevision: 3 },
  supersede_memory: { projectId: P, memoryId: "m1", expectedRevision: 1, replacementId: "m2", replacementRevision: 4 },
  search: { projectId: P, query: "q", kind: "task", status: "open", tag: "tag", legacyId: "L-1", includeInactive: false },
  task_context: { projectId: P, taskId: "t1", limit: 5, includeSuperseded: true },
  check_context_export: { projectId: P, taskId: "t1", fingerprint: "a".repeat(64) },
  export_context: { projectId: P, taskId: "t1", format: "markdown" },
  threads: { projectId: P, query: "q" },
  reply: { projectId: P, replyId: "r1" },
  thread: { projectId: P, threadId: "t1" },
  replies: { projectId: P, threadId: "t1", targetReplyId: "r1" },
  tasks: { projectId: P, activeOnly: true, status: "blocked", priority: "now" },
  task: { projectId: P, taskId: "t1" },
  relations: { projectId: P, recordId: "t1", recordKind: "task" },
  history: { projectId: P, recordId: P, recordKind: "project", includeComparison: true },
  create_reply: { projectId: P, threadId: "t1", body: "Body" },
  create_task: { projectId: P, title: "Title", description: "Description", priority: "next" },
  task_from_thread: { projectId: P, threadId: "t1", title: "Title", description: "Description" },
  update_task: { projectId: P, taskId: "t1", expectedRevision: 1, title: "Title", description: "Description", priority: "now", status: "done" },
  task_state: { projectId: P, taskId: "t1" },
  update_task_state: { projectId: P, taskId: "t1", expectedRevision: 1, state: baseState(), status: "in_progress" },
});

const RECORD_ID_FIELDS = ["memoryId", "replacementId", "taskId", "threadId", "replyId", "targetReplyId", "recordId"];

function refused(name: string, raw: unknown): boolean {
  try {
    parseKnowledgeContent(name as KnowledgeContentName, raw);
    return false;
  } catch (error) {
    // Every refusal is the same plain Error: no validator detail, no input.
    expect(Object.getPrototypeOf(error)).toBe(Error.prototype);
    expect((error as Error).message).toBe(KNOWLEDGE_CONTENT_INVALID_INPUT);
    return true;
  }
}
const accepted = (name: KnowledgeContentName, raw: unknown) => !refused(name, raw);
const input = (name: KnowledgeContentName, raw: unknown) => parseKnowledgeContent(name, raw).input as Record<string, unknown>;

describe("allowlist", () => {
  it("is exactly rows 7.1-7.12 and 7.15-7.29 without the mounted create_thread", () => {
    const legacy = Object.keys(knowledgeSchemas);
    const rows = [...legacy.slice(legacy.indexOf("memories"), legacy.indexOf("export_context") + 1),
      ...legacy.slice(legacy.indexOf("threads"), legacy.indexOf("update_task_state") + 1)].filter(name => name !== "create_thread");
    expect(rows).toHaveLength(26);
    expect([...knowledgeContentNames]).toEqual(rows);
    expect(Object.keys(knowledgeContentSchemas)).toEqual(rows);
    expect(Object.isFrozen(knowledgeContentNames)).toBe(true);
    expect(Object.isFrozen(knowledgeContentSchemas)).toBe(true);
  });

  it("classifies the eleven retained writes", () => {
    expect(knowledgeContentNames.filter(isKnowledgeContentWrite)).toEqual([
      "create_memory", "update_memory", "approve_memory", "archive_memory", "restore_memory", "supersede_memory",
      "create_reply", "create_task", "task_from_thread", "update_task", "update_task_state",
    ]);
    expect(() => isKnowledgeContentWrite("create_thread" as KnowledgeContentName)).toThrow(TypeError);
  });

  it("refuses names outside the allowlist, inherited ones included", () => {
    for (const name of ["create_thread", "project", "projects", "archive_project", "link_runtime", "attachment", "create_attachment",
      "__proto__", "toString", "constructor", "hasOwnProperty", "", "Memories"]) {
      expect(refused(name, { projectId: P })).toBe(true);
    }
  });

  it("reuses the legacy fields without the idempotency key and leaves the legacy schemas unchanged", () => {
    const all = samples();
    for (const name of knowledgeContentNames) {
      const legacyKeys = Object.keys(knowledgeSchemas[name].shape).filter(key => key !== "idempotencyKey").sort();
      expect(Object.keys(knowledgeContentSchemas[name].shape).sort(), name).toEqual(legacyKeys);
      expect(Object.keys(knowledgeContentSchemas[name].shape), name).not.toContain("idempotencyKey");
      const legacy = isKnowledgeContentWrite(name) ? { ...all[name], idempotencyKey: "key-1" } : all[name];
      const schema: { safeParse(value: unknown): { success: boolean } } = knowledgeSchemas[name];
      expect(schema.safeParse(legacy).success, name).toBe(true);
    }
    // Legacy behaviour: keys still required on writes, project IDs still trimmed.
    expect(knowledgeSchemas.create_reply.safeParse({ projectId: ` ${P} `, threadId: "t1", body: "b", idempotencyKey: "k" }).data?.projectId).toBe(P);
    expect(knowledgeSchemas.create_reply.safeParse({ projectId: P, threadId: "t1", body: "b" }).success).toBe(false);
    expect(knowledgeSchemas.create_task.safeParse({ projectId: P, title: "€".repeat(200), description: "d", idempotencyKey: "k" }).success).toBe(true);
  });
});

describe("common inputs", () => {
  it("accepts every sample and returns a discriminated request", () => {
    const all = samples();
    for (const name of knowledgeContentNames) {
      const request = parseKnowledgeContent(name, all[name]);
      expect(request.operation).toBe(name);
      expect(JSON.parse(JSON.stringify(request.input)), name).toEqual(all[name]);
    }
  });

  it("refuses a top-level idempotency key and any unknown field on every operation", () => {
    const all = samples();
    for (const name of knowledgeContentNames) {
      expect(refused(name, { ...all[name], idempotencyKey: "key-1" }), name).toBe(true);
      expect(refused(name, { ...all[name], actor: "installation" }), name).toBe(true);
      expect(refused(name, { ...all[name], principalId: "someone" }), name).toBe(true);
    }
  });

  it("takes the project ID exactly in the contract grammar", () => {
    const all = samples();
    for (const name of knowledgeContentNames) {
      for (const bad of [` ${P}`, `${P} `, "", " ", "-p", ".p", "p/x", "p q", "p\u0000", "ą", "p".repeat(161), 1, null]) {
        expect(refused(name, { ...all[name], projectId: bad }), name).toBe(true);
      }
      const missing = { ...all[name] };
      delete missing.projectId;
      expect(refused(name, missing), name).toBe(true);
    }
    expect(input("task", { projectId: "A.b_c:d-9", taskId: "t" }).projectId).toBe("A.b_c:d-9");
    expect(accepted("task", { projectId: "p".repeat(160), taskId: "t" })).toBe(true);
  });

  it("keeps record IDs exact in the imported grammar and refuses blank ones", () => {
    const all = samples();
    for (const name of knowledgeContentNames) {
      for (const field of RECORD_ID_FIELDS.filter(key => key in all[name])) {
        for (const bad of ["", " ", "\t\n", "\u00a0\u2003", "x".repeat(161), 7, null]) {
          expect(refused(name, { ...all[name], [field]: bad }), `${name}.${field}`).toBe(true);
        }
        for (const good of [" padded ", "legacy id/with spaces é", "x".repeat(160), "a\u{1F600}b"]) {
          expect(input(name, { ...all[name], [field]: good })[field], `${name}.${field}`).toBe(good);
        }
      }
    }
  });

  it("refuses revisions that are not positive safe integers", () => {
    for (const bad of [0, -1, 1.5, 2 ** 53, Number.NaN, Number.POSITIVE_INFINITY, "1", null]) {
      expect(refused("update_task", { ...samples().update_task, expectedRevision: bad })).toBe(true);
      expect(refused("supersede_memory", { ...samples().supersede_memory, replacementRevision: bad })).toBe(true);
    }
    expect(accepted("approve_memory", { projectId: P, memoryId: "m", expectedRevision: Number.MAX_SAFE_INTEGER })).toBe(true);
  });
});

describe("write text limits", () => {
  const writesWithTitle = ["create_memory", "update_memory", "create_task", "task_from_thread", "update_task"] as const;
  const bodyField = { create_memory: "body", update_memory: "body", create_reply: "body", create_task: "description", task_from_thread: "description", update_task: "description" } as const;

  it("bounds trimmed titles in UTF-8 bytes like create_thread", () => {
    for (const name of writesWithTitle) {
      const base = samples()[name];
      expect(accepted(name, { ...base, title: "t".repeat(200) }), name).toBe(true);
      expect(input(name, { ...base, title: `  ${"t".repeat(200)}\n` }).title, name).toBe("t".repeat(200));
      expect(accepted(name, { ...base, title: "é".repeat(100) }), name).toBe(true);
      expect(refused(name, { ...base, title: "t".repeat(201) }), name).toBe(true);
      expect(refused(name, { ...base, title: "€".repeat(67) }), name).toBe(true);
      expect(refused(name, { ...base, title: "   " }), name).toBe(true);
    }
  });

  it("bounds bodies and descriptions in UTF-8 bytes and in their JSON form", () => {
    for (const [name, field] of Object.entries(bodyField) as [KnowledgeContentName, string][]) {
      const base = samples()[name];
      expect(accepted(name, { ...base, [field]: "b".repeat(65_536) }), name).toBe(true);
      expect(refused(name, { ...base, [field]: "b".repeat(65_537) }), name).toBe(true);
      expect(refused(name, { ...base, [field]: "ż".repeat(32_769) }), name).toBe(true);
      expect(refused(name, { ...base, [field]: " \n\t " }), name).toBe(true);
      // Within the byte bound, but each control character escapes to six JSON bytes.
      const escaped = "\u0001".repeat(40_000);
      expect(JSON.stringify(escaped).length).toBeGreaterThan(KNOWLEDGE_CONTENT_BODY_JSON_BYTES);
      expect(refused(name, { ...base, [field]: escaped }), name).toBe(true);
    }
  });

  it("bounds tags in UTF-8 bytes and count", () => {
    const base = samples().create_memory;
    expect(accepted("create_memory", { ...base, tags: Array.from({ length: 20 }, (_, index) => `t${index}`) })).toBe(true);
    expect(refused("create_memory", { ...base, tags: Array.from({ length: 21 }, (_, index) => `t${index}`) })).toBe(true);
    expect(accepted("create_memory", { ...base, tags: ["é".repeat(40)] })).toBe(true);
    expect(refused("create_memory", { ...base, tags: ["é".repeat(41)] })).toBe(true);
    expect(refused("create_memory", { ...base, tags: [" "] })).toBe(true);
  });

  it("bounds the whole write input", () => {
    const repository = (index: number) => ({ kind: "repository", sourceId: `s${index}`, repository: "r".repeat(4096), commit: "a".repeat(40), path: "p".repeat(4096) });
    const sources = Array.from({ length: 20 }, (_, index) => repository(index));
    const large = { ...samples().create_memory, body: "b".repeat(65_000), sources };
    expect(JSON.stringify(large).length).toBeGreaterThan(KNOWLEDGE_CONTENT_WRITE_JSON_BYTES);
    expect(refused("create_memory", large)).toBe(true);
    const fitting = { ...large, body: "b".repeat(1000) };
    expect(JSON.stringify(fitting).length).toBeLessThan(KNOWLEDGE_CONTENT_WRITE_JSON_BYTES);
    expect(accepted("create_memory", fitting)).toBe(true);
  });

  it("refuses lone surrogates anywhere and keeps well-formed pairs", () => {
    expect(refused("create_task", { ...samples().create_task, title: "a\uD800b" })).toBe(true);
    expect(refused("create_task", { ...samples().create_task, description: "a\uDC00" })).toBe(true);
    expect(refused("tasks", { projectId: P, query: "\uD83D" })).toBe(true);
    const source = { kind: "external", label: "x\uDFFF", url: "https://example.test/" };
    expect(refused("create_memory", { ...samples().create_memory, sources: [source] })).toBe(true);
    expect(refused("task", { projectId: P, taskId: "t", ["k\uD800"]: 1 })).toBe(true);
    expect(input("create_task", { ...samples().create_task, title: "ok \u{1F600}" }).title).toBe("ok \u{1F600}");
  });
});

describe("task state", () => {
  const withState = (state: unknown) => ({ ...samples().update_task_state, state });

  it("never accepts written consent or server-owned fields", () => {
    const decisionRef = { id: "m-decision", revision: 2 };
    expect(accepted("update_task_state", withState({ ...baseState(), ownerDecision: { state: "recorded", decisionRef } }))).toBe(true);
    for (const ownerDecision of [
      { state: "approved", decisionRef },
      { state: "recorded", decisionRef, approvedBy: "owner" },
      { state: "recorded", decisionRef, consent: "approved" },
      { state: "recorded", decisionRef: { ...decisionRef, approval: { principalId: "owner" } } },
      { state: "recorded" },
      { state: "not_needed", approved: true },
    ]) {
      expect(refused("update_task_state", withState({ ...baseState(), ownerDecision })), JSON.stringify(ownerDecision)).toBe(true);
    }
    for (const extra of [
      { ownerConsent: "approved" }, { approvalMethod: "passkey" }, { formatVersion: 1 }, { taskRevision: 2 }, { statusAtWrite: "done" },
      { writtenAt: "2026-12-20T00:00:00.000Z" }, { writtenBy: { principalId: "owner", authenticationMethod: "passkey" } },
    ]) {
      expect(refused("update_task_state", withState({ ...baseState(), ...extra })), Object.keys(extra)[0]).toBe(true);
    }
    expect(refused("update_task_state", { ...withState(baseState()), ownerConsent: "approved" })).toBe(true);
    expect(refused("update_task_state", { ...withState(baseState()), status: "archived" })).toBe(true);
  });

  it("refuses fields smuggled into nested sources, blockers and delivery facts", () => {
    const source = { kind: "task", id: "t2", revision: 1 };
    const outcome = (sources: unknown[]) => ({ ...baseState(), outcome: { known: true, text: "Done.", sources } });
    expect(accepted("update_task_state", withState(outcome([source])))).toBe(true);
    expect(refused("update_task_state", withState(outcome([{ ...source, approved: true }])))).toBe(true);
    expect(refused("update_task_state", withState(outcome([{ ...source, kind: "decision" }])))).toBe(true);
    const blocker = { key: "ci", text: "CI is red.", unblockedBy: "agent", condition: "CI passes.", since: "2026-12-20T00:00:00.000Z", state: "open", sources: [] };
    expect(accepted("update_task_state", withState({ ...baseState(), blockers: [blocker] }))).toBe(true);
    expect(refused("update_task_state", withState({ ...baseState(), blockers: [{ ...blocker, owner: "x" }] }))).toBe(true);
    expect(refused("update_task_state", withState({ ...baseState(), blockers: [blocker, blocker] }))).toBe(true);
    const merge = { applies: true, state: "merged", observedAt: "2026-12-20T00:00:00.000Z", sources: [] };
    expect(accepted("update_task_state", withState({ ...baseState(), delivery: { ...baseState().delivery, merge } }))).toBe(true);
    expect(refused("update_task_state", withState({ ...baseState(), delivery: { ...baseState().delivery, merge: { ...merge, verifiedBy: "owner" } } }))).toBe(true);
    expect(refused("update_task_state", withState({ ...baseState(), delivery: { ...baseState().delivery, consent: { applies: false } } }))).toBe(true);
    expect(refused("create_memory", { ...samples().create_memory, sources: [{ kind: "thread", id: "t1", revision: 1, approval: true }] })).toBe(true);
  });

  it("bounds the state to the size its stored form may use", () => {
    const external = (index: number) => ({ kind: "external", label: `l${index}`, url: `https://example.test/${"u".repeat(1000)}/${index}` });
    const small = { ...baseState(), outcome: { known: true, text: "Done.", sources: [external(0), external(1)] } };
    expect(accepted("update_task_state", withState(small))).toBe(true);
    const large = { ...baseState(), outcome: { known: true, text: "Done.", sources: Array.from({ length: 20 }, (_, index) => external(index)) } };
    expect(JSON.stringify(large).length).toBeGreaterThan(TASK_STATE_MAX_BYTES);
    expect(refused("update_task_state", withState(large))).toBe(true);
  });
});

describe("raw input traversal", () => {
  const task = () => ({ projectId: P, taskId: "t1" });

  it("refuses anything but a plain object at the top", () => {
    for (const raw of [null, undefined, "x", 1, true, [], [task()], new Date(), new Map(), () => task()]) {
      expect(refused("task", raw)).toBe(true);
    }
  });

  it("refuses hostile and non-plain prototypes", () => {
    expect(refused("task", Object.assign(Object.create({ projectId: P }), { taskId: "t1" }))).toBe(true);
    expect(refused("task", Object.assign(Object.create({ admin: true }), task()))).toBe(true);
    class Input { projectId = P; taskId = "t1"; }
    expect(refused("task", new Input())).toBe(true);
    expect(accepted("task", Object.assign(Object.create(null), task()))).toBe(true);
    const inheritedLimit = Object.assign(Object.create({ limit: 100 }), { projectId: P });
    expect(refused("tasks", inheritedLimit)).toBe(true);
    class Tags extends Array<string> {}
    expect(refused("create_memory", { ...samples().create_memory, tags: Tags.from(["a"]) })).toBe(true);
    expect(refused("create_task", { ...samples().create_task, title: Object("Title") as unknown })).toBe(true);
    expect(refused("update_task_state", { ...samples().update_task_state, state: Object.assign(Object.create({ ownerConsent: "approved" }), baseState()) })).toBe(true);
  });

  it("refuses __proto__ keys, symbols, accessors and non-enumerable fields", () => {
    expect(refused("task", JSON.parse(`{"projectId":"${P}","taskId":"t1","__proto__":{"admin":true}}`))).toBe(true);
    expect(refused("create_memory", JSON.parse(JSON.stringify({ ...samples().create_memory, sources: [{ kind: "thread", id: "t1", revision: 1 }] })
      .replace('"revision":1}', '"revision":1,"__proto__":{"approved":true}}')))).toBe(true);
    expect(refused("task", { ...task(), [Symbol("x")]: 1 })).toBe(true);
    let reads = 0;
    const getter = Object.defineProperty({ projectId: P }, "taskId", { enumerable: true, get: () => { reads++; return "t1"; } });
    expect(refused("task", getter)).toBe(true);
    expect(reads).toBe(0);
    expect(refused("task", Object.defineProperty(task(), "limit", { value: 1, enumerable: false }))).toBe(true);
    const sourceWithGetter = Object.defineProperty({ kind: "thread", id: "t1" }, "revision", { enumerable: true, get: () => 1 });
    expect(refused("create_memory", { ...samples().create_memory, sources: [sourceWithGetter] })).toBe(true);
  });

  it("refuses non-JSON values", () => {
    for (const value of [undefined, Number.NaN, Number.POSITIVE_INFINITY, 1n, Symbol("x"), () => 1, new Date(0)]) {
      expect(refused("tasks", { projectId: P, limit: value }), String(typeof value)).toBe(true);
    }
    expect(refused("create_memory", { ...samples().create_memory, tags: ["a", undefined] })).toBe(true);
    expect(refused("task", { ...task(), toJSON: () => task() })).toBe(true);
    expect(input("tasks", { projectId: P, offset: -0 }).offset).toBe(0);
    expect(Object.is(input("tasks", { projectId: P, offset: -0 }).offset, 0)).toBe(true);
  });

  it("refuses sparse arrays and arrays with extra properties", () => {
    const sparse: string[] = ["a"];
    sparse[2] = "c";
    expect(refused("create_memory", { ...samples().create_memory, tags: sparse })).toBe(true);
    const holey: string[] = [];
    holey[1] = "b";
    expect(refused("create_memory", { ...samples().create_memory, tags: Object.assign(holey, { x: "a" }) })).toBe(true);
    expect(refused("create_memory", { ...samples().create_memory, tags: Object.assign(["a"], { approved: true }) })).toBe(true);
    const huge: string[] = [];
    huge.length = 2 ** 32 - 1;
    expect(refused("create_memory", { ...samples().create_memory, tags: huge })).toBe(true);
  });

  it("bounds depth, nodes and cycles before validation", () => {
    let nested: unknown = "leaf";
    for (let level = 0; level < KNOWLEDGE_CONTENT_MAX_DEPTH; level++) nested = { nested };
    expect(refused("task", { ...task(), extra: nested })).toBe(true);
    const cycle: Record<string, unknown> = { projectId: P, taskId: "t1" };
    cycle.self = cycle;
    expect(refused("task", cycle)).toBe(true);
    const many = Array.from({ length: KNOWLEDGE_CONTENT_MAX_NODES }, () => "t");
    expect(refused("create_memory", { ...samples().create_memory, tags: many })).toBe(true);
    const wide = Object.fromEntries(Array.from({ length: KNOWLEDGE_CONTENT_MAX_NODES }, (_, index) => [`k${index}`, 1]));
    expect(refused("task", { ...task(), ...wide })).toBe(true);
    expect(refused("create_reply", { ...samples().create_reply, body: "b".repeat(600 * 1024) })).toBe(true);
  });

  it("reads every property once and validates only that copy", () => {
    const counts = new Map<string, number>();
    let projectReads = 0;
    const target = { projectId: P, taskId: "t1" };
    const shifting = new Proxy(target, {
      getOwnPropertyDescriptor(object, key) {
        counts.set(String(key), (counts.get(String(key)) ?? 0) + 1);
        const descriptor = Reflect.getOwnPropertyDescriptor(object, key);
        if (key === "projectId" && descriptor) return { ...descriptor, value: projectReads++ === 0 ? P : "other-project" };
        return descriptor;
      },
      get() { throw new Error("get must not be used"); },
    });
    const request = parseKnowledgeContent("task", shifting);
    expect(request.input).toEqual({ projectId: P, taskId: "t1" });
    expect(Object.fromEntries(counts)).toEqual({ projectId: 1, taskId: 1 });
    const revoked = Proxy.revocable({ ...task() }, {});
    revoked.revoke();
    expect(refused("task", revoked.proxy)).toBe(true);
    expect(refused("task", new Proxy(task(), { ownKeys() { throw new Error("hostile detail"); } }))).toBe(true);
  });

  it("does not mutate the raw input and returns fresh data", () => {
    const raw = { ...samples().create_task, title: "  Title  " };
    const frozen = Object.freeze(raw);
    const request = parseKnowledgeContent("create_task", frozen);
    expect(frozen.title).toBe("  Title  ");
    expect((request.input as Record<string, unknown>).title).toBe("Title");
    expect(request.input).not.toBe(frozen);
  });
});

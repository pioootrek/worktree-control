import { describe, expect, it } from "vitest";
import type { KnowledgeContentName } from "@/shared/contracts/knowledge-content";
import { OperationError } from "./errors";
import { knowledgeRecordRef, type KnowledgeRecordRefKind } from "./knowledge-record";
import {
  KNOWLEDGE_IMPORTED_TEXT_LENGTH, KNOWLEDGE_PREVIEW_CODE_POINTS, KNOWLEDGE_RECORD_PROJECTION_NAMES,
  projectRecordResult, recordPublicKeys,
} from "./knowledge-record-projection";
import type { ResolvedResource, ResolvedResources } from "./requirements";

const P = "project-a";
const OTHER = "project-b";
const T0 = "2026-12-01T10:00:00.000Z";
const T1 = "2026-12-02T10:00:00.000Z";

function slots(project: string, record?: ResolvedResource): ResolvedResources {
  const value = Object.create(null) as Record<string, ResolvedResource>;
  value.project = Object.freeze({ ref: Object.freeze({ kind: "project" as const, id: project }), projectId: project as ResolvedResource["projectId"], version: 1, relation: null });
  if (record) value.record = record;
  return Object.freeze(value);
}
function recordSlot(kind: KnowledgeRecordRefKind, id: string, project = P): ResolvedResource {
  return Object.freeze({ ref: knowledgeRecordRef(project, kind, id), projectId: project as ResolvedResource["projectId"], version: 1, relation: null });
}
const projectOnly = () => slots(P);
const on = (kind: KnowledgeRecordRefKind, id: string) => slots(P, recordSlot(kind, id));

function refused(run: () => unknown): void {
  let error: unknown;
  try { run(); } catch (caught) { error = caught; }
  expect(error).toBeInstanceOf(OperationError);
  expect(error).toMatchObject({ category: "internal", reason: "invalid_projection" });
}

const clone = <T>(value: T): T => structuredClone(value);

// Fixtures ---------------------------------------------------------------------

const presentation = { displayTitle: "Imported topic", preview: "First problem line", imported: true, replyCount: 2 };
const threadRow = { id: "t-1", projectId: P, title: "Plan", body: "  Body kept as stored.\n", revision: 1, createdBy: "acct-1", createdAt: T0, updatedAt: T0, presentation };
const { body: _threadBody, ...threadSummary } = threadRow;
void _threadBody;
const replyRow = { id: "r-1", projectId: P, threadId: "t-1", body: "Reply", revision: 1, createdBy: "acct-1", createdAt: T0, updatedAt: T0 };
const importedReply = {
  ...replyRow, id: "0123456789abcdef0123456789abcdef", createdBy: "hub-import",
  historicalImport: { sourceAttribution: "verified", sourceAuthor: " Ada ", sourceDate: "2024-02-30", sourceDateStatus: "invalid", sourceOrder: "verified" },
};
const unverifiedReply = {
  ...replyRow, id: "r-2",
  historicalImport: { sourceAttribution: "unverified", sourceAuthor: null, sourceDate: null, sourceDateStatus: "unverified", sourceOrder: "unverified" },
};
const taskRow = { id: "k-1", projectId: P, title: "Ship", description: "Do it", status: "open", priority: "later", revision: 1, createdBy: "acct-1", createdAt: T0, updatedAt: T0 };
const { description: _taskDescription, ...taskSummary } = taskRow;
void _taskDescription;
const relationRow = { id: "l-1", projectId: P, type: "derived_from", sourceKind: "task", sourceId: "k-1", targetKind: "thread", targetId: "t-1", revision: 1, createdBy: "acct-1", createdAt: T0 };
const historyRow = { id: 7, projectId: P, recordKind: "thread", recordId: "t-1", operation: "created", previousJson: null, principalId: "acct-1", authenticationMethod: "provider_session", revision: 1, createdAt: T0 };
const snapshot = {
  title: "Decide", body: "Body", category: "decision", status: "active", tags: ["auth"], legacyId: null,
  sources: [{ kind: "thread", id: "t-1", revision: 1 }], approval: null, supersededBy: null,
};
const state = {
  declaredBy: null,
  changeNote: "Recorded the merge.",
  outcome: { known: true, text: "Merged.", sources: [{ kind: "reply", id: "r-1", revision: 1 }] },
  blockers: [],
  nextStep: { known: true, none: true },
  ownerDecision: { state: "not_needed" },
  delivery: {
    merge: { applies: true, state: "merged", commit: "a".repeat(40), observedAt: T1, sources: [{ kind: "reply", id: "r-9", revision: 2 }] },
    ci: { applies: false }, review: { known: false }, evidence: { applies: false }, deploy: { applies: false },
  },
  formatVersion: 1, taskRevision: 2, statusAtWrite: "in_progress", writtenAt: T1,
  writtenBy: { principalId: "acct-1", authenticationMethod: "provider_session" },
};
const assessment = {
  freshness: "current",
  changes: { taskRevisions: 0, statusChanged: false, descriptionChanged: false, memoriesChanged: 0, attachmentsAdded: 0, repliesAdded: 0, staleSources: 0, inactiveSources: 0 },
  changeCount: 0,
  findings: [{ code: "claim_without_source", severity: "attention", fields: ["delivery.ci"], values: {} }, { code: "source_stale", severity: "attention", fields: ["sources"], values: { count: "1" } }],
  ownerConsent: "not_needed", approvalMethod: null, evidence: null,
};
const updatedTask = { ...taskRow, status: "in_progress", revision: 2, updatedAt: T1 };
const view = {
  task: { ...taskSummary, status: "in_progress", revision: 2, updatedAt: T1 },
  state, stateUnreadable: false, replyThreadIds: [{ replyId: "r-1", threadId: "t-1" }, { replyId: "r-9", threadId: "t-2" }], assessment,
  systemFacts: { approvedDecisions: 1, proposals: 0, openQuestions: 2, attachments: 0 },
};

/** One valid result of each operation, with the resources it is checked against. */
const cases: Record<(typeof KNOWLEDGE_RECORD_PROJECTION_NAMES)[number], { value: unknown; resources: () => ResolvedResources }> = {
  threads: { value: { items: [threadSummary, { ...threadSummary, id: "t-2", presentation: undefined }].map(item => JSON.parse(JSON.stringify(item))), nextOffset: 25 }, resources: projectOnly },
  reply: { value: importedReply, resources: () => on("reply", importedReply.id) },
  thread: { value: threadRow, resources: () => on("thread", "t-1") },
  replies: { value: { items: [replyRow, unverifiedReply, importedReply], nextOffset: null, offset: 0, targetFound: true }, resources: () => on("thread", "t-1") },
  tasks: { value: { items: [taskSummary], nextOffset: null, counts: { active: 1, now: 0, next: 0, blocked: 0, done: 0, all: 1 }, total: 1 }, resources: projectOnly },
  task: { value: taskRow, resources: () => on("task", "k-1") },
  relations: {
    value: { items: [{ ...relationRow, destination: { kind: "task", id: "k-1", title: "Ship", status: "open" } }], nextOffset: null },
    resources: () => on("thread", "t-1"),
  },
  history: { value: { items: [historyRow], nextOffset: null }, resources: () => on("thread", "t-1") },
  create_reply: { value: { value: replyRow }, resources: () => on("thread", "t-1") },
  create_task: { value: { value: taskRow }, resources: projectOnly },
  task_from_thread: { value: { value: { task: taskRow, relation: relationRow } }, resources: () => on("thread", "t-1") },
  update_task: { value: { value: updatedTask }, resources: () => on("task", "k-1") },
  task_state: { value: view, resources: () => on("task", "k-1") },
  update_task_state: { value: { value: { task: updatedTask, state } }, resources: () => on("task", "k-1") },
};

// Interface ----------------------------------------------------------------------

describe("recordPublicKeys", () => {
  it("lists the top-level fields of every projected result, frozen", () => {
    const expected: Record<string, readonly string[]> = {
      threads: ["items", "nextOffset"],
      reply: ["id", "projectId", "threadId", "body", "revision", "createdBy", "createdAt", "updatedAt", "historicalImport"],
      thread: ["id", "projectId", "title", "revision", "createdBy", "createdAt", "updatedAt", "body", "presentation"],
      replies: ["items", "nextOffset", "offset", "targetFound"],
      tasks: ["items", "nextOffset", "counts", "total"],
      task: ["id", "projectId", "title", "status", "priority", "revision", "createdBy", "createdAt", "updatedAt", "description"],
      relations: ["items", "nextOffset"],
      history: ["items", "nextOffset"],
      create_reply: ["value"], create_task: ["value"], task_from_thread: ["value"], update_task: ["value"],
      task_state: ["task", "state", "stateUnreadable", "replyThreadIds", "assessment", "systemFacts"],
      update_task_state: ["value"],
    };
    expect([...KNOWLEDGE_RECORD_PROJECTION_NAMES].sort()).toEqual(Object.keys(expected).sort());
    for (const name of KNOWLEDGE_RECORD_PROJECTION_NAMES) {
      expect(recordPublicKeys(name)).toEqual(expected[name]);
      expect(Object.isFrozen(recordPublicKeys(name))).toBe(true);
    }
  });

  it("refuses operations it does not project", () => {
    for (const name of ["memories", "memory", "create_memory", "search", "task_context", "export_context", "create_thread", "toString", "__proto__", "constructor", ""]) {
      refused(() => recordPublicKeys(name as KnowledgeContentName));
      refused(() => projectRecordResult(name as KnowledgeContentName, {}, projectOnly()));
    }
  });
});

// Positive shapes ----------------------------------------------------------------

describe("projectRecordResult: legacy shapes", () => {
  it.each(KNOWLEDGE_RECORD_PROJECTION_NAMES)("%s returns a fresh, unchanged plain copy", name => {
    const { value, resources } = cases[name];
    const input = clone(value);
    const result = projectRecordResult(name, input, resources());
    expect(result).toEqual(value);
    expect(result).not.toBe(input);
    expect(JSON.stringify(result)).toBe(JSON.stringify(value));
    expect(input).toEqual(value);
    for (const key of Object.keys(result)) expect(recordPublicKeys(name)).toContain(key);
  });

  it("never trims or rewrites prose, attributions or timestamps", () => {
    const thread = projectRecordResult("thread", { ...threadRow, title: " Spaced ", body: "\n line \n", createdAt: "2019-01-01 00:00:00" }, on("thread", "t-1"));
    expect(thread).toMatchObject({ title: " Spaced ", body: "\n line \n", createdAt: "2019-01-01 00:00:00" });
    const reply = projectRecordResult("reply", importedReply, on("reply", importedReply.id));
    expect(reply.historicalImport).toEqual(importedReply.historicalImport);
  });

  it("accepts a preview of 180 code points, astral characters included", () => {
    expect(KNOWLEDGE_PREVIEW_CODE_POINTS).toBe(180);
    // `compactPreview` cuts at 179 code points and appends an ellipsis.
    for (const preview of [`${"\u{1F600}".repeat(179)}…`, "\u{1D49C}".repeat(180), "x".repeat(180), ""]) {
      const value = { ...threadRow, presentation: { ...presentation, preview } };
      expect(projectRecordResult("thread", value, on("thread", "t-1"))).toEqual(value);
    }
    for (const preview of [`${"\u{1F600}".repeat(180)}…`, "x".repeat(181), "\u{1D49C}".repeat(181)]) {
      refused(() => projectRecordResult("thread", { ...threadRow, presentation: { ...presentation, preview } }, on("thread", "t-1")));
    }
  });

  it("accepts imported attributions longer than any real one, up to the per-field ceiling", () => {
    expect(KNOWLEDGE_IMPORTED_TEXT_LENGTH).toBe(256 * 1024);
    const long = "\u00e9".repeat(17 * 1024);
    for (const historicalImport of [
      { ...importedReply.historicalImport, sourceAuthor: long },
      { ...importedReply.historicalImport, sourceDate: long, sourceDateStatus: "invalid" },
      { ...importedReply.historicalImport, sourceAuthor: "a".repeat(KNOWLEDGE_IMPORTED_TEXT_LENGTH), sourceDate: "2024-02-29", sourceDateStatus: "valid" },
    ]) {
      const value = { ...importedReply, historicalImport };
      expect(projectRecordResult("reply", value, on("reply", importedReply.id))).toEqual(value);
    }
  });

  it("accepts every finding code with exactly the values the assessment adds", () => {
    const findings = [
      { code: "done_with_open_blocker", severity: "conflict", fields: ["status", "blockers.ci"], values: { blocker: "Waiting for CI" } },
      { code: "blocked_without_blocker", severity: "conflict", fields: ["status", "blockers"], values: {} },
      { code: "open_blocker_not_blocked", severity: "attention", fields: ["status", "blockers.ci"], values: { blocker: "x".repeat(200), status: "in_progress" } },
      { code: "deploy_without_merge", severity: "conflict", fields: ["delivery.deploy", "delivery.merge"], values: {} },
      { code: "ci_not_merged_head", severity: "attention", fields: ["delivery.ci", "delivery.merge"], values: { ci: "abcdef0", merged: "1234567" } },
      { code: "deploy_not_merged_head", severity: "attention", fields: ["delivery.deploy", "delivery.merge"], values: { deployed: "abcdef0", merged: "1234567" } },
      { code: "evidence_missing", severity: "conflict", fields: ["delivery.evidence"], values: { attachment: "a-1" } },
      { code: "claim_without_source", severity: "attention", fields: ["outcome"], values: {} },
      { code: "source_stale", severity: "attention", fields: ["sources"], values: { count: "12" } },
      { code: "source_inactive", severity: "attention", fields: ["sources"], values: { count: "1" } },
      { code: "consent_missing", severity: "attention", fields: ["ownerDecision"], values: {} },
      { code: "consent_method_not_accepted", severity: "attention", fields: ["ownerDecision"], values: { method: "unknown" } },
      { code: "consent_method_not_accepted", severity: "attention", fields: ["ownerDecision"], values: { method: "provider_session" } },
      { code: "consent_approval_imported", severity: "attention", fields: ["ownerDecision"], values: {} },
      { code: "next_step_on_done", severity: "attention", fields: ["status", "nextStep"], values: {} },
    ];
    const value = { ...view, assessment: { ...assessment, findings } };
    expect(projectRecordResult("task_state", value, on("task", "k-1"))).toEqual(value);
  });

  it("accepts every optional field and its absence", () => {
    const { presentation: _presentation, ...plainThread } = threadRow;
    void _presentation;
    expect(projectRecordResult("thread", plainThread, on("thread", "t-1"))).toEqual(plainThread);
    projectRecordResult("thread", { ...threadRow, presentation: { displayTitle: "Plan", preview: "", imported: false, replyCount: 0 } }, on("thread", "t-1"));
    projectRecordResult("replies", { items: [], nextOffset: null, offset: 50 }, on("thread", "t-1"));
    projectRecordResult("reply", { ...importedReply, historicalImport: { ...importedReply.historicalImport, sourceAuthor: null, sourceDate: null, sourceDateStatus: "missing", sourceOrder: "unverified" } },
      on("reply", importedReply.id));
    projectRecordResult("relations", { items: [{ ...relationRow, destination: null }], nextOffset: 10 }, on("task", "k-1"));
    projectRecordResult("relations", { items: [{ ...relationRow, type: "relates_to", sourceKind: "reply", sourceId: "r-1", targetKind: "memory", targetId: "m-1",
      destination: { kind: "memory", id: "m-1", title: "Decide", status: "superseded" } }], nextOffset: null }, on("reply", "r-1"));
    projectRecordResult("relations", { items: [{ ...relationRow, type: "blocks", sourceKind: "reply", sourceId: "r-1", targetKind: "task", targetId: "k-1",
      destination: { kind: "reply", id: "r-1", title: "Imported topic", threadId: "t-1" } }], nextOffset: null }, on("task", "k-1"));
    projectRecordResult("relations", { items: [{ ...relationRow, type: "relates_to", sourceKind: "thread", sourceId: "t-1", targetKind: "thread", targetId: "t-3",
      destination: { kind: "thread", id: "t-3", title: "Other" } }], nextOffset: null }, on("thread", "t-1"));
    projectRecordResult("task_state", { ...view, state: null, stateUnreadable: true, replyThreadIds: [],
      assessment: { ...assessment, freshness: "missing", findings: [], ownerConsent: "unknown" } }, on("task", "k-1"));
    projectRecordResult("task_state", { ...view, state: null, stateUnreadable: false, replyThreadIds: [] }, on("task", "k-1"));
    projectRecordResult("task_state", { ...view, replyThreadIds: [], assessment: { ...assessment, approvalMethod: "provider_session",
      evidence: { listed: 2, present: 1, missing: ["a-1"] }, ownerConsent: "approved_method_not_accepted" } }, on("task", "k-1"));
    projectRecordResult("task_from_thread", { value: { task: { ...taskRow, priority: "now" }, relation: relationRow } }, on("thread", "t-1"));
  });

  it("releases history: original previous text, imported and operator provenance, project and relation records", () => {
    const previousJson = JSON.stringify({ ...taskRow, currentState: null, currentStateUnreadable: "{not json" });
    const task = projectRecordResult("history", { items: [
      { ...historyRow, recordKind: "task", recordId: "k-1", operation: "updated", previousJson, revision: 2 },
      { ...historyRow, id: 8, recordKind: "task", recordId: "k-1", operation: "archived", previousJson: "not even json", principalId: "operator", authenticationMethod: "local_socket", revision: 3 },
      { ...historyRow, id: 9, recordKind: "task", recordId: "k-1", operation: "updated", previousJson: "x".repeat(2 * 1024 * 1024 + 1), principalId: "hub", authenticationMethod: "none", revision: 4 },
    ], nextOffset: 3 }, on("task", "k-1"));
    expect((task.items as Array<{ previousJson: string }>)[0].previousJson).toBe(previousJson);
    projectRecordResult("history", { items: [{ ...historyRow, recordKind: "project", recordId: P, operation: "linked", principalId: "operator", authenticationMethod: "local_lock" }], nextOffset: null },
      on("project", P));
    projectRecordResult("history", { items: [{ ...historyRow, recordKind: "relation", recordId: "l-1", operation: "linked" }], nextOffset: null }, on("relation", "l-1"));
  });

  it("releases memory history comparisons as the store derived them", () => {
    const items = [
      { ...historyRow, recordKind: "memory", recordId: "m-1", comparison: { before: null, after: snapshot } },
      { ...historyRow, id: 8, recordKind: "memory", recordId: "m-1", operation: "approved", previousJson: JSON.stringify(snapshot), revision: 2,
        comparison: { before: snapshot, after: { ...snapshot, approval: { revision: 2, principalId: "acct-1", approvedAt: T1 }, supersededBy: { id: "m-2", revision: 1 },
          sources: [{ kind: "external", label: "Spec", url: "https://example.test/spec" }, { kind: "repository", sourceId: "s", repository: "r", commit: "b".repeat(40), path: "docs/a.md" }] } } },
      { ...historyRow, id: 9, recordKind: "memory", recordId: "m-1", operation: "updated", previousJson: "{}", revision: 3, comparison: null },
    ];
    expect(projectRecordResult("history", { items, nextOffset: null }, on("memory", "m-1"))).toEqual({ items, nextOffset: null });
  });

  it("releases a legacy memory snapshot longer than a million characters as the same string, unparsed", () => {
    // 20 repository sources whose repository and path hold 4096 control characters each, and a 65,536-character body:
    // JSON escaping writes each control character as six characters.
    const control = "\u0001".repeat(4096);
    const legacy = { ...snapshot, body: "\u0001".repeat(65_536),
      sources: Array.from({ length: 20 }, (_, index) => ({ kind: "repository", sourceId: `s-${index}`, repository: control, commit: "b".repeat(40), path: control })) };
    const previousJson = JSON.stringify(legacy);
    expect(previousJson.length).toBeGreaterThan(1_376_256);
    const items = [{ ...historyRow, id: 8, recordKind: "memory", recordId: "m-1", operation: "updated", previousJson, revision: 2, comparison: null }];
    const released = projectRecordResult("history", { items, nextOffset: null }, on("memory", "m-1"));
    expect((released.items as Array<{ previousJson: unknown }>)[0].previousJson).toBe(previousJson);
    // Text that is not JSON at all is released as it is, too.
    const text = `{not json${"\u0000".repeat(1024 * 1024)}`;
    const raw = projectRecordResult("history", { items: [{ ...historyRow, recordKind: "task", recordId: "k-1", operation: "updated", previousJson: text, revision: 2 }], nextOffset: null }, on("task", "k-1"));
    expect((raw.items as Array<{ previousJson: unknown }>)[0].previousJson).toBe(text);
  });

  it("releases reply parents as a list, imported IDs such as __proto__ and toJSON included", () => {
    const special = ["__proto__", "toJSON", "constructor", "hasOwnProperty", " r spaced "];
    const value = {
      ...view,
      state: { ...state, outcome: { known: true, text: "Merged.", sources: special.map(id => ({ kind: "reply", id, revision: 1 })) } },
      replyThreadIds: special.map((replyId, index) => ({ replyId, threadId: index === 0 ? "toJSON" : `t-${index}` })),
    };
    const released = projectRecordResult("task_state", value, on("task", "k-1"));
    expect(released).toEqual(value);
    expect(JSON.stringify(released)).toBe(JSON.stringify(value));
    expect(Object.keys(released.replyThreadIds as object)).toEqual(["0", "1", "2", "3", "4"]);
    // The same parents as a map are refused: a `__proto__` key never reaches a reader.
    refused(() => projectRecordResult("task_state", { ...value, replyThreadIds: JSON.parse('{"__proto__":"t-0"}') as object }, on("task", "k-1")));
    refused(() => projectRecordResult("task_state", { ...value, replyThreadIds: { toJSON: "t-1" } }, on("task", "k-1")));
  });

  it("accepts up to the source bound of reply parents and refuses one more", () => {
    const reply = (index: number) => ({ kind: "reply", id: `r-${index}`, revision: 1 });
    const range = (from: number, to: number) => Array.from({ length: to - from }, (_, offset) => reply(from + offset));
    const many = (total: number) => ({ ...state,
      outcome: { known: true, text: "Merged.", sources: range(0, 20) },
      nextStep: { known: true, action: "Deploy", actor: "owner", sources: range(20, 40) },
      delivery: { ...state.delivery, merge: { ...state.delivery.merge, sources: range(40, Math.min(total, 60)) },
        ...(total > 60 ? { ci: { applies: true, state: "passed", observedAt: T1, sources: range(60, total) } } : {}) } });
    const entries = (total: number) => Array.from({ length: total }, (_, index) => ({ replyId: `r-${index}`, threadId: "t-1" }));
    const atBound = { ...view, state: many(60), replyThreadIds: entries(60) };
    expect(projectRecordResult("task_state", atBound, on("task", "k-1"))).toEqual(atBound);
    refused(() => projectRecordResult("task_state", { ...view, state: many(61), replyThreadIds: entries(61) }, on("task", "k-1")));
  });
});

// Project and record correspondence ------------------------------------------------

describe("projectRecordResult: project and record", () => {
  const foreign = <T extends object>(row: T) => ({ ...row, projectId: OTHER });

  it("refuses a page that mixes in another project's row", () => {
    refused(() => projectRecordResult("threads", { items: [threadSummary, foreign(threadSummary)], nextOffset: null }, projectOnly()));
    refused(() => projectRecordResult("tasks", { ...(cases.tasks.value as object), items: [foreign(taskSummary)] }, projectOnly()));
    refused(() => projectRecordResult("replies", { items: [replyRow, foreign(replyRow)], nextOffset: null, offset: 0 }, on("thread", "t-1")));
    refused(() => projectRecordResult("relations", { items: [{ ...foreign(relationRow), destination: null }], nextOffset: null }, on("thread", "t-1")));
    refused(() => projectRecordResult("history", { items: [foreign(historyRow)], nextOffset: null }, on("thread", "t-1")));
  });

  it("refuses a single record or write of another project", () => {
    refused(() => projectRecordResult("thread", foreign(threadRow), on("thread", "t-1")));
    refused(() => projectRecordResult("reply", foreign(replyRow), on("reply", "r-1")));
    refused(() => projectRecordResult("task", foreign(taskRow), on("task", "k-1")));
    refused(() => projectRecordResult("create_reply", { value: foreign(replyRow) }, on("thread", "t-1")));
    refused(() => projectRecordResult("create_task", { value: foreign(taskRow) }, projectOnly()));
    refused(() => projectRecordResult("task_from_thread", { value: { task: taskRow, relation: foreign(relationRow) } }, on("thread", "t-1")));
    refused(() => projectRecordResult("task_from_thread", { value: { task: foreign(taskRow), relation: relationRow } }, on("thread", "t-1")));
    refused(() => projectRecordResult("update_task", { value: foreign(updatedTask) }, on("task", "k-1")));
    refused(() => projectRecordResult("task_state", { ...view, task: foreign(view.task) }, on("task", "k-1")));
    refused(() => projectRecordResult("update_task_state", { value: { task: foreign(updatedTask), state } }, on("task", "k-1")));
  });

  it("refuses a row that is not the resolved record", () => {
    refused(() => projectRecordResult("thread", { ...threadRow, id: "t-2" }, on("thread", "t-1")));
    refused(() => projectRecordResult("reply", replyRow, on("reply", "r-2")));
    refused(() => projectRecordResult("task", taskRow, on("task", "k-2")));
    refused(() => projectRecordResult("update_task", { value: updatedTask }, on("task", "k-2")));
    refused(() => projectRecordResult("task_state", view, on("task", "k-2")));
    refused(() => projectRecordResult("update_task_state", { value: { task: updatedTask, state } }, on("task", "k-2")));
  });

  it("refuses replies, new replies and derived tasks of another thread", () => {
    refused(() => projectRecordResult("replies", { items: [replyRow, { ...replyRow, id: "r-3", threadId: "t-2" }], nextOffset: null, offset: 0 }, on("thread", "t-1")));
    refused(() => projectRecordResult("create_reply", { value: { ...replyRow, threadId: "t-2" } }, on("thread", "t-1")));
    refused(() => projectRecordResult("task_from_thread", { value: { task: taskRow, relation: { ...relationRow, targetId: "t-2" } } }, on("thread", "t-1")));
    refused(() => projectRecordResult("task_from_thread", { value: { task: taskRow, relation: { ...relationRow, sourceId: "k-9" } } }, on("thread", "t-1")));
    refused(() => projectRecordResult("task_from_thread", { value: { task: taskRow, relation: { ...relationRow, type: "relates_to" } } }, on("thread", "t-1")));
    refused(() => projectRecordResult("task_from_thread", { value: { task: taskRow, relation: { ...relationRow, sourceKind: "thread", targetKind: "task" } } }, on("thread", "t-1")));
    refused(() => projectRecordResult("task_from_thread", { value: { task: taskRow, relation: { ...relationRow, id: "k-1" } } }, on("thread", "t-1")));
    refused(() => projectRecordResult("task_from_thread", { value: { task: taskRow, relation: { ...relationRow, createdBy: "acct-2" } } }, on("thread", "t-1")));
  });

  it("refuses relations that do not touch the record and destinations that are not the other endpoint", () => {
    const item = (row: object) => ({ items: [row], nextOffset: null });
    refused(() => projectRecordResult("relations", item({ ...relationRow, destination: null }), on("thread", "t-9")));
    refused(() => projectRecordResult("relations", item({ ...relationRow, destination: null }), on("reply", "t-1")));
    refused(() => projectRecordResult("relations", item({ ...relationRow, destination: { kind: "task", id: "k-2", title: "Other", status: "open" } }), on("thread", "t-1")));
    refused(() => projectRecordResult("relations", item({ ...relationRow, destination: { kind: "thread", id: "t-1", title: "Self" } }), on("thread", "t-1")));
    refused(() => projectRecordResult("relations", item({ ...relationRow, destination: { kind: "thread", id: "k-1", title: "Kind" } }), on("thread", "t-1")));
  });

  it("refuses history of another record, kind or comparison on a non-memory record", () => {
    refused(() => projectRecordResult("history", { items: [historyRow, { ...historyRow, id: 8, recordId: "t-2" }], nextOffset: null }, on("thread", "t-1")));
    refused(() => projectRecordResult("history", { items: [{ ...historyRow, recordKind: "reply" }], nextOffset: null }, on("thread", "t-1")));
    refused(() => projectRecordResult("history", { items: [{ ...historyRow, comparison: null }], nextOffset: null }, on("thread", "t-1")));
    refused(() => projectRecordResult("history", { items: [{ ...historyRow, recordKind: "project", recordId: OTHER }], nextOffset: null }, on("project", P)));
  });

  it("refuses resources that are missing, foreign, of the wrong kind or wired to the wrong slot", () => {
    const base = cases.thread;
    refused(() => projectRecordResult("thread", base.value, slots(P)));
    refused(() => projectRecordResult("thread", base.value, Object.freeze(Object.create(null)) as ResolvedResources));
    refused(() => projectRecordResult("thread", base.value, null as unknown as ResolvedResources));
    refused(() => projectRecordResult("thread", base.value, slots(P, recordSlot("thread", "t-1", OTHER))));
    refused(() => projectRecordResult("thread", base.value, slots(P, recordSlot("task", "t-1"))));
    refused(() => projectRecordResult("reply", replyRow, on("thread", "r-1")));
    refused(() => projectRecordResult("task_state", view, on("thread", "k-1")));
    refused(() => projectRecordResult("create_reply", { value: replyRow }, on("task", "t-1")));
    refused(() => projectRecordResult("history", { items: [], nextOffset: null }, on("attachment", "a-1")));
    refused(() => projectRecordResult("relations", { items: [], nextOffset: null }, on("relation", "l-1")));
    refused(() => projectRecordResult("relations", { items: [], nextOffset: null }, on("project", P)));
    // A project-only operation never carries a record slot.
    refused(() => projectRecordResult("threads", cases.threads.value, on("thread", "t-1")));
    refused(() => projectRecordResult("create_task", { value: taskRow }, on("task", "k-1")));
    // The project slot must be the project's own reference, in the contract grammar.
    const project = (ref: object, projectId: string) => Object.freeze(Object.assign(Object.create(null), { project: { ref, projectId, version: 1, relation: null } })) as ResolvedResources;
    refused(() => projectRecordResult("threads", cases.threads.value, project({ kind: "project", id: OTHER }, P)));
    refused(() => projectRecordResult("threads", cases.threads.value, project({ kind: "registration", id: P }, P)));
    refused(() => projectRecordResult("threads", { items: [{ ...threadSummary, projectId: "team notes" }], nextOffset: null }, project({ kind: "project", id: "team notes" }, "team notes")));
    // A forged record reference: another spelling of the same triple, or the slot's project disagreeing with it.
    refused(() => projectRecordResult("thread", base.value, slots(P, { ref: { kind: "knowledge_record", id: `[ "${P}","thread","t-1"]` }, projectId: P as ResolvedResource["projectId"], version: 1, relation: null })));
    refused(() => projectRecordResult("thread", base.value, slots(P, { ...recordSlot("thread", "t-1"), projectId: OTHER as ResolvedResource["projectId"] })));
    refused(() => projectRecordResult("thread", base.value, slots(P, { ...recordSlot("thread", "t-1"), ref: { kind: "project", id: knowledgeRecordRef(P, "thread", "t-1").id } })));
  });

  it("refuses resources with an unexpected slot, a proxy or an accessor, without running it", () => {
    const base = cases.thread;
    const extra = (resources: ResolvedResources, key: string | symbol, value: unknown) => Object.freeze(Object.assign(Object.create(null), resources, { [key]: value })) as ResolvedResources;
    for (const key of ["replacement", "registration", "extra", "__proto__", Symbol("record")]) {
      refused(() => projectRecordResult("thread", base.value, extra(on("thread", "t-1"), key, recordSlot("thread", "t-2"))));
      refused(() => projectRecordResult("threads", cases.threads.value, extra(projectOnly(), key, recordSlot("thread", "t-2"))));
    }
    // An absent record slot spelled as an undefined value is still a slot.
    refused(() => projectRecordResult("threads", cases.threads.value, extra(projectOnly(), "record", undefined)));
    let traps = 0;
    const trap = <T extends object>(target: T): T => new Proxy(target, {
      get: (object, key, receiver) => { traps++; return Reflect.get(object, key, receiver) as unknown; },
      getOwnPropertyDescriptor: (object, key) => { traps++; return Reflect.getOwnPropertyDescriptor(object, key); },
      ownKeys: object => { traps++; return Reflect.ownKeys(object); },
    });
    refused(() => projectRecordResult("thread", base.value, trap(on("thread", "t-1"))));
    refused(() => projectRecordResult("thread", base.value, slots(P, trap(recordSlot("thread", "t-1")))));
    refused(() => projectRecordResult("thread", base.value, slots(P, { ...recordSlot("thread", "t-1"), ref: trap({ ...knowledgeRecordRef(P, "thread", "t-1") }) })));
    const projectSlot = (on("thread", "t-1") as Record<string, ResolvedResource>).project;
    refused(() => projectRecordResult("thread", base.value, Object.freeze(Object.assign(Object.create(null), { project: trap({ ...projectSlot }), record: recordSlot("thread", "t-1") })) as ResolvedResources));
    expect(traps).toBe(0);
    let calls = 0;
    const accessor = (key: string, value: unknown) => {
      const resources = Object.assign(Object.create(null), on("thread", "t-1")) as Record<string, unknown>;
      Object.defineProperty(resources, key, { enumerable: true, get: () => { calls++; return value; } });
      return Object.freeze(resources) as ResolvedResources;
    };
    refused(() => projectRecordResult("thread", base.value, accessor("record", recordSlot("thread", "t-1"))));
    refused(() => projectRecordResult("thread", base.value, accessor("project", projectSlot)));
    const hiddenRef = Object.defineProperty({ ...recordSlot("thread", "t-1") }, "ref", { enumerable: true, get: () => { calls++; return knowledgeRecordRef(P, "thread", "t-1"); } });
    refused(() => projectRecordResult("thread", base.value, slots(P, hiddenRef)));
    expect(calls).toBe(0);
  });
});

// Forged, hidden and malformed data ---------------------------------------------------

describe("projectRecordResult: forged fields", () => {
  it("refuses an extra field at the top level, including replayed on a write", () => {
    for (const name of KNOWLEDGE_RECORD_PROJECTION_NAMES) {
      const { value, resources } = cases[name];
      refused(() => projectRecordResult(name, { ...(value as object), extra: 1 }, resources()));
    }
    for (const name of ["create_reply", "create_task", "task_from_thread", "update_task", "update_task_state"] as const) {
      const { value, resources } = cases[name];
      refused(() => projectRecordResult(name, { ...(value as object), replayed: false }, resources()));
    }
  });

  it("refuses an extra or withheld field in every nested row", () => {
    const thread = on("thread", "t-1"), task = on("task", "k-1");
    refused(() => projectRecordResult("threads", { items: [{ ...threadSummary, body: "hidden" }], nextOffset: null }, projectOnly()));
    refused(() => projectRecordResult("threads", { items: [{ ...threadSummary, presentation: { ...presentation, sourcePath: "x" } }], nextOffset: null }, projectOnly()));
    refused(() => projectRecordResult("tasks", { ...(cases.tasks.value as object), items: [{ ...taskSummary, description: "hidden" }] }, projectOnly()));
    refused(() => projectRecordResult("tasks", { ...(cases.tasks.value as object), counts: { active: 1, now: 0, next: 0, blocked: 0, done: 0, all: 1, archived: 0 } }, projectOnly()));
    refused(() => projectRecordResult("replies", { items: [{ ...replyRow, currentStateJson: "{}" }], nextOffset: null, offset: 0 }, thread));
    refused(() => projectRecordResult("reply", { ...importedReply, historicalImport: { ...importedReply.historicalImport, originalPayload: "{}" } }, on("reply", importedReply.id)));
    refused(() => projectRecordResult("relations", { items: [{ ...relationRow, destination: { kind: "task", id: "k-1", title: "Ship", status: "open", description: "x" } }], nextOffset: null }, thread));
    refused(() => projectRecordResult("history", { items: [{ ...historyRow, recordKind: "memory", recordId: "m-1", comparison: { before: null, after: { ...snapshot, createdBy: "x" } } }], nextOffset: null }, on("memory", "m-1")));
    refused(() => projectRecordResult("history", { items: [{ ...historyRow, recordKind: "memory", recordId: "m-1", comparison: { before: null, after: snapshot, current: snapshot } }], nextOffset: null }, on("memory", "m-1")));
    refused(() => projectRecordResult("history", { items: [{ ...historyRow, requestHash: "x" }], nextOffset: null }, thread));
    refused(() => projectRecordResult("create_reply", { value: importedReply }, thread));
    refused(() => projectRecordResult("task_from_thread", { value: { task: taskRow, relation: relationRow, thread: threadRow } }, thread));
    refused(() => projectRecordResult("task_state", { ...view, task: taskRow }, task));
    refused(() => projectRecordResult("task_state", { ...view, state: { ...state, consent: "approved" } }, task));
    refused(() => projectRecordResult("task_state", { ...view, assessment: { ...assessment, consent: true } }, task));
    refused(() => projectRecordResult("task_state", { ...view, systemFacts: { ...view.systemFacts, secrets: 1 } }, task));
    refused(() => projectRecordResult("update_task_state", { value: { task: updatedTask, state: { ...state, writtenBy: { ...state.writtenBy, token: "x" } } } }, task));
    refused(() => projectRecordResult("update_task", { value: { ...updatedTask, currentState: state } }, task));
    // A summary that withholds a field it must carry is not the legacy DTO either.
    const { title: _title, ...untitled } = taskSummary;
    void _title;
    refused(() => projectRecordResult("tasks", { ...(cases.tasks.value as object), items: [untitled] }, projectOnly()));
  });

  it("refuses finding values the assessment never adds, including nested synthetic markers", () => {
    const task = on("task", "k-1");
    const [claim, stale] = assessment.findings;
    const withFinding = (finding: object) => ({ ...view, assessment: { ...assessment, findings: [finding] } });
    for (const finding of [
      { ...stale, values: { count: "1", marker: "synthetic-marker" } },
      { ...claim, values: { synthetic_marker: "x" } },
      { ...claim, values: { blocker: "x" } },
      { ...stale, values: {} },
      { ...stale, values: { method: "unknown" } },
      { ...stale, values: { count: { synthetic_marker: "1" } } },
      { ...stale, values: { count: ["1"] } },
      { ...stale, values: { count: "1", nested: { synthetic_marker: "x" } } },
      { ...stale, values: [["count", "1"]] },
      { ...stale, values: null },
      { ...stale, values: undefined },
      { ...stale, values: { count: "0" } },
      { ...stale, values: { count: "01" } },
      { ...stale, values: { count: "1e3" } },
      { code: "ci_not_merged_head", severity: "attention", fields: ["delivery.ci"], values: { ci: "abcdef0" } },
      { code: "ci_not_merged_head", severity: "attention", fields: ["delivery.ci"], values: { ci: "a".repeat(40), merged: "1234567" } },
      { code: "deploy_not_merged_head", severity: "attention", fields: ["delivery.deploy"], values: { ci: "abcdef0", merged: "1234567" } },
      { code: "open_blocker_not_blocked", severity: "attention", fields: ["status"], values: { blocker: "x", status: "deleted" } },
      { code: "done_with_open_blocker", severity: "conflict", fields: ["status"], values: { blocker: "x".repeat(201) } },
      { code: "done_with_open_blocker", severity: "conflict", fields: ["status"], values: { blocker: "" } },
      { code: "evidence_missing", severity: "conflict", fields: ["delivery.evidence"], values: { attachment: "x".repeat(161) } },
      { code: "consent_method_not_accepted", severity: "attention", fields: ["ownerDecision"], values: { method: "password" } },
    ]) refused(() => projectRecordResult("task_state", withFinding(finding), task));
    // A value key hidden as a symbol or behind the prototype never reaches the check.
    refused(() => projectRecordResult("task_state", withFinding({ ...stale, values: { count: "1", [Symbol("synthetic-marker")]: "x" } }), task));
    refused(() => projectRecordResult("task_state", withFinding({ ...stale, values: Object.assign(Object.create({ synthetic_marker: "x" }) as object, { count: "1" }) }), task));
  });

  it("refuses previousJson that is not the original text", () => {
    const thread = on("thread", "t-1");
    for (const previousJson of [{ id: "t-1" }, ["x"], 1, true, undefined]) {
      refused(() => projectRecordResult("history", { items: [{ ...historyRow, previousJson }], nextOffset: null }, thread));
    }
    // A history row without the field is not one either.
    const { previousJson: _previousJson, ...withheld } = historyRow;
    void _previousJson;
    refused(() => projectRecordResult("history", { items: [withheld], nextOffset: null }, thread));
  });
});

describe("projectRecordResult: hidden behaviour", () => {
  it("never invokes a getter, at the top level or nested", () => {
    let calls = 0;
    const getter = <T extends object>(row: T, key: string, result: unknown) => Object.defineProperty({ ...row }, key, { enumerable: true, get: () => { calls++; return result; } });
    refused(() => projectRecordResult("thread", getter(threadRow, "body", "secret"), on("thread", "t-1")));
    refused(() => projectRecordResult("threads", { items: [getter(threadSummary, "projectId", P)], nextOffset: null }, projectOnly()));
    refused(() => projectRecordResult("task_state", { ...view, state: getter(state, "changeNote", "x") }, on("task", "k-1")));
    refused(() => projectRecordResult("create_task", getter({}, "value", taskRow), projectOnly()));
    const stale = assessment.findings[1];
    refused(() => projectRecordResult("task_state", { ...view, assessment: { ...assessment, findings: [{ ...stale, values: getter({}, "count", "1") }] } }, on("task", "k-1")));
    const items = [replyRow];
    Object.defineProperty(items, "0", { enumerable: true, get: () => { calls++; return replyRow; } });
    refused(() => projectRecordResult("replies", { items, nextOffset: null, offset: 0 }, on("thread", "t-1")));
    expect(calls).toBe(0);
  });

  it("refuses proxies, toJSON, class instances, cycles and non-JSON values", () => {
    const thread = on("thread", "t-1");
    let traps = 0;
    const proxy = new Proxy({ ...threadRow }, { get: (target, key, receiver) => { traps++; return Reflect.get(target, key, receiver) as unknown; } });
    refused(() => projectRecordResult("thread", proxy, thread));
    refused(() => projectRecordResult("thread", { ...threadRow, toJSON: () => threadRow }, thread));
    refused(() => projectRecordResult("thread", Object.assign(Object.create({ toJSON: () => threadRow }) as object, threadRow), thread));
    refused(() => projectRecordResult("thread", { ...threadRow, createdAt: new Date(T0) }, thread));
    refused(() => projectRecordResult("thread", { ...threadRow, presentation: new Map() }, thread));
    refused(() => projectRecordResult("thread", Object.assign(new (class Row {})(), threadRow), thread));
    refused(() => projectRecordResult("thread", { ...threadRow, revision: 1n }, thread));
    refused(() => projectRecordResult("thread", { ...threadRow, revision: Number.NaN }, thread));
    refused(() => projectRecordResult("thread", { ...threadRow, presentation: undefined }, thread));
    refused(() => projectRecordResult("thread", { ...threadRow, [Symbol("hidden")]: 1 }, thread));
    refused(() => projectRecordResult("thread", JSON.parse(JSON.stringify(threadRow).replace("{", '{"__proto__":{"admin":true},')) as object, thread));
    const cyclic: Record<string, unknown> = { ...threadSummary };
    cyclic.presentation = cyclic;
    refused(() => projectRecordResult("threads", { items: [cyclic], nextOffset: null }, projectOnly()));
    refused(() => projectRecordResult("threads", [threadSummary], projectOnly()));
    refused(() => projectRecordResult("threads", null, projectOnly()));
    refused(() => projectRecordResult("threads", "{}", projectOnly()));
    expect(traps).toBe(0);
  });

  it("maps any failure to the same internal error", () => {
    const thread = on("thread", "t-1");
    const exploding = new Proxy({}, { ownKeys: () => { throw new Error("boom"); }, getPrototypeOf: () => { throw new Error("boom"); } });
    refused(() => projectRecordResult("thread", exploding, thread));
    const resources = new Proxy(Object.create(null) as object, { getOwnPropertyDescriptor: () => { throw new Error("boom"); } }) as ResolvedResources;
    refused(() => projectRecordResult("thread", threadRow, resources));
  });
});

describe("projectRecordResult: malformed data", () => {
  const thread = () => on("thread", "t-1");

  it("refuses out-of-bound and mistyped fields", () => {
    const bad: Array<[KnowledgeContentName, unknown, () => ResolvedResources]> = [
      ["thread", { ...threadRow, title: "x".repeat(201) }, thread],
      ["thread", { ...threadRow, title: "" }, thread],
      ["thread", { ...threadRow, body: "x".repeat(65_537) }, thread],
      ["thread", { ...threadRow, revision: 0 }, thread],
      ["thread", { ...threadRow, revision: 1.5 }, thread],
      ["thread", { ...threadRow, revision: "1" }, thread],
      ["thread", { ...threadRow, createdBy: "" }, thread],
      ["thread", { ...threadRow, createdBy: "x".repeat(161) }, thread],
      ["thread", { ...threadRow, createdBy: "\uD800" }, thread],
      ["thread", { ...threadRow, createdAt: "" }, thread],
      ["thread", { ...threadRow, createdAt: "x".repeat(65) }, thread],
      ["thread", { ...threadRow, presentation: { ...presentation, replyCount: -1 } }, thread],
      ["thread", { ...threadRow, presentation: { ...presentation, imported: "yes" } }, thread],
      ["threads", { items: [threadSummary], nextOffset: -1 }, projectOnly],
      ["threads", { items: [threadSummary] }, projectOnly],
      ["threads", { items: Array.from({ length: 101 }, (_, index) => ({ ...threadSummary, id: `t-${index}` })), nextOffset: null }, projectOnly],
      ["tasks", { ...(cases.tasks.value as object), total: -1 }, projectOnly],
      ["tasks", { ...(cases.tasks.value as object), items: [{ ...taskSummary, status: "deleted" }] }, projectOnly],
      ["tasks", { ...(cases.tasks.value as object), items: [{ ...taskSummary, priority: "urgent" }] }, projectOnly],
      ["replies", { items: [replyRow], nextOffset: null, offset: 0, targetFound: "yes" }, thread],
      ["replies", { items: [replyRow], nextOffset: null }, thread],
      ["relations", { items: [{ ...relationRow, type: "owns", destination: null }], nextOffset: null }, thread],
      ["relations", { items: [{ ...relationRow, sourceKind: "attachment", destination: null }], nextOffset: null }, thread],
      ["relations", { items: [{ ...relationRow }], nextOffset: null }, thread],
      ["history", { items: [{ ...historyRow, id: 0 }], nextOffset: null }, thread],
      ["history", { items: [{ ...historyRow, operation: "deleted" }], nextOffset: null }, thread],
      ["history", { items: [{ ...historyRow, authenticationMethod: "password" }], nextOffset: null }, thread],
      ["create_task", { value: { ...taskRow, description: "" } }, projectOnly],
      ["create_task", { value: taskRow, replayed: true }, projectOnly],
      ["create_task", taskRow, projectOnly],
    ];
    for (const [name, value, resources] of bad) refused(() => projectRecordResult(name, value, resources()));
  });

  it("refuses inconsistent imported attributions", () => {
    const reply = (historicalImport: object) => projectRecordResult("reply", { ...replyRow, historicalImport }, on("reply", "r-1"));
    const verified = importedReply.historicalImport;
    refused(() => reply({ ...verified, sourceDateStatus: "unverified" }));
    refused(() => reply({ ...verified, sourceDate: null, sourceDateStatus: "valid" }));
    refused(() => reply({ ...verified, sourceDateStatus: "missing" }));
    refused(() => reply({ ...verified, sourceAuthor: "" }));
    refused(() => reply({ ...verified, sourceAuthor: "x".repeat(KNOWLEDGE_IMPORTED_TEXT_LENGTH + 1) }));
    refused(() => reply({ ...verified, sourceDate: "x".repeat(KNOWLEDGE_IMPORTED_TEXT_LENGTH + 1) }));
    refused(() => reply({ ...verified, sourceDate: "" }));
    refused(() => reply({ ...unverifiedReply.historicalImport, sourceAuthor: "Ada" }));
    refused(() => reply({ ...unverifiedReply.historicalImport, sourceDateStatus: "valid" }));
    refused(() => reply({ ...verified, sourceOrder: "maybe" }));
  });

  it("refuses inconsistent provenance and comparisons in history", () => {
    const thread = on("thread", "t-1"), memory = on("memory", "m-1");
    refused(() => projectRecordResult("history", { items: [{ ...historyRow, principalId: "acct-1", authenticationMethod: "local_socket" }], nextOffset: null }, thread));
    refused(() => projectRecordResult("history", { items: [{ ...historyRow, principalId: "operator", authenticationMethod: "provider_session" }], nextOffset: null }, thread));
    const entry = { ...historyRow, recordKind: "memory", recordId: "m-1" };
    refused(() => projectRecordResult("history", { items: [{ ...entry, operation: "updated", revision: 2, previousJson: "{}", comparison: { before: null, after: snapshot } }], nextOffset: null }, memory));
    refused(() => projectRecordResult("history", { items: [{ ...entry, comparison: { before: null } }], nextOffset: null }, memory));
    refused(() => projectRecordResult("history", { items: [{ ...entry, comparison: { before: null, after: { ...snapshot, category: "rumour" } } }], nextOffset: null }, memory));
    refused(() => projectRecordResult("history", { items: [{ ...entry, comparison: { before: null, after: { ...snapshot, sources: [{ kind: "attachment", id: "a-1" }] } } }], nextOffset: null }, memory));
    refused(() => projectRecordResult("history", { items: [{ ...entry, comparison: { before: null, after: { ...snapshot, tags: Array(21).fill("t") } } }], nextOffset: null }, memory));
    refused(() => projectRecordResult("history", { items: [{ ...entry, comparison: { before: null, after: { ...snapshot, approval: { revision: 0, principalId: "a", approvedAt: T0 } } } }], nextOffset: null }, memory));
  });

  it("refuses a malformed task state, view or written state", () => {
    const task = on("task", "k-1");
    refused(() => projectRecordResult("task_state", { ...view, stateUnreadable: true }, task));
    refused(() => projectRecordResult("task_state", { ...view, state: { ...state, formatVersion: 2 } }, task));
    refused(() => projectRecordResult("task_state", { ...view, state: { ...state, writtenBy: { principalId: "acct-1", authenticationMethod: "local_lock" } } }, task));
    refused(() => projectRecordResult("task_state", { ...view, state: { ...state, ownerDecision: { state: "recorded" } } }, task));
    refused(() => projectRecordResult("task_state", { ...view, state: { ...state, delivery: { ...state.delivery, ci: { applies: true } } } }, task));
    // Reply parents: only cited replies, each once, as strict entries with record IDs; the legacy map is not the new DTO.
    for (const replyThreadIds of [
      [...view.replyThreadIds, { replyId: "r-404", threadId: "t-9" }],
      [{ replyId: "r-1", threadId: "t-1" }, { replyId: "r-1", threadId: "t-1" }],
      [{ replyId: "r-1", threadId: "t-1" }, { replyId: "r-1", threadId: "t-2" }],
      [{ replyId: "r-1", threadId: 1 }],
      [{ replyId: "r-1" }],
      [{ threadId: "t-1" }],
      [{ replyId: "r-1", threadId: "t-1", title: "Plan" }],
      [{ replyId: "r-1", threadId: "" }],
      [{ replyId: "r-1", threadId: "t".repeat(161) }],
      [{ replyId: "r-1", threadId: "t-\uD800" }],
      [["r-1", "t-1"]],
      ["r-1"],
      [null],
      { "r-1": "t-1", "r-9": "t-2" },
      null,
    ]) refused(() => projectRecordResult("task_state", { ...view, replyThreadIds }, task));
    refused(() => projectRecordResult("task_state", { ...view, state: null, replyThreadIds: [{ replyId: "r-1", threadId: "t-1" }] }, task));
    const { replyThreadIds: _parents, ...withoutParents } = view;
    void _parents;
    refused(() => projectRecordResult("task_state", withoutParents, task));
    refused(() => projectRecordResult("task_state", { ...view, assessment: { ...assessment, findings: [{ ...assessment.findings[0], code: "made_up" }] } }, task));
    refused(() => projectRecordResult("task_state", { ...view, assessment: { ...assessment, findings: [{ ...assessment.findings[1], values: { count: 1 } }] } }, task));
    refused(() => projectRecordResult("task_state", { ...view, assessment: { ...assessment, ownerConsent: "granted" } }, task));
    refused(() => projectRecordResult("task_state", { ...view, assessment: { ...assessment, approvalMethod: "password" } }, task));
    refused(() => projectRecordResult("task_state", { ...view, assessment: { ...assessment, changes: { ...assessment.changes, staleSources: -1 } } }, task));
    refused(() => projectRecordResult("task_state", { ...view, systemFacts: { ...view.systemFacts, attachments: 1.5 } }, task));
    refused(() => projectRecordResult("update_task_state", { value: { task: updatedTask, state: { ...state, taskRevision: 1 } } }, task));
    refused(() => projectRecordResult("update_task_state", { value: { task: updatedTask, state: { ...state, statusAtWrite: "done" } } }, task));
    refused(() => projectRecordResult("update_task_state", { value: { task: updatedTask, state: { ...state, writtenAt: T0 } } }, task));
    refused(() => projectRecordResult("update_task_state", { value: { task: updatedTask, state: null } }, task));
    refused(() => projectRecordResult("update_task_state", { value: { task: { ...updatedTask, revision: 1 }, state: { ...state, taskRevision: 1 } } }, task));
  });

  it("refuses writes whose revisions cannot be fresh", () => {
    refused(() => projectRecordResult("create_reply", { value: { ...replyRow, revision: 2 } }, on("thread", "t-1")));
    refused(() => projectRecordResult("create_task", { value: { ...taskRow, revision: 2 } }, projectOnly()));
    refused(() => projectRecordResult("task_from_thread", { value: { task: taskRow, relation: { ...relationRow, revision: 2 } } }, on("thread", "t-1")));
    refused(() => projectRecordResult("update_task", { value: taskRow }, on("task", "k-1")));
  });
});

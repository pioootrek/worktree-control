import { describe, expect, it } from "vitest";
import {
  isKnowledgeContentWrite, KNOWLEDGE_CONTENT_MAX_DEPTH, KNOWLEDGE_CONTENT_MAX_NODES, knowledgeContentNames, parseKnowledgeContent,
} from "@/shared/contracts/knowledge-content";
import { TASK_STATE_MAX_BYTES, TASK_STATE_MAX_SOURCES } from "@/shared/contracts/knowledge-task-state";
import { parseStrictJson } from "./authentication-http-boundary";
import { OPERATIONS_HTTP_LIMITS, operationsBodyLimit, operationsJsonLimit } from "./operations-http";

/**
 * D3-2b: the per-operation request allowances of the Knowledge content writes
 * on API and unix, decided from the validated path. Every other operation, and
 * the shared parser defaults, keep their existing ceilings.
 */
const KIB = 1024;
const writes = knowledgeContentNames.filter(name => isKnowledgeContentWrite(name)).map(name => `knowledge.${name}`);
const reads = knowledgeContentNames.filter(name => !isKnowledgeContentWrite(name)).map(name => `knowledge.${name}`);
const shaped = ["knowledge.create_memory", "knowledge.update_memory", "knowledge.update_task_state"];

/** Object fields of a JSON text as the strict parser counts them. */
function fieldsOf(value: unknown): number {
  if (typeof value !== "object" || value === null) return 0;
  if (Array.isArray(value)) return value.reduce((sum: number, item) => sum + fieldsOf(item), 0);
  return Object.entries(value).reduce((sum, [, item]) => sum + 1 + fieldsOf(item), 0);
}
/** Container levels of a JSON value; the root container is 1. */
function depthOf(value: unknown): number {
  if (typeof value !== "object" || value === null) return 0;
  return 1 + Math.max(0, ...Object.values(value).map(depthOf));
}

/** A valid `knowledge.update_task_state` input with `TASK_STATE_MAX_SOURCES` unique repository sources. */
function sixtySourceTaskState() {
  const source = (index: number) => ({ kind: "repository", sourceId: `source-${index}`, repository: "github.com/example/project", commit: "a".repeat(40), path: `docs/evidence-${index}.md` });
  const sources = Array.from({ length: TASK_STATE_MAX_SOURCES }, (_, index) => source(index));
  return {
    projectId: "project-a", taskId: "task-1", expectedRevision: 3,
    state: {
      changeNote: "Recorded the review evidence.",
      outcome: { known: true, text: "Evidence recorded.", sources: sources.slice(0, 20) },
      blockers: [],
      nextStep: { known: true, action: "Merge the pull request.", actor: "agent", sources: sources.slice(20, 40) },
      ownerDecision: { state: "not_needed" },
      delivery: {
        merge: { applies: true, state: "pr_open", observedAt: "2026-12-20T10:00:00.000Z", sources: sources.slice(40, 60) },
        ci: { applies: false }, review: { known: false }, evidence: { applies: false }, deploy: { applies: false },
      },
    },
  };
}
/** An object of `fields` fields in total, its leaves one level below the root. */
const flat = (fields: number) => Object.fromEntries(Array.from({ length: fields }, (_, index) => [`f${index}`, index]));
/** `levels` nested containers. */
const nested = (levels: number): unknown => levels <= 1 ? {} : { next: nested(levels - 1) };

describe("operations HTTP per-operation request allowances", () => {
  it("declares 256 KiB raw for knowledge.create_thread and the 11 content writes only", () => {
    expect(writes).toHaveLength(11);
    expect(Object.keys(OPERATIONS_HTTP_LIMITS.operationBodyBytes).sort()).toEqual(["knowledge.create_thread", ...writes].sort());
    for (const [operation, bytes] of Object.entries(OPERATIONS_HTTP_LIMITS.operationBodyBytes)) expect(bytes, operation).toBe(256 * KIB);
    for (const read of reads) expect(Object.prototype.hasOwnProperty.call(OPERATIONS_HTTP_LIMITS.operationBodyBytes, read), read).toBe(false);
  });

  it("keeps the existing ceilings of every other operation and listener", () => {
    expect(OPERATIONS_HTTP_LIMITS.bodyBytes).toBe(64 * KIB);
    expect(OPERATIONS_HTTP_LIMITS.unixBodyBytes).toBe(16 * KIB);
    expect(OPERATIONS_HTTP_LIMITS.responseBytes).toBe(256 * KIB);
    expect(OPERATIONS_HTTP_LIMITS.deadlineMs).toBe(10_000);
    expect(OPERATIONS_HTTP_LIMITS.json).toEqual({ maxDepth: 8, maxFields: 128 });
    for (const operation of ["session.describe", "project.status", "project.list", "account.create", "role.grant", ...reads, "knowledge.attachments", "knowledge.create_attachment"]) {
      expect(operationsBodyLimit(OPERATIONS_HTTP_LIMITS, "api", operation), operation).toBe(64 * KIB);
      expect(operationsBodyLimit(OPERATIONS_HTTP_LIMITS, "unix", operation), operation).toBe(16 * KIB);
      expect(operationsJsonLimit(OPERATIONS_HTTP_LIMITS, operation), operation).toBe(OPERATIONS_HTTP_LIMITS.json);
    }
    for (const operation of ["knowledge.create_thread", ...writes]) {
      for (const listener of ["api", "unix", "worker"]) expect(operationsBodyLimit(OPERATIONS_HTTP_LIMITS, listener, operation), `${listener} ${operation}`).toBe(256 * KIB);
    }
    // Inherited names are never allowances.
    for (const operation of ["toString", "__proto__", "constructor", "hasOwnProperty"]) {
      expect(operationsBodyLimit(OPERATIONS_HTTP_LIMITS, "api", operation)).toBe(64 * KIB);
      expect(operationsJsonLimit(OPERATIONS_HTTP_LIMITS, operation)).toBe(OPERATIONS_HTTP_LIMITS.json);
    }
  });

  it("widens the JSON shape to the content parser's own bounds for the memory and task state writes only", () => {
    expect(Object.keys(OPERATIONS_HTTP_LIMITS.operationJson).sort()).toEqual(shaped);
    for (const operation of shaped) {
      expect(operationsJsonLimit(OPERATIONS_HTTP_LIMITS, operation), operation).toEqual({ maxDepth: KNOWLEDGE_CONTENT_MAX_DEPTH, maxFields: KNOWLEDGE_CONTENT_MAX_NODES });
    }
    expect({ maxDepth: KNOWLEDGE_CONTENT_MAX_DEPTH, maxFields: KNOWLEDGE_CONTENT_MAX_NODES }).toEqual({ maxDepth: 8, maxFields: 4096 });
    // The thread write and the other content writes keep the default shape.
    for (const operation of ["knowledge.create_thread", ...writes.filter(each => !shaped.includes(each))]) {
      expect(operationsJsonLimit(OPERATIONS_HTTP_LIMITS, operation), operation).toBe(OPERATIONS_HTTP_LIMITS.json);
    }
    // Never below the default in either dimension.
    const limits = { json: { maxDepth: 12, maxFields: 9000 }, operationJson: { "knowledge.update_task_state": { maxDepth: 8, maxFields: 4096 } } };
    expect(operationsJsonLimit(limits, "knowledge.update_task_state")).toEqual({ maxDepth: 12, maxFields: 9000 });
  });

  it("admits a valid task state with 60 sources under its shape and refuses it under the default", () => {
    const input = sixtySourceTaskState();
    const text = JSON.stringify(input);
    expect(fieldsOf(input)).toBeGreaterThan(OPERATIONS_HTTP_LIMITS.json.maxFields);
    expect(Buffer.byteLength(text)).toBeLessThan(TASK_STATE_MAX_BYTES);
    expect(() => parseKnowledgeContent("update_task_state", input)).not.toThrow();
    expect(parseStrictJson(text, operationsJsonLimit(OPERATIONS_HTTP_LIMITS, "knowledge.update_task_state"))).toEqual(input);
    expect(() => parseStrictJson(text, OPERATIONS_HTTP_LIMITS.json)).toThrow();
    // The same body on a content write without a declared shape keeps the default refusal.
    expect(() => parseStrictJson(text, operationsJsonLimit(OPERATIONS_HTTP_LIMITS, "knowledge.create_reply"))).toThrow();
  });

  it("bounds the declared shape exactly: 4096 fields and 8 levels pass, one more of either is refused", () => {
    const ceiling = operationsJsonLimit(OPERATIONS_HTTP_LIMITS, "knowledge.update_task_state");
    expect(() => parseStrictJson(JSON.stringify(flat(4096)), ceiling)).not.toThrow();
    expect(() => parseStrictJson(JSON.stringify(flat(4097)), ceiling)).toThrow();
    expect(depthOf(nested(8))).toBe(8);
    expect(() => parseStrictJson(JSON.stringify(nested(8)), ceiling)).not.toThrow();
    expect(() => parseStrictJson(JSON.stringify(nested(9)), ceiling)).toThrow();
    // Duplicate keys stay refused under the wider shape.
    expect(() => parseStrictJson('{"projectId":"a","projectId":"b"}', ceiling)).toThrow();
    // The default is unchanged: 128 fields and 8 levels.
    expect(() => parseStrictJson(JSON.stringify(flat(128)), OPERATIONS_HTTP_LIMITS.json)).not.toThrow();
    expect(() => parseStrictJson(JSON.stringify(flat(129)), OPERATIONS_HTTP_LIMITS.json)).toThrow();
    expect(() => parseStrictJson(JSON.stringify(nested(9)), OPERATIONS_HTTP_LIMITS.json)).toThrow();
  });
});

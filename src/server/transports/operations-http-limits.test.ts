import { describe, expect, it } from "vitest";
import {
  isKnowledgeContentWrite, KNOWLEDGE_CONTENT_MAX_DEPTH, KNOWLEDGE_CONTENT_MAX_NODES, knowledgeContentNames, parseKnowledgeContent,
} from "@/shared/contracts/knowledge-content";
import { RUNTIME_METRICS_MAX_LIMIT } from "@/shared/contracts/runtime-operations";
import { runtimeResultOf, RUNTIME_METRICS_HISTORY_MAX } from "@/shared/contracts/runtime-results";
import { backupOperationIds } from "@/shared/contracts/backup-operations";
import { REMOTE_LOGS_BYTES } from "@/shared/contracts/remote-results";
import { userBackupOperationIds } from "@/shared/contracts/user-backup-operations";
import { TASK_STATE_MAX_BYTES, TASK_STATE_MAX_SOURCES } from "@/shared/contracts/knowledge-task-state";
import { parseStrictJson } from "./authentication-http-boundary";
import {
  KNOWLEDGE_ATTACHMENT_BATCH_BYTES, KNOWLEDGE_ATTACHMENT_MANIFEST_FILES, KNOWLEDGE_ATTACHMENT_UPLOAD_BYTES, knowledgeAttachmentNames,
  knowledgeAttachmentResponseBytes, parseKnowledgeAttachment,
} from "@/shared/contracts/knowledge-attachment-operations";
import { OPERATIONS_HTTP_LIMITS, operationsBodyLimit, operationsJsonLimit, operationsResponseLimit } from "./operations-http";

/**
 * D3-2b: the per-operation request allowances of the Knowledge content writes
 * on API and unix, decided from the validated path. Every other operation, and
 * the shared parser defaults, keep their existing ceilings.
 */
const valueReads = ["config.environment_values_read", "profile.values_read", "test_profile.values_read", "config.read", "profile.list", "test_profile.list"];
const valueWrites = ["config.environment_values_set", "profile.values_set", "test_profile.values_set"];
const structureWrites = ["config.environment_structure_set", "profile.structure_save", "test_profile.structure_save", "config.tls_set"];
const KIB = 1024;
const writes = knowledgeContentNames.filter(name => isKnowledgeContentWrite(name)).map(name => `knowledge.${name}`);
const reads = knowledgeContentNames.filter(name => !isKnowledgeContentWrite(name)).map(name => `knowledge.${name}`);
const shaped = ["knowledge.update_task_state"];
const MIB = 1024 * KIB;
/** D3-2c: the attachment operations with a larger request allowance, and those with a larger response allowance. */
const attachmentBodies: Record<string, number> = { "knowledge.create_attachment": 14_100_000, "knowledge.check_attachment_batch": 4 * MIB };
const attachmentResponses: Record<string, number> = { "knowledge.attachment": 14_100_000, "knowledge.attachments": 2 * MIB, "knowledge.check_attachment_batch": 8 * MIB };
const batchShape = { maxDepth: 8, maxFields: 50_016 };
/** D3-3b: the two project mutations that carry a registration, at the ordinary 256 KiB allowance (`operations-http.test.ts`). */
const projectRegistrationWrites = ["project.create", "registration.attach"];
/** Up to 64 worktree paths, and a Godot Web configuration: the ordinary 256 KiB operation allowance, without a large slot. */
const systemRequests = ["storage.read", "godot_web.configure"];
// The two Vault writes that carry values.
const vaultWrites = ["vault.import", "vault.update"];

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
/** A valid memory write at its largest shape: every top-level field, 20 tags and 20 repository sources of 5 fields. */
function largestMemory(operation: "create_memory" | "update_memory") {
  const sources = Array.from({ length: 20 }, (_, index) => ({
    kind: "repository", sourceId: `source-${index}`, repository: "github.com/example/project", commit: "a".repeat(40), path: `docs/evidence-${index}.md` }));
  return {
    projectId: "project-a", ...(operation === "update_memory" ? { memoryId: "memory-1", expectedRevision: 3 } : {}),
    title: "Decision", body: "Evidence.", category: "decision", tags: Array.from({ length: 20 }, (_, index) => `tag-${index}`), legacyId: "legacy-1", sources,
  };
}
/** An object of `fields` fields in total, its leaves one level below the root. */
const flat = (fields: number) => Object.fromEntries(Array.from({ length: fields }, (_, index) => [`f${index}`, index]));
/** `levels` nested containers. */
const nested = (levels: number): unknown => levels <= 1 ? {} : { next: nested(levels - 1) };

it("fits a complete page of runtime histories without raising the default read ceiling", () => {
  const sampledAt = "2026-12-22T13:00:00.000Z";
  const max = Number.MAX_SAFE_INTEGER;
  const resources = {
    status: "available", currentRssBytes: max, peakRssBytes: max, cpuPercent: 100, processCount: max,
    sampledAt, sampleAgeSeconds: max, warningThresholdBytes: max,
    history: Array.from({ length: RUNTIME_METRICS_HISTORY_MAX }, () => ({ sampledAt, rssBytes: max })),
  };
  const page = runtimeResultOf("runtime.metrics", {
    items: Array.from({ length: RUNTIME_METRICS_MAX_LIMIT }, (_, index) => ({ registrationId: String(index).padStart(160, "r"), resources })),
    nextCursor: "c".repeat(512),
  });
  const bytes = Buffer.byteLength(JSON.stringify(page));
  expect(bytes).toBeGreaterThan(OPERATIONS_HTTP_LIMITS.responseBytes);
  expect(bytes).toBeLessThanOrEqual(operationsResponseLimit(OPERATIONS_HTTP_LIMITS, "runtime.metrics"));
});

describe("operations HTTP per-operation request allowances", () => {
  it("declares 256 KiB raw for knowledge.create_thread, the 11 content writes, the two project registration writes the two system requests that carry lists and the two Vault writes, and the attachment upload and manifest their own", () => {
    expect(writes).toHaveLength(11);
    expect(Object.keys(OPERATIONS_HTTP_LIMITS.operationBodyBytes).sort())
      .toEqual(["knowledge.create_thread", ...writes, ...Object.keys(attachmentBodies), ...projectRegistrationWrites, ...valueWrites, ...structureWrites, ...systemRequests, ...vaultWrites, "test_run.enqueue", "test_run.lookup_intent", "worker.report"].sort());
    for (const operation of ["knowledge.create_thread", ...writes, ...projectRegistrationWrites, ...systemRequests, ...vaultWrites]) {
      expect(OPERATIONS_HTTP_LIMITS.operationBodyBytes[operation], operation).toBe(256 * KIB);
    }
    for (const operation of ["test_run.enqueue", "test_run.lookup_intent"]) {
      expect(operationsBodyLimit(OPERATIONS_HTTP_LIMITS, "unix", operation)).toBe(64 * KIB);
    }
    for (const read of reads) expect(Object.prototype.hasOwnProperty.call(OPERATIONS_HTTP_LIMITS.operationBodyBytes, read), read).toBe(false);
    expect(Object.isFrozen(OPERATIONS_HTTP_LIMITS.operationBodyBytes)).toBe(true);
  });

  it("keeps the existing ceilings of every other operation and listener", () => {
    expect(OPERATIONS_HTTP_LIMITS.bodyBytes).toBe(64 * KIB);
    expect(OPERATIONS_HTTP_LIMITS.unixBodyBytes).toBe(16 * KIB);
    expect(OPERATIONS_HTTP_LIMITS.responseBytes).toBe(256 * KIB);
    expect(OPERATIONS_HTTP_LIMITS.deadlineMs).toBe(10_000);
    expect(OPERATIONS_HTTP_LIMITS.json).toEqual({ maxDepth: 8, maxFields: 128 });
    for (const operation of ["session.describe", "project.status", "project.list", "account.create", "role.grant", "vault.read", "vault.recover_key", ...userBackupOperationIds, ...backupOperationIds, ...reads,
      "knowledge.attachments", "knowledge.attachment", "knowledge.attachment_policy"]) {
      expect(operationsBodyLimit(OPERATIONS_HTTP_LIMITS, "api", operation), operation).toBe(64 * KIB);
      expect(operationsBodyLimit(OPERATIONS_HTTP_LIMITS, "unix", operation), operation).toBe(16 * KIB);
      expect(operationsJsonLimit(OPERATIONS_HTTP_LIMITS, operation), operation).toBe(OPERATIONS_HTTP_LIMITS.json);
    }
    for (const operation of ["knowledge.create_thread", ...writes]) {
      for (const listener of ["api", "unix", "worker"]) expect(operationsBodyLimit(OPERATIONS_HTTP_LIMITS, listener, operation), `${listener} ${operation}`).toBe(256 * KIB);
    }
    // The worker listener serves no project mutation, system or Vault operation, and keeps its default for these six.
    for (const operation of [...projectRegistrationWrites, ...systemRequests, ...vaultWrites]) {
      for (const listener of ["api", "unix"]) expect(operationsBodyLimit(OPERATIONS_HTTP_LIMITS, listener, operation), `${listener} ${operation}`).toBe(256 * KIB);
      expect(operationsBodyLimit(OPERATIONS_HTTP_LIMITS, "worker", operation), operation).toBe(64 * KIB);
    }
    // A report carries 512 KiB of logs, on the listener of the workers alone.
    expect(operationsBodyLimit(OPERATIONS_HTTP_LIMITS, "worker", "worker.report")).toBe(516 * KIB);
    expect(operationsBodyLimit(OPERATIONS_HTTP_LIMITS, "api", "worker.report")).toBe(64 * KIB);
    expect(operationsBodyLimit(OPERATIONS_HTTP_LIMITS, "unix", "worker.report")).toBe(16 * KIB);
    expect(operationsBodyLimit(OPERATIONS_HTTP_LIMITS, "worker", "worker.poll")).toBe(64 * KIB);
    // Inherited names are never allowances.
    for (const operation of ["toString", "__proto__", "constructor", "hasOwnProperty"]) {
      expect(operationsBodyLimit(OPERATIONS_HTTP_LIMITS, "api", operation)).toBe(64 * KIB);
      expect(operationsJsonLimit(OPERATIONS_HTTP_LIMITS, operation)).toBe(OPERATIONS_HTTP_LIMITS.json);
    }
  });

  it("widens the JSON shape to the content parser's own bounds for the task state write only", () => {
    expect(Object.keys(OPERATIONS_HTTP_LIMITS.operationJson).sort()).toEqual([...shaped, "knowledge.check_attachment_batch"].sort());
    for (const operation of shaped) {
      expect(operationsJsonLimit(OPERATIONS_HTTP_LIMITS, operation), operation).toEqual({ maxDepth: KNOWLEDGE_CONTENT_MAX_DEPTH, maxFields: KNOWLEDGE_CONTENT_MAX_NODES });
    }
    expect({ maxDepth: KNOWLEDGE_CONTENT_MAX_DEPTH, maxFields: KNOWLEDGE_CONTENT_MAX_NODES }).toEqual({ maxDepth: 8, maxFields: 4096 });
    // The thread write and the other content writes, the memory writes included, keep the default shape.
    for (const operation of ["knowledge.create_thread", ...writes.filter(each => !shaped.includes(each)), "knowledge.create_attachment"]) {
      expect(operationsJsonLimit(OPERATIONS_HTTP_LIMITS, operation), operation).toBe(OPERATIONS_HTTP_LIMITS.json);
    }
    // Never below the default in either dimension.
    const limits = { json: { maxDepth: 12, maxFields: 9000 }, operationJson: { "knowledge.update_task_state": { maxDepth: 8, maxFields: 4096 } } };
    expect(operationsJsonLimit(limits, "knowledge.update_task_state")).toEqual({ maxDepth: 12, maxFields: 9000 });
  });

  it("keeps the default shape for the memory writes: their largest valid input fits, one field over 128 is refused", () => {
    for (const operation of ["create_memory", "update_memory"] as const) {
      const input = largestMemory(operation);
      expect(() => parseKnowledgeContent(operation, input), operation).not.toThrow();
      const ceiling = operationsJsonLimit(OPERATIONS_HTTP_LIMITS, `knowledge.${operation}`);
      expect(ceiling, operation).toBe(OPERATIONS_HTTP_LIMITS.json);
      // 100 source fields and the top-level fields; on MCP the key, `arguments` and a 16-field envelope add 18.
      expect(fieldsOf(input), operation).toBe(operation === "update_memory" ? 109 : 107);
      expect(depthOf(input), operation).toBe(3);
      expect(parseStrictJson(JSON.stringify(input), ceiling)).toEqual(input);
      // No extra allowance: extra fields up to 128 still parse, one more is refused.
      const padded = (total: number) => JSON.stringify({ ...input, ...flat(total - fieldsOf(input)) });
      expect(() => parseStrictJson(padded(128), ceiling), operation).not.toThrow();
      expect(() => parseStrictJson(padded(129), ceiling), operation).toThrow();
    }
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
    for (const operation of ["knowledge.create_reply", "knowledge.create_memory", "knowledge.update_memory"]) {
      expect(() => parseStrictJson(text, operationsJsonLimit(OPERATIONS_HTTP_LIMITS, operation)), operation).toThrow();
    }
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

  describe("Knowledge attachments (D3-2c)", () => {
    it("takes the upload and manifest request ceilings from the shared contract, on API and unix alike", () => {
      expect(KNOWLEDGE_ATTACHMENT_UPLOAD_BYTES).toBe(14_100_000);
      expect(KNOWLEDGE_ATTACHMENT_BATCH_BYTES).toBe(4 * MIB);
      for (const [operation, bytes] of Object.entries(attachmentBodies)) {
        expect(OPERATIONS_HTTP_LIMITS.operationBodyBytes[operation], operation).toBe(bytes);
        for (const listener of ["api", "unix"]) expect(operationsBodyLimit(OPERATIONS_HTTP_LIMITS, listener, operation), `${listener} ${operation}`).toBe(bytes);
      }
      // The other attachment operations keep the listener defaults, unix's stricter one included.
      for (const name of knowledgeAttachmentNames.filter(each => !Object.prototype.hasOwnProperty.call(attachmentBodies, `knowledge.${each}`))) {
        expect(operationsBodyLimit(OPERATIONS_HTTP_LIMITS, "api", `knowledge.${name}`), name).toBe(64 * KIB);
        expect(operationsBodyLimit(OPERATIONS_HTTP_LIMITS, "unix", `knowledge.${name}`), name).toBe(16 * KIB);
      }
    });

    it("gives the manifest 50,016 object fields in 8 levels and every other attachment operation the default shape", () => {
      expect(operationsJsonLimit(OPERATIONS_HTTP_LIMITS, "knowledge.check_attachment_batch")).toEqual(batchShape);
      expect(batchShape.maxFields).toBe(KNOWLEDGE_ATTACHMENT_MANIFEST_FILES * 5 + 16);
      for (const name of knowledgeAttachmentNames.filter(each => each !== "check_attachment_batch")) {
        expect(operationsJsonLimit(OPERATIONS_HTTP_LIMITS, `knowledge.${name}`), name).toBe(OPERATIONS_HTTP_LIMITS.json);
      }
      const ceiling = operationsJsonLimit(OPERATIONS_HTTP_LIMITS, "knowledge.check_attachment_batch");
      expect(() => parseStrictJson(JSON.stringify(flat(50_016)), ceiling)).not.toThrow();
      expect(() => parseStrictJson(JSON.stringify(flat(50_017)), ceiling)).toThrow();
      expect(() => parseStrictJson(JSON.stringify(nested(8)), ceiling)).not.toThrow();
      expect(() => parseStrictJson(JSON.stringify(nested(9)), ceiling)).toThrow();
      expect(() => parseStrictJson('{"projectId":"a","projectId":"b"}', ceiling)).toThrow();
    });

    it("admits the largest valid manifest under its shape and refuses it under the default", () => {
      const sha256 = "a".repeat(64);
      const files = Array.from({ length: KNOWLEDGE_ATTACHMENT_MANIFEST_FILES }, (_, index) => ({
        filename: `e${index}.txt`, size: 1, sha256, mediaType: "text/plain", idempotencyKey: `k${index}` }));
      const input = {
        projectId: "project-a", recordKind: "task", recordId: "task-1", files,
        evidence: { setId: "set-1", taskId: "task-1", commit: "b".repeat(40), command: "pnpm check", result: "passed",
          executedAt: "2026-12-20T10:00:00.000Z", scope: "attachments" },
      };
      const text = JSON.stringify(input);
      expect(fieldsOf(input)).toBe(KNOWLEDGE_ATTACHMENT_MANIFEST_FILES * 5 + 12);
      expect(depthOf(input)).toBe(3);
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(KNOWLEDGE_ATTACHMENT_BATCH_BYTES);
      expect(() => parseKnowledgeAttachment("check_attachment_batch", input)).not.toThrow();
      expect(parseStrictJson(text, operationsJsonLimit(OPERATIONS_HTTP_LIMITS, "knowledge.check_attachment_batch"))).toEqual(input);
      expect(() => parseStrictJson(text, OPERATIONS_HTTP_LIMITS.json)).toThrow();
      // Another operation, the upload included, never borrows the manifest's shape.
      for (const operation of ["knowledge.create_attachment", "knowledge.attachments", "knowledge.update_task_state"]) {
        expect(() => parseStrictJson(text, operationsJsonLimit(OPERATIONS_HTTP_LIMITS, operation)), operation).toThrow();
      }
    });

    it("declares larger responses for the download, the listing, the manifest report, runtime metrics, test history, the schedules and one export of a user, the copies of the installation, and the log of a remote verification", () => {
      expect(Object.keys(OPERATIONS_HTTP_LIMITS.operationResponseBytes).sort()).toEqual([...Object.keys(attachmentResponses), "backup.overview", "remote_verification.get_logs", "runtime.metrics", "test_run.history_list", "user_backup.artifact", "user_backup.overview", ...valueReads].sort());
      expect(operationsResponseLimit(OPERATIONS_HTTP_LIMITS, "runtime.metrics")).toBe(MIB);
      expect(operationsResponseLimit(OPERATIONS_HTTP_LIMITS, "test_run.history_list")).toBe(MIB);
      expect(operationsResponseLimit(OPERATIONS_HTTP_LIMITS, "user_backup.overview")).toBe(MIB);
      expect(operationsResponseLimit(OPERATIONS_HTTP_LIMITS, "backup.overview")).toBe(512 * KIB);
      expect(operationsResponseLimit(OPERATIONS_HTTP_LIMITS, "remote_verification.get_logs")).toBe(REMOTE_LOGS_BYTES);
      // A file of 4 MiB and its envelope.
      expect(operationsResponseLimit(OPERATIONS_HTTP_LIMITS, "user_backup.artifact")).toBe(4 * MIB + 64 * KIB);
      expect(Object.isFrozen(OPERATIONS_HTTP_LIMITS.operationResponseBytes)).toBe(true);
      for (const [operation, bytes] of Object.entries(attachmentResponses)) {
        expect(OPERATIONS_HTTP_LIMITS.operationResponseBytes[operation], operation).toBe(bytes);
        expect(knowledgeAttachmentResponseBytes(operation.slice("knowledge.".length) as never), operation).toBe(bytes);
        expect(operationsResponseLimit(OPERATIONS_HTTP_LIMITS, operation), operation).toBe(bytes);
      }
      // Every other operation, the upload and the policy read included, and no named operation keep the default.
      for (const operation of [undefined, "session.describe", "project.status", "knowledge.create_attachment", "knowledge.attachment_policy",
        "knowledge.create_thread", ...writes, ...reads, "toString", "__proto__", "constructor", "hasOwnProperty"]) {
        expect(operationsResponseLimit(OPERATIONS_HTTP_LIMITS, operation), String(operation)).toBe(256 * KIB);
      }
    });

    it("lets a tighter fixture ceiling bound every operation and never lowers a declared allowance otherwise", () => {
      const tight = { ...OPERATIONS_HTTP_LIMITS, responseBytes: 32 };
      for (const operation of [...Object.keys(attachmentResponses), "runtime.metrics", "project.status", undefined]) {
        expect(operationsResponseLimit(tight, operation), String(operation)).toBe(32);
      }
      // A fixture tighter than one allowance but not the default: still the tighter of the two.
      const between = { ...OPERATIONS_HTTP_LIMITS, responseBytes: 100 * KIB };
      expect(operationsResponseLimit(between, "knowledge.attachments")).toBe(100 * KIB);
      // At or above the default a declared allowance stands, and is never below the ceiling.
      expect(operationsResponseLimit({ ...OPERATIONS_HTTP_LIMITS, responseBytes: 4 * MIB }, "knowledge.attachments")).toBe(4 * MIB);
      expect(operationsResponseLimit({ ...OPERATIONS_HTTP_LIMITS, responseBytes: 4 * MIB }, "knowledge.attachment")).toBe(14_100_000);
      expect(operationsResponseLimit({ ...OPERATIONS_HTTP_LIMITS, responseBytes: 4 * MIB }, "project.status")).toBe(4 * MIB);
      // An operation the map does not declare has the ceiling alone.
      expect(operationsResponseLimit({ responseBytes: 256 * KIB, operationResponseBytes: {} }, "knowledge.attachment")).toBe(256 * KIB);
    });
  });
});

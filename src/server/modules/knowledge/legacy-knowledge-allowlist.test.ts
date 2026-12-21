import { describe, expect, it, vi } from "vitest";
import { isLegacyKnowledgeOperation, knowledgeSchemas, legacyKnowledgeSchemas, type KnowledgeOperation } from "@/shared/contracts/knowledge";
import { knowledgeContentNames } from "@/shared/contracts/knowledge-content";
import { IdentityError, type AuthenticatedPrincipal } from "@/server/modules/identity";
import type { KnowledgeAttachmentService } from "./attachment-service";
import type { KnowledgeStore } from "./contracts";
import { KnowledgeError, KnowledgeService } from "./knowledge-service";

const LEGACY = ["archive_project", "restore_project", "link_runtime", "attachment_policy", "check_attachment_batch", "attachments", "attachment", "create_attachment"];
const RETIRED = ["create_thread", "project", "projects", ...knowledgeContentNames];
const actor = { principalId: "installation", principalKind: "installation", authenticationMethod: "installation_token" } as unknown as AuthenticatedPrincipal;

/** Any property read throws: a refusal that reaches a dependency fails the test. */
function untouchable<T>(name: string): T {
  return new Proxy({}, { get: (_target, key) => { throw new Error(`${name}.${String(key)} was touched`); } }) as T;
}

const projectId = "project-a";
const write = { projectId, idempotencyKey: "key", expectedRevision: 1 };
const record = { projectId, recordKind: "task", recordId: "task-a" };
const validInputs: Partial<Record<string, Record<string, unknown>>> = {
  archive_project: write, restore_project: write, link_runtime: { ...write, runtimeProjectId: null },
  attachment_policy: { projectId }, check_attachment_batch: { ...record, files: [{ filename: "a.txt", size: 1, sha256: "a".repeat(64) }] },
  attachments: record, attachment: { projectId, attachmentId: "file-a" },
  create_attachment: { ...record, idempotencyKey: "key", filename: "a.txt", mediaType: "text/plain", dataBase64: Buffer.from("a").toString("base64") },
  // Retired envelopes the full contract accepts: the refusal is the allowlist, not input validation.
  projects: {}, project: { projectId }, create_thread: { projectId, title: "T", body: "B", idempotencyKey: "key" },
  create_task: { projectId, title: "T", description: "D", idempotencyKey: "key" }, tasks: { projectId }, threads: { projectId },
};

describe("legacy Knowledge allowlist (D3-2b)", () => {
  it("names exactly the eight remaining operations and leaves the full contract unchanged", () => {
    expect(Object.keys(legacyKnowledgeSchemas)).toEqual(LEGACY);
    expect(Object.isFrozen(legacyKnowledgeSchemas)).toBe(true);
    for (const name of LEGACY) expect(legacyKnowledgeSchemas[name as keyof typeof legacyKnowledgeSchemas], name).toBe(knowledgeSchemas[name as KnowledgeOperation]);
    expect(RETIRED).toHaveLength(29);
    expect(Object.keys(knowledgeSchemas)).toHaveLength(37);
    expect(new Set([...RETIRED, ...LEGACY])).toEqual(new Set(Object.keys(knowledgeSchemas)));
    for (const [name, input] of Object.entries(validInputs)) expect(knowledgeSchemas[name as KnowledgeOperation].safeParse(input).success, name).toBe(true);
  });

  it("accepts only own names of the allowlist", () => {
    for (const name of LEGACY) expect(isLegacyKnowledgeOperation(name), name).toBe(true);
    for (const name of [...RETIRED, "__proto__", "constructor", "toString", "hasOwnProperty", "valueOf", "", "ARCHIVE_PROJECT", " attachments", "knowledge.attachments"]) {
      expect(isLegacyKnowledgeOperation(name), name).toBe(false);
    }
    for (const value of [undefined, null, 1, true, ["attachments"], { operation: "attachments" }, Symbol("attachments")]) expect(isLegacyKnowledgeOperation(value)).toBe(false);
  });

  it("keeps no direct content method beside the eight operations", () => {
    // Content runs through `runKnowledgeContent`; seeding suites use the test-only `LegacyKnowledgeContentService`.
    expect(Object.getOwnPropertyNames(KnowledgeService.prototype).sort()).toEqual(["archiveProject", "constructor", "context", "dispatch", "execute", "notify",
      "requireActiveProject", "requireAttachments", "restoreProject", "revision", "setProjectStatus", "setRuntimeLink"]);
    for (const name of ["createTask", "listThreads", "thread", "listReplies", "listTasks", "task", "relations", "history", "createThread", "createReply", "createTaskFromThread", "updateTask"]) {
      expect(name in KnowledgeService.prototype, name).toBe(false);
    }
  });

  it("refuses every retired or unknown operation before limits, parsing, authorization and storage", () => {
    const service = new KnowledgeService(untouchable<KnowledgeStore>("store"), untouchable("identity"),
      () => { throw new Error("clock touched"); }, () => { throw new Error("id touched"); }, () => { throw new Error("changed touched"); },
      untouchable<KnowledgeAttachmentService>("attachments"));
    const refused = (envelope: unknown) => {
      let failure: unknown;
      try { service.execute(envelope, actor); } catch (error) { failure = error; }
      return failure;
    };
    for (const operation of [...RETIRED, "__proto__", "constructor", "unknown"]) {
      for (const input of [validInputs[operation] ?? { projectId }, undefined, { projectId: "x".repeat(70_000) }]) {
        const failure = refused({ operation, input });
        expect(failure, operation).toBeInstanceOf(KnowledgeError);
        expect(failure, operation).toMatchObject({ code: "invalid_request", message: "Invalid knowledge operation." });
      }
    }
    // The envelope checks are unchanged.
    for (const envelope of [null, [], "attachments", { operation: "attachments", input: record, extra: true }, { input: record }]) {
      expect(refused(envelope)).toMatchObject({ code: "invalid_request" });
    }
  });

  it("dispatches each remaining operation and keeps its own limit and input checks", () => {
    const changed = vi.fn();
    const denied = new IdentityError("knowledge_forbidden", "denied");
    const identity = { authorizeKnowledge: vi.fn(() => { throw denied; }), describeIdentity: vi.fn(), authorizeKnowledgeRuntimeLink: vi.fn() };
    const attachments = {
      policy: vi.fn(() => "policy"), checkBatch: vi.fn(() => "checked"), list: vi.fn(() => "listed"),
      download: vi.fn(() => ({ attachment: { id: "file-a" }, disposition: "attachment", data: Buffer.from("a") })),
      upload: vi.fn(() => ({ value: { id: "file-b" }, replayed: false })),
    };
    const service = new KnowledgeService(untouchable<KnowledgeStore>("store"), identity as never, () => "2026-12-20T00:00:00.000Z", () => "id", changed,
      attachments as unknown as KnowledgeAttachmentService);
    const run = (operation: string) => service.execute({ operation, input: validInputs[operation] }, actor);
    expect(run("attachment_policy")).toBe("policy");
    expect(attachments.policy).toHaveBeenCalledWith(projectId, actor);
    expect(run("check_attachment_batch")).toBe("checked");
    expect(run("attachments")).toBe("listed");
    expect(run("attachment")).toEqual({ attachment: { id: "file-a" }, disposition: "attachment", dataBase64: Buffer.from("a").toString("base64") });
    expect(run("create_attachment")).toEqual({ value: { id: "file-b" }, replayed: false });
    expect(changed).toHaveBeenCalledWith(projectId);
    // Project lifecycle reaches its authorization first, which denies here before any store access.
    for (const operation of ["archive_project", "restore_project", "link_runtime"]) {
      identity.authorizeKnowledge.mockClear();
      expect(() => run(operation), operation).toThrow(denied);
      expect(identity.authorizeKnowledge).toHaveBeenCalledWith(actor, projectId, "knowledge:write", { allowArchived: true });
    }
    expect(() => service.execute({ operation: "attachment_policy", input: { projectId, extra: 1 } }, actor)).toThrow("Invalid knowledge input.");
    let oversized: unknown;
    try { service.execute({ operation: "attachment_policy", input: { projectId: "x".repeat(70_000) } }, actor); } catch (error) { oversized = error; }
    expect(oversized).toMatchObject({ code: "limit_exceeded" });
    expect(attachments.policy).toHaveBeenCalledTimes(1);
  });
});

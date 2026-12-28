import { describe, expect, it } from "vitest";
import { isKnowledgeContentWrite, knowledgeContentNames } from "@/shared/contracts/knowledge-content";
import { KNOWLEDGE_ATTACHMENT_MCP_TOOLS } from "./knowledge-attachment-mcp-tools";
import { KNOWLEDGE_CONTENT_MCP_TOOLS } from "./knowledge-content-mcp-tools";
import { OPERATIONS_HTTP_LIMITS } from "./operations-http";
import { isFullAuthorityTool, MCP_IDEMPOTENCY_ARGUMENT, OPERATIONS_MCP_TOOLS, operationsMcpCatalogue, type OperationsMcpToolDescriptor } from "./operations-mcp";
import { OPERATIONS_MCP_RESOURCE_TEMPLATES, PROJECTS_RESOURCE_URI, projectResourceTarget } from "./operations-mcp-resources";
import { PROJECT_MUTATION_MCP_TOOLS } from "./project-mcp-tools";

/**
 * D3-2b and D3-2c: the operations catalogue with the 26 Knowledge content
 * tools and the five attachment tools beside the existing
 * `knowledge_create_thread`. The descriptors come from
 * `knowledge-content-mcp-tools.ts` and `knowledge-attachment-mcp-tools.ts` and
 * are listed as built, the same frozen objects: the reserved key on writes
 * only and the one `M†` tool are theirs. D3-3b adds the six project and
 * registration mutations of `project-mcp-tools.ts`, none of them `M†`.
 * D3-3c adds `project_wait`, the bounded project wait, after `project_status`:
 * not `M†`, without the reserved key and without a resource view.
 *
 * The expected operation IDs, writes, tool names and the wait's input schema
 * below are written out by hand from dispositions sections 3.2, 3.8, 3.11 and 5.7 (rows 7.1 to 7.12,
 * 7.15 to 7.29 and 7.33 to 7.37). They are not derived from the contract, the descriptors,
 * the catalogue or any other module, so this file imports no operations
 * module or its test support and each comparison sets two independent
 * declarations side by side.
 */
const CONTENT_IDS: readonly string[] = [
  "knowledge.approve_memory",
  "knowledge.archive_memory",
  "knowledge.check_context_export",
  "knowledge.create_memory",
  "knowledge.create_reply",
  "knowledge.create_task",
  "knowledge.export_context",
  "knowledge.history",
  "knowledge.memories",
  "knowledge.memory",
  "knowledge.relations",
  "knowledge.replies",
  "knowledge.reply",
  "knowledge.restore_memory",
  "knowledge.search",
  "knowledge.supersede_memory",
  "knowledge.task",
  "knowledge.task_context",
  "knowledge.task_from_thread",
  "knowledge.task_state",
  "knowledge.tasks",
  "knowledge.thread",
  "knowledge.threads",
  "knowledge.update_memory",
  "knowledge.update_task",
  "knowledge.update_task_state",
];
const ATTACHMENT_IDS: readonly string[] = [
  "knowledge.attachment",
  "knowledge.attachment_policy",
  "knowledge.attachments",
  "knowledge.check_attachment_batch",
  "knowledge.create_attachment",
];
/** All 32 mounted Knowledge operation IDs in UTF-16 code unit order. */
const KNOWLEDGE_IDS: readonly string[] = [
  "knowledge.approve_memory",
  "knowledge.archive_memory",
  "knowledge.attachment",
  "knowledge.attachment_policy",
  "knowledge.attachments",
  "knowledge.check_attachment_batch",
  "knowledge.check_context_export",
  "knowledge.create_attachment",
  "knowledge.create_memory",
  "knowledge.create_reply",
  "knowledge.create_task",
  "knowledge.create_thread",
  "knowledge.export_context",
  "knowledge.history",
  "knowledge.memories",
  "knowledge.memory",
  "knowledge.relations",
  "knowledge.replies",
  "knowledge.reply",
  "knowledge.restore_memory",
  "knowledge.search",
  "knowledge.supersede_memory",
  "knowledge.task",
  "knowledge.task_context",
  "knowledge.task_from_thread",
  "knowledge.task_state",
  "knowledge.tasks",
  "knowledge.thread",
  "knowledge.threads",
  "knowledge.update_memory",
  "knowledge.update_task",
  "knowledge.update_task_state",
];
/** All 32 Knowledge MCP tool names in the catalogue's order (by operation ID). */
const KNOWLEDGE_TOOL_NAMES: readonly string[] = [
  "knowledge_approve_memory",
  "knowledge_archive_memory",
  "knowledge_attachment",
  "knowledge_attachment_policy",
  "knowledge_attachments",
  "knowledge_check_attachment_batch",
  "knowledge_check_context_export",
  "knowledge_create_attachment",
  "knowledge_create_memory",
  "knowledge_create_reply",
  "knowledge_create_task",
  "knowledge_create_thread",
  "knowledge_export_context",
  "knowledge_history",
  "knowledge_memories",
  "knowledge_memory",
  "knowledge_relations",
  "knowledge_replies",
  "knowledge_reply",
  "knowledge_restore_memory",
  "knowledge_search",
  "knowledge_supersede_memory",
  "knowledge_task",
  "knowledge_task_context",
  "knowledge_task_from_thread",
  "knowledge_task_state",
  "knowledge_tasks",
  "knowledge_thread",
  "knowledge_threads",
  "knowledge_update_memory",
  "knowledge_update_task",
  "knowledge_update_task_state",
];
/** The eleven retained content writes (dispositions 3.8: "mutation"); the other 15 content operations are reads. */
const CONTENT_WRITES: readonly string[] = [
  "knowledge.approve_memory",
  "knowledge.archive_memory",
  "knowledge.create_memory",
  "knowledge.create_reply",
  "knowledge.create_task",
  "knowledge.restore_memory",
  "knowledge.supersede_memory",
  "knowledge.task_from_thread",
  "knowledge.update_memory",
  "knowledge.update_task",
  "knowledge.update_task_state",
];
/** The one retained attachment write: the upload. The other four attachment operations are reads. */
const ATTACHMENT_WRITES: readonly string[] = ["knowledge.create_attachment"];
/** The one Knowledge operation listed for full authority only. */
const FULL_AUTHORITY_ONLY: readonly string[] = ["knowledge.approve_memory"];
/** The six project and registration mutations (dispositions 3.2), in UTF-16 code unit order, and their tool names. */
const PROJECT_MUTATION_IDS: readonly string[] = [
  "project.archive",
  "project.create",
  "project.restore",
  "registration.attach",
  "registration.detach",
  "registration.move",
];
const PROJECT_MUTATION_TOOL_NAMES: readonly string[] = [
  "project_archive",
  "project_create",
  "project_restore",
  "registration_attach",
  "registration_detach",
  "registration_move",
];
/** The required input fields of each project mutation (authorization contract, D3-3a table). */
const PROJECT_MUTATION_REQUIRED: Readonly<Record<string, readonly string[]>> = {
  "project.archive": ["projectId", "expectedRevision"],
  "project.create": ["name"],
  "project.restore": ["projectId", "expectedRevision"],
  "registration.attach": ["projectId", "name", "repositoryPath"],
  "registration.detach": ["registrationId", "expectedMappingVersion"],
  "registration.move": ["registrationId", "expectedMappingVersion", "destinationProjectId"],
};
/** Every `M†` operation of the catalogue (dispositions 3.8 and 3.11: `agents: false`), in UTF-16 code unit order. */
const ALL_FULL_AUTHORITY_ONLY: readonly string[] = [
  "account.create",
  "account.disable",
  "account.enroll",
  "account.get",
  "account.list",
  "account.recover",
  "account.token_issue",
  "account.token_revoke",
  "admin_role.grant",
  "admin_role.revoke",
  "knowledge.approve_memory",
  "role.grant",
  "role.list",
  "role.revoke",
  "vault.recover_key",
  "worker.register",
];
/** The contract's project and registration ID grammar, written out. */
const ID_PATTERN = "^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$";
/**
 * The exact advertised input of `project_wait` (authorization contract, Waits): a strict object of `projectId` in the ID
 * grammar, an opaque `cursor` of 1 to 128 UTF-16 code units of well-formed text without C0, DEL or C1 controls, and an
 * optional integer `timeoutMs` from 1 to 20000 with no advertised default. No reserved key, no `$schema`, no `$defs`.
 */
const PROJECT_WAIT_INPUT_SCHEMA = {
  type: "object",
  properties: {
    projectId: { type: "string", pattern: ID_PATTERN },
    cursor: { type: "string", minLength: 1, maxLength: 128, pattern: String.raw`^(?:[^\u0000-\u001f\u007f-\u009f\uD800-\uDFFF]|[\uD800-\uDBFF][\uDC00-\uDFFF])+$` },
    timeoutMs: { type: "integer", minimum: 1, maximum: 20000 },
  },
  required: ["projectId", "cursor"],
  additionalProperties: false,
} as const;
/** The project family's tools in the catalogue's order: `project_wait` sorts after `project_status`, before `project_worktrees`. */
const PROJECT_TOOL_NAMES: readonly string[] = [
  "project_archive",
  "project_create",
  "project_list",
  "project_restore",
  "project_status",
  "project_wait",
  "project_worktrees",
];

const KNOWLEDGE_BUILT_TOOLS: readonly OperationsMcpToolDescriptor[] = [...KNOWLEDGE_CONTENT_MCP_TOOLS, ...KNOWLEDGE_ATTACHMENT_MCP_TOOLS];
const byCodeUnits = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const toolOf = (operation: string) => {
  const tool = OPERATIONS_MCP_TOOLS.find(each => each.operation === operation);
  if (!tool) throw new Error(`no tool for ${operation}`);
  return tool;
};
const listing = (fullAuthority: boolean) => operationsMcpCatalogue(fullAuthority).map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));

describe("operations MCP catalogue with the Knowledge content and attachment tools", () => {
  it("lists each of the 26 content tools, the five attachment tools and the thread write once, sorted by operation ID, without project export or import", () => {
    // The handwritten lists hold together before production is compared with them.
    expect(CONTENT_IDS).toHaveLength(26);
    expect(ATTACHMENT_IDS).toHaveLength(5);
    expect(KNOWLEDGE_IDS).toHaveLength(32);
    expect(KNOWLEDGE_TOOL_NAMES).toHaveLength(32);
    expect([...KNOWLEDGE_IDS].sort(byCodeUnits)).toEqual([...CONTENT_IDS, "knowledge.create_thread", ...ATTACHMENT_IDS].sort(byCodeUnits));
    // The contract's 26 names and the two descriptor modules agree with the handwritten IDs.
    expect(knowledgeContentNames.map(name => `knowledge.${name}`).sort(byCodeUnits)).toEqual([...CONTENT_IDS]);
    expect(KNOWLEDGE_CONTENT_MCP_TOOLS.map(tool => tool.operation).sort(byCodeUnits)).toEqual([...CONTENT_IDS]);
    expect(KNOWLEDGE_ATTACHMENT_MCP_TOOLS.map(tool => tool.operation)).toEqual([...ATTACHMENT_IDS]);
    expect(KNOWLEDGE_ATTACHMENT_MCP_TOOLS.map(tool => tool.name)).toEqual(["knowledge_attachment", "knowledge_attachment_policy", "knowledge_attachments", "knowledge_check_attachment_batch", "knowledge_create_attachment"]);
    const operations = OPERATIONS_MCP_TOOLS.map(tool => tool.operation);
    expect([...operations].sort(byCodeUnits)).toEqual(operations);
    expect(new Set(operations).size).toBe(operations.length);
    expect(new Set(OPERATIONS_MCP_TOOLS.map(tool => tool.name)).size).toBe(OPERATIONS_MCP_TOOLS.length);
    // Exactly the 32 handwritten Knowledge operations, under exactly the 32 handwritten tool names.
    const knowledge = OPERATIONS_MCP_TOOLS.filter(tool => tool.operation.startsWith("knowledge."));
    expect(knowledge.map(tool => tool.operation)).toEqual([...KNOWLEDGE_IDS]);
    expect(knowledge.map(tool => tool.name)).toEqual([...KNOWLEDGE_TOOL_NAMES]);
    expect(OPERATIONS_MCP_TOOLS.filter(tool => tool.name.startsWith("knowledge_")).map(tool => tool.name)).toEqual([...KNOWLEDGE_TOOL_NAMES]);
    expect(operations.filter(operation => /attachment/.test(operation))).toEqual([...ATTACHMENT_IDS]);
    expect(operations.filter(operation => /project_export|project_import/.test(operation))).toEqual([]);
    // The existing thread write keeps its own descriptor.
    expect(toolOf("knowledge.create_thread").name).toBe("knowledge_create_thread");
    expect(Object.isFrozen(OPERATIONS_MCP_TOOLS)).toBe(true);
    for (const tool of OPERATIONS_MCP_TOOLS) expect(Object.isFrozen(tool) && Object.isFrozen(tool.inputSchema) && Object.isFrozen(tool.inputSchema.properties), tool.name).toBe(true);
    // The content and attachment descriptors are the built ones, not copies, so their deep freeze holds in the catalogue.
    for (const tool of KNOWLEDGE_BUILT_TOOLS) expect(toolOf(tool.operation), tool.name).toBe(tool);
    const unfrozen: string[] = [];
    const visit = (value: unknown, path: string) => {
      if (typeof value !== "object" || value === null) return;
      if (!Object.isFrozen(value)) unfrozen.push(path);
      for (const [key, each] of Object.entries(value)) visit(each, `${path}.${key}`);
    };
    for (const tool of KNOWLEDGE_BUILT_TOOLS) visit(toolOf(tool.operation), tool.name);
    expect(unfrozen).toEqual([]);
  });

  it("lists 137 tools for full authority and 121 otherwise", () => {
    expect(OPERATIONS_MCP_TOOLS).toHaveLength(137);
    expect(operationsMcpCatalogue(true)).toHaveLength(137);
    expect(operationsMcpCatalogue(false)).toHaveLength(121);
    // Every other caller sees exactly the catalogue without the 16 handwritten M† operations, in the same order.
    expect(ALL_FULL_AUTHORITY_ONLY).toHaveLength(16);
    expect(OPERATIONS_MCP_TOOLS.filter(isFullAuthorityTool).map(tool => tool.operation)).toEqual([...ALL_FULL_AUTHORITY_ONLY]);
    expect(operationsMcpCatalogue(false).map(tool => tool.operation))
      .toEqual(OPERATIONS_MCP_TOOLS.map(tool => tool.operation).filter(id => !ALL_FULL_AUTHORITY_ONLY.includes(id)));
    expect(operationsMcpCatalogue(true)).toEqual([...OPERATIONS_MCP_TOOLS]);
  });

  it("advertises the reserved key on every content write as on the thread write, and on no read", () => {
    const key = toolOf("knowledge.create_thread").inputSchema.properties[MCP_IDEMPOTENCY_ARGUMENT];
    expect(key).toBeDefined();
    expect(CONTENT_WRITES).toHaveLength(11);
    expect(CONTENT_WRITES.every(id => CONTENT_IDS.includes(id))).toBe(true);
    // The contract's write rule agrees with the handwritten writes.
    expect(knowledgeContentNames.filter(name => isKnowledgeContentWrite(name)).map(name => `knowledge.${name}`).sort(byCodeUnits)).toEqual([...CONTENT_WRITES]);
    const keyed: string[] = [];
    for (const id of CONTENT_IDS) {
      const schema = toolOf(id).inputSchema;
      expect(schema.type, id).toBe("object");
      expect(schema.additionalProperties, id).toBe(false);
      expect(schema.required ?? [], id).not.toContain(MCP_IDEMPOTENCY_ARGUMENT);
      if (Object.prototype.hasOwnProperty.call(schema.properties, MCP_IDEMPOTENCY_ARGUMENT)) {
        expect(schema.properties[MCP_IDEMPOTENCY_ARGUMENT], id).toEqual(key);
        keyed.push(id);
      }
    }
    expect(keyed).toEqual([...CONTENT_WRITES]);
  });

  it("advertises the reserved key on the upload alone among the attachment tools, as on the thread write", () => {
    const key = toolOf("knowledge.create_thread").inputSchema.properties[MCP_IDEMPOTENCY_ARGUMENT];
    expect(key).toBeDefined();
    const keyed: string[] = [];
    for (const id of ATTACHMENT_IDS) {
      const schema = toolOf(id).inputSchema;
      expect(schema.type, id).toBe("object");
      expect(schema.additionalProperties, id).toBe(false);
      expect(schema.required ?? [], id).not.toContain(MCP_IDEMPOTENCY_ARGUMENT);
      if (Object.prototype.hasOwnProperty.call(schema.properties, MCP_IDEMPOTENCY_ARGUMENT)) {
        expect(schema.properties[MCP_IDEMPOTENCY_ARGUMENT], id).toEqual(key);
        keyed.push(id);
      }
    }
    expect(keyed).toEqual([...ATTACHMENT_WRITES]);
  });

  it("lists knowledge_approve_memory for full authority only, the one M† Knowledge tool", () => {
    const knowledge = OPERATIONS_MCP_TOOLS.filter(tool => tool.operation.startsWith("knowledge."));
    expect(knowledge.filter(isFullAuthorityTool).map(tool => tool.operation)).toEqual([...FULL_AUTHORITY_ONLY]);
    // The descriptors agree with the catalogue's rule.
    expect(KNOWLEDGE_BUILT_TOOLS.filter(tool => (tool as { fullAuthorityOnly?: unknown }).fullAuthorityOnly === true).map(tool => tool.operation)).toEqual([...FULL_AUTHORITY_ONLY]);
    const knowledgeNames = (fullAuthority: boolean) => operationsMcpCatalogue(fullAuthority).map(tool => tool.name).filter(name => name.startsWith("knowledge_"));
    // Full authority sees all 32 Knowledge tools; any other caller sees the 31 without knowledge_approve_memory, attachment tools included.
    expect(knowledgeNames(true)).toEqual([...KNOWLEDGE_TOOL_NAMES]);
    expect(knowledgeNames(false)).toEqual(KNOWLEDGE_TOOL_NAMES.filter(name => name !== "knowledge_approve_memory"));
    expect(knowledgeNames(false)).toHaveLength(31);
  });

  it("keeps each catalogue listing, with its JSON-RPC envelope, within the 256 KiB response ceiling", () => {
    for (const fullAuthority of [true, false]) {
      const answer = { jsonrpc: "2.0", id: "x".repeat(128), result: { tools: listing(fullAuthority) } };
      expect(Buffer.byteLength(JSON.stringify(answer)), String(fullAuthority)).toBeLessThanOrEqual(OPERATIONS_HTTP_LIMITS.responseBytes);
    }
  });
});

describe("operations MCP catalogue with the project and registration mutations (D3-3b)", () => {
  it("lists each of the six once under its underscore name, as built, sorted with the rest and deeply frozen", () => {
    expect(PROJECT_MUTATION_IDS).toHaveLength(6);
    expect(PROJECT_MUTATION_IDS.map(id => id.replace(".", "_"))).toEqual([...PROJECT_MUTATION_TOOL_NAMES]);
    expect(PROJECT_MUTATION_MCP_TOOLS.map(tool => tool.operation)).toEqual([...PROJECT_MUTATION_IDS]);
    expect(PROJECT_MUTATION_MCP_TOOLS.map(tool => tool.name)).toEqual([...PROJECT_MUTATION_TOOL_NAMES]);
    const mutations = OPERATIONS_MCP_TOOLS.filter(tool => PROJECT_MUTATION_IDS.includes(tool.operation));
    expect(mutations.map(tool => tool.operation)).toEqual([...PROJECT_MUTATION_IDS]);
    expect(OPERATIONS_MCP_TOOLS.filter(tool => tool.operation.startsWith("registration.")).map(tool => tool.name))
      .toEqual(PROJECT_MUTATION_TOOL_NAMES.filter(name => name.startsWith("registration_")));
    // The project family on MCP: the three reads and the one wait (D3-3c) beside the three project mutations; no legacy link,
    // legacy archive or restore, and no wait_for_status_change.
    expect(OPERATIONS_MCP_TOOLS.filter(tool => tool.operation.startsWith("project.")).map(tool => tool.operation))
      .toEqual(["project.archive", "project.create", "project.list", "project.restore", "project.status", "project.wait", "project.worktrees"]);
    expect(OPERATIONS_MCP_TOOLS.filter(tool => /link_runtime|archive_project|restore_project/.test(tool.name))).toEqual([]);
    expect(OPERATIONS_MCP_TOOLS.filter(tool => /wait/.test(tool.name) || /wait/.test(tool.operation)).map(tool => [tool.name, tool.operation]))
      .toEqual([["project_wait", "project.wait"], ["test_run_wait", "test_run.wait"]]);
    for (const tool of PROJECT_MUTATION_MCP_TOOLS) expect(toolOf(tool.operation), tool.name).toBe(tool);
    const unfrozen: string[] = [];
    const visit = (value: unknown, path: string) => {
      if (typeof value !== "object" || value === null) return;
      if (!Object.isFrozen(value)) unfrozen.push(path);
      for (const [key, each] of Object.entries(value)) visit(each, `${path}.${key}`);
    };
    for (const tool of PROJECT_MUTATION_MCP_TOOLS) visit(toolOf(tool.operation), tool.name);
    expect(unfrozen).toEqual([]);
  });

  it("lists all six for every caller: none is M†, so an agent sees the same descriptors as full authority", () => {
    for (const id of PROJECT_MUTATION_IDS) expect(isFullAuthorityTool(toolOf(id)), id).toBe(false);
    const names = (fullAuthority: boolean) => operationsMcpCatalogue(fullAuthority).filter(tool => PROJECT_MUTATION_IDS.includes(tool.operation));
    expect(names(false).map(tool => tool.name)).toEqual([...PROJECT_MUTATION_TOOL_NAMES]);
    expect(names(false)).toEqual(names(true));
  });

  it("advertises a strict object with the contract's required fields and the reserved key, optional, on each of the six", () => {
    const key = toolOf("knowledge.create_thread").inputSchema.properties[MCP_IDEMPOTENCY_ARGUMENT];
    expect(key).toBeDefined();
    for (const id of PROJECT_MUTATION_IDS) {
      const schema = toolOf(id).inputSchema as OperationsMcpToolDescriptor["inputSchema"] & Record<string, unknown>;
      expect(schema.type, id).toBe("object");
      expect(schema.additionalProperties, id).toBe(false);
      expect(schema.$schema, id).toBeUndefined();
      expect(schema.$defs, id).toBeUndefined();
      expect(schema.properties[MCP_IDEMPOTENCY_ARGUMENT], id).toEqual(key);
      expect([...(schema.required ?? [])].sort(byCodeUnits), id).toEqual([...PROJECT_MUTATION_REQUIRED[id]].sort(byCodeUnits));
      expect(Object.keys(schema.properties).filter(name => name !== MCP_IDEMPOTENCY_ARGUMENT).sort(byCodeUnits), id)
        .toEqual(expect.arrayContaining([...PROJECT_MUTATION_REQUIRED[id]]));
    }
    // The ID-bearing fields carry the contract's exact grammar; the versions are positive integers.
    const property = (id: string, name: string) => toolOf(id).inputSchema.properties[name] as Record<string, unknown>;
    for (const [id, name] of [["project.archive", "projectId"], ["project.restore", "projectId"], ["registration.attach", "projectId"],
      ["registration.detach", "registrationId"], ["registration.move", "registrationId"], ["registration.move", "destinationProjectId"]] as const) {
      expect(property(id, name), `${id} ${name}`).toMatchObject({ type: "string", pattern: ID_PATTERN });
    }
    for (const [id, name] of [["project.archive", "expectedRevision"], ["project.restore", "expectedRevision"],
      ["registration.detach", "expectedMappingVersion"], ["registration.move", "expectedMappingVersion"]] as const) {
      expect(property(id, name), `${id} ${name}`).toMatchObject({ type: "integer", exclusiveMinimum: 0, maximum: Number.MAX_SAFE_INTEGER });
    }
    // Exactly the contract's fields: the optional registration settings, nothing else.
    expect(Object.keys(toolOf("project.create").inputSchema.properties).sort(byCodeUnits)).toEqual([MCP_IDEMPOTENCY_ARGUMENT, "name", "registration"].sort(byCodeUnits));
    expect(Object.keys(toolOf("registration.attach").inputSchema.properties).sort(byCodeUnits))
      .toEqual([MCP_IDEMPOTENCY_ARGUMENT, "godotWeb", "launchPreset", "name", "port", "projectId", "repositoryPath"].sort(byCodeUnits));
    const registration = property("project.create", "registration");
    expect(registration).toMatchObject({ type: "object", additionalProperties: false, required: ["repositoryPath"] });
    expect(Object.keys(registration.properties as object).sort(byCodeUnits)).toEqual(["godotWeb", "launchPreset", "port", "repositoryPath"]);
    expect(property("registration.attach", "port")).toMatchObject({ type: "integer", minimum: 1024, maximum: 65535 });
    expect(property("registration.attach", "launchPreset")).toMatchObject({ type: "string", enum: ["auto", "node", "django", "none", "godot-web"], default: "auto" });
  });

  it("advertises project_status's optional afterRegistrationId as a registration ID or null, for both compact and detail reads", () => {
    const schema = toolOf("project.status").inputSchema;
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toEqual(["projectId"]);
    expect(Object.keys(schema.properties).sort(byCodeUnits)).toEqual(["afterRegistrationId", "compact", "projectId"]);
    expect(schema.properties.compact).toEqual({ type: "boolean" });
    expect(schema.properties.afterRegistrationId).toEqual({ anyOf: [{ type: "string", pattern: ID_PATTERN }, { type: "null" }] });
    // A read, not a write: no reserved key.
    expect(Object.prototype.hasOwnProperty.call(schema.properties, MCP_IDEMPOTENCY_ARGUMENT)).toBe(false);
    expect(toolOf("project.status").description).toMatch(/afterRegistrationId/);
  });

  it("advertises project_worktrees by project or by registration, with insights and the continuation of one listing", () => {
    const { description, inputSchema: schema } = toolOf("project.worktrees");
    expect(schema.additionalProperties).toBe(false);
    // Exactly one of the two IDs: the operation's own parse decides it, so neither is required here.
    expect(schema).not.toHaveProperty("required");
    expect(schema.properties).toEqual({
      projectId: { type: "string", pattern: ID_PATTERN }, registrationId: { type: "string", pattern: ID_PATTERN }, insights: { type: "boolean" },
      afterWorktreePath: { type: "string", pattern: "^/", maxLength: 2048 },
    });
    expect(description).toMatch(/exactly one of projectId and registrationId/);
    expect(description).toMatch(/afterWorktreePath/);
  });
});

describe("operations MCP catalogue with the list of remote requests", () => {
  it("lists it for every caller as a read with its filters, between the output and the submission", () => {
    for (const fullAuthority of [true, false]) {
      expect(operationsMcpCatalogue(fullAuthority).map(tool => tool.name).filter(name => name.startsWith("remote_verification_")), String(fullAuthority))
        .toEqual(["remote_verification_cancel", "remote_verification_get", "remote_verification_get_logs", "remote_verification_list", "remote_verification_submit"]);
    }
    const schema = toolOf("remote_verification.list").inputSchema;
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toEqual(["projectId"]);
    // No filter by a submitter: `mine` is decided by the credential.
    expect(Object.keys(schema.properties).sort(byCodeUnits)).toEqual(["cursor", "mine", "projectId", "succeeded", "workerId"]);
    expect(schema.properties).toMatchObject({ mine: { type: "boolean" }, succeeded: { type: "boolean" }, cursor: { type: "string" }, workerId: { type: "string" } });
  });

  it("sends an uncertain submission to the list and never to a second submission", () => {
    const description = (id: string) => toolOf(`remote_verification.${id}`).description;
    expect(description("submit")).toMatch(/inspect_first, previous_attempt_outcome_unknown included/);
    expect(description("submit")).toMatch(/do not submit again: find the request with remote_verification_list\. A new idempotencyKey starts a new request\./);
    // What the list cannot say: who is meant by "mine" without accounts, that an empty page is final, and that an old success still holds.
    expect(description("list")).toMatch(/in open and token mode every caller shares one identity/);
    expect(description("list")).toMatch(/No match while the submit may still be running proves nothing: list again\./);
    expect(description("list")).toMatch(/does not prove that its setup works now/);
    // The success filter looks at a window, so its empty answer must not read as "there never was one".
    expect(description("list")).toMatch(/only the next 200 newest requests matching project, worker and mine after the cursor/);
    expect(description("list")).toMatch(/under an active worker's current generation: finding none says nothing about older ones/);
    expect(description("list")).toMatch(/Without succeeded, paging reaches the whole history\./);
    expect(description("cancel")).toMatch(/intent is saved for delivery, not that the run stopped/);
    expect(description("cancel")).not.toMatch(/stops when its worker/);
  });
});

describe("operations MCP catalogue with project_wait (D3-3c)", () => {
  it("lists project_wait once, right after project_status, for every caller: not M†, the same descriptor for full authority and an agent", () => {
    expect(PROJECT_TOOL_NAMES).toHaveLength(7);
    expect(PROJECT_TOOL_NAMES.filter(name => !PROJECT_MUTATION_TOOL_NAMES.includes(name))).toEqual(["project_list", "project_status", "project_wait", "project_worktrees"]);
    for (const fullAuthority of [true, false]) {
      const names = operationsMcpCatalogue(fullAuthority).map(tool => tool.name);
      expect(names.filter(name => name.startsWith("project_")), String(fullAuthority)).toEqual([...PROJECT_TOOL_NAMES]);
      expect(names.filter(name => name === "project_wait"), String(fullAuthority)).toHaveLength(1);
      expect(names.indexOf("project_wait"), String(fullAuthority)).toBe(names.indexOf("project_status") + 1);
      expect(names.indexOf("project_worktrees"), String(fullAuthority)).toBe(names.indexOf("project_wait") + 1);
    }
    const wait = toolOf("project.wait");
    expect(wait.name).toBe("project_wait");
    expect(isFullAuthorityTool(wait)).toBe(false);
    expect(operationsMcpCatalogue(false).find(tool => tool.operation === "project.wait")).toBe(wait);
    expect(OPERATIONS_MCP_TOOLS.filter(tool => tool.name === "project_wait")).toEqual([wait]);
  });

  it("advertises exactly the contract's strict input, without the reserved key, deeply frozen", () => {
    const wait = toolOf("project.wait");
    const schema = wait.inputSchema as OperationsMcpToolDescriptor["inputSchema"] & Record<string, unknown>;
    expect(schema).toEqual(PROJECT_WAIT_INPUT_SCHEMA);
    expect(schema.$schema).toBeUndefined();
    expect(schema.$defs).toBeUndefined();
    expect(schema.additionalProperties).toBe(false);
    // A wait changes nothing: no idempotencyKey, neither advertised nor required, unlike the thread write.
    expect(toolOf("knowledge.create_thread").inputSchema.properties[MCP_IDEMPOTENCY_ARGUMENT]).toBeDefined();
    expect(Object.prototype.hasOwnProperty.call(schema.properties, MCP_IDEMPOTENCY_ARGUMENT)).toBe(false);
    expect(schema.required ?? []).not.toContain(MCP_IDEMPOTENCY_ARGUMENT);
    // No advertised default: the operation's parse applies the 10 second default.
    expect(JSON.stringify(schema)).not.toContain("default");
    const unfrozen: string[] = [];
    const visit = (value: unknown, path: string) => {
      if (typeof value !== "object" || value === null) return;
      if (!Object.isFrozen(value)) unfrozen.push(path);
      for (const [key, each] of Object.entries(value)) visit(each, `${path}.${key}`);
    };
    visit(wait, wait.name);
    expect(unfrozen).toEqual([]);
    expect(wait.description).toMatch(/project_status/);
    expect(wait.description).toMatch(/project:read/);
    expect(wait.description).toMatch(/No idempotencyKey/);
  });

  it("has no resource view: the templates stay the status and worktrees views, and a wait URI names no target", () => {
    expect(OPERATIONS_MCP_RESOURCE_TEMPLATES.map(template => [template.name, template.uriTemplate])).toEqual([
      ["project-status", `${PROJECTS_RESOURCE_URI}/{projectId}/status`],
      ["project-worktrees", `${PROJECTS_RESOURCE_URI}/{projectId}/worktrees`],
    ]);
    expect(JSON.stringify(OPERATIONS_MCP_RESOURCE_TEMPLATES)).not.toMatch(/wait/);
    expect(projectResourceTarget(`${PROJECTS_RESOURCE_URI}/project-a/wait`)).toBeNull();
    expect(projectResourceTarget(`${PROJECTS_RESOURCE_URI}/project-a/status`)).toEqual({ operation: "project.status", input: { projectId: "project-a" } });
  });
});

describe("claim and lifecycle tools", () => {
  it.each([true, false])("advertises only the eight ordinary operations with fullAuthority=%s", full => {
    const tools = operationsMcpCatalogue(full).filter(tool => /^(claim|runtime)\./.test(tool.operation));
    expect(tools.map(tool => tool.name)).toEqual(["claim_acquire", "claim_release", "claim_renew",
      "runtime_metrics", "runtime_restart", "runtime_start", "runtime_stop", "runtime_switch"]);
    for (const { name, operation, inputSchema } of tools) {
      expect(name).toBe(operation.replace(".", "_"));
      expect(inputSchema.additionalProperties).toBe(false);
      expect(Object.hasOwn(inputSchema.properties, MCP_IDEMPOTENCY_ARGUMENT)).toBe(name !== "runtime_metrics");
      expect(inputSchema.required ?? []).not.toContain(MCP_IDEMPOTENCY_ARGUMENT);
      for (const field of ["force", "owner", "reservationId", "start", "token"]) expect(inputSchema.properties).not.toHaveProperty(field);
    }
    for (const id of ["claim.acquire", "runtime.start", "runtime.switch"]) {
      expect(toolOf(id).inputSchema.required).toEqual(["registrationId", "worktreePath"]);
    }
  });
});

describe("configuration tools", () => {
  it.each([true, false])("advertises separate structure, literals and preset discovery with fullAuthority=%s", full => {
    const tools = operationsMcpCatalogue(full).filter(tool => /^(config|profile|preset|test_profile|test_preset)\./.test(tool.operation));
    expect(tools.map(tool => tool.name)).toEqual([
      "config_environment_structure_set", "config_environment_values_read", "config_environment_values_set", "config_read", "config_tls_set",
      "preset_timeout_set", "profile_delete", "profile_list", "profile_select", "profile_structure_save", "profile_values_read",
      "profile_values_set", "test_preset_assign_profile", "test_preset_list", "test_profile_delete", "test_profile_list",
      "test_profile_structure_save", "test_profile_values_read", "test_profile_values_set",
    ]);
    for (const { name, operation, inputSchema: schema } of tools) {
      expect(name).toBe(operation.replace(".", "_"));
      expect(schema.additionalProperties).toBe(false);
      expect(schema.required).toContain("registrationId");
      expect(schema.required).not.toContain(MCP_IDEMPOTENCY_ARGUMENT);
      expect(Object.hasOwn(schema.properties, MCP_IDEMPOTENCY_ARGUMENT)).toBe(!/_(read|list)$/.test(name));
      expect(Object.hasOwn(schema.properties, "values")).toBe(name.endsWith("_values_set"));
      expect(Object.hasOwn(schema.properties, "variableNames")).toBe(/_structure_(save|set)$/.test(name));
      expect(schema.properties).not.toHaveProperty("environment");
      if (["preset_timeout_set", "profile_select"].includes(name)) expect(schema.required).toContain("expectedRevision");
    }
  });
});

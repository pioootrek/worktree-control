import { describe, expect, it } from "vitest";
import { isKnowledgeContentWrite, knowledgeContentNames } from "@/shared/contracts/knowledge-content";
import { KNOWLEDGE_ATTACHMENT_MCP_TOOLS } from "./knowledge-attachment-mcp-tools";
import { KNOWLEDGE_CONTENT_MCP_TOOLS } from "./knowledge-content-mcp-tools";
import { OPERATIONS_HTTP_LIMITS } from "./operations-http";
import { isFullAuthorityTool, MCP_IDEMPOTENCY_ARGUMENT, OPERATIONS_MCP_TOOLS, operationsMcpCatalogue, type OperationsMcpToolDescriptor } from "./operations-mcp";
import { PROJECT_MUTATION_MCP_TOOLS } from "./project-mcp-tools";

/**
 * D3-2b and D3-2c: the operations catalogue with the 26 Knowledge content
 * tools and the five attachment tools beside the existing
 * `knowledge_create_thread`. The descriptors come from
 * `knowledge-content-mcp-tools.ts` and `knowledge-attachment-mcp-tools.ts` and
 * are listed as built, the same frozen objects: the reserved key on writes
 * only and the one `M†` tool are theirs. D3-3b adds the six project and
 * registration mutations of `project-mcp-tools.ts`, none of them `M†`.
 *
 * The expected operation IDs, writes and tool names below are written out by
 * hand from dispositions sections 3.2, 3.8, 3.11 and 5.7 (rows 7.1 to 7.12,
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
];
/** The contract's project and registration ID grammar, written out. */
const ID_PATTERN = "^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$";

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

  it("lists 55 tools for full authority and 41 otherwise: 49 and 35 before D3-3b, plus the six project mutations", () => {
    expect(OPERATIONS_MCP_TOOLS).toHaveLength(49 + 6);
    expect(operationsMcpCatalogue(true)).toHaveLength(49 + 6);
    expect(operationsMcpCatalogue(false)).toHaveLength(35 + 6);
    // Every other caller sees exactly the catalogue without the 14 handwritten M† operations, in the same order.
    expect(ALL_FULL_AUTHORITY_ONLY).toHaveLength(14);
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
    // The project family on MCP: the three reads beside the three project mutations; no wait and no legacy link.
    expect(OPERATIONS_MCP_TOOLS.filter(tool => tool.operation.startsWith("project.")).map(tool => tool.operation))
      .toEqual(["project.archive", "project.create", "project.list", "project.restore", "project.status", "project.worktrees"]);
    expect(OPERATIONS_MCP_TOOLS.filter(tool => /link_runtime|archive_project|restore_project|wait/.test(tool.name))).toEqual([]);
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
});

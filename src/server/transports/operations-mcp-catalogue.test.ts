import { describe, expect, it } from "vitest";
import { isKnowledgeContentWrite, knowledgeContentNames } from "@/shared/contracts/knowledge-content";
import { EXPECTED_KNOWLEDGE_ATTACHMENT_IDS, EXPECTED_KNOWLEDGE_ATTACHMENT_WRITES, EXPECTED_KNOWLEDGE_IDS } from "@/server/modules/operations/knowledge-expectations-fixture";
import { KNOWLEDGE_ATTACHMENT_MCP_TOOLS } from "./knowledge-attachment-mcp-tools";
import { KNOWLEDGE_CONTENT_MCP_TOOLS } from "./knowledge-content-mcp-tools";
import { OPERATIONS_HTTP_LIMITS } from "./operations-http";
import { isFullAuthorityTool, MCP_IDEMPOTENCY_ARGUMENT, OPERATIONS_MCP_TOOLS, operationsMcpCatalogue, type OperationsMcpToolDescriptor } from "./operations-mcp";

/**
 * D3-2b and D3-2c: the operations catalogue with the 26 Knowledge content
 * tools and the five attachment tools beside the existing
 * `knowledge_create_thread`. The descriptors come from
 * `knowledge-content-mcp-tools.ts` and `knowledge-attachment-mcp-tools.ts` and
 * are listed as built, the same frozen objects: the reserved key on writes
 * only and the one `M†` tool are theirs. The attachment IDs are the
 * independent fixture's handwritten list, never the contract's names.
 */
const content = knowledgeContentNames.map(name => `knowledge.${name}`);
const attachments = EXPECTED_KNOWLEDGE_ATTACHMENT_IDS;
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
    expect(content).toHaveLength(26);
    expect(attachments).toEqual(["knowledge.attachment", "knowledge.attachment_policy", "knowledge.attachments", "knowledge.check_attachment_batch", "knowledge.create_attachment"]);
    expect(KNOWLEDGE_CONTENT_MCP_TOOLS.map(tool => tool.operation).sort(byCodeUnits)).toEqual([...content].sort(byCodeUnits));
    expect(KNOWLEDGE_ATTACHMENT_MCP_TOOLS.map(tool => tool.operation)).toEqual([...attachments]);
    expect(KNOWLEDGE_ATTACHMENT_MCP_TOOLS.map(tool => tool.name)).toEqual(attachments.map(id => `knowledge_${id.slice("knowledge.".length)}`));
    const operations = OPERATIONS_MCP_TOOLS.map(tool => tool.operation);
    expect([...operations].sort(byCodeUnits)).toEqual(operations);
    expect(new Set(operations).size).toBe(operations.length);
    expect(new Set(OPERATIONS_MCP_TOOLS.map(tool => tool.name)).size).toBe(OPERATIONS_MCP_TOOLS.length);
    expect(operations.filter(operation => operation.startsWith("knowledge."))).toEqual(["knowledge.create_thread", ...content, ...attachments].sort(byCodeUnits));
    expect(operations.filter(operation => operation.startsWith("knowledge."))).toEqual([...EXPECTED_KNOWLEDGE_IDS]);
    expect(operations.filter(operation => /attachment/.test(operation))).toEqual([...attachments]);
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

  it("lists 49 tools for full authority and 35 otherwise", () => {
    expect(OPERATIONS_MCP_TOOLS).toHaveLength(49);
    expect(operationsMcpCatalogue(true)).toHaveLength(49);
    expect(operationsMcpCatalogue(false)).toHaveLength(35);
  });

  it("advertises the reserved key on every content write as on the thread write, and on no read", () => {
    const key = toolOf("knowledge.create_thread").inputSchema.properties[MCP_IDEMPOTENCY_ARGUMENT];
    expect(key).toBeDefined();
    for (const name of knowledgeContentNames) {
      const schema = toolOf(`knowledge.${name}`).inputSchema;
      expect(schema.type, name).toBe("object");
      expect(schema.additionalProperties, name).toBe(false);
      expect(schema.required ?? [], name).not.toContain(MCP_IDEMPOTENCY_ARGUMENT);
      if (isKnowledgeContentWrite(name)) expect(schema.properties[MCP_IDEMPOTENCY_ARGUMENT], name).toEqual(key);
      else expect(Object.prototype.hasOwnProperty.call(schema.properties, MCP_IDEMPOTENCY_ARGUMENT), name).toBe(false);
    }
  });

  it("advertises the reserved key on the upload alone among the attachment tools, as on the thread write", () => {
    const key = toolOf("knowledge.create_thread").inputSchema.properties[MCP_IDEMPOTENCY_ARGUMENT];
    expect(EXPECTED_KNOWLEDGE_ATTACHMENT_WRITES).toEqual(["knowledge.create_attachment"]);
    for (const id of attachments) {
      const schema = toolOf(id).inputSchema;
      expect(schema.type, id).toBe("object");
      expect(schema.additionalProperties, id).toBe(false);
      expect(schema.required ?? [], id).not.toContain(MCP_IDEMPOTENCY_ARGUMENT);
      if (EXPECTED_KNOWLEDGE_ATTACHMENT_WRITES.includes(id)) expect(schema.properties[MCP_IDEMPOTENCY_ARGUMENT], id).toEqual(key);
      else expect(Object.prototype.hasOwnProperty.call(schema.properties, MCP_IDEMPOTENCY_ARGUMENT), id).toBe(false);
    }
  });

  it("lists knowledge_approve_memory for full authority only, the one M† Knowledge tool", () => {
    const knowledge = OPERATIONS_MCP_TOOLS.filter(tool => tool.operation.startsWith("knowledge."));
    expect(knowledge.filter(isFullAuthorityTool).map(tool => tool.operation)).toEqual(["knowledge.approve_memory"]);
    // The descriptors agree with the catalogue's rule.
    expect(KNOWLEDGE_BUILT_TOOLS.filter(tool => (tool as { fullAuthorityOnly?: unknown }).fullAuthorityOnly === true).map(tool => tool.operation)).toEqual(["knowledge.approve_memory"]);
    const approve = toolOf("knowledge.approve_memory").name;
    expect(operationsMcpCatalogue(true).map(tool => tool.name)).toContain(approve);
    const other = operationsMcpCatalogue(false).map(tool => tool.name);
    expect(other).not.toContain(approve);
    for (const operation of ["knowledge.create_thread", ...content.filter(each => each !== "knowledge.approve_memory"), ...attachments]) {
      expect(other, operation).toContain(toolOf(operation).name);
    }
  });

  it("keeps each catalogue listing, with its JSON-RPC envelope, within the 256 KiB response ceiling", () => {
    for (const fullAuthority of [true, false]) {
      const answer = { jsonrpc: "2.0", id: "x".repeat(128), result: { tools: listing(fullAuthority) } };
      expect(Buffer.byteLength(JSON.stringify(answer)), String(fullAuthority)).toBeLessThanOrEqual(OPERATIONS_HTTP_LIMITS.responseBytes);
    }
  });
});

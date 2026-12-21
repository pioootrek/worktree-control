import { describe, expect, it } from "vitest";
import { ListToolsResultSchema, ToolSchema } from "@modelcontextprotocol/sdk/types.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import {
  isKnowledgeAttachmentWrite, KNOWLEDGE_ATTACHMENT_BASE64_CHARS, KNOWLEDGE_ATTACHMENT_MANIFEST_FILES, knowledgeAttachmentNames,
  knowledgeAttachmentRequestBytes, knowledgeAttachmentResponseBytes, knowledgeAttachmentSchemas, parseKnowledgeAttachment,
  type KnowledgeAttachmentName,
} from "@/shared/contracts/knowledge-attachment-operations";
import { KNOWLEDGE_ATTACHMENT_MCP_TOOLS, type KnowledgeAttachmentMcpTool } from "./knowledge-attachment-mcp-tools";
import {
  isFullAuthorityTool, MCP_IDEMPOTENCY_ARGUMENT, OPERATIONS_MCP_REQUEST_ENVELOPE_BYTES, OPERATIONS_MCP_TOOLS, operationsMcpCallBytes,
  operationsMcpCatalogue, operationsMcpEnvelopeLimit, withoutIdempotencyArgument,
} from "./operations-mcp";
import { OPERATIONS_HTTP_LIMITS, operationsResponseLimit } from "./operations-http";
import { isLargeOperation } from "./operations-large-body";

type Schema = Record<string, unknown>;
type JsonSchema = Parameters<AjvJsonSchemaValidator["getValidator"]>[0];

const ajv = new AjvJsonSchemaValidator();
const accepts = (schema: unknown, input: unknown) => ajv.getValidator(schema as JsonSchema)(input).valid;
const parses = (name: KnowledgeAttachmentName, input: unknown) => {
  try { parseKnowledgeAttachment(name, input); return true; } catch { return false; }
};
const tool = (name: KnowledgeAttachmentName): KnowledgeAttachmentMcpTool => {
  const found = KNOWLEDGE_ATTACHMENT_MCP_TOOLS.find(each => each.operation === `knowledge.${name}`);
  if (!found) throw new Error(`missing ${name}`);
  return found;
};
const properties = (schema: Schema) => schema.properties as Record<string, Schema>;
const sorted = (values: readonly string[]) => [...values].sort();
const without = (input: Schema, key: string) => Object.fromEntries(Object.entries(input).filter(([each]) => each !== key));

/** Every schema node with its path: properties, items and union members. */
function* nodes(schema: Schema, path = "$"): Generator<[string, Schema]> {
  yield [path, schema];
  for (const [key, value] of Object.entries((schema.properties ?? {}) as Record<string, Schema>)) yield* nodes(value, `${path}.${key}`);
  if (schema.items) yield* nodes(schema.items as Schema, `${path}[]`);
  for (const keyword of ["anyOf", "allOf"]) {
    const members = (schema[keyword] ?? []) as Schema[];
    for (let index = 0; index < members.length; index++) yield* nodes(members[index], `${path}.${keyword}[${index}]`);
  }
}
const deeplyFrozen = (value: unknown): boolean =>
  typeof value !== "object" || value === null || (Object.isFrozen(value) && Object.values(value).every(deeplyFrozen));

/** The keywords the advertised schemas may use: plain validation, no references, defaults or dialect. */
const KEYWORDS = new Set(["type", "properties", "required", "additionalProperties", "anyOf", "allOf", "enum", "const", "items",
  "minItems", "maxItems", "minLength", "maxLength", "pattern", "format", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "description"]);
const CREDENTIAL_FIELD = /pass(word|phrase)|secret|token|credential|cookie|bearer|authori[sz]ation|api[-_]?key|private|session/i;

/** The required inputs of each operation, stated independently of the generated schemas. */
const REQUIRED: Readonly<Record<KnowledgeAttachmentName, readonly string[]>> = {
  attachments: ["projectId", "recordKind", "recordId"],
  attachment_policy: ["projectId"],
  check_attachment_batch: ["projectId", "recordKind", "recordId", "files"],
  attachment: ["projectId", "attachmentId"],
  create_attachment: ["projectId", "recordKind", "recordId", "filename", "mediaType", "dataBase64"],
};

const project = { projectId: "project-a" };
const target = { ...project, recordKind: "task", recordId: "task-1" };
const entry = { filename: "report.json", size: 2, sha256: "a".repeat(64) };
/** The smallest valid input of each operation: exactly its required fields. */
const MINIMAL: Readonly<Record<KnowledgeAttachmentName, Schema>> = {
  attachments: target,
  attachment_policy: project,
  check_attachment_batch: { ...target, files: [entry] },
  attachment: { ...project, attachmentId: "attachment-1" },
  create_attachment: { ...target, filename: "report.json", mediaType: "application/json", dataBase64: "e30=" },
};
const evidence = { setId: "set-1", taskId: "task-1", commit: "b".repeat(40), command: "pnpm check", result: "passed",
  executedAt: "2026-12-21T10:00:00.000Z", scope: "Unit tests only." };

describe("Knowledge attachment MCP descriptors", () => {
  it("lists one deeply frozen tool per attachment operation, sorted", () => {
    expect(KNOWLEDGE_ATTACHMENT_MCP_TOOLS).toHaveLength(5);
    expect(deeplyFrozen(KNOWLEDGE_ATTACHMENT_MCP_TOOLS)).toBe(true);
    expect(sorted(KNOWLEDGE_ATTACHMENT_MCP_TOOLS.map(each => each.operation))).toEqual(sorted(knowledgeAttachmentNames.map(name => `knowledge.${name}`)));
    for (let index = 1; index < KNOWLEDGE_ATTACHMENT_MCP_TOOLS.length; index++) {
      expect(KNOWLEDGE_ATTACHMENT_MCP_TOOLS[index - 1].operation < KNOWLEDGE_ATTACHMENT_MCP_TOOLS[index].operation).toBe(true);
      expect(KNOWLEDGE_ATTACHMENT_MCP_TOOLS[index - 1].name < KNOWLEDGE_ATTACHMENT_MCP_TOOLS[index].name).toBe(true);
    }
    for (const each of KNOWLEDGE_ATTACHMENT_MCP_TOOLS) expect(each.name).toBe(each.operation.replace(/^knowledge\./, "knowledge_"));
    expect(KNOWLEDGE_ATTACHMENT_MCP_TOOLS.map(each => each.name)).toEqual([
      "knowledge_attachment", "knowledge_attachment_policy", "knowledge_attachments", "knowledge_check_attachment_batch", "knowledge_create_attachment",
    ]);
  });

  it("is part of the catalogue, visible without full authority", () => {
    // Widened to string: the catalogue's names below belong to every operation, not only to the attachment tools.
    const names: readonly string[] = KNOWLEDGE_ATTACHMENT_MCP_TOOLS.map(each => each.name);
    for (const each of KNOWLEDGE_ATTACHMENT_MCP_TOOLS) {
      expect(Object.keys(each)).toEqual(["name", "operation", "description", "inputSchema"]);
      expect(isFullAuthorityTool(each)).toBe(false);
      // The catalogue holds the very descriptor, as built.
      expect(OPERATIONS_MCP_TOOLS.filter(listed => listed.name === each.name)).toEqual([each]);
      expect(OPERATIONS_MCP_TOOLS.find(listed => listed.name === each.name)).toBe(each);
    }
    for (const fullAuthority of [false, true]) {
      expect(operationsMcpCatalogue(fullAuthority).map(each => each.name).filter(name => names.includes(name))).toEqual(names);
    }
    const order = OPERATIONS_MCP_TOOLS.map(each => each.operation);
    expect(order).toEqual([...order].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
    expect(new Set(OPERATIONS_MCP_TOOLS.map(each => each.name)).size).toBe(OPERATIONS_MCP_TOOLS.length);
  });

  it("describes each tool concisely with its authority, limits and retry behaviour", () => {
    for (const name of knowledgeAttachmentNames) {
      const { description } = tool(name);
      expect(description.length).toBeGreaterThan(40);
      expect(description.length).toBeLessThanOrEqual(1024);
      expect(description).not.toMatch(/undefined|NaN|\[object|\$\{|\s{2}|\n/);
      expect(description).toMatch(/Requires attachments:/);
      expect(description.includes(`Without ${MCP_IDEMPOTENCY_ARGUMENT}`)).toBe(isKnowledgeAttachmentWrite(name));
    }
    for (const name of ["attachments", "attachment_policy", "attachment"] as const) {
      expect(tool(name).description).toMatch(/Requires attachments:read on the project; readable on an archived project\./);
    }
    expect(tool("check_attachment_batch").description).toMatch(/Requires attachments:write and attachments:read on the project; an archived project refuses it\./);
    expect(tool("check_attachment_batch").description).toContain("at most 4 MiB");
    expect(tool("create_attachment").description).toMatch(/Requires attachments:write on the project; an archived project refuses it\./);
    expect(tool("create_attachment").description).toContain(`at most ${knowledgeAttachmentRequestBytes("create_attachment")} bytes`);
    expect(tool("create_attachment").description).toContain(`at most ${KNOWLEDGE_ATTACHMENT_BASE64_CHARS} characters`);
    expect(tool("attachment").description).toContain(`at most ${knowledgeAttachmentResponseBytes("attachment")} bytes`);
  });

  it("advertises the contract's properties and required fields as strict objects", () => {
    for (const name of knowledgeAttachmentNames) {
      const { inputSchema } = tool(name);
      const shape = knowledgeAttachmentSchemas[name].shape as unknown as Record<string, { safeParse(value: unknown): { success: boolean } }>;
      const expected = [...Object.keys(shape), ...(isKnowledgeAttachmentWrite(name) ? [MCP_IDEMPOTENCY_ARGUMENT] : [])];
      expect(Object.keys(inputSchema.properties)).toEqual(expected);
      expect(sorted(inputSchema.required ?? [])).toEqual(sorted(REQUIRED[name]));
      // A field is required exactly when the contract refuses its absence.
      expect(sorted(Object.keys(shape).filter(key => !shape[key].safeParse(undefined).success))).toEqual(sorted(REQUIRED[name]));
      expect(inputSchema).toMatchObject({ type: "object", additionalProperties: false });
      expect(inputSchema.properties.projectId).toEqual({ type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$" });
      for (const [path, node] of nodes(inputSchema as Schema)) {
        for (const keyword of Object.keys(node)) expect([path, keyword, KEYWORDS.has(keyword)]).toEqual([path, keyword, true]);
        if (node.type === "object") {
          expect([path, node.additionalProperties]).toEqual([path, false]);
          expect(typeof node.properties).toBe("object");
          for (const key of (node.required ?? []) as string[]) expect(Object.keys(node.properties as Schema)).toContain(key);
        }
        if (node.description !== undefined) expect(path).toBe(`$.${MCP_IDEMPOTENCY_ARGUMENT}`);
      }
    }
  });

  it("advertises the reserved idempotencyKey on the upload only, exactly as knowledge_create_thread", () => {
    const reference = OPERATIONS_MCP_TOOLS.find(each => each.name === "knowledge_create_thread")!;
    const key = (reference.inputSchema.properties as Record<string, unknown>)[MCP_IDEMPOTENCY_ARGUMENT];
    expect(key).toBeDefined();
    expect(knowledgeAttachmentNames.filter(name => isKnowledgeAttachmentWrite(name))).toEqual(["create_attachment"]);
    for (const name of knowledgeAttachmentNames) {
      const { inputSchema } = tool(name);
      expect(inputSchema.required ?? []).not.toContain(MCP_IDEMPOTENCY_ARGUMENT);
      if (isKnowledgeAttachmentWrite(name)) expect(inputSchema.properties[MCP_IDEMPOTENCY_ARGUMENT]).toEqual(key);
      else expect(Object.prototype.hasOwnProperty.call(inputSchema.properties, MCP_IDEMPOTENCY_ARGUMENT)).toBe(false);
    }
    // A manifest entry's retry key is part of the batch check's input, in the runner's grammar, never the reserved argument.
    const files = properties(tool("check_attachment_batch").inputSchema as Schema).files;
    const item = files.items as Schema;
    expect(properties(item)[MCP_IDEMPOTENCY_ARGUMENT]).toEqual({ type: "string", pattern: "^[A-Za-z0-9._:-]{1,128}$" });
    expect(item.required).not.toContain(MCP_IDEMPOTENCY_ARGUMENT);
  });

  it("states the manifest and payload bounds JSON Schema can carry", () => {
    const files = properties(tool("check_attachment_batch").inputSchema as Schema).files;
    expect(files).toMatchObject({ type: "array", minItems: 1, maxItems: KNOWLEDGE_ATTACHMENT_MANIFEST_FILES });
    expect(sorted((files.items as Schema).required as string[])).toEqual(sorted(["filename", "size", "sha256"]));
    expect(properties(tool("create_attachment").inputSchema as Schema).dataBase64).toMatchObject({ type: "string", maxLength: KNOWLEDGE_ATTACHMENT_BASE64_CHARS });
    for (const name of ["attachments", "check_attachment_batch", "create_attachment"] as const) {
      expect(properties(tool(name).inputSchema as Schema).recordKind).toEqual({ type: "string", enum: ["thread", "reply", "task", "memory"] });
    }
  });

  it("names no credential or secret field anywhere", () => {
    for (const each of KNOWLEDGE_ATTACHMENT_MCP_TOOLS) {
      for (const [path, node] of nodes(each.inputSchema as Schema)) {
        for (const key of Object.keys((node.properties ?? {}) as Schema)) expect([path, key, CREDENTIAL_FIELD.test(key)]).toEqual([path, key, false]);
      }
    }
  });

  it("agrees with the operation parse on minimal inputs, missing fields, unknown fields and the reserved key", () => {
    for (const name of knowledgeAttachmentNames) {
      const { inputSchema } = tool(name), input = MINIMAL[name];
      expect(sorted(Object.keys(input))).toEqual(sorted(REQUIRED[name]));
      expect([name, accepts(inputSchema, input), parses(name, input)]).toEqual([name, true, true]);
      for (const key of REQUIRED[name]) expect([name, key, accepts(inputSchema, without(input, key)), parses(name, without(input, key))]).toEqual([name, key, false, false]);
      expect([name, accepts(inputSchema, { ...input, unexpected: 1 }), parses(name, { ...input, unexpected: 1 })]).toEqual([name, false, false]);
      // The key is advertised beside the parse: the adapter removes it, and the parse never sees it.
      const keyed = { ...input, [MCP_IDEMPOTENCY_ARGUMENT]: "retry-1" };
      expect([name, accepts(inputSchema, keyed), parses(name, keyed)]).toEqual([name, isKnowledgeAttachmentWrite(name), false]);
    }
    const upload = { ...MINIMAL.create_attachment, [MCP_IDEMPOTENCY_ARGUMENT]: "upload-1" };
    const { input, key } = withoutIdempotencyArgument(upload);
    expect(key).toBe("upload-1");
    expect(parses("create_attachment", input)).toBe(true);
  });

  it("advertises the nested manifest and evidence strictly, leaving the parse's own checks to the parse", () => {
    const { inputSchema } = tool("check_attachment_batch"), base = MINIMAL.check_attachment_batch;
    const full = { ...base, files: [{ ...entry, mediaType: "application/json", idempotencyKey: "upload-1" }, { ...entry, filename: "log.txt" }], evidence };
    expect([accepts(inputSchema, full), parses("check_attachment_batch", full)]).toEqual([true, true]);
    for (const refused of [
      { ...base, files: [] },
      { ...base, files: [{ ...entry, unexpected: true }] },
      { ...base, files: [{ ...entry, size: 0 }] },
      { ...base, files: [{ ...entry, sha256: "A".repeat(64) }] },
      { ...base, files: [{ ...entry, idempotencyKey: "bad key", mediaType: "text/plain" }] },
      { ...full, evidence: { ...evidence, unexpected: true } },
      { ...full, evidence: { ...evidence, result: "unknown" } },
      { ...full, evidence: without(evidence, "scope") },
    ]) expect([accepts(inputSchema, refused), parses("check_attachment_batch", refused)]).toEqual([false, false]);
    // Bounds JSON Schema cannot state: advertised as valid shapes, refused by the one validation.
    for (const parseOnly of [
      { ...base, files: [entry, entry] },
      { ...base, files: [{ ...entry, idempotencyKey: "upload-1" }] },
      { ...base, files: [{ ...entry, mediaType: "a", idempotencyKey: "k" }, { ...entry, filename: "b", mediaType: "a", idempotencyKey: "k" }] },
      { ...full, recordKind: "thread" },
      { ...full, evidence: { ...evidence, taskId: "task-2" } },
    ]) expect([accepts(inputSchema, parseOnly), parses("check_attachment_batch", parseOnly)]).toEqual([true, false]);
    const upload = tool("create_attachment").inputSchema;
    for (const parseOnly of ["e30", "e31=", "@@@@", "e30=e30="].map(dataBase64 => ({ ...MINIMAL.create_attachment, dataBase64 }))) {
      expect([accepts(upload, parseOnly), parses("create_attachment", parseOnly)]).toEqual([true, false]);
    }
  });

  it("is accepted unchanged by the SDK and fits the response bound with the rest of the catalogue", () => {
    const listed = KNOWLEDGE_ATTACHMENT_MCP_TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
    for (const each of listed) {
      expect(each.name).toMatch(/^[A-Za-z0-9._-]{1,128}$/);
      expect(ToolSchema.parse(each)).toEqual(each);
    }
    expect(ListToolsResultSchema.parse({ tools: listed }).tools).toEqual(listed);
    const catalogue = OPERATIONS_MCP_TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
    expect(Buffer.byteLength(JSON.stringify({ tools: catalogue }), "utf8")).toBeLessThanOrEqual(OPERATIONS_HTTP_LIMITS.responseBytes);
  });
});

describe("Knowledge attachment MCP limits", () => {
  it("keys the large allowances to the attachment operations the contract names", () => {
    for (const name of knowledgeAttachmentNames) {
      const operation = `knowledge.${name}`;
      expect([operation, isLargeOperation(operation)]).toEqual([operation, name !== "attachment_policy"]);
      const body = Object.prototype.hasOwnProperty.call(OPERATIONS_HTTP_LIMITS.operationBodyBytes, operation) ? OPERATIONS_HTTP_LIMITS.operationBodyBytes[operation] : undefined;
      expect([operation, body]).toEqual([operation, name === "create_attachment" || name === "check_attachment_batch" ? knowledgeAttachmentRequestBytes(name) : undefined]);
      const response = ["attachment", "attachments", "check_attachment_batch"].includes(name) ? knowledgeAttachmentResponseBytes(name) : OPERATIONS_HTTP_LIMITS.responseBytes;
      expect([operation, operationsResponseLimit(OPERATIONS_HTTP_LIMITS, operation)]).toEqual([operation, response]);
    }
    expect(OPERATIONS_HTTP_LIMITS.operationBodyBytes["knowledge.create_attachment"]).toBe(14_100_000);
    expect(OPERATIONS_HTTP_LIMITS.operationBodyBytes["knowledge.check_attachment_batch"]).toBe(4 * 1024 * 1024);
    expect(operationsResponseLimit(OPERATIONS_HTTP_LIMITS, "knowledge.attachment")).toBe(14_100_000);
    expect(operationsResponseLimit(OPERATIONS_HTTP_LIMITS, "knowledge.attachments")).toBe(2 * 1024 * 1024);
    expect(operationsResponseLimit(OPERATIONS_HTTP_LIMITS, "knowledge.check_attachment_batch")).toBe(8 * 1024 * 1024);
    expect(operationsResponseLimit(OPERATIONS_HTTP_LIMITS, "knowledge.create_thread")).toBe(OPERATIONS_HTTP_LIMITS.responseBytes);
    expect(operationsResponseLimit(OPERATIONS_HTTP_LIMITS, undefined)).toBe(OPERATIONS_HTTP_LIMITS.responseBytes);
    for (const inherited of ["constructor", "__proto__", "toString"]) expect(isLargeOperation(inherited)).toBe(false);
  });

  it("counts a call's serialized arguments apart from its framing, ID and other parameters included", () => {
    const args = MINIMAL.create_attachment;
    const call = (id: string | number, params: Schema = {}) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "knowledge_create_attachment", ...params, arguments: args } });
    const framing = (id: string | number, params: Schema = {}) => Buffer.byteLength(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "knowledge_create_attachment", ...params } }));
    expect(operationsMcpCallBytes(call(1))).toEqual({ arguments: Buffer.byteLength(JSON.stringify(args)), framing: framing(1) });
    // A large ID or a parameter beside the arguments is framing: it cannot borrow the arguments' declared ceiling.
    const id = "i".repeat(OPERATIONS_MCP_REQUEST_ENVELOPE_BYTES);
    expect(operationsMcpCallBytes(call(id)).framing).toBe(framing(id));
    expect(operationsMcpCallBytes(call(id)).framing).toBeGreaterThan(OPERATIONS_MCP_REQUEST_ENVELOPE_BYTES);
    const meta = { _meta: { note: "m".repeat(OPERATIONS_MCP_REQUEST_ENVELOPE_BYTES) } };
    expect(operationsMcpCallBytes(call(1, meta))).toEqual({ arguments: Buffer.byteLength(JSON.stringify(args)), framing: framing(1, meta) });
    expect(operationsMcpCallBytes(call(1, meta)).framing).toBeGreaterThan(OPERATIONS_MCP_REQUEST_ENVELOPE_BYTES);
    // The ordinary framing of a call stays far below the allowance.
    expect(framing("request-1")).toBeLessThan(256);
    // Non-ASCII text counts in UTF-8 bytes; absent arguments count nothing.
    expect(operationsMcpCallBytes({ ...call(1), params: { name: "knowledge_create_attachment", arguments: { filename: "żółw" } } }).arguments)
      .toBe(Buffer.byteLength(JSON.stringify({ filename: "żółw" })));
    expect(operationsMcpCallBytes({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "knowledge_attachment_policy" } }))
      .toEqual({ arguments: 0, framing: Buffer.byteLength(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "knowledge_attachment_policy" } })) });
  });

  it("bounds the SDK envelope by three DTO ceilings, fixed framing and the call's own ID", () => {
    expect(operationsMcpEnvelopeLimit(100, 7)).toBe(300 + 128 + 1);
    expect(operationsMcpEnvelopeLimit(100, "abc")).toBe(300 + 128 + 5);
    expect(operationsMcpEnvelopeLimit(100, "ż")).toBe(300 + 128 + 4);
    expect(operationsMcpEnvelopeLimit(14_100_000, 1)).toBe(3 * 14_100_000 + 129);
    // A download's answer: its base64 needs no escape, so the text copy stays within its 2x share.
    const dto = { attachment: { id: "attachment-1" }, dataBase64: "A".repeat(1024), disposition: "attachment" };
    const serialized = JSON.stringify(dto);
    const envelope = JSON.stringify({ result: { content: [{ type: "text", text: serialized }], structuredContent: dto }, jsonrpc: "2.0", id: "request-1" });
    expect(Buffer.byteLength(envelope)).toBeLessThanOrEqual(operationsMcpEnvelopeLimit(Buffer.byteLength(serialized), "request-1"));
  });
});

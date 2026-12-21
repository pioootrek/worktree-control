import { describe, expect, it } from "vitest";
import { ListToolsResultSchema, ToolSchema } from "@modelcontextprotocol/sdk/types.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import {
  isKnowledgeContentWrite, knowledgeContentNames, knowledgeContentSchemas, parseKnowledgeContent, type KnowledgeContentName,
} from "@/shared/contracts/knowledge-content";
import { KNOWLEDGE_CONTENT_MCP_TOOLS, type KnowledgeContentMcpTool } from "./knowledge-content-mcp-tools";
import { MCP_IDEMPOTENCY_ARGUMENT, OPERATIONS_MCP_TOOLS } from "./operations-mcp";
import { OPERATIONS_HTTP_LIMITS } from "./operations-http";

type Schema = Record<string, unknown>;
type JsonSchema = Parameters<AjvJsonSchemaValidator["getValidator"]>[0];

const ajv = new AjvJsonSchemaValidator();
const accepts = (schema: unknown, input: unknown) => ajv.getValidator(schema as JsonSchema)(input).valid;
const parses = (name: KnowledgeContentName, input: unknown) => {
  try { parseKnowledgeContent(name, input); return true; } catch { return false; }
};
const tool = (name: KnowledgeContentName): KnowledgeContentMcpTool => {
  const found = KNOWLEDGE_CONTENT_MCP_TOOLS.find(each => each.operation === `knowledge.${name}`);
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
const REQUIRED: Readonly<Record<KnowledgeContentName, readonly string[]>> = {
  memories: ["projectId"],
  memory: ["projectId", "memoryId"],
  create_memory: ["projectId", "title", "body", "category", "tags", "legacyId", "sources"],
  update_memory: ["projectId", "memoryId", "expectedRevision", "title", "body", "category", "tags", "legacyId", "sources"],
  approve_memory: ["projectId", "memoryId", "expectedRevision"],
  archive_memory: ["projectId", "memoryId", "expectedRevision"],
  restore_memory: ["projectId", "memoryId", "expectedRevision"],
  supersede_memory: ["projectId", "memoryId", "expectedRevision", "replacementId", "replacementRevision"],
  search: ["projectId"],
  task_context: ["projectId", "taskId"],
  check_context_export: ["projectId", "taskId", "fingerprint"],
  export_context: ["projectId", "taskId", "format"],
  threads: ["projectId"],
  reply: ["projectId", "replyId"],
  thread: ["projectId", "threadId"],
  replies: ["projectId", "threadId"],
  tasks: ["projectId"],
  task: ["projectId", "taskId"],
  relations: ["projectId", "recordId", "recordKind"],
  history: ["projectId", "recordId", "recordKind"],
  create_reply: ["projectId", "threadId", "body"],
  create_task: ["projectId", "title", "description"],
  task_from_thread: ["projectId", "threadId", "title", "description"],
  update_task: ["projectId", "taskId", "expectedRevision", "title", "description", "priority", "status"],
  task_state: ["projectId", "taskId"],
  update_task_state: ["projectId", "taskId", "expectedRevision", "state"],
};

const project = { projectId: "project-a" };
const memoryFields = { title: "One parser", body: "Validate once.", category: "decision", tags: [], legacyId: null,
  sources: [{ kind: "thread", id: "thread-1", revision: 1 }] };
const change = { ...project, memoryId: "memory-1", expectedRevision: 1 };
const taskText = { title: "Ship", description: "Ship the tools." };
const minimalState = {
  changeNote: "Recorded.", outcome: { known: false }, blockers: { known: false }, nextStep: { known: true, none: true },
  ownerDecision: { state: "not_needed" },
  delivery: { merge: { applies: false }, ci: { applies: false }, review: { applies: false }, evidence: { applies: false }, deploy: { applies: false } },
};
/** The smallest valid input of each operation: exactly its required fields. */
const MINIMAL: Readonly<Record<KnowledgeContentName, Schema>> = {
  memories: project,
  memory: { ...project, memoryId: "memory-1" },
  create_memory: { ...project, ...memoryFields },
  update_memory: { ...change, ...memoryFields },
  approve_memory: change,
  archive_memory: change,
  restore_memory: change,
  supersede_memory: { ...change, replacementId: "memory-2", replacementRevision: 1 },
  search: project,
  task_context: { ...project, taskId: "task-1" },
  check_context_export: { ...project, taskId: "task-1", fingerprint: "a".repeat(64) },
  export_context: { ...project, taskId: "task-1", format: "markdown" },
  threads: project,
  reply: { ...project, replyId: "reply-1" },
  thread: { ...project, threadId: "thread-1" },
  replies: { ...project, threadId: "thread-1" },
  tasks: project,
  task: { ...project, taskId: "task-1" },
  relations: { ...project, recordId: "task-1", recordKind: "task" },
  history: { ...project, recordId: "task-1", recordKind: "task" },
  create_reply: { ...project, threadId: "thread-1", body: "Agreed." },
  create_task: { ...project, ...taskText },
  task_from_thread: { ...project, threadId: "thread-1", ...taskText },
  update_task: { ...project, taskId: "task-1", expectedRevision: 1, ...taskText, priority: "next", status: "open" },
  task_state: { ...project, taskId: "task-1" },
  update_task_state: { ...project, taskId: "task-1", expectedRevision: 1, state: minimalState },
};

describe("Knowledge content MCP descriptors", () => {
  it("lists one deeply frozen tool per content operation, sorted, without knowledge_create_thread", () => {
    expect(KNOWLEDGE_CONTENT_MCP_TOOLS).toHaveLength(26);
    expect(deeplyFrozen(KNOWLEDGE_CONTENT_MCP_TOOLS)).toBe(true);
    expect(sorted(KNOWLEDGE_CONTENT_MCP_TOOLS.map(each => each.operation))).toEqual(sorted(knowledgeContentNames.map(name => `knowledge.${name}`)));
    for (let index = 1; index < KNOWLEDGE_CONTENT_MCP_TOOLS.length; index++) {
      expect(KNOWLEDGE_CONTENT_MCP_TOOLS[index - 1].operation < KNOWLEDGE_CONTENT_MCP_TOOLS[index].operation).toBe(true);
      expect(KNOWLEDGE_CONTENT_MCP_TOOLS[index - 1].name < KNOWLEDGE_CONTENT_MCP_TOOLS[index].name).toBe(true);
    }
    for (const each of KNOWLEDGE_CONTENT_MCP_TOOLS) {
      expect(each.name).toBe(each.operation.replace(/^knowledge\./, "knowledge_"));
      expect(each.name).toMatch(/^knowledge_[a-z_]+$/);
    }
    expect(KNOWLEDGE_CONTENT_MCP_TOOLS.map(each => each.name)).not.toContain("knowledge_create_thread");
  });

  it("has the descriptor shape of OPERATIONS_MCP_TOOLS, with full authority only on approval", () => {
    for (const each of KNOWLEDGE_CONTENT_MCP_TOOLS) {
      const approval = each.operation === "knowledge.approve_memory";
      expect(Object.keys(each)).toEqual(["name", "operation", ...(approval ? ["fullAuthorityOnly"] : []), "description", "inputSchema"]);
      if (approval) expect(each.fullAuthorityOnly).toBe(true);
      else expect(Object.prototype.hasOwnProperty.call(each, "fullAuthorityOnly")).toBe(false);
    }
    const reference = OPERATIONS_MCP_TOOLS.find(each => each.name === "knowledge_create_thread")!;
    expect(Object.keys(reference)).toEqual(["name", "operation", "description", "inputSchema"]);
  });

  it("describes each tool concisely with its authority and retry behaviour", () => {
    for (const name of knowledgeContentNames) {
      const { description } = tool(name);
      expect(description.length).toBeGreaterThan(40);
      expect(description.length).toBeLessThanOrEqual(1024);
      expect(description).not.toMatch(/undefined|NaN|\[object|\$\{|\s{2}|\n/);
      expect(description).toMatch(/Requires knowledge:/);
      expect(description.includes(MCP_IDEMPOTENCY_ARGUMENT)).toBe(isKnowledgeContentWrite(name));
    }
    expect(tool("approve_memory").description).toMatch(/knowledge:approve and knowledge:read on the project and a fresh login; humans only/);
    expect(tool("export_context").description).toMatch(/Requires knowledge:export and knowledge:read on the project\./);
    for (const name of knowledgeContentNames.filter(each => isKnowledgeContentWrite(each) && each !== "approve_memory")) {
      expect(tool(name).description).toMatch(/Requires knowledge:write and knowledge:read on the project; an archived project refuses it\./);
    }
  });

  it("advertises the contract's properties and required fields as strict objects", () => {
    for (const name of knowledgeContentNames) {
      const { inputSchema } = tool(name);
      const shape = knowledgeContentSchemas[name].shape as unknown as Record<string, { safeParse(value: unknown): { success: boolean } }>;
      const expected = [...Object.keys(shape), ...(isKnowledgeContentWrite(name) ? [MCP_IDEMPOTENCY_ARGUMENT] : [])];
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

  it("advertises idempotencyKey on every write exactly as knowledge_create_thread, and on no read", () => {
    const reference = OPERATIONS_MCP_TOOLS.find(each => each.name === "knowledge_create_thread")!;
    const key = (reference.inputSchema.properties as Record<string, unknown>)[MCP_IDEMPOTENCY_ARGUMENT];
    expect(key).toBeDefined();
    const writes = knowledgeContentNames.filter(name => isKnowledgeContentWrite(name));
    expect(writes).toHaveLength(11);
    for (const name of knowledgeContentNames) {
      const { inputSchema } = tool(name);
      expect(inputSchema.required ?? []).not.toContain(MCP_IDEMPOTENCY_ARGUMENT);
      if (writes.includes(name)) expect(inputSchema.properties[MCP_IDEMPOTENCY_ARGUMENT]).toEqual(key);
      else expect(JSON.stringify(inputSchema)).not.toContain(MCP_IDEMPOTENCY_ARGUMENT);
    }
  });

  it("names no credential or secret field anywhere", () => {
    for (const each of KNOWLEDGE_CONTENT_MCP_TOOLS) {
      for (const [path, node] of nodes(each.inputSchema as Schema)) {
        for (const key of Object.keys((node.properties ?? {}) as Schema)) expect([path, key, CREDENTIAL_FIELD.test(key)]).toEqual([path, key, false]);
      }
    }
  });

  it("agrees with the operation parse on minimal inputs, missing fields, unknown fields and the reserved key", () => {
    for (const name of knowledgeContentNames) {
      const { inputSchema } = tool(name), input = MINIMAL[name];
      expect(sorted(Object.keys(input))).toEqual(sorted(REQUIRED[name]));
      expect([name, accepts(inputSchema, input), parses(name, input)]).toEqual([name, true, true]);
      for (const key of REQUIRED[name]) expect([name, key, accepts(inputSchema, without(input, key)), parses(name, without(input, key))]).toEqual([name, key, false, false]);
      expect([name, accepts(inputSchema, { ...input, unexpected: 1 }), parses(name, { ...input, unexpected: 1 })]).toEqual([name, false, false]);
      // The key is advertised beside the parse: the adapter removes it, and the parse never sees it.
      const keyed = { ...input, [MCP_IDEMPOTENCY_ARGUMENT]: "retry-1" };
      expect([name, accepts(inputSchema, keyed), parses(name, keyed)]).toEqual([name, isKnowledgeContentWrite(name), false]);
    }
  });

  it("advertises the nested task state strictly", () => {
    const { inputSchema } = tool("update_task_state"), base = MINIMAL.update_task_state;
    const state = properties(inputSchema as Schema).state;
    expect(sorted(state.required as string[])).toEqual(sorted(["changeNote", "outcome", "blockers", "nextStep", "ownerDecision", "delivery"]));
    expect(Object.keys(properties(state))).toContain("declaredBy");
    const delivery = properties(state).delivery;
    expect(sorted(delivery.required as string[])).toEqual(sorted(["merge", "ci", "review", "evidence", "deploy"]));
    expect(properties(delivery).merge.anyOf).toHaveLength(3);
    expect(properties(state).ownerDecision.anyOf).toHaveLength(4);
    for (const key of state.required as string[]) {
      const input = { ...base, state: without(minimalState, key) };
      expect([key, accepts(inputSchema, input), parses("update_task_state", input)]).toEqual([key, false, false]);
    }
    const time = "2026-12-20T10:00:00.000Z", commit = "a".repeat(40);
    const full = { ...base, status: "blocked", state: {
      declaredBy: null, changeNote: "CI is down.",
      outcome: { known: true, text: "Tools listed.", sources: [{ kind: "task", id: "task-1", revision: 1 }] },
      blockers: [{ key: "ci-runner", text: "Runner down.", unblockedBy: "operator", condition: "Runner restarted.", since: time, state: "open", sources: [] }],
      nextStep: { known: true, action: "Restart the runner.", actor: "operator", sources: [{ kind: "external", label: "Runbook", url: "https://example.com/runbook" }] },
      ownerDecision: { state: "needed", question: "Merge now?", options: ["yes", "no"] },
      delivery: {
        merge: { applies: true, state: "pr_open", commit, observedAt: time, sources: [{ kind: "repository", sourceId: "repo-1", repository: "worktree-control", commit, path: "README.md" }] },
        ci: { known: false, reason: "Runner down." },
        review: { applies: false },
        evidence: { applies: true, state: "stored", attachments: ["attachment-1"], observedAt: time, sources: [{ kind: "attachment", id: "attachment-1" }] },
        deploy: { known: false },
      },
    } };
    expect([accepts(inputSchema, full), parses("update_task_state", full)]).toEqual([true, true]);
    const nested = (mutate: (draft: typeof full.state) => void) => {
      const draft = structuredClone(full);
      mutate(draft.state);
      return draft;
    };
    for (const refused of [
      nested(draft => { (draft.delivery.merge as Schema).unexpected = true; }),
      nested(draft => { (draft.delivery.ci as Schema).known = "no"; }),
      nested(draft => { (draft.ownerDecision as Schema).state = "approved"; }),
      nested(draft => { (draft.blockers[0] as Schema).unblockedBy = "nobody"; }),
      nested(draft => { (draft.outcome.sources[0] as Schema).kind = "attachment-link"; }),
    ]) expect([accepts(inputSchema, refused), parses("update_task_state", refused)]).toEqual([false, false]);
  });

  it("is accepted unchanged by the SDK and fits the response bound with the rest of the catalogue", () => {
    const listed = KNOWLEDGE_CONTENT_MCP_TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
    for (const each of listed) {
      expect(each.name).toMatch(/^[A-Za-z0-9._-]{1,128}$/);
      expect(ToolSchema.parse(each)).toEqual(each);
    }
    expect(ListToolsResultSchema.parse({ tools: listed }).tools).toEqual(listed);
    const others = OPERATIONS_MCP_TOOLS.filter(each => !listed.some(own => own.name === each.name))
      .map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
    const bytes = Buffer.byteLength(JSON.stringify({ tools: [...others, ...listed] }), "utf8");
    expect(bytes).toBeLessThanOrEqual(OPERATIONS_HTTP_LIMITS.responseBytes);
  });
});

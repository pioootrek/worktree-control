import { knowledgeSourceHref } from "@/shared/contracts/knowledge-links";
import { knowledgeMarkdownId, knowledgeMarkdownLinkTarget } from "@/shared/contracts/knowledge-markdown";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { AuthenticatedPrincipal, IdentityService } from "@/server/modules/identity";
import type { KnowledgeSource, KnowledgeMemory, MemoryRequest, KnowledgeTaskContext, KnowledgeContextMemory, KnowledgeSourceState, KnowledgeExport, KnowledgeSupersessionHistory } from "@/shared/contracts/knowledge-memory";
import type { KnowledgeContentRequest } from "@/shared/contracts/knowledge-content";
import { memorySchemas } from "@/shared/contracts/knowledge-memory-schemas";
import { KNOWLEDGE_PROVENANCE_METHODS, operatorProvenanceConsistent } from "@/shared/contracts/operator-provenance";
import type { KnowledgeStore, KnowledgeMutationContext, KnowledgeOperationsMutationContext } from "./contracts";
import { nextRevision, type KnowledgeContentScope } from "./content-scope";
import { KnowledgeError } from "./knowledge-error";

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  return JSON.stringify(value);
}
const hash = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");
const clip = (value: string, length: number) => Array.from(value).slice(0, length).join("");

type MemoryOperation = keyof typeof memorySchemas;
type MemoryWriteOperation = "create_memory" | "update_memory" | "approve_memory" | "archive_memory" | "restore_memory" | "supersede_memory";
type MemoryReadOperation = Exclude<MemoryOperation, MemoryWriteOperation>;
/** A memory request without the legacy idempotency key: the shape both paths share. */
type MemoryContentRequest = { [K in MemoryOperation]: { operation: K; input: Omit<Extract<MemoryRequest, { operation: K }>["input"], "idempotencyKey"> } }[MemoryOperation];
type MemoryReadRequest = Extract<MemoryContentRequest, { operation: MemoryReadOperation }>;
type MemoryWriteRequest = Extract<MemoryContentRequest, { operation: MemoryWriteOperation }>;

const MEMORY_WRITES: ReadonlySet<string> = new Set<MemoryWriteOperation>(["create_memory", "update_memory", "approve_memory", "archive_memory", "restore_memory", "supersede_memory"]);
const isWrite = (request: MemoryContentRequest): request is MemoryWriteRequest => MEMORY_WRITES.has(request.operation);

/**
 * The legacy schemas without `idempotencyKey`, still strict: an operations
 * request that carries a legacy key or any other unknown field is refused.
 * The legacy limits (lengths, counts, page bounds, source shapes) are these
 * schema fields. They only check: the input stays as the content contract
 * parsed it, so its exact record IDs are never trimmed.
 */
const contentSchemas: Readonly<Record<string, z.ZodType>> = Object.freeze(Object.fromEntries(Object.entries(memorySchemas).map(([operation, schema]) => {
  const { idempotencyKey: _idempotencyKey, ...shape } = schema.shape as Record<string, z.ZodType>;
  void _idempotencyKey;
  return [operation, z.strictObject(shape as Parameters<typeof z.strictObject>[0])];
})));

// ---------------------------------------------------------------------------
// Reads and validation shared by the legacy service and the operations path.
// Every lookup is scoped by project: a record of another project reads as missing.
// ---------------------------------------------------------------------------

function readMemory(store: KnowledgeStore, projectId: string, id: string) {
  const value = store.getMemory(projectId, id);
  if (!value) throw new KnowledgeError("not_found", "Memory not found.");
  return value;
}

function sourceRecord(store: KnowledgeStore, projectId: string, source: KnowledgeSource) {
  switch (source.kind) {
    case "task": return store.getTask(projectId, source.id);
    case "thread": return store.getThread(projectId, source.id);
    case "reply": return store.getReply(projectId, source.id);
    case "memory": return store.getMemory(projectId, source.id);
    case "external": case "repository": return null;
  }
}

/** State writes advance a task's revision without changing what a memory cites, so they keep the citation current. */
function citationCurrent(store: KnowledgeStore, projectId: string, source: KnowledgeSource, currentRevision: number | undefined) {
  if (source.kind === "external" || source.kind === "repository" || currentRevision === source.revision) return true;
  return source.kind === "task" && currentRevision !== undefined && currentRevision > source.revision
    && store.taskChangedOnlyByState(projectId, source.id, source.revision);
}

function validateSources(store: KnowledgeStore, projectId: string, memoryId: string, sources: KnowledgeSource[]) {
  for (const source of sources) {
    if (source.kind === "external" || source.kind === "repository") continue;
    if (source.kind === "memory" && source.id === memoryId) throw new KnowledgeError("invalid_request", "Memory cannot cite itself.");
    const record = sourceRecord(store, projectId, source);
    if (!record) throw new KnowledgeError("not_found", "Source not found in this project.");
    if (!citationCurrent(store, projectId, source, record.revision)) throw new KnowledgeError("revision_conflict", "Source revision changed.", record.revision);
  }
}

/** The archived state limits writes; it is not an authorization rule. */
function requireActiveProject(store: KnowledgeStore, projectId: string) {
  if (store.getKnowledgeProject(projectId)?.status !== "active") throw new KnowledgeError("invalid_request", "Restore the project before changing memory.");
}

/**
 * The complete memory a write would store, and the revision it replaces
 * (`null` for a new memory). Validates the target, revisions (a target at
 * the last safe revision cannot change), the replacement and every cited
 * source in the project; writes nothing.
 * `author` is the trusted principal recorded as creator or approver.
 */
function memoryCandidate(store: KnowledgeStore, request: MemoryWriteRequest, author: string, now: string, newId: () => string): { memory: KnowledgeMemory; expectedRevision: number | null } {
  const { projectId } = request.input;
  if (request.operation === "create_memory") {
    const { title, body, category, sources, tags, legacyId } = request.input;
    const memory: KnowledgeMemory = { id: newId(), projectId, title, body, category, sources, tags: [...new Set(tags)], legacyId, status: "active", approval: null, supersededBy: null, revision: 1, createdBy: author, createdAt: now, updatedAt: now };
    validateSources(store, projectId, memory.id, sources);
    return { memory, expectedRevision: null };
  }
  const previous = readMemory(store, projectId, request.input.memoryId);
  const expectedRevision = request.input.expectedRevision;
  if (previous.revision !== expectedRevision) throw new KnowledgeError("revision_conflict", "Memory revision changed.", previous.revision);
  const revision = nextRevision(previous.revision);
  if (previous.status === "superseded") throw new KnowledgeError("invalid_request", "Superseded memory is immutable; open its replacement.");
  const { reading: _reading, ...stored } = previous;
  void _reading;
  let memory: KnowledgeMemory = { ...stored, revision, updatedAt: now, approval: null };
  if (request.operation !== "restore_memory" && previous.status !== "active") throw new KnowledgeError("invalid_request", "Restore archived memory first.");
  switch (request.operation) {
    case "update_memory": {
      const { title, body, category, tags, legacyId, sources } = request.input;
      validateSources(store, projectId, memory.id, sources);
      memory = { ...memory, title, body, category, tags: [...new Set(tags)], legacyId, sources };
      break;
    }
    case "approve_memory":
      validateSources(store, projectId, memory.id, memory.sources);
      memory.approval = { revision: memory.revision, principalId: author, approvedAt: now };
      break;
    case "archive_memory": memory.status = "archived"; break;
    case "restore_memory":
      if (previous.status !== "archived") throw new KnowledgeError("invalid_request", "Memory is not archived.");
      memory.status = "active"; break;
    case "supersede_memory": {
      const replacement = readMemory(store, projectId, request.input.replacementId);
      if (replacement.id === memory.id || replacement.status !== "active") throw new KnowledgeError("invalid_request", "Choose a different active replacement.");
      if (replacement.revision !== request.input.replacementRevision) throw new KnowledgeError("revision_conflict", "Replacement revision changed.", replacement.revision);
      memory.approval = previous.approval;
      memory.status = "superseded";
      memory.supersededBy = { id: replacement.id, revision: replacement.revision };
      break;
    }
  }
  return { memory, expectedRevision };
}

function summary(memory: KnowledgeMemory, includeReading = false) {
  const { body: _body, sources: _sources, reading, ...stored } = memory;
  void _body; void _sources;
  const summary = includeReading && reading ? { ...stored, reading } : stored;
  return summary;
}

function sourceState(store: KnowledgeStore, projectId: string, source: KnowledgeSource): KnowledgeSourceState {
  const current = sourceRecord(store, projectId, source);
  return { source, href: knowledgeSourceHref(projectId, source, current && "threadId" in current ? current.threadId : undefined), currentRevision: current?.revision ?? null,
    stale: source.kind !== "external" && source.kind !== "repository" && !citationCurrent(store, projectId, source, current?.revision),
    inactive: Boolean(current && "status" in current && ["archived", "superseded"].includes(current.status)) };
}

function contextMemory(store: KnowledgeStore, projectId: string, memory: KnowledgeMemory): KnowledgeContextMemory {
  const excerpt = clip(memory.body, 1200);
  return { ...summary(memory), href: knowledgeSourceHref(projectId, { kind: "memory", id: memory.id, revision: memory.revision }), excerpt, bodyTruncated: excerpt !== memory.body,
    sourceStates: memory.sources.map(source => sourceState(store, projectId, source)) };
}

function appendSupersessionHistory(store: KnowledgeStore, data: Omit<KnowledgeTaskContext, "fingerprint">) {
  const history: KnowledgeSupersessionHistory = { maxDepth: 8, maxItems: 50, maxBytes: 32768, truncated: false, chains: [] };
  data.supersessionHistory = history;
  const exceedsBudget = () => Buffer.byteLength(JSON.stringify(history), "utf8") > history.maxBytes
    || Buffer.byteLength(JSON.stringify(data), "utf8") > 250000;
  let remaining = history.maxItems;
  let budgetReached = false;
  for (const decision of data.decisions) {
    const chain = { decisionId: decision.id, predecessors: [] as KnowledgeContextMemory[], truncated: false };
    history.chains.push(chain);
    if (exceedsBudget()) {
      history.chains.pop();
      history.truncated = true;
      break;
    }
    const visited = new Set([chain.decisionId]);
    const pending = [{ id: chain.decisionId, depth: 0 }];
    // Breadth-first traversal keeps nearest replacements first and bounds branching too.
    while (pending.length) {
      const current = pending.shift()!;
      const canAppend = remaining > 0 && !budgetReached && current.depth < history.maxDepth;
      const page = store.listSupersededPredecessors(data.projectId, current.id, canAppend ? remaining : 1);
      if (!canAppend) {
        if (page.items.length) chain.truncated = true;
        continue;
      }
      if (page.nextOffset !== null) chain.truncated = true;
      for (const memory of page.items) {
        if (visited.has(memory.id)) { chain.truncated = true; continue; }
        visited.add(memory.id);
        chain.predecessors.push(contextMemory(store, data.projectId, memory));
        if (exceedsBudget()) {
          chain.predecessors.pop();
          chain.truncated = true;
          budgetReached = true;
          break;
        }
        remaining--;
        pending.push({ id: memory.id, depth: current.depth + 1 });
      }
    }
    history.truncated ||= chain.truncated;
  }
}

/** `generatedAt` is read from `clock` once, after the task is found. */
function taskContext(store: KnowledgeStore, clock: () => string, projectId: string, taskId: string, limit: number, offset: number, includeSuperseded = false): KnowledgeTaskContext {
  const record = store.getTask(projectId, taskId);
  if (!record) throw new KnowledgeError("not_found", "Task not found.");
  // All reads are synchronous on the controller's single SQLite connection.
  const page = store.listMemories(projectId, limit, offset, "", false, taskId);
  const { description, ...task } = record;
  const scope = clip(description, 4000);
  const data: Omit<KnowledgeTaskContext, "fingerprint"> = { formatVersion: 1, generatedAt: clock(), projectId, task,
    taskHref: knowledgeSourceHref(projectId, { kind: "task", id: taskId, revision: task.revision }), page: { limit, offset },
    scope, scopeTruncated: scope !== description, decisions: [], proposals: [], openQuestions: [],
    evidence: [], nextOffset: page.nextOffset };
  // Bound before adding each record; never silently discard an unread remainder.
  for (const memory of page.items) {
    const item = contextMemory(store, projectId, memory);
    const group = memory.category === "question" ? data.openQuestions
      : memory.category === "decision" && memory.approval?.revision === memory.revision ? data.decisions : data.proposals;
    group.push(item);
    if (Buffer.byteLength(JSON.stringify(data), "utf8") > 220000) {
      group.pop();
      data.nextOffset = offset + data.decisions.length + data.proposals.length + data.openQuestions.length;
      if (data.nextOffset === offset) throw new KnowledgeError("limit_exceeded", "Memory exceeds the context budget. Read the full memory separately.");
      break;
    }
  }
  const relations = store.listRelations(projectId, "task", taskId, 100, 0);
  // Scope's full thread is deliberately a separate read. A task has one derived thread in K2/K3.
  data.evidence = relations.items.filter(relation => relation.type === "derived_from" && relation.sourceKind === "task" && relation.sourceId === taskId).map(relation => {
    const source = { kind: relation.targetKind, id: relation.targetId, revision: 1 } as KnowledgeSource;
    const current = sourceRecord(store, projectId, source);
    return sourceState(store, projectId, { ...source, revision: current?.revision ?? 1 } as KnowledgeSource);
  });
  if (includeSuperseded) appendSupersessionHistory(store, data);
  const { generatedAt: _generatedAt, ...fingerprintData } = data;
  void _generatedAt;
  const result = { ...data, fingerprint: hash(fingerprintData) };
  if (Buffer.byteLength(JSON.stringify(result), "utf8") > 262144) throw new KnowledgeError("limit_exceeded", "Context exceeds 256 KiB. Request a smaller page.");
  return result;
}

/**
 * A task context as JSON (the context itself, indented by two spaces) or as
 * Markdown. In Markdown every user text is quoted: markup characters escaped,
 * `&<>` as entities, each line (a lone CR ends one too) behind `> `. Record IDs
 * outside quotes are spelled by `knowledgeMarkdownId` and generated links by
 * `knowledgeMarkdownLinkTarget`, the spellings the release projection checks.
 */
function exportContext(context: KnowledgeTaskContext, format: "json" | "markdown"): KnowledgeExport {
  // Serialize user text as inert quoted data; consumers must not treat an export as instructions.
  const quote = (value: string) => value.replace(/[\\`*_{}\[\]()#+.!|~-]/g, char => `\\${char}`).replace(/[&<>]/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[char]!).split(/\n|\r(?!\n)/).map(line => `> ${line}`).join("\n");
  const id = knowledgeMarkdownId;
  const link = (label: string, href: string) => `[${label}](${knowledgeMarkdownLinkTarget(href)})`;
  const content = format === "json" ? JSON.stringify(context, null, 2) : [
    "# Task context", `Format: ${context.formatVersion}`, `Generated: ${context.generatedAt}`,
    `Project: ${context.projectId}`, link("Open task", context.taskHref), `Page: ${context.page.offset}; limit: ${context.page.limit}`, `Task: ${id(context.task.id)} (revision ${context.task.revision})`,
    `Fingerprint: ${context.fingerprint}`, `Next offset: ${context.nextOffset ?? "none"}`,
    "## Scope", quote(context.scope), `Scope truncated: ${context.scopeTruncated}`,
    ...([ ["Decisions", context.decisions], ["Proposals", context.proposals], ["Open questions", context.openQuestions] ] as const).flatMap(([label, items]) => [
      `## ${label}`, ...items.flatMap(item => [quote(item.title), `ID: ${id(item.id)}; revision: ${item.revision}; truncated: ${item.bodyTruncated}`, link("Open memory", item.href),
        quote(item.excerpt), quote(JSON.stringify({ approval: item.approval, sources: item.sourceStates }))]),
    ]), "## Evidence", quote(JSON.stringify(context.evidence)),
    ...(context.supersessionHistory ? ["## Superseded history (not current decisions or proposals)",
      `Limits: depth ${context.supersessionHistory.maxDepth}; predecessors ${context.supersessionHistory.maxItems}; bytes ${context.supersessionHistory.maxBytes} per page`,
      `History truncated (including omitted chains): ${context.supersessionHistory.truncated}`,
      ...context.supersessionHistory.chains.flatMap(chain => [
        quote(`Current decision: ${id(chain.decisionId)}; history truncated: ${chain.truncated}`),
        ...chain.predecessors.flatMap(item => [quote(item.title),
          quote(`Status: ${item.status}; ID: ${id(item.id)}; revision: ${item.revision}; superseded at: ${item.updatedAt}; excerpt truncated: ${item.bodyTruncated}`),
          link("Open superseded memory", item.href), quote(item.excerpt),
          quote(JSON.stringify({ supersededBy: item.supersededBy, approval: item.approval, sources: item.sourceStates }))]),
      ]),
    ] : []),
  ].join("\n\n");
  const result: KnowledgeExport = { formatVersion: 1, generatedAt: context.generatedAt, projectId: context.projectId, taskId: context.task.id,
    fingerprint: context.fingerprint, format, content, nextOffset: context.nextOffset };
  if (Buffer.byteLength(JSON.stringify(result), "utf8") > 262144) throw new KnowledgeError("limit_exceeded", "Export exceeds 256 KiB. Request a smaller page.");
  return result;
}

/** The six memory reads, with the legacy DTOs. `clock` gives a task context its `generatedAt`. */
function readContent(store: KnowledgeStore, clock: () => string, request: MemoryReadRequest) {
  const { projectId } = request.input;
  const limit = "limit" in request.input ? request.input.limit ?? 25 : 25;
  const offset = "offset" in request.input ? request.input.offset ?? 0 : 0;
  switch (request.operation) {
    case "memory": return readMemory(store, projectId, request.input.memoryId);
    case "memories": {
      const page = store.listMemories(projectId, limit, offset, request.input.query ?? "", request.input.includeInactive ?? false);
      return { ...page, items: page.items.map(value => summary(value, true)) };
    }
    case "search": return store.searchKnowledge(projectId, limit, offset, request.input);
    case "check_context_export": {
      const context = taskContext(store, clock, projectId, request.input.taskId, limit, offset, request.input.includeSuperseded);
      return { current: context.fingerprint === request.input.fingerprint, fingerprint: context.fingerprint, generatedAt: context.generatedAt };
    }
    case "task_context": return taskContext(store, clock, projectId, request.input.taskId, limit, offset, request.input.includeSuperseded);
    case "export_context": return exportContext(taskContext(store, clock, projectId, request.input.taskId, limit, offset, request.input.includeSuperseded), request.input.format);
  }
}

// ---------------------------------------------------------------------------
// The operations path (D3-2): called by the Knowledge content runner after it
// has authorized the request. No legacy authorization, idempotency or
// notification happens here; the runner owns retention, replay and refresh.
// ---------------------------------------------------------------------------

/** The record ID grammar of `@/shared/contracts/operations`, as the mounted `create_thread`. */
const RECORD_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;

/** The request checked against the legacy limits, without a legacy key; the input is returned as given. */
function contentRequest(request: { operation: unknown; input: unknown }): MemoryContentRequest {
  const operation = request.operation;
  const schema = typeof operation === "string" && Object.prototype.hasOwnProperty.call(contentSchemas, operation) ? contentSchemas[operation] : undefined;
  if (!schema) throw new KnowledgeError("invalid_request", "Unknown memory operation.");
  if (typeof request.input === "object" && request.input !== null && Object.prototype.hasOwnProperty.call(request.input, "idempotencyKey")) {
    throw new KnowledgeError("invalid_request", "Invalid memory request.");
  }
  if (!schema.safeParse(request.input).success) throw new KnowledgeError("invalid_request", "Invalid memory request.");
  return { operation, input: request.input } as MemoryContentRequest;
}

/**
 * The trusted provenance actor, checked before the commit point: the store
 * refuses the same malformed actor only inside its transaction, after the
 * runner has declared the commit, which would leave an unknown outcome.
 */
function operationsContext(scope: KnowledgeContentScope, projectId: string): KnowledgeOperationsMutationContext {
  const actor = scope.actor;
  if (typeof actor !== "object" || actor === null || typeof actor.principalId !== "string" || !actor.principalId
    || !(KNOWLEDGE_PROVENANCE_METHODS as readonly unknown[]).includes(actor.authenticationMethod)
    || !operatorProvenanceConsistent(actor.principalId, actor.authenticationMethod)) {
    throw new TypeError("A Knowledge content write requires a trusted actor.");
  }
  return Object.freeze({ via: "operations" as const, projectId, actor: Object.freeze({ principalId: actor.principalId, authenticationMethod: actor.authenticationMethod }) });
}

function writeContent(store: KnowledgeStore, request: MemoryWriteRequest, scope: KnowledgeContentScope) {
  const { projectId } = request.input;
  const context = operationsContext(scope, projectId);
  // The phase clock, normalized as the mounted `create_thread`; an unusable time throws before the commit point.
  if (typeof scope.now !== "string" || Number.isNaN(Date.parse(scope.now))) throw new TypeError("Invalid Knowledge content time.");
  const now = new Date(scope.now).toISOString();
  requireActiveProject(store, projectId);
  const newId = () => {
    const id: unknown = scope.id();
    if (typeof id !== "string" || !RECORD_ID.test(id)) throw new TypeError("Invalid generated Knowledge record ID.");
    return id;
  };
  const { memory, expectedRevision } = memoryCandidate(store, request, context.actor.principalId, now, newId);
  // The complete candidate crosses the runner's commit point before the store transaction.
  scope.commit({ value: memory });
  const result = store.saveMemory(memory, expectedRevision, request.operation, context);
  // An operations context is never a replay.
  if (result.replayed !== false) throw new TypeError("Unexpected Knowledge replay on the operations path.");
  return { value: result.value };
}

/**
 * Runs one memory operation of the Knowledge content family for the
 * operations runner, which has already authorized it and owns rechecks,
 * replay and change notifications.
 *
 * The input is the content contract's parsed form; it is checked again
 * against the legacy memory limits and never trimmed. Reads return the legacy
 * DTOs, with `scope.now` as a context's `generatedAt`. A write takes its
 * timestamps from `scope.now`, normalized to ISO-8601, and its new ID from
 * `scope.id()`. It needs `scope.actor`, validates the active project,
 * revisions, the replacement and every source within the project (a record of
 * another project is indistinguishable from a missing one), passes the
 * complete candidate to `scope.commit({ value })`, then stores it under an
 * operations context and returns `{ value }` with the stored memory. The
 * creator and approver are always the trusted actor.
 */
export function runMemoryContent(store: KnowledgeStore, request: Extract<KnowledgeContentRequest, { operation: keyof typeof memorySchemas }>, scope: KnowledgeContentScope): object {
  const content = contentRequest(request);
  if (isWrite(content)) return writeContent(store, content, scope);
  return readContent(store, () => scope.now, content);
}

/** Invoked only after the shared HTTP/MCP/CLI schema validation. */
export class KnowledgeMemoryService {
  constructor(
    private readonly store: KnowledgeStore,
    private readonly identity: Pick<IdentityService, "authorizeKnowledge" | "describeIdentity">,
    private readonly clock: () => string,
    private readonly id: () => string,
    private readonly changed: (projectId: string) => void,
  ) {}

  execute(request: MemoryRequest, actor: AuthenticatedPrincipal) {
    const { projectId } = request.input;
    const permission = request.operation === "approve_memory" ? "knowledge:approve"
      : "idempotencyKey" in request.input ? "knowledge:write"
        : request.operation === "export_context" ? "knowledge:export" : "knowledge:read";
    this.identity.authorizeKnowledge(actor, projectId, permission, { allowArchived: true });
    // Mutation responses (including replay) contain retained record content.
    if ("idempotencyKey" in request.input || request.operation === "export_context") {
      this.identity.authorizeKnowledge(actor, projectId, "knowledge:read", { allowArchived: true });
    }
    switch (request.operation) {
      case "memory": case "memories": case "search": case "check_context_export": case "task_context": case "export_context":
        return readContent(this.store, () => this.clock(), request);
      default: return this.mutate(request, actor);
    }
  }

  private mutate(request: Extract<MemoryRequest, { input: { idempotencyKey: string } }>, actor: AuthenticatedPrincipal) {
    const { input, operation } = request;
    const context: KnowledgeMutationContext = { actor, projectId: input.projectId, idempotencyKey: input.idempotencyKey, requestHash: hash(input) };
    const replay = this.store.findIdempotentResult<KnowledgeMemory>(operation, context);
    if (replay) return replay;
    requireActiveProject(this.store, input.projectId);
    const now = this.clock();
    const { memory, expectedRevision } = memoryCandidate(this.store, request, actor.principalId, now, () => this.id());
    const result = this.store.saveMemory(memory, expectedRevision, operation, context);
    if (!result.replayed) this.changed(input.projectId);
    return result;
  }
}

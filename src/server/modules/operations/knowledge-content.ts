import type { KnowledgeContentScope } from "@/server/modules/knowledge";
import {
  isKnowledgeContentWrite, knowledgeContentNames, parseKnowledgeContent, type KnowledgeContentName, type KnowledgeContentRequest,
} from "@/shared/contracts/knowledge-content";
import { projectId as contractProjectId, type ListenerKind, type ProjectId, type ProjectPermission } from "@/shared/contracts/operations";
import { trustedAuthor, verifyAuthorRow } from "./author";
import { OperationError, portFailure } from "./errors";
import { KNOWLEDGE_RECORD_KINDS, knowledgeRecordRef, type KnowledgeRecordRefKind } from "./knowledge-record";
import { memoryPublicKeys, projectMemoryResult } from "./knowledge-memory-projection";
import { projectRecordResult, recordPublicKeys } from "./knowledge-record-projection";
import type { AdmittedCommitScope, AnyOperation, MutationOperation, PhaseScope, ReadOperation } from "./operation";
import { canonicalJson, releaseValue, serializeRelease, type ReleaseContext } from "./release";
import { allOf, onProject, sameProject, type OperationRequirement, type Requirement, type ResolvedResources, type ResourceRef } from "./requirements";
import { absorb, isThenable } from "./synchronous";

/**
 * The Knowledge content family on the operations surface (D3-2a): rows 7.1 to
 * 7.12 and 7.15 to 7.29 of dispositions section 5.7, without the mounted
 * `knowledge.create_thread` (`knowledge-writes.ts`). Mounted (D3-2b): the
 * composition (`buildOperationsRuntime`) builds the definitions once over
 * bootstrap's ports and registers all 26 in every supported mode; every
 * listener but the worker serves them.
 *
 * Every definition is keyed by its suffix (`memories`, `create_memory`, ...)
 * and has the ID `knowledge.<suffix>`. Input is validated once by
 * `parseKnowledgeContent`; the parsed request is the operation's input and is
 * handed unchanged to `ports.execute` (bootstrap: `runKnowledgeContent` over
 * the owner's store, translating only `KnowledgeError` to `OperationError` and
 * passing every other throw, the runner's own included, unchanged).
 *
 * Section 3.8 as implemented here:
 *
 * - Every operation takes the `project` slot. A named record takes the
 *   `record` slot (a `knowledge_record` reference of its own kind in the
 *   input's project) and a superseding memory also `replacement`; the
 *   requirement then adds `same_project` across `project` and those slots, so
 *   a foreign record is `not_found` even to a caller who reads both projects.
 *   Nested citations, sources and evidence are not slots: the domain checks
 *   them in the input's project before the write.
 * - Reads require `knowledge:read`; `export_context` also `knowledge:export`.
 *   Writes require `knowledge:write` (`approve_memory`: `knowledge:approve`)
 *   and `knowledge:read`, because the response carries the retained content.
 *   Approval is human-only (`agents: false`) with a fresh login.
 * - The archived project state limits writes (`conflict`/`project_archived`),
 *   never reads. It is not an authorization rule.
 * - Writes are admitted, retained mutations with a declared commit point. No
 *   write declares a transition: a content revision changes no resource's
 *   project mapping.
 * - The author is the phase's trusted author, verified against its stored row
 *   before anything can commit; input never names it.
 * - `scope.commit(candidate)` (the Knowledge module's commit) projects and
 *   strictly serializes the candidate and bounds the retained record (result
 *   plus resources) and the released result before the runner's commit point:
 *   a candidate over a bound is `payload_too_large` with nothing started. The
 *   store's answer must then equal the candidate.
 * - Change notification follows a fresh success only, never a replay.
 * - Reads and writes release through the same projection.
 */

/** Bound of one retained record's JSON (result and resources), as the idempotency store (`IDEMPOTENCY_RECORD_BYTES`). */
export const KNOWLEDGE_CONTENT_RETAINED_BYTES = 256 * 1024;
/** Bound of one released result's JSON: the response ceiling. */
export const KNOWLEDGE_CONTENT_RELEASED_BYTES = 256 * 1024;

/** The facts and the one call this family needs; bootstrap connects them. Every call is synchronous. */
export interface KnowledgeContentPorts {
  /** The stored status of the Knowledge project (`active` or `archived`), or null. */
  projectStatus(projectId: string): unknown;
  /** The stored `{ kind, status }` of a principal, or null. */
  principal(id: string): unknown;
  /** A new record ID (`randomUUID` in production). */
  id(): string;
  /**
   * Notifies subscribers that the project's Knowledge changed. Total: a failure
   * stays inside the adapter; offline it is a no-op. Called exactly once after
   * a fresh success, never on a replay, with the ID of the operation that wrote.
   */
  changed(projectId: ProjectId, operationId: string): void;
  /**
   * `runKnowledgeContent` over the store. Throws `OperationError` for a
   * translated `KnowledgeError` and passes every other throw unchanged.
   */
  execute(request: KnowledgeContentRequest, scope: KnowledgeContentScope): object;
}

/** The record slot of one operation: which input field names it and of which kind. */
type RecordSlot =
  | { field: string; kind: KnowledgeRecordRefKind }
  /** `relations` and `history`: the kind is the input's `recordKind`. */
  | { field: "recordId"; kind: "input" };

interface Spec {
  record?: RecordSlot;
  /** `supersede_memory` only: the replacement memory. */
  replacement?: { field: string; kind: KnowledgeRecordRefKind };
  /** The project permission a write needs besides `knowledge:read`, or a read's extra permission. */
  permission?: ProjectPermission;
  /** Human-only with a fresh login. */
  sensitive?: true;
  /** A task context: `generatedAt` is a display time held across one MCP request's release phases. */
  context?: true;
}

const memory: RecordSlot = { field: "memoryId", kind: "memory" };
const task: RecordSlot = { field: "taskId", kind: "task" };
const thread: RecordSlot = { field: "threadId", kind: "thread" };
const named: RecordSlot = { field: "recordId", kind: "input" };

/** Section 3.8 per operation. Writes are told apart by the shared contract (`isKnowledgeContentWrite`), checked against `permission`. */
const SPECS: Readonly<Record<KnowledgeContentName, Spec>> = Object.freeze({
  memories: {},
  memory: { record: memory },
  create_memory: { permission: "knowledge:write" },
  update_memory: { record: memory, permission: "knowledge:write" },
  approve_memory: { record: memory, permission: "knowledge:approve", sensitive: true },
  archive_memory: { record: memory, permission: "knowledge:write" },
  restore_memory: { record: memory, permission: "knowledge:write" },
  supersede_memory: { record: memory, replacement: { field: "replacementId", kind: "memory" }, permission: "knowledge:write" },
  search: {},
  task_context: { record: task, context: true },
  check_context_export: { record: task, context: true },
  export_context: { record: task, permission: "knowledge:export", context: true },
  threads: {},
  reply: { record: { field: "replyId", kind: "reply" } },
  thread: { record: thread },
  replies: { record: thread },
  tasks: {},
  task: { record: task },
  relations: { record: named },
  history: { record: named },
  create_reply: { record: thread, permission: "knowledge:write" },
  create_task: { permission: "knowledge:write" },
  task_from_thread: { record: thread, permission: "knowledge:write" },
  update_task: { record: task, permission: "knowledge:write" },
  task_state: { record: task },
  update_task_state: { record: task, permission: "knowledge:write" },
});

/** Rows 7.1 to 7.12: memories, search and task contexts. The rest are threads, replies, tasks, relations, history and task states. */
const MEMORY_FAMILY: ReadonlySet<KnowledgeContentName> = new Set<KnowledgeContentName>([
  "memories", "memory", "create_memory", "update_memory", "approve_memory", "archive_memory", "restore_memory", "supersede_memory",
  "search", "task_context", "check_context_export", "export_context",
]);

/** H (API on TCP and the unix socket), MCP and CLI: never the worker listener. */
const EXCLUDED: readonly ListenerKind[] = Object.freeze(["worker"] as const);
/** The record ID grammar of new IDs, as `knowledge.create_thread`. */
const NEW_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;

const corrupt = (reason: string) => new OperationError("internal", reason);
const tooLarge = (reason: string) => new OperationError("payload_too_large", reason);
const utf8 = (text: string) => Buffer.byteLength(text, "utf8");
const own = (source: unknown, key: string): unknown => {
  if (typeof source !== "object" || source === null) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  return descriptor && "value" in descriptor ? descriptor.value : undefined;
};

/** A synchronous port answer; a throw or thenable is `internal`/`reason`. */
function port<T>(call: () => T, reason: string): T {
  let value: T;
  try { value = call(); } catch (error) { throw portFailure(error, reason); }
  if (isThenable(value)) { absorb(value); throw corrupt(reason); }
  return value;
}

/** The single projection of every result of `name`, reads and writes alike. */
function projector(name: KnowledgeContentName): { keys: readonly string[]; project(value: unknown, resources: ResolvedResources): Record<string, unknown> } {
  if (MEMORY_FAMILY.has(name)) return { keys: memoryPublicKeys(name), project: (value, resources) => projectMemoryResult(name, value, resources) };
  return { keys: recordPublicKeys(name), project: (value, resources) => projectRecordResult(name, value, resources) };
}

function requirementOf(name: KnowledgeContentName, spec: Spec, write: boolean): OperationRequirement {
  const parts: Requirement[] = [];
  if (spec.permission) parts.push(onProject(spec.permission, "project"));
  parts.push(onProject("knowledge:read", "project"));
  const slots = ["project", ...(spec.record ? ["record"] : []), ...(spec.replacement ? ["replacement"] : [])];
  if (slots.length > 1) parts.push(sameProject(...slots));
  if (write !== (spec.permission !== undefined && spec.permission !== "knowledge:export")) throw new TypeError(`Inconsistent Knowledge content specification: ${name}.`);
  return Object.freeze({
    require: parts.length === 1 ? parts[0] : allOf(...parts),
    ...(spec.sensitive ? { agents: false as const, freshLogin: true as const } : {}),
  });
}

/** The input's project, in the contract grammar; the shared parser already enforced it. */
function projectOf(request: KnowledgeContentRequest): ProjectId {
  return contractProjectId(own(request.input, "projectId"));
}

function resourcesOf(request: KnowledgeContentRequest, spec: Spec): Readonly<Record<string, ResourceRef>> {
  const project = projectOf(request);
  const refs: Record<string, ResourceRef> = { project: { kind: "project", id: project } };
  if (spec.record) {
    const kind: unknown = spec.record.kind === "input" ? own(request.input, "recordKind") : spec.record.kind;
    if (!(KNOWLEDGE_RECORD_KINDS as readonly unknown[]).includes(kind)) throw new TypeError("Invalid Knowledge record kind.");
    refs.record = knowledgeRecordRef(project, kind as KnowledgeRecordRefKind, own(request.input, spec.record.field) as string);
  }
  if (spec.replacement) refs.replacement = knowledgeRecordRef(project, spec.replacement.kind, own(request.input, spec.replacement.field) as string);
  return refs;
}

function parserOf(name: KnowledgeContentName): (raw: unknown) => KnowledgeContentRequest {
  return raw => {
    const request = parseKnowledgeContent(name, raw);
    if (request.operation !== name) throw new TypeError("Mismatched Knowledge content request.");
    return request;
  };
}

/** The phase clock as ISO-8601; an unusable time is an untyped failure. */
const iso = (now: number): string => new Date(now).toISOString();

/** A synchronous `execute` answer that is an object; anything else is `internal`/`invalid_knowledge_result`. Throws pass unchanged. */
function executed(ports: KnowledgeContentPorts, request: KnowledgeContentRequest, scope: KnowledgeContentScope): object {
  const value: unknown = ports.execute(request, scope);
  if (isThenable(value)) { absorb(value); throw corrupt("knowledge_not_synchronous"); }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw corrupt("invalid_knowledge_result");
  return value;
}

/** JSON text of the strict serialization; anything outside the release domain is `internal`/`reason`. */
function strictJson(value: unknown, reason: string): string {
  let plain: unknown;
  try { plain = serializeRelease(value); } catch { throw corrupt(reason); }
  return JSON.stringify(plain);
}

function readOperation(name: KnowledgeContentName, spec: Spec, ports: KnowledgeContentPorts): ReadOperation<KnowledgeContentRequest, object, Record<string, unknown>> {
  const { keys, project } = projector(name);
  /**
   * A task context's `generatedAt` per MCP request. The MCP transport reads
   * twice under one request signal (the staged envelope, then a fresh read
   * that must project the same value), so the first phase's display time is
   * held for that signal. Only the context's display time: the phase's own
   * clock still drives every decision, and the context fingerprint excludes
   * `generatedAt`, so `check_context_export` compares fresh state.
   */
  const displayTimes = spec.context ? new WeakMap<AbortSignal, string>() : null;
  const displayNow = (scope: PhaseScope): string => {
    const fresh = iso(scope.now);
    const signal: unknown = scope.signal;
    if (!displayTimes || scope.authority.listener !== "mcp" || !(signal instanceof AbortSignal)) return fresh;
    const held = displayTimes.get(signal);
    if (held !== undefined) return held;
    displayTimes.set(signal, fresh);
    return fresh;
  };
  return {
    id: `knowledge.${name}`,
    kind: "read",
    excludedListeners: EXCLUDED,
    requirement: requirementOf(name, spec, false),
    parse: parserOf(name),
    resources: request => resourcesOf(request, spec),
    read(request: KnowledgeContentRequest, scope: PhaseScope): object {
      // Archived projects stay readable. A read never creates a record or crosses a commit point.
      const content: KnowledgeContentScope = Object.freeze({
        now: displayNow(scope),
        id(): string { throw corrupt("read_requested_id"); },
        commit(): void { throw corrupt("read_committed"); },
      });
      return executed(ports, request, content);
    },
    publicKeys: keys,
    project(result: object, release: ReleaseContext) {
      return project(result, release.resources);
    },
  };
}

function writeOperation(name: KnowledgeContentName, spec: Spec, ports: KnowledgeContentPorts): MutationOperation<KnowledgeContentRequest, object, Record<string, unknown>> {
  const { keys, project } = projector(name);
  /** The candidate's checks before the commit point: projection, strict serialization and both bounds. Returns its canonical text. */
  const admitCandidate = (candidate: unknown, resources: ResolvedResources): string => {
    if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) throw corrupt("invalid_knowledge_candidate");
    const text = strictJson(candidate, "invalid_knowledge_candidate");
    const retained = utf8(text) + utf8(strictJson(resources, "invalid_knowledge_resources"));
    if (retained > KNOWLEDGE_CONTENT_RETAINED_BYTES) throw tooLarge("result_too_large");
    // The candidate exactly as it will be released: the projector's DTO checks, then the release point's serializer and allowlist.
    const released = releaseValue<Record<string, unknown>>(project(JSON.parse(text) as unknown, resources), keys);
    if (utf8(JSON.stringify(released)) > KNOWLEDGE_CONTENT_RELEASED_BYTES) throw tooLarge("response_too_large");
    // Canonical text of the checked copy: the candidate is read once, by the strict serializer.
    return canonicalJson(JSON.parse(text) as unknown);
  };
  return {
    id: `knowledge.${name}`,
    kind: "mutation",
    excludedListeners: EXCLUDED,
    requirement: requirementOf(name, spec, true),
    retain: true,
    parse: parserOf(name),
    resources: request => resourcesOf(request, spec),
    effect: {
      mode: "admitted",
      commitPoint: "declared",
      run(request: KnowledgeContentRequest, scope: AdmittedCommitScope): object {
        // 1. The archived state limits writes; it is not an authorization rule.
        const status = port(() => ports.projectStatus(projectOf(request)), "project_read_failed");
        if (status === "archived") throw new OperationError("conflict", "project_archived");
        if (status !== "active") throw corrupt("invalid_stored_project");
        // 2. The author: the phase's trusted author, verified against its stored row before anything can commit.
        const author = trustedAuthor(scope.authority);
        verifyAuthorRow(author, port(() => ports.principal(author.principalId), "principal_read_failed"));
        const now = iso(scope.now);
        // A holder, not a local: the commit closure sets it, and narrowing must not assume it stays null.
        const held: { candidate: string | null } = { candidate: null };
        const content: KnowledgeContentScope = Object.freeze({
          now,
          actor: Object.freeze({ principalId: author.principalId, authenticationMethod: author.authenticationMethod }),
          id(): string {
            const id = port(() => ports.id(), "record_id_failed");
            if (typeof id !== "string" || !NEW_ID.test(id)) throw corrupt("record_id_failed");
            return id;
          },
          // 3. The commit point, once, after the candidate passed every check of the release and the retained record.
          commit(candidate: object): void {
            if (held.candidate !== null) throw corrupt("commit_repeated");
            const canonical = admitCandidate(candidate, scope.resources);
            scope.commit();
            held.candidate = canonical;
          },
        });
        // 4. The service's invariants and its one store call. Every throw passes unchanged: before the
        //    commit point a typed refusal keeps its category, after it the outcome is unknown.
        const result = executed(ports, request, content);
        if (held.candidate === null) throw corrupt("commit_point_not_declared");
        // The store's answer is what was checked and will be retained: equal plain data, whatever its key order.
        let answered: string;
        try { answered = canonicalJson(result); } catch { throw corrupt("invalid_knowledge_result"); }
        if (answered !== held.candidate) throw corrupt("knowledge_result_mismatch");
        return result;
      },
    },
    finalize(request, outcome) {
      // A replay never reaches here; a missed refresh never turns a durable write into an unknown one (the port is total).
      if (outcome.ok) ports.changed(projectOf(request), `knowledge.${name}`);
    },
    publicKeys: keys,
    project(result: object, release: ReleaseContext) {
      return project(result, release.resources);
    },
  };
}

/**
 * The resource slots of a request resolved in the request's own project, as
 * the runner resolves them for any answer it can release: every slot of a
 * content operation must belong to that project (`same_project`), so a
 * record elsewhere is `not_found` and never projected.
 */
function resolvedInOwnProject(refs: Readonly<Record<string, ResourceRef>>): ResolvedResources {
  const project = own(refs, "project") as ResourceRef | undefined;
  if (project === undefined || project.kind !== "project") throw corrupt("invalid_projection");
  const projectId = contractProjectId(project.id);
  const resolved = Object.create(null) as Record<string, ResolvedResources[string]>;
  for (const [slot, ref] of Object.entries(refs)) resolved[slot] = Object.freeze({ ref, projectId, version: 0, relation: null });
  return Object.freeze(resolved);
}

/**
 * Whether `value` is exactly the result `knowledge.<name>` releases for
 * `input` (D3-2b): the operator CLI checks a private socket reply with it
 * before printing anything. Pure: the shared parser of the operation, its
 * resource slots resolved in the input's own project, its single projection
 * (the one reads and writes release through) and its release allowlist must
 * reproduce `value` unchanged, compared as canonical JSON. No definition,
 * registry, port or authority is constructed or consulted.
 *
 * False, never a throw, for an unknown name, an input the operation refuses
 * (an embedded key, an unknown field), a result about another project or
 * record, a field outside the allowlist, a missing or changed field, or a
 * value outside the release domain.
 */
export function isReleasedKnowledgeContentResult(name: KnowledgeContentName, input: unknown, value: unknown): boolean {
  if (typeof name !== "string" || !Object.prototype.hasOwnProperty.call(SPECS, name)) return false;
  try {
    const request = parserOf(name)(input);
    const resources = resolvedInOwnProject(resourcesOf(request, SPECS[name]));
    const { keys, project } = projector(name);
    const released = releaseValue<Record<string, unknown>>(project(value, resources), keys);
    return canonicalJson(released) === canonicalJson(value);
  } catch {
    return false;
  }
}

/**
 * The 26 frozen definitions, keyed by suffix, over bootstrap's ports. Throws
 * `TypeError` for incomplete ports.
 */
export function createKnowledgeContentOperations(ports: KnowledgeContentPorts): Readonly<Record<KnowledgeContentName, AnyOperation>> {
  if (typeof ports?.projectStatus !== "function" || typeof ports.principal !== "function" || typeof ports.id !== "function"
    || typeof ports.changed !== "function" || typeof ports.execute !== "function") {
    throw new TypeError("Invalid knowledge content ports.");
  }
  const operations = {} as Record<KnowledgeContentName, AnyOperation>;
  for (const name of knowledgeContentNames) {
    const spec = SPECS[name];
    operations[name] = Object.freeze(isKnowledgeContentWrite(name) ? writeOperation(name, spec, ports) : readOperation(name, spec, ports));
  }
  return Object.freeze(operations);
}

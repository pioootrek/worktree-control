import { createHash } from "node:crypto";
import type { KnowledgeAttachmentScope } from "@/server/modules/knowledge";
import type { KnowledgeAttachment, KnowledgeAttachmentPreflight, KnowledgeLimitViolation } from "@/shared/contracts/knowledge-attachments";
import {
  isKnowledgeAttachmentWrite, knowledgeAttachmentDecodedBytes, knowledgeAttachmentNames, parseKnowledgeAttachment,
  type KnowledgeAttachmentInput, type KnowledgeAttachmentName, type KnowledgeAttachmentRequest,
} from "@/shared/contracts/knowledge-attachment-operations";
import { projectId as contractProjectId, type ListenerKind, type ProjectId, type ProjectPermission } from "@/shared/contracts/operations";
import { trustedAuthor, verifyAuthorRow } from "./author";
import { OperationError, portFailure } from "./errors";
import { attachmentPublicKeys, projectAttachmentResult } from "./knowledge-attachment-projection";
import { KNOWLEDGE_RECORD_KINDS, knowledgeRecordRef, type KnowledgeRecordRefKind } from "./knowledge-record";
import type { AdmittedCommitScope, AnyOperation, MutationOperation, PhaseScope, ReadOperation } from "./operation";
import { canonicalJson, releaseValue, serializeRelease, type ReleaseContext } from "./release";
import { allOf, onProject, sameProject, type OperationRequirement, type Requirement, type ResolvedResources, type ResourceRef } from "./requirements";
import { absorb, isThenable } from "./synchronous";

/**
 * The Knowledge attachment family on the operations surface (D3-2c): rows
 * 7.33 to 7.37 of dispositions section 5.7. The bootstrap composition
 * constructs them once and registers them for the API, MCP and CLI; the
 * operator CLI confirms a socket reply with
 * {@link isReleasedKnowledgeAttachmentResult}.
 *
 * Every definition is keyed by its suffix (`attachments`, `create_attachment`,
 * ...) and has the ID `knowledge.<suffix>`. Input is validated once by
 * `parseKnowledgeAttachment`; the parsed request is the operation's input and
 * is handed unchanged to `ports.execute` (bootstrap: the attachment service
 * over the owner's store, translating only a `KnowledgeError` and the
 * module's typed `KnowledgeAttachmentFault` to a fixed `OperationError` and
 * passing every other throw, the runner's own included, unchanged). The
 * upload's idempotency key is the runner's request key, not
 * an input field: the runner owns replay.
 *
 * Section 3.8 as implemented here:
 *
 * | Operation | Slots | Requirement |
 * | --- | --- | --- |
 * | `attachments` | `project` | `attachments:read` |
 * | `attachment_policy` | `project` | `attachments:read` |
 * | `check_attachment_batch` | `project`, `record` (the input's kind) | `allOf(attachments:write, attachments:read, same_project)` |
 * | `attachment` | `project`, `record` (kind `attachment`) | `allOf(attachments:read, same_project)` |
 * | `create_attachment` | `project`, `record` (the input's kind) | `allOf(attachments:write, same_project)` |
 *
 * A record slot is a `knowledge_record` reference in the input's project;
 * `same_project` across it and `project` makes a foreign record `not_found`
 * even to a caller who reads both projects. The worker listener serves none.
 *
 * - The archived project state refuses the batch check and the upload
 *   (`conflict`/`project_archived`), never the other reads. It is not an
 *   authorization rule.
 * - The upload is an admitted, retained mutation with a declared commit
 *   point and no transition. Its author is the phase's trusted author,
 *   verified against its stored row before the domain runs; input never
 *   names it.
 * - The upload's authorization recheck is the runner's
 *   `recheckAttachment`: the domain calls `scope.recheck()` before its
 *   commit point and again inside its metadata transaction, and both are
 *   required. A runner without it fails closed before anything starts.
 * - `scope.commit(candidate)` strictly serializes and projects the candidate
 *   (the projection bounds the released response) and bounds the retained
 *   record (result plus resources) before the runner's commit point: a
 *   candidate over a bound is `payload_too_large` with nothing started. The
 *   store's answer must then equal the candidate.
 * - The batch check's committed-retry lookup is the runner's
 *   `attachmentRetry`: an already authorized retained upload of the same
 *   principal and target under one key, or null. Its value is projected as
 *   an upload result with the phase's resources before the domain sees it.
 * - Change notification follows a fresh upload success only, never a replay.
 * - Reads and the upload release through the same projection.
 */

/** Bound of one retained record's JSON (result and resources), as the idempotency store (`IDEMPOTENCY_RECORD_BYTES`). */
export const KNOWLEDGE_ATTACHMENT_RETAINED_BYTES = 256 * 1024;

/** The facts and the one call this family needs; bootstrap connects them. Every call is synchronous. */
export interface KnowledgeAttachmentPorts {
  /** The stored status of the Knowledge project (`active` or `archived`), or null. */
  projectStatus(projectId: string): unknown;
  /** The stored `{ kind, status }` of a principal, or null. */
  principal(id: string): unknown;
  /** A new attachment ID (`randomUUID` in production). */
  id(): string;
  /**
   * Notifies subscribers that the project's Knowledge changed. Total: a failure
   * stays inside the adapter; offline it is a no-op. Called exactly once after
   * a fresh upload success, never on a replay, with the ID of the operation.
   */
  changed(projectId: ProjectId, operationId: string): void;
  /**
   * The attachment service over the store. Throws `OperationError` for a
   * translated `KnowledgeError` or `KnowledgeAttachmentFault` and passes
   * every other throw unchanged.
   */
  execute(request: KnowledgeAttachmentRequest, scope: KnowledgeAttachmentScope): object;
}

/** The record slot of one operation: which input field names it and of which kind. */
type RecordSlot =
  | { field: "attachmentId"; kind: "attachment" }
  /** The attachment target: the kind is the input's `recordKind`. */
  | { field: "recordId"; kind: "input" };

interface Spec {
  record?: RecordSlot;
  /** The project permissions, all required on `project`. */
  permissions: readonly ProjectPermission[];
  /** The archived project state refuses it. */
  active?: true;
  /** It may look up committed upload retries (`check_attachment_batch`). */
  retry?: true;
}

const target: RecordSlot = { field: "recordId", kind: "input" };

/** Section 3.8 per operation. The write is told apart by the shared contract (`isKnowledgeAttachmentWrite`). */
const SPECS: Readonly<Record<KnowledgeAttachmentName, Spec>> = Object.freeze({
  attachments: { permissions: ["attachments:read"] },
  attachment_policy: { permissions: ["attachments:read"] },
  check_attachment_batch: { record: target, permissions: ["attachments:write", "attachments:read"], active: true, retry: true },
  attachment: { record: { field: "attachmentId", kind: "attachment" }, permissions: ["attachments:read"] },
  create_attachment: { record: target, permissions: ["attachments:write"], active: true },
});

/** H (API on TCP and the unix socket), MCP and CLI: never the worker listener. */
const EXCLUDED: readonly ListenerKind[] = Object.freeze(["worker"] as const);
/** The record ID grammar of new IDs, as `knowledge.create_thread`. */
const NEW_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const UPLOAD = "create_attachment" as const satisfies KnowledgeAttachmentName;

const corrupt = (reason: string) => new OperationError("internal", reason);
const tooLarge = (reason: string) => new OperationError("payload_too_large", reason);
const utf8 = (text: string) => Buffer.byteLength(text, "utf8");
const own = (source: unknown, key: string): unknown => {
  if (typeof source !== "object" || source === null) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  return descriptor && "value" in descriptor ? descriptor.value : undefined;
};
const isRecordObject = (value: unknown): value is object => typeof value === "object" && value !== null && !Array.isArray(value);

/** A synchronous port answer; a throw or thenable is `internal`/`reason`. */
function port<T>(call: () => T, reason: string): T {
  let value: T;
  try { value = call(); } catch (error) { throw portFailure(error, reason); }
  if (isThenable(value)) { absorb(value); throw corrupt(reason); }
  return value;
}

/** A synchronous runner answer: its throws (typed denials) pass unchanged, a thenable is `internal`/`reason`. */
function synchronousCall<T>(call: () => T, reason: string): T {
  const value = call();
  if (isThenable(value)) { absorb(value); throw corrupt(reason); }
  return value;
}

function requirementOf(name: KnowledgeAttachmentName, spec: Spec, write: boolean): OperationRequirement {
  if (write !== (name === UPLOAD) || spec.permissions.length === 0) throw new TypeError(`Inconsistent Knowledge attachment specification: ${name}.`);
  const parts: Requirement[] = spec.permissions.map(permission => onProject(permission, "project"));
  if (spec.record) parts.push(sameProject("project", "record"));
  return Object.freeze({ require: parts.length === 1 ? parts[0] : allOf(...parts) });
}

/** The input's project, in the contract grammar; the shared parser already enforced it. */
function projectOf(request: KnowledgeAttachmentRequest): ProjectId {
  return contractProjectId(own(request.input, "projectId"));
}

function resourcesOf(request: KnowledgeAttachmentRequest, spec: Spec): Readonly<Record<string, ResourceRef>> {
  const project = projectOf(request);
  const refs: Record<string, ResourceRef> = { project: { kind: "project", id: project } };
  if (spec.record) {
    const kind: unknown = spec.record.kind === "input" ? own(request.input, "recordKind") : spec.record.kind;
    if (!(KNOWLEDGE_RECORD_KINDS as readonly unknown[]).includes(kind)) throw new TypeError("Invalid Knowledge record kind.");
    refs.record = knowledgeRecordRef(project, kind as KnowledgeRecordRefKind, own(request.input, spec.record.field) as string);
  }
  return refs;
}

function parserOf(name: KnowledgeAttachmentName): (raw: unknown) => KnowledgeAttachmentRequest {
  return raw => {
    const request = parseKnowledgeAttachment(name, raw);
    if (request.operation !== name) throw new TypeError("Mismatched Knowledge attachment request.");
    return request;
  };
}

/** The phase clock as ISO-8601; an unusable time is an untyped failure. */
const iso = (now: number): string => new Date(now).toISOString();

/** The archived state limits the batch check and the upload; it is not an authorization rule. */
function requireActive(ports: KnowledgeAttachmentPorts, request: KnowledgeAttachmentRequest): void {
  const status = port(() => ports.projectStatus(projectOf(request)), "project_read_failed");
  if (status === "archived") throw new OperationError("conflict", "project_archived");
  if (status !== "active") throw corrupt("invalid_stored_project");
}

/** A synchronous `execute` answer that is an object; anything else is `internal`/`invalid_knowledge_result`. Throws pass unchanged. */
function executed(ports: KnowledgeAttachmentPorts, request: KnowledgeAttachmentRequest, scope: KnowledgeAttachmentScope): object {
  const value: unknown = ports.execute(request, scope);
  if (isThenable(value)) { absorb(value); throw corrupt("knowledge_not_synchronous"); }
  if (!isRecordObject(value)) throw corrupt("invalid_knowledge_result");
  return value;
}

/** JSON text of the strict serialization; anything outside the release domain is `internal`/`reason`. */
function strictJson(value: unknown, reason: string): string {
  let plain: unknown;
  try { plain = serializeRelease(value); } catch { throw corrupt(reason); }
  return JSON.stringify(plain);
}

/** The single projection of every result of `name`, reads and the upload alike, through the release allowlist. */
function released(name: KnowledgeAttachmentName, value: unknown, resources: ResolvedResources): Record<string, unknown> {
  return releaseValue<Record<string, unknown>>(projectAttachmentResult(name, value, resources), attachmentPublicKeys(name));
}

/**
 * The batch check's committed-retry lookup. The runner answers the retained
 * upload result of this principal for `key` on the same target, already
 * authorized, or null. Its strict copy is projected as an upload result with
 * the phase's resources, so a retained result about another target or
 * outside the upload's DTO is a fault, never a retry; the domain gets the
 * projected attachment.
 */
function retryLookup(scope: PhaseScope): (key: string) => KnowledgeAttachment | null {
  // Optional on the shared scope: the runner lends it to this read's phases only.
  const lookup = scope.attachmentRetry;
  if (typeof lookup !== "function") throw corrupt("attachment_retry_unavailable");
  return key => {
    if (typeof key !== "string") throw corrupt("invalid_attachment_retry_key");
    const retained: unknown = synchronousCall(() => lookup.call(scope, key), "attachment_retry_not_synchronous");
    if (retained === null) return null;
    if (!isRecordObject(retained)) throw corrupt("invalid_attachment_retry");
    const copy = JSON.parse(strictJson(retained, "invalid_attachment_retry")) as unknown;
    const attachment = own(released(UPLOAD, copy, scope.resources), "value");
    if (!isRecordObject(attachment)) throw corrupt("invalid_attachment_retry");
    return attachment as KnowledgeAttachment;
  };
}

function readOperation(name: KnowledgeAttachmentName, spec: Spec, ports: KnowledgeAttachmentPorts): ReadOperation<KnowledgeAttachmentRequest, object, Record<string, unknown>> {
  return {
    id: `knowledge.${name}`,
    kind: "read",
    excludedListeners: EXCLUDED,
    requirement: requirementOf(name, spec, false),
    parse: parserOf(name),
    resources: request => resourcesOf(request, spec),
    read(request: KnowledgeAttachmentRequest, scope: PhaseScope): object {
      // Archived projects stay readable, except for the batch check: it admits new data. A read never creates a record or crosses a commit point.
      const retry = spec.retry ? retryLookup(scope) : null;
      if (spec.active) requireActive(ports, request);
      const content: KnowledgeAttachmentScope = Object.freeze({
        now: iso(scope.now),
        id(): string { throw corrupt("read_requested_id"); },
        commit(): void { throw corrupt("read_committed"); },
        recheck(): void { throw corrupt("read_rechecked"); },
        retry(key: string): KnowledgeAttachment | null {
          if (retry === null) throw corrupt("read_requested_retry");
          return retry(key);
        },
      });
      return executed(ports, request, content);
    },
    publicKeys: attachmentPublicKeys(name),
    project(result: object, release: ReleaseContext) {
      return projectAttachmentResult(name, result, release.resources) as Record<string, unknown>;
    },
  };
}

function uploadOperation(name: KnowledgeAttachmentName, spec: Spec, ports: KnowledgeAttachmentPorts): MutationOperation<KnowledgeAttachmentRequest, object, Record<string, unknown>> {
  /** The candidate's checks before the commit point: strict serialization, the projection and the retained bound. Returns its canonical text. */
  const admitCandidate = (candidate: unknown, resources: ResolvedResources): string => {
    if (!isRecordObject(candidate)) throw corrupt("invalid_knowledge_candidate");
    const text = strictJson(candidate, "invalid_knowledge_candidate");
    const retained = utf8(text) + utf8(strictJson(resources, "invalid_knowledge_resources"));
    if (retained > KNOWLEDGE_ATTACHMENT_RETAINED_BYTES) throw tooLarge("result_too_large");
    // The candidate exactly as it will be released: the projection's DTO and response-size checks, then the release allowlist.
    released(name, JSON.parse(text) as unknown, resources);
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
      run(request: KnowledgeAttachmentRequest, scope: AdmittedCommitScope): object {
        // 0. The runner's attachment recheck (optional on the shared scope, lent to this effect only) must exist before anything starts.
        const recheckAttachment = scope.recheckAttachment;
        if (typeof recheckAttachment !== "function") throw corrupt("attachment_recheck_unavailable");
        // 1. The archived state limits writes; it is not an authorization rule.
        requireActive(ports, request);
        // 2. The author: the phase's trusted author, verified against its stored row before anything can commit.
        const author = trustedAuthor(scope.authority);
        verifyAuthorRow(author, port(() => ports.principal(author.principalId), "principal_read_failed"));
        const now = iso(scope.now);
        // Holders, not locals: the closures set them, and narrowing must not assume they stay unset.
        const held: { candidate: string | null; before: number; after: number } = { candidate: null, before: 0, after: 0 };
        const content: KnowledgeAttachmentScope = Object.freeze({
          now,
          actor: Object.freeze({ principalId: author.principalId, authenticationMethod: author.authenticationMethod }),
          id(): string {
            const id = port(() => ports.id(), "record_id_failed");
            if (typeof id !== "string" || !NEW_ID.test(id)) throw corrupt("record_id_failed");
            return id;
          },
          // The runner's fresh authorization: before the commit point, and again inside the metadata transaction. Denials pass unchanged.
          recheck(): void {
            synchronousCall(() => recheckAttachment.call(scope), "attachment_recheck_not_synchronous");
            if (held.candidate === null) held.before++; else held.after++;
          },
          // 3. The commit point, once, after a recheck and after the candidate passed every check of the release and the retained record.
          commit(candidate: object): void {
            if (held.candidate !== null) throw corrupt("commit_repeated");
            if (held.before === 0) throw corrupt("attachment_precheck_missing");
            const canonical = admitCandidate(candidate, scope.resources);
            scope.commit();
            held.candidate = canonical;
          },
          retry(): KnowledgeAttachment | null { throw corrupt("write_requested_retry"); },
        });
        // 4. The service's invariants and its one store call. Every throw passes unchanged: before the
        //    commit point a typed refusal keeps its category, after it the outcome is unknown.
        const result = executed(ports, request, content);
        if (held.candidate === null) throw corrupt("commit_point_not_declared");
        // The recheck inside the metadata transaction is part of the contract, not an option.
        if (held.after === 0) throw corrupt("attachment_recheck_missing");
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
    publicKeys: attachmentPublicKeys(name),
    project(result: object, release: ReleaseContext) {
      return projectAttachmentResult(name, result, release.resources) as Record<string, unknown>;
    },
  };
}

/**
 * The resource slots of a request resolved in the request's own project, as
 * the runner resolves them for any answer it can release: every record slot
 * of an attachment operation must belong to that project (`same_project`),
 * so a record elsewhere is `not_found` and never projected.
 */
function resolvedInOwnProject(refs: Readonly<Record<string, ResourceRef>>): ResolvedResources {
  const project = own(refs, "project") as ResourceRef | undefined;
  if (project === undefined || project.kind !== "project") throw corrupt("invalid_projection");
  const projectId = contractProjectId(project.id);
  const resolved = Object.create(null) as Record<string, ResolvedResources[string]>;
  for (const [slot, ref] of Object.entries(refs)) resolved[slot] = Object.freeze({ ref, projectId, version: 0, relation: null });
  return Object.freeze(resolved);
}

/** The list's page size when the input names none, as the attachment service (`runKnowledgeAttachment`). */
const LIST_PAGE = 25;

type Input<N extends KnowledgeAttachmentName> = KnowledgeAttachmentInput<N>;
type Page = { items: readonly KnowledgeAttachment[]; nextOffset: number | null };

const sameJson = (left: unknown, right: unknown): boolean => canonicalJson(left) === canonicalJson(right);

/**
 * A page of the requested target only, within the requested window: every
 * row is attached to the input's project, kind and record, there are at most
 * `limit` rows, and a further page is announced only after a full one, at
 * `offset + limit` (the store's pagination). An empty page is a legitimate
 * answer for a target without attachments.
 */
function pageMatches(input: Input<"attachments">, value: Page): boolean {
  const limit = input.limit ?? LIST_PAGE, offset = input.offset ?? 0;
  if (value.items.length > limit) return false;
  if (!value.items.every(item => item.projectId === input.projectId && item.recordKind === input.recordKind && item.recordId === input.recordId)) return false;
  return value.nextOffset === null || (value.items.length === limit && value.nextOffset === offset + limit);
}

/**
 * A preflight of exactly this manifest. Replayed files are keyed entries of
 * the manifest, in its order; every other entry is incoming, and `incoming`
 * is their count and declared byte total. The file violations are exactly the
 * incoming entries above the policy's file limit, in manifest order (the
 * projection already binds the project violations to `policy` and
 * `incoming`, and `accepted` to the violations). Evidence is echoed exactly
 * when the request declares it, and only then.
 */
function preflightMatches(input: Input<"check_attachment_batch">, value: KnowledgeAttachmentPreflight): boolean {
  if (value.policy.projectId !== input.projectId) return false;
  const replayed = new Set(value.replayedFiles);
  const replayedEntries = input.files.filter(file => replayed.has(file.filename));
  if (replayedEntries.length !== value.replayedFiles.length
    || replayedEntries.some((file, index) => file.idempotencyKey === undefined || file.filename !== value.replayedFiles[index])) return false;
  const pending = input.files.filter(file => !replayed.has(file.filename));
  let bytes = 0;
  for (const file of pending) bytes += file.size;
  if (!Number.isSafeInteger(bytes) || value.incoming.files !== pending.length || value.incoming.bytes !== bytes) return false;
  const fileBytes = value.policy.limits.fileBytes;
  const expected = pending.filter(file => file.size > fileBytes).map((file): KnowledgeLimitViolation => ({
    constraint: "fileBytes", unit: "bytes", used: 0, limit: fileBytes, incoming: file.size, remaining: fileBytes, filename: file.filename,
  }));
  if (!sameJson(value.violations.filter(item => item.constraint === "fileBytes"), expected)) return false;
  return input.evidence === undefined ? value.evidence === undefined : value.evidence !== undefined && sameJson(value.evidence, input.evidence);
}

/**
 * The attachment this exact upload stores: the requested project, target,
 * filename and media type, the decoded size of `dataBase64`, and the SHA-256
 * of those bytes, which a declared `sha256` must also equal. Its ID, author
 * and time are the controller's to choose.
 */
function uploadMatches(input: Input<"create_attachment">, value: KnowledgeAttachment): boolean {
  const data = Buffer.from(input.dataBase64, "base64");
  if (data.byteLength !== knowledgeAttachmentDecodedBytes(input.dataBase64)) return false;
  const digest = createHash("sha256").update(data).digest("hex");
  if (input.sha256 !== undefined && input.sha256 !== digest) return false;
  return value.projectId === input.projectId && value.recordKind === input.recordKind && value.recordId === input.recordId
    && value.filename === input.filename && value.mediaType === input.mediaType && value.size === data.byteLength && value.sha256 === digest
    && value.relativePath === undefined;
}

/**
 * Whether a released result answers its own request, beyond what the
 * projection checks against the resolved resources. `value` is the
 * projection's strict copy, so its fields already have the DTO's grammar.
 */
function answersRequest(request: KnowledgeAttachmentRequest, value: Record<string, unknown>): boolean {
  switch (request.operation) {
    case "attachments": return pageMatches(request.input, value as unknown as Page);
    case "attachment_policy": return own(value, "projectId") === request.input.projectId;
    case "check_attachment_batch": return preflightMatches(request.input, value as unknown as KnowledgeAttachmentPreflight);
    case "attachment": {
      const attachment = own(value, "attachment") as KnowledgeAttachment | undefined;
      return attachment !== undefined && attachment.projectId === request.input.projectId && attachment.id === request.input.attachmentId;
    }
    case "create_attachment": {
      const attachment = own(value, "value") as KnowledgeAttachment | undefined;
      return attachment !== undefined && uploadMatches(request.input, attachment);
    }
    default: return false;
  }
}

/**
 * Whether `value` is exactly the result `knowledge.<name>` releases for
 * `input`: the operator CLI checks a private socket reply with it before
 * printing anything. Pure: the shared parser of the operation, its resource
 * slots resolved in the input's own project, its single projection (the one
 * reads and the upload release through) and its release allowlist must
 * reproduce `value` unchanged, compared as canonical JSON, and the result
 * must answer the request itself:
 *
 * - a list holds only the requested target's rows, within the requested window;
 * - a policy is the requested project's;
 * - a download is the requested attachment, its content matching its size
 *   and digest (an imported empty file is the empty text);
 * - a batch report covers exactly the manifest: replayed keyed entries,
 *   incoming totals, file violations and evidence;
 * - an upload stores the requested target, filename, media type, size and
 *   digest (derived from `dataBase64`, and equal to a declared `sha256`).
 *
 * No definition, registry, port or authority is constructed or consulted,
 * and a passing check grants nothing: it only confirms what the controller
 * already released.
 *
 * False, never a throw, for an unknown name, an input the operation refuses
 * (an embedded key, an unknown field), a result about another project,
 * record or request, a field outside the allowlist, a missing or changed
 * field, or a value outside the release domain.
 */
export function isReleasedKnowledgeAttachmentResult(name: KnowledgeAttachmentName, input: unknown, value: unknown): boolean {
  if (typeof name !== "string" || !Object.prototype.hasOwnProperty.call(SPECS, name)) return false;
  try {
    const request = parserOf(name)(input);
    const resources = resolvedInOwnProject(resourcesOf(request, SPECS[name]));
    const copy = released(name, value, resources);
    return canonicalJson(copy) === canonicalJson(value) && answersRequest(request, copy);
  } catch {
    return false;
  }
}

/**
 * The five frozen definitions, keyed by suffix, over bootstrap's ports.
 * Throws `TypeError` for incomplete ports.
 */
export function createKnowledgeAttachmentOperations(ports: KnowledgeAttachmentPorts): Readonly<Record<KnowledgeAttachmentName, AnyOperation>> {
  if (typeof ports?.projectStatus !== "function" || typeof ports.principal !== "function" || typeof ports.id !== "function"
    || typeof ports.changed !== "function" || typeof ports.execute !== "function") {
    throw new TypeError("Invalid knowledge attachment ports.");
  }
  const operations = {} as Record<KnowledgeAttachmentName, AnyOperation>;
  for (const name of knowledgeAttachmentNames) {
    const spec = SPECS[name];
    operations[name] = Object.freeze(isKnowledgeAttachmentWrite(name) ? uploadOperation(name, spec, ports) : readOperation(name, spec, ports));
  }
  return Object.freeze(operations);
}

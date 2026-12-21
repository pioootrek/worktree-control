import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { KnowledgeAttachmentScope } from "@/server/modules/knowledge";
import {
  isKnowledgeAttachmentWrite, knowledgeAttachmentNames, type KnowledgeAttachmentName, type KnowledgeAttachmentRequest,
} from "@/shared/contracts/knowledge-attachment-operations";
import type { ListenerKind, ProjectId } from "@/shared/contracts/operations";
import { IDEMPOTENCY_RECORD_BYTES } from "./adapters/sqlite-idempotency";
import type { CurrentAuthority } from "./authentication-context";
import { OperationError } from "./errors";
import {
  createKnowledgeAttachmentOperations, isReleasedKnowledgeAttachmentResult, KNOWLEDGE_ATTACHMENT_RETAINED_BYTES, type KnowledgeAttachmentPorts,
} from "./knowledge-attachments";
import { EXPECTED_KNOWLEDGE_ATTACHMENT_IDS } from "./knowledge-expectations-fixture";
import { knowledgeRecordRef } from "./knowledge-record";
import {
  OperationRegistry, type AdmittedCommitScope, type AnyOperation, type AttachmentRetry, type MutationOperation, type PhaseScope, type ReadOperation,
} from "./operation";
import type { ReleaseContext } from "./release";
import type { ResolvedResources } from "./requirements";

/**
 * D3-2c: the definitions of the five Knowledge attachment operations, their
 * requirements and guard rails, the upload's rechecks and candidate check
 * before the commit point, and the batch check's committed-retry lookup. The
 * projection is a double here (its own suite checks the DTOs and the
 * response bound), and so are the ports and the runner's scope methods.
 */

// The projection module is replaced by an echo that records its calls and can be overridden per test.
const projection = vi.hoisted(() => ({
  calls: [] as Array<{ name: string; value: unknown; resources: unknown }>,
  override: null as null | ((name: string, value: unknown) => Record<string, unknown>),
}));
vi.mock("./knowledge-attachment-projection", () => ({
  attachmentPublicKeys: (name: string) => (name === "create_attachment" ? ["value"] : ["echo"]),
  projectAttachmentResult: (name: string, value: unknown, resources: unknown) => {
    projection.calls.push({ name, value, resources });
    if (projection.override) return projection.override(name, value);
    return name === "create_attachment" ? value as Record<string, unknown> : { echo: value };
  },
}));

const P = "project-a";
const NOW = Date.UTC(2026, 11, 21, 12, 0, 0);
const SHA = "a".repeat(64);
/** One valid input per operation, as the shared contract's own suite: the upload's key is the runner's, not an input field. */
const samples = (): Record<KnowledgeAttachmentName, Record<string, unknown>> => ({
  attachments: { projectId: P, recordKind: "task", recordId: "t1" },
  attachment_policy: { projectId: P },
  check_attachment_batch: {
    projectId: P, recordKind: "task", recordId: "t1",
    files: [{ filename: "a.png", size: 3, sha256: SHA }, { filename: "b.png", size: 4, sha256: SHA, mediaType: "image/png", idempotencyKey: "k-b" }],
  },
  attachment: { projectId: P, attachmentId: "att-1" },
  create_attachment: { projectId: P, recordKind: "task", recordId: "t1", filename: "a.png", mediaType: "image/png", dataBase64: "AAEC" },
});
const READS: readonly KnowledgeAttachmentName[] = ["attachments", "attachment_policy", "check_attachment_batch", "attachment"];

// Requirements -----------------------------------------------------------------
const on = (permission: string) => ({ kind: "project", permission, resource: "project" });
const same = { kind: "same_project", resources: ["project", "record"] };
const all = (...of: unknown[]) => ({ kind: "all", of });
const REQUIREMENTS: Readonly<Record<KnowledgeAttachmentName, unknown>> = {
  attachments: { require: on("attachments:read") },
  attachment_policy: { require: on("attachments:read") },
  check_attachment_batch: { require: all(on("attachments:write"), on("attachments:read"), same) },
  attachment: { require: all(on("attachments:read"), same) },
  create_attachment: { require: all(on("attachments:write"), same) },
};
/** The record slot each operation names, or none. */
const RECORDS: Readonly<Record<KnowledgeAttachmentName, [string, string] | null>> = {
  attachments: null, attachment_policy: null, check_attachment_batch: ["task", "t1"], attachment: ["attachment", "att-1"], create_attachment: ["task", "t1"],
};

// Doubles ----------------------------------------------------------------------
type Read = ReadOperation<KnowledgeAttachmentRequest, object, Record<string, unknown>>;
type Write = MutationOperation<KnowledgeAttachmentRequest, object, Record<string, unknown>>;
type Execute = (request: KnowledgeAttachmentRequest, scope: KnowledgeAttachmentScope) => object;

interface Harness {
  ports: KnowledgeAttachmentPorts;
  operations: Readonly<Record<KnowledgeAttachmentName, AnyOperation>>;
  calls: string[];
  changed: ProjectId[];
  notifiedBy: string[];
  status: unknown;
  principalRow: unknown;
  nextId: () => unknown;
  execute: Execute;
}

function harness(execute: Execute = () => ({})): Harness {
  const h = {
    calls: [] as string[], changed: [] as ProjectId[], notifiedBy: [] as string[], status: "active" as unknown,
    principalRow: { kind: "human", status: "active" } as unknown, nextId: (() => "att-new") as () => unknown, execute,
  } as Harness;
  h.ports = {
    projectStatus: id => { h.calls.push(`status:${id}`); return h.status; },
    principal: id => { h.calls.push(`principal:${id}`); return h.principalRow; },
    id: () => { h.calls.push("id"); return h.nextId() as string; },
    changed: (id, operationId) => { h.calls.push(`changed:${id}`); h.changed.push(id); h.notifiedBy.push(operationId); },
    execute: (request, scope) => { h.calls.push(`execute:${request.operation}`); return h.execute(request, scope); },
  };
  h.operations = createKnowledgeAttachmentOperations(h.ports);
  return h;
}

const human = { kind: "human", accountId: "acc-1" };
function authority(actor: unknown = human, listener: ListenerKind = "api", mode = "better-auth"): CurrentAuthority {
  return Object.freeze({ actor, mode, listener, evidence: null, coordinationSession: null }) as unknown as CurrentAuthority;
}
function resolvedFor(name: KnowledgeAttachmentName): ResolvedResources {
  const op = harness().operations[name] as Read;
  const refs = op.resources(op.parse(samples()[name]));
  const resolved = Object.create(null) as Record<string, unknown>;
  for (const [slot, ref] of Object.entries(refs)) resolved[slot] = Object.freeze({ ref, projectId: P, version: 1, relation: null });
  return Object.freeze(resolved) as ResolvedResources;
}
/** The runner's retry lookup; a test double may answer anything. */
type Retry = (key: string) => unknown;
function phase(name: KnowledgeAttachmentName, extra: { authority?: CurrentAuthority; resources?: ResolvedResources; retry?: Retry | null } = {}): PhaseScope & { retried: string[] } {
  const resources = extra.resources ?? resolvedFor(name);
  const scope: PhaseScope & { retried: string[] } = {
    authority: extra.authority ?? authority(), resources, release: { resources } as unknown as ReleaseContext,
    resolver: {} as PhaseScope["resolver"], now: NOW, signal: undefined,
    authorizePrincipal: () => { throw new Error("unused"); },
    retried: [],
  };
  // The runner lends the retry lookup to the batch check only.
  const retry = extra.retry === undefined ? (name === "check_attachment_batch" ? () => null : null) : extra.retry;
  if (retry) scope.attachmentRetry = key => { scope.retried.push(key); return retry(key) as AttachmentRetry | null; };
  return scope;
}
type UploadScope = AdmittedCommitScope & { events: string[] };
function uploadScope(extra: Parameters<typeof phase>[1] & { recheck?: (() => void) | null } = {}): UploadScope {
  const base = phase("create_attachment", { ...extra, retry: null });
  const scope: UploadScope = {
    ...base,
    events: [],
    transition: () => { throw new Error("no transitions"); },
    commit: () => { scope.events.push("commit"); },
  };
  const recheck = extra.recheck === undefined ? () => {} : extra.recheck;
  if (recheck) scope.recheckAttachment = () => { scope.events.push("recheck"); return recheck(); };
  return scope;
}
const request = (name: KnowledgeAttachmentName, overrides: Record<string, unknown> = {}) =>
  (harness().operations[name] as Read).parse({ ...samples()[name], ...overrides });

function refusal(run: () => unknown): OperationError {
  try { run(); } catch (error) {
    expect(error).toBeInstanceOf(OperationError);
    return error as OperationError;
  }
  throw new Error("expected a refusal");
}

const stored = (overrides: Record<string, unknown> = {}) => ({
  id: "att-new", projectId: P, recordKind: "task", recordId: "t1", filename: "a.png", mediaType: "image/png", size: 3, sha256: SHA,
  createdBy: "acc-1", createdAt: new Date(NOW).toISOString(), ...overrides,
});
/** A domain double as the attachment service: recheck, commit its candidate, recheck in the transaction, answer the candidate. */
const uploading = (candidate: object = { value: stored() }): Execute => (_, scope) => {
  scope.recheck();
  scope.commit(candidate);
  scope.recheck();
  return structuredClone(candidate);
};
const upload = (h: Harness, scope = uploadScope()) => (h.operations.create_attachment as Write).effect.run(request("create_attachment"), scope as never);

beforeEach(() => { projection.calls.length = 0; projection.override = null; });

// -------------------------------------------------------------------------------

describe("knowledge attachments: definitions", () => {
  it("defines exactly the five operations, keyed by suffix, frozen", () => {
    const { operations } = harness();
    expect(Object.keys(operations)).toEqual([...knowledgeAttachmentNames]);
    expect(Object.keys(operations).sort()).toEqual(["attachment", "attachment_policy", "attachments", "check_attachment_batch", "create_attachment"]);
    expect(Object.isFrozen(operations)).toBe(true);
    for (const name of knowledgeAttachmentNames) {
      expect(operations[name].id).toBe(`knowledge.${name}`);
      expect(Object.isFrozen(operations[name])).toBe(true);
    }
  });

  it("makes the upload the one admitted, retained mutation with a declared commit point and no transition", () => {
    const { operations } = harness();
    expect(knowledgeAttachmentNames.filter(isKnowledgeAttachmentWrite)).toEqual(["create_attachment"]);
    for (const name of knowledgeAttachmentNames) {
      const op = operations[name];
      expect(op.excludedListeners).toEqual(["worker"]);
      if (name === "create_attachment") {
        const write = op as Write;
        expect(write.kind).toBe("mutation");
        expect(write.retain).toBe(true);
        expect(write.effect).toMatchObject({ mode: "admitted", commitPoint: "declared" });
        expect(write.transitions).toBeUndefined();
        expect(write.acquire).toBeUndefined();
        expect(write.secret).toBeUndefined();
        expect(typeof write.finalize).toBe("function");
      } else {
        expect(op.kind).toBe("read");
        expect("retain" in op).toBe(false);
        expect(op).not.toHaveProperty("finalize");
      }
    }
  });

  it("states the requirement of section 3.8 for every operation, with same_project over every record slot and no flags", () => {
    const { operations } = harness();
    for (const name of knowledgeAttachmentNames) expect([name, operations[name].requirement]).toEqual([name, REQUIREMENTS[name]]);
  });

  it("registers every definition, never on the worker listener", () => {
    const registry = new OperationRegistry();
    for (const op of Object.values(harness().operations)) registry.register(op);
    expect(registry.ids()).toEqual([...knowledgeAttachmentNames].map(name => `knowledge.${name}`).sort());
    // The independent handwritten list of dispositions 3.8 (rows 7.33 to 7.37), never the contract's names.
    expect(registry.ids()).toEqual([...EXPECTED_KNOWLEDGE_ATTACHMENT_IDS]);
    for (const name of knowledgeAttachmentNames) {
      expect(registry.availableOn(`knowledge.${name}`, "worker")).toBe(false);
      for (const listener of ["api", "mcp", "unix", "offline"] as const) expect(registry.availableOn(`knowledge.${name}`, listener)).toBe(true);
    }
  });

  it("refuses incomplete ports", () => {
    const { ports } = harness();
    for (const key of ["projectStatus", "principal", "id", "changed", "execute"] as const) {
      expect(() => createKnowledgeAttachmentOperations({ ...ports, [key]: undefined } as unknown as KnowledgeAttachmentPorts)).toThrow(TypeError);
    }
    expect(() => createKnowledgeAttachmentOperations(null as unknown as KnowledgeAttachmentPorts)).toThrow(TypeError);
  });

  it("keeps its retained bound in step with the idempotency record", () => {
    expect(KNOWLEDGE_ATTACHMENT_RETAINED_BYTES).toBe(IDEMPOTENCY_RECORD_BYTES);
  });
});

describe("knowledge attachments: input and resources", () => {
  it("parses through the shared contract into the request of its own operation", () => {
    const { operations } = harness();
    for (const name of knowledgeAttachmentNames) {
      const parsed = (operations[name] as Read).parse(samples()[name]);
      expect(parsed.operation).toBe(name);
      expect(parsed.input).toMatchObject({ projectId: P });
      expect(Object.keys(parsed).sort()).toEqual(["input", "operation"]);
    }
  });

  it("refuses invalid input by throwing (the runner's invalid_request)", () => {
    const { operations } = harness();
    for (const name of knowledgeAttachmentNames) {
      const op = operations[name] as Read;
      expect(() => op.parse({ ...samples()[name], unexpected: true })).toThrow();
      expect(() => op.parse({ ...samples()[name], projectId: " project-a" })).toThrow();
      expect(() => op.parse(null)).toThrow();
    }
    // The upload's key is the runner's request key: an input field naming it is refused.
    expect(() => (operations.create_attachment as Read).parse({ ...samples().create_attachment, idempotencyKey: "k" })).toThrow();
  });

  it("names the project and each record of its own kind in the input's project", () => {
    const { operations } = harness();
    for (const name of knowledgeAttachmentNames) {
      const op = operations[name] as Read;
      const expected: Record<string, unknown> = { project: { kind: "project", id: P } };
      const record = RECORDS[name];
      if (record) expected.record = knowledgeRecordRef(P, record[0] as "task", record[1]);
      expect([name, op.resources(op.parse(samples()[name]))]).toEqual([name, expected]);
    }
  });

  it("takes the target kind of the batch check and the upload from the input, and names no slot for a listing's target", () => {
    const { operations } = harness();
    for (const name of ["check_attachment_batch", "create_attachment"] as const) {
      const op = operations[name] as Read;
      for (const kind of ["thread", "reply", "task", "memory"]) {
        expect(op.resources(op.parse({ ...samples()[name], recordKind: kind, recordId: "x1" })).record).toEqual(knowledgeRecordRef(P, kind as "task", "x1"));
      }
    }
    const listing = operations.attachments as Read;
    expect(Object.keys(listing.resources(listing.parse(samples().attachments)))).toEqual(["project"]);
  });
});

describe("knowledge attachments: reads", () => {
  it("hands the parsed request to execute with the phase time and no author, and releases through the projection", () => {
    for (const name of READS) {
      projection.calls.length = 0;
      let seen: KnowledgeAttachmentScope | undefined;
      const h = harness((_, scope) => { seen = scope; return { dto: name }; });
      const op = h.operations[name] as Read;
      const scope = phase(name);
      const result = op.read(op.parse(samples()[name]), scope);
      expect(result).toEqual({ dto: name });
      expect(h.calls).toEqual(name === "check_attachment_batch" ? [`status:${P}`, `execute:${name}`] : [`execute:${name}`]);
      expect(seen?.now).toBe(new Date(NOW).toISOString());
      expect(seen?.actor).toBeUndefined();
      expect(refusal(() => seen!.commit({})).reason).toBe("read_committed");
      expect(refusal(() => seen!.id()).reason).toBe("read_requested_id");
      expect(refusal(() => seen!.recheck()).reason).toBe("read_rechecked");
      if (name !== "check_attachment_batch") expect(refusal(() => seen!.retry("k")).reason).toBe("read_requested_retry");
      expect(op.project(result, scope.release)).toEqual({ echo: { dto: name } });
      expect(projection.calls).toEqual([{ name, value: { dto: name }, resources: scope.resources }]);
      expect(op.publicKeys).toEqual(["echo"]);
    }
  });

  it("reads an archived project, except for the batch check, which admits new data", () => {
    for (const name of ["attachments", "attachment_policy", "attachment"] as const) {
      const h = harness(() => ({ ok: 1 }));
      h.status = "archived";
      const op = h.operations[name] as Read;
      expect(op.read(op.parse(samples()[name]), phase(name))).toEqual({ ok: 1 });
      expect(h.calls).toEqual([`execute:${name}`]);
    }
    const h = harness(() => ({ ok: 1 }));
    h.status = "archived";
    const op = h.operations.check_attachment_batch as Read;
    expect(refusal(() => op.read(op.parse(samples().check_attachment_batch), phase("check_attachment_batch"))))
      .toMatchObject({ category: "conflict", reason: "project_archived" });
    expect(h.calls).toEqual([`status:${P}`]);
  });

  it("treats a missing or malformed project status of the batch check as a server fault", () => {
    for (const status of [null, undefined, "deleted", { status: "active" }]) {
      const h = harness();
      h.status = status;
      const op = h.operations.check_attachment_batch as Read;
      expect(refusal(() => op.read(op.parse(samples().check_attachment_batch), phase("check_attachment_batch"))))
        .toMatchObject({ category: "internal", reason: "invalid_stored_project" });
      expect(h.calls).toEqual([`status:${P}`]);
    }
  });

  it("passes the domain's refusals and the runner's exceptions unchanged", () => {
    const refused = new OperationError("not_found", "resource_not_found");
    const fault = new Error("runner fault");
    for (const name of READS) {
      for (const thrown of [refused, fault]) {
        const op = harness(() => { throw thrown; }).operations[name] as Read;
        expect(() => op.read(op.parse(samples()[name]), phase(name))).toThrow(thrown);
      }
    }
  });

  it("refuses an asynchronous or non-object answer", () => {
    for (const [answer, reason] of [[Promise.reject(new Error("late")), "knowledge_not_synchronous"], [null, "invalid_knowledge_result"],
      [[1], "invalid_knowledge_result"], ["text", "invalid_knowledge_result"]] as const) {
      const op = harness(() => answer as unknown as object).operations.attachment as Read;
      expect(refusal(() => op.read(op.parse(samples().attachment), phase("attachment")))).toMatchObject({ category: "internal", reason });
    }
  });
});

describe("knowledge attachments: the batch check's committed retries", () => {
  const batch = (h: Harness, scope = phase("check_attachment_batch")) =>
    (h.operations.check_attachment_batch as Read).read(request("check_attachment_batch"), scope);

  it("fails closed before any port when the runner lends no retry lookup", () => {
    const h = harness();
    expect(refusal(() => batch(h, phase("check_attachment_batch", { retry: null })))).toMatchObject({ category: "internal", reason: "attachment_retry_unavailable" });
    expect(h.calls).toEqual([]);
  });

  it("forwards the key, answers null for a missing retry and never projects it", () => {
    let answer: unknown;
    const h = harness((_, scope) => { answer = scope.retry("k-b"); return {}; });
    const scope = phase("check_attachment_batch");
    batch(h, scope);
    expect(answer).toBeNull();
    expect(scope.retried).toEqual(["k-b"]);
    expect(projection.calls).toEqual([]);
  });

  it("projects a retained upload as an upload result with the phase's resources and hands the domain its attachment", () => {
    const retained = { value: stored({ size: 4, filename: "b.png" }) };
    let answer: unknown;
    const h = harness((_, scope) => { answer = scope.retry("k-b"); return {}; });
    const scope = phase("check_attachment_batch", { retry: () => retained });
    batch(h, scope);
    expect(answer).toEqual(retained.value);
    expect(projection.calls).toEqual([{ name: "create_attachment", value: retained, resources: scope.resources }]);
    // The projection reads a strict copy, never the runner's object.
    expect(projection.calls[0]!.value).not.toBe(retained);
  });

  it("refuses a retained value the projection rejects, outside the upload's allowlist or outside the release domain", () => {
    const cases: Array<[Retry, string | null, ((name: string, value: unknown) => Record<string, unknown>) | null]> = [
      [() => ({ value: stored() }), null, () => { throw new OperationError("internal", "invalid_projection"); }],
      [() => ({ value: stored(), replayed: true }), null, null],
      [() => ({ value: new Date(0) }), "invalid_attachment_retry", null],
      [() => [{ value: stored() }], "invalid_attachment_retry", null],
      [() => "text", "invalid_attachment_retry", null],
      [() => ({ value: "text" }), "invalid_attachment_retry", null],
      [() => Promise.resolve(null), "attachment_retry_not_synchronous", null],
    ];
    for (const [retry, reason, override] of cases) {
      projection.override = override;
      const h = harness((_, scope) => { scope.retry("k-b"); return {}; });
      const error = refusal(() => batch(h, phase("check_attachment_batch", { retry })));
      expect(error.category).toBe("internal");
      if (reason) expect(error.reason).toBe(reason);
    }
  });

  it("passes the runner's denial of a lookup unchanged", () => {
    const denied = new OperationError("forbidden", "permission_denied");
    const h = harness((_, scope) => { scope.retry("k-b"); return {}; });
    expect(() => batch(h, phase("check_attachment_batch", { retry: () => { throw denied; } }))).toThrow(denied);
  });
});

describe("knowledge attachments: upload guard rails", () => {
  it("fails closed before any port when the runner lends no attachment recheck", () => {
    const h = harness(uploading());
    const scope = uploadScope({ recheck: null });
    expect(refusal(() => upload(h, scope))).toMatchObject({ category: "internal", reason: "attachment_recheck_unavailable" });
    expect(h.calls).toEqual([]);
    expect(scope.events).toEqual([]);
  });

  it("refuses an upload to an archived project before the author, the domain and the commit point", () => {
    const h = harness(uploading());
    h.status = "archived";
    const scope = uploadScope();
    expect(refusal(() => upload(h, scope))).toMatchObject({ category: "conflict", reason: "project_archived" });
    expect(h.calls).toEqual([`status:${P}`]);
    expect(scope.events).toEqual([]);
  });

  it("treats a missing, malformed or failed project status as a server fault", () => {
    for (const status of [null, undefined, "deleted", { status: "active" }]) {
      const h = harness(uploading());
      h.status = status;
      expect(refusal(() => upload(h))).toMatchObject({ category: "internal", reason: "invalid_stored_project" });
    }
    const h = harness(uploading());
    h.ports.projectStatus = () => { throw new Error("read"); };
    const op = createKnowledgeAttachmentOperations(h.ports).create_attachment as Write;
    expect(refusal(() => op.effect.run(request("create_attachment"), uploadScope() as never))).toMatchObject({ category: "internal", reason: "project_read_failed" });
  });

  it("records the phase's trusted author, verified against its stored row before execute", () => {
    let actor: unknown;
    const h = harness((req, scope) => { actor = scope.actor; return uploading()(req, scope); });
    const scope = uploadScope();
    upload(h, scope);
    expect(actor).toEqual({ principalId: "acc-1", authenticationMethod: "provider_session" });
    expect(h.calls.slice(0, 3)).toEqual([`status:${P}`, "principal:acc-1", "execute:create_attachment"]);
    expect(scope.events).toEqual(["recheck", "commit", "recheck"]);

    const operator = harness((req, scope) => { actor = scope.actor; return uploading()(req, scope); });
    operator.principalRow = { kind: "operator", status: "active" };
    upload(operator, uploadScope({ authority: authority({ kind: "operator", via: "unix" }, "unix", "token") }));
    expect(actor).toEqual({ principalId: "operator", authenticationMethod: "local_socket" });
  });

  it("refuses an unverified or unavailable author before execute and the commit point", () => {
    for (const row of [null, { kind: "agent", status: "active" }, { kind: "human", status: "revoked" }]) {
      const h = harness(uploading());
      h.principalRow = row;
      const scope = uploadScope();
      expect(refusal(() => upload(h, scope))).toMatchObject({ category: "internal", reason: "author_unverified" });
      expect(h.calls).toEqual([`status:${P}`, "principal:acc-1"]);
      expect(scope.events).toEqual([]);
    }
    const h = harness(uploading());
    const scope = uploadScope({ authority: authority({ kind: "operator", via: "unix" }, "api") });
    expect(refusal(() => upload(h, scope))).toMatchObject({ category: "internal", reason: "author_unavailable" });
    expect(h.calls).toEqual([`status:${P}`]);
    const failing = harness(uploading());
    failing.ports.principal = () => { throw new Error("read"); };
    const op = createKnowledgeAttachmentOperations(failing.ports).create_attachment as Write;
    expect(refusal(() => op.effect.run(request("create_attachment"), uploadScope() as never))).toMatchObject({ reason: "principal_read_failed" });
  });

  it("hands out validated new IDs only through the port, and no retry lookup", () => {
    const h = harness((req, scope) => uploading({ value: stored({ id: scope.id() }) })(req, scope));
    expect(upload(h)).toEqual({ value: stored({ id: "att-new" }) });
    for (const bad of ["", " x", "a/b", 7, null, "x".repeat(161)]) {
      h.nextId = () => bad;
      const scope = uploadScope();
      expect(refusal(() => upload(h, scope))).toMatchObject({ reason: "record_id_failed" });
      expect(scope.events).toEqual([]);
    }
    const retrying = harness((_, scope) => { scope.retry("k"); return {}; });
    expect(refusal(() => upload(retrying))).toMatchObject({ category: "internal", reason: "write_requested_retry" });
  });

  it("passes the domain's refusals and the runner's exceptions unchanged", () => {
    const limit = new OperationError("payload_too_large", "limit_exceeded");
    const fault = new Error("fault");
    for (const thrown of [limit, fault]) {
      const h = harness(() => { throw thrown; });
      const scope = uploadScope();
      expect(() => upload(h, scope)).toThrow(thrown);
      expect(scope.events).toEqual([]);
    }
    // A throw from the store after the commit point is the runner's unknown outcome: it passes unchanged too.
    const h = harness((_, scope) => { scope.recheck(); scope.commit({ value: stored() }); throw fault; });
    const scope = uploadScope();
    expect(() => upload(h, scope)).toThrow(fault);
    expect(scope.events).toEqual(["recheck", "commit"]);
  });

  it("notifies once after a fresh success, naming the upload", () => {
    const h = harness();
    const op = h.operations.create_attachment as Write;
    op.finalize!(request("create_attachment"), { ok: false, error: new Error("x") }, { resources: resolvedFor("create_attachment") });
    expect(h.changed).toEqual([]);
    op.finalize!(request("create_attachment"), { ok: true, value: {} }, { resources: resolvedFor("create_attachment") });
    expect(h.changed).toEqual([P]);
    expect(h.notifiedBy).toEqual(["knowledge.create_attachment"]);
  });
});

describe("knowledge attachments: the upload's rechecks", () => {
  it("requires a recheck before the commit point", () => {
    const h = harness((_, scope) => { scope.commit({ value: stored() }); scope.recheck(); return { value: stored() }; });
    const scope = uploadScope();
    expect(refusal(() => upload(h, scope))).toMatchObject({ category: "internal", reason: "attachment_precheck_missing" });
    expect(scope.events).toEqual([]);
  });

  it("requires a recheck inside the transaction, after the commit point", () => {
    const h = harness((_, scope) => { scope.recheck(); scope.commit({ value: stored() }); return { value: stored() }; });
    const scope = uploadScope();
    expect(refusal(() => upload(h, scope))).toMatchObject({ category: "internal", reason: "attachment_recheck_missing" });
    expect(scope.events).toEqual(["recheck", "commit"]);
  });

  it("passes a denial of either recheck unchanged: before the commit point nothing starts", () => {
    const denied = new OperationError("forbidden", "permission_denied");
    const before = harness(uploading());
    const first = uploadScope({ recheck: () => { throw denied; } });
    expect(() => upload(before, first)).toThrow(denied);
    expect(first.events).toEqual(["recheck"]);

    let calls = 0;
    const after = harness(uploading());
    const second = uploadScope({ recheck: () => { if (++calls === 2) throw denied; } });
    expect(() => upload(after, second)).toThrow(denied);
    expect(second.events).toEqual(["recheck", "commit", "recheck"]);
  });

  it("refuses an asynchronous recheck", () => {
    const h = harness(uploading());
    const scope = uploadScope({ recheck: (() => Promise.resolve()) as unknown as () => void });
    expect(refusal(() => upload(h, scope))).toMatchObject({ category: "internal", reason: "attachment_recheck_not_synchronous" });
    expect(scope.events).toEqual(["recheck"]);
  });
});

describe("knowledge attachments: the upload's candidate before the commit point", () => {
  it("projects the strict copy of the candidate with the phase's resources, commits once and returns the store's equal answer", () => {
    const candidate = { value: stored() };
    const reordered = { value: Object.fromEntries(Object.entries(stored()).reverse()) };
    const h = harness((_, scope) => { scope.recheck(); scope.commit(candidate); scope.recheck(); return reordered; });
    const scope = uploadScope();
    expect(upload(h, scope)).toBe(reordered);
    expect(scope.events).toEqual(["recheck", "commit", "recheck"]);
    expect(projection.calls).toEqual([{ name: "create_attachment", value: candidate, resources: scope.resources }]);
    expect(projection.calls[0]!.value).not.toBe(candidate);
  });

  it("refuses a candidate the projection rejects, or one with an unlisted field, before the commit point", () => {
    const overrides: Array<(name: string, value: unknown) => Record<string, unknown>> = [
      () => { throw new OperationError("payload_too_large", "response_too_large"); },
      () => { throw new TypeError("not an attachment"); },
      () => ({ value: stored(), replayed: false }),
    ];
    for (const override of overrides) {
      projection.override = override;
      const scope = uploadScope();
      expect(() => upload(harness(uploading()), scope)).toThrow();
      expect(scope.events).toEqual(["recheck"]);
    }
    projection.override = overrides[0]!;
    expect(refusal(() => upload(harness(uploading())))).toMatchObject({ category: "payload_too_large", reason: "response_too_large" });
  });

  it("refuses a candidate outside the release domain before the commit point", () => {
    for (const candidate of [{ value: new Date(0) }, { value: undefined }, { value: Number.NaN }, [], null, { toJSON: () => ({}) }]) {
      const scope = uploadScope();
      expect(refusal(() => upload(harness(uploading(candidate as object)), scope))).toMatchObject({ category: "internal", reason: "invalid_knowledge_candidate" });
      expect(scope.events).toEqual(["recheck"]);
    }
  });

  it("refuses with payload_too_large when the candidate and resources exceed the retained bound, nothing started", () => {
    const resources = resolvedFor("create_attachment");
    const resourceBytes = Buffer.byteLength(JSON.stringify(JSON.parse(JSON.stringify(resources))), "utf8");
    const envelope = Buffer.byteLength(JSON.stringify({ value: "" }), "utf8");
    const fits = { value: "x".repeat(KNOWLEDGE_ATTACHMENT_RETAINED_BYTES - resourceBytes - envelope) };
    const over = { value: "x".repeat(KNOWLEDGE_ATTACHMENT_RETAINED_BYTES - resourceBytes - envelope + 1) };
    const at = uploadScope({ resources });
    expect(upload(harness(uploading(fits)), at)).toEqual(fits);
    expect(at.events).toEqual(["recheck", "commit", "recheck"]);
    const scope = uploadScope({ resources });
    expect(refusal(() => upload(harness(uploading(over)), scope))).toMatchObject({ category: "payload_too_large", reason: "result_too_large" });
    expect(scope.events).toEqual(["recheck"]);
  });

  it("refuses a second commit, an upload without one and an answer that differs from the candidate", () => {
    const twice = harness((_, scope) => { scope.recheck(); scope.commit({ value: stored() }); scope.commit({ value: stored() }); return { value: stored() }; });
    const once = uploadScope();
    expect(refusal(() => upload(twice, once))).toMatchObject({ category: "internal", reason: "commit_repeated" });
    expect(once.events).toEqual(["recheck", "commit"]);

    const none = harness((_, scope) => { scope.recheck(); return { value: stored() }; });
    expect(refusal(() => upload(none))).toMatchObject({ category: "internal", reason: "commit_point_not_declared" });

    for (const answer of [{ value: stored({ size: 4 }) }, { value: stored(), replayed: false }, {}]) {
      const differs = harness((_, scope) => { scope.recheck(); scope.commit({ value: stored() }); scope.recheck(); return answer; });
      const scope = uploadScope();
      expect(refusal(() => upload(differs, scope))).toMatchObject({ category: "internal", reason: "knowledge_result_mismatch" });
      expect(scope.events).toEqual(["recheck", "commit", "recheck"]);
    }
    const unserializable = harness((_, scope) => { scope.recheck(); scope.commit({ value: stored() }); scope.recheck(); return { value: new Date(0) }; });
    expect(refusal(() => upload(unserializable))).toMatchObject({ category: "internal", reason: "invalid_knowledge_result" });
  });

  it("refuses an asynchronous store answer", () => {
    const h = harness((_, scope) => { scope.recheck(); scope.commit({ value: stored() }); return Promise.resolve({ value: stored() }); });
    expect(refusal(() => upload(h))).toMatchObject({ category: "internal", reason: "knowledge_not_synchronous" });
  });

  it("releases the upload's result through the same projection as its candidate", () => {
    const op = harness().operations.create_attachment as Write;
    const resources = resolvedFor("create_attachment");
    expect(op.project({ value: stored() }, { resources } as unknown as ReleaseContext)).toEqual({ value: stored() });
    expect(projection.calls).toEqual([{ name: "create_attachment", value: { value: stored() }, resources }]);
    expect(op.publicKeys).toEqual(["value"]);
  });
});

describe("knowledge attachments: the released-result check of the operator CLI", () => {
  const identity = () => { projection.override = (_, value) => value as Record<string, unknown>; };

  it("accepts the released result of every operation, projected over its slots resolved in the input's project", () => {
    identity();
    for (const name of knowledgeAttachmentNames) {
      projection.calls.length = 0;
      const value = name === "create_attachment" ? { value: stored() } : { echo: { name } };
      expect(isReleasedKnowledgeAttachmentResult(name, samples()[name], value), name).toBe(true);
      expect(projection.calls, name).toHaveLength(1);
      const op = harness().operations[name] as Read;
      const refs = op.resources(op.parse(samples()[name]));
      const resources = projection.calls[0]!.resources as ResolvedResources;
      expect(Object.keys(resources).sort(), name).toEqual(Object.keys(refs).sort());
      for (const [slot, ref] of Object.entries(refs)) expect(resources[slot], `${name}.${slot}`).toMatchObject({ ref, projectId: P, relation: null });
      expect(Object.isFrozen(resources)).toBe(true);
    }
  });

  it("resolves the slots in the request's project and record, so an answer about another is the projection's to refuse", () => {
    identity();
    expect(isReleasedKnowledgeAttachmentResult("attachment", { projectId: "project-b", attachmentId: "att-9" }, { echo: 1 })).toBe(true);
    const resources = projection.calls[0]!.resources as ResolvedResources;
    expect(resources.project).toMatchObject({ ref: { kind: "project", id: "project-b" }, projectId: "project-b" });
    expect(resources.record).toMatchObject({ ref: knowledgeRecordRef("project-b" as ProjectId, "attachment", "att-9"), projectId: "project-b" });
    projection.override = () => { throw new OperationError("internal", "invalid_projection"); };
    expect(isReleasedKnowledgeAttachmentResult("attachment", samples().attachment, { echo: 1 })).toBe(false);
  });

  it("refuses an input the operation's parse refuses, and names outside the five, before any projection", () => {
    identity();
    const refused: Array<[KnowledgeAttachmentName, unknown]> = [
      ["create_attachment", { ...samples().create_attachment, idempotencyKey: "k" }],
      ["attachment", { ...samples().attachment, unknown: 1 }],
      ["attachment", { attachmentId: "att-1" }],
      ["attachments", { ...samples().attachments, recordKind: "attachment" }],
      ["attachment_policy", null],
    ];
    for (const [name, input] of refused) expect(isReleasedKnowledgeAttachmentResult(name, input, { echo: 1 }), JSON.stringify(input)).toBe(false);
    for (const name of ["memories", "create_thread", "constructor", "__proto__", "", 1, null]) {
      expect(isReleasedKnowledgeAttachmentResult(name as KnowledgeAttachmentName, { projectId: P }, { echo: 1 }), String(name)).toBe(false);
    }
    expect(projection.calls).toEqual([]);
  });

  it("refuses a value the projection changes, a field outside the allowlist and a value outside the release domain", () => {
    projection.override = (_, value) => ({ echo: (value as { echo: unknown }).echo === "tampered" ? "projected" : (value as { echo: unknown }).echo });
    expect(isReleasedKnowledgeAttachmentResult("attachment_policy", samples().attachment_policy, { echo: "kept" })).toBe(true);
    expect(isReleasedKnowledgeAttachmentResult("attachment_policy", samples().attachment_policy, { echo: "tampered" })).toBe(false);
    identity();
    expect(isReleasedKnowledgeAttachmentResult("attachment_policy", samples().attachment_policy, { echo: 1, extra: 2 })).toBe(false);
    for (const value of [{ echo: new Date(0) }, { echo: () => 1 }, null, "text", [{ echo: 1 }]]) {
      expect(isReleasedKnowledgeAttachmentResult("attachment_policy", samples().attachment_policy, value), String(value)).toBe(false);
    }
  });

  it("calls no port", () => {
    identity();
    const h = harness();
    for (const name of knowledgeAttachmentNames) isReleasedKnowledgeAttachmentResult(name, samples()[name], { echo: 1 });
    expect(h.calls).toEqual([]);
  });
});

/**
 * Every production source file under `root` that names the attachment
 * definitions' constructor, relative to `root` with `/` separators, with the
 * number of its calls (the name followed by an opening parenthesis). Tests,
 * fixtures and dependency trees are skipped.
 */
function constructors(root: string): [path: string, calls: number][] {
  const found: [string, number][] = [];
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) { if (entry.name !== "node_modules") walk(path); continue; }
      if (!/\.(ts|tsx|mjs|js)$/.test(entry.name) || /\.test\.|fixture/.test(entry.name)) continue;
      const text = readFileSync(path, "utf8");
      if (text.includes("createKnowledgeAttachmentOperations")) found.push([relative(root, path).split(sep).join("/"), text.split(/createKnowledgeAttachmentOperations\s*\(/).length - 1]);
    }
  };
  walk(root);
  return found.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
}

describe("knowledge attachments: one production registration (D3-2c)", () => {
  const temporary: string[] = [];
  afterEach(() => { for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true }); });

  it("is constructed once, by the composition alone, besides its own module and the public index", () => {
    const root = join(import.meta.dirname, "..", "..", "..");
    const found = constructors(root);
    expect(found.map(([path]) => path)).toEqual([
      "server/bootstrap/operations-runtime.ts", "server/modules/operations/index.ts", "server/modules/operations/knowledge-attachments.ts",
    ]);
    // The composition calls the constructor exactly once and registers that one result; the index only re-exports it.
    expect(found).toContainEqual(["server/bootstrap/operations-runtime.ts", 1]);
    expect(found).toContainEqual(["server/modules/operations/index.ts", 0]);
    const composition = readFileSync(join(root, "server", "bootstrap", "operations-runtime.ts"), "utf8");
    const bound = /const (\w+) = createKnowledgeAttachmentOperations\(/.exec(composition);
    expect(bound, "the composition binds the one construction").not.toBeNull();
    const registrations = composition.split(new RegExp(`for \\(const operation of Object\\.values\\(${bound![1]}\\)\\) registry\\.register\\(operation\\);`)).length - 1;
    expect(registrations).toBe(1);
  });

  it("would catch a second production construction and ignore tests and fixtures", () => {
    const root = mkdtempSync(join(tmpdir(), "knowledge-attachment-constructors-")); temporary.push(root);
    const write = (path: string, text: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
    const call = "createKnowledgeAttachmentOperations(ports);\n";
    write("server/bootstrap/operations-runtime.ts", call);
    write("server/modules/operations/knowledge-attachments-sqlite.test.ts", call);
    write("server/modules/operations/knowledge-writes-fixture.ts", call);
    write("server/modules/operations/node_modules/copy.ts", call);
    expect(constructors(root)).toEqual([["server/bootstrap/operations-runtime.ts", 1]]);
    write("server/bootstrap/operations-runtime.ts", call + call);
    expect(constructors(root)).toEqual([["server/bootstrap/operations-runtime.ts", 2]]);
    write("server/bootstrap/operations-runtime.ts", call);
    for (const extra of ["server/http-server.ts", "server/transports/operations-mcp.ts", "cli/index.ts", "server/bootstrap/offline-operations-runtime.ts"]) {
      write(extra, call);
      expect(constructors(root).map(([path]) => path), extra).toContain(extra);
      rmSync(join(root, extra));
    }
    expect(constructors(root)).toEqual([["server/bootstrap/operations-runtime.ts", 1]]);
  });
});

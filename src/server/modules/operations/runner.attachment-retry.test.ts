import { describe, expect, it } from "vitest";
import type { PublicOperationError } from "@/shared/contracts/operations";
import type { AdmittedCommitScope, AttachmentRetry, MutationOperation, PhaseScope, QueryOperation, ReadOperation } from "./operation";
import { MemoryIdempotency } from "./operations-fixture";
import { allOf, onProject, sameProject, type Requirement } from "./requirements";
import { OperationRunner, type IdempotencyStore, type ReadReleaseOptions } from "./runner";
import { admittedWrite, answer, projectA, projectB, RECORD_ANSWERS, setup } from "./runner-fixture";

/**
 * D3-2c: `PhaseScope.attachmentRetry` of `knowledge.check_attachment_batch`.
 * Records are made by a real keyed run of an upload double, then edited in
 * the fixture store where a state is needed. Every answer is asserted with its
 * five public fields; a read's effect is `null`.
 */

const UPLOAD = "knowledge.create_attachment";
const BATCH = "knowledge.check_attachment_batch";
const RECORD = { kind: "knowledge_record" as const, id: "record-1" };
const OTHER = { kind: "knowledge_record" as const, id: "record-2" };
const ELSEWHERE = { kind: "knowledge_record" as const, id: "record-b" };
const BATCH_GATE = allOf(onProject("attachments:read", "project"), onProject("attachments:write", "project"), sameProject("project", "record"));

type UploadResult = { value: { n: number } };
type Upload = MutationOperation<{ n: number }, UploadResult, UploadResult>;
type BatchInput = { project: string; record: string; key: unknown };
type BatchResult = { retry: unknown };

const read = (category: string, status: number, reason: string, retry = "none"): PublicOperationError => answer(category, status, reason, retry, null);

/** The upload double: its check, commit point and transaction check, on `RECORD` in project A. */
function upload(): { operation: Upload; scopes: AdmittedCommitScope[] } {
  const scopes: AdmittedCommitScope[] = [];
  const operation: Upload = {
    id: UPLOAD, kind: "mutation",
    requirement: { require: allOf(onProject("attachments:write", "project"), sameProject("project", "record")) },
    parse: raw => ({ n: Number((raw as { n?: unknown }).n) }),
    resources: () => ({ project: { kind: "project", id: projectA }, record: { ...RECORD } }),
    effect: { mode: "admitted", commitPoint: "declared", run: (value: { n: number }, scope: AdmittedCommitScope) => {
      scopes.push(scope);
      scope.recheckAttachment!();
      scope.commit();
      scope.recheckAttachment!();
      return { value: { n: value.n } };
    } },
    retain: true, publicKeys: ["value"], project: result => ({ value: result.value }),
  };
  return { operation, scopes };
}

/** The preflight double: asks for one key and answers what `attachmentRetry` returned (`"absent"` without it). */
function batch(extra: { id?: string; require?: Requirement; project?: (result: BatchResult) => BatchResult } = {}) {
  const seen = { scopes: [] as PhaseScope[], answers: [] as (AttachmentRetry | null)[] };
  const operation: ReadOperation<BatchInput, BatchResult, BatchResult> = {
    id: extra.id ?? BATCH, kind: "read", requirement: { require: extra.require ?? BATCH_GATE },
    parse: raw => {
      const source = raw as Record<string, unknown>;
      return { project: String(source.project ?? projectA), record: String(source.record ?? RECORD.id), key: source.key };
    },
    resources: input => ({ project: { kind: "project", id: input.project }, record: { kind: "knowledge_record", id: input.record } }),
    read: (input, scope) => {
      seen.scopes.push(scope);
      if (!scope.attachmentRetry) return { retry: "absent" };
      const found = scope.attachmentRetry(input.key as string);
      seen.answers.push(found);
      return { retry: found };
    },
    publicKeys: ["retry"], project: result => (extra.project ? extra.project(result) : { retry: result.retry }),
  };
  return { operation, seen };
}

function fixture() {
  const state = setup();
  const { world } = state;
  world.resolver.put(RECORD, projectA).put(OTHER, projectA).put(ELSEWHERE, projectB);
  const { operation } = upload();
  return { ...state, upload: operation };
}

/** One keyed upload by `alice`, then a clean call log. */
async function uploaded(state: ReturnType<typeof fixture>, idempotencyKey = "k-1") {
  expect(await state.runner.run(state.upload, state.alice.context, { n: 1 }, { idempotencyKey })).toMatchObject({ ok: true, replayed: false });
  state.idempotency.calls.length = 0;
}

/** The store's records, deep-copied, to show a lookup changed nothing. */
const snapshot = (idempotency: MemoryIdempotency) => structuredClone([...idempotency.entries]);

const onlyRecord = (idempotency: MemoryIdempotency) => [...idempotency.entries.values()][0];

describe("attachmentRetry: a completed upload", () => {
  it("answers its retained result to the same principal as a fresh frozen copy, reading one record and writing none", async () => {
    const state = fixture();
    await uploaded(state);
    const before = snapshot(state.idempotency);
    const { operation, seen } = batch();
    for (let index = 0; index < 2; index++) {
      expect(await state.runner.run(operation, state.alice.context, { key: "k-1" })).toEqual({ ok: true, value: { retry: { value: { n: 1 } } }, replayed: false });
    }
    expect(state.idempotency.calls).toEqual(["get", "get"]);
    expect(snapshot(state.idempotency)).toEqual(before);
    expect(seen.answers[0]).toEqual({ value: { n: 1 } });
    expect(Object.isFrozen(seen.answers[0])).toBe(true);
    expect(seen.answers[1]).not.toBe(seen.answers[0]);
  });

  it("answers null without a record: an unused key, another principal, another operation's key space", async () => {
    const state = fixture();
    const { world, runner, alice } = state;
    const bob = world.human("bob");
    world.grants.grant({ accountId: bob.id, role: "operator", scope: { kind: "project", projectId: projectA } });
    await uploaded(state, "k-alice");
    const { operation: write } = admittedWrite(world);
    expect(await runner.run(write, alice.context, { n: 1 }, { idempotencyKey: "k-write" })).toMatchObject({ ok: true });
    state.idempotency.calls.length = 0;
    const before = snapshot(state.idempotency);
    const { operation } = batch();
    for (const [context, key] of [[alice.context, "k-unused"], [bob.context, "k-alice"], [alice.context, "k-write"]] as const) {
      expect(await runner.run(operation, context, { key })).toEqual({ ok: true, value: { retry: null }, replayed: false });
    }
    expect(state.idempotency.calls).toEqual(["get", "get", "get"]);
    expect(snapshot(state.idempotency)).toEqual(before);
  });
});

describe("attachmentRetry: where it exists", () => {
  it("is present only in the preflight read's phase", async () => {
    const state = fixture();
    const { runner, alice } = state;
    const other = batch({ id: "knowledge.attachments" });
    expect(await runner.run(other.operation, alice.context, { key: "k-1" })).toEqual({ ok: true, value: { retry: "absent" }, replayed: false });
    const { operation: uploadDouble, scopes } = upload();
    expect(await runner.run(uploadDouble, alice.context, { n: 1 })).toMatchObject({ ok: true });
    expect("attachmentRetry" in scopes[0]).toBe(false);
    const query: QueryOperation<object, { retry: string }, { retry: string }, string> = {
      id: BATCH, kind: "query", requirement: { require: BATCH_GATE },
      parse: () => ({}), resources: () => ({ project: { kind: "project", id: projectA }, record: { ...RECORD } }),
      plan: (_input, scope) => typeof scope.attachmentRetry, work: async plan => ({ retry: plan }),
      publicKeys: ["retry"], project: result => result,
    };
    expect(await runner.run(query, alice.context, {})).toEqual({ ok: true, value: { retry: "undefined" }, replayed: false });
    expect(state.idempotency.calls).toEqual([]);
  });

  it("refuses a scope used after its phase, also from the projection", async () => {
    const state = fixture();
    await uploaded(state);
    const { operation, seen } = batch();
    expect(await state.runner.run(operation, state.alice.context, { key: "k-1" })).toMatchObject({ ok: true });
    expect(() => seen.scopes[0].attachmentRetry!("k-1")).toThrow(expect.objectContaining({ category: "internal", reason: "phase_closed" }));
    const late = batch({ project: () => ({ retry: seen.scopes[0].attachmentRetry!("k-1") }) });
    expect(await state.runner.run(late.operation, state.alice.context, { key: "k-1" })).toEqual({ ok: false, error: read("internal", 500, "phase_closed") });
    expect(state.idempotency.calls).toEqual(["get", "get"]);
  });
});

describe("attachmentRetry: refusals before any lookup", () => {
  it.each([["a space", "bad key"], ["129 characters", "k".repeat(129)], ["empty", ""], ["not text", 42]])("refuses a key that is %s", async (_name, key) => {
    const state = fixture();
    const { operation } = batch();
    expect(await state.runner.run(operation, state.alice.context, { key })).toEqual({ ok: false, error: read("invalid_request", 400, "invalid_idempotency_key") });
    expect(state.idempotency.calls).toEqual([]);
  });

  it("is unavailable without a store or a fingerprint key", async () => {
    const { world, alice, idempotency } = fixture();
    const { operation } = batch();
    for (const runtime of [world.runtime(), { ...world.runtime({ idempotency }), fingerprintKey: undefined }]) {
      expect(await new OperationRunner(runtime).run(operation, alice.context, { key: "k-1" })).toEqual({ ok: false, error: read("unavailable", 503, "idempotency_unavailable") });
    }
    expect(idempotency.calls).toEqual([]);
  });

  it("decides the batch gate itself, whatever the definition declares, before the store", async () => {
    const state = fixture();
    await uploaded(state);
    const carol = state.world.human("carol");
    state.world.grants.grant({ accountId: carol.id, role: "reader", scope: { kind: "project", projectId: projectA } });
    const weak = batch({ require: onProject("attachments:read", "project") });
    expect(await state.runner.run(weak.operation, carol.context, { key: "k-1" })).toEqual({ ok: false, error: read("forbidden", 403, "permission_denied") });
    expect(state.idempotency.calls).toEqual([]);
  });
});

describe("attachmentRetry: a record for another resolution", () => {
  it("decides the historical authority first: a target the caller lost reveals nothing", async () => {
    const state = fixture();
    const { world, alice } = state;
    await uploaded(state);
    world.grants.grant({ accountId: alice.id, role: "operator", scope: { kind: "project", projectId: projectB } });
    world.grants.grants = world.grants.grants.filter(grant => grant.accountId !== alice.id || grant.scope.kind !== "project" || grant.scope.projectId !== projectA);
    const { operation } = batch();
    expect(await state.runner.run(operation, alice.context, { project: projectB, record: ELSEWHERE.id, key: "k-1" }))
      .toEqual({ ok: false, error: read("not_found", 404, "resource_not_found") });
    expect(state.idempotency.calls).toEqual(["get"]);
  });

  it.each([
    ["another record of the project", projectA, OTHER.id],
    ["a record of another visible project", projectB, ELSEWHERE.id],
  ])("is an idempotency conflict for %s", async (_name, project, record) => {
    const state = fixture();
    await uploaded(state);
    state.world.grants.grant({ accountId: state.alice.id, role: "operator", scope: { kind: "project", projectId: projectB } });
    const before = snapshot(state.idempotency);
    const { operation } = batch();
    expect(await state.runner.run(operation, state.alice.context, { project, record, key: "k-1" })).toEqual({ ok: false, error: read("conflict", 409, "idempotency_conflict") });
    expect(snapshot(state.idempotency)).toEqual(before);
  });

  it("is resource_changed for the same target whose mapping changed", async () => {
    const state = fixture();
    await uploaded(state);
    state.world.resolver.setRelation(RECORD, null);
    const { operation } = batch();
    expect(await state.runner.run(operation, state.alice.context, { key: "k-1" })).toEqual({ ok: false, error: read("conflict", 409, "resource_changed") });
  });
});

describe("attachmentRetry: a record that is not completed", () => {
  const expected = {
    reserved: read("conflict", 409, "request_in_progress"),
    started: read("conflict", 409, "request_in_progress"),
    unknown: read("conflict", 409, "previous_attempt_outcome_unknown", "inspect_first"),
  } as const;

  it.each(Object.keys(expected) as (keyof typeof expected)[])("answers a %s upload as a read, leaving the record and the upload's own replay unchanged", async variant => {
    const state = fixture();
    await uploaded(state);
    const record = onlyRecord(state.idempotency);
    record.state = variant;
    delete record.result;
    const before = snapshot(state.idempotency);
    const { operation } = batch();
    expect(await state.runner.run(operation, state.alice.context, { key: "k-1" })).toEqual({ ok: false, error: expected[variant] });
    expect(snapshot(state.idempotency)).toEqual(before);
    // The upload's own retry with the same key answers as before D3-2c.
    expect(await state.runner.run(state.upload, state.alice.context, { n: 1 }, { idempotencyKey: "k-1" })).toEqual({ ok: false, error: RECORD_ANSWERS[variant] });
    expect(snapshot(state.idempotency)).toEqual(before);
  });

  it.each([
    ["a retained text", (record: Record<string, unknown>) => { record.result = "x"; }],
    ["an extra retained key", (record: Record<string, unknown>) => { record.result = { value: 1, other: 2 }; }],
    ["no retained result", (record: Record<string, unknown>) => { delete record.result; }],
    ["an unknown state", (record: Record<string, unknown>) => { record.state = "bogus"; }],
  ])("refuses a malformed record with %s", async (_name, change) => {
    const state = fixture();
    await uploaded(state);
    change(onlyRecord(state.idempotency) as unknown as Record<string, unknown>);
    const { operation } = batch();
    expect(await state.runner.run(operation, state.alice.context, { key: "k-1" })).toEqual({ ok: false, error: read("internal", 500, "invalid_idempotency_record") });
  });

  it("refuses a failing or asynchronous store without its details", async () => {
    const state = fixture();
    await uploaded(state);
    const { operation } = batch();
    state.idempotency.failOn.add("get");
    const failed = await state.runner.run(operation, state.alice.context, { key: "k-1" });
    expect(failed).toEqual({ ok: false, error: read("internal", 500, "unexpected_failure") });
    expect(JSON.stringify(failed)).not.toContain("secret");
    const asynchronous: IdempotencyStore = { get: () => Promise.resolve(null) as never, put: () => undefined, release: () => undefined };
    const runner = new OperationRunner(state.world.runtime({ idempotency: asynchronous }));
    expect(await runner.run(operation, state.alice.context, { key: "k-1" })).toEqual({ ok: false, error: read("internal", 500, "idempotency_store_not_synchronous") });
  });
});

describe("attachmentRetry: readRelease", () => {
  const options = <P>(commit: (value: P) => void, extra: Partial<ReadReleaseOptions<P>> = {}): ReadReleaseOptions<P> => ({
    eligible: () => true, connected: () => true, deadline: Number.MAX_SAFE_INTEGER, commit, ...extra,
  });

  it("commits the retained result inside the read's phase", async () => {
    const state = fixture();
    await uploaded(state);
    const { operation } = batch();
    const commits: unknown[] = [];
    const commit = (value: BatchResult) => { commits.push({ value, admitted: state.world.admission.admitted }); };
    expect(await state.runner.readRelease(operation, state.alice.context, { key: "k-1" }, options(commit))).toEqual({ status: "committed" });
    expect(commits).toEqual([{ value: { retry: { value: { n: 1 } } }, admitted: true }]);
    expect(state.idempotency.calls).toEqual(["get"]);
  });

  it("reproduces a staged refusal by a fresh lookup, and refuses a reproduction that answers differently", async () => {
    for (const between of ["unchanged", "completed"] as const) {
      const state = fixture();
      await uploaded(state);
      const record = onlyRecord(state.idempotency);
      const retained = record.result;
      record.state = "unknown";
      delete record.result;
      const { operation, seen } = batch();
      const staged: unknown[] = [], committed: unknown[] = [];
      const refusal = {
        stage: async (error: PublicOperationError) => {
          staged.push(error);
          if (between === "completed") { const current = onlyRecord(state.idempotency); current.state = "completed"; current.result = retained; }
        },
        commit: (error: PublicOperationError) => { committed.push(error); },
      };
      const result = await state.runner.readRelease(operation, state.alice.context, { key: "k-1" }, options<BatchResult>(() => undefined, { refusal }));
      const unknown = read("conflict", 409, "previous_attempt_outcome_unknown", "inspect_first");
      expect(staged).toEqual([unknown]);
      // Two admitted phases, each with its own open scope and its own lookup.
      expect(state.idempotency.calls).toEqual(["get", "get"]);
      expect(seen.scopes).toHaveLength(2);
      expect(seen.scopes[1]).not.toBe(seen.scopes[0]);
      if (between === "unchanged") {
        expect(result).toEqual({ status: "committed" });
        expect(committed).toEqual([unknown]);
      } else {
        expect(result).toEqual({ status: "refused", error: read("conflict", 409, "release_payload_changed") });
        expect(committed).toEqual([]);
      }
    }
  });
});

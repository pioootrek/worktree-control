// test-tier: heavy (durable SQLite stores)
import { afterEach, describe, expect, it } from "vitest";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import { OPERATIONS_HTTP_LIMITS } from "@/server/transports/operations-http";
import { OPERATIONS_MCP_ENVELOPE_OVERHEAD } from "@/server/transports/operations-mcp";
import type { ProjectId, ProjectPermission } from "@/shared/contracts/operations";
import { none, NOW, presentedBearer, token } from "./adapters/credential-verifier-fixture";
import { IDEMPOTENCY_RECORD_BYTES } from "./adapters/sqlite-idempotency";
import type { AuthenticationContext, CurrentAuthority } from "./authentication-context";
import { decideWith } from "./decide";
import type { EffectivePermissions } from "./grants";
import { answer, knowledgeFixture, type GrantRows, type KnowledgeFixture, type Mode, type Written } from "./knowledge-writes-fixture";
import { KNOWLEDGE_THREAD_BODY_BYTES, KNOWLEDGE_THREAD_BODY_JSON_BYTES, KNOWLEDGE_THREAD_TITLE_BYTES, type KnowledgeThreadWriter } from "./knowledge-writes";
import { OperationRunner, type IdempotencyStore } from "./runner";
import { join } from "node:path";
import { maintainSecurityFence } from "@/server/bootstrap/security-maintenance";
import { applyUpgrade, inspectUpgrade } from "@/server/bootstrap/upgrade-maintenance";
import { unmanagedFixtureDatabase } from "@/server/unmanaged-sqlite-fixture";
import { OPERATOR_PRINCIPAL_ID, OPERATOR_PRINCIPAL_KIND } from "@/shared/contracts/operator-provenance";

/**
 * D2b-2 decision 9 and its tests: `knowledge.create_thread` over the real
 * SQLite store, the real resolver, grants, verifiers and retention, released
 * through `mutationRelease` exactly as the transports call it. Every answer is
 * compared with its five public fields, and the durable rows (thread, history,
 * the operations idempotency record, and `knowledge_idempotency`, which this
 * path never touches) are read through the real gate.
 */
/** Project grants rows, written directly: no release command grants a project role yet. */
const grants: GrantRows = {
  insert: (database, account, role, projectId) => database.prepare(
    "INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,?,'project',?,?)").run(account, role, projectId, new Date(NOW).toISOString()),
  remove: (database, account, role) => {
    if (role) database.prepare("DELETE FROM account_grants WHERE account_id=? AND role=?").run(account, role);
    else database.prepare("DELETE FROM account_grants WHERE account_id=?").run(account);
  },
};
const fixtures: KnowledgeFixture[] = [];
afterEach(() => { for (const f of fixtures.splice(0)) f.cleanup(); });

type Composition = Extract<ReturnType<typeof buildOperationsRuntime>, { supported: true }>;
const compose = (f: KnowledgeFixture): Composition => {
  const built = buildOperationsRuntime(f.runtimeOptions());
  if (!built.supported) throw new Error("expected a supported mode");
  return built;
};
async function world(mode: Mode = "better-auth", setup: { retention?: boolean; humans?: boolean } = {}) {
  const f = await knowledgeFixture(mode, { ...setup, grants }); fixtures.push(f);
  const c = compose(f);
  const mint = async (listener: "api" | "mcp" | "unix", presented = none(), session: Parameters<Composition["mint"]>[2] = null) => {
    const minted = await c.mint(listener, presented, session, {});
    if (!minted.ok) throw new Error(`mint refused: ${minted.error.reason}`);
    return minted.context;
  };
  const offline = async () => {
    const minted = await c.mintOffline(() => true, {});
    if (!minted.ok) throw new Error(`offline mint refused: ${minted.error.reason}`);
    return minted.context;
  };
  return { f, c, mint, offline };
}
const input = (extra: Record<string, unknown> = {}) => ({ projectId: "project-a", title: "Release plan", body: "First draft.", ...extra });
const notStarted = (category: string, status: number, reason: string, retry = "none") => answer(category, status, reason, retry, "not_started");
const committed = { status: "committed" };
/** The one refusal a release reached the caller with: written through `refuse`, or returned when nothing could be written. */
const refusalOf = (released: { result: unknown; writes: Written[] }): unknown => {
  expect(released.writes.filter(write => write.kind === "commit")).toEqual([]);
  expect(released.writes.length).toBeLessThanOrEqual(1);
  return released.writes[0]?.value ?? (released.result as { error?: unknown }).error;
};

describe("knowledge.create_thread: definition and input", () => {
  it("is a declared, retained, admitted mutation on the project, excluded from the worker listener", async () => {
    const { f } = await world();
    const op = f.operation();
    expect(op).toMatchObject({ id: "knowledge.create_thread", kind: "mutation", retain: true, excludedListeners: ["worker"], publicKeys: ["thread"] });
    expect(op.effect).toMatchObject({ mode: "admitted", commitPoint: "declared" });
    expect("acquire" in op).toBe(false);
    expect(op.resources(op.parse(input()))).toEqual({ project: { kind: "project", id: "project-a" } });
    expect(op.requirement).toEqual({ require: { kind: "all", of: [
      { kind: "project", permission: "knowledge:write", resource: "project" }, { kind: "project", permission: "knowledge:read", resource: "project" }] } });
  });

  it("requires both knowledge:write and knowledge:read on the project", async () => {
    const { f } = await world();
    const op = f.operation();
    const authority: CurrentAuthority = { actor: { kind: "agent", accountId: "agent" as never }, mode: "better-auth", listener: "api", evidence: null, coordinationSession: null };
    const holding = (held: ProjectPermission[]): EffectivePermissions => ({
      installation: new Set(), everyProject: new Set(), project: id => new Set(id === "project-a" ? held : []), visible: id => id === "project-a",
    });
    const resources = { project: { ref: { kind: "project" as const, id: "project-a" }, projectId: "project-a" as ProjectId, version: 1, relation: null } };
    const verdict = (held: ProjectPermission[]) => {
      const decision = decideWith({ authority, requirement: op.requirement, resources, permissions: holding(held), now: NOW });
      return decision.allowed ? "allowed" : `${decision.category}:${decision.reason}`;
    };
    expect(verdict(["knowledge:write", "knowledge:read"])).toBe("allowed");
    expect(verdict(["knowledge:write"])).toBe("forbidden:permission_denied");
    expect(verdict(["knowledge:read"])).toBe("forbidden:permission_denied");
    expect(verdict([])).toBe("forbidden:permission_denied");
  });

  it("parses a strict object and trims title and body", async () => {
    const { f } = await world();
    const op = f.operation();
    expect(op.parse({ projectId: "project-a", title: "  Title \n", body: "\t body  " })).toEqual({ projectId: "project-a", title: "Title", body: "body" });
    const reason = (raw: unknown) => { try { op.parse(raw); return "accepted"; } catch (error) { return `${(error as { category: string }).category}:${(error as { reason: string }).reason}`; } };
    expect(reason(input({ idempotencyKey: "k" }))).toBe("invalid_request:unexpected_input");
    expect(reason(input({ extra: 1 }))).toBe("invalid_request:unexpected_input");
    expect(reason([input()])).toBe("invalid_request:invalid_input");
    expect(reason(null)).toBe("invalid_request:invalid_input");
    expect(reason(Object.defineProperty({ projectId: "project-a", body: "b" }, "title", { get: () => "t", enumerable: true }))).toBe("invalid_request:invalid_input");
    expect(reason({ projectId: "project-a", body: "b" })).toBe("invalid_request:invalid_title");
    expect(reason({ projectId: "project-a", title: "t" })).toBe("invalid_request:invalid_body");
    expect(reason(input({ projectId: "has space" }))).toBe("invalid_request:invalid_project_id");
    expect(reason(input({ projectId: "p".repeat(161) }))).toBe("invalid_request:invalid_project_id");
    expect(reason(input({ title: 7 }))).toBe("invalid_request:invalid_title");
    expect(reason(input({ title: "   " }))).toBe("invalid_request:invalid_title");
    expect(reason(input({ body: " \n " }))).toBe("invalid_request:invalid_body");
  });

  it("bounds title and body in UTF-8 bytes after trimming, and the body's JSON form", async () => {
    const { f } = await world();
    const op = f.operation();
    const accepted = (extra: Record<string, unknown>) => { try { op.parse(input(extra)); return true; } catch { return false; } };
    expect(KNOWLEDGE_THREAD_TITLE_BYTES).toBe(200);
    expect(KNOWLEDGE_THREAD_BODY_BYTES).toBe(65_536);
    expect(KNOWLEDGE_THREAD_BODY_JSON_BYTES).toBe(192 * 1024);
    expect(accepted({ title: "t".repeat(200) })).toBe(true);
    expect(accepted({ title: ` ${"t".repeat(200)} ` })).toBe(true);
    expect(accepted({ title: "t".repeat(201) })).toBe(false);
    expect(accepted({ title: "é".repeat(100) })).toBe(true);
    expect(accepted({ title: "€".repeat(67) })).toBe(false);
    expect(accepted({ body: "b".repeat(65_536) })).toBe(true);
    expect(accepted({ body: "b".repeat(65_537) })).toBe(false);
    expect(accepted({ body: "😀".repeat(16_384) })).toBe(true);
    expect(accepted({ body: `${"😀".repeat(16_384)}x` })).toBe(false);
    // Each control character is one UTF-8 byte and six JSON bytes: four letters and 32767 of them give exactly 196608 JSON bytes.
    expect(Buffer.byteLength(JSON.stringify(`xxxx${"\u0001".repeat(32_767)}`))).toBe(KNOWLEDGE_THREAD_BODY_JSON_BYTES);
    expect(accepted({ body: `xxxx${"\u0001".repeat(32_767)}` })).toBe(true);
    expect(accepted({ body: `xxxxx${"\u0001".repeat(32_767)}` })).toBe(false);
  });

  it("refuses text that does not survive storage: a lone surrogate in title or body", async () => {
    const { f } = await world();
    const op = f.operation();
    const reason = (extra: Record<string, unknown>) => { try { op.parse(input(extra)); return "accepted"; } catch (error) { return (error as { reason: string }).reason; } };
    for (const lone of ["\uD800", "\uDBFF", "\uDC00", "\uDFFF", "a\uD83Db", "a\uDE00b"]) {
      expect(reason({ title: `t${lone}` })).toBe("invalid_text");
      expect(reason({ body: `b${lone}` })).toBe("invalid_text");
    }
    expect(reason({ title: "pair 😀", body: "pair 😀" })).toBe("accepted");
  });

  it("shows which text classes the SQLite round trip changes: only lone surrogates", async () => {
    const { f } = await world();
    const roundTrip = (value: string) => f.admitted(() => (f.database.prepare("SELECT ? AS v").get(value) as { v: string }).v);
    const controls = Array.from({ length: 32 }, (_, code) => String.fromCharCode(code)).join("") + "\u007f";
    for (const value of [controls, "\"quoted\" \\ back\\slash", "zażółć 日本語 😀    ﻿ �", "nul\u0000inside"]) {
      expect(await roundTrip(value)).toBe(value);
    }
    expect(await roundTrip("a\uD800b")).not.toBe("a\uD800b");
    expect(await roundTrip("a\uDC00b")).not.toBe("a\uDC00b");
  });
});

describe("knowledge.create_thread over the real store", () => {
  it("writes one thread and its created history row, releases it inside admission and replays it unchanged", async () => {
    const { f, c, mint } = await world();
    const agent = await mint("api", await f.agent("agent", [["operator", "project-a"]]));
    const ids = ["thread-1", "thread-2"];
    const op = f.operation({ id: () => ids.shift()! });
    const first = await f.release(c.runner, op, agent, input(), { idempotencyKey: "k-1" });
    expect(first.result).toEqual(committed);
    const thread = { id: "thread-1", projectId: "project-a", title: "Release plan", body: "First draft.", revision: 1, createdBy: "agent",
      createdAt: new Date(NOW).toISOString(), updatedAt: new Date(NOW).toISOString() };
    expect(first.writes).toEqual([{ kind: "commit", value: { thread }, admitted: 1 }]);
    expect(await f.threads()).toEqual([{ id: "thread-1", project_id: "project-a", title: "Release plan", body: "First draft.", revision: 1, created_by: "agent",
      created_at: thread.createdAt, updated_at: thread.updatedAt }]);
    expect(await f.history()).toEqual([{ project_id: "project-a", record_kind: "thread", record_id: "thread-1", operation: "created", previous_json: null,
      principal_id: "agent", authentication_method: "agent_token", revision: 1, created_at: thread.createdAt }]);
    expect(await f.records()).toEqual(["k-1 account:agent completed"]);
    expect(await f.legacyIdempotency()).toBe(0);
    expect(f.notifications).toEqual(["project-a"]);
    // The replay: no second effect, no second notification, the same DTO.
    const replay = await f.release(c.runner, op, agent, input(), { idempotencyKey: "k-1" });
    expect(replay).toEqual({ result: committed, writes: [{ kind: "commit", value: { thread }, admitted: 1 }] });
    expect(await f.threads()).toHaveLength(1);
    expect(await f.history()).toHaveLength(1);
    expect(f.notifications).toEqual(["project-a"]);
    expect(await f.legacyIdempotency()).toBe(0);
    // Unkeyed calls run fresh every time and keep no record.
    const unkeyed = await f.release(c.runner, op, agent, input());
    expect(unkeyed.result).toEqual(committed);
    expect((unkeyed.writes[0].value as { thread: { id: string } }).thread.id).toBe("thread-2");
    expect(await f.records()).toEqual(["k-1 account:agent completed"]);
  });

  it("round-trips escaped controls and multibyte text: first result, legacy readback and replay are equal", async () => {
    const { f, c, mint } = await world();
    const agent = await mint("api", await f.agent("agent", [["operator", "project-a"]]));
    const controls = Array.from({ length: 31 }, (_, code) => String.fromCharCode(code + 1)).join("") + "\u007f";
    const body = `x ${controls} \u0000 "quotes" \\backslash\\ zażółć 日本語 😀    ﻿ x`;
    const title = "tytuł \"😀\" \u0007";
    const op = f.operation();
    const first = await f.release(c.runner, op, agent, input({ title, body }), { idempotencyKey: "text" });
    const released = (first.writes[0].value as { thread: { id: string; title: string; body: string } }).thread;
    expect(released).toMatchObject({ title, body });
    const legacy = await f.admitted(() => f.store.getThread("project-a", released.id));
    expect(legacy).toMatchObject({ id: released.id, title, body, createdBy: "agent", revision: 1 });
    const replay = await f.release(c.runner, op, agent, input({ title, body }), { idempotencyKey: "text" });
    expect(replay.writes[0].value).toEqual(first.writes[0].value);
  });

  it("proves the size bound: the stored record, the released DTO and the MCP envelope of the largest accepted thread", async () => {
    const { f, c, mint } = await world();
    const projectId = `p${"x".repeat(159)}`, accountId = `a${"y".repeat(159)}`;
    await f.admitted(() => f.store.saveKnowledgeProject({ id: projectId, name: "long", status: "active", revision: 1, createdAt: new Date(NOW).toISOString(), updatedAt: new Date(NOW).toISOString() }, "fixture"));
    const agent = await mint("api", await f.agent(accountId, [["operator", projectId]]));
    // The largest accepted body in JSON bytes, and a title of maximum escaping.
    const body = `xxxx${"\u0001".repeat(32_767)}`, title = "\u0001".repeat(200);
    expect(Buffer.byteLength(JSON.stringify(body))).toBe(KNOWLEDGE_THREAD_BODY_JSON_BYTES);
    const op = f.operation();
    const first = await f.release(c.runner, op, agent, { projectId, title, body }, { idempotencyKey: "largest" });
    expect(first.result).toEqual(committed);
    const dto = first.writes[0].value;
    // The analytic bound: body and title in their JSON form, the longest project and author IDs, a UUID, two ISO
    // timestamps and the field names and framing of both the retained result and the resources.
    // Project ID three times (thread, resource reference, resolution), the author once, each quoted.
    const bound = KNOWLEDGE_THREAD_BODY_JSON_BYTES + (6 * KNOWLEDGE_THREAD_TITLE_BYTES + 2) + 4 * (160 + 2) + 38 + 2 * 26 + 1024;
    expect(bound).toBeLessThan(IDEMPOTENCY_RECORD_BYTES);
    const stored = await f.admitted(() => f.database.prepare("SELECT length(CAST(resources_json AS BLOB)) + length(CAST(result_json AS BLOB)) AS bytes FROM operation_idempotency").get() as { bytes: number });
    expect(stored.bytes).toBeLessThanOrEqual(bound);
    const serialized = JSON.stringify(dto);
    expect(Buffer.byteLength(serialized)).toBeLessThanOrEqual(bound);
    expect(Buffer.byteLength(serialized)).toBeLessThanOrEqual(OPERATIONS_HTTP_LIMITS.responseBytes);
    // The MCP envelope: the structured copy plus the escaped text copy plus fixed framing, against the adapter's bound.
    const envelope = Buffer.byteLength(JSON.stringify({ result: { content: [{ type: "text", text: serialized }], structuredContent: dto }, jsonrpc: "2.0", id: 1 }));
    expect(envelope).toBeLessThanOrEqual(3 * OPERATIONS_HTTP_LIMITS.responseBytes + OPERATIONS_MCP_ENVELOPE_OVERHEAD);
    const replay = await f.release(c.runner, op, agent, { projectId, title, body }, { idempotencyKey: "largest" });
    expect(replay.writes[0].value).toEqual(dto);
  });

  it("denies without both grants, with no row and no record", async () => {
    const { f, c, mint } = await world();
    const reader = await mint("api", await f.agent("reader", [["reader", "project-a"]]));
    const stranger = await mint("api", await f.agent("stranger", [["operator", "project-b"]]));
    const op = f.operation();
    expect(await f.release(c.runner, op, reader, input(), { idempotencyKey: "k" })).toEqual({ result: committed,
      writes: [{ kind: "refuse", value: notStarted("forbidden", 403, "permission_denied"), admitted: 1 }] });
    expect(await f.release(c.runner, op, stranger, input(), { idempotencyKey: "k" })).toEqual({ result: committed,
      writes: [{ kind: "refuse", value: notStarted("not_found", 404, "resource_not_found"), admitted: 1 }] });
    expect(await f.threads()).toEqual([]);
    expect(await f.records()).toEqual([]);
    expect(f.notifications).toEqual([]);
  });

  it("refuses an input error inside admission, before any reservation", async () => {
    const { f, c, mint } = await world();
    const agent = await mint("api", await f.agent("agent", [["operator", "project-a"]]));
    expect(await f.release(c.runner, f.operation(), agent, input({ title: "" }), { idempotencyKey: "k" })).toEqual({ result: committed,
      writes: [{ kind: "refuse", value: notStarted("invalid_request", 400, "invalid_title"), admitted: 1 }] });
    expect(await f.release(c.runner, f.operation(), agent, input(), { idempotencyKey: "not a key" })).toEqual({ result: committed,
      writes: [{ kind: "refuse", value: notStarted("invalid_request", 400, "invalid_idempotency_key"), admitted: 1 }] });
    expect(await f.records()).toEqual([]);
    expect(await f.threads()).toEqual([]);
  });

  it("answers the contract's table over the real store: conflict, in progress, previous unknown", async () => {
    const { f, c, mint } = await world();
    const presented = await f.agent("agent", [["operator", "project-a"]]);
    const agent = await mint("api", presented);
    const op = f.operation();
    await f.release(c.runner, op, agent, input(), { idempotencyKey: "k" });
    expect((await f.release(c.runner, op, agent, input({ body: "Other." }), { idempotencyKey: "k" })).writes)
      .toEqual([{ kind: "refuse", value: notStarted("conflict", 409, "idempotency_conflict"), admitted: 1 }]);
    // An attempt whose process died after its durable `started` write.
    const live = await dyingAttempt(f, c, agent, "live");
    expect(await f.records()).toEqual(["k account:agent completed", "live account:agent started"]);
    expect(live).toEqual([]);
    expect((await f.release(c.runner, op, agent, input(), { idempotencyKey: "live" })).writes)
      .toEqual([{ kind: "refuse", value: notStarted("conflict", 409, "request_in_progress"), admitted: 1 }]);
    await f.reopen();
    const reopened = compose(f);
    const minted = await reopened.mint("api", presented, null, {});
    if (!minted.ok) throw new Error("mint");
    expect((await f.release(reopened.runner, f.operation(), minted.context, input(), { idempotencyKey: "live" })).writes)
      .toEqual([{ kind: "refuse", value: answer("outcome_unknown", 409, "previous_attempt_outcome_unknown", "inspect_first", "unknown"), admitted: 1 }]);
    expect(await f.records()).toEqual(["k account:agent completed", "live account:agent unknown"]);
    expect(await f.threads()).toHaveLength(1);
  });

  it("answers the delivery, denial and cleanup rows of the table over the real store, before and after a reopen", async () => {
    const { f, c, mint } = await world();
    const accounts = ["delivery", "confirmed", "unknown"] as const;
    const presented = Object.fromEntries(await Promise.all(accounts.map(async id => [id, await f.agent(id, [["operator", "project-a"], ["operator", "project-b"]])] as const)));
    const context = async (runtime: Composition, id: typeof accounts[number]) => {
      const minted = await runtime.mint("api", presented[id], null, {});
      if (!minted.ok) throw new Error(`mint refused: ${minted.error.reason}`);
      return minted.context;
    };
    const writer = f.store.knowledgeThreadWriter();
    const rows = async () => ({ threads: (await f.threads()).map(row => row.title).sort(), history: (await f.history()).length, records: await f.records() });
    const failed = (effect: string) => answer("internal", 500, "release_commit_failed", "none", effect);

    // A failed commit delivery after a fresh effect: the one attempt failed, the record stays completed.
    const commitFailed = await f.release(c.runner, f.operation(), await context(c, "delivery"), input({ title: "commit" }),
      { idempotencyKey: "commit", commit() { throw new Error("delivery failed"); } });
    expect(commitFailed).toEqual({ result: { status: "commit_failed", error: failed("committed") }, writes: [] });
    // A failed refuse delivery before the commit point: the reservation was given back first, so no record.
    await f.setProjectStatus("project-b", "archived");
    const refuseFailed = await f.release(c.runner, f.operation(), await context(c, "delivery"), input({ projectId: "project-b", title: "refuse" }),
      { idempotencyKey: "refuse", refuse() { throw new Error("delivery failed"); } });
    expect(refuseFailed).toEqual({ result: { status: "commit_failed", error: failed("not_started") }, writes: [] });
    // A fresh denial after a confirmed effect: the grants go during the effect, the final decision denies.
    const revoking = (account: string, then: () => void): KnowledgeThreadWriter => ({ ...writer,
      createThread: (thread, author) => { grants.remove(f.database, account); then(); writer.createThread(thread, author); } });
    const confirmed = await f.release(c.runner, f.operation({ writer: revoking("confirmed", () => undefined) }), await context(c, "confirmed"),
      input({ title: "confirmed" }), { idempotencyKey: "confirmed" });
    expect(confirmed.writes).toEqual([{ kind: "refuse", value: answer("not_found", 404, "resource_not_found", "none", "committed"), admitted: 1 }]);
    // The same denial after an unknown effect: the insert fails after the grants went.
    const unknown = await f.release(c.runner, f.operation({ writer: revoking("unknown", () => { throw new Error("insert failed"); }) }), await context(c, "unknown"),
      input({ title: "unknown" }), { idempotencyKey: "unknown" });
    expect(unknown.writes).toEqual([{ kind: "refuse", value: answer("outcome_unknown", 409, "resource_not_found", "inspect_first", "unknown"), admitted: 1 }]);
    // An unconfirmed cleanup: finalization fails after the thread was written, so the record is unknown.
    const cleanup = await f.release(c.runner, f.operation({ changed: () => { throw new Error("finalization failed"); } }), await context(c, "delivery"),
      input({ title: "cleanup" }), { idempotencyKey: "cleanup" });
    expect(cleanup.writes).toEqual([{ kind: "refuse", value: answer("unavailable", 503, "finalization_unconfirmed", "inspect_first", "cleanup_unconfirmed"), admitted: 1 }]);

    const before = {
      threads: ["cleanup", "commit", "confirmed"], history: 3,
      records: ["cleanup account:delivery unknown", "commit account:delivery completed", "confirmed account:confirmed completed", "unknown account:unknown unknown"],
    };
    expect(await rows()).toEqual(before);
    await f.reopen();
    expect(await rows()).toEqual(before);
    const next = compose(f);
    const again = async (id: typeof accounts[number], key: string, raw: Record<string, unknown>) =>
      (await f.release(next.runner, f.operation(), await context(next, id), input(raw), { idempotencyKey: key })).writes;
    // The failed commit delivery left a replayable record: the same thread.
    const replayed = await again("delivery", "commit", { title: "commit" });
    expect(replayed).toEqual([{ kind: "commit", value: { thread: expect.objectContaining({ title: "commit", createdBy: "delivery" }) }, admitted: 1 }]);
    // The failed refuse delivery left no record: the key runs fresh and is refused again, written this time.
    expect(await again("delivery", "refuse", { projectId: "project-b", title: "refuse" }))
      .toEqual([{ kind: "refuse", value: notStarted("conflict", 409, "project_archived"), admitted: 1 }]);
    // Both denied accounts still have no access: the historical decision hides each record.
    for (const id of ["confirmed", "unknown"] as const) {
      expect(await again(id, id, { title: id })).toEqual([{ kind: "refuse", value: notStarted("not_found", 404, "resource_not_found"), admitted: 1 }]);
    }
    // With access again, the confirmed effect replays and the unknown one is reported as such.
    for (const id of ["confirmed", "unknown"] as const) await f.grant(id, "operator", "project-a");
    expect(await again("confirmed", "confirmed", { title: "confirmed" }))
      .toEqual([{ kind: "commit", value: { thread: expect.objectContaining({ title: "confirmed", createdBy: "confirmed" }) }, admitted: 1 }]);
    const previousUnknown = [{ kind: "refuse", value: answer("outcome_unknown", 409, "previous_attempt_outcome_unknown", "inspect_first", "unknown"), admitted: 1 }];
    expect(await again("unknown", "unknown", { title: "unknown" })).toEqual(previousUnknown);
    // The unconfirmed cleanup is unknown after the reopen: never a replay, never a second thread.
    expect(await again("delivery", "cleanup", { title: "cleanup" })).toEqual(previousUnknown);
    expect(await rows()).toEqual(before);
  });

  it("keeps principals isolated: the same key from two accounts runs twice", async () => {
    const { f, c, mint } = await world();
    const one = await mint("api", await f.agent("one", [["operator", "project-a"]]));
    const two = await mint("api", await f.agent("two", [["operator", "project-a"]]));
    const op = f.operation();
    await f.release(c.runner, op, one, input(), { idempotencyKey: "shared" });
    await f.release(c.runner, op, two, input(), { idempotencyKey: "shared" });
    expect((await f.threads()).map(row => row.created_by)).toEqual(expect.arrayContaining(["one", "two"]));
    expect(await f.records()).toEqual(["shared account:one completed", "shared account:two completed"]);
  });

  it("refuses a replay after revocation as not_found and leaves the record alone", async () => {
    const { f, c, mint } = await world();
    const agent = await mint("api", await f.agent("agent", [["operator", "project-a"]]));
    const op = f.operation();
    await f.release(c.runner, op, agent, input(), { idempotencyKey: "k" });
    await f.revoke("agent");
    expect((await f.release(c.runner, op, agent, input(), { idempotencyKey: "k" })).writes)
      .toEqual([{ kind: "refuse", value: notStarted("not_found", 404, "resource_not_found"), admitted: 1 }]);
    expect(await f.records()).toEqual(["k account:agent completed"]);
  });

  it("replays after the project is archived, and refuses a fresh create there before the commit point", async () => {
    const { f, c, mint } = await world();
    const agent = await mint("api", await f.agent("agent", [["operator", "project-a"]]));
    const op = f.operation();
    const first = await f.release(c.runner, op, agent, input(), { idempotencyKey: "k" });
    await f.setProjectStatus("project-a", "archived");
    // A project's resolution keeps version 1 when it is archived, so the stored resolution still matches.
    expect((await f.release(c.runner, op, agent, input(), { idempotencyKey: "k" })).writes).toEqual(first.writes);
    expect((await f.release(c.runner, op, agent, input({ title: "New" }), { idempotencyKey: "fresh" })).writes)
      .toEqual([{ kind: "refuse", value: notStarted("conflict", 409, "project_archived"), admitted: 1 }]);
    expect((await f.release(c.runner, op, agent, input({ title: "New" }))).writes)
      .toEqual([{ kind: "refuse", value: notStarted("conflict", 409, "project_archived"), admitted: 1 }]);
    // The reservation was released before the refusal: the key has no record, and nothing else was written.
    expect(await f.records()).toEqual(["k account:agent completed"]);
    expect(await f.threads()).toHaveLength(1);
    expect(f.notifications).toEqual(["project-a"]);
  });

  it("refuses a changed resolution between the decision and the effect, with no row and the reservation released", async () => {
    const { f, c, mint } = await world();
    const agent = await mint("api", await f.agent("agent", [["operator", "project-a"]]));
    let calls = 0;
    const resolver = {
      resolve: (ref: Parameters<typeof c.runtime.resolver.resolve>[0]) => {
        const resolved = c.runtime.resolver.resolve(ref);
        // Phase 1 sees version 1; phase 3 sees the project re-created.
        return resolved && ++calls > 1 ? { ...resolved, version: 2 } : resolved;
      },
      listProjects: () => c.runtime.resolver.listProjects(),
    };
    const runner = new OperationRunner({ ...c.runtime, resolver, idempotency: f.retention!.idempotency, fingerprintKey: f.retention!.fingerprintKey });
    expect((await f.release(runner, f.operation(), agent, input(), { idempotencyKey: "k" })).writes)
      .toEqual([{ kind: "refuse", value: notStarted("conflict", 409, "resource_changed"), admitted: 1 }]);
    expect(await f.records()).toEqual([]);
    expect(await f.threads()).toEqual([]);
  });

  it("rolls back both rows when the history insert fails; the caller gets outcome_unknown and a keyed retry creates nothing", async () => {
    const { f, c, mint } = await world();
    const agent = await mint("api", await f.agent("agent", [["operator", "project-a"]]));
    await f.admitted(() => f.database.exec("CREATE TRIGGER fail_thread_history BEFORE INSERT ON knowledge_history WHEN NEW.record_kind='thread' BEGIN SELECT RAISE(ABORT, 'injected'); END"));
    const op = f.operation();
    expect((await f.release(c.runner, op, agent, input(), { idempotencyKey: "k" })).writes)
      .toEqual([{ kind: "refuse", value: answer("outcome_unknown", 409, "effect_interrupted", "inspect_first", "unknown"), admitted: 1 }]);
    expect(await f.threads()).toEqual([]);
    expect(await f.history()).toEqual([]);
    expect(await f.records()).toEqual(["k account:agent unknown"]);
    expect(f.notifications).toEqual([]);
    await f.admitted(() => f.database.exec("DROP TRIGGER fail_thread_history"));
    expect((await f.release(c.runner, op, agent, input(), { idempotencyKey: "k" })).writes)
      .toEqual([{ kind: "refuse", value: answer("outcome_unknown", 409, "previous_attempt_outcome_unknown", "inspect_first", "unknown"), admitted: 1 }]);
    expect(await f.threads()).toEqual([]);
  });

  it("replays after the controller's store is reopened", async () => {
    const { f, c, mint } = await world();
    const presented = await f.agent("agent", [["operator", "project-a"]]);
    const first = await f.release(c.runner, f.operation(), await mint("api", presented), input(), { idempotencyKey: "k" });
    await f.reopen();
    const next = compose(f);
    const minted = await next.mint("api", presented, null, {});
    if (!minted.ok) throw new Error("mint");
    const replay = await f.release(next.runner, f.operation(), minted.context, input(), { idempotencyKey: "k" });
    expect(replay.writes).toEqual(first.writes);
    expect(await f.threads()).toHaveLength(1);
    expect(f.notifications).toEqual(["project-a"]);
  });

  it("a crash between the commit point and the insert: started survives, repair makes it unknown, no thread", async () => {
    const { f, mint, c } = await world();
    const presented = await f.agent("agent", [["operator", "project-a"]]);
    expect(await dyingAttempt(f, c, await mint("api", presented), "k")).toEqual([]);
    expect(await f.records()).toEqual(["k account:agent started"]);
    await f.reopen();
    expect(await f.records()).toEqual(["k account:agent unknown"]);
    const next = compose(f);
    const minted = await next.mint("api", presented, null, {});
    if (!minted.ok) throw new Error("mint");
    expect((await f.release(next.runner, f.operation(), minted.context, input(), { idempotencyKey: "k" })).writes)
      .toEqual([{ kind: "refuse", value: answer("outcome_unknown", 409, "previous_attempt_outcome_unknown", "inspect_first", "unknown"), admitted: 1 }]);
    expect(await f.threads()).toEqual([]);
    expect(await f.history()).toEqual([]);
  });
});

/**
 * An attempt whose process dies right after the commit point: the durable
 * `started` write lands, then neither the insert nor any later store write
 * does. Returns what reached the caller.
 */
async function dyingAttempt(f: KnowledgeFixture, c: Composition, context: AuthenticationContext, key: string) {
  const dead = { now: false };
  const store = f.retention!.idempotency;
  const dying: IdempotencyStore = {
    get: each => store.get(each),
    put: (each, record) => { if (dead.now) throw new Error("process gone"); store.put(each, record); },
    release: (each, attempt) => { if (dead.now) throw new Error("process gone"); store.release(each, attempt); },
  };
  const writer = f.store.knowledgeThreadWriter();
  const crashing: KnowledgeThreadWriter = { ...writer, createThread: () => { dead.now = true; throw new Error("process gone"); } };
  const runner = new OperationRunner({ ...c.runtime, idempotency: dying, fingerprintKey: f.retention!.fingerprintKey });
  const released = await f.release(runner, f.operation({ writer: crashing }), context, input(), { idempotencyKey: key, connected: () => !dead.now });
  return released.writes;
}

describe("knowledge.create_thread: authorship (decision 8)", () => {
  const authored = async (f: KnowledgeFixture, runner: Composition["runner"], context: AuthenticationContext) => {
    const released = await f.release(runner, f.operation(), context, input());
    expect(released.result).toEqual(committed);
    const thread = (released.writes[0].value as { thread: { id: string; createdBy: string } }).thread;
    const [history] = (await f.history()).filter(row => row.record_id === thread.id);
    const [row] = (await f.threads()).filter(each => each.id === thread.id);
    return { createdBy: thread.createdBy, created_by: row.created_by, principal_id: history.principal_id, authentication_method: history.authentication_method };
  };

  it("human: the account ID and provider_session", async () => {
    const { f, c, mint } = await world("better-auth", { humans: true });
    const h = await f.human("alice", [["operator", "project-a"]]);
    expect(await authored(f, c.runner, await mint("api", h.presented, h.session)))
      .toEqual({ createdBy: "alice", created_by: "alice", principal_id: "alice", authentication_method: "provider_session" });
  });

  it("an owner principal row cannot be written at the current schema, so no author can carry it", async () => {
    const { f } = await world("better-auth", { humans: true });
    // The principal writer refuses the retired kind itself (D3-1a), before the schema's own guard could.
    await expect(f.human("olive", [["operator", "project-a"]], "owner")).rejects.toThrow("Owner principals are historical and cannot be written.");
    expect(await f.admitted(() => f.store.knowledgeThreadWriter().principal("olive"))).toBeNull();
    expect(await f.admitted(() => f.store.getPrincipal("olive"))).toBeNull();
  });

  it("agent: the account ID and agent_token", async () => {
    const { f, c, mint } = await world();
    expect(await authored(f, c.runner, await mint("mcp", await f.agent("bot", [["operator", "project-a"]]))))
      .toEqual({ createdBy: "bot", created_by: "bot", principal_id: "bot", authentication_method: "agent_token" });
  });

  it("installation in token mode: installation and installation_token", async () => {
    const { f, c, mint } = await world("token");
    expect(await authored(f, c.runner, await mint("api", presentedBearer(f.installationSecret))))
      .toEqual({ createdBy: "installation", created_by: "installation", principal_id: "installation", authentication_method: "installation_token" });
  });

  it("installation in open mode: installation and none", async () => {
    const { f, c, mint } = await world("open");
    expect(await authored(f, c.runner, await mint("mcp")))
      .toEqual({ createdBy: "installation", created_by: "installation", principal_id: "installation", authentication_method: "none" });
  });

  it.each(["unix", "offline"] as const)("operator (%s): the reserved operator and its trusted local method, in every mode", async via => {
    for (const mode of ["open", "token", "better-auth"] as const) {
      const { f, c, mint, offline } = await world(mode);
      const context = via === "unix" ? await mint("unix") : await offline();
      const method = via === "unix" ? "local_socket" : "local_lock";
      expect(await authored(f, c.runner, context), mode)
        .toEqual({ createdBy: OPERATOR_PRINCIPAL_ID, created_by: OPERATOR_PRINCIPAL_ID, principal_id: OPERATOR_PRINCIPAL_ID, authentication_method: method });
      // The reserved row is read, never written: still the one active row, with nothing bound to it.
      expect(await f.admitted(() => f.database.prepare("SELECT id,kind,status FROM remote_principals WHERE id=? OR kind=?").all(OPERATOR_PRINCIPAL_ID, OPERATOR_PRINCIPAL_KIND)))
        .toEqual([{ id: "operator", kind: "operator", status: "active" }]);
      expect(await f.admitted(() => f.store.getPrincipal(OPERATOR_PRINCIPAL_ID))).toBeNull();
    }
  });

  it("an account holding the project role named operator stays itself; the role is not the reserved author", async () => {
    const { f, c, mint } = await world("better-auth", { humans: true });
    const h = await f.human("ada", [["operator", "project-a"]]);
    expect(await authored(f, c.runner, await mint("api", h.presented, h.session)))
      .toEqual({ createdBy: "ada", created_by: "ada", principal_id: "ada", authentication_method: "provider_session" });
    expect(await authored(f, c.runner, await mint("mcp", await f.agent("bot", [["operator", "project-a"]]))))
      .toEqual({ createdBy: "bot", created_by: "bot", principal_id: "bot", authentication_method: "agent_token" });
    expect((await f.history()).map(row => row.principal_id)).not.toContain(OPERATOR_PRINCIPAL_ID);
  });

  it("no network account can hold or present the reserved ID: the store refuses the row and a token for it never mints", async () => {
    const { f, c } = await world();
    await expect(f.agent(OPERATOR_PRINCIPAL_ID)).rejects.toThrow(/reserved_operator_principal/);
    await expect(f.human(OPERATOR_PRINCIPAL_ID)).rejects.toThrow(/reserved_operator_principal/);
    for (const listener of ["api", "mcp"] as const) {
      expect(await c.mint(listener, presentedBearer(token("wts")), null, {}), listener)
        .toEqual({ ok: false, error: answer("unauthenticated", 401, "invalid_credential", "reauthenticate", null) });
    }
    expect(await f.threads()).toEqual([]);
  });

  it("refuses an operator write as author_unverified, with no effect, when the reserved row is missing or not the operator", async () => {
    for (const via of ["unix", "offline"] as const) {
      const { f, c, mint, offline } = await world("token");
      const writer = f.store.knowledgeThreadWriter();
      for (const principal of [null, { kind: "installation", status: "active" }, { kind: "operator", status: "revoked" }, { kind: "agent", status: "active" }]) {
        const op = f.operation({ writer: { ...writer, principal: id => (id === OPERATOR_PRINCIPAL_ID ? principal : writer.principal(id)) } });
        const context = via === "unix" ? await mint("unix") : await offline();
        expect((await f.release(c.runner, op, context, input(), via === "unix" ? { idempotencyKey: "k" } : {})).writes, `${via} ${JSON.stringify(principal)}`)
          .toEqual([{ kind: "refuse", value: notStarted("internal", 500, "author_unverified"), admitted: 1 }]);
      }
      expect(await f.records()).toEqual([]);
      expect(await f.threads()).toEqual([]);
      expect(await f.history()).toEqual([]);
      expect(f.notifications).toEqual([]);
    }
  });

  it("never takes the author from input: a payload naming an author or method is refused before any effect", async () => {
    const { f, c, mint } = await world("token");
    const unix = await mint("unix");
    for (const extra of [{ createdBy: "installation" }, { createdBy: OPERATOR_PRINCIPAL_ID }, { authenticationMethod: "local_lock" }, { principalId: "bot" }, { actor: { kind: "operator", via: "offline" } }]) {
      expect((await f.release(c.runner, f.operation(), unix, input(extra), { idempotencyKey: "k" })).writes, JSON.stringify(extra))
        .toEqual([{ kind: "refuse", value: notStarted("invalid_request", 400, "unexpected_input"), admitted: 1 }]);
    }
    expect(await f.threads()).toEqual([]);
    expect(await f.records()).toEqual([]);
  });

  it("a counterfeit operator context is unauthenticated: a lookalike object, a copy of a real one and a proxy write nothing", async () => {
    const { f, c, mint } = await world("token");
    const real = await mint("unix");
    const authority: CurrentAuthority = { actor: { kind: "operator", via: "unix" }, mode: "token", listener: "unix", evidence: null, coordinationSession: null };
    const lookalike = Object.freeze({ mode: "token", listener: "unix", revalidate: () => authority, toJSON: () => ({}) }) as unknown as AuthenticationContext;
    const copy = Object.freeze({ ...real }) as AuthenticationContext;
    const proxy = new Proxy(real, {}) as AuthenticationContext;
    for (const context of [lookalike, copy, proxy]) {
      const released = await f.release(c.runner, f.operation(), context, input(), { idempotencyKey: "k" });
      expect(refusalOf(released)).toMatchObject({ category: "unauthenticated", reason: "unrecognized_context" });
    }
    expect(await f.threads()).toEqual([]);
    expect(await f.records()).toEqual([]);
  });

  it("socket closure or lock loss during the effect: the thread keeps its operator author and the release is refused", async () => {
    const { f } = await world("token");
    const socket = { open: true }, lock = { held: true };
    const built = buildOperationsRuntime({ ...f.runtimeOptions(), listeners: { ...f.runtimeOptions().listeners, unix: () => socket.open } });
    if (!built.supported) throw new Error("expected a supported mode");
    const unix = await built.mint("unix", none(), null, {});
    const offline = await built.mintOffline(() => lock.held, {});
    if (!unix.ok || !offline.ok) throw new Error("mint refused");
    const writer = f.store.knowledgeThreadWriter();
    // Fixed IDs in reverse creation order: the fixture lists threads by (created_at, id) on a shared clock, so the later write sorts first.
    const losing = (id: string, lose: () => void) => f.operation({ id: () => id, writer: { ...writer, createThread: (thread, author) => { writer.createThread(thread, author); lose(); } } });
    const viaSocket = await f.release(built.runner, losing("thread-2", () => { socket.open = false; }), unix.context, input({ title: "Socket" }), { idempotencyKey: "k" });
    expect(refusalOf(viaSocket)).toMatchObject({ category: "unauthenticated", reason: "listener_closed", effect: "committed" });
    const viaLock = await f.release(built.runner, losing("thread-1", () => { lock.held = false; }), offline.context, input({ title: "Lock" }));
    expect(refusalOf(viaLock)).toMatchObject({ category: "unauthenticated", reason: "offline_lock_not_held", effect: "committed" });
    // Both effects are durable and attributed from the boundary that admitted them; neither boundary is re-opened by the row.
    expect((await f.threads()).map(row => [row.id, row.title, row.created_by])).toEqual([["thread-1", "Lock", "operator"], ["thread-2", "Socket", "operator"]]);
    // History keeps the write sequence, and each record belongs to the thread its boundary wrote.
    expect((await f.history()).map(row => [row.record_id, row.principal_id, row.authentication_method]))
      .toEqual([["thread-2", "operator", "local_socket"], ["thread-1", "operator", "local_lock"]]);
    // The closed socket and the lost lock still refuse new work before any effect.
    expect(refusalOf(await f.release(built.runner, f.operation(), unix.context, input({ title: "Again" })))).toMatchObject({ category: "unauthenticated", reason: "listener_closed" });
    expect(refusalOf(await f.release(built.runner, f.operation(), offline.context, input({ title: "Again" })))).toMatchObject({ category: "unauthenticated", reason: "offline_lock_not_held" });
    expect(await f.threads()).toHaveLength(2);
  });

  it("offline: a keyed operator write is refused before any effect; an unkeyed one is local_lock", async () => {
    // The offline composition has no retention, so its runner has no idempotency store.
    const { f, c, offline } = await world("token", { retention: false });
    const keyed = await f.release(c.runner, f.operation(), await offline(), input(), { idempotencyKey: "k" });
    expect(refusalOf(keyed)).toMatchObject({ category: "unavailable", reason: "idempotency_unavailable", effect: "not_started" });
    expect(await f.threads()).toEqual([]);
    expect(await f.records()).toEqual([]);
    expect(await authored(f, c.runner, await offline()))
      .toEqual({ createdBy: "operator", created_by: "operator", principal_id: "operator", authentication_method: "local_lock" });
  });

  it("a socket replay in the same generation keeps the author and the history count, across a controller restart too", async () => {
    const { f, c, mint } = await world("token");
    const first = await f.release(c.runner, f.operation(), await mint("unix"), input(), { idempotencyKey: "k" });
    expect(first.result).toEqual(committed);
    expect((await f.release(c.runner, f.operation(), await mint("unix"), input(), { idempotencyKey: "k" })).writes).toEqual(first.writes);
    // The same key under the installation token is another namespace: it runs fresh, as the installation.
    const token = await mint("api", presentedBearer(f.installationSecret));
    expect(((await f.release(c.runner, f.operation(), token, input(), { idempotencyKey: "k" })).writes[0].value as { thread: { createdBy: string } }).thread.createdBy).toBe("installation");
    await f.reopen();
    const next = compose(f);
    const minted = await next.mint("unix", none(), null, {});
    if (!minted.ok) throw new Error("mint");
    expect((await f.release(next.runner, f.operation(), minted.context, input(), { idempotencyKey: "k" })).writes).toEqual(first.writes);
    expect((first.writes[0].value as { thread: { createdBy: string } }).thread.createdBy).toBe("operator");
    expect((await f.records()).sort()).toEqual(["k installation completed", "k operator completed"]);
    expect((await f.history()).map(row => [row.principal_id, row.authentication_method])).toEqual([["operator", "local_socket"], ["installation", "installation_token"]]);
  });

  it("after a quarantine and the explicit upgrade the surviving key answers unknown; the thread keeps its author", async () => {
    const { f, c, mint } = await world("token");
    // Resume and upgrade read the real clock: a record written at the fixed fixture time would already be past its horizon.
    f.clock.now = Date.now();
    const first = await f.release(c.runner, f.operation(), await mint("unix"), input(), { idempotencyKey: "k" });
    expect(first.result).toEqual(committed);
    const before = { threads: await f.threads(), history: await f.history() };
    await f.offlineThenReopen(async () => {
      // A change outside the owner that the fence detects, then the operator's resume and upgrade.
      const outside = unmanagedFixtureDatabase(f.paths.databasePath);
      try { outside.prepare("UPDATE security_checkpoint SET epoch=lower(hex(randomblob(32)))").run(); } finally { outside.close(); }
      const status = maintainSecurityFence(f.paths, { action: "inspect" });
      expect(maintainSecurityFence(f.paths, { action: "resume", expect: status.preflight, mode: "token" })).toMatchObject({ trusted: true, quarantined: true });
      const inspection = inspectUpgrade(f.paths);
      expect(inspection).toMatchObject({ state: "upgrade_needed", marker: "pending" });
      expect(await applyUpgrade(f.paths, { expect: inspection.planHash! }, { directory: join(f.root, "maintenance"), applicationVersion: "test" })).toMatchObject({ state: "current" });
    });
    expect(await f.records()).toEqual(["k operator unknown"]);
    const next = compose(f);
    const minted = await next.mint("unix", none(), null, {});
    if (!minted.ok) throw new Error("mint");
    expect((await f.release(next.runner, f.operation(), minted.context, input(), { idempotencyKey: "k" })).writes)
      .toEqual([{ kind: "refuse", value: answer("outcome_unknown", 409, "previous_attempt_outcome_unknown", "inspect_first", "unknown"), admitted: 1 }]);
    expect(await f.threads()).toEqual(before.threads);
    expect(await f.history()).toEqual(before.history);
    expect(before.history.map(row => [row.principal_id, row.authentication_method])).toEqual([["operator", "local_socket"]]);
    expect(await f.admitted(() => f.database.prepare("SELECT id,kind,status FROM remote_principals WHERE kind=?").all(OPERATOR_PRINCIPAL_KIND)))
      .toEqual([{ id: "operator", kind: "operator", status: "active" }]);
  }, 30_000);

  it("refuses a missing, inactive or wrong-kind author row as internal before the commit point", async () => {
    const { f, c, mint } = await world();
    const agent = await mint("api", await f.agent("agent", [["operator", "project-a"]]));
    const writer = f.store.knowledgeThreadWriter();
    for (const principal of [null, { kind: "agent", status: "revoked" }, { kind: "worker", status: "active" }, { kind: "installation", status: "active" }, "agent"]) {
      const op = f.operation({ writer: { ...writer, principal: () => principal } });
      expect((await f.release(c.runner, op, agent, input(), { idempotencyKey: "k" })).writes)
        .toEqual([{ kind: "refuse", value: notStarted("internal", 500, "author_unverified"), admitted: 1 }]);
    }
    // The reservation was given back each time; nothing was written.
    expect(await f.records()).toEqual([]);
    expect(await f.threads()).toEqual([]);
  });

  it("a human whose stored principal row is no longer active is refused by the grants before the author check", async () => {
    const { f, c, mint } = await world("better-auth", { humans: true });
    const h = await f.human("alice", [["operator", "project-a"]]);
    const context = await mint("api", h.presented, h.session);
    await f.admitted(() => f.database.prepare("UPDATE remote_principals SET status='revoked' WHERE id='alice'").run());
    // The grants snapshot knows no active account, so the project is not visible; the author check (above,
    // through the port) is the second line that holds where a principal row and the grants disagree.
    expect((await f.release(c.runner, f.operation(), context, input())).writes)
      .toEqual([{ kind: "refuse", value: notStarted("not_found", 404, "resource_not_found"), admitted: 1 }]);
    expect(await f.threads()).toEqual([]);
  });

  it("refuses the installation without the seeded principal row", async () => {
    const { f, c, mint } = await world("open");
    const writer = f.store.knowledgeThreadWriter();
    const op = f.operation({ writer: { ...writer, principal: id => (id === "installation" ? null : writer.principal(id)) } });
    expect((await f.release(c.runner, op, await mint("api"), input())).writes)
      .toEqual([{ kind: "refuse", value: notStarted("internal", 500, "author_unverified"), admitted: 1 }]);
    // The seeded row itself is active.
    expect(await f.admitted(() => writer.principal("installation"))).toEqual({ kind: "installation", status: "active" });
  });

  /**
   * A stored principal ID outside the ID grammar (attack P3) never authenticates on this surface: both
   * verifiers brand the account ID, so the production mint refuses it before any release can reserve or
   * write. The valid ID beside it is the positive control. Transport coverage with and without a key is in
   * knowledge-writes-transports.test.ts; a key is read only after the mint.
   */
  it.each(["agent token", "provider session"] as const)("refuses a stored principal ID outside the ID grammar at the production mint (%s)", async kind => {
    const { f, c, mint } = await world("better-auth", { humans: kind === "provider session" });
    const credential = async (id: string) => {
      if (kind === "agent token") return { presented: await f.agent(id, [["operator", "project-a"]]), session: null };
      const h = await f.human(id, [["operator", "project-a"]]);
      return { presented: h.presented, session: h.session };
    };
    const malformed = await credential("legacy user");
    for (const listener of kind === "agent token" ? ["api", "mcp"] as const : ["api"] as const) {
      expect(await c.mint(listener, malformed.presented, malformed.session, {}), listener)
        .toEqual({ ok: false, error: answer("unauthenticated", 401, "invalid_credential", "reauthenticate", null) });
    }
    expect(await f.records()).toEqual([]);
    expect(await f.threads()).toEqual([]);
    expect(await f.history()).toEqual([]);
    const valid = await credential("legacy-user");
    expect(await authored(f, c.runner, await mint("api", valid.presented, valid.session)))
      .toEqual({ createdBy: "legacy-user", created_by: "legacy-user", principal_id: "legacy-user",
        authentication_method: kind === "agent token" ? "agent_token" : "provider_session" });
  });
});

describe("knowledge.create_thread: notification", () => {
  it("notifies once on a fresh success even when the caller is gone, never on a replay or a failed insert", async () => {
    const { f, c, mint } = await world();
    const agent = await mint("api", await f.agent("agent", [["operator", "project-a"]]));
    const op = f.operation();
    let open = true;
    // The caller leaves during the effect: completion still runs, the release is refused without a write.
    const writer = f.store.knowledgeThreadWriter();
    const leaving = f.operation({ writer: { ...writer, createThread: (thread, author) => { writer.createThread(thread, author); open = false; } } });
    const gone = await f.release(c.runner, leaving, agent, input(), { idempotencyKey: "k", connected: () => open });
    expect(gone).toEqual({ result: { status: "refused", error: answer("unavailable", 503, "request_cancelled", "none", "committed") }, writes: [] });
    expect(f.notifications).toEqual(["project-a"]);
    expect(await f.records()).toEqual(["k account:agent completed"]);
    await f.release(c.runner, op, agent, input(), { idempotencyKey: "k" });
    expect(f.notifications).toEqual(["project-a"]);
    await f.admitted(() => f.database.exec("CREATE TRIGGER fail_thread BEFORE INSERT ON knowledge_threads BEGIN SELECT RAISE(ABORT, 'injected'); END"));
    await f.release(c.runner, op, agent, input({ title: "Second" }));
    expect(f.notifications).toEqual(["project-a"]);
  });
});

describe("knowledge.create_thread in the production composition", () => {
  it("is registered with its writer, and the publisher adapter is total: a throwing publisher still leaves a completed record", async () => {
    const f = await knowledgeFixture("better-auth", { grants }); fixtures.push(f);
    const published: string[] = [];
    const built = buildOperationsRuntime({ ...f.runtimeOptions(), knowledge: { changed: (projectId: string) => { published.push(projectId); throw new Error("subscriber gone /secret"); } } });
    if (!built.supported) throw new Error("unsupported");
    const minted = await built.mint("api", await f.agent("agent", [["operator", "project-a"]]), null, {});
    if (!minted.ok) throw new Error("mint");
    const op = built.registry.get("knowledge.create_thread");
    if (!op) throw new Error("not registered");
    const first = await f.release(built.runner, op, minted.context, input(), { idempotencyKey: "k" });
    expect(first.result).toEqual(committed);
    expect(published).toEqual(["project-a"]);
    expect(await f.records()).toEqual(["k account:agent completed"]);
    expect(f.logs.lines).toEqual(expect.arrayContaining([{ message: "operations.knowledge_notification_failed", details: { operationId: "knowledge.create_thread" } }]));
    expect(JSON.stringify(f.logs.lines)).not.toContain("secret");
    // A rejected promise is absorbed the same way; the replay publishes nothing.
    const rejecting = buildOperationsRuntime({ ...f.runtimeOptions(), knowledge: { changed: (projectId: string) => { published.push(projectId); return Promise.reject(new Error("later")); } } });
    if (!rejecting.supported) throw new Error("unsupported");
    const again = await rejecting.mint("api", presentedBearer(f.agents.get("agent")!), null, {});
    if (!again.ok) throw new Error("mint");
    expect((await f.release(rejecting.runner, rejecting.registry.get("knowledge.create_thread")!, again.context, input(), { idempotencyKey: "k" })).writes).toEqual(first.writes);
    expect((await f.release(rejecting.runner, rejecting.registry.get("knowledge.create_thread")!, again.context, input({ title: "Second" }), { idempotencyKey: "k2" })).result).toEqual(committed);
    expect(published).toEqual(["project-a", "project-a"]);
    expect(await f.records()).toEqual(["k account:agent completed", "k2 account:agent completed"]);
  });

  it("publishes nothing without a publisher (offline)", async () => {
    const { f, c, offline } = await world();
    const op = c.registry.get("knowledge.create_thread")!;
    expect((await f.release(c.runner, op, await offline(), input())).result).toEqual(committed);
    expect(await f.threads()).toHaveLength(1);
  });
});

describe("knowledge.create_thread beside the legacy path", () => {
  it("new rows read through the legacy thread and history readers; a legacy write interleaves with a new one", async () => {
    const { f, c, mint } = await world();
    const agent = await mint("api", await f.agent("agent", [["operator", "project-a"]]));
    const op = f.operation({ id: () => "new-1" });
    await f.release(c.runner, op, agent, input({ title: "New one" }), { idempotencyKey: "k" });
    const iso = new Date(NOW).toISOString();
    // The legacy store write, with its own idempotency table.
    await f.admitted(() => f.store.createThread({ id: "legacy-1", projectId: "project-a", title: "Legacy", body: "Old path.", revision: 1, createdBy: "agent", createdAt: iso, updatedAt: iso },
      { actor: { principalId: "agent", principalKind: "agent", credentialId: "c", authenticationMethod: "agent_token" }, projectId: "project-a", idempotencyKey: "k", requestHash: "0".repeat(64) }));
    const op2 = f.operation({ id: () => "new-2" });
    await f.release(c.runner, op2, agent, input({ title: "New two" }), { idempotencyKey: "k2" });
    const listed = await f.admitted(() => f.store.listThreads("project-a", 10, 0));
    expect(listed.items.map(thread => thread.id).sort()).toEqual(["legacy-1", "new-1", "new-2"]);
    expect(await f.admitted(() => f.store.getThread("project-a", "new-1"))).toMatchObject({ id: "new-1", title: "New one", createdBy: "agent", revision: 1 });
    const history = await f.admitted(() => f.store.listHistory("project-a", "thread", "new-1", 10, 0));
    expect(history.items).toEqual([expect.objectContaining({ recordKind: "thread", recordId: "new-1", operation: "created", principalId: "agent", authenticationMethod: "agent_token", revision: 1 })]);
    // Neither path reads the other's idempotency: the legacy key `k` and the new key `k` are separate.
    expect(await f.legacyIdempotency()).toBe(1);
    expect(await f.records()).toEqual(["k account:agent completed", "k2 account:agent completed"]);
  });
});

describe("knowledge.create_thread: release policy around the effect", () => {
  it("a caller gone before the effect: no row, reservation released", async () => {
    const { f, c, mint } = await world();
    const agent = await mint("api", await f.agent("agent", [["operator", "project-a"]]));
    const released = await f.release(c.runner, f.operation(), agent, input(), { idempotencyKey: "k", connected: () => false });
    expect(released).toEqual({ result: { status: "refused", error: notStarted("unavailable", 503, "request_cancelled", "retry") }, writes: [] });
    expect(await f.records()).toEqual([]);
    expect(await f.threads()).toEqual([]);
  });

  it("the deadline passing during the effect: one thread, completed record, no write", async () => {
    const { f, c, mint } = await world();
    const agent = await mint("api", await f.agent("agent", [["operator", "project-a"]]));
    const writer = f.store.knowledgeThreadWriter();
    const op = f.operation({ writer: { ...writer, createThread: (thread, author) => { writer.createThread(thread, author); f.clock.now = NOW + 10_000; } } });
    const released = await f.release(c.runner, op, agent, input(), { idempotencyKey: "k", deadline: NOW + 5_000 });
    expect(released).toEqual({ result: { status: "refused", error: answer("unavailable", 503, "release_timed_out", "none", "committed") }, writes: [] });
    expect(await f.threads()).toHaveLength(1);
    expect(await f.records()).toEqual(["k account:agent completed"]);
  });
});
